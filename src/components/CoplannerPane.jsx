import React from "react";
import { X } from "lucide-react";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";

/**
 * Coplanner 左侧工作区（FlowTask 项目画布）——本步先做占位，画布接入见后续。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar），保证左右分屏几何一致。
 */
export default function CoplannerPane({ layoutMode, onSelectLayoutMode, onClosePane, projectId = null, hideModeSwitcher = false }) {
  return (
    <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--coplanner" aria-label="项目工作区">
      <div className="cowriter-doc-floating-bar">
        <div className="cowriter-doc-tabs">
          {/* wide-tree 下侧栏 header 已有切换器，这里隐藏双图标组合，避免并存 */}
          {hideModeSwitcher ? null : (
            <div className="cowriter-doc-tabs-scroll">
              <div className="cowriter-doc-tabs-track">
                <LeftPaneLeadControls
                  mode={layoutMode}
                  onSelectMode={onSelectLayoutMode}
                  catalogMode="menu"
                />
              </div>
            </div>
          )}
        </div>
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
          <h3 className="left-pane-placeholder__title">项目工作区</h3>
          <p className="left-pane-placeholder__hint">即将推出</p>
          {projectId ? (
            <p className="left-pane-placeholder__meta">项目 {String(projectId)}</p>
          ) : null}
        </div>
      </div>
    </aside>
  );
}
