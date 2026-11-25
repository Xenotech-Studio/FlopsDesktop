const { app, BrowserWindow } = require('electron');

app.whenReady().then(async () => {
  const first = new BrowserWindow({ width: 420, height: 260, show: true });
  const second = new BrowserWindow({ width: 420, height: 260, show: true });
  await Promise.all([first.loadURL('data:text/html,<input id="field">'), second.loadURL('data:text/html,second')]);
  await first.webContents.executeJavaScript(`
    window.seen = [];
    for (const type of ['keydown', 'keyup']) addEventListener(type, event => {
      if (event.metaKey && (event.code === 'Backquote' || event.code === 'KeyD')) {
        event.preventDefault();
        window.seen.push({ type, code: event.code, target: event.target.id || event.target.tagName });
      }
    }, true);
    document.querySelector('#field').focus();
  `);
  first.show();
  first.focus();
  first.webContents.focus();
  const send = (type, keyCode) => first.webContents.sendInputEvent({ type, keyCode, modifiers: ['meta'] });
  send('keyDown', '`'); send('keyUp', '`');
  send('keyDown', 'D'); send('keyUp', 'D');
  await new Promise(resolve => setTimeout(resolve, 150));
  const seen = await first.webContents.executeJavaScript('window.seen');
  const focused = BrowserWindow.getFocusedWindow()?.id || 0;
  process.stdout.write(JSON.stringify({ seen, focusedStayed: focused === first.id }) + '\n');
  app.quit();
}).catch(error => {
  process.stderr.write(String(error?.stack || error) + '\n');
  app.exit(1);
});
