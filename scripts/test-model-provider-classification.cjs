// Desktop tests for server-authoritative model -> provider classification:
// exercises both src/utils/models.js and real SSR rendering of src/components/SettingsTab.jsx.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const root = path.resolve(__dirname, '..');
const compiled = new Map();

const presetEnv = require.resolve('@babel/preset-env', { paths: [root] });
const presetReact = require.resolve('@babel/preset-react', { paths: [root] });

function loadModelsModule() {
  const file = path.join(root, 'src/utils/models.js');
  const code = babel.transformSync(fs.readFileSync(file, 'utf8'), {
    filename: file,
    babelrc: false,
    configFile: false,
    presets: [[presetEnv, { targets: { node: 'current' }, modules: 'commonjs' }]],
  }).code;
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, console }, { filename: file });
  return mod.exports;
}

function renderDesktopSettings(props, modal = null) {
  let stateIndex = 0;
  const react = {
    ...React,
    useSyncExternalStore: (subscribe, snapshot) => React.useSyncExternalStore(subscribe, snapshot, snapshot),
    useState(initial) {
      const index = stateIndex++;
      // SettingsTab state slots: 0=defaultModelMenuOpen, 1=timeZoneDraft, 2=timeZoneSaving,
      // 3=timeZoneError, 4=addProviderStep, 5=addProviderType.
      if (modal && index === 4) initial = modal.step;
      if (modal && index === 5) initial = modal.provider || '';
      return React.useState(initial);
    },
  };
  const modules = new Map();
  const real = new Set([
    'src/components/SettingsTab.jsx',
    'src/components/ModelCapabilityIcons.jsx',
    'src/components/ModelTooltip.jsx',
    'src/hooks/useAgentMemory.js',
    'src/utils/models.js',
    'src/utils/modelContextWindow.mjs',
    'src/constants/pricingDisplay.js',
    'src/utils/backdropDismiss.js',
  ]);
  function load(file) {
    const relative = path.relative(root, file);
    if (!real.has(relative)) {
      if (relative === 'src/lib/localSettings.js') return { CLEARABLE_NAMESPACES: [] };
      if (relative === 'src/lib/escClaimRegistry.js') {
        return { useEscClaim: () => {}, hasVisibleAriaModal: () => false, isEscClaimActive: () => false };
      }
      if (relative === 'src/shortcuts/store.js') return { useKeymap: () => ({}) };
      if (relative === 'src/shortcuts/core.mjs') return { canonical: () => '', isMac: () => false };
      if (relative === 'src/lib/settingsShortcuts.mjs') {
        return {
          computeSettingsTabBadges: () => ({}),
          createSettingsEscapeController: () => ({}),
          hasOpenNativeOverlay: () => false,
          isSettingsTabNavModifier: () => false,
          isTextEditableElement: () => false,
          resolveSettingsTabShortcut: () => null,
        };
      }
      if (relative === 'src/flops-chat-ui/index.js' || relative === 'src/flops-chat-ui') {
        return {
          __esModule: true,
          RealtimeSettingsSection: () => null,
          DEFAULT_MID_GEN_SEND_MODE: 'enter_queue',
          MID_GEN_SEND_MODE_ENTER_QUEUE: 'enter_queue',
          MID_GEN_SEND_MODE_ENTER_INTERJECT: 'enter_interject',
          MID_GEN_SEND_MODE_BOTH_INTERJECT: 'both_interject',
          midGenerationModifierLabel: () => 'Cmd',
        };
      }
      return { __esModule: true, default: () => null };
    }
    if (modules.has(file)) return modules.get(file).exports;
    if (!compiled.has(file)) {
      compiled.set(
        file,
        babel.transformSync(fs.readFileSync(file, 'utf8'), {
          filename: file,
          babelrc: false,
          configFile: false,
          presets: [
            [presetEnv, { targets: { node: 'current' }, modules: 'commonjs' }],
            [presetReact, { runtime: 'classic' }],
          ],
        }).code,
      );
    }
    const mod = { exports: {} };
    modules.set(file, mod);
    vm.runInNewContext(
      compiled.get(file),
      {
        module: mod,
        exports: mod.exports,
        console,
        require(name) {
          if (name === 'react') return react;
          if (!name.startsWith('.')) return require(name);
          return load(path.resolve(path.dirname(file), name));
        },
        window: {},
      },
      { filename: file },
    );
    return mod.exports;
  }
  const Settings = load(path.join(root, 'src/components/SettingsTab.jsx')).default;
  let tree;
  const defaults = {
    activeSection: 'models',
    coreApi: {},
    runtimeInfoStore: { subscribe: () => () => {}, getSnapshot: () => null },
    allowlistSelectedIds: [],
    allowlistProviderKeys: [],
    allowlistProvidersExpanded: {},
  };
  function Probe() {
    tree = Settings({ ...defaults, ...props });
    return tree;
  }
  const html = renderToStaticMarkup(React.createElement(Probe));
  return { tree, html };
}

