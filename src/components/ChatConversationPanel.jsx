import React, { memo, useCallback, useEffect, useMemo, useRef, useState, Fragment } from "react";
import {
  mergeDocumentBlocks,
  formatMessageTime,
  MarkdownContent,
  ToolBlockRenderer,
  UsageHoverTooltip,
  USAGE_HINT_INLINE_ELLIPSIS_CLASS,
  ContextCompressDivider,
  resolveContextCompressDividerPlacement,
} from "../flops-chat-ui";
import DocumentBlockWrap from "./DocumentBlockWrap.jsx";
import AgentPicker from "./AgentPicker.jsx";
import ModelPicker from "./ModelPicker.jsx";
import {
  rawMessagesToLocal,
  mapRawMessageIndexToLocalAssistantIndex,
  resolveLocalAssistantIndexFromRawUsageIndex,
} from "../utils/messageTransform.js";
import {
  formatUsageTiny,
  formatUsageHoverDetail,
  formatConversationUsageHeaderLine,
  getConversationContextCompressMessagePercent,
} from "../utils/formatUsage.js";
import { withTimeout, streamChatMessage, streamChatV2SubscribeLoop } from "../lib/streamChat.js";
import { createAssistantChatStreamSession } from "../lib/createAssistantChatStreamSession.js";
import { useComposerStackedLayout } from "../utils/useComposerStackedLayout.js";

function isConversationNotFoundError(e) {
  const m = String(e?.message || e || "").toLowerCase();
  return m.includes("conversation not found");
}

/** `.chat-area` 等滚动容器内将摘要锚点滚到大致垂直居中 */
function scrollChatToContextCompressCentered(scrollRootRef) {
  const container = scrollRootRef?.current;
  if (!container) return;
  const anchor = container.querySelector("[data-flops-context-compress-anchor]");
  if (!anchor) return;
  const cr = container.getBoundingClientRect();
  const er = anchor.getBoundingClientRect();
  const anchorTopInContent = container.scrollTop + (er.top - cr.top);
  const target = anchorTopInContent - container.clientHeight / 2 + er.height / 2;
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTo({ top: Math.min(maxScroll, Math.max(0, target)), behavior: "smooth" });
}

const TOOL_PACKAGE_NAV_NAMES = ["open_tool_packages", "close_tool_packages"];

function isToolPackageNav(name) {
  return TOOL_PACKAGE_NAV_NAMES.includes(name);
}

function getToolPackageNavLabel(name, args) {
  let paths = [];
  try {
    const raw = typeof args === "string" ? args : args && typeof args === "object" ? JSON.stringify(args) : "{}";
    const obj = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
    paths = Array.isArray(obj.package_paths) ? obj.package_paths : [];
  } catch (_) {
    /* ignore */
  }
  const list = paths.map((p) => (typeof p === "string" ? p : String(p))).filter(Boolean);
  const isOpen = name === "open_tool_packages";
  if (list.length === 0) return isOpen ? "工具包已激活" : "工具包已关闭";
  if (list.length === 1) return `${list[0]} 工具包已${isOpen ? "激活" : "关闭"}`;
  return `${list[0]} 等 ${list.length} 个工具包已${isOpen ? "激活" : "关闭"}`;
}

/**
 * 单个已打开会话：独立消息/流式状态；与 App 中空列表首条流式分离（由 hydrateMessages 注入）。
 */
