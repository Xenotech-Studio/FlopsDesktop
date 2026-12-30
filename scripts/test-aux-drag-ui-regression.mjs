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

  const filterMod = await import("../src/components/auxTabDisplayFilter.mjs");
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
      if (id.endsWith("auxTabDisplayFilter.mjs")) return filterMod;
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

test("Shared CobrowserChromeShared + AuxWorkspaceWindowRoot reuse exact .browser-tab/.cobrowser-addressbar classes and downward-arrow reclaim actions", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const lucide = require("lucide-react");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/?auxId=aux-1&platform=darwin&theme=light#/aux-workspace",
  });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  const calls = { reclaimItem: [], reclaimConv: [], syncConv: [], browserAction: [] };
  dom.window.flopsAuxWindow = {
    platform: "darwin",
    ready: () =>
      Promise.resolve({
        ok: true,
        state: {
          auxWindowId: "aux-1",
          activeConversationId: "conv-A",
          displayedConversationId: "conv-A",
          displayMode: "active",
          showConversationBar: true,
          conversations: [
            { conversationId: "conv-A", title: "对话 A", itemCount: 2, active: true },
            { conversationId: "conv-B", title: "对话 B", itemCount: 1, active: false },
          ],
          items: [
            {
              itemKey: "cobrowser:win-a1",
              kind: "cobrowser",
              itemId: "win-a1",
              ownerConversationId: "conv-A",
              title: "Page A1",
              url: "https://a1.example",
              meta: { canGoBack: true, canGoForward: false, loading: false, devtoolsOpen: false },
            },
          ],
          activeItemKey: "cobrowser:win-a1",
          presentedItemKey: "cobrowser:win-a1",
        },
      }),
    onState: () => () => {},
    onDragState: () => () => {},
    onThemeChanged: () => () => {},
    onMaximizedState: () => () => {},
    setViewportBounds: () => Promise.resolve({ ok: true }),
    syncConversation: (cid) => { calls.syncConv.push(cid); return Promise.resolve({ ok: true }); },
    selectInnerTab: () => Promise.resolve({ ok: true }),
    reclaimItem: (key, activate) => { calls.reclaimItem.push({ key, activate }); return Promise.resolve({ ok: true }); },
    reclaimConversation: (cid, activate) => { calls.reclaimConv.push({ cid, activate }); return Promise.resolve({ ok: true }); },
    browserAction: (id, action, args) => { calls.browserAction.push({ id, action, args }); return Promise.resolve({ ok: true }); },
  };

  function compileCjs(relPath) {
    const abs = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", relPath);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: [["@babel/preset-react", { runtime: "classic" }]],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  }

  const sharedMod = { exports: {} };
  new Function("require", "module", "exports", compileCjs("src/components/CobrowserChromeShared.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") return lucide;
      if (id.endsWith("CobrowserTabIcon.jsx")) return { __esModule: true, default: () => React.createElement("span", { className: "cobrowser-tab-site-icon" }) };
      return require(id);
    },
    sharedMod,
    sharedMod.exports,
  );

  const auxRootMod = { exports: {} };
  new Function("require", "module", "exports", compileCjs("src/components/AuxWorkspaceWindowRoot.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") return lucide;
      if (id.endsWith("CobrowserChromeShared.jsx")) return sharedMod.exports;
      if (id.endsWith("CobrowserDialog.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("ExternalReferenceCard.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("ExternalWaitCard.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith(".css")) return {};
      return require(id);
    },
    auxRootMod,
    auxRootMod.exports,
  );

  const AuxWorkspaceWindowRoot = auxRootMod.exports.default;
  const { CobrowserTabItem } = sharedMod.exports;
  const root = createRoot(dom.window.document.getElementById("root"));

  try {
    // 1. Verify main-window default CobrowserTabItem still renders <X> close button (not downward arrow)
    await act(async () => {
      root.render(React.createElement(CobrowserTabItem, { label: "Main Tab", active: true, onClose: () => {} }));
    });
    const mainTabCloseSvg = dom.window.document.querySelector(".browser-tab-close svg");
    assert.ok(mainTabCloseSvg && mainTabCloseSvg.classList.contains("lucide-x"), "main window CobrowserTabItem keeps X close icon");

    // 2. Verify AuxWorkspaceWindowRoot uses exact shared classes & downward-arrow reclaim icons on BOTH Layer 1 & Layer 2!
    await act(async () => {
      root.render(React.createElement(AuxWorkspaceWindowRoot));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(dom.window.document.querySelector(".cowriter-doc-pane.left-pane-placeholder--cobrowser"), "uses exact main CoBrowser pane wrapper");
    assert.ok(dom.window.document.querySelector(".cobrowser-bar .browser-tab.is-active"), "uses exact shared .cobrowser-bar .browser-tab");
    assert.ok(dom.window.document.querySelector(".browser-addressbar.cobrowser-addressbar .browser-address-input"), "uses exact shared .cobrowser-addressbar");

    const innerReclaimBtn = dom.window.document.querySelector("#inner-tabs .browser-tab-close");
    const innerIcon = innerReclaimBtn?.querySelector("svg");
    assert.ok(innerIcon && innerIcon.classList.contains("lucide-arrow-down-to-line"), "Layer-2 aux tab uses downward arrow reclaim icon (NOT Enter)");
    await act(async () => {
      innerReclaimBtn.click();
    });
    assert.deepEqual(calls.reclaimItem, [{ key: "cobrowser:win-a1", activate: true }]);

    const convReclaimBtn = dom.window.document.querySelector('[data-reclaim-conversation-id="conv-A"]');
    const convIcon = convReclaimBtn?.querySelector("svg");
    assert.ok(convIcon && convIcon.classList.contains("lucide-arrow-down-to-line"), "Layer-1 conversation tab uses downward arrow reclaim icon");
    await act(async () => {
      convReclaimBtn.click();
    });
    assert.deepEqual(calls.reclaimConv, [{ cid: "conv-A", activate: true }]);
    assert.equal(calls.syncConv.length, 0, "clicking reclaim button on conv tab must stopPropagation and NOT trigger syncConv");

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Node = prevGlobals.Node;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
  }
});

test("useComposerReferences per-conversation registry isolates conv-A and conv-B without cross-conversation leak", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act, useRef } = React;
  const { createRoot } = require("react-dom/client");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

  const abs = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/flops-chat-ui/useComposerReferences.js");
  const code = babel.transformSync(fs.readFileSync(abs, "utf8"), {
    filename: abs,
    plugins: ["@babel/plugin-transform-modules-commonjs"],
    babelrc: false,
    configFile: false,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      if (id === "react") return React;
      if (id.endsWith("conversationReferences.js")) return {};
      return require(id);
    },
    mod,
    mod.exports,
  );
  const { useComposerReferences, getComposerReferenceTarget } = mod.exports;

  const inserted = { "conv-A": [], "conv-B": [] };
  function makePanel(cid) {
    return function Panel() {
      const recordsRef = useRef(new Map());
      const composerRef = useRef({
        beginRefPill(preview, hooks) {
          return {
            active: true,
            resolve(full) {
              hooks.onReady(full);
              inserted[cid].push(full);
              return true;
            },
            reject() {},
          };
        },
        getRefKeys: () => [...recordsRef.current.keys()],
        focus() {},
      });
      useComposerReferences({ composerRef, recordsRef, scope: cid, formatTitle: (s) => s });
      return null;
    };
  }
  const PanelA = makePanel("conv-A");
  const PanelB = makePanel("conv-B");
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => {
      root.render(React.createElement(React.Fragment, null, React.createElement(PanelA), React.createElement(PanelB)));
    });
    const targetA = getComposerReferenceTarget("conv-A");
    const targetB = getComposerReferenceTarget("conv-B");
    assert.ok(targetA && targetB);
    targetA.insertRef({ key: "ext:1", kind: "external_resource", title: "Spec A" });
    assert.equal(inserted["conv-A"].length, 1);
    assert.equal(inserted["conv-B"].length, 0, "conv-A insert must NEVER leak into conv-B");
    assert.equal(targetA.recordsRef.current.has("ext:1"), true);
    assert.equal(targetB.recordsRef.current.has("ext:1"), false);

    // B3: Dual-mounted panels for the SAME conversation (e.g. ChatTab + ProjectChatDock)
    // Unmounting ProjectChatDock MUST NOT delete ChatTab's live registration!
    const PanelADock = makePanel("conv-A");
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PanelA, { key: "chat-tab" }),
          React.createElement(PanelADock, { key: "project-dock" }),
          React.createElement(PanelB, { key: "conv-b" }),
        ),
      );
    });
    await act(async () => {
      // Unmount ONLY the ProjectChatDock copy of conv-A
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PanelA, { key: "chat-tab" }),
          React.createElement(PanelB, { key: "conv-b" }),
        ),
      );
    });
    const survivingA = getComposerReferenceTarget("conv-A");
    assert.ok(survivingA, "B3: unmounting ProjectChatDock MUST NOT erase ChatTab's composer target");
    survivingA.insertRef({ key: "ext:2", kind: "external_resource", title: "Spec A After Dock Close" });
    assert.equal(inserted["conv-A"].length, 2, "B3: surviving ChatTab target still receives inserts");
    assert.equal(inserted["conv-B"].length, 0, "B3: still zero leak into conv-B");

    await act(async () => {
      root.unmount();
    });
    assert.equal(getComposerReferenceTarget("conv-A"), null, "unmount cleans up registry cleanly");
    assert.equal(getComposerReferenceTarget("conv-B"), null);
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Node = prevGlobals.Node;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
  }
});

