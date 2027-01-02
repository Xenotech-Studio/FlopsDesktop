import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const webNodeModules = path.resolve(desktopDir, '../FlopsWeb/node_modules');
const desktopNodeModules = path.resolve(desktopDir, 'node_modules');

function resolveDep(name) {
  for (const base of [desktopNodeModules, webNodeModules]) {
    const candidate = path.join(base, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(webNodeModules, name);
}

const conversationAudioRegistry = require(path.join(desktopDir, 'main/conversationAudioRegistry.js'));

async function loadBundledDesktopAudioModules() {
  const esbuild = require(resolveDep('esbuild'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-desktop-conv-audio-test-'));
  const entry = path.join(tmpDir, 'entry.js');
  const outFile = path.join(tmpDir, 'bundle.cjs');
  fs.writeFileSync(
    entry,
    `
    export {
      bindMessageAudioConversationReporter,
      createConversationAudioReporter,
    } from ${JSON.stringify(path.join(desktopDir, 'src/utils/conversationAudio.js'))};
    export { GlobalVoiceAudio } from ${JSON.stringify(path.join(desktopDir, 'src/utils/globalVoiceAudio.js'))};
    export { messageAudioController } from ${JSON.stringify(path.join(desktopDir, 'src/flops-chat-ui/tts/messageAudioController.js'))};
    export { TTS_STREAM_FRAME_JSON, TTS_STREAM_FRAME_PCM } from ${JSON.stringify(path.join(desktopDir, 'src/flops-chat-ui/tts/ttsStreamProtocol.js'))};
    `,
    'utf8',
  );
  await esbuild.build({
    entryPoints: [entry],
    outfile: outFile,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.js': 'jsx' },
    nodePaths: [desktopNodeModules, webNodeModules],
  });
  const mod = require(outFile);
  return {
    mod,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function makeFrame(type, payloadBytes) {
  const out = new Uint8Array(5 + payloadBytes.length);
  out[0] = type;
  const view = new DataView(out.buffer);
  view.setUint32(1, payloadBytes.length, false);
  out.set(payloadBytes, 5);
  return out;
}

function makeJsonFrame(TTS_STREAM_FRAME_JSON, obj) {
  return makeFrame(TTS_STREAM_FRAME_JSON, new TextEncoder().encode(JSON.stringify(obj)));
}

function makePcmFrame(TTS_STREAM_FRAME_PCM, samples = 480) {
  return makeFrame(TTS_STREAM_FRAME_PCM, new Uint8Array(samples * 2));
}

function makeStreamResponse(chunks, signal = null) {
  let idx = 0;
  return {
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (signal?.aborted) {
              const err = new Error('aborted');
              err.name = 'AbortError';
              throw err;
            }
            if (idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[idx++] };
          },
          cancel() {},
        };
      },
    },
  };
}

class MockAudioContext {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.destination = {};
  }
  resume() {
    return Promise.resolve();
  }
  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return {
      duration: length / sampleRate,
      getChannelData: () => data,
    };
  }
  async decodeAudioData() {
    return { duration: 4.0, numberOfChannels: 1, sampleRate: 24000 };
  }
  createBufferSource() {
    return {
      buffer: null,
      onended: null,
      connect() {},
      start() {},
      stop() {},
    };
  }
}

class MockHtmlAudio {
  constructor(src) {
    this.src = src;
    this.paused = true;
    this.ended = false;
    this.currentTime = 0;
    this.duration = 5.0;
    this.playbackRate = 1.0;
    this.preservesPitch = true;
    this.onended = null;
    this.onerror = null;
    this.onloadedmetadata = null;
    queueMicrotask(() => this.onloadedmetadata?.());
  }
  async play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
}

function waitMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test('conversationAudio tab indicator tracks all 4 TTS modes (stream, selection/drag, cached, live), conversation switch, pause/resume/stop, and multi-source', async () => {
  const { mod, cleanup } = await loadBundledDesktopAudioModules();
  const {
    bindMessageAudioConversationReporter,
    createConversationAudioReporter,
    GlobalVoiceAudio,
    messageAudioController,
    TTS_STREAM_FRAME_JSON,
    TTS_STREAM_FRAME_PCM,
  } = mod;

  const prevWindow = globalThis.window;
  const prevAudio = globalThis.Audio;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const events = [];
  conversationAudioRegistry.clear();
  const mockApi = {
    report: (payload) => {
      conversationAudioRegistry.report({ ...payload, ownerId: 'renderer:test' });
    },
    release: (sourceId) => {
      conversationAudioRegistry.release(sourceId);
    },
  };
  const fakeWindow = {
    AudioContext: MockAudioContext,
    flopsCore: { conversationAudio: mockApi },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = fakeWindow;
  globalThis.Audio = MockHtmlAudio;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const unbind = bindMessageAudioConversationReporter(messageAudioController, {
    getApi: () => mockApi,
  });

  const isConvAudible = (cid) => Boolean(conversationAudioRegistry.snapshot().conversations[cid]?.audible);

  try {
    // 1) Mode 1: On-demand streaming (`stream`) in conv-a
    let holdResolve;
    const holdPromise = new Promise((r) => { holdResolve = r; });
    const streamChunks = [
      makeJsonFrame(TTS_STREAM_FRAME_JSON, { type: 'ready', sample_rate: 24000 }),
      makeJsonFrame(TTS_STREAM_FRAME_JSON, {
        type: 'sync',
        units: [{ u: 0, seg: 0, block_idx: 0, raw_start: 0, raw_end: 10, start_ms: 0, end_ms: 3000, precision: 'sentence_pcm' }],
      }),
      makePcmFrame(TTS_STREAM_FRAME_PCM, 2400),
    ];
    let chunkIdx = 0;
    const streamingPlay = messageAudioController.toggleMessage({
      key: 'conv-a:r1',
      conversationId: 'conv-a',
      msgId: 'm1',
      runId: 'r1',
      audio: null,
      requestSynthesizeStream: async ({ signal }) => ({
        ok: true,
        body: {
          getReader() {
            return {
              async read() {
                if (signal?.aborted) {
                  const e = new Error('aborted');
                  e.name = 'AbortError';
                  throw e;
                }
                if (chunkIdx < streamChunks.length) {
                  return { done: false, value: streamChunks[chunkIdx++] };
                }
                await holdPromise;
                return { done: true, value: undefined };
              },
              cancel() {},
            };
          },
        },
      }),
    });

    await waitMs(40);
    assert.equal(messageAudioController.getSnapshot().mode, 'stream');
    assert.equal(messageAudioController.getSnapshot().state, 'playing');
    assert.equal(isConvAudible('conv-a'), true, 'on-demand stream must mark conv-a tab audible');
    assert.equal(isConvAudible('conv-b'), false, 'unrelated conv-b must not be audible');

    // Pause -> audible turns off after registry debounce; Resume -> turns back on synchronously
    messageAudioController.pause();
    assert.equal(messageAudioController.getSnapshot().state, 'paused');
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-a'), false, 'paused stream must clear tab speaker');

    messageAudioController.resume();
    assert.equal(messageAudioController.getSnapshot().state, 'playing');
    assert.equal(isConvAudible('conv-a'), true, 'resumed stream must restore tab speaker synchronously');

    // Stop -> clears speaker
    holdResolve();
    messageAudioController.stop();
    await streamingPlay;
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-a'), false, 'stopped stream must clear tab speaker');

    // 2) Mode 2: Selection / drag-to-seek (`selection`) in conv-a, switching active view to conv-b
    let selHoldResolve;
    const selHold = new Promise((r) => { selHoldResolve = r; });
    const selChunks = [
      makeJsonFrame(TTS_STREAM_FRAME_JSON, { type: 'ready', sample_rate: 24000 }),
      makePcmFrame(TTS_STREAM_FRAME_PCM, 2400),
    ];
    let selIdx = 0;
    const selPlay = messageAudioController.playFromOffset({
      key: 'conv-a:r1',
      conversationId: 'conv-a',
      msgId: 'm1',
      runId: 'r1',
      audio: null,
      blockIdx: 0,
      rawStart: 0,
      rawMarkdown: '拖拽定位后的选区朗读测试。',
      requestSynthesizeSelectionStream: async ({ signal }) => ({
        ok: true,
        body: {
          getReader() {
            return {
              async read() {
                if (signal?.aborted) {
                  const e = new Error('aborted');
                  e.name = 'AbortError';
                  throw e;
                }
                if (selIdx < selChunks.length) return { done: false, value: selChunks[selIdx++] };
                await selHold;
                return { done: true, value: undefined };
              },
              cancel() {},
            };
          },
        },
      }),
    });
    await waitMs(40);
    assert.equal(messageAudioController.getSnapshot().mode, 'selection');
    assert.equal(isConvAudible('conv-a'), true, 'selection/drag stream must mark conv-a audible');
    assert.equal(isConvAudible('conv-b'), false);

    // 3) Switching playback directly from conv-a to conv-b (Mode 3: cached playback) -> clears conv-a, lights conv-b
    selHoldResolve();
    await messageAudioController.toggleMessage({
      key: 'conv-b:r2',
      conversationId: 'conv-b',
      msgId: 'm2',
      runId: 'r2',
      audio: { segments: ['https://cos.example/cached-b.mp3'], encrypted: false },
    });
    await selPlay;
    await waitMs(20);
    assert.equal(messageAudioController.getSnapshot().mode, 'cached');
    assert.equal(messageAudioController.getSnapshot().state, 'playing');
    assert.equal(isConvAudible('conv-b'), true, 'cached playback must mark conv-b audible');
    assert.equal(isConvAudible('conv-a'), false, 'switching playback to conv-b must immediately clear conv-a');

    // Multi-source coexistence: embedded media in conv-b + TTS in conv-b
    const embeddedMedia = createConversationAudioReporter('media', 'conv-b');
    embeddedMedia.setAudible(true);
    messageAudioController.stop();
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-b'), true, 'embedded media must keep conv-b audible after TTS stops');
    embeddedMedia.setAudible(false);
    embeddedMedia.release();
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-b'), false, 'conv-b clears once all audio sources stop');

    // 4) Mode 4: Live streaming (`GlobalVoiceAudio`) in conv-a, then switching focused tab to conv-b
    const live = new GlobalVoiceAudio();
    live._audioCtx = new MockAudioContext();
    live.setConversationSpeechRate('conv-a', 50); // 1.5x
    live.setConversationSpeechRate('conv-b', 0);  // 1.0x
    live.setFocusedConversation('conv-a');
    live._onWsMessage({
      data: JSON.stringify({
        type: 'speak_start',
        conversation_id: 'conv-a',
        run_id: 'r-live-a',
        seg: 0,
        sample_rate: 24000,
        speech_rate: 0,
      }),
    });
    live._onWsMessage({ data: new Uint8Array(2400 * 2).buffer });
    assert.equal(isConvAudible('conv-a'), true, 'live playback must mark conv-a audible');
    assert.equal(isConvAudible('conv-b'), false);
    assert.equal(live._targetSpeechRate, 50, 'conv-a live playback must use conv-a speech rate (50)');

    // Switch focused tab to conv-b while conv-a live audio continues ->
    // conv-a MUST stay marked, NOT conv-b, and conv-b rate sync MUST NOT overwrite conv-a's 50!
    live.setFocusedConversation('conv-b');
    live.setConversationSpeechRate('conv-b', 0);
    assert.equal(live._targetSpeechRate, 50, 'switching to conv-b must not overwrite conv-a live speech rate');
    live._onWsMessage({ data: new Uint8Array(2400 * 2).buffer });
    assert.equal(isConvAudible('conv-a'), true, 'switching tab to conv-b must keep original conv-a audible');
    assert.equal(isConvAudible('conv-b'), false, 'newly focused conv-b must NOT be wrongly marked audible');

    // Burst 0 ends & drains (e.g. tool call in progress), then SAME run_id emits Burst 1 while still on conv-b ->
    // must continue belonging to conv-a, stay audible on conv-a Tab, and keep conv-a's 50 speech rate!
    live._onWsMessage({ data: JSON.stringify({ type: 'speak_end' }) });
    live._setPlaying(false);
    live._stopConversationAudioIndicator();
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-a'), false, 'drained inter-burst gap clears indicator until next burst arrives');

    live._onWsMessage({
      data: JSON.stringify({
        type: 'speak_start',
        conversation_id: 'conv-a',
        run_id: 'r-live-a',
        seg: 1,
        sample_rate: 24000,
        speech_rate: 0,
      }),
    });
    live._onWsMessage({ data: new Uint8Array(2400 * 2).buffer });
    assert.equal(live._audible, true, 'subsequent burst of same run_id must continue playing for conv-a');
    assert.equal(live._targetSpeechRate, 50, 'subsequent burst of same run_id must preserve conv-a speech rate');
    assert.equal(isConvAudible('conv-a'), true, 'subsequent burst must re-light original conv-a tab indicator');
    assert.equal(isConvAudible('conv-b'), false, 'subsequent burst must not mark conv-b audible');

    // Pause live -> clears conv-a; Resume live -> restores conv-a (not conv-b!)
    live.pause();
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-a'), false, 'pausing live playback must clear conv-a');
    live.resume();
    assert.equal(isConvAudible('conv-a'), true, 'resuming live playback must mark conv-a audible again');
    assert.equal(isConvAudible('conv-b'), false);

    // Stop live for conv-b (unrelated) must NOT stop conv-a!
    live.stopForConversation('conv-b');
    assert.equal(live._playing, true, 'stopForConversation(conv-b) must not disturb conv-a');
    assert.equal(isConvAudible('conv-a'), true);

    // Closing conv-a (stopForConversation('conv-a')) stops playback AND clears latched run so future bursts stay silent
    live.stopForConversation('conv-a');
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-a'), false, 'closing conv-a must stop live playback and clear conv-a');
    live._onWsMessage({
      data: JSON.stringify({
        type: 'speak_start',
        conversation_id: 'conv-a',
        run_id: 'r-live-a',
        seg: 2,
        sample_rate: 24000,
      }),
    });
    live._onWsMessage({ data: new Uint8Array(2400 * 2).buffer });
    assert.equal(live._audible, false, 'after closing conv-a, subsequent bursts of closed run must stay silent');
    assert.equal(isConvAudible('conv-a'), false);

    // Background brand-new run_id in conv-a while focused on conv-b must NOT intrude
    live._onWsMessage({
      data: JSON.stringify({
        type: 'speak_start',
        conversation_id: 'conv-a',
        run_id: 'r-live-bg-new',
        seg: 0,
        sample_rate: 24000,
      }),
    });
    assert.equal(live._audible, false, 'unrelated background run in conv-a must stay silent while focused on conv-b');

    // Mic guard protects dictation capture: stops live & clears latched run
    live.setFocusedConversation('conv-a');
    live._onWsMessage({
      data: JSON.stringify({
        type: 'speak_start',
        conversation_id: 'conv-a',
        run_id: 'r-live-mic',
        seg: 0,
        sample_rate: 24000,
      }),
    });
    live._onWsMessage({ data: new Uint8Array(2400 * 2).buffer });
    assert.equal(isConvAudible('conv-a'), true);
    live.acquireMicGuard('dictation-1');
    await waitMs(conversationAudioRegistry.DEBOUNCE_MS + 40);
    assert.equal(isConvAudible('conv-a'), false, 'mic guard must halt live playback');
    live.releaseMicGuard('dictation-1');
    live.setFocusedConversation('conv-b');
    live._onWsMessage({
      data: JSON.stringify({
        type: 'speak_start',
        conversation_id: 'conv-a',
        run_id: 'r-live-mic',
        seg: 1,
        sample_rate: 24000,
      }),
    });
    assert.equal(live._audible, false, 'mic guard must clear latched run so post-mic bursts do not bleed back');

    // 5) Error state must NEVER leave stale audible indicator
    await messageAudioController.playSelection({
      key: 'conv-c:r3',
      conversationId: 'conv-c',
      msgId: 'm3',
      runId: 'r3',
      audio: null,
      selection: { exact: '测试失败', blockIdx: 0, rawStart: 0, rawEnd: 4 },
      rawMarkdown: '测试失败',
      requestSynthesizeSelectionStream: async () => {
        throw new Error('synth error');
      },
    });
    assert.equal(isConvAudible('conv-c'), false, 'failed TTS must never mark conv-c audible');
    assert.equal(events.length, 0);
  } finally {
    unbind();
    messageAudioController.stop();
    conversationAudioRegistry.clear();
    globalThis.window = prevWindow;
    globalThis.Audio = prevAudio;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    cleanup();
  }
});
