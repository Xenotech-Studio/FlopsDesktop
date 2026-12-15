/**
 * 快捷键聚焦输入框的共享视觉反馈 helper。
 *
 * 与 `src/components/shortcut-focus-cue.css` 配套使用，统一服务于：
 * - Command+T / Control+T（当前对话 composer）
 * - Command+F / Control+F（全局侧边栏搜索框：打开后聚焦、已开重聚焦；关闭不触发）
 * - Command+E 设备列表内 Command+F / Control+F（设备搜索框聚焦）
 *
 * 核心约束：
 * - 仅在显式快捷键聚焦调用时触发；普通鼠标点击、失焦、关闭面板绝不触发。
 * - 支持真实焦点校验（`requireFocus` / `focusAndTriggerShortcutCue` /
 *   `scheduleShortcutFocusCueOnFocus`），焦点未成功落入目标时绝不误播动效。
 * - 支持高频连续重复触发（同步 reflow 重启，监听 animationend + fallback timer，忽略
 *   Chromium 异步派发的旧 animationcancel）。
 * - 自动检测 `overflow: hidden|clip|scroll|auto` 与 `contain: paint|strict|content` 祖先裁切，
 *   贴边容器（如侧边栏顶部 `.conv-sidebar-search`）自动以 `position: fixed` portal 承载同一套
 *   收缩外圈 keyframes 并逐帧跟随 `getBoundingClientRect()`，宿主隐藏或关闭时立即销毁。
 */

export const SHORTCUT_FOCUS_CUE_CLASS = "shortcut-focus-cue--active";
export const SHORTCUT_FOCUS_CUE_PORTAL_CLASS = "shortcut-focus-cue-portal";
export const SHORTCUT_FOCUS_CUE_ANIMATION_PREFIX = "shortcutFocusCue";
export const SHORTCUT_FOCUS_CUE_FALLBACK_MS = 720;
export const SHORTCUT_FOCUS_CUE_REDUCED_FALLBACK_MS = 420;

const DEFAULT_START_OFFSET_PX = 7;
const CLIP_GUARD_MARGIN_PX = 2;
const CLIPPING_OVERFLOW_RE = /\b(hidden|clip|scroll|auto)\b/i;
const CLIPPING_CONTAIN_RE = /\b(paint|strict|content)\b/i;

const activeCueCleanups = new WeakMap();

function defaultWindow(target) {
  return target?.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
}

function defaultDocument(target, win) {
  return target?.ownerDocument || win?.document || (typeof document !== "undefined" ? document : null);
}

function prefersReducedMotionNow(win) {
  try {
    return Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  } catch {
    return false;
  }
}

export function isCueTargetVisible(target) {
  if (!target) return false;
  if (target.isConnected === false) return false;
  if (typeof target.closest === "function" && target.closest('[inert], [aria-hidden="true"]')) {
    return false;
  }
  if (typeof target.getClientRects === "function") {
    const rects = target.getClientRects();
    if (!rects || rects.length === 0) return false;
  }
  if (typeof target.getBoundingClientRect === "function") {
    const rect = target.getBoundingClientRect();
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
  }
  return true;
}

export function isShortcutFocusLanded(focusTarget, cueTarget, doc = null) {
  const resolvedDoc = doc || defaultDocument(focusTarget || cueTarget, null);
  const active = resolvedDoc?.activeElement || null;
  if (!active) return false;
  const checkTarget = focusTarget || cueTarget;
  if (!checkTarget) return false;
  if (active === checkTarget) return true;
  if (typeof checkTarget.contains === "function" && checkTarget.contains(active)) return true;
  return false;
}

function parseStartOffsetPx(target, win) {
  if (!target || typeof win?.getComputedStyle !== "function") return DEFAULT_START_OFFSET_PX;
  try {
    const raw = win.getComputedStyle(target).getPropertyValue("--focus-cue-start-offset").trim();
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_START_OFFSET_PX;
  } catch {
    return DEFAULT_START_OFFSET_PX;
  }
}

/**
 * 检测目标容器的外扩收缩环是否会被任一祖先的 overflow / contain: paint 裁切。
 */
