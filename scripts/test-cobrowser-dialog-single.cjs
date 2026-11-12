'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), vm = require('node:vm');
const { installDialogs } = require('../main/cobrowserDialogs');
const { dialogForCard } = require('../main/cobrowserDialogPresentation');
function fixture() {
  const wc = new EventEmitter(); wc.ipc = new EventEmitter();
  wc.on('-run-dialog', function builtin() { /* disableDialogs showMessageBox */ throw Error('native UI'); });
  const frame = { url: 'https://fixture.invalid', isDestroyed: () => false, processId: 1, routingId: 2 };
  const changes = [], records = [], replies = [];
  const dialogs = installDialogs(wc, { runtimeVersion: '45.0.0', changed: p => changes.push(p), answered: r => records.push(r) });
  const open = (type = 'confirm', target = frame) => wc.emit('-run-dialog', { frame: target, dialogType: type, messageText: 'test', defaultPromptText: 'default' }, (...args) => replies.push(args));
  return { wc, frame, changes, records, replies, dialogs, open };
}
test('native callback is retained until an explicit answer, never duplicated', () => {
  const f = fixture(); f.open();
  assert.equal(f.replies.length, 0);
  const id = f.dialogs.pending.requestId;
  assert.equal(f.dialogs.answer({ accept: true, requestId: 'stale' }).ok, false);
  assert.equal(f.replies.length, 0);
  assert.equal(f.dialogs.answer({ accept: true, requestId: id }).ok, true);
  assert.deepEqual(f.replies, [[true, 'default']]);
  assert.equal(f.dialogs.answer({ accept: true, requestId: id }).ok, false);
  assert.equal(f.dialogs.pending, null);
});
test('queued frames have distinct IDs; late replies cannot accept a later dialog', () => {
  const f = fixture(); f.open(); const first = f.dialogs.pending.requestId; f.open();
  f.dialogs.answer({ accept: false, requestId: first });
  assert.notEqual(f.dialogs.pending.requestId, first);
  assert.equal(f.dialogs.answer({ accept: true, requestId: first }).ok, false);
  f.dialogs.answer({ accept: false }); assert.deepEqual(f.replies, [[false, ''], [false, '']]);
});
test('native prompt preserves empty, default and cancel values', () => {
  const f=fixture();
  for(const [answer,expected] of [[{accept:true,promptText:''},[true,'']],[{accept:true,promptText:null},[true,'default']],[{accept:false},[false,'']]]) {
    f.open('prompt');f.dialogs.answer(answer);assert.deepEqual(f.replies.at(-1),expected);
  }
});
test('navigation cancels only the affected frame; engine cancellation never reuses invalidated callbacks', () => {
  const f = fixture(); const child = { ...f.frame, processId: 3, routingId: 4 };
  f.open('confirm', child); f.open();
  f.wc.emit('did-start-navigation', { isMainFrame: false, frame: child });
  assert.deepEqual(f.replies, [[false, '']]); assert.ok(f.dialogs.pending);
  f.wc.emit('-cancel-dialogs', {}); assert.equal(f.dialogs.pending, null); assert.equal(f.replies.length, 1);
  f.wc.emit('destroyed');
  assert.equal(f.dialogs.setPolicy('ask'), false);
});
test('agent decisions require trusted main-process policy and leave an audit; reset restores asking', () => {
  const f = fixture(); f.dialogs.setPolicy('accept'); f.open();
  assert.deepEqual(f.replies, [[true, 'default']]); assert.equal(f.records[0].reason, 'agent-policy');
  f.dialogs.setPolicy('ask'); f.open(); assert.ok(f.dialogs.pending); f.dialogs.cancel('closed');
});
test('unsupported runtime refuses takeover explicitly', () => {
  const wc = new EventEmitter();
  assert.throws(() => installDialogs(wc, { runtimeVersion: '46.0.0' }), /creation refused/);
});
test('current and legacy owners render after JSON relay; CDP never claims ownership', () => {
  for (const via of ['electron', 'override']) {
    const p = JSON.parse(JSON.stringify({ via, requestId: 'r', type: 'prompt', defaultText: '中文' }));
    assert.equal(dialogForCard(p), p);
  }
  for (const p of [null, {}, { via: 'cdp' }]) assert.equal(dialogForCard(p), null);
});
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = require('acorn').parse(source, { ecmaVersion: 'latest' });
const fn = name => { const n = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name); return source.slice(n.start, n.end); };
test('CDP opening, closed and detach cannot erase a dialog owned by Electron', () => {
  let listener; const pending = { via: 'electron', requestId: 'r' };
  const win = { id: 'w', pendingDialog: pending, view: { webContents: { debugger: { attach() {}, on(_name, cb) { listener = cb; } } } } };
  const scope = { windows: new Map([['w', win]]), cdp: async () => {} };
  vm.createContext(scope); vm.runInContext(fn('ensureDebugger'), scope);
  assert(scope.ensureDebugger(win));
  listener({}, 'Page.javascriptDialogOpening', { type: 'confirm' }); listener({}, 'Page.javascriptDialogClosed', {});
  assert.equal(win.pendingDialog, pending);
});
const promptPreload = fs.readFileSync(require.resolve('../bridge/cobrowserDialogPreload'), 'utf8');
test('document-start installs the synchronous native function, never the execution Promise', () => {
  const native=function prompt(){return 'native answer';};
  const page={prompt(){throw Error('Electron stub');}};page.window=page;vm.createContext(page);
  vm.runInNewContext(promptPreload,{process:{argv:['--flops-cobrowser-dialogs'],isMainFrame:true},require:()=>({
    contextBridge:{executeInMainWorld({func,args}){page.native=args[0];return vm.runInContext(`(${func.toString()})(native)`,page);}},
    webFrame:{executeJavaScriptInIsolatedWorld(world,scripts,gesture,done){assert.equal(world,1002);assert.equal(gesture,false);done(native);return Promise.resolve(native);}},
  })});
  assert.equal(page.prompt(), 'native answer');assert.equal(page.prompt,native);
  const custom=()=> 'HTML modal';page.prompt=custom;assert.equal(page.prompt,custom);
});
test('a runtime losing synchronous initialization fails explicitly', () => {
  assert.throws(()=>vm.runInNewContext(promptPreload,{process:{argv:['--flops-cobrowser-dialogs'],isMainFrame:true},require:()=>({
    contextBridge:{executeInMainWorld(){throw Error('must not install');}},webFrame:{executeJavaScriptInIsolatedWorld:()=>Promise.resolve()},
  })}),/native prompt initialization failed/);
});
