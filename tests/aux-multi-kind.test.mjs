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
