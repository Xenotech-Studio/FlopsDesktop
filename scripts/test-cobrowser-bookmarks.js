#!/usr/bin/env node
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createBookmarkManager, normalize } = require("../main/cobrowserBookmarks");
const { normalizeBookmarkUrl } = require("../main/cobrowserBookmarkUrl");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-bookmarks-"));
  const app = { getPath: () => dir };
  let server = [{ id: "server-1", url: "https://example.com/", title: "Server", createdAt: 1, updatedAt: 2, folder: null, iconUrl: "" }];
  let online = true;
  let nextId = 2;
  const fetchImpl = async (url, options = {}) => {
    if (!online) throw new Error("offline");
    if (options.method === "POST") {
      const input = JSON.parse(options.body);
      const existing = server.find((x) => (input.url && x.url === input.url) || x.id === input.id);
      const item = existing || { id: 'server-' + nextId++, createdAt: 3 };
      Object.assign(item, { url: input.url, title: input.title || input.url, updatedAt: 4, folder: input.folder || null });
      if (input.iconUrl !== undefined) item.iconUrl = input.iconUrl;
      if (input.type === 'folder') Object.assign(item, { type: 'folder', name: input.name });
      if (Object.hasOwn(input, 'parentFolderId')) item.parentFolderId = input.parentFolderId;
      if (!existing) server.unshift(item);
      return response({ ok: true, bookmark: item });
    }
    if (options.method === "DELETE") {
      const id = decodeURIComponent(url.split("/").pop());
      server = server.filter((x) => x.id !== id);
      return response({ ok: true, deleted: true });
    }
    return response({ ok: true, bookmarks: server });
  };
  const make = () => createBookmarkManager({ app, getServer: () => ({ baseUrl: "https://server", token: "t" }), fetchImpl });
  let manager = make();
  assert.deepStrictEqual((await manager.list()).bookmarks, normalize(server), "server list replaces cache");
  const dedup = await manager.upsert({ url: "https://example.com", title: "Renamed" });
  assert.strictEqual(dedup.bookmarks.length, 1, "duplicate URL does not create a second bookmark");
  assert.strictEqual(dedup.bookmark.id, "server-1");
  await manager.upsert({ url: "https://flops.example", title: "Flops Docs", iconUrl: "https://flops.example/touch.png" });
  assert.strictEqual((await manager.remove("server-1")).bookmarks.length, 1);

  online = false;
  manager = make(); // process-restart simulation: reload persisted local cache
  const cached = await manager.list();
  assert.strictEqual(cached.stale, true);
  assert.strictEqual(cached.bookmarks[0].url, "https://flops.example/");
  assert.strictEqual(cached.bookmarks[0].iconUrl, "https://flops.example/touch.png");
  const restartedCache = require('child_process').execFileSync(process.execPath, ['-e', `const {createBookmarkManager}=require(${JSON.stringify(path.resolve(__dirname, '../main/cobrowserBookmarks'))});console.log(JSON.stringify(createBookmarkManager({app:{getPath:()=>${JSON.stringify(dir)}},getServer:()=>({baseUrl:'https://server',token:'t'})}).readCache()))`], { encoding: 'utf8' });
  assert.strictEqual(JSON.parse(restartedCache)[0].iconUrl, "https://flops.example/touch.png", "URL survives a real new Node process");
  assert.strictEqual(normalize([{ id: "legacy", url: "https://legacy.example" }])[0].iconUrl, "");
  assert.strictEqual(normalize([{ id: "bad", url: "https://legacy.example", iconUrl: "data:image/png;base64,abc" }])[0].iconUrl, "");
  assert.strictEqual((await manager.upsert({ url: "https://lost.example" })).ok, false, "failed writes are explicit");
  const notFound = createBookmarkManager({ app, getServer: () => ({ baseUrl: "https://server", token: "t" }),
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ detail: "Not Found" }) }),
  });
  const unavailable = await notFound.list();
  assert.strictEqual(unavailable.warning, "HTTP_ERROR", "404 belongs to bookmark API, not the image cache");
  assert.strictEqual(unavailable.bookmarks[0].iconUrl, "https://flops.example/touch.png", "404 preserves cached icon URL");
  let writes = 0;
  const guarded = createBookmarkManager({ app, getServer: () => ({ baseUrl: "https://server", token: "t" }), fetchImpl: async () => { writes++; throw Error('unexpected write'); } });
  for (const value of ['', 'not a url', 'https://', 'javascript:alert(1)', 'data:text/html,test', 'file:///tmp/test', 'https://user:secret@example.com', 'https://example.com:99999', 'https://example.com/%oops']) {
    assert.equal(normalizeBookmarkUrl(value), '', value);
    assert.equal((await guarded.upsert({ url: value })).ok, false);
  }
  assert.equal(writes, 0, 'invalid URLs never reach storage');
  assert.equal(normalizeBookmarkUrl(' https://example.com/path?q=1 '), 'https://example.com/path?q=1');
  assert.equal(normalizeBookmarkUrl('http://localhost:8080/'), 'http://localhost:8080/');
  assert.equal(normalizeBookmarkUrl('https://[::1]/'), 'https://[::1]/');

  const filtered = normalize(cached.bookmarks).filter((x) => `${x.title}\n${x.url}`.toLowerCase().includes("flops"));
  assert.strictEqual(filtered.length, 1, "local title/URL substring search");
  online = true;
  const folderA = await manager.upsert({ type: 'folder', name: 'A', parentFolderId: null });
  const folderB = await manager.upsert({ type: 'folder', name: 'B', parentFolderId: null });
  assert.equal(folderB.bookmarks.filter(x => x.type === 'folder').length, 2, 'folders without URLs never deduplicate');
  await manager.upsert({ url: 'https://flops.example/', title: 'Moved', parentFolderId: folderA.bookmark.id });
  const restart = make().readCache();
  assert.equal(restart.filter(x => x.type === 'folder').length, 2);
  assert.equal(restart.find(x => x.url === 'https://flops.example/').parentFolderId, folderA.bookmark.id);
  const removed = await manager.remove(folderA.bookmark.id);
  assert.equal(removed.bookmarks.find(x => x.url === 'https://flops.example/').parentFolderId, null);
  assert.equal(removed.bookmarks.filter(x => x.type === 'folder').length, 1);

  const browserView = fs.readFileSync(path.join(__dirname, "..", "main", "browserView.js"), "utf8");
  assert.match(browserView, /case "bookmarks\.open"[\s\S]*createWindow\(/, "open command creates a local WebContentsView");
  console.log("cobrowser bookmark probe: ok (CRUD, dedupe, restart cache, server authority, search, local open)");
}

function response(data) {
  return { ok: true, status: 200, async json() { return data; } };
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
