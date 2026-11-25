const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VolumeController } = require('../main/systemVolume');
function fixture(t, values = [{ uid:'speaker', id:1, value:Math.fround(0.40378967), muted:false, default:true }], platform = 'darwin') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'flops-volume-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const journal=path.join(dir,'journal.json'); const writes=[];
  const api={snapshot:()=>structuredClone(values),set:(id,value)=>{
    assert.ok(fs.existsSync(journal),'write-ahead journal exists before hardware change');
    values.find(d=>d.id===id).value=Math.fround(value); writes.push([id,Math.fround(value)]);
  }};
  const c=new VolumeController(api,journal,{platform}); return {c,api,values,writes,journal};
}
test('macOS uses 10%: 20 cycles restore exact Float32, repeated stop/start do not compound',t=>{
  const f=fixture(t), original=f.values[0].value;
  for(let i=0;i<20;i++) { f.c.start();f.c.start();assert.equal(f.values[0].value,Math.fround(original*0.10));f.c.stop();f.c.stop();assert.equal(f.values[0].value,original); }
  assert.equal(f.writes.length,40); assert.deepEqual(JSON.parse(fs.readFileSync(f.journal)),[]);
});
test('manual changes including zero are preserved; initially quiet/muted outputs never change',t=>{
  for(const value of [0,0.03,0.6]) { const f=fixture(t);f.c.start();f.values[0].value=value;f.c.stop();assert.equal(f.values[0].value,value); }
  for(const [value,muted] of [[0,false],[0.05,false],[0.08,false],[0.8,true]]) { const f=fixture(t);Object.assign(f.values[0],{value,muted});f.c.start();f.c.stop();assert.equal(f.writes.length,0); }
});
test('crash recovery restores by UID after ID changes and retains disconnected device records',t=>{
  const f=fixture(t), original=f.values[0].value;f.c.start();const disconnected=f.values.pop();
  const restarted=new VolumeController(f.api,f.journal);assert.equal(restarted.entries.length,1);
  disconnected.id=99;f.values.push(disconnected);restarted.tick();assert.equal(disconnected.value,original);assert.equal(restarted.entries.length,0);
});
test('device switch restores old output and never applies its original to another device',t=>{
  const f=fixture(t), original=f.values[0].value;f.c.start();f.values[0].default=false;
  f.values.push({uid:'headphones',id:2,value:Math.fround(0.8),muted:false,default:true});f.c.tick();
  assert.equal(f.values[0].value,original);assert.equal(f.values[1].value,Math.fround(Math.fround(0.8)*0.10));
  f.c.stop();assert.equal(f.values[1].value,0.8 === Math.fround(0.8)?0.8:Math.fround(0.8));
});
test('failed restore is retained and retried; journal failure prevents lowering',t=>{
  const f=fixture(t), original=f.values[0].value;f.c.start();const set=f.api.set;
  f.api.set=()=>{throw Error('device temporarily unavailable');};f.c.stop();assert.equal(f.c.entries.length,1);
  f.api.set=set;f.c.tick();assert.equal(f.values[0].value,original);assert.equal(f.c.entries.length,0);
  const g=fixture(t);g.c.save=()=>{throw Error('disk full');};g.c.start();assert.equal(g.writes.length,0);
});
test('unsupported and failing hardware do not block recording callers',t=>{
  const f=fixture(t,[]);assert.equal(f.c.start().ok,true);f.api.snapshot=()=>{throw Error('unavailable');};assert.equal(f.c.stop().ok,true);
});
test('an idle controller skips hardware polling but still attempts pending recovery', t => {
  const f = fixture(t);
  const snapshot = f.api.snapshot;
  let snapshots = 0;
  f.api.snapshot = () => { snapshots++; return snapshot(); };
  f.c.tick();
  f.c.stop();
  assert.equal(snapshots, 0);
  f.c.start();
  const set = f.api.set;
  f.api.set = () => { throw Error('temporarily unavailable'); };
  f.c.stop();
  assert.equal(f.c.entries.length, 1);
  const beforeRetry = snapshots;
  f.api.set = set;
  f.c.tick();
  assert.ok(snapshots > beforeRetry);
  assert.equal(f.c.entries.length, 0);
  const afterRestore = snapshots;
  f.c.tick();
  assert.equal(snapshots, afterRestore);
});
function renderer(enabled=true, platform='darwin') {
  const vm=require('node:vm');
  const source=fs.readFileSync(require.resolve('../src/utils/voiceDictation.js'),'utf8').replace(/^import .*;$/gm,'');
  const compiled=require('@babel/core').transformSync(source,{presets:[['@babel/preset-env',{targets:{node:'current'}}]]}).code;
  const calls=[],sends=[]; let gum=0;
  const bridge={start:async id=>{calls.push(['start',id]);},stop:async id=>{calls.push(['stop',id]);},setEnabled:async v=>calls.push(['enabled',v])};
  class WS {static OPEN=1;constructor(){this.readyState=1;this.bufferedAmount=0;}send(v){sends.push(v);}close(){}}
  const context={exports:{},require,console,Uint8Array,Int16Array,Float32Array,ArrayBuffer,URL,setTimeout,clearTimeout,crypto:require('node:crypto'),WebSocket:WS,
    lsGet:(_k,d)=>enabled??d,lsSet:(_k,v)=>{enabled=v;},window:{flopsCore:{platform,systemVolume:bridge,voiceCapture:new Proxy({},{get(){throw Error('legacy helper touched');}})},location:{protocol:'http:',host:'localhost'}},
    navigator:{mediaDevices:{getUserMedia:async()=>{gum++;return {getTracks:()=>[{stop(){}}]};}}}};
  vm.runInNewContext(compiled,context);
  return {...context.exports,context,calls,sends,bridge,gum:()=>gum};
}
test('default enabled and disabled both use fast browser path; PCM and recognition protocol remain intact',async()=>{
  for(const enabled of [null,false,true]) {
    const f=renderer(enabled),results=[];const s=new f.VoiceDictationSession({deviceId:'usb',onResult:t=>results.push(t)});
    s._openBrowserPipeline=async()=>{};await s.start();assert.equal(f.gum(),1);assert.equal(s.state,'recording');
    s._pushPcm(new Int16Array(3205));s._onWsMessage({data:'{"type":"ready"}'});
    s._onWsMessage({data:'{"type":"result","text":"测试文本","last":true}'});await s.stop();
    assert.deepEqual(f.sends.filter(x=>typeof x!=='string').map(x=>x.byteLength),[6400,10]);assert.deepEqual(results,['测试文本']);
    assert.equal(JSON.parse(f.sends.at(-1)).type,'finish');s.cancel();await new Promise(r=>setImmediate(r));
    assert.equal(f.calls.filter(c=>c[0]==='start').length,enabled===false?0:1);assert.equal(f.calls.filter(c=>c[0]==='stop').length,enabled===false?0:1);
  }
});
test('volume IPC failure never blocks mic; cancellation restores without awaiting a lost start reply',async()=>{
  const f=renderer();let resolve;f.bridge.start=()=>new Promise(r=>{resolve=r;});
  const s=new f.VoiceDictationSession();s._openBrowserPipeline=async()=>{};await s.start();assert.equal(s.state,'recording');s.cancel();resolve();await new Promise(r=>setImmediate(r));assert.equal(f.calls[0][0],'stop');
  const g=renderer();g.bridge.start=async()=>{throw Error('IPC unavailable');};const next=new g.VoiceDictationSession();next._openBrowserPipeline=async()=>{};await next.start();assert.equal(next.state,'recording');next.cancel();
});
test('microphone failure and cancellation during permission prompt restore volume',async()=>{
  for(const fail of [true,false]) {
    const f=renderer();let resolve;f.context.navigator.mediaDevices.getUserMedia=()=>fail?Promise.reject(Error('denied')):new Promise(r=>{resolve=r;});
    const s=new f.VoiceDictationSession();const pending=s.start();if(!fail){await new Promise(r=>setImmediate(r));s.cancel();resolve({getTracks:()=>[]});}await pending;await new Promise(r=>setImmediate(r));
    assert.equal(s.state,'closed');assert.equal(f.calls.filter(c=>c[0]==='stop').length,1);
  }
});
test('unconfirmed/quantized HAL writes retain rollback until original readback succeeds',t=>{
  const f=fixture(t), original=f.values[0].value;
  const set=f.api.set;f.api.set=(id,v)=>{f.values[0].value=Math.round(v*100)/100;};
  f.c.start();assert.equal(f.c.active,false);assert.equal(f.c.entries.length,1);
  f.c.entries[0].created=Date.now()-2000;f.c.tick();assert.equal(f.c.entries.length,1);
  f.api.set=set;f.c.tick();assert.equal(f.values[0].value,original);assert.equal(f.c.entries.length,0);
});
test('main IPC restores on renderer loss, navigation, disable, normal quit; stale sessions cannot stop another',async t=>{
  const {EventEmitter}=require('node:events'),vm=require('node:vm');
  for(const reason of ['destroyed','render-process-gone','did-start-navigation','before-quit','will-quit','exit','disable']) {
    const f=fixture(t), original=f.values[0].value,handlers={};
    const app=new EventEmitter();app.whenReady=()=>Promise.resolve();app.getPath=()=>path.dirname(f.journal);
    const proc=new EventEmitter();proc.platform=process.platform === 'win32' ? 'win32' : 'darwin';proc.arch=process.arch;
    const context={module:{exports:{}},__dirname:path.resolve(__dirname,'../main'),process:proc,console,Date,
      setInterval:()=>({unref(){}}),require:name=>name==='./windowsSystemVolume'
        ?{createWindowsVolumeController:(_executable,journal)=>new VolumeController(f.api,journal,{platform:'win32'})}
        :name.endsWith('.node')?f.api:require(name)};
    vm.runInNewContext(fs.readFileSync(require.resolve('../main/systemVolume'),'utf8'),context);
    const muted=[];
    context.module.exports.registerSystemVolume({app,ipcMain:{handle:(k,fn)=>{handlers[k]=fn;}},setDictationMuted:value=>muted.push(value)});
    await Promise.resolve();const owner=new EventEmitter(),event={sender:owner};
    // This harness controller uses its own production journal name.
    const originalSet=f.api.set;f.api.set=(id,v)=>{f.values[0].value=Math.fround(v);};
    handlers['system-volume:start'](event,{session:'a'});assert.equal(f.values[0].value,Math.fround(original * (proc.platform === 'win32' ? .05 : .10)));
    assert.deepEqual(muted,[true]);
    handlers['system-volume:stop'](event,{session:'old'});assert.deepEqual(muted,[true]);assert.equal(f.values[0].value,Math.fround(original * (proc.platform === 'win32' ? .05 : .10)));
    if(reason==='disable') handlers['system-volume:set-enabled'](event,{enabled:false});
    else if(reason==='exit') proc.emit(reason);
    else if(reason.includes('quit')) app.emit(reason);
    else owner.emit(reason);
    assert.equal(f.values[0].value,original);assert.equal(owner.listenerCount('destroyed'),0);assert.deepEqual(muted,[true,false]);
    f.api.set=originalSet;
  }
});
test('Float32 HAL rounding holds attenuation across ticks and restores on stop', t => {
  const f = fixture(t), original = f.values[0].value;
  f.api.set = (id, value) => {
    // Real built-in speaker repro: target/readback differ by one Float32 ULP.
    f.values[0].value = value === original ? original : Math.fround(value - 1.49e-8);
    f.writes.push([id, f.values[0].value]);
  };
  f.c.start();
  assert.equal(f.c.active, true);
  assert.equal(f.c.entries[0].confirmed, true);
  assert.equal(f.c.entries[0].target, f.values[0].value);
  for (let i = 0; i < 60; i++) f.c.tick();
  assert.equal(f.writes.length, 1, 'no rollback while recording');
  f.c.stop();
  assert.equal(f.values[0].value, original);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.c.entries, []);
});

