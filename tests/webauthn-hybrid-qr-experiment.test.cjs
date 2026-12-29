'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { buildQrMatrix, renderQrSvg } = require('../main/webauthn/qrSvg');
const { createSystemWebAuthnManager } = require('../main/webauthn/systemWebAuthnManager');
const { inspectWebAuthnCapabilities } = require('../main/webauthn/platformCapabilities');
const { runCompatCheck, parseChromiumVersionFromDeps } = require('../experiments/electron-webauthn-hybrid-qr/check-compat.cjs');

const SAMPLE_FIDO_QR = 'FIDO:/0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789';

test('qrSvg generates valid ISO/IEC 18004 QR matrix and SVG for FIDO:/ hybrid URI', () => {
  const mat = buildQrMatrix(SAMPLE_FIDO_QR);
  assert.ok(mat.version >= 1 && mat.version <= 12);
  assert.equal(mat.mode, 'alphanumeric');
  assert.equal(mat.size, 17 + 4 * mat.version);
  assert.equal(mat.modules.length, mat.size * mat.size);

  const at = (r, c) => mat.modules[r * mat.size + c];
  // Verify all three 7x7 finder patterns have dark border & 3x3 dark center.
  const corners = [
    [0, 0],
    [0, mat.size - 7],
    [mat.size - 7, 0],
  ];
  for (const [r0, c0] of corners) {
    assert.equal(at(r0, c0), 1);
    assert.equal(at(r0, c0 + 6), 1);
    assert.equal(at(r0 + 6, c0), 1);
    assert.equal(at(r0 + 3, c0 + 3), 1);
    assert.equal(at(r0 + 1, c0 + 1), 0);
  }

  const rendered = renderQrSvg(SAMPLE_FIDO_QR);
  assert.ok(rendered.svg.startsWith('<svg '));
  assert.ok(rendered.svg.includes('<path '));
  assert.equal(rendered.full, rendered.size + 8);
  assert.ok(!rendered.svg.includes(SAMPLE_FIDO_QR));

  assert.throws(() => buildQrMatrix(''), /qr_empty_input/);
  assert.throws(() => buildQrMatrix('A'.repeat(1000)), /qr_payload_too_large/);
});

test('hybrid QR thin adapter is OFF by default and keeps official Electron & other authenticators untouched', async () => {
  const mockSession = new EventEmitter();
  const mockPower = new EventEmitter();
  const mockFrame = { url: 'https://www.npmjs.com/login', isDestroyed: () => false, detached: false };
  let openedPrompts = 0;

  const mgr = createSystemWebAuthnManager({
    platform: 'darwin',
    app: { configureWebAuthn: () => {} },
    session: mockSession,
    powerMonitor: mockPower,
    promptOpener: () => {
      openedPrompts += 1;
      return { promise: Promise.resolve({ accepted: false }), dismiss: () => {} };
    },
  });

  assert.equal(mgr.getStatus().experimentalHybridQrAdapterEnabled, false);
  assert.equal(mockSession.listenerCount('webauthn-hybrid-qr'), 0);
  assert.equal(mockSession.listenerCount('webauthn-hybrid-qr-status'), 0);
  assert.equal(mockSession.listenerCount('webauthn-hybrid-qr-closed'), 0);
  assert.equal(mockSession.listenerCount('select-webauthn-authenticator'), 1);
  assert.equal(mockSession.listenerCount('select-webauthn-account'), 1);

  // Even on non-macOS with explicit opt-in flag, macOS-only adapter stays OFF.
  const winSession = new EventEmitter();
  const winMgr = createSystemWebAuthnManager({
    platform: 'win32',
    session: winSession,
    experimentalHybridQr: true,
  });
  assert.equal(winMgr.getStatus().experimentalHybridQrAdapterEnabled, false);
  assert.equal(winSession.listenerCount('webauthn-hybrid-qr'), 0);
  winMgr.dispose();

  // Official capability snapshot reports hybridPhoneQr disabled by default.
  const caps = inspectWebAuthnCapabilities({
    platform: 'darwin',
    electronVersion: '45.0.0',
    macSigning: { isSigned: false, isAdHoc: true, teamId: '', bundleId: 'Electron', hasEmbeddedProvisioningProfile: false, entitlements: {} },
    env: {},
  });
  assert.equal(caps.authenticators.hybridPhoneQr.available, false);
  assert.equal(caps.authenticators.hybridPhoneQr.status, 'experimental_disabled_by_default');

  assert.equal(openedPrompts, 0);
  // Existing select-webauthn-authenticator still fires cleanly.
  const selected = await new Promise((resolve) => {
    mockSession.emit(
      'select-webauthn-authenticator',
      { relyingPartyId: 'npmjs.com', authenticators: ['touchID'], frame: mockFrame },
      (val) => resolve(val),
    );
  });
  assert.equal(selected, null);
  assert.equal(openedPrompts, 1);

  mgr.dispose();
});

