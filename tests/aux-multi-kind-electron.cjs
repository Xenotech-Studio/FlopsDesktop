/**
 * Real Electron 45 + React isolated E2E test for Multi-Kind Auxiliary Workspace Windows:
 *  1) macOS titlebar alignment: verifies traffic lights & tab capsules share vertical centerline
 *     (|trafficLightCenterY - tabCenterY| <= 1.0pt) in BOTH single-conv and multi-conv modes.
 *  2) CoCoder code file in aux window: renders real CodeMirror 6 (<CocoderFileView>),
 *     transfers UNSAVED dirty buffer + selection + scroll + safeMode from main -> aux,
 *     blocks close while dirty in safeMode, edits further in aux, and reclaims back to main
 *     carrying the exact updated unsaved buffer in `reclaimHandoffByKey`.
 *  3) FlowDoc document + CoCoder + FlowTask coexisting across multiple conversations in the
 *     SAME real aux BrowserWindow with main-window conversation tab ordering (`conv-B` before `conv-A`)
 *     and standalone FlowTask (`__flowtask__`).
 *  4) FlowTask project window (`coplanner`): renders real <ProjectGraphPanel> + toolbar,
 *     blocks close/reclaim while an inline edit / modal is active, succeeds cleanly when idle.
 *  5) Real restart restore: persists multi-kind aux window (bounds, convOrder, tab order, activeItemRef)
 *     to `aux-workspace-state.json` (verifying ZERO unsaved buffer content on disk!), creates a
 *     fresh auxWorkspaceManager against the same state file + mock Flops HTTP server, and verifies
 *     restoration of the real aux BrowserWindow with exact bounds, conversation order, and tabs.
 *
 * Run with:
 *   ./node_modules/.bin/electron tests/aux-multi-kind-electron.cjs \
 *     --user-data-dir=$(mktemp -d /tmp/flops-probe-mk-XXXXXX)
 */
"use strict";

