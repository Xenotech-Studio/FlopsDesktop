/**
 * Pure state-transition, error classification, bounded retry/timeout budget,
 * and presentation helpers for recovering a conversation panel's composer when
 * initial boot (`getConversation`) fails (e.g. during a transient upstream
 * network blip or local Core disconnect).
 *
 * Security & data-safety invariants:
 *  - Only read-only conversation boot (`getConversation` with `markRead: false` /
 *    `getConversationMeta`) may be retried; never triggers write operations
 *    (send, draft persist/delete, markRead).
 *  - Never blindly retries permanent client/auth errors (400/401/403/404/409/422,
 *    rate limits 429, token/session expiration, forbidden, conversation ID
 *    mismatch), local Core timeouts/refusals, or empty/unknown errors (fail-closed).
 *  - Never bypasses authentication (`hasSession`), conversation deletion,
 *    encryption lock (`isLocked`), or `composerAuthScope` isolation.
 *  - Auto-retry on Core recovery fires at most once per
 *    `runtimeUp: false|null -> true` edge for the active panel only, and executes
 *    a single read-only attempt (no nested retry loops).
 */

import {
  DEFAULT_LOCAL_CORE_URL,
  classifyLocalCoreConnectionError,
  parseLocalCoreEndpoint,
} from "./globalErrorBannerState.js";

const MAX_BOOT_ERROR_TEXT_LEN = 140;

export const COMPOSER_BOOT_ERROR_KINDS = Object.freeze({
  LOCAL_CORE_UNREACHABLE: "local-core-unreachable",
  LOCAL_CORE_UNKNOWN: "local-core-unknown",
  TRANSIENT_UPSTREAM: "transient-upstream",
  RATE_LIMITED: "rate-limited",
  PERMANENT: "permanent",
  UNKNOWN: "unknown",
});

/**
 * Bounded backoff delays (ms) for automatic retries of transient upstream
 * errors during initial read-only conversation boot:
 * - At most 2 automatic retries (3 total attempts), total backoff 900ms.
 * - 0ms overhead on normal happy-path first-attempt loads.
 */
export const COMPOSER_BOOT_TRANSIENT_BACKOFF_MS = Object.freeze([250, 650]);

/** Per-attempt timeout for read-only conversation boot (covers normal 1-3s + 5s primary->relay fallback). */
export const COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS = 12000;

/** Hard wall-clock budget for an entire initial boot sequence including backoff + retries. */
export const COMPOSER_BOOT_TOTAL_BUDGET_MS = 20000;

/** Minimum remaining wall-clock budget required to start another retry attempt. */
export const COMPOSER_BOOT_MIN_RETRY_ATTEMPT_MS = 2500;

