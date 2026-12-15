/**
 * 对话区域右上角 ⋯ 菜单（ConversationHeaderMenu）的快捷键匹配、文本删除冲突守卫与键盘菜单导航纯函数。
 *
 * 快捷键口径：
 * - macOS：Command + Backspace（仅 Meta，无 Ctrl/Alt/Shift）
 * - Windows / Linux：Control + Backspace（仅 Ctrl，无 Meta/Alt/Shift）
 *
 * 文本删除冲突守卫（绝不悄然破坏编辑操作）：
 * - 在 CodeMirror / Slate / FlowDoc / xterm / 独立 <input> / 独立 <textarea> 内始终放行原生删除；
 * - 在对话主 composer 内：只要输入框含有任何非空文本，放行原生行首删除/按词删除；
 *   仅当 composer 为空（执行删除不会删掉任何内容）或焦点位于非编辑区域时触发打开菜单。
 * - 菜单已打开时再次按 Command/Control+Backspace 直接关闭菜单并恢复焦点。
 */

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

const DEDICATED_EDITOR_SELECTOR =
  '.cm-editor, .xterm, [data-slate-editor="true"], .flowdoc-editor, .ProseMirror';

const COMPOSER_HOST_SELECTOR =
  ".composer-pill, .composer-editable, textarea.composer-field, [data-testid='composer-editable']";

export function isConversationHeaderMenuChord(event, { mac = false } = {}) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.key !== "Backspace" && event.code !== "Backspace") return false;
  if (mac) {
    return !!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  }
  return !!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

function readEditableText(el) {
  if (!el) return "";
  if (typeof el.value === "string") return el.value;
  return String(el.textContent || "").replace(/\u200b/g, "");
}

function isTextInputElement(el) {
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

function isContentEditableElement(el) {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.closest === "function") {
    return Boolean(el.closest('[contenteditable]:not([contenteditable="false"])'));
  }
  return false;
}

/**
 * 判断当前目标是否应保留原生 Command/Control+Backspace 文本删除语义。
 */
export function shouldYieldBackspaceToTextEditing(target) {
  if (!target || typeof target !== "object") return false;

  // 代码编辑器、文档编辑器、终端等独立编辑表面一律优先保留原生删除
  if (typeof target.closest === "function" && target.closest(DEDICATED_EDITOR_SELECTOR)) {
    return true;
  }

  const inComposer =
    typeof target.closest === "function" && Boolean(target.closest(COMPOSER_HOST_SELECTOR));

  const editableEl = isTextInputElement(target)
    ? target
    : typeof target.closest === "function"
      ? target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')
      : isContentEditableElement(target)
        ? target
        : null;

  if (!editableEl) return false;
  if (editableEl.tagName?.toUpperCase?.() === "INPUT" && !isTextInputElement(editableEl)) {
    return false;
  }

  // 非主 composer 的普通输入框/多行框（搜索框、改名框、表单等）始终保留原生删除
  if (!inComposer) return true;

  // 主 composer 仅在完全为空（删除无任何效果）时允许打开菜单；有内容时绝不抢夺行首/按词删除
  return readEditableText(editableEl).length > 0;
}

export function shouldToggleConversationHeaderMenuShortcut(
  event,
  {
    mac = false,
    enabled = true,
    ready = true,
    isOpen = false,
    hasBlockingOverlay = false,
    activeElement = null,
  } = {},
) {
  if (!enabled || !ready) return false;
  if (!isConversationHeaderMenuChord(event, { mac })) return false;
  if (isOpen) return true;
  if (hasBlockingOverlay) return false;
  const target = event.target || activeElement;
  if (shouldYieldBackspaceToTextEditing(target)) return false;
  if (activeElement && activeElement !== target && shouldYieldBackspaceToTextEditing(activeElement)) {
    return false;
  }
  return true;
}

/**
 * 返回菜单容器内的可导航菜单项（跳过 disabled，排除嵌套子菜单内的按钮）。
 */
export function getNavigableMenuItems(container, { excludeSelector = "" } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  const all = Array.from(
    container.querySelectorAll('button[role="menuitem"], button[role="menuitemcheckbox"]'),
  );
  return all.filter((el) => {
    if (el.disabled) return false;
    if (excludeSelector && typeof el.closest === "function") {
      const nested = el.closest(excludeSelector);
      if (nested && nested !== container) return false;
    }
    return true;
  });
}

export function stepMenuIndex(items, currentIndex, delta) {
  if (!Array.isArray(items) || items.length === 0) return -1;
  if (currentIndex < 0 || currentIndex >= items.length) {
    return delta < 0 ? items.length - 1 : 0;
  }
  return (currentIndex + (delta < 0 ? -1 : 1) + items.length) % items.length;
}

export function isRestorableMenuFocusTarget(el, menuRoot) {
  if (!el || typeof el.focus !== "function") return false;
  if (el.isConnected === false) return false;
  if (el.tagName === "BODY" || el.tagName === "HTML") return false;
  if (menuRoot && typeof menuRoot.contains === "function" && menuRoot.contains(el)) return false;
  if (typeof el.closest === "function" && el.closest('[inert], [aria-hidden="true"]')) return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
  return true;
}
