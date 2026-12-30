"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAuxWorkspaceState, MAIN_HOST_ID } = require("../main/auxWorkspaceState");

test("single-conversation aux hides Layer-1 conversation bar; multi-conversation shows it", () => {
  const s = createAuxWorkspaceState();
  s.setConversationTitles({ "conv-A": "对话 A", "conv-B": "对话 B" });
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  const r1 = s.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-a1",
    ownerConversationId: "conv-A",
    title: "Page A1",
    url: "https://a1.example",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.isNewWindow, true);

  let snap = s.getAuxWindowSnapshot(r1.targetAuxWindowId);
  assert.equal(snap.showConversationBar, false, "single conversation must not force conversation nav row");
  assert.equal(snap.displayMode, "active");
  assert.equal(snap.presentedItemKey, "cobrowser:win-a1");

  // Add second item from conv-B in background (activateInAux: false) -> conv-A view stays active, Layer-1 bar appears
  const r2 = s.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-b1",
    ownerConversationId: "conv-B",
    targetAuxWindowId: r1.targetAuxWindowId,
    title: "Page B1",
    url: "https://b1.example",
    activateInAux: false,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.isNewWindow, false);

  snap = s.getAuxWindowSnapshot(r1.targetAuxWindowId);
  assert.equal(snap.showConversationBar, true, "multi-conversation aux must show conversation tabs");
  assert.deepEqual(
    snap.conversations.map((c) => c.conversationId),
    ["conv-A", "conv-B"],
  );
  assert.equal(snap.displayedConversationId, "conv-A");
  assert.equal(snap.presentedItemKey, "cobrowser:win-a1");
});

