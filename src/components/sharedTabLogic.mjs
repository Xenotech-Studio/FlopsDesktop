/** Pure shared-tab decisions; kept browser-free so contract tests need no Electron. */
export function hasSharedTabV2Capability(device) {
  const caps = Array.isArray(device?.capabilities) ? device.capabilities : [];
  return !!device?.online && caps.includes("executor.browser") && caps.includes("executor.browser.shared_tabs.v2");
}

/** Keep conversation-link opens on the same authority path as the shared-tab
 * "+" button.  A v2 foreground open must create the identity and move the
 * workspace selection in one server mutation; the legacy path can only move
 * a device-local active window and is retained solely for older executors. */
export function conversationLinkOpenRequest(device, conversationId, deviceId, url, mutationId) {
  if (hasSharedTabV2Capability(device)) {
    return {
      endpoint: "/api/cobrowser/shared_tabs/open",
      body: {
        conversation_id: conversationId,
        device_id: deviceId,
        url,
        mutation_id: mutationId,
        select: true,
      },
    };
  }
  return {
    endpoint: "/api/cobrowser/windows/open",
    body: { conversation_id: conversationId, device_id: deviceId, url },
  };
}

export function sharedTabSelection(shared, localDeviceId, tabs) {
  if (String(shared?.canonical_url || '').replace(/\/$/, '') === 'flops://newtab') return { kind: "default" };
  const local = (shared?.instances || []).some((row) => row?.device_id === localDeviceId);
  const tab = local && (tabs || []).find((item) => item?.sharedTabId === shared?.shared_tab_id && item?.special !== "newtab");
  if (tab) return { kind: "activate", windowId: tab.id || tab.windowId };
  // The instance record is durable, while its WebContentsView is intentionally
  // process-local. After an Electron restart this means "restore this exact
  // instance", not "open a second instance" and not the no-local-entity card.
  return local ? { kind: "restore" } : { kind: "choose" };
}

/** Keep a freshly-claimed local tab represented while the authoritative
 * shared-tabs GET catches up with the claim response.  The optimistic row is
 * presentation-only: callers continue to use `sharedTabs` for mutations and
 * cross-device decisions.  `presentationKey` deliberately follows the live
 * local row so React preserves the chip node across local -> shared identity
 * adoption instead of briefly removing and remounting it. */
export function presentationSharedTabs(sharedTabs, tabs, localDeviceId) {
  const rows = Array.isArray(sharedTabs) ? sharedTabs : [];
  const live = Array.isArray(tabs) ? tabs : [];
  const localBySharedId = new Map(live.filter((tab) => tab?.sharedTabId)
    .map((tab) => [String(tab.sharedTabId), tab]));
  const presented = rows.map((shared) => {
    const local = localBySharedId.get(String(shared?.shared_tab_id || ""));
    return { ...shared, presentationKey: local?.globalId || shared?.shared_tab_id || "" };
  });
  const known = new Set(rows.map((shared) => String(shared?.shared_tab_id || "")));
  for (const tab of live) {
    const sharedTabId = String(tab?.sharedTabId || "");
    if (!sharedTabId || known.has(sharedTabId)) continue;
    presented.push({
      shared_tab_id: sharedTabId,
      generation: Number(tab.sharedGeneration || 0),
      canonical_url: tab.url || tab.requested_url || "",
      title: tab.title || "",
      instances: localDeviceId ? [{ device_id: localDeviceId, instance_id: tab.instanceId || "" }] : [],
      presentationKey: tab.globalId || tab.id || sharedTabId,
      optimistic: true,
    });
  }
  return presented;
}

/** Apply an optimistic complete shared order without inventing membership.
 * Missing/new identities follow the server order at the end. */
export function orderedSharedTabs(sharedTabs, order) {
  const rows = Array.isArray(sharedTabs) ? sharedTabs : [];
  const positions = new Map((Array.isArray(order) ? order : []).map((id, index) => [String(id), index]));
  return rows.map((row, index) => ({ row, index })).sort((a, b) => {
    const ap = positions.get(String(a.row?.shared_tab_id || ""));
    const bp = positions.get(String(b.row?.shared_tab_id || ""));
    if (ap != null && bp != null) return ap - bp;
    if (ap != null) return -1;
    if (bp != null) return 1;
    return a.index - b.index;
  }).map(({ row }) => row);
}

