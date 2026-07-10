import React from "react";
import { ListTree } from "lucide-react";
import LeftPaneModeMenu from "./LeftPaneModeMenu.jsx";

/**
 * 左区顶栏「双图标组合」：一个灰底胶囊里并排两个图标。
 *   左：当前模式图标 —— 点击下拉切换模式（LeftPaneModeMenu）
 *   右：目录图标 —— cowriter 下开合内联文档树；plan/code 无树，改为再开一个模式下拉
 *       （用户确认：能点、下拉切模式，跟 wide-tree header 胶囊等价）
 *
 * catalogMode:
 *   'tree' — 右图标开合文档树（需 onToggleTree / treeOpen / treeAriaControls）
 *   'menu' — 右图标也是模式下拉（plan/code 占位无树时）
 */
export default function LeftPaneLeadControls({
  mode,
  onSelectMode,
  catalogMode = "tree",
  onToggleTree = null,
  treeOpen = false,
  treeAriaControls = undefined,
  /** string[]：只显示「当前有打开项」的 mode；空数组时整个 lead controls 不渲染 */
  activeModes,
}) {
  if (Array.isArray(activeModes) && activeModes.length === 0) return null;
  return (
    <div className="cowriter-doc-catalog-in-track cowriter-doc-catalog-in-track--combo">
      <LeftPaneModeMenu mode={mode} onSelectMode={onSelectMode} activeModes={activeModes} />
      <span className="cowriter-doc-lead-divider" aria-hidden />
      {catalogMode === "tree" ? (
        <button
          type="button"
          className="cowriter-doc-catalog-inline-btn"
          onClick={onToggleTree}
          title="文档目录"
          aria-label="打开或关闭 FlowDoc 文档树"
          aria-expanded={treeOpen}
          aria-controls={treeAriaControls}
        >
          <ListTree size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : (
        <LeftPaneModeMenu
          mode={mode}
          onSelectMode={onSelectMode}
          activeModes={activeModes}
          TriggerIcon={ListTree}
          title="切换工作区模式"
          ariaLabel="切换工作区模式（目录位）"
        />
      )}
    </div>
  );
}
