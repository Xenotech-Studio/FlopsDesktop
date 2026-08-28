import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { Loader2, CheckCircle2, Lock, RefreshCw } from "lucide-react";
import { AgentToolBlocks } from "../flops-chat-ui";
import "./SubagentViewModal.css";

const MESSAGE_LIMIT = 30;

/**
 * 查看 flops 型子对话内容弹窗：宿主（Desktop）经 coreApi.getSubagentView 拉取。子对话 K_conv
 * 只在 Core 缓存、由 Core 经父对话绕出并本机解密后返回明文，renderer 永不见密钥。
 * 打开即拉一次，另有手动「刷新」按钮。解不开时显示锁定态。
 */
export default function SubagentViewModal({ isOpen, onClose, targetSessionId, title, coreApi }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const listRef = useRef(null);

  const refresh = useCallback(async () => {
    if (!targetSessionId || typeof coreApi?.getSubagentView !== "function") {
      setError("查看子对话不可用");
      return;
    }
    setLoading(true);
    try {
      const json = await coreApi.getSubagentView({
        conversation_id: targetSessionId,
        limit: MESSAGE_LIMIT,
      });
      if (json && json.success) {
        setData(json);
        setError(null);
      } else {
        setData(json || null);
        setError(String(json?.error || "子对话无法解锁"));
      }
    } catch (e) {
      setError(String(e?.message || e || "读取失败"));
    } finally {
      setLoading(false);
    }
  }, [coreApi, targetSessionId]);

  useEffect(() => {
    if (!isOpen) return undefined;
    setData(null);
    setError(null);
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

  if (!isOpen) return null;

  const success = Boolean(data && data.success);
  const messages = success && Array.isArray(data.messages) ? data.messages : [];
  const isRunning = success && Boolean(data.is_running);
  const resolvedTitle = (success && String(data.title || "").trim()) || String(title || "").trim() || "子对话";

  const statusBadge = () => {
    if (!success) return null;
    if (isRunning) {
      return (
        <span className="subagent-view-status subagent-view-status--running">
          <Loader2 size={13} className="subagent-view-spin" aria-hidden="true" /> 运行中
        </span>
      );
    }
    return (
      <span className="subagent-view-status subagent-view-status--done">
        <CheckCircle2 size={13} aria-hidden="true" /> 已完成
      </span>
    );
  };

  return createPortal(
    <div className="subagent-view-backdrop" role="presentation" {...backdropDismiss(() => onClose?.())}>
      <div
        className="subagent-view-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="subagent-view-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="subagent-view-header">
          <div className="subagent-view-header-main">
            <h2 id="subagent-view-title" title={resolvedTitle}>
              {resolvedTitle}
            </h2>
            <div className="subagent-view-subtitle">
              {statusBadge()}
              {success ? (
                <span className="subagent-view-count">{data.message_count ?? messages.length} 条消息</span>
              ) : null}
            </div>
          </div>
          <div className="subagent-view-header-actions">
            <button
              type="button"
              className="subagent-view-refresh"
              onClick={() => refresh()}
              disabled={loading}
              title="刷新"
              aria-label="刷新"
            >
              <RefreshCw size={14} className={loading ? "subagent-view-spin" : undefined} aria-hidden="true" />
              刷新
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
        <div className="subagent-view-body">
          {!success && !loading ? (
            <div className="subagent-view-locked">
              <Lock size={18} aria-hidden="true" />
              <div className="subagent-view-locked-text">
                {error || "子对话内容暂不可用"}
              </div>
            </div>
          ) : null}
          {loading && !data ? (
            <div className="subagent-view-loading">
              <Loader2 size={16} className="subagent-view-spin" aria-hidden="true" /> 加载中…
            </div>
          ) : null}
          {success ? (
            <div className="subagent-view-messages subagent-view-thread cursor-agent-card-body" ref={listRef}>
              {messages.length === 0 ? (
                <div className="subagent-view-empty">（暂无消息）</div>
              ) : (
                // 复用工具卡展开态呈现：每条消息装进 .cursor-agent-reply 容器 + 回答/提问 label，
                // 内容走与卡片同一个 AgentToolBlocks（.agent-subblock-text + MarkdownContent），视觉一致。
                messages.map((m, i) => {
                  const role = String(m.role || "assistant").toLowerCase() === "user" ? "user" : "assistant";
                  return (
                    <div
                      key={i}
                      className={`subagent-view-turn subagent-view-turn--${role} cursor-agent-reply`}
                    >
                      <span className="cursor-agent-reply-label">
                        {role === "user" ? "提问" : "回答"}
                      </span>
                      <div className="cursor-agent-reply-body">
                        <AgentToolBlocks
                          blocks={[{ type: "text", content: String(m.content || "") }]}
                          conversationId={targetSessionId}
                          cardKeyPrefix={`sav-${i}`}
                        />
                      </div>
                    </div>
                  );
                })
              )}
              {isRunning ? (
                <div className="subagent-view-thinking">
                  <Loader2 size={13} className="subagent-view-spin" aria-hidden="true" /> 思考中…
                </div>
              ) : null}
            </div>
          ) : null}
          {success && error ? (
            <div className="subagent-view-error">刷新失败：{error}</div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
