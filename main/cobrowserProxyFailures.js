const psl = require('psl');
const { isIP } = require('node:net');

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

function createFailureTracker(onChange) {
  const tabs = new Map(), pages = new Map(), wired = new WeakSet();
  let timer;
  const changed = () => { clearTimeout(timer); timer = setTimeout(onChange, 100); timer.unref(); };
  const list = (tabId) => {
    const entries = tabs.get(tabId);
    if (!entries) return [];
    for (const [key, row] of entries) if (Date.now() - row.lastSeen > 3600000) entries.delete(key);
    return [...entries.values()].reverse().map(row => ({ ...row }));
  };
  const record = (tabId, url, error) => {
    if (tabId == null) return;
    if (String(error).includes('ERR_ABORTED') || error === -3) return;
    const item = failureDomain(url); if (!item) return;
    list(tabId);
    if (!tabs.has(tabId)) tabs.set(tabId, new Map());
    const entries = tabs.get(tabId);
    const old = entries.get(item.domain);
    entries.delete(item.domain);
    entries.set(item.domain, { ...item, count: (old?.count || 0) + 1, lastSeen: Date.now() });
    while (entries.size > 20) entries.delete(entries.keys().next().value);
    changed();
  };
  return {
    list,
    acknowledge(tabId, rows) {
      const entries = tabs.get(tabId);
      if (!entries) return;
      for (const row of rows) {
        const now = entries.get(row.domain);
        if (now?.count === row.count && now.lastSeen === row.lastSeen) entries.delete(row.domain);
      }
      changed();
    },
    track(wc, tabId) {
      if (tabId == null) throw new Error('failure tracking requires a tab id');
      if (pages.has(wc.id)) return;
      pages.set(wc.id, tabId);
      wc.once('destroyed', () => {
        pages.delete(wc.id);
        tabs.delete(tabId);
        changed();
      });
      // webRequest supplies resourceType; did-fail-load is only a frame fallback.
      wc.on('did-fail-load', (_event, code, _description, url, mainFrame) => {
        if (mainFrame && pages.has(wc.id)) record(tabId, url, code);
      });
    },
    wire(ses) {
      if (!ses || wired.has(ses)) return;
      wired.add(ses);
      ses.webRequest.onErrorOccurred(details => {
        if (pages.has(details.webContentsId) && details.resourceType !== 'mainFrame') record(pages.get(details.webContentsId), details.url, details.error);
      });
    },
  };
}
module.exports = { createFailureTracker, failureDomain };
