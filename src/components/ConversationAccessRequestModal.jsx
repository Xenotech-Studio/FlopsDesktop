import { fetchRuntimeCoreOrV1 } from "../lib/runtimeCoreOrV1Fetch.js";

/**
 * WP3 档 B 授权解密桥的授权卡：agent 想读一条它无权解的加密对话，问用户放不放行。
 *
 * 内容区刻意复用安全审核确认卡那套 class（tool-card-safety-*，见 chat-ui 的 ToolCardFrame），
 * 保持「说明 + 理由框 + 拒绝/允许」的同一形态与同一视觉。外面套遮罩是因为这条事件走**用户级**
 * inbox 流 —— 发起方对话未必开着，没有对应的工具卡可以挂。
 *
 * 密钥编排全在 Core 做（renderer 不直连 flops server，也不该在这里碰 K_user）：
 * Core 解出目标对话 D 的 K_conv、用 transport.pub 现场包成 wire 再上送，明文钥匙不出本机。
 */
export default function ConversationAccessRequestModal({
  request,
  runtimeBaseUrl,
  submitting,
  error,
  onSubmitting,
  onError,
  onResolved,
}) {
  if (!request) return null;

  const submit = async (decision) => {
    if (submitting) return;
    onSubmitting(true);
    onError("");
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
      onResolved();
    } catch (e) {
      onError(e?.message || String(e));
    } finally {
      onSubmitting(false);
    }
  };

  return (
    <div
      role="presentation"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(460px, 92vw)",
          background: "var(--color-surface, #fff)",
          color: "var(--color-text-primary, #222)",
          borderRadius: 12,
          padding: "20px 24px",
          boxShadow: "0 12px 36px rgba(0,0,0,0.25)",
        }}
      >
        <h2 style={{ margin: "0 0 4px", fontSize: "1.05rem" }}>Agent 请求读取另一个对话</h2>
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
    </div>
  );
}
