/** History refreshes metadata; only pin snapshots/actions own tab collapse. */
export function refreshPinTabMetadata(rows, metadata) {
  return rows.map(row => ({
    ...row,
    ...metadata.get(row.id),
    id: row.id,
    collapsed: row.collapsed,
  }));
}
