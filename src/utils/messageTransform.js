import { historyCallIdentity } from "./llmCallGroups.js";
import { injectionBlock, upsertInjection } from "./injectionIdentity.mjs";
import { mergeDocumentBlocks } from "./mergeCallDocumentBlocks.js";
import { isRawTaskEventInRunInjection } from "../flops-chat-ui/utils/assistantTurnBoundary.js";

/** 从服务端存的 "Message metadata (not user speech): sent_at=...; ..." 系统消息里解析出 metadata，供下一条 user 使用 */
export function parseMessageMetadataFromSystemContent(content) {
  if (!content || typeof content !== "string") return null;
  const sentAtMatch = content.match(/sent_at=([^;\s]+)/);
  if (!sentAtMatch) return null;
  const meta = { timestamp: sentAtMatch[1] };
  const deviceIdMatch = content.match(/device_id=([^;\s]+)/);
  if (deviceIdMatch && deviceIdMatch[1] !== "null" && deviceIdMatch[1] !== "undefined")
    meta.device_id = deviceIdMatch[1];
  return meta;
}

function metaFlagTruthy(v) {
  return v === true || v === 1 || v === "true";
}

/** 服务端 isMeta user：不入 UI，且不打断 assistant+tool 连续合并（判定须与 serverMessageToLocal 一致） */
export function rawUserMessageIsMetaOnly(msg) {
  if (!msg || typeof msg.role !== "string" || msg.role !== "user") return false;
  if (metaFlagTruthy(msg.isMeta)) return true;
  const md = msg.metadata;
  if (md && typeof md === "object" && metaFlagTruthy(md.isMeta)) return true;
  return false;
}

/** 后台任务完成事件（isMeta user + kind=task_event）：不进 LLM 视角，但要在对话流里渲染成全宽灰条 */
export function rawUserMessageIsTaskEvent(msg) {
  if (!msg || msg.role !== "user") return false;
  if (msg.kind !== "task_event") return false;
  if (metaFlagTruthy(msg.isMeta)) return true;
  const md = msg.metadata;
  if (md && typeof md === "object" && metaFlagTruthy(md.isMeta)) return true;
  return false;
}

/** task_event 原始消息 → 独立气泡（触发：自成一个 turn 头） */
function taskEventToLocal(msg) {
  return {
    _msg_id: msg._msg_id ?? null,
    role: "task_event",
    content: typeof msg.content === "string" ? msg.content : "",
    task_event: msg.task_event || null,
    arrival: msg.arrival || "trigger",
  };
}

/** task_event 原始消息 → assistant turn 内的 inline block（穿插：并入当前工作块，不另起 turn） */
function taskEventToBlock(msg) {
  return {
    _msg_id: msg._msg_id ?? null,
    type: "task_event",
    content: typeof msg.content === "string" ? msg.content : "",
    task_event: msg.task_event || null,
    arrival: msg.arrival || "injection",
  };
}

/** 穿插判定：arrival==='injection' 的 task_event 仅在同一 run 续跑时并入当前 assistant turn 渲染。 */
function rawTaskEventIsInjection(rawMessages, index, assistantGroup) {
  return isRawTaskEventInRunInjection(rawMessages, index, assistantGroup);
}

/** P2 真实用户消息的「立刻穿插」：role=user、arrival=injection、非 task_event、非纯 meta */
function rawUserMessageIsInjection(msg) {
  return (
    !!msg &&
    msg.role === "user" &&
    msg.kind !== "task_event" &&
    msg.arrival === "injection" &&
    !rawUserMessageIsMetaOnly(msg)
  );
}

/** 穿插用户消息 → assistant turn 内 inline block */
function userInjectionToBlock(msg) {
  return injectionBlock(msg);
}

import { displayActivities } from "./providerActivity.mjs";

