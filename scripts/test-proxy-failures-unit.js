'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFailureTracker, failureDomain, ABORTED_SUMMARY } = require('../main/cobrowserProxyFailures');
const { observeBeforeRequest } = require('../main/cobrowserWebRequest');
const { createProxyRefresh } = require('../main/cobrowserProxyRefresh');
const { fixture: createPrivateFixture } = require('./private-browser-fixture.cjs');

// 1. Domain extraction (public suffix, IP, non-web schemes)
assert.equal(failureDomain('https://a.b.example.co.uk/x').pattern, '*.example.co.uk');
assert.equal(failureDomain('https://a.github.io/x').pattern, '*.a.github.io');
assert.equal(failureDomain('http://127.0.0.1/x').pattern, '127.0.0.1');
assert.equal(failureDomain('file:///private/path'), null);

// 2. Helper mock session with all 4 webRequest hooks (single-listener semantics like Electron)
function createMockSession() {
  const hooks = {};
  return {
    hooks,
    webRequest: {
      onBeforeRequest(fn) { hooks.beforeRequest = fn; },
      onResponseStarted(fn) { hooks.responseStarted = fn; },
      onCompleted(fn) { hooks.completed = fn; },
      onErrorOccurred(fn) { hooks.errorOccurred = fn; },
    },
  };
}

const ses = createMockSession();
const tracker = createFailureTracker(() => {});
const page = new EventEmitter();
page.id = 42;
page.isDestroyed = () => false;
page.session = ses;
tracker.track(page, 'A');

const otherPage = new EventEmitter();
otherPage.id = 43;
otherPage.isDestroyed = () => false;
otherPage.session = ses;
tracker.track(otherPage, 'B');

// Verify shared webRequest dispatcher preserves proxyRefresh + failureTracker on the same session
const refreshSeen = [];
const refresh = createProxyRefresh({ current: () => null, alive: () => true, eligible: () => true, reload: () => {} });
refresh.track({ view: { webContents: page }, navigation: { request: d => refreshSeen.push(d.url) } }, { url: 'https://main.test/' });
tracker.wire(ses);
let throwingCalled = false;
const unsubThrow = observeBeforeRequest(ses, () => { throwingCalled = true; throw new Error('observer boom'); });

const list = () => tracker.list('A');
let nextReqId = 1;
const startReq = (url, other = {}) => {
  const id = nextReqId++;
  let cbCount = 0;
  ses.hooks.beforeRequest({ id, webContentsId: 42, resourceType: 'xhr', method: 'GET', url, ...other }, () => { cbCount += 1; });
  assert.equal(cbCount, 1, 'onBeforeRequest callback must fire once even if an observer throws');
  return id;
};
const fail = (url, other = {}) => {
  const id = other.id ?? startReq(url, other);
  ses.hooks.errorOccurred({ id, webContentsId: 42, resourceType: 'image', url, error: 'net::ERR_CONNECTION_CLOSED', ...other });
};
const complete = (url, statusCode, other = {}) => {
  const id = other.id ?? startReq(url, other);
  ses.hooks.responseStarted({ id, webContentsId: 42, url, statusCode, ...other });
  ses.hooks.completed({ id, webContentsId: 42, resourceType: 'xhr', url, statusCode, ...other });
};

// 3. Third-party subresources & per-tab isolation & shared dispatcher verification
fail('https://img.example.com/a');
fail('https://cdn.example.com/b');
assert.equal(throwingCalled, true);
assert.equal(refreshSeen.length, 2, 'proxyRefresh observer must not be overwritten by failureTracker');
unsubThrow();

assert.equal(list()[0].count, 2);
assert.equal(list()[0].counts.network, 2);
assert.equal(list()[0].summary, '网络错误 (ERR_CONNECTION_CLOSED)');

fail('https://img.example.com/b', { webContentsId: 43 });
assert.equal(tracker.list('B')[0].count, 1);
assert.deepEqual(tracker.list(), [], 'no global failure collection');

// Unregistered webContentsId & mainFrame webRequest error are ignored (mainFrame comes from did-fail-load)
fail('https://shell.test/a', { webContentsId: 99 });
fail('https://main.test/a', { resourceType: 'mainFrame' });
assert.equal(list().length, 1);

// 4. Main document network failure vs mainFrame ERR_ABORTED (-3)
page.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://main.test/', true);
assert.equal(list().length, 2);
assert.equal(list()[0].domain, 'main.test');
assert.equal(list()[0].summary, '网络错误 (ERR_NAME_NOT_RESOLVED)');
page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://abort-main.test/', true);
assert.equal(list().length, 2, 'main-frame -3 abort is normal navigation cancel');

