import { useCallback, useEffect, useRef, useState } from "react";
import { Bug, GitBranch, Info, Lock, RefreshCw } from "lucide-react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import ConversationMoreMenu from "./ConversationMoreMenu.jsx";
import "./ConversationHeaderMenu.css";

const ITEM_ICON_PX = 14;

/**
 * 对话 header 的 ⋯ 菜单：当前对话的操作（区别于 page 级 nav）。
 *
 * Items（按需可见）：
 *  - 对话信息（always）→ 调 onOpenInfo
 *  - 刷新对话（仅传入 onRefresh 时）→ 调 onRefresh（强制重挂载面板，从服务端重新 boot，用于卡死自救）
 *  - 在新对话续聊（仅传入 onContinue 时）→ 调 onContinue
 *  - 复制诊断资料发给开发者（always）→ 调 onOpenDiag
 *  - 升级为端到端加密（仅明文对话且本机有 K_user）→ 调 onUpgrade
 *
 * @param {object} props
 * @param {object} props.conversation
 * @param {boolean} props.hasKUser — 本机是否有 K_user（决定 "升级加密" 是否可点）
 * @param {() => void} props.onOpenInfo
 * @param {() => void} props.onOpenDiag
 * @param {() => void} [props.onUpgrade]
 * @param {() => void} [props.onContinue]
 */
export default function ConversationHeaderMenu({
  conversation,
  hasKUser,
  showAgentLoopDebug = false,
  onToggleAgentLoopDebug,
  onOpenInfo,
  onOpenDiag,
  onUpgrade,
  onContinue,
  onRefresh,
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  const close = useCallback(() => setOpen(false), []);

  useEscClaim(open);
  useEffect(() => {
    if (!open) return undefined;
    function onDown(e) {
      const t = e.target;
      if (menuRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      close();
    }
    function onKey(e) {
      if (e.key === "Escape") close();
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const isEncrypted = Boolean(conversation?.encrypted);
  const canShowUpgrade = Boolean(conversation && !isEncrypted && hasKUser && onUpgrade);
  const ready = Boolean(conversation);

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
        onClick={() => setOpen((o) => !o)}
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
        <div ref={menuRef} className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu conv-header-menu-dropdown" role="menu">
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
          <button
            type="button"
            role="menuitem"
            className="webpage-header-subtab-dropdown__item"
            onClick={handleItem(onOpenDiag)}
          >
            <Bug size={ITEM_ICON_PX} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
            <span>复制诊断资料发给开发者</span>
          </button>
          <ConversationMoreMenu conversation={conversation} showAgentLoopDebug={showAgentLoopDebug} onToggleAgentLoopDebug={onToggleAgentLoopDebug} />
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
