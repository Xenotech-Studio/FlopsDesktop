/**
 * Active chat composer focus registry and safety guards for Mod+T (Cmd+T / Ctrl+T).
 *
 * Guarantees:
 * - Never bypasses blocking authorization / confirmation / modal dialogs.
 * - Never focuses a hidden, inert, deleted, read-only, or inactive conversation composer
 *   (including hidden main chat tabs behind Project/Docs workspaces).
 * - When reclaiming native OS focus from an embedded Electron WebContentsView (CoBrowser),
 *   reclaims main-window WebContents focus and re-verifies focus after window focus arrives
 *   without bypassing any dialog that opens in the meantime.
 */

import {
  clearShortcutFocusCue,
  triggerShortcutFocusCue,
} from "./shortcutFocusCue.mjs";

export const COMPOSER_FOCUS_CUE_CLASS = "composer-pill--shortcut-focus-cue";
const COMPOSER_EDITABLE_SELECTOR = '[data-slate-editor="true"], textarea.composer-field';

/**
 * 判断主对话 composer 内的纯 Esc 是否应执行「首次 Esc 仅失焦 composer（不打开侧边栏）」。
 *
 * 严格守卫（宁可让路，绝不抢更高层 Esc 或强行失焦）：
 * - 已被补全菜单、推荐回复预览、标签预选或捕获期浮层消费（defaultPrevented）→ 放行；
 * - 处于 IME 组合态（isComposing / keyCode === 229）→ 放行；
 * - 带任意修饰键（Meta / Ctrl / Alt / Shift）或 repeat 长按 → 放行；
 * - 存在任意 escClaim 活跃认领、可见 aria-modal、原生 dialog:modal 或 CoBrowser 弹窗 → 放行；
 * - 仅当当前焦点确实位于主对话 composer 的文本编辑宿主内（而非工具栏按钮）时，返回待 blur 的宿主元素。
 */
export function resolveComposerEditableToBlurOnEscape(
  event,
  {
    activeElement = typeof document !== "undefined" ? document.activeElement : null,
    composerRoot = null,
    doc = typeof document !== "undefined" ? document : null,
    isEscClaimActive,
    hasVisibleAriaModal,
  } = {},
) {
  if (!event || event.defaultPrevented || event.nativeEvent?.defaultPrevented || event.repeat) {
    return null;
  }
  if (event.key !== "Escape") return null;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  ) {
    return null;
  }
  if (hasBlockingComposerFocusOverlay(doc, { isEscClaimActive, hasVisibleAriaModal })) {
    return null;
  }
  if (!activeElement) return null;

  const root =
    composerRoot ||
    (typeof activeElement.closest === "function" ? activeElement.closest(".composer-pill") : null);
  if (!root) return null;
  if (typeof root.contains === "function" && !root.contains(activeElement)) return null;

  const editableHost =
    typeof activeElement.matches === "function" && activeElement.matches(COMPOSER_EDITABLE_SELECTOR)
      ? activeElement
      : typeof activeElement.closest === "function"
        ? activeElement.closest(COMPOSER_EDITABLE_SELECTOR)
        : null;
  if (!editableHost) return null;
  if (typeof root.contains === "function" && !root.contains(editableHost)) return null;
  return typeof editableHost.blur === "function" ? editableHost : null;
}

/**
 * 判断主对话 composer 为空且无活跃建议时，纯 Tab（非 Shift+Tab / 非修饰键 / 非 IME）
 * 是否应退出输入框并跳转到全局首个可聚焦项（软件顶部 Tab 切换）。
 *
 * 严格守卫（宁可让路，绝不抢占建议/菜单/非空续写/IME/Shift+Tab/弹窗）：
 * - 已被上层（回复建议、斜杠菜单、@ 菜单、非空续写等）消费（defaultPrevented）→ 放行；
 * - 处于 IME 组合态（isComposing / keyCode === 229 / Process）→ 放行；
 * - 带任意修饰键（Shift / Meta / Ctrl / Alt）或 repeat 长按 → 放行；
 * - 输入框非空（含任意文字、空白、skill/direct/ref 胶囊或待解析引用）→ 放行；
 * - 仍有活跃建议/菜单（slash / directSubagent）→ 放行；
 * - 存在任意 escClaim 活跃认领、可见 aria-modal、原生 dialog:modal 或 CoBrowser 弹窗 → 放行；
 * - 仅当当前焦点确实位于主对话 composer 的文本编辑宿主内时返回该宿主元素。
 */
export function resolveComposerEditableToExitOnEmptyTab(
  event,
  {
    activeElement = typeof document !== "undefined" ? document.activeElement : null,
    composerRoot = null,
    doc = typeof document !== "undefined" ? document : null,
    isComposerEmpty = false,
    isComposing = false,
    hasActiveSuggestion = false,
    isEscClaimActive,
    hasVisibleAriaModal,
  } = {},
) {
  if (!event || event.defaultPrevented || event.nativeEvent?.defaultPrevented || event.repeat) {
    return null;
  }
  if (event.key !== "Tab") return null;
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (
    isComposing ||
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === "Process"
  ) {
    return null;
  }
  if (!isComposerEmpty || hasActiveSuggestion) return null;
  if (hasBlockingComposerFocusOverlay(doc, { isEscClaimActive, hasVisibleAriaModal })) {
    return null;
  }
  if (!activeElement) return null;

  const root =
    composerRoot ||
    (typeof activeElement.closest === "function" ? activeElement.closest(".composer-pill") : null);
  if (!root) return null;
  if (typeof root.contains === "function" && !root.contains(activeElement)) return null;

  const editableHost =
    typeof activeElement.matches === "function" && activeElement.matches(COMPOSER_EDITABLE_SELECTOR)
      ? activeElement
      : typeof activeElement.closest === "function"
        ? activeElement.closest(COMPOSER_EDITABLE_SELECTOR)
        : null;
  if (!editableHost) return null;
  if (typeof root.contains === "function" && !root.contains(editableHost)) return null;
  return editableHost;
}

