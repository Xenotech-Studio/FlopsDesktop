import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
// 客户端消息加密原语 → chat-ui(K_conv/K_agent cache、AES primitive、derive helpers)。
import {
  base64ToBytes,
  bytesToBase64,
  deriveKAgentFromBlob,
  getCachedKAgent,
  setCachedKAgent,
} from "../flops-chat-ui";
import { encodeDiagBlob } from "../utils/diagBlob.js";
import { exportReplyRecommendationHistory } from "../lib/replyRecommendationHistory.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import "./ConversationDiagModal.css";

/** 桌面端 K_user localStorage 键（与 index.js / EncryptionReloginOverlay 一致）。 */
const K_USER_STORAGE_KEY = "flowuser_kUser";

function _buildDiagBlob({ convId, userId, boundAgentId, kConvBytes, kAgentBytes, recommendations }) {
  const payload = {
    schema_version: 1,
    conv_id: convId,
    user_id: userId || null,
    bound_agent_id: boundAgentId || null,
    exported_at: new Date().toISOString(),
  };
  if (kConvBytes) payload.k_conv_b64 = bytesToBase64(kConvBytes);
  if (kAgentBytes) payload.k_agent_b64 = bytesToBase64(kAgentBytes);
  if (recommendations) payload.reply_recommendations = recommendations;
  return encodeDiagBlob(payload);
}

function _resolveKAgentForAgent(agentId, agentProfile) {
  const aid = String(agentId || "").trim();
  if (!aid) return null;
  let kAgent = getCachedKAgent(aid);
  if (kAgent) return kAgent;
  const blob = String(agentProfile?.k_agent_blob || "").trim();
  if (!blob) return null;
  let kUserBytes = null;
  try {
    const kUserB64 = window.localStorage?.getItem(K_USER_STORAGE_KEY);
    if (kUserB64) kUserBytes = base64ToBytes(kUserB64);
  } catch {
    /* noop */
  }
  if (!kUserBytes) return null;
  try {
    kAgent = deriveKAgentFromBlob(blob, kUserBytes);
    setCachedKAgent(aid, kAgent);
    return kAgent;
  } catch {
    return null;
  }
}

/**
 * 桌面端 K_conv 只在 Core（Python）缓存，renderer 的 localStorage 里没有——所以不能像 Web 那样
 * 走 getCachedKConv，得经 coreApi IPC 向 Core 要。返回 K_conv 原始字节；非加密 / 取不到都返回 null。
 */
async function _fetchKConvBytes(coreApi, convId) {
  if (!coreApi || typeof coreApi.getConversationKConv !== "function" || !convId) return null;
  try {
    const res = await coreApi.getConversationKConv({ conversation_id: convId });
    const b64 = res?.k_conv_b64;
    if (res?.conversation_id !== convId || !b64) return null;
    return base64ToBytes(b64);
  } catch (e) {
    console.error("[diag] getConversationKConv failed:", e);
    return null;
  }
}

/**
 * 给加密对话用的「复制诊断资料」弹框。从 conversation 拿 id / bound_agent_id /
 * agent_profile；K_conv 经 coreApi 向 Core 取（桌面端 K_conv 不在 renderer 手里）；K_agent 可勾选包含。
 *
 * @param {object} props
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {object} props.conversation — 当前对话对象（要含 id / bound_agent_id / agent_profile）
 * @param {string} [props.userId] — 当前登录用户 id（桌面端没有 authStorage，由外部传入）
 * @param {object} [props.coreApi] — Core IPC 桥（window.flopsCore），用于取 K_conv
 */
