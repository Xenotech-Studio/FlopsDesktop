import React from "react";
import { SIDEBAR_MODES } from "./sidebarModes.js";
import ModeSwitchIcon from "./ModeSwitchIcon.jsx";

/**
 * 左侧工作区模式切换器：文档(Cowriter) | 项目(Coplanner) | 代码(Cocoder)。
 * 灰色轨道 + 选中项白色浮片（与 FlowTask ProjectViewToggle 一致）。
 * 三个 mode 的「打开项」互相独立：切换只翻当前可见 mode，不动其它 mode 的状态。
 */
export default function SidebarModeSwitcher({ mode, onSelectMode }) {
  return (
    <div className="sidebar-mode-switcher" role="tablist" aria-label="左侧工作区模式">
      {SIDEBAR_MODES.map(({ key, label, Icon }) => {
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
            <ModeSwitchIcon Icon={Icon} className="sidebar-mode-switcher__icon" size={13} strokeWidth={2} />
            <span className="sidebar-mode-switcher__label">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
