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
  WORKSPACE_EXPAND_TREE_WEIGHT,
  WORKSPACE_EXPAND_THREE_COL_WEIGHT_SUM,
  WORKSPACE_EXPAND_PANE_WEIGHT,
  WORKSPACE_EXPAND_CHAT_WEIGHT,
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

test("computeNormalThreeColFit allocates 1/6 tree and 6:5 pane:chat independent of prior widths", () => {
  // On 1100px (assignable content budget B = 1100 - 58 = 1042):
  // tree = round(1042 / 6) = 174, pair = 868 -> pane = round(868 * 6 / 11) = 473, chat = 395
  // regardless of prior tree/pane/chat widths (120/180/270/500)
  for (const [tree, pane, chat] of [
    [120, 600, 450],
    [180, 530, 450],
    [270, 530, 450],
    [500, 800, 360],
  ]) {
    const res = computeNormalThreeColFit({
      rowWidthPx: 1100,
      currentTreePx: tree,
      currentPanePx: pane,
      currentChatContentPx: chat,
    });
    assert.equal(res.canFit, true);
    assert.equal(res.treeWidth, 174);
    assert.equal(res.paneWidth, 473);
    assert.equal(res.chatContentMaxPx, 395);
    assert.equal(wideTreeTotalNeeded(res), 1100);
    assert.ok(Math.abs(res.paneWidth / res.chatContentMaxPx - 1.2) < 0.01);
  }

  // On 1200px (B = 1142 -> tree = 190, pair = 952 -> pane = 519, chat = 433, ratio = 1.1986)
  const r1200 = computeNormalThreeColFit({
    rowWidthPx: 1200,
    currentTreePx: 500,
    currentPanePx: 800,
    currentChatContentPx: 360,
  });
  assert.equal(r1200.treeWidth, 190);
  assert.equal(r1200.paneWidth, 519);
  assert.equal(r1200.chatContentMaxPx, 433);
  assert.equal(wideTreeTotalNeeded(r1200), 1200);
  assert.ok(Math.abs(r1200.paneWidth / r1200.chatContentMaxPx - 1.2) < 0.01);

  // Near floor 1000px (B = 942 -> tree = 157, pair = 785 -> ideal chat 357 < 360 -> chat floors at 360, pane = 425)
  const r1000 = computeNormalThreeColFit({
    rowWidthPx: 1000,
    currentTreePx: 500,
    currentPanePx: 700,
    currentChatContentPx: 360,
  });
  assert.equal(r1000.canFit, true);
  assert.equal(r1000.treeWidth, 157);
  assert.equal(r1000.paneWidth, 425);
  assert.equal(r1000.chatContentMaxPx, 360);
  assert.equal(wideTreeTotalNeeded(r1000), 1000);

  // Near floor 900px (B = 842 -> tree = 140, pair = 702 -> chat floors at 360, pane = 342)
  const r900 = computeNormalThreeColFit({
    rowWidthPx: 900,
    currentTreePx: 500,
    currentPanePx: 600,
    currentChatContentPx: 450,
  });
  assert.equal(r900.canFit, true);
  assert.equal(r900.treeWidth, 140);
  assert.equal(r900.paneWidth, 342);
  assert.equal(r900.chatContentMaxPx, 360);
  assert.equal(wideTreeTotalNeeded(r900), 900);

  // Pane hard cap constraint on wide Pin (maxPanePx = 450 at 1200px -> pane caps at 450, chat absorbs remaining 502)
  const rCapped = computeNormalThreeColFit({
    rowWidthPx: 1200,
    maxPanePx: 450,
  });
  assert.equal(rCapped.canFit, true);
  assert.equal(rCapped.treeWidth, 190);
  assert.equal(rCapped.paneWidth, 450);
  assert.equal(rCapped.chatContentMaxPx, 502);
  assert.equal(wideTreeTotalNeeded(rCapped), 1200);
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

test("computeWorkspaceProportionalExpand allocates 6:5 doc:chat up to 1800px cap and hides on re-eval even if still < 60%", () => {
  // 1777 -> tree=296, pair=1481 -> pane=808, chat=673 (ratio 1.2006 = 6:5, fits inside even small 820px cap!)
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
  assert.equal(first.targetSpanPx, 1800);
  assert.equal(first.treeWidth, 296);
  assert.equal(first.paneWidth, 808);
  assert.equal(first.chatContentMaxPx, 673);
  assert.ok(Math.abs(first.paneWidth / first.chatContentMaxPx - 1.2) < 0.01);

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

test("computeWorkspaceProportionalExpand rebalances extreme imbalance and respects tight pane hard cap", () => {
  // Extreme imbalance (pane at 820px cap, chat narrow 360px) on 2560px -> cleanly rebalances to 296 / 808 / 673 (6:5)
  const res = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2560,
    wideTreeActive: true,
    currentTreePx: 180,
    currentPanePx: 820,
    currentChatContentPx: 360,
    maxPanePx: 820,
  });
  assert.equal(res.canExpand, true);
  assert.equal(res.stopReason, "total-cap");
  assert.equal(res.targetSpanPx, 1800);
  assert.equal(res.treeWidth, 296);
  assert.equal(res.paneWidth, 808);
  assert.equal(res.chatContentMaxPx, 673);
  assert.ok(Math.abs(res.paneWidth / res.chatContentMaxPx - 1.2) < 0.01);

  // Tight pane hard cap (e.g. 760px < ideal 808px): clamps pane at 760 and chat takes remaining 721 without overflow
  const tight = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2560,
    wideTreeActive: true,
    currentTreePx: 180,
    currentPanePx: 600,
    currentChatContentPx: 360,
    maxPanePx: 760,
  });
  assert.equal(tight.canExpand, true);
  assert.equal(tight.stopReason, "pane-cap");
  assert.equal(tight.targetSpanPx, 1800);
  assert.equal(tight.treeWidth, 296);
  assert.equal(tight.paneWidth, 760);
  assert.equal(tight.chatContentMaxPx, 721);

  // Re-evaluating after click must return canExpand: false
  const after = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2560,
    wideTreeActive: true,
    currentTreePx: res.treeWidth,
    currentPanePx: res.paneWidth,
    currentChatContentPx: res.chatContentMaxPx,
    maxPanePx: 820,
  });
  assert.equal(after.canExpand, false);
});

