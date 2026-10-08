// node --test scripts/test-cobrowser-web-api-grants.cjs
// Pure policy + real settings/IPC/renderer callbacks; only a temporary settings file is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const babel = require('@babel/core');
const root = path.resolve(__dirname, '..');
const policy = require('../main/cobrowserWebApiGrants');
const origin = 'https://example.com';
const plain = value => JSON.parse(JSON.stringify(value));

function callback(file, select) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const ast = babel.parseSync(source, { filename: path.join(root, file) });
  let code;
  babel.traverse(ast, { enter(p) {
    const node = select(p.node);
    if (node) code = source.slice(node.start, node.end);
  } });
  assert.ok(code, `callback found in ${file}`);
  return code;
}

function settingsFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-web-api-grants-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(root, 'main/settings.js');
  const realRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, URL,
    require: name => name === 'electron' ? { app: { getPath: () => dir } } : realRequire(name),
  }, { filename });
  return { settings: module.exports, file: path.join(dir, 'settings.json') };
}

const grantHandlerCode = callback('main/ipcHandlers.js', node =>
  node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
    && node.callee.object.name === 'ipcMain' && node.callee.property.name === 'handle'
    && node.arguments[0]?.value === 'core:settings:grantCobrowserWebApi'
    ? node.arguments[1] : null);
const confirmCode = callback('src/components/CobrowserPane.jsx', node =>
  node.type === 'VariableDeclarator' && node.id.name === 'confirmShowDoc'
    ? node.init.arguments[0] : null);

function grantHandler(settings) {
  return vm.runInNewContext(`(${grantHandlerCode})`, {
    settings, Date,
    readWebApiGrants: () => settings.normalizeWebApiGrants(settings.readWindowCloseSetting().cobrowserWebApiGrants),
  });
}

test('legacy wildcard keeps showDocument but cannot authorize future APIs', () => {
  for (const grantSchemaVersion of [undefined, 1, 2]) {
    const grants = [{ origin, scopes: ['*'], at: 12, grantSchemaVersion }];
    assert.deepEqual(policy.normalizeWebApiGrants(grants), [{ origin, scopes: ['showDocument'], at: 12, grantSchemaVersion: 2 }]);
    assert.equal(policy.webApiGranted(grants, origin, 'showDocument'), true);
    assert.equal(policy.webApiGranted(grants, origin, 'insertReference'), false);
    assert.equal(policy.webApiGranted(grants, origin, '*'), false);
    assert.deepEqual(grants[0].scopes, ['*'], 'normalization must not mutate input');
  }
});

test('explicit scopes, origin isolation, malformed records and duplicate merge', () => {
  const grants = [{ origin, scopes: ['showDocument'], at: 1 }, { origin: origin + '/', scopes: ['*'], at: 2 }];
  assert.equal(policy.webApiGranted(grants, origin, 'showDocument'), true);
  assert.equal(policy.webApiGranted(grants, 'http://example.com', 'showDocument'), false);
  assert.equal(policy.webApiGranted(grants, 'https://other.example', 'showDocument'), false);
  assert.deepEqual(policy.normalizeWebApiGrants(grants), [{ origin, scopes: ['showDocument'], at: 2, grantSchemaVersion: 2 }]);
  for (const value of [null, {}, [{ origin, scopes: null }], [{ origin, scopes: ['showDocument'], grantSchemaVersion: 99 }]]) {
    assert.equal(policy.webApiGranted(value, origin, 'showDocument'), false);
  }
});

test('future release: old wildcard stays frozen; new all-current is an explicit snapshot', () => {
  // Simulate adding an API to the production catalog, without changing the historical catalog.
  const source = fs.readFileSync(path.join(root, 'main/cobrowserWebApiGrants.js'), 'utf8')
    .replace('COBROWSER_WEB_API_SCOPES = Object.freeze(["showDocument"])',
      'COBROWSER_WEB_API_SCOPES = Object.freeze(["showDocument", "insertReference"])');
  const module = { exports: {} };
  vm.runInNewContext(source, { module, URL });
  const future = module.exports;
  assert.deepEqual(plain(future.COBROWSER_WEB_API_SCOPES), ['showDocument', 'insertReference']);
  const old = [{ origin, scopes: ['*'] }];
  const snapshot = policy.webApiGrantSelection('all-current');
  assert.equal(future.webApiGranted(old, origin, 'showDocument'), true);
  assert.equal(future.webApiGranted(old, origin, 'insertReference'), false);
  assert.equal(future.webApiGranted([{ origin, ...snapshot }], origin, 'insertReference'), false);
  const next = future.webApiGrantSelection('all-current');
  assert.deepEqual(plain(next), { grantSchemaVersion: 2, scopes: ['showDocument', 'insertReference'] });
  assert.equal(future.webApiGranted([{ origin, ...next }], origin, 'insertReference'), true);
  next.scopes.pop();
  assert.equal(future.COBROWSER_WEB_API_SCOPES.length, 2, 'selection is a copy');
});

