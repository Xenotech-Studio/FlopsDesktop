const {test}=require('node:test');
const assert=require('node:assert/strict');
const {stats,summarize}=require('./trace-summary.cjs');
test('missing native samples are unknown, not zero',()=>{
  assert.deepEqual(stats([undefined,NaN]),{n:0,median:null,p95:null,max:null});
});
test('trace statistics use marked renderer interval and pair render stages',()=>{
  const event=(name,ts,ph,pid=1)=>({name,ts,ph,pid,tid:2,id2:{local:'frame'}});
  const result=summarize([
    event('scroll-perf:start',1000,'I'),event('scroll-perf:end',4000,'I'),
    event('AnimationFrame::Render',1100,'b'),event('AnimationFrame::Render',1300,'e'),
    event('AnimationFrame::Render',1100,'b',99),event('AnimationFrame::Render',3900,'e',99),
    event('AnimationFrame::Presentation',1400,'n'),event('AnimationFrame::Presentation',3400,'n'),
    event('AnimationFrame::Presentation',5000,'n'),
  ]);
  assert.equal(result.renderStageMs.median,.2);
  assert.equal(result.presentationIntervalsMs.median,2);
  assert.throws(()=>summarize([]),/Missing/);
});
