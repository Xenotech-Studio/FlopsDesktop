'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSiteIconCache,
  accountScopeId,
  detectMagicImageType,
  parseDataUrlBytes,
} = require('../main/siteIconCache');
const { createDataManager } = require('../main/cobrowserData');

const svgData = (fill) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${fill}"/></svg>`).toString('base64')}`;

const pngBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const pngData = `data:image/png;base64,${pngBytes.toString('base64')}`;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-icon-cache-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function collectDiskText(root) {
  const parts = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      parts.push(entry.name);
      if (entry.isDirectory()) walk(full);
      else parts.push(fs.readFileSync(full, 'utf8'));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return parts.join('\n');
}

test('account scoping isolates users, preserves JWT sub across refreshes, and blocks signed-out state', () => withTempDir((dir) => {
  const jwt = (sub, jti) => {
    const h = Buffer.from('{"alg":"HS256"}').toString('base64url');
    const p = Buffer.from(JSON.stringify({ sub, jti })).toString('base64url');
    return `${h}.${p}.sig`;
  };
  assert.equal(
    accountScopeId({ serverBaseUrl: 'https://api.example/', accessToken: jwt('u1', 't1') }),
    accountScopeId({ serverBaseUrl: 'https://api.example', accessToken: jwt('u1', 't2') }),
  );
  assert.notEqual(
    accountScopeId({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'tok1' }),
    accountScopeId({ serverBaseUrl: 'https://api.example', userId: 'u2', accessToken: 'tok2' }),
  );
  assert.equal(accountScopeId({ serverBaseUrl: 'https://api.example', userId: '', accessToken: '' }), 'signed-out');

  const cache = createSiteIconCache({ getRootDir: () => dir });
  cache.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'tok1' });
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://site.test/doc?token=SUPER_SECRET#frag',
    iconUrl: 'https://cdn.site.test/icon.svg?sig=TOP_SECRET',
    dataUrl: svgData('#ff2442'),
    scheme: 'dark',
  }), true);

  // Verify no query strings or secrets were written to disk anywhere.
  const diskText = collectDiskText(dir);
  assert.equal(diskText.includes('SUPER_SECRET'), false);
  assert.equal(diskText.includes('TOP_SECRET'), false);
  assert.equal(diskText.includes('#frag'), false);

  // Simulate process restart with a fresh cache instance under the same account.
  const restarted = createSiteIconCache({ getRootDir: () => dir });
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'refreshed-tok' });
  const hit = restarted.lookupTabIcon({ pageUrl: 'https://site.test/doc?other=1', scheme: 'dark' });
  assert.ok(hit);
  assert.equal(hit.url, 'https://cdn.site.test/icon.svg');
  assert.equal(hit.data, svgData('#ff2442'));

  // Different account cannot read u1's cached icon.
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u2', accessToken: 'tok2' });
  assert.equal(restarted.lookupTabIcon({ pageUrl: 'https://site.test/doc', scheme: 'dark' }), null);

  // Signed-out state cannot read or write.
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: '', accessToken: '' });
  assert.equal(restarted.lookupTabIcon({ pageUrl: 'https://site.test/doc', scheme: 'dark' }), null);
  assert.equal(restarted.recordTabIcon({
    pageUrl: 'https://site.test/doc',
    iconUrl: 'https://site.test/icon.svg',
    dataUrl: svgData('#00ff00'),
    scheme: 'dark',
  }), false);
}));

test('site identity enforces exact page precedence and strict origin boundaries', () => withTempDir((dir) => {
  const cache = createSiteIconCache({ getRootDir: () => dir });
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://apps.test/docs',
    iconUrl: 'https://apps.test/docs.svg',
    dataUrl: svgData('#2563eb'),
    scheme: 'light',
  }), true);
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://apps.test/sheets',
    iconUrl: 'https://apps.test/sheets.svg',
    dataUrl: svgData('#16a34a'),
    scheme: 'light',
  }), true);

  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://apps.test/docs', scheme: 'light' })?.url, 'https://apps.test/docs.svg');
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://apps.test/sheets', scheme: 'light' })?.url, 'https://apps.test/sheets.svg');
  // Same-origin fallback works for a sibling page on the same origin.
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://apps.test/new-page', scheme: 'light' })?.url, 'https://apps.test/sheets.svg');
  // Subdomain, different scheme, credentials, and non-HTTP URLs never match.
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://sub.apps.test/docs', scheme: 'light' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'http://apps.test/docs', scheme: 'light' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://user:pass@apps.test/docs', scheme: 'light' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'file:///etc/passwd', scheme: 'light' }), null);
}));

