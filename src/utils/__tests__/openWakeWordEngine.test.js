/**
 * openWakeWord 引擎（utils/wakeWord/openWakeWordEngine.js）的端到端单测：真模型 + onnxruntime-web 的
 * wasm 后端在 Node 里跑，确认流式参数（帧长 / mel 上下文 / embedding 窗口 / 分类头窗口）接得对——
 * 接错的症状是分数恒 0 或随机乱跳，真机上很难归因。
 *
 * 夹具 fixtures/hey_jarvis_tts.wav 是 Windows SAPI（Microsoft David）合成的 "Hey Jarvis."，16k/16bit/mono。
 *
 * 跑法（本仓没有 test runner，用 Node 自带的）：
 *   node --test src/utils/__tests__/openWakeWordEngine.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-web/wasm";

import { OpenWakeWordEngine, OWW_FRAME_SAMPLES } from "../wakeWord/openWakeWordEngine.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const modelDir = path.join(here, "..", "wakeWord", "models");
const readModel = (name) => new Uint8Array(fs.readFileSync(path.join(modelDir, name)));

function readWavPcm16(file) {
  const b = fs.readFileSync(file);
  let off = 12;
  while (b.toString("ascii", off, off + 4) !== "data") off += 8 + b.readUInt32LE(off + 4);
  const len = b.readUInt32LE(off + 4);
  return new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + len));
}

async function maxScore(engine, pcm) {
  engine.reset();
  let max = 0;
  for (let i = 0; i + OWW_FRAME_SAMPLES <= pcm.length; i += OWW_FRAME_SAMPLES) {
    max = Math.max(max, await engine.process(pcm.subarray(i, i + OWW_FRAME_SAMPLES)));
  }
  return max;
}

const withLeadIn = (pcm, seconds = 2) => {
  const out = new Int16Array(16000 * seconds + pcm.length);
  out.set(pcm, 16000 * seconds);
  return out;
};

ort.env.wasm.numThreads = 1;
const engine = new OpenWakeWordEngine({
  ort,
  melModel: readModel("melspectrogram.onnx"),
  embeddingModel: readModel("embedding_model.onnx"),
  classifierModel: readModel("hey_jarvis_v0.1.onnx"),
  id: "test",
  phrase: "Hey Jarvis",
});
await engine.load();

test("命中：合成的 Hey Jarvis 分数越过阈值", async () => {
  const pcm = withLeadIn(readWavPcm16(path.join(here, "fixtures", "hey_jarvis_tts.wav")));
  assert.ok((await maxScore(engine, pcm)) >= engine.threshold);
});

test("不命中：静音与白噪声", async () => {
  assert.ok((await maxScore(engine, new Int16Array(16000 * 4))) < 0.1);
  let seed = 1;
  const noise = Int16Array.from({ length: 16000 * 4 }, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed % 4000) - 2000;
  });
  assert.ok((await maxScore(engine, noise)) < 0.1);
});

test("上下文未攒满时返回 0", async () => {
  engine.reset();
  assert.equal(await engine.process(new Int16Array(OWW_FRAME_SAMPLES)), 0);
});
