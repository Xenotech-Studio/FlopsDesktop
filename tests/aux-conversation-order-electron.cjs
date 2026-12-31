/**
 * Real Electron 45 E2E covering:
 * 1) Main-window conversation tab ordering projection into multiple real aux BrowserWindows
 *    (reverse drag-in, 3-conv subset, real-time reorder via IPC, DOM verification, focus/inner-tab
 *     invariants, security rejection when aux tries to set order, reclaim, account-switch reset,
 *     and delayed main-window load after restart restore).
 * 2) R-B2: Delayed restore MUST recognize a tab already live in the MAIN window and NEVER steal it!
 *
 * Run with:
 *   ./node_modules/.bin/electron tests/aux-conversation-order-electron.cjs \
 *     --user-data-dir=$(mktemp -d /tmp/flops-probe-conv-order-XXXXXX)
 *
 * Zero file deletions; preserves isolated profile.
 */
"use strict";

const { app, BrowserWindow, ipcMain, screen, nativeTheme, powerMonitor, safeStorage } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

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

async function readAuxDomConvOrder(bw) {
  for (let i = 0; i < 40; i += 1) {
    const res = await bw.webContents.executeJavaScript(`(() => {
      const bar = document.getElementById('conv-tabs') || document.querySelector('.aux-conv-tabs');
      if (!bar) return null;
      const els = Array.from(bar.querySelectorAll('[data-conversation-id], [data-conv-id]'));
      return els.map(el => el.getAttribute('data-conversation-id') || el.getAttribute('data-conv-id'));
    })()`);
    if (Array.isArray(res) && res.length > 0) return res;
    await new Promise((r) => setTimeout(r, 40));
  }
  return [];
}

