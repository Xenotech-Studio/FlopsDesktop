const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { normalizeBookmarkUrl } = require("./cobrowserBookmarkUrl");

function normalize(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items
    .filter((x) => x && x.id && x.url && !seen.has(String(x.url)) && seen.add(String(x.url)))
    .map((x) => ({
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

function createBookmarkManager({ app, getServer, fetchImpl = fetch }) {
  let memory = null;
  let memoryKey = "";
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
    if (!server.baseUrl || !server.token) throw new Error("尚未连接服务端");
    const res = await fetchImpl(`${String(server.baseUrl).replace(/\/+$/, "")}${pathname}`, {
      ...options,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}`, ...(options.headers || {}) },
    });
    let data = null;
    try { data = await res.json(); } catch (_e) {}
    if (!res.ok || !data || data.ok === false) throw new Error(data?.detail || data?.error || `服务端返回 ${res.status}`);
    return data;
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
    if (!url) return { ok: false, error: "请输入有效的 HTTP/HTTPS 网址" };
    try {
      const data = await request("/api/cobrowser/bookmarks", { method: "POST", body: JSON.stringify({ ...input, url }) });
      const current = readCache().filter((x) => x.id !== data.bookmark.id && x.url !== data.bookmark.url);
      return { ok: true, bookmark: data.bookmark, bookmarks: writeCache([data.bookmark, ...current]) };
    } catch (e) { return { ok: false, error: `收藏未保存：${String(e?.message || e)}` }; }
  };
  const remove = async (id) => {
    try {
      await request(`/api/cobrowser/bookmarks/${encodeURIComponent(String(id || ""))}`, { method: "DELETE" });
      return { ok: true, bookmarks: writeCache(readCache().filter((x) => x.id !== String(id || ""))) };
    } catch (e) { return { ok: false, error: `删除失败：${String(e?.message || e)}` }; }
  };
  return { list, upsert, remove, readCache };
}

module.exports = { createBookmarkManager, normalize, safeIconUrl };
