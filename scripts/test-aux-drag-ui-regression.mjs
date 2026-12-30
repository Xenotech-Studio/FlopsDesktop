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
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import { createTabDragManager, TAB_DRAG_MIMES } from "../src/flops-chat-ui/tabDragSession.js";
import { createCobrowserAuxDragGuard } from "../src/lib/cobrowserAuxDragGuard.mjs";

const require = createRequire(import.meta.url);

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

test("StandaloneCobrowserPane yields native WebContentsView when browser occlusion is claimed and restores on release", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const visibleCalls = [];
  let stateListener = null;
  dom.window.browser = {
    attachUI: () => Promise.resolve({ ok: true }),
    detachUI: () => Promise.resolve({ ok: true }),
    command: (cmd) => {
      if (cmd === "tab.list") {
        return Promise.resolve({
          ok: true,
          result: { tabs: [{ id: "win-standalone-1", url: "https://example.com", title: "Example" }], activeId: "win-standalone-1" },
        });
      }
      return Promise.resolve({ ok: true, result: {} });
    },
    onState: (cb) => {
      stateListener = cb;
      return () => { stateListener = null; };
    },
    onWebAuthnWaiting: () => () => {},
    getWebAuthnWaiting: () => Promise.resolve({ ok: true, waiting: null }),
    setBounds: () => Promise.resolve({ ok: true }),
    setVisible: (visible, cid, owner, reason) => {
      visibleCalls.push({ visible, cid, owner, reason });
      return Promise.resolve({ ok: true });
    },
  };

  function compileCjs(relPath) {
    const abs = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", relPath);
    const code = babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: [["@babel/preset-react", { runtime: "classic" }]],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
    return { abs, code };
  }

  // Load real browserOcclusionRegistry.js in CommonJS so StandaloneCobrowserPane shares the exact singleton.
  const occCompiled = compileCjs("src/lib/browserOcclusionRegistry.js");
  const occMod = { exports: {} };
  new Function("require", "module", "exports", occCompiled.code)(
    (id) => (id === "react" ? React : require(id)),
    occMod,
    occMod.exports,
  );
  const { acquireBrowserOcclusion } = occMod.exports;

  const paneCompiled = compileCjs("src/components/StandaloneCobrowserPane.jsx");
  const paneMod = { exports: {} };
  const DummyIcon = () => null;
  new Function("require", "module", "exports", paneCompiled.code)(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") {
        return new Proxy({}, { get: () => DummyIcon });
      }
      if (id.endsWith("CobrowserDialog.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("browserOcclusionRegistry.js")) return occMod.exports;
      if (id.endsWith(".css")) return {};
      return require(id);
    },
    paneMod,
    paneMod.exports,
  );
  const StandaloneCobrowserPane = paneMod.exports.default;

  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => {
      root.render(React.createElement(StandaloneCobrowserPane, { active: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.ok(
      visibleCalls.some((c) => c.visible === true && c.cid === "__global__" && c.reason === "active"),
      "StandaloneCobrowserPane should show native view when active and not occluded",
    );

    visibleCalls.length = 0;
    let releaseOcclusion;
    await act(async () => {
      releaseOcclusion = acquireBrowserOcclusion();
    });
    assert.ok(
      visibleCalls.some((c) => c.visible === false && c.cid === "__global__" && c.reason === "occluded"),
      "StandaloneCobrowserPane MUST yield native WebContentsView with reason='occluded' when browser occlusion is claimed",
    );

    visibleCalls.length = 0;
    await act(async () => {
      releaseOcclusion();
    });
    assert.ok(
      visibleCalls.some((c) => c.visible === true && c.cid === "__global__" && c.reason === "active"),
      "StandaloneCobrowserPane should restore native WebContentsView after occlusion release",
    );

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Node = prevGlobals.Node;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
  }
});
