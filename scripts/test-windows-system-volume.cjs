const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createWindowsVolumeApi, createWindowsVolumeController } = require('../main/windowsSystemVolume');
const {
  PE_MACHINE,
  buildWindowsSystemVolume,
  readPeMachine,
} = require('./build-windows-system-volume.cjs');

function writeMinimalPe(filePath, machine) {
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x40, 0x3c);
  buf[0x40] = 0x50; // 'P'
  buf[0x41] = 0x45; // 'E'
  buf.writeUInt16LE(machine, 0x44);
  fs.writeFileSync(filePath, buf);
}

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

test('readPeMachine validates x64 and arm64 PE headers and rejects non-PE files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-pe-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const x64Exe = path.join(dir, 'x64.exe');
  const arm64Exe = path.join(dir, 'arm64.exe');
  const junk = path.join(dir, 'junk.bin');
  writeMinimalPe(x64Exe, PE_MACHINE.x64);
  writeMinimalPe(arm64Exe, PE_MACHINE.arm64);
  fs.writeFileSync(junk, 'not-a-pe-file');
  assert.equal(readPeMachine(x64Exe), PE_MACHINE.x64);
  assert.equal(readPeMachine(arm64Exe), PE_MACHINE.arm64);
  assert.equal(readPeMachine(junk), null);
});

test('Windows arm64 builds native ARM64 PE via MSVC ARM64 toolchain and falls back from arm64 to amd64_arm64', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-win-arm64-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vsInstall = 'C:\\Program Files\\Microsoft Visual Studio\\2022\\BuildTools';
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  const vcvarsAll = `${vsInstall}\\VC\\Auxiliary\\Build\\vcvarsall.bat`;
  const vcvarsCalls = [];
  let clInvocation = null;

  const result = buildWindowsSystemVolume('arm64', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    outDir: dir,
    existsSyncFn: p => p === vswhere || p === vcvarsAll,
    execFileSyncFn: (cmd, args, opts) => {
      if (cmd === vswhere) {
        assert.ok(args.includes('Microsoft.VisualStudio.Component.VC.Tools.ARM64'));
        return vsInstall + '\r\n';
      }
      assert.equal(cmd, 'cl.exe');
      assert.ok(args.includes('/MT'));
      assert.equal(opts.env.VSCMD_ARG_TGT_ARCH, 'arm64');
      clInvocation = args;
      const feArg = args.find(a => a.startsWith('/Fe:'));
      writeMinimalPe(feArg.slice(4), PE_MACHINE.arm64);
      return '';
    },
    execSyncFn: cmd => {
      vcvarsCalls.push(cmd);
      if (cmd.includes('" arm64 ')) throw new Error('native arm64 host compiler not installed');
      return 'INCLUDE=C:\\VS\\include\r\nPATH=C:\\VS\\bin\\Hostx64\\arm64\r\nVSCMD_ARG_TGT_ARCH=arm64\r\n';
    },
  });

  assert.equal(result.built, true);
  assert.equal(result.arch, 'arm64');
  assert.equal(result.degraded, false);
  assert.equal(vcvarsCalls.length, 2);
  assert.match(vcvarsCalls[0], /vcvarsall\.bat" arm64 /);
  assert.match(vcvarsCalls[1], /vcvarsall\.bat" amd64_arm64 /);
  assert.ok(clInvocation);
  assert.equal(readPeMachine(path.join(dir, 'system-volume.exe')), PE_MACHINE.arm64);
});

test('Windows arm64 rejects mismatched PE architecture and never publishes x64 binary into arm64 slot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-win-arm64-mismatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(
    () => buildWindowsSystemVolume('arm64', {
      platform: 'win32',
      env: { INCLUDE: 'C:\\VS\\include', VSCMD_ARG_TGT_ARCH: 'arm64' },
      outDir: dir,
      execFileSyncFn: (_cmd, args) => {
        const feArg = args.find(a => a.startsWith('/Fe:'));
        writeMinimalPe(feArg.slice(4), PE_MACHINE.x64);
        return '';
      },
    }),
    /PE architecture mismatch for arm64/,
  );
  assert.equal(fs.existsSync(path.join(dir, 'system-volume.exe')), false);
});

