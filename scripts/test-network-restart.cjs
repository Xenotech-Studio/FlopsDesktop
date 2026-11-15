const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stopVerifiedCore, createNetworkRestart } = require('../main/networkRestart');
test('verified shutdown then exit confirmation then relaunch, single flight', async () => {
  const calls = []; let stopped = false; let release;
  const stopCore = () => stopVerifiedCore({
    blockAutoStart: () => calls.push('block'),
    getIdentity: async () => stopped ? null : { pid: 123, shutdown_token: 'fixture' },
    listeners: () => stopped ? [] : [123],
    requestShutdown: async target => { assert.equal(target.pid, 123); calls.push('shutdown'); return { ok: true }; },
    waitForPidExit: async () => { await new Promise(r => { release = r; }); stopped = true; calls.push('exited'); return true; },
  });
  const restart = createNetworkRestart({ stopCore, relaunch: async () => calls.push('relaunch') });
  const first = restart(); assert.equal(restart(), first);
  while (!release) await new Promise(r => setImmediate(r));
  assert.deepEqual(calls, ['block', 'shutdown']); release(); await first;
  assert.deepEqual(calls, ['block', 'shutdown', 'exited', 'relaunch']); assert.equal(restart(), first);
});
test('identity ambiguity, shutdown rejection, exit timeout and replacement stop relaunch', async () => {
  for (const failure of ['identity','owners','shutdown','exit','replacement']) {
    let stopped = false, writes = 0, relaunched = false;
    const restart = createNetworkRestart({
      stopCore: () => stopVerifiedCore({
        blockAutoStart() {},
        getIdentity: async () => failure === 'identity' ? {} : stopped ? null : { pid: 123, shutdown_token: 'fixture' },
        listeners: () => failure === 'owners' ? [456] : stopped ? (failure === 'replacement' ? [456] : []) : [123],
        requestShutdown: async () => { writes++; return { ok: failure !== 'shutdown' }; },
        waitForPidExit: async () => { stopped = true; return failure !== 'exit'; },
      }), relaunch: () => { relaunched = true; },
    });
    await assert.rejects(restart()); assert.equal(relaunched, false);
    if (['identity','owners'].includes(failure)) assert.equal(writes, 0);
  }
});
