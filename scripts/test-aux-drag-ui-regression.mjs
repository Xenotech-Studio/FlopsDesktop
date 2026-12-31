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

// Initialize react-dom while a DOM window with CompositionEvent exists so React enables real
// `compositionstart`/`compositionend` synthetic event dispatch (not IE fallback) for real Slate IME tests.
{
  const bootDom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = bootDom.window;
  globalThis.document = bootDom.window.document;
  require("react-dom/client");
  globalThis.window = prevWin;
  globalThis.document = prevDoc;
  bootDom.window.close();
}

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
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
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
  const ptrDragMod = await import("../src/lib/cobrowserPointerTabDrag.mjs");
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
      if (id.endsWith("cobrowserPointerTabDrag.mjs")) return ptrDragMod;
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
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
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
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };

  const calls = { reclaimItem: [], reclaimConv: [], closeItem: [], closeConv: [], syncConv: [], browserAction: [] };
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
    closeItem: (key) => { calls.closeItem.push({ key }); return Promise.resolve({ ok: true }); },
    closeConversation: (cid) => { calls.closeConv.push({ cid }); return Promise.resolve({ ok: true }); },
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

  const auxBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileCjs("src/lib/cobrowserShowDocBridge.js"))(
    (id) => require(id),
    auxBridgeMod,
    auxBridgeMod.exports,
  );

  const ptrDragMod = await import("../src/lib/cobrowserPointerTabDrag.mjs");
  const zoomMod = await import("../src/lib/cobrowserZoom.mjs");
  const auxIpcErrorMod = await import("../src/lib/auxIpcError.mjs");
  const tabDragSessionMod = { exports: {} };
  new Function("require", "module", "exports", compileCjs("src/flops-chat-ui/tabDragSession.js"))(
    (id) => require(id),
    tabDragSessionMod,
    tabDragSessionMod.exports,
  );
  const auxRootMod = { exports: {} };
  new Function("require", "module", "exports", compileCjs("src/components/AuxWorkspaceWindowRoot.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") return lucide;
      if (id.endsWith("CobrowserChromeShared.jsx")) return sharedMod.exports;
      if (id.endsWith("CobrowserAddressBarControls.jsx")) {
        return {
          __esModule: true,
          CobrowserBookmarkStarButton: () => null,
          CobrowserAddressTrailingControls: () => null,
        };
      }
      if (id.endsWith("CobrowserDialog.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("ExternalReferenceCard.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("ExternalWaitCard.jsx")) return { __esModule: true, default: () => null };
      if (id.endsWith("cobrowserShowDocBridge.js")) return auxBridgeMod.exports;
      if (id.endsWith("cobrowserPointerTabDrag.mjs")) return ptrDragMod;
      if (id.endsWith("cobrowserZoom.mjs")) return zoomMod;
      if (id.endsWith("auxIpcError.mjs")) return auxIpcErrorMod;
      if (id.endsWith("tabDragSession.js")) return tabDragSessionMod.exports;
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

    const innerCloseBtn = dom.window.document.querySelector("#inner-tabs .browser-tab-close");
    const innerIcon = innerCloseBtn?.querySelector("svg");
    assert.ok(innerIcon && innerIcon.classList.contains("lucide-x"), "Layer-2 aux tab reuses main X close icon");
    await act(async () => {
      innerCloseBtn.click();
    });
    assert.deepEqual(calls.closeItem, [{ key: "cobrowser:win-a1" }]);

    const convCloseBtn = dom.window.document.querySelector('[data-close-conversation-id="conv-A"]');
    const convIcon = convCloseBtn?.querySelector("svg");
    assert.ok(convIcon && convIcon.classList.contains("lucide-x"), "Layer-1 conversation tab reuses main X close icon");
    await act(async () => {
      convCloseBtn.click();
    });
    assert.deepEqual(calls.closeConv, [{ cid: "conv-A" }]);
    assert.equal(calls.syncConv.length, 0, "clicking close button on conv tab must stopPropagation and NOT trigger syncConv");

    // Right-click menus provide lossless reclaim for both Layer 2 and Layer 1
    await act(async () => {
      dom.window.document.querySelector('#inner-tabs [data-item-key="cobrowser:win-a1"]').dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      dom.window.document.querySelector('[data-action="reclaim-item"]').click();
    });
    assert.deepEqual(calls.reclaimItem, [{ key: "cobrowser:win-a1", activate: true }]);

    await act(async () => {
      dom.window.document.querySelector('[data-conversation-id="conv-A"]').dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      dom.window.document.querySelector('[data-action="reclaim-conversation"]').click();
    });
    assert.deepEqual(calls.reclaimConv, [{ cid: "conv-A", activate: true }]);

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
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
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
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

  const inserted = { "conv-A-tab": [], "conv-A-dock": [], "conv-B": [] };
  const focusCalls = { "conv-A-tab": 0, "conv-A-dock": 0, "conv-B": 0 };
  function makePanel(cid, bucketKey) {
    return function Panel({ isActive = true }) {
      const recordsRef = useRef(new Map());
      // Exact MiniSlateComposer imperative handle shape: NO DOM geometry methods
      // (no getClientRects / offsetParent / isConnected) so R1 is tested honestly!
      const composerRef = useRef({
        beginRefPill(preview, hooks) {
          return {
            active: true,
            resolve(full) {
              hooks.onReady(full);
              inserted[bucketKey].push(full);
              return true;
            },
            reject() {},
          };
        },
        getRefKeys: () => [...recordsRef.current.keys()],
        focus() { focusCalls[bucketKey] += 1; },
      });
      useComposerReferences({ composerRef, recordsRef, scope: cid, formatTitle: (s) => s, isActive });
      return null;
    };
  }
  const PanelATab = makePanel("conv-A", "conv-A-tab");
  const PanelADock = makePanel("conv-A", "conv-A-dock");
  const PanelB = makePanel("conv-B", "conv-B");
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PanelATab, { key: "chat-tab", isActive: true }),
          React.createElement(PanelB, { key: "conv-b", isActive: false }),
        ),
      );
    });
    const targetA = getComposerReferenceTarget("conv-A");
    const targetB = getComposerReferenceTarget("conv-B");
    assert.ok(targetA && targetB);
    targetA.insertRef({ key: "ext:1", kind: "external_resource", title: "Spec A" }, { focus: false });
    assert.equal(inserted["conv-A-tab"].length, 1);
    assert.equal(inserted["conv-B"].length, 0, "conv-A insert must NEVER leak into conv-B");
    assert.equal(focusCalls["conv-A-tab"], 0, "focus: false must NOT call composer.focus()");

    // R1: Dual-mounted panels for the SAME conversation (ChatTab active + ProjectChatDock inactive mounted LATER)
    // getComposerReferenceTarget MUST return active ChatTab, NEVER hidden later-mounted ProjectChatDock!
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PanelATab, { key: "chat-tab", isActive: true }),
          React.createElement(PanelADock, { key: "project-dock", isActive: false }),
          React.createElement(PanelB, { key: "conv-b", isActive: false }),
        ),
      );
    });
    const activeTargetA = getComposerReferenceTarget("conv-A");
    assert.equal(activeTargetA.isActive(), true, "R1: must pick active ChatTab over later-mounted inactive ProjectChatDock");
    activeTargetA.insertRef({ key: "ext:r1-active-tab", kind: "external_resource", title: "Visible Tab Ref" }, { focus: false });
    assert.equal(inserted["conv-A-tab"].length, 2, "R1: ref must land in visible ChatTab composer");
    assert.equal(inserted["conv-A-dock"].length, 0, "R1: ref must NOT be hijacked by hidden ProjectChatDock");

    // Flip active to ProjectChatDock -> now ProjectChatDock receives inserts!
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PanelATab, { key: "chat-tab", isActive: false }),
          React.createElement(PanelADock, { key: "project-dock", isActive: true }),
          React.createElement(PanelB, { key: "conv-b", isActive: false }),
        ),
      );
    });
    const dockTargetA = getComposerReferenceTarget("conv-A");
    dockTargetA.insertRef({ key: "ext:r1-active-dock", kind: "external_resource", title: "Visible Dock Ref" }, { focus: false });
    assert.equal(inserted["conv-A-dock"].length, 1, "R1: ref lands in ProjectChatDock when dock is active");

    // B3: Unmount ProjectChatDock -> ChatTab stays registered and receives inserts!
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PanelATab, { key: "chat-tab", isActive: true }),
          React.createElement(PanelB, { key: "conv-b", isActive: false }),
        ),
      );
    });
    const survivingA = getComposerReferenceTarget("conv-A");
    assert.ok(survivingA, "B3: unmounting ProjectChatDock MUST NOT erase ChatTab's composer target");
    survivingA.insertRef({ key: "ext:2", kind: "external_resource", title: "Spec A After Dock Close" }, { focus: false });
    assert.equal(inserted["conv-A-tab"].length, 3, "B3: surviving ChatTab target still receives inserts");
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
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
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
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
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
  const ptrDragMod = await import("../src/lib/cobrowserPointerTabDrag.mjs");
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
      if (id.endsWith("cobrowserPointerTabDrag.mjs")) return ptrDragMod;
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
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
  }
});

test("REAL ChatConversationPanel production lifecycle: R1 active target, B2-a/S4 repeated showDocument, R3 out-of-root after collapse + cancel, R4 local multi-editor collapse/reclaim without server write", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
    navigator: globalThis.navigator,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const auxListeners = new Set();
  const patchLayoutCalls = [];
  const cobrowserPropsByPanel = {};
  const cocoderPropsByPanel = {};
  const cowriterMounted = {};
  const addRootModalByPanel = {};
  const composerInserts = [];
  let convLayoutResponse = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };

  dom.window.flopsCore = {
    patchCowriterLayout: async (payload) => {
      patchLayoutCalls.push(payload);
      return { ok: true };
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: convLayoutResponse,
        messages: [],
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: {
      command: async (cmd, args) => {
        if (cmd === "showdoc.resolve") {
          const p = String(args?.path || "");
          const roots = Array.isArray(args?.roots) ? args.roots : [];
          const hit = roots.find((r) => p === r || p.startsWith(`${r}/`)) || null;
          return {
            ok: true,
            result: {
              ok: true,
              exists: true,
              kind: "file",
              realPath: p,
              matchedRoot: hit ? { path: hit, realPath: hit } : null,
              openPath: hit ? p : "",
            },
          };
        }
        return { ok: true };
      },
    },
    auxWorkspace: {
      onGlobalState: (cb) => {
        auxListeners.add(cb);
        return () => auxListeners.delete(cb);
      },
    },
  };

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  // Load REAL production modules for useComposerReferences & cobrowserShowDocBridge!
  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const { getComposerReferenceTarget } = useComposerRefsMod.exports;

  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))(
    (id) => require(id),
    showDocBridgeMod,
    showDocBridgeMod.exports,
  );
  const { getCobrowserShowDocHost } = showDocBridgeMod.exports;

  const statCalls = [];
  const StubComp = () => null;
  const FakeComposer = React.forwardRef((props, ref) => {
    React.useImperativeHandle(ref, () => ({
      beginRefPill(preview, hooks) {
        return {
          active: true,
          resolve(full) {
            hooks.onReady(full);
            composerInserts.push({ key: full.key, title: full.title, active: props.__panelActive });
            return true;
          },
          reject() {},
        };
      },
      getRefKeys: () => [],
      focus() {},
      getText: () => "",
      setText() {},
      clear() {},
      cancelPendingRefs() {},
    }), [props.__panelActive]);
    return null;
  });

  const MockCobrowserPane = (props) => {
    cobrowserPropsByPanel[props.conversationId] = props;
    React.useEffect(() => () => {
      if (cobrowserPropsByPanel[props.conversationId] === props) {
        cobrowserPropsByPanel[props.conversationId] = null;
      }
    }, [props]);
    return React.createElement("div", { "data-testid": `cobrowser-${props.conversationId}` });
  };
  const MockCowriterPane = (props) => {
    cowriterMounted[props.conversationId] = true;
    React.useEffect(() => () => { cowriterMounted[props.conversationId] = false; }, [props.conversationId]);
    return React.createElement("div", { "data-testid": `cowriter-${props.conversationId}` });
  };
  const MockCocoderPane = (props) => {
    cocoderPropsByPanel[props.conversationId] = props;
    return React.createElement("div", { "data-testid": `cocoder-${props.conversationId}` });
  };
  const MockAddRootModal = (props) => {
    addRootModalByPanel[props.title] = props;
    React.useEffect(() => () => { delete addRootModalByPanel[props.title]; }, [props.title]);
    return React.createElement("div", { "data-testid": "cocoder-add-root-modal" });
  };
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});

  const STABLE_EMPTY_ARR = [];
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR,
    attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {},
    handleAttachmentFiles: () => {},
    handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {},
    clearPendingAttachments: () => {},
    replacePendingAttachments: () => {},
    removePendingAttachmentsByIds: () => {},
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_EMPTY_OBJ = {};
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) {
      if (p === "then") return undefined;
      return noopFnProxy;
    },
  });
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );

  const panelCode = compileFile("src/components/ChatConversationPanel.jsx");
  const panelMod = { exports: {} };
  new Function("require", "module", "exports", panelCode)(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
      if (id.endsWith(".css")) return {};
      if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
      if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
      if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: MockCobrowserPane };
      if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: MockCowriterPane };
      if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: MockCocoderPane };
      if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: MockAddRootModal };
      if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: FakeComposer };
      if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
        return {
          rootFromId: (rid) => {
            const s = String(rid || "");
            const idx = s.indexOf(":");
            return idx > 0 ? { id: s, deviceId: s.slice(0, idx), path: s.slice(idx + 1) } : null;
          },
          rootIdFor: (d, p) => `${d}:${p}`,
          parseRootId: (rid) => {
            const s = String(rid || "");
            const idx = s.indexOf(":");
            return idx > 0 ? { deviceId: s.slice(0, idx), path: s.slice(idx + 1) } : null;
          },
          pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
          isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
          cocoderStatFile: async ({ deviceId, path: p }) => {
            statCalls.push({ deviceId, path: p });
            return { exists: true, size: 12 };
          },
          cocoderListDir: async () => ({ entries: [] }),
          cocoderListDevices: async () => STABLE_DEVICES,
          cocoderListAgentTerminals: async () => [],
          cocoderResolveWorkspaceRoot: async () => null,
        };
      }
      if (id.endsWith("cocoderRefWorkspacePick.js")) {
        return {
          formatCocoderOpenErrorMessage: () => "err",
          isUnknownStatToolError: () => false,
          mergePickModalDevices: (d) => d || [],
          normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }),
          resolvePickedTargetPath: () => ({ ok: true }),
          showDocReasonFromError: () => "error",
          suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, ""),
        };
      }
      if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) {
        return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
      }
      if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
        return new Proxy(
          {
            readChatLayoutMap: () => ({}),
            writeChatLayoutMap: () => {},
            normalizeCowriterLayoutFromSaved: () => null,
            resolveCowriterLayoutFromServerIds: async (ids, active) => ({
              openDocIds: Array.isArray(ids) ? ids : [],
              activeDocId: active || (Array.isArray(ids) ? ids[0] : null) || null,
            }),
            focusOptionsFromServerFocus: () => null,
          },
          { get: (t, p) => (p in t ? t[p] : () => 480) },
        );
      }
      if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) {
        const store = new Map();
        return {
          LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
          lsGet: (k, d = null) => (store.has(k) ? store.get(k) : d),
          lsSet: (k, v) => { if (v == null) store.delete(k); else store.set(k, v); },
          lsSubscribe: () => () => {},
        };
      }
      if (id.endsWith("appForeground.js")) {
        return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
      }
      if (id.endsWith("conversationResumeInbox.js")) {
        return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
      }
      if (id.endsWith("focusActiveComposer.mjs")) {
        return {
          activeComposerFocusRegistry: { register: () => () => {} },
          clearComposerPillFocusCue: () => {},
          triggerComposerPillFocusCue: () => {},
        };
      }
      if (id.endsWith("externalUrlRouter.js")) {
        return { registerActiveUrlOpener: () => () => {} };
      }
      if (id.endsWith("remoteMicStore.jsx")) {
        return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
      }
      if (id.endsWith("mergeCallDocumentBlocks.js")) {
        return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
      }
      if (id.endsWith("localDictationStore.jsx")) {
        return { useLocalDictation: () => STABLE_DICTATION };
      }
      if (id.endsWith("useContextUsage.js")) {
        return { useContextUsage: () => STABLE_CTX_USAGE };
      }
      if (id.endsWith("useThinkingStrength.js")) {
        return { useThinkingStrength: () => ["medium", () => {}] };
      }
      if (id.endsWith("useSpeedPreference.js")) {
        return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
      }
      if (id.endsWith("useReplyRecommendations.js")) {
        return { useReplyRecommendations: () => STABLE_REPLY_RECS };
      }
      if (id.endsWith("flops-chat-ui")) {
        return new Proxy(
          {
            useTopBarWidgets: () => STABLE_TOP_WIDGETS,
            useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
            FlowDocItemMetaProvider: PassThroughProvider,
            ChatScrollRootContext: EmptyContext,
            ConversationAttachmentsContext: EmptyContext,
            ConversationDefaultExecutorContext: EmptyContext,
            CocoderRefContext: EmptyContext,
            CocoderWorkspaceContext: EmptyContext,
            ModelVisionContext: EmptyContext,
            RegenerateConfirmModal: StubComp,
            UsageHoverTooltip: StubComp,
            ComposerAutoOpenPackagesHint: StubComp,
            DirectSubagentComposerBar: StubComp,
            resolveContextCompressDividerPlacement: () => null,
            latestTaskJump: () => null,
            readCoplannerFocusWatermark: () => 0,
            writeCoplannerFocusWatermark: () => {},
            resolvePendingAutoOpenPackages: () => null,
            applyToolPackageNavResultToOpened: (x) => x,
            buildSlashSkillPayload: () => ({}),
            recordSlashRecentUsage: () => {},
            isDirectSubagentQueueItem: () => false,
            detectDirectSubagentCommand: () => null,
            DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off",
            DIRECT_SUBAGENT_SOURCE: "direct",
            WIDGET_ECHO_EVENT: "e",
            WIDGET_ECHO_ACK_EVENT: "a",
            WIDGET_ECHO_MAX_TEXT: 100,
            WIDGET_ECHO_QUEUE_SOFT_MAX: 5,
            formatWidgetEcho: () => "",
          },
          { get: (t, p) => (p in t ? t[p] : StubComp) },
        );
      }
      if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) {
        return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
      }
      if (id.includes("chatImageAttachments")) {
        return {
          useChatImageAttachments: () => STABLE_ATTACHMENTS_HOOK,
          getReadyAttachmentsForSend: () => STABLE_EMPTY_ARR,
          getQueueableImageAttachments: () => STABLE_EMPTY_ARR,
          buildChatOutboundMessage: (x) => x,
        };
      }
      if (id.endsWith("inputPresentation.mjs")) {
        return {
          startInputPresentation: () => ({}),
          projectInputPresentation: (msgs) => ({ messages: Array.isArray(msgs) ? msgs : [], queue: [], retries: [], pending: [] }),
          reconcilePendingPresentation: () => ({}),
        };
      }
      if (id.endsWith("replyRecommendationsState.js")) {
        return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
      }
      if (id.endsWith("draftContinuationState.js")) {
        return new Proxy(
          { IDLE_DRAFT_CONTINUATION: { status: "idle" }, resolveEffectiveRecommendationDisplay: () => ({ items: [] }) },
          { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) },
        );
      }
      if (id.endsWith("workspaceTabBadges.js")) {
        return {
          mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }),
        };
      }
      if (id.endsWith("activeRunFollow.js")) {
        return {
          chatStreamRunId: () => "",
          classifyActiveRun: () => ({ kind: "none" }),
          isRunAlreadyActiveError: () => false,
        };
      }
      if (id.endsWith("injectionIdentity.mjs")) {
        return {
          injectionBlocks: () => [],
          reconcileInjections: (msgs) => (Array.isArray(msgs) ? msgs : []),
          upsertTriggerTaskEventMessage: (msgs) => (Array.isArray(msgs) ? msgs : []),
        };
      }
      if (id.endsWith("messageTransform.js")) {
        return {
          rawMessagesToLocal: () => [],
          truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []),
          mapRawMessageIndexToLocalAssistantIndex: () => -1,
          resolveLocalAssistantIndexFromRawUsageIndex: () => -1,
        };
      }
      if (id.endsWith("bootWorkspaceLayoutHint.js")) {
        return { resolveBootWorkspaceHint: () => null };
      }
      if (id.endsWith("DocTreeManager.js")) {
        return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
      }
      if (id.includes("cocoderTerminal")) {
        return new Proxy(
          {
            splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }),
            reconcileTerminalLayoutSync: () => ({
              resolvedTerms: STABLE_EMPTY_ARR,
              resolvedNames: STABLE_EMPTY_OBJ,
              resolvedActiveTerm: null,
              nextPending: STABLE_EMPTY_OBJ,
              droppedPending: STABLE_EMPTY_ARR,
            }),
            pruneExitedTermKeys: () => STABLE_EMPTY_ARR,
            pruneTermGoneInfo: () => STABLE_EMPTY_OBJ,
          },
          { get: (t, p) => (p in t ? t[p] : () => null) },
        );
      }
      if (id.includes("cocoderLayoutPrefs")) {
        return {
          splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }),
          cocoderPrefKey: (k, v) => `pref:${k}=${v}`,
        };
      }
      if (id.endsWith("cocoderIdentity.js")) {
        const mod = { exports: {} };
        new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))(
          (sub) => require(sub),
          mod,
          mod.exports,
        );
        return mod.exports;
      }
      return genericExportProxy;
    },
    panelMod,
    panelMod.exports,
  );
  const ChatConversationPanel = panelMod.exports.default;
  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1" };
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    // Mount REAL ChatConversationPanel for conv-A (active) + background conv-BG (inactive)
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ChatConversationPanel, {
            key: "conv-A",
            panelId: "conv-A",
            isActive: true,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
          React.createElement(ChatConversationPanel, {
            key: "conv-BG",
            panelId: "conv-BG",
            isActive: false,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
        ),
      );
    });
    // Allow hydration promises to flush
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    const hostA = getCobrowserShowDocHost("conv-A");
    assert.ok(hostA, "B2-a/S4: REAL ChatConversationPanel registers showDoc host at conversation level");
    assert.equal(hostA.isActive(), true, "R3: host.isActive reflects conversation isActive === true");
    assert.equal(getCobrowserShowDocHost("conv-BG")?.isActive(), false, "inactive panel reports isActive === false");
    assert.ok(cobrowserPropsByPanel["conv-A"], "CoBrowser mounted initially");
    patchLayoutCalls.length = 0;

    // 1. Multi-editor pure local collapse: CoWriter + CoBrowser open -> onLocalCollapseEmpty({ fallbackMode: "cowriter" })
    await act(async () => {
      cobrowserPropsByPanel["conv-A"].onLocalCollapseEmpty({ fallbackMode: "cowriter" });
    });
    assert.equal(cobrowserPropsByPanel["conv-A"], null, "CoBrowser pane unmounted cleanly on local collapse (no placeholder)");
    assert.equal(cowriterMounted["conv-A"], true, "Other collaborative editor (CoWriter) preserved!");
    assert.equal(patchLayoutCalls.length, 0, "R4: local collapse MUST NOT write server cowriter_layout");

    // 2. R3: Even with CoBrowser locally collapsed & unmounted, hostA.isActive() is STILL true -> out-of-root opens CocoderAddRootModal!
    assert.equal(getCobrowserShowDocHost("conv-A").isActive(), true, "R3: hostA stays active after CoBrowser collapses!");
    let outOfRootPromise;
    await act(async () => {
      outOfRootPromise = getCobrowserShowDocHost("conv-A").onShowDocument({
        deviceId: "dev1",
        path: "/outside/secret.md",
        kind: "file",
        inRoots: false,
        suggestDir: "/outside",
      });
    });
    assert.ok(
      dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]'),
      "R3: out-of-root showDocument opens CocoderAddRootModal while conv-A is active even after CoBrowser collapsed",
    );
    // R4-minor: cancelling via cancelShowDocumentPick resolves cleanly and closes modal!
    await act(async () => {
      getCobrowserShowDocHost("conv-A").cancelShowDocumentPick();
    });
    const outOfRootRes = await outOfRootPromise;
    assert.equal(outOfRootRes.success, false);
    assert.equal(outOfRootRes.reason, "cancelled");
    assert.equal(dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]'), null, "R4-minor: modal closed cleanly on cancel");

    // 3. R4: Reclaim tab for conv-A restores CoBrowser locally with ZERO server layout writes!
    patchLayoutCalls.length = 0;
    await act(async () => {
      for (const cb of auxListeners) {
        cb({
          activateInMain: true,
          reclaimedItems: [{ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-A" }],
        });
      }
    });
    assert.ok(cobrowserPropsByPanel["conv-A"], "Reclaim restores CoBrowser locally when auto-collapsed");
    assert.equal(patchLayoutCalls.length, 0, "R4: reclaim restore MUST NOT mutate server cowriter_layout");

    // 4. B2-a / S4: Consecutive showDocument calls (#1 switches to Cocoder & unmounts CoBrowser, #2 STILL SUCCEEDS!)
    const resolved1 = await getCobrowserShowDocHost("conv-A").resolvePath("dev1", "/work/first.js");
    assert.equal(Boolean(resolved1?.matchedRoot), true, "showDoc resolve uses real conversation cocoderRoots");
    let showRes1;
    await act(async () => {
      showRes1 = await getCobrowserShowDocHost("conv-A").onShowDocument({
        deviceId: "dev1",
        path: "/work/first.js",
        kind: "file",
        inRoots: true,
      });
    });
    assert.equal(showRes1.success, true, "B2-a: 1st showDocument opens file in Cocoder");
    assert.equal(cobrowserPropsByPanel["conv-A"], null, "1st showDocument switched to Cocoder & unmounted CobrowserPane");
    assert.ok(getCobrowserShowDocHost("conv-A"), "B2-a/S4: showDoc host SURVIVES CobrowserPane unmount!");
    let showRes2;
    await act(async () => {
      showRes2 = await getCobrowserShowDocHost("conv-A").onShowDocument({
        deviceId: "dev1",
        path: "/work/second.js",
        kind: "file",
        inRoots: true,
      });
    });
    assert.equal(showRes2.success, true, "B2-a/S4: 2nd consecutive showDocument succeeds in Cocoder mode!");
    assert.equal(statCalls.filter((c) => c.path === "/work/second.js").length, 1);

    // 5. R4: User is now explicitly in Cocoder -> reclaiming a CoBrowser tab MUST NOT hijack Cocoder back to CoBrowser or write server!
    patchLayoutCalls.length = 0;
    await act(async () => {
      for (const cb of auxListeners) {
        cb({
          activateInMain: true,
          reclaimedItems: [{ kind: "cobrowser", itemId: "w2", ownerConversationId: "conv-A" }],
        });
      }
    });
    assert.equal(cobrowserPropsByPanel["conv-A"], null, "R4: reclaim MUST NOT hijack user who explicitly moved to Cocoder");
    assert.equal(patchLayoutCalls.length, 0, "R4: zero server cowriter_layout writes on reclaim");

    // 6. R4: Background conversation (isActive=false) receiving reclaim MUST NOT write server layout!
    await act(async () => {
      for (const cb of auxListeners) {
        cb({
          activateInMain: true,
          reclaimedItems: [{ kind: "cobrowser", itemId: "w-bg", ownerConversationId: "conv-BG" }],
        });
      }
    });
    assert.equal(patchLayoutCalls.length, 0, "R4: background conversation reclaim MUST NOT mutate server layout");

    // 7. R1: Dual-mounted REAL ChatConversationPanel for conv-A (active vs hidden dock) delivers to active panel!
    const targetActiveConvA = getComposerReferenceTarget("conv-A");
    assert.ok(targetActiveConvA && targetActiveConvA.isActive(), "R1: REAL ChatConversationPanel registers isActive into useComposerReferences");

    // 8. B-DOCK: Dual-mounted REAL ChatTab (disableLeftPane=false, isActive=false) + ProjectChatDock (disableLeftPane=true, isActive=true)
    //    for the SAME conversation conv-A, PLUS a dock-only conversation conv-dock-only (no left-pane host at all),
    //    PLUS background conv-BG (disableLeftPane=false, isActive=false).
    patchLayoutCalls.length = 0;
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ChatConversationPanel, {
            key: "conv-A",
            panelId: "conv-A",
            isActive: false,
            disableLeftPane: false,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
          React.createElement(ChatConversationPanel, {
            key: "conv-A-dock",
            panelId: "conv-A",
            isActive: true,
            disableLeftPane: true,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
          React.createElement(ChatConversationPanel, {
            key: "conv-dock-only",
            panelId: "conv-dock-only",
            isActive: true,
            disableLeftPane: true,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
          React.createElement(ChatConversationPanel, {
            key: "conv-BG",
            panelId: "conv-BG",
            isActive: false,
            disableLeftPane: false,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
        ),
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    // B-DOCK core: ProjectChatDock MUST NOT hijack showDocument host when ChatTab is inactive!
    const dualHostA = getCobrowserShowDocHost("conv-A");
    assert.ok(dualHostA, "B-DOCK: ChatTab still provides the showDoc host for conv-A");
    assert.equal(
      dualHostA.isActive(),
      false,
      "B-DOCK: active ProjectChatDock (disableLeftPane=true) MUST NOT hijack showDoc host or report hostActive=true",
    );
    // Out-of-root gate (same condition as src/index.js:2383): !inRoots && !host.isActive() => conversation-inactive
    const outOfRootResolved = await dualHostA.resolvePath("dev1", "/outside/dock-blocked.md");
    assert.equal(Boolean(outOfRootResolved?.matchedRoot), false);
    assert.equal(!outOfRootResolved?.matchedRoot && !dualHostA.isActive(), true, "B-DOCK: out-of-root blocked as conversation-inactive while user is in ProjectChatDock");
    assert.equal(dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]'), null, "B-DOCK: zero orphan CocoderAddRootModal rendered in dock");

    // R1 + B-DOCK coexistence: composer reference target STILL picks the active ProjectChatDock composer!
    const dualComposerA = getComposerReferenceTarget("conv-A");
    assert.ok(dualComposerA && dualComposerA.isActive(), "R1 + B-DOCK: active ProjectChatDock still receives composer references while excluded from showDoc host");

    // B-DOCK dock-only conversation: ZERO left-pane host registered -> getCobrowserShowDocHost returns null!
    assert.equal(
      getCobrowserShowDocHost("conv-dock-only"),
      null,
      "B-DOCK: dock-only conversation with disableLeftPane=true MUST NOT register any showDoc host",
    );
    // Reclaim event targeting dock-only conversation does not mutate server layout
    await act(async () => {
      for (const cb of auxListeners) {
        cb({
          activateInMain: true,
          reclaimedItems: [{ kind: "cobrowser", itemId: "w-dock", ownerConversationId: "conv-dock-only" }],
        });
      }
    });
    assert.equal(patchLayoutCalls.length, 0, "B-DOCK: reclaim targeting disableLeftPane dock writes zero server layout");

    // Background conversation remains isolated & inactive
    assert.equal(getCobrowserShowDocHost("conv-BG")?.isActive(), false, "background conv-BG stays inactive and isolated");

    // Switch back to ChatTab (ChatTab active, ProjectChatDock inactive) -> showDoc host is active again & modal works!
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ChatConversationPanel, {
            key: "conv-A",
            panelId: "conv-A",
            isActive: true,
            disableLeftPane: false,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
          React.createElement(ChatConversationPanel, {
            key: "conv-A-dock",
            panelId: "conv-A",
            isActive: false,
            disableLeftPane: true,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
          React.createElement(ChatConversationPanel, {
            key: "conv-BG",
            panelId: "conv-BG",
            isActive: false,
            disableLeftPane: false,
            session,
            coreApi: dom.window.flopsCore,
            initialCowriterLayout: convLayoutResponse,
          }),
        ),
      );
    });
    assert.equal(getCobrowserShowDocHost("conv-A")?.isActive(), true, "B-DOCK: returning to ChatTab restores host.isActive() === true");
    let reactivatedModalPromise;
    await act(async () => {
      reactivatedModalPromise = getCobrowserShowDocHost("conv-A").onShowDocument({
        deviceId: "dev1",
        path: "/outside/after-return.md",
        kind: "file",
        inRoots: false,
        suggestDir: "/outside",
      });
    });
    assert.ok(dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]'), "B-DOCK: permission modal opens in ChatTab once active again");
    await act(async () => {
      getCobrowserShowDocHost("conv-A").cancelShowDocumentPick();
    });
    const reactivatedRes = await reactivatedModalPromise;
    assert.equal(reactivatedRes.success, false);
    assert.equal(reactivatedRes.reason, "cancelled");
    assert.equal(dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]'), null);

    await act(async () => {
      root.unmount();
    });
    assert.equal(getCobrowserShowDocHost("conv-A"), null, "unmount cleans up showDoc host");
    assert.equal(getCobrowserShowDocHost("conv-BG"), null, "unmount cleans up background showDoc host");
  } finally {
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("resolveCobrowserShowDocPath uses remote /api/cobrowser/exec showdoc.resolve for symlink protection and degrades cleanly on relay failure", async () => {
  const { resolveCobrowserShowDocPath } = await import("../src/lib/cobrowserShowDocBridge.js");
  const relayCalls = [];
  const statCalls = [];

  // 1. Remote FlopsDesktop relay succeeds -> returns realpath check rejecting symlink escape outside root!
  const escaped = await resolveCobrowserShowDocPath({
    deviceId: "dev-remote",
    localDeviceId: "dev-local",
    conversationId: "conv-R",
    path: "/work/link-to-etc-passwd",
    roots: [{ deviceId: "dev-remote", path: "/work" }],
    session: { server_base_url: "https://server.test/", access_token: "tok-1" },
    fetchImpl: async (url, init) => {
      relayCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            ok: true,
            exists: true,
            kind: "file",
            realPath: "/etc/passwd",
            matchedRoot: null,
            openPath: "",
          },
        }),
      };
    },
    statFile: async () => {
      statCalls.push("should-not-run");
      return { exists: true };
    },
    isPathWithinRoot: (p, r) => p === r || p.startsWith(`${r}/`),
  });
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].url, "https://server.test/api/cobrowser/exec");
  assert.equal(relayCalls[0].auth, "Bearer tok-1");
  assert.deepEqual(relayCalls[0].body, {
    device_id: "dev-remote",
    conversation_id: "conv-R",
    command: "showdoc.resolve",
    args: { path: "/work/link-to-etc-passwd", roots: ["/work"] },
  });
  assert.equal(escaped.exists, true);
  assert.equal(escaped.realPath, "/etc/passwd");
  assert.equal(escaped.matchedRoot, null, "remote realpath relay blocks symlink escape outside /work");
  assert.equal(escaped.degraded, undefined);
  assert.equal(statCalls.length, 0);

  // 2. Remote relay unavailable (e.g. non-FlopsDesktop headless executor) -> degrades cleanly to statFile + isPathWithinRoot
  const degraded = await resolveCobrowserShowDocPath({
    deviceId: "dev-headless",
    localDeviceId: "dev-local",
    conversationId: "conv-R",
    path: "/work/app.js",
    roots: [{ deviceId: "dev-headless", path: "/work" }],
    session: { server_base_url: "https://server.test", access_token: "tok-1" },
    fetchImpl: async () => ({ ok: false, status: 502 }),
    statFile: async ({ deviceId, path: p }) => {
      statCalls.push({ deviceId, path: p });
      return { exists: true };
    },
    isPathWithinRoot: (p, r) => p === r || p.startsWith(`${r}/`),
  });
  assert.equal(degraded.exists, true);
  assert.equal(degraded.kind, "file");
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.matchedRoot?.path, "/work");
  assert.equal(statCalls.length, 1);
});

test("REAL ChatTab + ProjectChatDock + ChatConversationPanel + App routing: D1/D2 hidden workspaces, dual-mount, dock-only, safe reveal & honest failure", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const patchLayoutCalls = [];
  const statCalls = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  dom.window.flopsCore = {
    patchCowriterLayout: async (payload) => {
      patchLayoutCalls.push(payload);
      return { ok: true };
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: {
      command: async (cmd, args) => {
        if (cmd === "showdoc.resolve") {
          const p = String(args?.path || "");
          const roots = Array.isArray(args?.roots) ? args.roots : [];
          const hit = roots.find((r) => p === r || p.startsWith(`${r}/`)) || null;
          return {
            ok: true,
            result: {
              ok: true,
              exists: true,
              kind: "file",
              realPath: p,
              matchedRoot: hit ? { path: hit, realPath: hit } : null,
              openPath: hit ? p : "",
            },
          };
        }
        return { ok: true };
      },
    },
    auxWorkspace: {
      onGlobalState: () => () => {},
    },
  };

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const { getComposerReferenceTarget } = useComposerRefsMod.exports;

  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))(
    (id) => require(id),
    showDocBridgeMod,
    showDocBridgeMod.exports,
  );
  const {
    getCobrowserShowDocHost,
    isShowDocHostVisibleAndInteractive,
    handleAuxPrepareShowDocument,
    handleAuxDeliverShowDocument,
  } = showDocBridgeMod.exports;

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const MockAddRootModal = (props) =>
    React.createElement("div", { "data-testid": "cocoder-add-root-modal", "data-modal-dir": props.initialDir || "" });
  const FakeComposer = React.forwardRef((_props, ref) => {
    React.useImperativeHandle(ref, () => ({
      beginRefPill: () => ({ active: true, resolve: () => true, reject() {} }),
      getRefKeys: () => [],
      focus() {},
      getText: () => "",
      setText() {},
      clear() {},
      cancelPendingRefs() {},
    }), []);
    return null;
  });

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR,
    attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {},
    handleAttachmentFiles: () => {},
    handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {},
    clearPendingAttachments: () => {},
    replacePendingAttachments: () => {},
    removePendingAttachmentsByIds: () => {},
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false,
    isViewingBoundConversation: false,
    boundConversationId: "",
    boundConversationTitle: "",
    callState: "idle",
    elapsedSeconds: 0,
    panelOpen: false,
    setPanelOpen: () => {},
    returnToBoundConversation: () => {},
    toggleMute: () => {},
    endCall: () => {},
    startCall: () => {},
    redial: () => {},
    refreshStatus: () => {},
    selectProvider: () => {},
    selectModel: () => {},
    selectVoice: () => {},
    interrupt: () => {},
    sendText: () => {},
    unlockAudioPlayback: () => {},
    clearError: () => {},
    statusLoading: false,
    statusSnapshot: null,
    statusError: "",
    remoteStopNotice: "",
    selectedProvider: "",
    selectedModel: "",
    selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) {
      if (p === "then") return undefined;
      return noopFnProxy;
    },
  });
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => {
      if (!lsStore.has(k)) return d;
      try { return JSON.parse(lsStore.get(k)); } catch { return d; }
    },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: MockAddRootModal };
    if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: FakeComposer };
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => {
          const s = String(rid || "");
          const idx = s.indexOf(":");
          return idx > 0 ? { id: s, deviceId: s.slice(0, idx), path: s.slice(idx + 1) } : null;
        },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => {
          const s = String(rid || "");
          const idx = s.indexOf(":");
          return idx > 0 ? { deviceId: s.slice(0, idx), path: s.slice(idx + 1) } : null;
        },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async ({ deviceId, path: p }) => {
          statCalls.push({ deviceId, path: p });
          return { exists: true, size: 12 };
        },
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) {
      return {
        formatCocoderOpenErrorMessage: () => "err",
        isUnknownStatToolError: () => false,
        mergePickModalDevices: (d) => d || [],
        normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }),
        resolvePickedTargetPath: () => ({ ok: true }),
        showDocReasonFromError: () => "error",
        suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, ""),
      };
    }
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) {
      return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    }
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy(
        {
          readChatLayoutMap: () => ({}),
          writeChatLayoutMap: () => {},
          normalizeCowriterLayoutFromSaved: () => null,
          resolveCowriterLayoutFromServerIds: async (ids, active) => ({
            openDocIds: Array.isArray(ids) ? ids : [],
            activeDocId: active || (Array.isArray(ids) ? ids[0] : null) || null,
          }),
          focusOptionsFromServerFocus: () => null,
        },
        { get: (t, p) => (p in t ? t[p] : () => 480) },
      );
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) {
      return {
        activeComposerFocusRegistry: { register: () => () => {} },
        hasBlockingComposerFocusOverlay: () => false,
        clearComposerPillFocusCue: () => {},
        triggerComposerPillFocusCue: () => {},
      };
    }
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) {
      const val = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} };
      return { useAgentLoopDebug: () => val };
    }
    if (id.endsWith("shortcuts/store.js")) {
      const stableKeymap = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ };
      return {
        dispatcher: noopFnProxy,
        useShortcut: () => {},
        useShortcutScope: () => {},
        useChatTabCloseSurface: () => {},
        useKeymap: () => stableKeymap,
      };
    }
    if (id.endsWith("shortcuts/core.mjs")) {
      return {
        canonical: (x) => x,
        createSidebarShortcutController: () => ({ onKeyDown: () => {}, onKeyUp: () => {}, destroy: () => {} }),
        eventBinding: () => "",
        formatBinding: () => "",
        isMac: () => true,
        isSidebarSearchFocused: () => false,
        mountSidebarFindShortcut: () => () => {},
        resolveSidebarFindAction: () => null,
      };
    }
    if (id.endsWith("escClaimRegistry.js")) {
      return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    }
    if (id.endsWith("browserOcclusionRegistry.js")) {
      return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    }
    if (id.endsWith("globalVoiceAudio.js")) {
      return { globalVoiceAudio: noopFnProxy };
    }
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) {
      return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    }
    if (id.endsWith("flowtaskCoreInit.js")) {
      return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    }
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) {
      return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    }
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS,
          useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL,
          RealtimeCallPanel: StubComp,
          RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp,
          TAB_DRAG_MIMES: {},
          computeTabReorderSlot: () => null,
          tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider,
          ChatScrollRootContext: EmptyContext,
          ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext,
          CocoderRefContext: EmptyContext,
          CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext,
          RegenerateConfirmModal: StubComp,
          UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp,
          DirectSubagentComposerBar: StubComp,
          resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null,
          readCoplannerFocusWatermark: () => 0,
          writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null,
          applyToolPackageNavResultToOpened: (x) => x,
          buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {},
          isDirectSubagentQueueItem: () => false,
          detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off",
          DIRECT_SUBAGENT_SOURCE: "direct",
          WIDGET_ECHO_EVENT: "e",
          WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100,
          WIDGET_ECHO_QUEUE_SOFT_MAX: 5,
          formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) {
      return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    }
    if (id.includes("chatImageAttachments")) {
      return {
        useChatImageAttachments: () => STABLE_ATTACHMENTS_HOOK,
        getReadyAttachmentsForSend: () => STABLE_EMPTY_ARR,
        getQueueableImageAttachments: () => STABLE_EMPTY_ARR,
        buildChatOutboundMessage: (x) => x,
      };
    }
    if (id.endsWith("inputPresentation.mjs")) {
      return {
        startInputPresentation: () => ({}),
        projectInputPresentation: (msgs) => ({ messages: Array.isArray(msgs) ? msgs : [], queue: [], retries: [], pending: [] }),
        reconcilePendingPresentation: () => ({}),
      };
    }
    if (id.endsWith("replyRecommendationsState.js")) {
      return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    }
    if (id.endsWith("draftContinuationState.js")) {
      return new Proxy(
        { IDLE_DRAFT_CONTINUATION: { status: "idle" }, resolveEffectiveRecommendationDisplay: () => ({ items: [] }) },
        { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) },
      );
    }
    if (id.endsWith("workspaceTabBadges.js")) {
      return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    }
    if (id.endsWith("activeRunFollow.js")) {
      return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    }
    if (id.endsWith("injectionIdentity.mjs")) {
      return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    }
    if (id.endsWith("messageTransform.js")) {
      return {
        rawMessagesToLocal: () => [],
        truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []),
        mapRawMessageIndexToLocalAssistantIndex: () => -1,
        resolveLocalAssistantIndexFromRawUsageIndex: () => -1,
      };
    }
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) {
      return new Proxy(
        {
          splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }),
          reconcileTerminalLayoutSync: () => ({
            resolvedTerms: STABLE_EMPTY_ARR,
            resolvedNames: STABLE_EMPTY_OBJ,
            resolvedActiveTerm: null,
            nextPending: STABLE_EMPTY_OBJ,
            droppedPending: STABLE_EMPTY_ARR,
          }),
          pruneExitedTermKeys: () => STABLE_EMPTY_ARR,
          pruneTermGoneInfo: () => STABLE_EMPTY_OBJ,
        },
        { get: (t, p) => (p in t ? t[p] : () => null) },
      );
    }
    if (id.includes("cocoderLayoutPrefs")) {
      return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    }
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))(
        (sub) => require(sub),
        mod,
        mod.exports,
      );
      return mod.exports;
    }
    return genericExportProxy;
  };

  // Load REAL ChatConversationPanel -> REAL ProjectChatDock -> REAL ChatTab!
  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(
    sharedResolve,
    panelMod,
    panelMod.exports,
  );
  const ChatConversationPanel = panelMod.exports.default;

  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;

  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  // Minimal App routing shell mirroring src/index.js exact state & revealConversationForShowDoc!
  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1", user_id: "u1" };
  let appCtrl = null;
  function AppRoutingShell() {
    const [activeTab, setActiveTab] = React.useState("chat");
    const [standaloneBrowserOpen, setStandaloneBrowserOpen] = React.useState(false);
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [docsOpen, setDocsOpen] = React.useState(false);
    const [docsChatOpen, setDocsChatOpen] = React.useState(false);
    const [bootRestoring, setBootRestoring] = React.useState(false);
    const [restoreError, setRestoreError] = React.useState("");
    const [conversationId, setConversationId] = React.useState("conv-A");
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-A", title: "Conv A", cowriter_layout: baseLayout },
      { id: "conv-B", title: "Conv B", cowriter_layout: baseLayout },
    ]);
    const clearBlockersRef = React.useRef(null);
    const bootRef = React.useRef(bootRestoring);
    bootRef.current = bootRestoring;
    const errRef = React.useRef(restoreError);
    errRef.current = restoreError;

    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setDocsOpen(false);
      setConversationId(id);
      setConversationList((prev) =>
        prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }],
      );
    }, []);
    const openRef = React.useRef(openOrSelectConversation);
    openRef.current = openOrSelectConversation;

    const canReveal = React.useCallback((cid) => {
      const clean = String(cid || "").trim();
      return Boolean(clean && clean !== "__global__" && !bootRef.current && !errRef.current);
    }, []);

    const revealConversation = React.useCallback((cid) => {
      const clean = String(cid || "").trim();
      if (!canReveal(clean)) return false;
      clearBlockersRef.current?.();
      setStandaloneBrowserOpen(false);
      setSelectedProject(null);
      setDocsOpen(false);
      setActiveTab("chat");
      openRef.current?.(clean);
      return true;
    }, [canReveal]);

    appCtrl = {
      getState: () => ({ activeTab, standaloneBrowserOpen, selectedProject, projectChatOpen, docsOpen, docsChatOpen, bootRestoring, restoreError, conversationId, conversationList }),
      setActiveTab,
      setStandaloneBrowserOpen,
      setSelectedProject,
      setProjectChatOpen,
      setDocsOpen,
      setDocsChatOpen,
      setBootRestoring,
      setRestoreError,
      setConversationId,
      canReveal,
      revealConversation,
    };

    return React.createElement(ChatTab, {
      hidden: activeTab !== "chat" || standaloneBrowserOpen,
      session,
      coreApi: dom.window.flopsCore,
      conversationList,
      conversationId,
      selectConversation: setConversationId,
      openOrSelectConversation,
      selectedProject,
      setSelectedProject,
      projectChatOpen,
      setProjectChatOpen,
      docsOpen,
      setDocsOpen,
      docsChatOpen,
      setDocsChatOpen,
      bootRestoring,
      restoreError,
      clearShowDocBlockersRef: clearBlockersRef,
      localDeviceId: "dev1",
      historyList: STABLE_EMPTY_ARR,
      archivedIds: STABLE_EMPTY_SET,
      unconfirmedArchiveIds: STABLE_EMPTY_SET,
      panelStreamingById: STABLE_EMPTY_OBJ,
      panelUnreadById: STABLE_EMPTY_OBJ,
      panelAwaitingUserById: STABLE_EMPTY_OBJ,
      manualUnreadHoldById: STABLE_EMPTY_OBJ,
      panelRunningTasksById: STABLE_EMPTY_OBJ,
      effectiveModelOptions: STABLE_EMPTY_ARR,
      agentPickerOptions: STABLE_EMPTY_ARR,
    });
  }

  const root = createRoot(dom.window.document.getElementById("root"));
  const flush = async (ms = 40) => {
    await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  };
  const revealInAct = (cid) => {
    let ok = false;
    act(() => { ok = appCtrl.revealConversation(cid); });
    return ok;
  };

  try {
    await act(async () => { root.render(React.createElement(AppRoutingShell)); });
    await flush(60);

    // Baseline: ChatTab visible on conv-A -> host is genuinely visible & interactive
    assert.equal(isShowDocHostVisibleAndInteractive(getCobrowserShowDocHost("conv-A")), true);
    assert.equal(isShowDocHostVisibleAndInteractive(getCobrowserShowDocHost("conv-B")), false);

    // ── D2-1: Settings tab (ChatTab hidden=true) while conversationId is STILL conv-A ──
    await act(async () => { appCtrl.setActiveTab("settings"); });
    await flush(30);
    patchLayoutCalls.length = 0;
    const prepSettings = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-settings.js" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepSettings.hostAvailable, true);
    assert.equal(prepSettings.hostActive, false, "D2: Settings tab hides ChatTab -> hostActive MUST be false (NOT true!)");
    assert.equal(appCtrl.getState().activeTab, "settings", "prepare MUST NOT navigate away from Settings before user confirms");

    // Without reveal (or if reveal denied): BOTH in-root & out-of-root MUST fail honestly (NO silent success, NO hidden modal!)
    const blockedInRootSettings = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-settings.js" } },
      revealConversation: () => false,
    });
    assert.equal(blockedInRootSettings.success, false);
    assert.equal(blockedInRootSettings.reason, "conversation-inactive", "D1/D2: in-root in hidden Settings MUST NOT silent-succeed");
    assert.equal(patchLayoutCalls.length, 0, "D1/D2: zero server layout writes when host is hidden");
    const blockedOutRootSettings = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/outside/from-settings.md" } },
      revealConversation: () => false,
    });
    assert.equal(blockedOutRootSettings.success, false);
    assert.equal(blockedOutRootSettings.reason, "conversation-inactive");
    assert.equal(dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]'), null, "D2: zero modal stranded in hidden DOM");

    // With real App reveal (user clicked Approve): ACTUALLY switches from Settings -> visible ChatTab & opens file!
    const deliverSettingsPromise = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-settings.js" } },
      revealConversation: revealInAct,
    });
    await flush(40);
    await flush(40);
    const deliverSettingsRes = await deliverSettingsPromise;
    assert.equal(appCtrl.getState().activeTab, "chat", "Approved open genuinely switches main from Settings to ChatTab");
    assert.equal(deliverSettingsRes.success, true, `Settings reveal open failed: ${JSON.stringify(deliverSettingsRes)}`);
    assert.equal(deliverSettingsRes.kind, "file");

    // ── D2-2: Standalone Browser (ChatTab hidden=true) + out-of-root reveal opens VISIBLE modal ──
    await act(async () => { appCtrl.setStandaloneBrowserOpen(true); });
    await flush(30);
    const prepStandalone = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/outside/from-standalone.md" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepStandalone.hostActive, false, "D2: Standalone Browser hides ChatTab -> hostActive MUST be false");
    assert.equal(appCtrl.getState().standaloneBrowserOpen, true, "prepare stays on Standalone Browser");

    const standaloneOutPromise = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/outside/from-standalone.md" } },
      revealConversation: revealInAct,
    });
    await flush(40);
    await flush(60);
    assert.equal(appCtrl.getState().standaloneBrowserOpen, false, "Approved out-of-root exits Standalone Browser to visible ChatTab");
    const visibleModal1 = dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]');
    assert.ok(visibleModal1, "Approved out-of-root renders CocoderAddRootModal in visible ChatTab");
    assert.equal(Boolean(visibleModal1.closest("[inert]")), false, "Modal MUST NOT be inside an inert subtree!");
    await act(async () => { getCobrowserShowDocHost("conv-A").cancelShowDocumentPick(); });
    const standaloneOutRes = await standaloneOutPromise;
    assert.equal(standaloneOutRes.success, false);
    assert.equal(standaloneOutRes.reason, "cancelled");

    // ── D2-3: Project Workspace WITHOUT dock (classic D2 where workspaceDockActiveConvId="" so ChatTab.isActive was true!) ──
    await act(async () => {
      appCtrl.setSelectedProject({ id: "proj-1", name: "Proj 1" });
      appCtrl.setProjectChatOpen(false);
    });
    await flush(30);
    patchLayoutCalls.length = 0;
    const prepProjNoDock = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/outside/from-proj-nodock.md" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepProjNoDock.hostActive, false, "D2: Project workspace (.chat-panels-stack display:none) MUST report hostActive=false even with dock closed!");
    const blockedProjNoDock = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-proj-nodock.js" } },
      revealConversation: () => false,
    });
    assert.equal(blockedProjNoDock.success, false);
    assert.equal(blockedProjNoDock.reason, "conversation-inactive");
    assert.equal(patchLayoutCalls.length, 0);

    // ── D1: Project Workspace WITH ProjectChatDock dual-mounted on SAME conv-A! ──
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-1`,
      JSON.stringify({ convs: [{ id: "conv-A", title: "Conv A" }], activeId: "conv-A" }),
    );
    await act(async () => { appCtrl.setProjectChatOpen(true); });
    await flush(60);

    // R1 composer target still sees active ProjectChatDock for conv-A, while showDoc host reports NOT visible!
    assert.equal(getComposerReferenceTarget("conv-A")?.isActive(), true, "R1: active ProjectChatDock receives composer references");
    const prepDualDock = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-dual-dock.js" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepDualDock.hostAvailable, true);
    assert.equal(prepDualDock.hostActive, false, "D1: dual-mounted ProjectChatDock + hidden ChatTab reports hostActive=false");

    // D1 critical guard: when reveal cannot occur, IN-ROOT path MUST NOT silent-succeed!
    patchLayoutCalls.length = 0;
    const blockedDualInRoot = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-dual-dock.js" } },
      revealConversation: () => false,
    });
    assert.equal(blockedDualInRoot.success, false, "D1: in-root MUST NOT silent-succeed when user is stuck on ProjectChatDock");
    assert.equal(blockedDualInRoot.reason, "conversation-inactive");
    assert.equal(patchLayoutCalls.length, 0, "D1: zero hidden server layout mutations");

    // Approved open WITH real App reveal exits Project workspace & opens file visibly in ChatTab conv-A!
    const dualRevealPromise = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-dual-dock.js" } },
      revealConversation: revealInAct,
    });
    await flush(40);
    await flush(60);
    const dualRevealRes = await dualRevealPromise;
    assert.equal(appCtrl.getState().selectedProject, null, "Approved open exits Project workspace cleanly");
    assert.equal(dualRevealRes.success, true, `Dual dock reveal failed: ${JSON.stringify(dualRevealRes)}`);
    assert.equal(dualRevealRes.kind, "file");
    assert.equal(isShowDocHostVisibleAndInteractive(getCobrowserShowDocHost("conv-A")), true);

    // ── Docs Workspace (workspaceActive=true) ──
    await act(async () => { appCtrl.setDocsOpen(true); });
    await flush(30);
    const prepDocs = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-docs.js" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepDocs.hostActive, false, "D2: Docs workspace hides ChatTab -> hostActive=false");
    const docsRevealPromise = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/from-docs.js" } },
      revealConversation: revealInAct,
    });
    await flush(40);
    await flush(60);
    const docsRevealRes = await docsRevealPromise;
    assert.equal(appCtrl.getState().docsOpen, false, "Approved open exits Docs workspace cleanly");
    assert.equal(docsRevealRes.success, true, `Docs reveal failed: ${JSON.stringify(docsRevealRes)}`);

    // ── Dock-only conversation (conv-dock-only exists ONLY in ProjectChatDock, NOT in ChatTab conversationList!) ──
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-2`,
      JSON.stringify({ convs: [{ id: "conv-dock-only", title: "Dock Only" }], activeId: "conv-dock-only" }),
    );
    await act(async () => {
      appCtrl.setSelectedProject({ id: "proj-2", name: "Proj 2" });
      appCtrl.setProjectChatOpen(true);
    });
    await flush(60);

    assert.equal(getCobrowserShowDocHost("conv-dock-only"), null, "Dock-only conversation registers ZERO showDoc host");
    const prepDockOnly = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-dock-only", req: { path: "/work/dock-only.js" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepDockOnly.hostAvailable, false);
    assert.equal(prepDockOnly.hostActive, false);
    assert.equal(prepDockOnly.canReveal, true);

    // Without reveal: dock-only returns unavailable (NO fake success!)
    const blockedDockOnly = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-dock-only", req: { path: "/work/dock-only.js" } },
      revealConversation: () => false,
    });
    assert.equal(blockedDockOnly.success, false);
    assert.equal(blockedDockOnly.reason, "unavailable");

    // With real App reveal: opens conv-dock-only in real ChatTab, waits for hydration (cocoderRoots), opens in-root visibly!
    const dockOnlyInRootPromise = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-dock-only", req: { path: "/work/dock-only.js" } },
      revealConversation: revealInAct,
      waitForVisibleHostMs: 1200,
    });
    await flush(60);
    await flush(60);
    await flush(60);
    const dockOnlyInRootRes = await dockOnlyInRootPromise;
    assert.equal(appCtrl.getState().selectedProject, null);
    assert.equal(appCtrl.getState().conversationId, "conv-dock-only");
    assert.equal(dockOnlyInRootRes.success, true, `Dock-only in-root should open after reveal + hydration (got ${JSON.stringify(dockOnlyInRootRes)})`);
    assert.equal(isShowDocHostVisibleAndInteractive(getCobrowserShowDocHost("conv-dock-only")), true);

    // Dock-only OUT-OF-ROOT: conv-dock-only-2 reveals into visible ChatTab and opens visible CocoderAddRootModal!
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-3`,
      JSON.stringify({ convs: [{ id: "conv-dock-only-2", title: "Dock Only 2" }], activeId: "conv-dock-only-2" }),
    );
    await act(async () => {
      appCtrl.setSelectedProject({ id: "proj-3", name: "Proj 3" });
      appCtrl.setProjectChatOpen(true);
    });
    await flush(60);
    assert.equal(getCobrowserShowDocHost("conv-dock-only-2"), null);
    const dockOnlyOutPromise = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-dock-only-2", req: { path: "/outside/dock-only-2.md" } },
      revealConversation: revealInAct,
      waitForVisibleHostMs: 1200,
    });
    await flush(60);
    await flush(60);
    await flush(60);
    const dockOnlyModal = dom.window.document.querySelector('[data-testid="cocoder-add-root-modal"]');
    assert.ok(dockOnlyModal, "Dock-only out-of-root opens visible CocoderAddRootModal after revealing in ChatTab");
    assert.equal(Boolean(dockOnlyModal.closest("[inert]")), false, "Dock-only modal MUST NOT be inside inert DOM");
    await act(async () => { getCobrowserShowDocHost("conv-dock-only-2").cancelShowDocumentPick(); });
    const dockOnlyOutRes = await dockOnlyOutPromise;
    assert.equal(dockOnlyOutRes.success, false);
    assert.equal(dockOnlyOutRes.reason, "cancelled");

    // ── Background conversation isolation: active on conv-B -> prepare for conv-A reports hostActive=false & stays on conv-B;
    //    without reveal returns conversation-inactive cleanly! ──
    await act(async () => { appCtrl.setConversationId("conv-B"); });
    await flush(30);
    const prepBgConvA = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/bg-a.js" } },
      canRevealConversation: appCtrl.canReveal,
    });
    assert.equal(prepBgConvA.hostAvailable, true);
    assert.equal(prepBgConvA.hostActive, false, "Background conv-A while viewing conv-B reports hostActive=false");
    assert.equal(appCtrl.getState().conversationId, "conv-B", "prepare does not switch away from conv-B");
    const blockedBgConvA = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/bg-a.js" } },
      revealConversation: () => false,
    });
    assert.equal(blockedBgConvA.success, false);
    assert.equal(blockedBgConvA.reason, "conversation-inactive");
    assert.equal(appCtrl.getState().conversationId, "conv-B");

    // ── Honest failure when App is in bootRestoring (cannot reveal!) ──
    await act(async () => {
      appCtrl.setBootRestoring(true);
    });
    await flush(30);
    const blockedBoot = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/during-boot.js" } },
      revealConversation: revealInAct,
    });
    assert.equal(blockedBoot.success, false);
    assert.ok(
      blockedBoot.reason === "unavailable" || blockedBoot.reason === "conversation-inactive",
      `Honest failure when ChatTab is blocked by bootRestoring (got ${blockedBoot.reason})`,
    );
    assert.equal(appCtrl.getState().conversationId, "conv-B", "Failed reveal does NOT switch away from conv-B");

    await act(async () => { root.unmount(); });
    await new Promise((r) => setTimeout(r, 25));
  } finally {
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL draft debounce/flush/async-order + permanent-grant typing guard + REAL WelcomeDialog & EncryptionReloginOverlay blocking", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // Seed K_user initially so EncryptionReloginOverlay stays hidden until we explicitly test it
  dom.window.localStorage.setItem("flowuser_kUser", "mock-k-user");
  let mainWindowHasFocus = false;
  dom.window.document.hasFocus = () => mainWindowHasFocus;

  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  // Realistic monotonic disk draft store mirroring main/settings.js (with real 35ms async IPC write delay!)
  const draftDiskStore = new Map(); // cid -> { updatedAt, draft }
  const timeline = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  dom.window.flopsCore = {
    patchCowriterLayout: async () => ({ ok: true }),
    getComposerDraft: async (cid) => {
      timeline.push(`getDraft:${cid}`);
      const rec = draftDiskStore.get(cid);
      return rec ? rec.draft : null;
    },
    setComposerDraft: async (cid, draft, updatedAt) => {
      timeline.push(`setDraftStart:${cid}`);
      // Simulate real async IPC disk write latency so fire-and-forget flush would lose the race!
      await new Promise((r) => setTimeout(r, 35));
      const stamp = Number(updatedAt) || Date.now();
      const prev = draftDiskStore.get(cid);
      if (!prev || stamp >= prev.updatedAt) {
        draftDiskStore.set(cid, { updatedAt: stamp, draft: draft ?? null });
      }
      timeline.push(`setDraftDone:${cid}`);
      return true;
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
        ...(id === "conv-b4-enc-locked" ? { encrypted: true, locked_reason: "missing_agent_key" } : {}),
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: {
      command: async (cmd, args) => {
        if (cmd === "showdoc.resolve") {
          const p = String(args?.path || "");
          const roots = Array.isArray(args?.roots) ? args.roots : [];
          const hit = roots.find((r) => p === r || p.startsWith(`${r}/`)) || null;
          return {
            ok: true,
            result: {
              ok: true,
              exists: true,
              kind: "file",
              realPath: p,
              matchedRoot: hit ? { path: hit, realPath: hit } : null,
              openPath: hit ? p : "",
            },
          };
        }
        return { ok: true };
      },
    },
    auxWorkspace: { onGlobalState: () => () => {} },
  };

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  // Load REAL production modules: composerDraft, useComposerReferences, cobrowserShowDocBridge, WelcomeDialog, EncryptionReloginOverlay!
  const composerDraftMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerDraft.js"))(
    (id) => require(id),
    composerDraftMod,
    composerDraftMod.exports,
  );

  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );

  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))(
    (id) => require(id),
    showDocBridgeMod,
    showDocBridgeMod.exports,
  );
  const {
    handleAuxPrepareShowDocument,
    handleAuxDeliverShowDocument,
    resetComposerDraftCoordinatorForTests,
  } = showDocBridgeMod.exports;
  resetComposerDraftCoordinatorForTests();

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});

  // Track every live MiniSlateComposer instance so the test drives REAL handleComposerChange -> scheduleComposerDraft (600ms debounce)
  // and inspects REAL setDraftDocument calls on restore / peer sync!
  const composersByInstance = new Set();
  const FakeDraftComposer = (props) => {
    const textRef = React.useRef("");
    const docRef = React.useRef([{ type: "paragraph", children: [{ text: "" }] }]);
    const restoredDocsRef = React.useRef([]);
    const inputRef = React.useRef(null);
    const propsRef = React.useRef(props);
    propsRef.current = props;

    React.useLayoutEffect(() => {
      const handle = {
        beginRefPill: () => ({ active: true, resolve: () => true, reject() {} }),
        getRefKeys: () => [],
        getSkillSlug: () => "",
        getPendingRefCount: () => 0,
        isEmpty: () => textRef.current.length === 0,
        focus() { inputRef.current?.focus?.(); },
        getText: () => textRef.current,
        setText(t) { textRef.current = String(t || ""); },
        setDraftDocument(doc) {
          docRef.current = doc;
          const txt = Array.isArray(doc)
            ? doc.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n")
            : "";
          textRef.current = txt;
          restoredDocsRef.current.push(txt);
        },
        clear() {
          textRef.current = "";
          docRef.current = [{ type: "paragraph", children: [{ text: "" }] }];
        },
        cancelPendingRefs() {},
      };
      if (props.composerRef && typeof props.composerRef === "object") {
        props.composerRef.current = handle;
      }
      return () => {
        if (props.composerRef && typeof props.composerRef === "object" && props.composerRef.current === handle) {
          props.composerRef.current = null;
        }
      };
    }, [props.composerRef]);

    React.useEffect(() => {
      const entry = {
        getDisabled: () => Boolean(propsRef.current.textareaDisabled),
        getText: () => textRef.current,
        getRestoredDocs: () => restoredDocsRef.current.slice(),
        getInputEl: () => inputRef.current,
        type(text, { isComposing = false } = {}) {
          textRef.current = text;
          const doc = [{ type: "paragraph", children: [{ text }] }];
          docRef.current = doc;
          propsRef.current.onComposerChange?.({
            text,
            document: doc,
            isEmpty: text.length === 0,
            isComposing,
            refKeys: [],
            pendingRefCount: 0,
            skillSlug: "",
          });
        },
      };
      composersByInstance.add(entry);
      return () => { composersByInstance.delete(entry); };
    }, []);

    return React.createElement("textarea", {
      ref: inputRef,
      "data-testid": "composer-input",
      readOnly: Boolean(props.textareaDisabled),
      defaultValue: "",
    });
  };

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR,
    attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {},
    handleAttachmentFiles: () => {},
    handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {},
    clearPendingAttachments: () => {},
    replacePendingAttachments: () => {},
    removePendingAttachmentsByIds: () => {},
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false, isViewingBoundConversation: false, boundConversationId: "", boundConversationTitle: "",
    callState: "idle", elapsedSeconds: 0, panelOpen: false, setPanelOpen: () => {}, returnToBoundConversation: () => {},
    toggleMute: () => {}, endCall: () => {}, startCall: () => {}, redial: () => {}, refreshStatus: () => {},
    selectProvider: () => {}, selectModel: () => {}, selectVoice: () => {}, interrupt: () => {}, sendText: () => {},
    unlockAudioPlayback: () => {}, clearError: () => {}, statusLoading: false, statusSnapshot: null, statusError: "",
    remoteStopNotice: "", selectedProvider: "", selectedModel: "", selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) { return p === "then" ? undefined : noopFnProxy; },
  });
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => {
      if (!lsStore.has(k)) return d;
      try { return JSON.parse(lsStore.get(k)); } catch { return d; }
    },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("composerDraft.js")) return composerDraftMod.exports;
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: () => React.createElement("div", { "data-testid": "cocoder-add-root-modal" }) };
    if (id.endsWith("DesktopChatComposerPill.jsx") || id.endsWith("MiniSlateComposer.jsx")) {
      return { __esModule: true, default: FakeDraftComposer };
    }
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("backdropDismiss.js")) return { backdropDismiss: () => ({}) };
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => {
          const s = String(rid || "");
          const idx = s.indexOf(":");
          return idx > 0 ? { id: s, deviceId: s.slice(0, idx), path: s.slice(idx + 1) } : null;
        },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => {
          const s = String(rid || "");
          const idx = s.indexOf(":");
          return idx > 0 ? { deviceId: s.slice(0, idx), path: s.slice(idx + 1) } : null;
        },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async () => ({ exists: true, size: 12 }),
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) {
      return {
        formatCocoderOpenErrorMessage: () => "err", isUnknownStatToolError: () => false,
        mergePickModalDevices: (d) => d || [], normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }),
        resolvePickedTargetPath: () => ({ ok: true }), showDocReasonFromError: () => "error",
        suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, ""),
      };
    }
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy(
        {
          readChatLayoutMap: () => ({}), writeChatLayoutMap: () => {}, normalizeCowriterLayoutFromSaved: () => null,
          resolveCowriterLayoutFromServerIds: async (ids, active) => ({ openDocIds: Array.isArray(ids) ? ids : [], activeDocId: active || null }),
          focusOptionsFromServerFocus: () => null,
        },
        { get: (t, p) => (p in t ? t[p] : () => 480) },
      );
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) {
      return { activeComposerFocusRegistry: { register: () => () => {} }, hasBlockingComposerFocusOverlay: () => false, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
    }
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) {
      const val = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} };
      return { useAgentLoopDebug: () => val };
    }
    if (id.endsWith("shortcuts/store.js")) {
      const stableKeymap = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ };
      return { dispatcher: noopFnProxy, useShortcut: () => {}, useShortcutScope: () => {}, useChatTabCloseSurface: () => {}, useKeymap: () => stableKeymap };
    }
    if (id.endsWith("shortcuts/core.mjs")) {
      return { canonical: (x) => x, createSidebarShortcutController: () => noopFnProxy, eventBinding: () => "", formatBinding: () => "", isMac: () => true, isSidebarSearchFocused: () => false, mountSidebarFindShortcut: () => () => {}, resolveSidebarFindAction: () => null };
    }
    if (id.endsWith("escClaimRegistry.js")) return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    if (id.endsWith("browserOcclusionRegistry.js")) return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    if (id.endsWith("globalVoiceAudio.js")) return { globalVoiceAudio: noopFnProxy };
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    if (id.endsWith("flowtaskCoreInit.js")) return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS, useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallPanel: StubComp, RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp, TAB_DRAG_MIMES: {}, computeTabReorderSlot: () => null, tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider, ChatScrollRootContext: EmptyContext, ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext, CocoderRefContext: EmptyContext, CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext, RegenerateConfirmModal: StubComp, UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp, DirectSubagentComposerBar: StubComp, resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null, readCoplannerFocusWatermark: () => 0, writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null, applyToolPackageNavResultToOpened: (x) => x, buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {}, isDirectSubagentQueueItem: () => false, detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off", DIRECT_SUBAGENT_SOURCE: "direct", WIDGET_ECHO_EVENT: "e", WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100, WIDGET_ECHO_QUEUE_SOFT_MAX: 5, formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) {
      return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    }
    if (id.includes("chatImageAttachments")) {
      return { useChatImageAttachments: () => STABLE_ATTACHMENTS_HOOK, getReadyAttachmentsForSend: () => STABLE_EMPTY_ARR, getQueueableImageAttachments: () => STABLE_EMPTY_ARR, buildChatOutboundMessage: (x) => x };
    }
    if (id.endsWith("inputPresentation.mjs")) return { startInputPresentation: () => ({}), projectInputPresentation: (m) => ({ messages: Array.isArray(m) ? m : [], queue: [], retries: [], pending: [] }), reconcilePendingPresentation: () => ({}) };
    if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.endsWith("draftContinuationState.js")) {
      return new Proxy(
        {
          IDLE_DRAFT_CONTINUATION: { status: "idle" },
          shouldSuppressDraftPersistForContinuation: () => false,
          reconcileDraftContinuationOnUserEdit: (s) => ({ nextState: s, abortInFlight: false }),
          resolveEffectiveRecommendationDisplay: () => ({ items: [] }),
        },
        { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) },
      );
    }
    if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []), mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) {
      return new Proxy(
        { splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }), reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }), pruneExitedTermKeys: () => STABLE_EMPTY_ARR, pruneTermGoneInfo: () => STABLE_EMPTY_OBJ },
        { get: (t, p) => (p in t ? t[p] : () => null) },
      );
    }
    if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((sub) => require(sub), mod, mod.exports);
      return mod.exports;
    }
    return genericExportProxy;
  };

  // Compile REAL WelcomeDialog, REAL EncryptionReloginOverlay, REAL ChatConversationPanel, REAL ProjectChatDock, REAL ChatTab!
  const welcomeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/WelcomeDialog.jsx"))(sharedResolve, welcomeMod, welcomeMod.exports);
  const WelcomeDialog = welcomeMod.exports.default;

  const reloginMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/EncryptionReloginOverlay.jsx"))(sharedResolve, reloginMod, reloginMod.exports);
  const EncryptionReloginOverlay = reloginMod.exports.default;

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(sharedResolve, panelMod, panelMod.exports);
  const ChatConversationPanel = panelMod.exports.default;

  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;

  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  const initialSession = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1", user_id: "u1" };
  let ctrl = null;
  function DraftAndOverlayAppShell() {
    const [session, setSession] = React.useState(initialSession);
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [welcomeDialogOpen, setWelcomeDialogOpen] = React.useState(false);
    const [encryptionReloginVisible, setEncryptionReloginVisible] = React.useState(false);
    const [conversationId, setConversationId] = React.useState("conv-A");
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-A", title: "Conv A", cowriter_layout: baseLayout },
      { id: "conv-B", title: "Conv B", cowriter_layout: baseLayout },
    ]);
    const clearBlockersRef = React.useRef(null);
    const appOverlayBlocked = Boolean(welcomeDialogOpen || encryptionReloginVisible);
    const overlayBlockedRef = React.useRef(appOverlayBlocked);
    overlayBlockedRef.current = appOverlayBlocked;

    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setConversationId(id);
      setConversationList((prev) =>
        prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }],
      );
    }, []);
    const openRef = React.useRef(openOrSelectConversation);
    openRef.current = openOrSelectConversation;

    const canReveal = React.useCallback((cid) => {
      const clean = String(cid || "").trim();
      return Boolean(clean && clean !== "__global__" && !overlayBlockedRef.current);
    }, []);

    const revealConversation = React.useCallback((cid) => {
      const clean = String(cid || "").trim();
      if (!canReveal(clean)) return false;
      timeline.push(`reveal:${clean}`);
      clearBlockersRef.current?.();
      setSelectedProject(null);
      openRef.current?.(clean);
      return true;
    }, [canReveal]);

    ctrl = {
      getState: () => ({ selectedProject, projectChatOpen, welcomeDialogOpen, encryptionReloginVisible, appOverlayBlocked, conversationId, conversationList }),
      setSession,
      setSelectedProject,
      setProjectChatOpen,
      setWelcomeDialogOpen,
      setConversationId,
      canReveal,
      revealConversation,
    };

    return React.createElement(
      React.Fragment,
      null,
      React.createElement(ChatTab, {
        hidden: false,
        session,
        coreApi: dom.window.flopsCore,
        conversationList,
        conversationId,
        selectConversation: setConversationId,
        openOrSelectConversation,
        selectedProject,
        setSelectedProject,
        projectChatOpen,
        setProjectChatOpen,
        clearShowDocBlockersRef: clearBlockersRef,
        appOverlayBlocked,
        localDeviceId: "dev1",
        historyList: STABLE_EMPTY_ARR,
        archivedIds: STABLE_EMPTY_SET,
        unconfirmedArchiveIds: STABLE_EMPTY_SET,
        panelStreamingById: STABLE_EMPTY_OBJ,
        panelUnreadById: STABLE_EMPTY_OBJ,
        panelAwaitingUserById: STABLE_EMPTY_OBJ,
        manualUnreadHoldById: STABLE_EMPTY_OBJ,
        panelRunningTasksById: STABLE_EMPTY_OBJ,
        effectiveModelOptions: STABLE_EMPTY_ARR,
        agentPickerOptions: STABLE_EMPTY_ARR,
      }),
      React.createElement(WelcomeDialog, {
        open: welcomeDialogOpen,
        onClose: () => setWelcomeDialogOpen(false),
        kind: "upgrade",
        prevVersion: "0.9.0",
        displayVersion: "1.0.0",
        appVersion: "1.0.0",
        changelogByVersion: STABLE_EMPTY_OBJ,
      }),
      React.createElement(EncryptionReloginOverlay, {
        session,
        onLogout: () => {},
        onVisibleChange: setEncryptionReloginVisible,
      }),
    );
  }

  const root = createRoot(dom.window.document.getElementById("root"));
  const flush = async (ms = 40) => {
    await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  };
  const revealInAct = (cid) => {
    let ok = false;
    act(() => { ok = ctrl.revealConversation(cid); });
    return ok;
  };
  const findComposerForPanel = (cid) => {
    // Active non-disabled composer inside .project-chat-dock or .chat-panel-layer.is-active
    const all = Array.from(composersByInstance);
    return all;
  };
  const extractDraftText = (draftObj) => {
    const doc = draftObj?.document;
    if (!Array.isArray(doc)) return "";
    return doc.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n");
  };

  try {
    await act(async () => { root.render(React.createElement(DraftAndOverlayAppShell)); });
    await flush(80);

    // ── 1. REAL 600ms debounce + async IPC write ordering on DOCK-ONLY conversation reveal! ──
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-draft-1`,
      JSON.stringify({ convs: [{ id: "conv-dock-draft", title: "Dock Draft" }], activeId: "conv-dock-draft" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-draft-1", name: "Proj Draft 1" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);

    // Find the REAL ProjectChatDock composer (the newest mounted instance inside .project-chat-dock)
    const dockTextarea = dom.window.document.querySelector('.project-chat-dock textarea[data-testid="composer-input"]');
    assert.ok(dockTextarea, "REAL ProjectChatDock mounted its composer");
    const dockComposer = findComposerForPanel().find((c) => c.getInputEl() === dockTextarea);
    assert.ok(dockComposer, "Located ProjectChatDock composer handle");

    // Type inside ProjectChatDock -> triggers REAL handleComposerChange -> scheduleComposerDraft (600ms debounce!)
    await act(async () => { dockComposer.type("tail typed 50ms before reveal"); });
    // Confirm we are genuinely inside the 600ms debounce window (nothing written to disk yet!)
    assert.equal(draftDiskStore.has("conv-dock-draft"), false, "Before reveal, draft is still inside 600ms debounce window (not yet on disk)");

    timeline.length = 0;
    // Trigger approved reveal -> MUST flush & await setComposerDraft (35ms async IPC!) BEFORE calling revealConversation & BEFORE ChatTab getComposerDraft!
    const dockDraftRevealP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-dock-draft", req: { path: "/work/dock-draft.js" }, autoGranted: false },
      revealConversation: revealInAct,
      waitForVisibleHostMs: 1200,
    });
    await flush(60);
    await flush(80);
    await flush(80);
    const dockDraftRevealRes = await dockDraftRevealP;
    assert.equal(dockDraftRevealRes.success, true, `Dock-only reveal failed: ${JSON.stringify(dockDraftRevealRes)}`);

    // Verify STRICT async ordering: setDraftDone:conv-dock-draft MUST happen BEFORE reveal:conv-dock-draft AND BEFORE getDraft:conv-dock-draft!
    const idxSetDone = timeline.indexOf("setDraftDone:conv-dock-draft");
    const idxReveal = timeline.indexOf("reveal:conv-dock-draft");
    const idxGetAfterReveal = timeline.indexOf("getDraft:conv-dock-draft", idxReveal);
    assert.ok(idxSetDone >= 0 && idxReveal > idxSetDone, `setComposerDraft MUST complete before revealConversation (timeline=${JSON.stringify(timeline)})`);
    assert.ok(idxGetAfterReveal > idxSetDone, `ChatTab getComposerDraft MUST read AFTER setComposerDraft completed (timeline=${JSON.stringify(timeline)})`);
    assert.equal(
      extractDraftText(draftDiskStore.get("conv-dock-draft")?.draft),
      "tail typed 50ms before reveal",
      "600ms-debounced draft persisted cleanly under exact owner conv-dock-draft",
    );
    // Verify newly mounted ChatTab composer restored the exact draft!
    const chatTabTextarea = dom.window.document.querySelector('.chat-panel-layer.is-active textarea[data-testid="composer-input"]');
    const chatTabComposer = findComposerForPanel().find((c) => c.getInputEl() === chatTabTextarea);
    assert.ok(chatTabComposer, "ChatTab mounted new composer for conv-dock-draft");
    assert.equal(chatTabComposer.getText(), "tail typed 50ms before reveal", "ChatTab composer restored the exact flushed tail with ZERO loss!");

    // ── 2. Dual-mounted peer sync + cross-conversation attribution (conv-A typed in ProjectChatDock while ChatTab conv-A already mounted!) ──
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-draft-2`,
      JSON.stringify({ convs: [{ id: "conv-A", title: "Conv A" }, { id: "conv-B", title: "Conv B" }], activeId: "conv-A" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-draft-2", name: "Proj Draft 2" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);

    const dualDockTextarea = dom.window.document.querySelector('.project-chat-dock .chat-panel-layer.is-active textarea[data-testid="composer-input"]')
      || dom.window.document.querySelector('.project-chat-dock textarea[data-testid="composer-input"]');
    const dualDockComposer = findComposerForPanel().find((c) => c.getInputEl() === dualDockTextarea);
    assert.ok(dualDockComposer);

    // Type inside ProjectChatDock conv-A (within 600ms debounce)
    await act(async () => { dualDockComposer.type("updated in dock for dual-mounted conv-A"); });

    // ── 3. Permanent-grant (autoGranted: true) MUST NOT yank user while actively typing/IME-composing in main window! ──
    // Case 3a: main window focused & cursor inside editable dock textarea
    mainWindowHasFocus = true;
    dualDockTextarea.focus();
    const blockedAutoGrantFocused = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/auto.js" }, expose: true, autoGranted: true },
      revealConversation: revealInAct,
    });
    assert.equal(blockedAutoGrantFocused.success, false, "Permanent-grant script MUST NOT yank user while actively editing in main window");
    assert.equal(blockedAutoGrantFocused.reason, "conversation-inactive");
    assert.ok(ctrl.getState().selectedProject, "ProjectChatDock stayed mounted — zero disruption to active typing!");

    // Case 3b: even if main loses focus momentarily, active IME composition (`isComposing: true`) STILL blocks auto-grant yank!
    mainWindowHasFocus = false;
    await act(async () => { dualDockComposer.type("updated in dock for dual-mounted conv-A 拼", { isComposing: true }); });
    const blockedAutoGrantIme = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/auto.js" }, expose: true, autoGranted: true },
      revealConversation: revealInAct,
    });
    assert.equal(blockedAutoGrantIme.success, false, "Permanent-grant script MUST NOT yank during active IME composition");
    assert.equal(blockedAutoGrantIme.reason, "conversation-inactive");
    assert.ok(ctrl.getState().selectedProject, "ProjectChatDock stayed mounted during IME composition");

    // End IME composition (final committed text still in 600ms debounce) & user clicks in aux window (main unfocused -> autoGranted allowed!)
    await act(async () => { dualDockComposer.type("updated in dock for dual-mounted conv-A 拼音", { isComposing: false }); });
    const allowedAutoGrantP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/auto.js" }, expose: true, autoGranted: true },
      revealConversation: revealInAct,
    });
    await flush(60);
    await flush(80);
    const allowedAutoGrantRes = await allowedAutoGrantP;
    assert.equal(allowedAutoGrantRes.success, true, "Permanent-grant still works when user is not actively typing in main (permission semantics preserved!)");
    assert.equal(ctrl.getState().selectedProject, null);

    // Verify already-mounted ChatTab conv-A synced the exact peer draft ("... 拼音") with ZERO loss & ZERO leak to conv-B!
    const chatTabConvATextarea = dom.window.document.querySelector('.chat-panel-layer.is-active textarea[data-testid="composer-input"]');
    const chatTabConvAComposer = findComposerForPanel().find((c) => c.getInputEl() === chatTabConvATextarea);
    assert.equal(
      chatTabConvAComposer.getText(),
      "updated in dock for dual-mounted conv-A 拼音",
      "Dual-mounted ChatTab conv-A synchronously adopted ProjectChatDock's flushed draft (no stale overwrite!)",
    );
    assert.equal(draftDiskStore.get("conv-B"), undefined, "Draft attribution strictly scoped to conv-A (never leaked to conv-B)");

    // ── 4. REAL WelcomeDialog blocks showDocument & reveal cleanly; closing it immediately unblocks! ──
    await act(async () => { ctrl.setWelcomeDialogOpen(true); });
    await flush(40);
    assert.ok(dom.window.document.querySelector(".welcome-dialog-overlay"), "REAL WelcomeDialog rendered");
    const prepDuringWelcome = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/welcome.js" } },
      canRevealConversation: ctrl.canReveal,
    });
    assert.equal(prepDuringWelcome.hostActive, false, "WelcomeDialog blocks hostActive");
    assert.equal(prepDuringWelcome.canReveal, false, "WelcomeDialog blocks reveal");
    const deliverDuringWelcome = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/welcome.js" } },
      revealConversation: revealInAct,
    });
    assert.equal(deliverDuringWelcome.success, false, "showDocument blocked cleanly while WelcomeDialog covers screen");
    assert.equal(deliverDuringWelcome.reason, "conversation-inactive");

    // Dismiss WelcomeDialog -> immediately succeeds!
    await act(async () => { ctrl.setWelcomeDialogOpen(false); });
    await flush(40);
    const deliverAfterWelcome = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/welcome.js" } },
      revealConversation: revealInAct,
    });
    assert.equal(deliverAfterWelcome.success, true, "Dismissing WelcomeDialog restores showDocument immediately");

    // ── 5. REAL EncryptionReloginOverlay blocks showDocument & reveal cleanly; deferring 24h unblocks! ──
    dom.window.localStorage.removeItem("flowuser_kUser");
    await act(async () => { ctrl.setSession({ ...initialSession, access_token: "tok-2" }); });
    await flush(50);
    assert.ok(dom.window.document.querySelector(".encryption-relogin-overlay"), "REAL EncryptionReloginOverlay rendered when K_user missing");
    assert.equal(ctrl.getState().encryptionReloginVisible, true, "EncryptionReloginOverlay reported visibility to App");

    const prepDuringRelogin = await handleAuxPrepareShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/relogin.js" } },
      canRevealConversation: ctrl.canReveal,
    });
    assert.equal(prepDuringRelogin.hostActive, false, "EncryptionReloginOverlay blocks hostActive");
    assert.equal(prepDuringRelogin.canReveal, false, "EncryptionReloginOverlay blocks reveal");
    const deliverDuringRelogin = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/relogin.js" } },
      revealConversation: revealInAct,
    });
    assert.equal(deliverDuringRelogin.success, false, "showDocument blocked cleanly during EncryptionReloginOverlay");
    assert.equal(deliverDuringRelogin.reason, "conversation-inactive");

    // Click REAL "24 小时后再提醒" button inside EncryptionReloginOverlay -> immediately unblocks!
    const deferBtn = dom.window.document.querySelector(".encryption-relogin-btn-ghost");
    assert.ok(deferBtn, "Found REAL 24h defer button in EncryptionReloginOverlay");
    await act(async () => { deferBtn.click(); });
    await flush(50);
    assert.equal(ctrl.getState().encryptionReloginVisible, false);
    const deliverAfterReloginDefer = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/relogin.js" } },
      revealConversation: revealInAct,
    });
    assert.equal(deliverAfterReloginDefer.success, true, "Deferring EncryptionReloginOverlay restores showDocument immediately");

    await act(async () => { root.unmount(); });
    await new Promise((r) => setTimeout(r, 25));
  } finally {
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("C1–C5 REAL MiniSlateComposer + REAL main/settings.js disk persistence: write false/reject retry, zero reverse-overwrite on setDraftDocument/clear, real IME compositionstart/end, same-ms timestamps + panelId switch, and C5 expose non-misclassification", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");
  const Module = require("node:module");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Range: globalThis.Range,
    Selection: globalThis.Selection,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CompositionEvent: globalThis.CompositionEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
    DateNow: Date.now,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.Text = dom.window.Text;
  globalThis.Range = dom.window.Range;
  globalThis.Selection = dom.window.Selection;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.CompositionEvent = dom.window.CompositionEvent || dom.window.Event;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem("flowuser_kUser", "mock-k-user");
  let mainWindowHasFocus = false;
  dom.window.document.hasFocus = () => mainWindowHasFocus;

  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  // Load REAL main/settings.js backed by a unique isolated /tmp/flops-probe-... directory (never deleted)!
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const probeUserData = `/tmp/flops-probe-drafts-c1c5-${Date.now()}-${process.pid}`;
  fs.mkdirSync(probeUserData, { recursive: true });
  const settingsFile = path.join(repoRoot, "main", "settings.js");
  const settingsMod = new Module(settingsFile);
  settingsMod.filename = settingsFile;
  settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
  const settingsSrc = fs.readFileSync(settingsFile, "utf8");
  const realElectronStub = {
    app: { getPath: () => probeUserData },
    safeStorage: { isEncryptionAvailable: () => false },
  };
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return realElectronStub;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    settingsMod._compile(settingsSrc, settingsFile);
  } finally {
    Module._load = origLoad;
  }
  const realSettings = settingsMod.exports;

  // Controllable IPC failure mode on top of REAL main/settings.js disk persistence
  let diskWriteMode = "ok"; // "ok" | "false" | "reject"
  const setDraftCalls = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  dom.window.flopsCore = {
    patchCowriterLayout: async () => ({ ok: true }),
    getComposerDraft: async (cid) => realSettings.readComposerDraft(cid),
    setComposerDraft: async (cid, draft, updatedAt) => {
      setDraftCalls.push({ cid, draft, updatedAt, mode: diskWriteMode });
      await new Promise((r) => setTimeout(r, 20));
      if (diskWriteMode === "false") return false;
      if (diskWriteMode === "reject") throw new Error("EIO: simulated disk write failure");
      return realSettings.writeComposerDraft(cid, draft, updatedAt);
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
        ...(id === "conv-b4-enc-locked" ? { encrypted: true, locked_reason: "missing_agent_key" } : {}),
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: {
      command: async (cmd, args) => {
        if (cmd === "showdoc.resolve") {
          const p = String(args?.path || "");
          const roots = Array.isArray(args?.roots) ? args.roots : [];
          const hit = roots.find((r) => p === r || p.startsWith(`${r}/`)) || null;
          return {
            ok: true,
            result: { ok: true, exists: true, kind: "file", realPath: p, matchedRoot: hit ? { path: hit, realPath: hit } : null, openPath: hit ? p : "" },
          };
        }
        return { ok: true };
      },
    },
    auxWorkspace: { onGlobalState: () => () => {} },
  };

  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  const composerDraftMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerDraft.js"))(
    (id) => require(id),
    composerDraftMod,
    composerDraftMod.exports,
  );
  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))(
    (id) => require(id),
    showDocBridgeMod,
    showDocBridgeMod.exports,
  );
  const {
    handleAuxDeliverShowDocument,
    hasActiveImeComposition,
    resetComposerDraftCoordinatorForTests,
  } = showDocBridgeMod.exports;
  resetComposerDraftCoordinatorForTests();

  const refHistoryMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefHistory.js"))(
    (id) => require(id),
    refHistoryMod,
    refHistoryMod.exports,
  );
  const refLifecycleMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefLifecycle.js"))(
    (id) => {
      if (id.endsWith("composerRefHistory.js")) return refHistoryMod.exports;
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { refPillJumpFields: () => ({}) };
      if (id.endsWith("conversationReferences.js")) {
        return { conversationRefId: () => "", conversationRefMessageRole: () => "", isConversationRef: () => false };
      }
      return require(id);
    },
    refLifecycleMod,
    refLifecycleMod.exports,
  );
  const multilineMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerMultilineLayout.mjs"))(
    (id) => require(id),
    multilineMod,
    multilineMod.exports,
  );

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) { return p === "then" ? undefined : noopFnProxy; },
  });

  // Compile REAL MiniSlateComposer.jsx (real Slate editor, real reportChange, real setDraftDocument/clear, real IME handlers)!
  const slateComposerMod = { exports: {} };
  new Function("require", "module", "exports", "React", compileFile("src/components/MiniSlateComposer.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "slate" || id === "slate-react" || id === "slate-history") return require(id);
      if (id.endsWith("composerRefLifecycle.js")) return refLifecycleMod.exports;
      if (id.endsWith("ComposerRefPill.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { buildSlateDocumentFromUserMessageContent: () => [], refPillJumpFields: () => ({}) };
      if (id.endsWith("slashSkills.js")) return { normalizeSkillPillTarget: () => null };
      if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
      if (id.endsWith("composerDropCaret.js")) return { resolveComposerDropPoint: () => null, measureComposerDropCaret: () => null };
      if (id.endsWith("composerPerfDebug.js")) return { setImeComposing: () => {}, noteComposerOnChange: () => {} };
      if (id.endsWith("composerMultilineLayout.mjs")) return multilineMod.exports;
      return require(id);
    },
    slateComposerMod,
    slateComposerMod.exports,
    React,
  );
  const RealMiniSlateComposer = slateComposerMod.exports.default;

  // Thin DesktopChatComposerPill wrapper that renders the REAL MiniSlateComposer and records composerRef handles by panel container!
  const mountedRealComposers = new Map(); // containerEl -> composerRef
  const RealSlateComposerPillWrapper = (props) => {
    const wrapRef = React.useRef(null);
    React.useEffect(() => {
      const el = wrapRef.current;
      if (el) mountedRealComposers.set(el, props.composerRef);
      return () => { if (el) mountedRealComposers.delete(el); };
    }, [props.composerRef]);
    return React.createElement(
      "div",
      { ref: wrapRef, "data-testid": "real-slate-pill" },
      React.createElement(RealMiniSlateComposer, {
        ref: props.composerRef,
        disabled: Boolean(props.textareaDisabled),
        onChange: props.onComposerChange,
        onSend: props.onSubmit,
        onKeyDown: props.onComposerKeyDown,
      }),
    );
  };

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR, attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {}, handleAttachmentFiles: () => {}, handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {}, clearPendingAttachments: () => {}, replacePendingAttachments: () => {}, removePendingAttachmentsByIds: () => {},
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false, isViewingBoundConversation: false, boundConversationId: "", boundConversationTitle: "",
    callState: "idle", elapsedSeconds: 0, panelOpen: false, setPanelOpen: () => {}, returnToBoundConversation: () => {},
    toggleMute: () => {}, endCall: () => {}, startCall: () => {}, redial: () => {}, refreshStatus: () => {},
    selectProvider: () => {}, selectModel: () => {}, selectVoice: () => {}, interrupt: () => {}, sendText: () => {},
    unlockAudioPlayback: () => {}, clearError: () => {}, statusLoading: false, statusSnapshot: null, statusError: "",
    remoteStopNotice: "", selectedProvider: "", selectedModel: "", selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => { if (!lsStore.has(k)) return d; try { return JSON.parse(lsStore.get(k)); } catch { return d; } },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("composerDraft.js")) return composerDraftMod.exports;
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: () => React.createElement("div", { "data-testid": "cocoder-add-root-modal" }) };
    if (id.endsWith("DesktopChatComposerPill.jsx")) return { __esModule: true, default: RealSlateComposerPillWrapper };
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { id: s, deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async () => ({ exists: true, size: 12 }),
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) {
      return { formatCocoderOpenErrorMessage: () => "err", isUnknownStatToolError: () => false, mergePickModalDevices: (d) => d || [], normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }), resolvePickedTargetPath: () => ({ ok: true }), showDocReasonFromError: () => "error", suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, "") };
    }
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy({ readChatLayoutMap: () => ({}), writeChatLayoutMap: () => {}, normalizeCowriterLayoutFromSaved: () => null, resolveCowriterLayoutFromServerIds: async (ids, active) => ({ openDocIds: Array.isArray(ids) ? ids : [], activeDocId: active || null }), focusOptionsFromServerFocus: () => null }, { get: (t, p) => (p in t ? t[p] : () => 480) });
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) return { activeComposerFocusRegistry: { register: () => () => {} }, hasBlockingComposerFocusOverlay: () => false, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) { const v = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} }; return { useAgentLoopDebug: () => v }; }
    if (id.endsWith("shortcuts/store.js")) { const k = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ }; return { dispatcher: noopFnProxy, useShortcut: () => {}, useShortcutScope: () => {}, useChatTabCloseSurface: () => {}, useKeymap: () => k }; }
    if (id.endsWith("shortcuts/core.mjs")) return { canonical: (x) => x, createSidebarShortcutController: () => noopFnProxy, eventBinding: () => "", formatBinding: () => "", isMac: () => true, isSidebarSearchFocused: () => false, mountSidebarFindShortcut: () => () => {}, resolveSidebarFindAction: () => null };
    if (id.endsWith("escClaimRegistry.js")) return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    if (id.endsWith("browserOcclusionRegistry.js")) return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    if (id.endsWith("globalVoiceAudio.js")) return { globalVoiceAudio: noopFnProxy };
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    if (id.endsWith("flowtaskCoreInit.js")) return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS, useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallPanel: StubComp, RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp, TAB_DRAG_MIMES: {}, computeTabReorderSlot: () => null, tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider, ChatScrollRootContext: EmptyContext, ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext, CocoderRefContext: EmptyContext, CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext, RegenerateConfirmModal: StubComp, UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp, DirectSubagentComposerBar: StubComp, resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null, readCoplannerFocusWatermark: () => 0, writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null, applyToolPackageNavResultToOpened: (x) => x, buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {}, isDirectSubagentQueueItem: () => false, detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off", DIRECT_SUBAGENT_SOURCE: "direct", WIDGET_ECHO_EVENT: "e", WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100, WIDGET_ECHO_QUEUE_SOFT_MAX: 5, formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    if (id.includes("chatImageAttachments")) return { useChatImageAttachments: () => STABLE_ATTACHMENTS_HOOK, getReadyAttachmentsForSend: () => STABLE_EMPTY_ARR, getQueueableImageAttachments: () => STABLE_EMPTY_ARR, buildChatOutboundMessage: (x) => x };
    if (id.endsWith("inputPresentation.mjs")) return { startInputPresentation: (opts) => { opts?.clearComposer?.(); return {}; }, projectInputPresentation: (m) => ({ messages: Array.isArray(m) ? m : [], queue: [], retries: [], pending: [] }), reconcilePendingPresentation: () => ({}) };
    if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.endsWith("draftContinuationState.js")) return new Proxy({ IDLE_DRAFT_CONTINUATION: { status: "idle" }, shouldSuppressDraftPersistForContinuation: () => false, reconcileDraftContinuationOnUserEdit: (s) => ({ nextState: s, abortInFlight: false }), resolveEffectiveRecommendationDisplay: () => ({ items: [] }) }, { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) });
    if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []), mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) return new Proxy({ splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }), reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }), pruneExitedTermKeys: () => STABLE_EMPTY_ARR, pruneTermGoneInfo: () => STABLE_EMPTY_OBJ }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((sub) => require(sub), mod, mod.exports);
      return mod.exports;
    }
    return genericExportProxy;
  };

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(sharedResolve, panelMod, panelMod.exports);
  const ChatConversationPanel = panelMod.exports.default;
  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;
  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1", user_id: "u1" };
  let ctrl = null;
  function RealSlateShell() {
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [conversationId, setConversationId] = React.useState("conv-A");
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-A", title: "Conv A", cowriter_layout: baseLayout },
    ]);
    const clearBlockersRef = React.useRef(null);
    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setConversationId(id);
      setConversationList((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }]));
    }, []);
    const openRef = React.useRef(openOrSelectConversation);
    openRef.current = openOrSelectConversation;
    const revealConversation = React.useCallback((cid) => {
      clearBlockersRef.current?.();
      setSelectedProject(null);
      openRef.current?.(cid);
      return true;
    }, []);
    ctrl = {
      getState: () => ({ selectedProject, projectChatOpen, conversationId, conversationList }),
      setSelectedProject,
      setProjectChatOpen,
      setConversationId,
      revealConversation,
    };
    return React.createElement(ChatTab, {
      hidden: false,
      session,
      coreApi: dom.window.flopsCore,
      conversationList,
      conversationId,
      selectConversation: setConversationId,
      openOrSelectConversation,
      selectedProject,
      setSelectedProject,
      projectChatOpen,
      setProjectChatOpen,
      clearShowDocBlockersRef: clearBlockersRef,
      localDeviceId: "dev1",
      historyList: STABLE_EMPTY_ARR,
      archivedIds: STABLE_EMPTY_SET,
      unconfirmedArchiveIds: STABLE_EMPTY_SET,
      panelStreamingById: STABLE_EMPTY_OBJ,
      panelUnreadById: STABLE_EMPTY_OBJ,
      panelAwaitingUserById: STABLE_EMPTY_OBJ,
      manualUnreadHoldById: STABLE_EMPTY_OBJ,
      panelRunningTasksById: STABLE_EMPTY_OBJ,
      effectiveModelOptions: STABLE_EMPTY_ARR,
      agentPickerOptions: STABLE_EMPTY_ARR,
    });
  }

  const root = createRoot(dom.window.document.getElementById("root"));
  const flush = async (ms = 50) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
  const revealInAct = (cid) => { let ok = false; act(() => { ok = ctrl.revealConversation(cid); }); return ok; };
  const getComposerRefIn = (selector) => {
    const el = dom.window.document.querySelector(`${selector} [data-testid="real-slate-pill"]`);
    return el ? mountedRealComposers.get(el) : null;
  };
  const extractDraftText = (d) =>
    Array.isArray(d?.document) ? d.document.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n") : "";

  try {
    await act(async () => { root.render(React.createElement(RealSlateShell)); });
    await flush(80);

    // ── C1: Disk write failure (`false` AND `reject`) MUST NOT advance lastFlushed, MUST NOT unmount dock, and MUST recover cleanly! ──
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-c1`,
      JSON.stringify({ convs: [{ id: "conv-c1", title: "C1 Dock" }], activeId: "conv-c1" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-c1", name: "Proj C1" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);

    const dockC1Ref = getComposerRefIn(".project-chat-dock");
    assert.ok(dockC1Ref?.current, "REAL MiniSlateComposer mounted inside ProjectChatDock");
    await act(async () => { dockC1Ref.current.setPlainText("must not lose on disk failure"); });
    assert.equal(dockC1Ref.current.getText(), "must not lose on disk failure");

    // C1a: setComposerDraft returns false -> reveal ABORTS, dock stays mounted, draft intact!
    diskWriteMode = "false";
    const failFalseRes = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-c1", req: { path: "/work/c1.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    assert.equal(failFalseRes.success, false, "C1: disk returning false MUST NOT mark success");
    assert.equal(failFalseRes.reason, "draft-flush-failed");
    assert.ok(ctrl.getState().selectedProject, "C1: ProjectChatDock MUST remain mounted when draft flush fails");
    assert.equal(dockC1Ref.current.getText(), "must not lose on disk failure", "C1: draft text stays intact in editor");
    assert.equal(realSettings.readComposerDraft("conv-c1"), null, "C1: nothing falsely written on disk");

    // C1b: setComposerDraft rejects -> reveal ABORTS, dock stays mounted, draft STILL intact!
    diskWriteMode = "reject";
    const failRejectRes = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-c1", req: { path: "/work/c1.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    assert.equal(failRejectRes.success, false);
    assert.equal(failRejectRes.reason, "draft-flush-rejected");
    assert.ok(ctrl.getState().selectedProject);
    assert.equal(dockC1Ref.current.getText(), "must not lose on disk failure");

    // C1c: Disk recovers -> retry MUST SUCCEED (proving lastFlushedDraftAtRef did NOT advance during failures!)
    diskWriteMode = "ok";
    const recoverP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-c1", req: { path: "/work/c1.js" }, autoGranted: false },
      revealConversation: revealInAct,
      waitForVisibleHostMs: 1200,
    });
    await flush(60);
    await flush(80);
    await flush(80);
    const recoverRes = await recoverP;
    assert.equal(recoverRes.success, true, `C1: recovery after disk failure must succeed (got ${JSON.stringify(recoverRes)})`);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-c1")), "must not lose on disk failure", "C1: real disk file persisted intact on retry");
    const chatTabC1Ref = getComposerRefIn(".chat-panel-layer.is-active");
    assert.equal(chatTabC1Ref?.current?.getText(), "must not lose on disk failure", "C1: ChatTab REAL MiniSlateComposer restored exact draft from real disk");

    // ── C2 + C4 (same-ms monotonic timestamp) + C5 (legacy expose=true without autoGranted): dual-mounted REAL MiniSlateComposer! ──
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-c2`,
      JSON.stringify({ convs: [{ id: "conv-A", title: "Conv A" }], activeId: "conv-A" }),
    );
    await act(async () => {
      ctrl.setConversationId("conv-A");
      ctrl.setSelectedProject({ id: "proj-c2", name: "Proj C2" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);

    // Freeze Date.now() to force same-millisecond timestamp collision test (C4)!
    Date.now = () => 1700000000000;
    const dockARef = getComposerRefIn(".project-chat-dock");
    assert.ok(dockARef?.current);
    await act(async () => { dockARef.current.setPlainText("same-ms edit 1"); });
    await act(async () => { dockARef.current.setPlainText("same-ms edit 2 from real slate"); });

    // C5: Legacy main process (`autoGranted: undefined`, `expose: true`) + explicit click in aux window (`mainWindowHasFocus = false`) MUST SUCCEED!
    setDraftCalls.length = 0;
    mainWindowHasFocus = false;
    const c5RevealP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/c5.js" }, expose: true }, // autoGranted omitted (old main)
      revealConversation: revealInAct,
    });
    await flush(60);
    await flush(80);
    const c5RevealRes = await c5RevealP;
    assert.equal(c5RevealRes.success, true, `C5: explicit '永远允许' click on old main (expose=true, autoGranted=undefined) MUST NOT be misclassified (got ${JSON.stringify(c5RevealRes)})`);
    const chatTabARef = getComposerRefIn(".chat-panel-layer.is-active");
    assert.equal(chatTabARef?.current?.getText(), "same-ms edit 2 from real slate", "C2+C4: ChatTab REAL MiniSlateComposer adopted dock draft even under same-ms Date.now()");
    // C2: Verify REAL MiniSlateComposer.setDraftDocument()'s synchronous reportChange() did NOT trigger a reverse setComposerDraft from ChatTab!
    const convACalls = setDraftCalls.filter((c) => c.cid === "conv-A");
    assert.equal(convACalls.length, 1, `C2: syncDraftFromPeer MUST NOT trigger reverse setComposerDraft ping-pong (calls=${JSON.stringify(convACalls)})`);
    // C4: Verify monotonic stamp strictly > frozen Date.now()
    assert.ok(convACalls[0].updatedAt > 1700000000000, `C4: same-ms edits got strictly monotonic stamp (${convACalls[0].updatedAt})`);

    // C2 empty-draft clear sync: open dock on conv-A again, clear it -> ChatTab clears with ZERO reverse write!
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-c2", name: "Proj C2" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockARef2 = getComposerRefIn(".project-chat-dock");
    setDraftCalls.length = 0;
    await act(async () => { dockARef2.current.clear(); });
    await flush(60);
    assert.equal(realSettings.readComposerDraft("conv-A"), null, "C2: clear() removed disk draft");
    assert.equal(setDraftCalls.filter((c) => c.cid === "conv-A").length, 1, "C2: clear() synced to sibling ChatTab with ZERO reverse write");

    // ── C3: REAL MiniSlateComposer onCompositionStart / onCompositionEnd (without onChange!) ──
    await act(async () => { dockARef2.current.setPlainText("before ime "); });
    const editableEl = dom.window.document.querySelector('.project-chat-dock [contenteditable="true"]');
    const imeTarget = editableEl?.querySelector("[data-slate-string]") || editableEl;
    assert.ok(imeTarget, "Found real Slate selectable target inside ProjectChatDock");
    // Dispatch REAL CompositionEvent('compositionstart') -> MiniSlateComposer sets imeComposingRef.current = true WITHOUT calling onChange!
    await act(async () => {
      imeTarget.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true, cancelable: true, data: "h" }));
    });
    assert.equal(hasActiveImeComposition(), true, "C3: hasActiveImeComposition detects real MiniSlateComposer.isComposing() immediately after compositionstart");
    const blockedDuringRealIme = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/c3.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    assert.equal(blockedDuringRealIme.success, false, "C3: active real IME composition blocks unmount/switch");
    assert.equal(blockedDuringRealIme.reason, "conversation-inactive");
    assert.ok(ctrl.getState().selectedProject, "C3: ProjectChatDock stayed mounted during real IME");
    // Dispatch REAL CompositionEvent('compositionend') + final text -> unblocks cleanly and flushes committed text!
    await act(async () => {
      imeTarget.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true, cancelable: true, data: "汉字" }));
      dockARef2.current.setPlainText("before ime 汉字");
    });
    assert.equal(hasActiveImeComposition(), false);
    const afterRealImeP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-A", req: { path: "/work/c3.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    await flush(60);
    await flush(80);
    const afterRealImeRes = await afterRealImeP;
    assert.equal(afterRealImeRes.success, true);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-A")), "before ime 汉字");

    // ── C4 part 2: panelId change on a single ChatConversationPanel instance MUST NOT wipe new panelId's disk draft! ──
    Date.now = prevGlobals.DateNow;
    realSettings.writeComposerDraft(
      "conv-Y",
      composerDraftMod.exports.createComposerDraft({
        document: [{ type: "paragraph", children: [{ text: "existing disk draft Y" }] }],
        refs: [],
        attachments: [],
      }),
      Date.now() + 5000,
    );
    let setSwitchPanelId;
    function PanelIdSwitchHarness() {
      const [pid, setPid] = React.useState("conv-X");
      setSwitchPanelId = setPid;
      return React.createElement(ChatConversationPanel, {
        panelId: pid,
        isActive: true,
        session,
        coreApi: dom.window.flopsCore,
        initialCowriterLayout: baseLayout,
      });
    }
    const switchContainer = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(switchContainer);
    const switchRoot = createRoot(switchContainer);
    try {
      await act(async () => { switchRoot.render(React.createElement(PanelIdSwitchHarness)); });
      await flush(80);
      const pillX = switchContainer.querySelector('[data-testid="real-slate-pill"]');
      const refX = mountedRealComposers.get(pillX);
      await act(async () => { refX.current.setPlainText("draft belonging to X"); });
      // Switch panelId conv-X -> conv-Y while conv-X is still in 600ms debounce!
      await act(async () => { setSwitchPanelId("conv-Y"); });
      await flush(100);
      assert.equal(extractDraftText(realSettings.readComposerDraft("conv-X")), "draft belonging to X", "C4: panelId switch flushed old conv-X draft");
      assert.equal(extractDraftText(realSettings.readComposerDraft("conv-Y")), "existing disk draft Y", "C4: panelId switch clear() MUST NOT wipe conv-Y disk draft");
      assert.equal(refX.current.getText(), "existing disk draft Y", "C4: panelId switch cleanly restored conv-Y draft into REAL MiniSlateComposer");
      await act(async () => { switchRoot.unmount(); });
    } finally {
      switchContainer.remove();
    }

    await act(async () => { root.unmount(); });
  } finally {
    try { await act(async () => { root.unmount(); }); } catch {}
    Date.now = prevGlobals.DateNow;
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.Text = prevGlobals.Text;
    globalThis.Range = prevGlobals.Range;
    globalThis.Selection = prevGlobals.Selection;
    globalThis.Event = prevGlobals.Event;
    globalThis.KeyboardEvent = prevGlobals.KeyboardEvent;
    globalThis.CompositionEvent = prevGlobals.CompositionEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL main/settings.js composer draft store: distinguishes stale-timestamp vs real OS io-error and preserves boolean compat", async () => {
  const Module = require("node:module");
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const probeUserData = `/tmp/flops-probe-draft-detailed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ioErrUserData = `/tmp/flops-probe-draft-ioerr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(probeUserData, { recursive: true });
  fs.mkdirSync(ioErrUserData, { recursive: true });

  const loadRealSettings = (userDataDir) => {
    const settingsFile = path.join(repoRoot, "main/settings.js");
    const settingsSrc = fs.readFileSync(settingsFile, "utf8");
    const settingsMod = new Module(settingsFile);
    settingsMod.filename = settingsFile;
    settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "electron") return { app: { getPath: () => userDataDir } };
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      settingsMod._compile(settingsSrc, settingsFile);
    } finally {
      Module._load = origLoad;
    }
    return settingsMod.exports;
  };

  const s = loadRealSettings(probeUserData);
  const futureStamp = Date.now() + 86_400_000;
  const ok1 = s.writeComposerDraftDetailed("conv-1", { version: 2, document: [{ type: "paragraph", children: [{ text: "future" }] }], refs: [], attachments: [] }, futureStamp);
  assert.deepEqual(ok1, { ok: true, updatedAt: futureStamp });

  const meta = s.readComposerDraftMeta("conv-1");
  assert.equal(meta.updatedAt, futureStamp);
  assert.equal(meta.draft?.document?.[0]?.children?.[0]?.text, "future");

  const stale = s.writeComposerDraftDetailed("conv-1", { version: 2, document: [{ type: "paragraph", children: [{ text: "older" }] }], refs: [], attachments: [] }, Date.now());
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "stale-timestamp");
  assert.equal(stale.currentStamp, futureStamp);
  // Boolean backward-compat API still returns exact false
  assert.equal(s.writeComposerDraft("conv-1", null, Date.now()), false);

  const invalid = s.writeComposerDraftDetailed("", null, Date.now());
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "invalid-key");

  // Force a REAL OS EISDIR error during fs.writeFileSync(tmp, ...) by creating composer-drafts.json.tmp as a directory!
  const sErr = loadRealSettings(ioErrUserData);
  fs.mkdirSync(`${sErr.getComposerDraftsPath()}.tmp`, { recursive: true });
  const ioErr = sErr.writeComposerDraftDetailed("conv-io", { version: 2, document: [{ type: "paragraph", children: [{ text: "x" }] }], refs: [], attachments: [] }, Date.now());
  assert.equal(ioErr.ok, false);
  assert.equal(ioErr.reason, "io-error");
  assert.ok(typeof ioErr.error === "string" && ioErr.error.length > 0, `Expected OS error message, got ${JSON.stringify(ioErr)}`);
  assert.equal(sErr.writeComposerDraft("conv-io", null, Date.now()), false);
});

test("REAL MiniSlateComposer + REAL main/settings.js (N1 + N2): dual-dirty conflict & dedup, future clock self-heal vs real OS io-error, and focused non-IME editor protection", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");
  const Module = require("node:module");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Range: globalThis.Range,
    Selection: globalThis.Selection,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CompositionEvent: globalThis.CompositionEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
    DateNow: Date.now,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.Text = dom.window.Text;
  globalThis.Range = dom.window.Range;
  globalThis.Selection = dom.window.Selection;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.CompositionEvent = dom.window.CompositionEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem("flowuser_kUser", "mock-k-user");
  dom.window.document.hasFocus = () => false;

  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const loadRealSettings = (userDataDir) => {
    const settingsFile = path.join(repoRoot, "main/settings.js");
    const settingsSrc = fs.readFileSync(settingsFile, "utf8");
    const settingsMod = new Module(settingsFile);
    settingsMod.filename = settingsFile;
    settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "electron") return { app: { getPath: () => userDataDir } };
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      settingsMod._compile(settingsSrc, settingsFile);
    } finally {
      Module._load = origLoad;
    }
    return settingsMod.exports;
  };

  const normalUserData = `/tmp/flops-probe-n1n2-ok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ioErrUserData = `/tmp/flops-probe-n1n2-ioerr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(normalUserData, { recursive: true });
  fs.mkdirSync(ioErrUserData, { recursive: true });
  const realSettings = loadRealSettings(normalUserData);
  const ioErrSettings = loadRealSettings(ioErrUserData);
  // Real OS EISDIR directory blocking atomic tmp file write!
  fs.mkdirSync(`${ioErrSettings.getComposerDraftsPath()}.tmp`, { recursive: true });

  let useIoErrorDisk = false;
  let exposeGetMeta = true;
  const detailedWriteCalls = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  dom.window.flopsCore = {
    patchCowriterLayout: async () => ({ ok: true }),
    getComposerDraft: async (cid) => realSettings.readComposerDraft(cid),
    getComposerDraftMeta: async (cid) => {
      if (!exposeGetMeta) {
        throw new Error("Error invoking remote method 'core:composerDraft:getMeta': Error: No handler registered for 'core:composerDraft:getMeta'");
      }
      return realSettings.readComposerDraftMeta(cid);
    },
    setComposerDraft: async (cid, draft, updatedAt) => {
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      return target.writeComposerDraft(cid, draft, updatedAt);
    },
    setComposerDraftDetailed: async (cid, draft, updatedAt) => {
      await new Promise((r) => setTimeout(r, 15));
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      const res = target.writeComposerDraftDetailed(cid, draft, updatedAt);
      detailedWriteCalls.push({ cid, updatedAt, res });
      return res;
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
        ...(id === "conv-b4-enc-locked" ? { encrypted: true, locked_reason: "missing_agent_key" } : {}),
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: {
      command: async (cmd, args) => {
        if (cmd === "showdoc.resolve") {
          const p = String(args?.path || "");
          const roots = Array.isArray(args?.roots) ? args.roots : [];
          const hit = roots.find((r) => p === r || p.startsWith(`${r}/`)) || null;
          return {
            ok: true,
            result: { ok: true, exists: true, kind: "file", realPath: p, matchedRoot: hit ? { path: hit, realPath: hit } : null, openPath: hit ? p : "" },
          };
        }
        return { ok: true };
      },
    },
    auxWorkspace: { onGlobalState: () => () => {} },
  };

  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  const composerDraftMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerDraft.js"))((id) => require(id), composerDraftMod, composerDraftMod.exports);
  const { createComposerDraft } = composerDraftMod.exports;

  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))((id) => require(id), showDocBridgeMod, showDocBridgeMod.exports);
  const {
    handleAuxDeliverShowDocument,
    flushAllPendingComposerDrafts,
    recordFlushedComposerDraft,
    allocateComposerDraftTimestamp,
    resetComposerDraftCoordinatorForTests,
  } = showDocBridgeMod.exports;
  resetComposerDraftCoordinatorForTests();

  const refHistoryMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefHistory.js"))((id) => require(id), refHistoryMod, refHistoryMod.exports);
  const refLifecycleMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefLifecycle.js"))(
    (id) => {
      if (id.endsWith("composerRefHistory.js")) return refHistoryMod.exports;
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { refPillJumpFields: () => ({}) };
      if (id.endsWith("conversationReferences.js")) {
        return { conversationRefId: () => "", conversationRefMessageRole: () => "", isConversationRef: () => false };
      }
      return require(id);
    },
    refLifecycleMod,
    refLifecycleMod.exports,
  );
  const multilineMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerMultilineLayout.mjs"))((id) => require(id), multilineMod, multilineMod.exports);

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) { return p === "then" ? undefined : noopFnProxy; },
  });

  const slateComposerMod = { exports: {} };
  new Function("require", "module", "exports", "React", compileFile("src/components/MiniSlateComposer.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "slate" || id === "slate-react" || id === "slate-history") return require(id);
      if (id.endsWith("composerRefLifecycle.js")) return refLifecycleMod.exports;
      if (id.endsWith("ComposerRefPill.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { buildSlateDocumentFromUserMessageContent: () => [], refPillJumpFields: () => ({}) };
      if (id.endsWith("slashSkills.js")) return { normalizeSkillPillTarget: () => null };
      if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
      if (id.endsWith("composerDropCaret.js")) return { resolveComposerDropPoint: () => null, measureComposerDropCaret: () => null };
      if (id.endsWith("composerPerfDebug.js")) return { setImeComposing: () => {}, noteComposerOnChange: () => {} };
      if (id.endsWith("composerMultilineLayout.mjs")) return multilineMod.exports;
      return require(id);
    },
    slateComposerMod,
    slateComposerMod.exports,
    React,
  );
  const RealMiniSlateComposer = slateComposerMod.exports.default;

  const mountedRealComposers = new Map();
  const mountedRealSubmitters = new Map();
  const mountedRealKeyDowns = new Map();
  const RealSlateComposerPillWrapper = (props) => {
    const wrapRef = React.useRef(null);
    const submitRef = React.useRef(props.onSubmit);
    submitRef.current = props.onSubmit;
    const keyDownRef = React.useRef(props.onComposerKeyDown);
    keyDownRef.current = props.onComposerKeyDown;
    React.useEffect(() => {
      const el = wrapRef.current;
      if (el) {
        mountedRealComposers.set(el, props.composerRef);
        mountedRealSubmitters.set(el, () => submitRef.current?.());
        mountedRealKeyDowns.set(el, (ev) => keyDownRef.current?.(ev));
      }
      return () => {
        if (el) {
          mountedRealComposers.delete(el);
          mountedRealSubmitters.delete(el);
          mountedRealKeyDowns.delete(el);
        }
      };
    }, [props.composerRef]);
    return React.createElement(
      "div",
      { ref: wrapRef, "data-testid": "real-slate-pill" },
      React.createElement(RealMiniSlateComposer, {
        ref: props.composerRef,
        disabled: Boolean(props.textareaDisabled),
        onChange: props.onComposerChange,
        onSend: props.onSubmit,
        onKeyDown: props.onComposerKeyDown,
      }),
    );
  };

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR, attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {}, handleAttachmentFiles: () => {}, handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {}, clearPendingAttachments: () => {}, replacePendingAttachments: () => {}, removePendingAttachmentsByIds: () => {},
  };
  const activeAttachmentSetters = new Set();
  const useStatefulAttachmentsHook = () => {
    const [pendingAttachments, setPendingAttachments] = React.useState(STABLE_EMPTY_ARR);
    const attachmentInputRef = React.useRef(null);
    React.useEffect(() => {
      activeAttachmentSetters.add(setPendingAttachments);
      return () => { activeAttachmentSetters.delete(setPendingAttachments); };
    }, []);
    const clearPendingAttachments = React.useCallback(() => setPendingAttachments(STABLE_EMPTY_ARR), []);
    const replacePendingAttachments = React.useCallback(
      (list) => setPendingAttachments(Array.isArray(list) && list.length > 0 ? list : STABLE_EMPTY_ARR),
      [],
    );
    const removePendingAttachmentsByIds = React.useCallback((ids) => {
      const idSet = new Set(Array.isArray(ids) ? ids : []);
      if (idSet.size === 0) return;
      setPendingAttachments((prev) => {
        const next = prev.filter((a) => !idSet.has(a?.id));
        return next.length > 0 ? next : STABLE_EMPTY_ARR;
      });
    }, []);
    return React.useMemo(
      () => ({
        pendingAttachments,
        attachmentInputRef,
        handleAttachmentSelected: () => {},
        handleAttachmentFiles: () => {},
        handleUpdateAnnotatedAttachment: () => {},
        handleRemoveAttachment: () => {},
        clearPendingAttachments,
        replacePendingAttachments,
        removePendingAttachmentsByIds,
      }),
      [pendingAttachments, clearPendingAttachments, replacePendingAttachments, removePendingAttachmentsByIds],
    );
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false, isViewingBoundConversation: false, boundConversationId: "", boundConversationTitle: "",
    callState: "idle", elapsedSeconds: 0, panelOpen: false, setPanelOpen: () => {}, returnToBoundConversation: () => {},
    toggleMute: () => {}, endCall: () => {}, startCall: () => {}, redial: () => {}, refreshStatus: () => {},
    selectProvider: () => {}, selectModel: () => {}, selectVoice: () => {}, interrupt: () => {}, sendText: () => {},
    unlockAudioPlayback: () => {}, clearError: () => {}, statusLoading: false, statusSnapshot: null, statusError: "",
    remoteStopNotice: "", selectedProvider: "", selectedModel: "", selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => { if (!lsStore.has(k)) return d; try { return JSON.parse(lsStore.get(k)); } catch { return d; } },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("composerDraft.js")) return composerDraftMod.exports;
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("DesktopChatComposerPill.jsx")) return { __esModule: true, default: RealSlateComposerPillWrapper };
    if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: RealMiniSlateComposer };
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("backdropDismiss.js")) return { backdropDismiss: () => ({}) };
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { id: s, deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async () => ({ exists: true, size: 12 }),
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) {
      return {
        formatCocoderOpenErrorMessage: () => "err", isUnknownStatToolError: () => false,
        mergePickModalDevices: (d) => d || [], normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }),
        resolvePickedTargetPath: () => ({ ok: true }), showDocReasonFromError: () => "error",
        suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, ""),
      };
    }
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy(
        {
          readChatLayoutMap: () => ({}), writeChatLayoutMap: () => {}, normalizeCowriterLayoutFromSaved: () => null,
          resolveCowriterLayoutFromServerIds: async (ids, active) => ({ openDocIds: Array.isArray(ids) ? ids : [], activeDocId: active || null }),
          focusOptionsFromServerFocus: () => null,
        },
        { get: (t, p) => (p in t ? t[p] : () => 480) },
      );
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) {
      return { activeComposerFocusRegistry: { register: () => () => {} }, hasBlockingComposerFocusOverlay: () => false, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
    }
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) {
      const val = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} };
      return { useAgentLoopDebug: () => val };
    }
    if (id.endsWith("shortcuts/store.js")) {
      const stableKeymap = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ };
      return { dispatcher: noopFnProxy, useShortcut: () => {}, useShortcutScope: () => {}, useChatTabCloseSurface: () => {}, useKeymap: () => stableKeymap };
    }
    if (id.endsWith("shortcuts/core.mjs")) return { canonical: (x) => x, createSidebarShortcutController: () => noopFnProxy, eventBinding: () => "", formatBinding: () => "", isMac: () => true, isSidebarSearchFocused: () => false, mountSidebarFindShortcut: () => () => {}, resolveSidebarFindAction: () => null };
    if (id.endsWith("escClaimRegistry.js")) return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    if (id.endsWith("browserOcclusionRegistry.js")) return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    if (id.endsWith("globalVoiceAudio.js")) return { globalVoiceAudio: noopFnProxy };
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    if (id.endsWith("flowtaskCoreInit.js")) return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS, useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallPanel: StubComp, RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp, TAB_DRAG_MIMES: {}, computeTabReorderSlot: () => null, tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider, ChatScrollRootContext: EmptyContext, ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext, CocoderRefContext: EmptyContext, CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext, RegenerateConfirmModal: StubComp, UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp, DirectSubagentComposerBar: StubComp, resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null, readCoplannerFocusWatermark: () => 0, writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null, applyToolPackageNavResultToOpened: (x) => x, buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {}, isDirectSubagentQueueItem: () => false, detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off", DIRECT_SUBAGENT_SOURCE: "direct", WIDGET_ECHO_EVENT: "e", WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100, WIDGET_ECHO_QUEUE_SOFT_MAX: 5, formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("realtimeCallStore.jsx")) return { useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallProvider: PassThroughProvider };
    if (id.endsWith("useTopStatusWidgets.js")) return { useTopStatusWidgets: () => STABLE_TOP_WIDGETS };
    if (id.endsWith("useDirectSubagentMode.js")) return { useDirectSubagentMode: () => STABLE_SUBAGENT_HOOK };
    if (id.endsWith("conversationModelLabel.js")) return { getEffectiveConversationModel: () => "", resolveEffectiveModelId: () => "" };
    if (id.endsWith("encryption.js")) return { hasKUser: () => true, ensureKUser: async () => true };
    if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
    if (id.includes("composerInterjectionShortcut") || id.includes("midGenerationSend") || id.endsWith("sendKeyPolicy.js") || id.endsWith("sendKeyPolicy.mjs")) {
      return {
        DEFAULT_MID_GEN_SEND_MODE: "interject",
        resolveMidGenerationEnterAction: (ev) => {
          if (!ev || ev.key !== "Enter") return null;
          return ev.metaKey || ev.ctrlKey ? { action: "queue" } : { action: "interject" };
        },
        resolveMidGenerationPrimaryAction: () => "interject",
        readMidGenerationSendMode: () => "interject",
      };
    }
    if (id.endsWith("workspaceIcons.jsx") || id.includes("ProjectWorkspace")) {
      return new Proxy(
        { __esModule: true, default: StubComp, ProjectWorkspace: ({ children }) => React.createElement("div", { className: "project-ws-stub" }, children) },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    if (id.includes("chatImageAttachments")) {
      return {
        useChatImageAttachments: useStatefulAttachmentsHook,
        getReadyAttachmentsForSend: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        getQueueableImageAttachments: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        buildChatOutboundMessage: (text, atts) => (Array.isArray(atts) && atts.length > 0 ? [{ type: "text", text }, ...atts] : text),
      };
    }
    if (id.endsWith("inputPresentation.mjs")) return { startInputPresentation: (opts) => { opts?.clearComposer?.(); return {}; }, projectInputPresentation: (m) => ({ messages: Array.isArray(m) ? m : [], queue: [], retries: [], pending: [] }), reconcilePendingPresentation: () => ({}) };
    if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.endsWith("draftContinuationState.js")) return new Proxy({ IDLE_DRAFT_CONTINUATION: { status: "idle" }, shouldSuppressDraftPersistForContinuation: () => false, reconcileDraftContinuationOnUserEdit: (s) => ({ nextState: s, abortInFlight: false }), resolveEffectiveRecommendationDisplay: () => ({ items: [] }) }, { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) });
    if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []), mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) return new Proxy({ splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }), reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }), pruneExitedTermKeys: () => STABLE_EMPTY_ARR, pruneTermGoneInfo: () => STABLE_EMPTY_OBJ }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((sub) => require(sub), mod, mod.exports);
      return mod.exports;
    }
    return genericExportProxy;
  };

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(sharedResolve, panelMod, panelMod.exports);
  const ChatConversationPanel = panelMod.exports.default;
  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;
  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1", user_id: "u1" };
  const makeDraftObj = (text) => createComposerDraft({ document: [{ type: "paragraph", children: [{ text }] }], refs: [], attachments: [] });
  const extractDraftText = (d) =>
    Array.isArray(d?.document) ? d.document.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n") : "";
  const flush = async (ms = 50) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  let ctrl = null;
  function N1N2Shell() {
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [conversationId, setConversationId] = React.useState("conv-future");
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-future", title: "Conv Future", cowriter_layout: baseLayout },
      { id: "conv-dual", title: "Conv Dual", cowriter_layout: baseLayout },
      { id: "conv-focus", title: "Conv Focus", cowriter_layout: baseLayout },
    ]);
    const clearBlockersRef = React.useRef(null);
    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setConversationId(id);
      setConversationList((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }]));
    }, []);
    const openRef = React.useRef(openOrSelectConversation);
    openRef.current = openOrSelectConversation;
    const revealConversation = React.useCallback((cid) => {
      clearBlockersRef.current?.();
      setSelectedProject(null);
      openRef.current?.(cid);
      return true;
    }, []);
    ctrl = {
      getState: () => ({ selectedProject, projectChatOpen, conversationId }),
      setSelectedProject,
      setProjectChatOpen,
      setConversationId,
      revealConversation,
    };
    return React.createElement(ChatTab, {
      hidden: false,
      session,
      coreApi: dom.window.flopsCore,
      conversationList,
      conversationId,
      selectConversation: setConversationId,
      openOrSelectConversation,
      selectedProject,
      setSelectedProject,
      projectChatOpen,
      setProjectChatOpen,
      clearShowDocBlockersRef: clearBlockersRef,
      localDeviceId: "dev1",
      historyList: STABLE_EMPTY_ARR,
      archivedIds: STABLE_EMPTY_SET,
      unconfirmedArchiveIds: STABLE_EMPTY_SET,
      panelStreamingById: STABLE_EMPTY_OBJ,
      panelUnreadById: STABLE_EMPTY_OBJ,
      panelAwaitingUserById: STABLE_EMPTY_OBJ,
      manualUnreadHoldById: STABLE_EMPTY_OBJ,
      panelRunningTasksById: STABLE_EMPTY_OBJ,
      effectiveModelOptions: STABLE_EMPTY_ARR,
      agentPickerOptions: STABLE_EMPTY_ARR,
    });
  }

  const root = createRoot(dom.window.document.getElementById("root"));
  const revealInAct = (cid) => { let ok = false; act(() => { ok = ctrl.revealConversation(cid); }); return ok; };
  const getComposerRefIn = (selector) => {
    const el = dom.window.document.querySelector(`${selector} [data-testid="real-slate-pill"]`);
    return el ? mountedRealComposers.get(el) : null;
  };

  try {
    // ── N1-B Part 1: Pre-existing future clock timestamp (+24h) on real disk -> getComposerDraftMeta advances watermark! ──
    const future24h = Date.now() + 86_400_000;
    realSettings.writeComposerDraft("conv-future", makeDraftObj("seed from future clock"), future24h);
    resetComposerDraftCoordinatorForTests(); // Simulate fresh app restart (`lastAllocatedDraftStamp = 0`)

    await act(async () => { root.render(React.createElement(N1N2Shell)); });
    await flush(80);
    const futureRef = getComposerRefIn(".chat-panel-layer.is-active");
    assert.equal(futureRef?.current?.getText(), "seed from future clock", "N1-B: restored future-stamped disk draft");
    detailedWriteCalls.length = 0;
    await act(async () => { futureRef.current.setPlainText("edited after NTP rollback"); });
    const flushFuture = await flushAllPendingComposerDrafts();
    assert.equal(flushFuture.ok, true, `N1-B: future-stamped disk draft must flush cleanly on first attempt (got ${JSON.stringify(flushFuture)})`);
    assert.equal(detailedWriteCalls.length, 1, "N1-B: watermark already advanced via getComposerDraftMeta so ZERO stale retry needed");
    assert.ok(detailedWriteCalls[0].updatedAt > future24h, "N1-B: new stamp strictly exceeds pre-existing future disk stamp");
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-future")), "edited after NTP rollback");

    // ── N1-B Part 2: Future clock (+48h) WITHOUT getComposerDraftMeta -> setComposerDraftDetailed self-heals once! ──
    const future48h = Date.now() + 172_800_000;
    realSettings.writeComposerDraft("conv-future-nometa", makeDraftObj("future without meta"), future48h);
    resetComposerDraftCoordinatorForTests();
    exposeGetMeta = false;
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-f2`,
      JSON.stringify({ convs: [{ id: "conv-future-nometa", title: "Future NoMeta" }], activeId: "conv-future-nometa" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-f2", name: "Proj F2" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockF2Ref = getComposerRefIn(".project-chat-dock");
    assert.equal(dockF2Ref?.current?.getText(), "future without meta");
    detailedWriteCalls.length = 0;
    await act(async () => { dockF2Ref.current.setPlainText("self-healed after stale-timestamp"); });
    const flushNoMeta = await flushAllPendingComposerDrafts();
    assert.equal(flushNoMeta.ok, true, `N1-B: setComposerDraftDetailed must self-heal pre-existing future stamp (got ${JSON.stringify(flushNoMeta)})`);
    assert.equal(detailedWriteCalls.length, 2, "N1-B: 1 stale-timestamp + 1 auto-healed retry");
    assert.equal(detailedWriteCalls[0].res.reason, "stale-timestamp");
    assert.equal(detailedWriteCalls[1].res.ok, true);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-future-nometa")), "self-healed after stale-timestamp");
    exposeGetMeta = true;

    // ── N1-B Part 3: REAL OS EISDIR io-error MUST NOT retry as stale-timestamp and MUST abort reveal safely! ──
    useIoErrorDisk = true;
    detailedWriteCalls.length = 0;
    await act(async () => { dockF2Ref.current.setPlainText("must survive real OS io-error"); });
    const ioErrReveal = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-future-nometa", req: { path: "/work/ioerr.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    assert.equal(ioErrReveal.success, false, "N1-B: real OS io-error MUST abort showDocument reveal");
    assert.equal(ioErrReveal.reason, "draft-io-error", `N1-B: distinct draft-io-error reason (got ${JSON.stringify(ioErrReveal)})`);
    assert.equal(detailedWriteCalls.length, 1, "N1-B: io-error MUST NOT retry with bumped timestamp");
    assert.equal(detailedWriteCalls[0].res.reason, "io-error");
    assert.ok(ctrl.getState().selectedProject, "N1-B: ProjectChatDock stays mounted on real OS io-error");
    assert.equal(dockF2Ref.current.getText(), "must survive real OS io-error");
    // Recover real disk -> reveal succeeds and writes exact draft!
    useIoErrorDisk = false;
    const ioRecoverP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-future-nometa", req: { path: "/work/ioerr.js" }, autoGranted: false },
      revealConversation: revealInAct,
      waitForVisibleHostMs: 1200,
    });
    await flush(60);
    await flush(80);
    await flush(80);
    const ioRecoverRes = await ioRecoverP;
    assert.equal(ioRecoverRes.success, true, `N1-B: recovery after real OS io-error succeeds (got ${JSON.stringify(ioRecoverRes)})`);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-future-nometa")), "must survive real OS io-error");

    // ── N1-A: Dual-mounted SAME conversation (`conv-dual`) BOTH simultaneously dirty! ──
    await act(async () => { ctrl.setConversationId("conv-dual"); });
    await flush(80);
    const tabDualRef = getComposerRefIn(".chat-panel-layer.is-active");
    assert.ok(tabDualRef?.current);
    // Open ProjectChatDock on the SAME conv-dual while leaving ChatTab mounted in the background!
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-dual`,
      JSON.stringify({ convs: [{ id: "conv-dual", title: "Conv Dual" }], activeId: "conv-dual" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-dual", name: "Proj Dual" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockDualRef = getComposerRefIn(".project-chat-dock");
    assert.ok(dockDualRef?.current);

    // Subcase 1: TWO DIFFERENT dirty drafts simultaneously on conv-dual -> MUST NOT silently discard either!
    detailedWriteCalls.length = 0;
    await act(async () => {
      tabDualRef.current.setPlainText("Tab unique unsaved draft");
      dockDualRef.current.setPlainText("Dock different unsaved draft");
    });
    const conflictReveal = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-dual", req: { path: "/work/dual.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    assert.equal(conflictReveal.success, false, "N1-A: dual DIFFERENT dirty drafts MUST abort reveal instead of silently discarding one");
    assert.equal(conflictReveal.reason, "draft-conflict", `Expected draft-conflict, got ${JSON.stringify(conflictReveal)}`);
    assert.equal(detailedWriteCalls.filter((c) => c.cid === "conv-dual").length, 0, "N1-A: conflict aborts BEFORE overwriting primary disk key with either side");
    assert.ok(ctrl.getState().selectedProject, "N1-A: ProjectChatDock stays mounted on conflict");
    assert.equal(tabDualRef.current.getText(), "Tab unique unsaved draft", "N1-A: ChatTab dirty draft 100% preserved");
    assert.equal(dockDualRef.current.getText(), "Dock different unsaved draft", "N1-A: ProjectChatDock dirty draft 100% preserved");

    // Subcase 2: TWO IDENTICAL dirty drafts on conv-dual with different timestamps (T1 < T2) -> deduplicated to ONE write, ZERO stale error!
    detailedWriteCalls.length = 0;
    await act(async () => {
      tabDualRef.current.setPlainText("Converged identical draft");
      dockDualRef.current.setPlainText("Converged identical draft");
    });
    const dedupRevealP = handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-dual", req: { path: "/work/dual.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    await flush(60);
    await flush(80);
    const dedupRevealRes = await dedupRevealP;
    assert.equal(dedupRevealRes.success, true, `N1-A: identical dual dirty drafts must deduplicate & succeed (got ${JSON.stringify(dedupRevealRes)})`);
    assert.equal(detailedWriteCalls.filter((c) => c.cid === "conv-dual").length, 1, "N1-A: only max-stamp winner wrote to disk (ZERO stale-timestamp error!)");
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-dual")), "Converged identical draft");

    // Subcase 3: Same-ms frozen clock + live sibling write (within renderer watermark) MUST NOT be misclassified as future clock skew!
    Date.now = () => 1700000500000;
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-dual", name: "Proj Dual" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockDualRef2 = getComposerRefIn(".project-chat-dock");
    // Dock edits at stamp S1, then simulate another live renderer panel having already written a higher stamp S2 > S1
    await act(async () => { dockDualRef2.current.setPlainText("stale local under frozen clock"); });
    const liveSiblingStamp = allocateComposerDraftTimestamp() + 5;
    allocateComposerDraftTimestamp(liveSiblingStamp); // watermark >= liveSiblingStamp
    realSettings.writeComposerDraft("conv-dual", makeDraftObj("newer live sibling write"), liveSiblingStamp);
    detailedWriteCalls.length = 0;
    const sameMsConflict = await flushAllPendingComposerDrafts();
    assert.equal(sameMsConflict.ok, false, "N1-A/B: live sibling stamp under frozen clock MUST NOT be overwritten as future clock skew");
    assert.equal(sameMsConflict.reason, "draft-timestamp-conflict", `Got ${JSON.stringify(sameMsConflict)}`);
    assert.equal(detailedWriteCalls.length, 1, "Must NOT retry against live sibling stamp");
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-dual")), "newer live sibling write");
    Date.now = prevGlobals.DateNow;

    // ── N2: Focused active non-IME editor MUST NOT be overwritten/reset by delayed async peer push! ──
    // First clean up conv-dual dock so we switch cleanly to conv-focus
    await act(async () => {
      ctrl.setSelectedProject(null);
      ctrl.setConversationId("conv-focus");
    });
    await flush(80);
    const focusTabRef = getComposerRefIn(".chat-panel-layer.is-active");
    assert.ok(focusTabRef?.current);
    // Seed a clean flushed draft on conv-focus
    await act(async () => { focusTabRef.current.setPlainText("active focused editor text"); });
    assert.equal((await flushAllPendingComposerDrafts()).ok, true);
    assert.equal(focusTabRef.current.getText(), "active focused editor text");

    // Focus the real Slate contenteditable inside .chat-composer-wrap (non-IME!)
    const focusEditable = dom.window.document.querySelector('.chat-panel-layer.is-active .chat-composer-wrap [contenteditable="true"]');
    assert.ok(focusEditable, "Found real Slate contenteditable inside .chat-composer-wrap");
    focusEditable.setAttribute("tabindex", "0");
    await act(async () => { focusEditable.focus(); });
    assert.equal(dom.window.document.activeElement, focusEditable, "Editor is actively focused");

    // Delayed async peer push with a HIGHER stamp arrives while user is focused in active non-IME editor!
    detailedWriteCalls.length = 0;
    const peerHigherStamp = allocateComposerDraftTimestamp() + 50;
    await act(async () => {
      recordFlushedComposerDraft({
        conversationId: "conv-focus",
        value: makeDraftObj("delayed peer push that must NOT clobber focused editor"),
        updatedAt: peerHigherStamp,
        sourceInstance: Symbol("remote-dock"),
      });
    });
    await flush(40);
    assert.equal(focusTabRef.current.getText(), "active focused editor text", "N2: focused active non-IME editor MUST NOT be overwritten by async peer push");
    assert.equal(detailedWriteCalls.length, 0, "N2: zero reverse write triggered");

    // Now blur the editor (activeElement leaves .chat-composer-wrap) -> subsequent peer push DOES sync cleanly!
    await act(async () => { focusEditable.blur(); });
    assert.notEqual(dom.window.document.activeElement, focusEditable);
    const peerAfterBlurStamp = allocateComposerDraftTimestamp(peerHigherStamp) + 50;
    await act(async () => {
      recordFlushedComposerDraft({
        conversationId: "conv-focus",
        value: makeDraftObj("synced cleanly after blur"),
        updatedAt: peerAfterBlurStamp,
        sourceInstance: Symbol("remote-dock"),
      });
    });
    await flush(40);
    assert.equal(focusTabRef.current.getText(), "synced cleanly after blur", "N2: unfocused clean editor adopts newer peer draft cleanly");
    assert.equal(detailedWriteCalls.length, 0, "N2+C2: zero reverse ping-pong write after blur sync");

    await act(async () => { root.unmount(); });
  } finally {
    try { await act(async () => { root.unmount(); }); } catch {}
    Date.now = prevGlobals.DateNow;
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.Text = prevGlobals.Text;
    globalThis.Range = prevGlobals.Range;
    globalThis.Selection = prevGlobals.Selection;
    globalThis.Event = prevGlobals.Event;
    globalThis.KeyboardEvent = prevGlobals.KeyboardEvent;
    globalThis.CompositionEvent = prevGlobals.CompositionEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL B1/M1/M2 + Legacy Main: 600ms debounce/blur/unmount conflict guard, explicit UI feedback in main & aux, concurrent sibling edit during async winner flush (future & normal clock), and old-main fallback", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");
  const Module = require("node:module");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div><div id='aux-root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Range: globalThis.Range,
    Selection: globalThis.Selection,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CompositionEvent: globalThis.CompositionEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
    DateNow: Date.now,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.Text = dom.window.Text;
  globalThis.Range = dom.window.Range;
  globalThis.Selection = dom.window.Selection;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.CompositionEvent = dom.window.CompositionEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem("flowuser_kUser", "mock-k-user");
  dom.window.document.hasFocus = () => false;

  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const loadRealSettings = (userDataDir) => {
    const settingsFile = path.join(repoRoot, "main/settings.js");
    const settingsSrc = fs.readFileSync(settingsFile, "utf8");
    const settingsMod = new Module(settingsFile);
    settingsMod.filename = settingsFile;
    settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "electron") return { app: { getPath: () => userDataDir } };
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      settingsMod._compile(settingsSrc, settingsFile);
    } finally {
      Module._load = origLoad;
    }
    return settingsMod.exports;
  };

  const normalDir = `/tmp/flops-probe-b1m1m2-ok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ioErrDir = `/tmp/flops-probe-b1m1m2-ioerr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(normalDir, { recursive: true });
  fs.mkdirSync(ioErrDir, { recursive: true });
  const realSettings = loadRealSettings(normalDir);
  const ioErrSettings = loadRealSettings(ioErrDir);
  fs.mkdirSync(`${ioErrSettings.getComposerDraftsPath()}.tmp`, { recursive: true });

  let useIoErrorDisk = false;
  let exposeGetMeta = true;
  let legacyMainBoolReturnMode = null; // null | "false" | "true"
  let beforeWriteHook = null;
  const detailedWriteCalls = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  dom.window.flopsCore = {
    patchCowriterLayout: async () => ({ ok: true }),
    getComposerDraft: async (cid) => realSettings.readComposerDraft(cid),
    getComposerDraftMeta: async (cid) => {
      if (!exposeGetMeta) {
        throw new Error("Error invoking remote method 'core:composerDraft:getMeta': Error: No handler registered for 'core:composerDraft:getMeta'");
      }
      return realSettings.readComposerDraftMeta(cid);
    },
    setComposerDraft: async (cid, draft, updatedAt) => {
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      return target.writeComposerDraft(cid, draft, updatedAt);
    },
    setComposerDraftDetailed: async (cid, draft, updatedAt) => {
      if (typeof beforeWriteHook === "function") {
        const hook = beforeWriteHook;
        await hook({ cid, draft, updatedAt });
      }
      await new Promise((r) => setTimeout(r, 15));
      if (legacyMainBoolReturnMode === "false") {
        detailedWriteCalls.push({ cid, updatedAt, res: false });
        return false;
      }
      if (legacyMainBoolReturnMode === "true") {
        const ok = realSettings.writeComposerDraft(cid, draft, updatedAt);
        detailedWriteCalls.push({ cid, updatedAt, res: ok });
        return ok;
      }
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      const res = target.writeComposerDraftDetailed(cid, draft, updatedAt);
      detailedWriteCalls.push({ cid, updatedAt, res });
      return res;
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
        ...(id === "conv-b4-enc-locked" ? { encrypted: true, locked_reason: "missing_agent_key" } : {}),
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: {
      command: async (cmd, args) => {
        if (cmd === "showdoc.resolve") {
          const p = String(args?.path || "");
          const roots = Array.isArray(args?.roots) ? args.roots : [];
          const hit = roots.find((r) => p === r || p.startsWith(`${r}/`)) || null;
          return {
            ok: true,
            result: { ok: true, exists: true, kind: "file", realPath: p, matchedRoot: hit ? { path: hit, realPath: hit } : null, openPath: hit ? p : "" },
          };
        }
        return { ok: true };
      },
    },
    auxWorkspace: { onGlobalState: () => () => {} },
  };

  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  const composerDraftMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerDraft.js"))((id) => require(id), composerDraftMod, composerDraftMod.exports);
  const { createComposerDraft } = composerDraftMod.exports;

  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))((id) => require(id), showDocBridgeMod, showDocBridgeMod.exports);
  const {
    handleAuxDeliverShowDocument,
    flushAllPendingComposerDrafts,
    resetComposerDraftCoordinatorForTests,
  } = showDocBridgeMod.exports;
  resetComposerDraftCoordinatorForTests();

  const refHistoryMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefHistory.js"))((id) => require(id), refHistoryMod, refHistoryMod.exports);
  const refLifecycleMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefLifecycle.js"))(
    (id) => {
      if (id.endsWith("composerRefHistory.js")) return refHistoryMod.exports;
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { refPillJumpFields: () => ({}) };
      if (id.endsWith("conversationReferences.js")) {
        return { conversationRefId: () => "", conversationRefMessageRole: () => "", isConversationRef: () => false };
      }
      return require(id);
    },
    refLifecycleMod,
    refLifecycleMod.exports,
  );
  const multilineMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerMultilineLayout.mjs"))((id) => require(id), multilineMod, multilineMod.exports);

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) { return p === "then" ? undefined : noopFnProxy; },
  });

  const slateComposerMod = { exports: {} };
  new Function("require", "module", "exports", "React", compileFile("src/components/MiniSlateComposer.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "slate" || id === "slate-react" || id === "slate-history") return require(id);
      if (id.endsWith("composerRefLifecycle.js")) return refLifecycleMod.exports;
      if (id.endsWith("ComposerRefPill.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { buildSlateDocumentFromUserMessageContent: () => [], refPillJumpFields: () => ({}) };
      if (id.endsWith("slashSkills.js")) return { normalizeSkillPillTarget: () => null };
      if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
      if (id.endsWith("composerDropCaret.js")) return { resolveComposerDropPoint: () => null, measureComposerDropCaret: () => null };
      if (id.endsWith("composerPerfDebug.js")) return { setImeComposing: () => {}, noteComposerOnChange: () => {} };
      if (id.endsWith("composerMultilineLayout.mjs")) return multilineMod.exports;
      return require(id);
    },
    slateComposerMod,
    slateComposerMod.exports,
    React,
  );
  const RealMiniSlateComposer = slateComposerMod.exports.default;

  const mountedRealComposers = new Map();
  const mountedRealSubmitters = new Map();
  const mountedRealKeyDowns = new Map();
  const RealSlateComposerPillWrapper = (props) => {
    const wrapRef = React.useRef(null);
    const submitRef = React.useRef(props.onSubmit);
    submitRef.current = props.onSubmit;
    const keyDownRef = React.useRef(props.onComposerKeyDown);
    keyDownRef.current = props.onComposerKeyDown;
    React.useEffect(() => {
      const el = wrapRef.current;
      if (el) {
        mountedRealComposers.set(el, props.composerRef);
        mountedRealSubmitters.set(el, () => submitRef.current?.());
        mountedRealKeyDowns.set(el, (ev) => keyDownRef.current?.(ev));
      }
      return () => {
        if (el) {
          mountedRealComposers.delete(el);
          mountedRealSubmitters.delete(el);
          mountedRealKeyDowns.delete(el);
        }
      };
    }, [props.composerRef]);
    return React.createElement(
      "div",
      { ref: wrapRef, "data-testid": "real-slate-pill" },
      React.createElement(RealMiniSlateComposer, {
        ref: props.composerRef,
        disabled: Boolean(props.textareaDisabled),
        onChange: props.onComposerChange,
        onSend: props.onSubmit,
        onKeyDown: props.onComposerKeyDown,
      }),
    );
  };

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR, attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {}, handleAttachmentFiles: () => {}, handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {}, clearPendingAttachments: () => {}, replacePendingAttachments: () => {}, removePendingAttachmentsByIds: () => {},
  };
  const activeAttachmentSetters = new Set();
  const useStatefulAttachmentsHook = () => {
    const [pendingAttachments, setPendingAttachments] = React.useState(STABLE_EMPTY_ARR);
    const attachmentInputRef = React.useRef(null);
    React.useEffect(() => {
      activeAttachmentSetters.add(setPendingAttachments);
      return () => { activeAttachmentSetters.delete(setPendingAttachments); };
    }, []);
    const clearPendingAttachments = React.useCallback(() => setPendingAttachments(STABLE_EMPTY_ARR), []);
    const replacePendingAttachments = React.useCallback(
      (list) => setPendingAttachments(Array.isArray(list) && list.length > 0 ? list : STABLE_EMPTY_ARR),
      [],
    );
    const removePendingAttachmentsByIds = React.useCallback((ids) => {
      const idSet = new Set(Array.isArray(ids) ? ids : []);
      if (idSet.size === 0) return;
      setPendingAttachments((prev) => {
        const next = prev.filter((a) => !idSet.has(a?.id));
        return next.length > 0 ? next : STABLE_EMPTY_ARR;
      });
    }, []);
    return React.useMemo(
      () => ({
        pendingAttachments,
        attachmentInputRef,
        handleAttachmentSelected: () => {},
        handleAttachmentFiles: () => {},
        handleUpdateAnnotatedAttachment: () => {},
        handleRemoveAttachment: () => {},
        clearPendingAttachments,
        replacePendingAttachments,
        removePendingAttachmentsByIds,
      }),
      [pendingAttachments, clearPendingAttachments, replacePendingAttachments, removePendingAttachmentsByIds],
    );
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false, isViewingBoundConversation: false, boundConversationId: "", boundConversationTitle: "",
    callState: "idle", elapsedSeconds: 0, panelOpen: false, setPanelOpen: () => {}, returnToBoundConversation: () => {},
    toggleMute: () => {}, endCall: () => {}, startCall: () => {}, redial: () => {}, refreshStatus: () => {},
    selectProvider: () => {}, selectModel: () => {}, selectVoice: () => {}, interrupt: () => {}, sendText: () => {},
    unlockAudioPlayback: () => {}, clearError: () => {}, statusLoading: false, statusSnapshot: null, statusError: "",
    remoteStopNotice: "", selectedProvider: "", selectedModel: "", selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => { if (!lsStore.has(k)) return d; try { return JSON.parse(lsStore.get(k)); } catch { return d; } },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("composerDraft.js")) return composerDraftMod.exports;
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("DesktopChatComposerPill.jsx")) return { __esModule: true, default: RealSlateComposerPillWrapper };
    if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: RealMiniSlateComposer };
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("backdropDismiss.js")) return { backdropDismiss: () => ({}) };
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { id: s, deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async () => ({ exists: true, size: 12 }),
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) {
      return {
        formatCocoderOpenErrorMessage: () => "err", isUnknownStatToolError: () => false,
        mergePickModalDevices: (d) => d || [], normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }),
        resolvePickedTargetPath: () => ({ ok: true }), showDocReasonFromError: () => "error",
        suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, ""),
      };
    }
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy(
        {
          readChatLayoutMap: () => ({}), writeChatLayoutMap: () => {}, normalizeCowriterLayoutFromSaved: () => null,
          resolveCowriterLayoutFromServerIds: async (ids, active) => ({ openDocIds: Array.isArray(ids) ? ids : [], activeDocId: active || null }),
          focusOptionsFromServerFocus: () => null,
        },
        { get: (t, p) => (p in t ? t[p] : () => 480) },
      );
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) {
      return { activeComposerFocusRegistry: { register: () => () => {} }, hasBlockingComposerFocusOverlay: () => false, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
    }
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) { const v = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} }; return { useAgentLoopDebug: () => v }; }
    if (id.endsWith("shortcuts/store.js")) {
      const k = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ };
      return { dispatcher: noopFnProxy, useShortcut: () => {}, useShortcutScope: () => {}, useChatTabCloseSurface: () => {}, useKeymap: () => k };
    }
    if (id.endsWith("shortcuts/core.mjs")) return { canonical: (x) => x, createSidebarShortcutController: () => noopFnProxy, eventBinding: () => "", formatBinding: () => "", isMac: () => true, isSidebarSearchFocused: () => false, mountSidebarFindShortcut: () => () => {}, resolveSidebarFindAction: () => null };
    if (id.endsWith("escClaimRegistry.js")) return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    if (id.endsWith("browserOcclusionRegistry.js")) return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    if (id.endsWith("globalVoiceAudio.js")) return { globalVoiceAudio: noopFnProxy };
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    if (id.endsWith("flowtaskCoreInit.js")) return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS, useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallPanel: StubComp, RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp, TAB_DRAG_MIMES: {}, computeTabReorderSlot: () => null, tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider, ChatScrollRootContext: EmptyContext, ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext, CocoderRefContext: EmptyContext, CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext, RegenerateConfirmModal: StubComp, UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp, DirectSubagentComposerBar: StubComp, resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null, readCoplannerFocusWatermark: () => 0, writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null, applyToolPackageNavResultToOpened: (x) => x, buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {}, isDirectSubagentQueueItem: () => false, detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off", DIRECT_SUBAGENT_SOURCE: "direct", WIDGET_ECHO_EVENT: "e", WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100, WIDGET_ECHO_QUEUE_SOFT_MAX: 5, formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("realtimeCallStore.jsx")) return { useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallProvider: PassThroughProvider };
    if (id.endsWith("useTopStatusWidgets.js")) return { useTopStatusWidgets: () => STABLE_TOP_WIDGETS };
    if (id.endsWith("useDirectSubagentMode.js")) return { useDirectSubagentMode: () => STABLE_SUBAGENT_HOOK };
    if (id.endsWith("conversationModelLabel.js")) return { getEffectiveConversationModel: () => "", resolveEffectiveModelId: () => "" };
    if (id.endsWith("encryption.js")) return { hasKUser: () => true, ensureKUser: async () => true };
    if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
    if (id.includes("composerInterjectionShortcut") || id.includes("midGenerationSend") || id.endsWith("sendKeyPolicy.js") || id.endsWith("sendKeyPolicy.mjs")) {
      return {
        DEFAULT_MID_GEN_SEND_MODE: "interject",
        resolveMidGenerationEnterAction: (ev) => {
          if (!ev || ev.key !== "Enter") return null;
          return ev.metaKey || ev.ctrlKey ? { action: "queue" } : { action: "interject" };
        },
        resolveMidGenerationPrimaryAction: () => "interject",
        readMidGenerationSendMode: () => "interject",
      };
    }
    if (id.endsWith("workspaceIcons.jsx") || id.includes("ProjectWorkspace")) {
      return new Proxy(
        { __esModule: true, default: StubComp, ProjectWorkspace: ({ children }) => React.createElement("div", { className: "project-ws-stub" }, children) },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    if (id.includes("chatImageAttachments")) {
      return {
        useChatImageAttachments: useStatefulAttachmentsHook,
        getReadyAttachmentsForSend: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        getQueueableImageAttachments: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        buildChatOutboundMessage: (text, atts) => (Array.isArray(atts) && atts.length > 0 ? [{ type: "text", text }, ...atts] : text),
      };
    }
    if (id.endsWith("inputPresentation.mjs")) return { startInputPresentation: (opts) => { opts?.clearComposer?.(); return {}; }, projectInputPresentation: (m) => ({ messages: Array.isArray(m) ? m : [], queue: [], retries: [], pending: [] }), reconcilePendingPresentation: () => ({}) };
    if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.endsWith("draftContinuationState.js")) return new Proxy({ IDLE_DRAFT_CONTINUATION: { status: "idle" }, shouldSuppressDraftPersistForContinuation: () => false, reconcileDraftContinuationOnUserEdit: (s) => ({ nextState: s, abortInFlight: false }), resolveEffectiveRecommendationDisplay: () => ({ items: [] }) }, { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) });
    if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []), mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) return new Proxy({ splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }), reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }), pruneExitedTermKeys: () => STABLE_EMPTY_ARR, pruneTermGoneInfo: () => STABLE_EMPTY_OBJ }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((sub) => require(sub), mod, mod.exports);
      return mod.exports;
    }
    return genericExportProxy;
  };

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(sharedResolve, panelMod, panelMod.exports);
  const ChatConversationPanel = panelMod.exports.default;
  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;
  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  const sharedChromeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/CobrowserChromeShared.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
      if (id.endsWith("CobrowserTabIcon.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith(".css")) return {};
      return require(id);
    },
    sharedChromeMod,
    sharedChromeMod.exports,
  );
  const ptrDragModB1 = await import("../src/lib/cobrowserPointerTabDrag.mjs");
  const zoomModB1 = await import("../src/lib/cobrowserZoom.mjs");
  const auxIpcErrorModB1 = await import("../src/lib/auxIpcError.mjs");
  const tabDragSessionModB1 = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/tabDragSession.js"))(
    (id) => require(id),
    tabDragSessionModB1,
    tabDragSessionModB1.exports,
  );
  const auxRootMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/AuxWorkspaceWindowRoot.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
      if (id.endsWith("CobrowserChromeShared.jsx")) return sharedChromeMod.exports;
      if (id.endsWith("CobrowserAddressBarControls.jsx")) {
        return {
          __esModule: true,
          CobrowserBookmarkStarButton: StubComp,
          CobrowserAddressTrailingControls: StubComp,
        };
      }
      if (id.endsWith("CobrowserDialog.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("ExternalReferenceCard.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("ExternalWaitCard.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
      if (id.endsWith("cobrowserPointerTabDrag.mjs")) return ptrDragModB1;
      if (id.endsWith("cobrowserZoom.mjs")) return zoomModB1;
      if (id.endsWith("auxIpcError.mjs")) return auxIpcErrorModB1;
      if (id.endsWith("tabDragSession.js")) return tabDragSessionModB1.exports;
      if (id.endsWith(".css")) return {};
      return require(id);
    },
    auxRootMod,
    auxRootMod.exports,
  );
  const AuxWorkspaceWindowRoot = auxRootMod.exports.default;

  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1", user_id: "u1" };
  const makeDraftObj = (text) => createComposerDraft({ document: [{ type: "paragraph", children: [{ text }] }], refs: [], attachments: [] });
  const extractDraftText = (d) =>
    Array.isArray(d?.document) ? d.document.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n") : "";
  const flush = async (ms = 50) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  let ctrl = null;
  function B1Shell() {
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [conversationId, setConversationId] = React.useState("conv-b1");
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-b1", title: "Conv B1", cowriter_layout: baseLayout },
      { id: "conv-m2", title: "Conv M2", cowriter_layout: baseLayout },
      { id: "conv-m2-normal", title: "Conv M2 Normal", cowriter_layout: baseLayout },
      { id: "conv-legacy", title: "Conv Legacy", cowriter_layout: baseLayout },
    ]);
    const clearBlockersRef = React.useRef(null);
    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setConversationId(id);
      setConversationList((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }]));
    }, []);
    const openRef = React.useRef(openOrSelectConversation);
    openRef.current = openOrSelectConversation;
    const revealConversation = React.useCallback((cid) => {
      clearBlockersRef.current?.();
      setSelectedProject(null);
      openRef.current?.(cid);
      return true;
    }, []);
    ctrl = {
      getState: () => ({ selectedProject, projectChatOpen, conversationId }),
      setSelectedProject,
      setProjectChatOpen,
      setConversationId,
      revealConversation,
    };
    return React.createElement(ChatTab, {
      hidden: false,
      session,
      coreApi: dom.window.flopsCore,
      conversationList,
      conversationId,
      selectConversation: setConversationId,
      openOrSelectConversation,
      selectedProject,
      setSelectedProject,
      projectChatOpen,
      setProjectChatOpen,
      clearShowDocBlockersRef: clearBlockersRef,
      localDeviceId: "dev1",
      historyList: STABLE_EMPTY_ARR,
      archivedIds: STABLE_EMPTY_SET,
      unconfirmedArchiveIds: STABLE_EMPTY_SET,
      panelStreamingById: STABLE_EMPTY_OBJ,
      panelUnreadById: STABLE_EMPTY_OBJ,
      panelAwaitingUserById: STABLE_EMPTY_OBJ,
      manualUnreadHoldById: STABLE_EMPTY_OBJ,
      panelRunningTasksById: STABLE_EMPTY_OBJ,
      effectiveModelOptions: STABLE_EMPTY_ARR,
      agentPickerOptions: STABLE_EMPTY_ARR,
    });
  }

  const root = createRoot(dom.window.document.getElementById("root"));
  const auxRoot = createRoot(dom.window.document.getElementById("aux-root"));
  const revealInAct = (cid) => { let ok = false; act(() => { ok = ctrl.revealConversation(cid); }); return ok; };
  const getComposerRefIn = (selector) => {
    const el = dom.window.document.querySelector(`${selector} [data-testid="real-slate-pill"]`);
    return el ? mountedRealComposers.get(el) : null;
  };

  try {
    await act(async () => { root.render(React.createElement(B1Shell)); });
    await flush(80);

    // ── B1 + M1: Dual-dirty conflict protected across 600ms debounce, isActive blur/switch, AND unmount! ──
    const tabB1Ref = getComposerRefIn(".chat-panel-layer.is-active");
    assert.ok(tabB1Ref?.current);
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-b1`,
      JSON.stringify({ convs: [{ id: "conv-b1", title: "Conv B1" }], activeId: "conv-b1" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-b1", name: "Proj B1" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockB1Ref = getComposerRefIn(".project-chat-dock");
    assert.ok(dockB1Ref?.current);

    detailedWriteCalls.length = 0;
    await act(async () => {
      tabB1Ref.current.setPlainText("Tab B1 unique unsaved draft");
    });
    await flush(10);
    await act(async () => {
      dockB1Ref.current.setPlainText("Dock B1 different unsaved draft");
    });

    // Wait > 650ms so BOTH real 600ms debounce timers fire WITHOUT ever calling showDocument!
    await flush(720);
    assert.equal(detailedWriteCalls.filter((c) => c.cid === "conv-b1").length, 0, "B1: 600ms debounce timers MUST NOT overwrite primary disk key during dual-dirty conflict");
    assert.equal(realSettings.readComposerDraft("conv-b1"), null, "B1: primary disk key stays untouched");
    assert.equal(tabB1Ref.current.getText(), "Tab B1 unique unsaved draft", "B1: ChatTab memory draft 100% intact after >650ms");
    assert.equal(dockB1Ref.current.getText(), "Dock B1 different unsaved draft", "B1: ProjectChatDock memory draft 100% intact after >650ms");

    // M1: BOTH panels must visibly show the non-blocking draft conflict banner!
    const dockWarn = dom.window.document.querySelector('.project-chat-dock [data-testid="composer-draft-warning"]');
    assert.ok(dockWarn, "M1: ProjectChatDock renders visible conflict warning banner");
    assert.equal(dockWarn.getAttribute("data-reason"), "draft-conflict");
    assert.ok(dockWarn.textContent.includes("未保存草稿"), `M1: clear Chinese conflict notice (${dockWarn.textContent})`);
    const tabWarn = dom.window.document.querySelector('.chat-panels-stack [data-testid="composer-draft-warning"]');
    assert.ok(tabWarn, "M1: ChatTab ALSO renders visible conflict warning banner");

    // B1 blur / unmount guard: closing/unmounting ProjectChatDock while conflicting MUST NOT overwrite primary disk or wipe ChatTab!
    await act(async () => { ctrl.setProjectChatOpen(false); });
    await flush(80);
    assert.equal(detailedWriteCalls.filter((c) => c.cid === "conv-b1").length, 0, "B1: unmounting ProjectChatDock during conflict MUST NOT overwrite primary disk key");
    assert.equal(tabB1Ref.current.getText(), "Tab B1 unique unsaved draft", "B1: ChatTab dirty draft survives dock unmount intact");

    // Explicit 2-step user resolution (P2-2): first click arms confirmation without destroying backup; second click executes!
    await act(async () => { ctrl.setSelectedProject(null); });
    await flush(60);
    const keepBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-action"]');
    assert.ok(keepBtn, "M1: explicit discard/keep recovery button is rendered");
    await act(async () => { keepBtn.click(); });
    await flush(30);
    assert.equal(keepBtn.getAttribute("data-confirm-step"), "armed", "P2-2: single click arms 2-step confirmation instead of immediate irreversible wipe");
    assert.equal(realSettings.readComposerDraft("conv-b1"), null, "P2-2: first click did not overwrite disk yet");
    await act(async () => { keepBtn.click(); });
    await flush(80);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-b1")), "Tab B1 unique unsaved draft", "M1+P2-2: second confirmed click persists chosen version");
    assert.equal(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'), null, "M1: warning clears after save succeeds");

    // ── M1 (Main regular 600ms debounce real OS EISDIR io-error + "重试保存" recovery) ──
    useIoErrorDisk = true;
    await act(async () => { tabB1Ref.current.setPlainText("edited while disk is read-only"); });
    await flush(700); // let regular 600ms debounce fire into REAL OS EISDIR error!
    const ioWarn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]');
    assert.ok(ioWarn, "M1: regular 600ms debounce real OS io-error shows visible warning banner");
    assert.equal(ioWarn.getAttribute("data-reason"), "draft-io-error");
    assert.ok(ioWarn.textContent.includes("写入磁盘失败"), `Got: ${ioWarn.textContent}`);
    useIoErrorDisk = false;
    const retryBtn = ioWarn.querySelector('[data-testid="composer-draft-warning-action"]');
    assert.ok(retryBtn && retryBtn.textContent.includes("重试保存"));
    await act(async () => { retryBtn.click(); });
    await flush(80);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-b1")), "edited while disk is read-only");
    assert.equal(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'), null);

    // ── M1 (Aux window AuxWorkspaceWindowRoot: decideShowDocument returning draft-conflict & draft-io-error MUST show #nav-notice!) ──
    let auxStateListener = null;
    let auxDecideResult = { ok: true, settled: true, success: false, reason: "draft-conflict" };
    let auxPrepGranted = false;
    let auxDecideCalls = 0;
    const makeAuxShowDocState = (requestId, filePath) => ({
      auxWindowId: "aux-m1",
      displayMode: "active",
      activeConversationId: "conv-b1",
      activeItemKey: "cobrowser:tab-1",
      conversations: [{ id: "conv-b1", title: "Conv B1", itemCount: 1 }],
      items: [{
        itemKey: "cobrowser:tab-1",
        itemId: "tab-1",
        kind: "cobrowser",
        ownerConversationId: "conv-b1",
        title: "Local Page",
        url: "http://127.0.0.1:9/page",
        meta: {
          pendingShowDocument: {
            requestId,
            path: filePath,
            origin: "http://127.0.0.1:9",
            conversationTitle: "Conv B1",
          },
        },
      }],
    });
    dom.window.flopsAuxWindow = {
      platform: "darwin",
      ready: async () => ({ ok: true, state: makeAuxShowDocState("req-m1-1", "/work/app.js") }),
      onState: (fn) => { auxStateListener = fn; return () => {}; },
      onDragState: () => () => {},
      setViewportBounds: async () => {},
      prepareShowDocument: async ({ requestId }) => ({
        ok: true,
        granted: auxPrepGranted,
        req: { origin: "http://127.0.0.1:9", path: requestId === "req-m1-2" ? "/work/app2.js" : "/work/app.js" },
        hostAvailable: true,
        hostActive: false,
        canReveal: true,
        resolved: { ok: true, exists: true, kind: "file", realPath: "/work/app.js", matchedRoot: { path: "/work" } },
      }),
      decideShowDocument: async () => {
        auxDecideCalls += 1;
        return auxDecideResult;
      },
    };
    await act(async () => { auxRoot.render(React.createElement(AuxWorkspaceWindowRoot)); });
    await flush(80);
    const auxOpenBtn1 = Array.from(dom.window.document.querySelectorAll("#aux-root .cobrowser-jsdialog-btn--primary"))
      .find((b) => b.textContent.trim() === "打开");
    assert.ok(auxOpenBtn1, "M1: AuxWorkspaceWindowRoot rendered showDocument approval card '打开' button");
    await act(async () => { auxOpenBtn1.click(); });
    await flush(60);
    assert.equal(auxDecideCalls, 1, "M1: clicking 打开 invoked decideShowDocument");
    const auxNotice1 = dom.window.document.querySelector("#aux-root #nav-notice");
    assert.ok(auxNotice1, "M1: AuxWorkspaceWindowRoot MUST show #nav-notice when decideShowDocument returns draft-conflict");
    assert.ok(auxNotice1.textContent.includes("不同的未保存草稿"), `Got aux notice: ${auxNotice1.textContent}`);

    // Now simulate permanent-grant auto-delivery (`prep.granted = true`) failing with draft-io-error!
    auxPrepGranted = true;
    auxDecideResult = { ok: true, settled: true, success: false, reason: "draft-io-error" };
    await act(async () => {
      auxStateListener?.(makeAuxShowDocState("req-m1-2", "/work/app2.js"));
    });
    await flush(80);
    assert.equal(auxDecideCalls, 2, "M1: permanent-grant auto-delivery invoked decideShowDocument");
    const auxNotice2 = dom.window.document.querySelector("#aux-root #nav-notice");
    assert.ok(auxNotice2 && auxNotice2.textContent.includes("草稿写入磁盘失败"), `M1: aux displays draft-io-error notice (got ${auxNotice2?.textContent})`);
    await act(async () => { auxRoot.unmount(); });

    // ── M2 Part 1 (Future-clock retry race): concurrent sibling edit DURING winner.flush() MUST NOT be cleared by markSyncedAt! ──
    const futureM2 = Date.now() + 300_000_000;
    realSettings.writeComposerDraft("conv-m2", makeDraftObj("seed future m2"), futureM2);
    resetComposerDraftCoordinatorForTests();
    exposeGetMeta = false; // Force winner.flush() to hit stale-timestamp and perform async future-clock retry!
    await act(async () => {
      ctrl.setSelectedProject(null);
      ctrl.setConversationId("conv-m2");
    });
    await flush(80);
    const tabM2Ref = getComposerRefIn(".chat-panel-layer.is-active");
    assert.ok(tabM2Ref?.current);
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-m2`,
      JSON.stringify({ convs: [{ id: "conv-m2", title: "Conv M2" }], activeId: "conv-m2" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-m2", name: "Proj M2" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockM2Ref = getComposerRefIn(".project-chat-dock");
    assert.ok(dockM2Ref?.current);

    // Both dirty with identical text; dock has higher stamp -> winner=dock, sibling=tab!
    await act(async () => {
      tabM2Ref.current.setPlainText("identical text before race");
      dockM2Ref.current.setPlainText("identical text before race");
    });
    let injectedSiblingEdit = false;
    beforeWriteHook = async ({ cid }) => {
      if (cid === "conv-m2" && !injectedSiblingEdit) {
        injectedSiblingEdit = true;
        // Mid-IPC concurrent edit on sibling (ChatTab) BEFORE winner finishes its future-clock retry!
        await act(async () => {
          tabM2Ref.current.setPlainText("CONCURRENT SIBLING EDIT DURING WINNER FUTURE RETRY");
        });
      }
    };
    const m2FutureReveal = await handleAuxDeliverShowDocument({
      payload: { conversationId: "conv-m2", req: { path: "/work/m2.js" }, autoGranted: false },
      revealConversation: revealInAct,
    });
    beforeWriteHook = null;
    exposeGetMeta = true;
    assert.equal(injectedSiblingEdit, true, "M2: concurrent sibling edit fired during winner async write");
    assert.equal(m2FutureReveal.success, false, `M2: reveal MUST NOT succeed while sibling received concurrent edit during future-clock retry (got ${JSON.stringify(m2FutureReveal)})`);
    assert.ok(ctrl.getState().selectedProject, "M2: ProjectChatDock stayed mounted");
    assert.equal(
      tabM2Ref.current.getText(),
      "CONCURRENT SIBLING EDIT DURING WINNER FUTURE RETRY",
      "M2: sibling concurrent edit MUST NOT be cleared or lost by markSyncedAt!",
    );

    // ── M2 Part 2 (Normal-clock race): concurrent sibling edit during winner async write is NOT cleared & persists on pass 2! ──
    // Flush React render and resolve conv-m2 via its explicit "保留此版本并保存" warning button!
    await flush(40);
    const m2KeepBtn = dom.window.document.querySelector('.chat-panels-stack [data-testid="composer-draft-warning-action"]');
    assert.ok(m2KeepBtn, "M1+M2: ChatTab shows explicit recovery button after future-clock sibling conflict");
    await act(async () => { m2KeepBtn.click(); });
    await flush(30);
    if (m2KeepBtn.getAttribute("data-confirm-step") === "armed") {
      await act(async () => { m2KeepBtn.click(); });
    }
    await flush(80);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-m2")), "CONCURRENT SIBLING EDIT DURING WINNER FUTURE RETRY");
    await act(async () => {
      ctrl.setSelectedProject(null);
      ctrl.setConversationId("conv-m2-normal");
    });
    await flush(80);
    const tabM2NormRef = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-m2-norm`,
      JSON.stringify({ convs: [{ id: "conv-m2-normal", title: "Conv M2 Normal" }], activeId: "conv-m2-normal" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-m2-norm", name: "Proj M2 Norm" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockM2NormRef = getComposerRefIn(".project-chat-dock");
    await act(async () => {
      tabM2NormRef.current.setPlainText("same normal text");
      dockM2NormRef.current.setPlainText("same normal text");
    });
    let injectedNormalEdit = false;
    beforeWriteHook = async ({ cid }) => {
      if (cid === "conv-m2-normal" && !injectedNormalEdit) {
        injectedNormalEdit = true;
        await act(async () => {
          tabM2NormRef.current.setPlainText("normal-clock concurrent sibling edit");
        });
      }
    };
    const m2NormFlush = await flushAllPendingComposerDrafts();
    beforeWriteHook = null;
    assert.equal(injectedNormalEdit, true);
    assert.equal(m2NormFlush.ok, true, `M2 normal clock: pass 2 flushes sibling concurrent edit cleanly (got ${JSON.stringify(m2NormFlush)})`);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-m2-normal")), "normal-clock concurrent sibling edit");

    // ── Legacy Mixed-Version Compat (New preload + Old main process: No handler registered + boolean false/true return) ──
    realSettings.writeComposerDraft("conv-legacy", makeDraftObj("seed from old main"), Date.now());
    exposeGetMeta = false; // Simulate old main throwing "No handler registered for 'core:composerDraft:getMeta'"
    await act(async () => {
      ctrl.setSelectedProject(null);
      ctrl.setConversationId("conv-legacy");
    });
    await flush(80);
    const legacyRef = getComposerRefIn(".chat-panel-layer.is-active");
    assert.equal(legacyRef?.current?.getText(), "seed from old main", "Old main fallback: restored via getComposerDraft when getMeta throws No handler registered");
    legacyMainBoolReturnMode = "false"; // Simulate old main ignoring detailed:true and returning boolean false
    await act(async () => { legacyRef.current.setPlainText("edited on old main"); });
    const oldMainFail = await flushAllPendingComposerDrafts();
    await flush(30);
    assert.equal(oldMainFail.ok, false);
    assert.equal(oldMainFail.reason, "draft-flush-failed");
    const oldMainWarn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]');
    assert.ok(oldMainWarn, "Old main fallback: boolean false shows visible draft warning banner");
    legacyMainBoolReturnMode = "true";
    const oldMainRetryBtn = oldMainWarn.querySelector('[data-testid="composer-draft-warning-action"]');
    await act(async () => { oldMainRetryBtn.click(); });
    await flush(80);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-legacy")), "edited on old main", "Old main fallback: boolean true recovers cleanly");
    assert.equal(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'), null);

    await act(async () => { root.unmount(); });
  } finally {
    beforeWriteHook = null;
    try { await act(async () => { auxRoot.unmount(); }); } catch {}
    try { await act(async () => { root.unmount(); }); } catch {}
    Date.now = prevGlobals.DateNow;
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.Text = prevGlobals.Text;
    globalThis.Range = prevGlobals.Range;
    globalThis.Selection = prevGlobals.Selection;
    globalThis.Event = prevGlobals.Event;
    globalThis.KeyboardEvent = prevGlobals.KeyboardEvent;
    globalThis.CompositionEvent = prevGlobals.CompositionEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL R1/R2/R3 + M1/M2: unmount/reload dual-draft recovery (swap & merge), serialized re-entry, mid-flight sibling dirty vs future retry, sibling IME block, real old-main stale-timestamp retry, and collapsed auto-retry", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");
  const Module = require("node:module");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Range: globalThis.Range,
    Selection: globalThis.Selection,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CompositionEvent: globalThis.CompositionEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
    DateNow: Date.now,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.Text = dom.window.Text;
  globalThis.Range = dom.window.Range;
  globalThis.Selection = dom.window.Selection;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.CompositionEvent = dom.window.CompositionEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem("flowuser_kUser", "mock-k-user");
  dom.window.document.hasFocus = () => false;

  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const loadRealSettings = (userDataDir) => {
    const settingsFile = path.join(repoRoot, "main/settings.js");
    const settingsSrc = fs.readFileSync(settingsFile, "utf8");
    const settingsMod = new Module(settingsFile);
    settingsMod.filename = settingsFile;
    settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "electron") return { app: { getPath: () => userDataDir } };
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      settingsMod._compile(settingsSrc, settingsFile);
    } finally {
      Module._load = origLoad;
    }
    return settingsMod.exports;
  };

  const normalDir = `/tmp/flops-probe-r1r2r3-ok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ioErrDir = `/tmp/flops-probe-r1r2r3-ioerr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(normalDir, { recursive: true });
  fs.mkdirSync(ioErrDir, { recursive: true });
  const realSettings = loadRealSettings(normalDir);
  const ioErrSettings = loadRealSettings(ioErrDir);
  fs.mkdirSync(`${ioErrSettings.getComposerDraftsPath()}.tmp`, { recursive: true });

  let useIoErrorDisk = false;
  let exposeGetMeta = true;
  let oldMainBooleanOnly = false;
  let beforeWriteHook = null;
  const writeLog = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  dom.window.flopsCore = {
    patchCowriterLayout: async () => ({ ok: true }),
    getComposerDraft: async (cid) => realSettings.readComposerDraft(cid),
    getComposerDraftMeta: async (cid) => {
      if (!exposeGetMeta) {
        throw new Error("Error invoking remote method 'core:composerDraft:getMeta': Error: No handler registered for 'core:composerDraft:getMeta'");
      }
      return realSettings.readComposerDraftMeta(cid);
    },
    setComposerDraft: async (cid, draft, updatedAt) => {
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      const ok = target.writeComposerDraft(cid, draft, updatedAt);
      writeLog.push({ api: "bool", cid, updatedAt, res: ok });
      return ok;
    },
    setComposerDraftDetailed: async (cid, draft, updatedAt) => {
      if (typeof beforeWriteHook === "function") {
        await beforeWriteHook({ cid, draft, updatedAt });
      }
      await new Promise((r) => setTimeout(r, 15));
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      if (oldMainBooleanOnly) {
        // Exact real old-main behavior: ignores `detailed: true` and returns real writeComposerDraft boolean!
        const ok = target.writeComposerDraft(cid, draft, updatedAt);
        writeLog.push({ api: "old-main-bool", cid, updatedAt, res: ok });
        return ok;
      }
      const res = target.writeComposerDraftDetailed(cid, draft, updatedAt);
      writeLog.push({ api: "detailed", cid, updatedAt, res });
      return res;
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
        ...(id === "conv-b4-enc-locked" ? { encrypted: true, locked_reason: "missing_agent_key" } : {}),
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: { command: async () => ({ ok: true }) },
    auxWorkspace: { onGlobalState: () => () => {} },
  };

  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  const composerDraftMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerDraft.js"))((id) => require(id), composerDraftMod, composerDraftMod.exports);
  const { createComposerDraft } = composerDraftMod.exports;

  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))((id) => require(id), showDocBridgeMod, showDocBridgeMod.exports);
  const {
    flushAllPendingComposerDrafts,
    getConflictBackupDiskKey,
    resetComposerDraftCoordinatorForTests,
  } = showDocBridgeMod.exports;
  resetComposerDraftCoordinatorForTests();

  const refHistoryMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefHistory.js"))((id) => require(id), refHistoryMod, refHistoryMod.exports);
  const refLifecycleMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefLifecycle.js"))(
    (id) => {
      if (id.endsWith("composerRefHistory.js")) return refHistoryMod.exports;
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { refPillJumpFields: () => ({}) };
      if (id.endsWith("conversationReferences.js")) return { conversationRefId: () => "", conversationRefMessageRole: () => "", isConversationRef: () => false };
      return require(id);
    },
    refLifecycleMod,
    refLifecycleMod.exports,
  );
  const multilineMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerMultilineLayout.mjs"))((id) => require(id), multilineMod, multilineMod.exports);

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, { get(_t, p) { return p === "then" ? undefined : noopFnProxy; } });

  const slateComposerMod = { exports: {} };
  new Function("require", "module", "exports", "React", compileFile("src/components/MiniSlateComposer.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "slate" || id === "slate-react" || id === "slate-history") return require(id);
      if (id.endsWith("composerRefLifecycle.js")) return refLifecycleMod.exports;
      if (id.endsWith("ComposerRefPill.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { buildSlateDocumentFromUserMessageContent: () => [], refPillJumpFields: () => ({}) };
      if (id.endsWith("slashSkills.js")) return { normalizeSkillPillTarget: () => null };
      if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
      if (id.endsWith("composerDropCaret.js")) return { resolveComposerDropPoint: () => null, measureComposerDropCaret: () => null };
      if (id.endsWith("composerPerfDebug.js")) return { setImeComposing: () => {}, noteComposerOnChange: () => {} };
      if (id.endsWith("composerMultilineLayout.mjs")) return multilineMod.exports;
      return require(id);
    },
    slateComposerMod,
    slateComposerMod.exports,
    React,
  );
  const RealMiniSlateComposer = slateComposerMod.exports.default;

  const mountedRealComposers = new Map();
  const mountedRealSubmitters = new Map();
  const mountedRealKeyDowns = new Map();
  const RealSlateComposerPillWrapper = (props) => {
    const wrapRef = React.useRef(null);
    const submitRef = React.useRef(props.onSubmit);
    submitRef.current = props.onSubmit;
    const keyDownRef = React.useRef(props.onComposerKeyDown);
    keyDownRef.current = props.onComposerKeyDown;
    React.useEffect(() => {
      const el = wrapRef.current;
      if (el) {
        mountedRealComposers.set(el, props.composerRef);
        mountedRealSubmitters.set(el, () => submitRef.current?.());
        mountedRealKeyDowns.set(el, (ev) => keyDownRef.current?.(ev));
      }
      return () => {
        if (el) {
          mountedRealComposers.delete(el);
          mountedRealSubmitters.delete(el);
          mountedRealKeyDowns.delete(el);
        }
      };
    }, [props.composerRef]);
    return React.createElement(
      "div",
      { ref: wrapRef, "data-testid": "real-slate-pill" },
      React.createElement(RealMiniSlateComposer, {
        ref: props.composerRef,
        disabled: Boolean(props.textareaDisabled),
        onChange: props.onComposerChange,
        onSend: props.onSubmit,
        onKeyDown: props.onComposerKeyDown,
      }),
    );
  };

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR, attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {}, handleAttachmentFiles: () => {}, handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {}, clearPendingAttachments: () => {}, replacePendingAttachments: () => {}, removePendingAttachmentsByIds: () => {},
  };
  const activeAttachmentSetters = new Set();
  const useStatefulAttachmentsHook = () => {
    const [pendingAttachments, setPendingAttachments] = React.useState(STABLE_EMPTY_ARR);
    const attachmentInputRef = React.useRef(null);
    React.useEffect(() => {
      activeAttachmentSetters.add(setPendingAttachments);
      return () => { activeAttachmentSetters.delete(setPendingAttachments); };
    }, []);
    const clearPendingAttachments = React.useCallback(() => setPendingAttachments(STABLE_EMPTY_ARR), []);
    const replacePendingAttachments = React.useCallback(
      (list) => setPendingAttachments(Array.isArray(list) && list.length > 0 ? list : STABLE_EMPTY_ARR),
      [],
    );
    const removePendingAttachmentsByIds = React.useCallback((ids) => {
      const idSet = new Set(Array.isArray(ids) ? ids : []);
      if (idSet.size === 0) return;
      setPendingAttachments((prev) => {
        const next = prev.filter((a) => !idSet.has(a?.id));
        return next.length > 0 ? next : STABLE_EMPTY_ARR;
      });
    }, []);
    return React.useMemo(
      () => ({
        pendingAttachments,
        attachmentInputRef,
        handleAttachmentSelected: () => {},
        handleAttachmentFiles: () => {},
        handleUpdateAnnotatedAttachment: () => {},
        handleRemoveAttachment: () => {},
        clearPendingAttachments,
        replacePendingAttachments,
        removePendingAttachmentsByIds,
      }),
      [pendingAttachments, clearPendingAttachments, replacePendingAttachments, removePendingAttachmentsByIds],
    );
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false, isViewingBoundConversation: false, boundConversationId: "", boundConversationTitle: "",
    callState: "idle", elapsedSeconds: 0, panelOpen: false, setPanelOpen: () => {}, returnToBoundConversation: () => {},
    toggleMute: () => {}, endCall: () => {}, startCall: () => {}, redial: () => {}, refreshStatus: () => {},
    selectProvider: () => {}, selectModel: () => {}, selectVoice: () => {}, interrupt: () => {}, sendText: () => {},
    unlockAudioPlayback: () => {}, clearError: () => {}, statusLoading: false, statusSnapshot: null, statusError: "",
    remoteStopNotice: "", selectedProvider: "", selectedModel: "", selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => { if (!lsStore.has(k)) return d; try { return JSON.parse(lsStore.get(k)); } catch { return d; } },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("composerDraft.js")) return composerDraftMod.exports;
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("DesktopChatComposerPill.jsx")) return { __esModule: true, default: RealSlateComposerPillWrapper };
    if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: RealMiniSlateComposer };
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("backdropDismiss.js")) return { backdropDismiss: () => ({}) };
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { id: s, deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async () => ({ exists: true, size: 12 }),
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) return { formatCocoderOpenErrorMessage: () => "err", isUnknownStatToolError: () => false, mergePickModalDevices: (d) => d || [], normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }), resolvePickedTargetPath: () => ({ ok: true }), showDocReasonFromError: () => "error", suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, "") };
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy({ readChatLayoutMap: () => ({}), writeChatLayoutMap: () => {}, normalizeCowriterLayoutFromSaved: () => null, resolveCowriterLayoutFromServerIds: async (ids, active) => ({ openDocIds: Array.isArray(ids) ? ids : [], activeDocId: active || null }), focusOptionsFromServerFocus: () => null }, { get: (t, p) => (p in t ? t[p] : () => 480) });
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) return { activeComposerFocusRegistry: { register: () => () => {} }, hasBlockingComposerFocusOverlay: () => false, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) { const v = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} }; return { useAgentLoopDebug: () => v }; }
    if (id.endsWith("shortcuts/store.js")) { const k = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ }; return { dispatcher: noopFnProxy, useShortcut: () => {}, useShortcutScope: () => {}, useChatTabCloseSurface: () => {}, useKeymap: () => k }; }
    if (id.endsWith("shortcuts/core.mjs")) return { canonical: (x) => x, createSidebarShortcutController: () => noopFnProxy, eventBinding: () => "", formatBinding: () => "", isMac: () => true, isSidebarSearchFocused: () => false, mountSidebarFindShortcut: () => () => {}, resolveSidebarFindAction: () => null };
    if (id.endsWith("escClaimRegistry.js")) return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    if (id.endsWith("browserOcclusionRegistry.js")) return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    if (id.endsWith("globalVoiceAudio.js")) return { globalVoiceAudio: noopFnProxy };
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    if (id.endsWith("flowtaskCoreInit.js")) return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS, useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallPanel: StubComp, RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp, TAB_DRAG_MIMES: {}, computeTabReorderSlot: () => null, tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider, ChatScrollRootContext: EmptyContext, ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext, CocoderRefContext: EmptyContext, CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext, RegenerateConfirmModal: StubComp, UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp, DirectSubagentComposerBar: StubComp, resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null, readCoplannerFocusWatermark: () => 0, writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null, applyToolPackageNavResultToOpened: (x) => x, buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {}, isDirectSubagentQueueItem: () => false, detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off", DIRECT_SUBAGENT_SOURCE: "direct", WIDGET_ECHO_EVENT: "e", WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100, WIDGET_ECHO_QUEUE_SOFT_MAX: 5, formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("realtimeCallStore.jsx")) return { useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallProvider: PassThroughProvider };
    if (id.endsWith("useTopStatusWidgets.js")) return { useTopStatusWidgets: () => STABLE_TOP_WIDGETS };
    if (id.endsWith("useDirectSubagentMode.js")) return { useDirectSubagentMode: () => STABLE_SUBAGENT_HOOK };
    if (id.endsWith("conversationModelLabel.js")) return { getEffectiveConversationModel: () => "", resolveEffectiveModelId: () => "" };
    if (id.endsWith("encryption.js")) return { hasKUser: () => true, ensureKUser: async () => true };
    if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
    if (id.includes("composerInterjectionShortcut") || id.includes("midGenerationSend") || id.endsWith("sendKeyPolicy.js") || id.endsWith("sendKeyPolicy.mjs")) {
      return {
        DEFAULT_MID_GEN_SEND_MODE: "interject",
        resolveMidGenerationEnterAction: (ev) => {
          if (!ev || ev.key !== "Enter") return null;
          return ev.metaKey || ev.ctrlKey ? { action: "queue" } : { action: "interject" };
        },
        resolveMidGenerationPrimaryAction: () => "interject",
        readMidGenerationSendMode: () => "interject",
      };
    }
    if (id.endsWith("workspaceIcons.jsx") || id.includes("ProjectWorkspace")) {
      return new Proxy({ __esModule: true, default: StubComp, ProjectWorkspace: ({ children }) => React.createElement("div", { className: "project-ws-stub" }, children) }, { get: (t, p) => (p in t ? t[p] : StubComp) });
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    if (id.includes("chatImageAttachments")) {
      return {
        useChatImageAttachments: useStatefulAttachmentsHook,
        getReadyAttachmentsForSend: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        getQueueableImageAttachments: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        buildChatOutboundMessage: (text, atts) => (Array.isArray(atts) && atts.length > 0 ? [{ type: "text", text }, ...atts] : text),
      };
    }
    if (id.endsWith("inputPresentation.mjs")) return { startInputPresentation: (opts) => { opts?.clearComposer?.(); return {}; }, projectInputPresentation: (m) => ({ messages: Array.isArray(m) ? m : [], queue: [], retries: [], pending: [] }), reconcilePendingPresentation: () => ({}) };
    if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.endsWith("draftContinuationState.js")) return new Proxy({ IDLE_DRAFT_CONTINUATION: { status: "idle" }, shouldSuppressDraftPersistForContinuation: () => false, reconcileDraftContinuationOnUserEdit: (s) => ({ nextState: s, abortInFlight: false }), resolveEffectiveRecommendationDisplay: () => ({ items: [] }) }, { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) });
    if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []), mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) return new Proxy({ splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }), reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }), pruneExitedTermKeys: () => STABLE_EMPTY_ARR, pruneTermGoneInfo: () => STABLE_EMPTY_OBJ }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((sub) => require(sub), mod, mod.exports);
      return mod.exports;
    }
    return genericExportProxy;
  };

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(sharedResolve, panelMod, panelMod.exports);
  const ChatConversationPanel = panelMod.exports.default;
  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;
  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1", user_id: "u1" };
  const makeDraftObj = (text) => createComposerDraft({ document: [{ type: "paragraph", children: [{ text }] }], refs: [], attachments: [] });
  const extractDraftText = (d) =>
    Array.isArray(d?.document) ? d.document.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n") : "";
  const flush = async (ms = 50) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  let ctrl = null;
  function R1Shell({ initialConvId = "conv-r1" }) {
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [conversationId, setConversationId] = React.useState(initialConvId);
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-r1", title: "Conv R1", cowriter_layout: baseLayout },
      { id: "conv-r1-reload", title: "Conv R1 Reload", cowriter_layout: baseLayout },
      { id: "conv-r2-reentry", title: "Conv R2 Reentry", cowriter_layout: baseLayout },
      { id: "conv-r2-future", title: "Conv R2 Future", cowriter_layout: baseLayout },
      { id: "conv-r2-ime", title: "Conv R2 IME", cowriter_layout: baseLayout },
      { id: "conv-r3", title: "Conv R3", cowriter_layout: baseLayout },
      { id: "conv-m1-old", title: "Conv M1 Old", cowriter_layout: baseLayout },
      { id: "conv-m2-retry", title: "Conv M2 Retry", cowriter_layout: baseLayout },
    ]);
    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setConversationId(id);
      setConversationList((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }]));
    }, []);
    ctrl = {
      getState: () => ({ selectedProject, projectChatOpen, conversationId }),
      setSelectedProject,
      setProjectChatOpen,
      setConversationId,
    };
    return React.createElement(ChatTab, {
      hidden: false,
      session,
      coreApi: dom.window.flopsCore,
      conversationList,
      conversationId,
      selectConversation: setConversationId,
      openOrSelectConversation,
      selectedProject,
      setSelectedProject,
      projectChatOpen,
      setProjectChatOpen,
      localDeviceId: "dev1",
      historyList: STABLE_EMPTY_ARR,
      archivedIds: STABLE_EMPTY_SET,
      unconfirmedArchiveIds: STABLE_EMPTY_SET,
      panelStreamingById: STABLE_EMPTY_OBJ,
      panelUnreadById: STABLE_EMPTY_OBJ,
      panelAwaitingUserById: STABLE_EMPTY_OBJ,
      manualUnreadHoldById: STABLE_EMPTY_OBJ,
      panelRunningTasksById: STABLE_EMPTY_OBJ,
      effectiveModelOptions: STABLE_EMPTY_ARR,
      agentPickerOptions: STABLE_EMPTY_ARR,
    });
  }

  let root = createRoot(dom.window.document.getElementById("root"));
  const getComposerRefIn = (selector) => {
    const el = dom.window.document.querySelector(`${selector} [data-testid="real-slate-pill"]`);
    return el ? mountedRealComposers.get(el) : null;
  };

  try {
    await act(async () => { root.render(React.createElement(R1Shell, { initialConvId: "conv-r1" })); });
    await flush(80);

    // ── R1-a: Conflict -> close ProjectChatDock / switch back to main chat -> BOTH drafts recoverable via Preview + Swap! ──
    const tabR1Ref = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-r1`,
      JSON.stringify({ convs: [{ id: "conv-r1", title: "Conv R1" }], activeId: "conv-r1" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-r1", name: "Proj R1" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockR1Ref = getComposerRefIn(".project-chat-dock");
    await act(async () => {
      tabR1Ref.current.setPlainText("Tab R1 alpha draft");
      dockR1Ref.current.setPlainText("Dock R1 beta draft");
    });
    await flush(40);
    // Close dock & return to main chat (unmounts ProjectChatDock while conflicting!)
    await act(async () => {
      ctrl.setProjectChatOpen(false);
      ctrl.setSelectedProject(null);
    });
    await flush(100);
    // Verify Dock's draft was persisted to account-scoped real disk backup envelope AND ChatTab kept its own draft AND shows beta's preview!
    const r1AccountScope = JSON.stringify([session.server_base_url, session.user_id]);
    const r1DiskBackupKey = getConflictBackupDiskKey("conv-r1", r1AccountScope);
    assert.equal(tabR1Ref.current.getText(), "Tab R1 alpha draft", "R1: ChatTab kept alpha draft");
    const r1BackupEnv = realSettings.readComposerDraft(r1DiskBackupKey);
    assert.ok(
      r1BackupEnv?.conflictBackups === true && r1BackupEnv.entries.some((e) => extractDraftText(e.value) === "Dock R1 beta draft"),
      `R1: unmounted Dock draft was persisted to account-scoped real disk conflict backup list (got ${JSON.stringify(r1BackupEnv)})`,
    );
    const r1Preview = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]');
    assert.ok(r1Preview && r1Preview.textContent.includes("Dock R1 beta draft"), `R1+R3: preview shows unmounted Dock draft (got ${r1Preview?.textContent})`);
    // Reversible swap: click "切换到另一份" -> loads beta into editor while stashing alpha to backup!
    const swapBtn1 = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-swap"]');
    assert.ok(swapBtn1);
    await act(async () => { swapBtn1.click(); });
    await flush(80);
    assert.equal(tabR1Ref.current.getText(), "Dock R1 beta draft", "R1: swap recovered exact unmounted Dock draft into editor");
    const r1PreviewAfterSwap = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]');
    assert.ok(r1PreviewAfterSwap && r1PreviewAfterSwap.textContent.includes("Tab R1 alpha draft"), "R1: swap stashed alpha reversibly");
    // Merge both cleanly so conv-r1 is resolved
    const mergeBtn1 = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]');
    await act(async () => { mergeBtn1.click(); });
    await flush(100);
    assert.ok(tabR1Ref.current.getText().includes("Dock R1 beta draft") && tabR1Ref.current.getText().includes("Tab R1 alpha draft"), "R1+R3: merge preserved BOTH drafts");
    assert.equal(realSettings.readComposerDraft(r1DiskBackupKey), null, "R1: backup cleared after explicit merge");

    // ── R1-b: FULL APP RELOAD (unmount entire root, clear in-memory + localStorage -> remount from REAL DISK ONLY!) ──
    await act(async () => { ctrl.setConversationId("conv-r1-reload"); });
    await flush(80);
    const tabReloadRef = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-r1-rel`,
      JSON.stringify({ convs: [{ id: "conv-r1-reload", title: "Conv R1 Reload" }], activeId: "conv-r1-reload" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-r1-rel", name: "Proj Reload" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockReloadRef = getComposerRefIn(".project-chat-dock");
    await act(async () => {
      tabReloadRef.current.setPlainText("Alpha survives full reload");
      dockReloadRef.current.setPlainText("Beta survives full reload");
    });
    // Simulate full app close/reload: unmount ENTIRE root!
    await act(async () => { root.unmount(); });
    await flush(100);
    // Wipe in-memory coordinator AND localStorage to prove BOTH drafts survive purely on REAL DISK (`composer-drafts.json`)!
    resetComposerDraftCoordinatorForTests();
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => { root.render(React.createElement(R1Shell, { initialConvId: "conv-r1-reload" })); });
    await flush(120);
    const reloadedTabRef = getComposerRefIn(".chat-panel-layer.is-active");
    const reloadPreview = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]');
    assert.ok(reloadPreview, "R1-b: after full reload from real disk only, conflict backup banner is restored!");
    const combinedVisible = `${reloadedTabRef.current.getText()} || ${reloadPreview.textContent}`;
    assert.ok(
      combinedVisible.includes("Alpha survives full reload") && combinedVisible.includes("Beta survives full reload"),
      `R1-b: BOTH drafts recovered after full unmount/reload from real disk (got: ${combinedVisible})`,
    );
    // Merge both after reload and verify disk persists both!
    await act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]').click();
    });
    await flush(100);
    const diskReloadMerged = extractDraftText(realSettings.readComposerDraft("conv-r1-reload"));
    assert.ok(diskReloadMerged.includes("Alpha survives full reload") && diskReloadMerged.includes("Beta survives full reload"));

    // ── R2-1: Same-instance re-entrant flush serialization -> ZERO bogus conflict banner! ──
    await act(async () => { ctrl.setConversationId("conv-r2-reentry"); });
    await flush(80);
    const tabReentryRef = getComposerRefIn(".chat-panel-layer.is-active");
    let firstSlowReleased = null;
    let firstSlowCount = 0;
    beforeWriteHook = async ({ cid }) => {
      if (cid === "conv-r2-reentry" && firstSlowCount === 0) {
        firstSlowCount += 1;
        await new Promise((r) => { firstSlowReleased = r; setTimeout(r, 80); });
      }
    };
    await act(async () => { tabReentryRef.current.setPlainText("reentry first draft"); });
    const pFlush1 = flushAllPendingComposerDrafts();
    await flush(20);
    // While flush #1 is still in flight, user clears (triggers immediate flush #2) then types final text!
    await act(async () => { tabReentryRef.current.setPlainText("reentry final draft"); });
    const pFlush2 = flushAllPendingComposerDrafts();
    if (firstSlowReleased) firstSlowReleased();
    const [rF1, rF2] = await Promise.all([pFlush1, pFlush2]);
    beforeWriteHook = null;
    await flush(60);
    assert.equal(rF1.ok, true);
    assert.equal(rF2.ok, true);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-r2-reentry")), "reentry final draft", "R2-1: serialized writes preserve final edit");
    assert.equal(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'), null, "R2-1: ZERO bogus conflict banner after serialized re-entry");

    // ── R2-2: Sibling becomes dirty MID-FLIGHT before future-clock retry -> retry MUST ABORT (no clobbering newer sibling!) ──
    const futureR2 = Date.now() + 400_000_000;
    realSettings.writeComposerDraft("conv-r2-future", makeDraftObj("seed future r2"), futureR2);
    resetComposerDraftCoordinatorForTests();
    exposeGetMeta = false;
    await act(async () => { ctrl.setConversationId("conv-r2-future"); });
    await flush(80);
    const tabR2FutRef = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-r2-fut`,
      JSON.stringify({ convs: [{ id: "conv-r2-future", title: "Conv R2 Future" }], activeId: "conv-r2-future" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-r2-fut", name: "Proj R2 Fut" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockR2FutRef = getComposerRefIn(".project-chat-dock");
    // Only ChatTab edits first (Dock is still clean when ChatTab enters writeOnce!)
    await act(async () => { tabR2FutRef.current.setPlainText("old tab edit before dock typed"); });
    let injectedDockDirtyMidFlight = false;
    beforeWriteHook = async ({ cid }) => {
      if (cid === "conv-r2-future" && !injectedDockDirtyMidFlight) {
        injectedDockDirtyMidFlight = true;
        // Mid-flight during ChatTab's first writeOnce (which will hit stale-timestamp=futureR2): Dock becomes dirty!
        await act(async () => { dockR2FutRef.current.setPlainText("newer dock edit mid-flight"); });
      }
    };
    const r2FutRes = await flushAllPendingComposerDrafts();
    beforeWriteHook = null;
    exposeGetMeta = true;
    await flush(60);
    assert.equal(injectedDockDirtyMidFlight, true);
    assert.equal(r2FutRes.ok, false, "R2-2: future-clock retry MUST abort when sibling became dirty mid-flight");
    assert.equal(r2FutRes.reason, "draft-conflict", `Got ${JSON.stringify(r2FutRes)}`);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-r2-future")), "seed future r2", "R2-2: old tab edit did NOT clobber disk with future+1");
    assert.equal(dockR2FutRef.current.getText(), "newer dock edit mid-flight");
    // Resolve conv-r2-future cleanly via merge so it won't interfere with later tests
    await act(async () => {
      dom.window.document.querySelector('.project-chat-dock [data-testid="composer-draft-action-merge"]').click();
    });
    await flush(80);

    // ── R2-3 + R3-2: Sibling IME composition does NOT pop false conflict banner on composing editor AND blocks forceOverwrite! ──
    await act(async () => {
      ctrl.setSelectedProject(null);
      ctrl.setConversationId("conv-r2-ime");
    });
    await flush(80);
    const tabR2ImeRef = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-r2-ime`,
      JSON.stringify({ convs: [{ id: "conv-r2-ime", title: "Conv R2 IME" }], activeId: "conv-r2-ime" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-r2-ime", name: "Proj R2 IME" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockR2ImeRef = getComposerRefIn(".project-chat-dock");
    // Start real IME composition in ProjectChatDock (while Dock is clean, Tab is dirty!)
    const dockImeEditable = dom.window.document.querySelector('.project-chat-dock [contenteditable="true"]');
    const dockImeTarget = dockImeEditable?.querySelector("[data-slate-string]") || dockImeEditable;
    await act(async () => {
      dockImeTarget.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true, cancelable: true, data: "zh" }));
      tabR2ImeRef.current.setPlainText("tab edit while dock composing");
    });
    await flush(660); // Tab's 600ms debounce fires while Dock is IME-composing!
    assert.equal(
      dom.window.document.querySelector('.project-chat-dock [data-testid="composer-draft-warning"]'),
      null,
      "R2-3: composing ProjectChatDock MUST NOT get a false conflict banner while typing Chinese!",
    );
    // R3-2: End IME on Dock, create real conflict, start IME on Dock again, then try clicking "仅保留当前（丢弃另一份）" on ChatTab -> MUST BLOCK!
    await act(async () => {
      dockImeTarget.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true, cancelable: true, data: "中文" }));
      dockR2ImeRef.current.setPlainText("dock chinese draft");
    });
    await flush(660); // Conflict banner appears on ChatTab
    const keepCurrentBtn = dom.window.document.querySelector('.chat-panels-stack [data-testid="composer-draft-warning-action"]');
    assert.ok(keepCurrentBtn && keepCurrentBtn.textContent.includes("丢弃"), "R3-1: destructive keep button explicitly warns about discarding other drafts");
    // Start IME on Dock right before clicking keepCurrentBtn on ChatTab!
    await act(async () => {
      dockImeTarget.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true, cancelable: true, data: "x" }));
    });
    await act(async () => { keepCurrentBtn.click(); });
    await flush(60);
    // Must be BLOCKED with draft-conflict-ime-blocked warning (preserving conflict actions & preview!)
    const tabImeBlockWarn = dom.window.document.querySelector('.chat-panels-stack [data-testid="composer-draft-warning"]');
    assert.ok(tabImeBlockWarn && tabImeBlockWarn.getAttribute("data-reason") === "draft-conflict-ime-blocked", "R3-2: forceOverwrite blocked while sibling is IME-composing");
    // End IME on Dock -> now 2-step confirmation succeeds cleanly!
    await act(async () => {
      dockImeTarget.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true, cancelable: true, data: "完成" }));
    });
    await flush(40);
    const keepBtnAfterIme = dom.window.document.querySelector('.chat-panels-stack [data-testid="composer-draft-warning-action"]');
    await act(async () => { keepBtnAfterIme.click(); });
    await flush(30);
    assert.equal(keepBtnAfterIme.getAttribute("data-confirm-step"), "armed", "P2-2: first click arms confirmation");
    await act(async () => { keepBtnAfterIme.click(); });
    await flush(80);
    assert.equal(extractDraftText(realSettings.readComposerDraft("conv-r2-ime")), "tab edit while dock composing");

    // ── M1: REAL old-main boolean writeComposerDraft returning false due to stale-timestamp -> "重试保存" advances stamp & self-heals! ──
    await act(async () => {
      ctrl.setSelectedProject(null);
      ctrl.setConversationId("conv-m1-old");
    });
    await flush(80);
    const tabM1OldRef = getComposerRefIn(".chat-panel-layer.is-active");
    // Simulate real old main process (no getMeta, setComposerDraftDetailed returns real writeComposerDraft boolean!)
    oldMainBooleanOnly = true;
    const baseTime = 1700001000000;
    realSettings.writeComposerDraft("conv-m1-old", makeDraftObj("earlier disk draft"), baseTime);
    resetComposerDraftCoordinatorForTests();
    // Freeze Date.now() 500ms behind disk's stamp so first edit allocates stamp < baseTime -> REAL main/settings.js:239 returns false!
    Date.now = () => baseTime - 500;
    await act(async () => { tabM1OldRef.current.setPlainText("new edit hitting old-main stale stamp"); });
    const oldFailRes = await flushAllPendingComposerDrafts();
    await flush(40);
    assert.equal(oldFailRes.ok, false, "M1: real old-main writeComposerDraft returned boolean false for stale stamp");
    assert.equal(oldFailRes.reason, "draft-flush-failed");
    const oldMainWarn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]');
    assert.ok(oldMainWarn, "M1: old-main stale false displays retry banner");
    // Advance clock past baseTime and click "重试保存" -> MUST allocate a fresh monotonic stamp > baseTime and succeed on real disk!
    Date.now = () => baseTime + 5000;
    await act(async () => {
      oldMainWarn.querySelector('[data-testid="composer-draft-warning-action"]').click();
    });
    await flush(80);
    oldMainBooleanOnly = false;
    Date.now = prevGlobals.DateNow;
    assert.equal(
      extractDraftText(realSettings.readComposerDraft("conv-m1-old")),
      "new edit hitting old-main stale stamp",
      "M1: clicking 重试保存 allocated fresh stamp and self-healed on real old-main boolean writeComposerDraft!",
    );
    assert.equal(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'), null);

    // ── M2: Collapse ("收起") keeps persistent indicator AND transient draft-io-error auto-retries & saves on disk recovery! ──
    await act(async () => { ctrl.setConversationId("conv-m2-retry"); });
    await flush(80);
    const tabM2RetryRef = getComposerRefIn(".chat-panel-layer.is-active");
    useIoErrorDisk = true;
    await act(async () => { tabM2RetryRef.current.setPlainText("auto-retry after collapse draft"); });
    await flush(700); // regular 600ms debounce hits real OS EISDIR error!
    const m2IoWarn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]');
    assert.ok(m2IoWarn, "M2: real OS io-error shows warning banner");
    // User clicks "收起" -> collapses to persistent status pill (NEVER silently vanishes!)
    await act(async () => {
      m2IoWarn.querySelector('[data-testid="composer-draft-warning-dismiss"]').click();
    });
    await flush(30);
    const collapsedPill = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-collapsed"]');
    assert.ok(collapsedPill, "M2: collapsing warning leaves persistent compact indicator visible");
    // Disk recovers WITHOUT user typing or clicking anything -> bounded background auto-retry persists & clears pill!
    useIoErrorDisk = false;
    await flush(1500);
    assert.equal(
      extractDraftText(realSettings.readComposerDraft("conv-m2-retry")),
      "auto-retry after collapse draft",
      "M2: bounded background auto-retry persisted draft automatically after disk recovered!",
    );
    assert.equal(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-collapsed"]'),
      null,
      "M2: collapsed indicator cleared automatically once draft safely persisted",
    );

    await act(async () => { root.unmount(); });
  } finally {
    beforeWriteHook = null;
    try { await act(async () => { root.unmount(); }); } catch {}
    Date.now = prevGlobals.DateNow;
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.Text = prevGlobals.Text;
    globalThis.Range = prevGlobals.Range;
    globalThis.Selection = prevGlobals.Selection;
    globalThis.Event = prevGlobals.Event;
    globalThis.KeyboardEvent = prevGlobals.KeyboardEvent;
    globalThis.CompositionEvent = prevGlobals.CompositionEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL ChatConversationPanel: switching to Browser with aux-hidden tabs + early SSE echo / later hydrate / last-doc close NEVER kills collaborative editor area", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const ReactDOM = require("react-dom");
  const { createRoot } = require("react-dom/client");

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const compileFile = (relPath) => {
    const abs = path.resolve(repoRoot, relPath);
    const src = fs.readFileSync(abs, "utf8");
    return babel.transformSync(src, {
      filename: abs,
      presets: [
        ["@babel/preset-react", { runtime: "classic" }],
        ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
      ],
    }).code;
  };

  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://localhost/",
  });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.Event = dom.window.Event;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const auxListeners = new Set();
  const patchLayoutCalls = [];
  let pendingPatchResolvers = [];
  let deferPatchLayout = false;
  let serverLayoutSeq = 1;
  let currentServerLayout = {
    active_mode: "cowriter",
    cowriter: { doc_ids: ["doc1"], active_doc_id: "doc1" },
    cobrowser: { open: true },
  };

  dom.window.flopsCore = {
    runtimeBaseUrl: "",
    getConversation: async () => ({
      conversation: {
        id: "conv-sse",
        title: "Conv SSE",
        messages: [],
        cowriter_layout: currentServerLayout,
        cowriter_layout_seq: serverLayoutSeq,
      },
    }),
    getConversationMeta: async () => ({ id: "conv-sse", encrypted: false }),
    patchCowriterLayout: (body) => {
      patchLayoutCalls.push(body);
      const nextSeq = ++serverLayoutSeq;
      if (body?.layout_mode === "cobrowser" && body?.mode_only) {
        currentServerLayout = { ...currentServerLayout, active_mode: "cobrowser", cobrowser: { open: true } };
      } else if (body?.layout_mode === "cowriter" && Array.isArray(body?.doc_ids) && body.doc_ids.length === 0) {
        currentServerLayout = { ...currentServerLayout, active_mode: "default", cowriter: { doc_ids: [], active_doc_id: null } };
      } else if (body?.layout_mode && body?.mode_only) {
        currentServerLayout = { ...currentServerLayout, active_mode: body.layout_mode };
      }
      const res = { ok: true, cowriter_layout_seq: nextSeq, cowriter_layout: currentServerLayout };
      if (deferPatchLayout) {
        return new Promise((resolve) => {
          pendingPatchResolvers.push(() => resolve(res));
        });
      }
      return Promise.resolve(res);
    },
    browser: {
      command: async () => ({ ok: true }),
      setVisible: async () => ({ ok: true }),
    },
    auxWorkspace: {
      onGlobalState: (cb) => { auxListeners.add(cb); return () => auxListeners.delete(cb); },
      getState: async () => ({ ok: true, state: { placements: {}, auxWindows: [] } }),
    },
  };

  let latestCobrowserProps = null;
  let latestCowriterProps = null;
  let latestComposerProps = null;

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const FakeComposer = React.forwardRef((props, ref) => {
    React.useImperativeHandle(ref, () => ({
      getRefKeys: () => [],
      focus() {},
      getText: () => "",
      setText() {},
      clear() {},
      cancelPendingRefs() {},
    }), []);
    return null;
  });
  const MockComposerPill = (props) => {
    latestComposerProps = props;
    return React.createElement("div", { "data-testid": "composer-pill" });
  };
  const MockCobrowserPane = (props) => {
    latestCobrowserProps = props;
    React.useEffect(() => () => {
      if (latestCobrowserProps === props) latestCobrowserProps = null;
    }, [props]);
    return React.createElement("div", { "data-testid": "real-panel-cobrowser" });
  };
  const MockCowriterPane = (props) => {
    latestCowriterProps = props;
    React.useEffect(() => () => {
      if (latestCowriterProps === props) latestCowriterProps = null;
    }, [props]);
    return React.createElement("div", { "data-testid": "real-panel-cowriter" });
  };

  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))(
    () => ({}),
    showDocBridgeMod,
    showDocBridgeMod.exports,
  );
  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : {}),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );

  const STABLE_EMPTY_ARR = [];
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR,
    attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {},
    handleAttachmentFiles: () => {},
    handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {},
    clearPendingAttachments: () => {},
    replacePendingAttachments: () => {},
    removePendingAttachmentsByIds: () => {},
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_EMPTY_OBJ = {};
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, {
    get(_t, p) { return p === "then" ? undefined : noopFnProxy; },
  });
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
      if (id.endsWith(".css")) return {};
      if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
      if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
      if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: MockCobrowserPane };
      if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: MockCowriterPane };
      if (id.endsWith("DesktopChatComposerPill.jsx")) return { __esModule: true, default: MockComposerPill };
      if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: FakeComposer };
      if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
      if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js") || id.endsWith("cowriterSubdocActivation.js") || id.endsWith("cowriterServerLayout.js")) {
        return new Proxy(
          {
            readChatLayoutMap: () => ({}),
            writeChatLayoutMap: () => {},
            normalizeCowriterLayoutFromSaved: () => null,
            resolveCowriterLayoutFromServerIds: async (ids, active) => ({
              openDocIds: Array.isArray(ids) ? ids : [],
              activeDocId: active || (Array.isArray(ids) ? ids[0] : null) || null,
            }),
            focusOptionsFromServerFocus: () => null,
          },
          { get: (t, p) => (p in t ? t[p] : () => 480) },
        );
      }
      if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) {
        const store = new Map();
        return {
          LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
          lsGet: (k, d = null) => (store.has(k) ? store.get(k) : d),
          lsSet: (k, v) => { if (v == null) store.delete(k); else store.set(k, v); },
          lsSubscribe: () => () => {},
        };
      }
      if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
      if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
      if (id.endsWith("focusActiveComposer.mjs")) return { activeComposerFocusRegistry: { register: () => () => {} }, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
      if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
      if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
      if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
      if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
      if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
      if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
      if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
      if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
      if (id.endsWith("flops-chat-ui")) {
        return new Proxy(
          {
            useTopBarWidgets: () => STABLE_TOP_WIDGETS,
            useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
            FlowDocItemMetaProvider: PassThroughProvider,
            ChatScrollRootContext: EmptyContext,
            ConversationAttachmentsContext: EmptyContext,
            ConversationDefaultExecutorContext: EmptyContext,
            CocoderRefContext: EmptyContext,
            CocoderWorkspaceContext: EmptyContext,
            ModelVisionContext: EmptyContext,
          },
          { get: (t, p) => (p in t ? t[p] : StubComp) },
        );
      }
      if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) {
        return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
      }
      if (id.includes("chatImageAttachments")) {
        return {
          useChatImageAttachments: () => STABLE_ATTACHMENTS_HOOK,
          getReadyAttachmentsForSend: () => STABLE_EMPTY_ARR,
          getQueueableImageAttachments: () => STABLE_EMPTY_ARR,
          buildChatOutboundMessage: (x) => x,
        };
      }
      if (id.endsWith("inputPresentation.mjs")) {
        return {
          startInputPresentation: () => ({}),
          projectInputPresentation: (msgs) => ({ messages: Array.isArray(msgs) ? msgs : [], queue: [], retries: [], pending: [] }),
          reconcilePendingPresentation: () => ({}),
        };
      }
      if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
      if (id.endsWith("draftContinuationState.js")) return new Proxy({ IDLE_DRAFT_CONTINUATION: { status: "idle" }, resolveEffectiveRecommendationDisplay: () => ({ items: [] }) }, { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) });
      if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
      if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
      if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => m || [], upsertTriggerTaskEventMessage: (m) => m || [] };
      if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => x || [], mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
      if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
      if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
      if (id.includes("cocoderTerminal")) {
        return new Proxy(
          {
            splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }),
            reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }),
            pruneExitedTermKeys: () => STABLE_EMPTY_ARR,
            pruneTermGoneInfo: () => STABLE_EMPTY_OBJ,
          },
          { get: (t, p) => (p in t ? t[p] : () => null) },
        );
      }
      if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
      if (id.endsWith("cocoderIdentity.js")) {
        const mod = { exports: {} };
        new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((s) => require(s), mod, mod.exports);
        return mod.exports;
      }
      return genericExportProxy;
    },
    panelMod,
    panelMod.exports,
  );

  const ChatConversationPanel = panelMod.exports.default;
  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1" };
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => {
      root.render(
        React.createElement(ChatConversationPanel, {
          panelId: "conv-sse",
          isActive: true,
          session,
          coreApi: dom.window.flopsCore,
          initialCowriterLayout: currentServerLayout,
        }),
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    assert.ok(latestCowriterProps, "starts in CoWriter with doc1 open");
    assert.deepEqual(latestCowriterProps.activeLayoutModes, ["cowriter", "cobrowser"]);

    // 1. Primary bug chain: switch to Browser (in-flight POST), CobrowserPane locally collapses back to CoWriter,
    //    AND early inbox SSE echo (`active_mode: "cobrowser"`) arrives BEFORE POST resolves!
    deferPatchLayout = true;
    patchLayoutCalls.length = 0;
    await act(async () => {
      latestCowriterProps.onSelectLayoutMode("cobrowser");
    });
    assert.ok(latestCobrowserProps, "switching to Browser mounts CobrowserPane");
    assert.equal(pendingPatchResolvers.length, 1, "patchCowriterLayout(mode_only:cobrowser) is in-flight");

    await act(async () => {
      latestCobrowserProps.onLocalCollapseEmpty({ fallbackMode: "cowriter" });
    });
    assert.equal(latestCobrowserProps, null, "local collapse unmounts empty CobrowserPane");
    assert.ok(latestCowriterProps, "local collapse falls back to CoWriter");

    // Early SSE echo arrives BEFORE the in-flight HTTP POST returns!
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.CustomEvent("flopsInboxCowriterLayout", {
          detail: {
            conversationId: "conv-sse",
            seq: 2,
            layout: {
              active_mode: "cobrowser",
              cowriter: { doc_ids: ["doc1"], active_doc_id: "doc1" },
              cobrowser: { open: true },
            },
          },
        }),
      );
    });
    assert.ok(
      dom.window.document.querySelector('[data-testid="real-panel-cowriter"]'),
      "early SSE echo of active_mode=cobrowser MUST NOT close collaborative editor area into zombie state!",
    );
    assert.equal(dom.window.document.querySelector('[data-testid="real-panel-cobrowser"]'), null);

    // Resolve the delayed POST response
    await act(async () => {
      while (pendingPatchResolvers.length) pendingPatchResolvers.shift()();
    });
    deferPatchLayout = false;
    assert.ok(
      dom.window.document.querySelector('[data-testid="real-panel-cowriter"]'),
      "CoWriter remains visible after delayed POST resolves",
    );

    // 2. Subsequent inbox SSE (no in-flight POST) with server active_mode="cobrowser" while cobrowserLocallyCollapsed=true
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.CustomEvent("flopsInboxCowriterLayout", {
          detail: {
            conversationId: "conv-sse",
            seq: 3,
            layout: {
              active_mode: "cobrowser",
              cowriter: { doc_ids: ["doc1"], active_doc_id: "doc1" },
              cobrowser: { open: true },
            },
          },
        }),
      );
    });
    assert.ok(
      dom.window.document.querySelector('[data-testid="real-panel-cowriter"]'),
      "later SSE with active_mode=cobrowser MUST respect cobrowserLocallyCollapsed and keep CoWriter visible!",
    );

    // 3. Explicit user switch to Browser via Composer (+) works & keeps other modes switchable
    assert.ok(latestComposerProps && typeof latestComposerProps.onOpenCobrowser === "function");
    await act(async () => {
      latestComposerProps.onOpenCobrowser();
    });
    assert.ok(latestCobrowserProps, "explicit Composer Browser entry mounts CobrowserPane");
    assert.deepEqual(
      latestCobrowserProps.activeLayoutModes,
      ["cowriter", "cobrowser"],
      "CoWriter stays switchable from Browser mode",
    );
    await act(async () => {
      latestCobrowserProps.onSelectLayoutMode("cowriter");
    });
    assert.ok(latestCowriterProps, "switching back from Browser to CoWriter succeeds");

    // 4. Chain B: when CoBrowser is locally collapsed and user closes last CoWriter doc,
    //    pickFallbackLayoutMode MUST NOT land on locally-collapsed cobrowser zombie state.
    await act(async () => {
      latestCowriterProps.onSelectLayoutMode("cobrowser");
    });
    await act(async () => {
      latestCobrowserProps.onLocalCollapseEmpty({ fallbackMode: "cowriter" });
    });
    assert.ok(latestCowriterProps);
    await act(async () => {
      latestCowriterProps.onCloseDoc("doc1");
    });
    assert.equal(dom.window.document.querySelector('[data-testid="real-panel-cowriter"]'), null);
    assert.equal(dom.window.document.querySelector('[data-testid="real-panel-cobrowser"]'), null);

    // Reclaiming the aux tab later restores CoBrowser cleanly
    await act(async () => {
      for (const cb of auxListeners) {
        cb({
          activateInMain: true,
          reclaimedItems: [{ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-sse" }],
        });
      }
    });
    assert.ok(
      dom.window.document.querySelector('[data-testid="real-panel-cobrowser"]'),
      "reclaiming aux tab restores CoBrowser locally after solo exit",
    );

    await act(async () => { root.unmount(); });
  } finally {
    try { await act(async () => { root.unmount(); }); } catch {}
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Node = prevGlobals.Node;
    globalThis.Event = prevGlobals.Event;
    globalThis.CustomEvent = prevGlobals.CustomEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL CobrowserPane: never prematurely collapses during remote shared-tab or private-tab loading, stays open on explicit Browser switch when all tabs are in aux, and still auto-collapses on active drag-out", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const ReactDOM = require("react-dom");
  const { createRoot } = require("react-dom/client");

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const cache = new Map();
  const loadRealModule = (relPath, customRequire) => {
    const abs = path.resolve(repoRoot, relPath);
    let code = cache.get(abs);
    if (!code) {
      const src = fs.readFileSync(abs, "utf8");
      code = babel.transformSync(src, {
        filename: abs,
        presets: [
          ["@babel/preset-react", { runtime: "classic" }],
          ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
        ],
      }).code;
      cache.set(abs, code);
    }
    const mod = { exports: {} };
    new Function("require", "module", "exports", code)(customRequire, mod, mod.exports);
    return mod.exports;
  };

  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://localhost/",
  });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.Event = dom.window.Event;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  const StubComp = () => null;
  const IconComp = () => React.createElement("span");
  const noop = () => {};

  // Wire real modules needed by CobrowserPane
  const workspaceFlatTabs = loadRealModule("src/utils/workspaceFlatTabs.js", () => ({}));
  const sidebarModes = loadRealModule("src/components/sidebarModes.js", (id) => {
    if (id === "lucide-react") return new Proxy({}, { get: () => IconComp });
    if (id.includes("workspaceFlatTabs")) return workspaceFlatTabs;
    return {};
  });
  const SidebarModeSwitcher = loadRealModule("src/components/SidebarModeSwitcher.jsx", (id) => {
    if (id === "react") return React;
    if (id.includes("sidebarModes")) return sidebarModes;
    return {};
  });
  const LeftPaneModeMenu = loadRealModule("src/components/LeftPaneModeMenu.jsx", (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id.includes("sidebarModes")) return sidebarModes;
    if (id.includes("escClaimRegistry")) return { useEscClaim: noop };
    if (id.includes("browserOcclusionRegistry")) return { useBrowserOcclusionClaim: noop };
    if (id.includes("ModeSwitchIcon")) return { __esModule: true, default: IconComp };
    return {};
  });
  const LeftPaneLeadControls = loadRealModule("src/components/LeftPaneLeadControls.jsx", (id) => {
    if (id === "react") return React;
    if (id === "lucide-react") return new Proxy({}, { get: () => IconComp });
    if (id.includes("LeftPaneModeMenu")) return LeftPaneModeMenu;
    if (id.includes("SidebarModeSwitcher")) return SidebarModeSwitcher;
    return {};
  });
  const auxTabDisplayFilter = loadRealModule("src/components/auxTabDisplayFilter.mjs", () => ({}));
  const sharedTabLogic = loadRealModule("src/components/sharedTabLogic.mjs", () => ({}));
  const cobrowserRouting = loadRealModule("src/lib/cobrowserRouting.js", () => ({}));
  const cobrowserTabSwitch = loadRealModule("src/utils/cobrowserTabSwitch.mjs", () => ({}));
  const cobrowserLocalNewtabs = loadRealModule("src/lib/cobrowserLocalNewtabs.js", () => ({}));
  const cobrowserNavProjection = loadRealModule("main/cobrowserNavigationProjection.js", () => ({}));
  const cobrowserTabOrder = loadRealModule("main/cobrowserTabOrder.js", () => ({}));
  const cobrowserSelectionRestore = loadRealModule("main/cobrowserSelectionRestore.js", () => ({}));
  const cobrowserAddressBarControls = loadRealModule("src/components/CobrowserAddressBarControls.jsx", (id) => {
    if (id === "react") return React;
    if (id === "lucide-react") return new Proxy({}, { get: () => IconComp });
    if (id.includes("cobrowserManagementRouter")) return loadRealModule("src/lib/cobrowserManagementRouter.js", () => ({}));
    if (id.includes("CocoderPorts")) return { CocoderPortIndicator: StubComp, openPortForwardDialog: noop };
    return {};
  });
  const cobrowserChromeShared = loadRealModule("src/components/CobrowserChromeShared.jsx", (id) => {
    if (id === "react") return React;
    if (id === "lucide-react") return new Proxy({}, { get: () => IconComp });
    if (id.includes("CobrowserTabIcon")) return { __esModule: true, default: IconComp };
    return {};
  });
  const useBrowserAddress = loadRealModule("src/lib/useBrowserAddress.js", (id) => {
    if (id === "react") return React;
    if (id.includes("cobrowserNavigationProjection")) return cobrowserNavProjection;
    return {};
  });
  const cobrowserPrivateMod = loadRealModule("src/components/CobrowserPrivatePane.jsx", (id) => {
    if (id === "react") return React;
    if (id === "lucide-react") return new Proxy({}, { get: () => IconComp });
    if (id.includes("nativeViewportVisibility")) return { useNativeViewportPresence: () => ({ onScreen: true, occluded: false, rectKey: "1" }) };
    if (id.includes("browserOcclusionRegistry")) return { useIsBrowserOccluded: () => false };
    if (id.includes("useBrowserAddress")) return useBrowserAddress;
    if (id.includes("useBrowserTabEdgeFade")) return { __esModule: true, default: noop };
    if (id.includes("LeftPaneLeadControls")) return LeftPaneLeadControls;
    if (id.includes("MinimizeWorkspaceButton")) return { __esModule: true, default: () => React.createElement("button", { "data-testid": "min-btn" }) };
    if (id.includes("CobrowserNavigationStatus")) return { __esModule: true, default: StubComp, hasNavigationStatus: () => false, CobrowserNavigationNotice: StubComp };
    return { __esModule: true, default: StubComp };
  });

  const cobrowserMod = loadRealModule("src/components/CobrowserPane.jsx", (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => IconComp });
    if (id.endsWith(".css")) return {};
    if (id.includes("auxTabDisplayFilter")) return auxTabDisplayFilter;
    if (id.includes("sharedTabLogic")) return sharedTabLogic;
    if (id.includes("cobrowserRouting")) return cobrowserRouting;
    if (id.includes("cobrowserTabSwitch")) return cobrowserTabSwitch;
    if (id.includes("cobrowserLocalNewtabs")) return cobrowserLocalNewtabs;
    if (id.includes("cobrowserNavigationProjection")) return cobrowserNavProjection;
    if (id.includes("cobrowserTabOrder")) return cobrowserTabOrder;
    if (id.includes("cobrowserSelectionRestore")) return cobrowserSelectionRestore;
    if (id.includes("CobrowserChromeShared")) return cobrowserChromeShared;
    if (id.includes("CobrowserAddressBarControls")) return cobrowserAddressBarControls;
    if (id.includes("CobrowserPrivatePane")) return cobrowserPrivateMod;
    if (id.includes("LeftPaneLeadControls")) return LeftPaneLeadControls;
    if (id.includes("useBrowserAddress")) return useBrowserAddress;
    if (id.includes("MinimizeWorkspaceButton")) return { __esModule: true, default: () => React.createElement("button", { "data-testid": "min-btn" }) };
    if (id.includes("cobrowserZoom")) return { ZOOM_LADDER: [0.5, 1, 2], ZOOM_DEFAULT: 1, nextZoom: (z) => z, normalizeZoom: (z) => z || 1 };
    if (id.includes("cobrowserDialogPresentation")) return { dialogForCard: () => null };
    if (id.includes("CobrowserNavigationStatus")) return { __esModule: true, default: StubComp, hasNavigationStatus: () => false, CobrowserNavigationNotice: StubComp };
    if (id.includes("cobrowserWebApiGrants")) return { webApiGranted: () => false, webApiGrantSelection: () => "once" };
    if (id.includes("cobrowserSharedNavigation")) return { isSensitiveCallbackUrl: () => false };
    if (id.includes("cobrowserReload")) return { dispatchCobrowserReload: async () => ({ ok: true }) };
    if (id.includes("cobrowserInternalTabs")) return { closeInternalTab: () => ({ tabs: [], nextActiveId: null }), isSafeHttpUrl: () => true, openOrReuseInternalTab: () => ({ tab: null, tabs: [], activeId: null }), parseInternalTabUrl: () => null };
    if (id.includes("CobrowserRelayStats")) return { __esModule: true, default: StubComp, createRelayStats: () => ({}), recordRelayFrame: noop, measureRelayRequest: async (fn) => fn() };
    if (id.includes("cobrowserVideo")) return { supportsRelayVp9: () => false, createRelayVideoDecoder: () => null };
    if (id.includes("cocoderFs")) return { cocoderListDevices: async () => [{ deviceId: "dev1", name: "Mac", online: true, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] }], cocoderStatFile: async () => ({ exists: false }), isPathWithinRoot: () => false, pathDirname: (p) => p };
    if (id.includes("chatRefs")) return { truncateMentionTitle: (s) => String(s || "") };
    if (id.includes("escClaimRegistry")) return { useEscClaim: noop };
    if (id.includes("browserOcclusionRegistry")) return { useBrowserOcclusionClaim: noop, useIsBrowserOccluded: () => false, isBrowserOccluded: () => false };
    if (id.includes("localSettings")) return { lsGet: () => null, lsSet: noop, LS_KEYS: {} };
    if (id.includes("nativeViewportVisibility")) return { useNativeViewportPresence: () => ({ onScreen: true, occluded: false, rectKey: "1" }), useViewportSurfacePresence: () => ({ onScreen: true, rect: { x: 0, y: 0, width: 400, height: 300 } }), probeAnchor: () => ({ onScreen: true, rect: { x: 0, y: 0, width: 400, height: 300 } }), probeSurfaceVisible: () => ({ onScreen: true, rect: { x: 0, y: 0, width: 400, height: 300 } }) };
    if (id.includes("cobrowserManagementRouter")) return loadRealModule("src/lib/cobrowserManagementRouter.js", () => ({}));
    if (id.includes("CocoderPorts")) return { CocoderPortIndicator: StubComp, openPortForwardDialog: noop };
    if (id.includes("flops-chat-ui")) return { TAB_DRAG_MIMES: { BROWSER: "application/x-flops-browser-tab" }, applyTabReorder: (x) => x, computeTabReorderSlot: () => null, tabDragSession: { startSession: () => 1, endSession: noop, cancelSession: noop, setReorderTarget: noop, getVisibleReorderTarget: () => null, commitReorder: noop } };
    if (id.includes("cobrowserAuxDragGuard")) return { createCobrowserAuxDragGuard: () => ({ start: () => 1, markTabSessionEnded: noop, finishOnDragEnd: async () => ({ action: "noop" }), cancelCurrent: noop }) };
    if (id.includes("cobrowserPointerTabDrag")) return loadRealModule("src/lib/cobrowserPointerTabDrag.mjs", () => ({}));
    if (id.includes("useBrowserTabEdgeFade")) return { __esModule: true, default: noop };
    return { __esModule: true, default: StubComp };
  });

  const CobrowserPane = cobrowserMod.default;
  const session = { server_base_url: "http://127.0.0.1:9", access_token: "tok", device_id: "dev1" };

  const mountPaneHarness = ({
    conversationId,
    initialPlacements = {},
    deferAuxGetState = false,
    deferSharedTabs = false,
    sharedTabsPayload = [],
    windowsPayload = [],
    initialLiveTabs = [],
    privateBridge = null,
  }) => {
    const auxStateListeners = new Set();
    const browserStateListeners = new Set();
    const visibleCalls = [];
    const collapseCalls = [];
    const modeSelectCalls = [];
    let resolveAuxGetState = null;
    let resolveSharedTabs = null;

    dom.window.cobrowserPrivate = privateBridge;
    dom.window.flopsCore = {
      browser: {
        command: async (cmd) => {
          if (cmd === "get_state") return { ok: true, result: { ok: true, tabs: initialLiveTabs, activeId: initialLiveTabs[0]?.id || null } };
          if (cmd === "bookmarks.list") return { ok: true, result: { bookmarks: [] } };
          return { ok: true, result: { ok: true } };
        },
        setVisible: async (v, cid, owner, reason) => {
          visibleCalls.push({ visible: v, cid, owner, reason });
          return { ok: true };
        },
        setBounds: async () => ({ ok: true }),
        identify: noop,
        attachUI: noop,
        detachUI: noop,
        onState: (cb) => { browserStateListeners.add(cb); return () => browserStateListeners.delete(cb); },
        onZoom: () => noop,
        onActivity: () => noop,
        onBookmarksChanged: () => noop,
        onBookmarkOpened: () => noop,
        onWebAuthnWaiting: () => noop,
        getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
      },
      auxWorkspace: {
        getState: () => {
          const payload = { ok: true, state: { placements: initialPlacements, auxWindows: [] } };
          if (deferAuxGetState) {
            return new Promise((resolve) => { resolveAuxGetState = () => resolve(payload); });
          }
          return Promise.resolve(payload);
        },
        onGlobalState: (cb) => { auxStateListeners.add(cb); return () => auxStateListeners.delete(cb); },
        onDragState: () => noop,
      },
    };

    globalThis.fetch = async (url) => {
      const s = String(url || "");
      if (s.includes("/api/cobrowser/shared_tabs")) {
        const resObj = {
          ok: true,
          status: 200,
          json: async () => ({
            shared_tabs: sharedTabsPayload,
            shared_selection: { shared_tab_id: sharedTabsPayload[0]?.shared_tab_id || "", revision: 1 },
            shared_order_revision: 1,
          }),
        };
        if (deferSharedTabs) {
          return new Promise((resolve) => { resolveSharedTabs = () => resolve(resObj); });
        }
        return resObj;
      }
      if (s.includes("/api/cobrowser/windows")) {
        return { ok: true, status: 200, json: async () => ({ windows: windowsPayload }) };
      }
      if (s.includes("/api/cobrowser/exec")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { ok: true, tabs: initialLiveTabs, activeId: initialLiveTabs[0]?.id || null } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const root = createRoot(dom.window.document.getElementById("root"));
    const mount = async () => {
      await act(async () => {
        root.render(
          React.createElement(CobrowserPane, {
            conversationId,
            layoutMode: "cobrowser",
            onSelectLayoutMode: (m) => modeSelectCalls.push(m),
            onClosePane: noop,
            onMinimizePane: noop,
            activeLayoutModes: ["cowriter", "cobrowser"],
            leadSwitcher: "capsule",
            paneActive: true,
            session,
            onLocalCollapseEmpty: (arg) => collapseCalls.push(arg),
          }),
        );
      });
    };
    const emitBrowserState = async (tabs, activeId = null) => {
      await act(async () => {
        for (const cb of browserStateListeners) {
          cb({ groupKey: conversationId, tabs, activeId });
        }
      });
    };
    const emitAuxGlobalState = async (placements) => {
      await act(async () => {
        for (const cb of auxStateListeners) {
          cb({ placements, auxWindows: Object.keys(placements).length ? [{ auxWindowId: "aux-1" }] : [] });
        }
      });
    };
    const flush = async (ms = 25) => {
      await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
    };
    const unmount = async () => {
      await act(async () => { root.unmount(); });
    };

    return {
      mount,
      unmount,
      flush,
      emitBrowserState,
      emitAuxGlobalState,
      resolveAuxGetState: () => resolveAuxGetState?.(),
      resolveSharedTabs: () => resolveSharedTabs?.(),
      visibleCalls,
      collapseCalls,
      modeSelectCalls,
    };
  };

  let activeHarness = null;
  try {
    // B1: Shared-page loading race — aux tab w1 arrives via local IPC BEFORE remote shared tab s2 returns via HTTP
    {
      const h = mountPaneHarness({
        conversationId: "conv-b1-race",
        initialPlacements: { "cobrowser:w1": { kind: "cobrowser", itemId: "w1", hostWindowId: "aux-1", ownerConversationId: "conv-b1-race" } },
        deferSharedTabs: true,
        sharedTabsPayload: [
          { shared_tab_id: "s1", generation: 1, title: "Aux Local Tab", canonical_url: "https://aux.test", instances: [{ device_id: "dev1", instance_id: "i1" }] },
          { shared_tab_id: "s2", generation: 1, title: "Remote Peer Shared Tab", canonical_url: "https://remote.test", instances: [{ device_id: "dev2", instance_id: "i2" }] },
        ],
        initialLiveTabs: [{ id: "w1", sharedTabId: "s1", url: "https://aux.test", title: "Aux Local Tab" }],
      });
      activeHarness = h;
      await h.mount();
      await h.emitBrowserState([{ id: "w1", sharedTabId: "s1", url: "https://aux.test", title: "Aux Local Tab" }], "w1");
      await h.flush(30);
      assert.equal(h.collapseCalls.length, 0, "B1: MUST NOT collapse while remote shared_tabs HTTP request is still in-flight!");

      await act(async () => { h.resolveSharedTabs(); });
      await h.flush(30);
      assert.equal(h.collapseCalls.length, 0, "B1: remote shared tab keeps main CoBrowser open after fetch resolves");
      const text = dom.window.document.body.textContent || "";
      assert.ok(text.includes("Remote Peer Shared Tab"), "B1: remote shared tab renders in main tab strip");
      assert.equal(text.includes("Aux Local Tab"), false, "B1: aux-hosted local tab stays hidden in main");
      await h.unmount();
      activeHarness = null;
    }

    // B2: Cold-mount explicit switch to Browser when ALL tabs are ALREADY in aux (even if browser.onState fires BEFORE auxWorkspace.getState!)
    {
      const h = mountPaneHarness({
        conversationId: "conv-b2-cold",
        initialPlacements: { "cobrowser:w1": { kind: "cobrowser", itemId: "w1", hostWindowId: "aux-1", ownerConversationId: "conv-b2-cold" } },
        deferAuxGetState: true,
        sharedTabsPayload: [
          { shared_tab_id: "s1", generation: 1, title: "Aux Only Tab", canonical_url: "https://aux-only.test", instances: [{ device_id: "dev1", instance_id: "i1" }] },
        ],
        initialLiveTabs: [{ id: "w1", sharedTabId: "s1", url: "https://aux-only.test", title: "Aux Only Tab" }],
      });
      activeHarness = h;
      await h.mount();
      // browser.onState delivers w1 BEFORE auxWorkspace.getState() resolves!
      await h.emitBrowserState([{ id: "w1", sharedTabId: "s1", url: "https://aux-only.test", title: "Aux Only Tab" }], "w1");
      await h.flush(20);
      await act(async () => { h.resolveAuxGetState(); });
      await h.flush(40);
      assert.equal(
        h.collapseCalls.length,
        0,
        "B2: explicit cold-mount into Browser while all tabs are already in aux MUST NOT auto-collapse even when browser:state precedes auxWorkspace.getState!",
      );
      const cowriterModeBtn = dom.window.document.querySelector('[data-workspace-mode="cowriter"]');
      assert.ok(cowriterModeBtn, "B2: mode switcher stays rendered so user can switch to other collaborative editors");
      await act(async () => { cowriterModeBtn.click(); });
      assert.deepEqual(h.modeSelectCalls, ["cowriter"], "B2: clicking CoWriter in mode switcher switches mode cleanly");
      assert.ok(dom.window.document.querySelector(".browser-tab-new"), "B2: + new-tab button stays available");
      assert.equal(
        h.visibleCalls.some((c) => c.visible === true),
        false,
        "B2: aux-hosted tab's native WebContentsView is NEVER stolen back into main window",
      );
      await h.unmount();
      activeHarness = null;
    }

    // B3: Active drag-out of the LAST visible main tab DOES cleanly auto-collapse to fallbackMode="cowriter"
    {
      const h = mountPaneHarness({
        conversationId: "conv-b3-dragout",
        initialPlacements: {},
        sharedTabsPayload: [
          { shared_tab_id: "s1", generation: 1, title: "Main Live Tab", canonical_url: "https://main.test", instances: [{ device_id: "dev1", instance_id: "i1" }] },
        ],
        initialLiveTabs: [{ id: "w1", sharedTabId: "s1", url: "https://main.test", title: "Main Live Tab" }],
      });
      activeHarness = h;
      await h.mount();
      await h.emitBrowserState([{ id: "w1", sharedTabId: "s1", url: "https://main.test", title: "Main Live Tab" }], "w1");
      await h.flush(40);
      assert.ok((dom.window.document.body.textContent || "").includes("Main Live Tab"), "B3: tab visibly rendered in main before drag-out");
      assert.equal(h.collapseCalls.length, 0);

      await h.emitAuxGlobalState({
        "cobrowser:w1": { kind: "cobrowser", itemId: "w1", hostWindowId: "aux-1", ownerConversationId: "conv-b3-dragout" },
      });
      await h.flush(30);
      assert.deepEqual(
        h.collapseCalls,
        [{ fallbackMode: "cowriter" }],
        "B3: actively dragging the last main-visible tab to aux cleanly auto-collapses locally to CoWriter",
      );
      await h.unmount();
      activeHarness = null;
    }

    // B4: Private-tab bind readiness race — dragging last ordinary tab while private group bind is still pending MUST NOT collapse when a private tab exists
    {
      let resolvePrivateBind = null;
      const privateBridge = {
        onState: () => noop,
        command: (req) => {
          if (req?.action === "bind") {
            return new Promise((resolve) => {
              resolvePrivateBind = () =>
                resolve({
                  ok: true,
                  state: {
                    conversationId: "conv-b4-priv",
                    revision: 1,
                    selected: false,
                    tabs: [{ id: "priv-1", url: "https://private.test", title: "Private Tab" }],
                    active: "priv-1",
                    permissions: { requests: [], labels: {} },
                  },
                });
            });
          }
          return Promise.resolve({ ok: true });
        },
      };
      const h = mountPaneHarness({
        conversationId: "conv-b4-priv",
        initialPlacements: {},
        sharedTabsPayload: [
          { shared_tab_id: "s1", generation: 1, title: "Ordinary Tab", canonical_url: "https://ord.test", instances: [{ device_id: "dev1", instance_id: "i1" }] },
        ],
        initialLiveTabs: [{ id: "w1", sharedTabId: "s1", url: "https://ord.test", title: "Ordinary Tab" }],
        privateBridge,
      });
      activeHarness = h;
      await h.mount();
      await h.emitBrowserState([{ id: "w1", sharedTabId: "s1", url: "https://ord.test", title: "Ordinary Tab" }], "w1");
      await h.flush(30);
      await h.emitAuxGlobalState({
        "cobrowser:w1": { kind: "cobrowser", itemId: "w1", hostWindowId: "aux-1", ownerConversationId: "conv-b4-priv" },
      });
      await h.flush(30);
      assert.equal(h.collapseCalls.length, 0, "B4: MUST NOT collapse while private group bind is still pending!");

      await act(async () => { resolvePrivateBind(); });
      await h.flush(30);
      assert.equal(h.collapseCalls.length, 0, "B4: existing private tab keeps CoBrowser open after bind settles!");
      await h.unmount();
      activeHarness = null;
    }
  } finally {
    if (activeHarness) {
      try { await activeHarness.unmount(); } catch {}
    }
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Node = prevGlobals.Node;
    globalThis.Event = prevGlobals.Event;
    globalThis.CustomEvent = prevGlobals.CustomEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test("REAL P1-1/P1-2/P1-3 + P2-1/P2-2: crash-safe immediate conflict persistence (no unmount), unlimited 7+ multi-draft retention, epoch anti-zombie, idempotent merge failure, send-clear pruning, lock/logout/multi-account isolation & legacy localStorage preservation", async () => {
  const babel = require("@babel/core");
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const ReactDOM = require("react-dom");
  const Module = require("node:module");

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Document: globalThis.Document,
    CharacterData: globalThis.CharacterData,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Range: globalThis.Range,
    Selection: globalThis.Selection,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CompositionEvent: globalThis.CompositionEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    fetch: globalThis.fetch,
    DateNow: Date.now,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get() {
      return Boolean(this.closest && this.closest('[contenteditable="true"]'));
    },
  });
  globalThis.Element = dom.window.Element;
  globalThis.Document = dom.window.Document;
  globalThis.CharacterData = dom.window.CharacterData;
  globalThis.Node = dom.window.Node;
  globalThis.Text = dom.window.Text;
  globalThis.Range = dom.window.Range;
  globalThis.Selection = dom.window.Selection;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.CompositionEvent = dom.window.CompositionEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem("flowuser_kUser", "mock-k-user");
  dom.window.document.hasFocus = () => false;

  const pendingRafs = new Set();
  globalThis.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { pendingRafs.delete(id); try { fn(Date.now()); } catch {} }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { pendingRafs.delete(id); clearTimeout(id); };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = globalThis.matchMedia;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const loadRealSettings = (userDataDir) => {
    const settingsFile = path.join(repoRoot, "main/settings.js");
    const settingsSrc = fs.readFileSync(settingsFile, "utf8");
    const settingsMod = new Module(settingsFile);
    settingsMod.filename = settingsFile;
    settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "electron") return { app: { getPath: () => userDataDir } };
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      settingsMod._compile(settingsSrc, settingsFile);
    } finally {
      Module._load = origLoad;
    }
    return settingsMod.exports;
  };

  const normalDir = `/tmp/flops-probe-p1p2-ok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ioErrDir = `/tmp/flops-probe-p1p2-ioerr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(normalDir, { recursive: true });
  fs.mkdirSync(ioErrDir, { recursive: true });
  const realSettings = loadRealSettings(normalDir);
  const ioErrSettings = loadRealSettings(ioErrDir);
  fs.mkdirSync(`${ioErrSettings.getComposerDraftsPath()}.tmp`, { recursive: true });

  let useIoErrorDisk = false;
  let beforeReadHook = null;
  let failBackupWriteOnly = false;
  let failBackupRemoveOnly = false;
  let failPrimaryWriteOnce = null; // null | { promise, mode: "fail" | "ok" }
  let failDiskReadKey = null;
  let useAtomicMain = true;
  let useOldMainBooleanOnly = false;
  const enqueuedPayloads = [];
  const injectedPayloads = [];
  const lsStore = new Map();
  const baseLayout = {
    active_mode: "cobrowser",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
    cocoder: { project_ids: ["dev1:/work"], active_project_id: "dev1:/work" },
    cobrowser: { open: true },
  };
  const makeWiredCoreApi = () => ({
    patchCowriterLayout: async () => ({ ok: true }),
    getComposerDraft: async (cid) => {
      if (typeof beforeReadHook === "function") await beforeReadHook(cid);
      if (failDiskReadKey && cid === failDiskReadKey) throw new Error("EACCES: simulated read failure");
      return realSettings.readComposerDraft(cid);
    },
    getComposerDraftMeta: async (cid) => {
      if (typeof beforeReadHook === "function") await beforeReadHook(cid);
      if (useOldMainBooleanOnly) throw new Error("No handler registered for 'core:composerDraft:getMeta'");
      if (failDiskReadKey && cid === failDiskReadKey) {
        return { ok: false, reason: "io-error", draft: null, updatedAt: 0 };
      }
      return realSettings.readComposerDraftMeta(cid);
    },
    setComposerDraft: async (cid, draft, updatedAt) => {
      if (failBackupWriteOnly && String(cid).startsWith("__conflict_backup__:")) return false;
      if (failPrimaryWriteOnce && !String(cid).startsWith("__conflict_backup__:")) {
        const hook = failPrimaryWriteOnce;
        failPrimaryWriteOnce = null;
        await hook.promise;
        if (hook.mode === "fail") return false;
      }
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      return target.writeComposerDraft(cid, draft, updatedAt);
    },
    setComposerDraftDetailed: async (cid, draft, updatedAt) => {
      await new Promise((r) => setTimeout(r, 12));
      if (useOldMainBooleanOnly) {
        if (failBackupWriteOnly && String(cid).startsWith("__conflict_backup__:")) return false;
        const target = useIoErrorDisk ? ioErrSettings : realSettings;
        return target.writeComposerDraft(cid, draft, updatedAt);
      }
      if (failBackupWriteOnly && String(cid).startsWith("__conflict_backup__:")) {
        return { ok: false, reason: "io-error" };
      }
      if (failPrimaryWriteOnce && !String(cid).startsWith("__conflict_backup__:")) {
        const hook = failPrimaryWriteOnce;
        failPrimaryWriteOnce = null;
        await hook.promise;
        if (hook.mode === "fail") return { ok: false, reason: "io-error" };
      }
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      return target.writeComposerDraftDetailed(cid, draft, updatedAt);
    },
    mutateComposerDraftConflictBackups: async (payload) => {
      await new Promise((r) => setTimeout(r, 12));
      if (!useAtomicMain || useOldMainBooleanOnly) {
        throw new Error("No handler registered for 'core:composerDraft:mutateConflictBackups'");
      }
      if (failDiskReadKey && payload?.diskKey === failDiskReadKey) {
        return { ok: false, reason: "io-error" };
      }
      if (failBackupWriteOnly && String(payload?.diskKey || "").startsWith("__conflict_backup__:")) {
        return { ok: false, reason: "io-error" };
      }
      if (failBackupRemoveOnly && payload?.op === "remove" && String(payload?.diskKey || "").startsWith("__conflict_backup__:")) {
        return { ok: false, reason: "io-error" };
      }
      const target = useIoErrorDisk ? ioErrSettings : realSettings;
      return target.mutateComposerDraftConflictBackups(payload);
    },
    enqueueSendQueue: async (payload) => {
      enqueuedPayloads.push(payload);
      return { id: payload?.client_msg_id || `q-${enqueuedPayloads.length}` };
    },
    injectSendQueueItem: async (payload) => {
      injectedPayloads.push(payload);
      return { ok: true };
    },
    getConversation: async (id) => ({
      conversation: {
        id,
        title: `Conv ${id}`,
        cowriter_layout: baseLayout,
        messages: [],
        ...(id === "conv-b4-enc-locked" ? { encrypted: true, locked_reason: "missing_agent_key" } : {}),
      },
      messages: [],
    }),
    getConversationMeta: async (id) => ({ conversation: { id, encrypted: false } }),
    listConversations: async () => ({ conversations: [] }),
    listMessages: async () => ({ messages: [], has_more: false }),
    browser: { command: async () => ({ ok: true }) },
    auxWorkspace: { onGlobalState: () => () => {} },
  });
  dom.window.flopsCore = makeWiredCoreApi();

  const compileFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return babel.transformSync(fs.readFileSync(abs, "utf8"), {
      filename: abs,
      presets: ["@babel/preset-react"],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
      babelrc: false,
      configFile: false,
    }).code;
  };

  const composerDraftMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerDraft.js"))((id) => require(id), composerDraftMod, composerDraftMod.exports);
  const { createComposerDraft } = composerDraftMod.exports;

  const useComposerRefsMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/useComposerReferences.js"))(
    (id) => (id === "react" ? React : id.endsWith("conversationReferences.js") ? {} : require(id)),
    useComposerRefsMod,
    useComposerRefsMod.exports,
  );
  const showDocBridgeMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))((id) => require(id), showDocBridgeMod, showDocBridgeMod.exports);
  const {
    getConflictBackupDiskKey,
    getLegacyConflictBackupDiskKey,
    getComposerDraftConflictBackups,
    loadComposerDraftConflictBackups,
    clearComposerDraftConflictBackup,
    stashComposerDraftConflictBackups,
    removeComposerDraftConflictBackups,
    scrubComposerDraftCoordinatorMemory,
    resetComposerDraftCoordinatorForTests,
  } = showDocBridgeMod.exports;
  resetComposerDraftCoordinatorForTests();

  const refHistoryMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefHistory.js"))((id) => require(id), refHistoryMod, refHistoryMod.exports);
  const refLifecycleMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/flops-chat-ui/composerRefLifecycle.js"))(
    (id) => {
      if (id.endsWith("composerRefHistory.js")) return refHistoryMod.exports;
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { refPillJumpFields: () => ({}) };
      if (id.endsWith("conversationReferences.js")) return { conversationRefId: () => "", conversationRefMessageRole: () => "", isConversationRef: () => false };
      return require(id);
    },
    refLifecycleMod,
    refLifecycleMod.exports,
  );
  const multilineMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/utils/composerMultilineLayout.mjs"))((id) => require(id), multilineMod, multilineMod.exports);

  const StubComp = () => null;
  const PassThroughProvider = ({ children }) => React.createElement(React.Fragment, null, children);
  const EmptyContext = React.createContext({});
  const noopFnProxy = new Proxy(function noop() { return () => {}; }, { get(_t, p) { return p === "then" ? undefined : noopFnProxy; } });

  const slateComposerMod = { exports: {} };
  new Function("require", "module", "exports", "React", compileFile("src/components/MiniSlateComposer.jsx"))(
    (id) => {
      if (id === "react") return React;
      if (id === "react-dom") return ReactDOM;
      if (id === "slate" || id === "slate-react" || id === "slate-history") return require(id);
      if (id.endsWith("composerRefLifecycle.js")) return refLifecycleMod.exports;
      if (id.endsWith("ComposerRefPill.jsx")) return { __esModule: true, default: StubComp };
      if (id.endsWith("composerHydrateFromUserMessage.js")) return { buildSlateDocumentFromUserMessageContent: () => [], refPillJumpFields: () => ({}) };
      if (id.endsWith("slashSkills.js")) return { normalizeSkillPillTarget: () => null };
      if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
      if (id.endsWith("composerDropCaret.js")) return { resolveComposerDropPoint: () => null, measureComposerDropCaret: () => null };
      if (id.endsWith("composerPerfDebug.js")) return { setImeComposing: () => {}, noteComposerOnChange: () => {} };
      if (id.endsWith("composerMultilineLayout.mjs")) return multilineMod.exports;
      return require(id);
    },
    slateComposerMod,
    slateComposerMod.exports,
    React,
  );
  const RealMiniSlateComposer = slateComposerMod.exports.default;

  const mountedRealComposers = new Map();
  const mountedRealSubmitters = new Map();
  const mountedRealKeyDowns = new Map();
  const RealSlateComposerPillWrapper = (props) => {
    const wrapRef = React.useRef(null);
    const submitRef = React.useRef(props.onSubmit);
    submitRef.current = props.onSubmit;
    const keyDownRef = React.useRef(props.onComposerKeyDown);
    keyDownRef.current = props.onComposerKeyDown;
    React.useEffect(() => {
      const el = wrapRef.current;
      if (el) {
        mountedRealComposers.set(el, props.composerRef);
        mountedRealSubmitters.set(el, () => submitRef.current?.());
        mountedRealKeyDowns.set(el, (ev) => keyDownRef.current?.(ev));
      }
      return () => {
        if (el) {
          mountedRealComposers.delete(el);
          mountedRealSubmitters.delete(el);
          mountedRealKeyDowns.delete(el);
        }
      };
    }, [props.composerRef]);
    return React.createElement(
      "div",
      { ref: wrapRef, "data-testid": "real-slate-pill" },
      React.createElement(RealMiniSlateComposer, {
        ref: props.composerRef,
        disabled: Boolean(props.textareaDisabled),
        onChange: props.onComposerChange,
        onSend: props.onSubmit,
        onKeyDown: props.onComposerKeyDown,
      }),
    );
  };

  const STABLE_EMPTY_ARR = [];
  const STABLE_EMPTY_OBJ = {};
  const STABLE_EMPTY_SET = new Set();
  const STABLE_DEVICES = [{ deviceId: "dev1", name: "Mac", online: true }];
  const STABLE_DEVICE_HOOK = { devices: STABLE_DEVICES, devicesLoaded: true, refresh: () => {} };
  const STABLE_ATTACHMENTS_HOOK = {
    pendingAttachments: STABLE_EMPTY_ARR, attachmentInputRef: { current: null },
    handleAttachmentSelected: () => {}, handleAttachmentFiles: () => {}, handleUpdateAnnotatedAttachment: () => {},
    handleRemoveAttachment: () => {}, clearPendingAttachments: () => {}, replacePendingAttachments: () => {}, removePendingAttachmentsByIds: () => {},
  };
  const activeAttachmentSetters = new Set();
  const useStatefulAttachmentsHook = () => {
    const [pendingAttachments, setPendingAttachments] = React.useState(STABLE_EMPTY_ARR);
    const attachmentInputRef = React.useRef(null);
    React.useEffect(() => {
      activeAttachmentSetters.add(setPendingAttachments);
      return () => { activeAttachmentSetters.delete(setPendingAttachments); };
    }, []);
    const clearPendingAttachments = React.useCallback(() => setPendingAttachments(STABLE_EMPTY_ARR), []);
    const replacePendingAttachments = React.useCallback(
      (list) => setPendingAttachments(Array.isArray(list) && list.length > 0 ? list : STABLE_EMPTY_ARR),
      [],
    );
    const removePendingAttachmentsByIds = React.useCallback((ids) => {
      const idSet = new Set(Array.isArray(ids) ? ids : []);
      if (idSet.size === 0) return;
      setPendingAttachments((prev) => {
        const next = prev.filter((a) => !idSet.has(a?.id));
        return next.length > 0 ? next : STABLE_EMPTY_ARR;
      });
    }, []);
    return React.useMemo(
      () => ({
        pendingAttachments,
        attachmentInputRef,
        handleAttachmentSelected: () => {},
        handleAttachmentFiles: () => {},
        handleUpdateAnnotatedAttachment: () => {},
        handleRemoveAttachment: () => {},
        clearPendingAttachments,
        replacePendingAttachments,
        removePendingAttachmentsByIds,
      }),
      [pendingAttachments, clearPendingAttachments, replacePendingAttachments, removePendingAttachmentsByIds],
    );
  };
  const STABLE_REMOTE_MIC = new Proxy({}, { get: () => () => {} });
  const STABLE_CTX_USAGE = { usage: null, refresh: () => {}, acceptGet: () => {}, clear: () => {} };
  const STABLE_DICTATION = { state: "idle", active: false };
  const STABLE_REPLY_RECS = { items: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_TOP_WIDGETS = { widgets: STABLE_EMPTY_ARR, clear: () => {} };
  const STABLE_SUBAGENT_HOOK = { mode: "off", setMode: () => {}, reset: () => {} };
  const STABLE_REALTIME_CALL = {
    isCallLive: false, isViewingBoundConversation: false, boundConversationId: "", boundConversationTitle: "",
    callState: "idle", elapsedSeconds: 0, panelOpen: false, setPanelOpen: () => {}, returnToBoundConversation: () => {},
    toggleMute: () => {}, endCall: () => {}, startCall: () => {}, redial: () => {}, refreshStatus: () => {},
    selectProvider: () => {}, selectModel: () => {}, selectVoice: () => {}, interrupt: () => {}, sendText: () => {},
    unlockAudioPlayback: () => {}, clearError: () => {}, statusLoading: false, statusSnapshot: null, statusError: "",
    remoteStopNotice: "", selectedProvider: "", selectedModel: "", selectedVoice: "",
  };
  const STABLE_USE_NOOP = () => STABLE_EMPTY_OBJ;
  const genericExportProxy = new Proxy(
    { __esModule: true, default: StubComp },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "then") return undefined;
        if (typeof prop === "string" && prop.startsWith("use")) return STABLE_USE_NOOP;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Context")) return EmptyContext;
        if (typeof prop === "string" && /^[A-Z]/.test(prop) && prop.endsWith("Provider")) return PassThroughProvider;
        if (typeof prop === "string" && /^[A-Z]/.test(prop)) return StubComp;
        return noopFnProxy;
      },
    },
  );
  const localSettingsStub = {
    LS_KEYS: new Proxy({}, { get: (_t, k) => `ls:${String(k)}` }),
    lsGet: (k, d = null) => (lsStore.has(k) ? lsStore.get(k) : d),
    lsSet: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, v); },
    lsGetJSON: (k, d = null) => { if (!lsStore.has(k)) return d; try { return JSON.parse(lsStore.get(k)); } catch { return d; } },
    lsSetJSON: (k, v) => { if (v == null) lsStore.delete(k); else lsStore.set(k, JSON.stringify(v)); },
    lsSubscribe: () => () => {},
  };

  const sharedResolve = (id) => {
    if (id === "react") return React;
    if (id === "react-dom") return ReactDOM;
    if (id === "lucide-react") return new Proxy({}, { get: () => StubComp });
    if (id.endsWith(".css")) return {};
    if (id.endsWith("composerDraft.js")) return composerDraftMod.exports;
    if (id.endsWith("useComposerReferences.js")) return useComposerRefsMod.exports;
    if (id.endsWith("cobrowserShowDocBridge.js")) return showDocBridgeMod.exports;
    if (id.endsWith("CobrowserPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CowriterDocPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderPane.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("CocoderAddRootModal.jsx")) return { __esModule: true, default: StubComp };
    if (id.endsWith("DesktopChatComposerPill.jsx")) return { __esModule: true, default: RealSlateComposerPillWrapper };
    if (id.endsWith("MiniSlateComposer.jsx")) return { __esModule: true, default: RealMiniSlateComposer };
    if (id.endsWith("storage.js") || id.endsWith("localSettings.js")) return localSettingsStub;
    if (id.endsWith("backdropDismiss.js")) return { backdropDismiss: () => ({}) };
    if (id.endsWith("cocoderFs.js") || id.endsWith("cocoderClient.js")) {
      return {
        rootFromId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { id: s, deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        rootIdFor: (d, p) => `${d}:${p}`,
        parseRootId: (rid) => { const s = String(rid || ""); const i = s.indexOf(":"); return i > 0 ? { deviceId: s.slice(0, i), path: s.slice(i + 1) } : null; },
        pathBasename: (p) => String(p || "").split(/[\\/]/).pop() || "",
        isPathWithinRoot: (p, r) => p === r || String(p || "").startsWith(`${r}/`),
        cocoderStatFile: async () => ({ exists: true, size: 12 }),
        cocoderListDir: async () => ({ entries: [] }),
        cocoderListDevices: async () => STABLE_DEVICES,
        cocoderListAgentTerminals: async () => [],
        cocoderResolveWorkspaceRoot: async () => null,
      };
    }
    if (id.endsWith("cocoderRefWorkspacePick.js")) return { formatCocoderOpenErrorMessage: () => "err", isUnknownStatToolError: () => false, mergePickModalDevices: (d) => d || [], normalizeRefLineRange: () => ({ lineStart: null, lineEnd: null }), resolvePickedTargetPath: () => ({ ok: true }), showDocReasonFromError: () => "error", suggestRootDirForRef: (p) => String(p || "").replace(/\/[^/]+$/, "") };
    if (id.endsWith("cocoderDevicesCache.js") || id.includes("useCocoderDevice")) return { useCocoderDeviceList: () => STABLE_DEVICE_HOOK };
    if (id.endsWith("cowriterLayoutStorage.js") || id.endsWith("cowriterLayoutResolve.js")) {
      return new Proxy({ readChatLayoutMap: () => ({}), writeChatLayoutMap: () => {}, normalizeCowriterLayoutFromSaved: () => null, resolveCowriterLayoutFromServerIds: async (ids, active) => ({ openDocIds: Array.isArray(ids) ? ids : [], activeDocId: active || null }), focusOptionsFromServerFocus: () => null }, { get: (t, p) => (p in t ? t[p] : () => 480) });
    }
    if (id.endsWith("appForeground.js")) return { subscribeAppForeground: () => () => {}, getForegroundEpoch: () => 1 };
    if (id.endsWith("conversationResumeInbox.js")) return { resumeInboxEvidence: () => null, subscribeResumeInbox: () => () => {} };
    if (id.endsWith("focusActiveComposer.mjs")) return { activeComposerFocusRegistry: { register: () => () => {} }, hasBlockingComposerFocusOverlay: () => false, clearComposerPillFocusCue: () => {}, triggerComposerPillFocusCue: () => {} };
    if (id.endsWith("externalUrlRouter.js")) return { registerActiveUrlOpener: () => () => {} };
    if (id.endsWith("remoteMicStore.jsx")) return { useRemoteMicRegistry: () => STABLE_REMOTE_MIC };
    if (id.endsWith("mergeCallDocumentBlocks.js")) return { mergeDocumentBlocks: () => STABLE_EMPTY_ARR };
    if (id.endsWith("localDictationStore.jsx")) return { useLocalDictation: () => STABLE_DICTATION };
    if (id.endsWith("useContextUsage.js")) return { useContextUsage: () => STABLE_CTX_USAGE };
    if (id.endsWith("useThinkingStrength.js")) return { useThinkingStrength: () => ["medium", () => {}] };
    if (id.endsWith("useSpeedPreference.js")) return { speedModesForModel: () => STABLE_EMPTY_ARR, useSpeedPreference: () => ["normal", () => {}] };
    if (id.endsWith("useReplyRecommendations.js")) return { useReplyRecommendations: () => STABLE_REPLY_RECS };
    if (id.endsWith("useAgentLoopDebug.js")) { const v = { enabledByConversation: STABLE_EMPTY_OBJ, toggle: () => {} }; return { useAgentLoopDebug: () => v }; }
    if (id.endsWith("shortcuts/store.js")) { const k = { getBinding: () => "", bindings: STABLE_EMPTY_OBJ }; return { dispatcher: noopFnProxy, useShortcut: () => {}, useShortcutScope: () => {}, useChatTabCloseSurface: () => {}, useKeymap: () => k }; }
    if (id.endsWith("shortcuts/core.mjs")) return { canonical: (x) => x, createSidebarShortcutController: () => noopFnProxy, eventBinding: () => "", formatBinding: () => "", isMac: () => true, isSidebarSearchFocused: () => false, mountSidebarFindShortcut: () => () => {}, resolveSidebarFindAction: () => null };
    if (id.endsWith("escClaimRegistry.js")) return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    if (id.endsWith("browserOcclusionRegistry.js")) return { useBrowserOcclusionClaim: () => {}, useIsBrowserOccluded: () => false };
    if (id.endsWith("globalVoiceAudio.js")) return { globalVoiceAudio: noopFnProxy };
    if (id.endsWith("composerPerfDebug.js")) return noopFnProxy;
    if (id.endsWith("desktopRealtimeKeys.js")) return { createDesktopRealtimeKeyManager: () => noopFnProxy };
    if (id.endsWith("agentDisplay.js")) return { formatAgentDisplayLabel: (x) => String(x || "default"), resolveNewConversationAgentId: () => "default" };
    if (id.endsWith("flowtaskCoreInit.js")) return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
    if (id.endsWith("convTitleDecrypt.js")) return { decryptConvListTitles: (x) => (Array.isArray(x) ? x : []) };
    if (id.endsWith("userTime.js")) return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
    if (id.endsWith("conversationTabNavigation.js")) return { adjacentConversation: () => null, conversationTabBadges: () => STABLE_EMPTY_ARR };
    if (id.endsWith("manualUnreadHold.mjs")) return { shouldShowTabUnread: () => false };
    if (id.endsWith("flops-chat-ui") || id.endsWith("flops-chat-ui/index.js")) {
      return new Proxy(
        {
          useTopBarWidgets: () => STABLE_TOP_WIDGETS, useDirectSubagentComposer: () => STABLE_SUBAGENT_HOOK,
          useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallPanel: StubComp, RealtimeCallFloatingBar: StubComp,
          BranchConfirmModal: StubComp, TAB_DRAG_MIMES: {}, computeTabReorderSlot: () => null, tabDragSession: { subscribe: () => () => {} },
          FlowDocItemMetaProvider: PassThroughProvider, ChatScrollRootContext: EmptyContext, ConversationAttachmentsContext: EmptyContext,
          ConversationDefaultExecutorContext: EmptyContext, CocoderRefContext: EmptyContext, CocoderWorkspaceContext: EmptyContext,
          ModelVisionContext: EmptyContext, RegenerateConfirmModal: StubComp, UsageHoverTooltip: StubComp,
          ComposerAutoOpenPackagesHint: StubComp, DirectSubagentComposerBar: StubComp, resolveContextCompressDividerPlacement: () => null,
          latestTaskJump: () => null, readCoplannerFocusWatermark: () => 0, writeCoplannerFocusWatermark: () => {},
          resolvePendingAutoOpenPackages: () => null, applyToolPackageNavResultToOpened: (x) => x, buildSlashSkillPayload: () => ({}),
          recordSlashRecentUsage: () => {}, isDirectSubagentQueueItem: () => false, detectDirectSubagentCommand: () => null,
          DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE: "off", DIRECT_SUBAGENT_SOURCE: "direct", WIDGET_ECHO_EVENT: "e", WIDGET_ECHO_ACK_EVENT: "a",
          WIDGET_ECHO_MAX_TEXT: 100, WIDGET_ECHO_QUEUE_SOFT_MAX: 5, formatWidgetEcho: () => "",
        },
        { get: (t, p) => (p in t ? t[p] : StubComp) },
      );
    }
    if (id.endsWith("realtimeCallStore.jsx")) return { useRealtimeCall: () => STABLE_REALTIME_CALL, RealtimeCallProvider: PassThroughProvider };
    if (id.endsWith("useTopStatusWidgets.js")) return { useTopStatusWidgets: () => STABLE_TOP_WIDGETS };
    if (id.endsWith("useDirectSubagentMode.js")) return { useDirectSubagentMode: () => STABLE_SUBAGENT_HOOK };
    if (id.endsWith("conversationModelLabel.js")) return { getEffectiveConversationModel: () => "", resolveEffectiveModelId: () => "" };
    if (id.endsWith("encryption.js")) return { hasKUser: () => true, ensureKUser: async () => true };
    if (id.endsWith("tabDragSession.js")) return { TAB_DRAG_MIMES: {}, tabDragSession: noopFnProxy };
    if (id.includes("composerInterjectionShortcut") || id.includes("midGenerationSend") || id.endsWith("sendKeyPolicy.js") || id.endsWith("sendKeyPolicy.mjs")) {
      return {
        DEFAULT_MID_GEN_SEND_MODE: "interject",
        resolveMidGenerationEnterAction: (ev) => {
          if (!ev || ev.key !== "Enter") return null;
          return ev.metaKey || ev.ctrlKey ? { action: "queue" } : { action: "interject" };
        },
        resolveMidGenerationPrimaryAction: () => "interject",
        readMidGenerationSendMode: () => "interject",
      };
    }
    if (id.endsWith("workspaceIcons.jsx") || id.includes("ProjectWorkspace")) {
      return new Proxy({ __esModule: true, default: StubComp, ProjectWorkspace: ({ children }) => React.createElement("div", { className: "project-ws-stub" }, children) }, { get: (t, p) => (p in t ? t[p] : StubComp) });
    }
    if (id.endsWith("ConversationReferences.jsx") || id.endsWith("conversationAudio.js")) return { ConversationReferencesProvider: PassThroughProvider, ConversationAudioProvider: PassThroughProvider };
    if (id.includes("chatImageAttachments")) {
      return {
        useChatImageAttachments: useStatefulAttachmentsHook,
        getReadyAttachmentsForSend: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        getQueueableImageAttachments: (list) => (Array.isArray(list) ? list.filter((a) => a?.status === "ready" && a?.cosUrl) : STABLE_EMPTY_ARR),
        buildChatOutboundMessage: (text, atts) => (Array.isArray(atts) && atts.length > 0 ? [{ type: "text", text }, ...atts] : text),
      };
    }
    if (id.endsWith("inputPresentation.mjs")) return { startInputPresentation: (opts) => { opts?.clearComposer?.(); return {}; }, projectInputPresentation: (m) => ({ messages: Array.isArray(m) ? m : [], queue: [], retries: [], pending: [] }), reconcilePendingPresentation: () => ({}) };
    if (id.endsWith("replyRecommendationsState.js")) return new Proxy({ selectActiveRecommendations: () => [] }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.endsWith("draftContinuationState.js")) return new Proxy({ IDLE_DRAFT_CONTINUATION: { status: "idle" }, shouldSuppressDraftPersistForContinuation: () => false, reconcileDraftContinuationOnUserEdit: (s) => ({ nextState: s, abortInFlight: false }), resolveEffectiveRecommendationDisplay: () => ({ items: [] }) }, { get: (t, p) => (p in t ? t[p] : () => ({ status: "idle" })) });
    if (id.endsWith("workspaceTabBadges.js")) return { mountWorkspaceTabBadges: () => ({ setVisible: () => {}, destroy: () => {}, update: () => {} }) };
    if (id.endsWith("activeRunFollow.js")) return { chatStreamRunId: () => "", classifyActiveRun: () => ({ kind: "none" }), isRunAlreadyActiveError: () => false };
    if (id.endsWith("injectionIdentity.mjs")) return { injectionBlocks: () => [], reconcileInjections: (m) => (Array.isArray(m) ? m : []), upsertTriggerTaskEventMessage: (m) => (Array.isArray(m) ? m : []) };
    if (id.endsWith("messageTransform.js")) return { rawMessagesToLocal: () => [], truncateMessagesAfterLastUser: (x) => (Array.isArray(x) ? x : []), mapRawMessageIndexToLocalAssistantIndex: () => -1, resolveLocalAssistantIndexFromRawUsageIndex: () => -1 };
    if (id.endsWith("bootWorkspaceLayoutHint.js")) return { resolveBootWorkspaceHint: () => null };
    if (id.endsWith("DocTreeManager.js")) return { DocTreeManager: class { subscribe() { return () => {}; } destroy() {} } };
    if (id.includes("cocoderTerminal")) return new Proxy({ splitTerminalKeysAndNames: () => ({ keys: STABLE_EMPTY_ARR, names: STABLE_EMPTY_OBJ }), reconcileTerminalLayoutSync: () => ({ resolvedTerms: STABLE_EMPTY_ARR, resolvedNames: STABLE_EMPTY_OBJ, resolvedActiveTerm: null, nextPending: STABLE_EMPTY_OBJ, droppedPending: STABLE_EMPTY_ARR }), pruneExitedTermKeys: () => STABLE_EMPTY_ARR, pruneTermGoneInfo: () => STABLE_EMPTY_OBJ }, { get: (t, p) => (p in t ? t[p] : () => null) });
    if (id.includes("cocoderLayoutPrefs")) return { splitCocoderPrefKeys: (arr) => ({ keys: Array.isArray(arr) ? arr : [], prefs: {} }), cocoderPrefKey: (k, v) => `pref:${k}=${v}` };
    if (id.endsWith("cocoderIdentity.js")) {
      const mod = { exports: {} };
      new Function("require", "module", "exports", compileFile("src/cocoder-ui-core/lib/cocoderIdentity.js"))((sub) => require(sub), mod, mod.exports);
      return mod.exports;
    }
    return genericExportProxy;
  };

  const panelMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatConversationPanel.jsx"))(sharedResolve, panelMod, panelMod.exports);
  const ChatConversationPanel = panelMod.exports.default;
  const dockMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ProjectChatDock.jsx"))(
    (id) => (id.endsWith("ChatConversationPanel.jsx") ? { __esModule: true, default: ChatConversationPanel } : sharedResolve(id)),
    dockMod,
    dockMod.exports,
  );
  const ProjectChatDock = dockMod.exports.default;
  const chatTabMod = { exports: {} };
  new Function("require", "module", "exports", compileFile("src/components/ChatTab.jsx"))(
    (id) => {
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: ChatConversationPanel };
      if (id.endsWith("ProjectChatDock.jsx")) return { __esModule: true, default: ProjectChatDock };
      return sharedResolve(id);
    },
    chatTabMod,
    chatTabMod.exports,
  );
  const ChatTab = chatTabMod.exports.default;

  const makeDraftObj = (text) => createComposerDraft({ document: [{ type: "paragraph", children: [{ text }] }], refs: [], attachments: [] });
  const extractDraftText = (d) =>
    Array.isArray(d?.document) ? d.document.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n") : "";
  const flush = async (ms = 50) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  const sessionA = { server_base_url: "http://127.0.0.1:9", access_token: "tokA", device_id: "dev1", user_id: "user-A", k_user_base64: "mock-k-user" };
  const sessionALocked = { server_base_url: "http://127.0.0.1:9", access_token: "tokA", device_id: "dev1", user_id: "user-A", k_user_base64: "" };
  const sessionB = { server_base_url: "http://127.0.0.1:9", access_token: "tokB", device_id: "dev1", user_id: "user-B", k_user_base64: "mock-k-user-B" };
  const scopeA = JSON.stringify([sessionA.server_base_url, sessionA.user_id]);
  const scopeB = JSON.stringify([sessionB.server_base_url, sessionB.user_id]);

  let ctrl = null;
  function P1P2Shell({ initialConvId = "conv-crash", initialSession = sessionA }) {
    const [curSession, setCurSession] = React.useState(initialSession);
    const [selectedProject, setSelectedProject] = React.useState(null);
    const [projectChatOpen, setProjectChatOpen] = React.useState(false);
    const [conversationId, setConversationId] = React.useState(initialConvId);
    const [conversationList, setConversationList] = React.useState([
      { id: "conv-crash", title: "Conv Crash", cowriter_layout: baseLayout },
      { id: "conv-multi", title: "Conv Multi", cowriter_layout: baseLayout },
      { id: "conv-merge-fail", title: "Conv Merge Fail", cowriter_layout: baseLayout },
      { id: "conv-send-prune", title: "Conv Send Prune", cowriter_layout: baseLayout },
      { id: "conv-legacy-ls", title: "Conv Legacy LS", cowriter_layout: baseLayout },
      { id: "conv-lock", title: "Conv Lock", cowriter_layout: baseLayout },
      { id: "conv-shared-id", title: "Conv Shared", cowriter_layout: baseLayout },
      { id: "conv-b1-swap", title: "Conv B1 Swap", cowriter_layout: baseLayout },
      { id: "conv-b1-crash", title: "Conv B1 Crash", cowriter_layout: baseLayout },
      { id: "conv-b4-lock", title: "Conv B4 Lock", cowriter_layout: baseLayout },
      { id: "conv-b4-merge", title: "Conv B4 Merge", cowriter_layout: baseLayout },
      { id: "conv-b4-concurrent", title: "Conv B4 Concurrent", cowriter_layout: baseLayout },
      { id: "conv-armed-reset", title: "Conv Armed Reset", cowriter_layout: baseLayout },
      { id: "conv-b4-unlocked-keep", title: "Conv B4 Unlocked Keep", cowriter_layout: baseLayout },
      { id: "conv-b4-enc-locked", title: "Conv B4 Enc Locked", cowriter_layout: baseLayout },
      { id: "conv-b5-dual", title: "Conv B5 Dual", cowriter_layout: baseLayout },
      { id: "conv-b5-text-att", title: "Conv B5 Text+Att", cowriter_layout: baseLayout },
      { id: "conv-reg1-direct", title: "Conv REG1 Direct", cowriter_layout: baseLayout },
      { id: "conv-reg1-stream", title: "Conv REG1 Stream", cowriter_layout: baseLayout },
      { id: "conv-e2-dual-prune-fail", title: "Conv E2 Dual Prune Fail", cowriter_layout: baseLayout },
      { id: "conv-b5-merge-idem", title: "Conv B5 Merge Idem", cowriter_layout: baseLayout },
    ]);
    const openOrSelectConversation = React.useCallback((id) => {
      if (!id) return;
      setConversationId(id);
      setConversationList((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { id, title: `Conv ${id}` }]));
    }, []);
    ctrl = {
      setCurSession,
      setSelectedProject,
      setProjectChatOpen,
      setConversationId,
    };
    return React.createElement(ChatTab, {
      hidden: false,
      session: curSession,
      coreApi: dom.window.flopsCore,
      conversationList,
      conversationId,
      selectConversation: setConversationId,
      openOrSelectConversation,
      selectedProject,
      setSelectedProject,
      projectChatOpen,
      setProjectChatOpen,
      localDeviceId: "dev1",
      historyList: STABLE_EMPTY_ARR,
      archivedIds: STABLE_EMPTY_SET,
      unconfirmedArchiveIds: STABLE_EMPTY_SET,
      panelStreamingById: STABLE_EMPTY_OBJ,
      panelUnreadById: STABLE_EMPTY_OBJ,
      panelAwaitingUserById: STABLE_EMPTY_OBJ,
      manualUnreadHoldById: STABLE_EMPTY_OBJ,
      panelRunningTasksById: STABLE_EMPTY_OBJ,
      effectiveModelOptions: STABLE_EMPTY_ARR,
      agentPickerOptions: STABLE_EMPTY_ARR,
    });
  }

  let root = createRoot(dom.window.document.getElementById("root"));
  const getComposerRefIn = (selector) => {
    const el = dom.window.document.querySelector(`${selector} [data-testid="real-slate-pill"]`);
    return el ? mountedRealComposers.get(el) : null;
  };

  try {
    // ── P1-1: Immediate crash-safe disk persistence AT conflict time (NO unmount!) + ZERO new localStorage plaintext ──
    await act(async () => { root.render(React.createElement(P1P2Shell, { initialConvId: "conv-crash" })); });
    await flush(80);
    const tabCrashRef = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-crash`,
      JSON.stringify({ convs: [{ id: "conv-crash", title: "Conv Crash" }], activeId: "conv-crash" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-crash", name: "Proj Crash" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(80);
    const dockCrashRef = getComposerRefIn(".project-chat-dock");
    await act(async () => {
      tabCrashRef.current.setPlainText("Crash Alpha before SIGKILL");
      dockCrashRef.current.setPlainText("Crash Beta before SIGKILL");
    });
    // Wait >600ms so conflict fires WHILE BOTH ARE STILL MOUNTED (NO unmount!)
    await flush(720);
    assert.equal(
      dom.window.localStorage.getItem("flops_composer_draft_conflict_v1:conv-crash"),
      null,
      "P2-1: ZERO new plaintext written to localStorage!",
    );
    const crashDiskEnv = realSettings.readComposerDraft(getConflictBackupDiskKey("conv-crash", scopeA));
    assert.equal(crashDiskEnv?.conflictBackups, true, "P1-1: conflict backup envelope written immediately to real disk BEFORE unmount");
    const crashDiskTexts = (crashDiskEnv?.entries || []).map((e) => extractDraftText(e.value));
    assert.ok(
      crashDiskTexts.includes("Crash Alpha before SIGKILL") && crashDiskTexts.includes("Crash Beta before SIGKILL"),
      `P1-1: BOTH conflicting drafts already durable on real disk prior to crash (got ${JSON.stringify(crashDiskTexts)})`,
    );

    // Simulate HARD CRASH (SIGKILL): abandon old container WITHOUT calling root.unmount(), wipe memory, mount fresh root!
    resetComposerDraftCoordinatorForTests();
    const crashRecoveryDiv = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(crashRecoveryDiv);
    const recoveryRoot = createRoot(crashRecoveryDiv);
    await act(async () => { recoveryRoot.render(React.createElement(P1P2Shell, { initialConvId: "conv-crash" })); });
    await flush(120);
    const recoveredPill = crashRecoveryDiv.querySelector('.chat-panel-layer.is-active [data-testid="real-slate-pill"]');
    const recoveredRef = mountedRealComposers.get(recoveredPill);
    const recoveredPreview = crashRecoveryDiv.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]');
    assert.ok(recoveredPreview, "P1-1: post-crash recovery restores conflict banner from real disk");
    const recoveredCombined = `${recoveredRef?.current?.getText()} || ${recoveredPreview.textContent}`;
    assert.ok(
      recoveredCombined.includes("Crash Alpha before SIGKILL") && recoveredCombined.includes("Crash Beta before SIGKILL"),
      `P1-1: BOTH drafts survive hard crash with zero unmount cleanup (got ${recoveredCombined})`,
    );
    await act(async () => { recoveryRoot.unmount(); });
    crashRecoveryDiv.remove();
    // Clean up old abandoned root cleanly for remaining tests
    await act(async () => { root.unmount(); });
    resetComposerDraftCoordinatorForTests();
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => { root.render(React.createElement(P1P2Shell, { initialConvId: "conv-multi" })); });
    await flush(80);

    // ── P1-2: Unlimited multi-draft conflict list (7+ distinct drafts > old 5 cap, ZERO truncation!) + round-robin swap + merge all ──
    const multiItems = Array.from({ length: 6 }, (_, i) => ({
      value: makeDraftObj(`Multi conflict copy #${i + 1}`),
      updatedAt: Date.now() + i,
      sourceLabel: `视图 ${i + 1}`,
    }));
    const multiStashRes = await stashComposerDraftConflictBackups({
      conversationId: "conv-multi",
      accountScope: scopeA,
      items: multiItems,
      coreApi: dom.window.flopsCore,
    });
    assert.equal(multiStashRes.ok, true);
    assert.equal(multiStashRes.entries.length, 6, "P1-2: ALL 6 distinct conflict entries retained with ZERO 5-entry truncation!");
    const tabMultiRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { tabMultiRef.current.setPlainText("Multi conflict copy #7 (editor)"); });
    // Now add 7th entry via swap (must NOT overwrite any of #1..#6!)
    await flush(40);
    const swapMultiBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-swap"]');
    assert.ok(swapMultiBtn);
    await act(async () => { swapMultiBtn.click(); });
    await flush(80);
    const multiDiskAfterSwap = realSettings.readComposerDraft(getConflictBackupDiskKey("conv-multi", scopeA));
    assert.equal(multiDiskAfterSwap?.entries?.length, 7, "P1-2: ALL 7 distinct drafts preserved on disk after swap (ZERO eviction!)");
    const firstSwapped = tabMultiRef.current.getText();
    await act(async () => { swapMultiBtn.click(); });
    await flush(80);
    const secondSwapped = tabMultiRef.current.getText();
    assert.notEqual(secondSwapped, firstSwapped, "P1-2: repeated swap cycles round-robin across 3+ drafts");
    // Merge all 7 drafts cleanly
    const mergeAllBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]');
    assert.ok(mergeAllBtn && mergeAllBtn.textContent.includes("合并全部草稿"));
    await act(async () => { mergeAllBtn.click(); });
    await flush(100);
    const mergedAllText = tabMultiRef.current.getText();
    for (let i = 1; i <= 7; i += 1) {
      assert.ok(mergedAllText.includes(`copy #${i}`), `P1-2: merged draft retains copy #${i}`);
    }
    assert.equal(realSettings.readComposerDraft(getConflictBackupDiskKey("conv-multi", scopeA)), null);

    // ── P1-3 #1 & #2: Epoch anti-zombie (stale load MUST NOT resurrect cleared backup) & clear io-error MUST NOT drop memory entries ──
    await stashComposerDraftConflictBackups({
      conversationId: "conv-epoch",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("Epoch draft"), sourceLabel: "Dock" }],
      coreApi: dom.window.flopsCore,
    });
    // Fail clear under real OS EISDIR -> memory entries MUST stay intact and ok=false!
    useIoErrorDisk = true;
    const failedClear = await clearComposerDraftConflictBackup("conv-epoch", dom.window.flopsCore, scopeA);
    useIoErrorDisk = false;
    assert.equal(failedClear.ok, false, "P1-3 #1: clear under real OS EISDIR MUST NOT swallow error");
    assert.equal(getComposerDraftConflictBackups("conv-epoch", scopeA).length, 1, "P1-3 #1: failed clear preserves in-memory backup so it cannot be silently lost or zombie-resurrected");

    // Now test load-vs-clear epoch race: pause load read, clear in-between, release stale read!
    let releaseStaleRead = null;
    let staleReadPaused = false;
    beforeReadHook = async (key) => {
      if (key === getConflictBackupDiskKey("conv-epoch", scopeA) && !staleReadPaused) {
        staleReadPaused = true;
        await new Promise((r) => { releaseStaleRead = r; });
      }
    };
    const staleLoadP = loadComposerDraftConflictBackups("conv-epoch", dom.window.flopsCore, scopeA);
    await flush(30);
    // Clear while staleLoadP is queued/in-flight (run clear directly via remove after releasing or verify epoch)
    const clearDuringLoadP = clearComposerDraftConflictBackup("conv-epoch", dom.window.flopsCore, scopeA);
    if (releaseStaleRead) releaseStaleRead();
    beforeReadHook = null;
    await Promise.all([staleLoadP, clearDuringLoadP]);
    assert.equal(getComposerDraftConflictBackups("conv-epoch", scopeA).length, 0, "P1-3 #2: serialized + epoch-guarded clear wins and stale load does NOT resurrect backup");

    // ── P1-3 #3: Merge failure (real OS EISDIR) MUST NOT mutate editor -> retry merges ONCE without double-appending! ──
    await act(async () => { ctrl.setConversationId("conv-merge-fail"); });
    await flush(80);
    const tabMergeFailRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { tabMergeFailRef.current.setPlainText("Original editor A"); });
    await stashComposerDraftConflictBackups({
      conversationId: "conv-merge-fail",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("Backup copy B"), sourceLabel: "Dock" }],
      coreApi: dom.window.flopsCore,
    });
    await flush(50);
    useIoErrorDisk = true;
    const mergeFailBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]');
    assert.ok(mergeFailBtn);
    await act(async () => { mergeFailBtn.click(); });
    await flush(80);
    assert.equal(tabMergeFailRef.current.getText(), "Original editor A", "P1-3 #3: failed merge MUST NOT pre-mutate editor!");
    useIoErrorDisk = false;
    const mergeRetryBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]');
    await act(async () => { mergeRetryBtn.click(); });
    await flush(100);
    const mergedOnce = tabMergeFailRef.current.getText();
    assert.equal(mergedOnce.split("Backup copy B").length - 1, 1, `P1-3 #3: retry merge MUST NOT double-append (got: ${mergedOnce})`);
    assert.ok(mergedOnce.includes("Original editor A"));

    // ── P1-3 #4: Clear-to-empty (e.g. after sending Draft A) prunes ONLY matching A, keeping distinct unsent B! ──
    await act(async () => { ctrl.setConversationId("conv-send-prune"); });
    await flush(80);
    const tabPruneRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { tabPruneRef.current.setPlainText("Sent draft A"); });
    await stashComposerDraftConflictBackups({
      conversationId: "conv-send-prune",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("Sent draft A"), sourceLabel: "主对话窗口" },
        { value: makeDraftObj("Distinct unsent B"), sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(50);
    // Simulate send clearing editor to empty
    await act(async () => { tabPruneRef.current.clear(); });
    await flush(100);
    const afterPruneBackups = getComposerDraftConflictBackups("conv-send-prune", scopeA).map((b) => extractDraftText(b.value));
    assert.deepEqual(afterPruneBackups, ["Distinct unsent B"], "P1-3 #4: clearing sent Draft A pruned ONLY matching A and preserved distinct unsent B!");

    // ── P2-1 Part 1: Verified-owner legacy localStorage preservation on disk io-error vs verified migration on healthy disk ──
    const legacyLsKey = "flops_composer_draft_conflict_v1:conv-legacy-ls";
    dom.window.localStorage.setItem(
      legacyLsKey,
      JSON.stringify({ accountScope: scopeA, value: makeDraftObj("Precious legacy LS draft"), sourceLabel: "旧版" }),
    );
    // Disk fails during migration -> MUST NOT delete legacy localStorage!
    useIoErrorDisk = true;
    const failedMig = await loadComposerDraftConflictBackups("conv-legacy-ls", dom.window.flopsCore, scopeA);
    useIoErrorDisk = false;
    assert.equal(failedMig.ok, false, "P2-1: failed legacy LS migration reports error");
    assert.ok(dom.window.localStorage.getItem(legacyLsKey), "P2-1: MUST NEVER delete pre-existing localStorage backup when durable disk write fails!");
    // Disk healthy -> migrates to real disk and ONLY THEN removes legacy localStorage!
    const okMig = await loadComposerDraftConflictBackups("conv-legacy-ls", dom.window.flopsCore, scopeA);
    assert.equal(okMig.ok, true);
    assert.equal(dom.window.localStorage.getItem(legacyLsKey), null, "P2-1: legacy LS removed ONLY after verified durable disk persistence");
    const migratedDiskEnv = realSettings.readComposerDraft(getConflictBackupDiskKey("conv-legacy-ls", scopeA));
    assert.ok(migratedDiskEnv?.entries?.some((e) => extractDraftText(e.value) === "Precious legacy LS draft"));

    // ── P2-1 Part 2: Lock-screen hides preview & scrubs memory; Logout + Multi-account isolation preserves unverified legacy LS ──
    await act(async () => { ctrl.setConversationId("conv-lock"); });
    await flush(80);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-lock",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("TOP_SECRET_ENCRYPTED_PREVIEW"), sourceLabel: "加密对话" }],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    assert.ok(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]')?.textContent.includes("TOP_SECRET_ENCRYPTED_PREVIEW"),
      "Pre-lock: preview visible while unlocked",
    );
    // Trigger lock (`k_user_base64: "mock-k-user" -> ""` triggers real scrubProtectedMemoryState("lock"))!
    await act(async () => { ctrl.setCurSession(sessionALocked); });
    await flush(60);
    assert.equal(
      Boolean(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]')),
      false,
      "P2-1: lock screen MUST completely hide conflict banner & plaintext preview!",
    );
    assert.equal(getComposerDraftConflictBackups("conv-lock", scopeA).length, 0, "P2-1: in-memory backups scrubbed on lock");
    assert.ok(
      realSettings.readComposerDraft(getConflictBackupDiskKey("conv-lock", scopeA))?.entries?.length === 1,
      "P2-1: lock scrub does NOT delete persisted disk backup",
    );

    // Multi-account isolation + Logout must NOT delete unverified legacy localStorage!
    const unverifiedLegacyLsKey = "flops_composer_draft_conflict_v1:conv-unverified-keep";
    dom.window.localStorage.setItem(unverifiedLegacyLsKey, JSON.stringify({ value: makeDraftObj("Do not delete on logout") }));
    await stashComposerDraftConflictBackups({
      conversationId: "conv-shared-id",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("User A secret draft on shared id"), sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    // Simulate logout -> scrub coordinator memory -> login as User B on SAME conversation id!
    scrubComposerDraftCoordinatorMemory();
    assert.ok(
      dom.window.localStorage.getItem(unverifiedLegacyLsKey),
      "P2-1: logout MUST NOT blindly delete unverified pre-existing localStorage conflict backup!",
    );
    await act(async () => {
      ctrl.setCurSession(sessionB);
      ctrl.setConversationId("conv-shared-id");
    });
    await flush(100);
    assert.equal(getComposerDraftConflictBackups("conv-shared-id", scopeB).length, 0, "P2-1: User B sees ZERO conflict backups from User A");
    assert.equal(
      Boolean(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]')),
      false,
      "P2-1: User B UI shows ZERO leak of User A conflict draft!",
    );

    // ══════════════════════════════════════════════════════════════════════════════
    // ── B1 / B2 / B3 / B4 + Armed-Confirm + Old-Main + Cross-Renderer Regressions ──
    // ══════════════════════════════════════════════════════════════════════════════

    // ── B2-a: Unscoped (unknown-owner) legacy disk & localStorage backups MUST stay untouched by ALL accounts! ──
    const unscopedDiskKey = getLegacyConflictBackupDiskKey("conv-b2-unknown");
    const unscopedDiskVal = { value: makeDraftObj("UNKNOWN_OWNER_DISK_DRAFT"), sourceLabel: "旧版磁盘" };
    realSettings.writeComposerDraftDetailed(unscopedDiskKey, unscopedDiskVal, Date.now() + 50);
    const unscopedLsKey = "flops_composer_draft_conflict_v1:conv-b2-unknown";
    const unscopedLsRaw = JSON.stringify({ value: makeDraftObj("UNKNOWN_OWNER_LS_DRAFT"), sourceLabel: "旧版LS" });
    dom.window.localStorage.setItem(unscopedLsKey, unscopedLsRaw);

    const loadUnknownA = await loadComposerDraftConflictBackups("conv-b2-unknown", dom.window.flopsCore, scopeA);
    assert.equal(loadUnknownA.ok, true);
    assert.equal(loadUnknownA.entries.length, 0, "B2: User A MUST NOT claim unknown-owner legacy backups");
    const loadUnknownB = await loadComposerDraftConflictBackups("conv-b2-unknown", dom.window.flopsCore, scopeB);
    assert.equal(loadUnknownB.ok, true);
    assert.equal(loadUnknownB.entries.length, 0, "B2: User B MUST NOT claim unknown-owner legacy backups");
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b2-unknown",
      accountScope: scopeB,
      items: [{ value: makeDraftObj("User B own draft"), sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    const clearBUnknown = await clearComposerDraftConflictBackup("conv-b2-unknown", dom.window.flopsCore, scopeB);
    assert.equal(clearBUnknown.ok, true);
    assert.deepEqual(
      realSettings.readComposerDraft(unscopedDiskKey),
      unscopedDiskVal,
      "B2: unknown-owner legacy disk backup MUST stay untouched after another account clears same cid!",
    );
    assert.equal(
      dom.window.localStorage.getItem(unscopedLsKey),
      unscopedLsRaw,
      "B2: unknown-owner legacy localStorage backup MUST stay untouched after another account clears same cid!",
    );

    // ── B2-b: Scoped legacy LS requires matching owner AND real core writer (missing writer MUST NOT delete!) ──
    const scopedLsKey = "flops_composer_draft_conflict_v1:conv-b2-scoped";
    const scopedLsRaw = JSON.stringify({
      accountScope: scopeA,
      value: makeDraftObj("VERIFIED_OWNER_A_LS"),
      sourceLabel: "旧版",
    });
    dom.window.localStorage.setItem(scopedLsKey, scopedLsRaw);
    const loadScopedB = await loadComposerDraftConflictBackups("conv-b2-scoped", dom.window.flopsCore, scopeB);
    assert.equal(loadScopedB.entries.length, 0, "B2: User B cannot claim User A's scoped legacy LS");
    assert.equal(dom.window.localStorage.getItem(scopedLsKey), scopedLsRaw);
    const readOnlyCoreApi = {
      getComposerDraft: dom.window.flopsCore.getComposerDraft,
      getComposerDraftMeta: dom.window.flopsCore.getComposerDraftMeta,
    };
    const loadNoWriter = await loadComposerDraftConflictBackups("conv-b2-scoped", readOnlyCoreApi, scopeA);
    assert.equal(loadNoWriter.ok, false, "B2: missing coreApi write functions MUST fail migration");
    assert.equal(loadNoWriter.reason, "draft-flush-unavailable");
    assert.equal(
      dom.window.localStorage.getItem(scopedLsKey),
      scopedLsRaw,
      "B2: legacy LS MUST NOT be deleted when coreApi lacks write methods!",
    );
    const loadScopedAOk = await loadComposerDraftConflictBackups("conv-b2-scoped", dom.window.flopsCore, scopeA);
    assert.equal(loadScopedAOk.ok, true);
    assert.equal(dom.window.localStorage.getItem(scopedLsKey), null);

    // ── B3-a: Disk `get` failure during stash MUST fail closed and preserve existing disk backups ──
    const b3ReadFailKey = getConflictBackupDiskKey("conv-b3-readfail", scopeA);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b3-readfail",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("EXISTING_DISK_KEEP_B3"), sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    scrubComposerDraftCoordinatorMemory(scopeA);
    useAtomicMain = false;
    failDiskReadKey = b3ReadFailKey;
    const failedReadStash = await stashComposerDraftConflictBackups({
      conversationId: "conv-b3-readfail",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("NEW_WHILE_READ_FAILS"), sourceLabel: "项目侧边对话" }],
      coreApi: dom.window.flopsCore,
    });
    failDiskReadKey = null;
    assert.equal(failedReadStash.ok, false, "B3: fallback stash MUST fail when disk get fails");
    assert.deepEqual(
      realSettings.readComposerDraft(b3ReadFailKey)?.entries?.map((e) => extractDraftText(e.value)),
      ["EXISTING_DISK_KEEP_B3"],
      "B3: failed disk get MUST NOT overwrite existing disk backups with empty+incoming!",
    );

    // ── B3-b: Post-lock-scrub partial `remove` MUST read disk and preserve remaining entries (fallback AND atomic) ──
    useAtomicMain = true;
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b3-lockrem",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("KEEP_DISK_A_POST_LOCK"), sourceLabel: "主对话窗口" },
        { value: makeDraftObj("REMOVE_ONLY_B_POST_LOCK"), sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    const keyRemB3 = JSON.stringify(makeDraftObj("REMOVE_ONLY_B_POST_LOCK"));
    scrubComposerDraftCoordinatorMemory(scopeA);
    useAtomicMain = false;
    const remPostLock = await removeComposerDraftConflictBackups({
      conversationId: "conv-b3-lockrem",
      accountScope: scopeA,
      snapshotKeys: [keyRemB3],
      coreApi: dom.window.flopsCore,
    });
    assert.equal(remPostLock.ok, true);
    assert.deepEqual(
      realSettings.readComposerDraft(getConflictBackupDiskKey("conv-b3-lockrem", scopeA))?.entries?.map((e) => extractDraftText(e.value)),
      ["KEEP_DISK_A_POST_LOCK"],
      "B3: partial remove after lock-scrub MUST preserve remaining disk entries!",
    );

    // ── B3-c: Old main-process boolean `setComposerDraft` returning `false` MUST fail (NEVER treated as ok!) ──
    useOldMainBooleanOnly = true;
    failBackupWriteOnly = true;
    const oldBoolStashFail = await stashComposerDraftConflictBackups({
      conversationId: "conv-b3-oldbool",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("OLD_BOOL_DRAFT"), sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    assert.equal(oldBoolStashFail.ok, false, "B3: legacy boolean false MUST fail stash");
    failBackupWriteOnly = false;
    const oldBoolStashOk = await stashComposerDraftConflictBackups({
      conversationId: "conv-b3-oldbool",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("OLD_BOOL_DRAFT"), sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    assert.equal(oldBoolStashOk.ok, true);
    failBackupWriteOnly = true;
    const oldBoolClearFail = await clearComposerDraftConflictBackup("conv-b3-oldbool", dom.window.flopsCore, scopeA);
    assert.equal(oldBoolClearFail.ok, false, "B3: legacy boolean false MUST fail clear and retain backup");
    assert.equal(getComposerDraftConflictBackups("conv-b3-oldbool", scopeA).length, 1);
    failBackupWriteOnly = false;
    useOldMainBooleanOnly = false;
    useAtomicMain = true;

    // ── B3-d: Cross-renderer concurrent read-modify-write (two independent renderer module instances on same real disk!) ──
    const peerRendererBridgeMod = { exports: {} };
    new Function("require", "module", "exports", compileFile("src/lib/cobrowserShowDocBridge.js"))(
      (id) => require(id),
      peerRendererBridgeMod,
      peerRendererBridgeMod.exports,
    );
    peerRendererBridgeMod.exports.resetComposerDraftCoordinatorForTests();
    const peerCoreApi = makeWiredCoreApi();
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b3-crossproc",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("INITIAL_OLD_XPROC"), sourceLabel: "窗口1" }],
      coreApi: dom.window.flopsCore,
    });
    await Promise.all([
      stashComposerDraftConflictBackups({
        conversationId: "conv-b3-crossproc",
        accountScope: scopeA,
        items: [{ value: makeDraftObj("FROM_RENDERER_1"), sourceLabel: "窗口1" }],
        coreApi: dom.window.flopsCore,
      }),
      peerRendererBridgeMod.exports.stashComposerDraftConflictBackups({
        conversationId: "conv-b3-crossproc",
        accountScope: scopeA,
        items: [{ value: makeDraftObj("FROM_RENDERER_2"), sourceLabel: "窗口2" }],
        coreApi: peerCoreApi,
      }),
    ]);
    await removeComposerDraftConflictBackups({
      conversationId: "conv-b3-crossproc",
      accountScope: scopeA,
      snapshotKeys: [JSON.stringify(makeDraftObj("INITIAL_OLD_XPROC"))],
      coreApi: dom.window.flopsCore,
    });
    await peerRendererBridgeMod.exports.stashComposerDraftConflictBackups({
      conversationId: "conv-b3-crossproc",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("FROM_RENDERER_2_LATER"), sourceLabel: "窗口2" }],
      coreApi: peerCoreApi,
    });
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-b3-crossproc", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value))
        .sort(),
      ["FROM_RENDERER_1", "FROM_RENDERER_2", "FROM_RENDERER_2_LATER"],
      "B3: cross-renderer atomic mutations preserve all concurrent stashes AND never resurrect deleted entries!",
    );

    // Switch back to User A for real UI regressions B1, B4, and Armed-Confirm!
    await act(async () => {
      ctrl.setCurSession(sessionA);
      ctrl.setConversationId("conv-b1-swap");
    });
    await flush(120);

    // ── B1-a: Swap A -> B and send B immediately WITHOUT editing -> MUST prune B and PRESERVE unsent A! ──
    const b1SwapRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { b1SwapRef.current.setPlainText("UNSENT_SWAP_A"); });
    await flush(50);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b1-swap",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("UNSENT_SWAP_A"), updatedAt: Date.now() + 20, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("SWAPPED_DIRECT_SEND_B"), updatedAt: Date.now() + 10, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    const b1SwapBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-swap"]');
    assert.ok(b1SwapBtn, "B1-a: swap button rendered");
    await act(async () => { b1SwapBtn.click(); });
    await flush(80);
    assert.equal(b1SwapRef.current.getText(), "SWAPPED_DIRECT_SEND_B", "B1-a: editor swapped to B");
    // Direct send (clear) WITHOUT typing a single character!
    await act(async () => { b1SwapRef.current.clear(); });
    await flush(120);
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-b1-swap", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["UNSENT_SWAP_A"],
      "B1-a: direct send after swap MUST prune sent B and PRESERVE unsent A!",
    );
    assert.ok(
      dom.window.document
        .querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]')
        ?.textContent.includes("UNSENT_SWAP_A"),
      "B1-a: conflict warning stays visible showing remaining unsent A!",
    );

    // ── B1-b: Crash recovery (primary empty, backups [CrashA, CrashB] on disk) -> direct send B WITHOUT editing! ──
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b1-crash",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("CRASH_UNSENT_A"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("CRASH_DIRECT_SEND_B"), updatedAt: Date.now() + 50, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    scrubComposerDraftCoordinatorMemory(scopeA);
    await act(async () => { ctrl.setConversationId("conv-b1-crash"); });
    await flush(150);
    const b1CrashRef = getComposerRefIn(".chat-panel-layer.is-active");
    assert.equal(b1CrashRef.current.getText(), "CRASH_DIRECT_SEND_B", "B1-b: crash recovery auto-loaded latest backup B");
    await act(async () => { b1CrashRef.current.clear(); });
    await flush(120);
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-b1-crash", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["CRASH_UNSENT_A"],
      "B1-b: direct send after crash recovery MUST prune sent B and PRESERVE unsent A!",
    );

    // ── B4-a: Same-account Lock -> Unlock MUST restore conflict backups in memory & UI! ──
    await act(async () => { ctrl.setConversationId("conv-b4-lock"); });
    await flush(100);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b4-lock",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("LOCK_RESTORE_A"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("LOCK_RESTORE_B"), updatedAt: Date.now() + 20, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    assert.ok(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'));
    await act(async () => { ctrl.setCurSession(sessionALocked); });
    await flush(80);
    assert.equal(Boolean(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]')), false);
    assert.equal(getComposerDraftConflictBackups("conv-b4-lock", scopeA).length, 0);
    // Unlock same account A!
    await act(async () => { ctrl.setCurSession(sessionA); });
    await flush(150);
    assert.equal(
      getComposerDraftConflictBackups("conv-b4-lock", scopeA).length,
      2,
      "B4-a: same-account unlock MUST reload conflict backups from disk!",
    );
    assert.ok(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]'),
      "B4-a: conflict banner MUST reappear after same-account unlock!",
    );

    // ── B4-b: Merge primary write succeeds, backup clear fails -> retry cleans backups WITHOUT double-appending! ──
    await act(async () => { ctrl.setConversationId("conv-b4-merge"); });
    await flush(100);
    const b4MergeRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { b4MergeRef.current.setPlainText("MERGE_PART_ONE"); });
    await flush(50);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b4-merge",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("MERGE_PART_ONE"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("MERGE_PART_TWO"), updatedAt: Date.now() + 20, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    failBackupWriteOnly = true;
    await act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]').click();
    });
    await flush(100);
    assert.equal(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]')?.getAttribute("data-reason"),
      "draft-io-error",
      "B4-b: failed backup clear reports draft-io-error",
    );
    failBackupWriteOnly = false;
    await act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]').click();
    });
    await flush(100);
    const b4MergedText = b4MergeRef.current.getText();
    assert.equal(b4MergedText.split("MERGE_PART_ONE").length - 1, 1, "B4-b: retry MUST NOT double-append MERGE_PART_ONE!");
    assert.equal(b4MergedText.split("MERGE_PART_TWO").length - 1, 1, "B4-b: retry MUST NOT double-append MERGE_PART_TWO!");
    assert.equal(realSettings.readComposerDraft(getConflictBackupDiskKey("conv-b4-merge", scopeA)), null);
    assert.equal(Boolean(dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning"]')), false);

    // ── B4-c: Async merge failure during concurrent edit NEVER rolls back stamp or loses new edit! ──
    await act(async () => { ctrl.setConversationId("conv-b4-concurrent"); });
    await flush(100);
    const b4ConcRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { b4ConcRef.current.setPlainText("BASE_BEFORE_MERGE"); });
    await flush(50);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b4-concurrent",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("BASE_BEFORE_MERGE"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("OTHER_FOR_MERGE"), updatedAt: Date.now() + 20, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    let releaseConcFail;
    failPrimaryWriteOnce = { promise: new Promise((r) => { releaseConcFail = r; }), mode: "fail" };
    const concClickP = act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]').click();
      await flush(10);
    });
    await flush(25);
    await act(async () => {
      b4ConcRef.current.setPlainText("CONCURRENT_EDIT_KEEP_ME");
    });
    await flush(20);
    releaseConcFail();
    await concClickP;
    await flush(750);
    assert.equal(b4ConcRef.current.getText(), "CONCURRENT_EDIT_KEEP_ME", "B4-c: concurrent edit kept in editor after async merge failure");
    assert.equal(
      extractDraftText(realSettings.readComposerDraft("conv-b4-concurrent")),
      "CONCURRENT_EDIT_KEEP_ME",
      "B4-c: async merge failure MUST NOT roll back draftChangedAtRef — concurrent edit flushes cleanly to disk!",
    );

    // ── B4-c Part 2: Async merge SUCCESS while user concurrently edits MUST NOT overwrite editor with stale mergedDraft ──
    let releaseConcOk;
    failPrimaryWriteOnce = { promise: new Promise((r) => { releaseConcOk = r; }), mode: "ok" };
    const concOkClickP = act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]').click();
      await flush(10);
    });
    await flush(25);
    await act(async () => {
      b4ConcRef.current.setPlainText("TYPED_WHILE_MERGE_SUCCEEDED");
    });
    await flush(20);
    releaseConcOk();
    await concOkClickP;
    await flush(120);
    assert.equal(
      b4ConcRef.current.getText(),
      "TYPED_WHILE_MERGE_SUCCEEDED",
      "B4-c: async merge success MUST NOT overwrite user's newer concurrent edit in editor!",
    );

    // ── Armed 2-step discard confirmation MUST reset when a new unseen conflict arrives! ──
    await act(async () => { ctrl.setConversationId("conv-armed-reset"); });
    await flush(100);
    const armedRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { armedRef.current.setPlainText("ARM_CURRENT_A"); });
    await flush(50);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-armed-reset",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("ARM_CURRENT_A"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("ARM_SEEN_B"), updatedAt: Date.now() + 20, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    await act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-action"]').click();
    });
    await flush(40);
    assert.equal(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-action"]')?.getAttribute("data-confirm-step"),
      "armed",
      "Armed-confirm: 1st click arms discard",
    );
    // New unseen conflict C arrives while armed!
    await stashComposerDraftConflictBackups({
      conversationId: "conv-armed-reset",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("ARM_UNSEEN_C"), updatedAt: Date.now() + 30, sourceLabel: "新窗口" }],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    assert.equal(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-action"]')?.getAttribute("data-confirm-step"),
      "idle",
      "Armed-confirm: unseen new conflict C MUST immediately reset armed confirmation to idle!",
    );
    // Clicking once now only re-arms; unseen C is NOT deleted!
    await act(async () => {
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-action"]').click();
    });
    await flush(60);
    assert.equal(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-warning-action"]')?.getAttribute("data-confirm-step"),
      "armed",
    );
    assert.equal(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-armed-reset", scopeA))
        ?.entries?.some((e) => extractDraftText(e.value) === "ARM_UNSEEN_C"),
      true,
      "Armed-confirm: unseen conflict C MUST NOT be deleted by single click!",
    );

    // ── B-4 Real UI: Single-conversation `receiptAccess.locked` MUST NOT scrub another unlocked conversation of same account! ──
    await act(async () => { ctrl.setConversationId("conv-b4-unlocked-keep"); });
    await flush(100);
    failBackupWriteOnly = true;
    const unpResB4 = await stashComposerDraftConflictBackups({
      conversationId: "conv-b4-unlocked-keep",
      accountScope: scopeA,
      items: [{ value: makeDraftObj("UNLOCKED_CONV_A_KEEP_ME"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    failBackupWriteOnly = false;
    assert.equal(unpResB4.ok, false);
    // Open single encrypted locked conversation `conv-b4-enc-locked` (receiptAccess.locked = true, session k_user still unlocked!)
    await act(async () => { ctrl.setConversationId("conv-b4-enc-locked"); });
    await flush(120);
    assert.deepEqual(
      getComposerDraftConflictBackups("conv-b4-unlocked-keep", scopeA).map((b) => extractDraftText(b.value)),
      ["UNLOCKED_CONV_A_KEEP_ME"],
      "B-4 Real UI: opening single locked conv B MUST NOT wipe unlocked conv A's coordinator memory/unpersisted backup!",
    );

    // ── B-5 Path 1 Real UI: Dual-live dirty panels (ChatTab A + ProjectChatDock B) -> direct send A prunes A & preserves B! ──
    await act(async () => { ctrl.setConversationId("conv-b5-dual"); });
    await flush(100);
    const tabB5Ref = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-b5-dual`,
      JSON.stringify({ convs: [{ id: "conv-b5-dual", title: "Conv B5 Dual" }], activeId: "conv-b5-dual" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-b5-dual", name: "Proj B5 Dual" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(100);
    const dockB5Ref = getComposerRefIn(".project-chat-dock");
    assert.notEqual(tabB5Ref, dockB5Ref, "B-5 Path 1 setup: ChatTab and ProjectChatDock hold distinct real composer instances");
    await act(async () => {
      tabB5Ref.current.setPlainText("DUAL_LIVE_SEND_A");
      dockB5Ref.current.setPlainText("DUAL_LIVE_KEEP_B");
    });
    await flush(720); // Conflict persists [A, B]
    const b5BeforeDisk = realSettings.readComposerDraft(getConflictBackupDiskKey("conv-b5-dual", scopeA));
    assert.ok(
      b5BeforeDisk?.entries?.length === 2,
      `B-5 Path 1 setup: conflict persisted [A, B] (got disk=${JSON.stringify(b5BeforeDisk)}, primary=${JSON.stringify(realSettings.readComposerDraft("conv-b5-dual"))}, tab=${tabB5Ref?.current?.getText?.()}, dock=${dockB5Ref?.current?.getText?.()})`,
    );
    // User directly sends/clears A in ChatTab WHILE ProjectChatDock is STILL mounted and dirty with B!
    await act(async () => { tabB5Ref.current.clear(); });
    await flush(150);
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-b5-dual", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["DUAL_LIVE_KEEP_B"],
      "B-5 Path 1: dual-live direct send A MUST prune sent A from disk backups and preserve unsent B!",
    );
    assert.equal(
      realSettings.readComposerDraft("conv-b5-dual"),
      null,
      "B-5 Path 1: primary disk slot cleared so sent A cannot resurrect on reload!",
    );
    assert.equal(
      dockB5Ref.current.getText(),
      "DUAL_LIVE_KEEP_B",
      "B-5 Path 1: dirty ProjectChatDock editor keeps unsent B completely untouched!",
    );
    await act(async () => {
      ctrl.setProjectChatOpen(false);
      ctrl.setSelectedProject(null);
    });
    await flush(80);

    // ── B-5 Path 2 Real UI: Text + ready attachment REAL `handleSendMessage` prunes exact `key(text+att)` backup! ──
    await act(async () => { ctrl.setConversationId("conv-b5-text-att"); });
    await flush(100);
    const b5AttRef = getComposerRefIn(".chat-panel-layer.is-active");
    const readyAtt = {
      id: "att-b5-1",
      status: "ready",
      cosUrl: "https://cdn.isolated.test/b5-shot.png",
      name: "b5-shot.png",
      mimeType: "image/png",
      size: 1024,
    };
    const draftWithAtt = createComposerDraft({
      document: [{ type: "paragraph", children: [{ text: "SEND_TEXT_WITH_ATT" }] }],
      refs: [],
      attachments: [readyAtt],
    });
    await act(async () => {
      b5AttRef.current.setPlainText("SEND_TEXT_WITH_ATT");
      for (const setter of activeAttachmentSetters) setter([readyAtt]);
    });
    await flush(80);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b5-text-att",
      accountScope: scopeA,
      items: [
        { value: draftWithAtt, updatedAt: Date.now() + 20, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("KEEP_UNSENT_OTHER_ATT"), updatedAt: Date.now() + 10, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    const activePillEl = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="real-slate-pill"]');
    const activeSubmit = activePillEl ? mountedRealSubmitters.get(activePillEl) : null;
    assert.equal(typeof activeSubmit, "function", "B-5 Path 2: real handleSendMessage submitter mounted");
    await act(async () => { try { await activeSubmit(); } catch {} });
    await flush(180);
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-b5-text-att", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["KEEP_UNSENT_OTHER_ATT"],
      "B-5 Path 2: real handleSendMessage (text + ready attachment) MUST prune exact key(text+att) and keep unsent backup!",
    );
    await act(async () => {
      for (const setter of activeAttachmentSetters) setter(STABLE_EMPTY_ARR);
    });
    await flush(40);

    // ── REG-1a (P1): Pure-attachment (NO text!) direct `handleSendMessage` clears primary disk + prunes backup, NO reload resurrection! ──
    await act(async () => { ctrl.setConversationId("conv-reg1-direct"); });
    await flush(100);
    const reg1AttDirect = {
      id: "att-reg1-direct",
      status: "ready",
      kind: "image",
      cosUrl: "https://cdn.isolated.test/reg1-direct.png",
      name: "reg1-direct.png",
      mimeType: "image/png",
      size: 2048,
    };
    const reg1DirectDraft = createComposerDraft({
      document: [{ type: "paragraph", children: [{ text: "" }] }],
      refs: [],
      attachments: [reg1AttDirect],
    });
    await act(async () => {
      for (const setter of activeAttachmentSetters) setter([reg1AttDirect]);
    });
    await flush(720); // Wait >600ms so pure-attachment draft persists to primary disk!
    assert.equal(
      realSettings.readComposerDraft("conv-reg1-direct")?.attachments?.length,
      1,
      "REG-1a setup: pure-attachment draft persisted to primary disk before send",
    );
    await stashComposerDraftConflictBackups({
      conversationId: "conv-reg1-direct",
      accountScope: scopeA,
      items: [
        { value: reg1DirectDraft, updatedAt: Date.now() + 20, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("REG1_DIRECT_KEEP_OTHER"), updatedAt: Date.now() + 10, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    const reg1DirectPill = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="real-slate-pill"]');
    const reg1DirectSubmit = reg1DirectPill ? mountedRealSubmitters.get(reg1DirectPill) : null;
    assert.equal(typeof reg1DirectSubmit, "function");
    await act(async () => { try { await reg1DirectSubmit(); } catch {} });
    await flush(160);
    assert.equal(
      realSettings.readComposerDraft("conv-reg1-direct"),
      null,
      "REG-1a: pure-attachment direct send MUST clear primary disk to null so reload never resurrects sent image!",
    );
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-reg1-direct", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["REG1_DIRECT_KEEP_OTHER"],
      "REG-1a: pure-attachment direct send MUST prune sent pure-attachment backup and keep distinct unsent backup!",
    );
    await act(async () => {
      for (const setter of activeAttachmentSetters) setter(STABLE_EMPTY_ARR);
    });
    await flush(40);

    // ── REG-1b / REG-1c / REG-1d: Streaming pure-attachment queue send, live-inject send, AND partial-uploading queue send! ──
    await act(async () => { ctrl.setConversationId("conv-reg1-stream"); });
    await flush(100);
    const streamRef = getComposerRefIn(".chat-panel-layer.is-active");
    // Enter genuine streaming `loading === true` state via real handleSendMessage
    await act(async () => { streamRef.current.setPlainText("START_STREAM_TURN"); });
    await flush(50);
    const streamPillEl = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="real-slate-pill"]');
    const streamSubmit = streamPillEl ? mountedRealSubmitters.get(streamPillEl) : null;
    const streamKeyDown = streamPillEl ? mountedRealKeyDowns.get(streamPillEl) : null;
    assert.equal(typeof streamKeyDown, "function");
    await act(async () => { try { await streamSubmit(); } catch {} });
    await flush(100);

    // REG-1b: Pure-attachment queue send (`Mod+Enter` -> real `enqueueMessage`)!
    const reg1AttQueue = {
      id: "att-reg1-queue",
      status: "ready",
      kind: "image",
      cosUrl: "https://cdn.isolated.test/reg1-queue.png",
      name: "reg1-queue.png",
      mimeType: "image/png",
      size: 1024,
    };
    const reg1QueueDraft = createComposerDraft({
      document: [{ type: "paragraph", children: [{ text: "" }] }],
      refs: [],
      attachments: [reg1AttQueue],
    });
    await act(async () => {
      for (const setter of activeAttachmentSetters) setter([reg1AttQueue]);
    });
    await flush(720);
    assert.equal(realSettings.readComposerDraft("conv-reg1-stream")?.attachments?.length, 1);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-reg1-stream",
      accountScope: scopeA,
      items: [
        { value: reg1QueueDraft, updatedAt: Date.now() + 20, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("REG1_QUEUE_KEEP_OTHER"), updatedAt: Date.now() + 10, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    const enqueueCountBefore = enqueuedPayloads.length;
    await act(async () => {
      streamKeyDown({ key: "Enter", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    });
    await flush(160);
    assert.equal(enqueuedPayloads.length, enqueueCountBefore + 1, "REG-1b: Mod+Enter invoked real enqueueMessage");
    assert.equal(realSettings.readComposerDraft("conv-reg1-stream"), null, "REG-1b: pure-attachment queue send clears primary disk");
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-reg1-stream", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["REG1_QUEUE_KEEP_OTHER"],
      "REG-1b: pure-attachment queue send prunes sent backup and keeps distinct unsent backup!",
    );
    await act(async () => { for (const setter of activeAttachmentSetters) setter(STABLE_EMPTY_ARR); });
    await flush(40);

    // REG-1c: Pure-attachment live-inject send (`Enter` -> real `enqueueAndInject`)!
    const reg1AttInject = {
      id: "att-reg1-inject",
      status: "ready",
      kind: "image",
      cosUrl: "https://cdn.isolated.test/reg1-inject.png",
      name: "reg1-inject.png",
      mimeType: "image/png",
      size: 1024,
    };
    const reg1InjectDraft = createComposerDraft({
      document: [{ type: "paragraph", children: [{ text: "" }] }],
      refs: [],
      attachments: [reg1AttInject],
    });
    await act(async () => {
      for (const setter of activeAttachmentSetters) setter([reg1AttInject]);
    });
    await flush(720);
    assert.equal(realSettings.readComposerDraft("conv-reg1-stream")?.attachments?.length, 1);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-reg1-stream",
      accountScope: scopeA,
      items: [{ value: reg1InjectDraft, updatedAt: Date.now() + 30, sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    const injectCountBefore = injectedPayloads.length;
    await act(async () => {
      streamKeyDown({ key: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    });
    await flush(160);
    assert.equal(injectedPayloads.length, injectCountBefore + 1, "REG-1c: Enter invoked real enqueueAndInject");
    assert.equal(realSettings.readComposerDraft("conv-reg1-stream"), null, "REG-1c: pure-attachment live-inject send clears primary disk");
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-reg1-stream", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["REG1_QUEUE_KEEP_OTHER"],
      "REG-1c: pure-attachment live-inject send prunes sent backup and preserves distinct unsent backup!",
    );
    await act(async () => { for (const setter of activeAttachmentSetters) setter(STABLE_EMPTY_ARR); });
    await flush(40);

    // REG-1d: Partial-uploading attachments (`[readyAtt, uploadingAtt]` with empty text -> `enqueueMessage`)!
    // MUST send ONLY `readyAtt`, remove ONLY `readyAtt` from primary disk & pre-send backup, and PRESERVE unsent `uploadingAtt`!
    const reg1PartialReady = {
      id: "att-reg1-partial-ready",
      status: "ready",
      kind: "image",
      cosUrl: "https://cdn.isolated.test/reg1-partial-ready.png",
      name: "partial-ready.png",
      mimeType: "image/png",
      size: 512,
    };
    const reg1PartialUploading = {
      id: "att-reg1-partial-uploading",
      status: "uploading",
      kind: "image",
      cosUrl: null,
      name: "partial-uploading.png",
      mimeType: "image/png",
      size: 4096,
    };
    const reg1PartialPreSendDraft = createComposerDraft({
      document: [{ type: "paragraph", children: [{ text: "" }] }],
      refs: [],
      attachments: [reg1PartialReady, reg1PartialUploading],
    });
    await act(async () => {
      for (const setter of activeAttachmentSetters) setter([reg1PartialReady, reg1PartialUploading]);
    });
    await flush(720);
    assert.equal(realSettings.readComposerDraft("conv-reg1-stream")?.attachments?.length, 2);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-reg1-stream",
      accountScope: scopeA,
      items: [{ value: reg1PartialPreSendDraft, updatedAt: Date.now() + 40, sourceLabel: "主对话窗口" }],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    await act(async () => {
      streamKeyDown({ key: "Enter", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    });
    await flush(180);
    const partialDiskAfter = realSettings.readComposerDraft("conv-reg1-stream");
    assert.deepEqual(
      (partialDiskAfter?.attachments || []).map((a) => a.id),
      ["att-reg1-partial-uploading"],
      "REG-1d: partial-uploading queue send MUST remove sent ready attachment and IMMEDIATELY persist ONLY remaining uploading attachment!",
    );
    assert.deepEqual(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-reg1-stream", scopeA))
        ?.entries?.map((e) => extractDraftText(e.value)),
      ["REG1_QUEUE_KEEP_OTHER"],
      "REG-1d: stale pre-send backup containing already-sent ready attachment pruned while distinct unsent backup preserved!",
    );
    await act(async () => { for (const setter of activeAttachmentSetters) setter(STABLE_EMPTY_ARR); });
    await flush(40);

    // ── E-2: Dual-live direct send where `stashSib` succeeds & `pruneDual` fails -> surfaces draft-io-error and keeps sibling B safe! ──
    await act(async () => { ctrl.setConversationId("conv-e2-dual-prune-fail"); });
    await flush(100);
    const tabE2Ref = getComposerRefIn(".chat-panel-layer.is-active");
    lsStore.set(
      `${localSettingsStub.LS_KEYS.projectChatDockOpenConvsPrefix}proj-e2-dual`,
      JSON.stringify({ convs: [{ id: "conv-e2-dual-prune-fail", title: "Conv E2" }], activeId: "conv-e2-dual-prune-fail" }),
    );
    await act(async () => {
      ctrl.setSelectedProject({ id: "proj-e2-dual", name: "Proj E2" });
      ctrl.setProjectChatOpen(true);
    });
    await flush(100);
    const dockE2Ref = getComposerRefIn(".project-chat-dock");
    await act(async () => {
      tabE2Ref.current.setPlainText("E2_SEND_A");
      dockE2Ref.current.setPlainText("E2_KEEP_B");
    });
    await flush(720);
    failBackupRemoveOnly = true;
    await act(async () => { tabE2Ref.current.clear(); });
    await flush(160);
    failBackupRemoveOnly = false;
    assert.ok(
      realSettings
        .readComposerDraft(getConflictBackupDiskKey("conv-e2-dual-prune-fail", scopeA))
        ?.entries?.some((e) => extractDraftText(e.value) === "E2_KEEP_B"),
      "E-2: unsent sibling B safely persisted on disk when pruneDual fails",
    );
    const e2WarningReasons = Array.from(
      dom.window.document.querySelectorAll('[data-testid="composer-draft-warning"]'),
    ).map((el) => el.getAttribute("data-reason"));
    assert.equal(
      e2WarningReasons.includes("draft-io-error"),
      true,
      `E-2: pruneDual failure MUST surface draft-io-error instead of swallowing error! (got reasons=${JSON.stringify(e2WarningReasons)})`,
    );
    await act(async () => {
      ctrl.setProjectChatOpen(false);
      ctrl.setSelectedProject(null);
    });
    await flush(80);

    // ── Sec #2a & #2b Real UI: Rapid double-click merge (no false re-entry conflict) + cross-switch idempotent merge retry! ──
    await act(async () => { ctrl.setConversationId("conv-b5-merge-idem"); });
    await flush(100);
    const mergeIdemRef = getComposerRefIn(".chat-panel-layer.is-active");
    await act(async () => { mergeIdemRef.current.setPlainText("IDEM_PART_ONE"); });
    await flush(50);
    await stashComposerDraftConflictBackups({
      conversationId: "conv-b5-merge-idem",
      accountScope: scopeA,
      items: [
        { value: makeDraftObj("IDEM_PART_ONE"), updatedAt: Date.now() + 10, sourceLabel: "主对话窗口" },
        { value: makeDraftObj("IDEM_PART_TWO"), updatedAt: Date.now() + 20, sourceLabel: "项目侧边对话" },
      ],
      coreApi: dom.window.flopsCore,
    });
    await flush(60);
    // Simulate primary merge succeeding while backup delete fails (and test rapid double-click at the same time!)
    failBackupWriteOnly = true;
    await act(async () => {
      const btn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]');
      btn.click();
      btn.click(); // Rapid 2nd click while 1st merge is in flight -> MUST be ignored by mergeInFlightRef!
    });
    await flush(120);
    const textAfterDoubleClick = mergeIdemRef.current.getText();
    assert.equal(textAfterDoubleClick.split("IDEM_PART_ONE").length - 1, 1, "Sec #2a: rapid double-click merge produces single PART_ONE");
    assert.equal(textAfterDoubleClick.split("IDEM_PART_TWO").length - 1, 1, "Sec #2a: rapid double-click merge produces single PART_TWO");
    assert.equal(
      dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-conflict-preview"]')?.textContent.includes("合并结果") || false,
      false,
      "Sec #2a: rapid double-click MUST NOT spawn false '合并结果' conflict!",
    );
    // Now switch away to another conversation and switch back (wipes in-memory pendingMergedBackupCleanupRef!), then recover disk & retry merge!
    failBackupWriteOnly = false;
    await act(async () => { ctrl.setConversationId("conv-armed-reset"); });
    await flush(80);
    await act(async () => { ctrl.setConversationId("conv-b5-merge-idem"); });
    await flush(140);
    const retryAfterSwitchBtn = dom.window.document.querySelector('.chat-panel-layer.is-active [data-testid="composer-draft-action-merge"]');
    assert.ok(retryAfterSwitchBtn, "Sec #2b: merge button still available after switch-back with leftover backups");
    await act(async () => { retryAfterSwitchBtn.click(); });
    await flush(120);
    const textAfterSwitchRetry = getComposerRefIn(".chat-panel-layer.is-active").current.getText();
    assert.equal(textAfterSwitchRetry.split("IDEM_PART_ONE").length - 1, 1, "Sec #2b: cross-switch merge retry MUST NOT double-append PART_ONE!");
    assert.equal(textAfterSwitchRetry.split("IDEM_PART_TWO").length - 1, 1, "Sec #2b: cross-switch merge retry MUST NOT double-append PART_TWO!");
    assert.equal(realSettings.readComposerDraft(getConflictBackupDiskKey("conv-b5-merge-idem", scopeA)), null);

    await act(async () => { root.unmount(); });
  } finally {
    beforeReadHook = null;
    try { await act(async () => { root.unmount(); }); } catch {}
    Date.now = prevGlobals.DateNow;
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    try { dom.window.close(); } catch {}
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.Element = prevGlobals.Element;
    globalThis.Document = prevGlobals.Document;
    globalThis.CharacterData = prevGlobals.CharacterData;
    globalThis.Node = prevGlobals.Node;
    globalThis.Text = prevGlobals.Text;
    globalThis.Range = prevGlobals.Range;
    globalThis.Selection = prevGlobals.Selection;
    globalThis.Event = prevGlobals.Event;
    globalThis.KeyboardEvent = prevGlobals.KeyboardEvent;
    globalThis.CompositionEvent = prevGlobals.CompositionEvent;
    globalThis.getComputedStyle = prevGlobals.getComputedStyle;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
    globalThis.IntersectionObserver = prevGlobals.IntersectionObserver;
    globalThis.matchMedia = prevGlobals.matchMedia;
    globalThis.fetch = prevGlobals.fetch;
  }
});
