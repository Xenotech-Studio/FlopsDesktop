'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  createFailureTracker,
  failureDomain,
  summarizeFailureCounts,
  failureEntryLabel,
} = require('../main/cobrowserProxyFailures');
const { observeBeforeRequest } = require('../main/cobrowserWebRequest');
const { createProxyRefresh } = require('../main/cobrowserProxyRefresh');
const { fixture: createPrivateFixture } = require('./private-browser-fixture.cjs');

// 1. Domain extraction (public suffix, IP, non-web schemes)
assert.equal(failureDomain('https://a.b.example.co.uk/x').pattern, '*.example.co.uk');
assert.equal(failureDomain('https://a.github.io/x').pattern, '*.a.github.io');
assert.equal(failureDomain('http://127.0.0.1/x').pattern, '127.0.0.1');
assert.equal(failureDomain('file:///private/path'), null);

// 2. Mock session with single-listener semantics matching Electron
function createMockSession() {
  const hooks = {};
  const detachCalls = [];
  return {
    hooks,
    detachCalls,
    webRequest: {
      onBeforeRequest(fn) { if (fn === null) detachCalls.push('beforeRequest'); hooks.beforeRequest = fn; },
      onResponseStarted(fn) { if (fn === null) detachCalls.push('responseStarted'); hooks.responseStarted = fn; },
      onCompleted(fn) { if (fn === null) detachCalls.push('completed'); hooks.completed = fn; },
      onErrorOccurred(fn) { if (fn === null) detachCalls.push('errorOccurred'); hooks.errorOccurred = fn; },
    },
  };
}

const ses = createMockSession();
const tracker = createFailureTracker(() => {});
const page = new EventEmitter();
page.id = 42;
page.isDestroyed = () => false;
page.isLoadingMainFrame = () => false;
page.session = ses;
tracker.track(page, 'A');

const otherPage = new EventEmitter();
otherPage.id = 43;
otherPage.isDestroyed = () => false;
otherPage.isLoadingMainFrame = () => false;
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
  return id;
};
const complete = (url, statusCode, other = {}) => {
  const id = other.id ?? startReq(url, other);
  ses.hooks.responseStarted({ id, webContentsId: 42, url, statusCode, ...other });
  ses.hooks.completed({ id, webContentsId: 42, resourceType: 'xhr', url, statusCode, ...other });
  return id;
};

// 3. Third-party subresources & per-tab isolation & shared dispatcher verification
fail('https://img.example.com/a');
fail('https://cdn.example.com/b');
assert.equal(throwingCalled, true);
assert.equal(refreshSeen.length, 2, 'proxyRefresh observer must not be overwritten by failureTracker');
unsubThrow();

assert.equal(list()[0].count, 2);
assert.equal(list()[0].counts.confirmed, 2);
assert.equal(list()[0].counts.network, 2);
assert.equal(list()[0].summary, '网络错误 (ERR_CONNECTION_CLOSED)');

fail('https://img.example.com/b', { webContentsId: 43 });
assert.equal(tracker.list('B')[0].count, 1);
assert.deepEqual(tracker.list(), [], 'no global failure collection');

// ServiceWorker / unowned requests (webContentsId == null or unknown) must never be misattributed
ses.hooks.beforeRequest({ id: nextReqId, webContentsId: null, resourceType: 'xhr', url: 'https://sw-backend.test/api' }, () => {});
ses.hooks.completed({ id: nextReqId++, webContentsId: null, resourceType: 'xhr', url: 'https://sw-backend.test/api', statusCode: 502 });
fail('https://shell.test/a', { webContentsId: 99 });
assert.equal(list().some(r => r.domain === 'sw-backend.test' || r.domain === 'shell.test'), false);

// 4. Main document failures: webRequest + did-fail-load dedup (NO double counting!)
// 4a. Pure did-fail-load fallback (no webRequest error)
page.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://main-fallback.test/', true);
assert.equal(list().find(r => r.domain === 'main-fallback.test').count, 1);
assert.equal(list().find(r => r.domain === 'main-fallback.test').summary, '网络错误 (ERR_NAME_NOT_RESOLVED)');
// Main-frame -3 abort is normal navigation cancel
page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://abort-main.test/', true);
assert.equal(list().some(r => r.domain === 'abort-main.test'), false);

