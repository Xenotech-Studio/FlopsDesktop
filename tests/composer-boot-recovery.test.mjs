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

function loadRealPanelWithRealComposer() {
  // Stub ONLY unrelated heavy sibling panes and audio/mic side-effect stores.
  // Keep REAL ChatConversationPanel, REAL DesktopChatComposerPill, REAL MiniSlateComposer,
  // and REAL composerBootRecovery!
  const overrides = {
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
    "src/components/ChatConversationMessages.jsx": { __esModule: true, default: () => null },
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

    const props = createPanelProps({
      panelId: "conv-a",
      runtimeUp: false,
      coreApi,
      onError: (msg) => errors.push(msg),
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

    assert.ok(pill && editor, "Real DesktopChatComposerPill & MiniSlateComposer should be mounted");
    assert.equal(editor.getAttribute("contenteditable"), "false", "Composer must stay read-only while boot failed");
    assert.ok(pill.querySelector(disabledInnerSelector), "Fixed app.css selector must match read-only Slate editor");
    assert.ok(banner, "Boot failure banner must be visible");
    assert.match(banner.textContent, /内核暂未就绪|草稿已保留/, "Banner should explain Core disconnect and draft safety");
    assert.ok(retryBtn && !retryBtn.disabled, "Manual retry button should be enabled once boot settles");
    assert.equal(getConvCalls.length, 1);
    assert.equal(getConvCalls[0].opts?.markRead, false, "Boot GET must stay read-only (markRead: false)");
    assert.equal(writeCalls.length, 0, "Failed boot must not perform any write operations");
    assert.ok(errors.length >= 1, "onError should still receive the boot failure");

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

test("3. Persistent failure has no infinite retry loop, supports single-flight manual retry, and heals when Core recovers", async () => {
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
    await flush(10);

    assert.equal(getConvCount, 1, "Persistent failure while runtimeUp=true must not auto-loop");
    const banner = container.querySelector('[data-testid="composer-boot-error-banner"]');
    assert.ok(banner, "Error banner must be shown");
    assert.match(banner.textContent, /503 upstream timeout/, "Banner must show concise failure reason");
    assert.match(banner.textContent, /草稿已保留/, "Banner must assure draft is preserved");
    assert.equal(container.querySelector('[data-slate-editor="true"]')?.getAttribute("contenteditable"), "false");

    // Manual retry with double-click while in-flight -> single-flight, button disabled with loading label
    mode = "deferred-fail";
    const retryBtn = container.querySelector('[data-testid="composer-boot-retry-btn"]');
    await act(async () => {
      retryBtn.click();
      retryBtn.click();
    });
    await flush(2);
    assert.equal(getConvCount, 2, "Double-clicking retry must only dispatch one single-flight GET");
    const retryBtnDuringFlight = container.querySelector('[data-testid="composer-boot-retry-btn"]');
    assert.ok(retryBtnDuringFlight, "Banner stays visible without flicker while retrying");
    assert.equal(retryBtnDuringFlight.disabled, true, "Retry button must be disabled while in-flight");
    assert.match(retryBtnDuringFlight.textContent, /正在重试/);

    // Reject manual retry -> returns to idle failed state, still no loop
    await act(async () => {
      pendingDeferred.reject(new Error("still 503"));
    });
    await flush(8);
    assert.equal(getConvCount, 2, "Failed manual retry must not trigger auto-loop");
    assert.equal(container.querySelector('[data-testid="composer-boot-retry-btn"]')?.disabled, false);
    assert.match(container.querySelector('[data-testid="composer-boot-error-banner"]')?.textContent || "", /still 503/);

    // Service recovers -> user clicks manual retry -> succeeds
    mode = "ok";
    await act(async () => {
      container.querySelector('[data-testid="composer-boot-retry-btn"]').click();
    });
    await flush(10);

    assert.equal(getConvCount, 3);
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
