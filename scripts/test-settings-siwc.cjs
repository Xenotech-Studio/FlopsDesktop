const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const { renderSettings, elements } = require('./helpers/settings-render.cjs');
const root = path.resolve(__dirname, '..');
const moduleValue = { exports: {} };
vm.runInNewContext(babel.transformSync(fs.readFileSync(path.join(root, 'src/utils/models.js'), 'utf8'), {
  babelrc: false, configFile: false, presets: [['@babel/preset-env', { modules: 'commonjs' }]],
}).code, { module: moduleValue, exports: moduleValue.exports });
const models = moduleValue.exports;
const config = {
  all_models: { GPT: 'owner:siwc/gpt', Official: 'flops_official:openai/gpt', Node: 'owner:flops/model', BYOK: 'owner:deepseek/chat', Extra: 'owner:minimax/model', Other: 'owner:unknown/model' },
  siwc: { connected: true },
  allowlist_provider_catalog: [{ key: 'official', label: '官方订阅' }, { key: 'siwc', label: '来自目录的ChatGPT订阅' }, { key: 'flops', label: '资源节点' }, { key: 'deepseek', label: 'DeepSeek' }],
  provider_key_status: { deepseek: {} },
  model_context_window_info: { 'owner:siwc/gpt': { tokens: 1000000, source: 'provider', is_fallback: false } },
};
const expanded = { siwc: true, official: true, flops: true, deepseek: true, minimax: true, other: true };
const props = { modelConfigForSettings: config, allowlistProvidersExpanded: expanded };
const cls = name => node => node.props?.className === name;
const sections = tree => elements(tree, cls('allowlist-provider-section'));
const sectionName = tree => elements(tree, cls('allowlist-provider-name'))[0]?.props.children;

test('owner-stripped classification and fallback label; other providers unchanged', () => {
  for (const [id, expected] of [['owner:siwc/gpt', 'siwc'], ['siwc/gpt', 'siwc'], ['flops_official:siwc/gpt', 'siwc'], ['flops_official:openai/gpt', 'official'], ['owner:flops/gpt', 'flops'], ['owner:deepseek/gpt', 'deepseek'], ['owner:other/gpt', 'other']]) {
    assert.equal(models.getAllowlistProviderKeyFromModelId(id), expected);
  }
  assert.equal(models.providerKeyLabel([], 'siwc'), 'ChatGPT订阅');
});

test('full Settings: connected OAuth without API key is visible even disabled, with verified window', () => {
  const calls = [];
  const { tree, html } = renderSettings({ ...props,
    onAllowlistProviderKeyToggle: (...args) => calls.push(args),
    onAllowlistModelToggle: (...args) => calls.push(args),
  });
  const group = sections(tree).find(x => sectionName(x) === '来自目录的ChatGPT订阅');
  assert.ok(group);
  assert.equal(elements(group, n => cls('allowlist-provider-config-btn')(n) && n.props.title === '配置该供应商的 API Key').length, 0);
  assert.equal(elements(group, n => n.type === 'button' && n.props.children === '详情').length, 1);
  const windowText = elements(group, cls('allowlist-context-window'))[0];
  assert.equal(windowText.props.children, '1M');
  assert.equal(windowText.props.title, undefined);
  const tooltip = elements(group, n => n.props?.text?.startsWith('上下文窗口'))[0];
  assert.match(tooltip.props.text, /官方查询/);
  assert.doesNotMatch(tooltip.props.text, /估算/);
  const inputs = elements(group, x => x.type === 'input');
  assert.equal(inputs.length, 2);
  inputs[0].props.onChange(); inputs[1].props.onChange();
  assert.deepEqual(calls, [['siwc', false], ['owner:siwc/gpt', false]]);
  assert.match(html, /已连接 ChatGPT App Connect/);
  assert.ok(sections(tree).some(x => sectionName(x) === 'DeepSeek'));
  assert.ok(sections(tree).some(x => sectionName(x) === '官方订阅'));
  assert.ok(sections(tree).some(x => sectionName(x) === '资源节点'));
});

test('disconnected OAuth is hidden despite stale models or API-key status', () => {
  for (const siwc of [{ connected: false }, undefined]) {
    const { html, tree } = renderSettings({ ...props, modelConfigForSettings: { ...config, siwc, provider_key_status: { ...config.provider_key_status, siwc: {} } } });
    assert.ok(!sections(tree).some(x => sectionName(x) === '来自目录的ChatGPT订阅'));
    assert.doesNotMatch(html, /已连接 ChatGPT 订阅/);
  }
});

