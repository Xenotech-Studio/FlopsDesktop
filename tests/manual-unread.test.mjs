import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import {
  setHold,
  clearHold,
  applyInboxUnreadToHold,
  applyInboxSnapshotToHold,
  shouldAutoClearActiveUnread,
  shouldShowTabUnread,
} from "../src/lib/manualUnreadHold.mjs";

const require = createRequire(import.meta.url);

test("manualUnreadHold prevents immediate auto-clear on active tab and allows active checkmark", () => {
  const unread = { c1: true };
  let hold = {};

  // Local manual mark on active tab c1
  hold = setHold(hold, "c1");
  assert.equal(shouldAutoClearActiveUnread("c1", unread, hold, true), false);
  assert.equal(
    shouldShowTabUnread({
      tabId: "c1",
      activeConversationId: "c1",
      tabStreaming: false,
      tabHasTasks: false,
      unreadById: unread,
      holdById: hold,
    }),
    true,
  );

  // Streaming hides checkmark even when held
  assert.equal(
    shouldShowTabUnread({
      tabId: "c1",
      activeConversationId: "c1",
      tabStreaming: true,
      tabHasTasks: false,
      unreadById: unread,
      holdById: hold,
    }),
    false,
  );

  // Switching away releases hold; returning later resumes normal auto-clear
  const released = clearHold(hold, "c1");
  assert.equal(shouldAutoClearActiveUnread("c1", unread, released, true), true);
  assert.equal(
    shouldShowTabUnread({
      tabId: "c1",
      activeConversationId: "c1",
      tabStreaming: false,
      tabHasTasks: false,
      unreadById: unread,
      holdById: released,
    }),
    false,
  );
});

test("cross-device manual unread and SSE reconnect snapshot protect active tab; non-chat page never auto-clears", () => {
  // 1. Live cross-device manual SSE while chat is visible -> held
  const held = applyInboxUnreadToHold(
    {},
    { type: "conversation_unread", conversation_id: "c1", unread: true, reason: "manual" },
    "c1",
    true,
  );
  assert.equal(held.c1, true);
  assert.equal(shouldAutoClearActiveUnread("c1", { c1: true }, held, true), false);

  // 2. Non-manual run completion on active visible tab -> still auto-clears
  const notHeld = applyInboxUnreadToHold(
    {},
    { type: "conversation_unread", conversation_id: "c1", unread: true },
    "c1",
    true,
  );
  assert.equal(notHeld.c1, undefined);
  assert.equal(shouldAutoClearActiveUnread("c1", { c1: true }, notHeld, true), true);

  // 3. Reconnect inbox_snapshot carrying manual_unread={c1: true} seeds hold on visible active tab
  const reconnectedHeld = applyInboxSnapshotToHold({}, { c1: true, c2: true }, { c1: true }, "c1", true);
  assert.equal(reconnectedHeld.c1, true);
  assert.equal(shouldAutoClearActiveUnread("c1", { c1: true, c2: true }, reconnectedHeld, true), false);

  // 4. Reconnect inbox_snapshot without manual_unread drops stale hold when unread disappears
  assert.deepEqual(applyInboxSnapshotToHold(reconnectedHeld, { c2: true }, {}, "c1", true), {});

  // 5. Desktop non-chat page (Settings / Docs / Project workspace -> chatVisible=false):
  // NEVER auto-clears even without manual hold!
  assert.equal(shouldAutoClearActiveUnread("c1", { c1: true }, {}, false), false);
  const nonChatManual = applyInboxSnapshotToHold({}, { c1: true }, { c1: true }, "c1", false);
  assert.equal(nonChatManual.c1, undefined);
  // Once user navigates back to Chat (chatVisible=true), re-entering clears unread normally
  assert.equal(shouldAutoClearActiveUnread("c1", { c1: true }, nonChatManual, true), true);
});

