import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import * as Y from "yjs";

const require = createRequire(import.meta.url);
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
const {
  STORAGE_KINDS,
  ITEM_VERDICT,
  STANDALONE_FLOWTASK_CONV_ID,
  buildAuxScopeKey,
  classifyRuntimeItemForPersistence,
  readAuxScopeWindows,
  writeAuxScopeWindows,
  evaluatePersistedItemAuthority,
  reconcilePersistedAuxWindows,
} = require("../main/auxWorkspaceStateStore.js");
const { createAuxWorkspaceSessionController } = require("../main/auxWorkspaceRestore.js");
const {
  isItemHostedInAux,
  filterMainVisibleItemsByKind,
} = await import("../src/components/auxTabDisplayFilter.mjs");
const {
  acquireDocSession,
  exportDocSessionUpdate,
  seedDocSessionUpdate,
  inspectDocSessionSyncState,
  __resetDocSessionPool,
} = await import("../src/flowdoc/cowriterDocSession.js");

function makeMockHarness({ stateFilePath } = {}) {
  const ipcHandlers = new Map();
  const ipcOnHandlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    on: (ch, fn) => ipcOnHandlers.set(ch, fn),
  };

  const mainSent = [];
  const mainWin = {
    _destroyed: false,
    _visible: true,
    _bounds: { x: 0, y: 0, width: 1200, height: 800 },
    isDestroyed() { return this._destroyed; },
    isVisible() { return this._visible; },
    isMinimized() { return false; },
    isMaximized() { return false; },
    isFocused() { return true; },
    getBounds() { return { ...this._bounds }; },
    getContentBounds() { return { ...this._bounds }; },
    show() { this._visible = true; },
    focus() {},
    on() {},
    once() {},
    webContents: {
      mainFrame: { id: "main-frame" },
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      send: (ch, data) => mainSent.push({ ch, data }),
      on() {},
    },
  };

  const auxWins = [];
  class FakeBrowserWindow {
    constructor(opts) {
      this._destroyed = false;
      this._visible = Boolean(opts?.show);
      this._bounds = { x: opts?.x || 100, y: opts?.y || 100, width: opts?.width || 980, height: opts?.height || 720 };
      this._listeners = new Map();
      this._sent = [];
      this.contentView = { children: [], removeChildView() {} };
      this.webContents = {
        mainFrame: { id: `aux-frame-${auxWins.length + 1}` },
        _url: "http://localhost:4000/?auxId=aux#/aux-workspace",
        getURL: () => this.webContents._url,
        isDestroyed: () => this._destroyed,
        getZoomFactor: () => 1,
        setWindowOpenHandler() {},
        setVisualZoomLevelLimits() { return Promise.resolve(); },
        setZoomFactor() {},
        on() {},
        send: (ch, data) => {
          this._sent.push({ ch, data });
          if (typeof this._onSend === "function") this._onSend(ch, data);
        },
      };
      auxWins.push(this);
    }
    on(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, []);
      this._listeners.get(ev).push(fn);
    }
    once(ev, fn) { this.on(ev, fn); }
    removeListener() {}
    removeAllListeners() {}
    emit(ev, ...args) {
      for (const fn of this._listeners.get(ev) || []) fn(...args);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFocused() { return false; }
    getBounds() { return { ...this._bounds }; }
    getContentBounds() { return { ...this._bounds }; }
    setBounds(b) { this._bounds = { ...this._bounds, ...b }; }
    setOpacity() {}
    setBackgroundColor() {}
    show() { this._visible = true; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    destroy() { this._destroyed = true; this._visible = false; }
    loadURL(u) { this.webContents._url = u; return Promise.resolve(); }
    loadFile(f) { this.webContents._url = `file://${f}`; return Promise.resolve(); }
  }

  const browserLive = new Map([
    ["web-1", { id: "web-1", ownerConversationId: "conv-A", title: "Docs Site", url: "https://example.com", live: true, sharedTabId: "stab-1", sharedGeneration: 1 }],
  ]);
  const browserView = {
    isWindowAuxEligible: (wid) => {
      const s = browserLive.get(wid);
      return s ? { ok: true, summary: s } : { ok: false, blockedReason: "not_live" };
    },
    getAuxWindowSummary: (wid) => browserLive.get(wid) || null,
    getAllLiveItemKeys: () => new Set(["shared_v2:stab-1", "item_id:web-1"]),
    applyBounds() {},
    syncWindowZoom() {},
    hideAuxChromeIfHosted() {},
    setAuxHostBridge(bridge) { this._bridge = bridge; },
    closeAuxTab: async (wid) => {
      browserLive.delete(wid);
      browserView._bridge?.onWindowDestroyed?.(wid);
      return { ok: true };
    },
  };

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false },
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }],
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getCursorScreenPoint: () => ({ x: 500, y: 400 }),
    },
    ipcMain,
    getMainWindow: () => mainWin,
    browserView,
    appRoot: path.resolve(process.cwd()),
    stateFilePath: stateFilePath || path.join(os.tmpdir(), `flops-mk-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`),
    isPointOccludedByExternalApp: () => false,
  });
  mgr.registerIpcHandlers(ipcMain);

  const mainEv = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  const auxEvFor = (bw) => ({ sender: bw.webContents, senderFrame: bw.webContents.mainFrame });
  return { mgr, ipcHandlers, ipcOnHandlers, mainWin, mainSent, auxWins, browserView, mainEv, auxEvFor };
}