// 4b. Main-frame 503 header + body truncation (webRequest.onErrorOccurred + did-fail-load -354) -> count === 1 with BOTH HTTP 503 & ERR_CONTENT_LENGTH_MISMATCH
const mainCutId = startReq('https://main-cut.test/doc', { resourceType: 'mainFrame' });
ses.hooks.responseStarted({ id: mainCutId, webContentsId: 42, url: 'https://main-cut.test/doc', statusCode: 503 });
ses.hooks.errorOccurred({ id: mainCutId, webContentsId: 42, resourceType: 'mainFrame', url: 'https://main-cut.test/doc', statusCode: 503, error: 'net::ERR_CONTENT_LENGTH_MISMATCH' });
page.emit('did-fail-load', {}, -354, '', 'https://main-cut.test/doc', true);
const mainCutRow = list().find(r => r.domain === 'main-cut.test');
assert.equal(mainCutRow.count, 1, 'mainFrame 503+truncation must not double-count with did-fail-load');
assert.deepEqual(mainCutRow.httpStatuses, [503]);
assert.equal(mainCutRow.summary, 'HTTP 503 · 网络错误 (ERR_CONTENT_LENGTH_MISMATCH)');

// 4c. Main-frame 503 download handoff (onCompleted 503 + did-fail-load ERR_INVALID_RESPONSE) -> count === 1 with BOTH
const dlId = complete('https://download.test/file', 503, { resourceType: 'mainFrame' });
page.emit('did-fail-load', {}, -320, 'ERR_INVALID_RESPONSE', 'https://download.test/file', true);
const dlRow = list().find(r => r.domain === 'download.test');
assert.equal(dlRow.count, 1, 'mainFrame 503+did-fail-load must enrich without double-counting');
assert.equal(dlRow.summary, 'HTTP 503 · 网络错误 (ERR_INVALID_RESPONSE)');

// 4d. Subresource 503 header + body truncation -> count === 1 with BOTH HTTP 503 & ERR_CONTENT_LENGTH_MISMATCH
const subCutId = startReq('https://sub-cut.test/api', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: subCutId, webContentsId: 42, url: 'https://sub-cut.test/api', statusCode: 503 });
ses.hooks.errorOccurred({ id: subCutId, webContentsId: 42, resourceType: 'xhr', url: 'https://sub-cut.test/api', statusCode: 503, error: 'net::ERR_CONTENT_LENGTH_MISMATCH' });
const subCutRow = list().find(r => r.domain === 'sub-cut.test');
assert.equal(subCutRow.count, 1);
assert.equal(subCutRow.summary, 'HTTP 503 · 网络错误 (ERR_CONTENT_LENGTH_MISMATCH)');

// 5. Unclassifiable aborts (pre-response AND post-200 XHR timeout / fetch timeout / abort) MUST be retained honestly!
const preAbortId = startReq('https://yaxbgo.captcha-open.aliyuncs.com/', { resourceType: 'xhr' });
ses.hooks.errorOccurred({ id: preAbortId, webContentsId: 42, resourceType: 'xhr', url: 'https://yaxbgo.captcha-open.aliyuncs.com/', error: 'net::ERR_ABORTED' });
const aliyunRow = list().find(r => r.domain === 'aliyuncs.com');
assert.equal(aliyunRow.count, 1);
assert.equal(aliyunRow.counts.confirmed, 0);
assert.equal(aliyunRow.counts.aborted, 1);
assert.equal(aliyunRow.summary, '已中止 (ERR_ABORTED，原因待确认)');

