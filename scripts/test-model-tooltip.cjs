const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const { JSDOM } = require('jsdom');
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const rootDir = path.resolve(__dirname, '..');

// Real Settings, tooltip, capability icons and React DOM; unrelated settings panels stay inert.
function loadComponents() {
  const modules = new Map();
  const real = new Set(['src/components/SettingsTab.jsx', 'src/components/ModelTooltip.jsx',
    'src/components/ModelCapabilityIcons.jsx', 'src/hooks/useAgentMemory.js',
    'src/utils/models.js', 'src/utils/modelContextWindow.mjs', 'src/constants/pricingDisplay.js', 'src/utils/backdropDismiss.js']);
  function load(file) {
    const relative = path.relative(rootDir, file);
    if (!real.has(relative)) return relative === 'src/lib/localSettings.js'
      ? { CLEARABLE_NAMESPACES: [] } : { __esModule: true, default: () => null };
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} }; modules.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }], ['@babel/preset-react', { runtime: 'classic' }]],
    }).code;
    vm.runInNewContext(code, { module, exports: module.exports, window, document, crypto: globalThis.crypto, console, setTimeout, clearTimeout,
      require: name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name),
    }, { filename: file });
    return module.exports;
  }
  return load(path.join(rootDir, 'src/components/SettingsTab.jsx')).default;
}

test('timestamp provenance uses only exact-owner queried_at, local time and explicit fallback', async () => {
  const { modelContextWindow, formatContextQueryTime } = await import('../src/utils/modelContextWindow.mjs');
  const now = new Date(2026, 10, 12, 20);
  const seconds = new Date(2026, 10, 12, 16, 44).getTime() / 1000;
  assert.equal(formatContextQueryTime(seconds, now), '11-12 16:44');
  assert.equal(formatContextQueryTime(new Date(2025, 0, 2, 3, 4).getTime() / 1000, now), '25-01-02 03:04');
  for (const bad of [undefined, null, '', '123', NaN, Infinity, -1, 0, 1e20]) assert.equal(formatContextQueryTime(bad, now), '时间未记录');
  const config = { siwc: { models_at: seconds }, model_context_window_info: {
    'owner:siwc/gpt': { tokens: 272000, source: 'provider', is_fallback: false, queried_at: seconds },
    'other:siwc/gpt': { tokens: 272000, source: 'provider', is_fallback: false },
  } };
  assert.equal(modelContextWindow(config, 'owner:siwc/gpt', now).tooltip, '上下文窗口 272,000 tokens\n官方查询 · 11-12 16:44');
  assert.equal(modelContextWindow(config, 'other:siwc/gpt', now).tooltip, '上下文窗口 272,000 tokens\n官方查询 · 时间未记录');
  assert.equal(modelContextWindow(config, 'unknown:siwc/gpt', now).tooltip, '上下文窗口 200,000 tokens\n估算 · 默认估计');
  for (const [source, fallback, label] of [['manual', true, '估算 · 本地配置表'], ['default', true, '估算 · 默认估计'], ['litellm', true, '估算 · LiteLLM资料'], ['admin', false, '管理员设置'], ['node', false, '节点上报']]) {
    const result = modelContextWindow({ model_context_window_info: { m: { tokens: 1000000, source, is_fallback: fallback, queried_at: seconds } } }, 'm', now);
    assert.equal(result.tooltip, `上下文窗口 1,000,000 tokens\n${label}`);
    assert.equal(result.fallback, fallback);
  }
});

test('platform query keeps fallback tokens and per-model query time; unknown sources stay conservative', async () => {
  const { modelContextWindow } = await import('../src/utils/modelContextWindow.mjs');
  const now = new Date(2026, 10, 13, 20);
  for (const [queried_at, expected] of [
    [new Date(2026, 10, 12, 16, 44).getTime() / 1000, '11-12 16:44'],
    [new Date(2025, 0, 2, 3, 4).getTime() / 1000, '25-01-02 03:04'],
    [undefined, '时间未记录'], [NaN, '时间未记录'],
  ]) {
    const config = { model_context_window_info: { 'owner:siwc/gpt': {
      tokens: 272000, source: 'platform_query', is_fallback: true, queried_at,
    } }, model_context_windows: { 'owner:siwc/gpt': 200000 } };
    const result = modelContextWindow(config, 'owner:siwc/gpt', now);
    assert.equal(result.tokens, 272000);
    assert.equal(result.text, '272K');
    assert.equal(result.fallback, true);
    assert.equal(result.tooltip, `上下文窗口 272,000 tokens\n平台查询（供应商目录） · ${expected}`);
    assert.doesNotMatch(result.tooltip, /官方查询/);
    assert.equal(modelContextWindow(config, 'other:siwc/gpt', now).tokens, 200000);
  }
  for (const source of ['future_source', 'toString', '__proto__']) {
    const config = { model_context_window_info: { m: { tokens: 1000000, source, is_fallback: false } } };
    assert.equal(modelContextWindow(config, 'm', now).tooltip, '上下文窗口 200,000 tokens\n估算 · 默认估计');
    config.model_context_windows = { m: 32768 };
    assert.equal(modelContextWindow(config, 'm', now).tokens, 32768);
    assert.equal(modelContextWindow(config, 'm', now).fallback, true);
  }
});

