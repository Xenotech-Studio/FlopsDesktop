import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  clampCowriterChatContentMaxWidthPx,
  cowriterPanePreferenceForRowPx,
  effectiveCowriterPaneWidthPx,
} from '../src/lib/cowriterLayoutStorage.js';

const preload = readFileSync(new URL('../bridge/preload.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const localSettingsMarker = '// ── window.localSettings：本地偏好统一门面';
const localSettingsStart = preload.indexOf('(() => {', preload.indexOf(localSettingsMarker));
const localSettingsSource = preload.slice(localSettingsStart);

test('localSettings notifies same-renderer subscribers and main-process broadcasts', () => {
  let hydrated = { 'layout.cowriter.docPaneWidth': 520 };
  const ipcListeners = new Map();
  const sent = [];
  let facade;
  const ipcRenderer = {
    sendSync(channel) {
      assert.equal(channel, 'localSettings:hydrate');
      return { ...hydrated };
    },
    send(channel, patch) { sent.push([channel, patch]); },
    invoke() { return Promise.resolve({}); },
    on(channel, listener) { ipcListeners.set(channel, listener); },
  };
  vm.runInNewContext(localSettingsSource, {
    ipcRenderer,
    contextBridge: { exposeInMainWorld(name, value) {
      assert.equal(name, 'localSettings');
      facade = value;
    } },
    setTimeout,
    clearTimeout,
    Promise,
  });

  const first = [];
  const second = [];
  const unsubscribe = facade.onChanged((patch) => first.push(patch));
  facade.onChanged((patch) => second.push(patch));

  facade.set('layout.cowriter.docPaneWidth', 640);
  assert.equal(facade.get('layout.cowriter.docPaneWidth'), 640);
  assert.equal(JSON.stringify(first), JSON.stringify([{ 'layout.cowriter.docPaneWidth': 640 }]));
  assert.equal(JSON.stringify(second), JSON.stringify([{ 'layout.cowriter.docPaneWidth': 640 }]));

  unsubscribe();
  ipcListeners.get('localSettings:changed')({}, { 'layout.cowriter.flowbasePaneWidth': 900 });
  assert.equal(facade.get('layout.cowriter.flowbasePaneWidth'), 900);
  assert.equal(first.length, 1);
  assert.equal(JSON.stringify(second.at(-1)), JSON.stringify({ 'layout.cowriter.flowbasePaneWidth': 900 }));

  hydrated = { 'layout.cowriter.xwidePaneWidth': 1100 };
  ipcListeners.get('localSettings:changed')({}, { __cleared: true });
  assert.equal(facade.get('layout.cowriter.docPaneWidth', null), null);
  assert.equal(facade.get('layout.cowriter.xwidePaneWidth'), 1100);
  assert.equal(JSON.stringify(second.at(-1)), JSON.stringify({ __cleared: true }));

  facade.flush();
  assert.equal(JSON.stringify(sent), JSON.stringify([['localSettings:set', { 'layout.cowriter.docPaneWidth': 640 }]]));
});

const panel = readFileSync(new URL('../src/components/ChatConversationPanel.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const syncStart = panel.indexOf('  const syncCowriterPaneWidthsFromLocalSettings = useCallback(');
const syncEnd = panel.indexOf('\n  }, [cowriterChromeTextPreset]);', syncStart) + '\n  }, [cowriterChromeTextPreset]);'.length;
assert(syncStart >= 0 && syncEnd > syncStart, 'production width synchronization callback must exist');
const syncSource = panel.slice(syncStart, syncEnd) + '\nglobalThis.syncWidths = syncCowriterPaneWidthsFromLocalSettings;';

const KEYS = {
  cowriterDocPaneWidth: 'layout.cowriter.docPaneWidth',
  cowriterFlowbasePaneWidth: 'layout.cowriter.flowbasePaneWidth',
  cowriterXwidePaneWidth: 'layout.cowriter.xwidePaneWidth',
  cowriterChatContentMaxWidth: 'layout.cowriter.chatContentMaxWidth',
};

function createMountedPanel(store, { dragging = null, chatDragging = false } = {}) {
  const state = { normal: 500, flowbase: 800, xwide: 1000, chat: 450, normalPinned: false };
  const context = {
    useCallback: (fn) => fn,
    cowriterChromeTextPreset: 'default',
    cowriterPaneResizingRef: { current: dragging !== null },
    cowriterResizeTargetBucketRef: { current: dragging || '' },
    cowriterChatContentResizingRef: { current: chatDragging },
    cowriterChatContentUserPxRef: {
      get current() { return state.chat; },
      set current(value) { state.chat = value; },
    },
    cowriterPanePinnedRef: {
      get current() { return state.normalPinned; },
      set current(value) { state.normalPinned = value; },
    },
    LS_KEYS: KEYS,
    readCowriterDocPaneWidthFromStorage: () => store[KEYS.cowriterDocPaneWidth] ?? null,
    readCowriterFlowbasePaneWidthFromStorage: () => store[KEYS.cowriterFlowbasePaneWidth] ?? null,
    readCowriterXwidePaneWidthFromStorage: () => store[KEYS.cowriterXwidePaneWidth] ?? null,
    readCowriterChatContentMaxWidthFromStorage: () => store[KEYS.cowriterChatContentMaxWidth] ?? null,
    defaultCowriterPaneWidthPx: () => 530,
    defaultCowriterFlowbasePaneWidthPx: () => 860,
    defaultCowriterXwidePaneWidthPx: () => 1080,
    COWRITER_CHAT_CONTENT_MAX_DEFAULT_PX: 450,
    COWRITER_DESKTOP_CHAT_INLINE_PAD_PX: 10,
    clampCowriterPaneWidthPx: (value, availableRow) => Math.min(value, availableRow ?? Infinity),
    clampCowriterChatContentMaxWidthPx: (value, availableMain) => Math.max(360, Math.min(1200, availableMain > 0 ? availableMain - 20 : Infinity, value)),
    setCowriterPaneWidth: (value) => { state.normal = value; },
    setCowriterFlowbasePaneWidth: (value) => { state.flowbase = value; },
    setCowriterXwidePaneWidth: (value) => { state.xwide = value; },
    setCowriterChatContentUserPx: (value) => { state.chat = value; },
  };
  vm.runInNewContext(syncSource, context);
  return { state, sync: context.syncWidths, resizing: context.cowriterPaneResizingRef, bucket: context.cowriterResizeTargetBucketRef, chatResizing: context.cowriterChatContentResizingRef };
}

test('mounted conversation panels synchronize only the changed width bucket', () => {
  const store = {
    [KEYS.cowriterDocPaneWidth]: 620,
    [KEYS.cowriterFlowbasePaneWidth]: 920,
    [KEYS.cowriterXwidePaneWidth]: 1120,
  };
  const first = createMountedPanel(store);
  const second = createMountedPanel(store);

  first.sync({ [KEYS.cowriterDocPaneWidth]: 620 });
  second.sync({ [KEYS.cowriterDocPaneWidth]: 620 });
  assert.deepEqual(first.state, { normal: 620, flowbase: 800, xwide: 1000, chat: 450, normalPinned: true });
  assert.deepEqual(second.state, first.state);

  store[KEYS.cowriterFlowbasePaneWidth] = 940;
  first.sync({ [KEYS.cowriterFlowbasePaneWidth]: 940 });
  second.sync({ [KEYS.cowriterFlowbasePaneWidth]: 940 });
  assert.equal(first.state.flowbase, 940);
  assert.equal(second.state.flowbase, 940);
  assert.equal(first.state.normal, 620);
  assert.equal(first.state.xwide, 1000);
});

test('active drag wins its target bucket while other buckets and activation reconcile stay live', () => {
  const store = {
    [KEYS.cowriterDocPaneWidth]: 610,
    [KEYS.cowriterFlowbasePaneWidth]: 930,
    [KEYS.cowriterXwidePaneWidth]: 1180,
    [KEYS.cowriterChatContentMaxWidth]: 760,
  };
  const panelState = createMountedPanel(store, { dragging: 'xwide' });
  panelState.state.xwide = 975;

  panelState.sync({ [KEYS.cowriterXwidePaneWidth]: 1180 });
  assert.equal(panelState.state.xwide, 975, 'remote same-bucket update must not overwrite an active drag');

  panelState.sync({ [KEYS.cowriterDocPaneWidth]: 610 });
  assert.equal(panelState.state.normal, 610, 'an unrelated bucket still synchronizes during the drag');

  panelState.resizing.current = false;
  panelState.sync();
  assert.deepEqual(panelState.state, {
    normal: 610,
    flowbase: 930,
    xwide: 1180,
    chat: 760,
    normalPinned: true,
  }, 'activation re-reads all user widths without baking current-window constraints into them');
});

test('mounted conversations share chat preference while an active local chat drag wins its conflict', () => {
  const store = { [KEYS.cowriterChatContentMaxWidth]: 720 };
  const first = createMountedPanel(store);
  const second = createMountedPanel(store, { chatDragging: true });
  second.state.chat = 510;

  first.sync({ [KEYS.cowriterChatContentMaxWidth]: 720 });
  second.sync({ [KEYS.cowriterChatContentMaxWidth]: 720 });
  assert.equal(first.state.chat, 720, 'an already-mounted sibling adopts the shared preference immediately');
  assert.equal(second.state.chat, 510, 'a conflicting sibling write cannot interrupt the active gesture');

  second.chatResizing.current = false;
  store[KEYS.cowriterChatContentMaxWidth] = 510;
  first.sync({ [KEYS.cowriterChatContentMaxWidth]: 510 });
  assert.equal(first.state.chat, 510, 'mouseup winner is broadcast back to every mounted conversation');
});

test('window constraints affect rendered width without shrinking the synchronized user preference', () => {
  const userWidth = 1180;
  assert.equal(effectiveCowriterPaneWidthPx(userWidth, 1000, 'default', 'xwide'), 612);
  assert.equal(effectiveCowriterPaneWidthPx(userWidth, 2000, 'default', 'xwide'), userWidth);
  assert.equal(clampCowriterChatContentMaxWidthPx(userWidth, 500, 10), 480);
  assert.equal(clampCowriterChatContentMaxWidthPx(userWidth, 350, 10), 330);
  assert.equal(clampCowriterChatContentMaxWidthPx(userWidth, 1600, 10), userWidth);
});

test('pinned ordinary pane preference survives shrink and expands like wide buckets', () => {
  const ordinaryPreference = 800;
  const afterShrink = cowriterPanePreferenceForRowPx(ordinaryPreference, true, 800, 'default');
  assert.equal(afterShrink, ordinaryPreference, 'window resize must not replace the ordinary user preference');
  assert.equal(effectiveCowriterPaneWidthPx(afterShrink, 800, 'default', ''), 412);
  assert.equal(effectiveCowriterPaneWidthPx(afterShrink, 2000, 'default', ''), ordinaryPreference);

  assert.equal(
    cowriterPanePreferenceForRowPx(ordinaryPreference, false, 400, 'default'),
    12,
    'an unpinned pane keeps the existing responsive-default policy in an extremely narrow row',
  );
  assert.equal(
    cowriterPanePreferenceForRowPx(12, false, 2000, 'default'),
    530,
    'an unpinned pane recomputes the default when the window grows',
  );
});
