/**
 * One-shot normal-width three-column fit calculation for CoWriter (CoDoc) and Cocoder.
 *
 * Strictly reuses the existing drag bounds and `cowriterWideTreeActive` threshold
 * without introducing any separate layout mode:
 *   - Tree width floor: 120px (COWRITER_EXTERNAL_TREE_MIN_WIDTH_PX)
 *   - Pane width floor: 320px (existing clampCowriterPaneWidthPx / CSS min-width)
 *   - Chat content floor: 360px (COWRITER_CHAT_CONTENT_MIN_PX, outer 389px with 2×10px inline pad + 9px scrollbar gutter)
 *   - Wide-tree physical overhead: 16 (base left outer margin, aligned with top bar) + 1 (tree margin-right) + 12 (doc-to-chat split gap) = 29px
 *
 * Strictly restricted to normal-width content (`leftPaneWidthBucket === ""`) in
 * `cowriter` and `cocoder` modes; wide ("flowbase") and extra-wide ("xwide") buckets
 * keep their existing behavior.
 */

export const THREE_COL_FIT_TREE_MIN_PX = 120;
export const THREE_COL_FIT_TREE_MAX_PX = 600;
export const COWRITER_EXTERNAL_TREE_DEFAULT_WIDTH_PX = 180;
export const COCODER_EXTERNAL_TREE_DEFAULT_WIDTH_PX = 270;
export const THREE_COL_FIT_PANE_MIN_PX = 320;
export const THREE_COL_FIT_CHAT_CONTENT_MIN_PX = 360;
export const THREE_COL_FIT_CHAT_CONTENT_HARD_MAX_PX = 1200;
export const THREE_COL_FIT_CHAT_INLINE_PAD_PX = 10;
export const THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX = 9;
export const THREE_COL_FIT_BASE_LEFT_MARGIN_PX = 16; // matches --chat-doc-composer-inline / top sidebar button
export const THREE_COL_FIT_TREE_RIGHT_GAP_PX = 1; // matches .cowriter-external-tree-wrap margin-right
export const THREE_COL_FIT_DOC_RIGHT_GAP_PX = 12; // matches --chat-doc-cowriter-split-gap
export const THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX = 29; // 1 (tree margin-right) + 28 (16 base left + 12 doc-to-chat split gap)

/**
 * Workspace auto-expand defaults:
 *   - Show hanging expand capsule when visible content span is strictly < 60% of visible window row width.
 *   - In 3-column mode, allocate directory tree to 1/6 of the assignable content budget (clamped to [120, 600],
 *     preserving doc/chat floors) and split the remaining visible width 6 : 5 between doc/code pane and chat
 *     content — independent of prior sidebar width so repeated expand/shrink cycles never accumulate tree bloat.
 *   - In 2-column mode (no external tree, e.g., CoBrowser / narrow panes), split visible width 6 : 5 between
 *     pane and chat content.
 *   - Stops at:
 *       1) available window inner span (`layoutRowWidthPx - 16 - 19`), OR
 *       2) reasonable total visible width ceiling (`1800px`), OR
 *       3) existing per-region hard max-width caps (tree 600, doc pane 820/880/960 or row-capped flowbase/xwide, chat 1200).
 */
export const WORKSPACE_EXPAND_RATIO_THRESHOLD = 0.6;
export const WORKSPACE_EXPAND_MAX_TOTAL_WIDTH_PX = 1800;
export const WORKSPACE_EXPAND_MIN_GAIN_PX = 4;
export const WORKSPACE_EXPAND_HANGING_GAP_PX = 22;
export const WORKSPACE_EXPAND_MIN_HANGING_SLOT_PX = 64;
export const WORKSPACE_EXPAND_TREE_WEIGHT = 1;
export const WORKSPACE_EXPAND_THREE_COL_WEIGHT_SUM = 6; // directory = 1/6 of assignable 3-col content budget
export const WORKSPACE_EXPAND_PANE_WEIGHT = 6;
export const WORKSPACE_EXPAND_CHAT_WEIGHT = 5; // doc/code/browser pane : chat visible content = 6 : 5

/**
 * Parse a persisted external tree width value from localSettings.
 * Returns null when unset or out of valid drag bounds so mode-specific defaults apply.
 */
export function parseSavedExternalTreeWidthPx(raw) {
  if (raw == null || raw === "") return null;
  const n = parseInt(String(raw).trim(), 10);
  if (
    Number.isFinite(n) &&
    n >= THREE_COL_FIT_TREE_MIN_PX &&
    n <= THREE_COL_FIT_TREE_MAX_PX
  ) {
    return n;
  }
  return null;
}

