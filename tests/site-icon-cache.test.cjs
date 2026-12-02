'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSiteIconCache,
  accountScopeId,
  variantKeyHash,
  isSafeSvgText,
  detectMagicImageType,
  parseDataUrlBytes,
} = require('../main/siteIconCache');
const { createDataManager } = require('../main/cobrowserData');

const svgData = (fill) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${fill}"/></svg>`).toString('base64')}`;

// Valid 1x1 red PNG (complete IHDR + IDAT + IEND chunks).
const validPngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const validPngData = `data:image/png;base64,${validPngBytes.toString('base64')}`;
// Truncated PNG (valid signature + partial header, missing IEND).
const truncatedPngBytes = validPngBytes.subarray(0, 20);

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
      else if (entry.isFile()) parts.push(fs.readFileSync(full, 'utf8'));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return parts.join('\n');
}

test('account scoping isolates users, blocks empty-token logout even with stale userId, and cleans legacy global variants', () => withTempDir((dir) => {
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
  // Empty accessToken MUST always be signed-out even if stale userId or baseUrl remains.
  assert.equal(accountScopeId({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: '' }), 'signed-out');
  assert.equal(accountScopeId({ serverBaseUrl: '', userId: 'u1', accessToken: '' }), 'signed-out');
  assert.equal(accountScopeId({ serverBaseUrl: '', userId: '', accessToken: '', authenticated: false }), 'signed-out');

  // Seed legacy global site-icon-variants.json with sensitive plaintext URL/query/fragment.
  const legacyFile = path.join(dir, 'site-icon-variants.json');
  fs.writeFileSync(legacyFile, JSON.stringify({
    'https://legacy.test/private?token=LEGACY_SECRET#frag': { dark: ['https://legacy.test/dark.svg'] },
  }));

  const cache = createSiteIconCache({ getRootDir: () => dir });
  cache.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'tok1' });
  assert.equal(fs.existsSync(legacyFile), false, 'legacy global site-icon-variants.json must be removed on scope init');

  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://private-host.test/secret/path?token=SUPER_SECRET#frag',
    iconUrl: 'https://cdn-icon-host.test/assets/icon.svg?sig=TOP_SECRET#v1',
    dataUrl: svgData('#ff2442'),
    scheme: 'dark',
  }), true);
  assert.equal(cache.recordVariants({
    pageUrl: 'https://private-host.test/secret/path?token=SUPER_SECRET#frag',
    urls: ['https://cdn-icon-host.test/assets/icon.svg?sig=TOP_SECRET#v1'],
    themeUrls: ['https://cdn-icon-host.test/assets/dark.svg#frag2'],
    scheme: 'dark',
  }), true);

  // index.json must NOT contain any plaintext origin, path, icon URL, query, or fragment.
  const scopeId = accountScopeId({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'tok1' });
  const indexText = fs.readFileSync(path.join(dir, 'site-icon-cache', scopeId, 'index.json'), 'utf8');
  for (const forbidden of ['private-host.test', 'cdn-icon-host.test', '/secret/path', 'SUPER_SECRET', 'TOP_SECRET', '#frag']) {
    assert.equal(indexText.includes(forbidden), false, `index.json must not store plaintext "${forbidden}"`);
  }
  // variants.json must be account-scoped, hash-keyed (no plaintext page URL/query), and fragment-stripped.
  const variantsText = fs.readFileSync(path.join(dir, 'site-icon-cache', scopeId, 'variants.json'), 'utf8');
  assert.equal(variantsText.includes('private-host.test'), false);
  assert.equal(variantsText.includes('SUPER_SECRET'), false);
  assert.equal(variantsText.includes('#frag2'), false);
  assert.ok(JSON.parse(variantsText).records[variantKeyHash('https://private-host.test/secret/path')]);

  // Simulate process restart with a fresh cache instance under the same account.
  const restarted = createSiteIconCache({ getRootDir: () => dir });
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'refreshed-tok' });
  const hit = restarted.lookupTabIcon({ pageUrl: 'https://private-host.test/secret/path?other=1', scheme: 'dark' });
  assert.ok(hit);
  assert.match(hit.url, /^cached:[a-f0-9]{32}$/);
  assert.equal(hit.data, svgData('#ff2442'));

  // Different account cannot read u1's cached icon or variants.
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u2', accessToken: 'tok2' });
  assert.equal(restarted.lookupTabIcon({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' }), null);
  assert.deepEqual(restarted.lookupVariants({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' }).urls, []);

  // Logout (empty accessToken, even if userId is still passed) cannot read or write.
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: '' });
  assert.equal(restarted.lookupTabIcon({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' }), null);
  assert.equal(restarted.recordTabIcon({
    pageUrl: 'https://private-host.test/secret/path',
    iconUrl: 'https://cdn-icon-host.test/assets/icon.svg',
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

  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://apps.test/docs', scheme: 'light' })?.data, svgData('#2563eb'));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://apps.test/sheets', scheme: 'light' })?.data, svgData('#16a34a'));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://apps.test/new-page', scheme: 'light' })?.data, svgData('#16a34a'));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://sub.apps.test/docs', scheme: 'light' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'http://apps.test/docs', scheme: 'light' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://user:pass@apps.test/docs', scheme: 'light' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'file:///etc/passwd', scheme: 'light' }), null);
}));

test('safe content validation rejects active/external SVGs, truncated PNGs, bad rasters, ancestor symlinks, and corrupted existing blobs', () => withTempDir((dir) => {
  assert.equal(detectMagicImageType(Buffer.from('not an image')), '');
  assert.equal(detectMagicImageType(truncatedPngBytes), '');
  assert.equal(detectMagicImageType(validPngBytes), 'image/png');
  assert.equal(detectMagicImageType(validPngBytes, { validateRaster: () => false }), '');

  for (const unsafeSvg of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body/></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/track.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.test/x.css");</style></svg>',
    '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"/>',
  ]) {
    assert.equal(isSafeSvgText(unsafeSvg), false, `must reject unsafe SVG: ${unsafeSvg}`);
    assert.equal(detectMagicImageType(Buffer.from(unsafeSvg)), '');
  }
  assert.equal(
    isSafeSvgText('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><style>rect{fill:#000}@media(prefers-color-scheme:dark){rect{fill:#fff}}</style><rect width="32" height="32"/></svg>'),
    true,
  );

  const cache = createSiteIconCache({ getRootDir: () => dir, maxIconBytes: 256 });
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/ok',
    iconUrl: 'https://safe.test/ok.png',
    dataUrl: validPngData,
    scheme: 'dark',
  }), true);

  // Corrupted existing blob of SAME length and loose permissions must NOT be blindly reused on write.
  const blobsDir = path.join(dir, 'site-icon-cache', 'local', 'blobs');
  const blobFile = path.join(blobsDir, fs.readdirSync(blobsDir)[0]);
  fs.writeFileSync(blobFile, Buffer.alloc(validPngBytes.length, 0x41), { mode: 0o644 });
  fs.chmodSync(blobFile, 0o644);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }), null, 'tampered blob rejected on read');
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/ok',
    iconUrl: 'https://safe.test/ok.png',
    dataUrl: validPngData,
    scheme: 'dark',
  }), true);
  assert.deepEqual(fs.readFileSync(blobFile), validPngBytes, 'corrupted same-length blob must be overwritten');
  assert.equal(fs.lstatSync(blobFile).mode & 0o777, 0o600, 'repaired blob must have 0600 permissions');
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }));

  // Parent directory symlink check: replace site-icon-cache with a symlink -> read, write, and strict clear MUST fail/refuse.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-outside-target-'));
  try {
    const cacheRoot = path.join(dir, 'site-icon-cache');
    fs.rmSync(cacheRoot, { recursive: true, force: true });
    fs.symlinkSync(outside, cacheRoot);
    cache.resetMemory();
    assert.equal(cache.recordTabIcon({
      pageUrl: 'https://symlink.test/',
      iconUrl: 'https://symlink.test/ok.png',
      dataUrl: validPngData,
      scheme: 'dark',
    }), false, 'must refuse write through symlinked cache root');
    assert.equal(cache.lookupTabIcon({ pageUrl: 'https://symlink.test/', scheme: 'dark' }), null);
    assert.throws(() => cache.clearScope('local', { strict: true }), /safety checks/);
    assert.equal(fs.existsSync(outside), true, 'symlink target directory must remain untouched');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));

