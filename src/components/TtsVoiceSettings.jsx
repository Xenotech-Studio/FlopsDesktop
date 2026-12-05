import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TTS_SPEAKER,
  FALLBACK_TTS_VOICES,
  fetchTtsVoicesState,
  findVoiceById,
  normalizeTtsVoicesState,
  saveTtsSpeakerPreference,
} from "../utils/ttsVoices.js";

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
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  const defaultVoice = useMemo(
    () => findVoiceById(voiceState.voices, voiceState.defaultSpeaker),
    [voiceState.voices, voiceState.defaultSpeaker],
  );
  const effectiveVoice = useMemo(
    () => findVoiceById(voiceState.voices, voiceState.effectiveSpeaker),
    [voiceState.voices, voiceState.effectiveSpeaker],
  );
  const groupedVoices = useMemo(() => {
    const female = [];
    const male = [];
    const other = [];
    for (const v of voiceState.voices) {
      if (v.gender === "female") female.push(v);
      else if (v.gender === "male") male.push(v);
      else other.push(v);
    }
    return { female, male, other };
  }, [voiceState.voices]);

  const handleSelectChange = useCallback(
    async (event) => {
      const nextSpeaker = event.target.value;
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
    [voiceState, session, coreApi],
  );

  return (
    <section className="settings-section">
      <h4 className="settings-section-title">朗读音色（豆包语音）</h4>
      <div className="startup-toggle-row">
        <span className="startup-toggle-label">豆包朗读音色</span>
        <select
          className="app-icon-select"
          value={voiceState.selectedSpeaker}
          onChange={handleSelectChange}
          disabled={loading || saving || !canSync}
          title="选择火山引擎豆包语音合成音色（账号级跨端同步）"
        >
          <option value="">
            跟随服务端默认（{defaultVoice ? defaultVoice.name : voiceState.defaultSpeaker}）
          </option>
          {groupedVoices.female.length > 0 ? (
            <optgroup label="女声">
              {groupedVoices.female.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}{v.style ? ` · ${v.style}` : ""}
                </option>
              ))}
            </optgroup>
          ) : null}
          {groupedVoices.male.length > 0 ? (
            <optgroup label="男声">
              {groupedVoices.male.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}{v.style ? ` · ${v.style}` : ""}
                </option>
              ))}
            </optgroup>
          ) : null}
          {groupedVoices.other.length > 0 ? (
            <optgroup label="其他">
              {groupedVoices.other.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}{v.style ? ` · ${v.style}` : ""}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        <span className="conversation-meta startup-toggle-status">
          {saving ? "保存中…" : statusMsg}
        </span>
      </div>
      <p className="settings-section-desc">
        按账号跨端保存（Web / 桌面端 / 移动端同步），下一次语音合成生效；音色需已在服务端火山账号开通。
        当前生效：{effectiveVoice ? effectiveVoice.name : voiceState.effectiveSpeaker}（{voiceState.effectiveSpeaker}）
        {effectiveVoice?.description ? ` — ${effectiveVoice.description}` : ""}
      </p>
      {voiceState.configured === false ? (
        <p className="settings-section-desc">
          当前服务端尚未配置火山豆包 TTS 凭据，已保存的音色选择将在配置凭据后生效。
        </p>
      ) : null}
      {errorMsg ? (
        <p role="alert" className="settings-section-desc">
          {errorMsg}
        </p>
      ) : null}
    </section>
  );
}
