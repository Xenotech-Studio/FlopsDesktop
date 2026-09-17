import { useCallback, useState } from "react";
import {
  isComposerPerfDebugEnabled,
  setComposerPerfDebugEnabled,
  buildComposerDiagnosticsText,
} from "../lib/composerPerfDebug.js";

/**
 * 设置页隐藏项：composer 输入卡顿排查用。默认关闭、零成本（见 lib/composerPerfDebug.js）。
 * 给非技术用户的操作说明就两步：打开开关正常用一会儿 → 点「复制诊断信息」发回来。
 */
export default function ComposerPerfDiagSettings() {
  const [enabled, setEnabled] = useState(() => isComposerPerfDebugEnabled());
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState("");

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

  return (
    <div className="startup-toggle-row">
      <label className="startup-toggle-label" style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
        <input type="checkbox" checked={enabled} onChange={handleToggle} />
        输入框性能诊断
      </label>
      <button
        type="button"
        className="app-update-check-btn"
        onClick={handleCopy}
        disabled={busy}
        title="采样一段时间后点击：把按键延迟 / FPS / 机器信息导出成一段文本，可直接粘贴发给开发者"
      >
        复制诊断信息
      </button>
      <span className="conversation-meta startup-toggle-status">
        {flash || (enabled ? "采样中：请正常打字、发几条消息后再复制" : "默认关闭，只在排查输入卡顿时打开")}
      </span>
    </div>
  );
}
