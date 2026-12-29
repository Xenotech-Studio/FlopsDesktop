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

function isPostResponseStreamCancelError(error) {
  return isAbortError(error) || error === -2 || String(error ?? '').includes('ERR_FAILED');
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
  if ((counts.network || 0) > 0) {
    const errs = Array.isArray(row.networkErrors) ? row.networkErrors.filter(Boolean) : [];
    if (errs.length === 1) parts.push(`网络错误 (${errs[0]})`);
    else if (errs.length > 1) parts.push(`网络错误 (${errs.slice(0, 2).join(', ')}${errs.length > 2 ? ' 等' : ''})`);
    else parts.push('网络错误');
  }
  if ((counts.http || 0) > 0) {
    const statuses = Array.isArray(row.httpStatuses) ? row.httpStatuses.filter(n => Number.isInteger(n)) : [];
    if (statuses.length > 0) parts.push(`HTTP ${statuses.slice(0, 3).join(' / ')}${statuses.length > 3 ? ' 等' : ''}`);
    else parts.push('HTTP 错误');
  }
  if ((counts.aborted || 0) > 0) {
    parts.push(ABORTED_SUMMARY);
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
    lastKind: row.lastKind,
    summary: row.summary,
  };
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

  const record = (tabId, url, detail) => {
    if (disposed || tabId == null) return;
    const item = failureDomain(url);
    if (!item) return;
    const kind = detail?.kind || 'network';
    list(tabId);
    if (!tabs.has(tabId)) tabs.set(tabId, new Map());
    const entries = tabs.get(tabId);
    const old = entries.get(item.domain);
    entries.delete(item.domain);

    const counts = old
      ? { network: old.counts.network, http: old.counts.http, aborted: old.counts.aborted }
      : { network: 0, http: 0, aborted: 0 };
    const httpStatuses = old ? [...old.httpStatuses] : [];
    const networkErrors = old ? [...old.networkErrors] : [];

    if (kind === 'http') {
      counts.http += 1;
      const code = Number(detail.statusCode);
      if (Number.isInteger(code) && !httpStatuses.includes(code)) {
        httpStatuses.push(code);
        httpStatuses.sort((a, b) => a - b);
        if (httpStatuses.length > 5) httpStatuses.length = 5;
      }
    } else if (kind === 'aborted') {
      counts.aborted += 1;
    } else {
      counts.network += 1;
      const errCode = normalizeNetworkError(detail?.code);
      if (errCode && !networkErrors.includes(errCode) && networkErrors.length < 3) {
        networkErrors.push(errCode);
      }
    }

    const row = {
      ...item,
      count: (old?.count || 0) + 1,
      lastSeen: Date.now(),
      counts,
      httpStatuses,
      networkErrors,
      lastKind: kind,
      summary: '',
    };
    row.summary = formatFailureSummary(row);
    entries.set(item.domain, row);
    while (entries.size > MAX_DOMAINS_PER_TAB) entries.delete(entries.keys().next().value);
    changed();
  };

  return {
    list,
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
      const page = { tabId, wc, docEpoch: 0, frameEpochs: new Map(), closing: false, detach: null };
      pages.set(wc.id, page);

      const onStartNavigation = (...args) => {
        if (disposed || page.closing) return;
        const first = args[0];
        const isObj = first && typeof first === 'object' && ('isMainFrame' in first || 'isSameDocument' in first || 'url' in first);
        const isMainFrame = isObj ? first.isMainFrame !== false : args[3] !== false;
        const isSameDocument = isObj ? Boolean(first.isSameDocument) : Boolean(args[2]);
        if (isSameDocument) return;
        if (isMainFrame) {
          page.docEpoch += 1;
          page.frameEpochs.clear();
          return;
        }
        const fkey = frameKeyOf(isObj ? first : null);
        if (fkey) {
          const next = (page.frameEpochs.get(fkey) || 0) + 1;
          page.frameEpochs.set(fkey, next);
          if (page.frameEpochs.size > MAX_FRAMES_PER_PAGE) {
            page.frameEpochs.delete(page.frameEpochs.keys().next().value);
          }
        }
      };

      // webRequest supplies resourceType; did-fail-load is the main-frame network fallback.
      // Main-frame ERR_ABORTED (-3) reflects navigation replacement, user stop, or download handoff.
      const onFailLoad = (_event, code, description, url, mainFrame) => {
        if (disposed || page.closing || !mainFrame || !pages.has(wc.id)) return;
        if (isAbortError(code)) return;
        record(tabId, url, { kind: 'network', code: normalizeNetworkError(description) || normalizeNetworkError(code) });
      };

      const onDestroyed = () => {
        page.closing = true;
        pages.delete(wc.id);
        tabs.delete(tabId);
        purgeInflightForWc(wc.id);
        page.detach?.();
        changed();
      };

      page.detach = () => {
        wc.removeListener?.('did-start-navigation', onStartNavigation);
        wc.removeListener?.('did-fail-load', onFailLoad);
        wc.removeListener?.('destroyed', onDestroyed);
      };

      wc.on?.('did-start-navigation', onStartNavigation);
      wc.on('did-fail-load', onFailLoad);
      wc.once('destroyed', onDestroyed);
    },
    wire(ses) {
      if (disposed || !ses || wired.has(ses)) return;
      wired.add(ses);

      const unsubs = [
        observeBeforeRequest(ses, details => {
          if (disposed || !details) return;
          const page = pages.get(details.webContentsId);
          if (!page || page.closing || details.id == null) return;
          const now = Date.now();
          const fkey = frameKeyOf(details);
          inflight.set(details.id, {
            wcId: details.webContentsId,
            tabId: page.tabId,
            docEpoch: page.docEpoch,
            frameKey: fkey,
            frameEpoch: fkey ? (page.frameEpochs.get(fkey) || 0) : 0,
            responseStarted: false,
            statusCode: 0,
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
          if (details.id != null) inflight.delete(details.id);
          const page = pages.get(details.webContentsId);
          if (!page || page.closing) return;
          const statusCode = Number(details.statusCode);
          if (Number.isInteger(statusCode) && statusCode >= 400) {
            record(page.tabId, details.url, { kind: 'http', statusCode });
          }
        }),
        observeErrorOccurred(ses, details => {
          if (disposed || !details) return;
          const req = details.id != null ? inflight.get(details.id) : null;
          if (details.id != null) inflight.delete(details.id);
          const page = pages.get(details.webContentsId);
          if (!page || page.closing || page.wc?.isDestroyed?.()) return;
          if (details.resourceType === 'mainFrame') return;
          if (req && req.responseStarted && isPostResponseStreamCancelError(details.error)) {
            // Normal post-response lifecycle cancellation (e.g. fetch reader.cancel /
            // AbortController after 2xx/3xx headers, which Chromium reports as ERR_FAILED
            // or ERR_ABORTED). If headers were already an HTTP >=400 error, retain that status.
            if (req.statusCode >= 400) {
              record(page.tabId, details.url, { kind: 'http', statusCode: req.statusCode });
            }
            return;
          }
          if (isAbortError(details.error)) {
            // Filter only clearly known normal cancellations:
            // Main-frame or subframe navigation/reload superseded the request's document.
            if (req && req.docEpoch !== page.docEpoch) return;
            if (req && req.frameKey && req.frameEpoch !== (page.frameEpochs.get(req.frameKey) || 0)) return;
            record(page.tabId, details.url, { kind: 'aborted', code: 'ERR_ABORTED' });
            return;
          }
          record(page.tabId, details.url, { kind: 'network', code: normalizeNetworkError(details.error) });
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
        try { page.detach?.(); } catch {}
      }
      pages.clear();
      tabs.clear();
      inflight.clear();
    },
  };
}

module.exports = { createFailureTracker, failureDomain, formatFailureSummary, ABORTED_SUMMARY };
