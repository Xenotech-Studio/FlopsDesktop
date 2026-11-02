'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { enable, assertIdle } = require('./fuse-dev.cjs');
const { FuseV1Options } = require('@electron/fuses');
test('occupancy and uncertain lsof results fail closed', () => {
  for (const result of [{status:0, stdout:'123\n'}, {status:1, stderr:'denied'}, {status:null,error:Error('timeout')}, {status:0,stdout:''}]) {
    assert.throws(() => assertIdle('/test.app', () => result));
  }
  assert.doesNotThrow(() => assertIdle('/test.app', () => ({status:1, stdout:'',stderr:''})));
});
function fixture(state = 48) {
  const calls = []; let current = state;
  return { calls, options: {
    idle: () => calls.push('idle'),
    read: async () => ({[FuseV1Options.EnableCookieEncryption]:current}),
    flip: async () => { calls.push('flip'); current = 49; },
    run: (tool,args) => { calls.push(args); return {status:0}; },
  }};
}
test('flip precedes preserving ad-hoc signature, verification follows; rerun skips', async () => {
  const f = fixture(); await enable('/test.app', f.options);
  assert.equal(f.calls[2], 'flip'); assert(f.calls[3].includes('--sign'));
  assert(f.calls[3].includes('--preserve-metadata=identifier,entitlements,flags,runtime'));
  assert(f.calls[4].includes('--verify'));
  f.calls.length = 0; await enable('/test.app', f.options);
  assert.equal(f.calls.length, 2); assert(f.calls[1].includes('--verify'));
});
test('busy app is never written', async () => {
  const f = fixture(); f.options.idle = () => { throw Error('busy'); };
  await assert.rejects(enable('/test.app', f.options)); assert.deepEqual(f.calls, []);
});
test('interrupted signature is repaired without flipping again', async () => {
  const f = fixture(49); let n = 0;
  f.options.run = (_,args) => { f.calls.push(args); return {status: n++ === 0 ? 1 : 0}; };
  await enable('/test.app', f.options); assert(!f.calls.includes('flip')); assert(f.calls.some(c => Array.isArray(c) && c.includes('--sign')));
});
test('signing failure and unsupported state fail', async () => {
  const f = fixture(); f.options.run = () => ({status:1});
  await assert.rejects(enable('/test.app', f.options), /codesign/);
  await assert.rejects(enable('/test.app', fixture(50).options), /不支持/);
});
