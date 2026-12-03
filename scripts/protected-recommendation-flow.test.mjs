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
  resolveRecommendationMatch,
  selectActiveRecommendations,
  shouldClearUnadoptedPreviewOnUnlink,
} from '../src/lib/replyRecommendationsState.js';
import { watchProtectedReplies } from '../src/lib/watchProtectedReplies.js';
import { startInputPresentation, projectInputPresentation } from '../src/utils/inputPresentation.mjs';

const require = createRequire(import.meta.url);
const babel = require('@babel/core');
const jsxPlugin = require('@babel/plugin-transform-react-jsx');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function compileDefaultExport(relPath, extraScope = {}) {
  const source = readFileSync(resolve(root, relPath), 'utf8')
    .replace(/^\s*import\s+[^;]+;\s*$/gm, '')
    .replace(/export\s+default\s+function\s+/, 'function ');
  const fnMatch = source.match(/function\s+([A-Za-z0-9_]+)\s*\(/);
  assert.ok(fnMatch, `Expected default function in ${relPath}`);
  const fnName = fnMatch[1];
  const { code } = babel.transformSync(`${source}\nmodule.exports = ${fnName};`, {
    configFile: false,
    babelrc: false,
    plugins: [[jsxPlugin, { pragma: 'h', pragmaFrag: 'Fragment' }]],
  });
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    h: (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat() }),
    Fragment: 'Fragment',
    console,
    setTimeout,
    clearTimeout,
    Date,
    AbortController,
    ...extraScope,
  };
  vm.runInNewContext(code, sandbox, { filename: relPath });
  return mod.exports;
}

function createMiniReactHost() {
  let stateSlots = [];
  let effectSlots = [];
  let slotIndex = 0;
  let effectIndex = 0;
  let renderFn = null;
  let latestTree = null;

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  }

  const hooks = {
    React: {},
    useState(initial) {
      const idx = slotIndex++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = updater => {
        const prev = stateSlots[idx];
        const next = typeof updater === 'function' ? updater(prev) : updater;
        if (!Object.is(prev, next)) {
          stateSlots[idx] = next;
          rerender();
        }
      };
      return [stateSlots[idx], setState];
    },
    useEffect(fn, deps) {
      const idx = effectIndex++;
      const prev = effectSlots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effectSlots[idx] = { fn, deps, cleanup: prev?.cleanup, dirty: true };
      }
    },
    useLayoutEffect(fn, deps) {
      hooks.useEffect(fn, deps);
    },
  };

  function rerender() {
    slotIndex = 0;
    effectIndex = 0;
    latestTree = renderFn();
    for (const slot of effectSlots) {
      if (slot && slot.dirty) {
        slot.dirty = false;
        if (typeof slot.cleanup === 'function') slot.cleanup();
        slot.cleanup = slot.fn();
      }
    }
    return latestTree;
  }

  return {
    hooks,
    mount(fn) {
      stateSlots = [];
      effectSlots = [];
      renderFn = fn;
      return rerender();
    },
    rerender,
    tree: () => latestTree,
    unmount() {
      for (const slot of effectSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup();
      }
      effectSlots = [];
    },
  };
}

function installBrowserGlobals() {
  const winListeners = new Map();
  const docListeners = new Map();
  const makeBus = map => ({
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
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const winBus = makeBus(winListeners);
  const docBus = makeBus(docListeners);
  const doc = { ...docBus, visibilityState: 'visible' };
  const win = { ...winBus };
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  return {
    win,
    doc,
    restore() {
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true, writable: true });
    },
  };
}

