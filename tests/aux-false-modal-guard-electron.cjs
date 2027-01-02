/**
 * REAL Electron 45 + REAL React + REAL ReactDOM.createPortal + REAL Chromium Mouse/Focus E2E test
 * for FlowDoc / FlowTask false-modal guard, explicit portal ownership, pre-blur protection, and
 * blocked-then-immediate-retry lifecycle.
 *
 * Isolation guarantees:
 *  - Compiles the real React harness into an isolated os.tmpdir() bundle via webpack (NEVER writes dist/)
 *  - Serves over isolated http://127.0.0.1:0 (ephemeral port; NEVER uses port 4000)
 *  - Requires isolated --user-data-dir inside os.tmpdir() (NEVER touches active user data/docs)
 *  - Uses real BrowserWindow + real Chromium sendInputEvent (mouseDown/mouseMove/mouseUp)
 *
 * Run with:
 *   TMPDIR_TEST=$(mktemp -d "${TMPDIR:-/tmp}/flops-modal-e2e-XXXXXX")
 *   ./node_modules/.bin/electron tests/aux-false-modal-guard-electron.cjs --user-data-dir="$TMPDIR_TEST"
 */
"use strict";

const { app, BrowserWindow, ipcMain, screen } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const webpack = require("webpack");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");

const ROOT = path.resolve(__dirname, "..");

function requireIsolatedUserDataDir() {
  const arg = process.argv.find((a) => a.startsWith("--user-data-dir="));
  if (!arg) throw new Error("isolated --user-data-dir inside os.tmpdir() is required");
  const dir = path.resolve(arg.slice("--user-data-dir=".length));
  const tmpBase = fs.realpathSync(os.tmpdir());
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync(dir);
  if (!realDir.startsWith(tmpBase + path.sep)) {
    throw new Error(`--user-data-dir must be inside os.tmpdir() (${tmpBase}), got: ${realDir}`);
  }
  return realDir;
}

const userDataDir = requireIsolatedUserDataDir();
app.setPath("userData", userDataDir);

const buildMode = process.argv.includes("--mode=production") ? "production" : "development";

function buildHarnessBundle(outDir, mode = buildMode) {
  const paperPdfViewerLibWebpack = path.join(ROOT, "src/flowdoc-editor-core/paperPdfViewerLib.webpack.js");
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode,
      devtool: false,
      context: ROOT,
      entry: path.join(ROOT, "tests/fixtures/aux-false-modal-guard-harness.jsx"),
      output: {
        path: outDir,
        filename: "harness.js",
        publicPath: "/",
      },
      resolve: {
        modules: [path.join(ROOT, "node_modules"), "node_modules"],
        extensions: [".js", ".jsx", ".json"],
        alias: {
          "@flops/overlay-events": path.join(ROOT, "src/flowtask-core/ui/overlay/overlayEvents.js"),
          "@": path.join(ROOT, "src"),
        },
      },
      module: {
        rules: [
          { test: /pdf\.worker\.min\.mjs$/, type: "asset/resource" },
          {
            test: /\.(js|jsx)$/,
            exclude: /node_modules/,
            use: {
              loader: "babel-loader",
              options: {
                presets: [
                  "@babel/preset-env",
                  ["@babel/preset-react", { runtime: "automatic" }],
                ],
              },
            },
          },
          {
            test: /\.css$/,
            oneOf: [
              { resourceQuery: /raw/, type: "asset/source" },
              { use: ["style-loader", "css-loader"] },
            ],
          },
          {
            test: /\.(png|jpe?g|gif|webp|svg|woff2?|ttf|eot)$/i,
            type: "asset/inline",
          },
        ],
      },
      plugins: [
        new webpack.NormalModuleReplacementPlugin(/^\.\/paperPdfViewerLib\.js$/, (resolveData) => {
          const ctx = String(resolveData.context || "").replace(/\\/g, "/");
          if (!ctx.includes("flowdoc-editor-core")) return;
          resolveData.request = paperPdfViewerLibWebpack;
        }),
      ],
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors?.()) {
        return reject(new Error(stats.toString({ colors: false, errors: true })));
      }
      resolve(path.join(outDir, "harness.js"));
    });
  });
}

