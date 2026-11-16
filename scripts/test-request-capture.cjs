const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const { JSDOM } = require('jsdom');
const base = path.resolve(__dirname, '..');

test('conversation ⋯ menu: authenticated contract, authoritative states, errors and cross-conversation races', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.css')) return {};
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'automatic' }]] }).code;
    vm.runInNewContext(code, { module, exports: module.exports, window, document, console, AbortSignal,
      setTimeout, clearTimeout, setInterval, clearInterval,
      require: name => {
        // Unrelated preview/editor integration; actual desktop auth wrapper is loaded below.
        if (/flowdoc-editor-core|localSettings|deviceAttribution/.test(name)) return {};
        return name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name);
      },
    }, { filename: file });
    return module.exports;
  }
  const Header = load(path.join(base, 'src/components/ConversationHeaderMenu.jsx')).default;
  const { setDesktopApiContext } = load(path.join(base, 'src/lib/clientCompat.js'));
  const { captureStatusText } = load(path.join(base, 'src/lib/requestCapture.js'));
  setDesktopApiContext({ base: 'https://capture.test/', headers: { Authorization: 'Bearer test', 'X-Flops-Device-Id': 'test-device' } });
  const calls = [];
  let reply = async () => ({ enabled: false });
  window.fetch = async (url, init) => {
    calls.push({ url, init });
    const result = await reply(url, init);
    return { ok: !result.httpError, status: result.httpError || 200, json: async () => result };
  };
  const root = createRoot(document.getElementById('root'));
  const render = (id, encrypted = true) => act(() => root.render(React.createElement(Header, { conversation: { id, encrypted } })));
  const trigger = () => document.querySelector('[aria-label="当前对话选项"]');
  const more = () => document.querySelector('.conv-header-menu-more');
  const item = () => document.querySelector('[data-request-capture]');
  const click = element => act(() => element.click());
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  try {
    await render('a/b');
    assert.equal(calls.length, 0, 'closed menu does not fetch');
    await click(trigger());
    assert.equal(item(), null, 'capture stays out of main menu');
    assert.equal(calls.length, 0);
    await click(more());
    assert.equal(item().getAttribute('aria-checked'), 'false');
    assert.equal(calls[0].url, 'https://capture.test/api/conversations/a%2Fb/request-capture');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test');
    assert.equal(calls[0].init.headers['X-Flops-Device-Id'], 'test-device');
    assert.doesNotMatch(document.body.textContent, /原文加密保存|MiB|LiteLLM|到期时间/);
    assert.equal(document.querySelector('.conv-header-menu-capture-feedback'), null);

    let finish;
    reply = () => new Promise(resolve => { finish = resolve; });
    await click(item());
    assert.equal((item().getAttribute('aria-disabled') === 'true'), true);
    assert.equal(item().textContent.trim(), '请求原文记录');
    assert.ok(item().querySelector('.conv-header-menu-capture-loading'));
    assert.equal(item().querySelector('.startup-toggle'), null);
    await click(item());
    assert.equal(calls.filter(c => c.init.method === 'POST').length, 1);
    assert.match(calls.at(-1).url, /\/start$/);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { seconds: 86400, max_requests: 200, max_bytes: 134217728 });
    await click(trigger());
    await click(trigger());
    await click(more());
    assert.equal((item().getAttribute('aria-disabled') === 'true'), true, 'reopened menu waits for mutation');
    reply = async () => ({ enabled: true, expires_at: 2000000000, recorded: 1, stored_bytes: 1024, max_requests: 200, max_bytes: 134217728 });
    await act(async () => finish({ enabled: true }));
    await settle();
    assert.equal(item().getAttribute('aria-checked'), 'true');
    assert.doesNotMatch(document.body.textContent, /到期时间|MiB/);
    reply = async () => ({ enabled: false, last_reason: 'disabled' });
    await click(item());
    assert.match(calls.at(-1).url, /\/stop$/);
    assert.equal(calls.at(-1).init.body, undefined);
    assert.equal(item().getAttribute('aria-checked'), 'false');

    for (const [httpError, text] of [[401, '登录已失效'], [403, '没有操作权限'], [404, '无权访问'], [409, '无法开启记录'], [503, '存储暂不可用']]) {
      reply = async () => ({ httpError, detail: 'backend detail' });
      await click(item());
      assert.match(document.body.textContent, /状态未知/);
      assert.ok(document.querySelector('[role="status"]').title.includes(text));
      assert.match(document.querySelector('[role="status"]').title, /backend detail/);
      assert.equal(item().getAttribute('aria-checked'), 'mixed');
    }
    reply = async () => ({ unexpected: true });
    await click(item());
    assert.match(document.querySelector('[role="status"]').title, /响应无效/);
    reply = async () => { throw new Error('network lost'); };
    await click(item());
    assert.match(document.body.textContent, /状态未知/);
    assert.match(document.querySelector('[role="status"]').title, /network lost/);

    reply = () => new Promise(resolve => { finish = resolve; });
    await click(item());
    reply = async () => ({ enabled: false });
    await render('other');
    assert.equal(item().getAttribute('aria-checked'), 'false');
    await act(async () => finish({ enabled: true }));
    assert.equal(item().getAttribute('aria-checked'), 'false', 'late previous conversation response ignored');
    assert.match(calls.at(-1).url, /\/other\/request-capture$/);
    await render('plain', false);
    assert.equal((item().getAttribute('aria-disabled') === 'true'), false, 'plain conversations can explicitly enable capture without keys');
    assert.doesNotMatch(document.body.textContent, /仅加密对话|原文加密保存|已开启加密原文/);
    assert.equal(item().title, '请求原文以明文存入独立诊断库');
    const beforeStart = calls.length;
    assert.equal(calls.at(-1).init.method, 'GET', 'switching conversation only reads status');
    reply = async () => ({ enabled: true });
    await click(item());
    assert.equal(calls.length, beforeStart + 1);
    assert.match(calls.at(-1).url, /\/plain\/request-capture\/start$/);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { seconds: 86400, max_requests: 200, max_bytes: 134217728 });
    assert.equal(item().getAttribute('aria-checked'), 'true');
    reply = async () => ({ enabled: false });
    await click(item());
    assert.match(calls.at(-1).url, /\/plain\/request-capture\/stop$/);
    assert.match(captureStatusText({ enabled: false, expires_at: 1 }), /已到期/);
    assert.match(captureStatusText({ enabled: false, recorded: 200, max_requests: 200 }), /次数额度/);
    assert.match(captureStatusText({ enabled: false, last_reason: 'capacity' }), /容量额度/);
    assert.equal(window.localStorage.length, 0);
    await act(() => document.querySelector('[aria-label="更多对话选项"]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(more().getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, more());
    assert.ok(document.querySelector('.conv-header-menu-dropdown'), 'Escape leaves main menu open');
    await act(() => more().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    assert.equal(more().getAttribute('aria-expanded'), 'true');
    await click(trigger());
    await click(trigger());
    await act(() => more().dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })));
    assert.equal(more().getAttribute('aria-expanded'), 'true', 'hover opens submenu');
    await act(() => more().dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
    assert.equal(more().getAttribute('aria-expanded'), 'false', 'pointer leaving closes submenu');
  } finally {
    await act(() => root.unmount());
    dom.window.close();
    delete global.window; delete global.document; delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});
