import React, { useState } from "react";
import { X } from "lucide-react";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";

const COCODER_TREE_PANEL_ID = "cocoder-catalog-tree-panel";

/**
 * Cocoder 左侧工作区（代码工作区）——尚未开发，本步为占位。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar），保证左右分屏几何一致。
 * 目录图标与 cowriter/coplanner 一致：开合内联叠层（此处占位无树，展示「即将推出」），
 * 而非第二个模式下拉。
 */
export default function CocoderPane({
  layoutMode,
  onSelectLayoutMode,
  onClosePane,
  hideModeSwitcher = false,
  /** string[]：只显示「当前有打开项」的 mode，透传给 LeftPaneLeadControls */
  activeLayoutModes = undefined,
}) {
  const [treeOpen, setTreeOpen] = useState(false);
  const showInlineTree = !hideModeSwitcher;
  const panelOpen = showInlineTree && treeOpen;
  return (
    <aside
      className={`cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cocoder${
        panelOpen ? " cowriter-doc-pane--flowdoc-tree-open" : ""
      }`}
      aria-label="代码工作区"
    >
      {showInlineTree ? (
        <>
          <div
            className={`cowriter-flowdoc-tree-backdrop${
              treeOpen ? " cowriter-flowdoc-tree-backdrop--visible" : ""
            }`}
            aria-hidden={!treeOpen}
            onClick={() => setTreeOpen(false)}
          />
          <div
            id={COCODER_TREE_PANEL_ID}
            className={`cowriter-flowdoc-tree-panel${treeOpen ? " cowriter-flowdoc-tree-panel--open" : ""}`}
            role="dialog"
            aria-label="代码目录"
            aria-hidden={!treeOpen}
          >
            <div className="cowriter-flowdoc-tree-panel-header">
              <span className="cowriter-flowdoc-tree-panel-title">代码目录</span>
              <button
                type="button"
                className="cowriter-flowdoc-tree-panel-close"
                onClick={() => setTreeOpen(false)}
                aria-label="关闭代码目录"
                title="关闭"
              >
                <X size={16} strokeWidth={2} aria-hidden />
              </button>
            </div>
            <div className="cowriter-flowdoc-tree-panel-body">
              <p className="cowriter-flowdoc-tree-hint">即将推出</p>
            </div>
          </div>
        </>
      ) : null}
      <div className="cowriter-doc-floating-bar">
        <div className="cowriter-doc-tabs">
          {/* wide-tree 下侧栏 header 已有切换器，这里隐藏双图标组合，避免并存 */}
          {hideModeSwitcher ? null : (
            <div className="cowriter-doc-tabs-scroll">
              <div className="cowriter-doc-tabs-track">
                <LeftPaneLeadControls
                  mode={layoutMode}
                  onSelectMode={onSelectLayoutMode}
                  activeModes={activeLayoutModes}
                  catalogMode="tree"
                  onToggleTree={() => setTreeOpen((v) => !v)}
                  treeOpen={treeOpen}
                  treeAriaControls={COCODER_TREE_PANEL_ID}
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
          <h3 className="left-pane-placeholder__title">代码工作区</h3>
          <p className="left-pane-placeholder__hint">即将推出</p>
        </div>
      </div>
    </aside>
  );
}
