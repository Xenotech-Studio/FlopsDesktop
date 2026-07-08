import React from "react";
import { Code2, FileText, Workflow } from "lucide-react";

/**
 * 左侧工作区模式切换器：文档(Cowriter) | 项目(Coplanner) | 代码(Cocoder)。
 * 灰色轨道 + 选中项白色浮片（与 FlowTask ProjectViewToggle 一致）。
 * 三个 mode 的「打开项」互相独立：切换只翻当前可见 mode，不动其它 mode 的状态。
 */
const SIDEBAR_MODES = [
  { key: "cowriter", label: "文档", Icon: FileText },
  { key: "coplanner", label: "项目", Icon: Workflow },
  { key: "cocoder", label: "代码", Icon: Code2 },
];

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
            <Icon className="sidebar-mode-switcher__icon" size={13} strokeWidth={2} aria-hidden />
            <span className="sidebar-mode-switcher__label">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
