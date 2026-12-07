import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { selectionRestoreTarget } from '../main/cobrowserSelectionRestore.js';

const preload = readFileSync(new URL('../bridge/cobrowserWebApiPreload.js', import.meta.url), 'utf8');
const capture = preload.slice(preload.indexOf('// BEGIN PAGE NAVIGATION'), preload.indexOf('// END PAGE NAVIGATION'));
import { isConversationNavModifier, isWorkspaceNavModifier, isWorkspaceDigitAliasModifier, parseMacModeStepKey, parseMacWorkspaceFoldKey, parseNavDigit } from '../src/utils/navModifiers.js';
for (const platform of ['darwin', 'win32', 'linux']) test(`page capture modifier matrix on ${platform}`, () => {
  const handlers = {}, messages = [];
  const context = vm.createContext({ isCobrowser: true, process: { platform },
    ipcRenderer: { send: (_channel, data) => messages.push(data) }, document: {},
    window: { addEventListener: (type, fn) => { handlers[type] = fn; } } });
  vm.runInContext(capture, context);
  for (let bits = 0; bits < 16; bits++) for (const [code, key] of [
    ['ArrowLeft','ArrowLeft'],['ArrowRight','ArrowRight'],['ArrowUp','ArrowUp'],['ArrowDown','ArrowDown'],
    ['Comma',','],['Period','.'],
    ...Array.from({length:9},(_,i)=>['Digit'+(i+1),String(i+1)]),
  ]) {
    let prevented = false;
    const e = { key, code, isTrusted: true,
      metaKey: !!(bits&1), ctrlKey: !!(bits&2), altKey: !!(bits&4), shiftKey: !!(bits&8),
      composedPath: () => [], preventDefault: () => { prevented = true; }, stopImmediatePropagation() {} };
    const opts = { isMac: platform === 'darwin' };
    const chatScroll = platform === 'darwin' && e.altKey && !e.metaKey && !e.ctrlKey && ['ArrowUp','ArrowDown'].includes(key);
    const macMode = parseMacModeStepKey(e, opts) !== 0 && (isWorkspaceNavModifier(e, opts) || isWorkspaceDigitAliasModifier(e, opts));
    const optionAlias = isWorkspaceDigitAliasModifier(e,opts) && (parseNavDigit(e) != null || ['ArrowLeft','ArrowRight'].includes(key));
    const wsArrowsOrDigits = isWorkspaceNavModifier(e, opts) && (
      parseNavDigit(e) != null || ['ArrowLeft','ArrowRight'].includes(key) ||
      (platform !== 'darwin' && ['ArrowUp','ArrowDown'].includes(key))
    );
    const convNav = isConversationNavModifier(e,opts) && (parseNavDigit(e) != null || ['ArrowLeft','ArrowRight'].includes(key));
    const expected = macMode || optionAlias || chatScroll || wsArrowsOrDigits || convNav;
    const before = messages.length; handlers.keydown(e);
    assert.equal(prevented, expected, JSON.stringify({ platform, code, key, bits }));
    assert.equal(messages.length-before, Number(expected));
  }
});

