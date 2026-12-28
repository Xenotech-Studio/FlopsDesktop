import test from "node:test";
import assert from "node:assert/strict";
import {
  beginPendingSharedSelection,
  canDispatchRemoteCanvasInput,
  createRemoteFrameGate,
  dispatchCobrowserPresentationSwitch,
  matchesLocalSubmittedSelection,
  reconcileIncomingSharedSelection,
  recordSubmittedSelection,
  resolveDisplaySharedSelection,
  resolveRemoteSharedSelection,
  shouldPresentLocalNativeView,
  shouldRunLegacySelectionRestore,
} from "../src/utils/cobrowserTabSwitch.mjs";
import {
  resolveEffectivePresentation,
  sharedTabSelection,
  tabIsSelected,
} from "../src/components/sharedTabLogic.mjs";

test("local presentation switch uses trusted IPC once without touching relay; remote stays on relay", async () => {
  const calls = [];
  const browser = {
    command: async (command, args, conversationId) => {
      calls.push({ transport: "ipc", command, args, conversationId });
      return { ok: true, result: { ok: true, activeId: args.id || "newtab-1" } };
    },
  };
  const relay = async (command, args) => {
    calls.push({ transport: "relay", command, args });
    return { ok: true, activeId: args.id };
  };

  await dispatchCobrowserPresentationSwitch({
    browser,
    conversationId: "conv-1",
    localDeviceId: "mac-local",
    targetDeviceId: "mac-local",
    command: "tab.activate",
    args: { id: "win-b", switchEpoch: "ep-1", switchSeq: 1 },
    relay,
  });
  await dispatchCobrowserPresentationSwitch({
    browser,
    conversationId: "conv-1",
    localDeviceId: "mac-local",
    targetDeviceId: "mac-local",
    command: "sharedtab.default",
    args: { sharedTabId: "sh-home", generation: 1, switchEpoch: "ep-1", switchSeq: 2 },
    relay,
  });
  await dispatchCobrowserPresentationSwitch({
    browser,
    conversationId: "conv-1",
    localDeviceId: "mac-local",
    targetDeviceId: "win-remote",
    command: "tab.activate",
    args: { id: "rem-b", switchEpoch: "ep-1", switchSeq: 3 },
    relay,
  });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].transport, "ipc");
  assert.equal(calls[0].command, "tab.activate");
  assert.equal(calls[1].transport, "ipc");
  assert.equal(calls[1].command, "sharedtab.default");
  assert.equal(calls[2].transport, "relay");
  assert.equal(calls[2].command, "tab.activate");
});

test("presentation switch fast-path strictly rejects non-switch commands (navigate, tab.new, open, reap)", () => {
  for (const forbidden of ["navigate", "tab.new", "sharedtab.open", "sharedtab.reap", "window.reap", "get_state"]) {
    assert.throws(
      () =>
        dispatchCobrowserPresentationSwitch({
          browser: { command: async () => ({ ok: true }) },
          conversationId: "conv-1",
          localDeviceId: "mac-local",
          targetDeviceId: "mac-local",
          command: forbidden,
          args: {},
          relay: async () => ({ ok: true }),
        }),
      /only supports presentation switch commands/,
    );
  }
});

