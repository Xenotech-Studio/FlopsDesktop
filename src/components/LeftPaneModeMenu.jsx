import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
import { SIDEBAR_MODES, SIDEBAR_MODE_MAP } from "./sidebarModes.js";
import ModeSwitchIcon from "./ModeSwitchIcon.jsx";

/**
 * 窄版模式切换：一个图标按钮（显示当前模式图标，或自定义 TriggerIcon），点击弹出下拉菜单切模式。
 * 与 wide-tree 侧边栏 header 的 SidebarModeSwitcher 功能等价，只是外形从分段胶囊收成单图标 + 菜单。
 * 菜单用 portal 挂到 body，避开 tabs-scroll 溢出态的 clip-path / overflow 裁切。
 */
const MENU_WIDTH_PX = 180;

export default function LeftPaneModeMenu({
  mode,
  onSelectMode,
  TriggerIcon = null,
  title = "切换工作区模式",
  ariaLabel = "切换工作区模式",
  /** string[]：只渲染「当前有打开项」的 mode 菜单项；不传则显示全部三态 */
  activeModes,
}) {
  const menuModes = Array.isArray(activeModes)
    ? SIDEBAR_MODES.filter((m) => activeModes.includes(m.key))
    : SIDEBAR_MODES;
  const [menuPos, setMenuPos] = useState(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  const active = SIDEBAR_MODE_MAP[mode] || SIDEBAR_MODES[0];
  const Icon = TriggerIcon || active.Icon;

  const handleTriggerClick = useCallback(() => {
    if (menuPos) {
      setMenuPos(null);
      return;
    }
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let x = r.left;
    if (x + MENU_WIDTH_PX > window.innerWidth - 8) x = window.innerWidth - 8 - MENU_WIDTH_PX;
    if (x < 8) x = 8;
    setMenuPos({ x, y: r.bottom + 6 });
  }, [menuPos]);

  useEscClaim(!!menuPos);
  /** 认领「内建浏览器让位」：本菜单从左栏顶部往下弹，正落在 cobrowser 分栏的网页视口上，
   *  而原生 WebContentsView 永远合成在 DOM 之上（不是层级配置问题，是合成模型，见注册表注释）。
   *  不认领的话，在 cobrowser 模式下点这个按钮什么都看不见 —— 菜单确实渲染了，只是被网页盖住。
   *  其它模式（cocoder / cowriter / coplanner）下没有订阅者，认领是空操作。 */
  useBrowserOcclusionClaim(!!menuPos);
  useEffect(() => {
    if (!menuPos) return undefined;
    const onEsc = (ev) => {
      if (ev.key === "Escape") setMenuPos(null);
    };
    const onPointerDown = (ev) => {
      if (menuRef.current?.contains(ev.target)) return;
      if (triggerRef.current?.contains(ev.target)) return;
      setMenuPos(null);
    };
    const t = window.setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
    }, 0);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onEsc);
    };
  }, [menuPos]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="cowriter-doc-catalog-inline-btn"
        onClick={handleTriggerClick}
        title={title}
        aria-haspopup="menu"
        aria-expanded={menuPos ? "true" : "false"}
        aria-label={ariaLabel}
      >
        {/* 主体图标带「循环箭头」角标暗示可切换；目录位复用（自定义 TriggerIcon）时不加角标 */}
        <ModeSwitchIcon Icon={Icon} size={14} strokeWidth={2} badge={!TriggerIcon} />
      </button>
      {menuPos
        ? createPortal(
            <div
              ref={menuRef}
              className="cowriter-doc-mode-menu"
              role="menu"
              aria-label="工作区模式"
              style={{ left: menuPos.x, top: menuPos.y, width: MENU_WIDTH_PX }}
              onPointerDown={(ev) => ev.stopPropagation()}
            >
              {menuModes.map(({ key, label, Icon: ItemIcon }) => (
                <button
                  key={key}
                  type="button"
                  role="menuitemradio"
                  data-workspace-mode={key}
                  aria-checked={mode === key}
                  className={`cowriter-doc-mode-menu-item${
                    mode === key ? " cowriter-doc-mode-menu-item--active" : ""
                  }`}
                  onClick={() => {
                    setMenuPos(null);
                    if (mode !== key && typeof onSelectMode === "function") onSelectMode(key);
                  }}
                >
                  <ItemIcon
                    size={15}
                    strokeWidth={2}
                    aria-hidden
                    className="cowriter-doc-mode-menu-item-icon"
                  />
                  <span>{label}</span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
