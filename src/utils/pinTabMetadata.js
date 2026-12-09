export function mergePinTabMetadata(previous, incoming) {
  const { encrypted, ...patch } = incoming || {};
  return {
    ...previous,
    ...patch,
    ...(typeof encrypted === "boolean" ? { encrypted } : {}),
  };
}

/** History refreshes metadata; only pin snapshots/actions own tab collapse. */
export function refreshPinTabMetadata(rows, metadata) {
  return rows.map(row => ({
    ...mergePinTabMetadata(row, metadata.get(row.id)),
    id: row.id,
    collapsed: row.collapsed,
  }));
}
