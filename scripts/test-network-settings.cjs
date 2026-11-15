const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const babel = require('@babel/core'), React = require('react');
const { JSDOM } = require('jsdom');
const { createRoot } = require('react-dom/client');

test('network UI saves once, reports generations and errors, never restarts', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  let state = { saved: false, gui_effective: false, core_effective: false }, calls = [], fail = false;
  window.flopsCore = {
    networkGet: async () => state,
    networkSet: async value => { calls.push(value); if (fail) throw Error('fixture write failure'); return (state = { ...state, saved: value }); },
    runtimeRestart: () => { throw Error('must never restart'); },
  };
  const file = path.resolve(__dirname, '../src/components/NetworkSettings.jsx');
  const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'automatic' }]] }).code;
  const moduleValue = { exports: {} };
  vm.runInNewContext(code, { module: moduleValue, exports: moduleValue.exports, require, window, console });
  const root = createRoot(document.getElementById('root'));
  try {
    await React.act(async () => root.render(React.createElement(moduleValue.exports.default)));
    assert.match(document.body.textContent, /已保存：原有行为；GUI：原有行为；Core：原有行为/);
    await React.act(async () => document.querySelector('input').click());
    assert.deepEqual(calls, [true]);
    assert.match(document.body.textContent, /已保存：强制直连；GUI：原有行为；Core：原有行为/);
    assert.match(document.body.textContent, /等待重启/);
    fail = true;
    await React.act(async () => document.querySelector('input').click());
    assert.match(document.querySelector('[role=alert]').textContent, /fixture write failure/);
    assert.equal(document.querySelector('input').checked, true);
    state = { ...state, error: 'Core unavailable' };
    await React.act(async () => document.querySelector('button').click());
    assert.equal(document.querySelector('input').disabled, true);
    assert.deepEqual(calls, [true, false]);
  } finally {
    await React.act(async () => root.unmount()); dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});