test('Windows browser recording starts and stops the shared volume bridge', async()=> { const f=renderer(true,'win32'); const s=new f.VoiceDictationSession();s._openBrowserPipeline=async()=>{};await s.start();s.cancel();await new Promise(r=>setImmediate(r));assert.deepEqual(f.calls.map(c=>c[0]),['start','stop']); });

test('Windows uses 5% without a target floor, preserving quiet/mute, manual volume and recovery', t => {
  const f=fixture(t,undefined,'win32'), original=f.values[0].value;
  for(let i=0;i<3;i++) { f.c.start();assert.equal(f.values[0].value,Math.fround(original*.05));f.c.stop();assert.equal(f.values[0].value,original); }
  f.c.start();f.values[0].value=Math.fround(.33);f.c.stop();assert.equal(f.values[0].value,Math.fround(.33));
  f.values[0].value=original;f.c.start();new VolumeController(f.api,f.journal,{platform:'win32'});assert.equal(f.values[0].value,original);
  for(const [value,muted] of [[0,false],[.05,false],[.08,false],[.8,true]]) { const g=fixture(t,undefined,'win32');Object.assign(g.values[0],{value,muted});g.c.start();g.c.stop();assert.equal(g.writes.length,0); }
  const g=fixture(t,undefined,'win32');g.values[0].value=Math.fround(.081);g.c.start();assert.equal(g.values[0].value,Math.fround(Math.fround(.081)*.05));g.c.stop();assert.equal(g.values[0].value,Math.fround(.081));
});

