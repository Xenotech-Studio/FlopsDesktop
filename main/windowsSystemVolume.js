const { execFileSync } = require('node:child_process');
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
module.exports = { createWindowsVolumeApi };