export function serverMessageToLocal(msg, inheritedMetadata) {
  if (!msg || typeof msg.role !== "string") return null;
  const role = msg.role;
  const rawContent = msg.content;
  const content =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
        : "";
  if (role === "system") return null;
  if (role === "user") {
    if (rawUserMessageIsTaskEvent(msg)) return taskEventToLocal(msg);
    if (rawUserMessageIsMetaOnly(msg)) return null;
    // 旧 system 消息只补时间/设备；不能覆盖掉 Ref 明文或解密错误状态。
    const metadata = inheritedMetadata ? { ...(msg.metadata || {}), ...inheritedMetadata } : (msg.metadata || null);
    return { role: "user", content, metadata, _msg_id: msg._msg_id ?? null, arrival: msg.arrival ?? null };
  }
  if (role === "assistant") {
    const text = typeof rawContent === "string" ? rawContent : "";
    const llm = msg.metadata && typeof msg.metadata.llm === "object" ? msg.metadata.llm : null;
    return {
      role: "assistant",
      content: text,
      blocks: [{ type: "text", content: text }, ...displayActivities(msg)],
      _msg_id: msg._msg_id ?? null,
      run_id: msg.run_id ?? null,
      ...(llm ? { llmCalls: [llm] } : null),
      // TTS 落库音频（metadata.audio）随消息带过来，供回放按钮读取；不带过来则 msg.metadata.audio 恒 undefined
      ...(msg.metadata && msg.metadata.audio ? { metadata: { audio: msg.metadata.audio } } : null),
    };
  }
  return null;
}

/** 从单条 tool 消息解析 result（content 常为 JSON 字符串；兼容已反序列化对象） */
export function parseToolMessageResult(msg) {
  if (!msg || msg.role !== "tool") return null;
  if (msg.content && typeof msg.content === "object" && !Array.isArray(msg.content)) {
    return msg.content;
  }
  const raw = typeof msg.content === "string" ? msg.content : "";
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return raw;
  }
}

