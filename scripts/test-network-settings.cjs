const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const babel = require('@babel/core'), React = require('react');
const { JSDOM } = require('jsdom');
const { createRoot } = require('react-dom/client');

test('network UI saves then confirms restart, handles later and failures', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  let state = { saved: false, gui_effective: false, core_effective: false }, calls = [], fail = false, restarts = 0;
  window.flopsCore = {
    networkGet: async () => state,
    networkSet: async value => { calls.push(value); if (fail) throw Error('fixture write failure'); return (state = { ...state, saved: value }); },
    networkRestart: async () => { restarts++; throw Error('Core stop failed'); },
  };
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.css')) return {};
    if (cache.has(file)) return cache.get(file).exports;
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'automatic' }]] }).code;
    const m = { exports: {} }; cache.set(file, m);
    vm.runInNewContext(code, { module: m, exports: m.exports,
      require: name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name),
      window, document, console, setTimeout, clearTimeout });
    return m.exports;
  }
  const moduleValue = { exports: load(path.resolve(__dirname, '../src/components/NetworkSettings.jsx')) };
  const click = text => React.act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === text).click());
  const root = createRoot(document.getElementById('root'));
  try {
    await React.act(async () => root.render(React.createElement(moduleValue.exports.default)));
    assert.match(document.body.textContent, /已保存：关闭；GUI：关闭；Core：关闭/);
    await React.act(async () => document.querySelector('input').click());
    assert.deepEqual(calls, [true]);
    assert.match(document.body.textContent, /已保存：开启；GUI：关闭；Core：关闭/);
    assert.match(document.body.textContent, /等待重启/);
    assert.match(document.body.textContent, /需要重启才能生效/);
    assert.equal(restarts, 0);
    await click('稍后');
    assert.equal(document.querySelector('.confirm-dialog-overlay'), null);
    fail = true;
    await React.act(async () => document.querySelector('input').click());
    assert.match(document.querySelector('[role=alert]').textContent, /fixture write failure/);
    assert.equal(document.querySelector('input').checked, true);
    assert.equal(document.querySelector('.confirm-dialog-overlay'), null);
    fail = false;
    await React.act(async () => document.querySelector('input').click());
    assert.equal(document.querySelector('input').checked, false);
    assert.match(document.body.textContent, /需要重启才能生效/);
    await click('立即重启');
    assert.equal(restarts, 1);
    assert.match(document.querySelector('.confirm-dialog-message').textContent, /Core stop failed/);
    await click('稍后');
    state = { ...state, error: 'Core unavailable' };
    await React.act(async () => document.querySelector('button').click());
    assert.equal(document.querySelector('input').disabled, true);
    assert.deepEqual(calls, [true, false, false]);
  } finally {
    await React.act(async () => root.unmount()); dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});
