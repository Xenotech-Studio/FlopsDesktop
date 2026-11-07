'use strict';
// Preserve the existing notarization credential gate, then build both slices.
module.exports = function beforePack(context) {
  require('./mac-notarization.cjs').beforePack(context);
  if (context.electronPlatformName === 'win32') require('./build-windows-system-volume.cjs').buildWindowsSystemVolume(typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch]);
  if (context.electronPlatformName === 'darwin') require('./build-voice-capture.cjs').buildVoiceCapture();
  if (context.electronPlatformName === 'darwin') {
    const arch = typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch];
    require('./build-native-scroll.cjs').buildNativeScroll(arch);
    require('./build-system-volume.cjs').buildSystemVolume(arch);
  }
};
