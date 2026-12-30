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

function buildWindowsSystemVolume(arch = process.arch, options = {}) {
  return buildWindowsNativeExe({
    name: 'system-volume',
    archLabel: 'volume',
    arch,
    outDir: options.outDir || path.resolve(__dirname, '../native/system-volume/bin', arch),
    exeName: 'system-volume.exe',
    objName: 'volume.obj',
    sourceFile: options.sourceFile || path.resolve(__dirname, '../native/system-volume/windows.cc'),
    compileFlags: ['/nologo', '/std:c++17', '/EHsc', '/MT', '/O2'],
    linkLibs: ['ole32.lib'],
    strictEnvVar: 'FLOPS_SYSTEM_VOLUME_STRICT',
    degradedMessage:
      'voice dictation and tab mute remain active, while Windows system-volume attenuation will be disabled ' +
      'until Visual Studio ARM64 C++ Build Tools are installed.',
    options,
  });
}

module.exports = {
  PE_MACHINE,
  WINDOWS_TOOLCHAIN_SPECS,
  buildWindowsSystemVolume,
  parseWindowsEnvBlock,
  readPeMachine,
  resolveMsvcEnv,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const arch = args.find(arg => !arg.startsWith('-'));
  buildWindowsSystemVolume(arch || process.arch, strict ? { strict: true } : {});
}