test('Real ProtectedReplyThread + ReplyRecommendations: snapshot load, click sends adoption scope, historical turns render, hide/revocation clears offer', async () => {
  const env = installBrowserGlobals();
  const host = createMiniReactHost();
  try {
    const ProtectedReplyThread = compileDefaultExport('src/components/ProtectedReplyThread.jsx', {
      ...host.hooks,
      watchProtectedReplies,
    });
    const ReplyRecommendations = compileDefaultExport('src/components/ReplyRecommendations.jsx', {
      React: {},
    });

    const scope = {
      account_id: 'acct-real',
      conversation_id: 'conv-real',
      agent_id: 'agent-enc',
      binding_revision: 'bind-1',
      agent_key_revision: 'key-1',
      source_run_id: 'run-real-1',
      source_message_id: 'msg-real-1',
      source_message_version: 0,
    };
    const nativeCalls = [];
    let snapshotPayload = {
      eligible: true,
      offer: {
        scope,
        options_id: 'run-real-1',
        expires_at: Date.now() / 1000 + 300,
        options: ['帮我核对配置', '继续'],
      },
      messages: [
        { turn_id: 'legacy-t1', role: 'user', text: '历史加密问题' },
        { turn_id: 'legacy-t1', role: 'assistant', text: '历史加密回答' },
      ],
    };

    const offerEvents = [];
    let currentOfferState = null;
    const stableNativeReply = async req => {
      nativeCalls.push(req);
      return snapshotPayload;
    };
    const stableOnResumeHistory = () => {};
    const stableOnOfferChange = next => {
      currentOfferState = next;
      offerEvents.push(next);
    };
    host.mount(() => ProtectedReplyThread({
      conversationId: 'conv-real',
      enabled: true,
      accountId: 'https://srv:acct-real',
      resumeAccount: 'https://srv:acct-real',
      nativeReply: stableNativeReply,
      onResumeHistory: stableOnResumeHistory,
      onOfferChange: stableOnOfferChange,
    }));

    // Wait for watchProtectedReplies initial 40ms debounce + async snapshot load.
    await new Promise(r => setTimeout(r, 90));
    assert.equal(nativeCalls.length, 1);
    assert.deepEqual({ ...nativeCalls[0] }, { conversation_id: 'conv-real', operation: 'snapshot' });

    // Historical sealed turns render read-only inside ProtectedReplyThread.
    const threadTree = host.tree();
    assert.equal(threadTree?.tag, 'section');
    assert.equal(threadTree?.props?.['aria-label'], '受保护的对话内容');
    assert.deepEqual(
      threadTree.children.map(node => node.children[0]),
      ['历史加密问题', '历史加密回答'],
    );

    // Unified selector lifts protected offer with explicit adoption metadata.
    const active = selectActiveRecommendations({
      replyRecommendations: null,
      protectedOfferState: currentOfferState,
      panelId: 'conv-real',
      protectedAccount: 'https://srv:acct-real',
      resumeAccount: 'https://srv:acct-real',
      eligible: true,
    });
    assert.ok(active);
    assert.equal(active.isProtected, true);
    assert.deepEqual(active.adoption, { scope, options_id: 'run-real-1' });

    // Render real ReplyRecommendations component and simulate clicking the first button.
    const sent = [];
    const dictationActions = [];
    const recTree = ReplyRecommendations({
      options: active.options,
      selected: null,
      onSelect: option => {
        finishDictationBeforeRecommendationSend({
          dictationState: 'recording',
          dictationLocked: false,
          flushDictationForSend: () => dictationActions.push('flush'),
          cancelLocalDictation: () => dictationActions.push('cancel'),
        });
        sent.push({
          overrideText: option,
          protectedRecommendationAdoption: active.adoption,
        });
      },
    });
    assert.equal(recTree.tag, 'div');
    assert.equal(recTree.children.length, 2);
    recTree.children[0].props.onClick();

    // Clicking stops active dictation and forwards ordinary text + adoption scope (never legacy protectedReply submit).
    assert.deepEqual(dictationActions, ['cancel']);
    assert.deepEqual(sent, [{
      overrideText: '帮我核对配置',
      protectedRecommendationAdoption: { scope, options_id: 'run-real-1' },
    }]);
    assert.equal(nativeCalls.some(c => c.operation === 'submit'), false);

    // Tab-select populates composer with clearOnRevoke=true; document hide clears offer immediately.
    const tabSelection = buildTabRecommendationSelection({
      option: '帮我核对配置',
      resumeText: null,
      resumeKey: null,
      recommendationKey: active.key,
      encrypted: active.encrypted,
      isProtected: active.isProtected,
      adoption: active.adoption,
    });
    assert.equal(tabSelection.clearOnRevoke, true);
    assert.deepEqual(tabSelection.adoption, { scope, options_id: 'run-real-1' });

    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(currentOfferState, null);
    assert.equal(host.tree(), null);
    assert.equal(
      shouldClearUnadoptedPreviewOnUnlink({ linked: tabSelection, composerText: '帮我核对配置' }),
      true,
    );
    // Once user edited the Tab preview, revocation must NOT wipe user-authored text.
    assert.equal(
      shouldClearUnadoptedPreviewOnUnlink({ linked: tabSelection, composerText: '帮我核对配置，顺便跑单测' }),
      false,
    );

    // Revocation on foreground return -> snapshot returns empty, historical turns disappear too.
    snapshotPayload = {};
    env.doc.visibilityState = 'visible';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    await new Promise(r => setTimeout(r, 90));
    assert.equal(currentOfferState, null);
    assert.equal(host.tree(), null);
  } finally {
    host.unmount();
    env.restore();
  }
});

