const {app,BrowserWindow}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
const out=process.argv[2], host=process.argv[3];
const uploads=[], errors=[], results=[];
let server;
const timeout=setTimeout(()=>{console.error('test timeout');app.exit(1)},45000);
app.whenReady().then(async()=>{
  server=http.createServer((req,res)=>{
    if(req.url==='/api/file_to_url'){
      const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
        const body=Buffer.concat(chunks);const name=/filename="([^"]+)"/.exec(body.toString())?.[1];
        uploads.push({name,bytes:body.length});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({url:`http://127.0.0.1:${server.address().port}/uploaded/${uploads.length}`}));
      });return;
    }
    const file=path.join(out,req.url==='/bundle.js'?'bundle.js':'index.html');
    res.setHeader('Content-Type',req.url==='/bundle.js'?'application/javascript':'text/html');res.end(fs.readFileSync(file));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
  const wc=win.webContents;
  wc.on('console-message',(_event,level,message)=>{if(level===3) errors.push(message)});
  await win.loadURL(`http://127.0.0.1:${server.address().port}`);
  wc.debugger.attach('1.3');
  const cdp=(method,params={})=>wc.debugger.sendCommand(method,params);
  const evaluate=code=>wc.executeJavaScript(code);
  await cdp('Page.enable');await cdp('DOM.enable');await cdp('Page.setInterceptFileChooserDialog',{enabled:true});
  let chooser;
  wc.debugger.on('message',(_e,method,params)=>{if(method==='Page.fileChooserOpened') chooser=params});
  const until=async(fn,label)=>{const end=Date.now()+4000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,25));}throw Error('timeout: '+label)};
  await until(()=>evaluate('!!window.pending'),'React mount');
  const click=async(selector)=>{
    const point=await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,top:document.elementsFromPoint(x,y).map(e=>e.tagName+':'+e.textContent.slice(0,30))}})()`);
    results.push({click:selector,...point});
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:point.x,y:point.y});
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:point.x,y:point.y});
  };
  const choose=async(files,direct=false)=>{
    chooser=null;
    if(!direct){await click('#plus');await until(()=>evaluate('!!document.querySelector("[role=menuitem]")'),'menu');}
    await click(direct?'#direct':'[role=menuitem]');
    await until(()=>!!chooser,'file chooser from trusted mouse input');
    assert.equal(chooser.mode,'selectMultiple');
    await cdp('DOM.setFileInputFiles',{files,backendNodeId:chooser.backendNodeId});
  };
  const txt=path.join(out,'probe.txt'), png=path.join(out,'probe.png'), big=path.join(out,'large.bin');
  fs.writeFileSync(txt,'FlowTask 17d0aef7 regression');
  fs.writeFileSync(png,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=','base64'));
  fs.writeFileSync(big,Buffer.alloc(12*1024*1024,65));
  results.push({input:await evaluate('({exists:!!document.querySelector("input"),display:getComputedStyle(document.querySelector("input")).display})')});
  await choose([txt]);
  await new Promise(r=>setTimeout(r,200));
  results.push({firstSelection:await evaluate('window.selection'),pending:await evaluate('window.pending.map(x=>({name:x.name,status:x.status}))'),uploads:[...uploads]});
  assert.equal(await evaluate('window.pending.length'),1,'selection must survive input reset');
  await until(()=>evaluate('window.pending.every(x=>x.status==="ready")'),'upload ready');
  await choose([txt]);await until(()=>uploads.length===2,'same file reselect');
  await choose([]);assert.equal(uploads.length,2,'cancel must not upload');
  await choose([txt,png,big]);await until(()=>uploads.length===5,'multi select');
  await choose([txt],true);await until(()=>uploads.length===6,'direct hook');
  for(const type of ['drop','paste']){
    await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['${type} bytes'],'${type}.txt',{type:'text/plain'}));const e=${type==='drop'?"new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt})":"new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt})"};document.querySelector('main').dispatchEvent(e)})()`);
  }
  await until(()=>uploads.length===8,'drop and paste uploads');
  await until(()=>evaluate('window.pending.length===8 && window.pending.every(x=>x.status==="ready")'),'all ready');
  assert.ok(uploads.find(x=>x.name==='large.bin').bytes>12*1024*1024);
  assert.equal(await evaluate('window.pending.find(x=>x.name==="probe.png").kind'),'image');
  assert.deepEqual(errors,[]);
  results.push({host,uploads,errors,status:'PASS',coverage:['menu trusted click / chooser event','same file reselect','cancel','multiple','12 MiB binary','image','direct hook','drop/paste shared pipeline']});
}).then(()=>{fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));clearTimeout(timeout);server?.close();app.exit(0)}).catch(error=>{fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({results,error:String(error)},null,2));console.error(JSON.stringify(results),error);server?.close();app.exit(1)});
