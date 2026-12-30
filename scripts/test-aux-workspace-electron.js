/**
 * Real Electron 45 End-to-End Integration Test for VS Code-style Auxiliary Workspace Windows.
 *
 * Exercises the ACTUAL production modules together:
 *   - main/browserView.js
 *   - main/auxWorkspaceManager.js + main/auxWorkspaceState.js
 *   - main/windowCloseShortcut.js
 *   - bridge/auxWorkspacePreload.js
 *   - bridge/aux-workspace-window.html / .css / .js
 *
 * Scenarios verified (with isolated --user-data-dir and local ephemeral HTTP/SSE fixture):
 *   1. Tear-off drag from main -> new aux1 (live WebContentsView transfer: same wc.id, 0 navs,
 *      unsaved input/textarea, JS heap + timer, history canGoBack, live SSE connection preserved)
 *   2. Single conversation hides Layer-1 #conv-bar (no empty conversation nav row)
 *   3. Dragging a conv-B tab into existing aux1 shows Layer-1 #conv-bar with [conv-A, conv-B]
 *      and preserves immutable ownerConversationId on both tabs (zero cross-conv pollution)
 *   4. Independent per-window inner tab selection (conv-A has 2 tabs in aux1 + 1 in main)
 *   5. Bidirectional conversation sync:
 *      - Clicking conv-B tab inside aux1 real DOM -> syncs main with stealFocus:false, clearUnread:false
 *      - Main switching to conv-C (absent in aux1) -> aux1 hides WebContentsView, shows #empty-state,
 *        preserves conv-A/conv-B groups without pretending old page belongs to conv-C
 *      - Switching back to conv-A -> aux1 restores its own selected inner tab and live WebContentsView
 *   6. Passive sync does NOT steal focus from another window or touch unrelated windows
 *   7. Drag-back-to-main (cursor hit over mainWindow) returns exact live WebContentsView to main
 *   8. Safe close of aux window reclaims remaining live WebContentsViews back to main without destroying them
 *   9. Blocking non-lossless/invalid transfers (non-live cobrowser, cocoder terminal, cowriter doc, owner mismatch)
 *
 * Usage:
 *   ./node_modules/.bin/electron --user-data-dir="/tmp/flops-probe-aux-e2e-$(date +%s)-$$" scripts/test-aux-workspace-electron.js
 */
"use strict";

const { app, BrowserWindow, screen, ipcMain } = require("electron");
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

// Load production browserView with read-only probe export to inspect internal maps without altering logic.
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
    const sseClients = new Map(); // tag -> Set<res>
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
}, 60000).unref();