test("rapid clicks A->B->C keep last click immune to delayed SSE/HTTP echo from B and converge when C lands", () => {
  const serverInitial = { shared_tab_id: "sh-A", revision: 5 };
  const pendingB = beginPendingSharedSelection({
    previousPending: null,
    serverSelection: serverInitial,
    sharedTabId: "sh-B",
    intentId: 1,
  });
  const pendingC = beginPendingSharedSelection({
    previousPending: pendingB,
    serverSelection: serverInitial,
    sharedTabId: "sh-C",
    intentId: 2,
  });

  // Display immediately highlights C before any network response returns.
  assert.equal(resolveDisplaySharedSelection(serverInitial, pendingC).shared_tab_id, "sh-C");

  // Delayed SSE echo from superseded click B (rev 6) advances serverSelection
  // for CAS rebasing, but must NOT revert display away from C.
  const afterEchoB = reconcileIncomingSharedSelection({
    serverSelection: serverInitial,
    pendingSelection: pendingC,
    incoming: { shared_tab_id: "sh-B", revision: 6 },
    source: "sse",
  });
  assert.deepEqual(afterEchoB.serverSelection, { shared_tab_id: "sh-B", revision: 6 });
  assert.equal(afterEchoB.pendingSelection?.shared_tab_id, "sh-C");
  assert.equal(resolveDisplaySharedSelection(afterEchoB.serverSelection, afterEchoB.pendingSelection).shared_tab_id, "sh-C");

  // Delayed older poll (rev 5) is also ignored cleanly.
  const afterStalePoll = reconcileIncomingSharedSelection({
    serverSelection: afterEchoB.serverSelection,
    pendingSelection: afterEchoB.pendingSelection,
    incoming: { shared_tab_id: "sh-A", revision: 5 },
    source: "poll",
  });
  assert.equal(afterStalePoll.serverSelection.revision, 6);
  assert.equal(afterStalePoll.pendingSelection?.shared_tab_id, "sh-C");

  // Once C commits on server (rev 7) via SSE or HTTP, pending clears and converges.
  const afterCommitC = reconcileIncomingSharedSelection({
    serverSelection: afterStalePoll.serverSelection,
    pendingSelection: afterStalePoll.pendingSelection,
    incoming: { shared_tab_id: "sh-C", revision: 7 },
    source: "sse",
  });
  assert.deepEqual(afterCommitC.serverSelection, { shared_tab_id: "sh-C", revision: 7 });
  assert.equal(afterCommitC.pendingSelection, null);
  assert.equal(afterCommitC.dismissFollow, true);
  assert.equal(afterCommitC.cancelInFlightLocal, true);
});

test("CAS submission history distinguishes peer takeover (any rev delta) from own superseded click echoes", () => {
  const serverInitial = { shared_tab_id: "sh-A", revision: 1 };
  const pendingB = beginPendingSharedSelection({
    previousPending: null,
    serverSelection: serverInitial,
    sharedTabId: "sh-B",
    intentId: 1,
    convEpoch: 1,
    submittedBaseRevision: 1,
  });

  // 1) Peer jumps to sh-C at rev 5 while local select(sh-B, base=1) is in-flight:
  //    peer MUST take over and cancel stale local select(B) so its 409 never rebases.
  const peerRev5 = reconcileIncomingSharedSelection({
    serverSelection: serverInitial,
    pendingSelection: pendingB,
    incoming: { shared_tab_id: "sh-C", revision: 5 },
    source: "sse",
  });
  assert.deepEqual(peerRev5.serverSelection, { shared_tab_id: "sh-C", revision: 5 });
  assert.equal(peerRev5.pendingSelection, null);
  assert.equal(peerRev5.dismissFollow, true);
  assert.equal(peerRev5.cancelInFlightLocal, true);

  // 2) No hardcoded revision delta: even a peer choice at rev 2 (delta === 1!) on sh-C
  //    was NEVER submitted locally, so it also takes over and cancels local select(B).
  const peerRev2 = reconcileIncomingSharedSelection({
    serverSelection: serverInitial,
    pendingSelection: pendingB,
    incoming: { shared_tab_id: "sh-C", revision: 2 },
    source: "sse",
  });
  assert.deepEqual(peerRev2.serverSelection, { shared_tab_id: "sh-C", revision: 2 });
  assert.equal(peerRev2.pendingSelection, null);
  assert.equal(peerRev2.cancelInFlightLocal, true);

  // 3) Burst B -> C (both submitted against base=1):
  //    - Own echo (sh-B, rev 2) matches exact CAS tuple { sh-B, baseRevision: 1 } -> stays on C!
  //    - Peer jump back to (sh-B, rev 5) does NOT match baseRevision+1 (2 !== 5) -> peer takes over!
  const pendingC = beginPendingSharedSelection({
    previousPending: pendingB,
    serverSelection: serverInitial,
    sharedTabId: "sh-C",
    intentId: 2,
    convEpoch: 1,
    submittedBaseRevision: 1,
  });
  assert.equal(matchesLocalSubmittedSelection(pendingC.submitted, { shared_tab_id: "sh-B", revision: 2 }), true);
  assert.equal(matchesLocalSubmittedSelection(pendingC.submitted, { shared_tab_id: "sh-B", revision: 5 }), false);

  const ownEchoB = reconcileIncomingSharedSelection({
    serverSelection: serverInitial,
    pendingSelection: pendingC,
    incoming: { shared_tab_id: "sh-B", revision: 2 },
    source: "sse",
  });
  assert.equal(ownEchoB.pendingSelection?.shared_tab_id, "sh-C");
  assert.equal(ownEchoB.pendingSelection?.baseRevision, 2);
  assert.equal(ownEchoB.cancelInFlightLocal, false);

  const peerJumpB = reconcileIncomingSharedSelection({
    serverSelection: ownEchoB.serverSelection,
    pendingSelection: ownEchoB.pendingSelection,
    incoming: { shared_tab_id: "sh-B", revision: 5 },
    source: "sse",
  });
  assert.deepEqual(peerJumpB.serverSelection, { shared_tab_id: "sh-B", revision: 5 });
  assert.equal(peerJumpB.pendingSelection, null);
  assert.equal(peerJumpB.cancelInFlightLocal, true);

  // 4) Multi-step 409 rebase history: recording rebased (sh-C, base=2) recognizes
  //    its rev 3 echo while user moved on to sh-D, without letting sh-C pull sh-D back.
  const rebasedPendingC = {
    ...ownEchoB.pendingSelection,
    submitted: recordSubmittedSelection(ownEchoB.pendingSelection.submitted, {
      sharedTabId: "sh-C",
      baseRevision: 2,
    }),
  };
  const pendingD = beginPendingSharedSelection({
    previousPending: rebasedPendingC,
    serverSelection: ownEchoB.serverSelection,
    sharedTabId: "sh-D",
    intentId: 3,
    convEpoch: 1,
    submittedBaseRevision: 2,
  });
  const ownRebasedEchoC = reconcileIncomingSharedSelection({
    serverSelection: ownEchoB.serverSelection,
    pendingSelection: pendingD,
    incoming: { shared_tab_id: "sh-C", revision: 3 },
    source: "sse",
  });
  assert.equal(ownRebasedEchoC.pendingSelection?.shared_tab_id, "sh-D");
  assert.equal(ownRebasedEchoC.pendingSelection?.baseRevision, 3);
  assert.equal(ownRebasedEchoC.cancelInFlightLocal, false);
});