test("computeWorkspaceProportionalExpand handles 2-col pane hard cap and unconstrained 6:5 cleanly", () => {
  // 2-col normal doc with small preset cap (820px) on 2560px: pairBudget = 1778 -> ideal 970 > 820,
  // so pane caps cleanly at 820 and chat takes remaining 958 without exceeding cap.
  const capped = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2560,
    wideTreeActive: false,
    currentTreePx: 0,
    currentPanePx: 530,
    currentChatContentPx: 360,
    maxPanePx: 820,
  });
  assert.equal(capped.canExpand, true);
  assert.equal(capped.stopReason, "pane-cap");
  assert.equal(capped.paneWidth, 820);
  assert.equal(capped.chatContentMaxPx, 958);
  assert.equal(capped.targetSpanPx, 1800);

  // 2-col CoBrowser / xwide on 2560px (maxPanePx = 2172): pairBudget = 1778 -> pane = 970, chat = 808 (6:5)
  const xwide = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2560,
    wideTreeActive: false,
    currentTreePx: 0,
    currentPanePx: 950,
    currentChatContentPx: 360,
    maxPanePx: 2172,
  });
  assert.equal(xwide.canExpand, true);
  assert.equal(xwide.stopReason, "total-cap");
  assert.equal(xwide.paneWidth, 970);
  assert.equal(xwide.chatContentMaxPx, 808);
  assert.equal(xwide.targetSpanPx, 1800);
  assert.ok(Math.abs(xwide.paneWidth / xwide.chatContentMaxPx - 1.2) < 0.01);
});

