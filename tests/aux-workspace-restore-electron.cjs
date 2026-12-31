"use strict";

/**
 * Isolated real Electron 45 E2E verification for Auxiliary Window Restart Restore.
 *
 * Isolation guarantees:
 *  - Uses an isolated `os.tmpdir()` `userData` directory; NEVER touches live user
 *    FlopsDesktop files, real accounts, or running user windows.
 *  - Uses a local loopback HTTP mock server (`127.0.0.1:0`).
 *  - Uses real Electron `BrowserWindow`, `WebContentsView`, `screen`, `createAuxWorkspaceState`,
 *    `auxWorkspaceStateStore`, and `auxWorkspaceRestore`.
 *  - Performs ZERO file/directory deletions (leaves temp dir in os.tmpdir).
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, WebContentsView, screen } = require("electron");

const { createAuxWorkspaceState } = require("../main/auxWorkspaceState");
const store = require("../main/auxWorkspaceStateStore");
const { createAuxWorkspaceSessionController } = require("../main/auxWorkspaceRestore");

const isolatedUserData = fs.mkdtempSync(path.join(os.tmpdir(), "flops-aux-restore-e2e-"));
app.setPath("userData", isolatedUserData);
app.on("window-all-closed", () => {});

const stateFilePath = path.join(isolatedUserData, store.AUX_WORKSPACE_STATE_FILENAME);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function startMockFlopsServer() {
  const conversations = new Map(); // cid -> { alive: true } | { deleted: true }
  const sharedTabsByConv = new Map(); // cid -> row[]
  const legacyWindowsByConv = new Map(); // cid -> row[]
  const apiCalls = [];
  let faultMode = "none"; // "none" | "503" | "401" | "proxy404" | "drop"
  let authoritativeLists = true;
  const convFaultById = new Map(); // per-conversation fault override

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, "http://127.0.0.1");
    apiCalls.push({ method: req.method, path: parsed.pathname, search: parsed.search });

    if (parsed.pathname.startsWith("/page/")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Page ${parsed.pathname}</title></head><body>${parsed.pathname}</body></html>`);
      return;
    }

    const metaMatchForFault = parsed.pathname.match(/^\/api\/conversations\/([^/]+)\/meta$/);
    const reqCid = metaMatchForFault ? decodeURIComponent(metaMatchForFault[1]) : (parsed.searchParams.get("conversation_id") || "");
    const effectiveFault = (reqCid && convFaultById.get(reqCid)) || faultMode;

    if (effectiveFault === "drop") {
      req.socket.destroy();
      return;
    }
    if (effectiveFault === "503") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Service Unavailable" }));
      return;
    }
    if (effectiveFault === "401") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Token expired" }));
      return;
    }
    if (effectiveFault === "proxy404") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Not Found" }));
      return;
    }

    const metaMatch = parsed.pathname.match(/^\/api\/conversations\/([^/]+)\/meta$/);
    if (metaMatch && req.method === "GET") {
      const cid = decodeURIComponent(metaMatch[1]);
      const rec = conversations.get(cid);
      if (!rec || rec.deleted) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Conversation not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: cid, title: rec.title || cid }));
      return;
    }

    if (parsed.pathname === "/api/cobrowser/restore-authority" && req.method === "GET") {
      const cid = parsed.searchParams.get("conversation_id") || "";
      if (!authoritativeLists) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Not Found" }));
        return;
      }
      const sharedRows = sharedTabsByConv.get(cid) || [];
      const winRows = legacyWindowsByConv.get(cid) || [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        storage_verified: true,
        shared_tabs: sharedRows,
        windows: winRows,
      }));
      return;
    }

    if (parsed.pathname === "/api/cobrowser/shared_tabs" || parsed.pathname === "/api/cobrowser/windows") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Legacy list endpoint must NEVER be called by restore!" }));
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        conversations,
        sharedTabsByConv,
        legacyWindowsByConv,
        apiCalls,
        setFaultMode: (m) => { faultMode = m; },
        setAuthoritativeLists: (v) => { authoritativeLists = Boolean(v); },
        setConvFault: (cid, m) => {
          if (!m || m === "none") convFaultById.delete(cid);
          else convFaultById.set(cid, m);
        },
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

/**
 * Minimal real-Electron host harness exercising `auxWorkspaceState` +
 * `auxWorkspaceStateStore` + `auxWorkspaceRestore` with real `BrowserWindow`s
 * and real `WebContentsView`s (1:1 session map mirroring `browserView.js`).
 */