// 5. Unclassifiable ERR_ABORTED (e.g. XHR timeout / script abort on active document) -> retained and honestly labeled
const xhrTimeoutId = startReq('https://yaxbgo.captcha-open.aliyuncs.com/', { resourceType: 'xhr' });
ses.hooks.errorOccurred({ id: xhrTimeoutId, webContentsId: 42, resourceType: 'xhr', url: 'https://yaxbgo.captcha-open.aliyuncs.com/', error: 'net::ERR_ABORTED' });
const aliyunRow = list().find(r => r.domain === 'aliyuncs.com');
assert.ok(aliyunRow, 'unclassifiable XHR ERR_ABORTED must be retained');
assert.equal(aliyunRow.counts.aborted, 1);
assert.equal(aliyunRow.counts.network, 0);
assert.equal(aliyunRow.summary, ABORTED_SUMMARY);

// Same-document hash/pushState must NOT mask subsequent unclassifiable aborts
page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true, url: 'https://main.test/#login' });
const sameDocAbortId = startReq('https://yaxbgo.captcha-open-b.aliyuncs.com/', { resourceType: 'xhr' });
ses.hooks.errorOccurred({ id: sameDocAbortId, webContentsId: 42, resourceType: 'xhr', url: 'https://yaxbgo.captcha-open-b.aliyuncs.com/', error: 'net::ERR_ABORTED' });
assert.equal(list().find(r => r.domain === 'aliyuncs.com').count, 2);

// 6. Known normal cancellations MUST NOT be reported
// 6a. Main-frame navigation/reload supersedes prior document requests
const navCancelId = startReq('https://nav-cancel.test/api', { resourceType: 'xhr' });
page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://next-page.test/' });
ses.hooks.errorOccurred({ id: navCancelId, webContentsId: 42, resourceType: 'xhr', url: 'https://nav-cancel.test/api', error: 'net::ERR_ABORTED' });
assert.equal(list().some(r => r.domain === 'nav-cancel.test'), false, 'navigation-superseded abort must be ignored');

// 6b. Subframe navigation supersedes prior subframe requests
const subframe = { processId: 7, routingId: 99 };
const subCancelId = startReq('https://iframe-cancel.test/data', { resourceType: 'xhr', frame: subframe });
page.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false, frame: subframe, url: 'https://iframe-next.test/' });
ses.hooks.errorOccurred({ id: subCancelId, webContentsId: 42, resourceType: 'xhr', frame: subframe, url: 'https://iframe-cancel.test/data', error: 'net::ERR_ABORTED' });
assert.equal(list().some(r => r.domain === 'iframe-cancel.test'), false, 'subframe navigation abort must be ignored');

// 6c. Post-response lifecycle cancellation (media range / fetch reader.cancel / ac.abort after 2xx headers)
const streamId = startReq('https://stream-cancel.test/video.mp4', { resourceType: 'media' });
ses.hooks.responseStarted({ id: streamId, webContentsId: 42, url: 'https://stream-cancel.test/video.mp4', statusCode: 206 });
ses.hooks.errorOccurred({ id: streamId, webContentsId: 42, resourceType: 'media', url: 'https://stream-cancel.test/video.mp4', error: 'net::ERR_ABORTED' });
assert.equal(list().some(r => r.domain === 'stream-cancel.test'), false, 'post-response ERR_ABORTED lifecycle cancel must be ignored');

const fetchStreamId = startReq('https://fetch-stream-cancel.test/sse', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: fetchStreamId, webContentsId: 42, url: 'https://fetch-stream-cancel.test/sse', statusCode: 200 });
ses.hooks.errorOccurred({ id: fetchStreamId, webContentsId: 42, resourceType: 'xhr', url: 'https://fetch-stream-cancel.test/sse', error: 'net::ERR_FAILED' });
assert.equal(list().some(r => r.domain === 'fetch-stream-cancel.test'), false, 'post-response 200 ERR_FAILED fetch cancel must be ignored');

// Post-response cancel after an HTTP >=400 header still retains the HTTP error status
const errStreamId = startReq('https://err-stream.test/fail', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: errStreamId, webContentsId: 42, url: 'https://err-stream.test/fail', statusCode: 503 });
ses.hooks.errorOccurred({ id: errStreamId, webContentsId: 42, resourceType: 'xhr', url: 'https://err-stream.test/fail', error: 'net::ERR_FAILED' });
const errStreamRow = list().find(r => r.domain === 'err-stream.test');
assert.ok(errStreamRow && errStreamRow.summary === 'HTTP 503', 'post-response cancel on HTTP 503 must retain HTTP 503');