test("auxTabDisplayFilter hides aux-hosted CoBrowser tabs in main window with zero placeholder, falls back to remaining tabs, and collapses locally when empty", async () => {
  const {
    filterMainVisibleCobrowserTabs,
    pickMainFallbackAfterAuxMove,
    decideEmptyMainPaneAfterAuxMove,
  } = await import("../src/components/auxTabDisplayFilter.mjs");
  const {
    registerCobrowserShowDocHost,
    getCobrowserShowDocHost,
  } = await import("../src/lib/cobrowserShowDocBridge.js");

  // 1. Dual-mounted showDoc host Set safety (matches B3)
  const host1 = { id: "chat-tab", isActive: () => true };
  const host2 = { id: "project-dock", isActive: () => false };
  const off1 = registerCobrowserShowDocHost("conv-A", host1);
  const off2 = registerCobrowserShowDocHost("conv-A", host2);
  assert.equal(getCobrowserShowDocHost("conv-A"), host1);
  off2();
  assert.equal(getCobrowserShowDocHost("conv-A"), host1, "unmounting 2nd showDoc host must not remove 1st");
  off1();
  assert.equal(getCobrowserShowDocHost("conv-A"), null);

  // 2. Moving 1 of 2 local tabs (shared + legacy) hides ONLY the moved tab in main, preserving the other
  const sharedTabs = [
    { shared_tab_id: "s1", title: "Moved Shared" },
    { shared_tab_id: "s2", title: "Remaining Shared" },
  ];
  const liveTabs = [
    { id: "w1", sharedTabId: "s1" },
    { id: "w2", sharedTabId: "s2" },
    { id: "w3" },
  ];
  const legacyTabs = [
    { globalId: "dev1:w3", localId: "w3", isCurrentDevice: true, live: true, title: "Legacy Live" },
    { globalId: "dev2:r1", localId: "r1", isCurrentDevice: false, live: false, title: "Remote Peer Tab" },
  ];
  const placements = {
    "cobrowser:w1": { kind: "cobrowser", itemId: "w1", hostWindowId: "aux-1", ownerConversationId: "conv-A" },
  };
  const filtered1 = filterMainVisibleCobrowserTabs({
    presentedSharedTabs: sharedTabs,
    allTabs: legacyTabs,
    liveTabs,
    targetDeviceId: "dev1",
    localDeviceId: "dev1",
    placements,
  });
  assert.deepEqual(filtered1.visibleSharedTabs.map((s) => s.shared_tab_id), ["s2"]);
  assert.equal(filtered1.hiddenAuxCount, 1);
  assert.equal(filtered1.visibleLegacyTabs.length, 2, "remote peer tab & remaining local tab remain visible");
  const fb1 = pickMainFallbackAfterAuxMove({
    visibleSharedTabs: filtered1.visibleSharedTabs,
    visibleLegacyTabs: filtered1.visibleLegacyTabs,
    liveTabs: liveTabs.filter((t) => t.id !== "w1"),
    localDeviceId: "dev1",
  });
  assert.equal(fb1.kind, "shared");
  assert.equal(fb1.sharedTabId, "s2", "prefers remaining live shared tab");

  // 3. Moving ALL local tabs while a remote peer tab remains -> NEVER collapses or deletes the remote tab
  const allLocalMoved = {
    "cobrowser:w1": { hostWindowId: "aux-1", ownerConversationId: "conv-A" },
    "cobrowser:w2": { hostWindowId: "aux-1", ownerConversationId: "conv-A" },
    "cobrowser:w3": { hostWindowId: "aux-1", ownerConversationId: "conv-A" },
  };
  const filteredWithRemote = filterMainVisibleCobrowserTabs({
    presentedSharedTabs: sharedTabs,
    allTabs: legacyTabs,
    liveTabs,
    targetDeviceId: "dev1",
    localDeviceId: "dev1",
    placements: allLocalMoved,
  });
  assert.equal(filteredWithRemote.visibleSharedTabs.length, 0);
  assert.deepEqual(filteredWithRemote.visibleLegacyTabs.map((t) => t.globalId), ["dev2:r1"]);
  const collapseWithRemote = decideEmptyMainPaneAfterAuxMove({
    visibleSharedCount: filteredWithRemote.visibleSharedTabs.length,
    visibleLegacyCount: filteredWithRemote.visibleLegacyTabs.length,
    hiddenAuxCount: filteredWithRemote.hiddenAuxCount,
    activeLayoutModes: ["cobrowser"],
  });
  assert.equal(collapseWithRemote.shouldCollapse, false, "remote peer tab keeps main CoBrowser pane open");

  // 4. Moving ALL tabs when NO remote/internal/private tabs remain -> naturally collapses locally
  const collapseSolo = decideEmptyMainPaneAfterAuxMove({
    visibleSharedCount: 0,
    visibleLegacyCount: 0,
    internalTabCount: 0,
    hasPrivateTabs: false,
    openingPage: false,
    hiddenAuxCount: 1,
    activeLayoutModes: ["cobrowser"],
  });
  assert.deepEqual(collapseSolo, { shouldCollapse: true, collapseAction: "minimize-pane", fallbackMode: null });

  const collapseWithCowriter = decideEmptyMainPaneAfterAuxMove({
    visibleSharedCount: 0,
    visibleLegacyCount: 0,
    internalTabCount: 0,
    hasPrivateTabs: false,
    openingPage: false,
    hiddenAuxCount: 1,
    activeLayoutModes: ["cowriter", "cobrowser"],
  });
  assert.deepEqual(collapseWithCowriter, { shouldCollapse: true, collapseAction: "local-collapse", fallbackMode: "cowriter" });

  // 5. Reclaiming w1 makes it immediately reappear in main window
  const afterReclaim = filterMainVisibleCobrowserTabs({
    presentedSharedTabs: sharedTabs,
    allTabs: legacyTabs,
    liveTabs,
    targetDeviceId: "dev1",
    localDeviceId: "dev1",
    placements: {},
  });
  assert.deepEqual(afterReclaim.visibleSharedTabs.map((s) => s.shared_tab_id), ["s1", "s2"]);
  assert.equal(afterReclaim.hiddenAuxCount, 0);

  // 6. Verify CobrowserPane.jsx no longer renders any "已移出" / aux-detached placeholder card!
  const paneSrc = fs.readFileSync(
    path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/components/CobrowserPane.jsx"),
    "utf8",
  );
  assert.equal(paneSrc.includes("此标签页已在独立辅助窗口打开"), false, "CobrowserPane must NOT render moved-out placeholder card");
  assert.equal(paneSrc.includes('data-native-viewport-surface="aux-detached"'), false, "CobrowserPane must NOT render aux-detached placeholder surface");
});

