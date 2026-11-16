import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { modelContextWindow, formatContextTokens } from '../src/utils/modelContextWindow.mjs';
import { refreshModelCatalogue } from '../src/utils/refreshModelCatalogue.mjs';
const require = createRequire(import.meta.url);
const babel = require('@babel/core');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('compact decimal tokens, at most one fractional digit', () => {
  for (const [tokens, text] of [[272000, '272K'], [500000, '500K'], [1000000, '1M'], [32768, '32.8K'], [200000, '200K'], [1500000, '1.5M'], [999, '999']]) {
    assert.equal(formatContextTokens(tokens), text);
  }
});
test('metadata, fallback provenance and exact full-owner isolation', () => {
  for (const [source, label, fallback] of [['provider','官方查询',false], ['node','节点上报',false], ['admin','管理员设置',false], ['manual','本地配置表',true], ['litellm','LiteLLM资料',true], ['default','默认估计',true]]) {
    const result = modelContextWindow({ model_context_window_info: { 'owner:siwc/m': { tokens: 32768, source, is_fallback: fallback } } }, 'owner:siwc/m');
    assert.equal(result.text, '32.8K');
    assert.equal(result.fallback, fallback);
    assert.ok(result.tooltip.includes('32,768 tokens'));
    assert.ok(result.tooltip.includes(label));
    assert.equal(result.tooltip.includes('估算'), fallback);
  }
  const config = { model_context_windows: { 'siwc/m': 1000000, 'other:siwc/m': 500000 }, model_context_window_info: { 'other:siwc/m': { tokens: 1000000, source: 'provider', is_fallback: false } } };
  assert.equal(modelContextWindow(config, 'owner:siwc/m').text, '200K');
  config.model_context_windows['owner:siwc/m'] = 272000;
  assert.equal(modelContextWindow(config, 'owner:siwc/m').text, '272K');
  assert.equal(modelContextWindow(config, 'owner:siwc/m').fallback, true);
  config.model_context_window_info['owner:siwc/m'] = { tokens: 1000000, source: 'provider', is_fallback: false };
  assert.equal(modelContextWindow(config, 'owner:siwc/m').text, '1M');
  assert.equal(modelContextWindow(config, 'owner:siwc/m').fallback, false);
  assert.equal(modelContextWindow({ model_context_window_default_info: { tokens: 500000 } }, 'new').text, '500K');
  assert.equal(modelContextWindow({ model_context_windows: { bad: 0 } }, 'bad').text, '200K');
  assert.equal(modelContextWindow({ model_context_window_info: { m: { tokens: 1000000, source: 'manual', is_fallback: false } } }, 'm').fallback, false, 'respect boolean, never infer from source');
});

