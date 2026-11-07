// Replay synthetic PCM through the real Flops ASR endpoint using the current
// local runtime session. Credentials stay in memory and are never printed.
// Usage: node scripts/replay-windows-aec-asr.cjs <evidence-dir> [capture-stem ...]
const fs=require('node:fs'), path=require('node:path');
const {WebSocket}=require('ws');
const {fixture}=require('./fixtures/dictation-session.cjs');
const dir=path.resolve(process.argv[2]);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function replay(pcm,session) {
  const url=new URL('/api/ws/asr',session.server_base_url);
  url.protocol=url.protocol==='https:'?'wss:':'ws:';
  url.searchParams.set('access_token',session.access_token);
  const ws=new WebSocket(url); const result={events:[],text:'',seconds:pcm.length/32000};
  let ready=false,done=false,error;
  ws.on('error',()=>{error='websocket-error';});
  ws.on('unexpected-response',(_req,response)=>{error='http-'+response.statusCode;response.resume();ws.terminate();});
  ws.on('message',raw=>{
    try {
      const event=JSON.parse(raw.toString());
      if(event.type==='ready')ready=true;
      if(event.type==='result'){result.text=event.text;result.events.push(event);}
      if(event.type==='done')done=true;
      if(event.type==='error')error=String(event.code||event.message||'asr-error');
    }catch{error='invalid-asr-message';}
  });
  try {
    for(let i=0;!ready;i++){if(error)throw Error(error);if(i===200)throw Error('ready-timeout');await delay(50);}
    const start=performance.now();
    for(let off=0;off<pcm.length;off+=6400){
      if(error)throw Error(error);
      ws.send(pcm.subarray(off,off+6400));
      await delay(Math.max(0,(off+6400)/32-(performance.now()-start)));
    }
    ws.send(JSON.stringify({type:'finish'}));
    for(let i=0;!done;i++){if(error)throw Error(error);if(i===400)throw Error('done-timeout');await delay(50);}
    result.done=done;return result;
  }finally{ws.close();}
}
async function transport(pcm){
  const f=fixture({platform:'win32'});await f.session.start();
  const floats=new Float32Array(pcm.length/2);
  for(let i=0;i<floats.length;i++)floats[i]=pcm.readInt16LE(i*2)/32768;
  // VAD segmentation and upload buffer come from the actual production module.
  // Complete the deterministic transport seam as each leg finishes, otherwise
  // feeding the whole recording before ready would strand queued later legs.
  const ready=new Set(), finished=new Set();
  function settle(){
    for(const socket of f.sockets){
      if(!ready.has(socket)){ready.add(socket);socket.ready();}
      if(!finished.has(socket) && socket.messages.some(m=>m.type==='finish')){
        finished.add(socket);socket.finish();
      }
    }
  }
  for(let i=0;i<floats.length;i+=128){f.feed(floats.subarray(i,i+128));settle();}
  await f.session.stop();
  settle();
  const parts=f.sockets.map(s=>s.pcm());f.session.cancel();return parts;
}
(async()=>{
  const response=await fetch((process.env.FLOPS_RUNTIME_URL||'http://127.0.0.1:18300')+'/core/auth/session',{signal:AbortSignal.timeout(5000)});
  const {session}=await response.json();if(!session?.access_token||!session.server_base_url)throw Error('no-runtime-session');
  const reuseCapture=process.argv.includes('--reuse-capture');
  const stems=process.argv.slice(3).filter(x=>x!=='--reuse-capture');if(!stems.length)for(const mode of ['aec-on','aec-off','fixed'])for(const trial of ['1','2','3'])stems.push(`${mode}-${trial}`);
  const reportFile=path.join(dir,'flops-asr.json');
  const report=fs.existsSync(reportFile)?JSON.parse(fs.readFileSync(reportFile)): {server:new URL(session.server_base_url).origin,engine:'Flops /api/ws/asr (production backend)',results:[]};
  report.date=new Date().toISOString();
  for(const stem of stems){
    if(!/^(aec-on|aec-off|fixed)-(\d+|bridge)$/.test(stem))throw Error('invalid-capture-stem');
    const pcm=fs.readFileSync(path.join(dir,stem+'.pcm'));
    const previous=report.results.find(r=>r.stem===stem);
    const row={stem}; report.results=report.results.filter(r=>r.stem!==stem); report.results.push(row);
    try {
      row.capture=reuseCapture&&previous?.capture ? previous.capture : await replay(pcm,session);
      const parts=await transport(pcm);row.transport=[];
      for(const part of parts)row.transport.push(await replay(part,session));
    }catch(e){row.error=e.message;}
    fs.writeFileSync(reportFile,JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify({stem,capture:row.capture?.text,transport:row.transport?.map(r=>r.text),error:row.error}));
  }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
