// Called from the production-handler / production-CSS workspace badge probe.
const assert = require('node:assert/strict');
const path = require('node:path');
exports.verify = async ({ win }) => {
  if (process.platform !== 'darwin') return;
  const { WebContentsView } = require('electron');
  const { installPageNavigationRelay, installFrameNavigation, NAVIGATION_BINDING } = require('../main/pageNavigationRelay.js');
  const run = code => win.webContents.executeJavaScript(code);
  const tick = () => run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  const until = async code => { for (let n=0;n<100;n++) { if(await run(code)) return; await tick(); } assert.fail(code); };
  const press = async (target,key,modifiers=['alt'],type='keyDown') => {target.sendInputEvent({type,keyCode:key,modifiers});if(type==='keyDown'&&/^[1-9]$/.test(key))target.sendInputEvent({type:'char',keyCode:'¡',modifiers});await tick();};
  const setup = 'window.state.activeModes=["coplanner"];window.state.coplanner={ids:Array.from({length:9},(_,i)=>"option-"+(i+1)),activeId:"option-1"};window.renderMode("coplanner")';
  await run(setup);win.webContents.focus();
  await run('window.optionInput=document.createElement("input");document.body.append(optionInput);optionInput.focus()');
  await press(win.webContents,'Alt');
  await until('document.querySelectorAll(".workspace-tab-cmd-badge-layer > span").length>0');
  assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer svg").length'),0,'Option badges are numbers only');
  for (const tag of ['input','textarea','div']) {
    await run(`optionInput.remove();window.optionInput=document.createElement(${JSON.stringify(tag)});if(${JSON.stringify(tag)}==='div')optionInput.contentEditable='true';document.body.append(optionInput);optionInput.focus()`);
    for(let n=1;n<=9;n++) {await press(win.webContents,String(n));await press(win.webContents,String(n),['alt'],'keyUp');assert.equal(await run('state.coplanner.activeId'),'option-'+n);}
    assert.equal(await run('optionInput.value ?? optionInput.textContent'),'','no Option special characters');
  }
  const before=await run('JSON.stringify(state)');
  for(const key of ['Left','Right','Up','Down','Space','0']) await press(win.webContents,key);
  assert.equal(await run('JSON.stringify(state)'),before,'Option arrows/Space/0 are not workspace navigation');
  await press(win.webContents,'Alt',[],'keyUp');
  await until('!document.querySelector(".workspace-tab-cmd-badge-layer")');
  await run('state.coplanner.activeId="option-2";window.renderMode("coplanner")');
  await press(win.webContents,'Shift',['meta','shift']);
  await until('!!document.querySelector(".workspace-tab-cmd-badge-layer svg")');
  await press(win.webContents,'Shift',[],'keyUp');
  await run('optionInput.remove()');

  const view=new WebContentsView({webPreferences:{preload:path.resolve(__dirname,'../bridge/cobrowserWebApiPreload.js'),additionalArguments:['--flops-cobrowser'],sandbox:true,contextIsolation:true,backgroundThrottling:false}});
  const wc=view.webContents;wc.ipc.on('browser:popupScripts',e=>{e.returnValue=null;});
  let relays=0;
  wc.ipc.on('browser:navigation-key',()=>relays++);
  const relay=installPageNavigationRelay(wc,()=>win.webContents);
  win.contentView.addChildView(view);view.setBounds({x:0,y:300,width:700,height:150});
  await wc.loadURL('data:text/html,'+encodeURIComponent('<input><textarea></textarea><div contenteditable>edit</div><script>window.keys=[];window.addEventListener("keydown",e=>keys.push(e.key));</script>'));
  wc.debugger.attach('1.3');await wc.debugger.sendCommand('Page.enable');
  wc.debugger.on('message',(_e,method,params)=>{if(method==='Runtime.bindingCalled'&&params.name===NAVIGATION_BINDING){const payload=JSON.parse(params.payload);if(payload.kind==='navigation'){relays++;relay(payload.data);}}});
  await installFrameNavigation((method,params)=>wc.debugger.sendCommand(method,params),true);
  await wc.executeJavaScript('window.frameReady=new Promise(resolve=>{const f=document.createElement("iframe");f.onload=resolve;f.srcdoc=\'<input><textarea></textarea><div contenteditable>edit</div><script>window.keys=[];window.addEventListener("keydown",e=>keys.push(e.key));<\\/script>\';document.body.append(f)});void 0');
  await wc.executeJavaScript('frameReady.then(()=>true)');
  for(const target of [wc,wc.mainFrame.frames[0]]) for(const selector of ['input','textarea','[contenteditable]']) {
    await run(setup);wc.focus();await target.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).focus();window.keys=[]`);
    await press(wc,'Alt');await until('document.body.classList.contains("workspace-tab-cmd-badge-on")');
    assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer svg").length'),0);
    await target.executeJavaScript('window.keys=[]');
    for(let n=1;n<=9;n++) {
      const before=relays;await press(wc,String(n));await press(wc,String(n),['alt'],'keyUp');
      await until('state.coplanner.activeId==="option-'+n+'"');
      assert.equal(relays-before,2,'one relay per native down/up');
    }
    assert.deepEqual(await target.executeJavaScript('window.keys'),[],'page does not also consume');
    assert.equal(await target.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).value ?? document.querySelector(${JSON.stringify(selector)}).textContent`),selector==='[contenteditable]'?'edit':'');
    await press(wc,'Alt',[],'keyUp');await until('!document.querySelector(".workspace-tab-cmd-badge-layer")');
  }
  wc.close();win.contentView.removeChildView(view);
  console.log('PASS Option digits: 1..9, editable shell/top-page/iframe, single consumption, numbers-only badges, release, original CmdShift badges');
};
