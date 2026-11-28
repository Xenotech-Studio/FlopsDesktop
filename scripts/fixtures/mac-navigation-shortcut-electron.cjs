const { app, BrowserWindow } = require('electron');
const { installMacWorkspaceKeyRelay } = require('../../main/macWorkspaceKeyRelay');

app.whenReady().then(async () => {
  const visible = process.argv.includes('--visible');
  if (!visible) app.dock?.hide();
  const first = new BrowserWindow({ width: 420, height: 260, show: visible });
  const second = new BrowserWindow({ width: 420, height: 260, show: visible });
  await Promise.all([first.loadURL('data:text/html,<input id="field">'), second.loadURL('data:text/html,second')]);
  await first.webContents.executeJavaScript(`document.querySelector('#field').focus()`);
  const relayed = [];
  const raw = [];
  first.webContents.on('before-input-event', (_event, input) => raw.push({
    type: input.type,
    key: input.key,
    code: input.code,
    meta: input.meta,
    shift: input.shift,
  }));
  installMacWorkspaceKeyRelay(first.webContents, {
    isDestroyed: () => false,
    send: (_channel, data) => relayed.push(data),
  }, { relayCommandD: true, relayCommandEscape: true });
  if (visible) { first.show(); first.focus(); }
  first.webContents.focus();
  const send = (type, keyCode, modifiers = ['meta']) => first.webContents.sendInputEvent({ type, keyCode, modifiers });
  // Hidden, deliberately unfocused BrowserWindows do not deliver sendInputEvent keyUp
  // events on macOS. This fixture therefore verifies the real WebContents interception
  // layer and physical codes on keyDown; release order is covered by the direct relay tests.
  send('keyDown', '`');
  send('keyDown', '`', ['meta', 'shift']);
  send('keyDown', '1');
  send('keyDown', 'D');
  send('keyDown', 'Escape');
  await new Promise(resolve => setTimeout(resolve, 150));
  const focusedStayed = !visible || BrowserWindow.getFocusedWindow()?.id === first.id;
  const codes = relayed.map(event => `${event.type}:${event.code}`);
  const expected = [
    'keydown:Backquote', 'keydown:Backquote', 'keydown:Digit1',
    'keydown:KeyD', 'keydown:Escape',
  ];
  if (!focusedStayed || JSON.stringify(codes) !== JSON.stringify(expected)) throw new Error(JSON.stringify({ raw, relayed, focusedStayed }));
  process.stdout.write(JSON.stringify({ raw, relayed, focusedStayed, visible }) + '\n');
  app.quit();
}).catch(error => {
  process.stderr.write(String(error?.stack || error) + '\n');
  app.exit(1);
});
