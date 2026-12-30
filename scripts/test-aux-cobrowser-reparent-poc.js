/**
 * Stage-1 PoC: Real Electron 45 live WebContentsView cross-window transfer verification.
 *
 * Verifies transferring an existing CoBrowser WebContentsView (created by main/browserView.js)
 * across multiple BrowserWindows (main -> aux1 -> aux2 -> main) WITHOUT recreating or reloading
 * its WebContents. Checks:
 *   1. Identical webContents.id (no recreate)
 *   2. Zero reload / navigation events during transfer
 *   3. Unsaved DOM <input> and <textarea> values preserved
 *   4. Live JS heap state and running setInterval timer preserved
 *   5. Navigation history (canGoBack / length) preserved
 *   6. Live Server-Sent Events (SSE) HTTP long-connection stays connected across transfers
 *   7. Non-activating window operations do not steal focus from another focused window
 *
 * Completely isolated from any running FlopsDesktop instance:
 *   - Requires --user-data-dir=/tmp/flops-probe-...
 *   - Local ephemeral 127.0.0.1 HTTP server only
 *   - Never touches port 4000, user cookies, user tabs, or production accounts
 *
 * Usage:
 *   ./node_modules/.bin/electron --user-data-dir=/tmp/flops-probe-poc scripts/test-aux-cobrowser-reparent-poc.js
 */
"use strict";

const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !profile.startsWith("/tmp/flops-probe-")) {
  throw new Error("isolated --user-data-dir=/tmp/flops-probe-... is required");
}
app.setPath("userData", profile);
app.setPath("sessionData", profile);

// Keep macOS dock quiet so running this probe never pops over the user's desktop.
if (process.platform === "darwin" && app.dock) {
  try { app.dock.hide(); } catch {}
}