export function needsSharedDeleteConfirmation(shared) {
  return (shared?.instances || []).length > 1;
}

/** Return only v2 identities in the current conversation rail.  These are
 * deliberately not legacy window records: closing them must go through the
 * shared-tab tombstone endpoint, never the legacy window close path. */
export function sharedCloseTargets(sharedTabs, sharedTabId, scope) {
  const rows = (Array.isArray(sharedTabs) ? sharedTabs : []).filter((row) => row?.shared_tab_id);
  const index = rows.findIndex((row) => row.shared_tab_id === sharedTabId);
  if (index < 0) return [];
  if (scope === "one") return [rows[index]];
  if (scope === "others") return rows.filter((_, i) => i !== index);
  if (scope === "right") return rows.slice(index + 1);
  if (scope === "left") return rows.slice(0, index);
  if (scope === "all") return rows;
  return [];
}

export function sharedDeleteBatches(rows, batchSize = 100) {
  const size = Math.max(1, Math.min(100, Number(batchSize) || 100));
  const seen = new Set();
  const targets = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const tabId = String(row?.shared_tab_id || "");
    if (!tabId || seen.has(tabId)) continue;
    seen.add(tabId);
    targets.push({ shared_tab_id: tabId, generation: Number(row?.generation || 0) });
  }
  const batches = [];
  for (let i = 0; i < targets.length; i += size) batches.push(targets.slice(i, i + size));
  return batches;
}

export function consumeSharedNavigationBudget({ hasSharedTab, budget, automatic = false }) {
  if (!hasSharedTab || !budget || automatic) return { publish: false, budget: !!budget };
  return { publish: true, budget: false };
}

export function adoptLegacySharedInstance(windows, legacyWindowId, identity) {
  const existing = (windows || []).find((win) => win?.id === legacyWindowId);
  if (!existing || !identity?.sharedTabId || !identity?.instanceId || !identity?.generation) return { adopted: false, windows };
  return { adopted: true, windows: windows.map((win) => win === existing ? {
    ...win, sharedTabId: identity.sharedTabId, sharedGeneration: identity.generation, instanceId: identity.instanceId,
  } : win) };
}

export function containedFrameRect(boxW, boxH, frameW, frameH) {
  const bw = Math.max(1, Number(boxW) || 1), bh = Math.max(1, Number(boxH) || 1);
  const fw = Math.max(1, Number(frameW) || bw), fh = Math.max(1, Number(frameH) || bh);
  const scale = Math.min(bw / fw, bh / fh), width = fw * scale, height = fh * scale;
  return { x: (bw - width) / 2, y: (bh - height) / 2, width, height, scale };
}

export function canvasPointToPage(point, rect, frame) {
  if (!point || !rect || !frame) return null;
  const bw = Number(rect.width) || 0, bh = Number(rect.height) || 0;
  const frameW = Number(frame.imgW) || Number(frame.cssW) || 0;
  const frameH = Number(frame.imgH) || Number(frame.cssH) || 0;
  const cssW = Number(frame.cssW) || frameW;
  const cssH = Number(frame.cssH) || frameH;
  if (bw <= 0 || bh <= 0 || frameW <= 0 || frameH <= 0 || cssW <= 0 || cssH <= 0) return null;
  const boxMatches = !!frame.content && (
    frame.boxW == null || frame.boxH == null
      ? Math.abs((frame.content.x * 2 + frame.content.width) - bw) <= 0.5
        && Math.abs((frame.content.y * 2 + frame.content.height) - bh) <= 0.5
      : Math.abs(frame.boxW - bw) <= 0.5 && Math.abs(frame.boxH - bh) <= 0.5
  );
  const content = boxMatches ? frame.content : containedFrameRect(bw, bh, frameW, frameH);
  const x = point.x - rect.left, y = point.y - rect.top;
  if (x < content.x || y < content.y || x > content.x + content.width || y > content.y + content.height) return null;
  return {
    x: Math.max(0, Math.min(cssW, Math.round(((x - content.x) / content.width) * cssW))),
    y: Math.max(0, Math.min(cssH, Math.round(((y - content.y) / content.height) * cssH))),
  };
}