/**
 * Resolve the effective directory sidebar width:
 *   - User-saved preference always wins (preserving existing manual width across all modes).
 *   - When unset, Cocoder defaults to 270px (rounded from 266px) while CoDoc/CoPlanner keep 180px.
 */
export function resolveExternalTreeWidthPx({ savedWidthPx, chatLayoutMode }) {
  if (
    savedWidthPx != null &&
    Number.isFinite(savedWidthPx) &&
    savedWidthPx >= THREE_COL_FIT_TREE_MIN_PX &&
    savedWidthPx <= THREE_COL_FIT_TREE_MAX_PX
  ) {
    return savedWidthPx;
  }
  return chatLayoutMode === "cocoder"
    ? COCODER_EXTERNAL_TREE_DEFAULT_WIDTH_PX
    : COWRITER_EXTERNAL_TREE_DEFAULT_WIDTH_PX;
}

export function isNormalWidthThreeColFitEligible({ chatLayoutMode, leftPaneWidthBucket }) {
  return (
    (chatLayoutMode === "cowriter" || chatLayoutMode === "cocoder") &&
    leftPaneWidthBucket === ""
  );
}

function sanitizePositive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function splitWeightedPairWithBounds(
  budget,
  minA,
  maxA,
  minB,
  maxB,
  weightA = WORKSPACE_EXPAND_PANE_WEIGHT,
  weightB = WORKSPACE_EXPAND_CHAT_WEIGHT,
) {
  const safeMaxA = Math.max(minA, maxA);
  const safeMaxB = Math.max(minB, maxB);
  const clampedBudget = Math.max(minA + minB, Math.min(safeMaxA + safeMaxB, Math.floor(budget)));
  const totalWeight = weightA + weightB;
  const idealA = Math.round((clampedBudget * weightA) / totalWeight);

  let a = Math.max(minA, Math.min(safeMaxA, idealA));
  let b = Math.max(minB, Math.min(safeMaxB, clampedBudget - a));
  a = Math.max(minA, Math.min(safeMaxA, clampedBudget - b));
  return [a, b];
}

/**
 * Compute one-shot normal-width three-column fit (`treeWidth`, `paneWidth`, `chatContentMaxPx`)
 * that satisfies `cowriterWideTreeActive` within existing drag bounds:
 *   - Directory tree ignores prior saved width and targets a fixed 1/6 share of the assignable
 *     3-column content budget `B`, clamped to `[120, 600]` while always reserving at least
 *     `minPane + minChat` (320 + 360) for the two main columns.
 *   - Remaining content width (`B - treeWidth`) is split 6 : 5 between visible doc/code pane width
 *     and visible chat content width (`paneWidth : chatContentMaxPx ≈ 6 : 5`, clamped cleanly by
 *     physical floors/caps without overflowing).
 */
export function computeNormalThreeColFit({
  rowWidthPx,
  currentTreePx = 180,
  currentPanePx = 530,
  currentChatContentPx = 450,
  maxPanePx = 960,
  inlinePadPx = THREE_COL_FIT_CHAT_INLINE_PAD_PX,
  scrollbarGutterPx = THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX,
  overheadPx = THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX,
}) {
  void currentTreePx;
  void currentPanePx;
  void currentChatContentPx;
  const row = Math.floor(Number(rowWidthPx));
  const pad = Math.max(0, Math.round(Number.isFinite(Number(inlinePadPx)) ? Number(inlinePadPx) : THREE_COL_FIT_CHAT_INLINE_PAD_PX));
  const gutter = Math.max(0, Math.round(Number.isFinite(Number(scrollbarGutterPx)) ? Number(scrollbarGutterPx) : THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX));
  const overhead = Math.max(0, Math.round(sanitizePositive(overheadPx, THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX)));

  const minTree = THREE_COL_FIT_TREE_MIN_PX;
  const minPane = THREE_COL_FIT_PANE_MIN_PX;
  const minChat = THREE_COL_FIT_CHAT_CONTENT_MIN_PX;
  const chatFixedPx = 2 * pad + gutter;
  const minChatOuter = minChat + chatFixedPx;
  const minRowWidth = minTree + minPane + minChatOuter + overhead;

  if (!Number.isFinite(row) || row < minRowWidth) {
    return {
      canFit: false,
      minRowWidth,
      treeWidth: 0,
      paneWidth: 0,
      chatContentMaxPx: 0,
    };
  }

  const contentBudget = row - overhead - chatFixedPx;
  const paneCap = Math.max(minPane, Math.floor(sanitizePositive(maxPanePx, 960)));
  const chatCap = THREE_COL_FIT_CHAT_CONTENT_HARD_MAX_PX;

  const maxTreeAllowed = Math.min(THREE_COL_FIT_TREE_MAX_PX, contentBudget - (minPane + minChat));
  const targetTree = Math.round(
    (contentBudget * WORKSPACE_EXPAND_TREE_WEIGHT) / WORKSPACE_EXPAND_THREE_COL_WEIGHT_SUM,
  );
  const treeWidth = Math.max(minTree, Math.min(maxTreeAllowed, targetTree));

  const pairBudget = contentBudget - treeWidth;
  const [paneWidth, chatContentMaxPx] = splitWeightedPairWithBounds(
    pairBudget,
    minPane,
    paneCap,
    minChat,
    chatCap,
  );

  return {
    canFit: true,
    minRowWidth,
    treeWidth,
    paneWidth,
    chatContentMaxPx,
  };
}