function findElements(tree, predicate) {
  const result = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (predicate(node)) result.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  return result;
}

const models = loadModelsModule();
const cls = (name) => (node) => node.props?.className === name;
const sectionsOf = (tree) => findElements(tree, cls('allowlist-provider-section'));
const sectionTitle = (section) => findElements(section, cls('allowlist-provider-name'))[0]?.props.children;

test('FlopsDesktop models.js consumes server model_provider_keys with clean old-server & bare fallbacks', () => {
  const newServerCfg = {
    all_models: {
      'Official Nova': 'flops_official:acmecloud/nova-9',
      'Acme Nova': 'alice:acmecloud/nova-9',
      'Acme Alias': 'alice:opaque-model-id',
      'Local Node': 'flops/qwen3.5:35b',
      'SIWC': 'alice:siwc/gpt-6.1-sol',
      'Codex': 'alice:codex/gpt-6.2-astra',
    },
    model_provider_keys: {
      'flops_official:acmecloud/nova-9': 'official',
      'alice:acmecloud/nova-9': 'acmecloud',
      'alice:opaque-model-id': 'acmecloud',
      'flops/qwen3.5:35b': 'flops',
      'alice:siwc/gpt-6.1-sol': 'siwc',
      'alice:codex/gpt-6.2-astra': 'codex',
    },
    allowlist_provider_catalog: [
      { key: 'official', label: '股东订阅' },
      { key: 'acmecloud', label: 'Acme Cloud 官方 API' },
      { key: 'siwc', label: 'ChatGPT 订阅' },
      { key: 'codex', label: 'Codex 订阅' },
      { key: 'flops', label: 'Flops Resource Node' },
      { key: 'other', label: '其他' },
    ],
  };

  // Bare call without server config aligns 100% with Backend & Web:
  // flops/ > official owner > known prefix > other.
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:acmecloud/nova-9'), 'other');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:openai/gpt-6.2-sol'), 'openai');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:siwc/gpt'), 'siwc');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:codex/gpt'), 'codex');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops_official:siwc/gpt'), 'official');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops_official:codex/gpt'), 'official');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops_official:openai/gpt-6.2-sol'), 'official');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:flops/qwen3.5:35b'), 'flops');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops_official:flops/qwen3.5:35b'), 'flops');

  // Authoritative server map wins for unknown new provider & non-prefix model IDs.
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:acmecloud/nova-9', newServerCfg), 'acmecloud');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:opaque-model-id', newServerCfg), 'acmecloud');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops_official:acmecloud/nova-9', newServerCfg), 'official');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops/qwen3.5:35b', newServerCfg), 'flops');

  // Old server (no model_provider_keys, only allowlist_provider_catalog) classifies unknown prefix via catalog
  // while rejecting synthetic/specialist keys.
  const oldServerCfg = {
    allowlist_provider_catalog: [
      { key: 'official', label: '订阅' },
      { key: 'novavendor', label: 'Nova Vendor' },
      { key: 'xai', label: 'xAI', purposes: ['x_research'] },
      { key: 'other', label: '其他' },
    ],
  };
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:novavendor/m1', oldServerCfg), 'novavendor');
  assert.equal(models.getAllowlistProviderKeyFromModelId('flops_official:novavendor/m1', oldServerCfg), 'official');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:official/spoof', oldServerCfg), 'other');
  assert.equal(models.getAllowlistProviderKeyFromModelId('alice:xai/grok-4.7', oldServerCfg), 'other');
});

