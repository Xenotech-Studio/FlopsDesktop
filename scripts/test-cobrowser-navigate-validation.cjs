'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateNavigateArgs } = require('../main/cobrowserNavigateValidation');

test('validateNavigateArgs accepts valid url-only and action-only payloads', () => {
  assert.deepEqual(
    validateNavigateArgs({ url: 'https://flops.xenotech.studio/docs/build/cobrowser-web-api' }),
    {
      ok: true,
      url: 'https://flops.xenotech.studio/docs/build/cobrowser-web-api',
      action: '',
      newTab: false,
      windowId: '',
    },
  );
  assert.deepEqual(
    validateNavigateArgs({ url: 'https://example.invalid', new_tab: true }),
    { ok: true, url: 'https://example.invalid', action: '', newTab: true, windowId: '' },
  );
  for (const action of ['back', 'forward', 'reload', 'stop']) {
    assert.deepEqual(
      validateNavigateArgs({ action, window_id: 'dev-a:win-1' }),
      { ok: true, url: '', action, newTab: false, windowId: 'dev-a:win-1' },
    );
  }
});

test('validateNavigateArgs rejects contradictory and empty combinations without side effects', () => {
  for (const [label, payload] of [
    ['url + action=reload', { url: 'https://example.invalid', action: 'reload' }],
    ['url + action=stop', { url: 'https://example.invalid', action: 'stop' }],
    ['url + action=back + new_tab', { url: 'https://example.invalid', action: 'back', new_tab: true }],
    ['action=back + new_tab', { action: 'back', new_tab: true }],
    ['action=reload + new_tab', { action: 'reload', new_tab: true }],
    ['new_tab + window_id', { url: 'https://example.invalid', new_tab: true, window_id: 'win-1' }],
    ['empty payload', {}],
    ['whitespace url only', { url: '   ' }],
    ['unknown action', { action: 'open' }],
  ]) {
    const res = validateNavigateArgs(payload);
    assert.equal(res.ok, false, `expected rejection for ${label}`);
    assert.equal(typeof res.error, 'string');
    assert(res.error.length > 0);
  }
});

test('browserView.js and runtime_service.py enforce navigate validation and immediate v2 canonical publish', () => {
  const browserViewSrc = fs.readFileSync(path.join(__dirname, '../main/browserView.js'), 'utf8');
  const navStart = browserViewSrc.indexOf('case "navigate": {');
  const readStart = browserViewSrc.indexOf('case "read": {', navStart);
  assert(navStart > 0 && readStart > navStart);
  const navBody = browserViewSrc.slice(navStart, readStart);

  assert(navBody.includes('validateNavigateArgs(a)'));
  assert(navBody.includes('createIfMissing: false'));
  assert(navBody.includes('publishSharedCanonicalFromGesture(win, targetDest)'));
  assert(navBody.includes('publicPageUrl(result.navigation.requestedUrl || wc.getURL())'));

  const runtimeSrc = fs.readFileSync(
    path.join(__dirname, '../python_core/shared/service/runtime_service.py'),
    'utf8',
  );
  const pyStart = runtimeSrc.indexOf('if tool_name == "local_browser_navigate":');
  const pyEnd = runtimeSrc.indexOf('if tool_name == "local_browser_read":', pyStart);
  assert(pyStart > 0 && pyEnd > pyStart);
  const pyBody = runtimeSrc.slice(pyStart, pyEnd);
  assert(pyBody.includes('url 与 action 互斥'));
  assert(pyBody.includes('new_tab 与 action 互斥'));
  assert(pyBody.includes('new_tab 与 window_id 互斥'));
});
