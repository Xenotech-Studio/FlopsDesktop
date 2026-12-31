import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Cable,
  ChevronLeft,
  ChevronRight,
  Cookie,
  Database,
  FolderPlus,
  History,
  KeyRound,
  LibraryBig,
  Pencil,
  Search,
  Settings,
  ShieldCheck,
  Wrench,
  VenetianMask,
  X,
  ZoomIn,
} from "lucide-react";
import BookmarkIcon from "./BookmarkIcon";
import BookmarkFolderIcon from "./BookmarkFolderIcon";
import { normalizeBookmarkUrl } from "../../main/cobrowserBookmarkUrl";
import CobrowserSettingsModal from "./CobrowserSettingsModal.jsx";
import CobrowserProxyFailures, { failureEntryLabel } from './CobrowserProxyFailures';
import CobrowserDataPanel from './CobrowserDataPanel';
import CobrowserPermissionsPanel from './CobrowserPermissionsPanel';
import CobrowserHistoryPanel from './CobrowserHistoryPanel';
import { ZOOM_LADDER, ZOOM_DEFAULT, nextZoom, normalizeZoom } from '../lib/cobrowserZoom.mjs';

/**
 * 内建浏览器「chrome view」的渲染根。
 *
 * 只在独立 WebContentsView（路由 #/cobrowser-chrome，见 main/browserView.js 的 chromeView）里挂载，
 * 承载浏览器**自己**的 UI —— ⋮ 缩放菜单与设置弹窗。它是网页 view 的兄弟视图，不冻结页面、
 * 不注入页面、能盖出视口边界（几何由主进程 chromeBoundsFor 决定）。
 *
 * 通信：
 *   - 主进程 → 这里：window.cobrowserChrome.onPresent（渲染什么：menu/settings + zoom + groupKey）、
 *     onZoom（读数变更）。
 *   - 这里 → 主进程：cobrowserChrome.setMode（菜单→设置，主进程把 view 放大到整块视口）、
 *     cobrowserChrome.dismiss（收起 view）。
 *   - 缩放/设置数据复用 window.flopsCore 现有 API（view.setZoom 等），不另造桥。
 *
 * settings 模式复用 CobrowserSettingsModal（零改动）：它 portal 到本 view 的 document.body、
 * 自带 .cobrowser-settings-backdrop（position:fixed inset:0）—— 而本 view 恰好就是整块视口尺寸
 * （主进程 chromeBoundsFor 的 settings 分支），于是「暗底只覆盖浏览器视口」天然成立，网页 view
 * 在其后保持实时合成、不冻结（透明处 42% 变暗、卡片处不透）。
 */

