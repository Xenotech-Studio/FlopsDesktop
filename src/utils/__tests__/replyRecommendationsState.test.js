import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTabRecommendationSelection,
  finishDictationBeforeRecommendationSend,
  isEditableRecommendationPreview,
  resolveComposerProtectedAdoption,
  resolveRecommendationMatch,
  selectActiveRecommendations,
  shouldClearUnadoptedPreviewOnUnlink,
} from "../../lib/replyRecommendationsState.js";

const scope = {
  account_id: "acct-1",
  conversation_id: "conv-1",
  agent_id: "agent-enc",
  binding_revision: "bind-1",
  agent_key_revision: "key-1",
  source_run_id: "run-1",
  source_message_id: "msg-1",
  source_message_version: 0,
};

test("selectActiveRecommendations unifies ordinary and encrypted-Agent protected offers with strict scope/expiry checks", () => {
  const now = 1_700_000_000_000;
  const protectedOfferState = {
    conversationId: "conv-1",
    accountId: "https://server:acct-1",
    offer: {
      scope,
      options_id: "run-1",
      expires_at: now / 1000 + 60,
      options: ["继续", "帮我核对配置"],
    },
  };

  const active = selectActiveRecommendations({
    replyRecommendations: null,
    protectedOfferState,
    panelId: "conv-1",
    protectedAccount: "https://server:acct-1",
    resumeAccount: "https://server:acct-1",
    eligible: true,
    now,
  });
  assert.ok(active);
  assert.deepEqual(active.options, ["继续", "帮我核对配置"]);
  assert.equal(active.encrypted, true);
  assert.equal(active.isProtected, true);
  assert.deepEqual(active.adoption, { scope, options_id: "run-1" });

  // Wrong conversation, wrong account, ineligible (e.g. sending/loading), or expired -> null.
  assert.equal(
    selectActiveRecommendations({
      replyRecommendations: null,
      protectedOfferState,
      panelId: "conv-2",
      protectedAccount: "https://server:acct-1",
      resumeAccount: "https://server:acct-1",
      eligible: true,
      now,
    }),
    null,
  );
  assert.equal(
    selectActiveRecommendations({
      replyRecommendations: null,
      protectedOfferState,
      panelId: "conv-1",
      protectedAccount: "https://server:other",
      resumeAccount: "https://server:other",
      eligible: true,
      now,
    }),
    null,
  );
  assert.equal(
    selectActiveRecommendations({
      replyRecommendations: null,
      protectedOfferState,
      panelId: "conv-1",
      protectedAccount: "https://server:acct-1",
      resumeAccount: "https://server:acct-1",
      eligible: false,
      now,
    }),
    null,
  );
  assert.equal(
    selectActiveRecommendations({
      replyRecommendations: null,
      protectedOfferState,
      panelId: "conv-1",
      protectedAccount: "https://server:acct-1",
      resumeAccount: "https://server:acct-1",
      eligible: true,
      now: now + 61_000,
    }),
    null,
  );
});

test("typed or voice-dictated text matching a protected option never clears user input on revoke/expiry", () => {
  const now = 1_700_000_000_000;
  const matched = resolveRecommendationMatch({
    text: "继续",
    options: ["继续", "帮我核对配置"],
    resumeText: null,
    resumeKey: null,
    recommendationKey: "protected-key-1",
    isResumeCurrent: () => false,
    dismissedKey: null,
    expiresAt: now / 1000 + 60,
    encrypted: true,
    isProtected: true,
    now,
  });
  assert.deepEqual(matched, {
    key: "protected-key-1",
    text: "继续",
    isTabPreview: false,
    keepVolatileOnEdit: false,
    clearOnRevoke: false,
  });
  // Even if offer is revoked/expires or Escape/Tab is pressed, user's own typed/dictated/edited-back text is never wiped.
  assert.equal(isEditableRecommendationPreview({ linked: matched, composerText: "继续" }), false);
  assert.equal(shouldClearUnadoptedPreviewOnUnlink({ linked: matched, composerText: "继续" }), false);
  assert.equal(resolveComposerProtectedAdoption({ linked: matched, composerText: "继续" }), null);

  // Dismissed recommendation cannot re-match (prevents double-send race).
  assert.equal(
    resolveRecommendationMatch({
      text: "继续",
      options: ["继续"],
      resumeText: null,
      resumeKey: null,
      recommendationKey: "protected-key-1",
      isResumeCurrent: () => false,
      dismissedKey: "protected-key-1",
      expiresAt: now / 1000 + 60,
      encrypted: true,
      isProtected: true,
      now,
    }),
    null,
  );
});

