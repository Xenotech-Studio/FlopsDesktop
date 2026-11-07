import React,{Profiler,useState,useEffect,useLayoutEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {ReactFlowProvider} from '@xyflow/react';
import FlowChart from '../../src/flowtask-core/components/FlowChart/FlowChart.jsx';
import {getNewTask} from '../../src/flowtask-core/graph/taskUtils.jsx';
import {configureFlowTaskCore} from '../../src/flowtask-core/core/deps.jsx';
import {CANVAS_WHEEL_EXCLUSIONS,nativeCanvasAction} from '../../src/flowtask-core/components/FlowChart/canvasWheel.js';
import StreamFixture from './stream-fixture.jsx';
configureFlowTaskCore({preferenceStore:{get:(_k,d)=>d,set(){},remove(){}}});
const fixtures=Array.from({length:372},(_,i)=>({...getNewTask(String(i),'task','perf',{x:(i%20)*260,y:Math.floor(i/20)*120,unorganized:false}),title:`测量任务 ${i} · 固定负载，不含用户数据`}));
let records=[],frames=[],commits=[],pending=[],active=false,lastFrame=0,nodeMutations=0;
let nodeRenders=0;
let componentCommits=[];
window.__perfComponentCommit=(id,phase,duration,_base,start,commit)=>{if(active)componentCommits.push({id,phase,duration,start,commit});};
window.__perfBenchmark=new URLSearchParams(location.search).has('benchmark');
let applies=[],lastDOM=null,stoppedAt=null;
let loadSamples=[],sourceLatencies=[],sourceCount=0;
window.__perfApplied=cost=>{if(active)applies.push({at:wall(),cost});};
let clock={offset:0,errorBound:null};
const wall=()=>performance.timeOrigin+performance.now();
window.__perfReady=(async()=>{
  for(let i=0;i<20;i++){
    const start=wall(),main=await window.scrollPerf.clock(),end=wall();
    if(clock.errorBound===null||(end-start)/2<clock.errorBound)clock={offset:main-(start+end)/2,errorBound:(end-start)/2};
  }
})();
window.__perfCountNode=()=>{if(active)nodeRenders++;};
window.__perfRecordDOM=e=>{
  if(!active)return;
  const record={kind:'wheel',trusted:e.isTrusted,deltaX:e.deltaX,deltaY:e.deltaY,deltaMode:e.deltaMode,receivedAt:wall(),browserAt:performance.timeOrigin+e.timeStamp};
  records.push(record);pending.push(record);return record;
};
const original=window.flopsNativeScroll;
// Bridge is immutable. Expose timing through a proxy selected by this fixture's
// webpack alias (not a product capability or production optimization).
window.__perfSource={available:true,onEvent(cb){return original.onEvent(e=>{
  const target=document.elementFromPoint(e.clientX,e.clientY);
  if(active&&target?.closest('.react-flow')&&!target.closest(CANVAS_WHEEL_EXCLUSIONS)&&nativeCanvasAction(e)!=='skip'){records.push(e);pending.push(e);}
  const start=performance.now();cb(e);e.processMs=performance.now()-start;e.processedAt=wall();
});}};
const observer=new MutationObserver(changes=>{
  if(!active)return;
  nodeMutations+=changes.filter(c=>c.target.classList?.contains('react-flow__node')).length;
  if(changes.some(c=>c.target.classList?.contains('react-flow__viewport'))){
    const at=performance.timeOrigin+performance.now();
    lastDOM=at;
    for(const e of pending)e.domAt=at;
    pending=[];
  }
});
observer.observe(document.body,{attributes:true,attributeFilter:['style'],subtree:true});
function frame(t){if(active){if(lastFrame)frames.push(t-lastFrame);lastFrame=t;}requestAnimationFrame(frame);}requestAnimationFrame(frame);
const stats=a=>{a=a.filter(Number.isFinite).sort((a,b)=>a-b);return{n:a.length,median:a[Math.floor(a.length*.5)]??null,p95:a[Math.min(a.length-1,Math.floor(a.length*.95))]??null,max:a.at(-1)??null};};
function begin(){componentCommits=[];records=[];frames=[];commits=[];pending=[];applies=[];loadSamples=[];sourceLatencies=[];sourceCount=0;lastDOM=null;stoppedAt=null;lastFrame=0;nodeMutations=0;nodeRenders=0;performance.mark('scroll-perf:start');active=true;}
async function finish(){
  active=false;
  performance.mark('scroll-perf:end');
  const frameIntervals=stats(frames);
  const result={
    label:document.querySelector('#label').value,
    componentCommits,
    loadComparison:sourceCount?{sourceCount,sourceLatency:stats(sourceLatencies),loadSamples,trusted:records.every(e=>e.trusted===true),domMode:window.__perfDOM}:undefined,
    fixture:'372 real FlowChart task nodes, development, synthetic tasks; backgroundThrottling=false in fixture only',
    events:records.length,frameCount:frames.length,
    nativeToMain:stats(records.map(e=>e.nativeToMainMs)),
    ipc:stats(records.map(e=>e.receivedAt+clock.offset-e.sentAt)),clockCalibration:clock,
    receiveToDOM:stats(records.map(e=>e.domAt-e.receivedAt)),
    frameIntervals,reactCommitDuration:stats(commits),nodeRenders,
    nodeStyleMutations:nodeMutations,eventsPerFrame:records.length/frames.length,
    longFrames:frames.filter(t=>t>frameIntervals.median*1.5).length,
    uncommitted:pending.length,records,frames,commits,
    viewport:window.__perfReadViewport?.(),
    processMs:stats(records.map(e=>e.processMs)),applyMs:stats(applies.map(e=>e.cost)),applies,
    stopToDOM:stoppedAt!==null&&lastDOM!==null?Math.max(0,lastDOM+clock.offset-stoppedAt):null,
    processedAfterStop:records.filter(e=>stoppedAt!==null&&e.processedAt+clock.offset>stoppedAt).length,
    sendToDOM:stats(records.map(e=>e.domAt+clock.offset-e.sentAt)),
    inputHz:records.length>1?(records.length-1)*1000/(records.at(-1).sentAt-records[0].sentAt):null,
    appliedHz:applies.length>1?(applies.length-1)*1000/(applies.at(-1).at-applies[0].at):null,
    pendingPeak:Math.max(0,...records.map(e=>records.filter(x=>x.sentAt<=e.sentAt&&x.processedAt+clock.offset>e.sentAt).length)),
  };
  const output=await window.scrollPerf.save(result);
  document.querySelector('#status').textContent=output;
  return result;
}
window.perfHarness={begin,finish};
window.perfHarness.streamTrial=async mode=>{
  await window.__perfReady;window.__perfReset();window.__perfSetStream(mode.startsWith('stream'));
  await new Promise(r=>setTimeout(r,500));document.querySelector('#label').value=mode;begin();
  ({stoppedAt}=await window.scrollPerf.run(mode.endsWith('magnify')?'magnify':'pan'));
  window.__perfSetStream(false);await new Promise(r=>setTimeout(r,200));return finish();
};
window.perfHarness.realAgentTrial=async()=>{
  window.__perfReset();window.__perfSetStream(true,true);await new Promise(r=>setTimeout(r,500));
  document.querySelector('#label').value='real-agent';begin();let done=false,error;
  const agent=window.scrollPerf.agent().catch(e=>{error=e.message;}).finally(()=>{done=true;});
  let i=0;while(!done){window.__perfReset();await window.scrollPerf.run(i++%2?'magnify':'pan');}
  await agent;await new Promise(r=>setTimeout(r,300));const result=await finish();if(error)throw Error(error);return result;
};
window.perfHarness.loadTrial=async mode=>{
  await window.__perfReady;window.__perfDOM=mode.startsWith('dom');window.__perfReset();
  window.__perfSetLoad(mode.endsWith('busy'));await new Promise(r=>setTimeout(r,500));
  document.querySelector('#label').value=mode;begin();
  const input=await window.scrollPerf.run(window.__perfDOM?'dom':'pan');stoppedAt=input.stoppedAt;
  await new Promise(r=>setTimeout(r,1500));window.__perfSetLoad(false);
  let index=0;
  for(const e of records){
    const count=window.__perfDOM?Math.abs(e.deltaY):1;
    if(!Number.isInteger(count)||count<1)throw Error('Unexpected DOM coalescing units');
    if(window.__perfDOM && (e.deltaMode!==0 || !e.trusted || e.deltaX!==2*e.deltaY))throw Error('Unexpected browser wheel');
    e.sourceTimes=input.sources.slice(index,index+count);
    for(let i=0;i<count;i++)sourceLatencies.push(e.domAt+clock.offset-input.sources[index++]);
  }
  sourceCount=input.sources.length;
  if(index!==sourceCount)throw Error(`Input conservation failed: ${index}/${sourceCount}`);
  return finish();
};
function LoadProbe(){
  const [enabled,setEnabled]=useState(false),[tick,setTick]=useState(0);window.__perfSetLoad=setEnabled;
  useEffect(()=>{if(!enabled)return;const timer=setInterval(()=>flushSync(()=>setTick(t=>t+1)),200);return()=>clearInterval(timer);},[enabled]);
  useLayoutEffect(()=>{if(!enabled)return;const start=performance.now();
    // Explicit stress fixture: emulate 40ms of non-yielding commit work.
    while(performance.now()-start<40){}if(active)loadSamples.push(performance.now()-start);
  },[enabled,tick]);
  return <div className="nowheel" style={{position:'fixed',right:0,top:0,width:150,height:300,overflow:'hidden',zIndex:100000}}>
    {enabled&&Array.from({length:500},(_,i)=><div key={i}>{i}: {tick}</div>)}</div>;
}
window.perfHarness.trial=async kind=>{
  await window.__perfReady;window.__perfBatch=kind.endsWith('-batch');window.__perfReset();
  await new Promise(r=>setTimeout(r,500));document.querySelector('#label').value=kind;
  begin();({stoppedAt}=await window.scrollPerf.run(kind.startsWith('magnify')?'magnify':'pan'));
  await new Promise(r=>setTimeout(r,1500));return finish();
};
function App(){const[tasks,setTasks]=useState(fixtures);return <><div className="nowheel" style={{position:'fixed',zIndex:99999,background:'white',padding:8}}><input id="label" defaultValue={location.search?'raf-candidate':'baseline'}/><button onClick={async()=>{begin();await window.scrollPerf.run();await finish();}}>合成 100Hz · 2 秒</button><button onClick={begin}>开始真实触控板记录</button><button onClick={finish}>停止并保存</button><span id="status">真实采样：点开始，在下方画布连续平移约 2 秒，再点停止。</span></div><Profiler id="flow" onRender={(_id,_phase,duration)=>{if(active)commits.push(duration);}}><ReactFlowProvider><FlowChart projectId="perf" tasks={tasks} setTasks={setTasks} userOptions={[]} projects={[]} requestUserInfo={()=>{}} sideBarWidth={0}/></ReactFlowProvider></Profiler></>;}
document.body.style.margin='0';document.body.style.height='100vh';
const root=document.createElement('div');root.style.height='100vh';document.body.append(root);createRoot(root).render(<><App/>{new URLSearchParams(location.search).has('load')&&<LoadProbe/>}{new URLSearchParams(location.search).has('stream')&&<StreamFixture/>}</>);
