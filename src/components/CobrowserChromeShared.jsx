import React, { useRef } from "react";
import { ArrowLeft, ArrowRight, RotateCw, Volume2, VolumeX, X } from "lucide-react";
import CobrowserTabIcon from "./CobrowserTabIcon.jsx";

export const DEFAULT_RELOAD_HINT = "刷新（⇧点击忽略缓存强制刷新）";
export const TAB_DRAG_CLICK_SUPPRESS_MS = 200;

const TAB_INTERACTIVE_DESCENDANT_SELECTOR = "button, a, input, select, textarea, [data-no-tab-toggle]";

function isTabInteractiveDescendant(event) {
  if (!event) return false;
  const rawTarget = event.target;
  const el = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
  if (!el || typeof el.closest !== "function") return false;
  const interactive = el.closest(TAB_INTERACTIVE_DESCENDANT_SELECTOR);
  return Boolean(interactive && interactive !== event.currentTarget);
}

/**
 * Shared pure guard deciding whether a keyboard event on a browser tab should
 * activate/toggle it (Enter / Space while focus is on the tab itself).
 * Never hijacks editable elements, child controls, modified shortcuts, IME
 * composition, key repeats, or already-prevented events.
 */
export function isTabActivationKey(event) {
  if (!event || event.defaultPrevented || event.repeat || event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  const key = event.key;
  if (key !== "Enter" && key !== " " && key !== "Spacebar") return false;
  const rawTarget = event.target;
  const el = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ""))) {
    return false;
  }
  if (isTabInteractiveDescendant(event)) return false;
  return true;
}

/**
 * Shared pure guard deciding whether a click on a browser tab should toggle
 * the address bar row. Reusable across ordinary/private/standalone CoBrowser
 * panes and auxiliary workspace windows.
 */
export function shouldToggleAddressBarOnTabClick({
  isActive = false,
  canToggle = true,
  event = null,
  dragSuppressed = false,
} = {}) {
  if (!isActive || !canToggle || dragSuppressed) return false;
  if (event) {
    if (event.defaultPrevented) return false;
    if (typeof event.button === "number" && event.button !== 0) return false;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    if (isTabInteractiveDescendant(event)) return false;
  }
  return true;
}

/**
 * Tracks an in-flight HTML5 tab drag and a brief post-dragend cooldown so
 * drag/reorder/cancel gestures never accidentally toggle the address bar.
 */
export function createTabDragClickSuppressor({
  cooldownMs = TAB_DRAG_CLICK_SUPPRESS_MS,
  now = () => Date.now(),
} = {}) {
  let dragging = false;
  let suppressUntil = 0;
  return {
    markDragStart() {
      dragging = true;
      suppressUntil = Number.POSITIVE_INFINITY;
    },
    markDragEnd() {
      dragging = false;
      suppressUntil = now() + cooldownMs;
    },
    reset() {
      dragging = false;
      suppressUntil = 0;
    },
    isSuppressed() {
      return dragging || now() < suppressUntil;
    },
  };
}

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
  tabIndex = undefined,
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
  onActiveClick = null,
  canToggleActiveClick = true,
  onKeyDown = null,
  onClose = null,
  onContextMenu = null,
  onPointerDown = null,
  onDragStart = null,
  onDragOver = null,
  onDrop = null,
  onDragEnd = null,
  dataAttributes = null,
}) {
  const dragSuppressorRef = useRef(null);
  if (!dragSuppressorRef.current) {
    dragSuppressorRef.current = createTabDragClickSuppressor();
  }

  const hasActiveClick = typeof onActiveClick === "function";

  const handlePointerDown =
    onPointerDown
      ? (e) => {
          onPointerDown(e, dragSuppressorRef.current);
        }
      : undefined;

  const handleDragStart =
    onDragStart || hasActiveClick
      ? (e) => {
          dragSuppressorRef.current.markDragStart();
          onDragStart?.(e);
        }
      : undefined;

  const handleDragEnd =
    onDragEnd || hasActiveClick
      ? (e) => {
          dragSuppressorRef.current.markDragEnd();
          onDragEnd?.(e);
        }
      : undefined;

  const handleClick = hasActiveClick
    ? (e) => {
        const dragSuppressed = Boolean(dragging) || dragSuppressorRef.current.isSuppressed();
        if (dragSuppressed) return;
        if (isTabInteractiveDescendant(e)) return;
        if (e && typeof e.button === "number" && e.button !== 0) return;
        if (active && canToggleActiveClick) {
          if (
            shouldToggleAddressBarOnTabClick({
              isActive: true,
              canToggle: true,
              event: e,
              dragSuppressed: false,
            })
          ) {
            onActiveClick(e);
          }
          return;
        }
        onClick?.(e);
      }
    : onClick || undefined;

  const handleKeyDown =
    onKeyDown || hasActiveClick || (role === "tab" && typeof onClick === "function")
      ? (e) => {
          onKeyDown?.(e);
          if (!isTabActivationKey(e)) return;
          if (hasActiveClick) {
            const dragSuppressed = Boolean(dragging) || dragSuppressorRef.current.isSuppressed();
            if (dragSuppressed) return;
            e.preventDefault();
            if (active && canToggleActiveClick) {
              onActiveClick(e);
              return;
            }
            onClick?.(e);
            return;
          }
          if (typeof onClick === "function") {
            e.preventDefault();
            onClick(e);
          }
        }
      : undefined;

  const resolvedTabIndex = tabIndex !== undefined ? tabIndex : role === "tab" ? 0 : undefined;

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
      tabIndex={resolvedTabIndex}
      aria-selected={role === "tab" ? Boolean(active) : undefined}
      style={style}
      draggable={draggable}
      onPointerDown={handlePointerDown}
      onDragStart={handleDragStart}
      onDragOver={onDragOver || undefined}
      onDrop={onDrop || undefined}
      onDragEnd={handleDragEnd}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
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
