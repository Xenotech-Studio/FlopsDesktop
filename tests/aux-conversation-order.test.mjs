import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createAuxWorkspaceState } = require("../main/auxWorkspaceState");

test("aux conversation tab order projects main-window subsequence on reverse drag-in & 3-conv subset", () => {
  const state = createAuxWorkspaceState();
  // Main window top tabs: [D, C, E, A, B] (C is collapsed in main, still keeps index 1!)
  const r0 = state.setMainConversationOrder(["conv-D", "conv-C", "conv-E", "conv-A", "conv-B"]);
  assert.equal(r0.changed, true);

  // Reverse drag-in: B -> A -> C into one aux window
  const p1 = state.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-b1",
    ownerConversationId: "conv-B",
    title: "B1",
    url: "https://example.com/b1",
  });
  const auxId = p1.targetAuxWindowId;
  state.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-a1",
    ownerConversationId: "conv-A",
    targetAuxWindowId: auxId,
    title: "A1",
    url: "https://example.com/a1",
  });
  state.placeItemInAux({
    kind: "cobrowser",
    itemId: "win-c1",
    ownerConversationId: "conv-C",
    targetAuxWindowId: auxId,
    title: "C1",
    url: "https://example.com/c1",
  });

  const snap = state.getAuxWindowSnapshot(auxId);
  assert.equal(snap.showConversationBar, true);
  assert.deepEqual(
    snap.conversations.map((c) => c.conversationId),
    ["conv-C", "conv-A", "conv-B"],
    "aux must show exact main-window subsequence [C, A, B], NOT drag-in order [B, A, C]",
  );
  // Aux ONLY contains conversations actually hosting items (never D or E!)
  assert.equal(snap.conversations.length, 3);
});

test("main reorder syncs multiple aux windows in real time while preserving inner tabs, active conv, and seq", () => {
  const state = createAuxWorkspaceState();
  state.setMainConversationOrder(["conv-A", "conv-B", "conv-C"]);

  // aux-1 holds {A (two inner tabs reordered), B}
  const p1 = state.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A", url: "https://a1" });
  const aux1 = p1.targetAuxWindowId;
  state.placeItemInAux({ kind: "cobrowser", itemId: "win-a2", ownerConversationId: "conv-A", targetAuxWindowId: aux1, url: "https://a2" });
  state.reorderInnerTabInAux(aux1, "conv-A", "cobrowser:win-a2", 0); // inner order: [a2, a1]
  state.selectInnerTabInAux(aux1, "cobrowser:win-a1"); // active inner tab in A: a1
  state.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: aux1, url: "https://b1" });

  // aux-2 holds {A, C}
  const p2 = state.placeItemInAux({ kind: "cobrowser", itemId: "win-a3", ownerConversationId: "conv-A", url: "https://a3" });
  const aux2 = p2.targetAuxWindowId;
  state.placeItemInAux({ kind: "cobrowser", itemId: "win-c1", ownerConversationId: "conv-C", targetAuxWindowId: aux2, url: "https://c1" });

  // aux-3 holds ONLY {A} (single conv, no conv bar)
  const p3 = state.placeItemInAux({ kind: "cobrowser", itemId: "win-a4", ownerConversationId: "conv-A", url: "https://a4" });
  const aux3 = p3.targetAuxWindowId;

  // Set main active to conv-C so aux-1 retains conv-B (different from main!)
  state.setActiveConversation({ conversationId: "conv-C", sourceWindowId: "main" });
  const beforeSeq = state.getGlobalSnapshot().activeConversationSeq;
  assert.equal(state.getAuxWindowSnapshot(aux1).displayedConversationId, "conv-B");

  // Reorder main tabs to [C, B, A]
  const reorderRes = state.setMainConversationOrder(["conv-C", "conv-B", "conv-A"]);
  assert.equal(reorderRes.changed, true);
  assert.deepEqual(reorderRes.affectedAuxWindowIds.sort(), [aux1, aux2].sort(), "single-conv aux-3 must not be marked affected");

  assert.deepEqual(state.getAuxWindowSnapshot(aux1).conversations.map((c) => c.conversationId), ["conv-B", "conv-A"]);
  assert.deepEqual(state.getAuxWindowSnapshot(aux2).conversations.map((c) => c.conversationId), ["conv-C", "conv-A"]);
  assert.equal(state.getAuxWindowSnapshot(aux3).showConversationBar, false);

  // Strict invariants: inner tab order, active inner tab, displayedConversationId, activeConversationSeq UNCHANGED!
  const layout1 = state.getAuxWindowFullLayout(aux1);
  assert.deepEqual(layout1.itemsByConv["conv-A"].map((i) => i.itemId), ["win-a2", "win-a1"]);
  assert.equal(layout1.activeItemKeyByConv["conv-A"], "cobrowser:win-a1");
  assert.equal(state.getAuxWindowSnapshot(aux1).displayedConversationId, "conv-B");
  assert.equal(state.getGlobalSnapshot().activeConversationId, "conv-C");
  assert.equal(state.getGlobalSnapshot().activeConversationSeq, beforeSeq);

  // Reclaim conv-B from aux-1 -> aux-1 drops to single conv [A]; re-add conv-B -> restores [B, A]
  state.reclaimItemToMain({ itemKey: "cobrowser:win-b1" });
  assert.deepEqual(state.getAuxWindowSnapshot(aux1).conversations.map((c) => c.conversationId), ["conv-A"]);
  assert.equal(state.getAuxWindowSnapshot(aux1).showConversationBar, false);
  state.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: aux1, url: "https://b1" });
  assert.deepEqual(state.getAuxWindowSnapshot(aux1).conversations.map((c) => c.conversationId), ["conv-B", "conv-A"]);
});

