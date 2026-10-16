const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_d, cb) => cb({cancel:true}));
  const win = new BrowserWindow({ show:false, webPreferences:{backgroundThrottling:false} });
  const out = process.argv[2];
  await win.loadFile(out+'/index.html');
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Profiler.enable');
  await win.webContents.debugger.sendCommand('Profiler.start');
  const result = await win.webContents.executeJavaScript('run()');
  const profile = await win.webContents.debugger.sendCommand('Profiler.stop');
  fs.writeFileSync(out+'/result.json', JSON.stringify(result,null,2));
  fs.writeFileSync(out+'/profile.json', JSON.stringify(profile));
  console.log(JSON.stringify(result));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