test("stale-rev background poll on previous tab rebases without snapping B -> A, while live SSE or different-tab peer still takes over", () => {
  const prevServer = { shared_tab_id: "sh-A", revision: 1 };
  const pendingB = beginPendingSharedSelection({
    previousPending: null,
    serverSelection: prevServer,
    sharedTabId: "sh-B",
    intentId: 1,
    convEpoch: 1,
    submittedBaseRevision: 1,
  });

  // Background poll (e.g. title update) catches up stale rev on sh-A (the exact
  // previous tab we clicked away from) while POST /select(sh-B, base=1) is in flight:
  // advance serverSelection for 409 rebase WITHOUT snapping back to sh-A!
  const stalePollSamePrev = reconcileIncomingSharedSelection({
    serverSelection: prevServer,
    pendingSelection: pendingB,
    incoming: { shared_tab_id: "sh-A", revision: 2 },
    source: "poll",
  });
  assert.deepEqual(stalePollSamePrev.serverSelection, { shared_tab_id: "sh-A", revision: 2 });
  assert.equal(stalePollSamePrev.pendingSelection?.shared_tab_id, "sh-B");
  assert.equal(stalePollSamePrev.pendingSelection?.baseRevision, 2);
  assert.equal(stalePollSamePrev.cancelInFlightLocal, false);

  // Contrast 1: live SSE for sh-A at rev 2 IS a real peer/selection event -> takes over!
  const liveSsePeerA = reconcileIncomingSharedSelection({
    serverSelection: prevServer,
    pendingSelection: pendingB,
    incoming: { shared_tab_id: "sh-A", revision: 2 },
    source: "sse",
  });
  assert.deepEqual(liveSsePeerA.serverSelection, { shared_tab_id: "sh-A", revision: 2 });
  assert.equal(liveSsePeerA.pendingSelection, null);
  assert.equal(liveSsePeerA.cancelInFlightLocal, true);

  // Contrast 2: even a poll showing a DIFFERENT tab sh-C at rev 2 -> peer takes over!
  const pollDifferentPeerC = reconcileIncomingSharedSelection({
    serverSelection: prevServer,
    pendingSelection: pendingB,
    incoming: { shared_tab_id: "sh-C", revision: 2 },
    source: "poll",
  });
  assert.deepEqual(pollDifferentPeerC.serverSelection, { shared_tab_id: "sh-C", revision: 2 });
  assert.equal(pollDifferentPeerC.pendingSelection, null);
  assert.equal(pollDifferentPeerC.cancelInFlightLocal, true);
});

