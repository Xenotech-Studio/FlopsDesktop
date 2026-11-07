// Silent synthetic-input experiment. Run with Electron and a unique --user-data-dir.
// Usage: electron scripts/probe-windows-cobrowser-aec.cjs <artifact-dir> <aec-on|aec-off|fixed> <trial>
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {app, BrowserWindow, WebContentsView, ipcMain} = require('electron');
const {DictationTabAudio} = require('../main/dictationTabAudio');
const {createWindowsVolumeApi} = require('../main/windowsSystemVolume');
const {VolumeController, registerSystemVolume} = require('../main/systemVolume');
const dir = path.resolve(process.argv[2]);
const mode = process.argv[3], trial = process.argv[4];
assert.ok(['aec-on','aec-off','fixed'].includes(mode));
assert.ok(app.commandLine.getSwitchValue('user-data-dir').includes('flops-probe-'));
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', path.join(dir,'input.wav')+'%noloop');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const helper = path.join(dir,'guard.exe');
const run = args => execFileSync(helper,args,{windowsHide:true,encoding:'utf8'});
const api = createWindowsVolumeApi(helper);
const decode = id => id.match(/.{4}/g).map(c=>String.fromCharCode(parseInt(c,16))).join('');
const original = api.snapshot();
fs.writeFileSync(path.join(dir,`recovery-${mode}-${trial}.json`),JSON.stringify(original,null,2));
const delay = ms=>new Promise(r=>setTimeout(r,ms));
let window, view, controller;
const evidence = {mode,trial,date:new Date().toISOString(),platform:process.platform,versions:process.versions,original};
const audio = new DictationTabAudio();
evidence.bridgeEvents=[];
ipcMain.on('native-scroll:available', e=>{e.returnValue=false;});
ipcMain.on('scroll-perf:available', e=>{e.returnValue=false;});
ipcMain.on('localSettings:hydrate', e=>{e.returnValue={};});
registerSystemVolume({app,ipcMain,setDictationMuted:active=>{
  evidence.bridgeEvents.push({active,time:Date.now()});
  if(mode==='fixed') audio.setActive(active);
}});
async function cleanup() {
  // WebContentsView can outlive its containing window. Close the actual audio
  // source before restoring any endpoint mute, including assertion failures.
  if(view && !view.webContents.isDestroyed()) {
    view.webContents.setAudioMuted(true);
    view.webContents.close();
  }
  window?.destroy();
  controller?.stop();
  for (const d of original) { api.set(d.id,d.value); run(['mute',decode(d.id),d.muted?'1':'0']); }
  evidence.restored = api.snapshot();
  assert.deepEqual(evidence.restored,original);
  fs.writeFileSync(path.join(dir,`${mode}-${trial}.json`),JSON.stringify(evidence,null,2));
}
app.whenReady().then(async()=>{
  run(['mute-all','1']);
  assert.ok(api.snapshot().every(d=>d.muted));
  const current = original.find(d=>d.default); assert.ok(current);
  api.set(current.id,current.value*.05);
  evidence.mutedOutput=api.snapshot();
  window = new BrowserWindow({show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,preload:path.resolve('bridge/preload.js')}});
  view = new WebContentsView(); window.contentView.addChildView(view);
  audio.register(view.webContents);
  const html=path.join(dir,'playback.html');
  fs.writeFileSync(html,'<audio id="bg" src="background.wav" loop></audio>');
  await view.webContents.loadFile(html);
  await window.loadFile(html);
  await view.webContents.executeJavaScript('bg.play()');
  for(let i=0;i<80 && !view.webContents.isCurrentlyAudible();i++) await delay(50);
  evidence.audibleBefore=view.webContents.isCurrentlyAudible();
  assert.ok(evidence.audibleBefore);
  // Invoke the actual production preload / IPC bridge before getUserMedia.
  // Output is muted, so the controller skips scalar attenuation here.
  // Hardware attenuation is tested separately after closing all playback.
  // Check actual new WebContentsView registration and preservation of a user-muted tab.
  let opened, userMuted;
  let source=fs.readFileSync(path.resolve('src/utils/voiceDictation.js'),'utf8');
  source=source.replace(/^import .*;$/gm,'').replace(/export /g,'');
  await window.webContents.executeJavaScript('const lsGet=(_key,fallback)=>fallback;\n'+source+'\nwindow.Session=VoiceDictationSession; void 0;');
  await view.webContents.executeJavaScript('bg.currentTime=0');
  const capturePromise=window.webContents.executeJavaScript(`(async()=>{
    const s=new window.Session({}); s.state='starting';
    const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=c=>gum({...c,audio:{...c.audio,echoCancellation:${mode!=='aec-off'}}});
    const chunks=[]; s._pushPcm=pcm=>chunks.push(Array.from(pcm));
    await s._openCapture(); s.state='recording'; window.captureStarted=true;
    const settings=s._stream.getAudioTracks()[0].getSettings();
    await new Promise(r=>setTimeout(r,8200));
    const released=await s._stopCapture(); s.state='closed';
    return {settings,released,pcm:chunks.flat()};
  })()`);
  for(let i=0;i<200;i++) {
    if(await window.webContents.executeJavaScript('window.captureStarted===true')) break;
    await delay(25);
    if(i===199) throw Error('capture start timeout');
  }
  // Register new tabs only after the real start IPC has muted existing tabs.
  evidence.mutedDuring=view.webContents.isAudioMuted();
  assert.equal(evidence.mutedDuring,mode==='fixed');
  opened=new WebContentsView(); userMuted=new WebContentsView();
  userMuted.webContents.setAudioMuted(true);
  audio.register(opened.webContents); audio.register(userMuted.webContents);
  evidence.newTabMuted=opened.webContents.isAudioMuted();
  assert.equal(evidence.newTabMuted,mode==='fixed');
  evidence.capture=await capturePromise;
  await delay(100);
  const samples=evidence.capture.pcm; delete evidence.capture.pcm;
  const metadata=JSON.parse(fs.readFileSync(path.join(dir,'audio.json')));
  const voice=samples.slice(Math.round(metadata.voiceStart*16000),Math.round(metadata.voiceEnd*16000));
  evidence.voiceRms=Math.sqrt(voice.reduce((sum,v)=>sum+(v/32768)**2,0)/voice.length);
  evidence.voicePeak=Math.max(...voice.map(v=>Math.abs(v/32768)));
  evidence.captureSeconds=samples.length/16000;
  const pcm=Buffer.alloc(samples.length*2); samples.forEach((v,i)=>pcm.writeInt16LE(v,i*2));
  fs.writeFileSync(path.join(dir,`${mode}-${trial}.pcm`),pcm);
  evidence.playback=await view.webContents.executeJavaScript('({time:bg.currentTime,paused:bg.paused})');
  assert.ok(evidence.bridgeEvents.some(e=>e.active));
  assert.ok(evidence.bridgeEvents.some(e=>!e.active));
  evidence.tabRestored=!view.webContents.isAudioMuted();
  evidence.newTabRestored=!opened.webContents.isAudioMuted();
  evidence.userMutePreserved=userMuted.webContents.isAudioMuted();
  assert.ok(evidence.tabRestored && evidence.newTabRestored && evidence.userMutePreserved);
  opened.webContents.close(); userMuted.webContents.close();
  await view.webContents.executeJavaScript('bg.pause()');
  view.webContents.close(); window.destroy(); window=null;
  // No playback streams remain. Exercise real controller while endpoint mute is unchanged.
  for(const d of original) {api.set(d.id,d.value);run(['mute',decode(d.id),d.muted?'1':'0']);}
  controller=new VolumeController(api,path.join(dir,`journal-${mode}-${trial}.json`));
  evidence.volume=[];
  for(let i=0;i<3;i++) {
    const before=api.snapshot().find(d=>d.default); controller.start();
    const during=api.snapshot().find(d=>d.default); controller.stop();
    const after=api.snapshot().find(d=>d.default);
    evidence.volume.push({before:before.value,during:during.value,after:after.value,muted:before.muted});
    if(!before.muted && before.value>.08) assert.ok(Math.abs(during.value-before.value*.05)<1e-6);
    assert.equal(after.value,before.value);
  }
  await cleanup(); console.log(JSON.stringify({mode,trial,rms:evidence.voiceRms,settings:evidence.capture.settings,volume:evidence.volume})); app.quit();
}).catch(async error=>{
  evidence.error=error.stack; console.error(error);
  try{await cleanup();}catch(e){console.error('RESTORE FAILURE',e);}
  app.exit(1);
});
