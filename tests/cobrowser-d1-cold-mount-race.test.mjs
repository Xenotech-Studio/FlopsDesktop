/**
 * Independent real-component regression test for D1 cold-mount race in CobrowserPane:
 *
 * When the user explicitly switches to Browser mode while all shared tabs in the
 * conversation are already hosted in an auxiliary window, `auxWorkspace.getState()`
 * and remote `sharedTabs` can resolve BEFORE local `browser.command("get_state")`
 * (`tabs`). Before local `tabs` arrive, `auxHiddenSharedIds` cannot yet map local
 * window IDs to `shared_tab_id`, so `mainVisibleSharedTabs` transiently includes
 * already-detached shared tabs.
 *
 * Regression invariants verified on real `CobrowserPane`:
 * 1. Reverse arrival order (`auxWorkspace.getState` -> remote `sharedTabs` -> local `get_state`):
 *    - MUST NOT poison `observedMainVisible` and MUST NOT kick the user out of Browser mode
 *      (`onLocalCollapseEmpty` & `onMinimizePane` called 0 times).
 *    - MUST NOT render any "已移出" placeholder text (normal blank viewport retained).
 * 2. Genuine active drag-out transition (all data ready with tab visible in main, then moved to aux):
 *    - STILL collapses main Browser pane cleanly via `onLocalCollapseEmpty`.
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function loadRealCobrowserPane() {
  const realTabDragMod = loadModule(path.join(ROOT, "src", "flops-chat-ui", "tabDragSession.js"));
  return loadModule(path.join(ROOT, "src", "components", "CobrowserPane.jsx"), {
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
  }).default;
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
    fetch: globalThis.fetch,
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

  win.ResizeObserver = FakeObserver;
  win.MutationObserver = FakeObserver;
  win.IntersectionObserver = FakeObserver;
  win.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  if (typeof win.HTMLElement.prototype.checkVisibility !== "function") {
    win.HTMLElement.prototype.checkVisibility = () => true;
  }

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Element = win.Element;
  globalThis.Node = win.Node;
  globalThis.ResizeObserver = FakeObserver;
  globalThis.MutationObserver = FakeObserver;
  globalThis.IntersectionObserver = FakeObserver;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    Object.assign(globalThis, prev);
    win.close();
  };

  return Promise.resolve()
    .then(() => fn({ dom, win, doc }))
    .finally(cleanup);
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("D1 cold-mount race: auxWorkspace.getState + sharedTabs resolving BEFORE local browser.get_state MUST NOT auto-collapse Browser mode or show '已移出'", async () => {
  const CobrowserPane = loadRealCobrowserPane();

  await withDom(async ({ win, doc }) => {
    const auxStateDef = deferred();
    const sharedTabsDef = deferred();
    const serverWindowsDef = deferred();
    const localGetStateDef = deferred();

    const collapseCalls = [];
    const minimizeCalls = [];

    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl || "");
      if (url.includes("/api/cobrowser/exec")) {
        const body = JSON.parse(String(init?.body || "{}"));
        if (body.command === "get_state") {
          const payload = await localGetStateDef.promise;
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '{"ok":true,"result":{}}' };
      }
      if (url.includes("/shared_tabs")) {
        const payload = await sharedTabsDef.promise;
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("/windows")) {
        const payload = await serverWindowsDef.promise;
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.flopsCore = {
      getCobrowserZoom: async () => ({ zoom: 1 }),
      auxWorkspace: {
        getState: () => auxStateDef.promise,
        onGlobalState: () => () => {},
        onDragState: () => () => {},
      },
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
        command: (cmd) => {
          if (cmd === "get_state") return localGetStateDef.promise;
          if (cmd === "bookmarks.list") return Promise.resolve({ ok: true, result: { bookmarks: [] } });
          return Promise.resolve({ ok: true, result: {} });
        },
      },
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(
          React.createElement(CobrowserPane, {
            conversationId: "conv-d1",
            layoutMode: "cobrowser",
            activeLayoutModes: ["cobrowser", "cocoder"],
            paneActive: true,
            hideModeSwitcher: true,
            onLocalCollapseEmpty: (info) => collapseCalls.push(info),
            onMinimizePane: () => minimizeCalls.push(true),
            session: {
              device_id: "dev-1",
              server_base_url: "https://api.example.invalid",
              access_token: "tok-d1",
              user_id: "u-1",
            },
          }),
        );
      });

      // Step 1: auxWorkspace.getState resolves FIRST (win-shared-1 is already hosted in aux-1)
      await act(async () => {
        auxStateDef.resolve({
          ok: true,
          state: {
            placements: {
              "cobrowser:win-shared-1": {
                kind: "cobrowser",
                itemId: "win-shared-1",
                itemKey: "cobrowser:win-shared-1",
                ownerConversationId: "conv-d1",
                hostWindowId: "aux-1",
              },
            },
            auxWindows: [{ auxWindowId: "aux-1" }],
          },
        });
        await flushMicrotasks();
      });

      // Step 2: remote sharedTabs + serverWindows resolve SECOND while local browser.get_state is STILL pending!
      // Use real server shared_tabs shape (instance_id + device_id without local Electron window_id)
      // to exercise the true cold-mount race before local browser.get_state maps win-shared-1 -> st-1.
      await act(async () => {
        sharedTabsDef.resolve({
          shared_tabs: [
            {
              shared_tab_id: "st-1",
              title: "Detached Shared Page",
              canonical_url: "https://detached.example.com/",
              generation: 1,
              instances: [{ device_id: "dev-1", instance_id: "inst-1" }],
            },
          ],
          shared_selection: { shared_tab_id: "st-1", revision: 1 },
        });
        serverWindowsDef.resolve({ windows: [] });
        await flushMicrotasks();
      });

      // Confirm the exact D1 transient state occurred: st-1 was transiently unfiltered while local get_state was pending
      assert.ok(
        doc.querySelector('[data-cobrowser-tab="st-1"]'),
        "D1 precondition: st-1 is transiently visible before local browser.get_state maps win-shared-1 -> st-1",
      );
      assert.equal(collapseCalls.length, 0, "must not collapse before local browser.get_state resolves");
      assert.equal(minimizeCalls.length, 0);

      // Step 3: local browser.get_state finally resolves with the live local window linked to st-1
      await act(async () => {
        localGetStateDef.resolve({
          ok: true,
          result: {
            ok: true,
            tabs: [
              {
                id: "win-shared-1",
                sharedTabId: "st-1",
                title: "Detached Shared Page",
                url: "https://detached.example.com/",
                ownerConversationId: "conv-d1",
              },
            ],
            activeId: "win-shared-1",
          },
        });
        await flushMicrotasks();
      });

      // Now st-1 is filtered out of main (hosted in aux-1), main visible count is 0
      assert.equal(doc.querySelector('[data-cobrowser-tab="st-1"]'), null, "st-1 hidden from main after local tabs arrive");

      // CRITICAL D1 assertion: user explicitly switched to Browser while all tabs were already in aux ->
      // MUST stay in Browser with normal blank viewport, NOT kicked back out, and NO "已移出" placeholder!
      assert.equal(collapseCalls.length, 0, "D1: reverse arrival order MUST NOT kick user out via onLocalCollapseEmpty");
      assert.equal(minimizeCalls.length, 0, "D1: reverse arrival order MUST NOT minimize Browser pane");
      assert.equal(
        doc.body.textContent.includes("已移出"),
        false,
        "MUST NOT render any '已移出' placeholder text",
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

test("D1 companion: genuine drag-out after all data ready (main visible 1 -> 0) STILL collapses main Browser pane", async () => {
  const CobrowserPane = loadRealCobrowserPane();

  await withDom(async ({ win, doc }) => {
    let auxGlobalCb = null;
    const collapseCalls = [];

    const mockFetch = async (rawUrl, init) => {
      const url = String(rawUrl || "");
      if (url.includes("/api/cobrowser/exec")) {
        const body = JSON.parse(String(init?.body || "{}"));
        if (body.command === "get_state") {
          const payload = {
            ok: true,
            result: {
              ok: true,
              tabs: [
                {
                  id: "win-main-1",
                  sharedTabId: "st-live",
                  title: "Live Main Page",
                  url: "https://main.example.com/",
                  ownerConversationId: "conv-d1-move",
                },
              ],
              activeId: "win-main-1",
            },
          };
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '{"ok":true,"result":{}}' };
      }
      if (url.includes("/shared_tabs")) {
        const payload = {
          shared_tabs: [
            {
              shared_tab_id: "st-live",
              title: "Live Main Page",
              canonical_url: "https://main.example.com/",
              generation: 1,
              instances: [{ device_id: "dev-1", window_id: "win-main-1" }],
            },
          ],
          shared_selection: { shared_tab_id: "st-live", revision: 1 },
        };
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.flopsCore = {
      getCobrowserZoom: async () => ({ zoom: 1 }),
      auxWorkspace: {
        getState: async () => ({ ok: true, state: { placements: {}, auxWindows: [] } }),
        onGlobalState: (cb) => {
          auxGlobalCb = cb;
          return () => {
            auxGlobalCb = null;
          };
        },
        onDragState: () => () => {},
      },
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
        command: async (cmd) => {
          if (cmd === "get_state") {
            return {
              ok: true,
              result: {
                ok: true,
                tabs: [
                  {
                    id: "win-main-1",
                    sharedTabId: "st-live",
                    title: "Live Main Page",
                    url: "https://main.example.com/",
                    ownerConversationId: "conv-d1-move",
                  },
                ],
                activeId: "win-main-1",
              },
            };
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
            conversationId: "conv-d1-move",
            layoutMode: "cobrowser",
            activeLayoutModes: ["cobrowser", "cocoder"],
            paneActive: true,
            hideModeSwitcher: true,
            onLocalCollapseEmpty: (info) => collapseCalls.push(info),
            session: {
              device_id: "dev-1",
              server_base_url: "https://api.example.invalid",
              access_token: "tok-d1",
              user_id: "u-1",
            },
          }),
        );
        await flushMicrotasks();
      });

      assert.equal(collapseCalls.length, 0, "tab visible in main -> must not collapse yet");

      // Now move the tab out into aux-1 -> mainVisibleTabCount transitions legitimately from 1 -> 0
      await act(async () => {
        auxGlobalCb?.({
          placements: {
            "cobrowser:win-main-1": {
              kind: "cobrowser",
              itemId: "win-main-1",
              itemKey: "cobrowser:win-main-1",
              ownerConversationId: "conv-d1-move",
              hostWindowId: "aux-1",
            },
          },
          auxWindows: [{ auxWindowId: "aux-1" }],
        });
        await flushMicrotasks();
      });

      assert.equal(collapseCalls.length, 1, "genuine drag-out of last main tab must still auto-collapse");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

test("N1 real CobrowserPane: rescued live local tab (sharedTabId cleared & metaSyncedAt=0 after mid-flight server delete) remains visible across subsequent server polls", async () => {
  const CobrowserPane = loadRealCobrowserPane();

  await withDom(async ({ win, doc }) => {
    let browserStateCb = null;
    let sharedTabsList = [
      {
        shared_tab_id: "st-rescued",
        title: "Rescued Page",
        canonical_url: "https://rescued.example.com/",
        generation: 1,
        instances: [{ device_id: "dev-1", instance_id: "inst-rescued" }],
      },
    ];

    const mockFetch = async (rawUrl) => {
      const url = String(rawUrl || "");
      if (url.includes("/shared_tabs")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ shared_tabs: sharedTabsList, shared_selection: null }),
          text: async () => JSON.stringify({ shared_tabs: sharedTabsList }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.flopsCore = {
      getCobrowserZoom: async () => ({ zoom: 1 }),
      auxWorkspace: {
        getState: async () => ({ ok: true, state: { placements: {}, auxWindows: [] } }),
        onGlobalState: () => () => {},
        onDragState: () => () => {},
      },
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
          if (cmd === "get_state") {
            return {
              ok: true,
              result: {
                ok: true,
                tabs: [
                  {
                    id: "win-rescued",
                    sharedTabId: "st-rescued",
                    metaSyncedAt: 0,
                    title: "Rescued Page",
                    url: "https://rescued.example.com/",
                    ownerConversationId: "conv-n1",
                  },
                ],
                activeId: "win-rescued",
              },
            };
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
            conversationId: "conv-n1",
            layoutMode: "cobrowser",
            activeLayoutModes: ["cobrowser"],
            paneActive: true,
            hideModeSwitcher: true,
            session: {
              device_id: "dev-1",
              server_base_url: "https://api.example.invalid",
              access_token: "tok-n1",
              user_id: "u-1",
            },
          }),
        );
        await flushMicrotasks();
      });

      // Server deletes st-rescued while live page was reclaimed back to main;
      // N1 recovery broadcasts browser:state with sharedTabId="" and metaSyncedAt=0 alongside closedSharedTab.
      sharedTabsList = [];
      await act(async () => {
        browserStateCb?.({
          groupKey: "conv-n1",
          tabs: [
            {
              id: "win-rescued",
              sharedTabId: "",
              metaSyncedAt: 0,
              title: "Rescued Page",
              url: "https://rescued.example.com/",
              ownerConversationId: "conv-n1",
            },
          ],
          activeId: "win-rescued",
          closedSharedTab: { sharedTabId: "st-rescued", generation: 1, mode: "deleted" },
        });
        await flushMicrotasks();
      });

      // The dead shared chip is gone, AND the rescued live local tab MUST remain visibly rendered!
      assert.equal(doc.querySelector('[data-cobrowser-tab="st-rescued"]'), null, "dead shared chip removed");
      assert.ok(
        doc.querySelector('[data-cobrowser-tab="dev-1:win-rescued"]'),
        "N1: rescued live local tab MUST stay visible in main CobrowserPane tab bar",
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
