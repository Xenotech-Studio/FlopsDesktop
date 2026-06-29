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
  // 首 token 总耗时 = 用户最先看到 AI 工作的首个 token：与下方 first-token 行同口径，
  // 有思考则取首思考 token（first_thinking_ms / 客户端 firstThinking），无思考再回退首文字 token。
  // 旧实现取 first_text_ms（首文字），思考阶段较长时首行会比 first-token 行大一截，对不上。
  const total =
    fin.first_thinking_ms ?? marks.firstThinking ?? fin.first_text_ms ?? marks.firstText;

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

/* ============================================================================
 * [eot timer] 末token → UI就绪（end-of-turn 计时，独立于上面的发送/regenerate 链）
 *
 * 起点：SSE 流收到「最后一个有实质内容的 token」的时刻——最后一个 content delta 或 reasoning delta。
 *   无法预知哪个 delta 是最后一个，故每个实质 delta 都覆盖一次时间戳；流真正结束后该值即末 token 时刻。
 * 终点：前端 UI 完全就绪可开新一轮——loading/streamStatus 翻 false、末尾行操作按钮（重新回复/复制/编辑）
 *   已渲染、React commit 完成、composer 可聚焦。由 panel 在 loading true→false 后的 useEffect 调用。
 *
 * 与发送/regenerate 链各自独立：那条链量「发送 → 首 token」，这条量「末 token → UI 就绪」。
 * 取高精度时钟（performance.now 优先），打印一行 `[eot timer] 末token → UI就绪: X.XXms`，附 SSE 结束子节点。
 * ==========================================================================*/

/** 末 token 到达时刻（绝对 nowMs）。每个实质 delta 覆盖一次，流结束后即最后一个实质 token 时刻。 */
let eotLastToken = null;
/** SSE 流结束（done / [DONE]）时刻（绝对 nowMs）；子节点，量「末 token → 流结束」的尾差。 */
let eotSseEnd = null;
/** 防重打印：终点 useEffect 在一次 loading 翻转里只应打一次。 */
let eotReported = false;
/** done→UI 就绪之间的子段打点：[{name, t}]（绝对 nowMs），reportEotUiReady 时连同总延迟拆段打印。
 *  仅在「已到末 token 且 done 已发、尚未上报」的窗口内累计，过滤掉流式途中的 hydrate（history_revision）。 */
let eotStages = [];
/** 末两个实质 token 的间隔 ms（LLM 流尾停顿）；done 时由 markEotLastTokenGap 落。不计入 EOT 总时长。 */
let eotLastTokenGap = null;
/** 后台 getConv 往返 ms；hydrate 完成时由 markEotGetConv 落。不计入 EOT 总时长。 */
let eotGetConvMs = null;
/** reportEotUiReady 组好的待打印日志 {header, lines}。后台 getConv 晚于 UI 就绪到达，故不在 UI 就绪当刻
 *  打印，挂起在此，等 getConv 回来（markEotGetConv）并入同一条日志，或兜底超时把它冲出。 */
let eotPending = null;
/** 兜底定时器：getConv 不来（挂起 / 错误路径 / 末轮无后台对齐）时也要把已组好的合并日志打出来。 */
let eotFlushTimer = null;
/** getConv 往返实测 ~3.8s，兜底取其上方给慢 getConv 留余量；超时仍冲出 base（不含 getConv 行）。 */
const EOT_FLUSH_FALLBACK_MS = 8000;

/** 起点：收到一个有实质内容的 token（content / reasoning delta）→ 覆盖记录其到达时刻。 */
export function markEotLastToken() {
  // 上一轮的合并日志若还没冲（getConv 没回来就开了新轮）先冲掉，避免丢日志 / 串轮。
  if (eotPending) flushEotLog();
  eotLastToken = nowMs();
  eotSseEnd = null;
  eotReported = false;
  eotStages = [];
  eotLastTokenGap = null;
  eotGetConvMs = null;
}

/** 子节点：SSE 流结束（done 事件）时刻。仅在本轮已有末 token 记录时落点。 */
export function markEotSseEnd() {
  if (eotLastToken == null) return;
  if (eotSseEnd == null) eotSseEnd = nowMs();
}

/**
 * done 时落「末两个实质 token 间隔」（由 stream session 用 last-prev 算好传入）= LLM 流尾停顿。
 * done 早于 loading→false 触发的 reportEotUiReady，故本值在那之前就位，合并打印时取用。
 */
export function markEotLastTokenGap(ms) {
  if (typeof ms === "number" && isFinite(ms)) eotLastTokenGap = ms;
}

/**
 * 后台 getConv 完成时落其往返耗时。getConv 晚于 UI 就绪到达，故由本函数把它并入 reportEotUiReady 已挂起
 * 的那条日志并一并冲出（晚到触发 flush）；若 getConv 早到/无挂起则仅暂存，等 reportEotUiReady 兜底冲出。
 */
export function markEotGetConv(ms) {
  if (typeof ms === "number" && isFinite(ms)) eotGetConvMs = ms;
  if (eotPending) flushEotLog();
}

/**
 * 子段打点：记 done→UI 就绪之间某步骤的到达时刻。仅在「末 token 已记 && done 已发(eotSseEnd) && 未上报」
 * 窗口内生效——过滤掉首包前(continue onConnected)/流式途中(history_revision) 也会触发的同名 hydrate 调用，
 * 只留下本轮 done 之后那一次。每个名字在本轮只记首次（防同名步骤被重复 hydrate 覆盖）。
 */
export function markEotStage(name) {
  if (eotLastToken == null || eotSseEnd == null || eotReported) return;
  if (eotStages.some((s) => s.name === name)) return;
  eotStages.push({ name, t: nowMs() });
}

