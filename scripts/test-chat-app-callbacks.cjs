// 从 App 提取真实 useCallback 表达式，跨 render 验证依赖、当前会话与失败回滚。
const fs = require('node:fs');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const babel = require('@babel/core');
const source = fs.readFileSync('src/index.js', 'utf8');
const names = ['selectConversation', 'openOrSelectConversation', 'handleSelectModel'];
const expressions = {};
let defaultModelChangeSource;
babel.traverse(babel.parseSync(source, { filename: 'app.jsx' }), {
  FunctionDeclaration(p) {
    if (p.node.id.name === 'handleDefaultModelChange') defaultModelChangeSource = source.slice(p.node.start, p.node.end);
  },
  VariableDeclarator(p) {
    if (names.includes(p.node.id.name)) expressions[p.node.id.name] = source.slice(p.node.init.start, p.node.init.end);
  },
});
for (const name of names) assert.ok(expressions[name], name);
const code = names.map(n => `const ${n} = ${expressions[n]};`).join('\n') + `\n({${names.join(',')}})`;
const state = { conversationId: 'a', conversationList: [{ id: 'a', model: 'a0' }, { id: 'b', model: 'b0' }], selectedModel: 'default0', panelUnreadById: {} };
const calls = [], errors = [], slots = [];
let rejectModel = false;
const stable = {
  setConversationId: v => { state.conversationId = v; },
  setConversationList: fn => { state.conversationList = fn(state.conversationList); },
  setSelectedModel: v => { state.selectedModel = v; },
  clearPanelUnread: id => { const { [id]: removed, ...rest } = state.panelUnreadById; state.panelUnreadById = rest; },
  setError: e => errors.push(e), setAvailableModels() {}, setHistoryDropdownOpen() {},
  setDocsOpen() {}, setAgentMenuOpen() {}, setModelMenuOpen() {},
  coreApi: {
    getConversation: async (id, options) => { calls.push({ read: id, limit: options.messagesLimit }); },
    setModel: async payload => { calls.push(JSON.parse(JSON.stringify(payload))); if (rejectModel) throw Error('offline'); return {}; },
  },
};
function render() {
  let slot = 0;
  return vm.runInNewContext(code, { ...state, ...stable,
    effectiveSelectedModel: state.conversationList.find(c => c.id === state.conversationId)?.model || state.selectedModel,
    useCallback(fn, deps) {
      const i = slot++, old = slots[i];
      if (old && deps.length === old.deps.length && deps.every((d, j) => Object.is(d, old.deps[j]))) return old.fn;
      slots[i] = { fn, deps }; return fn;
    },
  });
}
(async () => {
  assert.ok(defaultModelChangeSource);
  const defaultState = { selectedModel: 'default0', defaultModelSaving: false, defaultModelLoading: false };
  const defaultErrors = [], defaultCalls = [];
  let failDefault = false;
  function renderDefault() {
    return vm.runInNewContext(defaultModelChangeSource + '\nhandleDefaultModelChange', {
      ...defaultState, conversationId: 'existing-chat',
      availableModels: { First: 'default0', Second: 'default1' },
      setDefaultModelSaving: value => { defaultState.defaultModelSaving = value; },
      setDefaultModelError: value => defaultErrors.push(value),
      setSelectedModel: value => { defaultState.selectedModel = value; },
      refreshModelSwitcherFromAllowlistResponse() {},
      coreApi: { setModel: async payload => {
        defaultCalls.push(JSON.parse(JSON.stringify(payload)));
        if (failDefault) throw Error('offline');
        return {}; // 兼容响应缺少 selected_model。
      } },
    });
  }
  const save = renderDefault()('default1');
  assert.equal(defaultState.defaultModelSaving, true);
  await renderDefault()('default1');
  await save;
  assert.deepEqual(defaultCalls, [{ model: 'default1' }]); // 已有对话也不传 conversation_id。
  assert.equal(defaultState.selectedModel, 'default1');
  assert.equal(defaultState.defaultModelSaving, false);
  failDefault = true;
  await renderDefault()('default0');
  assert.equal(defaultState.selectedModel, 'default1');
  assert.match(defaultErrors.at(-1), /offline/);
  assert.equal(defaultState.defaultModelSaving, false);
  failDefault = false;
  await renderDefault()('default0'); // 失败后可重试。
  assert.equal(defaultState.selectedModel, 'default0');
  const defaultCallCount = defaultCalls.length;
  await renderDefault()('unavailable');
  defaultState.defaultModelLoading = true;
  await renderDefault()('default1');
  assert.equal(defaultCalls.length, defaultCallCount);
  console.log('Settings default model: user scope / save failure / retry / missing field / unavailable model / busy guards passed');
  let r = render();
  const unchanged = render();
  for (const name of names) assert.equal(r[name], unchanged[name]);
  r.openOrSelectConversation('c', { title: 'C' });
  assert.equal(state.conversationList.map(c => c.id).join(','), 'a,c,b');
  render().openOrSelectConversation('d');
  assert.equal(state.conversationList.map(c => c.id).join(','), 'a,c,d,b');
  state.panelUnreadById = { a: true, b: true };
  render().selectConversation('b');
  await Promise.resolve();
  assert.equal(state.conversationId, 'b');
  assert.equal(state.panelUnreadById.b, undefined);
  assert.equal(state.panelUnreadById.a, true);
  assert.equal(calls.at(-1).read, 'b');
  const count = calls.length;
  render().selectConversation('b');
  assert.equal(calls.length, count); // 已读不能重复发清未读请求。
  await render().handleSelectModel('b1');
  assert.equal(calls.at(-1).conversation_id, 'b');
  assert.equal(state.conversationList.find(c => c.id === 'b').model, 'b1');
  rejectModel = true;
  const pending = render().handleSelectModel('b2');
  state.conversationId = 'a';
  await pending;
  assert.equal(state.conversationList.find(c => c.id === 'b').model, 'b1');
  assert.equal(state.conversationList.find(c => c.id === 'a').model, 'a0');
  rejectModel = false;
  await render().handleSelectModel('a1');
  assert.equal(calls.at(-1).conversation_id, 'a');
  state.conversationId = '';
  await render().handleSelectModel('default1');
  assert.equal(calls.at(-1).conversation_id, undefined);
  assert.equal(state.selectedModel, 'default1');
  rejectModel = true;
  await render().handleSelectModel('default2');
  assert.equal(state.selectedModel, 'default1');
  assert.equal(errors.length, 2);
  console.log('App callbacks: stable dependencies / current tab insertion / unread / model target / async rollback / default model passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
