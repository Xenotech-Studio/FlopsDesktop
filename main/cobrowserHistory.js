'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { seal, open } = require('./passwords/PasswordVault');
const RETENTION = 90 * 86400000;
function historyUrl(value) {
  try { const u = new URL(value); if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.href.length > 8192) return null; u.hash = ''; return u.href; } catch { return null; }
}
class HistoryStore {
  constructor({ directory, safeStorage, now = Date.now, platform = process.platform, delay = 1000 }) {
    Object.assign(this, { directory, safeStorage, now, platform, delay });
    this.file = path.join(directory, 'history.json'); this.pending = []; this.tail = Promise.resolve();
    this.data = null; this.key = null; this.envelope = null; this.paused = false; this.error = false;
    this.jobs = new Map(); this.sequence = 0; this.timer = null; this.worker = null;
  }
  serial(fn) { const job = this.tail.then(fn); this.tail = job.catch(() => {}); return job; }
  crypt(action, payload) {
    if (!this.worker) {
      this.worker = new Worker(path.join(__dirname, 'cobrowserHistoryCrypto.js'));
      this.worker.on('message', message => {
        const job = this.jobs.get(message.id); if (!job) return;
        this.jobs.delete(message.id); message.error ? job.reject(Error('history_crypto_failed')) : job.resolve(message.result);
        if (!this.jobs.size) this.worker?.unref();
      });
      this.worker.on('error', () => { for (const job of this.jobs.values()) job.reject(Error('history_crypto_failed')); this.jobs.clear(); this.worker = null; });
      this.worker.unref();
    }
    this.worker.ref(); const id = ++this.sequence;
    return new Promise((resolve, reject) => { this.jobs.set(id, { resolve, reject }); this.worker.postMessage({ id, action, ...payload }); });
  }
  async load() {
    if (this.data) return;
    const secure = this.safeStorage;
    if (!await secure.isAsyncEncryptionAvailable() || (this.platform === 'linux' && ['basic_text', 'unknown'].includes(secure.getSelectedStorageBackend?.() || 'unknown'))) throw Error('history_secure_storage_unavailable');
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    if ((await fs.lstat(this.directory)).isSymbolicLink()) throw Error('history_invalid_path');
    await fs.chmod(this.directory, 0o700);
    // Only fixed-name encrypted temporary snapshots owned by this feature. No backups/WAL.
    for (const name of await fs.readdir(this.directory)) if (/^history\.[a-f0-9-]{36}\.tmp$/.test(name)) await fs.unlink(path.join(this.directory, name));
    let encoded;
    try {
      const stat = await fs.lstat(this.file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 128 * 1024 * 1024) throw Error('history_invalid_file');
      encoded = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) { if (error.code !== 'ENOENT') throw Error('history_unavailable_or_corrupt'); }
    let wrappingKey, key;
    try {
      if (encoded) {
        if (encoded.version !== 1 || typeof encoded.id !== 'string') throw Error('history_corrupt');
        wrappingKey = Buffer.from(await secure.decryptStringAsync(Buffer.from(encoded.wrappedKey, 'base64')).then(r => r.result), 'base64');
        if (wrappingKey.length !== 32) throw Error('history_corrupt');
        key = open(wrappingKey, encoded.dataKeyWrap, [1, encoded.id, 'data-key']);
        if (key.length !== 32) throw Error('history_corrupt');
        const data = JSON.parse(await this.crypt('open', { key, record: encoded.payload, aad: [1, encoded.id, 'history'] }));
        if (typeof data.paused !== 'boolean' || !Array.isArray(data.entries)) throw Error('history_corrupt');
        for (const row of data.entries) if (!row || typeof row.id !== 'string' || historyUrl(row.url) !== row.url || typeof row.title !== 'string' || !Number.isFinite(row.at) || !['user', 'agent'].includes(row.source)) throw Error('history_corrupt');
        this.data = data; this.envelope = encoded; this.key = key; this.paused = data.paused;
      } else {
        this.data = { paused: false, entries: [] };
      }
    } catch { key?.fill(0); throw Error('history_unavailable_or_corrupt'); }
    finally { wrappingKey?.fill(0); }
  }
  async save(next, rotate = false) {
    let key = this.key, envelope = this.envelope, wrappingKey;
    const fresh = !key || rotate;
    let temporary;
    try {
      if (fresh) {
        key = crypto.randomBytes(32); wrappingKey = crypto.randomBytes(32);
        const id = crypto.randomUUID();
        const wrappedKey = await this.safeStorage.encryptStringAsync(wrappingKey.toString('base64'));
        const verified = Buffer.from((await this.safeStorage.decryptStringAsync(wrappedKey)).result, 'base64');
        try { if (!verified.equals(wrappingKey)) throw Error('history_secure_storage_unavailable'); } finally { verified.fill(0); }
        envelope = { version: 1, id, wrappedKey: wrappedKey.toString('base64'), dataKeyWrap: seal(wrappingKey, key, [1, id, 'data-key']) };
      }
      const bytes = Buffer.from(JSON.stringify(next));
      let payload;
      try { payload = await this.crypt('seal', { key, bytes, aad: [1, envelope.id, 'history'] }); } finally { bytes.fill(0); }
      const output = JSON.stringify({ ...envelope, payload });
      if (Buffer.byteLength(output) > 128 * 1024 * 1024) throw Error('history_size_limit');
      temporary = path.join(this.directory, `history.${crypto.randomUUID()}.tmp`);
      const handle = await fs.open(temporary, 'wx', 0o600);
      try { await handle.writeFile(output); await handle.sync(); } finally { await handle.close(); }
      await fs.rename(temporary, this.file);
      if (fresh) this.key?.fill(0);
      this.key = key; this.envelope = { ...envelope, payload }; this.data = next; this.paused = next.paused;
    } catch (error) { if (fresh) key?.fill(0); throw error; }
    finally { wrappingKey?.fill(0); if (temporary) await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  record({ url, title = '', source = 'user', tab = '', recordHistory = true }) {
    url = historyUrl(url);
    if (!recordHistory || !url || this.paused || this.error) return null;
    const id = crypto.randomUUID();
    if (this.pending.length >= 2000) { this.error = true; return null; }
    this.pending.push({ kind: 'visit', row: { id, url, title: String(title).slice(0, 1024), at: this.now(), source: source === 'agent' ? 'agent' : 'user' }, tab });
    this.schedule(); return id;
  }
  title(id, title) {
    if (!id || this.paused || this.error || this.pending.length >= 2000) return;
    this.pending.push({ kind: 'title', id, title: String(title || '').slice(0, 1024) }); this.schedule();
  }
  schedule() { if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; void this.flush().catch(() => {}); }, this.delay); this.timer.unref?.(); } }
  transaction(change, rotate = false) {
    return this.serial(async () => {
      try {
        await this.load();
        const count = this.pending.length, events = this.pending.slice(0, count);
        const next = { paused: this.data.paused, entries: this.data.entries.filter(r => r.at >= this.now() - RETENTION).map(r => ({ ...r })) };
        // Runtime-only tab provenance is not persisted and never sent to conversations.
        const recent = new Map(this.recent || []), aliases = new Map(this.aliases || []);
        if (!next.paused) for (const event of events) {
          if (event.kind === 'visit') {
            const row = event.row, priorId = recent.get(event.tab);
            if (row.at < this.now() - RETENTION) continue;
            const previous = next.entries.find(r => r.id === priorId);
            if (previous && previous.url === row.url && previous.source === row.source && row.at - previous.at >= 0 && row.at - previous.at < 5000) {
              aliases.set(row.id, previous.id); previous.at = row.at; previous.title = row.title || previous.title;
            } else { next.entries.push(row); recent.set(event.tab, row.id); }
          } else { const row = next.entries.find(r => r.id === (aliases.get(event.id) || event.id)); if (row) row.title = event.title; }
        }
        if (change) change(next);
        const changed = change || events.length || next.entries.length !== this.data.entries.length || !this.envelope;
        if (changed) await this.save(next, rotate || this.data.entries.some(r => r.at < this.now() - RETENTION));
        this.pending.splice(0, count); this.error = false;
        this.recent = change ? new Map() : recent; this.aliases = change ? new Map() : aliases;
        // Bound runtime-only maps (not the 90-day history itself).
        if (this.aliases.size > 2000) this.aliases.clear();
        if (this.recent.size > 2000) this.recent.clear();
      } catch { this.error = true; throw Error('历史记录不可用：请检查系统加密授权或磁盘状态；未降级为明文。'); }
    });
  }
  flush() { return this.transaction(); }
  async list({ query = '', source = '', offset = 0 } = {}) {
    await this.flush();
    const q = String(query).slice(0, 1024).toLocaleLowerCase();
    const rows = this.data.entries.filter(r => (!['user', 'agent'].includes(source) || r.source === source) && `${r.title}\n${r.url}`.toLocaleLowerCase().includes(q)).sort((a,b) => b.at-a.at);
    offset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    return { entries: rows.slice(offset, offset + 200), total: rows.length, paused: this.paused };
  }
  pause(paused) { if (typeof paused !== 'boolean') return Promise.reject(Error('invalid_pause')); return this.transaction(data => { data.paused = paused; }); }
  remove({ id, from, to, all = false }) {
    if (!all && typeof id !== 'string' && !(Number.isFinite(from) && Number.isFinite(to) && from <= to)) return Promise.reject(Error('invalid_range'));
    return this.transaction(data => { data.entries = all ? [] : data.entries.filter(r => id ? r.id !== id : r.at < from || r.at >= to); }, true);
  }
  async close() { clearTimeout(this.timer); await this.flush(); await this.worker?.terminate(); this.worker = null; this.key?.fill(0); this.key = null; }
}
module.exports = { HistoryStore, historyUrl, RETENTION };
