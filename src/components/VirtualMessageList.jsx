import { extractInjectionAttachments } from "../flops-chat-ui/userMessageMedia.js";
import LlmCallBoundary from "./LlmCallBoundary.jsx";
import { injectionBlocks, reconcileInjections } from "../utils/injectionIdentity.mjs";
import { resolveRegenerateAnchor } from '../utils/regenerateRequest.mjs';
import { Fragment, useMemo, useState, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { defaultRangeExtractor } from '@tanstack/virtual-core';
import {
  MarkdownContent,
  ThinkingHeartbeatSlot,
  ContextCompressDivider,
  UserMessageBubbleRow,
  TtsReadingControlHost,
  isStreamResumeContinuation,
  resolveAssistantTurnState,
} from '../flops-chat-ui';
import MiniSlateComposer from './MiniSlateComposer.jsx';
import { formatUsageHoverDetail, formatUsageTiny } from '../utils/formatUsage.js';
import { globalVoiceAudio } from '../utils/globalVoiceAudio.js';
import TaskEventCard from './TaskEventCard.jsx';
import AssistantMarkdownWithRefs from './AssistantMarkdownWithRefs.jsx';
import ReplyCompletedTime from './ReplyCompletedTime.jsx';
import { useMessageDetailsMenu } from './useMessageDetailsMenu.jsx';

/**
 * ask_user_question 卡的内容签名：仅取各问的 header+question 文本（不含选项 / 不依赖 result 状态 / 格式差异），
 * 用于跨「持久化气泡（arguments 经 JSON.stringify 可能重排）」与「stream 回放块（server 原样 arguments）」匹配
 * 同一个问题。非 ask 卡 / 解析不出 questions / 空 → 返回 null（视作无签名，不参与去重）。
 */
function askCardSignature(block) {
  if (block?.type !== 'tool' || String(block?.tool_name || '') !== 'ask_user_question') return null;
  let qs = null;
  try {
    const raw = block.arguments;
    const obj = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {};
    if (Array.isArray(obj.questions)) qs = obj.questions;
  } catch {
    qs = null;
  }
  if (!Array.isArray(qs) || qs.length === 0) return null;
  return JSON.stringify(qs.map((q) => [String(q?.header || ''), String(q?.question || '')]));
}

/**
 * 与 resolveContextCompressDividerPlacement 结果对应，在 virtualRows 里找到要滚到的那一行（含分界的行）。
 * @param {Array<{ k: string, i?: number }>} virtualRows
 * @param {object | null} placement
 * @returns {number} 下标，找不到为 -1
 */
export function getVirtualRowIndexForContextPlacement(virtualRows, placement) {
  if (!placement || !Array.isArray(virtualRows) || virtualRows.length === 0) {
    return -1;
  }
  if (placement.kind === 'beforeIndex') {
    for (let j = 0; j < virtualRows.length; j += 1) {
      if (virtualRows[j].k === 'cc-before') {
        return j;
      }
    }
    return -1;
  }
  if (placement.kind === 'afterLastVisible') {
    for (let j = 0; j < virtualRows.length; j += 1) {
      if (virtualRows[j].k === 'cc-after') {
        return j;
      }
    }
    return -1;
  }
  if (placement.kind === 'insideAssistantBlocks') {
    const ai = placement.assistantMessageIndex;
    if (typeof ai !== 'number' || !Number.isFinite(ai)) {
      return -1;
    }
    for (let j = 0; j < virtualRows.length; j += 1) {
      const r = virtualRows[j];
      if (r.k === 'asst' && r.i === ai) {
        return j;
      }
    }
    return -1;
  }
  return -1;
}

/**
 * 长对话时仅挂载视口附近消息行，滚动父为 .chat-messages（getScrollElement）。
 * 行模型与「逻辑气泡」一一对应：before/after 压缩分界、user、assistant、无回复、独立流式气泡等。
 * ref.scrollToEnd()：用 virtualizer.scrollToIndex(last, end)，与 getMaxScrollOffset 对齐，避免只设 scrollTop 时停在「最后一行中间」。
 */
const VirtualMessageList = forwardRef(function VirtualMessageList(
  {
  showAgentLoopDebug = false,
  chatMessagesScrollRef,
  messages,
  /** 当前窗口首条消息的服务端绝对索引（messageWindowMeta.viewStart）。
   *  上滚 prepend 后 viewStart 减、本地 idx 加，offset+idx 恒定 → item key 跨 prepend 稳定，
   *  虚拟器保留已测高度、不整列重排，滚动锚点才能保住。 */
  messageKeyOffset = 0,
  conversation,
  conversationId,
  conversationFetchLoading,
  lastAssistantMessageIndex,
  contextCompressPlacement,
  modelConfigSnapshot,
  usageByAssistantIdx,
  completedAtByAssistantIdx,
  showTokenUsageInChat,
  usageCurrencyDisplay,
  onActivateCowriterFromDoc,
  requestRegenerate,
  requestReprocess,
  requestContinueAgent,
  loading,
  streaming,
  streamingFromResume,
  activeRunContinuesTurn = null,
  currentAssistantBlocks,
  streamBlocks,
  liveInjections,
  streamStatusLabel,
  autoCompacting,
  trailingThinkingText = null,
  assistantBubbleName,
  editingUserAfterIndex,
  setEditingUserAfterIndex,
  onEditComposerBridgeReady,
  onEditComposerBridgeClear,
  mergeStreamIntoLastAssistant,
  canContinueAgentTail,
  renderBlock,
  /** 桌面：error 角色消息渲染；不传则忽略 error 行 */
  renderErrorRow,
  /** 桌面：用户消息重新生成按钮额外禁用条件 */
  userMessageRegenDisabled,
  /** 实验：停用虚拟化——所有行直接按文档流渲染（无估算/测量/绝对定位），让浏览器原生 scroll
   *  anchoring(overflow-anchor) 接管，普通滚动与上滚加载位置都由浏览器自动维持，无抖、无过渡。 */
  nonVirtual = false,
  onShowMessageDetails,
  onOpenSubagentView,
  onOpenConversation,
  },
  ref,
) {
  // 文本消息右键「显示消息详情」菜单（组件顶层单实例，避免在 map/条件里调 hook）
  const { openMenuAt, menuPortal } = useMessageDetailsMenu(onShowMessageDetails, { ...conversation, id: conversationId });
  const renderCallBlock = (message, blocks, block, blockIdx, ...args) => {
    const sources = block.callSourceBlocks || [block];
    const previous = blocks.slice(0, blockIdx).flatMap(b => b.callSourceBlocks || [b]);
    const seen = new Set(previous.map(b => b.llm_call?.id));
    const boundaries = sources.filter(b => {
      const id = b.llm_call?.id;
      if (!id || seen.has(id)) return false;
      seen.add(id); return true;
    });
    const select = source => ({ ...message, _llmCallId: source.llm_call.id });
    const renderArgs = [...args];
    renderArgs[10] = block.llm_call && onShowMessageDetails ? () => onShowMessageDetails(select(block)) : undefined;
    return <Fragment key={`${args[0]}-call-${blockIdx}`}>
      {showAgentLoopDebug && boundaries.map(source => <LlmCallBoundary key={source.llm_call.id} identity={source.llm_call}
        onDetails={onShowMessageDetails ? () => onShowMessageDetails(select(source)) : undefined}
        onContextMenu={e => openMenuAt(e, select(source))} />)}
      {renderBlock(block, blockIdx, ...renderArgs)}
    </Fragment>;
  };
  // 全局语音的实时播放态：正在流式朗读哪个 conv 的哪个 run。用于给对应 assistant 消息的
  // 回放按钮点亮为「播放中」（见 globalVoiceAudio.onPlaybackChange）。
  const [voicePlayback, setVoicePlayback] = useState({ playing: false, conversationId: '', runId: null });
  useEffect(() => globalVoiceAudio.onPlaybackChange(setVoicePlayback), []);
  const handleStopLiveVoice = useCallback(() => globalVoiceAudio.stop(), []);

  // Local ordinal is only an edit-selection key. Requests bind persisted IDs.
  const userCountBefore = useMemo(() => {
    const n = messages.length;
    const acc = new Array(n + 1);
    acc[0] = 0;
    for (let i = 0; i < n; i += 1) {
      const m = messages[i];
      // 与服务端 _is_standalone_user_turn 同口径：injection（立刻穿插）折叠进回合、不算独立轮
      const isStandaloneUser = m?.role === 'user' && !m?.isMeta && m?.arrival !== 'injection';
      acc[i + 1] = acc[i] + (isStandaloneUser ? 1 : 0);
    }
    return acc;
  }, [messages]);

  const compactionPlaceholder = autoCompacting ? (
    <div className="assistant-text-block" role="status">
      <MarkdownContent deferredMarkdown={false} text="Compressing Context ..." />
    </div>
  ) : null;
  const waitingPlaceholder = compactionPlaceholder || (
    trailingThinkingText ? <ThinkingHeartbeatSlot text={trailingThinkingText} /> : null
  );

  const virtualRows = useMemo(() => {
    if (conversationFetchLoading) return [];
    const rows = [];
    const ccPl = contextCompressPlacement;
    const n = messages.length;
    for (let idx = 0; idx < n; idx += 1) {
      if (ccPl?.kind === 'beforeIndex' && idx === ccPl.insertBeforeIndex) {
        rows.push({ k: 'cc-before' });
      }
      const msg = messages[idx];
      if (msg?.role === 'user') {
        rows.push({ k: 'user', i: idx });
      } else if (msg?.role === 'assistant') {
        rows.push({ k: 'asst', i: idx });
      } else if (msg?.role === 'task_event') {
        rows.push({ k: 'task-event', i: idx });
      } else if (msg?.role === 'error' && typeof renderErrorRow === 'function') {
        rows.push({ k: 'error', i: idx });
      }
    }
    if (ccPl?.kind === 'afterLastVisible' && n > 0) {
      rows.push({ k: 'cc-after' });
    }
    const showNo = n > 0 && !loading && !streaming && messages[n - 1]?.role === 'user';
    if (showNo) {
      rows.push({ k: 'no-reply', i: n - 1 });
    }
    if (streaming && !mergeStreamIntoLastAssistant) {
      rows.push({ k: 'stream' });
    }
    return rows;
  }, [
    messages,
    contextCompressPlacement,
    conversationFetchLoading,
    loading,
    streaming,
    mergeStreamIntoLastAssistant,
    renderErrorRow,
  ]);

  /** 流式并到最后一条 assistant 时，该气泡内带 continue 区，必须始终挂载（即使用户上滚到更早消息） */
  const pinnedAsstRowIndex = useMemo(() => {
    if (!mergeStreamIntoLastAssistant || !streaming) return -1;
    for (let i = 0; i < virtualRows.length; i += 1) {
      const r = virtualRows[i];
      if (r.k === 'asst' && r.i === lastAssistantMessageIndex) {
        return i;
      }
    }
    return -1;
  }, [virtualRows, mergeStreamIntoLastAssistant, streaming, lastAssistantMessageIndex]);

  // B 续起流式续段：仅当活跃恢复流确为同一轮续跑（无 user / task_event 边界，且服务端未标为独立新轮）
  // 时才隐藏 stream 行 agent header，避免后台触发新轮被误当成上一已完成回复的续段。
  const streamIsResumeContinuation = isStreamResumeContinuation({
    messages,
    streaming,
    streamingFromResume,
    activeRunContinuesTurn,
  });

  // 续起「问题卡重复两次」修复：挂起→点选项续起时，按 run 边界截断会保留属于挂起轮的「气泡 A」——
  // 它在 messages 里已渲染那张 ask_user_question 卡（用户点的就是它）；而续起 run 的
  // subscribe_only(replay_from=0) 会把同一张投机问题卡再回放进 stream 行（v2_step_rollback 撤回前有
  // 可见窗口），于是两张卡同时渲染 = 闪现两次。
  //
  // 上一版修复按「messages 里有未答 ask 卡」做闸——失效了：用户点完答案后，POST /ask/answer 已把答案落库成
  // ask tool_call 后面的 tool 结果消息；adoptResumeRun 这次 hydrate 时，coalesceAssistantTurn 据该结果把气泡 A
  // 的 ask block 标成 result.status==='answered'（终态）→ 闸判 false → 不去重 → stream 投机卡照样画出来。
  // 即「已答 ⇒ 闸不命中」正是双份的来源。
  //
  // 治本：按问题内容（header+question 文本）做身份匹配，与答没答无关——气泡 A 的卡和 stream 回放的卡来自
  // 同一个 tool_call，问题文本必然一致。stream 工具块按 index 建、不带 tool_call_id，无法按 id 去重，但
  // arguments 里带 questions，可据此算稳定签名跨「持久化(JSON.stringify 重排)」与「stream(原样 args)」匹配。
  // 仅作用于续起流：续起后 agent 真正问的「新一问」签名不在 messages 里 → 不会被误伤（它本就会 park 后落库）。
  const messagesAskSignatures = useMemo(() => {
    const set = new Set();
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m?.role !== 'assistant' || !Array.isArray(m.blocks)) continue;
      for (const b of m.blocks) {
        const sig = askCardSignature(b);
        if (sig) set.add(sig);
      }
    }
    return set;
  }, [messages]);

  const streamBlocksForRender = useMemo(() => {
    if (!streamingFromResume || messagesAskSignatures.size === 0 || !Array.isArray(streamBlocks)) {
      return streamBlocks;
    }
    const filtered = streamBlocks.filter((b) => {
      if (b?.type !== 'tool' || String(b?.tool_name || '') !== 'ask_user_question') return true;
      const sig = askCardSignature(b);
      // 签名命中 messages 里某张 ask 卡 = 同一问的回放投机副本 → 滤掉。
      // 回放早期 arguments 尚未补全（签名算不出）时也一并抑制：此刻卡内无可用内容，且续起流里这张几乎
      // 必是气泡 A 的投机回放；补全后若是真·新一问，其签名不在 messages → 自然恢复显示。
      if (sig == null) return false;
      return !messagesAskSignatures.has(sig);
    });
    // 引用稳定：没滤掉任何块时原样返回，避免每帧新数组触发无谓重渲染。
    return filtered.length === streamBlocks.length ? streamBlocks : filtered;
  }, [streamBlocks, streamingFromResume, messagesAskSignatures]);

  // 按行类型/内容粗估高度：固定 140 对矮的 user/task 行高估、对长 assistant 行低估，行进视口时
  // 实测纠偏幅度大 → 抖动。按内容估让初始占位接近真实高度，纠偏幅度小、几乎不抖（实测后仍会缓存精确值）。
  const estimateRowSize = (index) => {
    const r = virtualRows[index];
    if (!r) return 140;
    if (r.k === 'cc-before' || r.k === 'cc-after') return 44;
    if (r.k === 'no-reply') return 96;
    const m = r.i != null ? messages[r.i] : null;
    if (r.k === 'user' || r.k === 'task-event') {
      const len = typeof m?.content === 'string' ? m.content.length : 0;
      // 基数含时间戳行(~20px) + 工具栏(~24px) + 气泡内边距，避免低估导致进视口纠偏
      return Math.min(400, Math.max(92, Math.ceil(len / 48) * 22 + 92));
    }
    if (r.k === 'asst') {
      let len = 0;
      if (typeof m?.content === 'string') len += m.content.length;
      if (Array.isArray(m?.blocks)) {
        for (const b of m.blocks) {
          if (typeof b?.content === 'string') len += b.content.length;
          else len += 200; // 工具卡/文档块等非文本块给个保底高度
        }
      }
      return Math.min(2400, Math.max(120, Math.ceil(len / 48) * 22 + 80));
    }
    return 140;
  };

  // 稳定全局 key：viewStart + 该消息的起始 raw 下标 _key = 不随 prepend/append 漂移的绝对位置。
  // 流式/乐观插入的消息无 _key（在末尾、不受 prepend 影响），退回本地下标且加前缀避免与 raw key 撞。
  const computeRowKey = (r) => {
    if (!r) return 'row-x';
    if (r.k === 'user' || r.k === 'asst' || r.k === 'task-event') {
      const m = messages[r.i];
      const kk = m && typeof m._key === 'number' ? messageKeyOffset + m._key : `l${r.i}`;
      return `${r.k}-${kk}`;
    }
    if (r.k === 'no-reply') return `no-reply-${r.i}`;
    return r.k;
  };

  const virtualizer = useVirtualizer({
    // 文档流分支自己处理贴底/摘要定位/分页锚点；不要让虚拟器的滚动监听
    // 再触发全量行重渲染。保留 hook 顺序，只有真正虚拟化时才订阅和测量。
    enabled: !nonVirtual,
    count: virtualRows.length,
    getScrollElement: () => (chatMessagesScrollRef ? chatMessagesScrollRef.current : null),
    estimateSize: estimateRowSize,
    // 测量四舍五入成整数：getBoundingClientRect().height 带小数，滚动时亚像素来回跳 → 虚拟器持续
    // 重算位置 → 排版抽搐。取整后高度稳定，消除这类亚像素抖动。
    measureElement: (element) =>
      element ? Math.round(element.getBoundingClientRect().height) : 0,
    // overscan 适中：太大→上滚加载时上方被测量的行多、bottom-anchor 每帧重设的过渡更明显；太小→快速
    // 滚动即时解析 markdown 来不及。8 兼顾。
    overscan: 8,
    /** 与 .chat-messages-inner 底缝、底部锚点协调 */
    scrollPaddingEnd: 8,
    rangeExtractor: (range) => {
      const base = defaultRangeExtractor(range);
      if (pinnedAsstRowIndex < 0) return base;
      if (base.includes(pinnedAsstRowIndex)) return base;
      return [...base, pinnedAsstRowIndex].sort((a, b) => a - b);
    },
    getItemKey: (index) => computeRowKey(virtualRows[index]),
  });

  useImperativeHandle(
    ref,
    () => ({
      scrollToEnd: (shouldFollow) => {
        const n = virtualRows.length;
        if (n === 0) return;
        const allowed = () => typeof shouldFollow !== 'function' || shouldFollow();
        if (nonVirtual) {
          const el = chatMessagesScrollRef ? chatMessagesScrollRef.current : null;
          if (!el) return;
          const run = () => {
            if (!allowed()) return;
            el.scrollTop = el.scrollHeight;
          };
          run();
          requestAnimationFrame(() => {
            run();
            requestAnimationFrame(run);
          });
          return;
        }
        const lastIdx = n - 1;
        const run = () => {
          if (!allowed()) return;
          virtualizer.scrollToIndex(lastIdx, { align: 'end', behavior: 'auto' });
        };
        run();
        requestAnimationFrame(() => {
          run();
          requestAnimationFrame(run);
        });
      },
      /**
       * 先滚到含「摘要分界」的虚拟行（挂载 DOM），再交外层用 querySelector 做垂直微调。
       * @param {object | null} placement
       * @param {() => void} [onRowVisible]
       */
      scrollToContextCompressAnchor: (placement, onRowVisible) => {
        const rowIdx = getVirtualRowIndexForContextPlacement(virtualRows, placement);
        if (rowIdx < 0) {
          if (typeof onRowVisible === 'function') {
            onRowVisible();
          }
          return;
        }
        if (nonVirtual) {
          // 非虚拟化：所有行已挂载，直接用 querySelector 把摘要分界行滚到中间
          const el = chatMessagesScrollRef ? chatMessagesScrollRef.current : null;
          const rowEl = el?.querySelectorAll?.('.chat-virtual-row')?.[rowIdx];
          rowEl?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (typeof onRowVisible === 'function') onRowVisible();
            });
          });
          return;
        }
        virtualizer.scrollToIndex(rowIdx, { align: 'center', behavior: 'auto' });
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (typeof onRowVisible === 'function') {
              onRowVisible();
            }
          });
        });
      },
    }),
    [virtualizer, virtualRows, nonVirtual, chatMessagesScrollRef],
  );

  function renderUserAtIdx(idx) {
    const msg = messages[idx];
    if (!msg || msg.role !== 'user') return null;
    if (msg.arrival === 'injection' && extractInjectionAttachments(msg.content, msg.metadata).length) {
      return renderBlock({ ...msg, type: 'user_injection' }, idx, 'standalone-injection');
    }
    const resolvedAnchor = resolveRegenerateAnchor(messages, idx);
    // Editing must replace this user, never a preceding reply or event.
    const anchor = resolvedAnchor?.userMessageId === msg._msg_id ? resolvedAnchor : null;
    const editDisabled = !conversationId || loading || streaming || conversationFetchLoading;
    const afterUserIndex = userCountBefore[idx + 1] - 1;
    return (
      <UserMessageBubbleRow
        content={msg.content}
        metadata={msg.metadata}
        EditComposer={MiniSlateComposer}
        onContextMenu={(e) => openMenuAt(e, msg)}
        afterUserIndex={afterUserIndex}
        requestRegenerate={(_unusedIndex, edit) => requestRegenerate(anchor, edit)}
        editDisabled={editDisabled}
        regenDisabled={editDisabled || !anchor || !!userMessageRegenDisabled}
        regenDisabledReason={!anchor ? '暂时无法定位这条消息的重答位置，编辑内容会保留。' : undefined}
        editingActive={editingUserAfterIndex === afterUserIndex}
        onRequestEdit={() => setEditingUserAfterIndex(afterUserIndex)}
        onDismissEdit={() => setEditingUserAfterIndex(null)}
        onEditComposerBridgeReady={onEditComposerBridgeReady}
        onEditComposerBridgeClear={onEditComposerBridgeClear}
      />
    );
  }

  function renderAssistantAtIdx(idx) {
    const msg = messages[idx];
    if (!msg || msg.role !== 'assistant') return null;
    const {
      isLastAssistantInThread,
      isContinuationAssistant,
      pinContinueStream,
      showEndToolbar,
      lastTextBlockIdx,
      toolbarInLastText,
      copyableReplyText,
    } = resolveAssistantTurnState({
      messages,
      idx,
      lastAssistantMessageIndex,
      streaming,
      streamingFromResume,
      mergeStreamIntoLastAssistant,
      activeRunContinuesTurn,
    });
    // 全局语音正在实时朗读本条消息（conv + run 双匹配）→ 回放按钮显示为播放中、点击可打断。
    const audioLiveStreaming =
      voicePlayback.playing &&
      voicePlayback.runId != null &&
      msg.run_id != null &&
      String(voicePlayback.conversationId) === String(conversationId) &&
      String(voicePlayback.runId) === String(msg.run_id);
    const anchor = resolveRegenerateAnchor(messages, idx);
    const replyActionDisabled = !conversationId || loading || streaming || conversationFetchLoading;
    const regenDisabled = !anchor || replyActionDisabled;
    const continueDisabled = replyActionDisabled;
    const canContinue = isLastAssistantInThread && canContinueAgentTail && typeof requestContinueAgent === 'function';
    const onRegenerateForThis = anchor ? () => requestRegenerate(anchor) : undefined;
    const canRegenerate = Boolean(anchor);
    const segmentTiny =
      showTokenUsageInChat && usageByAssistantIdx[idx]
        ? formatUsageTiny(usageByAssistantIdx[idx], { currencyMode: usageCurrencyDisplay })
        : '';
    const segmentUsageHoverBase =
      showTokenUsageInChat && usageByAssistantIdx[idx]
        ? formatUsageHoverDetail(usageByAssistantIdx[idx], {
            currencyMode: usageCurrencyDisplay,
            modelPriceReference: modelConfigSnapshot.model_price_reference,
            selectedModelId: modelConfigSnapshot.selected_model,
            scope: 'segment',
          })
        : '';
    const ccPl = contextCompressPlacement;
    const ccInside = ccPl?.kind === 'insideAssistantBlocks' && ccPl.assistantMessageIndex === idx;
    const ccBlockInsert =
      ccInside && Array.isArray(msg.blocks) && msg.blocks.length > 0
        ? Math.min(ccPl.insertBeforeBlockIndex, msg.blocks.length)
        : -1;
    const completedAtForTurn = showEndToolbar ? completedAtByAssistantIdx?.[idx] || null : null;
    const completedTimeNode = completedAtForTurn ? (
      <ReplyCompletedTime timestamp={completedAtForTurn} />
    ) : null;
    const hasAudioSegments = Array.isArray(msg.metadata?.audio?.segments) && msg.metadata.audio.segments.length > 0;
    const msgIdStr = String(msg._msg_id || '');
    const runIdStr = String(msg.run_id || '');
    const canSynthesizeAudio = Boolean(
      showEndToolbar &&
        !msg.local_unverified &&
        (msgIdStr || runIdStr) &&
        copyableReplyText &&
        copyableReplyText.trim().length > 0,
    );
    const hasAudioAction = hasAudioSegments || Boolean(audioLiveStreaming) || canSynthesizeAudio;
    const showEndUsage = Boolean(showTokenUsageInChat && isLastAssistantInThread && segmentTiny);
    const hasAnyEndToolbarItem = Boolean(
      copyableReplyText ||
      (canRegenerate && typeof onRegenerateForThis === 'function') ||
      canContinue ||
      hasAudioAction ||
      completedTimeNode ||
      showEndUsage,
    );

    const totalTextBlocks = Array.isArray(msg.blocks)
      ? msg.blocks.filter((b) => b?.type === 'text').length
      : 1;
    let textBlockCounter = 0;

    return (
      <div
        className="assistant-bubble-wrap"
        onContextMenu={(e) => openMenuAt(e, msg)}
      >
        <div className="bubble assistant-bubble">
          {!isContinuationAssistant ? (
            <span className="bubble-role">{assistantBubbleName}</span>
          ) : null}
          {msg.blocks && msg.blocks.length > 0 ? (
            <>
              <div className="tool-cards-wrap">
                {msg.blocks.map((block, blockIdx) => {
                  const textBlockIdx = block.type === 'text' ? textBlockCounter++ : -1;
                  const showContinueAgentHere = isLastAssistantInThread && canContinueAgentTail;
                  const isToolbarTextBlock =
                    block.type === 'text' && blockIdx === lastTextBlockIdx && toolbarInLastText;
                  const regenOpts =
                    block.type === 'text'
                      ? isToolbarTextBlock
                        ? {
                            onRegenerate: onRegenerateForThis,
                            disabled: regenDisabled,
                            showCopyButton: showEndToolbar,
                            showRegenerateButton: canRegenerate && showEndToolbar,
                            showContinueAgentButton: showContinueAgentHere && showEndToolbar,
                            onContinueAgent:
                              showContinueAgentHere && typeof requestContinueAgent === 'function'
                                ? requestContinueAgent
                                : undefined,
                            continueAgentDisabled: continueDisabled,
                            audio: showEndToolbar ? msg.metadata?.audio : undefined,
                            audioMessageId: msgIdStr,
                            audioRunId: runIdStr,
                            audioBlockIdx: textBlockIdx,
                            audioBlockCount: Math.max(1, totalTextBlocks),
                            audioShowButton: showEndToolbar,
                            audioCanSynthesize: canSynthesizeAudio,
                            audioLiveStreaming: showEndToolbar ? audioLiveStreaming : false,
                            onAudioStopLive: handleStopLiveVoice,
                            toolbarAfterActions: completedTimeNode,
                          }
                        : {
                            audio: msg.metadata?.audio,
                            audioMessageId: msgIdStr,
                            audioRunId: runIdStr,
                            audioBlockIdx: textBlockIdx,
                            audioBlockCount: Math.max(1, totalTextBlocks),
                            audioShowButton: false,
                            audioCanSynthesize: false,
                            audioLiveStreaming,
                            onAudioStopLive: handleStopLiveVoice,
                          }
                      : null;
                  const usageHintForBlock =
                    block.type === 'text' &&
                    blockIdx === lastTextBlockIdx &&
                    toolbarInLastText &&
                    showEndUsage &&
                    showEndToolbar
                      ? segmentTiny || undefined
                      : undefined;
                  const usageHoverForBlock =
                    block.type === 'text' &&
                    blockIdx === lastTextBlockIdx &&
                    toolbarInLastText &&
                    showEndUsage &&
                    showEndToolbar
                      ? segmentUsageHoverBase || undefined
                      : undefined;
                  return (
                    <Fragment key={`msg-${idx}-blkwrap-${blockIdx}`}>
                      {ccInside && ccBlockInsert === blockIdx && blockIdx < msg.blocks.length ? (
                        <ContextCompressDivider
                          activeSummary={ccPl.activeSummary}
                          rawMessages={conversation?.messages}
                        />
                      ) : null}
                      {renderCallBlock(msg, msg.blocks,
                        msg.local_unverified && block.type === 'text' ? { ...block, _unverified: true } : block,
                        blockIdx,
                        `msg-${idx}`,
                        regenOpts,
                        usageHintForBlock,
                        usageHoverForBlock,
                        null,
                        null,
                        null,
                        onActivateCowriterFromDoc,
                        pinContinueStream && block.type === 'text' ? false : undefined,
                        onShowMessageDetails && block.llm_index != null
                          ? (e) => openMenuAt(e, { ...msg, _llmCallId: block.llm_call?.id, _llmIndex: block.llm_index })
                          : undefined,
                      )}
                    </Fragment>
                  );
                })}
                {ccInside && ccBlockInsert >= msg.blocks.length ? (
                  <ContextCompressDivider
                    activeSummary={ccPl.activeSummary}
                    rawMessages={conversation?.messages}
                  />
                ) : null}
              </div>
              {!toolbarInLastText && showEndToolbar && hasAnyEndToolbarItem ? (
                <div className="assistant-text-block assistant-usage-toolbar-only">
                  <MarkdownContent
                    text=""
                    copyTextOverride={copyableReplyText}
                    showCopyButton={Boolean(copyableReplyText)}
                    showRegenerateButton={canRegenerate}
                    onRegenerate={onRegenerateForThis}
                    regenerateDisabled={regenDisabled}
                    showContinueAgentButton={Boolean(canContinue)}
                    onContinueAgent={canContinue ? requestContinueAgent : undefined}
                    continueAgentDisabled={continueDisabled}
                    audio={msg.metadata?.audio}
                    audioConversationId={conversationId}
                    audioMessageId={msgIdStr}
                    audioRunId={runIdStr}
                    audioBlockIdx={Math.max(0, textBlockCounter - 1)}
                    audioBlockCount={Math.max(1, textBlockCounter)}
                    audioShowButton={true}
                    audioCanSynthesize={canSynthesizeAudio}
                    audioLiveStreaming={audioLiveStreaming}
                    onAudioStopLive={handleStopLiveVoice}
                    toolbarAfterActions={completedTimeNode}
                    usageHint={showEndUsage ? segmentTiny || undefined : undefined}
                    usageHoverTitle={showEndUsage ? segmentUsageHoverBase || undefined : undefined}
                  />
                </div>
              ) : null}
            </>
          ) : (
            <>
              {ccInside && ccPl.insertBeforeBlockIndex <= 0 ? (
                <ContextCompressDivider
                  activeSummary={ccPl.activeSummary}
                  rawMessages={conversation?.messages}
                />
              ) : null}
              <div className="assistant-text-block">
                <AssistantMarkdownWithRefs
                  deferredMarkdown={pinContinueStream ? false : undefined}
                  unverified={Boolean(msg.local_unverified)}
                  text={msg.content || ''}
                  showCopyButton={showEndToolbar && Boolean(copyableReplyText)}
                  showRegenerateButton={canRegenerate && showEndToolbar}
                  onRegenerate={onRegenerateForThis}
                  regenerateDisabled={regenDisabled}
                  showContinueAgentButton={
                    isLastAssistantInThread && canContinueAgentTail && showEndToolbar
                  }
                  onContinueAgent={
                    isLastAssistantInThread && canContinueAgentTail ? requestContinueAgent : undefined
                  }
                  continueAgentDisabled={continueDisabled}
                  audio={showEndToolbar ? msg.metadata?.audio : undefined}
                  audioConversationId={conversationId}
                  audioMessageId={msgIdStr}
                  audioRunId={runIdStr}
                  audioBlockIdx={0}
                  audioBlockCount={1}
                  audioShowButton={showEndToolbar}
                  audioCanSynthesize={canSynthesizeAudio}
                  audioLiveStreaming={showEndToolbar && audioLiveStreaming}
                  onAudioStopLive={handleStopLiveVoice}
                  toolbarAfterActions={completedTimeNode}
                  usageHint={showEndUsage && showEndToolbar ? segmentTiny || undefined : undefined}
                  usageHoverTitle={
                    showEndUsage && showEndToolbar ? segmentUsageHoverBase || undefined : undefined
                  }
                />
              </div>
            </>
          )}
          {pinContinueStream ? (
            <div className="assistant-continue-stream" aria-live="polite">
              {streamBlocksForRender.length > 0 || waitingPlaceholder ? (
                <div className="tool-cards-wrap">
                  {(() => {
                    const liveStreamRunId =
                      voicePlayback.playing &&
                      voicePlayback.runId != null &&
                      String(voicePlayback.conversationId) === String(conversationId)
                        ? String(voicePlayback.runId)
                        : '';
                    const totalStreamTextBlocks = streamBlocksForRender.filter((b) => b?.type === 'text').length;
                    let streamTextCounter = 0;
                    return streamBlocksForRender.map((block, blockIdx) => {
                      const sTextIdx = block?.type === 'text' ? streamTextCounter++ : -1;
                      const streamRegenOpts =
                        block?.type === 'text' && liveStreamRunId
                          ? {
                              audioRunId: liveStreamRunId,
                              audioBlockIdx: sTextIdx,
                              audioBlockCount: Math.max(1, totalStreamTextBlocks),
                              audioShowButton: false,
                              audioCanSynthesize: false,
                              audioLiveStreaming: true,
                              onAudioStopLive: handleStopLiveVoice,
                            }
                          : null;
                      return renderCallBlock(
                        { role: 'assistant', blocks: currentAssistantBlocks },
                        streamBlocksForRender,
                        block,
                        blockIdx,
                        'stream-cont',
                        streamRegenOpts,
                        undefined,
                        undefined,
                        null,
                        null,
                        null,
                        onActivateCowriterFromDoc,
                        undefined,
                        block.llm_call ? e => openMenuAt(e, { role: 'assistant', blocks: currentAssistantBlocks, _llmCallId: block.llm_call.id }) : undefined,
                      );
                    });
                  })()}
                  {waitingPlaceholder}
                </div>
              ) : (
                <div className="assistant-text-block assistant-continue-hint">
                  {(() => {
                    const _text = currentAssistantBlocks
                      .filter((b) => b.type === 'text')
                      .map((b) => b.content)
                      .join('')
                      .trim();
                    const liveStreamRunId =
                      voicePlayback.playing &&
                      voicePlayback.runId != null &&
                      String(voicePlayback.conversationId) === String(conversationId)
                        ? String(voicePlayback.runId)
                        : '';
                    return _text ? (
                      <AssistantMarkdownWithRefs
                        streaming
                        deferredMarkdown={false}
                        text={_text}
                        audioConversationId={conversationId}
                        audioRunId={liveStreamRunId}
                        audioBlockIdx={0}
                        audioShowButton={false}
                        audioLiveStreaming={Boolean(liveStreamRunId)}
                        onAudioStopLive={handleStopLiveVoice}
                      />
                    ) : null;
                  })()}
                </div>
              )}
              {renderLiveInjections('stream-cont')}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  function renderLiveInjections(keyPrefix) {
    if (!Array.isArray(liveInjections) || liveInjections.length === 0) return null;
    const pending = reconcileInjections(liveInjections,
      [...injectionBlocks(messages), ...(streamBlocks || []), ...(currentAssistantBlocks || [])]);
    return (
      <div className="stream-live-injections">
        {pending.map((inj, i) =>
          renderBlock(
            // content 优先（穿插的可能是含图片段的多模态数组，块渲染器自己抽 text）
            { ...inj, type: 'user_injection', content: inj.content ?? inj.text, arrival: 'injection', _recallable: !inj.consumed },
            i,
            `${keyPrefix}-inj`,
          ),
        )}
      </div>
    );
  }

  function renderVRow(row) {
    switch (row.k) {
      case 'cc-before':
        return (
          <ContextCompressDivider
            activeSummary={contextCompressPlacement?.activeSummary}
            rawMessages={conversation?.messages}
          />
        );
      case 'cc-after':
        return (
          <ContextCompressDivider
            activeSummary={contextCompressPlacement?.activeSummary}
            rawMessages={conversation?.messages}
          />
        );
      case 'user':
        return renderUserAtIdx(row.i);
      case 'asst':
        return renderAssistantAtIdx(row.i);
      case 'task-event': {
        const tmsg = messages[row.i];
        if (!tmsg || tmsg.role !== 'task_event') return null;
        const messageId = tmsg._msg_id;
        const isProtectedAgentWait = Boolean(
          tmsg.task_event?.notification_agent_ciphertext ||
          (tmsg.task_event?.notification_agent_id && tmsg.task_event?.notification_sealed)
        );
        const onReprocess =
          !isProtectedAgentWait && messageId && typeof requestReprocess === 'function' ? () => requestReprocess(messageId) : undefined;
        return (
          <TaskEventCard
            conversationId={conversationId}
            conversationLocked={Boolean(conversation?.locked_reason || conversation?.lockedReason)}
            boundAgentId={conversation?.bound_agent_id}
            taskEvent={tmsg.task_event}
            content={tmsg.content}
            variant="trigger"
            onReprocess={onReprocess}
            reprocessDisabled={!conversationId || loading || streaming || conversationFetchLoading}
            onOpenSubagentView={onOpenSubagentView}
            onOpenConversation={onOpenConversation}
          />
        );
      }
      case 'error':
        return typeof renderErrorRow === 'function' ? renderErrorRow(row.i) : null;
      case 'no-reply': {
        const anchor = resolveRegenerateAnchor(messages, row.i);
        const regenDisabled = !anchor || !conversationId || loading || streaming || conversationFetchLoading;
        return (
          <div className="assistant-bubble-wrap">
            <div className="bubble assistant-bubble">
              <span className="bubble-role">{assistantBubbleName}</span>
              <div className="tool-cards-wrap">
                <div className="assistant-text-block assistant-empty-reply-block">
                  <MarkdownContent
                    text="Flops未回复任何内容"
                    showRegenerateButton
                    onRegenerate={() => requestRegenerate(anchor)}
                    regenerateDisabled={regenDisabled}
                  />
                </div>
              </div>
            </div>
          </div>
        );
      }
      case 'stream': {
        const liveStreamRunId =
          voicePlayback.playing &&
          voicePlayback.runId != null &&
          String(voicePlayback.conversationId) === String(conversationId)
            ? String(voicePlayback.runId)
            : '';
        const totalStreamTextBlocks = streamBlocksForRender.filter((b) => b?.type === 'text').length;
        let streamTextCounter = 0;
        return (
          <div className="assistant-bubble-wrap">
            <div className="bubble assistant-bubble">
              {!streamIsResumeContinuation ? (
                <span className="bubble-role">
                  {assistantBubbleName}{streamStatusLabel ? ` (${streamStatusLabel})` : null}
                </span>
              ) : null}
              {streamBlocksForRender.length > 0 || waitingPlaceholder ? (
                <div className="tool-cards-wrap">
                  {streamBlocksForRender.map((block, blockIdx) => {
                    const sTextIdx = block?.type === 'text' ? streamTextCounter++ : -1;
                    const streamRegenOpts =
                      block?.type === 'text' && liveStreamRunId
                        ? {
                            audioRunId: liveStreamRunId,
                            audioBlockIdx: sTextIdx,
                            audioBlockCount: Math.max(1, totalStreamTextBlocks),
                            audioShowButton: false,
                            audioCanSynthesize: false,
                            audioLiveStreaming: true,
                            onAudioStopLive: handleStopLiveVoice,
                          }
                        : null;
                    return renderCallBlock(
                      { role: 'assistant', blocks: currentAssistantBlocks },
                      streamBlocksForRender,
                      block,
                      blockIdx,
                      'stream',
                      streamRegenOpts,
                      undefined,
                      undefined,
                      null,
                      null,
                      null,
                      onActivateCowriterFromDoc,
                      undefined,
                      block.llm_call ? e => openMenuAt(e, { role: 'assistant', blocks: currentAssistantBlocks, _llmCallId: block.llm_call.id }) : undefined,
                    );
                  })}
                  {waitingPlaceholder}
                </div>
              ) : (
                <div className="assistant-text-block">
                  {(() => {
                    const _text = currentAssistantBlocks
                      .filter((b) => b.type === 'text')
                      .map((b) => b.content)
                      .join('')
                      .trim();
                    return _text ? (
                      <AssistantMarkdownWithRefs
                        streaming
                        deferredMarkdown={false}
                        text={_text}
                        audioConversationId={conversationId}
                        audioRunId={liveStreamRunId}
                        audioBlockIdx={0}
                        audioShowButton={false}
                        audioLiveStreaming={Boolean(liveStreamRunId)}
                        onAudioStopLive={handleStopLiveVoice}
                      />
                    ) : null;
                  })()}
                </div>
              )}
              {renderLiveInjections('stream')}
            </div>
          </div>
        );
      }
      default:
        return null;
    }
  }

  const resolveTtsOffscreenEdge = useCallback(
    (snap) => {
      if (!snap || !virtualRows.length) return null;
      const runId = String(snap.runId || '');
      const msgId = String(snap.msgId || '');
      let targetRowIdx = -1;
      for (let idx = 0; idx < virtualRows.length; idx += 1) {
        const r = virtualRows[idx];
        if (r.k === 'asst') {
          const m = messages[r.i];
          if (!m) continue;
          if (runId && String(m.run_id ?? '') === runId) {
            targetRowIdx = idx;
            break;
          }
          if (msgId && String(m.id ?? '') === msgId) {
            targetRowIdx = idx;
            break;
          }
        } else if (r.k === 'stream' && snap.mode === 'live') {
          targetRowIdx = idx;
        }
      }
      if (targetRowIdx < 0) return null;
      if (nonVirtual) {
        const scrollEl = chatMessagesScrollRef?.current;
        const row = virtualRows[targetRowIdx];
        if (!scrollEl || !row) return null;
        const key = computeRowKey(row);
        const rowEl = scrollEl.querySelector(`[data-row-key="${key}"]`);
        if (!rowEl) return null;
        const rr = rowEl.getBoundingClientRect();
        const sr = scrollEl.getBoundingClientRect();
        if (rr.bottom <= sr.top) return 'top';
        if (rr.top >= sr.bottom) return 'bottom';
        return null;
      }
      const items = virtualizer.getVirtualItems();
      if (!items || items.length === 0) return null;
      if (targetRowIdx < items[0].index) return 'top';
      if (targetRowIdx > items[items.length - 1].index) return 'bottom';
      return null;
    },
    [virtualRows, messages, nonVirtual, chatMessagesScrollRef, virtualizer, messageKeyOffset],
  );

  if (virtualRows.length === 0) {
    return null;
  }

  if (nonVirtual) {
    // 停用虚拟化：所有行按文档流渲染（无绝对定位/transform），让浏览器 overflow-anchor 原生维持位置
    return (
      <TtsReadingControlHost
        scrollRootRef={chatMessagesScrollRef}
        conversationId={conversationId}
        onStopLive={handleStopLiveVoice}
        resolveOffscreenEdge={resolveTtsOffscreenEdge}
      >
        <div className="chat-virtual-outer" style={{ position: 'relative', width: '100%' }}>
          {virtualRows.map((row, index) => (
            <div
              key={computeRowKey(row)}
              data-row-key={computeRowKey(row)}
              className={
                index < virtualRows.length - 1 ? 'chat-virtual-row chat-virtual-row--gapped' : 'chat-virtual-row'
              }
            >
              {renderVRow(row)}
            </div>
          ))}
          {menuPortal}
        </div>
      </TtsReadingControlHost>
    );
  }

  return (
    <TtsReadingControlHost
      scrollRootRef={chatMessagesScrollRef}
      conversationId={conversationId}
      onStopLive={handleStopLiveVoice}
      resolveOffscreenEdge={resolveTtsOffscreenEdge}
    >
      <div
        className="chat-virtual-outer"
        style={{
          position: 'relative',
          width: '100%',
          height: virtualizer.getTotalSize(),
        }}
      >
        {virtualizer.getVirtualItems().map((vi) => {
          const gapped = vi.index < virtualRows.length - 1;
          return (
            <div
              key={String(vi.key)}
              className={gapped ? 'chat-virtual-row chat-virtual-row--gapped' : 'chat-virtual-row'}
              data-index={vi.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${vi.start}px)`,
              }}
            >
              {renderVRow(virtualRows[vi.index])}
            </div>
          );
        })}
        {menuPortal}
      </div>
    </TtsReadingControlHost>
  );
});

export default VirtualMessageList;
