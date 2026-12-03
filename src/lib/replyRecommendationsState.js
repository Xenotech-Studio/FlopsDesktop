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
      expiresAt: replyRecommendations.expires_at,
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
    (!offer.expires_at || offer.expires_at * 1000 > now)
  ) {
    return {
      key: JSON.stringify([resumeAccount, panelId, offer.options_id, offer.scope]),
      options: offer.options,
      expiresAt: offer.expires_at ?? Number.POSITIVE_INFINITY,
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
  if (isResume ? !isResumeCurrent?.(text) : expiresAt * 1000 <= now) return null;
  // Typed or dictated text that happens to equal an option must never be wiped on revoke/expiry.
  return {
    key,
    text,
    keepVolatileOnEdit: Boolean(isResume || encrypted || isProtected),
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
    keepVolatileOnEdit: Boolean(isResume || encrypted || isProtected),
    // Only unadopted Tab-populated protected previews should clear on hide/disconnect/revocation.
    clearOnRevoke: Boolean(!isResume && isProtected),
    adoption: !isResume && isProtected ? (adoption || null) : null,
  };
}

export function shouldClearUnadoptedPreviewOnUnlink({ linked, composerText }) {
  return Boolean(linked?.clearOnRevoke && composerText === linked.text);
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
