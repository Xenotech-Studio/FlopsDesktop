'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ICON_BYTES = 512 * 1024;
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_MAX_ORIGINS = 250;
const DEFAULT_MAX_BLOBS = 256;
const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const BLOB_HASH_RE = /^[a-f0-9]{32}$/;

function sha256Hex(value, len = 32) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, len);
}

function accountScopeId({ serverBaseUrl = '', userId = '', accessToken = '' } = {}) {
  const base = String(serverBaseUrl || '').trim().replace(/\/+$/, '');
  const uid = String(userId || '').trim();
  const token = String(accessToken || '').trim();
  if (!base && !uid && !token) return 'local';
  if (!uid && !token) return 'signed-out';
  let subject = uid;
  if (!subject && token) {
    try {
      const part = token.split('.')[1];
      if (part) subject = String(JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))?.sub || '').trim();
    } catch {}
  }
  const identity = subject ? `sub:${subject}` : `tok:${sha256Hex(token, 32)}`;
  return sha256Hex(`${base}\n${identity}`, 20);
}

function parseHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const u = new URL(value);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

function pageIdentity(pageUrl) {
  const u = parseHttpUrl(pageUrl);
  if (!u) return null;
  const origin = u.origin;
  const normalizedPath = `${origin}${u.pathname || '/'}`;
  return {
    origin,
    originHash: sha256Hex(`origin\n${origin}`, 32),
    pageHash: sha256Hex(`page\n${normalizedPath}`, 32),
  };
}

function sanitizeIconLabel(iconUrl, mime) {
  const u = parseHttpUrl(iconUrl);
  if (u) return `${u.origin}${u.pathname || '/'}`;
  if (typeof iconUrl === 'string' && iconUrl.startsWith('data:image/')) return `inline:${mime || 'image'}`;
  return '';
}

function detectMagicImageType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return '';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') return 'image/avif';
  }
  if (bytes.length >= 22 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0 && bytes.readUInt16LE(4) >= 1) return 'image/x-icon';
  const head = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('utf8')
    .replace(/^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?/i, '').trimStart();
  if (/^<svg(?:\s|>)/i.test(head)) {
    const fullText = bytes.toString('utf8');
    if (/<script\b/i.test(fullText)) return '';
    return 'image/svg+xml';
  }
  return '';
}

function parseDataUrlBytes(dataUrl, maxBytes = DEFAULT_MAX_ICON_BYTES) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:(image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([a-z0-9+/=]+)$/i.exec(dataUrl);
  if (!match) return null;
  if (match[2].length > Math.ceil(maxBytes * 4 / 3) + 16) return null;
  let bytes;
  try { bytes = Buffer.from(match[2], 'base64'); } catch { return null; }
  if (!bytes.length || bytes.length > maxBytes) return null;
  const mime = detectMagicImageType(bytes);
  if (!mime) return null;
  return { bytes, mime };
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    const stat = fs.lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    try { fs.chmodSync(dirPath, 0o700); } catch {}
    return true;
  } catch {
    return false;
  }
}

function atomicWriteFile(filePath, content) {
  try {
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) return false;
  } catch {}
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

function emptyIndex() {
  return { version: 1, blobs: {}, pages: {}, origins: {} };
}