/** 将服务端的一轮 assistant/tool 序列合并成一条本地 assistant（含 blocks：按顺序 text + tool 卡片） */
export function coalesceAssistantTurn(messages) {
  if (!messages || messages.length === 0) return null;
  const blocks = [];
  let fullContent = "";
  let groupRunId = null;
  let groupAudio = null; // 服务端 TTS 落库的音频（metadata.audio），挂在本 run 某条 assistant 上
  const llmCalls = []; // 同一 run/step 的重复片段共享一份调用元数据。
  const callSlots = new Map();
  const hasLlmMetadata = messages.some(msg => msg.role === "assistant" && msg.metadata?.llm && typeof msg.metadata.llm === "object");
  let reasoningRaw = ""; // 聚合本气泡内所有 reasoning_content，供消息详情弹窗
  let reasoningSeconds = null; // 聚合本气泡内所有 reasoning_seconds，供消息详情弹窗
  const toolByCallId = new Map();
  for (let k = 0; k < messages.length; k++) {
    const m = messages[k];
    if (m && m.role === "tool" && m.tool_call_id != null && String(m.tool_call_id)) {
      toolByCallId.set(String(m.tool_call_id), m);
    }
  }
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      // run 边界标记：这条气泡归属哪个 run（取本组 assistant 的 run_id）。供前端恢复时按 run 粒度
      // 决定 truncate（只砍 active run 的未完成输出，保留其它 run 的已落库内容，如挂起轮 A）。
      if (msg.run_id != null) groupRunId = msg.run_id;
      if (msg.metadata && msg.metadata.audio) groupAudio = msg.metadata.audio;
      const identity = historyCallIdentity(msg);
      let callIndex = callSlots.get(identity.id);
      if (callIndex == null) {
        callIndex = llmCalls.length;
        callSlots.set(identity.id, callIndex);
        llmCalls.push(msg.metadata?.llm && typeof msg.metadata.llm === "object" ? msg.metadata.llm : {});
      } else if (msg.metadata?.llm && typeof msg.metadata.llm === "object") {
        // Later fragments may carry the final usage snapshot; never sum snapshots.
        llmCalls[callIndex] = msg.metadata.llm;
      }
      const ownership = { llm_index: callIndex, llm_call: identity };
      blocks.push(...displayActivities(msg).map(block => ({ ...block, ...ownership })));
      // 推理 / 思考字段（多别名兼容，与 server reasoning_wire 对齐）：先于正文渲染为可折叠思考块
      const rawReasoning =
        (typeof msg.reasoning_content === "string" && msg.reasoning_content) ||
        (typeof msg.thinking === "string" && msg.thinking) ||
        (typeof msg.reasoning === "string" && msg.reasoning) ||
        "";
      if (rawReasoning && rawReasoning.trim()) {
        reasoningRaw = rawReasoning;
        const rsRaw =
          typeof msg.reasoning_seconds === "number"
            ? msg.reasoning_seconds
            : Number(msg.reasoning_seconds);
        const seconds = Number.isFinite(rsRaw) && rsRaw > 0 ? rsRaw : null;
        if (seconds != null) reasoningSeconds = seconds;
        const block = { type: "thinking", content: rawReasoning, closed: true, ...ownership };
        if (seconds != null) block.seconds = seconds;
        blocks.push(block);
      }
      const raw = (msg.content != null ? String(msg.content) : "").trim();
      const text = raw || "";
      if (text) {
        blocks.push({ type: "text", content: text, ...ownership });
        fullContent += (fullContent ? "\n\n" : "") + text;
      }
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length > 0) {
        for (let j = 0; j < toolCalls.length; j++) {
          const tc = toolCalls[j];
          const fn = typeof tc === "object" && tc && tc.function ? tc.function : {};
          const name = fn.name != null && fn.name !== "" ? fn.name : "unknown";
          const args =
            typeof fn.arguments === "string"
              ? fn.arguments
              : JSON.stringify(fn.arguments != null ? fn.arguments : {});
          const tcId = tc && tc.id != null ? String(tc.id) : "";
          const posMsg = messages[i + 1 + j];
          const toolMsg =
            posMsg && posMsg.role === "tool" && (!tcId || !posMsg.tool_call_id || String(posMsg.tool_call_id) === tcId)
              ? posMsg
              : (tcId ? toolByCallId.get(tcId) || null : posMsg);
          const result = toolMsg && toolMsg.role === "tool" ? parseToolMessageResult(toolMsg) : null;
          blocks.push({
            type: "tool",
            tool_name: name,
            // 挂起/恢复：刷新后据 pending_safety_review.tool_call_id 把对应卡重建成可点确认态，故需保留 id。
            tool_call_id: tc && tc.id != null ? String(tc.id) : "",
            status: "completed",
            arguments: args,
            result,
            ...ownership,
          });
        }
        i += 1 + toolCalls.length;
        continue;
      }
      i++;
    } else if (msg.role === "tool") {
      i++;
    } else if (msg.role === "user" && msg.kind === "task_event") {
      blocks.push(taskEventToBlock(msg));
      i++;
    } else if (rawUserMessageIsInjection(msg)) {
      blocks.splice(0, blocks.length, ...upsertInjection(blocks, userInjectionToBlock(msg)));
      i++;
    } else {
      i++;
    }
  }
  if (blocks.length === 0) return null;
  const mergedBlocks = mergeDocumentBlocks(blocks);
  const canonicalReply = [...messages].reverse().find(m => m.role === 'assistant' && m._msg_id);
  const eventAnchor = canonicalReply?.metadata?.background_event_anchor;
  return {
    role: "assistant",
    content: fullContent || "(empty)",
    blocks: mergedBlocks,
    callSourceBlocks: blocks,
    _msg_id: canonicalReply?._msg_id ?? null,
    run_id: groupRunId,
    reasoning_content: reasoningRaw || null,
    reasoning_seconds: reasoningSeconds,
    ...(hasLlmMetadata ? { llmCalls } : null),
    ...(groupAudio || eventAnchor ? {
      metadata: {
        ...(groupAudio ? { audio: groupAudio } : null),
        ...(eventAnchor ? { background_event_anchor: eventAnchor } : null),
      },
    } : null),
  };
}

/**
 * v2 流式进行中：去掉最后一条 user 之后、属于当前 active run 的未完成回复，避免与 currentAssistantBlocks
 * 重复展示。传入 activeRunId 时按 run 边界精确截断（治本），否则退化为「最后 user 之后全砍」（向后兼容）。
 */
