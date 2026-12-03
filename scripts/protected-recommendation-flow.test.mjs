import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  buildTabRecommendationSelection,
  finishDictationBeforeRecommendationSend,
  resolveComposerProtectedAdoption,
  resolveRecommendationMatch,
  selectActiveRecommendations,
  shouldClearUnadoptedPreviewOnUnlink,
} from '../src/lib/replyRecommendationsState.js';
import { watchProtectedReplies } from '../src/lib/watchProtectedReplies.js';
import { startInputPresentation, projectInputPresentation, reconcilePendingPresentation } from '../src/utils/inputPresentation.mjs';
import { isRunAlreadyActiveError } from '../src/utils/activeRunFollow.js';

const require = createRequire(import.meta.url);
const babel = require('@babel/core');
const jsxPlugin = require('@babel/plugin-transform-react-jsx');
const parser = require('@babel/parser');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function stripImportsAndExports(relPath) {
  const src = readFileSync(resolve(root, relPath), 'utf8');
  const ast = parser.parse(src, { sourceType: 'module', plugins: ['jsx'] });
  const importNames = new Set();
  const cuts = [];
  let defaultExportName = null;
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers) importNames.add(spec.local.name);
      cuts.push([node.start, node.end, '']);
    } else if (node.type === 'ExportDefaultDeclaration') {
      const decl = node.declaration;
      if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
        defaultExportName = decl.id.name;
        cuts.push([node.start, decl.start, '']);
      } else {
        defaultExportName = '__DEFAULT_EXPORT__';
        cuts.push([node.start, decl.start, 'const __DEFAULT_EXPORT__ = ']);
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) cuts.push([node.start, node.declaration.start, '']);
      else cuts.push([node.start, node.end, '']);
    }
  }
  cuts.sort((a, b) => b[0] - a[0]);
  let out = src;
  for (const [start, end, rep] of cuts) out = out.slice(0, start) + rep + out.slice(end);
  return { code: out, importNames: [...importNames], defaultExportName };
}

function compileModule(relPath, scope, extraTail = '') {
  const { code: stripped, defaultExportName } = stripImportsAndExports(relPath);
  const tail = extraTail || (defaultExportName ? `\nmodule.exports = ${defaultExportName};` : '');
  const { code } = babel.transformSync(`${stripped}${tail}`, {
    configFile: false,
    babelrc: false,
    plugins: [[jsxPlugin, { pragma: 'h', pragmaFrag: 'Fragment' }]],
  });
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, ...scope }, { filename: relPath });
  return mod.exports;
}

/**
 * Recursive React-compatible functional component renderer supporting stateful
 * hooks across nested components (ChatConversationPanel -> ProtectedReplyThread,
 * ReplyRecommendations, DesktopChatComposerPill) without needing jsdom.
 */
