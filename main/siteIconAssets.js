// Anonymous, bounded image transport for trusted UI only.
// Successfully decoded tab icons are persisted locally per account scope with
// strict TTL, capacity, symlink, permission, and content guards. Icon bytes are
// never synced remotely and never fetched in cacheOnly or signed-out tab mode.
const { app, net, nativeImage } = require('electron');
const crypto = require('node:crypto');
const { getBrowserSession } = require('./cobrowserSession');
const { safeIconUrl } = require('./cobrowserBookmarks');
const { canonicalDataIcon } = require('./iconDataUrl');
const {
  createSiteIconCache,
  pageIdentity,
  isSafeSvgText,
  parseDataUrlBytes,
  DEFAULT_MAX_ICON_BYTES,
} = require('./siteIconCache');

let sessionAssets = new WeakMap();
const ASSET_TTL = 5 * 60 * 1000;
const MAX_ICON_BYTES = 1024 * 1024;
const COMMIT_TTL_MS = 15 * 1000;
const MAX_PENDING_COMMITS = 64;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/;

function validateRaster(bytes) {
  if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') return true;
  try {
    const img = nativeImage.createFromBuffer(bytes);
    if (!img || img.isEmpty()) return false;
    const sz = img.getSize();
    return Boolean(sz && sz.width > 0 && sz.height > 0);
  } catch {
    return false;
  }
}

const diskCache = createSiteIconCache({
  getRootDir: () => app.getPath('userData'),
  validateRaster,
});

// Single authoritative lifecycle/scope state guarding every async icon operation.
const lifecycle = {
  scopeId: diskCache.getAccountScope(),
  scopeEpoch: 1,
  globalClearGen: 1,
  originGen: new Map(),     // `${scopeId}\n${originHash}` -> number
  pageGen: new Map(),       // `${scopeId}\n${pageHash}` -> number
  pageWriteSeq: new Map(),  // `${scopeId}\n${pageHash}\n${scheme}` -> number
};
const pendingCommits = new Map(); // token -> { lease, pageUrl, iconUrl, dataUrl, scheme, themeScoped, validateDoc, expiresAt }

function bumpCounter(map, key) {
  const next = (map.get(key) || 0) + 1;
  map.set(key, next);
  if (map.size > 4096) map.delete(map.keys().next().value);
  return next;
}

function captureLease(pageUrl, scheme = 'light', { claimWrite = false } = {}) {
  const scopeId = lifecycle.scopeId;
  const identity = pageIdentity(pageUrl);
  const originKey = identity ? `${scopeId}\n${identity.originHash}` : '';
  const pageKey = identity ? `${scopeId}\n${identity.pageHash}` : '';
  const writeKey = identity ? `${scopeId}\n${identity.pageHash}\n${scheme}` : '';
  const writeSeq = claimWrite && writeKey ? bumpCounter(lifecycle.pageWriteSeq, writeKey) : 0;
  return {
    scopeId,
    scopeEpoch: lifecycle.scopeEpoch,
    globalClearGen: lifecycle.globalClearGen,
    originKey,
    originGen: originKey ? (lifecycle.originGen.get(originKey) || 0) : 0,
    pageKey,
    pageGen: pageKey ? (lifecycle.pageGen.get(pageKey) || 0) : 0,
    writeKey,
    writeSeq,
  };
}

function isLeaseValid(lease, validateDoc) {
  if (!lease) return false;
  if (lease.scopeEpoch !== lifecycle.scopeEpoch || lease.scopeId !== lifecycle.scopeId) return false;
  if (lease.globalClearGen !== lifecycle.globalClearGen) return false;
  if (lease.originKey && (lifecycle.originGen.get(lease.originKey) || 0) !== lease.originGen) return false;
  if (lease.pageKey && (lifecycle.pageGen.get(lease.pageKey) || 0) !== lease.pageGen) return false;
  if (lease.writeKey && lease.writeSeq && (lifecycle.pageWriteSeq.get(lease.writeKey) || 0) !== lease.writeSeq) return false;
  if (typeof validateDoc === 'function') {
    try { if (!validateDoc(lease.scopeEpoch)) return false; } catch { return false; }
  }
  return true;
}

function prunePendingCommits() {
  const now = Date.now();
  for (const [token, entry] of pendingCommits) {
    if (entry.expiresAt <= now || !isLeaseValid(entry.lease, entry.validateDoc)) pendingCommits.delete(token);
  }
  while (pendingCommits.size > MAX_PENDING_COMMITS) {
    pendingCommits.delete(pendingCommits.keys().next().value);
  }
}

function registerPendingCommit(entry) {
  prunePendingCommits();
  const token = crypto.randomBytes(16).toString('hex');
  pendingCommits.set(token, { ...entry, expiresAt: Date.now() + COMMIT_TTL_MS });
  return token;
}

function remoteIconUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

function detectedType(bytes, header) {
  const declared = String(header || '').split(';')[0].trim().toLowerCase();
  if (declared === 'image/svg+xml') {
    return isSafeSvgText(bytes.toString('utf8')) ? 'image/svg+xml' : '';
  }
  if (IMAGE_TYPES.test(declared)) return declared;
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return 'image/x-icon';
  if (isSafeSvgText(bytes.toString('utf8'))) return 'image/svg+xml';
  return '';
}

function safeInlineIcon(value) {
  const canonical = canonicalDataIcon(value);
  if (!canonical) return null;
  if (canonical.startsWith('data:image/svg+xml;base64,')) {
    const raw = Buffer.from(canonical.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
    if (!isSafeSvgText(raw)) return null;
  }
  return canonical;
}

function markPageThemeScoped(page, scheme = 'dark', expectedScopeEpoch) {
  if (!safeIconUrl(page)) return;
  if (lifecycle.scopeId === 'signed-out') return;
  if (expectedScopeEpoch != null && Number(expectedScopeEpoch) !== lifecycle.scopeEpoch) return;
  diskCache.markThemeScoped(page, { scopeId: lifecycle.scopeId });
  diskCache.recordVariants({
    pageUrl: page,
    urls: [],
    themeUrls: [],
    scheme: scheme === 'dark' ? 'dark' : 'light',
    scopeId: lifecycle.scopeId,
    recordFlagOnly: true,
  });
}

function rememberVariants(page, urls, themeUrls, scheme = 'dark', expectedScopeEpoch) {
  if (!safeIconUrl(page)) return;
  if (lifecycle.scopeId === 'signed-out') return;
  if (expectedScopeEpoch != null && Number(expectedScopeEpoch) !== lifecycle.scopeEpoch) return;
  diskCache.recordVariants({
    pageUrl: page,
    urls,
    themeUrls,
    scheme: scheme === 'dark' ? 'dark' : 'light',
    scopeId: lifecycle.scopeId,
  });
}

async function fetchAsset(url, networkSession, expectedScopeEpoch) {
  let assets = sessionAssets.get(networkSession);
  if (!assets) { assets = new Map(); sessionAssets.set(networkSession, assets); }
  const cacheKey = `${expectedScopeEpoch}\n${url}`;
  const cached = assets.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.task;
  const task = (async () => {
    const inline = safeInlineIcon(url);
    if (inline) return inline;
    const target = remoteIconUrl(url);
    if (!target) return null;
    return await new Promise((resolve) => {
      let settled = false, redirects = 0, size = 0;
      const chunks = [];
      const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const request = net.request({
        method: 'GET',
        url: target,
        session: networkSession,
        redirect: 'manual',
        useSessionCookies: false,
        cache: 'no-cache',
      });
      const timer = setTimeout(() => { request.abort(); finish(null); }, 4000);
      request.on('redirect', (_status, _method, redirectUrl) => {
        redirects += 1;
        if (redirects > 4 || !remoteIconUrl(redirectUrl) || lifecycle.scopeEpoch !== expectedScopeEpoch) {
          request.abort();
          finish(null);
          return;
        }
        request.followRedirect();
      });
      request.on('response', response => {
        if (response.statusCode < 200 || response.statusCode >= 300 || lifecycle.scopeEpoch !== expectedScopeEpoch) {
          response.resume();
          finish(null);
          return;
        }
        response.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_ICON_BYTES || lifecycle.scopeEpoch !== expectedScopeEpoch) {
            request.abort();
            finish(null);
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.on('end', () => {
          if (lifecycle.scopeEpoch !== expectedScopeEpoch) { finish(null); return; }
          const bytes = Buffer.concat(chunks);
          const type = detectedType(bytes, response.headers['content-type']);
          finish(type ? `data:${type};base64,${bytes.toString('base64')}` : null);
        });
      });
      request.on('error', () => finish(null));
      request.end();
    });
  })();
  assets.set(cacheKey, { task, expiresAt: Date.now() + ASSET_TTL });
  if (assets.size > 64) assets.delete(assets.keys().next().value);
  const result = await task;
  if ((!result || lifecycle.scopeEpoch !== expectedScopeEpoch) && assets.get(cacheKey)?.task === task) {
    assets.delete(cacheKey);
  }
  return lifecycle.scopeEpoch === expectedScopeEpoch ? result : null;
}

function commitDecodedIcon(commitToken) {
  if (typeof commitToken !== 'string' || !commitToken) return { committed: false, stale: true };
  const entry = pendingCommits.get(commitToken);
  pendingCommits.delete(commitToken);
  if (!entry || entry.expiresAt <= Date.now() || !isLeaseValid(entry.lease, entry.validateDoc)) {
    return { committed: false, stale: true };
  }
  const latestVariants = diskCache.lookupVariants({
    pageUrl: entry.pageUrl,
    iconUrl: entry.iconUrl,
    scheme: entry.scheme,
    scopeId: entry.lease.scopeId,
  });
  const resolvedThemeScoped = Boolean(entry.themeScoped || latestVariants.hasAny);
  const ok = diskCache.recordTabIcon({
    pageUrl: entry.pageUrl,
    iconUrl: entry.iconUrl,
    dataUrl: entry.dataUrl,
    scheme: entry.scheme,
    themeScoped: resolvedThemeScoped,
    scopeId: entry.lease.scopeId,
  });
  if (ok && Array.isArray(entry.aliasPageUrls) && entry.aliasPageUrls.length > 0) {
    for (const aliasUrl of entry.aliasPageUrls) {
      if (resolvedThemeScoped) {
        diskCache.markThemeScoped({ pageUrl: aliasUrl, scheme: entry.scheme, scopeId: entry.lease.scopeId });
      }
      diskCache.recordTabIcon({
        pageUrl: aliasUrl,
        iconUrl: entry.iconUrl,
        dataUrl: entry.dataUrl,
        scheme: entry.scheme,
        themeScoped: resolvedThemeScoped,
        scopeId: entry.lease.scopeId,
      });
    }
  }
  return { committed: ok, stale: false };
}

async function iconAsset({
  action,
  commitToken,
  url,
  pageUrl,
  dark,
  purpose,
  cacheOnly,
  scopeEpoch,
  themeScoped: hintThemeScoped,
  aliasPageUrls,
  validateDoc,
} = {}) {
  if (action === 'commit') return commitDecodedIcon(commitToken);

  const scheme = dark ? 'dark' : 'light';
  const safePage = safeIconUrl(pageUrl);

  if (cacheOnly) {
    const lease = captureLease(safePage, scheme, { claimWrite: false });
    if (!safePage || lease.scopeId === 'signed-out') {
      return { candidates: [], cacheOnly: true, epoch: lease.scopeEpoch };
    }
    const variantInfo = diskCache.lookupVariants({ pageUrl: safePage, scheme, scopeId: lease.scopeId });
    // Any fresh theme variant (dark OR light) marks this page as theme-scoped:
    // never substitute the opposite scheme's cached icon (e.g. dark white icon in light mode).
    const requireSchemeMatch = Boolean(variantInfo.hasAny);
    const hit = diskCache.lookupTabIcon({
      pageUrl: safePage,
      scheme,
      requireSchemeMatch,
      scopeId: lease.scopeId,
    });
    if (!isLeaseValid(lease)) return { candidates: [], cacheOnly: true, stale: true, epoch: lifecycle.scopeEpoch };
    return { candidates: hit ? [{ url: hit.url, data: hit.data }] : [], cacheOnly: true, epoch: lease.scopeEpoch };
  }

  // Reject stale-account or signed-out tab candidate fetches before hitting the network.
  if (scopeEpoch != null && Number(scopeEpoch) !== lifecycle.scopeEpoch) {
    return { candidates: [], stale: true, epoch: lifecycle.scopeEpoch };
  }
  if (purpose === 'tab' && lifecycle.scopeId === 'signed-out') {
    return { candidates: [], stale: true, epoch: lifecycle.scopeEpoch };
  }
  if (typeof validateDoc === 'function') {
    try { if (!validateDoc(lifecycle.scopeEpoch)) return { candidates: [], stale: true, epoch: lifecycle.scopeEpoch }; }
    catch { return { candidates: [], stale: true, epoch: lifecycle.scopeEpoch }; }
  }

  url = safeInlineIcon(url) || remoteIconUrl(url);
  if (!url) return null;

  const lease = captureLease(safePage, scheme, { claimWrite: purpose === 'tab' && Boolean(safePage) });
  const variantInfo = diskCache.lookupVariants({ pageUrl: safePage, iconUrl: url, scheme, scopeId: lease.scopeId });
  // Bookmark metadata must never rewrite authoritative tab event candidates.
  const alternatives = purpose === 'tab' || !variantInfo.fresh ? [] : variantInfo.urls;
  const urls = [...new Set([...alternatives, url])];
  const networkSession = getBrowserSession();
  const fetched = await Promise.all(urls.map(async src => ({
    url: src,
    data: await fetchAsset(src, networkSession, lease.scopeEpoch),
  })));

  if (!isLeaseValid(lease, validateDoc)) {
    return { candidates: [], stale: true, epoch: lifecycle.scopeEpoch };
  }

  const themeScoped = Boolean(hintThemeScoped || variantInfo.hasAny);
  const safeAliases = Array.isArray(aliasPageUrls)
    ? [...new Set(aliasPageUrls.map(safeIconUrl).filter((u) => u && u !== safePage))].slice(0, 2)
    : [];
  const candidates = fetched.map(item => {
    if (purpose === 'tab' && safePage && item.data && lease.scopeId !== 'signed-out') {
      const parsed = parseDataUrlBytes(item.data, DEFAULT_MAX_ICON_BYTES, { validateRaster });
      if (parsed) {
        const token = registerPendingCommit({
          lease,
          pageUrl: safePage,
          aliasPageUrls: safeAliases,
          iconUrl: item.url,
          dataUrl: item.data,
          scheme,
          themeScoped,
          validateDoc,
        });
        return { url: item.url, data: item.data, commitToken: token };
      }
    }
    return { url: item.url, data: item.data };
  });

  return { candidates, epoch: lease.scopeEpoch };
}

function invalidatePageIcons(pageUrl, urls = [], { persistent = false, scopeId } = {}) {
  const targetScope = scopeId == null ? lifecycle.scopeId : String(scopeId);
  const safePage = safeIconUrl(pageUrl);
  const identity = pageIdentity(safePage);
  if (identity) bumpCounter(lifecycle.pageGen, `${targetScope}\n${identity.pageHash}`);
  const variantInfoDark = safePage ? diskCache.lookupVariants({ pageUrl: safePage, scheme: 'dark', scopeId: targetScope }) : { urls: [] };
  const variantInfoLight = safePage ? diskCache.lookupVariants({ pageUrl: safePage, scheme: 'light', scopeId: targetScope }) : { urls: [] };
  const assets = sessionAssets.get(getBrowserSession());
  if (assets) {
    const dropSet = new Set([...urls, ...variantInfoDark.urls, ...variantInfoLight.urls]);
    for (const key of [...assets.keys()]) {
      const sep = key.indexOf('\n');
      const rawUrl = sep >= 0 ? key.slice(sep + 1) : key;
      if (dropSet.has(rawUrl)) assets.delete(key);
    }
  }
  prunePendingCommits();
  if (persistent && safePage) diskCache.invalidatePage(safePage, { scopeId: targetScope, strict: true });
}

function setIconAccountScope(identity) {
  const previous = lifecycle.scopeId;
  const next = diskCache.setAccountScope(identity);
  if (next !== previous) {
    lifecycle.scopeId = next;
    lifecycle.scopeEpoch += 1;
    sessionAssets = new WeakMap();
    pendingCommits.clear();
  }
  return { changed: next !== previous, scope: next, epoch: lifecycle.scopeEpoch };
}

function getIconAccountScope() {
  return lifecycle.scopeId;
}

function getIconAccountScopeEpoch() {
  return lifecycle.scopeEpoch;
}

function beginIconCacheClear({ action, origin, scopeId } = {}) {
  const targetScope = scopeId == null ? lifecycle.scopeId : String(scopeId);
  if (action === 'httpCache') {
    lifecycle.globalClearGen += 1;
    sessionAssets = new WeakMap();
    pendingCommits.clear();
  } else if (origin) {
    const identity = pageIdentity(origin);
    if (identity) bumpCounter(lifecycle.originGen, `${targetScope}\n${identity.originHash}`);
    if (targetScope === lifecycle.scopeId) sessionAssets = new WeakMap();
  }
  prunePendingCommits();
}

function invalidateOriginIcons(originUrl, { scopeId } = {}) {
  const targetScope = scopeId == null ? lifecycle.scopeId : String(scopeId);
  beginIconCacheClear({ action: 'cache', origin: originUrl, scopeId: targetScope });
  return diskCache.invalidateOrigin(originUrl, { scopeId: targetScope, strict: true });
}

function clearPersistentIconCache({ scopeId } = {}) {
  const targetScope = scopeId == null ? lifecycle.scopeId : String(scopeId);
  beginIconCacheClear({ action: 'httpCache', scopeId: targetScope });
  diskCache.clearScope(targetScope, { strict: true });
}

function clearAllPersistentIconCaches() {
  beginIconCacheClear({ action: 'httpCache' });
  diskCache.clearAllScopes({ strict: true });
}

module.exports = {
  iconAsset,
  rememberVariants,
  markPageThemeScoped,
  invalidatePageIcons,
  setIconAccountScope,
  getIconAccountScope,
  getIconAccountScopeEpoch,
  beginIconCacheClear,
  invalidateOriginIcons,
  clearPersistentIconCache,
  clearAllPersistentIconCaches,
  clearAssetCache: () => {
    lifecycle.globalClearGen += 1;
    sessionAssets = new WeakMap();
    pendingCommits.clear();
    diskCache.resetMemory();
  },
};