test("StandaloneCobrowserPane hides aux-hosted tabs in DOM, switches to remaining tab, and restores on reclaim", async () => {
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
    requestAnimationFrame: globalThis.requestAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };

  const visibleCalls = [];
  const cmdCalls = [];
  let auxGlobalCb = null;
  dom.window.browser = {
    attachUI: async () => ({ ok: true }),
    detachUI: async () => ({ ok: true }),
    command: async (cmd, args) => {
      cmdCalls.push({ cmd, args });
      if (cmd === "tab.list") {
        return {
          ok: true,
          result: {
            tabs: [
              { id: "s-1", title: "Alpha Tab", url: "https://a.example" },
              { id: "s-2", title: "Beta Tab", url: "https://b.example" },
            ],
            activeId: "s-1",
          },
        };
      }
      return { ok: true };
    },
    onState: () => () => {},
    onWebAuthnWaiting: () => () => {},
    getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
    setBounds: async () => ({ ok: true }),
    setVisible: async (v, _g, _o, reason) => {
      visibleCalls.push({ visible: v, reason });
      return { ok: true };
    },
  };
  dom.window.flopsCore = {
    auxWorkspace: {
      getState: async () => ({ ok: true, state: { placements: {}, auxWindows: [] } }),
      onGlobalState: (cb) => { auxGlobalCb = cb; return () => {}; },
    },
  };

  const abs = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/components/StandaloneCobrowserPane.jsx");
  const filterMod = await import("../src/components/auxTabDisplayFilter.mjs");
  const code = babel.transformSync(fs.readFileSync(abs, "utf8"), {
    filename: abs,
    presets: ["@babel/preset-react"],
    plugins: ["@babel/plugin-transform-modules-commonjs"],
    babelrc: false,
    configFile: false,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") return new Proxy({}, { get: () => () => null });
      if (id.endsWith(".css")) return {};
      if (id.endsWith("CobrowserDialog.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("browserOcclusionRegistry.js")) return { useIsBrowserOccluded: () => false };
      if (id.endsWith("auxTabDisplayFilter.mjs")) return filterMod;
      return require(id);
    },
    mod,
    mod.exports,
  );
  const StandaloneCobrowserPane = mod.exports.default;
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => {
      root.render(React.createElement(StandaloneCobrowserPane, { active: true }));
    });
    const tabTexts = () => [...dom.window.document.querySelectorAll(".standalone-cobrowser__tab-title")].map((n) => n.textContent);
    assert.deepEqual(tabTexts(), ["Alpha Tab", "Beta Tab"]);

    // Move s-1 to aux-1 -> s-1 hidden from DOM tablist, s-2 auto-activated locally!
    await act(async () => {
      auxGlobalCb({ placements: { "cobrowser:s-1": { hostWindowId: "aux-1", ownerConversationId: "__global__" } } });
    });
    assert.deepEqual(tabTexts(), ["Beta Tab"], "aux-hosted tab s-1 disappears with zero placeholder");
    assert.ok(cmdCalls.some((c) => c.cmd === "tab.activate" && c.args?.id === "s-2"), "auto-activates remaining tab s-2");

    // Move s-2 to aux-1 too -> 0 visible tabs, native view hidden cleanly!
    await act(async () => {
      auxGlobalCb({
        placements: {
          "cobrowser:s-1": { hostWindowId: "aux-1", ownerConversationId: "__global__" },
          "cobrowser:s-2": { hostWindowId: "aux-1", ownerConversationId: "__global__" },
        },
      });
    });
    assert.deepEqual(tabTexts(), []);
    assert.equal(visibleCalls.at(-1)?.visible, false, "native view hides when all standalone tabs are in aux");

    // Reclaim s-1 -> s-1 immediately reappears!
    await act(async () => {
      auxGlobalCb({
        placements: {
          "cobrowser:s-2": { hostWindowId: "aux-1", ownerConversationId: "__global__" },
        },
      });
    });
    assert.deepEqual(tabTexts(), ["Alpha Tab"], "reclaimed tab immediately reappears in main");

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Node = prevGlobals.Node;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
  }
});
