'use strict';

class MemoryReleaseCoordinator {
  constructor() {
    this.inFlight = new Map();
  }

  run(key, operation) {
    const id = String(key || '');
    if (!id || this.inFlight.has(id)) return Promise.resolve(false);
    const task = Promise.resolve().then(operation);
    this.inFlight.set(id, task);
    return task.finally(() => {
      if (this.inFlight.get(id) === task) this.inFlight.delete(id);
    });
  }

  has(key) {
    return this.inFlight.has(String(key || ''));
  }
}

function closeWebContentsSafely(wc, timeoutMs = 2500, { onCloseError } = {}) {
  if (!wc || wc.isDestroyed()) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    const finish = closed => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener('will-prevent-unload', onPrevent);
      wc.removeListener('destroyed', onDestroyed);
      resolve(closed);
    };
    const onPrevent = () => finish(false);
    const onDestroyed = () => finish(true);
    const timer = setTimeout(() => finish(wc.isDestroyed()), timeoutMs);
    wc.once('will-prevent-unload', onPrevent);
    wc.once('destroyed', onDestroyed);
    try {
      wc.close({ waitForBeforeUnload: true });
    } catch (err) {
      try { if (typeof onCloseError === 'function') onCloseError(err); } catch (_e) {}
      finish(false);
    }
  });
}

module.exports = { MemoryReleaseCoordinator, closeWebContentsSafely };
