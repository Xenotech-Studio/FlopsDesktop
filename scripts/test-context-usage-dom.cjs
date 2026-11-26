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
const noop = () => {};

// Execute production hook, formatter, SVG and stream dispatcher. Stub unrelated tool/FlowDoc services.
function loader() {
  const cache = new Map();
  const real = new Set(['src/hooks/useContextUsage.js', 'src/utils/contextUsage.mjs', 'src/utils/modelContextWindow.mjs',
    'src/components/ComposerContextRing.jsx', 'src/lib/createAssistantChatStreamSession.js']);
  function load(file) {
    if (!real.has(path.relative(base, file))) return new Proxy({}, { get: () => noop });
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-react'] }).code;
    vm.runInNewContext(code, { module, exports: module.exports, console, window, document, setTimeout, clearTimeout,
      require: name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name) }, { filename: file });
    return module.exports;
  }
  return rel => load(path.join(base, rel));
}

// Use ChatConversationPanel's actual useMemo and all four actual stream argument expressions,
// rather than recreating their wiring in the harness. Other chat rendering is intentionally excluded.
function panelExpressions() {
  const source = fs.readFileSync(path.join(base, 'src/components/ChatConversationPanel.jsx'), 'utf8');
  let meter;
  const streams = [], names = new Set();
  babel.traverse(babel.parseSync(source, { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] } }), {
    ReferencedIdentifier(p) { names.add(p.node.name); },
    VariableDeclarator(p) { if (p.node.id.name === 'composerContextMeter') meter = source.slice(p.node.init.start, p.node.init.end); },
    CallExpression(p) { if (p.node.callee.name === 'createAssistantChatStreamSession') {
      streams.push(source.slice(p.node.arguments[0].start, p.node.arguments[0].end));
    } },
  });
  return { meter, streams, names };
}
const raw = (patch = {}) => ({ version: 1, conversation_id: 'owner:conv', model_id: 'owner:siwc/large',
  window: { tokens: 500000, source: 'provider', is_fallback: false }, current_tokens: 200000,
  estimated_added_tokens: 50000, last_input: { tokens: 150000, model_id: 'owner:siwc/large' },
  basis: 'input_usage_plus_estimate', as_of: 10, run_id: 'run', streaming: false,
  history_boundary: { history_revision: 1, summary_id: null }, ...patch });