function resolveComposerPillElement(container) {
  if (!container) return null;
  if (typeof container.matches === "function" && container.matches(".composer-pill")) return container;
  if (typeof container.querySelector === "function") return container.querySelector(".composer-pill");
  return null;
}

export function clearComposerPillFocusCue(container) {
  const pill = resolveComposerPillElement(container);
  if (!pill) return false;
  return clearShortcutFocusCue(pill, { extraClasses: [COMPOSER_FOCUS_CUE_CLASS] });
}

/**
 * Trigger a one-shot, re-triggerable shortcut focus cue on the target composer pill.
 * Delegates to the shared `shortcutFocusCue` mechanism so composer, sidebar search,
 * and device-list search stay visually and behaviorally unified.
 */
export function triggerComposerPillFocusCue(
  container,
  {
    win = typeof window !== "undefined" ? window : null,
    setTimeoutFn = typeof setTimeout === "function" ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === "function" ? clearTimeout : null,
  } = {},
) {
  const pill = resolveComposerPillElement(container);
  if (!pill) return false;
  return triggerShortcutFocusCue(pill, {
    extraClasses: [COMPOSER_FOCUS_CUE_CLASS],
    overlay: "pseudo",
    win,
    setTimeoutFn,
    clearTimeoutFn,
  });
}

export function hasBlockingComposerFocusOverlay(
  doc = typeof document !== "undefined" ? document : null,
  { isEscClaimActive, hasVisibleAriaModal } = {},
) {
  if (typeof isEscClaimActive === "function" && isEscClaimActive()) return true;
  if (typeof hasVisibleAriaModal === "function" && hasVisibleAriaModal()) return true;
  if (!doc || typeof doc.querySelector !== "function") return false;
  if (doc.querySelector("dialog:modal")) return true;
  if (typeof doc.querySelectorAll === "function") {
    for (const el of doc.querySelectorAll(".cobrowser-jsdialog")) {
      if (typeof el.getClientRects === "function" && el.getClientRects().length > 0) return true;
    }
  }
  return false;
}

export function isVisibleFocusableHost(el) {
  if (!el) return false;
  if (el.isConnected === false) return false;
  if (typeof el.closest === "function" && el.closest('[inert], [aria-hidden="true"]')) return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
  return true;
}

export function createActiveComposerFocusRegistry() {
  const entries = new Set();
  let cleanupPendingFollowUp = null;

  const cancelPendingFollowUp = () => {
    if (cleanupPendingFollowUp) {
      cleanupPendingFollowUp();
      cleanupPendingFollowUp = null;
    }
  };

  const resolveTarget = () => {
    let found = null;
    for (const entry of entries) {
      if (!entry || typeof entry.canFocus !== "function" || typeof entry.focus !== "function") continue;
      if (!entry.canFocus()) continue;
      const container = typeof entry.getContainer === "function" ? entry.getContainer() : null;
      if (!isVisibleFocusableHost(container)) continue;
      found = entry;
    }
    return found;
  };

  const register = (entry) => {
    if (!entry) return () => {};
    entries.add(entry);
    return () => {
      entries.delete(entry);
    };
  };

  const focusActive = ({
    isBlocked = () => false,
    reclaimNativeFocus,
    win = typeof window !== "undefined" ? window : null,
    setTimeoutFn = typeof setTimeout === "function" ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === "function" ? clearTimeout : null,
  } = {}) => {
    if (isBlocked()) return false;
    const target = resolveTarget();
    if (!target) return false;

    cancelPendingFollowUp();
    if (typeof reclaimNativeFocus === "function") reclaimNativeFocus();
    target.focus();
    if (typeof target.triggerFocusCue === "function") target.triggerFocusCue();

    if (win && typeof win.addEventListener === "function" && setTimeoutFn && clearTimeoutFn) {
      let active = true;
      let fallbackTimer = null;
      let expireTimer = null;

      const teardown = () => {
        if (!active) return;
        active = false;
        win.removeEventListener("focus", onWindowFocus);
        if (fallbackTimer !== null) clearTimeoutFn(fallbackTimer);
        if (expireTimer !== null) clearTimeoutFn(expireTimer);
        if (cleanupPendingFollowUp === teardown) cleanupPendingFollowUp = null;
      };

      const refocusIfStillValid = () => {
        if (!active) return;
        if (isBlocked()) {
          teardown();
          return;
        }
        const current = resolveTarget();
        if (current !== target) {
          teardown();
          return;
        }
        target.focus();
      };

      const onWindowFocus = () => {
        refocusIfStillValid();
        teardown();
      };

      win.addEventListener("focus", onWindowFocus, { once: true });
      fallbackTimer = setTimeoutFn(() => {
        fallbackTimer = null;
        refocusIfStillValid();
      }, 25);
      expireTimer = setTimeoutFn(teardown, 180);
      cleanupPendingFollowUp = teardown;
    }

    return true;
  };

  return {
    register,
    resolveTarget,
    focusActive,
    cancelPendingFollowUp,
  };
}

export const activeComposerFocusRegistry = createActiveComposerFocusRegistry();
