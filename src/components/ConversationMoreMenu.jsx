import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Ellipsis } from "lucide-react";
import RequestCaptureMenuItem from "./RequestCaptureMenuItem.jsx";

export default function ConversationMoreMenu({ conversation, showAgentLoopDebug = false, onToggleAgentLoopDebug }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0, side: "left" });
  const trigger = useRef(null);
  const menu = useRef(null);
  const timer = useRef(null);
  const focusMenu = useRef(false);
  const id = useId();
  const reveal = () => { clearTimeout(timer.current); setOpen(true); };
  const closeToTrigger = () => { trigger.current?.focus(); setOpen(false); };

  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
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
      (menu.current.querySelector('button:not(:disabled)') || menu.current).focus();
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
  }, [open]);

  return (
    <div onMouseEnter={reveal}
      onMouseLeave={() => { timer.current = setTimeout(() => setOpen(false), 160); }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (open && (e.key === "Escape" || e.key === "ArrowLeft")) {
          e.preventDefault(); e.stopPropagation(); closeToTrigger();
        }
      }}>
      <button ref={trigger} type="button" role="menuitem"
        className="webpage-header-subtab-dropdown__item conv-header-menu-more"
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onFocus={reveal} onClick={reveal}
        onKeyDown={e => {
          if (["ArrowRight", "ArrowDown", "Enter", " "].includes(e.key)) {
            e.preventDefault();
            if (open) (menu.current.querySelector('button:not(:disabled)') || menu.current).focus();
            else { focusMenu.current = true; reveal(); }
          }
        }}>
        <Ellipsis size={14} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
        <span>更多…</span>
        <ChevronRight size={14} aria-hidden className={`conv-header-menu-more-arrow${position.side === "left" ? " is-left" : ""}`} />
      </button>
      {open ? <div ref={menu} id={id} role="menu" aria-label="更多对话选项" tabIndex={-1}
        className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu conv-header-menu-submenu"
        style={{ left: position.left, top: position.top }}>
        {onToggleAgentLoopDebug ? <button type="button" role="menuitemcheckbox" aria-checked={showAgentLoopDebug}
          className="webpage-header-subtab-dropdown__item" onClick={onToggleAgentLoopDebug}>
          <Check size={14} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" style={{ visibility: showAgentLoopDebug ? 'visible' : 'hidden' }} />
          <span>显示代理循环调试</span>
        </button> : null}
        <RequestCaptureMenuItem key={conversation.id} conversation={conversation} />
      </div> : null}
    </div>
  );
}
