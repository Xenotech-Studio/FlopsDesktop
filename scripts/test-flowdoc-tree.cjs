// Real host components in an isolated Chromium renderer; no user account or live API.
// node scripts/test-flowdoc-tree.cjs [--web]
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const webpack = require('webpack');
const desktop = path.resolve(__dirname, '..');
const web = process.argv.includes('--web');
const host = web ? path.resolve(desktop, '../FlopsWeb') : desktop;
const output = fs.mkdtempSync(path.join('/tmp', `flops-tree-${web ? 'web' : 'desktop'}-`));
const config = require('../config/webpack.config.js');
webpack({
  mode: 'development', devtool: false,
  entry: path.join(__dirname, 'fixtures/flowdoc-tree-probe.jsx'),
  output: { path: output, filename: 'probe.js' },
  resolve: { ...config.resolve, alias: { ...config.resolve.alias,
    react: path.join(desktop, 'node_modules/react'), 'react-dom': path.join(desktop, 'node_modules/react-dom'),
    'tree-under-test': path.join(host, 'src/components/CowriterFlowDocTreeSidebar.jsx'),
    'tree-delete-tabs': path.join(host, 'src/components/useDeletedTreeTabs.js'),
    'tree-client': path.join(host, 'src/flowdoc/docTreeClient.js'),
    'host-base': path.join(host, web ? 'src/index.css' : 'src/app.css'),
    'host-theme': path.join(host, web ? 'src/index.css' : 'src/theme-desktop.css'),
    'tree-style': path.join(host, web ? 'src/pages/Chat.css' : 'src/cowriter-desktop.css'),
  } },
  resolveLoader: { modules: [path.join(desktop, 'node_modules')] },
  module: { rules: config.module.rules.map(rule => rule.use?.loader === 'babel-loader'
    ? { ...rule, use: { loader: 'babel-loader', options: { babelrc: false, configFile: false,
      presets: [require.resolve('@babel/preset-env'), [require.resolve('@babel/preset-react'), { runtime: 'automatic' }]] } } } : rule) },
  plugins: [new webpack.DefinePlugin({ TREE_WEB: JSON.stringify(web) })],
}, (error, stats) => {
  if (error || stats.hasErrors()) { console.error(error || stats.toString({ all: false, errors: true })); process.exitCode = 1; return; }
  fs.writeFileSync(path.join(output, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="probe.js"></script>');
  fs.writeFileSync(path.join(output, 'main.cjs'), `
    const {app,BrowserWindow}=require('electron');
    const fs=require('node:fs');
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({width:900,height:700,show:false,webPreferences:{backgroundThrottling:false}});
      win.webContents.on('console-message',(_e,...args)=>console.log(...args));
      await win.loadFile(${JSON.stringify(path.join(output, 'index.html'))});
      try {
        const result=await win.webContents.executeJavaScript('window.treeProbe');
        fs.writeFileSync(${JSON.stringify(path.join(output, 'result.json'))},JSON.stringify(result,null,2));
        if(result.ok && !${JSON.stringify(web)}) {
          await win.webContents.executeJavaScript('window.prepareHoverVisual()');
          fs.writeFileSync(${JSON.stringify(output)}+'/hover-before.png',(await win.webContents.capturePage()).toPNG());
          await new Promise(resolve=>setTimeout(resolve,750));
          fs.writeFileSync(${JSON.stringify(output)}+'/hover-expanded.png',(await win.webContents.capturePage()).toPNG());
          await win.webContents.executeJavaScript("document.dispatchEvent(new Event('dragend',{bubbles:true}))");
        }
        if(result.ok) await win.webContents.executeJavaScript('window.prepareBatchScreenshot()');
        fs.writeFileSync(${JSON.stringify(path.join(output, 'tree.png'))},(await win.webContents.capturePage()).toPNG());
        if(result.ok)for(const theme of ['light','dark'])for(const state of ['confirm','busy','error','cancel','subtree']) {
          await win.webContents.executeJavaScript('window.prepareDeletionVisual('+JSON.stringify(theme)+','+JSON.stringify(state)+')');
          fs.writeFileSync(${JSON.stringify(output)}+'/'+theme+'-'+state+'.png',(await win.webContents.capturePage()).toPNG());
          if(state==='confirm') {
            const point=await win.webContents.executeJavaScript('window.listViewport()');
            win.webContents.sendInputEvent({type:'mouseMove',...point});
            win.webContents.sendInputEvent({type:'mouseWheel',...point,deltaY:-160,deltaX:0});
            await new Promise(r=>setTimeout(r,250));
            const wheel=await win.webContents.executeJavaScript('window.checkListScroll()');
            fs.writeFileSync(${JSON.stringify(output)}+'/'+theme+'-scrolled.png',(await win.webContents.capturePage()).toPNG());
            await win.webContents.executeJavaScript('window.focusDeleteCancel()');
            win.webContents.focus();
            win.webContents.sendInputEvent({type:'keyDown',keyCode:'Tab',modifiers:['shift']});
            win.webContents.sendInputEvent({type:'keyUp',keyCode:'Tab',modifiers:['shift']});
            await new Promise(r=>setTimeout(r,100));
            await win.webContents.executeJavaScript('window.checkListFocus()');
            await win.webContents.executeJavaScript('window.focusList()');
            win.webContents.focus();
            win.webContents.sendInputEvent({type:'keyDown',keyCode:'End'});
            win.webContents.sendInputEvent({type:'keyUp',keyCode:'End'});
            await new Promise(r=>setTimeout(r,250));
            const keyboard=await win.webContents.executeJavaScript('window.checkListScroll()');
            console.log('Scroll verification',theme,{wheel,keyboard});
            fs.writeFileSync(${JSON.stringify(output)}+'/'+theme+'-keyboard.png',(await win.webContents.capturePage()).toPNG());
          }

        }
        if(result.ok)for(const theme of ['light','dark']) {
          await win.webContents.executeJavaScript('window.prepareMixedDeletionVisual('+JSON.stringify(theme)+')');
          fs.writeFileSync(${JSON.stringify(output)}+'/'+theme+'-mixed.png',(await win.webContents.capturePage()).toPNG());
        }
        const finalResult=await win.webContents.executeJavaScript('window.treeProbe');
        fs.writeFileSync(${JSON.stringify(path.join(output, 'result.json'))},JSON.stringify(finalResult,null,2));
        console.log(JSON.stringify(finalResult)); app.exit(finalResult.ok?0:1);
      } catch(e) {console.error(e);app.exit(1);}
    });
    setTimeout(()=>{console.error('Probe timeout');app.exit(1)},90000);
  `);
  console.log('Artifacts:', output);
  // This child owns its isolated user data and exits itself; never touches other processes.
  const child = spawn(path.join(desktop, 'node_modules/.bin/electron'),
    [path.join(output, 'main.cjs'), `--user-data-dir=${path.join(output, 'profile')}`], { stdio: 'inherit' });
  console.log('Probe PID:', child.pid);
  child.on('exit', code => { process.exitCode = code ?? 1; });
});
