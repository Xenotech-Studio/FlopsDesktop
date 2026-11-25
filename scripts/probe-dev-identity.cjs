'use strict';
// Run only inside the prepared app, with a fresh --user-data-dir. No product imports.
const { app } = require('electron');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
assert(process.argv.includes('--flops-identity-probe'));
assert(app.commandLine.getSwitchValue('user-data-dir').startsWith('/tmp/flops-probe-'));
app.whenReady().then(() => {
  const bundle = path.resolve(process.execPath, '../../..');
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }));
  const native = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
    `ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${process.pid}); JSON.stringify({id:ObjC.unwrap(a.bundleIdentifier),name:ObjC.unwrap(a.localizedName),path:ObjC.unwrap(a.bundleURL.path)})`], { encoding: 'utf8' }).trim();
  const identity = JSON.parse(native);
  assert.equal(identity.id, 'studio.xenotech.flopsdesktop');
  assert.equal(identity.name, 'FlopsDesktop');
  assert.equal(identity.path, bundle);
  assert.equal(app.isPackaged, false);
  assert.deepEqual(fs.readFileSync(path.join(bundle, 'Contents/Resources', info.CFBundleIconFile)),
    fs.readFileSync(path.join(__dirname, '..', require('../package.json').build.mac.icon)));
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  console.log(JSON.stringify({ pid: process.pid, executable: process.execPath, native: identity,
    isPackaged: app.isPackaged, userData: app.getPath('userData'), icon: info.CFBundleIconFile }, null, 2));
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
