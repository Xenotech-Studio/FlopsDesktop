const { execFileSync } = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
function createWindowsVolumeApi(executable) {
  const run = args => execFileSync(executable, args, { encoding: 'utf8', windowsHide: true, timeout: 2000, maxBuffer: 1024 * 1024 });
  return {
    snapshot() {
      return run(['snapshot']).trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [uid, value, muted, current] = line.split('\t');
        if (!/^(?:[0-9a-f]{4})+$/.test(uid) || !Number.isFinite(Number(value))) throw Error('invalid-volume-snapshot');
        return { uid, id: uid, value: Math.fround(Number(value)), muted: muted === '1', default: current === '1' };
      });
    },
    set(id, value) {
      if (!/^(?:[0-9a-f]{4})+$/.test(id) || !Number.isFinite(value) || value < 0 || value > 1) throw Error('invalid-volume');
      const endpoint = id.match(/.{4}/g).map(c => String.fromCharCode(parseInt(c, 16))).join('');
      run(['set', endpoint, String(Math.fround(value))]);
    },
  };
}

function createWindowsVolumeController(executable, journal) {
  const worker = new Worker(__filename, { workerData: { systemVolume: { executable, journal } } });
  const pending = new Map();
  let nextId = 0;
  let unavailable = false;
  let closing;
  const fallback = { ok: true, systemVolume: false };

  function onExit() {
    unavailable = true;
    for (const resolve of pending.values()) resolve(fallback);
    pending.clear();
  }
  worker.on('message', ({ id, result }) => {
    const resolve = pending.get(id);
    if (!resolve) return;
    pending.delete(id);
    resolve(result);
    if (!pending.size) worker.unref();
  });
  worker.on('error', onExit);
  worker.on('exit', onExit);
  worker.unref();

  function send(action) {
    if (unavailable) return Promise.resolve(fallback);
    return new Promise(resolve => {
      const id = ++nextId;
      pending.set(id, resolve);
      try {
        worker.ref();
        worker.postMessage({ id, action });
      } catch {
        onExit();
        worker.unref();
      }
    });
  }

  return {
    start: () => closing ? Promise.resolve(fallback) : send('start'),
    stop: () => closing || send('stop'),
    close() {
      closing ||= send('stop').then(() => unavailable ? undefined : worker.terminate());
      return closing;
    },
  };
}

if (!isMainThread && workerData?.systemVolume) {
  const { VolumeController } = require('./systemVolume');
  const { executable, journal } = workerData.systemVolume;
  // Keep helper launches and durable journal writes off Electron's GUI thread.
  const controller = new VolumeController(createWindowsVolumeApi(executable), journal, { platform: 'win32' });
  setInterval(() => controller.tick(), 200).unref();
  parentPort.on('message', ({ id, action }) => {
    const result = action === 'start' ? controller.start() : controller.stop();
    parentPort.postMessage({ id, result });
  });
}

module.exports = { createWindowsVolumeApi, createWindowsVolumeController };
