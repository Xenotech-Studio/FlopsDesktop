"use strict";

/**
 * Mounted-component behavioral regressions for CobrowserPane conversation-epoch
 * isolation (transition-frame leak, late HTTP 200 across A -> B -> A) and
 * CAS-history peer takeover vs own-echo preservation.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const babel = require("@babel/core");
const React = require("react");
const { act } = React;
const { createRoot } = require("react-dom/client");
const { JSDOM } = require("jsdom");

const base = path.resolve(__dirname, "..");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function loadCobrowserPane(domWindow) {
  const cache = new Map();
  const noopComponent = () => null;
  const iconsProxy = new Proxy({}, { get: (_t, prop) => (prop === "__esModule" ? true : noopComponent) });

  function resolveFile(fromDir, spec) {
    const raw = path.resolve(fromDir, spec);
    if (fs.existsSync(raw) && fs.statSync(raw).isFile()) return raw;
    for (const ext of [".js", ".jsx", ".mjs", ".cjs"]) {
      if (fs.existsSync(raw + ext)) return raw + ext;
    }
    if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
      for (const idx of ["index.js", "index.jsx", "index.mjs"]) {
        if (fs.existsSync(path.join(raw, idx))) return path.join(raw, idx);
      }
    }
    return raw;
  }

  function load(file) {
    if (file.endsWith(".css")) return {};
    if (cache.has(file)) return cache.get(file).exports;
    const rel = path.relative(base, file).replace(/\\/g, "/");
    if (rel === "src/components/CobrowserPrivatePane.jsx" || rel === "src/components/CobrowserPrivatePane.js") {
      return {
        __esModule: true,
        default: noopComponent,
        usePrivateGroup: () => ({ state: { tabs: [], selected: false }, command: async () => ({}), hostRef: { current: null } }),
        PrivateGroupToggle: noopComponent,
      };
    }
    if (
      rel === "src/components/MinimizeWorkspaceButton.jsx"
      || rel === "src/components/ExternalReferenceCard.jsx"
      || rel === "src/components/ExternalWaitCard.jsx"
      || rel === "src/components/CobrowserNavigationStatus.jsx"
      || rel === "src/components/CobrowserTabIcon.jsx"
      || rel === "src/components/CobrowserSettingsModal.jsx"
      || rel === "src/components/CobrowserRelayStats.jsx"
      || rel === "src/components/LeftPaneLeadControls.jsx"
      || rel === "src/components/CobrowserDialog.jsx"
      || rel === "src/components/CobrowserAddressBarControls.jsx"
      || rel === "src/components/CocoderPorts.jsx"
    ) {
      return {
        __esModule: true,
        default: noopComponent,
        hasNavigationStatus: () => false,
        CobrowserNavigationNotice: noopComponent,
        createRelayStats: () => ({ frames: 0, decodeMs: 0, rttAt: 0 }),
        recordRelayFrame: () => {},
        measureRelayRequest: async (_u, fn) => ({ result: await fn(), timing: {} }),
        CocoderPortIndicator: noopComponent,
        CobrowserBookmarkStarButton: noopComponent,
        CobrowserAddressTrailingControls: noopComponent,
        openPortForwardDialog: () => {},
      };
    }
    if (rel === "src/lib/nativeViewportVisibility.js") {
      return {
        useNativeViewportPresence: () => ({ onScreen: true, occluded: false }),
        useViewportSurfacePresence: () => ({ onScreen: true, rect: { x: 0, y: 0, width: 800, height: 600 }, rectKey: "800x600" }),
        probeAnchor: () => ({ onScreen: true, occluded: false }),
        probeSurfaceVisible: () => true,
      };
    }
    if (rel === "src/lib/escClaimRegistry.js") return { useEscClaim: () => {} };
    if (rel === "src/lib/browserOcclusionRegistry.js") {
      return {
        useBrowserOcclusionClaim: () => {},
        useIsBrowserOccluded: () => false,
        isBrowserOccluded: () => false,
      };
    }
    if (rel === "src/lib/useBrowserTabEdgeFade.js") return { __esModule: true, default: () => {} };
    if (rel === "src/cocoder-ui-core/lib/cocoderFs.js") {
      return {
        cocoderListDevices: async () => ([{
          deviceId: "mac-local",
          name: "MacBook",
          online: true,
          capabilities: ["executor.browser", "executor.browser.shared_tabs.v2"],
        }]),
        cocoderStatFile: async () => null,
        isPathWithinRoot: () => false,
        pathDirname: (p) => p,
      };
    }
    if (rel === "src/flops-chat-ui/index.js") {
      return {
        TAB_DRAG_MIMES: { BROWSER: "application/x-flops-browser-tab" },
        applyTabReorder: (arr) => arr,
        computeTabReorderSlot: () => null,
        tabDragSession: { startSession: () => 1, endSession: () => {}, setReorderTarget: () => {}, commitReorder: () => {}, getVisibleReorderTarget: () => null },
      };
    }

    const mod = { exports: {} };
    cache.set(file, mod);
    const code = babel.transformSync(fs.readFileSync(file, "utf8"), {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [
        [require.resolve("@babel/preset-env"), { targets: { node: "current" } }],
        [require.resolve("@babel/preset-react"), { runtime: "automatic" }],
      ],
    }).code;
    vm.runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      window: domWindow,
      document: domWindow.document,
      navigator: domWindow.navigator,
      localStorage: domWindow.localStorage,
      getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
      CustomEvent: domWindow.CustomEvent,
      AbortController,
      AbortSignal,
      fetch: (...args) => domWindow.fetch(...args),
      crypto: globalThis.crypto,
      performance: globalThis.performance,
      ResizeObserver: domWindow.ResizeObserver,
      MutationObserver: domWindow.MutationObserver,
      requestAnimationFrame: domWindow.requestAnimationFrame,
      cancelAnimationFrame: domWindow.cancelAnimationFrame,
      console,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      require: (spec) => {
        if (spec === "lucide-react") return iconsProxy;
        if (spec.endsWith(".css")) return {};
        if (spec.startsWith(".")) return load(resolveFile(path.dirname(file), spec));
        return require(spec);
      },
    });
    return mod.exports;
  }

  return load(path.join(base, "src/components/CobrowserPane.jsx")).default;
}

async function mountPane(conversations, { extraPanes = [] } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const win = dom.window;
  win.ResizeObserver = class { observe() {} disconnect() {} };
  win.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  win.CSS = { escape: (s) => String(s) };

  const prevGlobals = {
    window: global.window,
    document: global.document,
    navigator: global.navigator,
    localStorage: global.localStorage,
    CustomEvent: global.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: global.IS_REACT_ACT_ENVIRONMENT,
  };
  global.window = win;
  global.document = win.document;
  global.localStorage = win.localStorage;
  global.CustomEvent = win.CustomEvent;
  global.IS_REACT_ACT_ENVIRONMENT = true;

  const stateListeners = new Set();
  const tabActivateCommands = [];
  const execGetStateCalls = [];
  const setVisibleCalls = [];
  const pendingSelects = [];
  let holdSelect = false;
  let honorAbort = true;
  let omitSelectionOn409 = false;

  const bridgeStateByConv = new Map();
  const serverConvState = new Map();
  for (const [cid, init] of Object.entries(conversations)) {
    bridgeStateByConv.set(cid, {
      tabs: init.tabs.map((t) => ({ ...t })),
      activeId: init.activeId,
    });
    serverConvState.set(cid, {
      sharedTabs: (init.sharedTabs || []).map((t) => ({ ...t })),
      sharedSelection: { ...(init.sharedSelection || { shared_tab_id: "", revision: 0 }) },
      windows: (init.serverWindows || []).map((w) => ({ ...w })),
    });
  }

  const browser = {
    identify: () => {},
    attachUI: () => {},
    detachUI: () => {},
    setBounds: () => {},
    setVisible: async (visible, cid, owner, reason) => {
      setVisibleCalls.push({ visible, cid, owner, reason });
      return { ok: true };
    },
    viewportStill: async () => ({ ok: true, result: { still: null } }),
    onState: (fn) => {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    onZoom: () => () => {},
    onActivity: () => () => {},
    command: async (command, args = {}, cid = "") => {
      const st = bridgeStateByConv.get(cid) || { tabs: [], activeId: null };
      if (command === "get_state") {
        return { ok: true, result: { ok: true, tabs: st.tabs, activeId: st.activeId, executorId: "mac-local", consumedNewtabIds: [] } };
      }
      if (command === "tab.activate") {
        if (tabActivateCommands.length >= 30) return new Promise(() => {});
        tabActivateCommands.push({ conversationId: cid, id: args.id, sharedTabId: args.sharedTabId || "" });
        if (st.tabs.some((t) => t.id === args.id)) {
          st.activeId = args.id;
          for (const fn of stateListeners) {
            fn({ groupKey: cid, tabs: st.tabs, activeId: st.activeId });
          }
          return { ok: true, result: { ok: true, activeId: st.activeId } };
        }
        return { ok: false, error: "window_not_found" };
      }
      return { ok: true, result: { ok: true } };
    },
  };
  win.flopsCore = { platform: "darwin", browser };

  win.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    const cid = u.searchParams.get("conversation_id") || "";
    if (u.pathname === "/api/cobrowser/shared_tabs" && (!opts.method || opts.method === "GET")) {
      const st = serverConvState.get(cid) || { sharedTabs: [], sharedSelection: { shared_tab_id: "", revision: 0 } };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          shared_tabs: st.sharedTabs,
          shared_selection: { ...st.sharedSelection },
          shared_order_revision: 1,
        }),
      };
    }
    if (u.pathname === "/api/cobrowser/windows") {
      const st = serverConvState.get(cid) || { windows: [] };
      return { ok: true, status: 200, json: async () => ({ windows: st.windows }) };
    }
    if (u.pathname === "/api/cobrowser/exec") {
      const body = JSON.parse(opts.body || "{}");
      const st = bridgeStateByConv.get(body.conversation_id) || { tabs: [], activeId: null };
      if (body.command === "get_state") {
        execGetStateCalls.push(body.conversation_id);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, tabs: st.tabs, activeId: st.activeId, executorId: "mac-local", consumedNewtabIds: [] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (u.pathname === "/api/cobrowser/shared_tabs/select") {
      const body = JSON.parse(opts.body || "{}");
      const resolveCas = () => {
        const st = serverConvState.get(body.conversation_id);
        if (Number(body.base_revision) === Number(st.sharedSelection.revision)) {
          st.sharedSelection = {
            shared_tab_id: String(body.shared_tab_id || ""),
            revision: Number(st.sharedSelection.revision) + 1,
          };
          return { status: 200, payload: { ok: true, selection: { ...st.sharedSelection } } };
        }
        return {
          status: 409,
          payload: omitSelectionOn409
            ? { detail: "selection_conflict" }
            : { ok: false, selection: { ...st.sharedSelection } },
        };
      };
      if (!holdSelect) {
        const r = resolveCas();
        return { ok: r.status === 200, status: r.status, json: async () => r.payload };
      }
      const deferred = createDeferred();
      const entry = {
        body,
        settled: false,
        resolveCas: () => {
          if (entry.settled) return "settled";
          entry.settled = true;
          const r = resolveCas();
          deferred.resolve({ ok: r.status === 200, status: r.status, json: async () => r.payload });
          return r.status;
        },
      };
      if (opts.signal && honorAbort) {
        opts.signal.addEventListener("abort", () => {
          if (!entry.settled) {
            entry.settled = true;
            deferred.reject(new Error("aborted"));
          }
        });
      }
      pendingSelects.push(entry);
      return deferred.promise;
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const CobrowserPane = loadCobrowserPane(win);
  const root = createRoot(win.document.getElementById("root"));
  const session = {
    device_id: "mac-local",
    server_base_url: "https://server.test",
    access_token: "tok-test",
  };
  let currentCid = Object.keys(conversations)[0];

  const flush = async (turns = 4) => {
    for (let i = 0; i < turns; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  };

  const renderConv = async (cid) => {
    currentCid = cid;
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          null,
          React.createElement("div", { "data-pane-key": "primary" },
            React.createElement(CobrowserPane, { conversationId: cid, paneActive: true, session })),
          ...extraPanes.map((ep, idx) =>
            React.createElement("div", { key: `extra-${idx}`, "data-pane-key": ep.key || `extra-${idx}` },
              React.createElement(CobrowserPane, { conversationId: ep.conversationId, paneActive: ep.paneActive, session }))),
        ),
      );
    });
    await flush(5);
  };

  await renderConv(currentCid);

  const observe = () => {
    const primary = win.document.querySelector('[data-pane-key="primary"]') || win.document;
    const activeShared = Array.from(primary.querySelectorAll(".browser-tab--shared.is-active"))
      .map((el) => el.getAttribute("data-cobrowser-tab") || "");
    return {
      activeShared,
      bridgeActiveId: bridgeStateByConv.get(currentCid)?.activeId || null,
      tabActivateCommands: tabActivateCommands.slice(),
      serverSelection: { ...serverConvState.get(currentCid).sharedSelection },
    };
  };

  const clickSharedTab = async (sharedTabId) => {
    const primary = win.document.querySelector('[data-pane-key="primary"]') || win.document;
    const el = primary.querySelector(`[data-cobrowser-tab="${sharedTabId}"]`);
    assert.ok(el, `shared tab ${sharedTabId} should be rendered`);
    await act(async () => {
      el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });
    await flush(4);
    return observe();
  };

  const dispatchSse = async (cid, selection) => {
    await act(async () => {
      win.dispatchEvent(new win.CustomEvent("flopsInboxCobrowserSharedSelection", {
        detail: { conversationId: cid, selection },
      }));
    });
    await flush(5);
    return observe();
  };

  const dispatchSharedTabsChanged = async (cid) => {
    await act(async () => {
      win.dispatchEvent(new win.CustomEvent("flopsInboxCobrowserSharedTabsChanged", {
        detail: { conversationId: cid },
      }));
    });
    await flush(5);
    return observe();
  };

  const unmount = async () => {
    await act(async () => { root.unmount(); });
    dom.window.close();
    global.window = prevGlobals.window;
    global.document = prevGlobals.document;
    global.localStorage = prevGlobals.localStorage;
    global.CustomEvent = prevGlobals.CustomEvent;
    global.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
  };

  return {
    renderConv,
    clickSharedTab,
    dispatchSse,
    dispatchSharedTabsChanged,
    observe,
    flush,
    unmount,
    pendingSelects,
    tabActivateCommands,
    execGetStateCalls,
    setVisibleCalls,
    serverConvState,
    setHoldSelect: (v) => { holdSelect = v; },
    setHonorAbort: (v) => { honorAbort = v; },
    setOmitSelectionOn409: (v) => { omitSelectionOn409 = v; },
  };
}

function twoConvsFixture() {
  return {
    "conv-1": {
      tabs: [
        { id: "win-a", sharedTabId: "sh-a", url: "https://a.test/", title: "A" },
        { id: "win-b", sharedTabId: "sh-b", url: "https://b.test/", title: "B" },
        { id: "win-c", sharedTabId: "sh-c", url: "https://c.test/", title: "C" },
      ],
      activeId: "win-a",
      sharedTabs: [
        { shared_tab_id: "sh-a", generation: 1, canonical_revision: 1, canonical_url: "https://a.test/", title: "A", instances: [{ device_id: "mac-local" }] },
        { shared_tab_id: "sh-b", generation: 1, canonical_revision: 1, canonical_url: "https://b.test/", title: "B", instances: [{ device_id: "mac-local" }] },
        { shared_tab_id: "sh-c", generation: 1, canonical_revision: 1, canonical_url: "https://c.test/", title: "C", instances: [{ device_id: "mac-local" }] },
      ],
      sharedSelection: { shared_tab_id: "sh-a", revision: 1 },
    },
    "conv-2": {
      tabs: [
        { id: "win-x", sharedTabId: "sh-x", url: "https://x.test/", title: "X" },
      ],
      activeId: "win-x",
      sharedTabs: [
        { shared_tab_id: "sh-x", generation: 1, canonical_revision: 1, canonical_url: "https://x.test/", title: "X", instances: [{ device_id: "mac-local" }] },
      ],
      sharedSelection: { shared_tab_id: "sh-x", revision: 1 },
    },
  };
}

test("conversation switch A -> B -> A: zero transition-frame activate leak and stale visit-1 HTTP 200 rejected on both B and revisit A", async () => {
  const app = await mountPane(twoConvsFixture());
  try {
    app.setHoldSelect(true);
    app.setHonorAbort(false);
    app.tabActivateCommands.length = 0;

    // Visit #1 of conv-1: click sh-b (POST /select stays in-flight).
    await app.clickSharedTab("sh-b");
    const staleReqVisit1 = app.pendingSelects.find((r) => r.body.conversation_id === "conv-1" && r.body.shared_tab_id === "sh-b");
    assert.ok(staleReqVisit1);

    // Switch conv-1 -> conv-2: transition render must NOT leak win-b to conv-2.
    await app.renderConv("conv-2");
    const onConv2 = app.observe();
    assert.deepEqual(onConv2.activeShared, ["sh-x"]);
    assert.equal(onConv2.bridgeActiveId, "win-x");
    assert.equal(
      app.tabActivateCommands.filter((c) => c.conversationId === "conv-2" && c.id === "win-b").length,
      0,
      "must not leak conv-1 win-b tab.activate into conv-2",
    );

    // Switch back conv-2 -> conv-1 (visit #2, new monotonic convEpoch):
    // server still sits at sh-a rev 1 (visit #1 select hasn't resolved yet).
    await app.renderConv("conv-1");
    assert.deepEqual(app.observe().activeShared, ["sh-a"]);

    // Now visit #1's stale HTTP 200 (sh-b rev 2) finally resolves!
    // Monotonic convEpoch MUST reject it even though conversationId === 'conv-1' again.
    await act(async () => {
      staleReqVisit1.resolveCas();
    });
    await app.flush(5);
    assert.deepEqual(
      app.observe().activeShared,
      ["sh-a"],
      "stale visit-1 HTTP 200 must not pollute visit-2 of conv-1 across A -> B -> A",
    );
  } finally {
    await app.unmount();
  }
});

test("in-flight local select(B): peer SSE at rev 2 (delta=1, no hardcoded delta) takes over and prevents stale 409 rebase", async () => {
  const app = await mountPane(twoConvsFixture());
  try {
    app.setHoldSelect(true);

    // Local click B sends select(sh-b, base_revision=1).
    await app.clickSharedTab("sh-b");
    assert.deepEqual(app.observe().activeShared, ["sh-b"]);
    const reqB = app.pendingSelects.find((r) => r.body.shared_tab_id === "sh-b");
    assert.ok(reqB);

    // Peer device wins CAS at rev 2 (exact delta=1!) for sh-c and pushes SSE.
    app.serverConvState.get("conv-1").sharedSelection = { shared_tab_id: "sh-c", revision: 2 };
    const afterPeer = await app.dispatchSse("conv-1", { shared_tab_id: "sh-c", revision: 2 });
    assert.deepEqual(afterPeer.activeShared, ["sh-c"]);
    assert.equal(afterPeer.bridgeActiveId, "win-c");

    // Stale select(B) arrives at server and gets 409; must NOT rebase or overwrite sh-c!
    app.setHoldSelect(false);
    let statusB = null;
    await act(async () => {
      statusB = reqB.resolveCas();
    });
    await app.flush(6);
    assert.equal(statusB, 409);
    const finalObs = app.observe();
    assert.deepEqual(finalObs.activeShared, ["sh-c"]);
    assert.equal(finalObs.bridgeActiveId, "win-c");
    assert.deepEqual(finalObs.serverSelection, { shared_tab_id: "sh-c", revision: 2 });
  } finally {
    await app.unmount();
  }
});

test("single selection authority: legacy/newtab/popup tabs never ping-pong against selected shared tab, while pure-legacy restore still works", async () => {
  const mixed = await mountPane({
    "conv-1": {
      tabs: [
        { id: "win-a", sharedTabId: "sh-a", url: "https://a.test/", title: "A" },
        { id: "win-b", sharedTabId: "sh-b", url: "https://b.test/", title: "B" },
        { id: "win-L", url: "https://legacy.test/", title: "Legacy", globalId: "mac-local:win-L" },
        { id: "win-pop", awaitingSharedClaim: true, url: "https://pop.test/", title: "Popup", globalId: "mac-local:win-pop" },
        { id: "newtab-1", special: "newtab", url: "flops://newtab", title: "New Tab", globalId: "mac-local:newtab-1" },
      ],
      activeId: "win-L",
      sharedTabs: [
        { shared_tab_id: "sh-a", generation: 1, canonical_revision: 1, canonical_url: "https://a.test/", title: "A", instances: [{ device_id: "mac-local" }] },
        { shared_tab_id: "sh-b", generation: 1, canonical_revision: 1, canonical_url: "https://b.test/", title: "B", instances: [{ device_id: "mac-local" }] },
      ],
      sharedSelection: { shared_tab_id: "", revision: 1 },
      serverWindows: [
        { window_id: "mac-local:win-L", executor_id: "mac-local", url: "https://legacy.test/", title: "Legacy", shared_with: ["conv-other"] },
        { window_id: "mac-local:newtab-1", special: "newtab", executor_id: "mac-local", url: "flops://newtab", title: "New Tab" },
      ],
    },
  });
  try {
    mixed.tabActivateCommands.length = 0;
    mixed.execGetStateCalls.length = 0;
    mixed.setVisibleCalls.length = 0;

    // Click shared tab sh-b ONCE, then stop touching and wait multiple ticks.
    await mixed.clickSharedTab("sh-b");
    await mixed.flush(12);

    assert.deepEqual(
      mixed.tabActivateCommands.map((c) => c.id),
      ["win-b"],
      "single click on sh-b must activate win-b once without ping-ponging to legacy/popup/newtab",
    );
    assert.equal(mixed.observe().bridgeActiveId, "win-b");
    assert.deepEqual(mixed.observe().activeShared, ["sh-b"]);
    assert.equal(mixed.execGetStateCalls.length, 0, "no visibility/restore get_state storm after clicking live shared tab");
    assert.equal(mixed.setVisibleCalls.filter((c) => c.reason === "presence").length, 0, "no redundant presence setVisible storm");
  } finally {
    await mixed.unmount();
  }

  // Pure-legacy workspace (no shared tabs, activeId=null) must still auto-restore win-L.
  const pureLegacy = await mountPane({
    "conv-legacy": {
      tabs: [
        { id: "win-L", url: "https://legacy.test/", title: "Legacy", globalId: "mac-local:win-L" },
      ],
      activeId: null,
      sharedTabs: [],
      sharedSelection: { shared_tab_id: "", revision: 0 },
      serverWindows: [
        { window_id: "mac-local:win-L", executor_id: "mac-local", url: "https://legacy.test/", title: "Legacy" },
      ],
    },
  });
  try {
    await pureLegacy.flush(8);
    assert.equal(pureLegacy.observe().bridgeActiveId, "win-L", "pure-legacy workspace still restores ordinary legacy tab");
    assert.ok(pureLegacy.tabActivateCommands.some((c) => c.id === "win-L"));
  } finally {
    await pureLegacy.unmount();
  }
});

test("stale-rev poll on previous tab does not bounce B -> A, and hidden paneActive=false pane never preempts active pane", async () => {
  const app = await mountPane(twoConvsFixture(), {
    extraPanes: [{ key: "hidden-same-conv", conversationId: "conv-1", paneActive: false }],
  });
  try {
    app.tabActivateCommands.length = 0;
    app.execGetStateCalls.length = 0;
    app.setHoldSelect(true);
    app.setOmitSelectionOn409(true);

    // Server already at sh-a rev 2 while client is at sh-a rev 1.
    app.serverConvState.get("conv-1").sharedSelection = { shared_tab_id: "sh-a", revision: 2 };

    // Click sh-b ONCE in active pane while hidden pane sits on conv-1 with paneActive=false.
    await app.clickSharedTab("sh-b");
    await app.flush(8);
    assert.deepEqual(
      app.tabActivateCommands.map((c) => c.id),
      ["win-b"],
      "hidden paneActive=false pane must not fight active pane with tab.activate(win-a)",
    );

    // Title-change SSE triggers GET /shared_tabs returning { sh-a, rev: 2 } mid-flight.
    const afterPoll = await app.dispatchSharedTabsChanged("conv-1");
    assert.deepEqual(afterPoll.activeShared, ["sh-b"], "stale-rev poll on previous tab sh-a must not bounce highlight back to sh-a");
    assert.equal(afterPoll.bridgeActiveId, "win-b", "stale-rev poll on previous tab sh-a must not bounce view back to win-a");

    // Release POST /select(sh-b, base=1) -> real server.py 409 without selection -> rebases cleanly onto rev 2 -> rev 3!
    app.setHoldSelect(false);
    const reqB = app.pendingSelects.find((r) => r.body.shared_tab_id === "sh-b");
    assert.ok(reqB);
    await act(async () => { reqB.resolveCas(); });
    await app.flush(10);

    const finalObs = app.observe();
    assert.deepEqual(finalObs.activeShared, ["sh-b"]);
    assert.equal(finalObs.bridgeActiveId, "win-b");
    assert.deepEqual(finalObs.serverSelection, { shared_tab_id: "sh-b", revision: 3 });
    assert.deepEqual(
      app.tabActivateCommands.map((c) => c.id),
      ["win-b"],
      "entire 1-click + mid-flight poll + 409 rebase flow must emit exactly one tab.activate(win-b)",
    );
    assert.equal(app.execGetStateCalls.length, 0, "no idle visibility get_state loop during or after switch");
  } finally {
    await app.unmount();
  }
});
