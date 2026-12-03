// Protected runs publish their results through snapshots, outside chat SSE.
export function chatStreamRunId(runId) {
  const id = typeof runId === "string" ? runId.trim() : "";
  return id.startsWith("protected-wait-") || id.startsWith("protected-reply-") ? "" : id;
}

/**
 * 「服务端说某会话有活跃 run=runId，本面板要不要去订阅它」的统一判定。
 *
 * 背景：面板的实时进展靠 SSE 订阅；服务端权威态（active_chat_v2_run_id / inbox conversation_run）
 * 与面板的订阅态是两回事。以前的守卫拿 `serverActiveChatV2RunIdRef`（服务端 run 的**镜像**）当
 * 「已在跟随」用：镜像只要非空就吞掉 inbox 续起信号——而镜像会被 hydrate 的 GET 无条件刷新、断流后
 * 也不清，于是出现「服务端在跑、tab 转圈、面板却闲着、输入框可用、一发就 409」。
 *
 * 这里只看面板**实际**订阅态（哪条流在飞、跟的是哪个 run），镜像不参与判定。
 *
 * @param {string} runId 服务端报的活跃 run id（空则 none）
 * @param {object} state 面板订阅态快照
 * @param {string|null} state.followingRunId 当前在飞的流所跟随的 run id（发送流 / 恢复流 / 正在 adopt 的）
 * @param {boolean} state.streamActive 是否有流在飞（发送 / 恢复 / boot 加载中都算「忙」）
 * @param {string|null} state.parkedRunId 已续到「等用户」态、parked 的 run（重订只会再挂起一次）
 * @param {string|null} state.completedRunId 已自然跑完的恢复 run（重订只会瞬时回放一遍）
 * @returns {"none"|"parked"|"completed"|"following"|"busy"|"follow"}
 *   - none：没有 run，无事可做
 *   - parked / completed：不该再订
 *   - following：已经在跟这个 run
 *   - busy：有别的流在飞（多半是本面板自己刚发出、run_id 还没回来的那条）→ 先记下，收尾后再对账
 *   - follow：没人在跟，去订阅
 */
export function classifyActiveRun(runId, state) {
  const rid = chatStreamRunId(runId);
  if (!rid) return "none";
  const s = state || {};
  const parked = String(s.parkedRunId || "").trim();
  if (parked && rid === parked) return "parked";
  const completed = String(s.completedRunId || "").trim();
  if (completed && rid === completed) return "completed";
  const following = String(s.followingRunId || "").trim();
  if (following && rid === following) return "following";
  if (s.streamActive) return "busy";
  return "follow";
}

/**
 * 服务端「已有 run 在跑」拒绝（chat_v2 409：A chat_v2 run is already active …）。Desktop 经 Core 代理时
 * 409 被翻成 SSE error 帧再由流 session 抛成 Error，只剩文案可辨。
 */
export function isRunAlreadyActiveError(err) {
  const msg = String((err && (err.message ?? err)) || "");
  return /already active/i.test(msg);
}