test("single selection authority gates legacy selectionRestore when shared selection owns presentation, while preserving pure-legacy restore", () => {
  // Blocked while shared metadata is still hydrating.
  assert.equal(shouldRunLegacySelectionRestore({ canFetchSharedTabs: true, sharedTabsReady: false }), false);
  // Blocked whenever shared selection or selectedSharedTab is active.
  assert.equal(shouldRunLegacySelectionRestore({ canFetchSharedTabs: true, sharedTabsReady: true, displaySharedSelectionId: "sh-B" }), false);
  assert.equal(shouldRunLegacySelectionRestore({ canFetchSharedTabs: true, sharedTabsReady: true, selectedSharedTab: { shared_tab_id: "sh-B" } }), false);
  // Blocked during follow-agent presentation or when activeId is a live shared tab.
  assert.equal(shouldRunLegacySelectionRestore({ canFetchSharedTabs: true, sharedTabsReady: true, followPresenting: true }), false);
  assert.equal(
    shouldRunLegacySelectionRestore({
      canFetchSharedTabs: true,
      sharedTabsReady: true,
      tabs: [{ id: "win-B", sharedTabId: "sh-B" }],
      activeId: "win-B",
    }),
    false,
  );
  // Allowed for pure-legacy workspace with no shared selection.
  assert.equal(
    shouldRunLegacySelectionRestore({
      canFetchSharedTabs: true,
      sharedTabsReady: true,
      displaySharedSelectionId: "",
      selectedSharedTab: null,
      followPresenting: false,
      tabs: [{ id: "win-L" }],
      activeId: null,
    }),
    true,
  );
});

test("offline failed local click syncs once on reconnect if cloud unchanged, or yields to genuinely newer peer choice", () => {
  const serverBeforeOffline = { shared_tab_id: "sh-A", revision: 10 };
  const failedLocal = {
    ...beginPendingSharedSelection({
      serverSelection: serverBeforeOffline,
      sharedTabId: "sh-B",
      intentId: 4,
    }),
    status: "failed",
  };

  // Ordinary poll while cloud is still rev 10 does NOT cause infinite retry loops.
  const pollUnchanged = reconcileIncomingSharedSelection({
    serverSelection: serverBeforeOffline,
    pendingSelection: failedLocal,
    incoming: { shared_tab_id: "sh-A", revision: 10 },
    source: "poll",
  });
  assert.equal(pollUnchanged.shouldSyncPending, false);
  assert.equal(pollUnchanged.pendingSelection?.shared_tab_id, "sh-B");

  // Reconnect with unchanged cloud revision triggers one bounded sync of sh-B.
  const reconnectUnchanged = reconcileIncomingSharedSelection({
    serverSelection: serverBeforeOffline,
    pendingSelection: failedLocal,
    incoming: { shared_tab_id: "sh-A", revision: 10 },
    source: "reconnect",
  });
  assert.equal(reconnectUnchanged.shouldSyncPending, true);
  assert.equal(reconnectUnchanged.pendingSelection?.shared_tab_id, "sh-B");

  // Reconnect/SSE where another device moved cloud to rev 11 (sh-Peer) respects peer choice!
  const reconnectPeerMoved = reconcileIncomingSharedSelection({
    serverSelection: serverBeforeOffline,
    pendingSelection: failedLocal,
    incoming: { shared_tab_id: "sh-Peer", revision: 11 },
    source: "reconnect",
  });
  assert.equal(reconnectPeerMoved.pendingSelection, null);
  assert.deepEqual(reconnectPeerMoved.serverSelection, { shared_tab_id: "sh-Peer", revision: 11 });
  assert.equal(reconnectPeerMoved.dismissFollow, true);
  assert.equal(reconnectPeerMoved.shouldSyncPending, false);
});

