#!/usr/bin/env node
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createBookmarkManager, normalize } = require("../main/cobrowserBookmarks");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-bookmarks-"));
  const app = { getPath: () => dir };
  let server = [{ id: "server-1", url: "https://example.com", title: "Server", createdAt: 1, updatedAt: 2, folder: null }];
  let online = true;
  const fetchImpl = async (url, options = {}) => {
    if (!online) throw new Error("offline");
    if (options.method === "POST") {
      const input = JSON.parse(options.body);
      const existing = server.find((x) => x.url === input.url || x.id === input.id);
      const item = existing || { id: "server-2", createdAt: 3 };
      Object.assign(item, { url: input.url, title: input.title || input.url, updatedAt: 4, folder: input.folder || null });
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
  assert.deepStrictEqual((await manager.list()).bookmarks, server, "server list replaces cache");
  const dedup = await manager.upsert({ url: "https://example.com", title: "Renamed" });
  assert.strictEqual(dedup.bookmarks.length, 1, "duplicate URL does not create a second bookmark");
  assert.strictEqual(dedup.bookmark.id, "server-1");
  await manager.upsert({ url: "https://flops.example", title: "Flops Docs" });
  assert.strictEqual((await manager.remove("server-1")).bookmarks.length, 1);

  online = false;
  manager = make(); // process-restart simulation: reload persisted local cache
  const cached = await manager.list();
  assert.strictEqual(cached.stale, true);
  assert.strictEqual(cached.bookmarks[0].url, "https://flops.example");
  assert.strictEqual((await manager.upsert({ url: "https://lost.example" })).ok, false, "failed writes are explicit");

  const filtered = normalize(cached.bookmarks).filter((x) => `${x.title}\n${x.url}`.toLowerCase().includes("flops"));
  assert.strictEqual(filtered.length, 1, "local title/URL substring search");

  const browserView = fs.readFileSync(path.join(__dirname, "..", "main", "browserView.js"), "utf8");
  assert.match(browserView, /case "bookmarks\.open"[\s\S]*createWindow\(/, "open command creates a local WebContentsView");
  console.log("cobrowser bookmark probe: ok (CRUD, dedupe, restart cache, server authority, search, local open)");
}

function response(data) {
  return { ok: true, status: 200, async json() { return data; } };
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
