/**
 * Isolated Real Electron End-to-End Verification Harness (MainHarness + Real Aux/Preview/WebContentsView):
 * Exercises REAL bundled React components (`CobrowserTabItem`, `AuxWorkspaceWindowRoot`,
 * `MiniSlateComposer`, `createCobrowserPointerTabDragController`, `chatDropSurfaceRegistry`
 * + `observeChatDropBlockingOverlays`) across REAL `ipcRenderer.invoke` -> `ipcMain.handle`
 * IPC channels, REAL `BrowserWindow` preview & aux windows, REAL `bridge/aux-workspace-window.js`
 * static fallback shell, REAL macOS `createAuxWindowOcclusionChecker` (`window_hit_test.node`,
 * zero-hook & zero Computer Use dependency), and REAL `WebContentsView` live pages!
 *
 * Scope honesty:
 * - Main window runs a minimal `MainHarness` shell (NOT full authenticated `App.jsx` / `ChatTab` /
 *   `ChatConversationPanel`; `ProjectChatDock`/`ChatTab` overlay propagation is separately covered
 *   by real React/JSDOM tests in `tests/cobrowser-chrome-tab-drag.test.mjs`).
 * - Isolated `--user-data-dir=/tmp/flops-probe-...` (never touches running FlopsDesktop or user profile)
 * - `app.dock.hide()` on macOS + unfocusable click-through windows
 * - Local 127.0.0.1 synthetic HTML pages only (zero private web pages)
 * - Uses `usePayloadScreenPoint: true` + injectable occlusion toggle in synthetic drag scenarios so
 *   user's physical mouse is never touched. (Does NOT substitute for physical mouse / Windows tests!)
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

let failNextAuxCreate = false;

class NonIntrusiveAuxWindow extends BrowserWindow {
  constructor(opts = {}) {
    if (failNextAuxCreate) {
      failNextAuxCreate = false;
      throw new Error("simulated BrowserWindow creation error");
    }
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
  focus() {}
}

const previewAudit = {
  ignoreMouseEventsCalls: [],
  opacityCalls: [],
  showInactiveCalls: 0,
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
  showInactive() {
    previewAudit.showInactiveCalls += 1;
    return super.showInactive();
  }
  show() {
    previewAudit.showInactiveCalls += 1;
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

function buildLiveTestBundles(tmpDir) {
  const outDir = path.join(tmpDir, "bundle-dist");
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Live AuxWorkspaceWindowRoot entry
  const auxEntry = path.join(tmpDir, "aux-entry.jsx");
  fs.writeFileSync(
    auxEntry,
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

  // 2. Live Main Window React harness entry: mounts REAL CobrowserTabItem +
  //    createCobrowserPointerTabDragController + chatDropSurfaceRegistry + MiniSlateComposer
  //    over REAL window.flopsCore.auxWorkspace IPC!
  const mainEntry = path.join(tmpDir, "main-entry.jsx");
  fs.writeFileSync(
    mainEntry,
    `
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(ROOT, "src", "app.css"))};
import ${JSON.stringify(path.join(ROOT, "src", "cowriter-desktop.css"))};
import { CobrowserTabItem } from ${JSON.stringify(path.join(ROOT, "src", "components", "CobrowserChromeShared.jsx"))};
import MiniSlateComposer from ${JSON.stringify(path.join(ROOT, "src", "components", "MiniSlateComposer.jsx"))};
import { createCobrowserPointerTabDragController, serializeClientRect } from ${JSON.stringify(path.join(ROOT, "src", "lib", "cobrowserPointerTabDrag.mjs"))};
import {
  registerChatDropSurface,
  dispatchPointerChatRefDrop,
  publishMainChatDropSurface,
  isChatSurfaceDomBlocked,
  observeChatDropBlockingOverlays,
} from ${JSON.stringify(path.join(ROOT, "src", "lib", "chatDropSurfaceRegistry.js"))};

function MainHarness() {
  const aux = window.flopsCore.auxWorkspace;
  const [tabs, setTabs] = useState([]);
  const [surfaceVisible, setSurfaceVisible] = useState(true);
  const [tabStripOpen, setTabStripOpen] = useState(true);
  const [chatHover, setChatHover] = useState(null);
  const [insertedRefs, setInsertedRefs] = useState([]);
  const [cancelledEvents, setCancelledEvents] = useState([]);
  const barRef = useRef(null);
  const chatRef = useRef(null);
  const composerRef = useRef(null);
  const surfaceOwnerRef = useRef({});
  const surfaceVisibleRef = useRef(surfaceVisible);
  surfaceVisibleRef.current = surfaceVisible;

  const dragCtrlRef = useRef(null);
  if (!dragCtrlRef.current) {
    dragCtrlRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => window.flopsCore.auxWorkspace,
    });
  }

  useEffect(() => {
    window.__harness = {
      setTabs,
      setSurfaceVisible,
      setTabStripOpen,
      getInsertedRefs: () => insertedRefs,
      getCancelledEvents: () => cancelledEvents,
      getChatHover: () => chatHover,
      isDragActive: () => dragCtrlRef.current.isActive(),
    };
  });

  useEffect(() => {
    const offCommit = aux.onPtrDragCommitChatRef((payload) => {
      dispatchPointerChatRefDrop({
        targetConversationId: payload.targetConversationId,
        refDescriptor: payload.refDescriptor,
        clientPoint: payload.clientPoint || null,
      });
    });
    const offFb = aux.onPtrDragFeedback((payload) => {
      if (surfaceVisibleRef.current && payload?.active && payload.phase === "chat-ref" && payload.targetConversationId === "conv-B") {
        setChatHover(payload);
        if (payload.clientPoint) composerRef.current?.updatePointerTabDropCaret?.(payload.clientPoint.x, payload.clientPoint.y);
      } else {
        setChatHover(null);
        composerRef.current?.clearPointerTabDropCaret?.();
      }
    });
    const offCancel = aux.onPtrDragCancelled((payload) => {
      setCancelledEvents((prev) => [...prev, payload]);
      dragCtrlRef.current.cancelFromMain(payload?.dragId || "", payload?.reason || "main");
    });
    return () => { offCommit(); offFb(); offCancel(); };
  }, [aux]);

  useEffect(() => {
    return registerChatDropSurface("conv-B", {
      isActive: () => Boolean(surfaceVisibleRef.current && !isChatSurfaceDomBlocked(chatRef.current)),
      commitRefDrop: (refDesc, cp) => {
        if (!surfaceVisibleRef.current || isChatSurfaceDomBlocked(chatRef.current)) return false;
        return Boolean(composerRef.current?.commitPointerTabDrop?.(refDesc, cp));
      },
    });
  }, []);

  useEffect(() => {
    const pushBounds = () => {
      if (!surfaceVisible || isChatSurfaceDomBlocked(chatRef.current)) {
        publishMainChatDropSurface(aux, surfaceOwnerRef.current, null);
        setChatHover(null);
        return;
      }
      const rect = serializeClientRect(chatRef.current);
      publishMainChatDropSurface(aux, surfaceOwnerRef.current, rect ? {
        conversationId: "conv-B",
        canAcceptRef: true,
        docVisible: true,
        rect,
      } : null);
    };
    pushBounds();
    const unobs = observeChatDropBlockingOverlays(chatRef.current, pushBounds);
    return () => { unobs(); };
  }, [aux, surfaceVisible]);

  useEffect(() => {
    const rect = tabStripOpen ? serializeClientRect(barRef.current) : null;
    void aux.updateDropSurfaces({ tabStripRect: rect });
  }, [aux, tabStripOpen, tabs.length]);

  return (
    <div style={{ display: "flex", width: "100vw", height: "100vh", overflow: "hidden" }}>
      <div style={{ width: 520, height: "100%", display: "flex", flexDirection: "column" }}>
        {tabStripOpen ? (
          <div ref={barRef} data-testid="main-tab-strip" style={{ height: 42, display: "flex", gap: 6, padding: "4px 10px" }}>
            {tabs.map((t) => (
              <CobrowserTabItem
                key={t.id}
                tabId={t.id}
                label={t.title}
                active={t.active}
                draggable={false}
                onPointerDown={(e, sup) => {
                  dragCtrlRef.current.begin(e, {
                    getSourceTabStripRect: () => serializeClientRect(barRef.current),
                    getPreviewSize: () => ({ width: 640, height: 460 }),
                    buildStartPayload: () => ({
                      kind: "cobrowser",
                      itemId: t.id,
                      ownerConversationId: t.ownerConversationId,
                      title: t.title,
                      url: t.url,
                      canLosslessTransfer: true,
                    }),
                    onSuppressClickStart: () => sup?.markDragStart?.(),
                    onSuppressClickEnd: () => sup?.markDragEnd?.(),
                  });
                }}
              />
            ))}
          </div>
        ) : null}
        <div style={{ flex: 1 }} />
      </div>
      <div ref={chatRef} data-testid="main-chat-area" style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", justifyContent: "flex-end", padding: 16 }}>
        <div className="composer-pill">
          <MiniSlateComposer
            ref={composerRef}
            onDropTabRef={(refDesc) => setInsertedRefs((prev) => [...prev, refDesc])}
          />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<MainHarness />);
`,
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: ROOT,
      entry: { aux: auxEntry, main: mainEntry },
      output: { path: outDir, filename: "[name]-bundle.js" },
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
                  ["@babel/preset-react", { runtime: "automatic" }],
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
      resolve({
        auxBundle: path.join(outDir, "aux-bundle.js"),
        mainBundle: path.join(outDir, "main-bundle.js"),
      });
    });
  });
}

function startShellServer({ auxBundle, mainBundle }) {
  const auxJs = fs.readFileSync(auxBundle, "utf8");
  const mainJs = fs.readFileSync(mainBundle, "utf8");
  const pageHtml = (scriptPath) =>
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script src="${scriptPath}"></script></body></html>`;
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/aux-bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(auxJs);
        return;
      }
      if (u.pathname === "/main-bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(mainJs);
        return;
      }
      if (u.pathname === "/main") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(pageHtml("/main-bundle.js"));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(pageHtml("/aux-bundle.js"));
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
      const bg = tag === "alpha" ? "#dbeafe" : "#dcfce7";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Synthetic-${tag}</title></head>
<body style="margin:0;height:2400px;background:${bg};font-family:sans-serif;padding:24px;">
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
}, 90000);
hardTimeout.unref();

app.whenReady().then(async () => {
  let shellSrv = null;
  let fixtureSrv = null;
  let mainWin = null;
  const fakePowerListeners = new Map();
  const auxWorkspace = createAuxWorkspaceManager();

  try {
    const [bundles, fixture] = await Promise.all([
      buildLiveTestBundles(profile),
      startFixtureServer(),
    ]);
    fixtureSrv = fixture;
    shellSrv = await startShellServer(bundles);

    ipcMain.handle("app:getVersion", () => app.getVersion());
    ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
    ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
    ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });

    let syntheticExternalOcclusion = false;
    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
    auxWorkspace.configure({
      app,
      BrowserWindow: NonIntrusiveAuxWindow,
      PreviewBrowserWindow: AuditedPreviewWindow,
      screen,
      ipcMain,
      nativeTheme,
      powerMonitor: {
        on(ev, fn) {
          if (!fakePowerListeners.has(ev)) fakePowerListeners.set(ev, new Set());
          fakePowerListeners.get(ev).add(fn);
        },
      },
      getMainWindow: () => mainWin,
      browserView,
      appRoot: ROOT,
      devServerOrigin: shellSrv.origin,
      usePayloadScreenPoint: true,
      isPointOccludedByExternalApp: () => syntheticExternalOcclusion,
      effectiveAppearanceIsDark: () => false,
    });
    auxWorkspace.registerIpcHandlers(ipcMain);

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
    mainWin.webContents.on("console-message", (_ev, level, msg) => {
      if (level >= 2) console.error("[mainWin console]", msg);
    });
    await mainWin.loadURL(`${shellSrv.origin}/main`);
    mainWin.showInactive();
    await until(() => mainWin.webContents.executeJavaScript("Boolean(window.__harness)"), 8000, "main harness mounted");

    // Create two live WebContentsViews under conv-A
    const convA = "conv-A";
    await browserView.execCommand("conversation.attachUI", {}, { origin: "user", conversationId: convA });
    await browserView.execCommand("view.setBounds", { x: 20, y: 80, width: 480, height: 560, radius: 0 }, { origin: "user", conversationId: convA });
    await browserView.execCommand("view.setVisible", { visible: true, owner: "test", reason: "active" }, { origin: "user", conversationId: convA });

    const created1 = await browserView.execCommand("tab.new", { url: `${fixtureSrv.baseUrl}/?tag=alpha` }, { origin: "user", conversationId: convA });
    const wid1 = created1.id;
    const created2 = await browserView.execCommand("tab.new", { url: `${fixtureSrv.baseUrl}/?tag=beta` }, { origin: "user", conversationId: convA });
    const wid2 = created2.id;
    await browserView.execCommand("tab.activate", { id: wid1 }, { origin: "user", conversationId: convA });

    const liveWin1 = bvProbe.windows.get(wid1);
    const liveWin2 = bvProbe.windows.get(wid2);
    await liveWin1._bootstrap;
    await liveWin2._bootstrap;
    await until(() => liveWin1.view.webContents.executeJavaScript("Boolean(window.__heap && window.__heap.token)").catch(() => false), 10000, "wid1 loaded");
    await until(() => liveWin2.view.webContents.executeJavaScript("Boolean(window.__heap && window.__heap.token)").catch(() => false), 10000, "wid2 loaded");

    await liveWin1.view.webContents.executeJavaScript(`
      document.getElementById('inp').value = 'unsaved-form-42';
      window.scrollTo(0, 310);
      true;
    `);
    const heapBefore1 = await liveWin1.view.webContents.executeJavaScript("window.__heap.token");
    const wcIdBefore1 = liveWin1.view.webContents.id;

    // Mount real tabs into MainHarness React component!
    await mainWin.webContents.executeJavaScript(`
      window.__harness.setTabs([
        { id: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A", title: "Synthetic-alpha", url: ${JSON.stringify(`${fixtureSrv.baseUrl}/?tag=alpha`)}, active: true },
        { id: ${JSON.stringify(wid2)}, ownerConversationId: "conv-A", title: "Synthetic-beta", url: ${JSON.stringify(`${fixtureSrv.baseUrl}/?tag=beta`)}, active: false },
      ]);
      true;
    `);
    await wait(120);

    const mainContent = mainWin.getContentBounds();

    // SCENARIO 1 + 2: REAL DOM Pointer Events on React CobrowserTabItem -> REAL preload IPC ->
    // real translucent preview window -> enter ANY chat area -> collapse -> drop -> REAL MiniSlateComposer receives ref!
    await mainWin.webContents.executeJavaScript(`
      (() => {
        const tab = document.querySelector('[data-cobrowser-tab="${wid1}"]');
        const r = tab.getBoundingClientRect();
        const cx = Math.round(r.left + 24);
        const cy = Math.round(r.top + 14);
        tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerId: 1, clientX: cx, clientY: cy, screenX: ${mainContent.x} + cx, screenY: ${mainContent.y} + cy }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 1, clientX: 200, clientY: 260, screenX: ${mainContent.x} + 200, screenY: ${mainContent.y} + 260 }));
      })();
    `);

    const previewCtrl = await until(() => {
      const c = auxWorkspace.getDragPreviewController();
      return c && c.isPresented() ? c : null;
    }, 5000, "real preview window presented after render ACK from React DOM pointer drag");
    const previewWin = previewCtrl.getWindow();
    assert.equal(previewWin.isFocusable(), false);
    assert.ok(previewAudit.ignoreMouseEventsCalls.some((c) => c.ignore === true));
    assert.ok(previewAudit.opacityCalls.some((v) => v > 0.5 && v < 0.95));
    assert.ok(previewAudit.showInactiveCalls >= 1);

    // Verify in-memory JPEG snapshot arrived in real preview DOM
    await until(
      () => previewWin.webContents.executeJavaScript(`document.getElementById('pv-snapshot')?.src?.startsWith('data:image/jpeg;base64,')`).catch(() => false),
      4000,
      "preview DOM received in-memory capturePage JPEG",
    );

    // Move pointer into UPPER message area of chat (not composer input!) ->
    // expanded window preview collapses into compact cursor-following tab chip (NO chat drop-hint banner)!
    await mainWin.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 1, clientX: 760, clientY: 120, screenX: ${mainContent.x} + 760, screenY: ${mainContent.y} + 120 }));
    `);
    await until(() => previewCtrl.isPresented() && previewCtrl.getCurrentMode() === "chip", 4000, "preview switched and presented as compact cursor-following chip over chat area");
    const chipDomState = await until(
      () =>
        previewWin.webContents
          .executeJavaScript(`({
            mode: document.documentElement.dataset.mode,
            title: document.getElementById('pv-chip-title')?.textContent || "",
            fallbackVisible: !document.getElementById('pv-chip-fallback')?.classList.contains('is-hidden'),
            hasSnapshotCached: Boolean(document.getElementById('pv-snapshot')?.src?.startsWith('data:image/jpeg;base64,')),
          })`)
          .then((st) => (st.mode === "chip" ? st : null))
          .catch(() => null),
      4000,
      "preview DOM rendered compact chip mode",
    );
    assert.equal(chipDomState.title, "Synthetic-alpha");
    assert.equal(chipDomState.hasSnapshotCached, true, "snapshot stays cached in memory during chip mode");
    const chipBounds1 = previewWin.getBounds();
    assert.ok(chipBounds1.width <= 280 && chipBounds1.height <= 64, `real chip BrowserWindow is compact (${chipBounds1.width}x${chipBounds1.height})`);
    const hasOldChatHint = await mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="chat-webtab-ref-hint"]'))`);
    assert.equal(hasOldChatHint, false, "NO special chat-webtab-ref-hint banner rendered in chat area");

    // Follow pointer inside chat area -> real chip BrowserWindow moves smoothly with cursor!
    await mainWin.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 1, clientX: 880, clientY: 220, screenX: ${mainContent.x} + 880, screenY: ${mainContent.y} + 220 }));
    `);
    await until(() => {
      const b = previewWin.getBounds();
      return b.x > chipBounds1.x && b.y > chipBounds1.y;
    }, 4000, "real chip BrowserWindow follows pointer inside chat area");

    // Leave chat area (outside main) -> restores expanded translucent full-page window preview with snapshot intact!
    await mainWin.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 1, clientX: 200, clientY: 260, screenX: ${mainContent.x} + 200, screenY: ${mainContent.y} + 260 }));
    `);
    await until(() => previewCtrl.isPresented() && previewCtrl.getCurrentMode() === "window", 4000, "leaving chat area restores and presents expanded window preview");
    const restoredBounds = previewWin.getBounds();
    assert.ok(restoredBounds.width >= 460 && restoredBounds.height >= 360, `restored full window preview (${restoredBounds.width}x${restoredBounds.height})`);
    const restoredSnap = await previewWin.webContents.executeJavaScript(`document.getElementById('pv-snapshot')?.src?.startsWith('data:image/jpeg;base64,')`);
    assert.equal(restoredSnap, true, "restored window preview keeps cached JPEG snapshot immediately");

    // Re-enter chat area & release -> REAL MiniSlateComposer receives browser_tab_full ref; chip hides; live page untouched!
    await mainWin.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 1, clientX: 760, clientY: 120, screenX: ${mainContent.x} + 760, screenY: ${mainContent.y} + 120 }));
    `);
    await until(() => previewCtrl.getCurrentMode() === "chip", 4000, "re-entering chat area switches back to chip");
    await mainWin.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, buttons: 0, pointerId: 1, clientX: 760, clientY: 120, screenX: ${mainContent.x} + 760, screenY: ${mainContent.y} + 120 }));
    `);
    await until(() => !previewCtrl.isVisible(), 4000, "chip hides after chat ref drop");
    const refsAfterDrop = await until(
      async () => {
        const list = await mainWin.webContents.executeJavaScript("window.__harness.getInsertedRefs()");
        return list.length === 1 ? list : null;
      },
      4000,
      "MiniSlateComposer received dropped webpage ref via real IPC",
    );
    assert.equal(refsAfterDrop[0].kind, "browser_tab_full");
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0);

    // SCENARIO 3: surfaceVisible = false -> dropping on chat coordinates fails closed (NO write to hidden composer!)
    await mainWin.webContents.executeJavaScript("window.__harness.setSurfaceVisible(false); true;");
    await wait(80);
    await mainWin.webContents.executeJavaScript(`
      (() => {
        const tab = document.querySelector('[data-cobrowser-tab="${wid1}"]');
        const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerId: 2, clientX: r.left + 20, clientY: r.top + 14, screenX: ${mainContent.x} + r.left + 20, screenY: ${mainContent.y} + r.top + 14 }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 2, clientX: 760, clientY: 120, screenX: ${mainContent.x} + 760, screenY: ${mainContent.y} + 120 }));
      })();
    `);
    await until(() => previewCtrl.isVisible(), 4000, "preview stays visible (not chat-ref) when surfaceVisible=false");
    // Cancel via global Escape on child WebContentsView (SCENARIO 4!)
    liveWin1.view.webContents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "Escape" });
    await until(() => !previewCtrl.isVisible(), 4000, "global Escape on child WebContentsView cancels drag");
    const cancelledList = await until(
      async () => {
        const arr = await mainWin.webContents.executeJavaScript("window.__harness.getCancelledEvents()");
        return arr.length >= 1 ? arr : null;
      },
      4000,
      "source renderer received aux:ptr-drag-cancelled from global Escape",
    );
    assert.equal(cancelledList[0].reason, "escape-global");
    assert.equal((await mainWin.webContents.executeJavaScript("window.__harness.getInsertedRefs()")).length, 1, "no ref written when surfaceVisible=false");
    await mainWin.webContents.executeJavaScript("window.__harness.setSurfaceVisible(true); true;");
    await wait(80);

    // SCENARIO 5: Real tear-off of wid1 -> immediate consecutive drag of wid2 within 240ms ->
    // zero screenshot bleed in preview DOM + exact same live WebContentsView identity!
    await mainWin.webContents.executeJavaScript(`
      (() => {
        const tab = document.querySelector('[data-cobrowser-tab="${wid1}"]');
        const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerId: 3, clientX: r.left + 20, clientY: r.top + 14, screenX: ${mainContent.x} + r.left + 20, screenY: ${mainContent.y} + r.top + 14 }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 3, clientX: 1260, clientY: 220, screenX: ${mainContent.x} + 1260, screenY: ${mainContent.y} + 220 }));
      })();
    `);
    await until(() => previewCtrl.isVisible(), 4000, "preview visible for wid1 tear-off");
    await until(
      () => previewWin.webContents.executeJavaScript(`document.getElementById('pv-snapshot')?.src?.startsWith('data:image/jpeg;base64,')`).catch(() => false),
      4000,
      "wid1 snapshot painted in preview",
    );
    await mainWin.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, buttons: 0, pointerId: 3, clientX: 1260, clientY: 220, screenX: ${mainContent.x} + 1260, screenY: ${mainContent.y} + 220 }));
    `);
    const auxId1 = await until(() => auxWorkspace.getGlobalSnapshot().auxWindows[0]?.auxWindowId || "", 6000, "aux-1 created from real pointerup");
    const auxBw1 = auxWorkspace.getHostBrowserWindow(auxId1);
    await until(() => auxBw1.contentView.children.includes(liveWin1.view), 10000, "wid1 reparented into aux-1");

    // Immediately start dragging wid2 (within 240ms!) while marking wid2 sensitive (pendingDialog) so it has NO snapshot:
    liveWin2.pendingDialog = { type: "alert", message: "sensitive" };
    const snapBlocked = await browserView.captureAuxPreviewSnapshot(wid2, 100);
    assert.equal(snapBlocked, null, "sensitive page with pendingDialog refuses captureAuxPreviewSnapshot");

    await mainWin.webContents.executeJavaScript(`
      (() => {
        const tab = document.querySelector('[data-cobrowser-tab="${wid2}"]');
        const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerId: 4, clientX: r.left + 20, clientY: r.top + 14, screenX: ${mainContent.x} + r.left + 20, screenY: ${mainContent.y} + r.top + 14 }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 4, clientX: 200, clientY: 280, screenX: ${mainContent.x} + 200, screenY: ${mainContent.y} + 280 }));
      })();
    `);
    await until(() => previewCtrl.isPresented(), 4000, "preview presented for rapid second drag wid2");
    const wid2SnapSrc = await previewWin.webContents.executeJavaScript(`document.getElementById('pv-snapshot')?.getAttribute('src') || ""`);
    assert.equal(wid2SnapSrc, "", "wid1 screenshot MUST be wiped immediately for rapid second drag wid2 (zero cross-drag bleed)");
    liveWin2.pendingDialog = null;

    // Also verify aux-1 has ZERO #drop-overlay during wid2 drag!
    const auxHasDropOverlay = await auxBw1.webContents.executeJavaScript(`Boolean(document.getElementById('drop-overlay'))`);
    assert.equal(auxHasDropOverlay, false, "aux-1 never shows #drop-overlay during other tab drag");

    // PowerMonitor lock-screen cancels wid2 drag AND physically destroys the preview BrowserWindow!
    for (const fn of fakePowerListeners.get("lock-screen") || []) fn();
    await until(() => !previewCtrl.isVisible() && previewWin.isDestroyed(), 4000, "lock-screen cancels active drag and destroys preview window");
    assert.equal(previewCtrl.getWindow(), null, "destroyed preview window is cleared from controller");

    // Verify wid1 live identity preserved in aux-1!
    const wid1State = await liveWin1.view.webContents.executeJavaScript(`({ token: window.__heap.token, inp: document.getElementById('inp').value, scrollY: window.scrollY })`);
    assert.equal(liveWin1.view.webContents.id, wcIdBefore1);
    assert.equal(wid1State.token, heapBefore1);
    assert.equal(wid1State.inp, "unsaved-form-42");
    assert.equal(wid1State.scrollY, 310);

    // SCENARIO 6: REAL IPC security negative tests via ipcRenderer.invoke!
    const mainStealAuxRes = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A" })`,
    );
    assert.equal(mainStealAuxRes.ok, false);
    assert.equal(mainStealAuxRes.error, "item_hosted_in_aux", "main cannot start drag on item hosted in aux");

    const auxStealMainRes = await auxBw1.webContents.executeJavaScript(
      `window.flopsAuxWindow.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid2)}, ownerConversationId: "conv-A" })`,
    );
    assert.equal(auxStealMainRes.ok, false);
    assert.equal(auxStealMainRes.error, "forbidden", "aux cannot start drag on item it does not host");

    // SCENARIO 7: Aux -> Main reclaim fallback when Main CoBrowser tab strip is CLOSED!
    await mainWin.webContents.executeJavaScript("window.__harness.setTabStripOpen(false); true;");
    await wait(80);
    const aux1Content = auxBw1.getContentBounds();
    const dReclaimClosed = await auxBw1.webContents.executeJavaScript(
      `window.flopsAuxWindow.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A", sourceTabStripRect: { x: 10, y: 8, width: 320, height: 34 }, screenPoint: { x: ${aux1Content.x + 80}, y: ${aux1Content.y + 20} } })`,
    );
    assert.equal(dReclaimClosed.ok, true);
    const mvTopChrome = await auxBw1.webContents.executeJavaScript(
      `window.flopsAuxWindow.ptrDragMove({ dragId: ${JSON.stringify(dReclaimClosed.dragId)}, screenPoint: { x: ${mainContent.x + 260}, y: ${mainContent.y + 22} } })`,
    );
    assert.equal(mvTopChrome.phase, "target-tab-strip");
    assert.equal(mvTopChrome.targetWindowId, "main");
    // Reclaiming the last tab in aux-1 destroys auxBw1 immediately, so executeJavaScript on auxBw1
    // may reject with "Render frame was disposed" as expected once reclaim completes.
    await auxBw1.webContents.executeJavaScript(
      `window.flopsAuxWindow.ptrDragEnd({ dragId: ${JSON.stringify(dReclaimClosed.dragId)}, screenPoint: { x: ${mainContent.x + 260}, y: ${mainContent.y + 22} } })`,
    ).catch(() => null);
    await until(() => auxWorkspace.getGlobalSnapshot().auxWindows.length === 0, 6000, "aux-1 emptied and closed after reclaim");
    await until(() => mainWin.contentView.children.includes(liveWin1.view), 10000, "wid1 reclaimed to main when CoBrowser strip was closed");
    assert.equal(await liveWin1.view.webContents.executeJavaScript("window.__heap.token"), heapBefore1);

    // SCENARIO 8: Atomic rollback on BrowserWindow creation failure + revoked account scope protection
    failNextAuxCreate = true;
    const failedRes = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: wid1, ownerConversationId: convA });
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.reason, "create_aux_window_failed");
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0, "atomic rollback left zero orphaned aux windows");

    liveWin1._iconScopeRevoked = true;
    assert.equal(browserView.isWindowAuxEligible(wid1).ok, false, "revoked-account page blocked from aux transfer");
    assert.equal(await browserView.captureAuxPreviewSnapshot(wid1, 100), null, "revoked-account page blocked from preview snapshot");
    liveWin1._iconScopeRevoked = false;

    // SCENARIO 9: Real mainWin zoomFactor = 1.25 coordinate conversion
    mainWin.webContents.setZoomFactor(1.25);
    await wait(60);
    await mainWin.webContents.executeJavaScript("window.__harness.setTabStripOpen(true); true;");
    await wait(60);
    const dZoom = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A", screenPoint: { x: ${mainContent.x + 100}, y: ${mainContent.y + 20} } })`,
    );
    // At 1.25x zoom, chat area starts around CSS x=520 -> DIP offset ~650 -> screen x = mainContent.x + 760 is well inside chat area!
    const mvZoom = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragMove({ dragId: ${JSON.stringify(dZoom.dragId)}, screenPoint: { x: ${mainContent.x + 820}, y: ${mainContent.y + 200} } })`,
    );
    assert.equal(mvZoom.phase, "chat-ref", "zoomFactor=1.25 chat-area hit-testing works accurately");
    await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.ptrDragCancel(${JSON.stringify(dZoom.dragId)}, "test")`);
    mainWin.webContents.setZoomFactor(1);

    // SCENARIO 10: Static fallback aux shell (`useStaticAuxShell: true`) actually performs
    // REAL pointer drag (pointerdown -> pointermove -> pointerup) with zero #drop-overlay!
    auxWorkspace.configure({ useStaticAuxShell: true });
    const detStatic = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: wid2, ownerConversationId: convA, activateWindow: false });
    assert.equal(detStatic.ok, true);
    const staticBw = auxWorkspace.getHostBrowserWindow(detStatic.auxWindowId);
    await until(
      () => staticBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-inner-tab[draggable="false"]'))`).catch(() => false),
      8000,
      "static fallback aux shell rendered pointer-draggable tab",
    );
    // Verify aux window CANNOT hijack mainChatSurface via updateDropSurfaces({ chatArea })!
    await staticBw.webContents.executeJavaScript(
      `window.flopsAuxWindow.updateDropSurfaces({ chatArea: { conversationId: "evil-hijack", canAcceptRef: true, rect: { x: 0, y: 0, width: 1200, height: 800 } } })`,
    );
    const staticContent = staticBw.getContentBounds();
    // Execute a REAL DOM pointer drag on the static fallback shell tab!
    await staticBw.webContents.executeJavaScript(`
      (() => {
        const tab = document.querySelector('.aux-inner-tab[draggable="false"]');
        const r = tab.getBoundingClientRect();
        const cx = Math.round(r.left + 20);
        const cy = Math.round(r.top + 14);
        tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerId: 11, clientX: cx, clientY: cy, screenX: ${staticContent.x} + cx, screenY: ${staticContent.y} + cy }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 11, clientX: 200, clientY: 260, screenX: ${staticContent.x} + 200, screenY: ${staticContent.y} + 260 }));
      })();
    `);
    await until(() => previewCtrl.isVisible(), 5000, "static fallback aux shell pointer drag opens real preview window");
    // Move static aux drag over main chat while syntheticExternalOcclusion = true -> MUST stay detached-preview (no silent write)!
    syntheticExternalOcclusion = true;
    await staticBw.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerId: 11, clientX: 200, clientY: 260, screenX: ${mainContent.x} + 760, screenY: ${mainContent.y} + 120 }));
    `);
    await wait(80);
    assert.equal(previewCtrl.isVisible(), true, "external app occlusion keeps preview visible over occluded main chat");
    syntheticExternalOcclusion = false;
    // Release outside -> repositions single-tab static aux cleanly without error!
    await staticBw.webContents.executeJavaScript(`
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, buttons: 0, pointerId: 11, clientX: 220, clientY: 280, screenX: ${staticContent.x} + 220, screenY: ${staticContent.y} + 280 }));
    `);
    await until(() => !previewCtrl.isVisible(), 4000, "static fallback aux shell pointerup closes preview cleanly");

    // SCENARIO 11: Dynamic aria-modal="true" in real Chromium DOM clears/restores mainChatSurface via MutationObserver!
    const refsBeforeModal = (await mainWin.webContents.executeJavaScript("window.__harness.getInsertedRefs()")).length;
    await mainWin.webContents.executeJavaScript(`
      (() => {
        const m = document.createElement('div');
        m.id = 'test-live-aria-modal';
        m.setAttribute('aria-modal', 'true');
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:9999;';
        m.textContent = 'Modal Dialog';
        document.body.appendChild(m);
        return true;
      })();
    `);
    await wait(120);
    const dModal = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A", screenPoint: { x: ${mainContent.x + 100}, y: ${mainContent.y + 20} } })`,
    );
    const mvModal = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragMove({ dragId: ${JSON.stringify(dModal.dragId)}, screenPoint: { x: ${mainContent.x + 760}, y: ${mainContent.y + 120} } })`,
    );
    assert.equal(mvModal.phase, "detached-preview", "dynamic aria-modal='true' clears mainChatSurface so drag does not enter chat-ref or get swallowed");
    await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.ptrDragCancel(${JSON.stringify(dModal.dragId)}, "test")`);
    // Remove modal -> chat drop surface automatically restores!
    await mainWin.webContents.executeJavaScript(`document.getElementById('test-live-aria-modal')?.remove(); true;`);
    await wait(120);
    const dAfterModal = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A", screenPoint: { x: ${mainContent.x + 100}, y: ${mainContent.y + 20} } })`,
    );
    const mvAfterModal = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragMove({ dragId: ${JSON.stringify(dAfterModal.dragId)}, screenPoint: { x: ${mainContent.x + 760}, y: ${mainContent.y + 120} } })`,
    );
    assert.equal(mvAfterModal.phase, "chat-ref", "removing aria-modal='true' restores mainChatSurface automatically");
    assert.equal(mvAfterModal.targetConversationId, "conv-B", "mainChatSurface was NOT hijacked by aux updateDropSurfaces");
    await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.ptrDragCancel(${JSON.stringify(dAfterModal.dragId)}, "test")`);
    assert.equal((await mainWin.webContents.executeJavaScript("window.__harness.getInsertedRefs()")).length, refsBeforeModal);

    // SCENARIO 12: Real production OS occlusion wiring & real macOS window_hit_test.node Z-order verification
    // against REAL overlapping Electron BrowserWindows (zero mocks, zero Computer Use / getStatus)!
    const { createAuxWindowOcclusionChecker, extractNativeWindowId } = require(path.join(ROOT, "main", "auxWindowOcclusion"));
    const mainNativeId = extractNativeWindowId(mainWin, process.platform);
    assert.ok(mainNativeId > 0, `real Electron BrowserWindow exposes positive OS window id (${mainNativeId})`);
    const prodWiringMgr = createAuxWorkspaceManager();
    prodWiringMgr.configure({
      app,
      BrowserWindow: NonIntrusiveAuxWindow,
      screen,
      getMainWindow: () => mainWin,
      appRoot: ROOT,
    });
    assert.equal(prodWiringMgr.hasProductionOcclusionChecker(), true, "production configure() wires dedicated zero-hook OS occlusion checker");
    if (process.platform === "darwin") {
      // Create two small unfocusable overlapping test windows to verify real CoreGraphics Z-order,
      // excludeWindowIds, own high-layer overlay skip, AND third-party layer=1000 (screen-saver) occlusion!
      const zWinBottom = new NonIntrusiveAuxWindow({ x: 80, y: 80, width: 220, height: 180, show: false, frame: false });
      const zWinTop = new NonIntrusiveAuxWindow({ x: 80, y: 80, width: 220, height: 180, show: false, frame: false });
      const zOwnHighOverlay = new NonIntrusiveAuxWindow({ x: 80, y: 80, width: 220, height: 180, show: false, frame: false });
      zOwnHighOverlay.setAlwaysOnTop(true, "screen-saver"); // layer 1000, SAME PID (like own preview/HUD/border!)
      zOwnHighOverlay.setIgnoreMouseEvents(true);
      zWinBottom.showInactive();
      zWinTop.showInactive();
      zOwnHighOverlay.showInactive();
      await wait(120);
      const probePt = { x: 160, y: 150 };
      const macOcc = createAuxWindowOcclusionChecker({ appRoot: ROOT, platform: "darwin", screen });
      // Warm once, then verify hot latency < 10ms!
      const rTop = macOcc.evaluateOcclusion(probePt, zWinTop, "aux-top");
      const t0 = performance.now();
      const rBottom = macOcc.evaluateOcclusion(probePt, zWinBottom, "aux-bottom");
      const dt = performance.now() - t0;
      assert.equal(rTop.authoritative, true, `real macOS window_hit_test.node is authoritative (${rTop.reason})`);
      assert.equal(rBottom.authoritative, true);
      assert.equal(rBottom.occluded, true, "bottom window occluded by overlapping top window");
      assert.ok(dt < 10, `real macOS window_hit_test.node hot latency (${dt.toFixed(2)}ms) < 10ms`);
      // Own high-layer (layer=1000) overlay MUST be skipped so zWinTop underneath is NOT falsely occluded!
      // And excluding zWinTop (simulating click-through preview exclusion) sees straight through to zWinBottom!
      if (rTop.occluded === false) {
        const macOccExcl = createAuxWindowOcclusionChecker({
          appRoot: ROOT,
          platform: "darwin",
          screen,
          getPreviewWindow: () => zWinTop,
        });
        const rSeeThrough = macOccExcl.evaluateOcclusion(probePt, zWinBottom, "aux-bottom");
        assert.equal(rSeeThrough.occluded, false, "excluding preview CGWindowNumber + skipping own layer=1000 overlay sees through to target underneath");
        macOccExcl.destroy();
      }

      // Now verify a REAL separate-PID third-party layer=1000 (screen-saver) overlay IS detected as occluded!
      const { spawn } = require("node:child_process");
      const childScript = path.join(profile, "third-party-layer1000-probe.cjs");
      const childProfile = `${profile}-ext1000`;
      fs.writeFileSync(
        childScript,
        `
const { app, BrowserWindow } = require("electron");
if (app.dock) { try { app.dock.hide(); } catch {} }
app.whenReady().then(() => {
  const w = new BrowserWindow({ x: 80, y: 80, width: 220, height: 180, frame: false, focusable: false, show: false });
  w.setAlwaysOnTop(true, "screen-saver");
  w.showInactive();
  setTimeout(() => {
    process.stdout.write("READY:" + process.pid + "\\n");
  }, 80);
});
setTimeout(() => app.exit(0), 10000).unref();
`,
        "utf8",
      );
      const extChild = spawn(process.execPath, [childScript, `--user-data-dir=${childProfile}`], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        const extPid = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout waiting for external layer=1000 probe child")), 6000);
          let buf = "";
          extChild.stdout.on("data", (d) => {
            buf += String(d);
            const m = buf.match(/READY:(\d+)/);
            if (m) {
              clearTimeout(timer);
              resolve(Number(m[1]));
            }
          });
          extChild.on("exit", () => { clearTimeout(timer); reject(new Error("external probe child exited early")); });
        });
        const rawAddon = require(path.join(ROOT, "native", "window-hit-test", "bin", process.arch, "window_hit_test.node"));
        const rawHit = rawAddon.hitTestPoint(probePt.x, probePt.y, []);
        assert.equal(rawHit.ok, true);
        assert.equal(rawHit.valid, true);
        assert.equal(rawHit.pid, extPid, `real macOS hitTestPoint catches separate-PID layer=1000 overlay (got pid=${rawHit.pid}, layer=${rawHit.layer})`);
        assert.ok(rawHit.layer >= 1000, `separate-PID screen-saver overlay reported at layer >= 1000 (got ${rawHit.layer})`);
        const rOcclByExtHigh = macOcc.evaluateOcclusion(probePt, zWinTop, "aux-top");
        assert.deepEqual(rOcclByExtHigh, {
          occluded: true,
          authoritative: true,
          reason: "macos_external_app_on_top",
        }, "separate-PID layer=1000 overlay authoritatively occludes target Flops window");
      } finally {
        try { extChild.kill(); } catch {}
      }

      macOcc.destroy();
      zOwnHighOverlay.destroy();
      zWinTop.destroy();
      zWinBottom.destroy();
    }
    prodWiringMgr.destroyAll();

    // Reset for account change via real IPC reclaims static aux window AND destroys preview window cleanly!
    // SCENARIO 13: Real Electron preview hide/clear DOM wipe + cross-account destroy & clean first-frame re-show!
    const dAcctA = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid1)}, ownerConversationId: "conv-A", screenPoint: { x: ${mainContent.x + 100}, y: ${mainContent.y + 20} } })`,
    );
    await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragMove({ dragId: ${JSON.stringify(dAcctA.dragId)}, screenPoint: { x: ${mainContent.x + 200}, y: ${mainContent.y + 260} } })`,
    );
    await until(() => previewCtrl.isPresented(), 4000, "Account A preview presented before clear/account-switch test");
    const acctAPreviewWin = previewCtrl.getWindow();
    assert.ok(acctAPreviewWin && !acctAPreviewWin.isDestroyed());
    // Cancel (normal hide+clear without destroy) -> verify ALL 5 text nodes & mode & data-cleared="true" are wiped!
    await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.ptrDragCancel(${JSON.stringify(dAcctA.dragId)}, "test-clear")`);
    const clearedRealDom = await until(
      () =>
        acctAPreviewWin.webContents
          .executeJavaScript(`({
            cleared: document.documentElement.dataset.cleared,
            mode: document.documentElement.dataset.mode,
            title: document.getElementById('pv-title')?.textContent || "",
            chipTitle: document.getElementById('pv-chip-title')?.textContent || "",
            addr: document.getElementById('pv-addr')?.textContent || "",
            skelTitle: document.getElementById('pv-skel-title')?.textContent || "",
            skelUrl: document.getElementById('pv-skel-url')?.textContent || "",
            snap: document.getElementById('pv-snapshot')?.getAttribute('src') || "",
          })`)
          .then((st) => (st.cleared === "true" ? st : null))
          .catch(() => null),
      4000,
      "real preview DOM wiped completely on cancel/clear",
    );
    assert.equal(clearedRealDom.mode, "window");
    assert.equal(clearedRealDom.title, "");
    assert.equal(clearedRealDom.chipTitle, "");
    assert.equal(clearedRealDom.addr, "");
    assert.equal(clearedRealDom.skelTitle, "");
    assert.equal(clearedRealDom.skelUrl, "");
    assert.equal(clearedRealDom.snap, "");

    const resetRes = await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.resetForAccountChange("logout")`);
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.reclaimedCount, 1);
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0);
    assert.equal(acctAPreviewWin.isDestroyed(), true, "account logout destroys preview BrowserWindow completely");
    assert.equal(previewCtrl.getWindow(), null);

    // Account B re-show creates a brand-new preview BrowserWindow and presents clean Account B DOM!
    const dAcctB = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragStart({ kind: "cobrowser", itemId: ${JSON.stringify(wid2)}, ownerConversationId: "conv-A", screenPoint: { x: ${mainContent.x + 100}, y: ${mainContent.y + 20} } })`,
    );
    await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.ptrDragMove({ dragId: ${JSON.stringify(dAcctB.dragId)}, screenPoint: { x: ${mainContent.x + 200}, y: ${mainContent.y + 260} } })`,
    );
    await until(() => previewCtrl.isPresented(), 5000, "fresh post-account-switch preview presented cleanly");
    const acctBPreviewWin = previewCtrl.getWindow();
    assert.ok(acctBPreviewWin && !acctBPreviewWin.isDestroyed() && acctBPreviewWin !== acctAPreviewWin);
    const acctBDom = await acctBPreviewWin.webContents.executeJavaScript(`({
      cleared: document.documentElement.dataset.cleared,
      title: document.getElementById('pv-title')?.textContent || "",
      addr: document.getElementById('pv-addr')?.textContent || "",
    })`);
    assert.equal(acctBDom.cleared, "false");
    assert.equal(acctBDom.title, "Synthetic-beta");
    assert.ok(acctBDom.addr.includes("tag=beta"), `expected beta URL, got ${acctBDom.addr}`);
    await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.ptrDragCancel(${JSON.stringify(dAcctB.dragId)}, "done")`);

    console.log("PASS: cobrowser-chrome-tab-drag isolated real Electron E2E (13/13 MainHarness+RealAux scenarios)");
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
