import test from "node:test";
import assert from "node:assert/strict";

import {
  THREE_COL_FIT_TREE_MIN_PX,
  THREE_COL_FIT_PANE_MIN_PX,
  THREE_COL_FIT_CHAT_CONTENT_MIN_PX,
  THREE_COL_FIT_CHAT_INLINE_PAD_PX,
  THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX,
  THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX,
  COWRITER_EXTERNAL_TREE_DEFAULT_WIDTH_PX,
  COCODER_EXTERNAL_TREE_DEFAULT_WIDTH_PX,
  parseSavedExternalTreeWidthPx,
  resolveExternalTreeWidthPx,
  isNormalWidthThreeColFitEligible,
  computeNormalThreeColFit,
  computeCowriterGroupPaddingLeftPx,
  WORKSPACE_EXPAND_RATIO_THRESHOLD,
  WORKSPACE_EXPAND_MAX_TOTAL_WIDTH_PX,
  computeWorkspaceProportionalExpand,
} from "./cowriterThreeColFit.js";
import {
  COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
  COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
  clampCowriterChatContentMaxWidthPx,
  maxCowriterChatContentWidthForMainPx,
  cowriterChatMainOuterWidthPx,
} from "./cowriterLayoutStorage.js";

function wideTreeTotalNeeded({ treeWidth, paneWidth, chatContentMaxPx }) {
  return (
    (treeWidth + 1) +
    paneWidth +
    28 +
    (chatContentMaxPx + 2 * THREE_COL_FIT_CHAT_INLINE_PAD_PX + THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX)
  );
}

test("isNormalWidthThreeColFitEligible allows only normal-width cowriter and cocoder", () => {
  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "cocoder", leftPaneWidthBucket: "" }), true);
  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "cowriter", leftPaneWidthBucket: "" }), true);

  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "cocoder", leftPaneWidthBucket: "flowbase" }), false);
  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "cowriter", leftPaneWidthBucket: "flowbase" }), false);
  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "coplanner", leftPaneWidthBucket: "xwide" }), false);
  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "cobrowser", leftPaneWidthBucket: "xwide" }), false);
  assert.equal(isNormalWidthThreeColFitEligible({ chatLayoutMode: "chat", leftPaneWidthBucket: "" }), false);
});

test("computeNormalThreeColFit proportionally shrinks normal widths to trigger existing cowriterWideTreeActive", () => {
  const rowW = 1100;
  const res = computeNormalThreeColFit({
    rowWidthPx: rowW,
    currentTreePx: 220,
    currentPanePx: 600,
    currentChatContentPx: 460,
  });

  assert.equal(res.canFit, true);
  assert.ok(res.treeWidth >= THREE_COL_FIT_TREE_MIN_PX);
  assert.ok(res.paneWidth >= THREE_COL_FIT_PANE_MIN_PX);
  assert.ok(res.chatContentMaxPx >= THREE_COL_FIT_CHAT_CONTENT_MIN_PX);
  assert.ok(wideTreeTotalNeeded(res) <= rowW, `Expected totalNeeded <= ${rowW}, got ${wideTreeTotalNeeded(res)}`);
  assert.ok(rowW - wideTreeTotalNeeded(res) <= 2, "Should utilize available row width tightly");
});

test("computeNormalThreeColFit respects existing floors at exact minimum 858px", () => {
  assert.equal(THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX, 29);
  assert.equal(THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX, 9);
  const exact = computeNormalThreeColFit({
    rowWidthPx: 858,
    currentTreePx: 180,
    currentPanePx: 530,
    currentChatContentPx: 450,
  });
  assert.equal(exact.canFit, true);
  assert.equal(exact.treeWidth, 120);
  assert.equal(exact.paneWidth, 320);
  assert.equal(exact.chatContentMaxPx, 360);
  assert.equal(wideTreeTotalNeeded(exact), 858);
});

