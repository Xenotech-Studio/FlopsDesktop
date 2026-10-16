const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_d, cb) => cb({cancel:true}));
  const win = new BrowserWindow({ show:false, width: 1500, height: 900, webPreferences:{backgroundThrottling:false} });
  const out = process.argv[2];
  await win.loadFile(out+'/index.html');
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Profiler.enable');
  await win.webContents.debugger.sendCommand('Profiler.start');
  const result = await win.webContents.executeJavaScript('run()');
  const profile = await win.webContents.debugger.sendCommand('Profiler.stop');
  fs.writeFileSync(out+'/result.json', JSON.stringify(result,null,2));
  fs.writeFileSync(out+'/profile.json', JSON.stringify(profile));
  fs.writeFileSync(out+'/menu.png', (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript('document.querySelector(".ftc-root").dataset.theme = "dark"');
  for (const state of ['todo', 'doing', 'done']) {
    await win.webContents.executeJavaScript(`previewTaskStatus('${state}')`);
    fs.writeFileSync(out+'/menu-dark-'+state+'.png', (await win.capturePage()).toPNG());
  }
  console.log(JSON.stringify(result));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
