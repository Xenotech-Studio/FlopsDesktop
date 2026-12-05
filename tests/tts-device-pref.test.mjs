import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { LS_KEYS, CLEARABLE_NAMESPACES, lsGet, lsSet } from "../src/lib/localSettings.js";

function loadGlobalVoiceAudio(globals) {
  const source = fs.readFileSync(path.resolve("src/utils/globalVoiceAudio.js"), "utf8");
  const stripped = source
    .replace(/^import .*;$/gm, "")
    .replace(/^export class GlobalVoiceAudio/m, "class GlobalVoiceAudio")
    .replace(/^export const globalVoiceAudio = new GlobalVoiceAudio\(\);$/m, "");
  const context = {
    console,
    URL,
    Uint8Array,
    Int16Array,
    Float32Array,
    ArrayBuffer,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    createConversationAudioReporter: () => ({ setAudible() {}, release() {} }),
    ...globals,
  };
  vm.runInNewContext(`${stripped}\nthis.GlobalVoiceAudio = GlobalVoiceAudio;`, context);
  return context.GlobalVoiceAudio;
}

function installFakeDesktopEnv() {
  const createdSockets = [];
  const createdSources = [];
  const winListeners = new Map();
  const storageMap = new Map();

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      this.binaryType = "";
      createdSockets.push(this);
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
    triggerOpen() { this.onopen?.(); }
    emitJson(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
    emitPcm(samples = 8) {
      this.onmessage?.({ data: new Int16Array(samples).fill(1200).buffer });
    }
    emitClose() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.();
    }
  }

  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
    }
    resume() {}
    close() { this.state = "closed"; return Promise.resolve(); }
    createBuffer(_ch, len, sr) {
      return {
        duration: len / sr,
        getChannelData: () => new Float32Array(len),
      };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        started: false,
        stopped: false,
        onended: null,
        connect() {},
        start() { this.started = true; },
        stop() { this.stopped = true; },
      };
      createdSources.push(src);
      return src;
    }
  }

  const fakeWindow = {
    location: { protocol: "https:", host: "flops.test" },
    AudioContext: FakeAudioContext,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); },
      removeItem: (k) => { storageMap.delete(k); },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of winListeners.get(type) || []) fn();
    },
  };

  const prevWindow = globalThis.window;
  const prevWS = globalThis.WebSocket;
  globalThis.window = fakeWindow;
  globalThis.WebSocket = FakeWebSocket;

  return {
    createdSockets,
    createdSources,
    fakeWindow,
    FakeWebSocket,
    storageMap,
    restore() {
      globalThis.window = prevWindow;
      globalThis.WebSocket = prevWS;
    },
  };
}

test("Desktop per-device TTS key is under app.* (preserved on clear) and isolated from legacy app.ttsAutoplay", () => {
  const env = installFakeDesktopEnv();
  try {
    assert.equal(LS_KEYS.ttsDeviceEnabled, "app.ttsDeviceEnabled");
    assert.ok(!CLEARABLE_NAMESPACES.includes("app"));

    // Legacy account-synced cache is ignored.
    lsSet(LS_KEYS.ttsAutoplay, "on");
    assert.equal(lsGet(LS_KEYS.ttsDeviceEnabled, "off"), "off");

    lsSet(LS_KEYS.ttsDeviceEnabled, "on");
    assert.equal(lsGet(LS_KEYS.ttsDeviceEnabled, "off"), "on");

    // Source verification: index.js never writes/reads account layout-preferences.tts_autoplay.
    const indexSource = fs.readFileSync(path.resolve("src/index.js"), "utf8");
    assert.ok(!indexSource.includes("p.tts_autoplay"));
    assert.ok(!indexSource.includes("setLayoutPreferences({ tts_autoplay"));
  } finally {
    env.restore();
  }
});

