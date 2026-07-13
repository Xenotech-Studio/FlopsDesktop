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
  const baseAbs = String(data.base_path || path || "");
  const raw = Array.isArray(data.entries) ? data.entries : [];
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

/** 读文件文本。返回 { content, truncated }。 */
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
  return { content, truncated: Boolean(data.truncated) };
}

/** 在线执行端列表。返回 [{ deviceId, name, online }]（在线在前）。 */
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
    }))
    .filter((d) => d.deviceId);
}
