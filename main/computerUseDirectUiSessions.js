"use strict";

const crypto = require("node:crypto");

const MAX_OWNER_FIELD_LEN = 128;
const MAX_CANCELLED_TASK_IDS_PER_SESSION = 64;
const MAX_ACTIVE_SESSIONS = 32;
const MAX_INVALIDATED_BINDING_REASONS = 64;

function normalizeOwnerString(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s || s.length > MAX_OWNER_FIELD_LEN) return "";
  if (/[\r\n\0]/.test(s)) return "";
  return s;
}

/**
 * Strictly parse authenticated top-level session owner metadata.
 * NEVER accepts partial or missing account_id/conversation_id as an independent session owner.
 */
function normalizeTrustedSessionOwner(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const accountId = normalizeOwnerString(raw.account_id);
  const conversationId = normalizeOwnerString(raw.conversation_id);
  if (!accountId || !conversationId) return null;
  return Object.freeze({
    account_id: accountId,
    conversation_id: conversationId,
    session_key: `${accountId}\0${conversationId}`,
  });
}

function sameSessionOwner(a, b) {
  return Boolean(a && b && a.account_id === b.account_id && a.conversation_id === b.conversation_id);
}

function parsePositiveSafeWindowId(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: 0 };
  if (typeof raw === "boolean") return { ok: false, value: 0 };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, value: 0 };
  return { ok: true, value: n };
}

function normalizePinnedWindowTarget(rawTarget, platform) {
  if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
    return { ok: false, errorCode: "missing_target_identity", error: "Pinned target window object is required." };
  }
  const pid = Number(rawTarget.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, errorCode: "missing_target_identity", error: "Pinned target requires a positive integer pid." };
  }
  const windowTitle = typeof rawTarget.window_title === "string" ? rawTarget.window_title.trim().slice(0, 256) : "";
  const windowIdentifier = typeof rawTarget.window_identifier === "string" ? rawTarget.window_identifier.trim().slice(0, 256) : "";

  const hwndParsed = parsePositiveSafeWindowId(rawTarget.window_native_handle);
  if (!hwndParsed.ok) {
    return { ok: false, errorCode: "invalid_target_identity", error: "window_native_handle must be a positive safe integer." };
  }
  const winNumRaw = rawTarget.window_number !== undefined ? rawTarget.window_number : rawTarget.window_id;
  const winNumParsed = parsePositiveSafeWindowId(winNumRaw);
  if (!winNumParsed.ok) {
    return { ok: false, errorCode: "invalid_target_identity", error: "window_number/window_id must be a positive safe integer." };
  }
  const windowNativeHandle = hwndParsed.value;
  const windowNumber = winNumParsed.value;
  if (windowNativeHandle > 0 && windowNumber > 0 && windowNativeHandle !== windowNumber) {
    return {
      ok: false,
      errorCode: "invalid_target_identity",
      error: "Conflicting window_native_handle and window_number/window_id.",
    };
  }
  const stableWindowId = platform === "win32"
    ? (windowNativeHandle || windowNumber)
    : (windowNumber || windowNativeHandle);

  if (platform === "darwin" && !windowTitle && !windowIdentifier) {
    return {
      ok: false,
      errorCode: "missing_target_identity",
      error: "macOS pinned target requires window_title or window_identifier (plus optional CGWindowID window_number).",
    };
  }
  if (platform === "win32" && !windowTitle && !windowIdentifier && windowNativeHandle === 0) {
    return {
      ok: false,
      errorCode: "missing_target_identity",
      error: "Windows pinned target requires window_title, window_identifier, or window_native_handle.",
    };
  }

  let allowedElementIdentifiers = null;
  if (Array.isArray(rawTarget.allowed_element_identifiers)) {
    const cleaned = rawTarget.allowed_element_identifiers
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim().slice(0, 256));
    if (cleaned.length === 0) {
      return { ok: false, errorCode: "invalid_target_identity", error: "allowed_element_identifiers must be non-empty when provided." };
    }
    allowedElementIdentifiers = Object.freeze([...new Set(cleaned)]);
  }

  let allowedElementTitles = null;
  if (Array.isArray(rawTarget.allowed_element_titles)) {
    const cleaned = rawTarget.allowed_element_titles
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim().slice(0, 256));
    if (cleaned.length === 0) {
      return { ok: false, errorCode: "invalid_target_identity", error: "allowed_element_titles must be non-empty when provided." };
    }
    allowedElementTitles = Object.freeze([...new Set(cleaned)]);
  }

  const anchorParts = [];
  if (stableWindowId > 0) anchorParts.push(`wid_num:${stableWindowId}`);
  if (windowIdentifier) anchorParts.push(`wid:${windowIdentifier}`);
  if (windowTitle) anchorParts.push(`wtitle:${windowTitle}`);
  const canonicalTargetKey = `pid:${pid}|${anchorParts.join("|")}`;

  return {
    ok: true,
    pinned: Object.freeze({
      pid,
      window_title: windowTitle,
      window_identifier: windowIdentifier,
      window_native_handle: windowNativeHandle,
      window_number: windowNumber,
      window_id: stableWindowId,
      display_id: rawTarget.display_id != null ? String(rawTarget.display_id).trim() : "",
      allowed_element_identifiers: allowedElementIdentifiers,
      allowed_element_titles: allowedElementTitles,
      canonical_target_key: canonicalTargetKey,
    }),
  };
}

function targetsPotentiallyOverlap(a, b) {
  if (!a || !b) return false;
  if (a.canonical_target_key === b.canonical_target_key) return true;
  if (a.window_id > 0 && b.window_id > 0 && a.window_id === b.window_id) {
    return true;
  }
  if (a.pid !== b.pid) return false;
  // Same PID with matching explicit window_identifier MUST ALWAYS conflict (even if window_title changed!).
  if (a.window_identifier && b.window_identifier && a.window_identifier === b.window_identifier) {
    return true;
  }
  // Same PID: conservatively assume conflict UNLESS BOTH sides carry provably distinct positive OS window_ids
  // (Windows HWND or macOS CGWindowID/windowNumber). Title-only differences never bypass same-PID conflict!
  if (a.window_id > 0 && b.window_id > 0 && a.window_id !== b.window_id) {
    return false;
  }
  return true;
}

/**
 * Window-level human collision check:
 * - "unknown": observed window PID is missing/invalid -> fail-closed!
 * - "distinct": different PID, OR same PID with BOTH sides holding provably distinct positive OS window_ids
 *   (Windows HWND or macOS CGWindowID/windowNumber)!
 * - "same_window": same PID AND matching positive window_id -> human_window_priority!
 * - "ambiguous_same_pid": same PID but either side lacks positive window_id -> conservative fail-closed!
 */
function classifyHumanWindowCollision(pinnedTarget, observedWin) {
  if (!pinnedTarget || !observedWin || typeof observedWin !== "object") {
    return "unknown";
  }
  if (observedWin.valid === false || observedWin.ambiguous === true) {
    return "unknown";
  }
  if (observedWin.onEmptyDesktop === true) {
    return "distinct";
  }
  const obsPid = Number(observedWin.pid);
  if (!Number.isInteger(obsPid) || obsPid <= 0) {
    return "unknown";
  }
  if (obsPid !== pinnedTarget.pid) {
    return "distinct";
  }
  const rawObsWinId = observedWin.window_id !== undefined
    ? observedWin.window_id
    : (observedWin.windowId !== undefined ? observedWin.windowId : observedWin.window_number);
  const obsWinId = Number(rawObsWinId);
  const hasObsWinId = Number.isSafeInteger(obsWinId) && obsWinId > 0;
  const hasPinnedWinId = Number.isSafeInteger(pinnedTarget.window_id) && pinnedTarget.window_id > 0;

  if (hasObsWinId && hasPinnedWinId) {
    return obsWinId === pinnedTarget.window_id ? "same_window" : "distinct";
  }
  return "ambiguous_same_pid";
}

function matchesPinnedTarget(pinned, reqTarget) {
  if (!pinned || !reqTarget || typeof reqTarget !== "object") return false;
  if (Number(reqTarget.pid) !== pinned.pid) return false;
  if (pinned.window_native_handle > 0) {
    const reqHwnd = Number(reqTarget.window_native_handle || 0);
    if (reqHwnd !== pinned.window_native_handle) return false;
  }
  if (pinned.window_number > 0) {
    const reqNum = Number(reqTarget.window_number !== undefined ? reqTarget.window_number : (reqTarget.window_id || 0));
    if (reqNum !== pinned.window_number) return false;
  }
  if (pinned.window_identifier && String(reqTarget.window_identifier || "").trim() !== pinned.window_identifier) {
    return false;
  }
  if (pinned.window_title && String(reqTarget.window_title || "").trim() !== pinned.window_title) {
    return false;
  }
  const elId = String(reqTarget.element_identifier || "").trim();
  const elTitle = String(reqTarget.element_title || "").trim();
  if (pinned.allowed_element_identifiers && (!elId || !pinned.allowed_element_identifiers.includes(elId))) {
    return false;
  }
  if (pinned.allowed_element_titles && (!elTitle || !pinned.allowed_element_titles.includes(elTitle))) {
    return false;
  }
  return true;
}

const VALID_CRITICAL_SIGNAL_KINDS = new Set(["mouse_button", "mouse_scroll", "keyboard", "modifier_flags"]);
const POINTER_SIGNAL_KINDS = new Set(["mouse_button", "mouse_scroll"]);
const KEYBOARD_SIGNAL_KINDS = new Set(["keyboard", "modifier_flags"]);

function backendSupportsConcurrentDirectUi(backend) {
  return Boolean(
    backend &&
    (typeof backend.setScopedCheckboxState === "function" || typeof backend.performScopedAxAction === "function") &&
    typeof backend.cancelScopedDirectUi === "function" &&
    typeof backend.drainTakeoverSignals === "function" &&
    (typeof backend.supportsConcurrentDirectUi !== "function" || backend.supportsConcurrentDirectUi() === true),
  );
}

function isValidObservedWindow(win, requireValidFlag = false, allowEmptyDesktop = false) {
  if (!win || typeof win !== "object" || Array.isArray(win)) return false;
  if (requireValidFlag ? win.valid !== true : win.valid === false) return false;
  if (win.ambiguous === true) return false;
  if (allowEmptyDesktop && win.onEmptyDesktop === true) return true;
  const pid = Number(win.pid);
  return Number.isInteger(pid) && pid > 0;
}