test('missing catalogue groups are appended; missing metadata remains a visible conservative number', () => {
  const { tree } = renderSettings({ ...props, modelConfigForSettings: { ...config,
    allowlist_provider_catalog: [{ key: 'official', label: '官方订阅' }],
    provider_key_status: { deepseek: {}, minimax: {} }, model_context_window_info: {},
  } });
  assert.equal(sections(tree).length, 6);
  const siwc = sections(tree).find(x => sectionName(x) === 'ChatGPT订阅');
  const number = elements(siwc, cls('allowlist-context-window is-fallback'))[0];
  assert.equal(number.props.children, '200K');
  assert.match(elements(siwc, n => n.props?.text?.startsWith('上下文窗口'))[0].props.text, /估算/);
});

test('actual add-subscription picker excludes OAuth; stale OAuth key-form states are blocked', () => {
  const pick = renderSettings(props, { step: 'pick' });
  const options = elements(pick.tree, cls('allowlist-modal-picker-item')).map(x => x.props.children);
  assert.ok(!options.includes('来自目录的ChatGPT订阅'));
  assert.ok(options.includes('minimax'), 'provider omitted from catalogue can still be added');
  for (const step of ['new', 'manage']) {
    const blocked = renderSettings(props, { step, provider: 'siwc' });
    assert.equal(elements(blocked.tree, cls('allowlist-modal')).length, 0);
  }
  const byok = renderSettings(props, { step: 'manage', provider: 'deepseek' });
  assert.equal(elements(byok.tree, cls('allowlist-modal')).length, 1);
});

test('actual App provider handling preserves missing-catalogue keys and disabled state', () => {
  const source = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
  const names = ['normalizeAllowlistProviderKeys', 'providerKeysFromConfigResponse', 'handleAllowlistProviderKeyToggle'];
  const declarations = {};
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } }), {
    FunctionDeclaration(p) { if (names.includes(p.node.id.name)) declarations[p.node.id.name] = source.slice(p.node.start, p.node.end); },
  });
  const calls = [];
  const context = { allowlistProviderKeys: ['official'], modelConfigForSettings: { allowlist_provider_catalog: [{ key: 'official' }] },
    setAllowlistProviderKeys: keys => calls.push(Array.from(keys)), setAllowlistSaveError() {}, coreApi: {},
  };
  const api = vm.runInNewContext(names.map(n => declarations[n]).join('\n') + '\n({providerKeysFromConfigResponse,handleAllowlistProviderKeyToggle})', context);
  assert.deepEqual(Array.from(api.providerKeysFromConfigResponse({ allowlist_provider_keys: [], allowlist_provider_catalog: [{ key: 'siwc' }] })), []);
  assert.deepEqual(Array.from(api.providerKeysFromConfigResponse({ allowlist_provider_keys: ['siwc'], allowlist_provider_catalog: [{ key: 'official' }] })), ['siwc']);
  api.handleAllowlistProviderKeyToggle('siwc', false);
  assert.deepEqual(calls[0], ['official', 'siwc']);
});

