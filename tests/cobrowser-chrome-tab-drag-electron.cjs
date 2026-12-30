/**
 * Isolated Real Electron Verification Test:
 * Chrome-style pointer-driven CoBrowser tab drag:
 *  - Real floating translucent preview BrowserWindow (position, opacity, click-through, unfocusable,
 *    in-memory live `capturePage()` screenshot — zero disk persistence, zero private web pages)
 *  - Real live `WebContentsView` stays intact during drag (never detached/reloaded prematurely)
 *  - Entering ANY chat content area collapses preview; leaving restores preview; dropping commits
 *    authoritative `browser_tab_full` ref strictly to target conversation without mutating webpage ownership
 *  - Dropping outside atomically creates a real auxiliary window at preview bounds and reparents
 *    the EXACT SAME live `WebContentsView` (same webContents.id, JS heap object, form input, scrollY)
 *  - Other auxiliary windows show ZERO "drop into me" overlays and keep their live WebContentsView visible
 *  - Auxiliary -> main chat-area ref drop & auxiliary -> main tab-strip reclaim preserve live page identity
 *  - Escape / cancel hides preview cleanly with zero placement side effects
 *
 * Non-intrusive guarantees:
 *  - Isolated `--user-data-dir=/tmp/flops-probe-...` (never touches running FlopsDesktop or user profile)
 *  - `app.dock.hide()` on macOS + unfocusable click-through windows
 *  - Uses `usePayloadScreenPoint: true` so test coordinates NEVER read or control user's real OS mouse
 *
 * Usage:
 *   ./node_modules/.bin/electron --user-data-dir="/tmp/flops-probe-tab-drag-$(date +%s)-$$" tests/cobrowser-chrome-tab-drag-electron.cjs
 */
"use strict";

const { app, BrowserWindow, screen, ipcMain, nativeTheme } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const webpack = require("webpack");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !profile.startsWith("/tmp/flops-probe-")) {
  throw new Error("isolated --user-data-dir=/tmp/flops-probe-... is required");
}
app.setPath("userData", profile);
app.setPath("sessionData", profile);

if (process.platform === "darwin" && app.dock) {
  try {
    app.dock.hide();
  } catch {}
}

const ROOT = path.resolve(__dirname, "..");

// Non-intrusive BrowserWindow subclass for real aux windows in test:
// keeps `isVisible() === true` so real WebContentsView mounts with real bounds while
// never stealing user focus or flashing over the user's desktop.
class NonIntrusiveAuxWindow extends BrowserWindow {
  constructor(opts = {}) {
    super({
      ...opts,
      focusable: false,
      skipTaskbar: true,
      opacity: 0,
    });
    try {
      this.setIgnoreMouseEvents(true);
    } catch {}
  }
  show() {
    try {
      super.showInactive();
    } catch {}
  }
  focus() {
    // intentionally no-op to never steal user focus
  }
}

// Track real `setIgnoreMouseEvents` & `setOpacity` calls on the preview window
// while keeping it positioned off the user's active focus (unfocusable, click-through).
const previewAudit = {
  ignoreMouseEventsCalls: [],
  opacityCalls: [],
};

class AuditedPreviewWindow extends BrowserWindow {
  constructor(opts = {}) {
    super({
      ...opts,
      focusable: false,
      skipTaskbar: true,
    });
  }
  setIgnoreMouseEvents(ignore, options) {
    previewAudit.ignoreMouseEventsCalls.push({ ignore: Boolean(ignore), options: options || null });
    return super.setIgnoreMouseEvents(ignore, options);
  }
  setOpacity(val) {
    previewAudit.opacityCalls.push(Number(val));
    return super.setOpacity(val);
  }
  show() {
    return super.showInactive();
  }
  focus() {}
}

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
const { PREVIEW_STAGE_PAD } = require(path.join(ROOT, "main", "auxDragPreview.js"));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 12000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(40);
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