test("delayed main load, unknown conv fallback, late partial restore, and multi-device independence", () => {
  // Device 1: aux restored BEFORE main window loads conversationList
  const dev1 = createAuxWorkspaceState();
  const p = dev1.placeItemInAux({ kind: "cobrowser", itemId: "win-x1", ownerConversationId: "conv-X" });
  const auxId = p.targetAuxWindowId;
  dev1.placeItemInAux({ kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-A", targetAuxWindowId: auxId });
  dev1.placeItemInAux({ kind: "cobrowser", itemId: "win-b1", ownerConversationId: "conv-B", targetAuxWindowId: auxId });
  dev1.placeItemInAux({ kind: "cobrowser", itemId: "win-y1", ownerConversationId: "conv-Y", targetAuxWindowId: auxId });

  // Initially main order is empty -> stable fallback preserves all 4 convs
  assert.deepEqual(dev1.getAuxWindowSnapshot(auxId).conversations.map((c) => c.conversationId), ["conv-X", "conv-A", "conv-B", "conv-Y"]);

  // Main loads partial list containing only [conv-B] -> B moves to front, unknown [X, A, Y] preserved stably!
  dev1.setMainConversationOrder(["conv-B"]);
  assert.deepEqual(dev1.getAuxWindowSnapshot(auxId).conversations.map((c) => c.conversationId), ["conv-B", "conv-X", "conv-A", "conv-Y"]);

  // Main later opens conv-A before conv-B: [conv-A, conv-B] -> immediately converges to [A, B, X, Y]
  dev1.setMainConversationOrder(["conv-A", "conv-B"]);
  assert.deepEqual(dev1.getAuxWindowSnapshot(auxId).conversations.map((c) => c.conversationId), ["conv-A", "conv-B", "conv-X", "conv-Y"]);

  // Late partial restore: main already has [C, A, B], aux restores A then B, then C arrives late -> [C, A, B]
  const dev2 = createAuxWorkspaceState();
  dev2.setMainConversationOrder(["conv-C", "conv-A", "conv-B"]);
  const q = dev2.placeItemInAux({ kind: "cobrowser", itemId: "w-a", ownerConversationId: "conv-A" });
  const aux2 = q.targetAuxWindowId;
  dev2.placeItemInAux({ kind: "cobrowser", itemId: "w-b", ownerConversationId: "conv-B", targetAuxWindowId: aux2 });
  assert.deepEqual(dev2.getAuxWindowSnapshot(aux2).conversations.map((c) => c.conversationId), ["conv-A", "conv-B"]);
  dev2.placeItemInAux({ kind: "cobrowser", itemId: "w-c", ownerConversationId: "conv-C", targetAuxWindowId: aux2 });
  assert.deepEqual(dev2.getAuxWindowSnapshot(aux2).conversations.map((c) => c.conversationId), ["conv-C", "conv-A", "conv-B"]);
  assert.deepEqual(dev2.getAuxWindowFullLayout(aux2).convOrder, ["conv-C", "conv-A", "conv-B"]);

  // setConversationTitles with __mainConvOrder__ updates both titles and order cleanly without polluting title map
  dev2.setConversationTitles({ "conv-A": "Alpha", "conv-C": "Gamma", __mainConvOrder__: ["conv-B", "conv-C", "conv-A"] });
  const snap2 = dev2.getAuxWindowSnapshot(aux2);
  assert.deepEqual(snap2.conversations.map((c) => c.conversationId), ["conv-B", "conv-C", "conv-A"]);
  assert.equal(snap2.conversations.find((c) => c.conversationId === "conv-A").title, "Alpha");
});

test("B-3: account-tagged mainConversationOrder survives async env.identify race for incoming account, clears on logout/different account", () => {
  const state = createAuxWorkspaceState();
  // Account A active with order [A1, A2]
  state.setMainConversationOrder(["conv-A1", "conv-A2"], { accountKey: "https://s::alice" });
  assert.deepEqual(state.getMainConversationOrder(), ["conv-A1", "conv-A2"]);

  // Renderer switches to Account B and publishes B's order 1 tick BEFORE async env.identify(B) runs!
  state.setMainConversationOrder(["conv-B2", "conv-B1"], { accountKey: "https://s::bob" });
  // 1 tick later, async env.identify(B) invokes clearMainConversationOrderForAccountTransition("https://s::bob"):
  const resSame = state.clearMainConversationOrderForAccountTransition("https://s::bob");
  assert.equal(resSame.preservedIncoming, true, "B-3: MUST preserve incoming Account B's order when already published");
  assert.deepEqual(state.getMainConversationOrder(), ["conv-B2", "conv-B1"]);

  // Logout (empty incomingAccountKey) MUST clear order immediately!
  const resLogout = state.clearMainConversationOrderForAccountTransition("");
  assert.equal(resLogout.preservedIncoming, false);
  assert.deepEqual(state.getMainConversationOrder(), []);

  // Account switch where incoming account C has NOT yet published its order MUST clear prior account's order!
  state.setMainConversationOrder(["conv-B2", "conv-B1"], { accountKey: "https://s::bob" });
  const resOther = state.clearMainConversationOrderForAccountTransition("https://s::carol");
  assert.equal(resOther.preservedIncoming, false);
  assert.deepEqual(state.getMainConversationOrder(), []);
});