test('Settings refresh button -> actual App handler -> OAuth POST/GET -> settings and chat caches', async () => {
  const { refreshModelCatalogue } = await import('../src/utils/refreshModelCatalogue.mjs');
  const source = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
  const names = ['handleRefreshModelCatalogue', 'refreshModelSwitcherFromAllowlistResponse', 'providerKeysFromConfigResponse'];
  const declarations = {};
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } }), {
    FunctionDeclaration(p) { if (names.includes(p.node.id.name)) declarations[p.node.id.name] = source.slice(p.node.start, p.node.end); },
  });
  for (const connected of [true, false]) {
    const events = [], cache = {};
    const session = { server_base_url: 'https://test.invalid' };
    const response = { ...config, siwc: { connected }, allowlist_ids: ['owner:siwc/gpt'], allowlist_provider_keys: ['siwc'],
      available_models: { GPT: 'owner:siwc/gpt' }, model_thinking_strengths: { 'siwc/gpt': ['medium', 'max'] }, model_capabilities: { 'siwc/gpt': {} } };
    const api = vm.runInNewContext(names.map(n => declarations[n]).join('\n') + '\n({handleRefreshModelCatalogue})', {
      session, modelCatalogueSessionRef: { current: session }, modelCatalogueRefreshLock: { current: false },
      modelConfigForSettings: response, refreshModelCatalogue,
      coreApi: { getModelConfig: async () => { events.push('GET'); return response; } },
      fetch: async () => { events.push('POST'); return { ok: true, json: async () => ({ ok: true }) }; },
      buildAuthHeaders: () => ({}), setModelCatalogueRefreshing() {}, setModelCatalogueRefreshError() {},
      setModelConfigForSettings: res => { cache.settings = res; },
      setAllowlistSelectedIds: ids => { cache.ids = ids; }, setAllowlistProviderKeys: keys => { cache.keys = keys; },
      setAvailableModels: models => { cache.models = models; },
      setModelThinkingStrengths: strengths => { cache.strengths = strengths; },
      setModelCapabilities: capabilities => { cache.capabilities = capabilities; },
      setModelContextConfig: value => { cache.context = value; },
      setModelPriceReference() {}, setSelectedModel() {},
    });
    const { tree } = renderSettings({ ...props, modelConfigForSettings: response, onRefreshModelCatalogue: api.handleRefreshModelCatalogue });
    const button = elements(tree, n => n.type === 'button' && n.props.onClick === api.handleRefreshModelCatalogue)[0];
    assert.ok(button);
    await button.props.onClick();
    assert.deepEqual(events, connected ? ['POST', 'GET'] : ['GET']);
    assert.equal(cache.settings, response);
    assert.equal(cache.context.config, response);
    assert.equal(cache.context.session, session);
    assert.equal(cache.models.GPT, 'owner:siwc/gpt');
    assert.equal(cache.strengths, response.model_thinking_strengths);
    assert.equal(cache.capabilities, response.model_capabilities);
    assert.deepEqual(cache.ids, response.allowlist_ids);
    assert.deepEqual(Array.from(cache.keys), ['siwc']);
  }
});

test('Codex full-owner OAuth group and separate picker never use BYOK key forms', () => {
  assert.equal(models.getAllowlistProviderKeyFromModelId('owner:codex/gpt-test'), 'codex');
  const cfg = { ...config, codex: { connected: true }, all_models: { ...config.all_models, Codex: 'owner:codex/gpt-test' },
    model_context_window_info: { ...config.model_context_window_info, 'owner:codex/gpt-test': { tokens: 272000, source: 'provider', is_fallback: false } } };
  const { tree } = renderSettings({ ...props, modelConfigForSettings: cfg, allowlistProvidersExpanded: { codex: true } });
  const group = sections(tree).find(x => sectionName(x) === 'Codex订阅');
  assert.ok(group);
  assert.equal(elements(group, cls('allowlist-context-window'))[0].props.children, '272K');
  assert.equal(elements(group, n => n.props?.title === '配置该供应商的 API Key').length, 0);
  assert.equal(elements(group, n => n.type === 'button' && n.props.children === '详情').length, 1);
  const pick = renderSettings({ ...props, modelConfigForSettings: { ...cfg, siwc: { connected: false }, codex: { connected: false } } }, { step: 'pick' });
  assert.match(pick.html, /ChatGPT App Connect（官方 SIWC）/); assert.match(pick.html, /Codex 订阅/);
  const blocked = renderSettings(props, { step: 'manage', provider: 'codex' });
  assert.equal(elements(blocked.tree, cls('allowlist-modal')).length, 0);
});

test('OAuth change reloads settings/chat/usage metadata without selecting a different default model', async () => {
  const source = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
  const names = ['handleOAuthModelsChanged', 'refreshModelSwitcherFromAllowlistResponse'];
  const declarations = {};
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } }), {
    FunctionDeclaration(p) { if (names.includes(p.node.id.name)) declarations[p.node.id.name] = source.slice(p.node.start, p.node.end); },
  });
  const session = {}, res = { ...config, selected_model: 'other-default', allowlist_ids: [], allowlist_provider_keys: ['codex'] }, cache = {};
  const fn = vm.runInNewContext(names.map(n => declarations[n]).join('\n') + '\nhandleOAuthModelsChanged', {
    session, modelCatalogueSessionRef: { current: session }, coreApi: { getModelConfig: async () => res },
    setModelConfigForSettings: x => cache.settings = x, setAllowlistSelectedIds() {}, setAllowlistProviderKeys() {}, providerKeysFromConfigResponse: r => r.allowlist_provider_keys,
    setModelContextConfig: x => cache.context = x, setModelThinkingStrengths() {}, setModelCapabilities() {}, setAvailableModels() {}, setModelPriceReference() {},
    setSelectedModel() { throw Error('OAuth must not select a new default'); },
  });
  await fn(); assert.equal(cache.settings, res); assert.equal(cache.context.config.codex, res.codex);
});
