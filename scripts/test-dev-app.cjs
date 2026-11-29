'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bundleInfo, assertNoSharedRuntime, developmentSwitches, PRESENTATION_DIAGNOSTICS_ENV } = require('./dev-app.cjs');
const idlePort = () => ({ status: 1, stdout: '', stderr: '' });
const pkg = require('../package.json');
test('development identity and icon follow release configuration', () => {
  const info = bundleInfo(pkg);
  assert.equal(info.CFBundleIdentifier, 'studio.xenotech.flopsdesktop');
  assert.equal(info.CFBundleName, pkg.build.productName);
  assert.equal(info.CFBundleDisplayName, pkg.build.productName);
  assert.equal(info.NSMicrophoneUsageDescription, pkg.build.mac.extendInfo.NSMicrophoneUsageDescription);
  assert.equal(info.CFBundleIconFile, 'flops.icns');
});
test('existing installed, legacy dev, new dev, and persistent core block startup', () => {
  for (const command of ['/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop',
    '/repo/FlopsDesktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .',
    '/repo/node_modules/.flops-dev-apps/run-x/FlopsDesktop.app/Contents/MacOS/Electron .',
    'python /repo/FlopsDesktop/python_core/runtime.py']) {
    assert.throws(() => assertNoSharedRuntime(() => `123 ${command}`, idlePort), /nothing was stopped/);
  }
  assert.doesNotThrow(() => assertNoSharedRuntime(() => '123 /Applications/Other.app/Contents/MacOS/Other', idlePort));
  assert.throws(() => assertNoSharedRuntime(() => { throw Error('ps failed'); }), /ps failed/);
});
test('normal and force development commands never invoke process cleanup', () => {
  assert(!pkg.scripts.predev.includes('kill'));
  assert(!pkg.scripts.dev.includes('electron .'));
  assert.equal(pkg.scripts['dev:force'], 'yarn dev');
});

test('development diagnostics forwards only the explicit allowlisted switch', () => {
  assert.deepEqual(developmentSwitches({}), ['--flops-development-instance']);
  assert.deepEqual(developmentSwitches({ [PRESENTATION_DIAGNOSTICS_ENV]: '1' }), [
    '--flops-development-instance', '--cobrowser-presentation-diagnostics',
  ]);
  for (const value of ['0', 'true', 'yes', '--remote-debugging-port=9222']) {
    assert.deepEqual(developmentSwitches({ [PRESENTATION_DIAGNOSTICS_ENV]: value }), ['--flops-development-instance']);
  }
});

test('occupied or uncertain runtime port refuses startup', () => {
  for (const result of [{status:0,stdout:'42'}, {status:1,stderr:'denied'}, {status:null,error:Error('timeout')}]) {
    assert.throws(() => assertNoSharedRuntime(() => '', () => result));
  }
});