test("Multi-kind coexistence, same-resource cross-conversation isolation, display filter, and main-window conv order", async () => {
  const { mgr, ipcHandlers, mainEv } = makeMockHarness();
  try {
    await ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      "conv-A": "对话 A",
      "conv-B": "对话 B",
      __mainConvOrder__: ["conv-B", "conv-A"],
      __sessionMeta__: {
        server_base_url: "https://flops.example.test",
        access_token: "tok-1",
        user_id: "u-1",
        device_id: "dev-1",
      },
    });

    // Detach CoBrowser + CoCoder + FlowDoc + FlowTask into the SAME aux window across conv-A & conv-B,
    // including the EXACT SAME file path `dev-1:/repo/app.js` in BOTH conv-A and conv-B!
    const dWeb = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "cobrowser",
      itemId: "web-1",
      ownerConversationId: "conv-A",
    });
    assert.equal(dWeb.ok, true);
    const auxId = dWeb.auxWindowId;

    const dCodeA = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "cocoder",
      itemId: "dev-1:/repo/app.js",
      ownerConversationId: "conv-A",
      title: "app.js",
      meta: { deviceId: "dev-1", path: "/repo/app.js", safeMode: true },
      handoffState: { kind: "cocoder", content: "console.log('unsaved A');", dirty: true, safeMode: true, selection: { anchor: 5, head: 5 }, scrollTop: 42 },
      targetAuxWindowId: auxId,
    });
    assert.equal(dCodeA.ok, true);
    assert.equal(dCodeA.itemKey, "cocoder:conv-A::dev-1:/repo/app.js");

    const dCodeB = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "cocoder",
      itemId: "dev-1:/repo/app.js",
      ownerConversationId: "conv-B",
      title: "app.js",
      meta: { deviceId: "dev-1", path: "/repo/app.js" },
      targetAuxWindowId: auxId,
    });
    assert.equal(dCodeB.ok, true);
    assert.equal(dCodeB.itemKey, "cocoder:conv-B::dev-1:/repo/app.js");

    const dDocA = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "cowriter",
      itemId: "doc-spec-1",
      ownerConversationId: "conv-A",
      title: "设计文档",
      meta: { docKind: "rich" },
      targetAuxWindowId: auxId,
    });
    assert.equal(dDocA.ok, true);

    const dTaskB = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "coplanner",
      itemId: "proj-42",
      ownerConversationId: "conv-B",
      title: "Q4 Roadmap",
      targetAuxWindowId: auxId,
    });
    assert.equal(dTaskB.ok, true);

    const dStandaloneTask = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "coplanner",
      itemId: "proj-99",
      ownerConversationId: STANDALONE_FLOWTASK_CONV_ID,
      title: "Standalone FlowTask",
      targetAuxWindowId: auxId,
    });
    assert.equal(dStandaloneTask.ok, true);

    // Top conversation order MUST match main window (`conv-B` before `conv-A`, plus unknown `__flowtask__` stably after)
    const auxSnap = mgr.getAuxWindowSnapshot(auxId);
    assert.deepEqual(
      auxSnap.conversations.map((c) => c.conversationId),
      ["conv-B", "conv-A", STANDALONE_FLOWTASK_CONV_ID],
    );
    assert.equal(auxSnap.showConversationBar, true);
    assert.equal(auxSnap.allHostedItemKeys.length, 6);

    // Display-layer filter MUST isolate by ownerConversationId:
    // Reclaim conv-B's app.js -> conv-A's app.js stays hidden in conv-A, while conv-B sees its app.js again!
    await ipcHandlers.get("aux:reclaim-item")(mainEv, { itemKey: dCodeB.itemKey, activateInMain: false });
    const placements = mgr.getGlobalSnapshot().placements;
    assert.equal(isItemHostedInAux(placements, "cocoder", "dev-1:/repo/app.js", "conv-A"), true);
    assert.equal(isItemHostedInAux(placements, "cocoder", "dev-1:/repo/app.js", "conv-B"), false);
    const visConvA = filterMainVisibleItemsByKind({
      items: [{ key: "dev-1:/repo/app.js" }, { key: "dev-1:/repo/other.js" }],
      kind: "cocoder",
      getItemId: (f) => f.key,
      placements,
      ownerConversationId: "conv-A",
    });
    assert.deepEqual(visConvA.visible.map((f) => f.key), ["dev-1:/repo/other.js"]);
    const visConvB = filterMainVisibleItemsByKind({
      items: [{ key: "dev-1:/repo/app.js" }],
      kind: "cocoder",
      getItemId: (f) => f.key,
      placements,
      ownerConversationId: "conv-B",
    });
    assert.deepEqual(visConvB.visible.map((f) => f.key), ["dev-1:/repo/app.js"]);
  } finally {
    mgr.destroyAll();
  }
});

test("Unsafe subtypes & active editing/unsaved states are explicitly blocked (never faked!)", async () => {
  const { mgr, ipcHandlers, mainEv } = makeMockHarness();
  try {
    const blockedCases = [
      { kind: "cocoder", itemId: "term:dev-1:t1", ownerConversationId: "conv-A", expectedReason: "cocoder_special_tab_not_supported" },
      { kind: "cocoder", itemId: "git:dev-1:/repo", ownerConversationId: "conv-A", expectedReason: "cocoder_special_tab_not_supported" },
      { kind: "cocoder", itemId: "lens:dev-1:/repo", ownerConversationId: "conv-A", expectedReason: "cocoder_special_tab_not_supported" },
      { kind: "cocoder", itemId: "performance:dev-1:", ownerConversationId: "conv-A", expectedReason: "cocoder_special_tab_not_supported" },
      { kind: "cocoder", itemId: "dev-1:/repo/a.js", ownerConversationId: "conv-A", meta: { offlineDirty: true }, expectedReason: "cocoder_offline_dirty_blocked" },
      { kind: "cocoder", itemId: "dev-1:/repo/a.js", ownerConversationId: "conv-A", meta: { extChanged: true }, expectedReason: "cocoder_external_conflict_blocked" },
      { kind: "cowriter", itemId: "draft:stream-1", ownerConversationId: "conv-A", expectedReason: "cowriter_local_draft_not_ready" },
      { kind: "cowriter", itemId: "doc-web-1", ownerConversationId: "conv-A", meta: { docKind: "webpage" }, expectedReason: "cowriter_webpage_iframe_not_supported" },
      { kind: "cowriter", itemId: "doc-modal-1", ownerConversationId: "conv-A", meta: { activeModal: true }, expectedReason: "cowriter_active_modal_blocked" },
      { kind: "coplanner", itemId: "proj-1", ownerConversationId: "conv-A", meta: { editing: true }, expectedReason: "coplanner_editing_in_progress" },
    ];
    for (const c of blockedCases) {
      const res = await ipcHandlers.get("aux:detach-item")(mainEv, c);
      assert.equal(res.ok, false, `expected block for ${c.kind}:${c.itemId}`);
      assert.equal(res.blocked, true);
      assert.equal(res.reason, c.expectedReason);
      assert.ok(String(res.userMessage || "").length > 0, "must return human-readable block reason");
    }
    assert.equal(Object.keys(mgr.getGlobalSnapshot().placements).length, 0);
  } finally {
    mgr.destroyAll();
  }
});