test('createAssistantChatStreamSession propagates error_status 409 onto thrown Error.httpStatus and inputPresentation preserves adoption for retries', () => {
  const sessionSource = readFileSync(resolve(root, 'src/lib/createAssistantChatStreamSession.js'), 'utf8')
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, '')
    .replace(/export\s+function\s+createAssistantChatStreamSession/, 'function createAssistantChatStreamSession');
  const mod = { exports: {} };
  const noop = () => {};
  vm.runInNewContext(`${sessionSource}\nmodule.exports = createAssistantChatStreamSession;`, {
    module: mod,
    exports: mod.exports,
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
    parseToolArgsPartial: () => ({}),
    parseDocumentBlocksFromToolResult: () => [],
    markFirstStreamChunk: noop,
    markStreamDone: noop,
    recordServerStepTimings: noop,
    recordServerStepTimingsFinal: noop,
  }, { filename: 'src/lib/createAssistantChatStreamSession.js' });
  const createAssistantChatStreamSession = mod.exports;

  const session = createAssistantChatStreamSession({
    onStreamingChange: () => {},
    panelId: 'conv-1',
    coreApi: null,
    onConversationMetaUpdate: () => {},
    setStreamStatus: () => {},
    setCurrentAssistantBlocks: () => {},
    setStreamingText: () => {},
    setReloadPending: () => {},
  });

  assert.throws(
    () => session.onEvent({ error: 'Protected recommendation is no longer authorized', error_status: 409, done: true }),
    err => err instanceof Error && err.httpStatus === 409 && /no longer authorized/.test(err.message),
  );

  const adoption = {
    scope: { account_id: 'u1', conversation_id: 'conv-1', agent_id: 'a1', binding_revision: 'b1', agent_key_revision: 'k1', source_run_id: 'r1', source_message_id: 'm1', source_message_version: 0 },
    options_id: 'r1',
  };
  let published = null;
  startInputPresentation({
    id: 'mid-1',
    content: '继续',
    conversationId: 'conv-1',
    direct: true,
    historyLength: 2,
    protectedRecommendationAdoption: adoption,
    clearComposer: () => {},
    publish: snap => { published = snap; },
  });
  assert.deepEqual(published.protected_recommendation_adoption, adoption);
  const projected = projectInputPresentation([], [], [{ ...published, pending: false, local_pending: true }], 'conv-1');
  assert.equal(projected.retries.length, 1);
  assert.deepEqual(projected.retries[0].protected_recommendation_adoption, adoption);
});

test('ChatConversationPanel wires dictation teardown, protected_recommendation_adoption payload, and 4xx revocation cleanup without enqueueSendQueue fallback', () => {
  const panelSource = readFileSync(resolve(root, 'src/components/ChatConversationPanel.jsx'), 'utf8');
  assert.match(panelSource, /import\s*\{\s*useLocalDictation\s*\}\s*from\s*"\.\.\/lib\/localDictationStore\.jsx"/);
  assert.match(panelSource, /finishDictationBeforeRecommendationSend\s*\(\{/);
  assert.match(panelSource, /protectedRecommendationAdoption:\s*protectedAdoption/);
  assert.match(panelSource, /protected_recommendation_adoption:\s*protectedAdoption/);
  assert.match(panelSource, /const\s+rejectedProtectedAdoption\s*=/);
  assert.match(panelSource, /!protectedAdoption\s*&&\s*isRunAlreadyActiveError\(e\)/);
  assert.doesNotMatch(panelSource, /protectedReplyControl|protectedReplyEditing/);
});