test('safe decoding rejects forged payloads, script SVGs, oversize blobs, tampered files, and symlinks', () => withTempDir((dir) => {
  assert.equal(detectMagicImageType(Buffer.from('not an image')), '');
  assert.equal(detectMagicImageType(Buffer.from('<svg><script>alert(1)</script></svg>')), '');
  assert.equal(detectMagicImageType(pngBytes), 'image/png');
  assert.equal(parseDataUrlBytes(`data:image/png;base64,${Buffer.from('not an image').toString('base64')}`), null);

  const cache = createSiteIconCache({ getRootDir: () => dir, maxIconBytes: 128 });
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/',
    iconUrl: 'https://safe.test/bad.png',
    dataUrl: `data:image/png;base64,${Buffer.from('not an image').toString('base64')}`,
    scheme: 'dark',
  }), false);
  const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(200)}</svg>`;
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/',
    iconUrl: 'https://safe.test/big.svg',
    dataUrl: `data:image/svg+xml;base64,${Buffer.from(bigSvg).toString('base64')}`,
    scheme: 'dark',
  }), false);

  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/ok',
    iconUrl: 'https://safe.test/ok.png',
    dataUrl: pngData,
    scheme: 'dark',
  }), true);
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }));

  // Tamper with the blob bytes on disk: hash/integrity check rejects it safely.
  const blobsDir = path.join(dir, 'site-icon-cache', 'local', 'blobs');
  const blobFile = path.join(blobsDir, fs.readdirSync(blobsDir)[0]);
  fs.writeFileSync(blobFile, Buffer.from('corrupted'));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }), null);

  // Replace with symlink: refused safely.
  const decoy = path.join(dir, 'decoy.bin');
  fs.writeFileSync(decoy, pngBytes);
  fs.unlinkSync(blobFile);
  fs.symlinkSync(decoy, blobFile);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }), null);
}));

test('TTL expiration, LRU capacity eviction, theme scoping, and invalidation behave strictly', () => withTempDir((dir) => {
  let clock = 1_700_000_000_000;
  const cache = createSiteIconCache({
    getRootDir: () => dir,
    ttlMs: 10_000,
    maxPages: 2,
    maxOrigins: 2,
    maxBlobs: 2,
    maxTotalBytes: 2048,
    now: () => clock,
  });

  // Static icon works across light/dark; theme-scoped icon does NOT leak across themes.
  cache.recordTabIcon({ pageUrl: 'https://static.test/', iconUrl: 'https://static.test/a.svg', dataUrl: svgData('#ff2442'), scheme: 'light', themeScoped: false });
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://static.test/', scheme: 'dark' }));

  cache.recordTabIcon({ pageUrl: 'https://themed.test/', iconUrl: 'https://themed.test/light.svg', dataUrl: svgData('#000000'), scheme: 'light', themeScoped: true });
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://themed.test/', scheme: 'light' }));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://themed.test/', scheme: 'dark' }), null);

  // Capacity eviction: recording a 3rd site evicts the oldest-used entry and its orphan blob.
  clock += 1000;
  cache.recordTabIcon({ pageUrl: 'https://third.test/', iconUrl: 'https://third.test/c.svg', dataUrl: svgData('#00ff00'), scheme: 'light' });
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://static.test/', scheme: 'light' }), null);
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://third.test/', scheme: 'light' }));
  const blobsDir = path.join(dir, 'site-icon-cache', 'local', 'blobs');
  assert.ok(fs.readdirSync(blobsDir).length <= 2);

  // TTL expiration.
  clock += 10_001;
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://third.test/', scheme: 'light' }), null);

  // Origin & page invalidation.
  cache.recordTabIcon({ pageUrl: 'https://clear-a.test/p1', iconUrl: 'https://clear-a.test/i.svg', dataUrl: svgData('#112233'), scheme: 'dark' });
  cache.recordTabIcon({ pageUrl: 'https://clear-b.test/p1', iconUrl: 'https://clear-b.test/i.svg', dataUrl: svgData('#445566'), scheme: 'dark' });
  cache.invalidateOrigin('https://clear-a.test');
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://clear-a.test/p1', scheme: 'dark' }), null);
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://clear-b.test/p1', scheme: 'dark' }));
  cache.clearCurrentScope();
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://clear-b.test/p1', scheme: 'dark' }), null);
}));

test('cobrowserData cleanup clears icon cache on cache/data/httpCache actions only', async () => {
  const iconClears = [];
  const ses = {
    getStoragePath: () => null,
    cookies: { get: async () => [] },
    clearData: async () => {},
    clearStorageData: async () => {},
    clearCache: async () => {},
    getCacheSize: async () => 0,
  };
  const manager = createDataManager({
    session: () => ses,
    userData: '/fixture-only',
    tabs: () => [],
    measure: async () => ({ usage: 0, breakdown: [] }),
    clearSessionStorage: async () => {},
    clearIconCache: (event) => iconClears.push(event),
  });
  await manager.commit(manager.prepare({ action: 'cookies', origin: 'https://example.org' }).token);
  await manager.commit(manager.prepare({ action: 'cache', origin: 'https://example.org' }).token);
  await manager.commit(manager.prepare({ action: 'data', origin: 'https://example.org' }).token);
  await manager.commit(manager.prepare({ action: 'httpCache' }).token);
  assert.deepEqual(iconClears, [
    { action: 'cache', origin: 'https://example.org' },
    { action: 'data', origin: 'https://example.org' },
    { action: 'httpCache' },
  ]);
});
