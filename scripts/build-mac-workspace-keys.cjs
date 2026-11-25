'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Never overwrite a mapped Mach-O inode in place. Stage, verify architecture,
// ad-hoc sign, verify signature, then atomically rename into bin/<arch>/.
// electron-builder re-signs unpacked Mach-O files with the release Developer ID.
function publishNativeWorkspaceKeys(source, target, arch, run = execFileSync) {
  const expectedSlice = arch === 'x64' ? 'x86_64' : arch;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(target), '.workspace-keys-stage-'));
  const stagedFile = path.join(stage, 'workspace_key_monitor.node');
  try {
    fs.copyFileSync(source, stagedFile, fs.constants.COPYFILE_EXCL);
    const slices = String(run('/usr/bin/lipo', ['-archs', stagedFile], { encoding: 'utf8' })).trim().split(/\s+/);
    if (!slices.includes(expectedSlice)) {
      throw new Error(`Workspace key monitor arch mismatch: need ${expectedSlice}, got ${slices.join(', ')}`);
    }
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', stagedFile], { stdio: 'inherit' });
    run('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', stagedFile], { stdio: 'inherit' });
    fs.renameSync(stagedFile, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function buildMacWorkspaceKeys(arch = process.arch) {
  if (process.platform !== 'darwin') return;
  if (!['arm64', 'x64'].includes(arch)) {
    throw new Error(`Unsupported mac-workspace-keys architecture: ${arch}`);
  }
  const root = path.resolve(__dirname, '..');
  const nativeDir = path.join(root, 'native/mac-workspace-keys');
  const lockPath = path.join(nativeDir, `.build-lock-${arch}`);
  const lock = fs.openSync(lockPath, 'wx');
  const tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-mac-workspace-keys-${arch}-`));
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
    const compiled = path.join(tempBuildDir, 'workspace_key_monitor.node');
    execFileSync(
      'xcrun',
      [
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
        path.join(nativeDir, 'workspace_key_monitor.mm'),
        '-framework',
        'AppKit',
        '-framework',
        'Carbon',
        '-o',
        compiled,
      ],
      { stdio: 'inherit' },
    );
    const target = path.join(nativeDir, 'bin', arch, 'workspace_key_monitor.node');
    publishNativeWorkspaceKeys(compiled, target, arch);
  } finally {
    fs.rmSync(tempBuildDir, { recursive: true, force: true });
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

module.exports = { buildMacWorkspaceKeys, publishNativeWorkspaceKeys };
if (require.main === module) buildMacWorkspaceKeys(process.argv[2] || process.arch);
