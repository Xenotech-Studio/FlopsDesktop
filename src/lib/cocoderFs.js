/**
 * Cocoder 文件系统客户端：走 Cocoder 专用 API（POST /api/cocoder/*，绕过 LLM agent 回合，
 * ≈ 网络 RTT + 磁盘），在指定执行端（device_id）上按需 list/read/write/stat/exec。
 *
 * 后端契约（server.py）：
 *   POST {server_base_url}/api/cocoder/{list_dirs|read_file|read_files|write_file|stat_file|exec_command}
 *   body: { device_id, ... }（各端点字段见调用处）
 *   header: Authorization: Bearer <access_token>
 *   返回：{ ok:true, ...工具结果字段 } | { ok:false, error }（auth/执行端离线等前置失败为非 2xx + detail）
 *   list_dirs → { ok, results: { [path]: { ok, base_path, entries:[{ path(相对 base_path), type, depth }] } | { ok:false, error } } }
 *   read_file → { ok, content, truncated?, total_bytes?, total_lines? }
 *   read_files → { ok, results:[{ path, content, truncated, error? }] }（顺序对齐入参 paths）
 *   GET {server_base_url}/api/local_executor/devices → { devices:[{ device_id, device_name, online }] }
 */

function baseUrl(session) {
  return String(session?.server_base_url || "").trim().replace(/\/$/, "");
}

function authHeaders(session) {
  const h = { "Content-Type": "application/json" };
  const tok = String(session?.access_token || "").trim();
  if (tok) h.Authorization = `Bearer ${tok}`;
  return h;
}

