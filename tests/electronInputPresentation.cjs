const { app, ipcMain, BrowserWindow } = require('electron');
const fs = require('node:fs'); const path = require('node:path'); const {pathToFileURL}=require('node:url');
const assert = require('node:assert/strict');
const at=process.argv.findIndex(arg=>arg.endsWith('electronInputPresentation.cjs'));
const [coreUrl,serverUrl,configPath,probeDir,webModule]=process.argv.slice(at+1);
process.on('uncaughtException',error=>{console.error(error);app.exit(1);});
app.setPath('userData',path.join(probeDir,'user-data'));app.disableHardwareAcceleration();
process.env.FLOPS_RUNTIME_URL=coreUrl;
setTimeout(()=>app.exit(2),45000).unref();
const {requestRuntime}=require('../bridge/runtimeClient');
const {registerIpcHandlers}=require('../main/ipcHandlers');
app.whenReady().then(async()=>{
 const noop=async()=>({});
 registerIpcHandlers({ipcMain,app,settings:{},getMainWindow:()=>null,runtime:{requestRuntimeWithAutoStart:requestRuntime,
 requestRuntimeStatusOnly:requestRuntime,startCoreServiceFromUi:noop,restartCoreServiceFromUi:noop,stopCoreServiceFromUi:noop}});
 const win=new BrowserWindow({show:false,width:850,height:650,webPreferences:{nodeIntegration:true,contextIsolation:false}});
 const html=path.join(probeDir,'presentation.html');fs.writeFileSync(html,`<html><meta charset="utf-8"><style>body{background:#181818;color:#eee;font:18px sans-serif;padding:30px}section{border:1px solid #555;padding:15px;margin:14px}button,textarea{font:18px sans-serif}#flow{min-height:100px}</style><body><h2>Isolated send presentation probe</h2><section id="flow"></section><section id="queue"></section><section id="retry"></section><textarea id="composer"></textarea><button id="send">发送</button></body></html>`);
 await win.loadFile(html);
 const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
 const modules={desktop:pathToFileURL(path.resolve(__dirname,'../src/utils/inputPresentation.mjs')).href,web:pathToFileURL(webModule).href};
 const result=await win.webContents.executeJavaScript(`(async()=>{
 const assert=require('node:assert/strict'); const {ipcRenderer}=require('electron');const traces=[];
 const modules=${JSON.stringify(modules)};const config=${JSON.stringify(config)};
 const core=${JSON.stringify(coreUrl)},server=${JSON.stringify(serverUrl)};
 const payload=[{type:'text',text:'test @mention with attachments'},{type:'image_url',image_url:{url:'https://example.test/image.png'}},{type:'flops_attachment',url:'https://example.test/file.pdf',filename:'file.pdf',mime_type:'application/pdf'}];
 const refs=config.refs;
 for(const client of ['web','desktop']) {
  const {startInputPresentation,projectInputPresentation,reconcilePendingPresentation}=await import(modules[client]);
  for(const mode of ['idle','busy','failure']) {
   const cid=config.conversations[client+'-'+mode],id=client+'-'+mode;let history=[],queue=[],local=[],snapshot;
   const composer=document.querySelector('#composer');composer.value='test @mention with attachments';let composerRefs=structuredClone(refs),attachments=structuredClone(payload.slice(1));
   const render=()=>{const view=projectInputPresentation(history,queue,local,cid);
    document.querySelector('#flow').textContent=view.messages.map(m=>JSON.stringify(m.content)).join('\\n');
    document.querySelector('#queue').textContent=view.queue.map(m=>JSON.stringify(m.content)).join('\\n');
    document.querySelector('#retry').textContent=view.retries.length?'发送未确认，重试':'';return view;};
   const trace=phase=>{const view=render();const row={client,mode,phase,composer:composer.value,flow:view.messages.length,queue:view.queue.length,retry:view.retries.length};traces.push(row);return row;};
   const submit=async()=>{
    const body={conversation_id:cid,client_msg_id:id,message:snapshot.content,flops_refs:snapshot.refs};
    if(client==='desktop'&&mode==='busy')return ipcRenderer.invoke('core:chat:enqueueSendQueue',body);
    const url=client==='desktop'?core+'/core/chat/stream':server+'/api/conversations/'+cid+'/'+(mode==='busy'?'send_queue':'chat_v2');
    const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!response.ok)throw Error(client+' '+mode+' admission rejected '+response.status+' '+await response.text());
    if(mode==='busy')return response.json();
    const frames=(await response.text()).split('\\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
    const error=frames.find(f=>f.error);if(error)throw Error(error.error);
    assert.ok(frames.some(f=>f.type==='input_accepted'));return frames.find(f=>f.type==='input_accepted');
   };
   let request;
   document.querySelector('#send').onclick=()=>{
    snapshot=startInputPresentation({id,content:payload,refs:composerRefs,conversationId:cid,direct:mode!=='busy',
     clearComposer:()=>{composer.value='';composerRefs=[];attachments=[];},
     publish:item=>{if(mode==='busy')queue=[item];else local=[item];}});
    const immediate=trace('click-before-network');assert.equal(immediate.composer,'');assert.equal(immediate.flow,mode==='busy'?0:1);assert.equal(immediate.queue,mode==='busy'?1:0);
    assert.deepEqual(snapshot.content,payload);assert.deepEqual(snapshot.refs,refs);assert.equal(attachments.length,0);
    request=submit();
   };
   document.querySelector('#send').click();
   // Reproduce outbox hydration before acceptance; it must never move direct sends.
   queue=reconcilePendingPresentation([{...snapshot,pending:false,local_pending:true}],queue);
   const inflight=trace('hydrate-inflight');assert.equal(inflight.flow,mode==='busy'?0:1);assert.equal(inflight.queue,mode==='busy'?1:0);
   composer.value='new draft typed while sending';
   try{await request;if(mode==='failure')assert.fail('expected refusal');
    if(mode==='busy')queue=[{...snapshot,pending:false,local_pending:false}];else local=[{...snapshot,pending:false,local_pending:false}];
    trace('accepted');assert.equal(composer.value,'new draft typed while sending');
   }catch(error){if(mode!=='failure')throw error;local=[{...snapshot,pending:false,local_pending:true}];queue=[];
    const failed=trace('failed');assert.equal(failed.flow,1);assert.equal(failed.queue,0);assert.equal(failed.retry,1);assert.deepEqual(local[0].content,payload);assert.deepEqual(local[0].refs,refs);
    await submit();local=[{...snapshot,pending:false,local_pending:false}];trace('retry-accepted');
   }
   if(mode!=='busy'){history=[{role:'user',content:snapshot.content,metadata:snapshot.metadata}];const aligned=trace('canonical');assert.equal(aligned.flow,1);assert.equal(aligned.queue,0);assert.equal(aligned.retry,0);}
  }
 }
 return traces;
 })()`);
 assert.equal(result.filter(r=>r.phase==='click-before-network').length,6);
 fs.writeFileSync(path.join(probeDir,'presentation-traces.json'),JSON.stringify(result,null,2));
 fs.writeFileSync(path.join(probeDir,'presentation.png'),(await win.webContents.capturePage()).toPNG());
 console.log('INPUT_PRESENTATION_PASSED '+JSON.stringify(result));win.destroy();app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
