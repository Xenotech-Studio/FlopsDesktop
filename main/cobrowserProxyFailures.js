'use strict';

const psl = require('psl');
const { isIP } = require('node:net');
const {
  observeBeforeRequest,
  observeResponseStarted,
  observeCompleted,
  observeErrorOccurred,
} = require('./cobrowserWebRequest');

const ENTRY_TTL_MS = 3600000;
const MAX_DOMAINS_PER_TAB = 20;
const INFLIGHT_STALE_MS = 600000;
const INFLIGHT_SOFT_LIMIT = 1000;
const INFLIGHT_HARD_LIMIT = 2000;
const MAX_FRAMES_PER_PAGE = 256;
const ABORTED_SUMMARY = '已中止／原因待确认';

function failureDomain(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return null;
    const host = url.hostname.replace(/\.$/, '').toLowerCase();
    if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.')) return { domain: host, pattern: host };
    const parsed = psl.parse(host);
    if (parsed.error) return null;
    const domain = parsed.domain || host;
    return { domain, pattern: parsed.domain ? `*.${domain}` : host };
  } catch { return null; }
}

function isAbortError(error) {
  return error === -3 || String(error ?? '').includes('ERR_ABORTED');
}

function isErrFailed(error) {
  return error === -2 || /(?:^|::)ERR_FAILED$/i.test(String(error ?? '').trim());
}

function normalizeNetworkError(raw) {
  if (raw == null || raw === '') return '';
  const text = String(raw).trim().replace(/^net::/i, '');
  if (!text) return '';
  return text.slice(0, 64);
}

function frameKeyOf(details) {
  const frame = details && typeof details === 'object' ? details.frame : null;
  if (!frame || typeof frame !== 'object') return null;
  if (frame.frameTreeNodeId != null) return `ftn:${frame.frameTreeNodeId}`;
  if (frame.processId != null && frame.routingId != null) return `pr:${frame.processId}:${frame.routingId}`;
  return null;
}

function formatFailureSummary(row) {
  const parts = [];
  const counts = row?.counts || {};
  const statuses = Array.isArray(row?.httpStatuses) ? row.httpStatuses.filter(n => Number.isInteger(n)) : [];
  if ((counts.http || 0) > 0 || statuses.length > 0) {
    if (statuses.length > 0) parts.push(`HTTP ${statuses.slice(0, 3).join(' / ')}${statuses.length > 3 ? ' 等' : ''}`);
    else parts.push('HTTP 错误');
  }
  const errs = Array.isArray(row?.networkErrors) ? row.networkErrors.filter(Boolean) : [];
  if ((counts.network || 0) > 0 || errs.length > 0) {
    if (errs.length === 1) parts.push(`网络错误 (${errs[0]})`);
    else if (errs.length > 1) parts.push(`网络错误 (${errs.slice(0, 2).join(', ')}${errs.length > 2 ? ' 等' : ''})`);
    else parts.push('网络错误');
  }
  if ((counts.aborted || 0) > 0) {
    const abortErrs = Array.isArray(row?.abortedErrors) ? row.abortedErrors.filter(Boolean) : [];
    if (abortErrs.length > 0) {
      parts.push(`已中止 (${abortErrs.slice(0, 2).join(', ')}${abortErrs.length > 2 ? ' 等' : ''}，原因待确认)`);
    } else {
      parts.push(ABORTED_SUMMARY);
    }
  }
  return parts.join(' · ');
}

function cloneRow(row) {
  return {
    domain: row.domain,
    pattern: row.pattern,
    count: row.count,
    lastSeen: row.lastSeen,
    counts: { ...row.counts },
    httpStatuses: [...row.httpStatuses],
    networkErrors: [...row.networkErrors],
    abortedErrors: [...row.abortedErrors],
    lastKind: row.lastKind,
    summary: row.summary,
  };
}

function summarizeFailureCounts(rows) {
  let confirmed = 0;
  let aborted = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const total = Math.max(0, Number(row?.count) || 0);
    if (row?.counts && (row.counts.confirmed != null || row.counts.aborted != null)) {
      const rowConfirmed = Math.max(0, Number(row.counts.confirmed) || 0);
      const rowAborted = Math.max(0, Number(row.counts.aborted) || 0);
      if (rowConfirmed + rowAborted > 0) {
        confirmed += rowConfirmed;
        aborted += rowAborted;
        continue;
      }
    }
    confirmed += total;
  }
  return { confirmed, aborted, total: confirmed + aborted };
}

