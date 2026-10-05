/**
 * 待命唤醒后一轮的断句单测：唤醒这一轮「说完即自动发送」，断句阈值（turnConfig.WAKE_TURN_SILENCE_MS）
 * 必须容得下说话中途停下来想词——否则半句话会被当成说完直接发出去（真机反馈过）。
 *
 * 用假 WebSocket 驱动 VoiceDictationSession 的连续 VAD（与 startWakeTurn 同参数），断言：
 *  - 3s 的想词停顿不断句，整句只开一段识别、只发一次 finish、只回调一次定稿；
 *  - 定稿后会话被收掉（store 在 onSegmentEnd 里 cancel），之后再有人说话也不会开第二段（不会重复发送）；
 *  - 普通听写（不传 vadSilenceMs）仍按原 1.5s 断句，不受影响。
 *
 * 跑法（本仓没有 test runner，用 Node 自带的）：
 *   node --test src/utils/__tests__/wakeTurnVad.test.js
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { VoiceDictationSession, floatTo16kInt16 } from "../voiceDictation.js";
import { WAKE_TURN_MAX_MS, WAKE_TURN_SILENCE_MS } from "../wakeWord/turnConfig.js";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.sentJson = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    if (typeof data === "string") this.sentJson.push(JSON.parse(data).type);
  }
  close() {
    this.readyState = 3;
  }
  serverSays(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}
globalThis.WebSocket = FakeWebSocket;

const RATE = 16000;
const CHUNK = 1600; // 100ms
const speech = () => Float32Array.from({ length: CHUNK }, (_, i) => 0.1 * Math.sin((2 * Math.PI * 220 * i) / RATE));
const silence = () => new Float32Array(CHUNK);

/** 模拟一个已开麦、在录的连续会话（跳过 getUserMedia），feed 走与真实音频回调相同的两步 */
function makeSession({ onSegmentEnd, ...opts }) {
  const calls = { start: 0, end: [] };
  const s = new VoiceDictationSession({
    serverBaseUrl: "http://127.0.0.1:1",
    continuous: true,
    onSegmentStart: () => {
      calls.start += 1;
      // 服务端握手：ready 后才会真的发 finish
      FakeWebSocket.instances.at(-1).serverSays({ type: "ready" });
    },
    onSegmentEnd: (text) => {
      calls.end.push(text);
      onSegmentEnd?.(s, text);
    },
    ...opts,
  });
  s.state = "recording";
  s._micLive = true;
  s._noiseFloor = 0.008 / 3.2;
  const feed = (makeFrame, ms) => {
    for (let t = 0; t < ms; t += 100) {
      if (s.state !== "recording") return;
      const f = makeFrame();
      s._vadFeed(f, RATE);
      s._pushPcm(floatTo16kInt16(f, RATE));
    }
  };
  return { s, calls, feed };
}

const finishCount = () => FakeWebSocket.instances.reduce((n, ws) => n + ws.sentJson.filter((t) => t === "finish").length, 0);

beforeEach(() => {
  FakeWebSocket.instances = [];
});

test("参数：唤醒这一轮断句 ≥ 3s，总时长上限容得下多次停顿", () => {
  assert.ok(WAKE_TURN_SILENCE_MS >= 3000);
  assert.ok(WAKE_TURN_MAX_MS >= 60000);
});

test("唤醒这一轮：3s 想词停顿不断句，整句只开一段、只发一次 finish、只定稿一次", () => {
  const { s, calls, feed } = makeSession({
    vadSilenceMs: WAKE_TURN_SILENCE_MS,
    onSegmentEnd: (sess) => sess.cancel(), // 同 startWakeTurn：定稿即收会话、自动发送
  });
  feed(speech, 1000);
  feed(silence, 3000); // 停下来想词
  assert.equal(finishCount(), 0, "想词停顿不应触发断句");
  feed(speech, 1000);
  feed(silence, WAKE_TURN_SILENCE_MS + 200); // 真说完了
  assert.equal(calls.start, 1);
  assert.equal(finishCount(), 1);

  const ws = FakeWebSocket.instances[0];
  ws.serverSays({ type: "result", text: "帮我查一下明天的天气", last: true });
  ws.serverSays({ type: "done" });
  assert.deepEqual(calls.end, ["帮我查一下明天的天气"]);
  assert.equal(s.state, "closed");

  // 会话已收：之后再有人说话也不会开第二段 / 再定稿一次
  feed(speech, 1000);
  feed(silence, WAKE_TURN_SILENCE_MS + 200);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.deepEqual(calls.end, ["帮我查一下明天的天气"]);
});

test("普通听写（不传 vadSilenceMs）仍按原 1.5s 断句", () => {
  const { calls, feed } = makeSession({});
  feed(speech, 1000);
  feed(silence, 1700);
  assert.equal(calls.start, 1);
  assert.equal(finishCount(), 1);
});
