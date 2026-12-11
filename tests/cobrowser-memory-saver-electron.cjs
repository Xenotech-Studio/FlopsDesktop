'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, BaseWindow, BrowserWindow, WebContentsView } = require('electron');
const probeProfile = path.join(os.tmpdir(), `flops-memory-fix-probe-${crypto.randomUUID()}`);
fs.mkdirSync(probeProfile, { recursive: false });
app.setPath('userData', probeProfile);
const { installMemorySaverSignals, MEMORY_SIGNAL_BINDING } = require('../main/cobrowserMemorySignals');
const { MemoryReleaseCoordinator, closeWebContentsSafely } = require('../main/cobrowserMemoryRelease');
const settings = require('../main/settings');

const waitFor = async (predicate, label, ms = 8000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};

const listen = (host, handler) => new Promise((resolve, reject) => {
  const server = http.createServer(handler);
  server.once('error', reject);
  server.listen(0, host, () => resolve(server));
});
const closeServer = server => new Promise(resolve => {
  server.closeAllConnections?.();
  server.close(resolve);
});

async function installSignals(wc, received) {
  const dbg = wc.debugger;
  dbg.attach('1.3');
  dbg.on('message', (_event, method, params) => {
    if (method === 'Runtime.bindingCalled' && params?.name === MEMORY_SIGNAL_BINDING) {
      received.push(JSON.parse(params.payload));
    } else if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe') {
      const send = (name, args) => dbg.sendCommand(name, args, params.sessionId);
      void installMemorySaverSignals(send).catch(error => received.push({ kind: 'install-failed', error: error.message }));
    }
  });
  await dbg.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await dbg.sendCommand('Page.enable');
  await installMemorySaverSignals((method, params) => dbg.sendCommand(method, params));
}

