'use strict';
const { randomUUID } = require('node:crypto');

// Per-WebContents, memory-only navigation state. No storage, logging, IPC or
// registry here: private pages use this controller without entering agent/meta.
function classify(code) {
  if (/NAME_NOT_RESOLVED|DNS_/.test(code)) return ['dns', 'dns'];
  if (/CERT_|SSL_|TLS_/.test(code)) return ['security', 'tls'];
  if (/PROXY_|TUNNEL_/.test(code)) return ['proxy', 'proxy'];
  if (/INTERNET_DISCONNECTED|NETWORK_CHANGED/.test(code)) return ['network', 'unknown'];
  if (/TIMED_OUT|TIMEOUT/.test(code)) return ['timeout', 'unknown'];
  if (/CONNECTION_/.test(code)) return ['connection', code === 'ERR_CONNECTION_REFUSED' ? 'connection' : 'unknown'];
  if (/BLOCKED_|ACCESS_DENIED/.test(code)) return ['blocked', 'unknown'];
  if (/TOO_MANY_REDIRECTS/.test(code)) return ['redirect', 'http'];
  if (/INVALID_URL|UNKNOWN_URL_SCHEME/.test(code)) return ['address', 'address'];
  if (/EMPTY_RESPONSE|INVALID_RESPONSE/.test(code)) return ['response', 'http'];
  return ['unknown', 'unknown'];
}
function navigationOverlay(state) {
  // Slow network / temporary renderer stalls are notices, not page replacement.
  // This predicate also gates native visibility, capture and remote input.
  return navigationFailure(state);
}
function navigationFailure(state) { return !!state && ['failed', 'crashed'].includes(state.status); }

