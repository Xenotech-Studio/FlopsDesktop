'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSiteIconCache,
  accountScopeId,
  pageIdentity,
  variantKeyHash,
  isSafeSvgText,
  detectMagicImageType,
} = require('../main/siteIconCache');
const { createDataManager } = require('../main/cobrowserData');

const svgData = (fill) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${fill}"/></svg>`).toString('base64')}`;

const validPngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const validPngData = `data:image/png;base64,${validPngBytes.toString('base64')}`;
const truncatedPngBytes = validPngBytes.subarray(0, 20);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-icon-cache-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function collectMetadataText(root) {
  const parts = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      parts.push(entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) parts.push(fs.readFileSync(full, 'utf8'));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return parts.join('\n');
}

test('account scoping, zero-plaintext metadata, and eager migration of legacy global/v1/v2 files', () => withTempDir((dir) => {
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
  assert.equal(accountScopeId({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: '' }), 'signed-out');
  assert.equal(accountScopeId({ serverBaseUrl: '', userId: '', accessToken: '', authenticated: false }), 'signed-out');

  // Seed legacy global site-icon-variants.json with plaintext URL/query/fragment.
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
    themeUrls: ['https://cdn-icon-host.test/assets/dark.svg?key=VARIANT_SECRET#frag2'],
    scheme: 'dark',
  }), true);

  // Live in-memory variant lookup returns the variant URL (without fragment), while
  // ZERO JSON files anywhere on disk may contain plaintext hosts, paths, queries, or fragments!
  const liveVar = cache.lookupVariants({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' });
  assert.deepEqual(liveVar.urls, ['https://cdn-icon-host.test/assets/dark.svg?key=VARIANT_SECRET']);
  const allJsonText = collectMetadataText(dir);
  for (const forbidden of [
    'private-host.test',
    'cdn-icon-host.test',
    '/secret/path',
    '/assets/icon.svg',
    '/assets/dark.svg',
    'SUPER_SECRET',
    'TOP_SECRET',
    'VARIANT_SECRET',
    'LEGACY_SECRET',
    '#frag',
  ]) {
    assert.equal(allJsonText.includes(forbidden), false, `persisted JSON must not leak "${forbidden}"`);
  }

  // Test eager migration of legacy v1 index.json (with plaintext iconLabel) AND v2 variants.json (with plaintext URL arrays)
  // on a READ-ONLY path (no write calls after loading!).
  const scopeId = accountScopeId({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'tok1' });
  const scopeDir = path.join(dir, 'site-icon-cache', scopeId);
  const id = pageIdentity('https://private-host.test/secret/path');
  const existingIndex = JSON.parse(fs.readFileSync(path.join(scopeDir, 'index.json'), 'utf8'));
  const blobHash = existingIndex.pages[id.pageHash].byScheme.dark.blobHash;
  const legacyV1Index = {
    version: 1,
    blobs: existingIndex.blobs,
    pages: {
      [id.pageHash]: {
        originHash: id.originHash,
        themeScoped: true,
        byScheme: { dark: { blobHash, iconLabel: 'https://leaked-v1.test/secret-icon.svg', updatedAt: Date.now() } },
        lastUsedAt: Date.now(),
      },
    },
    origins: {
      [id.originHash]: {
        sourcePageHash: id.pageHash,
        themeScoped: true,
        byScheme: { dark: { blobHash, iconLabel: 'https://leaked-v1.test/secret-icon.svg', updatedAt: Date.now() } },
        lastUsedAt: Date.now(),
      },
    },
  };
  fs.writeFileSync(path.join(scopeDir, 'index.json'), JSON.stringify(legacyV1Index), { mode: 0o600 });
  const vKey = variantKeyHash('https://private-host.test/secret/path');
  const legacyV2Variants = {
    version: 2,
    records: {
      [vKey]: {
        originHash: id.originHash,
        dark: ['https://leaked-v2.test/secret-dark.svg?token=LEAK2'],
        updatedAt: { dark: Date.now() },
        lastUsedAt: Date.now(),
      },
    },
  };
  fs.writeFileSync(path.join(scopeDir, 'variants.json'), JSON.stringify(legacyV2Variants), { mode: 0o600 });

  const restarted = createSiteIconCache({ getRootDir: () => dir });
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: 'refreshed-tok' });
  // Trigger READ-ONLY lookups only:
  const hit = restarted.lookupTabIcon({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' });
  assert.ok(hit);
  assert.match(hit.url, /^cached:[a-f0-9]{32}$/);
  const varAfterRestart = restarted.lookupVariants({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' });
  assert.equal(varAfterRestart.hasDiskVariantForScheme, true);
  // Verify legacy plaintext fields were scrubbed on disk IMMEDIATELY on read AND do not survive subsequent writes!
  const migratedIndexText = fs.readFileSync(path.join(scopeDir, 'index.json'), 'utf8');
  const migratedVariantsText = fs.readFileSync(path.join(scopeDir, 'variants.json'), 'utf8');
  assert.equal(JSON.parse(migratedIndexText).version, 2);
  assert.equal(migratedIndexText.includes('iconLabel'), false, 'v1 iconLabel must be stripped on read');
  assert.equal(migratedIndexText.includes('leaked-v1.test'), false);
  assert.equal(JSON.parse(migratedVariantsText).version, 3);
  assert.equal(migratedVariantsText.includes('leaked-v2.test'), false, 'v2 plaintext variant URLs must be stripped on read');
  assert.equal(migratedVariantsText.includes('LEAK2'), false);

  // Subsequent write for another page must not reintroduce any legacy fields.
  assert.equal(restarted.recordTabIcon({
    pageUrl: 'https://other-site.test/p',
    iconUrl: 'https://other-site.test/i.svg',
    dataUrl: svgData('#00ff00'),
    scheme: 'dark',
  }), true);
  assert.equal(fs.readFileSync(path.join(scopeDir, 'index.json'), 'utf8').includes('iconLabel'), false);

  // Different account & logout cannot read u1's cache.
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u2', accessToken: 'tok2' });
  assert.equal(restarted.lookupTabIcon({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' }), null);
  restarted.setAccountScope({ serverBaseUrl: 'https://api.example', userId: 'u1', accessToken: '' });
  assert.equal(restarted.lookupTabIcon({ pageUrl: 'https://private-host.test/secret/path', scheme: 'dark' }), null);
}));

test('0644 existing blobs tighten to 0600 on read, corrupted same-length blobs rewrite, and symlinked scope/root throws in strict cleanup', () => withTempDir((dir) => {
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
    assert.equal(isSafeSvgText(unsafeSvg), false);
    assert.equal(detectMagicImageType(Buffer.from(unsafeSvg)), '');
  }

  const cache = createSiteIconCache({ getRootDir: () => dir, maxIconBytes: 256 });
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/ok',
    iconUrl: 'https://safe.test/ok.png',
    dataUrl: validPngData,
    scheme: 'dark',
  }), true);

  const blobsDir = path.join(dir, 'site-icon-cache', 'local', 'blobs');
  const blobFile = path.join(blobsDir, fs.readdirSync(blobsDir)[0]);
  // Loosen existing valid blob to 0644 -> read path MUST tighten it back to 0600!
  fs.chmodSync(blobFile, 0o644);
  assert.equal(fs.lstatSync(blobFile).mode & 0o777, 0o644);
  assert.ok(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }));
  assert.equal(fs.lstatSync(blobFile).mode & 0o777, 0o600, 'readValidatedBlob must tighten 0644 blob to 0600');

  // Corrupt existing blob with same byte length -> rejected on read and overwritten on write.
  fs.writeFileSync(blobFile, Buffer.alloc(validPngBytes.length, 0x41), { mode: 0o644 });
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://safe.test/ok', scheme: 'dark' }), null);
  assert.equal(cache.recordTabIcon({
    pageUrl: 'https://safe.test/ok',
    iconUrl: 'https://safe.test/ok.png',
    dataUrl: validPngData,
    scheme: 'dark',
  }), true);
  assert.deepEqual(fs.readFileSync(blobFile), validPngBytes);
  assert.equal(fs.lstatSync(blobFile).mode & 0o777, 0o600);

  // Symlinked <scopeId> dir: invalidateOrigin(..., { strict: true }) MUST THROW (not return false)!
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-outside-scope-'));
  try {
    const scopeDir = path.join(dir, 'site-icon-cache', 'local');
    fs.rmSync(scopeDir, { recursive: true, force: true });
    fs.symlinkSync(outside, scopeDir);
    cache.resetMemory();
    assert.throws(
      () => cache.invalidateOrigin('https://safe.test', { scopeId: 'local', strict: true }),
      /symlink safety check/,
      'invalidateOrigin must throw on symlinked scope directory even when memory cache is empty',
    );
    assert.throws(
      () => cache.clearScope('local', { strict: true }),
      /symlink safety check/,
    );
    assert.throws(
      () => cache.clearAllScopes({ strict: true }),
      /unsafe entry/,
    );
    assert.equal(fs.existsSync(outside), true, 'symlink target must never be deleted');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));

