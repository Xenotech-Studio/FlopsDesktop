// Run: node --test scripts/test-speed-preference.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const babel = require('@babel/core');
const React = require('react');
const { renderToStaticMarkup, renderToString } = require('react-dom/server');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function compileModule(relPath, extraGlobals = {}, customRequire = null) {
  const mod = { exports: {} };
  const code = babel.transformSync(read(relPath), {
    babelrc: false,
    configFile: false,
    presets: [
      ['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }],
      ['@babel/preset-react', { runtime: 'automatic' }],
    ],
  }).code;
  const req = customRequire || createRequire(path.join(root, relPath));
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: req, ...extraGlobals });
  return mod.exports;
}

function environment(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-speed-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mainRequire = createRequire(path.join(root, 'main/settings.js'));
  const main = { exports: {} };
  vm.runInNewContext(read('main/settings.js'), {
    module: main,
    require: name => name === 'electron' ? { app: { getPath: () => dir } } : mainRequire(name),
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
    settings,
    broadcastLocalSettings() {},
    ipcMain: { on: (_channel, fn) => { onSet = fn; } },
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
    const hook = compileModule('src/hooks/useSpeedPreference.js', { window: { localSettings: facade } }, require);
    function render(props) {
      let output;
      function Probe() { output = hook.useSpeedPreference(props); return null; }
      renderToString(React.createElement(Probe));
      return output;
    }
    return { render, timers, hook, facade };
  }
  return { renderer, settings, writes: () => writes };
}

const session = { user_id: 'user-a', server_base_url: 'https://test.invalid/' };
const fullModel = 'owner-a:codex/gpt-5.4';
const baseProps = { session, conversationId: 'conv-1', model: fullModel, options: ['fast', 'ultrafast'] };

test('speedModesForModel uses exact full model ID and preserves missing vs unsupported distinction', () => {
  const mod = compileModule('src/hooks/useSpeedPreference.js', {}, require);
  assert.equal(mod.extractModelSpeedModes(null), null);
  assert.equal(mod.extractModelSpeedModes({}), null);
  assert.equal(mod.extractModelSpeedModes({ model_speed_modes: ['fast'] }), null);
  assert.equal(mod.speedModesForModel(null, fullModel), undefined);
  assert.equal(mod.speedModesForModel(undefined, fullModel), undefined);

  const map = {
    'owner-a:codex/gpt-5.4': ['ultrafast', 'fast', 'standard', 'bogus'],
    'codex/gpt-5.4': ['fast'],
    'owner-b:codex/gpt-5.4': ['ultrafast'],
  };
  assert.deepEqual(Array.from(mod.speedModesForModel(map, 'owner-a:codex/gpt-5.4')), ['fast', 'ultrafast']);
  assert.deepEqual(Array.from(mod.speedModesForModel(map, 'owner-c:codex/gpt-5.4')), [], 'never strips owner to match market_id');
  assert.deepEqual(Array.from(mod.speedModesForModel(map, 'toString')), [], 'ignores prototype properties');
});

for (const mode of ['fast', 'ultrafast']) {
  test(`${mode}: selection -> immediate flush -> reload -> restored only when catalog ready`, t => {
    const env = environment(t);
    let r = env.renderer();
    assert.equal(r.render(baseProps)[0], null, 'default is standard (null)');
    assert.equal(r.render(baseProps)[3], null);
    r.render(baseProps)[1](mode);
    assert.equal(env.writes(), 1);
    assert.equal(r.timers.size, 0, 'flushed before debounce');

    r = env.renderer();
    // While catalog is not yet loaded, NEVER send saved speed and NEVER show false fallback.
    const unloaded = r.render({ ...baseProps, options: undefined });
    assert.equal(unloaded[0], null);
    assert.equal(unloaded[3], null);

    // Once catalog loads and includes mode, persisted choice is restored.
    const loaded = r.render(baseProps);
    assert.equal(loaded[0], mode);
    assert.equal(loaded[3], null);

    // Explicitly resetting to standard removes persisted value and survives reload.
    loaded[1](null);
    assert.equal(env.writes(), 2);
    r = env.renderer();
    assert.equal(r.render(baseProps)[0], null);
    assert.equal(r.render(baseProps)[3], null);
    assert.equal(env.settings.readLocalSettings()['unrelated.preference'], 'preserve');
  });
}

test('invalidated tier falls back to standard with fallbackFrom hint; unsupported select ignored', t => {
  const env = environment(t);
  env.renderer().render(baseProps)[1]('ultrafast');
  const { render } = env.renderer();

  // Model downgraded to only fast: falls back to standard and reports fallbackFrom='ultrafast'.
  const partial = render({ ...baseProps, options: ['fast'] });
  assert.equal(partial[0], null);
  assert.equal(partial[3], 'ultrafast');

  // Model lost all speed tiers: still falls back to standard and reports fallbackFrom='ultrafast'.
  const empty = render({ ...baseProps, options: [] });
  assert.equal(empty[0], null);
  assert.equal(empty[3], 'ultrafast');

  // Selecting an unsupported mode or selecting before catalog loads does not write.
  render({ ...baseProps, options: ['fast'] })[1]('ultrafast');
  render({ ...baseProps, options: undefined })[1]('fast');
  assert.equal(env.writes(), 1);

  // Acknowledging fallback (selecting standard) clears stored key and fallback hint.
  render({ ...baseProps, options: ['fast'] })[1](null);
  assert.equal(env.writes(), 2);
  const afterAck = env.renderer().render({ ...baseProps, options: ['fast'] });
  assert.equal(afterAck[0], null);
  assert.equal(afterAck[3], null);
});

test('account, server, conversation, and full-model isolation with zero cross-account defaults', t => {
  const env = environment(t);
  env.renderer().render(baseProps)[1]('fast');
  for (const variant of [
    { ...baseProps, conversationId: 'conv-2' },
    { ...baseProps, model: 'owner-b:codex/gpt-5.4' },
    { ...baseProps, session: { ...session, user_id: 'user-b' } },
    { ...baseProps, session: { ...session, server_base_url: 'https://other.invalid/' } },
  ]) {
    assert.equal(env.renderer().render(variant)[0], null);
    env.renderer().render(variant)[1]('ultrafast');
    assert.equal(env.renderer().render(baseProps)[0], 'fast');
    assert.equal(env.renderer().render(variant)[0], 'ultrafast');
  }
});

test('missing identity and welcome do not persist globally; welcome adopts only explicit choice', t => {
  const env = environment(t);
  for (const patch of [{ session: null }, { conversationId: '' }, { model: '' }]) {
    env.renderer().render({ ...baseProps, ...patch })[1]('fast');
  }
  assert.equal(env.writes(), 0);
  assert.equal(env.renderer().render(baseProps)[0], null);

  // Welcome explicit selection adopted by newly assigned conversation only.
  const welcome = env.renderer().render({ ...baseProps, conversationId: '' });
  welcome[1]('ultrafast');
  assert.equal(env.writes(), 0);
  welcome[2]('conv-new');
  assert.equal(env.writes(), 1);
  assert.equal(env.renderer().render({ ...baseProps, conversationId: 'conv-new' })[0], 'ultrafast');
  assert.equal(env.renderer().render(baseProps)[0], null);

  // Unselected welcome never persists a default.
  const unselected = env.renderer().render({ ...baseProps, conversationId: '' });
  unselected[2]('conv-default');
  assert.equal(env.writes(), 1);
});

test('ThinkingStrengthPicker renders legacy, thinking+speed, speed-only, and fallback states cleanly', () => {
  const speedMod = compileModule('src/hooks/useSpeedPreference.js', {}, require);
  const pickerMod = compileModule(
    'src/components/ThinkingStrengthPicker.jsx',
    {},
    name => {
      if (name === '../lib/escClaimRegistry.js') return { useEscClaim() {} };
      if (name === '../hooks/useSpeedPreference.js') return speedMod;
      return require(name);
    },
  );
  const Picker = pickerMod.default;

  // 1. Neither thinking nor speed -> null.
  assert.equal(renderToStaticMarkup(React.createElement(Picker, { options: [], value: null, speedOptions: undefined })), '');

  // 2. Legacy thinking-only (catalog missing/unsupported) -> preserves original trigger, no speed hint.
  const legacyHtml = renderToStaticMarkup(React.createElement(Picker, {
    options: ['low', 'medium', 'high'], value: 'medium', speedOptions: undefined,
  }));
  assert.match(legacyHtml, /思考·中/);
  assert.doesNotMatch(legacyHtml, /速度偏好|Fast|Ultrafast/);

  // 3. Thinking + speed active -> trigger reflects speed without altering thinking label.
  const comboHtml = renderToStaticMarkup(React.createElement(Picker, {
    options: ['low', 'medium', 'high'], value: 'high', speedOptions: ['fast', 'ultrafast'], speedValue: 'fast',
  }));
  assert.match(comboHtml, /思考·高 · Fast/);

  // 4. Speed-only model (no granular thinking) -> opens from original entry with 速度·标准 / 速度·Ultrafast.
  const speedOnlyStd = renderToStaticMarkup(React.createElement(Picker, {
    options: ['enabled', 'disabled'], value: null, speedOptions: ['fast'], speedValue: null,
  }));
  assert.match(speedOnlyStd, /速度·标准/);
  const speedOnlyUltra = renderToStaticMarkup(React.createElement(Picker, {
    options: [], value: null, speedOptions: ['fast', 'ultrafast'], speedValue: 'ultrafast',
  }));
  assert.match(speedOnlyUltra, /速度·Ultrafast/);

  // 5. Fallback hint renders even if model lost both thinking and speed.
  const fallbackOnly = renderToStaticMarkup(React.createElement(Picker, {
    options: [], value: null, speedOptions: [], speedValue: null, speedFallbackFrom: 'ultrafast', onSpeedChange() {},
  }));
  assert.match(fallbackOnly, /原 Ultrafast 已回退标准/);
});

test('regenerateRequest and inputPresentation preserve fast/ultrafast and omit standard', async () => {
  const regen = await import('../src/utils/regenerateRequest.mjs');
  const pres = await import('../src/utils/inputPresentation.mjs');

  const stdReq = regen.createRegenerateRequest({ convId: 'c1', userMessageId: 'u1', thinkingStrength: 'high', speedPreference: null });
  assert.equal('speed_preference' in stdReq.payload, false);
  const bogusReq = regen.createRegenerateRequest({ convId: 'c1', userMessageId: 'u1', speedPreference: 'standard' });
  assert.equal('speed_preference' in bogusReq.payload, false);
  const fastReq = regen.createRegenerateRequest({ convId: 'c1', userMessageId: 'u1', thinkingStrength: 'high', speedPreference: 'fast' });
  assert.equal(fastReq.payload.speed_preference, 'fast');
  assert.equal(fastReq.payload.thinking_strength, 'high');
  assert.equal(regen.regenerateRequestBody(fastReq, true).speed_preference, 'fast');
  assert.equal(regen.regenerateRequestBody(fastReq, true).confirm_non_latest_regenerate, true);

  let snap = null;
  pres.startInputPresentation({
    id: 'm1', content: 'hi', conversationId: 'c1', direct: true,
    thinkingStrength: 'medium', speedPreference: 'ultrafast', historyLength: 2,
    clearComposer() {}, publish(s) { snap = s; },
  });
  assert.equal(snap.speed_preference, 'ultrafast');
  const view = pres.projectInputPresentation([], [], [{ ...snap, pending: false, local_pending: true }], 'c1');
  assert.equal(view.retries[0].speed_preference, 'ultrafast');

  let stdSnap = null;
  pres.startInputPresentation({
    id: 'm2', content: 'hi', conversationId: 'c1', direct: true,
    thinkingStrength: 'medium', speedPreference: null, historyLength: 2,
    clearComposer() {}, publish(s) { stdSnap = s; },
  });
  assert.equal('speed_preference' in stdSnap, false);
});

test('Desktop wiring: session-bound model_speed_modes, ChatConversationPanel pickers & paths, no service_tier', () => {
  const indexSrc = read('src/index.js');
  const chatTabSrc = read('src/components/ChatTab.jsx');
  const panelSrc = read('src/components/ChatConversationPanel.jsx');

  assert.match(indexSrc, /modelSpeedModes=\{modelSpeedModesState\?\.session === session \? modelSpeedModesState\.map : null\}/);
  assert.match(indexSrc, /setModelSpeedModesState\(\{ session, map: extractModelSpeedModes\(res\) \}\)/);
  assert.match(chatTabSrc, /modelSpeedModes=\{modelSpeedModes\}/);

  const ast = babel.parseSync(panelSrc, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } });
  let pickers = 0;
  babel.traverse(ast, {
    JSXOpeningElement(p) {
      if (p.node.name.name !== 'ThinkingStrengthPicker') return;
      pickers++;
      const attrs = Object.fromEntries(p.node.attributes.map(a => [a.name.name, a.value?.expression?.name]));
      assert.equal(attrs.speedOptions, 'currentModelSpeedOptions');
      assert.equal(attrs.speedValue, 'speedPreference');
      assert.equal(attrs.onSpeedChange, 'setSpeedPreference');
      assert.equal(attrs.speedFallbackFrom, 'speedFallbackFrom');
    },
  });
  assert.equal(pickers, 2);
  assert.match(panelSrc, /adoptSpeedPreference\(cidFromEvent\)/);
  assert.match(panelSrc, /\.\.\.\(sendSpeedPreference \? \{ speed_preference: sendSpeedPreference \} : \{\}\)/);
  assert.match(panelSrc, /\.\.\.\(speedPreference \? \{ speed_preference: speedPreference \} : \{\}\)/);
  assert.match(panelSrc, /speedPreference: item\.speed_preference/);

  // Client must NEVER construct service_tier.
  for (const file of [
    'src/hooks/useSpeedPreference.js',
    'src/components/ThinkingStrengthPicker.jsx',
    'src/components/ChatConversationPanel.jsx',
    'src/lib/streamChat.js',
    'src/utils/regenerateRequest.mjs',
  ]) {
    assert.doesNotMatch(read(file), /service_tier/);
  }
});
