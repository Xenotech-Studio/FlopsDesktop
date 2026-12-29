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
export const THREE_COL_FIT_CHAT_INLINE_PAD_PX = 10;
export const THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX = 9;
export const THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX = 29; // 1 (tree margin-right) + 28 (16 base left + 12 doc-to-chat split gap)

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

function allocateWithFloors(budget, targets, mins) {
  const result = [0, 0, 0];
  let remaining = budget;
  let active = [0, 1, 2];

  while (active.length > 0) {
    const targetSum = active.reduce((acc, idx) => acc + targets[idx], 0);
    const raw = new Map();
    const belowFloor = [];
    for (const idx of active) {
      const share = targetSum > 0 ? (remaining * targets[idx]) / targetSum : remaining / active.length;
      raw.set(idx, share);
      if (share < mins[idx]) {
        belowFloor.push(idx);
      }
    }
    if (belowFloor.length === 0) {
      for (const idx of active) {
        result[idx] = raw.get(idx);
      }
      break;
    }
    for (const idx of belowFloor) {
      result[idx] = mins[idx];
      remaining -= mins[idx];
    }
    active = active.filter((idx) => !belowFloor.includes(idx));
  }

  let treeWidth = Math.max(mins[0], Math.floor(result[0]));
  let paneWidth = Math.max(mins[1], Math.floor(result[1]));
  let chatOuter = Math.max(mins[2], Math.floor(result[2]));

  // Distribute leftover pixels (up to 2px from floor) to pane -> chat -> tree without exceeding budget.
  let slack = budget - (treeWidth + paneWidth + chatOuter);
  if (slack > 0) {
    paneWidth += slack;
    slack = 0;
  }

  // Safety guard: never exceed budget.
  let excess = treeWidth + paneWidth + chatOuter - budget;
  if (excess > 0) {
    const takePane = Math.min(excess, Math.max(0, paneWidth - mins[1]));
    paneWidth -= takePane;
    excess -= takePane;
    if (excess > 0) {
      const takeChat = Math.min(excess, Math.max(0, chatOuter - mins[2]));
      chatOuter -= takeChat;
      excess -= takeChat;
    }
    if (excess > 0) {
      const takeTree = Math.min(excess, Math.max(0, treeWidth - mins[0]));
      treeWidth -= takeTree;
    }
  }

  return [treeWidth, paneWidth, chatOuter];
}

/**
 * Compute proportional normal widths (treeWidth, paneWidth, chatContentMaxPx)
 * that satisfy the existing `cowriterWideTreeActive` threshold within existing drag bounds.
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
  const row = Math.floor(Number(rowWidthPx));
  const pad = Math.max(0, Math.round(Number.isFinite(Number(inlinePadPx)) ? Number(inlinePadPx) : THREE_COL_FIT_CHAT_INLINE_PAD_PX));
  const gutter = Math.max(0, Math.round(Number.isFinite(Number(scrollbarGutterPx)) ? Number(scrollbarGutterPx) : THREE_COL_FIT_CHAT_SCROLLBAR_GUTTER_PX));
  const overhead = Math.max(0, Math.round(sanitizePositive(overheadPx, THREE_COL_FIT_WIDE_TREE_OVERHEAD_PX)));

  const minTree = THREE_COL_FIT_TREE_MIN_PX;
  const minPane = THREE_COL_FIT_PANE_MIN_PX;
  const minChatOuter = THREE_COL_FIT_CHAT_CONTENT_MIN_PX + 2 * pad + gutter;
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

  const budget = row - overhead;
  const paneCap = Math.max(minPane, Math.floor(sanitizePositive(maxPanePx, 960)));
  const curTree = Math.max(minTree, Math.min(THREE_COL_FIT_TREE_MAX_PX, Math.round(sanitizePositive(currentTreePx, 180))));
  const curPane = Math.max(minPane, Math.min(paneCap, Math.round(sanitizePositive(currentPanePx, 530))));
  const curChatOuter = Math.max(
    minChatOuter,
    Math.round(sanitizePositive(currentChatContentPx, 450)) + 2 * pad + gutter,
  );

  let treeWidth;
  let paneWidth;
  let chatOuter;

  if (curTree + curPane + curChatOuter <= budget) {
    treeWidth = curTree;
    paneWidth = curPane;
    chatOuter = curChatOuter;
  } else {
    [treeWidth, paneWidth, chatOuter] = allocateWithFloors(
      budget,
      [curTree, curPane, curChatOuter],
      [minTree, minPane, minChatOuter],
    );
    paneWidth = Math.min(paneWidth, paneCap);
    treeWidth = Math.min(treeWidth, THREE_COL_FIT_TREE_MAX_PX);
  }

  const chatContentMaxPx = Math.max(THREE_COL_FIT_CHAT_CONTENT_MIN_PX, chatOuter - 2 * pad - gutter);

  return {
    canFit: true,
    minRowWidth,
    treeWidth,
    paneWidth,
    chatContentMaxPx,
  };
}
