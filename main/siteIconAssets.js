// Anonymous, bounded image transport for trusted UI only. Never persist image bytes.
const { app } = require('electron');
const { getBrowserSession } = require('./cobrowserSession');
const fs = require('node:fs');
const path = require('node:path');
const { safeIconUrl } = require('./cobrowserBookmarks');
let sessionAssets = new WeakMap();
const ASSET_TTL = 5 * 60 * 1000;
const VARIANT_TTL = 24 * 60 * 60 * 1000;
let variants;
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      let target = url, response;
      for (let i = 0; i < 4; i++) {
        // net.fetch uses defaultSession, which does NOT have cobrowser's PAC/proxy.
        response = await networkSession.fetch(target, { signal: controller.signal, redirect: 'manual', credentials: 'omit', cache: 'no-cache' });
        if (response.status >= 300 && response.status < 400) {
          const next = safeIconUrl(new URL(response.headers.get('location'), target).href);
          await response.body?.cancel();
          if (!next) return null;
          target = next; continue;
        }
        break;
      }
      if (!response?.ok) { await response?.body?.cancel(); return null; }
      const type = response.headers.get('content-type')?.split(';')[0].trim();
      if (!/^image\/(png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd.microsoft.icon)$/.test(type || '')) { await response.body?.cancel(); return null; }
      const reader = response.body.getReader(), chunks = []; let size = 0;
      while (true) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.length;
        if (size > 1024 * 1024) { await reader.cancel(); return null; }
        chunks.push(Buffer.from(part.value));
      }
      return `data:${type};base64,${Buffer.concat(chunks).toString('base64')}`;
    } catch { return null; } finally { clearTimeout(timer); }
  })();
  assets.set(url, { task, expiresAt: Date.now() + ASSET_TTL });
  if (assets.size > 64) assets.delete(assets.keys().next().value);
  const result = await task;
  if (!result && assets.get(url)?.task === task) assets.delete(url);
  return result;
}
async function iconAsset({ url, pageUrl, dark, purpose } = {}) {
  url = safeIconUrl(url); if (!url) return null;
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
