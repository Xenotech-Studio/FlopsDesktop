// Shared extension of the two production-handler badge fixtures.
const path = require('path');
const assert = require('assert/strict');
const { installPageNavigationRelay } = require('../main/pageNavigationRelay');
exports.preload = `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('flopsCore',{platform:process.platform,browser:{onNavigationKey:cb=>{const listener=(_e,d)=>cb(d);ipcRenderer.on('browser:navigation-key',listener);return()=>ipcRenderer.removeListener('browser:navigation-key',listener)}}});`;
exports.verify = async ({ win, setup, snapshot, hints, workspace }) => {
  const { WebContentsView, app } = require('electron');
  const run = code => win.webContents.executeJavaScript(code);
  const wait = () => new Promise(r => setTimeout(r, 65));
  const page = new WebContentsView({ webPreferences: {
    preload: path.resolve(__dirname, '../bridge/cobrowserWebApiPreload.js'),
    sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true,
    additionalArguments: ['--flops-cobrowser'],
  } });
  const wc = page.webContents;
  wc.ipc.on('browser:popupScripts', e => { e.returnValue = null; });
  installPageNavigationRelay(wc, () => win.webContents);
  win.contentView.addChildView(page); page.setBounds({ x: 0, y: 280, width: 700, height: 100 });
  await wc.loadURL('data:text/html,' + encodeURIComponent(`<body tabindex="0"><button onclick="window.clicked=true">ordinary page</button><input><textarea></textarea><div contenteditable>edit</div><div id="shadow"></div><iframe srcdoc="<body tabindex='0'><input></body>"></iframe><script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<input>';window.keys=[];window.addEventListener('keydown',e=>keys.push(e.key));</script>`));
  win.setSize(800, 520); win.show(); win.focus();
  const mod = process.platform === 'darwin' ? 'meta' : 'alt';
  const modifiers = workspace ? [mod, 'shift'] : [mod];
  const modifierKey = process.platform === 'darwin' ? 'Meta' : 'Alt';
  const press = async (target, key, mods = modifiers, type = 'keyDown') => {
    target.sendInputEvent({ type, keyCode: key, modifiers: mods }); await wait();
  };
  const focus = async expression => {
    for (let attempt = 0; attempt < 20; attempt++) {
      app.focus({steal:true}); win.focus(); await wait(); wc.focus(); await wait();
      await wc.executeJavaScript(expression); await wait();
      if (wc.isFocused()) return;
    }
    assert.fail('Cannot focus page: '+expression);
  };
  const ordinary = 'document.body.focus()';
  const keys = ['Left', 'Right', ...(workspace ? ['Up', 'Down'] : []), ...Array.from({length:9},(_,i)=>String(i+1))];
  for (const key of keys) {
    await run(setup); win.webContents.focus(); await press(win.webContents, key);
    const expected = await run(snapshot);
    await run(setup); await focus(ordinary); await wc.executeJavaScript('window.keys=[]'); await press(wc, key);
    assert.deepEqual(await run(snapshot), expected, 'page/host parity: '+key);
    assert.deepEqual(await wc.executeJavaScript('window.keys'), [], 'navigation consumed before page handlers');
    await press(wc, key, modifiers, 'keyUp');
  }
  await focus(ordinary); await press(wc, workspace ? 'Shift' : modifierKey);
  assert(await run(hints), 'page modifier shows badges');
  await press(wc, modifierKey, [], 'keyUp');
  assert.equal(await run(hints), false, 'release clears badges');
  const editors = ['document.querySelector("input").focus()', 'document.querySelector("textarea").focus()',
    'document.querySelector("[contenteditable]").focus()', 'document.querySelector("#shadow").shadowRoot.querySelector("input").focus()',
    'document.querySelector("iframe").contentDocument.querySelector("input").focus()'];
  for (const editor of editors) {
    await run(setup); await focus(editor); const before = await run(snapshot);
    for (const key of keys) await press(wc, key);
    assert.deepEqual(await run(snapshot), before, 'editable retains navigation: '+editor);
    assert.equal(await run(hints), false, 'editable hides hints');
  }
  await focus('document.querySelector("input").focus()');
  await wc.executeJavaScript('document.querySelector("input").value=""');
  await press(wc, 'x', []);
  wc.sendInputEvent({type:'char',keyCode:'x',modifiers:[]});
  await press(wc, 'x', [], 'keyUp');
  assert.equal((await wc.executeJavaScript('document.querySelector("input").value')).toLowerCase(), 'x');
  await focus(ordinary);
  wc.sendInputEvent({type:'mouseDown',x:30,y:18,button:'left',clickCount:1});
  wc.sendInputEvent({type:'mouseUp',x:30,y:18,button:'left',clickCount:1}); await wait();
  assert.equal(await wc.executeJavaScript('window.clicked'), true, 'normal page click');
  // Subframes get the same bridge; synthetic page events never reach the host.
  await run(setup); await focus('document.querySelector("iframe").contentDocument.body.focus()');
  await press(wc, '1');
  const frameResult = await run(snapshot);
  await run(setup); win.webContents.focus(); await press(win.webContents, '1');
  assert.deepEqual(frameResult, await run(snapshot), 'iframe noneditable parity');
  await focus(ordinary); const before = await run(snapshot);
  await wc.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'2',code:'Digit2',metaKey:true,altKey:false,shiftKey:${!!workspace},bubbles:true}))`);
  await wait(); assert.deepEqual(await run(snapshot), before, 'untrusted events ignored');
  await press(wc, workspace ? 'Shift' : modifierKey); win.webContents.focus(); await wait();
  assert.equal(await run(hints), false, 'focus loss clears badges');
  win.contentView.removeChildView(page); wc.close();
  console.log('PASS cobrowser '+(workspace?'workspace':'conversation')+': '+keys.length+' native chords, badges, 5 editable targets, iframe, synthetic input, blur');
};
