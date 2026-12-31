/**
 * Pure main-window display-layer filtering & fallback logic for collaborative
 * editor tabs that are currently hosted in an auxiliary window.
 *
 * Design invariants (applies to CoBrowser now and future file/document tabs):
 *   1. Presentation/display layer ONLY — never mutates server layout, shared
 *      identities, tab ownership, or closes/detaches live entities.
 *   2. Only hides items whose LIVE local entity on THIS device is currently
 *      placed in an auxiliary window (`placements["<kind>:<itemId>"].hostWindowId`).
 *      Remote tabs, other-device shared tabs, hibernated/ghost tabs, internal
 *      management tabs, and private tabs remain visible and untouched.
 *   3. When the main window's active tab moves to an auxiliary window, prefer
 *      falling back locally to a remaining main-visible tab in rail order; when
 *      zero main-visible tabs remain, naturally collapse the empty pane locally
 *      without creating any "已移出" placeholder or mutating server layout.
 */

export function isItemHostedInAux(placements, kind, itemId, ownerConversationId = "") {
  const k = String(kind || "").trim().toLowerCase();
  const id = String(itemId || "").trim();
  const owner = String(ownerConversationId || "").trim();
  if (!k || !id || !placements || typeof placements !== "object") return false;
  if (owner && k !== "cobrowser") {
    const scoped = placements[`${k}:${owner}::${id}`];
    if (scoped && scoped.hostWindowId && scoped.hostWindowId !== "main") {
      return true;
    }
  }
  const entry = placements[`${k}:${id}`];
  if (entry && entry.hostWindowId && entry.hostWindowId !== "main") {
    if (owner && entry.ownerConversationId && String(entry.ownerConversationId) !== owner) {
      return false;
    }
    return true;
  }
  return false;
}