test('FlopsDesktop SettingsTab renders brand-new server provider section and vendor-allowed state instead of "其他"', () => {
  const cfg = {
    all_models: {
      '订阅 · Acme Nova': 'flops_official:acmecloud/nova-9',
      'Acme · Nova 9': 'alice:acmecloud/nova-9',
      'Acme · Opaque': 'alice:opaque-acme-model',
      '本地 · Qwen': 'flops/qwen3.5:35b',
    },
    model_provider_keys: {
      'flops_official:acmecloud/nova-9': 'official',
      'alice:acmecloud/nova-9': 'acmecloud',
      'alice:opaque-acme-model': 'acmecloud',
      'flops/qwen3.5:35b': 'flops',
    },
    allowlist_provider_catalog: [
      { key: 'official', label: '股东订阅' },
      { key: 'acmecloud', label: 'Acme Cloud 官方 API' },
      { key: 'flops', label: 'Flops Resource Node' },
      { key: 'other', label: '其他' },
    ],
    provider_key_status: { acmecloud: { configured: true, hint: '••••7777' } },
  };

  const providerToggles = [];
  const modelToggles = [];
  const { tree } = renderDesktopSettings({
    modelConfigForSettings: cfg,
    allowlistSelectedIds: ['alice:acmecloud/nova-9', 'alice:opaque-acme-model'],
    allowlistProviderKeys: ['official', 'acmecloud', 'flops'],
    allowlistProvidersExpanded: { official: true, acmecloud: true, flops: true, other: true },
    onAllowlistProviderKeyToggle: (pk, checked) => providerToggles.push([pk, checked]),
    onAllowlistModelToggle: (mid, checked) => modelToggles.push([mid, checked]),
  });

  const sections = sectionsOf(tree);
  const titles = sections.map(sectionTitle);
  assert.ok(titles.includes('Acme Cloud 官方 API'), `Expected Acme Cloud section, got: ${JSON.stringify(titles)}`);
  assert.ok(titles.includes('股东订阅'));
  assert.ok(titles.includes('Flops Resource Node'));
  assert.ok(!titles.includes('其他'), 'Unknown new provider must not fall into "其他"');

  const acmeSection = sections.find((s) => sectionTitle(s) === 'Acme Cloud 官方 API');
  const rows = findElements(acmeSection, (n) => n.type === 'label' && String(n.props?.className || '').includes('allowlist-checkbox-row'));
  assert.equal(rows.length, 2);
  // Both rows have vendorAllowed=true (no allowlist-row--vendor-off class) because SettingsTab passes modelConfigForSettings.
  for (const row of rows) {
    assert.ok(!String(row.props.className).includes('allowlist-row--vendor-off'));
  }

  // Real UI interaction: trigger provider checkbox + model checkbox onChange handlers.
  const inputs = findElements(acmeSection, (n) => n.type === 'input' && n.props?.type === 'checkbox');
  assert.equal(inputs.length, 3); // 1 vendor checkbox + 2 model checkboxes
  inputs[0].props.onChange();
  inputs[1].props.onChange();
  assert.deepEqual(providerToggles, [['acmecloud', true]]);
  assert.deepEqual(modelToggles, [['alice:acmecloud/nova-9', true]]);
});

