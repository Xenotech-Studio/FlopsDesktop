/**
 * Isolated Real Windows Electron E2E Verification for Translucent Drag Preview & Tear-Off Migration:
 *
 * Proves on real Windows (zero mocked screenshots, zero focus stealing, isolated temp user-data-dir):
 * 1. Real Windows `auxDragPreview` renders visible 84%-opacity translucent preview pixels on screen
 *    (verified via real `Graphics.CopyFromScreen` pixel diff against baseline) without stealing
 *    foreground focus (`GetForegroundWindow()` unchanged).
 * 2. CoBrowser, FlowTask (`<button role="tab">`), FlowDoc (`cowriter`), and CoCoder (`draggable="true"`
 *    with capture-phase `dragstart` preventDefault + `captureEl`) ALL initiate pointer drag, show
 *    cursor-following translucent window previews, hide `.pv-addr-row` for non-CoBrowser kinds,
 *    and complete release-to-migrate (`松手迁移`) into a real auxiliary `BrowserWindow`!
 * 3. Pre-warm via `aux:update-drop-surfaces` on `win32` ensures first drag presents promptly.
 */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, screen, ipcMain, nativeTheme, nativeImage } = require("electron");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager");

if (process.platform !== "win32") {
  console.log("SKIP: Windows-only real desktop preview E2E");
  app.exit(0);
}

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
  throw new Error("isolated --user-data-dir inside os.tmpdir() is required");
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const ROOT = path.resolve(__dirname, "..");

const watchdog = setTimeout(() => {
  console.error("FAIL: watchdog timeout (35s)");
  app.exit(124);
}, 35000);
if (watchdog.unref) watchdog.unref();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 6000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(35);
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

function getForegroundHwnd() {
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FgWinCheck { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }
"@
Write-Output ([FgWinCheck]::GetForegroundWindow().ToInt64())
`;
  return Number(execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 5000 }).trim());
}

function captureDesktopRegion(x, y, w, h, outPath) {
  const disp = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }) || screen.getPrimaryDisplay();
  const sf = Number.isFinite(Number(disp?.scaleFactor)) && Number(disp.scaleFactor) > 0 ? Number(disp.scaleFactor) : 1;
  const px = Math.round(x * sf);
  const py = Math.round(y * sf);
  const pw = Math.max(1, Math.round(w * sf));
  const ph = Math.max(1, Math.round(h * sf));
  const ps = `
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(${pw}, ${ph})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${px}, ${py}, 0, 0, $bmp.Size)
$g.Dispose()
$bmp.Save('${outPath.replace(/'/g, "''")}')
$bmp.Dispose()
`;
  execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 5000 });
}

function diffPngs(pA, pB) {
  const imgA = nativeImage.createFromPath(pA);
  const imgB = nativeImage.createFromPath(pB);
  const sz = imgA.getSize();
  const a = imgA.toBitmap();
  const b = imgB.toBitmap();
  let diffPixels = 0;
  let maxDiff = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    if (d > 15) diffPixels += 1;
    if (d > maxDiff) maxDiff = d;
  }
  return {
    diffPixels,
    diffRatio: Number((diffPixels / (sz.width * sz.height)).toFixed(4)),
    maxDiff,
  };
}

class NonIntrusiveAuxWindow extends BrowserWindow {
  constructor(opts = {}) {
    const isPreview = Boolean(opts && opts.transparent);
    super(isPreview ? opts : { ...opts, focusable: false, skipTaskbar: true });
    if (!isPreview) {
      try { this.setIgnoreMouseEvents(true); } catch {}
    }
  }
  show() {
    try { return super.showInactive(); } catch {}
  }
  focus() {}
}

app.whenReady().then(async () => {
  const preloadPath = path.join(profile, "harness-preload.js");
  fs.writeFileSync(
    preloadPath,
    `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("flopsCore", {
  auxWorkspace: {
    ptrDragStart: (p) => ipcRenderer.invoke("aux:ptr-drag-start", p),
    ptrDragMove: (p) => ipcRenderer.invoke("aux:ptr-drag-move", p),
    ptrDragEnd: (p) => ipcRenderer.invoke("aux:ptr-drag-end", p),
    ptrDragCancel: (dragId, reason) => ipcRenderer.invoke("aux:ptr-drag-cancel", { dragId, reason }),
    updateDropSurfaces: (p) => ipcRenderer.invoke("aux:update-drop-surfaces", p),
    onPtrDragCancelled: (cb) => {
      const h = (_e, d) => cb(d);
      ipcRenderer.on("aux:ptr-drag-cancelled", h);
      return () => ipcRenderer.removeListener("aux:ptr-drag-cancelled", h);
    },
  },
});
`,
    "utf8",
  );

  const ptrDragSrc = fs
    .readFileSync(path.join(ROOT, "src", "lib", "cobrowserPointerTabDrag.mjs"), "utf8")
    .replace(/^export\s+/gm, "");

  const harnessHtml = path.join(profile, "main-harness.html");
  fs.writeFileSync(
    harnessHtml,
    `<!doctype html>