/**
 * Compute extra left offset (`--cowriter-group-padding-left`) that horizontally centers
 * the visible 2-column (doc + chat) or 3-column (tree + doc + chat) group within the
 * available visible row width (`layoutRowWidthPx`), measured from real visual outer edges:
 *   - Left outer edge:  baseLeftMarginPx (16px, aligned with top global sidebar button) + padLeft
 *   - Right outer edge: chatMinRightOuterPx (19px = 10px inline pad + 9px scrollbar) + (freeSpace - padLeft)
 *
 * When `freeSpace <= 0` (tight / threshold / narrow window), returns 0 so the left edge
 * stays safely at `baseLeftMarginPx` (16px, never flush at 0px) and never goes negative.
 * When `freeSpace > 0`, centers the visible group so `M_L === M_R` (clamped to `[baseLeft, baseLeft + freeSpace]`
 * so neither side is ever compressed below its physical minimum margin).
 */
export function computeCowriterGroupPaddingLeftPx({
  layoutRowWidthPx,
  wideTreeActive,
  treeWidthPx = 0,
  paneWidthPx = 0,
  chatMainOuterWidthPx = 0,
  baseLeftMarginPx = THREE_COL_FIT_BASE_LEFT_MARGIN_PX,
  treeRightGapPx = THREE_COL_FIT_TREE_RIGHT_GAP_PX,
  docRightGapPx = THREE_COL_FIT_DOC_RIGHT_GAP_PX,
  chatMinRightOuterPx = THREE_COL_FIT_CHAT_INLINE_PAD_PX + THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX,
}) {
  const rowW = Number(layoutRowWidthPx);
  if (!Number.isFinite(rowW) || rowW <= 0) return 0;

  const baseLeft = Math.max(0, Number(baseLeftMarginPx) || 0);
  const minRight = Math.max(0, Number(chatMinRightOuterPx) || 0);
  const treeOccupy = wideTreeActive
    ? Math.max(0, Number(treeWidthPx) || 0) + Math.max(0, Number(treeRightGapPx) || 0)
    : 0;
  const docGap = Math.max(0, Number(docRightGapPx) || 0);
  const paneW = Math.max(0, Number(paneWidthPx) || 0);
  const chatOuter = Math.max(0, Number(chatMainOuterWidthPx) || 0);

  const minGroupW = baseLeft + treeOccupy + paneW + docGap + chatOuter;
  const freeSpace = rowW - minGroupW;
  if (freeSpace <= 0) return 0;

  // Total outer blank M_L + M_R = freeSpace + baseLeft + minRight;
  // target M_L = (M_L + M_R) / 2 -> padLeft = target - baseLeft, clamped to [0, freeSpace].
  const targetLeft = (freeSpace + baseLeft + minRight) / 2;
  const clampedLeft = Math.max(baseLeft, Math.min(baseLeft + freeSpace, targetLeft));
  return clampedLeft - baseLeft;
}

/**
 * Compute one-shot proportional expansion for all currently visible workspace regions
 * (3-column: tree + pane + chat; 2-column: pane + chat, including CoBrowser / Git / narrow panes).
 *
 * All visible regions share the exact same scale factor `k`, stopping immediately when the
 * first constraint is reached (window physical margins, `maxTotalWidthPx`, or any region's
 * existing hard cap) so relative proportions are preserved and no region outruns another.
 */