function startStaticServer(bundlePath) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Modal Guard E2E</title></head><body><div id="root"></div><script src="/harness.js"></script></body></html>`;
  const jsBuf = fs.readFileSync(bundlePath);
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || "").split("?")[0];
      if (url === "/harness.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(jsBuf);
        return;
      }
      if (url === "/api/base/bases/base-1/dashboards/dash-1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "dash-1", name: "统计仪表盘", config: { layout: [], components: [] } }));
        return;
      }
      if (url === "/api/base/bases/base-1/apps/app-1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ app: { id: "app-1", name: "自定义小应用", config: { icon: "", settings: { disableBackSwipe: false }, source: "<div>App</div>" } } }));
        return;
      }
      if (url.startsWith("/api/base/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, results: {} }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(30);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

async function realChromiumDragTabOutside(mainWin, selector) {
  const pt = await mainWin.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  assert.ok(pt, `target tab ${selector} must exist and be visible`);
  const bounds = mainWin.getContentBounds();
  const outX = bounds.width + 260;
  const outY = 260;

  mainWin.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await sleep(40);
  mainWin.webContents.sendInputEvent({ type: "mouseMove", x: pt.x + 28, y: pt.y + 18, button: "left", modifiers: ["leftButtonDown"] });
  await sleep(60);
  mainWin.webContents.sendInputEvent({ type: "mouseMove", x: outX, y: outY, button: "left", modifiers: ["leftButtonDown"] });
  await sleep(80);
  mainWin.webContents.sendInputEvent({ type: "mouseUp", x: outX, y: outY, button: "left", clickCount: 1 });
  await sleep(160);
}

async function run() {
  const outDir = path.join(userDataDir, "bundle");
  fs.mkdirSync(outDir, { recursive: true });
  const preloadPath = path.join(userDataDir, "e2e-preload.js");
  fs.writeFileSync(
    preloadPath,
    `const { contextBridge, ipcRenderer } = require("electron");
     contextBridge.exposeInMainWorld("auxTestApi", {
       ptrDragStart: (p) => ipcRenderer.invoke("aux:ptr-drag-start", p),
       ptrDragMove: (p) => ipcRenderer.invoke("aux:ptr-drag-move", p),
       ptrDragEnd: (p) => ipcRenderer.invoke("aux:ptr-drag-end", p),
       ptrDragCancel: (dragId, reason) => ipcRenderer.invoke("aux:ptr-drag-cancel", { dragId, reason }),
     });`,
    "utf8",
  );

  console.log(`[E2E:${buildMode}] Bundling real React + real Portal harness via webpack into temp dir...`);
  const bundlePath = await buildHarnessBundle(outDir, buildMode);
  const { server, origin } = await startStaticServer(bundlePath);

  let mainWin = null;
  const mgr = createAuxWorkspaceManager();

  try {
    mainWin = new BrowserWindow({
      x: 40,
      y: 40,
      width: 960,
      height: 760,
      show: false,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    const ipcHandlers = new Map();
    const origHandle = ipcMain.handle.bind(ipcMain);
    mgr.configure({
      platform: process.platform,
      appRoot: ROOT,
      BrowserWindow,
      getMainWindow: () => mainWin,
      screen,
      usePayloadScreenPoint: true,
      useStaticAuxShell: true,
      isPointOccludedByExternalApp: () => false,
      dragPreview: {
        warm() {},
        show() { return true; },
        move() { return true; },
        hide() { return true; },
        destroy() {},
        isVisible: () => false,
        getCurrentDragId: () => "",
        getCurrentMode: () => "none",
      },
    });
    mgr.registerIpcHandlers({
      handle: (ch, fn) => {
        ipcHandlers.set(ch, fn);
        origHandle(ch, fn);
      },
      on: (ch, fn) => ipcMain.on(ch, fn),
    });

    const getPlacements = () => {
      const ev = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
      return ipcHandlers.get("aux:get-state")(ev)?.state?.placements || {};
    };
    const clearAllAux = () => {
      for (const bw of BrowserWindow.getAllWindows()) {
        if (bw !== mainWin && !bw.isDestroyed()) bw.destroy();
      }
      mgr.resetForLogout?.();
    };

    mainWin.webContents.on("console-message", (_ev, level, message) => {
      if (level >= 3) console.error(`[E2E:${buildMode}:console]`, message);
    });
    await mainWin.loadURL(origin);
    mainWin.webContents.focus();
    await waitUntil(() => mainWin.webContents.executeJavaScript("Boolean(window.__E2E_HARNESS__)"), 8000);
    console.log("[E2E] Real React harness mounted inside Electron BrowserWindow.");

    // -------------------------------------------------------------------------
    // 1. REAL Multi-Conversation Portal Ownership Isolation (FlowDoc)
    //    conv-A (inactive inert layer) opens REAL VisualEditPanel (real createPortal to body!)
    //    conv-B (active) has REAL CowriterFlowDocTreeSidebar mounted (closed AND open)
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setActiveConv("conv-B");
      window.__E2E_HARNESS__.setConvAVisualOpen(true);
      window.__E2E_HARNESS__.setDocSidebarOpen(false);
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.body.querySelector('.flowdoc-visual-panel'))`));
    // Confirm real portal actually lives under document.body (outside conv-A & conv-B!)
    const visualInBody = await mainWin.webContents.executeJavaScript(`(() => {
      const vp = document.body.querySelector('.flowdoc-visual-panel');
      const bd = document.body.querySelector('.flowdoc-visual-panel-backdrop');
      // Let Chromium hit-test reach conv-B's tab while conv-A's portaled VisualEditPanel remains mounted & visible!
      if (bd) bd.style.pointerEvents = 'none';
      return vp?.closest('#conv-A-layer') === null;
    })()`);
    assert.equal(visualInBody, true, "VisualEditPanel must be a REAL ReactDOM.createPortal under document.body");

    await realChromiumDragTabOutside(mainWin, "#tab-doc-B");
    let notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, `conv-B idle FlowDoc must NOT be blocked by conv-A VisualEditPanel or closed tree sidebar; got: ${JSON.stringify(notices)}`);
    assert.ok(getPlacements()["cowriter:conv-B::doc-B"], "conv-B FlowDoc must detach into real aux BrowserWindow");
    clearAllAux();

    // Also verify with CowriterFlowDocTreeSidebar OPEN!
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setDocSidebarOpen(true);
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await sleep(60);
    await realChromiumDragTabOutside(mainWin, "#tab-doc-B");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, "conv-B FlowDoc with OPEN directory drawer must NOT be blocked");
    assert.ok(getPlacements()["cowriter:conv-B::doc-B"], "conv-B FlowDoc must detach even when directory drawer is open");
    clearAllAux();

    // Switch to conv-A (which OWNS the portaled VisualEditPanel!) -> MUST BLOCK via React Fiber ownership!
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setDocSidebarOpen(false);
      window.__E2E_HARNESS__.setActiveConv("conv-A");
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await sleep(60);
    const convABlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-A", "doc-A", { isActiveDoc: true })`);
    assert.equal(convABlocked.ok, false, "conv-A MUST be blocked by its own portaled VisualEditPanel");
    assert.match(convABlocked.userMessage, /可视化代码编辑面板/);

    // Close VisualEditPanel -> immediate drag of conv-A MUST SUCCEED (zero stale state!)
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setConvAVisualOpen(false);
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.body.querySelector('.flowdoc-visual-panel')`));
    await realChromiumDragTabOutside(mainWin, "#tab-doc-A");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, "conv-A immediate retry after closing VisualEditPanel must succeed");
    assert.ok(getPlacements()["cowriter:conv-A::doc-A"], "conv-A FlowDoc must detach cleanly after closing VisualEditPanel");
    clearAllAux();
    console.log("[E2E] 1. REAL multi-conversation VisualEditPanel Portal isolation + tree drawer + retry PASSED.");

    // -------------------------------------------------------------------------
    // 2. REAL EquationPopover Chromium mousedown commit vs direct close/detach guard
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setActiveConv("conv-B");
      window.__E2E_HARNESS__.setConvBEquationOpen(true);
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.body.querySelector('.flowdoc-equation-popover textarea'))`));

    // Type new LaTeX inside real EquationPopover textarea (uncommitted)
    await mainWin.webContents.executeJavaScript(`(() => {
      const ta = document.body.querySelector('.flowdoc-equation-popover textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'a^2 + b^2 = c^2');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(40);

    // Direct close/detach check while popover IS open -> MUST BLOCK naming 公式
    const eqDirect = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(eqDirect.ok, false, "open EquationPopover must block direct detach/close");
    assert.match(eqDirect.userMessage, /正在编辑公式/);

    // REAL Chromium mouseDown -> mouseMove -> mouseUp on #tab-doc-B:
    // EquationPopover's real window capture mousedown commits tex synchronously & unmounts popover,
    // so dragging the tab succeeds cleanly WITH the committed LaTeX (no phantom block)!
    await realChromiumDragTabOutside(mainWin, "#tab-doc-B");
    const eqAfterDrag = await mainWin.webContents.executeJavaScript(`({
      popoverOpen: Boolean(document.body.querySelector('.flowdoc-equation-popover')),
      tex: window.__E2E_HARNESS__.getCommittedEquationTex(),
      notices: window.__E2E_HARNESS__.getNotices(),
    })`);
    assert.equal(eqAfterDrag.popoverOpen, false, "real Chromium mousedown must commit & close EquationPopover");
    assert.equal(eqAfterDrag.tex, "a^2 + b^2 = c^2", "real EquationPopover must commit edited LaTeX before tear-off");
    assert.equal(eqAfterDrag.notices.length, 0, "no phantom block after synchronous EquationPopover commit");
    assert.ok(getPlacements()["cowriter:conv-B::doc-B"], "FlowDoc detaches cleanly after EquationPopover commits");
    clearAllAux();
    console.log("[E2E] 2. REAL EquationPopover Chromium mousedown commit timing PASSED.");

    // -------------------------------------------------------------------------
    // 3. REAL EditableTitle idle-focus vs dirty pre-blur + Rich .toolbar + Real .flowbase-view +
    //    Orphan fail-closed + TreeDeleteDialog exact docIds + FeishuSyncModal + ImageCropOverlay + IME
    // -------------------------------------------------------------------------
    // 3a. Rich-text floating .toolbar (position:fixed + <select>) MUST NOT over-block!
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBRichToolbarOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .toolbar'))`));
    const toolbarCheck = await mainWin.webContents.executeJavaScript(`({
      preBlur: window.__E2E_HARNESS__.inspectDocPreBlur("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true }),
      handoff: window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true }),
    })`);
    assert.equal(toolbarCheck.preBlur.blocked, false, "rich-text floating .toolbar MUST NOT trigger preBlur block");
    assert.equal(toolbarCheck.handoff.ok, true, "rich-text floating .toolbar MUST NOT trigger FlowBase false block");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBRichToolbarOpen(false)`);

    // 3b. Real .flowbase-view with docKind="" (empty metadata): catches cell edit, does NOT over-block filter <select>!
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBFlowbaseOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .flowbase-view'))`));
    const fbCheck = await mainWin.webContents.executeJavaScript(`(() => {
      const cellBlocked = window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "", isActiveDoc: true });
      document.getElementById('fb-cell-edit')?.remove();
      const sel = document.getElementById('fb-filter-select');
      sel?.focus();
      const filterSelect = window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "flowbase", isActiveDoc: true });
      sel?.blur();
      return { cellBlocked, filterSelect };
    })()`);
    assert.equal(fbCheck.cellBlocked.ok, false, "real .flowbase-view cell edit must be caught even with docKind=''");
    assert.equal(fbCheck.filterSelect.ok, true, "FlowBase filter <select> focus must NOT over-block");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBFlowbaseOpen(false)`);

    // 3c. Unattributed separate-root orphan VisualEditPanel MUST fail-closed conservatively!
    const orphanCheck = await mainWin.webContents.executeJavaScript(`(async () => {
      const cleanup = window.__E2E_HARNESS__.mountOrphanVisualPortal();
      await new Promise((r) => setTimeout(r, 60));
      const res = window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true });
      cleanup();
      return res;
    })()`);
    assert.equal(orphanCheck.ok, false, "unattributed orphan VisualEditPanel must fail-closed (never silently lose edits)");
    assert.equal(orphanCheck.uncertainOwner, true);
    assert.match(orphanCheck.userMessage, /暂无法确认归属/);

    // 3d. EditableTitle idle focus (not dirty) MUST NOT over-block; dirty drag MUST block!
    const idleTitleFocus = await mainWin.webContents.executeJavaScript(`(() => {
      const h1 = document.querySelector('#conv-B-layer .doc-title-display');
      h1.focus();
      const pb = window.__E2E_HARNESS__.inspectDocPreBlur("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true });
      const hd = window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true });
      h1.blur();
      return { pb, hd };
    })()`);
    assert.equal(idleTitleFocus.pb.blocked, false, "idle EditableTitle focus without edits must NOT over-block");
    assert.equal(idleTitleFocus.hd.ok, true, "idle EditableTitle focus without edits must allow handoff");

    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setTitleSaveDelayMs(250);
      window.__E2E_HARNESS__.clearNotices();
      const h1 = document.querySelector('#conv-B-layer .doc-title-display');
      h1.focus();
      h1.textContent = '正在改的未保存标题';
      h1.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(40);
    // REAL Chromium mouseDown on tab blurs EditableTitle -> pre-blur pointerdown snapshot MUST BLOCK!
    await realChromiumDragTabOutside(mainWin, "#tab-doc-B");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 1, "dirty EditableTitle drag MUST be blocked via pointerdown pre-blur snapshot");
    assert.match(notices[0], /文档标题/);
    assert.equal(Boolean(getPlacements()["cowriter:conv-B::doc-B"]), false);

    // Commit the title (blur triggers async onSave) -> wait for async save to settle -> immediate retry drag MUST SUCCEED!
    await mainWin.webContents.executeJavaScript(`document.querySelector('#conv-B-layer .doc-title-display')?.blur()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      !document.querySelector('#conv-B-layer [data-editable-title-saving="true"], #conv-B-layer [data-editable-title-dirty="true"]')
    `));
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.clearNotices()`);
    await realChromiumDragTabOutside(mainWin, "#tab-doc-B");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, "after EditableTitle save settles, retry drag must succeed");
    assert.ok(getPlacements()["cowriter:conv-B::doc-B"]);
    clearAllAux();

    // 3e. Real TreeDeleteDialog exact docIds matching (deleting doc-99 in conv-B MUST NOT block doc-B!)
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBTreeDeleteDocId("doc-99")`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.body.querySelector('[data-aux-tree-delete-dialog="true"]'))`));
    const treeDelUnrelated = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(treeDelUnrelated.ok, true, "TreeDeleteDialog deleting unrelated doc-99 must NOT block doc-B");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBTreeDeleteDocId("doc-B")`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`document.body.querySelector('[data-aux-tree-delete-dialog="true"]')?.getAttribute('data-aux-owner-doc-ids') === 'doc-B'`));
    const treeDelSelf = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(treeDelSelf.ok, false, "TreeDeleteDialog deleting doc-B MUST block doc-B");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBTreeDeleteDocId("")`);

    // Real TreeDeleteDialog & FeishuSyncModal owned by conv-A MUST NOT block conv-B, MUST block conv-A!
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setConvATreeDeleteOpen(true);
      window.__E2E_HARNESS__.setConvAFeishuOpen(true);
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      Boolean(document.body.querySelector('[data-aux-tree-delete-dialog="true"]')) && Boolean(document.body.querySelector('.feishu-sync-modal'))
    `));
    const convBWithConvAModals = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(convBWithConvAModals.ok, true, "conv-A TreeDeleteDialog/FeishuSyncModal must NOT block conv-B");
    const convAWithOwnModals = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-A", "doc-A", { isActiveDoc: true })`);
    assert.equal(convAWithOwnModals.ok, false, "conv-A must be blocked by its own TreeDeleteDialog/FeishuSyncModal");
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setConvATreeDeleteOpen(false);
      window.__E2E_HARNESS__.setConvAFeishuOpen(false);
    })()`);

    // 3f. Real IME compositionstart + blur (without compositionend) MUST NOT stay permanently stuck!
    const imeCheck = await mainWin.webContents.executeJavaScript(`(() => {
      const ed = document.querySelector('#conv-B-layer [contenteditable="true"]');
      ed.focus();
      ed.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'ni' }));
      const duringComp = window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true });
      ed.blur();
      const afterBlur = window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "rich", isActiveDoc: true });
      return { duringComp, afterBlur };
    })()`);
    assert.equal(imeCheck.duringComp.ok, false, "active IME composition must block");
    assert.equal(imeCheck.afterBlur.ok, true, "IME state must clear on blur without sticking");

    // Real ImageCropOverlay blocks & clears immediately
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBCropOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .image-crop-overlay'))`));
    const cropRes = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(cropRes.ok, false);
    assert.match(cropRes.userMessage, /图片裁剪/);
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBCropOpen(false)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('#conv-B-layer .image-crop-overlay')`));
    console.log(`[E2E:${buildMode}] 3. REAL Rich .toolbar + .flowbase-view + Orphan fail-closed + EditableTitle + TreeDeleteDialog + FeishuSyncModal + IME + ImageCropOverlay PASSED.`);

    // -------------------------------------------------------------------------
    // 4. REAL FlowTask Multi-Conv Portal Isolation + Multi-Project EditProjectModal +
    //    REAL TaskInspectorBottomPanel (sibling detail-slot EditableText + portaled EditCompletedTimeModal!) +
    //    REAL ProjectSelectModal
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setActiveConv("conv-B");
      window.__E2E_HARNESS__.setConvAChoreCalOpen(true);
      window.__E2E_HARNESS__.setConvBEditProj2Open(true);
      window.__E2E_HARNESS__.setTaskSidebarOpen(false);
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      Boolean(document.body.querySelector('.chore-region-calendar-modal')) &&
      Boolean(document.querySelector('#conv-B-layer .edit-project-modal'))
    `));
    await mainWin.webContents.executeJavaScript(`(() => {
      const calBd = document.body.querySelector('.chore-region-calendar-modal-backdrop');
      if (calBd) calBd.style.pointerEvents = 'none';
      const editBd = document.querySelector('#conv-B-layer .modal-overlay');
      if (editBd) editBd.style.pointerEvents = 'none';
    })()`);

    // proj-1 drag MUST SUCCEED despite:
    //  (a) conv-A's real portaled ChoreRegionCalendarModal in document.body
    //  (b) conv-B's CoplannerProjectTreeSidebar role="dialog"
    //  (c) proj-2's open EditProjectModal inside the SAME CoplannerPane!
    await realChromiumDragTabOutside(mainWin, "#tab-proj-1");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, `proj-1 must NOT be blocked by conv-A calendar or proj-2 EditProjectModal; got: ${JSON.stringify(notices)}`);
    assert.ok(getPlacements()["coplanner:conv-B::proj-1"], "proj-1 must detach cleanly into aux BrowserWindow");
    clearAllAux();

    // Inactive proj-2 detach MUST STILL BE BLOCKED by proj-2's open EditProjectModal!
    const inactiveProj2 = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-2", { isActiveProject: false })`);
    assert.equal(inactiveProj2.ok, false, "inactive proj-2 MUST be blocked by its own open EditProjectModal");
    assert.match(inactiveProj2.userMessage, /项目设置/);

    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setConvAChoreCalOpen(false);
      window.__E2E_HARNESS__.setConvBEditProj2Open(false);
      window.__E2E_HARNESS__.setConvBInspectorOpen(true);
      window.__E2E_HARNESS__.clearNotices();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .coplanner-detail-slot .et-display'))`));

    // 4a. Click REAL EditableText inside sibling .coplanner-detail-slot -> enters real textarea.et-edit
    await mainWin.webContents.executeJavaScript(`(() => {
      const disp = document.querySelector('#conv-B-layer .coplanner-detail-slot .et-display');
      disp.click();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .coplanner-detail-slot textarea.et-edit'))`));

    // REAL Chromium drag on #tab-proj-1 -> MUST BLOCK via pointerdown pre-blur snapshot naming 任务详情!
    await realChromiumDragTabOutside(mainWin, "#tab-proj-1");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 1, "active EditableText in sibling detail-slot must block real drag-out");
    assert.match(notices[0], /任务详情/);
    assert.equal(Boolean(getPlacements()["coplanner:conv-B::proj-1"]), false);

    // Since mouseDown already blurred/committed EditableText, immediate retry drag MUST SUCCEED!
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('#conv-B-layer .coplanner-detail-slot textarea.et-edit')`));
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.clearNotices()`);
    await realChromiumDragTabOutside(mainWin, "#tab-proj-1");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, "immediate retry after exiting EditableText must succeed");
    assert.ok(getPlacements()["coplanner:conv-B::proj-1"]);
    clearAllAux();

    // 4b. Open REAL portaled EditCompletedTimeModal from REAL TaskInspectorBottomPanel (ZERO role, ZERO class!)
    //     via real right-click contextmenu on completed_time -> click "编辑"
    const openedMenu = await mainWin.webContents.executeJavaScript(`(() => {
      const spans = Array.from(document.querySelectorAll('#conv-B-layer .coplanner-detail-slot span, #conv-B-layer .coplanner-detail-slot div'));
      const timeEl = spans.find((el) => el.childElementCount === 0 && /2027/.test(el.textContent || ''));
      if (!timeEl) return false;
      timeEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
      return true;
    })()`);
    assert.equal(openedMenu, true, "completed_time display element must exist and open context menu");
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('.context-menu-item'))`));
    await mainWin.webContents.executeJavaScript(`document.querySelector('.context-menu-item').click()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      Array.from(document.body.children).some((c) => c.textContent?.includes('编辑完成时间'))
    `));
    const ctBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true })`);
    assert.equal(ctBlocked.ok, false, "real portaled EditCompletedTimeModal MUST block conv-B proj-1 via explicit DOM owner attributes");
    assert.equal(ctBlocked.blockerKind, "task_completed_time_modal");
    assert.match(ctBlocked.userMessage, /编辑完成时间/);
    // Now HIDE the FlowTask host (background aux tab during Reclaim All / Close Window!) -> MUST STILL BLOCK!
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setAuxTaskHidden(true)`);
    await sleep(50);
    const ctHiddenBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: false })`);
    assert.equal(ctHiddenBlocked.ok, false, "hidden background FlowTask tab MUST STILL catch its own portaled EditCompletedTimeModal!");
    assert.equal(ctHiddenBlocked.blockerKind, "task_completed_time_modal");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setAuxTaskHidden(false)`);
    await sleep(50);
    // Must NOT leak to conv-A!
    const convANotBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-A", "proj-A", { isActiveProject: true })`);
    assert.equal(convANotBlocked.ok, true, "conv-B EditCompletedTimeModal must NOT leak to conv-A");
    // Close EditCompletedTimeModal via real 取消 button -> immediate check MUST pass!
    await mainWin.webContents.executeJavaScript(`(() => {
      const cancelBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === '取消');
      cancelBtn?.click();
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      !Array.from(document.body.children).some((c) => c.textContent?.includes('编辑完成时间'))
    `));
    const ctCleared = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true })`);
    assert.equal(ctCleared.ok, true, "after closing EditCompletedTimeModal, FlowTask must immediately unblock");
    console.log(`[E2E:${buildMode}] 4b. REAL portaled EditCompletedTimeModal active + hidden aux tab + cross-conv isolation PASSED.`);

    // 4c. REAL ProjectSelectModal -> exact blockerKind === "project_select_modal" even under production Terser!
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBProjSelectOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .modal-overlay > .modal-content'))`));
    const psBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true })`);
    assert.equal(psBlocked.ok, false, "real ProjectSelectModal MUST block FlowTask tear-off");
    assert.equal(psBlocked.blockerKind, "project_select_modal", "must preserve exact project_select_modal kind even in production Terser build");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBProjSelectOpen(false)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('#conv-B-layer .modal-overlay > .modal-content')`));
    const psCleared = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true })`);
    assert.equal(psCleared.ok, true, "after closing ProjectSelectModal, FlowTask must immediately unblock");
    console.log(`[E2E:${buildMode}] 4c. REAL ProjectSelectModal (prod Terser-safe) + detail-slot EditableText + multi-project EditProjectModal PASSED.`);

    // -------------------------------------------------------------------------
    // 5. Audit 21685e64 Closure:
    //    5a. REAL FlowBase DashboardView dirty -> block (even blurred) -> Save -> unblock!
    //    5b. REAL FlowBase AppView AppIconPicker + AppInfoPanel dirty -> block -> Save -> unblock!
    //    5c. REAL Standalone FlowTask (.chat-project-workspace -> .project-workspace-split__main)
    //        chat dock textarea focus does NOT block; standalone ChoreRegionCalendarModal does NOT leak to conv-B!
    //    5d. REAL AddProjectMemberModal(proj-2) does NOT block proj-1, DOES block proj-2!
    //    5e. REAL Yjs (Y.Doc + withYjs + withYHistory) cross-window handoff preserves CRDT text,
    //        explicitly declares undoHistoryPreserved=false, and renders non-blocking FlowDocToast!
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBFlowbaseSubMode("dashboard")`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`(document.body.textContent || '').includes('还没有组件')`));
    await mainWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('添加第一个组件'))?.click()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-flowbase-dirty="true"]'))`));
    await mainWin.webContents.executeJavaScript(`document.activeElement?.blur?.()`);
    const dashBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "flowbase", isActiveDoc: true })`);
    assert.equal(dashBlocked.ok, false, "dirty DashboardView without focus MUST block");
    assert.equal(dashBlocked.blockerKind, "flowbase_dirty");
    assert.match(dashBlocked.userMessage, /仪表盘.*保存/);
    const dashAuxFallback = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectAuxFallbackDoc("flowbase")`);
    assert.equal(dashAuxFallback.ok, false, "aux fallback guard MUST also catch dirty DashboardView");
    // Click Save -> PATCH returns 200 -> immediately unblocks!
    await mainWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === '保存')?.click()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('[data-aux-flowbase-dirty="true"]')`));
    const dashSaved = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "flowbase", isActiveDoc: true })`);
    assert.equal(dashSaved.ok, true, "after DashboardView saves, handoff must immediately unblock");

    // 5b. REAL AppView (AppIconPicker + AppInfoPanel dirty -> Save -> unblock!)
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBFlowbaseSubMode("appview")`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).some((b) => (b.textContent || '').includes('信息') || (b.title || '').includes('信息'))`));
    await mainWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('信息') || (b.title || '').includes('信息'))?.click()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`(document.body.textContent || '').includes('小应用信息')`));
    await mainWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === '选择图标')?.click()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-modal-kind="flowbase_icon_picker"]'))`));
    const iconBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "flowbase", isActiveDoc: true })`);
    assert.equal(iconBlocked.ok, false, "AppIconPicker must block");
    await mainWin.webContents.executeJavaScript(`document.querySelector('[data-aux-modal-kind="flowbase_icon_picker"]')?.parentElement?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('[data-aux-modal-kind="flowbase_icon_picker"]')`));
    await mainWin.webContents.executeJavaScript(`document.querySelector('[role="switch"]')?.click(); document.activeElement?.blur?.();`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-flowbase-dirty="true"]'))`));
    const appDirtyBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "flowbase", isActiveDoc: true })`);
    assert.equal(appDirtyBlocked.ok, false, "dirty AppInfoPanel without focus MUST block");
    assert.equal(appDirtyBlocked.blockerKind, "flowbase_dirty");
    assert.match(appDirtyBlocked.userMessage, /小应用信息.*保存/);
    await mainWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === '保存')?.click()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('[data-aux-flowbase-dirty="true"]')`));
    const appSaved = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { docKind: "flowbase", isActiveDoc: true })`);
    assert.equal(appSaved.ok, true, "after AppInfoPanel saves, handoff must immediately unblock");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBFlowbaseSubMode("")`);

    // 5c. REAL Standalone FlowTask (.chat-project-workspace scoping + ProjectChatDock focus + cross-conv isolation)
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setStandaloneFtOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.getElementById('standalone-chat-dock-input'))`));
    const dockFocusRes = await mainWin.webContents.executeJavaScript(`(() => {
      document.getElementById('standalone-chat-dock-input').focus();
      return window.__E2E_HARNESS__.inspectStandaloneFlowtask("proj-1");
    })()`);
    assert.equal(dockFocusRes.ok, true, "focusing sibling ProjectChatDock textarea MUST NOT false-block standalone FlowTask detach");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setStandaloneCalOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.body.querySelector('.chore-region-calendar-modal'))`));
    const standaloneCalCheck = await mainWin.webContents.executeJavaScript(`({
      self: window.__E2E_HARNESS__.inspectStandaloneFlowtask("proj-1"),
      convB: window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true }),
    })`);
    assert.equal(standaloneCalCheck.self.ok, false, "standalone FlowTask must be blocked by its own ChoreRegionCalendarModal");
    assert.equal(standaloneCalCheck.convB.ok, true, "standalone __flowtask__ modal must NOT leak into conv-B proj-1");
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setStandaloneCalOpen(false);
      window.__E2E_HARNESS__.setStandaloneFtOpen(false);
    })()`);

    // 5d. REAL AddProjectMemberModal(proj-2) inside CoplannerProjectTreeSidebar wrapper -> does NOT block proj-1, DOES block proj-2!
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBAddMemberProj2Open(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-modal-kind="add_member_modal"]'))`));
    const addMemberCheck = await mainWin.webContents.executeJavaScript(`({
      ownerProj: document.querySelector('[data-aux-modal-kind="add_member_modal"]')?.getAttribute('data-aux-owner-project'),
      proj1: window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true }),
      proj2: window.__E2E_HARNESS__.inspectTask("conv-B", "proj-2", { isActiveProject: false }),
    })`);
    assert.equal(addMemberCheck.ownerProj, "proj-2");
    assert.equal(addMemberCheck.proj1.ok, true, "proj-2 AddProjectMemberModal MUST NOT false-block proj-1");
    assert.equal(addMemberCheck.proj2.ok, false, "proj-2 AddProjectMemberModal MUST block proj-2");
    assert.equal(addMemberCheck.proj2.blockerKind, "add_member_modal");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBAddMemberProj2Open(false)`);

    // 5e. REAL Yjs (Y.Doc + withYjs + withYHistory) cross-window undo boundary + real non-blocking FlowDocToast UI!
    const yjsRes = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.runRealYjsUndoBoundaryCheck()`);
    assert.equal(yjsRes.exportedOk, true);
    assert.equal(yjsRes.hasYjsSession, true);
    assert.equal(yjsRes.undoHistoryPreserved, false, "must explicitly declare undoHistoryPreserved=false");
    assert.equal(yjsRes.textPreserved, true, "CRDT text content must be 100% preserved across windows");
    assert.ok(yjsRes.undoBefore >= 1, "source window had local undo entries");
    assert.equal(yjsRes.undoAfter, 0, "target window Y.UndoManager starts fresh from snapshot");
    assert.match(yjsRes.uiNotice, /撤销历史/);
    assert.equal(yjsRes.uiNoticeSecond, "", "UI notice must be one-shot consumed");
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.body.querySelector('.flowdoc-toast-host[role="status"]'))`));
    const toastText = await mainWin.webContents.executeJavaScript(`document.body.querySelector('.flowdoc-toast-host[role="status"]')?.textContent || ''`);
    assert.match(toastText, /撤销历史/);
    // Toast is strictly non-blocking (role="status") -> dragging FlowDoc MUST STILL SUCCEED!
    const docAfterToast = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(docAfterToast.ok, true, "non-blocking Yjs undo notice toast must NOT trigger modal blocker");
    console.log(`[E2E:${buildMode}] 5. REAL DashboardView + AppInfoPanel dirty + Standalone FlowTask + AddProjectMemberModal + Yjs undo boundary UI toast PASSED.`);

    // -------------------------------------------------------------------------
    // 6. Audit f93e55ae Closure:
    //    6a. REAL AuxCocoderItemHost.exportHandoffSync MUST NOT throw ReferenceError!
    //    6b. REAL AuxFlowDocItemHost MUST NOT register exportHandoffSync (honors skipHeavyClickExport)!
    //    6c. Untouched static / read-only Yjs doc MUST NOT emit false undoResetNotice!
    //    6d. Freshly-mounted REAL CowriterDocPane reclaim MUST render FlowDocToast in DOM (zero child-before-parent effect race)!
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setAuxCocoderHostOpen(true);
      window.__E2E_HARNESS__.setAuxFlowdocHostOpen(true);
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      window.__E2E_HARNESS__.invokeRealCocoderExportSync().registered &&
      window.__E2E_HARNESS__.inspectRealAuxFlowdocHandlers().registered
    `));
    const cocoderSyncRes = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.invokeRealCocoderExportSync()`);
    assert.equal(cocoderSyncRes.registered, true);
    assert.equal(cocoderSyncRes.hasSync, true);
    assert.equal(cocoderSyncRes.threw, false, `AuxCocoderItemHost.exportHandoffSync must NOT throw: ${JSON.stringify(cocoderSyncRes)}`);
    assert.equal(cocoderSyncRes.res?.ok, true, "AuxCocoderItemHost.exportHandoffSync must return ok:true for clean file");

    const auxFlowdocHandlers = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectRealAuxFlowdocHandlers()`);
    assert.equal(auxFlowdocHandlers.registered, true);
    assert.equal(auxFlowdocHandlers.hasSync, false, "AuxFlowDocItemHost must NOT register exportHandoffSync (skipHeavyClickExport)");
    assert.equal(auxFlowdocHandlers.hasAsync, true);

    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setAuxCocoderHostOpen(false);
      window.__E2E_HARNESS__.setAuxFlowdocHostOpen(false);
    })()`);

    const roStaticCheck = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.checkReadonlyAndStaticYjsNotice()`);
    assert.equal(roStaticCheck.roHasUndo, false, "read-only doc must NOT report local undo history");
    assert.equal(roStaticCheck.roNotice, "", "read-only doc must NOT emit undoResetNotice");
    assert.equal(roStaticCheck.staticHasUndo, false, "untouched static doc must NOT report local undo history");
    assert.equal(roStaticCheck.staticNotice, "", "untouched static doc must NOT emit undoResetNotice");

    // Clear any previous toast from 5e, then mount a FRESH real CowriterDocPane with seeded edited doc!
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.body.querySelector('.flowdoc-toast-host[role="status"]')`), 6500);
    const seededFresh = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.seedEditedDocForFreshPaneReclaim()`);
    assert.equal(seededFresh.seeded, true);
    assert.match(seededFresh.peekBefore, /撤销历史/);
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setReclaimPaneMode("fresh_doc")`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.body.querySelector('.flowdoc-toast-host[role="status"]'))`));
    const freshToast = await mainWin.webContents.executeJavaScript(`({
      text: document.body.querySelector('.flowdoc-toast-host[role="status"]')?.textContent || '',
      peekAfter: window.__E2E_HARNESS__.peekUndoNotice('doc-reclaim-e2e', 'conv-R'),
    })`);
    assert.match(freshToast.text, /撤销历史/, "fresh-mounted real CowriterDocPane MUST render FlowDocToast in DOM!");
    assert.doesNotMatch(freshToast.text, /未同步改动/, "synced edited doc must NOT falsely claim unsynced edits");
    assert.equal(freshToast.peekAfter, "", "notice must be consumed once on mount");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setReclaimPaneMode("unmounted")`);
    console.log(`[E2E:${buildMode}] 6. REAL AuxCocoderItemHost exportHandoffSync + AuxFlowDocItemHost no-heavy-sync + readOnly/static zero-toast + fresh-mount CowriterDocPane FlowDocToast PASSED.`);

    console.log(`PASS [${buildMode}]: REAL Electron 45 + React + createPortal + Chromium input E2E verified all FlowDoc/FlowTask modal guards!`);
  } finally {
    try { server.closeAllConnections?.(); } catch {}
    try { server.close(); } catch {}
    for (const bw of BrowserWindow.getAllWindows()) {
      try { if (!bw.isDestroyed()) bw.destroy(); } catch {}
    }
  }
}

app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (err) {
    console.error("AUX_FALSE_MODAL_GUARD_ELECTRON_E2E_FAIL:", err);
    app.exit(1);
  }
});
