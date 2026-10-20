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
  const entries = new Map(), pages = new Set(), wired = new WeakSet();
  let timer;
  const changed = () => { clearTimeout(timer); timer = setTimeout(onChange, 100); timer.unref(); };
  const list = () => {
    for (const [key, row] of entries) if (Date.now() - row.lastSeen > 3600000) entries.delete(key);
    return [...entries.values()].reverse().map(row => ({ ...row }));
  };
  const record = (url, error) => {
    if (String(error).includes('ERR_ABORTED') || error === -3) return;
    const item = failureDomain(url); if (!item) return;
    list();
    const old = entries.get(item.domain);
    entries.delete(item.domain);
    entries.set(item.domain, { ...item, count: (old?.count || 0) + 1, lastSeen: Date.now() });
    while (entries.size > 20) entries.delete(entries.keys().next().value);
    changed();
  };
  return {
    list,
    acknowledge(rows) {
      for (const row of rows) {
        const now = entries.get(row.domain);
        if (now?.count === row.count && now.lastSeen === row.lastSeen) entries.delete(row.domain);
      }
      changed();
    },
    track(wc) {
      if (pages.has(wc.id)) return;
      pages.add(wc.id);
      wc.once('destroyed', () => pages.delete(wc.id));
      // webRequest supplies resourceType; did-fail-load is only a frame fallback.
      wc.on('did-fail-load', (_event, code, _description, url, mainFrame) => {
        if (mainFrame) record(url, code);
      });
    },
    wire(ses) {
      if (!ses || wired.has(ses)) return;
      wired.add(ses);
      ses.webRequest.onErrorOccurred(details => {
        if (pages.has(details.webContentsId) && details.resourceType !== 'mainFrame') record(details.url, details.error);
      });
    },
  };
}
module.exports = { createFailureTracker, failureDomain };
