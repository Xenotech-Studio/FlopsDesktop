import assert from "node:assert/strict";
import test from "node:test";

import {
  MANUAL_COMPACTION_UNKNOWN_MESSAGE,
  manualCompactionStatusForUi,
  normalizeManualCompactionStatusPayload,
  resolveManualCompactionPost,
} from "./manualCompactionStatus.js";

test("maps recovered running and terminal compaction states", () => {
  assert.equal(manualCompactionStatusForUi({ status: "idle" }), null);
  assert.deepEqual(
    manualCompactionStatusForUi({ status: "running", message: "正在压缩当前对话上下文…" }),
    { state: "running", message: "正在压缩当前对话上下文…" },
  );
  assert.deepEqual(
    manualCompactionStatusForUi({ status: "compacted", compacted: true, generation: 3 }),
    { state: "compacted", message: "已完成上下文压缩（第 3 代）" },
  );
  assert.deepEqual(
    manualCompactionStatusForUi({ status: "failed", message: "摘要请求超时，请稍后重试。" }),
    { state: "error", message: "摘要请求超时，请稍后重试。" },
  );
});

test("keeps duplicate conflict busy and unknown explicit", () => {
  assert.equal(
    manualCompactionStatusForUi({ status: "conflict", code: "compaction_in_progress" }).state,
    "running",
  );
  assert.deepEqual(manualCompactionStatusForUi({ status: "unknown" }), {
    state: "error",
    message: MANUAL_COMPACTION_UNKNOWN_MESSAGE,
  });
});

test("unwraps the observed legacy Core status envelope only for the requested conversation", () => {
  const legacy = {
    ok: true,
    conversation: {
      ok: true,
      compacted: true,
      status: "compacted",
      code: "ok",
      conversation_id: "conv-1",
      current_generation: 2,
    },
    child_keys_cached: 0,
  };

  assert.equal(normalizeManualCompactionStatusPayload(legacy, "conv-1"), legacy.conversation);
  assert.equal(normalizeManualCompactionStatusPayload(legacy, "conv-2"), legacy);
  assert.deepEqual(manualCompactionStatusForUi(normalizeManualCompactionStatusPayload(legacy, "conv-1")), {
    state: "compacted",
    message: "已完成上下文压缩（第 2 代）",
  });
  assert.equal(manualCompactionStatusForUi(normalizeManualCompactionStatusPayload(legacy, "conv-2")).state, "error");
});

test("reconciles 5xx, network errors, cancellation, and malformed POST results through GET", async () => {
  for (const submit of [
    async () => ({ httpStatus: 500, payload: { status: "failed", message: "upstream error" } }),
    async () => { throw new TypeError("network disconnected"); },
    async () => { throw new DOMException("aborted", "AbortError"); },
    async () => ({ httpStatus: 200, payload: null }),
  ]) {
    let reads = 0;
    const resolved = await resolveManualCompactionPost({
      submit,
      readStatus: async () => {
        reads += 1;
        return { status: "compacted", compacted: true, current_generation: 4 };
      },
    });
    assert.equal(reads, 1);
    assert.equal(resolved.source, "status");
    assert.deepEqual(manualCompactionStatusForUi(resolved.payload), {
      state: "compacted",
      message: "已完成上下文压缩（第 4 代）",
    });
  }
});

test("keeps explicit failures and resolves an unavailable status as unknown", async () => {
  let reads = 0;
  const failed = await resolveManualCompactionPost({
    submit: async () => ({
      httpStatus: 422,
      payload: { status: "failed", code: "quality_gate", message: "摘要质量校验未通过。" },
    }),
    readStatus: async () => {
      reads += 1;
      return { status: "compacted" };
    },
  });
  assert.equal(reads, 0);
  assert.deepEqual(manualCompactionStatusForUi(failed.payload), {
    state: "error",
    message: "摘要质量校验未通过。",
  });

  const unknown = await resolveManualCompactionPost({
    submit: async () => { throw new TypeError("network disconnected"); },
    readStatus: async () => { throw new TypeError("status unavailable"); },
  });
  assert.equal(unknown.source, "status_error");
  const ui = manualCompactionStatusForUi(unknown.payload);
  assert.equal(ui.message, MANUAL_COMPACTION_UNKNOWN_MESSAGE);
  assert.equal(ui.message.includes("已保留原状态"), false);
});
