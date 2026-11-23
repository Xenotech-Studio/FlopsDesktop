import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, X } from "lucide-react";
import { EXECUTOR_CAPABILITY_LABELS } from "../constants.js";
import { fetchDesktopApi } from "../lib/clientCompat.js";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { formatUserDateTime } from "../utils/userTime.js";
import "./DeviceManagementPanel.css";

const REFRESH_INTERVAL_MS = 5000;
const SHARED_SUFFIX = " · shared";

const CAPABILITY_LABELS = {
  ...EXECUTOR_CAPABILITY_LABELS,
  "executor.skills.install": "安装 Skill",
  "executor.skills.invoke": "激活 Skill",
};

/** 与服务端 executor_sharing.KEY_CUSTODY_NOTICE 一致（服务端随 API 也会返回同一段）。 */
const KEY_CUSTODY_NOTICE =
  "共享执行端上运行的命令、文件和输出对机器主人可见；加密对话在这台机器上跑后台任务时，该对话的解密密钥会临时保存在这台机器上（仅该对话，不含账号主密钥），机器主人有能力获取它，也能修改自己设备上已派发任务的输出和完成状态。";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

function getCapabilityLabel(cap) {
  return CAPABILITY_LABELS[cap] || cap;
}

function cleanDeviceName(device) {
  const raw = String(device?.device_name || device?.raw_device_id || device?.device_id || "").trim();
  if (!raw) return "Unknown Device";
  return raw.endsWith(SHARED_SUFFIX) ? raw.slice(0, -SHARED_SUFFIX.length) : raw;
}

function formatCoreVersion(raw) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "string" || typeof raw === "number") {
    const s = String(raw).trim();
    return s || null;
  }
  if (typeof raw === "object" && raw !== null) {
    const v = raw.version ?? raw.semver ?? raw.text;
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return null;
}

function formatTime(raw, timeZone) {
  if (!raw) return "—";
  try {
    const formatted = formatUserDateTime(
      raw,
      {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        ...(timeZone ? { timeZone } : {}),
      },
      "zh-CN",
    );
    if (formatted) return formatted;
  } catch {
    /* ignore */
  }
  return String(raw);
}

function normalizeWorkspaceSkills(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const slug = String(item.skill_slug ?? "").trim();
    if (!slug) continue;
    out.push({
      skill_slug: slug,
      skill_md_relative: String(item.skill_md_relative ?? "").trim(),
      description: String(item.description ?? "").trim(),
    });
  }
  out.sort((a, b) => a.skill_slug.localeCompare(b.skill_slug, "en"));
  return out;
}

function formatShareError(e) {
  const msg = String(e?.message || e || "");
  if (/user not found/i.test(msg)) return "找不到该账号";
  if (/cannot share a device with yourself/i.test(msg)) return "不能把设备共享给自己";
  if (/shared devices cannot be re-shared/i.test(msg)) return "共享设备不可再转授";
  if (/^not found$/i.test(msg)) return "当前 Core 版本不支持设备共享，请升级 Core 后重试";
  if (/too many/i.test(msg)) return "操作过于频繁，请稍后再试";
  return msg || "操作失败";
}

