import { acceptSharedTabSelection } from "../components/sharedTabLogic.mjs";

/**
 * Pure presentation-switch routing and cloud selection reconciliation for CoBrowser.
 *
 * Security & transport boundary:
 *   - ONLY local presentation switching of an already-open local entity
 *     (`tab.activate`) or a local device-neutral default page (`sharedtab.default`)
 *     may take the trusted local Electron IPC fast path when targeting this device.
 *   - Remote devices ALWAYS stay on the server relay.
 *   - Navigation, opening missing entities (`tab.new`, `/shared_tabs/instances/open`),
 *     closing, and all other commands NEVER enter this fast path.
 */
export const LOCAL_PRESENTATION_SWITCH_COMMANDS = Object.freeze(["tab.activate", "sharedtab.default"]);
const LOCAL_PRESENTATION_SWITCH_SET = new Set(LOCAL_PRESENTATION_SWITCH_COMMANDS);

export const SHARED_SELECTION_TIMEOUT_MS = 8000;
export const SHARED_SELECTION_MAX_CONFLICT_RETRIES = 3;
export const SHARED_RESTORE_TIMEOUT_MS = 12000;

export function dispatchCobrowserPresentationSwitch({
  browser,
  conversationId,
  localDeviceId,
  targetDeviceId,
  command,
  args = {},
  relay,
}) {
  if (!LOCAL_PRESENTATION_SWITCH_SET.has(command)) {
    throw new Error(`cobrowserTabSwitch only supports presentation switch commands, got: ${command}`);
  }
  const localId = String(localDeviceId || "").trim();
  const targetId = String(targetDeviceId || "").trim();
  if (targetId && localId && targetId === localId && typeof browser?.command === "function") {
    return browser.command(command, args, conversationId);
  }
  if (typeof relay !== "function") {
    return Promise.resolve({ ok: false, error: "relay_unavailable" });
  }
  return relay(command, args);
}

/**
 * Resolve which shared selection the UI should present right now.
 * A local user click (`pendingSelection`) takes immediate visual precedence over
 * the last confirmed cloud selection so rapid clicks and weak networks never
 * stall or snap back; cloud sync reconciles asynchronously in the background.
 */
export function resolveDisplaySharedSelection(serverSelection, pendingSelection) {
  const server = serverSelection && typeof serverSelection === "object"
    ? { shared_tab_id: String(serverSelection.shared_tab_id || ""), revision: Number(serverSelection.revision || 0) }
    : { shared_tab_id: "", revision: 0 };
  if (pendingSelection && typeof pendingSelection === "object") {
    return {
      shared_tab_id: String(pendingSelection.shared_tab_id || ""),
      revision: server.revision,
      optimistic: true,
      intentId: Number(pendingSelection.intentId || 0),
      syncStatus: pendingSelection.status === "failed" ? "failed" : "syncing",
    };
  }
  return server;
}

/**
 * Create a new local pending selection intent while recording exact CAS
 * submission tuples `{ sharedTabId, baseRevision }` sent during the current
 * click burst. Because server CAS strictly advances `baseRevision -> baseRevision + 1`,
 * an incoming event matches our own in-flight burst iff it matches one of those
 * exact tuples; any other higher revision is provably a newer peer/other-device choice.
 */
export function beginPendingSharedSelection({
  previousPending = null,
  serverSelection = null,
  sharedTabId = "",
  intentId = 0,
  convEpoch = 0,
  submittedBaseRevision = null,
}) {
  const targetId = String(sharedTabId || "");
  const serverRev = Number(serverSelection?.revision || 0);
  const effectiveBaseRev = submittedBaseRevision != null ? Number(submittedBaseRevision) : serverRev;
  const prevSubmitted = Array.isArray(previousPending?.submitted) ? previousPending.submitted : [];
  const nextSubmitted = recordSubmittedSelection(prevSubmitted, {
    sharedTabId: targetId,
    baseRevision: effectiveBaseRev,
  });
  const baseRevision = previousPending?.status === "syncing"
    ? Math.max(Number(previousPending.baseRevision || 0), serverRev)
    : serverRev;
  return {
    shared_tab_id: targetId,
    intentId: Number(intentId || 0),
    convEpoch: Number(convEpoch || 0),
    baseRevision,
    status: "syncing",
    submitted: nextSubmitted,
  };
}

/**
 * Record an additional CAS attempt (e.g. a 409 rebase retry) into a pending
 * selection's submission history so its eventual SSE/HTTP echo is recognized
 * as belonging to this local click burst.
 */
