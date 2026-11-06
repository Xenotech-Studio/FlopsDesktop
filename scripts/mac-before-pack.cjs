'use strict';
// Preserve the existing notarization credential gate, then build both slices.
module.exports = function beforePack(context) {
  require('./mac-notarization.cjs').beforePack(context);
  if (context.electronPlatformName === 'darwin') require('./build-voice-capture.cjs').buildVoiceCapture();
};