test("updated conversation sync rule: main A -> main B (aux without B retains A) -> main C (aux with C follows C) -> aux clicks A (main follows A passively)", () => {
  const s = createAuxWorkspaceState();
  s.setConversationTitles({ "conv-A": "A", "conv-B": "B", "conv-C": "C", "conv-D": "D" });
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  // aux1 holds conv-A (a1, a2) and conv-C (c1) — does NOT hold conv-B!
  const a1 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A" });
  const aux1 = a1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-a2", ownerConversationId: "conv-A", targetAuxWindowId: aux1 });
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-c1", ownerConversationId: "conv-C", targetAuxWindowId: aux1, activateInAux: false });

  // aux2 holds conv-B (b1) and conv-D (d1) — does NOT hold conv-A or conv-C!
  const b1 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B" });
  const aux2 = b1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-d1", ownerConversationId: "conv-D", targetAuxWindowId: aux2, activateInAux: false });

  // Select win-a1 in aux1
  s.selectInnerTabInAux(aux1, "cobrowser:win-a1");
  assert.equal(s.getAuxWindowSnapshot(aux1).displayedConversationId, "conv-A");
  assert.equal(s.getAuxWindowSnapshot(aux1).presentedItemKey, "cobrowser:win-a1");
  assert.equal(s.getAuxWindowSnapshot(aux2).displayedConversationId, "conv-B");
  assert.equal(s.getAuxWindowSnapshot(aux2).presentedItemKey, "cobrowser:win-b1");

  // 1. Main switches A -> B:
  //    - aux1 has NO conv-B -> MUST retain conv-A (win-a1), NEVER show empty state!
  //    - aux2 HAS conv-B -> stays on / follows conv-B (win-b1)!
  const syncB = s.setActiveConversation({ conversationId: "conv-B", sourceWindowId: MAIN_HOST_ID });
  assert.equal(syncB.changed, true);
  const snapAux1OnB = s.getAuxWindowSnapshot(aux1);
  assert.equal(snapAux1OnB.displayMode, "active", "aux1 must NOT show empty state when main switches to absent conv-B");
  assert.equal(snapAux1OnB.displayedConversationId, "conv-A", "aux1 must retain conv-A");
  assert.equal(snapAux1OnB.presentedItemKey, "cobrowser:win-a1", "aux1 must retain live page win-a1");
  assert.equal(snapAux1OnB.matchesMainConversation, false);
  assert.equal(snapAux1OnB.conversations.find((c) => c.conversationId === "conv-A").active, true);
  assert.equal(s.getAuxWindowSnapshot(aux2).displayedConversationId, "conv-B");
  assert.equal(s.getAuxWindowSnapshot(aux2).matchesMainConversation, true);

  // 2. Main switches B -> C:
  //    - aux1 HAS conv-C -> MUST follow to conv-C (win-c1)!
  //    - aux2 has NO conv-C -> MUST retain conv-B (win-b1)!
  const syncC = s.setActiveConversation({ conversationId: "conv-C", sourceWindowId: MAIN_HOST_ID });
  assert.equal(syncC.changed, true);
  assert.deepEqual(
    syncC.targets.map((t) => ({ id: t.windowId, focus: t.stealFocus, unread: t.clearUnread })),
    [{ id: aux1, focus: false, unread: false }],
    "only aux windows holding conv-C should be targeted",
  );
  assert.equal(s.getAuxWindowSnapshot(aux1).displayedConversationId, "conv-C");
  assert.equal(s.getAuxWindowSnapshot(aux1).presentedItemKey, "cobrowser:win-c1");
  assert.equal(s.getAuxWindowSnapshot(aux2).displayedConversationId, "conv-B", "aux2 must retain conv-B");
  assert.equal(s.getAuxWindowSnapshot(aux2).presentedItemKey, "cobrowser:win-b1");

  // 3. User clicks conv-A tab in aux1:
  //    - aux1 switches back to conv-A (restoring its independent inner selection win-a1!)
  //    - Main passively follows conv-A (stealFocus: false, clearUnread: false)
  //    - aux2 has NO conv-A -> still retains conv-B!
  const syncAFromAux1 = s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: aux1 });
  assert.equal(syncAFromAux1.changed, true);
  assert.deepEqual(
    syncAFromAux1.targets.map((t) => ({ id: t.windowId, focus: t.stealFocus, unread: t.clearUnread })),
    [{ id: MAIN_HOST_ID, focus: false, unread: false }],
  );
  assert.equal(s.getAuxWindowSnapshot(aux1).displayedConversationId, "conv-A");
  assert.equal(s.getAuxWindowSnapshot(aux1).presentedItemKey, "cobrowser:win-a1");
  assert.equal(s.getAuxWindowSnapshot(aux2).displayedConversationId, "conv-B");
  assert.equal(s.getAuxWindowSnapshot(aux2).presentedItemKey, "cobrowser:win-b1");

  // Ownership strictly preserved throughout!
  assert.equal(s.getItemPlacement("cobrowser", "win-a1").ownerConversationId, "conv-A");
  assert.equal(s.getItemPlacement("cobrowser", "win-c1").ownerConversationId, "conv-C");
  assert.equal(s.getItemPlacement("cobrowser", "win-b1").ownerConversationId, "conv-B");
});

