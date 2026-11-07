import React,{Profiler,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ReactFlowProvider} from '@xyflow/react';
import FlowChart from '../../src/flowtask-core/components/FlowChart/FlowChart.jsx';
import {getNewTask} from '../../src/flowtask-core/graph/taskUtils.jsx';
import {configureFlowTaskCore} from '../../src/flowtask-core/core/deps.jsx';
import {CANVAS_WHEEL_EXCLUSIONS,nativeCanvasAction} from '../../src/flowtask-core/components/FlowChart/canvasWheel.js';
configureFlowTaskCore({preferenceStore:{get:(_k,d)=>d,set(){},remove(){}}});
const fixtures=Array.from({length:372},(_,i)=>({...getNewTask(String(i),'task','perf',{x:(i%20)*260,y:Math.floor(i/20)*120,unorganized:false}),title:`测量任务 ${i} · 固定负载，不含用户数据`}));
let records=[],frames=[],commits=[],pending=[],active=false,lastFrame=0,nodeMutations=0;
let nodeRenders=0;
let clock={offset:0,errorBound:null};
const wall=()=>performance.timeOrigin+performance.now();
window.__perfReady=(async()=>{
  for(let i=0;i<20;i++){
    const start=wall(),main=await window.scrollPerf.clock(),end=wall();
    if(clock.errorBound===null||(end-start)/2<clock.errorBound)clock={offset:main-(start+end)/2,errorBound:(end-start)/2};
  }
})();
window.__perfCountNode=()=>{if(active)nodeRenders++;};
const original=window.flopsNativeScroll;
// Bridge is immutable. Expose timing through a proxy selected by this fixture's
// webpack alias (not a product capability or production optimization).
window.__perfSource={available:true,onEvent(cb){return original.onEvent(e=>{
  const target=document.elementFromPoint(e.clientX,e.clientY);
  if(active&&target?.closest('.react-flow')&&!target.closest(CANVAS_WHEEL_EXCLUSIONS)&&nativeCanvasAction(e)!=='skip'){records.push(e);pending.push(e);}
  cb(e);
});}};
const observer=new MutationObserver(changes=>{
  if(!active)return;
  nodeMutations+=changes.filter(c=>c.target.classList?.contains('react-flow__node')).length;
  if(changes.some(c=>c.target.classList?.contains('react-flow__viewport'))){
    const at=performance.timeOrigin+performance.now();
    for(const e of pending)e.domAt=at;
    pending=[];
  }
});
observer.observe(document.body,{attributes:true,attributeFilter:['style'],subtree:true});
function frame(t){if(active){if(lastFrame)frames.push(t-lastFrame);lastFrame=t;}requestAnimationFrame(frame);}requestAnimationFrame(frame);
const stats=a=>{a=a.filter(Number.isFinite).sort((a,b)=>a-b);return{n:a.length,median:a[Math.floor(a.length*.5)]??null,p95:a[Math.min(a.length-1,Math.floor(a.length*.95))]??null,max:a.at(-1)??null};};
function begin(){records=[];frames=[];commits=[];pending=[];lastFrame=0;nodeMutations=0;nodeRenders=0;performance.mark('scroll-perf:start');active=true;}
async function finish(){
  active=false;
  performance.mark('scroll-perf:end');
  const frameIntervals=stats(frames);
  const result={
    label:document.querySelector('#label').value,
    fixture:'372 real FlowChart task nodes, development, synthetic tasks; backgroundThrottling=false in fixture only',
    events:records.length,frameCount:frames.length,
    nativeToMain:stats(records.map(e=>e.nativeToMainMs)),
    ipc:stats(records.map(e=>e.receivedAt+clock.offset-e.sentAt)),clockCalibration:clock,
    receiveToDOM:stats(records.map(e=>e.domAt-e.receivedAt)),
    frameIntervals,reactCommitDuration:stats(commits),nodeRenders,
    nodeStyleMutations:nodeMutations,eventsPerFrame:records.length/frames.length,
    longFrames:frames.filter(t=>t>frameIntervals.median*1.5).length,
    uncommitted:pending.length,records,frames,commits,
  };
  const output=await window.scrollPerf.save(result);
  document.querySelector('#status').textContent=output;
  return result;
}
window.perfHarness={begin,finish};
function App(){const[tasks,setTasks]=useState(fixtures);return <><div className="nowheel" style={{position:'fixed',zIndex:99999,background:'white',padding:8}}><input id="label" defaultValue={location.search?'raf-candidate':'baseline'}/><button onClick={async()=>{begin();await window.scrollPerf.run();await finish();}}>合成 100Hz · 2 秒</button><button onClick={begin}>开始真实触控板记录</button><button onClick={finish}>停止并保存</button><span id="status">真实采样：点开始，在下方画布连续平移约 2 秒，再点停止。</span></div><Profiler id="flow" onRender={(_id,_phase,duration)=>{if(active)commits.push(duration);}}><ReactFlowProvider><FlowChart projectId="perf" tasks={tasks} setTasks={setTasks} userOptions={[]} projects={[]} requestUserInfo={()=>{}} sideBarWidth={0}/></ReactFlowProvider></Profiler></>;}
document.body.style.margin='0';document.body.style.height='100vh';
const root=document.createElement('div');root.style.height='100vh';document.body.append(root);createRoot(root).render(<App/>);