test("computeNormalThreeColFit refuses widths below existing drag-bound minimum 858px cleanly", () => {
  for (const w of [0, -50, 600, 815, 857]) {
    const res = computeNormalThreeColFit({
      rowWidthPx: w,
      currentTreePx: 180,
      currentPanePx: 530,
      currentChatContentPx: 450,
    });
    assert.equal(res.canFit, false);
    assert.equal(res.minRowWidth, 858);
    assert.equal(res.treeWidth, 0);
    assert.equal(res.paneWidth, 0);
    assert.equal(res.chatContentMaxPx, 0);
  }
});

test("computeNormalThreeColFit scales proportionally when all three columns stay above floors", () => {
  const rowW = 1200;
  const res = computeNormalThreeColFit({
    rowWidthPx: rowW,
    currentTreePx: 200,
    currentPanePx: 600,
    currentChatContentPx: 500, // outer 520
  });
  assert.equal(res.canFit, true);
  assert.ok(wideTreeTotalNeeded(res) <= rowW);
  const ratioPaneTree = res.paneWidth / res.treeWidth;
  assert.ok(Math.abs(ratioPaneTree - 600 / 200) < 0.08);
});

test("resolveExternalTreeWidthPx uses 270px default for Cocoder only when no saved width exists", () => {
  assert.equal(COCODER_EXTERNAL_TREE_DEFAULT_WIDTH_PX, 270);
  assert.equal(COWRITER_EXTERNAL_TREE_DEFAULT_WIDTH_PX, 180);

  // New user (no saved preference)
  assert.equal(resolveExternalTreeWidthPx({ savedWidthPx: null, chatLayoutMode: "cocoder" }), 270);
  assert.equal(resolveExternalTreeWidthPx({ savedWidthPx: null, chatLayoutMode: "cowriter" }), 180);
  assert.equal(resolveExternalTreeWidthPx({ savedWidthPx: null, chatLayoutMode: "coplanner" }), 180);

  // Existing user preference always wins unchanged across modes
  assert.equal(resolveExternalTreeWidthPx({ savedWidthPx: 266, chatLayoutMode: "cocoder" }), 266);
  assert.equal(resolveExternalTreeWidthPx({ savedWidthPx: 266, chatLayoutMode: "cowriter" }), 266);
  assert.equal(resolveExternalTreeWidthPx({ savedWidthPx: 150, chatLayoutMode: "cocoder" }), 150);

  // parseSavedExternalTreeWidthPx validates bounds and treats empty/out-of-range as unset
  assert.equal(parseSavedExternalTreeWidthPx(null), null);
  assert.equal(parseSavedExternalTreeWidthPx(""), null);
  assert.equal(parseSavedExternalTreeWidthPx("266"), 266);
  assert.equal(parseSavedExternalTreeWidthPx(266), 266);
  assert.equal(parseSavedExternalTreeWidthPx(119), null);
  assert.equal(parseSavedExternalTreeWidthPx(601), null);
});

test("computeNormalThreeColFit works cleanly starting from new 270px Cocoder default", () => {
  const rowW = 1100;
  const res = computeNormalThreeColFit({
    rowWidthPx: rowW,
    currentTreePx: COCODER_EXTERNAL_TREE_DEFAULT_WIDTH_PX,
    currentPanePx: 530,
    currentChatContentPx: 450,
  });
  assert.equal(res.canFit, true);
  assert.ok(res.treeWidth >= THREE_COL_FIT_TREE_MIN_PX);
  assert.ok(res.paneWidth >= THREE_COL_FIT_PANE_MIN_PX);
  assert.ok(res.chatContentMaxPx >= THREE_COL_FIT_CHAT_CONTENT_MIN_PX);
  assert.ok(wideTreeTotalNeeded(res) <= rowW);
});

test("chat content width clamping accounts for optional 9px scrollbar gutter while keeping 3-arg compatibility", () => {
  assert.equal(COWRITER_DESKTOP_CHAT_INLINE_PAD_PX, 10);
  assert.equal(COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX, 9);
  // 3-arg legacy behavior preserved
  assert.equal(clampCowriterChatContentMaxWidthPx(600, 512, 10), 492);
  // 4-arg physical scrollbar-aware ceiling matches real .chat-area-scroll inner width
  assert.equal(clampCowriterChatContentMaxWidthPx(600, 512, 10, 9), 483);
  assert.equal(maxCowriterChatContentWidthForMainPx(512, 10, 9), 483);
  assert.equal(cowriterChatMainOuterWidthPx(483, 10, 9), 512);
});