test("Tab-selected protected preview stays volatile, carries adoption scope, and clears on revocation only while unedited", () => {
  const adoption = { scope, options_id: "run-1" };
  const tabSelection = buildTabRecommendationSelection({
    option: "帮我核对配置",
    resumeText: null,
    resumeKey: null,
    recommendationKey: "protected-key-1",
    encrypted: true,
    isProtected: true,
    adoption,
  });
  assert.deepEqual(tabSelection, {
    key: "protected-key-1",
    text: "帮我核对配置",
    isTabPreview: true,
    keepVolatileOnEdit: false,
    clearOnRevoke: true,
    adoption,
  });
  // Unedited Tab preview clears immediately on hide/disconnect/revocation/expiry or Escape.
  assert.equal(
    isEditableRecommendationPreview({ linked: tabSelection, composerText: "帮我核对配置" }),
    true,
  );
  assert.equal(
    shouldClearUnadoptedPreviewOnUnlink({ linked: tabSelection, composerText: "帮我核对配置" }),
    true,
  );
  // Once user edits the text, it is user-authored: must not be wiped AND drops stale adoption scope.
  assert.equal(
    isEditableRecommendationPreview({ linked: tabSelection, composerText: "帮我核对配置并运行测试" }),
    false,
  );
  assert.equal(
    shouldClearUnadoptedPreviewOnUnlink({ linked: tabSelection, composerText: "帮我核对配置并运行测试" }),
    false,
  );
  assert.deepEqual(
    resolveComposerProtectedAdoption({ linked: tabSelection, composerText: "帮我核对配置" }),
    adoption,
  );
  assert.equal(
    resolveComposerProtectedAdoption({ linked: tabSelection, composerText: "帮我核对配置并运行测试" }),
    null,
  );

  // Local resume suggestion is a Tab preview but does not set clearOnRevoke or adoption as a protected server offer.
  const resumeTabSelection = buildTabRecommendationSelection({
    option: "3 小时过去了，我们之前在聊什么来着？",
    resumeText: "3 小时过去了，我们之前在聊什么来着？",
    resumeKey: "resume-key-1",
    recommendationKey: "protected-key-1",
    encrypted: true,
    isProtected: true,
    adoption,
  });
  assert.equal(resumeTabSelection.isTabPreview, true);
  assert.equal(resumeTabSelection.clearOnRevoke, false);
  assert.equal(resumeTabSelection.keepVolatileOnEdit, false);
  assert.equal(resumeTabSelection.adoption, null);
});

test("finishDictationBeforeRecommendationSend flushes locked dictation and cancels active unlocked dictation", () => {
  const calls = [];
  assert.equal(
    finishDictationBeforeRecommendationSend({
      dictationState: "recording",
      dictationLocked: true,
      flushDictationForSend: () => calls.push("flush"),
      cancelLocalDictation: () => calls.push("cancel"),
    }),
    "flushed",
  );
  assert.equal(
    finishDictationBeforeRecommendationSend({
      dictationState: "recording",
      dictationLocked: false,
      flushDictationForSend: () => calls.push("flush"),
      cancelLocalDictation: () => calls.push("cancel"),
    }),
    "cancelled",
  );
  assert.equal(
    finishDictationBeforeRecommendationSend({
      dictationState: "starting",
      dictationLocked: false,
      flushDictationForSend: () => calls.push("flush"),
      cancelLocalDictation: () => calls.push("cancel"),
    }),
    "cancelled",
  );
  assert.equal(
    finishDictationBeforeRecommendationSend({
      dictationState: "idle",
      dictationLocked: false,
      flushDictationForSend: () => calls.push("flush"),
      cancelLocalDictation: () => calls.push("cancel"),
    }),
    "idle",
  );
  assert.deepEqual(calls, ["flush", "cancel", "cancel"]);
});
