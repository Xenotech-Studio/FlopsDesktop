const {app,BrowserWindow,session}=require('electron');
const fs=require('fs'),path=require('path'),assert=require('assert/strict');
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1120,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false}});
 session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_,cb)=>cb({cancel:true}));
 win.webContents.on('console-message',(_,level,message)=>{if(level>=3)console.error(message);});
 const js=code=>win.webContents.executeJavaScript(code);
 const wait=ms=>new Promise(r=>setTimeout(r,ms));
 try{
  await win.loadFile(path.join(fs.readFileSync('/tmp/flops-cloud-ui-dir','utf8'),'index.html'));await wait(200);
  await js('window.dispatchInbox(window.fixture)');await wait(200);
  await js(`document.querySelector('[data-tab-id]').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));document.querySelector('.composer-executor-pill').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));`);await wait(400);
  let facts=await js(`({count:document.querySelector('.composer-executor-pill-count')?.textContent,clock:!!document.querySelector('.conversation-tab-task-icon'),hover:document.querySelectorAll('.conversation-tab-hover-task').length,cards:document.querySelectorAll('.executor-pill-task-item').length,options:[...document.querySelectorAll('option')].map(x=>x.textContent)})`);
  console.log(JSON.stringify(facts));
  assert.equal(facts.count,'4');assert.equal(facts.clock,true);assert.equal(facts.hover,4);assert.equal(facts.cards,4);assert(facts.options.includes('其他 Flops 对话'));
  await js(`const select=document.querySelector('select');select.value='__flops_conversations__';select.dispatchEvent(new Event('change',{bubbles:true}));`);await wait(100);
  assert.equal(await js(`document.querySelectorAll('.executor-pill-task-item').length`),2);
  assert.equal(await js(`document.querySelectorAll('.executor-pill-task-item[role=button]').length`),0);
  await js(`document.querySelector('.executor-pill-task-item').click()`);await wait(50);
  assert.equal(await js('window.detailCalls||0'),0);
  await js(`window.dispatchInbox({...window.fixture,type:'cloud_background',cloud_revision:'2',cloud_tasks:{parent:{
   'flops:child-a':{...window.fixture.cloud_tasks.parent['flops:child-a'],status:'waiting_key',waiting_key_count:2},
   'flops:child-b':{...window.fixture.cloud_tasks.parent['flops:child-b'],status:'running',waiting_key_count:1}
  }}})`);await wait(100);
  const lockedFacts=await js(`({count:document.querySelector('.composer-executor-pill-count').textContent,
   cards:[...document.querySelectorAll('.executor-pill-task-item')].map(x=>x.textContent),
   hover:[...document.querySelectorAll('.conversation-tab-hover-task-meta')].map(x=>x.textContent)})`);
  assert.equal(lockedFacts.count,'4');
  assert.match(lockedFacts.cards[0],/等待解锁.*2 条输入等待解锁，尚未执行/s);
  assert.match(lockedFacts.cards[0],/绑定的 Agent.*打开目标对话.*申请授权/s);
  assert(!/已跑|等待完成通知/.test(lockedFacts.cards[0]));
  assert.match(lockedFacts.cards[1],/正在执行.*1 条输入等待解锁/s);
  assert(lockedFacts.hover.includes('等待解锁'));
  fs.writeFileSync('/tmp/flops-cloud-background-'+await js('window.product')+'-running.png',(await win.webContents.capturePage()).toPNG());
  await js(`window.dispatchInbox({type:'cloud_background',cloud_revision:'3',cloud_tasks:{}})`);await wait(100);
  assert.equal(await js(`document.querySelector('.composer-executor-pill-count')?.textContent`),'2');
  assert.equal(await js(`document.querySelectorAll('.conversation-tab-hover-task').length`),2);
  assert.equal(await js(`[...document.querySelectorAll('option')].some(x=>x.textContent==='其他 Flops 对话')`),false);
  await js(`window.dispatchInbox({...window.fixture,type:'cloud_background',cloud_revision:'2'})`);await wait(50);
  assert.equal(await js('Object.keys(window.state.parent).length'),2);
  await js(`document.querySelector('.executor-pill-task-item[role=button]').click()`);await wait(100);
  assert((await js('window.detailCalls||0'))>0);
  await js(`window.dispatchInbox({type:'inbox_snapshot',tasks:{},cloud_tasks:{},cloud_revision:'4'})`);await wait(100);
  assert.equal(await js(`document.querySelectorAll('.conversation-tab-task-icon').length`),0);
  assert.equal(await js(`document.querySelectorAll('.composer-executor-pill-count').length`),0);
  assert.equal(await js(`document.querySelectorAll('.conversation-tab-hover-task').length`),0);
  await js(`window.dispatchInbox({...window.fixture,cloud_revision:'5'});window.dispatchInbox({...window.fixture,cloud_revision:'6'})`);await wait(100);
  assert.equal(await js('Object.keys(window.state.parent).length'),4);
  assert((await js('window.calls')).every(d=>['mac','linux'].includes(d)));
  await js(`window.cloudOnly=true;window.dispatchInbox({...window.fixture,tasks:{},cloud_revision:'7'})`);await wait(100);
  assert.equal(await js(`document.querySelector('.composer-executor-pill-count')?.textContent`),'2');
  fs.writeFileSync('/tmp/flops-cloud-background-'+await js('window.product')+'-ui-result.json',JSON.stringify({passed:true,checks:['production tab clock','production tab hover list','shared pill count/list/dropdown','cloud noninteractive','executor detail unchanged','terminal convergence','stale event ignored','reconnect identity','no cloud executor RPC']},null,2));
  console.log('PASS: production DOM integration (three surfaces)');
 }catch(e){console.error(e);process.exitCode=1;}
 finally{win.close();app.exit(process.exitCode||0);}
});
