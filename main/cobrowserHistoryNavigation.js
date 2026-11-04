'use strict';
const { historyUrl } = require('./cobrowserHistory');
function bindHistory(wc, { store, tab, source, allowed }) {
  let currentUrl = null, currentId = null, navigationSource = source();
  wc.on('did-start-navigation', details => {
    if (details?.isMainFrame !== true || details.isSameDocument) return;
    navigationSource = source(); currentId = null;
  });
  const visit = (url, inPage = false) => {
    const normalized = historyUrl(url);
    if (inPage && normalized === currentUrl) return; // hash-only anchors aren't visits.
    currentUrl = normalized; currentId = null;
    if (!allowed() || !normalized) return;
    currentId = store.record({ url: normalized, title: wc.getTitle(), source: inPage ? source() : navigationSource, tab, recordHistory: allowed() });
  };
  wc.on('did-navigate', (_event, url) => visit(url));
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame === true) visit(url, true); });
  wc.on('page-title-updated', (_event, title) => {
    if (allowed() && historyUrl(wc.getURL()) === currentUrl) store.title(currentId, title);
  });
}
module.exports = { bindHistory };
