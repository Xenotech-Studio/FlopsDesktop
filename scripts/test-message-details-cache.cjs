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
function loader(replacements = {}) {
  const cache = new Map();
  function load(file) {
    if (Object.hasOwn(replacements, path.relative(base, file).replaceAll(path.sep, '/'))) {
      return replacements[path.relative(base, file).replaceAll(path.sep, '/')];
    }
    if (file.endsWith('.css')) return {};
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), { filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'automatic' }]] }).code;
    vm.runInNewContext(code, { module, exports: module.exports, window, document, navigator: window.navigator,
      console, setTimeout, clearTimeout, AbortController, TextEncoder,
      require: name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name)) : require(name) }, { filename: file });
    return module.exports;
  }
  return rel => load(path.join(base, rel));
}
const call = patch => ({ prompt_tokens: 1000, completion_tokens: 9000, total_tokens: 10000,
  cached_tokens: 100, cache_hit_rate: 0, cache_creation_input_tokens: null, model: 'owner:siwc/model',
  thinking_time_ms: 123, text_generation_ms: 456, cost: 1.25, ...patch });
const assistant = (id, llm, more = {}) => ({ _msg_id: id, role: 'assistant', content: id,
  reasoning_content: 'reasoning ' + id, reasoning_seconds: 1.5, metadata: llm === undefined ? {} : { llm }, ...more });
const value = (scope, label) => [...scope.querySelectorAll('dt')].find(n => n.textContent === label)?.nextElementSibling?.textContent;

test('real modal portal and transform: precise cache ratios, unknown tokens, per-call association and refreshed snapshots', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const load = loader(), Modal = load('src/components/MessageDetailsModal.jsx').default;
  const { rawMessagesToLocal, serverMessageToLocal } = load('src/utils/messageTransform.js');
  const root = createRoot(document.getElementById('root'));
  const show = message => act(() => root.render(React.createElement(Modal, { open: true, onClose() {}, message })));
  try {
    for (const [patch, expected] of [
      [{ prompt_tokens: 210105, cached_tokens: 84608 }, '40.3%'],
      [{}, '10.0%'], [{ cached_tokens: 0 }, '0.0%'], [{ cached_tokens: null }, '未知'],
      [{ cached_tokens: undefined }, '未知'], [{ prompt_tokens: 0 }, '未知'],
      [{ prompt_tokens: null }, '未知'], [{ prompt_tokens: undefined }, '未知'],
      [{ prompt_tokens: 1000000, cached_tokens: 1 }, '<0.1%'],
      ...[-1, 1.5, NaN, Infinity, '100'].flatMap(v => [[{ cached_tokens: v }, '未知'], [{ prompt_tokens: v }, '未知']]),
    ]) {
      const llm = call(patch);
      const message = rawMessagesToLocal([assistant('body', llm)])[0];
      assert.equal(message.llmCalls[0], llm, 'metadata retains exact values and all cost/parameter fields');
      await show(message);
      const card = document.querySelector('.message-details-call');
      assert.equal(value(card, 'cache 命中率'), expected);
      assert.equal(value(card, '缓存写入 tokens'), '未知');
      if (patch.cached_tokens == null && Object.hasOwn(patch, 'cached_tokens')) assert.equal(value(card, '缓存命中 tokens'), '未知');
      assert.equal(value(card, '输出 tokens'), '9,000');
      assert.equal(value(card, '合计 tokens'), '10,000');
      assert.equal(value(card, '思考耗时'), '123 ms');
      assert.equal(value(card, '正文耗时'), '456 ms');
      assert.match(document.body.textContent, /reasoning body/);
    }
    const first = call({ cached_tokens: 0, cache_creation_input_tokens: 0 });
    const last = call({ cached_tokens: null, step: 3 });
    const raw = [assistant('first', first), assistant('missing', undefined), assistant('last', last)];
    let message = rawMessagesToLocal(raw)[0];
    assert.equal(message.llmCalls.length, 3);
    assert.equal(message.llmCalls[0], first); assert.equal(message.llmCalls[2], last);
    assert.equal(message.llmCalls[2].cached_tokens, null);
    assert.equal(serverMessageToLocal(raw[2]).llmCalls[0].cached_tokens, null);
    for (const block of message.blocks) assert.equal(block.llm_index, ['first', 'missing', 'last'].findIndex(id => block.content.includes(id)));
    await show({ ...message, _llmIndex: 1 });
    assert.equal(value(document.querySelector('.message-details-call'), 'cache 命中率'), '未知');
    await show({ ...message, _llmIndex: 0 });
    assert.equal(value(document.querySelector('.message-details-call'), 'cache 命中率'), '0.0%');
    assert.equal(value(document.querySelector('.message-details-call'), '缓存写入 tokens'), '0');
    await act(() => document.querySelector('.message-details-view-toggle').click());
    assert.equal(value(document.querySelector('.message-details-call--agg'), '缓存命中 tokens'), '未知');
    assert.equal(value(document.querySelector('.message-details-call--agg'), 'cache 命中率'), '未知');
    const cards = [...document.querySelectorAll('.message-details-call:not(.message-details-call--agg)')];
    assert.deepEqual(cards.map(c => value(c, 'cache 命中率')), ['0.0%', '未知', '未知']);
    // Canonical GET snapshots after completion/cancellation are transformed afresh, never summed with old usage.
    for (const finish_reason of ['stop', 'cancelled']) {
      message = rawMessagesToLocal([assistant('first', call({ cached_tokens: 100, finish_reason })),
        assistant('second', call({ cached_tokens: 200, finish_reason }))])[0];
      await show(message);
      assert.equal(value(document.querySelector('.message-details-call--agg'), '缓存命中 tokens'), '300');
      assert.equal(value(document.querySelector('.message-details-call--agg'), 'cache 命中率'), '15.0%');
      assert.deepEqual([...document.querySelectorAll('.message-details-call:not(.message-details-call--agg)')].map(c => value(c, 'cache 命中率')), ['10.0%', '20.0%']);
      await show(rawMessagesToLocal([assistant('first', call({ cached_tokens: null })), assistant('second', call())])[0]);
      assert.equal(value(document.querySelector('.message-details-call--agg'), '缓存命中 tokens'), '未知');
    }
    const withTools = rawMessagesToLocal([
      assistant('no-stats', undefined, { tool_calls: [{ id: 't', function: { name: 'tool', arguments: '{}' } }] }),
      { role: 'tool', tool_call_id: 't', content: '{"ok":true}' },
      { role: 'user', arrival: 'injection', content: 'steer', metadata: { client_msg_id: 'injected' } },
      assistant('known', call()),
    ])[0];
    assert.equal(withTools.llmCalls.length, 2);
    assert.equal(withTools.blocks.find(b => b.type === 'tool').llm_index, 0);
    assert.equal(withTools.blocks.find(b => b.type === 'text' && b.content === 'known').llm_index, 1);
    assert.equal(withTools.blocks.filter(b => b.type === 'user_injection').length, 1);
    assert.equal(withTools.blocks.find(b => b.type === 'tool').result.ok, true);
    assert.equal(rawMessagesToLocal([assistant('legacy', undefined)])[0].llmCalls, undefined);
  } finally {
    await act(() => root.unmount()); dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});

