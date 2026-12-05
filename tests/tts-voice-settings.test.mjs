import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TTS_SPEAKER,
  TTS_SPEAKER_PREF_KEY,
  fetchTtsVoicesState,
  saveTtsSpeakerPreference,
} from "../src/utils/ttsVoices.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("Desktop fetchTtsVoicesState calls server /api/tts/voices with bearer token and falls back to coreApi", async () => {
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
          configured: false,
          default_speaker: DEFAULT_TTS_SPEAKER,
          selected_speaker: "zh_male_wennuanahu_moon_bigtts",
          voices: [
            { id: DEFAULT_TTS_SPEAKER, name: "弯弯小何", gender: "female", is_default: true },
            { id: "zh_male_wennuanahu_moon_bigtts", name: "温暖阿虎", gender: "male" },
          ],
        }),
      };
    },
  });
  assert.deepEqual(calls, [
    { url: "https://flops.example.com/api/tts/voices", auth: "Bearer desktop-tok" },
  ]);
  assert.equal(state.configured, false);
  assert.equal(state.effectiveSpeaker, "zh_male_wennuanahu_moon_bigtts");

  const fallback = await fetchTtsVoicesState({
    session,
    coreApi: {
      async getLayoutPreferences() {
        return { preferences: { [TTS_SPEAKER_PREF_KEY]: "zh_female_cancan_mars_bigtts" } };
      },
    },
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(fallback.selectedSpeaker, "zh_female_cancan_mars_bigtts");
  assert.equal(fallback.effectiveSpeaker, "zh_female_cancan_mars_bigtts");
});

test("Desktop saveTtsSpeakerPreference writes tts_speaker via coreApi and falls back to HTTP POST", async () => {
  const coreCalls = [];
  const saved = await saveTtsSpeakerPreference("zh_male_yangguangqingnian_moon_bigtts", {
    coreApi: {
      async setLayoutPreferences(patch) {
        coreCalls.push(patch);
        return { ok: true };
      },
    },
  });
  assert.equal(saved, "zh_male_yangguangqingnian_moon_bigtts");
  assert.deepEqual(coreCalls, [{ tts_speaker: "zh_male_yangguangqingnian_moon_bigtts" }]);

  const httpCalls = [];
  const cleared = await saveTtsSpeakerPreference("", {
    session: { server_base_url: "https://flops.example.com", access_token: "tok" },
    fetchImpl: async (url, init) => {
      httpCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return { ok: true };
    },
  });
  assert.equal(cleared, "");
  assert.deepEqual(httpCalls, [
    {
      url: "https://flops.example.com/api/user/layout-preferences",
      method: "POST",
      body: { tts_speaker: "" },
    },
  ]);
});

test("SettingsTab mounts TtsVoiceSettings with coreApi and session", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/components/SettingsTab.jsx"), "utf8");
  assert.match(src, /import TtsVoiceSettings from "\.\/TtsVoiceSettings\.jsx";/);
  assert.match(src, /<TtsVoiceSettings coreApi=\{coreApi\} session=\{session\} \/>/);
});

test("Desktop TtsVoiceSettings shows effective default directly as an ordinary option", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/components/TtsVoiceSettings.jsx"), "utf8");
  assert.match(src, /value=\{voiceState\.effectiveSpeaker\}/);
  assert.doesNotMatch(src, /跟随服务端默认|服务端默认/);
  const utilSrc = fs.readFileSync(path.join(__dirname, "../src/utils/ttsVoices.js"), "utf8");
  assert.doesNotMatch(utilSrc, /默认音色/);
});
