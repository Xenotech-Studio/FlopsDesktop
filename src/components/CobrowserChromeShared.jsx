import React from "react";
import { ArrowLeft, ArrowRight, RotateCw, Volume2, VolumeX, X } from "lucide-react";
import CobrowserTabIcon from "./CobrowserTabIcon.jsx";

export const DEFAULT_RELOAD_HINT = "刷新（⇧点击忽略缓存强制刷新）";

/**
 * Shared CoBrowser tab chip used identically by BOTH main window (`CobrowserPane`)
 * and auxiliary workspace windows (`AuxWorkspaceWindowRoot`).
 *
 * Renders the exact `.browser-tab` DOM & class contract styled by `src/app.css`
 * under `.cobrowser-bar .browser-tab` so any future visual/theme change in
 * `src/app.css` automatically stays 100% in sync across main and aux windows.
 */
export function CobrowserTabItem({
  tabId = "",
  label = "Untitled",
  active = false,
  dragging = false,
  className = "",
  style = undefined,
  title = "",
  role = "tab",
  draggable = true,
  icon = null,
  iconProps = null,
  agentHere = false,
  audible = false,
  dictationMuted = false,
  showClose = true,
  closeIcon = null,
  closeTitle = "关闭标签页",
  closeAriaLabel = "关闭标签页",
  onClick = null,
  onClose = null,
  onContextMenu = null,
  onDragStart = null,
  onDragOver = null,
  onDrop = null,
  onDragEnd = null,
  dataAttributes = null,
}) {
  const cls = [
    "browser-tab",
    active ? "is-active" : "",
    dragging ? "browser-tab--dragging" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={cls}
      data-cobrowser-tab={tabId || undefined}
      role={role || undefined}
      aria-selected={role === "tab" ? Boolean(active) : undefined}
      style={style}
      draggable={draggable}
      onDragStart={onDragStart || undefined}
      onDragOver={onDragOver || undefined}
      onDrop={onDrop || undefined}
      onDragEnd={onDragEnd || undefined}
      onClick={onClick || undefined}
      onContextMenu={onContextMenu || undefined}
      title={title || undefined}
      {...(dataAttributes || {})}
    >
      {icon !== null ? icon : iconProps ? <CobrowserTabIcon {...iconProps} /> : null}
      {agentHere ? <span className="browser-tab-agent-dot" aria-label="Agent 正在用这个标签页" /> : null}
      <span className="browser-tab-label">{label || "Untitled"}</span>
      {dictationMuted ? (
        <span
          className="browser-tab-audible"
          role="img"
          aria-label="听写期间暂时静音"
          title="听写期间暂时静音，结束后恢复声音"
        >
          <VolumeX size={16} strokeWidth={2} aria-hidden="true" />
        </span>
      ) : audible ? (
        <span className="browser-tab-audible" role="img" aria-label="正在播放声音" title="正在播放声音">
          <Volume2 size={16} strokeWidth={2} aria-hidden="true" />
        </span>
      ) : null}
      {showClose && typeof onClose === "function" ? (
        <button
          type="button"
          className="browser-tab-close"
          onClick={(e) => {
            e.stopPropagation();
            onClose(e);
          }}
          title={closeTitle}
          aria-label={closeAriaLabel}
        >
          {closeIcon !== null ? closeIcon : <X size={12} />}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Shared CoBrowser navigation + address toolbar used identically by BOTH main
 * window (`CobrowserPane`) and auxiliary workspace windows (`AuxWorkspaceWindowRoot`).
 *
 * Renders the exact `.browser-addressbar.cobrowser-addressbar` DOM & class
 * contract styled by `src/app.css` so navigation buttons, pill address input,
 * dark/light tokens, and heights stay 100% single-source across windows.
 */
export function CobrowserAddressBar({
  canGoBack = false,
  canGoForward = false,
  canStop = false,
  reloadPressed = false,
  reloadTitle = DEFAULT_RELOAD_HINT,
  onBack = null,
  onForward = null,
  onReload = null,
  onStop = null,
  address = "",
  placeholder = "输入网址或搜索内容",
  onAddressChange = null,
  onAddressFocus = null,
  onAddressBlur = null,
  onAddressSubmit = null,
  addressSuffix = null,
  trailingControls = null,
  className = "",
  id = undefined,
}) {
  return (
    <div
      id={id}
      className={["browser-addressbar", "cobrowser-addressbar", className].filter(Boolean).join(" ")}
    >
      <button
        type="button"
        className="browser-nav-btn"
        disabled={!canGoBack}
        onClick={() => onBack?.()}
        title="后退"
        aria-label="后退"
      >
        <ArrowLeft size={16} />
      </button>
      <button
        type="button"
        className="browser-nav-btn"
        disabled={!canGoForward}
        onClick={() => onForward?.()}
        title="前进"
        aria-label="前进"
      >
        <ArrowRight size={16} />
      </button>
      <button
        type="button"
        className={`browser-nav-btn cobrowser-reload-btn${reloadPressed ? " is-pressed" : ""}`}
        onClick={(e) => onReload?.(Boolean(e.shiftKey))}
        title={reloadTitle}
        aria-label="刷新"
        aria-pressed={reloadPressed ? "true" : "false"}
      >
        <RotateCw size={16} />
      </button>
      <button
        type="button"
        className="browser-nav-btn"
        title="停止加载"
        aria-label="停止加载"
        disabled={!canStop}
        onClick={() => onStop?.()}
      >
        <X size={16} />
      </button>
      <form
        className="browser-address-form"
        onSubmit={(e) => {
          e.preventDefault();
          onAddressSubmit?.(address);
        }}
      >
        <input
          className="browser-address-input"
          value={address}
          placeholder={placeholder}
          onChange={(e) => onAddressChange?.(e.target.value)}
          onFocus={(e) => onAddressFocus?.(e)}
          onBlur={(e) => onAddressBlur?.(e)}
          autoComplete="off"
          spellCheck={false}
        />
        {addressSuffix}
      </form>
      {trailingControls}
    </div>
  );
}