export function hasClippingAncestorForFocusCue(target, win = defaultWindow(target)) {
  if (!target || typeof target.getBoundingClientRect !== "function") return false;
  if (typeof win?.getComputedStyle !== "function") return false;
  const rect = target.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;

  const needed = parseStartOffsetPx(target, win) + CLIP_GUARD_MARGIN_PX;
  let parent = target.parentElement;
  while (parent && parent.tagName !== "BODY" && parent.tagName !== "HTML") {
    let style;
    try {
      style = win.getComputedStyle(parent);
    } catch {
      style = null;
    }
    if (style) {
      const clipsX =
        CLIPPING_OVERFLOW_RE.test(style.overflowX || style.overflow || "") ||
        CLIPPING_CONTAIN_RE.test(style.contain || "");
      const clipsY =
        CLIPPING_OVERFLOW_RE.test(style.overflowY || style.overflow || "") ||
        CLIPPING_CONTAIN_RE.test(style.contain || "");
      if ((clipsX || clipsY) && typeof parent.getBoundingClientRect === "function") {
        const pRect = parent.getBoundingClientRect();
        if (clipsY && (rect.top - pRect.top < needed || pRect.bottom - rect.bottom < needed)) {
          return true;
        }
        if (clipsX && (rect.left - pRect.left < needed || pRect.right - rect.right < needed)) {
          return true;
        }
      }
    }
    parent = parent.parentElement;
  }
  return false;
}

function readComputedRadiusForCue(target, win) {
  if (!target || typeof win?.getComputedStyle !== "function") return null;
  try {
    const style = win.getComputedStyle(target);
    const custom = style.getPropertyValue("--focus-cue-radius").trim();
    if (custom) return custom;
    const br = style.borderTopLeftRadius || style.borderRadius || "";
    if (br && br !== "0px") return br;
  } catch {
    // ignore
  }
  return null;
}

function mountPortalRing(target, { doc, win, rafFn, cancelRafFn, onDisappear }) {
  if (!doc?.body || typeof doc.createElement !== "function") return null;
  if (typeof target.getBoundingClientRect !== "function") return null;

  const portal = doc.createElement("div");
  portal.className = SHORTCUT_FOCUS_CUE_PORTAL_CLASS;
  portal.setAttribute("aria-hidden", "true");

  const radius = readComputedRadiusForCue(target, win);
  if (radius) portal.style.setProperty("--focus-cue-radius", radius);

  if (typeof win?.getComputedStyle === "function") {
    try {
      const style = win.getComputedStyle(target);
      const startOff = style.getPropertyValue("--focus-cue-start-offset").trim();
      const midOff = style.getPropertyValue("--focus-cue-mid-offset").trim();
      if (startOff) portal.style.setProperty("--focus-cue-start-offset", startOff);
      if (midOff) portal.style.setProperty("--focus-cue-mid-offset", midOff);
    } catch {
      // ignore
    }
  }

  const syncPosition = () => {
    if (!isCueTargetVisible(target)) {
      onDisappear?.();
      return false;
    }
    const r = target.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) {
      onDisappear?.();
      return false;
    }
    portal.style.left = `${r.left}px`;
    portal.style.top = `${r.top}px`;
    portal.style.width = `${r.width}px`;
    portal.style.height = `${r.height}px`;
    return true;
  };

  if (!syncPosition()) return null;
  doc.body.appendChild(portal);

  let rafId = null;
  let disposed = false;
  const tick = () => {
    if (disposed) return;
    if (!syncPosition()) return;
    if (typeof rafFn === "function") {
      rafId = rafFn(tick);
    }
  };
  if (typeof rafFn === "function") {
    rafId = rafFn(tick);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (rafId !== null && typeof cancelRafFn === "function") {
      cancelRafFn(rafId);
      rafId = null;
    }
    portal.remove?.();
  };
}

/**
 * 立即清除目标容器上正在播放的快捷键聚焦动效（含 portal 外圈与定时器）。
 */
export function clearShortcutFocusCue(target, { extraClasses = [] } = {}) {
  if (!target) return false;
  const cleanup = activeCueCleanups.get(target);
  if (cleanup) {
    cleanup();
    return true;
  }
  target.classList?.remove?.(SHORTCUT_FOCUS_CUE_CLASS);
  for (const cls of extraClasses) {
    if (cls) target.classList?.remove?.(cls);
  }
  if (target.dataset && "focusCueRing" in target.dataset) {
    delete target.dataset.focusCueRing;
  }
  return false;
}

/**
 * 在目标容器上触发一次可连续重触发的向内收缩聚焦动效。
 *
 * @param {HTMLElement|null} target 视觉胶囊/外框元素（如 `.composer-pill`、`.conv-sidebar-search`、`.composer-device-list-search-box`）
 * @param {object} [options]
 * @param {HTMLElement|null} [options.focusTarget] 实际获得焦点的内部输入框（用于 `requireFocus` 校验）
 * @param {boolean} [options.requireFocus=false] 为 true 时仅在焦点已实际落入目标且目标可见时才播放
 * @param {string[]} [options.extraClasses=[]] 同步增删的附加类名（供旧调用点兼容）
 * @param {"auto"|"portal"|"pseudo"} [options.overlay="auto"] 收缩外圈渲染方式；auto 会自动规避祖先裁切
 */
