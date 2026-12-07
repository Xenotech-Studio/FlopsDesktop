import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TTS_SPEAKER,
  TTS_SPEAKER_PREF_KEY,
  TTS_SPEECH_RATE_CHECKPOINTS,
  VOICE_A_SPEAKER_ID,
  VOICE_B_SPEAKER_ID,
  createSpeechRateAutoSaver,
  fetchTtsVoicesState,
  normalizeTtsVoicesState,
  saveTtsSpeakerPreference,
  speechRateToProgress,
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

test("Desktop TtsVoiceSettings renders flat Voice A / B options with direct preview", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/components/TtsVoiceSettings.jsx"), "utf8");
  assert.match(src, /voiceState\.effectiveSpeaker === v\.id/);
  assert.match(src, /DesktopTtsPreviewPlayer/);
  assert.match(src, /试听/);
  assert.doesNotMatch(src, /跟随服务端默认|服务端默认/);
  assert.doesNotMatch(src, /<optgroup/);
});

test("Desktop TtsVoiceSettings renders inline auto-saving capsule speech-rate slider with checkpoints", () => {
  assert.deepEqual(
    TTS_SPEECH_RATE_CHECKPOINTS.map((cp) => [cp.value, cp.label]),
    [
      [-50, "0.5倍"],
      [0, "1倍"],
      [50, "1.5倍"],
      [100, "2倍"],
    ],
  );
  assert.equal(speechRateToProgress(-50), 0);
  assert.ok(Math.abs(speechRateToProgress(0) - 1 / 3) < 1e-9);
  assert.ok(Math.abs(speechRateToProgress(50) - 2 / 3) < 1e-9);
  assert.equal(speechRateToProgress(100), 1);

  const jsx = fs.readFileSync(path.join(__dirname, "../src/components/TtsVoiceSettings.jsx"), "utf8");
  const appCss = fs.readFileSync(path.join(__dirname, "../src/app.css"), "utf8");
  const darkCss = fs.readFileSync(path.join(__dirname, "../src/theme-desktop.css"), "utf8");

  assert.match(jsx, /<section className="settings-card">/);
  assert.match(jsx, /htmlFor="tts-speech-rate"/);
  assert.match(jsx, /id="tts-speech-rate"/);
  assert.match(jsx, /type="range"/);
  assert.match(jsx, /min=\{TTS_SPEECH_RATE_MIN\}/);
  assert.match(jsx, /max=\{TTS_SPEECH_RATE_MAX\}/);
  assert.match(jsx, /step=\{1\}/);
  assert.match(jsx, /value=\{speechRate\}/);
  assert.match(jsx, /createSpeechRateAutoSaver/);
  assert.match(jsx, /onPointerUp=\{handleSpeechRateFlush\}/);
  assert.match(jsx, /onTouchEnd=\{handleSpeechRateFlush\}/);
  assert.match(jsx, /onKeyUp=\{handleSpeechRateFlush\}/);
  assert.match(jsx, /onBlur=\{handleSpeechRateFlush\}/);
  assert.match(jsx, /flushOnUnmount\(\)/);
  assert.match(jsx, /settings-speech-rate-retry-btn/);
  assert.match(jsx, /TTS_SPEECH_RATE_CHECKPOINTS/);
  assert.match(jsx, /settings-speech-rate-track/);
  assert.match(jsx, /settings-speech-rate-fill/);
  assert.match(jsx, /settings-speech-rate-checkpoints/);
  assert.match(jsx, /标称/);
  assert.doesNotMatch(jsx, /保存语速/);
  assert.doesNotMatch(jsx, /settings-speech-rate-save-btn/);
  assert.doesNotMatch(jsx, /settings-speech-rate-value/);
  assert.doesNotMatch(jsx, /<datalist/);

  const rowRule = appCss.match(/\.settings-speech-rate-row\s*\{([^}]*)\}/)?.[1] || "";
  assert.doesNotMatch(rowRule, /border:|background:/);
  assert.match(appCss, /\.settings-speech-rate-track\s*\{[\s\S]*?height:\s*26px;[\s\S]*?border-radius:\s*999px;/);
  assert.match(appCss, /\.settings-speech-rate-fill\s*\{[\s\S]*?var\(--rate-progress[\s\S]*?border-radius:\s*999px;[\s\S]*?background:\s*#ffffff;/);
  assert.match(appCss, /\.settings-speech-rate-input::-webkit-slider-thumb\s*\{[\s\S]*?opacity:\s*0;/);
  assert.match(appCss, /\.settings-speech-rate-slider:has\(\.settings-speech-rate-input:focus-visible\)\s+\.settings-speech-rate-track/);
  assert.match(appCss, /\.settings-speech-rate-tick\s*\{[\s\S]*?calc\(13px \+ \(100% - 26px\) \* var\(--checkpoint-pos/);
  assert.doesNotMatch(appCss, /\.settings-speech-rate-save-btn/);
  assert.doesNotMatch(appCss, /\.settings-speech-rate-value/);

  assert.doesNotMatch(darkCss, /html\[data-theme="dark"\] \.settings-speech-rate-row/);
  assert.doesNotMatch(darkCss, /\.settings-speech-rate-save-btn/);
  assert.match(darkCss, /html\[data-theme="dark"\] \.settings-speech-rate-track/);
  assert.match(darkCss, /html\[data-theme="dark"\] \.settings-speech-rate-fill\s*\{[\s\S]*?background:\s*var\(--chat-user-bubble-bg\);/);
  assert.match(darkCss, /html\[data-theme="dark"\] \.settings-speech-rate-checkpoint/);
  assert.match(darkCss, /html\[data-theme="dark"\] \.settings-speech-rate-slider:has\(\.settings-speech-rate-input:focus-visible\)/);
  assert.doesNotMatch(darkCss, /\.settings-speech-rate-value/);
});

test("createSpeechRateAutoSaver serializes writes, coalesces rapid drags, handles failures/retry, reset, and unmount flush", async () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  // 1. Debounce coalesces continuous drag; flush sends only the latest value; returning to committed skips save
  {
    const timers = new Map();
    let nextTimerId = 1;
    const saved = [];
    const events = [];
    const saver = createSpeechRateAutoSaver({
      debounceMs: 200,
      setTimer: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => timers.delete(id),
      saveImpl: async (val) => {
        saved.push(val);
      },
      onStateChange: (e) => events.push(e),
    });

    saver.reset(0);
    saver.schedule(10);
    saver.schedule(20);
    saver.schedule(0);
    assert.equal(timers.size, 0);
    assert.deepEqual(saved, []);

    saver.schedule(12);
    saver.schedule(28);
    saver.schedule(35);
    assert.equal(timers.size, 1);
    assert.deepEqual(saved, []);

    saver.flush();
    await flushMicrotasks();
    assert.deepEqual(saved, [35]);
    assert.equal(events[events.length - 1].status, "saved");
    assert.equal(events[events.length - 1].committedRate, 35);
  }

  // 2. Single in-flight coalescing: never fires concurrent out-of-order writes and never falsely reports saved early
  {
    const pending = [];
    const events = [];
    const saver = createSpeechRateAutoSaver({
      saveImpl: (val) =>
        new Promise((resolve, reject) => {
          pending.push({ val, resolve, reject });
        }),
      onStateChange: (e) => events.push(e),
    });

    saver.reset(0);
    saver.schedule(25, { immediate: true });
    await flushMicrotasks();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].val, 25);

    // Rapid updates while 25 is in-flight
    saver.schedule(40);
    saver.schedule(60);
    saver.schedule(80, { immediate: true });
    await flushMicrotasks();
    assert.equal(pending.length, 1, "must serialize: only one in-flight save allowed");

    // Resolve first request (25): must NOT emit saved yet; must immediately chain save for 80
    pending[0].resolve();
    await flushMicrotasks();
    assert.equal(events.some((e) => e.status === "saved"), false, "must not report saved while 80 is pending");
    assert.equal(pending.length, 2);
    assert.equal(pending[1].val, 80);

    pending[1].resolve();
    await flushMicrotasks();
    assert.equal(events[events.length - 1].status, "saved");
    assert.equal(events[events.length - 1].committedRate, 80);
  }

  // 3. Stale failure superseded by newer value is ignored; latest failure surfaces error & retry succeeds
  {
    const pending = [];
    const events = [];
    const saver = createSpeechRateAutoSaver({
      saveImpl: (val) =>
        new Promise((resolve, reject) => {
          pending.push({ val, resolve, reject });
        }),
      onStateChange: (e) => events.push(e),
    });

    saver.reset(0);
    saver.schedule(20, { immediate: true });
    await flushMicrotasks();
    saver.schedule(50);
    pending[0].reject(new Error("临时超时"));
    await flushMicrotasks();
    assert.equal(events.some((e) => e.status === "error"), false, "stale failure must not surface when newer value exists");
    assert.equal(pending.length, 2);
    assert.equal(pending[1].val, 50);

    // Now fail latest (50)
    pending[1].reject(new Error("网络断开"));
    await flushMicrotasks();
    assert.equal(events[events.length - 1].status, "error");
    assert.equal(events[events.length - 1].error, "网络断开");
    assert.equal(events[events.length - 1].committedRate, 0);

    // Passive flush (e.g. blur) does not spam retries; explicit retry() saves 50
    saver.flush();
    await flushMicrotasks();
    assert.equal(pending.length, 2);

    saver.retry();
    await flushMicrotasks();
    assert.equal(pending.length, 3);
    assert.equal(pending[2].val, 50);
    pending[2].resolve();
    await flushMicrotasks();
    assert.equal(events[events.length - 1].status, "saved");
    assert.equal(events[events.length - 1].committedRate, 50);
  }

  // 4. Unmount flushes pending debounced value AND chains final value behind in-flight without post-unmount UI callbacks
  {
    const timers = new Map();
    let tid = 1;
    const saved = [];
    let uiCallbacksAfterUnmount = 0;
    let isUnmounted = false;
    const saver = createSpeechRateAutoSaver({
      setTimer: (fn) => {
        const id = tid++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => timers.delete(id),
      saveImpl: async (val) => {
        saved.push(val);
      },
      onStateChange: () => {
        if (isUnmounted) uiCallbacksAfterUnmount += 1;
      },
    });

    saver.reset(0);
    saver.schedule(75);
    assert.equal(saved.length, 0);
    isUnmounted = true;
    saver.flushOnUnmount();
    await flushMicrotasks();
    assert.deepEqual(saved, [75]);
    assert.equal(uiCallbacksAfterUnmount, 0);
  }

  {
    const pending = [];
    let uiCallbacksAfterUnmount = 0;
    let isUnmounted = false;
    const saver = createSpeechRateAutoSaver({
      saveImpl: (val) =>
        new Promise((resolve) => {
          pending.push({ val, resolve });
        }),
      onStateChange: () => {
        if (isUnmounted) uiCallbacksAfterUnmount += 1;
      },
    });
    saver.reset(0);
    saver.schedule(30, { immediate: true });
    await flushMicrotasks();
    saver.schedule(90);
    isUnmounted = true;
    saver.flushOnUnmount();
    pending[0].resolve();
    await flushMicrotasks();
    assert.equal(pending.length, 2);
    assert.equal(pending[1].val, 90);
    pending[1].resolve();
    await flushMicrotasks();
    assert.equal(uiCallbacksAfterUnmount, 0);
  }

  // 5. Reset (session switch) ignores stale in-flight completion from prior session
  {
    const pending = [];
    const events = [];
    const saver = createSpeechRateAutoSaver({
      saveImpl: (val) =>
        new Promise((resolve) => {
          pending.push({ val, resolve });
        }),
      onStateChange: (e) => events.push(e),
    });
    saver.reset(0);
    saver.schedule(45, { immediate: true });
    await flushMicrotasks();
    saver.reset(-20);
    pending[0].resolve();
    await flushMicrotasks();
    assert.equal(saver.getSnapshot().committedRate, -20);
    assert.equal(events.some((e) => e.status === "saved"), false);
  }
});

test("DesktopTtsPreviewPlayer builds wss preview URL, plays first chunk before done, and stops on switch", async () => {
  const { DesktopTtsPreviewPlayer, buildDesktopTtsPreviewWsUrl } = await import(
    "../src/utils/ttsPreviewPlayer.js"
  );
  const session = {
    server_base_url: "https://flops.xenotech.studio/",
    access_token: "desk-tok",
  };
  assert.equal(
    buildDesktopTtsPreviewWsUrl(session, VOICE_A_SPEAKER_ID),
    `wss://flops.xenotech.studio/api/ws/tts?preview=1&speaker=${VOICE_A_SPEAKER_ID}&access_token=desk-tok`,
  );
  assert.throws(() => buildDesktopTtsPreviewWsUrl(session, "zh_female_vv_uranus_bigtts"));

  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(d) {
      this.sent.push(JSON.parse(d));
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }

  let resumes = 0;
  const starts = [];
  const stops = [];
  class FakeAudioCtx {
    constructor() {
      this.state = "suspended";
      this.currentTime = 0;
      this.destination = {};
    }
    resume() {
      resumes += 1;
      this.state = "running";
      return Promise.resolve();
    }
    createBuffer(_ch, len, sr) {
      return { length: len, sampleRate: sr, copyToChannel() {} };
    }
    createBufferSource() {
      const s = {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start(when) {
          starts.push({ when, len: this.buffer.length });
        },
        stop() {
          stops.push(s);
        },
      };
      return s;
    }
    close() {
      this.state = "closed";
    }
  }

  const states = [];
  const errors = [];
  const player = new DesktopTtsPreviewPlayer({
    WebSocketImpl: FakeWS,
    AudioContextImpl: FakeAudioCtx,
    onStateChange: (s) => states.push(s),
    onError: (e) => errors.push(e),
  });

  player.start({ session, speaker: VOICE_A_SPEAKER_ID });
  assert.equal(resumes, 1);
  sockets[0].onmessage({ data: JSON.stringify({ type: "ready", sample_rate: 24000 }) });
  assert.deepEqual(sockets[0].sent, [{ type: "preview" }]);
  sockets[0].onmessage({ data: new Uint8Array(960).buffer });
  assert.equal(starts.length, 1);
  assert.equal(states[states.length - 1].state, "playing");

  // Switch mid-stream to Voice B
  player.start({ session, speaker: VOICE_B_SPEAKER_ID });
  assert.equal(stops.length, 1);
  assert.deepEqual(sockets[0].sent[sockets[0].sent.length - 1], { type: "cancel" });
  assert.equal(sockets[0].closed, true);
  assert.equal(sockets.length, 2);

  sockets[1].onmessage({ data: JSON.stringify({ type: "error", message: "合成失败" }) });
  assert.deepEqual(errors, ["合成失败"]);
  assert.equal(states[states.length - 1].state, "idle");
  player.dispose();
});
