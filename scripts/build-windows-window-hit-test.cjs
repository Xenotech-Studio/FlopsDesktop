'use strict';

const path = require('node:path');
const {
  PE_MACHINE,
  WINDOWS_TOOLCHAIN_SPECS,
  buildWindowsNativeExe,
  parseWindowsEnvBlock,
  readPeMachine,
  resolveMsvcEnv,
} = require('./windows-msvc-helper.cjs');

function buildWindowsWindowHitTest(arch = process.arch, options = {}) {
  return buildWindowsNativeExe({
    name: 'window-hit-test',
    archLabel: 'window-hit-test',
    arch,
    outDir: options.outDir || path.resolve(__dirname, '../native/window-hit-test/bin', arch),
    exeName: 'window-hit-test.exe',
    objName: 'window-hit-test.obj',
    sourceFile: options.sourceFile || path.resolve(__dirname, '../native/window-hit-test/windows.cc'),
    compileFlags: ['/nologo', '/std:c++17', '/EHsc', '/MT', '/O2'],
    linkLibs: ['user32.lib', 'dwmapi.lib'],
    strictEnvVar: 'FLOPS_WINDOW_HIT_TEST_STRICT',
    degradedMessage:
      'Same-window tab drag and desktop tear-off remain active, while cross-window OS occlusion ' +
      'verification will fail-closed with an explicit notice until Visual Studio C++ Build Tools build window-hit-test.exe.',
    options,
  });
}

module.exports = {
  PE_MACHINE,
  WINDOWS_TOOLCHAIN_SPECS,
  buildWindowsWindowHitTest,
  parseWindowsEnvBlock,
  readPeMachine,
  resolveMsvcEnv,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const arch = args.find((arg) => !arg.startsWith('-'));
  buildWindowsWindowHitTest(arch || process.arch, strict ? { strict: true } : {});
}