const PERMANENT_HTTP_STATUS_RE =
  /(?:\[http\s+|runtime request failed:\s*|http\s*(?:status\s*)?|\bstatus[\s:=]+|\berror[\s:]+)(400|401|403|404|405|409|410|422)\b|^\s*(400|401|403|404|405|409|410|422)\b/i;

const RATE_LIMIT_STATUS_RE =
  /(?:\[http\s+|runtime request failed:\s*|http\s*(?:status\s*)?|\bstatus[\s:=]+|\berror[\s:]+)429\b|^\s*429\b|\btoo\s+many\s+requests\b|\brate[\s_-]+limit(?:ed|ing)?\b|请求过于频繁|限流/i;

const PERMANENT_AUTH_TEXT_RE =
  /\b(unauthorized|forbidden|invalid[\s_-]+token|invalid[\s_-]+credentials|could\s+not\s+validate\s+credentials|token[\s_-]+expired|session[\s_-]+expired|login[\s_-]+expired|not[\s_-]+authenticated|not[\s_-]+logged[\s_-]+in|no[\s_-]+active[\s_-]+session|missing[\s_-]+session|permission[\s_-]+denied|access[\s_-]+denied)\b|未登录|登录已过期|登录状态已失效|无权访问|权限不足/i;

const PERMANENT_CLIENT_TEXT_RE =
  /conversation\s+not\s+found|conversationid\s+is\s+required|invalid\s+conversation|对话标识不匹配/i;

const TRANSIENT_HTTP_STATUS_RE =
  /(?:\[http\s+|runtime request failed:\s*|http\s*(?:status\s*)?|\bstatus[\s:=]+|\berror[\s:]+)(408|502|503|504)\b|^\s*(408|502|503|504)\b|\b(502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout)\b/i;

const TRANSIENT_NETWORK_TEXT_RE =
  /cannot\s+connect\s+to\s+remote\s+server|remote\s+server\s+response\s+ended\s+early|remote\s+server\s+connection\s+interrupted|remote\s+server\s+timed\s+out|remote\s+end\s+closed\s+connection|incompleteread|remotedisconnected|badstatusline|read\s+operation\s+timed\s+out|\btimed\s+out\b|\btimeouterror\b|\b(etimedout|esockettimedout|econnreset|econnaborted|epipe|enetunreach|ehostunreach|enotfound|eai_again|err_network|err_timed_out|err_name_not_resolved)\b|\berr_connection_[a-z_]+\b|socket\s+hang\s+up|fetch\s+failed|network\s*error|connection\s+reset|winerror\s+(10051|10053|10054|10060|10061|10065)|unexpected_eof_while_reading|eof\s+occurred\s+in\s+violation\s+of\s+protocol|urlopen\s+error|upstream\s+timeout|gateway\s+timeout|service\s+unavailable|bad\s+gateway/i;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function classifyLocalCoreTimeoutError(text, { runtimeBaseUrl = DEFAULT_LOCAL_CORE_URL } = {}) {
  if (!text) return null;
  const endpointSpec = parseLocalCoreEndpoint(runtimeBaseUrl);
  if (!endpointSpec) return null;
  const portPattern = escapeRegExp(endpointSpec.port);
  const withUrlRe = new RegExp(
    `Runtime\\s+request\\s+timed\\s+out\\s+after\\s+\\d+ms\\s*:\\s*https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\]|::1):(${portPattern})(?=$|[/?#\\s),.;\\]])`,
    "i",
  );
  const urlMatch = text.match(withUrlRe);
  if (urlMatch) {
    return { endpoint: `${urlMatch[1]}:${urlMatch[2]}` };
  }
  // Bare local runtimeClient timeout without URL suffix (never matches remote "Remote server timed out")
  if (/\bRuntime\s+request\s+timed\s+out\b/i.test(text) && !/https?:\/\//i.test(text)) {
    return { endpoint: `${endpointSpec.host}:${endpointSpec.port}` };
  }
  return null;
}

function extractRawBootErrorMessage(rawError) {
  if (rawError == null) return "";
  if (typeof rawError === "string") return rawError.trim();
  if (typeof rawError === "object") {
    if (typeof rawError.rawMessage === "string" && rawError.rawMessage.trim()) {
      return rawError.rawMessage.trim();
    }
    if (typeof rawError.message === "string") return rawError.message.trim();
    if (typeof rawError.error === "string") return rawError.error.trim();
  }
  return String(rawError).trim();
}

function extractRawBootErrorStatus(rawError) {
  if (!rawError || typeof rawError !== "object") return null;
  const candidate = Number(rawError.status ?? rawError.statusCode);
  return Number.isInteger(candidate) && candidate >= 100 && candidate <= 599 ? candidate : null;
}

export function normalizeComposerBootErrorText(raw) {
  const text = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (text.length <= MAX_BOOT_ERROR_TEXT_LEN) return text;
  return `${text.slice(0, MAX_BOOT_ERROR_TEXT_LEN - 1)}…`;
}

/**
 * Accurately classify a read-only conversation boot error into local Core
 * unreachable (refusal or local loopback timeout), local Core unknown,
 * rate-limited (429), transient upstream network error, permanent client/auth
 * error, or unknown (fail-closed).
 */
export function classifyComposerBootError(
  rawError,
  { runtimeUp = true, runtimeBaseUrl = DEFAULT_LOCAL_CORE_URL } = {},
) {
  const text = extractRawBootErrorMessage(rawError);
  const status = extractRawBootErrorStatus(rawError);
  const localCoreMatch = classifyLocalCoreConnectionError(text, { runtimeBaseUrl });

  if (localCoreMatch) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
      retryableTransient: false,
      isAuthError: false,
      isLocalCoreTimeout: false,
      endpoint: localCoreMatch.endpoint,
    };
  }

  const localCoreTimeoutMatch = classifyLocalCoreTimeoutError(text, { runtimeBaseUrl });
  if (localCoreTimeoutMatch) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
      retryableTransient: false,
      isAuthError: false,
      isLocalCoreTimeout: true,
      endpoint: localCoreTimeoutMatch.endpoint,
    };
  }

  // Permanent HTTP / auth / client errors must NEVER be blindly retried even if
  // runtimeUp is unknown.
  const isAuthStatus = status === 401 || status === 403;
  const isPermanentStatus =
    status != null && status >= 400 && status < 500 && status !== 408 && status !== 429;
  const isAuthText = PERMANENT_AUTH_TEXT_RE.test(text);
  const permanentStatusMatch = text.match(PERMANENT_HTTP_STATUS_RE);
  const matchedPermanentCode = permanentStatusMatch
    ? Number(permanentStatusMatch[1] || permanentStatusMatch[2])
    : null;
  if (
    isPermanentStatus ||
    matchedPermanentCode != null ||
    isAuthText ||
    PERMANENT_CLIENT_TEXT_RE.test(text)
  ) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.PERMANENT,
      retryableTransient: false,
      isAuthError:
        isAuthStatus ||
        matchedPermanentCode === 401 ||
        matchedPermanentCode === 403 ||
        isAuthText,
      isLocalCoreTimeout: false,
      endpoint: "",
    };
  }

  // 429 Too Many Requests must NEVER be fast-retried (amplifies rate-limiting).
  if (status === 429 || RATE_LIMIT_STATUS_RE.test(text)) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.RATE_LIMITED,
      retryableTransient: false,
      isAuthError: false,
      isLocalCoreTimeout: false,
      endpoint: "",
    };
  }

  if (runtimeUp === false) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNREACHABLE,
      retryableTransient: false,
      isAuthError: false,
      isLocalCoreTimeout: false,
      endpoint: "",
    };
  }

  const isTransientStatus = status === 408 || status === 502 || status === 503 || status === 504;
  const isTransientText =
    TRANSIENT_HTTP_STATUS_RE.test(text) || TRANSIENT_NETWORK_TEXT_RE.test(text);

  if (runtimeUp === null) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNKNOWN,
      // Fail-closed: empty or unrecognized error must NOT be blindly retried even when runtimeUp is null.
      retryableTransient: isTransientStatus || isTransientText,
      isAuthError: false,
      isLocalCoreTimeout: false,
      endpoint: "",
    };
  }

  if (isTransientStatus || isTransientText) {
    return {
      kind: COMPOSER_BOOT_ERROR_KINDS.TRANSIENT_UPSTREAM,
      retryableTransient: true,
      isAuthError: false,
      isLocalCoreTimeout: false,
      endpoint: "",
    };
  }

  return {
    kind: COMPOSER_BOOT_ERROR_KINDS.UNKNOWN,
    retryableTransient: false,
    isAuthError: false,
    isLocalCoreTimeout: false,
    endpoint: "",
  };
}

