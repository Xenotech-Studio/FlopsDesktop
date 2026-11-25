'use strict';
const path = require('node:path');
const { verifyLinks, verifyMacArchitecture } = require('./bundle-portability.cjs');

// afterPack runs before signing: validation never rewrites a signed bundle.
module.exports = function afterPack(context) {
  if (context.electronPlatformName === 'darwin') {
    const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
    const arch = typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch];
    verifyLinks(app);
    verifyMacArchitecture(path.join(app, 'Contents/Resources/runtime/darwin/flops-core'), arch);
  } else {
    verifyLinks(path.join(context.appOutDir, 'resources/runtime'));
  }
};