export function triggerShortcutFocusCue(
  target,
  {
    focusTarget = null,
    requireFocus = false,
    extraClasses = [],
    overlay = "auto",
    win = defaultWindow(target),
    doc = defaultDocument(target, win),
    setTimeoutFn = typeof setTimeout === "function" ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === "function" ? clearTimeout : null,
    requestAnimationFrameFn =
      typeof win?.requestAnimationFrame === "function"
        ? win.requestAnimationFrame.bind(win)
        : typeof requestAnimationFrame === "function"
          ? requestAnimationFrame
          : null,
    cancelAnimationFrameFn =
      typeof win?.cancelAnimationFrame === "function"
        ? win.cancelAnimationFrame.bind(win)
        : typeof cancelAnimationFrame === "function"
          ? cancelAnimationFrame
          : null,
  } = {},
) {
  if (!target || !target.classList) return false;
  if (requireFocus) {
    if (!isCueTargetVisible(target)) return false;
    if (!isShortcutFocusLanded(focusTarget, target, doc)) return false;
  }

  const prior = activeCueCleanups.get(target);
  if (prior) prior();

  const classesToToggle = [SHORTCUT_FOCUS_CUE_CLASS, ...extraClasses.filter(Boolean)];
  for (const cls of classesToToggle) {
    target.classList.remove(cls);
  }
  if (target.dataset && "focusCueRing" in target.dataset) {
    delete target.dataset.focusCueRing;
  }

  // 单次同步 reflow 重启 CSS keyframe，确保连续快速触发时每次从大到小完整重播
  void target.offsetWidth;

  const reduced = prefersReducedMotionNow(win);
  const usePortal =
    !reduced &&
    (overlay === "portal" || (overlay === "auto" && hasClippingAncestorForFocusCue(target, win)));

  if (target.dataset) {
    const nextSeq = (Number(target.dataset.focusCueSeq) || 0) + 1;
    target.dataset.focusCueSeq = String(nextSeq);
    if (usePortal) {
      target.dataset.focusCueRing = "portal";
    }
  }

  for (const cls of classesToToggle) {
    target.classList.add(cls);
  }

  let cleaned = false;
  let timer = null;
  let disposePortal = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const cls of classesToToggle) {
      target.classList.remove(cls);
    }
    if (target.dataset && "focusCueRing" in target.dataset) {
      delete target.dataset.focusCueRing;
    }
    target.removeEventListener?.("animationend", onAnimationEnd);
    if (timer !== null && clearTimeoutFn) clearTimeoutFn(timer);
    if (disposePortal) {
      disposePortal();
      disposePortal = null;
    }
    if (activeCueCleanups.get(target) === cleanup) activeCueCleanups.delete(target);
  };

  const onAnimationEnd = (event) => {
    if (event?.target && event.target !== target) return;
    const name = String(event?.animationName || "");
    if (name && !name.startsWith(SHORTCUT_FOCUS_CUE_ANIMATION_PREFIX)) return;
    cleanup();
  };

  if (usePortal) {
    disposePortal = mountPortalRing(target, {
      doc,
      win,
      rafFn: requestAnimationFrameFn,
      cancelRafFn: cancelAnimationFrameFn,
      onDisappear: cleanup,
    });
    if (!disposePortal && target.dataset && "focusCueRing" in target.dataset) {
      delete target.dataset.focusCueRing;
    }
  }

  // 仅监听 animationend（不监听 animationcancel）：Chromium 在同步 remove/reflow/add 重启动画后
  // 会异步派发旧动画的 animationcancel，监听它会提前剥离刚重启的动效。兜底定时器负责隐藏/中断清理。
  target.addEventListener?.("animationend", onAnimationEnd);
  if (setTimeoutFn) {
    const fallbackMs = reduced
      ? SHORTCUT_FOCUS_CUE_REDUCED_FALLBACK_MS
      : SHORTCUT_FOCUS_CUE_FALLBACK_MS;
    timer = setTimeoutFn(cleanup, fallbackMs);
  }
  activeCueCleanups.set(target, cleanup);
  return true;
}

/**
 * 同步聚焦输入框并在确认焦点真正落入后触发共享收缩动效。
 * 适用于已可见的输入容器（如设备列表弹窗内 Command+F、侧边栏已打开时 Command+F）。
 */
