import React, { useCallback, useEffect, useMemo, useState } from "react";
import CobrowserSettingsModal from "./CobrowserSettingsModal.jsx";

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

const ZOOM_LADDER = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25];
const ZOOM_DEFAULT = 1.0;

/** 与 CobrowserPane / 主进程的 ZOOM_LADDER 保持一致：−/+ 步进定位起点。 */
function nearestZoomIndex(z) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < ZOOM_LADDER.length; i += 1) {
    const d = Math.abs(ZOOM_LADDER[i] - z);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

const CSS = `
:root, html, body, #root { background: transparent !important; margin: 0; padding: 0; height: 100%; }
.cbchrome-menu {
  position: fixed; top: 0; right: 8px; padding: 6px;
  border-radius: 12px; background: #fff; color: #262626;
  border: 1px solid rgba(0,0,0,.08); box-shadow: 0 8px 28px rgba(0,0,0,.18);
  font: 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  -webkit-user-select: none; user-select: none;
}
.cbchrome-row { display: flex; align-items: center; gap: 8px; padding: 2px 4px; }
.cbchrome-lbl { color: #737373; font-size: 12px; margin-right: 2px; }
.cbchrome-ctrl { display: flex; align-items: center; gap: 2px; background: #f3f4f6; border-radius: 999px; padding: 2px; }
.cbchrome-btn { width: 28px; height: 28px; border: 0; border-radius: 999px; background: transparent; color: #262626; font-size: 15px; line-height: 0; cursor: pointer; }
.cbchrome-btn:hover:not(:disabled) { background: rgba(0,0,0,.08); }
.cbchrome-btn:disabled { opacity: .4; cursor: default; }
.cbchrome-val { min-width: 52px; height: 28px; border: 0; border-radius: 999px; background: transparent; color: #262626; font-size: 12px; cursor: pointer; }
.cbchrome-val:hover { background: rgba(0,0,0,.08); }
.cbchrome-sep { height: 1px; margin: 4px 6px; background: rgba(0,0,0,.08); }
.cbchrome-item { display: block; width: 100%; height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: #262626; font-size: 12px; text-align: left; cursor: pointer; }
.cbchrome-item:hover { background: rgba(0,0,0,.06); }
/* 开发者工具停靠形态：四个方位钮做成一排分段控件，当前形态高亮（devtools 前端自己不给这组
   按钮 —— Electron 两种宿主模式下 can_dock 都是空的，所以入口只能长在这儿）。 */
.cbchrome-dock { display: flex; gap: 2px; background: #f3f4f6; border-radius: 999px; padding: 2px; }
.cbchrome-dock-btn { width: 30px; height: 26px; border: 0; border-radius: 999px; background: transparent; color: #525252; font-size: 11px; cursor: pointer; }
.cbchrome-dock-btn:hover { background: rgba(0,0,0,.08); }
.cbchrome-dock-btn.is-on { background: #fff; color: #171717; box-shadow: 0 1px 3px rgba(0,0,0,.12); }
@media (prefers-color-scheme: dark) {
  .cbchrome-dock { background: #2a2a2a; }
  .cbchrome-dock-btn { color: #bdbdbd; }
  .cbchrome-dock-btn:hover { background: rgba(255,255,255,.10); }
  .cbchrome-dock-btn.is-on { background: #3a3a3a; color: #fff; }
}
@media (prefers-color-scheme: dark) {
  .cbchrome-menu { background: #1e1e1e; color: #ededed; border-color: rgba(255,255,255,.12); }
  .cbchrome-ctrl { background: #2a2a2a; }
  .cbchrome-btn, .cbchrome-val, .cbchrome-item { color: #ededed; }
  .cbchrome-btn:hover:not(:disabled), .cbchrome-val:hover, .cbchrome-item:hover { background: rgba(255,255,255,.10); }
  .cbchrome-sep { background: rgba(255,255,255,.12); }
}
`;

export default function CobrowserChromeRoot() {
  const bridge = typeof window !== "undefined" ? window.cobrowserChrome : null;
  const core = typeof window !== "undefined" ? window.flopsCore : null;

  // present === null：主进程还没告诉我们要渲染什么 → 全透明什么都不画。
  const [present, setPresent] = useState(null);
  const mode = present ? present.mode : null;
  const groupKey = present ? present.groupKey || "" : "";
  const [zoom, setZoom] = useState(ZOOM_DEFAULT);

  // 订阅主进程推送：present（渲染什么）+ zoom（读数变更）。
  useEffect(() => {
    if (!bridge) return undefined;
    const offPresent = bridge.onPresent?.((data) => {
      setPresent(data || null);
      const z = Number(data && data.zoom);
      if (Number.isFinite(z) && z > 0) setZoom(z);
    });
    const offZoom = bridge.onZoom?.((data) => {
      const z = Number(data && data.zoom);
      if (Number.isFinite(z) && z > 0) setZoom(z);
    });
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
    if (mode !== "menu") return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") dismiss();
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
      const z = Math.min(1.5, Math.max(0.25, Math.round(Number(next) * 100) / 100));
      setZoom(z); // 乐观更新读数
      try {
        const res = await core?.browser?.setZoom?.(z, groupKey);
        const applied = Number(res && res.result && res.result.zoom);
        if (Number.isFinite(applied) && applied > 0) setZoom(applied);
      } catch (_e) {}
    },
    [core, groupKey],
  );

  const stepZoom = useCallback(
    (dir) => {
      const idx = nearestZoomIndex(zoom);
      const nextIdx = Math.min(ZOOM_LADDER.length - 1, Math.max(0, idx + dir));
      applyZoom(ZOOM_LADDER[nextIdx]);
    },
    [zoom, applyZoom],
  );

  const openSettings = useCallback(() => {
    try {
      bridge?.setMode?.("settings");
    } catch (_e) {}
  }, [bridge]);

  // ── 开发者工具（F12）──────────────────────────────────────────────────────
  // 形态切换只能长在这里：Electron 的 devtools 前端**不提供** dock 按钮（实测两种宿主模式下
  // devtools URL 的 can_dock 都是空的，前端 DOM 里也没有相应控件）。
  const devtools = present && present.devtools ? present.devtools : { open: false, dock: "right" };
  const setDock = useCallback(
    (dock) => {
      try {
        bridge?.setDevtoolsDock?.(dock);
      } catch (_e) {}
      // 切形态是"看着它变"的操作，菜单留着挡视线；关闭那一档则收起菜单。
      if (dock === "close") dismiss();
    },
    [bridge, dismiss],
  );

  const zoomAtMin = zoom <= ZOOM_LADDER[0] + 1e-6;
  const zoomAtMax = zoom >= ZOOM_LADDER[ZOOM_LADDER.length - 1] - 1e-6;
  const pct = useMemo(() => `${Math.round(zoom * 100)}%`, [zoom]);

  const styleTag = <style>{CSS}</style>;

  if (!present) return styleTag;

  if (mode === "settings") {
    // 复用外壳同款设置弹窗（零改动）：暗底只覆盖浏览器视口——本 view 已是整块视口尺寸。
    return (
      <>
        {styleTag}
        <CobrowserSettingsModal onClose={dismiss} />
      </>
    );
  }

  // menu 模式：胶囊菜单（− 100% + 步进 + 设置…），复刻页面内注入菜单的样式。
  return (
    <>
      {styleTag}
      <div className="cbchrome-menu">
        <div className="cbchrome-row">
          <span className="cbchrome-lbl">显示比例</span>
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
        <div className="cbchrome-sep" />
        <div className="cbchrome-row">
          <span className="cbchrome-lbl">开发者工具</span>
          <span className="cbchrome-dock">
            {[
              { id: "right", label: "右", title: "停靠到网页右侧" },
              { id: "left", label: "左", title: "停靠到网页左侧" },
              { id: "bottom", label: "下", title: "停靠到网页下方" },
              { id: "undock", label: "⧉", title: "独立窗口" },
            ].map((d) => (
              <button
                key={d.id}
                type="button"
                className={`cbchrome-dock-btn${devtools.open && devtools.dock === d.id ? " is-on" : ""}`}
                title={d.title}
                onClick={() => setDock(d.id)}
              >
                {d.label}
              </button>
            ))}
          </span>
        </div>
        <button type="button" className="cbchrome-item" onClick={() => setDock(devtools.open ? "close" : "right")}>
          {devtools.open ? "关闭开发者工具" : "打开开发者工具（F12）"}
        </button>
        <div className="cbchrome-sep" />
        <button type="button" className="cbchrome-item" onClick={openSettings}>
          设置…
        </button>
      </div>
    </>
  );
}
