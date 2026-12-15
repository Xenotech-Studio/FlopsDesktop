import test from "node:test";
import assert from "node:assert/strict";
import {
  IDLE_DRAFT_CONTINUATION,
  appendContinuationToSlateDocument,
  beginDraftContinuationLoading,
  buildContinuationDraftContext,
  computeDraftSignature,
  cycleDraftContinuation,
  reconcileDraftContinuationOnUserEdit,
  resolveDraftContinuationSuccess,
  resolveEffectiveRecommendationDisplay,
  revertDraftContinuationPreview,
  shouldRevertContinuationOnRevoke,
  shouldSuppressDraftPersistForContinuation,
} from "../../lib/draftContinuationState.js";

test("appendContinuationToSlateDocument preserves paragraphs, skill-pill, and ref-pill losslessly", () => {
  const baseDoc = [
    {
      type: "paragraph",
      children: [
        { type: "skill-pill", slug: "debug", children: [{ text: "" }] },
        { text: "请查看 " },
        { type: "ref-pill", refKey: "r1", mention: "@server.py", children: [{ text: "" }] },
        { text: " 的报错" },
      ],
    },
  ];
  const withSuffix = appendContinuationToSlateDocument(baseDoc, "并给出修复方案");
  assert.equal(baseDoc[0].children[3].text, " 的报错"); // original unmutated
  assert.equal(withSuffix[0].children[0].type, "skill-pill");
  assert.equal(withSuffix[0].children[2].type, "ref-pill");
  assert.equal(withSuffix[0].children[3].text, " 的报错并给出修复方案");

  const restored = appendContinuationToSlateDocument(baseDoc, "");
  assert.deepEqual(restored, baseDoc);
});