function buildLiveAuxShellBundle(tmpDir) {
  const entryPath = path.join(tmpDir, "aux-entry.jsx");
  const outDir = path.join(tmpDir, "aux-dist");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    entryPath,
    [
      `import React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import ${JSON.stringify(path.join(ROOT, "src", "app.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "cowriter-desktop.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "theme-desktop.css"))};`,
      `import AuxWorkspaceWindowRoot from ${JSON.stringify(path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"))};`,
      `createRoot(document.getElementById("root")).render(<AuxWorkspaceWindowRoot />);`,
    ].join("\n"),
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: ROOT,
      entry: entryPath,
      output: { path: outDir, filename: "aux-bundle.js" },
      resolve: {
        extensions: [".js", ".jsx", ".mjs", ".json"],
        modules: [path.join(ROOT, "node_modules"), "node_modules"],
      },
      module: {
        rules: [
          {
            test: /\.(js|jsx|mjs)$/,
            exclude: /node_modules/,
            use: {
              loader: "babel-loader",
              options: {
                configFile: false,
                babelrc: false,
                presets: [
                  ["@babel/preset-env", { targets: { electron: "45" } }],
                  ["@babel/preset-react", { runtime: "classic" }],
                ],
              },
            },
          },
          { test: /\.css$/, use: ["style-loader", "css-loader"] },
          { test: /\.(png|jpe?g|gif|svg|woff2?|ttf|eot)$/i, type: "asset/inline" },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) return reject(new Error(stats.toString({ colors: false, errors: true })));
      resolve(path.join(outDir, "aux-bundle.js"));
    });
  });
}