test('full Settings DOM: portal hover/focus/leave, aria, themes and viewport clamping', async () => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main id="root"></main></body></html>', { pretendToBeVisual: true, url: 'http://localhost/' });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.getElementById('root'));
  try {
    Object.defineProperty(window, 'innerWidth', { value: 320, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 200, configurable: true });
    let anchorRect = { left: 1, top: 1, bottom: 17, width: 30, height: 16 };
    // jsdom has no layout engine: supply measurements, exercise production positioning in DOM.
    window.HTMLElement.prototype.getBoundingClientRect = function () {
      return this.classList.contains('desktop-capability-tooltip') ? { width: 240, height: 44 } : anchorRect;
    };
    const style = document.createElement('style');
    style.textContent = fs.readFileSync(path.join(rootDir, 'src/components/ModelCapabilityIcons.css'), 'utf8');
    document.head.append(style);
    const theme = document.createElement('style');
    theme.textContent = fs.readFileSync(path.join(rootDir, 'src/theme-desktop.css'), 'utf8');
    document.head.append(theme);
    const Settings = loadComponents();
    const props = { activeSection: 'models', coreApi: {}, runtimeInfoStore: { subscribe: () => () => {}, getSnapshot: () => null },
      allowlistSelectedIds: [], allowlistProviderKeys: [], allowlistProvidersExpanded: { siwc: true },
      modelConfigForSettings: { siwc: { connected: true }, all_models: { GPT: 'owner:siwc/gpt' },
        model_context_window_info: { 'owner:siwc/gpt': { tokens: 272000, source: 'provider', is_fallback: false } } },
    };
    await act(async () => root.render(React.createElement(Settings, props)));
    const number = document.querySelector('.allowlist-context-window');
    assert.equal(number.textContent, '272K');
    const row = number.closest('.allowlist-checkbox-row');
    assert.deepEqual(Array.from(row.children, el => el.className), ['allowlist-checkbox-wrap', 'allowlist-checkbox-label', 'allowlist-model-details']);
    const details = number.closest('.allowlist-model-details');
    assert.deepEqual(Array.from(details.children, el => el.className), ['allowlist-price-wrap', 'allowlist-model-capabilities']);
    assert.equal(details.querySelector('.allowlist-price-wrap').textContent, '', 'no price leaves the other details in their right-hand group');
    assert.equal(number.nextElementSibling.classList.contains('desktop-capability-row'), true);
    assert.equal(number.tabIndex, 0);
    assert.equal(number.hasAttribute('title'), false);
    assert.equal(number.getAttribute('aria-label'), '上下文窗口 272K');
    const hover = el => act(() => el.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })));
    const leave = el => act(() => el.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })));
    for (const mode of ['light', 'dark']) {
      document.documentElement.dataset.theme = mode;
      await hover(number);
      const tip = document.querySelector('[role="tooltip"]');
      assert.equal(tip.parentNode, document.body);
      assert.equal(tip.textContent, '上下文窗口 272,000 tokens\n官方查询 · 时间未记录');
      assert.equal(number.getAttribute('aria-describedby'), tip.id);
      const css = window.getComputedStyle(tip);
      assert.equal(css.position, 'fixed');
      // jsdom does not resolve CSS variables in background shorthand; check CSSOM + real theme variables.
      const rule = Array.from(style.sheet.cssRules).find(rule => rule.selectorText === '.desktop-capability-tooltip');
      assert.equal(rule.style.getPropertyValue('background'), 'var(--dt-raised, #fff)');
      assert.equal(rule.style.getPropertyValue('color'), 'var(--dt-text, #262626)');
      assert.equal(window.getComputedStyle(document.documentElement).getPropertyValue('--dt-raised').trim(), mode === 'light' ? '' : '#1e1e1e');
      assert.ok(parseFloat(tip.style.left) >= 8);
      assert.ok(parseFloat(tip.style.top) >= anchorRect.bottom + 6);
      await leave(number);
      assert.equal(document.querySelector('[role="tooltip"]'), null);
    }
    await act(() => number.focus());
    assert.ok(document.querySelector('[role="tooltip"]'));
    anchorRect = { left: 300, top: 180, bottom: 196, width: 20, height: 16 };
    await act(() => window.dispatchEvent(new window.Event('resize')));
    let tip = document.querySelector('[role="tooltip"]');
    assert.ok(parseFloat(tip.style.left) + 240 <= 312);
    assert.ok(parseFloat(tip.style.top) + 44 <= 192);
    await act(() => number.blur());
    assert.equal(document.querySelector('[role="tooltip"]'), null);
    assert.equal(number.hasAttribute('aria-describedby'), false);
    const icon = document.querySelector('.desktop-capability-wrap');
    await hover(icon);
    assert.equal(document.querySelector('[role="tooltip"]').className, 'desktop-capability-tooltip');
    await leave(icon);
    await act(() => number.focus());
    await act(() => number.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(document.querySelector('[role="tooltip"]'), null);
    await hover(number);
    for (const [source, fallback, description] of [['platform_query', true, '平台查询（供应商目录） · 时间未记录'], ['manual', true, '估算 · 本地配置表'], ['admin', false, '管理员设置'], ['node', false, '节点上报']]) {
      const next = { ...props, modelConfigForSettings: { ...props.modelConfigForSettings,
        model_price_reference: { 'siwc/gpt': { input: 2, output: 10 } },
        model_context_window_info: { 'owner:siwc/gpt': { tokens: 1000000, source, is_fallback: fallback } } } };
      await act(() => root.render(React.createElement(Settings, next)));
      const updated = document.querySelector('.allowlist-context-window');
      assert.equal(updated.classList.contains('is-fallback'), fallback);
      assert.equal(updated.textContent, '1M');
      assert.match(updated.closest('.allowlist-model-details').firstElementChild.textContent, /入 \$2 · 出 \$10/);
      assert.equal(updated.hasAttribute('title'), false);
      assert.equal(document.querySelector('[role="tooltip"]').textContent, `上下文窗口 1,000,000 tokens\n${description}`);
    }
    await act(() => root.unmount());
    assert.equal(document.querySelector('[role="tooltip"]'), null);
  } finally {
    await act(() => root.unmount());
    dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});
