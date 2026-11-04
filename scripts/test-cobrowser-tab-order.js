// No Electron process, network, profile or user data: execute real attachment /
// creation handlers with a fake view registry and test the renderer projection.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const { parse } = require('@babel/parser');
const { insertRelative, projectInsertions, alignLocalOrder } = require('../main/cobrowserTabOrder');
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = parse(source, { sourceType: 'script' });
function functionSource(name) {
  const node = ast.program.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
  assert(node, name);
  return source.slice(node.start, node.end);
}
const conv = { windowIds: ['a', 'b', 'c', 'd', 'e'], activeWindowId: 'c' };
const windows = new Map();
const add = id => windows.set(id, { id, ownerConversationId: 'probe', sharedWith: new Set() });
['a', 'b', 'c', 'd', 'e', 'new', 'child1', 'child2', 'replacement'].forEach(add);
const sandbox = {
  conv, windows, insertRelative, tabInsertionSequence: 0,
  groupKeyOf: x => x, getConv: () => conv, getWindow: id => windows.get(id),
  normalizeObjectId: id => id.replace(/^device:/, ''), globalWindowId: id => `device:${id}`,
  agentJustActed: () => false, touchConv() {}, applyBounds() {},
  proxyRefresh: { activate() {} }, markWindowDirty() {}, invalidateConvRecordsMiss() {},
};
vm.createContext(sandbox);
vm.runInContext(functionSource('attachWindowToConv') + '\n' + functionSource('fallbackActiveWindowId'), sandbox);
const attach = sandbox.attachWindowToConv;
const start = performance.now();
attach('probe', 'new', { active: true, insertAfter: 'device:c' });
assert.deepEqual([...conv.windowIds], ['a', 'b', 'c', 'new', 'd', 'e']);
assert.equal(conv.activeWindowId, 'new');
const localMs = performance.now() - start;
assert.equal(sandbox.fallbackActiveWindowId(conv, 'new'), 'c');
attach('probe', 'child1', { active: false, insertAfter: 'device:c' });
attach('probe', 'child2', { active: false, insertAfter: 'device:c' });
assert.deepEqual([...conv.windowIds], ['a', 'b', 'c', 'child2', 'child1', 'new', 'd', 'e']);
assert.equal(conv.activeWindowId, 'new', 'background popup must not steal focus');
attach('probe', 'replacement', { active: true, insertBefore: 'device:new' });
assert.equal(conv.windowIds.indexOf('replacement'), 5);
const rows = ids => ids.map(id => ({ globalId: `device:${id}` }));
const live = [...windows.values()].filter(w => w._insertion).map(w => ({
  globalId: `device:${w.id}`, insertion: w._insertion,
}));
const known = new Set(rows(['a', 'b', 'c', 'd', 'e']).map(x => x.globalId));
const projected = projectInsertions(rows(['a', 'b', 'c', 'd', 'e', 'new', 'child1', 'child2', 'replacement']), live, known);
assert.deepEqual(projected.map(x => x.globalId), rows(conv.windowIds).map(x => x.globalId));
const authoritative = rows(['e', 'replacement', 'b', 'a', 'new', 'c', 'd', 'child1', 'child2']);
assert.deepEqual(projectInsertions(authoritative, live, new Set(authoritative.map(x => x.globalId))), authoritative,
  'metadata/drag order wins permanently after publication');
assert.deepEqual(projectInsertions(authoritative, live, new Set(), authoritative.map(x => x.globalId)), authoritative,
  'pending manual drag wins over original creation intent');
