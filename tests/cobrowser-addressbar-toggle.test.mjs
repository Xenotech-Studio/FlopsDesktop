/**
 * Independent real React component regression tests for active-tab click
 * address-bar toggling across:
 *   1. Main window ordinary CoBrowser (`CobrowserPane.jsx`) — webpage tabs + internal management tabs
 *   2. Main window private CoBrowser (`CobrowserPrivatePane.jsx`)
 *   3. Standalone local CoBrowser (`StandaloneCobrowserPane.jsx`)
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

function withDom(fn) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/",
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
    FocusEvent: globalThis.FocusEvent,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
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
  const fakeCancelRaf = (id) => {
    rafQueue.delete(id);
  };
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
  globalThis.Event = win.Event;
  globalThis.FocusEvent = win.FocusEvent;
  globalThis.ResizeObserver = FakeObserver;
  globalThis.MutationObserver = FakeObserver;
  globalThis.IntersectionObserver = FakeObserver;
  globalThis.requestAnimationFrame = fakeRaf;
  globalThis.cancelAnimationFrame = fakeCancelRaf;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    Object.assign(globalThis, prev);
    win.close();
  };

  return Promise.resolve()
    .then(() => fn({ dom, win, doc, flushRaf }))
    .finally(cleanup);
}

const { TAB_DRAG_CLICK_SUPPRESS_MS } = loadModule(
  path.join(ROOT, "src", "components", "CobrowserChromeShared.jsx"),
);

test("StandaloneCobrowserPane: active tab toggles toolbar, syncs bounds, guards close/middle/right & restores on 0 tabs", async () => {
  const StandaloneCobrowserPane = loadModule(
    path.join(ROOT, "src", "components", "StandaloneCobrowserPane.jsx"),
    {
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { bounds: [], commands: [] };
    let stateCb = null;
    let tabs = [
      { id: "s-1", title: "One", url: "https://one.example.com/", canGoBack: false, canGoForward: false, loading: false },
      { id: "s-2", title: "Two", url: "https://two.example.com/", canGoBack: false, canGoForward: false, loading: false },
    ];
    let activeId = "s-1";

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("standalone-cobrowser__viewport")) {
        const hasToolbar = Boolean(doc.querySelector(".standalone-cobrowser__toolbar"));
        const top = hasToolbar ? 88 : 40;
        return {
          x: 0,
          y: top,
          left: 0,
          top,
          right: 800,
          bottom: 600,
          width: 800,
          height: 600 - top,
          toJSON() {
            return this;
          },
        };
      }
      return origRect.call(this);
    };

    win.browser = {
      attachUI: async () => ({ ok: true }),
      detachUI: async () => ({ ok: true }),
      setVisible: async () => ({ ok: true }),
      setBounds: async (b) => {
        calls.bounds.push(b);
        return { ok: true };
      },
      onState: (cb) => {
        stateCb = cb;
        return () => {
          stateCb = null;
        };
      },
      onWebAuthnWaiting: () => () => {},
      getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
      command: async (cmd, args) => {
        calls.commands.push({ cmd, args });
        if (cmd === "tab.list") return { ok: true, result: { tabs, activeId } };
        if (cmd === "tab.activate") {
          activeId = args.id;
          return { ok: true, result: { tabs, activeId } };
        }
        if (cmd === "tab.close") {
          tabs = tabs.filter((t) => t.id !== args.id);
          activeId = tabs[0]?.id || null;
          return { ok: true, result: { tabs, activeId } };
        }
        return { ok: true, result: { tabs, activeId } };
      },
    };

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(StandaloneCobrowserPane, { active: true }));
    });
    await act(async () => {
      flushRaf();
    });

    assert.ok(doc.querySelector(".standalone-cobrowser__toolbar"), "toolbar initially visible");
    assert.equal(calls.bounds.at(-1).y, 88);
    assert.equal(calls.bounds.at(-1).height, 512);

    const getTabs = () => Array.from(doc.querySelectorAll(".standalone-cobrowser__tab"));

    // Left-click active tab -> hides toolbar & expands viewport bounds
    const cmdBefore = calls.commands.length;
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);
    assert.equal(calls.bounds.at(-1).y, 40);
    assert.equal(calls.bounds.at(-1).height, 560);
    assert.equal(calls.commands.length, cmdBefore, "active tab click must not send redundant tab.activate");

    // Click inactive tab 2 -> switches tab only, keeps toolbar hidden
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(calls.commands.at(-1).cmd, "tab.activate");
    assert.equal(calls.commands.at(-1).args.id, "s-2");
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    // Middle/right/modifier clicks on active tab 2 -> ignored
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.MouseEvent("auxclick", { bubbles: true, button: 1 }));
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 1 }));
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 2 }));
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0, metaKey: true }));
    });
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);

    // Click close button on active tab 2 -> closes tab without toggling toolbar
    await act(async () => {
      getTabs()[1].querySelector(".standalone-cobrowser__tab-close").dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, button: 0 }),
      );
      flushRaf();
    });
    assert.equal(calls.commands.at(-1).cmd, "tab.close");
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null, "closing tab 2 preserves hidden state while tab 1 remains");

    // Closing the last remaining tab restores toolbar so user is never trapped on empty state
    await act(async () => {
      getTabs()[0].querySelector(".standalone-cobrowser__tab-close").dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, button: 0 }),
      );
      flushRaf();
    });
    assert.ok(doc.querySelector(".standalone-cobrowser__toolbar"), "toolbar reappears when 0 tabs remain");

    // Re-open two tabs via state push and verify toggle back on
    await act(async () => {
      tabs = [{ id: "s-3", title: "Three", url: "https://three.example.com/" }];
      activeId = "s-3";
      stateCb?.({ groupKey: "__global__", tabs, activeId });
      flushRaf();
    });
    // Still hidden because addressBarHidden was true; left-click active tab restores toolbar
    assert.equal(doc.querySelector(".standalone-cobrowser__toolbar"), null);
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.ok(doc.querySelector(".standalone-cobrowser__toolbar"));
    assert.equal(calls.bounds.at(-1).y, 88);
    assert.equal(calls.bounds.at(-1).height, 512);

    await act(async () => {
      root.unmount();
    });
  });
});

test("CobrowserPrivatePane: active private tab toggles address bar, syncs layout bounds, guards close/middle/right", async () => {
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
    const calls = { commands: [], layouts: [] };
    let stateCb = null;
    let privState = {
      conversationId: "conv-priv",
      revision: 1,
      selected: true,
      active: "p-1",
      tabs: [
        { id: "p-1", title: "Private 1", url: "https://p1.example.com/", canGoBack: false, canGoForward: false },
        { id: "p-2", title: "Private 2", url: "https://p2.example.com/", canGoBack: false, canGoForward: false },
      ],
      permissions: { requests: [], labels: {} },
    };

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("cobrowser-viewport-wrap")) {
        const hasBar = Boolean(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"));
        const top = hasBar ? 120 : 70;
        return {
          x: 10,
          y: top,
          left: 10,
          top,
          right: 710,
          bottom: 620,
          width: 700,
          height: 620 - top,
          toJSON() {
            return this;
          },
        };
      }
      return origRect.call(this);
    };
    doc.elementsFromPoint = () => [doc.querySelector(".cobrowser-group-host") || doc.body];

    win.cobrowserPrivate = {
      onState: (cb) => {
        stateCb = cb;
        return () => {
          stateCb = null;
        };
      },
      command: async (payload) => {
        calls.commands.push(payload);
        if (payload.action === "layout") {
          calls.layouts.push(payload.bounds);
          return { ok: true };
        }
        if (payload.action === "bind") {
          return { ok: true, state: privState };
        }
        if (payload.action === "activate") {
          privState = { ...privState, revision: privState.revision + 1, active: payload.id };
          stateCb?.(privState);
          return { ok: true };
        }
        if (payload.action === "close") {
          const remaining = privState.tabs.filter((t) => t.id !== payload.id);
          privState = {
            ...privState,
            revision: privState.revision + 1,
            tabs: remaining,
            active: remaining[0]?.id || null,
          };
          stateCb?.(privState);
          return { ok: true };
        }
        return { ok: true };
      },
    };

    function Harness() {
      const group = usePrivateGroup("conv-priv", true, 0);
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
      root.render(React.createElement(Harness));
    });
    await act(async () => {
      flushRaf();
    });

    assert.ok(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), "private address bar visible initially");
    assert.equal(calls.layouts.at(-1).y, 120);
    assert.equal(calls.layouts.at(-1).height, 500);

    const getTabs = () => Array.from(doc.querySelectorAll(".cobrowser-private-pane .browser-tab"));

    // Click active private tab 1 -> hides address bar & sends expanded layout bounds
    const activatesBefore = calls.commands.filter((c) => c.action === "activate").length;
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);
    assert.equal(calls.layouts.at(-1).y, 70);
    assert.equal(calls.layouts.at(-1).height, 550);
    assert.equal(
      calls.commands.filter((c) => c.action === "activate").length,
      activatesBefore,
      "clicking active private tab must not send redundant activate",
    );

    // Click inactive private tab 2 -> switches tab only, address bar stays hidden
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.equal(privState.active, "p-2");
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);

    // Middle/right/modifier clicks on active private tab 2 -> ignored
    await act(async () => {
      getTabs()[1].dispatchEvent(new win.MouseEvent("auxclick", { bubbles: true, button: 1 }));
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 1 }));
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 2 }));
      getTabs()[1].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0, ctrlKey: true }));
    });
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);

    // Close button on active private tab 2 -> closes without toggling address bar
    await act(async () => {
      getTabs()[1].querySelector(".browser-tab-close").dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, button: 0 }),
      );
      flushRaf();
    });
    assert.equal(privState.tabs.length, 1);
    assert.equal(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"), null);

    // Click now-active private tab 1 -> restores address bar & shrinks layout bounds
    await act(async () => {
      getTabs()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      flushRaf();
    });
    assert.ok(doc.querySelector(".cobrowser-private-pane .cobrowser-addressbar"));
    assert.equal(calls.layouts.at(-1).y, 120);
    assert.equal(calls.layouts.at(-1).height, 500);

    await act(async () => {
      root.unmount();
    });
  });
});

test("CobrowserPane (main ordinary + internal management tabs): active tab toggles address bar, syncs native & password bounds, guards close/drag/menus", async () => {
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
        hasSharedTabV2Capability: () => false,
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
      "src/components/CobrowserSettingsModal.jsx": {
        __esModule: true,
        default: () => React.createElement("div", { "data-testid": "settings-panel" }, "Settings"),
      },
      "src/components/CobrowserTabIcon.jsx": {
        __esModule: true,
        default: () => React.createElement("span", { className: "cobrowser-tab-site-icon" }),
      },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDeviceBar.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
      "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": {
        __esModule: true,
        CocoderPortIndicator: () => null,
        openPortForwardDialog: () => {},
      },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = {
      bounds: [],
      passwordSurface: [],
      commands: [],
      chromeDismiss: 0,
    };
    let onOpenTabCb = null;
    let browserStateCb = null;
    let tabs = [
      { id: "w-1", globalId: "dev-1:w-1", title: "Alpha", url: "https://alpha.example.com/", executorId: "dev-1", ownerConversationId: "conv-1", live: true },
      { id: "w-2", globalId: "dev-1:w-2", title: "Beta", url: "https://beta.example.com/", executorId: "dev-1", ownerConversationId: "conv-1", live: true },
    ];
    let activeId = "w-1";

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (
        this.classList?.contains("cobrowser-viewport-anchor") ||
        this.classList?.contains("cobrowser-viewport-wrap")
      ) {
        const hasBar = Boolean(doc.querySelector(".cobrowser-addressbar"));
        const top = hasBar ? 100 : 50;
        return {
          x: 16,
          y: top,
          left: 16,
          top,
          right: 716,
          bottom: 650,
          width: 700,
          height: 650 - top,
          toJSON() {
            return this;
          },
        };
      }
      return origRect.call(this);
    };
    doc.elementsFromPoint = () => [doc.querySelector(".cobrowser-viewport-anchor") || doc.querySelector(".cobrowser-viewport-wrap") || doc.body];

    win.cobrowserChrome = {
      dismiss: () => {
        calls.chromeDismiss += 1;
      },
    };

    win.cobrowserManagement = {
      onOpenTab: (cb) => {
        onOpenTabCb = cb;
        return () => {
          onOpenTabCb = null;
        };
      },
      passwordSurface: async (payload) => {
        calls.passwordSurface.push(payload);
        return { ok: true };
      },
    };

    win.flopsCore = {
      getCobrowserZoom: async () => ({ zoom: 1 }),
      browser: {
        identify: () => {},
        attachUI: () => {},
        detachUI: () => {},
        setBounds: (b) => {
          calls.bounds.push(b);
          return Promise.resolve({ ok: true });
        },
        setVisible: () => Promise.resolve({ ok: true }),
        onState: (cb) => {
          browserStateCb = cb;
          return () => {
            browserStateCb = null;
          };
        },
        onZoom: () => () => {},
        onActivity: () => () => {},
        onBookmarksChanged: () => () => {},
        onBookmarkOpened: () => () => {},
        onWebAuthnWaiting: () => () => {},
        getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
        command: async (cmd, args) => {
          calls.commands.push({ cmd, args });
          if (cmd === "get_state") {
            return { ok: true, result: { ok: true, tabs, activeId } };
          }
          if (cmd === "tab.activate") {
            activeId = args.id;
            browserStateCb?.({ groupKey: "conv-1", tabs, activeId });
            return { ok: true, result: { ok: true, tabs, activeId } };
          }
          if (cmd === "tab.close") {
            tabs = tabs.filter((t) => t.id !== args.id);
            activeId = tabs[0]?.id || null;
            browserStateCb?.({ groupKey: "conv-1", tabs, activeId });
            return { ok: true, result: { ok: true, tabs, activeId } };
          }
          if (cmd === "chrome.toggle") {
            return { ok: true, result: { visible: true } };
          }
          if (cmd === "bookmarks.list") {
            return { ok: true, result: { bookmarks: [] } };
          }
          return { ok: true, result: {} };
        },
      },
    };

    const prevFetch = globalThis.fetch;
    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl || "");
      if (url.includes("/api/cobrowser/exec")) {
        const body = JSON.parse(String(init?.body || "{}"));
        const cmd = body.command;
        const args = body.args || {};
        calls.commands.push({ cmd, args });
        let result = {};
        if (cmd === "get_state") {
          result = { ok: true, tabs, activeId };
        } else if (cmd === "tab.activate") {
          activeId = args.id;
          browserStateCb?.({ groupKey: "conv-1", tabs, activeId });
          result = { ok: true, tabs, activeId };
        } else if (cmd === "tab.close") {
          tabs = tabs.filter((t) => t.id !== args.id);
          activeId = tabs[0]?.id || null;
          browserStateCb?.({ groupKey: "conv-1", tabs, activeId });
          result = { ok: true, tabs, activeId };
        }
        const payload = { ok: true, result };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/api/cobrowser/windows")) {
        const payload = { windows: [] };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(CobrowserPane, {
            conversationId: "conv-1",
            paneActive: true,
            hideModeSwitcher: true,
            session: {
              device_id: "dev-1",
              server_base_url: "https://api.example.invalid",
              access_token: "tok-test",
              user_id: "u-1",
            },
          }),
        );
      });
      await act(async () => {
        browserStateCb?.({ groupKey: "conv-1", tabs, activeId });
        flushRaf();
      });

      assert.ok(doc.querySelector(".cobrowser-addressbar"), "ordinary address bar visible initially");
      const tabW1 = () => doc.querySelector('[data-cobrowser-tab="dev-1:w-1"]');
      const tabW2 = () => doc.querySelector('[data-cobrowser-tab="dev-1:w-2"]');
      assert.ok(tabW1() && tabW1().classList.contains("is-active"), "w-1 active initially");
      assert.equal(calls.bounds.at(-1).y, 100);
      assert.equal(calls.bounds.at(-1).height, 550);

      // Open chrome ⋮ menu, then click active webpage tab w-1 -> hides address bar, dismisses chrome menu, expands bounds
      await act(async () => {
        doc.querySelector(".cobrowser-more-btn").dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
      });
      const activateCountBefore = calls.commands.filter((c) => c.cmd === "tab.activate").length;
      await act(async () => {
        tabW1().querySelector(".browser-tab-label").dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "active webpage tab hides address bar");
      assert.equal(calls.chromeDismiss, 1, "hiding address bar dismisses open chrome menu");
      assert.equal(calls.bounds.at(-1).y, 50);
      assert.equal(calls.bounds.at(-1).height, 600);
      assert.equal(
        calls.commands.filter((c) => c.cmd === "tab.activate").length,
        activateCountBefore,
        "clicking active tab must not send redundant tab.activate",
      );

      // Click inactive webpage tab w-2 -> switches tab only, keeps address bar hidden
      await act(async () => {
        tabW2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.ok(tabW2().classList.contains("is-active"));
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null);

      // Drag active webpage tab w-2 + immediate trailing click -> suppressed (address bar stays hidden)
      await act(async () => {
        const ds = new win.Event("dragstart", { bubbles: true });
        Object.defineProperty(ds, "dataTransfer", {
          value: { setData() {}, effectAllowed: "move", dropEffect: "none" },
        });
        tabW2().dispatchEvent(ds);
        const de = new win.Event("dragend", { bubbles: true });
        Object.defineProperty(de, "dataTransfer", { value: { dropEffect: "none" } });
        tabW2().dispatchEvent(de);
        tabW2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "drag + trailing click must NOT toggle address bar");

      // Wait past cooldown, click active w-2 -> restores address bar & shrinks bounds
      await new Promise((r) => setTimeout(r, TAB_DRAG_CLICK_SUPPRESS_MS + 30));
      await act(async () => {
        tabW2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.ok(doc.querySelector(".cobrowser-addressbar"), "active w-2 restores address bar");
      assert.equal(calls.bounds.at(-1).y, 100);
      assert.equal(calls.bounds.at(-1).height, 550);

      // Open internal management tab (flops://passwords) via managementBridge -> becomes active
      await act(async () => {
        onOpenTabCb?.({ kind: "passwords", conversationId: "conv-1", targetWindowId: "w-2" });
        flushRaf();
      });
      const pwdTab = () => doc.querySelector(".browser-tab--internal.is-active");
      assert.ok(pwdTab(), "passwords internal tab is active");
      const lastPwdLayoutShown = calls.passwordSurface.filter((p) => p.action === "layout" && p.active).at(-1);
      assert.equal(lastPwdLayoutShown.bounds.y, 100);
      assert.equal(lastPwdLayoutShown.bounds.height, 550);

      // Click active internal management tab -> hides address bar & expands passwordSurface bounds
      await act(async () => {
        pwdTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "active internal tab hides address bar");
      const lastPwdLayoutHidden = calls.passwordSurface.filter((p) => p.action === "layout" && p.active).at(-1);
      assert.equal(lastPwdLayoutHidden.bounds.y, 50);
      assert.equal(lastPwdLayoutHidden.bounds.height, 600);

      // Middle/right click on active internal tab -> ignored
      await act(async () => {
        pwdTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 1 }));
        pwdTab().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 2 }));
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null);

      // Close button on active internal tab -> closes internal tab without toggling address bar
      await act(async () => {
        pwdTab().querySelector(".browser-tab-close").dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, button: 0 }),
        );
        flushRaf();
      });
      assert.equal(doc.querySelector(".browser-tab--internal"), null, "internal tab closed");
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "closing internal tab did not toggle address bar");
    } finally {
      await act(async () => {
        root.unmount();
      });
      globalThis.fetch = prevFetch;
    }
  });
});

test("CobrowserPane (shared v2 tabs): active shared tab toggles address bar without reloading, inactive shared tab only switches", async () => {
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
      "src/components/CobrowserTabIcon.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
      "src/components/CobrowserDeviceBar.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
      "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
      "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
      "src/components/CocoderPorts.jsx": {
        __esModule: true,
        CocoderPortIndicator: () => null,
        openPortForwardDialog: () => {},
      },
      "src/apis/cocoder.js": {
        __esModule: true,
        cocoderListDevices: async () => [
          {
            device_id: "dev-1",
            name: "Local Mac",
            online: true,
            capabilities: ["cobrowser", "shared_tabs_v2"],
          },
        ],
        cocoderExecCommand: async () => ({ ok: true }),
      },
    },
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = { bounds: [], selectReq: [] };
    const sharedTabs = [
      {
        shared_tab_id: "st-1",
        title: "Shared One",
        canonical_url: "https://shared1.example.com/",
        generation: 1,
        instances: [{ device_id: "dev-1", window_id: "w-s1" }],
      },
      {
        shared_tab_id: "st-2",
        title: "Shared Two",
        canonical_url: "https://shared2.example.com/",
        generation: 1,
        instances: [{ device_id: "dev-1", window_id: "w-s2" }],
      },
    ];
    let selectedSharedId = "st-1";
    let selectionRev = 1;
    const localTabs = [
      { id: "w-s1", sharedTabId: "st-1", title: "Shared One", url: "https://shared1.example.com/", ownerConversationId: "conv-s" },
      { id: "w-s2", sharedTabId: "st-2", title: "Shared Two", url: "https://shared2.example.com/", ownerConversationId: "conv-s" },
    ];
    let activeId = "w-s1";

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("cobrowser-viewport-anchor") || this.classList?.contains("cobrowser-viewport-wrap")) {
        const hasBar = Boolean(doc.querySelector(".cobrowser-addressbar"));
        const top = hasBar ? 100 : 50;
        return {
          x: 16,
          y: top,
          left: 16,
          top,
          right: 716,
          bottom: 650,
          width: 700,
          height: 650 - top,
          toJSON() {
            return this;
          },
        };
      }
      return origRect.call(this);
    };
    doc.elementsFromPoint = () => [doc.querySelector(".cobrowser-viewport-anchor") || doc.body];

    const prevFetch = globalThis.fetch;
    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl || "");
      if (url.includes("/shared_tabs/select")) {
        const body = JSON.parse(String(init?.body || "{}"));
        calls.selectReq.push(body.shared_tab_id);
        selectedSharedId = body.shared_tab_id;
        selectionRev += 1;
        activeId = selectedSharedId === "st-1" ? "w-s1" : "w-s2";
        const payload = { ok: true, shared_selection: { shared_tab_id: selectedSharedId, revision: selectionRev } };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/shared_tabs")) {
        const payload = { shared_tabs: sharedTabs, shared_selection: { shared_tab_id: selectedSharedId, revision: selectionRev } };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/api/cobrowser/exec")) {
        const body = JSON.parse(String(init?.body || "{}"));
        const result = body.command === "get_state" ? { ok: true, tabs: localTabs, activeId } : { ok: true };
        const payload = { ok: true, result };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/api/cobrowser/windows")) {
        const payload = { windows: [] };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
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
        setBounds: (b) => {
          calls.bounds.push(b);
          return Promise.resolve({ ok: true });
        },
        setVisible: () => Promise.resolve({ ok: true }),
        onState: () => () => {},
        onZoom: () => () => {},
        onActivity: () => () => {},
        onBookmarksChanged: () => () => {},
        onBookmarkOpened: () => () => {},
        onWebAuthnWaiting: () => () => {},
        getWebAuthnWaiting: async () => ({ ok: true, waiting: null }),
        command: async (cmd, args) => {
          if (cmd === "tab.activate") {
            activeId = args.id;
            return { ok: true, result: { ok: true, tabs: localTabs, activeId } };
          }
          if (cmd === "bookmarks.list") return { ok: true, result: { bookmarks: [] } };
          return { ok: true, result: {} };
        },
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(CobrowserPane, {
            conversationId: "conv-s",
            paneActive: true,
            hideModeSwitcher: true,
            session: {
              device_id: "dev-1",
              server_base_url: "https://api.example.invalid",
              access_token: "tok-s",
              user_id: "u-1",
            },
          }),
        );
        for (let i = 0; i < 6; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        flushRaf();
      });

      const tabS1 = () => doc.querySelector('[data-cobrowser-tab="st-1"]');
      const tabS2 = () => doc.querySelector('[data-cobrowser-tab="st-2"]');
      assert.ok(tabS1()?.classList.contains("is-active"), "shared tab st-1 active initially");
      assert.ok(doc.querySelector(".cobrowser-addressbar"));
      assert.equal(calls.bounds.at(-1).y, 100);

      // Left-click active shared tab st-1 -> hides address bar & expands bounds
      await act(async () => {
        tabS1().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null, "active shared tab hides address bar");
      assert.equal(calls.bounds.at(-1).y, 50);
      assert.equal(calls.bounds.at(-1).height, 600);
      assert.equal(calls.selectReq.length, 0, "clicking active shared tab does not resend select");

      // Click inactive shared tab st-2 -> switches only, keeps address bar hidden
      await act(async () => {
        tabS2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        for (let i = 0; i < 6; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        flushRaf();
      });
      assert.deepEqual(calls.selectReq, ["st-2"]);
      assert.ok(tabS2()?.classList.contains("is-active"));
      assert.equal(doc.querySelector(".cobrowser-addressbar"), null);

      // Click now-active shared tab st-2 -> restores address bar & shrinks bounds
      await act(async () => {
        tabS2().dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
        flushRaf();
      });
      assert.ok(doc.querySelector(".cobrowser-addressbar"));
      assert.equal(calls.bounds.at(-1).y, 100);
      assert.equal(calls.bounds.at(-1).height, 550);
    } finally {
      await act(async () => {
        root.unmount();
      });
      globalThis.fetch = prevFetch;
    }
  });
});