test("legacy click immediately clears displayed shared selection so highlight never splits from local view when offline", () => {
  const serverSel = { shared_tab_id: "sh-A", revision: 3 };
  const clearingPending = beginPendingSharedSelection({
    serverSelection: serverSel,
    sharedTabId: "",
    intentId: 9,
  });
  const display = resolveDisplaySharedSelection(serverSel, clearingPending);
  assert.equal(display.shared_tab_id, "");
  assert.equal(tabIsSelected({ sharedSelectionId: display.shared_tab_id, sharedTabId: "sh-A" }), false);
  assert.equal(tabIsSelected({ sharedSelectionId: display.shared_tab_id, localId: "win-L", activeId: "win-L", currentDevice: true }), true);
});

test("native local view immediately hides during hibernated shared restore, legacy restore, or remote choice; never covers loading card", () => {
  const sharedB = { shared_tab_id: "sh-B", canonical_url: "https://b.example", instances: [{ device_id: "mac" }] };

  // Hibernated/Memory-Saver released shared tab B: selectedSharedLocalTab is null -> MUST hide old native view!
  assert.equal(
    shouldPresentLocalNativeView({
      paneActive: true,
      isCross: false,
      onScreen: true,
      showingSharedChoice: false,
      selectedSharedTab: sharedB,
      selectedSharedLocalTab: null,
      followPresenting: false,
      legacyRestoring: false,
      activeInternalTab: null,
    }),
    false,
  );

  // Live local shared tab B present -> show native view.
  assert.equal(
    shouldPresentLocalNativeView({
      paneActive: true,
      isCross: false,
      onScreen: true,
      showingSharedChoice: false,
      selectedSharedTab: sharedB,
      selectedSharedLocalTab: { id: "win-B", sharedTabId: "sh-B" },
      followPresenting: false,
      legacyRestoring: false,
      activeInternalTab: null,
    }),
    true,
  );

  // Follow-agent presenting a live local window while global selection is remote-only -> still show native view.
  assert.equal(
    shouldPresentLocalNativeView({
      paneActive: true,
      isCross: false,
      onScreen: true,
      showingSharedChoice: false,
      selectedSharedTab: sharedB,
      selectedSharedLocalTab: null,
      followPresenting: true,
      legacyRestoring: false,
      activeInternalTab: null,
    }),
    true,
  );

  // Sleeping legacy tab restore -> hide old native view while restoring.
  assert.equal(
    shouldPresentLocalNativeView({
      paneActive: true,
      isCross: false,
      onScreen: true,
      showingSharedChoice: false,
      selectedSharedTab: null,
      selectedSharedLocalTab: null,
      followPresenting: false,
      legacyRestoring: true,
      activeInternalTab: null,
    }),
    false,
  );
});

test("remote shared selection activates remote live entity without ever auto-opening a remote-only tab locally", () => {
  const remoteOnly = {
    shared_tab_id: "sh-R2",
    canonical_url: "https://remote2.example",
    instances: [{ device_id: "win-pc", instance_id: "inst-r2" }],
  };

  // When viewing locally (isCross=false), remote-only tab stays choose (preview only, never auto-open).
  assert.deepEqual(sharedTabSelection(remoteOnly, "mac-local", []), { kind: "choose" });
  assert.equal(resolveRemoteSharedSelection(remoteOnly, { isCross: false, crossDeviceId: "", tabs: [] }), null);

  // When explicitly viewing remote win-pc (isCross=true), activates win-pc's live tab.
  assert.deepEqual(
    resolveRemoteSharedSelection(remoteOnly, {
      isCross: true,
      crossDeviceId: "win-pc",
      tabs: [{ id: "rem-2", sharedTabId: "sh-R2" }],
    }),
    { kind: "remote-activate", deviceId: "win-pc", windowId: "rem-2" },
  );

  // When win-pc owns durable instance not yet in live tabs -> remote-pending (still no local auto-open).
  assert.deepEqual(
    resolveRemoteSharedSelection(remoteOnly, { isCross: true, crossDeviceId: "win-pc", tabs: [] }),
    { kind: "remote-pending", deviceId: "win-pc" },
  );
});

