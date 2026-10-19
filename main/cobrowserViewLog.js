const fs = require('fs');
const path = require('path');
const { app } = require('electron');

// No page URLs, document contents or credentials. Batch geometry changes off the UI thread.
const MAX_BYTES = 4 * 1024 * 1024;
let pending = [], timer = null, chain = Promise.resolve();
function flush() {
  clearTimeout(timer);
  timer = null;
  if (!pending.length) return chain;
  const batch = pending.join('');
  pending = [];
  chain = chain.then(async () => {
    const file = path.join(app.getPath('userData'), 'cobrowser-views.jsonl');
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const size = await fs.promises.stat(file).then(s => s.size, () => 0);
    if (size + Buffer.byteLength(batch) > MAX_BYTES) {
      await fs.promises.rm(file + '.1', { force: true });
      await fs.promises.rename(file, file + '.1').catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
    await fs.promises.appendFile(file, batch, { mode: 0o600 });
  }).catch(error => console.error('[cobrowser views] log write failed:', error.message));
  return chain;
}
function logView(event, fields = {}) {
  pending.push(JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
  if (pending.length >= 256) void flush();
  else if (!timer) timer = setTimeout(flush, 100);
}
app.on('before-quit', () => { void flush(); });
module.exports = { logView, flush };