/**
 * Determine whether an initial read-only conversation boot failure should
 * schedule a bounded backoff retry, and compute the next attempt's timeout
 * strictly within the total wall-clock budget.
 *
 * Returns `{ delayMs, nextAttemptTimeoutMs }` or `null` when no automatic retry
 * is permitted.
 */
export function getComposerBootTransientRetryPlan({
  attempt = 0,
  bootReason = "initial",
  elapsedMs = 0,
  error,
  runtimeUp = true,
  runtimeBaseUrl = DEFAULT_LOCAL_CORE_URL,
  backoffScheduleMs = COMPOSER_BOOT_TRANSIENT_BACKOFF_MS,
  attemptTimeoutMs = COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS,
  totalBudgetMs = COMPOSER_BOOT_TOTAL_BUDGET_MS,
  minAttemptWindowMs = COMPOSER_BOOT_MIN_RETRY_ATTEMPT_MS,
} = {}) {
  // Strictly only initial boot may run automatic transient backoff retries.
  // Both manual retry ("manual") and runtimeUp recovery edge ("runtime-recovery")
  // execute a single clean read-only attempt to avoid nested retry amplification.
  if (bootReason !== "initial") return null;
  if (!Array.isArray(backoffScheduleMs) || attempt < 0 || attempt >= backoffScheduleMs.length) {
    return null;
  }
  const classification = classifyComposerBootError(error, { runtimeUp, runtimeBaseUrl });
  if (!classification.retryableTransient) return null;
  // While runtimeUp is unknown (null), allow at most 1 quick retry so a subsequent
  // null -> true recovery edge can perform 1 clean attempt without stacking 3+3 retries.
  if (classification.kind === COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNKNOWN && attempt >= 1) {
    return null;
  }
  const delayMs = Number(backoffScheduleMs[attempt]);
  if (!Number.isFinite(delayMs) || delayMs < 0) return null;
  const spent = Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0 ? Number(elapsedMs) : 0;
  const remainingAfterDelay = totalBudgetMs - spent - delayMs;
  if (remainingAfterDelay < minAttemptWindowMs) {
    return null;
  }
  return {
    delayMs,
    nextAttemptTimeoutMs: Math.max(
      minAttemptWindowMs,
      Math.min(attemptTimeoutMs, Math.floor(remainingAfterDelay)),
    ),
  };
}