test("Live unsaved handoff, dirty close blocking, clean close sync, window-close reclaim, and logout wipe", async () => {
  const { mgr, ipcHandlers, ipcOnHandlers, auxWins, mainSent, mainEv, auxEvFor } = makeMockHarness();
  try {
    await ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      "conv-A": "对话 A",
      __sessionMeta__: {
        server_base_url: "https://flops.example.test",
        access_token: "secret-tok",
        user_id: "u-1",
        device_id: "dev-1",
      },
    });

    const d1 = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "cocoder",
      itemId: "dev-1:/repo/main.py",
      ownerConversationId: "conv-A",
      title: "main.py",
      meta: { safeMode: true },
      handoffState: { kind: "cocoder", content: "print('draft-v1')\n", dirty: true, safeMode: true, selection: { anchor: 6, head: 6 }, scrollTop: 18 },
    });
    assert.equal(d1.ok, true);
    const auxBw = auxWins[0];
    const auxEv = auxEvFor(auxBw);

    // Boot aux shell with supportsMultiKindHosts: true
    const readyRes = await ipcHandlers.get("aux:ready")(auxEv, { supportsViewportStill: true, supportsMultiKindHosts: true });
    assert.equal(readyRes.ok, true);
    assert.equal(readyRes.session?.access_token, "secret-tok");

    // Target aux window consumes exact unsaved buffer handoff
    const consumed = await ipcHandlers.get("aux:consume-item-handoff")(auxEv, { itemKey: d1.itemKey });
    assert.equal(consumed.ok, true);
    assert.equal(consumed.handoff?.content, "print('draft-v1')\n");
    assert.equal(consumed.handoff?.dirty, true);

    // Simulate user typing more unsaved edits inside aux window
    await ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: d1.itemKey,
      dirty: true,
      handoffSnapshot: { kind: "cocoder", content: "print('draft-v2-from-aux')\n", dirty: true, safeMode: true, selection: { anchor: 12, head: 12 }, scrollTop: 24 },
    });

    // Wire mock aux RPC responses for before-close & export-handoff
    let allowClose = false;
    auxBw._onSend = (ch, data) => {
      if (ch === "aux:before-close-item") {
        ipcOnHandlers.get("aux:before-close-item-result")(auxEv, {
          reqId: data.reqId,
          result: allowClose
            ? { ok: true }
            : { ok: false, blocked: true, reason: "unsaved_changes_safe_mode", userMessage: "未保存改动已阻止关闭" },
        });
      } else if (ch === "aux:export-item-handoff") {
        ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: {
            ok: true,
            handoff: { kind: "cocoder", content: "print('draft-v3-latest')\n", dirty: true, safeMode: true },
          },
        });
      }
    };

    // Closing dirty safeMode file MUST be blocked!
    const blockedClose = await ipcHandlers.get("aux:close-item")(auxEv, { itemKey: d1.itemKey });
    assert.equal(blockedClose.ok, false);
    assert.equal(blockedClose.blocked, true);
    assert.equal(blockedClose.reason, "unsaved_changes_safe_mode");
    assert.ok(mgr.getGlobalSnapshot().placements[d1.itemKey], "dirty file preserved in aux");

    // Reclaim to main MUST carry the freshest exported unsaved buffer in reclaimHandoffByKey!
    mainSent.length = 0;
    const reclaimed = await ipcHandlers.get("aux:reclaim-item")(auxEv, { itemKey: d1.itemKey, activateInMain: true });
    assert.equal(reclaimed.ok, true);
    const globalMsg = mainSent.find((m) => m.ch === "aux:global-state" && m.data?.reclaimHandoffByKey);
    assert.ok(globalMsg, "main window received reclaimHandoffByKey");
    assert.equal(globalMsg.data.reclaimHandoffByKey[d1.itemKey]?.content, "print('draft-v3-latest')\n");

    // Detach FlowDoc + FlowTask and verify clean close notifies main via closedAuxItems
    const dDoc = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "cowriter",
      itemId: "doc-clean-1",
      ownerConversationId: "conv-A",
      title: "Clean Doc",
      meta: { docKind: "rich" },
    });
    const auxBw2 = auxWins[1];
    const auxEv2 = auxEvFor(auxBw2);
    await ipcHandlers.get("aux:ready")(auxEv2, { supportsMultiKindHosts: true });
    allowClose = true;
    auxBw2._onSend = (ch, data) => {
      if (ch === "aux:before-close-item") {
        ipcOnHandlers.get("aux:before-close-item-result")(auxEv2, { reqId: data.reqId, result: { ok: true } });
      }
    };
    mainSent.length = 0;
    const closedDoc = await ipcHandlers.get("aux:close-item")(auxEv2, { itemKey: dDoc.itemKey });
    assert.equal(closedDoc.ok, true);
    const closedMsg = mainSent.find((m) => m.ch === "aux:global-state" && Array.isArray(m.data?.closedAuxItems));
    assert.ok(closedMsg);
    assert.equal(closedMsg.data.closedAuxItems[0].itemId, "doc-clean-1");

    // Detach standalone FlowTask and verify account logout clears session & reclaims it!
    const dTask = await ipcHandlers.get("aux:detach-item")(mainEv, {
      kind: "coplanner",
      itemId: "proj-secret",
      ownerConversationId: STANDALONE_FLOWTASK_CONV_ID,
      title: "Private Project",
    });
    assert.equal(dTask.ok, true);
    await ipcHandlers.get("aux:reset-for-account-change")(mainEv, { reason: "logout" });
    assert.equal(Object.keys(mgr.getGlobalSnapshot().placements).length, 0);
  } finally {
    mgr.destroyAll();
  }
});

test("FlowDoc Yjs CRDT session export/seed round-trip preserves unsynced local edits", () => {
  __resetDocSessionPool();
  const s1 = acquireDocSession("doc-crdt-1\0conv-A", "", () => null);
  s1.ydoc.getText("content").insert(0, "unsynced local paragraph");
  const exported = exportDocSessionUpdate("doc-crdt-1", "conv-A");
  assert.ok(exported && exported.updateBase64.length > 0);

  // Simulate separate BrowserWindow renderer process (fresh Yjs pool)
  __resetDocSessionPool();
  const seeded = seedDocSessionUpdate("doc-crdt-1", "conv-A", exported.updateBase64);
  assert.equal(seeded, true);
  const s2 = acquireDocSession("doc-crdt-1\0conv-A", "", () => null);
  assert.equal(s2.ydoc.getText("content").toString(), "unsynced local paragraph");
  const syncSt = inspectDocSessionSyncState("doc-crdt-1", "conv-A");
  assert.equal(syncSt.hasSession, true);
  __resetDocSessionPool();
});