export function truncateMessagesAfterLastUser(messages, activeRunId) {
  if (!Array.isArray(messages)) return messages;
  let lastUserIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    // task_event（后台任务灰条）按边界保留，避免流式时被截掉
    if (messages[i]?.role === "user" || messages[i]?.role === "task_event") lastUserIdx = i;
  }
  if (lastUserIdx < 0) return messages;
  const head = messages.slice(0, lastUserIdx + 1);
  const tail = messages.slice(lastUserIdx + 1);
  // run 边界（治本）：只砍「最后 user 之后、且属于当前 active run」的消息——它们是 active run 的未完成
  // 输出，会被 SSE replay 从头重填。其它 run 的已落库内容（典型：挂起轮的 assistant A，run_id≠active）必须
  // 保留——它不在 active run 的 replay buffer 里，砍了要等整轮结束 reload 才回来（这正是续起后刷新只剩续起
  // 段、点确认/答完后本轮消息消失的根因）。activeRunId 缺失时退化为旧的「最后 user 之后全砍」一刀切。
  if (!activeRunId) return head;
  const keptTail = tail.filter((m) => {
    const rid = m && m.run_id != null ? String(m.run_id) : null;
    // 只砍明确属于 active run 的（其未完成输出会被 SSE replay 从头重填）；无 run_id 或属于其它 run 的
    // 一律保留——宁可保留也不误砍（重复显示比内容丢失轻得多，治本后 active 的 partial 都会带 run_id）。
    return rid !== String(activeRunId);
  });
  return [...head, ...keptTail];
}

/** 把服务端消息列表转为本地列表：过滤 system；把 metadata 挂到 user 上；将 assistant+tool*+assistant 合并成一条带 blocks 的 assistant */
export function rawMessagesToLocal(rawMessages) {
  let pendingMetadata = null;
  const out = [];
  let assistantGroup = [];
  // 每条本地消息的「起始 raw 下标」（窗口内）。配合 messageWindowMeta.viewStart 得到
  // 不随上滚 prepend / 追加 append 漂移的全局稳定 key，供虚拟列表保住滚动锚点（取经 FlopsMobile）。
  let groupStartRawIndex = -1;
  function flushAssistantGroup() {
    const one = coalesceAssistantTurn(assistantGroup);
    if (one) {
      if (groupStartRawIndex >= 0) one._key = groupStartRawIndex;
      out.push(one);
    }
    assistantGroup = [];
    groupStartRawIndex = -1;
  }
  const arr = rawMessages || [];
  for (let i = 0; i < arr.length; i++) {
    const msg = arr[i];
    if (!msg || typeof msg.role !== "string") continue;
    if (msg.role === "system") {
      const parsed = parseMessageMetadataFromSystemContent(msg.content);
      if (parsed) pendingMetadata = parsed;
      continue;
    }
    if (msg.role === "user") {
      if (rawUserMessageIsInjection(msg) && assistantGroup.length > 0) {
        assistantGroup.push(msg);
        pendingMetadata = null;
        continue;
      }
      if (rawUserMessageIsTaskEvent(msg)) {
        if (rawTaskEventIsInjection(arr, i, assistantGroup) && assistantGroup.length > 0) {
          assistantGroup.push(msg);
          pendingMetadata = null;
          continue;
        }
        flushAssistantGroup();
        pendingMetadata = null;
        out.push({ ...taskEventToLocal(msg), _key: i });
        continue;
      }
      if (rawUserMessageIsMetaOnly(msg)) {
        pendingMetadata = null;
        continue;
      }
      flushAssistantGroup();
      const inherited = pendingMetadata;
      pendingMetadata = null;
      const local = serverMessageToLocal(msg, inherited);
      if (local) {
        local._key = i;
        out.push(local);
      }
      continue;
    }
    if (msg.role === "assistant" || msg.role === "tool") {
      // run 边界：不同 run 的 assistant 不并入同一气泡 —— 让恢复时的 truncate 能按 run 粒度精确保留挂起轮、
      // 砍除续起轮的未完成输出（否则挂起轮 A 被并入续起轮 B 的气泡、整条按 B=active 一刀砍掉，正是历史消息
      // 流式中消失的根因）。只在 run_id 真正变化时拆（仅挂起→续起这种跨 run 场景）；正常单 run 多 step 的
      // assistant 共享同一 run_id 仍合并成一条，且 VirtualMessageList 把相邻 assistant 行连续堆叠渲染，视觉无割裂。
      if (msg.role === "assistant" && assistantGroup.length > 0 && msg.run_id != null) {
        const gr = assistantGroup.find((m) => m.role === "assistant" && m.run_id != null);
        if (gr && String(gr.run_id) !== String(msg.run_id)) {
          flushAssistantGroup();
        }
      }
      if (assistantGroup.length === 0) groupStartRawIndex = i;
      assistantGroup.push(msg);
      continue;
    }
  }
  flushAssistantGroup();
  return out;
}

