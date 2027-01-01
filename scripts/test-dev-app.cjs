'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bundleInfo, developmentSwitches, PRESENTATION_DIAGNOSTICS_ENV } = require('./dev-app.cjs');
const { inspectStartup, preflight } = require('./check-dev-idle.cjs');
const { runMacDev, waitForWebpack } = require('./dev.cjs');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const pkg = require('../package.json');
test('development identity and icon follow release configuration', () => {
  const info = bundleInfo(pkg);
  assert.equal(info.CFBundleIdentifier, 'studio.xenotech.flopsdesktop');
  assert.equal(info.CFBundleName, pkg.build.productName);
  assert.equal(info.CFBundleDisplayName, pkg.build.productName);
  assert.equal(info.NSMicrophoneUsageDescription, pkg.build.mac.extendInfo.NSMicrophoneUsageDescription);
  assert.equal(info.CFBundleIconFile, 'flops.icns');
});
test('both development commands use the same interactive preflight', () => {
  assert.equal(pkg.scripts.predev, 'node scripts/check-dev-idle.cjs');
  assert.equal(pkg.scripts.dev, 'node scripts/dev.cjs');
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

const lock = { pid: 42, port: 18300, exe: '/bin/python3', launcher: 'desktop-dev' };
const core = { pid: 42, owned: true, executable: 'python3', command: '/bin/python3 /repo/FlopsDesktop/python_core/runtime.py' };
const desktop = { pid: 23, owned: true, executable: 'FlopsDesktop', command: '/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop' };
const scan = (options = {}) => inspectStartup({
  processes: () => [core], owners: port => port === 18300 ? [42] : [],
  getLock: () => lock, getHealth: async () => ({ ok: true, ...lock }), ...options,
});

test('only a healthy development Core with matching identity is reused without a prompt', async () => {
  assert.deepEqual(await scan(), { conflicts: [], reusablePid: 42 });
  await preflight({ scan, ask: () => assert.fail('unexpected prompt') });
  for (const health of [null, { ...lock, ok: false }, { ...lock, pid: 43 }, { ...lock, port: 1 },
    { ...lock, exe: '/other' }, { ...lock, launcher: 'cli' }]) {
    const result = await scan({ getHealth: async () => health && { ok: true, ...health } });
    assert.equal(result.reusablePid, undefined);
    assert.equal(result.conflicts[0].pid, 42);
  }
  for (const options of [{ getLock: () => null }, { owners: () => [42, 43] }, { owners: () => [] }]) {
    assert.ok((await scan(options)).conflicts.length);
  }
});

test('an installed Core requires confirmation even when healthy', async () => {
  const installed = { ...lock, launcher: 'desktop-packaged' };
  const options = { getLock: () => installed, getHealth: async () => ({ ok: true, ...installed }) };
  const { conflicts, reusablePid } = await scan(options);
  assert.equal(reusablePid, undefined);
  assert.match(conflicts[0].label, /desktop-packaged/);
  let stopped = false;
  await preflight({
    scan: () => stopped ? { conflicts: [] } : scan(options),
    ask: question => {
      assert.match(question, /desktop-packaged.*PID 42/);
      return true;
    },
    stop: target => {
      assert.equal(target.pid, 42);
      stopped = true;
    },
  });
  assert.equal(stopped, true);
});

test('only identified Desktop instances and this project’s webpack are offered for stopping', async () => {
  const instances = [
    desktop,
    { ...desktop, pid: 24, executable: 'Electron', command: '/repo/FlopsDesktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .' },
    { ...desktop, pid: 25, executable: 'Electron', command: '/repo/node_modules/.flops-dev-apps/run-x/FlopsDesktop.app/Contents/MacOS/Electron .' },
    { ...desktop, pid: 26, command: desktop.command + ' --type=renderer' },
    { ...desktop, pid: 27, command: desktop.command + ' --flops-identity-probe' },
    { ...desktop, pid: 30, executable: 'python3', command: '/bin/python3 -c ' + desktop.command },
    { ...desktop, pid: 28, executable: 'node', command: 'webpack' },
    { ...desktop, pid: 29, command: 'Code Helper' },
  ];
  const { conflicts, reusablePid } = await scan({
    processes: () => [...instances, core], checkWebpack: true,
    owners: port => port === 4000 ? [28, 29] : [42], webpack: item => item.command === 'webpack',
  });
  assert.deepEqual(conflicts.map(item => item.pid), [23, 24, 25, 28]);
  assert.equal(reusablePid, 42);
});

test('repository Electron probes do not conflict with yarn dev', async () => {
  const executable = '/repo/FlopsDesktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
  const processes = () => [
    { ...desktop, pid: 74690, executable: 'Electron', command: executable + ' -e mock' },
    { ...desktop, pid: 91245, executable: 'Electron', command: executable + ' tests/aux-workspace-real-wiring-electron.cjs' },
    { ...desktop, pid: 91250, executable: 'Electron', command: executable + ' /repo/FlopsDesktop/tests/aux-workspace-real-wiring-electron.cjs' },
    { ...desktop, pid: 91212, executable: 'Electron', command: executable + ' /tmp/capture_pin_left.cjs' },
    { ...desktop, pid: 25, executable: 'Electron', command: '/repo/FlopsDesktop.app/Contents/MacOS/Electron /repo/FlopsDesktop --flops-development-instance' },
    core,
  ];
  const { conflicts, reusablePid } = await scan({ processes });
  assert.deepEqual(conflicts.map(item => item.pid), [25]);
  assert.equal(reusablePid, 42);
});

test('cancellation leaves everything running, confirmation stops only listed conflicts', async () => {
  let running = [desktop, core];
  const check = () => scan({ processes: () => running });
  const stopped = [];
  const stop = item => {
    stopped.push(item.pid);
    running = running.filter(entry => entry.pid !== item.pid);
  };
  await assert.rejects(preflight({ scan: check, ask: () => false, stop }), /已取消/);
  assert.deepEqual(stopped, []);
  await preflight({ scan: check, ask: question => {
    assert.match(question, /PID 23/);
    assert.doesNotMatch(question, /PID 42/);
    return true;
  }, stop });
  assert.deepEqual(stopped, [23]);
  assert.equal((await check()).reusablePid, 42);
});

test('unknown listeners are never stopped', async () => {
  const stop = () => assert.fail('unexpected stop');
  await assert.rejects(preflight({
    scan: () => scan({ processes: () => [], getHealth: async () => null }), stop,
  }), /未知进程/);
});

test('a transient PID after shutdown clears without a second prompt', async () => {
  let stopped = false;
  let checks = 0;
  const prompts = [];
  await preflight({
    scan: () => {
      const conflicts = !stopped ? [desktop] : ++checks === 1 ? [{ ...desktop, pid: 62771 }] : [];
      return { conflicts };
    },
    ask: question => { prompts.push(question); return true; },
    stop: target => { assert.equal(target.pid, desktop.pid); stopped = true; },
  });
  assert.equal(prompts.length, 1);
  assert.ok(stopped);
});

test('a persistent replacement requires its own confirmation', async () => {
  let current = desktop;
  const prompts = [];
  await assert.rejects(preflight({
    scan: () => ({ conflicts: [current] }),
    ask: question => { prompts.push(question); return prompts.length === 1; },
    stop: target => {
      assert.equal(target.pid, desktop.pid);
      current = { ...desktop, pid: 62771 };
    },
  }), /已取消/);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /PID 62771/);
});

test('webpack readiness ignores another listener and accepts the matching IPv4 server', async () => {
  const addresses = [];
  await waitForWebpack(new AbortController().signal, 'current', async address => {
    addresses.push(address);
    const id = address.includes('::1') ? 'other' : 'current';
    return new Response(null, { headers: { 'X-Flops-Dev-Server': id } });
  });
  assert.deepEqual(addresses, ['http://[::1]:4000', 'http://127.0.0.1:4000']);
});

test('webpack receives only one pending request during compilation', async () => {
  const controller = new AbortController();
  let requests = 0;
  const waiting = waitForWebpack(controller.signal, 'current', async (_, { method, signal }) => {
    assert.equal(method, 'HEAD');
    requests++;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw signal.reason;
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  controller.abort();
  await waiting;
  assert.equal(requests, 1);
});

test('Ctrl+C closes the Electron control pipe and stops this run’s webpack', async () => {
  const signals = new EventEmitter();
  const webpack = Object.assign(new EventEmitter(), { pid: 17, exitCode: null, signalCode: null });
  const electron = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  electron.stdin.resume();
  electron.stdin.on('end', () => electron.emit('exit', 0, null));
  const stopped = [];
  await runMacDev({
    signals, start: () => webpack, waitForReady: async () => {},
    launch: async options => {
      assert.equal(options.supervised, true);
      setImmediate(() => signals.emit('SIGINT'));
      return electron;
    },
    stopWebpack: pid => {
      stopped.push(pid);
      webpack.emit('exit', 0, null);
    },
  });
  assert.deepEqual(stopped, [17]);
  assert.equal(electron.stdin.writableEnded, true);
  assert.equal(signals.listenerCount('SIGINT'), 0);
});
