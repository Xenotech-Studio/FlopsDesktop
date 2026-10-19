const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { normalizeBookmarkUrl } = require("./cobrowserBookmarkUrl");

function normalize(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items
    .filter((x) => x && x.id && (x.type === 'folder' || (x.url && !seen.has(String(x.url)) && seen.add(String(x.url)))))
    .map((x) => x.type === 'folder' ? {
      id: String(x.id), type: 'folder', name: String(x.name || '未命名文件夹'),
      parentFolderId: x.parentFolderId ? String(x.parentFolderId) : null,
      createdAt: Number(x.createdAt || 0), updatedAt: Number(x.updatedAt || 0),
    } : ({
      type: 'bookmark', parentFolderId: x.parentFolderId ? String(x.parentFolderId) : null,
      id: String(x.id), url: String(x.url), title: String(x.title || x.url),
      createdAt: Number(x.createdAt || 0), updatedAt: Number(x.updatedAt || 0),
      folder: x.folder == null || x.folder === "" ? null : String(x.folder),
      iconUrl: safeIconUrl(x.iconUrl),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function safeIconUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return "";
  try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : ""; } catch (_) { return ""; }
}

function createBookmarkManager({ app, getServer, fetchImpl = fetch, timeoutMs = 10000 }) {
  let memory = null;
  let memoryKey = "";
  const diagnostic = (entry) => {
    // Never log credentials, bookmark contents, or arbitrary server error bodies.
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    console.warn('[bookmarks]', line);
    try {
      const file = path.join(app.getPath('userData'), 'cobrowser-bookmark-diagnostics.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file + '.previous');
      fs.appendFileSync(file, line + '\n', { mode: 0o600 });
    } catch (_) {}
  };
  const failure = (code, status = null) => Object.assign(new Error(code), { code, status });
  const errorCode = (error) => error.name === 'TimeoutError' ? 'TIMEOUT' : typeof error.code === 'string' ? error.code : 'NETWORK_ERROR';
  const publicError = (error, operation) => ({
    ok: false, code: errorCode(error), status: error.status || null,
    error: error.status === 404 && operation !== 'delete' ? '服务端未提供收藏接口，请更新服务端' :
      [401, 403].includes(error.status) ? '登录或权限失效，请重新登录' :
      error.code === 'INVALID_RESPONSE' ? '未能确认保存结果，请重试' :
      operation === 'delete' ? '未删除，请重试' : '未保存，请重试',
  });
  const cacheIdentity = () => {
    const server = getServer();
    let subject = "";
    try {
      const part = String(server.token || "").split(".")[1];
      subject = String(JSON.parse(Buffer.from(part, "base64url").toString("utf8"))?.sub || "");
    } catch (_e) {}
    // Never share an offline cache between signed-in users. JWT subject is stable across refreshes;
    // opaque-token deployments fall back to a non-reversible token digest.
    return crypto.createHash("sha256").update(`${server.baseUrl || ""}\n${subject || server.token || "anonymous"}`).digest("hex").slice(0, 20);
  };
  const cachePath = () => path.join(app.getPath("userData"), `cobrowser-bookmarks-${cacheIdentity()}.json`);
  const readCache = () => {
    const key = cachePath();
    if (memoryKey !== key) { memory = null; memoryKey = key; }
    if (memory) return memory;
    try {
      const parsed = JSON.parse(fs.readFileSync(key, "utf8"));
      memory = normalize(Array.isArray(parsed) ? parsed : parsed?.bookmarks);
    } catch (_e) { memory = []; }
    return memory;
  };
  const writeCache = (items) => {
    const key = cachePath();
    if (memoryKey !== key) memoryKey = key;
    memory = normalize(items);
    try {
      const target = key;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, bookmarks: memory }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (_e) {}
    return memory;
  };
  const request = async (pathname, options = {}) => {
    const server = getServer();
    const method = options.method || 'GET';
    const route = pathname.replace(/\/bookmarks\/.+$/, '/bookmarks/:id');
    try {
      if (!server.baseUrl || !server.token) throw failure('NOT_CONNECTED');
      const res = await fetchImpl(`${String(server.baseUrl).replace(/\/+$/, "")}${pathname}`, {
        ...options,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}`, ...(options.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { if (error.name === 'TimeoutError') throw error; }
      if (!res.ok) throw failure('HTTP_ERROR', res.status);
      if (!data || data.ok === false) throw failure('INVALID_RESPONSE', res.status);
      if (method === 'POST' && (!data.bookmark?.id || (data.bookmark.type === 'folder' ? !data.bookmark.name : !normalizeBookmarkUrl(data.bookmark?.url)))) throw failure('INVALID_RESPONSE', res.status);
      if (method === 'GET' && !Array.isArray(data.bookmarks)) throw failure('INVALID_RESPONSE', res.status);
      if (method === 'DELETE' && data.deleted !== true) throw failure('INVALID_RESPONSE', res.status);
      return data;
    } catch (error) {
      diagnostic({ method, route, status: error.status || null, code: errorCode(error) });
      throw error;
    }
  };
  const list = async () => {
    try {
      const data = await request("/api/cobrowser/bookmarks");
      return { ok: true, bookmarks: writeCache(data.bookmarks), stale: false };
    } catch (e) {
      return { ok: true, bookmarks: readCache(), stale: true, warning: String(e?.message || e) };
    }
  };
  const upsert = async (input) => {
    const url = normalizeBookmarkUrl(input?.url);
    const isFolder = input?.type === 'folder';
    if (isFolder ? !String(input.name || '').trim() : !url) return { ok: false, error: isFolder ? "请输入文件夹名称" : "请输入有效的 HTTP/HTTPS 网址" };
    try {
      const data = await request("/api/cobrowser/bookmarks", { method: "POST", body: JSON.stringify({ ...input, url }) });
      const current = readCache().filter((x) => x.id !== data.bookmark.id && (!data.bookmark.url || x.url !== data.bookmark.url));
      return { ok: true, bookmark: data.bookmark, bookmarks: writeCache(data.bookmarks || [data.bookmark, ...current]) };
    } catch (e) { return publicError(e, 'save'); }
  };
  const remove = async (id) => {
    try {
      const data = await request(`/api/cobrowser/bookmarks/${encodeURIComponent(String(id || ""))}`, { method: "DELETE" });
      return { ok: true, bookmarks: writeCache(data.bookmarks || readCache().filter((x) => x.id !== String(id || "")).map(x => x.parentFolderId === id ? { ...x, parentFolderId: null } : x)) };
    } catch (e) { return publicError(e, 'delete'); }
  };
  return { list, upsert, remove, readCache };
}

module.exports = { createBookmarkManager, normalize, safeIconUrl };
