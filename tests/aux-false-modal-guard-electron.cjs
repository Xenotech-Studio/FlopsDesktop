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

function buildHarnessBundle(outDir) {
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: ROOT,
      entry: path.join(ROOT, "tests/fixtures/aux-false-modal-guard-harness.jsx"),
      output: {
        path: outDir,
        filename: "harness.js",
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
            use: ["style-loader", "css-loader"],
          },
          {
            test: /\.(png|jpe?g|gif|webp|svg|woff2?|ttf|eot)$/i,
            type: "asset/inline",
          },
        ],
      },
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
      if (req.url === "/harness.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(jsBuf);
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

  console.log("[E2E] Bundling real React + real Portal harness via webpack into temp dir...");
  const bundlePath = await buildHarnessBundle(outDir);
  const { server, origin } = await startStaticServer(bundlePath);

  let mainWin = null;
  const mgr = createAuxWorkspaceManager();

  try {
    mainWin = new BrowserWindow({
      x: 40,
      y: 40,
      width: 960,
      height: 760,
      show: true,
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

    await mainWin.loadURL(origin);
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
    // 3. REAL EditableTitle pre-blur protection + TreeDeleteDialog / FeishuSyncModal / ImageCropOverlay / IME
    // -------------------------------------------------------------------------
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

    // Wait for async save to settle -> immediate retry drag MUST SUCCEED!
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      !document.querySelector('#conv-B-layer [data-editable-title-saving="true"], #conv-B-layer [data-editable-title-dirty="true"]')
    `));
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.clearNotices()`);
    await realChromiumDragTabOutside(mainWin, "#tab-doc-B");
    notices = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.getNotices()`);
    assert.equal(notices.length, 0, "after EditableTitle save settles, retry drag must succeed");
    assert.ok(getPlacements()["cowriter:conv-B::doc-B"]);
    clearAllAux();

    // Real TreeDeleteDialog & FeishuSyncModal owned by conv-A MUST NOT block conv-B, MUST block conv-A!
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setConvATreeDeleteOpen(true);
      window.__E2E_HARNESS__.setConvAFeishuOpen(true);
    })()`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`
      Boolean(document.body.querySelector('.fdt-delete-dialog')) && Boolean(document.body.querySelector('.feishu-sync-modal'))
    `));
    const convBWithConvAModals = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(convBWithConvAModals.ok, true, "conv-A TreeDeleteDialog/FeishuSyncModal must NOT block conv-B");
    const convAWithOwnModals = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-A", "doc-A", { isActiveDoc: true })`);
    assert.equal(convAWithOwnModals.ok, false, "conv-A must be blocked by its own TreeDeleteDialog/FeishuSyncModal");
    await mainWin.webContents.executeJavaScript(`(() => {
      window.__E2E_HARNESS__.setConvATreeDeleteOpen(false);
      window.__E2E_HARNESS__.setConvAFeishuOpen(false);
    })()`);

    // Real ImageCropOverlay blocks & clears immediately
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBCropOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .image-crop-overlay'))`));
    const cropRes = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectDoc("conv-B", "doc-B", { isActiveDoc: true })`);
    assert.equal(cropRes.ok, false);
    assert.match(cropRes.userMessage, /图片裁剪/);
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBCropOpen(false)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('#conv-B-layer .image-crop-overlay')`));
    console.log("[E2E] 3. REAL EditableTitle + TreeDeleteDialog + FeishuSyncModal + ImageCropOverlay PASSED.");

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
    assert.equal(ctBlocked.ok, false, "real portaled EditCompletedTimeModal (zero ARIA/class) MUST block conv-B proj-1 via React Fiber ownership");
    assert.equal(ctBlocked.blockerKind, "task_completed_time_modal");
    assert.match(ctBlocked.userMessage, /编辑完成时间/);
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
    console.log("[E2E] 4b. REAL portaled EditCompletedTimeModal (zero ARIA/class) fiber-owned block + cross-conv isolation + cleanup PASSED.");

    // 4c. REAL ProjectSelectModal (zero ARIA, .modal-overlay > .modal-content)
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBProjSelectOpen(true)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('#conv-B-layer .modal-overlay > .modal-content'))`));
    const psBlocked = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true })`);
    assert.equal(psBlocked.ok, false, "real ProjectSelectModal (zero ARIA) MUST block FlowTask tear-off");
    await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.setConvBProjSelectOpen(false)`);
    await waitUntil(() => mainWin.webContents.executeJavaScript(`!document.querySelector('#conv-B-layer .modal-overlay > .modal-content')`));
    const psCleared = await mainWin.webContents.executeJavaScript(`window.__E2E_HARNESS__.inspectTask("conv-B", "proj-1", { isActiveProject: true })`);
    assert.equal(psCleared.ok, true, "after closing ProjectSelectModal, FlowTask must immediately unblock");
    console.log("[E2E] 4c. REAL ProjectSelectModal + detail-slot EditableText + multi-project EditProjectModal PASSED.");

    console.log("PASS: REAL Electron 45 + React + createPortal + Chromium input E2E verified all FlowDoc/FlowTask modal guards!");
  } finally {
    try { server.close(); } catch {}
    for (const bw of BrowserWindow.getAllWindows()) {
      try { if (!bw.isDestroyed()) bw.destroy(); } catch {}
    }
    app.quit();
  }
}

app.whenReady().then(() => {
  run().catch((err) => {
    console.error("AUX_FALSE_MODAL_GUARD_ELECTRON_E2E_FAIL:", err);
    app.exit(1);
  });
});
