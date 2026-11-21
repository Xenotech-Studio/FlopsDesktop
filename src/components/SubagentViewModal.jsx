import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { ExternalLink, Lock, RefreshCw } from "lucide-react";
import { ChatMessageList, ConversationIdContext, ToolCardDiagContext } from "../flops-chat-ui";
import { adaptSubagentView, reportedResearchUsage } from "../utils/subagentViewAdapter.js";
import { CallCard, formatReportedCost } from "./MessageDetailsModal.jsx";
import ThinkingBlock from "./ThinkingBlock.jsx";
import "./SubagentViewModal.css";

// Reuse the CLI viewer's inner card surface and body spacing, not a message bubble.
function ViewContentCard({ enabled, children }) {
  if (!enabled) return children;
  return <div className="cursor-agent-card" data-view-content-card="grok">
    <div className="cursor-agent-card-body">{children}</div>
  </div>;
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
  const [toolCardViewMode, setToolModes] = useState({});
  const setToolCardMode = (key, mode) => setToolModes(prev => ({...prev, [key]: mode}));
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  // 轮次分页（flops）：累积已加载的原始消息（最旧在前），配 oldestRound/hasMore 向前翻。
  const [rawAccum, setRawAccum] = useState([]);
  const [oldestRound, setOldestRound] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 滚动锚定：加载更早时先记录「距底距离」，prepend 后按新高度还原 scrollTop，视口不跳。
  const bodyRef = useRef(null);
  const requestVersion = useRef(0);
  const pendingAnchorRef = useRef(null);
  const isExecutorAgent = agentType === "claude" || agentType === "cursor" || agentType === "codex" || agentType === "agy";

  // flops 轮次拉取：beforeRoundIndex=null → 最近一轮（初始/刷新）；否则取该下标之前一轮（加载更早）。
  const fetchFlopsRound = useCallback(
    async (beforeRoundIndex) => {
      const payload = { conversation_id: targetSessionId, limit_rounds: 1, ...(agentType === "grok" ? { agent_type: "grok", parent_conversation_id: parentConversationId } : {}) };
      if (beforeRoundIndex != null) payload.before_round_index = beforeRoundIndex;
      const json = await coreApi.getSubagentView(payload);
      if (!json || json.success === false) {
        throw new Error(String(json?.error || "子对话无法解锁"));
      }
      if (json.status === "needs_authorization" || json.locked_reason) {
        throw new Error(json.note || "该加密子对话需要访问授权后才能查看");
      }
      return json;
    },
    [coreApi, targetSessionId, agentType, parentConversationId],
  );

  const refresh = useCallback(async () => {
    const version = ++requestVersion.current;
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
        if (version !== requestVersion.current) return;
        if (json && json.ok) {
          setData(json);
          setError(null);
        } else {
          setData(null);
          setError(String(json?.error || "子对话无法读取"));
        }
      } catch (e) {
        if (version !== requestVersion.current) return;
        setError(String(e?.message || e || "读取失败"));
      } finally {
        if (version === requestVersion.current) setLoading(false);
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
      if (version !== requestVersion.current) return;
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
      if (version !== requestVersion.current) return;
      setData(null);
      setRawAccum([]);
      setHasMore(false);
      if (version !== requestVersion.current) return;
        setError(String(e?.message || e || "读取失败"));
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [coreApi, targetSessionId, isExecutorAgent, agentType, deviceId, cwd, parentConversationId, fetchFlopsRound]);

  // 加载更早一轮：取 oldestRound 之前一轮，PREPEND 到累积消息头部（保持最旧在前）。
  const loadMore = useCallback(async () => {
    if (loadingMore || oldestRound == null || oldestRound <= 0) return;
    const version = requestVersion.current;
    setLoadingMore(true);
    try {
      const json = await fetchFlopsRound(oldestRound);
      if (version !== requestVersion.current) return;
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
      if (version !== requestVersion.current) return;
      setError(String(e?.message || e || "读取失败"));
    } finally {
      if (version === requestVersion.current) setLoadingMore(false);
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
    setToolModes({});
    setError(null);
    setRawAccum([]);
    setOldestRound(null);
    setHasMore(false);
    setLoadingMore(false);
    refresh();
    return () => { requestVersion.current += 1; };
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

  const viewMessages = useMemo(() => adaptSubagentView({data, rawMessages:rawAccum, agentType, sessionId:targetSessionId}), [data, rawAccum, agentType, targetSessionId]);
  const usage = agentType === 'grok' ? reportedResearchUsage(data) : null;

  if (!isOpen) return null;

  const agentLabel =
    agentType === "grok" ? "Grok · X研究" : agentType === "claude" ? "Claude" : agentType === "cursor" ? "Cursor" : agentType === "codex" ? "Codex" : agentType === "agy" ? "Antigravity CLI" : "Flops";
  const running = isExecutorAgent ? Boolean(data && data.running) : Boolean(data && data.is_running);
  const sidShort = String(targetSessionId || "").slice(0, 8);
  const subtitleParts = [];
  if (sidShort) subtitleParts.push(`会话 ${sidShort}`);
  if (data && agentType === 'grok') subtitleParts.push(({running:'运行中',done:'已完成',incomplete:'阶段性结果',stopped:'已停止本地等待',failed:'失败',interrupted:'中断'})[data.execution_status] || '状态未确认');
  if (data && agentType !== "grok") subtitleParts.push(running ? "运行中" : "已完成");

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
            {agentType === "flops" && targetSessionId && typeof onOpenConversation === "function" ? (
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
          {error && viewMessages && <div role="alert" className="subagent-view-state">{error}</div>}
          {loading && !viewMessages ? (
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
          ) : viewMessages ? (
            <ConversationIdContext.Provider value={targetSessionId || ""}>
              <ToolCardDiagContext.Provider value={() => undefined}>
                <ViewContentCard enabled={agentType === "grok"}>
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

                {viewMessages.length === 0 && <p className="subagent-view-state">暂无已保存的消息。</p>}
                <ChatMessageList
                  messages={viewMessages}
                  assistantLabel={agentLabel}
                  renderThinkingBlock={block => <ThinkingBlock block={block} />}
                  defaultExpandedTools={isExecutorAgent}
                  conversationId={targetSessionId}
                  toolCardViewMode={toolCardViewMode}
                  setToolCardMode={setToolCardMode}
                  stickyExpandVisibleByKey={{}}
                  fileCardScrollRefs={{}}
                  onSafetyDecision={() => {}}
                  submittingSafetyReviewId={null}
                  onAuthorizationDecision={() => {}}
                  submittingAuthorizationId={null}
                  hideEmptyPlaceholder
                />
                {agentType === 'grok' && <details className="message-details-section">
                  <summary>用量详情 · 最近一轮研究 · {formatReportedCost(usage)}</summary>
                  {usage && <CallCard call={usage} />}
                  {data.search_performed !== true && <p>未执行X检索（尚未确认搜索事件）。</p>}
                  <p>研究至正常完成，可随时停止；实际受供应商接口及账户额度约束，停止本地等待不保证上游停费。</p>
                </details>}
                </ViewContentCard>
              </ToolCardDiagContext.Provider>
            </ConversationIdContext.Provider>
          ) : (
            <div className="subagent-view-locked" role={error ? "alert" : "status"}>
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