/**
 * Convenience wrapper returning only the delay in ms (or null).
 */
export function getComposerBootTransientRetryDelayMs(options = {}) {
  const { isManualRetry = false, bootReason, ...rest } = options || {};
  const resolvedReason = bootReason || (isManualRetry ? "manual" : "initial");
  const plan = getComposerBootTransientRetryPlan({ ...rest, bootReason: resolvedReason });
  return plan ? plan.delayMs : null;
}

export function isComposerBootFailureVisible({
  panelId,
  hasSession,
  conversationDeleted,
  isLocked,
  composerAuthScope,
  composerBootFailure,
  composerHistoryReady,
}) {
  return Boolean(
    hasSession &&
      panelId &&
      !conversationDeleted &&
      !isLocked &&
      composerAuthScope &&
      composerBootFailure === composerAuthScope &&
      !composerHistoryReady,
  );
}

export function canRetryComposerBoot({
  isActive,
  panelId,
  hasSession,
  conversationDeleted,
  isLocked,
  bootLoading,
  retryInFlight,
  composerAuthScope,
  composerBootFailure,
  composerHistoryAccess,
}) {
  return Boolean(
    isActive &&
      hasSession &&
      panelId &&
      !conversationDeleted &&
      !isLocked &&
      !bootLoading &&
      !retryInFlight &&
      composerAuthScope &&
      composerBootFailure === composerAuthScope &&
      composerHistoryAccess !== composerAuthScope,
  );
}

