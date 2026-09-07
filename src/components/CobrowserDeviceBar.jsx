import React, { useCallback, useEffect, useRef, useState } from "react";
import "./CobrowserDeviceBar.css";

/**
 * 内建浏览器「设备模拟」工具条的渲染根。
 *
 * 只在独立 WebContentsView（路由 #/cobrowser-device，见 main/browserView.js 的 deviceBarView）里挂载，
 * 占设备画面上方那一条；网页 view 是它的兄弟视图，就在下面，改完立刻能看见效果。
 *
 * 为什么不做进 chromeView：那个是模态语义的（⋮ 菜单/设置，点页面就收），这条要在整个模拟期间常驻。
 * 为什么不注入被模拟的页面：那会污染被调试页面，且页面能检测到 —— 设备模拟尤其忌讳。
 *
 * 数据单向：预设表、当前设备、缩放都由主进程 present 下来（真源在 browserView.js 的 DEVICE_PRESETS），
 * 这里只负责画和回传意图（set / setZoom / rotate / close）。
 */

const api = () => (typeof window !== "undefined" ? window.cobrowserDevice : null) || null;

/** 宽高输入框：受控于 present，但用户正在键入时不被覆盖（否则打到一半就被推回去了）。 */
function SpanInput({ value, onCommit, title }) {
  const [text, setText] = useState(String(value));
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(String(value));
  }, [value]);
  // **从 DOM 读，不从 state 读**：键入与提交常常落在同一个 JS 回合里（比如按 Enter 那一下），
  // 那时 React 还没重渲染，闭包里的 text 仍是上一版 —— 改动会被静默丢掉。
  const commit = (el) => {
    editing.current = false;
    const raw = el ? el.value : text;
    const n = Math.round(Number(raw));
    if (Number.isFinite(n) && n > 0 && n !== value) onCommit(n);
    else setText(String(value));
  };
  return (
    <input
      className="cbdev-num"
      type="number"
      title={title}
      value={text}
      onFocus={() => {
        editing.current = true;
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={(e) => commit(e.currentTarget)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          editing.current = false;
          setText(String(value));
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export default function CobrowserDeviceBar() {
  const [state, setState] = useState({
    emulating: false,
    device: null,
    zoomMode: "fit",
    zoom: 1,
    requested: null,
    capped: false,
    viewport: null,
    presets: [],
    ladder: [0.5, 0.75, 1, 1.25, 1.5],
    skin: "iphone",
    skins: [],
  });

  useEffect(() => {
    const a = api();
    if (!a || !a.onPresent) return undefined;
    return a.onPresent((data) => {
      if (data && typeof data === "object") setState((prev) => ({ ...prev, ...data }));
    });
  }, []);

  const dev = state.device || { id: "custom", w: 0, h: 0 };
  const pickPreset = useCallback((id) => {
    const a = api();
    if (!a) return;
    if (id === "custom") return; // "自定义"只是个显示态，尺寸靠下面两个输入框改
    void a.set({ id });
  }, []);
  const setSpan = useCallback(
    (patch) => {
      const a = api();
      if (a) void a.set({ w: patch.w == null ? dev.w : patch.w, h: patch.h == null ? dev.h : patch.h });
    },
    [dev.w, dev.h],
  );
  const pickZoom = useCallback((v) => {
    const a = api();
    if (a) void a.setZoom(v === "fit" ? "fit" : Number(v));
  }, []);
  const pickSkin = useCallback((v) => {
    const a = api();
    if (a) void a.setSkin(v);
  }, []);

  if (!state.emulating) return null;

  // 选中项是**用户点的那一档**（不是实际生效的倍率）：装不下被夹小时，选择框仍停在他选的那个数，
  // 实际值另外标出来 —— 否则会出现"选了 150% 却跳回 92%"的诡异回弹。
  const zoomValue = state.requested == null ? "fit" : String(Math.round(state.requested * 100) / 100);
  const knownPreset = state.presets.some((p) => p.id === dev.id);

  return (
    <div className="cbdev">
      <select
        className="cbdev-select"
        title="设备预设"
        value={knownPreset ? dev.id : "custom"}
        onChange={(e) => pickPreset(e.target.value)}
      >
        {state.presets.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
        <option value="custom">自定义</option>
      </select>

      <SpanInput value={dev.w} title="宽（CSS 像素）" onCommit={(n) => setSpan({ w: n })} />
      <span className="cbdev-x">×</span>
      <SpanInput value={dev.h} title="高（CSS 像素）" onCommit={(n) => setSpan({ h: n })} />

      <button
        type="button"
        className="cbdev-btn"
        title="旋转（宽高互换）"
        onClick={() => {
          const a = api();
          if (a) void a.rotate();
        }}
      >
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 8a6 6 0 0 1 10-2.5L16 7" />
          <path d="M16 3v4h-4" />
          <path d="M16 12a6 6 0 0 1-10 2.5L4 13" />
          <path d="M4 17v-4h4" />
        </svg>
      </button>

      <span className="cbdev-sep" />

      <select className="cbdev-select" title="显示缩放" value={zoomValue} onChange={(e) => pickZoom(e.target.value)}>
        <option value="fit">适应 ({Math.round(state.zoom * 100)}%)</option>
        {state.ladder.map((z) => (
          <option key={z} value={String(z)}>
            {Math.round(z * 100)}%
          </option>
        ))}
      </select>

      <select className="cbdev-select" title="外壳皮肤" value={state.skin} onChange={(e) => pickSkin(e.target.value)}>
        {state.skins.map((sk) => (
          <option key={sk.id} value={sk.id}>
            {sk.label}
          </option>
        ))}
      </select>

      <span className="cbdev-spacer" />
      {/* 视口永远等于上面那两个输入框的数（页面按真实设备宽排版，不会被面板压扁）；
          手动倍率装不下时主进程会把倍率夹到"整台装得下"，这里如实标出实际值。 */}
      <span className="cbdev-hint">
        {state.capped ? `装不下 · 实际 ${Math.round(state.zoom * 100)}% · ` : ""}
        {dev.dpr ? `DPR ${dev.dpr}` : ""}
      </span>

      <button
        type="button"
        className="cbdev-btn"
        title="退出设备模拟"
        onClick={() => {
          const a = api();
          if (a) void a.close();
        }}
      >
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M5 5l10 10M15 5L5 15" />
        </svg>
      </button>
    </div>
  );
}