function failureEntryLabel(rows) {
  const { confirmed, aborted } = summarizeFailureCounts(rows);
  if (confirmed > 0 && aborted > 0) return `${confirmed} 个加载失败，${aborted} 个已中止`;
  if (confirmed === 0 && aborted > 0) return `${aborted} 个资源已中止（待确认）`;
  return `${confirmed} 个资源加载失败`;
}

function createFailureTracker(onChange) {
  const tabs = new Map();
  const pages = new Map();
  const inflight = new Map();
  const wired = new WeakSet();
  const sessionCleanups = [];
  let timer = null;
  let disposed = false;

  const changed = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!disposed) onChange();
    }, 100);
    timer.unref?.();
  };

  const pruneInflight = (now) => {
    if (inflight.size <= INFLIGHT_SOFT_LIMIT) return;
    for (const [reqId, req] of inflight) {
      if (now - req.startedAt > INFLIGHT_STALE_MS) inflight.delete(reqId);
    }
    while (inflight.size > INFLIGHT_HARD_LIMIT) {
      inflight.delete(inflight.keys().next().value);
    }
  };

  const purgeInflightForWc = (wcId) => {
    for (const [reqId, req] of inflight) {
      if (req.wcId === wcId) inflight.delete(reqId);
    }
  };

  const list = (tabId) => {
    if (disposed || tabId == null) return [];
    const entries = tabs.get(tabId);
    if (!entries) return [];
    const now = Date.now();
    for (const [key, row] of entries) {
      if (now - row.lastSeen > ENTRY_TTL_MS) entries.delete(key);
    }
    return [...entries.values()].reverse().map(cloneRow);
  };

  const pushUnique = (arr, val, limit, sortNum = false) => {
    if (val == null || val === '' || arr.includes(val)) return;
    if (sortNum) {
      arr.push(val);
      arr.sort((a, b) => a - b);
      if (arr.length > limit) arr.length = limit;
    } else if (arr.length < limit) {
      arr.push(val);
    }
  };

  // Records a single request event (increments row.count by exactly 1).
  // A single request can carry both HTTP >=400 status and a transport/abort code.
  const record = (tabId, url, detail) => {
    if (disposed || tabId == null) return null;
    const item = failureDomain(url);
    if (!item) return null;
    const kind = detail?.kind || 'network';
    const statusCode = Number(detail?.statusCode);
    const hasHttp = Number.isInteger(statusCode) && statusCode >= 400;
    const hasNetwork = kind === 'network' || kind === 'http_network';
    const hasAborted = kind === 'aborted' || kind === 'http_aborted';
    const isConfirmed = hasHttp || hasNetwork;

    list(tabId);
    if (!tabs.has(tabId)) tabs.set(tabId, new Map());
    const entries = tabs.get(tabId);
    const old = entries.get(item.domain);
    entries.delete(item.domain);

    const counts = old
      ? {
          confirmed: old.counts.confirmed,
          network: old.counts.network,
          http: old.counts.http,
          aborted: old.counts.aborted,
        }
      : { confirmed: 0, network: 0, http: 0, aborted: 0 };
    const httpStatuses = old ? [...old.httpStatuses] : [];
    const networkErrors = old ? [...old.networkErrors] : [];
    const abortedErrors = old ? [...old.abortedErrors] : [];

    if (isConfirmed) counts.confirmed += 1;
    else if (hasAborted) counts.aborted += 1;

    if (hasHttp) {
      counts.http += 1;
      pushUnique(httpStatuses, statusCode, 5, true);
    }
    if (hasNetwork) {
      counts.network += 1;
      pushUnique(networkErrors, normalizeNetworkError(detail?.code), 3);
    }
    if (hasAborted) {
      if (isConfirmed) {
        // HTTP >=400 followed by body abort: record abort error code without double-counting request
        pushUnique(abortedErrors, normalizeNetworkError(detail?.code) || 'ERR_ABORTED', 3);
      } else {
        pushUnique(abortedErrors, normalizeNetworkError(detail?.code) || 'ERR_ABORTED', 3);
      }
    }

    const row = {
      ...item,
      count: (old?.count || 0) + 1,
      lastSeen: Date.now(),
      counts,
      httpStatuses,
      networkErrors,
      abortedErrors,
      lastKind: kind,
      summary: '',
    };
    row.summary = formatFailureSummary(row);
    entries.set(item.domain, row);
    while (entries.size > MAX_DOMAINS_PER_TAB) entries.delete(entries.keys().next().value);
    changed();
    return row;
  };

  // Enrich an already-recorded mainFrame HTTP entry when did-fail-load also fires
  // for the same single request (e.g., HTTP 503 Content-Disposition download failure),
  // preserving count === 1 while retaining both HTTP status and transport error.
  const enrichMainNetworkError = (tabId, domain, code) => {
    if (disposed || tabId == null || !domain) return false;
    const entries = tabs.get(tabId);
    const row = entries?.get(domain);
    if (!row) return false;
    const errCode = normalizeNetworkError(code);
    if (row.counts.network === 0) row.counts.network += 1;
    pushUnique(row.networkErrors, errCode, 3);
    row.lastKind = 'http_network';
    row.lastSeen = Date.now();
    row.summary = formatFailureSummary(row);
    changed();
    return true;
  };

  const flushDeferred = (tabId, items) => {
    if (!Array.isArray(items) || !items.length) return;
    const copy = items.splice(0, items.length);
    for (const item of copy) {
      record(tabId, item.url, item.detail);
    }
  };

  const markStop = (wcOrId) => {
    if (disposed || wcOrId == null) return;
    const wcId = typeof wcOrId === 'object' ? wcOrId.id : wcOrId;
    const page = pages.get(wcId);
    if (!page || page.closing) return;
    page.loadingMainDeferred.length = 0;
    for (const req of inflight.values()) {
      if (req.wcId === wcId) req.explicitStop = true;
    }
  };

  return {
    list,
    markStop,
    acknowledge(tabId, rows) {
      if (disposed) return;
      const entries = tabs.get(tabId);
      if (!entries) return;
      for (const row of rows) {
        const now = entries.get(row.domain);
        if (now?.count === row.count && now.lastSeen === row.lastSeen) entries.delete(row.domain);
      }
      changed();
    },
    track(wc, tabId) {
      if (disposed) return;
      if (tabId == null) throw new Error('failure tracking requires a tab id');
      if (pages.has(wc.id)) return;
      // Avoid spurious MaxListenersExceededWarning when multiple browser modules observe wc lifecycle.
      if (typeof wc.getMaxListeners === 'function' && typeof wc.setMaxListeners === 'function') {
        const cur = wc.getMaxListeners();
        if (cur > 0 && cur < 20) wc.setMaxListeners(20);
      }
      const page = {
        tabId,
        wc,
        docEpoch: 0,
        frameEpochs: new Map(),
        pendingMainNav: null,
        pendingFrameNavs: new Map(),
        activeMainReqId: null,
        loadingMainDeferred: [],
        recentMainRecorded: null,
        closing: false,
        detach: null,
      };
      pages.set(wc.id, page);

      // Main-frame navigation ONLY advances docEpoch when actually committed (did-navigate),
      // never on will-navigate-blocked did-start-navigation.
      const onDidNavigate = () => {
        if (disposed || page.closing) return;
        page.docEpoch += 1;
        page.frameEpochs.clear();
        page.pendingMainNav = null;
        page.pendingFrameNavs.clear();
      };

      // Subframe commit: match by frame process/routing key or pending target URL.
      const onDidFrameNavigate = (_event, url, _httpCode, _httpText, isMainFrame, pid, rid) => {
        if (disposed || page.closing || isMainFrame !== false) return;
        const prKey = pid != null && rid != null ? `pr:${pid}:${rid}` : null;
        let matchedKey = null;
        if (prKey && page.pendingFrameNavs.has(prKey)) {
          matchedKey = prKey;
        } else {
          for (const [fkey, pending] of page.pendingFrameNavs) {
            if (pending.targetUrl === url) {
              matchedKey = fkey;
              break;
            }
          }
        }
        const keyToBump = matchedKey || prKey;
        if (keyToBump) {
          const next = (page.frameEpochs.get(keyToBump) || 0) + 1;
          page.frameEpochs.set(keyToBump, next);
          if (page.frameEpochs.size > MAX_FRAMES_PER_PAGE) {
            page.frameEpochs.delete(page.frameEpochs.keys().next().value);
          }
        }
        if (matchedKey) page.pendingFrameNavs.delete(matchedKey);
      };

      // Legacy fallback for unit mocks that emit did-start-navigation without webRequest/did-navigate.
      const onDidFinishLoad = () => {
        if (disposed || page.closing) return;
        page.activeMainReqId = null;
        flushDeferred(tabId, page.loadingMainDeferred);
      };

      const onDidStopLoading = () => {
        if (disposed || page.closing) return;
        if (wc.isLoadingMainFrame?.()) return;
        page.activeMainReqId = null;
        flushDeferred(tabId, page.loadingMainDeferred);
        if (page.pendingMainNav) {
          flushDeferred(tabId, page.pendingMainNav.deferred);
          page.pendingMainNav = null;
        }
      };

      // Main-frame network fallback when webRequest did not already record the request.
      const onFailLoad = (_event, code, description, url, mainFrame) => {
        if (disposed || page.closing || !mainFrame || !pages.has(wc.id)) return;
        page.activeMainReqId = null;
        if (isAbortError(code)) {
          // Confirmed stop / navigation abort on mainFrame: discard stop-triggered subresource aborts.
          page.loadingMainDeferred.length = 0;
          page.pendingMainNav = null;
          return;
        }
        if (page.pendingMainNav) {
          flushDeferred(tabId, page.pendingMainNav.deferred);
          page.pendingMainNav = null;
        }
        flushDeferred(tabId, page.loadingMainDeferred);

        const recent = page.recentMainRecorded;
        if (recent && recent.url === url) {
          page.recentMainRecorded = null;
          if (recent.kind === 'http') {
            enrichMainNetworkError(tabId, recent.domain, normalizeNetworkError(description) || normalizeNetworkError(code));
          }
          // Already recorded via webRequest.onErrorOccurred -> do not double-count.
          return;
        }
        record(tabId, url, { kind: 'network', code: normalizeNetworkError(description) || normalizeNetworkError(code) });
      };

      const onDestroyed = () => {
        page.closing = true;
        page.loadingMainDeferred.length = 0;
        page.pendingMainNav = null;
        page.pendingFrameNavs.clear();
        pages.delete(wc.id);
        tabs.delete(tabId);
        purgeInflightForWc(wc.id);
        page.detach?.();
        changed();
      };

      page.detach = () => {
        wc.removeListener?.('did-navigate', onDidNavigate);
        wc.removeListener?.('did-frame-navigate', onDidFrameNavigate);
        wc.removeListener?.('did-finish-load', onDidFinishLoad);
        wc.removeListener?.('did-stop-loading', onDidStopLoading);
        wc.removeListener?.('did-fail-load', onFailLoad);
        wc.removeListener?.('destroyed', onDestroyed);
      };

      wc.on?.('did-navigate', onDidNavigate);
      wc.on?.('did-frame-navigate', onDidFrameNavigate);
      wc.on?.('did-finish-load', onDidFinishLoad);
      wc.on?.('did-stop-loading', onDidStopLoading);
      wc.on('did-fail-load', onFailLoad);
      wc.once('destroyed', onDestroyed);
    },
    wire(ses) {
      if (disposed || !ses || wired.has(ses)) return;
      wired.add(ses);

      const unsubs = [
        observeBeforeRequest(ses, details => {
          if (disposed || !details) return;
          // Requests without a trusted webContentsId (e.g. ServiceWorker) are never attributed to a user tab.
          const page = pages.get(details.webContentsId);
          if (!page || page.closing) return;
          const fkey = frameKeyOf(details);
          if (details.resourceType === 'mainFrame') {
            if (!page.pendingMainNav) {
              page.pendingMainNav = { fromEpoch: page.docEpoch, reqId: details.id, deferred: [] };
            } else {
              page.pendingMainNav.reqId = details.id;
            }
            page.activeMainReqId = details.id ?? null;
            page.recentMainRecorded = null;
          } else if (details.resourceType === 'subFrame' && fkey) {
            const existing = page.pendingFrameNavs.get(fkey);
            if (!existing) {
              page.pendingFrameNavs.set(fkey, {
                fromEpoch: page.frameEpochs.get(fkey) || 0,
                reqId: details.id,
                targetUrl: details.url,
                deferred: [],
              });
            } else {
              existing.reqId = details.id;
              existing.targetUrl = details.url;
            }
          }
          if (details.id == null) return;
          const now = Date.now();
          inflight.set(details.id, {
            wcId: details.webContentsId,
            tabId: page.tabId,
            docEpoch: page.docEpoch,
            frameKey: fkey,
            frameEpoch: fkey ? (page.frameEpochs.get(fkey) || 0) : 0,
            resourceType: details.resourceType,
            responseStarted: false,
            statusCode: 0,
            explicitStop: false,
            startedAt: now,
          });
          pruneInflight(now);
        }),
        observeResponseStarted(ses, details => {
          if (disposed || !details || details.id == null) return;
          const req = inflight.get(details.id);
          if (req) {
            req.responseStarted = true;
            const status = Number(details.statusCode);
            if (Number.isInteger(status) && status > 0) req.statusCode = status;
          }
        }),
        observeCompleted(ses, details => {
          if (disposed || !details) return;
          const req = details.id != null ? inflight.get(details.id) : null;
          if (details.id != null) inflight.delete(details.id);
          const wcId = details.webContentsId ?? req?.wcId;
          const page = pages.get(wcId);
          if (!page || page.closing) return;
          if (details.id != null && details.id === page.activeMainReqId) {
            page.activeMainReqId = null;
            flushDeferred(page.tabId, page.loadingMainDeferred);
          }
          const statusCode = Number(details.statusCode);
          if (Number.isInteger(statusCode) && statusCode >= 400) {
            const row = record(page.tabId, details.url, { kind: 'http', statusCode });
            if (details.resourceType === 'mainFrame' && row) {
              page.recentMainRecorded = { url: details.url, domain: row.domain, kind: 'http', statusCode, reqId: details.id };
            }
          }
        }),
        observeErrorOccurred(ses, details => {
          if (disposed || !details) return;
          const req = details.id != null ? inflight.get(details.id) : null;
          if (details.id != null) inflight.delete(details.id);
          // Recover wcId ONLY from an already-validated in-flight request (e.g., Chromium clears
          // webContentsId on mainFrame ERR_ABORTED during wc.stop()). Unowned requests (e.g. ServiceWorker)
          // have neither details.webContentsId nor req, so they are never misattributed.
          const wcId = details.webContentsId ?? req?.wcId;
          const page = pages.get(wcId);
          if (!page || page.closing || page.wc?.isDestroyed?.()) return;

          const statusCode = (Number.isInteger(Number(details.statusCode)) && Number(details.statusCode) > 0)
            ? Number(details.statusCode)
            : (req?.statusCode || 0);
          const hasHttpError = statusCode >= 400;

          // Main-frame errors: handle here so we preserve exact error names + HTTP status (e.g. 503 + ERR_CONTENT_LENGTH_MISMATCH)
          // and prevent double counting when did-fail-load also fires.
          if (details.resourceType === 'mainFrame') {
            if (details.id != null && details.id === page.activeMainReqId) page.activeMainReqId = null;
            if (isAbortError(details.error)) {
              page.loadingMainDeferred.length = 0;
              if (page.pendingMainNav && (details.id == null || page.pendingMainNav.reqId === details.id)) {
                page.pendingMainNav = null;
              }
              return;
            }
            if (page.pendingMainNav && (details.id == null || page.pendingMainNav.reqId === details.id)) {
              flushDeferred(page.tabId, page.pendingMainNav.deferred);
              page.pendingMainNav = null;
            }
            flushDeferred(page.tabId, page.loadingMainDeferred);
            const row = record(page.tabId, details.url, {
              kind: hasHttpError ? 'http_network' : 'network',
              statusCode: hasHttpError ? statusCode : 0,
              code: normalizeNetworkError(details.error),
            });
            if (row) {
              page.recentMainRecorded = { url: details.url, domain: row.domain, kind: 'network', reqId: details.id };
            }
            return;
          }

          // Explicit user/product stop() cancellation on in-flight requests
          if (req?.explicitStop && (isAbortError(details.error) || (req.responseStarted && isErrFailed(details.error)))) {
            return;
          }

          // Subframe navigation failed to commit -> flush any deferred aborts for that frame
          if (details.resourceType === 'subFrame') {
            const fkey = frameKeyOf(details) || req?.frameKey;
            if (fkey && page.pendingFrameNavs.has(fkey)) {
              const pending = page.pendingFrameNavs.get(fkey);
              if (details.id == null || pending.reqId === details.id) {
                page.pendingFrameNavs.delete(fkey);
                if (!isAbortError(details.error)) flushDeferred(page.tabId, pending.deferred);
              }
            }
          }

          if (isAbortError(details.error)) {
            // 1. Proven committed main-frame or subframe navigation superseded the request's document.
            if (req && req.docEpoch !== page.docEpoch) return;
            if (req && req.frameKey && req.frameEpoch !== (page.frameEpochs.get(req.frameKey) || 0)) return;
            const abortDetail = hasHttpError
              ? { kind: 'http_aborted', statusCode, code: 'ERR_ABORTED' }
              : { kind: 'aborted', code: 'ERR_ABORTED' };
            // 2. Unblocked main-frame or subframe navigation is currently in flight (passed onBeforeRequest):
            //    defer until did-navigate / did-frame-navigate commits (discard) or fails/stops without commit (record).
            if (page.pendingMainNav && (!req || req.docEpoch === page.pendingMainNav.fromEpoch)) {
              page.pendingMainNav.deferred.push({ url: details.url, detail: abortDetail });
              return;
            }
            if (req?.frameKey && page.pendingFrameNavs.has(req.frameKey)) {
              const pending = page.pendingFrameNavs.get(req.frameKey);
              if (req.frameEpoch === pending.fromEpoch) {
                pending.deferred.push({ url: details.url, detail: abortDetail });
                return;
              }
            }
            // 3. Active main document body is still streaming (e.g. direct wc.stop() cancels subresources
            //    right before mainFrame emits ERR_ABORTED / did-fail-load -3). Defer until mainFrame settles.
            if (page.activeMainReqId != null) {
              page.loadingMainDeferred.push({ url: details.url, detail: abortDetail });
              return;
            }
            // Otherwise: unclassifiable abort (pre-response OR post-200 XHR timeout / script abort).
            // Never assume post-2xx abort is normal cancellation; retain honestly with raw code.
            record(page.tabId, details.url, abortDetail);
            return;
          }

          // Post-2xx/3xx fetch body abort (AbortSignal.timeout or AbortController.abort / reader.cancel)
          // surfaces in Chromium as net::ERR_FAILED. Since timeout vs normal abort cannot be distinguished
          // at the webRequest layer, retain honestly with raw code instead of silently dropping.
          if (req?.responseStarted && statusCode > 0 && statusCode < 400 && isErrFailed(details.error)) {
            record(page.tabId, details.url, { kind: 'aborted', code: 'ERR_FAILED' });
            return;
          }

          // Confirmed transport/network failure (preserving HTTP >=400 status on the same request if present).
          record(page.tabId, details.url, {
            kind: hasHttpError ? 'http_network' : 'network',
            statusCode: hasHttpError ? statusCode : 0,
            code: normalizeNetworkError(details.error),
          });
        }),
      ];
      sessionCleanups.push(() => { for (const fn of unsubs) fn(); });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      timer = null;
      for (const cleanup of sessionCleanups) {
        try { cleanup(); } catch {}
      }
      sessionCleanups.length = 0;
      for (const page of pages.values()) {
        page.closing = true;
        page.loadingMainDeferred.length = 0;
        page.pendingMainNav = null;
        page.pendingFrameNavs.clear();
        try { page.detach?.(); } catch {}
      }
      pages.clear();
      tabs.clear();
      inflight.clear();
    },
  };
}

module.exports = {
  createFailureTracker,
  failureDomain,
  formatFailureSummary,
  summarizeFailureCounts,
  failureEntryLabel,
  ABORTED_SUMMARY,
};
