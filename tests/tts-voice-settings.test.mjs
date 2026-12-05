import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TTS_SPEAKER,
  TTS_SPEAKER_PREF_KEY,
  VOICE_A_SPEAKER_ID,
  VOICE_B_SPEAKER_ID,
  fetchTtsVoicesState,
  normalizeTtsVoicesState,
  saveTtsSpeakerPreference,
} from "../src/utils/ttsVoices.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("Desktop exposes only Voice A / B and falls back empty or legacy speakers to Voice A", async () => {
  assert.equal(VOICE_A_SPEAKER_ID, "zh_female_cancan_uranus_bigtts");
  assert.equal(VOICE_B_SPEAKER_ID, "zh_male_m191_uranus_bigtts");
  assert.equal(DEFAULT_TTS_SPEAKER, VOICE_A_SPEAKER_ID);

  const calls = [];
  const session = {
    server_base_url: "https://flops.example.com/",
    access_token: "desktop-tok",
  };
  const state = await fetchTtsVoicesState({
    session,
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init?.headers?.Authorization });
      return {
        ok: true,
        json: async () => ({
          configured: true,
          default_speaker: VOICE_A_SPEAKER_ID,
          selected_speaker: VOICE_B_SPEAKER_ID,
          voices: [
            { id: VOICE_A_SPEAKER_ID, name: "音色 A", is_default: true },
            { id: VOICE_B_SPEAKER_ID, name: "音色 B", is_default: false },
            { id: "zh_female_vv_uranus_bigtts", name: "Vivi 2.0" },
          ],
        }),
      };
    },
  });
  assert.deepEqual(calls, [
    { url: "https://flops.example.com/api/tts/voices", auth: "Bearer desktop-tok" },
  ]);
  assert.equal(state.configured, true);
  assert.equal(state.effectiveSpeaker, VOICE_B_SPEAKER_ID);
  assert.deepEqual(
    state.voices.map((v) => [v.id, v.name]),
    [
      [VOICE_A_SPEAKER_ID, "音色 A"],
      [VOICE_B_SPEAKER_ID, "音色 B"],
    ],
  );

  // Fallback on 404: valid Voice B preserved; legacy speaker deterministically falls back to Voice A
  const fallbackB = await fetchTtsVoicesState({
    session,
    coreApi: {
      async getLayoutPreferences() {
        return { preferences: { [TTS_SPEAKER_PREF_KEY]: VOICE_B_SPEAKER_ID } };
      },
    },
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(fallbackB.selectedSpeaker, VOICE_B_SPEAKER_ID);
  assert.equal(fallbackB.effectiveSpeaker, VOICE_B_SPEAKER_ID);

  const fallbackLegacy = normalizeTtsVoicesState({
    default_speaker: "zh_female_vv_uranus_bigtts",
    selected_speaker: "zh_female_vv_uranus_bigtts",
    voices: [{ id: "zh_female_vv_uranus_bigtts", name: "Vivi 2.0" }],
  });
  assert.equal(fallbackLegacy.selectedSpeaker, "");
  assert.equal(fallbackLegacy.effectiveSpeaker, VOICE_A_SPEAKER_ID);
  assert.equal(fallbackLegacy.voices.length, 2);
});

test("Desktop saveTtsSpeakerPreference writes A/B via coreApi and falls back to HTTP POST", async () => {
  const coreCalls = [];
  const saved = await saveTtsSpeakerPreference(VOICE_B_SPEAKER_ID, {
    coreApi: {
      async setLayoutPreferences(patch) {
        coreCalls.push(patch);
        return { ok: true };
      },
    },
  });
  assert.equal(saved, VOICE_B_SPEAKER_ID);
  assert.deepEqual(coreCalls, [{ tts_speaker: VOICE_B_SPEAKER_ID }]);

  const httpCalls = [];
  const savedA = await saveTtsSpeakerPreference(VOICE_A_SPEAKER_ID, {
    session: { server_base_url: "https://flops.example.com", access_token: "tok" },
    fetchImpl: async (url, init) => {
      httpCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return { ok: true };
    },
  });
  assert.equal(savedA, VOICE_A_SPEAKER_ID);
  assert.deepEqual(httpCalls, [
    {
      url: "https://flops.example.com/api/user/layout-preferences",
      method: "POST",
      body: { tts_speaker: VOICE_A_SPEAKER_ID },
    },
  ]);
});

test("SettingsTab mounts TtsVoiceSettings with coreApi and session", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/components/SettingsTab.jsx"), "utf8");
  assert.match(src, /import TtsVoiceSettings from "\.\/TtsVoiceSettings\.jsx";/);
  assert.match(src, /<TtsVoiceSettings coreApi=\{coreApi\} session=\{session\} \/>/);
});

test("Desktop TtsVoiceSettings renders flat Voice A / B options cleanly", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/components/TtsVoiceSettings.jsx"), "utf8");
  assert.match(src, /value=\{voiceState\.effectiveSpeaker\}/);
  assert.doesNotMatch(src, /跟随服务端默认|服务端默认/);
  assert.doesNotMatch(src, /<optgroup/);
});