/**
 * 把挂起的合并日志一次性打印并清状态：base（末token→UI就绪 时间线 + 尾token间隔）+ 后台 getConv（若有值）。
 * 尾token间隔 / getConv 都「不计入总时长」、不带段增量；两者都没值时不会多出空行。
 */
function flushEotLog() {
  if (eotFlushTimer != null) {
    clearTimeout(eotFlushTimer);
    eotFlushTimer = null;
  }
  if (!eotPending) return;
  const lines = [...eotPending.lines];
  if (typeof eotGetConvMs === "number" && isFinite(eotGetConvMs)) {
    lines.push(`后台 getConv: ${Math.round(eotGetConvMs)}ms（不计入总时长）`);
  }
  // eslint-disable-next-line no-console
  console.log(`${eotPending.header}\n  ${lines.join("\n  ")}`);
  eotPending = null;
  eotGetConvMs = null;
  eotLastTokenGap = null;
}

/** 终点：UI 完全就绪 → 组好「末token→UI就绪」合并日志，挂起等后台 getConv 并入后再一并打印。 */
export function reportEotUiReady() {
  if (eotLastToken == null || eotReported) return;
  eotReported = true;

  const uiReady = nowMs() - eotLastToken;
  // 节点序列：末token(0) → SSE结束 → 各 done 后子段(getConv/transform/finally…) → UI就绪(终点)。
  // 每行「累计ms (+段增量ms)」，段增量相对上一已显示节点，定位黑洞落在哪一段。
  const seq = [];
  if (eotSseEnd != null) seq.push(["SSE结束", eotSseEnd - eotLastToken]);
  for (const s of eotStages) seq.push([s.name, s.t - eotLastToken]);
  seq.push(["UI就绪", uiReady]);
  let prev = 0;
  const lines = seq.map(([k, v]) => {
    const cur = v;
    const delta = cur - prev;
    prev = cur;
    return `${k}: ${cur.toFixed(2)}ms (${delta >= 0 ? "+" : ""}${delta.toFixed(2)}ms)`;
  });
  // 尾 token 间隔；不计入总时长，不带段增量。
  if (typeof eotLastTokenGap === "number") {
    lines.push(`尾token间隔: ${Math.round(eotLastTokenGap)}ms（不计入总时长）`);
  }

  // 后台 getConv 往返晚于此刻 → 不当刻打印，挂起等 markEotGetConv 并入；兜底超时也会冲出（含末轮无 getConv）。
  eotPending = { header: `[eot timer] 末token → UI就绪: ${uiReady.toFixed(2)}ms`, lines };
  if (eotFlushTimer != null) clearTimeout(eotFlushTimer);
  eotFlushTimer = setTimeout(flushEotLog, EOT_FLUSH_FALLBACK_MS);

  eotLastToken = null;
  eotSseEnd = null;
  eotStages = [];
}

/* ============================================================================
 * [stop timer] 点击停止 → UI就绪（打断回复 cancel 路径计时，独立于上面两条链）
 *
 * 起点：用户点 composer 的「停止生成」按钮那一刻（handleStopCurrentRun 入口）。
 * 终点：cancel 路径走完、UI 恢复可操作——loading 翻 false、streamingText/blocks 清空、composer 解锁。
 *   由 handleStopCurrentRun 的 finally 在所有状态 setter 派发后调用 reportStopReady。
 * 子节点（点击后按顺序）：partial落盘（手动打断的残卷写入 messages）→ abort信号（AbortController.abort）
 *   → Core cancel返回（coreApi.cancelMessage 往返，常为本链耗时大头）→ UI就绪（finally 状态复位）。
 *
 * 与发送/regenerate（首 token）、eot（末 token→UI）两条链各自独立，量「点击停止 → UI 就绪」。
 * 取高精度时钟（performance.now 优先），同步组装一行 `[stop timer] 点击停止 → UI就绪: X.XXms` + 子节点。
 * ==========================================================================*/

/** 点击「停止生成」时刻（绝对 nowMs）；为 null 表示当前无进行中的停止计时。 */
let stopT0 = null;
/** 点击 → UI 就绪之间的子段打点：[{name, t}]（t 为相对点击的 ms）。同名只记首次。 */
let stopStages = null;

/** 计时起点：点击「停止生成」按钮（handleStopCurrentRun 入口），重置子节点。 */
export function markStopClick() {
  stopT0 = nowMs();
  stopStages = [];
}

/** 子节点：点击 → UI 就绪之间某步骤的到达时刻（相对点击）。仅计时进行中生效，每个名字只记首次。 */
export function markStopStage(name) {
  if (stopT0 == null || stopStages == null) return;
  if (stopStages.some((s) => s.name === name)) return;
  stopStages.push({ name, t: nowMs() - stopT0 });
}

/** 终点：UI 完全就绪 → 把点击→UI就绪时间线拆段打印（每行「累计ms (+段增量ms)」），然后清空。 */
export function reportStopReady() {
  if (stopT0 == null) return;
  const uiReady = nowMs() - stopT0;
  const seq = stopStages.map((s) => [s.name, s.t]);
  seq.push(["UI就绪", uiReady]);
  let prev = 0;
  const lines = seq.map(([k, v]) => {
    const cur = v;
    const delta = cur - prev;
    prev = cur;
    return `${k}: ${cur.toFixed(2)}ms (${delta >= 0 ? "+" : ""}${delta.toFixed(2)}ms)`;
  });
  // eslint-disable-next-line no-console
  console.log(`[stop timer] 点击停止 → UI就绪: ${uiReady.toFixed(2)}ms\n  ${lines.join("\n  ")}`);

  stopT0 = null;
  stopStages = null;
}
