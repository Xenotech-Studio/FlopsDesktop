// Anonymous, bounded image transport for trusted UI only. Never persist image bytes.
const { app, net } = require('electron');
const { getBrowserSession } = require('./cobrowserSession');
const fs = require('node:fs');
const path = require('node:path');
const { safeIconUrl } = require('./cobrowserBookmarks');
let sessionAssets = new WeakMap();
const ASSET_TTL = 5 * 60 * 1000;
const VARIANT_TTL = 24 * 60 * 60 * 1000;
const MAX_ICON_BYTES = 1024 * 1024;
const MAX_DATA_ICON_BYTES = 256 * 1024;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/;
let variants;
function remoteIconUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try { const url = new URL(value); return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : ''; } catch { return ''; }
}
function dataIcon(value) {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_DATA_ICON_BYTES * 4 / 3) + 128) return null;
  const match = /^data:(image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([a-z0-9+/=]+)$/i.exec(value);
  if (!match) return null;
  try {
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > MAX_DATA_ICON_BYTES) return null;
    return `data:${match[1].toLowerCase()};base64,${bytes.toString('base64')}`;
  } catch { return null; }
}
function detectedType(bytes, header) {
  const declared = String(header || '').split(';')[0].trim().toLowerCase();
  if (IMAGE_TYPES.test(declared)) return declared;
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return 'image/x-icon';
  const text = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('utf8').replace(/^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?/i, '').trimStart();
  if (/^<svg(?:\s|>)/i.test(text)) return 'image/svg+xml';
  return '';
}
function registry() {
  if (!variants) {
    try { fs.chmodSync(path.join(app.getPath('userData'), 'site-icon-variants.json'), 0o600); } catch {}
    try { variants = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'site-icon-variants.json'), 'utf8')); } catch { variants = {}; }
  }
  return variants;
}
function rememberVariants(page, urls, themeUrls, scheme = 'dark') {
  if (!safeIconUrl(page)) return;
  const matching = [...new Set((themeUrls || []).map(safeIconUrl).filter(Boolean))].slice(0, 12);
  const records = registry();
  let changed = false;
  for (const key of [page, ...urls].map(safeIconUrl).filter(Boolean)) {
    const previous = Array.isArray(records[key]) ? { dark: records[key] } : records[key] || {};
    changed = true;
    records[key] = { ...previous, [scheme]: matching, updatedAt: { ...previous.updatedAt, [scheme]: Date.now() } };
  }
  if (!changed) return;
  const keys = Object.keys(records);
  for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete records[key];
  clearTimeout(rememberVariants.timer);
  rememberVariants.timer = setTimeout(() => {
    try {
      const file = path.join(app.getPath('userData'), 'site-icon-variants.json');
      fs.writeFileSync(file, JSON.stringify(records), { mode: 0o600 });
      fs.chmodSync(file, 0o600);
    } catch {}
  }, 250);
  rememberVariants.timer.unref();
}
async function fetchAsset(url, networkSession) {
  let assets = sessionAssets.get(networkSession);
  if (!assets) { assets = new Map(); sessionAssets.set(networkSession, assets); }
  const cached = assets.get(url);
  if (cached && cached.expiresAt > Date.now()) return cached.task;
  const task = (async () => {
    const inline = dataIcon(url);
    if (inline) return inline;
    const target = remoteIconUrl(url);
    if (!target) return null;
    return await new Promise((resolve) => {
      let settled = false, redirects = 0, size = 0;
      const chunks = [];
      const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const request = net.request({ method: 'GET', url: target, session: networkSession,
        redirect: 'manual', useSessionCookies: false, cache: 'no-cache' });
      const timer = setTimeout(() => { request.abort(); finish(null); }, 4000);
      request.on('redirect', (_status, _method, redirectUrl) => {
        redirects += 1;
        if (redirects > 4 || !remoteIconUrl(redirectUrl)) { request.abort(); finish(null); return; }
        request.followRedirect();
      });
      request.on('response', response => {
        if (response.statusCode < 200 || response.statusCode >= 300) { response.resume(); finish(null); return; }
        response.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_ICON_BYTES) { request.abort(); finish(null); return; }
          chunks.push(Buffer.from(chunk));
        });
        response.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const type = detectedType(bytes, response.headers['content-type']);
          finish(type ? `data:${type};base64,${bytes.toString('base64')}` : null);
        });
      });
      request.on('error', () => finish(null));
      request.end();
    });
  })();
  assets.set(url, { task, expiresAt: Date.now() + ASSET_TTL });
  if (assets.size > 64) assets.delete(assets.keys().next().value);
  const result = await task;
  if (!result && assets.get(url)?.task === task) assets.delete(url);
  return result;
}
async function iconAsset({ url, pageUrl, dark, purpose } = {}) {
  url = dataIcon(url) || remoteIconUrl(url); if (!url) return null;
  const entry = registry()[safeIconUrl(pageUrl)] || registry()[url];
  // Bookmark metadata must never rewrite authoritative tab event candidates.
  const scheme = dark ? 'dark' : 'light';
  // Legacy records have no observation date: ignore until the next DOM scan.
  const fresh = entry?.updatedAt?.[scheme] > Date.now() - VARIANT_TTL;
  const alternatives = purpose === 'tab' || !fresh ? [] : entry?.[scheme] || [];
  // Returning candidates lets the shared decoder reject malformed images too.
  const urls = [...new Set([...alternatives, url])];
  const networkSession = getBrowserSession();
  return { candidates: await Promise.all(urls.map(async src => ({ url: src, data: await fetchAsset(src, networkSession) }))) };
}
function invalidatePageIcons(pageUrl, urls = []) {
  const entry = registry()[safeIconUrl(pageUrl)];
  const assets = sessionAssets.get(getBrowserSession());
  for (const url of [...urls, ...(Array.isArray(entry) ? entry : [...(entry?.dark || []), ...(entry?.light || [])])]) assets?.delete(url);
}
module.exports = { iconAsset, rememberVariants, invalidatePageIcons, clearAssetCache: () => { sessionAssets = new WeakMap(); } };
