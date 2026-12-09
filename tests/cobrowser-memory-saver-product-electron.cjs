'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, webContents } = require('electron');

const profile = path.join(os.tmpdir(), `flops-memory-fix-probe-${crypto.randomUUID()}`);
fs.mkdirSync(profile, { recursive: false });
app.setPath('userData', profile);
process.env.FLOPS_MEMORY_SAVER_E2E = '1';

const waitFor = async (predicate, label, ms = 12000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};
const withTimeout = (promise, label, ms = 12000) => Promise.race([
  promise,
  new Promise((_resolve, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
]);
const listen = handler => new Promise((resolve, reject) => {
  const server = http.createServer(handler);
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server));
});
const closeServer = server => new Promise(resolve => {
  server.closeAllConnections?.();
  server.close(resolve);
});

async function main() {
  await app.whenReady();
  assert.equal(process.versions.electron, '45.0.0');
  assert.equal(process.versions.chrome, '156.0.8078.48');

  const settings = require('../main/settings');
  settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: 'medium', cobrowserMemorySaverExplicit: true });
  const browserView = require('../main/browserView');
  const api = browserView.__memorySaverTest;
  assert.ok(api, 'product test API must require explicit opt-in');

  const server = await listen((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/static') {
      response.end('<!doctype html><p id="static">restorable static document</p>');
      return;
    }
    response.end(`<!doctype html><button>change</button><script>
      window.unsaved = 0;
      document.querySelector('button').addEventListener('click', () => { window.unsaved += 1; });
    </script>`);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const host = new BrowserWindow({ show: false, width: 800, height: 600 });
  await host.loadURL('data:text/html,<main>isolated product host</main>');
  browserView.configure({ getMainWindow: () => host });

  const conversationId = 'memory-product-e2e';
  const sharedInfo = {
    ownerConvId: conversationId,
    url: `${base}/static`,
    attach: false,
    sharedTabId: 'shared-static',
    sharedGeneration: 1,
    sharedCanonicalRevision: 1,
    sharedCanonicalUrl: `${base}/static`,
    instanceId: 'local-static',
  };
  const mountHidden = win => {
    host.contentView.addChildView(win.view);
    win.view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
    win.view.setVisible(true);
  };
  const ready = async (win, label) => {
    mountHidden(win);
    await withTimeout(win._bootstrap, `${label} bootstrap`);
    await waitFor(() => win._memoryDocumentSignalsReady && !win.documentLoading, `${label} signals`);
    win.view.setVisible(false);
    win._memoryBackgroundSince = -8 * 60 * 60 * 1000;
    win._memoryLastUsedAt = -8 * 60 * 60 * 1000;
    win._memoryBackgroundActivityAt = -8 * 60 * 60 * 1000;
  };

  try {
    const target = api.createSession('memory-static', sharedInfo);
    await ready(target, 'static page');
    assert.deepEqual(await api.protectionReasons(target.id), [], 'static product candidate must be eligible before release');
    const releasedContentsId = target.view.webContents.id;
    const releasing = api.release(target.id);
    assert.equal(await api.release(target.id), false, 'concurrent product release must be rejected');
    assert.equal(await releasing, true, 'real releaseMemoryCandidate must release a proven-static page');
    assert.equal(api.getSession(target.id), null);
    assert.equal(webContents.fromId(releasedContentsId), undefined, 'released renderer must no longer exist');

    const restored = await api.restore('memory-static', sharedInfo, conversationId);
    mountHidden(restored);
    await withTimeout(restored._bootstrap, 'restored page bootstrap');
    await waitFor(() => restored.view.webContents.getURL() === `${base}/static`, 'restored page URL');
    assert.equal(restored.id, 'memory-static');
    assert.notEqual(restored.view.webContents.id, releasedContentsId);
    assert.equal(api.getSession(restored.id), restored);
    assert.equal(await api.restore('memory-static', sharedInfo, conversationId), restored, 'repeat restore must reuse one entity');

    const race = async (id, arm, label) => {
      const win = api.createSession(id, {
        ...sharedInfo,
        sharedTabId: `shared-${id}`,
        instanceId: `local-${id}`,
      });
      await ready(win, label);
      const releasing = api.release(id);
      arm(win);
      assert.equal(await releasing, false, `${label} appearing during final inspection must abort release`);
      assert.equal(api.getSession(id), win);
      assert.equal(win.view.webContents.isDestroyed(), false);
    };
    await race('memory-agent-race', win => { win._memoryAgentOperations += 1; }, 'Agent');
    await race('memory-download-race', win => { win._memoryActiveDownloads += 1; }, 'download');
    await race('memory-active-race', win => { api.setActive(conversationId, win.id); }, 'activation');
    api.setActive(conversationId, null);

    const unsafe = api.createSession('memory-unsaved', {
      ...sharedInfo,
      url: `${base}/spa`,
      sharedCanonicalUrl: `${base}/spa`,
      sharedTabId: 'shared-unsaved',
      instanceId: 'local-unsaved',
    });
    await ready(unsafe, 'unsafe scripted page');
    await unsafe.view.webContents.executeJavaScript('window.unsaved = 7');
    assert.equal(await api.release(unsafe.id), false, 'unprovable scripted state must remain protected');
    assert.equal(await unsafe.view.webContents.executeJavaScript('window.unsaved'), 7);

    assert.equal(host.isVisible(), false, 'product host must remain invisible');
    assert.ok(BrowserWindow.getAllWindows().every(win => !win.isVisible()), 'probe must never show a native window');
  } finally {
    browserView.destroyAll();
    if (!host.isDestroyed()) host.destroy();
    await closeServer(server);
  }
}

main()
  .then(() => { console.log('hidden Electron product release/restore probe passed'); app.quit(); })
  .catch(error => { console.error(error); app.exit(1); });

app.once('quit', () => {
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_error) {}
});
