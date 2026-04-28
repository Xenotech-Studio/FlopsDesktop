import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Monitor, Play, RotateCw, Square } from "lucide-react";
import { getExecutorCapabilityLabel, RUNTIME_INFO_POLL_INTERVAL_MS } from "../constants.js";

/**
 * Executor WebSocket / 上报类 last_error：可重试连接类 → 黄点；凭证/权限类 → 红点
 * @param {string} err
 */
function executorRegistrationIsFatal(err) {
  const s = String(err ?? "").trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  if (/^runtime_unreachable$/i.test(s)) return false;
  if (/disconnected|connect|timeout|network|unreachable|refused|econn/i.test(lower)) return false;
  return /401|403|unauthorized|forbidden|invalid\s*credential|invalid\s*token|密码|凭证|token|expired|401:|403:/i.test(s);
}

/**
 * Core 卡片四级语义：ready / waiting / error / offline（灰黄红绿）
 * @param {object} p
 */
function deriveExecutorCardState(p) {
  const {
    runtimeUp,
    runtimeCtlLoading,
    execReg,
    executorLastError,
    runtimeControlError,
  } = p;
  const ctrlErr = (runtimeControlError || "").trim();
  const lastErr = String(executorLastError ?? "").trim();

  if (runtimeCtlLoading) return "waiting";
  if (ctrlErr) return "error";
  if (!runtimeUp) return "offline";
  if (execReg) return "ready";
  if (lastErr && executorRegistrationIsFatal(lastErr)) return "error";
  return "waiting";
}

/**
 * 设置 → Executor：本机作为执行端的运行状态、少量手动操作与路径策略。
 */
