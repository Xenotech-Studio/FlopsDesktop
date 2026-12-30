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

  // Add second item from conv-B into the SAME aux window
  const r2 = s.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-b1",
    ownerConversationId: "conv-B",
    targetAuxWindowId: r1.targetAuxWindowId,
    title: "Page B1",
    url: "https://b1.example",
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.isNewWindow, false);

  snap = s.getAuxWindowSnapshot(r1.targetAuxWindowId);
  assert.equal(snap.showConversationBar, true, "multi-conversation aux must show conversation tabs");
  assert.deepEqual(
    snap.conversations.map((c) => c.conversationId),
    ["conv-A", "conv-B"],
  );
  // Active conversation is still conv-A, so conv-B item did NOT hijack conv-A view
  assert.equal(snap.displayedConversationId, "conv-A");
  assert.equal(snap.presentedItemKey, "cobrowser:win-a1");
});

test("bidirectional conversation sync is passive (no focus steal, no unread clear) and preserves independent inner tabs", () => {
  const s = createAuxWorkspaceState();
  s.setConversationTitles({ "conv-A": "A", "conv-B": "B", "conv-C": "C" });
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  // aux-1 holds two tabs in conv-A (a1, a2) and one in conv-B (b1)
  const a1 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A" });
  const aux1 = a1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-a2", ownerConversationId: "conv-A", targetAuxWindowId: aux1 });
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: aux1 });

  // aux-2 holds only conv-B (b2) and conv-C (c1)
  const b2 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-b2", ownerConversationId: "conv-B" });
  const aux2 = b2.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-c1", ownerConversationId: "conv-C", targetAuxWindowId: aux2 });

  // Select win-a1 in aux1
  s.selectInnerTabInAux(aux1, "cobrowser:win-a1");
  assert.equal(s.getAuxWindowSnapshot(aux1).presentedItemKey, "cobrowser:win-a1");

  // aux1 switches conversation to conv-B -> must sync main AND aux2 passively
  const sync1 = s.setActiveConversation({ conversationId: "conv-B", sourceWindowId: aux1 });
  assert.equal(sync1.changed, true);
  assert.deepEqual(
    sync1.targets.map((t) => ({ id: t.windowId, focus: t.stealFocus, unread: t.clearUnread })),
    [
      { id: MAIN_HOST_ID, focus: false, unread: false },
      { id: aux2, focus: false, unread: false },
    ],
  );
  assert.equal(s.getAuxWindowSnapshot(aux1).presentedItemKey, "cobrowser:win-b1");
  assert.equal(s.getAuxWindowSnapshot(aux2).presentedItemKey, "cobrowser:win-b2");

  // Main switches to conv-C -> aux1 has NO pages in conv-C: must show empty state & preserve conv-A/conv-B groups!
  const sync2 = s.setActiveConversation({ conversationId: "conv-C", sourceWindowId: MAIN_HOST_ID });
  assert.equal(sync2.changed, true);
  const snapAux1Empty = s.getAuxWindowSnapshot(aux1);
  assert.equal(snapAux1Empty.displayMode, "empty-for-active-conversation");
  assert.equal(snapAux1Empty.presentedItemKey, "", "must not pretend old page belongs to conv-C");
  assert.deepEqual(
    snapAux1Empty.conversations.map((c) => c.conversationId),
    ["conv-A", "conv-B"],
    "existing groups preserved",
  );
  assert.equal(s.getAuxWindowSnapshot(aux2).displayMode, "active");
  assert.equal(s.getAuxWindowSnapshot(aux2).presentedItemKey, "cobrowser:win-c1");

  // Switch back to conv-A -> aux1 restores its own independent inner selection win-a1!
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });
  assert.equal(s.getAuxWindowSnapshot(aux1).presentedItemKey, "cobrowser:win-a1");
  assert.equal(s.getItemPlacement("cobrowser", "win-a1").ownerConversationId, "conv-A");
  assert.equal(s.getItemPlacement("cobrowser", "win-b1").ownerConversationId, "conv-B");
});

test("reclaim on close preserves original ownerConversationId and never destroys ownership", () => {
  const s = createAuxWorkspaceState();
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  const r1 = s.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A" });
  const aux1 = r1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: aux1 });

  // Closing aux1 reclaims both items back to main with original owners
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

  // Attempting to re-place the same item under a different conversation must be blocked!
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
