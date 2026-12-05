import { Volume2, VolumeX } from "lucide-react";
import "./VoiceToggleButton.css";

function describeSuppressor(suppressedBy) {
  switch (suppressedBy) {
    case "mobile_broadcast":
      return "手机播报模式正在发声";
    case "mobile_single":
      return "手机端正在朗读";
    case "desktop":
      return "其他桌面端正在朗读";
    case "web":
      return "网页端正在朗读";
    default:
      return "其他设备正在朗读";
  }
}

/**
 * 本机语音朗读开关：对话 header 里三点菜单左侧的功能按钮（与 FlopsWeb 同名组件对齐）。
 * 仅控制当前设备是否启用朗读（保存在本机 localSettings，不跨设备同步，默认关闭）；
 * 开启后连服务端音频订阅 WS 进入智能选声机制，同一时刻仅由一台设备发声。
 *
 * suppressed：开启但被更高优先级或其他活跃设备压制——后端不推音频给本机。
 * connState：音频 WS 的连接态（globalVoiceAudio.state）。
 */
export default function VoiceToggleButton({
  enabled,
  suppressed = false,
  suppressedBy = "",
  connState = "idle",
  onToggle,
}) {
  const isDisconnected = enabled && connState === "disconnected";
  const isConnecting = enabled && connState === "connecting";
  // 断连 / 连接中优先于压制：没连上就谈不上被压制。
  const isSuppressed = enabled && suppressed && !isDisconnected && !isConnecting;
  const suppressorDesc = describeSuppressor(suppressedBy);
  const title = !enabled
    ? "本机朗读：关（点击开启，仅影响本机）"
    : isDisconnected
      ? "本机朗读服务暂不可用，正在重连…（点击关闭）"
      : isConnecting
        ? "本机朗读连接中…（点击关闭）"
        : isSuppressed
          ? `本机朗读：开（${suppressorDesc}，本机暂不发声；点击关闭）`
          : "本机朗读：开（点击关闭，仅影响本机）";
  const ariaLabel = !enabled
    ? "本机朗读已关闭，点击开启"
    : isDisconnected
      ? "本机朗读已开启，但语音服务暂不可用，正在重连，点击关闭"
      : isConnecting
        ? "本机朗读已开启，正在连接语音服务，点击关闭"
        : isSuppressed
          ? `本机朗读已开启，${suppressorDesc}，本机暂不发声，点击关闭`
          : "本机朗读已开启，点击关闭";
  return (
    <button
      type="button"
      className={`voice-toggle-btn${enabled ? "" : " is-off"}${isSuppressed ? " is-suppressed" : ""}${isConnecting ? " is-connecting" : ""}${isDisconnected ? " is-disconnected" : ""}`}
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
