const {app,BrowserWindow,WebContentsView,ipcMain}=require('electron'),assert=require('assert/strict'),fs=require('fs'),path=require('path');
app.setPath('userData',process.argv.find(x=>x.startsWith('--user-data-dir=')).slice(16));app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1100,height:850,webPreferences:{preload:path.join(__dirname,'preload.cjs'),backgroundThrottling:false}});
 win.webContents.on('console-message',(_e,...a)=>console.log(...a));
 const js=s=>win.webContents.executeJavaScript(s),wait=ms=>new Promise(r=>setTimeout(r,ms));
 const until=async s=>{for(let i=0;i<150;i++){if(await js(s))return;await wait(20);}console.log('STATE',await js('({top:area().scrollTop,h:area().scrollHeight,c:area().clientHeight,focus:document.activeElement.outerHTML.slice(0,200)})'));throw Error('timeout '+s+' DOM '+await js('document.body.innerText.slice(0,500)'));};
 const checkpoints=[];const record=async name=>checkpoints.push({name,...await js('({top:area().scrollTop,height:area().scrollHeight,client:area().clientHeight,composerFocused:editor().contains(document.activeElement),outsideFocused:document.activeElement===outside()})')});
 const key=async(k,mod=['alt'],type='keyDown',repeat=false)=>{win.webContents.sendInputEvent({type,keyCode:k,modifiers:repeat?[...mod,"isautorepeat"]:mod});await wait(20);};
 try{
 // Keep user keystrokes/IME out of this probe; targeted input and native view
 // focus are still exercised without activating the application's OS window.
 await win.loadFile(path.join(__dirname,'index.html'));win.showInactive();win.webContents.focus();
 await js(`window.probeInputEvents=[];for(const type of ['compositionstart','compositionend','blur'])window.addEventListener(type,e=>window.probeInputEvents.push({type,trusted:e.isTrusted,window:e.target===window,t:performance.now()}),true);`);
 await until('!!document.querySelector(\'[data-panel="one"] [data-slate-editor][contenteditable="true"]\') && document.querySelector(\'[data-panel="one"] .chat-area-scroll\').scrollHeight>1500');
 await js(`window.area=()=>document.querySelector('[data-panel="one"] .chat-area-scroll');window.editor=()=>document.querySelector('[data-panel="one"] [data-slate-editor]');window.outside=()=>document.querySelector('#outside');window.bottom=()=>area().scrollHeight-area().clientHeight-area().scrollTop<=8;window.prep=()=>{area().scrollTo({top:500,behavior:'instant'});outside().focus();};void 0;`);
 console.log('DOM',await js('({height:area().clientHeight,scrollHeight:area().scrollHeight,display:getComputedStyle(area().parentElement).display})'));assert.ok(await js('area().clientHeight>100'));
 await js('editor().focus();area().scrollTo({top:700,behavior:"instant"})');await wait(100);await key('Up');await key('Up',['alt'],'keyUp');await until('area().scrollTop<650');assert.equal(await js('editor().contains(document.activeElement)'),true);
 for(const id of ['external-input','external-textarea']){
   await js('prep();document.getElementById('+JSON.stringify(id)+').focus()');await wait(150);
   const top=await js('area().scrollTop');await key('Up');await key('Up',['alt'],'keyUp');await until('area().scrollTop<'+(top-40));
 }
 await js('prep()');await wait(120);await key('Down');await key('Down',['alt'],'keyUp');await wait(60);await key('Down');await key('Down',['alt'],'keyUp');assert.equal(await js('editor().contains(document.activeElement)'),false,'smooth jump must not focus early');await until('bottom() && editor().contains(document.activeElement)');await record('double-down arrival');
 await js('outside().focus()');await key('Down');await key('Down',['alt'],'keyUp');assert.equal(await js('editor().contains(document.activeElement)'),true,'already bottom');
 await js('window.focusEvents=0;editor().addEventListener("focus",()=>window.focusEvents++);window.selBefore=[getSelection().anchorNode?.textContent,getSelection().anchorOffset,getSelection().focusOffset]');
 await key('Down');await key('Down',['alt'],'keyUp');assert.equal(await js('window.focusEvents'),0);assert.deepEqual(await js('[getSelection().anchorNode?.textContent,getSelection().anchorOffset,getSelection().focusOffset]'),await js('window.selBefore'));
 await js('prep()');await wait(400);await key('Down');for(let i=0;i<15;i++)await key('Down',['alt'],'keyDown',true);await key('Down',['alt'],'keyUp');assert.ok(await js('area().scrollTop>700'));assert.equal(await js('bottom()'),false,'hold is not double tap');
 await js('prep();editor().focus()');await wait(120);const before=await js('area().scrollTop');await key('Up',[]);await key('Up',[],'keyUp');await wait(200);assert.equal(await js('area().scrollTop'),before,'bare arrow edits');
 await js('prep();outside().dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}))');await key('Down');await key('Down',['alt'],'keyUp');await wait(200);assert.equal(await js('area().scrollTop'),500,'IME');await js('outside().dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}))');
 await js('prep()');await wait(400);await key('Down');await key('Down',['alt'],'keyUp');await key('Down');await key('Down',['alt'],'keyUp');await js('selectPanel("two")');await wait(500);assert.equal(await js('document.querySelector(\'[data-panel="one"]\').contains(document.activeElement)'),false,'inactive conversation');
 await js('selectPanel("one")');await wait(500);await js('prep()');await wait(150);await js('area().dispatchEvent(new WheelEvent("wheel",{deltaY:100}));area().scrollTo({top:area().scrollHeight,behavior:"smooth"})');await until('bottom() && editor().contains(document.activeElement)');
 await js('outside().focus();publishMessage()');await wait(350);assert.equal(await js('document.activeElement===outside()'),true,'new message auto-follow must not steal focus');
 await js('prep()');await wait(400);await key('Down');await key('Down',['alt'],'keyUp');await key('Down');await key('Down',['alt'],'keyUp');await js('publishMessage()');await until('bottom() && editor().contains(document.activeElement)');
 assert.equal(await js('probeInputEvents.filter(e=>e.trusted && (e.type.startsWith("composition") || e.window)).length'),0,'external IME/window blur must not contaminate the probe');
 // Exercise the actual isolated top-page preload and trusted main relay.
 const root=process.argv.find(x=>x.startsWith('--probe-root=')).slice(13);
 ipcMain.on('browser:popupScripts',e=>{e.returnValue={};});
 const view=new WebContentsView({webPreferences:{preload:path.join(root,'bridge/cobrowserWebApiPreload.js'),additionalArguments:['--flops-cobrowser'],backgroundThrottling:false}});
 win.contentView.addChildView(view);view.setBounds({x:910,y:0,width:180,height:300});
 const {installPageNavigationRelay,installFrameNavigation,NAVIGATION_BINDING}=require(path.join(root,'main/pageNavigationRelay.js'));
 // Lifecycle Meta keyups are cleanup, not a second consumption of an arrow.
 const relayEvents=[];const arrows=()=>relayEvents.filter(e=>e.key==='ArrowDown');view.webContents.ipc.on('browser:navigation-key',(_e,data)=>relayEvents.push(data));const relay=installPageNavigationRelay(view.webContents,()=>win.webContents);
 const page=path.join(__dirname,'page.html');fs.writeFileSync(page,'<!doctype html><input id="input"><textarea id="textarea"></textarea><div id="editable" contenteditable>editable</div><script>window.consumed=0;window.addEventListener("keydown",()=>window.consumed++);</script>');await view.webContents.loadFile(page);
 // Losing native view focus cancels the request, even if the animation reaches
 // bottom. This reproduces the old foreground probe's outside-focus symptom.
 await js('prep()');await wait(400);win.webContents.focus();
 await key('Down');await key('Down',['alt'],'keyUp');await key('Down');await key('Down',['alt'],'keyUp');
 assert.equal(await js('bottom()'),false,'blur control must interrupt an unfinished smooth jump');
 view.webContents.focus();await until('bottom()');
 assert.equal(await js('document.activeElement===outside()'),true,'native blur cancels pending composer focus');
 assert.equal(view.webContents.isFocused(),true,'cancelled jump must preserve the new native focus');
 await record('native blur cancellation');
 console.log('PASS native-blur control: arrived at bottom with outside focus as intended');
 for(const id of ['input','textarea','editable']){
   await js('prep()');await wait(400);await view.webContents.executeJavaScript('document.getElementById('+JSON.stringify(id)+').focus()');
   const before=arrows().length;view.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:['alt']});view.webContents.sendInputEvent({type:'keyUp',keyCode:'Down',modifiers:['alt']});await wait(300);
   assert.deepEqual(arrows().slice(before).map(e=>e.type),['keydown','keyup'],'one relay per arrow event');assert.ok(await js('area().scrollTop>550'));assert.equal(await view.webContents.executeJavaScript('window.consumed'),0,'page must not also consume');
 }
 await js('area().scrollTo({top:area().scrollHeight,behavior:"instant"})');await wait(100);await js('outside().focus()');
 view.webContents.focus();
 for(let i=0;i<50&&!view.webContents.isFocused();i++){await wait(20);view.webContents.focus();}
 assert.equal(view.webContents.isFocused(),true,'probe page must own native focus before testing its return');
 await view.webContents.executeJavaScript('document.getElementById("input").focus()');
 view.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:['alt']});view.webContents.sendInputEvent({type:'keyUp',keyCode:'Down',modifiers:['alt']});await wait(200);
 console.log('PAGE BOTTOM FOCUS',await js('editor().contains(document.activeElement)'),win.webContents.isFocused(),view.webContents.isFocused());
 assert.equal(await js('editor().contains(document.activeElement)'),true,'page bottom focuses actual composer');
 assert.equal(win.webContents.isFocused(),true,'native focus returns from embedded page');
 // The main DOM may still name the composer when a native page owns focus.
 view.webContents.focus();
 for(let i=0;i<50&&!view.webContents.isFocused();i++){await wait(20);view.webContents.focus();}
 assert.equal(view.webContents.isFocused(),true,'probe page must own native focus before testing its return');
 await view.webContents.executeJavaScript('document.getElementById("input").focus()');
 view.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:['alt']});view.webContents.sendInputEvent({type:'keyUp',keyCode:'Down',modifiers:['alt']});await wait(150);assert.equal(win.webContents.isFocused(),true,'stale DOM focus still reclaims native view');
 view.webContents.debugger.attach('1.3');
 await view.webContents.debugger.sendCommand('Page.enable');
 view.webContents.debugger.on('message',(_e,method,params)=>{if(method==='Runtime.bindingCalled'&&params.name===NAVIGATION_BINDING){const payload=JSON.parse(params.payload);if(payload.kind==='navigation'){relayEvents.push(payload.data);relay(payload.data);}}});
 await installFrameNavigation((method,params)=>view.webContents.debugger.sendCommand(method,params),true);
 await view.webContents.executeJavaScript('const frame=document.createElement("iframe");frame.srcdoc="<textarea id=inside></textarea><script>window.consumed=0;window.addEventListener(\\"keydown\\",()=>window.consumed++)<\\/script>";document.body.append(frame);void 0');await wait(200);
 await js('prep()');await wait(200);const frame=view.webContents.mainFrame.frames[0];view.webContents.focus();await frame.executeJavaScript('document.querySelector("textarea").focus()');
 const beforeFrame=arrows().length;view.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:['alt']});view.webContents.sendInputEvent({type:'keyUp',keyCode:'Down',modifiers:['alt']});await wait(300);
 assert.deepEqual(arrows().slice(beforeFrame).map(e=>e.type),['keydown','keyup'],'isolated iframe forwards each arrow event exactly once');assert.ok(await js('area().scrollTop>550'));assert.equal(await frame.executeJavaScript('window.consumed'),0);
 view.webContents.close();win.contentView.removeChildView(view);
 fs.writeFileSync(path.join(__dirname,'report.json'),JSON.stringify({checkpoints,inputEvents:await js('probeInputEvents'),relayEvents,position:await js('({top:area().scrollTop,height:area().scrollHeight,client:area().clientHeight})')},null,2));
 fs.writeFileSync(path.join(__dirname,'chat.png'),(await win.webContents.capturePage()).toPNG());console.log('PASS real panel / production CSS: Option, smooth double tap, bottom, hold, bare editing, IME, multiple conversations, manual arrival');app.exit(0);
 }catch(e){console.log('INPUT EVENTS',await js('window.probeInputEvents'));console.error(e);app.exit(1);}
});setTimeout(()=>{console.error('probe timeout');app.exit(1)},45000);
