'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { publishNativeScroll } = require('./publish-native-scroll.cjs');
function buildNativeScroll(arch = process.arch) {
  if (process.platform !== 'darwin') return;
  if (!['arm64', 'x64'].includes(arch)) throw new Error(`Unsupported native-scroll architecture: ${arch}`);
  const root = path.resolve(__dirname, '..');
  const cwd = path.join(root, 'native/scroll');
  const lockPath = path.join(cwd, '.build-lock');
  const lock = fs.openSync(lockPath, 'wx'); // reject concurrent rebuilds, never steal a lock
  try {
  const version = require(path.join(root, 'node_modules/electron/package.json')).version;
  execFileSync('yarn', ['install', '--frozen-lockfile', '--non-interactive'], { cwd, stdio:'inherit' });
  execFileSync(process.execPath, [require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', `--target=${version}`, '--dist-url=https://electronjs.org/headers', `--arch=${arch}`], { cwd, stdio:'inherit' });
  const destination = path.join(cwd, 'bin', arch); fs.mkdirSync(destination, { recursive:true });
  publishNativeScroll(path.join(cwd, 'build/Release/scroll_monitor.node'), path.join(destination, 'scroll_monitor.node'));
  } finally { fs.closeSync(lock); fs.unlinkSync(lockPath); }
}
module.exports = { buildNativeScroll };
if (require.main === module) buildNativeScroll(process.argv[2] || process.arch);
