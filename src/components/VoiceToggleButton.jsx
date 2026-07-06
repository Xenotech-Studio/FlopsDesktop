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
 * connState：音频 WS 的连接态（globalVoiceAudio.state）。开启时若正在连（connecting）按钮脉冲闪烁；
 * 意外断开退避重连中（disconnected）按钮转红，提示"语音服务暂不可用"。仅开启态展示，关闭态无意义。
 *
 * @param {object} props
 * @param {boolean} props.enabled — 当前是否开启
 * @param {boolean} [props.suppressed] — 开启但被手机压制（暂不出声）
 * @param {'idle'|'connecting'|'open'|'disconnected'} [props.connState] — 音频 WS 连接态
 * @param {() => void} props.onToggle — 点击切换
 */
export default function VoiceToggleButton({ enabled, suppressed = false, connState = 'idle', onToggle }) {
  const isDisconnected = enabled && connState === "disconnected";
  const isConnecting = enabled && connState === "connecting";
  // 断连 / 连接中优先于压制：没连上就谈不上被压制。
  const isSuppressed = enabled && suppressed && !isDisconnected && !isConnecting;
  const title = !enabled
    ? "语音播放：关（点击开启）"
    : isDisconnected
      ? "语音服务暂不可用，正在重连…（点击关闭）"
      : isConnecting
        ? "语音服务连接中…（点击关闭）"
        : isSuppressed
          ? "手机正在语音播报，Desktop 暂不发声（点击关闭）"
          : "语音播放：开（点击关闭）";
  const ariaLabel = !enabled
    ? "语音播放已关闭，点击开启"
    : isDisconnected
      ? "语音播放已开启，但语音服务暂不可用，正在重连，点击关闭"
      : isConnecting
        ? "语音播放已开启，正在连接语音服务，点击关闭"
        : isSuppressed
          ? "语音播放已开启，但手机正在播报，Desktop 暂不发声，点击关闭"
          : "语音播放已开启，点击关闭";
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