test('reply suggestion is a separate whole-run card with honest pending and legacy states', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/', pretendToBeVisual: true });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const requests = [];
  let available = false;
  const load = loader({ 'src/lib/replyRecommendationHistory.js': {
    async readReplyRecommendationHistory(conversationId, { run_id }) {
      requests.push([conversationId, run_id]);
      if (run_id === 'model' && !available) return { records: [] };
      if (run_id === 'unavailable') throw new Error('fixture network failure');
      if (run_id === 'scheduled') return { records: [{ run_id, outcome: 'scheduled', option_count: 0, call: null }] };
      return { records: [{ run_id, outcome: 'ready', option_count: 1,
        call: run_id === 'rule' ? null : call({ prompt_tokens: 42 }) }] };
    },
  } });
  const Modal = load('src/components/MessageDetailsModal.jsx').default;
  const { rawMessagesToLocal } = load('src/utils/messageTransform.js');
  const root = createRoot(document.getElementById('root'));
  const show = async run_id => {
    const message = rawMessagesToLocal([assistant('first', call({step: 1}), {run_id}),
      assistant('second', call({step: 2}), {run_id})])[0];
    await act(() => root.render(React.createElement(Modal, {
      conversationId: 'conversation', open: true, onClose() {}, message: {...message, _llmIndex: 0},
    })));
  };
  try {
    await show('model');
    assert.deepEqual(requests, []);
    await act(() => document.querySelector('.message-details-view-toggle').click());
    assert.deepEqual(requests, [['conversation', 'model']]);
    assert.match(document.body.textContent, /暂无回复建议记录/);
    available = true;
    await act(() => window.dispatchEvent(new window.CustomEvent('flopsReplyUpdate', {
      detail: { conversationId: 'other' },
    })));
    assert.equal(requests.length, 1);
    await act(() => window.dispatchEvent(new window.CustomEvent('flopsReplyUpdate', {
      detail: { conversationId: 'conversation' },
    })));
    assert.equal(requests.length, 2);
    const cards = document.querySelectorAll('.message-details-call');
    const recommendation = cards[cards.length - 1];
    assert.match(recommendation.textContent, /回复建议/);
    assert.equal(value(recommendation, '输入 tokens'), '42');
    assert.equal(value(document.querySelector('.message-details-call--agg'), '输入 tokens'), '2,000');
    available = false;
    await act(() => window.dispatchEvent(new window.CustomEvent('flopsInboxConversationHistoryChanged', {
      detail: { conversationId: 'conversation' },
    })));
    assert.match(document.body.textContent, /暂无回复建议记录/);
    assert.ok(![...document.querySelectorAll('.message-details-call')].some(card => /回复建议/.test(card.textContent)));
    await show('unavailable');
    await act(() => document.querySelector('.message-details-view-toggle').click());
    assert.match(document.body.textContent, /暂时无法读取回复建议记录/);
    await show('rule');
    assert.doesNotMatch(document.body.textContent, /回复建议/);
    await act(() => document.querySelector('.message-details-view-toggle').click());
    const rule = [...document.querySelectorAll('.message-details-call')].at(-1);
    assert.match(rule.textContent, /历史记录，无模型请求/);
    assert.equal(value(rule, '输入 tokens'), undefined);
    await show('scheduled');
    await act(() => document.querySelector('.message-details-view-toggle').click());
    const scheduled = [...document.querySelectorAll('.message-details-call')].at(-1);
    assert.match(scheduled.textContent, /已排定，暂无结果/);
    assert.equal(value(scheduled, '输入 tokens'), undefined);
    await act(() => root.render(React.createElement(Modal, {
      conversationId: 'conversation', open: true, onClose() {},
      message: { role: 'assistant', _llmCallId: 'live-call', blocks: [
        { type: 'text', content: 'previous step', llm_meta: { run_id: 'other-run' } },
        { type: 'text', content: 'still streaming', llm_call: { id: 'live-call', run_id: 'live-run' } },
      ] },
    })));
    await act(() => document.querySelector('.message-details-view-toggle').click());
    assert.deepEqual(requests.at(-1), ['conversation', 'live-run']);
    assert.match([...document.querySelectorAll('.message-details-call')].at(-1).textContent, /回复建议/);
  } finally {
    await act(() => root.unmount()); dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});