test("Persistence & restart restore across CoCoder + FlowDoc + FlowTask + standalone FlowTask (zero content on disk)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mk-store-"));
  const statePath = path.join(tmpDir, "aux-workspace-state.json");
  try {
    const scopeKey = buildAuxScopeKey({
      serverBaseUrl: "https://flops.example.test",
      userId: "u-1",
      deviceId: "dev-1",
    });

    const wRes = writeAuxScopeWindows(statePath, scopeKey, [
      {
        slotId: "slot-mk-1",
        bounds: { x: 140, y: 120, width: 1020, height: 740 },
        isMaximized: false,
        zoomFactor: 1,
        convOrder: ["conv-A", STANDALONE_FLOWTASK_CONV_ID],
        lastVisibleConvId: "conv-A",
        conversations: {
          "conv-A": {
            activeItemRef: { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, itemId: "doc-live" },
            items: [
              { kind: "cocoder", storageKind: STORAGE_KINDS.COCODER_FILE, ownerConversationId: "conv-A", itemId: "dev-1:/repo/live.js", deviceId: "dev-1", filePath: "/repo/live.js", title: "live.js" },
              { kind: "cocoder", storageKind: STORAGE_KINDS.COCODER_FILE, ownerConversationId: "conv-A", itemId: "dev-1:/repo/closed.js", deviceId: "dev-1", filePath: "/repo/closed.js", title: "closed.js" },
              { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-A", itemId: "doc-live", docKind: "rich", title: "Live Doc" },
              { kind: "coplanner", storageKind: STORAGE_KINDS.COPLANNER_PROJECT, ownerConversationId: "conv-A", itemId: "proj-live", title: "Live Proj" },
            ],
          },
          [STANDALONE_FLOWTASK_CONV_ID]: {
            activeItemRef: { kind: "coplanner", storageKind: STORAGE_KINDS.COPLANNER_PROJECT, itemId: "proj-standalone" },
            items: [
              { kind: "coplanner", storageKind: STORAGE_KINDS.COPLANNER_PROJECT, ownerConversationId: STANDALONE_FLOWTASK_CONV_ID, itemId: "proj-standalone", title: "Old Name" },
            ],
          },
        },
      },
    ]);
    assert.equal(wRes.ok, true);

    const diskText = fs.readFileSync(statePath, "utf8");
    assert.ok(!diskText.includes("unsaved"), "never persists unsaved text");
    const loaded = readAuxScopeWindows(statePath, scopeKey);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].conversations["conv-A"].items.length, 4);

    // Reconcile against authoritative server responses:
    // - conv-A alive with cowriter_layout where closed.js was closed
    // - standalone FlowTask project alive with updated name
    const reconciled = reconcilePersistedAuxWindows({
      persistedWindows: loaded,
      deviceId: "dev-1",
      convChecksById: {
        "conv-A": {
          meta: {
            status: "alive",
            cowriterLayout: {
              cocoder: { open_files: ["dev-1:/repo/live.js"] },
              cowriter: { doc_ids: ["doc-live"] },
              coplanner: { project_ids: ["proj-live"] },
            },
          },
        },
        [STANDALONE_FLOWTASK_CONV_ID]: {
          meta: { status: "alive" },
          flowtaskProjects: {
            status: "ok",
            rows: [{ id: "proj-standalone", name: "Renamed Project" }],
          },
        },
      },
    });

    assert.equal(reconciled.windowsToRestore.length, 1);
    const restoredConvA = reconciled.windowsToRestore[0].conversations["conv-A"];
    assert.deepEqual(restoredConvA.items.map((i) => i.itemId), ["dev-1:/repo/live.js", "doc-live", "proj-live"]);
    assert.equal(restoredConvA.activeItemRef.itemId, "doc-live");
    assert.equal(reconciled.windowsToRestore[0].conversations[STANDALONE_FLOWTASK_CONV_ID].items[0].title, "Renamed Project");

    // Deleted conversation (404) prunes all items cleanly
    const delEval = evaluatePersistedItemAuthority(
      { kind: "cocoder", storageKind: STORAGE_KINDS.COCODER_FILE, ownerConversationId: "conv-dead", itemId: "dev-1:/a.js" },
      { deviceId: "dev-1", convCheck: { meta: { status: "deleted" } } },
    );
    assert.equal(delEval.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);

    // Network outage (unknown) retains intact for retry
    const retryEval = evaluatePersistedItemAuthority(
      { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-net", itemId: "doc-1" },
      { deviceId: "dev-1", convCheck: { meta: { status: "unknown", reason: "timeout" } } },
    );
    assert.equal(retryEval.verdict, ITEM_VERDICT.UNKNOWN_RETRYABLE);

    // End-to-end session controller restart restore with mock HTTP fetch
    const materialized = [];
    const ctrl = createAuxWorkspaceSessionController({
      getStateFilePath: () => statePath,
      fetchFn: async (url) => {
        if (String(url).includes("/api/conversations/conv-A/meta")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: "conv-A",
              cowriter_layout: {
                cocoder: { open_files: ["dev-1:/repo/live.js"] },
                cowriter: { doc_ids: ["doc-live"] },
                coplanner: { project_ids: ["proj-live"] },
              },
            }),
          };
        }
        if (String(url).includes("/api/flowtask/projects")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ projects: [{ id: "proj-standalone", name: "Renamed Project" }] }),
          };
        }
        return { ok: false, status: 404, json: async () => ({ detail: "not found" }) };
      },
      materializeAndDockWindow: async ({ winSpec }) => {
        materialized.push(winSpec);
        return { ok: true };
      },
    });
    const r = await ctrl.onIdentityReady({
      serverBaseUrl: "https://flops.example.test",
      userId: "u-1",
      deviceId: "dev-1",
      accessToken: "tok-1",
    });
    assert.equal(r.ok, true);
    assert.equal(r.restoredCount, 1);
    assert.equal(materialized.length, 1);
    ctrl.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0-1: FlowDoc offline queue transfers across windows, merges concurrent remote edits, and blocks close on flush failure/timeout", async () => {
  __resetDocSessionPool();
  // Create a mock FastapiWSProvider-compatible object to verify real queue transfer & close gating
  const sentFrames = [];
  const makeFakeProvider = (ydoc, { wsOpen = false, flushResult = true, flushDelayMs = 0 } = {}) => {
    const p = {
      ydoc,
      ws: { readyState: wsOpen ? 1 : 3, bufferedAmount: 0 },
      _queue: [],
      _updateCount: 0,
      _isApplyingRemote: false,
      _readOnly: false,
      synced: wsOpen,
      _flushQueue() {
        while (this._queue.length && this.ws.readyState === 1) {
          sentFrames.push(new Uint8Array(this._queue.shift()));
        }
      },
      async flushSnapshot() {
        if (flushDelayMs > 0) await new Promise((r) => setTimeout(r, flushDelayMs));
        return flushResult;
      },
      destroy() {},
    };
    ydoc.on("update", (u) => {
      if (p._isApplyingRemote) return;
      p._updateCount += 1;
      const ab = u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
      if (p.ws.readyState === 1) sentFrames.push(new Uint8Array(ab));
      else p._queue.push(ab);
    });
    return p;
  };

  // Window A: offline edit queued in provider._queue
  const sA = acquireDocSession("doc-offline\0conv-A", "pk-1", (ydoc) => makeFakeProvider(ydoc, { wsOpen: false }));
  sA.ydoc.getText("content").insert(0, "LOCAL_OFFLINE_EDIT ");
  assert.equal(sA.provider._queue.length, 1);
  const exported = exportDocSessionUpdate("doc-offline", "conv-A");
  assert.equal(exported.pendingQueueCount, 1);
  assert.equal(exported.pendingQueueBase64.length, 1);

  // Separate Remote Client B concurrently edited the SAME doc on server!
  const remoteServerDoc = new (await import("yjs")).Doc();
  remoteServerDoc.getText("content").insert(0, "REMOTE_PEER_EDIT");

  // Window B (fresh renderer pool): seed handoff BEFORE provider mounts, then connect WS
  __resetDocSessionPool();
  const seeded = seedDocSessionUpdate("doc-offline", "conv-A", exported.updateBase64, exported.pendingQueueBase64);
  assert.equal(seeded, true);
  let pB = null;
  const sB = acquireDocSession("doc-offline\0conv-A", "pk-2", (ydoc) => {
    pB = makeFakeProvider(ydoc, { wsOpen: false, flushResult: false });
    return pB;
  });
  // Before WS reconnects, pending queue MUST be preserved in pB._queue!
  assert.equal(pB._queue.length, 1);
  assert.equal(inspectDocSessionSyncState("doc-offline", "conv-A").pendingQueueCount, 1);

  // Simulate WS reconnect in Window B -> queued local edit flushes to server and CRDT merges with remote edit!
  pB.ws.readyState = 1;
  pB._flushQueue();
  assert.equal(pB._queue.length, 0);
  assert.equal(sentFrames.length, 1);
  const Y = await import("yjs");
  Y.applyUpdate(remoteServerDoc, sentFrames[0]);
  const mergedOnServer = remoteServerDoc.getText("content").toString();
  assert.ok(mergedOnServer.includes("LOCAL_OFFLINE_EDIT"), `server must receive offline edit, got: ${mergedOnServer}`);
  assert.ok(mergedOnServer.includes("REMOTE_PEER_EDIT"), `server must preserve peer concurrent edit, got: ${mergedOnServer}`);

  // Close safety MUST block when flushSnapshot returns false (HTTP 500 / network error)!
  const { checkCowriterCloseSafety } = await import("../src/lib/auxWorkspaceHandoff.js");
  const blockedFail = await checkCowriterCloseSafety("doc-offline", "conv-A", null);
  assert.equal(blockedFail.ok, false);
  assert.equal(blockedFail.blocked, true);
  assert.equal(blockedFail.reason, "flowdoc_flush_failed");

  // When flushSnapshot succeeds (returns snapshot_id), close is allowed!
  pB.flushSnapshot = async () => "snap-ok-1";
  pB.synced = true;
  const allowed = await checkCowriterCloseSafety("doc-offline", "conv-A", null);
  assert.equal(allowed.ok, true);
  __resetDocSessionPool();
});

