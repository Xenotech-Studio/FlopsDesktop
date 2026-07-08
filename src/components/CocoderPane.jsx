import React from "react";
import { X } from "lucide-react";
import SidebarModeSwitcher from "./SidebarModeSwitcher.jsx";

/**
 * Cocoder 左侧工作区（代码工作区）——尚未开发，本步为占位。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar），保证左右分屏几何一致。
 */
export default function CocoderPane({ layoutMode, onSelectLayoutMode, onClosePane, hideModeSwitcher = false }) {
  return (
    <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cocoder" aria-label="代码工作区">
      <div className="cowriter-doc-floating-bar">
        {/* wide-tree 下切换器移到侧栏头部，避免两个切换器并存 */}
        {hideModeSwitcher ? null : (
          <div className="cowriter-doc-mode-switch-slot">
            <SidebarModeSwitcher mode={layoutMode} onSelectMode={onSelectLayoutMode} />
          </div>
        )}
        <div className="cowriter-doc-tabs" aria-hidden="true" />
        <div className="cowriter-doc-close-slot">
          <button
            type="button"
            className="cowriter-doc-pane-close"
            onClick={onClosePane}
            title="收起整个工作区（恢复单列聊天）"
            aria-label="收起工作区"
          >
            <X size={16} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>
      <div className="left-pane-placeholder__body">
        <div className="left-pane-placeholder__card">
          <h3 className="left-pane-placeholder__title">代码工作区</h3>
          <p className="left-pane-placeholder__hint">即将推出</p>
        </div>
      </div>
    </aside>
  );
}
