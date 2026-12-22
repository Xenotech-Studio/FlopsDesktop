'use strict';
const path = require('node:path');
const { verifyCertifiBundle, verifyLinks, verifyMacArchitecture } = require('./bundle-portability.cjs');

// afterPack runs before signing: validation never rewrites a signed bundle.
module.exports = function afterPack(context) {
  if (context.electronPlatformName === 'darwin') {
    const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
    const arch = typeof context.arch === 'string' ? context.arch : require('builder-util').Arch[context.arch];
    const bundle = path.join(app, 'Contents/Resources/runtime/darwin/flops-core');
    verifyLinks(app);
    verifyMacArchitecture(bundle, arch);
    verifyCertifiBundle(bundle);
  } else {
    const runtimeDir = path.join(context.appOutDir, 'resources/runtime');
    verifyLinks(runtimeDir);
    verifyCertifiBundle(path.join(runtimeDir, context.electronPlatformName, 'flops-core'));
  }
};
