import { Volume2, VolumeX } from "lucide-react";
import "./VoiceToggleButton.css";

/**
 * 语音合成开关：对话 header 里三点菜单左侧的功能按钮（与 FlopsWeb 同名组件对齐）。
 * 开启时连服务端音频订阅 WS，自动播放后端合成的 LLM 回复语音（见 utils/voiceSynthesis.js）；
 * 关闭时断开、只显示文字。状态由父层持有（后端 layout-preferences 为准 + localStorage 缓存，
 * 默认关闭），此处仅展示与点击回调。
 *
 * suppressed：开启但被更高优先级渠道（手机）压制——后端不推音频给 Desktop。此时按钮仍是"开"，
 * 但图标转琥珀色并换 tooltip，让用户知道"当前是手机在播报，Desktop 暂不发声"，而非以为坏了。
 *
 * @param {object} props
 * @param {boolean} props.enabled — 当前是否开启
 * @param {boolean} [props.suppressed] — 开启但被手机压制（暂不出声）
 * @param {() => void} props.onToggle — 点击切换
 */
export default function VoiceToggleButton({ enabled, suppressed = false, onToggle }) {
  const isSuppressed = enabled && suppressed;
  const title = !enabled
    ? "语音播放：关（点击开启）"
    : isSuppressed
      ? "手机正在语音播报，Desktop 暂不发声（点击关闭）"
      : "语音播放：开（点击关闭）";
  const ariaLabel = !enabled
    ? "语音播放已关闭，点击开启"
    : isSuppressed
      ? "语音播放已开启，但手机正在播报，Desktop 暂不发声，点击关闭"
      : "语音播放已开启，点击关闭";
  return (
    <button
      type="button"
      className={`voice-toggle-btn${enabled ? "" : " is-off"}${isSuppressed ? " is-suppressed" : ""}`}
      onClick={onToggle}
      aria-pressed={enabled}
      aria-label={ariaLabel}
      title={title}
    >
      {enabled ? (
        <Volume2 size={18} strokeWidth={2} aria-hidden />
      ) : (
        <VolumeX size={18} strokeWidth={2} aria-hidden />
      )}
    </button>
  );
}