export function recordSubmittedSelection(submitted = [], { sharedTabId = "", baseRevision = 0 } = {}) {
  const list = Array.isArray(submitted) ? submitted.slice() : [];
  const tabId = String(sharedTabId || "");
  const baseRev = Number(baseRevision || 0);
  if (!list.some((item) => item?.sharedTabId === tabId && Number(item?.baseRevision) === baseRev)) {
    list.push({ sharedTabId: tabId, baseRevision: baseRev });
  }
  return list.slice(-16);
}

/**
 * Check whether an incoming cloud selection `(shared_tab_id, revision)` can
 * be the exact CAS outcome of a local submission in `submitted`.
 */
export function matchesLocalSubmittedSelection(submitted, incoming) {
  if (!Array.isArray(submitted) || !submitted.length || !incoming || typeof incoming !== "object") return false;
  const tabId = String(incoming.shared_tab_id || "");
  const rev = Number(incoming.revision || 0);
  return submitted.some((item) => item?.sharedTabId === tabId && Number(item?.baseRevision || 0) + 1 === rev);
}

/**
 * Reconcile an incoming cloud selection (from SSE, GET poll, native broadcast,
 * or reconnect snapshot) with the current confirmed serverSelection and any
 * in-flight or offline-failed local pendingSelection.
 *
 * Rules (grounded strictly in CAS semantics + in-flight submission history,
 * with no hardcoded revision deltas):
 *   1. Always advance `serverSelection` monotonically via `acceptSharedTabSelection`.
 *   2. While a local click is `syncing`:
 *        - If cloud reaches the exact target at a newer revision, converge (`pendingSelection = null`).
 *        - If cloud advances to an exact CAS outcome `(tabId, baseRevision + 1)` of an
 *          earlier superseded local submission in `pendingSelection.submitted`, treat it
 *          as our own delayed echo: advance `serverSelection` (and `pendingSelection.baseRevision`)
 *          for rebasing, while keeping `pendingSelection` intact.
 *        - If cloud advances to any OTHER newer revision (not our target and not in our
 *          in-flight submission history), it is a genuinely newer peer/other-device choice:
 *          adopt `nextServer`, clear `pendingSelection`, and return `cancelInFlightLocal: true`
 *          so stale local HTTP/409 retries never overwrite the peer.
 *   3. When a previous local sync `failed` (offline/timeout):
 *        - If cloud moved past `pendingSelection.baseRevision` and does not match an echo
 *          of our own burst, respect that genuinely newer remote selection.
 *        - Otherwise on `reconnect`, signal `shouldSyncPending: true` once.
 *   4. When no local click is pending, any genuinely newer cloud revision applies normally
 *      and dismisses follow-agent presentation.
 */
