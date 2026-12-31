/**
 * Independent real-component regression tests for:
 *   - K1: Consistent keyboard accessibility (Enter / Space when focus is on a browser tab)
 *         across AuxWorkspaceWindowRoot, CobrowserPane (webpage + internal tabs),
 *         CobrowserPrivatePane, and StandaloneCobrowserPane.
 *   - M1: Pure setState updaters with zero side effects (blur / other setState / IPC)
 *         verified under `<React.StrictMode>` so no side effect double-fires.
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
const { act, StrictMode } = React;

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

function loadModule(absPath, overrides = {}) {
  const cacheKey = `${absPath}::${Object.keys(overrides).sort().join(",")}`;
  if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey).exports;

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
  moduleCache.set(cacheKey, mod);

  const dir = path.dirname(absPath);
  const localRequire = (spec) => {
    if (spec.endsWith(".css")) return {};
    if (spec in overrides) return overrides[spec];
    if (spec.startsWith(".")) {
      const candidates = [
        path.resolve(dir, spec),
        path.resolve(dir, `${spec}.jsx`),
        path.resolve(dir, `${spec}.js`),
        path.resolve(dir, `${spec}.mjs`),
        path.resolve(dir, `${spec}.cjs`),
      ];
      const hit = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (!hit) throw new Error(`Cannot resolve ${spec} from ${absPath}`);
      const rel = path.relative(ROOT, hit).replace(/\\/g, "/");
      if (rel in overrides) return overrides[rel];
      if (rel.startsWith("main/")) return require(hit);
      return loadModule(hit, overrides);
    }
    return require(spec);
  };

  vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) {\n${transformed}\n})`, {
    filename: absPath,
  })(mod.exports, localRequire, mod, absPath, dir);

  return mod.exports;
}

function withDom(fn, url = "http://localhost:4000/") {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  const win = dom.window;
  const doc = win.document;

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    FocusEvent: globalThis.FocusEvent,
    Event: globalThis.Event,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    CSS: globalThis.CSS,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }

  let rafSeq = 0;
  const rafQueue = new Map();
  const fakeRaf = (cb) => {
    const id = ++rafSeq;
    rafQueue.set(id, cb);
    return id;
  };
  const fakeCancelRaf = (id) => rafQueue.delete(id);
  const flushRaf = () => {
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of batch) cb(Date.now());
  };

  win.ResizeObserver = FakeObserver;
  win.MutationObserver = FakeObserver;
  win.IntersectionObserver = FakeObserver;
  win.requestAnimationFrame = fakeRaf;
  win.cancelAnimationFrame = fakeCancelRaf;
  if (typeof win.HTMLElement.prototype.checkVisibility !== "function") {
    win.HTMLElement.prototype.checkVisibility = () => true;
  }

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Element = win.Element;
  globalThis.Node = win.Node;
  globalThis.MouseEvent = win.MouseEvent;
  globalThis.KeyboardEvent = win.KeyboardEvent;
  globalThis.FocusEvent = win.FocusEvent;
  globalThis.Event = win.Event;
  globalThis.ResizeObserver = FakeObserver;
  globalThis.MutationObserver = FakeObserver;
  globalThis.IntersectionObserver = FakeObserver;
  globalThis.requestAnimationFrame = fakeRaf;
  globalThis.cancelAnimationFrame = fakeCancelRaf;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    Object.assign(globalThis, prev);
    win.close();
  };

  return Promise.resolve()
    .then(() => fn({ dom, win, doc, flushRaf }))
    .finally(cleanup);
}

const { isTabActivationKey } = loadModule(
  path.join(ROOT, "src", "components", "CobrowserChromeShared.jsx"),
);

test("K1 pure guard: isTabActivationKey accepts plain Enter/Space on tab and rejects modifiers, repeat, prevented, inputs, and child buttons", () => {
  const tabRoot = { tagName: "DIV", closest: () => null };
  assert.equal(isTabActivationKey({ key: "Enter", target: tabRoot, currentTarget: tabRoot }), true);
  assert.equal(isTabActivationKey({ key: " ", target: tabRoot, currentTarget: tabRoot }), true);
  assert.equal(isTabActivationKey({ key: "Spacebar", target: tabRoot, currentTarget: tabRoot }), true);

  assert.equal(isTabActivationKey({ key: "Escape", target: tabRoot, currentTarget: tabRoot }), false);
  assert.equal(isTabActivationKey({ key: "ArrowRight", target: tabRoot, currentTarget: tabRoot }), false);
  assert.equal(isTabActivationKey({ key: "Enter", repeat: true, target: tabRoot, currentTarget: tabRoot }), false);
  assert.equal(isTabActivationKey({ key: "Enter", defaultPrevented: true, target: tabRoot, currentTarget: tabRoot }), false);
  assert.equal(isTabActivationKey({ key: "Enter", isComposing: true, target: tabRoot, currentTarget: tabRoot }), false);
  for (const mod of ["metaKey", "ctrlKey", "altKey", "shiftKey"]) {
    assert.equal(
      isTabActivationKey({ key: "Enter", [mod]: true, target: tabRoot, currentTarget: tabRoot }),
      false,
      `${mod}+Enter rejected`,
    );
  }
  assert.equal(
    isTabActivationKey({ key: "Enter", target: { tagName: "INPUT", closest: () => null }, currentTarget: tabRoot }),
    false,
    "input target rejected",
  );
  assert.equal(
    isTabActivationKey({ key: " ", target: { tagName: "DIV", isContentEditable: true, closest: () => null }, currentTarget: tabRoot }),
    false,
    "contentEditable target rejected",
  );
  const childBtn = { tagName: "BUTTON" };
  assert.equal(
    isTabActivationKey({ key: "Enter", target: { tagName: "BUTTON", closest: () => childBtn }, currentTarget: tabRoot }),
    false,
    "child button rejected",
  );
});

test("K1 + M1 (StrictMode): AuxWorkspaceWindowRoot Enter/Space toggles active tab, switches inactive tab, preserves shortcuts & input keys", async () => {
  const AuxWorkspaceWindowRoot = loadModule(
    path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"),
    {
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
      "src/components/CobrowserTabIcon.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { selectInnerTab: [], reclaimItem: [], bounds: [] };
    let stateCb = null;
    let currentState = {
      auxWindowId: "aux-k1",
      displayMode: "active",
      showConversationBar: false,
      matchesMainConversation: true,
      displayedConversationId: "conv-A",
      displayedConversationTitle: "对话 A",
      activeConversationId: "conv-A",
      activeItemKey: "cobrowser:a1",
      conversations: [{ conversationId: "conv-A", title: "对话 A", itemCount: 2, active: true }],
      items: [
        { itemKey: "cobrowser:a1", itemId: "a1", kind: "cobrowser", ownerConversationId: "conv-A", title: "A1", url: "https://a1.example.com/", meta: {} },
        { itemKey: "cobrowser:a2", itemId: "a2", kind: "cobrowser", ownerConversationId: "conv-A", title: "A2", url: "https://a2.example.com/", meta: {} },
      ],
    };

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.id === "viewport") {
        const top = doc.getElementById("browser-toolbar") ? 96 : 46;
        return { x: 0, y: top, left: 0, top, right: 800, bottom: 600, width: 800, height: 600 - top, toJSON() { return this; } };
      }
      return origRect.call(this);
    };

    win.flopsAuxWindow = {
      platform: "darwin",
      ready: async () => ({ ok: true, state: currentState }),
      onState: (cb) => { stateCb = cb; return () => { stateCb = null; }; },
      onDragState: () => () => {},
      onThemeChanged: () => () => {},
      setViewportBounds: async (b) => { calls.bounds.push(b); return { ok: true }; },
      selectInnerTab: async (itemKey) => {
        calls.selectInnerTab.push(itemKey);
        currentState = { ...currentState, activeItemKey: itemKey };
        stateCb?.(currentState);
        return { ok: true };
      },
      reclaimItem: async (itemKey) => { calls.reclaimItem.push(itemKey); return { ok: true }; },
      browserAction: async () => ({ ok: true }),
    };

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(StrictMode, null, React.createElement(AuxWorkspaceWindowRoot)));
    });
    await act(async () => { flushRaf(); });

    const tab1 = () => doc.querySelector('[data-item-key="cobrowser:a1"]');
    const tab2 = () => doc.querySelector('[data-item-key="cobrowser:a2"]');
    assert.equal(tab1().getAttribute("tabindex"), "0", "active aux tab is keyboard focusable");
    assert.equal(tab2().getAttribute("tabindex"), "0", "inactive aux tab is keyboard focusable");

    // Address input typing Enter/Space does not hijack or toggle
    const addrInput = doc.querySelector(".browser-address-input");
    await act(async () => {
      addrInput.dispatchEvent(new win.FocusEvent("focus", { bubbles: true }));
      addrInput.dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    assert.ok(doc.getElementById("browser-toolbar"), "Space in address input must not hide toolbar");

    // Capture-phase existing shortcut preventing Enter must retain priority over tab activation
    const shortcutBlocker = (ev) => { ev.preventDefault(); };
    win.addEventListener("keydown", shortcutBlocker, true);
    await act(async () => {
      tab1().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    win.removeEventListener("keydown", shortcutBlocker, true);
    assert.ok(doc.getElementById("browser-toolbar"), "already-prevented shortcut must keep priority");

    // Enter on active tab1 -> hides address bar once (StrictMode safe!) & expands viewport bounds
    await act(async () => {
      tab1().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.equal(doc.getElementById("browser-toolbar"), null, "Enter on active aux tab hides address bar");
    assert.equal(calls.bounds.at(-1).y, 46);
    assert.equal(calls.selectInnerTab.length, 0);

    // Enter on inactive tab2 -> switches tab ONLY, keeps address bar hidden
    await act(async () => {
      tab2().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.deepEqual(calls.selectInnerTab, ["cobrowser:a2"]);
    assert.equal(doc.getElementById("browser-toolbar"), null, "Enter on inactive tab must only switch tab");

    // Enter on child reclaim button inside active tab2 -> does NOT toggle address bar
    await act(async () => {
      tab2().querySelector(".browser-tab-close").dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      flushRaf();
    });
    assert.equal(doc.getElementById("browser-toolbar"), null, "Enter on child reclaim button must not toggle address bar");

    // Repeat Space or Cmd+Space on active tab2 -> ignored
    await act(async () => {
      tab2().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true, cancelable: true }));
      tab2().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", metaKey: true, bubbles: true, cancelable: true }));
    });
    assert.equal(doc.getElementById("browser-toolbar"), null);

    // Space on active tab2 -> restores address bar & refreshes URL (editingAddress cleanly reset via effect!)
    await act(async () => {
      tab2().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.ok(doc.getElementById("browser-toolbar"), "Space on active aux tab restores address bar");
    assert.equal(doc.querySelector(".browser-address-input").value, "https://a2.example.com/");
    assert.equal(calls.bounds.at(-1).y, 96);

    await act(async () => { root.unmount(); });
  }, "http://localhost:4000/?auxId=aux-k1&platform=darwin&theme=light#/aux-workspace");
});

test("K1 + M1 (StrictMode): CobrowserPane (webpage + internal tabs) Enter/Space works and dismisses chrome menu STRICTLY ONCE under StrictMode", async () => {
  const realTabDragMod = loadModule(path.join(ROOT, "src", "flops-chat-ui", "tabDragSession.js"));
  const CobrowserPane = loadModule(
    path.join(ROOT, "src", "components", "CobrowserPane.jsx"),
    {
      "src/flops-chat-ui/index.js": {
        __esModule: true,
        TAB_DRAG_MIMES: realTabDragMod.TAB_DRAG_MIMES,
        tabDragSession: realTabDragMod.tabDragSession,
        applyTabReorder: (ids) => ids,
        computeTabReorderSlot: () => null,
      },
      "src/components/CobrowserPrivatePane.jsx": {
        __esModule: true,
        default: () => null,
        usePrivateGroup: () => ({
          state: { selected: false, tabs: [], active: null, permissions: { requests: [], labels: {} } },
          ready: true,
          error: "",
          command: async () => ({ ok: true }),
          hostRef: { current: null },
          viewportRef: { current: null },
          syncLayout: () => {},
        }),
        PrivateGroupToggle: () => null,
      },
      "src/components/CobrowserSettingsModal.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
      "src/components/CobrowserTabIcon.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDeviceBar.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
      "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { bounds: [], passwordSurface: [], chromeDismiss: 0, tabActivate: [] };
    let onOpenTabCb = null;
    let browserStateCb = null;
    const tabs = [
      { id: "w-1", globalId: "dev-1:w-1", title: "One", url: "https://one.example.com/", executorId: "dev-1", ownerConversationId: "conv-km", live: true },
      { id: "w-2", globalId: "dev-1:w-2", title: "Two", url: "https://two.example.com/", executorId: "dev-1", ownerConversationId: "conv-km", live: true },
    ];
    let activeId = "w-1";

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("cobrowser-viewport-anchor") || this.classList?.contains("cobrowser-viewport-wrap")) {
        const top = doc.querySelector(".cobrowser-addressbar") ? 100 : 50;
        return { x: 10, y: top, left: 10, top, right: 710, bottom: 650, width: 700, height: 650 - top, toJSON() { return this; } };
      }
      return origRect.call(this);
    };
    doc.elementsFromPoint = () => [doc.querySelector(".cobrowser-viewport-anchor") || doc.body];

    win.cobrowserChrome = {
      dismiss: () => { calls.chromeDismiss += 1; },
    };
    win.cobrowserManagement = {
      onOpenTab: (cb) => { onOpenTabCb = cb; return () => { onOpenTabCb = null; }; },
      passwordSurface: async (p) => { calls.passwordSurface.push(p); return { ok: true }; },
    };

    const prevFetch = globalThis.fetch;
    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl || "");
      if (url.includes("/api/cobrowser/exec")) {
        const body = JSON.parse(String(init?.body || "{}"));
        if (body.command === "get_state") {
          const payload = { ok: true, result: { ok: true, tabs, activeId } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '{"ok":true,"result":{}}' };
      }
      if (url.includes("/api/cobrowser/windows")) {
        return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.flopsCore = {
      getCobrowserZoom: async () => ({ zoom: 1 }),
      browser: {
        identify: () => {},
        attachUI: () => {},
        detachUI: () => {},
        setBounds: (b) => { calls.bounds.push(b); return Promise.resolve({ ok: true }); },
        setVisible: () => Promise.resolve({ ok: true }),
        onState: (cb) => { browserStateCb = cb; return () => { browserStateCb = null; }; },
        onZoom: () => () => {},
        onActivity: () => () => {},
        onBookmarksChanged: () => () => {},
        onBookmarkOpened: () => () => {},
        onWebAuthnWaiting: () => () => {},
        getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
        command: async (cmd, args) => {
          if (cmd === "tab.activate") {
            calls.tabActivate.push(args.id);
            activeId = args.id;
            browserStateCb?.({ groupKey: "conv-km", tabs, activeId });
            return { ok: true, result: { ok: true, tabs, activeId } };
          }
          if (cmd === "chrome.toggle") return { ok: true, result: { visible: true } };
          if (cmd === "bookmarks.list") return { ok: true, result: { bookmarks: [] } };
          return { ok: true, result: {} };
        },
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(
            StrictMode,
            null,
            React.createElement(CobrowserPane, {
              conversationId: "conv-km",
              paneActive: true,
              hideModeSwitcher: true,
              session: {
                device_id: "dev-1",
                server_base_url: "https://api.example.invalid",
                access_token: "tok-km",
                user_id: "u-1",
              },
            }),
          ),
        );
      });
      await act(async () => {
        browserStateCb?.({ groupKey: "conv-km", tabs, activeId });
        flushRaf();
      });

      const tabW1 = () => doc.querySelector('[data-cobrowser-tab="dev-1:w-1"]');
      const tabW2 = () => doc.querySelector('[data-cobrowser-tab="dev-1:w-2"]');
      assert.equal(tabW1().getAttribute("tabindex"), "0");
      assert.equal(tabW2().getAttribute("tabindex"), "0");

      // Open chrome ⋮ menu, then hide address bar via Enter on active tab w-1 under StrictMode
      await act(async () => {
        doc.querySelector(".cobrowser-more-btn").dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      });
      await act(async () => {
        tabW1().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "Enter on active webpage tab hides address bar under StrictMode");
      assert.equal(calls.chromeDismiss, 1, "M1: cobrowserChrome.dismiss() MUST fire strictly ONCE under React.StrictMode");
      assert.equal(calls.bounds.at(-1).y, 50);

      // Space on inactive tab w-2 -> switches tab ONLY, keeps address bar hidden
      await act(async () => {
        tabW2().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.deepEqual(calls.tabActivate, ["w-2"]);
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null);

      // Space on active tab w-2 -> restores address bar
      await act(async () => {
        tabW2().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.ok(doc.querySelector(".cobrowser-addressbar"));
      assert.equal(calls.bounds.at(-1).y, 100);

      // Internal management tab (flops://passwords): keyboard focusable + Enter/Space toggles address bar & updates passwordSurface bounds
      await act(async () => {
        onOpenTabCb?.({ kind: "passwords", conversationId: "conv-km", targetWindowId: "w-2" });
        flushRaf();
      });
      const pwdTab = () => doc.querySelector(".browser-tab--internal.is-active");
      assert.equal(pwdTab().getAttribute("tabindex"), "0", "internal tab is keyboard focusable");

      await act(async () => {
        pwdTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "Enter on active internal tab hides address bar");
      assert.equal(calls.passwordSurface.filter((p) => p.action === "layout" && p.active).at(-1).bounds.y, 50);

      // Enter on close button inside internal tab must not toggle address bar
      await act(async () => {
        pwdTab().querySelector(".browser-tab-close").dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null);

      // Space on active internal tab restores address bar
      await act(async () => {
        pwdTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.ok(doc.querySelector(".cobrowser-addressbar"));
      assert.equal(calls.passwordSurface.filter((p) => p.action === "layout" && p.active).at(-1).bounds.y, 100);
    } finally {
      await act(async () => { root.unmount(); });
      globalThis.fetch = prevFetch;
    }
  });
});

test("K1 + M1 (StrictMode): CobrowserPrivatePane Enter/Space toggles active tab, switches inactive tab, guards close & input", async () => {
  const privateMod = loadModule(
    path.join(ROOT, "src", "components", "CobrowserPrivatePane.jsx"),
    {
      "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserProxyFailures.jsx": { __esModule: true, default: () => null, failureEntryLabel: () => "" },
    },
  );
  const CobrowserPrivatePane = privateMod.default;
  const { usePrivateGroup } = privateMod;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { activate: [], layouts: [] };
    let stateCb = null;
    let privState = {
      conversationId: "conv-priv-k1",
      revision: 1,
      selected: true,
      active: "p-1",
      tabs: [
        { id: "p-1", title: "P1", url: "https://p1.example.com/" },
        { id: "p-2", title: "P2", url: "https://p2.example.com/" },
      ],
      permissions: { requests: [], labels: {} },
    };

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("cobrowser-viewport-wrap")) {
        const top = doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar") ? 120 : 70;
        return { x: 0, y: top, left: 0, top, right: 700, bottom: 620, width: 700, height: 620 - top, toJSON() { return this; } };
      }
      return origRect.call(this);
    };
    doc.elementsFromPoint = () => [doc.querySelector(".cobrowser-group-host") || doc.body];

    win.cobrowserPrivate = {
      onState: (cb) => { stateCb = cb; return () => { stateCb = null; }; },
      command: async (payload) => {
        if (payload.action === "layout") { calls.layouts.push(payload.bounds); return { ok: true }; }
        if (payload.action === "bind") return { ok: true, state: privState };
        if (payload.action === "activate") {
          calls.activate.push(payload.id);
          privState = { ...privState, revision: privState.revision + 1, active: payload.id };
          stateCb?.(privState);
          return { ok: true };
        }
        return { ok: true };
      },
    };

    function Harness() {
      const group = usePrivateGroup("conv-priv-k1", true, 0);
      return React.createElement(
        "div",
        { className: "cobrowser-group-host", ref: group.hostRef },
        React.createElement(CobrowserPrivatePane, {
          group,
          paneProps: { paneActive: true, hideModeSwitcher: true },
          toggle: null,
        }),
      );
    }

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(StrictMode, null, React.createElement(Harness)));
    });
    await act(async () => { flushRaf(); });

    const getTabs = () => Array.from(doc.querySelectorAll(".cobrowser-private-pane .browser-tab"));

    // Enter on active private tab 1 -> hides address bar & expands layout bounds
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);
    assert.equal(calls.layouts.at(-1).y, 70);
    assert.equal(calls.activate.length, 0);

    // Space on inactive private tab 2 -> switches ONLY, address bar stays hidden
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.deepEqual(calls.activate, ["p-2"]);
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);

    // Enter on close button inside active private tab 2 -> ignored for address bar toggle
    await act(async () => {
      getTabs()[1].querySelector(".browser-tab-close").dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);

    // Space on active private tab 2 -> restores address bar & shrinks layout bounds
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.ok(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"));
    assert.equal(calls.layouts.at(-1).y, 120);

    await act(async () => { root.unmount(); });
  });
});

test("K1 + M1 (StrictMode): StandaloneCobrowserPane Enter/Space toggles active tab, switches inactive tab, guards close & input", async () => {
  const StandaloneCobrowserPane = loadModule(
    path.join(ROOT, "src", "components", "StandaloneCobrowserPane.jsx"),
    {
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { bounds: [], activate: [] };
    const tabs = [
      { id: "s-1", title: "S1", url: "https://s1.example.com/" },
      { id: "s-2", title: "S2", url: "https://s2.example.com/" },
    ];
    let activeId = "s-1";

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("standalone-cobrowser__viewport")) {
        const top = doc.querySelector(".standalone-cobrowser__toolbar") ? 88 : 40;
        return { x: 0, y: top, left: 0, top, right: 800, bottom: 600, width: 800, height: 600 - top, toJSON() { return this; } };
      }
      return origRect.call(this);
    };

    win.browser = {
      attachUI: async () => ({ ok: true }),
      detachUI: async () => ({ ok: true }),
      setVisible: async () => ({ ok: true }),
      setBounds: async (b) => { calls.bounds.push(b); return { ok: true }; },
      onState: () => () => {},
      onWebAuthnWaiting: () => () => {},
      getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
      command: async (cmd, args) => {
        if (cmd === "tab.list") return { ok: true, result: { tabs, activeId } };
        if (cmd === "tab.activate") {
          calls.activate.push(args.id);
          activeId = args.id;
          return { ok: true, result: { tabs, activeId } };
        }
        return { ok: true, result: { tabs, activeId } };
      },
    };

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(StrictMode, null, React.createElement(StandaloneCobrowserPane, { active: true })));
    });
    await act(async () => { flushRaf(); });

    const getTabs = () => Array.from(doc.querySelectorAll(".standalone-cobrowser__tab"));
    assert.equal(getTabs()[0].getAttribute("tabindex"), "0");
    assert.equal(getTabs()[1].getAttribute("tabindex"), "0");

    // Enter on active standalone tab 1 -> hides toolbar & expands bounds
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);
    assert.equal(calls.bounds.at(-1).y, 40);
    assert.equal(calls.activate.length, 0);

    // Space on inactive standalone tab 2 -> switches ONLY
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.deepEqual(calls.activate, ["s-2"]);
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    // Enter on close button inside active tab 2 -> does NOT toggle
    await act(async () => {
      getTabs()[1].querySelector(".standalone-cobrowser__tab-close").dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    // Space on active standalone tab 2 -> restores toolbar & shrinks bounds
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.ok(doc.querySelector(".standalone-cobrowser__toolbar"));
    assert.equal(calls.bounds.at(-1).y, 88);

    await act(async () => { root.unmount(); });
  });
});

test("StandaloneCobrowserPane: uncommitted address draft survives hide/show without navigating, and syncs on URL change or tab switch while hidden", async () => {
  const StandaloneCobrowserPane = loadModule(
    path.join(ROOT, "src", "components", "StandaloneCobrowserPane.jsx"),
    {
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { navigate: [], activate: [] };
    let stateCb = null;
    let tabs = [
      { id: "s-1", title: "S1", url: "https://s1.example.com/" },
      { id: "s-2", title: "S2", url: "https://s2.example.com/" },
    ];
    let activeId = "s-1";

    win.browser = {
      attachUI: async () => ({ ok: true }),
      detachUI: async () => ({ ok: true }),
      setVisible: async () => ({ ok: true }),
      setBounds: async () => ({ ok: true }),
      onState: (cb) => { stateCb = cb; return () => { stateCb = null; }; },
      onWebAuthnWaiting: () => () => {},
      getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
      command: async (cmd, args) => {
        if (cmd === "tab.list") return { ok: true, result: { tabs, activeId } };
        if (cmd === "navigate") { calls.navigate.push(args); return { ok: true, result: { tabs, activeId } }; }
        if (cmd === "tab.activate") {
          calls.activate.push(args.id);
          activeId = args.id;
          return { ok: true, result: { tabs, activeId } };
        }
        return { ok: true, result: { tabs, activeId } };
      },
    };

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(StrictMode, null, React.createElement(StandaloneCobrowserPane, { active: true })));
    });
    await act(async () => { flushRaf(); });

    const getTabs = () => Array.from(doc.querySelectorAll(".standalone-cobrowser__tab"));
    const setInputValue = async (val) => {
      const input = doc.querySelector(".standalone-cobrowser__address-input");
      const nativeSetter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set;
      await act(async () => {
        input.dispatchEvent(new win.FocusEvent("focus", { bubbles: true }));
        nativeSetter.call(input, val);
        input.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
    };

    // 1. Type uncommitted draft -> hide -> show on same tab -> draft preserved & 0 navigate commands
    await setInputValue("https://uncommitted-draft.example");
    assert.equal(doc.querySelector(".standalone-cobrowser__address-input").value, "https://uncommitted-draft.example");

    await act(async () => {
      getTabs()[0].dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    await act(async () => {
      getTabs()[0].dispatchEvent(new win.KeyboardEvent("keydown", { key: "Spacebar", bubbles: true, cancelable: true }));
      flushRaf();
    });
    assert.equal(
      doc.querySelector(".standalone-cobrowser__address-input").value,
      "https://uncommitted-draft.example",
      "uncommitted draft must be preserved across hide/show (matching original blur semantics)",
    );
    assert.equal(calls.navigate.length, 0, "hide/show must never trigger navigation");

    // 2. While hidden, page URL updates via onState -> re-show displays updated page URL
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    await act(async () => {
      tabs = [
        { id: "s-1", title: "S1 Navigated", url: "https://s1-updated.example.com/" },
        { id: "s-2", title: "S2", url: "https://s2.example.com/" },
      ];
      stateCb?.({ groupKey: "__global__", tabs, activeId });
      flushRaf();
    });
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(
      doc.querySelector(".standalone-cobrowser__address-input").value,
      "https://s1-updated.example.com/",
      "URL change while toolbar hidden must sync cleanly",
    );

    // 3. Type another draft -> hide -> switch to tab 2 -> re-show displays tab 2 URL
    await setInputValue("unsaved-tab1-query");
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    await act(async () => {
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.deepEqual(calls.activate, ["s-2"]);

    await act(async () => {
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(
      doc.querySelector(".standalone-cobrowser__address-input").value,
      "https://s2.example.com/",
      "tab switch while toolbar hidden must sync to newly active tab URL",
    );
    assert.equal(calls.navigate.length, 0);

    await act(async () => { root.unmount(); });
  });
});

test("K1 shared v2 sleeping/restoring/failed tab: Enter/Space preserves recovery behavior instead of toggling address bar", async () => {
  const realTabDragMod = loadModule(path.join(ROOT, "src", "flops-chat-ui", "tabDragSession.js"));
  const CobrowserPane = loadModule(
    path.join(ROOT, "src", "components", "CobrowserPane.jsx"),
    {
      "src/flops-chat-ui/index.js": {
        __esModule: true,
        TAB_DRAG_MIMES: realTabDragMod.TAB_DRAG_MIMES,
        tabDragSession: realTabDragMod.tabDragSession,
        applyTabReorder: (ids) => ids,
        computeTabReorderSlot: () => null,
      },
      "src/components/CobrowserPrivatePane.jsx": {
        __esModule: true,
        default: () => null,
        usePrivateGroup: () => ({
          state: { selected: false, tabs: [], active: null, permissions: { requests: [], labels: {} } },
          ready: true,
          error: "",
          command: async () => ({ ok: true }),
          hostRef: { current: null },
          viewportRef: { current: null },
          syncLayout: () => {},
        }),
        PrivateGroupToggle: () => null,
      },
      "src/components/CobrowserSettingsModal.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
      "src/components/CobrowserTabIcon.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDeviceBar.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
      "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
      "src/cocoder-ui-core/lib/cocoderFs.js": {
        __esModule: true,
        cocoderListDevices: async () => [
          {
            deviceId: "dev-1",
            device_id: "dev-1",
            name: "Local Mac",
            online: true,
            capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"],
          },
        ],
        cocoderStatFile: async () => ({ exists: false }),
        isPathWithinRoot: () => false,
        pathDirname: (p) => p,
      },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    let browserStateCb = null;
    let openAttempts = 0;
    let pendingOpenFail = null;

    const sharedTabs = [
      {
        shared_tab_id: "st-sleep",
        title: "Sleeping Shared Page",
        canonical_url: "https://sleep.example.com/",
        generation: 1,
        instances: [{ device_id: "dev-1", window_id: "w-sleep" }],
      },
    ];
    let localTabs = [];
    let activeId = null;

    const prevFetch = globalThis.fetch;
    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl || "");
      if (url.includes("/shared_tabs/instances/open") || url.includes("/shared_tabs/open")) {
        openAttempts += 1;
        if (openAttempts === 1) {
          return new Promise((resolve) => {
            pendingOpenFail = () => {
              resolve({ ok: false, status: 503, json: async () => ({ error: "offline" }), text: async () => '{"error":"offline"}' });
            };
          });
        }
        const payload = { ok: true, shared_tab: sharedTabs[0] };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/shared_tabs")) {
        const payload = { shared_tabs: sharedTabs, shared_selection: { shared_tab_id: "st-sleep", revision: 1 } };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/api/cobrowser/exec")) {
        const body = JSON.parse(String(init?.body || "{}"));
        const result = body.command === "get_state" ? { ok: true, tabs: localTabs, activeId } : { ok: true };
        const payload = { ok: true, result };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/api/cobrowser/windows")) {
        return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.flopsCore = {
      getCobrowserZoom: async () => ({ zoom: 1 }),
      browser: {
        identify: () => {},
        attachUI: () => {},
        detachUI: () => {},
        setBounds: async () => ({ ok: true }),
        setVisible: async () => ({ ok: true }),
        onState: (cb) => { browserStateCb = cb; return () => { browserStateCb = null; }; },
        onZoom: () => () => {},
        onActivity: () => () => {},
        onBookmarksChanged: () => () => {},
        onBookmarkOpened: () => () => {},
        onWebAuthnWaiting: () => () => {},
        getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
        command: async (cmd) => {
          if (cmd === "bookmarks.list") return { ok: true, result: { bookmarks: [] } };
          return { ok: true, result: {} };
        },
      },
    };

    const waitTicks = async () => {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(
            StrictMode,
            null,
            React.createElement(CobrowserPane, {
              conversationId: "conv-sleep",
              paneActive: true,
              hideModeSwitcher: true,
              session: {
                device_id: "dev-1",
                server_base_url: "https://api.example.invalid",
                access_token: "tok-sleep",
                user_id: "u-1",
              },
            }),
          ),
        );
        await waitTicks();
        flushRaf();
      });

      const sleepTab = () => doc.querySelector('[data-cobrowser-tab="st-sleep"]');
      assert.ok(sleepTab()?.classList.contains("is-active"), "shared v2 sleeping/restoring tab is active");
      assert.ok(doc.querySelector(".cobrowser-addressbar"), "address bar visible while restoring");
      assert.ok(openAttempts >= 1, "initial restore request started");

      // 1. While restoring (localTab not yet materialized): Enter & Space MUST NOT hide address bar
      await act(async () => {
        sleepTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        sleepTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.ok(
        doc.querySelector(".cobrowser-addressbar"),
        "Enter/Space on restoring shared v2 tab must NOT hide address bar",
      );

      // 2. Fail the first open -> sharedRestoreState becomes "failed";
      //    Enter on active failed tab MUST retry recovery (strictly incrementing openAttempts) instead of hiding address bar!
      await act(async () => {
        pendingOpenFail?.();
        pendingOpenFail = null;
        await waitTicks();
        flushRaf();
      });
      const attemptsBeforeEnter = openAttempts;
      await act(async () => {
        sleepTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await waitTicks();
        flushRaf();
      });
      assert.ok(
        doc.querySelector(".cobrowser-addressbar"),
        "Enter on failed shared v2 tab must NOT hide address bar",
      );
      assert.equal(
        openAttempts,
        attemptsBeforeEnter + 1,
        "Enter on failed shared v2 tab must strictly retry recovery via /shared_tabs/open",
      );

      // 3. Two-phase materialization -> async tab.activate:
      //    Phase 2: localTab materializes in `tabs`, but activeId is NOT yet w-sleep (async activation in flight) ->
      //    BOTH click and Enter/Space MUST still fall through to selectSharedTab (not toggle address bar)!
      await act(async () => {
        localTabs = [
          {
            id: "w-sleep",
            sharedTabId: "st-sleep",
            title: "Sleeping Shared Page",
            url: "https://sleep.example.com/",
            ownerConversationId: "conv-sleep",
          },
          {
            id: "w-other",
            title: "Other Page",
            url: "https://other.example.com/",
            ownerConversationId: "conv-sleep",
          },
        ];
        activeId = "w-other";
        browserStateCb?.({ groupKey: "conv-sleep", tabs: localTabs, activeId });
        await waitTicks();
        flushRaf();
      });
      await act(async () => {
        sleepTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        sleepTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.ok(
        doc.querySelector(".cobrowser-addressbar"),
        "Phase 2 (materialized but activeId !== windowId): click/Enter must NOT toggle address bar",
      );

      //    Phase 3: once activeId settles on w-sleep -> BOTH Enter and mouse click toggle address bar normally!
      await act(async () => {
        activeId = "w-sleep";
        browserStateCb?.({ groupKey: "conv-sleep", tabs: localTabs, activeId });
        await waitTicks();
        flushRaf();
      });
      await act(async () => {
        sleepTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        flushRaf();
      });
      assert.equal(
        doc.querySelector(".cobrowser-addressbar"),
        null,
        "Phase 3 (live & active): Enter toggles address bar off",
      );
      await act(async () => {
        sleepTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.ok(
        doc.querySelector(".cobrowser-addressbar"),
        "Phase 3 (live & active): mouse click toggles address bar back on",
      );
    } finally {
      pendingOpenFail?.();
      await act(async () => { root.unmount(); });
      globalThis.fetch = prevFetch;
    }
  });
});

test("shared v2 authoritative gate: late failure after switch-to-remote or close-local-only NEVER locks active tab; handles offline, special newtab placeholder, and HOME_URL", async () => {
  const realTabDragMod = loadModule(path.join(ROOT, "src", "flops-chat-ui", "tabDragSession.js"));
  const waitTicks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  let currentMockDevices = [];
  const CobrowserPane = loadModule(
    path.join(ROOT, "src", "components", "CobrowserPane.jsx"),
    {
      "src/flops-chat-ui/index.js": {
        __esModule: true,
        TAB_DRAG_MIMES: realTabDragMod.TAB_DRAG_MIMES,
        tabDragSession: realTabDragMod.tabDragSession,
        applyTabReorder: (ids) => ids,
        computeTabReorderSlot: () => null,
      },
      "src/components/CobrowserPrivatePane.jsx": {
        __esModule: true,
        default: () => null,
        usePrivateGroup: () => ({
          state: { selected: false, tabs: [], active: null, permissions: { requests: [], labels: {} } },
          ready: true,
          error: "",
          command: async () => ({ ok: true }),
          hostRef: { current: null },
          viewportRef: { current: null },
          syncLayout: () => {},
        }),
        PrivateGroupToggle: () => null,
      },
      "src/components/CobrowserSettingsModal.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
      "src/components/CobrowserTabIcon.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDeviceBar.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
      "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": { __esModule: true, CocoderPortIndicator: () => null, openPortForwardDialog: () => {} },
      "src/cocoder-ui-core/lib/cocoderFs.js": {
        __esModule: true,
        cocoderListDevices: async () => currentMockDevices,
        cocoderStatFile: async () => ({ exists: false }),
        isPathWithinRoot: () => false,
        pathDirname: (p) => p,
      },
      __authGateCacheKey: true,
    },
  ).default;

  // Case A: Special `newtab` placeholder on a real webpage URL -> must stay in recovery (NOT toggle);
  //         HOME_URL (`flops://newtab/`) -> default kind (MUST allow toggle on both mouse & Enter/Space)
  {
    currentMockDevices = [
      { deviceId: "dev-1", name: "Local", online: true, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] },
    ];
    await withDom(async ({ win, doc, flushRaf }) => {
      let selectedId = "st-real";
      let rev = 1;
      const sharedTabs = [
        {
          shared_tab_id: "st-real",
          title: "Real Page With Newtab Placeholder",
          canonical_url: "https://real.example.com/",
          generation: 1,
          instances: [{ device_id: "dev-1", window_id: "w-real" }],
        },
        {
          shared_tab_id: "st-home",
          title: "新标签页",
          canonical_url: "flops://newtab/",
          generation: 1,
          instances: [{ device_id: "dev-1", window_id: "w-home" }],
        },
      ];
      // Note: tabs ONLY has a `special: "newtab"` placeholder for st-real, and NO tab yet for st-home!
      const localTabs = [
        { id: "w-nt-placeholder", sharedTabId: "st-real", special: "newtab", title: "新标签页", url: "flops://newtab", ownerConversationId: "conv-a" },
      ];
      const activeId = "w-nt-placeholder";
      let pendingOpen = null;

      const prevFetch = globalThis.fetch;
      const mockFetch = async (rawUrl, init) => {
        const url = String(rawUrl || "");
        if (url.includes("/shared_tabs/instances/open")) {
          return new Promise((resolve) => {
            pendingOpen = () => resolve({ ok: false, status: 503, json: async () => ({}), text: async () => "{}" });
          });
        }
        if (url.includes("/shared_tabs/select")) {
          const body = JSON.parse(String(init?.body || "{}"));
          selectedId = body.shared_tab_id;
          rev += 1;
          const payload = { ok: true, shared_selection: { shared_tab_id: selectedId, revision: rev } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/shared_tabs")) {
          const payload = { shared_tabs: sharedTabs, shared_selection: { shared_tab_id: selectedId, revision: rev } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/api/cobrowser/exec")) {
          const body = JSON.parse(String(init?.body || "{}"));
          const result = body.command === "get_state" ? { ok: true, tabs: localTabs, activeId } : { ok: true };
          const payload = { ok: true, result };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/api/cobrowser/windows")) {
          return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
      };
      win.fetch = mockFetch;
      globalThis.fetch = mockFetch;

      win.flopsCore = {
        getCobrowserZoom: async () => ({ zoom: 1 }),
        browser: {
          identify: () => {},
          attachUI: () => {},
          detachUI: () => {},
          setBounds: async () => ({ ok: true }),
          setVisible: async () => ({ ok: true }),
          onState: () => () => {},
          onZoom: () => () => {},
          onActivity: () => () => {},
          onBookmarksChanged: () => () => {},
          onBookmarkOpened: () => () => {},
          onWebAuthnWaiting: () => () => {},
          getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
          command: async (cmd) => (cmd === "bookmarks.list" ? { ok: true, result: { bookmarks: [] } } : { ok: true, result: {} }),
        },
      };

      const root = createRoot(doc.getElementById("root"));
      try {
        await act(async () => {
          root.render(
            React.createElement(
              StrictMode,
              null,
              React.createElement(CobrowserPane, {
                conversationId: "conv-a",
                paneActive: true,
                hideModeSwitcher: true,
                session: { device_id: "dev-1", server_base_url: "https://api.example.invalid", access_token: "tok", user_id: "u-1" },
              }),
            ),
          );
          await waitTicks();
          flushRaf();
        });

        const realTab = () => doc.querySelector('[data-cobrowser-tab="st-real"]');
        const homeTab = () => doc.querySelector('[data-cobrowser-tab="st-home"]');
        assert.ok(realTab()?.classList.contains("is-active"));

        // Special newtab placeholder on real URL: even though activeId === w-nt-placeholder,
        // sharedTabSelection returns { kind: "restore" } -> mouse click & Enter/Space MUST NOT toggle address bar!
        await act(async () => {
          realTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          realTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          realTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
          flushRaf();
        });
        assert.ok(
          doc.querySelector(".cobrowser-addressbar"),
          "special newtab placeholder on real webpage URL must preserve recovery (must NOT toggle address bar)",
        );

        // Switch to HOME_URL (`flops://newtab/`) -> sharedTabSelection returns { kind: "default" } ->
        // even with no dedicated localTab in `tabs`, BOTH mouse click and Enter/Space MUST toggle address bar!
        await act(async () => {
          homeTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          await waitTicks();
          flushRaf();
        });
        assert.ok(homeTab()?.classList.contains("is-active"));

        await act(async () => {
          homeTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          flushRaf();
        });
        assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "HOME_URL active tab Enter hides address bar");

        await act(async () => {
          homeTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          flushRaf();
        });
        assert.ok(doc.querySelector(".cobrowser-addressbar"), "HOME_URL active tab click restores address bar");
      } finally {
        pendingOpen?.();
        await act(async () => { root.unmount(); });
        globalThis.fetch = prevFetch;
      }
    });
  }

  // Case B: Offline / no local host (`online: false` -> `!localCanHostSharedTabs`) MUST NOT dead-lock active tab!
  {
    currentMockDevices = [
      { deviceId: "dev-1", name: "Offline Local", online: false, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] },
    ];
    await withDom(async ({ win, doc, flushRaf }) => {
      const sharedTabs = [
        {
          shared_tab_id: "st-off",
          title: "Offline Shared Page",
          canonical_url: "https://offline.example.com/",
          generation: 1,
          instances: [{ device_id: "dev-1", window_id: "w-off" }],
        },
      ];
      const prevFetch = globalThis.fetch;
      const mockFetch = async (rawUrl) => {
        const url = String(rawUrl || "");
        if (url.includes("/shared_tabs")) {
          const payload = { shared_tabs: sharedTabs, shared_selection: { shared_tab_id: "st-off", revision: 1 } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/api/cobrowser/exec")) {
          const payload = { ok: true, result: { ok: true, tabs: [], activeId: null } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
      };
      win.fetch = mockFetch;
      globalThis.fetch = mockFetch;

      win.flopsCore = {
        getCobrowserZoom: async () => ({ zoom: 1 }),
        browser: {
          identify: () => {},
          attachUI: () => {},
          detachUI: () => {},
          setBounds: async () => ({ ok: true }),
          setVisible: async () => ({ ok: true }),
          onState: () => () => {},
          onZoom: () => () => {},
          onActivity: () => () => {},
          onBookmarksChanged: () => () => {},
          onBookmarkOpened: () => () => {},
          onWebAuthnWaiting: () => () => {},
          getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
          command: async (cmd) => (cmd === "bookmarks.list" ? { ok: true, result: { bookmarks: [] } } : { ok: true, result: {} }),
        },
      };

      const root = createRoot(doc.getElementById("root"));
      try {
        await act(async () => {
          root.render(
            React.createElement(
              StrictMode,
              null,
              React.createElement(CobrowserPane, {
                conversationId: "conv-off",
                paneActive: true,
                hideModeSwitcher: true,
                session: { device_id: "dev-1", server_base_url: "https://api.example.invalid", access_token: "tok", user_id: "u-1" },
              }),
            ),
          );
          await waitTicks();
          flushRaf();
        });

        const offTab = () => doc.querySelector('[data-cobrowser-tab="st-off"]');
        assert.ok(offTab()?.classList.contains("is-active"));
        await act(async () => {
          offTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          flushRaf();
        });
        assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "offline unhostable tab Enter toggles address bar (never dead-locked)");
        await act(async () => {
          offTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          flushRaf();
        });
        assert.ok(doc.querySelector(".cobrowser-addressbar"), "offline unhostable tab click restores address bar");
      } finally {
        await act(async () => { root.unmount(); });
        globalThis.fetch = prevFetch;
      }
    });
  }

  // Case C: Late async openSharedTabHere failure after (1) close-local-only (`markedLocallyClosed`)
  //         OR (2) switching to remote live view (`isCross = true`) MUST NOT lock active tab!
  {
    currentMockDevices = [
      { deviceId: "dev-1", name: "Local", online: true, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] },
      { deviceId: "dev-remote", name: "Remote", online: true, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] },
    ];
    await withDom(async ({ win, doc, flushRaf }) => {
      let pendingLocalOpenFail = null;
      const sharedTab = {
        shared_tab_id: "st-late",
        title: "Dual-Device Page",
        canonical_url: "https://dual.example.com/",
        generation: 1,
        instances: [
          { device_id: "dev-1", window_id: "w-local" },
          { device_id: "dev-remote", window_id: "w-remote" },
        ],
      };

      const frameWaiters = [];
      const prevFetch = globalThis.fetch;
      const mockFetch = async (rawUrl, init) => {
        const url = String(rawUrl || "");
        if (url.includes("/shared_tabs/instances/open")) {
          return new Promise((resolve) => {
            pendingLocalOpenFail = () => resolve({ ok: false, status: 503, json: async () => ({}), text: async () => "{}" });
          });
        }
        if (url.includes("/shared_tabs/instances/close")) {
          const payload = { ok: true };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/shared_tabs")) {
          // Deliberately keep stale `dev-1` instance in server list to prove `markedLocallyClosed` alone protects against late failure!
          const payload = { shared_tabs: [sharedTab], shared_selection: { shared_tab_id: "st-late", revision: 1 } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/api/cobrowser/exec")) {
          const body = JSON.parse(String(init?.body || "{}"));
          if (body.command === "frame.start" || body.command === "frame.next") {
            return new Promise((resolve) => {
              frameWaiters.push(() =>
                resolve({ ok: true, status: 200, json: async () => ({ ok: false, error: "stopped" }), text: async () => '{"ok":false}' }),
              );
            });
          }
          if (body.device_id === "dev-remote" && body.command === "get_state") {
            const payload = {
              ok: true,
              result: {
                ok: true,
                tabs: [{ id: "w-remote", sharedTabId: "st-late", title: "Dual-Device Page", url: "https://dual.example.com/" }],
                activeId: "w-remote",
              },
            };
            return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
          }
          const payload = { ok: true, result: { ok: true, tabs: [], activeId: null } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
      };
      win.fetch = mockFetch;
      globalThis.fetch = mockFetch;

      win.flopsCore = {
        getCobrowserZoom: async () => ({ zoom: 1 }),
        browser: {
          identify: () => {},
          attachUI: () => {},
          detachUI: () => {},
          setBounds: async () => ({ ok: true }),
          setVisible: async () => ({ ok: true }),
          onState: () => () => {},
          onZoom: () => () => {},
          onActivity: () => () => {},
          onBookmarksChanged: () => () => {},
          onBookmarkOpened: () => () => {},
          onWebAuthnWaiting: () => () => {},
          getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
          command: async (cmd) => (cmd === "bookmarks.list" ? { ok: true, result: { bookmarks: [] } } : { ok: true, result: {} }),
        },
      };

      const root = createRoot(doc.getElementById("root"));
      try {
        await act(async () => {
          root.render(
            React.createElement(
              StrictMode,
              null,
              React.createElement(CobrowserPane, {
                conversationId: "conv-late",
                paneActive: true,
                hideModeSwitcher: true,
                session: { device_id: "dev-1", server_base_url: "https://api.example.invalid", access_token: "tok", user_id: "u-1" },
              }),
            ),
          );
          await waitTicks();
          flushRaf();
        });

        const lateTab = () => doc.querySelector('[data-cobrowser-tab="st-late"]');
        assert.ok(lateTab()?.classList.contains("is-active"));
        assert.ok(typeof pendingLocalOpenFail === "function", "local openSharedTabHere is in flight");

        // Open tab context menu -> expand close submenu -> trigger "只关闭 本机" (sets locallyClosedSharedTabsRef -> markedLocallyClosed)
        await act(async () => {
          lateTab().dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
        });
        const moreCloseBtn = doc.querySelector(".cobrowser-tab-ctx-dropdown__more-btn");
        assert.ok(moreCloseBtn, "context menu contains 更多关闭选项 button");
        await act(async () => {
          moreCloseBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        });
        const closeLocalBtn = Array.from(doc.querySelectorAll(".cobrowser-instance-close-row__button")).find((b) =>
          (b.getAttribute("aria-label") || "").includes("本机"),
        );
        assert.ok(closeLocalBtn, "close submenu contains 关闭本机网页实体 button");
        await act(async () => {
          closeLocalBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          await waitTicks();
          flushRaf();
        });

        // Now resolve the stale in-flight local open with 503 failure -> writes stale sharedRestoreState!
        await act(async () => {
          pendingLocalOpenFail();
          pendingLocalOpenFail = null;
          await waitTicks();
          flushRaf();
        });

        // Active tab MUST NOT be locked by stale failure after 仅关闭本机: Enter & mouse click toggle address bar!
        await act(async () => {
          lateTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          flushRaf();
        });
        assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "late failure after 仅关闭本机 must NOT lock Enter toggle");

        await act(async () => {
          lateTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          flushRaf();
        });
        assert.ok(doc.querySelector(".cobrowser-addressbar"), "late failure after 仅关闭本机 must NOT lock mouse toggle");

        // Now switch to viewing the Remote device (`isCross = true`) via preview card's 远程查看 button:
        const viewRemoteBtn = Array.from(doc.querySelectorAll("button")).find((b) => b.textContent.trim() === "远程查看");
        assert.ok(viewRemoteBtn, "preview card renders 远程查看 button");
        await act(async () => {
          viewRemoteBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          await waitTicks();
          flushRaf();
        });
        // Remote live tab active despite stale local sharedRestoreState -> Space & click toggle address bar!
        await act(async () => {
          lateTab().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
          flushRaf();
        });
        assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "remote view must NOT be locked by stale local failure (Space)");
        await act(async () => {
          lateTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          flushRaf();
        });
        assert.ok(doc.querySelector(".cobrowser-addressbar"), "remote view must NOT be locked by stale local failure (click)");
      } finally {
        pendingLocalOpenFail?.();
        while (frameWaiters.length) frameWaiters.pop()?.();
        await act(async () => { root.unmount(); });
        globalThis.fetch = prevFetch;
      }
    });
  }

  // Case D: Late async openSharedTabHere failure arrives AFTER switching to remote view (`isCross = true`):
  //         must NOT lock remote active tab on either mouse click or Enter/Space!
  {
    currentMockDevices = [
      { deviceId: "dev-1", name: "Local", online: true, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] },
      { deviceId: "dev-remote", name: "Remote", online: true, capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"] },
    ];
    await withDom(async ({ win, doc, flushRaf }) => {
      let pendingLocalOpenFail = null;
      const frameWaiters = [];
      const sharedTab = {
        shared_tab_id: "st-late-remote",
        title: "Remote After Late Failure",
        canonical_url: "https://remote-late.example.com/",
        generation: 1,
        instances: [
          { device_id: "dev-1", window_id: "w-local" },
          { device_id: "dev-remote", window_id: "w-remote" },
        ],
      };

      const prevFetch = globalThis.fetch;
      const mockFetch = async (rawUrl, init) => {
        const url = String(rawUrl || "");
        if (url.includes("/shared_tabs/instances/open")) {
          return new Promise((resolve) => {
            pendingLocalOpenFail = () => resolve({ ok: false, status: 503, json: async () => ({}), text: async () => "{}" });
          });
        }
        if (url.includes("/shared_tabs/instances/close")) {
          return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
        }
        if (url.includes("/shared_tabs")) {
          const payload = { shared_tabs: [sharedTab], shared_selection: { shared_tab_id: "st-late-remote", revision: 1 } };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.includes("/api/cobrowser/exec")) {
          const body = JSON.parse(String(init?.body || "{}"));
          if (body.command === "frame.start" || body.command === "frame.next") {
            return new Promise((resolve) => {
              frameWaiters.push(() =>
                resolve({ ok: true, status: 200, json: async () => ({ ok: false, error: "stopped" }), text: async () => '{"ok":false}' }),
              );
            });
          }
          if (body.device_id === "dev-remote" && body.command === "get_state") {
            const payload = {
              ok: true,
              result: {
                ok: true,
                tabs: [{ id: "w-remote", sharedTabId: "st-late-remote", title: "Remote After Late Failure", url: "https://remote-late.example.com/" }],
                activeId: "w-remote",
              },
            };
            return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, tabs: [], activeId: null } }), text: async () => '{"ok":true,"result":{"ok":true,"tabs":[],"activeId":null}}' };
        }
        return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
      };
      win.fetch = mockFetch;
      globalThis.fetch = mockFetch;

      win.flopsCore = {
        getCobrowserZoom: async () => ({ zoom: 1 }),
        browser: {
          identify: () => {},
          attachUI: () => {},
          detachUI: () => {},
          setBounds: async () => ({ ok: true }),
          setVisible: async () => ({ ok: true }),
          onState: () => () => {},
          onZoom: () => () => {},
          onActivity: () => () => {},
          onBookmarksChanged: () => () => {},
          onBookmarkOpened: () => () => {},
          onWebAuthnWaiting: () => () => {},
          getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
          command: async (cmd) => (cmd === "bookmarks.list" ? { ok: true, result: { bookmarks: [] } } : { ok: true, result: {} }),
        },
      };

      const root = createRoot(doc.getElementById("root"));
      try {
        await act(async () => {
          root.render(
            React.createElement(
              StrictMode,
              null,
              React.createElement(CobrowserPane, {
                conversationId: "conv-late-remote",
                paneActive: true,
                hideModeSwitcher: true,
                session: { device_id: "dev-1", server_base_url: "https://api.example.invalid", access_token: "tok", user_id: "u-1" },
              }),
            ),
          );
          await waitTicks();
          flushRaf();
        });

        const tabEl = () => doc.querySelector('[data-cobrowser-tab="st-late-remote"]');
        assert.ok(typeof pendingLocalOpenFail === "function", "local open in flight");

        // Close local only -> click 远程查看 BEFORE local open fails!
        await act(async () => {
          tabEl().dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
        });
        const moreCloseBtn2 = doc.querySelector(".cobrowser-tab-ctx-dropdown__more-btn");
        assert.ok(moreCloseBtn2, "context menu contains 更多关闭选项 button");
        await act(async () => {
          moreCloseBtn2.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        });
        const closeLocalBtn2 = Array.from(doc.querySelectorAll(".cobrowser-instance-close-row__button")).find((b) =>
          (b.getAttribute("aria-label") || "").includes("本机"),
        );
        assert.ok(closeLocalBtn2, "close submenu contains 关闭本机网页实体 button");
        await act(async () => {
          closeLocalBtn2.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          await waitTicks();
          flushRaf();
        });
        const viewRemoteBtn = Array.from(doc.querySelectorAll("button")).find((b) => b.textContent.trim() === "远程查看");
        assert.ok(viewRemoteBtn, "远程查看 button visible");
        await act(async () => {
          viewRemoteBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          await waitTicks();
          flushRaf();
        });

        // NOW fail the old local openSharedTabHere while ALREADY viewing remote (`isCross === true`)!
        await act(async () => {
          pendingLocalOpenFail();
          pendingLocalOpenFail = null;
          await waitTicks();
          flushRaf();
        });

        // Remote active tab MUST remain toggleable on both Enter and mouse click!
        await act(async () => {
          tabEl().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          flushRaf();
        });
        assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "late local failure arriving during remote view must NOT lock Enter toggle");
        await act(async () => {
          tabEl().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
          flushRaf();
        });
        assert.ok(doc.querySelector(".cobrowser-addressbar"), "late local failure arriving during remote view must NOT lock mouse toggle");
      } finally {
        pendingLocalOpenFail?.();
        while (frameWaiters.length) frameWaiters.pop()?.();
        await act(async () => { root.unmount(); });
        globalThis.fetch = prevFetch;
      }
    });
  }
});
