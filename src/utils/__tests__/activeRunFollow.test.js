import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyActiveRun, isRunAlreadyActiveError } from "../activeRunFollow.js";

const idle = { followingRunId: null, streamActive: false, parkedRunId: null, completedRunId: null };

test("no run id → none", () => {
  assert.equal(classifyActiveRun("", idle), "none");
  assert.equal(classifyActiveRun(null, idle), "none");
  assert.equal(classifyActiveRun("  ", idle), "none");
});

test("website receipt runs use their card rather than a chat stream", () => {
  assert.equal(classifyActiveRun("protected-wait-fixture", idle), "none");
  assert.equal(classifyActiveRun("protected-wait-fixture", { ...idle, streamActive: true }), "none");
  assert.equal(classifyActiveRun("protected-reply-fixture", idle), "follow");
});

test("idle panel + server active run → follow", () => {
  assert.equal(classifyActiveRun("run-Y", idle), "follow");
});

test("parked / completed runs are never re-subscribed", () => {
  assert.equal(classifyActiveRun("run-P", { ...idle, parkedRunId: "run-P" }), "parked");
  assert.equal(classifyActiveRun("run-C", { ...idle, completedRunId: "run-C" }), "completed");
  // 但别的 run 照常
  assert.equal(classifyActiveRun("run-Y", { ...idle, parkedRunId: "run-P", completedRunId: "run-C" }), "follow");
});

test("already following that run → following (any stream kind)", () => {
  assert.equal(classifyActiveRun("run-X", { ...idle, followingRunId: "run-X", streamActive: true }), "following");
  // adopt 空窗（adoptingRunIdRef 置了、流还没起）也算在跟
  assert.equal(classifyActiveRun("run-X", { ...idle, followingRunId: "run-X", streamActive: false }), "following");
});

test("another stream in flight → busy (defer, never drop)", () => {
  // 自己刚发出、run_id 还没回来
  assert.equal(classifyActiveRun("run-Y", { ...idle, followingRunId: null, streamActive: true }), "busy");
  // 在跟 X，服务端已换成 Y
  assert.equal(classifyActiveRun("run-Y", { ...idle, followingRunId: "run-X", streamActive: true }), "busy");
});

/**
 * 场景 1（根因）：本端发送流跟着 run X；done 后服务端紧接着自起待发队列 run Y。
 * 旧守卫：inbox conversation_run(Y) 到达时 serverActiveChatV2RunIdRef 仍是 X（mid-stream hydrate 刷的）→ 直接丢。
 * 新口径：判定只看实际订阅态——流已收尾 → follow；流还在飞 → busy（记 pending，收尾后对账）。
 */
test("scenario: stale server mirror must not block following the next run", () => {
  // 镜像 = X 不参与判定：state 里根本没有它
  const afterDone = { ...idle, followingRunId: null, streamActive: false, completedRunId: null };
  assert.equal(classifyActiveRun("run-Y", afterDone), "follow");
  const midStream = { ...idle, followingRunId: "run-X", streamActive: true };
  assert.equal(classifyActiveRun("run-Y", midStream), "busy");
});

/**
 * 场景 2：boot 加载中收到 inbox conversation_run(Y)，而 boot 的 GET 早于 Y 起跑、拉不到它。
 * 旧守卫：bootLoading 时直接丢。新口径：busy → pending，boot 收尾用真值对账；boot 自己拉到的
 * run 与 pending 相同则由 boot 的 setV2ResumeRunId 接手（调用方比对，这里只验证判定）。
 */
test("scenario: signal during boot is deferred, not dropped", () => {
  assert.equal(classifyActiveRun("run-Y", { ...idle, streamActive: true }), "busy");
  // boot 结束、没人在跟 → 对账时 follow
  assert.equal(classifyActiveRun("run-Y", idle), "follow");
});

test("isRunAlreadyActiveError matches the chat_v2 409 text only", () => {
  assert.equal(isRunAlreadyActiveError(new Error("A chat_v2 run is already active for this session.meta")), true);
  assert.equal(isRunAlreadyActiveError({ message: "already active" }), true);
  assert.equal(isRunAlreadyActiveError("A chat_v2 run is already active"), true);
  assert.equal(isRunAlreadyActiveError(new Error("Conversation not found")), false);
  assert.equal(isRunAlreadyActiveError(new Error("no active run to inject into")), false);
  assert.equal(isRunAlreadyActiveError(null), false);
});
