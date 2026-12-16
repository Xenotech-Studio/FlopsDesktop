import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, Bug, GitBranch, Info, Lock, RefreshCw } from "lucide-react";
import { hasVisibleAriaModal, isEscClaimActive, useEscClaim } from "../lib/escClaimRegistry.js";
import { isMac } from "../shortcuts/core.mjs";
import {
  getNavigableMenuItems,
  isRestorableMenuFocusTarget,
  resolveConversationHeaderMenuTriggerAction,
  shouldToggleConversationHeaderMenuShortcut,
  stepMenuIndex,
} from "../lib/conversationHeaderMenuShortcut.mjs";
import ConversationMoreMenu from "./ConversationMoreMenu.jsx";
import "./ConversationHeaderMenu.css";

const ITEM_ICON_PX = 14;
const SUBMENU_SELECTOR = ".conv-header-menu-submenu";

function syncTopMenuHighlight(menuEl, target) {
  if (!menuEl) return;
  for (const el of menuEl.querySelectorAll("[data-kb-highlight]")) {
    if (el.closest(SUBMENU_SELECTOR)) continue;
    if (el !== target) el.removeAttribute("data-kb-highlight");
  }
  if (target) target.setAttribute("data-kb-highlight", "");
}

/**
 * 对话 header 的 ⋯ 菜单：当前对话的操作（区别于 page 级 nav）。
 *
 * Items（按需可见）：
 *  - 对话信息（always）→ 调 onOpenInfo
 *  - 刷新对话（仅传入 onRefresh 时）→ 调 onRefresh（强制重挂载面板，从服务端重新 boot，用于卡死自救）
 *  - 在新对话续聊（仅传入 onContinue 时）→ 调 onContinue
 *  - 复制诊断资料发给开发者（always）→ 调 onOpenDiag
 *  - 更多…（二级菜单）→ Tab / ArrowRight / Enter 进入，Esc / ArrowLeft / Shift+Tab 退回
 *  - 升级为端到端加密（仅明文对话且本机有 K_user）→ 调 onUpgrade
 *
 * 键盘入口：
 *  - macOS Command+Backspace / Windows & Linux Control+Backspace（非编辑删除场景或主 composer 为空时）
 *    打开并高亮聚焦第一项；已开时再次触发关闭并恢复原焦点。
 *  - 复用全局 `escClaimRegistry` LIFO 栈：二级菜单 Esc 优先于一级菜单，一级菜单优先于侧边栏。
 */