function createElectronAuxHarness({ serverBaseUrl, platform = process.platform }) {
  const state = createAuxWorkspaceState();
  const hostWindows = new Map(); // auxId -> { id, slotId, bw, tracker, zOrder, zoomFactor, closing }
  const liveViews = new Map(); // itemId -> { id, view, sharedTabId, sharedGeneration, instanceId, ownerConversationId, special, metaSyncedAt, url }
  let zOrderCounter = 0;

  function getLiveRuntimeWindows() {
    const out = [];
    for (const [auxId, rec] of hostWindows.entries()) {
      if (rec.closing || !rec.bw || rec.bw.isDestroyed()) continue;
      const snap = state.getAuxWindowSnapshot(auxId);
      if (!snap || snap.conversations.length === 0) continue;
      const geom = rec.tracker?.captureNow() || { bounds: rec.bw.getBounds(), isMaximized: rec.bw.isMaximized() };
      const itemsByConv = {};
      const activeItemKeyByConv = {};
      const globalSnap = state.getGlobalSnapshot();
      for (const conv of snap.conversations) {
        const cid = conv.conversationId;
        activeItemKeyByConv[cid] = conv.activeItemKey;
        const convItems = Object.values(globalSnap.placements)
          .filter((p) => p.hostWindowId === auxId && p.ownerConversationId === cid);
        // Preserve exact per-conv order from state by querying aux snapshot or state
        const ordered = [];
        const rawBucket = state.__debugBucket?.(auxId, cid);
        const list = rawBucket || convItems;
        for (const p of list) {
          const live = liveViews.get(p.itemId) || null;
          ordered.push({ item: p, liveSummary: live });
        }
        itemsByConv[cid] = ordered;
      }
      out.push({
        slotId: rec.slotId,
        auxWindowId: auxId,
        zOrder: rec.zOrder,
        bounds: geom.bounds,
        isMaximized: geom.isMaximized,
        displayWorkArea: geom.displayWorkArea,
        zoomFactor: rec.zoomFactor,
        convOrder: snap.conversations.map((c) => c.conversationId),
        lastVisibleConvId: snap.displayedConversationId,
        itemsByConv,
        activeItemKeyByConv,
      });
    }
    return out;
  }

  // Exact ordered item reader using `state.getAuxWindowSnapshot` by switching or inspecting placements
  // Note: `createAuxWorkspaceState()` keeps exact insertion order in `placements` when populated in order,
  // and `getAuxWindowSnapshot` returns exact `items` for `displayedConversationId`.
  function ensureView({ itemId, ownerConversationId, url, sharedTabId = "", sharedGeneration = 0, instanceId = "", special = "", metaSyncedAt = 0 }) {
    const existing = liveViews.get(itemId);
    if (existing && !existing.view.webContents.isDestroyed()) {
      return { viewRecord: existing, reused: true };
    }
    const view = new WebContentsView({
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const loadTarget = url && /^https?:\/\//i.test(url) ? url : "about:blank";
    void view.webContents.loadURL(loadTarget).catch(() => {});
    const rec = {
      id: itemId,
      view,
      webContentsId: view.webContents.id,
      ownerConversationId,
      sharedTabId,
      sharedGeneration,
      instanceId,
      special,
      metaSyncedAt,
      url: url || store.HOME_URL,
    };
    liveViews.set(itemId, rec);
    return { viewRecord: rec, reused: false };
  }

  function createHostWindow({ auxId, slotId, bounds, isMaximized = false, displayWorkArea = null, zoomFactor = 1 }) {
    const existing = hostWindows.get(auxId);
    if (existing && !existing.bw.isDestroyed()) return existing;

    const bw = new BrowserWindow({
      ...bounds,
      minWidth: store.MIN_AUX_WIDTH,
      minHeight: store.MIN_AUX_HEIGHT,
      show: false,
      ...(platform === "darwin" ? { frame: true, titleBarStyle: "hiddenInset" } : {}),
      ...(platform === "win32" ? { frame: false } : {}),
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    void bw.loadURL("data:text/html,<html><body>aux-shell</body></html>");

    const tracker = store.attachAuxWindowGeometryTracker(bw, {
      initialGeometry: { normalBounds: bounds, isMaximized, displayWorkArea },
      screen,
      onGeometryChanged: () => sessionCtrl.schedulePersist("geometry", 30),
      debounceMs: 30,
      platform,
    });

    const rec = {
      id: auxId,
      slotId: slotId || auxId,
      bw,
      tracker,
      zOrder: ++zOrderCounter,
      zoomFactor,
      closing: false,
    };
    hostWindows.set(auxId, rec);

    if (isMaximized) {
      bw.maximize();
    }

    bw.on("close", () => {
      if (rec.closing || sessionCtrl.isAppQuitting()) return;
      rec.closing = true;
      state.reclaimAuxWindow(auxId);
      hostWindows.delete(auxId);
      tracker.detach();
      sessionCtrl.persistNow("manual-aux-close");
    });

    return rec;
  }

  const sessionCtrl = createAuxWorkspaceSessionController({
    getStateFilePath: () => stateFilePath,
    fetchFn: fetch,
    getScreen: () => screen,
    platform,
    getLiveRuntimeWindows,
    retryDelaysMs: [80, 160],
    materializeAndDockWindow: async ({ winSpec, resolvedGeometry }) => {
      let targetAuxId = "";
      // Check if this slot already exists (partial multi-conv restore merging late conv!)
      for (const [aid, rec] of hostWindows.entries()) {
        if (rec.slotId === winSpec.slotId && !rec.closing && !rec.bw.isDestroyed()) {
          targetAuxId = aid;
          break;
        }
      }

      for (const cid of winSpec.convOrder) {
        const bucket = winSpec.conversations[cid];
        if (!bucket || !Array.isArray(bucket.items)) continue;
        for (const it of bucket.items) {
          const itemId = it.itemId;
          const isLocalNewtab = it.storageKind === store.STORAGE_KINDS.LOCAL_NEWTAB;
          const { viewRecord } = ensureView({
            itemId,
            ownerConversationId: it.ownerConversationId,
            url: it.url,
            sharedTabId: it.sharedTabId || "",
            sharedGeneration: it.sharedGeneration || 0,
            instanceId: it.instanceId || "",
            special: it.isNewtab ? "newtab" : "",
            metaSyncedAt: isLocalNewtab ? 0 : Date.now(),
          });
          const placed = state.placeItemInAux({
            kind: "cobrowser",
            itemId: viewRecord.id,
            ownerConversationId: it.ownerConversationId,
            targetAuxWindowId: targetAuxId,
            url: viewRecord.url,
            activateInAux: false,
          });
          assert.equal(placed.ok, true);
          if (!targetAuxId) targetAuxId = placed.targetAuxWindowId;
        }
        const activeRef = bucket.activeItemRef;
        const activeItem = bucket.items.find((x) => store.itemMatchesRef(x, activeRef)) || bucket.items[0];
        if (activeItem) {
          state.selectInnerTabInAux(targetAuxId, `cobrowser:${activeItem.itemId}`);
        }
      }

      // Restore window's displayed active conversation
      if (winSpec.lastVisibleConvId) {
        const activeBucket = winSpec.conversations[winSpec.lastVisibleConvId];
        const actItem =
          activeBucket?.items.find((x) => store.itemMatchesRef(x, activeBucket.activeItemRef)) ||
          activeBucket?.items?.[0];
        if (actItem) {
          state.selectInnerTabInAux(targetAuxId, `cobrowser:${actItem.itemId}`);
        }
      }

      const hostRec = createHostWindow({
        auxId: targetAuxId,
        slotId: winSpec.slotId,
        bounds: resolvedGeometry.normalBounds || resolvedGeometry.browserWindowBounds,
        isMaximized: resolvedGeometry.isMaximized,
        displayWorkArea: resolvedGeometry.displayWorkArea,
        zoomFactor: winSpec.zoomFactor,
      });

      // Attach active WebContentsView to host window (mirroring browserView.applyBounds)
      const snap = state.getAuxWindowSnapshot(targetAuxId);
      const presentedId = snap?.activeItemKey?.replace(/^cobrowser:/, "") || "";
      const presentedView = liveViews.get(presentedId);
      if (presentedView && !hostRec.bw.isDestroyed()) {
        try {
          hostRec.bw.contentView.addChildView(presentedView.view);
          presentedView.view.setBounds({ x: 0, y: 40, width: 800, height: 600 });
        } catch (_e) {}
      }

      return { ok: true, auxWindowId: targetAuxId };
    },
  });

  function openDetachedTab({ slotId = "", targetAuxId = "", bounds, zoomFactor = 1, tab }) {
    const { viewRecord } = ensureView(tab);
    const placed = state.placeItemInAux({
      kind: "cobrowser",
      itemId: viewRecord.id,
      ownerConversationId: tab.ownerConversationId,
      targetAuxWindowId: targetAuxId,
      url: viewRecord.url,
      activateInAux: true,
    });
    assert.equal(placed.ok, true);
    const rec = createHostWindow({
      auxId: placed.targetAuxWindowId,
      slotId: slotId || placed.targetAuxWindowId,
      bounds,
      zoomFactor,
    });
    sessionCtrl.persistNow("detach");
    return rec;
  }

  async function simulateRealAppQuit() {
    // Matches main.js real-quit sequence:
    // 1) before-quit calls beginAppQuit() FIRST (flushes & freezes writes)
    sessionCtrl.beginAppQuit("before-quit");
    // 2) Electron closes every BrowserWindow (emitting "close" on each!)
    for (const rec of Array.from(hostWindows.values())) {
      if (rec.bw && !rec.bw.isDestroyed()) {
        const closed = new Promise((r) => rec.bw.once("closed", r));
        rec.bw.close();
        await closed;
      }
      rec.tracker?.detach();
    }
    hostWindows.clear();
    // 3) will-quit tears down live WebContentsViews & state
    for (const v of liveViews.values()) {
      try { v.view.webContents.close(); } catch (_e) {}
    }
    liveViews.clear();
    for (const auxId of state.listAuxWindowIds()) {
      state.reclaimAuxWindow(auxId);
    }
    sessionCtrl.dispose();
  }

  async function closeHostManually(auxId) {
    const rec = hostWindows.get(auxId);
    if (!rec) return;
    const closed = new Promise((r) => rec.bw.once("closed", r));
    rec.bw.close();
    await closed;
  }

  function switchAccountTeardown() {
    sessionCtrl.beginAccountScopeTransition("account-switch");
    for (const [auxId, rec] of Array.from(hostWindows.entries())) {
      rec.closing = true;
      rec.tracker?.detach();
      state.reclaimAuxWindow(auxId);
      if (rec.bw && !rec.bw.isDestroyed()) {
        try { rec.bw.destroy(); } catch (_e) {}
      }
    }
    hostWindows.clear();
    sessionCtrl.endAccountScopeTransition();
  }

  return {
    state,
    hostWindows,
    liveViews,
    sessionCtrl,
    ensureView,
    openDetachedTab,
    simulateRealAppQuit,
    closeHostManually,
    switchAccountTeardown,
  };
}

async function main() {
  const srv = await startMockFlopsServer();
  const wa = screen.getPrimaryDisplay().workArea;
  const results = [];

  try {
    const idAlice = { serverBaseUrl: srv.baseUrl, userId: "alice", deviceId: "mac-local", accessToken: "tok-alice" };
    const idBob = { serverBaseUrl: srv.baseUrl, userId: "bob", deviceId: "mac-local", accessToken: "tok-bob" };
    const scopeAlice = store.buildAuxScopeKey(idAlice);
    const scopeBob = store.buildAuxScopeKey(idBob);

    // Seed authoritative server state for Alice
    srv.conversations.set("conv-1", { alive: true, title: "Conv 1" });
    srv.conversations.set("conv-2", { alive: true, title: "Conv 2" });
    srv.conversations.set("conv-deleted", { deleted: true });
    srv.sharedTabsByConv.set("conv-1", [
      {
        shared_tab_id: "stab-1",
        generation: 1,
        canonical_url: `${srv.baseUrl}/page/v1`,
        canonical_revision: 1,
        title: "Tab 1",
        instances: [{ device_id: "mac-local", instance_id: "stab-1:inst-11111111" }],
      },
      {
        shared_tab_id: "stab-2",
        generation: 1,
        canonical_url: `${srv.baseUrl}/page/v2`,
        canonical_revision: 1,
        title: "Tab 2",
        instances: [{ device_id: "mac-local", instance_id: "stab-2:inst-22222222" }],
      },
    ]);
    srv.sharedTabsByConv.set("conv-2", [
      {
        shared_tab_id: "stab-3",
        generation: 1,
        canonical_url: `${srv.baseUrl}/page/c2`,
        canonical_revision: 1,
        title: "Conv2 Tab",
        instances: [{ device_id: "mac-local", instance_id: "stab-3:inst-33333333" }],
      },
    ]);

    // ── Scenario 1 & 2: Multiple windows + bounds/order/active + manual close vs real app quit ──
    {
      const h1 = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      await h1.sessionCtrl.onIdentityReady(idAlice);

      const bounds1 = { x: wa.x + 60, y: wa.y + 50, width: 880, height: 640 };
      const bounds2 = { x: wa.x + 180, y: wa.y + 110, width: 960, height: 700 };
      const boundsClosed = { x: wa.x + 260, y: wa.y + 150, width: 800, height: 600 };

      // Window 1: conv-1 with 2 shared tabs + 1 pure local_newtab (active = stab-2)
      const w1 = h1.openDetachedTab({
        slotId: "slot-w1",
        bounds: bounds1,
        zoomFactor: 1.15,
        tab: {
          itemId: "inst-11111111",
          ownerConversationId: "conv-1",
          url: `${srv.baseUrl}/page/v1`,
          sharedTabId: "stab-1",
          sharedGeneration: 1,
          instanceId: "stab-1:inst-11111111",
        },
      });
      h1.openDetachedTab({
        targetAuxId: w1.id,
        bounds: bounds1,
        tab: {
          itemId: "inst-22222222",
          ownerConversationId: "conv-1",
          url: `${srv.baseUrl}/page/v2`,
          sharedTabId: "stab-2",
          sharedGeneration: 1,
          instanceId: "stab-2:inst-22222222",
        },
      });
      h1.openDetachedTab({
        targetAuxId: w1.id,
        bounds: bounds1,
        tab: {
          itemId: "newtab-aaaabbbbccccdddd",
          ownerConversationId: "conv-1",
          url: store.HOME_URL,
          special: "newtab",
          metaSyncedAt: 0,
        },
      });
      // Select stab-2 as active tab in w1
      h1.state.selectInnerTabInAux(w1.id, "cobrowser:inst-22222222");
      h1.sessionCtrl.persistNow("select-active");

      // Window 2: conv-2 with stab-3 (higher zOrder)
      const w2 = h1.openDetachedTab({
        slotId: "slot-w2",
        bounds: bounds2,
        zoomFactor: 1.25,
        tab: {
          itemId: "inst-33333333",
          ownerConversationId: "conv-2",
          url: `${srv.baseUrl}/page/c2`,
          sharedTabId: "stab-3",
          sharedGeneration: 1,
          instanceId: "stab-3:inst-33333333",
        },
      });

      // Window 3: user manually closes it BEFORE quitting -> must NEVER resurrect!
      const w3 = h1.openDetachedTab({
        slotId: "slot-manually-closed",
        bounds: boundsClosed,
        tab: {
          itemId: "newtab-1111222233334444",
          ownerConversationId: "conv-2",
          url: store.HOME_URL,
          special: "newtab",
          metaSyncedAt: 0,
        },
      });
      assert.equal(h1.hostWindows.size, 3);
      await h1.closeHostManually(w3.id);
      assert.equal(h1.hostWindows.size, 2);

      // Real app quit: bw.close() fires on w1 & w2, MUST NOT erase persisted session!
      await h1.simulateRealAppQuit();

      const savedAfterQuit = store.readAuxScopeWindows(stateFilePath, scopeAlice);
      assert.deepEqual(savedAfterQuit.map((w) => w.slotId), ["slot-w1", "slot-w2"]);

      // Update canonical_url on server while app is shut down to prove honest reload of latest URL!
      srv.sharedTabsByConv.get("conv-1")[1].canonical_url = `${srv.baseUrl}/page/v2-updated`;
      srv.apiCalls.length = 0;

      // Full restart
      const h2 = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      const r2 = await h2.sessionCtrl.onIdentityReady(idAlice);
      assert.equal(r2.ok, true);
      assert.equal(r2.restoredCount, 2);
      assert.equal(h2.hostWindows.size, 2);

      // Verify ZERO write/mutating server endpoints called during restore!
      const mutatingCalls = srv.apiCalls.filter((c) => c.method !== "GET");
      assert.deepEqual(mutatingCalls, [], "restore MUST be strictly read-only (zero POST/DELETE calls)");

      const restoredHosts = Array.from(h2.hostWindows.values()).sort((a, b) => a.zOrder - b.zOrder);
      assert.deepEqual(restoredHosts.map((h) => h.slotId), ["slot-w1", "slot-w2"]);
      assert.deepEqual(restoredHosts[0].bw.getBounds(), bounds1);
      assert.deepEqual(restoredHosts[1].bw.getBounds(), bounds2);
      assert.equal(restoredHosts[0].zoomFactor, 1.15);
      assert.equal(restoredHosts[1].zoomFactor, 1.25);

      const snap1 = h2.state.getAuxWindowSnapshot(restoredHosts[0].id);
      assert.equal(snap1.displayedConversationId, "conv-1");
      assert.equal(snap1.activeItemKey, "cobrowser:inst-22222222");
      assert.deepEqual(
        snap1.items.map((i) => i.itemId),
        ["inst-11111111", "inst-22222222", "newtab-aaaabbbbccccdddd"],
      );
      // Verify updated URL loaded honestly & local_newtab restored as flops://newtab
      assert.equal(h2.liveViews.get("inst-22222222").url, `${srv.baseUrl}/page/v2-updated`);
      assert.equal(h2.liveViews.get("newtab-aaaabbbbccccdddd").url, store.HOME_URL);

      await h2.simulateRealAppQuit();
      results.push("1_quit_restart_multi_window_manual_close_and_local_newtab: PASS");
    }

    // ── Scenario 3: Remote closed ALL synced tabs in w2, PARTIAL in w1 ──
    {
      // On another device: stab-3 (only tab in w2) deleted; stab-2 (active tab in w1) closed on mac-local via instances/close!
      srv.sharedTabsByConv.set("conv-2", []);
      srv.sharedTabsByConv.set("conv-1", [
        {
          shared_tab_id: "stab-1",
          generation: 1,
          canonical_url: `${srv.baseUrl}/page/v1`,
          canonical_revision: 1,
          title: "Tab 1",
          instances: [{ device_id: "mac-local", instance_id: "stab-1:inst-11111111" }],
        },
        {
          shared_tab_id: "stab-2",
          generation: 1,
          canonical_url: `${srv.baseUrl}/page/v2-updated`,
          canonical_revision: 2,
          title: "Tab 2 Remote Only",
          // mac-local instance was closed via /instances/close -> only dev-other remains!
          instances: [{ device_id: "dev-other", instance_id: "stab-2:inst-other" }],
        },
      ]);

      const h3 = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      const r3 = await h3.sessionCtrl.onIdentityReady(idAlice);
      assert.equal(r3.restoredCount, 1);
      assert.deepEqual(r3.prunedWindowSlotIds, ["slot-w2"]);
      assert.equal(h3.hostWindows.size, 1);

      const onlyHost = Array.from(h3.hostWindows.values())[0];
      assert.equal(onlyHost.slotId, "slot-w1");
      const snap = h3.state.getAuxWindowSnapshot(onlyHost.id);
      // stab-2 excluded (instance closed on mac-local); stab-1 + local_newtab survive in exact order!
      assert.deepEqual(snap.items.map((i) => i.itemId), ["inst-11111111", "newtab-aaaabbbbccccdddd"]);
      // Active fell back to left neighbor `inst-11111111`
      assert.equal(snap.activeItemKey, "cobrowser:inst-11111111");

      await h3.simulateRealAppQuit();
      results.push("2_remote_all_closed_and_partial_closed_instance_isolated: PASS");
    }

    // ── Scenario 4: Offline / 503 / 401 / proxy 404 retention -> recovery retry restores cleanly ──
    {
      for (const mode of ["drop", "503", "401", "proxy404"]) {
        srv.setFaultMode(mode);
        const hFail = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
        const rFail = await hFail.sessionCtrl.onIdentityReady(idAlice);
        assert.equal(rFail.restoredCount, 0, `${mode}: must not restore fake window`);
        assert.equal(rFail.pendingCount, 1, `${mode}: must keep pending window`);
        assert.equal(store.readAuxScopeWindows(stateFilePath, scopeAlice).length, 1, `${mode}: must NOT delete disk record`);
        hFail.sessionCtrl.dispose();
      }

      // Now stay in same harness: start offline (503), then recover to 200 -> retry restores!
      srv.setFaultMode("503");
      const hRecover = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      const rOff = await hRecover.sessionCtrl.onIdentityReady(idAlice);
      assert.equal(rOff.pendingCount, 1);
      assert.equal(hRecover.hostWindows.size, 0);

      srv.setFaultMode("none");
      const rBack = await hRecover.sessionCtrl.retryPendingRestore("online");
      assert.equal(rBack.restoredCount, 1);
      assert.equal(rBack.pendingCount, 0);
      assert.equal(hRecover.hostWindows.size, 1);

      // Verify 1:1 reuse if a view already exists before restore (no duplicate WebContentsView)
      const existingWcId = hRecover.liveViews.get("inst-11111111").webContentsId;
      assert.ok(Number.isInteger(existingWcId) && existingWcId > 0);
      const reused = hRecover.ensureView({ itemId: "inst-11111111", ownerConversationId: "conv-1", url: `${srv.baseUrl}/page/v1` });
      assert.equal(reused.reused, true);
      assert.equal(reused.viewRecord.webContentsId, existingWcId);

      // ── Scenario 5: Account switch A -> B -> A isolation ──
      hRecover.switchAccountTeardown();
      assert.equal(hRecover.hostWindows.size, 0);
      // Bob logs in: sees ZERO of Alice's windows
      const rBob = await hRecover.sessionCtrl.onIdentityReady(idBob);
      assert.equal(rBob.restoredCount, 0);
      assert.equal(hRecover.hostWindows.size, 0);
      assert.equal(store.readAuxScopeWindows(stateFilePath, scopeBob).length, 0);
      assert.equal(store.readAuxScopeWindows(stateFilePath, scopeAlice).length, 1);

      // Switch back to Alice in same process: Alice's window restores cleanly!
      hRecover.switchAccountTeardown();
      const rAliceBack = await hRecover.sessionCtrl.onIdentityReady(idAlice);
      assert.equal(rAliceBack.restoredCount, 1);
      assert.equal(hRecover.hostWindows.size, 1);

      await hRecover.simulateRealAppQuit();
      results.push("3_offline_error_retention_retry_1to1_and_account_switch_A_B_A: PASS");
    }

    // ── Scenario 6: Conversation permanently deleted (404 "Conversation not found") prunes even local_newtab ──
    {
      srv.conversations.set("conv-1", { deleted: true });
      const hDel = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      const rDel = await hDel.sessionCtrl.onIdentityReady(idAlice);
      assert.equal(rDel.restoredCount, 0);
      assert.deepEqual(rDel.prunedWindowSlotIds, ["slot-w1"]);
      assert.equal(store.readAuxScopeWindows(stateFilePath, scopeAlice).length, 0);
      hDel.sessionCtrl.dispose();
      results.push("4_deleted_conversation_prunes_synced_and_local_newtab: PASS");
    }

    // ── Scenario 7: Multi-conv window (conv-m1 200 + conv-m2 503 -> late merge into SAME slot) + maximized normalBounds + stale generation + offline detach merge ──
    {
      srv.conversations.set("conv-m1", { alive: true });
      srv.conversations.set("conv-m2", { alive: true });
      srv.conversations.set("conv-m3", { alive: true });
      srv.sharedTabsByConv.set("conv-m1", [
        {
          shared_tab_id: "stab-m1",
          generation: 1,
          canonical_url: `${srv.baseUrl}/page/m1`,
          canonical_revision: 1,
          title: "M1",
          instances: [{ device_id: "mac-local", instance_id: "stab-m1:inst-m1111111" }],
        },
        {
          shared_tab_id: "stab-m1-stale",
          generation: 2, // server bumped generation -> saved gen=1 must NOT restore!
          canonical_url: `${srv.baseUrl}/page/m1-stale`,
          canonical_revision: 1,
          title: "M1 Stale",
          instances: [{ device_id: "mac-local", instance_id: "stab-m1-stale:inst-mstale01" }],
        },
      ]);
      srv.sharedTabsByConv.set("conv-m2", [
        {
          shared_tab_id: "stab-m2",
          generation: 1,
          canonical_url: `${srv.baseUrl}/page/m2`,
          canonical_revision: 1,
          title: "M2",
          instances: [{ device_id: "mac-local", instance_id: "stab-m2:inst-m2222222" }],
        },
      ]);
      srv.sharedTabsByConv.set("conv-m3", [
        {
          shared_tab_id: "stab-m3",
          generation: 1,
          canonical_url: `${srv.baseUrl}/page/m3`,
          canonical_revision: 1,
          title: "M3",
          instances: [{ device_id: "mac-local", instance_id: "stab-m3:inst-m3333333" }],
        },
      ]);

      const normalBounds = { x: wa.x + 90, y: wa.y + 60, width: 840, height: 620 };
      const hMulti = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      await hMulti.sessionCtrl.onIdentityReady(idAlice);
      const wm = hMulti.openDetachedTab({
        slotId: "slot-multi",
        bounds: normalBounds,
        tab: {
          itemId: "inst-m1111111",
          ownerConversationId: "conv-m1",
          url: `${srv.baseUrl}/page/m1`,
          sharedTabId: "stab-m1",
          sharedGeneration: 1,
          instanceId: "stab-m1:inst-m1111111",
        },
      });
      hMulti.openDetachedTab({
        targetAuxId: wm.id,
        bounds: normalBounds,
        tab: {
          itemId: "inst-mstale01",
          ownerConversationId: "conv-m1",
          url: `${srv.baseUrl}/page/m1-stale`,
          sharedTabId: "stab-m1-stale",
          sharedGeneration: 1, // saved as gen=1, server now has gen=2!
          instanceId: "stab-m1-stale:inst-mstale01",
        },
      });
      hMulti.openDetachedTab({
        targetAuxId: wm.id,
        bounds: normalBounds,
        tab: {
          itemId: "inst-m2222222",
          ownerConversationId: "conv-m2",
          url: `${srv.baseUrl}/page/m2`,
          sharedTabId: "stab-m2",
          sharedGeneration: 1,
          instanceId: "stab-m2:inst-m2222222",
        },
      });
      // Maximize wm and wait briefly for tracker capture -> must retain normalBounds!
      wm.bw.maximize();
      await wait(120);
      await hMulti.simulateRealAppQuit();

      const savedMulti = store.readAuxScopeWindows(stateFilePath, scopeAlice);
      assert.equal(savedMulti.length, 1);
      assert.equal(savedMulti[0].isMaximized, true);
      assert.deepEqual(savedMulti[0].bounds, normalBounds);

      // Restart with conv-m2 temporarily returning 503 while conv-m1 returns 200!
      srv.setConvFault("conv-m2", "503");
      const hPart = createElectronAuxHarness({ serverBaseUrl: srv.baseUrl });
      const rPart = await hPart.sessionCtrl.onIdentityReady(idAlice);
      assert.equal(rPart.restoredCount, 1);
      assert.equal(rPart.pendingCount, 1);
      assert.equal(hPart.hostWindows.size, 1);

      const multiHost = Array.from(hPart.hostWindows.values())[0];
      assert.equal(multiHost.slotId, "slot-multi");
      assert.equal(multiHost.bw.isMaximized(), true);
      // Stale generation tab was pruned; conv-m1's stab-m1 restored
      const snapPart = hPart.state.getAuxWindowSnapshot(multiHost.id);
      assert.deepEqual(snapPart.items.map((i) => i.itemId), ["inst-m1111111"]);

      // While conv-m2 is still pending, user detaches a brand-new window for conv-m3 -> MUST NOT clobber pending conv-m2 on disk!
      hPart.openDetachedTab({
        slotId: "slot-new-during-pending",
        bounds: { x: wa.x + 150, y: wa.y + 90, width: 820, height: 600 },
        tab: {
          itemId: "inst-m3333333",
          ownerConversationId: "conv-m3",
          url: `${srv.baseUrl}/page/m3`,
          sharedTabId: "stab-m3",
          sharedGeneration: 1,
          instanceId: "stab-m3:inst-m3333333",
        },
      });
      const diskMidPending = store.readAuxScopeWindows(stateFilePath, scopeAlice);
      const multiOnDisk = diskMidPending.find((w) => w.slotId === "slot-multi");
      assert.ok(multiOnDisk && multiOnDisk.convOrder.includes("conv-m2"), "pending conv-m2 MUST survive user detaching another window");

      // Now conv-m2 recovers to 200 -> merges into the EXACT SAME `slot-multi` aux window (not a duplicate window!)
      srv.setConvFault("conv-m2", "none");
      const rMerge = await hPart.sessionCtrl.retryPendingRestore("conv-m2-recovered");
      assert.equal(rMerge.pendingCount, 0);
      assert.equal(hPart.hostWindows.size, 2, "must still be 2 windows (slot-multi merged + slot-new-during-pending)");
      const snapMerged = hPart.state.getAuxWindowSnapshot(multiHost.id);
      assert.deepEqual(snapMerged.conversations.map((c) => c.conversationId), ["conv-m1", "conv-m2"]);

      await hPart.simulateRealAppQuit();
      results.push("5_multi_conv_partial_503_late_merge_maximized_normalBounds_stale_gen_and_offline_detach: PASS");
    }

    console.log("ALL ELECTRON AUX RESTORE E2E PASSED:\n" + results.join("\n"));
  } finally {
    await srv.close();
  }
}

app.whenReady()
  .then(main)
  .then(() => app.exit(0))
  .catch((err) => {
    console.error("ELECTRON AUX RESTORE E2E FAILED:", err);
    app.exit(1);
  });
