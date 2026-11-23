// Real settings component, production CSS and settings IPC in an isolated Electron profile.
const fs = require("fs"),
  os = require("os"),
  path = require("path"),
  assert = require("assert/strict");
const { spawnSync } = require("child_process");
const root = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-shortcuts-"));
const screenshots = path.join(root, "artifacts", "shortcuts");
fs.mkdirSync(screenshots, { recursive: true });
fs.writeFileSync(
  path.join(out, "entry.jsx"),
  `
import React from 'react';
import {createRoot} from 'react-dom/client';
import Panel from ${JSON.stringify(path.join(root, "src/components/SettingsTab.jsx"))};
import {useShortcutHost,saveKeymap,getBinding,dispatcher} from ${JSON.stringify(path.join(root, "src/shortcuts/store.js"))};
import {eventBinding,canonical,conversationCollapseMutation} from ${JSON.stringify(path.join(root, "main/shortcuts.mjs"))};
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/flops-chat-ui/chat-ui.css"))};
import ${JSON.stringify(path.join(root, "src/cowriter-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
window.testKeymap={saveKeymap,getBinding};
window.startShortcutInputTest=()=>{
  window.shortcutInput={rows:[{id:'active',collapsed:false}],events:[]};
  dispatcher.pushScope('chat');
  for(const [id,collapsed] of [['chat.tab.collapse',true],['chat.tab.expand',false]])
    dispatcher.register(id,()=>{
      const mutation=conversationCollapseMutation(window.shortcutInput.rows,'active',collapsed);
      if(mutation)window.shortcutInput.rows[0].collapsed=mutation.collapsed;
    });
  window.addEventListener('keydown',e=>eventBinding(e)&&window.shortcutInput.events.push({key:e.key,code:e.code,shiftKey:e.shiftKey,ctrlKey:e.ctrlKey,metaKey:e.metaKey,handled:e.defaultPrevented,binding:eventBinding(e),canonical:canonical(eventBinding(e)||e.key),registered:getBinding("chat.tab.expand")}),true);
  document.activeElement?.blur();
};
const runtimeInfoStore={subscribe:()=>()=>{},getSnapshot:()=>null};
function App(){const [section,setSection]=React.useState('shortcuts');useShortcutHost(window.flopsCore);return <Panel coreApi={window.flopsCore} activeSection={section} onSectionChange={setSection} runtimeInfoStore={runtimeInfoStore} startupSetting={{enabled:false,supported:false}} windowCloseBehavior={{destroyWindowOnClose:false}} appIcon={{appIcon:'default'}} appIconOptions={[]} allowlistSelectedIds={[]} allowlistProviderKeys={[]} allowlistProvidersExpanded={{}} versionHistory={[]}/>;}
document.getElementById('root').style.cssText='display:flex;padding-top:14px';
createRoot(document.getElementById('root')).render(<App/>);
`,
);
fs.writeFileSync(
  path.join(out, "preload.cjs"),
  `
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('flopsCore',{platform:process.platform,getKeymap:()=>ipcRenderer.invoke('core:settings:getKeymap'),setKeymap:payload=>ipcRenderer.invoke('core:settings:setKeymap',payload)});
`,
);
fs.writeFileSync(
  path.join(out, "index.html"),
  '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>',
);
fs.writeFileSync(
  path.join(out, "electron.cjs"),
  `
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('fs'),path=require('path'),assert=require('assert/strict');
app.disableHardwareAcceleration();app.setPath('userData',${JSON.stringify(out)});
app.whenReady().then(async()=>{
  const settings=require(${JSON.stringify(path.join(root, "main/settings.js"))});
  const {registerIpcHandlers}=require(${JSON.stringify(path.join(root, "main/ipcHandlers.js"))});
  const noop=()=>{};
  registerIpcHandlers({app,ipcMain,settings,getMainWindow:()=>null,runtime:{requestRuntimeWithAutoStart:noop,requestRuntimeStatusOnly:noop,startCoreServiceFromUi:noop,restartCoreServiceFromUi:noop,stopCoreServiceFromUi:noop}});
  const win=new BrowserWindow({show:false,width:1200,height:950,webPreferences:{preload:${JSON.stringify(path.join(out, "preload.cjs"))},backgroundThrottling:false}});
  win.webContents.on('console-message',(_e,...args)=>console.log(...args));
  await win.loadFile(${JSON.stringify(path.join(out, "index.html"))});
  await win.webContents.insertCSS('*,*::before,*::after{transition:none!important;animation:none!important}');
  win.showInactive();
  const js=code=>win.webContents.executeJavaScript(code);
  const wait=()=>new Promise(r=>setTimeout(r,250));await wait();
  assert.ok(await js('document.body.innerText.includes("折叠当前对话")'));
  assert.equal(await js('document.querySelector("button").disabled'),false);
  const click=text=>js('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==='+JSON.stringify(text)+').click()');
  const navigation=await js('Array.from(document.querySelectorAll(".settings-sidebar-item")).map(b=>({label:b.textContent,icon:b.querySelector("svg").getAttribute("class"),inMain:Boolean(b.closest(".settings-sidebar-main"))}))');
  assert.deepEqual(navigation.map(item=>item.label),['偏好设置','模型','用量统计','身份与记忆','桌宠','设备管理','技能','快捷键','账号','应用更新','Executor']);
  const mainNavigation=navigation.filter(item=>item.inMain);
  assert.equal(mainNavigation.length,navigation.length-1,'sidebar footer should hold Executor separately');
  assert.equal(new Set(mainNavigation.map(item=>item.icon)).size,mainNavigation.length,'main settings sections must have distinct icons');
  assert.ok(navigation.find(item=>item.label==='设备管理').icon.includes('lucide-monitor'));
  assert.ok(navigation.find(item=>item.label==='Executor').icon.includes('lucide-monitor'));
  assert.ok(navigation.find(item=>item.label==='快捷键').icon.includes('lucide-keyboard'));
  for(const theme of ['light','dark']){
    await js('document.documentElement.dataset.theme='+JSON.stringify(theme));await wait();
    for(const item of navigation){
      await js('Array.from(document.querySelectorAll(".settings-sidebar-item")).find(b=>b.textContent==='+JSON.stringify(item.label)+').click()');await wait();
      assert.equal(await js('document.querySelector(".settings-main-section-heading").textContent'),item.label);
      assert.equal(await js('document.querySelector(".settings-sidebar-item.is-active").textContent'),item.label);
      assert.ok(await js('document.querySelector(".settings-sections").textContent.trim().length>0'),'section must render: '+item.label);
    }
  }
  const mac=process.platform==='darwin';
  const modEvent=mac?{metaKey:true}:{ctrlKey:true};
  await js('Array.from(document.querySelectorAll(".settings-sidebar-item")).find(b=>b.textContent==="快捷键").click()');await wait();
  await click('修改');await wait();
  await js('window.dispatchEvent(new KeyboardEvent("keydown",'+JSON.stringify({key:'c',...modEvent,bubbles:true})+'))');await wait();
  assert.ok(await js('document.body.innerText.includes("系统保留键不可使用")'));
  assert.equal(await js('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="保存").disabled'),true);
  await click('重新录制');await wait();
  await js('window.dispatchEvent(new KeyboardEvent("keydown",'+JSON.stringify({key:'r',...modEvent,bubbles:true})+'))');await wait();
  assert.ok(await js('document.body.innerText.includes("已被「刷新当前对话」占用")'));
  for(const theme of ['light','dark']){
    await js('document.documentElement.dataset.theme='+JSON.stringify(theme));await wait();
    const iconColor=await js('getComputedStyle(document.querySelector(".settings-sidebar-item.is-active svg")).color');
    assert.equal(iconColor,theme==='dark'?'rgb(237, 237, 237)':'rgb(17, 17, 17)');
    const overflow=await js('document.documentElement.scrollWidth>innerWidth');assert.equal(overflow,false);
    fs.writeFileSync(path.join(${JSON.stringify(screenshots)},theme+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await click('保存');await wait();
  assert.equal(settings.readWindowCloseSetting().keymap['chat.tab.collapse'],'Mod+r');
  settings.writeWindowCloseSetting({appearance:'dark'});
  assert.equal(settings.readWindowCloseSetting().keymap['chat.tab.collapse'],'Mod+r');
  await win.reload();await new Promise(r=>win.webContents.once('did-finish-load',r));await wait();
  assert.equal(await js('window.testKeymap.getBinding("chat.tab.collapse")'),'Mod+r');
  await click('恢复默认');await wait();
  assert.equal(await js('window.testKeymap.getBinding("chat.tab.collapse")'),'Mod+-');
  await click('修改');await wait();
  await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await wait();
  assert.equal(await js('Array.from(document.querySelectorAll("button")).some(b=>b.textContent==="保存")'),false);
  await js('window.testKeymap.saveKeymap({"chat.tab.expand":"Mod+K Mod+S"})');
  await js('window.exportedKeymap=null;window.originalAnchorClick=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){window.exportedKeymap={url:this.href,name:this.download}};true');
  await click('导出 JSON');
  const exported=await js('fetch(window.exportedKeymap.url).then(r=>r.json())');
  assert.equal(exported.version,1);assert.equal(exported.overrides['chat.tab.expand'],'Mod+K Mod+S');
  await js('HTMLAnchorElement.prototype.click=window.originalAnchorClick;true');
  await js('(()=>{const input=document.querySelector("input[type=file]");const transfer=new DataTransfer();transfer.items.add(new File([JSON.stringify({version:1,overrides:{"chat.tab.collapse":"Mod+J"}})],"keymap.json",{type:"application/json"}));input.files=transfer.files;input.dispatchEvent(new Event("change",{bubbles:true}));})()');await wait();
  assert.equal(settings.readWindowCloseSetting().keymap['chat.tab.collapse'],'Mod+J');
  await click('全部恢复默认');await wait();
  await js('window.testKeymap.saveKeymap({})');await wait();
  assert.equal(settings.readWindowCloseSetting().keymap['chat.tab.collapse'],undefined);
  let rejected=false;try{await js('window.testKeymap.saveKeymap({"chat.tab.collapse":"Mod+C"})');}catch{rejected=true;}assert.ok(rejected);
  let mainRejected=false;
  try{await js('window.flopsCore.setKeymap({overrides:{"chat.tab.collapse":"Mod+C"}})');}catch{mainRejected=true;}
  assert.ok(mainRejected,'main IPC must independently reject reserved keys');
  await js('window.startShortcutInputTest()');
  const nativeInput=${JSON.stringify(process.argv.includes("--native-input"))};
  const press=async(key,shift=false)=>{
    if(nativeInput){
      assert.equal(process.platform,'win32');
      win.show();win.focus();await wait();
      const handle=win.getNativeWindowHandle().readBigUInt64LE().toString();
      const ps=\`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ShortcutKeys { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type); [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); }';
        if(-not [ShortcutKeys]::SetForegroundWindow([IntPtr]::new(\${handle}))){throw "Cannot focus test window"};
        Start-Sleep -Milliseconds 200;
        [ShortcutKeys]::keybd_event(17,0,0,[UIntPtr]::Zero);
        \${shift?'[ShortcutKeys]::keybd_event(16,0,0,[UIntPtr]::Zero);':''}
        [ShortcutKeys]::keybd_event(\${key==='-'?189:187},[byte][ShortcutKeys]::MapVirtualKey(\${key==='-'?189:187},0),0,[UIntPtr]::Zero);
        [ShortcutKeys]::keybd_event(\${key==='-'?189:187},[byte][ShortcutKeys]::MapVirtualKey(\${key==='-'?189:187},0),2,[UIntPtr]::Zero);
        \${shift?'[ShortcutKeys]::keybd_event(16,0,2,[UIntPtr]::Zero);':''}
        [ShortcutKeys]::keybd_event(17,0,2,[UIntPtr]::Zero);\`;
      const {spawn}=require('child_process');
      await new Promise((resolve,reject)=>{
        const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,stdio:'inherit'});
        child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error('Native input failed: '+code)));
      });
    }else{
      const modifiers=[mac?'meta':'control',...(shift?['shift']:[])];
      win.webContents.sendInputEvent({type:'keyDown',keyCode:key,modifiers});
      win.webContents.sendInputEvent({type:'keyUp',keyCode:key,modifiers});
    }
    await wait();
  };
  await press('-');
  assert.equal(await js('window.shortcutInput.rows[0].collapsed'),true);
  await press('=');
  assert.equal(await js('window.shortcutInput.rows[0].collapsed'),false);
  console.log('PROBE plain',JSON.stringify(await js('window.shortcutInput')));
  await press('-');
  assert.equal(await js('window.shortcutInput.rows[0].collapsed'),true);
  await press('=',true);
  console.log('PROBE shifted',JSON.stringify(await js('window.shortcutInput')));
  assert.equal(await js('window.shortcutInput.rows[0].collapsed'),false);
  await press('-');
  assert.equal(await js('window.shortcutInput.rows[0].collapsed'),true);
  const inputEvents=await js('window.shortcutInput.events');
  const hasMod=e=>mac?e.metaKey:e.ctrlKey;
  assert.ok(inputEvents.some(e=>e.key==='='&&!e.shiftKey&&hasMod(e)&&e.handled));
  assert.ok(inputEvents.some(e=>e.key==='+'&&e.shiftKey&&hasMod(e)&&e.handled));
  if(nativeInput)assert.ok(inputEvents.filter(e=>e.key==='='||e.key==='+').every(e=>e.code==='Equal'));
  fs.writeFileSync(path.join(${JSON.stringify(screenshots)},'input-events.json'),JSON.stringify(inputEvents,null,2));
  console.log('PASS: '+(nativeInput?'Windows OS keyboard input':'Chromium input')+' collapse/expand/collapse',JSON.stringify(inputEvents));
  console.log('PASS: recording, Esc cancel, reserved keys, conflicts, save/reload/reset, import/export, settings preservation, light/dark screenshots');app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
`,
);
require("webpack")(
  {
    mode: "development",
    entry: path.join(out, "entry.jsx"),
    output: { path: out, filename: "bundle.js" },
    resolve: { ...require("../config/webpack.config.js").resolve, modules: [path.join(root, "node_modules")] },
    resolveLoader: { modules: [path.join(root, "node_modules")] },
    module: {
      rules: [
        { test: /\.(png|jpe?g|gif|webp|svg|woff2?|ttf)$/i, type: "asset/resource" },
        {
          test: /\.[cm]?jsx?$/,
          exclude: /node_modules/,
          use: {
            loader: "babel-loader",
            options: { presets: [require.resolve("@babel/preset-react")] },
          },
        },
        { test: /\.css$/, use: ["style-loader", "css-loader"] },
      ],
    },
    devtool: false,
  },
  (error, stats) => {
    if (error || stats.hasErrors()) {
      console.error(error || stats.toString());
      process.exitCode = 1;
      return;
    }
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = spawnSync(
      require("electron"),
      [path.join(out, "electron.cjs"), `--user-data-dir=${out}`],
      { env, stdio: "inherit" },
    );
    process.exitCode = run.status ?? 1;
  },
);
