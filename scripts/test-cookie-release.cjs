'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { verifyApp } = require('./verify-browser-release.cjs');
test('build flips Cookie encryption before builder signing', () => {
  assert.equal(require('../package.json').build.electronFuses.enableCookieEncryption, true);
});
test('disabled fuse blocks release before signature checks', async () => {
  await assert.rejects(verifyApp('fixture', { readFuses: async () => ({ 1: 48 }), run: () => assert.fail(), platform: 'darwin' }));
});
test('enabled mac artifact requires signature, Gatekeeper and stapled ticket', async () => {
  const commands = [];
  await verifyApp('fixture', { readFuses: async () => ({ 1: 49 }), run: (command, args) => commands.push([command, args]), platform: 'darwin' });
  assert.equal(commands.length, 3);
  for (let failAt = 0; failAt < 3; failAt++) {
    let i = 0;
    await assert.rejects(verifyApp('fixture', { readFuses: async () => ({ 1: 49 }), platform: 'darwin', run: () => { if (i++ === failAt) throw Error('rejected'); } }));
  }
});