<html><body style="margin:0;height:100vh;background:#1e293b;color:#fff;font-family:sans-serif">
  <div id="strip" style="height:42px;background:#334155;display:flex;align-items:center;gap:8px;padding:4px 10px">
    <div id="tab-cobrowser" style="width:140px;height:28px;background:#fff;color:#111;border-radius:999px;display:flex;align-items:center;padding:0 10px">Web Tab</div>
    <div id="tab-coplanner" class="cowriter-doc-tab-segment" data-coplanner-tab="proj-1" style="width:140px;height:28px;background:#fff;color:#111;border-radius:999px;display:flex;align-items:center">
      <button id="btn-coplanner" type="button" class="cowriter-doc-tab-segment-main" role="tab" style="flex:1;height:100%;border:0;background:transparent">FlowTask P1</button>
      <button id="dismiss-coplanner" type="button" class="cowriter-doc-tab-segment-dismiss" style="width:20px;height:20px;border:0">x</button>
    </div>
    <div id="tab-cowriter" class="cowriter-doc-tab-segment" data-cowriter-doc-tab="doc-1" style="width:140px;height:28px;background:#fff;color:#111;border-radius:999px;display:flex;align-items:center">
      <button id="btn-cowriter" type="button" class="cowriter-doc-tab-segment-main" role="tab" style="flex:1;height:100%;border:0;background:transparent">Spec.md</button>
    </div>
    <div id="cocoder-wrap" style="display:flex">
      <div id="tab-cocoder" class="cowriter-doc-tab-segment" draggable="true" data-cocoder-tab="dev-1:/app.js" style="width:120px;height:28px;background:#fff;color:#111;border-radius:999px;display:flex;align-items:center">
        <button id="btn-cocoder" type="button" class="cowriter-doc-tab-segment-main" role="tab" style="flex:1;height:100%;border:0;background:transparent">app.js</button>
      </div>
      <div id="tab-cocoder-dirty" class="cowriter-doc-tab-segment" draggable="true" data-cocoder-tab="dev-1:/dirty.js" style="width:110px;height:28px;background:#fff;color:#111;border-radius:999px;display:flex;align-items:center">
        <button id="btn-cocoder-dirty" type="button" class="cowriter-doc-tab-segment-main" role="tab" style="flex:1;height:100%;border:0;background:transparent">dirty.js</button>
      </div>
    </div>
  </div>
  <script>
    ${ptrDragSrc}
    window.__blockedNotices = [];
    const ctrl = createCobrowserPointerTabDragController({
      getAuxApi: () => window.flopsCore.auxWorkspace,
      onBlocked: (msg) => window.__blockedNotices.push(msg),
    });
    const strip = document.getElementById("strip");
    window.__dragStarted = [];
    window.__dismissClicked = 0;

    // 1. CoBrowser
    document.getElementById("tab-cobrowser").addEventListener("pointerdown", (e) => {
      ctrl.begin(e, {
        getSourceTabStripRect: () => serializeClientRect(strip),
        getSourceContainerRect: () => ({ x: 0, y: 0, width: 560, height: 420 }),
        getPreviewSize: () => ({ width: 560, height: 420 }),
        buildStartPayload: () => ({
          kind: "cobrowser", itemId: "w-win-1", ownerConversationId: "conv-1",
          title: "Web Tab", url: "https://example.test/win", canLosslessTransfer: true,
        }),
        onDragActiveChange: (a) => { if (a) window.__dragStarted.push("cobrowser"); },
      });
    });

    // 2. FlowTask (<button role="tab"> inside div)
    document.getElementById("dismiss-coplanner").addEventListener("click", () => { window.__dismissClicked += 1; });
    document.getElementById("tab-coplanner").addEventListener("pointerdown", (e) => {
      ctrl.begin(e, {
        getSourceTabStripRect: () => serializeClientRect(strip),
        getSourceContainerRect: () => ({ x: 0, y: 0, width: 560, height: 420 }),
        getPreviewSize: () => ({ width: 560, height: 420 }),
        buildStartPayload: () => ({
          kind: "coplanner", itemId: "proj-1", ownerConversationId: "conv-1",
          title: "FlowTask P1", url: "", meta: { projectId: "proj-1" }, canLosslessTransfer: true,
        }),
        onDragActiveChange: (a) => { if (a) window.__dragStarted.push("coplanner"); },
      });
    });

    // 3. FlowDoc (<button role="tab"> inside div)
    document.getElementById("tab-cowriter").addEventListener("pointerdown", (e) => {
      ctrl.begin(e, {
        getSourceTabStripRect: () => serializeClientRect(strip),
        getSourceContainerRect: () => ({ x: 0, y: 0, width: 560, height: 420 }),
        getPreviewSize: () => ({ width: 560, height: 420 }),
        buildStartPayload: () => ({
          kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-1",
          title: "Spec.md", url: "", meta: { docKind: "rich" }, canLosslessTransfer: true,
        }),
        onDragActiveChange: (a) => { if (a) window.__dragStarted.push("cowriter"); },
      });
    });

    // 4. CoCoder (draggable="true" + wrapper captureEl + dragstart preventDefault)
    const cocoderWrap = document.getElementById("cocoder-wrap");
    cocoderWrap.addEventListener("dragstart", (e) => {
      if (e.target.closest("[data-cocoder-tab]")) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
    cocoderWrap.addEventListener("pointerdown", (e) => {
      const tabEl = e.target.closest("[data-cocoder-tab]");
      if (!tabEl) return;
      const key = tabEl.getAttribute("data-cocoder-tab");
      const isDirtyBlocked = key === "dev-1:/dirty.js";
      ctrl.begin(e, {
        captureEl: tabEl,
        getSourceTabStripRect: () => serializeClientRect(strip),
        getSourceContainerRect: () => ({ x: 0, y: 0, width: 560, height: 420 }),
        getPreviewSize: () => ({ width: 560, height: 420 }),
        buildStartPayload: () => (isDirtyBlocked
          ? {
              kind: "cocoder", itemId: key, ownerConversationId: "conv-1",
              title: "dirty.js", url: "", meta: { fileKind: "file", dirty: true, safeMode: false },
              canLosslessTransfer: false,
              blockedCode: "cocoder_autosave_pending",
              blockedReason: "文件有尚未落盘的自动保存改动，请等待约 1 秒保存完成或开启保护模式后再拖出，以避免双窗并发写盘冲突。",
            }
          : {
              kind: "cocoder", itemId: "dev-1:/app.js", ownerConversationId: "conv-1",
              title: "app.js", url: "", meta: { fileKind: "file", deviceId: "dev-1", path: "/app.js", name: "app.js" },
              canLosslessTransfer: true,
            }),
        onDragActiveChange: (a) => { if (a) window.__dragStarted.push(isDirtyBlocked ? "cocoder-dirty" : "cocoder"); },
      });
    }, true);

    void window.flopsCore.auxWorkspace.updateDropSurfaces({ tabStripRect: serializeClientRect(strip) });
  </script>
</body></html>`,
    "utf8",
  );

  const mainWin = new BrowserWindow({
    x: 120,
    y: 120,
    width: 720,
    height: 480,
    frame: false,
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  const mockBrowserView = {
    isWindowAuxEligible: (id) => ({
      ok: true,
      summary: { id, globalId: `local:${id}`, ownerConversationId: "conv-1", title: "Web Tab", url: "https://example.test/win", live: true },
    }),
    getAuxWindowSummary: (id) => ({ id, globalId: `local:${id}`, ownerConversationId: "conv-1", title: "Web Tab", url: "https://example.test/win", live: true }),
    applyBounds: () => {},
    syncWindowZoom: () => {},
    setAuxHostBridge: () => {},
    hideAuxChromeIfHosted: () => {},
    getZoomForHost: () => 1,
    resolveAuxPreviewFavicon: async () => null,
    captureAuxPreviewSnapshot: async () => null,
  };

  let curScreenPt = { x: 200, y: 140 };
  const auxMgr = createAuxWorkspaceManager();
  auxMgr.configure({
    app,
    BrowserWindow: NonIntrusiveAuxWindow,
    PreviewBrowserWindow: BrowserWindow,
    screen,
    ipcMain,
    nativeTheme,
    getMainWindow: () => mainWin,
    browserView: mockBrowserView,
    appRoot: ROOT,
    effectiveAppearanceIsDark: () => false,
    getCursorScreenPoint: () => curScreenPt,
    usePayloadScreenPoint: false,
    useStaticAuxShell: true,
    isPointOccludedByExternalApp: () => false,
  });
  auxMgr.registerIpcHandlers(ipcMain);
  ipcMain.handle("app:window:getMaximized", () => false);

  // Verify real Windows native window-hit-test.exe helper responds cleanly (zero-hook daemon path)
  const { createAuxWindowOcclusionChecker } = require("../main/auxWindowOcclusion");
  const realWinChecker = createAuxWindowOcclusionChecker({
    appRoot: ROOT,
    platform: "win32",
    screen,
    getPreviewWindow: () => auxMgr.getDragPreviewController()?.getWindow?.() || null,
  });
  realWinChecker.onDragStart();
  await realWinChecker.prepareFinalEvaluation({ x: 200, y: 200 });
  const realOcc = realWinChecker.evaluateOcclusion({ x: 200, y: 200 }, mainWin, "main");
  assert.equal(realOcc.authoritative, true, `real window-hit-test.exe must return authoritative result (got ${JSON.stringify(realOcc)})`);
  realWinChecker.onDragEnd();
  realWinChecker.destroy();

  const fgBefore = getForegroundHwnd();
  await mainWin.loadFile(harnessHtml);
  mainWin.showInactive();
  await wait(300);

  // Verify Windows pre-warm ran from aux:update-drop-surfaces!
  const pvCtrl = await until(() => auxMgr.getDragPreviewController(), 3000, "win32 preview pre-warmed");
  assert.ok(pvCtrl.getWindow(), "preview BrowserWindow pre-warmed before first drag");

  async function dragKindAndVerify({ kind, btnSelector, expectedAddrHidden, itemKey }) {
    const rect = await mainWin.webContents.executeJavaScript(`
      (() => {
        const r = document.querySelector(${JSON.stringify(btnSelector)}).getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `);
    const baseCap = path.join(profile, `base-${kind}.png`);
    captureDesktopRegion(140, 140, 620, 460, baseCap);

    curScreenPt = { x: 120 + rect.x, y: 120 + rect.y };
    mainWin.webContents.sendInputEvent({ type: "mouseDown", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    await wait(50);

    // Move smoothly down outside tab strip -> detached preview
    const tMove0 = Date.now();
    for (let step = 1; step <= 4; step += 1) {
      const mx = rect.x + step * 10;
      const my = rect.y + step * 45;
      curScreenPt = { x: 120 + mx, y: 120 + my };
      mainWin.webContents.sendInputEvent({ type: "mouseMove", x: mx, y: my, button: "left", modifiers: ["leftButtonDown"] });
      await wait(60);
    }

    await until(() => pvCtrl.isPresented() && pvCtrl.getCurrentMode() === "window", 4000, `${kind} preview presented`);
    const presentMs = Date.now() - tMove0;
    await wait(120);

    const pvWin = pvCtrl.getWindow();
    assert.equal(pvWin.isVisible(), true, `${kind} preview OS window visible`);
    assert.ok(Math.abs(pvWin.getOpacity() - 0.84) <= 0.02, `${kind} preview opacity ~0.84`);

    const addrHidden = await pvWin.webContents.executeJavaScript(
      `document.querySelector(".pv-addr-row")?.classList.contains("is-hidden") === true`,
    );
    assert.equal(addrHidden, expectedAddrHidden, `${kind} .pv-addr-row hidden=${expectedAddrHidden}`);

    // Real desktop pixel proof!
    const dragCap = path.join(profile, `drag-${kind}.png`);
    captureDesktopRegion(140, 140, 620, 460, dragCap);
    const diff = diffPngs(baseCap, dragCap);
    assert.ok(diff.diffRatio > 0.25, `${kind} visible semi-transparent pixels on Windows desktop (diffRatio=${diff.diffRatio})`);

    const fgDuring = getForegroundHwnd();
    assert.equal(fgDuring, fgBefore, `${kind} preview must NOT steal foreground focus`);

    // Move one more time to verify cursor-following bounds update
    const boundsBeforeMove = pvWin.getBounds();
    const nextMx = rect.x + 65;
    const nextMy = rect.y + 210;
    curScreenPt = { x: 120 + nextMx, y: 120 + nextMy };
    mainWin.webContents.sendInputEvent({ type: "mouseMove", x: nextMx, y: nextMy, button: "left", modifiers: ["leftButtonDown"] });
    await wait(90);
    const boundsAfterMove = pvWin.getBounds();
    assert.notEqual(boundsAfterMove.x, boundsBeforeMove.x, `${kind} preview follows cursor X`);
    assert.notEqual(boundsAfterMove.y, boundsBeforeMove.y, `${kind} preview follows cursor Y`);

    // Release -> tear-off migrate into real auxiliary BrowserWindow!
    const auxCountBefore = auxMgr.getGlobalSnapshot().auxWindows.length;
    mainWin.webContents.sendInputEvent({ type: "mouseUp", x: nextMx, y: nextMy, button: "left", clickCount: 1 });
    await until(
      () => auxMgr.getGlobalSnapshot().auxWindows.length > auxCountBefore,
      5000,
      `${kind} release migrated into new aux window`,
    );
    const snap = auxMgr.getGlobalSnapshot();
    assert.ok(snap.placements[itemKey], `${kind} placement registered (${itemKey})`);
    await until(() => !pvCtrl.isVisible(), 5000, `${kind} preview hidden after handoff`);

    // Clean up created aux window for next scenario
    const createdAuxId = snap.placements[itemKey].hostWindowId;
    auxMgr.reclaimItemToMain({ itemKey, activateInMain: false });
    await until(() => !auxMgr.getGlobalSnapshot().placements[itemKey], 3000, `${kind} reclaimed cleanly`);
    console.log(`PASS_SCENARIO(${kind}): presentMs=${presentMs} diffRatio=${diff.diffRatio} auxId=${createdAuxId}`);
  }

  try {
    // Verify dismiss button on FlowTask tab does NOT initiate drag
    const dismissPt = await mainWin.webContents.executeJavaScript(`
      (() => {
        const r = document.getElementById("dismiss-coplanner").getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `);
    mainWin.webContents.sendInputEvent({ type: "mouseDown", x: dismissPt.x, y: dismissPt.y, button: "left", clickCount: 1 });
    await wait(30);
    mainWin.webContents.sendInputEvent({ type: "mouseMove", x: dismissPt.x, y: dismissPt.y + 80, button: "left", modifiers: ["leftButtonDown"] });
    await wait(60);
    mainWin.webContents.sendInputEvent({ type: "mouseUp", x: dismissPt.x, y: dismissPt.y + 80, button: "left", clickCount: 1 });
    await wait(50);
    assert.equal(pvCtrl.isVisible(), false, "dismiss button must never trigger preview");

    await dragKindAndVerify({ kind: "cobrowser", btnSelector: "#tab-cobrowser", expectedAddrHidden: false, itemKey: "cobrowser:w-win-1" });
    await dragKindAndVerify({ kind: "coplanner", btnSelector: "#btn-coplanner", expectedAddrHidden: true, itemKey: "coplanner:conv-1::proj-1" });
    await dragKindAndVerify({ kind: "cowriter", btnSelector: "#btn-cowriter", expectedAddrHidden: true, itemKey: "cowriter:conv-1::doc-1" });
    await dragKindAndVerify({ kind: "cocoder", btnSelector: "#btn-cocoder", expectedAddrHidden: true, itemKey: "cocoder:conv-1::dev-1:/app.js" });

    // Verify ineligible / dirty tear-off shows ZERO preview, creates ZERO aux window, and delivers onBlocked notice!
    const dirtyPt = await mainWin.webContents.executeJavaScript(`
      (() => {
        const r = document.getElementById("btn-cocoder-dirty").getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `);
    const auxCountBeforeBlocked = auxMgr.getGlobalSnapshot().auxWindows.length;
    curScreenPt = { x: 120 + dirtyPt.x, y: 120 + dirtyPt.y };
    mainWin.webContents.sendInputEvent({ type: "mouseDown", x: dirtyPt.x, y: dirtyPt.y, button: "left", clickCount: 1 });
    await wait(50);
    curScreenPt = { x: 120 + dirtyPt.x + 20, y: 120 + dirtyPt.y + 180 };
    mainWin.webContents.sendInputEvent({ type: "mouseMove", x: dirtyPt.x + 20, y: dirtyPt.y + 180, button: "left", modifiers: ["leftButtonDown"] });
    await wait(120);
    assert.equal(pvCtrl.isVisible(), false, "blocked dirty tab must NOT show tear-off preview");
    mainWin.webContents.sendInputEvent({ type: "mouseUp", x: dirtyPt.x + 20, y: dirtyPt.y + 180, button: "left", clickCount: 1 });
    const notices = await until(
      () => mainWin.webContents.executeJavaScript("window.__blockedNotices.length > 0 ? window.__blockedNotices : null"),
      4000,
      "blocked dirty tab delivers onBlocked notice",
    );
    assert.match(notices[0], /自动保存改动/, `unexpected blocked notice: ${notices[0]}`);
    assert.equal(auxMgr.getGlobalSnapshot().auxWindows.length, auxCountBeforeBlocked, "blocked dirty tab creates ZERO aux windows");
    console.log(`PASS_SCENARIO(blocked-dirty-notice): notice="${notices[0]}"`);

    console.log("PASS: aux-drag-preview-windows-electron (4/4 kinds visible translucent preview + cursor-follow + tear-off migration + blocked notice)");
    clearTimeout(watchdog);
    auxMgr.destroyAll();
    mainWin.destroy();
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    clearTimeout(watchdog);
    try { auxMgr.destroyAll(); } catch {}
    try { mainWin.destroy(); } catch {}
    app.exit(1);
  }
});