export default function ExecuterTab({
  session,
  runtimeInfo,
  runtimeUp,
  executorConfigLoading,
  executorConfigSaveLoading,
  executorWorkspaceRoot,
  onExecutorWorkspaceChange,
  onExecutorWorkspaceBlur,
  executorAllowOutside,
  onExecutorAllowOutsideToggle,
  executorConfigSaveError,
  workspacePlaceholder,
  onRuntimeStart,
  onRuntimeRestart,
  onRuntimeStop,
  onRefreshRuntimeInfo,
  runtimeCtlLoading,
  runtimeInfoRefreshing,
  runtimeControlError,
  onExecutorDeviceNameSave,
}) {
  const deviceId = runtimeInfo?.device?.device_id ? String(runtimeInfo.device.device_id) : "";
  const coreVer = runtimeInfo?.core_version ? String(runtimeInfo.core_version) : "";
  const execReg = Boolean(runtimeInfo?.executor?.registered);
  const executorLastError = runtimeInfo?.executor?.last_error ?? null;
  const caps = Array.isArray(runtimeInfo?.executor_capabilities) ? runtimeInfo.executor_capabilities : [];
  const hasCursor = caps.includes("executor.cursor.agent");

  /** 与 Python Core `runtime_info().device`、FlopsWeb 设备列表字段一致：`device_name` */
  const deviceName =
    (runtimeInfo?.device && typeof runtimeInfo.device.device_name === "string" && runtimeInfo.device.device_name.trim()) ||
    (runtimeInfo?.device && typeof runtimeInfo.device.name === "string" && runtimeInfo.device.name.trim()) ||
    (runtimeInfo?.device && typeof runtimeInfo.device.hostname === "string" && runtimeInfo.device.hostname.trim()) ||
    (session?.device_id ? String(session.device_id).trim() : "") ||
    "本机";

  const cardState = useMemo(
    () =>
      deriveExecutorCardState({
        runtimeUp,
        runtimeCtlLoading,
        execReg,
        executorLastError,
        runtimeControlError,
      }),
    [runtimeUp, runtimeCtlLoading, execReg, executorLastError, runtimeControlError],
  );

  const executorTooltipValue = useMemo(() => {
    if (!runtimeUp) return "—（Core 未运行时不上报）";
    if (execReg) return "已注册";
    if (executorLastError && executorRegistrationIsFatal(executorLastError)) {
      return `异常 · ${String(executorLastError)}`;
    }
    if (executorLastError) return `待注册 · ${String(executorLastError)}`;
    return "待注册（连接中…）";
  }, [runtimeUp, execReg, executorLastError]);

  const dash = "--";

  const runtimeControlErrTrim = (runtimeControlError || "").trim();

  const dotAriaLabel = useMemo(() => {
    const suffix = "点击可立即刷新 Core 状态";
    if (cardState === "ready") return `就绪：Core 已运行且 Executor 已注册；${suffix}`;
    if (cardState === "waiting") return `请稍候：Core 启动中或 Executor 就绪中；${suffix}`;
    if (cardState === "error") return `异常：无法继续，请查看悬停详情；${suffix}`;
    return `Core 未运行；${suffix}`;
  }, [cardState]);

  const [deviceIdCopyTip, setDeviceIdCopyTip] = useState(null);
  const deviceIdCopyTimerRef = useRef(null);

  const clearDeviceIdCopyTimer = useCallback(() => {
    if (deviceIdCopyTimerRef.current) {
      clearTimeout(deviceIdCopyTimerRef.current);
      deviceIdCopyTimerRef.current = null;
    }
  }, []);

  const flashDeviceIdCopyTip = useCallback(
    (kind) => {
      clearDeviceIdCopyTimer();
      setDeviceIdCopyTip(kind);
      deviceIdCopyTimerRef.current = setTimeout(() => {
        setDeviceIdCopyTip(null);
        deviceIdCopyTimerRef.current = null;
      }, 2200);
    },
    [clearDeviceIdCopyTimer],
  );

  useEffect(() => () => clearDeviceIdCopyTimer(), [clearDeviceIdCopyTimer]);

  const copyDeviceId = useCallback(async () => {
    if (!deviceId) return;
    try {
      await navigator.clipboard.writeText(deviceId);
      flashDeviceIdCopyTip("ok");
    } catch {
      flashDeviceIdCopyTip("err");
    }
  }, [deviceId, flashDeviceIdCopyTip]);

  const canEditDeviceName = typeof onExecutorDeviceNameSave === "function";

  const [deviceNameEditing, setDeviceNameEditing] = useState(false);
  const [deviceNameDraft, setDeviceNameDraft] = useState("");
  const deviceNameInputRef = useRef(null);

  useEffect(() => {
    if (!deviceNameEditing || !deviceNameInputRef.current) return;
    const el = deviceNameInputRef.current;
    try {
      el.focus();
      el.select();
    } catch {
      /* ignore */
    }
  }, [deviceNameEditing]);

  const beginEditDeviceName = useCallback(() => {
    if (!canEditDeviceName || executorConfigSaveLoading || executorConfigLoading) return;
    setDeviceNameDraft(deviceName);
    setDeviceNameEditing(true);
  }, [canEditDeviceName, deviceName, executorConfigLoading, executorConfigSaveLoading]);

  const cancelEditDeviceName = useCallback(() => {
    setDeviceNameEditing(false);
    setDeviceNameDraft("");
  }, []);

  /** 仅有一处提交逻辑（由失焦/blur）触发，Enter 触发 input.blur() 避免双重提交 */
  const finalizeEditDeviceName = useCallback(async () => {
    if (!canEditDeviceName) return;
    const trimmed = String(deviceNameDraft ?? "").trim();
    if (!trimmed) {
      cancelEditDeviceName();
      return;
    }
    if (trimmed === String(deviceName ?? "").trim()) {
      cancelEditDeviceName();
      return;
    }
    try {
      await onExecutorDeviceNameSave(trimmed);
      cancelEditDeviceName();
    } catch {
      /* parent sets executorConfigSaveError；保持输入框便于修改后重试 */
    }
  }, [canEditDeviceName, cancelEditDeviceName, deviceName, deviceNameDraft, onExecutorDeviceNameSave]);

  return (
    <div className="executor-tab-root">
      {executorConfigSaveError ? (
        <div className="executor-tab-save-error" role="alert">
          {executorConfigSaveError}
        </div>
      ) : null}
      <section className={`executor-core-card state-${cardState}`} aria-label="Core 运行状态">
        <div className="executor-core-card-body">
          <div className="executor-core-card-left">
            <div className="executor-core-card-identity">
              <span className="executor-core-card-icon" aria-hidden>
                <Monitor size={22} strokeWidth={1.75} />
              </span>
              <div className="executor-core-card-text">
                <div className="executor-core-card-title-row">
                  {deviceNameEditing ? (
                    <input
                      ref={deviceNameInputRef}
                      type="text"
                      className="executor-core-device-name-input"
                      value={deviceNameDraft}
                      maxLength={128}
                      spellCheck={false}
                      autoComplete="off"
                      aria-label="设备名称"
                      disabled={executorConfigSaveLoading}
                      onChange={(e) => setDeviceNameDraft(e.target.value)}
                      onBlur={() => void finalizeEditDeviceName()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          deviceNameInputRef.current?.blur();
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          cancelEditDeviceName();
                        }
                      }}
                    />
                  ) : (
                    <span
                      className={`executor-core-device-name${canEditDeviceName ? " executor-core-device-name--editable" : ""}`}
                      title={canEditDeviceName ? "双击编辑设备名称" : undefined}
                      onDoubleClick={(e) => {
                        e.preventDefault();
                        beginEditDeviceName();
                      }}
                    >
                      {deviceName}
                    </span>
                  )}
                </div>
                {coreVer ? (
                  <div className="executor-core-version-row" aria-label="Flops Core 版本">
                    <span className="executor-core-version-label">Flops Core</span>
                    <span className="executor-core-version-value">{coreVer}</span>
                  </div>
                ) : null}
                <div className="executor-core-card-meta">
                  {deviceId ? (
                    <div className="executor-core-id-copy-wrap">
                      <button
                        type="button"
                        className="executor-core-id-btn"
                        onClick={() => void copyDeviceId()}
                        aria-label="复制设备 ID"
                        title="点击复制设备 ID"
                      >
                        <span className="executor-core-id executor-core-id--full">{deviceId}</span>
                      </button>
                      {deviceIdCopyTip === "ok" ? (
                        <div className="executor-core-id-pop" role="status">
                          已复制到剪贴板
                        </div>
                      ) : null}
                      {deviceIdCopyTip === "err" ? (
                        <div className="executor-core-id-pop executor-core-id-pop--err" role="alert">
                          复制失败，请手动选择文本复制
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <span className="executor-core-id executor-core-id--muted">设备 ID 未就绪</span>
                  )}
                </div>
              </div>
            </div>
          </div>
          <div className="executor-core-card-right">
            <div className="executor-core-card-dot-slot">
              <button
                type="button"
                className={`executor-core-status-dot-wrap state-${cardState}`}
                aria-label={dotAriaLabel}
                aria-busy={runtimeInfoRefreshing ? "true" : undefined}
                disabled={runtimeCtlLoading || runtimeInfoRefreshing}
                onClick={() => void onRefreshRuntimeInfo?.({ trackLoading: true })}
              >
                <span className={`executor-core-status-dot state-${cardState}`} aria-hidden />
                <div className="executor-core-status-tooltip" role="tooltip">
                  <div className="executor-core-status-tooltip-grid">
                    <span className="executor-core-status-tooltip-k">Core</span>
                    <span className="executor-core-status-tooltip-v executor-core-status-tooltip-v--short-status">
                      {runtimeInfoRefreshing ? dash : runtimeUp ? "运行中" : "未运行"}
                    </span>
                    <span className="executor-core-status-tooltip-k">Executor</span>
                    <span className="executor-core-status-tooltip-v">
                      {runtimeInfoRefreshing ? dash : executorTooltipValue}
                    </span>
                    {(coreVer || runtimeInfoRefreshing) && (
                      <>
                        <span className="executor-core-status-tooltip-k">版本</span>
                        <span className="executor-core-status-tooltip-v executor-core-status-tooltip-v--mono executor-core-status-tooltip-v--version-slot">
                          {runtimeInfoRefreshing ? dash : coreVer}
                        </span>
                      </>
                    )}
                    {runtimeControlErrTrim ? (
                      <>
                        <span className="executor-core-status-tooltip-k">操作</span>
                        <span className="executor-core-status-tooltip-v executor-core-status-tooltip-v--err">{runtimeControlErrTrim}</span>
                      </>
                    ) : null}
                  </div>
                  <div className="executor-core-status-tooltip-foot">
                    <p className="executor-core-status-tooltip-hint">
                      {runtimeInfoRefreshing
                        ? "正在刷新…"
                        : `约每 ${RUNTIME_INFO_POLL_INTERVAL_MS / 1000} 秒自动同步；点击圆点立即刷新。`}
                    </p>
                  </div>
                </div>
              </button>
            </div>
            <div className="executor-core-card-actions" role="toolbar" aria-label="Core 操作">
              <button
                type="button"
                className="executor-icon-btn"
                title="启动 Core"
                aria-label="启动 Core"
                disabled={runtimeCtlLoading || runtimeUp}
                onClick={() => void onRuntimeStart?.()}
              >
                <Play size={16} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="executor-icon-btn"
                title="重启 Core"
                aria-label="重启 Core"
                disabled={runtimeCtlLoading || !runtimeUp}
                onClick={() => void onRuntimeRestart?.()}
              >
                <RotateCw size={16} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="executor-icon-btn"
                title="停止 Core"
                aria-label="停止 Core"
                disabled={runtimeCtlLoading || !runtimeUp}
                onClick={() => void onRuntimeStop?.()}
              >
                <Square size={16} strokeWidth={2} />
              </button>
            </div>
          </div>
        </div>
      </section>

      {caps.length > 0 ? (
        <section className="executor-tab-section">
          <div className="executor-inline-heading">本地能力</div>
          <div className="executor-capabilities-list">
            {caps.map((cap) => (
              <span key={cap} className={`executor-capability-chip${cap === "executor.cursor.agent" ? " is-cursor" : ""}`} title={cap}>
                {getExecutorCapabilityLabel(cap)}
              </span>
            ))}
          </div>
          <p className={`executor-hint-line${hasCursor ? "" : " executor-hint-line--warn"}`}>
            Cursor Agent：{hasCursor ? "可用「技能中使用 Cursor CLI」类路径" : "未检测到 Cursor CLI"}
          </p>
        </section>
      ) : runtimeUp ? (
        <p className="executor-muted-line">能力上报载入中…</p>
      ) : null}

      {runtimeUp ? (
        <section className="executor-tab-section">
          <div className="executor-inline-heading">路径与工作区</div>
          {executorConfigLoading ? (
            <p className="executor-muted-line">载入配置…</p>
          ) : (
            <>
              <label className="executor-field">
                <span className="executor-field-label">默认工作区</span>
                <input
                  type="text"
                  className="executor-config-input"
                  value={executorWorkspaceRoot}
                  onChange={(e) => onExecutorWorkspaceChange(e.target.value)}
                  onBlur={onExecutorWorkspaceBlur}
                  placeholder={workspacePlaceholder || "例如 D:\\Projects"}
                  spellCheck={false}
                />
              </label>
              <div className="executor-switch-row">
                <span className="executor-switch-label">允许访问工作区外路径</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={executorAllowOutside}
                  onClick={onExecutorAllowOutsideToggle}
                  className={`startup-toggle${executorAllowOutside ? " is-on" : ""}`}
                  title={
                    executorAllowOutside ? "已允许操作父目录等工作区外路径（仍存在安全检查）" : "仅限默认工作区目录树下操作"
                  }
                >
                  <span className="startup-toggle-thumb" />
                </button>
              </div>
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