/** 调一个 Cocoder 专用 API（POST /api/cocoder/{endpoint}）。返回响应 dict；非 2xx 抛错交调用方兜底。 */
async function callCocoderApi(session, endpoint, body, { signal } = {}) {
  const url = `${baseUrl(session)}/api/cocoder/${endpoint}`;
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(session),
    body: JSON.stringify(body || {}),
    signal,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data && (data.detail || data.error)) || `HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data || {};
}

/* ───────────────────────── path utils（以 POSIX / 为主，兼容 Windows \） ───────────────────────── */

export function pathBasename(p) {
  const s = String(p || "").replace(/[/\\]+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function pathDirname(p) {
  const s = String(p || "").replace(/[/\\]+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (idx < 0) return "";
  const d = s.slice(0, idx);
  return d || (s.startsWith("/") ? "/" : d);
}

export function pathJoin(dir, name) {
  const d = String(dir || "").replace(/[/\\]+$/, "");
  const n = String(name || "").replace(/^[/\\]+/, "");
  if (!d) return n;
  const sep = d.includes("\\") && !d.includes("/") ? "\\" : "/";
  return `${d}${sep}${n}`;
}

/** 根 id 编码：`${device_id}:${absPath}`。device_id 无冒号 → 按首个冒号切分，Windows 盘符路径（C:\）也安全。 */
export function rootIdFor(deviceId, absPath) {
  return `${String(deviceId || "").trim()}:${String(absPath || "").trim()}`;
}

export function parseRootId(id) {
  const s = String(id || "");
  const i = s.indexOf(":");
  if (i < 0) return { deviceId: "", path: s };
  return { deviceId: s.slice(0, i), path: s.slice(i + 1) };
}

/** 根对象：{ id, deviceId, path, label }。label 暂由 basename 派生（自定义重命名待桶升级为对象后支持）。 */
export function rootFromId(id) {
  const { deviceId, path } = parseRootId(id);
  return { id: String(id), deviceId, path, label: pathBasename(path) || path || "(root)" };
}

/**
 * 绝对路径 childAbs 是否落在根目录 rootAbs 之内（含等于根本身）。
 * 归一化分隔符（\ → /）+ 去尾斜杠后按「路径分段」前缀比对（root + "/"），避免 /a/foo 命中 /a/foobar
 * 这类假阳性。任一侧看着像 Windows 路径（盘符/UNC/纯反斜杠）时大小写不敏感。
 * 仅比对路径字符串本身，不判 deviceId——调用方须先确认同一执行端再调。
 */
export function isPathWithinRoot(childAbs, rootAbs) {
  const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  let child = norm(childAbs);
  let root = norm(rootAbs);
  if (!child || !root) return false;
  if (looksLikeWindowsPath(childAbs) || looksLikeWindowsPath(rootAbs)) {
    child = child.toLowerCase();
    root = root.toLowerCase();
  }
  return child === root || child.startsWith(`${root}/`);
}

/* ───────────────────────── 通道调用 ───────────────────────── */

/**
 * 把 local_list_files 的原始返回（base_path + entries[{path,type,depth}]）规范化为
 * { baseAbs, entries:[{ name, type:"dir"|"file", absPath }] }（dir 在前、按名排序）。
 * 单目录 cocoderListDir 与批量 cocoderListDirsBatch 共用，保证两条路径缓存形状一致。
 * @param {object} data 工具原始结果 dict
 * @param {string} path 请求路径（base_path 缺失时兜底）
 */
function normalizeListing(data, path) {
  const baseAbs = String((data && data.base_path) || path || "");
  const raw = data && Array.isArray(data.entries) ? data.entries : [];
  const seen = new Set();
  const entries = raw
    .map((e) => {
      const rel = String(e?.path || "").replace(/[/\\]+$/, "");
      // 仅保留单段（直接子项）：带分隔符的是越界返回的深层项，丢弃，兼作去重防线。
      if (!rel || /[/\\]/.test(rel)) return null;
      const name = rel;
      if (seen.has(name)) return null;
      seen.add(name);
      const type = e?.type === "dir" ? "dir" : "file";
      return { name, type, absPath: pathJoin(baseAbs, name) };
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  return { baseAbs, entries };
}

/**
 * 列目录（单层）。返回 { baseAbs, entries:[{ name, type:"dir"|"file", absPath }] }（dir 在前、按名排序）。
 * @param {object} p { session, deviceId, path, signal }
 */
export async function cocoderListDir({ session, deviceId, path, signal }) {
  // 单目录即批量端点的单元素特例（服务端对每个 path 跑 local_list_files(max_depth:0)，只要直接子项）。
  const data = await callCocoderApi(session, "list_dirs", { device_id: deviceId, paths: [path] }, { signal });
  const r = data && data.results ? data.results[path] : null;
  if (!r || r.ok === false) throw new Error((r && r.error) || "list failed");
  return normalizeListing(r, path);
}

/**
 * 批量列目录：一次 POST /api/cocoder/list_dirs 把多个目录列举全发出去（服务端并发跑 local_list_files），
 * 供文件树嵌套展开/会话恢复时一把加载，避开逐目录发请求的并发竞态。
 * 返回 { [path]: { ok:true, baseAbs, entries } | { ok:false, error } }（entries 已规范化，与 cocoderListDir 同形）。
 * 批量请求整体失败（网络/HTTP 错）时所有 path 标记失败（单目录与批量走同一端点，逐个重试无增益）。
 * @param {object} session
 * @param {string} deviceId
 * @param {string[]} paths
 * @param {object} [opts] { signal }
 */
export async function cocoderListDirsBatch(session, deviceId, paths, { signal } = {}) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === "string" && p) : [];
  if (!list.length) return {};

  const failAll = (error) => Object.fromEntries(list.map((p) => [p, { ok: false, error: String(error) }]));

  let data = null;
  try {
    data = await callCocoderApi(session, "list_dirs", { device_id: deviceId, paths: list }, { signal });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    return failAll(e?.message || e);
  }
  if (!data || data.ok === false || typeof data.results !== "object") {
    return failAll((data && data.error) || "list failed");
  }

  const out = {};
  for (const path of list) {
    const r = data.results[path];
    if (r && r.ok) {
      const { baseAbs, entries } = normalizeListing(r, path);
      out[path] = { ok: true, baseAbs, entries };
    } else {
      out[path] = { ok: false, error: String((r && r.error) || "list failed") };
    }
  }
  return out;
}

/** 读文件文本。返回 { content, truncated, totalBytes, totalLines }。 */
export async function cocoderReadFile({ session, deviceId, path, offset, limit, signal }) {
  const body = { device_id: deviceId, path };
  if (Number.isFinite(offset)) body.offset = offset;
  if (Number.isFinite(limit)) body.limit = limit;
  const data = await callCocoderApi(session, "read_file", body, { signal });
  if (data && data.ok === false) throw new Error(data.error || "read failed");
  const content =
    typeof data.content === "string"
      ? data.content
      : typeof data.text === "string"
        ? data.text
        : "";
  return {
    content,
    truncated: Boolean(data.truncated),
    totalBytes: Number.isFinite(data.total_bytes) ? data.total_bytes : null,
    totalLines: Number.isFinite(data.total_lines) ? data.total_lines : null,
  };
}

/**
 * 批量读文件：一次 POST /api/cocoder/read_files 把多个文件读回来（服务端并发跑 local_read_file），
 * 供 gitBatch/gitBatchPs 一批 git 命令执行完后一把读回全部输出文件，避开逐文件发 read_file 的 N 次往返。
 * 返回按入参 paths 顺序对齐的数组 { content, truncated }[]；单文件失败该项降级为 { content:"", truncated:false }
 * （与旧逐文件 try/catch 兜底同口径——缺失/读失败按空输出继续，不让一个坏文件拖垮整批）。
 * 批量请求整体失败（网络/HTTP 错）时抛错，交调用方兜底。
 * @param {object} session
 * @param {string} deviceId
 * @param {string[]} paths
 * @param {number} [maxBytes] 整文件读取上限（默认服务端 200000）
 * @param {object} [opts] { signal }
 * @returns {Promise<Array<{ content: string, truncated: boolean }>>}
 */
export async function cocoderReadFilesBatch(session, deviceId, paths, maxBytes, { signal } = {}) {
  const list = Array.isArray(paths) ? paths.map((p) => String(p || "")) : [];
  if (!list.length) return [];

  const body = { device_id: deviceId, paths: list };
  if (Number.isFinite(maxBytes)) body.max_bytes = maxBytes;
  const data = await callCocoderApi(session, "read_files", body, { signal });
  if (!data || data.ok === false || !Array.isArray(data.results)) {
    throw new Error((data && data.error) || "read failed");
  }

  // 按 index 对齐（服务端保序返回）：单文件带 error 的项降级为空输出，与旧逐文件兜底一致。
  return list.map((_p, i) => {
    const r = data.results[i];
    if (!r || r.error) return { content: "", truncated: false };
    return { content: typeof r.content === "string" ? r.content : "", truncated: Boolean(r.truncated) };
  });
}

/* ───────────────────────── 移动文件（拖拽） ───────────────────────── */

/** 从路径形态推断是否 Windows：有盘符（C:\）、UNC（\\host）、或含 \ 且不含 / → Windows。 */
function looksLikeWindowsPath(p) {
  const s = String(p || "");
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true; // 盘符：C:\ 或 C:/
  if (/^\\\\/.test(s)) return true; // UNC：\\host\share
  if (s.includes("\\") && !s.includes("/")) return true; // 纯反斜杠分隔
  return false;
}

/** PowerShell 双引号内 quoting：转义 ` $ "（反引号是 PS 转义符）。 */
function psQuote(s) {
  return `"${String(s).replace(/[`$"]/g, "`$&")}"`;
}