test("computeCowriterGroupPaddingLeftPx centers 2-col and 3-col visible outer edges and floors cleanly at 16px", () => {
  // 1) Exact 3-col threshold (1308px: 16 + 270 + 1 + 530 + 12 + 479 = 1308) -> padLeft = 0 (left=16, right=19)
  assert.equal(
    computeCowriterGroupPaddingLeftPx({
      layoutRowWidthPx: 1308,
      wideTreeActive: true,
      treeWidthPx: 270,
      paneWidthPx: 530,
      chatMainOuterWidthPx: 479,
    }),
    0,
  );

  // 2) Overflow (narrower than min group, e.g. drawer open or tight 2-col) -> never negative, stays 0 (left=16)
  assert.equal(
    computeCowriterGroupPaddingLeftPx({
      layoutRowWidthPx: 1000,
      wideTreeActive: true,
      treeWidthPx: 270,
      paneWidthPx: 530,
      chatMainOuterWidthPx: 479,
    }),
    0,
  );

  // 3) 2560px wide 3-col (tree=270, pane=530, chat=450 -> chatOuter=479, visibleSpan=1273)
  // M_L = 16 + padLeft, M_R = 2560 - (M_L + 1273) -> must satisfy M_L === M_R === 643.5
  const pad3Col2560 = computeCowriterGroupPaddingLeftPx({
    layoutRowWidthPx: 2560,
    wideTreeActive: true,
    treeWidthPx: 270,
    paneWidthPx: 530,
    chatMainOuterWidthPx: 479,
  });
  const ml3 = 16 + pad3Col2560;
  const mr3 = 2560 - (ml3 + 270 + 1 + 530 + 12 + 10 + 450);
  assert.equal(ml3, 643.5);
  assert.equal(mr3, 643.5);

  // 4) 2560px wide 2-col (pane=600, chat=450 -> chatOuter=479, visibleSpan=1072)
  // M_L === M_R === 744
  const pad2Col2560 = computeCowriterGroupPaddingLeftPx({
    layoutRowWidthPx: 2560,
    wideTreeActive: false,
    treeWidthPx: 270,
    paneWidthPx: 600,
    chatMainOuterWidthPx: 479,
  });
  const ml2 = 16 + pad2Col2560;
  const mr2 = 2560 - (ml2 + 600 + 12 + 10 + 450);
  assert.equal(ml2, 744);
  assert.equal(mr2, 744);

  // 5) Small freeSpace (freeSpace=1 -> clamped to freeSpace so M_R never drops below 19px)
  const padSmall = computeCowriterGroupPaddingLeftPx({
    layoutRowWidthPx: 1309,
    wideTreeActive: true,
    treeWidthPx: 270,
    paneWidthPx: 530,
    chatMainOuterWidthPx: 479,
  });
  assert.equal(padSmall, 1); // M_L = 17, M_R = 19
});

test("computeWorkspaceProportionalExpand enforces strict < 60% threshold (59% / 60% / 61%)", () => {
  assert.equal(WORKSPACE_EXPAND_RATIO_THRESHOLD, 0.6);
  assert.equal(WORKSPACE_EXPAND_MAX_TOTAL_WIDTH_PX, 1800);

  // 3-col span = 180 + 1 + 530 + 12 + 10 + 450 = 1183px
  // Exact 60% -> rowW = 1183 / 0.6 = 1971.6667
  const at59 = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2006, // 1183 / 2006 = 58.97% < 60%
    wideTreeActive: true,
    currentTreePx: 180,
    currentPanePx: 530,
    currentChatContentPx: 450,
    maxPanePx: 820,
  });
  assert.equal(at59.canExpand, true);
  assert.ok(at59.occupancyRatio < 0.6);

  // Exact 60.0% (span = 1200, rowW = 2000 -> 0.600) must NOT show
  const atExact60 = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2000,
    wideTreeActive: true,
    currentTreePx: 200,
    currentPanePx: 527,
    currentChatContentPx: 450, // 200 + 527 + 450 + 23 = 1200 -> 1200/2000 = 0.6
    maxPanePx: 820,
  });
  assert.equal(atExact60.occupancyRatio, 0.6);
  assert.equal(atExact60.canExpand, false);

  const at61 = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 1940, // 1183 / 1940 = 60.98%
    wideTreeActive: true,
    currentTreePx: 180,
    currentPanePx: 530,
    currentChatContentPx: 450,
    maxPanePx: 820,
  });
  assert.equal(at61.canExpand, false);
});