const CSS = `
:root {
  --cbchrome-bg: #fff;
  --cbchrome-bg-muted: #f3f4f6;
  --cbchrome-primary-bg: #000;
  --cbchrome-primary-text: #fff;
  --cbchrome-text: #262626;
  --cbchrome-muted: #737373;
  --cbchrome-subtle: #999;
  --cbchrome-border: rgba(0,0,0,.08);
  --cbchrome-border-strong: #d7d7d7;
  --cbchrome-hover: rgba(0,0,0,.06);
  --cbchrome-hover-strong: rgba(0,0,0,.08);
  --cbchrome-popover-bg: #ffffff;
  --cbchrome-popover-text: #171717;
  --cbchrome-popover-border: rgba(17,17,17,.12);
  --cbchrome-popover-shadow: 0 6px 20px rgba(15,15,15,.1);
  --cbchrome-popover-hover: rgba(17,17,17,.06);
  --cbchrome-popover-sep: #e5e5e5;
  --cbchrome-popover-ctrl-bg: #f3f4f6;
  --cbchrome-popover-ctrl-hover: rgba(17,17,17,.08);
  --cbchrome-popover-primary-bg: #171717;
  --cbchrome-popover-primary-text: #ffffff;
  --cbchrome-more-bg: var(--cbchrome-popover-bg);
  --cbchrome-more-text: var(--cbchrome-popover-text);
  --cbchrome-more-border: var(--cbchrome-popover-border);
  --cbchrome-more-shadow: var(--cbchrome-popover-shadow);
  --cbchrome-more-hover: var(--cbchrome-popover-hover);
  --cbchrome-more-sep: var(--cbchrome-popover-sep);
  --cbchrome-more-ctrl-bg: var(--cbchrome-popover-ctrl-bg);
  --cbchrome-more-ctrl-hover: var(--cbchrome-popover-ctrl-hover);
  --cbchrome-list-input-bg: rgba(17,17,17,.045);
  --cbchrome-list-input-focus-bg: #ffffff;
  --cbchrome-list-input-focus-border: rgba(17,17,17,.24);
  --cbchrome-list-surface-subtle: rgba(17,17,17,.03);
  --cbchrome-list-badge-bg: rgba(17,17,17,.06);
  --cbchrome-list-icon-bg: rgba(17,17,17,.055);
  --cbchrome-list-icon-ring: rgba(17,17,17,.08);
  --cbchrome-list-shadow: 0 10px 30px rgba(15,15,15,.12), 0 2px 6px rgba(15,15,15,.05);
  --cbchrome-scroll-thumb: rgba(17,17,17,.16);
  --cbchrome-scroll-thumb-hover: rgba(17,17,17,.30);
  --cbchrome-list-primary-bg: #171717;
  --cbchrome-list-primary-text: #ffffff;
  --cbchrome-danger: #b42318;
  --cbchrome-danger-hover: rgba(180,35,24,.10);
}
:root, html, body, #root { background: transparent !important; margin: 0; padding: 0; height: 100%; }
/* 这条 view 比菜单本体大一圈（主进程 CHROME_SHADOW_PAD），多出来的那圈是给 box-shadow 的
   —— WebContentsView 把内容裁在自己的 bounds 里，view 只包住盒子的话阴影就被裁没了。
   菜单本体按同样的量内缩，屏幕上的位置与从前一致。 */
.cbchrome-pad { position: fixed; inset: 0; }
.cbchrome-menu {
  position: fixed; top: var(--cbchrome-pad, 28px); right: var(--cbchrome-pad, 28px); padding: 6px;
  max-width: calc(100vw - 2 * var(--cbchrome-pad, 28px)); box-sizing: border-box;
  border-radius: 12px; background: var(--cbchrome-bg); color: var(--cbchrome-text);
  border: 1px solid var(--cbchrome-border); box-shadow: 0 8px 28px rgba(0,0,0,.18);
  font: 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  -webkit-user-select: none; user-select: none;
}
.cbchrome-row { min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 4px 2px 10px; }
.cbchrome-lbl { min-width: 0; display: inline-flex; align-items: center; gap: 8px; color: var(--cbchrome-muted); font-size: 12px; }
.cbchrome-lbl-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-ctrl { flex: 0 0 auto; min-width: 0; display: flex; align-items: center; gap: 2px; background: var(--cbchrome-bg-muted); border-radius: 999px; padding: 2px; }
.cbchrome-btn { min-width: 0; padding: 0; width: 28px; height: 28px; border: 0; border-radius: 999px; background: transparent; color: var(--cbchrome-text); font-size: 15px; line-height: 0; cursor: pointer; }
.cbchrome-btn:hover:not(:disabled) { background: var(--cbchrome-hover-strong); }
.cbchrome-btn:disabled { opacity: .4; cursor: default; }
.cbchrome-val { width: 52px; flex: 0 1 52px; min-width: 0; padding: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; height: 28px; border: 0; border-radius: 999px; background: transparent; color: var(--cbchrome-text); font-size: 12px; cursor: pointer; }
.cbchrome-val:hover { background: var(--cbchrome-hover-strong); }
.cbchrome-sep { height: 1px; margin: 4px 6px; background: var(--cbchrome-border); }
.cbchrome-item { display: flex; align-items: center; gap: 8px; width: 100%; height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--cbchrome-text); font-size: 12px; text-align: left; cursor: pointer; }
.cbchrome-item:hover:not(:disabled) { background: var(--cbchrome-hover); }
.cbchrome-item:disabled { opacity: .45; cursor: default; }
.cbchrome-item-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-icon { width: 14px; height: 14px; flex: 0 0 14px; display: block; color: currentColor; }
/* 浏览器 ⋮ 菜单：对齐顶部对话 tab 右键菜单（.webpage-header-subtab-dropdown + .cowriter-doc-tab-context-menu） */
.cbchrome-menu--more {
  min-width: 132px;
  max-height: calc(100vh - 2 * var(--cbchrome-pad, 28px));
  overflow-y: auto;
  padding: 4px;
  border-radius: 8px;
  background: var(--cbchrome-more-bg);
  color: var(--cbchrome-more-text);
  border: 1px solid var(--cbchrome-more-border);
  box-shadow: var(--cbchrome-more-shadow);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 13px;
  line-height: 18px;
}
.cbchrome-menu--more .cbchrome-row {
  padding: 2px 4px 2px 8px;
  gap: 12px;
}
.cbchrome-menu--more .cbchrome-lbl {
  color: var(--cbchrome-more-text);
  font-size: 13px;
  line-height: 18px;
}
.cbchrome-menu--more .cbchrome-ctrl {
  background: var(--cbchrome-more-ctrl-bg);
}
.cbchrome-menu--more .cbchrome-btn {
  width: 26px;
  height: 26px;
  color: var(--cbchrome-more-text);
  font-size: 15px;
}
.cbchrome-menu--more .cbchrome-btn:hover:not(:disabled) {
  background: var(--cbchrome-more-ctrl-hover);
}
.cbchrome-menu--more .cbchrome-val {
  width: 48px;
  flex: 0 0 48px;
  height: 26px;
  color: var(--cbchrome-more-text);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.cbchrome-menu--more .cbchrome-val:hover {
  background: var(--cbchrome-more-ctrl-hover);
}
.cbchrome-menu--more .cbchrome-sep {
  height: 1px;
  margin: 2px 10px;
  background: var(--cbchrome-more-sep);
}
.cbchrome-menu--more .cbchrome-item {
  height: auto;
  padding: 6px 8px;
  border-radius: 5px;
  color: var(--cbchrome-more-text);
  font-size: 13px;
  line-height: 18px;
}
.cbchrome-menu--more .cbchrome-item:hover:not(:disabled) {
  background: var(--cbchrome-more-hover);
}
.cbchrome-menu--more .cbchrome-item:disabled {
  opacity: .4;
  cursor: default;
}
.cbchrome-devtools { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 4px 3px 8px; }
.cbchrome-devtools-label { display: inline-flex; align-items: center; gap: 8px; min-width: 0; color: var(--cbchrome-more-text); font-size: 13px; line-height: 18px; }
.cbchrome-dock { display: flex; flex: 0 0 auto; gap: 2px; padding: 2px; border-radius: 999px; background: var(--cbchrome-more-ctrl-bg); }
.cbchrome-dock-btn { width: 29px; height: 26px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--cbchrome-more-text); font: inherit; font-size: 11px; cursor: pointer; }
.cbchrome-dock-btn:hover { background: var(--cbchrome-more-ctrl-hover); }
.cbchrome-dock-btn.is-on { background: var(--cbchrome-bg); box-shadow: 0 1px 3px rgba(0,0,0,.14); font-weight: 600; }
.cbchrome-bookmark { box-sizing: border-box; width: calc(100% - 2 * var(--cbchrome-pad, 28px)); min-width: 0; max-height: calc(100% - 2 * var(--cbchrome-pad, 28px)); overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 16px; }
.cbchrome-bookmark > * { flex-shrink: 0; }
.cbchrome-bookmark .cbchrome-input { height: 32px; min-height: 32px; }
.cbchrome-bookmark .cbchrome-url-input { margin: 0; width: 100%; text-overflow: clip; }
.cbchrome-bookmark .cbchrome-actions { justify-content: space-between; margin: 0; padding: 12px 0 0; }
.cbchrome-bookmark-content { display: grid; grid-template-columns: 72px minmax(0, 1fr); align-items: start; gap: 12px; min-width: 0; }
.cbchrome-bookmark-content > .cbchrome-site-icon { width: 72px; height: 72px; border-radius: 10px; }
.cbchrome-bookmark-fields { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.cbchrome-bookmark-status { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; color: var(--cbchrome-muted); font-size: 11px; line-height: 14px; }
.cbchrome-site-icon { position: relative; flex: 0 0 48px; width: 48px; height: 48px; border-radius: 10px; overflow: hidden; display: inline-flex; align-items: center; justify-content: center; background: var(--cbchrome-hover); color: var(--cbchrome-muted); font-size: 22px; font-weight: 600; }
.cbchrome-site-icon img { position: absolute; width: 100%; height: 100%; object-fit: cover; }
.cbchrome-bookmark-row .cbchrome-site-icon { flex: 0 0 28px; width: 28px; height: 28px; border-radius: 7px; font-size: 12px; font-weight: 600; background: var(--cbchrome-list-icon-bg); color: var(--cbchrome-muted); box-shadow: inset 0 0 0 1px var(--cbchrome-list-icon-ring); }
.cbchrome-bookmark-row .cbchrome-site-icon img { max-width: 100%; max-height: 100%; }
.cbchrome-folder-icon { box-sizing: border-box; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); grid-template-rows: repeat(3, minmax(0, 1fr)); gap: 1px; width: 48px; height: 48px; flex: 0 0 48px; padding: 3px; border-radius: 10px; overflow: hidden; background: var(--cbchrome-hover-strong); }
.cbchrome-bookmark-row .cbchrome-folder-icon { width: 28px; height: 28px; flex: 0 0 28px; padding: 2px; gap: 1px; border-radius: 7px; background: var(--cbchrome-list-icon-bg); box-shadow: inset 0 0 0 1px var(--cbchrome-list-icon-ring); }
.cbchrome-folder-cell { display: grid; place-items: center; overflow: hidden; min-width: 0; background: var(--cbchrome-bg-muted); border-radius: 1px; font-size: 8px; }
.cbchrome-bookmark-row .cbchrome-folder-cell { font-size: 6px; background: var(--cbchrome-list-surface-subtle); }
.cbchrome-folder-icon .cbchrome-site-icon { width: 100%; height: 100%; min-width: 0; border-radius: 0; font-size: 8px; box-shadow: none; background: transparent; }
.cbchrome-bookmark-row .cbchrome-folder-icon .cbchrome-site-icon { flex: 0 0 auto; width: 100%; height: 100%; font-size: 6px; }
.cbchrome-folder-icon .cbchrome-site-icon img { width: 100% !important; height: 100% !important; object-fit: cover !important; }
.cbchrome-folder-picker { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.cbchrome-folder-picker select { flex: 1; min-width: 0; }
.cbchrome-folder-form { display: flex; gap: 6px; align-items: center; margin: 0 10px 8px; padding: 6px; border-radius: 8px; background: var(--cbchrome-list-surface-subtle); border: 1px solid var(--cbchrome-more-border); min-width: 0; box-sizing: border-box; }
.cbchrome-folder-form .cbchrome-action { height: 28px; padding: 0 10px; border-radius: 6px; font-size: 12px; flex-shrink: 0; background: var(--cbchrome-list-input-bg); border-color: var(--cbchrome-more-border); color: var(--cbchrome-more-text); }
.cbchrome-folder-form .cbchrome-action:hover:not(:disabled) { background: var(--cbchrome-more-hover); }
.cbchrome-folder-form .cbchrome-action.primary { background: var(--cbchrome-list-primary-bg); border-color: var(--cbchrome-list-primary-bg); color: var(--cbchrome-list-primary-text); font-weight: 600; }
.cbchrome-folder-form .cbchrome-action.primary:hover:not(:disabled) { opacity: .88; background: var(--cbchrome-list-primary-bg); }
.cbchrome-breadcrumb { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 10px 8px 12px; min-height: 40px; min-width: 0; box-sizing: border-box; }
.cbchrome-breadcrumb-main { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.cbchrome-list-title-icon { width: 14px; height: 14px; flex: 0 0 14px; color: var(--cbchrome-muted); display: block; }
.cbchrome-list-title { font-size: 13px; font-weight: 600; line-height: 18px; color: var(--cbchrome-more-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-list-count { flex: 0 0 auto; padding: 1px 6px; border-radius: 999px; background: var(--cbchrome-list-badge-bg); color: var(--cbchrome-muted); font-size: 11px; line-height: 15px; font-variant-numeric: tabular-nums; }
.cbchrome-list-head-btn { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--cbchrome-muted); font: inherit; font-size: 12px; line-height: 1; cursor: pointer; transition: background-color .12s ease, color .12s ease; }
.cbchrome-list-head-btn:hover { background: var(--cbchrome-more-hover); color: var(--cbchrome-more-text); }
.cbchrome-list-back { margin-left: -4px; padding-left: 5px; padding-right: 7px; }
.cbchrome-search-wrap { position: relative; display: flex; align-items: center; margin: 0 10px 8px; flex: 0 0 auto; }
.cbchrome-search-icon { position: absolute; left: 10px; width: 13px; height: 13px; color: var(--cbchrome-muted); pointer-events: none; z-index: 1; }
.cbchrome-search-clear { position: absolute; right: 5px; width: 20px; height: 20px; border: 0; border-radius: 999px; padding: 0; display: inline-flex; align-items: center; justify-content: center; background: transparent; color: var(--cbchrome-muted); cursor: pointer; z-index: 1; }
.cbchrome-search-clear:hover { background: var(--cbchrome-more-hover); color: var(--cbchrome-more-text); }
.cbchrome-bookmark-open { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; padding: 0; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.cbchrome-title { height: 28px; display: flex; align-items: center; padding: 0 10px; font-size: 12px; font-weight: 600; }
.cbchrome-input { box-sizing: border-box; width: 100%; min-width: 0; height: 30px; border: 1px solid transparent; border-radius: 8px; padding: 0 10px; color: var(--cbchrome-text); background: var(--cbchrome-bg-muted); font: inherit; font-size: 12px; outline: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: ltr; }
.cbchrome-input::placeholder { color: var(--cbchrome-muted); }
.cbchrome-input:focus { background: var(--cbchrome-bg); border-color: var(--cbchrome-border-strong); }
.cbchrome-url { margin: 6px 10px 0; color: var(--cbchrome-muted); font-size: 11px; line-height: 1.35; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 8px; padding: 6px 4px 0; border-top: 1px solid var(--cbchrome-border); }
/* Settings section's compact corners/type, product monochrome primary. */
.cbchrome-action { height: 32px; border: 1px solid var(--cbchrome-border); border-radius: 8px; padding: 0 12px; cursor: pointer; color: var(--cbchrome-text); background: var(--cbchrome-bg-muted); font: inherit; font-size: 12px; }
.cbchrome-action:hover:not(:disabled) { background: var(--cbchrome-hover-strong); }
.cbchrome-action.primary { font-weight: 600; background: var(--cbchrome-primary-bg); border-color: var(--cbchrome-primary-bg); color: var(--cbchrome-primary-text); }
.cbchrome-action.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--cbchrome-primary-bg) 88%, var(--cbchrome-primary-text)); }
.cbchrome-action:disabled { opacity: .45; cursor: default; }
.cbchrome-action.danger { color: var(--cbchrome-text); margin-right: auto; border-color: transparent; background: var(--cbchrome-bg-muted); }
.cbchrome-action.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--cbchrome-bg-muted) 90%, var(--cbchrome-text)); }
.cbchrome-action.cancel { margin-right: auto; background: transparent; color: var(--cbchrome-text); border-color: var(--cbchrome-border-strong); }
.cbchrome-action.cancel:hover:not(:disabled) { background: var(--cbchrome-hover); }
.cbchrome-error { margin: 0 12px 6px; color: var(--cbchrome-danger); font-size: 11px; line-height: 1.4; }
.cbchrome-list {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: calc(100% - 2 * var(--cbchrome-pad, 28px));
  height: calc(100% - 2 * var(--cbchrome-pad, 28px));
  min-width: 0;
  padding: 0;
  border-radius: 10px;
  background: var(--cbchrome-more-bg);
  color: var(--cbchrome-more-text);
  border: 1px solid var(--cbchrome-more-border);
  box-shadow: var(--cbchrome-list-shadow);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  overflow: hidden;
}
.cbchrome-list > .cbchrome-input { flex: 0 0 auto; }
.cbchrome-list .cbchrome-folder-form .cbchrome-input { flex: 1 1 0; min-width: 0; width: auto; height: 28px; padding: 0 8px; border-radius: 6px; background: var(--cbchrome-list-input-bg); color: var(--cbchrome-more-text); }
.cbchrome-list .cbchrome-folder-form .cbchrome-input:focus { background: var(--cbchrome-list-input-focus-bg); border-color: var(--cbchrome-list-input-focus-border); }
.cbchrome-list .cbchrome-input.cbchrome-search-input { width: 100%; height: 30px; padding: 0 28px 0 30px; border-radius: 7px; background: var(--cbchrome-list-input-bg); border: 1px solid transparent; color: var(--cbchrome-more-text); font-size: 12px; }
.cbchrome-list .cbchrome-input.cbchrome-search-input:focus { background: var(--cbchrome-list-input-focus-bg); border-color: var(--cbchrome-list-input-focus-border); }
.cbchrome-list-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 6px 6px 8px;
  border-top: 1px solid var(--cbchrome-more-sep);
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
.cbchrome-list-scroll:hover { scrollbar-color: var(--cbchrome-scroll-thumb) transparent; }
.cbchrome-list-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
.cbchrome-list-scroll::-webkit-scrollbar-track { background: transparent; }
.cbchrome-list-scroll::-webkit-scrollbar-thumb {
  background: var(--cbchrome-scroll-thumb);
  border-radius: 999px;
  border: 1px solid transparent;
  background-clip: content-box;
}
.cbchrome-list-scroll::-webkit-scrollbar-thumb:hover {
  background: var(--cbchrome-scroll-thumb-hover);
  background-clip: content-box;
}
.cbchrome-list-empty {
  min-height: 180px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px 16px;
  text-align: center;
  color: var(--cbchrome-muted);
}
.cbchrome-list-empty-icon { width: 20px; height: 20px; opacity: .55; }
.cbchrome-list-empty-title { font-size: 13px; font-weight: 500; color: var(--cbchrome-more-text); opacity: .78; line-height: 18px; }
.cbchrome-list-empty-hint { font-size: 11px; color: var(--cbchrome-muted); line-height: 16px; }
.cbchrome-bookmark-row { position: relative; box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 44px; border: 0; border-radius: 7px; padding: 6px 6px 6px 8px; background: transparent; color: inherit; text-align: left; cursor: pointer; transition: background-color .1s ease; }
.cbchrome-bookmark-row:hover, .cbchrome-bookmark-row:focus-within { background: var(--cbchrome-more-hover); }
.cbchrome-bookmark-copy { min-width: 0; flex: 1; }
.cbchrome-bookmark-name, .cbchrome-bookmark-url { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-bookmark-name { font-size: 13px; font-weight: 500; line-height: 18px; color: var(--cbchrome-more-text); }
.cbchrome-bookmark-url { color: var(--cbchrome-muted); font-size: 11px; line-height: 15px; margin-top: 1px; }
.cbchrome-row-actions { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 2px; }
.cbchrome-folder-chevron { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); width: 14px; height: 14px; color: var(--cbchrome-muted); opacity: .65; pointer-events: none; transition: opacity .12s ease; }
.cbchrome-bookmark-row:hover .cbchrome-folder-chevron, .cbchrome-bookmark-row:focus-within .cbchrome-folder-chevron { opacity: 0; }
.cbchrome-delete {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--cbchrome-muted);
  cursor: pointer;
  width: 24px;
  height: 24px;
  padding: 0;
  opacity: 0;
  transition: opacity .12s ease, background-color .12s ease, color .12s ease;
}
.cbchrome-bookmark-row:hover .cbchrome-delete,
.cbchrome-bookmark-row:focus-within .cbchrome-delete { opacity: 1; }
.cbchrome-delete:hover { background: var(--cbchrome-more-hover); color: var(--cbchrome-more-text); }
.cbchrome-delete--danger:hover { background: var(--cbchrome-danger-hover); color: var(--cbchrome-danger); }
/* 代理情景：一行一个，当前那条打勾。表由主进程随 present 下发（真源在 main/cobrowserProxy.js）。 */
.cbchrome-proxy { display: flex; align-items: center; gap: 8px; width: 100%; height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--cbchrome-text); font-size: 12px; text-align: left; cursor: pointer; }
.cbchrome-proxy:hover { background: var(--cbchrome-hover); }
.cbchrome-proxy .dot { width: 8px; height: 8px; border-radius: 999px; background: #c4c4c4; flex: 0 0 auto; }
.cbchrome-proxy.is-on { font-weight: 600; }
.cbchrome-proxy.is-on .dot { background: #1a73e8; }
.cbchrome-proxy .grow { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-proxy .kind { color: var(--cbchrome-muted); font-size: 11px; }
.cbchrome-domain-choice { min-width: 0; display: flex; align-items: center; gap: 8px; padding: 6px 12px; }
.cbchrome-domain-choice span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-domain-choice select { flex: 0 1 auto; min-width: 0; max-width: 118px; border: 0; border-radius: 6px; padding: 5px; color: inherit; background: var(--cbchrome-bg-muted); }
.cbchrome-proxy-alert { margin: 4px 6px; padding: 8px 10px; border-radius: 8px; background: rgba(180, 35, 24, 0.1); color: #b42318; font-size: 11px; line-height: 1.45; }
.cbchrome-proxy-alert button { margin-top: 6px; padding: 4px 8px; border: 1px solid rgba(180, 35, 24, 0.35); border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
@media (prefers-color-scheme: dark) { .cbchrome-proxy-alert { background: rgba(242, 139, 130, 0.14); color: #f28b82; } }
.cbchrome-proxy-failures { width: calc(100% - 56px); padding: 16px; display: flex; flex-direction: column; gap: 12px; max-height: calc(100vh - 56px); box-sizing: border-box; overflow: auto; }
.cbchrome-proxy-failures h3 { margin: 0; font-size: 15px; }
.cbchrome-proxy-failures p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--cbchrome-muted); }
.cbchrome-failure-list { overflow: auto; max-height: 220px; flex-shrink: 1; min-height: 32px; }
.cbchrome-failure-list label { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 3px 0; }
.cbchrome-failure-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cbchrome-failure-pattern { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-failure-detail { font-size: 11px; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cbchrome-failure-list small { color: var(--cbchrome-muted); white-space: nowrap; }
.cbchrome-failure-action { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.cbchrome-failure-action select { min-width: 0; max-width: 100%; border: 0; padding: 6px; border-radius: 6px; color: inherit; background: var(--cbchrome-bg-muted); }
.cbchrome-failure-actions { display: flex; justify-content: flex-end; gap: 8px; flex-shrink: 0; }
.cbchrome-failure-actions button { border: 0; border-radius: 6px; padding: 7px 12px; font: inherit; color: inherit; background: var(--cbchrome-bg-muted); cursor: pointer; }
.cbchrome-failure-actions button:hover { filter: brightness(.94); }
.cbchrome-failure-actions button:disabled { opacity: .5; cursor: default; }
.cbchrome-failure-actions .is-primary { background: var(--cbchrome-primary-bg); color: var(--cbchrome-primary-text); }
/* 代理弹层（proxy 下拉 & proxyFailures）：对齐设置菜单与收藏夹的共享弹层表面色/边框/阴影/圆角 */
.cbchrome-menu--proxy,
.cbchrome-proxy-failures {
  border-radius: 8px;
  background: var(--cbchrome-popover-bg);
  color: var(--cbchrome-popover-text);
  border: 1px solid var(--cbchrome-popover-border);
  box-shadow: var(--cbchrome-popover-shadow);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
}
.cbchrome-menu--proxy .cbchrome-proxy,
.cbchrome-menu--proxy .cbchrome-item { color: var(--cbchrome-popover-text); }
.cbchrome-menu--proxy .cbchrome-proxy:hover,
.cbchrome-menu--proxy .cbchrome-item:hover:not(:disabled) { background: var(--cbchrome-popover-hover); }
.cbchrome-menu--proxy .cbchrome-sep { background: var(--cbchrome-popover-sep); }
.cbchrome-menu--proxy .cbchrome-domain-choice select { background: var(--cbchrome-popover-ctrl-bg); }
.cbchrome-proxy-failures .cbchrome-failure-action select,
.cbchrome-proxy-failures .cbchrome-failure-actions button { background: var(--cbchrome-popover-ctrl-bg); }
.cbchrome-proxy-failures .cbchrome-failure-actions .is-primary { background: var(--cbchrome-popover-primary-bg); color: var(--cbchrome-popover-primary-text); }
@media (prefers-color-scheme: dark) {
  :root {
    --cbchrome-bg: #1e1e1e;
    --cbchrome-bg-muted: #2a2a2a;
    --cbchrome-primary-bg: #3a3a3a;
    --cbchrome-primary-text: #ededed;
    --cbchrome-text: #ededed;
    --cbchrome-muted: #a3a3a3;
    --cbchrome-danger: #f28b82;
    --cbchrome-subtle: #8a8a8a;
    --cbchrome-border: rgba(255,255,255,.12);
    --cbchrome-border-strong: #4a4a4a;
    --cbchrome-hover: rgba(255,255,255,.10);
    --cbchrome-hover-strong: rgba(255,255,255,.10);
    --cbchrome-popover-bg: #2f2f2f;
    --cbchrome-popover-text: rgba(255,255,255,.88);
    --cbchrome-popover-border: rgba(255,255,255,.12);
    --cbchrome-popover-shadow: 0 6px 20px rgba(0,0,0,.35);
    --cbchrome-popover-hover: rgba(255,255,255,.08);
    --cbchrome-popover-sep: #3e3e3e;
    --cbchrome-popover-ctrl-bg: rgba(255,255,255,.08);
    --cbchrome-popover-ctrl-hover: rgba(255,255,255,.14);
    --cbchrome-popover-primary-bg: #ededed;
    --cbchrome-popover-primary-text: #171717;
    --cbchrome-more-bg: var(--cbchrome-popover-bg);
    --cbchrome-more-text: var(--cbchrome-popover-text);
    --cbchrome-more-border: var(--cbchrome-popover-border);
    --cbchrome-more-shadow: var(--cbchrome-popover-shadow);
    --cbchrome-more-hover: var(--cbchrome-popover-hover);
    --cbchrome-more-sep: var(--cbchrome-popover-sep);
    --cbchrome-more-ctrl-bg: var(--cbchrome-popover-ctrl-bg);
    --cbchrome-more-ctrl-hover: var(--cbchrome-popover-ctrl-hover);
    --cbchrome-list-input-bg: rgba(255,255,255,.06);
    --cbchrome-list-input-focus-bg: rgba(255,255,255,.09);
    --cbchrome-list-input-focus-border: rgba(255,255,255,.24);
    --cbchrome-list-surface-subtle: rgba(255,255,255,.04);
    --cbchrome-list-badge-bg: rgba(255,255,255,.08);
    --cbchrome-list-icon-bg: rgba(255,255,255,.07);
    --cbchrome-list-icon-ring: rgba(255,255,255,.10);
    --cbchrome-list-shadow: 0 12px 32px rgba(0,0,0,.45), 0 2px 8px rgba(0,0,0,.25);
    --cbchrome-scroll-thumb: rgba(255,255,255,.18);
    --cbchrome-scroll-thumb-hover: rgba(255,255,255,.32);
    --cbchrome-list-primary-bg: #ededed;
    --cbchrome-list-primary-text: #171717;
    --cbchrome-danger: #f28b82;
    --cbchrome-danger-hover: rgba(242,139,130,.14);
  }
}
`;