async function defaultRenameDevice(deviceId, nextName) {
  const response = await fetchDesktopApi(`/api/local_executor/devices/${encodeURIComponent(deviceId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_name: nextName }),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const detail = payload && typeof payload.detail === "string" ? payload.detail : `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return String(payload?.device_name || nextName);
}

/**
 * 弹窗内的共享授权管理：仅自有设备渲染；共享来的设备不可转授。
 */
function DesktopDeviceShareManager({ coreApi, device, onSharesUpdated, onRefresh }) {
  const deviceId = String(device?.device_id || "");
  const supported =
    typeof coreApi?.localExecutorShares === "function" &&
    typeof coreApi?.localExecutorShareGrant === "function" &&
    typeof coreApi?.localExecutorShareRevoke === "function";
  const grantees = useMemo(
    () => (Array.isArray(device?.shared_with) ? device.shared_with : []),
    [device?.shared_with],
  );
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState("status");

  useEffect(() => {
    setTarget("");
    setMessage("");
    setMessageTone("status");
  }, [deviceId]);

  const reloadShares = useCallback(async () => {
    if (!supported || !deviceId) return;
    try {
      const res = await coreApi.localExecutorShares({ deviceId });
      if (Array.isArray(res?.grantees)) {
        onSharesUpdated?.(deviceId, res.grantees);
      }
    } catch {
      /* 保留当前列表 */
    }
  }, [coreApi, deviceId, onSharesUpdated, supported]);

  useEffect(() => {
    void reloadShares();
  }, [reloadShares]);

  const grant = useCallback(async () => {
    const uid = target.trim();
    if (!uid || busy || !supported) return;
    setBusy(true);
    setMessage("");
    setMessageTone("status");
    try {
      const res = await coreApi.localExecutorShareGrant({ deviceId, userId: uid });
      const granted =
        res?.grantee && typeof res.grantee === "object"
          ? res.grantee
          : { user_id: uid, granted_at: new Date().toISOString() };
      const next = grantees.some((g) => g?.user_id === granted.user_id) ? grantees : [...grantees, granted];
      onSharesUpdated?.(deviceId, next);
      setTarget("");
      setMessage(`已授权给 ${uid}`);
      setMessageTone("status");
      await reloadShares();
      onRefresh?.();
    } catch (e) {
      setMessage(`授权失败：${formatShareError(e)}`);
      setMessageTone("error");
    } finally {
      setBusy(false);
    }
  }, [busy, coreApi, deviceId, grantees, onRefresh, onSharesUpdated, reloadShares, supported, target]);

  const revoke = useCallback(
    async (uid) => {
      if (busy || !supported) return;
      setBusy(true);
      setMessage("");
      setMessageTone("status");
      try {
        await coreApi.localExecutorShareRevoke({ deviceId, userId: uid });
        const next = grantees.filter((g) => g?.user_id !== uid);
        onSharesUpdated?.(deviceId, next);
        setMessage(`已撤回 ${uid} 的授权（对方已启动的后台任务不会被强停）`);
        setMessageTone("status");
        await reloadShares();
        onRefresh?.();
      } catch (e) {
        setMessage(`撤回失败：${formatShareError(e)}`);
        setMessageTone("error");
      } finally {
        setBusy(false);
      }
    },
    [busy, coreApi, deviceId, grantees, onRefresh, onSharesUpdated, reloadShares, supported],
  );

  if (!supported) {
    return (
      <p className="dm-readonly-hint dm-readonly-hint--warn">
        当前桌面端版本不支持授权管理，请升级应用。
      </p>
    );
  }

  return (
    <div className="dm-share-body">
      <p className="dm-share-notice">
        被授权的账号可以像操作自己的设备一样操作这台机器（浏览器能力暂不共享），不能再转授；你可以随时撤回。
        {" "}
        {KEY_CUSTODY_NOTICE}
      </p>
      {grantees.length > 0 ? (
        <ul className="dm-share-list">
          {grantees.map((g) => (
            <li key={g.user_id} className="dm-share-row">
              <code>{g.user_id}</code>
              <button
                type="button"
                className="dm-btn"
                disabled={busy}
                onClick={() => void revoke(g.user_id)}
              >
                撤回
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <span className="dm-empty-hint">尚未共享给任何账号</span>
      )}
      <div className="dm-share-form">
        <input
          type="text"
          className="dm-input"
          placeholder="对方账号 ID"
          value={target}
          disabled={busy}
          spellCheck={false}
          onChange={(e) => setTarget(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void grant();
            }
          }}
          aria-label="被授权账号 ID"
        />
        <button
          type="button"
          className="dm-btn"
          disabled={busy || !target.trim()}
          onClick={() => void grant()}
        >
          授权
        </button>
      </div>
      {message ? (
        <div
          className={`dm-status-msg${messageTone === "error" ? " is-error" : ""}`}
          role={messageTone === "error" ? "alert" : "status"}
        >
          {message}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 桌面端设备配置弹窗：与 Web 端保持同一套信息结构与交互（改名、状态、信息、共享授权、能力与技能）。
 */
export function DesktopDeviceConfigModal({
  device,
  coreApi,
  timeZone,
  renameDevice = defaultRenameDevice,
  onClose,
  onRenamed,
  onSharesUpdated,
  onRefresh,
}) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const deviceId = String(device?.device_id || "");
  const currentName = cleanDeviceName(device);
  const isShared = device?.shared === true;
  const isOnline = device?.online === true;
  const canEditName = isOnline && !isShared;

  const [draftName, setDraftName] = useState(currentName);
  const [submitting, setSubmitting] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [renameStatus, setRenameStatus] = useState("");

  useEscClaim(true);

  useEffect(() => {
    setDraftName(currentName);
    setRenameError("");
    setRenameStatus("");
  }, [deviceId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setDraftName(currentName);
  }, [currentName]);

  useEffect(() => {
    if (!isOnline) {
      setDraftName(currentName);
      setRenameError("");
    }
  }, [isOnline, currentName]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, [deviceId]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        onClose();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const items = [...dialogRef.current.querySelectorAll(FOCUSABLE_SELECTOR)];
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || document.activeElement === dialogRef.current) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const handleRenameSubmit = useCallback(
    async (e) => {
      e?.preventDefault?.();
      if (!canEditName || submitting) return;
      const trimmed = draftName.trim();
      if (!trimmed) {
        setRenameError("设备名不能为空");
        setRenameStatus("");
        return;
      }
      if (trimmed.length > 128) {
        setRenameError("设备名过长（≤128 字符）");
        setRenameStatus("");
        return;
      }
      if (trimmed === currentName) {
        setRenameError("");
        return;
      }
      setSubmitting(true);
      setRenameError("");
      setRenameStatus("");
      try {
        const savedName = await renameDevice(deviceId, trimmed);
        onRenamed?.(deviceId, savedName || trimmed);
        setDraftName(savedName || trimmed);
        setRenameStatus("设备名已更新");
      } catch (err) {
        setRenameError(err?.message || String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [canEditName, currentName, deviceId, draftName, onRenamed, renameDevice, submitting],
  );

  const workspaceSkills = useMemo(() => normalizeWorkspaceSkills(device?.workspace_skills), [device?.workspace_skills]);
  const caps = useMemo(() => (Array.isArray(device?.capabilities) ? device.capabilities : []), [device?.capabilities]);
  const coreVer = formatCoreVersion(device?.core_version);
  const granteesCount = Array.isArray(device?.shared_with) ? device.shared_with.length : 0;

  if (!device || typeof document === "undefined") return null;

  return createPortal(
    <div className="dm-modal-backdrop" role="presentation" {...backdropDismiss(onClose)}>
      <section
        ref={dialogRef}
        className="dm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className="dm-modal-header">
          <div className="dm-modal-title-wrap">
            <div className="dm-modal-title-row">
              <span className={`dm-status-dot ${isOnline ? "is-online" : "is-offline"}`} aria-hidden />
              <h3 id={titleId} className="dm-modal-title" title={currentName}>
                {currentName}
              </h3>
              {isShared ? (
                <span className="dm-shared-badge" title={`由 ${device.owner_user_id || "其他账号"} 共享给你`}>
                  shared
                </span>
              ) : null}
              <span className={`dm-status-text ${isOnline ? "is-online" : "is-offline"}`}>
                {isOnline ? "online" : "offline"}
              </span>
            </div>
            {coreVer ? (
              <div className="dm-modal-subtitle">
                <span className="dm-core-pill" title="设备上报的 Flops Core 版本">
                  Core {coreVer}
                </span>
              </div>
            ) : null}
          </div>
          <button type="button" className="dm-modal-close" onClick={onClose} aria-label="关闭弹窗">
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="dm-modal-body">
          <section className="dm-section">
            <h4 className="dm-section-title">设备名称</h4>
            {canEditName ? (
              <form className="dm-rename-form" onSubmit={(e) => void handleRenameSubmit(e)}>
                <input
                  type="text"
                  className="dm-input"
                  value={draftName}
                  maxLength={128}
                  disabled={submitting}
                  spellCheck={false}
                  onChange={(e) => {
                    setDraftName(e.target.value);
                    if (renameError) setRenameError("");
                    if (renameStatus) setRenameStatus("");
                  }}
                  aria-label="设备名"
                />
                <button
                  type="submit"
                  className="dm-btn dm-btn--primary"
                  disabled={submitting || draftName.trim() === currentName}
                >
                  {submitting ? "保存中…" : "保存"}
                </button>
              </form>
            ) : (
              <p className="dm-readonly-hint">
                {isShared
                  ? `由 ${device.owner_user_id || "其他账号"} 共享给你，仅设备主人可修改名称。`
                  : "设备当前离线，暂不支持改名；重新上线后可修改。"}
              </p>
            )}
            {renameError ? (
              <div className="dm-error-inline" role="alert">
                {renameError}
              </div>
            ) : null}
            {renameStatus ? (
              <div className="dm-status-msg" role="status">
                {renameStatus}
              </div>
            ) : null}
          </section>

          <section className="dm-section">
            <h4 className="dm-section-title">设备信息</h4>
            <dl className="dm-meta-grid dm-modal-meta-grid">
              {isShared ? (
                <div className="dm-meta-row">
                  <dt>owner</dt>
                  <dd title={device.owner_user_id || ""}>
                    <code>{device.owner_user_id || "—"}</code>
                  </dd>
                </div>
              ) : null}
              <div className="dm-meta-row">
                <dt>device_id</dt>
                <dd title={deviceId}>
                  <code>{deviceId || "—"}</code>
                </dd>
              </div>
              <div className="dm-meta-row">
                <dt>heartbeat</dt>
                <dd>{formatTime(device.last_heartbeat_at, timeZone)}</dd>
              </div>
              <div className="dm-meta-row dm-meta-row--stretch">
                <dt>workspace</dt>
                <dd title={device.workspace_root || ""}>
                  <code>{device.workspace_root || "—"}</code>
                </dd>
              </div>
            </dl>
            {isShared ? (
              <div className="dm-shared-notice" role="note">
                {device.key_custody_notice || KEY_CUSTODY_NOTICE}
              </div>
            ) : null}
          </section>

          <section className="dm-section">
            <div className="dm-section-head">
              <h4 className="dm-section-title">共享给其他账号</h4>
              {!isShared ? <span className="dm-section-count">{granteesCount}</span> : null}
            </div>
            {!isShared ? (
              <DesktopDeviceShareManager
                coreApi={coreApi}
                device={device}
                onSharesUpdated={onSharesUpdated}
                onRefresh={onRefresh}
              />
            ) : (
              <p className="dm-readonly-hint">
                此设备由 {device.owner_user_id || "其他账号"} 共享给你，不可再转授给其他账号。
              </p>
            )}
          </section>

          <section className="dm-section">
            <div className="dm-section-head">
              <h4 className="dm-section-title">能力</h4>
              <span className="dm-section-count">{caps.length}</span>
            </div>
            {caps.length > 0 ? (
              <div className="dm-capabilities">
                {caps.map((cap) => (
                  <span key={cap} className="dm-capability-chip" title={cap}>
                    {getCapabilityLabel(cap)}
                  </span>
                ))}
              </div>
            ) : (
              <span className="dm-empty-hint">无上报能力</span>
            )}
          </section>

          <section className="dm-section">
            <div className="dm-section-head">
              <h4 className="dm-section-title">工作区技能</h4>
              <span className="dm-section-count">{workspaceSkills.length}</span>
            </div>
            {workspaceSkills.length > 0 ? (
              <ul className="dm-skills-list">
                {workspaceSkills.map((sk) => (
                  <li key={sk.skill_slug} className="dm-skill-row">
                    <span className="dm-skill-slug">{sk.skill_slug}</span>
                    {sk.description ? (
                      <span className="dm-skill-desc" title={sk.description}>
                        {sk.description}
                      </span>
                    ) : null}
                    {sk.skill_md_relative ? (
                      <span className="dm-skill-path" title={sk.skill_md_relative}>
                        <code>{sk.skill_md_relative}</code>
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="dm-empty-hint">无工作区技能</span>
            )}
          </section>
        </div>

        <footer className="dm-modal-footer">
          <button type="button" className="dm-btn" onClick={onClose}>
            关闭
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}

/**
 * 桌面端 设置 →「设备管理」标签页：卡片网格 + 点击打开设备配置弹窗。
 * 不改动「Executor」页中的本机执行端配置行为。
 */
export default function DeviceManagementPanel({
  coreApi,
  runtimeUp = true,
  timeZone = "Asia/Shanghai",
  localDeviceId = "",
  onRefreshRuntimeInfo,
  onGoToExecutorTab,
  renameDevice = defaultRenameDevice,
  pollIntervalMs = REFRESH_INTERVAL_MS,
}) {
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(runtimeUp !== false);
  const [error, setError] = useState("");
  const [lastUpdatedAt, setLastUpdatedAt] = useState("");
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const lastTriggerRef = useRef(null);

  const loadDevices = useCallback(
    async ({ silent = false } = {}) => {
      if (runtimeUp === false || !coreApi?.localExecutorDevices) {
        if (!silent) setLoading(false);
        return;
      }
      if (!silent) {
        setLoading(true);
      }
      setError("");
      try {
        const res = await coreApi.localExecutorDevices();
        const list = Array.isArray(res?.devices) ? res.devices : [];
        setDevices(list);
        setLastUpdatedAt(new Date().toISOString());
      } catch (e) {
        setError(formatShareError(e));
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [coreApi, runtimeUp],
  );

  useEffect(() => {
    if (runtimeUp === false) {
      setLoading(false);
      return;
    }
    void loadDevices();
  }, [loadDevices, runtimeUp]);

  useEffect(() => {
    if (runtimeUp === false || !pollIntervalMs || pollIntervalMs <= 0) return undefined;
    const timer = setInterval(() => {
      void loadDevices({ silent: true });
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [loadDevices, pollIntervalMs, runtimeUp]);

  const closeModal = useCallback(() => {
    setSelectedDeviceId("");
    const trigger = lastTriggerRef.current;
    lastTriggerRef.current = null;
    if (trigger?.isConnected) {
      trigger.focus?.();
    }
  }, []);

  const openModal = useCallback((deviceId, triggerEl) => {
    lastTriggerRef.current = triggerEl || null;
    setSelectedDeviceId(String(deviceId || ""));
  }, []);

  const selectedDevice = useMemo(
    () => (selectedDeviceId ? devices.find((d) => d?.device_id === selectedDeviceId) || null : null),
    [devices, selectedDeviceId],
  );

  useEffect(() => {
    if (selectedDeviceId && !loading && !selectedDevice) {
      closeModal();
    }
  }, [selectedDeviceId, loading, selectedDevice, closeModal]);

  const handleDeviceRenamed = useCallback(
    (deviceId, savedName) => {
      setDevices((prev) =>
        prev.map((d) => (d?.device_id === deviceId ? { ...d, device_name: savedName } : d)),
      );
      if (localDeviceId && deviceId === localDeviceId) {
        void onRefreshRuntimeInfo?.();
      }
    },
    [localDeviceId, onRefreshRuntimeInfo],
  );

  const handleSharesUpdated = useCallback((deviceId, nextGrantees) => {
    setDevices((prev) =>
      prev.map((d) => (d?.device_id === deviceId ? { ...d, shared_with: nextGrantees } : d)),
    );
  }, []);

  const onlineDevices = useMemo(() => devices.filter((d) => d?.online), [devices]);
  const offlineDevices = useMemo(() => devices.filter((d) => !d?.online), [devices]);

  if (runtimeUp === false) {
    return (
      <div className="dm-panel">
        <div className="dm-empty-box" role="status">
          <p className="dm-empty-box-text">
            本机 Core 当前未运行，暂无法读取设备列表。启动 Core 后将自动刷新。
          </p>
          {typeof onGoToExecutorTab === "function" ? (
            <button type="button" className="dm-btn" onClick={onGoToExecutorTab}>
              前往 Executor
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="dm-panel">
      <div className="dm-note" role="note">
        <p className="dm-note-primary">
          各客户端用你的<strong>当前账号</strong>登录并连接后即登记在下表；别人共享给你的设备带 <strong>shared</strong> 标记。点击任意设备卡片可打开配置弹窗。
        </p>
        <p className="dm-note-secondary">
          仅服务端标记 <code>online = true</code> 的设备写入 LLM 上下文，并可供本地工具调用。
        </p>
      </div>

      <div className="dm-toolbar">
        <div>
          在线：<strong>{onlineDevices.length}</strong> / 总计：<strong>{devices.length}</strong>
        </div>
        <div className="dm-toolbar-right">
          <span>更新时间：{lastUpdatedAt ? formatTime(lastUpdatedAt, timeZone) : "—"}</span>
          <button
            type="button"
            className="dm-btn"
            disabled={loading}
            onClick={() => void loadDevices()}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {loading && devices.length === 0 ? <div className="dm-loading">加载中...</div> : null}
      {error ? (
        <div className="dm-error" role="alert">
          {error}
        </div>
      ) : null}

      {!(loading && devices.length === 0) && !error ? (
        <div className="dm-grid">
          {devices.length === 0 ? (
            <div className="dm-empty">当前没有可见设备。</div>
          ) : (
            [...onlineDevices, ...offlineDevices].map((device) => {
              const workspaceSkills = normalizeWorkspaceSkills(device.workspace_skills);
              const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
              const coreVer = formatCoreVersion(device.core_version);
              const isShared = device.shared === true;
              const granteesCount = Array.isArray(device.shared_with) ? device.shared_with.length : 0;
              const name = cleanDeviceName(device);

              return (
                <button
                  key={device.device_id || name}
                  type="button"
                  className={`dm-card ${device.online ? "is-online" : "is-offline"}`}
                  aria-haspopup="dialog"
                  onClick={(e) => openModal(device.device_id, e.currentTarget)}
                >
                  <div className="dm-card-inner">
                    <header className="dm-card-header">
                      <div className="dm-card-head-block">
                        <div className="dm-card-title-line">
                          <span
                            className={`dm-status-dot ${device.online ? "is-online" : "is-offline"}`}
                            aria-hidden
                          />
                          <span className="dm-card-name" title={name}>
                            {name}
                          </span>
                          {isShared ? (
                            <span
                              className="dm-shared-badge"
                              title={`由 ${device.owner_user_id || "其他账号"} 共享给你`}
                            >
                              shared
                            </span>
                          ) : null}
                          <span className={`dm-status-text ${device.online ? "is-online" : "is-offline"}`}>
                            {device.online ? "online" : "offline"}
                          </span>
                        </div>
                        <div className="dm-card-core-line">
                          {coreVer ? (
                            <span className="dm-core-pill" title="设备上报的 Flops Core 版本">
                              Core {coreVer}
                            </span>
                          ) : (
                            <span className="dm-core-slot" aria-hidden />
                          )}
                        </div>
                      </div>
                      <dl className="dm-meta-grid">
                        {isShared ? (
                          <div className="dm-meta-row">
                            <dt>owner</dt>
                            <dd title={device.owner_user_id || ""}>
                              <code>{device.owner_user_id || "—"}</code>
                            </dd>
                          </div>
                        ) : null}
                        <div className="dm-meta-row">
                          <dt>device_id</dt>
                          <dd title={device.device_id || ""}>
                            <code>{device.device_id || "—"}</code>
                          </dd>
                        </div>
                        <div className="dm-meta-row">
                          <dt>heartbeat</dt>
                          <dd>{formatTime(device.last_heartbeat_at, timeZone)}</dd>
                        </div>
                        <div className="dm-meta-row dm-meta-row--stretch">
                          <dt>workspace</dt>
                          <dd title={device.workspace_root || ""}>
                            <code>{device.workspace_root || "—"}</code>
                          </dd>
                        </div>
                      </dl>
                    </header>

                    <div className="dm-card-summary-bar">
                      <div className="dm-card-summary-chips">
                        {!isShared ? (
                          <span className="dm-card-summary-chip">已共享 {granteesCount}</span>
                        ) : (
                          <span className="dm-card-summary-chip">只读共享</span>
                        )}
                        <span className="dm-card-summary-chip">能力 {caps.length}</span>
                        <span className="dm-card-summary-chip">技能 {workspaceSkills.length}</span>
                      </div>
                      <span className="dm-card-open-hint" aria-hidden="true">
                        配置 <ChevronRight size={13} />
                      </span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      ) : null}

      {selectedDevice ? (
        <DesktopDeviceConfigModal
          device={selectedDevice}
          coreApi={coreApi}
          timeZone={timeZone}
          renameDevice={renameDevice}
          onClose={closeModal}
          onRenamed={handleDeviceRenamed}
          onSharesUpdated={handleSharesUpdated}
          onRefresh={() => void loadDevices({ silent: true })}
        />
      ) : null}
    </div>
  );
}