test('TTL expiration, LRU capacity eviction, theme scoping, and explicit-scope invalidation behave strictly', () => withTempDir((dir) => {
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

  cache.recordTabIcon({ pageUrl: 'https://static.test/', iconUrl: 'https://static.test/a.svg', dataUrl: svgData('#ff2442'), scheme: 'light', themeScoped: false });
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://static.test/', scheme: 'dark' }));

  cache.recordTabIcon({ pageUrl: 'https://themed.test/', iconUrl: 'https://themed.test/light.svg', dataUrl: svgData('#000000'), scheme: 'light', themeScoped: true });
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://themed.test/', scheme: 'light' }));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://themed.test/', scheme: 'dark' }), null);

  clock += 1000;
  cache.recordTabIcon({ pageUrl: 'https://third.test/', iconUrl: 'https://third.test/c.svg', dataUrl: svgData('#00ff00'), scheme: 'light' });
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://static.test/', scheme: 'light' }), null);
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://third.test/', scheme: 'light' }));
  const blobsDir = path.join(dir, 'site-icon-cache', 'local', 'blobs');
  assert.ok(fs.readdirSync(blobsDir).length <= 2);

  clock += 10_001;
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://third.test/', scheme: 'light' }), null);

  // Explicit scopeId allows clearing Account A even after active scope switched to Account B.
  cache.recordTabIcon({ pageUrl: 'https://acct.test/p', iconUrl: 'https://acct.test/i.svg', dataUrl: svgData('#112233'), scheme: 'dark', scopeId: 'scope_a' });
  cache.recordTabIcon({ pageUrl: 'https://acct.test/p', iconUrl: 'https://acct.test/i.svg', dataUrl: svgData('#445566'), scheme: 'dark', scopeId: 'scope_b' });
  cache.setAccountScope('scope_b');
  cache.clearScope('scope_a', { strict: true });
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://acct.test/p', scheme: 'dark', scopeId: 'scope_a' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://acct.test/p', scheme: 'dark', scopeId: 'scope_b' })?.data, svgData('#445566'));
}));

