import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import * as directSubagentMod from '../src/flops-chat-ui/directSubagent.js';
import {
  buildTabRecommendationSelection,
  finishDictationBeforeRecommendationSend,
  isEditableRecommendationPreview,
  resolveComposerProtectedAdoption,
  resolveRecommendationMatch,
  selectActiveRecommendations,
  shouldClearUnadoptedPreviewOnUnlink,
} from '../src/lib/replyRecommendationsState.js';
import {
  IDLE_DRAFT_CONTINUATION,
  appendContinuationToSlateDocument,
  beginDraftContinuationLoading,
  buildContinuationDraftContext,
  computeDraftSignature,
  cycleDraftContinuation,
  reconcileDraftContinuationOnUserEdit,
  resolveDraftContinuationSuccess,
  resolveEffectiveRecommendationDisplay,
  revertDraftContinuationPreview,
  shouldRevertContinuationOnRevoke,
  shouldSuppressDraftPersistForContinuation,
} from '../src/lib/draftContinuationState.js';
import { createReplyRecommendationsScrollController } from '../src/lib/replyRecommendationsScrollState.js';
import {
  conversationResumeSuggestion,
  latestConversationInstant,
  resolveReplySuggestionOptions,
} from '../src/lib/conversationResumeSuggestion.js';
import {
  resumeInboxEvidence,
  subscribeResumeInbox,
} from '../src/lib/conversationResumeInbox.js';
import { startInputPresentation, projectInputPresentation, reconcilePendingPresentation } from '../src/utils/inputPresentation.mjs';
import { chatStreamRunId, classifyActiveRun, isRunAlreadyActiveError } from '../src/utils/activeRunFollow.js';
import {
  DEFAULT_MID_GEN_SEND_MODE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  composerInterjectionKeyAction,
  resolveMidGenerationEnterAction,
  resolveMidGenerationPrimaryAction,
} from '../src/utils/composerInterjectionShortcut.mjs';
import { createComposerDraft, isComposerDraftEmpty, restoreComposerDraft } from '../src/utils/composerDraft.js';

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

function createTreeRenderer() {
  const instances = new Map();
  let currentInst = null;
  let rootElement = null;
  let renderedTree = null;
  let scheduled = false;
  const pendingEffects = [];
  let isFlushing = false;
  let needsRerender = false;

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  }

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

  function unmountInstance(inst) {
    for (const slot of inst.effects) {
      if (typeof slot?.cleanup === 'function') {
        try { slot.cleanup(); } catch { /* ignore */ }
      }
    }
    inst.effects = [];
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
    return { tag, props, children: children.flatMap((c, i) => renderNode(c, `${path}.${i}`, seen)) };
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
      const slot = inst.memos[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        inst.memos[idx] = { value, deps };
        return value;
      }
      return slot.value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const inst = currentInst;
      const idx = inst.effectIdx++;
      const slot = inst.effects[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const nextSlot = { fn, deps, cleanup: slot?.cleanup, dirty: true };
        inst.effects[idx] = nextSlot;
        pendingEffects.push({ inst, idx });
      }
    },
    useLayoutEffect(fn, deps) {
      return hooks.useEffect(fn, deps);
    },
    useContext(ctx) {
      return ctx?._defaultValue;
    },
    createContext(val) {
      return { _defaultValue: val, Provider: ({ children }) => children };
    },
    forwardRef(fn) {
      return fn;
    },
  };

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
    unmount() {
      for (const inst of instances.values()) unmountInstance(inst);
      instances.clear();
    },
  };
}

function installBrowserGlobals() {
  const storage = new Map();
  const listeners = new Map();
  const fakeWindow = {
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t).add(fn);
    },
    removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    innerWidth: 1200,
    innerHeight: 800,
    location: { href: 'http://127.0.0.1/' },
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
  };
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
  };
  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.localStorage = fakeWindow.localStorage;
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
}

const flushAsync = () => new Promise(r => setTimeout(r, 35));

