import { useState } from "react";
import { fetchRuntimeCoreOrV1 } from "../lib/runtimeCoreOrV1Fetch.js";

/**
 * 批量标题解密授权（list_conversations 触发）——真挂起后的**对话流内嵌确认卡**（非全屏遮罩）。
 * 只在发起方对话（currentConversationId === request.requesterConversationId）的消息流尾部渲染；
 * 点 允许/拒绝 → Core 提交决策 → 服务端续起 run 把重建的列表注入挂起的 list_conversations 调用续跑。
 *
 * 密钥编排全在 Core 做（renderer 不直连 flops server、不碰 K_user）：Core 用 K_user 逐个解出这些
 * 对话的标题明文打包上送，明文钥匙不出本机。服务端只短驻留缓存（仅标题、不含内容）。
 */
export default function ConversationTitlesRequestModal({
  request,
  currentConversationId,
  runtimeBaseUrl,
  onResolved,
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  if (!request) return null;
  // 内嵌在发起方对话流里：非发起方对话不渲染（该卡属于发起方对话）。
  if (String(request.requesterConversationId || "") !== String(currentConversationId || "")) return null;
  const count = request.count || (request.targetIds || []).length;

  const submit = async (decision) => {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await fetchRuntimeCoreOrV1(runtimeBaseUrl, "/core/chat/access/titles_decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: request.requestId,
          decision,
          requester_conversation_id: request.requesterConversationId,
          target_ids: request.targetIds || [],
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
      aria-label="批量标题解密授权"
      style={{
        margin: "10px 0 6px",
        padding: "12px 14px",
        border: "1px solid var(--color-border, #e5e5e5)",
        borderRadius: 10,
        background: "var(--color-surface, #fff)",
      }}
    >
      <div style={{ fontSize: "0.98rem", fontWeight: 600, margin: "0 0 8px" }}>Agent 请求查看加密对话的标题</div>
      <div className="tool-card-safety tool-card-safety-compact" style={{ padding: 0 }}>
        <p className="tool-card-safety-intro">
          这个对话里的 agent 想列出你的对话来定位，其中有 <strong>{count}</strong> 个是<strong>加密</strong>对话、标题服务端看不到。
          你同意后，客户端才会用你的密钥把这些标题解出来交给它（只给标题、不含内容）。
        </p>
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
            {submitting ? "提交中..." : "允许解密标题"}
          </button>
        </div>
      </div>
    </div>
  );
}
