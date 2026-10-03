import { useState } from "react";
import { fetchRuntimeCoreOrV1 } from "../lib/runtimeCoreOrV1Fetch.js";

/**
 * WP3 档 B 授权解密桥的授权卡：agent 想读一条它无权解的加密对话——真挂起后的**对话流内嵌确认卡**
 * （非全屏遮罩）。只在发起方对话（currentConversationId === request.requesterConversationId）的消息
 * 流尾部渲染；点 允许/拒绝 → Core 提交决策 → 服务端续起 run 把目标对话内容注入挂起的
 * request_conversation_access 调用续跑（reject 则注入拒绝结果）。
 *
 * 密钥编排全在 Core 做（renderer 不直连 flops server，也不该在这里碰 K_user）：
 * Core 解出目标对话 D 的 K_conv、用 transport.pub 现场包成 wire 再上送，明文钥匙不出本机。
 */
export default function ConversationAccessRequestModal({
  request,
  currentConversationId,
  runtimeBaseUrl,
  onResolved,
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  if (!request) return null;
  if (String(request.requesterConversationId || "") !== String(currentConversationId || "")) return null;

  const submit = async (decision) => {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await fetchRuntimeCoreOrV1(runtimeBaseUrl, "/core/chat/access/decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: request.requestId,
          // 服务端契约是 approve / reject（不是 approved / rejected）
          decision,
          requester_conversation_id: request.requesterConversationId,
          target_conversation_id: request.targetConversationId,
          // 本次要不要目标 agent 的密钥、要哪个 agent 的 —— Core 据此决定是否现场解一把
          // 目标 K_agent 并包成 target_k_agent_wire（renderer 自己不碰 K_user，见文件头注释）。
          need_agent_key: request.needAgentKey === true,
          target_agent_id: String(request.targetAgentId || ""),
        }),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.json())?.detail || "";
        } catch {
          /* ignore */
        }
        throw new Error(detail || `提交失败（HTTP ${res.status}）`);
      }
      onResolved?.();
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="chat-inline-auth-card"
      role="group"
      aria-label="对话访问授权"
      style={{
        margin: "10px 0 6px",
        padding: "12px 14px",
        border: "1px solid var(--color-border, #e5e5e5)",
        borderRadius: 10,
        background: "var(--color-surface, #fff)",
      }}
    >
      <div style={{ fontSize: "0.98rem", fontWeight: 600, margin: "0 0 8px" }}>Agent 请求读取另一个对话</div>
      <div className="tool-card-safety tool-card-safety-compact" style={{ padding: 0 }}>
        <p className="tool-card-safety-intro">
          这个对话里的 agent 想读取另一条<strong>加密</strong>对话的内容。那条对话的密钥只有你手里有，
          服务端解不开 —— 你同意后，客户端才会把它的密钥交出去（一次性，10 分钟内有效）。
        </p>
        <div className="tool-card-safety-suggestion-box">
          <p className="tool-card-safety-suggestion-text">
            {request.reason?.trim() ? `理由：${request.reason.trim()}` : "（agent 没有说明理由）"}
          </p>
          <p
            className="tool-card-safety-suggestion-text"
            style={{ marginTop: 6, opacity: 0.72, fontSize: "0.82em", wordBreak: "break-all" }}
          >
            {`目标对话 id：${request.targetConversationId}`}
          </p>
        </div>
        {error ? (
          <p
            className="tool-card-safety-suggestion-text"
            style={{ color: "var(--color-danger, #d33)", marginTop: 8 }}
          >
            {error}
          </p>
        ) : null}
        <div className="tool-card-safety-actions">
          <button
            type="button"
            className="btn btn-secondary tool-card-safety-btn"
            onClick={() => submit("reject")}
            disabled={submitting}
          >
            拒绝
          </button>
          <button
            type="button"
            className="btn btn-primary tool-card-safety-btn"
            onClick={() => submit("approve")}
            disabled={submitting}
          >
            {submitting ? "提交中..." : "允许本次读取"}
          </button>
        </div>
      </div>
    </div>
  );
}
