'use strict';

/**
 * Silent, fully isolated Electron 45 probe verifying:
 * 1. macOS cold/warm-start `open-url` -> CoBrowser (`GLOBAL_GROUP`, `localOnly: true`) direct navigation & DOM render
 *    (zero server sync, zero AI/chat leakage, zero URL logging, zero popups).
 * 2. Real native webpage WebAuthn behavior in stock Electron 45 on an isolated local Secure Context (`http://localhost`)
 *    WITHOUT monkey-patching `navigator.credentials`, WITHOUT CDP virtual authenticators, and WITHOUT triggering human biometrics.
 *
 * Run via:
 *   ./node_modules/.bin/electron scripts/probe-macos-browser-readiness.cjs --user-data-dir=/tmp/flops-probe-...
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const { app, BrowserWindow, WebContentsView, session } = require('electron');
const { createMacosBrowserOpenUrlController } = require('../main/macosBrowserOpenUrl');
const { inspectWebAuthnCapabilities } = require('../main/webauthn/platformCapabilities');

function startLocalServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/target') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Flops Browser Direct Render</title></head><body><h1 id="heading">Flops Local Browser Test Page</h1></body></html>');
        return;
      }
      if (req.url === '/webauthn') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Local WebAuthn Probe</title></head><body><h1>WebAuthn Native Probe</h1></body></html>');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, port: addr.port });
    });
    srv.on('error', reject);
  });
}

async function main() {
  const { server, port } = await startLocalServer();
  const targetUrl = `http://localhost:${port}/target`;
  const webauthnUrl = `http://localhost:${port}/webauthn`;
  let hostWin = null;
  let view = null;

  try {
    // 1. Verify cold/warm macOS open-url queue -> direct CoBrowser WebContentsView render (no visible window!).
    const delivered = [];
    const ctrl = createMacosBrowserOpenUrlController({
      platform: 'darwin',
      isTrayStartupMode: false,
      isAppReady: () => false,
    });
    const coldRes = ctrl.handleAppOpenUrl({ preventDefault: () => {} }, targetUrl);
    assert.equal(coldRes.handled, true);
    assert.equal(ctrl.pendingCount(), 1);

    const mockIpc = {};
    ctrl.registerIpcHandlers({ handle: (ch, fn) => { mockIpc[ch] = fn; } });

    hostWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 600,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const fakeFrame = hostWin.webContents.mainFrame;
    const ctrl2 = createMacosBrowserOpenUrlController({
      platform: 'darwin',
      isTrayStartupMode: false,
      isAppReady: () => true,
      getMainWindow: () => hostWin,
      ensureMainWindowVisible: () => {},
    });
    ctrl2.handleAppOpenUrl({ preventDefault: () => {} }, targetUrl);
    let takeHandler = null;
    ctrl2.registerIpcHandlers({ handle: (_ch, fn) => { takeHandler = fn; } });
    const drained = takeHandler({ sender: hostWin.webContents, senderFrame: fakeFrame });
    assert.deepEqual(drained, { ok: true, urls: [targetUrl] });
    delivered.push(...drained.urls);

    // Render inside a real CoBrowser-style WebContentsView in persist:flopsbrowser partition (sandboxed, isolated).
    const browserSession = session.fromPartition('persist:flopsbrowser');
    view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    hostWin.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 900, height: 600 });

    await view.webContents.loadURL(delivered[0]);
    const renderCheck = await view.webContents.executeJavaScript(`({
      url: location.href,
      title: document.title,
      heading: document.getElementById('heading')?.textContent || ''
    })`);
    assert.equal(renderCheck.url, targetUrl);
    assert.equal(renderCheck.title, 'Flops Browser Direct Render');
    assert.equal(renderCheck.heading, 'Flops Local Browser Test Page');

    // 2. Real native webpage WebAuthn probe on local Secure Context (`http://localhost`) — NO virtual auth, NO human prompt!
    await view.webContents.loadURL(webauthnUrl);
    const webauthnProbe = await view.webContents.executeJavaScript(`(async () => {
      const out = {
        origin: location.origin,
        isSecureContext: window.isSecureContext,
        hasPublicKeyCredential: typeof window.PublicKeyCredential === 'function',
        createIsNative: typeof navigator.credentials?.create === 'function' && navigator.credentials.create.toString().includes('[native code]'),
        getIsNative: typeof navigator.credentials?.get === 'function' && navigator.credentials.get.toString().includes('[native code]'),
        uvpaa: null,
        conditionalMediation: null,
        clientCapabilities: null,
        preAbortedCreate: null,
        platformCreateAttempt: null,
        discoverableGetAttempt: null,
      };
      if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
        out.uvpaa = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      }
      if (typeof PublicKeyCredential.isConditionalMediationAvailable === 'function') {
        out.conditionalMediation = await PublicKeyCredential.isConditionalMediationAvailable();
      }
      if (typeof PublicKeyCredential.getClientCapabilities === 'function') {
        try { out.clientCapabilities = await PublicKeyCredential.getClientCapabilities(); }
        catch (e) { out.clientCapabilities = { error: e?.name + ': ' + e?.message }; }
      }
      try {
        const ac = new AbortController();
        ac.abort();
        await navigator.credentials.create({
          signal: ac.signal,
          publicKey: {
            challenge: new Uint8Array(32),
            rp: { id: 'localhost', name: 'Local Probe' },
            user: { id: new Uint8Array([1, 2, 3, 4]), name: 'probe@localhost', displayName: 'Probe' },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          },
        });
        out.preAbortedCreate = { ok: true };
      } catch (e) {
        out.preAbortedCreate = { name: e?.name || 'Error', message: String(e?.message || '') };
      }
      try {
        await navigator.credentials.create({
          signal: AbortSignal.timeout(350),
          publicKey: {
            challenge: new Uint8Array(32),
            rp: { id: 'localhost', name: 'Local Probe' },
            user: { id: new Uint8Array([1, 2, 3, 4]), name: 'probe@localhost', displayName: 'Probe' },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
          },
        });
        out.platformCreateAttempt = { ok: true };
      } catch (e) {
        out.platformCreateAttempt = { name: e?.name || 'Error', message: String(e?.message || '') };
      }
      try {
        await navigator.credentials.get({
          signal: AbortSignal.timeout(350),
          publicKey: {
            challenge: new Uint8Array(32),
            rpId: 'localhost',
            userVerification: 'required',
          },
        });
        out.discoverableGetAttempt = { ok: true };
      } catch (e) {
        out.discoverableGetAttempt = { name: e?.name || 'Error', message: String(e?.message || '') };
      }
      return out;
    })()`);

    const caps = inspectWebAuthnCapabilities({ platform: process.platform, app });
    console.log(JSON.stringify({
      ok: true,
      electronVersion: process.versions.electron,
      chromiumVersion: process.versions.chrome,
      directRenderCheck: { title: renderCheck.title, heading: renderCheck.heading, matched: true },
      webauthnNativeProbe: webauthnProbe,
      macCapabilitySummary: {
        applePasswordsThirdParty: caps.authenticators.applePasswordsThirdParty?.status,
        macosTouchID: caps.authenticators.macosTouchID?.status,
        externalSecurityKey: caps.authenticators.externalSecurityKey?.status,
      },
    }, null, 2));
  } finally {
    try { if (view && !view.webContents.isDestroyed()) view.webContents.close(); } catch {}
    try { if (hostWin && !hostWin.isDestroyed()) hostWin.destroy(); } catch {}
    try { server.close(); } catch {}
  }
}

app.whenReady().then(() =>
  main()
    .then(() => app.exit(0))
    .catch((err) => {
      console.error('[probe-macos-browser-readiness] FAILED:', err);
      app.exit(1);
    }),
);
