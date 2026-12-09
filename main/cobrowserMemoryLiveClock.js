'use strict';

// Chromium 156 schedules Memory Saver with base::LiveTicks, which excludes
// system suspend. Electron does not expose LiveTicks, so keep an application
// live-time counter and pause it from powerMonitor. A long unexplained sampling
// gap is discarded as well: losing active time is conservative; counting sleep
// could destroy a page too early.
function createMemoryLiveClock({ wallNow = Date.now, maxSampleGapMs = 90_000 } = {}) {
  let liveMs = 0;
  let lastWallMs = Number(wallNow());
  let suspended = false;

  const sample = () => {
    const currentWallMs = Number(wallNow());
    const delta = currentWallMs - lastWallMs;
    lastWallMs = currentWallMs;
    if (!suspended && delta >= 0 && delta <= maxSampleGapMs) liveMs += delta;
    return liveMs;
  };

  return Object.freeze({
    now: sample,
    suspend() {
      sample();
      suspended = true;
    },
    resume() {
      lastWallMs = Number(wallNow());
      suspended = false;
      return liveMs;
    },
    isSuspended: () => suspended,
  });
}

module.exports = { createMemoryLiveClock };
