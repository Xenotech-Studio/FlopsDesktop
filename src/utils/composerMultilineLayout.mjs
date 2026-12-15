/**
 * Slate Composer 单/多行布局判定与粘滞状态机（纯函数，不依赖 React / 业务会话态）。
 *
 * 设计要点：
 * 1. 多段文档（children.length > 1）天然多行，无需等待 DOM 排版。
 * 2. 单段软换行依赖真实 DOM 盒尺寸；当容器尚未排版（display:none / content-visibility:auto
 *    跳过导致 inlineSize === 0 或 blockSize === 0）时返回 null（未知），避免用假 false 污染缓存。
 * 3. 粘滞多行（sticky）用于防止单行宽度 W_single 与多行全宽 W_stacked 之间的临界文本来回抖动；
 *    清空、跨真实会话切换或整篇文档替换（replaceEpoch 递增）时复位，避免旧长草稿锁死新短草稿。
 */

/** 内容区高度超过约 1.48 倍行高则视为多行（含自动折行），与 fitComposerTextarea 同口径。 */
export const MULTILINE_INNER_TO_LINE_RATIO = 1.48;

export function hasMultipleSlateParagraphs(children) {
  return Array.isArray(children) && children.length > 1;
}

export function resolveLineHeightPx(computedStyle, fallbackPx = 22) {
  const lh = parseFloat(computedStyle?.lineHeight);
  if (Number.isFinite(lh) && lh > 0) return lh;
  const fs = parseFloat(computedStyle?.fontSize);
  if (Number.isFinite(fs) && fs > 0) return fs * 1.45;
  return fallbackPx;
}

/**
 * 根据已测盒尺寸判定是否多行。
 * 返回 null 表示元素当前未参与可见排版（宽或高为 0），调用方应等待后续有效排版事件。
 */
export function measureComposerMultilineFromBox({
  inlineSize,
  blockSize,
  scrollInnerHeight = 0,
  lineHeightPx = 22,
  ratio = MULTILINE_INNER_TO_LINE_RATIO,
}) {
  if (!(inlineSize > 0) || !(blockSize > 0)) return null;
  const effectiveLinePx = Number.isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx : 22;
  const inner = Math.max(
    blockSize,
    Number.isFinite(scrollInnerHeight) && scrollInnerHeight > 0 ? scrollInnerHeight : 0,
  );
  return inner > effectiveLinePx * ratio;
}

/**
 * 从真实 DOM 测量 Slate 编辑器是否多行。
 * 优先测量内部 `[data-slate-editor="true"]`（无外层 min-height/max-height 裁剪干扰），
 * 缺失时回退到外层 `.composer-field--slate` 容器。
 * 当传入与目标节点匹配的 ResizeObserverEntry 时直接复用其 contentBoxSize，避免不必要回流。
 */
export function measureComposerMultilineFromDom(containerEl, editableEl = null, observerEntry = null) {
  if (!containerEl && !editableEl) return null;
  const targetEl = editableEl || containerEl;
  if (!targetEl || typeof getComputedStyle !== "function") return null;

  let inlineSize = 0;
  let blockSize = 0;
  const entryMatchesTarget = Boolean(observerEntry && observerEntry.target === targetEl);

  if (entryMatchesTarget) {
    const rawBox = observerEntry.contentBoxSize;
    const box = rawBox ? (Array.isArray(rawBox) ? rawBox[0] : rawBox) : null;
    if (box && typeof box.inlineSize === "number" && typeof box.blockSize === "number") {
      inlineSize = box.inlineSize;
      blockSize = box.blockSize;
    } else if (observerEntry.contentRect) {
      inlineSize = observerEntry.contentRect.width;
      blockSize = observerEntry.contentRect.height;
    }
  } else if (typeof targetEl.getBoundingClientRect === "function") {
    const rect = targetEl.getBoundingClientRect();
    inlineSize = rect.width;
    blockSize = rect.height;
  }

  if (!(inlineSize > 0) || !(blockSize > 0)) return null;

  const cs = getComputedStyle(targetEl);
  const pt = parseFloat(cs.paddingTop) || 0;
  const pb = parseFloat(cs.paddingBottom) || 0;
  const pl = parseFloat(cs.paddingLeft) || 0;
  const pr = parseFloat(cs.paddingRight) || 0;
  const contentInlineSize = entryMatchesTarget ? inlineSize : Math.max(0, inlineSize - pl - pr);
  const contentBlockSize = entryMatchesTarget ? blockSize : Math.max(0, blockSize - pt - pb);
  const scrollInnerHeight = Math.max(0, (Number(targetEl.scrollHeight) || 0) - pt - pb);
  const lineHeightPx = resolveLineHeightPx(cs);

  return measureComposerMultilineFromBox({
    inlineSize: contentInlineSize,
    blockSize: contentBlockSize,
    scrollInnerHeight,
    lineHeightPx,
  });
}

/**
 * 计算粘滞多行布局（composer-pill--stacked）的下一状态。
 * - `resetKey` 仅在两个不同非空会话之间切换时触发重置（不影响欢迎页 "" -> cid 自我接管）。
 * - `replaceEpoch` 在整篇文档被程序替换（草稿加载 / 历史消息编辑还原 / 推荐替换等）时递增。
 * - 当先前处于 stacked、且因切换/整篇替换回落到单行宽度时，返回 `shouldReverifySingleLine: true`，
 *   由宿主在同帧 useLayoutEffect 内以单行宽度同步复测一次，消除临界宽度文本的闪烁或错判。
 */
export function computeNextStackedLayoutState({
  prevSticky = false,
  prevResetKey,
  prevReplaceEpoch = 0,
  isEmpty = true,
  isMultiline = false,
  resetKey,
  replaceEpoch = 0,
}) {
  const resetKeyChanged =
    prevResetKey !== resetKey && Boolean(prevResetKey) && Boolean(resetKey);
  const replaceEpochChanged = prevReplaceEpoch !== replaceEpoch;
  const shouldResetSticky = resetKeyChanged || replaceEpochChanged;

  let nextSticky;
  if (isEmpty) {
    nextSticky = false;
  } else if (shouldResetSticky) {
    nextSticky = Boolean(isMultiline);
  } else if (isMultiline) {
    nextSticky = true;
  } else {
    nextSticky = Boolean(prevSticky);
  }

  const stacked = !isEmpty && nextSticky;
  const shouldReverifySingleLine = Boolean(!isEmpty && !stacked && prevSticky && shouldResetSticky);

  return {
    nextSticky,
    stacked,
    shouldReverifySingleLine,
  };
}
