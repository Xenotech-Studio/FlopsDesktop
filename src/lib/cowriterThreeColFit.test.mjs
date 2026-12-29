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