test("real Electron IPC handler core:chat:setConversationUnread forwards to runtime and validates inputs", async () => {
  const registered = new Map();
  const fakeIpcMain = {
    handle(channel, fn) {
      registered.set(channel, fn);
    },
    on() {},
    removeHandler() {},
  };
  const calls = [];
  const fakeRuntime = {
    async requestRuntimeWithAutoStart(reqPath, reqInit) {
      calls.push({ reqPath, reqInit });
      return { ok: true, conversation_id: "conv 1", unread: true };
    },
    async requestRuntimeStatusOnly() { return {}; },
    async startCoreServiceFromUi() { return {}; },
    async restartCoreServiceFromUi() { return {}; },
    async stopCoreServiceFromUi() { return {}; },
  };

  const Module = require("node:module");
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        ipcMain: fakeIpcMain,
        app: { getPath: () => "/tmp", getVersion: () => "0.0.0-test", isPackaged: false },
        BrowserWindow: { getAllWindows: () => [] },
        dialog: {},
        shell: {},
        clipboard: {},
        nativeTheme: { shouldUseDarkColors: false },
        screen: {},
        Menu: {},
        session: {},
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const ipcPath = path.resolve(process.cwd(), "main/ipcHandlers.js");
    delete require.cache[ipcPath];
    const { registerIpcHandlers } = require(ipcPath);
    registerIpcHandlers({
      ipcMain: fakeIpcMain,
      app: { getPath: () => "/tmp", getVersion: () => "0.0.0-test", isPackaged: false, on() {} },
      getMainWindow: () => null,
      runtime: fakeRuntime,
      settings: { getSettings: () => ({}), updateSettings: () => ({}) },
      launchAgent: {},
      shell: {},
    });
    const handler = registered.get("core:chat:setConversationUnread");
    assert.equal(typeof handler, "function", "core:chat:setConversationUnread IPC handler must be registered");

    const res = await handler({}, { conversationId: "conv 1", unread: true });
    assert.deepEqual(res, { ok: true, conversation_id: "conv 1", unread: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].reqPath, "/core/chat/conversations/conv%201/unread");
    assert.equal(calls[0].reqInit.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].reqInit.body), { unread: true });

    await assert.rejects(() => handler({}, { conversationId: "", unread: true }), /conversation_id is required/);
    await assert.rejects(() => handler({}, { conversationId: "conv 1", unread: "yes" }), /unread must be boolean/);
  } finally {
    Module._load = origLoad;
  }
});

test("Desktop wiring: tab context menu, index.js visibility guard, preload, and Core route", () => {
  const root = process.cwd();
  const chatTab = fs.readFileSync(path.join(root, "src/components/ChatTab.jsx"), "utf8");
  const indexJs = fs.readFileSync(path.join(root, "src/index.js"), "utf8");
  const preload = fs.readFileSync(path.join(root, "bridge/preload.js"), "utf8");

  assert.match(chatTab, /shouldShowTabUnread/);
  assert.match(chatTab, /标为未读/);
  assert.match(chatTab, /onMarkConversationUnread/);

  assert.match(indexJs, /manualUnreadHoldById/);
  assert.match(indexJs, /markConversationUnread/);
  assert.match(indexJs, /const chatVisible = activeTab === "chat" && !selectedProject && !docsOpen/);
  assert.match(indexJs, /shouldAutoClearActiveUnread\(id, panelUnreadById, manualUnreadHoldById, chatVisible\)/);
  assert.match(indexJs, /ev\.manual_unread/);

  assert.match(preload, /setConversationUnread/);
});

function createHookHarness() {
  const states = [];
  const refs = [];
  let sIdx = 0;
  let rIdx = 0;
  const ReactMock = {
    Fragment: Symbol.for("react.fragment"),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && typeof c !== "boolean");
      return { type, props: { ...(props || {}), children: flat.length <= 1 ? flat[0] : flat } };
    },
    useState(init) {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === "function" ? init() : init;
      const setter = (val) => {
        states[i] = typeof val === "function" ? val(states[i]) : val;
      };
      return [states[i], setter];
    },
    useRef(init) {
      const i = rIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect() {},
    useLayoutEffect() {},
  };
  return {
    ReactMock,
    render(Component, props) {
      sIdx = 0;
      rIdx = 0;
      return Component(props);
    },
  };
}

function collectElements(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children !== undefined) collectElements(children, pred, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) return textOf(node.props.children);
  return "";
}

