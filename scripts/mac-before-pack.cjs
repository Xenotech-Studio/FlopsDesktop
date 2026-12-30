'use strict';
// Preserve the existing notarization credential gate, then build both slices.
module.exports = function beforePack(context) {
  if (context.electronPlatformName === 'darwin') {
    const arch = typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch];
    const bundle = require('node:path').join(context.packager.projectDir, 'build/runtime/darwin/flops-core');
    require('./bundle-portability.cjs').verifyLinks(bundle);
    require('./bundle-portability.cjs').verifyMacArchitecture(bundle, arch);
    require('./bundle-portability.cjs').verifyCertifiBundle(bundle);
  }
  require('./mac-notarization.cjs').beforePack(context);
  if (context.electronPlatformName === 'win32') {
    const winArch = typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch];
    require('./build-windows-system-volume.cjs').buildWindowsSystemVolume(winArch);
    require('./build-windows-computer-use.cjs').buildWindowsComputerUse(winArch);
    require('./build-windows-window-hit-test.cjs').buildWindowsWindowHitTest(winArch);
  }
  if (context.electronPlatformName === 'darwin') require('./build-voice-capture.cjs').buildVoiceCapture();
  if (context.electronPlatformName === 'darwin') {
    const arch = typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch];
    require('./build-native-scroll.cjs').buildNativeScroll(arch);
    require('./build-system-volume.cjs').buildSystemVolume(arch);
    require('./build-mac-workspace-keys.cjs').buildMacWorkspaceKeys(arch);
    require('./build-computer-use.cjs').buildComputerUse(arch);
    require('./build-window-hit-test.cjs').buildWindowHitTest(arch);
  }
};
