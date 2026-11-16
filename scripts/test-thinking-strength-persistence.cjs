// Run: node --test scripts/test-thinking-strength-persistence.cjs
// Real React hook -> preload -> main settings -> temporary disk -> fresh preload/hook.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const babel = require('@babel/core');
const React = require('react');
const { renderToString } = require('react-dom/server');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
function environment(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-thinking-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mainRequire = createRequire(path.join(root, 'main/settings.js'));
  const main = { exports: {} };
  vm.runInNewContext(read('main/settings.js'), {
    module: main, require: name => name === 'electron' ? { app: { getPath: () => dir } } : mainRequire(name),
  });
  const settings = main.exports;
  settings.writeLocalSettings({ 'unrelated.preference': 'preserve' });
  const preload = read('bridge/preload.js');
  const start = preload.indexOf('(() => {', preload.indexOf('// ── window.localSettings'));
  const end = preload.indexOf('\n})();', start) + '\n})();'.length;
  assert.ok(start > 0 && end > start);
  const ipc = read('main/ipcHandlers.js');
  const a = ipc.indexOf('  ipcMain.on("localSettings:set",');
  const b = ipc.indexOf('\n  });', a) + '\n  });'.length;
  let onSet;
  vm.runInNewContext(ipc.slice(a, b), {
    settings, broadcastLocalSettings() {}, ipcMain: { on: (_channel, fn) => { onSet = fn; } },
  });
  let writes = 0;
  function renderer() {
    let facade;
    const timers = new Map();
    let nextTimer = 0;
    vm.runInNewContext(preload.slice(start, end), {
      ipcRenderer: {
        sendSync(channel) { assert.equal(channel, 'localSettings:hydrate'); return settings.readLocalSettings(); },
        send(channel, patch) { assert.equal(channel, 'localSettings:set'); writes++; onSet({ sender: { id: 1 } }, patch); },
        on() {},
      },
      contextBridge: { exposeInMainWorld: (_name, value) => { facade = value; } },
      setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
      clearTimeout(id) { timers.delete(id); },
    });
    const hook = { exports: {} };
    const compiled = babel.transformSync(read('src/hooks/useThinkingStrength.js'), {
      babelrc: false, configFile: false, presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    }).code;
    vm.runInNewContext(compiled, { module: hook, exports: hook.exports, require, window: { localSettings: facade } });
    function render(props) {
      let output;
      function Probe() { output = hook.exports.useThinkingStrength(props); return null; }
      renderToString(React.createElement(Probe));
      return output;
    }
    return { render, timers };
  }
  return { renderer, settings, writes: () => writes };
}
const session = { user_id: 'test-user', server_base_url: 'https://test.invalid/' };
const options = ['low', 'medium', 'high', 'xhigh', 'max'];
const props = { session, conversationId: 'test-conversation', model: 'test-owner:test-model', options };
for (const strength of ['xhigh', 'max']) test(`${strength}: selection -> immediate reload -> persisted`, t => {
  const env = environment(t);
  let renderer = env.renderer();
  assert.equal(renderer.render(props)[0], 'medium');
  renderer.render(props)[1](strength);
  assert.equal(env.writes(), 1);
  assert.equal(renderer.timers.size, 0, 'flush before debounce fires');
  renderer = env.renderer(); // Discard renderer state and hydrate from real temporary disk.
  assert.equal(renderer.render({ ...props, options: undefined })[0], strength);
  assert.equal(renderer.render(props)[0], strength);
  assert.equal(env.settings.readLocalSettings()['unrelated.preference'], 'preserve');
});
test('unselected keeps original defaults without writing', t => {
  const env = environment(t), { render } = env.renderer();
  assert.equal(render({ ...props, options: undefined })[0], null);
  assert.equal(render(props)[0], 'medium');
  assert.equal(render({ ...props, options: ['adaptive', ...options] })[0], 'adaptive');
  assert.equal(render({ ...props, options: [] })[0], null);
  assert.equal(env.writes(), 0);
});
test('unsupported falls back; missing/temporarily empty catalogue preserves explicit choice', t => {
  const env = environment(t);
  env.renderer().render(props)[1]('max');
  const { render } = env.renderer();
  assert.equal(render({ ...props, options: ['low', 'medium', 'high'] })[0], 'medium');
  assert.equal(render({ ...props, options: [] })[0], null, 'explicit empty entry means unsupported');
  assert.equal(render({ ...props, options: undefined })[0], 'max', 'missing entry means unknown');
  assert.equal(render(props)[0], 'max');
  render({ ...props, options: undefined })[1]('medium');
  assert.equal(env.writes(), 1);
});
test('conversation, full model, user and server isolation across reload', t => {
  const env = environment(t);
  env.renderer().render(props)[1]('xhigh');
  for (const variant of [
    { ...props, conversationId: 'other-conversation' },
    { ...props, model: 'other-owner:test-model' },
    { ...props, session: { ...session, user_id: 'other-user' } },
    { ...props, session: { ...session, server_base_url: 'https://other.invalid' } },
  ]) {
    assert.equal(env.renderer().render(variant)[0], 'medium');
    env.renderer().render(variant)[1]('high');
    assert.equal(env.renderer().render(props)[0], 'xhigh');
    assert.equal(env.renderer().render(variant)[0], 'high');
  }
  assert.equal(env.renderer().render({ ...props, model: 'unsupported-model', options: ['low', 'medium'] })[0], 'medium');
  assert.equal(env.renderer().render(props)[0], 'xhigh');
});
test('missing identity and welcome do not persist globally', t => {
  const env = environment(t);
  for (const patch of [{ session: null }, { conversationId: '' }, { model: '' }]) {
    env.renderer().render({ ...props, ...patch })[1]('max');
  }
  assert.equal(env.writes(), 0);
  assert.equal(env.renderer().render(props)[0], 'medium');
});
test('both actual pickers and requests use the persisted hook value', () => {
  const source = read('src/components/ChatConversationPanel.jsx');
  const ast = babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } });
  let pickers = 0, hook = false;
  babel.traverse(ast, {
    VariableDeclarator(p) {
      if (p.node.init?.callee?.name !== 'useThinkingStrength') return;
      hook = true;
      assert.deepEqual(p.node.id.elements.map(n => n.name), ['thinkingStrength', 'setThinkingStrength', 'adoptThinkingStrength']);
      assert.match(source.slice(p.node.start, p.node.end), /conversationId: panelId/);
      assert.match(source.slice(p.node.start, p.node.end), /options: modelThinkingStrengths\?\.\[marketIdOf\(selectedModel\)\]/);
    },
    JSXOpeningElement(p) {
      if (p.node.name.name !== 'ThinkingStrengthPicker') return;
      pickers++;
      const attrs = Object.fromEntries(p.node.attributes.map(a => [a.name.name, a.value?.expression?.name]));
      assert.equal(attrs.value, 'thinkingStrength');
      assert.equal(attrs.onChange, 'setThinkingStrength');
    },
  });
  assert.equal(hook, true);
  assert.equal(pickers, 2);
  assert.match(source, /thinking_strength: thinkingStrength/);
});

test('welcome explicit selection is adopted only by its newly assigned conversation', t => {
  const env = environment(t);
  const welcome = env.renderer().render({ ...props, conversationId: '' });
  welcome[1]('max');
  assert.equal(env.writes(), 0);
  welcome[2]('new-conversation');
  assert.equal(env.renderer().render({ ...props, conversationId: 'new-conversation' })[0], 'max');
  assert.equal(env.renderer().render(props)[0], 'medium');
  const unselected = env.renderer().render({ ...props, conversationId: '' });
  unselected[2]('unselected-conversation');
  assert.equal(env.writes(), 1, 'adoption never persists a default');
  assert.match(read('src/components/ChatConversationPanel.jsx'), /adoptThinkingStrength\(cidFromEvent\);/);
});