/**
 * 服务端 messages 为「原始」OpenAI 式列表；usage_runs[].last_message_index 是该数组下标。
 * 合并后的本地 assistant 下标与原始不一致，本函数建立 rawIndex -> localAssistantIndex。
 */
export function mapRawMessageIndexToLocalAssistantIndex(rawMessages) {
  const rawToLocal = new Map();
  let pendingMetadata = null;
  const out = [];
  let assistantGroup = [];

  function flushAssistantGroup() {
    if (assistantGroup.length === 0) return;
    const groupMsgs = assistantGroup.map((x) => x.msg);
    const one = coalesceAssistantTurn(groupMsgs);
    if (one) {
      out.push(one);
      const localAssistantIdx = out.length - 1;
      for (const { rawIndex } of assistantGroup) {
        rawToLocal.set(rawIndex, localAssistantIdx);
      }
    }
    assistantGroup = [];
  }

  const arr = rawMessages || [];
  for (let i = 0; i < arr.length; i++) {
    const msg = arr[i];
    if (!msg || typeof msg.role !== "string") continue;
    if (msg.role === "system") {
      const parsed = parseMessageMetadataFromSystemContent(msg.content);
      if (parsed) pendingMetadata = parsed;
      continue;
    }
    if (msg.role === "user") {
      if (rawUserMessageIsInjection(msg) && assistantGroup.length > 0) {
        assistantGroup.push({ msg, rawIndex: i });
        pendingMetadata = null;
        continue;
      }
      if (rawUserMessageIsTaskEvent(msg)) {
        if (rawTaskEventIsInjection(arr, i, assistantGroup) && assistantGroup.length > 0) {
          assistantGroup.push({ msg, rawIndex: i });
          pendingMetadata = null;
          continue;
        }
        flushAssistantGroup();
        pendingMetadata = null;
        out.push(taskEventToLocal(msg));
        continue;
      }
      if (rawUserMessageIsMetaOnly(msg)) {
        pendingMetadata = null;
        continue;
      }
      flushAssistantGroup();
      const inherited = pendingMetadata;
      pendingMetadata = null;
      const local = serverMessageToLocal(msg, inherited);
      if (local) out.push(local);
      continue;
    }
    if (msg.role === "assistant" || msg.role === "tool") {
      if (msg.role === "assistant" && assistantGroup.length > 0 && msg.run_id != null) {
        const gr = assistantGroup.find((x) => x.msg.role === "assistant" && x.msg.run_id != null);
        if (gr && String(gr.msg.run_id) !== String(msg.run_id)) {
          flushAssistantGroup();
        }
      }
      assistantGroup.push({ msg, rawIndex: i });
      continue;
    }
  }
  flushAssistantGroup();
  return rawToLocal;
}

/**
 * 原始 messages 每条记录下标 → rawMessagesToLocal 合并后的「气泡」下标（user 一条一泡，assistant+tool 多合一泡）。
 */
export function mapRawMessageIndexToLocalBubbleIndex(rawMessages) {
  const rawToLocal = new Map();
  let pendingMetadata = null;
  const out = [];
  let assistantGroup = [];

  function flushAssistantGroup() {
    if (assistantGroup.length === 0) return;
    const groupMsgs = assistantGroup.map((x) => x.msg);
    const one = coalesceAssistantTurn(groupMsgs);
    if (one) {
      out.push(one);
      const localIdx = out.length - 1;
      for (const { rawIndex } of assistantGroup) {
        rawToLocal.set(rawIndex, localIdx);
      }
    }
    assistantGroup = [];
  }

  const arr = rawMessages || [];
  for (let i = 0; i < arr.length; i++) {
    const msg = arr[i];
    if (!msg || typeof msg.role !== "string") continue;
    if (msg.role === "system") {
      const parsed = parseMessageMetadataFromSystemContent(msg.content);
      if (parsed) pendingMetadata = parsed;
      continue;
    }
    if (msg.role === "user") {
      if (rawUserMessageIsInjection(msg) && assistantGroup.length > 0) {
        assistantGroup.push({ msg, rawIndex: i });
        pendingMetadata = null;
        continue;
      }
      if (rawUserMessageIsTaskEvent(msg)) {
        if (rawTaskEventIsInjection(arr, i, assistantGroup) && assistantGroup.length > 0) {
          assistantGroup.push({ msg, rawIndex: i });
          pendingMetadata = null;
          continue;
        }
        flushAssistantGroup();
        pendingMetadata = null;
        out.push(taskEventToLocal(msg));
        rawToLocal.set(i, out.length - 1);
        continue;
      }
      if (rawUserMessageIsMetaOnly(msg)) {
        pendingMetadata = null;
        continue;
      }
      flushAssistantGroup();
      const inherited = pendingMetadata;
      pendingMetadata = null;
      const local = serverMessageToLocal(msg, inherited);
      if (local) {
        out.push(local);
        rawToLocal.set(i, out.length - 1);
      }
      continue;
    }
    if (msg.role === "assistant" || msg.role === "tool") {
      if (msg.role === "assistant" && assistantGroup.length > 0 && msg.run_id != null) {
        const gr = assistantGroup.find((x) => x.msg.role === "assistant" && x.msg.run_id != null);
        if (gr && String(gr.msg.run_id) !== String(msg.run_id)) {
          flushAssistantGroup();
        }
      }
      assistantGroup.push({ msg, rawIndex: i });
      continue;
    }
  }
  flushAssistantGroup();
  return rawToLocal;
}

