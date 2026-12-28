const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const babel = require('@babel/core'), React = require('react');
const { act } = React, { createRoot } = require('react-dom/client');
const { JSDOM } = require('jsdom');
const base = path.resolve(__dirname, '..');
const subscription = (patch = {}) => ({ provider: 'codex', label: 'Codex', status: 'ok', stale: false,
  queried_at: 1794620000, windows: [{ kind: 'weekly', window_seconds: 604800, remaining_percent: 98, used_percent: 2, resets_at: 1794800000 }], ...patch });

test('actual global tabs + ring + polling hook: position, remaining/unknown, tooltip, isolation and lifecycle', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/', pretendToBeVisual: true });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  let now = 1000000, visible = true, nextId = 1;
  Object.defineProperty(document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' });
  const intervals = new Map(), timeouts = new Map();
  window.setInterval = fn => { const id = nextId++; intervals.set(id, fn); return id; };
  window.clearInterval = id => intervals.delete(id);
  window.setTimeout = fn => { const id = nextId++; timeouts.set(id, fn); return id; };
  window.clearTimeout = id => timeouts.delete(id);
  let result = { subscriptions: [subscription()] }, status = 200, deferred = false;
  const requests = [], pending = [];
  const fetchImpl = (url, options) => {
    requests.push({ url, options });
    const response = { ok: status === 200, status, json: async () => result };
    return deferred ? new Promise(resolve => pending.push(resolve)) : Promise.resolve(response);
  };
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.css')) return {};
    if (file.endsWith('.png')) return { __esModule: true, default: 'data:image/png;base64,' + fs.readFileSync(file).toString('base64') };
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'automatic' }]] }).code;
    class Clock extends Date { static now() { return now; } }
    vm.runInNewContext(code, { module, exports: module.exports, window, document, AbortController, Date: Clock, fetch: fetchImpl,
      require: name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name) });
    return module.exports;
  }
  const Ring = load(path.join(base, 'src/components/SubscriptionUsageRing.jsx')).default;
  const UpdateIndicator = load(path.join(base, 'src/components/DesktopUpdateCapsuleIndicator.jsx')).default;
  const source = fs.readFileSync(path.join(base, 'src/index.js'), 'utf8');
  let tabs;
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } }), {
    JSXElement(p) { if (p.node.openingElement.attributes.some(a => a.name?.name === 'className' && a.value?.value === 'main-mode-bar')) tabs = source.slice(p.node.start, p.node.end); },
  });
  assert.ok(tabs);
  let session = { user_id: 'one', server_base_url: 'https://one.invalid', device_id: 'device-one' }, key = null;
  const compiled = babel.transformSync(`function Tabs({session,modelContextConfig}) {return (${tabs});}`, {
    babelrc: false, configFile: false, presets: [['@babel/preset-react', { runtime: 'classic' }]],
  }).code;
  const auth = s => ({ 'X-Flops-Device-Id': s.device_id, 'test-user': s.user_id });
  const Tabs = vm.runInNewContext(compiled + '\nTabs', {
    React,
    SubscriptionUsageRing: Ring,
    DesktopUpdateCapsuleIndicator: UpdateIndicator,
    desktopUpdateState: { status: 'idle' },
    handleQuitAndInstall() {},
    handleCheckForUpdates() {},
    buildAuthHeaders: auth,
    selectMainTab() {},
    activeTab: 'chat',
  });
  const root = createRoot(document.getElementById('root'));
  const render = () => act(async () => { root.render(React.createElement(Tabs, { session, modelContextConfig: key })); });
  const refresh = async () => { key = {}; await render(); };
  const ring = () => document.querySelector('.subscription-usage-ring');
  const arc = () => document.querySelector('.subscription-usage-remaining');
  try {
    await render(); assert.equal(requests.length, 1);
    const capsule = document.querySelector('.tabs');
    assert.equal(capsule.contains(ring()), true);
    assert.equal(ring().previousElementSibling.textContent.trim(), '设置');
    assert.deepEqual([...capsule.querySelectorAll('button')].map(n => n.textContent.trim()), ['Chat', '设置']);
    assert.equal(ring().parentElement, capsule);
    assert.equal(capsule.lastElementChild, ring());
    assert.match(ring().getAttribute('aria-label'), /本周剩余 98%/);
    assert.equal(requests[0].options.headers['X-Flops-Device-Id'], 'device-one');
    const [a, b] = arc().getAttribute('stroke-dasharray').split(' ').map(Number); assert.equal(Math.round(a / b * 100), 98);
    await act(() => ring().focus()); assert.match(document.querySelector('[role=tooltip]').textContent, /重置.*\n查询时间/s);
    await act(() => ring().blur()); assert.equal(document.querySelector('[role=tooltip]'), null);
    await refresh(); assert.equal(requests.length, 1, 'initial catalogue arrival does not duplicate initial usage fetch');
    result = { subscriptions: [subscription({ windows: [
      { kind: 'primary', window_seconds: 18000, remaining_percent: 1 },
      { kind: 'weekly', window_seconds: 604800, remaining_percent: 100, used_percent: 0 },
    ] })] }; await refresh();
    const [full, circumference] = arc().getAttribute('stroke-dasharray').split(' ').map(Number);
    assert.equal(full, circumference); assert.match(ring().getAttribute('aria-label'), /剩余 100%/);
    result = { subscriptions: [subscription({ windows: [{ kind: 'weekly', remaining_percent: 0 }] })] }; await refresh();
    assert.match(ring().getAttribute('aria-label'), /剩余 0%/); assert.match(arc().getAttribute('stroke-dasharray'), /^0 /);
    for (const patch of [
      { status: 'unknown' }, { windows: [{ kind: 'secondary', window_seconds: 18000, remaining_percent: 98 }] },
      { windows: [{ kind: 'weekly', remaining_percent: null }] },
    ]) {
      result = { subscriptions: [subscription(patch)] }; await refresh(); assert.match(ring().getAttribute('aria-label'), /剩余 未知/); assert.equal(arc(), null);
    }
    result = { subscriptions: [subscription({ stale: true })] }; await refresh(); assert.match(ring().getAttribute('aria-label'), /缓存已过期/);
    status = 500; await refresh(); assert.match(ring().getAttribute('aria-label'), /查询失败/); assert.equal(arc(), null);
    status = 404; await refresh(); assert.equal(ring(), null);
    status = 200; result = { subscriptions: [] }; await refresh(); assert.equal(ring(), null);
    result = { subscriptions: [subscription()] };
    deferred = true; await refresh(); const oldRequest = requests.at(-1);
    session = { ...session, user_id: 'two' }; await render(); assert.equal(ring(), null); assert.equal(oldRequest.options.signal.aborted, true);
    await act(async () => pending.shift()({ ok: true, status: 200, json: async () => result })); assert.equal(ring(), null, 'old account result discarded');
    await act(async () => pending.shift()({ ok: true, status: 200, json: async () => result })); assert.ok(ring());
    await refresh(); const oldServer = requests.at(-1);
    session = { ...session, server_base_url: 'https://two.invalid' }; await render(); assert.equal(oldServer.options.signal.aborted, true); assert.equal(ring(), null);
    await act(async () => pending.shift()({ ok: true, status: 200, json: async () => result })); assert.equal(ring(), null);
    await act(async () => pending.shift()({ ok: true, status: 200, json: async () => result })); assert.ok(ring());
    assert.match(requests.at(-1).url, /^https:\/\/two.invalid\/api\/user\/subscription-usage$/);
    deferred = false;
    let count = requests.length;
    await act(async () => window.dispatchEvent(new window.Event('focus'))); assert.equal(requests.length, count);
    now += 60001;
    await act(async () => window.dispatchEvent(new window.Event('focus'))); assert.equal(requests.length, ++count);
    visible = false; now += 300000;
    await act(async () => { for (const fn of intervals.values()) fn(); }); assert.equal(requests.length, count);
    visible = true;
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange'))); assert.equal(requests.length, ++count);
    now += 300000;
    await act(async () => { for (const fn of intervals.values()) fn(); }); assert.equal(requests.length, ++count);
    session = null; await render(); assert.equal(ring(), null); assert.equal(intervals.size, 0); assert.equal(timeouts.size, 0);
    await act(async () => window.dispatchEvent(new window.Event('focus'))); assert.equal(requests.length, count);
    session = { user_id: 'three', server_base_url: 'https://one.invalid' }; deferred = true; await render();
    await act(() => root.unmount()); assert.equal(requests.at(-1).options.signal.aborted, true); assert.equal(timeouts.size, 0); assert.equal(intervals.size, 0);
  } finally {
    await act(() => root.unmount()); dom.window.close(); global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});

test('existing auth builder accepts explicit current account and preserves device/client headers', () => {
  const source = fs.readFileSync(path.join(base, 'src/flowtaskCoreInit.js'), 'utf8');
  let expression;
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false }), {
    VariableDeclarator(p) { if (p.node.id.name === 'buildAuthHeaders') expression = source.slice(p.node.init.start, p.node.init.end); },
  });
  const headers = vm.runInNewContext(`(${expression})`, { _session: { access_token: 'old-test', device_id: 'old-device' }, getClientInstanceId: () => 'test-client' });
  assert.equal(headers().Authorization, 'Bearer old-test');
  const current = headers({ access_token: 'new-test', device_id: 'new-device' });
  assert.equal(current.Authorization, 'Bearer new-test');
  assert.equal(current['X-Flops-Device-Id'], 'new-device');
  assert.equal(current['X-Client-Instance-Id'], 'test-client');
});