test("computeWorkspaceProportionalExpand converges any initial tree width (120/270/500) to 1/6 tree + 6:5 pane:chat without accumulation", () => {
  assert.equal(WORKSPACE_EXPAND_TREE_WEIGHT, 1);
  assert.equal(WORKSPACE_EXPAND_THREE_COL_WEIGHT_SUM, 6);
  assert.equal(WORKSPACE_EXPAND_PANE_WEIGHT, 6);
  assert.equal(WORKSPACE_EXPAND_CHAT_WEIGHT, 5);

  const expected = { treeWidth: 296, paneWidth: 808, chatContentMaxPx: 673, targetSpanPx: 1800 };
  for (const [tree, pane, chat] of [
    [120, 530, 450],
    [270, 530, 450],
    [500, 400, 360],
  ]) {
    const res = computeWorkspaceProportionalExpand({
      layoutRowWidthPx: 2560,
      wideTreeActive: true,
      currentTreePx: tree,
      currentPanePx: pane,
      currentChatContentPx: chat,
      maxPanePx: 820,
    });
    assert.equal(res.canExpand, true);
    assert.equal(res.treeWidth, expected.treeWidth);
    assert.equal(res.paneWidth, expected.paneWidth);
    assert.equal(res.chatContentMaxPx, expected.chatContentMaxPx);
    assert.equal(res.targetSpanPx, expected.targetSpanPx);
    assert.ok(Math.abs(res.paneWidth / res.chatContentMaxPx - 1.2) < 0.01);
  }

  // Repeated cycle: shrink pane & chat manually after expanding, then expand again -> MUST stay 296/808/673 (no drift!)
  const repeat = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 2560,
    wideTreeActive: true,
    currentTreePx: expected.treeWidth,
    currentPanePx: 420,
    currentChatContentPx: 360,
    maxPanePx: 820,
  });
  assert.equal(repeat.canExpand, true);
  assert.equal(repeat.treeWidth, expected.treeWidth);
  assert.equal(repeat.paneWidth, expected.paneWidth);
  assert.equal(repeat.chatContentMaxPx, expected.chatContentMaxPx);

  // Window < 1800px (1600px, 55.2% occupancy): 1542 -> tree=257, pair=1285 -> pane=701, chat=584 (ratio 1.2003 = 6:5)
  const winBound = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 1600,
    wideTreeActive: true,
    currentTreePx: 120,
    currentPanePx: 380,
    currentChatContentPx: 360,
    maxPanePx: 820,
  });
  assert.equal(winBound.canExpand, true);
  assert.equal(winBound.stopReason, "window");
  assert.equal(winBound.targetSpanPx, 1600 - 35);
  assert.equal(winBound.treeWidth, 257);
  assert.equal(winBound.paneWidth, 701);
  assert.equal(winBound.chatContentMaxPx, 584);
  assert.ok(Math.abs(winBound.paneWidth / winBound.chatContentMaxPx - 1.2) < 0.01);
});

test("computeWorkspaceProportionalExpand splits 2-col (CoBrowser/narrowed) 6:5 and stops at window physical margins when window < 1800px", () => {
  // 2-col imbalanced CoBrowser on 1760px window: maxSpan=1725, pairBudget=1703 -> pane=929, chat=774 (ratio 1.2003)
  const res = computeWorkspaceProportionalExpand({
    layoutRowWidthPx: 1760,
    wideTreeActive: false,
    currentTreePx: 0,
    currentPanePx: 650,
    currentChatContentPx: 360,
    maxPanePx: 1372, // 1760 - 28 - 360
  });
  assert.equal(res.canExpand, true);
  assert.equal(res.stopReason, "window");
  assert.equal(res.treeWidth, 0);
  assert.equal(res.paneWidth, 929);
  assert.equal(res.chatContentMaxPx, 774);
  assert.equal(res.targetSpanPx, 1760 - 35);
  assert.ok(Math.abs(res.paneWidth / res.chatContentMaxPx - 1.2) < 0.01);
});