function mountRealPanel({
  initialMessages,
  streamResponder,
  enqueueResponder,
  devicesList,
  ordinaryRecommendations = null,
}) {
  installBrowserGlobals();
  const noop = () => {};
  const passthroughComp = ({ children }) => children || null;
  const ctxStub = () => ({ _defaultValue: {}, Provider: passthroughComp });
  const renderer = createTreeRenderer();

  let latestComposerProps = null;
  let latestMessages = [];
  const allSeenErrorMessages = [];
  let latestSendQueue = [];
  let composerText = '';
  let composerPill = null;
  let composerCaret = 0;

  const emitComposer = () => {
    latestComposerProps?.onComposerChange?.({
      text: composerPill ? composerText : composerText,
      document: [{ type: 'paragraph', children: [{ text: composerText }] }],
      directSubagentPill: composerPill,
      directSubagentPrompt: composerPill ? composerText : '',
      firstParagraphCaretOffset: composerCaret,
      refKeys: [],
      isEmpty: !composerPill && !composerText,
    });
  };

  const composerHandle = {
    getText: () => composerText,
    getDirectSubagentPill: () => composerPill,
    getDirectSubagentPrompt: () => (composerPill ? composerText : ''),
    isEmpty: () => !composerPill && !composerText,
    isCaretAtEnd: () => composerCaret === composerText.length,
    setPlainText(next, caret = null) {
      composerPill = null;
      composerText = String(next ?? '');
      composerCaret = typeof caret === 'number' ? caret : composerText.length;
      emitComposer();
    },
    setPromptAfterPill(next, caret = null) {
      composerText = String(next ?? '');
      composerCaret = typeof caret === 'number' ? caret : composerText.length;
      emitComposer();
    },
    setTextWithFirstParagraphCaret(next, caretOffset) {
      composerHandle.setPlainText(next, caretOffset);
    },
    replaceFirstParagraphRange(start, end, replacement) {
      const next = composerText.slice(0, start) + replacement + composerText.slice(end);
      composerText = next;
      composerCaret = start + replacement.length;
      emitComposer();
    },
    collapsePrefixToDirectSubagentPill(prefixEndOffset, pillData, opts = {}) {
      const hadPill = Boolean(composerPill);
      composerPill = pillData ? { ...pillData } : null;
      if (opts?.replacePillOnly) {
        // Keep existing text & caret
      } else if (typeof opts?.prependToExistingPrompt === 'string') {
        const prefix = opts.prependToExistingPrompt;
        if (hadPill && composerText) {
          composerText = prefix + composerText;
        } else if (typeof opts.fallbackPromptText === 'string') {
          composerText = opts.fallbackPromptText;
        } else {
          composerText = prefix + composerText;
        }
        composerCaret = typeof opts.caretOffsetAfterPill === 'number' ? opts.caretOffsetAfterPill : prefix.length;
      } else if (opts?.replaceAfterRange && typeof opts.replaceAfterRange.end === 'number') {
        const rs = typeof opts.replaceAfterRange.start === 'number' ? opts.replaceAfterRange.start : 0;
        const rep = String(opts.replaceAfterRange.text ?? '');
        composerText = composerText.slice(0, rs) + rep + composerText.slice(opts.replaceAfterRange.end);
        composerCaret = typeof opts.caretOffsetAfterPill === 'number' ? opts.caretOffsetAfterPill : rs + rep.length;
      } else if (hadPill && typeof opts?.replaceText === 'string') {
        composerText = opts.replaceText;
        composerCaret = typeof opts.caretOffsetAfterPill === 'number' ? opts.caretOffsetAfterPill : composerText.length;
      } else if (!hadPill && typeof prefixEndOffset === 'number' && prefixEndOffset > 0) {
        const prefix = typeof opts?.replaceText === 'string' ? opts.replaceText : '';
        composerText = prefix + composerText.slice(prefixEndOffset);
        composerCaret = typeof opts?.caretOffsetAfterPill === 'number' ? opts.caretOffsetAfterPill : prefix.length;
      } else if (typeof opts?.replaceText === 'string') {
        composerText = opts.replaceText;
        composerCaret = typeof opts.caretOffsetAfterPill === 'number' ? opts.caretOffsetAfterPill : composerText.length;
      }
      queueMicrotask(() => emitComposer());
    },
    unwrapDirectSubagentPillToText(replacementText = '') {
      composerPill = null;
      composerText = String(replacementText) + composerText;
      composerCaret = String(replacementText).length;
      queueMicrotask(() => emitComposer());
    },
    clear() {
      composerHandle.setPlainText('', 0);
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
    return renderer.hooks.h('div', { 'data-testid': 'composer-pill' });
  }

  function ChatConversationMessagesStub(props) {
    latestMessages = props.messages || [];
    for (const m of latestMessages) {
      if (m && m.role === 'error') allSeenErrorMessages.push(String(m.content || ''));
    }
    return renderer.hooks.h('div', { 'data-testid': 'messages-stub' });
  }

  function SendQueueBarStub(props) {
    latestSendQueue = props.items || [];
    return renderer.hooks.h('div', { 'data-testid': 'send-queue-stub' });
  }

  // Compile REAL `useDirectSubagentComposer` using the REAL `directSubagent.js`!
  const useDirectSubagentComposer = compileModule(
    'src/flops-chat-ui/useDirectSubagentComposer.js',
    {
      ...renderer.hooks,
      ...directSubagentMod,
      console,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Map,
      Set,
      Promise,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: clearTimeout,
    },
    '\nmodule.exports = useDirectSubagentComposer;',
  );

  const createAssistantChatStreamSession = compileModule(
    'src/lib/createAssistantChatStreamSession.js',
    {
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
      createThinkingHeartbeatController: () => new Proxy({}, { get: () => noop }),
    },
    '\nmodule.exports = createAssistantChatStreamSession;',
  );

  const streamCalls = [];
  const enqueueCalls = [];
  const continuationCalls = [];
  const errors = [];

  const { importNames } = stripImportsAndExports('src/components/ChatConversationPanel.jsx');
  const stubDefaults = {};
  for (const name of importNames) {
    if (
      /^[A-Z]/.test(name) &&
      !name.endsWith('_PX') &&
      !name.endsWith('_TEXT') &&
      !name.endsWith('_MODE') &&
      !name.endsWith('_KEY') &&
      !name.endsWith('_KEYS') &&
      !name.endsWith('_MESSAGE') &&
      !name.endsWith('_EVENT') &&
      !name.endsWith('_MAX')
    ) {
      stubDefaults[name] = name.endsWith('Context') ? ctxStub() : passthroughComp;
    } else {
      stubDefaults[name] = noop;
    }
  }

  const EMPTY_ARR = [];
  const STUB_CTX_USAGE = { snapshot: null, acceptGet: noop, acceptEvent: noop, history: noop, finish: noop, reset: noop };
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
  const STUB_REMOTE_MIC = new Proxy({ getActiveComposer: () => null }, { get: (t, p) => (p in t ? t[p] : noop) });
  const STUB_DEVICES = { devices: EMPTY_ARR, loading: false, refresh: noop };
  const STUB_EMPTY_OBJ = {};

  const panelScope = {
    ...stubDefaults,
    ...directSubagentMod,
    ...renderer.hooks,
    console,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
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
    useDirectSubagentComposer,
    ChatConversationMessages: ChatConversationMessagesStub,
    DesktopChatComposerPill: DesktopChatComposerPillStub,
    SendQueueBar: SendQueueBarStub,
    buildTabRecommendationSelection,
    finishDictationBeforeRecommendationSend,
    isEditableRecommendationPreview,
    resolveComposerProtectedAdoption,
    resolveRecommendationMatch,
    selectActiveRecommendations,
    shouldClearUnadoptedPreviewOnUnlink,
    IDLE_DRAFT_CONTINUATION,
    appendContinuationToSlateDocument,
    beginDraftContinuationLoading,
    buildContinuationDraftContext,
    computeDraftSignature,
    cycleDraftContinuation,
    reconcileDraftContinuationOnUserEdit,
    resolveDraftContinuationSuccess,
    resolveEffectiveRecommendationDisplay,
    revertDraftContinuationPreview,
    shouldRevertContinuationOnRevoke,
    shouldSuppressDraftPersistForContinuation,
    createReplyRecommendationsScrollController,
    startInputPresentation,
    projectInputPresentation,
    reconcilePendingPresentation,
    chatStreamRunId,
    classifyActiveRun,
    isRunAlreadyActiveError,
    DEFAULT_MID_GEN_SEND_MODE,
    MID_GEN_SEND_MODE_ENTER_INTERJECT,
    MID_GEN_SEND_MODE_ENTER_QUEUE,
    composerInterjectionKeyAction,
    resolveMidGenerationEnterAction,
    resolveMidGenerationPrimaryAction,
    WIDGET_ECHO_EVENT: 'flops:widget-echo',
    WIDGET_ECHO_ACK_EVENT: 'flops:widget-echo-ack',
    WIDGET_ECHO_MAX_TEXT: 4000,
    WIDGET_ECHO_QUEUE_SOFT_MAX: 8,
    formatWidgetEcho: (_t, text) => text,
    resolveReplySuggestionOptions,
    prependConversationResumeSuggestion: (resumeText, options) => (!resumeText ? options : [resumeText, ...(options || [])]),
    createAssistantChatStreamSession,
    useLocalDictation: () => ({ dictationState: 'idle', locked: false, flushDictationForSend: noop, cancelLocalDictation: noop }),
    useReplyRecommendations: () => ordinaryRecommendations,
    useContextUsage: () => STUB_CTX_USAGE,
    useThinkingStrength: () => STUB_THINKING,
    useWorkspaceTabPreview: () => ({ preview: null, cancel: noop, stepByKeyboard: () => ({ handled: false }) }),
    activeComposerFocusRegistry: { register: () => noop },
    speedModesForModel: () => undefined,
    useSpeedPreference: () => [null, noop, noop, null],
    useChatImageAttachments: () => STUB_ATTACHMENTS,
    useComposerReferences: () => STUB_REFS,
    useConversationReferencePaste: noop,
    useRemoteMicRegistry: () => STUB_REMOTE_MIC,
    useCocoderDeviceList: () => STUB_DEVICES,
    subscribeAppForeground: () => noop,
    getForegroundEpoch: () => 0,
    subscribeResumeInbox,
    resumeInboxEvidence,
    conversationResumeSuggestion,
    latestConversationInstant,
    globalVoiceAudio: { stopPlayback: noop, subscribe: () => noop, registerAudioSaved: () => noop },
    mergeDocumentBlocks: blocks => blocks || EMPTY_ARR,
    reconcileInjections: (a, b) => [...(a || EMPTY_ARR), ...(b || EMPTY_ARR)],
    injectionBlocks: () => EMPTY_ARR,
    mergeDeliveredInput: (prev, msg) => [...prev, msg],
    rawMessagesToLocal: msgs => msgs || EMPTY_ARR,
    getReadyAttachmentsForSend: () => EMPTY_ARR,
    getQueueableImageAttachments: () => EMPTY_ARR,
    buildChatOutboundMessage: text => text,
    isComposerDraftEmpty,
    createComposerDraft,
    restoreComposerDraft,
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

  const coreApi = {
    runtimeBaseUrl: 'http://127.0.0.1:19999',
    localExecutorDevices: async () => ({ devices: devicesList }),
    localExecutorCodingSessions: async () => ({ ok: true, default_cwd: '/repo', sessions: [] }),
    enqueueSendQueue: async payload => {
      enqueueCalls.push(JSON.parse(JSON.stringify(payload)));
      if (enqueueResponder) return enqueueResponder(payload);
      return { ok: true, id: payload.client_msg_id };
    },
    replyContinuation: async payload => {
      continuationCalls.push(payload);
      return { options: ['should-never-be-called'] };
    },
    getConversation: async () => ({
      conversation: {
        id: 'conv-direct-panel-1',
        encrypted: false,
        messages: initialMessages,
      },
    }),
    getSendQueue: async () => ({ protocol: 2, items: [] }),
    getComposerDraft: async () => null,
    setComposerDraft: async () => ({ ok: true }),
    getManualCompactionStatus: async () => ({}),
  };

  renderer.mount(
    renderer.hooks.h(ChatConversationPanel, {
      panelId: 'conv-direct-panel-1',
      isActive: true,
      session: { server_base_url: 'https://srv', user_id: 'u1', access_token: 'tok', device_id: 'dev_1' },
      coreApi,
      getServerBaseUrl: () => 'https://srv',
      getAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
      onError: msg => { if (msg) errors.push(String(msg)); },
      onStreamingChange: noop,
      onConversationMetaUpdate: noop,
      disableLeftPane: true,
      directSubagentComposerMode: 'builder',
    }),
  );

  return {
    composerHandle,
    getComposerProps: () => latestComposerProps,
    getMessages: () => latestMessages,
    getSeenErrors: () => allSeenErrorMessages,
    getSendQueue: () => latestSendQueue,
    getCaret: () => composerCaret,
    streamCalls,
    enqueueCalls,
    continuationCalls,
    errors,
    unmount: () => renderer.unmount(),
  };
}

const PREV_CODEX_MESSAGES = [
  { role: 'user', content: '/codex @Mac @new turn 1', _msg_id: 'u1' },
  {
    role: 'assistant',
    content: '',
    _msg_id: 'a1',
    blocks: [
      {
        type: 'tool',
        tool_name: 'subagent_start',
        arguments: JSON.stringify({ agent_type: 'codex', device_id: 'dev_1', cwd: '/repo' }),
        result: { ok: true, agent_type: 'codex', device_id: 'dev_1', session_id: 'sid_codex_1', cwd: '/repo' },
      },
    ],
  },
];

const ONLINE_DEVICES = [
  {
    device_id: 'dev_1',
    device_name: 'MacBook',
    online: true,
    shared: false,
    capabilities: ['executor.codex.agent'],
    workspace_root: '/repo',
  },
];

test('Real mounted ChatConversationPanel: accepted sync stream disconnect MUST NOT recover draft or swallow error', async () => {
  const panel = mountRealPanel({
    initialMessages: PREV_CODEX_MESSAGES,
    devicesList: ONLINE_DEVICES,
    streamResponder: async (init, onEvent) => {
      // Server ALREADY accepted the foreground sync request!
      onEvent({ type: 'input_accepted', protocol: 2, receipt: { client_msg_id: init.initialPayload.client_msg_id } });
      // Then stream drops with a network error (NO httpStatus!)
      throw new Error('network stream closed mid-sync');
    },
  });
  await flushAsync();

  panel.composerHandle.setPlainText('/codex run long foreground test');
  await flushAsync();
  await panel.getComposerProps().onSubmit({ preventDefault: () => {} });
  await flushAsync();

  assert.equal(panel.streamCalls.length, 1);
  assert.equal(panel.streamCalls[0].init.initialPayload.direct_subagent.mode, 'auto_resume');
  assert.equal(panel.streamCalls[0].init.initialPayload.direct_subagent.auto_resumed, true);
  // MUST NOT recover `/codex @ ...` back into Composer (would invite duplicate send)!
  assert.equal(panel.composerHandle.getText(), '');
  // MUST surface error in messages (NOT swallow it!)
  assert.ok(
    panel.getSeenErrors().some(msg => msg.includes('network stream closed mid-sync')),
    `Expected error message in panel messages, got seenErrors=${JSON.stringify(panel.getSeenErrors())} messages=${JSON.stringify(panel.getMessages())}`,
  );
  panel.unmount();
});

test('Real mounted ChatConversationPanel: unaccepted HTTP 400 admission reject DOES recover /codex @ <prompt>', async () => {
  const panel = mountRealPanel({
    initialMessages: PREV_CODEX_MESSAGES,
    devicesList: ONLINE_DEVICES,
    streamResponder: async () => {
      const err = new Error('上一轮使用的设备 @MacBook 当前离线');
      err.httpStatus = 400;
      throw err;
    },
  });
  await flushAsync();

  panel.composerHandle.setPlainText('/codex fix broken build');
  await flushAsync();
  await panel.getComposerProps().onSubmit({ preventDefault: () => {} });
  await flushAsync();

  assert.equal(panel.streamCalls.length, 1);
  assert.equal(panel.composerHandle.getDirectSubagentPill()?.command, '/codex');
  assert.equal(panel.composerHandle.getDirectSubagentPrompt(), '@ fix broken build');
  assert.equal(panel.getCaret(), 1);
  assert.equal(panel.getMessages().some(m => m.role === 'error'), false);
  panel.unmount();
});

test('Real mounted ChatConversationPanel: enqueueSendQueue HTTP 400 rejection recovers /codex @ <prompt> and clears stuck queue item', async () => {
  const panel = mountRealPanel({
    initialMessages: PREV_CODEX_MESSAGES,
    devicesList: ONLINE_DEVICES,
    streamResponder: async () => {
      // Hold an active stream so panel is in loading/queueing state
      await new Promise(() => {});
    },
    enqueueResponder: async () => {
      const err = new Error('待发队列中已有未执行的消息，无法判断下一轮是否仍为同类会话');
      err.httpStatus = 400;
      throw err;
    },
  });
  await flushAsync();

  panel.composerHandle.setPlainText('/codex queued follow up');
  await flushAsync();
  // Trigger queue send directly via onEnqueue (same handler used by mid-generation queue submit)
  const props = panel.getComposerProps();
  if (typeof props.onEnqueue === 'function') {
    await props.onEnqueue();
  } else {
    // Trigger via Cmd+Enter mid-generation or composer keydown when loading
    await props.onComposerKeyDown?.({
      key: 'Enter',
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: () => {},
      stopPropagation: () => {},
      nativeEvent: { isComposing: false },
    });
  }
  await flushAsync();

  // If onEnqueue wasn't exposed directly, exercise enqueue via active loading stream + mid-gen keydown:
  if (panel.enqueueCalls.length === 0) {
    panel.composerHandle.setPlainText('start active run');
    await flushAsync();
    void panel.getComposerProps().onSubmit({ preventDefault: () => {} }); // stays pending -> loading=true
    await flushAsync();
    panel.composerHandle.setPlainText('/codex queued follow up');
    await flushAsync();
    let prevented = false;
    panel.getComposerProps().onComposerKeyDown?.({
      key: 'Enter',
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
      nativeEvent: { isComposing: false },
    });
    assert.equal(prevented, true);
    await flushAsync();
  }

  assert.equal(panel.enqueueCalls.length, 1);
  assert.equal(panel.enqueueCalls[0].direct_subagent.mode, 'auto_resume');
  assert.equal(panel.getSendQueue().length, 0, 'Rejected auto-resume MUST NOT leave stuck failed item in sendQueue');
  assert.equal(panel.composerHandle.getDirectSubagentPill()?.command, '/codex');
  assert.equal(panel.composerHandle.getDirectSubagentPrompt(), '@ queued follow up');
  assert.equal(panel.getCaret(), 1);
  panel.unmount();
});

test('Real mounted ChatConversationPanel: Tab MUST NOT fill reply recommendation or trigger draft continuation during direct-subagent stages', async () => {
  const panel = mountRealPanel({
    initialMessages: PREV_CODEX_MESSAGES,
    devicesList: ONLINE_DEVICES,
    ordinaryRecommendations: {
      options: ['这是主模型推荐回复1', '这是主模型推荐回复2'],
      messageId: 'a1',
    },
    streamResponder: async () => {},
  });
  await flushAsync();

  // 1) Builder mode `/codex` selected (`stage === 'command_ready'`, empty composer!) + Tab:
  //    MUST NOT fill '这是主模型推荐回复1' into composer!
  const ds = panel.getComposerProps().directSubagent;
  ds.selectCommand(directSubagentMod.DIRECT_SUBAGENT_COMMANDS[0]);
  await flushAsync();
  assert.equal(panel.getComposerProps().directSubagent.stage, 'command_ready');
  assert.equal(panel.getComposerProps().directSubagent.menuOpen, false);

  panel.getComposerProps().onComposerKeyDown?.({
    key: 'Tab',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    nativeEvent: { isComposing: false },
  });
  await flushAsync();
  assert.equal(panel.composerHandle.getText(), '', 'Tab in builder /codex MUST NOT fill reply recommendation!');
  assert.equal(panel.continuationCalls.length, 0);

  // 2) Inline Level 1 `/codex` pill + `@` -> Escape -> Tab: STILL MUST NOT fill reply recommendation!
  panel.composerHandle.setPromptAfterPill('@');
  await flushAsync();
  panel.getComposerProps().directSubagent.handleKeyDown({
    key: 'Escape',
    preventDefault: () => {},
    stopPropagation: () => {},
    nativeEvent: { isComposing: false },
  });
  await flushAsync();
  panel.composerHandle.setPromptAfterPill('');
  await flushAsync();
  panel.getComposerProps().onComposerKeyDown?.({
    key: 'Tab',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    nativeEvent: { isComposing: false },
  });
  await flushAsync();
  assert.equal(panel.composerHandle.getText(), '', 'Tab after Esc in builder /codex MUST NOT fill reply recommendation!');

  // 3) Auto-resume text `/codex fix bug` with caret at end + Tab: MUST NOT call `coreApi.replyContinuation`!
  panel.getComposerProps().directSubagent.resetAll();
  await flushAsync();
  panel.composerHandle.setPlainText('/codex fix bug');
  await flushAsync();
  assert.equal(panel.getComposerProps().directSubagent.stage, 'auto_resume_text');
  assert.equal(panel.getComposerProps().directSubagent.menuOpen, false);

  panel.getComposerProps().onComposerKeyDown?.({
    key: 'Tab',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    nativeEvent: { isComposing: false },
  });
  await flushAsync();
  assert.equal(panel.continuationCalls.length, 0, 'Tab on `/codex fix bug` MUST NOT send draft to main LLM continuation!');

  // 4) Bare `/codex ` with caret at end + Tab: MUST NOT open device menu, MUST NOT trigger continuation!
  panel.composerHandle.setPlainText('/codex ');
  await flushAsync();
  assert.equal(panel.getComposerProps().directSubagent.stage, 'command_ready');
  assert.equal(panel.getComposerProps().directSubagent.menuOpen, false);
  panel.getComposerProps().onComposerKeyDown?.({
    key: 'Tab',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    nativeEvent: { isComposing: false },
  });
  await flushAsync();
  assert.equal(panel.continuationCalls.length, 0);
  panel.unmount();
});

test('Real mounted ChatConversationPanel: empty live device list [] blocks auto-resume and recovers without hitting stream', async () => {
  const panel = mountRealPanel({
    initialMessages: PREV_CODEX_MESSAGES,
    devicesList: [],
    streamResponder: async () => {},
  });
  await flushAsync();

  panel.composerHandle.setPlainText('/codex after last device revoked');
  await flushAsync();
  await panel.getComposerProps().onSubmit({ preventDefault: () => {} });
  await flushAsync();

  assert.equal(panel.streamCalls.length, 0, 'Empty live device list [] MUST NOT hit streamChatV2SubscribeLoop');
  assert.equal(panel.composerHandle.getDirectSubagentPill()?.command, '/codex');
  assert.equal(panel.composerHandle.getDirectSubagentPrompt(), '@ after last device revoked');
  assert.equal(panel.getCaret(), 1);
  panel.unmount();
});
