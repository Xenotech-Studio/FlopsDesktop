// electron scripts/test-cobrowser-view-recovery.js --user-data-dir=<system-temp>/flops-probe-<uuid> --cobrowser-presentation-diagnostics
// Real Electron, current module, isolated data. No user instance or production network.
const { app, BrowserWindow, nativeImage, systemPreferences } = require('electron');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile.startsWith(path.join(os.tmpdir(), 'flops-probe-'))) throw Error('isolated --user-data-dir required');
if (!app.commandLine.hasSwitch('cobrowser-presentation-diagnostics')) throw Error('explicit diagnostics switch required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const file = path.resolve(__dirname, '../main/browserView.js');
const mod = new Module(file, module); mod.filename = file; mod.paths = Module._nodeModulePaths(path.dirname(file));
mod._compile(fs.readFileSync(file, 'utf8') + '\nmodule.exports.probe = { windows, convs, applyBounds, moveToCastHost, returnFromCastHost, castHosted };', file);
const browser = mod.exports, p = browser.probe;
const wait = ms => new Promise(r => setTimeout(r, ms));
const ctx = { origin: 'user', conversationId: 'recovery-probe' };
const cmd = (c, a = {}) => browser.execCommand(c, a, ctx);
let shell;
const attached = w => shell.contentView.children.includes(w.view);
function check(w) {
  assert.ok(attached(w), 'foreground attached'); assert.equal(w.view.getVisible(), true);
  assert.equal(w.view.webContents.getBackgroundThrottling(), false);
  assert.deepEqual(w.view.getBounds(), { x: 20, y: 60, width: 800, height: 500 });
}
async function until(fn) { for (let n=0;n<100;n++) { if (fn()) return; await wait(30); } throw Error('recovery timeout'); }
async function failReturn(w, count) {
  assert.ok(p.moveToCastHost(w));
  const add = shell.contentView.addChildView;
  let failures = 0;
  shell.contentView.addChildView = function(view, ...args) {
    if(view === w.view && failures < count) { failures++; throw Error('injected return failure'); }
    return add.call(this, view, ...args);
  };
  p.applyBounds();
  assert.equal(w._castHosted, true, 'cast ownership survives failed return');
  assert.ok(p.castHosted.has(w.id));
  await until(() => attached(w));
  shell.contentView.addChildView = add;
  check(w); assert.equal(w._castHosted, false); assert.equal(failures, count);
  console.log('PASS automatic return recovery', { failures, wcId:w.view.webContents.id });
}
app.on('window-all-closed', () => {});
setTimeout(()=>{console.error('timeout'); app.exit(2)},90000).unref();
app.whenReady().then(async()=>{
  console.log('probe', {pid:process.pid, profile});
  shell = new BrowserWindow({show:false,width:900,height:650,webPreferences:{backgroundThrottling:false}});
  await shell.loadURL('data:text/html,<body style="background:magenta">shell</body>'); shell.showInactive();
  browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});
  await cmd('view.setBounds',{x:20,y:60,width:800,height:500});
  await cmd('view.setVisible',{visible:true,owner:'pane'});
  const a=await cmd('tab.new',{url:'about:blank'}), w=p.windows.get(a.id);
  await w._bootstrap; await wait(150);
  await w.view.webContents.executeJavaScript('document.body.style.background="lime";window.probeState=123');
  const wc=w.view.webContents;
  console.log('Electron', process.versions.electron, 'invalidate', typeof wc.invalidate);
  let repaints = 0;
  const invalidate = wc.invalidate.bind(wc);
  wc.invalidate = () => { repaints++; return invalidate(); };
  await failReturn(w,1); await failReturn(w,3);
  assert.equal(w.view.webContents,wc); assert.equal(await wc.executeJavaScript('window.probeState'),123);
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'granted') {
    await wait(200);
    const file=path.join(profile,'recovered-native-window.png');
    // Capture only this probe's native window; never enumerate/capture other windows.
    const nativeId=shell.getMediaSourceId().split(':')[1];
    execFileSync('/usr/sbin/screencapture',['-x','-o','-l',nativeId,file]);
    const image=nativeImage.createFromPath(file), bitmap=image.toBitmap();let green=0;
    for(let i=0;i<bitmap.length;i+=4) if(bitmap[i+1]>200&&bitmap[i+1]>2*bitmap[i]&&bitmap[i+1]>2*bitmap[i+2])green++;
    assert.ok(green/(bitmap.length/4)>0.4,'recovered green page is composed in native window');
    console.log('PASS native window screenshot contains recovered page',file);
  } else console.log('SKIP native screenshot: screen permission unavailable; attachment and page capture still checked');
  // Recreate the archived bad state, including lost ownership flags.
  shell.contentView.removeChildView(w.view); w._castHosted=false; p.castHosted.delete(w.id);
  await cmd('tab.activate',{id:a.id});check(w);
  shell.contentView.removeChildView(w.view);shell.emit('show');check(w);
  await until(() => repaints > 0);
  for (const event of ['show', 'restore']) {
    const before = repaints;
    shell.emit(event);
    await until(() => repaints > before);
  }
  const beforeResize = repaints;
  await cmd('view.setBounds',{x:20,y:60,width:780,height:480});
  await until(() => repaints > beforeResize);
  await cmd('view.setBounds',{x:20,y:60,width:800,height:500});check(w);
  console.log('PASS tab and window-show heal lost cast flags');
  // A pending retry must use a NEW destination after selection/visibility changes.
  assert.ok(p.moveToCastHost(w));
  const add=shell.contentView.addChildView; let rejected=false;
  shell.contentView.addChildView=function(v,...args){if(v===w.view&&!rejected){rejected=true;throw Error('destination race')}return add.call(this,v,...args)};
  p.applyBounds();
  await cmd('view.setVisible',{visible:false,owner:'pane'});
  const conv=p.convs.get(ctx.conversationId);conv._agentCmdInFlight=1;p.applyBounds();
  await wait(250);assert.equal(attached(w),false);assert.equal(w._castHosted,true);
  shell.contentView.addChildView=add;conv._agentCmdInFlight=0;
  await cmd('view.setVisible',{visible:true,owner:'pane'});check(w);
  for(let i=0;i<20;i++){
    const b=await cmd('tab.new',{url:'about:blank'}), next=p.windows.get(b.id);check(next);
    const before = repaints;
    await cmd('tab.activate',{id:a.id});check(w);
    await until(() => repaints > before);
    await cmd('view.setVisible',{visible:false,owner:'pane'});
    conv._agentCmdInFlight=1;p.applyBounds();assert.equal(w._castHosted,true);
    await cmd('view.setVisible',{visible:true,owner:'pane'});check(w);
    conv._agentCmdInFlight=0;p.applyBounds();check(w);
    await cmd('tab.close',{id:b.id});
  }
  console.log('PASS 20 cycles: new/select/hide/cast/return/close; no detached foreground');
  await wait(250); // compositor commits asynchronously after the last reparent/layout
  const captured=await wc.capturePage();
  // macOS color management maps CSS lime to e.g. BGRA 59,248,62; assert
  // dominant bright green rather than exact sRGB bytes, still rejecting black.
  const pixels=captured.toBitmap();let green=0;
  for(let i=0;i<pixels.length;i+=4)if(pixels[i+1]>200&&pixels[i+1]>2*pixels[i]&&pixels[i+1]>2*pixels[i+2])green++;
  fs.writeFileSync(path.join(profile,'recovered-page.png'),captured.toPNG());
  console.log('captured page', {size:captured.getSize(), greenRatio:green/(pixels.length/4), pixel:[...pixels.slice(0,4)], state:await wc.executeJavaScript('({probeState:window.probeState,bg:getComputedStyle(document.body).backgroundColor})')});
  assert.ok(green/(pixels.length/4)>0.9,'recovered page is green, not black');
  const diagnostics=require('../main/cobrowserViewLog');
  await diagnostics.flush();
  const events=fs.readFileSync(diagnostics.filePath(),'utf8').trim().split('\n').map(JSON.parse);
  for(const name of ['attach','detach','bounds','throttle','repaint','cast-return','ATTACH_FAILED','attach-retry','attach-recovery','VISIBLE_BUT_UNATTACHED']) assert.ok(events.some(e=>e.event===name),name);
  console.log('PASS persistent diagnostic coverage', [...new Set(events.map(e=>e.event))]);
  browser.destroyAll(); await require('../main/cobrowserViewLog').flush();shell.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
