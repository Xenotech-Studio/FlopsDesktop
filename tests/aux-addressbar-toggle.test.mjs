/**
 * Real React component + pure guard regression tests for clicking the active
 * webpage tab to toggle the address bar in `CobrowserChromeShared` and
 * `AuxWorkspaceWindowRoot`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const babel = require("@babel/core");
const React = require("react");
const { act } = React;

// Boot react-dom once with a DOM window present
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
const { createRoot } = require("react-dom/client");

const moduleCache = new Map();

function loadComponentModule(absPath) {
  if (moduleCache.has(absPath)) return moduleCache.get(absPath).exports;
  const source = fs.readFileSync(absPath, "utf8");
  const transformed = babel.transformSync(source, {
    filename: absPath,
    configFile: false,
    babelrc: false,
    presets: [
      ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "classic" }],
    ],
  }).code;

  const mod = { exports: {} };
  moduleCache.set(absPath, mod);

  const dir = path.dirname(absPath);
  const localRequire = (spec) => {
    if (spec.endsWith(".css")) return {};
    if (spec.startsWith(".")) {
      const candidates = [
        path.resolve(dir, spec),
        path.resolve(dir, `${spec}.jsx`),
        path.resolve(dir, `${spec}.js`),
        path.resolve(dir, `${spec}.mjs`),
      ];
      const hit = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (!hit) throw new Error(`Cannot resolve ${spec} from ${absPath}`);
      if (hit.endsWith("CobrowserTabIcon.jsx")) {
        return {
          __esModule: true,
          default: () => React.createElement("span", { className: "cobrowser-tab-site-icon", "data-testid": "tab-icon" }),
        };
      }
      if (hit.endsWith("CocoderPorts.jsx")) {
        return { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} };
      }
      if (hit.endsWith("ExternalReferenceCard.jsx") || hit.endsWith("ExternalWaitCard.jsx")) {
        return { __esModule: true, default: () => null };
      }
      if (hit.endsWith("CobrowserDialog.jsx")) {
        return {
          __esModule: true,
          default: ({ dialog }) =>
            dialog ? React.createElement("div", { "data-testid": "cobrowser-dialog" }, dialog.message || "") : null,
        };
      }
      return loadComponentModule(hit);
    }
    return require(spec);
  };

  vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) {\n${transformed}\n})`, {
    filename: absPath,
  })(mod.exports, localRequire, mod, absPath, dir);

  return mod.exports;
}

const sharedMod = loadComponentModule(path.join(ROOT, "src", "components", "CobrowserChromeShared.jsx"));
const {
  CobrowserTabItem,
  TAB_DRAG_CLICK_SUPPRESS_MS,
  shouldToggleAddressBarOnTabClick,
  createTabDragClickSuppressor,
} = sharedMod;
const AuxWorkspaceWindowRoot = loadComponentModule(
  path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"),
).default;

function withDom(fn) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/?auxId=aux-1&platform=darwin&theme=light#/aux-workspace",
  });
  const win = dom.window;
  const doc = win.document;

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  const roCallbacks = [];
  class FakeResizeObserver {
    constructor(cb) {
      this._cb = cb;
      roCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  let rafSeq = 0;
  const rafQueue = new Map();
  const fakeRaf = (cb) => {
    const id = ++rafSeq;
    rafQueue.set(id, cb);
    return id;
  };
  const fakeCancelRaf = (id) => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of batch) cb(Date.now());
  };

  win.ResizeObserver = FakeResizeObserver;
  win.requestAnimationFrame = fakeRaf;
  win.cancelAnimationFrame = fakeCancelRaf;

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Element = win.Element;
  globalThis.Node = win.Node;
  globalThis.MouseEvent = win.MouseEvent;
  globalThis.Event = win.Event;
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.requestAnimationFrame = fakeRaf;
  globalThis.cancelAnimationFrame = fakeCancelRaf;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.Element = prev.Element;
    globalThis.Node = prev.Node;
    globalThis.MouseEvent = prev.MouseEvent;
    globalThis.Event = prev.Event;
    globalThis.ResizeObserver = prev.ResizeObserver;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    win.close();
  };

  return Promise.resolve()
    .then(() => fn({ dom, win, doc, flushRaf, roCallbacks }))
    .finally(cleanup);
}

test("pure guard: shouldToggleAddressBarOnTabClick enforces active, primary button, no modifiers, no child button, no drag", () => {
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, event: { button: 0 } }), true);
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: false, event: { button: 0 } }), false);
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, canToggle: false, event: { button: 0 } }), false);
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, dragSuppressed: true, event: { button: 0 } }), false);
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, event: { button: 1 } }), false, "middle click rejected");
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, event: { button: 2 } }), false, "right click rejected");
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, event: { button: 0, defaultPrevented: true } }), false);
  for (const mod of ["metaKey", "ctrlKey", "altKey", "shiftKey"]) {
    assert.equal(
      shouldToggleAddressBarOnTabClick({ isActive: true, event: { button: 0, [mod]: true } }),
      false,
      `${mod} click rejected`,
    );
  }

  const fakeTabRoot = { tagName: "DIV" };
  const fakeButton = { tagName: "BUTTON" };
  const clickInsideBtn = {
    button: 0,
    currentTarget: fakeTabRoot,
    target: { closest: () => fakeButton },
  };
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, event: clickInsideBtn }), false);

  const clickOnTabTextNode = {
    button: 0,
    currentTarget: fakeTabRoot,
    target: { nodeType: 3, parentElement: { closest: () => null } },
  };
  assert.equal(shouldToggleAddressBarOnTabClick({ isActive: true, event: clickOnTabTextNode }), true);
});

test("pure guard: createTabDragClickSuppressor blocks during drag and cooldown, then releases", () => {
  let clock = 1000;
  const sup = createTabDragClickSuppressor({ cooldownMs: 200, now: () => clock });
  assert.equal(sup.isSuppressed(), false);
  sup.markDragStart();
  assert.equal(sup.isSuppressed(), true);
  clock = 5000;
  assert.equal(sup.isSuppressed(), true, "remains suppressed until dragEnd");
  sup.markDragEnd();
  assert.equal(sup.isSuppressed(), true, "suppressed immediately after dragEnd");
  clock = 5199;
  assert.equal(sup.isSuppressed(), true, "still within cooldown");
  clock = 5200;
  assert.equal(sup.isSuppressed(), false, "released after cooldown");
});

test("CobrowserTabItem: opt-in onActiveClick preserves legacy callers and guards close/middle/right/drag", async () => {
  await withDom(async ({ win, doc }) => {
    const container = doc.getElementById("root");
    const root = createRoot(container);

    // 1. Backward compatibility when onActiveClick is NOT passed
    let legacyClicks = 0;
    await act(async () => {
      root.render(
        React.createElement(CobrowserTabItem, {
          tabId: "t-legacy",
          label: "Legacy Tab",
          active: true,
          onClick: () => {
            legacyClicks += 1;
          },
        }),
      );
    });
    const legacyEl = doc.querySelector('[data-cobrowser-tab="t-legacy"]');
    await act(async () => {
      legacyEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    assert.equal(legacyClicks, 1, "legacy caller without onActiveClick keeps original onClick behavior");

    // 2. Opt-in onActiveClick behavior
    const calls = { click: 0, activeClick: 0, close: 0, dragStart: 0, dragEnd: 0 };
    const renderTab = async (overrides = {}) => {
      await act(async () => {
        root.render(
          React.createElement(CobrowserTabItem, {
            tabId: "t-optin",
            label: "Opt-In Tab",
            active: true,
            onClick: () => {
              calls.click += 1;
            },
            onActiveClick: () => {
              calls.activeClick += 1;
            },
            onClose: () => {
              calls.close += 1;
            },
            onDragStart: () => {
              calls.dragStart += 1;
            },
            onDragEnd: () => {
              calls.dragEnd += 1;
            },
            ...overrides,
          }),
        );
      });
    };

    await renderTab({ active: true });
    const tabEl = doc.querySelector('[data-cobrowser-tab="t-optin"]');
    const labelEl = tabEl.querySelector(".browser-tab-label");
    const closeBtn = tabEl.querySelector(".browser-tab-close");

    // Left click on active tab label -> triggers onActiveClick only
    await act(async () => {
      labelEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    assert.equal(calls.activeClick, 1);
    assert.equal(calls.click, 0);

    // Close / reclaim button -> triggers onClose only
    await act(async () => {
      closeBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    assert.equal(calls.close, 1);
    assert.equal(calls.activeClick, 1);
    assert.equal(calls.click, 0);

    // Middle click & right click -> ignored
    await act(async () => {
      tabEl.dispatchEvent(new win.MouseEvent("auxclick", { bubbles: true, button: 1 }));
      tabEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 1 }));
      tabEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 2 }));
      tabEl.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, button: 2 }));
      tabEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0, metaKey: true }));
    });
    assert.equal(calls.activeClick, 1);
    assert.equal(calls.click, 0);

    // Drag start -> drag end -> immediate trailing click -> suppressed
    await act(async () => {
      tabEl.dispatchEvent(new win.Event("dragstart", { bubbles: true }));
      tabEl.dispatchEvent(new win.Event("dragend", { bubbles: true }));
      tabEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    assert.equal(calls.dragStart, 1);
    assert.equal(calls.dragEnd, 1);
    assert.equal(calls.activeClick, 1, "post-drag trailing click must NOT toggle address bar");

    // Wait past cooldown -> normal active click works again
    await new Promise((r) => setTimeout(r, TAB_DRAG_CLICK_SUPPRESS_MS + 30));
    await act(async () => {
      tabEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    assert.equal(calls.activeClick, 2);

    // Inactive tab -> triggers onClick only, never onActiveClick
    await renderTab({ active: false });
    await act(async () => {
      tabEl.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    assert.equal(calls.click, 1);
    assert.equal(calls.activeClick, 2);

    await act(async () => {
      root.unmount();
    });
  });
});

test("AuxWorkspaceWindowRoot: active tab toggles address bar, syncs viewport bounds, guards reclaim/drag/multi-conv/empty", async () => {
  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = {
      selectInnerTab: [],
      reclaimItem: [],
      closeItem: [],
      syncConversation: [],
      browserAction: [],
      viewportBounds: [],
      reorderInnerTab: [],
      dragStart: [],
      dragCancel: [],
      dragComplete: [],
    };

    let stateListener = null;
    const makeConvState = ({
      activeConversationId = "conv-A",
      activeItemKey = "cobrowser:win-a1",
      displayMode = "active",
      showConversationBar = true,
      items = null,
    } = {}) => ({
      auxWindowId: "aux-1",
      displayMode,
      showConversationBar,
      matchesMainConversation: true,
      displayedConversationId: activeConversationId,
      displayedConversationTitle: activeConversationId === "conv-A" ? "对话 A" : "对话 B",
      activeConversationId,
      activeItemKey,
      conversations:
        displayMode === "empty"
          ? []
          : [
              { conversationId: "conv-A", title: "对话 A", itemCount: 2, active: activeConversationId === "conv-A" },
              { conversationId: "conv-B", title: "对话 B", itemCount: 1, active: activeConversationId === "conv-B" },
            ],
      items:
        items !== null
          ? items
          : activeConversationId === "conv-A"
            ? [
                {
                  itemKey: "cobrowser:win-a1",
                  itemId: "win-a1",
                  kind: "cobrowser",
                  ownerConversationId: "conv-A",
                  title: "Page A1",
                  url: "https://a1.example.com/",
                  meta: { canGoBack: true, canGoForward: false, loading: false },
                },
                {
                  itemKey: "cobrowser:win-a2",
                  itemId: "win-a2",
                  kind: "cobrowser",
                  ownerConversationId: "conv-A",
                  title: "Page A2",
                  url: "https://a2.example.com/",
                  meta: { canGoBack: false, canGoForward: false, loading: false },
                },
              ]
            : [
                {
                  itemKey: "cobrowser:win-b1",
                  itemId: "win-b1",
                  kind: "cobrowser",
                  ownerConversationId: "conv-B",
                  title: "Page B1",
                  url: "https://b1.example.com/",
                  meta: { canGoBack: false, canGoForward: false, loading: false },
                },
              ],
    });

    let currentState = makeConvState();

    // Simulate real flex geometry: when #browser-toolbar is mounted, #viewport starts at y=96 (height 544);
    // when #browser-toolbar is unmounted, #viewport expands upward to y=46 (height 594).
    const origGetBoundingClientRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.id === "viewport") {
        const hasToolbar = Boolean(doc.getElementById("browser-toolbar"));
        const top = hasToolbar ? 96 : 46;
        const height = 640 - top;
        return {
          x: 0,
          y: top,
          left: 0,
          top,
          right: 900,
          bottom: 640,
          width: 900,
          height,
          toJSON() {
            return this;
          },
        };
      }
      return origGetBoundingClientRect.call(this);
    };

    win.flopsAuxWindow = {
      platform: "darwin",
      ready: async () => ({ ok: true, state: currentState }),
      onState: (cb) => {
        stateListener = cb;
        return () => {
          stateListener = null;
        };
      },
      onDragState: () => () => {},
      onThemeChanged: () => () => {},
      setViewportBounds: async (bounds) => {
        calls.viewportBounds.push(bounds);
        return { ok: true };
      },
      selectInnerTab: async (itemKey) => {
        calls.selectInnerTab.push(itemKey);
        currentState = makeConvState({
          activeConversationId: currentState.activeConversationId,
          activeItemKey: itemKey,
        });
        stateListener?.(currentState);
        return { ok: true };
      },
      reclaimItem: async (itemKey, activateInMain) => {
        calls.reclaimItem.push({ itemKey, activateInMain });
        return { ok: true };
      },
      closeItem: async (itemKey) => {
        calls.closeItem.push({ itemKey });
        return { ok: true, closed: true };
      },
      reclaimConversation: async () => ({ ok: true }),
      closeConversation: async () => ({ ok: true }),
      syncConversation: async (conversationId) => {
        calls.syncConversation.push(conversationId);
        currentState = makeConvState({
          activeConversationId: conversationId,
          activeItemKey: conversationId === "conv-A" ? "cobrowser:win-a1" : "cobrowser:win-b1",
        });
        stateListener?.(currentState);
        return { ok: true };
      },
      reorderInnerTab: async (convId, itemKey, toIndex) => {
        calls.reorderInnerTab.push({ convId, itemKey, toIndex });
        return { ok: true };
      },
      browserAction: async (itemId, action, args) => {
        calls.browserAction.push({ itemId, action, args });
        return { ok: true };
      },
      dragStart: async (payload) => {
        calls.dragStart.push(payload);
        return { ok: true, dragSession: { dragId: "drag-aux-1" } };
      },
      dragCancel: async (dragId, opts) => {
        calls.dragCancel.push({ dragId, opts });
        return { ok: true };
      },
      dragComplete: async (payload) => {
        calls.dragComplete.push(payload);
        return { ok: true };
      },
    };

    const container = doc.getElementById("root");
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(AuxWorkspaceWindowRoot));
    });
    await act(async () => {
      flushRaf();
    });

    // Initial state: address bar visible, viewport starts at y=96
    assert.ok(doc.getElementById("browser-toolbar"), "address bar visible initially");
    assert.deepEqual(calls.viewportBounds.at(-1), { x: 0, y: 96, width: 900, height: 544 });

    // Start editing address input, then click active tab -> hides bar and clears editingAddress
    const addrInput = doc.querySelector(".browser-address-input");
    await act(async () => {
      addrInput.dispatchEvent(new win.FocusEvent("focus", { bubbles: true }));
    });
    const tabA1 = () => doc.querySelector('[data-item-key="cobrowser:win-a1"]');
    const tabA2 = () => doc.querySelector('[data-item-key="cobrowser:win-a2"]');

    await act(async () => {
      tabA1().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(doc.getElementById("browser-toolbar"), null, "clicking active tab hides address bar");
    assert.equal(doc.querySelector(".aux-workspace-pane").getAttribute("data-addressbar-hidden"), "true");
    assert.deepEqual(
      calls.viewportBounds.at(-1),
      { x: 0, y: 46, width: 900, height: 594 },
      "native viewport bounds expand upward immediately when address bar hides",
    );
    assert.equal(calls.selectInnerTab.length, 0, "clicking active tab must not emit redundant selectInnerTab");
    assert.equal(calls.browserAction.length, 0, "toggling address bar must not reload or navigate");

    // Clicking inactive tab A2 switches tab ONLY (address bar stays hidden!)
    await act(async () => {
      tabA2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.deepEqual(calls.selectInnerTab, ["cobrowser:win-a2"]);
    assert.equal(doc.getElementById("browser-toolbar"), null, "switching to inactive tab keeps address bar hidden");
    assert.deepEqual(calls.viewportBounds.at(-1), { x: 0, y: 46, width: 900, height: 594 });

    // Clicking now-active tab A2 restores address bar with A2's fresh URL
    await act(async () => {
      tabA2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.ok(doc.getElementById("browser-toolbar"), "clicking active tab A2 restores address bar");
    assert.equal(doc.querySelector(".browser-address-input").value, "https://a2.example.com/");
    assert.deepEqual(
      calls.viewportBounds.at(-1),
      { x: 0, y: 96, width: 900, height: 544 },
      "native viewport bounds shrink back when address bar reappears",
    );

    // Close button inside active tab A2 -> closes only, does NOT hide address bar
    await act(async () => {
      tabA2().querySelector(".browser-tab-close").dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(calls.closeItem.length, 1);
    assert.equal(calls.closeItem[0].itemKey, "cobrowser:win-a2");
    assert.equal(calls.reclaimItem.length, 0, "tab close button closes instead of reclaiming");
    assert.ok(doc.getElementById("browser-toolbar"), "close button must NOT toggle address bar");

    // Middle-click / right-click on active tab -> does NOT toggle address bar (right-click opens context menu with reclaim!)
    await act(async () => {
      tabA2().dispatchEvent(new win.MouseEvent("auxclick", { bubbles: true, button: 1 }));
      tabA2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 1 }));
      tabA2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 2 }));
      tabA2().dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    });
    assert.ok(doc.getElementById("browser-toolbar"), "middle/right click must NOT toggle address bar");
    // Dismiss right-click context menu via Escape before continuing
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      flushRaf();
    });

    // Drag active tab A2 onto A1 (reorder) + dragend + immediate trailing click -> does NOT toggle address bar
    await act(async () => {
      const ds = new win.Event("dragstart", { bubbles: true });
      Object.defineProperty(ds, "dataTransfer", {
        value: { setData() {}, effectAllowed: "move", dropEffect: "move" },
      });
      tabA2().dispatchEvent(ds);
      const dropEvt = new win.Event("drop", { bubbles: true, cancelable: true });
      tabA1().dispatchEvent(dropEvt);
      const de = new win.Event("dragend", { bubbles: true });
      Object.defineProperty(de, "dataTransfer", { value: { dropEffect: "move" } });
      tabA2().dispatchEvent(de);
      tabA2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(calls.reorderInnerTab.length, 1, "tab reorder still works");
    assert.ok(doc.getElementById("browser-toolbar"), "drag reorder + trailing click must NOT toggle address bar");

    // Wait past drag cooldown, then hide address bar before switching conversation
    await new Promise((r) => setTimeout(r, TAB_DRAG_CLICK_SUPPRESS_MS + 30));
    await act(async () => {
      tabA2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(doc.getElementById("browser-toolbar"), null);

    // Multi-conversation switch (#conv-bar): switching to conv-B keeps address bar state consistent without toggling
    const convBTab = doc.querySelector('[data-conversation-id="conv-B"]');
    await act(async () => {
      convBTab.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.deepEqual(calls.syncConversation, ["conv-B"]);
    assert.equal(doc.getElementById("browser-toolbar"), null, "conv switch preserves hidden address bar state");
    assert.deepEqual(calls.viewportBounds.at(-1), { x: 0, y: 46, width: 900, height: 594 });

    // Clicking active tab in conv-B restores address bar
    await act(async () => {
      doc.querySelector('[data-item-key="cobrowser:win-b1"]').dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.ok(doc.getElementById("browser-toolbar"), "active tab in conv-B toggles address bar back on");
    assert.equal(doc.querySelector(".browser-address-input").value, "https://b1.example.com/");
    assert.deepEqual(calls.viewportBounds.at(-1), { x: 0, y: 96, width: 900, height: 544 });

    // Empty state: hides toolbar and clears native viewport bounds to null
    await act(async () => {
      currentState = makeConvState({ displayMode: "empty", showConversationBar: false, activeItemKey: "", items: [] });
      stateListener?.(currentState);
      flushRaf();
    });
    assert.equal(doc.getElementById("browser-toolbar"), null);
    assert.equal(calls.viewportBounds.at(-1), null, "empty aux state must clear viewport bounds");
    assert.equal(calls.browserAction.length, 0, "no reload/navigate ever fired during all toggles/switches");

    await act(async () => {
      root.unmount();
    });
  });
});
