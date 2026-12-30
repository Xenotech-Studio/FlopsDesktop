/**
 * Real UI Drag-Guard Regression Tests (jsdom + real `tabDragSession.js` + real `cobrowserAuxDragGuard.mjs`).
 *
 * Explicitly verifies the production drag-outcome decision chain in `CobrowserPane`:
 *   - Dropping a CoBrowser tab into the chat Composer (`consumeForComposer`) -> NEVER tears off!
 *   - Pressing Escape during drag (`cancelSession` / keydown capture) -> NEVER tears off!
 *   - Committing tab reorder (`commitReorder`) -> NEVER tears off!
 *   - Fast drag ending BEFORE async `auxWorkspace.dragStart()` resolves -> NEVER leaks `dragSession`!
 *   - Cross-window HTML5 drop accepted on target (`dropEffect === 'move'`) -> NEVER double-calls `dragComplete`!
 *   - Genuine unaccepted tear-off outside main -> calls `dragComplete` with exact screen coords!
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createTabDragManager, TAB_DRAG_MIMES } from "../src/flops-chat-ui/tabDragSession.js";
import { createCobrowserAuxDragGuard } from "../src/lib/cobrowserAuxDragGuard.mjs";

function makeHarness({ dragStartDelayMs = 0 } = {}) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const win = dom.window;
  const tabSession = createTabDragManager(win);
  const calls = { start: [], complete: [], cancel: [], blocked: [] };
  let seq = 0;

  const auxWorkspace = {
    dragStart(payload) {
      calls.start.push(payload);
      const dragId = `drag-${++seq}`;
      const res = { ok: true, dragSession: { dragId } };
      if (dragStartDelayMs > 0) {
        return new Promise((resolve) => setTimeout(() => resolve(res), dragStartDelayMs));
      }
      return Promise.resolve(res);
    },
    dragComplete(payload) {
      calls.complete.push(payload);
      return Promise.resolve({ ok: true, action: "torn-off-new-aux" });
    },
    dragCancel(dragId, opts = {}) {
      calls.cancel.push({ dragId, reason: opts?.reason || "immediate" });
      return Promise.resolve({ ok: true });
    },
  };

  const guard = createCobrowserAuxDragGuard({
    getAuxWorkspace: () => auxWorkspace,
    onBlocked: (msg) => calls.blocked.push(msg),
    win,
  });

  let currentSessionId = null;

  function simulateDragStart() {
    const token = guard.start({
      kind: "cobrowser",
      itemId: "win-live-1",
      ownerConversationId: "conv-A",
      title: "Page 1",
      url: "https://example.com",
      canLosslessTransfer: true,
    });
    const sid = tabSession.startSession({
      sourceKind: "browser",
      mime: TAB_DRAG_MIMES.BROWSER,
      dragItemId: "exec1:win-live-1",
      refDescriptor: { kind: "browser_tab_full", windowId: "exec1:win-live-1" },
      onCommitReorder: () => {
        guard.markTabSessionEnded(token);
      },
      onEnd: () => {
        guard.markTabSessionEnded(token);
        if (currentSessionId === sid) currentSessionId = null;
      },
    });
    currentSessionId = sid;
    return { token, sid };
  }

  async function simulateDragEnd({ dropEffect = "none", screenX = 1100, screenY = 250 } = {}) {
    const tabSessionStillActive = currentSessionId != null;
    const res = await guard.finishOnDragEnd({
      event: { dataTransfer: { dropEffect }, screenX, screenY },
      tabSessionStillActive,
    });
    if (currentSessionId != null) {
      tabSession.endSession(currentSessionId);
      currentSessionId = null;
    }
    return res;
  }

  return { win, tabSession, guard, calls, simulateDragStart, simulateDragEnd };
}

test("B1-1: dropping tab into chat Composer NEVER triggers aux tear-off", async () => {
  const h = makeHarness();
  h.simulateDragStart();
  assert.equal(h.tabSession.canDropIntoComposer(), true);
  h.tabSession.activateComposer("composer-1");
  const consumed = h.tabSession.consumeForComposer("composer-1");
  assert.ok(consumed, "composer must consume refDescriptor");
  // Real browser fires dragend AFTER drop -> consumeForComposer already cleaned up activeSession!
  const endRes = await h.simulateDragEnd({ dropEffect: "none", screenX: 600, screenY: 500 });
  assert.equal(endRes.action, "settled-in-source");
  assert.equal(h.calls.complete.length, 0, "dragComplete MUST NOT be called after Composer drop");
  assert.deepEqual(h.calls.cancel, [{ dragId: "drag-1", reason: "immediate" }], "Composer drop must immediately clean up dragSession");
});

test("B1-1: pressing Escape during drag NEVER triggers aux tear-off", async () => {
  const h = makeHarness();
  h.simulateDragStart();
  h.win.dispatchEvent(new h.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const endRes = await h.simulateDragEnd({ dropEffect: "none", screenX: 1200, screenY: 300 });
  assert.equal(endRes.action, "cancelled-by-escape");
  assert.equal(h.calls.complete.length, 0, "dragComplete MUST NOT be called after Escape cancel");
  assert.deepEqual(h.calls.cancel, [{ dragId: "drag-1", reason: "immediate" }], "Escape must immediately clear dragSession");
});

test("B1-1: committing tab reorder NEVER triggers aux tear-off", async () => {
  const h = makeHarness();
  const { sid } = h.simulateDragStart();
  h.tabSession.setReorderTarget(sid, { index: 2, left: 120 });
  assert.equal(h.tabSession.commitReorder(sid), true);
  const endRes = await h.simulateDragEnd({ dropEffect: "none", screenX: 300, screenY: 50 });
  assert.equal(endRes.action, "settled-in-source");
  assert.equal(h.calls.complete.length, 0, "dragComplete MUST NOT be called after reorder");
  assert.deepEqual(h.calls.cancel, [{ dragId: "drag-1", reason: "immediate" }]);
});

test("B1-3: fast drag ending before async dragStart resolves still cancels cleanly (no stuck banner)", async () => {
  const h = makeHarness({ dragStartDelayMs: 35 });
  h.simulateDragStart();
  h.tabSession.cancelSession();
  const endRes = await h.simulateDragEnd({ dropEffect: "none" });
  assert.equal(endRes.action, "settled-in-source");
  assert.equal(h.calls.complete.length, 0);
  assert.deepEqual(h.calls.cancel, [{ dragId: "drag-1", reason: "immediate" }], "late-resolved dragId must be cancelled immediately");
});

test("cross-window HTML5 drop accepted by target (dropEffect=move) sends deferred accepted-drop cancel (never immediate clear)", async () => {
  const h = makeHarness();
  h.simulateDragStart();
  const endRes = await h.simulateDragEnd({ dropEffect: "move", screenX: 1050, screenY: 200 });
  assert.equal(endRes.action, "accepted-by-target-drop");
  assert.equal(h.calls.complete.length, 0);
  assert.deepEqual(
    h.calls.cancel,
    [{ dragId: "drag-1", reason: "accepted-drop" }],
    "dropEffect=move must NEVER send immediate cancel that could race with cross-process accept*Drop",
  );
});

test("maximized tear-off drop zone markAcceptedByDropZone + cancelSession sends deferred accepted-drop cancel", async () => {
  const h = makeHarness();
  const { token, sid } = h.simulateDragStart();
  h.guard.markAcceptedByDropZone(token);
  h.tabSession.cancelSession(sid);
  const endRes = await h.simulateDragEnd({ dropEffect: "move", screenX: 500, screenY: 120 });
  assert.equal(endRes.action, "accepted-by-target-drop");
  assert.equal(h.calls.complete.length, 0);
  assert.deepEqual(h.calls.cancel, [{ dragId: "drag-1", reason: "accepted-drop" }]);
});

test("genuine tear-off outside main window calls dragComplete with screenPoint", async () => {
  const h = makeHarness();
  h.simulateDragStart();
  const endRes = await h.simulateDragEnd({ dropEffect: "none", screenX: 1240, screenY: 310 });
  assert.equal(endRes.ok, true);
  assert.equal(h.calls.complete.length, 1);
  assert.deepEqual(h.calls.complete[0], {
    dragId: "drag-1",
    screenPoint: { x: 1240, y: 310 },
    settledInSource: false,
    cancelled: false,
  });
});
