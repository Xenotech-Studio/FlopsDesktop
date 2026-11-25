'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { copyBundle, verifyLinks, verifyMacArchitecture } = require('./bundle-portability.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-portability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'source');
  fs.mkdirSync(path.join(src, 'Python.framework/Versions/3.12'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Python.framework/Versions/3.12/Python'), 'python-body');
  fs.symlinkSync('3.12', path.join(src, 'Python.framework/Versions/Current'));
  fs.symlinkSync('Versions/Current/Python', path.join(src, 'Python.framework/Python'));
  fs.symlinkSync('Python.framework/Python', path.join(src, 'Python'));
  return { root, src };
}
test('two staging copies and tar relocation survive removal of every source directory', t => {
  const { root, src } = fixture(t);
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  copyBundle(src, first);
  copyBundle(first, second);
  const archive = path.join(root, 'bundle.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', root, 'second'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  for (const dir of [src, first, second]) fs.rmSync(dir, { recursive: true });
  const relocated = path.join(root, 'unrelated-location');
  fs.mkdirSync(relocated);
  execFileSync('tar', ['-xzf', archive, '-C', relocated]);
  verifyLinks(path.join(relocated, 'second'));
  assert.equal(fs.readlinkSync(path.join(relocated, 'second/Python')), 'Python.framework/Python');
  assert.equal(fs.readFileSync(path.join(relocated, 'second/Python'), 'utf8'), 'python-body');
});
for (const [name, target] of [['absolute', '/private/tmp/build/Python'], ['escape', '../outside'], ['dangling', 'missing'], ['cycle', 'bad']]) {
  test(`reject ${name} symlink before copying`, t => {
    const { root, src } = fixture(t);
    fs.symlinkSync(target, path.join(src, 'bad'));
    assert.throws(() => copyBundle(src, path.join(root, 'copy')), /symlink/);
    assert.equal(fs.existsSync(path.join(root, 'copy')), false);
  });
}
test('plain Windows-style bundle copies without symlinks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-portability-win-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/flops-core.exe'), 'fixture');
  copyBundle(path.join(root, 'src'), path.join(root, 'dst'));
  assert.equal(fs.readFileSync(path.join(root, 'dst/flops-core.exe'), 'utf8'), 'fixture');
});
test('Intel target rejects ARM-only Core and accepts x86_64/universal', () => {
  assert.throws(() => verifyMacArchitecture('fixture', 'x64', () => 'arm64'), /architecture mismatch/);
  verifyMacArchitecture('fixture', 'x64', () => 'x86_64');
  verifyMacArchitecture('fixture', 'x64', () => 'x86_64 arm64');
  verifyMacArchitecture('fixture', 'arm64', () => 'arm64');
});
