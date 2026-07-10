import React from "react";
import { SIDEBAR_MODES } from "./sidebarModes.js";

/**
 * 左侧工作区模式切换器：文档(Cowriter) | 项目(Coplanner) | 代码(Cocoder)。
 * 灰色轨道 + 选中项白色浮片（与 FlowTask ProjectViewToggle 一致）。
 * 三个 mode 的「打开项」互相独立：切换只翻当前可见 mode，不动其它 mode 的状态。
 *
 * activeModes: string[]，只渲染「当前有打开项」的 mode（如 ["cowriter","coplanner"]）。
 * 传数组时按其过滤 pills；空数组返回 null（无任何可切换的 mode 时整块不渲染）。
 * 不传（undefined）时退化为显示全部三态，保持向后兼容。
 */
export default function SidebarModeSwitcher({ mode, onSelectMode, activeModes }) {
  const modes = Array.isArray(activeModes)
    ? SIDEBAR_MODES.filter((m) => activeModes.includes(m.key))
    : SIDEBAR_MODES;
  if (modes.length === 0) return null;
  return (
    <div className="sidebar-mode-switcher" role="tablist" aria-label="左侧工作区模式">
      {modes.map(({ key, label, Icon }) => {
        const active = mode === key;
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active}
            className={`sidebar-mode-switcher__seg${active ? " sidebar-mode-switcher__seg--active" : ""}`}
            title={label}
            onClick={() => {
              if (!active && typeof onSelectMode === "function") onSelectMode(key);
            }}
          >
            <Icon className="sidebar-mode-switcher__icon" size={13} strokeWidth={2} aria-hidden />
            <span className="sidebar-mode-switcher__label">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