assert.deepEqual(insertRelative(['a', 'b'], 'n', 'b'), ['a', 'b', 'n']);
assert.deepEqual(insertRelative(['a', 'b'], 'n', 'closed'), ['a', 'b', 'n']);
assert.deepEqual(alignLocalOrder(['a', 'b', 'new'], ['b', 'remote', 'a']), ['b', 'a', 'new']);
// Integration guards: both native popup branches share one attachment point;
// '+' / Cmd+T go through the same tab.new handler; replacement uses before.
assert.match(source, /attachWindowToConv\(win.ownerConversationId, child.id, \{ active, origin, insertAfter: globalWindowId\(win.id\) \}\)/);
assert.match(functionSource('openFromNewtab'), /insertBefore: globalWindowId\(win.id\)/);
assert.match(functionSource('createDefaultSession'), /win\._insertion[\s\S]*publishLocalNewtab\(win\)/);
assert.match(source, /createDefaultSession\(ownerConvId, a.localFirst === true && ctx.origin === 'user', insertAfter\)/);
async function commandChecks() {
  conv.windowIds = ['a', 'b', 'c', 'd', 'e']; conv.activeWindowId = 'c';
  let serial = 0;
  const publications = [];
  Object.assign(sandbox, { alignLocalOrder, selfExecutorId: 'device', historyIntent: win => win,
    GLOBAL_GROUP: '__global__', HOME_URL: 'flops://newtab',
    normalizeUrl: x => x, homePageUrl: () => 'flops://newtab',
    crypto: { randomBytes: () => ({ toString: () => (++serial).toString(16).padStart(16, '0') }) },
    createWindow: ({ id }) => { add(id); return windows.get(id); },
    publishLocalNewtab: win => publications.push({ id: win.id, anchor: win._insertion?.anchor }),
    broadcastConvState() {}, convWindowsPayload: c => ({ ids: [...c.windowIds], activeId: c.activeWindowId }),
    isNewtabId: id => String(id).startsWith('newtab-'),
  });
  vm.runInContext(functionSource('isNewtabId') + '\n' + functionSource('globalWindowId') + '\n' + functionSource('normalizeObjectId'), sandbox);
  vm.runInContext(functionSource('createDefaultSession') + '\n' + functionSource('runCommand'), sandbox);
  const times = [];
  for (let i = 0; i < 5; i++) {
    const begin = performance.now();
    const result = await sandbox.runCommand('tab.new', { url: 'flops://newtab', localFirst: true }, 'probe', { origin: 'user' });
    times.push(performance.now() - begin);
    assert.equal(result.ids.indexOf(result.id), 5 + i, 'explicit new tab appends even with a middle selection');
    assert.equal(result.activeId, result.id);
    assert.equal(publications[i].anchor, undefined, 'append must not publish an adjacent sort-key anchor');
  }
  const adjacent = await sandbox.runCommand('tab.new', {
    url: 'flops://newtab', localFirst: true, insertAfter: 'device:c',
  }, 'probe', { origin: 'user' });
  assert.equal(adjacent.ids.indexOf(adjacent.id), 3, 'explicit opener anchor still inserts adjacent');
  assert.equal(publications[5].anchor, 'device:c');
  const activeBefore = conv.activeWindowId;
  await sandbox.runCommand('tab.reorder', { order: ['device:e', 'device:d', 'device:c', 'device:b', 'device:a'] }, 'probe', { origin: 'user' });
  assert.deepEqual([...conv.windowIds].slice(0, 5), ['e', 'd', 'c', 'b', 'a']);
  assert.equal(conv.activeWindowId, activeBefore);
  // A '+' clicked immediately after opening a popup must not publish before
  // that popup exists in metadata. Check the real async publication function.
  const timers = [], requests = [], dirty = [];
  Object.assign(sandbox, { pendingNewtabPublications: new Map(),
    syncEnabled: () => true, serverSync: { baseUrl: 'http://isolated.invalid', token: 'probe' },
    syncableWindow: w => !!w && !sandbox.isNewtabId(w.id),
    markWindowDirty: id => dirty.push(id),
    setTimeout: cb => { timers.push(cb); return { unref() {} }; },
    AbortSignal, nowMs: () => 100, broadcastWindowConvs() {},
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body); requests.push(body);
      return { ok: true, json: async () => ({ window: { window_id: body.window_id, special: 'newtab' } }) };
    },
  });
  vm.runInContext(functionSource('publishLocalNewtab'), sandbox);
  const pending = { id: 'newtab-abcdef0123456789', ownerConversationId: 'probe',
    _insertion: { anchor: 'device:c' } };
  sandbox.publishLocalNewtab(pending);
  assert.equal(requests.length, 0);
  assert.deepEqual(dirty, ['c']);
  windows.get('c')._syncedAt = 1;
  await timers.shift()();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].insert_after, 'device:c');
  assert.equal(pending._syncedAt, 100);
  console.log(JSON.stringify({ ok: true, localAttachmentMs: localMs, mockedCommandMs: times,
  cases: ['middle + selection', 'last', 'background popup siblings', 'replacement position',
    'left fallback', 'optimistic renderer matches registry', 'authoritative ACK wins', 'manual drag wins', 'missing anchor',
    'five rapid tab.new commands append and select', 'append publishes no anchor', 'explicit opener remains adjacent', 'local order mirror preserves selection',
    'newtab waits for unpublished ordinary anchor ACK'],
  scope: 'Node isolated registry; no Electron instance or real rendering started' }, null, 2));
}
async function rendererChecks() {
  const pane = fs.readFileSync(require.resolve('../src/components/CobrowserPane.jsx'), 'utf8');
  const tree = parse(pane, { sourceType: 'module', plugins: ['jsx'] });
  const nodes = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type) nodes.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc') continue;
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(tree.program);
  const code = node => pane.slice(node.start, node.end);
  const visibility = nodes.find(n => n.type === 'CallExpression' && n.callee.name === 'useEffect' &&
    code(n.arguments[0]).includes('const wantVisible ='));
  const calls = [], frames = new Map();
  const state = {
    browser: { setVisible: visible => calls.push(visible) }, conversationId: 'probe',
    paneActive: true, isCross: false, presence: { onScreen: true }, stillReason: '', viewportStill: undefined,
    sendBounds() {}, refreshState() {}, activeId: 'home',
    requestAnimationFrame: cb => { frames.set(1, cb); return 1; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  vm.createContext(state);
  const dependencies = () => vm.runInContext(code(visibility.arguments[1]), state);
  let deps = dependencies();
  let cleanup = vm.runInContext(`(${code(visibility.arguments[0])})()`, state);
  // Model React's effect lifecycle for the replacement broadcast commit.
  state.activeId = 'replacement';
  const next = dependencies();
  if (next.some((x, i) => !Object.is(x, deps[i]))) {
    cleanup();
    cleanup = vm.runInContext(`(${code(visibility.arguments[0])})()`, state);
  }
  assert.deepEqual(calls, [true], 'replacement selection must not release/reacquire the native view');
  cleanup();
  assert.deepEqual(calls, [true, false], 'unmount still releases the native view');
  assert.equal(frames.size, 0, 'unmount cancels queued reads/bounds');

  const refresh = nodes.find(n => n.type === 'VariableDeclarator' && n.id.name === 'refreshState');
  let resolveRead;
  const updates = [];
  Object.assign(state, {
    nativeStateEpochRef: { current: 0 }, targetDeviceId: 'device', cmdPayload: x => x,
    sendCmd: () => new Promise(resolve => { resolveRead = resolve; }),
    setStateReadyFor() {}, setTabs: tabs => updates.push(tabs), setActiveId: id => updates.push(id),
    setAgentActiveId() {}, setControlHolder() {}, setFollowAgentState() {},
  });
  const refreshFn = vm.runInContext(`(${code(refresh.init.arguments[0])})`, state);
  const pendingRead = refreshFn();
  // Replacement broadcast arrives before the earlier get_state reply.
  state.nativeStateEpochRef.current += 1;
  resolveRead({ tabs: [{ id: 'home' }], activeId: 'home' });
  await pendingRead;
  assert.deepEqual(updates, [], 'old reply must not overwrite the replacement broadcast');
  const currentRead = refreshFn();
  resolveRead({ tabs: [{ id: 'replacement' }], activeId: 'replacement' });
  await currentRead;
  assert.equal(updates[1], 'replacement');
  const { selectionRestoreTarget } = require('../main/cobrowserSelectionRestore');
  const home = { globalId: 'home', localId: 'home', special: 'newtab', isCurrentDevice: true, live: false };
  const page = { globalId: 'mac:page', localId: 'page', isCurrentDevice: true, live: false };
  const remote = { globalId: 'pc:page', localId: 'page', isCurrentDevice: false, live: false };
  assert.equal(selectionRestoreTarget([home, page, remote], null, page.globalId), page);
  assert.equal(selectionRestoreTarget([page, home], null, home.globalId), home, 'remembered newtab is also restored in place');
  assert.equal(selectionRestoreTarget([home, page, remote], 'stale', remote.globalId), home);
  assert.equal(selectionRestoreTarget([home, page], null, home.globalId, new Set(['home'])), page);
  assert.equal(selectionRestoreTarget([remote], null, remote.globalId), null);
  assert.equal(selectionRestoreTarget([{ ...page, live: true }], 'page', home.globalId), null);
  const recovery = nodes.find(n => n.type === 'CallExpression' && n.callee.name === 'useEffect' &&
    code(n.arguments[0]).includes('const target = selectionRestoreTarget'));
  const restoreCalls = [];
  let finishRestore;
  Object.assign(state, {
    selectionRestoreTarget, activeTabKey: 'saved', localCanHostBrowser: true,
    localNewtabsReady: true, localDeviceId: 'device', pendingFocus: null,
    serverFetchedAt: 0, stateReadyFor: 'probe:device', selectionRestoreRef: { current: null },
    allTabs: [home, page, remote], activeId: null, justClosed: new Set(),
    lsGet: () => page.globalId, refreshStateRef: { current() {} },
    sendCmd: (command, args) => { restoreCalls.push([command, args]); return new Promise(resolve => { finishRestore = resolve; }); },
  });
  const recover = () => vm.runInContext(`(${code(recovery.arguments[0])})()`, state);
  recover(); assert.equal(restoreCalls.length, 0, 'wait for metadata');
  state.serverFetchedAt = 1; state.stateReadyFor = '';
  let rereads = 0;
  state.refreshStateRef.current = () => { rereads++; };
  recover(); assert.equal(rereads, 1, 'retry initial read after bridge readiness changes');
  assert.equal(restoreCalls.length, 0, 'do not select before native state is known');
  state.stateReadyFor = 'probe:device';
  state.serverFetchedAt = 1; state.localCanHostBrowser = false;
  recover(); assert.equal(restoreCalls.length, 0, 'wait for local capability');
  state.localCanHostBrowser = true; recover(); recover();
  assert.equal(restoreCalls.length, 1, 'only one request while bridge is in flight');
  assert.equal(restoreCalls[0][0], 'tab.new');
  assert.equal(restoreCalls[0][1].windowId, page.globalId, 'restore remembered object, not first newtab');
  finishRestore({ ok: false }); await new Promise(setImmediate);
  recover(); assert.equal(restoreCalls.length, 2, 'failed bridge is retryable on next update');
  state.allTabs = [home, { ...page, live: true }]; state.activeId = 'page';
  finishRestore({ ok: true }); await new Promise(setImmediate);
  recover(); assert.equal(restoreCalls.length, 2, 'confirmed native selection ends recovery');
  assert(!pane.includes('!canHostBrowser()'), 'capability checks must identify a device');
  assert.match(pane, /if \(isCross\) await sendCmd\("conversation.activate"/,
    'local startup must not race remembered selection with newest-record activation');
  console.log('PASS: restart selection waits for readiness, restores remembered object, retries failure and falls back locally');
  console.log('PASS: replacement commit keeps native visibility; delayed old read cannot rewind selection');
}
async function handoffChecks() {
  const { EventEmitter } = require('node:events');
  const { createNewtabHandoff } = require('../main/cobrowserNewtabHandoff');
  const events = [];
  const make = id => {
    const wc = new EventEmitter(); wc.getURL = () => wc.url || 'about:blank';
    return { id, view: { webContents: wc, getVisible: () => true }, attached: true };
  };
  const old = make('home'), child = make('page');
  let selected = old, visible = true, painted;
  const controller = createNewtabHandoff({
    presentation: win => visible && selected === win ? conv : null,
    attached: win => win.attached,
    raise: () => { events.push('cover-on-top'); return true; },
    frame: () => new Promise(resolve => { events.push('await-frame'); painted = resolve; }),
    retire: win => events.push(`retire:${win.id}`), layout() {},
  });
  const deferredDestruction = [];
  const opening = {
    selfExecutorId: 'device', newtabHandoff: controller, createWindow: () => child,
    getWindow: id => id === child.id ? child : old, globalWindowId: id => id,
    consumeNewtab() {}, broadcastConvState() {},
    attachWindowToConv: () => {
      assert.deepEqual(events, ['cover-on-top'], 'cover must precede logical selection');
      selected = child;
      controller.afterLayout();
    },
    setImmediate: callback => deferredDestruction.push(callback), destroyWindow() {},
  };
  vm.createContext(opening);
  vm.runInContext(functionSource('openFromNewtab'), opening);
  assert.equal(opening.openFromNewtab(old, 'https://fixture.invalid/destination', 'user', 'probe'), child);
  assert.equal(deferredDestruction.length, 0, 'openFromNewtab must not destroy the old view on the next event-loop turn');
  assert.equal(controller.coverFor(old), conv, 'old pixels keep their foreground bounds/throttling');
  child.view.webContents.emit('dom-ready'); // bootstrap, not the destination
  controller.afterLayout();
  assert(!events.includes('await-frame'));
  child._bootstrapDone = true;
  child.view.webContents.url = 'https://fixture.invalid/destination'; // fake only, no navigation
  child.view.webContents.emit('dom-ready');
  controller.afterLayout();
  await Promise.resolve();
  assert(events.includes('await-frame'));
  assert(!events.includes('retire:home'), 'DOM ready alone cannot retire old pixels');
  // A redirect invalidates an in-flight frame from the previous document.
  child.view.webContents.emit('did-start-navigation', { isMainFrame: true });
  painted();
  await new Promise(setImmediate);
  controller.afterLayout();
  assert(!events.includes('retire:home'));
  child.view.webContents.emit('dom-ready');
  controller.afterLayout();
  await Promise.resolve();
  painted();
  await new Promise(setImmediate);
  child.attached = false;
  controller.afterLayout();
  assert(!events.includes('retire:home'), 'frame alone cannot retire cover while target is detached');
  child.attached = true;
  visible = false;
  assert.equal(controller.coverFor(old), null, 'hiding the pane hides the cover too');
  controller.afterLayout();
  assert(!events.includes('retire:home'));
  visible = true;
  controller.afterLayout();
  await Promise.resolve();
  assert(!events.includes('retire:home'), 'reattachment requires a fresh composited frame');
  painted();
  await new Promise(setImmediate);
  controller.afterLayout();
  assert.equal(events.at(-1), 'retire:home');
  assert.equal(controller.coverFor(old), null);
  assert.equal(child.view.webContents.listenerCount('dom-ready'), 0);
  assert.equal(old.view.webContents.listenerCount('destroyed'), 0);
  const old2 = make('home2'), child2 = make('page2');
  controller.begin(old2, child2);
  child2.view.webContents.emit('destroyed');
  assert.equal(events.at(-1), 'retire:home2', 'closing a pending target releases its retained cover');
  console.log('PASS: cover precedes selection; bootstrap/redirect/detachment cannot release it; painted attached target retires it');
}
async function firstPaintChecks() {
  const { EventEmitter } = require('node:events');
  const { createFirstPaintGate } = require('../main/cobrowserFirstPaint');
  for (const kind of ['newtab', 'bookmark']) {
    const wc = new EventEmitter();
    const win = { _navSeq: 0, view: { webContents: wc, getVisible: () => true } };
    const cover = { setVisible(v) { this.visible = v; }, setBackgroundColor(c) { this.color = c; }, setBounds() {} };
    let bootstrapped = false, resolveFrame, requests = 0, removed = 0;
    const gate = createFirstPaintGate({
      createCover: () => cover, mountCover: () => true,
      removeCover: () => { removed++; cover.setVisible(false); }, attached: () => true,
      eligible: () => bootstrapped,
      frame: () => { requests++; return new Promise(resolve => { resolveFrame = resolve; }); },
      layout() {}, color: () => '#191919',
    });
    gate.track(win);
    const prepare = () => gate.prepare(win, { x: 0, y: 0, width: 800, height: 600 }, true);
    prepare(); gate.afterLayout();
    assert(cover.visible, `${kind}: native pixels cover bootstrap before showing the page`);
    assert.equal(cover.color, '#191919');
    assert.equal(requests, 0, 'bootstrap about:blank is ineligible');
    bootstrapped = true; win._navSeq++;
    wc.emit('dom-ready'); prepare(); gate.afterLayout();
    await Promise.resolve();
    resolveFrame(false); // DOM ready / a nonempty blank capture is not first paint.
    await new Promise(setImmediate);
    assert(!gate.ready(win)); assert(cover.visible);
    prepare(); gate.afterLayout(); await Promise.resolve();
    win._navSeq++; // Navigation while the readback is in flight.
    resolveFrame(true); await new Promise(setImmediate);
    assert(!gate.ready(win)); assert(cover.visible);
    prepare(); gate.afterLayout(); await Promise.resolve();
    resolveFrame(true); await new Promise(setImmediate);
    assert(cover.visible, 'paint result cannot remove cover before the layout commit');
    prepare(); gate.afterLayout();
    assert(gate.ready(win)); assert(!cover.visible); assert.equal(removed, 1);
    assert.equal(wc.listenerCount('dom-ready'), 0);
  }
  const creation = functionSource('createWindow');
  assert(creation.indexOf('pageFirstPaint.track(win)') < creation.indexOf('mountPage(win, mainWin'),
    'all page creation paths register the gate before mounting');
  const layout = functionSource('applyBounds');
  assert(layout.indexOf('pageFirstPaint.prepare(') < layout.indexOf('win.view.setVisible(true)'),
    'opaque cover precedes even the throttle visibility refresh');
  assert(layout.indexOf('win.view.setVisible(onscreen)') < layout.indexOf('pageFirstPaint.afterLayout()'),
    'remove covers only after applying native page visibility');
  console.log('PASS: both newtab and bookmark stay covered through bootstrap, unpainted DOM, stale readback and layout commit');
}
commandChecks().then(rendererChecks).then(handoffChecks).then(firstPaintChecks).catch(error => { console.error(error); process.exitCode = 1; });