app.whenReady().then(async () => {
  const srv = await startFixtureServer();
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  ipcMain.handle("app:getVersion", () => app.getVersion());
  ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
  ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
  ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
  ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });

  const mainWin = new BrowserWindow({
    x: 40, y: 40, width: 920, height: 640, show: false,
    webPreferences: {
      preload: path.join(ROOT, "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Unrelated third window to verify aux/sync operations never touch it.
  const unrelatedWin = new BrowserWindow({
    x: 1100, y: 80, width: 320, height: 240, show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });

  await Promise.all([
    mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body>
      <script>
        window.__syncEvents = [];
        window.__globalStates = [];
        window.flopsCore?.auxWorkspace?.onConversationSync?.((ev) => window.__syncEvents.push(ev));
        window.flopsCore?.auxWorkspace?.onGlobalState?.((st) => window.__globalStates.push(st));
      </script>
      <div>Main Shell Fixture</div>
    </body>`)}`),
    unrelatedWin.loadURL("data:text/html,<body>Unrelated Window</body>"),
  ]);

  // Spy focus() calls on mainWin & unrelatedWin to prove passive sync never steals focus.
  let mainFocusCalls = 0;
  let unrelatedFocusCalls = 0;
  const origMainFocus = mainWin.focus.bind(mainWin);
  mainWin.focus = (...a) => { mainFocusCalls += 1; return origMainFocus(...a); };
  const origUnrelatedFocus = unrelatedWin.focus.bind(unrelatedWin);
  unrelatedWin.focus = (...a) => { unrelatedFocusCalls += 1; return origUnrelatedFocus(...a); };

  browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
  browserView.registerIpcHandlers(ipcMain);

  const auxMgr = createAuxWorkspaceManager();
  auxMgr.configure({
    app,
    BrowserWindow,
    screen,
    ipcMain,
    getMainWindow: () => mainWin,
    browserView,
    appRoot: ROOT,
    effectiveAppearanceIsDark: () => false,
  });
  auxMgr.registerIpcHandlers(ipcMain);

  // Register titles and initial active conversation conv-A.
  auxMgr.__state.setConversationTitles({
    "conv-A": "对话 A",
    "conv-B": "对话 B",
    "conv-C": "对话 C",
  });
  auxMgr.syncActiveConversation({ conversationId: "conv-A", sourceWindowId: "main" });

  // Helper to create a live CoBrowser page with history + unsaved form + SSE.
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

  // Create 2 live pages in conv-A (a1, a2) and 1 live page in conv-B (b1).
  const tabA1 = await createLiveTab("conv-A", "a1");
  const tabA2 = await createLiveTab("conv-A", "a2");
  const tabB1 = await createLiveTab("conv-B", "b1");

  let a1NavDuringTransfers = 0;
  const onA1Nav = () => { a1NavDuringTransfers += 1; };
  tabA1.win.view.webContents.on("did-start-navigation", onA1Nav);
  tabA1.win.view.webContents.on("did-navigate", onA1Nav);

  // ── 1. Real drag-out of tabA1 from main -> creates aux1 ─────────────────────
  const dStart1 = auxMgr.__state.startDragSession({
    kind: "cobrowser",
    itemId: tabA1.win.id,
    ownerConversationId: "conv-A",
    sourceWindowId: "main",
  });
  assert.equal(dStart1.ok, true);
  // Drop well outside mainWin bounds (simulating tear-off drag onto desktop).
  const tearOff = auxMgr.completeDrag({
    dragId: dStart1.dragSession.dragId,
    screenPoint: { x: 1050, y: 260 },
    settledInSource: false,
    activateWindow: false,
  });
  assert.equal(tearOff.ok, true, "tear-off drag should succeed");
  assert.equal(tearOff.action, "torn-off-new-aux");
  const aux1Id = tearOff.auxWindowId;
  const aux1Bw = auxMgr.getHostBrowserWindow(aux1Id);
  assert.ok(aux1Bw && !aux1Bw.isDestroyed(), "aux1 BrowserWindow must exist");

  // Wait for aux1 renderer to report ready & viewport bounds and mount tabA1.view.
  await until(() => aux1Bw.contentView.children.includes(tabA1.win.view), 8000, "tabA1 mounted in aux1");
  assert.equal(tabA1.win.view.webContents.id, tabA1.wcId, "same webContents.id in aux1");
  assert.equal(tabA1.win.ownerConversationId, "conv-A", "logical owner unchanged");
  assert.equal(bvProbe.convs.get("conv-A").windowIds.includes(tabA1.win.id), true, "still belongs to conv-A");
  assert.equal(tabA1.win.sharedWith.size, 0, "no spurious sharedWith");

  // Verify single-conversation aux1 HIDES Layer-1 #conv-bar!
  const aux1DomSingle = await aux1Bw.webContents.executeJavaScript(`({
    convBarHidden: document.getElementById("conv-bar").classList.contains("is-hidden"),
    singleBadge: document.getElementById("single-conv-badge").textContent,
    innerCount: document.querySelectorAll("#inner-tabs .aux-inner-tab").length,
  })`);
  assert.equal(aux1DomSingle.convBarHidden, true, "single conversation must hide #conv-bar");
  assert.equal(aux1DomSingle.singleBadge, "对话 A");
  assert.equal(aux1DomSingle.innerCount, 1);

  // Also add tabA2 into aux1 (independent inner tab selection test).
  const addA2 = auxMgr.detachOrMoveItem({
    kind: "cobrowser",
    itemId: tabA2.win.id,
    ownerConversationId: "conv-A",
    targetAuxWindowId: aux1Id,
    activateWindow: false,
  });
  assert.equal(addA2.ok, true);
  // Select tabA1 inside aux1 while main's conv-A activeWindowId remains untouched.
  auxMgr.__state.selectInnerTabInAux(aux1Id, `cobrowser:${tabA1.win.id}`);
  browserView.applyBounds();
  await until(() => tabA1.win.view.getVisible() && !tabA2.win.view.getVisible(), 5000, "aux1 shows tabA1");

  // ── 2. Real drag-into-existing-aux1 of tabB1 (different conversation conv-B) ─
  const aux1Bounds = aux1Bw.getBounds();
  const dStartB1 = auxMgr.__state.startDragSession({
    kind: "cobrowser",
    itemId: tabB1.win.id,
    ownerConversationId: "conv-B",
    sourceWindowId: "main",
  });
  const dockB1 = auxMgr.completeDrag({
    dragId: dStartB1.dragSession.dragId,
    screenPoint: { x: aux1Bounds.x + 80, y: aux1Bounds.y + 80 },
    settledInSource: false,
    activateWindow: false,
  });
  assert.equal(dockB1.ok, true);
  assert.equal(dockB1.action, "moved-to-existing-aux");
  assert.equal(dockB1.auxWindowId, aux1Id);
  assert.equal(tabB1.win.ownerConversationId, "conv-B", "tabB1 kept conv-B ownership");
  assert.equal(tabA1.win.ownerConversationId, "conv-A", "tabA1 kept conv-A ownership");

  // Wait for aux1 DOM to show Layer-1 #conv-bar with both conv-A and conv-B!
  await until(
    () => aux1Bw.webContents.executeJavaScript(`!document.getElementById("conv-bar").classList.contains("is-hidden")`),
    5000,
    "multi-conversation #conv-bar visible",
  );
  const convTabIds = await aux1Bw.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll("#conv-tabs .aux-conv-tab")).map(el => el.dataset.conversationId)`,
  );
  assert.deepEqual(convTabIds, ["conv-A", "conv-B"]);

  // ── 3. Bidirectional sync: click conv-B tab inside aux1 real DOM ────────────
  mainFocusCalls = 0;
  unrelatedFocusCalls = 0;
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector('#conv-tabs .aux-conv-tab[data-conversation-id="conv-B"]').click()`,
  );
  await until(() => aux1Bw.contentView.children.includes(tabB1.win.view) && tabB1.win.view.getVisible(), 5000, "aux1 switched to tabB1");
  const mainSyncs = await until(
    () => mainWin.webContents.executeJavaScript(`window.__syncEvents.length >= 1 ? window.__syncEvents : null`),
    5000,
    "main received aux:conversation-sync",
  );
  assert.equal(mainSyncs[0].conversationId, "conv-B");
  assert.equal(mainSyncs[0].stealFocus, false, "passive sync must NOT steal focus");
  assert.equal(mainSyncs[0].clearUnread, false, "passive sync must NOT clear unread prematurely");
  assert.equal(mainFocusCalls, 0, "mainWin.focus() must NOT be called on passive sync");
  assert.equal(unrelatedFocusCalls, 0, "unrelatedWin must NOT be touched");

  // ── 4. Main switches to conv-C (absent in aux1) -> explicit empty state ─────
  auxMgr.syncActiveConversation({ conversationId: "conv-C", sourceWindowId: "main" });
  await until(
    () => aux1Bw.webContents.executeJavaScript(`!document.getElementById("empty-state").classList.contains("is-hidden")`),
    5000,
    "aux1 empty state visible for conv-C",
  );
  await until(() => !tabA1.win.view.getVisible() && !tabB1.win.view.getVisible(), 5000, "old pages hidden in empty state");
  const emptyInfo = await aux1Bw.webContents.executeJavaScript(`({
    title: document.getElementById("empty-title").textContent,
    convTabs: Array.from(document.querySelectorAll("#conv-tabs .aux-conv-tab")).map(el => ({
      id: el.dataset.conversationId,
      active: el.classList.contains("is-active"),
    })),
    quickLinks: Array.from(document.querySelectorAll("#empty-conv-links button")).length,
  })`);
  assert.match(emptyInfo.title, /对话 C/);
  assert.deepEqual(emptyInfo.convTabs, [
    { id: "conv-A", active: false },
    { id: "conv-B", active: false },
  ]);
  assert.equal(emptyInfo.quickLinks, 2, "existing conv-A and conv-B preserved in empty state");

  // Switch back to conv-A from main -> aux1 restores independent inner tab tabA1 & SSE still alive!
  auxMgr.syncActiveConversation({ conversationId: "conv-A", sourceWindowId: "main" });
  await until(() => tabA1.win.view.getVisible() && aux1Bw.contentView.children.includes(tabA1.win.view), 5000, "aux1 restored tabA1");
  srv.pushSse("a1", "live-in-aux1");
  await until(
    () => tabA1.win.view.webContents.executeJavaScript(`window.__sse.includes("live-in-aux1")`),
    5000,
    "SSE received while in aux1",
  );

  // ── 5. Real drag-back-to-main for tabA1 (drop over mainWin bounds) ──────────
  mainWin.showInactive();
  await wait(80);
  const mainBounds = mainWin.getBounds();
  const dBack = auxMgr.__state.startDragSession({
    kind: "cobrowser",
    itemId: tabA1.win.id,
    ownerConversationId: "conv-A",
    sourceWindowId: aux1Id,
  });
  const backRes = auxMgr.completeDrag({
    dragId: dBack.dragSession.dragId,
    screenPoint: { x: mainBounds.x + 120, y: mainBounds.y + 120 },
    settledInSource: false,
    activateWindow: false,
  });
  assert.equal(backRes.ok, true);
  assert.equal(backRes.action, "reclaimed-to-main");
  await until(() => mainWin.contentView.children.includes(tabA1.win.view), 5000, "tabA1 returned to mainWin");
  assert.equal(tabA1.win.view.webContents.id, tabA1.wcId, "same webContents.id after drag-back");

  // Verify tabA1 DOM input, JS heap, SSE connection (1 total!), and zero transfers navs!
  srv.pushSse("a1", "live-back-in-main");
  await until(
    () => tabA1.win.view.webContents.executeJavaScript(`window.__sse.includes("live-back-in-main")`),
    5000,
    "SSE received after drag-back to main",
  );
  const a1Snap = await tabA1.win.view.webContents.executeJavaScript(`({
    heap: window.__heap,
    inp: document.getElementById("inp").value,
    area: document.getElementById("area").value,
    ticks: window.__ticks,
    sse: window.__sse.slice(),
  })`);
  assert.equal(a1Snap.heap, tabA1.heap);
  assert.equal(a1Snap.inp, "draft-a1");
  assert.equal(a1Snap.area, "multiline-a1");
  assert.ok(a1Snap.ticks > 0);
  assert.equal(srv.getSseConnections("a1"), 1, "single continuous SSE connection across entire lifecycle");
  assert.equal(a1NavDuringTransfers, 0, "zero reload/navigation events during drag-out & drag-back");
  assert.equal(tabA1.win.view.webContents.navigationHistory.canGoBack(), true, "history preserved");

  // ── 6. Safe close of aux1 reclaims remaining tabA2 and tabB1 WITHOUT destroying them ─
  aux1Bw.close();
  await until(() => aux1Bw.isDestroyed() && !auxMgr.hasVisibleWindows(), 5000, "aux1 closed");
  assert.equal(tabA2.win.view.webContents.isDestroyed(), false, "tabA2 must survive aux close");
  assert.equal(tabB1.win.view.webContents.isDestroyed(), false, "tabB1 must survive aux close");
  assert.equal(tabA2.win.ownerConversationId, "conv-A", "tabA2 kept conv-A owner");
  assert.equal(tabB1.win.ownerConversationId, "conv-B", "tabB1 kept conv-B owner");
  const b1Survive = await tabB1.win.view.webContents.executeJavaScript(`({
    heap: window.__heap,
    inp: document.getElementById("inp").value,
  })`);
  assert.equal(b1Survive.heap, tabB1.heap);
  assert.equal(b1Survive.inp, "draft-b1");

  // ── 7. Error handling: block non-lossless/unsafe transfers cleanly ──────────
  const blockedNonLive = auxMgr.detachOrMoveItem({
    kind: "cobrowser",
    itemId: "win-nonexistent-dead",
    ownerConversationId: "conv-A",
  });
  assert.equal(blockedNonLive.ok, false);
  assert.equal(blockedNonLive.blocked, true);

  const blockedTerminal = auxMgr.detachOrMoveItem({
    kind: "cocoder",
    itemId: "term:dev1:t99",
    ownerConversationId: "conv-A",
  });
  assert.equal(blockedTerminal.ok, false);
  assert.equal(blockedTerminal.blocked, true);
  assert.match(blockedTerminal.userMessage, /CoCoder/);

  const blockedDoc = auxMgr.detachOrMoveItem({
    kind: "cowriter",
    itemId: "doc-123",
    ownerConversationId: "conv-A",
  });
  assert.equal(blockedDoc.ok, false);
  assert.equal(blockedDoc.blocked, true);
  assert.match(blockedDoc.userMessage, /CoWriter/);

  const blockedOwnerMismatch = auxMgr.detachOrMoveItem({
    kind: "cobrowser",
    itemId: tabA1.win.id,
    ownerConversationId: "conv-B", // tabA1 actually belongs to conv-A!
  });
  assert.equal(blockedOwnerMismatch.ok, false);
  assert.equal(blockedOwnerMismatch.reason, "owner_mismatch");

  assert.equal(auxMgr.__state.hasAuxWindows(), false, "no leaked aux windows after blocked attempts");

  const report = {
    pass: true,
    electronVersion: process.versions.electron,
    platform: process.platform,
    a1WcIdPreserved: tabA1.win.view.webContents.id === tabA1.wcId,
    a1NavDuringTransfers,
    a1SseConnections: srv.getSseConnections("a1"),
    a1SseEvents: a1Snap.sse,
    aux1SingleConvBarHidden: aux1DomSingle.convBarHidden,
    aux1MultiConvTabs: convTabIds,
    mainSyncPayload: mainSyncs[0],
    mainFocusCallsDuringPassiveSync: mainFocusCalls,
    unrelatedFocusCalls,
    emptyStateTitle: emptyInfo.title,
    reclaimedTabsAliveAfterAuxClose: {
      tabA2: !tabA2.win.view.webContents.isDestroyed(),
      tabB1: !tabB1.win.view.webContents.isDestroyed(),
    },
    blockedSafetyChecks: {
      nonLive: blockedNonLive.reason,
      cocoder: blockedTerminal.reason,
      cowriter: blockedDoc.reason,
      ownerMismatch: blockedOwnerMismatch.reason,
    },
  };
  console.log(JSON.stringify(report, null, 2));

  auxMgr.destroyAll();
  browserView.destroyAll();
  for (const w of [unrelatedWin, mainWin]) {
    try { if (!w.isDestroyed()) w.destroy(); } catch {}
  }
  await srv.close();
  app.exit(0);
}).catch((err) => {
  console.error("E2E FAILED:", err?.stack || err);
  app.exit(1);
});
