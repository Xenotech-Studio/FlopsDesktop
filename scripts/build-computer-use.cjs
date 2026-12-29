'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function publishNativeComputerUse(source, target, arch, run = execFileSync) {
  const expectedSlice = arch === 'x64' ? 'x86_64' : arch;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(target), '.computer-use-stage-'));
  const stagedFile = path.join(stage, 'computer_use.node');
  try {
    fs.copyFileSync(source, stagedFile, fs.constants.COPYFILE_EXCL);
    const slices = String(run('/usr/bin/lipo', ['-archs', stagedFile], { encoding: 'utf8' })).trim().split(/\s+/);
    if (!slices.includes(expectedSlice)) {
      throw new Error(`Computer Use addon arch mismatch: need ${expectedSlice}, got ${slices.join(', ')}`);
    }
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', stagedFile], { stdio: 'inherit' });
    run('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', stagedFile], { stdio: 'inherit' });
    fs.renameSync(stagedFile, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function buildComputerUse(arch = process.arch) {
  if (process.platform === 'win32') {
    return require('./build-windows-computer-use.cjs').buildWindowsComputerUse(arch);
  }
  if (process.platform !== 'darwin') return;
  if (!['arm64', 'x64'].includes(arch)) {
    throw new Error(`Unsupported computer-use architecture: ${arch}`);
  }
  const root = path.resolve(__dirname, '..');
  const nativeDir = path.join(root, 'native/computer-use');
  const lockPath = path.join(nativeDir, `.build-lock-${arch}`);
  const lock = fs.openSync(lockPath, 'wx');
  const tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-computer-use-${arch}-`));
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
    const compiled = path.join(tempBuildDir, 'computer_use.node');
    const compileArgs = [
      'clang++',
      '-std=c++17',
      '-ObjC++',
      '-fobjc-arc',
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
      'AppKit',
      '-framework',
      'ApplicationServices',
      '-framework',
      'CoreGraphics',
      '-framework',
      'CoreFoundation',
      '-framework',
      'Carbon',
      '-framework',
      'IOKit',
      '-framework',
      'Security',
      '-framework',
      'ImageIO',
      '-weak_framework',
      'ScreenCaptureKit',
      '-o',
      compiled,
    ];
    execFileSync('xcrun', compileArgs, { stdio: 'inherit' });
    const target = path.join(nativeDir, 'bin', arch, 'computer_use.node');
    publishNativeComputerUse(compiled, target, arch);
  } finally {
    fs.rmSync(tempBuildDir, { recursive: true, force: true });
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

module.exports = { buildComputerUse, publishNativeComputerUse };
if (require.main === module) buildComputerUse(process.argv[2] || process.arch);
