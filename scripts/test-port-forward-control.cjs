const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanRequest, requestWindows } = require('../main/portForwardControl');
const { compileOnlinePreferencePac, LOOPBACK_PROXY_BYPASS } = require('../main/cobrowserProxyPreferences');

test('desktop port bridge exposes only the fixed user operations', () => {
  assert.deepEqual(cleanRequest({ op: 'status', access_token: 'secret' }), { op: 'status' });
  assert.deepEqual(cleanRequest({ op: 'remote_ls', url: 'http://evil' }), { op: 'remote_ls' });
  assert.deepEqual(cleanRequest({ op: 'export', port: 5173, name: 'dev', token: 'secret' }),
    { op: 'export', port: 5173, name: 'dev' });
  assert.deepEqual(cleanRequest({ op: 'import', export: 'ex_1', local_port: 15173, credential: 'x' }),
    { op: 'import', export: 'ex_1', local_port: 15173 });
  assert.deepEqual(cleanRequest({ op: 'suggest_local_port', source_port: 5173, url: 'drop' }),
    { op: 'suggest_local_port', source_port: 5173 });
  assert.deepEqual(cleanRequest({ op: 'revoke', id: 'im_1', force: true }), { op: 'revoke', id: 'im_1' });
  assert.deepEqual(cleanRequest({ op: 'device_export', device_id: 'dev_b', port: 5173, url: 'drop' }),
    { op: 'device_export', device_id: 'dev_b', port: 5173, name: 'Desktop' });
  assert.deepEqual(cleanRequest({ op: 'device_revoke', device_id: 'dev_b', id: 'ex_1' }),
    { op: 'device_revoke', device_id: 'dev_b', id: 'ex_1' });
  assert.throws(() => cleanRequest({ op: 'pair' }), /unsupported_operation/);
  assert.throws(() => cleanRequest({ op: 'unpair' }), /unsupported_operation/);
});

test('authorized auto proxy always bypasses imported loopback listeners', () => {
  const pac = compileOnlinePreferencePac({ id: 'pref', name: 'business', default_route: 'src', sources: [
    { id: 'src', name: 'proxy', address: 'http://proxy.example:8080' },
  ], rules: [] }, { ruleCondition: () => 'false', ruleIsValid: () => true });
  assert.match(pac, /host === "127\.0\.0\.1"/);
  assert.match(pac, /return "DIRECT"/);
  assert.match(pac, /PROXY proxy\.example:8080/);
});

test('authorized manual proxy explicitly bypasses IPv4, IPv6 and localhost for HTTP and WebSocket', () => {
  assert.equal(LOOPBACK_PROXY_BYPASS, 'localhost,127.0.0.1,[::1],<local>');
});

test('Windows adapter delegates to the verified one-shot Core client without a shell', async () => {
  const script = `const req=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify({ok:true,result:req}))`;
  const reply = await requestWindows({ op: 'import', export: 'ex_safe', local_port: 15173, access_token: 'drop-me' },
    { command: process.execPath, args: ['-e', script, '--'], cwd: process.cwd() }, 3000);
  assert.deepEqual(reply, { ok: true, result: { op: 'import', export: 'ex_safe', local_port: 15173 } });
});
