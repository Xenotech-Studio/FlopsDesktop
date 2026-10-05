/**
 * 待命唤醒后一轮的流程单测：这一轮「说结束词才发送」——静音只给识别分段（turnConfig.
 * WAKE_TURN_SEGMENT_SILENCE_MS），每段定稿文字累积进输入框，停多久都不发；某段结尾是结束词才发。
 *
 * 用假 WebSocket 驱动真实的 VoiceDictationSession（与 startWakeTurn 同参数），onSegmentEnd 里按
 * startWakeTurn 的同一套处置（decideWakeSegment → 转正 → 非空才发 → 收会话）操作一个假输入框，断言：
 *  - 长时间停顿只分段、不发送；说了结束词才发、只发一次、结束词不进消息；
 *  - 只说结束词而输入框为空：不发空消息，会话继续听；
 *  - 发出后会话已收，之后再有人说话不会开新段、不会重复发送；
 *  - 普通听写（不传 vadSilenceMs）仍按原 1.5s 断句，不受影响。
 *
 * 跑法（本仓没有 test runner，用 Node 自带的）：
 *   node --test src/utils/__tests__/wakeTurnVad.test.js
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { VoiceDictationSession, floatTo16kInt16 } from "../voiceDictation.js";
import { decideWakeSegment } from "../wakeWord/endCommand.js";
import { WAKE_TURN_SEGMENT_SILENCE_MS } from "../wakeWord/turnConfig.js";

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

/** 按 startWakeTurn 的处置驱动一轮：返回会话、假输入框、已发送的消息 */
function makeWakeTurn() {
  const composer = { text: "" };
  const sends = [];
  const turn = makeSession({
    vadSilenceMs: WAKE_TURN_SEGMENT_SILENCE_MS,
    onSegmentEnd: (sess, finalText) => {
      const { action, commitText } = decideWakeSegment(finalText);
      composer.text += commitText;
      if (action !== "send" || !composer.text.trim()) return;
      sends.push(composer.text);
      composer.text = "";
      sess.cancel();
    },
  });
  /** 服务端回这一段的最终结果 + done（= 一段定稿） */
  const serverFinal = (text) => {
    const ws = FakeWebSocket.instances.at(-1);
    ws.serverSays({ type: "result", text, last: true });
    ws.serverSays({ type: "done" });
  };
  return { ...turn, composer, sends, serverFinal };
}

test("长时间停顿只分段不发送，说结束词才发、只发一次、结束词不进消息", () => {
  const { s, calls, feed, composer, sends, serverFinal } = makeWakeTurn();
  feed(speech, 1000);
  feed(silence, WAKE_TURN_SEGMENT_SILENCE_MS + 200);
  assert.equal(finishCount(), 1, "静音应收束这一段识别");
  serverFinal("帮我查一下明天北京的天气，");
  feed(silence, 15000); // 停下来想很久
  assert.deepEqual(sends, [], "停顿再久也不应发送");
  assert.equal(composer.text, "帮我查一下明天北京的天气，");

  feed(speech, 1000);
  feed(silence, WAKE_TURN_SEGMENT_SILENCE_MS + 200);
  serverFinal("顺便看看后天。好的，发送。");
  assert.deepEqual(sends, ["帮我查一下明天北京的天气，顺便看看后天。"]);
  assert.equal(calls.start, 2);
  assert.equal(s.state, "closed");

  // 会话已收：之后再有人说话也不会开新段 / 重复发送
  feed(speech, 1000);
  feed(silence, WAKE_TURN_SEGMENT_SILENCE_MS + 200);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(sends.length, 1);
});

test("正文中间出现「发送」不触发，继续累积", () => {
  const { s, feed, composer, sends, serverFinal } = makeWakeTurn();
  feed(speech, 1000);
  feed(silence, WAKE_TURN_SEGMENT_SILENCE_MS + 200);
  serverFinal("把这个文件发送给他");
  assert.deepEqual(sends, []);
  assert.equal(composer.text, "把这个文件发送给他");
  assert.equal(s.state, "recording");
});

test("只说结束词而输入框为空：不发空消息，会话继续听", () => {
  const { s, feed, sends, serverFinal } = makeWakeTurn();
  feed(speech, 1000);
  feed(silence, WAKE_TURN_SEGMENT_SILENCE_MS + 200);
  serverFinal("好的，发送。");
  assert.deepEqual(sends, []);
  assert.equal(s.state, "recording");
});

test("普通听写（不传 vadSilenceMs）仍按原 1.5s 断句", () => {
  const { calls, feed } = makeSession({});
  feed(speech, 1000);
  feed(silence, 1700);
  assert.equal(calls.start, 1);
  assert.equal(finishCount(), 1);
});