test('hybrid QR adapter (opt-in macOS) renders local QR, hides URI from waiting state, updates status, and cancels on nav/tab/lock/logout', async () => {
  const mockSession = new EventEmitter();
  const mockPower = new EventEmitter();
  const mockWc = new EventEmitter();
  const mockFrame = { url: 'https://www.npmjs.com/login', isDestroyed: () => false, detached: false };
  const waitingEvents = [];
  const prompts = [];

  const mgr = createSystemWebAuthnManager({
    platform: 'darwin',
    experimentalHybridQr: true,
    session: mockSession,
    powerMonitor: mockPower,
    getWindowForFrame: () => ({ windowId: 'win_hybrid', wc: mockWc }),
    onWaitingChange: (w) => waitingEvents.push(w),
    promptOpener: ({ details }) => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      const rec = {
        details,
        statuses: [],
        dismissed: null,
        userCancel: () => resolve({ accepted: false, reason: 'user_cancelled' }),
      };
      prompts.push(rec);
      return {
        promise,
        updateStatus: (st) => rec.statuses.push(st),
        dismiss: (reason) => {
          rec.dismissed = reason;
          resolve({ accepted: false, reason });
        },
      };
    },
  });

  assert.equal(mgr.getStatus().experimentalHybridQrAdapterEnabled, true);
  assert.equal(mockSession.listenerCount('webauthn-hybrid-qr'), 1);

  // 1. Invalid URI must NEVER open prompt and must invoke native cancel callback once.
  let badCancelCalls = 0;
  mockSession.emit(
    'webauthn-hybrid-qr',
    {},
    { relyingPartyId: 'npmjs.com', qrUri: 'https://evil.example/phish', frame: mockFrame },
    () => { badCancelCalls += 1; },
  );
  assert.equal(badCancelCalls, 1);
  assert.equal(prompts.length, 0);

  // 2. Valid FIDO:/ URI -> opens local trusted prompt, never exposes QR URI in waiting banner,
  //    receives status updates, and closes cleanly on engine completion without cancelling.
  let okCancelCalls = 0;
  mockSession.emit(
    'webauthn-hybrid-qr',
    {},
    { relyingPartyId: 'npmjs.com', qrUri: SAMPLE_FIDO_QR, frame: mockFrame },
    () => { okCancelCalls += 1; },
  );
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].details.kind, 'hybrid-qr');
  assert.equal(prompts[0].details.relyingPartyId, 'npmjs.com');
  assert.ok(prompts[0].details.qrMatrix && prompts[0].details.qrMatrix.size >= 21);
  assert.equal('qrUri' in prompts[0].details, false);

  const lastWaiting = waitingEvents.at(-1);
  assert.equal(lastWaiting.kind, 'hybrid-qr');
  assert.equal(JSON.stringify(lastWaiting).includes('FIDO:/'), false);

  // Mismatched RP status ignored; matching RP updates status.
  mockSession.emit('webauthn-hybrid-qr-status', {}, { relyingPartyId: 'other.example', status: 'phone_connected' });
  assert.deepEqual(prompts[0].statuses, []);
  mockSession.emit('webauthn-hybrid-qr-status', {}, { relyingPartyId: 'npmjs.com', status: 'phone_connected' });
  mockSession.emit('webauthn-hybrid-qr-status', {}, { relyingPartyId: 'npmjs.com', status: 'ready' });
  assert.deepEqual(prompts[0].statuses, ['phone_connected', 'ready']);

  // Engine closes on success -> dismisses prompt WITHOUT invoking cancelCallback.
  mockSession.emit('webauthn-hybrid-qr-closed', {}, { relyingPartyId: 'npmjs.com', reason: 'succeeded' });
  await new Promise((r) => setImmediate(r));
  assert.equal(prompts[0].dismissed, 'succeeded');
  assert.equal(okCancelCalls, 0);
  assert.equal(waitingEvents.at(-1), null);

  // 3. Lifecycle cancellations (navigation, tab switch, screen lock, user cancel) each invoke cancelCallback strictly ONCE.
  const triggerAndCancel = async (cancelAction) => {
    let cancelCount = 0;
    mockSession.emit(
      'webauthn-hybrid-qr',
      {},
      { relyingPartyId: 'npmjs.com', qrUri: SAMPLE_FIDO_QR, frame: mockFrame },
      () => { cancelCount += 1; },
    );
    const activePrompt = prompts.at(-1);
    cancelAction(activePrompt);
    await new Promise((r) => setImmediate(r));
    assert.equal(cancelCount, 1);
    assert.equal(waitingEvents.at(-1), null);
  };

  await triggerAndCancel(() => mockWc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }));
  await triggerAndCancel(() => mgr.cancelForWindowId('win_hybrid', 'tab_switched'));
  await triggerAndCancel(() => mockPower.emit('lock-screen'));
  await triggerAndCancel(() => mgr.cancelAll('logout'));
  await triggerAndCancel((p) => p.userCancel());

  mgr.dispose();
  assert.equal(mockSession.listenerCount('webauthn-hybrid-qr'), 0);
});