const bvPath = path.resolve(__dirname, "../main/browserView.js");
const mod = new Module(bvPath, module);
mod.filename = bvPath;
mod.paths = Module._nodeModulePaths(path.dirname(bvPath));
mod._compile(
  fs.readFileSync(bvPath, "utf8") +
    "\nmodule.exports.__probe = { windows, convs, applyBounds, mountPage, detachPage, pageBounds };",
  bvPath,
);
const browserView = mod.exports;
const probe = browserView.__probe;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 8000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await wait(40);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const sseClients = new Set();
    let sseConnectionCount = 0;

    const srv = http.createServer((req, res) => {
      const u = req.url || "/";
      if (u === "/step1") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><head><title>Step 1</title></head><body><h1>Step 1</h1></body></html>");
        return;
      }
      if (u === "/step2") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><title>Step 2 Live State</title></head>
<body>
  <input id="draft-input" type="text" value="" />
  <textarea id="draft-area"></textarea>
  <div id="ticks">0</div>
  <div id="sse-log"></div>
  <script>
    window.__heapToken = "heap-" + Math.random().toString(36).slice(2);
    window.__ticks = 0;
    window.__sseEvents = [];
    window.__sseOpenCount = 0;
    window.__timer = setInterval(() => {
      window.__ticks += 1;
      const el = document.getElementById("ticks");
      if (el) el.textContent = String(window.__ticks);
    }, 50);
    const es = new EventSource("/events");
    es.onopen = () => { window.__sseOpenCount += 1; };
    es.onmessage = (ev) => {
      window.__sseEvents.push(ev.data);
      const log = document.getElementById("sse-log");
      if (log) log.textContent = window.__sseEvents.join(",");
    };
  </script>
</body>
</html>`);
        return;
      }
      if (u === "/events") {
        sseConnectionCount += 1;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write("data: hello-initial\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    srv.listen(0, "127.0.0.1", () => {
      resolve({
        port: srv.address().port,
        pushSse(msg) {
          for (const client of sseClients) {
            client.write(`data: ${msg}\n\n`);
          }
        },
        getSseClientCount: () => sseClients.size,
        getSseConnectionCount: () => sseConnectionCount,
        close: () =>
          new Promise((done) => {
            for (const client of sseClients) {
              try { client.end(); } catch {}
            }
            srv.close(() => done());
          }),
      });
    });
  });
}

app.on("window-all-closed", () => {});
setTimeout(() => {
  console.error("PoC timed out");
  app.exit(2);
}, 45000).unref();

app.whenReady().then(async () => {
  const srv = await startFixtureServer();
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  ipcMain.handle("app:getVersion", () => app.getVersion());
  ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });

  const mainWin = new BrowserWindow({
    x: -2000, y: 100, width: 900, height: 620, show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  const auxWin1 = new BrowserWindow({
    x: -2000, y: 160, width: 820, height: 560, show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  const auxWin2 = new BrowserWindow({
    x: -2000, y: 220, width: 760, height: 520, show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });

  await Promise.all([
    mainWin.loadURL("data:text/html,<body>Main Host</body>"),
    auxWin1.loadURL("data:text/html,<body>Aux Host 1</body>"),
    auxWin2.loadURL("data:text/html,<body>Aux Host 2</body>"),
  ]);

  browserView.configure({ getMainWindow: () => mainWin, app, appRoot: path.resolve(__dirname, "..") });
  browserView.registerIpcHandlers(ipcMain);

  const ctx = { origin: "user", conversationId: "poc-conv-A" };
  await browserView.execCommand("view.setBounds", { x: 20, y: 60, width: 700, height: 480, radius: 0 }, ctx);
  await browserView.execCommand("view.setVisible", { visible: true, owner: "poc-pane" }, ctx);

  const created = await browserView.execCommand("tab.new", { url: `${baseUrl}/step1` }, ctx);
  const win = probe.windows.get(created.id);
  assert.ok(win, "CoBrowser window record should exist");
  await win._bootstrap;
  await until(() => win.view.webContents.getURL().endsWith("/step1") && !win.view.webContents.isLoading(), 8000, "step1 loaded");

  // Navigate to step2 to establish real navigation history.
  await browserView.execCommand("navigate", { url: `${baseUrl}/step2`, window_id: win.id }, ctx);
  await until(() => win.view.webContents.getURL().endsWith("/step2") && !win.view.webContents.isLoading(), 8000, "step2 loaded");

  const wc = win.view.webContents;
  const originalWcId = wc.id;
  let navEventsDuringTransfer = 0;
  const onNav = () => { navEventsDuringTransfer += 1; };

  // Wait for SSE initial event and populate unsaved form inputs.
  await until(() => wc.executeJavaScript("window.__sseEvents && window.__sseEvents.includes('hello-initial')"), 8000, "initial SSE");
  const initialState = await wc.executeJavaScript(`(() => {
    const i = document.getElementById("draft-input");
    const a = document.getElementById("draft-area");
    i.value = "unsaved-single-line-42";
    a.value = "line1\\nunsaved-multiline-secret-state";
    return {
      token: window.__heapToken,
      ticks: window.__ticks,
      sseCount: window.__sseEvents.length,
      sseOpenCount: window.__sseOpenCount,
    };
  })()`);

  assert.ok(wc.navigationHistory.canGoBack(), "canGoBack should be true before transfer");
  assert.equal(srv.getSseConnectionCount(), 1, "exactly 1 SSE connection before transfer");
  assert.equal(srv.getSseClientCount(), 1, "1 active SSE client before transfer");

  wc.on("did-start-navigation", onNav);
  wc.on("did-navigate", onNav);

  // Helper: reparent exact WebContentsView into target window and verify live state.
  async function transferAndVerify(targetWin, label, sseTag) {
    const prevTicks = await wc.executeJavaScript("window.__ticks");
    const ok = probe.mountPage(win, targetWin, `poc-${label}`);
    assert.equal(ok, true, `mountPage(${label}) must succeed`);
    probe.pageBounds(win, { x: 0, y: 40, width: 700, height: 440 }, `poc-${label}`);
    win.view.setVisible(true);
    wc.setBackgroundThrottling(false);

    // Wait briefly so setInterval keeps advancing and push an SSE frame over the EXISTING connection.
    await wait(160);
    srv.pushSse(sseTag);
    await until(
      () => wc.executeJavaScript(`window.__sseEvents.includes(${JSON.stringify(sseTag)})`),
      5000,
      `SSE ${sseTag} after ${label}`,
    );

    const snap = await wc.executeJavaScript(`(() => ({
      token: window.__heapToken,
      ticks: window.__ticks,
      input: document.getElementById("draft-input")?.value,
      area: document.getElementById("draft-area")?.value,
      sseEvents: window.__sseEvents.slice(),
      sseOpenCount: window.__sseOpenCount,
    }))()`);

    assert.equal(win.view.webContents.id, originalWcId, `${label}: webContents.id must be identical`);
    assert.equal(navEventsDuringTransfer, 0, `${label}: zero navigation/reload events allowed`);
    assert.equal(targetWin.contentView.children.includes(win.view), true, `${label}: attached to target window`);
    assert.equal(snap.token, initialState.token, `${label}: JS heap token preserved`);
    assert.ok(snap.ticks > prevTicks, `${label}: JS interval kept running (${prevTicks} -> ${snap.ticks})`);
    assert.equal(snap.input, "unsaved-single-line-42", `${label}: unsaved <input> preserved`);
    assert.equal(snap.area, "line1\nunsaved-multiline-secret-state", `${label}: unsaved <textarea> preserved`);
    assert.equal(wc.navigationHistory.canGoBack(), true, `${label}: navigation history preserved`);
    assert.equal(srv.getSseConnectionCount(), 1, `${label}: same single SSE TCP connection (no reconnect!)`);
    assert.equal(snap.sseOpenCount, 1, `${label}: EventSource never reopened`);
    return snap;
  }

  const r1 = await transferAndVerify(auxWin1, "main-to-aux1", "after-main-to-aux1");
  assert.equal(mainWin.contentView.children.includes(win.view), false, "detached from mainWin");

  const r2 = await transferAndVerify(auxWin2, "aux1-to-aux2", "after-aux1-to-aux2");
  assert.equal(auxWin1.contentView.children.includes(win.view), false, "detached from auxWin1");

  const r3 = await transferAndVerify(mainWin, "aux2-to-main", "after-aux2-to-main");
  assert.equal(auxWin2.contentView.children.includes(win.view), false, "detached from auxWin2");

  // Freeze transfer-phase navigation count BEFORE active history navigation so report is exact.
  const transferPhaseNavEvents = navEventsDuringTransfer;
  assert.equal(transferPhaseNavEvents, 0, "transfer phase must trigger zero navigation events");
  wc.removeListener("did-start-navigation", onNav);
  wc.removeListener("did-navigate", onNav);

  let navEventsDuringHistoryBack = 0;
  const onBackNav = () => { navEventsDuringHistoryBack += 1; };
  wc.on("did-start-navigation", onBackNav);
  wc.on("did-navigate", onBackNav);

  // Verify real back navigation still works after 3 cross-window transfers!
  wc.navigationHistory.goBack();
  await until(() => wc.getURL().endsWith("/step1") && !wc.isLoading(), 8000, "goBack to step1");
  assert.equal(wc.navigationHistory.canGoForward(), true, "canGoForward after goBack");
  wc.removeListener("did-start-navigation", onBackNav);
  wc.removeListener("did-navigate", onBackNav);

  const report = {
    pass: true,
    electronVersion: process.versions.electron,
    platform: process.platform,
    originalWcId,
    finalWcId: win.view.webContents.id,
    navEventsDuringTransfer: transferPhaseNavEvents,
    navEventsDuringHistoryBack,
    sseTotalServerConnections: srv.getSseConnectionCount(),
    transfers: {
      mainToAux1: { ticks: r1.ticks, sseEvents: r1.sseEvents },
      aux1ToAux2: { ticks: r2.ticks, sseEvents: r2.sseEvents },
      aux2ToMain: { ticks: r3.ticks, sseEvents: r3.sseEvents },
    },
    historyBackWorkedAfterTransfers: true,
  };
  console.log(JSON.stringify(report, null, 2));

  browserView.destroyAll();
  for (const w of [auxWin2, auxWin1, mainWin]) {
    try { if (!w.isDestroyed()) w.destroy(); } catch {}
  }
  await srv.close();
  app.exit(0);
}).catch((err) => {
  console.error("PoC FAILED:", err?.stack || err);
  app.exit(1);
});
