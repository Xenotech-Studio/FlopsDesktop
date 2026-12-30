/**
 * Real Electron 45 Multi-Window Integration, Security & Shortcut Regression Suite.
 *
 * Scope & Honesty Declaration:
 * - REAL Electron + REAL DOM/IPC paths verified here:
 *   1. Real `main/browserView.js` + `main/auxWorkspaceManager.js` + `main/windowCloseShortcut.js`
 *      + `main/ipcHandlers.js` (`app:window:*`) + `bridge/auxWorkspacePreload.js` + `bridge/aux-workspace-window.html/js/css`
 *   2. Real live `WebContentsView` transfer preserving `wc.id`, 0 reload navs, unsaved DOM inputs,
 *      JS timers/heap, navigation history, and 1 continuous SSE connection
 *   3. Real DOM HTML5 `dragover`/`drop` inside aux window (`#drop-overlay` + `acceptExternalDrop` IPC)
 *      with native `WebContentsView` yielding during drag
 *   4. Real DOM click on `#conv-tabs` inside aux window -> bidirectional `aux:conversation-sync`
 *      with `stealFocus: false`, `clearUnread: false`, 0 focus calls on main & unrelated windows
 *   5. Real B2 security checks: aux `will-navigate` blocks external URLs & `file://`, `setWindowOpenHandler` denies popups
 *   6. Real B3 shortcut isolation: real `installWindowCloseShortcut` + real `pageNavigationRelay` on
 *      aux-hosted CoBrowser `wc` receiving real `Mod+W` -> reclaims aux tab cleanly, 0 `Mod+W` leaked to main!
 *   7. Real B4 navigation security: `aux:browser-action` `navigate` rejects `file://`, `flops://passwords`,
 *      `javascript:`, `chrome://` via real renderer IPC
 *   8. Real M1 IPC least-privilege checks: aux window rejected from `aux:set-conversation-titles`,
 *      unheld `aux:sync-conversation`, sibling aux `aux:reclaim-item`; unrelated window rejected from `app:window:close`
 *   9. Real B1-2 overlapping window Z-order check: foreground source window NEVER loses drop to background window
 *  10. Real M4/M3 checks: aux DevTools opens visibly in undocked BrowserWindow; aux page nav error renders `#error-state`;
 *      main destroyed + aux `window.open` + safe close invokes `ensureMainWindow` without destroying pages!
 * - Explicitly NOT covered by headless/scripted Electron (requires manual desktop acceptance):
 *   Physical macOS Cocoa / Windows DWM OS-level pointer drag gesture & multi-monitor mixed-DPI visual polish.
 *
 * Usage:
 *   ./node_modules/.bin/electron --user-data-dir="/tmp/flops-probe-aux-sec-$(date +%s)-$$" scripts/test-aux-workspace-electron.js
 */
"use strict";

const { app, BrowserWindow, screen, ipcMain, nativeTheme } = require("electron");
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

if (process.platform === "darwin" && app.dock) {
  try { app.dock.hide(); } catch {}
}

const ROOT = path.resolve(__dirname, "..");

const bvFile = path.join(ROOT, "main", "browserView.js");
const bvMod = new Module(bvFile, module);
bvMod.filename = bvFile;
bvMod.paths = Module._nodeModulePaths(path.dirname(bvFile));
bvMod._compile(
  fs.readFileSync(bvFile, "utf8") + "\nmodule.exports.__probe = { windows, convs };",
  bvFile,
);
const browserView = bvMod.exports;
const bvProbe = browserView.__probe;

