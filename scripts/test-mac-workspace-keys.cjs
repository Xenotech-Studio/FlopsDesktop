'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerNativeWorkspaceKeys } = require('../main/nativeWorkspaceKeys');
const { publishNativeWorkspaceKeys } = require('./build-mac-workspace-keys.cjs');

function setup({ platform = 'darwin', arch = 'arm64', failure = false } = {}) {
  const appHandlers = {};
  const winHandlers = {};
  let callback = null;
  let stopped = false;
  let resetCount = 0;
  let syncCount = 0;
  let attached = false;
  let loadedPath = '';
  const sent = [];
  const wc = {
    isDestroyed: () => false,
    send: (channel, data) => sent.push({ channel, data }),
  };
  const win = {
    webContents: wc,
    isDestroyed: () => false,
    isVisible: () => true,
    getNativeWindowHandle: () => Buffer.alloc(8),
    on: (name, fn) => { winHandlers[name] = fn; },
    once: (name, fn) => { winHandlers[name] = fn; },
    removeListener: (name, fn) => { if (winHandlers[name] === fn) delete winHandlers[name]; },
  };
  const app = {
    isPackaged: false,
    once: (name, fn) => { appHandlers[name] = fn; },
  };
  const service = registerNativeWorkspaceKeys({
    app,
    getMainWindow: () => win,
    platform,
    arch,
    load: (p) => {
      loadedPath = p;
      if (failure) throw new Error('fixture missing binary');
      return {
        start: (cb) => { callback = cb; return true; },
        setWindow: () => { attached = true; return 42; },
        resetPrefix: () => { resetCount++; },
        syncHotKeys: () => { syncCount++; },
        stop: () => { stopped = true; },
      };
    },
  });
  return {
    service,
    appHandlers,
    winHandlers,
    win,
    sent,
    emit: (data) => callback?.(data),
    get loadedPath() { return loadedPath; },
    get stopped() { return stopped; },
    get resetCount() { return resetCount; },
    get syncCount() { return syncCount; },
    get attached() { return attached; },
  };
}

test('routes normalized events only for attached visible main window and resets on blur/quit', () => {
  const f = setup({ arch: 'arm64' });
  assert.equal(f.service.available, true);
  assert.match(f.loadedPath, /native\/mac-workspace-keys\/bin\/arm64\/workspace_key_monitor\.node$/);

  // Before attach, windowNumber is null -> ignored.
  f.emit({ windowNumber: 42, type: 'keydown', code: 'Backquote', key: '`', metaKey: true });
  assert.equal(f.sent.length, 0);

  f.service.attach(f.win);
  assert.equal(f.attached, true);

  // Wrong windowNumber -> ignored (does not leak across windows).
  f.emit({ windowNumber: 99, type: 'keydown', code: 'Backquote', key: '`', metaKey: true });
  assert.equal(f.sent.length, 0);

  // Matching window -> forwarded via browser:navigation-key (including Command+Escape).
  f.emit({ windowNumber: 42, type: 'keydown', code: 'Backquote', key: '`', metaKey: true, shiftKey: false });
  f.emit({ windowNumber: 42, type: 'keydown', code: 'Digit1', key: '1', metaKey: true, shiftKey: false });
  f.emit({ windowNumber: 42, type: 'keyup', code: 'Backquote', key: '`', metaKey: true, shiftKey: false });
  f.emit({ windowNumber: 42, type: 'keydown', code: 'Escape', key: 'Escape', metaKey: true, shiftKey: false });
  assert.deepEqual(
    f.sent.map((m) => [m.channel, m.data.type, m.data.code, m.data.key, m.data.metaKey]),
    [
      ['browser:navigation-key', 'keydown', 'Backquote', '`', true],
      ['browser:navigation-key', 'keydown', 'Digit1', '1', true],
      ['browser:navigation-key', 'keyup', 'Backquote', '`', true],
      ['browser:navigation-key', 'keydown', 'Escape', 'Escape', true],
    ],
  );

  // Hidden window -> suppressed.
  f.win.isVisible = () => false;
  f.emit({ windowNumber: 42, type: 'keydown', code: 'Backquote', key: '`', metaKey: true });
  f.emit({ windowNumber: 42, type: 'keydown', code: 'Escape', key: 'Escape', metaKey: true });
  assert.equal(f.sent.length, 4);

  // Focus/show/hide/blur/quit lifecycle sync & cleanup.
  f.winHandlers.focus();
  f.winHandlers.show();
  f.winHandlers.hide();
  f.winHandlers.blur();
  assert.equal(f.resetCount, 2);
  assert.equal(f.syncCount, 4);
  f.appHandlers['will-quit']();
  assert.equal(f.stopped, true);
});

