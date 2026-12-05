/**
 * Desktop 端火山引擎豆包朗读音色目录与账号级偏好（layout-preferences.tts_speaker）读写工具。
 *
 * 桌面端渲染进程与远端后端不同源：直连 HTTP 走 `session.server_base_url` + Bearer Token；
 * 写偏好优先复用 `coreApi.setLayoutPreferences`（与 token 用量/币种偏好同链路），不可用时回退直连 POST。
 */

export const TTS_SPEAKER_PREF_KEY = "tts_speaker";
export const DEFAULT_TTS_SPEAKER = "zh_female_wanwanxiaohe_moon_bigtts";

export const FALLBACK_TTS_VOICES = Object.freeze([
  {
    id: "zh_female_wanwanxiaohe_moon_bigtts",
    name: "弯弯小何",
    gender: "female",
    language: "zh",
    style: "台湾腔 · 温柔自然",
    description: "自然亲切，带轻微台湾腔",
  },
  {
    id: "zh_female_shuangkuaisisi_moon_bigtts",
    name: "爽快思思",
    gender: "female",
    language: "zh/en",
    style: "中英双语 · 爽朗自然",
    description: "明快干脆，适合日常问答与双语朗读",
  },
  {
    id: "zh_female_cancan_mars_bigtts",
    name: "灿灿",
    gender: "female",
    language: "zh/en",
    style: "中英双语 · 清晰通用",
    description: "清晰平稳，适合长文本与信息播报",
  },
  {
    id: "zh_female_tianmeixiaoyuan_moon_bigtts",
    name: "甜美小源",
    gender: "female",
    language: "zh",
    style: "清甜亲切",
    description: "语调柔和甜美，适合轻松对话",
  },
  {
    id: "zh_female_linjianvhai_moon_bigtts",
    name: "邻家女孩",
    gender: "female",
    language: "zh",
    style: "温和随和",
    description: "亲和自然，接近日常交谈语气",
  },
  {
    id: "zh_female_gaolengyujie_moon_bigtts",
    name: "高冷御姐",
    gender: "female",
    language: "zh",
    style: "沉稳干练",
    description: "声线克制清晰，偏成熟知性",
  },
  {
    id: "zh_female_qingxinnvsheng_mars_bigtts",
    name: "清新女声",
    gender: "female",
    language: "zh",
    style: "轻快清新",
    description: "干净轻盈，语速听感利落",
  },
  {
    id: "zh_male_wennuanahu_moon_bigtts",
    name: "温暖阿虎",
    gender: "male",
    language: "zh/en",
    style: "中英双语 · 温和沉稳",
    description: "厚实温和，适合长段讲解与陪伴朗读",
  },
  {
    id: "zh_male_yangguangqingnian_moon_bigtts",
    name: "阳光青年",
    gender: "male",
    language: "zh",
    style: "明亮自然",
    description: "年轻有朝气，吐字清晰",
  },
  {
    id: "zh_male_shaonianzixin_moon_bigtts",
    name: "少年梓辛",
    gender: "male",
    language: "zh",
    style: "清澈年轻",
    description: "轻快干净的少年声线",
  },
  {
    id: "zh_male_aojiaobazong_moon_bigtts",
    name: "傲娇霸总",
    gender: "male",
    language: "zh",
    style: "低沉磁性",
    description: "低沉果断，语气带角色辨识度",
  },
  {
    id: "zh_male_jingqiangkanye_moon_bigtts",
    name: "京腔侃爷",
    gender: "male",
    language: "zh",
    style: "北京腔 · 轻松健谈",
    description: "带京味儿口语感，闲聊更生动",
  },
]);

function normalizeBaseUrl(session) {
  return String(session?.server_base_url || "").trim().replace(/\/+$/, "");
}

function authHeadersFor(session) {
  const token = String(session?.access_token || "").trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function normalizeVoiceList(rawVoices, defaultSpeaker = DEFAULT_TTS_SPEAKER) {
  const list = Array.isArray(rawVoices) && rawVoices.length > 0 ? rawVoices : FALLBACK_TTS_VOICES;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(item.name || id),
      gender: item.gender === "male" || item.gender === "female" ? item.gender : "other",
      language: String(item.language || "zh"),
      style: String(item.style || ""),
      description: String(item.description || ""),
      isDefault: Boolean(item.is_default || id === defaultSpeaker),
    });
  }
  const cleanDefault = String(defaultSpeaker || "").trim();
  if (cleanDefault && !seen.has(cleanDefault)) {
    out.unshift({
      id: cleanDefault,
      name: cleanDefault,
      gender: "other",
      language: "zh",
      style: "",
      description: "",
      isDefault: true,
    });
  }
  return out;
}

export function normalizeSelectedSpeaker(raw, voices) {
  const candidate = typeof raw === "string" ? raw.trim() : "";
  if (!candidate || candidate.toLowerCase() === "default") return "";
  const valid = new Set((voices || []).map((v) => v.id));
  return valid.has(candidate) ? candidate : "";
}

export function normalizeTtsVoicesState(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const defaultSpeaker = String(data.default_speaker || DEFAULT_TTS_SPEAKER).trim() || DEFAULT_TTS_SPEAKER;
  const voices = normalizeVoiceList(data.voices, defaultSpeaker);
  const selectedSpeaker = normalizeSelectedSpeaker(data.selected_speaker, voices);
  const effectiveSpeaker = selectedSpeaker || defaultSpeaker;
  return {
    configured: typeof data.configured === "boolean" ? data.configured : null,
    resourceId: String(data.resource_id || "volc.service_type.10029"),
    defaultSpeaker,
    selectedSpeaker,
    effectiveSpeaker,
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
      /* 回退到 layout-preferences + 内置目录 */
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
  const value = typeof speaker === "string" ? speaker.trim() : "";
  if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
    const res = await coreApi.setLayoutPreferences({ [TTS_SPEAKER_PREF_KEY]: value });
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
    body: JSON.stringify({ [TTS_SPEAKER_PREF_KEY]: value }),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return value;
}