export function planRuntimeRecoveryRetry({
  prevRuntimeUp,
  runtimeUp,
  pendingRecoveryScope,
  isActive,
  panelId,
  hasSession,
  conversationDeleted,
  isLocked,
  bootLoading,
  retryInFlight,
  composerAuthScope,
  composerBootFailure,
  composerHistoryAccess,
}) {
  if (
    !hasSession ||
    !panelId ||
    conversationDeleted ||
    isLocked ||
    !composerAuthScope ||
    composerHistoryAccess === composerAuthScope
  ) {
    return { action: "none", nextPendingRecoveryScope: null };
  }

  if (runtimeUp !== true) {
    return { action: "none", nextPendingRecoveryScope: null };
  }

  // Both confirmed-offline (`false`) and unconfirmed/unknown (`null`) -> online (`true`)
  // are valid recovery edges.
  const runtimeJustRecovered =
    (prevRuntimeUp === false || prevRuntimeUp === null) && runtimeUp === true;
  const hasDeferredForScope = Boolean(
    pendingRecoveryScope && pendingRecoveryScope === composerAuthScope,
  );

  if (runtimeJustRecovered && isActive && (bootLoading || retryInFlight)) {
    return { action: "defer", nextPendingRecoveryScope: composerAuthScope };
  }

  if (
    (runtimeJustRecovered || hasDeferredForScope) &&
    canRetryComposerBoot({
      isActive,
      panelId,
      hasSession,
      conversationDeleted,
      isLocked,
      bootLoading,
      retryInFlight,
      composerAuthScope,
      composerBootFailure,
      composerHistoryAccess,
    })
  ) {
    return { action: "retry", nextPendingRecoveryScope: null };
  }

  if (hasDeferredForScope && isActive && (bootLoading || retryInFlight)) {
    return { action: "defer", nextPendingRecoveryScope: composerAuthScope };
  }

  return { action: "none", nextPendingRecoveryScope: null };
}

export function formatComposerBootFailureMessage({
  error,
  errorMessage,
  runtimeUp,
  runtimeBaseUrl = DEFAULT_LOCAL_CORE_URL,
}) {
  const effectiveError = error ?? errorMessage;
  const detail = normalizeComposerBootErrorText(extractRawBootErrorMessage(effectiveError));
  const classification = classifyComposerBootError(effectiveError, {
    runtimeUp,
    runtimeBaseUrl,
  });

  if (classification.kind === COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNREACHABLE) {
    const endpointNote = classification.endpoint ? `（${classification.endpoint}）` : "";
    if (classification.isLocalCoreTimeout) {
      return detail
        ? `本机 Flops Core 内核响应超时${endpointNote}，输入框暂时只读（草稿已保留）：${detail}`
        : `本机 Flops Core 内核响应超时${endpointNote}，输入框暂时只读（草稿已保留），请查看内核状态或重试加载`;
    }
    if (runtimeUp === false) {
      return detail
        ? `本地内核暂未就绪${endpointNote}，输入框暂时只读（草稿已保留），恢复后将自动重试（${detail}）`
        : `本地内核暂未就绪${endpointNote}，输入框暂时只读（草稿已保留），恢复后将自动重试`;
    }
    return detail
      ? `无法连接本机 Flops Core 内核${endpointNote}，输入框暂时只读（草稿已保留）：${detail}`
      : `无法连接本机 Flops Core 内核${endpointNote}，输入框暂时只读（草稿已保留），请查看内核状态或重试加载`;
  }

  if (classification.kind === COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNKNOWN) {
    return detail
      ? `本地内核状态暂未确认，输入框暂时只读（草稿已保留），恢复后将自动重试（${detail}）`
      : "本地内核状态暂未确认，输入框暂时只读（草稿已保留），恢复后将自动重试";
  }

  if (classification.kind === COMPOSER_BOOT_ERROR_KINDS.RATE_LIMITED) {
    return detail
      ? `请求过于频繁（限流），输入框暂时只读（草稿已保留），请稍后点击重试加载（${detail}）`
      : "请求过于频繁（限流），输入框暂时只读（草稿已保留），请稍后点击重试加载";
  }

  if (classification.kind === COMPOSER_BOOT_ERROR_KINDS.TRANSIENT_UPSTREAM) {
    return detail
      ? `网络波动导致对话加载失败，输入框暂时只读（草稿已保留）：${detail}`
      : "网络波动导致对话加载失败，输入框暂时只读（草稿已保留），请点击重试加载";
  }

  if (classification.kind === COMPOSER_BOOT_ERROR_KINDS.PERMANENT && classification.isAuthError) {
    return detail
      ? `登录状态已失效或无权访问，输入框暂时只读（草稿已保留）：${detail}`
      : "登录状态已失效或无权访问，输入框暂时只读（草稿已保留）";
  }

  return detail
    ? `对话加载失败，输入框暂时只读（草稿已保留）：${detail}`
    : "对话加载失败，输入框暂时只读（草稿已保留），请点击重试加载";
}