// Post-200 XHR body timeout (ERR_ABORTED) MUST NOT be dropped
const post200XhrId = startReq('https://timed-xhr.test/body', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: post200XhrId, webContentsId: 42, url: 'https://timed-xhr.test/body', statusCode: 200 });
ses.hooks.errorOccurred({ id: post200XhrId, webContentsId: 42, resourceType: 'xhr', url: 'https://timed-xhr.test/body', statusCode: 200, error: 'net::ERR_ABORTED' });
const timedXhrRow = list().find(r => r.domain === 'timed-xhr.test');
assert.equal(timedXhrRow.count, 1);
assert.equal(timedXhrRow.summary, '已中止 (ERR_ABORTED，原因待确认)');

// Post-200 fetch timeout / abort (ERR_FAILED) MUST NOT be dropped
const post200FetchId = startReq('https://timed-fetch.test/body', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: post200FetchId, webContentsId: 42, url: 'https://timed-fetch.test/body', statusCode: 200 });
ses.hooks.errorOccurred({ id: post200FetchId, webContentsId: 42, resourceType: 'xhr', url: 'https://timed-fetch.test/body', statusCode: 200, error: 'net::ERR_FAILED' });
const timedFetchRow = list().find(r => r.domain === 'timed-fetch.test');
assert.equal(timedFetchRow.count, 1);
assert.equal(timedFetchRow.counts.aborted, 1);
assert.equal(timedFetchRow.summary, '已中止 (ERR_FAILED，原因待确认)');

// 6. Explicit normal cancellations MUST be filtered, blocked nav MUST NOT filter!
// 6a. Blocked navigation (will-navigate prevented: no onBeforeRequest(mainFrame), no did-navigate) -> old request abort is NOT dropped
const blockedNavXhrId = startReq('https://blocked-nav.test/xhr', { resourceType: 'xhr' });
page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://blocked.test/' });
ses.hooks.errorOccurred({ id: blockedNavXhrId, webContentsId: 42, resourceType: 'xhr', url: 'https://blocked-nav.test/xhr', error: 'net::ERR_ABORTED' });
assert.ok(list().some(r => r.domain === 'blocked-nav.test'), 'blocked navigation must NOT suppress current-page aborts');

// 6b. Genuine committed main-frame navigation -> old request abort IS filtered
const navAwayId = startReq('https://nav-away.test/api', { resourceType: 'xhr' });
const mainNavId = startReq('https://next-page.test/', { resourceType: 'mainFrame' });
ses.hooks.errorOccurred({ id: navAwayId, webContentsId: 42, resourceType: 'xhr', url: 'https://nav-away.test/api', error: 'net::ERR_ABORTED' });
page.emit('did-navigate', {}, 'https://next-page.test/');
ses.hooks.completed({ id: mainNavId, webContentsId: 42, resourceType: 'mainFrame', url: 'https://next-page.test/', statusCode: 200 });
assert.equal(list().some(r => r.domain === 'nav-away.test'), false, 'committed navigation cancel must be ignored');

// 6c. Genuine committed subframe navigation -> old iframe request abort IS filtered
const subFrame = { frameTreeNodeId: 7, processId: 4, routingId: 19 };
const subAwayId = startReq('https://iframe-away.test/data', { resourceType: 'xhr', frame: subFrame });
const subNavId = startReq('https://next-page.test/frame2', { resourceType: 'subFrame', frame: subFrame });
ses.hooks.errorOccurred({ id: subAwayId, webContentsId: 42, resourceType: 'xhr', frame: subFrame, url: 'https://iframe-away.test/data', error: 'net::ERR_ABORTED' });
page.emit('did-frame-navigate', {}, 'https://next-page.test/frame2', 200, 'OK', false, 4, 25);
ses.hooks.completed({ id: subNavId, webContentsId: 42, resourceType: 'subFrame', frame: subFrame, url: 'https://next-page.test/frame2', statusCode: 200 });
assert.equal(list().some(r => r.domain === 'iframe-away.test'), false, 'committed subframe navigation cancel must be ignored');

