import React, { useCallback, useEffect, useMemo, useState } from "react";
import { sanitizeDraftConversationTitle } from "./cowriterFlowDocTreeModel.js";
import { resolveDraftVisibilityApiRoot } from "./draftVisibilityApiRoot.js";

export { resolveDraftVisibilityApiRoot };

/**
 * Desktop 独立「草稿区可见授权」管理面板（挂在 ChatTab 对话信息面板内）。
 *
 * - 与对话内容访问授权彼此独立：移除仅取消目标对话草稿区在本对话侧栏与目录树中的可见性，
 *   绝不撤销对话内容访问授权，也不影响按文档 ID 正常读写 FlowDoc 文档。
 */
export default function ConversationDraftVisibility({
  conversationId,
  apiBase = "",
  accessToken = "",
  conversationTitleById = null,
}) {
  const [grants, setGrants] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [selectedAddId, setSelectedAddId] = useState("");
  const [adding, setAdding] = useState(false);

  const authHeaders = useCallback(() => {
    const h = {};
    if (accessToken) h.Authorization = `Bearer ${accessToken}`;
    return h;
  }, [accessToken]);

  const apiRoot = resolveDraftVisibilityApiRoot(apiBase);

  const load = useCallback(async () => {
    const cid = String(conversationId || "").trim();
    if (!cid || !apiRoot) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${apiRoot}/conversations/${encodeURIComponent(cid)}/draft-visibility`, {
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setGrants(Array.isArray(data?.grants) ? data.grants : []);
    } catch (e) {
      setError(e?.message || String(e));
      setGrants([]);
    } finally {
      setLoading(false);
    }
  }, [conversationId, apiRoot, authHeaders]);

  useEffect(() => {
    void load();
  }, [load]);

  const notifyTreeChanged = () => {
    try {
      window.dispatchEvent(new CustomEvent("flowdocDocTreeChanged"));
    } catch { /* noop */ }
  };

  const revoke = useCallback(
    async (targetId) => {
      const cid = String(conversationId || "").trim();
      const tid = String(targetId || "").trim();
      if (!cid || !tid || !apiRoot) return;
      setBusyId(tid);
      setError("");
      try {
        const res = await fetch(
          `${apiRoot}/conversations/${encodeURIComponent(cid)}/draft-visibility/${encodeURIComponent(tid)}`,
          { method: "DELETE", headers: authHeaders() },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await load();
        notifyTreeChanged();
      } catch (e) {
        setError(e?.message || String(e));
      } finally {
        setBusyId("");
      }
    },
    [conversationId, apiRoot, authHeaders, load],
  );

  const addGrant = useCallback(async () => {
    const cid = String(conversationId || "").trim();
    const tid = String(selectedAddId || "").trim();
    if (!cid || !tid || !apiRoot) return;
    setAdding(true);
    setError("");
    try {
      const res = await fetch(`${apiRoot}/conversations/${encodeURIComponent(cid)}/draft-visibility`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ target_conversation_id: tid }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSelectedAddId("");
      await load();
      notifyTreeChanged();
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setAdding(false);
    }
  }, [conversationId, selectedAddId, apiRoot, authHeaders, load]);

  const grantedIdSet = useMemo(
    () => new Set(grants.map((g) => String(g?.conversation_id || "").trim()).filter(Boolean)),
    [grants],
  );

  const addableOptions = useMemo(() => {
    const cid = String(conversationId || "").trim();
    const out = [];
    if (conversationTitleById instanceof Map) {
      for (const [k, v] of conversationTitleById.entries()) {
        const id = String(k || "").trim();
        if (!id || id === cid || grantedIdSet.has(id)) continue;
        out.push({ id, label: sanitizeDraftConversationTitle(v, id) || "未命名对话" });
      }
    }
    return out;
  }, [conversationId, conversationTitleById, grantedIdSet]);

  const resolveLabel = (item) => {
    const id = String(item?.conversation_id || "").trim();
    const fromClient = conversationTitleById instanceof Map ? conversationTitleById.get(id) : "";
    return (
      sanitizeDraftConversationTitle(fromClient, id) ||
      sanitizeDraftConversationTitle(item?.title, id) ||
      "未命名对话"
    );
  };

  if (!apiRoot || !conversationId) return null;

  return (
    <div className="conversation-info-summary-item conversation-info-summary-item-block" data-draft-visibility-panel="true">
      <span className="conversation-info-summary-label">草稿区可见授权</span>
      {loading ? <div className="conversation-info-summary-empty">加载中…</div> : null}
      {error ? <div className="conversation-info-summary-empty" style={{ color: "#d66" }}>操作失败：{error}</div> : null}
      {!loading ? (
        <>
          {grants.length === 0 ? (
            <div className="conversation-info-summary-empty">无（仅显示本对话自有草稿区）</div>
          ) : (
            <ul style={{ listStyle: "none", margin: "4px 0 0", padding: 0 }}>
              {grants.map((item) => {
                const id = String(item?.conversation_id || "").trim();
                return (
                  <li
                    key={id}
                    data-draft-vis-item={id}
                    style={{ display: "flex", alignItems: "center", gap: 8, padding: "3px 0", fontSize: 13 }}
                  >
                    <span style={{ flex: "1 1 auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {resolveLabel(item)}
                    </span>
                    <button
                      type="button"
                      disabled={busyId === id}
                      onClick={() => revoke(id)}
                      title="仅移除该对话草稿区在本对话中的可见性，不撤销对话内容访问授权"
                      style={{
                        flex: "0 0 auto",
                        fontSize: 12,
                        padding: "2px 8px",
                        borderRadius: 6,
                        border: "1px solid rgba(128,128,128,0.35)",
                        background: "transparent",
                        color: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      {busyId === id ? "处理中…" : "移除"}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {addableOptions.length > 0 ? (
            <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 6 }}>
              <select
                aria-label="添加可见草稿区对话"
                value={selectedAddId}
                onChange={(e) => setSelectedAddId(e.target.value)}
                disabled={adding}
                style={{
                  flex: "1 1 auto",
                  minWidth: 0,
                  fontSize: 12,
                  padding: "3px 6px",
                  borderRadius: 6,
                  border: "1px solid rgba(128,128,128,0.35)",
                  background: "transparent",
                  color: "inherit",
                }}
              >
                <option value="">选择对话以添加草稿区可见…</option>
                {addableOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!selectedAddId || adding}
                onClick={addGrant}
                style={{
                  flex: "0 0 auto",
                  fontSize: 12,
                  padding: "2px 8px",
                  borderRadius: 6,
                  border: "1px solid rgba(128,128,128,0.35)",
                  background: "transparent",
                  color: "inherit",
                  cursor: "pointer",
                }}
              >
                {adding ? "添加中…" : "添加"}
              </button>
            </div>
          ) : null}
          <div className="conversation-info-summary-empty" style={{ marginTop: 4, fontSize: 12 }}>
            仅控制本对话聊天侧栏与 Agent 目录树中的草稿区可见性；移除不撤销对话内容访问授权，也不影响按文档 ID 正常读写 FlowDoc 文档。
          </div>
        </>
      ) : null}
    </div>
  );
}
