const { app, BrowserWindow } = require('electron');

app.whenReady().then(async () => {
  const visible = process.argv.includes('--visible');
  if (!visible) app.dock?.hide();
  const first = new BrowserWindow({ width: 420, height: 260, show: visible });
  const second = new BrowserWindow({ width: 420, height: 260, show: visible });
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
  if (visible) { first.show(); first.focus(); }
  first.webContents.focus();
  const send = (type, keyCode, modifiers = ['meta']) => first.webContents.sendInputEvent({ type, keyCode, modifiers });
  send('keyDown', '`'); send('keyUp', '`');
  send('keyDown', '`', ['meta', 'shift']); send('keyUp', '`', ['meta', 'shift']);
  send('keyDown', 'D'); send('keyUp', 'D');
  await new Promise(resolve => setTimeout(resolve, 150));
  const seen = await first.webContents.executeJavaScript('window.seen');
  const focusedStayed = !visible || BrowserWindow.getFocusedWindow()?.id === first.id;
  const codes = seen.map(event => `${event.type}:${event.code}`);
  const expected = ['keydown:Backquote', 'keyup:Backquote', 'keydown:Backquote', 'keyup:Backquote', 'keydown:KeyD', 'keyup:KeyD'];
  if (!focusedStayed || JSON.stringify(codes) !== JSON.stringify(expected)) throw new Error(JSON.stringify({ seen, focusedStayed }));
  process.stdout.write(JSON.stringify({ seen, focusedStayed, visible }) + '\n');
  app.quit();
}).catch(error => {
  process.stderr.write(String(error?.stack || error) + '\n');
  app.exit(1);
});