function startAuxShellServer(bundlePath) {
  const bundleJs = fs.readFileSync(bundlePath, "utf8");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="/aux-bundle.js"></script></body></html>`;
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/aux-bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(bundleJs);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        origin: `http://127.0.0.1:${srv.address().port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const tag = u.searchParams.get("tag") || "p1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Synthetic-${tag}</title></head>
<body style="margin:0;height:2400px;background:linear-gradient(#e0f2fe,#ffffff);font-family:sans-serif;padding:24px;">
  <h1>Synthetic Page ${tag}</h1>
  <input id="inp" value="" />
  <script>
    window.__tag = ${JSON.stringify(tag)};
    window.__heap = { token: "heap-${tag}-" + Math.random().toString(36).slice(2) };
  </script>
</body>
</html>`);
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${srv.address().port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

const hardTimeout = setTimeout(() => {
  console.error("cobrowser-chrome-tab-drag Electron test timed out");
  app.exit(2);
}, 75000);
hardTimeout.unref();

app.whenReady().then(async () => {
  let shellSrv = null;
  let fixtureSrv = null;
  let mainWin = null;
  const auxWorkspace = createAuxWorkspaceManager();
  try {
    const [bundlePath, fixture] = await Promise.all([
      buildLiveAuxShellBundle(profile),
      startFixtureServer(),
    ]);
    fixtureSrv = fixture;
    shellSrv = await startAuxShellServer(bundlePath);

    ipcMain.handle("app:getVersion", () => app.getVersion());
    ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
    ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
    ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });

    mainWin = new NonIntrusiveAuxWindow({
      x: 40,
      y: 40,
      width: 1120,
      height: 700,
      show: false,
      webPreferences: {
        preload: path.join(ROOT, "bridge", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    await mainWin.loadURL("data:text/html,<!doctype html><html><body><div id='main'>Main</div></body></html>");
    mainWin.showInactive();

    const mainReceivedCommits = [];
    const mainReceivedFeedback = [];
    const origSend = mainWin.webContents.send.bind(mainWin.webContents);
    mainWin.webContents.send = (ch, payload) => {
      if (ch === "aux:ptr-drag-commit-chat-ref") mainReceivedCommits.push(payload);
      if (ch === "aux:ptr-drag-feedback") mainReceivedFeedback.push(payload);
      return origSend(ch, payload);
    };

    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
    auxWorkspace.configure({
      app,
      BrowserWindow: NonIntrusiveAuxWindow,
      PreviewBrowserWindow: AuditedPreviewWindow,
      screen,
      ipcMain,
      nativeTheme,
      getMainWindow: () => mainWin,
      browserView,
      appRoot: ROOT,
      devServerOrigin: shellSrv.origin,
      usePayloadScreenPoint: true,
      effectiveAppearanceIsDark: () => false,
    });
    auxWorkspace.registerIpcHandlers(ipcMain);

    // 1. Create two live WebContentsViews under conv-A in mainWindow
    const convA = "conv-A";
    await browserView.execCommand("conversation.attachUI", {}, { origin: "user", conversationId: convA });
    await browserView.execCommand(
      "view.setBounds",
      { x: 20, y: 80, width: 500, height: 580, radius: 0 },
      { origin: "user", conversationId: convA },
    );
    await browserView.execCommand(
      "view.setVisible",
      { visible: true, owner: "test", reason: "active" },
      { origin: "user", conversationId: convA },
    );
    const created1 = await browserView.execCommand(
      "tab.new",
      { url: `${fixtureSrv.baseUrl}/?tag=alpha` },
      { origin: "user", conversationId: convA },
    );
    const wid1 = created1.id;
    const created2 = await browserView.execCommand(
      "tab.new",
      { url: `${fixtureSrv.baseUrl}/?tag=beta` },
      { origin: "user", conversationId: convA },
    );
    const wid2 = created2.id;

    // Activate wid1 so it paints a real frame for capturePage()
    await browserView.execCommand(
      "tab.activate",
      { id: wid1 },
      { origin: "user", conversationId: convA },
    );

    const liveWin1 = bvProbe.windows.get(wid1);
    const liveWin2 = bvProbe.windows.get(wid2);
    assert.ok(liveWin1?.view?.webContents, "wid1 live WebContentsView exists");
    assert.ok(liveWin2?.view?.webContents, "wid2 live WebContentsView exists");
    await liveWin1._bootstrap;
    await liveWin2._bootstrap;

    await until(
      async () => {
        try {
          return await liveWin1.view.webContents.executeJavaScript("Boolean(window.__heap && window.__heap.token)");
        } catch {
          return false;
        }
      },
      10000,
      "wid1 fixture loaded",
    );

    // Mutate form input & scroll position inside live page wid1 so we can prove ZERO reload!
    await liveWin1.view.webContents.executeJavaScript(`
      document.getElementById('inp').value = 'unsaved-form-state-42';
      window.scrollTo(0, 320);
      true;
    `);
    const heapBefore = await liveWin1.view.webContents.executeJavaScript("window.__heap.token");
    const wcIdBefore = liveWin1.view.webContents.id;

    // Register main CoBrowser tab strip & full chat area (right side of mainWin)
    const mainContent = mainWin.getContentBounds();
    auxWorkspace.setDropSurfacesForTest({
      windowId: "main",
      tabStripRect: { x: 12, y: 10, width: 500, height: 36 },
      chatArea: {
        conversationId: "conv-B", // distinct active conversation in main to verify target routing!
        canAcceptRef: true,
        rect: { x: 540, y: 16, width: 560, height: 660 },
      },
    });

    // 2. Start pointer drag on wid1 & move outside tab strip -> REAL translucent preview BrowserWindow!
    const d1 = auxWorkspace.startPointerDrag("main", {
      kind: "cobrowser",
      itemId: wid1,
      ownerConversationId: convA,
      title: "Synthetic-alpha",
      url: `${fixtureSrv.baseUrl}/?tag=alpha`,
      previewSize: { width: 640, height: 460 },
      grabOffset: { x: 60, y: 14 },
      screenPoint: { x: mainContent.x + 120, y: mainContent.y + 24 },
    });
    assert.equal(d1.ok, true);
    assert.equal(d1.eligible, true);

    // Give capturePage() a brief moment to complete in memory, then move past detach threshold
    await wait(240);
    const detachPt = { x: mainContent.x + 220, y: mainContent.y + 260 };
    const mDetach = auxWorkspace.movePointerDrag("main", { dragId: d1.dragId, screenPoint: detachPt });
    assert.equal(mDetach.phase, "detached-preview");
    assert.equal(mDetach.showPreview, true);

    const previewCtrl = auxWorkspace.getDragPreviewController();
    const previewWin = previewCtrl?.getWindow?.();
    assert.ok(previewWin && !previewWin.isDestroyed(), "real preview BrowserWindow created");
    assert.equal(previewCtrl.isVisible(), true, "preview BrowserWindow is visible during drag");
    assert.equal(previewWin.isFocusable(), false, "preview BrowserWindow is non-focusable");
    assert.ok(
      previewAudit.ignoreMouseEventsCalls.some((c) => c.ignore === true),
      "preview BrowserWindow enforces setIgnoreMouseEvents(true)",
    );
    const lastOpacity = previewAudit.opacityCalls[previewAudit.opacityCalls.length - 1];
    assert.ok(lastOpacity > 0.5 && lastOpacity < 0.95, `preview opacity is translucent (got ${lastOpacity})`);
    const pvBounds = previewWin.getBounds();
    const expectedBounds = previewCtrl.getLastBounds();
    assert.ok(
      Math.abs(pvBounds.x - (expectedBounds.x - PREVIEW_STAGE_PAD)) <= 6,
      `preview window tracks x (${pvBounds.x} vs ${expectedBounds.x - PREVIEW_STAGE_PAD})`,
    );

    // Verify in-memory screenshot rendered inside preview DOM (never persisted!)
    const previewImgState = await until(
      async () => {
        try {
          return await previewWin.webContents.executeJavaScript(`
            (() => {
              const img = document.getElementById('pv-snapshot');
              return img && img.src && img.src.startsWith('data:image/jpeg;base64,') ? img.src.length : 0;
            })()
          `);
        } catch {
          return 0;
        }
      },
      4000,
      "preview received in-memory capturePage JPEG",
    );
    assert.ok(previewImgState > 100, "preview displays real in-memory JPEG snapshot");

    // Verify live WebContentsView has NOT been detached prematurely!
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0, "no aux window created before mouseup");
    assert.equal(liveWin1.view.webContents.id, wcIdBefore, "same live webContents id");

    // 3. Move into ANY chat content area (top message region, NOT input box!) -> preview hides!
    const chatMessagePt = { x: mainContent.x + 760, y: mainContent.y + 120 };
    const mChat = auxWorkspace.movePointerDrag("main", { dragId: d1.dragId, screenPoint: chatMessagePt });
    assert.equal(mChat.phase, "chat-ref");
    assert.equal(mChat.targetConversationId, "conv-B");
    assert.equal(previewCtrl.isVisible(), false, "preview collapses immediately on entering chat area");
    assert.ok(
      mainReceivedFeedback.some((f) => f.active && f.phase === "chat-ref" && f.targetConversationId === "conv-B"),
      "main received restrained chat-ref feedback",
    );

    // Move OUT of chat area -> preview restores!
    const mRestore = auxWorkspace.movePointerDrag("main", { dragId: d1.dragId, screenPoint: detachPt });
    assert.equal(mRestore.phase, "detached-preview");
    assert.equal(previewCtrl.isVisible(), true, "preview restores immediately on leaving chat area");

    // Move back into chat area and drop -> commits chat ref to conv-B, keeps wid1 untouched in main!
    auxWorkspace.movePointerDrag("main", { dragId: d1.dragId, screenPoint: chatMessagePt });
    const endChat = auxWorkspace.endPointerDrag("main", { dragId: d1.dragId, screenPoint: chatMessagePt });
    assert.equal(endChat.action, "insert-chat-ref");
    assert.equal(endChat.targetConversationId, "conv-B");
    assert.equal(previewCtrl.isVisible(), false);
    assert.equal(mainReceivedCommits.length, 1);
    assert.equal(mainReceivedCommits[0].targetConversationId, "conv-B");
    assert.equal(mainReceivedCommits[0].refDescriptor.kind, "browser_tab_full");
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0);

    // 4. Escape / cancel path: drag out -> preview visible -> cancel -> preview hidden & image cleared!
    const dCancel = auxWorkspace.startPointerDrag("main", {
      kind: "cobrowser",
      itemId: wid1,
      ownerConversationId: convA,
      title: "Synthetic-alpha",
      url: `${fixtureSrv.baseUrl}/?tag=alpha`,
      screenPoint: { x: mainContent.x + 120, y: mainContent.y + 24 },
    });
    auxWorkspace.movePointerDrag("main", { dragId: dCancel.dragId, screenPoint: detachPt });
    assert.equal(previewCtrl.isVisible(), true);
    auxWorkspace.cancelPointerDrag(dCancel.dragId, "escape");
    assert.equal(previewCtrl.isVisible(), false);
    const clearedSrc = await previewWin.webContents.executeJavaScript(
      `document.getElementById('pv-snapshot')?.getAttribute('src') || ""`,
    );
    assert.equal(clearedSrc, "", "screenshot cleared from preview DOM memory on cancel");

    // 5. Tear-off drop outside -> creates real aux-1 and moves the EXACT SAME live WebContentsView!
    const dTear = auxWorkspace.startPointerDrag("main", {
      kind: "cobrowser",
      itemId: wid1,
      ownerConversationId: convA,
      title: "Synthetic-alpha",
      url: `${fixtureSrv.baseUrl}/?tag=alpha`,
      previewSize: { width: 700, height: 520 },
      screenPoint: { x: mainContent.x + 120, y: mainContent.y + 24 },
    });
    const outsidePt = { x: mainContent.x + 1280, y: mainContent.y + 220 };
    auxWorkspace.movePointerDrag("main", { dragId: dTear.dragId, screenPoint: outsidePt });
    const torn = auxWorkspace.endPointerDrag("main", { dragId: dTear.dragId, screenPoint: outsidePt });
    assert.equal(torn.ok, true);
    assert.equal(torn.action, "tear-off-new-aux");
    const auxId1 = torn.auxWindowId;
    const auxBw1 = auxWorkspace.getHostBrowserWindow(auxId1);
    assert.ok(auxBw1 && !auxBw1.isDestroyed(), "real aux BrowserWindow created on drop");

    await until(
      () => auxBw1.contentView.children.includes(liveWin1.view),
      12000,
      "live WebContentsView reparented into new aux window",
    );

    // Prove live page identity: same webContents.id, same JS heap token, same input value, same scrollY!
    const afterState = await liveWin1.view.webContents.executeJavaScript(`({
      token: window.__heap.token,
      input: document.getElementById('inp').value,
      scrollY: window.scrollY
    })`);
    assert.equal(liveWin1.view.webContents.id, wcIdBefore, "exact same WebContents instance");
    assert.equal(afterState.token, heapBefore, "zero page reload on tear-off");
    assert.equal(afterState.input, "unsaved-form-state-42", "form input preserved");
    assert.equal(afterState.scrollY, 320, "scroll position preserved");

    // 6. While main drags wid2, existing aux-1 MUST NOT show any "drop into me" overlay or hide its live page!
    const dOther = auxWorkspace.startPointerDrag("main", {
      kind: "cobrowser",
      itemId: wid2,
      ownerConversationId: convA,
      title: "Synthetic-beta",
      url: `${fixtureSrv.baseUrl}/?tag=beta`,
      screenPoint: { x: mainContent.x + 180, y: mainContent.y + 24 },
    });
    auxWorkspace.movePointerDrag("main", { dragId: dOther.dragId, screenPoint: detachPt });
    await wait(120);
    const auxHasDropOverlay = await auxBw1.webContents.executeJavaScript(
      `Boolean(document.getElementById('drop-overlay'))`,
    );
    assert.equal(auxHasDropOverlay, false, "aux-1 must NOT render #drop-overlay during other tab drag");
    assert.equal(
      auxBw1.contentView.children.includes(liveWin1.view),
      true,
      "aux-1 keeps its live WebContentsView mounted and visible while main drags another tab",
    );
    auxWorkspace.cancelPointerDrag(dOther.dragId, "escape");

    // 7. Drag FROM aux-1 into main's chat area -> commits ref to conv-B, keeps wid1 live in aux-1 under convA!
    const aux1Bounds = auxBw1.getContentBounds();
    const dFromAuxChat = auxWorkspace.startPointerDrag(auxId1, {
      kind: "cobrowser",
      itemId: wid1,
      ownerConversationId: convA,
      title: "Synthetic-alpha",
      url: `${fixtureSrv.baseUrl}/?tag=alpha`,
      sourceTabStripRect: { x: 10, y: 8, width: 420, height: 36 },
      screenPoint: { x: aux1Bounds.x + 100, y: aux1Bounds.y + 22 },
    });
    const mAuxToChat = auxWorkspace.movePointerDrag(auxId1, {
      dragId: dFromAuxChat.dragId,
      screenPoint: chatMessagePt,
    });
    assert.equal(mAuxToChat.phase, "chat-ref");
    assert.equal(previewCtrl.isVisible(), false, "preview collapses when aux tab enters main chat area");
    const endAuxChat = auxWorkspace.endPointerDrag(auxId1, {
      dragId: dFromAuxChat.dragId,
      screenPoint: chatMessagePt,
    });
    assert.equal(endAuxChat.action, "insert-chat-ref");
    assert.equal(endAuxChat.targetConversationId, "conv-B");
    assert.equal(mainReceivedCommits.length, 2);
    assert.equal(
      auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${wid1}`]?.ownerConversationId,
      convA,
      "ownerConversationId stays convA after dropping ref into conv-B",
    );

    // 8. Drag FROM aux-1 onto main CoBrowser tab strip -> reclaims exact same live WebContentsView back to main!
    const mainTabStripPt = { x: mainContent.x + 180, y: mainContent.y + 24 };
    const dReclaim = auxWorkspace.startPointerDrag(auxId1, {
      kind: "cobrowser",
      itemId: wid1,
      ownerConversationId: convA,
      title: "Synthetic-alpha",
      url: `${fixtureSrv.baseUrl}/?tag=alpha`,
      sourceTabStripRect: { x: 10, y: 8, width: 420, height: 36 },
      screenPoint: { x: aux1Bounds.x + 100, y: aux1Bounds.y + 22 },
    });
    const mToMainStrip = auxWorkspace.movePointerDrag(auxId1, {
      dragId: dReclaim.dragId,
      screenPoint: mainTabStripPt,
    });
    assert.equal(mToMainStrip.phase, "target-tab-strip");
    assert.equal(mToMainStrip.targetWindowId, "main");
    const endReclaim = auxWorkspace.endPointerDrag(auxId1, {
      dragId: dReclaim.dragId,
      screenPoint: mainTabStripPt,
    });
    assert.equal(endReclaim.action, "reclaim-to-main");
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0);
    await until(
      () => mainWin.contentView.children.includes(liveWin1.view),
      10000,
      "live WebContentsView reclaimed cleanly back into mainWindow",
    );
    const heapAfterReclaim = await liveWin1.view.webContents.executeJavaScript("window.__heap.token");
    assert.equal(heapAfterReclaim, heapBefore, "zero reload after aux -> main reclaim");

    console.log("PASS: cobrowser-chrome-tab-drag isolated Electron verification (8/8 scenarios)");
    clearTimeout(hardTimeout);
    auxWorkspace.destroyAll();
    browserView.destroyAll();
    if (mainWin && !mainWin.isDestroyed()) mainWin.destroy();
    await shellSrv?.close?.();
    await fixtureSrv?.close?.();
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    clearTimeout(hardTimeout);
    try { auxWorkspace.destroyAll(); } catch {}
    try { browserView.destroyAll(); } catch {}
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch {}
    try { await shellSrv?.close?.(); } catch {}
    try { await fixtureSrv?.close?.(); } catch {}
    app.exit(1);
  }
});
