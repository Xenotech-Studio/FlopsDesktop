/**
 * Unified reply-recommendation state helpers shared across ordinary, encrypted-conversation,
 * and encrypted-Agent (protected) recommendation offers.
 *
 * Unadopted protected recommendations remain encrypted under K_agent at rest/in transit and
 * volatile in the composer (never persisted to local draft storage, cleared on hide/disconnect/
 * revocation while unedited). Once adopted (clicked, Tab-selected, or edited and sent), they
 * are plain user text sent through the standard chat_v2 flow identical to typing or dictation.
 */

export function selectActiveRecommendations({
  replyRecommendations,
  protectedOfferState,
  panelId,
  protectedAccount,
  resumeAccount,
  eligible = true,
  now = Date.now(),
}) {
  if (!eligible) return null;
  if (replyRecommendations?.options?.length) {
    return {
      key: JSON.stringify([
        resumeAccount,
        panelId,
        replyRecommendations.run_id,
        replyRecommendations.assistant_msg_id,
        replyRecommendations.message_version,
      ]),
      options: replyRecommendations.options,
      expiresAt:
        replyRecommendations.persistent || replyRecommendations.expires_at == null
          ? Number.POSITIVE_INFINITY
          : replyRecommendations.expires_at,
      encrypted: Boolean(replyRecommendations.encrypted),
      isProtected: false,
    };
  }
  const offer =
    protectedOfferState?.conversationId === panelId &&
    protectedOfferState.accountId === protectedAccount
      ? protectedOfferState.offer
      : null;
  if (
    offer?.options?.length &&
    (!offer.expires_at || offer.persistent === true || offer.expires_at * 1000 > now)
  ) {
    return {
      key: JSON.stringify([resumeAccount, panelId, offer.options_id, offer.scope]),
      options: offer.options,
      expiresAt:
        offer.persistent || offer.expires_at == null
          ? Number.POSITIVE_INFINITY
          : offer.expires_at,
      encrypted: true,
      isProtected: true,
      adoption: offer.scope && offer.options_id
        ? { scope: offer.scope, options_id: offer.options_id }
        : null,
    };
  }
  return null;
}

export function resolveRecommendationMatch({
  text,
  options,
  resumeText,
  resumeKey,
  recommendationKey,
  isResumeCurrent,
  dismissedKey,
  expiresAt,
  encrypted,
  isProtected,
  now = Date.now(),
}) {
  if (!options?.length || !options.includes(text)) return null;
  const isResume = text === resumeText;
  const key = isResume ? resumeKey : recommendationKey;
  if (!key || dismissedKey === key) return null;
  if (isResume ? !isResumeCurrent?.(text) : Number.isFinite(expiresAt) && expiresAt * 1000 <= now) return null;
  // Typed, dictated, or edited-back text that happens to equal an option is user-authored:
  // never mark as a Tab preview, never wipe on Escape/Tab/revoke/expiry, and never block draft save.
  return {
    key,
    text,
    isTabPreview: false,
    keepVolatileOnEdit: false,
    clearOnRevoke: false,
  };
}

export function buildTabRecommendationSelection({
  option,
  resumeText,
  resumeKey,
  recommendationKey,
  encrypted,
  isProtected,
  adoption = null,
}) {
  const isResume = option === resumeText;
  const key = isResume ? resumeKey : recommendationKey;
  return {
    key,
    text: option,
    isTabPreview: true,
    // Once the user edits away from the unedited preview, normal draft saving resumes immediately.
    keepVolatileOnEdit: false,
    // Only unadopted Tab-populated protected previews should clear on hide/disconnect/revocation.
    clearOnRevoke: Boolean(!isResume && isProtected),
    adoption: !isResume && isProtected ? (adoption || null) : null,
  };
}

export function isEditableRecommendationPreview({ linked, composerText }) {
  return Boolean(linked?.isTabPreview && composerText === linked.text);
}

export function shouldClearUnadoptedPreviewOnUnlink({ linked, composerText }) {
  return Boolean(linked?.isTabPreview && linked?.clearOnRevoke && composerText === linked.text);
}

/**
 * Return the protected recommendation adoption scope ONLY when the composer still
 * holds an unedited Tab-populated protected preview. Once edited by the user (or
 * typed/dictated independently), the text is ordinary user input with no stale
 * recommendation scope attached.
 */
export function resolveComposerProtectedAdoption({ linked, composerText }) {
  if (!shouldClearUnadoptedPreviewOnUnlink({ linked, composerText })) return null;
  return linked?.adoption || null;
}

export function finishDictationBeforeRecommendationSend({
  dictationState,
  dictationLocked,
  flushDictationForSend,
  cancelLocalDictation,
}) {
  if (dictationLocked) {
    flushDictationForSend?.();
    return "flushed";
  }
  if (dictationState && dictationState !== "idle") {
    cancelLocalDictation?.();
    return "cancelled";
  }
  return "idle";
}