test('capture waits for source mute acknowledgement, but cancellation never opens the microphone', async () => {
  for (const cancel of [false, true]) {
    const f=renderer(); let acknowledge;
    f.bridge.start=()=>new Promise(resolve=>{acknowledge=resolve;});
    const session=new f.VoiceDictationSession();session._openBrowserPipeline=async()=>{};
    const pending=session.start();assert.equal(f.gum(),0);
    if(cancel)session.cancel();acknowledge({ok:true});await pending;
    assert.equal(f.gum(),cancel?0:1);
    session.cancel();assert.equal(f.calls.filter(c=>c[0]==='stop').length,1);
  }
});

test('missing native helper still mutes tabs; rejected owners and stale stops cannot restore them', async () => {
  const {EventEmitter}=require('node:events'), vm=require('node:vm');
  const app=new EventEmitter(), proc=new EventEmitter(), handlers={}, muted=[];
  app.whenReady=()=>Promise.resolve(); proc.platform='linux';
  const context={module:{exports:{}},__dirname:path.resolve(__dirname,'../main'),process:proc,console,require};
  vm.runInNewContext(fs.readFileSync(require.resolve('../main/systemVolume'),'utf8'),context);
  context.module.exports.registerSystemVolume({app,ipcMain:{handle:(k,f)=>handlers[k]=f},setDictationMuted:value=>muted.push(value)});
  await Promise.resolve(); const owner=new EventEmitter(), other=new EventEmitter();
  assert.equal(handlers['system-volume:start']({sender:owner},{session:'one'}).ok,true);
  assert.equal(handlers['system-volume:start']({sender:other},{session:'two'}).ok,false);
  handlers['system-volume:stop']({sender:other},{session:'one'});
  handlers['system-volume:stop']({sender:owner},{session:'old'});assert.deepEqual(muted,[true]);
  handlers['system-volume:stop']({sender:owner},{session:'one'});assert.deepEqual(muted,[true,false]);
});
