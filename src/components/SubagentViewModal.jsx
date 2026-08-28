import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { Loader2, Lock, RefreshCw } from "lucide-react";
import { ToolBlockRenderer } from "../flops-chat-ui";
import "./SubagentViewModal.css";

const MESSAGE_LIMIT = 30;

/**
 * 把 Core 读回的子对话数据适配成一个「subagent_start 工具调用 block」，交给真正的工具卡
 * （ToolBlockRenderer → SubagentCard/CursorAgentCard）以完全展开态渲染，与主对话流里展开的
 * 子 agent 卡完全一致。提问 = 首条 user 消息；回答 = 其余消息转 agent_blocks 文本块。
 */
function buildSubagentBlock(data, sessionId) {
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  let prompt = "";
  let rest = messages;
  if (messages.length && messages[0] && messages[0].role === "user") {
    prompt = String(messages[0].content || "");
    rest = messages.slice(1);
  } else {
    prompt = String((data && data.prompt_preview) || "");
  }
  const agentBlocks = rest.map((m) => ({
    type: "text",
    content:
      m && m.role === "user"
        ? `\n\n**· 追问 ·**\n\n${String(m.content || "")}`
        : String((m && m.content) || ""),
  }));
  const result = { session_id: sessionId, agent_blocks: agentBlocks };
  if (data && typeof data.model === "string" && data.model) result.model = data.model;
  return {
    type: "tool",
    tool_name: "subagent_start",
    index: 0,
    status: data && data.is_running ? "running" : "completed",
    arguments: JSON.stringify({ agent_type: "flops", prompt, session_id: sessionId }),
    result,
  };
}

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
}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const isExecutorAgent = agentType === "claude" || agentType === "cursor";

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
      const json = await coreApi.getSubagentView({
        conversation_id: targetSessionId,
        limit: MESSAGE_LIMIT,
      });
      if (json && json.success) {
        setData(json);
        setError(null);
      } else {
        setData(null);
        setError(String(json?.error || "子对话无法解锁"));
      }
    } catch (e) {
      setError(String(e?.message || e || "读取失败"));
    } finally {
      setLoading(false);
    }
  }, [coreApi, targetSessionId, isExecutorAgent, agentType, deviceId, cwd, parentConversationId]);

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

  const fakeBlock = useMemo(() => {
    if (!data) return null;
    if (isExecutorAgent) {
      return data.ok ? buildExecutorSubagentBlock(data, targetSessionId, agentType) : null;
    }
    return data.success ? buildSubagentBlock(data, targetSessionId) : null;
  }, [data, targetSessionId, isExecutorAgent, agentType]);

  if (!isOpen) return null;

  return createPortal(
    <div className="subagent-view-backdrop" role="presentation" {...backdropDismiss(() => onClose?.())}>
      <div
        className="subagent-view-shell"
        role="dialog"
        aria-modal="true"
        aria-label="子对话内容"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="subagent-view-shell-controls">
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

        <div className="subagent-view-shell-body">
          {loading && !fakeBlock ? (
            <div className="subagent-view-loading">
              <Loader2 size={16} className="subagent-view-spin" aria-hidden="true" /> 加载中…
            </div>
          ) : fakeBlock ? (
            // 复用真正的工具卡组件：以完全展开态渲染，视觉与主对话里展开的子 agent 卡一致。
            <div className="tool-cards-wrap subagent-view-card-host">
              <ToolBlockRenderer
                block={fakeBlock}
                cardKey={`subagent-view-${targetSessionId}`}
                conversationId={targetSessionId}
                defaultExpanded
              />
            </div>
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
