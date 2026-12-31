import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const {
  MODE_CONFIG,
  normalizeMode,
  protectionReasons,
  rankCandidates,
  selectDiscardCandidate,
  sweepIntervalMs,
  sweepIntervalTicks,
} = require('../main/cobrowserMemorySaver.js');
const { createMemoryLiveClock } = require('../main/cobrowserMemoryLiveClock.js');
const { MemoryReleaseCoordinator } = require('../main/cobrowserMemoryRelease.js');
const {
  resolveCobrowserMemorySaverPreference,
  normalizeMemorySaverTrustedOrigin,
  normalizeMemorySaverTrustedOrigins,
} = require('../main/settings.js');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const now = 20 * HOUR;
const eligible = (id, overrides = {}) => ({
  id,
  localEntity: true,
  identityPersisted: true,
  backgroundSince: now - 8 * HOUR,
  lastUsedAt: now - 8 * HOUR,
  createdAt: now - 12 * HOUR,
  revisits: 0,
  signalsReady: true,
  ...overrides,
});

test('keeps Chromium 156 production inputs and isolates the three-minute acceptance mode', () => {
  assert.deepEqual(MODE_CONFIG.test, { timeoutMs: 3 * MINUTE, maxRevisits: 15 });
  assert.deepEqual(MODE_CONFIG.aggressive, { timeoutMs: 2 * HOUR, maxRevisits: 15 });
  assert.deepEqual(MODE_CONFIG.medium, { timeoutMs: 4 * HOUR, maxRevisits: 15 });
  assert.deepEqual(MODE_CONFIG.conservative, { timeoutMs: 6 * HOUR, maxRevisits: 5 });
  assert.equal(normalizeMode('unknown'), 'medium');
  assert.equal(sweepIntervalMs('test'), MINUTE);
  assert.equal(sweepIntervalMs('medium'), 5 * MINUTE);
  assert.equal(sweepIntervalMs('aggressive'), 5 * MINUTE);
  assert.equal(sweepIntervalTicks('test', MINUTE), 1);
  assert.equal(sweepIntervalTicks('medium', MINUTE), 5);
  assert.equal(sweepIntervalTicks('test', 30_000), 2);
});

test('test mode requires both three minutes in background and three minutes since last use', () => {
  const threshold = eligible('threshold', {
    backgroundSince: now - 3 * MINUTE,
    lastUsedAt: now - 3 * MINUTE,
  });
  assert.deepEqual(protectionReasons(threshold, { now, mode: 'test' }), []);
  assert.ok(protectionReasons({ ...threshold, backgroundSince: now - 3 * MINUTE + 1 },
    { now, mode: 'test' }).includes('recently-visible'));
  assert.ok(protectionReasons({ ...threshold, lastUsedAt: now - 3 * MINUTE + 1 },
    { now, mode: 'test' }).includes('recently-used'));
  assert.ok(protectionReasons({ ...threshold, userEdits: true },
    { now, mode: 'test' }).includes('user-edits'));
  assert.ok(protectionReasons({ ...threshold, mediaPlaying: true },
    { now, mode: 'test' }).includes('media-playing'));
});

test('defaults new and unmarked legacy settings to balanced but preserves explicit off', () => {
  assert.deepEqual(resolveCobrowserMemorySaverPreference(undefined), { mode: 'medium', explicit: false });
  assert.deepEqual(resolveCobrowserMemorySaverPreference({}), { mode: 'medium', explicit: false });
  assert.deepEqual(resolveCobrowserMemorySaverPreference({
    cobrowserMemorySaverMode: 'off',
    cobrowserMemorySaverExplicit: false,
  }), { mode: 'medium', explicit: false });
  assert.deepEqual(resolveCobrowserMemorySaverPreference({
    cobrowserMemorySaverMode: 'off',
    cobrowserMemorySaverExplicit: true,
  }), { mode: 'off', explicit: true });
  assert.deepEqual(resolveCobrowserMemorySaverPreference({
    cobrowserMemorySaverMode: 'conservative',
    cobrowserMemorySaverExplicit: true,
  }), { mode: 'conservative', explicit: true });
});

test('selects one least-recently-used eligible background tab deterministically', () => {
  const candidates = [
    eligible('recent', { lastUsedAt: now - 6 * HOUR }),
    eligible('old', { lastUsedAt: now - 10 * HOUR, backgroundSince: now - 9 * HOUR }),
    eligible('older-background', { lastUsedAt: now - 10 * HOUR, backgroundSince: now - 11 * HOUR }),
  ];
  assert.deepEqual(rankCandidates(candidates, { now, mode: 'medium' }).map((x) => x.id), [
    'older-background', 'old', 'recent',
  ]);
  assert.equal(selectDiscardCandidate(candidates, { now, mode: 'medium' }).id, 'older-background');
});

