const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
function buildSystemVolume(arch = process.arch) {
  if (process.platform === 'win32') return require('./build-windows-system-volume.cjs').buildWindowsSystemVolume(arch);
  if (process.platform !== 'darwin') return;
  if (!['arm64', 'x64'].includes(arch)) throw Error('Unsupported system-volume architecture');
  const root = path.resolve(__dirname, '..');
  const version = require('../node_modules/electron/package.json').version;
  const headers = path.join(require('node:os').homedir(), 'Library/Caches/node-gyp', version, 'include/node');
  if (!fs.existsSync(path.join(headers, 'node_api.h'))) {
    execFileSync(process.execPath, [require.resolve('node-gyp/bin/node-gyp.js'), 'install', `--target=${version}`, '--dist-url=https://electronjs.org/headers'], { stdio: 'inherit' });
  }
  const out = path.join(root, 'native/system-volume/bin', arch);
  fs.mkdirSync(out, { recursive: true });
  const target = path.join(out, 'system_volume.node');
  execFileSync('xcrun', ['clang++', '-std=c++17', '-arch', arch === 'x64' ? 'x86_64' : arch,
    '-mmacosx-version-min=12.0', '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8',
    '-I', headers, path.join(root, 'native/system-volume/volume.cc'),
    '-framework', 'CoreAudio', '-framework', 'CoreFoundation', '-o', target + '.tmp'], { stdio: 'inherit' });
  fs.renameSync(target + '.tmp', target);
}
module.exports = { buildSystemVolume };
if (require.main === module) buildSystemVolume(process.argv[2]);
