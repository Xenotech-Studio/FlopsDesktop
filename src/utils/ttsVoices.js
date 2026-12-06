/**
 * Desktop 端朗读音色目录与账号级偏好（layout-preferences.tts_speaker）读写工具。
 *
 * 全端仅开放两个固定音色选项：
 * - 音色 A：`zh_female_cancan_uranus_bigtts`（知性灿灿 2.0，默认回退）
 * - 音色 B：`zh_male_m191_uranus_bigtts`（云舟 2.0）
 *
 * 桌面端渲染进程与远端后端不同源：直连 HTTP 走 `session.server_base_url` + Bearer Token；
 * 写偏好优先复用 `coreApi.setLayoutPreferences`（与 token 用量/币种偏好同链路），不可用时回退直连 POST。
 */

export const TTS_SPEECH_RATE_PREF_KEY = "tts_speech_rate";
export const TTS_SPEECH_RATE_MIN = -50;
export const TTS_SPEECH_RATE_MAX = 100;

export function isTtsSpeechRate(value) {
  return Number.isInteger(value) && value >= TTS_SPEECH_RATE_MIN && value <= TTS_SPEECH_RATE_MAX;
}

export const TTS_SPEAKER_PREF_KEY = "tts_speaker";
export const VOICE_A_SPEAKER_ID = "zh_female_cancan_uranus_bigtts";
export const VOICE_B_SPEAKER_ID = "zh_male_m191_uranus_bigtts";
export const DEFAULT_TTS_SPEAKER = VOICE_A_SPEAKER_ID;

export const FALLBACK_TTS_VOICES = Object.freeze([
  {
    id: VOICE_A_SPEAKER_ID,
    name: "音色 A",
    gender: "female",
    language: "zh/en",
    style: "",
    description: "",
    isDefault: true,
  },
  {
    id: VOICE_B_SPEAKER_ID,
    name: "音色 B",
    gender: "male",
    language: "zh/en",
    style: "",
    description: "",
    isDefault: false,
  },
]);

const VALID_SPEAKER_IDS = new Set([VOICE_A_SPEAKER_ID, VOICE_B_SPEAKER_ID]);

function normalizeBaseUrl(session) {
  return String(session?.server_base_url || "").trim().replace(/\/+$/, "");
}

function authHeadersFor(session) {
  const token = String(session?.access_token || "").trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function normalizeVoiceList(rawVoices) {
  const byId = new Map();
  if (Array.isArray(rawVoices)) {
    for (const item of rawVoices) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.id || "").trim();
      if (VALID_SPEAKER_IDS.has(id) && !byId.has(id)) {
        byId.set(id, item);
      }
    }
  }
  return FALLBACK_TTS_VOICES.map((canonical) => {
    const serverItem = byId.get(canonical.id);
    return {
      ...canonical,
      name:
        serverItem && typeof serverItem.name === "string" && serverItem.name.trim()
          ? serverItem.name.trim()
          : canonical.name,
      isDefault: canonical.id === DEFAULT_TTS_SPEAKER,
    };
  });
}

export function normalizeSelectedSpeaker(raw) {
  const candidate = typeof raw === "string" ? raw.trim() : "";
  if (!candidate || candidate.toLowerCase() === "default") return "";
  return VALID_SPEAKER_IDS.has(candidate) ? candidate : "";
}

export function normalizeTtsVoicesState(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const voices = normalizeVoiceList(data.voices);
  const defaultSpeaker = DEFAULT_TTS_SPEAKER;
  const selectedSpeaker = normalizeSelectedSpeaker(data.selected_speaker);
  const effectiveSpeaker = selectedSpeaker || defaultSpeaker;
  return {
    configured: typeof data.configured === "boolean" ? data.configured : null,
    resourceId: String(data.resource_id || "seed-tts-2.0"),
    defaultSpeaker,
    selectedSpeaker,
    effectiveSpeaker,
    speechRate: isTtsSpeechRate(data.effective_speech_rate) ? data.effective_speech_rate : null,
    voices,
  };
}

export function findVoiceById(voices, speakerId) {
  return (voices || []).find((v) => v.id === speakerId) || null;
}

export async function fetchTtsVoicesState({ session, coreApi, fetchImpl = fetch } = {}) {
  const base = normalizeBaseUrl(session);
  const headers = authHeadersFor(session);

  if (base && headers.Authorization) {
    try {
      const res = await fetchImpl(`${base}/api/tts/voices`, { headers });
      if (res.ok) {
        const payload = await res.json();
        return normalizeTtsVoicesState(payload);
      }
    } catch {
      /* 回退到 layout-preferences + 固定 A/B 目录 */
    }
  }

  let selectedFromPrefs = "";
  if (coreApi && typeof coreApi.getLayoutPreferences === "function") {
    try {
      const res = await coreApi.getLayoutPreferences();
      const prefs = res?.preferences || res;
      if (prefs && typeof prefs === "object" && typeof prefs[TTS_SPEAKER_PREF_KEY] === "string") {
        selectedFromPrefs = prefs[TTS_SPEAKER_PREF_KEY];
      }
    } catch {
      /* ignore */
    }
  } else if (base && headers.Authorization) {
    try {
      const prefRes = await fetchImpl(`${base}/api/user/layout-preferences`, { headers });
      if (prefRes.ok) {
        const prefs = await prefRes.json();
        if (prefs && typeof prefs === "object" && typeof prefs[TTS_SPEAKER_PREF_KEY] === "string") {
          selectedFromPrefs = prefs[TTS_SPEAKER_PREF_KEY];
        }
      }
    } catch {
      /* ignore */
    }
  }

  return normalizeTtsVoicesState({
    default_speaker: DEFAULT_TTS_SPEAKER,
    selected_speaker: selectedFromPrefs,
    voices: FALLBACK_TTS_VOICES,
  });
}

export async function saveTtsSpeakerPreference(
  speaker,
  { session, coreApi, fetchImpl = fetch } = {},
) {
  const value = normalizeSelectedSpeaker(speaker) || DEFAULT_TTS_SPEAKER;
  return saveTtsPreference(TTS_SPEAKER_PREF_KEY, value, { session, coreApi, fetchImpl });
}

export function saveTtsSpeechRatePreference(value, options) {
  if (!isTtsSpeechRate(value)) throw new RangeError("语速必须是 -50 到 100 的整数");
  return saveTtsPreference(TTS_SPEECH_RATE_PREF_KEY, value, options);
}

async function saveTtsPreference(key, value, { session, coreApi, fetchImpl = fetch } = {}) {
  if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
    const res = await coreApi.setLayoutPreferences({ [key]: value });
    if (res && res.ok === false) {
      throw new Error(res.error || "保存失败");
    }
    return value;
  }

  const base = normalizeBaseUrl(session);
  const headers = authHeadersFor(session);
  if (!base || !headers.Authorization) {
    throw new Error("未登录或缺少服务地址");
  }
  const res = await fetchImpl(`${base}/api/user/layout-preferences`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ [key]: value }),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return value;
}