test('requires both enough time in background and enough time since last use', () => {
  assert.deepEqual(protectionReasons(eligible('visible-recent', { backgroundSince: now - 3 * HOUR }), { now, mode: 'medium' }), ['recently-visible']);
  assert.deepEqual(protectionReasons(eligible('used-recent', { lastUsedAt: now - 3 * HOUR }), { now, mode: 'medium' }), ['recently-used']);
  assert.deepEqual(protectionReasons(eligible('frequent', { revisits: 16 }), { now, mode: 'medium' }), ['frequently-revisited']);
  assert.ok(protectionReasons(eligible('clockless'), { mode: 'medium' }).includes('live-time-unavailable'));
});

test('protects user-visible, active, media, download, agent, edit and uncertain states', () => {
  const flags = {
    visible: 'visible', active: 'active', agentOperating: 'agent-operating', loading: 'loading',
    audible: 'audible', mediaPlaying: 'media-playing', captureOrDeviceRisk: 'capture-or-device',
    streaming: 'streaming', pendingDialog: 'dialog', pendingShowDocument: 'pending-show-document',
    fullscreen: 'fullscreen', devtoolsOpen: 'devtools', formInteraction: 'form-interaction',
    userEdits: 'user-edits', backgroundActivity: 'background-activity',
    permissionRisk: 'permission-risk', pdf: 'pdf', pictureInPicture: 'picture-in-picture',
    invalidUrl: 'invalid-url', internalPage: 'internal-page', inspectionFailed: 'inspection-failed',
    beforeUnloadHandler: 'beforeunload-handler', localOnly: 'local-only', defaultPage: 'default-page',
  };
  for (const [field, reason] of Object.entries(flags)) {
    assert.ok(protectionReasons(eligible(field, { [field]: true }), { now, mode: 'medium' }).includes(reason), field);
  }
  assert.ok(protectionReasons(eligible('download', { activeDownloads: 1 }), { now, mode: 'medium' }).includes('download'));
  assert.ok(protectionReasons(eligible('recent-audio', { lastAudibleAt: now - 30_000 }), { now, mode: 'medium' }).includes('recently-audible'));
  assert.ok(protectionReasons(eligible('signals', { signalsReady: false }), { now, mode: 'medium' }).includes('signals-unready'));
});

test('Chrome-like eligibility admits scripts, ordinary interaction and subframes but never form or live-state risk', () => {
  const dynamic = eligible('dynamic-spa', {
    dynamicDocument: true,
    userInteraction: true,
    hasSubframes: true,
  });
  assert.deepEqual(protectionReasons(dynamic, { now, mode: 'medium' }), []);
  assert.ok(protectionReasons({ ...dynamic, formInteraction: true }, { now, mode: 'medium' }).includes('form-interaction'));
  assert.ok(protectionReasons({ ...dynamic, userEdits: true }, { now, mode: 'medium' }).includes('user-edits'));
  assert.ok(protectionReasons({ ...dynamic, agentOperating: true }, { now, mode: 'medium' }).includes('agent-operating'));
  assert.ok(protectionReasons({ ...dynamic, activeDownloads: 1 }, { now, mode: 'medium' }).includes('download'));
});

test('dynamic trust is normalized to exact HTTP(S) origins without wildcard or credentials', () => {
  assert.equal(normalizeMemorySaverTrustedOrigin('https://example.test/path?q=1'), 'https://example.test');
  assert.equal(normalizeMemorySaverTrustedOrigin('http://example.test:8080/a'), 'http://example.test:8080');
  assert.equal(normalizeMemorySaverTrustedOrigin('https://user:pass@example.test'), '');
  assert.equal(normalizeMemorySaverTrustedOrigin('https://*.example.test'), '');
  assert.equal(normalizeMemorySaverTrustedOrigin('file:///tmp/page'), '');
  assert.deepEqual(normalizeMemorySaverTrustedOrigins([
    'https://example.test/a', 'https://example.test/b', 'http://localhost:3000', 'bad',
  ]), ['https://example.test', 'http://localhost:3000']);
});

test('live clock excludes explicit suspend and fails closed on an unexplained long gap', () => {
  let wall = 1_000;
  const clock = createMemoryLiveClock({ wallNow: () => wall, maxSampleGapMs: 90_000 });
  wall += 60_000;
  assert.equal(clock.now(), 60_000);
  clock.suspend();
  wall += 8 * HOUR;
  assert.equal(clock.now(), 60_000);
  clock.resume();
  wall += 60_000;
  assert.equal(clock.now(), 120_000);
  wall += 8 * HOUR;
  assert.equal(clock.now(), 120_000, 'missed suspend event must not count a long wall-clock gap');
});

test('release coordinator executes one operation per identity and clears after completion', async () => {
  const coordinator = new MemoryReleaseCoordinator();
  let finish;
  let calls = 0;
  const first = coordinator.run('tab-1', async () => {
    calls += 1;
    await new Promise(resolve => { finish = resolve; });
    return true;
  });
  await Promise.resolve();
  assert.equal(await coordinator.run('tab-1', () => { calls += 1; return true; }), false);
  assert.equal(coordinator.has('tab-1'), true);
  finish();
  assert.equal(await first, true);
  assert.equal(coordinator.has('tab-1'), false);
  assert.equal(calls, 1);
});

