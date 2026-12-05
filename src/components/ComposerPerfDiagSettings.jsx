import React, { useCallback, useEffect, useState } from "react";
import {
  isComposerPerfDebugEnabled,
  setComposerPerfDebugEnabled,
  buildComposerDiagnosticsText,
} from "../lib/composerPerfDebug.js";

/**
 * 设置页诊断项：composer 输入卡顿排查 & GPU 硬件加速 A/B 对比。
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
    } catch (e) {
      setGpuBusy(false);
      window.alert(`操作失败：${e?.message || e}`);
    }
  }, [gpuOverride]);

  return (
    <>
      <div className="settings-pref-row">
        <div className="settings-pref-row-main">
          <label className="settings-toggle-row">
            <input type="checkbox" checked={enabled} onChange={handleToggle} />
            <span className="settings-pref-row-title">输入框性能诊断</span>
          </label>
          <p className="settings-pref-row-desc">
            {flash || (enabled ? "采样中：请正常打字、发几条消息后再复制" : "默认关闭，仅在排查输入卡顿时打开")}
          </p>
        </div>
        <div className="settings-pref-row-control">
          <button
            type="button"
            className="app-update-check-btn"
            onClick={handleCopy}
            disabled={busy}
            title="采样一段时间后点击：把按键延迟 / FPS / 长任务 / CPU / 机器信息导出成一段文本，可直接粘贴发给开发者"
          >
            复制诊断信息
          </button>
        </div>
      </div>
      <div className="settings-pref-row">
        <div className="settings-pref-row-main">
          <div className="settings-pref-row-title">硬件加速 A/B 对比</div>
          <p className="settings-pref-row-desc">
            {gpuBusy
              ? "正在重启…"
              : gpuOverride === null
                ? "读取中…"
                : gpuOverride
                  ? "当前处于「已禁用」对比模式——卡顿若消失说明是显卡或驱动问题"
                  : "怀疑是显卡或驱动导致卡顿时再点，需要重启应用"}
          </p>
        </div>
        <div className="settings-pref-row-control">
          <button
            type="button"
            className="app-update-check-btn"
            onClick={handleToggleGpu}
            disabled={gpuOverride === null || gpuBusy}
          >
            {gpuOverride ? "恢复硬件加速并重启" : "临时禁用硬件加速并重启"}
          </button>
        </div>
      </div>
    </>
  );
}
