export * from '../../src/flowtask-core/components/FlowChart/canvasWheel.js';
import {bindCanvasWheel as bind,nativeCanvasAction} from '../../src/flowtask-core/components/FlowChart/canvasWheel.js';
export function bindCanvasWheel(options){
  if(!location.search)return bind({...options,nativeSource:window.__perfSource});
  // Measurement-only candidate. Not shipped in the product. Each event still
  // passes the real core gates; only accepted pan updates are deferred.
  let pending=null,frame=null,pan=false;
  const flush=()=>{if(frame!==null)cancelAnimationFrame(frame);frame=null;if(pending){const next=pending;pending=null;options.setViewport(next,{duration:0});}};
  const dispose=bind({...options,
    nativeSource:{available:true,onEvent:cb=>window.__perfSource.onEvent(e=>{pan=nativeCanvasAction(e)==='pan';if(!pan)flush();cb(e);})},
    getViewport:()=>pending||options.getViewport(),
    setViewport:(next,opts)=>{if(!pan)return options.setViewport(next,opts);pending=next;if(frame===null)frame=requestAnimationFrame(flush);},
  });
  return()=>{if(frame!==null)cancelAnimationFrame(frame);pending=null;dispose();};
}