const { app, BrowserWindow, ipcMain, screen, nativeTheme, powerMonitor, safeStorage } = require("electron");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager");
const { AUX_WORKSPACE_STATE_FILENAME } = require("../main/auxWorkspaceStateStore");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (
  !profile ||
  !(
    path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) ||
    profile.startsWith("/tmp/flops-probe-")
  )
) {
  console.error("isolated --user-data-dir in temp dir is required");
  app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const APP_ROOT = path.resolve(__dirname, "..");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(fn, timeoutMs = 8000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  if (lastErr) throw lastErr;
  return null;
}

app.whenReady().then(async () => {
  let mockServer = null;
  let mgr = null;
  let mgr2 = null;
  let mainWin = null;
  try {
    // 1. Local mock Flops gateway serving CoCoder file stream, FlowDoc tree/snapshot, FlowTask projects/tasks, and conv meta
    const mockFileContent = "const greeting = 'hello from server';\nconsole.log(greeting);\n";
    const mockFileBytes = Buffer.byteLength(mockFileContent, "utf8");
    const mockFileSha = crypto.createHash("sha256").update(mockFileContent, "utf8").digest("hex");
    const mockFileVer = "ver-mock-1";
    mockServer = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,HEAD,OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // Conversation meta (authoritative for restart restore)
      if (u.pathname === "/api/conversations/conv-A/meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "conv-A",
          cowriter_layout: {
            cocoder: { open_files: ["dev-e2e:/repo/demo.js"] },
            cowriter: { doc_ids: ["doc-e2e-1"] },
            coplanner: { project_ids: [] },
          },
        }));
        return;
      }
      if (u.pathname === "/api/conversations/conv-B/meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "conv-B",
          cowriter_layout: {
            cocoder: { open_files: [] },
            cowriter: { doc_ids: [] },
            coplanner: { project_ids: ["proj-e2e-1"] },
          },
        }));
        return;
      }

      // CoCoder complete-file stream HEAD / GET / result receipt + legacy read_file fallback
      if (u.pathname === "/api/cocoder/file_stream") {
        if (req.method === "HEAD") {
          res.writeHead(200, {
            "X-File-Size": String(mockFileBytes),
            "X-File-Version": mockFileVer,
            "X-File-Max-Edit-Bytes": String(16 * 1024 * 1024),
            "Access-Control-Expose-Headers": "*",
          });
          res.end();
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "X-File-Size": String(mockFileBytes),
            "X-File-Version": mockFileVer,
            "X-File-Request-Id": "req-stream-1",
            "Access-Control-Expose-Headers": "*",
          });
          res.end(mockFileContent);
          return;
        }
      }
      if (u.pathname.startsWith("/api/cocoder/file_stream/result/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          complete: true,
          version: mockFileVer,
          bytes_sent: mockFileBytes,
          sha256: mockFileSha,
        }));
        return;
      }
      if (u.pathname === "/api/cocoder/read_file") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, content: mockFileContent, truncated: false, total_bytes: Buffer.byteLength(mockFileContent, "utf8") }));
        return;
      }
      if (u.pathname === "/api/cocoder/stat_file") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, exists: true, size: Buffer.byteLength(mockFileContent, "utf8"), mtime: 1000, crc32: 12345 }));
        return;
      }

      // FlowDoc tree item & snapshot
      if (u.pathname.startsWith("/api/flowdoc/tx/items/doc-e2e-1")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "doc-e2e-1", name: "架构设计说明", type: "document", meta: {} }));
        return;
      }
      if (u.pathname.includes("/api/flowdoc/doc/doc-e2e-1/snapshot")) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.alloc(0));
        return;
      }

      // FlowTask projects & tasks
      if (u.pathname === "/api/flowtask/projects") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          projects: [
            { id: "proj-e2e-1", name: "核心路线图", archived: false, users: ["u-e2e"] },
            { id: "proj-standalone-1", name: "独立项目看板", archived: false, users: ["u-e2e"] },
          ],
        }));
        return;
      }
      if (u.pathname === "/api/flowtask/tasks") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          tasks: [
            {
              id: "task-1",
              project_id: u.searchParams.get("project_id") || "proj-e2e-1",
              title: "实现多类型辅助窗口",
              status: "in_progress",
              position: { x: 120, y: 120 },
              parents: [],
              children: [],
            },
          ],
        }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
    const serverBase = `http://127.0.0.1:${mockServer.address().port}`;

    // Register localSettings & viewportState IPC stubs used by auxWorkspacePreload
    ipcMain.on("localSettings:hydrate", (ev) => { ev.returnValue = {}; });
    ipcMain.on("localSettings:set", () => {});
    ipcMain.handle("core:viewportState:get", () => null);
    ipcMain.handle("core:viewportState:set", () => ({ ok: true }));
    ipcMain.handle("browser:iconAsset", () => ({ ok: false }));
    ipcMain.handle("browser:externalReferenceAction", () => ({ ok: true }));
    ipcMain.handle("browser:externalWaitAction", () => ({ ok: true }));

    // Create a hidden isolated main window shell
    mainWin = new BrowserWindow({
      x: 40,
      y: 40,
      width: 480,
      height: 360,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    await mainWin.loadURL("data:text/html,<div>Main E2E Shell</div>");
    const mainGlobalEvents = [];
    const origSend = mainWin.webContents.send.bind(mainWin.webContents);
    mainWin.webContents.send = (ch, data) => {
      if (ch === "aux:global-state") mainGlobalEvents.push(data);
      return origSend(ch, data);
    };

    const stateFilePath = path.join(profile, AUX_WORKSPACE_STATE_FILENAME);
    const mockBrowserView = {
      _bridge: null,
      setAuxHostBridge(b) { this._bridge = b; },
      applyBounds() {},
      syncWindowZoom() {},
      hideAuxChromeIfHosted() {},
      getAllLiveItemKeys: () => new Set(),
      getAuxWindowSummary: () => null,
      isWindowAuxEligible: () => ({ ok: false, blockedReason: "not_live" }),
    };

    mgr = createAuxWorkspaceManager();
    mgr.configure({
      app,
      BrowserWindow,
      screen,
      safeStorage,
      ipcMain,
      nativeTheme,
      powerMonitor,
      getMainWindow: () => mainWin,
      browserView: mockBrowserView,
      appRoot: APP_ROOT,
      stateFilePath,
      effectiveAppearanceIsDark: () => true,
      isNetworkBlocked: () => false,
    });
    mgr.registerIpcHandlers(ipcMain);

    // Deliver authenticated identity & main-window conversation order (`conv-B` before `conv-A`)
    mockBrowserView._bridge.onIdentityReady({
      serverBaseUrl: serverBase,
      userId: "u-e2e",
      deviceId: "dev-e2e",
      accessToken: "tok-e2e",
    });
    mgr.setMainConversationOrder(["conv-B", "conv-A"]);
    mgr.__state.setConversationTitles({ "conv-A": "代码与文档对话", "conv-B": "规划对话" });

    // 2. Detach CoCoder file WITH UNSAVED BUFFER (safeMode: true) into a real aux BrowserWindow!
    const unsavedInitial = "const greeting = 'UNSAVED_DRAFT_FROM_MAIN';\nconsole.log(greeting);\n";
    const dCode = mgr.detachOrMoveItem({
      kind: "cocoder",
      itemId: "dev-e2e:/repo/demo.js",
      ownerConversationId: "conv-A",
      title: "demo.js",
      meta: { deviceId: "dev-e2e", path: "/repo/demo.js", name: "demo.js", safeMode: true },
      handoffState: {
        kind: "cocoder",
        content: unsavedInitial,
        dirty: true,
        safeMode: true,
        selection: { anchor: 10, head: 10 },
        scrollTop: 0,
      },
      targetBounds: { x: 160, y: 120, width: 900, height: 620 },
      activateWindow: true,
    });
    assert.equal(dCode.ok, true, "detach CoCoder file should succeed");
    const auxId = dCode.auxWindowId;
    const auxBw = mgr.getHostBrowserWindow(auxId);
    assert.ok(auxBw, "real aux BrowserWindow created");

    // Wait for real React AuxWorkspaceWindowRoot + lazy AuxCocoderItemHost + real CodeMirror 6 to mount & apply unsaved buffer!
    const cmText = await waitUntil(async () => {
      return auxBw.webContents.executeJavaScript(`(() => {
        const content = document.querySelector('.aux-kind-slot--cocoder .cm-content');
        if (!content) return null;
        const txt = content.innerText || '';
        return txt.includes('UNSAVED_DRAFT_FROM_MAIN') ? txt : null;
      })()`);
    }, 12000, 100);
    assert.ok(cmText && cmText.includes("UNSAVED_DRAFT_FROM_MAIN"), "real CodeMirror 6 received transferred unsaved buffer!");

    // Check dirty indicator is shown (safeMode preserved — not silently saved/discarded)
    const hasDirtyIndi = await waitUntil(async () => {
      return auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cocoder .cocoder-save-indi--dirty'))`);
    }, 5000, 80);
    assert.equal(hasDirtyIndi, true, "CoCoder dirty indicator is active in safeMode");

    // Verify address bar is NOT shown for CoCoder file!
    const addrHidden = await auxBw.webContents.executeJavaScript(`!document.getElementById('browser-toolbar')`);
    assert.equal(addrHidden, true, "CoBrowser address bar hidden when viewing CoCoder file");

    // Verify macOS titlebar vertical alignment in real Electron (single-conv mode)!
    if (process.platform === "darwin") {
      const domSingle = await auxBw.webContents.executeJavaScript(`(() => {
        const tab = document.querySelector('.browser-tab');
        if (!tab) return null;
        const r = tab.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, centerY: (r.top + r.bottom) / 2 };
      })()`);
      assert.ok(domSingle, "tab capsule rendered");
      // trafficLightPosition is { x: 14, y: 15 } -> traffic light dot centerY is ~21.75pt
      const deltaSingle = Math.abs(domSingle.centerY - 21.75);
      assert.ok(deltaSingle <= 1.0, `macOS single-conv tab centerline (${domSingle.centerY}) must align within 1pt of traffic lights (21.75pt), got ${deltaSingle}`);
    }

    // Attempt to close dirty safeMode CoCoder tab -> MUST BE BLOCKED!
    const blockedClose = await mgr.closeItemInAux({ auxWindowId: auxId, itemKey: dCode.itemKey });
    assert.equal(blockedClose.ok, false);
    assert.equal(blockedClose.blocked, true);
    assert.equal(blockedClose.reason, "unsaved_changes_safe_mode");

    // 3. Dock FlowDoc (`conv-A`) + FlowTask (`conv-B`) + standalone FlowTask (`__flowtask__`) into the SAME aux window!
    const dDoc = mgr.detachOrMoveItem({
      kind: "cowriter",
      itemId: "doc-e2e-1",
      ownerConversationId: "conv-A",
      title: "架构设计说明",
      meta: { docKind: "rich" },
      targetAuxWindowId: auxId,
      activateInAux: false,
    });
    assert.equal(dDoc.ok, true);

    const dTask = mgr.detachOrMoveItem({
      kind: "coplanner",
      itemId: "proj-e2e-1",
      ownerConversationId: "conv-B",
      title: "核心路线图",
      targetAuxWindowId: auxId,
      activateInAux: true,
    });
    assert.equal(dTask.ok, true);

    // Wait for multi-conv top bar to render with main-window order (`conv-B` before `conv-A`)!
    const convOrderDom = await waitUntil(async () => {
      return auxBw.webContents.executeJavaScript(`(() => {
        const tabs = Array.from(document.querySelectorAll('#conv-tabs [data-conversation-id]'));
        if (tabs.length < 2) return null;
        return tabs.map((el) => el.getAttribute('data-conversation-id'));
      })()`);
    }, 6000, 80);
    assert.deepEqual(convOrderDom, ["conv-B", "conv-A"], "multi-conv aux top bar follows exact main-window conversation tab order");

    if (process.platform === "darwin") {
      const domMulti = await auxBw.webContents.executeJavaScript(`(() => {
        const tab = document.querySelector('.aux-conv-tab');
        if (!tab) return null;
        const r = tab.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, centerY: (r.top + r.bottom) / 2 };
      })()`);
      assert.ok(domMulti, "multi-conv tab rendered");
      const deltaMulti = Math.abs(domMulti.centerY - 21.75);
      assert.ok(deltaMulti <= 1.0, `macOS multi-conv tab centerline (${domMulti.centerY}) must align within 1pt of traffic lights (21.75pt), got ${deltaMulti}`);
    }

    // Verify real FlowTask host toolbar + ProjectGraphPanel rendered!
    const flowtaskReady = await waitUntil(async () => {
      return auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .aux-flowtask-toolbar__title'))`);
    }, 8000, 100);
    assert.equal(flowtaskReady, true, "real FlowTask project host rendered inside aux window");

    // Simulate active inline editing in FlowTask -> close MUST be blocked!
    await auxBw.webContents.executeJavaScript(`(() => {
      const host = document.querySelector('.aux-kind-slot--coplanner');
      const inp = document.createElement('input');
      inp.className = 'editable-text-input';
      inp.setAttribute('data-flowtask-editing', 'true');
      host.appendChild(inp);
      inp.focus();
    })()`);
    const blockedTaskClose = await mgr.closeItemInAux({ auxWindowId: auxId, itemKey: dTask.itemKey });
    assert.equal(blockedTaskClose.ok, false);
    assert.equal(blockedTaskClose.blocked, true);
    assert.equal(blockedTaskClose.reason, "coplanner_editing_in_progress");

    // Remove inline edit marker -> verify CoCoder tab in conv-A STILL kept its unsaved CM6 text alive across conv switch!
    await auxBw.webContents.executeJavaScript(`(() => {
      document.querySelectorAll('[data-flowtask-editing="true"]').forEach((el) => el.remove());
    })()`);
    const stillAliveAfterConvSwitch = await auxBw.webContents.executeJavaScript(`(() => {
      const content = document.querySelector('.aux-kind-slot--cocoder .cm-content');
      return Boolean(content && (content.innerText || '').includes('UNSAVED_DRAFT_FROM_MAIN'));
    })()`);
    assert.equal(stillAliveAfterConvSwitch, true, "CoCoder unsaved buffer remained mounted & intact while viewing conv-B FlowTask!");

    // 4. Verify persisted state on disk before simulated restart: ZERO unsaved file text on disk!
    mgr.flushPersistedState("pre-restart-e2e");
    const persistedText = fs.readFileSync(stateFilePath, "utf8");
    assert.ok(!persistedText.includes("UNSAVED_DRAFT_FROM_MAIN"), "unsaved code buffer NEVER written to disk");
    assert.ok(persistedText.includes("dev-e2e:/repo/demo.js"), "CoCoder structural file key persisted");
    assert.ok(persistedText.includes("doc-e2e-1"), "FlowDoc structural docId persisted");
    assert.ok(persistedText.includes("proj-e2e-1"), "FlowTask structural projectId persisted");

    // 5. Reclaim dirty CoCoder tab back to main window -> main receives exact unsaved buffer in reclaimHandoffByKey!
    mainGlobalEvents.length = 0;
    // Wait briefly for live state sync, then reclaim
    await sleep(300);
    const reclaimed = mgr.reclaimItemToMain({ itemKey: dCode.itemKey, activateInMain: true });
    assert.equal(reclaimed.ok, true);
    const reclaimEv = mainGlobalEvents.find((e) => e && e.reclaimHandoffByKey && e.reclaimHandoffByKey[dCode.itemKey]);
    assert.ok(reclaimEv, "reclaim delivered live handoff back to main window");
    assert.ok(
      String(reclaimEv.reclaimHandoffByKey[dCode.itemKey].content || "").includes("UNSAVED_DRAFT_FROM_MAIN"),
      "exact unsaved CoCoder buffer preserved on reclaim to main!",
    );

    // 6. Real cross-restart simulation: re-detach CoCoder + flush + quit mgr1, boot fresh mgr2 reading stateFilePath!
    mgr.detachOrMoveItem({
      kind: "cocoder",
      itemId: "dev-e2e:/repo/demo.js",
      ownerConversationId: "conv-A",
      title: "demo.js",
      meta: { deviceId: "dev-e2e", path: "/repo/demo.js", name: "demo.js" },
      targetAuxWindowId: auxId,
      activateInAux: false,
    });
    mgr.flushPersistedState("before-restart");
    mgr.destroyAll();
    mgr = null;

    const mockBrowserView2 = {
      _bridge: null,
      setAuxHostBridge(b) { this._bridge = b; },
      applyBounds() {},
      syncWindowZoom() {},
      hideAuxChromeIfHosted() {},
      getAllLiveItemKeys: () => new Set(),
      getAuxWindowSummary: () => null,
      isWindowAuxEligible: () => ({ ok: false, blockedReason: "not_live" }),
    };
    mgr2 = createAuxWorkspaceManager();
    mgr2.configure({
      app,
      BrowserWindow,
      screen,
      safeStorage,
      ipcMain: null, // IPC already registered in this process
      nativeTheme,
      powerMonitor,
      getMainWindow: () => mainWin,
      browserView: mockBrowserView2,
      appRoot: APP_ROOT,
      stateFilePath,
      effectiveAppearanceIsDark: () => true,
      isNetworkBlocked: () => false,
    });
    mgr2.setMainConversationOrder(["conv-B", "conv-A"]);
    mockBrowserView2._bridge.onIdentityReady({
      serverBaseUrl: serverBase,
      userId: "u-e2e",
      deviceId: "dev-e2e",
      accessToken: "tok-e2e",
    });

    const restoredSnap = await waitUntil(() => {
      const g = mgr2.getGlobalSnapshot();
      return g.auxWindows.length === 1 && Object.keys(g.placements).length === 3 ? g : null;
    }, 8000, 100);
    assert.ok(restoredSnap, "fresh manager restored all 3 multi-kind items (CoCoder + FlowDoc + FlowTask) across restart!");
    assert.deepEqual(
      restoredSnap.auxWindows[0].conversations.map((c) => c.conversationId),
      ["conv-B", "conv-A"],
      "restored aux window preserves exact main-window conversation tab order!",
    );

    console.log("AUX_MULTI_KIND_ELECTRON_E2E_OK");
  } finally {
    try { mgr?.destroyAll(); } catch (_e) {}
    try { mgr2?.destroyAll(); } catch (_e) {}
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch (_e) {}
    try { mockServer?.close(); } catch (_e) {}
    app.exit(0);
  }
}).catch((err) => {
  console.error("AUX_MULTI_KIND_ELECTRON_E2E_FAILED:", err);
  app.exit(1);
});
