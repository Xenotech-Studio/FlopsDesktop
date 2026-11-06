'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { publishNativeScroll } = require('./publish-native-scroll.cjs');

test('publish signs and verifies a fresh inode before replacing the live module', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scroll-publish-test-'));
  try {
    const source = path.join(dir, 'source');
    const target = path.join(dir, 'module.node');
    fs.writeFileSync(source, 'new'); fs.writeFileSync(target, 'old');
    const oldInode = fs.statSync(target).ino;
    const calls = [];
    publishNativeScroll(source, target, (command, args) => {
      assert.equal(command, '/usr/bin/codesign');
      assert.equal(fs.readFileSync(target, 'utf8'), 'old');
      calls.push(args);
    });
    assert.equal(calls[0][0], '--force');
    assert.equal(calls[1][0], '--verify');
    assert.notEqual(fs.statSync(target).ino, oldInode);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
    assert.throws(() => publishNativeScroll(source, target, () => { throw Error('signing failed'); }));
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['module.node', 'source']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