test('FlopsDesktop SettingsTab Add Provider modal lists unconfigured brand-new server provider & index patch helper preserves model_provider_keys', () => {
  const unconfiguredCfg = {
    all_models: {
      'Acme · Nova 9': 'alice:opaque-acme-model',
    },
    model_provider_keys: {
      'alice:opaque-acme-model': 'acmecloud',
    },
    allowlist_provider_catalog: [
      { key: 'official', label: '订阅' },
      { key: 'acmecloud', label: 'Acme Cloud 官方 API' },
      { key: 'other', label: '其他' },
    ],
    provider_key_status: {},
  };

  const { tree } = renderDesktopSettings(
    {
      modelConfigForSettings: unconfiguredCfg,
      allowlistSelectedIds: [],
      allowlistProviderKeys: ['official'],
    },
    { step: 'pick' },
  );
  const pickerButtons = findElements(tree, cls('allowlist-modal-picker-item')).map((b) => b.props.children);
  assert.ok(
    pickerButtons.includes('Acme Cloud 官方 API'),
    `Expected new provider in Add Provider modal, got: ${JSON.stringify(pickerButtons)}`,
  );

  // Desktop index.js state patch helper refreshes model_provider_keys from new server & preserves on old server.
  const updated = models.mergeDesktopModelConfigPatch(
    unconfiguredCfg,
    {
      allowlist_ids: ['alice:opaque-acme-model'],
      model_provider_keys: { 'alice:opaque-acme-model': 'acmecloud', 'alice:v2/m': 'v2' },
    },
    { providerKeys: ['official', 'acmecloud'] },
  );
  assert.deepEqual(updated.model_provider_keys, { 'alice:opaque-acme-model': 'acmecloud', 'alice:v2/m': 'v2' });
  assert.deepEqual(updated.allowlist_provider_keys, ['official', 'acmecloud']);

  const oldServerPatched = models.mergeDesktopModelConfigPatch(
    updated,
    { allowlist_ids: ['alice:opaque-acme-model'] },
    { allowlistIds: ['alice:opaque-acme-model'] },
  );
  assert.deepEqual(oldServerPatched.model_provider_keys, updated.model_provider_keys);
});

test('FlopsDesktop SettingsTab handles old server without model_provider_keys via catalog fallback', () => {
  const oldCfg = {
    all_models: {
      'Nova 1': 'alice:novavendor/m1',
    },
    allowlist_provider_catalog: [
      { key: 'novavendor', label: 'Nova Vendor' },
      { key: 'other', label: '其他' },
    ],
    provider_key_status: { novavendor: { configured: true, hint: '••••2222' } },
  };

  const { tree } = renderDesktopSettings({
    modelConfigForSettings: oldCfg,
    allowlistSelectedIds: ['alice:novavendor/m1'],
    allowlistProviderKeys: ['novavendor'],
    allowlistProvidersExpanded: { novavendor: true, other: true },
  });

  const titles = sectionsOf(tree).map(sectionTitle);
  assert.deepEqual(titles, ['Nova Vendor']);
});

