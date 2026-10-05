/**
 * 待命唤醒这一轮「说结束词才发送」的判定单测（utils/wakeWord/endCommand.js）。
 *
 * 最要紧的是两头：结尾的结束词一定要认出来并剥干净（否则「发送」两个字会跟着消息发出去），
 * 正文中间出现的「发送」一定不能触发（否则半句话被发出去——这正是改成结束词要解决的问题）。
 *
 * 跑法（本仓没有 test runner，用 Node 自带的）：
 *   node --test src/utils/__tests__/endCommand.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { decideWakeSegment, parseEndCommand } from "../wakeWord/endCommand.js";
import {
  WAKE_TURN_END_WORDS,
  WAKE_TURN_MAX_MS,
  WAKE_TURN_NO_SPEECH_MS,
} from "../wakeWord/turnConfig.js";

const sent = (text) => ({ triggered: true, text });

test("结尾触发并剥离：用户要求覆盖的四种说法", () => {
  assert.deepEqual(parseEndCommand("帮我查一下明天的天气，发送"), sent("帮我查一下明天的天气"));
  assert.deepEqual(parseEndCommand("帮我查一下明天的天气。好的，发送。"), sent("帮我查一下明天的天气。"));
  assert.deepEqual(parseEndCommand("帮我查一下明天的天气，完毕，发送。"), sent("帮我查一下明天的天气"));
  assert.deepEqual(parseEndCommand("帮我查一下明天的天气。完毕。"), sent("帮我查一下明天的天气。"));
});

test("结束词单独成段：剥完为空（由调用方决定不发空消息）", () => {
  for (const t of ["发送", "发送。", "好的，发送", "完毕，发送", "完毕", "嗯，好的，发送！", "那就发送吧"]) {
    assert.deepEqual(parseEndCommand(t), sent(""), t);
  }
});

test("正文中间出现结束词不触发", () => {
  for (const t of [
    "把这个发送给他",
    "发送完毕的邮件在哪里",
    "我已经发送了",
    "帮我看看发送失败的原因",
    "完毕之后再说",
  ]) {
    assert.deepEqual(parseEndCommand(t), { triggered: false, text: t }, t);
  }
});

test("衔接词只在单独成句时剥：「挺好的，发送」里的「好的」是正文", () => {
  assert.deepEqual(parseEndCommand("这个方案挺好的，发送"), sent("这个方案挺好的"));
  assert.deepEqual(parseEndCommand("这个方案挺好的。好的，发送"), sent("这个方案挺好的。"));
});

test("克制的规范化：忽略空白/标点，不做近音猜测", () => {
  assert.deepEqual(parseEndCommand("把报告整理一下 发 送 ！"), sent("把报告整理一下"));
  assert.deepEqual(parseEndCommand("OK，发送"), sent(""));
  assert.equal(parseEndCommand("把报告整理一下，发松").triggered, false);
  assert.equal(parseEndCommand("把报告整理一下，发").triggered, false);
});

test("decideWakeSegment：杂音 / 继续累积 / 发送", () => {
  assert.equal(decideWakeSegment("").action, "noise");
  assert.equal(decideWakeSegment("  ").action, "noise");
  assert.deepEqual(decideWakeSegment("先说第一段"), { action: "continue", commitText: "先说第一段" });
  assert.deepEqual(decideWakeSegment("把这个发送给他"), { action: "continue", commitText: "把这个发送给他" });
  assert.deepEqual(decideWakeSegment("好的，发送。"), { action: "send", commitText: "" });
});

test("参数：默认结束词、久未开口 20s、总时长 60s", () => {
  assert.ok(WAKE_TURN_END_WORDS.includes("发送") && WAKE_TURN_END_WORDS.includes("完毕"));
  assert.equal(WAKE_TURN_NO_SPEECH_MS, 20000);
  assert.equal(WAKE_TURN_MAX_MS, 60000);
});