export function mayEnterSharedPath({ privateMode, localV2 }) {
  return !privateMode && !!localV2;
}

/** Serialize only duplicate lifecycle requests for the same identity.  This is
 * intentionally not a debounce: distinct explicit + actions are still
 * distinct once the first request has settled, while render/reconnect and a
 * fast repeat click cannot create parallel Untitled identities. */
export function createSharedOpenGate() {
  const inFlight = new Set();
  return {
    begin(key) {
      const normalized = String(key || "");
      if (!normalized || inFlight.has(normalized)) return false;
      inFlight.add(normalized);
      return true;
    },
    end(key) { inFlight.delete(String(key || "")); },
    async run(key, task) {
      const normalized = String(key || "");
      if (!this.begin(normalized)) return { started: false };
      try {
        return { started: true, value: await task() };
      } finally {
        this.end(normalized);
      }
    },
  };
}

/** A pane is closable only when every representation in the visible rail is
 * gone.  Local WebContentsView count is deliberately not an input: remote
 * identities and device-neutral newtabs are still valid visible tabs. */
export function workspaceHasVisibleTabs({ legacyTabs, sharedTabs }) {
  return (Array.isArray(legacyTabs) && legacyTabs.length > 0)
    || (Array.isArray(sharedTabs) && sharedTabs.length > 0);
}

/** Decide whether an explicit user tab-close operation emptied every visible
 * representation in this conversation's browser workspace (shared v2 tabs,
 * legacy windows, internal management tabs, and local private tabs), and
 * should therefore close the browser modal.  Remote shared identities,
 * device-neutral newtabs, and in-flight opens all keep the workspace open. */
export function shouldCloseCobrowserPaneAfterTabClose({
  remainingSharedTabs = [],
  remainingLegacyTabs = [],
  remainingInternalTabs = [],
  hasPrivateTabs = false,
  openingPage = false,
} = {}) {
  if (openingPage || hasPrivateTabs) return false;
  if (workspaceHasVisibleTabs({ legacyTabs: remainingLegacyTabs, sharedTabs: remainingSharedTabs })) {
    return false;
  }
  return !(Array.isArray(remainingInternalTabs) && remainingInternalTabs.length > 0);
}

/** Close the browser modal when the last private tab in this conversation is
 * closed and no ordinary tabs remain.  Conversation switches must never close
 * a workspace even if the previous conversation had private tabs. */
export function shouldCloseCobrowserPaneAfterPrivateTabClose({
  previousConversationId = "",
  currentConversationId = "",
  previousPrivateCount = 0,
  currentPrivateCount = 0,
  hasOrdinaryTabs = false,
} = {}) {
  const prevCid = String(previousConversationId || "");
  const currCid = String(currentConversationId || "");
  if (!prevCid || prevCid !== currCid) return false;
  return Number(previousPrivateCount) > 0 && Number(currentPrivateCount) === 0 && !hasOrdinaryTabs;
}

/** The rail, not a device's live WebContentsView list, defines close fallback. */
export function visibleCloseFallback(rail, closedId, closingIds = new Set()) {
  const list = Array.isArray(rail) ? rail : [];
  const i = list.findIndex((row) => row?.globalId === closedId);
  if (i < 0) return null;
  const usable = (row) => row && !closingIds.has(row.globalId);
  for (let n = i - 1; n >= 0; n -= 1) if (usable(list[n])) return list[n];
  for (let n = i + 1; n < list.length; n += 1) if (usable(list[n])) return list[n];
  return null;
}

