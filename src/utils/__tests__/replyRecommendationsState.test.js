import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTabRecommendationSelection,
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
    keepVolatileOnEdit: true,
    clearOnRevoke: false,
  });
  // Even if offer is revoked or expires, user's own typed/dictated text is never wiped.
  assert.equal(shouldClearUnadoptedPreviewOnUnlink({ linked: matched, composerText: "继续" }), false);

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

test("Tab-selected protected preview stays volatile and clears on revocation only while unedited", () => {
  const tabSelection = buildTabRecommendationSelection({
    option: "帮我核对配置",
    resumeText: null,
    resumeKey: null,
    recommendationKey: "protected-key-1",
    encrypted: true,
    isProtected: true,
  });
  assert.deepEqual(tabSelection, {
    key: "protected-key-1",
    text: "帮我核对配置",
    keepVolatileOnEdit: true,
    clearOnRevoke: true,
  });
  // Unedited Tab preview clears immediately on hide/disconnect/revocation/expiry.
  assert.equal(
    shouldClearUnadoptedPreviewOnUnlink({ linked: tabSelection, composerText: "帮我核对配置" }),
    true,
  );
  // Once user edits the text, it is user-authored and must not be wiped.
  assert.equal(
    shouldClearUnadoptedPreviewOnUnlink({ linked: tabSelection, composerText: "帮我核对配置并运行测试" }),
    false,
  );

  // Local resume suggestion does not set clearOnRevoke as a protected server offer.
  const resumeTabSelection = buildTabRecommendationSelection({
    option: "3 小时过去了，我们之前在聊什么来着？",
    resumeText: "3 小时过去了，我们之前在聊什么来着？",
    resumeKey: "resume-key-1",
    recommendationKey: "protected-key-1",
    encrypted: true,
    isProtected: true,
  });
  assert.equal(resumeTabSelection.clearOnRevoke, false);
  assert.equal(resumeTabSelection.keepVolatileOnEdit, true);
});
