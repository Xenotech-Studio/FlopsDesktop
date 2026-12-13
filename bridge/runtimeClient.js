const { localCoreFetch } = require('./localCoreFetch');
const RUNTIME_BASE_URL = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";

/** 新版 Core 使用 /core/*；仍在运行的旧版仅注册 /v1/*。404 时回退，便于登录、关 Core 等。 */
const CORE_API_PREFIX = "/core";

/**
 * 默认请求超时。
 *
 * 裸 fetch 没有超时：半死的 core（TCP 连得上、不回包）会让调用方永久挂起——
 * 「停止 Core」按钮无限转圈就是这么来的（stopCoreServiceFromUi 在等一个永不
 * 返回的 /health）。这里给所有请求兜一个上限，探活/关停等短请求由调用方传更小的值。
 *
 * 取值偏大是刻意的：core 上有 tree_grep 搜索、文件上传等本来就慢的 RPC，
 * 超时只用来兜死锁，不该把正常的慢请求判死。
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 180000;
/** 探活类请求：必须快速失败，否则整条停止/状态链路都被拖住。 */
const HEALTH_TIMEOUT_MS = 2000;

/** Core 路由未命中时的通用 404 文案；业务 404（如后端的 device not found）文案不同。 */
const ROUTE_NOT_FOUND_ERROR = "Not found";

function legacyV1PathForCorePath(pathname) {
  if (!pathname || typeof pathname !== "string") return null;
  if (!pathname.startsWith(`${CORE_API_PREFIX}/`)) return null;
  return `/v1${pathname.slice(CORE_API_PREFIX.length)}`;
}

/**
 * 带超时的 fetch。若调用方自带 signal，则两者取先到者（外部取消仍然有效）。
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = options.signal;
  // 让取消信号持续覆盖响应体读取，而不只覆盖收到 headers 前的 fetch。
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try {
    return await localCoreFetch(url, { ...options, signal });
  } catch (error) {
    if (error && error.name === "AbortError" && !(externalSignal && externalSignal.aborted)) {
      const timeoutError = new Error(`Runtime request timed out after ${timeoutMs}ms: ${url}`);
      timeoutError.code = "ETIMEDOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * HTTP 响应带回的错误：附上 status；回包是 Core 格式的 JSON 错误（有 error 字段）时再标 coreError，
 * 调用方据此区分「Core 活着、请求本身失败」和「连不上 Core / 端口上是别的进程」（后者才需要自动拉起）。
 */
function runtimeHttpError(message, status, coreError, loginDiagnostic = null) {
  const error = new Error(message);
  error.status = status;
  error.coreError = coreError;
  if (loginDiagnostic && typeof loginDiagnostic === "object") {
    error.loginDiagnostic = loginDiagnostic;
  }
  return error;
}

async function requestRuntime(path, options = {}) {
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, responseHeaders = [], ...fetchOptions } = options;
  const url = (p) => `${RUNTIME_BASE_URL}${p}`;
  const doFetch = async (p) => {
    const response = await fetchWithTimeout(
      url(p),
      {
        headers: { "Content-Type": "application/json", ...(fetchOptions.headers || {}) },
        ...fetchOptions,
      },
      timeoutMs,
    );
    const payload = await response.json().catch((error) => {
      fetchOptions.signal?.throwIfAborted();
      if (error?.name === "AbortError") throw error;
      return {};
    });
    return { response, payload };
  };

  let { response, payload } = await doFetch(path);
  const fallback = path.startsWith('/core/network/') ? null : legacyV1PathForCorePath(path);
  // 只有「路由不存在」才说明可能是旧版 Core，值得退回 /v1；业务 404 要原样抛出，
  // 否则真实原因会被 /v1 的通用 Not found 盖掉，还白发一次请求。
  const routeMissing = !payload?.error || payload.error === ROUTE_NOT_FOUND_ERROR;
  if (!response.ok && response.status === 404 && fallback && routeMissing) {
    ({ response, payload } = await doFetch(fallback));
  }

  if (!response.ok) {
    throw runtimeHttpError(
      payload.error || `Runtime request failed: ${response.status}`,
      response.status,
      !!payload?.error,
      payload?.login_diagnostic || null,
    );
  }
  if (payload && typeof payload === "object" && payload.error) {
    throw runtimeHttpError(payload.error, response.status, true, payload.login_diagnostic || null);
  }

  if (Array.isArray(responseHeaders) && responseHeaders.length > 0 && payload && typeof payload === "object") {
    payload._response_headers = Object.fromEntries(
      responseHeaders.map((name) => [name, response.headers.get(name) || ""]),
    );
  }
  return payload;
}

/**
 * 探 /health 并返回 payload。新版 core 会带 pid/launcher/port/exe 等身份字段，
 * 停止方据此认出"端口上这个 core 是谁起的"；旧版只回 {ok:true}。
 * 不通返回 null（不抛）。
 */
async function probeRuntimeHealth(timeoutMs = HEALTH_TIMEOUT_MS) {
  try {
    const response = await fetchWithTimeout(`${RUNTIME_BASE_URL}/health`, {}, timeoutMs);
    const health = response.ok ? await response.json() : null;
    return { health: health?.ok === true ? health : null, refused: false };
  } catch (error) {
    return { health: null, refused: error?.code === "ECONNREFUSED" };
  }
}

async function fetchRuntimeHealth(timeoutMs = HEALTH_TIMEOUT_MS) {
  return (await probeRuntimeHealth(timeoutMs)).health;
}

async function waitForRuntimeReady(maxRetries = 20, delayMs = 200) {
  for (let i = 0; i < maxRetries; i += 1) {
    if (await fetchRuntimeHealth()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

module.exports = {
  RUNTIME_BASE_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HEALTH_TIMEOUT_MS,
  requestRuntime,
  fetchRuntimeHealth,
  probeRuntimeHealth,
  waitForRuntimeReady,
};
