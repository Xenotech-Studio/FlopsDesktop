import { upsertProviderDisplay } from "../utils/providerActivity.mjs";
import { upsertInjection, upsertTaskEventBlock } from "../utils/injectionIdentity.mjs";
import { mergeDocumentBlocks } from "../utils/mergeCallDocumentBlocks.js";
import { saveDocumentToFlowdoc } from "./flowdocApi.js";
import {
  mergeToolResultChunk,
  mergeFinalToolResultPreserveAttachmentTransfer,
} from "../flops-chat-ui/utils/toolResultPatch.js";
import { mergeToolBlockResultForSafetyEvent } from "./mergeToolBlockResultForSafetyEvent.js";
import { dispatchCowriterAnchorSubdocsRefreshForToolResult } from "../utils/cowriterSubdocActivation.js";
import { dispatchGitGraphRefreshForToolResult } from "../utils/gitWriteToolWatch.js";
import { dispatchFileTreeRefreshForToolResult } from "../utils/fsWriteToolWatch.js";
import {
  markFirstThinking,
  reportFirstAssistantText,
  recordServerStepTimings,
  recordServerStepTimingsFinal,
  markEotLastToken,
  markEotSseEnd,
  markEotLastTokenGap,
} from "./regenerateTimer.js";

/** EOT 尾 token 间隔用的高精度时钟（performance.now 优先），与 regenerateTimer 一致。 */
const eotNowMs = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/**
 * 安全复核事件构造 block.arguments：卡片的 parseExecCommandArgs 期望 arguments 是 JSON（`{command,…}`）。
 * 后端「敏感操作审核三档化」后复核事件改发纯命令字符串 eventPayload.command，若直接当 arguments 会
 * 让 JSON.parse 失败 → 卡片显示「(无命令)」。故：优先用已流入的工具调用 JSON 参数（最完整：command/cwd/use_wsl…），
 * 其次事件自带的结构化参数对象，最后把纯命令字符串包成对象供卡片解析。
 */
function reviewArgumentsForSafetyEvent(existingBlock, eventPayload) {
  const prev = existingBlock ? existingBlock.arguments : undefined;
  if (prev && (typeof prev !== "string" || prev.trim())) return prev;
  const epArgs = eventPayload.arguments;
  if (epArgs && typeof epArgs === "object") return epArgs;
  if (eventPayload.command) {
    return { command: String(eventPayload.command), cwd: eventPayload.cwd || "" };
  }
  if (typeof epArgs === "string" && epArgs.trim()) return epArgs;
  return prev != null ? prev : "";
}

/**
 * 与 FlopsWeb chat_v2 SSE 对齐的助手流：解析事件并维护 localAssistantBlocks / finalText。
 * 供发送、重新回答、subscribe_only 恢复共用。
 */