function insertBeforePreMergeToPostMerge(blocks, insertBeforePre) {
  if (insertBeforePre <= 0) return 0;
  if (!blocks || blocks.length === 0) return 0;
  let i = 0;
  let post = 0;
  while (i < blocks.length) {
    if (insertBeforePre === i) return post;
    const b = blocks[i];
    if (b.type === "tool" && b.tool_name === "start_doc_recording") {
      let j = i + 1;
      while (j < blocks.length) {
        const next = blocks[j];
        if (next.type === "text") {
          if (insertBeforePre === j) return post;
          j++;
        } else if (next.type === "tool" && next.tool_name === "stop_doc_recording") {
          if (insertBeforePre === j) return post;
          j++;
          break;
        } else {
          break;
        }
      }
      post++;
      i = j;
      continue;
    }
    post++;
    i++;
  }
  return post;
}

function extractAssistantGroupContainingRawIndex(arr, e) {
  let pendingMetadata = null;
  let assistantGroup = [];
  for (let i = 0; i < arr.length; i++) {
    const msg = arr[i];
    if (!msg || typeof msg.role !== "string") continue;
    if (msg.role === "system") {
      const parsed = parseMessageMetadataFromSystemContent(msg.content);
      if (parsed) pendingMetadata = parsed;
      continue;
    }
    if (msg.role === "user") {
      if (
        (rawTaskEventIsInjection(arr, i, assistantGroup) || rawUserMessageIsInjection(msg)) &&
        assistantGroup.length > 0
      ) {
        assistantGroup.push({ msg, rawIndex: i });
        continue;
      }
      if (rawUserMessageIsTaskEvent(msg)) {
        if (assistantGroup.some((x) => x.rawIndex === e)) return assistantGroup;
        assistantGroup = [];
        pendingMetadata = null;
        continue;
      }
      if (rawUserMessageIsMetaOnly(msg)) {
        pendingMetadata = null;
        continue;
      }
      if (assistantGroup.some((x) => x.rawIndex === e)) return assistantGroup;
      assistantGroup = [];
      pendingMetadata = null;
      continue;
    }
    if (msg.role === "assistant" || msg.role === "tool") {
      if (msg.role === "assistant" && assistantGroup.length > 0 && msg.run_id != null) {
        const gr = assistantGroup.find((x) => x.msg.role === "assistant" && x.msg.run_id != null);
        if (gr && String(gr.msg.run_id) !== String(msg.run_id)) {
          if (assistantGroup.some((x) => x.rawIndex === e)) return assistantGroup;
          assistantGroup = [];
        }
      }
      assistantGroup.push({ msg, rawIndex: i });
      continue;
    }
  }
  if (assistantGroup.some((x) => x.rawIndex === e)) return assistantGroup;
  return null;
}

