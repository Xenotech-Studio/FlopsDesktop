import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { ExternalLink, Lock, RefreshCw } from "lucide-react";
import { ToolBlockRenderer, ChatMessageList, ConversationIdContext, ToolCardDiagContext } from "../flops-chat-ui";
import { rawMessagesToLocal } from "../utils/messageTransform.js";
import ThinkingBlock from "./ThinkingBlock.jsx";
import "./SubagentViewModal.css";

const MESSAGE_LIMIT = 30;

/**
 * 从执行端（claude / cursor CLI）子对话结果直接构造 subagent_start 工具卡 block：executor 已把
 * 内容 reshape 成 agent_blocks（type: tool | text | thinking），无需再转换，直接塞进工具卡展开态。
 */
function buildExecutorSubagentBlock(result, sessionId, agentType) {
  const out = {
    session_id: sessionId,
    agent_blocks: Array.isArray(result?.agent_blocks) ? result.agent_blocks : [],
  };
  if (result && typeof result.model === "string" && result.model) out.model = result.model;
  return {
    type: "tool",
    tool_name: "subagent_start",
    index: 0,
    status: result && result.running ? "running" : "completed",
    arguments: JSON.stringify({
      agent_type: agentType,
      prompt: String((result && result.prompt_preview) || ""),
      session_id: sessionId,
    }),
    result: out,
  };
}

/**
 * 查看子对话内容弹窗：
 *  - flops 型：宿主经 coreApi.getSubagentView 拉取（子对话 K_conv 只在 Core 缓存、经父对话绕出本机
 *    解密，renderer 永不见密钥）。
 *  - claude / cursor 型：session 活在执行端设备上，经 coreApi.getExecutorSubagentView 走远端 server
 *    派发到执行端拉取；executor 已返回 agent_blocks，直接构造工具卡。
 * 弹窗退化为纯容器（遮罩 + 关闭），内容本体是复用的工具卡（完全展开态）。
 */
