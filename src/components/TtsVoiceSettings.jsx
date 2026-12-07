import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TTS_SPEAKER,
  FALLBACK_TTS_VOICES,
  TTS_SPEECH_RATE_CHECKPOINTS,
  fetchTtsVoicesState,
  findVoiceById,
  normalizeTtsVoicesState,
  saveTtsSpeakerPreference,
  saveTtsSpeechRatePreference,
  speechRateToProgress,
  TTS_SPEECH_RATE_MIN,
  TTS_SPEECH_RATE_MAX,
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
  const [draftRate, setDraftRate] = useState(null);
  const speechRate = draftRate ?? voiceState.speechRate;
  const previewRateRef = useRef(null);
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
    setDraftRate(null);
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

  const handleSaveSpeechRate = async () => {
    if (!canSync || saving || speechRate == null) return;
    setSaving(true);
    setStatusMsg("");
    setErrorMsg("");
    try {
      await saveTtsSpeechRatePreference(speechRate, { session, coreApi });
      if (mountedRef.current) {
        setVoiceState((previous) => ({ ...previous, speechRate }));
        setDraftRate(null);
        setStatusMsg("语速已保存，下轮朗读生效");
      }
    } catch (err) {
      if (mountedRef.current) setErrorMsg(`语速保存失败：${err?.message || "请重试"}`);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handlePreviewToggle = useCallback(
    (speakerId) => {
      const player = playerRef.current;
      if (!player || !canSync) return;
      setPreviewError("");
      if (previewState.speaker === speakerId && previewState.state !== "idle" && previewRateRef.current === speechRate) {
        player.stop();
        return;
      }
      // 直接流式试听对应音色，绝不改变账号偏好
      previewRateRef.current = speechRate;
      player.start({ session, speaker: speakerId, speechRate });
    },
    [canSync, session, previewState.speaker, previewState.state, speechRate],
  );

  const speechRateDisabled = loading || saving || !canSync;
  const speechRateProgress = speechRate == null ? 0 : speechRateToProgress(speechRate);

  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <h2 className="settings-card-title">朗读音色</h2>
        <span className="settings-scope-badge settings-scope-badge--account">账号同步</span>
      </div>
      <p className="settings-card-desc">
        选择朗读音色，按账号跨端同步（Web / 桌面端 / 移动端），下一次朗读生效；点击右侧「试听」即时流式播放，不改变当前账号音色。
      </p>
      {voiceState.speechRate != null && (
        <div className="settings-speech-rate">
          <div
            className={`settings-speech-rate-row${speechRateDisabled ? " is-disabled" : ""}`}
          >
            <div className="settings-speech-rate-main">
              <label className="settings-speech-rate-label" htmlFor="tts-speech-rate">
                <span className="settings-speech-rate-title">朗读语速</span>{" "}
                <span className="settings-speech-rate-value">{speechRate}</span>
              </label>
              <div className="settings-speech-rate-control">
                <div
                  className="settings-speech-rate-slider"
                  style={{ "--rate-progress": String(speechRateProgress) }}
                >
                  <span className="settings-speech-rate-track" aria-hidden="true">
                    {TTS_SPEECH_RATE_CHECKPOINTS.map((cp) => {
                      const pos = speechRateToProgress(cp.value);
                      if (pos <= 0 || pos >= 1) return null;
                      return (
                        <span
                          key={cp.value}
                          className="settings-speech-rate-track-dot"
                          style={{ "--checkpoint-pos": String(pos) }}
                        />
                      );
                    })}
                    <span className="settings-speech-rate-fill" />
                  </span>
                  <input
                    id="tts-speech-rate"
                    className="settings-speech-rate-input"
                    type="range"
                    min={TTS_SPEECH_RATE_MIN}
                    max={TTS_SPEECH_RATE_MAX}
                    step={1}
                    value={speechRate}
                    disabled={speechRateDisabled}
                    aria-describedby="tts-speech-rate-scale-note"
                    onChange={(event) => setDraftRate(event.currentTarget.valueAsNumber)}
                  />
                </div>
                <div className="settings-speech-rate-ticks" aria-hidden="true">
                  {TTS_SPEECH_RATE_CHECKPOINTS.map((cp) => {
                    const pos = speechRateToProgress(cp.value);
                    const isExact = speechRate === cp.value;
                    return (
                      <span
                        key={cp.value}
                        className={`settings-speech-rate-tick${isExact ? " is-active" : ""}`}
                        style={{ "--checkpoint-pos": String(pos) }}
                      />
                    );
                  })}
                </div>
                <div
                  className="settings-speech-rate-checkpoints"
                  role="group"
                  aria-label="语速标称倍速刻度"
                >
                  {TTS_SPEECH_RATE_CHECKPOINTS.map((cp, idx) => {
                    const pos = speechRateToProgress(cp.value);
                    const isExact = speechRate === cp.value;
                    const edgeClass =
                      idx === 0
                        ? " is-start"
                        : idx === TTS_SPEECH_RATE_CHECKPOINTS.length - 1
                          ? " is-end"
                          : "";
                    return (
                      <button
                        key={cp.value}
                        type="button"
                        className={`settings-speech-rate-checkpoint${edgeClass}${isExact ? " is-active" : ""}`}
                        style={{ "--checkpoint-pos": String(pos) }}
                        disabled={speechRateDisabled}
                        aria-pressed={isExact}
                        aria-label={`设语速为标称 ${cp.label}（参数值 ${cp.value}）`}
                        title={`标称 ${cp.label}（参数值 ${cp.value}，按官方参数标称语义）`}
                        onClick={() => setDraftRate(cp.value)}
                      >
                        {cp.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <button
                type="button"
                className="app-update-check-btn settings-speech-rate-save-btn"
                onClick={handleSaveSpeechRate}
                disabled={speechRateDisabled || speechRate === voiceState.speechRate}
              >
                保存语速
              </button>
            </div>
            <p id="tts-speech-rate-scale-note" className="settings-speech-rate-note">
              0.5倍 / 1倍 / 1.5倍 / 2倍为豆包官方参数标称倍速刻度（对应 -50～100），支持连续微调。
            </p>
          </div>
        </div>
      )}
      <div className="settings-voice-list" role="radiogroup" aria-label="朗读音色">
        {voiceState.voices.map((v) => {
          const isSelected = voiceState.effectiveSpeaker === v.id;
          const isPreviewing = previewState.speaker === v.id && previewState.state !== "idle" && previewRateRef.current === speechRate;
          const isConnecting = isPreviewing && previewState.state === "connecting";
          return (
            <div
              key={v.id}
              className={`settings-voice-row${isSelected ? " is-selected" : ""}`}
            >
              <label className="settings-voice-option">
                <input
                  type="radio"
                  name="desktop-tts-voice"
                  value={v.id}
                  checked={isSelected}
                  disabled={loading || saving || !canSync}
                  onChange={() => handleSelectVoice(v.id)}
                />
                <span className="settings-voice-option-label">{v.name}</span>
              </label>
              <button
                type="button"
                className={`app-update-check-btn settings-voice-preview-btn${isPreviewing ? " is-active" : ""}`}
                disabled={!canSync || voiceState.configured === false}
                onClick={() => handlePreviewToggle(v.id)}
              >
                {isConnecting ? "连接中…" : isPreviewing ? "停止" : "试听"}
              </button>
            </div>
          );
        })}
      </div>
      <p className="settings-card-footnote">
        当前生效：<strong>{effectiveVoice ? effectiveVoice.name : "音色 A"}</strong>
        {saving ? " · 保存中…" : statusMsg ? ` · ${statusMsg}` : ""}
      </p>
      {voiceState.configured === false ? (
        <p className="settings-card-footnote">
          当前服务端尚未配置语音合成凭据，已保存的音色选择将在配置凭据后生效。
        </p>
      ) : null}
      {errorMsg ? (
        <p role="alert" className="settings-error">
          {errorMsg}
        </p>
      ) : null}
      {previewError ? (
        <p role="alert" className="settings-error">
          试听失败：{previewError}
        </p>
      ) : null}
    </section>
  );
}
