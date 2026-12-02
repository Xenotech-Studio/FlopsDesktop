'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_VARIANT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ICON_BYTES = 512 * 1024;
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_MAX_ORIGINS = 250;
const DEFAULT_MAX_BLOBS = 256;
const DEFAULT_MAX_VARIANTS = 1000;
const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const BLOB_HASH_RE = /^[a-f0-9]{32}$/;
const SCOPE_RE = /^[a-z0-9_-]{1,32}$/;

function sha256Hex(value, len = 32) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, len);
}

function accountScopeId({ serverBaseUrl = '', userId = '', accessToken = '', authenticated } = {}) {
  const base = String(serverBaseUrl || '').trim().replace(/\/+$/, '');
  const uid = String(userId || '').trim();
  const token = String(accessToken || '').trim();
  if (authenticated === false) return 'signed-out';
  if (!base && !uid && !token) return 'local';
  // Explicit logout (empty accessToken) must never keep reading/writing the
  // previous user's scope even if a stale userId or serverBaseUrl remains.
  if (!token) return 'signed-out';
  let subject = uid;
  if (!subject) {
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

function stripFragmentUrl(value) {
  const u = parseHttpUrl(value);
  if (!u) return '';
  u.hash = '';
  return u.href;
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

function variantKeyHash(url) {
  const u = parseHttpUrl(url);
  if (!u) return '';
  return sha256Hex(`variant\n${u.origin}${u.pathname || '/'}`, 32);
}

// Defense-in-depth heuristic filter for SVG text. This is NOT a formal SVG/XML
// sanitizer; primary execution isolation relies on Chromium's non-scripting <img>
// loader plus mandatory <canvas> PNG rasterization with no raw-SVG fallback.
function isSafeSvgText(text) {
  if (typeof text !== 'string' || !text.length) return false;
  const head = text.slice(0, 1024).replace(/^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?/i, '').trimStart();
  if (!/^<svg(?:\s|>)/i.test(head)) return false;
  if (/<(?:script|foreignobject|iframe|object|embed)\b/i.test(text)) return false;
  if (/<!entity\b/i.test(text)) return false;
  if (/(?:[\s/])on[a-z]+\s*=/i.test(text)) return false;
  if (/(?:javascript|vbscript)\s*:/i.test(text)) return false;
  if (/data\s*:\s*text\/html/i.test(text)) return false;
  if (/(?:href|xlink:href)\s*=\s*["']\s*(?:https?:|\/\/)/i.test(text)) return false;
  if (/url\(\s*["']?\s*(?:https?:|\/\/)/i.test(text)) return false;
  if (/@import\b/i.test(text)) return false;
  return true;
}

function hasValidPngChunks(bytes) {
  if (bytes.length < 33) return false;
  if (bytes.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const next = offset + 12 + len;
    if (next > bytes.length) return false;
    if (type === 'IEND') return len === 0;
    offset = next;
  }
  return false;
}

function detectMagicImageType(bytes, { validateRaster } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return '';
  let mime = '';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (!hasValidPngChunks(bytes)) return '';
    mime = 'image/png';
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    if (bytes.indexOf(Buffer.from([0xff, 0xd9]), 3) < 0) return '';
    mime = 'image/jpeg';
  } else if (bytes.length >= 6 && /^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) {
    mime = 'image/gif';
  } else if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    mime = 'image/webp';
  } else if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') mime = 'image/avif';
  } else if (bytes.length >= 22 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) {
    const count = bytes.readUInt16LE(4);
    if (count >= 1 && bytes.length >= 6 + count * 16) mime = 'image/x-icon';
  } else {
    const text = bytes.toString('utf8');
    if (isSafeSvgText(text)) return 'image/svg+xml';
    return '';
  }
  if (!mime) return '';
  if (validateRaster && (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/x-icon')) {
    try {
      if (!validateRaster(bytes, mime)) return '';
    } catch {
      return '';
    }
  }
  return mime;
}

function parseDataUrlBytes(dataUrl, maxBytes = DEFAULT_MAX_ICON_BYTES, options = {}) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:(image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([a-z0-9+/=]+)$/i.exec(dataUrl);
  if (!match) return null;
  if (match[2].length > Math.ceil(maxBytes * 4 / 3) + 16) return null;
  let bytes;
  try { bytes = Buffer.from(match[2], 'base64'); } catch { return null; }
  if (!bytes.length || bytes.length > maxBytes) return null;
  const mime = detectMagicImageType(bytes, options);
  if (!mime) return null;
  return { bytes, mime };
}

function verifyDirChain(baseDir, segments, { create = false } = {}) {
  if (!baseDir) return null;
  try {
    if (create && !fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const baseStat = fs.lstatSync(baseDir);
    if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  let current = baseDir;
  for (const seg of segments) {
    if (!seg || seg.includes('/') || seg.includes('\\') || seg === '.' || seg === '..') return null;
    current = path.join(current, seg);
    let stat = null;
    try { stat = fs.lstatSync(current); } catch (err) {
      if (err?.code !== 'ENOENT' || !create) return null;
    }
    if (!stat) {
      try { fs.mkdirSync(current, { mode: 0o700 }); } catch { return null; }
      try { stat = fs.lstatSync(current); } catch { return null; }
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    if (create && process.platform !== 'win32') {
      try { fs.chmodSync(current, 0o700); } catch {}
    }
  }
  return current;
}

// Strict safety check for existing path segments: missing segments are allowed
// (nothing on disk to clean), while ANY symlink or wrong node type throws.
function assertSafeExistingChain(baseDir, segments) {
  if (!baseDir) throw new Error('Missing site icon cache base directory');
  let baseStat;
  try { baseStat = fs.lstatSync(baseDir); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    throw new Error('Site icon cache base directory failed safety check');
  }
  let current = baseDir;
  for (const seg of segments) {
    if (!seg || seg.includes('/') || seg.includes('\\') || seg === '.' || seg === '..') {
      throw new Error('Unsafe site icon cache path segment');
    }
    current = path.join(current, seg);
    let stat;
    try { stat = fs.lstatSync(current); } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Site icon cache path failed symlink safety check: ${seg}`);
    }
  }
  return current;
}

function assertSafeExistingFile(filePath) {
  let stat;
  try { stat = fs.lstatSync(filePath); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Site icon cache file failed symlink safety check');
  }
  return stat;
}

function assertNoSymlinksRecursive(dirPath) {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refused to clear unsafe directory: ${path.basename(dirPath)}`);
  }
  for (const name of fs.readdirSync(dirPath)) {
    const child = path.join(dirPath, name);
    const cstat = fs.lstatSync(child);
    if (cstat.isSymbolicLink()) {
      throw new Error(`Refused to clear directory containing symlink: ${name}`);
    }
    if (cstat.isDirectory()) {
      assertNoSymlinksRecursive(child);
    } else if (!cstat.isFile()) {
      throw new Error(`Refused to clear non-regular entry inside cache: ${name}`);
    }
  }
}

function enforcePrivateFileMode(filePath, stat) {
  if (process.platform === 'win32') return true;
  if ((stat.mode & 0o077) === 0) return true;
  try {
    fs.chmodSync(filePath, 0o600);
    const updated = fs.lstatSync(filePath);
    return updated.isFile() && !updated.isSymbolicLink() && (updated.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function assertNotSymlinkIfExists(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
  }
  return true;
}

function atomicWriteFile(filePath, content) {
  if (!assertNotSymlinkIfExists(filePath)) return false;
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmp, 0o600);
      const st = fs.lstatSync(tmp);
      if ((st.mode & 0o077) !== 0) {
        try { fs.unlinkSync(tmp); } catch {}
        return false;
      }
    }
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

function ensureVerifiedBlobFile(blobsDirPath, blobHash, bytes) {
  const blobPath = path.join(blobsDirPath, `${blobHash}.bin`);
  let exactMatch = false;
  try {
    const stat = fs.lstatSync(blobPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if (stat.size === bytes.length) {
      const existing = fs.readFileSync(blobPath);
      if (existing.length === bytes.length && Buffer.compare(existing, bytes) === 0) {
        if (enforcePrivateFileMode(blobPath, stat)) exactMatch = true;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
  }
  if (exactMatch) return true;
  return atomicWriteFile(blobPath, bytes);
}

function emptyIndex() {
  return { version: 2, blobs: {}, pages: {}, origins: {} };
}

function emptyVariants() {
  return { version: 3, records: {} };
}

// Strict whitelisting migrator: strips legacy v1 fields (e.g. plaintext iconLabel)
// on load so neither read-only access nor subsequent writes carry them forward.
function sanitizeLoadedIndex(parsed) {
  if (!parsed || (parsed.version !== 1 && parsed.version !== 2)
      || !parsed.blobs || typeof parsed.blobs !== 'object'
      || !parsed.pages || typeof parsed.pages !== 'object'
      || !parsed.origins || typeof parsed.origins !== 'object') {
    return { index: emptyIndex(), migrated: false };
  }
  let migrated = parsed.version !== 2;
  const blobs = {};
  for (const [hash, meta] of Object.entries(parsed.blobs)) {
    if (!BLOB_HASH_RE.test(hash) || !meta || typeof meta !== 'object') { migrated = true; continue; }
    blobs[hash] = {
      mime: String(meta.mime || ''),
      size: Number(meta.size || 0),
      createdAt: Number(meta.createdAt || 0),
      lastUsedAt: Number(meta.lastUsedAt || meta.createdAt || 0),
    };
  }
  const sanitizeTable = (rawTable, includeOrigin) => {
    const out = {};
    for (const [key, entry] of Object.entries(rawTable)) {
      if (!BLOB_HASH_RE.test(key) || !entry || typeof entry !== 'object' || !entry.byScheme || typeof entry.byScheme !== 'object') {
        migrated = true;
        continue;
      }
      const byScheme = {};
      for (const scheme of ['dark', 'light']) {
        const slot = entry.byScheme[scheme];
        if (!slot || typeof slot !== 'object' || !BLOB_HASH_RE.test(slot.blobHash || '')) continue;
        if ('iconLabel' in slot || Object.keys(slot).some((k) => !['blobHash', 'iconHash', 'updatedAt'].includes(k))) {
          migrated = true;
        }
        const iconHash = typeof slot.iconHash === 'string' && BLOB_HASH_RE.test(slot.iconHash)
          ? slot.iconHash
          : sha256Hex(`migrated\n${slot.blobHash}`, 32);
        byScheme[scheme] = {
          blobHash: slot.blobHash,
          iconHash,
          updatedAt: Number(slot.updatedAt || 0),
        };
      }
      if (!Object.keys(byScheme).length) { migrated = true; continue; }
      const clean = {
        themeScoped: Boolean(entry.themeScoped),
        byScheme,
        lastUsedAt: Number(entry.lastUsedAt || 0),
      };
      if (includeOrigin && typeof entry.originHash === 'string' && BLOB_HASH_RE.test(entry.originHash)) {
        clean.originHash = entry.originHash;
      }
      if (!includeOrigin && typeof entry.sourcePageHash === 'string' && BLOB_HASH_RE.test(entry.sourcePageHash)) {
        clean.sourcePageHash = entry.sourcePageHash;
      }
      out[key] = clean;
    }
    return out;
  };
  return {
    index: {
      version: 2,
      blobs,
      pages: sanitizeTable(parsed.pages, true),
      origins: sanitizeTable(parsed.origins, false),
    },
    migrated,
  };
}

// Strict whitelisting migrator for variants.json: strips plaintext URL arrays from
// older v2 files, retaining only hashed keys + originHash + per-scheme timestamps.
function sanitizeLoadedVariants(parsed) {
  if (!parsed || (parsed.version !== 2 && parsed.version !== 3) || !parsed.records || typeof parsed.records !== 'object') {
    return { variants: emptyVariants(), migrated: false };
  }
  let migrated = parsed.version !== 3;
  const records = {};
  for (const [key, rec] of Object.entries(parsed.records)) {
    if (!BLOB_HASH_RE.test(key) || !rec || typeof rec !== 'object') { migrated = true; continue; }
    if ('dark' in rec || 'light' in rec) migrated = true;
    const schemes = {};
    const srcSchemes = rec.schemes && typeof rec.schemes === 'object' ? rec.schemes : {};
    for (const s of ['dark', 'light']) {
      const ts = Number(srcSchemes[s] || (Array.isArray(rec[s]) && rec[s].length ? rec.updatedAt?.[s] : 0) || 0);
      if (ts > 0) schemes[s] = ts;
    }
    if (!Object.keys(schemes).length) { migrated = true; continue; }
    const clean = { schemes, lastUsedAt: Number(rec.lastUsedAt || 0) };
    if (typeof rec.originHash === 'string' && BLOB_HASH_RE.test(rec.originHash)) clean.originHash = rec.originHash;
    records[key] = clean;
  }
  return { variants: { version: 3, records }, migrated };
}

function createSiteIconCache({
  getRootDir,
  validateRaster = null,
  ttlMs = DEFAULT_TTL_MS,
  variantTtlMs = DEFAULT_VARIANT_TTL_MS,
  maxIconBytes = DEFAULT_MAX_ICON_BYTES,
  maxPages = DEFAULT_MAX_PAGES,
  maxOrigins = DEFAULT_MAX_ORIGINS,
  maxBlobs = DEFAULT_MAX_BLOBS,
  maxVariants = DEFAULT_MAX_VARIANTS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  now = () => Date.now(),
} = {}) {
  let scope = 'local';
  const indexCache = new Map();        // `${root}\n${scopeId}` -> index object
  const variantDiskCache = new Map();  // `${root}\n${scopeId}` -> persisted v3 variants metadata (no URLs)
  const variantMemCache = new Map();   // `${root}\n${scopeId}` -> Map(keyHash -> { originHash, dark, light, updatedAt })
  const cleanedLegacyRoots = new Set();
  const migratedRoots = new Set();

  function usableScope(requested) {
    const id = requested == null ? scope : String(requested).trim();
    if (!id || id === 'signed-out' || !SCOPE_RE.test(id)) return '';
    return id;
  }

  function cleanupLegacyGlobalVariants({ strict = false } = {}) {
    const base = getRootDir();
    if (!base) return;
    if (!strict && cleanedLegacyRoots.has(base)) return;
    const legacy = path.join(base, 'site-icon-variants.json');
    try {
      const stat = fs.lstatSync(legacy);
      if (stat.isSymbolicLink()) {
        if (strict) throw new Error('Refused to unlink symlinked legacy site-icon-variants.json');
        return;
      }
      if (stat.isFile()) fs.unlinkSync(legacy);
      cleanedLegacyRoots.add(base);
    } catch (err) {
      if (err?.code === 'ENOENT') { cleanedLegacyRoots.add(base); return; }
      if (strict) throw err;
    }
  }

  // One-time safe upgrade sweep across all existing scope directories under
  // site-icon-cache so unvisited historical accounts also get legacy plaintext
  // fields (v1 iconLabel, v2 variant URL arrays) scrubbed without mixing scopes,
  // following symlinks, or deleting valid cached entries.
  function migrateAllScopesOnce() {
    const base = getRootDir();
    if (!base || migratedRoots.has(base)) return;
    migratedRoots.add(base);
    cleanupLegacyGlobalVariants({ strict: false });
    const cacheRoot = verifyDirChain(base, ['site-icon-cache'], { create: false });
    if (!cacheRoot) return;
    let names;
    try { names = fs.readdirSync(cacheRoot); } catch { return; }
    for (const name of names) {
      if (!SCOPE_RE.test(name)) continue;
      const scopeDir = verifyDirChain(base, ['site-icon-cache', name], { create: false });
      if (!scopeDir) continue;
      const idxPath = path.join(scopeDir, 'index.json');
      try {
        const st = fs.lstatSync(idxPath);
        if (st.isFile() && !st.isSymbolicLink() && st.size <= 4 * 1024 * 1024 && enforcePrivateFileMode(idxPath, st)) {
          const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
          const sanitized = sanitizeLoadedIndex(parsed);
          if (sanitized.migrated) atomicWriteFile(idxPath, JSON.stringify(sanitized.index));
        }
      } catch {}
      const varPath = path.join(scopeDir, 'variants.json');
      try {
        const st = fs.lstatSync(varPath);
        if (st.isFile() && !st.isSymbolicLink() && st.size <= 4 * 1024 * 1024 && enforcePrivateFileMode(varPath, st)) {
          const parsed = JSON.parse(fs.readFileSync(varPath, 'utf8'));
          const sanitized = sanitizeLoadedVariants(parsed);
          if (sanitized.migrated) atomicWriteFile(varPath, JSON.stringify(sanitized.variants));
        }
      } catch {}
    }
  }

  function cacheKey(scopeId) {
    return `${getRootDir()}\n${scopeId}`;
  }

  function resolveScopeDir(scopeId, { create = false } = {}) {
    const id = usableScope(scopeId);
    if (!id) return null;
    migrateAllScopesOnce();
    return verifyDirChain(getRootDir(), ['site-icon-cache', id], { create });
  }

  function resolveBlobsDir(scopeId, { create = false } = {}) {
    const id = usableScope(scopeId);
    if (!id) return null;
    migrateAllScopesOnce();
    return verifyDirChain(getRootDir(), ['site-icon-cache', id, 'blobs'], { create });
  }

  function loadIndex(scopeId) {
    const id = usableScope(scopeId);
    if (!id) return emptyIndex();
    const key = cacheKey(id);
    if (indexCache.has(key)) return indexCache.get(key);
    const dir = resolveScopeDir(id, { create: false });
    let loaded = emptyIndex();
    let needsMigrationWrite = false;
    if (dir) {
      const file = path.join(dir, 'index.json');
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4 * 1024 * 1024 && enforcePrivateFileMode(file, stat)) {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          const sanitized = sanitizeLoadedIndex(parsed);
          loaded = sanitized.index;
          needsMigrationWrite = sanitized.migrated;
        }
      } catch {}
    }
    indexCache.set(key, loaded);
    // Scrub legacy plaintext fields on disk immediately, even on read-only paths.
    if (needsMigrationWrite) {
      try { pruneAndPersistIndex(id, { strict: false }); } catch {}
    }
    return loaded;
  }

  function loadVariantDisk(scopeId) {
    const id = usableScope(scopeId);
    if (!id) return emptyVariants();
    const key = cacheKey(id);
    if (variantDiskCache.has(key)) return variantDiskCache.get(key);
    const dir = resolveScopeDir(id, { create: false });
    let loaded = emptyVariants();
    let needsMigrationWrite = false;
    if (dir) {
      const file = path.join(dir, 'variants.json');
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4 * 1024 * 1024 && enforcePrivateFileMode(file, stat)) {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          const sanitized = sanitizeLoadedVariants(parsed);
          loaded = sanitized.variants;
          needsMigrationWrite = sanitized.migrated;
        }
      } catch {}
    }
    variantDiskCache.set(key, loaded);
    if (needsMigrationWrite) {
      try { persistVariantDisk(id, { strict: false }); } catch {}
    }
    return loaded;
  }

  function getVariantMem(scopeId) {
    const key = cacheKey(scopeId);
    let map = variantMemCache.get(key);
    if (!map) { map = new Map(); variantMemCache.set(key, map); }
    return map;
  }

  function pruneAndPersistIndex(scopeId, { strict = false } = {}) {
    const id = usableScope(scopeId);
    if (!id) return false;
    const data = loadIndex(id);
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

    const dir = resolveScopeDir(id, { create: true });
    const bdir = resolveBlobsDir(id, { create: true });
    if (!dir || !bdir) {
      if (strict) throw new Error('Site icon cache directory failed safety checks');
      return false;
    }
    if (!atomicWriteFile(path.join(dir, 'index.json'), JSON.stringify(data))) {
      if (strict) throw new Error('Failed to persist site icon cache index');
      return false;
    }
    const entries = fs.readdirSync(bdir);
    for (const name of entries) {
      if (!name.endsWith('.bin')) continue;
      const hash = name.slice(0, -4);
      if (!data.blobs[hash]) {
        const full = path.join(bdir, name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) {
          if (strict) throw new Error('Refused to unlink symlink inside site icon blobs directory');
          continue;
        }
        fs.unlinkSync(full);
      }
    }
    return true;
  }

  function persistVariantDisk(scopeId, { strict = false } = {}) {
    const id = usableScope(scopeId);
    if (!id) return false;
    const data = loadVariantDisk(id);
    const ts = now();
    for (const [key, rec] of Object.entries(data.records)) {
      if (!rec || typeof rec !== 'object' || !rec.schemes) { delete data.records[key]; continue; }
      for (const s of Object.keys(rec.schemes)) {
        if (!(Number(rec.schemes[s] || 0) > ts - variantTtlMs)) delete rec.schemes[s];
      }
      if (!Object.keys(rec.schemes).length) delete data.records[key];
    }
    const keys = Object.keys(data.records);
    if (keys.length > maxVariants) {
      keys.sort((a, b) => Number(data.records[a]?.lastUsedAt || 0) - Number(data.records[b]?.lastUsedAt || 0));
      for (const k of keys.slice(0, keys.length - maxVariants)) delete data.records[k];
    }
    const dir = resolveScopeDir(id, { create: true });
    if (!dir) {
      if (strict) throw new Error('Site icon variants directory failed safety checks');
      return false;
    }
    if (!atomicWriteFile(path.join(dir, 'variants.json'), JSON.stringify(data))) {
      if (strict) throw new Error('Failed to persist site icon variants');
      return false;
    }
    return true;
  }

  function readValidatedBlob(blobHash, scopeId) {
    const bdir = resolveBlobsDir(scopeId, { create: false });
    if (!bdir || !BLOB_HASH_RE.test(blobHash || '')) return null;
    const file = path.join(bdir, `${blobHash}.bin`);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxIconBytes) return null;
      if (!enforcePrivateFileMode(file, stat)) return null;
      const bytes = fs.readFileSync(file);
      if (bytes.length <= 0 || bytes.length > maxIconBytes) return null;
      if (sha256Hex(bytes, 32) !== blobHash) return null;
      const mime = detectMagicImageType(bytes, { validateRaster });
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
    migrateAllScopesOnce();
    if (next === scope) return scope;
    scope = next;
    return scope;
  }

  function getAccountScope() {
    return scope;
  }

  function recordTabIcon({ pageUrl, iconUrl, dataUrl, scheme = 'light', themeScoped = false, scopeId } = {}) {
    const id = usableScope(scopeId);
    if (!id) return false;
    const identity = pageIdentity(pageUrl);
    if (!identity) return false;
    const parsed = parseDataUrlBytes(dataUrl, maxIconBytes, { validateRaster });
    if (!parsed) return false;
    const normalizedScheme = scheme === 'dark' ? 'dark' : 'light';
    const otherScheme = normalizedScheme === 'dark' ? 'light' : 'dark';
    const blobHash = sha256Hex(parsed.bytes, 32);
    const iconHash = sha256Hex(`icon\n${String(iconUrl || parsed.mime)}`, 32);

    const bdir = resolveBlobsDir(id, { create: true });
    if (!bdir) return false;
    if (!ensureVerifiedBlobFile(bdir, blobHash, parsed.bytes)) return false;

    const data = loadIndex(id);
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
      const differsAcrossTheme = !!(other && (other.blobHash !== blobHash || (other.iconHash && other.iconHash !== iconHash)));
      byScheme[normalizedScheme] = { blobHash, iconHash, updatedAt: ts };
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
    return pruneAndPersistIndex(id);
  }

  // Live variant URLs stay strictly in memory (never written in plaintext with
  // path/query to disk); variants.json stores only hashed keys + scheme timestamps.
  function recordVariants({ pageUrl, urls = [], themeUrls = [], scheme = 'dark', scopeId, recordFlagOnly = false } = {}) {
    const id = usableScope(scopeId);
    if (!id) return false;
    const identity = pageIdentity(pageUrl);
    if (!identity) return false;
    const normalizedScheme = scheme === 'dark' ? 'dark' : 'light';
    const matching = recordFlagOnly ? [] : [...new Set((themeUrls || []).map(stripFragmentUrl).filter(Boolean))].slice(0, 12);
    const hasVariant = recordFlagOnly || matching.length > 0;
    if (hasVariant) markThemeScoped(pageUrl, { scopeId: id });
    const mem = getVariantMem(id);
    const disk = loadVariantDisk(id);
    const ts = now();
    let diskChanged = false;
    for (const rawKey of [pageUrl, ...(urls || [])]) {
      const keyHash = variantKeyHash(rawKey);
      if (!keyHash) continue;
      if (!recordFlagOnly) {
        const prevMem = mem.get(keyHash) || {};
        mem.set(keyHash, {
          ...prevMem,
          originHash: identity.originHash,
          [normalizedScheme]: matching,
          updatedAt: { ...(prevMem.updatedAt || {}), [normalizedScheme]: ts },
        });
        if (mem.size > maxVariants) mem.delete(mem.keys().next().value);
      }
      const prevDisk = disk.records[keyHash] && typeof disk.records[keyHash] === 'object' ? disk.records[keyHash] : { schemes: {} };
      const schemes = { ...(prevDisk.schemes || {}) };
      if (hasVariant) schemes[normalizedScheme] = ts;
      else if (!prevDisk.flagOnly) delete schemes[normalizedScheme];
      if (Object.keys(schemes).length > 0) {
        disk.records[keyHash] = {
          originHash: identity.originHash,
          schemes,
          ...(recordFlagOnly || prevDisk.flagOnly ? { flagOnly: true } : {}),
          lastUsedAt: ts,
        };
        diskChanged = true;
      } else if (disk.records[keyHash]) {
        delete disk.records[keyHash];
        diskChanged = true;
      }
    }
    if (diskChanged) return persistVariantDisk(id);
    return true;
  }

  function lookupVariants({ pageUrl, iconUrl, scheme = 'dark', scopeId } = {}) {
    const id = usableScope(scopeId);
    if (!id) return { urls: [], hasAny: false, fresh: false, hasDiskVariantForScheme: false };
    const normalizedScheme = scheme === 'dark' ? 'dark' : 'light';
    const ts = now();
    const key1 = variantKeyHash(pageUrl);
    const key2 = variantKeyHash(iconUrl);
    const mem = getVariantMem(id);
    const memEntry = (key1 && mem.get(key1)) || (key2 && mem.get(key2)) || null;
    const disk = loadVariantDisk(id);
    const diskEntry = (key1 && disk.records[key1]) || (key2 && disk.records[key2]) || null;

    const freshMemDark = Number(memEntry?.updatedAt?.dark || 0) > ts - variantTtlMs;
    const freshMemLight = Number(memEntry?.updatedAt?.light || 0) > ts - variantTtlMs;
    const freshDiskDark = Number(diskEntry?.schemes?.dark || 0) > ts - variantTtlMs;
    const freshDiskLight = Number(diskEntry?.schemes?.light || 0) > ts - variantTtlMs;

    const hasAny = Boolean(
      (freshMemDark && memEntry?.dark?.length)
      || (freshMemLight && memEntry?.light?.length)
      || freshDiskDark
      || freshDiskLight,
    );
    const fresh = Number(memEntry?.updatedAt?.[normalizedScheme] || 0) > ts - variantTtlMs;
    const urls = fresh && Array.isArray(memEntry?.[normalizedScheme]) ? memEntry[normalizedScheme] : [];
    const hasDiskVariantForScheme = normalizedScheme === 'dark' ? freshDiskDark : freshDiskLight;
    return { urls, hasAny, fresh, hasDiskVariantForScheme };
  }

  function markThemeScoped(pageUrl, { scopeId } = {}) {
    const id = usableScope(scopeId);
    if (!id) return;
    const identity = pageIdentity(pageUrl);
    if (!identity) return;
    const data = loadIndex(id);
    let changed = false;
    for (const [table, key] of [[data.pages, identity.pageHash], [data.origins, identity.originHash]]) {
      if (table[key] && !table[key].themeScoped) {
        table[key].themeScoped = true;
        changed = true;
      }
    }
    if (changed) pruneAndPersistIndex(id);
  }

  function lookupTabIcon({ pageUrl, scheme = 'light', requireSchemeMatch = false, scopeId } = {}) {
    const id = usableScope(scopeId);
    if (!id) return null;
    const identity = pageIdentity(pageUrl);
    if (!identity) return null;
    const normalizedScheme = scheme === 'dark' ? 'dark' : 'light';
    const otherScheme = normalizedScheme === 'dark' ? 'light' : 'dark';
    const data = loadIndex(id);
    const ts = now();

    const tryEntry = (entry) => {
      if (!entry || typeof entry !== 'object' || !entry.byScheme) return { matchedEntry: false, result: null };
      const primary = entry.byScheme[normalizedScheme];
      if (primary && ts - Number(primary.updatedAt || 0) <= ttlMs) {
        const blob = readValidatedBlob(primary.blobHash, id);
        if (blob) {
          entry.lastUsedAt = ts;
          if (data.blobs[primary.blobHash]) data.blobs[primary.blobHash].lastUsedAt = ts;
          return { matchedEntry: true, result: { url: `cached:${primary.blobHash}`, data: blob.data, scheme: normalizedScheme } };
        }
      }
      if (!requireSchemeMatch && !entry.themeScoped) {
        const fallback = entry.byScheme[otherScheme];
        if (fallback && ts - Number(fallback.updatedAt || 0) <= ttlMs) {
          const blob = readValidatedBlob(fallback.blobHash, id);
          if (blob) {
            entry.lastUsedAt = ts;
            if (data.blobs[fallback.blobHash]) data.blobs[fallback.blobHash].lastUsedAt = ts;
            return { matchedEntry: true, result: { url: `cached:${fallback.blobHash}`, data: blob.data, scheme: otherScheme } };
          }
        }
      }
      return { matchedEntry: Boolean(entry.themeScoped || requireSchemeMatch), result: null };
    };

    const pageAttempt = tryEntry(data.pages[identity.pageHash]);
    if (pageAttempt.result) return pageAttempt.result;
    if (pageAttempt.matchedEntry) return null;
    const originAttempt = tryEntry(data.origins[identity.originHash]);
    return originAttempt.result;
  }

  function assertStrictScopeSafety(id) {
    const scopeDir = assertSafeExistingChain(getRootDir(), ['site-icon-cache', id]);
    if (!scopeDir) return null;
    assertSafeExistingChain(getRootDir(), ['site-icon-cache', id, 'blobs']);
    assertSafeExistingFile(path.join(scopeDir, 'index.json'));
    assertSafeExistingFile(path.join(scopeDir, 'variants.json'));
    return scopeDir;
  }

  function invalidatePage(pageUrl, { scopeId, strict = false } = {}) {
    const id = usableScope(scopeId);
    if (!id) return false;
    if (strict) assertStrictScopeSafety(id);
    const identity = pageIdentity(pageUrl);
    if (!identity) return false;
    const data = loadIndex(id);
    let changed = false;
    if (data.pages[identity.pageHash]) {
      delete data.pages[identity.pageHash];
      changed = true;
    }
    if (data.origins[identity.originHash]?.sourcePageHash === identity.pageHash) {
      delete data.origins[identity.originHash];
      changed = true;
    }
    if (changed) pruneAndPersistIndex(id, { strict });
    return changed;
  }

  function invalidateOrigin(originUrl, { scopeId, strict = true } = {}) {
    const id = usableScope(scopeId);
    if (!id) {
      if (strict && scopeId && scopeId !== 'signed-out') throw new Error('Invalid site icon scope');
      return false;
    }
    if (strict) assertStrictScopeSafety(id);
    const identity = pageIdentity(originUrl);
    if (!identity) return false;
    const data = loadIndex(id);
    let indexChanged = false;
    if (data.origins[identity.originHash]) {
      delete data.origins[identity.originHash];
      indexChanged = true;
    }
    for (const [pageHash, entry] of Object.entries(data.pages)) {
      if (entry?.originHash === identity.originHash) {
        delete data.pages[pageHash];
        indexChanged = true;
      }
    }
    if (indexChanged) pruneAndPersistIndex(id, { strict });

    const mem = getVariantMem(id);
    for (const [key, rec] of [...mem.entries()]) {
      if (rec?.originHash === identity.originHash) mem.delete(key);
    }
    const vdata = loadVariantDisk(id);
    let variantsChanged = false;
    for (const [key, rec] of Object.entries(vdata.records)) {
      if (rec?.originHash === identity.originHash) {
        delete vdata.records[key];
        variantsChanged = true;
      }
    }
    if (variantsChanged) persistVariantDisk(id, { strict });
    return indexChanged || variantsChanged;
  }

  function clearScope(scopeId, { strict = true } = {}) {
    const id = usableScope(scopeId);
    if (!id) {
      if (strict && scopeId && scopeId !== 'signed-out') throw new Error('Invalid site icon scope');
      return;
    }
    const key = cacheKey(id);
    indexCache.set(key, emptyIndex());
    variantDiskCache.set(key, emptyVariants());
    variantMemCache.delete(key);
    const target = assertStrictScopeSafety(id);
    if (!target) return;
    if (strict) assertNoSymlinksRecursive(target);
    fs.rmSync(target, { recursive: true, force: false });
  }

  // Global machine-wide icon cache clear matching `httpCache`'s all-tabs semantics.
  // Pre-flights the entire subtree for symlinks before removing anything so we
  // never silently unlink a symlink and falsely report clean success.
  function clearAllScopes({ strict = true } = {}) {
    indexCache.clear();
    variantDiskCache.clear();
    variantMemCache.clear();
    cleanupLegacyGlobalVariants({ strict });
    const cacheRoot = assertSafeExistingChain(getRootDir(), ['site-icon-cache']);
    if (!cacheRoot) return;
    const entries = fs.readdirSync(cacheRoot);
    for (const name of entries) {
      const full = path.join(cacheRoot, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        if (strict) throw new Error(`Refused to clear unsafe entry inside site-icon-cache: ${name}`);
        continue;
      }
      if (strict) assertNoSymlinksRecursive(full);
    }
    for (const name of entries) {
      const full = path.join(cacheRoot, name);
      let stat;
      try { stat = fs.lstatSync(full); } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      fs.rmSync(full, { recursive: true, force: false });
    }
  }

  function resetMemory() {
    indexCache.clear();
    variantDiskCache.clear();
    variantMemCache.clear();
  }

  return {
    setAccountScope,
    getAccountScope,
    recordTabIcon,
    recordVariants,
    lookupVariants,
    markThemeScoped,
    lookupTabIcon,
    invalidatePage,
    invalidateOrigin,
    clearCurrentScope: (opts) => clearScope(scope, opts),
    clearScope,
    clearAllScopes,
    resetMemory,
    cleanupLegacyGlobalVariants,
  };
}

module.exports = {
  createSiteIconCache,
  accountScopeId,
  pageIdentity,
  variantKeyHash,
  isSafeSvgText,
  detectMagicImageType,
  parseDataUrlBytes,
  DEFAULT_TTL_MS,
  DEFAULT_VARIANT_TTL_MS,
  DEFAULT_MAX_ICON_BYTES,
};