test('global clearAllScopes clears all account scopes and legacy global file; origin clear isolates accounts', () => withTempDir((dir) => {
  const cache = createSiteIconCache({ getRootDir: () => dir });
  assert.equal(cache.recordTabIcon({ pageUrl: 'https://a.test/1', iconUrl: 'https://a.test/i.svg', dataUrl: svgData('#112233'), scheme: 'dark', scopeId: 'scope_a' }), true);
  assert.equal(cache.recordTabIcon({ pageUrl: 'https://b.test/1', iconUrl: 'https://b.test/i.svg', dataUrl: svgData('#445566'), scheme: 'dark', scopeId: 'scope_b' }), true);
  assert.equal(cache.recordTabIcon({ pageUrl: 'https://c.test/1', iconUrl: 'https://c.test/i.svg', dataUrl: svgData('#778899'), scheme: 'dark', scopeId: 'local' }), true);

  // Per-origin clear on scope_a leaves scope_b and local intact.
  cache.setAccountScope('scope_b');
  cache.invalidateOrigin('https://a.test', { scopeId: 'scope_a', strict: true });
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://a.test/1', scheme: 'dark', scopeId: 'scope_a' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://b.test/1', scheme: 'dark', scopeId: 'scope_b' })?.data, svgData('#445566'));
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://c.test/1', scheme: 'dark', scopeId: 'local' })?.data, svgData('#778899'));

  // Global clearAllScopes clears ALL scopes (even when active scope is signed-out!) and any legacy file.
  const legacyFile = path.join(dir, 'site-icon-variants.json');
  fs.writeFileSync(legacyFile, '{}');
  cache.setAccountScope('signed-out');
  cache.clearAllScopes({ strict: true });
  assert.equal(fs.existsSync(legacyFile), false);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://b.test/1', scheme: 'dark', scopeId: 'scope_b' }), null);
  assert.equal(cache.lookupTabIcon({ pageUrl: 'https://c.test/1', scheme: 'dark', scopeId: 'local' }), null);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'site-icon-cache')), []);
}));

