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

export const GLOBAL_ERROR_KINDS = Object.freeze({
  DEFAULT: "default",
  LOCAL_CORE_UNREACHABLE: "local-core-unreachable",
});

export const DEFAULT_LOCAL_CORE_URL = "http://127.0.0.1:18300";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse a configured local Core base URL into a validated loopback host + port.
 *
 * Fail-closed:
 * - Omitted / blank input defaults to `http://127.0.0.1:18300`.
 * - Explicitly provided non-loopback or invalid URLs return `null` so remote
 *   endpoints can never be misclassified as the local Core process.
 */
export function parseLocalCoreEndpoint(runtimeBaseUrl) {
  const raw = runtimeBaseUrl == null ? "" : String(runtimeBaseUrl).trim();
  const candidate = raw || DEFAULT_LOCAL_CORE_URL;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const host = String(parsed.hostname || "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return null;
  }
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const portNum = Number.parseInt(port, 10);
  if (!/^\d{1,5}$/.test(port) || portNum < 1 || portNum > 65535) {
    return null;
  }
  return { host, port: String(portNum) };
}

/**
 * Accurately identify local Flops Core loopback connection refusal errors
 * (e.g. `Error invoking remote method 'core:chat:getConversation': Error: connect ECONNREFUSED 127.0.0.1:18300`).
 *
 * Fail-closed against other network errors:
 * - Requires an explicit connection-refused errno (`ECONNREFUSED` / `WSAECONNREFUSED`)
 *   targeting a loopback host on the exact configured local Core port.
 * - If wrapped in Electron's IPC error header, requires a `core:*` channel and
 *   no intermediate upstream text before `connect ECONNREFUSED`.
 * - Never matches timeouts, DNS failures, TLS errors, HTTP 4xx/5xx, upstream/proxy
 *   refusals on other ports (e.g. `127.0.0.1:7890`), or remote hosts.
 */
export function classifyLocalCoreConnectionError(rawMessage, options = {}) {
  const text = typeof rawMessage === "string" ? rawMessage.trim() : String(rawMessage ?? "").trim();
  if (!text) return null;

  const endpointSpec = parseLocalCoreEndpoint(options?.runtimeBaseUrl);
  if (!endpointSpec) return null;

  const portPattern = escapeRegExp(endpointSpec.port);
  const coreConnectPattern =
    `connect\\s+(WSAECONNREFUSED|ECONNREFUSED)\\s+(127\\.0\\.0\\.1|localhost|\\[::1\\]|::1):(${portPattern})(?=$|[\\s),.;\\]])`;

  const ipcHeaderMatch = text.match(/Error\s+invoking\s+remote\s+method\s+['"]([^'"]+)['"]\s*:/i);
  if (ipcHeaderMatch) {
    const ipcMethod = ipcHeaderMatch[1];
    if (!ipcMethod.startsWith("core:")) {
      return null;
    }
    const ipcFullRe = new RegExp(
      `Error\\s+invoking\\s+remote\\s+method\\s+['"](core:[^'"]+)['"]\\s*:\\s*(?:(?:Aggregate)?Error(?:\\s*\\[[^\\]]*\\])?\\s*:\\s*)?${coreConnectPattern}`,
      "i",
    );
    const match = text.match(ipcFullRe);
    if (!match) return null;
    const [, matchedMethod, errno, host, port] = match;
    return {
      kind: GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
      ipcMethod: matchedMethod,
      errno: errno.toUpperCase(),
      host,
      port,
      endpoint: `${host}:${port}`,
    };
  }

  const bareRe = new RegExp(
    `^(?:(?:Aggregate)?Error(?:\\s*\\[[^\\]]*\\])?\\s*:\\s*)?${coreConnectPattern}`,
    "i",
  );
  const bareMatch = text.match(bareRe);
  if (!bareMatch) return null;
  const [, errno, host, port] = bareMatch;
  return {
    kind: GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
    ipcMethod: "",
    errno: errno.toUpperCase(),
    host,
    port,
    endpoint: `${host}:${port}`,
  };
}

/**
 * Resolve user-facing presentation for a global error banner entry while
 * preserving the verbatim raw error message for diagnostics and keeping
 * unknown/other errors on their original semantics.
 */
export function resolveGlobalErrorPresentation(entry, options = {}) {
  const rawMessage =
    entry && typeof entry === "object"
      ? typeof entry.message === "string"
        ? entry.message.trim()
        : String(entry.message ?? "").trim()
      : typeof entry === "string"
        ? entry.trim()
        : "";
  if (!rawMessage) return null;

  const match = classifyLocalCoreConnectionError(rawMessage, {
    runtimeBaseUrl: options?.runtimeBaseUrl,
  });
  if (!match) {
    return {
      kind: GLOBAL_ERROR_KINDS.DEFAULT,
      displayMessage: rawMessage,
      rawDetail: "",
      detailsLabel: "",
      actionLabel: "",
      actionTitle: "",
      canShowAction: false,
      endpoint: "",
      ipcMethod: "",
      errno: "",
    };
  }

  const onCoreStatusPage = Boolean(options?.onCoreStatusPage);
  const displayMessage = onCoreStatusPage
    ? `无法连接本机 Flops Core 内核（${match.endpoint}），内核可能尚未启动或已异常退出。请在下方查看当前状态，并手动启动或重启 Core。`
    : `无法连接本机 Flops Core 内核（${match.endpoint}），内核可能尚未启动或已异常退出。可前往「设置 → Executor」查看状态，并手动启动或重启 Core。`;

  return {
    kind: GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
    displayMessage,
    rawDetail: rawMessage,
    detailsLabel: "技术详情",
    actionLabel: onCoreStatusPage ? "" : "查看内核状态",
    actionTitle: onCoreStatusPage ? "" : "前往「设置 → Executor」查看内核状态并手动启动或重启 Core",
    canShowAction: !onCoreStatusPage,
    endpoint: match.endpoint,
    ipcMethod: match.ipcMethod,
    errno: match.errno,
  };
}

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

  const rawScope = isObj && typeof input.scope === "string" ? input.scope.trim() : "";

  const entry = {
    id,
    message,
    source,
    retryable,
    retryActionId: retryable ? requestedRetryAction : null,
    retryLabel,
  };
  if (rawScope) {
    entry.scope = rawScope;
  }
  return entry;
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
 * Clear the global error only if it belongs to `source` AND exact `scope`
 * (fail-closed in both directions: an unscoped clear never wipes a scoped error,
 * and a scoped clear never wipes an unscoped or differently-scoped error).
 */
export function clearGlobalErrorBySource(current, source, scope = null) {
  if (!current || !source) return current;
  if (current.source !== source) return current;
  const currentScope = typeof current.scope === "string" && current.scope ? current.scope : null;
  const targetScope = typeof scope === "string" && scope.trim() ? scope.trim() : null;
  if (currentScope !== targetScope) return current;
  return null;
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