test('diagnostic clipboard includes per-run records only with explicit opt-in', async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: 'http://localhost/' });
  const previous = { window: global.window, document: global.document, act: global.IS_REACT_ACT_ENVIRONMENT };
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { async writeText(blob) {
    copied.push(JSON.parse(Buffer.from(blob.split(':').at(-1), 'base64').toString('utf8')));
  } } });
  const record = { run_id: 'fixture-run', outcome: 'ready', call: null, option_count: 1, options: ['Continue'] };
  const load = loader({
    'src/flops-chat-ui': { bytesToBase64: bytes => Buffer.from(bytes).toString('base64') },
    'src/lib/replyRecommendationHistory.js': {
      async exportReplyRecommendationHistory(id, signal) {
        assert.equal(id, 'fixture');
        assert.equal(signal.aborted, false);
        return [record];
      },
    },
  });
  const Modal = load('src/components/ConversationDiagModal.jsx').default;
  const root = createRoot(document.getElementById('root'));
  try {
    await act(async () => root.render(React.createElement(Modal, {
      open: true, onClose() {}, conversation: { id: 'fixture' }, userId: 'owner',
    })));
    const copy = () => act(async () => document.querySelector('.conv-diag-modal-copy-btn').click());
    await copy();
    assert.equal(Object.hasOwn(copied[0], 'reply_recommendations'), false);
    await act(() => document.querySelector('input[type=checkbox]').click());
    await copy();
    assert.deepEqual(copied[1].reply_recommendations, [record]);
  } finally {
    await act(() => root.unmount()); dom.window.close();
    global.window = previous.window; global.document = previous.document; global.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});