test("remote frame gate resets JPEG drawnSeq across tab switches, drops stale in-flight frames, and blocks stale canvas input", () => {
  const gate = createRemoteFrameGate();

  // Remote Tab A draws up to seq 20
  for (let s = 1; s <= 20; s += 1) {
    const res = gate.evaluateFrame({ windowId: "rem-A", seq: s, codec: "jpeg", hasPixels: true });
    assert.equal(res.accept, true);
  }
  assert.equal(gate.drawnSeq, 20);
  assert.equal(canDispatchRemoteCanvasInput({ activeId: "rem-A", frameWindowId: "rem-A", switching: false }), true);

  // User switches to Remote Tab B: stale input blocked immediately!
  gate.beginSwitch({ windowId: "rem-B", sharedTabId: "sh-B" });
  assert.equal(canDispatchRemoteCanvasInput({ activeId: "rem-B", frameWindowId: "rem-A", switching: false }), false);
  assert.equal(canDispatchRemoteCanvasInput({ activeId: "rem-B", frameWindowId: "rem-B", switching: true }), false);

  // Delayed in-flight frame from old Tab A (seq 21) is dropped!
  const staleA = gate.evaluateFrame({ windowId: "rem-A", seq: 21, codec: "jpeg", hasPixels: true });
  assert.equal(staleA.accept, false);
  assert.equal(staleA.staleTarget, true);

  // Verified first frame from Tab B starts at seq 1 (previously dropped behind drawnSeq=20!) -> accepted!
  const firstB = gate.evaluateFrame({ windowId: "rem-B", sharedTabId: "sh-B", seq: 1, codec: "jpeg", hasPixels: true });
  assert.equal(firstB.accept, true);
  assert.equal(firstB.windowChanged, true);
  assert.equal(gate.currentWindowId, "rem-B");
  assert.equal(gate.drawnSeq, 1);

  // Stale input now allowed ONLY once verified frameWindowId matches activeId and switching is done.
  assert.equal(canDispatchRemoteCanvasInput({ activeId: "rem-B", frameWindowId: "rem-B", switching: false }), true);
});

test("follow-agent remains presentation-only while manual takeover dismisses follow immediately without mutating serverSelection", () => {
  const sharedTabs = [
    { shared_tab_id: "sh-A", canonical_url: "https://a.example", instances: [{ device_id: "mac" }] },
    { shared_tab_id: "sh-B", canonical_url: "https://b.example", instances: [{ device_id: "mac" }] },
  ];
  const tabs = [
    { id: "win-A", sharedTabId: "sh-A", url: "https://a.example" },
    { id: "win-B", sharedTabId: "sh-B", url: "https://b.example" },
  ];
  const serverSel = { shared_tab_id: "sh-A", revision: 2 };

  // Agent follows into B without touching serverSel.
  const following = resolveEffectivePresentation({
    activeId: "win-B",
    tabs,
    sharedTabs,
    sharedSelection: resolveDisplaySharedSelection(serverSel, null),
    presentationSource: "follow",
    presentationSeq: 4,
    dismissedFollowSeq: 0,
    localDeviceId: "mac",
  });
  assert.equal(following.followPresenting, true);
  assert.equal(following.effectiveSharedSelectionId, "sh-B");
  assert.equal(serverSel.shared_tab_id, "sh-A");

  // User manually clicks A: dismissedFollowSeq jumps to 4, pending local click targets A -> presentation immediately returns to A.
  const pendingA = beginPendingSharedSelection({ serverSelection: serverSel, sharedTabId: "sh-A", intentId: 1 });
  const afterManual = resolveEffectivePresentation({
    activeId: "win-A",
    tabs,
    sharedTabs,
    sharedSelection: resolveDisplaySharedSelection(serverSel, pendingA),
    presentationSource: "follow",
    presentationSeq: 4,
    dismissedFollowSeq: 4,
    localDeviceId: "mac",
  });
  assert.equal(afterManual.followPresenting, false);
  assert.equal(afterManual.effectiveSharedSelectionId, "sh-A");
});
