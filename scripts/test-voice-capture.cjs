// Silent: fake child pipes and browser bridge only. Never opens an audio device.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { FrameDecoder, CaptureProcess } = require('../main/voiceCapture');
const session = '00000000-0000-4000-8000-000000000001';
const ready = { type: 'ready', version: 1, sampleRate: 16000, channels: 1, encoding: 's16le', ducking: true, advancedDucking: false };
function frame(fields, pcm = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify({ session, bytes: pcm.length, ...fields }));
  const size = Buffer.alloc(4); size.writeUInt32BE(json.length);
  return Buffer.concat([size, json, pcm]);
}
function fixture(options = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const commands = []; child.stdin.on('data', b => commands.push(JSON.parse(b)));
  child.kill = () => { child.emit('close', null, 'SIGKILL'); };
  const frames = [], failures = [];
  const capture = new CaptureProcess({ executable: 'never-executed', session, spawnProcess: () => child,
    onFrame: f => frames.push(f), onFailure: f => failures.push(f), killTimeout: 10, ...options });
  return { child, capture, frames, failures, commands };
}
test('framing survives every split and coalesced PCM; rejects foreign sessions/oversize', () => {
  const data = Buffer.concat([frame(ready), frame({type:'pcm', sequence:1}, Buffer.from([1,0,255,127]))]);
  for (let i = 0; i <= data.length; i++) {
    const frames = []; const d = new FrameDecoder(session, (h,b) => frames.push([h,b]));
    d.push(data.subarray(0,i)); d.push(data.subarray(i));
    assert.equal(frames.length,2); assert.equal(frames[1][1].readInt16LE(2),32767);
  }
  assert.throws(() => new FrameDecoder(session,()=>{}).push(frame({session:'foreign'})), /invalid-frame/);
  assert.throws(() => new FrameDecoder(session,()=>{}).push(Buffer.from([0,1,0,0])), /header-size/);
});
test('stop drains sequential PCM then closes; repeated stop is idempotent', async () => {
  const f = fixture(); f.child.stdout.write(frame(ready)); await f.capture.started;
  const done = f.capture.stop(); assert.equal(f.capture.stop(), done);
  f.child.stdout.write(frame({type:'pcm', sequence:1},Buffer.alloc(6400)));
  f.capture.ack(1);
  f.child.stdout.write(frame({type:'ended',voiceProcessingEnabled:false,outputVoiceProcessingEnabled:false,engineStopped:true,sequence:1})); f.child.emit('close',0);
  assert.equal((await done).ok,true); assert.equal(f.frames[0].pcm.length,6400);
  assert.equal(f.commands.filter(c=>c.type==='stop').length,1);
});
test('startup cancellation, timeout, crash, truncated tail and invalid PCM close safely', async () => {
  const cancelled = fixture(); const closing = cancelled.capture.stop(true); cancelled.child.emit('close',0);
  await assert.rejects(cancelled.capture.started); assert.equal((await closing).released,true);
  const timeout = fixture({startTimeout:5}); await assert.rejects(timeout.capture.started,/timeout/); await timeout.capture.closed;
  for (const mode of ['crash','truncated','sequence','odd']) {
    const f = fixture(); f.child.stdout.write(frame(ready)); await f.capture.started;
    if (mode === 'truncated') { f.capture.stop(); f.child.stdout.write(Buffer.from([0])); }
    if (mode === 'sequence' || mode === 'odd') f.child.stdout.write(frame({type:'pcm',sequence:mode==='sequence'?2:1},Buffer.alloc(mode==='odd'?1:2)));
    f.child.emit('close',1); assert.equal((await f.capture.closed).ok,false);
  }
});

