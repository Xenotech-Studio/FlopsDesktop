import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { effectiveCowriterPaneWidthPx } from '../src/lib/cowriterLayoutStorage.js';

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
};

function createMountedPanel(store, { dragging = null } = {}) {
  const state = { normal: 500, flowbase: 800, xwide: 1000, normalPinned: false };
  const context = {
    useCallback: (fn) => fn,
    cowriterChromeTextPreset: 'default',
    cowriterPaneResizingRef: { current: dragging !== null },
    cowriterResizeTargetBucketRef: { current: dragging || '' },
    cowriterPanePinnedRef: {
      get current() { return state.normalPinned; },
      set current(value) { state.normalPinned = value; },
    },
    LS_KEYS: KEYS,
    readCowriterDocPaneWidthFromStorage: () => store[KEYS.cowriterDocPaneWidth] ?? null,
    readCowriterFlowbasePaneWidthFromStorage: () => store[KEYS.cowriterFlowbasePaneWidth] ?? null,
    readCowriterXwidePaneWidthFromStorage: () => store[KEYS.cowriterXwidePaneWidth] ?? null,
    defaultCowriterPaneWidthPx: () => 530,
    defaultCowriterFlowbasePaneWidthPx: () => 860,
    defaultCowriterXwidePaneWidthPx: () => 1080,
    clampCowriterPaneWidthPx: (value, availableRow) => Math.min(value, availableRow ?? Infinity),
    setCowriterPaneWidth: (value) => { state.normal = value; },
    setCowriterFlowbasePaneWidth: (value) => { state.flowbase = value; },
    setCowriterXwidePaneWidth: (value) => { state.xwide = value; },
  };
  vm.runInNewContext(syncSource, context);
  return { state, sync: context.syncWidths, resizing: context.cowriterPaneResizingRef, bucket: context.cowriterResizeTargetBucketRef };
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
  assert.deepEqual(first.state, { normal: 620, flowbase: 800, xwide: 1000, normalPinned: true });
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
    normalPinned: true,
  }, 'activation re-reads all user widths without baking current-window constraints into them');
});

test('window constraints affect rendered width without shrinking the synchronized user preference', () => {
  const userWidth = 1180;
  assert.equal(effectiveCowriterPaneWidthPx(userWidth, 1000, 'default', 'xwide'), 612);
  assert.equal(effectiveCowriterPaneWidthPx(userWidth, 2000, 'default', 'xwide'), userWidth);
});
