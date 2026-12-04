/* Isolated Electron integration test; no real account/server or running desktop state.
 * Run: ./node_modules/.bin/electron scripts/test-cobrowser-newtab.js
 * Add --native-submit to exercise the form fallback without its submit listener.
 * Add --enter to submit with an actual Enter key event.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { app, BrowserWindow, webContents, nativeTheme } = require("electron");
const root = path.resolve(__dirname, "..");
if (process.argv.includes("--packaged-home")) Object.defineProperty(app, "isPackaged", { value: true });
const profile = app.commandLine.getSwitchValue('user-data-dir') || fs.mkdtempSync(path.join(os.tmpdir(), "flops-probe-"));
if (!profile.startsWith('/tmp/flops-probe-') && !profile.startsWith(path.join(os.tmpdir(), 'flops-probe-'))) throw Error('isolated profile required');
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const browser = require("../main/browserView");
const ctx = { origin: "user", conversationId: "newtab-test" };
const cmd = (name, args = {}) => browser.execCommand(name, args, ctx);
const agentCmd = (name, args = {}) => browser.execCommand(name, args, { ...ctx, origin: "agent" });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let gid = "newtab-0123456789abcdef";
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
    if (req.url === "/api/cobrowser/bookmarks") reply.bookmarks = [];
    else if (req.url.startsWith("/api/cobrowser/windows?")) reply.windows = exists ? [record] : [];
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
  const query = "中文 & local search";
  const consumedId = gid;
  if (process.argv.includes("--native-submit")) {
    // Simulate a missing/blocked home script: native GET must still target Bing.
    await page.executeJavaScript("const form = document.querySelector('form'); form.replaceWith(form.cloneNode(true));");
  }
  await page.executeJavaScript(`document.querySelector('input').value = ${JSON.stringify(query)}; document.querySelector('input').focus()`, true);
  if (process.argv.includes("--enter")) {
    page.focus();
    page.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    page.sendInputEvent({ type: "char", keyCode: "Return" });
    page.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  } else {
    await page.executeJavaScript("document.querySelector('form').requestSubmit()", true);
  }
  await until(() => page.isDestroyed() && searchRequests.length === 1);
  // Native GET encodes spaces as '+', while encodeURIComponent uses '%20'.
  const encodedQuery = process.argv.includes("--native-submit")
    ? new URLSearchParams({ q: query }).toString()
    : "q=" + encodeURIComponent(query);
  assert.equal(searchRequests[0], "https://www.bing.com/search?" + encodedQuery);
  assert.equal(homeNavigations, 0, "search does not navigate the shared default entity");
  const state = await cmd("get_state");
  assert.equal(state.tabs.length, 1, "search replaces the local default with exactly one result");
  assert.ok(state.consumedNewtabIds.includes(gid));
  const agentState = await agentCmd("tab.list");
  assert.equal(Object.hasOwn(agentState, "consumedNewtabIds"), false,
    "Agent tool replies must not include the device-local consumption ledger");
  assert.equal(agentState.tabs.length, 1, "omitting the ledger must not change actual Agent-visible tabs");
  const result = state.tabs[0];
  assert.ok(result.globalId.startsWith("device-mac:"));
  assert.equal(result.special, "");
  assert.equal(result.passive, false);
  assert.equal(exists, true, "search never closes shared metadata");
  await assert.rejects(cmd("tab.new", { windowId: gid, url: "flops://newtab" }), /already consumed/);
  await delay(1100);
  assert.ok(syncs.every((s) => (s.upsert || []).every((r) => !r.window_id.includes(gid)) &&
    (s.removed || []).every((id) => !id.includes(gid))), "consumption neither rewrites nor removes shared meta");
  assert.ok(syncs.some((s) => (s.upsert || []).some((r) => r.window_id === result.globalId && r.executor_id === "device-mac")));
  // Read the persisted ledger through a fresh module instance, simulating process restart.
  delete require.cache[require.resolve("../main/cobrowserNewtabConsumption")];
  const ledger = require("../main/cobrowserNewtabConsumption");
  assert.ok(ledger.consumedNewtabs("device-mac").has(gid));
  assert.equal(ledger.consumedNewtabs("device-pc").has(gid), false);
  browser.destroyAll();
  browser.configure({ getMainWindow: () => main, app, appRoot: root });
  await cmd("env.identify", { executorId: "device-pc", serverBaseUrl: base, accessToken: "test-only" });
  const remote = await cmd("conversation.activate", { includeDefaultPages: false });
  assert.equal(remote.activated, false, "remote viewing does not materialize someone else's default page");
  const local = await cmd("conversation.activate", { includeDefaultPages: true });
  assert.equal(local.id, gid, "a fresh executor independently restores the same neutral object");
  assert.equal((await cmd("get_state")).tabs.length, 1);
  assert.deepEqual((await cmd("get_state")).consumedNewtabIds, [], "PC has not consumed Mac's default page");
  const pcPage = await until(() => webContents.getAllWebContents().find((wc) => wc.getURL().endsWith("/cobrowser-home.html") && !wc.isLoading()));
  const address = await cmd("navigate", { url: `${base}/address`, wait: true });
  await until(() => pcPage.isDestroyed());
  assert.notEqual(address.id, gid);
  assert.equal((await cmd("get_state")).tabs.length, 1, "address bar also consumes only the local replica");
  assert.equal(exists, true);
  browser.destroyAll();
  browser.configure({ getMainWindow: () => main, app, appRoot: root });
  await cmd("env.identify", { executorId: "device-mac", serverBaseUrl: base, accessToken: "test-only" });
  const restored = await cmd("conversation.activate", { includeDefaultPages: true });
  assert.equal(restored.activated, false, "polling/re-entering cannot restore the consumed default");
  assert.ok((await cmd("get_state")).consumedNewtabIds.includes(consumedId));
  // A fresh + has a new shared ID and remains usable; explicit close still closes shared meta.
  gid = "newtab-fedcba9876543210";
  const fresh = await cmd("tab.new", {});
  assert.equal(fresh.id, gid);
  const freshPage = await until(() => webContents.getAllWebContents().find((wc) => wc.getURL().endsWith("/cobrowser-home.html") && !wc.isLoading()));
  await freshPage.executeJavaScript(`location.href = ${JSON.stringify(`${base}/old-html-search`)}`);
  await until(() => freshPage.isDestroyed());
  assert.equal((await cmd("get_state")).tabs.length, 1, "same-page fallback also consumes the replica");
  gid = "newtab-1111222233334444";
  await cmd("tab.new", {});
  const closed = await cmd("tab.close", { id: gid });
  assert.equal(closed.ok, true);
  assert.equal(exists, false, "explicit close still removes shared metadata");
  console.log("PASS: search replaces one local replica, shared meta unchanged, persisted suppression, PC independent, address/fallback navigation, fresh + and explicit close");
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