function setup(overrides = {}) {
  const events = [], old = { all_models: { Old: 'old' } };
  let published = old, error = '';
  const args = { lock: { current: false }, connected: true, baseUrl: 'https://test.invalid/',
    getAuthHeaders: () => ({ Authorization: 'test-token', 'X-Flops-Device-Id': 'test-device' }),
    fetchImpl: async (url, init) => {
      events.push('POST');
      assert.equal(url, 'https://test.invalid/api/user/siwc/refresh-models');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['X-Flops-Device-Id'], 'test-device');
      assert.equal(init.headers.Authorization, 'test-token');
      return { ok: true, json: async () => ({ ok: true }) };
    },
    getConfig: async () => { events.push('GET'); return { all_models: { New: 'new' }, allowlist_ids: ['old'] }; },
    publish: value => { events.push('publish'); published = value; },
    setBusy: busy => events.push(busy), setError: value => { error = value; }, ...overrides,
  };
  return { args, events, old, published: () => published, error: () => error };
}
test('connected POST -> GET -> publish; disconnected only GET', async () => {
  for (const connected of [true, false]) {
    const env = setup({ connected });
    await refreshModelCatalogue(env.args);
    assert.deepEqual(env.events, connected ? [true, 'POST', 'GET', 'publish', false] : [true, 'GET', 'publish', false]);
    assert.deepEqual(env.published().allowlist_ids, ['old']);
    assert.equal(env.error(), '');
  }
});
test('POST/GET failure keeps old directory and exposes error; retry works', async () => {
  for (const overrides of [
    { fetchImpl: async () => ({ ok: false, status: 503 }) },
    { getConfig: async () => { throw Error('GET failed'); } },
    { getConfig: async () => ({ ok: false }) },
  ]) {
    const env = setup(overrides);
    await refreshModelCatalogue(env.args);
    assert.equal(env.published(), env.old);
    assert.ok(env.error());
    assert.equal(env.args.lock.current, false);
    assert.equal(env.events.at(-1), false);
    env.args.connected = false;
    env.args.getConfig = async () => ({ all_models: {} });
    await refreshModelCatalogue(env.args);
    assert.equal(env.error(), '');
  }
});
test('double click is blocked immediately; account switch prevents stale publication', async () => {
  let finish;
  let current = true;
  const env = setup({ isCurrent: () => current, connected: false, getConfig: () => new Promise(resolve => { finish = resolve; }) });
  const pending = refreshModelCatalogue(env.args);
  await refreshModelCatalogue(env.args);
  assert.deepEqual(env.events, [true]);
  current = false;
  finish({ all_models: {} });
  await pending;
  assert.equal(env.published(), env.old);
});

test('actual Settings renderRow always renders plain text immediately before capabilities', () => {
  const source = read('src/components/SettingsTab.jsx');
  const ast = babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } });
  let row;
  babel.traverse(ast, { VariableDeclarator(p) { if (p.node.id.name === 'renderRow') row = source.slice(p.node.init.start, p.node.init.end); } });
  assert.ok(row);
  const code = babel.transformSync(`const renderRow = ${row}; renderRow;`, { babelrc: false, configFile: false, presets: [['@babel/preset-react', { runtime: 'classic' }]] }).code;
  for (const withIcons of [true, false]) {
    const renderRow = vm.runInNewContext(code, { React, modelContextWindow,
      modelConfigForSettings: { model_context_window_info: { full: { tokens: 1000000, source: 'provider', is_fallback: false } } },
      allowlistSelectedIds: [], allowlistProviderKeys: [], priceRefMap: {},
      getAllowlistProviderKeyFromModelId: () => 'test', marketIdOf: x => x, onAllowlistModelToggle() {},
      ModelTooltip: ({ children }) => children,
      ModelCapabilityIcons: () => withIcons ? React.createElement('i', { 'data-capabilities': 'true' }) : null,
    });
    for (const id of ['full', 'missing']) {
      const html = renderToStaticMarkup(renderRow('Model', id));
      assert.match(html, id === 'full' ? />1M<\/span>/ : />200K<\/span>/);
      assert.equal(html.includes('allowlist-context-window is-fallback'), id !== 'full');
      if (withIcons) assert.ok(html.indexOf('allowlist-context-window') < html.indexOf('data-capabilities'));
    }
  }
  assert.match(source, /disabled=\{modelCatalogueRefreshing \|\| modelConfigForSettings == null\}/);
  assert.match(source, /onClick=\{onRefreshModelCatalogue\}/);
  const app = read('src/index.js');
  babel.parseSync(app, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } });
  assert.match(app, /setModelConfigForSettings\(\{\s*\.\.\.res,/);
  assert.match(app, /getAuthHeaders: buildAuthHeaders/);
  assert.match(app, /getConfig: \(\) => coreApi.getModelConfig\(\)/);
  assert.match(app, /setModelThinkingStrengths\(res.model_thinking_strengths\)/);
  assert.match(read('src/app.css'), /\.allowlist-context-window\.is-fallback \{ color: var\(--color-text-muted/);
});
