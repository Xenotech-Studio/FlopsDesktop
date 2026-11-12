const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

function load(file, bindings, globals = {}) {
  const module = { exports: {} };
  const code = babel.transformSync(fs.readFileSync(file, 'utf8'), {
    filename: file, presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  }).code;
  vm.runInNewContext(code, { module, exports: module.exports, require: name => {
    if (!(name in bindings)) throw Error(`Unexpected dependency ${name}`);
    return bindings[name];
  }, URL, URLSearchParams, Headers, Request, console, ...globals });
  return module.exports;
}

test('installed fetch uses one config IPC identity across session refresh, preserves Request and isolates third parties', async () => {
  const helpers = await import('../src/lib/deviceAttribution.mjs');
  let reads = 0;
  let sharedIdentity;
  const calls = [];
  const window = {
    location: { href: 'http://localhost:4000/' },
    flopsCore: { runtimeInfo: async () => { reads++; return { device: { device_id: 'source-A' } }; } },
    fetch: async (input, init) => { calls.push({ input, init }); return { status: 200 }; },
  };
  const api = load('src/lib/clientCompat.js', {
    '../flowdoc-editor-core/deviceAttribution.js': { setOriginDeviceIdProvider(fn) { sharedIdentity = fn; } },
    '../flowdoc-editor-core/previewApi.js': { setPreviewApiAuthHeadersFn() {} },
    '../flowdoc-editor-core/preferenceStore.js': { setFlowdocPreferenceStore() {} },
    './localSettings.js': {}, './deviceAttribution.mjs': helpers,
  }, { window });
  await api.installClientCompat();
  api.setDesktopApiContext({ base: 'https://flops.test', headers: { 'X-Flops-Device-Id': 'stale-session' } });
  await window.fetch(new Request('https://flops.test/api/doc', { headers: { Authorization: 'test-only' } }));
  api.setDesktopApiContext({ base: 'https://flops.test', headers: {} });
  await window.fetch('https://flops.test/api/flowtask/tasks', { method: 'POST', body: '{"device_id":"target-B"}' });
  await window.fetch('https://third-party.test/api/doc');
  assert.equal(await sharedIdentity(), 'source-A');
  assert.equal(reads, 1);
  assert.equal(calls[0].init.headers.get('Authorization'), 'test-only');
  assert.equal(calls[0].init.headers.get('X-Flops-Device-Id'), 'source-A');
  assert.equal(calls[1].init.headers.get('X-Flops-Device-Id'), 'source-A');
  assert.equal(calls[1].init.body, '{"device_id":"target-B"}');
  assert.equal(calls[2].init.headers.has('X-Flops-Device-Id'), false);
});

test('FlowTask socket factory preserves target and rebuilds physical origin on reconnect', () => {
  let config;
  const urls = [];
  const api = load('src/flowtaskCoreInit.js', {
    './flowtask-core': { configureFlowTaskCore(value) { config = value; }, getClientInstanceId: () => 'instance' },
    './lib/localSettings.js': {},
  }, { WebSocket: class { constructor(url) { urls.push(new URL(url)); } }, window: {} });
  api.setFlowtaskSession({ server_base_url: 'https://flops.test', device_id: 'source-A' });
  const factory = config.taskApi.openProjectSocket;
  assert.equal(typeof factory, 'function');
  factory('test-project', { device_id: 'target-B', origin_device_id: 'wrong' });
  factory('test-project', { device_id: 'target-B' });
  for (const url of urls) {
    assert.equal(url.searchParams.get('origin_device_id'), 'source-A');
    assert.equal(url.searchParams.get('device_id'), 'target-B');
  }
  api.setFlowtaskSession({ server_base_url: 'https://flops.test' });
  factory('test-project', { origin_device_id: 'wrong' });
  assert.equal(urls[2].searchParams.has('origin_device_id'), false);
});
