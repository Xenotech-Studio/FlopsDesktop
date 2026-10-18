// 验证轮询摘要身份与完整设置快照分离，不将动态指标传播到聊天树。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('src/lib/runtimeInfoStore.js', 'utf8').replace('export function', 'function');
const createStore = vm.runInNewContext(source + '\ncreateRuntimeInfoStore');
const store = createStore();
let notifications = 0;
const off = store.subscribe(() => notifications++);
assert.equal(store.getSummary(), null);
store.setSnapshot({ runtime_up: true, chat: { model: ' model-a ' }, device: { workspace_root: '/a' }, cpu: 1 });
const first = store.getSummary();
for (let cpu = 2; cpu < 50; cpu++) {
  store.setSnapshot({ runtime_up: true, chat: { model: 'model-a' }, device: { workspace_root: '/a' }, cpu });
  assert.equal(store.getSummary(), first);
  assert.equal(store.getSnapshot().cpu, cpu);
}
assert.equal(notifications, 49);
store.setSnapshot({ ok: true, model_name: 'model-b', device: { workspace_root: '/b' } });
assert.notEqual(store.getSummary(), first);
assert.equal(store.getSummary().model, 'model-b');
assert.equal(store.getSummary().runtime_up, true);
assert.equal(store.getSummary().device.workspace_root, '/b');
store.setSnapshot({ runtime_up: false, ok: true, executor: { model: 'executor-model' } });
assert.equal(store.getSummary().runtime_up, false);
assert.equal(store.getSummary().model, 'executor-model');
store.setSnapshot({ runtime: { model_name: 'runtime-model' } });
assert.equal(store.getSummary().model, 'runtime-model');
store.setSnapshot({});
assert.equal(store.getSummary().model, 'current-backend-model');
store.setSnapshot(null);
assert.equal(store.getSummary(), null);
off();
const count = notifications;
store.setSnapshot({ ok: true });
assert.equal(notifications, count);
console.log('runtimeInfo: stable summary / fresh complete snapshot / model priority / offline / unsubscribe passed');

// Settings consumes the full executor snapshot, not local HTTP health alone.
const settingsSource = fs.readFileSync('src/components/ExecuterTab.jsx', 'utf8');
const helpers = settingsSource.slice(settingsSource.indexOf('function executorRegistrationIsFatal'), settingsSource.indexOf('const MAC_FS_SHIELD_TOOLTIP'));
const cardState = vm.runInNewContext(helpers + '\nderiveExecutorCardState');
for (const [registered, error, expected] of [[true, null, 'ready'], [false, 'server closed WebSocket', 'waiting'], [false, 'heartbeat pong timeout', 'waiting'], [false, 'Invalid token', 'error']]) {
  store.setSnapshot({ runtime_up: true, executor: { registered, last_error: error, connection_state: registered ? 'connected' : 'reconnecting', retry_in_seconds: 4 } });
  const executor = store.getSnapshot().executor;
  assert.equal(cardState({ runtimeUp: true, execReg: executor.registered, executorLastError: executor.last_error }), expected);
  assert.equal(executor.retry_in_seconds, 4);
}
assert.ok(settingsSource.includes('Core ↔ 服务器已断开（重连中'));
console.log('executor settings: local core up does not hide upstream disconnect; retry state propagated');
