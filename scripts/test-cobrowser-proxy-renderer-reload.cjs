'use strict';
// Real Electron session/PAC, isolated profile and loopback-only preference API.
// No BrowserWindow, user settings, existing proxy, or public network access.
const assert = require('node:assert/strict');
require('node:module').Module._initPaths();
const { app, session } = require('electron');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const source = { id: 'src_probe', name: 'probe', address: 'http://127.0.0.1:45678', host: '127.0.0.1', port: 45678, protocol: 'http' };
  const preference = { id: 'pxp_probe', name: 'probe', revision: 1, readonly: false, is_owner: true,
    owner_user_id: 'probe', default_route: source.id, sources: [source], rules: [] };
  const response = { ok: true, user_id: 'probe', owned: [preference], active: {
      status: 'active', has_selection: true, preference_id: preference.id, is_owner: true, readonly: false,
      approved_addresses: [source.address], unapproved_addresses: [], preference,
    } };
  const settings = require('../main/settings');
  settings.writeWindowCloseSetting({ cobrowserProxy: { mode: 'auto', manualSourceId: '' } });
  const proxy = require('../main/cobrowserProxy');
  const partition = `persist:proxy-reload-${process.pid}`;
  proxy.configure({ getPartition: () => partition,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => response }) });
  const ses = session.fromPartition(partition);
  const route = () => ses.resolveProxy('https://flops.xenotech.studio/');
  const auth = { userId: 'probe', serverBaseUrl: 'https://server.invalid', accessToken: 'probe-token', deviceId: 'probe-device' };
  const connected = await proxy.setAuth(auth);
  assert.equal(connected.ok, true, connected.error);
  assert.equal(await route(), 'PROXY 127.0.0.1:45678', JSON.stringify(proxy.publicState().effectiveAuto));

  // The old renderer mount published its initial null as logout.
  await proxy.setAuth({ userId: '', serverBaseUrl: '', accessToken: '', deviceId: '' });
  assert.equal(await route(), 'PROXY 127.0.0.1:1');
  await proxy.setAuth(auth);
  assert.equal(await route(), 'PROXY 127.0.0.1:45678');

  const { cobrowserProxyAuthPayload } = await import('../src/lib/cobrowserProxyAuthSync.mjs');
  const preHydration = cobrowserProxyAuthPayload(null, false);
  if (preHydration) await proxy.setAuth(preHydration);
  assert.equal(await route(), 'PROXY 127.0.0.1:45678');

  await proxy.setAuth(cobrowserProxyAuthPayload(null, true));
  assert.equal(await route(), 'PROXY 127.0.0.1:1');
  console.log('PASS renderer reload preserves proxy; old null and explicit logout remain fail-closed');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
