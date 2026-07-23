/**
 * Cocoder 文件系统客户端：走「直连工具通道」 POST /api/tools/test（绕过 LLM agent 回合，
 * ≈ 网络 RTT + 磁盘），在指定执行端（device_id）上按需 list/read 文件。
 *
 * 后端契约（server.py）：
 *   POST {server_base_url}/api/tools/test
 *   body: { domain_path, tool_name, arguments: { device_id, ... } }
 *   header: Authorization: Bearer <access_token>
 *   返回：工具结果 dict（成功即 tool 原样输出；失败为 { success:false, error }）
 *   local_list_files → { ok, base_path, entries:[{ path(相对 base_path), type:"dir"|"file", depth }] }
 *   local_read_file  → { content, truncated?, ... }
 *   GET {server_base_url}/api/local_executor/devices → { devices:[{ device_id, device_name, online }] }
 */

const LOCAL_BASIC_DOMAIN = "/tools/on_executor/basic";

function baseUrl(session) {
  return String(session?.server_base_url || "").trim().replace(/\/$/, "");
}

function authHeaders(session) {
  const h = { "Content-Type": "application/json" };
  const tok = String(session?.access_token || "").trim();
  if (tok) h.Authorization = `Bearer ${tok}`;
  return h;
}

/** 调一个可测试工具（local_*）。返回工具结果 dict；抛错交调用方兜底。 */
async function callTool(session, toolName, args, { signal } = {}) {
  const url = `${baseUrl(session)}/api/tools/test`;
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(session),
    body: JSON.stringify({
      domain_path: LOCAL_BASIC_DOMAIN,
      tool_name: toolName,
      arguments: args || {},
    }),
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
  const data = await callTool(
    session,
    "local_list_files",
    // max_depth:0 → 只要直接子项。后端 os.walk 在 max_depth 边界上会顺带吐出「下一层」
    // （rel 形如 "A/x"、"B/x"），basename 撞名会造成候选重复、且 absPath 会被错拼掉中间段。
    { device_id: deviceId, path, max_depth: 0 },
    { signal },
  );
  if (data && data.success === false) throw new Error(data.error || "list failed");
  return normalizeListing(data, path);
}

/**
 * 批量列目录：一次 POST /api/cocoder/list_dirs 把多个目录列举全发出去（服务端并发跑 local_list_files），
 * 供文件树嵌套展开/会话恢复时一把加载，避开逐目录发 /api/tools/test 的并发竞态。
 * 返回 { [path]: { ok:true, baseAbs, entries } | { ok:false, error } }（entries 已规范化，与 cocoderListDir 同形）。
 * 批量请求整体失败（网络/HTTP 错）时降级为逐个 cocoderListDir 并发兜底。
 * @param {object} session
 * @param {string} deviceId
 * @param {string[]} paths
 * @param {object} [opts] { signal }
 */
export async function cocoderListDirsBatch(session, deviceId, paths, { signal } = {}) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === "string" && p) : [];
  if (!list.length) return {};

  const fallbackOne = async (path) => {
    try {
      const { entries } = await cocoderListDir({ session, deviceId, path, signal });
      return { ok: true, entries };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  };
  const fallbackAll = async () => {
    const settled = await Promise.all(list.map((p) => fallbackOne(p).then((r) => [p, r])));
    return Object.fromEntries(settled);
  };

  let data = null;
  try {
    const res = await fetch(`${baseUrl(session)}/api/cocoder/list_dirs`, {
      method: "POST",
      headers: authHeaders(session),
      body: JSON.stringify({ device_id: deviceId, paths: list }),
      signal,
    });
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    // 端点缺失（旧 server 未部署批量 API）或任何非 2xx → 逐个兜底。
    if (!res.ok || !data || data.ok === false || typeof data.results !== "object") {
      return fallbackAll();
    }
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    return fallbackAll();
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
  const args = { device_id: deviceId, path };
  if (Number.isFinite(offset)) args.offset = offset;
  if (Number.isFinite(limit)) args.limit = limit;
  const data = await callTool(session, "local_read_file", args, { signal });
  if (data && data.success === false) throw new Error(data.error || "read failed");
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
    const data = await callTool(session, "local_exec_command", { device_id: deviceId, command });
    if (data && (data.success === false || data.ok === false)) {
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
 * 写文件文本。走 local_write_file 直连通道（整文件覆盖写）。返回 { ok }。
 * @param {object} p { session, deviceId, path, content, signal }
 */
export async function cocoderWriteFile({ session, deviceId, path, content, signal }) {
  const data = await callTool(
    session,
    "local_write_file",
    { device_id: deviceId, path, content: String(content ?? "") },
    { signal },
  );
  if (data && (data.success === false || data.ok === false)) {
    throw new Error(data.error || "write failed");
  }
  return { ok: true };
}

// local_stat_file 一旦被判定为「未部署」，后续直接走 read fallback，不再每次都白试一遍 stat。
let statToolUnavailable = false;

/**
 * 廉价探测文件是否被外部改动：优先走 local_stat_file（只 stat + 前 512 字节 crc32，不传内容），
 * 工具未注册时 fallback 到 local_read_file 读头部若干行。签名与返回形状不变：
 * 返回 { totalBytes, totalLines, headHash }（stat 分支把 mtime 折进 headHash，line 数不可得置 null）。
 * @param {object} p { session, deviceId, path, headLines, signal }
 */
export async function cocoderProbeFile({ session, deviceId, path, headLines = 48, signal }) {
  if (!statToolUnavailable) {
    try {
      const data = await callTool(session, "local_stat_file", { device_id: deviceId, path }, { signal });
      if (data && data.success === false) throw new Error(data.error || "stat failed");
      return {
        totalBytes: Number.isFinite(data.size_bytes) ? data.size_bytes : null,
        totalLines: null,
        // head_hash 叠 mtime：内容头变 / 文件被重写（mtime 跳）都会让 headHash 变，覆盖面比纯 size 更广。
        headHash: `${data.head_hash ?? ""}:${data.mtime ?? ""}`,
      };
    } catch (e) {
      const msg = String(e?.message || e);
      if (/not testable|unknown local tool|local_stat_file|not found/i.test(msg)) {
        statToolUnavailable = true; // 工具未部署：切到 read fallback，之后不再试 stat
      } else {
        throw e; // 真实错误（文件不存在 / 执行端离线 / abort）照常抛，交调用方兜底
      }
    }
  }
  // fallback：老的 read-based probe（offset/limit 是行语义；total_bytes 反映真实全长）。
  const data = await callTool(
    session,
    "local_read_file",
    { device_id: deviceId, path, offset: 1, limit: headLines },
    { signal },
  );
  if (data && data.success === false) throw new Error(data.error || "probe failed");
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
    const resp = await callTool(session, "local_stat_file", { device_id: deviceId, path: "" }, { signal });
    // callTool 只对非 200 抛异常；执行端返回 {"success":false,"error":"Unknown local tool:..."}
    // 时仍是 HTTP 200 → 必须检查 resp.success，否则旧执行端会被误判为支持。
    const errMsg = (resp && !resp.success && (resp.error || resp.detail)) ? String(resp.error || resp.detail) : "";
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