export function focusAndTriggerShortcutCue(focusTarget, cueTarget = null, options = {}) {
  const resolvedCue = cueTarget || focusTarget;
  if (!focusTarget || typeof focusTarget.focus !== "function") {
    return { focused: false, triggered: false };
  }
  const { preventScroll = true, ...rest } = options;
  const win = rest.win || defaultWindow(resolvedCue || focusTarget);
  const doc = rest.doc || defaultDocument(resolvedCue || focusTarget, win);
  if (!isCueTargetVisible(resolvedCue || focusTarget)) {
    return { focused: false, triggered: false };
  }
  try {
    focusTarget.focus(preventScroll ? { preventScroll: true } : undefined);
  } catch {
    return { focused: false, triggered: false };
  }
  const focused = isShortcutFocusLanded(focusTarget, resolvedCue, doc);
  if (!focused) {
    return { focused: false, triggered: false };
  }
  const triggered = triggerShortcutFocusCue(resolvedCue, {
    ...rest,
    win,
    doc,
    focusTarget,
    requireFocus: true,
  });
  return { focused: true, triggered };
}

/**
 * 等待异步打开的面板完成挂载且真实焦点落入目标输入框后再触发共享收缩动效。
 * 适用于 Command+F 从关闭态打开全局侧边栏等场景；若超时、被弹窗拦截或提前关闭则静默取消，绝不误播。
 *
 * @returns {() => void} 取消待触发任务的函数（关闭面板或组件卸载时调用）
 */
export function scheduleShortcutFocusCueOnFocus({
  getFocusTarget,
  getCueTarget,
  timeoutMs = 450,
  win = typeof window !== "undefined" ? window : null,
  doc = win?.document || (typeof document !== "undefined" ? document : null),
  setTimeoutFn = typeof setTimeout === "function" ? setTimeout : null,
  clearTimeoutFn = typeof clearTimeout === "function" ? clearTimeout : null,
  requestAnimationFrameFn =
    typeof win?.requestAnimationFrame === "function"
      ? win.requestAnimationFrame.bind(win)
      : typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : null,
  cancelAnimationFrameFn =
    typeof win?.cancelAnimationFrame === "function"
      ? win.cancelAnimationFrame.bind(win)
      : typeof cancelAnimationFrame === "function"
        ? cancelAnimationFrame
        : null,
  overlay = "auto",
  extraClasses = [],
} = {}) {
  let done = false;
  let timer = null;
  let rafId = null;

  const cancel = () => {
    if (done) return;
    done = true;
    doc?.removeEventListener?.("focusin", onFocusIn, true);
    if (timer !== null && clearTimeoutFn) {
      clearTimeoutFn(timer);
      timer = null;
    }
    if (rafId !== null && typeof cancelAnimationFrameFn === "function") {
      cancelAnimationFrameFn(rafId);
      rafId = null;
    }
  };

  const tryTrigger = () => {
    if (done) return false;
    const focusTarget = typeof getFocusTarget === "function" ? getFocusTarget() : null;
    const cueTarget = (typeof getCueTarget === "function" ? getCueTarget() : null) || focusTarget;
    if (!focusTarget || !cueTarget) return false;
    const resolvedWin = win || defaultWindow(cueTarget);
    const resolvedDoc = doc || defaultDocument(cueTarget, resolvedWin);
    if (!isCueTargetVisible(cueTarget)) return false;
    if (!isShortcutFocusLanded(focusTarget, cueTarget, resolvedDoc)) return false;
    cancel();
    return triggerShortcutFocusCue(cueTarget, {
      focusTarget,
      requireFocus: true,
      overlay,
      extraClasses,
      win: resolvedWin,
      doc: resolvedDoc,
      setTimeoutFn,
      clearTimeoutFn,
      requestAnimationFrameFn,
      cancelAnimationFrameFn,
    });
  };

  const onFocusIn = () => {
    tryTrigger();
  };

  if (tryTrigger()) {
    return cancel;
  }

  doc?.addEventListener?.("focusin", onFocusIn, true);

  const poll = () => {
    if (done) return;
    if (tryTrigger()) return;
    if (typeof requestAnimationFrameFn === "function") {
      rafId = requestAnimationFrameFn(poll);
    }
  };
  if (typeof requestAnimationFrameFn === "function") {
    rafId = requestAnimationFrameFn(poll);
  }
  if (setTimeoutFn) {
    timer = setTimeoutFn(cancel, timeoutMs);
  }

  return cancel;
}
