/**
 * 对话区域右上角 ⋯ 菜单（ConversationHeaderMenu）的快捷键匹配、文本删除冲突守卫与键盘菜单导航纯函数。
 *
 * 快捷键口径：
 * - macOS：Command + Backspace（仅 Meta，无 Ctrl/Alt/Shift）
 * - Windows / Linux：Control + Backspace（仅 Ctrl，无 Meta/Alt/Shift）
 *
 * 文本删除冲突守卫（绝不悄然破坏编辑操作）：
 * - 在 CodeMirror / CoWriter FlowDoc / 气泡编辑态 Slate / xterm / 独立 <input> / 独立 <textarea>
 *   内始终放行原生删除；
 * - 在主对话 composer（`.composer-pill` 内的 `MiniSlateComposer` / textarea）内：
 *   - 正确识别 Slate DOM 的占位符（`[data-slate-placeholder]`）与零宽锚点（`[data-slate-zero-width]` / `\uFEFF`），
 *     不把空 Slate 的 placeholder 文本误判为「有内容」；
 *   - 存在任何真实文本、多段落空行或内联引用/技能 pill（`[data-slate-void="true"]`）时，一律放行原生删除；
 *   - 仅当主 composer 真正为空（执行删除不会删掉任何内容）或焦点位于非编辑区时打开菜单。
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
  ".cm-editor, .xterm, .flowdoc-editor, .ProseMirror, .user-bubble-edit-compose-shell";

const COMPOSER_HOST_SELECTOR =
  ".composer-pill, .composer-editable, textarea.composer-field, [data-testid='composer-editable']";

const INVISIBLE_TEXT_RE = /[\u200b\ufeff]/g;

export function isConversationHeaderMenuChord(event, { mac = false } = {}) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.key !== "Backspace" && event.code !== "Backspace") return false;
  if (mac) {
    return !!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  }
  return !!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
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
 * 精确判断真实 Slate 编辑器 DOM 是否含有可删除内容：
 * - 忽略 Slate 占位符（`[data-slate-placeholder]`）与零宽节点（`[data-slate-zero-width]` / `\uFEFF`）
 * - 存在内联 void pill（`[data-slate-void="true"]`）、多段落（`> 1` 顶层块）或任意真实文本（`[data-slate-string]`）即判为非空
 * - 若外层 `.composer-field--slate` 提供了 `data-composer-empty="false"`（Slate 权威模型非空），立即判为非空
 */
export function hasSlateEditableContent(slateEl) {
  if (!slateEl) return false;
  const field = typeof slateEl.closest === "function" ? slateEl.closest(".composer-field--slate") : null;
  const emptyAttr = field?.getAttribute?.("data-composer-empty");
  if (emptyAttr === "false") return true;

  if (typeof slateEl.querySelector === "function") {
    if (slateEl.querySelector('[data-slate-void="true"]')) return true;
  }
  if (typeof slateEl.querySelectorAll === "function") {
    const strings = slateEl.querySelectorAll('[data-slate-string="true"]');
    for (const node of strings) {
      if (node.closest?.("[data-slate-placeholder]")) continue;
      const txt = String(node.textContent || "").replace(INVISIBLE_TEXT_RE, "");
      if (txt.length > 0) return true;
    }
    const blocks = Array.from(slateEl.children || []).filter(
      (child) => child?.getAttribute?.("data-slate-node") === "element",
    );
    if (blocks.length > 1) return true;
    if (emptyAttr === "true") return false;
    // 若 DOM 中确实存在 Slate 结构节点（placeholder / zero-width / element）但无真实字符串、无 void、单段落 → 空
    if (
      blocks.length > 0 ||
      slateEl.querySelector("[data-slate-placeholder], [data-slate-zero-width]")
    ) {
      return false;
    }
  }
  if (emptyAttr === "true") return false;
  return String(slateEl.textContent || "").replace(INVISIBLE_TEXT_RE, "").length > 0;
}

function hasComposerEditableContent(editableEl) {
  if (!editableEl) return false;
  if (typeof editableEl.value === "string") {
    return editableEl.value.length > 0;
  }
  const slateEl =
    editableEl.getAttribute?.("data-slate-editor") === "true"
      ? editableEl
      : editableEl.closest?.('[data-slate-editor="true"]') || null;
  if (slateEl) {
    return hasSlateEditableContent(slateEl);
  }
  return String(editableEl.textContent || "").replace(INVISIBLE_TEXT_RE, "").length > 0;
}

/**
 * 判断当前目标是否应保留原生 Command/Control+Backspace 文本删除语义。
 */
export function shouldYieldBackspaceToTextEditing(target) {
  if (!target || typeof target !== "object") return false;

  // 代码编辑器、文档编辑器、终端、消息气泡行内编辑框一律优先保留原生删除
  if (typeof target.closest === "function" && target.closest(DEDICATED_EDITOR_SELECTOR)) {
    return true;
  }

  const inComposer =
    typeof target.closest === "function" && Boolean(target.closest(COMPOSER_HOST_SELECTOR));

  // 非主 composer 内的其他 Slate 编辑器（如独立文档/外部编辑框）一律保留原生删除
  if (
    !inComposer &&
    typeof target.closest === "function" &&
    target.closest('[data-slate-editor="true"]')
  ) {
    return true;
  }

  const editableEl = isTextInputElement(target)
    ? target
    : typeof target.closest === "function"
      ? target.closest('input, textarea, [data-slate-editor="true"], [contenteditable]:not([contenteditable="false"])')
      : isContentEditableElement(target)
        ? target
        : null;

  if (!editableEl) return false;
  if (editableEl.tagName?.toUpperCase?.() === "INPUT" && !isTextInputElement(editableEl)) {
    return false;
  }

  // 非主 composer 的普通输入框/多行框（搜索框、改名框、表单等）始终保留原生删除
  if (!inComposer) return true;

  // 主 composer 仅在真正为空（删除无任何效果）时允许打开菜单；有文本/换行/引用 pill 时绝不抢夺原生删除
  return hasComposerEditableContent(editableEl);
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
 * 判断对话右上角 ⋯ 菜单触发按钮的键盘动作：
 * - Enter / Space：关闭时打开并聚焦第一个可用项（open-first）；已打开时收起（close）。
 * - ArrowDown：关闭时打开并聚焦第一项（open-first）；已打开时直接聚焦第一项（focus-first）。
 * - ArrowUp：关闭时打开并聚焦最后一项（open-last）；已打开时直接聚焦最后一项（focus-last）。
 * - 拒绝 IME 组合态、repeat、defaultPrevented 及携带修饰键的按键。
 */
export function resolveConversationHeaderMenuTriggerAction(
  event,
  { isOpen = false, ready = true } = {},
) {
  if (!ready || !event || event.defaultPrevented || event.repeat) return null;
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;

  if (event.key === "Enter" || event.key === " ") {
    return isOpen ? "close" : "open-first";
  }
  if (event.key === "ArrowDown") {
    return isOpen ? "focus-first" : "open-first";
  }
  if (event.key === "ArrowUp") {
    return isOpen ? "focus-last" : "open-last";
  }
  return null;
}

/**
 * 返回菜单容器内的可导航菜单项（跳过 disabled/hidden，排除嵌套子菜单内的按钮）。
 */
export function getNavigableMenuItems(container, { excludeSelector = "" } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  const all = Array.from(
    container.querySelectorAll('button[role="menuitem"], button[role="menuitemcheckbox"]'),
  );
  return all.filter((el) => {
    if (el.disabled || el.hidden || el.getAttribute?.("aria-hidden") === "true") return false;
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
