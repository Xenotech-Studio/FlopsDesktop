'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { copyBundle, verifyCertifiBundle, verifyLinks, verifyMacArchitecture } = require('./bundle-portability.cjs');
const verifyPackedRuntime = require('./verify-packed-runtime.cjs');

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
test('verifyCertifiBundle enforces non-empty PEM CA bundle inside packaged Core/CLI', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-certifi-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundle = path.join(root, 'flops-core');
  const caDir = path.join(bundle, '_internal', 'certifi');
  fs.mkdirSync(caDir, { recursive: true });
  assert.throws(() => verifyCertifiBundle(bundle), /Missing bundled certifi CA file/);

  const caPath = path.join(caDir, 'cacert.pem');
  fs.writeFileSync(caPath, 'not-a-pem');
  assert.throws(() => verifyCertifiBundle(bundle), /Invalid bundled certifi CA file/);

  fs.writeFileSync(caPath, 'x'.repeat(2048));
  assert.throws(() => verifyCertifiBundle(bundle), /does not contain PEM certificates/);

  const validPem = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(1200)}\n-----END CERTIFICATE-----\n`;
  fs.writeFileSync(caPath, validPem);
  assert.equal(verifyCertifiBundle(bundle), fs.realpathSync(caPath));

  // Escaping symlink must be rejected
  const outside = path.join(root, 'outside.pem');
  fs.writeFileSync(outside, validPem);
  fs.unlinkSync(caPath);
  fs.symlinkSync(outside, caPath);
  assert.throws(() => verifyCertifiBundle(bundle), /escapes bundle/);
});
test('afterPack hook checks bundled certifi CA for non-darwin runtime layout', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-afterpack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const caDir = path.join(root, 'resources', 'runtime', 'win32', 'flops-core', '_internal', 'certifi');
  fs.mkdirSync(caDir, { recursive: true });
  assert.throws(
    () => verifyPackedRuntime({ electronPlatformName: 'win32', appOutDir: root }),
    /Missing bundled certifi CA file/,
  );
  const validPem = `-----BEGIN CERTIFICATE-----\n${'B'.repeat(1200)}\n-----END CERTIFICATE-----\n`;
  fs.writeFileSync(path.join(caDir, 'cacert.pem'), validPem);
  verifyPackedRuntime({ electronPlatformName: 'win32', appOutDir: root });
});
