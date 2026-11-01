'use strict';

// Metadata establishes membership; a stale activeId is not a live selection.
function selectionRestoreTarget(tabs, activeId, remembered, closed = new Set()) {
  const local = tabs.filter(t => t.isCurrentDevice && !closed.has(t.globalId));
  if (local.some(t => t.live && t.localId === activeId)) return null;
  return local.find(t => t.globalId === remembered) || local[0] || null;
}

module.exports = { selectionRestoreTarget };
