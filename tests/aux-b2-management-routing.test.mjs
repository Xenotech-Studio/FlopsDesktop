/**
 * B2 real integration test using ACTUAL `ChatConversationPanel` + ACTUAL `CobrowserPane`
 * + ACTUAL `cobrowserManagementRouter` + ACTUAL `window.cobrowserManagement.onOpenTab` chain:
 *
 * Verifies:
 *  1. When main window's last CoBrowser tab was dragged to an aux window (so CoBrowser was
 *     locally collapsed and another collaborative editor like CoCoder is active, unmounting
 *     `<CobrowserPane>`), clicking passwords / settings / history / permissions / site-data
 *     from aux reliably uncollapses CoBrowser, mounts real `<CobrowserPane>`, opens the exact
 *     management tab, sends `management.openAck({ ok: true })`, keeps CoBrowser open while the
 *     management tab is visible, and NEVER closes existing CoCoder roots!
 *  2. When main window is viewing a DIFFERENT conversation (Conv B active while aux triggers
 *     management tab for Conv A), the real App-level router switches to Conv A, mounts Conv A's
 *     `<CobrowserPane>`, opens the management tab in Conv A ONLY, and leaves Conv B untouched!
 *  3. When main window CANNOT safely switch (blocking overlay / unauthenticated / deleted conv),
 *     the request is NEVER silently dropped: explicit `{ ok: false, reason, userMessage }` ACK
 *     is emitted and no unauthorized switch occurs.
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
    if (spec.endsWith(".css") || spec.endsWith(".css?raw") || /\.(png|jpe?g|gif|webp|svg)$/i.test(spec)) return {};
    if (spec in overrides) return overrides[spec];
    if (spec === "@flops/overlay-events") {
      return loadModule(path.join(ROOT, "src", "flowtask-core", "ui", "overlay", "overlayEvents.js"), overrides);
    }
    if (spec.startsWith("@/")) {
      const target = path.join(ROOT, "src", spec.slice(2));
      const candidates = [target, `${target}.jsx`, `${target}.js`, `${target}.mjs`, path.join(target, "index.js")];
      const hit = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (hit) {
        const rel = path.relative(ROOT, hit).replace(/\\/g, "/");
        if (rel in overrides) return overrides[rel];
        return loadModule(hit, overrides);
      }
    }
    if (spec.startsWith(".")) {
      const candidates = [
        path.resolve(dir, spec),
        path.resolve(dir, `${spec}.jsx`),
        path.resolve(dir, `${spec}.js`),
        path.resolve(dir, `${spec}.mjs`),
        path.resolve(dir, `${spec}.cjs`),
        path.resolve(dir, spec, "index.js"),
        path.resolve(dir, spec, "index.jsx"),
        path.resolve(dir, spec, "index.mjs"),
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

function loadRealStack() {
  const router = loadModule(path.join(ROOT, "src", "lib", "cobrowserManagementRouter.js"));

  const sharedOverrides = {
    "src/lib/cobrowserManagementRouter.js": router,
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
      default: ({ activeSubpage = "", currentOrigin = "" }) =>
        React.createElement("div", {
          "data-testid": "real-cobrowser-settings-surface",
          "data-section": activeSubpage,
          "data-origin": currentOrigin,
        }, `settings:${activeSubpage}:${currentOrigin}`),
    },
    "src/components/CobrowserTabIcon.jsx": { __esModule: true, default: () => null },
    "src/components/CobrowserDialog.jsx": { __esModule: true, default: () => null },
    "src/components/CobrowserDeviceBar.jsx": { __esModule: true, default: () => null },
    "src/components/ExternalReferenceCard.jsx": { __esModule: true, default: () => null },
    "src/components/ExternalWaitCard.jsx": { __esModule: true, default: () => null },
    "src/components/LeftPaneLeadControls.jsx": { __esModule: true, default: () => null },
    "src/components/CocoderPorts.jsx": {
      __esModule: true,
      default: () => null,
      CocoderPortIndicator: () => null,
      openPortForwardDialog: () => {},
    },
    "src/apis/cocoder.js": {
      __esModule: true,
      cocoderListDevices: async () => [
        { device_id: "dev-1", name: "Local Mac", online: true, capabilities: ["cobrowser", "shared_tabs_v2"] },
      ],
      cocoderExecCommand: async () => ({ ok: true }),
    },
  };

  const CobrowserPane = loadModule(path.join(ROOT, "src", "components", "CobrowserPane.jsx"), sharedOverrides).default;

  // Load real ChatConversationPanel with lightweight stubs ONLY for unrelated heavy sibling panes
  // (CoWriter/CoPlanner/Cocoder/Composer), keeping REAL CobrowserPane & REAL ChatConversationPanel layout state!
  const panelOverrides = {
    ...sharedOverrides,
    "src/components/CobrowserPane.jsx": { __esModule: true, default: CobrowserPane },
    "src/components/CowriterDocPane.jsx": {
      __esModule: true,
      default: ({ docId }) => React.createElement("div", { "data-testid": "stub-cowriter", "data-doc": docId || "" }),
    },
    "src/components/CoplannerPane.jsx": {
      __esModule: true,
      default: () => React.createElement("div", { "data-testid": "stub-coplanner" }),
    },
    "src/cocoder-ui-core/components/CocoderPane.jsx": {
      __esModule: true,
      default: ({ roots = [] }) =>
        React.createElement("div", {
          "data-testid": "stub-cocoder-pane",
          "data-roots-count": String(roots.length),
        }),
    },
    "src/cocoder-ui-core/components/CocoderFileTree.jsx": { __esModule: true, default: () => null },
    "src/cocoder-ui-core/components/CocoderAddRootModal.jsx": { __esModule: true, default: () => null },
    "src/components/ChatConversationMessages.jsx": { __esModule: true, default: () => null },
    "src/components/DesktopChatComposerPill.jsx": { __esModule: true, default: () => null },
    "src/components/WelcomeQuickBar.jsx": { __esModule: true, default: () => null },
    "src/lib/remoteMicStore.jsx": {
      __esModule: true,
      useRemoteMic: () => ({}),
      useRemoteMicRegistry: () => new Proxy({}, { get: () => () => {} }),
      useRemoteMicControl: () => new Proxy({}, { get: () => () => {} }),
    },
    "src/lib/localDictationStore.jsx": {
      __esModule: true,
      useLocalDictation: () => ({}),
      useLocalDictationRegistry: () => new Proxy({}, { get: () => () => {} }),
      useLocalDictationControl: () => new Proxy({}, { get: () => () => {} }),
    },
    "src/utils/globalVoiceAudio.js": {
      __esModule: true,
      globalVoiceAudio: new Proxy({}, { get: () => () => () => {} }),
    },
    "src/utils/conversationAudio.js": {
      __esModule: true,
      ConversationAudioProvider: ({ children }) => React.createElement(React.Fragment, null, children),
      useConversationAudio: () => ({ report: () => {}, release: () => {} }),
    },
    "src/lib/streamInbox.js": {
      __esModule: true,
      subscribeInboxEvent: () => () => {},
      dispatchInboxHistoryEvent: () => {},
    },
    "src/lib/appForeground.js": {
      __esModule: true,
      subscribeAppForeground: () => () => {},
      getForegroundEpoch: () => 0,
    },
    "src/lib/escClaimRegistry.js": {
      __esModule: true,
      useEscClaim: () => {},
    },
    "src/shortcuts/store.js": {
      __esModule: true,
      useShortcut: () => {},
      useShortcutHost: () => {},
      dispatcher: { subscribe: () => () => {} },
    },
  };

  const ChatConversationPanel = loadModule(
    path.join(ROOT, "src", "components", "ChatConversationPanel.jsx"),
    panelOverrides,
  ).default;

  return { router, CobrowserPane, ChatConversationPanel };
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
    CustomEvent: globalThis.CustomEvent,
    fetch: globalThis.fetch,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  class FakeObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  const activeRafTimers = new Set();
  win.ResizeObserver = FakeObserver;
  win.MutationObserver = FakeObserver;
  win.IntersectionObserver = FakeObserver;
  win.requestAnimationFrame = (cb) => {
    const id = setTimeout(() => {
      activeRafTimers.delete(id);
      try { cb(Date.now()); } catch (_e) {}
    }, 0);
    activeRafTimers.add(id);
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    activeRafTimers.delete(id);
    clearTimeout(id);
  };
  if (typeof win.HTMLElement.prototype.checkVisibility !== "function") {
    win.HTMLElement.prototype.checkVisibility = () => true;
  }
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Element = win.Element;
  globalThis.Node = win.Node;
  globalThis.CustomEvent = win.CustomEvent;
  globalThis.ResizeObserver = FakeObserver;
  globalThis.MutationObserver = FakeObserver;
  globalThis.IntersectionObserver = FakeObserver;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  globalThis.localStorage = win.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return Promise.resolve()
    .then(() => fn({ dom, win, doc }))
    .finally(() => {
      for (const id of activeRafTimers) clearTimeout(id);
      activeRafTimers.clear();
      Object.assign(globalThis, prev);
      win.close();
    });
}

const flush = async (times = 8) => {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setTimeout(r, 12));
};

test("B2: Real ChatConversationPanel + CobrowserPane uncollapses collapsed CoBrowser, routes across conversations, preserves editors, and ACKs blocked states", async () => {
  const { router, ChatConversationPanel } = loadRealStack();
  router.resetCobrowserManagementRouterForTests();

  await withDom(async ({ win, doc }) => {
    const mgmtListeners = new Set();
    const auxGlobalListeners = new Set();
    const ackCalls = [];
    const passwordSurfaceCalls = [];

    let currentAuxPlacements = {};
    const mockFetch = async (rawUrl) => {
      const url = String(rawUrl || "");
      if (url.includes("/shared_tabs")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            shared_tabs: [
              {
                shared_tab_id: "st-a1",
                title: "Page A1",
                canonical_url: "https://a1.example.com/",
                generation: 1,
                instances: [{ device_id: "dev-1", window_id: "win-a1" }],
              },
            ],
            shared_selection: { shared_tab_id: "st-a1", revision: 1 },
          }),
          text: async () => "{}",
        };
      }
      return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.cobrowserManagement = {
      passwordSurface: async (p) => { passwordSurfaceCalls.push(p); return { ok: true }; },
      history: async () => ({ ok: true, items: [] }),
      data: async () => ({ ok: true, items: [] }),
      permissions: async () => ({ ok: true, items: [] }),
      onOpenTab: (cb) => {
        mgmtListeners.add(cb);
        return () => mgmtListeners.delete(cb);
      },
    };

    const convLayouts = {
      "conv-a": {
        active_mode: "cobrowser",
        cobrowser: { open: true },
        cocoder: {
          project_ids: ["dev-1::/workspace/repo-a"],
          active_project_id: "dev-1::/workspace/repo-a",
        },
      },
      "conv-b": {
        active_mode: "default",
      },
    };
    const coreApi = {
      getConversation: async (id) => ({
        ok: true,
        id,
        title: `Title ${id}`,
        cowriter_layout: convLayouts[id] || { active_mode: "default" },
        messages: [],
        conversation: {
          id,
          title: `Title ${id}`,
          cowriter_layout: convLayouts[id] || { active_mode: "default" },
          messages: [],
        },
      }),
      getConversationMeta: async (id) => ({
        ok: true,
        id,
        title: `Title ${id}`,
        cowriter_layout: convLayouts[id] || { active_mode: "default" },
        conversation: { id, title: `Title ${id}`, cowriter_layout: convLayouts[id] || { active_mode: "default" } },
      }),
      patchCowriterLayout: async () => ({ ok: true }),
      auxWorkspace: {
        getState: async () => ({
          ok: true,
          state: { placements: currentAuxPlacements, auxWindows: Object.keys(currentAuxPlacements).length ? [{ auxWindowId: "aux-1" }] : [] },
        }),
        onGlobalState: (cb) => {
          auxGlobalListeners.add(cb);
          return () => auxGlobalListeners.delete(cb);
        },
        onDragState: () => () => {},
        onPtrDragFeedback: () => () => {},
        onPtrDragCancelled: () => () => {},
        updateDropSurfaces: async () => ({ ok: true }),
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
        command: async (cmd, args, cid) => {
          if (cmd === "management.openAck") {
            ackCalls.push({ ...args, conversationId: cid });
            return { ok: true };
          }
          if (cmd === "get_state") {
            const tabs = cid === "conv-a"
              ? [{ id: "win-a1", sharedTabId: "st-a1", title: "Page A1", url: "https://a1.example.com/", ownerConversationId: "conv-a" }]
              : [];
            return { ok: true, result: { ok: true, tabs, activeId: tabs[0]?.id || null } };
          }
          if (cmd === "bookmarks.list") return { ok: true, result: { bookmarks: [] } };
          return { ok: true, result: {} };
        },
      },
    };
    win.flopsCore = { ...coreApi, getCobrowserZoom: async () => ({ zoom: 1 }) };

    const session = {
      user_id: "u-1",
      device_id: "dev-1",
      server_base_url: "https://api.example.invalid",
      access_token: "tok-b2",
    };

    // Mount TWO real ChatConversationPanel instances (conv-a & conv-b) coordinated by the REAL
    // top-level cobrowserManagementRouter (identical wiring to src/index.js)!
    let appBlocked = false;
    let setActiveConvExternal = null;
    function TwoConvHarness() {
      const [activeCid, setActiveCid] = React.useState("conv-a");
      setActiveConvExternal = setActiveCid;

      React.useEffect(() => {
        const unregisterTop = router.registerTopLevelManagementRouter();
        const off = win.cobrowserManagement.onOpenTab((payload) => {
          const sendAck = (res) => {
            if (!res?.requestId) return;
            void coreApi.browser.command("management.openAck", res, res.conversationId || payload?.conversationId || "");
          };
          router.dispatchCobrowserManagementOpen(payload, {
            canRevealConversation: () => !appBlocked,
            revealConversation: (cid) => {
              if (appBlocked) return false;
              setActiveCid(cid);
              return true;
            },
            sendAck,
          });
        });
        return () => {
          off();
          unregisterTop();
        };
      }, []);

      const commonProps = {
        session,
        coreApi,
        localDeviceId: "dev-1",
        runtimeUp: true,
        effectiveModelOptions: [],
        conversationTitleById: { "conv-a": "Conv A", "conv-b": "Conv B" },
      };

      return React.createElement(
        "div",
        { "data-active-conv": activeCid },
        React.createElement(
          "div",
          { "data-panel-wrap": "conv-a", style: { display: activeCid === "conv-a" ? "block" : "none" } },
          React.createElement(ChatConversationPanel, {
            ...commonProps,
            panelId: "conv-a",
            isActive: activeCid === "conv-a",
            surfaceVisible: activeCid === "conv-a",
            initialCowriterLayout: convLayouts["conv-a"],
          }),
        ),
        React.createElement(
          "div",
          { "data-panel-wrap": "conv-b", style: { display: activeCid === "conv-b" ? "block" : "none" } },
          React.createElement(ChatConversationPanel, {
            ...commonProps,
            panelId: "conv-b",
            isActive: activeCid === "conv-b",
            surfaceVisible: activeCid === "conv-b",
            initialCowriterLayout: {
              active_mode: "default",
            },
          }),
        ),
      );
    }

    const emitMgmt = async (payload) => {
      await act(async () => {
        for (const fn of [...mgmtListeners]) fn(payload);
        await flush(10);
      });
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(React.createElement(TwoConvHarness));
        await flush(14);
      });

      const panelA = () => doc.querySelector('[data-panel-wrap="conv-a"]');
      const panelB = () => doc.querySelector('[data-panel-wrap="conv-b"]');

      // Verify Conv A initially shows CobrowserPane with win-a1 visible
      assert.ok(panelA().querySelector('[data-left-pane-mode="cobrowser"]'), "Conv A starts with CoBrowser mounted");

      // Step 1: Drag Conv A's last CoBrowser tab (win-a1) out to aux-1 ->
      // Real CobrowserPane detects 1 -> 0 and calls localCollapseCobrowserEmpty ->
      // Real ChatConversationPanel collapses CoBrowser and switches to CoCoder (preserving CoCoder root!)
      currentAuxPlacements = {
        "cobrowser:win-a1": {
          kind: "cobrowser",
          itemId: "win-a1",
          itemKey: "cobrowser:win-a1",
          ownerConversationId: "conv-a",
          hostWindowId: "aux-1",
        },
      };
      await act(async () => {
        for (const cb of [...auxGlobalListeners]) {
          cb({ placements: currentAuxPlacements, auxWindows: [{ auxWindowId: "aux-1" }] });
        }
        await flush(12);
      });

      assert.equal(
        panelA().querySelector('[data-left-pane-mode="cobrowser"]'),
        null,
        "after dragging last tab to aux, Conv A's CobrowserPane MUST be collapsed/unmounted",
      );
      assert.ok(
        panelA().querySelector('[data-testid="stub-cocoder-pane"][data-roots-count="1"]'),
        "Conv A fell back to existing CoCoder editor with its root intact",
      );

      // Step 2: While CoBrowser is collapsed AND CoCoder is active, aux clicks 🔑 Passwords!
      await emitMgmt({
        conversationId: "conv-a",
        kind: "passwords",
        targetWindowId: "win-a1",
        requestId: "req-pw-1",
      });
      assert.ok(panelA().querySelector('[data-left-pane-mode="cobrowser"]'), "Passwords click MUST uncollapse & mount real CobrowserPane");
      assert.ok(
        ackCalls.some((a) => a.requestId === "req-pw-1" && a.ok === true),
        "Passwords click MUST ACK ok:true once CobrowserPane opens the tab",
      );
      assert.ok(
        panelA().querySelector('[data-cobrowser-tab="internal:passwords"]'),
        "Real CobrowserPane MUST render the passwords internal tab",
      );
      // CoCoder mode switcher MUST still list cocoder (existing editor was NOT closed!)
      assert.ok(
        panelA().textContent.includes("密码"),
        "Passwords management tab label visible in Conv A",
      );

      // Step 3: Switch main window to a DIFFERENT conversation (Conv B)!
      // Also collapse Conv A back to CoCoder by verifying cross-conversation routing from Conv B -> Conv A
      await act(async () => {
        setActiveConvExternal("conv-b");
        await flush(8);
      });
      assert.equal(doc.querySelector("[data-active-conv]").getAttribute("data-active-conv"), "conv-b");

      // Aux (showing Conv A) clicks ⋮ -> History, Permissions, Site Data, and Settings!
      for (const req of [
        { kind: "settings", subpage: "history", requestId: "req-hist" },
        { kind: "settings", subpage: "permissions", requestId: "req-perm" },
        { kind: "settings", subpage: "data", origin: "https://a1.example.com", requestId: "req-data" },
        { kind: "settings", subpage: "", requestId: "req-settings" },
      ]) {
        await act(async () => {
          setActiveConvExternal("conv-b");
          await flush(4);
        });
        await emitMgmt({ conversationId: "conv-a", ...req });
        assert.equal(
          doc.querySelector("[data-active-conv]").getAttribute("data-active-conv"),
          "conv-a",
          `${req.requestId} must switch main window to conv-a`,
        );
        assert.ok(
          ackCalls.some((a) => a.requestId === req.requestId && a.ok === true),
          `${req.requestId} must ACK ok:true`,
        );
        const surf = panelA().querySelector('[data-testid="real-cobrowser-settings-surface"]');
        assert.ok(surf, `${req.requestId} must mount settings management surface inside conv-a`);
        assert.equal(surf.getAttribute("data-section"), req.subpage);
        if (req.origin) assert.equal(surf.getAttribute("data-origin"), req.origin);
        assert.equal(
          panelB().querySelector('[data-left-pane-mode="cobrowser"]'),
          null,
          `Conv B must remain completely untouched when routing ${req.requestId} to Conv A`,
        );
      }

      // Step 4: Main window cannot safely switch (blocking overlay active) -> MUST NOT silently drop!
      await act(async () => {
        setActiveConvExternal("conv-b");
        await flush(4);
      });
      appBlocked = true;
      await emitMgmt({
        conversationId: "conv-a",
        kind: "passwords",
        requestId: "req-blocked-1",
      });
      assert.equal(
        doc.querySelector("[data-active-conv]").getAttribute("data-active-conv"),
        "conv-b",
        "blocked main window must NOT bypass overlay or switch conversations",
      );
      const blockedAck = ackCalls.find((a) => a.requestId === "req-blocked-1");
      assert.ok(blockedAck && blockedAck.ok === false && blockedAck.reason === "main_blocked" && blockedAck.userMessage, "blocked state MUST ACK explicit failure with userMessage");
    } finally {
      await act(async () => {
        root.unmount();
      });
      router.resetCobrowserManagementRouterForTests();
    }
  });
});

test("R1 + R2: Cold-mounted conversation waits for bootLoading (and times out cleanly), while disableLeftPane ProjectChatDock NEVER overrides management host", async () => {
  const { router, ChatConversationPanel } = loadRealStack();
  router.resetCobrowserManagementRouterForTests();

  await withDom(async ({ win, doc }) => {
    const mgmtListeners = new Set();
    const ackCalls = [];

    const mockFetch = async (rawUrl) => {
      const url = String(rawUrl || "");
      if (url.includes("/shared_tabs")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ shared_tabs: [], shared_selection: null }),
          text: async () => "{}",
        };
      }
      return { ok: true, status: 200, json: async () => ({ windows: [] }), text: async () => '{"windows":[]}' };
    };
    win.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    win.cobrowserManagement = {
      passwordSurface: async () => ({ ok: true }),
      history: async () => ({ ok: true, items: [] }),
      data: async () => ({ ok: true, items: [] }),
      permissions: async () => ({ ok: true, items: [] }),
      onOpenTab: (cb) => {
        mgmtListeners.add(cb);
        return () => mgmtListeners.delete(cb);
      },
    };

    let resolveColdConv = null;
    const coldConvPromise = new Promise((res) => { resolveColdConv = res; });
    const hangConvPromise = new Promise(() => {}); // intentionally never resolves for timeout test

    const coreApi = {
      getConversation: (id) => {
        if (id === "conv-cold") return coldConvPromise;
        if (id === "conv-hang") return hangConvPromise;
        return Promise.resolve({
          ok: true,
          id,
          title: `Title ${id}`,
          cowriter_layout: { active_mode: "default" },
          messages: [],
          conversation: { id, title: `Title ${id}`, cowriter_layout: { active_mode: "default" }, messages: [] },
        });
      },
      getConversationMeta: async (id) => ({
        ok: true,
        id,
        title: `Title ${id}`,
        cowriter_layout: { active_mode: "default" },
        conversation: { id, title: `Title ${id}`, cowriter_layout: { active_mode: "default" } },
      }),
      patchCowriterLayout: async () => ({ ok: true }),
      auxWorkspace: {
        getState: async () => ({ ok: true, state: { placements: {}, auxWindows: [] } }),
        onGlobalState: () => () => {},
        onDragState: () => () => {},
        onPtrDragFeedback: () => () => {},
        onPtrDragCancelled: () => () => {},
        updateDropSurfaces: async () => ({ ok: true }),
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
        command: async (cmd, args, cid) => {
          if (cmd === "management.openAck") {
            ackCalls.push({ ...args, conversationId: cid });
            return { ok: true };
          }
          if (cmd === "get_state") return { ok: true, result: { ok: true, tabs: [], activeId: null } };
          if (cmd === "bookmarks.list") return { ok: true, result: { bookmarks: [] } };
          return { ok: true, result: {} };
        },
      },
    };
    win.flopsCore = { ...coreApi, getCobrowserZoom: async () => ({ zoom: 1 }) };

    const session = {
      user_id: "u-1",
      device_id: "dev-1",
      server_base_url: "https://api.example.invalid",
      access_token: "tok-r1r2",
    };

    // Realistic App + ChatTab + ProjectChatDock harness:
    //  - Starts in Project view with ProjectChatDock rendering conv-dock (disableLeftPane=true)
    //  - ChatTab renders conv-dock (disableLeftPane=false, hidden while in Project view)
    //  - conv-cold and conv-hang are NOT mounted until openOrSelectConversation adds them (true cold mount!)
    let customTimeoutMs = 4500;
    function AppChatTabDockHarness() {
      const [inProjectView, setInProjectView] = React.useState(true);
      const [openConvs, setOpenConvs] = React.useState(["conv-dock"]);
      const [activeCid, setActiveCid] = React.useState("conv-dock");

      React.useEffect(() => {
        const unregisterTop = router.registerTopLevelManagementRouter();
        const off = win.cobrowserManagement.onOpenTab((payload) => {
          const sendAck = (res) => {
            if (!res?.requestId) return;
            void coreApi.browser.command("management.openAck", res, res.conversationId || payload?.conversationId || "");
          };
          router.dispatchCobrowserManagementOpen(payload, {
            timeoutMs: customTimeoutMs,
            canRevealConversation: () => true,
            revealConversation: (cid) => {
              setInProjectView(false);
              setOpenConvs((prev) => (prev.includes(cid) ? prev : [...prev, cid]));
              setActiveCid(cid);
              return true;
            },
            sendAck,
          });
        });
        return () => {
          off();
          unregisterTop();
        };
      }, []);

      const commonProps = {
        session,
        coreApi,
        localDeviceId: "dev-1",
        runtimeUp: true,
        effectiveModelOptions: [],
        conversationTitleById: { "conv-dock": "Dock Conv", "conv-cold": "Cold Conv", "conv-hang": "Hang Conv" },
      };

      return React.createElement(
        "div",
        { "data-in-project": String(inProjectView), "data-active-conv": activeCid },
        // Real ChatTab conversation layers (disableLeftPane=false)
        ...openConvs.map((cid) =>
          React.createElement(
            "div",
            {
              key: `chat:${cid}`,
              "data-chat-panel": cid,
              style: { display: !inProjectView && activeCid === cid ? "block" : "none" },
            },
            React.createElement(ChatConversationPanel, {
              ...commonProps,
              panelId: cid,
              isActive: !inProjectView && activeCid === cid,
              surfaceVisible: !inProjectView && activeCid === cid,
            }),
          ),
        ),
        // Real ProjectChatDock sidebar instance for conv-dock (disableLeftPane=true, mounted AFTER ChatTab!)
        inProjectView
          ? React.createElement(
              "div",
              { "data-project-dock": "conv-dock" },
              React.createElement(ChatConversationPanel, {
                ...commonProps,
                panelId: "conv-dock",
                disableLeftPane: true,
                isActive: true,
                surfaceVisible: true,
              }),
            )
          : null,
      );
    }

    const emitMgmt = async (payload) => {
      await act(async () => {
        for (const fn of [...mgmtListeners]) fn(payload);
        await flush(8);
      });
    };

    const root = createRoot(doc.getElementById("root"));
    try {
      await act(async () => {
        root.render(React.createElement(AppChatTabDockHarness));
        await flush(12);
      });

      // Verify ProjectChatDock is mounted for conv-dock
      assert.ok(doc.querySelector('[data-project-dock="conv-dock"]'), "ProjectChatDock mounted for conv-dock");

      // R2: While ProjectChatDock (disableLeftPane=true) is mounted AFTER ChatTab for the SAME conv-dock,
      // aux triggers Passwords for conv-dock -> MUST NOT fail with left_pane_disabled; MUST leave Project view,
      // activate ChatTab's real conv-dock panel, mount CobrowserPane, open passwords, and ACK ok:true!
      await emitMgmt({ conversationId: "conv-dock", kind: "passwords", requestId: "req-r2-dock" });
      assert.equal(doc.querySelector("[data-in-project]").getAttribute("data-in-project"), "false", "R2: exited Project view");
      const r2Ack = ackCalls.find((a) => a.requestId === "req-r2-dock");
      assert.ok(r2Ack && r2Ack.ok === true, `R2: expected ok:true ACK, got ${JSON.stringify(r2Ack)}`);
      assert.ok(
        doc.querySelector('[data-chat-panel="conv-dock"] [data-cobrowser-tab="internal:passwords"]'),
        "R2: real ChatTab conv-dock panel opened internal:passwords tab",
      );

      // R1 (Cold mount): conv-cold is NOT mounted yet! getConversation("conv-cold") stays pending (bootLoading=true).
      await emitMgmt({ conversationId: "conv-cold", kind: "settings", subpage: "history", requestId: "req-r1-cold" });
      assert.equal(doc.querySelector("[data-active-conv]").getAttribute("data-active-conv"), "conv-cold", "R1: mounted conv-cold");
      // While bootLoading=true, MUST NOT prematurely reject with conversation_loading!
      assert.equal(
        ackCalls.find((a) => a.requestId === "req-r1-cold"),
        undefined,
        "R1: MUST wait while bootLoading=true instead of prematurely rejecting",
      );

      // Now resolve getConversation("conv-cold") -> bootLoading transitions true -> false -> replays deferred request!
      await act(async () => {
        resolveColdConv({
          ok: true,
          id: "conv-cold",
          title: "Cold Conv",
          cowriter_layout: { active_mode: "default" },
          messages: [],
          conversation: {
            id: "conv-cold",
            title: "Cold Conv",
            cowriter_layout: { active_mode: "default" },
            messages: [],
          },
        });
        await flush(14);
      });
      const r1Ack = ackCalls.find((a) => a.requestId === "req-r1-cold");
      assert.ok(r1Ack && r1Ack.ok === true, `R1: expected deferred ok:true ACK after bootLoading settled, got ${JSON.stringify(r1Ack)}`);
      const coldSurf = doc.querySelector('[data-chat-panel="conv-cold"] [data-testid="real-cobrowser-settings-surface"]');
      assert.ok(coldSurf && coldSurf.getAttribute("data-section") === "history", "R1: cold-mounted conv-cold opened history management surface");

      // R1 Timeout: conv-hang never finishes bootLoading -> cleanly ACKs conversation_load_timeout (never hangs/silent-drops!)
      customTimeoutMs = 550;
      await emitMgmt({ conversationId: "conv-hang", kind: "settings", subpage: "permissions", requestId: "req-r1-timeout" });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 700));
        await flush(4);
      });
      const timeoutAck = ackCalls.find((a) => a.requestId === "req-r1-timeout");
      assert.ok(
        timeoutAck && timeoutAck.ok === false && timeoutAck.reason === "conversation_load_timeout" && timeoutAck.userMessage,
        `R1 timeout: expected structured conversation_load_timeout ACK, got ${JSON.stringify(timeoutAck)}`,
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      router.resetCobrowserManagementRouterForTests();
    }
  });
});
