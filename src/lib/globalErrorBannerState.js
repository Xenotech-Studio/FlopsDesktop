/**
 * Structured state and safe retry controller for the main-window global error banner.
 *
 * Security / idempotency rule (fail-closed):
 * - Only errors explicitly bound to an allowlisted idempotent read source
 *   (`model-config`, `runtime-info`) can expose a retry action.
 * - Any unknown string error, write/mutation failure, or panel callback without
 *   an explicit allowlisted source is strictly dismiss-only (`retryable: false`).
 * - Dismissing a banner is a pure UI operation: it NEVER cancels, aborts, or
 *   invalidates any in-flight request.
 */

export const RETRYABLE_GLOBAL_ERROR_SOURCES = Object.freeze({
  MODEL_CONFIG: "model-config",
  RUNTIME_INFO: "runtime-info",
});

const RETRYABLE_SOURCE_SET = new Set(Object.values(RETRYABLE_GLOBAL_ERROR_SOURCES));

export function isAllowlistedRetrySource(source) {
  return typeof source === "string" && RETRYABLE_SOURCE_SET.has(source);
}

/**
 * Normalize any error input (string or structured object) into a global banner entry.
 * Returns `null` when the message is empty.
 */
export function createGlobalErrorEntry(input, id = 1) {
  if (input == null) return null;

  const isObj = typeof input === "object" && !Array.isArray(input);
  const rawMessage = isObj ? input.message : input;
  const message = typeof rawMessage === "string" ? rawMessage.trim() : String(rawMessage ?? "").trim();
  if (!message) return null;

  const rawSource = isObj && typeof input.source === "string" ? input.source.trim() : "";
  const source = rawSource || "unknown";

  const requestedRetryAction =
    isObj && typeof input.retryActionId === "string" ? input.retryActionId.trim() : "";
  // Fail-closed: only allow retry when BOTH source and retryActionId match the allowlist.
  const retryable =
    isAllowlistedRetrySource(source) &&
    requestedRetryAction === source;

  const retryLabel =
    retryable && isObj && typeof input.retryLabel === "string" && input.retryLabel.trim()
      ? input.retryLabel.trim()
      : retryable
        ? "重试"
        : "";

  return {
    id,
    message,
    source,
    retryable,
    retryActionId: retryable ? requestedRetryAction : null,
    retryLabel,
  };
}

/**
 * Pure UI dismissal. If `targetId` is given, only dismiss when the active entry
 * matches `targetId` so an old dismissal never swallows a newer error.
 */
export function dismissGlobalError(current, targetId = null) {
  if (!current) return null;
  if (targetId != null && current.id !== targetId) return current;
  return null;
}

/**
 * Clear the global error only if it belongs to `source` (prevents unrelated
 * operations from wiping an active error from another source).
 */
export function clearGlobalErrorBySource(current, source) {
  if (!current || !source) return current;
  return current.source === source ? null : current;
}

/**
 * Determine whether the Retry button may be rendered for `entry`.
 */
export function isGlobalErrorRetryAvailable(entry, retryHandlers) {
  if (!entry || entry.retryable !== true) return false;
  if (!isAllowlistedRetrySource(entry.source) || entry.retryActionId !== entry.source) {
    return false;
  }
  return Boolean(retryHandlers && typeof retryHandlers[entry.retryActionId] === "function");
}

/**
 * Compute a stable identity key for main-process `auxPersistenceWarning` snapshots
 * so local dismissal only hides the exact seen warning and reappears on new warnings.
 */
export function getAuxPersistenceWarningKey(warning) {
  if (!warning || typeof warning !== "object") return "";
  const message = typeof warning.message === "string" ? warning.message.trim() : "";
  if (!message) return "";
  const code = typeof warning.code === "string" ? warning.code.trim() : "error";
  return `${code}::${message}`;
}

/**
 * Concurrency- and session-safe controller for idempotent read requests.
 *
 * Guarantees:
 * 1. Deduplicates concurrent runs within the same scope (e.g. double-clicking Retry
 *    or clicking Retry while an initial load is still in-flight never spawns a
 *    duplicate request and never cancels the in-flight request).
 * 2. Monotonic sequence + scope checks ensure late responses from a previous
 *    session or invalidated generation are completely ignored (no stale state
 *    writes, no stale error banners, no false clears).
 * 3. `invalidate(nextScope)` cleanly transitions to a new session/scope without
 *    touching external promises.
 */
export function createIdempotentReadController() {
  let currentScope = null;
  let seq = 0;
  let inFlight = false;
  let inFlightSeq = 0;
  let inFlightScope = null;
  let inFlightPromise = null;
  let busyListener = null;

  function notifyBusy(nextBusy) {
    if (typeof busyListener === "function") {
      busyListener(Boolean(nextBusy));
    }
  }

  function invalidate(nextScope = null) {
    seq += 1;
    currentScope = nextScope;
    inFlight = false;
    inFlightSeq = 0;
    inFlightScope = null;
    inFlightPromise = null;
    notifyBusy(false);
    return seq;
  }

  function run({ scope, fetcher, onSuccess, onError, onBusyChange } = {}) {
    if (typeof onBusyChange === "function") {
      busyListener = onBusyChange;
    }
    if (typeof fetcher !== "function") {
      return Promise.resolve({ status: "skipped" });
    }

    // Same scope already has an active request: coalesce instead of duplicating or cancelling.
    if (inFlight && Object.is(inFlightScope, scope) && Object.is(currentScope, scope) && inFlightPromise) {
      return inFlightPromise;
    }

    // Scope switched or fresh attempt: advance generation so any older pending response is ignored.
    const requestSeq = ++seq;
    currentScope = scope;
    inFlight = true;
    inFlightSeq = requestSeq;
    inFlightScope = scope;
    notifyBusy(true);

    const isStillCurrent = () => requestSeq === seq && Object.is(currentScope, scope);

    let rawPromise;
    try {
      rawPromise = Promise.resolve(fetcher());
    } catch (syncError) {
      rawPromise = Promise.reject(syncError);
    }

    const promise = rawPromise.then(
        (result) => {
          if (!isStillCurrent()) {
            return { status: "stale", result };
          }
          inFlight = false;
          inFlightSeq = 0;
          inFlightScope = null;
          inFlightPromise = null;
          notifyBusy(false);
          onSuccess?.(result);
          return { status: "ok", result };
        },
        (error) => {
          if (!isStillCurrent()) {
            return { status: "stale", error };
          }
          inFlight = false;
          inFlightSeq = 0;
          inFlightScope = null;
          inFlightPromise = null;
          notifyBusy(false);
          onError?.(error);
          return { status: "error", error };
        },
      );

    inFlightPromise = promise;
    return promise;
  }

  return {
    run,
    invalidate,
    isInFlight: () => inFlight,
    getScope: () => currentScope,
    getSeq: () => seq,
  };
}
