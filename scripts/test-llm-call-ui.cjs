const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname,'..');
const output = fs.mkdtempSync('/tmp/flops-call-ui-');
const config = require('../config/webpack.config.js');
webpack({...config,mode:'development',devtool:false,entry:path.join(__dirname,'fixtures/llm-call-boundaries-probe.jsx'),
  resolve:{...config.resolve,alias:{...config.resolve?.alias,'call-protocol-fixture':process.env.FLOPS_CALL_FIXTURE||'/tmp/flops-call-protocol.json'}},
  output:{path:output,filename:'probe.js'},plugins:config.plugins},(error,stats)=>{
  if(error||stats.hasErrors()){console.error(error||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
  fs.writeFileSync(path.join(output,'index.html'),'<!doctype html><meta charset="utf-8"><div id="root"></div><script src="probe.js"></script>');
  fs.writeFileSync(path.join(output,'main.cjs'),`
    const {app,BrowserWindow}=require('electron');const fs=require('node:fs');
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({width:1000,height:900,show:false,webPreferences:{backgroundThrottling:false}});
      win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('file:')&&!details.url.startsWith('data:')}));
      try{
        await win.loadFile(${JSON.stringify(path.join(output,'index.html'))});
        const result=await win.webContents.executeJavaScript('window.callProbe');
        fs.writeFileSync(${JSON.stringify(path.join(output,'result.json'))},JSON.stringify(result,null,2));
        console.log(JSON.stringify({output:${JSON.stringify(output)},...result}));
        for(const theme of ['light','dark'])for(const view of ['default','debug','detail','tool-menu','submenu','stream']){
          await win.webContents.executeJavaScript('window.prepareCallVisual('+JSON.stringify(theme)+','+JSON.stringify(view)+')');
          fs.writeFileSync(${JSON.stringify(output)}+'/'+theme+'-'+view+'.png',(await win.webContents.capturePage()).toPNG());
        }
        app.exit(result?.ok?0:1);
      }catch(error){console.error(error);app.exit(1);}
    });`);
  const child=spawn(path.join(root,'node_modules/.bin/electron'),[path.join(output,'main.cjs'),`--user-data-dir=${output}/profile`],{stdio:'inherit',env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
  child.on('exit',code=>{process.exitCode=code;});
});
