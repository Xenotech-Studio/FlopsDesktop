import { fetchRuntimeCoreOrV1 } from "../lib/runtimeCoreOrV1Fetch.js";

/**
 * 批量标题解密授权（list_conversations 触发）的授权卡：agent 想看 N 个加密对话的标题以便定位，
 * 问用户放不放行。内容区复用安全审核卡那套 class（tool-card-safety-*），与档 B 授权卡同形态。
 *
 * 密钥编排全在 Core 做（renderer 不直连 flops server、不碰 K_user）：Core 用 K_user 逐个解出这些
 * 对话的标题明文打包上送，明文钥匙不出本机。服务端只短驻留缓存 5min（仅标题、不含内容）。
 */
export default function ConversationTitlesRequestModal({
  request,
  runtimeBaseUrl,
  submitting,
  error,
  onSubmitting,
  onError,
  onResolved,
}) {
  if (!request) return null;
  const count = request.count || (request.targetIds || []).length;

  const submit = async (decision) => {
    if (submitting) return;
    onSubmitting(true);
    onError("");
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
        <h2 style={{ margin: "0 0 4px", fontSize: "1.05rem" }}>Agent 请求查看加密对话的标题</h2>
        <div className="tool-card-safety tool-card-safety-compact" style={{ padding: 0 }}>
          <p className="tool-card-safety-intro">
            这个对话里的 agent 想列出你的对话来定位，其中有 <strong>{count}</strong> 个是<strong>加密</strong>对话、标题服务端看不到。
            你同意后，客户端才会用你的密钥把这些标题解出来交给它（明文标题 5 分钟内有效，只给标题、不含内容）。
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
    </div>
  );
}