test('Windows arm64 degrades cleanly in dev mode without deleting user binaries, reuses valid arm64 PE, and fails in strict mode', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-win-arm64-degrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [];

  // 1) No existing binary + missing ARM64 MSVC -> degrades cleanly
  const devResult = buildWindowsSystemVolume('arm64', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    outDir: dir,
    existsSyncFn: p => p === path.join(dir, 'system-volume.exe') && fs.existsSync(p),
    warn: msg => warnings.push(msg),
  });
  assert.equal(devResult.built, false);
  assert.equal(devResult.reused, false);
  assert.equal(devResult.degraded, true);
  assert.equal(devResult.reason, 'vswhere-missing');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /system-volume attenuation will be disabled/);

  // 2) Existing valid ARM64 binary + missing toolchain -> preserves & reuses existing binary (never deletes!)
  const existingExe = path.join(dir, 'system-volume.exe');
  writeMinimalPe(existingExe, PE_MACHINE.arm64);
  const reusedResult = buildWindowsSystemVolume('arm64', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    outDir: dir,
    existsSyncFn: p => p === existingExe && fs.existsSync(p),
    warn: msg => warnings.push(msg),
  });
  assert.equal(reusedResult.built, false);
  assert.equal(reusedResult.reused, true);
  assert.equal(reusedResult.degraded, false);
  assert.equal(fs.existsSync(existingExe), true);

  // 3) Existing mismatched (x64) binary in arm64 slot + missing toolchain -> NEVER deletes user file, warns & degrades, and runtime rejects it
  writeMinimalPe(existingExe, PE_MACHINE.x64);
  const mismatchResult = buildWindowsSystemVolume('arm64', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    outDir: dir,
    existsSyncFn: p => p === existingExe && fs.existsSync(p),
    warn: msg => warnings.push(msg),
  });
  assert.equal(mismatchResult.built, false);
  assert.equal(mismatchResult.degraded, true);
  assert.equal(mismatchResult.existingMismatch, true);
  assert.equal(fs.existsSync(existingExe), true, 'must never delete an existing user binary');
  assert.equal(
    createWindowsVolumeController(existingExe, path.join(dir, 'journal.json'), { platform: 'win32', arch: 'arm64' }),
    null,
    'runtime must refuse mismatched PE architecture without deleting user file',
  );

  // 4) Strict mode throws clearly when toolchain is missing
  assert.throws(
    () => buildWindowsSystemVolume('arm64', {
      platform: 'win32',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      outDir: dir,
      strict: true,
      existsSyncFn: () => false,
    }),
    /Cannot build Windows arm64 system-volume helper/,
  );

  // 5) Real compiler failure when ARM64 toolchain IS present must never be swallowed.
  assert.throws(
    () => buildWindowsSystemVolume('arm64', {
      platform: 'win32',
      env: { INCLUDE: 'C:\\VS\\include', VSCMD_ARG_TGT_ARCH: 'arm64' },
      outDir: dir,
      execFileSyncFn: () => { throw new Error('syntax error C2059'); },
    }),
    /syntax error C2059/,
  );
});

test('Windows x64 builds native x64 PE via vcvars64.bat, remains strict, and unsupported arches still throw', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-win-x64-strict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vsInstall = 'C:\\Program Files\\Microsoft Visual Studio\\2022\\BuildTools';
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  const vcvars64 = `${vsInstall}\\VC\\Auxiliary\\Build\\vcvars64.bat`;
  const x64Built = buildWindowsSystemVolume('x64', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    outDir: dir,
    existsSyncFn: p => p === vswhere || p === vcvars64,
    execFileSyncFn: (cmd, args) => {
      if (cmd === vswhere) {
        assert.ok(args.includes('Microsoft.VisualStudio.Component.VC.Tools.x86.x64'));
        return vsInstall + '\r\n';
      }
      assert.equal(cmd, 'cl.exe');
      const feArg = args.find(a => a.startsWith('/Fe:'));
      writeMinimalPe(feArg.slice(4), PE_MACHINE.x64);
      return '';
    },
    execSyncFn: cmd => {
      assert.match(cmd, /vcvars64\.bat"/);
      return 'INCLUDE=C:\\VS\\include\r\nPATH=C:\\VS\\bin\\Hostx64\\x64\r\nVSCMD_ARG_TGT_ARCH=x64\r\n';
    },
  });
  assert.equal(x64Built.built, true);
  assert.equal(readPeMachine(path.join(dir, 'system-volume.exe')), PE_MACHINE.x64);

  // An active x64 Developer Command Prompt must NOT be reused when targeting arm64.
  const armDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-win-arm64-no-x64-env-'));
  t.after(() => fs.rmSync(armDir, { recursive: true, force: true }));
  const degraded = buildWindowsSystemVolume('arm64', {
    platform: 'win32',
    env: { INCLUDE: 'C:\\VS\\include', VSCMD_ARG_TGT_ARCH: 'x64', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    outDir: armDir,
    existsSyncFn: () => false,
    warn: () => {},
  });
  assert.equal(degraded.built, false);
  assert.equal(degraded.degraded, true);

  assert.throws(
    () => buildWindowsSystemVolume('x64', {
      platform: 'win32',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      outDir: dir,
      existsSyncFn: () => false,
    }),
    /Cannot build Windows x64 system-volume helper/,
  );
  assert.throws(
    () => buildWindowsSystemVolume('ia32', { platform: 'win32', outDir: dir }),
    /Unsupported Windows volume architecture: ia32/,
  );
});

test('missing Windows helper degrades honestly at runtime without spawning worker while preserving tab mute', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-win-missing-rt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missingExe = path.join(dir, 'system-volume.exe');
  assert.equal(createWindowsVolumeController(missingExe, path.join(dir, 'journal.json')), null);

  const { EventEmitter } = require('node:events');
  const vm = require('node:vm');
  const app = new EventEmitter();
  app.whenReady = () => Promise.resolve();
  app.getPath = () => dir;
  app.isPackaged = false;
  const proc = new EventEmitter();
  proc.platform = 'win32';
  proc.arch = 'arm64';
  const handlers = {};
  const muted = [];
  const context = {
    module: { exports: {} },
    __dirname: path.resolve(__dirname, '../main'),
    process: proc,
    console: { warn: () => {} },
    require: name => name === './windowsSystemVolume' ? require('../main/windowsSystemVolume') : require(name),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../main/systemVolume'), 'utf8'), context);
  context.module.exports.registerSystemVolume({
    app,
    ipcMain: { handle: (k, fn) => { handlers[k] = fn; } },
    setDictationMuted: value => muted.push(value),
  });
  await Promise.resolve();
  const owner = new EventEmitter();
  const startResult = handlers['system-volume:start']({ sender: owner }, { session: 'arm64-s1' });
  assert.deepEqual({ ...startResult }, { ok: true, systemVolume: false });
  assert.deepEqual(muted, [true]);
  handlers['system-volume:stop']({ sender: owner }, { session: 'arm64-s1' });
  assert.deepEqual(muted, [true, false]);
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
