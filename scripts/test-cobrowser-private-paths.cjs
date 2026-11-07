'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const acorn = require('acorn');
const { fixture } = require('./private-browser-fixture.cjs');
const { navigationOverlay, navigationFailure } = require('../main/cobrowserNavigation');
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = acorn.parse(source, { ecmaVersion: 'latest' });
const functionSource = name => { const n = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name); assert(n, name); return source.slice(n.start, n.end); };
const PRIVATE_URL = 'https://private-sentinel.invalid/never-relay';
test('delayed ordinary bookmark/history menus cannot open over private UI', () => {
  let hidden = 0;
  const s = { embeddedPrivateBrowser: { blocksOrdinary: () => true }, hideChromeView: () => hidden++,
    ensureChromeView: () => assert.fail('ordinary UI must not be created'), sendChromePresent: () => assert.fail('ordinary data must not be presented') };
  vm.createContext(s);
  vm.runInContext(functionSource('showChromeView') + functionSource('applyChromeBounds'), s);
  for (const mode of ['bookmarks', 'bookmark', 'history', 'menu']) s.showChromeView('a', mode);
  s.applyChromeBounds({ width: 800, height: 600 });
  assert.equal(hidden, 5);
});
test('ordinary home cannot remain mounted or recover over a blank private start', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new'); await f.layout(1);
  const ordinary = { view: { webContents: { isDestroyed: () => false }, setVisible(v) { this.visible = v; } } };
  f.host.contentView.addChildView(ordinary.view);
  const s = { navigationOverlay, embeddedPrivateBrowser: f.controller, getMainWindow: () => f.host,
    viewAttached: (h, v) => h.contentView.children.includes(v), logView() {} };
  vm.createContext(s);
  vm.runInContext(functionSource('detachPage') + functionSource('mountPage'), s);
  assert.equal(s.mountPage(ordinary, f.host, 'late-recovery'), false);
  assert.equal(ordinary.view.visible, false);
  assert(!f.host.contentView.children.includes(ordinary.view));
  assert.equal(s.mountPage(ordinary, f.host, 'second-recovery'), false);
  assert(!f.host.contentView.children.includes(ordinary.view));
  assert(f.controller.blocksOrdinary()); // blank native view is hidden, reservation remains
});
async function setup(mode) {
  const f = fixture(); await f.call('bind'); await f.call('new'); await f.layout(1);
  const privateId = f.state().active;
  await f.call('navigate', { id: privateId, url: PRIVATE_URL });
  if (mode === 'switching') { await f.call('select', { selected: false }); await f.call('select', { selected: true }); await f.layout(3); await f.layout(2, { visible: false }); }
  const effects = [], outgoing = [];
  const wc = { getURL: () => 'https://ordinary.invalid/', getTitle: () => 'ordinary', isLoading: () => false,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false }, isDestroyed: () => false,
    capturePage: async () => ({ toPNG: () => Buffer.from('ordinary-pixels'), toJPEG: () => Buffer.from('ordinary-pixels'), isEmpty: () => false }) };
  const ordinary = { id: 'ordinary', view: { webContents: wc }, url: wc.getURL(), title: 'ordinary', ownerConversationId: 'a', sharedWith: new Set(), executorId: 'test' };
  const windows = new Map(mode === 'private-only' ? [] : [['ordinary', ordinary]]);
  const conv = { windowIds: [...windows.keys()], activeWindowId: windows.size ? 'ordinary' : null, agentWindowId: windows.size ? 'ordinary' : null, visible: false, followAgent: true };
  const target = () => windows.get(conv.activeWindowId) || null;
  const guard = win => { assert.equal(win, ordinary, 'ordinary operation must never receive a private view'); effects.push(win.id); };
  const sandbox = { navigationOverlay, navigationFailure, Buffer, console, Set, Map, Promise, windows, convs: new Map([['a', conv]]), selfExecutorId: 'test', GLOBAL_GROUP: 'global',
    normalizeObjectId: x => String(x || '').replace(/^test:/, ''), groupKeyOf: x => x, globalWindowId: x => `test:${x}`,
    getConv: () => conv, touchConv() {}, nowMs: () => 1000, historyIntent: x => x, fetchConvRecords: async () => [],
    activeWindowOf: target, agentWindowOf: target, ensureAgentWindow: async () => target(), ensureActiveWindow: async () => target(),
    handleDialog: async w => { guard(w); return { ok: false }; }, destroyConversationResources() { windows.clear(); return true; },
    consumedNewtabs: () => new Set(), windowSummary: w => ({ id: w.id, url: w.url }),
    pruneDeadWindows() {}, isDefaultPageWindow: () => false, isNewtabId: () => false, isBlankPage: () => false,
    pendingRestores: new Map(), pendingNewtabPublications: new Map(), activeWaits: new Map(),
    detachWindowFromConv: (_cid, id) => { assert.notEqual(windows.get(id)?.id, privateId); },
    destroyWindow: id => { assert.notEqual(windows.get(id)?.id, privateId); },
    alignLocalOrder: (current, order) => current.filter(x => order.includes(x)),
    restoreSession: async id => windows.get(id) || null, normalizeUrl: x => x, homePageUrl: () => 'flops://newtab',
    broadcastConvState: () => outgoing.push(sandbox.convWindowsPayload(conv)),
    MUTATING_COMMANDS: new Set(['navigate','click','hover','type','press_key','scroll','tab.close','tab.activate']), COMMAND_LABELS: {},
    hasArea: () => false, waitMs: async () => {}, waitForIdle: async w => guard(w),
    capturePng: async w => { guard(w); return 'ordinary-pixels'; }, captureViewportStill: async w => { guard(w); return 'ordinary-still'; },
    ensureDebugger: w => { guard(w); return true; }, cdp: async w => { guard(w); return { data: 'ordinary-pixels' }; },
    jsInWin: async w => { guard(w); return { w: 800, h: 600 }; },
    frameClient: async w => { guard(w); return { codec: 'jpeg' }; }, startFrameStream: async w => { guard(w); return true; },
    takeFrame: async w => { guard(w); return { base64: 'ordinary-frame' }; }, stopFrameStream: w => guard(w),
    syncEnabled: () => true, syncDirty: new Set([...windows.keys(), privateId]), syncRemoved: new Set(),
    scheduleSync() {}, postSync: async payload => { outgoing.push(payload); return null; },
  };
  vm.createContext(sandbox);
  for (const name of ['getWindow','resolveWindow','convWindowsPayload','runCommand','execCommandWithoutMaintenance','syncableWindow','windowRecord','flushSync']) vm.runInContext(functionSource(name), sandbox);
  return { f, privateId, sandbox, conv, ordinary, effects, outgoing, guard };
}
const directId = ['read','query','screenshot','wait.change','navigate','click','hover','type','press_key','scroll'];
const others = ['tab.list','windows.forConversation','conversations.forWindow','get_state','wait.cancel','wait','tab.new','tab.close','tab.activate','tab.reorder','window.share','window.unshare','window.reap','view.viewportStill','frame.grab','frame.start','frame.next','frame.stop','input.click','input.move','input.scroll','input.key','input.type','showdoc.answer','dialog.handle','group.destroy','conversation.clearStorage'];
for (const mode of ['private-only','mixed','switching']) {
  for (const command of [...directId, ...others]) test(`${mode}: ${command} cannot discover/access private tabs`, async () => {
    const { f, privateId, sandbox: s, outgoing } = await setup(mode);
    const args = { id: privateId, window_id: privateId, windowId: privateId, wait_id: 'unknown', order: [`test:${privateId}`], url: 'https://ordinary.invalid/' };
    const result = await s.runCommand(command, args, 'a', { origin: 'agent', conversationId: 'a' });
    for (const data of [result, ...outgoing]) {
      const text = JSON.stringify(data);
      assert(!text.includes(PRIVATE_URL)); assert(!text.includes('PRIVATE-SENTINEL-TITLE'));
      // Echoing a caller-supplied ID in an unknown-window error is not discovery.
      if (['tab.list','windows.forConversation','get_state','frame.grab','frame.start','frame.next','view.viewportStill'].includes(command)) assert(!text.includes(privateId));
    }
    if (directId.includes(command)) assert.equal(result.ok, false);
    assert.equal(f.pages[0].webContents.getURL(), PRIVATE_URL); assert(!f.pages[0].webContents.dead);
  });
  for (const command of ['navigate','click','hover','type','press_key','scroll','tab.close','tab.activate']) test(`${mode}: agent preflight ${command}`, async () => {
    const { privateId, sandbox: s } = await setup(mode);
    const result = await s.execCommandWithoutMaintenance(command, { window_id: privateId }, { origin: 'agent', conversationId: 'a' });
    assert.equal(result.ok, false); assert.equal(result.error, `no such window: ${privateId}`);
  });
  test(`${mode}: metadata sync sends no private record`, async () => {
    const { sandbox: s, outgoing, privateId } = await setup(mode); await s.flushSync();
    assert(!JSON.stringify(outgoing).includes(privateId)); assert(!JSON.stringify(outgoing).includes(PRIVATE_URL));
  });
  test(`${mode}: application debugger/capture uses only ordinary WebContents`, async () => {
    const { sandbox: s, ordinary } = await setup(mode);
    s.windows.set(ordinary.id, ordinary);
    // Actual capture helper: any fallback remains bound to the supplied ordinary wc.
    vm.runInContext(functionSource('capturePng'), s);
    assert.equal(await s.capturePng(ordinary), 'ordinary-pixels');
    s.ensureDebugger = () => false;
    assert.equal(await s.capturePng(ordinary), Buffer.from('ordinary-pixels').toString('base64'));
    assert(!functionSource('capturePng').includes('getMainWindow'));
  });
  for (const name of ['ensureDebugger','cdp','cdpBounded','jsInWin','jsInWinBounded','capturePng','captureViewportStill','captureViewportStillFresh']) test(`${mode}: ${name} rejects a private view object`, async () => {
    const { sandbox: s, f, privateId } = await setup(mode);
    vm.runInContext(functionSource(name), s);
    const value = { id: privateId, view: f.pages[0] };
    if (['cdp','jsInWin','capturePng'].includes(name)) await assert.rejects(s[name](value), /window unavailable/);
    else { const result = await s[name](value); assert(result === false || result === null || result.__error === 'window unavailable'); }
  });
  test(`${mode}: ordinary broadcasts exclude private metadata`, async () => {
    const { sandbox: s, outgoing, privateId } = await setup(mode);
    Object.assign(s, { chromeView: { visible: false }, getMainWindow: () => ({ webContents: { send: (_channel, data) => outgoing.push(data) } }) });
    vm.runInContext(functionSource('broadcastConvState'), s); s.broadcastConvState('a');
    assert(!JSON.stringify(outgoing).includes(privateId)); assert(!JSON.stringify(outgoing).includes(PRIVATE_URL));
  });
  test(`${mode}: private IPC rejects agents, pages, iframes and wrong owner`, async () => {
    const { f, privateId } = await setup(mode);
    for (const action of ['bind','layout','new','select','navigate','activate','close','permission','devtools','unbind']) {
      const payload = { conversationId: 'a', owner: 'owner-a', action, id: privateId };
      assert.equal((await f.invoke(payload, f.pages[0].webContents)).ok, false);
      assert.equal((await f.invoke(payload, f.host.webContents, {})).ok, false);
      if (action !== 'bind') assert.equal((await f.invoke({ ...payload, owner: 'forged' })).ok, false);
    }
  });
  test(`${mode}: HTTP bridge including forged origin:user cannot dispatch private IPC`, async () => {
    const { sandbox: s, privateId } = await setup(mode); const { EventEmitter } = require('node:events');
    let receive;
    Object.assign(s, { bridgeInfo: null, bridgeServer: null, crypto: require('node:crypto'), startMaintenanceTimer() {},
      process: { env: {} }, execCommand: (cmd, args, ctx) => s.runCommand(cmd, args, 'a', ctx),
      http: { createServer(fn) { receive = fn; return { on() {}, listen(_p, _h, callback) { callback(); }, address: () => ({ port: 1 }) }; } } });
    vm.runInContext(functionSource('startBridgeServer'), s); const info = await s.startBridgeServer();
    for (const origin of ['agent','user']) {
      const request = new EventEmitter(); request.method = 'POST'; request.url = '/exec'; request.headers = { 'x-flops-browser-token': info.token };
      const result = new Promise(resolve => receive(request, { writeHead() {}, end(body) { resolve(JSON.parse(body)); } }));
      request.emit('data', JSON.stringify({ origin, command: 'cobrowserPrivate:embedded', args: { action: 'navigate', id: privateId } })); request.emit('end');
      assert.equal((await result).ok, false);
    }
  });
  // Each wiring boundary gets a separate assertion (not one omnibus regex test).
  for (const [name, check] of [
    ['relay whitelist', () => { const x = fs.readFileSync(require.resolve('../python_core/shared/service/runtime_service.py'),'utf8'); assert(!x.includes('cobrowserPrivate')); }],
    ['server queries', () => { const x = fs.readFileSync(require.resolve('../../backend/agent/tools/cobrowser_store.py'),'utf8'); assert(!x.includes('cobrowserPrivate')); assert(x.includes('def list_conversation_windows')); assert(x.includes('def get_window')); }],
    ['history', () => assert(!fs.readFileSync(require.resolve('../main/cobrowserPrivateEmbedded'),'utf8').includes('bindHistory('))],
    ['favicon', () => assert(!fs.readFileSync(require.resolve('../main/cobrowserPrivateEmbedded'),'utf8').includes('page-favicon-updated'))],
    ['site inventory', () => { assert.match(source, /tabs: \(\) => \[\.\.\.windows.values\(\)\]/); assert.match(source, /session: \(\) => session.fromPartition\(BROWSER_PARTITION\)/); }],
    ['ordinary presentedWindow', () => assert(!functionSource('presentedWindow').includes('Private'))],
    ['private publish destination', () => { const x = fs.readFileSync(require.resolve('../main/cobrowserPrivateEmbedded'),'utf8'); assert.match(x, /host.webContents.send\('cobrowserPrivate:state'/); assert(!x.includes('browser:state')); assert(!x.includes('fetch(')); }],
  ]) test(`${mode}: ${name} boundary`, async () => { await setup(mode); check(); });
}
test('conversation partitions differ; hide preserves; last close destroys only that conversation', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new'); await f.layout(1);
  await f.call('bind', { conversationId: 'b', owner: 'owner-b' }); await f.call('new', { conversationId: 'b', owner: 'owner-b' });
  assert.notEqual(f.sessions[0].partition, f.sessions[1].partition);
  await f.layout(2, { visible: false }); assert.equal(f.sessions[0].cleared.length, 0);
  await f.call('close'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sessions[0].cleared.length, 4); assert.equal(f.sessions[1].cleared.length, 0);
});
test('stale geometry/unmounted owner cannot reveal private views; pointers stay ordinary', async () => {
  const { f, conv } = await setup('mixed'); const pointers = [conv.activeWindowId, conv.agentWindowId];
  await f.layout(10, { visible: false }); await f.layout(9);
  assert.equal(f.pages[0].visible, false);
  await f.call('unbind', { sequence: 11 }); assert.equal((await f.call('bind')).ok, false);
  assert.deepEqual([conv.activeWindowId, conv.agentWindowId], pointers);
});
test('late proxy creation cannot resurrect a retired owner', async () => {
  let release; const f = fixture({ applyProxy: () => new Promise(r => { release = r; }) });
  await f.call('bind'); const opening = f.call('new'); await new Promise(r => setImmediate(r));
  await f.call('unbind', { sequence: 1 }); release(); assert.equal((await opening).ok, false); assert.equal(f.pages.length, 0);
});
test('late ordinary layout stays offscreen while private group is selected; casting retains ordinary geometry', async () => {
  const { f, sandbox: s, ordinary, conv } = await setup('mixed');
  const hidden = { x: -10000, y: -10000, width: 800, height: 600 };
  Object.assign(s, { embeddedPrivateBrowser: f.controller, hiddenBoundsFor: () => hidden, logView() {}, hasArea: () => true });
  let actual; ordinary.view.getBounds = () => actual || hidden; ordinary.view.setBounds = b => { actual = b; };
  vm.runInContext(functionSource('pageBounds') + functionSource('presentingConvForWindow') + functionSource('presentedWindow'), s);
  conv.visible = true; conv.bounds = { width: 800, height: 600 };
  const visible = { x: 0, y: 0, width: 800, height: 600 };
  s.pageBounds(ordinary, visible, 'late-recovery'); assert.equal(actual.x, -10000);
  assert.equal(s.presentingConvForWindow('ordinary'), null); assert.equal(s.presentedWindow(), ordinary);
  ordinary._castHosted = true; s.pageBounds(ordinary, visible, 'cast'); assert.equal(actual.x, 0);
  assert(f.pages[0].visible); // Following ordinary agent operations never selects ordinary UI.
});
