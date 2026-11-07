// Authorized opt-in real microphone experiment. No playback or raw PCM storage.
if (process.env.FLOPS_ALLOW_MIC_TEST !== '1') throw new Error('Requires FLOPS_ALLOW_MIC_TEST=1');
const {app, BrowserWindow, systemPreferences} = require('electron');
const {spawn, execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const dir = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(dir.startsWith('/tmp/flops-probe-'));
fs.mkdirSync(dir, {recursive:true});
app.setPath('userData', dir);
const delay = ms => new Promise(r=>setTimeout(r,ms));
let win, child;
async function bounded(promise, label, ms = 20000) {
 let timer;
 try { return await Promise.race([promise, new Promise((_, reject) => {
  timer = setTimeout(() => reject(new Error('timeout: ' + label)), ms);
 })]); } finally { clearTimeout(timer); }
}
async function cleanup() {
 // Only the child created by this probe may be signalled.
 const owned = child;
 if (owned && owned.exitCode === null && owned.signalCode === null) {
  const closed = new Promise(resolve => owned.once('close', resolve));
  if (!owned.stdin.destroyed) owned.stdin.end('stop\nquit\n');
  try { await bounded(closed, 'helper cleanup', 3000); }
  catch { owned.kill('SIGTERM'); await bounded(closed, 'helper termination', 3000).catch(() => owned.kill('SIGKILL')); }
 }
 win?.destroy();
}
const requestedMode = process.env.FLOPS_COEXIST_MODE || 'delayed';
assert.ok(['delayed', 'parallel', 'control', 'interleaved'].includes(requestedMode));
const modes = requestedMode === 'interleaved' ? ['control','delayed','control','delayed','parallel','control'] : Array(3).fill(requestedMode);
const evidence = {mode:requestedMode, audioPlayed:false, pcmSaved:false, cycles:[]};
const renderer = `
window.results = []; window.events = []; window.phase = 'idle';
window.start = async () => {
 window.results = []; window.events = []; const t = performance.now(); window.begin = t;
 const stream = window.stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
 const track = stream.getAudioTracks()[0]; window.settings = track.getSettings();
 for (const name of ['mute','unmute','ended']) track.addEventListener(name,()=>window.events.push({name,ms:performance.now()-t}));
 const ctx = window.ctx = new AudioContext({sampleRate:16000}); await ctx.resume();
 const source = window.source = ctx.createMediaStreamSource(stream);
 const code = "class Probe extends AudioWorkletProcessor { process(inputs) { const a=inputs[0]?.[0]; if(a){ let power=0,peak=0,nonzero=0,bad=0; for(const x of a){power+=x*x;peak=Math.max(peak,Math.abs(x));if(x!==0)nonzero++;if(!Number.isFinite(x))bad++;} this.port.postMessage({n:a.length,power,peak,nonzero,bad,channels:inputs[0].length,renderFrame:currentFrame});}return true;} } registerProcessor('probe',Probe);";
 const url=URL.createObjectURL(new Blob([code],{type:'application/javascript'})); await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
 const node=window.node=new AudioWorkletNode(ctx,'probe',{numberOfOutputs:0});
 node.port.onmessage=e=>window.results.push({...e.data,ms:performance.now()-t,phase:window.phase}); source.connect(node);
 return {gumMs:performance.now()-t,settings:window.settings};
};
window.stop = async () => { window.stream.getTracks().forEach(t=>t.stop()); window.source.disconnect(); window.node.disconnect(); await window.ctx.close(); return {track:window.stream.getAudioTracks()[0].readyState,context:window.ctx.state}; };
`;
function summary(rows) {
 const n=rows.reduce((s,r)=>s+r.n,0); const power=rows.reduce((s,r)=>s+r.power,0);
 return {frames:rows.length,samples:n,rms:n?Math.sqrt(power/n):0,peak:Math.max(0,...rows.map(r=>r.peak)),nonzero:rows.reduce((s,r)=>s+r.nonzero,0),bad:rows.reduce((s,r)=>s+r.bad,0),maxGapMs:Math.max(0,...rows.slice(1).map((r,i)=>r.ms-rows[i].ms)),channels:[...new Set(rows.map(r=>r.channels))]};
}
app.whenReady().then(async()=>{
 assert.equal(systemPreferences.getMediaAccessStatus('microphone'),'granted');
 const binary=path.join(dir,'helper');
 execFileSync('xcrun',['swiftc','-O',path.join(__dirname,'fixtures/voice-ducking-coexist.swift'),'-o',binary]);
 fs.writeFileSync(path.join(dir,'index.html'),'<meta charset="utf-8"><title>Silent microphone coexistence probe</title>');
 win=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,backgroundThrottling:false}});
 win.webContents.session.setPermissionRequestHandler((wc,p,cb)=>cb(p==='media'));
 await win.loadFile(path.join(dir,'index.html')); await win.webContents.executeJavaScript(renderer + "\nvoid 0;");
 for(let cycle=0;cycle<modes.length;cycle++) {
  const mode=modes[cycle];
  await delay(5000);
  const rows=[]; let pending=''; let stderr='';
  child=spawn(binary); const closed=new Promise(r=>child.once('close',r));
  child.on('error',error=>rows.push({stage:'error',error:String(error)}));
  child.stdin.on('error',error=>rows.push({stage:'error',error:String(error)}));
  child.stdout.on('data',data=>{pending+=data;let i;while((i=pending.indexOf('\n'))>=0){rows.push({...JSON.parse(pending.slice(0,i)),parentMs:performance.now()});pending=pending.slice(i+1);}});
  child.stderr.on('data',d=>stderr+=d);
  const wait=async stage=>{for(let i=0;i<300;i++){const r=rows.find(r=>r.stage===stage);if(r)return r;if(rows.some(r=>r.stage==='error'))throw Error(JSON.stringify(rows));await delay(50);}throw Error('timeout '+stage);};
  await wait('boot');
  await win.webContents.executeJavaScript("window.phase='baseline'");
  let requested;
  if(mode==='parallel'){requested=performance.now();child.stdin.write('start\n');}
  const browser=await bounded(win.webContents.executeJavaScript('window.start()'), 'getUserMedia and pipeline');
  if(mode!=='parallel') await delay(2500);
  await win.webContents.executeJavaScript("window.phase='vp-starting'");
  if(mode==='delayed'){requested=performance.now();child.stdin.write('start\n');}
  const ready=mode==='control' ? (await delay(1400), null) : await wait('ready');
  await win.webContents.executeJavaScript("window.phase='vp-active'"); await delay(4000);
  await win.webContents.executeJavaScript("window.phase='vp-stopping'"); if(mode!=='control'){child.stdin.write('stop\n'); await wait('stopped');}
  await win.webContents.executeJavaScript("window.phase='after-vp'"); await delay(2500);
  const stopped=await win.webContents.executeJavaScript('window.stop()'); await delay(3000);
  child.stdin.write('state\n'); await wait('state'); child.stdin.end('quit\n'); assert.equal(await bounded(closed, 'helper exit'), 0);
  const data=await win.webContents.executeJavaScript('({results:window.results,events:window.events})');
  const phases=Object.fromEntries(['baseline','vp-starting','vp-active','vp-stopping','after-vp'].map(p=>[p,summary(data.results.filter(r=>r.phase===p))]));
  evidence.cycles.push({cycle,mode,browser,firstPcmMs:data.results[0]?.ms,helperReadyMs:ready ? ready.parentMs-requested : null, durationMs:data.results.at(-1)?.ms-data.results[0]?.ms, audioDurationMs:data.results.reduce((s,r)=>s+r.n,0)/16, gaps:data.results.slice(1).flatMap((r,i)=>r.ms-data.results[i].ms>100?[{fromMs:data.results[i].ms,toMs:r.ms,gapMs:r.ms-data.results[i].ms,phase:r.phase,renderFrames:r.renderFrame-data.results[i].renderFrame}]:[]),phases,events:data.events,stopped,native:rows,stderr});
  console.log(JSON.stringify(evidence.cycles.at(-1),null,2));
  fs.writeFileSync(path.join(dir,'evidence.json'),JSON.stringify(evidence,null,2));
  assert.ok(data.results.length > 0, 'No PCM received');
  assert.equal(stopped.track, 'ended');
  assert.equal(stopped.context, 'closed');
  child=null;
 }
 evidence.continuityPassed = evidence.cycles.every(c => !c.gaps.length && Object.values(c.phases).every(p => p.bad === 0));
 fs.writeFileSync(path.join(dir,'evidence.json'),JSON.stringify(evidence,null,2));
 console.log('continuityPassed:', evidence.continuityPassed);
 win.destroy(); app.quit();
}).catch(async error=>{console.error(error); evidence.error=String(error); fs.writeFileSync(path.join(dir,'evidence.json'),JSON.stringify(evidence,null,2)); await cleanup(); app.exit(1);});