function createTreeRenderer() {
  const instances = new Map();
  let currentInst = null;
  let rootElement = null;
  let renderedTree = null;
  let scheduled = false;
  const pendingEffects = [];

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  }

  let isFlushing = false;
  let needsRerender = false;

  function flushEffects() {
    let guard = 0;
    while (pendingEffects.length) {
      if (++guard > 200) throw new Error('Effect flush loop exceeded 200 iterations');
      const { inst, idx } = pendingEffects.shift();
      const slot = inst.effects[idx];
      if (!slot || !slot.dirty) continue;
      slot.dirty = false;
      if (typeof slot.cleanup === 'function') {
        try { slot.cleanup(); } catch { /* ignore */ }
      }
      slot.cleanup = slot.fn();
    }
  }

  function renderNode(node, path, seen) {
    if (node == null || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.flatMap((c, i) => renderNode(c, `${path}.${i}`, seen));
    if (typeof node !== 'object') return node;
    const { tag, props = {}, children = [] } = node;
    if (tag === 'Fragment') {
      return { tag: 'Fragment', props, children: children.flatMap((c, i) => renderNode(c, `${path}.f${i}`, seen)) };
    }
    if (typeof tag === 'function') {
      const key = props.key != null ? `${path}:${tag.name || 'fn'}#${props.key}` : `${path}:${tag.name || 'fn'}`;
      seen.add(key);
      let inst = instances.get(key);
      if (!inst || inst.fn !== tag) {
        if (inst) unmountInstance(inst);
        inst = { key, fn: tag, states: [], refs: [], memos: [], effects: [] };
        instances.set(key, inst);
      }
      inst.stateIdx = 0;
      inst.refIdx = 0;
      inst.memoIdx = 0;
      inst.effectIdx = 0;
      const prevInst = currentInst;
      currentInst = inst;
      let out;
      try {
        out = tag({ ...props, children });
      } finally {
        currentInst = prevInst;
      }
      return renderNode(out, key, seen);
    }
    if (tag && typeof tag === 'object' && typeof tag.Provider === 'function') {
      return renderNode(children, `${path}.ctx`, seen);
    }
    return {
      tag,
      props,
      children: children.flatMap((c, i) => renderNode(c, `${path}.${i}`, seen)),
    };
  }

  function unmountInstance(inst) {
    for (const slot of inst.effects) {
      if (typeof slot?.cleanup === 'function') {
        try { slot.cleanup(); } catch { /* ignore */ }
      }
    }
    inst.effects = [];
  }

  function rerender() {
    if (isFlushing) {
      needsRerender = true;
      return renderedTree;
    }
    isFlushing = true;
    let passes = 0;
    try {
      do {
        if (++passes > 50) throw new Error('Render loop exceeded 50 passes');
        needsRerender = false;
        scheduled = false;
        const seen = new Set();
        renderedTree = renderNode(rootElement, 'root', seen);
        for (const [k, inst] of [...instances.entries()]) {
          if (!seen.has(k)) {
            unmountInstance(inst);
            instances.delete(k);
          }
        }
        flushEffects();
      } while (needsRerender);
    } finally {
      isFlushing = false;
    }
    return renderedTree;
  }

  function scheduleRerender() {
    if (isFlushing) {
      needsRerender = true;
      return;
    }
    if (scheduled) return;
    scheduled = true;
    rerender();
  }

  const hooks = {
    h: (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) }),
    Fragment: 'Fragment',
    memo: fn => fn,
    flushSync: fn => fn(),
    useState(initial) {
      const inst = currentInst;
      const idx = inst.stateIdx++;
      if (!(idx in inst.states)) {
        const value = typeof initial === 'function' ? initial() : initial;
        const setState = updater => {
          const prev = inst.states[idx].value;
          const next = typeof updater === 'function' ? updater(prev) : updater;
          if (!Object.is(prev, next)) {
            inst.states[idx].value = next;
            scheduleRerender();
          }
        };
        inst.states[idx] = { value, setState };
      }
      return [inst.states[idx].value, inst.states[idx].setState];
    },
    useRef(initial) {
      const inst = currentInst;
      const idx = inst.refIdx++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: initial };
      return inst.refs[idx];
    },
    useMemo(factory, deps) {
      const inst = currentInst;
      const idx = inst.memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.memos[idx] = { value, deps };
        return value;
      }
      return prev.value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const inst = currentInst;
      const idx = inst.effectIdx++;
      const prev = inst.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effects[idx] = { fn, deps, cleanup: prev?.cleanup, dirty: true };
        pendingEffects.push({ inst, idx });
      }
    },
    useLayoutEffect(fn, deps) {
      hooks.useEffect(fn, deps);
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, force] = hooks.useState(0);
      hooks.useEffect(() => subscribe?.(() => force(n => n + 1)), [subscribe]);
      return getSnapshot();
    },
  };
  hooks.React = { ...hooks, createElement: hooks.h };

  return {
    hooks,
    mount(el) {
      rootElement = el;
      return rerender();
    },
    update(el) {
      rootElement = el;
      return rerender();
    },
    tree: () => renderedTree,
    unmount() {
      for (const inst of instances.values()) unmountInstance(inst);
      instances.clear();
      renderedTree = null;
    },
  };
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findNodes(child, predicate, out);
  }
  return out;
}

function installBrowserGlobals() {
  const makeBus = () => {
    const map = new Map();
    return {
      addEventListener(name, cb) {
        if (!map.has(name)) map.set(name, new Set());
        map.get(name).add(cb);
      },
      removeEventListener(name, cb) {
        map.get(name)?.delete(cb);
      },
      dispatchEvent(event) {
        for (const cb of [...(map.get(event.type) || [])]) cb(event);
      },
    };
  };
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
  };
  const storage = new Map();
  const doc = {
    ...makeBus(),
    visibilityState: 'visible',
    body: {},
    documentElement: {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    ...makeBus(),
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    alert: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, platform: 'Linux' }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'CustomEvent', {
    value: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    configurable: true,
    writable: true,
  });
  return {
    win,
    doc,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
      }
    },
  };
}

