'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Never overwrite a mapped Mach-O inode in place. Stage, verify architecture,
// ad-hoc sign, verify signature, then atomically rename into bin/<arch>/.
function publishNativeWindowHitTest(source, target, arch, run = execFileSync) {
  const expectedSlice = arch === 'x64' ? 'x86_64' : arch;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(target), '.window-hit-test-stage-'));
  const stagedFile = path.join(stage, 'window_hit_test.node');
  try {
    fs.copyFileSync(source, stagedFile, fs.constants.COPYFILE_EXCL);
    const slices = String(run('/usr/bin/lipo', ['-archs', stagedFile], { encoding: 'utf8' })).trim().split(/\s+/);
    if (!slices.includes(expectedSlice)) {
      throw new Error(`Window hit-test arch mismatch: need ${expectedSlice}, got ${slices.join(', ')}`);
    }
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', stagedFile], { stdio: 'inherit' });
    run('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', stagedFile], { stdio: 'inherit' });
    fs.renameSync(stagedFile, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function buildWindowHitTest(arch = process.arch) {
  if (process.platform === 'win32') {
    return require('./build-windows-window-hit-test.cjs').buildWindowsWindowHitTest(arch);
  }
  if (process.platform !== 'darwin') return { built: false, skipped: true };
  if (!['arm64', 'x64'].includes(arch)) {
    throw new Error(`Unsupported window-hit-test architecture: ${arch}`);
  }
  const root = path.resolve(__dirname, '..');
  const nativeDir = path.join(root, 'native/window-hit-test');
  const lockPath = path.join(nativeDir, `.build-lock-${arch}`);
  const lock = fs.openSync(lockPath, 'wx');
  const tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-window-hit-test-${arch}-`));
  try {
    const version = require(path.join(root, 'node_modules/electron/package.json')).version;
    const headers = path.join(os.homedir(), 'Library/Caches/node-gyp', version, 'include/node');
    if (!fs.existsSync(path.join(headers, 'node_api.h'))) {
      execFileSync(
        process.execPath,
        [require.resolve('node-gyp/bin/node-gyp.js'), 'install', `--target=${version}`, '--dist-url=https://electronjs.org/headers'],
        { stdio: 'inherit' },
      );
    }
    const clangArch = arch === 'x64' ? 'x86_64' : arch;
    const compiled = path.join(tempBuildDir, 'window_hit_test.node');
    execFileSync(
      'xcrun',
      [
        'clang++',
        '-std=c++17',
        '-ObjC++',
        '-O2',
        '-arch',
        clangArch,
        '-mmacosx-version-min=12.0',
        '-bundle',
        '-undefined',
        'dynamic_lookup',
        '-DNAPI_VERSION=8',
        '-I',
        headers,
        path.join(nativeDir, 'macos.mm'),
        '-framework',
        'CoreGraphics',
        '-framework',
        'CoreFoundation',
        '-o',
        compiled,
      ],
      { stdio: 'inherit' },
    );
    const target = path.join(nativeDir, 'bin', arch, 'window_hit_test.node');
    publishNativeWindowHitTest(compiled, target, arch);
    return { built: true, path: target };
  } finally {
    fs.rmSync(tempBuildDir, { recursive: true, force: true });
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

module.exports = { buildWindowHitTest, publishNativeWindowHitTest };
if (require.main === module) buildWindowHitTest(process.argv[2] || process.arch);