export function tabIsSelected({ sharedSelectionId, sharedTabId, localId, activeId, currentDevice }) {
  return sharedTabId ? sharedSelectionId === sharedTabId : !sharedSelectionId && !!currentDevice && localId === activeId;
}

/** Resolve the single coherent presentation source (tab highlight, address bar,
 *  and shared-choice visibility) so a device-local follow-agent view never
 *  splits apart from the native WebContentsView, while never mutating the
 *  cross-device workspace `sharedSelection`. */
export function resolveEffectivePresentation({
  activeInternalTab = null,
  activeId = null,
  activeTab = null,
  tabs = [],
  sharedTabs = [],
  sharedSelection = null,
  presentationSource = "user",
  presentationSeq = 0,
  dismissedFollowSeq = 0,
  sharedChoice = null,
  localDeviceId = "",
  homeUrl = "flops://newtab",
} = {}) {
  const normalizedHome = String(homeUrl || "flops://newtab").replace(/\/$/, "");
  const liveTabs = Array.isArray(tabs) ? tabs : [];
  const allShared = Array.isArray(sharedTabs) ? sharedTabs : [];
  const seq = Number(presentationSeq || 0);
  const dismissed = Number(dismissedFollowSeq || 0);
  const resolvedActiveTab = activeTab || (activeId ? liveTabs.find((t) => t?.id === activeId) || null : null);
  const followPresenting = !activeInternalTab
    && !resolvedActiveTab?.awaitingSharedClaim
    && presentationSource === "follow"
    && seq > dismissed
    && !!activeId
    && !!resolvedActiveTab;

  if (followPresenting) {
    const activeSharedId = String(resolvedActiveTab.sharedTabId || "");
    const selectedSharedTab = activeSharedId
      ? (allShared.find((row) => row?.shared_tab_id === activeSharedId) || null)
      : null;
    return {
      followPresenting: true,
      effectiveSharedSelectionId: activeSharedId,
      selectedSharedTab,
      selectedSharedLocalTab: activeSharedId ? resolvedActiveTab : null,
      showingSharedChoice: false,
      addressTab: resolvedActiveTab,
    };
  }

  const sharedSelectionId = String(sharedSelection?.shared_tab_id || "");
  const selectedSharedTab = sharedSelectionId
    ? (allShared.find((row) => row?.shared_tab_id === sharedSelectionId) || null)
    : null;
  const selectedSharedLocalTab = selectedSharedTab
    ? (liveTabs.find((t) => t?.sharedTabId === selectedSharedTab.shared_tab_id &&
        (String(selectedSharedTab.canonical_url || "").replace(/\/$/, "") === normalizedHome || t?.special !== "newtab")) || null)
    : null;
  const showingSharedChoice = !!(
    sharedChoice && !(sharedChoice.instances || []).some((row) => row?.device_id === localDeviceId)
  );
  const addressTab = activeInternalTab
    ? { url: activeInternalTab.url, navigation: null }
    : selectedSharedTab
      ? (showingSharedChoice || !selectedSharedLocalTab
          ? { url: selectedSharedTab.canonical_url || "", navigation: null }
          : selectedSharedLocalTab)
      : resolvedActiveTab;

  return {
    followPresenting: false,
    effectiveSharedSelectionId: sharedSelectionId,
    selectedSharedTab,
    selectedSharedLocalTab,
    showingSharedChoice,
    addressTab,
  };
}

export function acceptSharedTabSelection(current, incoming) {
  const old = current && typeof current === 'object' ? current : { shared_tab_id: '', revision: 0 };
  const next = incoming && typeof incoming === 'object' ? incoming : null;
  if (!next) return old;
  const oldRevision = Number(old.revision || 0);
  const nextRevision = Number(next.revision || 0);
  return nextRevision > oldRevision
    // The server normalizes a deleted active identity to an empty selection.
    // Older list snapshots can legitimately carry the same revision here, so
    // do not leave a deleted chip selected until another user click happens.
    || (nextRevision === oldRevision && (next.shared_tab_id === old.shared_tab_id || !next.shared_tab_id))
    ? next : old;
}
