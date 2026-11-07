'use strict';
// Live UI only. Never use this projection as a persisted/meta tab record.
function olderNavigation(previous, next) {
  return !!previous && !!next && previous.instance === next.instance && previous.revision > next.revision;
}
function mergeNavigationTabs(previous, incoming) {
  const byId = new Map(previous.map(t => [t.globalId || t.id, t]));
  return incoming.map(t => {
    const p = byId.get(t.globalId || t.id);
    return olderNavigation(p?.navigation, t.navigation)
      ? { ...t, navigation: p.navigation, url: p.url, loading: p.loading, title: p.title } : t;
  });
}
// Address presentation is independent of the error/slow-loading overlay. A
// redirect is not a document commit; keep the submitted target until commit.
function navigationAddress(navigation, documentUrl = '', bootstrapTarget = '') {
  const n = navigation;
  if (n?.status === 'failed') return n.initialRequestedUrl || n.requestedUrl || documentUrl;
  if (n?.finalUrl) return n.finalUrl;
  if (n?.requestedUrl && ['loading', 'cancelled', 'crashed'].includes(n.status))
    return n.initialRequestedUrl || n.requestedUrl;
  return bootstrapTarget || documentUrl;
}

// Bridge round trips can deliver the OLD snapshot after Enter, before the new
// navigation starts. Hold the local intent only for that tab/navigation epoch.
function addressValue(key, navigation, url, draft, pending) {
  if (draft?.key === key) return draft.value;
  if (pending?.key === key && pending.instance === navigation?.instance && pending.sequence === navigation?.sequence)
    return pending.value;
  return url || '';
}
module.exports = { olderNavigation, mergeNavigationTabs, navigationAddress, addressValue };