test('never considers remote-only shared metadata or an unpersisted local identity', () => {
  assert.ok(protectionReasons(eligible('remote', { localEntity: false }), { now, mode: 'medium' }).includes('not-local-entity'));
  assert.ok(protectionReasons(eligible('unsynced', { identityPersisted: false }), { now, mode: 'medium' }).includes('identity-not-persisted'));
});

test('balanced default uses Chrome-like observable protections and signal failures stay fail-closed', () => {
  const source = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8');
  const settingsSource = readFileSync(new URL('../main/settings.js', import.meta.url), 'utf8');
  assert.match(settingsSource, /COBROWSER_MEMORY_SAVER_DEFAULT = "medium"/);
  assert.match(settingsSource, /resolveCobrowserMemorySaverPreference/);
  assert.match(settingsSource, /normalizeMemorySaverTrustedOrigins/);
  assert.match(source, /payload\?\.modeExplicit === true/);
  assert.match(source, /if \(mode !== 'off'\) void memorySaverSweep\(\)/);
  assert.match(source, /memorySaverSweepIntervalTicks\([\s\S]*currentMemorySaverMode\(\), MAINTENANCE_TICK_MS\)/);
  assert.match(source, /_memoryInspectionFailed: true/);
  assert.match(source, /win\._memoryInspectionFailed = true;[\s\S]*iframe memory signals unavailable/);
  assert.match(source, /signalsReady: win\._memoryDocumentSignalsReady === true/);
  assert.match(source, /dynamicDocument: !!win\._memoryDynamicContent \|\| inspection\.dynamicDocument === true/);
  assert.match(source, /formInteraction: !!win\._memoryFormInteraction/);
  assert.match(source, /const active = !!presentingConvForWindow\(win\.id\)/);
  assert.doesNotMatch(source, /conv\.activeWindowId === win\.id \|\| conv\.agentWindowId === win\.id/);
  assert.match(source, /function memoryIdentityState[\s\S]*isDefaultPageWindow\(win\)[\s\S]*persisted: true/);
  assert.match(source, /identityFailure: identity\.failure/);
  assert.match(source, /setMemoryInspectionFailure\(win, 'debugger-detached'\)/);
  assert.match(source, /inspectionFailure: win\._memoryInspectionFailed/);
  assert.doesNotMatch(readFileSync(new URL('../main/cobrowserMemorySaver.js', import.meta.url), 'utf8'),
    /add\(candidate\.(?:userInteraction|dynamicDocument|hasSubframes)/);
});

test('settings UI explains the local balanced default and only mode changes become explicit', () => {
  const ui = readFileSync(new URL('../src/components/CobrowserSettingsModal.jsx', import.meta.url), 'utf8');
  assert.match(ui, /默认使用平衡档（后台 4 小时）/);
  assert.match(ui, /<option value="test">测试（3 分钟）<\/option>/);
  assert.match(ui, /动态网页和含 iframe 的网页按 Chrome 相近的可观测保护规则判断/);
  assert.match(ui, /onMemorySaverMode = \(mode\) => updateMemorySaver\(\{ mode, modeExplicit: true \}\)/);
  assert.match(ui, /setInterval\(refreshMemorySaver, 5000\)/);
  assert.match(ui, /lastProtectionCounts/);
  assert.match(ui, /"default-page": "默认新标签页"/);
  assert.match(ui, /"inspection-failed:debugger-detached": "安全检查通道已断开"/);
  assert.match(ui, /"identity-not-persisted:shared-url-not-canonical": "共享标签当前网址尚未确认"/);
  assert.doesNotMatch(ui, /信任当前站点并允许回收动态页/);
});

test('release/restore wiring preserves identity and revalidates before close', () => {
  const source = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8');
  const releaseStart = source.indexOf('async function releaseMemoryCandidate');
  const releaseEnd = source.indexOf('async function memorySaverSweep', releaseStart);
  const release = source.slice(releaseStart, releaseEnd);
  assert.match(release, /rememberRestoreInfo\(win\.id/);
  assert.match(release, /destroyWindow\(win\.id, \{ forget: false, alreadyClosed: true(?:, memorySaverRelease: true)? \}\)/);
  assert.match(release, /closeWebContentsSafely/);
  assert.match(release, /_syncedAt/);
  assert.match(source, /if \(memorySaverSweepInFlight\) return false/);
  assert.match(source, /memoryReleaseCoordinator\.run\(win\.id/);
  assert.match(source, /if \(alive\) \{ repairBlankSession\(alive, info\); return alive; \}/);
  assert.match(source, /const win = createWindow\(\{ ownerConvId: info\.ownerConvId, url: info\.url, passive, id: objId/);
});

test('remote-only shared tabs remain explicit opt-in and are not swept into local sessions', () => {
  const pane = readFileSync(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8');
  assert.match(pane, /Explicit opt-in only/);
  assert.match(pane, /neutralOnly: true/);
  assert.match(source, /const cheap = \[\.\.\.windows\.values\(\)\]/);
  assert.doesNotMatch(source.slice(source.indexOf('async function memorySaverSweep'), source.indexOf('// idle-TTL GC')), /sharedtab\.open|instances\/open/);
});
