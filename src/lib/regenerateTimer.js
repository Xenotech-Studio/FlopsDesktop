/**
 * 精确的发送/regenerate 多节点计时器（纯诊断，不参与任何业务逻辑）。
 *
 * 起点（0ms 基准）随口径不同：
 *   - chat（普通消息）：用户在输入框 submit / 按 Enter 那一刻（markChatSend）。
 *   - regenerate：用户在「确认弹窗」点「确认」那一刻（markRegenerateConfirm，确认 non-latest 会丢中间消息）。
 * 各节点都相对该起点计时，最后在首个文字 token 到达时一次性打印全部时间戳。
 *
 * 两条路径共用同一套客户端/服务端 handler，仅 console 前缀与首行文案随 label 切换。
 */

let t0 = null;
let marks = null;
/** 当前计时口径："regenerate"（确认弹窗起点）或 "chat"（发送 / Enter 起点）。决定 console 前缀与首行文案。 */
let label = null;
/** 服务端 step_timings.timings（setup 各阶段累计 ms）；随事件到达暂存，首 token 时并入同一条日志。 */
let srvTimings = null;
/** 服务端 step_timings_final.timings（first_thinking_ms / first_text_ms）；同上暂存。 */
let srvFinal = null;

/** 每种口径的 console 文案：client=客户端计时器前缀，server=服务端时间线前缀，start=0ms 首行，summary=汇总动词。 */
const TIMER_META = {
  regenerate: { client: "regenerate timer", server: "regenerate srv", start: "确认按钮", summary: "确认" },
  chat: { client: "chat timer", server: "chat srv", start: "发送", summary: "发送" },
};
const meta = () => TIMER_META[label] || TIMER_META.regenerate;

const nowMs = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

const resetMarks = () => {
  t0 = nowMs();
  marks = { sseConnected: null, firstEvent: null, firstThinking: null, firstText: null };
  // 新一轮起点必清服务端暂存：上一轮若以工具调用收尾、从未到首文字 token，srv* 不会在打印处被清，
  // 不在此重置就会把上一轮的服务端时间线泄漏进本轮日志。
  srvTimings = null;
  srvFinal = null;
};

/** 计时起点：confirm 弹窗「确认」按钮 onClick 调用（regenerate 口径），重置所有节点。 */
export function markRegenerateConfirm() {
  label = "regenerate";
  resetMarks();
}

/** 计时起点：普通消息发送（输入框 submit / Enter，chat 口径），重置所有节点。 */
export function markChatSend() {
  label = "chat";
  resetMarks();
}

/** 仅当计时进行中、且该节点尚未记录时，落一个相对 t0 的时间戳。 */
function mark(key) {
  if (t0 == null || marks == null) return;
  if (marks[key] == null) marks[key] = nowMs() - t0;
}

/** SSE 连接建立、开始读流。 */
export function markSseConnected() {
  mark("sseConnected");
}

/** 收到第一个 SSE 事件（任何类型）。 */
export function markFirstSseEvent() {
  mark("firstEvent");
}

/** 第一个 thinking_delta（模型有思考过程时才会出现）。 */
export function markFirstThinking() {
  mark("firstThinking");
}

/**
 * 服务端 step_timings / step_timings_final 只暂存、不单独打印——首文字 token 到达时与客户端节点
 * 合并成一条 [chat timer] / [regenerate timer] 日志。
 *
 * 为什么首 token 时两个服务端事件必已到齐（无需额外等待/补打）：server.py 把 step_timings_final 紧贴
 * 在首个正文 chunk 之前 yield（step_timings 更早，litellm 调用前），TCP 保序 → Desktop 按帧顺序
 * 处理时，record* 一定先于本轮的 reportFirstAssistantText（由首个 content 事件触发）执行。
 *
 * 各 ms 值各自相对其起点（客户端=发送/确认，服务端=server request 入口），合并展示时不再换算口径。
 */

/** 收到 step_timings（litellm 调用前）：暂存 setup 时间线，待首 token 合并打印。 */
export function recordServerStepTimings(timings) {
  if (timings && typeof timings === "object") srvTimings = timings;
}

/** 收到 step_timings_final（首文字 token）：暂存 LLM 首 token 时间线，待首 token 合并打印。 */
export function recordServerStepTimingsFinal(timings) {
  if (timings && typeof timings === "object") srvFinal = timings;
}

/**
 * 合并时间线 → 每行格式化字符串 `label: 累计ms (+段增量ms)`。取值优先服务端、回退客户端；非 number 自动
 * 跳过（如本轮无 thinking、或普通消息未收到服务端 setup）。truncate 仅 regenerate 出现。顺序即打印顺序。
 * 段增量 = 本行累计值相对「上一个已显示行」的差；首行相对 0ms（发送 / 确认时刻）。跳过的节点不计入基准。
 */
function timelineNodes(mk, srv, fin) {
  const nodes = [
    ["SSE", mk.sseConnected],
    ["load", srv.load_done],
    ["truncate", srv.regen_truncate_done],
    ["projection", srv.estimates_done],
    ["messages", srv.llm_messages_done],
    ["llm_call", srv.llm_call_start],
    // first-token = 用户开始看到 AI 工作的首个 token：有思考则取首思考 token，无思考回退到首文字 token。
    ["first-token", fin.first_thinking_ms ?? mk.firstThinking ?? fin.first_text_ms ?? mk.firstText],
  ];
  let prev = 0;
  return nodes
    .filter(([, v]) => typeof v === "number")
    .map(([k, v]) => {
      const cur = Math.round(v);
      const delta = cur - prev;
      prev = cur;
      return `${k}: ${cur}ms (${delta >= 0 ? "+" : ""}${delta}ms)`;
    });
}

/** 终点：第一个文字 token 到达 → 客户端 + 服务端时间线合并成一条日志，然后清空。 */
export function reportFirstAssistantText() {
  if (t0 == null || marks == null) return;
  if (marks.firstText == null) marks.firstText = nowMs() - t0;

  const m = meta();
  const srv = srvTimings || {};
  const fin = srvFinal || {};
  const parts = timelineNodes(marks, srv, fin);
  // 首 token 总耗时 = text 节点（服务端 first_text_ms 优先，回退客户端 firstText）。
  const total = fin.first_text_ms ?? marks.firstText;

  // eslint-disable-next-line no-console
  console.log(
    `[${m.client}] ${m.summary} → 首token: ${Math.round(total)}ms\n  ${parts.join("\n  ")}`,
  );

  t0 = null;
  marks = null;
  label = null;
  srvTimings = null;
  srvFinal = null;
}