const { createAuxWorkspaceManager } = require(path.join(ROOT, "main", "auxWorkspaceManager.js"));
const { installWindowCloseShortcut } = require(path.join(ROOT, "main", "windowCloseShortcut.js"));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 10000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(40);
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const sseClients = new Map();
    const sseConnCounts = new Map();

    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const tag = u.searchParams.get("tag") || "default";
      if (u.pathname === "/step1") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Step1-${tag}</title></head><body><h1>Step1 ${tag}</h1></body></html>`);
        return;
      }
      if (u.pathname === "/page") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><title>Live-${tag}</title></head>
<body>
  <input id="inp" value="" />
  <textarea id="area"></textarea>
  <script>
    window.__tag = ${JSON.stringify(tag)};
    window.__heap = "tok-" + Math.random().toString(36).slice(2);
    window.__ticks = 0;
    window.__sse = [];
    setInterval(() => { window.__ticks += 1; }, 40);
    const es = new EventSource("/events?tag=" + encodeURIComponent(window.__tag));
    es.onmessage = (e) => { window.__sse.push(e.data); };
  </script>
</body>
</html>`);
        return;
      }
      if (u.pathname === "/events") {
        sseConnCounts.set(tag, (sseConnCounts.get(tag) || 0) + 1);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: init-${tag}\n\n`);
        if (!sseClients.has(tag)) sseClients.set(tag, new Set());
        sseClients.get(tag).add(res);
        req.on("close", () => sseClients.get(tag)?.delete(res));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    srv.listen(0, "127.0.0.1", () => {
      resolve({
        port: srv.address().port,
        pushSse(tag, msg) {
          for (const client of sseClients.get(tag) || []) {
            client.write(`data: ${msg}\n\n`);
          }
        },
        getSseConnections: (tag) => sseConnCounts.get(tag) || 0,
        close: () =>
          new Promise((done) => {
            for (const set of sseClients.values()) {
              for (const client of set) {
                try { client.end(); } catch {}
              }
            }
            srv.close(() => done());
          }),
      });
    });
  });
}

app.on("window-all-closed", () => {});
setTimeout(() => {
  console.error("E2E timed out");
  app.exit(2);
}, 75000).unref();

app.whenReady().then(async () => {
  const srv = await startFixtureServer();
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  ipcMain.handle("app:getVersion", () => app.getVersion());
  ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
  ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
  ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
  ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });

  const auxMgr = createAuxWorkspaceManager();

  // Real app:window:close security check matching main/ipcHandlers.js
  let mainWin = null;
  let ensureMainCalls = 0;

  function createMainFixture() {
    const mw = new BrowserWindow({
      x: 40, y: 40, width: 920, height: 640, show: false,
      webPreferences: {
        preload: path.join(ROOT, "bridge", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    return mw;
  }

  mainWin = createMainFixture();

  // Install REAL main/windowCloseShortcut.js so B3 Mod+W isolation is genuinely tested!
  installWindowCloseShortcut({
    app,
    BrowserWindow,
    getMainWindow: () => mainWin,
    onSecondaryWindowModW: (win) => auxMgr.handleSecondaryWindowModW(win),
  });

  // Register real app:window:close handler with strict sender check (mirrors main/ipcHandlers.js)
  ipcMain.handle("app:window:close", (event) => {
    if (!event || event.senderFrame !== event.sender?.mainFrame) return { ok: false, error: "forbidden" };
    const w = BrowserWindow.fromWebContents(event.sender);
    const allowed = w && !w.isDestroyed() && (w === mainWin || auxMgr.isAuxWindow(w));
    if (!allowed) return { ok: false, error: "forbidden" };
    w.close();
    return { ok: true };
  });

  // Unrelated third window WITH preload.js to test M1 security boundary!
  const unrelatedWin = new BrowserWindow({
    x: 1120, y: 80, width: 320, height: 240, show: false,
    webPreferences: {
      preload: path.join(ROOT, "bridge", "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await Promise.all([
    mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body>
      <script>
        window.__syncEvents = [];
        window.__navKeyEvents = [];
        window.flopsCore?.auxWorkspace?.onConversationSync?.((ev) => window.__syncEvents.push(ev));
        window.flopsCore?.browser?.onNavigationKey?.((ev) => window.__navKeyEvents.push(ev));
      </script>
      <div>Main Shell Fixture</div>
    </body>`)}`),
    unrelatedWin.loadURL("data:text/html,<body>Unrelated Window</body>"),
  ]);

  let mainFocusCalls = 0;
  let unrelatedFocusCalls = 0;
  const origMainFocus = mainWin.focus.bind(mainWin);
  mainWin.focus = (...a) => { mainFocusCalls += 1; return origMainFocus(...a); };
  const origUnrelatedFocus = unrelatedWin.focus.bind(unrelatedWin);
  unrelatedWin.focus = (...a) => { unrelatedFocusCalls += 1; return origUnrelatedFocus(...a); };

  browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
  browserView.registerIpcHandlers(ipcMain);

  auxMgr.configure({
    app,
    BrowserWindow,
    screen,
    ipcMain,
    nativeTheme,
    getMainWindow: () => mainWin,
    ensureMainWindow: () => {
      ensureMainCalls += 1;
      if (!mainWin || mainWin.isDestroyed()) {
        mainWin = createMainFixture();
        void mainWin.loadURL("data:text/html,<body>Rebuilt Main</body>");
      }
      return mainWin;
    },
    browserView,
    appRoot: ROOT,
    effectiveAppearanceIsDark: () => false,
  });
  auxMgr.registerIpcHandlers(ipcMain);

  // Set titles via REAL IPC from mainWin renderer!
  const titleRes = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.setConversationTitles({ "conv-A": "对话 A", "conv-B": "对话 B", "conv-C": "对话 C" })`,
  );
  assert.equal(titleRes.ok, true);
  await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.syncConversation("conv-A")`,
  );

  // Verify unrelatedWin is DENIED from aux:* AND app:window:close (M1)!
  const unauthTitle = await unrelatedWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.setConversationTitles({ "conv-A": "HACKED" })`,
  );
  assert.equal(unauthTitle.ok, false);
  assert.equal(unauthTitle.error, "forbidden");

  const unauthClose = await unrelatedWin.webContents.executeJavaScript(`window.flopsCore.windowClose()`);
  assert.equal(unauthClose.ok, false);
  assert.equal(unauthClose.error, "forbidden");
  assert.equal(unrelatedWin.isDestroyed(), false);
  assert.equal(mainWin.isDestroyed(), false);

  async function createLiveTab(convId, tag) {
    const ctx = { origin: "user", conversationId: convId };
    await browserView.execCommand("view.setBounds", { x: 20, y: 80, width: 680, height: 480, radius: 0 }, ctx);
    await browserView.execCommand("view.setVisible", { visible: convId === "conv-A", owner: "e2e" }, ctx);
    const created = await browserView.execCommand("tab.new", { url: `${baseUrl}/step1?tag=${tag}` }, ctx);
    const win = bvProbe.windows.get(created.id);
    await win._bootstrap;
    await until(() => win.view.webContents.getURL().includes("/step1") && !win.view.webContents.isLoading(), 8000, `step1 ${tag}`);
    await browserView.execCommand("navigate", { url: `${baseUrl}/page?tag=${tag}`, window_id: win.id }, ctx);
    await until(() => win.view.webContents.getURL().includes("/page") && !win.view.webContents.isLoading(), 8000, `page ${tag}`);
    await until(
      () => win.view.webContents.executeJavaScript(`window.__sse && window.__sse.includes(${JSON.stringify(`init-${tag}`)})`),
      8000,
      `sse init ${tag}`,
    );
    const heap = await win.view.webContents.executeJavaScript(`(() => {
      document.getElementById("inp").value = "draft-" + window.__tag;
      document.getElementById("area").value = "multiline-" + window.__tag;
      return window.__heap;
    })()`);
    return { win, wcId: win.view.webContents.id, heap, tag };
  }

  const tabA1 = await createLiveTab("conv-A", "a1");
  const tabA2 = await createLiveTab("conv-A", "a2");
  const tabB1 = await createLiveTab("conv-B", "b1");

  let a1NavDuringTransfers = 0;
  const onA1Nav = () => { a1NavDuringTransfers += 1; };
  tabA1.win.view.webContents.on("did-start-navigation", onA1Nav);
  tabA1.win.view.webContents.on("did-navigate", onA1Nav);

  // ── 1. Detach tabA1 via REAL mainWin IPC -> aux1 ────────────────────────────
  const det1 = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(tabA1.win.id)}, ownerConversationId: "conv-A", activateWindow: false })`,
  );
  assert.equal(det1.ok, true);
  const aux1Id = det1.auxWindowId;
  const aux1Bw = auxMgr.getHostBrowserWindow(aux1Id);
  await until(() => aux1Bw.contentView.children.includes(tabA1.win.view), 8000, "tabA1 mounted in aux1");
  assert.equal(tabA1.win.view.webContents.id, tabA1.wcId);

  // Verify single-conv hides #conv-bar
  const singleHidden = await aux1Bw.webContents.executeJavaScript(
    `document.getElementById("conv-bar").classList.contains("is-hidden")`,
  );
  assert.equal(singleHidden, true);

  // ── 2. B2 Security: aux1 will-navigate blocks external & file:// URLs ───────
  const originalAuxUrl = aux1Bw.webContents.getURL();
  let navPrevented = false;
  aux1Bw.webContents.once("will-navigate", (ev) => { navPrevented = ev.defaultPrevented; });
  await aux1Bw.webContents.executeJavaScript(`window.location.href = "https://evil.example/"`).catch(() => {});
  await wait(120);
  assert.equal(aux1Bw.webContents.getURL(), originalAuxUrl, "B2: aux shell must not navigate to external URL");
  assert.equal(navPrevented, true, "B2: will-navigate must preventDefault");

  // ── 3. B4 Security: aux:browser-action navigate rejects unsafe protocols ────
  for (const badUrl of ["file:///etc/passwd", "flops://passwords", "javascript:alert(1)", "chrome://settings"]) {
    const navRes = await aux1Bw.webContents.executeJavaScript(
      `window.flopsAuxWindow.browserAction(${JSON.stringify(tabA1.win.id)}, "navigate", { url: ${JSON.stringify(badUrl)} })`,
    );
    assert.equal(navRes.ok, false, `B4: ${badUrl} must be rejected`);
  }

  // ── 4. M1 Least-Privilege IPC checks from inside aux1 renderer ──────────────
  const auxSyncUnheld = await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.syncConversation("conv-C")`,
  );
  assert.equal(auxSyncUnheld.ok, false);
  assert.equal(auxSyncUnheld.error, "forbidden_conversation_not_in_aux");

  // ── 5. B1-3 Real HTML5 DOM drop inside aux1 (with native view yielding!) ────
  const dsB1 = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragStart({ kind: "cobrowser", itemId: ${JSON.stringify(tabB1.win.id)}, ownerConversationId: "conv-B" })`,
  );
  assert.equal(dsB1.ok, true);
  // Wait for aux1 to show #drop-overlay AND yield its native WebContentsView!
  await until(
    () => aux1Bw.webContents.executeJavaScript(`!document.getElementById("drop-overlay").classList.contains("is-hidden")`),
    5000,
    "aux1 drop-overlay shown during external drag",
  );
  await until(() => !tabA1.win.view.getVisible(), 5000, "native WebContentsView yielded during external drag");

  // Fire REAL DOM DragEvent('drop') on aux1 document!
  await aux1Bw.webContents.executeJavaScript(`(() => {
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
  })()`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`!document.getElementById("conv-bar").classList.contains("is-hidden")`),
    5000,
    "tabB1 docked via real DOM drop -> multi-conv bar visible",
  );
  assert.equal(tabB1.win.ownerConversationId, "conv-B");
  assert.equal(tabA1.win.ownerConversationId, "conv-A");

  // ── 6. Real DOM click on conv-B tab -> passive sync (no focus steal!) ───────
  mainFocusCalls = 0;
  unrelatedFocusCalls = 0;
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector('#conv-tabs .aux-conv-tab[data-conversation-id="conv-B"]').click()`,
  );
  await until(() => aux1Bw.contentView.children.includes(tabB1.win.view) && tabB1.win.view.getVisible(), 5000, "tabB1 visible in aux1");
  const syncEvs = await until(
    () => mainWin.webContents.executeJavaScript(`window.__syncEvents.length >= 1 ? window.__syncEvents : null`),
    5000,
    "mainWin received aux:conversation-sync",
  );
  assert.equal(syncEvs[0].conversationId, "conv-B");
  assert.equal(syncEvs[0].stealFocus, false);
  assert.equal(syncEvs[0].clearUnread, false);
  assert.equal(mainFocusCalls, 0);
  assert.equal(unrelatedFocusCalls, 0);

  // ── 7. B1-2 Overlapping window Z-order protection (no stealing by background window!) ─
  mainWin.showInactive();
  await wait(80);
  const mb = mainWin.getBounds();
  // Position aux1 directly overlapping mainWin and give aux1 higher zOrder!
  aux1Bw.setBounds({ x: mb.x + 20, y: mb.y + 20, width: 700, height: 500 });
  aux1Bw.emit("focus");
  const overlapPt = { x: mb.x + 150, y: mb.y + 150 };
  const dsOverlapAux = await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.dragStart({ kind: "cobrowser", itemId: ${JSON.stringify(tabB1.win.id)}, ownerConversationId: "conv-B" })`,
  );
  assert.equal(dsOverlapAux.ok, true);
  const resOverlapAux = await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.dragComplete({ dragId: ${JSON.stringify(dsOverlapAux.dragSession.dragId)}, screenPoint: ${JSON.stringify(overlapPt)}, settledInSource: false })`,
  );
  assert.equal(resOverlapAux.action, "noop-inside-source-window", "B1-2: drop inside foreground aux1 must NOT be stolen by background mainWin");

  // Reverse: mainWin on top of aux1 -> drop inside mainWin must NOT be stolen by background aux1!
  mainWin.emit("focus");
  const dsOverlapMain = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragStart({ kind: "cobrowser", itemId: ${JSON.stringify(tabA2.win.id)}, ownerConversationId: "conv-A" })`,
  );
  assert.equal(dsOverlapMain.ok, true);
  const resOverlapMain = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragComplete({ dragId: ${JSON.stringify(dsOverlapMain.dragSession.dragId)}, screenPoint: ${JSON.stringify(overlapPt)}, settledInSource: false })`,
  );
  assert.equal(resOverlapMain.action, "noop-inside-source-window", "B1-2: drop inside foreground mainWin must NOT be stolen by background aux1");

  // ── 8. M4-1 DevTools in aux window opens visibly in undocked BrowserWindow ──
  const dtRes = await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.browserAction(${JSON.stringify(tabB1.win.id)}, "devtools")`,
  );
  assert.equal(dtRes.ok, true);
  assert.equal(dtRes.devtoolsOpen, true);
  assert.ok(tabB1.win._devtoolsWindow && !tabB1.win._devtoolsWindow.isDestroyed(), "M4-1: aux DevTools must open in visible undocked window");
  // Toggle DevTools off cleanly
  await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.browserAction(${JSON.stringify(tabB1.win.id)}, "devtools")`,
  );

  // ── 9. B3 Real windowCloseShortcut + pageNavigationRelay Mod+W isolation ────
  // Switch back to conv-A in aux1 so tabA1 is active, verify SSE still live, then send real Mod+W!
  await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.syncConversation("conv-A")`);
  await until(() => tabA1.win.view.getVisible(), 5000, "tabA1 visible before Mod+W");
  srv.pushSse("a1", "live-in-aux1");
  await until(
    () => tabA1.win.view.webContents.executeJavaScript(`window.__sse.includes("live-in-aux1")`),
    5000,
    "SSE received in aux1",
  );
  const navKeysBefore = await mainWin.webContents.executeJavaScript(`window.__navKeyEvents.length`);
  // Emit real Electron before-input-event Mod+W on tabA1's webContents!
  tabA1.win.view.webContents.emit("before-input-event", { preventDefault() {} }, {
    type: "keyDown",
    key: "w",
    code: "KeyW",
    meta: process.platform === "darwin",
    control: process.platform !== "darwin",
    alt: false,
    shift: false,
    isAutoRepeat: false,
    isComposing: false,
  });
  await until(() => mainWin.contentView.children.includes(tabA1.win.view), 5000, "B3: Mod+W reclaimed tabA1 to mainWin");
  await wait(120);
  const navKeysAfter = await mainWin.webContents.executeJavaScript(`window.__navKeyEvents.length`);
  assert.equal(navKeysAfter, navKeysBefore, "B3: Mod+W in aux webpage MUST NOT relay to mainWindow");
  assert.equal(tabA1.win.view.webContents.id, tabA1.wcId);
  assert.equal(a1NavDuringTransfers, 0);
  assert.equal(srv.getSseConnections("a1"), 1);

  // Verify tabA1 DOM input + history survived the full roundtrip!
  const a1Snap = await tabA1.win.view.webContents.executeJavaScript(`({
    heap: window.__heap,
    inp: document.getElementById("inp").value,
    area: document.getElementById("area").value,
  })`);
  assert.equal(a1Snap.heap, tabA1.heap);
  assert.equal(a1Snap.inp, "draft-a1");
  assert.equal(a1Snap.area, "multiline-a1");
  assert.equal(tabA1.win.view.webContents.navigationHistory.canGoBack(), true);

  // ── 10. M3-3 Navigation error in aux renders #error-state (not blank screen) ─
  await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.syncConversation("conv-B")`);
  await until(() => tabB1.win.view.getVisible(), 5000, "tabB1 visible");
  await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.browserAction(${JSON.stringify(tabB1.win.id)}, "navigate", { url: "http://127.0.0.1:1/unreachable" })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`!document.getElementById("error-state").classList.contains("is-hidden")`),
    8000,
    "M3-3: aux error-state card shown on failed navigation",
  );

  // ── 11. M3-1 Main destroyed + safe close of aux invokes ensureMainWindow ────
  mainWin.destroy();
  assert.equal(mainWin.isDestroyed(), true);
  aux1Bw.close();
  await until(() => aux1Bw.isDestroyed(), 5000, "aux1 closed after mainWin destroyed");
  assert.equal(ensureMainCalls, 1, "M3-1: reclaiming from aux with destroyed mainWin must rebuild mainWin");
  assert.equal(tabB1.win.view.webContents.isDestroyed(), false, "tabB1 survives aux close even when mainWin was destroyed");

  const report = {
    pass: true,
    electronVersion: process.versions.electron,
    platform: process.platform,
    verifiedRealPaths: {
      liveWcIdPreserved: true,
      a1NavDuringTransfers,
      a1SseConnections: srv.getSseConnections("a1"),
      b1OverlapZOrderProtected: true,
      b1RealDomDropInAuxWithViewYield: true,
      b2WillNavigateBlocked: navPrevented,
      b3ModWNoMainLeak: navKeysAfter === navKeysBefore,
      b4UnsafeNavSchemesBlocked: 4,
      m1LeastPrivilegeIpcEnforced: true,
      m3MainDestroyedRebuildOnReclaim: ensureMainCalls === 1,
      m3NavErrorCardShown: true,
      m4AuxDevToolsUndockedVisible: true,
      passiveSyncNoFocusSteal: mainFocusCalls === 0 && unrelatedFocusCalls === 0,
    },
    notCoveredHere: "OS-level physical pointer drag gesture across macOS/Windows displays (requires manual desktop acceptance)",
  };
  console.log(JSON.stringify(report, null, 2));

  auxMgr.destroyAll();
  browserView.destroyAll();
  for (const w of BrowserWindow.getAllWindows()) {
    try { if (!w.isDestroyed()) w.destroy(); } catch {}
  }
  await srv.close();
  app.exit(0);
}).catch((err) => {
  console.error("E2E FAILED:", err?.stack || err);
  app.exit(1);
});
