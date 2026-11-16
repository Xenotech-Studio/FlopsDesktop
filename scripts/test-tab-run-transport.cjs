const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm'),babel=require('@babel/core');
const base=path.resolve(__dirname,'..');
const compile=file=>babel.transformSync(fs.readFileSync(path.join(base,file),'utf8'),{babelrc:false,configFile:false,presets:[['@babel/preset-env',{targets:{node:'current'}}]]}).code;
test('production inbox transport drops buffered frames after foreground abort and stop',async()=>{
 const connections=[],events=[],timeouts=[];let foreground;
 const module={exports:{}};
 vm.runInNewContext(compile('src/lib/streamInbox.js'),{module,exports:module.exports,AbortController,TextDecoder,Date,JSON,
  setInterval:()=>1,clearInterval(){},setTimeout:fn=>{timeouts.push(fn);return 1;},clearTimeout(){},
  require:name=>name.includes('appForeground')?{subscribeAppForeground:fn=>{foreground=fn;return ()=>{};}}:{fetchRuntimeCoreOrV1:async(_url,_path,{signal})=>{
   const connection={signal,reads:[]};connections.push(connection);
   return {ok:true,body:{getReader:()=>({read:()=>new Promise(resolve=>connection.reads.push(resolve))})}};
  }},
 });
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 const frame=(c,event)=>c.reads.shift()({done:false,value:new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n')});
 const stop=module.exports.runInboxStreamLoop('fixture',ev=>events.push(ev));await tick();
 frame(connections[0],{type:'inbox_snapshot',running:{}});await tick();assert.equal(events.length,1);
 foreground();assert.equal(connections[0].signal.aborted,true);
 frame(connections[0],{type:'conversation_run',conversation_id:'a',running:true});await tick();assert.equal(events.length,1);
 connections[0].reads.shift()({done:true});await tick();timeouts.shift()();await tick();
 assert.equal(connections.length,2);frame(connections[1],{type:'inbox_snapshot',running:{}});await tick();assert.equal(events.length,2);
 stop();frame(connections[1],{type:'conversation_run',conversation_id:'a',running:true});await tick();assert.equal(events.length,2);
 connections[1].reads.shift()({done:true});await tick();assert.equal(timeouts.length,0);
});
test('production run state ignores old account reads and stream callbacks',async()=>{
 const module={exports:{}};vm.runInNewContext(compile('src/lib/conversationRunState.js'),{module,exports:module.exports});
 let projection;const store=module.exports.createConversationRunState({read:async()=>({conversation:{}}),publish:p=>projection=p});
 const token={};store.panel('a',true,{type:'begin',token});const ticket=store.panel('a',false,{type:'read'});store.reset();
 store.panel('a',true,{type:'run',token,runId:'old'});store.panel('a',false,{type:'snapshot',ticket,conversation:{active_chat_v2_run_id:'old'}});
 assert.deepEqual(Object.keys(projection),[]);
});
