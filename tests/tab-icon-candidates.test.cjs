const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeTabIconCandidates } = require('../main/tabIconCandidates');
const { canonicalDataIcon, MAX_DATA_ICON_BYTES } = require('../main/iconDataUrl');

test('current-document icon candidates preserve source priority and deduplicate', () => {
  assert.deepEqual(mergeTabIconCandidates(
    ['https://site.test/broken.ico'],
    ['https://site.test/dark.svg'],
    ['https://site.test/touch.png', 'https://site.test/broken.ico'],
  ), ['https://site.test/broken.ico', 'https://site.test/dark.svg', 'https://site.test/touch.png']);
  const saturated = mergeTabIconCandidates(
    Array.from({ length: 20 }, (_, i) => `event-${i}`),
    Array.from({ length: 20 }, (_, i) => `theme-${i}`),
    Array.from({ length: 20 }, (_, i) => `discovered-${i}`),
  );
  assert.equal(saturated.length, 16);
  assert.ok(saturated.includes('discovered-0'), 'event saturation cannot starve preload fallback candidates');
});

test('bounded textual SVG data icons canonicalize without widening data URL support', () => {
  const text = 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22 width=%2224%22 height=%2224%22%3E%3Ccircle r=%2210%22 cx=%2212%22 cy=%2212%22%2F%3E%3C%2Fsvg%3E';
  const canonical = canonicalDataIcon(text);
  assert.match(canonical, /^data:image\/svg\+xml;base64,/);
  assert.match(Buffer.from(canonical.split(',')[1], 'base64').toString(), /^<svg /);
  assert.equal(canonicalDataIcon('data:image/svg+xml,%3Cscript%3Enope%3C%2Fscript%3E'), null);
  assert.equal(canonicalDataIcon('data:text/html,%3Csvg%2F%3E'), null);
  assert.equal(canonicalDataIcon(`data:image/svg+xml,${' '.repeat(MAX_DATA_ICON_BYTES + 1)}`), null);
});
