const fs=require('node:fs');
function stats(values){const a=values.filter(Number.isFinite).sort((x,y)=>x-y);return{n:a.length,median:a[Math.floor(a.length*.5)]??null,p95:a[Math.min(a.length-1,Math.floor(a.length*.95))]??null,max:a.at(-1)??null};}
function summarize(events){
  const start=events.find(e=>e.name==='scroll-perf:start');
  const end=events.find(e=>e.name==='scroll-perf:end');
  if(!start||!end)throw Error('Missing measurement marks');
  const render=[],presentation=[],open=new Map();
  for(const e of events){
    if(e.pid!==start.pid||e.ts<start.ts||e.ts>end.ts)continue;
    if(e.name==='AnimationFrame::Render'){
      const key=`${e.pid}:${e.tid}:${JSON.stringify(e.id2)}`;
      if(e.ph==='b')open.set(key,e.ts);
      if(e.ph==='e'&&open.has(key)){render.push((e.ts-open.get(key))/1000);open.delete(key);}
    }
    if(e.name==='AnimationFrame::Presentation')presentation.push(e.ts);
  }
  presentation.sort((a,b)=>a-b);
  return{renderStageMs:stats(render),presentationIntervalsMs:stats(presentation.slice(1).map((t,i)=>(t-presentation[i])/1000)),note:'Chromium trace render stage, not GPU raster duration or physical input-to-photon latency'};
}
module.exports={stats,summarize};
if(require.main===module)console.log(JSON.stringify(summarize(JSON.parse(fs.readFileSync(process.argv[2])).traceEvents),null,2));
