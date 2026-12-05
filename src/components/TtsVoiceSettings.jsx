import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TTS_SPEAKER,
  FALLBACK_TTS_VOICES,
  fetchTtsVoicesState,
  findVoiceById,
  normalizeTtsVoicesState,
  saveTtsSpeakerPreference,
} from "../utils/ttsVoices.js";
import { DesktopTtsPreviewPlayer } from "../utils/ttsPreviewPlayer.js";

const INITIAL_STATE = normalizeTtsVoicesState({
  default_speaker: DEFAULT_TTS_SPEAKER,
  selected_speaker: "",
  voices: FALLBACK_TTS_VOICES,
});

export default function TtsVoiceSettings({ coreApi, session }) {
  const [voiceState, setVoiceState] = useState(INITIAL_STATE);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [previewState, setPreviewState] = useState({ state: "idle", speaker: "" });
  const [previewError, setPreviewError] = useState("");
  const mountedRef = useRef(true);
  const playerRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    const player = new DesktopTtsPreviewPlayer({
      onStateChange: (next) => {
        if (mountedRef.current) setPreviewState(next);
      },
      onError: (msg) => {
        if (mountedRef.current) setPreviewError(msg);
      },
    });
    playerRef.current = player;
    return () => {
      mountedRef.current = false;
      player.dispose();
      playerRef.current = null;
    };
  }, []);

  const canSync = Boolean(session?.access_token && session?.server_base_url);

  const loadVoices = useCallback(async () => {
    if (!canSync) {
      setVoiceState(INITIAL_STATE);
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg("");
    try {
      const next = await fetchTtsVoicesState({ session, coreApi });
      if (mountedRef.current) setVoiceState(next);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err?.message || "音色列表加载失败");
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [canSync, session, coreApi]);

  useEffect(() => {
    loadVoices();
  }, [loadVoices]);

  const effectiveVoice = useMemo(
    () => findVoiceById(voiceState.voices, voiceState.effectiveSpeaker),
    [voiceState.voices, voiceState.effectiveSpeaker],
  );

  const handleSelectVoice = useCallback(
    async (nextSpeaker) => {
      if (saving || !canSync || nextSpeaker === voiceState.effectiveSpeaker) return;
      const previous = voiceState;
      setVoiceState({
        ...previous,
        selectedSpeaker: nextSpeaker,
        effectiveSpeaker: nextSpeaker || previous.defaultSpeaker,
      });
      setSaving(true);
      setStatusMsg("");
      setErrorMsg("");
      try {
        await saveTtsSpeakerPreference(nextSpeaker, { session, coreApi });
        if (mountedRef.current) setStatusMsg("已保存，下次朗读生效");
      } catch (err) {
        if (mountedRef.current) {
          setVoiceState(previous);
          setErrorMsg(`保存失败：${err?.message || "请重试"}`);
        }
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [voiceState, saving, canSync, session, coreApi],
  );

  const handlePreviewToggle = useCallback(
    (speakerId) => {
      const player = playerRef.current;
      if (!player || !canSync) return;
      setPreviewError("");
      if (previewState.speaker === speakerId && previewState.state !== "idle") {
        player.stop();
        return;
      }
      // 直接流式试听对应音色，绝不改变账号偏好
      player.start({ session, speaker: speakerId });
    },
    [canSync, session, previewState.speaker, previewState.state],
  );

  return (
    <section className="settings-section">
      <h4 className="settings-section-title">朗读音色</h4>
      <div
        role="radiogroup"
        aria-label="朗读音色"
        style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "8px" }}
      >
        {voiceState.voices.map((v) => {
          const isSelected = voiceState.effectiveSpeaker === v.id;
          const isPreviewing = previewState.speaker === v.id && previewState.state !== "idle";
          const isConnecting = isPreviewing && previewState.state === "connecting";
          return (
            <div
              key={v.id}
              className="startup-toggle-row"
              style={{
                justifyContent: "space-between",
                padding: "6px 10px",
                borderRadius: "8px",
                border: "1px solid var(--border-color, rgba(127,127,127,0.22))",
              }}
            >
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  cursor: loading || saving || !canSync ? "default" : "pointer",
                  flex: 1,
                }}
              >
                <input
                  type="radio"
                  name="desktop-tts-voice"
                  value={v.id}
                  checked={isSelected}
                  disabled={loading || saving || !canSync}
                  onChange={() => handleSelectVoice(v.id)}
                />
                <span className="startup-toggle-label">{v.name}</span>
              </label>
              <button
                type="button"
                className="btn-secondary"
                disabled={!canSync || voiceState.configured === false}
                onClick={() => handlePreviewToggle(v.id)}
                style={{ padding: "4px 12px", minWidth: "68px" }}
              >
                {isConnecting ? "连接中…" : isPreviewing ? "停止" : "试听"}
              </button>
            </div>
          );
        })}
      </div>
      <p className="settings-section-desc">
        按账号跨端保存（Web / 桌面端 / 移动端同步），下一次语音合成生效；点击「试听」即时流式播放，不改变当前账号音色。
        当前生效：{effectiveVoice ? effectiveVoice.name : "音色 A"}
        {saving ? "（保存中…）" : statusMsg ? `（${statusMsg}）` : ""}
      </p>
      {voiceState.configured === false ? (
        <p className="settings-section-desc">
          当前服务端尚未配置语音合成凭据，已保存的音色选择将在配置凭据后生效。
        </p>
      ) : null}
      {errorMsg ? (
        <p role="alert" className="settings-section-desc">
          {errorMsg}
        </p>
      ) : null}
      {previewError ? (
        <p role="alert" className="settings-section-desc">
          试听失败：{previewError}
        </p>
      ) : null}
    </section>
  );
}