function mountRealChatConversationPanel({
  snapshotResponder,
  streamResponder,
  enqueueResponder,
  dictationControl,
}) {
  const renderer = createTreeRenderer();
  const noop = () => {};
  const ctxStub = () => {
    const Provider = ({ children }) => children;
    return { Provider };
  };
  let latestMessages = [];
  const ChatConversationMessagesStub = props => {
    latestMessages = props.messages || [];
    return renderer.hooks.h('div', { 'data-testid': 'messages' });
  };
  const passthroughComp = ({ children }) => ({ tag: 'div', props: {}, children: children || [] });

  // Live composer state driven through the real DesktopChatComposerPill props wired by ChatConversationPanel!
  let composerText = '';
  let latestComposerProps = null;
  const composerHandle = {
    getText: () => composerText,
    isEmpty: () => composerText.trim().length === 0,
    setPlainText(next) {
      composerText = String(next ?? '');
      latestComposerProps?.onComposerChange?.({
        document: [{ type: 'paragraph', children: [{ text: composerText }] }],
        text: composerText,
        isEmpty: composerText.trim().length === 0,
        pendingRefCount: 0,
        refKeys: [],
        skillSlug: null,
        isComposing: false,
      });
    },
    clear() {
      composerHandle.setPlainText('');
    },
    focus: noop,
    hasPendingRefs: () => false,
    getRefKeys: () => [],
    getSkillSlug: () => null,
    isComposing: () => false,
    setDocument: noop,
    insertText: noop,
    getDocument: () => [{ type: 'paragraph', children: [{ text: composerText }] }],
  };

  function DesktopChatComposerPillStub(props) {
    latestComposerProps = props;
    if (props.composerRef) props.composerRef.current = composerHandle;
    return renderer.hooks.h('div', { 'data-testid': 'composer-pill', recommendationPreview: props.recommendationPreview });
  }

  const ProtectedReplyThread = compileModule('src/components/ProtectedReplyThread.jsx', {
    ...renderer.hooks,
    watchProtectedReplies,
    console,
    setTimeout,
    clearTimeout,
    Date,
    AbortController,
  });
  const ReplyRecommendations = compileModule('src/components/ReplyRecommendations.jsx', {
    ...renderer.hooks,
  });
  const createAssistantChatStreamSession = compileModule('src/lib/createAssistantChatStreamSession.js', {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    applyToolResultPatchToBlocks: blocks => blocks,
    mergeDocumentBlocks: blocks => blocks || [],
    parseToolArgsPartial: () => ({}),
    parseDocumentBlocksFromToolResult: () => [],
    markFirstStreamChunk: noop,
    markStreamDone: noop,
    recordServerStepTimings: noop,
    recordServerStepTimingsFinal: noop,
  }, '\nmodule.exports = createAssistantChatStreamSession;');

  const streamCalls = [];
  const enqueueCalls = [];
  const protectedReplyCalls = [];

  const { importNames } = stripImportsAndExports('src/components/ChatConversationPanel.jsx');
  const stubDefaults = {};
  for (const name of importNames) {
    if (/^[A-Z]/.test(name) && !name.endsWith('_PX') && !name.endsWith('_TEXT') && !name.endsWith('_MODE') && !name.endsWith('_KEY') && !name.endsWith('_KEYS') && !name.endsWith('_MESSAGE') && !name.endsWith('_EVENT') && !name.endsWith('_MAX')) {
      stubDefaults[name] = name.endsWith('Context') ? ctxStub() : passthroughComp;
    } else {
      stubDefaults[name] = noop;
    }
  }

  const EMPTY_ARR = [];
  const STUB_CTX_USAGE = {
    snapshot: null,
    acceptGet: noop,
    acceptEvent: noop,
    history: noop,
    finish: noop,
    reset: noop,
  };
  const STUB_THINKING = [null, noop, noop];
  const STUB_ATTACHMENTS = {
    pendingAttachments: EMPTY_ARR,
    addImageFiles: noop,
    handleRemoveAttachment: noop,
    clearPendingAttachments: noop,
    removePendingAttachmentsByIds: noop,
    restorePendingAttachments: noop,
  };
  const STUB_REFS = {};
  const STUB_REMOTE_MIC = new Proxy({ getActiveComposer: () => null }, {
    get: (target, prop) => (prop in target ? target[prop] : noop),
  });
  const STUB_DEVICES = { devices: EMPTY_ARR, loading: false, refresh: noop };
  const STUB_EMPTY_OBJ = {};

  const panelScope = {
    ...stubDefaults,
    ...renderer.hooks,
    console,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    AbortController,
    URL,
    CustomEvent: globalThis.CustomEvent,
    structuredClone,
    // REAL modules under test:
    ChatConversationMessages: ChatConversationMessagesStub,
    ProtectedReplyThread,
    ReplyRecommendations,
    DesktopChatComposerPill: DesktopChatComposerPillStub,
    buildTabRecommendationSelection,
    finishDictationBeforeRecommendationSend,
    resolveComposerProtectedAdoption,
    resolveRecommendationMatch,
    selectActiveRecommendations,
    shouldClearUnadoptedPreviewOnUnlink,
    startInputPresentation,
    projectInputPresentation,
    reconcilePendingPresentation,
    isRunAlreadyActiveError,
    prependConversationResumeSuggestion: (resumeText, options) => {
      if (!resumeText) return options;
      if (!options?.length) return [resumeText];
      return options.includes(resumeText) ? options : [resumeText, ...options];
    },
    createAssistantChatStreamSession,
    useLocalDictation: () => dictationControl.current,
    useReplyRecommendations: () => null,
    useContextUsage: () => STUB_CTX_USAGE,
    useThinkingStrength: () => STUB_THINKING,
    useChatImageAttachments: () => STUB_ATTACHMENTS,
    useComposerReferences: () => STUB_REFS,
    useConversationReferencePaste: noop,
    useRemoteMicRegistry: () => STUB_REMOTE_MIC,
    useCocoderDeviceList: () => STUB_DEVICES,
    subscribeAppForeground: () => noop,
    getForegroundEpoch: () => 0,
    subscribeResumeInbox: () => noop,
    resumeInboxEvidence: () => 0,
    conversationResumeSuggestion: () => null,
    latestConversationInstant: () => null,
    globalVoiceAudio: { stopPlayback: noop, subscribe: () => noop, registerAudioSaved: () => noop },
    mergeDocumentBlocks: blocks => blocks || EMPTY_ARR,
    reconcileInjections: (a, b) => [...(a || EMPTY_ARR), ...(b || EMPTY_ARR)],
    injectionBlocks: () => EMPTY_ARR,
    mergeDeliveredInput: (prev, msg) => [...prev, msg],
    rawMessagesToLocal: msgs => msgs || EMPTY_ARR,
    getReadyAttachmentsForSend: () => EMPTY_ARR,
    getQueueableImageAttachments: () => EMPTY_ARR,
    buildChatOutboundMessage: text => text,
    isComposerDraftEmpty: () => true,
    createComposerDraft: () => STUB_EMPTY_OBJ,
    restoreComposerDraft: () => STUB_EMPTY_OBJ,
    readChatLayoutMap: () => STUB_EMPTY_OBJ,
    normalizeCowriterLayoutFromSaved: () => null,
    normalizeCocoderLayout: () => null,
    readCowriterDocPaneWidthFromStorage: () => 520,
    readCowriterFlowbasePaneWidthFromStorage: () => 520,
    readCowriterXwidePaneWidthFromStorage: () => 520,
    readCowriterChatContentMaxWidthFromStorage: () => 800,
    effectiveCowriterPaneWidthPx: () => 520,
    clampCowriterChatContentMaxWidthPx: x => x || 800,
    maxCowriterChatContentWidthForMainPx: () => 800,
    readCowriterChromeTextPreset: () => 'default',
    lsGet: (_k, d) => d,
    lsSubscribe: () => noop,
    LS_KEYS: {},
    registerActiveUrlOpener: () => noop,
    resolveCompletedAtByAssistantIdx: () => ({}),
    resolveContextCompressDividerPlacement: () => null,
    manualCompactionStatusForUi: () => null,
    readManualCompactionCapability: () => ({ supported: false }),
    contextUsageMeter: () => null,
    formatAgentDisplayLabel: id => id || 'Flops',
    hasConversationAgentMessages: () => false,
    userMessageRegenDisabledConversationPanel: () => false,
    composerPerfDebug: new Proxy({}, { get: () => noop }),
    withTimeout: p => p,
    streamChatV2SubscribeLoop: async (runtimeBaseUrl, init, onEvent, signal) => {
      streamCalls.push({
        runtimeBaseUrl,
        init: {
          conversation_id: init?.conversation_id,
          initialPayload: init?.initialPayload ? JSON.parse(JSON.stringify(init.initialPayload)) : null,
        },
      });
      return streamResponder(init, onEvent, signal);
    },
  };

  const ChatConversationPanel = compileModule('src/components/ChatConversationPanel.jsx', panelScope);

  const serverMessages = [
    { role: 'user', content: 'hi', _msg_id: 'm0' },
    { role: 'assistant', content: 'hello', _msg_id: 'm1', run_id: 'run-panel-1' },
  ];

  const coreApi = {
    runtimeBaseUrl: 'http://127.0.0.1:19999',
    protectedReply: async req => {
      protectedReplyCalls.push({ ...req });
      return snapshotResponder(req);
    },
    enqueueSendQueue: async payload => {
      enqueueCalls.push(structuredClone(payload));
      return enqueueResponder ? enqueueResponder(payload) : { ok: true, id: payload.client_msg_id };
    },
    getConversation: async () => ({
      conversation: {
        id: 'conv-panel-1',
        encrypted: false,
        bound_agent_id: 'agent-enc',
        messages: [...serverMessages],
      },
    }),
    getSendQueue: async () => ({ protocol: 2, items: [] }),
    loadComposerDraft: async () => null,
    saveComposerDraft: async () => ({ ok: true }),
    deleteComposerDraft: async () => ({ ok: true }),
    getManualCompactionStatus: async () => ({}),
  };

  const baseProps = {
    panelId: 'conv-panel-1',
    isActive: true,
    session: {
      server_base_url: 'https://srv',
      user_id: 'acct-panel',
      access_token: 'tok',
      device_id: 'dev-panel',
    },
    coreApi,
    getServerBaseUrl: () => 'https://srv',
    getAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
    boundAgentId: 'agent-enc',
    onError: noop,
    onStreamingChange: noop,
    onConversationMetaUpdate: noop,
    disableLeftPane: true,
  };

  renderer.mount(renderer.hooks.h(ChatConversationPanel, baseProps));

  return {
    renderer,
    composerHandle,
    serverMessages,
    getComposerProps: () => latestComposerProps,
    getMessages: () => latestMessages,
    streamCalls,
    enqueueCalls,
    protectedReplyCalls,
    rerenderProps: patch => renderer.update(renderer.hooks.h(ChatConversationPanel, { ...baseProps, ...patch })),
    unmount: () => renderer.unmount(),
  };
}