export default function SubagentViewModal({
  isOpen,
  onClose,
  targetSessionId,
  coreApi,
  agentType = "flops",
  deviceId,
  cwd,
  parentConversationId,
  onOpenConversation,
}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  // 轮次分页（flops）：累积已加载的原始消息（最旧在前），配 oldestRound/hasMore 向前翻。
  const [rawAccum, setRawAccum] = useState([]);
  const [oldestRound, setOldestRound] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 滚动锚定：加载更早时先记录「距底距离」，prepend 后按新高度还原 scrollTop，视口不跳。
  const bodyRef = useRef(null);
  const pendingAnchorRef = useRef(null);
  const isExecutorAgent = agentType === "claude" || agentType === "cursor";

  // flops 轮次拉取：beforeRoundIndex=null → 最近一轮（初始/刷新）；否则取该下标之前一轮（加载更早）。
  const fetchFlopsRound = useCallback(
    async (beforeRoundIndex) => {
      // 子 agent 弹窗要看完整工作过程：一个 subagent 常有多轮 trigger 提问（父反复喂消息），
      // 每轮都带工具调用；默认只取 1 轮会把绝大多数工具步骤切掉。取满 50 轮（后端上限）≈ 全部工作。
      const payload = { conversation_id: targetSessionId, limit_rounds: 50 };
      if (beforeRoundIndex != null) payload.before_round_index = beforeRoundIndex;
      const json = await coreApi.getSubagentView(payload);
      if (!json || !json.success) {
        throw new Error(String(json?.error || "子对话无法解锁"));
      }
      return json;
    },
    [coreApi, targetSessionId],
  );

  const refresh = useCallback(async () => {
    if (!targetSessionId) {
      setError("查看子对话不可用");
      return;
    }
    if (isExecutorAgent) {
      if (typeof coreApi?.getExecutorSubagentView !== "function") {
        setError("查看子对话不可用");
        return;
      }
      setLoading(true);
      try {
        const json = await coreApi.getExecutorSubagentView({
          conversation_id: parentConversationId || targetSessionId,
          session_id: targetSessionId,
          agent_type: agentType,
          device_id: deviceId,
          cwd,
        });
        if (json && json.ok) {
          setData(json);
          setError(null);
        } else {
          setData(null);
          setError(String(json?.error || "子对话无法读取"));
        }
      } catch (e) {
        setError(String(e?.message || e || "读取失败"));
      } finally {
        setLoading(false);
      }
      return;
    }
    if (typeof coreApi?.getSubagentView !== "function") {
      setError("查看子对话不可用");
      return;
    }
    setLoading(true);
    try {
      // flops：轮次分页——初始/刷新拉最近一轮，重置累积。
      const json = await fetchFlopsRound(null);
      setData(json);
      setRawAccum(
        Array.isArray(json.messages_full)
          ? json.messages_full
          : Array.isArray(json.messages)
            ? json.messages
            : [],
      );
      setOldestRound(typeof json.round_start_index === "number" ? json.round_start_index : null);
      setHasMore(Boolean(json.has_more));
      setError(null);
    } catch (e) {
      setData(null);
      setRawAccum([]);
      setHasMore(false);
      setError(String(e?.message || e || "读取失败"));
    } finally {
      setLoading(false);
    }
  }, [coreApi, targetSessionId, isExecutorAgent, agentType, deviceId, cwd, parentConversationId, fetchFlopsRound]);

  // 加载更早一轮：取 oldestRound 之前一轮，PREPEND 到累积消息头部（保持最旧在前）。
  const loadMore = useCallback(async () => {
    if (loadingMore || oldestRound == null || oldestRound <= 0) return;
    setLoadingMore(true);
    try {
      const json = await fetchFlopsRound(oldestRound);
      const older = Array.isArray(json.messages_full)
        ? json.messages_full
        : Array.isArray(json.messages)
          ? json.messages
          : [];
      if (older.length) {
        // prepend 前记录距底距离；useLayoutEffect 在新内容布局后据此还原 scrollTop。
        const el = bodyRef.current;
        pendingAnchorRef.current = el ? el.scrollHeight - el.scrollTop : null;
        setRawAccum((prev) => [...older, ...prev]);
      }
      setOldestRound(typeof json.round_start_index === "number" ? json.round_start_index : 0);
      setHasMore(Boolean(json.has_more));
    } catch (e) {
      setError(String(e?.message || e || "读取失败"));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, oldestRound, fetchFlopsRound]);

  // 加载更早内容布局完成后还原滚动位置：新 scrollTop = 新 scrollHeight − 记录的距底距离，视口不跳。
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el && pendingAnchorRef.current != null) {
      el.scrollTop = el.scrollHeight - pendingAnchorRef.current;
      pendingAnchorRef.current = null;
    }
  }, [rawAccum]);

  useEffect(() => {
    if (!isOpen) return undefined;
    setData(null);
    setError(null);
    setRawAccum([]);
    setOldestRound(null);
    setHasMore(false);
    setLoadingMore(false);
    refresh();
    return undefined;
  }, [isOpen, refresh]);

  useEscClaim(isOpen);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") onClose?.();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  // claude / cursor 型（executor）走工具卡（保持原样）；flops 型改用普通对话消息渲染器。
  const fakeBlock = useMemo(() => {
    if (!data || !isExecutorAgent) return null;
    return data.ok ? buildExecutorSubagentBlock(data, targetSessionId, agentType) : null;
  }, [data, targetSessionId, isExecutorAgent, agentType]);

  // flops 型：把累积的原始解密消息转本地消息列表（最旧在前），交给共享的 ChatMessageList 渲染，
  // 视觉与主对话流一致（工具卡由 rawMessagesToLocal 从 tool_calls/tool 消息重建）。
  const flopsMessages = useMemo(() => {
    if (!data || isExecutorAgent || !data.success) return null;
    return rawMessagesToLocal(rawAccum);
  }, [data, isExecutorAgent, rawAccum]);

  if (!isOpen) return null;

  const agentLabel = agentType === "claude" ? "Claude" : agentType === "cursor" ? "Cursor" : "Flops";
  const running = isExecutorAgent ? Boolean(data && data.running) : Boolean(data && data.is_running);
  const sidShort = String(targetSessionId || "").slice(0, 8);
  const subtitleParts = [];
  if (sidShort) subtitleParts.push(`会话 ${sidShort}`);
  if (data) subtitleParts.push(running ? "运行中" : "已完成");

  return createPortal(
    <div className="subagent-view-backdrop" role="presentation" {...backdropDismiss(() => onClose?.())}>
      <div
        className="subagent-view-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="subagent-view-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="subagent-view-header">
          <div className="subagent-view-header-main">
            <h2 id="subagent-view-modal-title">{`${agentLabel} 子对话`}</h2>
            {subtitleParts.length ? (
              <div className="subagent-view-subtitle">{subtitleParts.join(" · ")}</div>
            ) : null}
          </div>
          <div className="subagent-view-header-actions">
            {!isExecutorAgent && targetSessionId && typeof onOpenConversation === "function" ? (
              // 「打开原对话」（仅 flops）：在 Desktop 打开或激活该子对话的 tab。
              <button
                type="button"
                className="subagent-view-refresh"
                onClick={() => onOpenConversation(targetSessionId)}
                title="打开原对话"
                aria-label="打开原对话"
              >
                <ExternalLink size={14} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="subagent-view-refresh"
              onClick={() => refresh()}
              disabled={loading}
              title="刷新"
              aria-label="刷新"
            >
              <RefreshCw size={14} className={loading ? "subagent-view-spin" : undefined} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="subagent-view-close"
              onClick={() => onClose?.()}
              aria-label="关闭"
            >
              ×
            </button>
          </div>
        </header>

        <div className="subagent-view-body" ref={bodyRef}>
          {loading && !fakeBlock && !flopsMessages ? (
            // 初始加载：骨架屏占位（保持正常高度、不塌陷），数据到了再替换成真实内容。
            <div className="subagent-view-skeleton" aria-hidden="true">
              {[0, 1].map((t) => (
                <div className="subagent-view-skel-turn" key={t}>
                  <div className="subagent-view-skel-bar subagent-view-skel-user" />
                  <div className="subagent-view-skel-lines">
                    <div className="subagent-view-skel-bar w30" />
                    <div className="subagent-view-skel-bar w95" />
                    <div className="subagent-view-skel-bar w85" />
                    <div className="subagent-view-skel-bar w70" />
                    <div className="subagent-view-skel-card" />
                  </div>
                </div>
              ))}
            </div>
          ) : fakeBlock ? (
            // claude / cursor 型：复用真正的工具卡组件，以完全展开态渲染，视觉与主对话里展开的子 agent 卡一致。
            <div className="tool-cards-wrap">
              <ToolBlockRenderer
                block={fakeBlock}
                cardKey={`subagent-view-${targetSessionId}`}
                conversationId={targetSessionId}
                toolCardViewMode={{}}
                setToolCardMode={() => {}}
                stickyExpandVisibleByKey={{}}
                fileCardScrollRefs={{}}
                onSafetyDecision={() => {}}
                submittingSafetyReviewId={null}
                onAuthorizationDecision={() => {}}
                submittingAuthorizationId={null}
                defaultExpanded
              />
            </div>
          ) : flopsMessages ? (
            // flops 型：普通对话消息渲染器渲染子对话（含工具卡）；弹窗 body 已有实底背景，直接渲染。
            <ConversationIdContext.Provider value={targetSessionId || ""}>
              <ToolCardDiagContext.Provider value={() => undefined}>
                {hasMore ? (
                  // 更早的轮次在上方：顶部「加载更早」按钮向前翻一轮。
                  <div className="subagent-view-loadmore">
                    <button
                      type="button"
                      className="subagent-view-loadmore-btn"
                      onClick={() => loadMore()}
                      disabled={loadingMore}
                    >
                      {loadingMore ? "加载中…" : "加载更早对话"}
                    </button>
                  </div>
                ) : null}
                <ChatMessageList
                  messages={flopsMessages}
                  assistantLabel="Flops"
                  renderThinkingBlock={(block) => <ThinkingBlock block={block} />}
                  conversationId={targetSessionId}
                  toolCardViewMode={{}}
                  setToolCardMode={() => {}}
                  stickyExpandVisibleByKey={{}}
                  fileCardScrollRefs={{}}
                  onSafetyDecision={() => {}}
                  submittingSafetyReviewId={null}
                  onAuthorizationDecision={() => {}}
                  submittingAuthorizationId={null}
                  hideEmptyPlaceholder
                />
              </ToolCardDiagContext.Provider>
            </ConversationIdContext.Provider>
          ) : (
            <div className="subagent-view-locked">
              <Lock size={18} aria-hidden="true" />
              <div className="subagent-view-locked-text">{error || "子对话内容暂不可用"}</div>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