export function reconcileIncomingSharedSelection({
  serverSelection,
  pendingSelection,
  incoming,
  source = "poll",
}) {
  const prevServer = serverSelection && typeof serverSelection === "object"
    ? { shared_tab_id: String(serverSelection.shared_tab_id || ""), revision: Number(serverSelection.revision || 0) }
    : { shared_tab_id: "", revision: 0 };
  const nextServer = acceptSharedTabSelection(prevServer, incoming);
  const prevRev = Number(prevServer.revision || 0);
  const nextRev = Number(nextServer.revision || 0);
  const serverAdvanced = nextRev > prevRev
    || (nextRev === prevRev && !nextServer.shared_tab_id && !!prevServer.shared_tab_id);

  if (!pendingSelection) {
    const dismissFollow = nextRev > prevRev && (source === "sse" || prevRev > 0);
    return {
      serverSelection: nextServer,
      pendingSelection: null,
      dismissFollow,
      shouldSyncPending: false,
      cancelInFlightLocal: false,
    };
  }

  if (pendingSelection.status === "syncing") {
    if (serverAdvanced && nextServer.shared_tab_id === pendingSelection.shared_tab_id) {
      return {
        serverSelection: nextServer,
        pendingSelection: null,
        dismissFollow: true,
        shouldSyncPending: false,
        cancelInFlightLocal: true,
      };
    }
    if (!serverAdvanced) {
      return {
        serverSelection: nextServer,
        pendingSelection,
        dismissFollow: false,
        shouldSyncPending: false,
        cancelInFlightLocal: false,
      };
    }
    if (matchesLocalSubmittedSelection(pendingSelection.submitted, nextServer)) {
      // Exact CAS echo of our own earlier superseded click in this burst:
      // advance serverSelection & baseRevision so the active click can rebase,
      // without letting the older echo revert the user's latest click.
      return {
        serverSelection: nextServer,
        pendingSelection: {
          ...pendingSelection,
          baseRevision: Math.max(Number(pendingSelection.baseRevision || 0), nextRev),
        },
        dismissFollow: false,
        shouldSyncPending: false,
        cancelInFlightLocal: false,
      };
    }
    if (
      source !== "sse"
      && prevServer.shared_tab_id
      && nextServer.shared_tab_id === prevServer.shared_tab_id
    ) {
      // Background list/state snapshot (`poll` / `state`) merely caught up a
      // stale revision counter on the exact previous tab the user just clicked
      // away from (e.g. title-change refresh while local POST /select is in
      // flight). Advance serverSelection/baseRevision so the in-flight select
      // cleanly 409-rebases instead of snapping B -> A. Live peer SSE events
      // (`source === "sse"`) or snapshots moving to a different tab still take
      // over immediately below.
      return {
        serverSelection: nextServer,
        pendingSelection: {
          ...pendingSelection,
          baseRevision: Math.max(Number(pendingSelection.baseRevision || 0), nextRev),
        },
        dismissFollow: false,
        shouldSyncPending: false,
        cancelInFlightLocal: false,
      };
    }
    // Newer cloud selection that is neither our target nor any in-flight local
    // CAS submission -> genuinely newer peer/other-device selection takes over,
    // and cancels stale local HTTP/409 retries so they cannot overwrite it.
    return {
      serverSelection: nextServer,
      pendingSelection: null,
      dismissFollow: true,
      shouldSyncPending: false,
      cancelInFlightLocal: true,
    };
  }

  // pendingSelection.status === "failed"
  const baseRev = Number(pendingSelection.baseRevision || 0);
  if (nextRev > baseRev) {
    if (matchesLocalSubmittedSelection(pendingSelection.submitted, nextServer)) {
      return {
        serverSelection: nextServer,
        pendingSelection: {
          ...pendingSelection,
          baseRevision: Math.max(baseRev, nextRev),
        },
        dismissFollow: false,
        shouldSyncPending: source === "reconnect",
        cancelInFlightLocal: false,
      };
    }
    // Another device/user advanced cloud selection while our offline click failed:
    // respect the newer authoritative selection.
    return {
      serverSelection: nextServer,
      pendingSelection: null,
      dismissFollow: true,
      shouldSyncPending: false,
      cancelInFlightLocal: true,
    };
  }

  if (nextServer.shared_tab_id === pendingSelection.shared_tab_id && nextRev >= baseRev && source === "reconnect") {
    return {
      serverSelection: nextServer,
      pendingSelection: null,
      dismissFollow: false,
      shouldSyncPending: false,
      cancelInFlightLocal: false,
    };
  }

  return {
    serverSelection: nextServer,
    pendingSelection,
    dismissFollow: false,
    shouldSyncPending: source === "reconnect",
    cancelInFlightLocal: false,
  };
}

/**
 * Resolve activation for an explicitly cross-device (`isCross`) viewer looking at
 * a remote executor's shared tabs. Never creates or auto-opens a local entity.
 */
export function resolveRemoteSharedSelection(shared, { isCross = false, crossDeviceId = "", tabs = [] } = {}) {
  if (!isCross || !crossDeviceId || !shared?.shared_tab_id) return null;
  const hasRemoteInstance = (shared.instances || []).some((row) => row?.device_id === crossDeviceId);
  if (!hasRemoteInstance) return null;
  const remoteLiveTab = (tabs || []).find(
    (item) => item?.sharedTabId === shared.shared_tab_id && item?.special !== "newtab",
  );
  if (remoteLiveTab) {
    return { kind: "remote-activate", deviceId: crossDeviceId, windowId: remoteLiveTab.id || remoteLiveTab.windowId };
  }
  return { kind: "remote-pending", deviceId: crossDeviceId };
}

/**
 * Single selection authority gate for legacy local tab restoration:
 * legacy `selectionRestoreTarget` may ONLY run when no shared-tab selection
 * owns presentation, follow-agent is not presenting, the current active local
 * window is not a live shared entity, and v2 shared metadata has settled.
 */
