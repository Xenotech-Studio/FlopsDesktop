/**
 * Pure state-transition and presentation helpers for recovering a conversation
 * panel's composer when initial boot (`getConversation`) fails (e.g. during a
 * transient local Core disconnect or per-conversation read error).
 *
 * Security & data-safety invariants:
 *  - Only read-only conversation boot (`getConversation` / `getConversationMeta`)
 *    may be retried; never triggers write operations (send, draft persist/delete,
 *    markRead).
 *  - Never bypasses authentication (`hasSession`), conversation deletion,
 *    encryption lock (`isLocked`), or `composerAuthScope` isolation.
 *  - Auto-retry fires at most once per `runtimeUp: false -> true` recovery edge
 *    for the active panel only, preventing infinite retry loops on persistent
 *    failures and background request storms across inactive tabs.
 */

const MAX_BOOT_ERROR_TEXT_LEN = 140;

export function normalizeComposerBootErrorText(raw) {
  const text = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (text.length <= MAX_BOOT_ERROR_TEXT_LEN) return text;
  return `${text.slice(0, MAX_BOOT_ERROR_TEXT_LEN - 1)}…`;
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

  if (!runtimeUp) {
    return { action: "none", nextPendingRecoveryScope: null };
  }

  const runtimeJustRecovered = prevRuntimeUp === false && runtimeUp === true;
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

export function formatComposerBootFailureMessage({ errorMessage, runtimeUp }) {
  const detail = normalizeComposerBootErrorText(errorMessage);
  if (!runtimeUp) {
    return detail
      ? `本地内核暂未就绪，输入框暂时只读（草稿已保留），恢复后将自动重试（${detail}）`
      : "本地内核暂未就绪，输入框暂时只读（草稿已保留），恢复后将自动重试";
  }
  return detail
    ? `对话加载失败，输入框暂时只读（草稿已保留）：${detail}`
    : "对话加载失败，输入框暂时只读（草稿已保留），请点击重试加载";
}
