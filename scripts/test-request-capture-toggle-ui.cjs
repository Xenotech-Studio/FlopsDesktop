const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const webpack = require('webpack');
const root = path.resolve(__dirname,'..');
const output = fs.mkdtempSync('/tmp/flops-capture-toggle-');
const config = require('../config/webpack.config.js');
webpack({...config,mode:'development',devtool:false,entry:path.join(__dirname,'fixtures/request-capture-toggle-probe.jsx'),
  output:{path:output,filename:'probe.js'},plugins:config.plugins},(error,stats)=>{
  if(error||stats.hasErrors()){console.error(error||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
  fs.writeFileSync(path.join(output,'index.html'),'<!doctype html><meta charset="utf-8"><div id="root"></div><script src="probe.js"></script>');
  fs.writeFileSync(path.join(output,'main.cjs'),`
    const {app,BrowserWindow}=require('electron');const fs=require('node:fs');
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({width:660,height:380,useContentSize:true,show:false,webPreferences:{backgroundThrottling:false}});
      win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('file:')&&!details.url.startsWith('data:')}));
      try{
        win.webContents.setZoomFactor(1);await win.loadFile(${JSON.stringify(path.join(output,'index.html'))});
        win.webContents.debugger.attach('1.3');await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
        let result=await win.webContents.executeJavaScript('window.callProbe');
        if(result.ok){await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:String.fromCharCode(13)});await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});result=await win.webContents.executeJavaScript('window.verifyKeyboard()');}
        fs.writeFileSync(${JSON.stringify(path.join(output,'result.json'))},JSON.stringify(result,null,2));
        console.log(JSON.stringify({output:${JSON.stringify(output)},...result}));
        const styles=[];
        for(const theme of ['light','dark'])for(const view of ['off','on','loading','error']){
          styles.push(await win.webContents.executeJavaScript('window.prepareCallVisual('+JSON.stringify(theme)+','+JSON.stringify(view)+')'));
          fs.writeFileSync(${JSON.stringify(output)}+'/'+theme+'-'+view+'.png',(await win.webContents.capturePage()).toPNG());
        }
        fs.writeFileSync(${JSON.stringify(path.join(output,'styles.json'))},JSON.stringify(styles,null,2));
        const comparison=${JSON.stringify(path.join(output,'comparison.html'))};
        fs.writeFileSync(comparison,'<!doctype html><style>body{margin:0;display:grid;grid-template-columns:660px 660px;background:#ddd;font:13px system-ui}figure{margin:0}figcaption{height:24px;padding-left:12px;line-height:24px}img{display:block;width:660px;height:380px}</style>'+['light-off','light-on','dark-off','dark-on'].map(v=>'<figure><figcaption>'+v+' · 100% (660 × 380 CSS px)</figcaption><img src="'+v+'.png"></figure>').join(''));
        win.setContentSize(1320,808);await win.loadFile(comparison);
        await win.webContents.executeJavaScript('Promise.all([...document.images].map(i=>i.decode())).then(()=>new Promise(r=>setTimeout(r,200)))');
        fs.writeFileSync(${JSON.stringify(path.join(output,'on-off-comparison.png'))},(await win.webContents.capturePage()).toPNG());
        app.exit(result?.ok?0:1);
      }catch(error){console.error(error);app.exit(1);}
    });`);
  const child=spawn(path.join(root,'node_modules/.bin/electron'),[path.join(output,'main.cjs'),`--user-data-dir=${output}/profile`,'--force-device-scale-factor=1'],{stdio:'inherit',env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
  child.on('exit',code=>{process.exitCode=code;});
});
