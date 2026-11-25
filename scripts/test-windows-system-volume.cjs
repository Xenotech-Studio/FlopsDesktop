const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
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

test('Windows worker stays idle and restores volume on close without blocking the caller', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-volume-worker-'));
  try {
    fs.writeFileSync(path.join(dir, 'scalar'), '0.5');
    fs.writeFileSync(path.join(dir, 'snapshot'), [
      "const fs = require('node:fs');",
      "fs.appendFileSync('snapshots', '.');",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);",
      "console.log(['0061', fs.readFileSync('scalar', 'utf8'), '0', '1'].join('\t'));",
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'set'), [
      "const fs = require('node:fs');",
      "require('node:assert/strict').ok(fs.existsSync('journal.json'));",
      "fs.writeFileSync('scalar', process.argv[3]);",
    ].join('\n'));

    const script = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { setTimeout: wait } = require('node:timers/promises');
      const { createWindowsVolumeController } = require(process.argv[1]);
      const journal = path.resolve('journal.json');
      const controller = createWindowsVolumeController(process.execPath, journal);
      async function run() {
        try {
          await wait(450);
          assert.equal(fs.existsSync('snapshots'), false);
          const start = controller.start();
          assert.equal(await Promise.race([start.then(() => 'started'), wait(20, 'timer')]), 'timer');
          assert.equal((await start).ok, true);
          assert.equal(Number(fs.readFileSync('scalar', 'utf8')), Math.fround(0.5 * 0.05));
          await controller.close();
          assert.equal(Number(fs.readFileSync('scalar', 'utf8')), 0.5);
          assert.deepEqual(JSON.parse(fs.readFileSync(journal, 'utf8')), []);
        } finally { await controller.close(); }
      }
      run().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    await promisify(execFile)(process.execPath, ['-e', script, require.resolve('../main/windowsSystemVolume')], {
      cwd: dir, timeout: 15000, windowsHide: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