async function main() {
  await app.whenReady();
  assert.equal(process.versions.electron, '45.0.0');
  assert.equal(process.versions.chrome, '156.0.8078.48');
  assert.equal(BrowserWindow.getAllWindows().length, 0, 'probe must not create a BrowserWindow');

  const fresh = settings.readWindowCloseSetting();
  assert.equal(fresh.cobrowserMemorySaverMode, 'medium', 'new installs must default to balanced');
  assert.equal(fresh.cobrowserMemorySaverExplicit, false);
  assert.deepEqual(fresh.cobrowserMemorySaverTrustedOrigins, [], 'default enablement must not trust dynamic origins');
  fs.writeFileSync(settings.getSettingsPath(), JSON.stringify({ cobrowserMemorySaverMode: 'off' }));
  const legacyImplicit = settings.readWindowCloseSetting();
  assert.equal(legacyImplicit.cobrowserMemorySaverMode, 'medium', 'unmarked legacy values must migrate to balanced');
  assert.equal(legacyImplicit.cobrowserMemorySaverExplicit, false);
  settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: 'off', cobrowserMemorySaverExplicit: true });
  assert.equal(settings.readWindowCloseSetting().cobrowserMemorySaverMode, 'off', 'an explicit off choice must survive migration');
  settings.writeWindowCloseSetting({ appearance: 'dark' });
  assert.equal(settings.readWindowCloseSetting().cobrowserMemorySaverMode, 'off', 'unrelated writes must preserve explicit off');
  assert.equal(settings.readWindowCloseSetting().cobrowserMemorySaverExplicit, true);
  settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: 'medium', cobrowserMemorySaverExplicit: true });
  assert.equal(settings.readWindowCloseSetting().cobrowserMemorySaverMode, 'medium', 'post-fix explicit selection may enable a mode');
  settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: 'test', cobrowserMemorySaverExplicit: true });
  assert.equal(settings.readWindowCloseSetting().cobrowserMemorySaverMode, 'test', 'acceptance mode must persist as an explicit choice');
  settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: 'medium', cobrowserMemorySaverExplicit: true });

  const frameServer = await listen('127.0.0.2', (_request, response) => {
    response.end('<!doctype html><p>frame</p>');
  });
  const framePort = frameServer.address().port;
  const pageServer = await listen('127.0.0.1', (request, response) => {
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/static') {
      response.end('<!doctype html><p id="static">restorable static document</p>');
    } else if (request.url === '/form') {
      response.end('<!doctype html><label>Draft <input id="draft" value=""></label><script>window.formReady = true;</script>');
    } else if (request.url === '/guarded') {
      response.end(`<!doctype html><script>
        window.unloadGuard = event => { event.preventDefault(); event.returnValue = ''; };
        window.addEventListener('beforeunload', window.unloadGuard);
      </script>`);
    } else {
      response.end(`<!doctype html>
        <button style="position:absolute;left:10px;top:10px;width:160px;height:60px">change SPA state</button>
        <iframe style="position:absolute;left:10px;top:100px" src="http://127.0.0.2:${framePort}/frame"></iframe>
        <script>
          window.unsaved = 0;
          document.querySelector('button').addEventListener('click', () => { window.unsaved += 1; });
        </script>`);
    }
  });
  const base = `http://127.0.0.1:${pageServer.address().port}`;
  let view;
  let restoredView;
  let hiddenHost;
  try {
    hiddenHost = new BaseWindow({ show: false, width: 800, height: 600 });
    assert.equal(hiddenHost.isVisible(), false, 'isolated host must never be shown');
    view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true } });
    view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
    hiddenHost.contentView.addChildView(view);
    const wc = view.webContents;
    assert.equal(typeof wc.isCurrentlyAudible, 'function');
    assert.equal(typeof wc.isBeingCaptured, 'function');
    await wc.loadURL('about:blank');
    const signals = [];
    await installSignals(wc, signals);

    const spaTopReadyBefore = signals.filter(x => x.kind === 'ready' && x.top === true).length;
    await wc.loadURL(`${base}/spa`);
    await waitFor(() => signals.filter(x => x.kind === 'ready' && x.top === true).length > spaTopReadyBefore, 'top-frame ready signal');
    await waitFor(() => signals.some(x => x.kind === 'ready' && x.top === false), 'child-frame ready signal');
    await waitFor(() => signals.some(x => x.kind === 'dynamic-content'), 'script insertion signal');
    assert.ok(wc.mainFrame.framesInSubtree.length >= 2, 'subframe must be visible to product eligibility checks');

    wc.focus();
    await wc.debugger.sendCommand('Page.bringToFront');
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 40, button: 'left', clickCount: 1 });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 40, y: 40, button: 'left', clickCount: 1 });
    await waitFor(() => signals.some(x => x.kind === 'user-interaction' && x.top === true), 'SPA interaction signal');
    assert.equal(await wc.executeJavaScript('window.unsaved'), 1, 'click must mutate unsaved SPA memory');

    const readyBeforeNavigation = signals.filter(x => x.kind === 'ready' && x.top === true).length;
    await wc.loadURL(`${base}/static`);
    await waitFor(() => signals.filter(x => x.kind === 'ready' && x.top === true).length > readyBeforeNavigation, 'new-document ready signal');
    assert.equal(await wc.executeJavaScript('typeof window.unsaved'), 'undefined', 'reload cannot restore SPA memory');
    assert.equal(wc.mainFrame.framesInSubtree.length, 1, 'static document must have only its main frame');

    const editsBeforeForm = signals.filter(x => x.kind === 'user-edit' && x.top === true).length;
    const readyBeforeForm = signals.filter(x => x.kind === 'ready' && x.top === true).length;
    await wc.loadURL(`${base}/form`);
    await waitFor(() => signals.filter(x => x.kind === 'ready' && x.top === true).length > readyBeforeForm, 'form ready signal');
    wc.focus();
    await wc.debugger.sendCommand('Page.bringToFront');
    await wc.executeJavaScript("document.querySelector('#draft').focus()");
    await wc.debugger.sendCommand('Input.insertText', { text: 'unsaved draft' });
    await waitFor(() => signals.filter(x => x.kind === 'user-edit' && x.top === true).length > editsBeforeForm,
      'form edit signal');
    assert.ok(signals.some(x => x.kind === 'form-interaction' && x.top === true),
      'form interaction must be observable independently of arbitrary page gestures');
    assert.equal(await wc.executeJavaScript("document.querySelector('#draft').value"), 'unsaved draft',
      'real input must remain available to the protection layer');

    await assert.rejects(
      installMemorySaverSignals(async () => ({ __error: 'injected failure' })),
      /memory signal Runtime\.enable unavailable/,
      'binding failure must be observable to the fail-closed caller',
    );

    await wc.loadURL(`${base}/guarded`);
    assert.equal(await closeWebContentsSafely(wc), false, 'beforeunload must retain the page');
    assert.equal(wc.isDestroyed(), false);
    await wc.executeJavaScript("window.removeEventListener('beforeunload', window.unloadGuard)");

    const coordinator = new MemoryReleaseCoordinator();
    let continueRelease;
    const state = { agentOperating: false, downloads: 0, media: false };
    const first = coordinator.run('stable-tab-id', async () => {
      await new Promise(resolve => { continueRelease = resolve; });
      if (state.agentOperating || state.downloads || state.media) return false;
      return closeWebContentsSafely(wc);
    });
    await Promise.resolve();
    assert.equal(await coordinator.run('stable-tab-id', () => closeWebContentsSafely(wc)), false, 'release must be single-flight');
    state.agentOperating = true;
    continueRelease();
    assert.equal(await first, false, 'Agent activity appearing during release must win revalidation');
    assert.equal(wc.isDestroyed(), false);
    state.agentOperating = false;
    assert.equal(await coordinator.run('stable-tab-id', () => closeWebContentsSafely(wc)), true);

    const sessions = new Map();
    let loads = 0;
    const ensure = id => {
      if (!sessions.has(id)) {
        sessions.set(id, (async () => {
          loads += 1;
          const next = new WebContentsView({ webPreferences: { sandbox: true } });
          await next.webContents.loadURL(`${base}/static`);
          return next;
        })());
      }
      return sessions.get(id);
    };
    const [restoredA, restoredB] = await Promise.all([ensure('stable-tab-id'), ensure('stable-tab-id')]);
    restoredView = restoredA;
    assert.equal(restoredA, restoredB, 'concurrent restore must reuse one local entity');
    assert.equal(loads, 1, 'concurrent restore must load once');
    assert.equal(restoredA.webContents.getURL(), `${base}/static`);
    await closeWebContentsSafely(restoredA.webContents);
    restoredView = null;

    assert.equal(hiddenHost.isVisible(), false, 'isolated host must remain hidden');
    assert.equal(BrowserWindow.getAllWindows().length, 0, 'probe must not create a BrowserWindow');
  } finally {
    if (view?.webContents && !view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    if (restoredView?.webContents && !restoredView.webContents.isDestroyed()) restoredView.webContents.close({ waitForBeforeUnload: false });
    if (hiddenHost && !hiddenHost.isDestroyed()) hiddenHost.destroy();
    await closeServer(pageServer);
    await closeServer(frameServer);
  }
}

main()
  .then(() => { console.log('windowless Electron memory-saver interaction/race probe passed'); app.quit(); })
  .catch(error => { console.error(error); app.exit(1); });

app.once('quit', () => {
  try { fs.rmSync(probeProfile, { recursive: true, force: true }); } catch (_error) {}
});