test("Real ChatTab.jsx top tab right-click menu invokes onMarkConversationUnread and enforces visibility/checkmark", () => {
  const babel = require("@babel/core");
  const chatTabPath = path.resolve(process.cwd(), "src/components/ChatTab.jsx");
  const transformed = babel.transformSync(fs.readFileSync(chatTabPath, "utf8"), {
    filename: chatTabPath,
    presets: [
      ["@babel/preset-env", { modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "classic" }],
    ],
  });

  const harness = createHookHarness();
  const IconStub = (name) => function Icon(p) { return { type: `Icon:${name}`, props: p }; };
  const DummyComp = () => null;
  const fakeRequire = (spec) => {
    if (spec === "react") return { __esModule: true, default: harness.ReactMock, ...harness.ReactMock };
    if (spec === "react-dom") return { createPortal: (node) => node };
    if (spec === "lucide-react") {
      return new Proxy({}, { get: (_t, prop) => IconStub(String(prop)) });
    }
    if (spec === "../lib/manualUnreadHold.mjs") {
      return { shouldShowTabUnread };
    }
    if (spec === "../shortcuts/store.js") {
      return {
        dispatcher: { register: () => () => {} },
        useShortcut: () => {},
        useShortcutScope: () => {},
        useChatTabCloseSurface: () => {},
        useKeymap: () => ({ getBinding: () => "" }),
      };
    }
    if (spec === "../shortcuts/core.mjs") {
      return {
        canonical: (x) => x,
        createSidebarShortcutController: () => ({ onKeyDown: () => {} }),
        formatBinding: () => "",
        isMac: () => false,
      };
    }
    if (spec === "../hooks/useAgentLoopDebug.js") return { useAgentLoopDebug: () => ({ enabledByConversation: {}, toggle: () => {} }) };
    if (spec === "../lib/escClaimRegistry.js") {
      return { isEscClaimActive: () => false, hasVisibleAriaModal: () => false, useEscClaim: () => {} };
    }
    if (spec === "../lib/browserOcclusionRegistry.js") return { useBrowserOcclusionClaim: () => {} };
    if (spec === "../lib/nativeViewportVisibility.js") return { anyCobrowserAnchorOverlaps: () => false };
    if (spec === "../lib/remoteMicStore.jsx") return { useRemoteMicRegistry: () => ({}) };
    if (spec === "../lib/localSettings.js") return { LS_KEYS: {}, lsGet: () => null };
    if (spec === "../lib/composerPerfDebug.js") return {};
    if (spec === "../utils/agentDisplay.js") return { formatAgentDisplayLabel: (x) => String(x || "") };
    if (spec === "../lib/trackpadTabSwipe.mjs") return { conversationSwipeRegion: () => null };
    if (spec === "./useTrackpadTabSwipe.js") return { useTrackpadTabSwipe: () => {} };
    if (spec === "./useCommandWheelTabPreview.js") return { useCommandWheelTabPreview: () => {} };
    if (spec === "../utils/globalVoiceAudio.js") return { globalVoiceAudio: { subscribe: () => () => {}, getState: () => ({}) } };
    if (spec === "../utils/conversationTabNavigation.js") {
      return { adjacentConversation: () => null, conversationTabBadges: () => new Map() };
    }
    if (spec === "../utils/conversationHoverTasks.js") return { loadConversationHoverTasks: async () => [] };
    if (spec === "../utils/navModifiers.js") return { isConversationNavModifier: () => false };
    if (spec === "../flops-chat-ui/conversationReferences.js") return { copyConversationRef: async () => {} };
    if (spec === "../flops-chat-ui/index.js") return { BranchConfirmModal: DummyComp };
    return { __esModule: true, default: DummyComp };
  };

  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = { body: {} };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  try {
    const mod = { exports: {} };
    const fn = new Function("require", "module", "exports", transformed.code);
    fn(fakeRequire, mod, mod.exports);
    const ChatTab = mod.exports.default;

    const markedIds = [];
    let currentMenu = null;
    const setTabContextMenu = (v) => {
      currentMenu = typeof v === "function" ? v(currentMenu) : v;
    };
    const tabContextMenuRef = { current: null };
    const makeProps = (overrides = {}) => ({
      hidden: false,
      session: { user_id: "u1" },
      coreApi: {},
      historyDropdownOpen: false,
      setHistoryDropdownOpen: () => {},
      historyDropdownRef: { current: null },
      tabContextMenu: currentMenu,
      setTabContextMenu,
      tabContextMenuRef,
      historyList: [],
      conversationList: [
        { id: "c1", title: "Alpha" },
        { id: "c2", title: "Beta" },
      ],
      cowriterLayoutById: {},
      conversationId: "c1",
      persistedOpenConversations: [],
      selectConversation: () => {},
      openOrSelectConversation: () => {},
      reorderConversationTab: () => {},
      toggleConversationTabCollapsed: () => {},
      closeConversationTab: () => {},
      startNewConversation: () => {},
      deleteConversationById: () => {},
      renameConversationById: () => {},
      updateConversationMeta: () => {},
      onConversationCreated: () => {},
      onPanelStreamingChange: () => {},
      onPanelError: () => {},
      panelStreamingById: {},
      panelUnreadById: {},
      manualUnreadHoldById: {},
      panelRunningTasksById: {},
      onMarkConversationUnread: (id) => {
        markedIds.push(id);
      },
      modelOptions: [],
      selectedModel: "m1",
      onSelectModel: () => {},
      availableAgents: [],
      workspaceActive: false,
      overlayActive: false,
      restoreError: "",
      bootRestoring: false,
      ...overrides,
    });

    // 1. Right-click active read & idle tab c1 -> menu renders 标为未读 -> click invokes callback and closes menu
    let tree = harness.render(ChatTab, makeProps());
    const tabC1 = collectElements(tree, (el) => el.props?.["data-tab-id"] === "c1")[0];
    assert.ok(tabC1, "tab c1 must render");
    assert.equal(typeof tabC1.props.onContextMenu, "function");

    const fakeAnchor = {
      isConnected: true,
      getBoundingClientRect: () => ({ left: 120, top: 0, right: 220, bottom: 28, width: 100, height: 28 }),
    };
    let prevented = false;
    tabC1.props.onContextMenu({
      preventDefault() { prevented = true; },
      stopPropagation() {},
      currentTarget: fakeAnchor,
      clientX: 120,
      clientY: 28,
    });
    assert.equal(prevented, true);
    assert.equal(currentMenu?.id, "c1");

    tree = harness.render(ChatTab, makeProps());
    const markUnreadBtn = collectElements(
      tree,
      (el) => el.type === "button" && el.props?.role === "menuitem" && textOf(el).includes("标为未读"),
    )[0];
    assert.ok(markUnreadBtn, "标为未读 menuitem must render on right-click of read idle tab");

    markUnreadBtn.props.onClick();
    assert.deepEqual(markedIds, ["c1"]);
    assert.equal(currentMenu, null);

    // After click, menu is closed
    tree = harness.render(ChatTab, makeProps());
    assert.equal(
      collectElements(tree, (el) => el.props?.role === "menuitem" && textOf(el).includes("标为未读")).length,
      0,
    );

    // 2. When c1 is unread & manually held on active tab: checkmark shows AND right-click hides 标为未读
    const heldUnreadOverrides = {
      panelUnreadById: { c1: true },
      manualUnreadHoldById: { c1: true },
    };
    tree = harness.render(ChatTab, makeProps(heldUnreadOverrides));
    const tabC1Held = collectElements(tree, (el) => el.props?.["data-tab-id"] === "c1")[0];
    assert.equal(
      collectElements(tabC1Held, (el) => String(el.props?.className || "").includes("conversation-tab-unread-check")).length,
      1,
      "active tab must show green unread checkmark when manually held",
    );
    tabC1Held.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, currentTarget: fakeAnchor, clientX: 120, clientY: 28 });
    tree = harness.render(ChatTab, makeProps(heldUnreadOverrides));
    assert.equal(
      collectElements(tree, (el) => el.type === "button" && el.props?.role === "menuitem" && textOf(el).includes("标为未读")).length,
      0,
      "标为未读 must be hidden when conversation is already unread",
    );

    // 3. When c1 is streaming: right-click hides 标为未读
    currentMenu = null;
    const streamingOverrides = { panelStreamingById: { c1: true } };
    tree = harness.render(ChatTab, makeProps(streamingOverrides));
    const tabC1Stream = collectElements(tree, (el) => el.props?.["data-tab-id"] === "c1")[0];
    tabC1Stream.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, currentTarget: fakeAnchor, clientX: 120, clientY: 28 });
    tree = harness.render(ChatTab, makeProps(streamingOverrides));
    assert.equal(
      collectElements(tree, (el) => el.type === "button" && el.props?.role === "menuitem" && textOf(el).includes("标为未读")).length,
      0,
      "标为未读 must be hidden when conversation is running",
    );
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }
});