// 7. Observable HTTP error responses (4xx including favicon 404, 401/403/407, 5xx including 502/504, mainFrame & subresources)
complete('https://ok-site.test/ok', 200);
complete('https://ok-site.test/not-modified', 304);
assert.equal(list().some(r => r.domain === 'ok-site.test'), false, '2xx/3xx must not be recorded');

complete('https://favicon-site.test/favicon.ico', 404, { resourceType: 'image' });
const favRow = list().find(r => r.domain === 'favicon-site.test');
assert.ok(favRow, 'favicon HTTP 404 must not be silently dropped');
assert.equal(favRow.counts.http, 1);
assert.deepEqual(favRow.httpStatuses, [404]);
assert.equal(favRow.summary, 'HTTP 404');

complete('https://api-err.test/v1', 403, { resourceType: 'xhr' });
complete('https://api-err.test/v2', 502, { resourceType: 'mainFrame' });
const apiErrRow = list().find(r => r.domain === 'api-err.test');
assert.equal(apiErrRow.count, 2);
assert.deepEqual(apiErrRow.httpStatuses, [403, 502]);
assert.equal(apiErrRow.summary, 'HTTP 403 / 502');
assert.ok(!apiErrRow.summary.includes('网络错误') && !apiErrRow.summary.includes('代理'), 'HTTP status must not assert network or proxy error');

// Mixed domain (aborted + http + network) deduplicates cleanly with honest combined summary
complete('https://mixed.test/a', 401);
const mixedAbortId = startReq('https://mixed.test/b', { resourceType: 'xhr' });
ses.hooks.errorOccurred({ id: mixedAbortId, webContentsId: 42, resourceType: 'xhr', url: 'https://mixed.test/b', error: 'net::ERR_ABORTED' });
fail('https://mixed.test/c', { error: 'net::ERR_TIMED_OUT' });
const mixedRow = list().find(r => r.domain === 'mixed.test');
assert.equal(mixedRow.count, 3);
assert.deepEqual(mixedRow.counts, { network: 1, http: 1, aborted: 1 });
assert.equal(mixedRow.summary, `网络错误 (ERR_TIMED_OUT) · HTTP 401 · ${ABORTED_SUMMARY}`);

// 8. Acknowledgement race safety & LRU 20 & close cleanup & TTL 1h
fail('https://missing.test/a');
const snapshot = list();
fail('https://missing.test/b');
tracker.acknowledge('A', snapshot);
assert.equal(list().length, 1, 'new failures survive an in-flight acknowledgement');
assert.equal(list()[0].domain, 'missing.test');
assert.equal(tracker.list('B')[0].count, 1, 'acknowledgement leaves same domain in other tab untouched');

for (let i = 0; i < 25; i++) fail(`https://site${i}.test/a`);
assert.equal(list().length, 20);
assert.equal(list()[0].domain, 'site24.test');

page.emit('destroyed');
fail('https://ignored.test/');
assert.equal(list().length, 0);
assert.equal(tracker.list('B').length, 1, 'closing A preserves B');

const clock = Date.now;
Date.now = () => clock() + 3600001;
assert.equal(tracker.list('B').length, 0);
Date.now = clock;

tracker.dispose();
fail('https://after-dispose.test/', { webContentsId: 43 });
assert.equal(tracker.list('B').length, 0, 'dispose stops recording and clears state');

// 9. Private session isolation & disposal cleanup (using private-browser-fixture)
(async () => {
  const f = createPrivateFixture();
  // Augment fixture session mock with full webRequest hooks on creation
  const origFromPartition = f.sessions;
  await f.call('bind');
  await f.call('new');
  await f.layout(1);
  const privSession = f.sessions[0];
  const privTabId = f.state().active;
  const privWc = f.pages[0].webContents;
  // Private mainFrame did-fail-load stays inside private snapshot only (debounced 100ms publish)
  privWc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://private-only-fail.invalid/', true);
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.equal(f.state().tabs[0].failures.length, 1);
  assert.equal(f.state().tabs[0].failures[0].domain, 'private-only-fail.invalid');
  assert.equal(f.state().tabs[0].failures[0].summary, '网络错误 (ERR_NAME_NOT_RESOLVED)');
  assert.equal(tracker.list(privTabId).length, 0, 'private failures must never enter ordinary tracker');
  // Closing last private tab disposes private group & session completely
  await f.call('close');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(privSession.cleared.length, 4);
  assert.deepEqual(f.state().tabs, []);
  console.log('PASS unit: network/HTTP/aborted classification, normal-cancel filtering, shared webRequest dispatcher, dedup/LRU/TTL, acknowledgement race, private isolation');
})().catch(err => { console.error(err); process.exit(1); });
