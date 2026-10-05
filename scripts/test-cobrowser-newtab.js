/* Isolated Electron integration test; no real account/server or running desktop state.
 * Run: ./node_modules/.bin/electron scripts/test-cobrowser-newtab.js
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { app, BrowserWindow, webContents, nativeTheme } = require("electron");
const root = path.resolve(__dirname, "..");
if (process.argv.includes("--packaged-home")) Object.defineProperty(app, "isPackaged", { value: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "flops-newtab-test-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const browser = require("../main/browserView");
const ctx = { origin: "user", conversationId: "newtab-test" };
const cmd = (name, args = {}) => browser.execCommand(name, args, ctx);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gid = "newtab-0123456789abcdef";
let exists = true;
const syncs = [];
let server;
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Timed out waiting for browser state");
}
app.whenReady().then(async () => {
  server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : {};
    const record = { window_id: gid, special: "newtab", executor_id: "", url: "flops://newtab", owner_conversation_id: ctx.conversationId };
    let reply = { ok: true };
    if (req.url.startsWith("/api/cobrowser/windows?")) reply.windows = exists ? [record] : [];
    else if (req.url === "/api/cobrowser/windows/open") { exists = true; reply.window = record; }
    else if (req.url === "/api/cobrowser/windows/close") { exists = false; reply.action = "removed"; }
    else if (req.url === "/api/cobrowser/windows/sync") syncs.push(data);
    else if (req.url.startsWith("/api/cobrowser/executor_windows")) reply.window_ids = exists ? [gid] : [];
    else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<title>Search result</title><h1>Local result</h1>");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const main = new BrowserWindow({ show: false, width: 900, height: 700 });
  await main.loadURL("about:blank");
  browser.configure({ getMainWindow: () => main, app, appRoot: root });
  await cmd("env.identify", { executorId: "device-mac", serverBaseUrl: base, accessToken: "test-only" });
  const created = await cmd("tab.new", {});
  assert.equal(created.id, gid);
  const page = await until(() => webContents.getAllWebContents().find((wc) => wc.getURL().endsWith("/cobrowser-home.html") && !wc.isLoading()));
  await cmd("tab.new", { windowId: gid, url: "flops://newtab" });
  assert.equal((await cmd("get_state")).tabs.length, 1, "repeated reads reuse one local entity");
  assert.equal((await cmd("frame.grab")).empty, true, "replicas are not shared by remote frames");
  assert.equal((await cmd("frame.start")).empty, true, "replicas cannot start a remote stream");
  for (const input of ["click", "move", "scroll", "key", "type"]) {
    assert.equal((await cmd(`input.${input}`, { text: "remote", x: 20, y: 20 })).ok, false, "default pages reject remote input");
  }
  await cmd("env.identify", { executorId: "device-mac" });
  assert.equal((await cmd("windows.forConversation")).windows[0].executorId, "", "identify must not bind a replica");
  for (const theme of ["dark", "light"]) {
    nativeTheme.themeSource = theme;
    await until(async () => await page.executeJavaScript("matchMedia('(prefers-color-scheme: dark)').matches") === (theme === "dark"));
  }
  const searchRequests = [];
  page.session.webRequest.onBeforeRequest({ urls: ["https://www.bing.com/search*"] }, (details, callback) => {
    searchRequests.push(details.url);
    callback({ redirectURL: `${base}/search?q=mac` });
  });
  let homeNavigations = 0;
  page.on("will-navigate", () => { homeNavigations++; });
  const assertHome = async (count) => {
    const state = await cmd("get_state");
    assert.equal(state.tabs.length, count);
    const home = state.tabs.find((t) => t.id === gid);
    assert.equal(home.special, "newtab");
    assert.equal(home.globalId, gid);
    assert.equal(home.url, "flops://newtab");
    assert.equal((await cmd("windows.forConversation")).windows.find((w) => w.windowId === gid).executorId, "");
    assert.ok(page.getURL().endsWith("/cobrowser-home.html"));
    assert.notEqual(state.activeId, gid, "the new result tab becomes active");
  };
  const query = "中文 & local search";
  await page.executeJavaScript(`document.querySelector('input').value = ${JSON.stringify(query)}; document.querySelector('form').requestSubmit()`, true);
  await until(async () => (await cmd("get_state")).tabs.length === 2 && searchRequests.length === 1);
  assert.equal(searchRequests[0], "https://www.bing.com/search?q=" + encodeURIComponent(query));
  assert.equal(homeNavigations, 0, "search must not initiate a navigation in the home document");
  await assertHome(2);
  const result = (await cmd("get_state")).tabs.find((t) => t.id !== gid);
  assert.ok(result.globalId.startsWith("device-mac:"));
  assert.equal(result.special, "");
  assert.equal(result.passive, false, "home search creates an ordinary user tab");
  // Keep a fallback for old HTML and links that still request same-tab navigation.
  await cmd("tab.activate", { id: gid });
  await page.executeJavaScript(`location.href = ${JSON.stringify(`${base}/old-html-search`)}`);
  await until(async () => (await cmd("get_state")).tabs.length === 3);
  await assertHome(3);
  await cmd("tab.activate", { id: gid });
  const nav = await cmd("navigate", { url: `${base}/address`, wait: true });
  assert.notEqual(nav.id, gid, "address-bar navigation also creates an ordinary local tab");
  await assertHome(4);
  await delay(1100);
  assert.ok(syncs.every((s) => (s.upsert || []).every((r) => !r.window_id.includes(gid))), "replicas never publish device-owned meta");
  assert.ok(syncs.some((s) => (s.upsert || []).some((r) => r.window_id === result.globalId && r.executor_id === "device-mac")), "only the result publishes device ownership");
  browser.destroyAll();
  browser.configure({ getMainWindow: () => main, app, appRoot: root });
  await cmd("env.identify", { executorId: "device-pc", serverBaseUrl: base, accessToken: "test-only" });
  const remote = await cmd("conversation.activate", { includeDefaultPages: false });
  assert.equal(remote.activated, false, "remote viewing does not materialize someone else's default page");
  const local = await cmd("conversation.activate", { includeDefaultPages: true });
  assert.equal(local.id, gid, "a fresh executor independently restores the same neutral object");
  assert.equal((await cmd("get_state")).tabs.length, 1);
  const closed = await cmd("tab.close", { id: gid });
  assert.equal(closed.ok, true);
  assert.equal(exists, false, "explicit close removes shared meta");
  assert.equal((await cmd("get_state")).tabs.length, 0);
  assert.equal((await cmd("input.click", { x: 1, y: 1 })).ok, false);
  assert.equal((await cmd("get_state")).tabs.length, 0, "remote input cannot create an implicit default page");
  await cmd("tab.new", { windowId: "win-legacy", url: "flops://newtab" });
  await until(() => webContents.getAllWebContents().some((wc) => wc.getURL().endsWith("/cobrowser-home.html") && !wc.isLoading()));
  assert.equal((await cmd("frame.grab")).empty, true, "legacy default entities cannot stream during migration");
  assert.equal((await cmd("input.type", { text: "remote" })).ok, false, "legacy default entities cannot accept remote input");
  const legacyPage = webContents.getAllWebContents().find((wc) => wc.getURL().endsWith("/cobrowser-home.html") && !wc.isLoading());
  await legacyPage.executeJavaScript("document.querySelector('input').value = 'legacy'; document.querySelector('form').requestSubmit()", true);
  await until(async () => (await cmd("get_state")).tabs.length === 2);
  assert.ok(legacyPage.getURL().endsWith("/cobrowser-home.html"), "legacy search also preserves the home document");
  await cmd("tab.activate", { id: "win-legacy" });
  const legacyNav = await cmd("navigate", { url: `${base}/legacy-address`, wait: true });
  assert.notEqual(legacyNav.id, "win-legacy");
  assert.equal((await cmd("get_state")).tabs.length, 3);
  assert.ok(legacyPage.getURL().endsWith("/cobrowser-home.html"));
  console.log("PASS: local replicas, idempotent restore, neutral identity, light/dark, search/address navigation, sync exclusion, remote exclusion, second executor, close");
  browser.destroyAll();
  main.destroy();
  server.close();
  app.exit(0);
}).catch((error) => {
  console.error(error);
  browser.destroyAll();
  if (server) server.close();
  app.exit(1);
});