test('check-compat.cjs validates compatible, drifted/needs-rebase, incompatible Chromium, and missing-file fixtures offline', () => {
  assert.equal(
    parseChromiumVersionFromDeps("vars = {\n  'chromium_version':\n    '156.0.8078.48',\n}"),
    '156.0.8078.48',
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-compat-test-'));
  try {
    const elecDir = path.join(tmp, 'electron');
    const chromDir = path.join(tmp, 'chromium');

    // Write minimal valid Chromium headers satisfying contract.json.
    const write = (root, rel, content) => {
      const p = path.join(root, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, 'utf8');
    };

    const writeValidChromium = (root) => {
      write(root, 'content/public/browser/authenticator_request_client_delegate.h',
        'virtual void ConfigureDiscoveries(const url::Origin&); virtual void OnTransactionSuccessful(); virtual void OnTransactionFailed();');
      write(root, 'device/fido/fido_discovery_factory.h',
        'void set_cable_data(); void set_cable_event_callback(); void set_network_context_factory();');
      write(root, 'device/fido/cable/v2_handshake.h',
        'namespace qr { std::string Encode(base::span<const uint8_t, kQRKeySize> qr_key, FidoRequestType); }');
      write(root, 'device/fido/cable/v2_constants.h',
        'constexpr size_t kQRKeySize = 16; enum class Event { kPhoneConnected, kBLEAdvertReceived, kReady };');
    };

    writeValidChromium(chromDir);

    // Case A: Missing Electron files -> INCOMPATIBLE with explicit fallback guidance.
    const missingReport = runCompatCheck({ upstreamDir: elecDir, chromiumDir: chromDir, skipChromium: false });
    assert.equal(missingReport.overallStatus, 'INCOMPATIBLE');
    assert.equal(missingReport.patchApplyCheck.ok, false);
    assert.equal(missingReport.patchApplyCheck.error, 'skipped_missing_upstream_files');
    assert.ok(missingReport.fallbackGuidance.includes('FLOPS_EXPERIMENTAL_WEBAUTHN_HYBRID_QR'));

    // Case B: Electron files have all required symbols but drifted lines -> NEEDS_REBASE.
    write(elecDir, 'shell/browser/webauthn/electron_authenticator_request_client_delegate.h',
      'class ElectronAuthenticatorRequestClientDelegate { void RegisterActionCallbacks(); void OnTransportAvailabilityEnumerated(); void CancelRequest(); };');
    write(elecDir, 'shell/browser/webauthn/electron_authenticator_request_client_delegate.cc',
      'ElectronAuthenticatorRequestClientDelegate::RegisterActionCallbacks() {} ElectronAuthenticatorRequestClientDelegate::CancelRequest() { gin_helper::EmitEvent(); }');

    const rebaseReport = runCompatCheck({ upstreamDir: elecDir, chromiumDir: chromDir, skipChromium: false });
    assert.equal(rebaseReport.contractCheck.ok, true);
    assert.equal(rebaseReport.patchApplyCheck.ok, false);
    assert.equal(rebaseReport.overallStatus, 'NEEDS_REBASE');

    // Case C: Chromium 160+ style header missing set_network_context_factory( -> INCOMPATIBLE.
    const chrom160Dir = path.join(tmp, 'chromium-160');
    writeValidChromium(chrom160Dir);
    write(chrom160Dir, 'device/fido/fido_discovery_factory.h',
      'void set_cable_data(); void set_cable_event_callback(); /* removed set_network_context_factory */');
    const incompatReport = runCompatCheck({ upstreamDir: elecDir, chromiumDir: chrom160Dir, skipChromium: false });
    assert.equal(incompatReport.overallStatus, 'INCOMPATIBLE');
    assert.equal(incompatReport.contractCheck.ok, false);
    const fdf = incompatReport.contractCheck.chromiumHeaders.find((h) => h.path === 'device/fido/fido_discovery_factory.h');
    assert.deepEqual(fdf.missingSymbols, ['set_network_context_factory(']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