export function shouldRunLegacySelectionRestore({
  canFetchSharedTabs = false,
  sharedTabsReady = true,
  displaySharedSelectionId = "",
  selectedSharedTab = null,
  followPresenting = false,
  tabs = [],
  activeId = null,
} = {}) {
  if (canFetchSharedTabs && !sharedTabsReady) return false;
  if (followPresenting || displaySharedSelectionId || selectedSharedTab) return false;
  if (activeId && (tabs || []).some((t) => t?.id === activeId && t?.sharedTabId)) return false;
  return true;
}

/**
 * Determine whether the local native WebContentsView may be presented on screen.
 * Whenever the selected shared tab has no live local entity (hibernated/restoring
 * or waiting on capability/choice) or a sleeping legacy tab is restoring, the old
 * local WebContentsView MUST yield immediately so stale pixels never cover loading
 * or retryable error cards.
 */
export function shouldPresentLocalNativeView({
  paneActive = false,
  isCross = false,
  onScreen = false,
  showingSharedChoice = false,
  selectedSharedTab = null,
  selectedSharedLocalTab = null,
  followPresenting = false,
  legacyRestoring = false,
  activeInternalTab = null,
} = {}) {
  const sharedAwaitingLocalView = !!selectedSharedTab && !selectedSharedLocalTab && !followPresenting;
  return Boolean(
    paneActive
    && !isCross
    && onScreen
    && !showingSharedChoice
    && !sharedAwaitingLocalView
    && !legacyRestoring
    && !activeInternalTab,
  );
}

/**
 * Per-window remote relay frame gate (JPEG & VP9).
 *
 * Resets monotonic `drawnSeq` whenever the remote active window (`windowId`) changes
 * so a newly activated tab whose server-side `st.seq` starts at 1 is never dropped
 * behind the previous tab's higher sequence number. Also rejects frames belonging to
 * an outdated window while an explicit remote tab switch is in flight.
 */
export function createRemoteFrameGate() {
  let currentWindowId = "";
  let drawnSeq = 0;
  let expectedWindowId = "";
  let expectedSharedTabId = "";

  return {
    beginSwitch({ windowId = "", sharedTabId = "" } = {}) {
      expectedWindowId = String(windowId || "");
      expectedSharedTabId = String(sharedTabId || "");
      currentWindowId = "";
      drawnSeq = 0;
    },
    clearExpected() {
      expectedWindowId = "";
      expectedSharedTabId = "";
    },
    get expectedWindowId() {
      return expectedWindowId;
    },
    get currentWindowId() {
      return currentWindowId;
    },
    get drawnSeq() {
      return drawnSeq;
    },
    evaluateFrame({ windowId = "", sharedTabId = "", seq = 0, codec = "jpeg", hasPixels = true } = {}) {
      const wid = String(windowId || "");
      const stid = String(sharedTabId || "");
      if (expectedWindowId && wid && wid !== expectedWindowId) {
        return { accept: false, windowChanged: false, staleTarget: true, staleSeq: false };
      }
      if (!expectedWindowId && expectedSharedTabId && stid && stid !== expectedSharedTabId) {
        return { accept: false, windowChanged: false, staleTarget: true, staleSeq: false };
      }
      if ((expectedWindowId && wid === expectedWindowId) || (expectedSharedTabId && stid === expectedSharedTabId)) {
        expectedWindowId = "";
        expectedSharedTabId = "";
      }
      const windowChanged = Boolean(wid && wid !== currentWindowId);
      if (windowChanged) {
        currentWindowId = wid;
        drawnSeq = 0;
      }
      if (codec !== "vp9" && hasPixels) {
        const numericSeq = Number(seq) || 0;
        if (numericSeq < drawnSeq) {
          return { accept: false, windowChanged, staleTarget: false, staleSeq: true };
        }
        drawnSeq = numericSeq;
      }
      return { accept: true, windowChanged, staleTarget: false, staleSeq: false };
    },
    reset() {
      currentWindowId = "";
      drawnSeq = 0;
      expectedWindowId = "";
      expectedSharedTabId = "";
    },
  };
}

/**
 * Guard remote canvas pointer/keyboard dispatch so stale inputs cannot leak into
 * the previous or newly switching remote tab before its verified frame arrives.
 */
export function canDispatchRemoteCanvasInput({
  remoteDefaultPage = false,
  pendingFocus = null,
  activeId = null,
  frameWindowId = "",
  switching = false,
} = {}) {
  if (remoteDefaultPage || pendingFocus || switching || !activeId) return false;
  if (!frameWindowId || String(frameWindowId) !== String(activeId)) return false;
  return true;
}
