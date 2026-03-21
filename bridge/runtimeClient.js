const RUNTIME_BASE_URL = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";

/** 新版 Core 使用 /core/*；仍在运行的旧版仅注册 /v1/*。404 时回退，便于登录、关 Core 等。 */
const CORE_API_PREFIX = "/core";

function legacyV1PathForCorePath(pathname) {
  if (!pathname || typeof pathname !== "string") return null;
  if (!pathname.startsWith(`${CORE_API_PREFIX}/`)) return null;
  return `/v1${pathname.slice(CORE_API_PREFIX.length)}`;
}

async function requestRuntime(path, options = {}) {
  const url = (p) => `${RUNTIME_BASE_URL}${p}`;
  const doFetch = async (p) => {
    const response = await fetch(url(p), {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const payload = await response.json().catch(() => ({}));
    return { response, payload };
  };

  let { response, payload } = await doFetch(path);
  const fallback = legacyV1PathForCorePath(path);
  if (!response.ok && response.status === 404 && fallback) {
    ({ response, payload } = await doFetch(fallback));
  }

  if (!response.ok) {
    throw new Error(payload.error || `Runtime request failed: ${response.status}`);
  }
  if (payload && typeof payload === "object" && payload.error) {
    throw new Error(payload.error);
  }

  return payload;
}

async function waitForRuntimeReady(maxRetries = 20, delayMs = 200) {
  for (let i = 0; i < maxRetries; i += 1) {
    try {
      const response = await fetch(`${RUNTIME_BASE_URL}/health`);
      if (response.ok) {
        return true;
      }
    } catch (error) {
      // Runtime may still be booting.
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

module.exports = {
  RUNTIME_BASE_URL,
  requestRuntime,
  waitForRuntimeReady,
};