test('selects x64 binary path on Intel macOS and degrades cleanly on win32 or load failure', () => {
  const intel = setup({ arch: 'x64' });
  assert.equal(intel.service.available, true);
  assert.match(intel.loadedPath, /native\/mac-workspace-keys\/bin\/x64\/workspace_key_monitor\.node$/);

  for (const f of [setup({ platform: 'win32' }), setup({ platform: 'darwin', failure: true })]) {
    assert.equal(f.service.available, false);
    f.service.attach(f.win);
    assert.equal(f.attached, false);
  }
});

test('publish verifies target architecture, signs a fresh inode, and atomically replaces the binary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-keys-publish-'));
  try {
    const source = path.join(dir, 'source.node');
    const target = path.join(dir, 'workspace_key_monitor.node');
    fs.writeFileSync(source, 'new-bytes');
    fs.writeFileSync(target, 'old-bytes');
    const oldInode = fs.statSync(target).ino;
    const calls = [];
    publishNativeWorkspaceKeys(source, target, 'x64', (cmd, args) => {
      calls.push([cmd, args[0]]);
      assert.equal(fs.readFileSync(target, 'utf8'), 'old-bytes');
      if (cmd === '/usr/bin/lipo') return 'x86_64\n';
      return '';
    });
    assert.deepEqual(calls, [
      ['/usr/bin/lipo', '-archs'],
      ['/usr/bin/codesign', '--force'],
      ['/usr/bin/codesign', '--verify'],
    ]);
    assert.notEqual(fs.statSync(target).ino, oldInode);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new-bytes');

    // Architecture mismatch must abort without overwriting target.
    fs.writeFileSync(source, 'wrong-arch');
    assert.throws(() => publishNativeWorkspaceKeys(source, target, 'arm64', (cmd) => {
      if (cmd === '/usr/bin/lipo') return 'x86_64\n';
      return '';
    }), /arch mismatch/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new-bytes');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['source.node', 'workspace_key_monitor.node']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('packaging, gitignore, and release safety gates include native mac-workspace-keys', () => {
  const config = require('../package.json');
  assert.ok(config.build.asarUnpack.includes('native/mac-workspace-keys/bin/**/*.node'));
  assert.ok(config.build.files.includes('native/mac-workspace-keys/bin/**/*.node'));
  assert.match(config.scripts.prestart, /build-mac-workspace-keys/);
  assert.match(config.scripts.preelectron, /build-mac-workspace-keys/);
  assert.equal(config.scripts['build:mac-workspace-keys'], 'node scripts/build-mac-workspace-keys.cjs');
  assert.equal(config.build.mac.hardenedRuntime, true);
  assert.equal(config.build.mac.forceCodeSigning, true);
  assert.equal(config.build.mac.notarize, true);
  assert.equal(config.build.afterSign, 'scripts/mac-notarization.cjs');
  const gitignore = fs.readFileSync(path.join(__dirname, '../.gitignore'), 'utf8');
  assert.match(gitignore, /^native\/mac-workspace-keys\/bin\/$/m);
});
