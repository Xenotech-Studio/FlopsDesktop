import React, { useCallback, useEffect, useState } from "react";
import {
  isComposerPerfDebugEnabled,
  setComposerPerfDebugEnabled,
  buildComposerDiagnosticsText,
} from "../lib/composerPerfDebug.js";

/**
 * 设置页隐藏项：composer 输入卡顿排查用。默认关闭、零成本（见 lib/composerPerfDebug.js）。
 * 给非技术用户的操作说明就两步：打开开关正常用一会儿 → 点「复制诊断信息」发回来。
 *
 * 下面另有一个独立的 GPU A/B 对比开关：怀疑硬件加速/显卡驱动导致卡顿时，点一下临时禁用硬件加速
 * 并重启，直接对比"关掉还卡不卡"——比任何遥测数字都直接，出问题时优先引导用户试这个。
 */
export default function ComposerPerfDiagSettings() {
  const [enabled, setEnabled] = useState(() => isComposerPerfDebugEnabled());
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState("");

  const [gpuOverride, setGpuOverride] = useState(null); // null=读取中；否则 boolean
  const [gpuBusy, setGpuBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve(window.flopsCore?.getGpuAccelOverride?.())
      .then((r) => {
        if (!cancelled) setGpuOverride(Boolean(r?.forceDisableGpuAccel));
      })
      .catch(() => {
        if (!cancelled) setGpuOverride(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleToggle = useCallback((e) => {
    const v = e.target.checked;
    setComposerPerfDebugEnabled(v);
    setEnabled(v);
    setFlash("");
  }, []);

  const handleCopy = useCallback(async () => {
    setBusy(true);
    try {
      const text = await buildComposerDiagnosticsText();
      await navigator.clipboard.writeText(text);
      setFlash("已复制到剪贴板，粘贴发给开发者即可");
    } catch (e) {
      setFlash(`复制失败：${e?.message || e}`);
    } finally {
      setBusy(false);
      setTimeout(() => setFlash(""), 4000);
    }
  }, []);

  const handleToggleGpu = useCallback(async () => {
    if (gpuOverride === null || typeof window.flopsCore?.setGpuAccelOverrideAndRelaunch !== "function") return;
    const next = !gpuOverride;
    const msg = next
      ? "临时禁用硬件加速并重启，用来对比「卡不卡」是不是显卡/驱动导致的。\n\n" +
        "重启后应用其它画面（内建浏览器、画布类页面等）也可能跟着变慢，这是正常现象——" +
        "请重点感受输入框打字流不流畅。\n\n确定要重启吗？"
      : "恢复硬件加速并重启？";
    if (!window.confirm(msg)) return;
    setGpuBusy(true);
    try {
      await window.flopsCore.setGpuAccelOverrideAndRelaunch(next);
      // 正常情况下这行代码执行不到——应用会在主进程侧重启；留着仅兜底极端失败场景。
    } catch (e) {
      setGpuBusy(false);
      window.alert(`操作失败：${e?.message || e}`);
    }
  }, [gpuOverride]);

  return (
    <>
      <div className="startup-toggle-row">
        <label
          className="startup-toggle-label"
          style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}
        >
          <input type="checkbox" checked={enabled} onChange={handleToggle} />
          输入框性能诊断
        </label>
        <button
          type="button"
          className="app-update-check-btn"
          onClick={handleCopy}
          disabled={busy}
          title="采样一段时间后点击：把按键延迟 / FPS / 长任务 / CPU / 机器信息导出成一段文本，可直接粘贴发给开发者"
        >
          复制诊断信息
        </button>
        <span className="conversation-meta startup-toggle-status">
          {flash || (enabled ? "采样中：请正常打字、发几条消息后再复制" : "默认关闭，只在排查输入卡顿时打开")}
        </span>
      </div>
      <div className="startup-toggle-row">
        <span className="startup-toggle-label">硬件加速 A/B 对比</span>
        <button
          type="button"
          className="app-update-check-btn"
          onClick={handleToggleGpu}
          disabled={gpuOverride === null || gpuBusy}
        >
          {gpuOverride ? "恢复硬件加速并重启" : "临时禁用硬件加速并重启"}
        </button>
        <span className="conversation-meta startup-toggle-status">
          {gpuBusy
            ? "正在重启…"
            : gpuOverride === null
              ? "读取中…"
              : gpuOverride
                ? "当前处于【已禁用】对比模式——卡顿若消失说明是显卡/驱动问题"
                : "怀疑是显卡/驱动导致卡顿时再点，需要重启应用"}
        </span>
      </div>
    </>
  );
}