export function computeWorkspaceProportionalExpand({
  layoutRowWidthPx,
  wideTreeActive,
  currentTreePx = 0,
  currentPanePx = 0,
  currentChatContentPx = 0,
  maxTreePx = THREE_COL_FIT_TREE_MAX_PX,
  maxPanePx = 960,
  maxChatContentPx = THREE_COL_FIT_CHAT_CONTENT_HARD_MAX_PX,
  ratioThreshold = WORKSPACE_EXPAND_RATIO_THRESHOLD,
  maxTotalWidthPx = WORKSPACE_EXPAND_MAX_TOTAL_WIDTH_PX,
  minGainPx = WORKSPACE_EXPAND_MIN_GAIN_PX,
  baseLeftMarginPx = THREE_COL_FIT_BASE_LEFT_MARGIN_PX,
  treeRightGapPx = THREE_COL_FIT_TREE_RIGHT_GAP_PX,
  docRightGapPx = THREE_COL_FIT_DOC_RIGHT_GAP_PX,
  chatInlinePadPx = THREE_COL_FIT_CHAT_INLINE_PAD_PX,
  chatScrollbarGutterPx = THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX,
  hangingGapPx = WORKSPACE_EXPAND_HANGING_GAP_PX,
  minHangingSlotPx = WORKSPACE_EXPAND_MIN_HANGING_SLOT_PX,
}) {
  const rowW = Number(layoutRowWidthPx);
  const paneW = Math.round(Number(currentPanePx));
  const chatW = Math.round(Number(currentChatContentPx));
  const treeW = wideTreeActive ? Math.round(Number(currentTreePx)) : 0;

  if (
    !Number.isFinite(rowW) ||
    rowW <= 0 ||
    !Number.isFinite(paneW) ||
    paneW <= 0 ||
    !Number.isFinite(chatW) ||
    chatW <= 0 ||
    (wideTreeActive && (!Number.isFinite(treeW) || treeW <= 0))
  ) {
    return {
      canExpand: false,
      occupancyRatio: 1,
      currentSpanPx: 0,
      targetSpanPx: 0,
      treeWidth: treeW,
      paneWidth: paneW,
      chatContentMaxPx: chatW,
      scaleFactor: 1,
      stopReason: "invalid",
      hangingSlotWidthPx: 0,
    };
  }

  const baseLeft = Math.max(0, Number(baseLeftMarginPx) || 0);
  const treeGap = wideTreeActive ? Math.max(0, Number(treeRightGapPx) || 0) : 0;
  const docGap = Math.max(0, Number(docRightGapPx) || 0);
  const inlinePad = Math.max(0, Number(chatInlinePadPx) || 0);
  const scrollbarGutter = Math.max(0, Number(chatScrollbarGutterPx) || 0);
  const minRight = inlinePad + scrollbarGutter;

  const internalGaps = treeGap + docGap + inlinePad;
  const sumRegions = treeW + paneW + chatW;
  const currentSpanPx = sumRegions + internalGaps;
  const occupancyRatio = currentSpanPx / rowW;

  const chatOuterPx = chatW + inlinePad + minRight;
  const groupPadLeft = computeCowriterGroupPaddingLeftPx({
    layoutRowWidthPx: rowW,
    wideTreeActive,
    treeWidthPx: treeW,
    paneWidthPx: paneW,
    chatMainOuterWidthPx: chatOuterPx,
    baseLeftMarginPx: baseLeft,
    treeRightGapPx,
    docRightGapPx: docGap,
    chatMinRightOuterPx: minRight,
  });
  const rightMarginPx = rowW - (baseLeft + groupPadLeft) - currentSpanPx;
  const hangingSlotWidthPx = Math.floor(rightMarginPx - hangingGapPx - minRight);

  const threshold = Number.isFinite(Number(ratioThreshold))
    ? Number(ratioThreshold)
    : WORKSPACE_EXPAND_RATIO_THRESHOLD;

  if (!(occupancyRatio < threshold)) {
    return {
      canExpand: false,
      occupancyRatio,
      currentSpanPx,
      targetSpanPx: currentSpanPx,
      treeWidth: treeW,
      paneWidth: paneW,
      chatContentMaxPx: chatW,
      scaleFactor: 1,
      stopReason: "above-threshold",
      hangingSlotWidthPx,
    };
  }

  if (hangingSlotWidthPx < minHangingSlotPx) {
    return {
      canExpand: false,
      occupancyRatio,
      currentSpanPx,
      targetSpanPx: currentSpanPx,
      treeWidth: treeW,
      paneWidth: paneW,
      chatContentMaxPx: chatW,
      scaleFactor: 1,
      stopReason: "no-hanging-room",
      hangingSlotWidthPx,
    };
  }

  const windowMaxSpan = Math.floor(rowW - baseLeft - minRight);
  const totalCap = Math.max(0, Math.floor(sanitizePositive(maxTotalWidthPx, WORKSPACE_EXPAND_MAX_TOTAL_WIDTH_PX)));
  const maxSpan = Math.min(windowMaxSpan, totalCap);
  const maxContentBudget = maxSpan - internalGaps;

  if (!Number.isFinite(maxContentBudget) || maxContentBudget <= sumRegions) {
    return {
      canExpand: false,
      occupancyRatio,
      currentSpanPx,
      targetSpanPx: currentSpanPx,
      treeWidth: treeW,
      paneWidth: paneW,
      chatContentMaxPx: chatW,
      scaleFactor: 1,
      stopReason: windowMaxSpan <= totalCap ? "window" : "total-cap",
      hangingSlotWidthPx,
    };
  }

  const minTree = THREE_COL_FIT_TREE_MIN_PX;
  const minPane = THREE_COL_FIT_PANE_MIN_PX;
  const minChat = THREE_COL_FIT_CHAT_CONTENT_MIN_PX;
  const treeCap = wideTreeActive
    ? Math.max(minTree, Math.floor(sanitizePositive(maxTreePx, THREE_COL_FIT_TREE_MAX_PX)))
    : 0;
  const paneCap = Math.max(minPane, Math.floor(sanitizePositive(maxPanePx, 960)));
  const chatCap = Math.max(minChat, Math.floor(sanitizePositive(maxChatContentPx, THREE_COL_FIT_CHAT_CONTENT_HARD_MAX_PX)));

  let nextTree = 0;
  if (wideTreeActive) {
    const maxTreeForPair = Math.max(minTree, maxContentBudget - (minPane + minChat));
    // Directory tree = fixed 1/6 of assignable 3-col content budget (independent of prior width),
    // so any over-wide or over-narrow sidebar converges cleanly with zero drift on repeats.
    const targetTree = Math.round(
      (maxContentBudget * WORKSPACE_EXPAND_TREE_WEIGHT) / WORKSPACE_EXPAND_THREE_COL_WEIGHT_SUM,
    );
    nextTree = Math.max(minTree, Math.min(treeCap, maxTreeForPair, targetTree));
  }

  const pairBudget = maxContentBudget - nextTree;
  const idealPane = Math.round(
    (pairBudget * WORKSPACE_EXPAND_PANE_WEIGHT) /
      (WORKSPACE_EXPAND_PANE_WEIGHT + WORKSPACE_EXPAND_CHAT_WEIGHT),
  );
  const idealChat = pairBudget - idealPane;
  const [nextPane, nextChat] = splitWeightedPairWithBounds(
    pairBudget,
    minPane,
    paneCap,
    minChat,
    chatCap,
  );

  const targetSpanPx = nextTree + nextPane + nextChat + internalGaps;
  const gainPx = targetSpanPx - currentSpanPx;
  const paneHitCap = nextPane >= paneCap && idealPane > paneCap;
  const chatHitCap = nextChat >= chatCap && idealChat > chatCap;
  const stopReason =
    nextPane >= paneCap && nextChat >= chatCap && (!wideTreeActive || nextTree >= treeCap)
      ? "hard-cap"
      : paneHitCap
        ? "pane-cap"
        : chatHitCap
          ? "chat-cap"
          : windowMaxSpan <= totalCap
            ? "window"
            : "total-cap";

  if (gainPx < minGainPx || targetSpanPx > maxSpan) {
    return {
      canExpand: false,
      occupancyRatio,
      currentSpanPx,
      targetSpanPx: currentSpanPx,
      treeWidth: treeW,
      paneWidth: paneW,
      chatContentMaxPx: chatW,
      scaleFactor: 1,
      stopReason,
      hangingSlotWidthPx,
    };
  }

  return {
    canExpand: true,
    occupancyRatio,
    currentSpanPx,
    targetSpanPx,
    treeWidth: nextTree,
    paneWidth: nextPane,
    chatContentMaxPx: nextChat,
    scaleFactor: targetSpanPx / currentSpanPx,
    stopReason,
    hangingSlotWidthPx,
  };
}