test("computeWorkspaceProportionalExpand scales 3-col proportionally to 1800px cap and hides on re-eval even if still < 60%", () => {
  const first = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 3400, // 4K wide window
    wideTreeActive: true,
    currentTreePx: 270,
    currentPanePx: 530,
    currentChatContentPx: 450,
    maxPanePx: 820,
  });
  assert.equal(first.canExpand, true);
  assert.equal(first.stopReason, "total-cap");
  assert.ok(first.targetSpanPx <= 1800 && first.targetSpanPx >= 1796);
  // Proportions preserved across all 3 regions
  const rTree = first.treeWidth / 270;
  const rPane = first.paneWidth / 530;
  const rChat = first.chatContentMaxPx / 450;
  assert.ok(Math.abs(rTree - rPane) < 0.01);
  assert.ok(Math.abs(rPane - rChat) < 0.01);

  // Immediately re-evaluating on the same 3400px window (still 52.9% < 60%) MUST return canExpand: false!
  const second = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 3400,
    wideTreeActive: true,
    currentTreePx: first.treeWidth,
    currentPanePx: first.paneWidth,
    currentChatContentPx: first.chatContentMaxPx,
    maxPanePx: 820,
  });
  assert.ok(second.occupancyRatio < 0.6);
  assert.equal(second.canExpand, false);
});

test("computeWorkspaceProportionalExpand stops ALL regions together when any single region hits its hard cap", () => {
  // Pane (700 -> cap 820, k=1.1714) hits hard cap well before 1800px total cap (k=1.336)
  const res = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 3000,
    wideTreeActive: true,
    currentTreePx: 180,
    currentPanePx: 700,
    currentChatContentPx: 450,
    maxPanePx: 820,
  });
  assert.equal(res.canExpand, true);
  assert.equal(res.stopReason, "pane-cap");
  assert.equal(res.paneWidth, 820);
  assert.equal(res.treeWidth, Math.floor(180 * (820 / 700)));
  assert.equal(res.chatContentMaxPx, Math.floor(450 * (820 / 700)));

  // Re-evaluating after click must return canExpand: false (no single-column drift)
  const after = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 3000,
    wideTreeActive: true,
    currentTreePx: res.treeWidth,
    currentPanePx: res.paneWidth,
    currentChatContentPx: res.chatContentMaxPx,
    maxPanePx: 820,
  });
  assert.equal(after.canExpand, false);
});

test("computeWorkspaceProportionalExpand supports 2-col (CoBrowser/narrowed) and stops at window physical margins when window < 1800px", () => {
  // 2-col narrowed CoBrowser on 1600px window: 450 + 400 + 22 = 872px (54.5% < 60%)
  const res = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 1600,
    wideTreeActive: false,
    currentTreePx: 0,
    currentPanePx: 450,
    currentChatContentPx: 400,
    maxPanePx: 1212, // 1600 - 28 - 360
  });
  assert.equal(res.canExpand, true);
  assert.equal(res.stopReason, "window");
  assert.equal(res.treeWidth, 0);
  assert.ok(res.targetSpanPx <= 1600 - 35 && res.targetSpanPx >= 1600 - 37);
  assert.ok(Math.abs(res.paneWidth / 450 - res.chatContentMaxPx / 400) < 0.01);
});