test('settings lazily read legacy grants, write explicit v2 and preserve other settings', t => {
  const { settings, file } = settingsFixture(t);
  const original = JSON.stringify({ cobrowserWebApiGrants: [{ origin, scopes: ['*'], at: 5 }], destroyWindowOnClose: false });
  fs.writeFileSync(file, original);
  assert.equal(settings.readWindowCloseSetting().cobrowserWebApiGrants[0].grantSchemaVersion, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'read must not rewrite settings');
  settings.writeWindowCloseSetting({ cobrowserWebApiGrants: [{ origin, scopes: ['*'], at: 5 }] });
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(stored.cobrowserWebApiGrants, [{ origin, scopes: ['showDocument'], at: 5, grantSchemaVersion: 2 }]);
  assert.equal(stored.destroyWindowOnClose, false);
  assert.equal(settings.webApiGranted(stored.cobrowserWebApiGrants, origin, 'showDocument'), true);
});

test('real IPC handler accepts old wildcard and new explicit grants, rejects unknown versions', t => {
  const { settings, file } = settingsFixture(t);
  const grant = grantHandler(settings);
  for (const request of [
    { origin, scope: '*' },
    { origin, ...policy.webApiGrantSelection('all-current') },
    { origin, ...policy.webApiGrantSelection('showDocument') },
  ]) {
    const result = grant(null, request);
    assert.equal(result.error, undefined);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')).cobrowserWebApiGrants;
    assert.equal(stored[0].grantSchemaVersion, 2);
    assert.deepEqual(stored[0].scopes, ['showDocument']);
    assert.equal(settings.webApiGranted(stored, origin, 'insertReference'), false);
  }
  const before = fs.readFileSync(file, 'utf8');
  assert.ok(grant(null, { origin, scopes: ['showDocument'], grantSchemaVersion: 99 }).error);
  assert.ok(grant(null, { origin, scopes: '*', grantSchemaVersion: 2 }).error);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('renderer uses shared policy and confirmation submits explicit scopes while still opening', async () => {
  const filename = path.join(root, 'src/components/CobrowserPane.jsx');
  const source = fs.readFileSync(filename, 'utf8');
  const ast = babel.parseSync(source, { filename });
  const declaration = ast.program.body.find(n => n.type === 'ImportDeclaration' && n.specifiers.some(s => s.local.name === 'webApiGranted'));
  assert.ok(declaration, 'renderer must import the shared authorization policy');
  assert.strictEqual(require(path.resolve(path.dirname(filename), declaration.source.value)).webApiGranted, policy.webApiGranted);
  for (const selection of ['once', 'showDocument', 'all-current']) {
    const calls = [], opened = [];
    const c = { grant: selection, origin, phase: 'ask', deviceId: 'fixture', path: '/fixture', resolved: { kind: 'file' } };
    const confirm = vm.runInNewContext(`(${confirmCode})`, {
      showDocCard: c, showDocReq: { tab: {}, req: {} },
      api: { grantCobrowserWebApi: async payload => calls.push(plain(payload)) },
      webApiGrantSelection: policy.webApiGrantSelection,
      setShowDocCard() {}, runShowDoc: async (...args) => opened.push(args),
    });
    await confirm();
    assert.equal(opened.length, 1, 'showDocument still executes');
    assert.equal(opened[0][4], selection !== 'once', 'existing response masking is preserved');
    assert.deepEqual(calls, selection === 'once' ? [] : [{ origin, grantSchemaVersion: 2, scopes: ['showDocument'] }]);
  }
});
