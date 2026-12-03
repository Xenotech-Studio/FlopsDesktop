import React from "react";
import { ListTree } from "lucide-react";
import LeftPaneModeMenu from "./LeftPaneModeMenu.jsx";
import SidebarModeSwitcher from "./SidebarModeSwitcher.jsx";

/**
 * 左区顶栏「双图标组合」：一个灰底胶囊里并排两个图标。
 *   左：当前模式图标 —— 点击下拉切换模式（LeftPaneModeMenu）
 *   右：目录图标 —— cowriter 下开合内联文档树；plan/code 无树，改为再开一个模式下拉
 *       （用户确认：能点、下拉切模式，跟 wide-tree header 胶囊等价）
 *
 * catalogMode:
 *   'tree' — 右图标开合文档树（需 onToggleTree / treeOpen / treeAriaControls）
 *   'menu' — 右图标也是模式下拉（plan/code 占位无树时）
 *
 * switcher（左半边的形态）：
 *   'menu'    — 单图标 + 下拉（默认，兼容保留）
 *   'capsule' — 分段胶囊、可用候选全是 icon（SidebarModeSwitcher labels="none"）。宿主在
 *               「超宽桶任何时候」与「屏幕较窄导致外置目录列隐藏（!cowriterWideTreeActive）」时
 *               用它，与目录列 header 共用同一组 activeModes 筛选的 tabs；而 wide-tree 铺开时
 *               顶栏这一格根本不渲染，胶囊在目录列 header 上。胶囊本身已含全部可用候选，
 *               catalogMode='menu' 那个"再开一个下拉"的右图标就没意义了，一并省掉；
 *               'tree' 的目录开合按钮照旧保留。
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
  switcher = "menu",
}) {
  if (Array.isArray(activeModes) && activeModes.length === 0) return null;
  const capsule = switcher === "capsule";
  return (
    <div
      className={`cowriter-doc-catalog-in-track cowriter-doc-catalog-in-track--combo${
        capsule ? " cowriter-doc-catalog-in-track--capsule" : ""
      }`}
    >
      {capsule ? (
        <SidebarModeSwitcher mode={mode} onSelectMode={onSelectMode} activeModes={activeModes} labels="none" />
      ) : (
        <LeftPaneModeMenu mode={mode} onSelectMode={onSelectMode} activeModes={activeModes} />
      )}
      {capsule && catalogMode !== "tree" ? null : <span className="cowriter-doc-lead-divider" aria-hidden />}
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
      ) : capsule ? null : (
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