export default function CobrowserChromeRoot() {
  const bridge = typeof window !== "undefined" ? window.cobrowserChrome : null;
  const core = typeof window !== "undefined" ? window.flopsCore : null;

  // present === null：主进程还没告诉我们要渲染什么（或菜单已收起）→ 全透明什么都不画。
  const [present, setPresent] = useState(null);
  const [privateError, setPrivateError] = useState('');
  const mode = present ? present.mode : null;
  const groupKey = present ? present.groupKey || "" : "";
  const hostAuxId = present ? String(present.hostAuxId || "") : "";
  const [zoom, setZoom] = useState(ZOOM_DEFAULT);

  // 订阅主进程推送：present（渲染什么）+ zoom（读数变更）。
  useEffect(() => {
    if (!bridge) return undefined;
    const offPresent = bridge.onPresent?.((data) => {
      setPresent(data || null);
      if (Array.isArray(data?.cachedBookmarks)) {
        setBookmarks((prev) => (prev.length ? prev : data.cachedBookmarks));
      }
      const z = Number(data && data.zoom);
      if (Number.isFinite(z) && z > 0) setZoom(z);
      // 阴影圈的宽度由主进程说了算（它同时决定 view 的 bounds），这里只负责按它内缩。
      const pad = Number(data && data.shadowPad);
      if (Number.isFinite(pad) && pad >= 0) {
        try {
          document.documentElement.style.setProperty("--cbchrome-pad", `${pad}px`);
        } catch (_e) {}
      }
    });
    const offZoom = bridge.onZoom?.((data) => {
      const z = Number(data && data.zoom);
      if (Number.isFinite(z) && z > 0) setZoom(z);
    });
    void bridge.ready?.();
    return () => {
      try {
        offPresent && offPresent();
      } catch (_e) {}
      try {
        offZoom && offZoom();
      } catch (_e) {}
    };
  }, [bridge]);

  const dismiss = useCallback(() => {
    try {
      bridge?.dismiss?.();
    } catch (_e) {}
  }, [bridge]);

  // menu 模式：Esc 关闭 + 窗口失焦关闭（点回网页由主进程 page-focus 兜底，这里补齐「点到别处
  // 让 chrome view 失焦」）。settings 模式不在这里管：CobrowserSettingsModal 自带 Esc / 点暗底关闭，
  // 且它该常驻到用户显式关闭，不能因失焦（点了 textarea 之外）就消失。
  useEffect(() => {
    if (!["menu", "proxy", "proxyFailures", "bookmark", "bookmarks"].includes(mode)) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) dismiss();
    };
    const onBlur = () => dismiss();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [mode, dismiss]);

  const applyZoom = useCallback(
    async (next) => {
      if (!Number.isFinite(Number(next))) return;
      const z = normalizeZoom(next);
      setZoom(z); // 乐观更新读数
      try {
        const res = hostAuxId
          ? await core?.browser?.command?.("view.setZoom", { zoom: z, hostAuxId }, groupKey)
          : await core?.browser?.setZoom?.(z, groupKey);
        const applied = Number(res && res.result && res.result.zoom);
        if (Number.isFinite(applied) && applied > 0) setZoom(applied);
      } catch (_e) {}
    },
    [core, groupKey, hostAuxId],
  );

  const stepZoom = useCallback(
    (dir) => {
      applyZoom(nextZoom(zoom, dir));
    },
    [zoom, applyZoom],
  );

  const [menuNotice, setMenuNotice] = useState("");
  useEffect(() => {
    if (!present) setMenuNotice("");
  }, [present, mode]);

  const openManagementTab = useCallback((kind, options = {}) => {
    const opts = typeof options === "string" ? { origin: options } : (options || {});
    const subpage = typeof opts.subpage === "string" ? opts.subpage : "";
    const origin = typeof opts.origin === "string" ? opts.origin : "";
    if (bridge?.openTab) {
      setMenuNotice("");
      void Promise.resolve()
        .then(() => bridge.openTab({
          kind,
          ...(kind === "settings" ? { subpage } : {}),
          ...(kind === "data" || (kind === "settings" && subpage === "data") ? { origin } : {}),
        }))
        .then((res) => {
          if (res && res.ok === false) {
            setMenuNotice(res.userMessage || (res.error ? `无法打开管理页：${res.error}` : "无法打开管理页"));
          }
        })
        .catch((err) => {
          console.error("[CobrowserChromeRoot] openTab error:", err);
          setMenuNotice(`打开管理页失败：${err?.message || "未知错误"}`);
        });
      return;
    }
    if (kind === "settings") {
      if (subpage === "data") bridge?.setMode?.(origin ? "site" : "data");
      else if (subpage === "history") bridge?.setMode?.("history");
      else if (subpage === "permissions") bridge?.setMode?.("permissions");
      else bridge?.setMode?.("settings", subpage);
    } else if (kind === "data") bridge?.setMode?.(origin ? "site" : "data");
    else if (kind === "history") bridge?.setMode?.("history");
    else if (kind === "permissions") bridge?.setMode?.("permissions");
  }, [bridge]);

  const openSettings = useCallback((page = "") => {
    const subpage = typeof page === "string" ? page : "";
    openManagementTab("settings", { subpage });
  }, [openManagementTab]);

  // 代理状态（随 present 下发）：一台服务器 + 三种模式。切模式即刻生效于整条 persist:flopsbrowser
  // 分区；已打开的页面要刷新才会走新线路 —— 与 Chrome 换代理同理，所以切完顺手收起菜单。
  const proxy = (present && present.proxy) || { mode: "direct", manualSource: null, effectiveAuto: null };
  const pickProxyMode = useCallback(
    (m) => {
      try {
        bridge?.setProxyMode?.(m);
      } catch (_e) {}
      dismiss();
    },
    [bridge, dismiss],
  );
  const pickManualProxySource = useCallback(async (sourceId) => {
    try {
      await bridge?.setManualProxySource?.(sourceId);
    } catch (_e) {}
  }, [bridge]);
  const pickCurrentDomain = useCallback(async (action) => {
    const row = present?.activeProxyDomain;
    if (!row) return;
    try {
      await bridge?.addProxyConditions?.({ source: 'current', domains: [row.domain], action });
    } catch (_e) {}
  }, [bridge, present?.activeProxyDomain]);
  const proxyFailureMenuLabel = failureEntryLabel(proxy.failures || []);
  const effectiveAuto = proxy.effectiveAuto || { kind: "online_none", readonly: false, sources: [], rules: [] };
  const activeOnline = proxy.online?.active || { status: "none" };
  const manualSource = proxy.manualSource || null;
  const proxyKindLabel =
    effectiveAuto.kind === "online_active"
      ? manualSource
        ? `${manualSource.name} · ${manualSource.host}:${manualSource.port}`
        : "方案无代理来源"
      : effectiveAuto.kind === "online_revoked"
        ? "方案已失效"
        : effectiveAuto.kind === "online_approval_required"
          ? "地址待确认"
          : effectiveAuto.kind === "online_offline"
            ? "未登录"
            : effectiveAuto.kind === "online_error"
              ? "同步失败"
              : "未激活方案";
  const autoKindLabel =
    effectiveAuto.kind === "online_active"
      ? `${effectiveAuto.readonly ? "共享:" : ""}${effectiveAuto.name}`
      : effectiveAuto.kind === "online_revoked"
        ? "方案已失效"
        : effectiveAuto.kind === "online_approval_required"
          ? "地址待确认"
          : effectiveAuto.kind === "online_offline"
            ? "未登录"
            : effectiveAuto.kind === "online_error"
              ? "同步失败"
              : "未激活方案";
  const PROXY_MODES = [
    { id: "direct", label: "直接连接", kind: "" },
    { id: "proxy", label: "代理", kind: proxyKindLabel },
    { id: "auto", label: "自动切换", kind: autoKindLabel },
  ];
  const proxyAlertMessage =
    effectiveAuto.kind === "online_revoked"
      ? activeOnline.status === "deleted"
        ? "已激活的共享方案已被所有者删除，已停用旧缓存且未切直连。"
        : "已激活的共享方案口令已被撤销，已停用旧缓存且未切直连。"
      : effectiveAuto.kind === "online_approval_required"
        ? "共享方案的实际代理地址已变更，未经确认不会使用新地址（未切直连）。"
        : proxy.mode !== "direct" && effectiveAuto.kind === "online_offline"
          ? "当前未登录或连接中断，暂无可用方案（未切直连）。"
          : proxy.mode !== "direct" && effectiveAuto.kind === "online_error"
            ? "代理方案同步失败，当前暂停转发（未切直连）。"
            : proxy.mode !== "direct" && effectiveAuto.kind === "online_none"
              ? "尚未激活代理方案，当前不会暗中直连或自动创建方案。"
              : "";

  const zoomAtMin = zoom <= ZOOM_LADDER[0] + 1e-6;
  const zoomAtMax = zoom >= ZOOM_LADDER[ZOOM_LADDER.length - 1] - 1e-6;
  const pct = useMemo(() => `${Math.round(zoom * 100)}%`, [zoom]);
  const devtools = present?.devtools || { open: false, dock: "right" };
  const setDevtoolsDock = useCallback(async (dock) => {
    try {
      await bridge?.setDevtoolsDock?.(dock);
    } catch (_e) {}
    if (dock === "close") dismiss();
  }, [bridge, dismiss]);

  const [bookmarks, setBookmarks] = useState([]);
  const [bookmarkLoading, setBookmarkLoading] = useState(false);
  const [bookmarkMessage, setBookmarkMessage] = useState("");
  const [bookmarkTitle, setBookmarkTitle] = useState("");
  const [bookmarkUrl, setBookmarkUrl] = useState("");
  const [bookmarkIcon, setBookmarkIcon] = useState(null);
  const [bookmarkQuery, setBookmarkQuery] = useState("");
  const [bookmarkFolder, setBookmarkFolder] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [listFolder, setListFolder] = useState(null);
  const [folderDraft, setFolderDraft] = useState(null);
  const bookmarkTitleRef = useRef(null);
  const bookmarkUrlRef = useRef(null);
  const activePage = (present && present.activePage) || null;
  const currentBookmark = activePage ? bookmarks.find((x) => x.url === activePage.url) : null;

  const loadBookmarks = useCallback(async () => {
    setBookmarkLoading(true);
    try {
      const res = await core?.browser?.command?.("bookmarks.list", {}, groupKey);
      const result = res?.result || res;
      setBookmarks(Array.isArray(result?.bookmarks) ? result.bookmarks : []);
      // Offline cache is a normal read fallback, not content for the editor.
      // Never render backend details (404 bodies, URLs, stack traces, etc.).
      setBookmarkMessage("");
    } catch (_e) { setBookmarkMessage(""); }
    finally { setBookmarkLoading(false); }
  }, [core, groupKey]);

  useEffect(() => {
    if (mode !== "bookmark" && mode !== "bookmarks") return;
    void loadBookmarks();
  }, [mode, loadBookmarks, present?.openRevision]);

  useEffect(() => {
    if (listFolder && !bookmarks.some(x => x.id === listFolder && x.type === 'folder')) setListFolder(null);
  }, [bookmarks, listFolder]);

  // Commit initial controlled input values before the selection-reset frame.
  // Async icon decoding can otherwise let that frame run ahead of React's update.
  useLayoutEffect(() => {
    if (mode !== "bookmark" || !activePage) return;
    setBookmarkTitle(currentBookmark?.title || activePage.title || activePage.url || "");
    setBookmarkUrl(currentBookmark?.url || activePage.url || "");
    setBookmarkFolder(currentBookmark?.parentFolderId || '');
    setNewFolderName('');
    setBookmarkMessage("");
    requestAnimationFrame(() => {
      const titleInput = bookmarkTitleRef.current;
      const urlInput = bookmarkUrlRef.current;
      try { titleInput?.setSelectionRange(0, 0); } catch (_e) {}
      try { urlInput?.setSelectionRange(0, 0); } catch (_e) {}
      if (titleInput) titleInput.scrollLeft = 0;
      if (urlInput) urlInput.scrollLeft = 0;
    });
  }, [mode, activePage?.url, activePage?.title, currentBookmark?.id, currentBookmark?.parentFolderId, present?.openRevision]);

  const saveBookmark = useCallback(async () => {
    if (!activePage?.url) return;
    setBookmarkMessage("");
    const url = normalizeBookmarkUrl(bookmarkUrl);
    if (!url) { setBookmarkMessage("请输入有效的 HTTP/HTTPS 网址"); return; }
    let sameSite = false;
    try { sameSite = new URL(url).origin === new URL(activePage.url).origin; } catch (_) {}
    try {
      let parentFolderId = bookmarkFolder || null;
      if (bookmarkFolder === '__new__') {
        if (!newFolderName.trim()) { setBookmarkMessage('请输入文件夹名称'); return; }
        const reply = await core?.browser?.command?.('bookmarks.upsert', { type: 'folder', name: newFolderName.trim(), parentFolderId: null }, groupKey);
        const folder = reply?.result || reply;
        if (!folder?.ok || !folder.bookmark?.id) { setBookmarkMessage('文件夹未保存，请重试'); return; }
        parentFolderId = folder.bookmark.id;
        setBookmarks(folder.bookmarks || []);
        setBookmarkFolder(parentFolderId);
      }
      const res = await core?.browser?.command?.("bookmarks.upsert", {
        id: currentBookmark?.id, url, title: bookmarkTitle || url, parentFolderId,
        ...(!sameSite ? { iconUrl: "" } : bookmarkIcon !== null ? { iconUrl: bookmarkIcon } : {}),
      }, groupKey);
      const result = res?.result || res;
      if (!result?.ok) { setBookmarkMessage(result?.status === 404 ? "服务端未提供收藏接口，请更新服务端" : [401, 403].includes(result?.status) ? "登录或权限失效，请重新登录" : ["INVALID_RESPONSE", "TIMEOUT"].includes(result?.code) ? "未能确认保存结果，请刷新后重试" : "未保存，请重试"); return; }
      setBookmarks(result.bookmarks || []);
      dismiss();
    } catch (_e) { setBookmarkMessage("未保存，请重试"); }
  }, [core, groupKey, activePage, currentBookmark, bookmarkTitle, bookmarkUrl, bookmarkIcon, bookmarkFolder, newFolderName, dismiss]);

  const saveFolder = async () => {
    if (!folderDraft?.name.trim()) { setBookmarkMessage('请输入文件夹名称'); return; }
    try {
      const reply = await core?.browser?.command?.('bookmarks.upsert', { type: 'folder', id: folderDraft.id, name: folderDraft.name.trim(), ...(folderDraft.id ? {} : { parentFolderId: null }) }, groupKey);
      const result = reply?.result || reply;
      if (!result?.ok) { setBookmarkMessage('文件夹未保存，请重试'); return; }
      setBookmarks(result.bookmarks || []); setFolderDraft(null); setBookmarkMessage('');
    } catch (_) { setBookmarkMessage('文件夹未保存，请重试'); }
  };

  const deleteBookmark = useCallback(async (item, closeAfter = false) => {
    if (!item) return;
    try {
      const res = await core?.browser?.command?.("bookmarks.delete", { id: item.id }, groupKey);
      const result = res?.result || res;
      if (!result?.ok) { setBookmarkMessage("未删除，请重试"); return; }
      setBookmarks(result.bookmarks || []);
      if (closeAfter) dismiss();
    } catch (_e) { setBookmarkMessage("未删除，请重试"); }
  }, [core, groupKey, dismiss]);

  const removeCurrentBookmark = useCallback(() => {
    if (currentBookmark) return deleteBookmark(currentBookmark, true);
    // Unsaved drafts have no server record: discard immediately, without a request.
    dismiss();
  }, [currentBookmark, deleteBookmark, dismiss]);

  const filteredBookmarks = useMemo(() => {
    const q = bookmarkQuery.trim().toLocaleLowerCase();
    const items = bookmarks.filter(x => (x.parentFolderId || null) === listFolder);
    if (!q) return items;
    return items.filter((x) => `${x.name || x.title || ""}\n${x.url || ""}`.toLocaleLowerCase().includes(q));
  }, [bookmarks, bookmarkQuery, listFolder]);

  // All hooks MUST stay above any early return so mode transitions (null -> menu -> proxy -> ...)
  // never violate React's Rules of Hooks.
  const activeHttpOrigin = useMemo(() => {
    try {
      const u = new URL(activePage?.url || "");
      return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.origin : "";
    } catch {
      return "";
    }
  }, [activePage?.url]);

  const styleTag = <style>{CSS}</style>;

  if (!present) return styleTag;

  if (mode === 'permissions') return <>{styleTag}<CobrowserPermissionsPanel bridge={bridge} onClose={dismiss} /></>;
  if (mode === 'history') return <>{styleTag}<CobrowserHistoryPanel bridge={bridge} onClose={dismiss} /></>;
  if (mode === 'data' || mode === 'site') {
    let currentOrigin = '';
    try { if (mode === 'site') currentOrigin = new URL(present?.activePage?.url).origin; } catch {}
    return <>{styleTag}<CobrowserDataPanel key={`${mode}:${present?.openRevision}`} bridge={bridge} currentOrigin={currentOrigin} onClose={dismiss} /></>;
  }
  if (mode === "settings") {
    // 复用外壳同款设置弹窗（零改动）：暗底只覆盖浏览器视口——本 view 已是整块视口尺寸。
    return (
      <>
        {styleTag}
        <CobrowserSettingsModal onClose={dismiss} initialPage={(present && present.settingsPage) || ""} />
      </>
    );
  }

  if (mode === "bookmark") {
    return <>{styleTag}<div className="cbchrome-pad" onMouseDown={dismiss} /><div className="cbchrome-menu cbchrome-bookmark" role="dialog" aria-label="收藏">
      <div className="cbchrome-bookmark-content">
        <BookmarkIcon key={activePage?.url} url={activePage?.url} iconUrl={currentBookmark?.iconUrl} candidates={activePage?.iconCandidates} onResolved={setBookmarkIcon} />
        <div className="cbchrome-bookmark-fields">
          <input ref={bookmarkTitleRef} className="cbchrome-input" value={bookmarkTitle} onChange={(e) => setBookmarkTitle(e.target.value)} onBlur={(e) => { e.currentTarget.scrollLeft = 0; }} onKeyDown={(e) => { if (e.key === "Enter") void saveBookmark(); }} placeholder="名称" aria-label="收藏名称" />
          <input ref={bookmarkUrlRef} className="cbchrome-input cbchrome-url-input" value={bookmarkUrl} onChange={(e) => { setBookmarkUrl(e.target.value); setBookmarkMessage(""); }} onFocus={(e) => { e.currentTarget.setSelectionRange(0, 0); e.currentTarget.scrollLeft = 0; }} onBlur={(e) => { e.currentTarget.scrollLeft = 0; }} onKeyDown={(e) => { if (e.key === "Enter") void saveBookmark(); }} spellCheck={false} autoComplete="off" aria-label="网址" placeholder="https://" />
        </div>
      </div>
      <label className="cbchrome-folder-picker">Folder
        <select className="cbchrome-input" aria-label="收藏文件夹" value={bookmarkFolder} onChange={e => setBookmarkFolder(e.target.value)}>
          <option value="">根级</option>
          {bookmarks.filter(x => x.type === 'folder').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
          <option value="__new__">新建文件夹…</option>
        </select>
      </label>
      {bookmarkFolder === '__new__' && <input className="cbchrome-input" aria-label="新文件夹名称" placeholder="文件夹名称" maxLength={256} value={newFolderName} onChange={e => setNewFolderName(e.target.value)} />}
      {bookmarkMessage && <div className="cbchrome-bookmark-status" role="status">{bookmarkMessage}</div>}
      <div className="cbchrome-actions">
        <button className={`cbchrome-action ${currentBookmark ? "danger" : "cancel"}`} type="button" disabled={bookmarkLoading} onClick={() => void removeCurrentBookmark()}>{currentBookmark ? "删除" : "取消"}</button>
        <button className="cbchrome-action primary" type="button" disabled={!activePage?.url || bookmarkLoading} onClick={() => void saveBookmark()}>确认</button>
      </div>
    </div></>;
  }

  if (mode === "bookmarks") {
    const activeFolder = listFolder ? bookmarks.find((x) => x.id === listFolder) || null : null;
    const hasQuery = bookmarkQuery.trim().length > 0;
    return <>{styleTag}<div className="cbchrome-pad" onMouseDown={dismiss} /><div className="cbchrome-menu cbchrome-list" role="dialog" aria-label="收藏夹">
      <div className="cbchrome-breadcrumb">
        <div className="cbchrome-breadcrumb-main">
          {listFolder ? (
            <button type="button" className="cbchrome-list-head-btn cbchrome-list-back" onClick={() => { setListFolder(activeFolder?.parentFolderId || null); setBookmarkQuery(''); setFolderDraft(null); }}>
              <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />
              <span>返回</span>
            </button>
          ) : (
            <LibraryBig size={14} strokeWidth={2} className="cbchrome-list-title-icon" aria-hidden="true" />
          )}
          <span className="cbchrome-list-title" title={activeFolder ? activeFolder.name : '收藏夹'}>{activeFolder ? activeFolder.name : '收藏夹'}</span>
          {!bookmarkLoading && filteredBookmarks.length > 0 ? <span className="cbchrome-list-count">{filteredBookmarks.length}</span> : null}
        </div>
        {!listFolder ? (
          <button type="button" className="cbchrome-list-head-btn" onClick={() => setFolderDraft({ name: '' })}>
            <FolderPlus size={13} strokeWidth={2} aria-hidden="true" />
            <span>新建文件夹</span>
          </button>
        ) : null}
      </div>
      {folderDraft && (
        <div className="cbchrome-folder-form">
          <input
            className="cbchrome-input"
            autoFocus
            aria-label="文件夹名称"
            placeholder={folderDraft.id ? '重命名文件夹' : '文件夹名称'}
            maxLength={256}
            value={folderDraft.name}
            onChange={(e) => setFolderDraft({ ...folderDraft, name: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void saveFolder();
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setFolderDraft(null); }
            }}
          />
          <button type="button" className="cbchrome-action" onClick={() => setFolderDraft(null)}>取消</button>
          <button type="button" className="cbchrome-action primary" onClick={() => void saveFolder()}>确认</button>
        </div>
      )}
      <div className="cbchrome-search-wrap">
        <Search size={13} strokeWidth={2} className="cbchrome-search-icon" aria-hidden="true" />
        <input className="cbchrome-input cbchrome-search-input" autoFocus={!folderDraft} value={bookmarkQuery} onChange={(e) => setBookmarkQuery(e.target.value)} placeholder="搜索标题或网址" />
        {hasQuery ? (
          <button type="button" className="cbchrome-search-clear" aria-label="清空搜索" title="清空搜索" onClick={() => setBookmarkQuery('')}>
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {bookmarkMessage ? <div className="cbchrome-error" role="alert">{bookmarkMessage}</div> : null}
      <div className="cbchrome-list-scroll">
        {bookmarkLoading && !bookmarks.length ? (
          <div className="cbchrome-list-empty" role="status">
            <span className="cbchrome-list-empty-hint">正在加载收藏…</span>
          </div>
        ) : null}
        {!bookmarkLoading && !filteredBookmarks.length ? (
          <div className="cbchrome-list-empty" role="status">
            {hasQuery ? <Search size={20} strokeWidth={1.75} className="cbchrome-list-empty-icon" aria-hidden="true" /> : <LibraryBig size={20} strokeWidth={1.75} className="cbchrome-list-empty-icon" aria-hidden="true" />}
            <span className="cbchrome-list-empty-title">{hasQuery ? '没有匹配的收藏' : (listFolder ? '此文件夹暂无收藏' : '还没有收藏')}</span>
            <span className="cbchrome-list-empty-hint">{hasQuery ? '试试其他关键词或清空搜索' : (listFolder ? '编辑收藏时可移入此文件夹' : '点击地址栏星标即可收藏当前网页')}</span>
          </div>
        ) : null}
        {filteredBookmarks.map((item) => {
          const isFolder = item.type === 'folder';
          const title = item.name || item.title || item.url;
          const subtitle = isFolder ? `${bookmarks.filter(x => x.parentFolderId === item.id).length} 项` : item.url;
          return <div key={item.id} className="cbchrome-bookmark-row" data-id={item.id}>
            <button type="button" className="cbchrome-bookmark-open" title={isFolder ? title : `${title}\n${item.url}`} onClick={() => isFolder ? (setListFolder(item.id), setBookmarkQuery(''), setFolderDraft(null)) : void core?.browser?.command?.("bookmarks.open", { url: item.url, ...(hostAuxId ? { hostAuxId } : {}) }, groupKey)}>
              {isFolder ? <BookmarkFolderIcon folder={item} items={bookmarks} /> : <BookmarkIcon url={item.url} iconUrl={item.iconUrl} />}
              <span className="cbchrome-bookmark-copy"><span className="cbchrome-bookmark-name">{title}</span><span className="cbchrome-bookmark-url">{subtitle}</span></span>
            </button>
            <span className="cbchrome-row-actions">
              {isFolder ? <ChevronRight size={13} strokeWidth={2} className="cbchrome-folder-chevron" aria-hidden="true" /> : null}
              {isFolder && <button type="button" className="cbchrome-delete" aria-label="重命名文件夹" title="重命名" onClick={() => setFolderDraft({ id: item.id, name: item.name })}><Pencil size={13} strokeWidth={2} aria-hidden="true" /></button>}
              <button type="button" className="cbchrome-delete cbchrome-delete--danger" aria-label={isFolder ? '删除文件夹（内容移回根级）' : '删除收藏'} title="删除" onClick={() => void deleteBookmark(item)}><X size={13} strokeWidth={2} aria-hidden="true" /></button>
            </span>
          </div>;
        })}
      </div>
    </div></>;
  }

  if (mode === 'proxyFailures') return <>{styleTag}<div className="cbchrome-pad" onMouseDown={dismiss} /><CobrowserProxyFailures key={`${present?.openRevision}:${proxy.failureTabId}`} proxy={proxy} bridge={bridge} dismiss={dismiss} /></>;

  // proxy 模式：功能区那颗代理按钮的下拉。
  if (mode === "proxy") {
    return (
      <>
        {styleTag}
        <div className="cbchrome-pad" onMouseDown={dismiss} />
        <div className="cbchrome-menu cbchrome-menu--proxy">
          {PROXY_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`cbchrome-proxy${proxy.mode === m.id ? " is-on" : ""}`}
              onClick={() => pickProxyMode(m.id)}
              title={m.kind || m.label}
            >
              <span className="dot" />
              <span className="grow">{m.label}</span>
              <span className="kind">{m.kind}</span>
            </button>
          ))}
          {proxyAlertMessage ? (
            <div className="cbchrome-proxy-alert" role="alert">
              <div>{proxyAlertMessage}</div>
              <button type="button" onClick={() => openSettings("proxy")}>
                {effectiveAuto.kind === "online_approval_required"
                  ? "打开设置确认…"
                  : effectiveAuto.kind === "online_revoked"
                    ? "打开设置恢复…"
                    : "打开设置选择方案…"}
              </button>
            </div>
          ) : null}
          {proxy.mode === "proxy" && effectiveAuto.kind === "online_active" && (effectiveAuto.sources || []).length > 0 ? (
            <label className="cbchrome-domain-choice">
              <span>代理来源</span>
              <select
                aria-label="手动代理来源"
                value={proxy.manualSourceId || manualSource?.id || ""}
                onChange={(e) => {
                  if (e.target.value) void pickManualProxySource(e.target.value);
                }}
              >
                {(effectiveAuto.sources || []).map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </label>
          ) : null}
          {!!proxy.failures?.length && <button className="cbchrome-item" onClick={() => bridge?.setMode?.('proxyFailures')}>{proxyFailureMenuLabel}</button>}
          {proxy.mode === 'auto' && present.activeProxyDomain && effectiveAuto.kind === "online_active" ? (
            effectiveAuto.readonly ? (
              <div className="cbchrome-domain-choice" title="只读共享方案不可修改原规则">
                <span>当前域名: {present.activeProxyDomain.domain}</span>
                <span className="kind">只读共享</span>
              </div>
            ) : (
              <label className="cbchrome-domain-choice">
                <span title={present.activeProxyDomain.domain}>当前域名: {present.activeProxyDomain.domain}</span>
                <select
                  aria-label={`当前域名 ${present.activeProxyDomain.domain}`}
                  value={(effectiveAuto.rules || []).find((r) => r.type === "host" && r.pattern === present.activeProxyDomain.pattern)?.target || ""}
                  onChange={(e) => {
                    if (e.target.value) void pickCurrentDomain(e.target.value);
                  }}
                >
                  <option value="" disabled>选择…</option>
                  <option value="direct">直连</option>
                  {(effectiveAuto.sources || []).map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
            )
          ) : null}
          <div className="cbchrome-sep" />
          <button type="button" className="cbchrome-item" onClick={() => openSettings("proxy")}>
            设置…
          </button>
          {menuNotice ? (
            <div className="cbchrome-note" role="alert" style={{ color: "#b91c1c", padding: "6px 10px", fontSize: 12 }}>
              {menuNotice}
            </div>
          ) : null}
        </div>
      </>
    );
  }

  // menu 模式：标准 Electron DevTools 负责面板与页面连接，这里只提供应用自己的
  // 停靠/独立窗口外壳；调试连接始终使用 Electron 进程内桥。
  return (
    <>
      {styleTag}
      {/* 阴影那一圈也在这条 view 里，落在它上面的点击**到不了网页**（原生 view 整块吃鼠标，
          CSS 的 pointer-events 只管页面内部的分发）。从前这块本属于网页，点它=点菜单外面，
          由网页获焦顺带收起菜单；现在得我们自己收 —— 语义等价。 */}
      <div className="cbchrome-pad" onMouseDown={dismiss} />
      <div className="cbchrome-menu cbchrome-menu--more" role="menu" aria-label="浏览器菜单">
        <div className="cbchrome-row">
          <span className="cbchrome-lbl">
            <ZoomIn size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
            <span className="cbchrome-lbl-text">显示比例</span>
          </span>
          <span className="cbchrome-ctrl">
            <button
              type="button"
              className="cbchrome-btn"
              title="缩小"
              disabled={zoomAtMin}
              onClick={() => stepZoom(-1)}
            >
              −
            </button>
            <button type="button" className="cbchrome-val" title="点击重置为 100%" onClick={() => applyZoom(ZOOM_DEFAULT)}>
              {pct}
            </button>
            <button
              type="button"
              className="cbchrome-btn"
              title="放大"
              disabled={zoomAtMax}
              onClick={() => stepZoom(1)}
            >
              +
            </button>
          </span>
        </div>
        <div className="cbchrome-sep" role="separator" />
        <div className="cbchrome-devtools">
          <span className="cbchrome-devtools-label">
            <Wrench size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
            <span className="cbchrome-item-label">开发者工具</span>
          </span>
          <span className="cbchrome-dock" role="group" aria-label="开发者工具停靠位置">
            {[
              { id: "left", label: "左", title: "停靠到网页左侧" },
              { id: "right", label: "右", title: "停靠到网页右侧" },
              { id: "bottom", label: "下", title: "停靠到网页下方" },
              { id: "undock", label: "窗", title: "在独立窗口中打开" },
            ].map((item) => (
              <button key={item.id} type="button" className={`cbchrome-dock-btn${devtools.open && devtools.dock === item.id ? " is-on" : ""}`}
                aria-pressed={devtools.open && devtools.dock === item.id} title={item.title} onClick={() => void setDevtoolsDock(item.id)}>
                {item.label}
              </button>
            ))}
          </span>
        </div>
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => void setDevtoolsDock(devtools.open ? "close" : devtools.dock || "right")}>
          <X size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">{devtools.open ? "关闭开发者工具" : "打开开发者工具"}</span>
        </button>
        <div className="cbchrome-sep" role="separator" />
        <button type="button" role="menuitem" className="cbchrome-item" disabled={!activeHttpOrigin} title={activeHttpOrigin ? `查看 ${activeHttpOrigin} 的网站数据` : "当前标签页不是普通网站"} onClick={() => openManagementTab('settings', { subpage: 'data', origin: activeHttpOrigin })}>
          <Cookie size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">当前网站数据</span>
        </button>
        <button type="button" role="menuitem" className="cbchrome-item" title={privateError || '在本对话打开仅本机可见的无痕标签组'} onClick={async () => {
          try { const result = await bridge.openPrivate(); setPrivateError(result?.ok ? '' : '无法打开无痕，请重试'); }
          catch { setPrivateError('无法打开无痕，请重试'); }
        }}>
          <VenetianMask size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">{privateError || '新建无痕标签…'}</span>
        </button>
        <div className="cbchrome-sep" role="separator" />
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => openManagementTab('passwords')}>
          <KeyRound size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">密码与通行密钥</span>
        </button>
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => bridge.openPortForward()}>
          <Cable size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">端口转发…</span>
        </button>
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => bridge?.setMode?.('bookmarks')}>
          <LibraryBig size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">收藏夹</span>
        </button>
        <div className="cbchrome-sep" role="separator" />
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => openSettings("")}>
          <Settings size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">设置</span>
        </button>
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => openManagementTab('settings', { subpage: 'data', origin: '' })}>
          <Database size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">浏览数据管理</span>
        </button>
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => openManagementTab('settings', { subpage: 'history' })}>
          <History size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">浏览历史</span>
        </button>
        <button type="button" role="menuitem" className="cbchrome-item" onClick={() => openManagementTab('settings', { subpage: 'permissions' })}>
          <ShieldCheck size={14} strokeWidth={2} className="cbchrome-icon" aria-hidden="true" />
          <span className="cbchrome-item-label">网站权限</span>
        </button>
        {menuNotice ? (
          <div className="cbchrome-note" role="alert" style={{ color: "#b91c1c", padding: "6px 10px", fontSize: 12 }}>
            {menuNotice}
          </div>
        ) : null}
      </div>
    </>
  );
}
