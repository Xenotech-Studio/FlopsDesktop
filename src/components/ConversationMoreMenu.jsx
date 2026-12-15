import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Ellipsis } from "lucide-react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { getNavigableMenuItems, stepMenuIndex } from "../lib/conversationHeaderMenuShortcut.mjs";
import RequestCaptureMenuItem from "./RequestCaptureMenuItem.jsx";

function syncMenuHighlight(container, target) {
  if (!container) return;
  for (const el of container.querySelectorAll("[data-kb-highlight]")) {
    if (el !== target) el.removeAttribute("data-kb-highlight");
  }
  if (target) target.setAttribute("data-kb-highlight", "");
}

export default function ConversationMoreMenu({
  conversation,
  showAgentLoopDebug = false,
  onToggleAgentLoopDebug,
  onSubmenuCloseToTrigger,
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0, side: "left" });
  const trigger = useRef(null);
  const menu = useRef(null);
  const timer = useRef(null);
  const focusMenu = useRef(false);
  const id = useId();

  const reveal = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(true);
  }, []);

  const focusSubmenuItem = useCallback((el) => {
    if (!el || !menu.current) return;
    syncMenuHighlight(menu.current, el);
    el.focus({ preventScroll: true });
  }, []);

  const openAndFocusFirst = useCallback(() => {
    clearTimeout(timer.current);
    if (open && menu.current) {
      const items = getNavigableMenuItems(menu.current);
      if (items[0]) focusSubmenuItem(items[0]);
      else menu.current.focus({ preventScroll: true });
      return;
    }
    focusMenu.current = true;
    setOpen(true);
  }, [open, focusSubmenuItem]);

  const closeToTrigger = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
    if (trigger.current) {
      onSubmenuCloseToTrigger?.(trigger.current);
      trigger.current.focus({ preventScroll: true });
    }
  }, [onSubmenuCloseToTrigger]);

  // 复用全局 escClaimRegistry LIFO 栈：二级菜单打开时入栈位于一级菜单之上，
  // 按 Esc 优先关闭二级并回焦「更多…」，一级菜单保持打开且侧边栏不被误触。
  useEscClaim(open, closeToTrigger);

  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return undefined;
    const place = () => {
      if (!trigger.current || !menu.current) return;
      const anchor = trigger.current.getBoundingClientRect();
      const box = menu.current.getBoundingClientRect();
      const rightFits = anchor.right + box.width <= window.innerWidth - 8;
      setPosition({
        left: Math.max(8, Math.min(rightFits ? anchor.right : anchor.left - box.width, window.innerWidth - box.width - 8)),
        top: Math.max(8, Math.min(anchor.top, window.innerHeight - box.height - 8)),
        side: rightFits ? "right" : "left",
      });
    };
    place();
    if (focusMenu.current) {
      const items = getNavigableMenuItems(menu.current);
      if (items[0]) focusSubmenuItem(items[0]);
      else menu.current.focus({ preventScroll: true });
      focusMenu.current = false;
    }
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(menu.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, focusSubmenuItem]);

  const handleSubmenuKeyDown = (e) => {
    if (!open || !menu.current) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      closeToTrigger();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const items = getNavigableMenuItems(menu.current);
      if (!items.length) return;
      const curIdx = items.indexOf(document.activeElement);
      const nextIdx = stepMenuIndex(items, curIdx, e.key === "ArrowDown" ? 1 : -1);
      if (items[nextIdx]) focusSubmenuItem(items[nextIdx]);
      return;
    }
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      const items = getNavigableMenuItems(menu.current);
      const target = e.key === "Home" ? items[0] : items[items.length - 1];
      if (target) focusSubmenuItem(target);
      return;
    }
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      const items = getNavigableMenuItems(menu.current);
      const target = items.includes(document.activeElement)
        ? document.activeElement
        : document.activeElement === menu.current
          ? items[0]
          : null;
      if (target) {
        e.preventDefault();
        e.stopPropagation();
        target.click();
      }
    }
  };

  return (
    <div
      onMouseEnter={reveal}
      onMouseLeave={() => {
        timer.current = setTimeout(() => setOpen(false), 160);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        role="menuitem"
        className="webpage-header-subtab-dropdown__item conv-header-menu-more"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={reveal}
        onKeyDown={(e) => {
          if (e.isComposing || e.keyCode === 229) return;
          if ((e.key === "Tab" && !e.shiftKey) || e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            openAndFocusFirst();
          }
        }}
      >
        <Ellipsis size={14} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
        <span>更多…</span>
        <ChevronRight size={14} aria-hidden className={`conv-header-menu-more-arrow${position.side === "left" ? " is-left" : ""}`} />
      </button>
      {open ? (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label="更多对话选项"
          tabIndex={-1}
          className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu conv-header-menu-submenu"
          style={{ left: position.left, top: position.top }}
          onKeyDown={handleSubmenuKeyDown}
          onMouseOver={(e) => {
            const item = e.target?.closest?.('button[role="menuitem"], button[role="menuitemcheckbox"]');
            if (item && menu.current?.contains(item) && !item.disabled) {
              syncMenuHighlight(menu.current, item);
            }
          }}
        >
          {onToggleAgentLoopDebug ? (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={showAgentLoopDebug}
              className="webpage-header-subtab-dropdown__item"
              onClick={onToggleAgentLoopDebug}
            >
              <Check size={14} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" style={{ visibility: showAgentLoopDebug ? "visible" : "hidden" }} />
              <span>显示代理循环调试</span>
            </button>
          ) : null}
          <RequestCaptureMenuItem key={conversation.id} conversation={conversation} />
        </div>
      ) : null}
    </div>
  );
}