test('production Chat meter DOM + hook + all send/retry/continue/reconnect stream dispatchers', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const load = loader();
  const { useContextUsage } = load('src/hooks/useContextUsage.js');
  const { contextUsageMeter } = load('src/utils/contextUsage.mjs');
  const { formatConversationContextCompressionSummary } = load('src/utils/formatUsage.js');
  const Ring = load('src/components/ComposerContextRing.jsx').default;
  const { createAssistantChatStreamSession } = load('src/lib/createAssistantChatStreamSession.js');
  const expressions = panelExpressions();
  assert.equal(expressions.streams.length, 4);
  const root = createRoot(document.getElementById('root'));
  let api, meter;
  const props = { session: { server_base_url: 'test', user_id: 'a' }, cid: 'owner:conv', model: 'owner:siwc/large', config: null };
  function Harness() {
    api = useContextUsage(props.session, props.cid);
    meter = vm.runInNewContext(expressions.meter, { useMemo: React.useMemo, showTokenUsageInChat: true,
      panelId: props.cid, bootLoading: false, conversationDeleted: false, contextUsage: api,
      selectedModel: props.model, modelContextConfig: props.config, contextUsageMeter,
      formatConversationContextCompressionSummary,
      getConversationContextCompressionStats: () => ({ total: 0, covered: 0, active: false }),
      conversationForContextCompress: {}, messageWindowMeta: null, rawServerMessages: [], coreApi: {} });
    return React.createElement('span', { 'aria-label': meter.ariaLabel }, React.createElement(Ring, { percent: meter.ringPercent }));
  }
  const render = () => act(() => root.render(React.createElement(Harness)));
  const get = value => act(() => api.acceptGet(props.cid, { context_usage: value }));
  const unknown = () => {
    assert.equal(meter.ringPercent, null);
    assert.equal(document.querySelector('.composer-context-ring-progress'), null);
    assert.equal(document.querySelector('svg text').textContent, '?');
    assert.doesNotMatch(document.querySelector('span').getAttribute('aria-label'), /0%/);
  };
  try {
    await render(); unknown();
    await get(raw()); assert.equal(meter.ringPercent, 40);
    props.config = { model_context_window_info: {
      'owner:siwc/small': { tokens: 272000, is_fallback: false }, 'owner:siwc/big': { tokens: 1000000, is_fallback: true },
    } };
    props.model = 'owner:siwc/small'; await render();
    unknown(); assert.match(meter.hoverDetail, /模型窗口：272 K tokens/);
    props.model = 'owner:siwc/big'; await render(); unknown(); assert.match(meter.hoverDetail, /（估计）/);
    props.model = 'owner:siwc/large'; await render(); assert.equal(meter.ringPercent, 40); assert.doesNotMatch(meter.hoverDetail, /尚无该模型实测/);
    props.config = { model_context_window_info: { [props.model]: { tokens: 1000000, is_fallback: false } } };
    await render(); assert.equal(meter.ringPercent, 20);
    props.config = null; await render();
    const oldApi = api;
    props.cid = 'other:conv'; await render(); unknown();
    await act(() => oldApi.acceptEvent({ type: 'context_usage', conversation_id: 'owner:conv', context_usage: raw({ as_of: 11 }) })); unknown();
    props.cid = 'owner:conv'; await render(); assert.equal(meter.ringPercent, 40);
    props.session = { ...props.session, user_id: 'b' }; await render(); unknown();
    await act(() => oldApi.acceptGet('owner:conv', { context_usage: raw({ as_of: 12 }) })); unknown();

    let stamp = 20;
    for (const args of expressions.streams) {
      const scope = Object.fromEntries([...expressions.names].map(name => [name, noop]));
      Object.assign(scope, { panelId: props.cid, contextUsage: api, v2ResumeRunId: 'run', coreApi: {},
        resumeStreamCbRef: { current: { mergeUsage: noop } } });
      const options = vm.runInNewContext(`(${args})`, scope);
      assert.equal(options.onContextUsageEvent, api.acceptEvent);
      const stream = createAssistantChatStreamSession(options);
      await act(() => stream.onEvent({ type: 'context_usage', conversation_id: props.cid, run_id: 'run', context_usage: raw({ as_of: stamp++, streaming: true }) }));
      assert.equal(meter.ringPercent, 40);
      await act(() => stream.onEvent({ type: 'usage', output_tokens: 999999 })); assert.equal(meter.currentTokens, 200000);
      await act(() => stream.cancelPendingSync()); unknown();
      await act(() => stream.onEvent({ type: 'context_usage', conversation_id: props.cid, context_usage: raw({ as_of: stamp++ }) })); unknown();
      await get(raw({ as_of: stamp++ })); assert.equal(meter.ringPercent, 40);
    }
    const stream = createAssistantChatStreamSession({ panelId: props.cid, onContextUsageHistory: api.history, onContextUsageEvent: api.acceptEvent });
    await act(() => stream.onEvent({ type: 'history_revision', conversation_id: props.cid, history_revision: 2 })); unknown();
    props.model = 'owner:siwc/small'; await render(); unknown();
    await get(raw({ as_of: stamp++, current_tokens: null, basis: 'unknown', history_boundary: { history_revision: 2 } })); unknown();
    props.model = 'owner:siwc/large'; await render(); unknown();
    await get(raw({ as_of: stamp++, current_tokens: 0, last_input: { tokens: 0, model_id: props.model },
      estimated_added_tokens: 0, estimated: false, history_boundary: { history_revision: 2 } }));
    assert.equal(meter.ringPercent, 0); assert.ok(document.querySelector('.composer-context-ring-progress')); assert.equal(document.querySelector('svg text'), null);
    await get(raw({ as_of: stamp++, basis: 'wire_estimate', current_tokens: 615000,
      history_boundary: { history_revision: 2 } }));
    assert.match(meter.hoverDetail, /123%/);
    const [dash, circle] = document.querySelector('.composer-context-ring-progress').getAttribute('stroke-dasharray').split(' ').map(Number);
    assert.equal(dash, circle);
    await get(raw({ as_of: stamp++, basis: 'unknown', reason: 'final_wire_unavailable', current_tokens: null,
      history_boundary: { history_revision: 2 }, display_estimate: { version: 1, kind: 'partial',
        source: 'text_tools_projection', tokens: 150000, omitted: { image: 1 } } }));
    assert.equal(meter.currentTokens, null);
    assert.equal(meter.quality, 'partial');
    assert.equal(meter.ringPercent, 30);
    assert.equal(document.querySelector('svg text'), null);
    assert.equal(meter.hoverDetail, '上下文：150 K tokens\n模型窗口：500 K tokens\n占用率：30%');
    assert.doesNotMatch(document.querySelector('span').getAttribute('aria-label'), /约|部分|已计入|未计入|可能更高/);
    props.model = 'owner:siwc/small'; await render(); unknown();
  } finally {
    await act(() => root.unmount()); dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});