function createNavigation(wc, { changed = () => {}, enabled = () => true, now = Date.now, externalProtocol = () => false,
  automaticRetryKey = null, setTimer = setTimeout, clearTimer = clearTimeout, automaticRetryDelayMs = 250, onStop = null } = {}) {
  let state = { instance: randomUUID(), revision: 0, sequence: 0, status: 'idle', requestedUrl: '', finalUrl: '', lastCommittedUrl: '',
    method: null, canRetry: false, loading: false, unresponsive: false, error: null };
  let disposed = false, expectedStart = null, committed = false;
  let automaticRetryUsed = false, automaticRetryTimer = null;
  let documentEpoch = 0, returnRoute = null, popupOwner = null, popupEligible = false, popupCommits = 0;
  const historyPoint = () => {
    try { const index = wc.navigationHistory.getActiveIndex(); const entry = wc.navigationHistory.getEntryAtIndex(index);
      return entry && /^https?:/.test(entry.url) ? { index, url: entry.url } : null; } catch { return null; }
  };
  const identity = () => ({ instance: state.instance, sequence: state.sequence, documentEpoch });
  const sameIdentity = token => token?.instance === state.instance && token.sequence === state.sequence && token.documentEpoch === documentEpoch;
  const abandonAutomaticChain = () => { returnRoute = null; popupEligible = false; };
  const listeners = [], provisional = [], methods = new Map();
  const snapshot = () => ({ ...state, error: state.error ? { ...state.error } : null });
  const emit = () => { if (!disposed) { state.revision++; changed(snapshot()); } };
  const cancelAutomaticRetry = () => {
    if (automaticRetryTimer != null) clearTimer(automaticRetryTimer);
    automaticRetryTimer = null;
  };
  function begin(url, method = null, rendererInitiated = false, preserveAutomaticRetry = false) {
    cancelAutomaticRetry();
    if (!preserveAutomaticRetry) automaticRetryUsed = false;
    if (rendererInitiated) returnRoute ||= historyPoint();
    else { returnRoute = null; if (popupCommits > 0) popupEligible = false; }
    committed = false;
    state = { ...state, sequence: state.sequence + 1, requestedUrl: String(url || ''), initialRequestedUrl: String(url || ''), finalUrl: '',
      method, canRetry: method === 'GET', status: 'loading', loading: true, externalHandoff: false,
      unresponsive: false, error: null, startedAt: now() };
    const token = state.sequence;
    // Elapsed time alone is not a problem: no timer, notice or extra broadcast.
    emit(); return token;
  }
  function matches(token, url) {
    return !disposed && token === state.sequence && (!url || url === state.requestedUrl || url === state.finalUrl);
  }
  function fail(token, code, numericCode, url) {
    if (!matches(token, url) || state.status === 'crashed' || state.status === 'loaded') return;
    // Cancellation is not a network error (stop, superseded navigation, download).
    if (numericCode === -3 || code === 'ERR_ABORTED') return;
    if (state.status === 'failed' || state.status === 'retrying') return; // provisional + final + promise rejection dedupe
    const [category, stage] = classify(code);
    const automatic = code === 'ERR_PROXY_CONNECTION_FAILED' && state.method === 'GET' && !automaticRetryUsed &&
      typeof automaticRetryKey === 'function' && state.requestedUrl;
    committed = false;
    state = { ...state, status: automatic ? 'retrying' : 'failed', loading: false, unresponsive: false,
      error: { code, numericCode: Number.isFinite(numericCode) ? numericCode : null, category, stage, at: now() } };
    emit();
    if (automatic) {
      const key = automaticRetryKey();
      const sequence = state.sequence;
      automaticRetryTimer = setTimer(() => {
        automaticRetryTimer = null;
        if (disposed || sequence !== state.sequence || state.status !== 'retrying' ||
            state.error?.code !== code || state.method !== 'GET') return;
        if (automaticRetryKey() !== key) {
          state = { ...state, status: 'failed' }; emit(); return;
        }
        automaticRetryUsed = true;
        retry(false, true);
      }, automaticRetryDelayMs);
      automaticRetryTimer?.unref?.();
    }
  }
  function rejected(token, error) {
    // Never retain Error.message: Electron includes the full URL in it.
    const code = String(error?.code || '').match(/^ERR_[A-Z0-9_]+$/)?.[0]
      || String(error?.message || '').match(/\bERR_[A-Z0-9_]+\b/)?.[0] || 'ERR_FAILED';
    if (code === 'ERR_ABORTED' && matches(token) && state.status === 'loading' && !committed) {
      state.status = 'cancelled'; state.loading = false; emit(); return;
    }
    fail(token, code, error?.errno, null);
  }
  function loaded(token) {
    if (!matches(token) || navigationFailure(state) || state.status === 'cancelled' || !committed) return;
    state = { ...state, status: 'loaded', loading: false, unresponsive: false }; emit();
  }
  function request(details) {
    if (details.resourceType !== 'mainFrame') return;
    const method = String(details.method || '').toUpperCase() || null;
    if (state.status === 'loading' && details.url === state.requestedUrl) {
      state.method = method; state.canRetry = method === 'GET'; emit();
    } else {
      methods.set(details.url, method);
      if (methods.size > 20) methods.delete(methods.keys().next().value);
    }
  }
  const on = (event, fn) => { wc.on(event, fn); listeners.push([event, fn]); };
  on('did-start-navigation', d => {
    if (!enabled() || d?.isMainFrame !== true || d.isSameDocument || externalProtocol(d.url)) return;
    if (expectedStart?.token === state.sequence && expectedStart.url === d.url) expectedStart = null;
    else { expectedStart = null; begin(d.url, methods.get(d.url) || null, !!d.initiator); }
    methods.delete(d.url); // Never reuse a previous navigation's method as evidence.
  });
  on('did-redirect-navigation', d => {
    if (!enabled() || d?.isMainFrame !== true || state.status !== 'loading' || externalProtocol(d.url)) return;
    state.requestedUrl = d.url;
    state.method = methods.get(d.url) || null; state.canRetry = state.method === 'GET'; emit();
  });
  for (const event of ['did-fail-provisional-load', 'did-fail-load']) on(event, (_e, number, description, url, main) => {
    if (!enabled() || main !== true || externalProtocol(url)) return;
    // Chromium can deliver did-fail-load after the provisional event and after
    // another navigation starts. Remember the original sequence, even same URL.
    let token = state.sequence;
    if (event === 'did-fail-provisional-load') {
      provisional.push({ url, number, token }); if (provisional.length > 32) provisional.shift();
    } else {
      const i = provisional.findIndex(p => p.url === url && p.number === number);
      if (i >= 0) token = provisional.splice(i, 1)[0].token;
    }
    const code = /^ERR_[A-Z0-9_]+$/.test(description) ? description : 'ERR_FAILED';
    fail(token, code, number, url);
  });
  on('certificate-error', (event, url, error, _certificate, callback, main) => {
    // Electron 45 still uses the request URL to emit on app after WebContents.
    // Resolving the callback during this listener can free that URL too early.
    event.preventDefault();
    setImmediate(() => callback(false));
    if (enabled() && main === true) fail(state.sequence, String(error).match(/ERR_[A-Z0-9_]+/)?.[0] || 'ERR_CERT_INVALID', null, url);
  });
  on('did-navigate', (_e, url) => {
    if (!enabled() || externalProtocol(url) || navigationFailure(state) || state.status !== 'loading' || !matches(state.sequence, url)) return;
    documentEpoch++;
    if (popupOwner && url !== 'about:blank' && ++popupCommits > 1) popupEligible = false;
    committed = true; state.finalUrl = url; state.lastCommittedUrl = url; emit();
  });
  on('did-navigate-in-page', (_e, url, main) => {
    if (!enabled() || main !== true || navigationFailure(state) || externalProtocol(url)) return;
    documentEpoch++; abandonAutomaticChain();
    state.requestedUrl = url; state.finalUrl = url; state.lastCommittedUrl = url;
    if (state.status === 'loading' && matches(state.sequence, url)) {
      committed = true; state.status = 'loaded'; state.loading = false;
    }
    emit();
  });
  on('did-finish-load', () => { if (enabled()) loaded(state.sequence); });
  on('did-stop-loading', () => {
    if (!enabled()) return;
    // This signal has no URL/sequence. An old document can stop while a new
    // top-level request is already loading; query native state before changing it.
    if (wc.isLoadingMainFrame?.()) return;
    state.loading = false;
    // No successful commit/finish: do not invent a successful navigation.
    if (state.status === 'loading' && !committed) {
      state.status = 'cancelled';
    }
    emit();
  });
  on('render-process-gone', (_e, details = {}) => {
    if (!enabled()) return;
    expectedStart = null; committed = false;
    state = { ...state, sequence: state.sequence + 1, status: 'crashed', loading: false, unresponsive: false,
      error: { code: 'RENDER_PROCESS_GONE', category: 'crash', stage: 'renderer', at: now(),
        reason: String(details.reason || 'unknown'), exitCode: details.exitCode ?? null } }; emit();
  });
  on('before-input-event', (_event, input) => { if (input.type === 'keyDown') abandonAutomaticChain(); });
  on('before-mouse-event', (_event, input) => { if (input.type === 'mouseDown') abandonAutomaticChain(); });
  on('unresponsive', () => { if (enabled() && !navigationFailure(state)) { state.unresponsive = true; emit(); } });
  on('responsive', () => { if (enabled() && state.unresponsive) { state.unresponsive = false; emit(); } });
  function stop(preserveAutomaticRetry = false) {
    cancelAutomaticRetry();
    if (!preserveAutomaticRetry) automaticRetryUsed = false;
    abandonAutomaticChain();
    expectedStart = null;
    state = { ...state, sequence: state.sequence + 1, status: 'cancelled', loading: false, unresponsive: false, error: null };
    emit();
    try { onStop?.(); } catch {}
    wc.stop();
  }
  function load(url, options, preserveAutomaticRetry = false) {
    // An explicit shell navigation takes ownership away from a popup launch.
    if (state.sequence > 0) abandonAutomaticChain();
    const token = begin(url, options?.postData ? 'POST' : 'GET', false, preserveAutomaticRetry);
    expectedStart = { token, url };
    try { void Promise.resolve(wc.loadURL(url, options)).then(() => loaded(token), error => rejected(token, error)); }
    catch (error) { rejected(token, error); }
    return token;
  }
  function retry(hard = false, automatic = false) {
    if (navigationOverlay(state) || state.status === 'retrying' || (state.status === 'loading' && !committed) || state.unresponsive || state.status === 'cancelled') {
      if (!state.canRetry || !state.requestedUrl) return { ok: false, error: 'unsafe_navigation_retry', navigation: snapshot() };
      const url = state.requestedUrl;
      // Invalidate promises/events before cancelling; no POST/body replay.
      stop(automatic); load(url, hard ? { extraHeaders: 'Cache-Control: no-cache\nPragma: no-cache\n' } : undefined, automatic);
    } else {
      // Normal reload retains Chromium's own history/form-resubmission semantics.
      if (hard) wc.reloadIgnoringCache(); else wc.reload();
    }
    return { ok: true, navigation: snapshot() };
  }
  function externalHandoff(token = identity(), popupOnly = false) {
    if (popupOnly && !popupEligible) return null;
    if (!sameIdentity(token)) return null;
    const route = returnRoute, owned = popupEligible ? popupOwner : null;
    // The protocol has been denied by Chromium's permission callback: no new
    // document committed. End only that navigation, without stop/reload/loadURL.
    const actual = wc.getURL();
    const url = actual && !externalProtocol(actual) ? actual : state.lastCommittedUrl;
    expectedStart = null;
    state = { ...state, sequence: state.sequence + 1, status: url ? 'loaded' : 'idle', loading: false,
      requestedUrl: url || '', initialRequestedUrl: url || '', finalUrl: url || '', lastCommittedUrl: url || '',
      method: null, canRetry: false, unresponsive: false, error: null, externalHandoff: true };
    committed = !!url; emit();
    const settled = identity();
    return () => {
      if (disposed || wc.isDestroyed() || !sameIdentity(settled)) return;
      if (owned && popupEligible && popupOwner === owned) { popupEligible = false; owned.close(); return; }
      // Only an automatic, page-initiated chain may return. Use real Chromium
      // history (including its BFCache/pageState), never repaint a fake old URL.
      if (route && returnRoute === route) {
        const current = historyPoint();
        const entry = wc.navigationHistory?.getEntryAtIndex(route.index);
        if (current && current.index > route.index && entry?.url === route.url) {
          returnRoute = null; wc.navigationHistory.goToIndex(route.index);
        }
      }
    };
  }
  function ownPopup(owner) { popupOwner = owner; popupEligible = true; popupCommits = 0; }
  function dispose() {
    if (disposed) return; disposed = true; cancelAutomaticRetry();
    for (const [event, fn] of listeners) { try { wc.removeListener?.(event, fn); } catch {} }
    listeners.length = 0; methods.clear(); provisional.length = 0;
  }
  on('destroyed', dispose);
  return { identity, sameIdentity, externalHandoff, ownPopup, snapshot, request, load, retry, stop, dispose, begin,
    historyAllowed: () => !navigationFailure(state) && committed,
    outcome: (waited, complete) => ({ navigation: snapshot(), outcome: navigationFailure(state) ? 'failed'
      : waited && !complete ? 'timeout' : state.status === 'loaded' ? 'loaded' : 'accepted' }) };
}
module.exports = { createNavigation, navigationOverlay, navigationFailure, classify };