app.whenReady().then(async () => {
  let mockServer = null;
  let auxWorkspace = null;
  let mainWin = null;
  try {
    let authorityMode = "503";
    mockServer = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname.endsWith("/meta")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: u.pathname.split("/")[3] }));
        return;
      }
      if (u.pathname === "/api/cobrowser/restore-authority") {
        if (authorityMode === "503") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "storage temporarily unavailable" }));
          return;
        }
        const cid = u.searchParams.get("conversation_id");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          storage_verified: true,
          shared_tabs: cid === "conv-rb2"
            ? [
                {
                  shared_tab_id: "stab-main-live",
                  conversation_id: "conv-rb2",
                  canonical_url: "https://example.com/in-main",
                  canonical_revision: 1,
                  title: "Live In Main",
                  generation: 1,
                  instances: [{ instance_id: "win-main-aa11", device_id: "dev-order-1" }],
                },
                {
                  shared_tab_id: "stab-aux-only",
                  conversation_id: "conv-rb2",
                  canonical_url: "https://example.com/aux-only",
                  canonical_revision: 1,
                  title: "Aux Only",
                  generation: 1,
                  instances: [{ instance_id: "win-aux-bb22", device_id: "dev-order-1" }],
                },
              ]
            : [
                {
                  shared_tab_id: `stab-${cid}`,
                  conversation_id: cid,
                  canonical_url: `https://example.com/${cid}`,
                  canonical_revision: 1,
                  title: cid,
                  generation: 1,
                  instances: [{ instance_id: `win-${cid}-a1`, device_id: "dev-order-1" }],
                },
              ],
          windows: [],
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
    const serverBase = `http://127.0.0.1:${mockServer.address().port}`;

    for (const ch of ["native-scroll:available", "scroll-perf:available", "browser:presentation-diagnostics-available", "localSettings:hydrate"]) {
      ipcMain.on(ch, (event) => { event.returnValue = ch === "localSettings:hydrate" ? {} : false; });
    }
    mainWin = new BrowserWindow({
      width: 900,
      height: 640,
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../bridge/preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const hostHtml = path.join(profile, "main-host.html");
    fs.writeFileSync(hostHtml, "<!doctype html><title>Main</title>", "utf8");
    await mainWin.loadFile(hostHtml);

    const browserView = require("../main/browserView");
    const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager");
    const { STORAGE_KINDS, buildAuxScopeKey, writeAuxScopeWindows } = require("../main/auxWorkspaceStateStore");

    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: path.resolve(__dirname, "..") });
    const stateFile = path.join(profile, "aux-workspace-state.json");
    auxWorkspace = createAuxWorkspaceManager();
    auxWorkspace.configure({
      app,
      BrowserWindow,
      screen,
      safeStorage,
      ipcMain,
      nativeTheme,
      powerMonitor,
      getMainWindow: () => mainWin,
      ensureMainWindow: () => mainWin,
      browserView,
      appRoot: path.resolve(__dirname, ".."),
      useStaticAuxShell: true,
      fetchFn: fetch,
      stateFilePath: stateFile,
      restoreRetryDelaysMs: [60000],
    });
    auxWorkspace.registerIpcHandlers(ipcMain);

    // Track focus calls on mainWin to prove reorder never steals focus
    let mainFocusCalls = 0;
    const origMainFocus = mainWin.focus.bind(mainWin);
    mainWin.focus = (...args) => {
      mainFocusCalls += 1;
      return origMainFocus(...args);
    };

    // Identify account A
    await browserView.execCommand("env.identify", {
      executorId: "dev-order-1",
      serverBaseUrl: serverBase,
      accessToken: "tok-a",
      userId: "user-order-a",
    });

    // --- PART 1: Main-window conversation tab ordering via REAL preload IPC + real aux BrowserWindows ---
    // Main window sets order [conv-D, conv-C, conv-E, conv-A, conv-B] via real preload API
    const titleSyncRes = await mainWin.webContents.executeJavaScript(`
      window.flopsCore.auxWorkspace.setConversationTitles({
        "conv-A": "对话 A",
        "conv-B": "对话 B",
        "conv-C": "对话 C",
        "conv-D": "对话 D",
        "conv-E": "对话 E",
        __mainConvOrder__: ["conv-D", "conv-C", "conv-E", "conv-A", "conv-B"]
      })
    `);
    assert.equal(titleSyncRes.ok, true);

    // Open pages in reverse order B -> A -> C and detach into aux1, and A -> C into aux2
    let openSeq = 0;
    const openPage = async (cid, url) => {
      openSeq += 1;
      const r = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: `stab-ord-${openSeq}`,
          instanceId: `stab-ord-${openSeq}:inst-${openSeq}`,
          generation: 1,
          canonicalRevision: 1,
          url,
          ownerConversationId: cid,
          activate: false,
        },
        { origin: "user", conversationId: cid },
      );
      assert.equal(r?.ok, true, `sharedtab.open failed for ${cid}`);
      return r.id;
    };
    const widB = await openPage("conv-B", "data:text/html,<title>B</title>");
    const widA1 = await openPage("conv-A", "data:text/html,<title>A1</title>");
    const widA2 = await openPage("conv-A", "data:text/html,<title>A2</title>");
    const widC = await openPage("conv-C", "data:text/html,<title>C</title>");

    const d1 = await auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: widB, ownerConversationId: "conv-B", activateWindow: false });
    assert.equal(d1.ok, true);
    const aux1 = d1.auxWindowId;
    await auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: widA1, ownerConversationId: "conv-A", targetAuxWindowId: aux1, activateWindow: false });
    await auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: widA2, ownerConversationId: "conv-A", targetAuxWindowId: aux1, activateWindow: false });
    await auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: widC, ownerConversationId: "conv-C", targetAuxWindowId: aux1, activateWindow: false });

    // Second aux window with {A, C}
    const widA3 = await openPage("conv-A", "data:text/html,<title>A3</title>");
    const widC2 = await openPage("conv-C", "data:text/html,<title>C2</title>");
    const d2 = await auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: widA3, ownerConversationId: "conv-A", activateWindow: false });
    assert.equal(d2.ok, true);
    const aux2 = d2.auxWindowId;
    await auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: widC2, ownerConversationId: "conv-C", targetAuxWindowId: aux2, activateWindow: false });

    const bw1 = auxWorkspace.getHostBrowserWindow(aux1);
    const bw2 = auxWorkspace.getHostBrowserWindow(aux2);
    assert.ok(bw1 && bw2);

    // Wait for real aux DOM to reflect [C, A, B] and [C, A]
    assert.deepEqual(await readAuxDomConvOrder(bw1), ["conv-C", "conv-A", "conv-B"], "aux1 DOM must follow main subsequence [C, A, B]");
    assert.deepEqual(await readAuxDomConvOrder(bw2), ["conv-C", "conv-A"], "aux2 DOM must follow main subsequence [C, A]");

    // Security check: aux window MUST NOT be allowed to inject order or titles!
    const auxInjectOrder = await bw1.webContents.executeJavaScript(`
      (async () => {
        try {
          if (window.flopsAuxWindow?.invokeRaw) return await window.flopsAuxWindow.invokeRaw();
          return "no_raw";
        } catch (e) { return String(e); }
      })()
    `);
    assert.equal(auxInjectOrder, "no_raw", "aux preload must not expose main-only setConversationOrder API");
    // Also verify main-process IPC handler directly rejects non-main sender!
    const fakeAuxEvent = { sender: bw1.webContents };
    const orderHandler = ipcMain._invokeHandlers.get("aux:set-conversation-order");
    const titlesHandler = ipcMain._invokeHandlers.get("aux:set-conversation-titles");
    assert.deepEqual(await orderHandler(fakeAuxEvent, ["conv-B", "conv-A"]), { ok: false, error: "forbidden" });
    assert.deepEqual(await titlesHandler(fakeAuxEvent, { __mainConvOrder__: ["conv-B", "conv-A"] }), { ok: false, error: "forbidden" });

    // Record inner tab order and WebContents IDs before real-time main reorder
    const wcIdBefore = browserView.getAuxWindowSummary(widA1)?.id;
    const focusBefore = mainFocusCalls;

    // Main window reorders top tabs to [conv-B, conv-D, conv-A, conv-C] -> BOTH aux windows update live!
    await mainWin.webContents.executeJavaScript(`
      window.flopsCore.auxWorkspace.setConversationTitles({
        __mainConvOrder__: ["conv-B", "conv-D", "conv-A", "conv-C"]
      })
    `);
    assert.deepEqual(await readAuxDomConvOrder(bw1), ["conv-B", "conv-A", "conv-C"], "aux1 DOM must live-update to [B, A, C]");
    assert.deepEqual(await readAuxDomConvOrder(bw2), ["conv-A", "conv-C"], "aux2 DOM must live-update to [A, C]");
    assert.equal(browserView.getAuxWindowSummary(widA1)?.id, wcIdBefore, "live WebContents identity unchanged");
    assert.equal(mainFocusCalls, focusBefore, "reordering must never steal OS focus");

    // Reclaim conv-A's tabs from aux1 -> [B, C] stays aligned
    auxWorkspace.reclaimItemToMain({ itemKey: `cobrowser:${widA1}`, activateInMain: false });
    auxWorkspace.reclaimItemToMain({ itemKey: `cobrowser:${widA2}`, activateInMain: false });
    assert.deepEqual(await readAuxDomConvOrder(bw1), ["conv-B", "conv-C"]);

    // Account switch resets mainConversationOrder so new account never inherits old order
    auxWorkspace.handleAccountScopeChanged({ authenticated: false, reason: "test-switch" });
    assert.deepEqual(auxWorkspace.__state.getMainConversationOrder(), [], "account switch must clear mainConversationOrder");

    // --- PART 2 (R-B2): Real main-window live tab + delayed retry MUST NOT steal from main window ---
    const rb2Scope = buildAuxScopeKey({
      serverBaseUrl: serverBase,
      userId: "user-rb2",
      deviceId: "dev-order-1",
    });
    writeAuxScopeWindows(stateFile, rb2Scope, [
      {
        slotId: "slot-rb2-1",
        bounds: { x: 100, y: 120, width: 920, height: 680 },
        isMaximized: false,
        zoomFactor: 1,
        convOrder: ["conv-rb2"],
        lastVisibleConvId: "conv-rb2",
        conversations: {
          "conv-rb2": {
            items: [
              {
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.SHARED_V2,
                sharedTabId: "stab-main-live",
                sharedGeneration: 1,
                instanceId: "win-main-aa11",
                itemId: "win-main-aa11",
              },
              {
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.SHARED_V2,
                sharedTabId: "stab-aux-only",
                sharedGeneration: 1,
                instanceId: "win-aux-bb22",
                itemId: "win-aux-bb22",
              },
            ],
            activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-main-live", itemId: "win-main-aa11" },
          },
        },
      },
      {
        slotId: "slot-rb2-only-main",
        bounds: { x: 160, y: 160, width: 900, height: 660 },
        isMaximized: false,
        zoomFactor: 1,
        convOrder: ["conv-rb2"],
        lastVisibleConvId: "conv-rb2",
        conversations: {
          "conv-rb2": {
            items: [
              {
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.SHARED_V2,
                sharedTabId: "stab-main-live",
                sharedGeneration: 1,
                instanceId: "win-main-aa11",
                itemId: "win-main-aa11",
              },
            ],
            activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-main-live", itemId: "win-main-aa11" },
          },
        },
      },
    ], { safeStorage });

    // 1. Initial boot while server returns 503 -> stays pending
    authorityMode = "503";
    await browserView.execCommand("env.identify", {
      executorId: "dev-order-1",
      serverBaseUrl: serverBase,
      accessToken: "tok-rb2",
      userId: "user-rb2",
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(auxWorkspace.getPersistenceStatus().pendingWindowCount, 1, "cross-window dedupe keeps 1 pending window during 503");

    // 2. While offline/503, user opens `stab-main-live` in the MAIN window via real sharedtab.open!
    const liveInMain = await browserView.execCommand(
      "sharedtab.open",
      {
        sharedTabId: "stab-main-live",
        instanceId: "win-main-aa11",
        generation: 1,
        canonicalRevision: 1,
        url: "data:text/html,<title>User Main Active Page</title>",
        ownerConversationId: "conv-rb2",
        activate: true,
      },
      { origin: "user", conversationId: "conv-rb2" },
    );
    assert.equal(liveInMain?.ok, true, "user opened stab-main-live in main window");
    const mainLiveId = liveInMain.id;
    const liveKeys = browserView.getAllLiveItemKeys();
    assert.ok(liveKeys.has(`item_id:${mainLiveId}`), "getAllLiveItemKeys must include main-window live view");
    assert.ok(liveKeys.has("shared_v2:stab-main-live"), "getAllLiveItemKeys must include main-window shared_v2 key");
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${mainLiveId}`], undefined, "stab-main-live lives in MAIN, not aux");

    // Verify defense-in-depth directly: calling materializeRestoredAuxTab for a main-live tab returns skipped=true!
    const stealAttempt = browserView.materializeRestoredAuxTab({
      storageKind: "shared_v2",
      ownerConversationId: "conv-rb2",
      sharedTabId: "stab-main-live",
      sharedGeneration: 1,
      instanceId: "win-main-aa11",
      itemId: "win-main-aa11",
      url: "https://example.com/in-main",
    });
    assert.equal(stealAttempt.ok, false);
    assert.equal(stealAttempt.skipped, true);
    assert.equal(stealAttempt.reason, "already_live_in_main");

    // 3. Server recovers (200 storage_verified=true) -> delayed retry runs!
    authorityMode = "200";
    await auxWorkspace.retryPendingRestore("network-recovered");

    const snapAfterRb2 = auxWorkspace.getGlobalSnapshot();
    assert.equal(
      snapAfterRb2.placements[`cobrowser:${mainLiveId}`],
      undefined,
      "R-B2 CRITICAL: delayed retry MUST NOT steal stab-main-live from main window!",
    );
    assert.equal(
      snapAfterRb2.placements["cobrowser:win-main-aa11"],
      undefined,
      "R-B2 CRITICAL: delayed retry MUST NOT duplicate stab-main-live into aux!",
    );
    assert.ok(
      snapAfterRb2.placements["cobrowser:win-aux-bb22"],
      "stab-aux-only MUST still restore cleanly into aux window!",
    );
    assert.equal(auxWorkspace.getPersistenceStatus().pendingWindowCount, 0, "no stale pending loop left behind");

    console.log("PASS: aux-conversation-order-electron (conv-order DOM/IPC/security + R-B2 main-live non-steal)");
    auxWorkspace.beginAppQuit("test-done");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    app.exit(1);
  } finally {
    try { auxWorkspace?.destroyAll?.(); } catch (_e) {}
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch (_e) {}
    try { mockServer?.close?.(); } catch (_e) {}
  }
});
