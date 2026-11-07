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
module.exports = { olderNavigation, mergeNavigationTabs };