function createDirectUiSessionManager(deps = {}) {
  const {
    platform = process.platform,
    sessionNonce = crypto.randomBytes(4).toString("hex"),
    multiSessionDirectUiEnabled = false,
    windowDirectUiEnabled = false,
    isEnabled = () => false,
    isDestroyed = () => false,
    isSharedV2Active = () => false,
    isExclusiveDirectUiBusy = () => false,
    getBackend = () => null,
    getBackendStatus = () => null,
    getBackendStatusAsync = (opts) => Promise.resolve(getBackendStatus(opts)),
    readMonotonicClockInternal = () => ({ ok: false, errorCode: "monotonic_clock_unavailable" }),
    normalizeSetCheckboxArgs,
    normalizeDirectCheckboxBackendResult,
    normalizeWindowActionArgs,
    makeInvalidPointerObservation,
    mapControllerErrorCodeToPointerReason,
    resolveTargetDisplay = () => null,
    ensureHudStopReady = null,
    onScopedOpStart = () => {},
    onScopedOpFinish = () => {},
    onScopedOpUncertain = () => {},
    onScopedBindingPreempted = () => {},
    onWindowPointerUpdate = null,
    onWindowPointerClear = null,
    onWindowFrameUpdate = null,
    onWindowFrameClear = null,
    isBindingVisuallyActive = () => true,
    onLastScopedOpPreempted = () => {},
    humanReleaseIdleMs = 1500,
    defaultPostActionObserveAfterMs = 500,
    now = () => Date.now(),
  } = deps;
  const effectiveHumanReleaseIdleMs = Math.max(20, Math.min(10000, Math.round(Number(humanReleaseIdleMs) || 1500)));
  const effectiveDefaultPostActionObserveAfterMs = Number.isFinite(Number(defaultPostActionObserveAfterMs))
    ? Math.max(0, Math.min(5000, Math.round(Number(defaultPostActionObserveAfterMs))))
    : 500;

  const sessionsByBindingId = new Map(); // bindingId -> sessionRecord
  const invalidatedBindingReasons = new Map(); // recent bindingId -> reason (bounded)
  const activeOpsByOpId = new Map(); // operationId -> opRecord
  const activeObserveOps = new Map(); // observeId -> { bindingId, sessionKey, taskId, abort(reason) }
  const drainingByTargetKey = new Map(); // canonicalTargetKey -> opRecord (kept until native promise actually settles!)
  let globalEmergencySeq = 0;
  let watchActive = false;
  let watchLifecycleGen = 0;
  let watchActivatedClock = null; // { clock_source, now_ns } from native readMonotonicClockInternal ONLY
  let takeoverCursor = null; // { monitorGen: number, seq: number }
  let drainChain = Promise.resolve();
  let pendingPhysicalDrain = false;
  let activePhysicalDrainLoop = null;

  function hasActiveProductBindings() {
    for (const sess of sessionsByBindingId.values()) {
      if (!sess.disposed && sess.kind === "product_window") return true;
    }
    return false;
  }

  function isInternalAcceptanceOp(op) {
    if (!op) return false;
    const sess = sessionsByBindingId.get(op.bindingId);
    return !sess || sess.kind !== "product_window";
  }

  function hasActiveInternalAcceptanceOps() {
    for (const op of activeOpsByOpId.values()) {
      if (!op.cancelled && !op.settled && isInternalAcceptanceOp(op)) return true;
    }
    return false;
  }

  function isHumanTakeoverCode(code) {
    return code === "human_window_priority" || code === "human_keyboard_conservative_pause";
  }

  function notifyHumanReleaseWaiters(sess, eventType, payload = null) {
    if (!sess || !sess.humanReleaseWaiters || sess.humanReleaseWaiters.size === 0) return;
    const list = [...sess.humanReleaseWaiters];
    for (const waiter of list) {
      try {
        if (eventType === "human_input") {
          waiter.onHumanInput?.(payload);
        } else if (eventType === "abort") {
          waiter.onAbort?.(payload || "cancelled");
        }
      } catch (_e) {
        /* ignore */
      }
    }
  }

  function pushProductWindowFrameState(sess, { phaseOverride = null, actionNameOverride = undefined } = {}) {
    if (!sess || sess.disposed || sess.kind !== "product_window") return null;
    if (!isEnabled() || isDestroyed() || typeof onWindowFrameUpdate !== "function") return null;
    const nextPhase = phaseOverride || (sess.humanControlState === "paused_for_human" ? "paused" : (sess.activeVisualPhase || "bound"));
    const nextAction = actionNameOverride !== undefined ? actionNameOverride : (nextPhase === "paused" ? null : sess.activeActionName);
    try {
      return onWindowFrameUpdate(sess.bindingId, {
        bounds: sess.bounds,
        phase: nextPhase,
        actionName: nextAction,
        collaborationActive: sess.humanControlState === "collaborating",
        visibleOnScreen: sess.lastVisibleOnScreen !== false,
        visibilityReason: sess.lastVisibilityReason || "visible",
        occluderRects: Array.isArray(sess.lastOccluderRects) ? sess.lastOccluderRects : [],
        visibleEdgeSegments: Array.isArray(sess.lastVisibleEdgeSegments) ? sess.lastVisibleEdgeSegments : null,
        glowEdgeSegments: Array.isArray(sess.lastGlowEdgeSegments) ? sess.lastGlowEdgeSegments : null,
        displayId: sess.pinnedTarget.display_id || "",
      });
    } catch (_e) {
      return null;
    }
  }

  function recordHumanPhysicalInputOnBinding(sess, reason, {
    dispatched = false,
    actionName = null,
    operationId = null,
    bumpFrame = true,
  } = {}) {
    if (!sess || sess.disposed || sess.kind !== "product_window") return null;
    const ts = now();
    sess.lastHumanPhysicalMs = ts;
    sess.humanYieldUntilMs = ts + effectiveHumanReleaseIdleMs;
    if (bumpFrame) {
      sess.frameSeq += 1;
      sess.elementRefs?.clear?.();
    }
    if (dispatched) {
      sess.lastInterruptedDispatched = true;
    }
    notifyHumanReleaseWaiters(sess, "human_input", ts);

    if (typeof onWindowPointerClear === "function") {
      try {
        onWindowPointerClear(sess.bindingId, { releaseSlot: false });
      } catch (_e) {
        /* ignore */
      }
    }

    const hasInFlightForSess = [...activeOpsByOpId.values()].some(
      (op) => !op.cancelled && !op.settled && op.bindingId === sess.bindingId,
    );
    const isActiveForTakeover = Boolean(
      hasInFlightForSess ||
      sess.humanControlState === "paused_for_human" ||
      isBindingVisuallyActive(sess.bindingId),
    );

    if (sess.humanControlState === "collaborating") {
      // Collaboration authorized for this binding: yield immediately without downgrading to paused_for_human
      // or re-asking the user! Only keep/update the collaborating border when this round is actively using
      // Computer Use on this binding (never resurrect a blue border after the round has finished).
      if (sess.activeVisualPhase === "operating" || sess.activeVisualPhase === "observing") {
        sess.activeVisualPhase = "bound";
        sess.activeActionName = null;
      }
      if (!isActiveForTakeover) {
        return null;
      }
      return pushProductWindowFrameState(sess, { phaseOverride: "bound", actionNameOverride: null });
    }

    if (!isActiveForTakeover) {
      // Binding is idle (bound before first observe/action, or prior round already finished and cleared its border):
      // record human activity & bump frameSeq for freshness without flashing an "AI paused" yellow bar.
      return null;
    }

    sess.humanControlState = "paused_for_human";
    sess.activeVisualPhase = "paused";
    sess.activeActionName = null;
    sess.pausedInfo = Object.freeze({
      reason: String(reason || "human_window_priority"),
      at_ms: ts,
      dispatched: Boolean(dispatched || sess.pausedInfo?.dispatched),
      action_name: actionName || sess.pausedInfo?.action_name || null,
      operation_id: operationId || sess.pausedInfo?.operation_id || null,
    });
    return pushProductWindowFrameState(sess, { phaseOverride: "paused", actionNameOverride: null });
  }

  function makeSessionFrameGeneration(sess) {
    return `${sessionNonce}:${sess.bindingId}:${sess.frameSeq}`;
  }

  function rememberInvalidatedBinding(bindingId, reason) {
    invalidatedBindingReasons.set(bindingId, String(reason || "invalidated"));
    while (invalidatedBindingReasons.size > MAX_INVALIDATED_BINDING_REASONS) {
      const oldest = invalidatedBindingReasons.keys().next().value;
      if (oldest === undefined) break;
      invalidatedBindingReasons.delete(oldest);
    }
  }

  function rememberCancelledTask(sess, taskId) {
    const tid = String(taskId || "").trim();
    if (!tid) return;
    sess.cancelledTaskIds.add(tid);
    while (sess.cancelledTaskIds.size > MAX_CANCELLED_TASK_IDS_PER_SESSION) {
      const oldest = sess.cancelledTaskIds.values().next().value;
      if (oldest === undefined) break;
      sess.cancelledTaskIds.delete(oldest);
    }
  }

  function makePreReject(code, error, parsed = null, pointerReason = null, diagnosticStage = null) {
    const reason = pointerReason || (typeof mapControllerErrorCodeToPointerReason === "function"
      ? mapControllerErrorCodeToPointerReason(code)
      : "window_incomplete");
    const safeStage = (typeof diagnosticStage === "string" && /^[a-z0-9_]{1,64}$/.test(diagnosticStage))
      ? diagnosticStage
      : null;
    return {
      ok: false,
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      actual_checked: null,
      ...(parsed ? { expected_checked: parsed.expected_checked, target_checked: parsed.target_checked } : {}),
      ...(safeStage ? { diagnostic_stage: safeStage } : {}),
      outcome_state: "rejected_before_dispatch",
      side_effect_possible: false,
      retry_safe: true,
      pointerObservation: makeInvalidPointerObservation([reason]),
    };
  }

  function bindTrustedDirectUiSession(spec = {}) {
    if (!multiSessionDirectUiEnabled) {
      return {
        ok: false,
        errorCode: "multi_session_direct_ui_disabled",
        error: "Multi-session Direct-UI path is disabled by default.",
      };
    }
    if (isDestroyed()) {
      return { ok: false, errorCode: "controller_destroyed", error: "Computer Use controller has been destroyed." };
    }
    if (!isEnabled()) {
      return {
        ok: false,
        errorCode: "computer_use_not_enabled",
        error: "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。",
      };
    }
    const owner = normalizeTrustedSessionOwner(spec.sessionOwner);
    if (!owner) {
      return {
        ok: false,
        errorCode: "session_owner_required",
        error: "Independent Direct-UI binding requires authenticated account_id and conversation_id.",
      };
    }
    const normTarget = normalizePinnedWindowTarget(spec.target, platform);
    if (!normTarget.ok) return normTarget;

    if (sessionsByBindingId.size >= MAX_ACTIVE_SESSIONS) {
      return {
        ok: false,
        errorCode: "session_limit_reached",
        error: "Maximum active Direct-UI window bindings reached.",
      };
    }

    // Reject overlapping target bindings held by another conversation (never leak the other owner's IDs!)
    for (const existing of sessionsByBindingId.values()) {
      if (existing.disposed) continue;
      if (targetsPotentiallyOverlap(existing.pinnedTarget, normTarget.pinned)) {
        if (!sameSessionOwner(existing.owner, owner)) {
          return {
            ok: false,
            errorCode: "target_window_conflict",
            error: "Target window is already exclusively bound by another active session.",
          };
        }
        return {
          ok: false,
          errorCode: "target_window_already_bound",
          error: "This session already holds an active binding for the same target window.",
        };
      }
    }

    // Also reject binding a target that still has an undrained op from a previous binding
    for (const draining of drainingByTargetKey.values()) {
      if (targetsPotentiallyOverlap(draining.pinnedTarget, normTarget.pinned)) {
        return {
          ok: false,
          errorCode: "control_busy",
          error: "Previous Direct-UI operation on this target window has not yet drained.",
        };
      }
    }

    const bindingId = crypto.randomBytes(8).toString("hex");
    const sess = {
      bindingId,
      owner,
      pinnedTarget: normTarget.pinned,
      frameSeq: 1,
      cancelSeq: 0,
      cancelledTaskIds: new Set(),
      pointerState: {
        last_element_identifier: null,
        last_element_title: null,
        last_verified_checked: null,
        updated_at: null,
      },
      disposed: false,
      createdAt: now(),
    };
    sessionsByBindingId.set(bindingId, sess);

    return {
      ok: true,
      binding_id: bindingId,
      session_frame_generation: makeSessionFrameGeneration(sess),
      target_key: sess.pinnedTarget.canonical_target_key,
    };
  }

  function resolveAuthorizedSession(bindingId, rawOwner) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) {
      return { ok: false, errorCode: "missing_binding_id", error: "Trusted binding_id is required." };
    }
    const owner = normalizeTrustedSessionOwner(rawOwner);
    if (!owner) {
      return {
        ok: false,
        errorCode: "session_owner_required",
        error: "Authenticated account_id and conversation_id are required.",
      };
    }
    const sess = sessionsByBindingId.get(bid);
    if (!sess || sess.disposed) {
      if (invalidatedBindingReasons.has(bid)) {
        return {
          ok: false,
          errorCode: "session_binding_invalidated",
          error: `Target window binding was invalidated (${invalidatedBindingReasons.get(bid)}); re-bind explicitly after recovery.`,
        };
      }
      return { ok: false, errorCode: "session_binding_not_found", error: "Target window binding is not active." };
    }
    if (!sameSessionOwner(sess.owner, owner)) {
      return {
        ok: false,
        errorCode: "session_owner_mismatch",
        error: "Session owner does not match the active target window binding.",
      };
    }
    return { ok: true, session: sess };
  }

  function readNativeMonotonicSample() {
    try {
      const res = readMonotonicClockInternal();
      if (
        res &&
        res.ok === true &&
        typeof res.clockSource === "string" &&
        typeof res.nowNs === "string" &&
        /^[0-9]{1,20}$/.test(res.nowNs)
      ) {
        return { clock_source: res.clockSource, now_ns: res.nowNs };
      }
    } catch (_e) {
      /* fail closed */
    }
    return null;
  }

  function wakeOpAbortWaiters(op) {
    if (!op || !op.abortWaiters || op.abortWaiters.size === 0) return;
    const list = [...op.abortWaiters];
    op.abortWaiters.clear();
    for (const fn of list) {
      try {
        fn();
      } catch (_e) {
        /* ignore */
      }
    }
  }

  async function cancelScopedOp(op, reason, takeoverEvidence = null, diagnosticStage = null) {
    if (!op) return;
    if (takeoverEvidence && !op.takeoverEvidence) {
      op.takeoverEvidence = Object.freeze({ ...takeoverEvidence });
    }
    if (diagnosticStage && !op.cancelDiagnosticStage) {
      op.cancelDiagnosticStage = diagnosticStage;
    }
    if (op.cancelSent) {
      wakeOpAbortWaiters(op);
      return;
    }
    op.cancelled = true;
    op.cancelReason = reason;
    op.cancelSent = true;
    wakeOpAbortWaiters(op);
    const backend = getBackend();
    if (typeof backend?.cancelScopedDirectUi === "function") {
      try {
        await backend.cancelScopedDirectUi(op.operationId, reason);
      } catch (_e) {
        /* ignore */
      }
    }
  }

  async function cancelScopedDirectUiSession({ sessionOwner, bindingId = "", taskId = "", reason = "cancelled" } = {}) {
    const owner = normalizeTrustedSessionOwner(sessionOwner);
    if (!owner) {
      return { ok: false, errorCode: "session_owner_required", cancelled_count: 0 };
    }
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    const tid = String(taskId || "").trim();
    const matchedSessions = [];
    for (const sess of sessionsByBindingId.values()) {
      if (sess.disposed) continue;
      if (!sameSessionOwner(sess.owner, owner)) continue;
      if (bid && sess.bindingId !== bid) continue;
      matchedSessions.push(sess);
    }
    if (matchedSessions.length === 0) {
      return { ok: true, matched: false, cancelled_count: 0, reason };
    }

    const opsToCancel = [];
    for (const sess of matchedSessions) {
      if (tid) {
        rememberCancelledTask(sess, tid);
      } else {
        sess.cancelSeq += 1;
        sess.frameSeq += 1;
        if (sess.kind === "product_window") {
          // Explicit session/run stop or cancel revokes binding-scoped collaboration immediately.
          if (sess.humanControlState === "collaborating") {
            sess.humanControlState = "active";
          }
          sess.pausedInfo = null;
          sess.lastInterruptedDispatched = false;
          if (sess.activeVisualPhase === "paused") {
            sess.activeVisualPhase = "bound";
          }
          notifyHumanReleaseWaiters(sess, "abort", reason || "cancelled");
        }
      }
      for (const op of activeOpsByOpId.values()) {
        if (op.bindingId !== sess.bindingId) continue;
        if (tid && op.taskId !== tid) continue;
        if (tid) {
          sess.frameSeq += 1;
        }
        opsToCancel.push(op);
      }
      for (const obs of [...activeObserveOps.values()]) {
        if (obs.bindingId !== sess.bindingId) continue;
        if (tid && obs.taskId !== tid) continue;
        try { obs.abort(reason || "cancelled"); } catch (_e) {}
      }
    }

    await Promise.all(opsToCancel.map((op) => cancelScopedOp(op, reason)));
    return {
      ok: true,
      matched: true,
      cancelled_count: opsToCancel.length,
      reason,
    };
  }

  async function unbindTrustedDirectUiSession({ sessionOwner, bindingId, reason = "unbound" } = {}) {
    const auth = resolveAuthorizedSession(bindingId, sessionOwner);
    if (!auth.ok) return auth;
    const sess = auth.session;
    sess.disposed = true;
    sess.cancelSeq += 1;
    sess.frameSeq += 1;
    if (sess.kind === "product_window") {
      sess.humanControlState = "revoked";
      sess.pausedInfo = null;
      notifyHumanReleaseWaiters(sess, "abort", reason || "unbound");
    }
    sessionsByBindingId.delete(sess.bindingId);
    rememberInvalidatedBinding(sess.bindingId, reason);

    const opsToCancel = [];
    for (const op of activeOpsByOpId.values()) {
      if (op.bindingId === sess.bindingId) opsToCancel.push(op);
    }
    for (const obs of [...activeObserveOps.values()]) {
      if (obs.bindingId === sess.bindingId) {
        try { obs.abort(reason || "unbound"); } catch (_e) {}
      }
    }
    await Promise.all(opsToCancel.map((op) => cancelScopedOp(op, reason)));
    if (activeOpsByOpId.size === 0 && !hasActiveProductBindings()) {
      resetTakeoverWatch(true);
    }
    return { ok: true, unbound: true, cancelled_count: opsToCancel.length };
  }

  function resetTakeoverWatch(notifyBackend = true) {
    watchLifecycleGen += 1;
    const wasActive = watchActive;
    watchActive = false;
    watchActivatedClock = null;
    takeoverCursor = null;
    pendingPhysicalDrain = false;
    if (notifyBackend && wasActive) {
      const backend = getBackend();
      if (typeof backend?.setScopedTakeoverWatch === "function") {
        try {
          void Promise.resolve(backend.setScopedTakeoverWatch(false)).catch(() => {});
        } catch (_e) {
          /* ignore */
        }
      }
    }
  }

  function enqueueSerializedDrain(fn) {
    const next = drainChain.then(fn, fn);
    drainChain = next.catch(() => {});
    return next;
  }

  /**
   * Synchronously invalidate ALL bound sessions (including idle bindings) & their frame generations,
   * and cancel all in-flight scoped Direct-UI operations (used on disable, lock-screen, disconnect,
   * listener_fault, display-changed, and destroy).
   */
  async function invalidateAllBindingsAndCancel(reason = "global_stop") {
    globalEmergencySeq += 1;
    resetTakeoverWatch(true);
    const invalidatedCount = sessionsByBindingId.size;
    for (const sess of sessionsByBindingId.values()) {
      sess.disposed = true;
      sess.cancelSeq += 1;
      sess.frameSeq += 1;
      if (sess.kind === "product_window") {
        sess.humanControlState = "revoked";
        sess.pausedInfo = null;
        notifyHumanReleaseWaiters(sess, "abort", reason || "global_stop");
      }
      rememberInvalidatedBinding(sess.bindingId, reason);
    }
    sessionsByBindingId.clear();

    const ops = [...activeOpsByOpId.values()];
    for (const obs of [...activeObserveOps.values()]) {
      try { obs.abort(reason || "global_stop"); } catch (_e) {}
    }
    await Promise.all(ops.map((op) => cancelScopedOp(op, reason)));
    return {
      ok: true,
      invalidated_bindings_count: invalidatedCount,
      cancelled_count: ops.length,
      reason,
    };
  }

  async function readLiveForegroundStrict(backend) {
    if (!backend || typeof backend.getForegroundWindow !== "function") return null;
    try {
      const fg = await backend.getForegroundWindow();
      const pid = Number(fg?.pid);
      if (!fg || !Number.isInteger(pid) || pid <= 0) return null;
      return fg;
    } catch (_e) {
      return null;
    }
  }

  function countNonCancelledActiveOps() {
    let n = 0;
    for (const op of activeOpsByOpId.values()) {
      if (!op.cancelled && !op.settled) n += 1;
    }
    return n;
  }

  async function abortAllActiveOpsFailClosed(reason, expectedLifecycleGen, diagnosticStage = null) {
    const ops = [...activeOpsByOpId.values()].filter((op) => !op.cancelled);
    await Promise.all(ops.map((op) => cancelScopedOp(op, reason, null, diagnosticStage)));
    if (
      ops.length > 0 &&
      watchLifecycleGen === expectedLifecycleGen &&
      countNonCancelledActiveOps() === 0
    ) {
      onLastScopedOpPreempted(reason);
    }
    return ops.length;
  }

  /**
   * Single serialized drain & evaluation pass over the bounded native takeover signal queue:
   * - Never relies on a single overwritable pointer coordinate or single preemptKind.
   * - Validates lifecycle generation, overflow, contiguous sequence numbers, and per-signal evidence.
   * - Evaluates EVERY unconsumed critical signal (mouse_button, mouse_scroll, keyboard, modifier_flags)
   *   against EVERY active scoped op; fails closed conservatively on overflow / unknown / inconsistent evidence.
   */
  async function runTakeoverDrainPass({
    ensureWatch = false,
    includeLiveFg = true,
    abortOpsOnFailure = true,
    drainStage = "js_live_fg",
  } = {}) {
    if ((activeOpsByOpId.size === 0 && !hasActiveProductBindings()) || isDestroyed()) {
      return { ok: true, checked: false, abortedCount: 0, remainingCount: 0, cursor: null };
    }
    const myLifecycleGen = watchLifecycleGen;
    const backend = getBackend();
    if (!backendSupportsConcurrentDirectUi(backend)) {
      const aborted = abortOpsOnFailure
        ? await abortAllActiveOpsFailClosed("independent_direct_ui_unsupported", myLifecycleGen)
        : 0;
      return {
        ok: false,
        checked: true,
        failClosed: true,
        errorCode: "independent_direct_ui_unsupported",
        abortedCount: aborted,
        remainingCount: countNonCancelledActiveOps(),
        cursor: null,
      };
    }

    const isInit = Boolean(ensureWatch && !watchActive);
    const shouldAbortOthersOnFail = Boolean(abortOpsOnFailure || !isInit);
    const prevSeq = isInit ? 0 : (takeoverCursor ? takeoverCursor.seq : -1);
    const expectedGen = isInit ? 0 : (takeoverCursor ? takeoverCursor.monitorGen : -1);
    if (!isInit && (prevSeq < 0 || expectedGen <= 0)) {
      const aborted = shouldAbortOthersOnFail
        ? await abortAllActiveOpsFailClosed("takeover_signal_evidence_inconsistent", myLifecycleGen)
        : 0;
      return {
        ok: false,
        checked: true,
        failClosed: true,
        errorCode: "takeover_signal_evidence_inconsistent",
        abortedCount: aborted,
        remainingCount: countNonCancelledActiveOps(),
        cursor: null,
      };
    }

    let drainRes;
    try {
      drainRes = await backend.drainTakeoverSignals({
        afterSeq: prevSeq,
        expectedMonitorGen: expectedGen,
        activateWatch: isInit,
      });
    } catch (_e) {
      drainRes = null;
    }

    if (watchLifecycleGen !== myLifecycleGen || isDestroyed()) {
      return {
        ok: false,
        checked: false,
        stale: true,
        errorCode: "cancelled",
        abortedCount: 0,
        remainingCount: countNonCancelledActiveOps(),
        cursor: null,
      };
    }

    const failWith = async (code, diagnosticStage = null) => {
      const aborted = shouldAbortOthersOnFail
        ? await abortAllActiveOpsFailClosed(code, myLifecycleGen, diagnosticStage)
        : 0;
      return {
        ok: false,
        checked: true,
        failClosed: true,
        errorCode: code,
        ...(diagnosticStage ? { diagnosticStage } : {}),
        abortedCount: aborted,
        remainingCount: countNonCancelledActiveOps(),
        cursor: null,
      };
    };

    if (!drainRes || typeof drainRes !== "object" || drainRes.ok !== true) {
      return failWith(drainRes?.errorCode || "takeover_signal_unavailable");
    }
    if (drainRes.overflowed === true) {
      return failWith("takeover_signal_overflow");
    }
    if (drainRes.monitorGenMismatch === true) {
      return failWith("takeover_signal_evidence_inconsistent");
    }
    const resGen = Number(drainRes.monitorGen);
    const resNextSeq = Number(drainRes.nextSeq);
    if (!Number.isSafeInteger(resGen) || resGen <= 0 || !Number.isSafeInteger(resNextSeq) || resNextSeq < 0) {
      return failWith("takeover_signal_evidence_inconsistent");
    }
    if (!Array.isArray(drainRes.signals)) {
      return failWith("takeover_signal_evidence_inconsistent");
    }

    if (isInit) {
      // Fresh watch activation: cursor starts at 0 and MUST validate & evaluate any concurrent first
      // signals returned in the activation drain (never swallow signals arriving during activation!).
      if (drainRes.signals.length !== resNextSeq) {
        return failWith("takeover_signal_evidence_inconsistent");
      }
      for (let i = 0; i < drainRes.signals.length; i += 1) {
        const sig = drainRes.signals[i];
        if (!sig || typeof sig !== "object") {
          return failWith("takeover_signal_evidence_inconsistent");
        }
        if (Number(sig.seq) !== 1 + i || Number(sig.monitorGen) !== resGen) {
          return failWith("takeover_signal_evidence_inconsistent");
        }
        if (!VALID_CRITICAL_SIGNAL_KINDS.has(sig.kind)) {
          return failWith("takeover_signal_evidence_inconsistent");
        }
      }
      watchActive = true;
      watchActivatedClock = readNativeMonotonicSample();
      takeoverCursor = { monitorGen: resGen, seq: resNextSeq };
    } else {
      if (resGen !== expectedGen || resNextSeq < prevSeq) {
        return failWith("takeover_signal_evidence_inconsistent");
      }
      const expectedCount = resNextSeq - prevSeq;
      if (drainRes.signals.length !== expectedCount) {
        return failWith("takeover_signal_evidence_inconsistent");
      }
      for (let i = 0; i < drainRes.signals.length; i += 1) {
        const sig = drainRes.signals[i];
        if (!sig || typeof sig !== "object") {
          return failWith("takeover_signal_evidence_inconsistent");
        }
        if (Number(sig.seq) !== prevSeq + 1 + i || Number(sig.monitorGen) !== expectedGen) {
          return failWith("takeover_signal_evidence_inconsistent");
        }
        if (!VALID_CRITICAL_SIGNAL_KINDS.has(sig.kind)) {
          return failWith("takeover_signal_evidence_inconsistent");
        }
      }
      takeoverCursor = { monitorGen: expectedGen, seq: resNextSeq };
    }

    const toAbortEntries = new Map(); // op -> { reason, evidence, diagnostic } (preserves chronological causality!)
    const markOpAbort = (op, reason, evidence = null, diagnostic = null) => {
      if (!op || op.cancelled || toAbortEntries.has(op)) return;
      toAbortEntries.set(op, { reason, evidence, diagnostic });
    };
    const buildSignalEvidence = (sig) => ({
      watch_active: true,
      watch_monitor_gen: Number(sig.monitorGen) || 0,
      signal_seq: Number(sig.seq) || 0,
      signal_kind: String(sig.kind || ""),
      clock_source: typeof sig.clockSource === "string" ? sig.clockSource : null,
      event_time_ns: typeof sig.eventTimeNs === "string" && /^[0-9]{1,20}$/.test(sig.eventTimeNs)
        ? sig.eventTimeNs
        : null,
    });
    const hasPositiveObsWinId = (obs) => {
      if (!obs || typeof obs !== "object") return false;
      const raw = obs.window_id !== undefined ? obs.window_id : (obs.windowId !== undefined ? obs.windowId : obs.window_number);
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0;
    };
    let conservativePauseCode = "";
    const pausedProductBindingsInPass = new Set();
    const recordBindingHumanHitOnce = (sess, reason) => {
      if (!sess || sess.disposed || sess.kind !== "product_window") return;
      if (pausedProductBindingsInPass.has(sess.bindingId)) {
        // Still refresh idle timer / waiters for subsequent signals in the same drain batch.
        const ts = now();
        sess.lastHumanPhysicalMs = ts;
        sess.humanYieldUntilMs = ts + effectiveHumanReleaseIdleMs;
        notifyHumanReleaseWaiters(sess, "human_input", ts);
        return;
      }
      pausedProductBindingsInPass.add(sess.bindingId);
      recordHumanPhysicalInputOnBinding(sess, reason, {
        dispatched: false,
        actionName: sess.activeActionName || null,
      });
    };

    for (const sig of drainRes.signals) {
      if (!sig || typeof sig !== "object" || !VALID_CRITICAL_SIGNAL_KINDS.has(sig.kind)) {
        return failWith("takeover_signal_evidence_inconsistent");
      }
      const sigEv = buildSignalEvidence(sig);
      const isPointerSig = POINTER_SIGNAL_KINDS.has(sig.kind);
      const isKeyboardSig = KEYBOARD_SIGNAL_KINDS.has(sig.kind);
      if (isKeyboardSig) {
        // Distinguish:
        // 1. Proven event-time keyboard target (Windows / eventTimeTargetProven=true)
        // 2. macOS stable atomic focus across keystroke (keyboardFocusStable=true & valid fgWindow) ->
        //    for product_window, accurately attribute to fgWindow so typing in Flops chat / another app /
        //    sibling window of same PID NEVER falsely pauses THIS bound window!
        //    (Internal dual-checkbox acceptance keeps strict Audit 34/35 conservative pause when eventTimeTargetProven!=true.)
        // 3. Truly uncertain keyboard (focus switched mid-keystroke or fg unavailable) ->
        //    conservatively abort active ops (safe yield), WITHOUT falsely turning an idle bound window
        //    yellow if resolved fgWindow is provably a distinct app/window!
        const hasStableProductFg = Boolean(sig.keyboardFocusStable === true && isValidObservedWindow(sig.fgWindow, true));
        if (sig.eventTimeTargetProven !== true) {
          const hasAnyUncertainOp = [...activeOpsByOpId.values()].some((op) => (
            !op.cancelled && (isInternalAcceptanceOp(op) || !hasStableProductFg)
          ));
          if (hasAnyUncertainOp) {
            conservativePauseCode = "human_keyboard_conservative_pause";
          }
          for (const op of activeOpsByOpId.values()) {
            if (op.cancelled) continue;
            const opSess = sessionsByBindingId.get(op.bindingId);
            const isProduct = Boolean(opSess && opSess.kind === "product_window");
            if (isProduct && hasStableProductFg) {
              const fgCol = classifyHumanWindowCollision(op.pinnedTarget, sig.fgWindow);
              if (fgCol === "same_window" || fgCol === "ambiguous_same_pid" || fgCol === "unknown") {
                recordBindingHumanHitOnce(opSess, "human_window_priority");
                markOpAbort(op, "human_window_priority", sigEv, {
                  stage: "js_signal_keyboard_stable_fg",
                  trigger_source: "physical_keyboard",
                  collision: fgCol,
                  signal_kind: String(sig.kind || ""),
                  target_is_frontmost_pid: Number(sig.fgWindow?.pid) === op.pinnedTarget.pid,
                  fg_window_id_known: hasPositiveObsWinId(sig.fgWindow),
                });
              }
              continue;
            }
            // Truly uncertain keyboard (or internal_acceptance): abort active op conservatively,
            // and ONLY transition product_window binding to paused_for_human if resolved fgWindow is NOT provably distinct!
            if (isProduct) {
              const resolvedFgCol = isValidObservedWindow(sig.fgWindow, false)
                ? classifyHumanWindowCollision(op.pinnedTarget, sig.fgWindow)
                : "unknown";
              if (resolvedFgCol !== "distinct") {
                recordBindingHumanHitOnce(opSess, "human_keyboard_conservative_pause");
              }
            }
            markOpAbort(op, "human_keyboard_conservative_pause", sigEv, {
              stage: "js_signal_keyboard_unproven",
              trigger_source: "physical_keyboard",
              collision: "unproven_event_time_target",
              signal_kind: String(sig.kind || ""),
              target_is_frontmost_pid: null,
              fg_window_id_known: false,
            });
          }
          // Idle product bindings (no active op): ONLY pause when keyboard targets THIS bound window!
          if (isValidObservedWindow(sig.fgWindow, false)) {
            for (const sess of sessionsByBindingId.values()) {
              if (sess.disposed || sess.kind !== "product_window") continue;
              const fgCol = classifyHumanWindowCollision(sess.pinnedTarget, sig.fgWindow);
              if (fgCol === "same_window" || fgCol === "ambiguous_same_pid") {
                recordBindingHumanHitOnce(sess, "human_window_priority");
              }
            }
          }
          continue;
        }
        if (!isValidObservedWindow(sig.fgWindow, true)) {
          return failWith("foreground_window_unavailable", "js_signal_fg_keyboard");
        }
        for (const op of activeOpsByOpId.values()) {
          if (op.cancelled) continue;
          const fgCol = classifyHumanWindowCollision(op.pinnedTarget, sig.fgWindow);
          if (fgCol === "same_window" || fgCol === "ambiguous_same_pid" || fgCol === "unknown") {
            const opSess = sessionsByBindingId.get(op.bindingId);
            if (opSess && opSess.kind === "product_window") {
              recordBindingHumanHitOnce(opSess, "human_window_priority");
            }
            markOpAbort(op, "human_window_priority", sigEv, {
              stage: "js_signal_keyboard_fg",
              trigger_source: "physical_keyboard",
              collision: fgCol,
              signal_kind: String(sig.kind || ""),
              target_is_frontmost_pid: Number(sig.fgWindow?.pid) === op.pinnedTarget.pid,
              fg_window_id_known: hasPositiveObsWinId(sig.fgWindow),
            });
          }
        }
        for (const sess of sessionsByBindingId.values()) {
          if (sess.disposed || sess.kind !== "product_window") continue;
          const fgCol = classifyHumanWindowCollision(sess.pinnedTarget, sig.fgWindow);
          if (fgCol === "same_window" || fgCol === "ambiguous_same_pid") {
            recordBindingHumanHitOnce(sess, "human_window_priority");
          }
        }
        continue;
      }

      if (sig.eventTimeTargetProven === false) {
        return failWith("pointer_target_window_unknown");
      }
      if (hasActiveInternalAcceptanceOps() && !isValidObservedWindow(sig.fgWindow, false)) {
        return failWith("foreground_window_unavailable", "js_signal_fg_pointer");
      }
      if (isPointerSig && !isValidObservedWindow(sig.hitWindow, true, !hasActiveInternalAcceptanceOps())) {
        return failWith("pointer_target_window_unknown");
      }
      for (const op of activeOpsByOpId.values()) {
        if (op.cancelled) continue;
        const isAcceptance = isInternalAcceptanceOp(op);
        const hitCol = isPointerSig
          ? classifyHumanWindowCollision(op.pinnedTarget, sig.hitWindow)
          : "distinct";
        const hitTriggered = hitCol === "same_window" || hitCol === "ambiguous_same_pid" || hitCol === "unknown";
        // For product_window sessions: pointer click/scroll uses event-time hitWindow ONLY (clicking a distinct
        // window while a bound window happens to be frontmost must NOT falsely abort the bound window!).
        // Internal dual-checkbox acceptance keeps its strict hitTriggered || fgTriggered gate unchanged.
        const fgCol = (isAcceptance || !isPointerSig)
          ? classifyHumanWindowCollision(op.pinnedTarget, sig.fgWindow)
          : "distinct";
        const fgTriggered = (isAcceptance || !isPointerSig) &&
          (fgCol === "same_window" || fgCol === "ambiguous_same_pid" || fgCol === "unknown");
        if (hitTriggered || fgTriggered) {
          const opSess = sessionsByBindingId.get(op.bindingId);
          if (opSess && opSess.kind === "product_window") {
            recordBindingHumanHitOnce(opSess, "human_window_priority");
          }
          markOpAbort(op, "human_window_priority", sigEv, {
            stage: hitTriggered ? "js_signal_pointer_hit" : "js_signal_pointer_fg",
            trigger_source: hitTriggered ? "physical_pointer_hit" : "physical_pointer_foreground",
            collision: hitTriggered ? hitCol : fgCol,
            signal_kind: String(sig.kind || ""),
            target_is_frontmost_pid: Number(sig.fgWindow?.pid) === op.pinnedTarget.pid,
            fg_window_id_known: hasPositiveObsWinId(hitTriggered ? sig.hitWindow : sig.fgWindow),
          });
        }
      }
      // Also detect physical clicks/scrolls hitting idle bound product windows (pause/yield THIS binding ONLY!)
      if (isPointerSig) {
        for (const sess of sessionsByBindingId.values()) {
          if (sess.disposed || sess.kind !== "product_window") continue;
          const hitCol = classifyHumanWindowCollision(sess.pinnedTarget, sig.hitWindow);
          if (hitCol === "same_window" || hitCol === "ambiguous_same_pid" || hitCol === "unknown") {
            recordBindingHumanHitOnce(sess, "human_window_priority");
          }
        }
      }
    }

    // Live-foreground-only rejection applies strictly to internal_acceptance sessions (dual-checkbox harness).
    // Product independent windows separate passive viewing/focus from real physical input so merely looking at
    // a bound window or target self-activation after AXPress NEVER triggers false human_window_priority.
    if (includeLiveFg && hasActiveInternalAcceptanceOps()) {
      const fg = await readLiveForegroundStrict(backend);
      if (watchLifecycleGen !== myLifecycleGen || isDestroyed()) {
        return {
          ok: false,
          checked: false,
          stale: true,
          errorCode: "cancelled",
          abortedCount: 0,
          remainingCount: countNonCancelledActiveOps(),
          cursor: null,
        };
      }
      if (!fg) {
        return failWith("foreground_window_unavailable", "js_pre_dispatch_drain_fg");
      }
      for (const op of activeOpsByOpId.values()) {
        if (op.cancelled || !isInternalAcceptanceOp(op)) continue;
        const fgCol = classifyHumanWindowCollision(op.pinnedTarget, fg);
        if (fgCol === "same_window" || fgCol === "ambiguous_same_pid" || fgCol === "unknown") {
          markOpAbort(op, "human_window_priority", null, {
            stage: drainStage || "js_live_fg",
            trigger_source: "live_foreground",
            collision: fgCol,
            signal_kind: null,
            target_is_frontmost_pid: Number(fg?.pid) === op.pinnedTarget.pid,
            fg_window_id_known: hasPositiveObsWinId(fg),
          });
        }
      }
    }

    if (toAbortEntries.size > 0) {
      await Promise.all(
        [...toAbortEntries.entries()].map(([op, entry]) => {
          if (entry.diagnostic && !op.takeoverDiagnostic) {
            op.takeoverDiagnostic = Object.freeze({ ...entry.diagnostic });
          }
          try {
            onScopedBindingPreempted(op.bindingId, entry.reason);
          } catch (_e) {
            /* ignore */
          }
          return cancelScopedOp(op, entry.reason, entry.evidence);
        }),
      );
      if (watchLifecycleGen === myLifecycleGen && countNonCancelledActiveOps() === 0) {
        onLastScopedOpPreempted(conservativePauseCode || "human_window_priority");
      }
    }

    if (conservativePauseCode) {
      return {
        ok: false,
        checked: true,
        failClosed: true,
        errorCode: conservativePauseCode,
        abortedCount: toAbortEntries.size,
        remainingCount: countNonCancelledActiveOps(),
        cursor: takeoverCursor ? { ...takeoverCursor } : null,
        drainedCount: drainRes.signals.length,
      };
    }

    return {
      ok: true,
      checked: true,
      abortedCount: toAbortEntries.size,
      remainingCount: countNonCancelledActiveOps(),
      cursor: takeoverCursor ? { ...takeoverCursor } : null,
      drainedCount: drainRes.signals.length,
    };
  }

  /**
   * Serialized high-frequency physical input handler backed by the bounded native takeover signal queue:
   * - Never overwrites earlier clicks/scrolls/keys when subsequent mouse_move, different-type events,
   *   second clicks, or new inputs arrive during async consumption.
   * - Coalesces notification bursts into serialized drain passes while preserving EVERY unconsumed
   *   critical signal inside the native ring.
   */
  function handlePhysicalInputForActiveOps(_ev = {}) {
    if ((activeOpsByOpId.size === 0 && !hasActiveProductBindings()) || isDestroyed()) {
      return Promise.resolve({ checked: false, abortedCount: 0, remainingCount: 0 });
    }
    pendingPhysicalDrain = true;
    if (activePhysicalDrainLoop) {
      return activePhysicalDrainLoop;
    }
    activePhysicalDrainLoop = (async () => {
      let lastRes = { checked: false, abortedCount: 0, remainingCount: countNonCancelledActiveOps() };
      try {
        while (pendingPhysicalDrain && (activeOpsByOpId.size > 0 || hasActiveProductBindings()) && !isDestroyed()) {
          pendingPhysicalDrain = false;
          lastRes = await enqueueSerializedDrain(() => runTakeoverDrainPass({
            ensureWatch: !watchActive,
            includeLiveFg: hasActiveInternalAcceptanceOps(),
            abortOpsOnFailure: activeOpsByOpId.size > 0,
            drainStage: "js_physical_event_drain",
          }));
        }
      } finally {
        pendingPhysicalDrain = false;
        activePhysicalDrainLoop = null;
      }
      return lastRes;
    })();
    return activePhysicalDrainLoop;
  }

  function findConflictingActiveDisplayId(targetDispId) {
    for (const op of activeOpsByOpId.values()) {
      if (op.displayId && op.displayId !== targetDispId) {
        return op.displayId;
      }
    }
    return null;
  }

  async function executeScopedDirectUiCheckbox(rawArgs = {}, meta = {}) {
    if (!multiSessionDirectUiEnabled) {
      return makePreReject(
        "multi_session_direct_ui_disabled",
        "Multi-session Direct-UI path is disabled by default.",
      );
    }
    if (isDestroyed()) {
      return makePreReject("controller_destroyed", "Computer Use controller has been destroyed.", null, "disconnected");
    }
    if (!isEnabled()) {
      return makePreReject(
        "computer_use_not_enabled",
        "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。",
      );
    }

    const auth = resolveAuthorizedSession(meta.bindingId || rawArgs.binding_id, meta.sessionOwner);
    if (!auth.ok) {
      return makePreReject(auth.errorCode, auth.error);
    }
    const sess = auth.session;

    // Require strict per-session expected_frame_generation (reject cross-session or stale generation!)
    const expectedGen = typeof rawArgs.expected_frame_generation === "string"
      ? rawArgs.expected_frame_generation.trim()
      : "";
    const currentGen = makeSessionFrameGeneration(sess);
    if (!expectedGen || expectedGen !== currentGen) {
      return {
        ...makePreReject(
          "stale_frame_generation",
          "Session frame generation is missing, mismatched, or expired; re-observe this bound window first.",
        ),
        session_frame_generation: currentGen,
      };
    }

    // Parse checkbox args without requiring expected_foreground_pid (in multi-window mode human foreground is independent!)
    const parsed = normalizeSetCheckboxArgs({
      ...rawArgs,
      expected_foreground_pid: rawArgs.expected_foreground_pid ?? 1,
    });
    if (!parsed.ok) {
      return makePreReject(parsed.errorCode || "invalid_arguments", parsed.error || "Invalid checkbox arguments.");
    }

    const reqWinNumRaw = rawArgs?.target?.window_number !== undefined
      ? rawArgs.target.window_number
      : rawArgs?.target?.window_id;
    const reqWinNumParsed = parsePositiveSafeWindowId(reqWinNumRaw);
    if (!reqWinNumParsed.ok) {
      return makePreReject("invalid_target_identity", "window_number/window_id must be a positive safe integer.", parsed);
    }
    if (reqWinNumParsed.value > 0) {
      parsed.target.window_number = reqWinNumParsed.value;
    }

    if (!matchesPinnedTarget(sess.pinnedTarget, parsed.target)) {
      return makePreReject(
        "target_mismatch",
        "Requested target does not match the explicitly bound window/element allowlist for this session.",
        parsed,
      );
    }

    const backend = getBackend();
    if (!backendSupportsConcurrentDirectUi(backend)) {
      return makePreReject(
        "independent_direct_ui_unsupported",
        "Current platform backend cannot prove independent concurrent Direct-UI and takeover-signal queue capability; refusing fallback.",
        parsed,
        "legacy_backend_missing_evidence",
      );
    }

    if (isSharedV2Active() || isExclusiveDirectUiBusy()) {
      return makePreReject(
        "shared_control_active",
        "Shared desktop control (v2 or exclusive direct UI) is active; refusing concurrent scoped Direct-UI.",
        parsed,
      );
    }

    const tid = String(meta.taskId || rawArgs.task_id || "").trim();
    if (tid && sess.cancelledTaskIds.has(tid)) {
      return makePreReject("cancelled", "Scoped Direct-UI task was cancelled prior to execution.", parsed, "cancelled");
    }

    // Resolve target display & reject cross-screen HUD conflict BEFORE claiming or relocating HUD!
    const targetDisp = resolveTargetDisplay(sess.pinnedTarget.display_id || null);
    if (!targetDisp || typeof targetDisp !== "object") {
      return makePreReject(
        "target_display_unavailable",
        "Unable to resolve target display for visible HUD / emergency stop.",
        parsed,
      );
    }
    const targetDispId = targetDisp.display_id != null ? String(targetDisp.display_id) : "primary";
    const conflictingDisp = findConflictingActiveDisplayId(targetDispId);
    if (conflictingDisp) {
      return makePreReject(
        "hud_cross_display_conflict",
        "Another active scoped Direct-UI operation holds the emergency-stop HUD on a different display; refusing to relocate emergency stop.",
        parsed,
      );
    }

    // Check per-target conflict / undrained timeout lock synchronously BEFORE any await!
    const targetKey = sess.pinnedTarget.canonical_target_key;
    for (const existingOp of drainingByTargetKey.values()) {
      if (targetsPotentiallyOverlap(existingOp.pinnedTarget, sess.pinnedTarget)) {
        return makePreReject(
          existingOp.sessionKey === sess.owner.session_key ? "control_busy" : "target_window_conflict",
          existingOp.timedOut
            ? "Previous timed-out operation on this target window has not yet drained."
            : "Target window already has an active Direct-UI operation in progress.",
          parsed,
        );
      }
    }

    const operationId = `dui_${crypto.randomBytes(8).toString("hex")}`;
    const startGlobalEmergencySeq = globalEmergencySeq;
    const startSessionCancelSeq = sess.cancelSeq;
    const deadlineMs = now() + parsed.timeout_ms;

    const opRecord = {
      operationId,
      bindingId: sess.bindingId,
      sessionKey: sess.owner.session_key,
      taskId: tid,
      pinnedTarget: sess.pinnedTarget,
      targetKey,
      displayId: targetDispId,
      startedAt: now(),
      deadlineMs,
      cancelled: false,
      cancelReason: "",
      cancelDiagnosticStage: null,
      cancelSent: false,
      takeoverEvidence: null,
      abortWaiters: new Set(),
      timedOut: false,
      settled: false,
    };

    // Acquire target & display lock synchronously before any async gate
    activeOpsByOpId.set(operationId, opRecord);
    drainingByTargetKey.set(targetKey, opRecord);

    const shouldAbort = () => (
      isDestroyed() ||
      !isEnabled() ||
      sess.disposed ||
      opRecord.cancelled ||
      opRecord.timedOut ||
      globalEmergencySeq !== startGlobalEmergencySeq ||
      sess.cancelSeq !== startSessionCancelSeq ||
      Boolean(tid && sess.cancelledTaskIds.has(tid)) ||
      isSharedV2Active() ||
      isExclusiveDirectUiBusy()
    );

    const releaseEarly = (hideHudIfEmpty = false) => {
      opRecord.settled = true;
      activeOpsByOpId.delete(operationId);
      if (drainingByTargetKey.get(targetKey) === opRecord) {
        drainingByTargetKey.delete(targetKey);
      }
      if (activeOpsByOpId.size === 0 && !hasActiveProductBindings()) {
        resetTakeoverWatch(true);
      }
      if (hideHudIfEmpty) {
        onScopedOpFinish(operationId, { dispatched: false, ok: false });
      }
    };

    // 1. Global monitor & session health gates (fail-closed)
    if (typeof backend.startMonitor === "function") {
      try {
        const mon = await backend.startMonitor({ explicitReset: false });
        if (mon && mon.ok === false) {
          releaseEarly();
          return makePreReject(
            mon.errorCode || "input_listener_unavailable",
            mon.error || "Physical input monitor is unavailable (fail-closed).",
            parsed,
            "listener_unhealthy",
          );
        }
      } catch (_e) {
        releaseEarly();
        return makePreReject("input_listener_unavailable", "Physical input monitor check failed.", parsed, "listener_unhealthy");
      }
    }

    // Re-check concurrent & takeover-signal capability AFTER monitor/daemon startup (catches old Windows helpers!)
    if (!backendSupportsConcurrentDirectUi(backend)) {
      releaseEarly();
      return makePreReject(
        "independent_direct_ui_unsupported",
        "Started backend/daemon does not advertise required concurrent Direct-UI takeover signal support.",
        parsed,
        "legacy_backend_missing_evidence",
      );
    }

    const st = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (!st || st.faultListenerLost || st.listenerHealthy === false) {
      releaseEarly();
      return makePreReject(
        "input_listener_unavailable",
        "Physical input monitor is unhealthy or faulted (fail-closed).",
        parsed,
        st?.faultListenerLost ? "listener_faulted" : "listener_unhealthy",
      );
    }
    if (st.sessionLocked) {
      releaseEarly();
      return makePreReject("session_locked", "Desktop session is locked.", parsed);
    }
    if (st.secureInputActive) {
      releaseEarly();
      return makePreReject("secure_input_active", "Secure input is active.", parsed);
    }
    if (platform === "win32" && st.inputDesktopAccessible === false) {
      releaseEarly();
      return makePreReject("input_desktop_unavailable", "Windows interactive input desktop is unavailable.", parsed, "permission_missing");
    }

    // 1b. Activate/sync native bounded takeover signal watch BEFORE foreground & HUD gates so no click/scroll/key
    // arriving during HUD load or pre-dispatch handoff can be missed or overwritten!
    const watchInitRes = await enqueueSerializedDrain(() => runTakeoverDrainPass({
      ensureWatch: true,
      includeLiveFg: false,
      abortOpsOnFailure: false,
    }));
    if (!watchInitRes || watchInitRes.ok !== true || !watchInitRes.cursor) {
      releaseEarly();
      const errCode = watchInitRes?.errorCode || "takeover_signal_unavailable";
      return makePreReject(
        errCode,
        "Unable to initialize bounded takeover signal watch; refusing concurrent Direct-UI (fail-closed).",
        parsed,
        errCode === "independent_direct_ui_unsupported" ? "legacy_backend_missing_evidence" : "window_incomplete",
      );
    }

    if (shouldAbort()) {
      releaseEarly();
      return makePreReject(
        !isEnabled() ? "computer_use_not_enabled" : (opRecord.cancelReason || "cancelled"),
        "Scoped Direct-UI operation aborted before dispatch.",
        parsed,
        "cancelled",
      );
    }

    // 2. Live window-level foreground check BEFORE showing HUD (human same-window priority, fail-closed!)
    const fgBefore = await readLiveForegroundStrict(backend);
    const fgBeforeCollision = classifyHumanWindowCollision(sess.pinnedTarget, fgBefore);
    if (fgBeforeCollision === "unknown") {
      releaseEarly();
      return makePreReject(
        "foreground_window_unavailable",
        "Unable to confirm current foreground window identity; refusing scoped Direct-UI (fail-closed).",
        parsed,
        null,
        "js_pre_hud_fg",
      );
    }
    if (fgBeforeCollision === "same_window" || fgBeforeCollision === "ambiguous_same_pid") {
      releaseEarly();
      return makePreReject(
        "human_window_priority",
        fgBeforeCollision === "same_window"
          ? "Target window is currently focused by the user; human same-window priority enforced."
          : "User is active in the same process and window identity could not be disambiguated; conservatively refused.",
        parsed,
        "cancelled",
      );
    }

    // 3. Wait for REAL emergency-stop HUD readiness on targetDisp (never allow silent dispatch!)
    let hudStarted = false;
    if (typeof ensureHudStopReady === "function") {
      const remainingBeforeHud = deadlineMs - now();
      if (remainingBeforeHud <= 0) {
        releaseEarly();
        return makePreReject(
          "operation_timeout",
          "Scoped Direct-UI operation timed out before emergency-stop HUD readiness.",
          parsed,
          "timeout",
        );
      }
      const HUD_READY_MAX_WAIT_MS = 1500;
      const HUD_POST_READY_RESERVE_MS = 200;
      const remainingForHud = remainingBeforeHud > (HUD_POST_READY_RESERVE_MS + 50)
        ? Math.min(HUD_READY_MAX_WAIT_MS, remainingBeforeHud - HUD_POST_READY_RESERVE_MS)
        : Math.min(HUD_READY_MAX_WAIT_MS, remainingBeforeHud);
      const hudRes = await ensureHudStopReady(operationId, parsed, targetDisp, {
        timeoutMs: remainingForHud,
        shouldAbort,
      });
      if (!hudRes || hudRes.ok !== true) {
        const code = hudRes?.errorCode || "hud_emergency_stop_unavailable";
        releaseEarly(true);
        return makePreReject(
          code,
          hudRes?.error || "Emergency-stop HUD is not ready; refusing silent Direct-UI dispatch.",
          parsed,
          code === "cancelled" ? "cancelled" : "window_incomplete",
        );
      }
      hudStarted = true;
    } else {
      try {
        onScopedOpStart(operationId, parsed, targetDisp);
        hudStarted = true;
      } catch (_e) {
        releaseEarly();
        return makePreReject("hud_emergency_stop_unavailable", "Failed to activate visible HUD.", parsed);
      }
    }

    const buildPreRejectMeta = () => {
      const abortClock = readNativeMonotonicSample();
      return {
        ...(opRecord.takeoverEvidence ? { takeover_evidence: opRecord.takeoverEvidence } : {}),
        ...(abortClock ? { aborted_before_dispatch_clock: abortClock } : {}),
        ...(watchActivatedClock ? { watch_activated_clock: { ...watchActivatedClock } } : {}),
      };
    };

    // 3b. Optional bounded human-ready wait STRICTLY for the takeover acceptance round on fixed test targets:
    // Runs ONLY AFTER real takeover watch is active AND this op is registered in activeOpsByOpId AND
    // emergency-stop HUD is ready, and strictly BEFORE Step 4 pre-dispatch drain & native dispatch!
    // Fail-closed explicit-permission contract:
    // - Wait MUST complete within bounded budget AND return an explicit `{ proceed: true }` object.
    // - Any throw, rejection, timeout/stall, early abort, missing permission, or `{ proceed: false }`
    //   veto IMMEDIATELY aborts BEFORE dispatch (ZERO dispatch), NEVER relying solely on cancel succeeding!
    if (typeof meta.takeoverHumanReadyWait === "function") {
      const waitBudgetMs = Math.max(0, Math.min(2500, deadlineMs - now()));
      if (shouldAbort()) {
        const code = !isEnabled() ? "computer_use_not_enabled" : (opRecord.cancelReason || "cancelled");
        const extraMeta = buildPreRejectMeta();
        releaseEarly(hudStarted);
        return {
          ...makePreReject(code, "Scoped Direct-UI operation aborted before takeover ready wait.", parsed, "cancelled"),
          ...extraMeta,
        };
      }
      if (waitBudgetMs <= 0) {
        const extraMeta = buildPreRejectMeta();
        releaseEarly(hudStarted);
        return {
          ...makePreReject("operation_timeout", "No remaining time budget for takeover ready wait.", parsed, "timeout"),
          ...extraMeta,
        };
      }

      const waitOutcome = await new Promise((resolve) => {
        let finished = false;
        let timer = null;
        const finish = (outcome) => {
          if (finished) return;
          finished = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          opRecord.abortWaiters.delete(onAbortWake);
          resolve(outcome);
        };
        const onAbortWake = () => finish({ settledBy: "aborted" });
        opRecord.abortWaiters.add(onAbortWake);
        timer = setTimeout(() => finish({ settledBy: "timeout" }), waitBudgetMs);
        Promise.resolve()
          .then(() => meta.takeoverHumanReadyWait({
            operationId,
            bindingId: sess.bindingId,
            targetKey,
            watchActive: Boolean(watchActive),
            monitorGen: takeoverCursor?.monitorGen || 0,
            baselineSeq: takeoverCursor?.seq || 0,
            watchActivatedClock: watchActivatedClock ? { ...watchActivatedClock } : null,
            shouldAbort,
            deadlineMs,
            abortSignalSubscribe: (fn) => {
              if (typeof fn !== "function") return () => {};
              if (shouldAbort()) {
                try { fn(); } catch (_e) { /* ignore */ }
                return () => {};
              }
              opRecord.abortWaiters.add(fn);
              return () => opRecord.abortWaiters.delete(fn);
            },
          }))
          .then(
            (value) => finish({ settledBy: "returned", value }),
            (error) => finish({ settledBy: "rejected", error }),
          );
      });

      if (waitOutcome.settledBy === "aborted" || shouldAbort()) {
        const code = !isEnabled() ? "computer_use_not_enabled" : (opRecord.cancelReason || "cancelled");
        const extraMeta = buildPreRejectMeta();
        releaseEarly(hudStarted);
        return {
          ...makePreReject(
            code,
            "Scoped Direct-UI operation aborted during takeover ready wait.",
            parsed,
            "cancelled",
          ),
          ...extraMeta,
        };
      }
      if (waitOutcome.settledBy === "timeout") {
        const code = now() >= deadlineMs ? "operation_timeout" : "takeover_ready_wait_timeout";
        const extraMeta = buildPreRejectMeta();
        releaseEarly(hudStarted);
        return {
          ...makePreReject(
            code,
            "Takeover ready wait timed out before granting explicit proceed permission (fail-closed).",
            parsed,
            "timeout",
          ),
          ...extraMeta,
        };
      }
      if (waitOutcome.settledBy === "rejected") {
        const extraMeta = buildPreRejectMeta();
        releaseEarly(hudStarted);
        return {
          ...makePreReject(
            "takeover_ready_wait_rejected",
            "Takeover ready wait threw or rejected; refusing dispatch (fail-closed).",
            parsed,
            "cancelled",
          ),
          ...extraMeta,
        };
      }
      const explicitProceed = Boolean(
        waitOutcome.value &&
        typeof waitOutcome.value === "object" &&
        waitOutcome.value.proceed === true,
      );
      if (!explicitProceed) {
        const vetoCode = (
          waitOutcome.value &&
          typeof waitOutcome.value === "object" &&
          typeof waitOutcome.value.errorCode === "string" &&
          waitOutcome.value.errorCode.trim()
        )
          ? waitOutcome.value.errorCode.trim()
          : "takeover_ready_wait_denied";
        const extraMeta = buildPreRejectMeta();
        releaseEarly(hudStarted);
        return {
          ...makePreReject(
            vetoCode,
            "Takeover ready wait did not grant explicit proceed permission; refusing dispatch (fail-closed).",
            parsed,
            "cancelled",
          ),
          ...extraMeta,
        };
      }
    }

    // 4. Post-HUD-ready full re-verification: drain ALL unconsumed takeover signals since Step 1b + live foreground!
    if (shouldAbort() || now() >= deadlineMs || makeSessionFrameGeneration(sess) !== expectedGen) {
      const code = !isEnabled()
        ? "computer_use_not_enabled"
        : (now() >= deadlineMs ? "operation_timeout" : (opRecord.cancelReason || "cancelled"));
      const extraMeta = buildPreRejectMeta();
      releaseEarly(hudStarted);
      return {
        ...makePreReject(
          code,
          "Scoped Direct-UI operation invalidated while waiting for emergency-stop HUD readiness.",
          parsed,
          code === "operation_timeout" ? "timeout" : "cancelled",
        ),
        ...extraMeta,
      };
    }
    const preDispatchDrain = await enqueueSerializedDrain(() => runTakeoverDrainPass({
      ensureWatch: false,
      includeLiveFg: true,
      abortOpsOnFailure: true,
    }));
    if (!preDispatchDrain || preDispatchDrain.ok !== true || !preDispatchDrain.cursor) {
      const code = preDispatchDrain?.errorCode || "takeover_signal_unavailable";
      const stage = preDispatchDrain?.diagnosticStage || opRecord.cancelDiagnosticStage || null;
      const extraMeta = buildPreRejectMeta();
      releaseEarly(hudStarted);
      return {
        ...makePreReject(
          code,
          "Pending takeover signals or foreground identity failed pre-dispatch verification (fail-closed).",
          parsed,
          code === "cancelled" ? "cancelled" : "window_incomplete",
          stage,
        ),
        ...extraMeta,
      };
    }
    // Same-sync-turn re-check right before entering native dispatch (catches any signal drained above hitting this op!)
    if (
      shouldAbort() ||
      now() >= deadlineMs ||
      !takeoverCursor ||
      sessionsByBindingId.get(sess.bindingId) !== sess ||
      makeSessionFrameGeneration(sess) !== expectedGen
    ) {
      const code = !isEnabled()
        ? "computer_use_not_enabled"
        : (now() >= deadlineMs ? "operation_timeout" : (opRecord.cancelReason || "cancelled"));
      const stage = opRecord.cancelDiagnosticStage || null;
      const extraMeta = buildPreRejectMeta();
      releaseEarly(hudStarted);
      return {
        ...makePreReject(
          code,
          "Scoped Direct-UI operation invalidated immediately before native dispatch.",
          parsed,
          code === "operation_timeout" ? "timeout" : "cancelled",
          stage,
        ),
        ...extraMeta,
      };
    }
    const baselineSignalSeq = takeoverCursor.seq;
    const baselineMonitorGen = takeoverCursor.monitorGen;

    // 5. Native concurrent dispatch with JS watchdog & late-reply suppression (never unlocks targetKey until drained!)
    let jsWatchdog = null;
    let resolvedByWatchdog = false;
    let backendThrew = false;

    const nativePromise = Promise.resolve().then(() => backend.setScopedCheckboxState({
      operationId,
      targetKey,
      ...parsed.target,
      window_number: sess.pinnedTarget.window_number,
      window_id: sess.pinnedTarget.window_id,
      expectedChecked: parsed.expected_checked,
      targetChecked: parsed.target_checked,
      timeoutMs: Math.max(200, Math.min(parsed.timeout_ms, Math.max(200, deadlineMs - now()))),
      baselineSignalSeq,
      baselineMonitorGen,
      shouldAbort,
    }));

    // Always attach drain cleanup directly to the real native promise so a timed-out op
    // keeps drainingByTargetKey locked until the native call ACTUALLY settles, and drops any late reply!
    const settledNativePromise = nativePromise.then(
      (val) => ({ ok: true, value: val }),
      (err) => ({ ok: false, error: err }),
    );
    settledNativePromise.finally(() => {
      opRecord.settled = true;
      activeOpsByOpId.delete(operationId);
      if (drainingByTargetKey.get(targetKey) === opRecord) {
        drainingByTargetKey.delete(targetKey);
      }
      if (activeOpsByOpId.size === 0 && !hasActiveProductBindings()) {
        resetTakeoverWatch(true);
      }
      if (resolvedByWatchdog) {
        // Safe recovery after late drain: bump session frame_generation & invalidate elementRefs captured
        // while the timed-out native op was still mutating UI, so callers must re-observe the settled state!
        sess.frameSeq += 1;
        sess.elementRefs?.clear?.();
        if (sess.activeVisualPhase === "operating") {
          sess.activeVisualPhase = "bound";
          sess.activeActionName = null;
          if (!sess.disposed && isEnabled() && !isDestroyed() && typeof onWindowFrameUpdate === "function") {
            try {
              onWindowFrameUpdate(sess.bindingId, {
                bounds: sess.bounds,
                phase: "bound",
                actionName: null,
                visibleOnScreen: sess.lastVisibleOnScreen !== false,
                visibilityReason: sess.lastVisibilityReason || "visible",
                occluderRects: Array.isArray(sess.lastOccluderRects) ? sess.lastOccluderRects : [],
                displayId: sess.pinnedTarget.display_id || "",
              });
            } catch (_e) {
              /* ignore */
            }
          }
        }
        if (hudStarted) {
          onScopedOpFinish(operationId, {
            dispatched: true,
            ok: false,
            lateDrained: true,
            disabled: !isEnabled() || globalEmergencySeq !== startGlobalEmergencySeq,
          });
        }
      }
    });

    // Give native AX messaging timeout headroom (+500ms) to settle and report exact AXError/timing
    // before the JS watchdog fires, while strictly bounding genuinely hung native threads.
    const jsTimeoutBudgetMs = Math.max(250, (deadlineMs - now()) + 500);
    const watchdogPromise = new Promise((resolve) => {
      jsWatchdog = setTimeout(() => {
        if (opRecord.settled) return;
        resolvedByWatchdog = true;
        opRecord.timedOut = true;
        void cancelScopedOp(opRecord, "timeout");
        resolve({ watchdogTimeout: true });
      }, jsTimeoutBudgetMs);
    });

    const raceOutcome = await Promise.race([
      settledNativePromise.then((res) => ({ watchdogTimeout: false, res })),
      watchdogPromise,
    ]);
    if (jsWatchdog) {
      clearTimeout(jsWatchdog);
      jsWatchdog = null;
    }

    let raw;
    if (raceOutcome.watchdogTimeout) {
      raw = {
        ok: false,
        errorCode: "outcome_unknown",
        error: "Scoped Direct-UI operation timed out before draining; target remains locked until settled and must not be retried blindly.",
        dispatched: true,
        outcomeState: "unknown",
        sideEffectPossible: true,
        retrySafe: false,
        pointerObservation: makeInvalidPointerObservation(["timeout"]),
      };
    } else if (!raceOutcome.res.ok) {
      backendThrew = true;
      raw = {
        ok: false,
        errorCode: "outcome_unknown",
        error: raceOutcome.res.error?.message || String(raceOutcome.res.error),
        dispatched: true,
        outcomeState: "unknown",
        sideEffectPossible: true,
        retrySafe: false,
        pointerObservation: makeInvalidPointerObservation(["exception"]),
      };
    } else {
      raw = raceOutcome.res.value;
    }

    const postStatus = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    const postExtraPointerReasons = [];
    if (backendThrew) postExtraPointerReasons.push("exception");
    if (raceOutcome.watchdogTimeout) postExtraPointerReasons.push("timeout");
    if (isDestroyed()) postExtraPointerReasons.push("disconnected");
    if (postStatus?.faultListenerLost) postExtraPointerReasons.push("listener_faulted");
    else if (postStatus?.listenerHealthy === false) postExtraPointerReasons.push("listener_unhealthy");
    if (opRecord.cancelled || globalEmergencySeq !== startGlobalEmergencySeq || sess.cancelSeq !== startSessionCancelSeq) {
      postExtraPointerReasons.push("cancelled");
    }

    const normalized = normalizeDirectCheckboxBackendResult(raw, parsed, postExtraPointerReasons);
    normalized.operation_id = operationId;
    normalized.binding_id = sess.bindingId;
    if (opRecord.takeoverEvidence) {
      normalized.takeover_evidence = opRecord.takeoverEvidence;
    }
    if (watchActivatedClock) {
      normalized.watch_activated_clock = { ...watchActivatedClock };
    }

    const invalidatedDuringRun = Boolean(
      isDestroyed() ||
      !isEnabled() ||
      sess.disposed ||
      globalEmergencySeq !== startGlobalEmergencySeq,
    );

    if (normalized.dispatched) {
      sess.frameSeq += 1;
      if (normalized.ok && !invalidatedDuringRun) {
        sess.pointerState = {
          last_element_identifier: normalized.matched_target?.element_identifier || parsed.target.element_identifier || null,
          last_element_title: normalized.matched_target?.element_title || parsed.target.element_title || null,
          last_verified_checked: normalized.actual_checked,
          updated_at: now(),
        };
      }
      if (invalidatedDuringRun) {
        // Global stop / disable / display-change / lock / disconnect -> NEVER re-light HUD!
        onScopedOpFinish(operationId, { dispatched: true, ok: normalized.ok, disabled: true });
      } else if (!normalized.ok) {
        onScopedOpUncertain(operationId, parsed, targetDisp, normalized.errorCode);
        if (!raceOutcome.watchdogTimeout) {
          onScopedOpFinish(operationId, { dispatched: true, ok: false });
        }
      } else {
        onScopedOpFinish(operationId, { dispatched: true, ok: true });
      }
    } else {
      const preemptedByHuman = Boolean(
        opRecord.cancelReason === "human_window_priority" ||
        opRecord.cancelReason === "human_keyboard_conservative_pause" ||
        opRecord.cancelReason === "pointer_target_window_unknown" ||
        opRecord.cancelReason === "foreground_window_unavailable" ||
        opRecord.cancelReason === "takeover_signal_overflow" ||
        opRecord.cancelReason === "takeover_signal_evidence_inconsistent" ||
        opRecord.cancelReason === "takeover_signal_unavailable",
      );
      onScopedOpFinish(operationId, {
        dispatched: false,
        ok: normalized.ok,
        disabled: invalidatedDuringRun,
        preemptedByHuman,
      });
    }

    normalized.session_frame_generation = makeSessionFrameGeneration(sess);
    return normalized;
  }

  // ---- Product Window-Scoped Independent Direct-UI (bind / observe / action) ----

  function bindWindowSession({ sessionOwner, windowInfo } = {}) {
    if (!windowDirectUiEnabled) {
      return {
        ok: false,
        errorCode: "window_direct_ui_disabled",
        error: "Window-scoped independent Direct-UI mode is not enabled on this platform.",
      };
    }
    if (isDestroyed()) {
      return { ok: false, errorCode: "controller_destroyed", error: "Computer Use controller has been destroyed." };
    }
    if (!isEnabled()) {
      return {
        ok: false,
        errorCode: "computer_use_not_enabled",
        error: "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。",
      };
    }
    const owner = normalizeTrustedSessionOwner(sessionOwner);
    if (!owner) {
      return {
        ok: false,
        errorCode: "session_owner_required",
        error: "Independent window binding requires authenticated account_id and conversation_id.",
      };
    }
    if (!windowInfo || typeof windowInfo !== "object") {
      return { ok: false, errorCode: "missing_target_identity", error: "Verified window metadata is required." };
    }
    const pid = Number(windowInfo.pid);
    const windowId = Number(windowInfo.window_id ?? windowInfo.window_number);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowId) || windowId <= 0) {
      return { ok: false, errorCode: "invalid_target_identity", error: "Window binding requires positive pid and window_id." };
    }
    const title = typeof windowInfo.title === "string" ? windowInfo.title.trim().slice(0, 160) : "";
    const appName = typeof windowInfo.app_name === "string" ? windowInfo.app_name.trim().slice(0, 128) : "";
    const bundleId = typeof windowInfo.bundle_id === "string" ? windowInfo.bundle_id.trim().slice(0, 160) : "";
    const displayId = windowInfo.display_id != null ? String(windowInfo.display_id).trim() : "";

    const pinned = Object.freeze({
      pid,
      window_title: title,
      window_identifier: "",
      window_native_handle: platform === "win32" ? windowId : 0,
      window_number: platform === "darwin" ? windowId : 0,
      window_id: windowId,
      display_id: displayId,
      allowed_element_identifiers: null,
      allowed_element_titles: null,
      canonical_target_key: `pid:${pid}|wid_num:${windowId}`,
    });

    if (sessionsByBindingId.size >= MAX_ACTIVE_SESSIONS) {
      return { ok: false, errorCode: "session_limit_reached", error: "Maximum active window bindings reached." };
    }

    for (const existing of sessionsByBindingId.values()) {
      if (existing.disposed) continue;
      if (targetsPotentiallyOverlap(existing.pinnedTarget, pinned)) {
        if (!sameSessionOwner(existing.owner, owner)) {
          return {
            ok: false,
            errorCode: "target_window_conflict",
            error: "目标窗口已被另一活跃对话独占绑定，已拒绝并发冲突。",
          };
        }
        // Idempotent re-bind for the same conversation & exact window: return existing active binding!
        if (existing.kind === "product_window" && existing.pinnedTarget.window_id === windowId) {
          return {
            ok: true,
            reused: true,
            mode: "independent_window",
            binding_id: existing.bindingId,
            session_frame_generation: makeSessionFrameGeneration(existing),
            human_control_state: existing.humanControlState || "active",
            collaboration_active: existing.humanControlState === "collaborating",
            window: {
              pid,
              window_id: windowId,
              app_name: appName || existing.appName || "",
              bundle_id: bundleId || existing.bundleId || "",
              title: title || existing.pinnedTarget.window_title || "",
              display_id: displayId || existing.pinnedTarget.display_id || "",
              bounds: windowInfo.bounds || existing.bounds || null,
            },
          };
        }
        return {
          ok: false,
          errorCode: "target_window_already_bound",
          error: "This session already holds an active binding for the same target window.",
        };
      }
    }

    for (const draining of drainingByTargetKey.values()) {
      if (targetsPotentiallyOverlap(draining.pinnedTarget, pinned)) {
        return {
          ok: false,
          errorCode: "control_busy",
          error: "Previous Direct-UI operation on this target window has not yet drained.",
        };
      }
    }

    const bindingId = crypto.randomBytes(8).toString("hex");
    const sess = {
      kind: "product_window",
      bindingId,
      owner,
      pinnedTarget: pinned,
      appName,
      bundleId,
      bounds: windowInfo.bounds || null,
      activeVisualPhase: "bound",
      activeActionName: null,
      humanControlState: "active", // "active" | "paused_for_human" | "collaborating" | "revoked"
      pausedInfo: null,
      lastHumanPhysicalMs: 0,
      humanYieldUntilMs: 0,
      lastInterruptedDispatched: false,
      humanReleaseWaiters: new Set(),
      lastVisibleOnScreen: windowInfo.is_on_screen !== false,
      lastVisibilityReason: windowInfo.is_on_screen !== false ? "visible" : "window_minimized_or_offscreen",
      frameSeq: 1,
      cancelSeq: 0,
      cancelledTaskIds: new Set(),
      elementRefs: new Map(),
      elementRefFrameSeq: 0,
      pointerState: {
        last_element_identifier: null,
        last_element_title: null,
        last_verified_checked: null,
        updated_at: null,
      },
      disposed: false,
      createdAt: now(),
    };
    sessionsByBindingId.set(bindingId, sess);
    const bindBackend = getBackend();
    if (!watchActive && backendSupportsConcurrentDirectUi(bindBackend)) {
      void enqueueSerializedDrain(() => runTakeoverDrainPass({
        ensureWatch: !watchActive,
        includeLiveFg: false,
        abortOpsOnFailure: false,
        drainStage: "js_bind_watch_init",
      })).catch(() => {});
    }

    return {
      ok: true,
      reused: false,
      mode: "independent_window",
      binding_id: bindingId,
      session_frame_generation: makeSessionFrameGeneration(sess),
      human_control_state: sess.humanControlState,
      collaboration_active: false,
      window: {
        pid,
        window_id: windowId,
        app_name: appName,
        bundle_id: bundleId,
        title,
        display_id: displayId,
        bounds: sess.bounds,
      },
    };
  }

  async function unbindWindowSession({ sessionOwner, bindingId, reason = "unbound" } = {}) {
    const auth = resolveAuthorizedSession(bindingId, sessionOwner);
    if (!auth.ok) return auth;
    if (auth.session.elementRefs) auth.session.elementRefs.clear();
    if (typeof onWindowPointerClear === "function") {
      try {
        onWindowPointerClear(auth.session.bindingId, { releaseSlot: true });
      } catch (_e) {
        /* ignore */
      }
    }
    if (typeof onWindowFrameClear === "function") {
      try {
        onWindowFrameClear(auth.session.bindingId);
      } catch (_e) {
        /* ignore */
      }
    }
    return unbindTrustedDirectUiSession({ sessionOwner, bindingId, reason });
  }

  async function observeBoundWindow({
    sessionOwner,
    bindingId,
    taskId = "",
    includeScreenshot = true,
    includeUiTree = true,
    maxDepth = 10,
    maxNodes = 120,
    timeoutMs = 2500,
    collaborationDecision = null,
    waitForHumanRelease = false,
    waitTimeoutMs = 8000,
  } = {}) {
    if (!windowDirectUiEnabled) {
      return { ok: false, errorCode: "window_direct_ui_disabled", error: "Window-scoped independent mode is disabled." };
    }
    if (isDestroyed()) {
      return { ok: false, errorCode: "controller_destroyed", error: "Computer Use controller has been destroyed." };
    }
    if (!isEnabled()) {
      return { ok: false, errorCode: "computer_use_not_enabled", error: "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。" };
    }
    let cleanDecision = "";
    if (collaborationDecision !== undefined && collaborationDecision !== null) {
      if (typeof collaborationDecision !== "string") {
        return {
          ok: false,
          errorCode: "invalid_arguments",
          error: "collaboration_decision must be 'none', 'allow_for_binding', or 'keep_paused' (or omitted/null).",
        };
      }
      const trimmedDecision = collaborationDecision.trim();
      if (trimmedDecision && trimmedDecision !== "none") {
        if (trimmedDecision !== "allow_for_binding" && trimmedDecision !== "keep_paused") {
          return {
            ok: false,
            errorCode: "invalid_arguments",
            error: "collaboration_decision must be 'none', 'allow_for_binding', or 'keep_paused' (or omitted/null).",
          };
        }
        cleanDecision = trimmedDecision;
      }
    }
    const auth = resolveAuthorizedSession(bindingId, sessionOwner);
    if (!auth.ok) return auth;
    const sess = auth.session;
    if (sess.kind !== "product_window") {
      return { ok: false, errorCode: "invalid_binding_kind", error: "Binding is not a product window session." };
    }
    const cleanTaskId = String(taskId || "").trim();
    if (cleanTaskId && sess.cancelledTaskIds.has(cleanTaskId)) {
      return { ok: false, errorCode: "cancelled", error: "Window observation task was cancelled before execution." };
    }
    if (isSharedV2Active() || isExclusiveDirectUiBusy()) {
      return { ok: false, errorCode: "shared_control_active", error: "Shared hardware control is active; refusing concurrent window observation." };
    }
    for (const draining of drainingByTargetKey.values()) {
      if (draining.timedOut && targetsPotentiallyOverlap(draining.pinnedTarget, sess.pinnedTarget)) {
        return {
          ok: false,
          errorCode: "control_busy",
          error: "Previous timed-out action on this window has not yet drained.",
          window_draining: true,
          recovery_guidance: "wait_drain_and_reobserve",
        };
      }
    }
    const backend = getBackend();
    if (!backend) {
      return { ok: false, errorCode: "window_direct_ui_unsupported", error: "Computer Use backend is unavailable." };
    }

    const startGlobalEmergencySeq = globalEmergencySeq;
    const startCancelSeq = sess.cancelSeq;

    // Apply explicit user collaboration decision scoped strictly to THIS binding lifecycle.
    // Neutral values (omitted / null / "" / "none") NEVER alter humanControlState.
    // Non-neutral values fail closed unless the binding is genuinely paused_for_human.
    if (cleanDecision === "allow_for_binding") {
      if (sess.humanControlState !== "paused_for_human" && sess.humanControlState !== "collaborating") {
        return {
          ok: false,
          errorCode: "not_paused_for_human",
          error: `Binding is not paused for human (current state: ${sess.humanControlState}); omit collaboration_decision or pass null/'none' for normal observation.`,
          binding_id: sess.bindingId,
          human_control_state: sess.humanControlState,
          collaboration_active: false,
          requires_user_choice: false,
        };
      }
      sess.humanControlState = "collaborating";
      sess.pausedInfo = null;
      if (sess.activeVisualPhase === "paused") {
        sess.activeVisualPhase = "bound";
      }
    } else if (cleanDecision === "keep_paused") {
      if (sess.humanControlState !== "paused_for_human") {
        return {
          ok: false,
          errorCode: "not_paused_for_human",
          error: `collaboration_decision='keep_paused' can only maintain an already paused_for_human binding (current state: ${sess.humanControlState}); omit collaboration_decision or pass null/'none' for normal observation.`,
          binding_id: sess.bindingId,
          human_control_state: sess.humanControlState,
          collaboration_active: sess.humanControlState === "collaborating",
          requires_user_choice: false,
        };
      }
      sess.activeVisualPhase = "paused";
      sess.activeActionName = null;
      pushProductWindowFrameState(sess, { phaseOverride: "paused", actionNameOverride: null });
    }

    // Optional interruptible wait until real physical human input on THIS window has settled.
    let humanReleased = now() >= sess.humanYieldUntilMs;
    if (waitForHumanRelease) {
      if (backendSupportsConcurrentDirectUi(backend)) {
        await enqueueSerializedDrain(() => runTakeoverDrainPass({
          ensureWatch: !watchActive,
          includeLiveFg: false,
          abortOpsOnFailure: false,
          drainStage: "js_observe_wait_init",
        })).catch(() => {});
      }
      const clampedWaitMs = Math.max(50, Math.min(15000, Math.round(Number(waitTimeoutMs) || 8000)));
      const waitDeadlineMs = now() + clampedWaitMs;
      if (now() < sess.humanYieldUntilMs) {
        const waitResult = await new Promise((resolve) => {
          let settled = false;
          let idleTimer = null;
          let maxTimer = null;
          const waitObserveId = `wwait_${crypto.randomBytes(6).toString("hex")}`;
          const finish = (res) => {
            if (settled) return;
            settled = true;
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
            if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
            sess.humanReleaseWaiters.delete(waiter);
            activeObserveOps.delete(waitObserveId);
            resolve(res);
          };
          const armIdleTimer = () => {
            if (settled) return;
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
            const remIdle = sess.humanYieldUntilMs - now();
            if (remIdle <= 0) {
              finish({ released: true });
              return;
            }
            const remBudget = waitDeadlineMs - now();
            if (remBudget <= 0) {
              finish({ timedOut: true });
              return;
            }
            idleTimer = setTimeout(() => {
              idleTimer = null;
              if (now() >= sess.humanYieldUntilMs) {
                finish({ released: true });
              } else {
                armIdleTimer();
              }
            }, Math.min(remIdle, remBudget) + 1);
          };
          const waiter = {
            onHumanInput: () => {
              armIdleTimer();
            },
            onAbort: (reason) => {
              finish({ aborted: true, reason: String(reason || "cancelled") });
            },
          };
          activeObserveOps.set(waitObserveId, {
            observeId: waitObserveId,
            bindingId: sess.bindingId,
            sessionKey: sess.owner.session_key,
            taskId: cleanTaskId,
            aborted: false,
            abortReason: "",
            abort: (reason = "cancelled") => {
              finish({ aborted: true, reason: String(reason || "cancelled") });
            },
          });
          sess.humanReleaseWaiters.add(waiter);
          const totalRem = Math.max(1, waitDeadlineMs - now());
          maxTimer = setTimeout(() => {
            maxTimer = null;
            finish(now() >= sess.humanYieldUntilMs ? { released: true } : { timedOut: true });
          }, totalRem);
          armIdleTimer();
        });
        if (waitResult.aborted) {
          return {
            ok: false,
            mode: "independent_window",
            binding_id: sess.bindingId,
            errorCode: !isEnabled()
              ? "computer_use_not_enabled"
              : (waitResult.reason === "unbound" ? "session_binding_invalidated" : "cancelled"),
            error: `等待真人停手期间操作被取消或解绑 (${waitResult.reason || "cancelled"})。`,
          };
        }
        if (waitResult.timedOut) {
          return {
            ok: false,
            mode: "independent_window",
            binding_id: sess.bindingId,
            errorCode: "human_input_still_active",
            error: "真人在等待时间内仍持续操作该窗口；绑定保持不变，请稍后重试或询问用户。",
            binding_preserved: true,
            human_control_state: sess.humanControlState,
            collaboration_active: sess.humanControlState === "collaborating",
            requires_user_choice: sess.humanControlState === "paused_for_human",
            human_released: false,
            human_yield_remaining_ms: Math.max(1, sess.humanYieldUntilMs - now()),
            session_frame_generation: makeSessionFrameGeneration(sess),
          };
        }
      }
      if (
        isDestroyed() ||
        !isEnabled() ||
        sess.disposed ||
        globalEmergencySeq !== startGlobalEmergencySeq ||
        sess.cancelSeq !== startCancelSeq ||
        sessionsByBindingId.get(sess.bindingId) !== sess
      ) {
        return {
          ok: false,
          mode: "independent_window",
          binding_id: sess.bindingId,
          errorCode: !isEnabled() ? "computer_use_not_enabled" : "session_binding_invalidated",
          error: "Window binding was invalidated while waiting for human release.",
        };
      }
      humanReleased = true;
    }

    const startFrameSeq = sess.frameSeq;

    const shotTimeoutMs = Math.max(500, Math.min(8000, Math.round(Number(timeoutMs) || 4000)));
    const treeTimeoutMs = Math.max(200, Math.min(3000, Math.round(Number(timeoutMs) || 1500)));
    const requestedBudgetMs = Math.max(
      includeScreenshot ? shotTimeoutMs : 0,
      includeUiTree ? treeTimeoutMs : 0,
      500,
    );
    const observeWatchdogMs = requestedBudgetMs + 1500;
    const observeId = `wobs_${crypto.randomBytes(6).toString("hex")}`;

    const restoreBoundFrameVisual = () => {
      if (sess.humanControlState === "paused_for_human") {
        sess.activeVisualPhase = "paused";
        sess.activeActionName = null;
        pushProductWindowFrameState(sess, { phaseOverride: "paused", actionNameOverride: null });
        return;
      }
      if (sess.activeVisualPhase === "observing") {
        sess.activeVisualPhase = "bound";
        sess.activeActionName = null;
        pushProductWindowFrameState(sess, { phaseOverride: "bound", actionNameOverride: null });
      }
    };

    if (sess.humanControlState !== "paused_for_human") {
      sess.activeVisualPhase = "observing";
      sess.activeActionName = "observe";
      pushProductWindowFrameState(sess, { phaseOverride: "observing", actionNameOverride: "observe" });
    }

    const tasks = [];
    if (includeScreenshot) {
      if (typeof backend.captureWindow !== "function") {
        tasks.push(Promise.resolve({ ok: false, errorCode: "window_direct_ui_unsupported", error: "Backend does not implement single-window capture." }));
      } else {
        tasks.push(Promise.resolve().then(() => backend.captureWindow({
          pid: sess.pinnedTarget.pid,
          windowNumber: sess.pinnedTarget.window_id,
          timeoutMs: shotTimeoutMs,
        })).catch((err) => ({ ok: false, errorCode: "capture_failed", error: err?.message || String(err) })));
      }
    } else {
      tasks.push(Promise.resolve(null));
    }

    if (includeUiTree) {
      if (typeof backend.inspectWindowAxTree !== "function") {
        tasks.push(Promise.resolve({ ok: false, errorCode: "window_direct_ui_unsupported", error: "Backend does not implement AX tree inspection." }));
      } else {
        tasks.push(Promise.resolve().then(() => backend.inspectWindowAxTree({
          pid: sess.pinnedTarget.pid,
          windowNumber: sess.pinnedTarget.window_id,
          maxDepth,
          maxNodes,
          timeoutMs: treeTimeoutMs,
        })).catch((err) => ({ ok: false, errorCode: "ax_tree_unavailable", error: err?.message || String(err) })));
      }
    } else {
      tasks.push(Promise.resolve(null));
    }

    let resolveInterrupt = null;
    const interruptPromise = new Promise((resolve) => {
      resolveInterrupt = resolve;
    });
    const observeEntry = {
      observeId,
      bindingId: sess.bindingId,
      sessionKey: sess.owner.session_key,
      taskId: cleanTaskId,
      aborted: false,
      abortReason: "",
      abort: (reason = "cancelled") => {
        if (observeEntry.aborted) return;
        observeEntry.aborted = true;
        observeEntry.abortReason = String(reason || "cancelled");
        if (typeof resolveInterrupt === "function") {
          resolveInterrupt({ interrupted: true, reason: observeEntry.abortReason });
        }
      },
    };
    activeObserveOps.set(observeId, observeEntry);

    let observeTimer = null;
    const timeoutPromise = new Promise((resolve) => {
      observeTimer = setTimeout(() => {
        resolve({ timedOut: true });
      }, observeWatchdogMs);
    });

    const raceRes = await Promise.race([
      Promise.all(tasks).then((results) => ({ completed: true, results })),
      interruptPromise,
      timeoutPromise,
    ]);
    if (observeTimer) {
      clearTimeout(observeTimer);
      observeTimer = null;
    }
    activeObserveOps.delete(observeId);

    if (raceRes.interrupted) {
      restoreBoundFrameVisual();
      if (sess.disposed || !isEnabled() || isDestroyed()) {
        if (typeof onWindowFrameClear === "function") {
          try { onWindowFrameClear(sess.bindingId); } catch (_e) {}
        }
      }
      return {
        ok: false,
        errorCode: !isEnabled() ? "computer_use_not_enabled" : "cancelled",
        error: `Window observation cancelled (${raceRes.reason || "cancelled"}).`,
      };
    }
    if (raceRes.timedOut) {
      restoreBoundFrameVisual();
      return {
        ok: false,
        errorCode: "operation_timeout",
        error: `Window observation timed out after ${observeWatchdogMs}ms (underlying capture/AX did not settle).`,
        timeout_origin: "js_observe_watchdog",
      };
    }

    const [shotRes, treeRes] = raceRes.results;
    restoreBoundFrameVisual();

    if (
      isDestroyed() ||
      !isEnabled() ||
      sess.disposed ||
      globalEmergencySeq !== startGlobalEmergencySeq ||
      sess.cancelSeq !== startCancelSeq ||
      sessionsByBindingId.get(sess.bindingId) !== sess
    ) {
      if (typeof onWindowFrameClear === "function") {
        try { onWindowFrameClear(sess.bindingId); } catch (_e) {}
      }
      return {
        ok: false,
        errorCode: !isEnabled() ? "computer_use_not_enabled" : "session_binding_invalidated",
        error: "Window binding was invalidated while observing.",
      };
    }

    // Fail if ALL requested observation channels failed
    const shotOk = Boolean(includeScreenshot && shotRes && shotRes.ok);
    const treeOk = Boolean(includeUiTree && treeRes && treeRes.ok);
    if ((includeScreenshot && !shotOk) && (!includeUiTree || !treeOk)) {
      return {
        ok: false,
        errorCode: shotRes?.errorCode || treeRes?.errorCode || "window_observe_failed",
        error: shotRes?.error || treeRes?.error || "Failed to observe bound window.",
      };
    }
    if (!includeScreenshot && includeUiTree && !treeOk) {
      return {
        ok: false,
        errorCode: treeRes?.errorCode || "ax_tree_unavailable",
        error: treeRes?.error || "Failed to inspect bound window AX tree.",
      };
    }

    // Advance frameSeq only if unchanged since start (keeps concurrent stale ops rejected cleanly)
    if (sess.frameSeq === startFrameSeq) {
      sess.frameSeq += 1;
    }
    const newFrameGen = makeSessionFrameGeneration(sess);
    sess.elementRefs.clear();
    sess.elementRefFrameSeq = sess.frameSeq;

    let sanitizedNodes = [];
    if (treeOk && Array.isArray(treeRes.nodes)) {
      for (const node of treeRes.nodes) {
        if (!node || typeof node !== "object") continue;
        if (node.secure === true) {
          sanitizedNodes.push({
            element_ref: null,
            role: node.role || "AXSecureTextField",
            subrole: node.subrole || "",
            secure: true,
            actionable: false,
            supported_actions: [],
          });
          continue;
        }
        const actions = Array.isArray(node.supported_actions) ? node.supported_actions.filter((a) => typeof a === "string") : [];
        const refId = actions.length > 0 ? `el_${crypto.randomBytes(4).toString("hex")}` : null;
        if (refId && Array.isArray(node.path)) {
          const nodeFrame = (node.frame && typeof node.frame === "object")
            ? Object.freeze({
                screen_x: Number(node.frame.screen_x),
                screen_y: Number(node.frame.screen_y),
                width: Number(node.frame.width),
                height: Number(node.frame.height),
                visible_on_screen: node.frame.visible_on_screen !== false,
                visibility_reason: typeof node.frame.visibility_reason === "string" ? node.frame.visibility_reason : "visible",
              })
            : null;
          sess.elementRefs.set(refId, Object.freeze({
            refId,
            path: Object.freeze(node.path.slice()),
            role: typeof node.role === "string" ? node.role : "",
            subrole: typeof node.subrole === "string" ? node.subrole : "",
            identifier: typeof node.identifier === "string" ? node.identifier : "",
            title: typeof node.title === "string" ? node.title : "",
            frame: nodeFrame,
            supportedActions: Object.freeze(actions.slice()),
            secure: false,
          }));
        }
        sanitizedNodes.push({
          element_ref: refId,
          depth: node.depth,
          role: node.role || "",
          ...(node.subrole ? { subrole: node.subrole } : {}),
          ...(node.identifier ? { identifier: node.identifier } : {}),
          ...(node.title ? { title: node.title } : {}),
          ...(node.description ? { description: node.description } : {}),
          enabled: Boolean(node.enabled),
          focused: Boolean(node.focused),
          secure: false,
          ...(node.value !== undefined ? { value: node.value } : {}),
          ...(node.frame ? { frame: node.frame } : {}),
          supported_actions: actions,
        });
      }
    }

    const displayId = sess.pinnedTarget.display_id || "";
    const targetDisp = resolveTargetDisplay(displayId || null);

    // Derive honest live pointer anchor for this observed window (never draw on occluded/minimized window!)
    let observePointerAnchor = { visibleOnScreen: false, visibilityReason: "bounds_unavailable" };
    if (treeOk) {
      const winVisible = treeRes.window_visible_on_screen !== false;
      const winVisReason = typeof treeRes.window_visibility_reason === "string"
        ? treeRes.window_visibility_reason
        : (winVisible ? "visible" : "window_minimized_or_offscreen");
      let chosen = null;
      for (const n of sanitizedNodes) {
        if (!n.secure && n.element_ref && n.frame && n.frame.visible_on_screen !== false &&
            Number.isFinite(Number(n.frame.screen_x)) && Number.isFinite(Number(n.frame.screen_y))) {
          chosen = {
            visibleOnScreen: true,
            visibilityReason: "visible",
            screenX: Number(n.frame.screen_x) + (Number(n.frame.width) || 0) / 2,
            screenY: Number(n.frame.screen_y) + (Number(n.frame.height) || 0) / 2,
          };
          break;
        }
      }
      if (chosen) {
        observePointerAnchor = chosen;
      } else if (winVisible && treeRes.window_bounds && Number(treeRes.window_bounds.width) > 0 && Number(treeRes.window_bounds.height) > 0) {
        observePointerAnchor = {
          visibleOnScreen: true,
          visibilityReason: "visible",
          screenX: Number(treeRes.window_bounds.x) + Number(treeRes.window_bounds.width) / 2,
          screenY: Number(treeRes.window_bounds.y) + Number(treeRes.window_bounds.height) / 2,
        };
      } else {
        observePointerAnchor = {
          visibleOnScreen: false,
          visibilityReason: winVisReason,
        };
      }
    }

    const shotBounds = (shotOk && Number(shotRes.logical_width) > 0 && Number(shotRes.logical_height) > 0)
      ? {
          x: Number(shotRes.origin_x) || 0,
          y: Number(shotRes.origin_y) || 0,
          width: Number(shotRes.logical_width),
          height: Number(shotRes.logical_height),
        }
      : null;
    const liveBounds = (treeOk && treeRes.window_bounds && Number(treeRes.window_bounds.width) > 0 && Number(treeRes.window_bounds.height) > 0)
      ? treeRes.window_bounds
      : (shotBounds || sess.bounds);
    if (liveBounds) {
      sess.bounds = liveBounds;
    }
    const winVisibleNow = treeOk ? (treeRes.window_visible_on_screen !== false) : (sess.lastVisibleOnScreen !== false);
    const winVisReasonNow = treeOk
      ? (typeof treeRes.window_visibility_reason === "string"
        ? treeRes.window_visibility_reason
        : (winVisibleNow ? "visible" : "window_minimized_or_offscreen"))
      : (sess.lastVisibilityReason || "visible");
    const winOccludersNow = (treeOk && Array.isArray(treeRes.window_occluder_rects))
      ? treeRes.window_occluder_rects
      : (Array.isArray(sess.lastOccluderRects) ? sess.lastOccluderRects : []);
    const winEdgeSegsNow = (treeOk && Array.isArray(treeRes.window_visible_edge_segments))
      ? treeRes.window_visible_edge_segments
      : (Array.isArray(sess.lastVisibleEdgeSegments) ? sess.lastVisibleEdgeSegments : null);
    const winGlowSegsNow = (treeOk && Array.isArray(treeRes.window_glow_edge_segments))
      ? treeRes.window_glow_edge_segments
      : (Array.isArray(sess.lastGlowEdgeSegments) ? sess.lastGlowEdgeSegments : null);
    sess.lastVisibleOnScreen = winVisibleNow;
    sess.lastVisibilityReason = winVisReasonNow;
    sess.lastOccluderRects = winOccludersNow;
    sess.lastVisibleEdgeSegments = winEdgeSegsNow;
    sess.lastGlowEdgeSegments = winGlowSegsNow;

    const settledFramePhase = sess.humanControlState === "paused_for_human" ? "paused" : "bound";
    sess.activeVisualPhase = settledFramePhase;
    sess.activeActionName = null;
    let windowBorder = null;
    if (typeof onWindowFrameUpdate === "function") {
      try {
        windowBorder = onWindowFrameUpdate(sess.bindingId, {
          bounds: liveBounds,
          phase: settledFramePhase,
          actionName: null,
          collaborationActive: sess.humanControlState === "collaborating",
          visibleOnScreen: winVisibleNow,
          visibilityReason: winVisReasonNow,
          occluderRects: winOccludersNow,
          visibleEdgeSegments: winEdgeSegsNow,
          glowEdgeSegments: winGlowSegsNow,
          displayId,
        });
      } catch (_e) {
        windowBorder = null;
      }
    }

    let pointerIndicator = null;
    if (typeof onWindowPointerUpdate === "function" && sess.humanControlState !== "paused_for_human") {
      try {
        pointerIndicator = onWindowPointerUpdate(sess.bindingId, {
          anchor: observePointerAnchor,
          actionPhase: "observe",
          ripple: false,
        });
      } catch (_e) {
        pointerIndicator = null;
      }
    }

    let windowActionDraining = false;
    for (const activeOp of drainingByTargetKey.values()) {
      if (targetsPotentiallyOverlap(activeOp.pinnedTarget, sess.pinnedTarget)) {
        windowActionDraining = true;
        break;
      }
    }

    const prevInterruptedDispatched = Boolean(sess.lastInterruptedDispatched);
    if (humanReleased && prevInterruptedDispatched) {
      // Fresh post-release observation completed: surface flag once to caller so it verifies post-state,
      // then clear latch for subsequent steps.
      sess.lastInterruptedDispatched = false;
    }

    return {
      ok: true,
      mode: "independent_window",
      binding_id: sess.bindingId,
      session_frame_generation: newFrameGen,
      human_control_state: sess.humanControlState,
      collaboration_active: sess.humanControlState === "collaborating",
      requires_user_choice: sess.humanControlState === "paused_for_human",
      human_released: Boolean(humanReleased),
      human_yield_remaining_ms: Math.max(0, sess.humanYieldUntilMs - now()),
      previous_interrupted_dispatched: prevInterruptedDispatched,
      targetDisplay: targetDisp,
      ...(pointerIndicator ? { pointer_indicator: pointerIndicator } : {}),
      ...(windowBorder ? { window_border: windowBorder } : {}),
      window: {
        pid: sess.pinnedTarget.pid,
        window_id: sess.pinnedTarget.window_id,
        app_name: sess.appName || "",
        bundle_id: sess.bundleId || "",
        title: (treeOk && treeRes.window_title) ? treeRes.window_title : sess.pinnedTarget.window_title,
        display_id: displayId,
        action_draining: windowActionDraining,
        ...(sess.lastLateDrain ? { last_late_drain: sess.lastLateDrain } : {}),
        bounds: liveBounds || sess.bounds,
      },
      ...(includeScreenshot
        ? (shotOk
            ? {
                screenshot: {
                  ok: true,
                  base64: shotRes.base64,
                  mime_type: shotRes.mime_type || "image/png",
                  origin_x: shotRes.origin_x,
                  origin_y: shotRes.origin_y,
                  logical_width: shotRes.logical_width,
                  logical_height: shotRes.logical_height,
                  image_width: shotRes.image_width,
                  image_height: shotRes.image_height,
                  scale_factor: shotRes.scale_factor,
                  coordinate_space: shotRes.coordinate_space || "window_logical",
                },
              }
            : {
                screenshot: {
                  ok: false,
                  error_code: shotRes?.errorCode || "capture_failed",
                  error: shotRes?.error || "Window screenshot unavailable.",
                },
              })
        : {}),
      ...(includeUiTree
        ? (treeOk
            ? {
                ui_tree: {
                  ok: true,
                  direct_ui_capable: Boolean(treeRes.direct_ui_capable),
                  only_system_window_chrome: Boolean(treeRes.only_system_window_chrome),
                  ...(typeof treeRes.ax_activation === "string" ? { ax_activation: treeRes.ax_activation } : {}),
                  truncated: Boolean(treeRes.truncated),
                  secure_fields_redacted: Number(treeRes.secure_fields_redacted) || 0,
                  node_count: sanitizedNodes.length,
                  actionable_count: sess.elementRefs.size,
                  nodes: sanitizedNodes,
                },
              }
            : {
                ui_tree: {
                  ok: false,
                  direct_ui_capable: false,
                  error_code: treeRes?.errorCode || "ax_tree_unavailable",
                  error: treeRes?.error || "AX UI tree unavailable for this window.",
                },
              })
        : {}),
    };
  }

  async function executeWindowAction(rawArgs = {}, meta = {}) {
    const preReject = (code, error, extra = {}) => ({
      ok: false,
      mode: "independent_window",
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      side_effect_possible: false,
      retry_safe: true,
      outcome_state: "rejected_before_dispatch",
      ...extra,
    });

    if (!windowDirectUiEnabled) {
      return preReject("window_direct_ui_disabled", "Window-scoped independent Direct-UI mode is disabled.");
    }
    if (isDestroyed()) {
      return preReject("controller_destroyed", "Computer Use controller has been destroyed.");
    }
    if (!isEnabled()) {
      return preReject("computer_use_not_enabled", "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。");
    }
    if (typeof normalizeWindowActionArgs !== "function") {
      return preReject("window_direct_ui_unsupported", "Window action parser is not wired.");
    }
    const parsed = normalizeWindowActionArgs(rawArgs, platform);
    if (!parsed.ok) {
      return preReject(parsed.errorCode || "invalid_arguments", parsed.error || "Invalid window_action arguments.");
    }

    const auth = resolveAuthorizedSession(parsed.binding_id, meta.sessionOwner);
    if (!auth.ok) return preReject(auth.errorCode, auth.error);
    const sess = auth.session;
    if (sess.kind !== "product_window") {
      return preReject("invalid_binding_kind", "Binding is not a product window session.");
    }

    const isCoordAction = Boolean(parsed.is_coord_action);
    const isKeyboardAction = Boolean(parsed.is_keyboard_action);

    for (const existingOp of drainingByTargetKey.values()) {
      const samePidKeyboardConflict = (isKeyboardAction || existingOp.isKeyboardAction) &&
        existingOp.pinnedTarget.pid === sess.pinnedTarget.pid;
      if (existingOp.timedOut && (targetsPotentiallyOverlap(existingOp.pinnedTarget, sess.pinnedTarget) || samePidKeyboardConflict)) {
        return preReject(
          existingOp.sessionKey === sess.owner.session_key ? "control_busy" : "target_window_conflict",
          "该窗口前一次超时操作尚未排空，已锁定禁止并发。",
          { window_draining: true, recovery_guidance: "wait_drain_and_reobserve" },
        );
      }
    }

    const currentGen = makeSessionFrameGeneration(sess);
    // System-enforced human-AI collaboration gate:
    // - While paused_for_human, NEVER allow window_action without explicit user authorization via
    //   window_observe(collaboration_decision='allow_for_binding').
    // - While collaborating, NEVER interrupt active real-time human input on this window; yield cleanly.
    if (sess.humanControlState === "paused_for_human") {
      return preReject(
        "human_collaboration_required",
        "该窗口因真人操作已暂停（绑定已保留）。请先通过 ask_user_question 询问用户是否允许继续协作；获批后调用 local_computer_window_observe(collaboration_decision='allow_for_binding', wait_for_human_release=true) 再继续，或按用户选择保持暂停/解绑。",
        {
          binding_id: sess.bindingId,
          binding_preserved: true,
          human_control_state: "paused_for_human",
          collaboration_active: false,
          requires_user_choice: true,
          interrupted_dispatched: Boolean(sess.lastInterruptedDispatched),
          resume_policy: sess.lastInterruptedDispatched ? "verify_post_state_no_blind_retry" : "reobserve_before_continue",
          human_yield_remaining_ms: Math.max(0, sess.humanYieldUntilMs - now()),
          session_frame_generation: currentGen,
        },
      );
    }
    if (sess.humanControlState === "collaborating" && now() < sess.humanYieldUntilMs) {
      return preReject(
        "human_input_active_yield",
        "协作模式下检测到真人正在操作此窗口，已自动让开（无需重复询问）。请调用 local_computer_window_observe(wait_for_human_release=true) 等待真人停手并重新观察后再继续。",
        {
          binding_id: sess.bindingId,
          binding_preserved: true,
          human_control_state: "collaborating",
          collaboration_active: true,
          requires_user_choice: false,
          interrupted_dispatched: Boolean(sess.lastInterruptedDispatched),
          resume_policy: sess.lastInterruptedDispatched ? "verify_post_state_no_blind_retry" : "reobserve_before_continue",
          human_yield_remaining_ms: Math.max(1, sess.humanYieldUntilMs - now()),
          session_frame_generation: currentGen,
        },
      );
    }
    if (parsed.expected_session_frame_generation !== currentGen) {
      return preReject(
        "stale_frame_generation",
        "窗口观测代际已过期，请先重新调用 local_computer_window_observe 获取最新界面与控件。",
        { session_frame_generation: currentGen },
      );
    }

    let anchor = null;
    if (isCoordAction) {
      if (sess.pinnedTarget.pid === process.pid) {
        return preReject(
          "self_process_input_denied",
          "禁止对 FlopsDesktop 自身进程窗口执行独立坐标输入。",
        );
      }
      if (!Number.isSafeInteger(sess.pinnedTarget.window_id) || sess.pinnedTarget.window_id <= 0) {
        return preReject(
          "missing_target_identity",
          "绑定窗口缺少稳定的 OS window_id，无法执行窗口局部坐标操作。",
        );
      }
      const b = sess.bounds;
      if (b && Number(b.width) > 0 && Number(b.height) > 0) {
        const inside = (px, py) => px >= 0 && py >= 0 && px < Number(b.width) && py < Number(b.height);
        if (parsed.action === "drag") {
          if (!inside(parsed.from_x, parsed.from_y) || !inside(parsed.to_x, parsed.to_y)) {
            return preReject(
              "out_of_bounds",
              `拖拽坐标超出当前窗口逻辑范围 (${b.width}x${b.height})，请先重新调用 local_computer_window_observe。`,
              { session_frame_generation: currentGen, window_bounds: b },
            );
          }
        } else if (!inside(parsed.x, parsed.y)) {
          return preReject(
            "out_of_bounds",
            `点击坐标 (${parsed.x}, ${parsed.y}) 超出当前窗口逻辑范围 (${b.width}x${b.height})，请先重新调用 local_computer_window_observe。`,
            { session_frame_generation: currentGen, window_bounds: b },
          );
        }
      }
    } else if (isKeyboardAction) {
      if (sess.pinnedTarget.pid === process.pid) {
        return preReject(
          "self_process_input_denied",
          "禁止对 FlopsDesktop 自身进程窗口执行独立键盘输入。",
        );
      }
      if (!Number.isSafeInteger(sess.pinnedTarget.window_id) || sess.pinnedTarget.window_id <= 0) {
        return preReject(
          "missing_target_identity",
          "绑定窗口缺少稳定的 OS window_id，无法执行独立窗口键盘操作。",
        );
      }
      if (parsed.has_click_point) {
        const b = sess.bounds;
        if (b && Number(b.width) > 0 && Number(b.height) > 0) {
          if (parsed.x < 0 || parsed.y < 0 || parsed.x >= Number(b.width) || parsed.y >= Number(b.height)) {
            return preReject(
              "out_of_bounds",
              `定位点击坐标 (${parsed.x}, ${parsed.y}) 超出当前窗口逻辑范围 (${b.width}x${b.height})，请先重新调用 local_computer_window_observe。`,
              { session_frame_generation: currentGen, window_bounds: b },
            );
          }
        }
      }
      for (const other of sessionsByBindingId.values()) {
        if (
          !other.disposed &&
          other.bindingId !== sess.bindingId &&
          other.pinnedTarget.pid === sess.pinnedTarget.pid
        ) {
          return preReject(
            "same_pid_keyboard_window_ambiguous",
            "同一进程（PID）存在多个并行绑定窗口；macOS CGEventPostToPid 键盘事件会路由到该进程最近活跃窗口而无法区分同进程多窗，已安全拒绝以防串窗输入。",
            { fallback_refused: true },
          );
        }
      }
    } else {
      if (sess.elementRefFrameSeq !== sess.frameSeq || !sess.elementRefs.has(parsed.element_ref)) {
        return preReject(
          "element_ref_not_found",
          "指定的 element_ref 不存在或已过期，请重新观察当前绑定窗口。",
          { session_frame_generation: currentGen },
        );
      }
      anchor = sess.elementRefs.get(parsed.element_ref);
      if (anchor.secure) {
        return preReject("secure_field_denied", "禁止对密码/安全输入框执行独立控件操作。");
      }
      if (!anchor.supportedActions.includes(parsed.action)) {
        return preReject(
          "independent_action_unsupported",
          `目标控件（${anchor.role || "unknown"}）不支持独立动作 '${parsed.action}'；绝不静默退回真人鼠标。确需共享真实硬件键鼠时请显式使用 control_mode='shared_hardware'。`,
          {
            supported_actions: [...anchor.supportedActions],
            fallback_refused: true,
          },
        );
      }
    }

    const backend = getBackend();
    if (isCoordAction) {
      if (
        !backend ||
        typeof backend.performScopedWindowCoordAction !== "function" ||
        typeof backend.cancelScopedDirectUi !== "function" ||
        typeof backend.drainTakeoverSignals !== "function"
      ) {
        return preReject(
          "window_coord_action_unsupported",
          "当前桌面端原生后端不支持窗口局部独立坐标操作，拒绝静默退回真实鼠标；确需共享真实硬件键鼠时请显式使用 control_mode='shared_hardware'。",
          { fallback_refused: true },
        );
      }
    } else if (isKeyboardAction) {
      if (
        !backend ||
        typeof backend.performScopedWindowKeyboardAction !== "function" ||
        typeof backend.cancelScopedDirectUi !== "function" ||
        typeof backend.drainTakeoverSignals !== "function"
      ) {
        return preReject(
          "window_keyboard_action_unsupported",
          "当前桌面端原生后端不支持独立绑定窗口键盘输入，拒绝静默退回共享真实键鼠；确需共享真实硬件键鼠时请显式使用 control_mode='shared_hardware'。",
          { fallback_refused: true },
        );
      }
    } else if (
      !backend ||
      typeof backend.performScopedAxAction !== "function" ||
      typeof backend.cancelScopedDirectUi !== "function" ||
      typeof backend.drainTakeoverSignals !== "function"
    ) {
      return preReject(
        "window_direct_ui_unsupported",
        "当前桌面端原生后端不支持独立语义窗口操作，拒绝静默退回真实鼠标。",
        { fallback_refused: true },
      );
    }

    if (isSharedV2Active() || isExclusiveDirectUiBusy()) {
      return preReject("shared_control_active", "当前正在执行共享硬件键鼠操作，已拒绝并发独立窗口操作。");
    }

    const tid = String(meta.taskId || rawArgs.task_id || "").trim();
    if (tid && sess.cancelledTaskIds.has(tid)) {
      return preReject("cancelled", "该窗口操作任务在派发前已被取消。");
    }

    const targetDisp = resolveTargetDisplay(sess.pinnedTarget.display_id || null);
    if (!targetDisp || typeof targetDisp !== "object") {
      return preReject("target_display_unavailable", "Unable to resolve target display for visible HUD / emergency stop.");
    }
    const targetDispId = targetDisp.display_id != null ? String(targetDisp.display_id) : "primary";

    const targetKey = sess.pinnedTarget.canonical_target_key;
    for (const existingOp of drainingByTargetKey.values()) {
      const samePidKeyboardConflict = (isKeyboardAction || existingOp.isKeyboardAction) &&
        existingOp.pinnedTarget.pid === sess.pinnedTarget.pid;
      if (targetsPotentiallyOverlap(existingOp.pinnedTarget, sess.pinnedTarget) || samePidKeyboardConflict) {
        return preReject(
          existingOp.sessionKey === sess.owner.session_key ? "control_busy" : "target_window_conflict",
          existingOp.timedOut
            ? "该窗口前一次超时操作尚未排空，已锁定禁止并发。"
            : (samePidKeyboardConflict
                ? "同一进程窗口已有另一项独立键盘/输入操作在途，已拒绝并发以防串窗。"
                : "该窗口已有另一项独立操作在途。"),
        );
      }
    }

    const operationId = `wui_${crypto.randomBytes(8).toString("hex")}`;
    const startGlobalEmergencySeq = globalEmergencySeq;
    const startSessionCancelSeq = sess.cancelSeq;
    const effectiveTimeoutMs = (isCoordAction && parsed.action === "drag")
      ? Math.max(parsed.timeout_ms, Math.min(5000, (parsed.duration_ms || 320) + 1000))
      : parsed.timeout_ms;
    const deadlineMs = now() + effectiveTimeoutMs;

    const opRecord = {
      operationId,
      bindingId: sess.bindingId,
      sessionKey: sess.owner.session_key,
      taskId: tid,
      pinnedTarget: sess.pinnedTarget,
      targetKey,
      displayId: targetDispId,
      isKeyboardAction,
      startedAt: now(),
      deadlineMs,
      cancelled: false,
      cancelReason: "",
      cancelDiagnosticStage: null,
      cancelSent: false,
      takeoverEvidence: null,
      abortWaiters: new Set(),
      timedOut: false,
      settled: false,
    };

    activeOpsByOpId.set(operationId, opRecord);
    drainingByTargetKey.set(targetKey, opRecord);

    const shouldAbort = () => (
      isDestroyed() ||
      !isEnabled() ||
      sess.disposed ||
      opRecord.cancelled ||
      opRecord.timedOut ||
      globalEmergencySeq !== startGlobalEmergencySeq ||
      sess.cancelSeq !== startSessionCancelSeq ||
      Boolean(tid && sess.cancelledTaskIds.has(tid)) ||
      isSharedV2Active() ||
      isExclusiveDirectUiBusy()
    );

    const releaseEarly = (hudWasStarted = false) => {
      opRecord.settled = true;
      activeOpsByOpId.delete(operationId);
      if (drainingByTargetKey.get(targetKey) === opRecord) {
        drainingByTargetKey.delete(targetKey);
      }
      if (activeOpsByOpId.size === 0 && !hasActiveProductBindings()) {
        resetTakeoverWatch(true);
      }
      if (sess.activeVisualPhase === "operating") {
        const nextPhase = sess.humanControlState === "paused_for_human" ? "paused" : "bound";
        sess.activeVisualPhase = nextPhase;
        sess.activeActionName = null;
        pushProductWindowFrameState(sess, { phaseOverride: nextPhase, actionNameOverride: null });
      }
      if (hudWasStarted) {
        onScopedOpFinish(operationId, {
          dispatched: false,
          ok: false,
          disabled: !isEnabled() || globalEmergencySeq !== startGlobalEmergencySeq,
        });
      }
    };

    const buildTakeoverExtra = (code, wasDispatched) => {
      if (!isHumanTakeoverCode(code)) return {};
      recordHumanPhysicalInputOnBinding(sess, code, {
        dispatched: Boolean(wasDispatched),
        actionName: parsed.action,
        operationId,
        bumpFrame: false,
      });
      return {
        binding_id: sess.bindingId,
        binding_preserved: true,
        human_control_state: sess.humanControlState,
        collaboration_active: sess.humanControlState === "collaborating",
        requires_user_choice: sess.humanControlState === "paused_for_human",
        interrupted_dispatched: Boolean(wasDispatched),
        resume_policy: wasDispatched ? "verify_post_state_no_blind_retry" : "reobserve_before_continue",
        human_yield_remaining_ms: Math.max(0, sess.humanYieldUntilMs - now()),
        session_frame_generation: makeSessionFrameGeneration(sess),
      };
    };

    const decorateTakeoverReason = (code, defaultMsg) => {
      if (code === "human_keyboard_conservative_pause") {
        return {
          errorCode: code,
          keyboard_target_attribution: "unproven_event_time_target",
          error: sess.humanControlState === "collaborating"
            ? "协作模式下检测到物理键盘输入（当前 macOS HID 监听无法排除落入本窗口），已自动让开；请等待真人停手并重新观察后再继续。"
            : "物理键盘事件在当前 macOS HID 监听路径下未携带可靠的事件时刻目标窗口信息，无法排除键入落入本目标窗口，已暂停本窗口并保留绑定，等待用户选择是否继续协作。",
        };
      }
      if (code === "human_window_priority") {
        return {
          errorCode: code,
          error: sess.humanControlState === "collaborating"
            ? "协作模式下检测到真人正在操作此目标窗口，已自动让开（其它绑定窗口不受影响）；请等待真人停手并重新观察后再继续。"
            : "检测到真人正在操作此目标窗口，已暂停本窗口并保留绑定（其它绑定窗口不受影响），请询问用户是否允许继续协作。",
        };
      }
      return { errorCode: code, error: defaultMsg };
    };

    // 1. Pre-flight backend health & watch activation
    const preStatus = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (!preStatus || preStatus.faultListenerLost || preStatus.listenerHealthy === false) {
      releaseEarly(false);
      return preReject("input_listener_unavailable", "物理输入监听已故障，已 fail-closed 拒绝独立窗口操作。");
    }
    if (preStatus?.sessionLocked || preStatus?.secureInputActive) {
      releaseEarly(false);
      return preReject(
        preStatus.sessionLocked ? "session_locked" : "secure_input_active",
        preStatus.sessionLocked ? "系统处于锁屏态。" : "系统处于安全输入态。",
      );
    }

    const initDrain = await enqueueSerializedDrain(() => runTakeoverDrainPass({
      ensureWatch: !watchActive,
      includeLiveFg: hasActiveInternalAcceptanceOps(),
      abortOpsOnFailure: false,
      drainStage: "js_init_drain",
    }));
    if (!initDrain || initDrain.ok !== true || !initDrain.cursor || shouldAbort() || now() >= deadlineMs) {
      const code = !isEnabled()
        ? "computer_use_not_enabled"
        : (now() >= deadlineMs ? "operation_timeout" : (opRecord.cancelReason || initDrain?.errorCode || "takeover_signal_unavailable"));
      const takeoverExtra = buildTakeoverExtra(code, false);
      releaseEarly(false);
      const dec = decorateTakeoverReason(code, "独立窗口操作在派发前被安全接管或监控校验拦截。");
      return preReject(dec.errorCode, dec.error, {
        ...takeoverExtra,
        ...(dec.keyboard_target_attribution ? { keyboard_target_attribution: dec.keyboard_target_attribution } : {}),
        ...(opRecord.takeoverDiagnostic ? { takeover_diagnostic: opRecord.takeoverDiagnostic } : {}),
      });
    }

    // 2. Ensure visible Emergency Stop HUD on target display (stop_only: independent mode uses window-scoped border, NEVER fullscreen border!)
    let hudStarted = false;
    // NEVER place typed text contents into HUD metadata (privacy)!
    const hudMeta = {
      app_name: sess.appName || "",
      action: parsed.action,
      element_title: isCoordAction
        ? (parsed.action === "drag"
            ? `(${Math.round(parsed.from_x)},${Math.round(parsed.from_y)})→(${Math.round(parsed.to_x)},${Math.round(parsed.to_y)})`
            : `(${Math.round(parsed.x)},${Math.round(parsed.y)})`)
        : (isKeyboardAction
            ? (parsed.action === "press_key"
                ? `${Array.isArray(parsed.modifiers) && parsed.modifiers.length ? `${parsed.modifiers.join("+")}+` : ""}${parsed.key}`
                : (parsed.has_click_point ? `(${Math.round(parsed.x)},${Math.round(parsed.y)}) 键盘输入` : "键盘输入"))
            : (anchor.title || anchor.identifier || anchor.role)),
    };
    if (typeof ensureHudStopReady === "function") {
      const hudWaitMs = Math.max(100, Math.min(1500, deadlineMs - now()));
      const hudReady = await ensureHudStopReady(operationId, hudMeta, targetDisp, {
        command: "window_action",
        allowMultiDisplay: true,
        borderMode: "stop_only",
        timeoutMs: hudWaitMs,
        shouldAbort,
      });
      hudStarted = Boolean(hudReady?.registered);
      if (!hudReady?.ok) {
        releaseEarly(hudStarted);
        return preReject(hudReady?.errorCode || "hud_stop_unavailable", hudReady?.error || "紧急停止提示未能就绪，拒绝派发。");
      }
    } else {
      onScopedOpStart(operationId, hudMeta, targetDisp, "window_action", { allowMultiDisplay: true, borderMode: "stop_only" });
      hudStarted = true;
    }

    // Elevate THIS bound window's frame to active "operating" state during dispatch
    sess.activeVisualPhase = "operating";
    sess.activeActionName = parsed.action;
    pushProductWindowFrameState(sess, { phaseOverride: "operating", actionNameOverride: parsed.action });

    // Update this session's independent visual pointer pre-dispatch from observed frame ONLY if visible (never over occluding window!)
    // Strictly a visual indicator — never proof of OS event delivery.
    let pointerIndicator = null;
    if (typeof onWindowPointerUpdate === "function") {
      let preAnchor = null;
      if ((isCoordAction || (isKeyboardAction && parsed.has_click_point)) && sess.bounds && Number.isFinite(sess.bounds.x) && Number.isFinite(sess.bounds.y)) {
        const localX = (isCoordAction && parsed.action === "drag") ? parsed.from_x : parsed.x;
        const localY = (isCoordAction && parsed.action === "drag") ? parsed.from_y : parsed.y;
        const screenX = sess.bounds.x + localX;
        const screenY = sess.bounds.y + localY;
        const occluders = Array.isArray(sess.lastOccluderRects) ? sess.lastOccluderRects : [];
        const covered = occluders.some((r) => (
          r &&
          Number.isFinite(r.x) && Number.isFinite(r.y) &&
          Number.isFinite(r.width) && Number.isFinite(r.height) &&
          screenX >= r.x && screenX <= r.x + r.width &&
          screenY >= r.y && screenY <= r.y + r.height
        ));
        preAnchor = (sess.lastVisibleOnScreen !== false && !covered)
          ? { visibleOnScreen: true, visibilityReason: "visible", screenX, screenY }
          : {
              visibleOnScreen: false,
              visibilityReason: covered ? "target_point_occluded" : (sess.lastVisibilityReason || "window_minimized_or_offscreen"),
            };
      } else if (anchor && anchor.frame) {
        preAnchor = anchor.frame.visible_on_screen === true &&
          Number.isFinite(anchor.frame.screen_x) &&
          Number.isFinite(anchor.frame.screen_y)
          ? {
              visibleOnScreen: true,
              visibilityReason: "visible",
              screenX: anchor.frame.screen_x + (anchor.frame.width || 0) / 2,
              screenY: anchor.frame.screen_y + (anchor.frame.height || 0) / 2,
            }
          : {
              visibleOnScreen: false,
              visibilityReason: anchor.frame.visibility_reason || "target_point_occluded",
            };
      }
      if (preAnchor) {
        try {
          pointerIndicator = onWindowPointerUpdate(sess.bindingId, {
            anchor: preAnchor,
            actionPhase: parsed.action,
            ripple: false,
          });
        } catch (_e) {
          pointerIndicator = null;
        }
      }
    }

    // 3. Post-HUD-ready takeover signal verification (physical input ONLY for product_window)
    const preDispatchDrain = await enqueueSerializedDrain(() => runTakeoverDrainPass({
      ensureWatch: false,
      includeLiveFg: hasActiveInternalAcceptanceOps(),
      abortOpsOnFailure: true,
      drainStage: "js_pre_dispatch_drain",
    }));
    if (
      !preDispatchDrain ||
      preDispatchDrain.ok !== true ||
      !preDispatchDrain.cursor ||
      shouldAbort() ||
      now() >= deadlineMs ||
      !takeoverCursor ||
      sessionsByBindingId.get(sess.bindingId) !== sess ||
      makeSessionFrameGeneration(sess) !== currentGen
    ) {
      const code = !isEnabled()
        ? "computer_use_not_enabled"
        : (now() >= deadlineMs ? "operation_timeout" : (opRecord.cancelReason || preDispatchDrain?.errorCode || "cancelled"));
      const takeoverExtra = buildTakeoverExtra(code, false);
      releaseEarly(hudStarted);
      const dec = decorateTakeoverReason(code, "独立窗口操作在派发前被接管或取消。");
      return preReject(dec.errorCode, dec.error, {
        ...takeoverExtra,
        ...(dec.keyboard_target_attribution ? { keyboard_target_attribution: dec.keyboard_target_attribution } : {}),
        ...(opRecord.takeoverDiagnostic ? { takeover_diagnostic: opRecord.takeoverDiagnostic } : {}),
      });
    }

    const baselineSignalSeq = takeoverCursor.seq;
    const baselineMonitorGen = takeoverCursor.monitorGen;

    // 4. Native single dispatch with watchdog & undrained target lock
    // NOTE: For product_window sessions pinned by immutable OS (pid, window_id),
    // do NOT pass bind-time CGWindowName as windowTitle: kCGWindowName frequently differs
    // from AX kAXTitleAttribute (hidden titlebars, subtitles, dynamic tab titles) and causes
    // false target_not_found even though (pid, windowNumber) matches uniquely (consistent with
    // observeBoundWindow!). Internal acceptance bindings keep their strict title/identifier checks.
    let jsWatchdog = null;
    let resolvedByWatchdog = false;
    const computePrivacySafeTimingMs = (wt) => {
      if (!wt || typeof wt !== "object") return null;
      try {
        const enter = typeof wt.enterNs === "string" && /^[0-9]{1,20}$/.test(wt.enterNs) ? BigInt(wt.enterNs) : null;
        const exit = typeof wt.exitNs === "string" && /^[0-9]{1,20}$/.test(wt.exitNs) ? BigInt(wt.exitNs) : null;
        const dStart = typeof wt.dispatchStartNs === "string" && /^[0-9]{1,20}$/.test(wt.dispatchStartNs) ? BigInt(wt.dispatchStartNs) : null;
        const dEnd = typeof wt.dispatchEndNs === "string" && /^[0-9]{1,20}$/.test(wt.dispatchEndNs) ? BigInt(wt.dispatchEndNs) : null;
        if (enter === null || exit === null || exit < enter) return null;
        const totalMs = Number((exit - enter) / 1000000n);
        const preDispatchMs = (dStart !== null && dStart >= enter) ? Number((dStart - enter) / 1000000n) : null;
        const dispatchMs = (dStart !== null && dEnd !== null && dEnd >= dStart) ? Number((dEnd - dStart) / 1000000n) : null;
        return {
          total_ms: totalMs,
          ...(preDispatchMs !== null ? { pre_dispatch_ms: preDispatchMs } : {}),
          ...(dispatchMs !== null ? { dispatch_ms: dispatchMs } : {}),
        };
      } catch (_e) {
        return null;
      }
    };

    // Compute native timeout & invoke backend synchronously BEFORE arming jsWatchdog so preflight work
    // inside backend never shifts op.deadlineMs past the JS watchdog headroom!
    const nativeTimeoutMs = Math.max(200, Math.min(effectiveTimeoutMs, Math.max(200, deadlineMs - now())));
    let nativePromise;
    try {
      if (isCoordAction) {
        nativePromise = Promise.resolve(backend.performScopedWindowCoordAction({
          operationId,
          targetKey,
          pid: sess.pinnedTarget.pid,
          windowNumber: sess.pinnedTarget.window_id,
          action: parsed.action,
          ...(parsed.action === "drag"
            ? {
                fromX: parsed.from_x,
                fromY: parsed.from_y,
                toX: parsed.to_x,
                toY: parsed.to_y,
                durationMs: parsed.duration_ms,
                steps: parsed.steps,
              }
            : {
                x: parsed.x,
                y: parsed.y,
                ...(parsed.action === "click" && parsed.click_delivery ? { clickDelivery: parsed.click_delivery } : {}),
              }),
          timeoutMs: nativeTimeoutMs,
          baselineSignalSeq,
          baselineMonitorGen,
          shouldAbort,
        }));
      } else if (isKeyboardAction) {
        nativePromise = Promise.resolve(backend.performScopedWindowKeyboardAction({
          operationId,
          targetKey,
          pid: sess.pinnedTarget.pid,
          windowNumber: sess.pinnedTarget.window_id,
          action: parsed.action,
          ...(parsed.has_click_point ? { x: parsed.x, y: parsed.y } : {}),
          ...(parsed.action === "type"
            ? { text: parsed.text }
            : { keyCode: parsed.key_code, modifierMask: parsed.modifier_mask }),
          timeoutMs: nativeTimeoutMs,
          baselineSignalSeq,
          baselineMonitorGen,
          shouldAbort,
        }));
      } else {
        nativePromise = Promise.resolve(backend.performScopedAxAction({
          operationId,
          targetKey,
          pid: sess.pinnedTarget.pid,
          windowNumber: sess.pinnedTarget.window_id,
          windowTitle: sess.pinnedTarget.window_id > 0 ? "" : sess.pinnedTarget.window_title,
          windowIdentifier: sess.pinnedTarget.window_identifier,
          elementPath: [...anchor.path],
          expectedRole: anchor.role,
          expectedSubrole: anchor.subrole,
          elementIdentifier: anchor.identifier,
          elementTitle: anchor.title,
          action: parsed.action,
          ...(typeof parsed.target_checked === "boolean" ? { targetChecked: parsed.target_checked } : {}),
          ...(typeof parsed.expected_checked === "boolean" ? { expectedChecked: parsed.expected_checked } : {}),
          ...(parsed.value !== undefined ? { value: parsed.value } : {}),
          ...(typeof parsed.expected_value === "string" ? { expectedValue: parsed.expected_value } : {}),
          timeoutMs: nativeTimeoutMs,
          baselineSignalSeq,
          baselineMonitorGen,
          shouldAbort,
        }));
      }
    } catch (syncErr) {
      nativePromise = Promise.reject(syncErr);
    }

    const settledNativePromise = nativePromise.then(
      (val) => ({ ok: true, value: val }),
      (err) => ({ ok: false, error: err }),
    );
    settledNativePromise.then((settled) => {
      opRecord.settled = true;
      activeOpsByOpId.delete(operationId);
      if (drainingByTargetKey.get(targetKey) === opRecord) {
        drainingByTargetKey.delete(targetKey);
      }
      if (activeOpsByOpId.size === 0 && !hasActiveProductBindings()) {
        resetTakeoverWatch(true);
      }
      if (resolvedByWatchdog) {
        // Record strictly privacy-safe late-drain summary so the next observe exposes whether the timed-out
        // op actually dispatched or hung pre-dispatch (zero window titles, text, or coordinates).
        const lateVal = settled?.ok && settled.value && typeof settled.value === "object" ? settled.value : null;
        const lateTiming = computePrivacySafeTimingMs(lateVal?.workerTiming);
        sess.lastLateDrain = Object.freeze({
          operation_id: operationId,
          dispatched: typeof lateVal?.dispatched === "boolean" ? lateVal.dispatched : null,
          ok: typeof lateVal?.ok === "boolean" ? lateVal.ok : false,
          error_code: typeof lateVal?.errorCode === "string" && lateVal.errorCode ? lateVal.errorCode : (settled?.ok ? null : "native_exception"),
          ...(typeof lateVal?.dispatchErrorCode === "string" && lateVal.dispatchErrorCode
            ? { dispatch_error_code: lateVal.dispatchErrorCode }
            : {}),
          ...(lateTiming ? { timing_ms: lateTiming } : {}),
        });
        // Safe recovery after late drain: bump session frame_generation & invalidate elementRefs captured
        // while the timed-out native op was still mutating UI, so callers must re-observe the settled state!
        sess.frameSeq += 1;
        sess.elementRefs?.clear?.();
        if (sess.activeVisualPhase === "operating") {
          sess.activeVisualPhase = "bound";
          sess.activeActionName = null;
          if (!sess.disposed && isEnabled() && !isDestroyed() && typeof onWindowFrameUpdate === "function") {
            try {
              onWindowFrameUpdate(sess.bindingId, {
                bounds: sess.bounds,
                phase: "bound",
                actionName: null,
                visibleOnScreen: sess.lastVisibleOnScreen !== false,
                visibilityReason: sess.lastVisibilityReason || "visible",
                occluderRects: Array.isArray(sess.lastOccluderRects) ? sess.lastOccluderRects : [],
                visibleEdgeSegments: Array.isArray(sess.lastVisibleEdgeSegments) ? sess.lastVisibleEdgeSegments : null,
                glowEdgeSegments: Array.isArray(sess.lastGlowEdgeSegments) ? sess.lastGlowEdgeSegments : null,
                displayId: sess.pinnedTarget.display_id || "",
              });
            } catch (_e) {
              /* ignore */
            }
          }
        }
        if (hudStarted) {
          onScopedOpFinish(operationId, {
            dispatched: true,
            ok: false,
            lateDrained: true,
            disabled: !isEnabled() || globalEmergencySeq !== startGlobalEmergencySeq,
          });
        }
      }
    });

    // Give native AX messaging timeout +1000ms headroom over nativeTimeoutMs so native AXError + timing_ms
    // always settle cleanly before the JS watchdog fires, while strictly bounding genuinely hung workers.
    const jsTimeoutBudgetMs = Math.max(400, nativeTimeoutMs + 1000);
    const watchdogPromise = new Promise((resolve) => {
      jsWatchdog = setTimeout(() => {
        if (opRecord.settled) return;
        resolvedByWatchdog = true;
        opRecord.timedOut = true;
        void cancelScopedOp(opRecord, "timeout");
        resolve({ watchdogTimeout: true });
      }, jsTimeoutBudgetMs);
    });

    const raceOutcome = await Promise.race([
      settledNativePromise.then((res) => ({ watchdogTimeout: false, res })),
      watchdogPromise,
    ]);
    if (jsWatchdog) {
      clearTimeout(jsWatchdog);
      jsWatchdog = null;
    }

    let raw;
    if (raceOutcome.watchdogTimeout) {
      raw = {
        ok: false,
        errorCode: "outcome_unknown",
        error: "独立窗口操作超时未排空，结果未知，禁止自动重试；该窗口保持锁定直至排空。",
        dispatched: true,
        changed: null,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "unknown",
      };
    } else if (!raceOutcome.res.ok) {
      raw = {
        ok: false,
        errorCode: "outcome_unknown",
        error: raceOutcome.res.error?.message || String(raceOutcome.res.error),
        dispatched: true,
        changed: null,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "unknown",
      };
    } else {
      raw = raceOutcome.res.value;
    }

    const dispatched = typeof raw?.dispatched === "boolean" ? raw.dispatched : true;
    const ok = Boolean(raw?.ok === true && (dispatched || raw?.alreadyInTargetState === true));
    if (ok) {
      sess.lastLateDrain = null;
      sess.lastInterruptedDispatched = false;
    }
    const invalidatedDuringRun = Boolean(
      isDestroyed() ||
      !isEnabled() ||
      sess.disposed ||
      globalEmergencySeq !== startGlobalEmergencySeq,
    );

    if (dispatched) {
      sess.frameSeq += 1;
      sess.elementRefs.clear();
      if (invalidatedDuringRun) {
        onScopedOpFinish(operationId, { dispatched: true, ok, disabled: true });
      } else if (!ok) {
        onScopedOpUncertain(operationId, hudMeta, targetDisp, raw?.errorCode || "outcome_unknown", "window_action_uncertain");
        if (!raceOutcome.watchdogTimeout) {
          onScopedOpFinish(operationId, { dispatched: true, ok: false });
        }
      } else {
        onScopedOpFinish(operationId, { dispatched: true, ok: true });
      }
    } else {
      const preemptedByHuman = Boolean(
        opRecord.cancelReason === "human_window_priority" ||
        opRecord.cancelReason === "human_keyboard_conservative_pause",
      );
      onScopedOpFinish(operationId, {
        dispatched: false,
        ok,
        disabled: invalidatedDuringRun,
        preemptedByHuman,
      });
    }

    const humanTakeoverReason = (!dispatched && (
      opRecord.cancelReason === "human_window_priority" ||
      opRecord.cancelReason === "human_keyboard_conservative_pause"
    ))
      ? opRecord.cancelReason
      : null;
    const errCode = ok
      ? undefined
      : (humanTakeoverReason || raw?.errorCode || (dispatched ? "outcome_unknown" : "action_failed"));
    const isTakeoverErr = Boolean(
      isHumanTakeoverCode(opRecord.cancelReason) || isHumanTakeoverCode(errCode),
    );
    const takeoverExtra = (!invalidatedDuringRun && isTakeoverErr)
      ? buildTakeoverExtra(isHumanTakeoverCode(errCode) ? errCode : opRecord.cancelReason, dispatched)
      : {};
    const dec = errCode ? decorateTakeoverReason(errCode, raw?.error || "独立窗口操作失败。") : null;

    // Update this session's independent visual pointer & window border after action settles!
    // When JS watchdog fired while native op is still draining, keep visual phase as "operating" until late drain finishes.
    if (sess.activeVisualPhase === "operating" && !raceOutcome.watchdogTimeout) {
      sess.activeVisualPhase = sess.humanControlState === "paused_for_human" ? "paused" : "bound";
      sess.activeActionName = null;
    }
    let windowBorder = null;
    if (invalidatedDuringRun) {
      if (typeof onWindowPointerClear === "function") {
        try {
          onWindowPointerClear(sess.bindingId, { releaseSlot: false });
        } catch (_e) {
          /* ignore */
        }
      }
      if (typeof onWindowFrameClear === "function") {
        try {
          onWindowFrameClear(sess.bindingId);
        } catch (_e) {
          /* ignore */
        }
      }
      pointerIndicator = {
        visible_on_screen: false,
        visibility_reason: "cleared",
        is_os_hardware_cursor: false,
      };
    } else if (isTakeoverErr) {
      // Preserve binding AND show paused/collaborating border (NEVER silently wipe or unbind on human takeover!).
      const nextPhase = sess.humanControlState === "paused_for_human" ? "paused" : "bound";
      windowBorder = pushProductWindowFrameState(sess, { phaseOverride: nextPhase, actionNameOverride: null });
      pointerIndicator = {
        visible_on_screen: false,
        visibility_reason: "cleared",
        is_os_hardware_cursor: false,
      };
    } else {
      // NOTE: Do NOT let single-point target_point_occluded hide the entire window border!
      // A partially-exposed window whose button point happens to be covered MUST keep its exposed-edge border
      // (while pointer_indicator hides cleanly via raw.pointerAnchor). Only window-level minimized/closed updates here.
      if (raw?.pointerAnchor) {
        const aReason = raw.pointerAnchor.visibilityReason || raw.pointerAnchor.visibility_reason || "";
        if (aReason === "window_minimized_or_offscreen" || aReason === "window_closed") {
          sess.lastVisibleOnScreen = false;
          sess.lastVisibilityReason = aReason;
          sess.lastVisibleEdgeSegments = [];
          sess.lastGlowEdgeSegments = [];
        }
      }
      if (!raceOutcome.watchdogTimeout && !sess.disposed && isEnabled() && !isDestroyed()) {
        windowBorder = pushProductWindowFrameState(sess, {
          phaseOverride: sess.humanControlState === "paused_for_human" ? "paused" : "bound",
          actionNameOverride: null,
        });
      }
      if (typeof onWindowPointerUpdate === "function" && raw?.pointerAnchor && sess.humanControlState !== "paused_for_human") {
        try {
          pointerIndicator = onWindowPointerUpdate(sess.bindingId, {
            anchor: raw.pointerAnchor,
            actionPhase: parsed.action,
            ripple: Boolean(ok && dispatched),
          });
        } catch (_e) {
          /* keep previous indicator */
        }
      }
    }

    let takeoverDiagnostic = opRecord.takeoverDiagnostic || null;
    if (!takeoverDiagnostic && dec && (dec.errorCode === "human_window_priority" || dec.errorCode === "human_keyboard_conservative_pause")) {
      const rawStage = typeof raw?.diagnosticStage === "string" ? raw.diagnosticStage : "";
      const rawDiag = typeof raw?.diagnosticAxError === "string" ? raw.diagnosticAxError : "";
      const triggerSource = rawStage === "native_signal_pointer_hit"
        ? "physical_pointer_hit"
        : (rawStage === "native_signal_pointer_fg"
          ? "physical_pointer_foreground"
          : (dec.errorCode === "human_keyboard_conservative_pause" ? "physical_keyboard" : "native_focus_check"));
      takeoverDiagnostic = Object.freeze({
        stage: rawStage || "native_worker_focused_app",
        trigger_source: triggerSource,
        collision: (rawDiag === "same_window" || rawDiag === "ambiguous_same_pid") ? rawDiag : "same_window",
        signal_kind: null,
        target_is_frontmost_pid: triggerSource === "native_focus_check" ? true : null,
        fg_window_id_known: rawDiag !== "ambiguous_same_pid",
        ...(rawDiag ? { native_diag_code: rawDiag } : {}),
      });
    }

    const timingMs = computePrivacySafeTimingMs(raw?.workerTiming);
    const dispatchErrorCode = typeof raw?.dispatchErrorCode === "string" && raw.dispatchErrorCode
      ? raw.dispatchErrorCode
      : null;
    const stillDraining = Boolean(drainingByTargetKey.get(targetKey) === opRecord && !opRecord.settled);
    let timeoutOrigin = null;
    let recoveryGuidance = null;
    if (!ok && dispatched) {
      if (raceOutcome.watchdogTimeout) {
        timeoutOrigin = "js_watchdog_undrained";
        recoveryGuidance = "wait_drain_and_reobserve";
      } else if (dispatchErrorCode) {
        timeoutOrigin = "native_ax_dispatch_error";
        recoveryGuidance = "reobserve_before_next_action";
      } else if (dec?.errorCode === "outcome_unknown") {
        timeoutOrigin = "native_readback_unconfirmed";
        recoveryGuidance = "reobserve_before_next_action";
      }
    }

    const actionResult = {
      ok,
      mode: "independent_window",
      binding_id: sess.bindingId,
      operation_id: operationId,
      action: parsed.action,
      dispatched,
      changed: raw?.changed !== undefined ? raw.changed : (dispatched ? null : false),
      already_in_target_state: Boolean(raw?.alreadyInTargetState),
      ...(raw?.actualChecked !== undefined ? { actual_checked: raw.actualChecked } : {}),
      ...(raw?.actualValue !== undefined ? { actual_value: raw.actualValue } : {}),
      outcome_state: raw?.outcomeState || (ok ? (isCoordAction ? "dispatched_coord" : (isKeyboardAction ? "dispatched_keyboard" : "verified")) : (dispatched ? "unknown" : "rejected_before_dispatch")),
      side_effect_possible: dispatched ? true : Boolean(raw?.sideEffectPossible),
      retry_safe: dispatched ? false : Boolean(raw?.retrySafe ?? true),
      ...(typeof raw?.deliveryChannel === "string" && raw.deliveryChannel ? { delivery_channel: raw.deliveryChannel } : {}),
      ...(typeof raw?.windowWasFrontmost === "boolean" ? { window_is_frontmost: raw.windowWasFrontmost } : {}),
      ...(typeof raw?.focusStolenByTarget === "boolean" ? { focus_stolen_by_target: raw.focusStolenByTarget } : {}),
      human_control_state: sess.humanControlState,
      collaboration_active: sess.humanControlState === "collaborating",
      ...takeoverExtra,
      ...(typeof raw?.stepsCompleted === "number" && isCoordAction ? { coord_steps_completed: raw.stepsCompleted } : {}),
      ...(typeof raw?.dragInterrupted === "boolean" && isCoordAction ? { drag_interrupted: raw.dragInterrupted } : {}),
      ...(typeof raw?.mouseUpReleased === "boolean" && isCoordAction ? { mouse_up_released: raw.mouseUpReleased } : {}),
      ...(typeof raw?.coordDeliveryProfile === "string" && raw.coordDeliveryProfile && isCoordAction
        ? { coord_delivery_profile: raw.coordDeliveryProfile }
        : {}),
      ...(typeof raw?.charsDispatched === "number" && isKeyboardAction ? { chars_dispatched: raw.charsDispatched } : {}),
      ...(typeof raw?.keyboardInterrupted === "boolean" && isKeyboardAction ? { keyboard_interrupted: raw.keyboardInterrupted } : {}),
      ...(typeof raw?.keysReleased === "boolean" && isKeyboardAction ? { keys_released: raw.keysReleased } : {}),
      ...(typeof raw?.modifiersReleased === "boolean" && isKeyboardAction ? { modifiers_released: raw.modifiersReleased } : {}),
      ...(typeof raw?.shortcutRouting === "string" && raw.shortcutRouting && isKeyboardAction ? { shortcut_routing: raw.shortcutRouting } : {}),
      ...(typeof raw?.shortcutBackgroundLimitation === "string" && raw.shortcutBackgroundLimitation && isKeyboardAction
        ? { shortcut_background_limitation: raw.shortcutBackgroundLimitation }
        : {}),
      ...(raw?.fallback_refused === true ? { fallback_refused: true } : {}),
      ...(dispatchErrorCode ? { dispatch_error_code: dispatchErrorCode } : {}),
      ...(timeoutOrigin ? { timeout_origin: timeoutOrigin } : {}),
      ...(recoveryGuidance ? { recovery_guidance: recoveryGuidance } : {}),
      ...(dispatched ? { window_draining: stillDraining } : {}),
      ...(timingMs ? { timing_ms: timingMs } : {}),
      ...(raw?.matchedTarget ? { matched_target: raw.matchedTarget } : {}),
      ...(raw?.pointerObservation ? { pointerObservation: raw.pointerObservation } : {}),
      ...(pointerIndicator ? { pointer_indicator: pointerIndicator } : {}),
      ...(windowBorder ? { window_border: windowBorder } : {}),
      ...(dec ? { errorCode: dec.errorCode, error: dec.error, ...(dec.keyboard_target_attribution ? { keyboard_target_attribution: dec.keyboard_target_attribution } : {}) } : {}),
      ...(takeoverDiagnostic ? { takeover_diagnostic: takeoverDiagnostic } : {}),
      session_frame_generation: makeSessionFrameGeneration(sess),
      targetDisplay: targetDisp,
    };

    // Post-interaction passive glance ("交互后被动看一眼"):
    // ONLY runs after a successfully dispatched action (ok === true && dispatched === true) when observe_after_ms > 0.
    // Non-blocking, interruptible wait; NEVER replays the already-dispatched action if observation fails/interrupts!
    const effectiveObserveAfterMs = parsed.observe_after_ms_explicit
      ? Number(parsed.observe_after_ms)
      : effectiveDefaultPostActionObserveAfterMs;
    if (ok && dispatched && !invalidatedDuringRun) {
      if (effectiveObserveAfterMs <= 0) {
        actionResult.post_observe = {
          ok: false,
          status: "disabled",
          delay_ms: 0,
        };
      } else {
        const delayOutcome = await new Promise((resolve) => {
          let settled = false;
          let delayTimer = null;
          const delayObsId = `wpost_${crypto.randomBytes(6).toString("hex")}`;
          const finish = (res) => {
            if (settled) return;
            settled = true;
            if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
            sess.humanReleaseWaiters.delete(waiter);
            activeObserveOps.delete(delayObsId);
            resolve(res);
          };
          const waiter = {
            onHumanInput: () => {
              finish({ interrupted: true, errorCode: "human_window_priority", reason: "真人在此期间操作了本窗口，已中断自动观察。" });
            },
            onAbort: (reason) => {
              finish({ interrupted: true, errorCode: !isEnabled() ? "computer_use_not_enabled" : (reason === "unbound" ? "session_binding_invalidated" : "cancelled"), reason: `自动观察等待被中止 (${reason || "cancelled"})。` });
            },
          };
          activeObserveOps.set(delayObsId, {
            observeId: delayObsId,
            bindingId: sess.bindingId,
            sessionKey: sess.owner.session_key,
            taskId: tid,
            aborted: false,
            abortReason: "",
            abort: (reason = "cancelled") => {
              finish({
                interrupted: true,
                errorCode: !isEnabled() ? "computer_use_not_enabled" : (reason === "unbound" ? "session_binding_invalidated" : "cancelled"),
                reason: `自动观察等待被中止 (${reason || "cancelled"})。`,
              });
            },
          });
          sess.humanReleaseWaiters.add(waiter);
          delayTimer = setTimeout(() => {
            delayTimer = null;
            finish({ completed: true });
          }, effectiveObserveAfterMs);
        });

        const abortedAfterDelay = Boolean(
          delayOutcome.interrupted ||
          isDestroyed() ||
          !isEnabled() ||
          sess.disposed ||
          globalEmergencySeq !== startGlobalEmergencySeq ||
          sess.cancelSeq !== startSessionCancelSeq ||
          (tid && sess.cancelledTaskIds.has(tid)) ||
          sess.humanControlState === "paused_for_human" ||
          sessionsByBindingId.get(sess.bindingId) !== sess,
        );
        if (abortedAfterDelay) {
          const abortCode = delayOutcome.errorCode || (
            sess.humanControlState === "paused_for_human"
              ? "human_window_priority"
              : (!isEnabled() ? "computer_use_not_enabled" : (sess.disposed ? "session_binding_invalidated" : "cancelled"))
          );
          actionResult.human_control_state = sess.humanControlState;
          actionResult.collaboration_active = sess.humanControlState === "collaborating";
          actionResult.session_frame_generation = makeSessionFrameGeneration(sess);
          actionResult.retry_safe = false;
          actionResult.post_observe = {
            ok: false,
            status: "interrupted",
            delay_ms: effectiveObserveAfterMs,
            passive_glance: true,
            business_success_asserted: false,
            error_code: abortCode,
            error: delayOutcome.reason || "交互已派发，但延迟自动观察被取消/接管/解绑中断；请勿盲目重试，需时请显式调用 local_computer_window_observe。",
            action_already_dispatched: true,
          };
        } else {
          const postObs = await observeBoundWindow({
            sessionOwner: sess.owner,
            bindingId: sess.bindingId,
            taskId: tid,
            includeScreenshot: parsed.observe_include_screenshot !== false,
            includeUiTree: parsed.observe_include_ui_tree !== false,
            timeoutMs: 2500,
          });
          if (postObs && postObs.ok) {
            actionResult.session_frame_generation = postObs.session_frame_generation;
            actionResult.human_control_state = postObs.human_control_state;
            actionResult.collaboration_active = postObs.collaboration_active;
            if (postObs.window) actionResult.window = postObs.window;
            if (postObs.screenshot) actionResult.screenshot = postObs.screenshot;
            if (postObs.ui_tree) actionResult.ui_tree = postObs.ui_tree;
            if (postObs.window_border) actionResult.window_border = postObs.window_border;
            actionResult.post_observe = {
              ok: true,
              status: "observed",
              delay_ms: effectiveObserveAfterMs,
              passive_glance: true,
              business_success_asserted: false,
              session_frame_generation: postObs.session_frame_generation,
              human_control_state: postObs.human_control_state,
              collaboration_active: postObs.collaboration_active,
            };
          } else {
            actionResult.human_control_state = sess.humanControlState;
            actionResult.collaboration_active = sess.humanControlState === "collaborating";
            actionResult.session_frame_generation = makeSessionFrameGeneration(sess);
            actionResult.retry_safe = false;
            actionResult.post_observe = {
              ok: false,
              status: "failed",
              delay_ms: effectiveObserveAfterMs,
              passive_glance: true,
              business_success_asserted: false,
              error_code: postObs?.errorCode || "window_observe_failed",
              error: postObs?.error || "交互已派发，但后续自动观察失败；请勿盲目重试，请显式调用 local_computer_window_observe 核对状态。",
              action_already_dispatched: true,
            };
          }
        }
      }
    } else if (ok && !dispatched) {
      actionResult.post_observe = {
        ok: false,
        status: "skipped",
        reason: "not_dispatched",
        delay_ms: effectiveObserveAfterMs,
      };
    }

    return actionResult;
  }

  function listActiveProductBindingsInternal() {
    const out = [];
    for (const sess of sessionsByBindingId.values()) {
      if (sess.disposed || sess.kind !== "product_window") continue;
      out.push({
        bindingId: sess.bindingId,
        pid: sess.pinnedTarget.pid,
        windowId: sess.pinnedTarget.window_id,
        displayId: sess.pinnedTarget.display_id || "",
        bounds: sess.bounds ? { ...sess.bounds } : null,
        phase: sess.humanControlState === "paused_for_human" ? "paused" : (sess.activeVisualPhase || "bound"),
        actionName: sess.humanControlState === "paused_for_human" ? null : (sess.activeActionName || null),
        humanControlState: sess.humanControlState || "active",
        collaborationActive: sess.humanControlState === "collaborating",
        lastVisibleOnScreen: sess.lastVisibleOnScreen !== false,
        lastVisibilityReason: sess.lastVisibilityReason || "visible",
        lastOccluderRects: Array.isArray(sess.lastOccluderRects) ? sess.lastOccluderRects.slice() : [],
        lastVisibleEdgeSegments: Array.isArray(sess.lastVisibleEdgeSegments) ? sess.lastVisibleEdgeSegments.slice() : null,
        lastGlowEdgeSegments: Array.isArray(sess.lastGlowEdgeSegments) ? sess.lastGlowEdgeSegments.slice() : null,
      });
    }
    return out;
  }

  function updateProductBindingGeometryInternal(bindingId, {
    bounds = null,
    displayId = null,
    visibleOnScreen = null,
    isOnScreen = null,
    visibilityReason = null,
    occluderRects = null,
    visibleEdgeSegments = null,
    glowEdgeSegments = null,
  } = {}) {
    const sess = sessionsByBindingId.get(bindingId);
    if (!sess || sess.disposed || sess.kind !== "product_window") return false;
    if (bounds && typeof bounds === "object" && Number(bounds.width) >= 20 && Number(bounds.height) >= 20) {
      sess.bounds = {
        x: Number(bounds.x),
        y: Number(bounds.y),
        width: Number(bounds.width),
        height: Number(bounds.height),
      };
    }
    if (typeof visibleOnScreen === "boolean") {
      sess.lastVisibleOnScreen = visibleOnScreen;
    } else if (typeof isOnScreen === "boolean") {
      sess.lastVisibleOnScreen = isOnScreen;
    }
    if (Array.isArray(occluderRects)) {
      sess.lastOccluderRects = occluderRects.slice(0, 32);
    }
    if (Array.isArray(visibleEdgeSegments)) {
      sess.lastVisibleEdgeSegments = visibleEdgeSegments.slice(0, 128);
    }
    if (Array.isArray(glowEdgeSegments)) {
      sess.lastGlowEdgeSegments = glowEdgeSegments.slice(0, 128);
    }
    if (typeof displayId === "string" && displayId && displayId !== sess.pinnedTarget.display_id) {
      sess.pinnedTarget = Object.freeze({
        ...sess.pinnedTarget,
        display_id: displayId,
      });
    }
    if (typeof visibleOnScreen === "boolean") {
      sess.lastVisibleOnScreen = visibleOnScreen;
    }
    if (typeof visibilityReason === "string" && visibilityReason) {
      sess.lastVisibilityReason = visibilityReason;
    }
    return true;
  }

  function getSnapshotInternal() {
    // Strictly sanitized read-only counters — NEVER expose raw account_id / conversation_id or window titles!
    return Object.freeze({
      enabled: Boolean(multiSessionDirectUiEnabled),
      active_bindings_count: sessionsByBindingId.size,
      active_ops_count: activeOpsByOpId.size,
      draining_targets_count: drainingByTargetKey.size,
    });
  }

  function getBindingMetadataInternal(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return null;
    const sess = sessionsByBindingId.get(bid);
    if (!sess || sess.disposed || sess.kind !== "product_window") return null;
    return {
      bindingId: sess.bindingId,
      owner: {
        account_id: sess.owner.account_id,
        conversation_id: sess.owner.conversation_id,
      },
      humanControlState: sess.humanControlState || "active",
      pausedInfo: sess.pausedInfo || null,
      lastInterruptedDispatched: Boolean(sess.lastInterruptedDispatched),
      appName: sess.appName || "",
      pid: sess.pinnedTarget.pid,
      windowId: sess.pinnedTarget.window_id,
    };
  }

  async function applyOverlayCollaborationDecision({ bindingId, decision } = {}) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    const dec = typeof decision === "string" ? decision.trim() : "";
    if (!bid || !["allow_for_binding", "keep_paused", "stop_unbind"].includes(dec)) {
      return { ok: false, errorCode: "invalid_arguments", error: "Invalid overlay collaboration decision." };
    }
    const sess = sessionsByBindingId.get(bid);
    if (!sess || sess.disposed || sess.kind !== "product_window") {
      return { ok: false, errorCode: "session_binding_not_found", error: "Binding is no longer active." };
    }
    if (dec === "stop_unbind") {
      const unbindRes = await unbindWindowSession({
        sessionOwner: sess.owner,
        bindingId: bid,
        reason: "user_window_stop",
      });
      return {
        ...unbindRes,
        decision: "stop_unbind",
        human_control_state: "revoked",
      };
    }
    if (dec === "keep_paused") {
      if (sess.humanControlState !== "paused_for_human") {
        return {
          ok: false,
          errorCode: "not_paused_for_human",
          error: `Binding is not paused for human (current state: ${sess.humanControlState}).`,
          binding_id: bid,
          human_control_state: sess.humanControlState,
          collaboration_active: sess.humanControlState === "collaborating",
        };
      }
      sess.activeVisualPhase = "paused";
      sess.activeActionName = null;
      const border = pushProductWindowFrameState(sess, { phaseOverride: "paused", actionNameOverride: null });
      return {
        ok: true,
        decision: "keep_paused",
        binding_id: bid,
        human_control_state: "paused_for_human",
        collaboration_active: false,
        window_border: border,
      };
    }
    // allow_for_binding: strictly scoped to THIS binding_id lifecycle; user explicitly clicked our overlay button.
    if (sess.humanControlState !== "paused_for_human" && sess.humanControlState !== "collaborating") {
      return {
        ok: false,
        errorCode: "not_paused_for_human",
        error: `Binding is not paused for human (current state: ${sess.humanControlState}).`,
        binding_id: bid,
        human_control_state: sess.humanControlState,
        collaboration_active: false,
      };
    }
    sess.humanControlState = "collaborating";
    sess.pausedInfo = null;
    sess.humanYieldUntilMs = 0;
    sess.frameSeq += 1;
    sess.elementRefs?.clear?.();
    sess.activeVisualPhase = "bound";
    sess.activeActionName = null;
    // Do NOT light a blue operation border merely from authorization: clear the amber paused bar/border
    // unless this binding already has an active Computer Use visual round in progress.
    let border = null;
    if (isBindingVisuallyActive(sess.bindingId)) {
      border = pushProductWindowFrameState(sess, { phaseOverride: "bound", actionNameOverride: null });
    } else if (typeof onWindowFrameClear === "function") {
      try {
        onWindowFrameClear(sess.bindingId);
      } catch (_e) {
        /* ignore */
      }
    }
    return {
      ok: true,
      decision: "allow_for_binding",
      binding_id: bid,
      human_control_state: "collaborating",
      collaboration_active: true,
      interrupted_dispatched: Boolean(sess.lastInterruptedDispatched),
      session_frame_generation: makeSessionFrameGeneration(sess),
      window_border: border,
    };
  }

  function getBindingHumanControlState(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return null;
    const sess = sessionsByBindingId.get(bid);
    if (!sess || sess.disposed || sess.kind !== "product_window") return null;
    return sess.humanControlState || "active";
  }

  function destroy() {
    void invalidateAllBindingsAndCancel("destroy");
  }

  return {
    bindTrustedDirectUiSession,
    unbindTrustedDirectUiSession,
    executeScopedDirectUiCheckbox,
    bindWindowSession,
    unbindWindowSession,
    observeBoundWindow,
    executeWindowAction,
    cancelScopedDirectUiSession,
    cancelAllScopedDirectUi: invalidateAllBindingsAndCancel,
    invalidateAllBindingsAndCancel,
    handlePhysicalInputForActiveOps,
    hasActiveOps: () => activeOpsByOpId.size > 0 || drainingByTargetKey.size > 0,
    hasInFlightOps: () => activeOpsByOpId.size > 0,
    hasActiveBindings: () => sessionsByBindingId.size > 0,
    hasActiveProductBindings,
    getBindingHumanControlState,
    getBindingMetadataInternal,
    applyOverlayCollaborationDecision,
    listActiveProductBindingsInternal,
    updateProductBindingGeometryInternal,
    getSnapshotInternal,
    destroy,
  };
}

module.exports = {
  createDirectUiSessionManager,
  normalizeTrustedSessionOwner,
  normalizePinnedWindowTarget,
  targetsPotentiallyOverlap,
  classifyHumanWindowCollision,
};