test("P0-4: System bw.close(), HTML5 drag-back, and cross-aux transfer run real-time export & block when editing", async () => {
  const { mgr, auxWins, mainWin, mainSent, ipcHandlers, ipcOnHandlers } = makeMockHarness();
  const { makeAuxItemKey } = await import("../src/lib/auxWorkspaceHandoff.js");
  try {
    const d1 = mgr.detachOrMoveItem({
      kind: "coplanner",
      itemId: "proj-live",
      ownerConversationId: "conv-A",
      title: "Project Live",
    });
    assert.equal(d1.ok, true);
    const auxId1 = d1.auxWindowId;
    const bw1 = auxWins[0];
    const itemKey = makeAuxItemKey("coplanner", "proj-live", "conv-A");

    // Also open a second aux window to test cross-aux HTML5 drop gating!
    const d2 = mgr.detachOrMoveItem({
      kind: "coplanner",
      itemId: "proj-other",
      ownerConversationId: "conv-B",
      title: "Project Other",
    });
    assert.equal(d2.ok, true);
    const auxId2 = d2.auxWindowId;
    const bw2 = auxWins[1];
    assert.notEqual(auxId1, auxId2);

    const auxEv1 = { sender: bw1.webContents, senderFrame: bw1.webContents.mainFrame };
    const auxEv2 = { sender: bw2.webContents, senderFrame: bw2.webContents.mainFrame };
    const mainEv = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };

    // Mark aux1 & aux2 as real multi-kind host shells
    ipcHandlers.get("aux:ready")(auxEv1, { supportsMultiKindHosts: true });
    ipcHandlers.get("aux:ready")(auxEv2, { supportsMultiKindHosts: true });

    let exportMode = "block";
    const notifyMessages = [];
    bw1._onSend = (ch, payload) => {
      if (ch === "aux:notify") notifyMessages.push(payload?.message || "");
      if (ch === "aux:export-item-handoff") {
        const replyHandler = ipcOnHandlers.get("aux:export-item-handoff-result");
        setImmediate(() => {
          if (exportMode === "block") {
            replyHandler(auxEv1, {
              reqId: payload.reqId,
              result: { ok: false, blocked: true, reason: "coplanner_editing_in_progress", userMessage: "正在编辑节点" },
            });
          } else {
            replyHandler(auxEv1, {
              reqId: payload.reqId,
              result: { ok: true, handoff: { kind: "coplanner", projectId: "proj-live", selectedTaskId: "task-99" } },
            });
          }
        });
      }
    };

    // 1. Real system red-X bw.emit("close", event) while editing -> MUST preventDefault & NOT destroy!
    let prevented = false;
    bw1.emit("close", { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, "bw.on('close') must preventDefault for multi-kind aux window");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(bw1.isDestroyed(), false, "blocked close must keep aux window alive");
    assert.equal(mgr.getGlobalSnapshot().placements[itemKey]?.hostWindowId, auxId1, "item must remain in aux1");
    assert.ok(notifyMessages.some((m) => m.includes("正在编辑节点")), "aux window must receive block notice");

    // 2. HTML5 reclaim drop on main while editing -> MUST be blocked asynchronously!
    const dragRes1 = ipcHandlers.get("aux:drag-start")(auxEv1, {
      kind: "coplanner",
      itemId: "proj-live",
      ownerConversationId: "conv-A",
      itemKey,
    });
    assert.equal(dragRes1.ok, true);
    const blockedReclaim = await ipcHandlers.get("aux:accept-reclaim-drop")(mainEv, {
      dragId: dragRes1.dragSession.dragId,
    });
    assert.equal(blockedReclaim.ok, false);
    assert.equal(blockedReclaim.blocked, true);
    assert.equal(mgr.getGlobalSnapshot().placements[itemKey]?.hostWindowId, auxId1, "blocked HTML5 reclaim must keep item in aux1");

    // 3. Cross-aux HTML5 drop (aux1 -> aux2) while editing -> MUST be blocked asynchronously!
    const dragRes2 = ipcHandlers.get("aux:drag-start")(auxEv1, {
      kind: "coplanner",
      itemId: "proj-live",
      ownerConversationId: "conv-A",
      itemKey,
    });
    assert.equal(dragRes2.ok, true);
    const blockedCrossAux = await ipcHandlers.get("aux:accept-external-drop")(auxEv2, {
      dragId: dragRes2.dragSession.dragId,
    });
    assert.equal(blockedCrossAux.ok, false);
    assert.equal(blockedCrossAux.blocked, true);
    assert.equal(mgr.getGlobalSnapshot().placements[itemKey]?.hostWindowId, auxId1, "blocked cross-aux drop must keep item in aux1");

    // 4. Editing finishes -> system red-X close now exports fresh real-time handoff & reclaims to main!
    exportMode = "allow";
    let prevented2 = false;
    bw1.emit("close", { preventDefault: () => { prevented2 = true; } });
    assert.equal(prevented2, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(bw1.isDestroyed(), true, "unblocked close must destroy aux window after fresh export");
    assert.equal(mgr.getGlobalSnapshot().placements[itemKey], undefined, "item must be reclaimed to main");
    const lastMainState = [...mainSent].reverse().find((m) => m.ch === "aux:global-state" && m.data?.reclaimHandoffByKey?.[itemKey]);
    assert.ok(lastMainState, "main window must receive fresh real-time reclaimHandoffByKey");
    assert.equal(lastMainState.data.reclaimHandoffByKey[itemKey].selectedTaskId, "task-99");
  } finally {
    mgr.destroyAll();
  }
});

test("P1-5: Restore authority distinguishes server closed-all (empty/popped sub-bucket) vs unknown/missing layout vs deleted FlowTask project", () => {
  // 1. Server explicitly returned cowriter_layout: {} (or active_mode: "default" with sub-buckets popped) -> CONFIRMED_CLOSED!
  const ccClosedAll = evaluatePersistedItemAuthority(
    { kind: "cocoder", storageKind: STORAGE_KINDS.COCODER_FILE, ownerConversationId: "conv-A", itemId: "dev-1:/a.js" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { active_mode: "default" } } } },
  );
  assert.equal(ccClosedAll.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);

  const cwClosedAll = evaluatePersistedItemAuthority(
    { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-A", itemId: "doc-1" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: {} } } },
  );
  assert.equal(cwClosedAll.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);

  const ccRootsRemoved = evaluatePersistedItemAuthority(
    { kind: "cocoder", storageKind: STORAGE_KINDS.COCODER_FILE, ownerConversationId: "conv-A", itemId: "dev-1:/a.js" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { cocoder: { project_ids: [], open_files: ["dev-1:/a.js"] } } } } },
  );
  assert.equal(ccRootsRemoved.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);

  // 2. Legacy /meta response missing `cowriter_layout` key completely -> UNKNOWN_RETRYABLE (never prune!)
  const missingKey = evaluatePersistedItemAuthority(
    { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-A", itemId: "doc-1" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: false, cowriterLayout: null } } },
  );
  assert.equal(missingKey.verdict, ITEM_VERDICT.UNKNOWN_RETRYABLE);

  // 3. Conversation-scoped FlowTask project still in layout, but deleted from /api/flowtask/projects -> CONFIRMED_CLOSED!
  const deletedProj = evaluatePersistedItemAuthority(
    { kind: "coplanner", storageKind: STORAGE_KINDS.COPLANNER_PROJECT, ownerConversationId: "conv-A", itemId: "proj-gone" },
    {
      deviceId: "dev-1",
      convCheck: {
        meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { coplanner: { project_ids: ["proj-gone"] } } },
        flowtaskProjects: { status: "ok", rows: [{ id: "proj-other", name: "Other" }] },
      },
    },
  );
  assert.equal(deletedProj.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);
  assert.equal(deletedProj.reason, "flowtask_project_deleted");
});

test("P1-6: inspectFlowtaskEditingState matches real EditableText (textarea.et-edit), EditableNode (.editable-node textarea), and modals", async () => {
  const { inspectFlowtaskEditingState } = await import("../src/lib/auxWorkspaceHandoff.js");
  const makeFakeEl = (matchedSelectors = []) => ({
    querySelector: (sel) => {
      for (const s of matchedSelectors) {
        if (sel.includes(s)) return { tagName: "TEXTAREA" };
      }
      return null;
    },
    contains: () => false,
  });

  assert.equal(inspectFlowtaskEditingState(makeFakeEl([])).editing, false);
  assert.equal(inspectFlowtaskEditingState(makeFakeEl(["textarea.et-edit"])).editing, true);
  assert.equal(inspectFlowtaskEditingState(makeFakeEl([".editable-node textarea"])).editing, true);
  assert.equal(inspectFlowtaskEditingState(makeFakeEl([".ftc-modal"])).editing, true);
  assert.equal(inspectFlowtaskEditingState(makeFakeEl(['[role="dialog"]'])).editing, true);
});

