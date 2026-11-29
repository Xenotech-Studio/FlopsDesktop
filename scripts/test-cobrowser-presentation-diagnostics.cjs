// Bounded logger lifecycle only; no BrowserWindow, page, screenshot or remote debugging.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const os = require('node:os');
const {
  createCobrowserViewLog,
  DURATION_MS,
  MAX_EVENTS,
  MAX_BYTES,
} = require('../main/cobrowserViewLog');

function fixture() {
  const app = new EventEmitter();
  app.commandLine = { hasSwitch: () => false };
  app.getPath = () => path.join(os.tmpdir(), 'flops-probe-diagnostics-boundary');
  const timers = [];
  const writes = [];
  const fs = { promises: {
    mkdir: async () => {},
    chmod: async () => {},
    writeFile: async (_file, data, options) => {
      if (options.flag === 'w') writes.length = 0;
      writes.push(data);
    },
  } };
  const logger = createCobrowserViewLog({
    app, fs, enabled: true,
    setTimeout: (callback, delay) => {
      const timer = { callback, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
  });
  return { logger, timers, writes };
}

async function main() {
  const childIdentity = fixture();
  childIdentity.logger.logView('layout-state', { childViews: [{
    kind: 'page', wid: 'raw-window-secret', sharedId: 'raw-shared-secret',
    visible: false, bounds: { x: -20000, y: -20000, width: 800, height: 600 },
  }] });
  await childIdentity.logger.flush();
  const childRow = childIdentity.writes.join('').trim().split('\n').map(JSON.parse)
    .find(row => row.event === 'layout-state');
  assert.match(childRow.childViews[0].id, /^w\d+$/);
  assert.match(childRow.childViews[0].sharedId, /^s\d+$/);
  assert.equal(childIdentity.writes.join('').includes('raw-shared-secret'), false);

  const expiry = fixture();
  const expiryTimer = expiry.timers.find(timer => timer.delay === DURATION_MS);
  assert.ok(expiryTimer, '15-minute expiry is armed');
  expiryTimer.callback();
  await expiry.logger.flush();
  assert.deepEqual(expiry.logger.status(), {
    enabled: false, eventCount: 2, bytesWritten: Buffer.byteLength(expiry.writes.join('')),
    pending: 0, timer: false, expiry: false, stoppedReason: 'expired',
  });

  const volume = fixture();
  for (let index = 0; index < MAX_EVENTS; index += 1) {
    volume.logger.logView('bounded-event', {
      wid: `raw-window-${index}`,
      url: 'https://must-not-appear.invalid/private',
      title: 'must-not-appear',
      credential: 'must-not-appear',
    });
  }
  await volume.logger.flush();
  const text = volume.writes.join('');
  const status = volume.logger.status();
  assert.equal(status.enabled, false);
  assert.equal(status.stoppedReason, 'event-limit');
  assert.equal(status.eventCount, MAX_EVENTS);
  assert.ok(Buffer.byteLength(text) < MAX_BYTES, 'event limit stops before byte limit in this fixture');
  for (const forbidden of ['https://', 'private', 'title', 'credential', 'must-not-appear', 'raw-window-']) {
    assert.equal(text.includes(forbidden), false, `excluded field/value: ${forbidden}`);
  }
  assert.deepEqual({ pending: status.pending, timer: status.timer, expiry: status.expiry },
    { pending: 0, timer: false, expiry: false });
  console.log(JSON.stringify({ pass: true, durationMs: DURATION_MS, maxEvents: MAX_EVENTS,
    maxBytes: MAX_BYTES, writtenBytes: Buffer.byteLength(text) }));
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
