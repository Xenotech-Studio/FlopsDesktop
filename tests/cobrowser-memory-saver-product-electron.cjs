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
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};
const withTimeout = (promise, label, ms = 30_000) => Promise.race([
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
  settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: 'test', cobrowserMemorySaverExplicit: true });
  const browserView = require('../main/browserView');
  const api = browserView.__memorySaverTest;
  assert.ok(api, 'product test API must require explicit opt-in');

  const server = await listen((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/static') {
      response.end('<!doctype html><p id="static">restorable static document</p>');
      return;
    }
    if (request.url === '/form') {
      response.end('<!doctype html><label>Draft <input id="draft" value=""></label><script>window.formReady = true;</script>');
      return;
    }
    if (request.url === '/frame-static') {
      response.end('<!doctype html><p>embedded application frame</p><script>window.frameReady = true;</script>');
      return;
    }
    if (request.url === '/frame-form') {
      response.end('<!doctype html><label>Frame draft <input id="frame-draft" value=""></label><script>window.frameReady = true;</script>');
      return;
    }
    if (request.url === '/iframe') {
      response.end('<!doctype html><iframe src="/frame-static"></iframe><script>window.appReady = true;</script>');
      return;
    }
    if (request.url === '/iframe-form') {
      response.end('<!doctype html><iframe style="position:absolute;left:0;top:0;width:400px;height:200px" src="/frame-form"></iframe><script>window.appReady = true;</script>');
      return;
    }
    if (request.url === '/popup') {
      response.end('<!doctype html><button id="open-popup">open tab</button><script>document.querySelector("#open-popup").onclick = () => window.open("/static", "_blank")</script>');
      return;
    }
    response.end(`<!doctype html><button>change</button><script>
      window.unsaved = 0;
      document.querySelector('button').addEventListener('click', () => { window.unsaved += 1; });
    </script>`);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  settings.writeWindowCloseSetting({ cobrowserMemorySaverTrustedOrigins: [] });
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
    win._memoryBackgroundSince = -4 * 60 * 1000;
    win._memoryLastUsedAt = -4 * 60 * 1000;
    win._memoryBackgroundActivityAt = -4 * 60 * 1000;
  };
  const ageInBackground = (win, minutes = 4) => {
    win.view.setVisible(false);
    win._memoryBackgroundSince = -minutes * 60 * 1000;
    win._memoryLastUsedAt = -minutes * 60 * 1000;
    win._memoryBackgroundActivityAt = -minutes * 60 * 1000;
  };

  try {
    const target = api.createSession('memory-static', sharedInfo);
    await ready(target, 'static page');
    api.setPresented('memory-hidden-conversation', target.id, false);
    ageInBackground(target);
    assert.equal((await api.diagnostics(target.id)).active, false,
      'a tab selected only inside a hidden conversation must remain a background candidate');
    api.setPresented('memory-visible-conversation', target.id, true);
    assert.equal((await api.diagnostics(target.id)).active, true,
      'the actually presented tab must be protected as active');
    api.setPresented('memory-visible-conversation', null, false);
    ageInBackground(target);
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
    await race('memory-media-race', win => { win.view.webContents.emit('media-started-playing'); }, 'media playback');
    await race('memory-active-race', win => { api.setPresented(conversationId, win.id, true); }, 'activation');
    api.setPresented(conversationId, null, false);

    const missingIdentity = api.createSession('memory-missing-identity', {
      ...sharedInfo,
      sharedTabId: 'shared-missing-identity',
      instanceId: '',
    });
    await ready(missingIdentity, 'missing shared identity');
    assert.equal((await api.diagnostics(missingIdentity.id)).identityFailure, 'shared-instance-missing');
    assert.equal(await api.release(missingIdentity.id), false, 'missing shared instance identity must remain fail-closed');

    const mismatchedIdentity = api.createSession('memory-mismatched-identity', {
      ...sharedInfo,
      url: `${base}/spa`,
      sharedTabId: 'shared-mismatched-identity',
      instanceId: 'local-mismatched-identity',
      sharedCanonicalUrl: `${base}/static`,
    });
    await ready(mismatchedIdentity, 'mismatched shared identity');
    assert.equal((await api.diagnostics(mismatchedIdentity.id)).identityFailure, 'shared-url-not-canonical');
    assert.equal(await api.release(mismatchedIdentity.id), false, 'unpublished local URL must never restore from a different canonical URL');

    const pendingIdentity = api.createSession('memory-pending-identity', {
      ownerConvId: conversationId,
      url: `${base}/static`,
      attach: false,
    });
    await ready(pendingIdentity, 'pending legacy identity');
    assert.equal((await api.diagnostics(pendingIdentity.id)).identityFailure, 'sync-ack-pending');

    const detachedInspection = api.createSession('memory-detached-inspection', {
      ...sharedInfo,
      sharedTabId: 'shared-detached-inspection',
      instanceId: 'local-detached-inspection',
    });
    await ready(detachedInspection, 'detached inspection');
    detachedInspection.view.webContents.debugger.detach();
    await waitFor(() => detachedInspection._memoryInspectionFailed, 'detached inspection failure');
    assert.equal((await api.diagnostics(detachedInspection.id)).inspectionFailure, 'debugger-detached');
    assert.equal(await api.release(detachedInspection.id), false, 'lost inspection channel must remain fail-closed');

    const dynamicSpaInfo = {
      ...sharedInfo,
      url: `${base}/spa`,
      sharedCanonicalUrl: `${base}/spa`,
      sharedTabId: 'shared-dynamic-spa',
      instanceId: 'local-dynamic-spa',
    };
    const dynamicSpa = api.createSession('memory-dynamic-spa', dynamicSpaInfo);
    await ready(dynamicSpa, 'dynamic SPA');
    const spaContentsId = dynamicSpa.view.webContents.id;
    dynamicSpa.view.setVisible(true);
    dynamicSpa.view.webContents.focus();
    await dynamicSpa.view.webContents.debugger.sendCommand('Page.bringToFront');
    const buttonCenter = await dynamicSpa.view.webContents.executeJavaScript(`(() => {
      const rect = document.querySelector('button').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await dynamicSpa.view.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed', ...buttonCenter, button: 'left', clickCount: 1,
    });
    await dynamicSpa.view.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased', ...buttonCenter, button: 'left', clickCount: 1,
    });
    await waitFor(() => dynamicSpa._memoryUserInteraction, 'dynamic SPA interaction');
    if (await dynamicSpa.view.webContents.executeJavaScript('window.unsaved === 0')) {
      await dynamicSpa.view.webContents.executeJavaScript("document.querySelector('button').click()");
    }
    assert.equal(await dynamicSpa.view.webContents.executeJavaScript('window.unsaved'), 1,
      'dynamic page must contain arbitrary in-memory state before product release');
    ageInBackground(dynamicSpa, 10);
    assert.deepEqual(await api.protectionReasons(dynamicSpa.id), [], 'ordinary untrusted SPA must be eligible without a site allowlist');
    assert.equal(await api.sweep(), true, 'real sweep must select and release the eligible dynamic SPA');
    assert.equal(api.status().lastScannedCount >= 2, true);
    assert.equal(api.status().lastEligibleCount >= 1, true);
    assert.equal(webContents.fromId(spaContentsId), undefined);
    const restoredSpa = await api.restore('memory-dynamic-spa', dynamicSpaInfo, conversationId);
    mountHidden(restoredSpa);
    await withTimeout(restoredSpa._bootstrap, 'dynamic SPA restore bootstrap');
    await waitFor(() => restoredSpa.view.webContents.getURL() === `${base}/spa`, 'dynamic SPA restored URL');
    assert.equal(await restoredSpa.view.webContents.executeJavaScript('window.unsaved'), 0,
      'reload cannot restore arbitrary in-memory SPA state');

    const iframeInfo = {
      ...sharedInfo,
      url: `${base}/iframe`,
      sharedCanonicalUrl: `${base}/iframe`,
      sharedTabId: 'shared-iframe-app',
      instanceId: 'local-iframe-app',
    };
    const iframeApp = api.createSession('memory-iframe-app', iframeInfo);
    await ready(iframeApp, 'iframe app');
    await waitFor(() => iframeApp.view.webContents.mainFrame.framesInSubtree.length >= 2, 'iframe tree');
    // The child-frame request can complete after the top-frame ready signal and
    // legitimately refresh background activity. Age only after the full tree is
    // present so this assertion tests steady-state iframe eligibility.
    ageInBackground(iframeApp);
    assert.deepEqual(await api.protectionReasons(iframeApp.id), [], 'an iframe alone must not permanently pin a modern app');
    const iframeContentsId = iframeApp.view.webContents.id;
    assert.equal(await api.release(iframeApp.id), true, 'iframe app must use the real release path');
    assert.equal(webContents.fromId(iframeContentsId), undefined);
    const restoredIframe = await api.restore('memory-iframe-app', iframeInfo, conversationId);
    mountHidden(restoredIframe);
    await withTimeout(restoredIframe._bootstrap, 'iframe restore bootstrap', 30_000);
    await waitFor(() => restoredIframe.view.webContents.mainFrame.framesInSubtree.length >= 2, 'restored iframe tree', 20_000);
    assert.notEqual(restoredIframe.view.webContents.id, iframeContentsId);

    const iframeFormInfo = {
      ...sharedInfo,
      url: `${base}/iframe-form`,
      sharedCanonicalUrl: `${base}/iframe-form`,
      sharedTabId: 'shared-iframe-form',
      instanceId: 'local-iframe-form',
    };
    const iframeForm = api.createSession('memory-iframe-form', iframeFormInfo);
    await ready(iframeForm, 'iframe form');
    iframeForm.view.setVisible(true);
    iframeForm.view.webContents.focus();
    await iframeForm.view.webContents.debugger.sendCommand('Page.bringToFront');
    await iframeForm.view.webContents.executeJavaScript(
      "document.querySelector('iframe').contentDocument.querySelector('#frame-draft').focus()",
    );
    await iframeForm.view.webContents.debugger.sendCommand('Input.insertText', { text: 'unsaved frame draft' });
    await waitFor(() => iframeForm._memoryFormInteraction && iframeForm._memoryUserEdits, 'iframe edit signals');
    ageInBackground(iframeForm);
    const iframeFormReasons = await api.protectionReasons(iframeForm.id);
    assert.ok(iframeFormReasons.includes('form-interaction'));
    assert.ok(iframeFormReasons.includes('user-edits'));
    assert.equal(await api.release(iframeForm.id), false, 'real user input inside an iframe must remain protected');
    assert.equal(await iframeForm.view.webContents.executeJavaScript(
      "document.querySelector('iframe').contentDocument.querySelector('#frame-draft').value",
    ), 'unsaved frame draft');

    const popupOpenerInfo = {
      ...sharedInfo,
      url: `${base}/popup`,
      sharedCanonicalUrl: `${base}/popup`,
      sharedTabId: 'shared-popup-opener',
      instanceId: 'local-popup-opener',
    };
    const popupOpener = api.createSession('memory-popup-opener', popupOpenerInfo);
    await ready(popupOpener, 'popup opener');
    const sessionsBeforePopup = new Set(api.sessionIds());
    await popupOpener.view.webContents.executeJavaScript("void window.open('/static', '_blank')");
    await waitFor(() => api.sessionIds().some(id => !sessionsBeforePopup.has(id)), 'adopted popup session');
    const popupId = api.sessionIds().find(id => !sessionsBeforePopup.has(id));
    const popup = api.getSession(popupId);
    await withTimeout(popup._bootstrap, 'adopted popup signal install', 20_000);
    await waitFor(() => popup._memoryDocumentSignalsReady, 'adopted popup signal readiness', 20_000);
    const popupDiagnostics = await api.diagnostics(popup.id);
    assert.equal(popupDiagnostics.inspectionFailed, false,
      'a runImmediately-confirmed popup document must not remain permanently inspection-failed');

    const formInfo = {
      ...sharedInfo,
      url: `${base}/form`,
      sharedCanonicalUrl: `${base}/form`,
      sharedTabId: 'shared-form',
      instanceId: 'local-form',
    };
    const inspectedForm = api.createSession('memory-inspected-form', {
      ...formInfo,
      sharedTabId: 'shared-inspected-form',
      instanceId: 'local-inspected-form',
    });
    await ready(inspectedForm, 'inspected form');
    await inspectedForm.view.webContents.executeJavaScript("document.querySelector('#draft').value = 'programmatic draft'");
    assert.equal(inspectedForm._memoryUserEdits, false, 'programmatic mutation must exercise final DOM inspection');
    assert.equal(await api.release(inspectedForm.id), false, 'non-default form value must fail closed without an input event');
    assert.equal(await inspectedForm.view.webContents.executeJavaScript("document.querySelector('#draft').value"), 'programmatic draft');

    await api.sweep();
    const diagnosticCounts = api.status().lastProtectionCounts;
    assert.ok(Number(diagnosticCounts['identity-not-persisted:shared-instance-missing'] || 0) >= 1,
      'aggregate status must explain the concrete shared identity failure without exposing a URL');
    assert.ok(Number(diagnosticCounts['inspection-failed:debugger-detached'] || 0) >= 1,
      'aggregate status must preserve the concrete inspection channel failure');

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
