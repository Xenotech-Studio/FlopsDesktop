// Run with Node; Electron uses synthetic media and a local WS, never user services.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const out = process.env.FLOPS_COMPOSER_EVIDENCE || fs.mkdtempSync('/tmp/flops-composer-dictation-');
if (!process.versions.electron) {
  fs.mkdirSync(out, {recursive:true});
  const config = require('../config/webpack.config');
  require('webpack')({...config, mode:'development', devtool:false,
    entry:path.join(__dirname,'fixtures/composer-dictation-renderer.jsx'),
    output:{path:out,filename:'bundle.js'}, plugins:[]}, (error, stats) => {
    if (error || stats.hasErrors()) { console.error(error || stats.toString('errors-only')); process.exitCode=1; return; }
    fs.writeFileSync(path.join(out,'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
    const env = {...process.env, FLOPS_COMPOSER_EVIDENCE:out}; delete env.ELECTRON_RUN_AS_NODE;
    const child = require('node:child_process').spawn(require('electron'),[__filename],{env,stdio:'inherit'});
    child.on('exit', code => { process.exitCode=code || 0; });
  });
} else {
  const {app,BrowserWindow} = require('electron');
  // Xvfb has no reliable GPU compositor; capturePage otherwise rejects with UnknownVizError.
  if (process.platform === 'linux') app.disableHardwareAcceleration();
  const {WebSocketServer} = require('ws');
  app.setPath('userData',path.join(out,'profile'));
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  const delay = ms => new Promise(r=>setTimeout(r,ms));
  let win, server;
  app.whenReady().then(async()=>{
    server = new WebSocketServer({host:'127.0.0.1',port:0});
    await new Promise(r=>server.once('listening',r));
    const messages=[];
    server.on('connection', socket=>{
      socket.send(JSON.stringify({type:'ready'}));
      socket.on('message',(data,binary)=>{
        if(binary) return;
        const msg=JSON.parse(data); messages.push(msg.type);
        if(msg.type==='finish') setTimeout(()=>{if(socket.readyState===1) socket.send(JSON.stringify({type:'done'}));},300);
      });
    });
    win = new BrowserWindow({width:1000,height:500,show:true,webPreferences:{backgroundThrottling:false}});
    const js = code=>win.webContents.executeJavaScript(code);
    const until = async code=>{for(let i=0;i<120;i++){if(await js(code))return;await delay(50);}throw Error('Timeout: '+code);};
    await win.loadFile(path.join(out,'index.html'),{query:{server:`http://127.0.0.1:${server.address().port}`}});
    await until('!!window.probe?.dictation');
    const point = selector=>js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});const r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
    const click = async selector=>{
      const p=await point(selector);
      assert.ok(await js(`document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(${p.x},${p.y}))`),selector+' hit target');
      win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});
      win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...p});await delay(100);
    };
    const clear = async()=>assert.equal(await js(`document.querySelectorAll('.composer-capture-status, .composer-pill > [role="status"], .composer-dictation-error').length`),0);
    await click('.composer-mic-button'); await until('probe.dictation.dictationState === "recording"'); await delay(300); await clear();
    fs.writeFileSync(path.join(out,'recording.png'),(await win.webContents.capturePage()).toPNG());
    await click('.attach-button'); await until('!!document.querySelector(".composer-attach-menu")');
    await click('.attach-button');
    await click('.send-button'); await until('probe.sends === 1 && probe.dictation.dictationState === "idle"');
    await click('.composer-mic-button'); await until('probe.dictation.dictationState === "recording"');
    await click('.composer-mic-button'); await until('probe.dictation.dictationState === "finalizing"'); await clear();
    await until('probe.dictation.dictationState === "idle"');
    // Real pointer events exercise long press, capture, leftward drag and release.
    const p=await point('.composer-mic-button');
    win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});await delay(350);
    win.webContents.sendInputEvent({type:'mouseMove',...p,x:p.x-350,button:'left'});await delay(100);
    win.webContents.sendInputEvent({type:'mouseUp',...p,x:p.x-350,button:'left',clickCount:1});
    await until('probe.dictation.locked && probe.dictation.dictationState === "recording"');await delay(300);await clear();
    fs.writeFileSync(path.join(out,'locked.png'),(await win.webContents.capturePage()).toPNG());
    await click('.send-button');await until('probe.sends === 2');
    assert.equal(await js('probe.dictation.dictationState'),'recording');
    await until('probe.sessions.at(-1)._leg === "active"');
    await click('.composer-mic-button');await until('!probe.dictation.locked');
    await until('probe.dictation.dictationState === "idle"');
    await click('.composer-mic-button');
    await until('probe.dictation.dictationState === "recording"');
    await js('probe.dictation.cancelLocalDictation()'); await until('probe.dictation.dictationState === "idle"');await clear();
    await js('probe.setLoading(true)');await until('!!document.querySelector(".send-button.is-stop")');
    await click('.send-button');await until('probe.stops === 1');
    assert.ok(messages.includes('finish'));
    fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({pass:true,messages,checks:['recording DOM clear','attachment click','send click','stop click','start/stop','long press slide lock','send while locked','unlock','cancel'],audio:'Chromium synthetic device'},null,2));
    console.log('PASS composer dictation; screenshots:',out);win.destroy();server.close();app.quit();
  }).catch(error=>{console.error(error);win?.destroy();server?.close();app.exit(1);});
}
