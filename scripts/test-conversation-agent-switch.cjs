// 执行真实面板回调，隔离大型面板的布局/网络依赖，覆盖三档切换及并发失败行为。
const fs = require('node:fs');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const babel = require('@babel/core');
const source = fs.readFileSync('src/components/ChatConversationPanel.jsx', 'utf8');
const ast = babel.parseSync(source, { filename: 'panel.jsx' });
let callback;
babel.traverse(ast, { VariableDeclarator(path) {
  if (path.node.id.name === 'switchConversationAgent') callback = source.slice(path.node.init.start, path.node.init.end);
} });
assert.ok(callback);
function setup({ messages = [], loading = false, boot = false, request } = {}) {
  const state = { pending: '', patches: [], notices: [], calls: 0 };
  const scope = {
    panelId: 'cid', boundAgentId: 'old', rawServerMessages: [],
    messagesRef: { current: messages }, loadingRef: { current: loading }, bootLoadingRef: { current: boot },
    agentSwitchBusyRef: { current: false },
    hasConversationAgentMessages: () => messages.length > 0,
    setAgentMenuOpen() {}, setPendingAgentId: aid => { state.pending = aid; },
    setAgentSwitchNotice: message => state.notices.push(message),
    onConversationMetaUpdate: (cid, patch) => state.patches.push({ cid, patch }),
    coreApi: { setConversationAgent: async payload => {
      state.calls++;
      assert.equal(payload.conversation_id, 'cid');
      assert.equal(payload.bound_agent_id, 'new');
      if (request) return request();
      return { ok: true, conversation: { bound_agent_id: 'new', agent_profile: { display_name: 'New' } } };
    } },
  };
  return { state, scope, select: vm.runInNewContext(`(${callback})`, scope) };
}
(async () => {
  const empty = setup();
  await empty.select('new');
  assert.equal(empty.state.calls, 1);
  assert.equal(empty.state.pending, '');
  assert.equal(empty.state.patches[0].patch.agent_profile.display_name, 'New');
  const history = setup({ messages: [{ role: 'user' }] });
  await history.select('new');
  assert.equal(history.state.calls, 0);
  assert.equal(history.state.pending, 'new');
  await history.select('new', true);
  assert.equal(history.state.calls, 1);
  for (const options of [{ loading: true }, { boot: true }]) {
    const blocked = setup(options);
    await blocked.select('new', true);
    assert.equal(blocked.state.calls, 0);
    assert.equal(blocked.state.notices.length, 1);
  }
  const same = setup();
  await same.select('old');
  assert.equal(same.state.calls, 0);
  const fail = setup({ request: () => { throw new Error('offline'); } });
  await fail.select('new');
  assert.equal(fail.state.patches.length, 0);
  assert.match(fail.state.notices[0], /offline/);
  assert.equal(fail.scope.agentSwitchBusyRef.current, false);
  let resolve;
  const busy = setup({ request: () => new Promise(r => { resolve = r; }) });
  const first = busy.select('new');
  await busy.select('new');
  assert.equal(busy.state.calls, 1);
  resolve({ ok: true, conversation: { bound_agent_id: 'new' } });
  await first;
  assert.equal(busy.state.patches.length, 1);
  console.log('agent switch: empty / confirm / busy / loading / failure / same agent passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
