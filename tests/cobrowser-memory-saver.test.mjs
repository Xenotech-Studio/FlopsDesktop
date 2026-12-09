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
} = require('../main/cobrowserMemorySaver.js');

const HOUR = 60 * 60 * 1000;
const now = 20 * HOUR;
const eligible = (id, overrides = {}) => ({
  id,
  localEntity: true,
  identityPersisted: true,
  backgroundSince: now - 8 * HOUR,
  lastUsedAt: now - 8 * HOUR,
  createdAt: now - 12 * HOUR,
  revisits: 0,
  ...overrides,
});

test('uses Chromium 156 proactive timeout and revisit inputs without inventing new modes', () => {
  assert.deepEqual(MODE_CONFIG.aggressive, { timeoutMs: 2 * HOUR, maxRevisits: 15 });
  assert.deepEqual(MODE_CONFIG.medium, { timeoutMs: 4 * HOUR, maxRevisits: 15 });
  assert.deepEqual(MODE_CONFIG.conservative, { timeoutMs: 6 * HOUR, maxRevisits: 5 });
  assert.equal(normalizeMode('unknown'), 'medium');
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
});

test('protects user-visible, active, media, download, agent, edit and uncertain states', () => {
  const flags = {
    visible: 'visible', active: 'active', agentOperating: 'agent-operating', loading: 'loading',
    audible: 'audible', mediaPlaying: 'media-playing', captureOrDeviceRisk: 'capture-or-device',
    streaming: 'streaming', pendingDialog: 'dialog', pendingShowDocument: 'pending-show-document',
    fullscreen: 'fullscreen', devtoolsOpen: 'devtools', userEdits: 'user-edits', backgroundActivity: 'background-activity',
    permissionRisk: 'permission-risk', pdf: 'pdf', pictureInPicture: 'picture-in-picture',
    invalidUrl: 'invalid-url', internalPage: 'internal-page', inspectionFailed: 'inspection-failed',
    beforeUnloadHandler: 'beforeunload-handler', localOnly: 'local-only', defaultPage: 'default-page',
  };
  for (const [field, reason] of Object.entries(flags)) {
    assert.ok(protectionReasons(eligible(field, { [field]: true }), { now, mode: 'medium' }).includes(reason), field);
  }
  assert.ok(protectionReasons(eligible('download', { activeDownloads: 1 }), { now, mode: 'medium' }).includes('download'));
  assert.ok(protectionReasons(eligible('recent-audio', { lastAudibleAt: now - 30_000 }), { now, mode: 'medium' }).includes('recently-audible'));
});

test('never considers remote-only shared metadata or an unpersisted local identity', () => {
  assert.ok(protectionReasons(eligible('remote', { localEntity: false }), { now, mode: 'medium' }).includes('not-local-entity'));
  assert.ok(protectionReasons(eligible('unsynced', { identityPersisted: false }), { now, mode: 'medium' }).includes('identity-not-persisted'));
});

test('release/restore wiring preserves identity and blocks duplicate or racing work', () => {
  const source = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8');
  const releaseStart = source.indexOf('async function releaseMemoryCandidate');
  const releaseEnd = source.indexOf('async function memorySaverSweep', releaseStart);
  const release = source.slice(releaseStart, releaseEnd);
  const safeCloseStart = source.indexOf('async function safelyCloseMemoryCandidate');
  const safeClose = source.slice(safeCloseStart, releaseStart);
  assert.match(release, /rememberRestoreInfo\(win\.id/);
  assert.match(release, /destroyWindow\(win\.id, \{ forget: false, alreadyClosed: true \}\)/);
  assert.match(safeClose, /waitForBeforeUnload: true/);
  assert.match(release, /_syncedAt/);
  assert.match(source, /if \(memorySaverSweepInFlight\) return false/);
  assert.match(source, /if \(!win \|\| windows\.get\(win\.id\) !== win \|\| win\._memoryReleasing\) return false/);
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
