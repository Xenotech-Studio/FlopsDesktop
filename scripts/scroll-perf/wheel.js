export * from '../../src/flowtask-core/components/FlowChart/canvasWheel.js';
import {bindCanvasWheel as bind,nativeCanvasAction} from '../../src/flowtask-core/components/FlowChart/canvasWheel.js';
export function bindCanvasWheel(options){
  window.__perfReset=()=>options.setViewport({x:0,y:0,zoom:0.6},{duration:0});
  window.__perfReadViewport=options.getViewport;
  const applied=options.setViewport;
  options={...options,setViewport:(...args)=>{const start=performance.now();const result=applied(...args);window.__perfApplied?.(performance.now()-start);return result;}};
  if(!location.search && !window.__perfBenchmark)return bind({...options,nativeSource:window.__perfSource});
  // Measurement-only candidate. Not shipped in the product. Each event still
  // passes the real core gates; only accepted pan updates are deferred.
  let pending=null,frame=null,pan=false;
  const flush=()=>{if(frame!==null)cancelAnimationFrame(frame);frame=null;if(pending){const next=pending;pending=null;options.setViewport(next,{duration:0});}};
  const dispose=bind({...options,
    nativeSource:{available:true,onEvent:cb=>window.__perfSource.onEvent(e=>{pan=window.__perfBenchmark ? window.__perfBatch && e.kind==='magnify' : nativeCanvasAction(e)==='pan';if(!pan)flush();cb(e);})},
    getViewport:()=>pending||options.getViewport(),
    setViewport:(next,opts)=>{if(!pan)return options.setViewport(next,opts);pending=next;if(frame===null)frame=requestAnimationFrame(flush);},
  });
  return()=>{if(frame!==null)cancelAnimationFrame(frame);pending=null;dispose();};
}