function buildPreMergeBlocksWithRawStarts(group) {
  const blocks = [];
  const starts = [];
  const messages = group.map((x) => x.msg);
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const rawIdx = group[i].rawIndex;
    if (msg.role === "assistant") {
      const raw = (msg.content != null ? String(msg.content) : "").trim();
      const text = raw || "";
      if (text) {
        blocks.push({ type: "text", content: text });
        starts.push(rawIdx);
      }
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length > 0) {
        for (let j = 0; j < toolCalls.length; j++) {
          const tc = toolCalls[j];
          const fn = typeof tc === "object" && tc && tc.function ? tc.function : {};
          const name = fn.name != null && fn.name !== "" ? fn.name : "unknown";
          const args =
            typeof fn.arguments === "string"
              ? fn.arguments
              : JSON.stringify(fn.arguments != null ? fn.arguments : {});
          const toolMsg = messages[i + 1 + j];
          const result = toolMsg && toolMsg.role === "tool" ? parseToolMessageResult(toolMsg) : null;
          // 工具结果可能尚未返回，先用发起调用的助手消息定位工具卡。
          const toolRawIdx = group[i + 1 + j]?.rawIndex ?? rawIdx;
          blocks.push({
            type: "tool",
            tool_name: name,
            // 挂起/恢复：刷新后据 pending_safety_review.tool_call_id 把对应卡重建成可点确认态，故需保留 id。
            tool_call_id: tc && tc.id != null ? String(tc.id) : "",
            status: "completed",
            arguments: args,
            result,
          });
          starts.push(toolRawIdx);
        }
        i += 1 + toolCalls.length;
        continue;
      }
      i++;
    } else if (msg.role === "tool") {
      i++;
    } else if (msg.role === "user" && msg.kind === "task_event") {
      blocks.push(taskEventToBlock(msg));
      starts.push(rawIdx);
      i++;
    } else if (rawUserMessageIsInjection(msg)) {
      blocks.splice(0, blocks.length, ...upsertInjection(blocks, userInjectionToBlock(msg)));
      starts.push(rawIdx);
      i++;
    } else {
      i++;
    }
  }
  return { blocks, starts };
}

function findInsertBeforePreIndex(starts, e) {
  for (let b = 0; b < starts.length; b++) {
    if (starts[b] >= e) return b;
  }
  return starts.length;
}

export function rawCoversExclusiveEndToVisualPlacement(rawMessages, coversExclusiveEnd) {
  const e =
    typeof coversExclusiveEnd === "number" && Number.isFinite(coversExclusiveEnd)
      ? Math.floor(coversExclusiveEnd)
      : NaN;
  const arr = rawMessages || [];
  if (!Array.isArray(arr) || arr.length === 0 || !Number.isFinite(e) || e < 0 || e >= arr.length) {
    return null;
  }
  const msgAtE = arr[e];
  if (!msgAtE || typeof msgAtE.role !== "string") return null;

  const bubbleMap = mapRawMessageIndexToLocalBubbleIndex(arr);
  if (!bubbleMap.has(e)) return null;
  const localIdx = bubbleMap.get(e);

  if (msgAtE.role === "user") {
    return { kind: "beforeBubble", insertBeforeIndex: localIdx, coversExclusiveEndRaw: e };
  }

  if (msgAtE.role !== "assistant" && msgAtE.role !== "tool") return null;

  const group = extractAssistantGroupContainingRawIndex(arr, e);
  if (!group || group.length === 0) return null;

  const { blocks: preBlocks, starts } = buildPreMergeBlocksWithRawStarts(group);
  const insertBeforePre = findInsertBeforePreIndex(starts, e);
  const insertBeforeBlockIndex = insertBeforePreMergeToPostMerge(preBlocks, insertBeforePre);

  return {
    kind: "insideAssistant",
    assistantMessageIndex: localIdx,
    insertBeforeBlockIndex,
    coversExclusiveEndRaw: e,
  };
}

/** 将 usage 的 last_message_index（原始下标）解析为本地 assistant 气泡下标 */
export function resolveLocalAssistantIndexFromRawUsageIndex(rawToLocal, rawIdx) {
  if (!(rawToLocal instanceof Map) || typeof rawIdx !== "number" || rawIdx < 0) return -1;
  if (rawToLocal.has(rawIdx)) return rawToLocal.get(rawIdx);
  for (let d = 1; d <= 12; d++) {
    const j = rawIdx - d;
    if (j >= 0 && rawToLocal.has(j)) return rawToLocal.get(j);
  }
  return -1;
}

export { mergeDocumentBlocks };
