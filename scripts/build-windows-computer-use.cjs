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

function buildWindowsComputerUse(arch = process.arch, options = {}) {
  return buildWindowsNativeExe({
    name: 'computer-use',
    archLabel: 'computer-use',
    arch,
    outDir: options.outDir || path.resolve(__dirname, '../native/computer-use/bin', arch),
    exeName: 'computer-use.exe',
    objName: 'computer-use.obj',
    sourceFile: options.sourceFile || path.resolve(__dirname, '../native/computer-use/windows.cc'),
    compileFlags: ['/nologo', '/std:c++17', '/EHsc', '/MT', '/O2'],
    linkLibs: ['user32.lib', 'advapi32.lib', 'ole32.lib', 'oleaut32.lib', 'uuid.lib'],
    strictEnvVar: 'FLOPS_COMPUTER_USE_STRICT',
    degradedMessage:
      'Computer Use will report native helper unavailable in settings and capability health ' +
      'until Visual Studio ARM64 C++ Build Tools are installed.',
    options,
  });
}

module.exports = {
  PE_MACHINE,
  WINDOWS_TOOLCHAIN_SPECS,
  buildWindowsComputerUse,
  parseWindowsEnvBlock,
  readPeMachine,
  resolveMsvcEnv,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const arch = args.find(arg => !arg.startsWith('-'));
  buildWindowsComputerUse(arch || process.arch, strict ? { strict: true } : {});
}