function ChatConversationPanel({
  panelId,
  isActive,
  session,
  coreApi,
  onConversationMetaUpdate,
  onError,
  /** 会话已在服务端删除时，用户点击关闭从 tab 行移除 */
  onRequestCloseTab,
  /** 流式回答进行中时上报，供顶部 tab 显示 loading */
  onStreamingChange,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  agentMenuRef,
  agentMenuOpen,
  setAgentMenuOpen,
  agentComposerDisplayLabel,
  selectedModel,
  selectedModelLabel,
  effectiveModelOptions,
  modelPriceReference,
  showModelPriceInDropdown,
  handleSelectModel,
  showTokenUsageInChat = true,
  usageCurrencyDisplay = "both",
}) {
  const [messages, setMessages] = useState([]);
  const [rawServerMessages, setRawServerMessages] = useState([]);
  const [usageStats, setUsageStats] = useState(null);
  const [usageRuns, setUsageRuns] = useState([]);
  const [activeContextSummaryId, setActiveContextSummaryId] = useState(null);
  const [contextSummaries, setContextSummaries] = useState([]);
  const [messageInput, setMessageInput] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [loading, setLoading] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [currentAssistantBlocks, setCurrentAssistantBlocks] = useState([]);
  const [streamStatus, setStreamStatus] = useState("");
  const [toolCardViewMode, setToolCardViewMode] = useState({});
  const [stickyExpandVisibleByKey, setStickyExpandVisibleByKey] = useState({});
  const [submittingSafetyReviewId, setSubmittingSafetyReviewId] = useState("");
  const [bootLoading, setBootLoading] = useState(false);
  const [conversationDeleted, setConversationDeleted] = useState(false);
  /** 服务端仍有进行中的 chat_v2 run 时，由 getConversation 填入，用于 subscribe_only 恢复 */
  const [v2ResumeRunId, setV2ResumeRunId] = useState(null);
  const v2ResumeInFlightRef = useRef(false);

  const currentStreamAbortRef = useRef(null);
  const manualStopRef = useRef(false);
  const attachmentInputRef = useRef(null);
  const messageTextareaRef = useRef(null);
  const chatBottomRef = useRef(null);
  const fileCardScrollRefs = useRef({});
  const loadedRef = useRef(false);
  const chatAreaRef = useRef(null);

  const mergeUsageFromStreamEvent = useCallback((ev) => {
    if (!ev || typeof ev !== "object") return;
    if (ev.usage_stats) setUsageStats(ev.usage_stats);
    if (ev.usage_run) {
      setUsageRuns((prev) => {
        const ur = [...prev];
        const ix = ur.findIndex((r) => r.run_id === ev.usage_run.run_id);
        if (ix >= 0) ur[ix] = ev.usage_run;
        else ur.push(ev.usage_run);
        return ur;
      });
    }
  }, []);

  const hydrateFromServerConversation = useCallback(async () => {
    if (!panelId || !coreApi || typeof coreApi.getConversation !== "function") return false;
    try {
      const res = await coreApi.getConversation(panelId);
      if (res && res.notFound === true) return false;
      const conv = res?.conversation;
      if (!conv) return false;
      onConversationMetaUpdate?.(panelId, {
        title: conv.title || "新对话",
        updated_at: conv.updated_at || "",
        created_at: conv.created_at || "",
        message_count: Array.isArray(conv.messages) ? conv.messages.length : 0,
        bound_agent_id: conv.bound_agent_id || "",
        agent_profile: conv.agent_profile || {},
        memory_impressions: Array.isArray(conv.memory_impressions) ? conv.memory_impressions : [],
      });
      const raw = conv.messages && Array.isArray(conv.messages) ? conv.messages : [];
      setRawServerMessages(raw);
      setUsageStats(conv.usage_stats ?? null);
      setUsageRuns(Array.isArray(conv.usage_runs) ? conv.usage_runs : []);
      setActiveContextSummaryId(
        typeof conv.active_context_summary_id === "string" && conv.active_context_summary_id.trim()
          ? conv.active_context_summary_id.trim()
          : null,
      );
      setContextSummaries(Array.isArray(conv.context_summaries) ? conv.context_summaries : []);
      setMessages(rawMessagesToLocal(raw));
      return true;
    } catch {
      return false;
    }
  }, [panelId, coreApi]);

  const usageByAssistantIdx = useMemo(() => {
    const m = {};
    const runs = usageRuns;
    const raw = rawServerMessages;
    if (!Array.isArray(runs)) return m;
    const rawToLocal = Array.isArray(raw) && raw.length > 0 ? mapRawMessageIndexToLocalAssistantIndex(raw) : null;
    for (const r of runs) {
      const rawIdx = r.last_message_index;
      let localIdx = -1;
      if (rawToLocal) {
        localIdx = resolveLocalAssistantIndexFromRawUsageIndex(rawToLocal, rawIdx);
      }
      if (localIdx < 0 && typeof rawIdx === "number" && rawIdx >= 0) {
        localIdx = rawIdx;
      }
      if (localIdx >= 0 && r.usage) m[localIdx] = r.usage;
    }
    return m;
  }, [usageRuns, rawServerMessages]);

  const conversationForContextCompress = useMemo(
    () => ({
      messages: rawServerMessages,
      context_summaries: contextSummaries,
      active_context_summary_id: activeContextSummaryId,
    }),
    [rawServerMessages, contextSummaries, activeContextSummaryId],
  );

  const contextCompressMessagePercent = useMemo(
    () => getConversationContextCompressMessagePercent(conversationForContextCompress),
    [
      conversationForContextCompress,
      conversationForContextCompress?.active_context_summary_id,
      conversationForContextCompress?.context_summaries,
      conversationForContextCompress?.messages,
    ],
  );

  const lastAssistantMessageIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") return i;
    }
    return -1;
  }, [messages]);

  const contextCompressScrollToAnchorTitle = "滚动到「摘要」位置（尽量居中）";

  const scrollToContextCompressAnchor = useCallback(() => {
    scrollChatToContextCompressCentered(chatAreaRef);
  }, []);

  const contextCompressPlacement = useMemo(
    () =>
      resolveContextCompressDividerPlacement({
        messageCount: messages.length,
        rawMessages: rawServerMessages,
        contextSummaries,
        activeContextSummaryId,
      }),
    [messages.length, rawServerMessages, contextSummaries, activeContextSummaryId],
  );

  const streamBlocksForUi = useMemo(() => mergeDocumentBlocks(currentAssistantBlocks), [currentAssistantBlocks]);

  const canSend = useMemo(
    () => Boolean(session && messageInput.trim() && !loading),
    [session, messageInput, loading],
  );

  const composerStacked = useComposerStackedLayout(messageInput, messageTextareaRef);

  const handleComposerKeyDown = useCallback(
    (e) => {
      if (e.key !== "Enter") return;
      if (e.shiftKey) return;
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (loading) return;
      if (!canSend) return;
      e.currentTarget.form?.requestSubmit();
    },
    [loading, canSend],
  );

  const setToolCardMode = useCallback(
    (k, m) => {
      setToolCardViewMode((prev) => {
        if (prev[k] === m) return prev;
        return { ...prev, [k]: m };
      });
    },
    [],
  );

  useEffect(() => {
    if (!onStreamingChange) return;
    onStreamingChange(panelId, loading);
    return () => {
      onStreamingChange(panelId, false);
    };
  }, [panelId, loading, onStreamingChange]);

  useEffect(() => {
    if (!isActive) return;
    const frame = requestAnimationFrame(() => {
      chatBottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
    });
    return () => cancelAnimationFrame(frame);
  }, [isActive, loading, streamingText, currentAssistantBlocks, messages.length]);

  useEffect(() => {
    const merged = mergeDocumentBlocks(currentAssistantBlocks);
    merged.forEach((block, idx) => {
      if (block.type !== "tool") return;
      if (block.tool_name !== "local_edit_file" && block.tool_name !== "local_write_file") return;
      if (block.status !== "pending" && block.status !== "running") return;
      const el = fileCardScrollRefs.current[`stream-tool-${idx}`];
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [currentAssistantBlocks]);

  useEffect(() => {
    if (!isActive) return;
    const root = chatAreaRef.current;
    if (!root) return;
    const els = root.querySelectorAll(".tool-card-expand-row[data-card-key]");
    if (els.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setStickyExpandVisibleByKey((prev) => {
          const next = { ...prev };
          entries.forEach((entry) => {
            const k = entry.target.dataset.cardKey;
            if (k != null) next[k] = !entry.isIntersecting;
          });
          return next;
        });
      },
      { root: null, rootMargin: "0px", threshold: 0 },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [isActive, messages, currentAssistantBlocks, toolCardViewMode]);

  useEffect(() => {
    setConversationDeleted(false);
    setV2ResumeRunId(null);
    v2ResumeInFlightRef.current = false;
    setRawServerMessages([]);
    setUsageStats(null);
    setUsageRuns([]);
    setActiveContextSummaryId(null);
    setContextSummaries([]);
  }, [panelId]);

  useEffect(() => {
    let cancelled = false;
    if (loadedRef.current) return () => {};
    if (!panelId || !coreApi || typeof coreApi.getConversation !== "function") return () => {};

    (async () => {
      setBootLoading(true);
      try {
        const maxAttempts = 3;
        const delayMs = 400;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (cancelled) return;
          try {
            const res = await coreApi.getConversation(panelId);
            if (cancelled) return;
            if (res && res.notFound === true) {
              if (attempt + 1 < maxAttempts) {
                await new Promise((r) => setTimeout(r, delayMs));
                continue;
              }
              setMessages([]);
              setConversationDeleted(true);
              setV2ResumeRunId(null);
              return;
            }
            const conv = res?.conversation;
            const rawMessages = conv?.messages && Array.isArray(conv.messages) ? conv.messages : [];
            setRawServerMessages(rawMessages);
            setUsageStats(conv?.usage_stats ?? null);
            setUsageRuns(Array.isArray(conv?.usage_runs) ? conv.usage_runs : []);
            setActiveContextSummaryId(
              typeof conv?.active_context_summary_id === "string" && conv.active_context_summary_id.trim()
                ? conv.active_context_summary_id.trim()
                : null,
            );
            setContextSummaries(Array.isArray(conv?.context_summaries) ? conv.context_summaries : []);
            const localMessages = rawMessagesToLocal(rawMessages);
            setMessages(localMessages);
            onConversationMetaUpdate?.(panelId, {
              title: conv?.title || "新对话",
              updated_at: conv?.updated_at || "",
            });
            const activeRid = conv?.active_chat_v2_run_id;
            setV2ResumeRunId(activeRid && String(activeRid).trim() ? String(activeRid).trim() : null);
            v2ResumeInFlightRef.current = false;
            return;
          } catch (e) {
            if (cancelled) return;
            const missing = isConversationNotFoundError(e);
            if (missing && attempt + 1 < maxAttempts) {
              await new Promise((r) => setTimeout(r, delayMs));
              continue;
            }
            if (missing) {
              setMessages([]);
              setConversationDeleted(true);
              setV2ResumeRunId(null);
            } else {
              onError?.(e?.message || String(e));
            }
            return;
          }
        }
      } finally {
        if (!cancelled) {
          setBootLoading(false);
          loadedRef.current = true;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [panelId, coreApi, onConversationMetaUpdate, onError]);

  useEffect(() => {
    if (!v2ResumeRunId || !panelId || !coreApi?.runtimeBaseUrl || conversationDeleted || bootLoading) return;
    if (v2ResumeInFlightRef.current) return;
    v2ResumeInFlightRef.current = true;

    let cancelled = false;
    const ac = new AbortController();
    currentStreamAbortRef.current = ac;

    (async () => {
      onError?.("");
      setLoading(true);
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("thinking");
      const session = createAssistantChatStreamSession({
        panelId,
        coreApi,
        onConversationMetaUpdate,
        setStreamStatus,
        setCurrentAssistantBlocks,
        setStreamingText,
        allowConversationTitle: false,
        onUsageEvent: mergeUsageFromStreamEvent,
      });
      try {
        await withTimeout(
          streamChatV2SubscribeLoop(
            coreApi.runtimeBaseUrl,
            { conversation_id: panelId, run_id: v2ResumeRunId },
            session.onEvent,
            ac.signal,
          ),
          900000,
          "响应超时：恢复流已结束，请重试。",
        );
        if (cancelled) return;
        await session.applyStopDocSnapshot();
        const hydrated = await hydrateFromServerConversation();
        if (
          !hydrated &&
          (session.getStreamDone() || session.getFinalText().trim())
        ) {
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
              blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
            },
          ]);
        }
      } catch (e) {
        if (!cancelled && e?.name !== "AbortError") {
          onError?.(e.message || String(e));
        }
      } finally {
        v2ResumeInFlightRef.current = false;
        if (!cancelled) {
          setStreamingText("");
          setCurrentAssistantBlocks([]);
          setStreamStatus("");
          setV2ResumeRunId(null);
          setLoading(false);
          if (currentStreamAbortRef.current === ac) {
            currentStreamAbortRef.current = null;
          }
          try {
            await hydrateFromServerConversation();
          } catch (_e) {
            /* ignore */
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      v2ResumeInFlightRef.current = false;
    };
  }, [
    v2ResumeRunId,
    panelId,
    bootLoading,
    conversationDeleted,
    coreApi,
    onConversationMetaUpdate,
    onError,
    mergeUsageFromStreamEvent,
    hydrateFromServerConversation,
  ]);

  function handlePickAttachments() {
    attachmentInputRef.current?.click();
  }

  function handleAttachmentSelected(event) {
    const files = Array.from(event.target.files || []);
    setPendingAttachments(files);
    event.target.value = "";
  }

  function handleRemoveAttachment(indexToRemove) {
    setPendingAttachments((prev) => prev.filter((_, index) => index !== indexToRemove));
  }

  function patchToolBlocksByReviewId(reviewId, patch) {
    if (!reviewId) return;
    setCurrentAssistantBlocks((prev) =>
      prev.map((block) => (block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block)),
    );
    setMessages((prev) =>
      prev.map((msg) => {
        if (!msg?.blocks || !Array.isArray(msg.blocks)) return msg;
        return {
          ...msg,
          blocks: msg.blocks.map((block) =>
            block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block,
          ),
        };
      }),
    );
  }

  async function handleSafetyDecision(payload) {
    const reviewId = String(payload?.review_id || "").trim();
    const decision = String(payload?.decision || "").trim();
    const reviewConversationId = String(payload?.conversation_id || panelId || "").trim();
    if (!reviewId || !decision || !reviewConversationId) return;
    if (!coreApi || typeof coreApi.submitSafetyDecision !== "function") {
      onError?.("Core bridge is not available for safety decision");
      return;
    }
    try {
      setSubmittingSafetyReviewId(reviewId);
      patchToolBlocksByReviewId(reviewId, {
        status: decision === "approve" ? "confirming" : "rejected_by_user",
      });
      await coreApi.submitSafetyDecision({
        conversation_id: reviewConversationId,
        review_id: reviewId,
        decision,
      });
      if (decision === "approve") {
        setStreamStatus("tool_running");
      }
    } catch (e) {
      patchToolBlocksByReviewId(reviewId, { status: "awaiting_confirmation" });
      onError?.(e.message || String(e));
    } finally {
      setSubmittingSafetyReviewId("");
    }
  }

  async function handleSendMessage(event) {
    event.preventDefault();
    if (!canSend) return;
    const nextMessage = messageInput.trim();
    setMessageInput("");
    onError?.("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");
    setMessages((prev) => [
      ...prev,
      { role: "user", content: nextMessage, metadata: { timestamp: new Date().toISOString() } },
    ]);

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      const session = createAssistantChatStreamSession({
        panelId,
        coreApi,
        onConversationMetaUpdate,
        setStreamStatus,
        setCurrentAssistantBlocks,
        setStreamingText,
        allowConversationTitle: true,
        onUsageEvent: mergeUsageFromStreamEvent,
      });
      await withTimeout(
        streamChatMessage(
          coreApi.runtimeBaseUrl,
          { conversation_id: panelId, message: nextMessage },
          session.onEvent,
          abortController.signal,
        ),
        900000,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      await session.applyStopDocSnapshot();
      const hydratedSend = await hydrateFromServerConversation();
      if (!hydratedSend && (session.getStreamDone() || session.getFinalText().trim())) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
            blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        /* stop handler */
      } else {
        const message = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        onError?.("");
        setMessages((prev) => [...prev, { role: "error", content: message }]);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      setLoading(false);
    }
  }

  async function handleRegenerate(afterUserIndex) {
    if (!panelId || loading || !coreApi?.runtimeBaseUrl || afterUserIndex == null) return;
    setMessages((prev) => {
      let userCount = 0;
      let keepThroughIdx = -1;
      for (let i = 0; i < prev.length; i++) {
        if (prev[i].role === "user") {
          userCount++;
          if (userCount === afterUserIndex + 1) {
            keepThroughIdx = i;
            break;
          }
        }
      }
      if (keepThroughIdx < 0) return prev;
      return prev.slice(0, keepThroughIdx + 1);
    });
    onError?.("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      const session = createAssistantChatStreamSession({
        panelId,
        coreApi,
        onConversationMetaUpdate,
        setStreamStatus,
        setCurrentAssistantBlocks,
        setStreamingText,
        allowConversationTitle: false,
        onUsageEvent: mergeUsageFromStreamEvent,
      });
      await withTimeout(
        streamChatMessage(
          coreApi.runtimeBaseUrl,
          { conversation_id: panelId, regenerate: true, after_user_index: afterUserIndex },
          session.onEvent,
          abortController.signal,
        ),
        900000,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      await session.applyStopDocSnapshot();
      const hydratedRegen = await hydrateFromServerConversation();
      if (!hydratedRegen && (session.getStreamDone() || session.getFinalText().trim())) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
            blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        /* stop handler */
      } else {
        const errMsg = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        onError?.("");
        setMessages((prev) => [...prev, { role: "error", content: errMsg }]);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      setLoading(false);
    }
  }

  async function handleStopCurrentRun() {
    onError?.("");
    try {
      manualStopRef.current = true;
      const snapshotBlocks = currentAssistantBlocks;
      const snapshotText = streamingText;

      if ((snapshotBlocks && snapshotBlocks.length > 0) || (snapshotText && snapshotText.trim())) {
        const stoppedPrefix = "[已停止]\n";
        const normalizedText = (snapshotText || "").trim();
        const stoppedText = normalizedText ? `${stoppedPrefix}${normalizedText}` : "[已停止]";
        const rawStoppedBlocks =
          snapshotBlocks && snapshotBlocks.length > 0
            ? [{ type: "text", content: stoppedPrefix }, ...snapshotBlocks]
            : [{ type: "text", content: stoppedText }];
        const stoppedBlocks = mergeDocumentBlocks(rawStoppedBlocks);
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: stoppedText,
            blocks: stoppedBlocks,
          },
        ]);
      }

      if (currentStreamAbortRef.current) {
        currentStreamAbortRef.current.abort();
      }
      if (coreApi && typeof coreApi.cancelMessage === "function" && panelId) {
        await coreApi.cancelMessage({ conversation_id: panelId });
      }
    } catch (e) {
      onError?.(e.message || String(e));
    } finally {
      setLoading(false);
      setStreamStatus("");
      setStreamingText("");
      setCurrentAssistantBlocks([]);
    }
  }

  const renderBlock = (
    block,
    blockIdx,
    keyPrefix,
    _isStreaming = false,
    regenOpts = null,
    usageHint = null,
    usageHoverTitle = null,
    compressHint = null,
    onCompressClick = null,
    compressAriaLabel = null,
  ) => {
    if (block.type === "text") {
      return (
        <div key={`${keyPrefix}-text-${blockIdx}`} className="assistant-text-block">
          <MarkdownContent
            text={block.content}
            showCopyButton={regenOpts?.showCopyButton ?? false}
            showRegenerateButton={regenOpts?.showRegenerateButton ?? false}
            onRegenerate={regenOpts?.onRegenerate}
            regenerateDisabled={regenOpts?.disabled}
            usageHint={usageHint || undefined}
            usageHoverTitle={usageHoverTitle || undefined}
            compressHint={compressHint || undefined}
            onCompressClick={typeof onCompressClick === "function" ? onCompressClick : undefined}
            compressAriaLabel={
              typeof compressAriaLabel === "string" && compressAriaLabel.trim()
                ? compressAriaLabel.trim()
                : undefined
            }
          />
        </div>
      );
    }
    if (block.type === "document_block") {
      return (
        <div key={`${keyPrefix}-doc-${blockIdx}`} className="assistant-doc-block">
          文档块
        </div>
      );
    }
    if (block.type === "tool") {
      if (isToolPackageNav(block.tool_name)) {
        return (
          <div key={`${keyPrefix}-tool-nav-${blockIdx}`} className="tool-call-package-nav">
            {getToolPackageNavLabel(block.tool_name, block.arguments)}
          </div>
        );
      }
      return (
        <ToolBlockRenderer
          key={`${keyPrefix}-tool-${blockIdx}`}
          block={block}
          cardKey={`${keyPrefix}-tool-${blockIdx}`}
          conversationId={panelId}
          toolCardViewMode={toolCardViewMode}
          setToolCardMode={setToolCardMode}
          stickyExpandVisibleByKey={stickyExpandVisibleByKey}
          fileCardScrollRefs={fileCardScrollRefs}
          onSafetyDecision={handleSafetyDecision}
          submittingSafetyReviewId={submittingSafetyReviewId}
        />
      );
    }
    return null;
  };

  return (
    <>
      <div
        className={`chat-area${conversationDeleted ? " chat-area--conversation-deleted" : ""}`}
        ref={chatAreaRef}
      >
        {conversationDeleted ? (
          <div className="chat-conversation-deleted">
            <p className="chat-conversation-deleted-text">对话已删除，点击关闭</p>
            <button
              type="button"
              className="chat-conversation-deleted-close"
              onClick={() => onRequestCloseTab?.(panelId)}
            >
              关闭
            </button>
          </div>
        ) : null}
        {!conversationDeleted && bootLoading && messages.length === 0 ? (
          <div className="empty">加载中…</div>
        ) : null}
        {!conversationDeleted && !bootLoading && messages.length === 0 ? (
          <div className="empty">No messages yet. Start with a greeting.</div>
        ) : null}
        {!conversationDeleted && messages.length > 0
          ? (() => {
              const lastMsg = messages[messages.length - 1];
              const showNoAssistantReplyHint = !loading && !bootLoading && lastMsg?.role === "user";
              const noReplyAfterUserIndex = showNoAssistantReplyHint
                ? messages.filter((m) => m.role === "user").length - 1
                : -1;
              let lastAssistantIdx = -1;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === "assistant") {
                  lastAssistantIdx = i;
                  break;
                }
              }
              return (
                <>
                  {messages.map((msg, idx) => {
                if (msg.role === "error") {
                  const afterUserIndexErr = messages.slice(0, idx).filter((m) => m.role === "user").length - 1;
                  return (
                    <div key={`${msg.role}-${idx}`} className="chat-error-item">
                      <p className="error-message">{msg.content}</p>
                      {afterUserIndexErr >= 0 ? (
                        <div className="markdown-content-toolbar markdown-content-toolbar-end">
                          <button
                            type="button"
                            className="markdown-regenerate-btn"
                            onClick={() => handleRegenerate(afterUserIndexErr)}
                            disabled={!panelId || loading}
                            title="重新回答"
                            aria-label="重新回答"
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                              <path d="M3 3v5h5" />
                            </svg>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                }
                const isUser = msg.role === "user";
                const isLastAssistant = !isUser && idx === lastAssistantIdx;
                const afterUserIndex =
                  !isUser && msg.role === "assistant"
                    ? messages.slice(0, idx).filter((m) => m.role === "user").length - 1
                    : -1;
                const lastTextBlockIdx =
                  !isUser && msg.role === "assistant" && msg.blocks?.length
                    ? (() => {
                        let last = -1;
                        msg.blocks.forEach((b, i) => {
                          if (b.type === "text") last = i;
                        });
                        return last;
                      })()
                    : -1;
                const segmentTiny =
                  showTokenUsageInChat && usageByAssistantIdx[idx]
                    ? formatUsageTiny(usageByAssistantIdx[idx], { currencyMode: usageCurrencyDisplay })
                    : "";
                const segmentUsageHoverBase =
                  showTokenUsageInChat && usageByAssistantIdx[idx]
                    ? formatUsageHoverDetail(usageByAssistantIdx[idx], {
                        currencyMode: usageCurrencyDisplay,
                        modelPriceReference,
                        selectedModelId: selectedModel,
                        scope: "segment",
                      })
                    : "";
                const showCompressOnThisAssistant =
                  showTokenUsageInChat &&
                  panelId &&
                  contextCompressMessagePercent != null &&
                  idx === lastAssistantMessageIndex &&
                  !loading;
                const compressUsagePart = showCompressOnThisAssistant
                  ? `${contextCompressMessagePercent}%已压缩`
                  : "";
                const ccPl = contextCompressPlacement;
                const ccInside =
                  ccPl?.kind === "insideAssistantBlocks" && ccPl.assistantMessageIndex === idx;
                const ccBlockInsert =
                  ccInside && Array.isArray(msg.blocks) && msg.blocks.length > 0
                    ? Math.min(ccPl.insertBeforeBlockIndex, msg.blocks.length)
                    : -1;

                if (isUser) {
                  return (
                    <Fragment key={`user-${idx}`}>
                      {contextCompressPlacement?.kind === "beforeIndex" &&
                      idx === contextCompressPlacement.insertBeforeIndex ? (
                        <ContextCompressDivider
                          activeSummary={contextCompressPlacement.activeSummary}
                          rawMessages={rawServerMessages}
                        />
                      ) : null}
                      <div className="user-bubble-wrap">
                        {msg.metadata?.timestamp ? (
                          <div className="user-message-time">{formatMessageTime(msg.metadata.timestamp)}</div>
                        ) : null}
                        <div className="bubble user-bubble">{msg.content}</div>
                      </div>
                    </Fragment>
                  );
                }

                const regenDisabled = !panelId || loading || bootLoading;
                const onRegenerateForThis = afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined;
                const canRegenerate = afterUserIndex >= 0;

                return (
                  <div key={`assistant-${idx}`} className="assistant-bubble-wrap">
                    <div className="bubble assistant-bubble">
                      <span className="bubble-role">Flops</span>
                      {msg.blocks && msg.blocks.length > 0 ? (
                        <>
                          <div className="tool-cards-wrap">
                            {msg.blocks.map((block, blockIdx) => {
                              const regenOpts =
                                block.type === "text" && blockIdx === lastTextBlockIdx
                                  ? {
                                      onRegenerate: onRegenerateForThis,
                                      disabled: regenDisabled,
                                      showCopyButton: true,
                                      showRegenerateButton: canRegenerate,
                                    }
                                  : null;
                              const usageHintForBlock =
                                block.type === "text" && blockIdx === lastTextBlockIdx
                                  ? segmentTiny || undefined
                                  : undefined;
                              const usageHoverForBlock =
                                block.type === "text" && blockIdx === lastTextBlockIdx
                                  ? segmentUsageHoverBase || undefined
                                  : undefined;
                              const compressHintForBlock =
                                block.type === "text" &&
                                blockIdx === lastTextBlockIdx &&
                                showCompressOnThisAssistant
                                  ? compressUsagePart || undefined
                                  : undefined;
                              return (
                                <Fragment key={`msg-${idx}-blkwrap-${blockIdx}`}>
                                  {ccInside && ccBlockInsert === blockIdx && blockIdx < msg.blocks.length ? (
                                    <ContextCompressDivider
                                      activeSummary={ccPl.activeSummary}
                                      rawMessages={rawServerMessages}
                                    />
                                  ) : null}
                                  {block.type === "document_block" ? (
                                    <DocumentBlockWrap key={`msg-doc-${idx}-${blockIdx}`} block={block} />
                                  ) : (
                                    renderBlock(
                                      block,
                                      blockIdx,
                                      `msg-${idx}`,
                                      false,
                                      regenOpts,
                                      usageHintForBlock,
                                      usageHoverForBlock,
                                      compressHintForBlock,
                                      showCompressOnThisAssistant && blockIdx === lastTextBlockIdx
                                        ? scrollToContextCompressAnchor
                                        : null,
                                      showCompressOnThisAssistant && blockIdx === lastTextBlockIdx
                                        ? contextCompressScrollToAnchorTitle
                                        : null,
                                    )
                                  )}
                                </Fragment>
                              );
                            })}
                            {ccInside && ccBlockInsert >= msg.blocks.length ? (
                              <ContextCompressDivider
                                activeSummary={ccPl.activeSummary}
                                rawMessages={rawServerMessages}
                              />
                            ) : null}
                          </div>
                          {showTokenUsageInChat &&
                          (segmentTiny || compressUsagePart) &&
                          lastTextBlockIdx < 0 ? (
                            <div className="assistant-text-block assistant-usage-toolbar-only">
                              <MarkdownContent
                                text=""
                                usageHint={segmentTiny || undefined}
                                usageHoverTitle={segmentUsageHoverBase || undefined}
                                compressHint={compressUsagePart || undefined}
                                onCompressClick={
                                  showCompressOnThisAssistant ? scrollToContextCompressAnchor : undefined
                                }
                                compressAriaLabel={
                                  showCompressOnThisAssistant
                                    ? contextCompressScrollToAnchorTitle
                                    : undefined
                                }
                              />
                            </div>
                          ) : null}
                          {lastTextBlockIdx === -1 && afterUserIndex >= 0 ? (
                            <div className="markdown-content-toolbar markdown-content-toolbar-end">
                              <button
                                type="button"
                                className="markdown-regenerate-btn"
                                onClick={() => handleRegenerate(afterUserIndex)}
                                disabled={!panelId || loading}
                                title="重新回答"
                                aria-label="重新回答"
                              >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                                  <path d="M3 3v5h5" />
                                </svg>
                              </button>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {ccInside && ccPl.insertBeforeBlockIndex <= 0 ? (
                            <ContextCompressDivider
                              activeSummary={ccPl.activeSummary}
                              rawMessages={rawServerMessages}
                            />
                          ) : null}
                          <div className="assistant-text-block">
                            <MarkdownContent
                              text={msg.content || ""}
                              showCopyButton={isLastAssistant}
                              showRegenerateButton={canRegenerate}
                              onRegenerate={onRegenerateForThis}
                              regenerateDisabled={regenDisabled}
                              usageHint={segmentTiny || undefined}
                              usageHoverTitle={segmentUsageHoverBase || undefined}
                              compressHint={compressUsagePart || undefined}
                              onCompressClick={
                                showCompressOnThisAssistant ? scrollToContextCompressAnchor : undefined
                              }
                              compressAriaLabel={
                                showCompressOnThisAssistant
                                  ? contextCompressScrollToAnchorTitle
                                  : undefined
                              }
                            />
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
                  })}
                  {contextCompressPlacement?.kind === "afterLastVisible" && messages.length > 0 ? (
                    <ContextCompressDivider
                      activeSummary={contextCompressPlacement.activeSummary}
                      rawMessages={rawServerMessages}
                    />
                  ) : null}
                  {showNoAssistantReplyHint && noReplyAfterUserIndex >= 0 ? (
                    <div className="assistant-bubble-wrap" key="no-assistant-reply-hint">
                      <div className="bubble assistant-bubble">
                        <span className="bubble-role">Flops</span>
                        <div className="tool-cards-wrap">
                          <div className="assistant-text-block assistant-empty-reply-block">
                            <MarkdownContent
                              text="Flops未回复任何内容"
                              showRegenerateButton
                              onRegenerate={() => handleRegenerate(noReplyAfterUserIndex)}
                              regenerateDisabled={!panelId || loading}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </>
              );
            })()
          : null}
        {!conversationDeleted && loading ? (
          <div className="assistant-bubble-wrap">
            <div className="bubble assistant-bubble">
              <span className="bubble-role">
                Flops (
                {streamStatus === "thinking"
                  ? "thinking"
                  : streamStatus === "checking_tools"
                    ? "checking tools"
                    : streamStatus === "tool_running" || streamStatus === "tool_result"
                      ? "calling tools"
                      : streamStatus === "awaiting_safety_confirmation"
                        ? "awaiting confirmation"
                        : "talking"}
                )
              </span>
              {(() => {
                const compressOnStream =
                  showTokenUsageInChat && panelId && contextCompressMessagePercent != null;
                const streamCompressHint = compressOnStream
                  ? `${contextCompressMessagePercent}%已压缩`
                  : undefined;
                const streamBlocks =
                  streamBlocksForUi.length > 0
                    ? streamBlocksForUi
                    : streamingText
                      ? mergeDocumentBlocks([{ type: "text", content: streamingText }])
                      : [];
                let streamLastTextIdx = -1;
                for (let i = 0; i < streamBlocks.length; i++) {
                  if (streamBlocks[i]?.type === "text") streamLastTextIdx = i;
                }
                if (streamBlocks.length === 0) {
                  return (
                    <div className="tool-cards-wrap">
                      <div className="assistant-text-block">
                        <MarkdownContent
                          text={streamingText || "Thinking..."}
                          compressHint={streamCompressHint}
                          onCompressClick={
                            compressOnStream ? scrollToContextCompressAnchor : undefined
                          }
                          compressAriaLabel={
                            compressOnStream ? contextCompressScrollToAnchorTitle : undefined
                          }
                        />
                      </div>
                    </div>
                  );
                }
                return (
                  <div className="tool-cards-wrap">
                    {streamBlocks.map((block, idx) =>
                      block.type === "document_block" ? (
                        <DocumentBlockWrap key={`stream-doc-${idx}`} block={block} />
                      ) : (
                        renderBlock(
                          block,
                          idx,
                          "stream",
                          true,
                          null,
                          undefined,
                          undefined,
                          block.type === "text" && idx === streamLastTextIdx ? streamCompressHint : undefined,
                          compressOnStream &&
                            block.type === "text" &&
                            idx === streamLastTextIdx
                            ? scrollToContextCompressAnchor
                            : null,
                          compressOnStream &&
                            block.type === "text" &&
                            idx === streamLastTextIdx
                            ? contextCompressScrollToAnchorTitle
                            : null,
                        )
                      ),
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        ) : null}
        <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
      </div>

      {!conversationDeleted && pendingAttachments.length > 0 ? (
        <div className="attachment-row">
          {pendingAttachments.map((file, index) => (
            <span key={`${file.name}-${index}`} className="attachment-chip">
              {file.name}
              <button
                type="button"
                onClick={() => handleRemoveAttachment(index)}
                className="attachment-chip-remove"
                aria-label={`移除 ${file.name}`}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {!conversationDeleted ? (
        <div className="composer-stack">
          <form onSubmit={handleSendMessage} className="composer">
            <div className={`composer-pill${composerStacked ? " composer-pill--stacked" : ""}`}>
              <input
                ref={attachmentInputRef}
                type="file"
                multiple
                className="hidden-file-input"
                onChange={handleAttachmentSelected}
              />
              <button type="button" onClick={handlePickAttachments} className="attach-button" aria-label="Attach">
                <svg viewBox="0 0 24 24" fill="none" className="attach-icon" aria-hidden="true">
                  <path d="M12 5V19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  <path d="M5 12H19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
              </button>
              <textarea
                ref={messageTextareaRef}
                className="composer-field"
                rows={1}
                value={messageInput}
                onChange={(e) => setMessageInput(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder="Type a message"
                disabled={loading}
                autoComplete="off"
                spellCheck
              />
              <button
                type={loading ? "button" : "submit"}
                onClick={loading ? handleStopCurrentRun : undefined}
                disabled={loading ? false : !canSend}
                className={`send-button${loading ? " is-stop" : ""}`}
                aria-label={loading ? "Stop" : "Send"}
              >
                {loading ? "■" : "↑"}
              </button>
            </div>
          </form>
          {isActive ||
          (showTokenUsageInChat && usageStats && panelId && !bootLoading) ? (
            <div className="composer-model-usage-row">
              {isActive ? (
                <div className="composer-model-agent-inline">
                  <ModelPicker
                    menuRef={modelMenuRef}
                    isOpen={modelMenuOpen}
                    onOpenChange={setModelMenuOpen}
                    selectedModel={selectedModel}
                    selectedModelLabel={selectedModelLabel}
                    options={effectiveModelOptions}
                    modelPriceReference={modelPriceReference}
                    showModelPriceInDropdown={showModelPriceInDropdown}
                    onSelect={handleSelectModel}
                  />
                  <AgentPicker
                    menuRef={agentMenuRef}
                    isOpen={agentMenuOpen}
                    onOpenChange={setAgentMenuOpen}
                    readOnly
                    displayLabel={agentComposerDisplayLabel}
                    options={[]}
                    selectedAgentId=""
                    onSelect={() => {}}
                  />
                </div>
              ) : (
                <span className="composer-model-usage-row__spacer" aria-hidden />
              )}
              {showTokenUsageInChat && usageStats && panelId && !bootLoading ? (
                <div className="desktop-chat-usage-composer-footer">
                  <UsageHoverTooltip
                    className={USAGE_HINT_INLINE_ELLIPSIS_CLASS}
                    content={formatUsageHoverDetail(usageStats, {
                      currencyMode: usageCurrencyDisplay,
                      modelPriceReference,
                      selectedModelId: selectedModel,
                      scope: "conversation",
                    })}
                    placement="above"
                    align="end"
                  >
                    <span className="desktop-chat-usage-composer-footer-text">
                      {formatConversationUsageHeaderLine(usageStats, {
                        currencyMode: usageCurrencyDisplay,
                      })}
                    </span>
                  </UsageHoverTooltip>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export default memo(ChatConversationPanel);