test('FlopsDesktop SettingsTab renders xingchiapi section with refresh action and UsageStatsPanel surfaces unknown/mixed pricing', () => {
  const xcCfg = {
    all_models: {
      '星驰 API · GPT-6.1 Sol': 'alice:xingchiapi/gpt-6.1-sol',
      'OpenAI · GPT-6.2 Sol': 'alice:openai/gpt-6.2-sol',
    },
    model_provider_keys: {
      'alice:xingchiapi/gpt-6.1-sol': 'xingchiapi',
      'alice:openai/gpt-6.2-sol': 'openai',
    },
    allowlist_provider_catalog: [
      { key: 'openai', label: 'OpenAI 官方 API' },
      { key: 'xingchiapi', label: '星驰 API（第三方中转）' },
      { key: 'other', label: '其他' },
    ],
    provider_key_status: {
      xingchiapi: { configured: true, hint: '••••1234' },
    },
    provider_catalog_status: {
      xingchiapi: { model_count: 1, error: 'catalog_unavailable' },
    },
  };

  const refreshed = [];
  const { tree, html } = renderDesktopSettings({
    modelConfigForSettings: xcCfg,
    allowlistSelectedIds: ['alice:xingchiapi/gpt-6.1-sol'],
    allowlistProviderKeys: ['xingchiapi'],
    allowlistProvidersExpanded: { xingchiapi: true },
    onRefreshProviderModels: (pk) => refreshed.push(pk),
  });

  const titles = sectionsOf(tree).map(sectionTitle);
  assert.ok(titles.includes('星驰 API（第三方中转）'));
  assert.ok(html.includes('刷新模型'));
  assert.ok(html.includes('catalog_unavailable'));
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node && typeof node === 'object') return textOf(node.props?.children);
    return '';
  };
  const refreshBtn = findElements(tree, (n) => n.type === 'button' && textOf(n).includes('刷新模型'))[0];
  assert.ok(refreshBtn, 'Expected 刷新模型 button');
  refreshBtn.props.onClick({ stopPropagation: () => {} });
  assert.deepEqual(refreshed, ['xingchiapi']);

  // Verify UsageStatsPanel SSR rendering for pure unknown & mixed account-level usage rows.
  const panelFile = path.join(root, 'src/components/UsageStatsPanel.jsx');
  const displayFile = path.join(root, 'src/utils/usageDisplay.js');
  const pricingFile = path.join(root, 'src/constants/pricingDisplay.js');
  const loadCjs = (filePath, reqMap) => {
    const code = babel.transformSync(fs.readFileSync(filePath, 'utf8'), {
      filename: filePath,
      babelrc: false,
      configFile: false,
      presets: [
        [presetEnv, { targets: { node: 'current' }, modules: 'commonjs' }],
        [presetReact, { runtime: 'classic' }],
      ],
    }).code;
    const mod = { exports: {} };
    vm.runInNewContext(
      code,
      {
        module: mod,
        exports: mod.exports,
        console,
        require(name) {
          if (name === 'react') return React;
          if (reqMap[name]) return reqMap[name];
          return require(name);
        },
      },
      { filename: filePath },
    );
    return mod.exports;
  };
  const pricingMod = loadCjs(pricingFile, {});
  const displayMod = loadCjs(displayFile, { '../constants/pricingDisplay.js': pricingMod });
  const UsageStatsPanel = loadCjs(panelFile, { '../utils/usageDisplay.js': displayMod }).default;
  const usageHtml = renderToStaticMarkup(
    React.createElement(UsageStatsPanel, {
      usageCurrencyDisplay: 'usd',
      usageSummary: {
        monthly_totals: [
          { month: '2026-11', prompt_tokens: 40000, completion_tokens: 20000, estimated_cost_usd: null, price_unknown: true },
          { month: '2026-12', prompt_tokens: 50000, completion_tokens: 25000, estimated_cost_usd: 0.04, price_unknown: true },
        ],
        daily: [
          { date: '2026-11-30', has_data: true, prompt_tokens: 40000, completion_tokens: 20000, estimated_cost_usd: null, price_unknown: true },
          { date: '2026-12-01', has_data: true, prompt_tokens: 50000, completion_tokens: 25000, estimated_cost_usd: 0.04, price_unknown: true },
        ],
      },
    }),
  );
  assert.ok(usageHtml.includes('未知（未收录价目）'), `Expected unknown-price label in: ${usageHtml}`);
  assert.ok(usageHtml.includes('~$0.0400（含未收录价目模型）'), `Expected mixed-price label in: ${usageHtml}`);
  assert.ok(!usageHtml.includes('免费'));
});