function createSiteIconCache({
  getRootDir,
  ttlMs = DEFAULT_TTL_MS,
  maxIconBytes = DEFAULT_MAX_ICON_BYTES,
  maxPages = DEFAULT_MAX_PAGES,
  maxOrigins = DEFAULT_MAX_ORIGINS,
  maxBlobs = DEFAULT_MAX_BLOBS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  now = () => Date.now(),
} = {}) {
  let scope = 'local';
  let loadedScope = '';
  let loadedRoot = '';
  let index = null;

  function rootDir() {
    return path.join(getRootDir(), 'site-icon-cache');
  }

  function scopeDir(activeScope = scope) {
    if (!activeScope || activeScope === 'signed-out' || !/^[a-z0-9_-]{1,32}$/.test(activeScope)) return '';
    return path.join(rootDir(), activeScope);
  }

  function indexFile(dir) {
    return path.join(dir, 'index.json');
  }

  function blobsDir(dir) {
    return path.join(dir, 'blobs');
  }

  function load() {
    const dir = scopeDir();
    if (!dir) return emptyIndex();
    const base = getRootDir();
    if (index && loadedScope === scope && loadedRoot === base) return index;
    loadedScope = scope;
    loadedRoot = base;
    try {
      const file = indexFile(dir);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) {
        index = emptyIndex();
        return index;
      }
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.version === 1 && parsed.blobs && typeof parsed.blobs === 'object'
          && parsed.pages && typeof parsed.pages === 'object'
          && parsed.origins && typeof parsed.origins === 'object') {
        index = parsed;
        return index;
      }
    } catch {}
    index = emptyIndex();
    return index;
  }

  function pruneAndPersist() {
    const dir = scopeDir();
    if (!dir) return;
    const data = load();
    const ts = now();

    const pruneTable = (table, limit) => {
      for (const [key, entry] of Object.entries(table)) {
        if (!entry || typeof entry !== 'object' || !entry.byScheme || typeof entry.byScheme !== 'object') {
          delete table[key];
          continue;
        }
        for (const s of Object.keys(entry.byScheme)) {
          const slot = entry.byScheme[s];
          if (!slot || !BLOB_HASH_RE.test(slot.blobHash || '') || !data.blobs[slot.blobHash]
              || !(ts - Number(slot.updatedAt || 0) <= ttlMs)) {
            delete entry.byScheme[s];
          }
        }
        if (!Object.keys(entry.byScheme).length) delete table[key];
      }
      const keys = Object.keys(table);
      if (keys.length > limit) {
        keys.sort((a, b) => Number(table[a]?.lastUsedAt || 0) - Number(table[b]?.lastUsedAt || 0));
        for (const key of keys.slice(0, keys.length - limit)) delete table[key];
      }
    };

    pruneTable(data.pages, maxPages);
    pruneTable(data.origins, maxOrigins);

    const referenced = new Set();
    for (const table of [data.pages, data.origins]) {
      for (const entry of Object.values(table)) {
        for (const slot of Object.values(entry.byScheme || {})) referenced.add(slot.blobHash);
      }
    }
    for (const hash of Object.keys(data.blobs)) {
      const meta = data.blobs[hash];
      if (!BLOB_HASH_RE.test(hash) || !referenced.has(hash)
          || !(Number(meta?.size || 0) > 0 && Number(meta.size) <= maxIconBytes)
          || !(ts - Number(meta?.lastUsedAt || meta?.createdAt || 0) <= ttlMs)) {
        delete data.blobs[hash];
      }
    }

    const totalSize = () => Object.values(data.blobs).reduce((sum, b) => sum + Number(b?.size || 0), 0);
    if (Object.keys(data.blobs).length > maxBlobs || totalSize() > maxTotalBytes) {
      const ordered = Object.keys(data.blobs).sort(
        (a, b) => Number(data.blobs[a]?.lastUsedAt || 0) - Number(data.blobs[b]?.lastUsedAt || 0)
      );
      let bytesSum = totalSize();
      let count = ordered.length;
      const evicted = new Set();
      for (const hash of ordered) {
        if (count <= maxBlobs && bytesSum <= maxTotalBytes) break;
        bytesSum -= Number(data.blobs[hash]?.size || 0);
        count -= 1;
        delete data.blobs[hash];
        evicted.add(hash);
      }
      if (evicted.size) {
        for (const table of [data.pages, data.origins]) {
          for (const [key, entry] of Object.entries(table)) {
            for (const s of Object.keys(entry.byScheme || {})) {
              if (evicted.has(entry.byScheme[s]?.blobHash)) delete entry.byScheme[s];
            }
            if (!Object.keys(entry.byScheme || {}).length) delete table[key];
          }
        }
      }
    }

    if (!ensurePrivateDir(rootDir()) || !ensurePrivateDir(dir) || !ensurePrivateDir(blobsDir(dir))) return;
    atomicWriteFile(indexFile(dir), JSON.stringify(data));
    try {
      const bdir = blobsDir(dir);
      for (const name of fs.readdirSync(bdir)) {
        if (!name.endsWith('.bin')) continue;
        const hash = name.slice(0, -4);
        if (!data.blobs[hash]) {
          const full = path.join(bdir, name);
          try { if (!fs.lstatSync(full).isSymbolicLink()) fs.unlinkSync(full); } catch {}
        }
      }
    } catch {}
  }

  function readValidatedBlob(blobHash) {
    const dir = scopeDir();
    if (!dir || !BLOB_HASH_RE.test(blobHash || '')) return null;
    const file = path.join(blobsDir(dir), `${blobHash}.bin`);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxIconBytes) return null;
      const bytes = fs.readFileSync(file);
      if (bytes.length <= 0 || bytes.length > maxIconBytes) return null;
      if (sha256Hex(bytes, 32) !== blobHash) return null;
      const mime = detectMagicImageType(bytes);
      if (!mime) return null;
      return { mime, data: `data:${mime};base64,${bytes.toString('base64')}`, size: bytes.length };
    } catch {
      return null;
    }
  }

  function setAccountScope(identity) {
    const next = typeof identity === 'string'
      ? (identity.trim() || 'local')
      : accountScopeId(identity || {});
    if (next === scope) return scope;
    scope = next;
    index = null;
    loadedScope = '';
    return scope;
  }

  function getAccountScope() {
    return scope;
  }

  function recordTabIcon({ pageUrl, iconUrl, dataUrl, scheme = 'light', themeScoped = false } = {}) {
    const dir = scopeDir();
    if (!dir) return false;
    const identity = pageIdentity(pageUrl);
    if (!identity) return false;
    const parsed = parseDataUrlBytes(dataUrl, maxIconBytes);
    if (!parsed) return false;
    const normalizedScheme = scheme === 'dark' ? 'dark' : 'light';
    const otherScheme = normalizedScheme === 'dark' ? 'light' : 'dark';
    const blobHash = sha256Hex(parsed.bytes, 32);
    const label = sanitizeIconLabel(iconUrl, parsed.mime);
    if (!label) return false;

    if (!ensurePrivateDir(rootDir()) || !ensurePrivateDir(dir) || !ensurePrivateDir(blobsDir(dir))) return false;
    const blobPath = path.join(blobsDir(dir), `${blobHash}.bin`);
    let blobPresent = false;
    try {
      const st = fs.lstatSync(blobPath);
      blobPresent = st.isFile() && !st.isSymbolicLink() && st.size === parsed.bytes.length;
    } catch {}
    if (!blobPresent && !atomicWriteFile(blobPath, parsed.bytes)) return false;

    const data = load();
    const ts = now();
    const existingBlob = data.blobs[blobHash];
    data.blobs[blobHash] = {
      mime: parsed.mime,
      size: parsed.bytes.length,
      createdAt: existingBlob?.createdAt || ts,
      lastUsedAt: ts,
    };

    const upsert = (table, key, extra = {}) => {
      const prev = table[key] && typeof table[key] === 'object' ? table[key] : { byScheme: {} };
      const byScheme = prev.byScheme && typeof prev.byScheme === 'object' ? { ...prev.byScheme } : {};
      const other = byScheme[otherScheme];
      const differsAcrossTheme = !!(other && (other.blobHash !== blobHash || other.iconLabel !== label));
      byScheme[normalizedScheme] = { blobHash, iconLabel: label, updatedAt: ts };
      table[key] = {
        ...prev,
        ...extra,
        themeScoped: Boolean(prev.themeScoped || themeScoped || differsAcrossTheme),
        byScheme,
        lastUsedAt: ts,
      };
    };

    upsert(data.pages, identity.pageHash, { originHash: identity.originHash });
    upsert(data.origins, identity.originHash, { sourcePageHash: identity.pageHash });
    pruneAndPersist();
    return true;
  }

  function markThemeScoped(pageUrl) {
    const dir = scopeDir();
    if (!dir) return;
    const identity = pageIdentity(pageUrl);
    if (!identity) return;
    const data = load();
    let changed = false;
    for (const [table, key] of [[data.pages, identity.pageHash], [data.origins, identity.originHash]]) {
      if (table[key] && !table[key].themeScoped) {
        table[key].themeScoped = true;
        changed = true;
      }
    }
    if (changed) pruneAndPersist();
  }

  function lookupTabIcon({ pageUrl, scheme = 'light', requireSchemeMatch = false } = {}) {
    const dir = scopeDir();
    if (!dir) return null;
    const identity = pageIdentity(pageUrl);
    if (!identity) return null;
    const normalizedScheme = scheme === 'dark' ? 'dark' : 'light';
    const otherScheme = normalizedScheme === 'dark' ? 'light' : 'dark';
    const data = load();
    const ts = now();

    const tryEntry = (entry) => {
      if (!entry || typeof entry !== 'object' || !entry.byScheme) return { matchedEntry: false, result: null };
      const primary = entry.byScheme[normalizedScheme];
      if (primary && ts - Number(primary.updatedAt || 0) <= ttlMs) {
        const blob = readValidatedBlob(primary.blobHash);
        if (blob) {
          entry.lastUsedAt = ts;
          if (data.blobs[primary.blobHash]) data.blobs[primary.blobHash].lastUsedAt = ts;
          return { matchedEntry: true, result: { url: primary.iconLabel, data: blob.data, scheme: normalizedScheme } };
        }
      }
      if (!requireSchemeMatch && !entry.themeScoped) {
        const fallback = entry.byScheme[otherScheme];
        if (fallback && ts - Number(fallback.updatedAt || 0) <= ttlMs) {
          const blob = readValidatedBlob(fallback.blobHash);
          if (blob) {
            entry.lastUsedAt = ts;
            if (data.blobs[fallback.blobHash]) data.blobs[fallback.blobHash].lastUsedAt = ts;
            return { matchedEntry: true, result: { url: fallback.iconLabel, data: blob.data, scheme: otherScheme } };
          }
        }
      }
      return { matchedEntry: Boolean(entry.themeScoped || requireSchemeMatch), result: null };
    };

    const pageAttempt = tryEntry(data.pages[identity.pageHash]);
    if (pageAttempt.result) return pageAttempt.result;
    // If this exact page is known to be theme-scoped and lacks the target scheme,
    // do not fall back to an origin entry of the wrong theme.
    if (pageAttempt.matchedEntry) return null;
    const originAttempt = tryEntry(data.origins[identity.originHash]);
    return originAttempt.result;
  }

  function invalidatePage(pageUrl) {
    const dir = scopeDir();
    if (!dir) return false;
    const identity = pageIdentity(pageUrl);
    if (!identity) return false;
    const data = load();
    let changed = false;
    if (data.pages[identity.pageHash]) {
      delete data.pages[identity.pageHash];
      changed = true;
    }
    if (data.origins[identity.originHash]?.sourcePageHash === identity.pageHash) {
      delete data.origins[identity.originHash];
      changed = true;
    }
    if (changed) pruneAndPersist();
    return changed;
  }

  function invalidateOrigin(originUrl) {
    const dir = scopeDir();
    if (!dir) return false;
    const identity = pageIdentity(originUrl);
    if (!identity) return false;
    const data = load();
    let changed = false;
    if (data.origins[identity.originHash]) {
      delete data.origins[identity.originHash];
      changed = true;
    }
    for (const [pageHash, entry] of Object.entries(data.pages)) {
      if (entry?.originHash === identity.originHash) {
        delete data.pages[pageHash];
        changed = true;
      }
    }
    if (changed) pruneAndPersist();
    return changed;
  }

  function clearCurrentScope() {
    const dir = scopeDir();
    index = emptyIndex();
    loadedScope = scope;
    loadedRoot = getRootDir();
    if (!dir) return;
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  function resetMemory() {
    index = null;
    loadedScope = '';
    loadedRoot = '';
  }

  return {
    setAccountScope,
    getAccountScope,
    recordTabIcon,
    markThemeScoped,
    lookupTabIcon,
    invalidatePage,
    invalidateOrigin,
    clearCurrentScope,
    resetMemory,
  };
}

module.exports = {
  createSiteIconCache,
  accountScopeId,
  pageIdentity,
  detectMagicImageType,
  parseDataUrlBytes,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_ICON_BYTES,
};