/** POSIX sh 双引号内 quoting：转义 \ ` $ "。 */
function shQuote(s) {
  return `"${String(s).replace(/[\\`$"]/g, "\\$&")}"`;
}

/**
 * 移动/重命名文件：在执行端上跑一条 shell 命令（Windows Move-Item / Unix mv）。
 * OS 从源/目标路径形态推断（looksLikeWindowsPath）；各自做 shell quoting。
 * @param {object} session
 * @param {string} deviceId
 * @param {string} oldPath 源绝对路径
 * @param {string} newPath 目标绝对路径
 * @returns {Promise<{ ok:boolean, error?:string }>}
 */
export async function cocoderMoveFile(session, deviceId, oldPath, newPath) {
  const src = String(oldPath || "");
  const dst = String(newPath || "");
  if (!src || !dst) return { ok: false, error: "缺少源或目标路径" };
  const win = looksLikeWindowsPath(src) || looksLikeWindowsPath(dst);
  // Windows 用 -Destination（不是第二个 -LiteralPath）；-LiteralPath 保证路径中的 [] 等不被当通配。
  const command = win
    ? `Move-Item -LiteralPath ${psQuote(src)} -Destination ${psQuote(dst)}`
    : `mv ${shQuote(src)} ${shQuote(dst)}`;
  try {
    const data = await callCocoderApi(session, "exec_command", { device_id: deviceId, command });
    if (data && data.ok === false) {
      return { ok: false, error: String(data.error || data.stderr || "move failed") };
    }
    // 命令跑起来但非零退出（工具回传 exit_code/returncode）：也算失败，把 stderr 抛给横幅。
    const code = data && (data.exit_code ?? data.returncode ?? data.exitCode ?? data.code);
    if (Number.isFinite(code) && code !== 0) {
      return { ok: false, error: String(data.stderr || data.error || `exit ${code}`).trim() || `exit ${code}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * 在执行端跑一条 shell 命令（通用出口；文件移动走 cocoderMoveFile 的专用封装）。
 * 注意执行端约束（runtime_service.exec_workspace_command）：
 *   - stdout/stderr 各只保留末尾 12000 字符——大输出别走返回值，重定向到文件再用 read_file 读回；
 *   - Unix 侧经 `$SHELL -il` + PTY 执行（bash/zsh 都可能），返回的 stdout 混有终端噪声/回显/CRLF；
 *   - 命令串必须能被 shlex.split 解析（引号要平衡）。
 * 返回 { ok, stdout, stderr, exitCode, error }；transport/HTTP 错误照抛（AbortError 透传）。
 * @param {object} p { session, deviceId, command, signal }
 */
export async function cocoderExecCommand({ session, deviceId, command, signal }) {
  const data = await callCocoderApi(session, "exec_command", { device_id: deviceId, command: String(command || "") }, { signal });
  const code = data && (data.exit_code ?? data.returncode ?? data.exitCode ?? data.code);
  return {
    ok: data?.ok !== false,
    stdout: typeof data?.stdout === "string" ? data.stdout : "",
    stderr: typeof data?.stderr === "string" ? data.stderr : "",
    exitCode: Number.isFinite(code) ? Number(code) : null,
    error: data?.ok === false ? String(data.error || "exec failed") : null,
  };
}

/**
 * 写文件文本。走 POST /api/cocoder/write_file（整文件覆盖写）。返回 { ok }。
 * @param {object} p { session, deviceId, path, content, signal }
 */
export async function cocoderWriteFile({ session, deviceId, path, content, signal }) {
  const data = await callCocoderApi(
    session,
    "write_file",
    { device_id: deviceId, path, content: String(content ?? "") },
    { signal },
  );
  if (data && data.ok === false) {
    throw new Error(data.error || "write failed");
  }
  return { ok: true };
}

/**
 * 纯 stat（**绝不 fallback 到 read_file**）。返回 { sizeBytes, mtime, headHash } | 抛错。
 *
 * 与 cocoderProbeFile 的区别是要命的：那个在执行端不支持 stat 时会退化成 read_file 读文件头，
 * 对文本文件无所谓，但媒体路径调它 = 把一个 4GB 的 mp4 送进执行端的文本读取路径。
 * 媒体分支只能用这个；执行端不支持 stat 就直接失败（UI 提示升级），不许退化。
 * @param {object} p { session, deviceId, path, signal }
 */
export async function cocoderStatFile({ session, deviceId, path, signal }) {
  const data = await callCocoderApi(session, "stat_file", { device_id: deviceId, path }, { signal });
  if (data && data.ok === false) throw new Error(data.error || "stat failed");
  return {
    sizeBytes: Number.isFinite(data.size_bytes) ? data.size_bytes : null,
    mtime: Number.isFinite(data.mtime) ? data.mtime : null,
    headHash: data.head_hash ?? null,
  };
}

/**
 * 把执行端上的一个媒体文件推到预览 COS 桶，拿回可直接喂给 <img>/<video> 的 HTTPS URL。
 * 服务端 POST /api/cocoder/preview_url → 执行端 local_file_to_preview_url。
 *
 * 产物落独立预览桶（COCODER_PREVIEW/，7 天生命周期），**不进聊天附件体系**。
 * 扩展名白名单由执行端强制（前端 cocoderFileKind.MEDIA_EXTS 与之对偶）。
 * 老执行端无 executor.files.preview_url 能力位 → 服务端 400 "missing capabilities"，
 * 这里抛错，调用方据此提示「升级执行端」（见 isMissingPreviewCapability）。
 * @param {object} p { session, deviceId, path, signal }
 * @returns {Promise<{ url, filename, mimeType, sizeBytes }>}
 */
export async function cocoderPreviewUrl({ session, deviceId, path, signal }) {
  const data = await callCocoderApi(session, "preview_url", { device_id: deviceId, path }, { signal });
  if (data && data.ok === false) throw new Error(data.error || "preview failed");
  const url = String(data.url || "").trim();
  if (!url) throw new Error("预览服务未返回 URL");
  return {
    url,
    filename: String(data.filename || ""),
    mimeType: String(data.mime_type || ""),
    sizeBytes: Number.isFinite(data.size_bytes) ? data.size_bytes : null,
  };
}

/** 错误是否为「执行端太老、没有预览能力」——UI 据此出升级提示而不是通用报错。 */
export function isMissingPreviewCapability(err) {
  const msg = String(err?.message || err || "");
  return /missing capabilities/i.test(msg) && /preview_url/i.test(msg);
}

/**
 * 预览 URL 缓存 + 在途去重。
 *
 * 【为什么必须有】服务端每次上传都生成新的 COS key（`<8hex>_<分钟戳>_<原名>`，无去重），
 * 所以「切走再切回 / 重挂实例 / 双实例并发」各会多产生一个 COS 对象。缓存键带上 size+mtime：
 * 文件在执行端被改过 → 键变 → 自动重新上传，不会拿到过期画面。
 * 只在内存里（Map），进程重启即失效——预览桶 7 天生命周期本来就把陈旧对象兜住了。
 */
const previewUrlCache = new Map(); // cacheKey → { url, filename, mimeType, sizeBytes }
const previewUrlInflight = new Map(); // cacheKey → Promise

function previewCacheKey(deviceId, path, sizeBytes, mtime) {
  return `${deviceId} ${path} ${sizeBytes ?? ""} ${mtime ?? ""}`;
}

/**
 * 带缓存的预览 URL 获取。同一 (device, path, size, mtime) 只上传一次；
 * 并发调用共享同一个在途 Promise（切 tab 时前后两个实例同时要图不会双传）。
 * @param {object} p { session, deviceId, path, sizeBytes, mtime, signal }
 */
export async function cocoderPreviewUrlCached({ session, deviceId, path, sizeBytes, mtime, signal }) {
  const key = previewCacheKey(deviceId, path, sizeBytes, mtime);
  const hit = previewUrlCache.get(key);
  if (hit) return hit;
  const inflight = previewUrlInflight.get(key);
  // 注意：在途 Promise 刻意不接 signal —— 它是共享的，一个调用方 abort 不该掐掉另一个的上传。
  if (inflight) return inflight;

  const p = cocoderPreviewUrl({ session, deviceId, path, signal })
    .then((res) => {
      previewUrlCache.set(key, res);
      return res;
    })
    .finally(() => {
      previewUrlInflight.delete(key);
    });
  previewUrlInflight.set(key, p);
  return p;
}

/**
 * 媒体深层元数据（编码 / 帧率 / 像素格式 / 码率 / 容器）。POST /api/cocoder/media_info
 * → 服务端对预览桶里的那个 URL 跑一次 ffprobe（只读文件头，不下载整个文件）。
 *
 * 前端自己能拿到的（宽高、时长、大小、扩展名）**不走这条路**——那些是 DOM 上的零成本属性。
 * 这里只补浏览器拿不到的：codec / profile / fps / pix_fmt / bit_rate。
 * 按 URL 缓存：URL 本身已含内容指纹（预览上传每次生成新 key），同 URL 结果必然相同。
 * @param {object} p { session, url, signal }
 */
const mediaInfoCache = new Map(); // url → info
const mediaInfoInflight = new Map(); // url → Promise

export async function cocoderMediaInfo({ session, url, signal }) {
  const key = String(url || "");
  if (!key) throw new Error("url is required");
  const hit = mediaInfoCache.get(key);
  if (hit) return hit;
  const inflight = mediaInfoInflight.get(key);
  if (inflight) return inflight;

  const p = callCocoderApi(session, "media_info", { url: key }, { signal })
    .then((data) => {
      if (!data || data.ok === false) throw new Error((data && data.error) || "probe failed");
      mediaInfoCache.set(key, data);
      return data;
    })
    .finally(() => {
      mediaInfoInflight.delete(key);
    });
  mediaInfoInflight.set(key, p);
  return p;
}

/** 丢弃某个文件的预览缓存（手动刷新按钮用）。不传 path 则清空整个缓存。 */
export function invalidatePreviewUrl(deviceId, path) {
  if (!deviceId && !path) {
    previewUrlCache.clear();
    return;
  }
  const prefix = `${deviceId} ${path} `;
  for (const k of previewUrlCache.keys()) {
    if (k.startsWith(prefix)) previewUrlCache.delete(k);
  }
}

// local_stat_file 一旦被判定为「未部署」，该执行端后续直接走 read fallback，不再每次都白试一遍 stat。
// 按 device 记（而非全局布尔）：一台旧执行端不能把其它执行端也拖进 read_file fallback。
const statToolUnavailableDevices = new Set();

/**
 * 廉价探测文件是否被外部改动：优先走 local_stat_file（只 stat + 前 512 字节 crc32，不传内容），
 * 工具未注册时 fallback 到 local_read_file 读头部若干行。签名与返回形状不变：
 * 返回 { totalBytes, totalLines, headHash }（stat 分支把 mtime 折进 headHash，line 数不可得置 null）。
 * @param {object} p { session, deviceId, path, headLines, signal }
 */
export async function cocoderProbeFile({ session, deviceId, path, headLines = 48, signal }) {
  const devKey = String(deviceId || "");
  if (!statToolUnavailableDevices.has(devKey)) {
    try {
      const data = await callCocoderApi(session, "stat_file", { device_id: deviceId, path }, { signal });
      if (data && data.ok === false) throw new Error(data.error || "stat failed");
      return {
        totalBytes: Number.isFinite(data.size_bytes) ? data.size_bytes : null,
        totalLines: null,
        // head_hash 叠 mtime：内容头变 / 文件被重写（mtime 跳）都会让 headHash 变，覆盖面比纯 size 更广。
        headHash: `${data.head_hash ?? ""}:${data.mtime ?? ""}`,
      };
    } catch (e) {
      const msg = String(e?.message || e);
      // 判定口径对齐 cocoderProbeStat：仅「工具未部署」类错误才切 fallback。
      // 不得含宽泛的 "not found"——设备瞬时离线（device not found）/ 文件被删（file not found）/
      // 路由 404（Not Found）都会命中它，曾把 stat 永久误禁、让轮询整体退化成 read_file 洪泛。
      if (/not testable|unknown local tool|local_stat_file/i.test(msg)) {
        statToolUnavailableDevices.add(devKey); // 工具未部署：该执行端切到 read fallback，之后不再试 stat
      } else {
        throw e; // 真实错误（文件不存在 / 执行端离线 / abort）照常抛，交调用方兜底
      }
    }
  }
  // fallback：老的 read-based probe（offset/limit 是行语义；total_bytes 反映真实全长）。
  const data = await callCocoderApi(
    session,
    "read_file",
    { device_id: deviceId, path, offset: 1, limit: headLines },
    { signal },
  );
  if (data && data.ok === false) throw new Error(data.error || "probe failed");
  const head =
    typeof data.content === "string"
      ? data.content
      : typeof data.text === "string"
        ? data.text
        : "";
  return {
    totalBytes: Number.isFinite(data.total_bytes) ? data.total_bytes : null,
    totalLines: Number.isFinite(data.total_lines) ? data.total_lines : null,
    headHash: cheapHash(head),
  };
}

/** 轻量 32-bit 字符串哈希（FNV-1a 变体）；仅用于「内容是否变了」的启发式比对，非加密。 */
function cheapHash(s) {
  let h = 0x811c9dc5;
  const str = String(s || "");
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

/**
 * 全局内容检索（Cocoder 全局搜索）：POST /api/cocoder/search_files → 执行端 tree_grep 引擎。
 * 服务端契约（server.py cocoder_search_files）：body { device_id, query, path?, is_regex?, case_sensitive?, max_results?, include_patterns?, exclude_patterns? }；
 * exclude_patterns（string[]，gitignore 子集：目录名/名称 glob/尾 / 目录限定/含 / 根锚定路径，
 * 不支持 ! 与 **）：不传→执行端默认排除列表；传数组（含空数组=全不排除）完全按传入的算。
 * include_patterns（string[]，语法同上，语义对偶）：files to include，命中的文件才参与搜索；
 * 不传/空数组 = 不限制。命中 = 匹配 include 且不匹配 exclude。
 * 返回 { ok, base_path, files:[{ path(相对 base_path、/ 分隔), matches:[{line,col,text}], matches_truncated? }],
 *        file_count, total_matches, truncated, truncate_reason, files_scanned, elapsed_ms } | { ok:false, error }。
 * 硬上限（产品确认）：max_results 200 / 单文件 1.5MB / 总超时 10s / 单行前截 10k。
 * 旧执行端（无 executor.files.search 能力）→ 服务端 400 "missing capabilities"（callCocoderApi 抛错），
 * 调用方以此判「需升级执行端」；非法正则等工具级失败是 200 + ok:false → 这里转抛 Error。
 * 返回规范化：{ baseAbs, files:[{ relPath, absPath, matches:[{line,col,text}], matchesTruncated }],
 *              fileCount, totalMatches, truncated, truncateReason, elapsedMs }。
 * @param {object} p { session, deviceId, query, path, isRegex, caseSensitive, maxResults, includePatterns, excludePatterns, signal }
 */
export async function cocoderSearchFiles({ session, deviceId, query, path, isRegex, caseSensitive, maxResults, includePatterns, excludePatterns, signal }) {
  const body = { device_id: deviceId, query: String(query ?? "") };
  if (path) body.path = String(path);
  if (typeof isRegex === "boolean") body.is_regex = isRegex;
  if (typeof caseSensitive === "boolean") body.case_sensitive = caseSensitive;
  if (Number.isFinite(maxResults)) body.max_results = maxResults;
  // include 空数组与不传等价（都是不限制），trim 后为空就不带字段；exclude 的空数组
  // 有语义（= 全不排除，覆盖执行端默认列表），必须照传。
  if (Array.isArray(includePatterns)) {
    const inc = includePatterns.map((p) => String(p || "").trim()).filter(Boolean);
    if (inc.length) body.include_patterns = inc;
  }
  if (Array.isArray(excludePatterns)) body.exclude_patterns = excludePatterns.map((p) => String(p || "").trim()).filter(Boolean);
  const data = await callCocoderApi(session, "search_files", body, { signal });
  if (data && data.ok === false) throw new Error(data.error || "search failed");
  const baseAbs = String(data.base_path || path || "");
  const files = (Array.isArray(data.files) ? data.files : []).map((f) => {
    const relPath = String(f?.path || "");
    return {
      relPath,
      absPath: pathJoin(baseAbs, relPath),
      matches: (Array.isArray(f?.matches) ? f.matches : []).map((m) => ({
        line: Number(m?.line) || 1,
        col: Number(m?.col) || 1,
        text: typeof m?.text === "string" ? m.text : "",
      })),
      matchesTruncated: Boolean(f?.matches_truncated),
    };
  });
  return {
    baseAbs,
    files,
    fileCount: Number.isFinite(data.file_count) ? data.file_count : files.length,
    totalMatches: Number.isFinite(data.total_matches)
      ? data.total_matches
      : files.reduce((n, f) => n + f.matches.length, 0),
    truncated: Boolean(data.truncated),
    truncateReason: data.truncate_reason ? String(data.truncate_reason) : null,
    elapsedMs: Number.isFinite(data.elapsed_ms) ? data.elapsed_ms : null,
  };
}

/** 在线执行端列表。返回 [{ deviceId, name, online, capabilities }]（在线在前）。 */
export async function cocoderListDevices({ session, signal }) {
  const url = `${baseUrl(session)}/api/local_executor/devices`;
  const res = await fetch(url, { headers: authHeaders(session), signal });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const list = Array.isArray(data?.devices) ? data.devices : [];
  return list
    .map((d) => ({
      deviceId: String(d?.device_id || "").trim(),
      name: String(d?.device_name || d?.name || d?.hostname || "").trim() || String(d?.device_id || ""),
      online: Boolean(d?.online),
      // 注：capabilities 只上报能力大类（executor.files.read 等），不区分 core 版本；
      // local_stat_file 复用 executor.files.read，旧 core 也声明它 → 判断 stat 支持得靠 cocoderProbeStat 实探。
      capabilities: Array.isArray(d?.capabilities) ? d.capabilities : [],
    }))
    .filter((d) => d.deviceId);
}

/**
 * 本对话里 **agent 自己开的、此刻还活着的**交互式终端（补同步用）。
 *
 * 终端 tab 的可见性来自会话布局桶，而布局桶是**创建时刻的快照**：关掉工作区会把整个 cocoder
 * 子桶清掉（只 detach 不 kill），PTY 还在执行端上活着、agent 还在用，用户却再也看不到；
 * agent 在用户没开工作区时建的终端更是从一开始就没投影进来。这个端点回答「哪些该被接回」。
 *
 * 返回 [{ deviceId, termId, cwd, bufferedBytes, totalLines, attached }]。
 */
export async function cocoderListAgentTerminals({ session, conversationId, signal }) {
  const data = await callCocoderApi(session, "terminals", { conversation_id: conversationId }, { signal });
  const list = Array.isArray(data?.terminals) ? data.terminals : [];
  return list
    .map((t) => ({
      deviceId: String(t?.device_id || "").trim(),
      termId: String(t?.term_id || "").trim(),
      cwd: String(t?.cwd || ""),
      bufferedBytes: Number(t?.buffered_bytes) || 0,
      totalLines: Number(t?.total_lines) || 0,
      attached: Boolean(t?.attached),
    }))
    .filter((t) => t.deviceId && t.termId);
}

// deviceId → boolean（是否支持 local_stat_file）。一次探明后缓存，避免每次开文件都重探。
const statSupportCache = new Map();

/**
 * 探测某执行端是否支持 local_stat_file（= 是否新版 core）。对工作区根做一次 stat：
 *   - 成功 / 「不是文件」「文件不存在」等工具级报错 → 工具存在 → 支持；
 *   - 「Unknown local tool」「not testable」→ 工具未部署 → 不支持；
 *   - 网络/离线/abort 等非工具级错误 → 判为支持但**不缓存**，下次再探。
 * 返回 { ok:boolean, error?, cached? }。
 */
export async function cocoderProbeStat({ session, deviceId, signal }) {
  const key = String(deviceId || "");
  if (!key) return { ok: false };
  if (statSupportCache.has(key)) return { ok: statSupportCache.get(key), cached: true };
  try {
    const resp = await callCocoderApi(session, "stat_file", { device_id: deviceId, path: "" }, { signal });
    // 工具级失败（含执行端 "Unknown local tool:..."）服务端以 HTTP 200 + { ok:false, error } 返回
    // → 必须检查 resp.ok，否则旧执行端会被误判为支持。
    const errMsg = (resp && resp.ok === false && (resp.error || resp.detail)) ? String(resp.error || resp.detail) : "";
    if (errMsg && /unknown local tool|not testable/i.test(errMsg)) {
      statSupportCache.set(key, false);
      return { ok: false, error: errMsg };
    }
    if (errMsg && /not a file|does not exist|is required|failed to stat/i.test(errMsg)) {
      statSupportCache.set(key, true); // 工具跑到了校验分支 → 存在
      return { ok: true, error: errMsg };
    }
    if (errMsg) {
      // 其他工具级错误：暂不缓存，下次再探
      return { ok: true, error: errMsg };
    }
    statSupportCache.set(key, true);
    return { ok: true };
  } catch (e) {
    const msg = String(e?.message || e);
    if (/unknown local tool|not testable/i.test(msg)) {
      statSupportCache.set(key, false);
      return { ok: false, error: msg };
    }
    if (/not a file|does not exist|is required|failed to stat/i.test(msg)) {
      statSupportCache.set(key, true);
      return { ok: true, error: msg };
    }
    // 离线/网络/abort：不确定，判支持但不缓存，留待下次重探。
    return { ok: true, error: msg };
  }
}

/* ───────────────────────── 计时辅助（Cocoder git 批量通道的性能日志） ─────────────────────────
 * gitBatch/provider 会在冷启慢路径埋点计时（rev-parse / 19 条批 / read-phase 等）。默认关闭，
 * 仅当本地开关 `cocoder.gitTiming` 打开时才走高精度时钟并打印，避免污染 console。 */

/** 计时开关：本地设置 `cocoder.gitTiming` 为 true 时开启（默认关）。读失败一律当关。 */
export function cocoderTimingOn() {
  try {
    return window.localSettings?.get?.("cocoder.gitTiming", false) === true;
  } catch {
    return false;
  }
}

/** 高精度时钟（performance.now 优先），与 regenerateTimer 一致。计时关时调用方本就不该用其返回值。 */
export function timingNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/** 计时日志：仅在 cocoderTimingOn() 为真时打印一行 `[cocoder git timing] …`。 */
export function timingLog(msg) {
  if (!cocoderTimingOn()) return;
  // eslint-disable-next-line no-console
  console.log(`[cocoder git timing] ${String(msg || "")}`);
}
