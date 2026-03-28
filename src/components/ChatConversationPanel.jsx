import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  mergeDocumentBlocks,
  formatMessageTime,
  MarkdownContent,
  ToolBlockRenderer,
  UsageHoverTooltip,
  USAGE_HINT_INLINE_ELLIPSIS_CLASS,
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
} from "../utils/formatUsage.js";
import { withTimeout, streamChatMessage, streamChatV2SubscribeLoop } from "../lib/streamChat.js";
import { createAssistantChatStreamSession } from "../lib/createAssistantChatStreamSession.js";
import { useComposerStackedLayout } from "../utils/useComposerStackedLayout.js";

function isConversationNotFoundError(e) {
  const m = String(e?.message || e || "").toLowerCase();
  return m.includes("conversation not found");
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
                const segmentUsageHint =
                  showTokenUsageInChat && usageByAssistantIdx[idx]
                    ? formatUsageTiny(usageByAssistantIdx[idx], { currencyMode: usageCurrencyDisplay })
                    : undefined;
                const segmentUsageHover =
                  showTokenUsageInChat && usageByAssistantIdx[idx]
                    ? formatUsageHoverDetail(usageByAssistantIdx[idx], {
                        currencyMode: usageCurrencyDisplay,
                        modelPriceReference,
                        selectedModelId: selectedModel,
                        scope: "segment",
                      })
                    : undefined;
                return (
                  <div key={`${msg.role}-${idx}`} className={isUser ? "user-bubble-wrap" : "assistant-bubble-wrap"}>
                    {isUser && msg.metadata?.timestamp ? (
                      <div className="user-message-time">{formatMessageTime(msg.metadata.timestamp)}</div>
                    ) : null}
                    <div className={`bubble ${isUser ? "user-bubble" : "assistant-bubble"}`}>
                      {!isUser ? <span className="bubble-role">Flops</span> : null}
                      {!isUser && msg.blocks && msg.blocks.length > 0 ? (
                        <>
                          <div className="tool-cards-wrap">
                            {msg.blocks.map((block, blockIdx) =>
                              block.type === "text" ? (
                                <div key={`msg-text-${idx}-${blockIdx}`} className="assistant-text-block">
                                  <MarkdownContent
                                    text={block.content}
                                    showCopyButton={isLastAssistant && blockIdx === lastTextBlockIdx}
                                    showRegenerateButton={blockIdx === lastTextBlockIdx}
                                    onRegenerate={afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined}
                                    regenerateDisabled={!panelId || loading}
                                    usageHint={
                                      blockIdx === lastTextBlockIdx ? segmentUsageHint : undefined
                                    }
                                    usageHoverTitle={
                                      blockIdx === lastTextBlockIdx ? segmentUsageHover : undefined
                                    }
                                  />
                                </div>
                              ) : block.type === "document_block" ? (
                                <DocumentBlockWrap key={`msg-doc-${idx}-${blockIdx}`} block={block} />
                              ) : (
                                <ToolBlockRenderer
                                  key={`msg-tool-${idx}-${blockIdx}`}
                                  block={block}
                                  cardKey={`${panelId}-msg-tool-${idx}-${blockIdx}`}
                                  conversationId={panelId}
                                  toolCardViewMode={toolCardViewMode}
                                  setToolCardMode={setToolCardMode}
                                  stickyExpandVisibleByKey={stickyExpandVisibleByKey}
                                  fileCardScrollRefs={fileCardScrollRefs}
                                  onSafetyDecision={handleSafetyDecision}
                                  submittingSafetyReviewId={submittingSafetyReviewId}
                                />
                              ),
                            )}
                          </div>
                          {showTokenUsageInChat && usageByAssistantIdx[idx] && lastTextBlockIdx < 0 ? (
                            <div className="assistant-text-block assistant-usage-toolbar-only">
                              <MarkdownContent
                                text=""
                                usageHint={segmentUsageHint}
                                usageHoverTitle={segmentUsageHover}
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
                      ) : isUser ? (
                        msg.content
                      ) : (
                        <MarkdownContent
                          text={msg.content}
                          showCopyButton={isLastAssistant}
                          showRegenerateButton
                          onRegenerate={afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined}
                          regenerateDisabled={!panelId || loading}
                          usageHint={segmentUsageHint}
                          usageHoverTitle={segmentUsageHover}
                        />
                      )}
                    </div>
                  </div>
                );
                  })}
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
                const streamBlocks =
                  currentAssistantBlocks.length > 0
                    ? mergeDocumentBlocks(currentAssistantBlocks)
                    : streamingText
                      ? mergeDocumentBlocks([{ type: "text", content: streamingText }])
                      : [];
                if (streamBlocks.length === 0) {
                  return (
                    <div className="tool-cards-wrap">
                      <div className="assistant-text-block">
                        <MarkdownContent text={streamingText || "Thinking..."} />
                      </div>
                    </div>
                  );
                }
                return (
                  <div className="tool-cards-wrap">
                    {streamBlocks.map((block, idx) =>
                      block.type === "text" ? (
                        <div key={`stream-text-${idx}`} className="assistant-text-block">
                          <MarkdownContent text={block.content} />
                        </div>
                      ) : block.type === "document_block" ? (
                        <DocumentBlockWrap key={`stream-doc-${idx}`} block={block} />
                      ) : (
                        <ToolBlockRenderer
                          key={`stream-tool-${idx}`}
                          block={block}
                          cardKey={`${panelId}-stream-tool-${idx}`}
                          conversationId={panelId}
                          toolCardViewMode={toolCardViewMode}
                          setToolCardMode={setToolCardMode}
                          stickyExpandVisibleByKey={stickyExpandVisibleByKey}
                          fileCardScrollRefs={fileCardScrollRefs}
                          onSafetyDecision={handleSafetyDecision}
                          submittingSafetyReviewId={submittingSafetyReviewId}
                        />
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
