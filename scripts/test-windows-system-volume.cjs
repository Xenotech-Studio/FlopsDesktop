const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createWindowsVolumeApi } = require('../main/windowsSystemVolume');
test('unavailable helper fails without loading native code into host', () => {
  const api = createWindowsVolumeApi(path.join(__dirname, 'missing-volume.exe'));
  assert.throws(() => api.snapshot());
  for (const [id, v] of [['bad', .5], ['0000', NaN], ['0000', 1.1]]) assert.throws(() => api.set(id, v));
});
test('Windows packaging includes standalone helper outside asar', () => {
  assert.deepEqual(require('../package.json').build.win.extraResources.find(r=>r.to==='system-volume/system-volume.exe'), {
    from: 'native/system-volume/bin/x64/system-volume.exe', to: 'system-volume/system-volume.exe',
  });
  assert.match(fs.readFileSync(require.resolve('./build-windows-system-volume.cjs'), 'utf8'), /\/MT/);
});