test("reclaimConversationInAux reclaims all pages of target conversation only, preserves other conversations, and blocks non-lossless items safely", () => {
  const s = createAuxWorkspaceState();
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  const r1 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A" });
  const aux1 = r1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-a2", ownerConversationId: "conv-A", targetAuxWindowId: aux1 });
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: aux1, activateInAux: false });

  // Also place a future/non-lossless item in conv-C in the same aux1
  s.placeItemInAux({ kind: "cocoder", itemId: "file-c1", ownerConversationId: "conv-C", targetAuxWindowId: aux1, activateInAux: false });

  // 1. Reclaim conv-A -> returns both a1 & a2; leaves conv-B and conv-C untouched!
  const recA = s.reclaimConversationInAux(aux1, "conv-A", {
    canReclaimItem: (rec) => (rec.kind === "cobrowser" ? { ok: true } : { ok: false, reason: "unsupported_kind" }),
  });
  assert.equal(recA.ok, true);
  assert.equal(recA.blocked, false);
  assert.deepEqual(
    recA.reclaimed.map((r) => ({ id: r.itemId, owner: r.ownerConversationId })),
    [
      { id: "win-a1", owner: "conv-A" },
      { id: "win-a2", owner: "conv-A" },
    ],
  );
  assert.equal(s.getItemPlacement("cobrowser", "win-a1"), null);
  assert.equal(s.getItemPlacement("cobrowser", "win-a2"), null);
  assert.equal(s.getItemPlacement("cobrowser", "win-b1").hostWindowId, aux1);
  // aux1 cleanly falls back to remaining conv-B (no fake page, no empty screen!)
  const snapAfterA = s.getAuxWindowSnapshot(aux1);
  assert.equal(snapAfterA.displayedConversationId, "conv-B");
  assert.equal(snapAfterA.presentedItemKey, "cobrowser:win-b1");

  // 2. Reclaiming conv-C (contains future non-lossless cocoder item) MUST safely block without destroying it!
  const recC = s.reclaimConversationInAux(aux1, "conv-C", {
    canReclaimItem: (rec) =>
      rec.kind === "cobrowser"
        ? { ok: true }
        : { ok: false, reason: "lossless_reclaim_unavailable", userMessage: "暂不支持无损收回" },
  });
  assert.equal(recC.ok, false);
  assert.equal(recC.blocked, true);
  assert.equal(recC.reclaimed.length, 0);
  assert.equal(recC.blockedItems.length, 1);
  assert.equal(s.getItemPlacement("cocoder", "file-c1").hostWindowId, aux1, "blocked item must remain intact, never destroyed");

  // 3. Reclaiming conv-B removes conv-B; conv-C stays, aux1 does not close prematurely while conv-C is held
  const recB = s.reclaimConversationInAux(aux1, "conv-B", { canReclaimItem: () => ({ ok: true }) });
  assert.equal(recB.ok, true);
  assert.equal(recB.emptiedAuxWindowIds.length, 0);
  assert.equal(s.getAuxWindowSnapshot(aux1).showConversationBar, false);

  // 4. Reclaiming last remaining item prunes aux1 cleanly
  const recLast = s.reclaimItemToMain({ kind: "cocoder", itemId: "file-c1" });
  assert.equal(recLast.ok, true);
  assert.deepEqual(recLast.emptiedAuxWindowIds, [aux1]);
  assert.equal(s.hasAuxWindows(), false);
});

test("reclaim on close preserves original ownerConversationId and never destroys ownership", () => {
  const s = createAuxWorkspaceState();
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  const r1 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A" });
  const aux1 = r1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: aux1 });

  const closed = s.reclaimAuxWindow(aux1);
  assert.equal(closed.ok, true);
  assert.deepEqual(
    closed.reclaimed.map((x) => ({ id: x.itemId, owner: x.ownerConversationId })),
    [
      { id: "win-a1", owner: "conv-A" },
      { id: "win-b1", owner: "conv-B" },
    ],
  );
  assert.equal(s.hasAuxWindows(), false);
  assert.equal(s.getItemPlacement("cobrowser", "win-a1"), null);
});

test("blocks non-lossless transfers and owner mutation attempts cleanly", () => {
  const s = createAuxWorkspaceState();
  const blocked = s.placeItemInAux({
    kind: "cocoder",
    itemId: "term:dev1:t1",
    ownerConversationId: "conv-A",
    canLosslessTransfer: false,
    blockedReason: "终端实时连接暂不支持无损跨窗迁移",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.match(blocked.userMessage, /终端/);
  assert.equal(s.hasAuxWindows(), false);

  const ok = s.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-a1",
    ownerConversationId: "conv-A",
  });
  assert.equal(ok.ok, true);

  const mismatch = s.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-a1",
    ownerConversationId: "conv-B",
    targetAuxWindowId: ok.targetAuxWindowId,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "owner_mismatch");
  assert.equal(s.getItemPlacement("cobrowser", "win-a1").ownerConversationId, "conv-A");
});

test("moving item between aux windows prunes empty source aux and preserves owner", () => {
  const s = createAuxWorkspaceState();
  const a = s.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A" });
  const b = s.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B" });
  const moved = s.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-a1",
    ownerConversationId: "conv-A",
    targetAuxWindowId: b.targetAuxWindowId,
  });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.emptiedAuxWindowIds, [a.targetAuxWindowId]);
  assert.equal(s.getAuxWindowSnapshot(a.targetAuxWindowId), null);
  assert.equal(s.getItemPlacement("cobrowser", "win-a1").hostWindowId, b.targetAuxWindowId);
  assert.equal(s.getItemPlacement("cobrowser", "win-a1").ownerConversationId, "conv-A");
});