test("GlobalVoiceAudio sends device_id, handles activate/online reconnect, and enforces mic conflict semantics", () => {
  const env = installFakeDesktopEnv();
  try {
    const GlobalVoiceAudio = loadGlobalVoiceAudio({
      window: env.fakeWindow,
      WebSocket: env.FakeWebSocket,
    });
    const audio = new GlobalVoiceAudio();
    const statuses = [];
    const playbacks = [];
    audio.onStatusChange((s) => statuses.push(s));
    audio.onPlaybackChange((p) => playbacks.push(p));

    audio.setInterest(["conv-1"]);
    audio.setFocusedConversation("conv-1");
    audio.connect({ token: "tok", serverBaseUrl: "https://api.flops.test", deviceId: "dev_mac_1" });

    assert.equal(env.createdSockets.length, 1);
    const ws = env.createdSockets[0];
    ws.triggerOpen();
    assert.deepEqual(
      ws.sent.map((s) => JSON.parse(s)),
      [{ type: "register", client: "desktop", conversation_ids: ["conv-1"], device_id: "dev_mac_1" }],
    );

    ws.emitJson({ type: "ready", sample_rate: 24000 });
    ws.emitJson({ type: "channel_status", active: true });
    ws.sent.length = 0;

    // 1. TTS is already playing when mic opens -> immediate stop + stop_playback (winner only).
    ws.emitJson({ type: "speak_start", conversation_id: "conv-1", run_id: "r1", sample_rate: 24000 });
    ws.emitPcm(16);
    assert.equal(env.createdSources.length, 1);
    assert.equal(env.createdSources[0].started, true);
    assert.equal(playbacks.at(-1).playing, true);

    audio.acquireMicGuard("dict-1");
    assert.equal(audio.isMicActive(), true);
    assert.equal(env.createdSources[0].stopped, true);
    assert.equal(playbacks.at(-1).playing, false);
    assert.deepEqual(
      ws.sent.map((s) => JSON.parse(s)),
      [{ type: "stop_playback", conversation_id: "conv-1" }],
    );

    // Remaining PCM of r1 while mic open is dropped.
    ws.emitPcm(16);
    assert.equal(env.createdSources.length, 1);

    // 2. New TTS starts while mic is open -> dropped completely, playing stays false.
    ws.emitJson({ type: "speak_start", conversation_id: "conv-1", run_id: "r2", sample_rate: 24000 });
    ws.emitPcm(16);
    assert.equal(env.createdSources.length, 1);
    assert.equal(playbacks.at(-1).playing, false);

    // 3. Mic closes mid-burst -> remaining r2 PCM still dropped (zero backlog/mid-sentence replay).
    audio.releaseMicGuard("dict-1");
    assert.equal(audio.isMicActive(), false);
    ws.emitPcm(16);
    assert.equal(env.createdSources.length, 1);
    ws.emitJson({ type: "speak_end", conversation_id: "conv-1", run_id: "r2" });

    // 4. New TTS after mic closes -> plays normally!
    ws.emitJson({ type: "speak_start", conversation_id: "conv-1", run_id: "r3", sample_rate: 24000 });
    ws.emitPcm(16);
    assert.equal(env.createdSources.length, 2);
    assert.equal(env.createdSources[1].started, true);
    assert.equal(playbacks.at(-1).playing, true);

    // 5. Suppressed by another device -> playback halts and opening mic does NOT send stop_playback!
    ws.sent.length = 0;
    ws.emitJson({ type: "channel_status", active: false, suppressed_by: "desktop" });
    assert.deepEqual({ ...statuses.at(-1) }, { suppressed: true, suppressedBy: "desktop" });
    assert.equal(env.createdSources[1].stopped, true);
    audio.acquireMicGuard("dict-2");
    assert.deepEqual(ws.sent, []);
    audio.releaseMicGuard("dict-2");

    // 6. Unexpected disconnect + online event -> immediate reconnect + activate support.
    ws.emitClose();
    assert.equal(audio.state, "disconnected");
    env.fakeWindow.dispatch("online");
    assert.equal(env.createdSockets.length, 2);
    const ws2 = env.createdSockets[1];
    ws2.emitJson({ type: "ready", sample_rate: 24000 });
    audio.notifyActive();
    assert.deepEqual(
      ws2.sent.map((s) => JSON.parse(s)),
      [{ type: "activate" }],
    );

    audio.disconnect();
  } finally {
    env.restore();
  }
});
