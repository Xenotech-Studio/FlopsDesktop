import React from "react";
import { KeyRound, LibraryBig, MoreVertical, Network, Star } from "lucide-react";
import { CocoderPortIndicator } from "./CocoderPorts.jsx";

/**
 * Single-source CoBrowser address-bar star (bookmark) button shared by both
 * main window (`CobrowserPane`) and auxiliary workspace windows (`AuxWorkspaceWindowRoot`).
 */
export function CobrowserBookmarkStarButton({
  buttonRef = null,
  bookmarked = false,
  disabled = false,
  title = "",
  onClick = null,
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`browser-nav-btn browser-address-star${bookmarked ? " is-bookmarked" : ""}`}
      aria-label={bookmarked ? "编辑收藏" : "添加收藏"}
      aria-pressed={bookmarked}
      aria-haspopup="dialog"
      title={title || (bookmarked ? "编辑收藏" : "添加收藏")}
      onMouseDown={(e) => e.preventDefault()}
      disabled={disabled}
      onClick={onClick ? (e) => onClick(e) : undefined}
    >
      <Star size={15} strokeWidth={2} fill={bookmarked ? "currentColor" : "none"} />
    </button>
  );
}

/**
 * Single-source CoBrowser address-bar right-side trailing controls shared by BOTH
 * main window (`CobrowserPane`) and auxiliary workspace windows (`AuxWorkspaceWindowRoot`).
 *
 * Keeps button order, DOM classes, accessibility attributes, conditional port-forward
 * indicator (`CocoderPortIndicator`), proxy badge, passwords, bookmarks, and `⋮` more menu
 * 100% unified while allowing each host window to adapt IPC/dialog actions cleanly.
 */
export function CobrowserAddressTrailingControls({
  leadingSlot = null,
  portForwardVisible = false,
  portsBridge = null,
  onOpenPortForward = null,
  showProxy = false,
  proxyBtnRef = null,
  proxyModeLabel = "直接连接",
  proxyOn = false,
  onProxyClick = null,
  passwordsActive = false,
  passwordsTitle = "密码与通行密钥管理",
  passwordsDisabled = false,
  onPasswordsClick = null,
  bookmarkListBtnRef = null,
  onBookmarkListClick = null,
  moreBtnRef = null,
  moreExpanded = false,
  onMoreClick = null,
}) {
  return (
    <>
      {leadingSlot}
      <CocoderPortIndicator
        visible={portForwardVisible}
        className="cobrowser-port-forward-indicator"
        showAllDevices
        portsBridge={portsBridge}
        onOpenDialog={onOpenPortForward}
      />
      {showProxy ? (
        <button
          ref={proxyBtnRef}
          type="button"
          className="browser-nav-btn"
          aria-label="代理"
          aria-haspopup="menu"
          title={`代理：${proxyModeLabel}`}
          onClick={onProxyClick ? (e) => onProxyClick(e) : undefined}
          style={{ position: "relative", color: proxyOn ? "#1a73e8" : undefined }}
        >
          <Network size={16} />
          {proxyOn ? (
            <span
              aria-hidden="true"
              style={{
                position: "absolute",
                right: 4,
                bottom: 4,
                width: 6,
                height: 6,
                borderRadius: 999,
                background: "#1a73e8",
              }}
            />
          ) : null}
        </button>
      ) : null}
      <button
        type="button"
        className="browser-nav-btn"
        aria-label="密码与通行密钥管理"
        aria-pressed={passwordsActive}
        title={passwordsTitle}
        disabled={passwordsDisabled}
        onClick={onPasswordsClick ? (e) => onPasswordsClick(e) : undefined}
      >
        <KeyRound size={16} />
      </button>
      <button
        ref={bookmarkListBtnRef}
        type="button"
        className="browser-nav-btn"
        aria-label="收藏夹"
        aria-haspopup="dialog"
        title="收藏夹"
        onClick={onBookmarkListClick ? (e) => onBookmarkListClick(e) : undefined}
      >
        <LibraryBig size={16} />
      </button>
      <button
        ref={moreBtnRef}
        type="button"
        className="browser-nav-btn cobrowser-more-btn"
        aria-label="更多"
        aria-haspopup="menu"
        aria-expanded={moreExpanded}
        title="更多"
        onClick={onMoreClick ? (e) => onMoreClick(e) : undefined}
      >
        <MoreVertical size={16} />
      </button>
    </>
  );
}
