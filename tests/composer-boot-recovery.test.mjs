/**
 * Real-component integration tests for composer boot-failure recovery and disabled
 * selector accuracy using ACTUAL `ChatConversationPanel` + ACTUAL `DesktopChatComposerPill`
 * + ACTUAL `MiniSlateComposer` + ACTUAL `src/app.css`.
 *
 * Covers:
 *  1. Core transient disconnect (`runtimeUp: false -> true`) auto-recovers the active
 *     failed conversation with a read-only GET, restores/preserves disk draft, and
 *     triggers zero write operations.
 *  2. Deferred recovery edge when `runtimeUp` transitions `false -> true` while an
 *     earlier failing boot request is still in-flight (retries exactly once, no loop).
 *  3. Persistent failure: no infinite retry loop, clear failure banner & draft-preserved
 *     notice, single-flight manual retry button, and recovery once Core is healthy.
 *  4. Scope/session/switch races & safety guards:
 *     - Switching conversations cancels stale failures so they never pollute the new panel.
 *     - Inactive panels do not auto-retry in the background on `runtimeUp` recovery.
 *     - Session token refresh during Core outage preserves in-memory draft without
 *       overwriting disk draft, and restores editability upon recovery.
 *     - Locked conversations (`locked_reason`) and logged-out sessions never bypass guards.
 *  5. Real `src/app.css` disabled selector matches read-only Slate editors and NEVER
 *     false-matches normal editable composers containing Slate's `contenteditable="false"`
 *     placeholder or inline void pills.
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
  const prevNode = globalThis.Node;
  globalThis.window = bootDom.window;
  globalThis.document = bootDom.window.document;
  globalThis.Node = bootDom.window.Node;
  require("react-dom/client");
  require("slate-dom");
  globalThis.window = prevWin;
  globalThis.document = prevDoc;
  globalThis.Node = prevNode;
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
      ["@babel/preset-react", { runtime: "automatic" }],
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

let activeMessagesSpy = null;
let activeComposerRefHook = null;

function loadRealPanelWithRealComposer() {
  // Stub ONLY unrelated heavy sibling panes and audio/mic side-effect stores.
  // Keep REAL ChatConversationPanel, REAL DesktopChatComposerPill, REAL MiniSlateComposer,
  // and REAL composerBootRecovery!
  const RealDesktopChatComposerPill = loadModule(
    path.join(ROOT, "src", "components", "DesktopChatComposerPill.jsx"),
    {
      "src/components/ComposerAttachWithFlowdoc.jsx": {
        __esModule: true,
        default: ({ disabled }) =>
          React.createElement("button", {
            type: "button",
            className: "attach-button",
            disabled: Boolean(disabled),
          }),
      },
      "src/components/ComposerExecutorPill.jsx": { __esModule: true, default: () => null },
      "src/components/ModelPicker.jsx": { __esModule: true, default: () => null },
      "src/components/ThinkingStrengthPicker.jsx": { __esModule: true, default: () => null },
      "src/components/AgentPicker.jsx": { __esModule: true, default: () => null },
      "src/components/ContextRingHoverCard.jsx": { __esModule: true, default: () => null },
      "src/components/UsageHoverTooltip.jsx": { __esModule: true, default: ({ children }) => children || null },
      "src/lib/remoteMicStore.jsx": {
        __esModule: true,
        useRemoteMic: () => ({
          remoteMic: null,
          remoteMicError: "",
          cancelRemoteInvite: () => {},
          disconnectRemoteMic: () => {},
          inviteRemoteMic: async () => {},
          listPhoneMics: async () => [],
        }),
        useRemoteMicRegistry: () => new Proxy({}, { get: () => () => {} }),
        useRemoteMicControl: () => new Proxy({}, { get: () => () => {} }),
      },
      "src/lib/localDictationStore.jsx": {
        __esModule: true,
        useLocalDictation: () => ({
          dictationState: "idle",
          dictationActive: false,
          dictationLocked: false,
          dictationSpeaking: false,
          dictationError: "",
          onMicClick: async () => {},
          stopLocalDictation: () => {},
          unlockDictation: () => {},
          selectedMicId: "",
          setSelectedMicId: () => {},
        }),
        useLocalDictationRegistry: () => new Proxy({}, { get: () => () => {} }),
        useLocalDictationControl: () => new Proxy({}, { get: () => () => {} }),
      },
      "src/lib/composerPerfDebug.js": {
        __esModule: true,
        setStreamingActive: () => {},
        setContextSnapshot: () => {},
        noteComposerOnChange: () => {},
        setComposerImeComposing: () => {},
        markComposerInputLatency: () => {},
        noteComposerLayoutMeasure: () => {},
        wrapComposerOp: (_n, fn) => fn,
      },
    },
  ).default;

  const overrides = {
    "src/components/DesktopChatComposerPill.jsx": {
      __esModule: true,
      default: (props) => {
        if (activeComposerRefHook) activeComposerRefHook(props.composerRef);
        return React.createElement(RealDesktopChatComposerPill, props);
      },
    },
    "src/components/CobrowserPane.jsx": { __esModule: true, default: () => null },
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
    "src/components/CowriterDocPane.jsx": { __esModule: true, default: () => null },
    "src/components/CoplannerPane.jsx": { __esModule: true, default: () => null },
    "src/cocoder-ui-core/components/CocoderPane.jsx": { __esModule: true, default: () => null },
    "src/cocoder-ui-core/components/CocoderFileTree.jsx": { __esModule: true, default: () => null },
    "src/cocoder-ui-core/components/CocoderAddRootModal.jsx": { __esModule: true, default: () => null },
    "src/components/ChatConversationMessages.jsx": {
      __esModule: true,
      default: (props) => (activeMessagesSpy ? activeMessagesSpy(props) : null),
    },
    "src/components/WelcomeQuickBar.jsx": { __esModule: true, default: () => null },
    "src/components/ComposerAttachWithFlowdoc.jsx": {
      __esModule: true,
      default: ({ disabled }) =>
        React.createElement("button", {
          type: "button",
          className: "attach-button",
          disabled: Boolean(disabled),
        }),
    },
    "src/components/ComposerExecutorPill.jsx": { __esModule: true, default: () => null },
    "src/components/ModelPicker.jsx": { __esModule: true, default: () => null },
    "src/components/ThinkingStrengthPicker.jsx": { __esModule: true, default: () => null },
    "src/components/AgentPicker.jsx": { __esModule: true, default: () => null },
    "src/components/ContextRingHoverCard.jsx": { __esModule: true, default: () => null },
    "src/components/UsageHoverTooltip.jsx": { __esModule: true, default: ({ children }) => children || null },
    "src/lib/remoteMicStore.jsx": {
      __esModule: true,
      useRemoteMic: () => ({
        remoteMic: null,
        remoteMicError: "",
        cancelRemoteInvite: () => {},
        disconnectRemoteMic: () => {},
        inviteRemoteMic: async () => {},
        listPhoneMics: async () => [],
      }),
      useRemoteMicRegistry: () => new Proxy({}, { get: () => () => {} }),
      useRemoteMicControl: () => new Proxy({}, { get: () => () => {} }),
    },
    "src/lib/localDictationStore.jsx": {
      __esModule: true,
      useLocalDictation: () => ({
        dictationState: "idle",
        dictationActive: false,
        dictationLocked: false,
        dictationSpeaking: false,
        dictationError: "",
        onMicClick: async () => {},
        stopLocalDictation: () => {},
        unlockDictation: () => {},
        selectedMicId: "",
        setSelectedMicId: () => {},
      }),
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
    "src/lib/composerPerfDebug.js": {
      __esModule: true,
      setStreamingActive: () => {},
      setContextSnapshot: () => {},
      noteComposerOnChange: () => {},
      setComposerImeComposing: () => {},
      markComposerInputLatency: () => {},
      noteComposerLayoutMeasure: () => {},
      wrapComposerOp: (_n, fn) => fn,
    },
  };

  const ChatConversationPanel = loadModule(
    path.join(ROOT, "src", "components", "ChatConversationPanel.jsx"),
    overrides,
  ).default;
  return { ChatConversationPanel };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function withDom(fn) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/",
  });
  const win = dom.window;
  const doc = win.document;
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "SVGElement",
    "Element",
    "Node",
    "Document",
    "ShadowRoot",
    "Text",
    "CharacterData",
    "Selection",
    "Range",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "KeyboardEvent",
    "getComputedStyle",
    "MutationObserver",
    "ResizeObserver",
    "IntersectionObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "addEventListener",
    "removeEventListener",
    "localStorage",
    "fetch",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prev = {};
  for (const k of keys) prev[k] = globalThis[k];

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.SVGElement = win.SVGElement;
  globalThis.Element = win.Element;
  globalThis.Node = win.Node;
  globalThis.Document = win.Document;
  globalThis.ShadowRoot = win.ShadowRoot;
  globalThis.Text = win.Text;
  globalThis.CharacterData = win.CharacterData;
  globalThis.Selection = win.Selection;
  globalThis.Range = win.Range;
  globalThis.Event = win.Event;
  globalThis.CustomEvent = win.CustomEvent;
  globalThis.MouseEvent = win.MouseEvent;
  globalThis.KeyboardEvent = win.KeyboardEvent;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  globalThis.MutationObserver = win.MutationObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  win.ResizeObserver = globalThis.ResizeObserver;
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.addEventListener = win.addEventListener.bind(win);
  globalThis.removeEventListener = win.removeEventListener.bind(win);
  const rafTimers = new Set();
  globalThis.requestAnimationFrame = (cb) => {
    const id = setTimeout(() => {
      rafTimers.delete(id);
      if (globalThis.window === win) cb(Date.now());
    }, 0);
    rafTimers.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafTimers.delete(id);
    clearTimeout(id);
  };
  globalThis.localStorage = win.localStorage;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  // Minimal Electron bridge stub (read-only)
  win.flopsDesktop = {
    getSettings: async () => ({}),
    onLocalSettingsChanged: () => () => {},
  };

  try {
    return await fn({ dom, win, doc, container: doc.getElementById("root") });
  } finally {
    for (const id of rafTimers) clearTimeout(id);
    rafTimers.clear();
    for (const k of keys) {
      if (prev[k] === undefined) delete globalThis[k];
      else globalThis[k] = prev[k];
    }
    dom.window.close();
  }
}

function extractDisabledPillInnerSelector() {
  const appCss = fs.readFileSync(path.join(ROOT, "src", "app.css"), "utf8");
  assert.ok(
    !appCss.includes('.composer-pill:has(.composer-field--slate[contenteditable="false"])'),
    "Broken missing-space selector must be removed from src/app.css",
  );
  const match = appCss.match(/\.composer-pill:has\(([^)]+)\)\s*\{\s*opacity:\s*0\.65;\s*cursor:\s*not-allowed;\s*\}/);
  assert.ok(match, "Expected .composer-pill:has(...) disabled rule in src/app.css");
  return match[1].trim();
}

function makeDraftDoc(text) {
  return {
    version: 2,
    document: [{ type: "paragraph", children: [{ text }] }],
    refs: [],
    attachments: [],
  };
}

function baseSession(token = "tok-1") {
  return {
    server_base_url: "https://flops.xenotech.studio",
    user_id: "steven",
    access_token: token,
    device_id: "dev-mac",
  };
}

function createPanelProps(overrides = {}) {
  return {
    panelId: "conv-a",
    isActive: true,
    surfaceVisible: true,
    session: baseSession(),
    runtimeUp: true,
    localDeviceId: "dev-mac",
    selectedModel: "test-model",
    selectedModelLabel: "Test Model",
    effectiveModelOptions: [],
    modelThinkingStrengths: {},
    modelSpeedModes: {},
    modelCapabilities: {},
    modelContextConfig: {},
    onError: () => {},
    onConversationMetaUpdate: () => {},
    onStreamingChange: () => null,
    ...overrides,
  };
}

test("1. Core transient disconnect (runtimeUp false -> true) auto-recovers active panel, restores disk draft, and triggers zero writes", async () => {
  const disabledInnerSelector = extractDisabledPillInnerSelector();
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let coreOnline = false;
    const getConvCalls = [];
    const writeCalls = [];
    const errors = [];

    const coreApi = {
      getConversationMeta: async (id) => {
        if (!coreOnline) throw new Error("connect ECONNREFUSED 127.0.0.1:18300");
        return { conversation: { id, title: "Dev Conv", messages: [] } };
      },
      getConversation: async (id, opts) => {
        getConvCalls.push({ id, opts });
        if (!coreOnline) throw new Error("connect ECONNREFUSED 127.0.0.1:18300");
        return { conversation: { id, title: "Dev Conv", messages: [] } };
      },
      getComposerDraftMeta: async (id) => ({
        ok: true,
        updatedAt: Date.now() - 5000,
        draft: id === "conv-a" ? makeDraftDoc("unsent important draft") : null,
      }),
      getComposerDraft: async (id) => (id === "conv-a" ? makeDraftDoc("unsent important draft") : null),
      setComposerDraft: async (...args) => {
        writeCalls.push({ op: "setComposerDraft", args });
        return { ok: true };
      },
      saveComposerDraft: async (...args) => {
        writeCalls.push({ op: "saveComposerDraft", args });
        return { ok: true };
      },
      sendMessage: async (...args) => {
        writeCalls.push({ op: "sendMessage", args });
        return { ok: true };
      },
    };

    const openExecutorCalls = [];
    const props = createPanelProps({
      panelId: "conv-a",
      runtimeUp: false,
      coreApi,
      onError: (msg) => errors.push(msg),
      onOpenExecutorSettings: () => openExecutorCalls.push("open-executor"),
    });

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush();

    // Failed boot: composer must be read-only, CSS disabled selector must match, banner must explain & offer retry
    const pill = container.querySelector(".composer-pill");
    const editor = container.querySelector('[data-slate-editor="true"]');
    const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
    const retryBtn = container.querySelector('[data-testid="composer-boot-retry-btn"]');
    const coreStatusBtn = container.querySelector('[data-testid="composer-boot-core-status-btn"]');

    assert.ok(pill && editor, "Real DesktopChatComposerPill & MiniSlateComposer should be mounted");
    assert.equal(editor.getAttribute("contenteditable"), "false", "Composer must stay read-only while boot failed");
    assert.ok(pill.querySelector(disabledInnerSelector), "Fixed app.css selector must match read-only Slate editor");
    assert.ok(banner, "Boot failure banner must be visible");
    assert.equal(banner.getAttribute("data-boot-error-kind"), "local-core-unreachable");
    assert.match(banner.textContent, /内核暂未就绪|草稿已保留/, "Banner should explain Core disconnect and draft safety");
    assert.ok(retryBtn && !retryBtn.disabled, "Manual retry button should be enabled once boot settles");
    assert.ok(coreStatusBtn, "Local Core unreachable boot banner should offer Executor status navigation");
    await act(async () => {
      coreStatusBtn.click();
    });
    assert.deepEqual(openExecutorCalls, ["open-executor"]);
    assert.equal(getConvCalls.length, 1);
    assert.equal(getConvCalls[0].opts?.markRead, false, "Boot GET must stay read-only (markRead: false)");
    assert.equal(writeCalls.length, 0, "Failed boot must not perform any write operations");
    assert.equal(errors.length, 0, "Boot failure handled by composer banner must not duplicate into top GlobalErrorBanner");

    // Core recovers: runtimeUp flips false -> true while staying on conv-a
    coreOnline = true;
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, runtimeUp: true }));
    });
    await flush(10);

    assert.equal(getConvCalls.length, 2, "runtimeUp false -> true must trigger one automatic read-only boot retry");
    assert.equal(getConvCalls[1].opts?.markRead, false, "Auto-recovery GET must stay read-only (markRead: false)");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null, "Banner must clear on recovery");
    const recoveredEditor = container.querySelector('[data-slate-editor="true"]');
    assert.equal(recoveredEditor.getAttribute("contenteditable"), "true", "Composer must become editable after recovery");
    assert.equal(
      pill.querySelector(disabledInnerSelector),
      null,
      "Fixed app.css disabled selector must NOT match once composer is editable",
    );
    assert.match(recoveredEditor.textContent || "", /unsent important draft/, "Disk draft must be restored intact");
    assert.equal(writeCalls.length, 0, "Recovery must not trigger any write operations");

    await act(async () => {
      root.unmount();
    });
  });
});

test("2. Deferred runtimeUp false -> true recovery while stale failing boot is still in-flight retries exactly once", async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    const firstBoot = createDeferred();
    let getConvCount = 0;

    const coreApi = {
      getConversationMeta: async () => {
        if (getConvCount <= 1) throw new Error("socket hang up");
        return { conversation: { id: "conv-a", messages: [] } };
      },
      getConversation: async (id) => {
        getConvCount += 1;
        if (getConvCount === 1) return firstBoot.promise;
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-a", runtimeUp: false, coreApi });

    // Start boot while runtimeUp is false (in-flight)
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(2);
    assert.equal(getConvCount, 1);

    // Core recovers BEFORE the stale in-flight boot rejects
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, runtimeUp: true }));
    });
    await flush(2);
    assert.equal(getConvCount, 1, "Must not launch concurrent boot while first boot is in-flight");

    // Stale first boot rejects -> deferred recovery must fire exactly once and heal
    await act(async () => {
      firstBoot.reject(new Error("stale socket closed"));
    });
    await flush(10);

    assert.equal(getConvCount, 2, "Deferred recovery should fire exactly once after stale boot settles");
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);

    await act(async () => {
      root.unmount();
    });
  });
});

test("3. Persistent transient failure stops after bounded retries (no infinite loop), supports single-flight manual retry, and heals when service recovers", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let getConvCount = 0;
    let mode = "fail"; // "fail" | "deferred-fail" | "ok"
    let pendingDeferred = null;

    const coreApi = {
      getConversationMeta: async () => {
        if (mode !== "ok") throw new Error("503 upstream timeout");
        return { conversation: { id: "conv-a", messages: [] } };
      },
      getConversation: async (id) => {
        getConvCount += 1;
        if (mode === "fail") throw new Error("503 upstream timeout");
        if (mode === "deferred-fail") {
          pendingDeferred = createDeferred();
          return pendingDeferred.promise;
        }
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-a", runtimeUp: true, coreApi });

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    // During initial transient backoff retries (~250ms + 650ms), no error banner should flash prematurely
    await flush(3);
    assert.equal(
      container.querySelector('[data-testid="composer-boot-error-banner"]'),
      null,
      "Banner must not pop up while bounded transient retries are still in progress",
    );

    // Wait past bounded retry schedule (250 + 650 = 900ms) -> settles at 3 total attempts (1 initial + 2 retries), no infinite loop
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1100));
    });
    await flush(6);

    assert.equal(getConvCount, 3, "Persistent transient failure must stop after bounded retries (3 total attempts)");
    const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
    assert.ok(banner, "Error banner must be shown after bounded retries exhaust");
    assert.equal(banner.getAttribute("data-boot-error-kind"), "transient-upstream");
    assert.match(banner.textContent, /网络波动/, "Upstream failure must be distinguished from local Core failure");
    assert.match(banner.textContent, /503 upstream timeout/, "Banner must show concise failure reason");
    assert.match(banner.textContent, /草稿已保留/, "Banner must assure draft is preserved");
    assert.equal(
      container.querySelector('[data-testid="composer-boot-core-status-btn"]'),
      null,
      "Upstream network error must NOT offer local Core status navigation",
    );
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "false");

    // Manual retry with double-click while in-flight -> single-flight (1 attempt), button disabled with loading label
    mode = "deferred-fail";
    const retryBtn = container.querySelector('[data-testid="composer-boot-retry-btn"]');
    await act(async () => {
      retryBtn.click();
      retryBtn.click();
    });
    await flush(2);
    assert.equal(getConvCount, 4, "Double-clicking retry must only dispatch one single-flight GET");
    const retryBtnDuringFlight = container.querySelector('[data-testid="composer-boot-retry-btn"]');
    assert.ok(retryBtnDuringFlight, "Banner stays visible without flicker while retrying");
    assert.equal(retryBtnDuringFlight.disabled, true, "Retry button must be disabled while in-flight");
    assert.match(retryBtnDuringFlight.textContent, /正在重试/);

    // Reject manual retry -> returns to idle failed state immediately, still no auto-loop
    await act(async () => {
      pendingDeferred.reject(new Error("still 503"));
    });
    await flush(8);
    assert.equal(getConvCount, 4, "Failed manual retry must not trigger auto-loop");
    assert.equal(container.querySelector('[data-testid="composer-boot-retry-btn"]')?.disabled, false);
    assert.match(container.querySelector('[data-testid="composer-boot-error-banner"]')?.textContent || "", /still 503/);

    // Service recovers -> user clicks manual retry -> succeeds
    mode = "ok";
    await act(async () => {
      container.querySelector('[data-testid="composer-boot-retry-btn"]').click();
    });
    await flush(10);

    assert.equal(getConvCount, 5);
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");

    await act(async () => {
      root.unmount();
    });
  });
});

test("4. Switch/scope races, background tab isolation, in-memory draft retention across token refresh, and lock/logout guards", async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  // 4a + 4b: Stale failure from conv-a cannot pollute conv-b; inactive panel does not storm Core on runtimeUp recovery
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    const convADeferred = createDeferred();
    const callsById = { "conv-a": 0, "conv-b": 0 };

    const coreApi = {
      getConversationMeta: async (id) => {
        if (id === "conv-a") throw new Error("conv-a down");
        return { conversation: { id, messages: [] } };
      },
      getConversation: async (id) => {
        callsById[id] = (callsById[id] || 0) + 1;
        if (id === "conv-a" && callsById[id] === 1) return convADeferred.promise;
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-a", isActive: true, runtimeUp: false, coreApi });

    // Start conv-a boot (in-flight), then switch panelId to conv-b before conv-a settles
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(2);

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, panelId: "conv-b", runtimeUp: true }));
    });
    await flush(8);

    // Late rejection from conv-a must be ignored and never break conv-b
    await act(async () => {
      convADeferred.reject(new Error("late conv-a error"));
    });
    await flush(6);

    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);

    await act(async () => {
      root.unmount();
    });
  });

  // 4b: Inactive panel in failed state does NOT auto-retry in background when runtimeUp recovers
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let convACalls = 0;
    const coreApi = {
      getConversationMeta: async () => {
        throw new Error("core offline");
      },
      getConversation: async () => {
        convACalls += 1;
        throw new Error("core offline");
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-a", isActive: true, runtimeUp: false, coreApi });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(8);
    assert.equal(convACalls, 1);

    // Background the panel, then recover Core
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, isActive: false, runtimeUp: false }));
    });
    await flush(3);
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, isActive: false, runtimeUp: true }));
    });
    await flush(8);
    assert.equal(convACalls, 1, "Inactive panel must NOT auto-retry in the background on runtimeUp recovery");

    await act(async () => {
      root.unmount();
    });
  });

  // 4c: Token refresh during Core outage preserves in-memory draft without overwriting disk draft, then recovers
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let coreOnline = true;
    const draftWrites = [];
    const coreApi = {
      getConversationMeta: async (id) => {
        if (!coreOnline) throw new Error("core offline during refresh");
        return { conversation: { id, messages: [] } };
      },
      getConversation: async (id) => {
        if (!coreOnline) throw new Error("core offline during refresh");
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({
        ok: true,
        updatedAt: Date.now() - 1000,
        draft: makeDraftDoc("keep-my-draft-across-refresh"),
      }),
      getComposerDraft: async () => makeDraftDoc("keep-my-draft-across-refresh"),
      setComposerDraft: async (...args) => {
        draftWrites.push(args);
        return { ok: true };
      },
      saveComposerDraft: async (...args) => {
        draftWrites.push(args);
        return { ok: true };
      },
    };

    const props1 = createPanelProps({
      panelId: "conv-a",
      session: baseSession("tok-1"),
      runtimeUp: true,
      coreApi,
    });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props1));
    });
    await flush(10);

    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
    assert.match(container.querySelector('[data-slate-editor="true"]')?.textContent || "", /keep-my-draft-across-refresh/);

    // Token refreshes while Core is down
    coreOnline = false;
    const props2 = createPanelProps({
      panelId: "conv-a",
      session: baseSession("tok-2"),
      runtimeUp: false,
      coreApi,
    });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props2));
    });
    await flush(10);

    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "false");
    assert.ok(container.querySelector('[data-testid="composer-boot-error-banner"]'));
    assert.equal(draftWrites.length, 0, "Boot failure during token refresh must NOT overwrite disk draft");

    // Core recovers -> auto-retries, unlocks composer, and keeps in-memory draft intact
    coreOnline = true;
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props2, runtimeUp: true }));
    });
    await flush(10);

    const edAfter = container.querySelector('[data-slate-editor="true"]');
    assert.equal(edAfter?.getAttribute("contenteditable"), "true");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
    assert.match(edAfter?.textContent || "", /keep-my-draft-across-refresh/, "In-memory draft must survive Core outage + recovery");
    assert.equal(draftWrites.length, 0, "Recovery must not perform unprompted draft writes");

    await act(async () => {
      root.unmount();
    });
  });

  // 4d: Locked conversation (locked_reason) and logged-out session NEVER bypass security guards
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let phase = "offline";
    let calls = 0;
    const coreApi = {
      getConversationMeta: async (id) => {
        if (phase === "offline") throw new Error("core offline");
        return { conversation: { id, locked_reason: "missing_key" } };
      },
      getConversation: async (id) => {
        calls += 1;
        if (phase === "offline") throw new Error("core offline");
        return { conversation: { id, locked_reason: "missing_key", messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: makeDraftDoc("secret draft") }),
      getComposerDraft: async () => makeDraftDoc("secret draft"),
    };

    const props = createPanelProps({ panelId: "conv-locked", runtimeUp: false, coreApi });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(8);
    assert.equal(calls, 1);

    // Core recovers, returning a locked conversation -> composer MUST remain read-only, secret draft NOT loaded, no boot-error banner
    phase = "locked";
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, runtimeUp: true }));
    });
    await flush(10);

    assert.equal(calls, 2);
    const edLocked = container.querySelector('[data-slate-editor="true"]');
    assert.equal(edLocked?.getAttribute("contenteditable"), "false", "Locked conversation must stay read-only");
    assert.doesNotMatch(edLocked?.textContent || "", /secret draft/, "Locked conversation must never expose draft");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null, "Locked state is not a boot error");

    // Logged-out session after failure must hide banner and never retry on runtimeUp recovery
    phase = "offline";
    const callsBeforeLogout = calls;
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, panelId: "conv-logout", session: baseSession(), runtimeUp: false }));
    });
    await flush(8);
    assert.equal(calls, callsBeforeLogout + 1);
    assert.ok(container.querySelector('[data-testid="composer-boot-error-banner"]'));

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, panelId: "conv-logout", session: null, runtimeUp: true }));
    });
    await flush(8);
    assert.equal(calls, callsBeforeLogout + 1, "Logged-out panel must NEVER retry boot on runtimeUp recovery");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);

    await act(async () => {
      root.unmount();
    });
  });
});

test("5. Real app.css disabled selector does NOT false-match normal editable Slate composer with placeholder or void pills", async () => {
  const disabledInnerSelector = extractDisabledPillInnerSelector();
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    const coreApi = {
      getConversationMeta: async (id) => ({ conversation: { id, messages: [] } }),
      getConversation: async (id) => ({ conversation: { id, messages: [] } }),
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-normal", runtimeUp: true, coreApi });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(10);

    const pill = container.querySelector(".composer-pill");
    const field = container.querySelector(".composer-field--slate");
    const editor = container.querySelector('[data-slate-editor="true"]');
    assert.ok(pill && field && editor);

    // Normal empty editable state: Slate renders placeholder with contenteditable="false" inside .composer-field--slate
    assert.equal(editor.getAttribute("contenteditable"), "true");
    const placeholderWithCEFalse = field.querySelector('[contenteditable="false"]');
    assert.ok(placeholderWithCEFalse, "Sanity check: Slate renders an inner contenteditable='false' placeholder when empty");
    assert.equal(
      pill.querySelector(disabledInnerSelector),
      null,
      "Fixed app.css selector must NOT false-match Slate's contenteditable='false' placeholder!",
    );

    // Also simulate a non-editor void pill (contenteditable="false") inside .composer-field--slate while editable
    const fakeVoidPill = container.ownerDocument.createElement("span");
    fakeVoidPill.setAttribute("contenteditable", "false");
    fakeVoidPill.className = "composer-skill-token--inline";
    editor.appendChild(fakeVoidPill);
    assert.equal(
      pill.querySelector(disabledInnerSelector),
      null,
      "Fixed app.css selector must NOT false-match inline void pills with contenteditable='false'",
    );

    // Contrast: when editor itself is read-only (contenteditable="false"), selector MUST match
    editor.setAttribute("contenteditable", "false");
    assert.equal(
      pill.querySelector(disabledInnerSelector),
      editor,
      "Fixed app.css selector MUST match [data-slate-editor='true'][contenteditable='false']",
    );

    await act(async () => {
      root.unmount();
    });
  });
});

test("6. Transient upstream blip auto-recovers silently with zero banners, and normal happy path adds zero retry latency", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  // 6a. Normal happy path: 1 attempt, zero retry backoff timers scheduled
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    const backoffDelaysScheduled = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, delay, ...args) => {
      if (delay === 250 || delay === 650) backoffDelaysScheduled.push(delay);
      return origSetTimeout(fn, delay, ...args);
    };
    const coreApi = {
      getConversationMeta: async (id) => ({ conversation: { id, messages: [] } }),
      getConversation: async (id) => {
        calls += 1;
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    try {
      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-fast", runtimeUp: true, coreApi })));
      });
      await flush(4);

      assert.equal(calls, 1, "Happy path must make exactly 1 GET");
      assert.deepEqual(backoffDelaysScheduled, [], "Normal first paint must schedule ZERO retry backoff timers");
      assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
      assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    await act(async () => {
      root.unmount();
    });
  });

  // 6b. Transient upstream blip on attempt 1 -> auto-recovers on attempt 2 with ZERO banners and ZERO writes
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    const writes = [];
    const globalErrors = [];

    const coreApi = {
      getConversationMeta: async (id) => {
        if (calls < 2) throw new Error("Cannot connect to remote server: <urlopen error timed out>");
        return { conversation: { id, messages: [] } };
      },
      getConversation: async (id, opts) => {
        calls += 1;
        assert.equal(opts?.markRead, false);
        if (calls === 1) {
          throw new Error("Error invoking remote method 'core:chat:getConversation': Error: Cannot connect to remote server: <urlopen error timed out>");
        }
        return { conversation: { id, title: "Recovered", messages: [] } };
      },
      getComposerDraftMeta: async () => ({
        ok: true,
        updatedAt: Date.now() - 1000,
        draft: makeDraftDoc("transient-blip-draft"),
      }),
      getComposerDraft: async () => makeDraftDoc("transient-blip-draft"),
      saveComposerDraft: async (...a) => writes.push(a),
      sendMessage: async (...a) => writes.push(a),
    };

    await act(async () => {
      root.render(
        React.createElement(
          ChatConversationPanel,
          createPanelProps({
            panelId: "conv-blip",
            runtimeUp: true,
            coreApi,
            onError: (e) => globalErrors.push(e),
          }),
        ),
      );
    });
    // Mid-backoff check: neither top error nor composer banner should flash
    await flush(3);
    assert.equal(calls, 1);
    assert.equal(globalErrors.length, 0, "Must not pop top GlobalErrorBanner during transient retry");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null, "Must not pop composer banner during transient retry");

    // Past 250ms first backoff -> attempt 2 succeeds
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420));
    });
    await flush(6);

    assert.equal(calls, 2, "Transient upstream failure must auto-retry and recover on attempt 2");
    assert.equal(globalErrors.length, 0);
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
    const ed = container.querySelector('[data-slate-editor="true"]');
    assert.equal(ed?.getAttribute("contenteditable"), "true");
    assert.match(ed?.textContent || "", /transient-blip-draft/);
    assert.equal(writes.length, 0, "Auto-retry must never invoke write operations");

    await act(async () => {
      root.unmount();
    });
  });
});

test("7. Permanent errors (401/403/404) fail immediately with ZERO blind retries and accurate classification", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  for (const [label, errMsg, expectedPattern] of [
    ["401", "Error invoking remote method 'core:chat:getConversation': Error: Runtime request failed: 401", /登录状态已失效|无权访问/],
    ["403", "Error invoking remote method 'core:chat:getConversation': Error: HTTP 403 Forbidden", /登录状态已失效|无权访问/],
    ["404", "Error invoking remote method 'core:chat:getConversation': Error: Runtime request failed: 404", /对话加载失败/],
  ]) {
    await withDom(async ({ container }) => {
      const root = createRoot(container);
      let calls = 0;
      const coreApi = {
        getConversationMeta: async () => {
          throw new Error(errMsg);
        },
        getConversation: async () => {
          calls += 1;
          throw new Error(errMsg);
        },
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
        getComposerDraft: async () => null,
      };

      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: `conv-${label}`, runtimeUp: true, coreApi })));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });
      await flush(4);

      assert.equal(calls, 1, `Permanent ${label} error must NOT be blindly retried`);
      const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
      assert.ok(banner, `Banner must render immediately for permanent ${label}`);
      assert.equal(banner.getAttribute("data-boot-error-kind"), "permanent");
      assert.match(banner.textContent, expectedPattern);
      assert.equal(container.querySelector('[data-testid="composer-boot-core-status-btn"]'), null);

      await act(async () => {
        root.unmount();
      });
    });
  }
});

test("8. Core runtimeUp null -> true (unknown -> online) recovers automatically, and local ECONNREFUSED is distinguished even while runtimeUp=true", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  // 8a. runtimeUp: null -> true recovery
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    let healthy = false;
    const coreApi = {
      getConversationMeta: async (id) => {
        if (!healthy) throw new Error("Remote server timed out");
        return { conversation: { id, messages: [] } };
      },
      getConversation: async (id) => {
        calls += 1;
        if (!healthy) throw new Error("Remote server timed out");
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: makeDraftDoc("unknown-core-draft") }),
      getComposerDraft: async () => makeDraftDoc("unknown-core-draft"),
    };

    const props = createPanelProps({
      panelId: "conv-null",
      runtimeUp: null,
      coreApi,
      onOpenExecutorSettings: () => {},
    });

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    // Wait for bounded retry while runtimeUp stays null (at most 1 retry = 2 attempts while unknown)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    await flush(6);

    assert.equal(calls, 2, "runtimeUp=null initial boot must cap at 1 retry (2 attempts) so null->true recovery cannot stack 3+3");
    const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
    assert.ok(banner, "Banner must appear after bounded retries while runtimeUp=null");
    assert.equal(banner.getAttribute("data-runtime-up"), "unknown");
    assert.equal(banner.getAttribute("data-boot-error-kind"), "local-core-unknown");
    assert.match(banner.textContent, /本地内核状态暂未确认.*恢复后将自动重试/);
    assert.ok(container.querySelector('[data-testid="composer-boot-core-status-btn"]'));

    // Now Core status recovers: null -> true -> MUST auto-retry once and heal!
    healthy = true;
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, runtimeUp: true }));
    });
    await flush(10);

    assert.equal(calls, 3, "runtimeUp null -> true must automatically trigger one read-only recovery retry");
    assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
    const ed = container.querySelector('[data-slate-editor="true"]');
    assert.equal(ed?.getAttribute("contenteditable"), "true");
    assert.match(ed?.textContent || "", /unknown-core-draft/);

    await act(async () => {
      root.unmount();
    });
  });

  // 8b. ECONNREFUSED 127.0.0.1:18300 while runtimeUp still reports true -> zero upstream spin, classified local-core-unreachable
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    const coreApi = {
      runtimeBaseUrl: "http://127.0.0.1:18300",
      getConversationMeta: async () => {
        throw new Error("Error invoking remote method 'core:chat:getConversationMeta': Error: connect ECONNREFUSED 127.0.0.1:18300");
      },
      getConversation: async () => {
        calls += 1;
        throw new Error("Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:18300");
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    await act(async () => {
      root.render(
        React.createElement(
          ChatConversationPanel,
          createPanelProps({
            panelId: "conv-core-refused",
            runtimeUp: true,
            coreApi,
            onOpenExecutorSettings: () => {},
          }),
        ),
      );
    });
    await flush(8);

    assert.equal(calls, 1, "Local Core ECONNREFUSED must NOT spin upstream transient retries");
    const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
    assert.ok(banner);
    assert.equal(banner.getAttribute("data-boot-error-kind"), "local-core-unreachable");
    assert.match(banner.textContent, /无法连接本机 Flops Core 内核（127\.0\.0\.1:18300）/);
    assert.ok(container.querySelector('[data-testid="composer-boot-core-status-btn"]'));

    await act(async () => {
      root.unmount();
    });
  });
});

test("9. Rapid tab switching never reuses stale boot promise with fresh tickets (no live-run corruption) and cancels backoff timers cleanly", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  // 9a. Rapid B -> C -> B while T0 boot is in-flight MUST issue a fresh GET with matching ticket,
  // and late T0 stale snapshot (active_chat_v2_run_id: null) MUST NEVER be paired with T2's fresh ticket!
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    const deferreds = [];
    const streamingSnapshots = [];
    let ticketSeq = 0;

    const coreApi = {
      getConversationMeta: async () => new Promise(() => {}),
      getConversation: async () => {
        const d = createDeferred();
        deferreds.push(d);
        return d.promise;
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const onStreamingChange = (cid, _active, ev) => {
      if (ev?.type === "read") {
        ticketSeq += 1;
        return { ticketId: ticketSeq, cid };
      }
      if (ev?.type === "snapshot") {
        streamingSnapshots.push({
          ticketId: ev.ticket?.ticketId,
          activeRunId: ev.conversation?.active_chat_v2_run_id ?? null,
        });
      }
      return null;
    };

    const props = createPanelProps({
      panelId: "conv-rapid",
      isActive: true,
      runtimeUp: true,
      coreApi,
      onStreamingChange,
    });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(2);
    assert.equal(deferreds.length, 1);

    // Switch away (B -> C) while T0 request is in-flight, then switch back (C -> B) after a live run started
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, isActive: false }));
    });
    await flush(1);
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, isActive: true }));
    });
    await flush(2);
    assert.equal(deferreds.length, 2, "Switching back must issue a fresh GET matched to its fresh ticket instead of reusing T0's stale promise");

    // Stale T0 response (before run started: active_chat_v2_run_id=null) arrives FIRST -> MUST be discarded!
    await act(async () => {
      deferreds[0].resolve({
        conversation: { id: "conv-rapid", active_chat_v2_run_id: null, messages: [] },
      });
    });
    await flush(4);
    assert.equal(
      streamingSnapshots.length,
      0,
      "Stale T0 snapshot MUST NEVER be applied with T2's ticket or overwrite a live run!",
    );

    // Fresh T2 response arrives with the live run -> applied with ticket #2
    await act(async () => {
      deferreds[1].resolve({
        conversation: { id: "conv-rapid", active_chat_v2_run_id: "run-live-2", messages: [] },
      });
    });
    await flush(8);
    assert.deepEqual(streamingSnapshots, [{ ticketId: 2, activeRunId: "run-live-2" }]);

    await act(async () => {
      root.unmount();
    });
  });

  // 9b. Switching away during backoff sleep cancels retry timer so no background request fires
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    const coreApi = {
      getConversationMeta: async () => {
        throw new Error("Cannot connect to remote server: timeout");
      },
      getConversation: async () => {
        calls += 1;
        throw new Error("Cannot connect to remote server: timeout");
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-cancel-backoff", isActive: true, runtimeUp: true, coreApi });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(2);
    assert.equal(calls, 1);

    // Switch away during the 250ms backoff sleep
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, isActive: false }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    await flush(4);
    assert.equal(calls, 1, "Backoff retry timer must be cancelled immediately on switch-away");

    await act(async () => {
      root.unmount();
    });
  });
});

test("10. Real GlobalErrorBanner + ChatConversationPanel + bridge/runtimeClient over isolated loopback server: single prompt, no duplicate, recovery never clobbers unrelated global errors", { timeout: 10000 }, async () => {
  const httpMod = require("node:http");
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();
  const GlobalErrorBanner = loadModule(path.join(ROOT, "src", "components", "GlobalErrorBanner.jsx")).default;
  const {
    RETRYABLE_GLOBAL_ERROR_SOURCES,
    clearGlobalErrorBySource,
    createGlobalErrorEntry,
    dismissGlobalError,
    resolveGlobalErrorPresentation,
  } = loadModule(path.join(ROOT, "src", "lib", "globalErrorBannerState.js"));

  let upstreamMode = "fail502"; // "fail502" | "ok"
  let serverHits = 0;
  const mockCore = httpMod.createServer((req, res) => {
    if (req.url && req.url.startsWith("/core/chat/conversations/conv-e2e")) {
      serverHits += 1;
      if (upstreamMode === "fail502") {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Cannot connect to remote server: <urlopen error timed out>" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ conversation: { id: "conv-e2e", title: "Live Chain", messages: [] } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  await new Promise((resolve) => mockCore.listen(0, "127.0.0.1", resolve));
  const { port } = mockCore.address();
  const isolatedRuntimeUrl = `http://127.0.0.1:${port}`;

  // Load real bridge/runtimeClient pointed at isolated ephemeral server (never touches live 18300!)
  const prevUrl = process.env.FLOPS_RUNTIME_URL;
  process.env.FLOPS_RUNTIME_URL = isolatedRuntimeUrl;
  const rcPath = require.resolve(path.join(ROOT, "bridge", "runtimeClient.js"));
  delete require.cache[rcPath];
  const runtimeClient = require(rcPath);
  if (prevUrl === undefined) delete process.env.FLOPS_RUNTIME_URL;
  else process.env.FLOPS_RUNTIME_URL = prevUrl;

  try {
    await withDom(async ({ container }) => {
      const root = createRoot(container);
      let harness = null;

      const coreApi = {
        runtimeBaseUrl: isolatedRuntimeUrl,
        getConversation: async (id, opts) => {
          const qs = opts?.markRead === false ? "?messages_limit=60&mark_read=false" : "?messages_limit=60";
          try {
            return await runtimeClient.requestRuntime(`/core/chat/conversations/${encodeURIComponent(id)}${qs}`, {
              timeoutMs: 2000,
            });
          } catch (e) {
            // Simulate exact Electron IPC error wrapping
            throw new Error(`Error invoking remote method 'core:chat:getConversation': Error: ${e.message}`);
          }
        },
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: makeDraftDoc("e2e-preserved-draft") }),
        getComposerDraft: async () => makeDraftDoc("e2e-preserved-draft"),
      };

      function RealBannerAndPanelHost() {
        const [globalError, setGlobalError] = React.useState(null);
        const seqRef = React.useRef(0);

        const handlePanelError = React.useCallback((input) => {
          if (!input) {
            setGlobalError((prev) => clearGlobalErrorBySource(prev, "panel"));
            return;
          }
          if (typeof input === "object" && !Array.isArray(input)) {
            const source = input.source === "panel-boot" ? "panel-boot" : "panel";
            const scope = typeof input.scope === "string" && input.scope.trim() ? input.scope.trim() : null;
            if (input.clear === true) {
              setGlobalError((prev) => clearGlobalErrorBySource(prev, source, scope));
              return;
            }
            setGlobalError(createGlobalErrorEntry({ message: input.message, source, ...(scope ? { scope } : null) }, ++seqRef.current));
            return;
          }
          setGlobalError(createGlobalErrorEntry({ message: input, source: "panel" }, ++seqRef.current));
        }, []);

        harness = {
          setUnrelatedGlobalError: () =>
            setGlobalError(
              createGlobalErrorEntry(
                {
                  message: "模型配置加载超时",
                  source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
                  retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
                },
                ++seqRef.current,
              ),
            ),
        };

        const presentation = globalError
          ? resolveGlobalErrorPresentation(globalError, { runtimeBaseUrl: isolatedRuntimeUrl, onCoreStatusPage: false })
          : null;

        return React.createElement(
          "div",
          null,
          globalError
            ? React.createElement(GlobalErrorBanner, {
                message: presentation?.displayMessage || globalError.message,
                onDismiss: () => setGlobalError((prev) => dismissGlobalError(prev, globalError.id)),
                dataAttributes: { "data-global-error-source": globalError.source },
              })
            : null,
          React.createElement(
            ChatConversationPanel,
            createPanelProps({
              panelId: "conv-e2e",
              runtimeUp: true,
              coreApi,
              onError: handlePanelError,
            }),
          ),
        );
      }

      await act(async () => {
        root.render(React.createElement(RealBannerAndPanelHost));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 1100));
      });
      await flush(6);

      // Persistent 502 from real runtimeClient -> ONLY ONE prompt (composer banner), ZERO duplicate top GlobalErrorBanner
      assert.equal(serverHits, 3, "Real runtimeClient chain should run initial + 2 bounded retries");
      assert.equal(container.querySelector(".app-global-error-banner"), null, "Top GlobalErrorBanner must NOT duplicate composer boot failure");
      const composerBanner = container.querySelector('[data-testid="composer-boot-error-banner"]');
      assert.ok(composerBanner, "Single retryable composer boot banner must be visible");
      assert.equal(composerBanner.getAttribute("data-boot-error-kind"), "transient-upstream");
      assert.match(composerBanner.textContent, /网络波动/);

      // Inject an UNRELATED GlobalErrorBanner (model-config) while conv-e2e is failed
      await act(async () => {
        harness.setUnrelatedGlobalError();
      });
      assert.ok(container.querySelector('[data-global-error-source="model-config"]'));

      // Upstream recovers -> user clicks manual retry -> composer heals, UNRELATED model-config banner MUST remain intact!
      upstreamMode = "ok";
      await act(async () => {
        container.querySelector('[data-testid="composer-boot-retry-btn"]').click();
      });
      await flush(10);

      assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
      assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
      assert.match(container.querySelector('[data-slate-editor="true"]')?.textContent || "", /e2e-preserved-draft/);
      assert.ok(
        container.querySelector('[data-global-error-source="model-config"]'),
        "Successful conversation boot recovery must NEVER clear unrelated GlobalErrorBanner errors!",
      );

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    await new Promise((resolve) => mockCore.close(resolve));
  }
});

test("11. Real IPC status preservation (401/403/404/429/503) & realistic timeout_ms budget over real runtimeClient + isolated loopback server", { timeout: 15000 }, async () => {
  const httpMod = require("node:http");
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();
  const {
    COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS,
    COMPOSER_BOOT_TOTAL_BUDGET_MS,
    getComposerBootTransientRetryPlan,
  } = loadModule(path.join(ROOT, "src", "lib", "composerBootRecovery.js"));

  // 11a. Budget math: hard total budget cap prevents multi-minute timeout stacking, and runtime-recovery never runs nested retries
  assert.equal(
    getComposerBootTransientRetryPlan({
      attempt: 0,
      bootReason: "runtime-recovery",
      elapsedMs: 100,
      error: new Error("[HTTP 503] Overloaded"),
      runtimeUp: true,
    }),
    null,
    "runtime-recovery edge must run strictly 1 attempt (no nested retry loop)",
  );
  const afterSlowFirst = getComposerBootTransientRetryPlan({
    attempt: 0,
    bootReason: "initial",
    elapsedMs: COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS,
    error: new Error("[HTTP 504] Remote server timed out"),
    runtimeUp: true,
  });
  assert.ok(afterSlowFirst && afterSlowFirst.nextAttemptTimeoutMs <= COMPOSER_BOOT_TOTAL_BUDGET_MS - COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS);
  assert.equal(
    getComposerBootTransientRetryPlan({
      attempt: 1,
      bootReason: "initial",
      elapsedMs: COMPOSER_BOOT_TOTAL_BUDGET_MS - 1000,
      error: new Error("[HTTP 504] Remote server timed out"),
      runtimeUp: true,
    }),
    null,
    "Must stop retrying once remaining wall-clock budget is below minimum attempt window",
  );

  // 11b. Real main/runtime.js + Real main/ipcHandlers.js + Real ChatConversationPanel over isolated loopback server
  let responseSpec = { status: 401, error: "Could not validate credentials" };
  let hits = 0;
  let healthHits = 0;
  let lastReqUrl = "";
  const hungResponses = [];
  const mockCore = httpMod.createServer((req, res) => {
    if (req.url === "/health") {
      healthHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    hits += 1;
    lastReqUrl = req.url || "";
    if (responseSpec.hang) {
      hungResponses.push(res);
      return;
    }
    if (responseSpec.recoverOnSecond && hits >= 2) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ conversation: { id: responseSpec.convId, messages: [] } }));
      return;
    }
    res.writeHead(responseSpec.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: responseSpec.error }));
  });

  await new Promise((resolve) => mockCore.listen(0, "127.0.0.1", resolve));
  const { port } = mockCore.address();
  const isolatedRuntimeUrl = `http://127.0.0.1:${port}`;

  // Load REAL main/runtime.js (NO stubbing of requestRuntimeWithAutoStart!) and REAL main/ipcHandlers.js
  const Module = require("node:module");
  const os = require("node:os");
  const origLoad = Module._load;
  const electronStub = {
    screen: {},
    dialog: {},
    BrowserWindow: { getAllWindows: () => [] },
    nativeTheme: { themeSource: "system", shouldUseDarkColors: false, on: () => {} },
    session: { defaultSession: { webRequest: { onBeforeRequest: () => {} } }, fromPartition: () => ({ webRequest: { onBeforeRequest: () => {} } }) },
    app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => "0.0.0-test", on: () => {} },
  };
  let runtimeSpawns = 0;
  function loadRealMainRuntime(runtimeUrl) {
    const prevEnvUrl = process.env.FLOPS_RUNTIME_URL;
    process.env.FLOPS_RUNTIME_URL = runtimeUrl;
    const rcPath = require.resolve(path.join(ROOT, "bridge", "runtimeClient.js"));
    delete require.cache[rcPath];
    const abs = path.join(ROOT, "main", "runtime.js");
    const src = fs.readFileSync(abs, "utf8");
    const m = new Module(abs, null);
    m.filename = abs;
    m.paths = Module._nodeModulePaths(path.dirname(abs));
    const originalRequire = m.require.bind(m);
    m.require = (request) => {
      if (request === "electron") return electronStub;
      if (request === "./businessNetwork") return { requireReady() {} };
      if (request === "./browserView") return { clearRuntimeSession: () => {} };
      if (request === "./tray") return { updateTrayState: () => {} };
      if (request === "child_process") {
        return {
          ...require("node:child_process"),
          spawn: () => {
            runtimeSpawns += 1;
            throw new Error("unexpected runtime spawn");
          },
        };
      }
      return originalRequire(request);
    };
    Module._load = function (request, parent, isMain) {
      if (request === "electron") return electronStub;
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      m._compile(src, abs);
      return m.exports;
    } finally {
      Module._load = origLoad;
      if (prevEnvUrl === undefined) delete process.env.FLOPS_RUNTIME_URL;
      else process.env.FLOPS_RUNTIME_URL = prevEnvUrl;
    }
  }
  const realRuntime = loadRealMainRuntime(isolatedRuntimeUrl);

  let registerIpcHandlers;
  const ipcHandlersPath = require.resolve(path.join(ROOT, "main", "ipcHandlers.js"));
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return electronStub;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[ipcHandlersPath];
    ({ registerIpcHandlers } = require(ipcHandlersPath));
  } finally {
    Module._load = origLoad;
  }

  const registeredHandlers = new Map();
  registerIpcHandlers({
    ipcMain: {
      handle: (channel, fn) => registeredHandlers.set(channel, fn),
      on: () => {},
      removeHandler: () => {},
    },
    app: electronStub.app,
    getMainWindow: () => null,
    runtime: realRuntime,
    settings: new Proxy({}, { get: () => () => ({}) }),
    launchAgent: new Proxy({}, { get: () => () => ({}) }),
    getAppIconOptions: () => [],
    applyAppIconToWindowAndTray: () => {},
    setLastOpenConversations: () => {},
    getDestroyWindowOnClose: () => true,
    setDestroyWindowOnClose: () => {},
    autoUpdater: { on: () => {} },
    desktopUpdater: new Proxy({}, { get: () => () => ({}) }),
    runQuitAndInstallUpdate: async () => ({ ok: false }),
    relaunchApp: async () => {},
    updateBaseUrl: () => {},
    shell: { openExternal: async () => {}, showItemInFolder: () => {} },
    reregisterGlobalQuickOpenShortcut: () => {},
    macosComputerUsePermissions: new Proxy({}, { get: () => () => ({}) }),
    computerUse: new Proxy({}, { get: () => () => ({}) }),
  });

  const realGetConversationHandler = registeredHandlers.get("core:chat:getConversation");
  assert.equal(typeof realGetConversationHandler, "function", "Real core:chat:getConversation IPC handler must be registered");

  const invokeRealGetConversationIpc = async (id, opts = {}) => {
    try {
      return await realGetConversationHandler({}, { conversationId: id, ...opts });
    } catch (e) {
      // Simulate Electron IPC error serialization: only Error.message crosses IPC!
      throw new Error(`Error invoking remote method 'core:chat:getConversation': Error: ${e?.message || String(e)}`);
    }
  };

  try {
    // 401, 403, 404, 429 (whose JSON bodies omit status numbers!) MUST each execute strictly 1 attempt (0 blind retries)
    for (const [status, bodyErr, expectedKind, expectedPattern] of [
      [401, "Could not validate credentials", "permanent", /登录状态已失效|无权访问/],
      [403, "Access denied", "permanent", /登录状态已失效|无权访问/],
      [404, "No such resource", "permanent", /对话加载失败/],
      [429, "Slow down", "rate-limited", /请求过于频繁/],
    ]) {
      hits = 0;
      lastReqUrl = "";
      responseSpec = { status, error: bodyErr };
      await withDom(async ({ container }) => {
        const root = createRoot(container);
        const coreApi = {
          runtimeBaseUrl: isolatedRuntimeUrl,
          getConversation: (id, opts) => invokeRealGetConversationIpc(id, opts),
          getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
          getComposerDraft: async () => null,
        };
        await act(async () => {
          root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: `conv-${status}`, runtimeUp: true, coreApi })));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 350));
        });
        await flush(4);
        assert.equal(hits, 1, `HTTP ${status} (${bodyErr}) must NOT be blindly retried across IPC`);
        assert.match(lastReqUrl, /timeout_ms=11000/, "Boot GET must forward bounded upstream timeout_ms");
        const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
        assert.ok(banner);
        assert.equal(banner.getAttribute("data-boot-error-kind"), expectedKind);
        assert.match(banner.textContent, expectedPattern);
        await act(async () => {
          root.unmount();
        });
      });
    }

    // 503 with body "Overloaded" (no "503" in body) -> IPC preserves [HTTP 503] -> auto-retries and heals silently on attempt 2!
    hits = 0;
    responseSpec = { status: 503, error: "Overloaded", recoverOnSecond: true, convId: "conv-503-heal" };
    await withDom(async ({ container }) => {
      const root = createRoot(container);
      const coreApi = {
        runtimeBaseUrl: isolatedRuntimeUrl,
        getConversation: (id, opts) => invokeRealGetConversationIpc(id, opts),
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
        getComposerDraft: async () => null,
      };
      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-503-heal", runtimeUp: true, coreApi })));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 450));
      });
      await flush(6);
      assert.equal(hits, 2, "Preserved [HTTP 503] must auto-retry and heal on attempt 2");
      assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null);
      assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
      await act(async () => {
        root.unmount();
      });
    });

    // 11c. Real main/runtime.js ETIMEDOUT with healthy /health MUST NEVER replay (no 2x timeout doubling, no mark_read=true replay)
    // and ChatConversationPanel MUST classify local Core timeout as local-core-unreachable (NOT upstream "网络波动")!
    hits = 0;
    healthHits = 0;
    responseSpec = { hang: true };
    const t0 = Date.now();
    await assert.rejects(
      () => realGetConversationHandler({}, { conversationId: "conv-markread-timeout", timeoutMs: 1000 }),
      (err) => err && err.code === "ETIMEDOUT",
    );
    const markReadElapsed = Date.now() - t0;
    assert.equal(hits, 1, "Real main/runtime.js must NOT replay mark_read=true GET on ETIMEDOUT even when /health is alive");
    assert.ok(markReadElapsed < 1700, `ETIMEDOUT must not double timeout budget (got ${markReadElapsed}ms)`);
    assert.equal(healthHits, 0);
    assert.equal(runtimeSpawns, 0);

    // Full component flow with real main/runtime.js + real main/ipcHandlers.js hitting local Core timeout
    hits = 0;
    await withDom(async ({ container }) => {
      const root = createRoot(container);
      const coreApi = {
        runtimeBaseUrl: isolatedRuntimeUrl,
        getConversation: (id, opts) => invokeRealGetConversationIpc(id, { ...opts, timeoutMs: 1000 }),
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
        getComposerDraft: async () => null,
      };
      await act(async () => {
        root.render(
          React.createElement(
            ChatConversationPanel,
            createPanelProps({
              panelId: "conv-local-core-timeout",
              runtimeUp: true,
              coreApi,
              onOpenExecutorSettings: () => {},
            }),
          ),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 1450));
      });
      await flush(6);
      assert.equal(hits, 1, "Local Core loopback ETIMEDOUT must execute strictly 1 attempt (zero runtime replay, zero upstream spin)");
      const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
      assert.ok(banner, "Banner must render on local Core timeout");
      assert.equal(banner.getAttribute("data-boot-error-kind"), "local-core-unreachable");
      assert.match(banner.textContent, new RegExp(`本机 Flops Core 内核响应超时（127\\.0\\.0\\.1:${port}）`));
      assert.doesNotMatch(banner.textContent, /网络波动/, "Local Core timeout must NOT be misclassified as upstream network blip");
      assert.ok(container.querySelector('[data-testid="composer-boot-core-status-btn"]'), "Local Core timeout must offer Executor status button");
      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    for (const r of hungResponses) {
      try { r.destroy(); } catch (_e) {}
    }
    await new Promise((resolve) => mockCore.close(resolve));
  }
});

test("12. Screen lock (sessionKeyLocked) blocks boot requests, runtime-recovery executes strictly 1 attempt, and slow hydrate never overwrites new boot", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  // 12a. Locking screen (removing k_user_base64 -> sessionKeyLocked=true) must NOT trigger getConversation/getConversationMeta
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let getConvCalls = 0;
    let getMetaCalls = 0;
    const coreApi = {
      getConversationMeta: async (id) => {
        getMetaCalls += 1;
        return { conversation: { id, messages: [] } };
      },
      getConversation: async (id) => {
        getConvCalls += 1;
        return { conversation: { id, messages: [] } };
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const unlockedSession = { ...baseSession("tok-1"), k_user_base64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
    const lockedSession = { ...baseSession("tok-1"), k_user_base64: "" };
    const props = createPanelProps({ panelId: "conv-lock-guard", session: unlockedSession, runtimeUp: true, coreApi });

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(8);
    const convBeforeLock = getConvCalls;
    const metaBeforeLock = getMetaCalls;
    assert.equal(convBeforeLock, 1);

    // Lock screen: k_user_base64 disappears -> MUST NOT fire any new getConversation / getConversationMeta!
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, session: lockedSession }));
    });
    await flush(8);
    assert.equal(getConvCalls, convBeforeLock, "Lock screen must NEVER fire getConversation");
    assert.equal(getMetaCalls, metaBeforeLock, "Lock screen must NEVER fire getConversationMeta");
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "false");

    // Unlock screen: k_user_base64 returns -> cleanly re-boots and unlocks
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, session: unlockedSession }));
    });
    await flush(8);
    assert.equal(getConvCalls, convBeforeLock + 1, "Unlocking screen must resume boot cleanly");
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");

    await act(async () => {
      root.unmount();
    });
  });

  // 12b. runtimeUp false -> true recovery against persistent 503 executes STRICTLY 1 attempt (not 3)
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    const coreApi = {
      getConversationMeta: async () => {
        throw new Error("[HTTP 503] Service Unavailable");
      },
      getConversation: async () => {
        calls += 1;
        throw new Error("[HTTP 503] Service Unavailable");
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-rec-bound", runtimeUp: false, coreApi });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(6);
    assert.equal(calls, 1);

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, runtimeUp: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    await flush(6);
    assert.equal(calls, 2, "runtime-recovery edge must perform strictly 1 attempt (no nested transient retry explosion)");

    await act(async () => {
      root.unmount();
    });
  });

  // 12c. Slow cowriter layout hydrate from conv-old must NEVER overwrite conv-new after switch
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    const slowDocResolve = createDeferred();
    globalThis.fetch = async (url) => {
      if (String(url).includes("doc-old")) return slowDocResolve.promise;
      return { ok: true, json: async () => ({ id: "doc-new", is_subdoc: false }) };
    };
    const coreApi = {
      getConversationMeta: async (id) => ({ conversation: { id, messages: [] } }),
      getConversation: async (id) => ({
        conversation: {
          id,
          messages: [],
          cowriter_layout:
            id === "conv-old"
              ? { layout_mode: "cowriter", doc_ids: ["doc-old"], active_doc_id: "doc-old" }
              : { layout_mode: "default" },
          cowriter_layout_seq: 1,
        },
      }),
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };

    const props = createPanelProps({ panelId: "conv-old", runtimeUp: true, coreApi });
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, props));
    });
    await flush(4);

    // Switch panelId to conv-new while conv-old's hydrate resolve is still pending
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, { ...props, panelId: "conv-new" }));
    });
    await flush(6);
    assert.equal(container.querySelector(".cowriter-split, .cowriter-pane"), null);

    // Late resolution of conv-old's hydrate MUST be discarded and never flip conv-new into cowriter mode
    await act(async () => {
      slowDocResolve.resolve({ ok: true, json: async () => ({ id: "doc-old", is_subdoc: false }) });
    });
    await flush(6);
    assert.equal(container.querySelector(".cowriter-split, .cowriter-pane"), null, "Slow hydrate from old conversation must not overwrite new conversation layout");

    await act(async () => {
      root.unmount();
    });
  });
});

test("13. Initial draft read IO failure warns user instead of silently dropping saves, preserves disk draft, and supports retry recovery", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();

  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let draftIoFail = true;
    let draftReadCount = 0;
    const diskWrites = [];

    const coreApi = {
      getConversationMeta: async (id) => ({ conversation: { id, messages: [] } }),
      getConversation: async (id) => ({ conversation: { id, messages: [] } }),
      getComposerDraftMeta: async (id) => {
        if (id === "conv-draft-io") draftReadCount += 1;
        if (draftIoFail) return { ok: false, reason: "io-error" };
        if (id !== "conv-draft-io") return { ok: true, updatedAt: 0, draft: null };
        return { ok: true, updatedAt: Date.now() - 5000, draft: makeDraftDoc("recovered-disk-draft") };
      },
      setComposerDraft: async (...a) => {
        diskWrites.push(a);
        return { ok: true };
      },
      saveComposerDraft: async (...a) => {
        diskWrites.push(a);
        return { ok: true };
      },
    };

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-draft-io", runtimeUp: true, coreApi })));
    });
    await flush(10);

    // Typing is permitted, disk is NOT overwritten, and explicit draft-read-io-error warning + retry button are shown!
    assert.equal(draftReadCount, 1);
    assert.equal(diskWrites.length, 0, "Failed draft read must never overwrite disk draft");
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");
    const warning = container.querySelector('[data-testid="composer-draft-warning"]');
    assert.ok(warning, "Initial draft read IO failure must show explicit warning instead of silently disabling persistence");
    assert.equal(warning.getAttribute("data-reason"), "draft-read-io-error");
    assert.match(warning.textContent, /读取本地草稿失败.*已暂停自动保存/);
    const retryDraftBtn = container.querySelector('[data-testid="composer-draft-warning-action"]');
    assert.ok(retryDraftBtn);
    assert.match(retryDraftBtn.textContent, /重试读取草稿/);

    // Disk recovers -> user clicks "重试读取草稿" -> restores disk draft and clears warning!
    draftIoFail = false;
    await act(async () => {
      retryDraftBtn.click();
    });
    await flush(10);

    assert.equal(draftReadCount, 2);
    assert.equal(container.querySelector('[data-testid="composer-draft-warning"]'), null);
    assert.match(container.querySelector('[data-slate-editor="true"]')?.textContent || "", /recovered-disk-draft/);

    await act(async () => {
      root.unmount();
    });
  });
});

test("14. Same-conversation stale hydrateFromServerConversation completing after inboxReload never overwrites newer messages", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();
  activeMessagesSpy = ({ messages }) =>
    React.createElement(
      "div",
      { "data-testid": "captured-messages" },
      JSON.stringify(Array.isArray(messages) ? messages : []),
    );

  try {
    await withDom(async ({ win, container }) => {
      const root = createRoot(container);
      const staleHydrateDeferred = createDeferred();
      let getConvSeq = 0;

      const coreApi = {
        getConversationMeta: async (id) => ({ conversation: { id, messages: [] } }),
        getConversation: async (id) => {
          getConvSeq += 1;
          if (getConvSeq === 1) {
            return {
              conversation: {
                id,
                messages: [{ id: "m1", role: "user", content: "initial-v1" }],
              },
            };
          }
          if (getConvSeq === 2) {
            // Triggered by flopsInboxConversationHistoryChanged -> slow hydrateFromServerConversation
            return staleHydrateDeferred.promise;
          }
          // Triggered by inboxReload boot -> newer canonical messages
          return {
            conversation: {
              id,
              messages: [
                { id: "m1", role: "user", content: "initial-v1" },
                { id: "m2", role: "assistant", content: "newer-boot-v2" },
              ],
            },
          };
        },
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
        getComposerDraft: async () => null,
      };

      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-same", runtimeUp: true, coreApi })));
      });
      await flush(8);
      assert.equal(getConvSeq, 1);
      assert.match(container.querySelector('[data-testid="captured-messages"]')?.textContent || "", /initial-v1/);

      // 1. Start slow hydrateFromServerConversation on SAME conversation conv-same
      await act(async () => {
        win.dispatchEvent(new win.CustomEvent("flopsInboxConversationHistoryChanged", { detail: { conversationId: "conv-same" } }));
      });
      await flush(4);
      assert.equal(getConvSeq, 2, "History-changed event should start hydrateFromServerConversation");

      // 2. While hydrate #2 is still in-flight, inboxReload triggers a newer boot on SAME conv-same
      await act(async () => {
        win.dispatchEvent(new win.CustomEvent("flopsInboxConversationRun", { detail: { conversationId: "conv-same", running: true } }));
      });
      await flush(8);
      assert.equal(getConvSeq, 3, "inboxReload must execute newer boot GET");
      assert.match(
        container.querySelector('[data-testid="captured-messages"]')?.textContent || "",
        /newer-boot-v2/,
        "Newer boot messages should be rendered",
      );

      // 3. Stale hydrate #2 finally resolves with older payload -> MUST be discarded!
      await act(async () => {
        staleHydrateDeferred.resolve({
          conversation: {
            id: "conv-same",
            messages: [{ id: "m-old", role: "assistant", content: "stale-hydrate-overwrite" }],
          },
        });
      });
      await flush(8);

      const finalText = container.querySelector('[data-testid="captured-messages"]')?.textContent || "";
      assert.match(finalText, /newer-boot-v2/, "Newer boot messages must remain intact");
      assert.doesNotMatch(finalText, /stale-hydrate-overwrite/, "Stale hydrate must NEVER overwrite newer boot messages on the same conversation");

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    activeMessagesSpy = null;
  }
});

test("15. Draft read IO failure: collapsed text accuracy, void-only skill-pill conflict detection, and fail-closed gating when conflict backup fails", { timeout: 10000 }, async () => {
  let capturedComposerRef = null;
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();
  activeComposerRefHook = (ref) => {
    capturedComposerRef = ref;
  };

  try {
    await withDom(async ({ container }) => {
    const root = createRoot(container);
    let draftReadFails = true;
    let backupWriteFails = true;
    const store = new Map();
    const mainDraftWrites = [];
    const diskOriginalDraft = makeDraftDoc("precious-disk-original-draft");

    const coreApi = {
      getConversationMeta: async (id) => ({ conversation: { id, messages: [] } }),
      getConversation: async (id) => ({ conversation: { id, messages: [] } }),
      getComposerDraftMeta: async (key) => {
        if (key === "conv-draft-void") {
          if (draftReadFails) return { ok: false, reason: "io-error" };
          return { ok: true, updatedAt: Date.now() - 5000, draft: diskOriginalDraft };
        }
        return { ok: true, updatedAt: 0, draft: store.get(key) ?? null };
      },
      getComposerDraft: async (key) => store.get(key) ?? null,
      setComposerDraft: async (key, value) => {
        if (key === "conv-draft-void") {
          mainDraftWrites.push(value);
          return { ok: true };
        }
        if (backupWriteFails) return { ok: false, reason: "io-error" };
        store.set(key, value);
        return { ok: true };
      },
      saveComposerDraft: async (key, value) => {
        if (key === "conv-draft-void") {
          mainDraftWrites.push(value);
          return { ok: true };
        }
        if (backupWriteFails) return { ok: false, reason: "io-error" };
        store.set(key, value);
        return { ok: true };
      },
    };

    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-draft-void", runtimeUp: true, coreApi })));
    });
    await flush(10);

    // 1. Collapsed warning for draft-read-io-error must NOT falsely claim "已保留并自动重试"
    const dismissBtn = container.querySelector('[data-testid="composer-draft-warning-dismiss"]');
    assert.ok(dismissBtn);
    await act(async () => {
      dismissBtn.click();
    });
    await flush(3);
    const collapsed = container.querySelector('[data-testid="composer-draft-warning-collapsed"]');
    assert.ok(collapsed);
    assert.equal(collapsed.getAttribute("data-reason"), "draft-read-io-error");
    assert.match(collapsed.textContent, /读取本地草稿失败（已暂停自动保存）/);
    assert.doesNotMatch(collapsed.textContent, /自动重试/, "Collapsed read-IO warning must NOT claim automatic retry");

    // Re-expand warning
    await act(async () => {
      collapsed.click();
    });
    await flush(3);

    // 2. Insert a void-only skill-pill while draft-read-io-error is active, AND force getText() to return ""
    //    to prove conflict detection relies on structured Slate document / isComposerDraftEmpty (NOT plain getText() alone)!
    assert.ok(capturedComposerRef?.current?.setDraftDocument, "Real MiniSlateComposer ref must expose setDraftDocument");
    const voidSkillDoc = [
      {
        type: "paragraph",
        children: [
          { text: "" },
          { type: "skill-pill", slug: "code-review", children: [{ text: "" }] },
          { text: "" },
        ],
      },
    ];
    await act(async () => {
      capturedComposerRef.current.setDraftDocument(voidSkillDoc);
    });
    await flush(4);
    const origGetText = capturedComposerRef.current.getText;
    capturedComposerRef.current.getText = () => "";
    assert.equal(
      (capturedComposerRef.current.getText?.() || "").trim(),
      "",
      "Sanity check: plain getText() is empty while void skill-pill exists in document",
    );

    // 3. Disk read recovers with different disk draft, BUT conflict backup write FAILS!
    // MUST detect void-only conflict, refuse to enable auto-persistence, keep draft-read-io-error, and NEVER overwrite disk draft!
    draftReadFails = false;
    backupWriteFails = true;
    await act(async () => {
      container.querySelector('[data-testid="composer-draft-warning-action"]').click();
    });
    await flush(10);

    assert.equal(mainDraftWrites.length, 0, "Failed conflict backup must NEVER enable persistence or overwrite main disk draft");
    const warningAfterBackupFail = container.querySelector('[data-testid="composer-draft-warning"]');
    assert.ok(warningAfterBackupFail, "Warning must remain visible when conflict backup fails");
    assert.equal(warningAfterBackupFail.getAttribute("data-reason"), "draft-read-io-error");

    // Even if user edits again while backup failed, persistence must still be OFF so disk draft is untouched
    await act(async () => {
      capturedComposerRef.current.setDraftDocument([
        {
          type: "paragraph",
          children: [
            { text: "" },
            { type: "skill-pill", slug: "code-review", children: [{ text: "" }] },
            { text: " extra" },
          ],
        },
      ]);
    });
    capturedComposerRef.current.getText = origGetText;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    await flush(6);
    assert.equal(mainDraftWrites.length, 0, "Auto-save must stay paused after conflict backup failure");

    // 4. Now backup storage recovers -> click retry again -> transitions cleanly to draft-conflict preserving BOTH drafts!
    backupWriteFails = false;
    await act(async () => {
      container.querySelector('[data-testid="composer-draft-warning-action"]').click();
    });
    await flush(10);

    const conflictWarning = container.querySelector('[data-testid="composer-draft-warning"]');
    assert.ok(conflictWarning);
    assert.equal(conflictWarning.getAttribute("data-reason"), "draft-conflict");
    assert.match(conflictWarning.textContent, /precious-disk-original-draft/, "Disk draft must be preserved in conflict preview");
    assert.equal(mainDraftWrites.length, 0, "Resolving to conflict state must not silently overwrite main disk draft");
    // Verify BOTH the void skill-pill draft and disk draft are stored in backup entries
    const storedJson = JSON.stringify(Array.from(store.values()));
    assert.match(storedJson, /code-review/, "Conflict backups must preserve the void skill-pill draft");
    assert.match(storedJson, /precious-disk-original-draft/, "Conflict backups must preserve the original disk draft");

    await act(async () => {
      root.unmount();
    });
    });
  } finally {
    activeComposerRefHook = null;
  }
});

test("16. P2-D error classification: e.status preservation, Error: 401/429/503 regex, and runtimeUp=null empty-error fail-closed", { timeout: 10000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();
  const { COMPOSER_BOOT_ERROR_KINDS, classifyComposerBootError } = loadModule(
    path.join(ROOT, "src", "lib", "composerBootRecovery.js"),
  );

  // Unit assertions for Error: 401 / 429 / 503 and runtimeUp=null empty error
  const c401 = classifyComposerBootError("Error: 401", { runtimeUp: true });
  assert.equal(c401.kind, COMPOSER_BOOT_ERROR_KINDS.PERMANENT);
  assert.equal(c401.isAuthError, true);
  assert.equal(c401.retryableTransient, false);

  const c429 = classifyComposerBootError("Error: 429", { runtimeUp: true });
  assert.equal(c429.kind, COMPOSER_BOOT_ERROR_KINDS.RATE_LIMITED);
  assert.equal(c429.retryableTransient, false);

  const c503 = classifyComposerBootError("Error: 503", { runtimeUp: true });
  assert.equal(c503.kind, COMPOSER_BOOT_ERROR_KINDS.TRANSIENT_UPSTREAM);
  assert.equal(c503.retryableTransient, true);

  const cNullEmpty = classifyComposerBootError("", { runtimeUp: null });
  assert.equal(cNullEmpty.kind, COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNKNOWN);
  assert.equal(cNullEmpty.retryableTransient, false, "runtimeUp=null with empty error must fail-closed (no blind retry)");

  // Real component: e.status preserved even when e.message has NO status number
  for (const [status, msg, expectedKind, expectedPattern] of [
    [401, "Session rejected", "permanent", /登录状态已失效|无权访问/],
    [429, "Quota exceeded", "rate-limited", /请求过于频繁/],
  ]) {
    await withDom(async ({ container }) => {
      const root = createRoot(container);
      let calls = 0;
      const coreApi = {
        getConversation: async () => {
          calls += 1;
          const err = new Error(msg);
          err.status = status;
          throw err;
        },
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
        getComposerDraft: async () => null,
      };
      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: `conv-status-${status}`, runtimeUp: true, coreApi })));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });
      await flush(4);
      assert.equal(calls, 1, `Structured status=${status} must not be blindly retried`);
      const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
      assert.ok(banner);
      assert.equal(banner.getAttribute("data-boot-error-kind"), expectedKind);
      assert.match(banner.textContent, expectedPattern);
      await act(async () => {
        root.unmount();
      });
    });
  }

  // Real component: runtimeUp=null + empty error message -> strictly 1 attempt (zero blind retries)
  await withDom(async ({ container }) => {
    const root = createRoot(container);
    let calls = 0;
    const coreApi = {
      getConversation: async () => {
        calls += 1;
        throw new Error("");
      },
      getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: null }),
      getComposerDraft: async () => null,
    };
    await act(async () => {
      root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-null-empty", runtimeUp: null, coreApi })));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    await flush(4);
    assert.equal(calls, 1, "runtimeUp=null with empty error must NOT blindly retry");
    const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
    assert.ok(banner);
    assert.equal(banner.getAttribute("data-boot-error-kind"), "local-core-unknown");
    await act(async () => {
      root.unmount();
    });
  });
});

test("17. REGRESSION-1: active run + cowriter_layout hydration preempted by same-conv hydrate never wedges composer, while keeping lock/scope/draft/message-order guards intact", { timeout: 15000 }, async () => {
  const { ChatConversationPanel } = loadRealPanelWithRealComposer();
  activeMessagesSpy = ({ messages }) =>
    React.createElement(
      "div",
      { "data-testid": "captured-messages" },
      JSON.stringify(Array.isArray(messages) ? messages : []),
    );

  try {
    // 17a. Active run + slow cowriter_layout hydration preempted by same-conversation hydrate + SSE stream completion
    await withDom(async ({ win, container }) => {
      const root = createRoot(container);
      const docDeferred = createDeferred();
      const draftWrites = [];
      let getConvCount = 0;

      // Serve a real SSE done stream for /core/chat/v2/stream (so resume stream succeeds cleanly)
      // while holding doc-reg1 metadata fetch open to reproduce the cowriter_layout hydration window.
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes("doc-reg1")) return docDeferred.promise;
        if (u.includes("/core/chat/v2")) {
          const enc = new TextEncoder();
          const chunk = enc.encode('event: done\ndata: {"type":"done","run_id":"run-active-1"}\n\n');
          let sent = false;
          return {
            ok: true,
            status: 200,
            headers: new Map([["content-type", "text/event-stream"]]),
            body: {
              getReader() {
                return {
                  async read() {
                    if (sent) return { done: true, value: undefined };
                    sent = true;
                    return { done: false, value: chunk };
                  },
                  cancel() {},
                };
              },
            },
          };
        }
        return { ok: true, json: async () => ({}) };
      };

      const coreApi = {
        runtimeBaseUrl: "http://127.0.0.1:18300",
        getConversation: async (id) => {
          getConvCount += 1;
          if (getConvCount === 1) {
            return {
              conversation: {
                id,
                active_chat_v2_run_id: "run-active-1",
                cowriter_layout: { layout_mode: "cowriter", doc_ids: ["doc-reg1"], active_doc_id: "doc-reg1" },
                cowriter_layout_seq: 1,
                messages: [{ id: "m1", role: "user", content: "boot-msg-v1" }],
              },
            };
          }
          return {
            conversation: {
              id,
              active_chat_v2_run_id: null,
              cowriter_layout: { layout_mode: "cowriter", doc_ids: ["doc-reg1"], active_doc_id: "doc-reg1" },
              cowriter_layout_seq: 1,
              messages: [
                { id: "m1", role: "user", content: "boot-msg-v1" },
                { id: "m2", role: "assistant", content: "hydrated-final-v2" },
              ],
            },
          };
        },
        getComposerDraftMeta: async () => ({
          ok: true,
          updatedAt: Date.now() - 2000,
          draft: makeDraftDoc("reg1-preserved-draft"),
        }),
        getComposerDraft: async () => makeDraftDoc("reg1-preserved-draft"),
        saveComposerDraft: async (...a) => {
          draftWrites.push(a);
          return { ok: true };
        },
        setComposerDraft: async (...a) => {
          draftWrites.push(a);
          return { ok: true };
        },
      };

      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, createPanelProps({ panelId: "conv-reg1", runtimeUp: true, coreApi })));
      });
      await flush(6);

      // Trigger an additional same-conversation hydrate while doc-reg1 cowriter_layout hydration is still pending
      await act(async () => {
        win.dispatchEvent(new win.CustomEvent("flopsInboxConversationHistoryChanged", { detail: { conversationId: "conv-reg1" } }));
      });
      await flush(6);
      assert.ok(getConvCount >= 2, `Expected same-conversation hydrate during cowriter_layout hydration (got ${getConvCount})`);

      // Now cowriter_layout doc-reg1 resolves
      await act(async () => {
        docDeferred.resolve({ ok: true, json: async () => ({ id: "doc-reg1", is_subdoc: false }) });
      });
      await flush(8);

      const editor = container.querySelector('[data-slate-editor="true"]');
      assert.equal(editor?.getAttribute("contenteditable"), "true", "Composer MUST be editable after boot + hydrate + stream all succeed");
      assert.equal(container.querySelector('[data-testid="composer-boot-error-banner"]'), null, "No boot error banner should appear");
      assert.match(editor?.textContent || "", /reg1-preserved-draft/, "Disk draft must remain preserved and restored");
      assert.equal(draftWrites.length, 0, "Boot + hydrate must not trigger unprompted draft writes");
      assert.match(
        container.querySelector('[data-testid="captured-messages"]')?.textContent || "",
        /hydrated-final-v2/,
        "Newer hydrated messages must be preserved",
      );

      await act(async () => {
        root.unmount();
      });
    });

    // 17b. Security invariant: hydrate returning locked_reason or resolving after screen-lock MUST NEVER unlock composer or leak draft
    await withDom(async ({ win, container }) => {
      const root = createRoot(container);
      const lockedHydrateDeferred = createDeferred();
      let seq = 0;

      const coreApi = {
        getConversation: async (id) => {
          seq += 1;
          if (seq === 1) {
            return { conversation: { id, messages: [{ id: "m1", role: "user", content: "hi" }] } };
          }
          if (seq === 2) {
            return { conversation: { id, locked_reason: "missing_key", messages: [] } };
          }
          return lockedHydrateDeferred.promise;
        },
        getComposerDraftMeta: async () => ({ ok: true, updatedAt: 0, draft: makeDraftDoc("secret-locked-draft") }),
        getComposerDraft: async () => makeDraftDoc("secret-locked-draft"),
      };

      const unlockedSession = { ...baseSession("tok-1"), k_user_base64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
      const lockedSession = { ...baseSession("tok-1"), k_user_base64: "" };
      const props = createPanelProps({ panelId: "conv-reg1-lock", session: unlockedSession, runtimeUp: true, coreApi });

      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, props));
      });
      await flush(8);
      assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "true");

      // Hydrate returns locked_reason -> composer MUST lock immediately
      await act(async () => {
        win.dispatchEvent(new win.CustomEvent("flopsInboxConversationHistoryChanged", { detail: { conversationId: "conv-reg1-lock" } }));
      });
      await flush(6);
      assert.equal(seq, 2);
      assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "false", "locked_reason from hydrate must keep composer read-only");

      // Start hydrate #3, then lock screen (k_user_base64="") BEFORE hydrate #3 resolves with unlocked conv -> MUST be discarded!
      await act(async () => {
        win.dispatchEvent(new win.CustomEvent("flopsInboxConversationHistoryChanged", { detail: { conversationId: "conv-reg1-lock" } }));
      });
      await flush(4);
      assert.equal(seq, 3);

      await act(async () => {
        root.render(React.createElement(ChatConversationPanel, { ...props, session: lockedSession }));
      });
      await flush(4);

      await act(async () => {
        lockedHydrateDeferred.resolve({
          conversation: { id: "conv-reg1-lock", messages: [{ id: "m-leak", role: "assistant", content: "must-not-apply-while-locked" }] },
        });
      });
      await flush(6);

      assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "false", "Late hydrate resolving while screen-locked must NEVER unlock composer");
      assert.doesNotMatch(
        container.querySelector('[data-testid="captured-messages"]')?.textContent || "",
        /must-not-apply-while-locked/,
        "Late hydrate resolving while screen-locked must be discarded",
      );

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    activeMessagesSpy = null;
  }
});
