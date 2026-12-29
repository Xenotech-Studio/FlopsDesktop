'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  TAKE_PENDING_CHANNEL,
  OPEN_URL_EVENT_CHANNEL,
  sanitizeExternalHttpUrl,
  createMacosBrowserOpenUrlController,
  shouldRedirectOpenExternalToLocalBrowser,
} = require('../main/macosBrowserOpenUrl');

test('package.json declares macOS CFBundleURLTypes for http and https without touching Windows protocols', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
  assert.equal(pkg.build.protocols, undefined);
  const urlTypes = pkg.build?.mac?.extendInfo?.CFBundleURLTypes;
  assert.ok(Array.isArray(urlTypes) && urlTypes.length >= 1);
  const schemes = urlTypes.flatMap((entry) => entry.CFBundleURLSchemes || []);
  assert.ok(schemes.includes('http'));
  assert.ok(schemes.includes('https'));
  assert.ok(pkg.build?.mac?.extendInfo?.NSMicrophoneUsageDescription);
  assert.equal(pkg.build?.mac?.entitlements, 'secrets/entitlements.mac.plist');
});

test('sanitizeExternalHttpUrl accepts only valid http/https URLs and rejects unsafe schemes', () => {
  assert.equal(sanitizeExternalHttpUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(sanitizeExternalHttpUrl('http://localhost:8080/test'), 'http://localhost:8080/test');
  assert.equal(sanitizeExternalHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeExternalHttpUrl('file:///etc/passwd'), '');
  assert.equal(sanitizeExternalHttpUrl('data:text/html,hi'), '');
  assert.equal(sanitizeExternalHttpUrl('flops://settings'), '');
  assert.equal(sanitizeExternalHttpUrl('https://example.com/\nbad'), '');
  assert.equal(sanitizeExternalHttpUrl('not a url'), '');
});

test('macOS cold-start queues URL, takePending drains once, warm-start delivers directly, closed window re-queues', () => {
  let appReady = false;
  let ensureVisibleCalls = 0;
  const sent = [];
  let winClosed = false;
  let clock = 1000;

  const mainFrame = { id: 'main' };
  const mockWin = {
    isDestroyed: () => winClosed,
    webContents: {
      mainFrame,
      isDestroyed: () => winClosed,
      send: (ch, payload) => sent.push({ ch, payload }),
    },
  };

  const handlers = new Map();
  const mockIpc = { handle: (ch, fn) => handlers.set(ch, fn) };

  const ctrl = createMacosBrowserOpenUrlController({
    platform: 'darwin',
    isTrayStartupMode: false,
    isAppReady: () => appReady,
    getMainWindow: () => (winClosed ? null : mockWin),
    ensureMainWindowVisible: () => {
      ensureVisibleCalls += 1;
    },
    now: () => clock,
  });
  ctrl.registerIpcHandlers(mockIpc);

  // Cold start: open-url arrives BEFORE app.whenReady().
  let prevented = false;
  const cold = ctrl.handleAppOpenUrl({ preventDefault: () => { prevented = true; } }, 'https://example.com/cold');
  assert.equal(cold.handled, true);
  assert.equal(prevented, true);
  assert.equal(ctrl.pendingCount(), 1);
  assert.equal(ensureVisibleCalls, 0);

  // Untrusted frame cannot drain pending URLs.
  const takePending = handlers.get(TAKE_PENDING_CHANNEL);
  const badRes = takePending({ sender: mockWin.webContents, senderFrame: { id: 'subframe' } });
  assert.equal(badRes.ok, false);
  assert.equal(ctrl.pendingCount(), 1);

  // Trusted main frame drains cold-start queue.
  appReady = true;
  const drained = takePending({ sender: mockWin.webContents, senderFrame: mainFrame });
  assert.deepEqual(drained, { ok: true, urls: ['https://example.com/cold'] });
  assert.equal(ctrl.pendingCount(), 0);
  assert.equal(ctrl.isRendererReady(), true);

  // Rapid identical duplicate within 500ms is deduplicated (loop guard).
  clock += 100;
  ctrl.handleAppOpenUrl({ preventDefault: () => {} }, 'https://example.com/cold');
  assert.equal(sent.length, 0);

  // Warm start with a new URL delivers immediately to renderer and focuses window.
  clock += 600;
  ctrl.handleAppOpenUrl({ preventDefault: () => {} }, 'https://example.com/warm');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ch, OPEN_URL_EVENT_CHANNEL);
  assert.equal(sent[0].payload.url, 'https://example.com/warm');
  assert.equal(ensureVisibleCalls, 2);

  // After mainWindow closes on macOS, warm open-url re-queues until recreated window drains.
  winClosed = true;
  ctrl.onMainWindowClosed();
  clock += 600;
  ctrl.handleAppOpenUrl({ preventDefault: () => {} }, 'https://example.com/after-close');
  assert.equal(ctrl.pendingCount(), 1);
  winClosed = false;
  const drained2 = takePending({ sender: mockWin.webContents, senderFrame: mainFrame });
  assert.deepEqual(drained2, { ok: true, urls: ['https://example.com/after-close'] });
});

test('tray startup mode and non-Mac platforms are strictly protected', () => {
  let quitCalls = 0;
  let prevented = false;
  const trayCtrl = createMacosBrowserOpenUrlController({
    platform: 'darwin',
    isTrayStartupMode: true,
    isAppReady: () => true,
  });
  const trayRes = trayCtrl.handleAppOpenUrl(
    { preventDefault: () => { prevented = true; } },
    'https://example.com/tray',
    { quitTray: () => { quitCalls += 1; } },
  );
  assert.equal(trayRes.mode, 'tray-quit');
  assert.equal(prevented, true);
  assert.equal(quitCalls, 1);
  assert.equal(trayCtrl.pendingCount(), 0);

  const winCtrl = createMacosBrowserOpenUrlController({
    platform: 'win32',
    isTrayStartupMode: false,
    isAppReady: () => true,
  });
  const winRes = winCtrl.handleAppOpenUrl({ preventDefault: () => {} }, 'https://example.com/win');
  assert.equal(winRes.handled, false);
  assert.equal(winRes.mode, 'non-mac');
});

test('openExternal self-loop guard triggers ONLY on macOS when FlopsDesktop is the default handler', () => {
  assert.equal(
    shouldRedirectOpenExternalToLocalBrowser({
      platform: 'darwin',
      app: { isDefaultProtocolClient: (scheme) => scheme === 'https' },
      url: 'https://example.com',
    }),
    true,
  );
  assert.equal(
    shouldRedirectOpenExternalToLocalBrowser({
      platform: 'darwin',
      app: { isDefaultProtocolClient: () => false },
      url: 'https://example.com',
    }),
    false,
  );
  assert.equal(
    shouldRedirectOpenExternalToLocalBrowser({
      platform: 'win32',
      app: { isDefaultProtocolClient: () => true },
      url: 'https://example.com',
    }),
    false,
  );
});