// 6d. Explicit stop() filters pre-response / 2xx in-flight aborts, preserves already-observed HTTP >=400, and wraps/restores wc.stop()
let rawStopCalls = 0;
const origPageStop = () => { rawStopCalls += 1; };
const stopPage = new EventEmitter();
stopPage.id = 44;
stopPage.isDestroyed = () => false;
stopPage.isLoadingMainFrame = () => false;
stopPage.stop = origPageStop;
tracker.track(stopPage, 'STOP');
const preStopTimeoutId = startReq('https://pre-stop-timeout.test/a', { webContentsId: 44, resourceType: 'xhr' });
ses.hooks.responseStarted({ id: preStopTimeoutId, webContentsId: 44, url: 'https://pre-stop-timeout.test/a', statusCode: 200 });
ses.hooks.errorOccurred({ id: preStopTimeoutId, webContentsId: 44, resourceType: 'xhr', url: 'https://pre-stop-timeout.test/a', statusCode: 200, error: 'net::ERR_ABORTED' });
const stop503Id = startReq('https://stop-503.test/b', { webContentsId: 44, resourceType: 'xhr' });
ses.hooks.responseStarted({ id: stop503Id, webContentsId: 44, url: 'https://stop-503.test/b', statusCode: 503 });
const stopPendingId = startReq('https://stop-explicit.test/slow', { webContentsId: 44, resourceType: 'image' });
stopPage.stop();
assert.equal(rawStopCalls, 1);
ses.hooks.errorOccurred({ id: stop503Id, webContentsId: 44, resourceType: 'xhr', url: 'https://stop-503.test/b', statusCode: 503, error: 'net::ERR_FAILED' });
ses.hooks.errorOccurred({ id: stopPendingId, webContentsId: 44, resourceType: 'image', url: 'https://stop-explicit.test/slow', error: 'net::ERR_ABORTED' });
assert.ok(tracker.list('STOP').some(r => r.domain === 'pre-stop-timeout.test' && r.summary.includes('ERR_ABORTED')), 'pre-stop timeout preserved');
assert.ok(tracker.list('STOP').some(r => r.domain === 'stop-503.test' && r.summary === 'HTTP 503' && r.count === 1), 'already-observed 503 preserved on stop');
assert.equal(tracker.list('STOP').some(r => r.domain === 'stop-explicit.test'), false, 'explicit stop() pending cancel must be ignored');
stopPage.emit('destroyed');
assert.equal(stopPage.stop, origPageStop, 'wc.stop must be restored on destroyed');

// 6b. Post-200 streaming fetch net::ERR_FAILED cancelled by committed navigation MUST be filtered,
//     while same-document or blocked-navigation post-200 fetch ERR_FAILED MUST stay honestly reported.
const streamNavBeforeCommit = startReq('https://stream-nav-before.test/sse', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: streamNavBeforeCommit, webContentsId: 42, url: 'https://stream-nav-before.test/sse', statusCode: 200 });
const streamNavAfterCommit = startReq('https://stream-nav-after.test/sse', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: streamNavAfterCommit, webContentsId: 42, url: 'https://stream-nav-after.test/sse', statusCode: 200 });
startReq('https://next-page.test/', { resourceType: 'mainFrame' });
// Case 1: stream dies during pending mainFrame nav BEFORE did-navigate commits -> deferred then discarded on commit
ses.hooks.errorOccurred({ id: streamNavBeforeCommit, webContentsId: 42, resourceType: 'xhr', url: 'https://stream-nav-before.test/sse', statusCode: 200, error: 'net::ERR_FAILED' });
page.emit('did-navigate', {}, 'https://next-page.test/');
// Case 2: stream dies AFTER did-navigate already committed (docEpoch mismatch) -> filtered immediately
ses.hooks.errorOccurred({ id: streamNavAfterCommit, webContentsId: 42, resourceType: 'xhr', url: 'https://stream-nav-after.test/sse', statusCode: 200, error: 'net::ERR_FAILED' });
assert.equal(list().some(r => r.domain === 'stream-nav-before.test'), false, 'committed nav cancels post-200 fetch (before commit) MUST be filtered');
assert.equal(list().some(r => r.domain === 'stream-nav-after.test'), false, 'committed nav cancels post-200 fetch (after commit) MUST be filtered');
// Case 3: failed mainFrame nav MUST flush deferred post-200 fetch ERR_FAILED honestly
const streamNavFailedId = startReq('https://stream-nav-failed.test/sse', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: streamNavFailedId, webContentsId: 42, url: 'https://stream-nav-failed.test/sse', statusCode: 200 });
const badMainId = startReq('https://bad-nav-target.test/', { resourceType: 'mainFrame' });
ses.hooks.errorOccurred({ id: streamNavFailedId, webContentsId: 42, resourceType: 'xhr', url: 'https://stream-nav-failed.test/sse', statusCode: 200, error: 'net::ERR_FAILED' });
ses.hooks.errorOccurred({ id: badMainId, webContentsId: 42, resourceType: 'mainFrame', url: 'https://bad-nav-target.test/', error: 'net::ERR_CONNECTION_REFUSED' });
assert.ok(list().some(r => r.domain === 'stream-nav-failed.test' && r.summary.includes('ERR_FAILED')), 'failed mainFrame nav must flush deferred post-200 fetch abort');
// Case 4: blocked navigation (did-start-navigation without onBeforeRequest) MUST NOT suppress post-200 fetch ERR_FAILED
const streamBlockedNavId = startReq('https://stream-blocked-nav.test/sse', { resourceType: 'xhr' });
ses.hooks.responseStarted({ id: streamBlockedNavId, webContentsId: 42, url: 'https://stream-blocked-nav.test/sse', statusCode: 200 });
page.emit('did-start-navigation', {}, 'https://blocked-target.test/', false, true);
ses.hooks.errorOccurred({ id: streamBlockedNavId, webContentsId: 42, resourceType: 'xhr', url: 'https://stream-blocked-nav.test/sse', statusCode: 200, error: 'net::ERR_FAILED' });
assert.ok(list().some(r => r.domain === 'stream-blocked-nav.test' && r.summary.includes('ERR_FAILED')), 'blocked nav must NOT suppress post-200 fetch abort');