test("P0-3: CoCoder background keep-alive dirty tab isolation, baseline digest conflict guard, and load-error draft preservation", async () => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="pane">
      <div class="cocoder-view cocoder-view--hidden">
        <div class="cocoder-view-header">
          <div class="cocoder-view-breadcrumb" title="/repo/bg.js">
            <span class="cocoder-view-crumb cocoder-view-crumb--device" title="执行端：MacBook">MacBook</span>
          </div>
          <span class="cocoder-save-indi cocoder-save-indi--dirty">已修改</span>
        </div>
      </div>
      <div class="cocoder-view">
        <div class="cocoder-view-header">
          <div class="cocoder-view-breadcrumb" title="/repo/active.js">
            <span class="cocoder-view-crumb cocoder-view-crumb--device" title="执行端：MacBook">MacBook</span>
          </div>
        </div>
      </div>
      <div class="cocoder-view cocoder-view--hidden">
        <div class="cocoder-view-header">
          <div class="cocoder-view-breadcrumb" title="/repo/err.js"></div>
        </div>
        <div class="cocoder-view-hint cocoder-view-hint--error">读取失败：文件通道 HTTP 500</div>
      </div>
      <div class="cocoder-view cocoder-view--hidden">
        <div class="cocoder-view-header">
          <div class="cocoder-view-breadcrumb" title="/repo/offline.js"></div>
        </div>
        <div class="cocoder-view-hint cocoder-view-hint--offline">执行端已离线，暂时无法读取</div>
      </div>
    </div>
  </body></html>`);
  const pane = dom.window.document.getElementById("pane");
  const {
    findCocoderViewScopeForFile,
    inspectCocoderDomState,
    extractCocoderDomHandoff,
    applyCocoderDomHandoff,
    checkCocoderCloseSafety,
    computeTextDigest,
  } = await import("../src/lib/auxWorkspaceHandoff.js");

  // 1. Background hidden file `/repo/bg.js` is accurately located and seen as dirty (NOT confused with active clean file!)
  const bgScope = findCocoderViewScopeForFile(pane, { deviceId: "dev-1", path: "/repo/bg.js" }, { deviceName: "MacBook" });
  assert.ok(bgScope && bgScope.classList.contains("cocoder-view--hidden"));
  const bgState = inspectCocoderDomState(pane, { safeMode: true, offline: false, file: { deviceId: "dev-1", path: "/repo/bg.js" }, deviceName: "MacBook" });
  assert.equal(bgState.dirty, true);
  // Active clean file `/repo/active.js` is clean!
  const actState = inspectCocoderDomState(pane, { safeMode: true, offline: false, file: { deviceId: "dev-1", path: "/repo/active.js" }, deviceName: "MacBook" });
  assert.equal(actState.dirty, false);

  // 2. Background dirty tab without CM6 view ready MUST fail-closed (never silently hand off dirty: false!)
  const blockedBg = extractCocoderDomHandoff(pane, { safeMode: true, offline: false, file: { deviceId: "dev-1", path: "/repo/bg.js" }, deviceName: "MacBook" });
  assert.equal(blockedBg.ok, false);
  assert.equal(blockedBg.blocked, true);
  assert.equal(blockedBg.reason, "cocoder_dirty_editor_unavailable");

  // 3. Real `.cocoder-view-hint--error` (HTTP 500) & `.cocoder-view-hint--offline` invoke onTimeoutOrError immediately!
  const errResult = await new Promise((resolve) => {
    applyCocoderDomHandoff(
      pane,
      {
        kind: "cocoder",
        deviceId: "dev-1",
        path: "/repo/err.js",
        dirty: true,
        baseContentKnown: true,
        baseContentHash: computeTextDigest("orig"),
        content: "unsaved important draft",
      },
      {
        maxWaitMs: 300,
        onTimeoutOrError: (info) => resolve(info),
        onApplied: (info) => resolve({ wrong: info }),
      },
    );
  });
  assert.equal(errResult.reason, "load_error");
  assert.equal(errResult.handoff.content, "unsaved important draft");

  const offResult = await new Promise((resolve) => {
    applyCocoderDomHandoff(
      pane,
      {
        kind: "cocoder",
        deviceId: "dev-1",
        path: "/repo/offline.js",
        dirty: true,
        baseContentKnown: true,
        baseContentHash: computeTextDigest("orig"),
        content: "unsaved offline draft",
      },
      {
        maxWaitMs: 300,
        onTimeoutOrError: (info) => resolve(info),
        onApplied: (info) => resolve({ wrong: info }),
      },
    );
  });
  assert.equal(offResult.reason, "load_offline");
  assert.equal(offResult.handoff.content, "unsaved offline draft");

  // 4. Pending dirty handoff (still loading / pre-consume) MUST block close immediately!
  const pendingBlock = await checkCocoderCloseSafety(pane, {
    file: { deviceId: "dev-1", path: "/repo/active.js" },
    hasPendingDirtyHandoff: true,
  });
  assert.equal(pendingBlock.ok, false);
  assert.equal(pendingBlock.blocked, true);
  assert.equal(pendingBlock.reason, "pending_dirty_handoff");
});

test("EXP0 + P1-8: Restore authority supports legacy single-slot cowriter_layout AND still prunes closed items", () => {
  const legacyCowriterAlive = evaluatePersistedItemAuthority(
    { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-leg", itemId: "doc-leg-1" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { layout_mode: "cowriter", doc_ids: ["doc-leg-1"] } } } },
  );
  assert.equal(legacyCowriterAlive.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);

  const legacyCowriterClosed = evaluatePersistedItemAuthority(
    { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-leg", itemId: "doc-leg-closed" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { layout_mode: "cowriter", doc_ids: ["doc-leg-1"] } } } },
  );
  assert.equal(legacyCowriterClosed.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);

  const legacyCocoderAlive = evaluatePersistedItemAuthority(
    { kind: "cocoder", storageKind: STORAGE_KINDS.COCODER_FILE, ownerConversationId: "conv-leg", itemId: "dev-1:/repo/a.js" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { layout_mode: "cocoder", project_ids: ["dev-1:/repo"], open_files: ["dev-1:/repo/a.js"] } } } },
  );
  assert.equal(legacyCocoderAlive.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);

  const legacyDefaultClosed = evaluatePersistedItemAuthority(
    { kind: "cowriter", storageKind: STORAGE_KINDS.COWRITER_DOC, ownerConversationId: "conv-leg", itemId: "doc-leg-1" },
    { deviceId: "dev-1", convCheck: { meta: { status: "alive", hasCowriterLayout: true, cowriterLayout: { layout_mode: "default" } } } },
  );
  assert.equal(legacyDefaultClosed.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);
});

test("P0-1 + P1-3 + P1-5: Account-global /api/local_executor/devices status (shared 2-conv, disappeared != online, reconnect, race guard, logout/account wipe)", async () => {
  const http = require("node:http");
  const {
    buildCocoderDeviceStatusSnapshot,
    pickLatestCocoderDeviceStatus,
    resolveCocoderDeviceOffline,
    stashMainReclaimHandoff,
    peekMainReclaimHandoff,
    clearMainReclaimHandoffs,
  } = await import("../src/lib/auxWorkspaceHandoff.js");
  const { cocoderListDevices } = await import("../src/cocoder-ui-core/lib/cocoderFs.js");

  clearMainReclaimHandoffs();
  stashMainReclaimHandoff("cocoder:conv-bg::dev-1:/a.js", {
    kind: "cocoder",
    dirty: true,
    content: "long-lived background unsaved buffer",
  });
  assert.equal(peekMainReclaimHandoff("cocoder:conv-bg::dev-1:/a.js")?.content, "long-lived background unsaved buffer");
  clearMainReclaimHandoffs();
  assert.equal(peekMainReclaimHandoff("cocoder:conv-bg::dev-1:/a.js"), null);

  // 0) Unknown before first load -> NEVER falsely lock!
  const unloadedSnap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: [], devicesLoaded: false });
  assert.equal(unloadedSnap.loaded, false);
  assert.equal(resolveCocoderDeviceOffline("dev-1", unloadedSnap), false);
  assert.equal(resolveCocoderDeviceOffline("dev-1", null), false);

  // Spin up a real isolated local HTTP server serving `/api/local_executor/devices`
  let serverDevices = [
    { device_id: "dev-1", device_name: "MacBook-A", online: false },
    { device_id: "dev-2", device_name: "Linux-B", online: true },
  ];
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/api/local_executor/devices" && req.method === "GET") {
      requestCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ devices: serverDevices }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = { server_base_url: baseUrl, access_token: "tok-dev-test" };

  const { mgr, ipcHandlers, mainEv, auxWins, auxEvFor } = makeMockHarness();
  try {
    const d1 = mgr.detachOrMoveItem({
      kind: "cocoder",
      itemId: "dev-1:/repo/a.js",
      ownerConversationId: "conv-A",
      title: "a.js",
      meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/a.js" },
    });
    assert.equal(d1.ok, true);
    const auxEv = auxEvFor(auxWins[0]);
    ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    // 1) P0-1: Conv A & Conv B share the exact same full `/api/local_executor/devices` list:
    //    dev-1 is offline, dev-2 is online. Even if Conv B only opens dev-2, Conv B's report
    //    is derived strictly from the full list and MUST NEVER unlock dev-1!
    const convADevices = await cocoderListDevices({ session });
    const convASnap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: convADevices, devicesLoaded: true });
    assert.equal(convASnap.loaded, true);
    assert.deepEqual(convASnap.onlineDeviceIds, ["dev-2"]);
    assert.deepEqual(convASnap.offlineDeviceIds, ["dev-1"]);
    assert.equal(resolveCocoderDeviceOffline("dev-1", convASnap), true);
    assert.equal(resolveCocoderDeviceOffline("dev-2", convASnap), false);

    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: {
        server_base_url: baseUrl,
        access_token: "tok-dev-test",
        user_id: "u-1",
        device_id: "dev-local",
        cocoderDeviceStatus: convASnap,
      },
    });
    let auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), true);
    assert.equal(resolveCocoderDeviceOffline("dev-2", auxSession.cocoderDeviceStatus), false);
    assert.deepEqual(auxSession.offlineDeviceIds, ["dev-1"]);

    // Conv B fetches the same full list and reports; dev-1 MUST stay offline!
    const convBDevices = await cocoderListDevices({ session });
    const convBSnap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: convBDevices, devicesLoaded: true });
    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: { cocoderDeviceStatus: convBSnap },
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), true);
    assert.equal(resolveCocoderDeviceOffline("dev-2", auxSession.cocoderDeviceStatus), false);
    assert.deepEqual(auxSession.offlineDeviceIds, ["dev-1"]);

    // 2) P1-3: dev-1 disappears / is unbound from `/api/local_executor/devices`!
    //    MUST remain treated as OFFLINE (never falsely unlocked as online).
    serverDevices = [{ device_id: "dev-2", device_name: "Linux-B", online: true }];
    const afterDisappear = await cocoderListDevices({ session });
    const disappearSnap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: afterDisappear, devicesLoaded: true });
    assert.deepEqual(disappearSnap.onlineDeviceIds, ["dev-2"]);
    assert.deepEqual(disappearSnap.offlineDeviceIds, []);
    assert.equal(resolveCocoderDeviceOffline("dev-1", disappearSnap), true);
    assert.equal(resolveCocoderDeviceOffline("dev-2", disappearSnap), false);

    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: { cocoderDeviceStatus: disappearSnap },
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), true);
    assert.equal(resolveCocoderDeviceOffline("dev-2", auxSession.cocoderDeviceStatus), false);

    // Even when server returns an empty device list (all devices unbound), every device is OFFLINE.
    serverDevices = [];
    const emptyList = await cocoderListDevices({ session });
    const emptySnap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: emptyList, devicesLoaded: true });
    assert.equal(resolveCocoderDeviceOffline("dev-1", emptySnap), true);
    assert.equal(resolveCocoderDeviceOffline("dev-2", emptySnap), true);

    // 3) Offline/Disappeared -> Online reconnect: dev-1 returns with online: true -> UNLOCKS!
    serverDevices = [
      { device_id: "dev-1", device_name: "MacBook-A", online: true },
      { device_id: "dev-2", device_name: "Linux-B", online: true },
    ];
    const reconnectedList = await cocoderListDevices({ session });
    const reconnectedSnap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: reconnectedList, devicesLoaded: true });
    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: { cocoderDeviceStatus: reconnectedSnap },
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), false);
    assert.equal(resolveCocoderDeviceOffline("dev-2", auxSession.cocoderDeviceStatus), false);
    assert.deepEqual(auxSession.offlineDeviceIds, []);

    // 4) Async out-of-order race guard: stale older timestamp AND unloaded snapshot MUST be ignored!
    const staleOfflineSnap = {
      ...convASnap,
      updatedAt: Math.max(1, reconnectedSnap.updatedAt - 5000),
    };
    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: { cocoderDeviceStatus: staleOfflineSnap },
    });
    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: { cocoderDeviceStatus: unloadedSnap },
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), false);

    // pickLatestCocoderDeviceStatus prefers newer loaded snapshot and ignores unloaded/null
    assert.equal(pickLatestCocoderDeviceStatus(unloadedSnap, reconnectedSnap), reconnectedSnap);
    assert.equal(pickLatestCocoderDeviceStatus(staleOfflineSnap, reconnectedSnap), reconnectedSnap);
    assert.equal(pickLatestCocoderDeviceStatus(reconnectedSnap, staleOfflineSnap), reconnectedSnap);

    // 5) Cross-account switch wipes previous account's device status & timestamp watermark
    ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
      __sessionMeta__: {
        server_base_url: baseUrl,
        access_token: "tok-user-2",
        user_id: "u-2",
        device_id: "dev-local",
      },
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(auxSession.user_id, "u-2");
    assert.equal(auxSession.cocoderDeviceStatus, undefined);
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), false);

    // Verify real HTTP calls hit `/api/local_executor/devices`
    assert.ok(requestCount >= 5, `expected >= 5 real /api/local_executor/devices calls, got ${requestCount}`);
  } finally {
    mgr.destroyAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("EXP3 + P0-2: Production createAuxKConvWireGetter enforces { conversation_id }, wraps via RSA-OAEP, and returns null on error/mismatch/pubkey-500", async () => {
  const crypto = require("node:crypto");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const { createAuxKConvWireGetter, clearAuxTransportPubkeyCache } = await import("../src/lib/auxWorkspaceHandoff.js");
  clearAuxTransportPubkeyCache();

  const rawKey = crypto.randomBytes(32);
  const rawB64 = rawKey.toString("base64");
  const receivedPayloads = [];
  let pubkeyStatus = 200;

  const getter = createAuxKConvWireGetter({
    conversationId: "conv-A",
    serverBaseUrl: "https://flops.example.test",
    getConversationKConv: async (payload) => {
      receivedPayloads.push(payload);
      if (!payload || payload.conversation_id !== "conv-A") {
        return { ok: false, status: 400, error: "conversation_id is required" };
      }
      return { ok: true, conversation_id: "conv-A", k_conv_b64: rawB64 };
    },
    getAuthHeaders: () => ({ Authorization: "Bearer tok-1" }),
    fetchFn: async (url) => {
      assert.equal(url, "https://flops.example.test/api/transport/pubkey");
      return {
        ok: pubkeyStatus === 200,
        status: pubkeyStatus,
        json: async () => (pubkeyStatus === 200 ? { pubkey_pem: publicKey } : { detail: "err" }),
      };
    },
  });

  // 1. Valid path: passes `{ conversation_id: "conv-A" }`, returns RSA-OAEP ciphertext (NOT plaintext!)
  const wrapped = await getter();
  assert.deepEqual(receivedPayloads[0], { conversation_id: "conv-A" });
  assert.equal(typeof wrapped, "string");
  assert.notEqual(wrapped, rawB64, "wire header must NEVER be plaintext k_conv_b64");
  const decrypted = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(wrapped, "base64"),
  );
  assert.equal(Buffer.compare(decrypted, rawKey), 0, "decrypted wire key must match exact 32-byte K_conv");

  // 2. Error response object from core -> MUST return null (NEVER return raw error object or "[object Object]")
  const errGetter = createAuxKConvWireGetter({
    conversationId: "conv-A",
    serverBaseUrl: "https://flops.example.test",
    getConversationKConv: async () => ({ ok: false, status: 400, error: "conversation_id is required" }),
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ pubkey_pem: publicKey }) }),
  });
  assert.equal(await errGetter(), null);

  // 3. Mismatched conversation_id -> MUST return null
  const mismatchGetter = createAuxKConvWireGetter({
    conversationId: "conv-A",
    serverBaseUrl: "https://flops.example.test",
    getConversationKConv: async () => ({ ok: true, conversation_id: "conv-OTHER", k_conv_b64: rawB64 }),
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ pubkey_pem: publicKey }) }),
  });
  assert.equal(await mismatchGetter(), null);

  // 4. Pubkey endpoint HTTP 500 -> MUST return null (NEVER fall back to raw k_conv_b64!)
  clearAuxTransportPubkeyCache();
  pubkeyStatus = 500;
  assert.equal(await getter(), null);
  clearAuxTransportPubkeyCache();
});

test("P0-3: ChatConversationPanel CoCoder context menu handler NEVER calls preventDefault/stopPropagation and preserves native CocoderPane menu", () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), "src/components/ChatConversationPanel.jsx"), "utf8");
  const start = src.indexOf("const handleCocoderWrapperContextMenu = useCallback(");
  assert.ok(start > 0, "handleCocoderWrapperContextMenu must exist");
  const body = src.slice(start, start + 1200);
  assert.ok(!body.includes("e.preventDefault()"), "must NEVER preventDefault on CoCoder tab context menu");
  assert.ok(!body.includes("e.stopPropagation()"), "must NEVER stopPropagation on CoCoder tab context menu");
  assert.ok(body.includes(".cocoder-tab-ctx-dropdown[role='menu']"), "must attach portal to native CocoderPane menu");
  assert.ok(body.includes('file.kind !== "file"'), "must not alter context menu for git/lens/performance tabs");
});

test("P0-1 + P0-2 + P1-3 (Real React useCocoderDeviceList hook): two conversations sharing full /api/local_executor/devices + main collapsed (cocoderHasAuxHosted) + disappeared device", async () => {
  const http = require("node:http");
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const ReactMod = await import("react");
  const React = ReactMod.default || ReactMod;
  const { createRoot } = await import("react-dom/client");
  const { act } = ReactMod;
  const { useCocoderDeviceList } = await import("../src/cocoder-ui-core/lib/useCocoderDeviceList.js");
  const {
    buildCocoderDeviceStatusSnapshot,
    resolveCocoderDeviceOffline,
  } = await import("../src/lib/auxWorkspaceHandoff.js");

  let serverDevices = [
    { device_id: "dev-1", device_name: "Mac-A", online: false },
    { device_id: "dev-2", device_name: "Linux-B", online: true },
  ];
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/api/local_executor/devices" && req.method === "GET") {
      hits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ devices: serverDevices }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const { mgr, ipcHandlers, mainEv, auxWins, auxEvFor } = makeMockHarness();
  const root = createRoot(dom.window.document.getElementById("root"));
  const refreshHandles = {};

  function ConvPanelPoller({ id, session, chatLayoutMode, cocoderHasAuxHosted }) {
    const active = chatLayoutMode === "cocoder" || cocoderHasAuxHosted;
    const { devices, devicesLoaded, refresh } = useCocoderDeviceList({ session, active });
    refreshHandles[id] = refresh;
    const lastSigRef = React.useRef("");
    React.useEffect(() => {
      if (!devicesLoaded || !active) return;
      const snap = buildCocoderDeviceStatusSnapshot({ cocoderDevices: devices, devicesLoaded: true });
      if (!snap.loaded || !snap.sig || snap.sig === lastSigRef.current) return;
      lastSigRef.current = snap.sig;
      ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
        __sessionMeta__: { cocoderDeviceStatus: snap },
      });
    }, [devices, devicesLoaded, active]);
    return null;
  }

  try {
    const d1 = mgr.detachOrMoveItem({
      kind: "cocoder",
      itemId: "dev-1:/repo/a.js",
      ownerConversationId: "conv-A",
      title: "a.js",
      meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/a.js" },
    });
    assert.equal(d1.ok, true);
    const auxEv = auxEvFor(auxWins[0]);
    ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    const session = {
      server_base_url: baseUrl,
      access_token: "tok-hook",
      user_id: "u-hook",
      device_id: "dev-local",
    };
    ipcHandlers.get("aux:set-conversation-titles")(mainEv, { __sessionMeta__: session });

    // Mount Conv A (main collapsed to "default" because all files moved to aux -> cocoderHasAuxHosted=true!)
    // AND Conv B (active in "cocoder" opening only dev-2).
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ConvPanelPoller, { id: "conv-A", session, chatLayoutMode: "default", cocoderHasAuxHosted: true }),
          React.createElement(ConvPanelPoller, { id: "conv-B", session, chatLayoutMode: "cocoder", cocoderHasAuxHosted: false }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });

    assert.ok(hits >= 2, `both real useCocoderDeviceList hooks must hit /api/local_executor/devices (got ${hits})`);
    let auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), true, "dev-1 must stay offline despite Conv B");
    assert.equal(resolveCocoderDeviceOffline("dev-2", auxSession.cocoderDeviceStatus), false, "dev-2 must be online");

    // Unmount Conv B; ONLY collapsed Conv A (chatLayoutMode="default", cocoderHasAuxHosted=true) remains!
    // Remove dev-1 from /api/local_executor/devices (disappeared!) -> must stay offline!
    serverDevices = [{ device_id: "dev-2", device_name: "Linux-B", online: true }];
    await act(async () => {
      root.render(
        React.createElement(ConvPanelPoller, { id: "conv-A", session, chatLayoutMode: "default", cocoderHasAuxHosted: true }),
      );
      refreshHandles["conv-A"]();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), true, "disappeared dev-1 must stay offline");

    // Reconnect dev-1 online while main is STILL collapsed in "default" mode -> Conv A's real hook unlocks it!
    serverDevices = [
      { device_id: "dev-1", device_name: "Mac-A", online: true },
      { device_id: "dev-2", device_name: "Linux-B", online: true },
    ];
    await act(async () => {
      refreshHandles["conv-A"]();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    auxSession = ipcHandlers.get("aux:get-session-context")(auxEv).session;
    assert.equal(resolveCocoderDeviceOffline("dev-1", auxSession.cocoderDeviceStatus), false, "collapsed main Conv A must unlock reconnected dev-1");
  } finally {
    await act(async () => {
      root.unmount();
    });
    mgr.destroyAll();
    dom.window.close();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