test('cobrowserData captures scope at prepare, rejects cross-account commit, isolates async account switches, and propagates cleanup errors', async () => {
  let activeScope = 'scope_a';
  const events = [];
  let switchDuringClear = false;
  let failClear = false;
  const ses = {
    getStoragePath: () => null,
    cookies: { get: async () => [] },
    clearData: async () => { if (switchDuringClear) activeScope = 'scope_b'; },
    clearStorageData: async () => {},
    clearCache: async () => { if (switchDuringClear) activeScope = 'scope_b'; },
    getCacheSize: async () => 0,
  };
  const manager = createDataManager({
    session: () => ses,
    userData: '/fixture-only',
    tabs: () => [],
    measure: async () => ({ usage: 0, breakdown: [] }),
    clearSessionStorage: async () => {},
    captureIconScope: () => activeScope,
    beginIconClear: (ev) => events.push({ kind: 'begin', ...ev }),
    clearIconCache: (ev) => {
      events.push({ kind: 'clear', ...ev });
      if (failClear) throw new Error('disk clear failed');
    },
  });

  // 1. Account switch between prepare and commit is rejected cleanly.
  const plan1 = manager.prepare({ action: 'cache', origin: 'https://example.org' });
  activeScope = 'scope_b';
  await assert.rejects(() => manager.commit(plan1.token), /账号已切换/);
  assert.equal(events.length, 0);

  // 2. Account switch DURING async Chromium clear still targets the captured scope (scope_a), not scope_b.
  activeScope = 'scope_a';
  switchDuringClear = true;
  const plan2 = manager.prepare({ action: 'cache', origin: 'https://example.org' });
  await manager.commit(plan2.token);
  assert.equal(activeScope, 'scope_b');
  assert.deepEqual(events, [
    { kind: 'begin', action: 'cache', origin: 'https://example.org', scopeId: 'scope_a' },
    { kind: 'clear', action: 'cache', origin: 'https://example.org', scopeId: 'scope_a' },
  ]);

  // 3. Cleanup error is never swallowed and still releases lock for subsequent prepare.
  switchDuringClear = false;
  failClear = true;
  const plan3 = manager.prepare({ action: 'httpCache' });
  await assert.rejects(() => manager.commit(plan3.token), /disk clear failed/);
  failClear = false;
  const plan4 = manager.prepare({ action: 'httpCache' });
  await manager.commit(plan4.token);
});