export function createAssistantChatStreamSession({
  panelId,
  coreApi,
  onConversationMetaUpdate,
  setStreamStatus,
  setCurrentAssistantBlocks,
  setStreamingText,
  /** Phase 4 reload-pending banner：可选；不传则忽略 */
  setReloadPending,
  allowConversationTitle = false,
  onUsageEvent,
  onContextUsageEvent,
  onContextUsageHistory,
  onContextUsageEnd,
  onCompactionActivity,
  contextUsageRunId = null,
  /** SSE history_revision：持久化消息被服务端修订，需与 GET 会话对齐（流式中勿清块） */
  onHistoryRevision,
  /** 续起完成信号：apply_resume 注入挂起工具结果后发的 tool_result 带 resumed+tool_call_id。上层据此把
   *  持久化 messages 里「那条挂起/提交中的工具卡」按 tool_call_id 精确置 completed（挂起工具卡在 messages
   *  里、不在本 session 的 localAssistantBlocks，故必须回调上层 patch）。 */
  onResumedToolResult,
  /** open_tool_packages / close_tool_packages 的 tool_result 到达时同步会话已开工具包镜像 */
  onToolPackageResult,
  /** SSE cowriter_layout：服务端 FlowDoc 工具已更新会话 CoWriter 布局（不入消息表） */
  onCowriterLayout,
  /** P2 SSE user_injection：用户「立刻穿插」消息流式推来，内联进当前工作块；回调让上层撤掉乐观钉 */
  onUserInjection,
  /** SSE task_event(arrival='trigger')：后台唤醒首帧推来独立触发气泡，上层按稳定 ID 去重插入。 */
  onTriggerTaskEvent,
  /** P2 SSE send_queue_trigger：流式中途消费待发队首作为 trigger 用户回合 → 上层定格当前 assistant
   *  回合 + 加 user 气泡 + 移除待发条；session 这里负责重置流式累积块。 */
  onSendQueueTrigger,
  /** P2 兜底续发：done 事件携带 send_queue_pending（本 run 收尾窗口里入队、未被服务端自动续发的条目数）。
   *  非挂起的干净收尾时回调上层，让它置位守卫、由 loading 落定后的 effect 认领队首起新 run。 */
  onDone,
  onStreamingChange,
  /** TTS 试点：每个助手正文 content delta 同步回调（供 voiceAutoPlay 边收边朗读）。只在 send/regen
   *  等「新回复」链路传入；恢复/订阅回放不传 → 不朗读历史。喂的正是渲染进气泡的那段文本。 */
  onTextDelta,
}) {
  const clearBrowserControlVisual = () => {
    try { void window.electronAPI?.browser?.command?.("agent.visual.clear", {}, panelId); } catch {}
  };
  const noteToolStart = (name) => {
    if (name && !String(name).startsWith("local_browser_")) clearBrowserControlVisual();
  };
  const activityToken = {};
  let compactionRunning = false;
  let compactionHeartbeatTimer = null;
  const setCompactionRunning = (running) => {
    clearTimeout(compactionHeartbeatTimer);
    compactionHeartbeatTimer = running
      ? setTimeout(() => setCompactionRunning(false), 2500)
      : null;
    if (compactionRunning === running) return;
    compactionRunning = running;
    onCompactionActivity?.(activityId, activityToken, running);
  };
  let activityId = panelId;
  let activityRun = '';
  const activity = (type, rid = activityRun) => onStreamingChange?.(activityId, type !== 'done' && type !== 'release', { type, token: activityToken, runId: rid });
  activity('begin');
  let finalText = "";
  let streamDone = false;
  let suspendedAwaitingUser = false;
  /** 流式帧合帧节流：每 token 都 setState 会把 setCurrentAssistantBlocks/setStreamingText 顶穿整棵
   *  8000+ 行的 ChatConversationPanel（选区被打字机式高频重渲染反复冲掉、composer 卡顿）。改成按帧
   *  合帧——localAssistantBlocks/finalText 仍同步维护（其它逻辑、getFinalText/getLocalAssistantBlocks
   *  都读它们，不受影响），只有「往 React 派发」这一步节流到 rAF。disposed 后不再派发，防止 done/取消/
   *  卸载后一帧迟到的 flush 把已清空的流式态重新点亮（串话）。 */
  let flushHandle = null;
  let hasPendingSync = false;
  let disposed = false;
  const scheduleRaf =
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : (cb) => setTimeout(cb, 32);
  const cancelRaf = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout;
  const flushPending = () => {
    flushHandle = null;
    if (disposed || !hasPendingSync) return;
    hasPendingSync = false;
    setCurrentAssistantBlocks([...localAssistantBlocks]);
    setStreamingText(finalText);
  };
  const scheduleSync = () => {
    hasPendingSync = true;
    if (flushHandle != null || disposed) return;
    flushHandle = scheduleRaf(flushPending);
  };
  /** 收尾/取消/卸载时调用：丢弃尚未派发的合帧更新，且此后 syncBlocks 不再调度新的一帧
   *  （调用方紧接着会自己把 React state 清空/换成最终态，迟到的 flush 绝不能再覆盖回去）。 */
  const cancelPendingSync = () => {
    if (!disposed) activity('release');
    setCompactionRunning(false);
    if (flushHandle != null) {
      cancelRaf(flushHandle);
      flushHandle = null;
    }
    hasPendingSync = false;
    if (!disposed) onContextUsageEnd?.({ conversation_id: usageConversationId || panelId, run_id: runId });
    disposed = true;
  };
  /** [eot timer] 尾 token 间隔：每个实质 token（content / reasoning delta）覆写「当前 token 时刻」，
   *  并把上一轮的值滚进「上一个 token 时刻」。流结束(done)后 last-prev = 最后两个 token 间的尾部停顿。 */
  let lastContentTokenMs = null;
  let prevContentTokenMs = null;
  const recordEotTokenTs = () => {
    prevContentTokenMs = lastContentTokenMs;
    lastContentTokenMs = eotNowMs();
  };
  /** 本流当前 run_id（从 server 事件里就近捕获）。供上层在「续到等用户态」时 park 这个 run，
   *  避免 inbox/boot 把同一挂起 run 反复重订阅（boot→subscribe→再挂起→inbox 死循环）。 */
  let runId = contextUsageRunId;
  let usageConversationId = panelId;
  let localAssistantBlocks = [];
  // 只在当前助手流还没有任何实质块时接受服务端 prefill 文本。旧服务器不发
  // prefill_progress 时，这个状态不参与渲染，既有静态 Thinking… 回退保持不变。
  let prefillActive = true;
  let saveDocDebounceTimer = null;
  let stopDocSavePromise = null;
  /** 本 step 起点（最近一次 step_complete 之后 blocks 长度）；v2_step_rollback 时回滚到此处。
   *  挂起恢复（subscribe_only replay_from=0）会把挂起轮当前 step 的「投机 tool_calls」（如 ask_user_question 卡）
   *  先回放进 localAssistantBlocks，server 随后发 v2_step_rollback 让 client 丢弃该 partial 再重跑本 step。
   *  Desktop 早先只记日志没回滚 → 投机卡留在 stream 行里，与「按 run 截断后保留的挂起轮气泡 A」重复展示（问题卡出现两份）。 */
  let stepStartBlocksIdx = 0;
  // A local segment is deliberately not a persisted request identity: the legacy
  // SSE protocol has no step on deltas. Never match this key to history by ordinal.
  const streamScope = `${Date.now()}:${Math.random()}`;
  let segment = 0;
  let wireCall = null;
  let wireMeta = null;
  const ownership = () => ({ ...(wireMeta ? { llm_meta: wireMeta } : {}), llm_call: wireCall || { id: `stream:${streamScope}:${segment}`, confirmed: false, streaming: true } });
  const belongsToCurrentCall = block => block.llm_call?.id === ownership().llm_call.id;

  const syncBlocks = () => {
    finalText = localAssistantBlocks
      .filter((b) => b.type === "text")
      .map((b) => b.content)
      .join("");
    scheduleSync();
    const merged = mergeDocumentBlocks(localAssistantBlocks);
    const docBlock = merged.find((b) => b.type === "document_block" && b.in_progress && b.doc_id);
    if (docBlock && docBlock.content !== undefined && coreApi?.runtimeBaseUrl) {
      if (saveDocDebounceTimer) clearTimeout(saveDocDebounceTimer);
      saveDocDebounceTimer = setTimeout(() => {
        saveDocDebounceTimer = null;
        saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docBlock.doc_id, docBlock.content).catch((err) =>
          console.warn("[FlowDoc] 流式同步失败:", err),
        );
      }, 600);
    }
  };

  const appendTextChunk = (chunk) => {
    if (!chunk) return;
    const last = localAssistantBlocks[localAssistantBlocks.length - 1];
    if (last && last.type === "text" && belongsToCurrentCall(last)) {
      last.content += chunk;
    } else {
      localAssistantBlocks = [...localAssistantBlocks, { type: "text", content: chunk, ...ownership() }];
    }
    syncBlocks();
  };

  const appendThinkingChunk = (chunk) => {
    if (!chunk) return;
    const last = localAssistantBlocks[localAssistantBlocks.length - 1];
    if (last && last.type === "thinking" && !last.closed && belongsToCurrentCall(last)) {
      last.content += chunk;
      syncBlocks();
    } else {
      localAssistantBlocks = [
        ...localAssistantBlocks,
        { type: "thinking", content: chunk, closed: false, startedAt: Date.now(), ...ownership() },
      ];
      syncBlocks();
    }
  };

  const closeOpenThinking = () => {
    const last = localAssistantBlocks[localAssistantBlocks.length - 1];
    if (last && last.type === "thinking" && !last.closed) {
      last.closed = true;
      last.endedAt = Date.now();
      syncBlocks();
    }
  };

  const leavePrefill = () => {
    prefillActive = false;
  };

  const restorePrefillIfBlank = () => {
    prefillActive = localAssistantBlocks.length === 0 && !finalText;
  };

  const upsertToolBlock = (toolName, patch) => {
    const normalizedName = String(toolName || "unknown_tool");
    let updated = false;
    localAssistantBlocks = localAssistantBlocks.map((item) => {
      if (!updated && belongsToCurrentCall(item) && item.type === "tool" && item.tool_name === normalizedName && item.status !== "completed") {
        updated = true;
        const mergedPatch = { ...patch };
        if (patch.status === "completed" && patch.result !== undefined) {
          mergedPatch.result = mergeFinalToolResultPreserveAttachmentTransfer(item.result, patch.result);
        }
        return { ...item, ...mergedPatch };
      }
      return item;
    });
    if (!updated) {
      localAssistantBlocks = [
        ...localAssistantBlocks,
        {
          type: "tool",
          ...ownership(),
          tool_name: normalizedName,
          status: patch.status || "running",
          arguments: patch.arguments ?? "",
          result: patch.result ?? null,
        },
      ];
    }
    syncBlocks();
  };

  const findLastToolBlockByIndex = (index) => {
    for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
      if (belongsToCurrentCall(localAssistantBlocks[i]) && localAssistantBlocks[i].type === "tool" && localAssistantBlocks[i].index === index) return i;
    }
    return -1;
  };

  const upsertToolBlockByIndex = (idx, name, patch) => {
    const i = findLastToolBlockByIndex(idx);
    const existingCompleted = i >= 0 && localAssistantBlocks[i].status === "completed";
    if (i >= 0 && !existingCompleted) {
      localAssistantBlocks[i] = { ...localAssistantBlocks[i], ...patch };
    } else {
      localAssistantBlocks = [
        ...localAssistantBlocks,
        {
          type: "tool",
          ...ownership(),
          index: idx,
          tool_name: name || "",
          status: "pending",
          arguments: "",
          result: null,
          ...patch,
        },
      ];
    }
    syncBlocks();
  };

  function onEvent(eventPayload) {
    if (disposed) return;
    if (eventPayload.type === "context_compaction_activity") {
      if (!streamDone && !suspendedAwaitingUser && typeof eventPayload.running === "boolean") {
        setCompactionRunning(eventPayload.running);
      }
      return;
    }
    if (eventPayload.error || eventPayload.done === true
        || ["error", "cancelled", "suspended_awaiting_user", "v2_reload_pending"].includes(eventPayload.type)) {
      setCompactionRunning(false);
    }
    const identity = eventPayload?.llm_call;
    if (identity && typeof identity.request_id === 'string' && identity.request_id
        && typeof identity.run_id === 'string' && identity.run_id
        && Number.isInteger(identity.step) && identity.step > 0
        && Number.isInteger(identity.attempt) && identity.attempt > 0) {
      runId = identity.run_id;
      const id = JSON.stringify([identity.run_id, identity.request_id]);
      if (wireCall?.id !== id) {
        closeOpenThinking();
        stepStartBlocksIdx = localAssistantBlocks.length;
        wireMeta = null;
        wireCall = { id, run_id: identity.run_id, step: identity.step, attempt: identity.attempt, confirmed: true, streaming: true };
      }
    }
    if (eventPayload.type === 'llm_call_start') return;
    if (eventPayload.type === 'llm_call_end') {
      closeOpenThinking();
      const meta = eventPayload.metadata?.llm;
      if (wireCall && meta?.request_id === identity?.request_id && meta?.run_id === identity?.run_id) {
        wireMeta = meta;
        localAssistantBlocks = localAssistantBlocks.map(block => belongsToCurrentCall(block) ? { ...block, llm_meta: meta } : block);
        syncBlocks();
      }
      return;
    }
    if (eventPayload?.type === 'provider_activity') {
      localAssistantBlocks = upsertProviderDisplay(localAssistantBlocks, eventPayload, `${eventPayload.run_id || runId || ''}:${ownership().llm_call.id}`)
        .map(block => block.source === 'provider_projection' && !block.llm_call ? { ...block, ...ownership() } : block);
      syncBlocks();
      return;
    }
    // run_id 就近捕获：v2_run 等事件携带本轮 run_id；记下供上层 park「续到等用户态」的挂起 run。
    if (eventPayload && typeof eventPayload === "object") {
      const rid = eventPayload.run_id != null ? String(eventPayload.run_id) : "";
      if (!activityId && eventPayload.conversation_id) {
        activityId = String(eventPayload.conversation_id);
        activity('begin');
      }
      if (rid) runId = rid;
      if (runId && activityRun !== runId) {
        activityRun = runId;
        activity('run');
      }
    }
    /* Phase 4 reload-pending：必须在所有早期 return（v2_run / error / etc）之前处理。
       reload reconnect 后 buffer replay 第一条往往是 v2_run，会被下面 early return 吞掉，
       如果 setReloadPending(false) 放后面就永远清不掉 banner。 */
    if (eventPayload.type === "v2_reload_pending") {
      // eslint-disable-next-line no-console
      console.warn("[chat_v2 desktop onEvent] v2_reload_pending → setReloadPending(true)");
      setReloadPending?.(true);
      return;
    }
    if (eventPayload.type === "v2_run" || eventPayload.type === "v2_step_rollback") {
      // 这两个事件不带 content，但出现 = server 还活着，安全清 banner
      // eslint-disable-next-line no-console
      console.warn(`[chat_v2 desktop onEvent] ${eventPayload.type} → setReloadPending(false)`);
    }
    // Core 的本地 start_event {type: "conversation"} 在每次开新 fetch（包括 reconnect）时都会先发，
    // 它不证明 server 已恢复，不能用它清 banner——否则 reconnect 200 一回来 banner 就被清了。
    // 其他事件都来自 server (chat_v2 输出)，到达 = server 在线 → 清 banner。
    if (eventPayload.type !== "conversation") {
      setReloadPending?.(false);
    }
    if (eventPayload.type === "v2_run") return;
    if (allowConversationTitle && eventPayload.type === "conversation_title" && typeof eventPayload.title === "string") {
      onConversationMetaUpdate?.(panelId, { title: eventPayload.title });
    }
    if (eventPayload.error) {
      // Core 把上游 chat_v2 的结构化错误（如 regenerate 二次确认安全闸）放进 error_detail。
      // 挂到 err.detail 上，让上层 catch 能按 err.detail.error 弹确认框，而不是当成普通错误文本。
      const errDetail =
        eventPayload.error_detail && typeof eventPayload.error_detail === "object"
          ? eventPayload.error_detail
          : null;
      const err = new Error(
        (errDetail && (errDetail.message || errDetail.error)) || eventPayload.error,
      );
      if (Number.isInteger(eventPayload.error_status)) err.httpStatus = eventPayload.error_status;
      if (errDetail) err.detail = errDetail;
      throw err;
    }
    if (eventPayload.type === "step_timings") {
      // 服务端 setup 时间线（litellm 调用前发）——暂存，待首 token 并入同一条计时日志。纯诊断，不参与业务。
      recordServerStepTimings(eventPayload.timings);
      return;
    }
    if (eventPayload.type === "step_timings_final") {
      // 服务端 LLM 首 token 时间线（首文字 token 发）——暂存，待首 token 并入同一条计时日志。
      recordServerStepTimingsFinal(eventPayload.timings);
      return;
    }
    if (eventPayload.type === "prefill_progress") {
      // 文本由服务器决定；客户端只负责在尚未出现正文 / thinking / 工具卡的
      // prefill 空槽里显示它。乱序或迟到的 pulse 绝不能覆盖真实流内容。
      const text = typeof eventPayload.text === "string" ? eventPayload.text : "";
      if (prefillActive && localAssistantBlocks.length === 0 && !finalText && text) {
        setStreamingText(text);
      }
      return;
    }
    if (eventPayload.type === "thinking") {
      setStreamStatus("thinking");
    }
    if (eventPayload.type === "thinking_delta") {
      leavePrefill();
      markFirstThinking();
      // [eot timer] 起点候选：reasoning delta 也算「有实质内容的 token」，覆盖记录末 token 时刻。
      markEotLastToken();
      recordEotTokenTs();
      setStreamStatus("thinking");
      appendThinkingChunk(typeof eventPayload.content === "string" ? eventPayload.content : "");
      return;
    }
    if (eventPayload.type === "checking_tools") {
      setStreamStatus("checking_tools");
    }
    if (eventPayload.type === "step_complete") {
      closeOpenThinking();
      // 本 step 收尾：下一 step 从当前 blocks 末尾起算，供 v2_step_rollback 精确回滚正在重跑的那一 step。
      stepStartBlocksIdx = localAssistantBlocks.length;
      segment += 1;
    }
    if (eventPayload.type === "v2_step_rollback") {
      segment += 1;
      wireCall = null; wireMeta = null;
      // server reload / 挂起恢复重跑当前 step 前发此事件——回滚本 step 已显示的 partial blocks
      //（投机 tool_call 卡 / 进行中的文本），避免重跑重生成的内容与旧 partial 重复（恢复时还会与已落库的
      // 挂起轮气泡 A 重复，正是「问题卡渲染两份」的根因）。回滚到本 step 起点即可，已 step_complete 的历史段不动。
      if (stepStartBlocksIdx < localAssistantBlocks.length) {
        localAssistantBlocks = localAssistantBlocks.slice(0, stepStartBlocksIdx);
        syncBlocks();
      }
      restorePrefillIfBlank();
    }
    if (eventPayload.type === "llm_attempt_reset") {
      // Steer discards only this attempt's reasoning. Accepted injections and all
      // non-thinking blocks survive; this is not the whole-step retry rollback.
      if (eventPayload.reason === "steer" && eventPayload.scope === "reasoning"
          && Number.isInteger(stepStartBlocksIdx) && stepStartBlocksIdx >= 0
          && stepStartBlocksIdx <= localAssistantBlocks.length) {
        localAssistantBlocks = localAssistantBlocks.filter(
          (block, index) => index < stepStartBlocksIdx || block.type !== "thinking",
        );
        syncBlocks();
        setStreamStatus("thinking");
      }
      return;
    }
    if (eventPayload.type === "llm_retrying") {
      segment += 1;
      wireCall = null; wireMeta = null;
      // Issue #6 companion：server 端 LLM 流中途断开（如 litellm MidStreamFallbackError），
      // 退避后**整步重发**（丢弃重发语义）。复位口径与 v2_step_rollback 相同：回滚到本 step
      // 起点（半截正文/思考/投机工具卡一并丢弃），已 step_complete 的历史段与已完成工具卡不动；
      // 重发的流会从零重产 text/thinking/tool_call 帧。服务端已 abort 自己的 TTS 合成器；桌面侧
      // onTextDelta（voiceAutoPlay 试点）目前无调用方接线，接线时需在 retrying 丢弃在途语句。
      // eslint-disable-next-line no-console
      console.warn(
        `[chat_v2 desktop onEvent] llm_retrying attempt=${eventPayload.attempt}/${eventPayload.max_attempts} → 回滚本 step 半截块`,
      );
      closeOpenThinking();
      if (stepStartBlocksIdx < localAssistantBlocks.length) {
        localAssistantBlocks = localAssistantBlocks.slice(0, stepStartBlocksIdx);
        syncBlocks();
      }
      restorePrefillIfBlank();
      setStreamStatus("llm_retrying");
      return;
    }
    if (eventPayload.type === "user_injection") {
      // P2 用户「立刻穿插」：内联进当前流式工作块，并回调上层撤掉乐观钉
      localAssistantBlocks = upsertInjection(localAssistantBlocks, eventPayload);
      syncBlocks();
      if (typeof onUserInjection === "function") {
        try {
          onUserInjection(eventPayload);
        } catch {
          /* ignore */
        }
      }
    }
    if (eventPayload.type === "task_event") {
      // 后台任务事件（成功/失败一视同仁）：trigger 走独立气泡，injection 内联进当前工作块，均按稳定 ID 去重
      const stableId =
        eventPayload._msg_id ||
        (eventPayload.task_event?.notification_id
          ? `task-event-${eventPayload.task_event.notification_id}`
          : null);
      const arrival = eventPayload.arrival || "injection";
      if (arrival === "trigger" && typeof onTriggerTaskEvent === "function") {
        try {
          onTriggerTaskEvent({
            _msg_id: stableId,
            task_event: eventPayload.task_event,
            content: eventPayload.content,
            arrival: "trigger",
          });
        } catch {
          /* ignore */
        }
      } else {
        localAssistantBlocks = upsertTaskEventBlock(localAssistantBlocks, {
          _msg_id: stableId,
          task_event: eventPayload.task_event,
          content: eventPayload.content,
          arrival,
        });
        syncBlocks();
      }
    }
    if (eventPayload.type === "send_queue_trigger") {
      // P2：消费待发队首作为新 trigger 用户回合。先把当前 assistant 回合的块/文本交给上层定格，
      //     再重置本 session 的流式累积块，让续跑的新回合从空白开始（done 再 re-fetch 纠正）。
      const assistantBlocks = mergeDocumentBlocks(localAssistantBlocks);
      const assistantText = finalText;
      localAssistantBlocks = [];
      wireCall = null; wireMeta = null;
      segment += 1;
      stepStartBlocksIdx = 0;
      syncBlocks();
      if (typeof onSendQueueTrigger === "function") {
        try {
          onSendQueueTrigger({
            assistantBlocks,
            assistantText,
            content: eventPayload.content,
            metadata: eventPayload.metadata,
          });
        } catch {
          /* ignore */
        }
      }
    }
    if (eventPayload.type === "tool_call_start") {
      leavePrefill();
      closeOpenThinking();
      const idx = eventPayload.index ?? 0;
      upsertToolBlockByIndex(idx, eventPayload.name, {
        tool_name: eventPayload.name || "",
        status: "pending",
        arguments: "",
        streaming_content: "",
      });
    }
    if (eventPayload.type === "tool_call_delta") {
      leavePrefill();
      const idx = eventPayload.index ?? 0;
      const i = findLastToolBlockByIndex(idx);
      if (i >= 0) {
        localAssistantBlocks[i] = {
          ...localAssistantBlocks[i],
          arguments: (localAssistantBlocks[i].arguments || "") + (eventPayload.arguments_delta || ""),
        };
        syncBlocks();
      }
    }
    if (eventPayload.type === "tool_call_ready") {
      leavePrefill();
      const idx = eventPayload.index ?? 0;
      upsertToolBlockByIndex(idx, eventPayload.name, {
        tool_name: eventPayload.name || "",
        arguments: eventPayload.arguments ?? "{}",
        status: "waiting",
      });
    }
    if (eventPayload.type === "tool_call_executing") {
      const idx = eventPayload.index ?? 0;
      const i = findLastToolBlockByIndex(idx);
      noteToolStart(eventPayload.name || eventPayload.tool_name || (i >= 0 && localAssistantBlocks[i].tool_name));
      if (i >= 0) {
        localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "running" };
        setStreamStatus("tool_running");
        syncBlocks();
      }
    }
    if (eventPayload.type === "tool_call_done") {
      const idx = eventPayload.index ?? 0;
      const i = findLastToolBlockByIndex(idx);
      if (i >= 0) {
        localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed" };
        setStreamStatus("tool_result");
        syncBlocks();
      }
    }
    if (eventPayload.type === "tool_start") {
      noteToolStart(eventPayload.tool_name);
      leavePrefill();
      setStreamStatus("tool_running");
      if (typeof eventPayload.index === "number") {
        upsertToolBlockByIndex(eventPayload.index, eventPayload.tool_name, {
          status: "running",
          arguments: eventPayload.arguments ?? "",
          streaming_content: "",
        });
      } else {
        upsertToolBlock(eventPayload.tool_name, {
          status: "running",
          arguments: eventPayload.arguments ?? "",
          streaming_content: "",
        });
      }
    }
    if (eventPayload.type === "tool_stream") {
      // 与其它分支统一走 localAssistantBlocks + syncBlocks（合帧节流）：此前这里直接对 React state 做
      // 函数式更新，绕开 localAssistantBlocks，导致合帧后 getLocalAssistantBlocks()（Stop/收尾落最后一条
      // assistant 用）读不到本地 cursor-agent 的实时输出。改为同一套「找最后一个 running 同名工具块」的
      // 就地定位 + 不可变替换，语义与原函数式更新完全一致。
      const chunk = typeof eventPayload.chunk === "string" ? eventPayload.chunk : "";
      if (chunk) {
        const toolName = eventPayload.tool_name || "local_cursor_agent";
        let targetIdx = -1;
        for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
          if (
            belongsToCurrentCall(localAssistantBlocks[i]) &&
            localAssistantBlocks[i].type === "tool" &&
            localAssistantBlocks[i].tool_name === toolName &&
            localAssistantBlocks[i].status === "running"
          ) {
            targetIdx = i;
            break;
          }
        }
        if (targetIdx >= 0) {
          const cur = localAssistantBlocks[targetIdx].streaming_content || "";
          let next;
          if (chunk.startsWith(cur)) {
            next = chunk;
          } else if (cur.endsWith(chunk) || chunk === cur) {
            next = cur;
          } else {
            next = cur + chunk;
          }
          localAssistantBlocks = localAssistantBlocks.map((item, idx) =>
            idx === targetIdx ? { ...item, streaming_content: next } : item,
          );
          syncBlocks();
        }
      }
    }
    if (eventPayload.type === "safety_confirmation_required") {
      setStreamStatus("awaiting_safety_confirmation");
      const toolName = eventPayload.tool_name || "";
      let updated = false;
      // 优先按 index 精准命中，避免并行多工具时落到错的卡上；老服务端不带 index 时回退按 tool_name 找
      let attachedIdx = -1;
      if (typeof eventPayload.index === "number") {
        const ix = findLastToolBlockByIndex(eventPayload.index);
        if (ix >= 0 && localAssistantBlocks[ix].status !== "completed") attachedIdx = ix;
      }
      if (attachedIdx < 0) {
        for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
          const item = localAssistantBlocks[i];
          if (item.type === "tool" && item.tool_name === toolName && item.status !== "completed") {
            attachedIdx = i;
            break;
          }
        }
      }
      if (attachedIdx >= 0) {
        const item = localAssistantBlocks[attachedIdx];
        const merged = mergeToolBlockResultForSafetyEvent(item.result, eventPayload);
        localAssistantBlocks[attachedIdx] = {
          ...item,
          status: "awaiting_confirmation",
          arguments: reviewArgumentsForSafetyEvent(item, eventPayload),
          review_id: eventPayload.review_id || "",
          conversation_id: eventPayload.conversation_id || panelId || "",
          review: eventPayload.review || {},
          command: eventPayload.command || "",
          cwd: eventPayload.cwd || item.cwd || "",
          ...(merged != null ? { result: merged } : {}),
        };
        updated = true;
      }
      if (!updated) {
        const merged = mergeToolBlockResultForSafetyEvent(null, eventPayload);
        localAssistantBlocks.push({
          type: "tool",
          ...ownership(),
          tool_name: toolName,
          status: "awaiting_confirmation",
          arguments: reviewArgumentsForSafetyEvent(null, eventPayload),
          review_id: eventPayload.review_id || "",
          conversation_id: eventPayload.conversation_id || panelId || "",
          review: eventPayload.review || {},
          command: eventPayload.command || "",
          cwd: eventPayload.cwd || "",
          result: merged,
        });
      }
      syncBlocks();
    }
    if (eventPayload.type === "tool_authorization_required") {
      // 批量标题解密 / 档B对话访问授权：把授权请求挂到触发它的工具 block（list_conversations /
      // request_conversation_access），置 status=awaiting_authorization + auth_request，按钮内嵌进该工具卡。
      const authReq = {
        kind: eventPayload.authorization_kind === "access" ? "access" : "titles",
        // send=写授权（subagent_continue 向无钥加密对话发消息）/ read=读授权：仅切卡片文案，
        // 决策链路仍走 access。CursorAgentCard 据 authReq.action 切「允许发送/读取」。
        action: ["send", "use_agent"].includes(eventPayload.authorization_action)
          ? eventPayload.authorization_action
          : "read",
        request_id: String(eventPayload.request_id || ""),
        requester_conversation_id: String(eventPayload.requester_conversation_id || ""),
        count: Number(eventPayload.count || 0),
        target_ids: Array.isArray(eventPayload.target_ids) ? eventPayload.target_ids.map(String) : [],
        target_conversation_id: String(eventPayload.target_conversation_id || ""),
        reason: String(eventPayload.reason || ""),
        // 本次要解哪几把钥 → 决策时透传给 Core（它才持 K_user、负责包 wire）
        need_conv_key: eventPayload.need_conv_key !== false,
        need_agent_key: eventPayload.need_agent_key === true,
        target_agent_id: String(eventPayload.target_agent_id || ""),
      };
      if (authReq.request_id) {
        let attachedIdx = -1;
        if (typeof eventPayload.index === "number") {
          const ix = findLastToolBlockByIndex(eventPayload.index);
          if (ix >= 0 && localAssistantBlocks[ix].status !== "completed") attachedIdx = ix;
        }
        if (attachedIdx < 0) {
          for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
            const item = localAssistantBlocks[i];
            if (item.type === "tool" && item.tool_name === eventPayload.tool_name && item.status !== "completed") {
              attachedIdx = i;
              break;
            }
          }
        }
        if (attachedIdx >= 0) {
          localAssistantBlocks[attachedIdx] = {
            ...localAssistantBlocks[attachedIdx],
            status: "awaiting_authorization",
            auth_request: authReq,
            authorization_error: "",
          };
          syncBlocks();
        }
      }
    }
    if (eventPayload.type === "tool_result_chunk") {
      const idx = eventPayload.index ?? 0;
      const i = findLastToolBlockByIndex(idx);
      if (i >= 0) {
        const result = mergeToolResultChunk(localAssistantBlocks[i].result, eventPayload);
        localAssistantBlocks[i] = { ...localAssistantBlocks[i], result };
        syncBlocks();
      }
    }
    if (eventPayload.type === "tool_result") {
      setStreamStatus("tool_result");
      if (eventPayload.resumed && eventPayload.tool_call_id) {
        // 续起注入结果：挂起工具卡在**持久化 messages** 里、不在本 stream 的 localAssistantBlocks，
        // 只回调上层按 tool_call_id 把它置 completed。**绝不**再走下面的 index/upsertToolBlock ——
        // resumed 事件无 index，upsertToolBlock 会在空的续起流里**新建一张重复工具卡**（续跑时闪出第二张
        // list_conversations 卡的根因），流式结束合并后才消失。用 else-if 短路掉。
        onResumedToolResult?.(eventPayload.tool_call_id, eventPayload.result);
      } else if (typeof eventPayload.index === "number") {
        const i = findLastToolBlockByIndex(eventPayload.index);
        if (i >= 0) {
          const prevR = localAssistantBlocks[i].result;
          localAssistantBlocks[i] = {
            ...localAssistantBlocks[i],
            status: "completed",
            result: mergeFinalToolResultPreserveAttachmentTransfer(prevR, eventPayload.result),
          };
          syncBlocks();
        }
      } else {
        upsertToolBlock(eventPayload.tool_name, { status: "completed", result: eventPayload.result });
      }
      if (eventPayload.tool_name === "open_tool_packages" || eventPayload.tool_name === "close_tool_packages") {
        onToolPackageResult?.(eventPayload.tool_name, eventPayload.result);
      }
      dispatchCowriterAnchorSubdocsRefreshForToolResult(eventPayload.tool_name, eventPayload.result);
      // Agent 跑了 git 写操作（commit/push/checkout…）→ 刷新开着的对应 Git Graph 面板；
      // 没开对应仓库的面板时是纯 no-op。
      dispatchGitGraphRefreshForToolResult(eventPayload.tool_name, eventPayload.result);
      // Agent 往磁盘写了东西（write_file / exec_command 造文件…）→ 刷新目录树里受影响的目录；
      // 没开 Cocoder 时是纯 no-op。
      dispatchFileTreeRefreshForToolResult(eventPayload.tool_name, eventPayload.result);
      if (eventPayload.tool_name === "stop_doc_recording") {
        const docId = eventPayload.result?.doc_id;
        const startIdx = localAssistantBlocks.findIndex((b) => b.type === "tool" && b.tool_name === "start_doc_recording");
        const textParts =
          startIdx >= 0
            ? localAssistantBlocks
                .slice(startIdx + 1)
                .filter((b) => b.type === "text")
                .map((b) => b.content || "")
            : [];
        const content = textParts.join("\n\n").trim();
        if (docId && coreApi?.runtimeBaseUrl) {
          stopDocSavePromise = saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docId, content).catch((err) => {
            console.warn("[FlowDoc] 文档落盘失败:", err);
            return null;
          });
        }
      }
    }
    // 仅真正的文本增量帧（TextDelta = {content, done}，不带 type）才当正文 append。
    // task_event / user_injection / send_queue_trigger 等带 type 的帧已由各自分支渲染成块，
    // 且这些 if 非互斥、上面分支不 return——少了 !type 守卫，它们的 content 会被这里二次
    // append 成正文文本（task_event 表现为「卡片 + 原文 JSON 复述」）。与 Web 的 else-if 互斥链对齐。
    if (typeof eventPayload.content === "string" && eventPayload.content.length > 0 && !eventPayload.type) {
      leavePrefill();
      reportFirstAssistantText();
      // [eot timer] 起点候选：每个正文 content delta 覆盖记录末 token 时刻；流结束后即最后一个实质 token。
      markEotLastToken();
      recordEotTokenTs();
      setStreamStatus("streaming_text");
      closeOpenThinking();
      appendTextChunk(eventPayload.content);
      if (typeof onTextDelta === "function") {
        try {
          onTextDelta(eventPayload.content); // TTS 试点：同步喂给自动朗读（静默容错，内部自兜异常）
        } catch {
          /* TTS 绝不冒泡影响文字流式显示 */
        }
      }
    }
    if (eventPayload.type === "usage") {
      onUsageEvent?.(eventPayload);
    }
    if (eventPayload.type === "context_usage") {
      usageConversationId = eventPayload.conversation_id || usageConversationId;
      onContextUsageEvent?.(eventPayload);
    }
    if (eventPayload.type === "history_revision") {
      onContextUsageHistory?.(eventPayload);
      return onHistoryRevision?.(eventPayload);
    }
    if (eventPayload.type === "cowriter_layout") {
      onCowriterLayout?.(eventPayload);
    }
    if (eventPayload.type === "suspended_awaiting_user") {
      // 本轮挂起等用户确认/回答：算流结束(done:true)，但标记挂起，让 panel 跳过 hydrate 替换，
      // 保留 awaiting 卡（review_id/awaiting 态在本地 blocks 里，server 消息里没有）。
      suspendedAwaitingUser = true;
    }
    if (eventPayload.done === true) {
      clearBrowserControlVisual();
      streamDone = true;
      activity('done');
      // [eot timer] 末两个实质 token 间隔（LLM 流尾停顿）：done 早于 loading→false 触发的 reportEotUiReady，
      // 故在此就位，待合并打印。需两个时间戳都有（至少两个实质 token）才有间隔可言。
      if (lastContentTokenMs != null && prevContentTokenMs != null) {
        markEotLastTokenGap(lastContentTokenMs - prevContentTokenMs);
      }
      // [eot timer] 子节点：SSE 流结束（done 事件）→ 记尾差（末 token → 流结束）。终点在 panel 量 UI 就绪。
      markEotSseEnd();
      // P2 兜底续发：把本 run 收尾时的待发余量透给上层（挂起态一并带出，由上层决定是否续发）。
      if (typeof onDone === "function") {
        try {
          onDone({
            send_queue_pending: Number(eventPayload.send_queue_pending || 0),
            suspendedAwaitingUser,
          });
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    onEvent,
    onDisconnect: () => {
      clearBrowserControlVisual();
      setCompactionRunning(false);
    },
    async applyStopDocSnapshot() {
      if (stopDocSavePromise) {
        const snapshotId = await stopDocSavePromise;
        if (snapshotId != null) {
          localAssistantBlocks = localAssistantBlocks.map((item) => {
            if (item.type === "tool" && item.tool_name === "stop_doc_recording") {
              return { ...item, result: { ...(item.result || {}), snapshot_id: snapshotId } };
            }
            return item;
          });
        }
      }
      finalText = localAssistantBlocks
        .filter((b) => b.type === "text")
        .map((b) => b.content)
        .join("");
    },
    getStreamDone: () => streamDone,
    getSuspendedAwaitingUser: () => suspendedAwaitingUser,
    getRunId: () => runId,
    getFinalText: () => finalText,
    getLocalAssistantBlocks: () => localAssistantBlocks,
    /** 收尾/取消/卸载时调用：丢弃尚未派发的合帧更新并使本 session 之后的 syncBlocks 不再派发，
     *  防止迟到的 rAF 把调用方随后清空/替换的流式 UI 状态又重新点亮（串话）。 */
    cancelPendingSync: () => {
      clearBrowserControlVisual();
      cancelPendingSync();
    },
  };
}
