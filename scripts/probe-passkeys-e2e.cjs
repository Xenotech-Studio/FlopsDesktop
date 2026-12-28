'use strict';

/**
 * Silent, fully isolated Electron 45 + real local FastAPI passkey_system + local RP E2E probe.
 *
 * Safety rules:
 * - Run directly via `./node_modules/.bin/electron scripts/probe-passkeys-e2e.cjs --user-data-dir=/tmp/flops-probe-...`
 * - Zero visible windows (`show: false`), zero popups, zero real macOS keychain access, zero live npm access.
 * - Spawns ONLY an isolated FastAPI test server pointing to a fresh temp SQLite DB, and stops ONLY that child PID.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, session, systemPreferences } = require('electron');

const { createPasskeyManager } = require('../main/passkeys/passkeyManager');
const { verifyWebAuthnAssertionLocal } = require('../main/passkeys/passkeyCrypto');

const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-passkey-e2e-'));
const repoRoot = path.resolve(__dirname, '../..');
const pythonBin = fs.existsSync(path.join(os.homedir(), '.venvs/flops/bin/python'))
  ? path.join(os.homedir(), '.venvs/flops/bin/python')
  : 'python3';

function makeIsolatedSafeStorage() {
  // Synthetic per-probe encryption backend so we NEVER touch the user's real macOS Keychain!
  const k = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'probe_ephemeral',
    encryptString(str) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', k, iv);
      const ct = Buffer.concat([c.update(Buffer.from(str, 'utf8')), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), ct]);
    },
    decryptString(buf) {
      const b = Buffer.from(buf);
      const d = crypto.createDecipheriv('aes-256-gcm', k, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function startLocalRpServer(port) {
  const credentials = new Map(); // credId -> { spkiPublicKeyB64, userName, signCount }
  const challenges = new Map(); // sessionId -> { challenge, userName }
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Local Isolated RP</h1></body></html>');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/rp/register') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const clientData = JSON.parse(Buffer.from(body.clientDataJSON, 'base64').toString('utf8'));
        if (clientData.type !== 'webauthn.create' || clientData.origin !== `http://127.0.0.1:${port}`) {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: 'origin_or_type_mismatch' }));
          return;
        }
        credentials.set(body.credentialId, {
          spkiPublicKeyB64: body.spkiPublicKeyB64,
          userName: body.userName,
          signCount: 0,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, credentialId: body.credentialId }));
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/rp/challenge') {
      const sid = crypto.randomUUID();
      const challenge = crypto.randomBytes(32).toString('base64url');
      challenges.set(sid, { challenge });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId: sid, challenge }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/rp/verify') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const ch = challenges.get(body.sessionId);
        const cred = credentials.get(body.credentialId);
        if (!ch || !cred) {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: 'unknown_session_or_cred' }));
          return;
        }
        const check = verifyWebAuthnAssertionLocal({
          rpId: '127.0.0.1',
          expectedOrigin: `http://127.0.0.1:${port}`,
          expectedChallenge: ch.challenge,
          clientDataJSON: Buffer.from(body.clientDataJSON, 'base64'),
          authenticatorData: Buffer.from(body.authenticatorData, 'base64'),
          signature: Buffer.from(body.signature, 'base64'),
          spkiPublicKeyB64: cred.spkiPublicKeyB64,
        });
        if (!check.ok || check.signCount <= cred.signCount) {
          res.writeHead(401);
          res.end(JSON.stringify({ ok: false, error: check.error || 'signcount_rollback' }));
          return;
        }
        cred.signCount = check.signCount;
        challenges.delete(body.sessionId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, userName: cred.userName, signCount: check.signCount }));
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function startIsolatedPasskeyBackend(port) {
  const sqliteFile = path.join(probeRoot, 'isolated-passkeys.sqlite');
  const script = `
import os, sys, types
sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, 'backend', 'flops_agent', 'src'))})
sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, 'backend'))})
os.environ['FLOPS_SQLITE_PATH'] = ${JSON.stringify(sqliteFile)}
os.environ['FLOPS_TESTING'] = '1'
os.environ['FLOPS_TEST_ROOT'] = ${JSON.stringify(probeRoot)}
# Disposable per-probe RSA key inside probeRoot so auth_system package init never touches real config/secrets.
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import serialization
_k = rsa.generate_private_key(public_exponent=65537, key_size=2048)
_kpath = os.path.join(${JSON.stringify(probeRoot)}, 'disposable-transport.pem')
with open(_kpath, 'wb') as _f:
    _f.write(_k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
_cfg = types.ModuleType('config')
_cfg.FLOPS_TRANSPORT_PRIVATE_KEY_PATH = _kpath
sys.modules['config'] = _cfg
import uvicorn
from fastapi import FastAPI, Header, HTTPException
from subsystems.auth_system.current_user import get_current_user_id
from subsystems.passkey_system import router as passkey_router

app = FastAPI()
app.include_router(passkey_router)

def fake_user(authorization: str = Header(None)):
    if not authorization or not authorization.startswith('Bearer user:'):
        raise HTTPException(status_code=401, detail='unauthorized')
    return authorization[len('Bearer user:'):]

app.dependency_overrides[get_current_user_id] = fake_user

@app.get('/health')
def health():
    return {'ok': True}

uvicorn.run(app, host='127.0.0.1', port=${port}, log_level='error')
`;
  const child = spawn(pythonBin, ['-c', script], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGTERM');
  throw new Error(`isolated backend failed to start: ${stderr}`);
}

async function main() {
  const backendPort = await getFreePort();
  const rpPort = await getFreePort();
  const rpOrigin = `http://127.0.0.1:${rpPort}`;
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  let backendProc = null;
  let rpServer = null;
  let win = null;
  let mgrA = null;
  let mgrB = null;

  try {
    backendProc = await startIsolatedPasskeyBackend(backendPort);
    rpServer = await startLocalRpServer(rpPort);

    const probePartition = session.fromPartition('persist:probe-webauthn-e2e');
    const waitingEvents = [];
    let nextPromptDecision = (details) =>
      details.kind === 'flops-passkey-confirm'
        ? { accepted: true, verified: true, reason: 'probe_confirmed' }
        : { accepted: true, selection: details.options?.[0]?.value || null };

    const silentPromptOpener = ({ details }) => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      const decision = nextPromptDecision(details);
      if (decision !== 'HOLD') {
        setTimeout(() => resolve(decision), 10);
      }
      return {
        promise,
        dismiss: (reason) => resolve({ accepted: false, reason }),
      };
    };

    win = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: {
        session: probePartition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await win.loadURL(`${rpOrigin}/`);

    // 1. Verify NO monkey-patching of webpage navigator.credentials in real Electron 45!
    const nativeCheck = await win.webContents.executeJavaScript(`({
      hasPublicKeyCredential: typeof window.PublicKeyCredential === 'function',
      createIsNative: navigator.credentials.create.toString().includes('[native code]'),
      getIsNative: navigator.credentials.get.toString().includes('[native code]')
    })`);
    assert.equal(nativeCheck.hasPublicKeyCredential, true);
    assert.equal(nativeCheck.createIsNative, true);
    assert.equal(nativeCheck.getIsNative, true);

    // 2. Create Device A manager bound to real Electron 45 session, isolated safeStorage, and isolated backend!
    const safeStorageA = makeIsolatedSafeStorage();
    mgrA = createPasskeyManager({
      app,
      session: probePartition,
      safeStorage: safeStorageA,
      systemPreferences,
      getWindowForFrame: (frame) => (frame === win.webContents.mainFrame ? { windowId: 'win_probe', wc: win.webContents } : null),
      onWaitingChange: (w) => waitingEvents.push(w),
      storeBaseDir: path.join(probeRoot, 'store-dev-a'),
      promptOpener: silentPromptOpener,
      allowLoopbackHttp: true,
    });
    const cfg = mgrA.configureSystemWebAuthn();
    const sysStatus = mgrA.systemWebAuthn.getStatus();
    assert.equal(typeof app.configureWebAuthn, 'function');
    assert.equal(sysStatus.nativeDefaultFlowPreserved, true);
    assert.equal(sysStatus.authenticators.flopsPasskeys.browserWebAuthnBridgeAvailable, false);
    assert.equal(cfg.configuredOptions, null); // Unentitled dev Electron safely degrades!

    // 3. Test real Electron WebContents + WebFrameMain chooser & navigation cancel!
    nextPromptDecision = () => ({ accepted: true, selection: 'touchID' });
    const chosenAuth = await new Promise((resolve) => {
      probePartition.emit(
        'select-webauthn-authenticator',
        { relyingPartyId: '127.0.0.1', authenticators: ['platformPasskeys', 'touchID'], frame: win.webContents.mainFrame },
        resolve,
      );
    });
    assert.equal(chosenAuth, 'touchID');

    // Navigation cancels pending account picker on real Electron WebContents!
    nextPromptDecision = () => 'HOLD';
    const cancelledByNav = await new Promise((resolve) => {
      probePartition.emit(
        'select-webauthn-account',
        {},
        {
          relyingPartyId: '127.0.0.1',
          accounts: [{ credentialId: 'synth_cred_1', name: 'alice@test.local', displayName: 'Alice' }],
          frame: win.webContents.mainFrame,
        },
        resolve,
      );
      void win.loadURL(`${rpOrigin}/?nav=2`);
    });
    assert.equal(cancelledByNav, null);

    // Restore local confirmation decision for Flops Passkeys E2EE flow.
    nextPromptDecision = () => ({ accepted: true, verified: true, reason: 'probe_confirmed' });

    // 4. Device A bootstraps E2EE vault for synthetic isolated user `pk_e2e_user_a`.
    mgrA.setAuth({
      userId: 'pk_e2e_user_a',
      serverBaseUrl: backendUrl,
      accessToken: 'user:pk_e2e_user_a',
      deviceId: 'dev_probe_a',
    });
    await mgrA.handleUiAction('enroll');

    // Device A registers a new Flops Passkey against the real local RP server!
    const createChallenge = crypto.randomBytes(32).toString('base64url');
    const created = await mgrA.authenticator.makeCredential(
      {
        rp: { id: '127.0.0.1', name: 'Local Isolated RP' },
        user: { id: Buffer.from('user-alice-1').toString('base64url'), name: 'alice@test.local', displayName: 'Alice' },
        challenge: createChallenge,
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      },
      { origin: rpOrigin, initiator: 'local-human', windowId: 'win_probe', wc: win.webContents, frame: win.webContents.mainFrame },
    );
    const regResp = await fetch(`${rpOrigin}/rp/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentialId: created.id,
        spkiPublicKeyB64: created.response.publicKey.toString('base64'),
        clientDataJSON: created.response.clientDataJSON.toString('base64'),
        userName: 'alice@test.local',
      }),
    });
    assert.equal(regResp.ok, true);
    await mgrA.syncClient.syncRecords();

    // 5. Device B enrolls -> pending -> unauthorized sync rejected!
    const safeStorageB = makeIsolatedSafeStorage();
    mgrB = createPasskeyManager({
      app,
      session: session.fromPartition('persist:probe-webauthn-e2e-b'),
      safeStorage: safeStorageB,
      systemPreferences,
      storeBaseDir: path.join(probeRoot, 'store-dev-b'),
      promptOpener: silentPromptOpener,
      allowLoopbackHttp: true,
    });
    mgrB.setAuth({
      userId: 'pk_e2e_user_a',
      serverBaseUrl: backendUrl,
      accessToken: 'user:pk_e2e_user_a',
      deviceId: 'dev_probe_b',
    });
    const enrollB = await mgrB.syncClient.bootstrapOrEnroll();
    assert.equal(enrollB.status, 'pending');
    await assert.rejects(() => mgrB.syncClient.syncRecords(), /device_not_trusted|vault_key_not_provisioned/);

    // 6. Device A explicitly approves Device B; Device B unwraps vault key, syncs passkey, and logs into local RP!
    const statusBeforeApprove = await mgrA.syncClient.getStatus();
    const pendingB = statusBeforeApprove.devices.find((d) => d.device_id === 'dev_probe_b');
    assert.equal(pendingB.status, 'pending');
    await mgrA.syncClient.approvePendingDevice(pendingB);

    await mgrB.syncClient.syncRecords();
    const bList = mgrB.store.listPasskeys();
    assert.equal(bList.length, 1);
    assert.equal(bList[0].credentialId, created.id);

    const chResp = await (await fetch(`${rpOrigin}/rp/challenge`, { method: 'POST' })).json();
    const assertionB = await mgrB.authenticator.getAssertion(
      { rpId: '127.0.0.1', challenge: chResp.challenge, allowCredentials: [{ type: 'public-key', id: created.id }] },
      { origin: rpOrigin, initiator: 'local-human' },
    );
    const verifyResp = await fetch(`${rpOrigin}/rp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: chResp.sessionId,
        credentialId: assertionB.id,
        clientDataJSON: assertionB.response.clientDataJSON.toString('base64'),
        authenticatorData: assertionB.response.authenticatorData.toString('base64'),
        signature: assertionB.response.signature.toString('base64'),
      }),
    });
    const verifyBody = await verifyResp.json();
    assert.equal(verifyResp.ok, true);
    assert.equal(verifyBody.userName, 'alice@test.local');
    assert.equal(verifyBody.signCount, 1);
    await mgrB.syncClient.syncRecords();

    // 7. Revoke Device B with atomic key rotation (epoch 1 -> 2): Device B immediately rejected!
    await mgrA.syncClient.revokeDeviceAndRotate('dev_probe_b');
    await assert.rejects(() => mgrB.syncClient.syncRecords(), /device_not_trusted/);

    // 8. Logout / account switch locks Device A immediately and isolates account B!
    mgrA.setAuth({
      userId: 'pk_e2e_user_b',
      serverBaseUrl: backendUrl,
      accessToken: 'user:pk_e2e_user_b',
      deviceId: 'dev_probe_a',
    });
    assert.equal(mgrA.store.isUnlocked(), false);
    assert.equal(mgrA.store.hasVaultKey(), false);

    console.log(JSON.stringify({
      ok: true,
      electronVersion: process.versions.electron,
      nativeApiUntouched: nativeCheck,
      macCapabilityStatus: sysStatus.authenticators.applePasswordsThirdParty.status,
      touchIdStatus: sysStatus.authenticators.macosTouchID.status,
      flopsBridgeDefaultOff: !sysStatus.authenticators.flopsPasskeys.browserWebAuthnBridgeAvailable,
      device2VerifiedRpLogin: verifyBody,
      waitingBannerObserved: waitingEvents.some((w) => w && w.active),
    }, null, 2));
  } finally {
    try { mgrA?.dispose(); } catch {}
    try { mgrB?.dispose(); } catch {}
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
    try { rpServer?.close(); } catch {}
    if (backendProc && !backendProc.killed) {
      backendProc.kill('SIGTERM');
    }
    try { fs.rmSync(probeRoot, { recursive: true, force: true }); } catch {}
  }
}

app.whenReady().then(() =>
  main()
    .then(() => app.exit(0))
    .catch((err) => {
      console.error('[probe-passkeys-e2e] FAILED:', err);
      app.exit(1);
    }),
);
