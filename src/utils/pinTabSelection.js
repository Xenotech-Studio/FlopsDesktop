/** Preserve the welcome slot; when a tab disappears, select its nearest survivor. */
export function reconcilePinTabSelection(current, previousIds, ids, savedId = '', restoring = false) {
  if (ids.includes(current)) return current;
  if (restoring) return ids.includes(savedId) ? savedId : ids[0] || '';
  if (!current) return '';
  const index = previousIds.indexOf(current);
  return ids[Math.min(Math.max(index, 0), ids.length - 1)] || '';
}