export default function ConversationHeaderMenu({
  conversation,
  hasKUser,
  isArchived = false,
  onToggleArchive,
  showAgentLoopDebug = false,
  onToggleAgentLoopDebug,
  onOpenInfo,
  onOpenDiag,
  onUpgrade,
  onContinue,
  onRefresh,
  shortcutEnabled = false,
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const prevFocusRef = useRef(null);
  const focusTargetOnOpenRef = useRef(null);
  const openRef = useRef(open);
  openRef.current = open;

  const ready = Boolean(conversation);
  const readyRef = useRef(ready);
  readyRef.current = ready;

  const restoreFocus = useCallback(() => {
    const prev = prevFocusRef.current;
    prevFocusRef.current = null;
    if (isRestorableMenuFocusTarget(prev, menuRef.current)) {
      prev.focus({ preventScroll: true });
      return;
    }
    if (triggerRef.current && triggerRef.current.isConnected && !triggerRef.current.disabled) {
      triggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  const close = useCallback(() => {
    focusTargetOnOpenRef.current = null;
    prevFocusRef.current = null;
    setOpen(false);
  }, []);

  const closeWithFocusRestore = useCallback(() => {
    focusTargetOnOpenRef.current = null;
    setOpen(false);
    restoreFocus();
  }, [restoreFocus]);

  const openMenu = useCallback(({ focusFirst = false, focusTarget = null } = {}) => {
    if (!readyRef.current) return;
    if (!openRef.current) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (active && !menuRef.current?.contains(active)) {
        prevFocusRef.current = active;
      }
    }
    focusTargetOnOpenRef.current = focusTarget || (focusFirst ? "first" : null);
    setOpen(true);
  }, []);

  // 复用全局 escClaimRegistry LIFO 栈：一级菜单入栈，二级菜单在其后入栈自动拥有更高 Esc 优先级。
  useEscClaim(open, closeWithFocusRestore);

  // 对话不可用时自动收起菜单并清理状态（保留同菜单内切换 conversation.id 的兼容语义）
  useEffect(() => {
    if (ready) return;
    setOpen(false);
    focusTargetOnOpenRef.current = null;
    prevFocusRef.current = null;
  }, [ready]);

  // Command+Backspace (macOS) / Control+Backspace (Win/Linux) 快捷开关菜单
  useEffect(() => {
    if (!shortcutEnabled) return undefined;
    const onShortcutKeyDown = (e) => {
      const blocking =
        hasVisibleAriaModal() ||
        isEscClaimActive() ||
        Boolean(typeof document !== "undefined" && document.querySelector("dialog:modal"));
      const triggerEl = triggerRef.current;
      const triggerVisible =
        Boolean(triggerEl && triggerEl.isConnected && !triggerEl.disabled) &&
        !triggerEl.closest?.('[inert], [aria-hidden="true"]') &&
        (typeof triggerEl.getClientRects !== "function" || triggerEl.getClientRects().length > 0);
      if (!triggerVisible && !openRef.current) return;
      if (
        !shouldToggleConversationHeaderMenuShortcut(e, {
          mac: isMac(),
          enabled: shortcutEnabled,
          ready: readyRef.current,
          isOpen: openRef.current,
          hasBlockingOverlay: blocking,
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        })
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (openRef.current) {
        closeWithFocusRestore();
      } else {
        openMenu({ focusFirst: true });
      }
    };
    window.addEventListener("keydown", onShortcutKeyDown, true);
    return () => window.removeEventListener("keydown", onShortcutKeyDown, true);
  }, [shortcutEnabled, openMenu, closeWithFocusRestore]);

  useEffect(() => {
    if (!open) return undefined;
    function onDown(e) {
      const t = e.target;
      if (menuRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      close();
    }
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, close]);

  const focusTopItem = useCallback((el) => {
    if (!el || !menuRef.current) return;
    syncTopMenuHighlight(menuRef.current, el);
    el.focus({ preventScroll: true });
  }, []);

  const focusTopMenuEdge = useCallback(
    (edge = "first") => {
      if (!menuRef.current) return false;
      const items = getNavigableMenuItems(menuRef.current, { excludeSelector: SUBMENU_SELECTOR });
      const target = edge === "last" ? items[items.length - 1] : items[0];
      if (!target) return false;
      focusTopItem(target);
      return true;
    },
    [focusTopItem],
  );

  // 键盘打开菜单时初始高亮并聚焦第一个（或 ArrowUp 时最后一个）可用菜单项
  useLayoutEffect(() => {
    if (!open || !focusTargetOnOpenRef.current || !menuRef.current) return;
    const edge = focusTargetOnOpenRef.current;
    focusTargetOnOpenRef.current = null;
    focusTopMenuEdge(edge);
  }, [open, focusTopMenuEdge]);

  const handleTriggerKeyDown = useCallback(
    (e) => {
      const action = resolveConversationHeaderMenuTriggerAction(e, {
        isOpen: openRef.current,
        ready: readyRef.current,
      });
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === "close") {
        close();
      } else if (action === "open-first") {
        openMenu({ focusTarget: "first" });
      } else if (action === "open-last") {
        openMenu({ focusTarget: "last" });
      } else if (action === "focus-first") {
        focusTopMenuEdge("first");
      } else if (action === "focus-last") {
        focusTopMenuEdge("last");
      }
    },
    [close, openMenu, focusTopMenuEdge],
  );

  const handleMenuKeyDown = useCallback(
    (e) => {
      if (!menuRef.current) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target?.closest?.(SUBMENU_SELECTOR)) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const items = getNavigableMenuItems(menuRef.current, { excludeSelector: SUBMENU_SELECTOR });
        if (!items.length) return;
        const curIdx = items.indexOf(document.activeElement);
        const nextIdx = stepMenuIndex(items, curIdx, e.key === "ArrowDown" ? 1 : -1);
        if (items[nextIdx]) focusTopItem(items[nextIdx]);
        return;
      }

      if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        const items = getNavigableMenuItems(menuRef.current, { excludeSelector: SUBMENU_SELECTOR });
        const target = e.key === "Home" ? items[0] : items[items.length - 1];
        if (target) focusTopItem(target);
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        const items = getNavigableMenuItems(menuRef.current, { excludeSelector: SUBMENU_SELECTOR });
        const target = items.includes(document.activeElement) ? document.activeElement : null;
        if (target && target.getAttribute("aria-haspopup") !== "menu") {
          e.preventDefault();
          e.stopPropagation();
          target.click();
        }
        return;
      }

      if (e.key === "Tab") {
        // 非二级菜单入口项拦截 Tab，防止焦点逃逸到背景页；有二级菜单的项由其自身 Tab 处理器进入二级。
        e.preventDefault();
        e.stopPropagation();
      }
    },
    [focusTopItem],
  );

  const isEncrypted = Boolean(conversation?.encrypted);
  const canShowUpgrade = Boolean(conversation && !isEncrypted && hasKUser && onUpgrade);

  const handleItem = (fn) => () => {
    close();
    try {
      fn?.();
    } catch (e) {
      console.error("[conv-header-menu] item handler error:", e);
    }
  };

  return (
    <div className="conv-header-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`conv-header-menu-trigger${open ? " is-open" : ""}`}
        onKeyDown={handleTriggerKeyDown}
        onClick={(e) => {
          if (openRef.current) {
            close();
          } else {
            const isKeyboardOrAtClick = e.detail === 0 && e.nativeEvent?.isTrusted === true;
            openMenu({ focusTarget: isKeyboardOrAtClick ? "first" : null });
          }
        }}
        disabled={!ready}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="当前对话选项"
        title="当前对话选项"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
          <circle cx="5" cy="12" r="1.6" fill="currentColor" />
          <circle cx="12" cy="12" r="1.6" fill="currentColor" />
          <circle cx="19" cy="12" r="1.6" fill="currentColor" />
        </svg>
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu conv-header-menu-dropdown"
          role="menu"
          onKeyDown={handleMenuKeyDown}
          onMouseOver={(e) => {
            if (e.target?.closest?.(SUBMENU_SELECTOR)) return;
            const item = e.target?.closest?.('button[role="menuitem"], button[role="menuitemcheckbox"]');
            if (item && menuRef.current?.contains(item) && !item.disabled) {
              syncTopMenuHighlight(menuRef.current, item);
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="webpage-header-subtab-dropdown__item"
            onClick={handleItem(onOpenInfo)}
          >
            <Info size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
            <span>对话信息</span>
          </button>
          {onRefresh ? (
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={handleItem(onRefresh)}
            >
              <RefreshCw size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
              <span>刷新对话</span>
            </button>
          ) : null}
          {onContinue ? (
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={handleItem(onContinue)}
            >
              <GitBranch size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
              <span>在新对话续聊</span>
            </button>
          ) : null}
          {onToggleArchive ? (
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={handleItem(onToggleArchive)}
            >
              {isArchived ? (
                <ArchiveRestore size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
              ) : (
                <Archive size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
              )}
              <span>{isArchived ? "取消归档" : "归档对话"}</span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="webpage-header-subtab-dropdown__item"
            onClick={handleItem(onOpenDiag)}
          >
            <Bug size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
            <span>复制诊断资料发给开发者</span>
          </button>
          <ConversationMoreMenu
            conversation={conversation}
            showAgentLoopDebug={showAgentLoopDebug}
            onToggleAgentLoopDebug={onToggleAgentLoopDebug}
            onSubmenuCloseToTrigger={(triggerEl) => syncTopMenuHighlight(menuRef.current, triggerEl)}
          />
          {canShowUpgrade ? (
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={handleItem(onUpgrade)}
            >
              <Lock size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
              <span>升级为端到端加密</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