export function filterMainVisibleItemsByKind({
  items = [],
  kind = "",
  getItemId,
  placements = null,
  ownerConversationId = "",
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const visible = [];
  const hiddenIds = new Set();
  for (const item of list) {
    const id = typeof getItemId === "function" ? String(getItemId(item) || "").trim() : String(item?.id || "").trim();
    if (id && isItemHostedInAux(placements, kind, id, ownerConversationId)) {
      hiddenIds.add(id);
      continue;
    }
    visible.push(item);
  }
  return { visible, hiddenIds, hiddenCount: hiddenIds.size };
}

export function filterMainVisibleCobrowserTabs({
  presentedSharedTabs = [],
  allTabs = [],
  liveTabs = [],
  targetDeviceId = "",
  localDeviceId = "",
  placements = null,
} = {}) {
  const sharedList = Array.isArray(presentedSharedTabs) ? presentedSharedTabs : [];
  const legacyList = Array.isArray(allTabs) ? allTabs : [];
  const liveList = Array.isArray(liveTabs) ? liveTabs : [];
  const isLocalView = !targetDeviceId || !localDeviceId || String(targetDeviceId) === String(localDeviceId);

  const hiddenLocalIds = new Set();
  const hiddenSharedIds = new Set();
  if (isLocalView && placements && typeof placements === "object") {
    for (const lt of liveList) {
      const lid = String(lt?.id || "").trim();
      if (!lid) continue;
      if (isItemHostedInAux(placements, "cobrowser", lid)) {
        hiddenLocalIds.add(lid);
        if (lt.sharedTabId) hiddenSharedIds.add(String(lt.sharedTabId));
      }
    }
    for (const shared of sharedList) {
      const sid = String(shared?.shared_tab_id || "").trim();
      if (!sid) continue;
      const instances = Array.isArray(shared?.instances) ? shared.instances : [];
      for (const inst of instances) {
        if (!inst) continue;
        if (localDeviceId && inst.device_id && String(inst.device_id) !== String(localDeviceId)) continue;
        const instWinId = String(inst.window_id || inst.local_window_id || inst.localId || "").trim();
        if (instWinId && isItemHostedInAux(placements, "cobrowser", instWinId)) {
          hiddenLocalIds.add(instWinId);
          hiddenSharedIds.add(sid);
        }
      }
    }
  }

  const visibleSharedTabs = [];
  for (const shared of sharedList) {
    const sid = String(shared?.shared_tab_id || "").trim();
    if (sid && hiddenSharedIds.has(sid)) continue;
    visibleSharedTabs.push(shared);
  }

  const visibleLegacyTabs = [];
  for (const tab of legacyList) {
    const lid = String(tab?.localId || "").trim();
    if (isLocalView && tab?.isCurrentDevice !== false && lid && isItemHostedInAux(placements, "cobrowser", lid)) {
      hiddenLocalIds.add(lid);
      continue;
    }
    visibleLegacyTabs.push(tab);
  }

  return {
    visibleSharedTabs,
    visibleLegacyTabs,
    hiddenSharedIds,
    hiddenLocalIds,
    hiddenAuxCount: hiddenLocalIds.size,
  };
}

export function pickMainFallbackAfterAuxMove({
  visibleSharedTabs = [],
  visibleLegacyTabs = [],
  internalTabs = [],
  liveTabs = [],
  localDeviceId = "",
} = {}) {
  const sharedList = Array.isArray(visibleSharedTabs) ? visibleSharedTabs : [];
  const legacyList = Array.isArray(visibleLegacyTabs) ? visibleLegacyTabs : [];
  const internalList = Array.isArray(internalTabs) ? internalTabs : [];
  const liveList = Array.isArray(liveTabs) ? liveTabs : [];

  // 1. Prefer a remaining visible shared tab that already has a live local entity.
  for (const shared of sharedList) {
    const sid = String(shared?.shared_tab_id || "");
    const hasLiveLocal = liveList.some((lt) => lt?.sharedTabId === sid);
    if (hasLiveLocal) return { kind: "shared", sharedTabId: sid, shared };
  }
  // 2. Otherwise prefer a remaining visible live local legacy tab.
  const liveLocalLegacy = legacyList.find((t) => t?.isCurrentDevice && t?.live && t?.localId);
  if (liveLocalLegacy) {
    return { kind: "legacy", globalId: liveLocalLegacy.globalId, localId: liveLocalLegacy.localId, tab: liveLocalLegacy };
  }
  // 3. Otherwise any remaining visible shared tab (e.g. remote/hibernated) or legacy tab.
  if (sharedList.length > 0) {
    const first = sharedList[0];
    return { kind: "shared", sharedTabId: String(first.shared_tab_id || ""), shared: first };
  }
  if (legacyList.length > 0) {
    const first = legacyList[0];
    return { kind: "legacy", globalId: first.globalId, localId: first.localId, tab: first };
  }
  if (internalList.length > 0) {
    return { kind: "internal", internalId: internalList[0].id, tab: internalList[0] };
  }
  return null;
}

export function decideEmptyMainPaneAfterAuxMove({
  visibleSharedCount = 0,
  visibleLegacyCount = 0,
  internalTabCount = 0,
  hasPrivateTabs = false,
  openingPage = false,
  hiddenAuxCount = 0,
  activeLayoutModes = [],
} = {}) {
  if (
    hiddenAuxCount <= 0 ||
    visibleSharedCount > 0 ||
    visibleLegacyCount > 0 ||
    internalTabCount > 0 ||
    hasPrivateTabs ||
    openingPage
  ) {
    return { shouldCollapse: false, collapseAction: "none", fallbackMode: null };
  }
  const otherModes = (Array.isArray(activeLayoutModes) ? activeLayoutModes : []).filter(
    (m) => m && m !== "cobrowser",
  );
  if (otherModes.length > 0) {
    return { shouldCollapse: true, collapseAction: "local-collapse", fallbackMode: otherModes[0] };
  }
  return { shouldCollapse: true, collapseAction: "minimize-pane", fallbackMode: null };
}