// 7. Observable HTTP errors (4xx including favicon 404, 5xx) & counts/labels wording accuracy
complete('https://ok-site.test/ok', 200);
complete('https://ok-site.test/cached', 304);
assert.equal(list().some(r => r.domain === 'ok-site.test'), false);

complete('https://favicon-site.test/favicon.ico', 404, { resourceType: 'image' });
assert.equal(list().find(r => r.domain === 'favicon-site.test').summary, 'HTTP 404');

// Verify failureEntryLabel distinguishes confirmed vs aborted accurately
assert.equal(failureEntryLabel([{ count: 2, counts: { confirmed: 2, aborted: 0 } }]), '2 个资源加载失败');
assert.equal(failureEntryLabel([{ count: 3, counts: { confirmed: 0, aborted: 3 } }]), '3 个资源已中止（待确认）');
assert.equal(failureEntryLabel([
  { count: 2, counts: { confirmed: 2, aborted: 0 } },
  { count: 1, counts: { confirmed: 0, aborted: 1 } },
]), '2 个加载失败，1 个已中止');
const totals = summarizeFailureCounts(list());
assert.equal(totals.total, totals.confirmed + totals.aborted);

// 8. Acknowledgement race safety, LRU 20, close cleanup, TTL 1h, and dispose() native detach
fail('https://missing.test/a');
const snapshot = list();
fail('https://missing.test/b');
tracker.acknowledge('A', snapshot);
assert.equal(list().length, 1);
assert.equal(list()[0].domain, 'missing.test');
assert.equal(tracker.list('B')[0].count, 1);

for (let i = 0; i < 25; i++) fail(`https://site${i}.test/a`);
assert.equal(list().length, 20);
assert.equal(list()[0].domain, 'site24.test');

page.emit('destroyed');
fail('https://ignored.test/');
assert.equal(list().length, 0);
assert.equal(tracker.list('B').length, 1);

const clock = Date.now;
Date.now = () => clock() + 3600001;
assert.equal(tracker.list('B').length, 0);
Date.now = clock;

tracker.dispose();
assert.ok(ses.detachCalls.includes('errorOccurred') && ses.detachCalls.includes('completed') && ses.detachCalls.includes('responseStarted'),
  'dispose must detach native webRequest listeners when no observers remain');

