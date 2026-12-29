'use strict';
const { observeBeforeRequest } = require('./cobrowserWebRequest');
// No tab creation, selection, visibility, playback, cache or connection mutation.
function createProxyRefresh({ current, alive, eligible, reload }) {
  const pages = new Map(), sessions = new WeakSet();
  let switching = false;
  function track(win, { url = '', post = false } = {}) {
    const wc = win.view.webContents;
    const record = { win, wc, version: 0, url, method: post ? 'POST' : 'GET', committed: false, failed: false, retry: null };
    pages.set(wc.id, record);
    if (!sessions.has(wc.session)) {
      sessions.add(wc.session);
      // Observe the method before DNS/connect can fail; leave requests unchanged.
      observeBeforeRequest(wc.session, details => {
        const r = pages.get(details.webContentsId);
        r?.win.navigation?.request(details);
        if (r && details.resourceType === 'mainFrame' && details.url === r.url) {
          // Fail closed if concurrent requests leave any doubt about replay safety.
          if (r.method !== 'POST' && r.method !== 'UNSAFE') r.method = details.method === 'GET' ? 'GET' : 'UNSAFE';
        }
      });
    }
    wc.on('did-start-navigation', d => {
      if (!d.isMainFrame) return;
      record.version++; record.retry = null;
      record.url = d.url;
      if (!d.isSameDocument) { record.committed = false; record.failed = false; record.method = null; }
    });
    wc.on('did-redirect-navigation', d => { if (d.isMainFrame) { record.url = d.url; record.version++; } });
    wc.on('did-navigate', () => { record.committed = true; record.failed = false; });
    wc.on('did-fail-load', (_event, code, _description, url, main) => {
      if (main && code !== -3 && url === record.url) record.failed = true;
    });
    wc.once('destroyed', () => pages.delete(wc.id));
    return record;
  }
  const snapshot = r => r && ({ record: r, version: r.version, url: r.url });
  const valid = s => s && pages.get(s.record.wc.id) === s.record && alive(s.record.win) &&
    !s.record.wc.isDestroyed() && eligible(s.record.win) && s.record.version === s.version && s.record.url === s.url;
  function retry(s) {
    if (!valid(s)) return false;
    const r = s.record;
    if (r.method !== 'GET' || !/^https?:\/\//i.test(r.url)) return false;
    r.retry = null;
    reload(r.win, { url: r.url, committed: r.committed && !r.failed });
    return true;
  }
  return {
    track,
    // Invalidate an old capture immediately, including during bootstrap where
    // the next native navigation event has not yet fired.
    intent(win) { const r = pages.get(win.view.webContents.id); if (r) { r.version++; r.retry = null; } },
    capture() { switching = true; const w = current(); return snapshot(w && !w.view.webContents.isDestroyed() && pages.get(w.view.webContents.id)); },
    applied(s) {
      switching = false;
      for (const r of pages.values()) {
        r.retry = null;
        if (r.failed && r.method === 'GET' && eligible(r.win)) r.retry = snapshot(r);
      }
      if (s && current() === s.record.win) retry(s);
    },
    settled() { switching = false; },
    activate(win) {
      if (switching || current() !== win) return;
      const r = win && pages.get(win.view.webContents.id), pending = r?.retry;
      if (r) r.retry = null; // consume exactly once, even when no longer valid
      retry(pending);
    },
  };
}
module.exports = { createProxyRefresh };