const panel = readFileSync(new URL('../src/components/ChatConversationPanel.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
test('browser remount applies queued selection once using fresh tab identities', () => {
  const start = panel.indexOf('  const onCobrowserNavStateChange = useCallback(');
  const end = panel.indexOf('\n  }, []);', start) + 11;
  const selected = [];
  const context = vm.createContext({ useCallback: fn => fn, cobrowserNavRef: { current: null }, pendingWorkspaceBrowserTabRef: { current: 'third' } });
  vm.runInContext(panel.slice(start, end) + '\nglobalThis.report = onCobrowserNavStateChange;', context);
  context.report({ keys: [], select: id => selected.push(id) });
  assert.deepEqual(selected, []);
  context.report({ keys: ['first', 'second', 'third'], select: id => selected.push(id) });
  context.report({ keys: ['first', 'second', 'third'], select: id => selected.push(id) });
  assert.deepEqual(selected, ['third']);
  context.pendingWorkspaceBrowserTabRef.current = 'closed';
  context.report({ keys: ['first', 'second'], select: id => selected.push(id) });
  assert.deepEqual(selected, ['third', 'first']);
});

test('browser persisted selection restores memory or first tab', async () => {
  const browser = readFileSync(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = browser.indexOf('    const target = selectionRestoreTarget(');
  const end = browser.indexOf('  }, [activeTabKey, paneActive', start);
  assert(start >= 0 && end > start, 'production restoration callback must exist');
  for (const [remembered, expected] of [['third', 'third'], ['', 'first'], ['closed', 'first']]) {
    const selected = [];
    const context = vm.createContext({
      selectionRestoreTarget,
      allTabs: ['first', 'second', 'third'].map(globalId => ({ globalId, localId: globalId, isCurrentDevice: true, live: false })),
      activeId: null, justClosed: new Set(), lsGet: () => remembered, activeTabKey: 'conversation',
      selectionRestoreRef: { current: null }, refreshStateRef: { current: () => {} }, cmdPayload: raw => raw,
      sendCmd: async (command, args) => { selected.push([command, args.windowId]); return { ok: true }; },
    });
    vm.runInContext('(function(){' + browser.slice(start, end) + '})()', context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(selected, [['tab.new', expected]]);
    assert.equal(context.selectionRestoreRef.current, null);
  }
});

test('page capture preserves editing and unrelated keys, and clears held hints', () => {
  const handlers = {}, messages = [];
  vm.runInNewContext(capture, { isCobrowser: true, process: { platform: 'darwin' },
    ipcRenderer: { send: (_channel, data) => messages.push(data) }, document: {},
    window: { addEventListener: (type, fn) => { handlers[type] = fn; } } });
  const event = { key: 'Meta', code: 'MetaLeft', isTrusted: true, metaKey: true,
    composedPath: () => [], preventDefault() { assert.fail('page key intercepted'); }, stopImmediatePropagation() {} };
  handlers.keydown(event);
  assert.equal(messages.length, 1);
  handlers.focusin({ composedPath: () => [{ tagName: 'INPUT' }] });
  assert.equal(messages.at(-1).type, 'keyup');
  const before = messages.length;
  for (const node of [{tagName:'INPUT'}, {tagName:'TEXTAREA'}, {isContentEditable:true}, {tagName:'SELECT'}])
    for (const key of ['ArrowLeft','ArrowRight','1','9'])
      handlers.keydown({...event,key,composedPath:()=>[node]});
  for (const key of ['F1','F2','F3','F12','a']) handlers.keydown({...event,key});
  handlers.keydown({...event,key:'1',isTrusted:false});
  assert.equal(messages.length, before);
});

test('mac page capture reserves Command backquote/project digits, Command D, and Command Escape even in editors', async () => {
  const handlers = {}, messages = [];
  vm.runInNewContext(capture, { isCobrowser: true, process: { platform: 'darwin' },
    ipcRenderer: { send: (_channel, data) => messages.push(data) }, document: { querySelectorAll: () => [] },
    setTimeout, clearTimeout,
    window: { addEventListener: (type, fn) => { handlers[type] = fn; } } });
  const base = { isTrusted: true, metaKey: true, ctrlKey: false, altKey: false, shiftKey: false,
    composedPath: () => [{tagName:'INPUT'}], preventDefault() { this.prevented = true; },
    stopImmediatePropagation() { this.stopped = true; } };
  for (const [key, shiftKey] of [['`', false], ['·', false], ['~', true]]) {
    const prefix = {...base, key, code:'Backquote', shiftKey};
    handlers.keydown(prefix);
    assert.equal(prefix.prevented, true, `physical Backquote with key=${key}`);
    handlers.keyup({...prefix});
  }
  const prefix = {...base, key:'·', code:'Backquote'};
  handlers.keydown(prefix);
  const digit = {...base, key:'1', code:'Digit1'};
  handlers.keydown(digit);
  assert.equal(digit.prevented, true);
  const docs = {...base, key:'d', code:'KeyD'};
  handlers.keydown(docs);
  assert.equal(docs.prevented, true);
  const esc = {...base, key:'Escape', code:'Escape'};
  handlers.keydown(esc);
  assert.equal(esc.prevented, true);
  assert.deepEqual(messages.map((item) => item.code), [
    'Backquote', 'Backquote', 'Backquote', 'Backquote', 'Backquote', 'Backquote',
    'Backquote', 'Digit1', 'KeyD', 'Escape',
  ]);
  const shiftEsc = {...base, key:'Escape', code:'Escape', shiftKey:true};
  handlers.keydown(shiftEsc);
  assert.equal(shiftEsc.prevented, undefined);
  assert.equal(messages.some((item) => item.code === 'Escape' && item.shiftKey), false);
  // Plain Esc in editable INPUT or defaultPrevented page must NOT be relayed
  const plainEscInInput = {...base, metaKey:false, key:'Escape', code:'Escape'};
  handlers.keydown(plainEscInInput);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(plainEscInInput.prevented, undefined);
  assert.equal(messages.some((item) => item.code === 'Escape' && !item.metaKey), false);
  const preventedPlainEsc = {...base, metaKey:false, key:'Escape', code:'Escape', composedPath: () => [{tagName:'DIV'}], defaultPrevented: true};
  handlers.keydown(preventedPlainEsc);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(messages.some((item) => item.code === 'Escape' && !item.metaKey), false);
  // Unhandled plain Esc on non-editable page relays keydown + keyup after macrotask
  const unhandledPlainEsc = {...base, metaKey:false, key:'Escape', code:'Escape', composedPath: () => [{tagName:'DIV'}], defaultPrevented: false};
  handlers.keydown(unhandledPlainEsc);
  await new Promise((r) => setTimeout(r, 5));
  handlers.keyup({...unhandledPlainEsc, type:'keyup'});
  assert.deepEqual(messages.slice(-2).map((item) => [item.type, item.code, item.metaKey]), [
    ['keydown', 'Escape', false],
    ['keyup', 'Escape', false],
  ]);
  const composingCount = messages.length;
  handlers.keydown({...prefix, isComposing:true});
  handlers.keydown({...prefix, keyCode:229});
  assert(messages.slice(composingCount).every((item) => item.type === 'keyup' && item.key === 'Meta'));
  handlers.blur();
  const before = messages.length;
  const afterBlur = {...base, key:'1', code:'Digit1'};
  handlers.keydown(afterBlur);
  assert.equal(messages.length, before); // prefix state was cleared; editable-page Command+1 keeps its old behavior
});

test('page relay preserves raw event data and clears only its own held hints', async () => {
  const { installPageNavigationRelay } = await import('../main/pageNavigationRelay.js');
  const { EventEmitter } = await import('node:events');
  const wc = new EventEmitter(); wc.ipc = new EventEmitter();
  const messages = [];
  installPageNavigationRelay(wc, () => ({ isDestroyed: () => false, send: (channel, data) => messages.push({channel,data}) }));
  wc.emit('did-start-loading'); assert.equal(messages.length, 0);
  const data = {type:'keydown',key:'!',code:'Digit1',repeat:true,metaKey:true,altKey:false,ctrlKey:false,shiftKey:true};
  wc.ipc.emit('browser:navigation-key',{sender:{}},data); assert.equal(messages.length,0);
  wc.ipc.emit('browser:navigation-key',{sender:wc},data);
  assert.deepEqual(messages[0],{channel:'browser:navigation-key',data});
  // Modified Shift/Ctrl/Alt Escape stays blocked; plain Escape and Command+Escape are allowed
  wc.ipc.emit('browser:navigation-key',{sender:wc},{type:'keydown',key:'Escape',code:'Escape',repeat:false,metaKey:false,altKey:false,ctrlKey:false,shiftKey:true});
  wc.ipc.emit('browser:navigation-key',{sender:wc},{type:'keydown',key:'Escape',code:'Escape',repeat:false,metaKey:false,altKey:false,ctrlKey:true,shiftKey:false});
  assert.equal(messages.length,1);
  wc.ipc.emit('browser:navigation-key',{sender:wc},{type:'keydown',key:'Escape',code:'Escape',repeat:false,metaKey:false,altKey:false,ctrlKey:false,shiftKey:false});
  assert.equal(messages.length,2);
  assert.equal(messages[1].data.code,'Escape');
  assert.equal(messages[1].data.metaKey,false);
  wc.ipc.emit('browser:navigation-key',{sender:wc},{type:'keydown',key:'Escape',code:'Escape',repeat:false,metaKey:true,altKey:false,ctrlKey:false,shiftKey:false});
  assert.equal(messages.length,3);
  assert.equal(messages[2].data.code,'Escape');
  assert.equal(messages[2].data.metaKey,true);
  wc.emit('blur'); assert.deepEqual(messages[3].data,{type:'keyup',key:'Meta'});
  wc.emit('destroyed'); assert.equal(messages.length,4);
});

test('composer native focus capability belongs only to the shell and installs once', async () => {
  const { installPageNavigationRelay } = await import('../main/pageNavigationRelay.js');
  const { EventEmitter } = await import('node:events');
  let focused = false, calls = 0;
  const host = { ipc: new EventEmitter(), isDestroyed: () => false, isFocused: () => focused,
    focus: () => { focused = true; calls++; }, send() {} };
  for (let i = 0; i < 2; i++) {
    const page = new EventEmitter(); page.ipc = new EventEmitter();
    installPageNavigationRelay(page, () => host);
    host.ipc.emit('browser:focus-chat-composer', { sender: page });
  }
  assert.equal(calls, 0);
  assert.equal(host.ipc.listenerCount('browser:focus-chat-composer'), 1);
  host.ipc.emit('browser:focus-chat-composer', { sender: host });
  host.ipc.emit('browser:focus-chat-composer', { sender: host });
  assert.equal(calls, 1);
});


test('top page and iframe mirrors consume Option digits and Option Left/Right in editors and clear hints', async () => {
  const { frameNavigationScript, NAVIGATION_BINDING } = await import('../main/pageNavigationRelay.js');
  for (const frame of [false,true]) for (const node of [{tagName:'INPUT'},{tagName:'TEXTAREA'},{isContentEditable:true}]) {
    const handlers={}, messages=[];
    const window={addEventListener:(type,fn)=>{handlers[type]=fn;}};
    window.top = frame ? {} : window;
    window[NAVIGATION_BINDING] = raw => messages.push(JSON.parse(raw).data);
    vm.runInNewContext(frame ? frameNavigationScript(true) : capture, {window,document:{},process:{platform:'darwin'},isCobrowser:true,
      ipcRenderer:{send:(_c,data)=>messages.push(data)}});
    const event={isTrusted:true,altKey:true,metaKey:false,ctrlKey:false,shiftKey:false,composedPath:()=>[node],
      preventDefault(){this.prevented=true;},stopImmediatePropagation(){this.stopped=true;}};
    handlers.keydown({...event,key:'Alt',code:'AltLeft'});
    assert.equal(messages.at(-1).key,'Alt');
    for(let n=1;n<=9;n++) for(const code of ['Digit','Numpad']) {
      const e={...event,key:'¡',code:code+n};const before=messages.length;
      handlers.keydown(e);assert.equal(e.prevented,true);assert.equal(e.stopped,true);assert.equal(messages.length-before,1);
    }
    for(const key of ['ArrowLeft','ArrowRight']) {
      const e={...event,key,code:key};const before=messages.length;
      handlers.keydown(e);assert.equal(e.prevented,true);assert.equal(e.stopped,true);assert.equal(messages.length-before,1);
      const shifted={...event,key,code:key,shiftKey:true};
      handlers.keydown(shifted);assert.equal(shifted.prevented,undefined);
    }
    for(const [code,key] of [['Comma','≤'],['Comma','《'],['Period','≥'],['Period','》']]) {
      const opt={...event,key,code};const before=messages.length;
      handlers.keydown(opt);assert.equal(opt.prevented,true);assert.equal(opt.stopped,true);assert.equal(messages.length-before,1);
      const cmdShift={...event,altKey:false,metaKey:true,shiftKey:true,key,code};const before2=messages.length;
      handlers.keydown(cmdShift);assert.equal(cmdShift.prevented,true);assert.equal(cmdShift.stopped,true);assert.equal(messages.length-before2,1);
      const optShift={...event,key,code,shiftKey:true};
      handlers.keydown(optShift);assert.equal(optShift.prevented,undefined);
    }
    for(const key of [' ','0','a']) {
      const e={...event,key,code:key==='0'?'Digit0':key};handlers.keydown(e);assert.equal(e.prevented,undefined);
    }
    handlers.keydown({...event,key:'Alt'});handlers.keyup({...event,key:'Alt',altKey:false});
    assert.equal(messages.at(-1).altKey,false);
    const before=messages.length;handlers.keydown({...event,key:'1',code:'Digit1',isTrusted:false});assert.equal(messages.length,before);
    const e={...event,key:'1',code:'Digit1',isComposing:true};handlers.keydown(e);assert.equal(e.prevented,undefined);
    const eArrow={...event,key:'ArrowLeft',code:'ArrowLeft',isComposing:true};handlers.keydown(eArrow);assert.equal(eArrow.prevented,undefined);
    const eMode={...event,key:'《',code:'Comma',isComposing:true};handlers.keydown(eMode);assert.equal(eMode.prevented,undefined);
  }
});


test('workspace capture handles Mac Comma/Period mode switching, Option Left/Right, and Option numpad digits while keeping non-Mac arrows', () => {
  const guard=panel.indexOf('if (!isShiftWorkspace && !isOptionAlias) return;');
  const source=panel.slice(panel.lastIndexOf('    const onKey = (e) => {',guard),panel.indexOf('    window.addEventListener("keydown", onKey, true);',guard));
  const jumps=[],steps=[];
  const ctx={isActiveRef:{current:true},isMac:()=>true,isWorkspaceNavModifier:e=>isWorkspaceNavModifier(e,{isMac:true}),
    isWorkspaceDigitAliasModifier:e=>isWorkspaceDigitAliasModifier(e,{isMac:true}),
    parseMacModeStepKey:e=>parseMacModeStepKey(e,{isMac:true}),parseNavDigit,
    stepWorkspaceFlatTab:(...args)=>{steps.push(args);return true;},jumpWorkspaceFlatTab:n=>jumps.push(n)};
  vm.runInNewContext(source+';globalThis.onKey=onKey',ctx);
  for(const [code,key] of [['Numpad2','ArrowDown'],['Numpad8','ArrowUp'],['Numpad4','ArrowLeft'],['Numpad6','ArrowRight'],['Digit1','¡']]) {
    const e={code,key,altKey:true,preventDefault(){this.prevented=true},stopPropagation(){}};
    ctx.onKey(e);assert.equal(e.prevented,true);
  }
  assert.deepEqual(jumps,[2,8,4,6,1]);assert.deepEqual(steps,[]);
  for(const [code,key] of [['ArrowLeft','ArrowLeft'],['ArrowRight','ArrowRight']]) {
    const e={code,key,altKey:true,preventDefault(){this.prevented=true},stopPropagation(){}};
    ctx.onKey(e);assert.equal(e.prevented,true);
  }
  for(const [mods,code,key] of [
    [{altKey:true},'Comma','≤'],[{altKey:true},'Period','≥'],
    [{altKey:true},'Comma','《'],[{altKey:true},'Period','》'],
    [{metaKey:true,shiftKey:true},'Comma','<'],[{metaKey:true,shiftKey:true},'Period','>'],
    [{metaKey:true,shiftKey:true},'Comma','《'],[{metaKey:true,shiftKey:true},'Period','》'],
  ]) {
    const e={code,key,...mods,preventDefault(){this.prevented=true},stopPropagation(){}};
    ctx.onKey(e);assert.equal(e.prevented,true,JSON.stringify({mods,code,key}));
  }
  assert.deepEqual(steps,[
    [-1,'tab'],[1,'tab'],
    [-1,'mode'],[1,'mode'],[-1,'mode'],[1,'mode'],
    [-1,'mode'],[1,'mode'],[-1,'mode'],[1,'mode'],
  ]);
  for(const [code,key,extra] of [
    ['ArrowUp','ArrowUp',{altKey:true}],['ArrowDown','ArrowDown',{altKey:true}],
    ['ArrowUp','ArrowUp',{metaKey:true,shiftKey:true}],['ArrowDown','ArrowDown',{metaKey:true,shiftKey:true}],
    ['Space',' ',{altKey:true}],['Digit0','º',{altKey:true}],
    ['Comma','<',{altKey:true,shiftKey:true}],['Period','>',{metaKey:true}],
    ['ArrowLeft','ArrowLeft',{altKey:true,shiftKey:true}],['ArrowLeft','ArrowLeft',{altKey:true,isComposing:true}],
    ['Comma','《',{altKey:true,isComposing:true}],['Period','》',{metaKey:true,shiftKey:true,keyCode:229}],
  ]) {
    ctx.onKey({code,key,...extra,preventDefault(){assert.fail('unrelated chord consumed: '+code)},stopPropagation(){}});
  }
  // Hidden/inert host or visible modal must not steal Option+ArrowLeft or mode keys
  ctx.chatBodyRef = { current: { getClientRects: () => [], closest: () => null } };
  ctx.onKey({code:'Comma',key:'≤',altKey:true,preventDefault(){assert.fail('hidden panel consumed')},stopPropagation(){}});
  ctx.chatBodyRef = { current: { getClientRects: () => [{}], closest: () => null } };
  ctx.hasVisibleAriaModal = () => true;
  ctx.onKey({code:'Comma',key:'≤',altKey:true,preventDefault(){assert.fail('modal bypassed')},stopPropagation(){}});
  // Windows/Linux keeps Alt+Shift+Up/Down for mode step and ignores Comma/Period
  const winSteps=[];
  const winCtx={isActiveRef:{current:true},isMac:()=>false,isWorkspaceNavModifier:e=>isWorkspaceNavModifier(e,{isMac:false}),
    isWorkspaceDigitAliasModifier:e=>isWorkspaceDigitAliasModifier(e,{isMac:false}),
    parseMacModeStepKey:e=>parseMacModeStepKey(e,{isMac:false}),parseNavDigit,
    stepWorkspaceFlatTab:(...args)=>{winSteps.push(args);return true;},jumpWorkspaceFlatTab(){}};
  vm.runInNewContext(source+';globalThis.onKey=onKey',winCtx);
  for(const key of ['ArrowUp','ArrowDown']) {
    const e={code:key,key,altKey:true,shiftKey:true,preventDefault(){this.prevented=true},stopPropagation(){}};
    winCtx.onKey(e);assert.equal(e.prevented,true);
  }
  winCtx.onKey({code:'Comma',key:'<',altKey:true,shiftKey:true,preventDefault(){assert.fail('win must not bind Comma')},stopPropagation(){}});
  assert.deepEqual(winSteps,[[-1,'mode'],[1,'mode']]);
});

test('Mac workspace folding handles Command Shift punctuation in both page bridges and releases Option typing', () => {
  const { frameNavigationScript } = vm.runInNewContext(
    readFileSync(new URL('../main/pageNavigationRelay.js', import.meta.url), 'utf8') + ';module.exports', { module: { exports: {} } },
  );
  for (const source of [capture, frameNavigationScript(true)]) {
    const handlers = {}, sent = [];
    const frame = { top: {}, addEventListener: (type, handler) => { handlers[type] = handler; },
      __flopsFrameNavigation: payload => sent.push(JSON.parse(payload).data) };
    vm.runInNewContext(source, { isCobrowser: true, process: { platform: 'darwin' },
      ipcRenderer: { send: (_channel, data) => sent.push(data) }, document: {}, window: frame });
    const event = { isTrusted: true, altKey: false, shiftKey: true, ctrlKey: false, metaKey: true,
      composedPath: () => [{ isContentEditable: true }], preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} };
    for (const [code, key, expected, extra] of [
      ['Equal', '+', 'minimize'],
      ['Equal', '=', 'minimize'],
      ['Equal', 'layout-specific', 'minimize'],
      ['BracketRight', '+', null],
      ['NumpadAdd', '+', null],
      ['Minus', '_', 'restore'],
      ['Minus', 'layout-specific', 'restore'],
      ['Slash', '-', null],
      ['NumpadSubtract', '-', null],
      ['Equal', 'Dead', null],
      ['Equal', '+', null, { ctrlKey: true }],
      ['Minus', '_', null, { isComposing: true }],
      ['Equal', '+', null, { shiftKey: false }],
      ['Equal', '±', null, { altKey: true, metaKey: false }],
      ['Minus', '–', null, { altKey: true, metaKey: false, shiftKey: false }],
      ['Minus', '_', null, { keyCode: 229 }],
    ]) {
      const e = { ...event, code, key, ...extra };
      assert.equal(parseMacWorkspaceFoldKey(e, { isMac: true }), expected);
      assert.equal(parseMacWorkspaceFoldKey(e, { isMac: false }), null);
      handlers.keydown(e);
      assert.equal(Boolean(e.prevented), Boolean(expected));
      if (expected) assert.equal(sent.at(-1).code, code);
    }
  }
});