// 9. Private session isolation, ephemeral rules (no server/ordinary leak), and disposal cleanup
(async () => {
  const appliedPrivateRules = [];
  const f = createPrivateFixture({
    applyProxy: async (_ses, tempRules = []) => { appliedPrivateRules.push(JSON.parse(JSON.stringify(tempRules))); },
  });
  await f.call('bind');
  await f.call('new');
  await f.layout(1);
  const privSession = f.sessions[0];
  const privTabId = f.state().active;
  const privWc = f.pages[0].webContents;
  privWc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://private-only-fail.invalid/', true);
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.equal(f.state().tabs[0].failures.length, 1);
  assert.equal(f.state().tabs[0].failures[0].domain, 'private-only-fail.invalid');
  assert.equal(f.state().proxy.ephemeral, true);
  // Open private failures panel -> native view hides to show in-pane overlay
  await f.call('proxyFailuresPanel', { open: true });
  assert.equal(f.state().proxyFailuresOpen, true);
  assert.equal(f.pages[0].visible, false);
  // Apply ephemeral rule -> updates ONLY private session temp rules & acknowledges failure
  const applyRes = await f.call('applyProxyFailures', { id: privTabId, domains: ['private-only-fail.invalid'], target: 'direct' });
  assert.equal(applyRes.ok, true);
  assert.equal(appliedPrivateRules.at(-1).length, 1);
  assert.equal(appliedPrivateRules.at(-1)[0].pattern, '*.private-only-fail.invalid');
  assert.equal(appliedPrivateRules.at(-1)[0].target, 'direct');
  assert.equal(f.state().tabs[0].failures.length, 0);
  assert.equal(f.state().proxyFailuresOpen, false);
  assert.equal(tracker.list(privTabId).length, 0, 'private failures must never enter ordinary tracker');
  // Closing last private tab disposes group & session completely
  await f.call('close');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(privSession.cleared.length, 4);
  assert.deepEqual(f.state().tabs, []);

  // 10. cobrowserWebRequest.installRequestGate handle isolation & fail-closed behavior
  const { installRequestGate } = require('../main/cobrowserWebRequest');
  const gateSes = createMockSession();
  const samePredicate = d => /^https?:/.test(String(d?.url || ''));
  const observedUrls = [];
  const offObs = observeBeforeRequest(gateSes, d => observedUrls.push(d.url));
  const releaseGate1 = installRequestGate(gateSes, samePredicate);
  const releaseGate2 = installRequestGate(gateSes, samePredicate);
  // Releasing gate 1 MUST NOT release gate 2 even though both passed the exact same function reference
  releaseGate1();
  let decision = null;
  gateSes.hooks.beforeRequest({ url: 'https://blocked.test/a' }, res => { decision = res; });
  assert.deepEqual(decision, { cancel: true }, 'gate 2 must remain armed after gate 1 is released');
  assert.deepEqual(observedUrls, [], 'blocked requests must not pass to observers');
  // Throwing predicate must fail closed
  const releaseThrowGate = installRequestGate(gateSes, () => { throw new Error('boom'); });
  releaseGate2();
  decision = null;
  gateSes.hooks.beforeRequest({ url: 'https://throw-blocked.test/b' }, res => { decision = res; });
  assert.deepEqual(decision, { cancel: true }, 'throwing gate predicate must fail closed');
  releaseThrowGate();
  decision = null;
  gateSes.hooks.beforeRequest({ url: 'https://allowed.test/c' }, res => { decision = res; });
  assert.deepEqual(decision, {}, 'after all gates released, requests proceed normally');
  assert.deepEqual(observedUrls, ['https://allowed.test/c']);
  offObs();
  assert.ok(gateSes.detachCalls.includes('beforeRequest'), 'detaches native onBeforeRequest when both observers and gates are empty');

  console.log('PASS unit: all review fixes, post-200 timeouts, 503+truncation, mainFrame dedup, blocked-nav/stop, ServiceWorker isolation, listener detach, private ephemeral rules, request gate isolation');
})().catch(err => { console.error(err); process.exit(1); });
