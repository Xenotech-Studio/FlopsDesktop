const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {registerScrollDiagnostics}=require('../main/scrollDiagnostics');
test('dev diagnostics fixed path, authorization, packaged denial and validation',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'scroll-diagnostics-test-'));
  try {
    for(const isPackaged of [false,true]) {
      const handlers={},timing=[];
      registerScrollDiagnostics({app:{isPackaged,getPath:()=>dir},ipcMain:{on:(k,fn)=>handlers[k]=fn,handle:(k,fn)=>handlers[k]=fn},authorized:e=>e.main===true,setTiming:v=>timing.push(v)});
      const event={main:true};handlers['scroll-perf:available'](event);assert.equal(event.returnValue,!isPackaged);
      assert.throws(()=>handlers['scroll-perf:start']({main:false}));
      if(isPackaged){assert.throws(()=>handlers['scroll-perf:start'](event));await assert.rejects(()=>handlers['scroll-perf:finish'](event,{}));continue;}
      handlers['scroll-perf:start'](event);assert.ok(Number.isFinite(handlers['scroll-perf:clock'](event)));
      await assert.rejects(()=>handlers['scroll-perf:finish'](event,{}));
      const report={events:[],frames:[],path:'/ignored'};
      const file=await handlers['scroll-perf:finish'](event,report);
      assert.equal(file,path.join(dir,'diagnostics','scroll-perf','latest.json'));
      assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),report);
      assert.equal(timing.at(-1),false);
    }
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});