test("Tab continuation lifecycle: loading -> ready -> single/multi cycle -> edit hides -> delete back restores without model call", () => {
  const baseDoc = [{ type: "paragraph", children: [{ text: "帮我看看" }] }];
  const baseSig = computeDraftSignature({ text: "帮我看看", skillSlug: null, refKeys: [] });

  let state = beginDraftContinuationLoading({
    conversationId: "conv-1",
    tailKey: "m1::r1",
    requestSeq: 1,
    baseSignature: baseSig,
    baseText: "帮我看看",
    baseDocument: baseDoc,
  });

  // Loading shows 3-dot placeholder in ReplyRecommendations slot
  const loadingView = resolveEffectiveRecommendationDisplay({
    ordinaryOptions: ["继续"],
    ordinaryGenerating: false,
    continuationState: state,
    composerIsEmpty: false,
    composerSignature: baseSig,
    ordinaryPreviewActive: false,
    continuationEligible: true,
  });
  assert.equal(loadingView.mode, "continuation");
  assert.equal(loadingView.generating, true);
  assert.equal(loadingView.options, null);

  // Stale sequence ignored
  const staleAttempt = resolveDraftContinuationSuccess(state, {
    conversationId: "conv-1",
    tailKey: "m1::r1",
    requestSeq: 999,
    currentSignature: baseSig,
    options: ["过期"],
  });
  assert.equal(staleAttempt.status, "loading");

  // Resolve with 2 options (supports 1 primary and multi-option cycling)
  state = resolveDraftContinuationSuccess(state, {
    conversationId: "conv-1",
    tailKey: "m1::r1",
    requestSeq: 1,
    currentSignature: baseSig,
    options: ["日志里的 502 错误", "配置文件的超时参数"],
    encrypted: false,
    isProtected: true,
  });
  assert.equal(state.status, "ready");
  assert.equal(state.activeIndex, null);
  assert.equal(state.visible, true);
  assert.equal(shouldSuppressDraftPersistForContinuation(state), false);

  // Tab 1 -> applies option 0, preserves base text
  const step1 = cycleDraftContinuation(state);
  assert.equal(step1.suffixText, "日志里的 502 错误");
  assert.equal(step1.document[0].children[0].text, "帮我看看日志里的 502 错误");
  state = step1.nextState;
  assert.equal(state.activeIndex, 0);
  assert.equal(shouldSuppressDraftPersistForContinuation(state), true);
  assert.equal(shouldRevertContinuationOnRevoke(state), true);

  // Tab 2 -> applies option 1
  const step2 = cycleDraftContinuation(state);
  assert.equal(step2.suffixText, "配置文件的超时参数");
  assert.equal(step2.document[0].children[0].text, "帮我看看配置文件的超时参数");
  state = step2.nextState;
  assert.equal(state.activeIndex, 1);

  // Tab 3 -> cycles back to original input ("不续写")
  const step3 = cycleDraftContinuation(state);
  assert.equal(step3.suffixText, "");
  assert.equal(step3.document[0].children[0].text, "帮我看看");
  state = step3.nextState;
  assert.equal(state.activeIndex, null);
  assert.equal(shouldSuppressDraftPersistForContinuation(state), false);

  // Tab 4 -> wraps back to option 0, Escape reverts to original input
  const step4 = cycleDraftContinuation(state);
  const reverted = revertDraftContinuationPreview(step4.nextState);
  assert.equal(reverted.nextState.activeIndex, null);
  assert.equal(reverted.nextState.visible, true);
  assert.equal(reverted.document[0].children[0].text, "帮我看看");
  state = reverted.nextState;

  // User types extra char -> exits candidate state and hides pills
  const editedSig = computeDraftSignature({ text: "帮我看看这", skillSlug: null, refKeys: [] });
  const afterEdit = reconcileDraftContinuationOnUserEdit(state, {
    currentSignature: editedSig,
    isEmpty: false,
  });
  assert.equal(afterEdit.abortInFlight, false);
  assert.equal(afterEdit.nextState.visible, false);
  assert.equal(afterEdit.nextState.activeIndex, null);
  state = afterEdit.nextState;

  const hiddenView = resolveEffectiveRecommendationDisplay({
    continuationState: state,
    composerIsEmpty: false,
    composerSignature: editedSig,
    continuationEligible: true,
  });
  assert.equal(hiddenView.mode, "none");

  // User deletes back to exact original input -> cached suggestions reappear without model call!
  const afterDeleteBack = reconcileDraftContinuationOnUserEdit(state, {
    currentSignature: baseSig,
    isEmpty: false,
  });
  assert.equal(afterDeleteBack.nextState.visible, true);
  assert.equal(afterDeleteBack.nextState.activeIndex, null);
  assert.deepEqual(afterDeleteBack.nextState.options, ["日志里的 502 错误", "配置文件的超时参数"]);

  // User edits during loading -> aborts in-flight request immediately
  const loadingState = beginDraftContinuationLoading({
    conversationId: "conv-1",
    tailKey: "m1::r1",
    requestSeq: 2,
    baseSignature: baseSig,
    baseText: "帮我看看",
    baseDocument: baseDoc,
  });
  const aborted = reconcileDraftContinuationOnUserEdit(loadingState, {
    currentSignature: editedSig,
    isEmpty: false,
  });
  assert.equal(aborted.abortInFlight, true);
  assert.deepEqual(aborted.nextState, IDLE_DRAFT_CONTINUATION);
});

test("buildContinuationDraftContext sanitizes refs and ready attachments without secrets", () => {
  const refsMap = new Map([
    [
      "r1",
      {
        key: "r1",
        mention_text: "@nginx.conf",
        title: "nginx.conf",
        kind: "file",
        content_md: "PRIVATE_FILE_BODY",
      },
    ],
  ]);
  const ctx = buildContinuationDraftContext({
    refKeys: ["r1"],
    refDataByKey: refsMap,
    pendingAttachments: [
      { id: "a1", name: "shot.png", kind: "image", mimeType: "image/png", status: "ready", cosUrl: "https://secret" },
      { id: "a2", name: "broken.png", kind: "image", mimeType: "image/png", status: "error" },
    ],
  });
  assert.deepEqual(ctx.draftRefs, [{ mention: "@nginx.conf", title: "nginx.conf", kind: "file" }]);
  assert.deepEqual(ctx.draftAttachments, [{ name: "shot.png", kind: "image", mime_type: "image/png" }]);
});