// Execute the production renderer module with storage/imports stubbed, no Electron.
function renderer(devices = [], enabled = true) {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../src/utils/voiceDictation.js'),'utf8').replace(/^import .*;$/gm,'');
  const compiled = require('@babel/core').transformSync(source,{presets:[['@babel/preset-env',{targets:{node:'current'}}]]}).code;
  const listeners = {}; const sends = []; let resolveStart, resolveStop, gum = 0;
  const bridge = {
    onFrame: cb => {listeners.frame=cb;return ()=>{delete listeners.frame;};},
    onFailure: cb => {listeners.failure=cb;return ()=>{delete listeners.failure;};},
    start: () => new Promise(r=>{resolveStart=r;}), stop: () => new Promise(r=>{resolveStop=r;}), ack:()=>{},
  };
  class WS { static OPEN=1; constructor(){this.readyState=1;this.bufferedAmount=0;} send(x){sends.push(x);} close(){} }
  const context = {exports:{}, require, console, Uint8Array,Int16Array,Float32Array,ArrayBuffer,URL,
    setTimeout,clearTimeout,crypto:{randomUUID:()=>session}, WebSocket:WS,
    lsGet:(k,d)=>k==='uiState.dictationDuckingEnabled' ? (enabled ?? d) : d,lsSet:(_k,v)=>{enabled=v;},window:{flopsCore:{platform:'darwin',voiceCapture:bridge},location:{protocol:'http:',host:'localhost'}},
    navigator:{mediaDevices:{enumerateDevices:async()=>devices,getUserMedia:async()=>{gum++; return {getTracks:()=>[]};}}}};
  vm.runInNewContext(compiled,context);
  return { ...context.exports, listeners,sends,bridge, start:()=>resolveStart(),stop:(value={ok:true})=>resolveStop(value),gum:()=>gum };
}
test('renderer drains tail into WebSocket before finish and ignores old-session PCM',async()=>{
  const f=renderer(), s=new f.VoiceDictationSession(); const starting=s.start(); f.start(); await starting;
  s._onWsMessage({data:'{"type":"ready"}'});
  const stopping=s.stop();
  f.listeners.frame({session:'foreign',pcm:new Uint8Array(12),sequence:1});
  f.listeners.frame({session,pcm:new Uint8Array(6410),sequence:1});
  assert.equal(f.sends.length,1); f.stop(); await stopping;
  assert.deepEqual(f.sends.filter(x=>typeof x!=='string').map(x=>x.byteLength),[6400,10]);
  assert.equal(JSON.parse(f.sends.at(-1)).type,'finish'); s.cancel();
});
test('renderer stop while native start pending never opens browser capture or WebSocket',async()=>{
  const f=renderer(), s=new f.VoiceDictationSession(); const starting=s.start(); const stopping=s.stop();
  f.stop(); await stopping; f.start(); await starting;
  assert.equal(s.state,'closed'); assert.equal(f.gum(),0); assert.equal(f.sends.length,0);
});
test('native startup rejection waits for confirmed release before browser fallback',async()=>{
  const f=renderer(); f.bridge.start=async()=>{throw Error('unsupported-os');};
  const s=new f.VoiceDictationSession(); s._openBrowserPipeline=async()=>{};
  const starting=s.start(); await new Promise(r=>setImmediate(r)); assert.equal(f.gum(),0);
  f.stop({ok:true}); await starting; assert.equal(f.gum(),1);
  assert.equal(f.getDictationCaptureStatus().mode,'fallback'); s.cancel();
});