export default function ConversationDiagModal({ open, onClose, conversation, userId, coreApi }) {
  useEscClaim(open);
  useBrowserOcclusionClaim(open);
  const [includeAgent, setIncludeAgent] = useState(false);
  const [includeRecommendations, setIncludeRecommendations] = useState(false);
  const [copying, setCopying] = useState(false);
  const [flash, setFlash] = useState("");
  // K_conv 原始字节（经 Core IPC 取回）。null=尚未取到/非加密；打开时异步拉一次填 UI 判定。
  const [convKey, setConvKey] = useState(null);

  useEffect(() => {
    if (!open) return undefined;
    function onKey(e) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      setIncludeAgent(false);
      setIncludeRecommendations(false);
      setFlash("");
      setConvKey(null);
    }
  }, [open]);

  useEffect(() => {
    if (!flash) return undefined;
    const timer = setTimeout(() => setFlash(""), 3000);
    return () => clearTimeout(timer);
  }, [flash]);

  const convId = String(conversation?.id || "").trim();
  const kConvBytes = convKey?.convId === convId ? convKey.bytes : null;

  // 桌面端 K_conv 只在 Core 缓存，renderer 里没有——打开弹框时经 coreApi IPC 向 Core 取回一次，
  // 用于「是否加密」的 UI 判定（不依赖 conversation.encrypted：inbox_snapshot → conversationList
  // 链路只带 {id,title,updated_at,...}，从不携带 encrypted，会导致加密对话恒被判为未加密）。
  useEffect(() => {
    if (!open || !convId) return undefined;
    let cancelled = false;
    _fetchKConvBytes(coreApi, convId).then((bytes) => {
      if (!cancelled) setConvKey({ convId, bytes });
    });
    return () => {
      cancelled = true;
    };
  }, [open, convId, coreApi]);

  const isEncrypted = Boolean(conversation?.encrypted) || Boolean(kConvBytes);
  const boundAgentId = String(conversation?.bound_agent_id || "").trim();
  const isAgentEncrypted = Boolean(conversation?.agent_profile?.encrypted);
  const kAgent = useMemo(
    () =>
      isAgentEncrypted
        ? _resolveKAgentForAgent(boundAgentId, conversation?.agent_profile)
        : null,
    [isAgentEncrypted, boundAgentId, conversation?.agent_profile],
  );
  const canIncludeAgent = Boolean(kAgent);

  const [exportController, setExportController] = useState(null);
  useEffect(() => {
    if (!open || !convId) return undefined;
    const controller = new AbortController();
    setExportController(controller);
    return () => controller.abort();
  }, [open, convId, userId]);

  const handleCopy = useCallback(async () => {
    if (copying || !exportController || exportController.signal.aborted) return;
    setCopying(true);
    try {
      if (!convId) throw new Error("对话 ID 未就绪");
      // 取 K_conv：优先用打开时已拉回的字节；若 effect 还没落地（点得快）则现取一次。
      const kConv = kConvBytes || (await _fetchKConvBytes(coreApi, convId));
      // 有钥匙就带上 K_conv（不再以 conversation.encrypted 为门槛）。仅当字段明确标记加密
      // 却又取不到钥匙时才报错引导（Core 侧 K_conv 未派出，通常先在本对话发/拉一次消息即可）。
      if (isEncrypted && !kConv) {
        throw new Error("K_conv 未就绪，请先在本对话里发送或拉一次消息");
      }
      const recommendations = includeRecommendations
        ? await exportReplyRecommendationHistory(convId, exportController.signal)
        : undefined;
      if (exportController.signal.aborted) return;
      const blob = _buildDiagBlob({
        convId,
        userId,
        boundAgentId,
        kConvBytes: kConv || undefined,
        kAgentBytes: includeAgent && kAgent ? kAgent : undefined,
        recommendations,
      });
      await navigator.clipboard.writeText(blob);
      if (!exportController.signal.aborted) setFlash("已复制到剪贴板");
    } catch (e) {
      if (exportController.signal.aborted) return;
      setFlash(`复制失败：${e?.message || e}`);
    } finally {
      setCopying(false);
    }
  }, [convId, kConvBytes, coreApi, isEncrypted, boundAgentId, includeAgent, kAgent, userId,
    includeRecommendations, copying, exportController]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="conv-diag-modal-backdrop" role="presentation" {...backdropDismiss(onClose)}>
      <div
        className="conv-diag-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="conv-diag-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="conv-diag-modal-header">
          <h2 id="conv-diag-modal-title">复制诊断资料发给开发者</h2>
          <button type="button" className="conv-diag-modal-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="conv-diag-modal-body">
          {isEncrypted ? (
            <>
              <p className="conv-diag-modal-hint">
                本对话端到端加密，开发者默认看不到任何原文。下方按钮会把本对话的解密钥匙
                （K_conv）复制到剪贴板，发给可信开发者后他们才能解开本对话内容用于排查问题。
              </p>
              <p className="conv-diag-modal-warn">
                <strong>导出后不可撤回，请只发给你信任的开发者。</strong>
              </p>
            </>
          ) : (
            <p className="conv-diag-modal-hint">
              本对话未端到端加密，开发者本来就可以在后台读到内容。下方按钮复制的是对话定位信息
              （对话 ID + 你的 user_id），方便开发者直接打开本对话排查问题，不包含任何钥匙。
            </p>
          )}

          {isAgentEncrypted ? (
            <label className={`conv-diag-modal-checkbox${canIncludeAgent ? "" : " is-disabled"}`}>
              <input
                type="checkbox"
                checked={includeAgent && canIncludeAgent}
                onChange={(e) => setIncludeAgent(e.target.checked)}
                disabled={!canIncludeAgent}
              />
              <span>
                也包含 agent 记忆钥匙（K_agent）
                <small>
                  {canIncludeAgent
                    ? "——开发者可解开此 agent 在所有对话里的记忆，授权范围更大"
                    : "——本机暂无 K_agent（请先在设置里打开此 agent 一次），暂不可勾选"}
                </small>
              </span>
            </label>
          ) : null}

          <label className="conv-diag-modal-checkbox">
            <input type="checkbox" checked={includeRecommendations} disabled={copying}
              onChange={(e) => setIncludeRecommendations(e.target.checked)} />
            <span>也包含逐轮回复建议记录
              <small>含最终选项，可能涉及隐私；加密 Agent 的选项需对应 Agent 钥匙。</small>
            </span>
          </label>
          <div className="conv-diag-modal-actions">
            <button type="button" className="conv-diag-modal-copy-btn" onClick={handleCopy} disabled={copying || !exportController}>
              {copying ? "正在整理…" : "复制诊断资料"}
            </button>
            {flash ? <span className="conv-diag-modal-flash">{flash}</span> : null}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
