// Apply creation intent only until authoritative metadata contains the new ID.
// Shared by main-process attachment and the optimistic renderer projection.
function insertRelative(list, item, anchor, before = false, key = x => x) {
  const id = key(item);
  const rest = list.filter(x => key(x) !== id);
  const index = rest.findIndex(x => key(x) === anchor);
  rest.splice(index < 0 ? rest.length : index + (before ? 0 : 1), 0, item);
  return rest;
}

function projectInsertions(rows, live, authoritativeIds, pendingOrder) {
  let out = rows;
  // Creation sequence, not current local list order: multiple background popups
  // from the same opener insert nearest it, just like successive insert operations.
  for (const tab of [...live].sort((a, b) => (a.insertion?.sequence || 0) - (b.insertion?.sequence || 0))) {
    const intent = tab.insertion;
    if (!intent || authoritativeIds.has(tab.globalId) || pendingOrder?.includes(tab.globalId)) continue;
    const row = out.find(x => x.globalId === tab.globalId);
    if (row) {
      const has = id => id && out.some(x => x.globalId === id);
      const anchor = has(intent.anchor) ? intent.anchor : has(intent.next) ? intent.next : intent.previous;
      const before = anchor === intent.anchor ? intent.before : anchor === intent.next;
      out = insertRelative(out, row, anchor, before, x => x.globalId);
    }
  }
  return out;
}

function alignLocalOrder(current, ordered) {
  const wanted = new Set(current);
  const matched = [...new Set(ordered)].filter(id => wanted.has(id));
  const seen = new Set(matched);
  // Keep locally-created IDs absent from an older renderer snapshot.
  return [...matched, ...current.filter(id => !seen.has(id))];
}

module.exports = { insertRelative, projectInsertions, alignLocalOrder };
