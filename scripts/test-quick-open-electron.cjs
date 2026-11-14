// Real Electron/globalShortcut/OS events, production preload + button + stores.
// Isolated profile, fake Chromium microphone, local ASR transport; no user app.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
if (!process.versions.electron) {
  (async () => {
    const out = fs.mkdtempSync('/tmp/flops-quick-open-');
    const keys = spawnSync('swiftc', [path.join(__dirname, 'fixtures/quick-open-keys.swift'), '-o', path.join(out, 'keys')], { encoding: 'utf8' });
    assert.equal(keys.status, 0, keys.stderr);
    const config = require('../config/webpack.config');
    config.mode = 'development'; config.devtool = false;
    config.entry = path.join(__dirname, 'fixtures/quick-open-renderer.jsx');
    config.output = { path: out, filename: 'bundle.js' }; config.plugins = [];
    await new Promise((resolve, reject) => require('webpack')(config, (error, stats) => error || stats.hasErrors() ? reject(error || Error(stats.toString({ all: false, errors: true }))) : resolve()));
    fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
    const child = spawn(path.join(root, 'node_modules/.bin/electron'), [__filename, out, '--user-data-dir=' + path.join(out, 'profile')], { stdio: 'inherit' });
    child.on('exit', code => { console.log('Report:', out); process.exitCode = code ?? 1; });
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const { app, BrowserWindow, WebContentsView, globalShortcut, ipcMain, session } = require('electron');
  const { WebSocketServer } = require('ws');
  const { createQuickOpenDispatch } = require('../main/quickOpenDispatch');
  const out = process.argv[2];
  app.setPath('userData', path.join(out, 'profile'));
  app.on('window-all-closed', () => {}); // Keep the isolated app alive while recreating its only window.
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  const report = { electron: process.versions.electron, binding: 'Alt+Shift+Space', cases: [], notes: ['Alt+Space occupied by live application; substitute preserves Space/Option event semantics.', 'Synthetic OS events, real globalShortcut and renderer; fake audio/local ASR, no production microphone/server.'] };
  let transitionOnPress = null;
  let win, view, callbacks = 0, finishDelay = 30, permission = 'allow', releasePermission;
  let server;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const js = code => win.webContents.executeJavaScript(code);
  async function until(code, label) {
    const end = Date.now() + 10000;
    while (Date.now() < end) { if (await js(code)) return; await wait(30); }
    throw Error('Timeout: ' + label + ' ' + await js('JSON.stringify({phase:window.test?.phase,error:window.test?.error,target:window.test?.target})'));
  }
  async function keys(mode = 'press') {
    // Establish the real OS focus precondition for visible-window cases; another
    // app can become frontmost between assertions. Hidden-window cases stay hidden.
    if (win && !win.isDestroyed() && win.isVisible()) {
      app.focus({ steal: true }); win.focus(); await wait(40);
      assert.equal(win.isFocused(), true, 'visible test window must be foreground');
    }
    await new Promise((resolve, reject) => {
      const child = spawn(path.join(out, 'keys'), [mode, String(win && !win.isDestroyed() && win.isVisible() ? process.pid : 0)]);
      child.on('exit', code => code === 0 ? resolve() : reject(Error('OS key injection failed ' + code)));
    });
    await wait(80);
  }
  const phase = value => until('window.test?.phase === ' + JSON.stringify(value), value);
  function passed(name) { report.cases.push(name); console.log('PASS', name); }
  async function makeWindow() {
    win = new BrowserWindow({ width: 900, height: 600, webPreferences: { preload: path.join(root, 'bridge/preload.js'), backgroundThrottling: false } });
    win.webContents.on('console-message', (_e, ...args) => { if (String(args).includes('Error')) console.log('renderer', ...args); });
    await win.loadFile(path.join(out, 'index.html'), { query: { server: 'http://127.0.0.1:' + server.address().port } });
    await until('Boolean(window.test?.composer?.current)', 'composer ready');
    win.show(); app.focus({ steal: true }); win.focus(); win.webContents.focus(); await wait(150);
  }
  const router = createQuickOpenDispatch({ ipcMain, getMainWindow: () => win, openLegacy: async () => {
    if (!win || win.isDestroyed()) await makeWindow();
    win.show(); app.focus({ steal: true }); win.focus(); win.webContents.focus();
    return router.request(win, 'open');
  } });
  for (const channel of ['native-scroll:available', 'scroll-perf:available']) ipcMain.on(channel, e => { e.returnValue = false; });
  ipcMain.on('localSettings:hydrate', e => { e.returnValue = { 'uiState.dictationDuckingEnabled': false }; });
  ipcMain.handle('system-volume:start', () => ({ ok: true })); ipcMain.handle('system-volume:stop', () => ({ ok: true }));
  app.whenReady().then(async () => {
    server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise(resolve => server.once('listening', resolve));
    server.on('connection', socket => {
      socket.send(JSON.stringify({ type: 'ready' }));
      socket.send(JSON.stringify({ type: 'result', text: '隔离语音', last: false }));
      socket.on('message', (data, binary) => {
        if (!binary && JSON.parse(String(data)).type === 'finish') setTimeout(() => {
          if (socket.readyState === 1) { socket.send(JSON.stringify({ type: 'result', text: '隔离语音完成', last: true })); socket.send(JSON.stringify({ type: 'done' })); }
        }, finishDelay);
      });
    });
    session.defaultSession.setPermissionCheckHandler(() => true);
    session.defaultSession.setPermissionRequestHandler((_wc, _p, callback) => {
      if (permission === 'late') releasePermission = () => callback(true);
      else callback(permission !== 'deny');
    });
    await makeWindow();
    report.layout = await js(`({ formDisplay: getComputedStyle(document.querySelector('form')).display,
      formVisible: document.querySelector('form').checkVisibility(),
      micVisible: document.querySelector('.composer-mic-wrap').checkVisibility() })`);
    assert.deepEqual(report.layout, { formDisplay: 'contents', formVisible: false, micVisible: true });
    passed('production display:contents form retains a visible microphone target');
    assert.equal(globalShortcut.register('Alt+Shift+Space', () => { callbacks++; report.lastTrigger = { callbacks, focused: win?.isFocused(), visible: win?.isVisible() }; void router.trigger(); transitionOnPress?.(); }), true, 'test shortcut must be free');
    await js('document.getElementById("outside").focus()');
    await keys('repeat'); await phase('recording'); assert.equal(callbacks, 1);
    passed('long Space hold: one global callback, starts outside input');
    await keys(); await phase('idle');
    assert.equal(await js('window.test.sent || 0'), 0);
    passed('stop finalizes without send');
    const focusCount = callbacks;
    win.show(); app.focus({ steal: true }); win.focus(); win.webContents.focus(); await wait(150);
    transitionOnPress = () => {
      transitionOnPress = null;
      setTimeout(() => win.hide(), 100);
      setTimeout(() => { win.show(); app.focus({ steal: true }); win.focus(); }, 500);
    };
    await keys('repeat');
    await phase('recording'); assert.equal(callbacks - focusCount, 1);
    await keys(); await phase('idle'); passed('auto-repeat across foreground/background transitions triggers once');
    await js('window.test.composer.current.focus()');
    const heldCount = callbacks; await keys('held'); await phase('idle'); assert.equal(callbacks - heldCount, 2);
    passed('Option stays held: Space release/repress stops, repeats ignored inside input');
    win.hide(); await wait(100); const opens = await js('window.test.opens || 0');
    await keys('repeat'); await until('(window.test.opens || 0) === ' + (opens + 1), 'background open'); await phase('idle');
    await keys(); await phase('recording');
    win.hide(); await keys(); await phase('idle'); assert.equal(await js('window.test.opens'), opens + 1);
    passed('background idle opens; next starts; background recording stops without opening');
    win.show(); win.focus(); await wait(100);
    await js('window.test.setTarget("switched")'); await wait(100); await keys(); await phase('recording');
    await js('window.test.setTarget("follow")'); await wait(100); await keys(); await phase('idle');
    assert.match(await js('document.querySelector("[contenteditable]").textContent'), /隔离语音完成/);
    passed('switch conversation follows active composer');
    finishDelay = 650; await keys(); await phase('recording'); await keys(); await phase('finalizing'); await keys(); await phase('idle'); finishDelay = 30;
    passed('finalizing consumes another press');
    view = new WebContentsView(); win.contentView.addChildView(view); view.setBounds({x:500,y:0,width:300,height:200});
    await view.webContents.loadURL('data:text/html,<input autofocus>'); view.webContents.focus(); await wait(100);
    await keys(); await phase('recording'); await keys(); await phase('idle');
    win.contentView.removeChildView(view); view.webContents.close(); view = null;
    passed('embedded browser focus starts/stops current conversation');
    win.webContents.focus();
    await keys('rapid'); await phase('idle'); passed('rapid separate presses start then stop');
    // Invoke the real protocol twice with the same id: production preload caches it.
    const command = { id: 'duplicate-test', action: 'voice', foreground: true };
    win.webContents.send('app:quick-open-command', command); win.webContents.send('app:quick-open-command', command);
    await phase('recording'); await keys(); await phase('idle'); passed('duplicate IPC consumed once');
    await js('window.test.lock()'); await phase('recording'); await keys(); await phase('idle'); passed('locked mic unlocks and finalizes');
    // Real Electron media permission handler, with fresh documents to avoid grants.
    permission = 'deny'; win.destroy(); await makeWindow(); await keys();
    await until('window.test.phase === "idle" && Boolean(window.test.error)', 'permission denied'); passed('permission denied returns idle');
    permission = 'late'; win.destroy(); await makeWindow(); await keys(); await phase('starting');
    assert.equal(typeof releasePermission, 'function'); await keys(); await phase('idle'); releasePermission(); await wait(350); await phase('idle'); passed('stop during permission request prevents late authorization restarting');
    permission = 'allow'; win.destroy(); win = null;
    await keys(); await until('(window.test?.opens || 0) === 1', 'recreate open'); await keys(); await phase('recording'); await keys(); await phase('idle'); passed('destroyed window recreates and buffers until renderer ready');
    await js('window.test.openDelay=350'); win.hide(); await keys(); await keys(); await phase('recording'); await keys(); await phase('idle'); passed('second press waits for asynchronous new conversation');
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log('ALL PASS', report.cases.length);
  }).catch(error => { report.error = error.stack; fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); console.error(error); process.exitCode = 1; }).finally(() => {
    globalShortcut.unregisterAll(); if (win && !win.isDestroyed()) win.destroy();
    if (view && !view.webContents.isDestroyed()) view.webContents.close();
    server?.clients.forEach(client => client.terminate()); server?.close(); app.exit(process.exitCode || 0);
  });
}