test('Real mounted ChatConversationPanel: click sends adoption scope + stops dictation, double-click deduplicates, Tab->edit->expiry preserves user input without stale scope, loading blocks unedited preview from enqueueSendQueue, 409 cleans up, network drop retries with same client_msg_id', async () => {
  const env = installBrowserGlobals();
  const scope = {
    account_id: 'acct-panel',
    conversation_id: 'conv-panel-1',
    agent_id: 'agent-enc',
    binding_revision: 'bind-1',
    agent_key_revision: 'key-1',
    source_run_id: 'run-panel-1',
    source_message_id: 'm1',
    source_message_version: 0,
  };
  let currentSnapshot = {
    eligible: true,
    offer: {
      scope,
      options_id: 'run-panel-1',
      expires_at: Date.now() / 1000 + 300,
      options: ['帮我核对配置', '继续'],
    },
    messages: [
      { turn_id: 'legacy-1', role: 'user', text: '旧受保护问题' },
      { turn_id: 'legacy-1', role: 'assistant', text: '旧受保护回答' },
    ],
  };

  const dictationEvents = [];
  const dictationControl = {
    current: {
      dictationState: 'recording',
      locked: false,
      flushDictationForSend: () => dictationEvents.push('flush'),
      cancelLocalDictation: () => dictationEvents.push('cancel'),
    },
  };

  let nextStreamHandler = async (init, onEvent) => {
    onEvent({ type: 'input_accepted', protocol: 2, receipt: { client_msg_id: init.initialPayload.client_msg_id } });
    onEvent({ content: 'ok', done: true });
  };

  const panel = mountRealChatConversationPanel({
    snapshotResponder: async () => currentSnapshot,
    streamResponder: (init, onEvent, signal) => nextStreamHandler(init, onEvent, signal),
    dictationControl,
  });

  const emitReplyUpdate = () => env.win.dispatchEvent(
    new CustomEvent('flopsReplyUpdate', { detail: { conversationId: 'conv-panel-1', protected: true } }),
  );
  const recordServerTurn = (init, onEvent, replyText) => {
    const mid = init.initialPayload.client_msg_id;
    onEvent({
      type: 'send_queue_trigger',
      content: init.initialPayload.message,
      metadata: { client_msg_id: mid },
    });
    panel.serverMessages.push(
      { role: 'user', content: init.initialPayload.message, _msg_id: `u-${mid}`, metadata: { client_msg_id: mid } },
      { role: 'assistant', content: replyText, _msg_id: `a-${mid}`, run_id: `run-${mid}` },
    );
  };

  try {
    // Allow boot hydrate + ProtectedReplyThread 40ms debounce snapshot load to settle.
    await new Promise(r => setTimeout(r, 120));

    // 1. Historical sealed turns render inside real ProtectedReplyThread with read-only notice.
    const sections = findNodes(panel.renderer.tree(), n => n.tag === 'section' && n.props['aria-label'] === '受保护的对话内容');
    assert.equal(sections.length, 1);
    const sectionTexts = findNodes(sections[0], n => n.tag === 'p').map(p => p.children[0]);
    assert.equal(sectionTexts[0], '历史受保护续聊（仅只读展示，不进入后续普通对话上下文）');
    assert.deepEqual(sectionTexts.slice(1), ['旧受保护问题', '旧受保护回答']);

    // 2. Real ReplyRecommendations renders both protected options inside ChatConversationPanel.
    const recButtons = () => findNodes(panel.renderer.tree(), n => n.tag === 'button' && n.props.className === 'reply-recommendations__option');
    assert.equal(recButtons().length, 2);

    // 3. Real rapid double-click while unlocked dictation is active:
    //    - stops dictation via cancelLocalDictation
    //    - sends ONLY ONCE with protected_recommendation_adoption (never protectedReply submit)
    let releaseFirstStream;
    nextStreamHandler = async (init, onEvent) => {
      onEvent({ type: 'input_accepted', protocol: 2, receipt: { client_msg_id: init.initialPayload.client_msg_id } });
      await new Promise(r => { releaseFirstStream = r; });
      recordServerTurn(init, onEvent, 'done');
      onEvent({ content: 'done', done: true });
    };
    const [firstBtn] = recButtons();
    firstBtn.props.onClick();
    firstBtn.props.onClick(); // rapid double-click!
    assert.deepEqual(dictationEvents, ['cancel']);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(panel.streamCalls.length, 1);
    assert.equal(panel.streamCalls[0].init.initialPayload.message, '帮我核对配置');
    assert.deepEqual(panel.streamCalls[0].init.initialPayload.protected_recommendation_adoption, {
      scope,
      options_id: 'run-panel-1',
    });
    assert.equal(panel.protectedReplyCalls.some(c => c.operation === 'submit'), false);
    releaseFirstStream();
    await new Promise(r => setTimeout(r, 40));

    // 4. Refresh with a new offer; test locked dictation + click calls flushDictationForSend.
    const scope2 = { ...scope, source_run_id: 'run-panel-2', source_message_id: 'm2' };
    currentSnapshot = {
      eligible: true,
      offer: { scope: scope2, options_id: 'run-panel-2', expires_at: Date.now() / 1000 + 300, options: ['帮我核对配置', '继续'] },
      messages: [],
    };
    dictationControl.current = {
      dictationState: 'recording',
      locked: true,
      flushDictationForSend: () => dictationEvents.push('flush'),
      cancelLocalDictation: () => dictationEvents.push('cancel'),
    };
    emitReplyUpdate();
    await new Promise(r => setTimeout(r, 90));
    assert.equal(recButtons().length, 2, `prCalls=${panel.protectedReplyCalls.length} loading=${panel.getComposerProps().loading} msgs=${JSON.stringify(panel.getMessages())}`);
    nextStreamHandler = async (init, onEvent) => {
      onEvent({ type: 'input_accepted', protocol: 2, receipt: { client_msg_id: init.initialPayload.client_msg_id } });
      recordServerTurn(init, onEvent, 'ok2');
      onEvent({ content: 'ok2', done: true });
    };
    recButtons()[1].props.onClick();
    assert.deepEqual(dictationEvents, ['cancel', 'flush']);
    assert.equal(panel.streamCalls.length, 2);
    assert.equal(panel.streamCalls[1].init.initialPayload.message, '继续');
    assert.deepEqual(panel.streamCalls[1].init.initialPayload.protected_recommendation_adoption, {
      scope: scope2,
      options_id: 'run-panel-2',
    });
    await new Promise(r => setTimeout(r, 40));

    // 5. CRITICAL REGRESSION: Tab -> Edit into user's own question -> Original offer expires/revokes -> Submit!
    //    User's edited text MUST NOT be cleared AND MUST send as ordinary text WITHOUT stale protected_recommendation_adoption!
    const scope3 = { ...scope, source_run_id: 'run-panel-3', source_message_id: 'm3' };
    currentSnapshot = {
      eligible: true,
      offer: { scope: scope3, options_id: 'run-panel-3', expires_at: Date.now() / 1000 + 300, options: ['帮我核对配置', '继续'] },
      messages: [],
    };
    emitReplyUpdate();
    await new Promise(r => setTimeout(r, 90));
    assert.equal(recButtons().length, 2);

    // Press Tab via real onComposerKeyDown wired on DesktopChatComposerPill.
    let tabPrevented = false;
    panel.getComposerProps().onComposerKeyDown({
      key: 'Tab',
      preventDefault: () => { tabPrevented = true; },
    });
    assert.equal(tabPrevented, true);
    assert.equal(panel.composerHandle.getText(), '帮我核对配置');
    assert.equal(panel.getComposerProps().recommendationPreview, true);

    // User edits the Tab-populated text into their own question!
    panel.composerHandle.setPlainText('帮我核对配置，顺便查一下昨天的报错日志');
    assert.equal(panel.getComposerProps().recommendationPreview, false);

    // Original offer is now revoked/expired (visibility hide + empty snapshot).
    currentSnapshot = {};
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    env.doc.visibilityState = 'visible';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    await new Promise(r => setTimeout(r, 90));

    // User's edited text is STILL intact in composer!
    assert.equal(panel.composerHandle.getText(), '帮我核对配置，顺便查一下昨天的报错日志');
    // Submit via real onSubmit: MUST NOT carry stale protected_recommendation_adoption!
    panel.getComposerProps().onSubmit();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(panel.streamCalls.length, 3);
    assert.equal(panel.streamCalls[2].init.initialPayload.message, '帮我核对配置，顺便查一下昨天的报错日志');
    assert.equal('protected_recommendation_adoption' in panel.streamCalls[2].init.initialPayload, false);

    // 6. Unedited Tab preview -> Enter -> Server returns 409 Revoked -> cleans up directInputs, no retry button, no enqueueSendQueue!
    const scope4 = { ...scope, source_run_id: 'run-panel-4', source_message_id: 'm4' };
    currentSnapshot = {
      eligible: true,
      offer: { scope: scope4, options_id: 'run-panel-4', expires_at: Date.now() / 1000 + 300, options: ['保密推荐预览'] },
      messages: [],
    };
    emitReplyUpdate();
    await new Promise(r => setTimeout(r, 90));
    panel.getComposerProps().onComposerKeyDown({ key: 'Tab', preventDefault: () => {} });
    assert.equal(panel.composerHandle.getText(), '保密推荐预览');

    nextStreamHandler = async (_init, onEvent) => {
      onEvent({ error: 'Protected recommendation is no longer authorized', error_status: 409, done: true });
    };
    panel.getComposerProps().onSubmit();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(panel.streamCalls.length, 4);
    assert.deepEqual(panel.streamCalls[3].init.initialPayload.protected_recommendation_adoption, {
      scope: scope4,
      options_id: 'run-panel-4',
    });
    // Rejected 409 protected adoption MUST NOT fall back to enqueueSendQueue and MUST NOT show a retry button.
    assert.equal(panel.enqueueCalls.length, 0);
    const retryBtnsAfter409 = findNodes(panel.renderer.tree(), n => n.tag === 'button' && n.children.includes('发送未确认，重试'));
    assert.equal(retryBtnsAfter409.length, 0);

    // 7. Network drop before input_accepted -> Retry button renders and preserves exact client_msg_id + adoption scope!
    const scope5 = { ...scope, source_run_id: 'run-panel-5', source_message_id: 'm5' };
    currentSnapshot = {
      eligible: true,
      offer: { scope: scope5, options_id: 'run-panel-5', expires_at: Date.now() / 1000 + 300, options: ['网络重试推荐'] },
      messages: [],
    };
    emitReplyUpdate();
    await new Promise(r => setTimeout(r, 90));
    nextStreamHandler = async () => {
      throw new Error('Failed to fetch');
    };
    recButtons()[0].props.onClick();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(panel.streamCalls.length, 5);
    const firstAttemptPayload = panel.streamCalls[4].init.initialPayload;
    const retryBtns = findNodes(panel.renderer.tree(), n => n.tag === 'button' && n.children.includes('发送未确认，重试'));
    assert.equal(retryBtns.length, 1);

    // Click Retry button -> re-sends SAME client_msg_id and SAME protected_recommendation_adoption.
    nextStreamHandler = async (init, onEvent) => {
      onEvent({ type: 'input_accepted', protocol: 2, receipt: { client_msg_id: init.initialPayload.client_msg_id } });
      recordServerTurn(init, onEvent, 'recovered');
      onEvent({ content: 'recovered', done: true });
    };
    retryBtns[0].props.onClick();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(panel.streamCalls.length, 6);
    assert.equal(panel.streamCalls[5].init.initialPayload.client_msg_id, firstAttemptPayload.client_msg_id);
    assert.deepEqual(
      panel.streamCalls[5].init.initialPayload.protected_recommendation_adoption,
      firstAttemptPayload.protected_recommendation_adoption,
    );

    // 8. Manual typing/dictation matching a protected option is NEVER wiped on revocation and sends WITHOUT adoption scope!
    const scope6 = { ...scope, source_run_id: 'run-panel-6', source_message_id: 'm6' };
    currentSnapshot = {
      eligible: true,
      offer: { scope: scope6, options_id: 'run-panel-6', expires_at: Date.now() / 1000 + 300, options: ['继续'] },
      messages: [],
    };
    emitReplyUpdate();
    await new Promise(r => setTimeout(r, 90));
    panel.composerHandle.setPlainText('继续'); // user typed/dictated directly (no Tab/click)
    currentSnapshot = {};
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(panel.composerHandle.getText(), '继续'); // NOT wiped!
    panel.getComposerProps().onSubmit();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(panel.streamCalls.length, 7);
    assert.equal(panel.streamCalls[6].init.initialPayload.message, '继续');
    assert.equal('protected_recommendation_adoption' in panel.streamCalls[6].init.initialPayload, false);

    // 9. CRITICAL REGRESSION: loading + unedited Tab preview NEVER calls enqueueSendQueue (clears preview instead)!
    env.doc.visibilityState = 'visible';
    const scope7 = { ...scope, source_run_id: 'run-panel-7', source_message_id: 'm7' };
    currentSnapshot = {
      eligible: true,
      offer: { scope: scope7, options_id: 'run-panel-7', expires_at: Date.now() / 1000 + 300, options: ['加载中绝不入队'] },
      messages: [],
    };
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    await new Promise(r => setTimeout(r, 90));
    panel.getComposerProps().onComposerKeyDown({ key: 'Tab', preventDefault: () => {} });
    assert.equal(panel.composerHandle.getText(), '加载中绝不入队');
    // Start a run via widget-echo override while unedited Tab preview sits in composer, then submit while loading=true:
    let releaseBg;
    nextStreamHandler = async (init, onEvent) => {
      onEvent({ type: 'input_accepted', protocol: 2, receipt: { client_msg_id: init.initialPayload.client_msg_id } });
      await new Promise(r => { releaseBg = r; });
      recordServerTurn(init, onEvent, 'done');
      onEvent({ content: 'done', done: true });
    };
    env.win.dispatchEvent(new CustomEvent('flops:widget-echo', {
      detail: { conversationId: 'conv-panel-1', text: 'widget trigger' },
    }));
    panel.getComposerProps().onSubmit();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(panel.enqueueCalls.length, 0);
    assert.equal(panel.composerHandle.getText(), '');
    // Conversely, ordinary typed text while loading=true MUST still queue normally via enqueueSendQueue!
    panel.composerHandle.setPlainText('运行中我手打的普通排队消息');
    panel.getComposerProps().onSubmit();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(panel.enqueueCalls.length, 1);
    assert.equal(panel.enqueueCalls[0].message, '运行中我手打的普通排队消息');
    releaseBg?.();
    await new Promise(r => setTimeout(r, 20));
  } finally {
    panel.unmount();
    env.restore();
  }
});