function mainFixture(permission) {
  const vm=require('node:vm'),fs=require('node:fs');
  const handlers={}; const ipc=new EventEmitter(); ipc.handle=(name,fn)=>{handlers[name]=fn;};
  const app=new EventEmitter(); app.isPackaged=false; app.quit=()=>{app.didQuit=true;};
  const owner=new EventEmitter(); owner.id=1; owner.isDestroyed=()=>false; owner.send=()=>{};
  let spawned=0;
  const context={module:{exports:{}},__dirname:require('node:path').resolve(__dirname,'../main'),
    process:{platform:'darwin'},Buffer,Uint8Array,console,setTimeout,clearTimeout,
    require:name=>name==='child_process'?{spawn:()=>{spawned++;throw Error('unexpected spawn');}}:
      name==='fs'?{existsSync:()=>true}:require(name)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../main/voiceCapture'),'utf8'),context);
  context.module.exports.registerVoiceCapture({app,ipcMain:ipc,systemPreferences:{askForMediaAccess:permission}});
  return {handlers,app,owner,event:{sender:owner},spawned:()=>spawned};
}
test('permission denial and pending-permission stop/quit never spawn a helper',async()=>{
  const denied=mainFixture(async()=>false);
  await assert.rejects(denied.handlers['voice-capture:start'](denied.event,{session}),/permission-denied/);
  assert.equal(denied.spawned(),0);
  for (const mode of ['stop','quit','destroyed','render-process-gone','did-start-navigation']) {
    let allow;const f=mainFixture(()=>new Promise(r=>{allow=r;}));
    const starting=f.handlers['voice-capture:start'](f.event,{session});
    if(mode==='stop') await f.handlers['voice-capture:stop'](f.event,{session});
    else if(mode==='quit') f.app.emit('before-quit',{preventDefault(){}});
    else f.owner.emit(mode);
    allow(true); await assert.rejects(starting,/cancelled/);assert.equal(f.spawned(),0);
    assert.equal(f.owner.listenerCount('destroyed'),0);
  }
});


test('concrete default microphone uses native capture; unrelated/hidden IDs do not match', async () => {
  const f = renderer([
    {kind:'audioinput',deviceId:'default',groupId:'builtin'},
    {kind:'audioinput',deviceId:'saved-builtin',groupId:'builtin'},
    {kind:'audioinput',deviceId:'usb',groupId:'usb'},
    {kind:'audioinput',deviceId:'hidden',groupId:''},
  ]);
  assert.equal(await f.isSystemDefaultMic('saved-builtin'), true);
  for (const id of ['usb','hidden','removed']) assert.equal(await f.isSystemDefaultMic(id), false);
  const s = new f.VoiceDictationSession({deviceId:'saved-builtin'});
  const pending = s.start(); await new Promise(r=>setImmediate(r)); f.start(); await pending;
  assert.equal(f.getDictationCaptureStatus().mode, 'native'); assert.equal(f.gum(), 0);
  s.cancel(); f.stop();
});
test('non-default microphone fallback explains how to enable ducking', async () => {
  const f = renderer(); const s = new f.VoiceDictationSession({deviceId:'usb'});
  s._openBrowserPipeline=async()=>{}; await s.start();
  assert.equal(f.gum(),1);
  assert.match(f.describeDictationCapture(f.getDictationCaptureStatus()), /压低未生效.*系统默认/);
  s.cancel();
});
test('helper permission error survives stderr chunk boundaries and reaches caller', async () => {
  const f = fixture();
  f.child.stderr.write('capture-error main.CaptureError.protocolError("microphone-permission-');
  f.child.stderr.write('required")\n'); f.child.emit('close',1);
  await assert.rejects(f.capture.started, /microphone-permission-required/);
});
test('stopping during device identity lookup never starts either microphone', async () => {
  let resolveDevices;
  const f = renderer(new Promise(r=>{resolveDevices=r;}));
  const s = new f.VoiceDictationSession({deviceId:'saved'});
  const pending = s.start(); await s.stop();
  resolveDevices([{kind:'audioinput',deviceId:'default',groupId:'same'}, {kind:'audioinput',deviceId:'saved',groupId:'same'}]);
  await pending;
  assert.equal(s.state,'closed'); assert.equal(f.gum(),0); assert.equal(f.listeners.frame,undefined);
});

test('persistent session returns only a released, drained process and detaches old session listeners', async () => {
  const idle = [];
  const f = fixture({ onIdle: child => idle.push(child) });
  f.child.stdout.write(frame(ready)); await f.capture.started;
  const closing = f.capture.stop();
  f.child.stdout.write(frame({ type: 'pcm', sequence: 1 }, Buffer.alloc(320)));
  assert.equal(idle.length, 0);
  f.capture.ack(1);
  f.child.stdout.write(frame({ type: 'ended', voiceProcessingEnabled: false, outputVoiceProcessingEnabled: false, engineStopped: true, sequence: 1 }));
  assert.equal((await closing).ok, true);
  assert.deepEqual(idle, [f.child]);
  assert.equal(f.child.stdout.listenerCount('data'), 0);
  const commands = f.commands.length;
  f.capture.ack(1); assert.equal(f.commands.length, commands);
  const nextSession = '00000000-0000-4000-8000-000000000002';
  const next = new CaptureProcess({ child: f.child, session: nextSession, onIdle: () => {}, onFrame: () => {}, onFailure: () => {} });
  f.child.stdout.write(frame({ ...ready, session: nextSession })); await next.started;
  assert.equal(next.sequence, 0);
  const done = next.stop(); f.child.stdout.write(frame({ type: 'ended', voiceProcessingEnabled: false, outputVoiceProcessingEnabled: false, engineStopped: true, sequence: 0, session: nextSession }));
  assert.equal((await done).ok, true);
});
test('persistent sessions reject extra end bytes and never recycle a failed helper', async () => {
  let reused = false;
  const f = fixture({ onIdle: () => { reused = true; } });
  f.child.stdout.write(frame(ready)); await f.capture.started;
  const done = f.capture.stop();
  f.child.stdout.write(Buffer.concat([frame({ type: 'ended', voiceProcessingEnabled: false, outputVoiceProcessingEnabled: false, engineStopped: true, sequence: 0 }), Buffer.from([0])]));
  assert.equal((await done).ok, false); assert.equal(reused, false);
});
test('pool reuses live idle children, expires them, and reaps hung children on quit', async () => {
  const { CapturePool } = require('../main/voiceCapture');
  const children = [];
  const pool = new CapturePool('fake', { idleTimeout: 5, killTimeout: 5, spawnProcess: (_file, args) => {
    assert.equal(args[1], '--persistent');
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.signals = [];
    child.kill = signal => { child.signals.push(signal); child.killed = true;
      if (signal === 'SIGKILL') { child.signalCode = signal; child.emit('close', null, signal); }
    };
    children.push(child); return child;
  } });
  const first = pool.take(session); pool.put(first);
  assert.equal(pool.take(session), first); pool.put(first);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(first.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(pool.children.size, 0);
  const second = pool.take(session); pool.put(second);
  second.exitCode = 1; second.emit('close', 1);
  const third = pool.take(session); assert.notEqual(third, second);
  await pool.close();
  assert.equal(pool.children.size, 0);
  assert.deepEqual(third.signals, ['SIGTERM', 'SIGKILL']);
  assert.throws(() => pool.take(session), /pool-closed/);
});

const idleEvidence = {voiceProcessingEnabled: false, outputVoiceProcessingEnabled: false, engineStopped: true};
test('stop rejects missing or enabled VP evidence and never pools', async () => {
  const invalid = [{}];
  for (const [key, wrong] of Object.entries({voiceProcessingEnabled: true, outputVoiceProcessingEnabled: true, engineStopped: false})) {
    const missing = {...idleEvidence}; delete missing[key];
    invalid.push(missing, {...idleEvidence, [key]: wrong});
  }
  for (const evidence of invalid) {
    let pooled = false;
    const f = fixture({onIdle: () => { pooled = true; }});
    f.child.stdout.write(frame(ready)); await f.capture.started;
    const done = f.capture.stop();
    f.child.stdout.write(frame({type: 'ended', sequence: 0, ...evidence}));
    assert.equal((await done).ok, false); assert.equal(pooled, false);
    assert.match(f.capture.failure.message, /unconfirmed-voice-processing-release/);
  }
});
test('native release disposes the graph without rebuilding non-VP units', () => {
  const source = require('node:fs').readFileSync(require.resolve('../native/voice-capture/main.swift'), 'utf8');
  const release = source.slice(source.indexOf('    func release()'), source.indexOf('    func stop()'));
  assert.match(release, /engine\?\.stop\(\)[\s\S]*engine = nil[\s\S]*try idleEvidence\(\)/);
  assert.match(release, /catch[\s\S]*exit\(1\)/);
  assert.doesNotMatch(release, /try .*setVoiceProcessingEnabled|duckingLevel|engine\.reset\(/);
  assert.doesNotMatch(source, /FileHandle.standardError.write/);
});
test('stop before PCM settles the pending start even when helper is pooled', async () => {
  let pooled = false;
  const f = fixture({onIdle: () => { pooled = true; }});
  const stopped = f.capture.stop();
  f.child.stdout.write(frame({type:'ended', sequence:0, voiceProcessingEnabled:false,
    outputVoiceProcessingEnabled:false, engineStopped:true}));
  await assert.rejects(f.capture.started, /stopped-before-ready/);
  assert.equal((await stopped).ok, true);
  assert.equal(pooled, true);
});
test('native UI stays preparing until capture readiness and retains initial PCM', async () => {
  const f = renderer(), s = new f.VoiceDictationSession();
  const starting = s.start();
  assert.equal(s.state, 'starting');
  assert.match(f.describeDictationCapture(f.getDictationCaptureStatus()), /准备中/);
  f.listeners.frame({session, pcm:new Uint8Array(6400), sequence:1});
  assert.equal(s.state, 'starting');
  f.start(); await starting;
  assert.equal(s.state, 'recording');
  assert.match(f.describeDictationCapture(f.getDictationCaptureStatus()), /可以说话/);
  s._onWsMessage({data:'{"type":"ready"}'});
  assert.equal(f.sends[0].byteLength, 6400);
  s.cancel(); f.stop();
});
test('unset and disabled preferences record through getUserMedia without touching helper bridge', async () => {
  for (const enabled of [null, false]) {
    const f = renderer([], enabled);
    for (const key of Object.keys(f.bridge)) f.bridge[key] = () => { throw Error('helper path touched'); };
    assert.equal(f.getDictationDuckingEnabled(), false);
    const s = new f.VoiceDictationSession(); s._openBrowserPipeline = async () => {};
    await s.start(); assert.equal(s.state, 'recording'); assert.equal(f.gum(), 1);
    s.cancel();
  }
});
test('lazy main bridge never imports helper for registration, disable, stop or ack', async () => {
  const handlers = {}, vm = require('node:vm'), fs = require('node:fs');
  let imports = 0;
  const context = {module:{exports:{}}, require:()=>{imports++; throw Error('helper imported');}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../main/voiceCaptureBridge'), 'utf8'), context);
  context.module.exports.registerVoiceCapture({ipcMain:{handle:(k,f)=>handlers[k]=f,on:(k,f)=>handlers[k]=f}});
  await handlers['voice-capture:set-enabled']({}, {enabled:false});
  await handlers['voice-capture:stop']({}, {}); handlers['voice-capture:ack']({}, {});
  assert.equal(imports, 0);
});
test('disable immediately terminates idle helper, retains stderr, and rejects later pool returns', async () => {
  const { CapturePool } = require('../main/voiceCapture');
  const pool = new CapturePool('fake', {spawnProcess:()=>{
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stderr = new PassThrough(); child.signals = [];
    child.kill = signal => { child.signals.push(signal); child.emit('close', 0, null); };
    return child;
  }});
  const child = pool.take(session); pool.put(child);
  child.stderr.write('idle diagnostic');
  const disabled = pool.setEnabled(false);
  assert.deepEqual(child.signals, ['SIGTERM']); await disabled;
  assert.equal(child.voiceDiagnostics, 'idle diagnostic'); assert.equal(pool.children.size, 0);
  const active = pool.take(session); pool.put(active);
  assert.deepEqual(active.signals, ['SIGTERM']);
  await pool.setEnabled(true); const next = pool.take(session); pool.put(next);
  assert.equal(pool.idle, next); await pool.close();
});

test('preference changes affect the very next recording without restart', async () => {
  const f = renderer([], null);
  let changes = [];
  f.bridge.setEnabled = async enabled => { changes.push(enabled); };
  await f.setDictationDuckingEnabled(true);
  const native = new f.VoiceDictationSession(); const starting = native.start(); f.start(); await starting;
  assert.equal(f.getDictationCaptureStatus().mode, 'native'); native.cancel(); f.stop();
  await f.setDictationDuckingEnabled(false);
  const browser = new f.VoiceDictationSession(); browser._openBrowserPipeline = async () => {};
  await browser.start(); assert.equal(f.gum(), 1); assert.equal(f.getDictationCaptureStatus().mode, 'browser');
  assert.deepEqual(changes, [true, false]); browser.cancel();
});
