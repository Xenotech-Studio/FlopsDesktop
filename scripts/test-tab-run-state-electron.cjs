const {app,BrowserWindow,session}=require('electron');
const fs=require('fs'),path=require('path');
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1100,height:500,webPreferences:{contextIsolation:true,nodeIntegration:false}});
 session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_,cb)=>cb({cancel:true}));
 win.webContents.on('console-message',(_,level,message)=>{if(level>=3)console.error(message);});
 try{
  await win.loadFile(path.join(fs.readFileSync('/tmp/flops-tab-run-fixture-dir','utf8'),'index.html'));
  const result=await win.webContents.executeJavaScript('window.runChecks()');
  const suffix=process.argv.includes('--before')?'-before':'';
  fs.writeFileSync('/tmp/flops-tab-run-state'+suffix+'-results.json',JSON.stringify({passed:true,checks:result},null,2));
  fs.writeFileSync('/tmp/flops-tab-run-state'+suffix+'-dom.png',(await win.webContents.capturePage()).toPNG());
  console.log(JSON.stringify({passed:true,checks:result.length}));app.exit(0);
 }catch(e){console.error(e);app.exit(1);}
});