test('upgrade migration scrubs unvisited historical account directories safely without touching symlinks or corrupting valid data', () => withTempDir((dir) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-unvisited-outside-'));
  try {
    const cacheRoot = path.join(dir, 'site-icon-cache');
    const oldDir = path.join(cacheRoot, 'unvisited_acct_a');
    const oldBlobs = path.join(oldDir, 'blobs');
    fs.mkdirSync(oldBlobs, { recursive: true, mode: 0o700 });

    // Write a valid blob + legacy v1 index.json (with plaintext iconLabel) + legacy v2 variants.json (with URLs)
    // inside an account directory that will NEVER be signed into during this process.
    const crypto = require('node:crypto');
    const blobHash = crypto.createHash('sha256').update(validPngBytes).digest('hex').slice(0, 32);
    fs.writeFileSync(path.join(oldBlobs, `${blobHash}.bin`), validPngBytes, { mode: 0o600 });
    const id = pageIdentity('https://old-unvisited.test/secret');
    const vKey = variantKeyHash('https://old-unvisited.test/secret');
    fs.writeFileSync(path.join(oldDir, 'index.json'), JSON.stringify({
      version: 1,
      blobs: { [blobHash]: { mime: 'image/png', size: validPngBytes.length, createdAt: Date.now(), lastUsedAt: Date.now() } },
      pages: {
        [id.pageHash]: {
          originHash: id.originHash,
          themeScoped: false,
          byScheme: { dark: { blobHash, iconLabel: 'https://old-unvisited.test/leaked.png', updatedAt: Date.now() } },
          lastUsedAt: Date.now(),
        },
      },
      origins: {
        [id.originHash]: {
          sourcePageHash: id.pageHash,
          themeScoped: false,
          byScheme: { dark: { blobHash, iconLabel: 'https://old-unvisited.test/leaked.png', updatedAt: Date.now() } },
          lastUsedAt: Date.now(),
        },
      },
    }), { mode: 0o644 });
    fs.writeFileSync(path.join(oldDir, 'variants.json'), JSON.stringify({
      version: 2,
      records: {
        [vKey]: {
          originHash: id.originHash,
          dark: ['https://old-unvisited.test/dark.svg?token=OLD_SECRET'],
          updatedAt: { dark: Date.now() },
          lastUsedAt: Date.now(),
        },
      },
    }), { mode: 0o644 });
    // Also place a symlinked scope dir next to it — migration must ignore it without touching outside target.
    fs.symlinkSync(outside, path.join(cacheRoot, 'symlink_other'));
    fs.writeFileSync(path.join(outside, 'index.json'), JSON.stringify({ untouched: true }));

    // Open cache ONLY under a completely different account ('active_acct_b').
    const cache = createSiteIconCache({ getRootDir: () => dir });
    cache.setAccountScope('active_acct_b');

    // Unvisited account's plaintext fields must ALREADY be scrubbed, mode tightened to 0600, and valid record preserved!
    const scrubbedIdx = fs.readFileSync(path.join(oldDir, 'index.json'), 'utf8');
    const scrubbedVar = fs.readFileSync(path.join(oldDir, 'variants.json'), 'utf8');
    assert.equal(JSON.parse(scrubbedIdx).version, 2);
    assert.equal(scrubbedIdx.includes('iconLabel'), false);
    assert.equal(scrubbedIdx.includes('old-unvisited.test'), false);
    assert.equal(JSON.parse(scrubbedVar).version, 3);
    assert.equal(scrubbedVar.includes('OLD_SECRET'), false);
    assert.equal(scrubbedVar.includes('old-unvisited.test'), false);
    assert.equal(fs.lstatSync(path.join(oldDir, 'index.json')).mode & 0o777, 0o600);
    assert.equal(fs.lstatSync(path.join(oldDir, 'variants.json')).mode & 0o777, 0o600);
    // Symlink target must be completely untouched.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outside, 'index.json'), 'utf8')), { untouched: true });
    // Unvisited account's valid cached icon is still intact when that user later signs in.
    assert.equal(cache.lookupTabIcon({ pageUrl: 'https://old-unvisited.test/secret', scheme: 'dark', scopeId: 'unvisited_acct_a' })?.data, validPngData);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));

test('strict clearScope and clearAllScopes refuse and throw when a symlink is nested inside blobs/ (never silently unlinking)', () => withTempDir((dir) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-nested-symlink-'));
  try {
    const secretFile = path.join(outside, 'keep-me.txt');
    fs.writeFileSync(secretFile, 'do not delete');

    const cache = createSiteIconCache({ getRootDir: () => dir });
    assert.equal(cache.recordTabIcon({ pageUrl: 'https://nested.test/a', iconUrl: 'https://nested.test/a.png', dataUrl: validPngData, scheme: 'dark', scopeId: 'scope_a' }), true);
    const nestedLink = path.join(dir, 'site-icon-cache', 'scope_a', 'blobs', 'evil.bin');
    fs.symlinkSync(secretFile, nestedLink);

    assert.throws(() => cache.clearScope('scope_a', { strict: true }), /containing symlink/);
    assert.throws(() => cache.clearAllScopes({ strict: true }), /containing symlink/);
    assert.equal(fs.existsSync(nestedLink), true, 'strict clear must fail instead of silently unlinking nested symlink');
    assert.equal(fs.readFileSync(secretFile, 'utf8'), 'do not delete');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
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

  const plan1 = manager.prepare({ action: 'cache', origin: 'https://example.org' });
  activeScope = 'scope_b';
  await assert.rejects(() => manager.commit(plan1.token), /账号已切换/);
  assert.equal(events.length, 0);

  activeScope = 'scope_a';
  switchDuringClear = true;
  const plan2 = manager.prepare({ action: 'cache', origin: 'https://example.org' });
  await manager.commit(plan2.token);
  assert.equal(activeScope, 'scope_b');
  assert.deepEqual(events, [
    { kind: 'begin', action: 'cache', origin: 'https://example.org', scopeId: 'scope_a' },
    { kind: 'clear', action: 'cache', origin: 'https://example.org', scopeId: 'scope_a' },
  ]);

  switchDuringClear = false;
  failClear = true;
  const plan3 = manager.prepare({ action: 'httpCache' });
  await assert.rejects(() => manager.commit(plan3.token), /disk clear failed/);
  failClear = false;
  const plan4 = manager.prepare({ action: 'httpCache' });
  await manager.commit(plan4.token);
});
