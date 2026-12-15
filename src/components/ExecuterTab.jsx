import CodingAgentsSection from "./CodingAgentsSection";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Monitor, Play, RotateCw, Shield, Square } from "lucide-react";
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
    detailsState,
    runtimeCtlLoading,
    execReg,
    executorLastError,
    runtimeControlError,
  } = p;
  const ctrlErr = (runtimeControlError || "").trim();
  const lastErr = String(executorLastError ?? "").trim();

  if (runtimeCtlLoading) return "waiting";
  if (detailsState === "offline") return "offline";
  if (ctrlErr) return "error";
  if (detailsState === "retrying" || detailsState === "unknown") return "waiting";
  if (!runtimeUp) return "offline";
  if (execReg) return "ready";
  if (lastErr && executorRegistrationIsFatal(lastErr)) return "error";
  return "waiting";
}

/**
 * 设置 → Executor：本机作为执行端的运行状态、少量手动操作与路径策略。
 */
const MAC_FS_SHIELD_TOOLTIP =
  "【macOS 一次性向导】**先后两步**：先在 **Electron 主进程**对上述常用路径逐项访问；再在 **Flops Core（Python）进程**中重复一遍同名路径。**系统可能为多张「是否允许访问…」**；两处都跑完本条向导才结束。仍不能替代「系统设置 → 隐私与安全性」里的全盘权限。需 Core 已在本机就绪（可先启动桌面或稍后由向导自动拉起）。";

export default function ExecuterTab({
  coreApi,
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
  const fsShieldTooltipId = useId();
  const fsShieldWrapRef = useRef(null);
  const fsShieldTipRef = useRef(null);
  const fsShieldHideTimerRef = useRef(null);
  const [fsShieldTipOpen, setFsShieldTipOpen] = useState(false);
  const [fsShieldTipRect, setFsShieldTipRect] = useState(null);

  const clearFsShieldHideTimer = useCallback(() => {
    if (fsShieldHideTimerRef.current != null) {
      clearTimeout(fsShieldHideTimerRef.current);
      fsShieldHideTimerRef.current = null;
    }
  }, []);

  const positionFsShieldTip = useCallback(() => {
    const el = fsShieldWrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 10;
    const maxW = Math.min(320, window.innerWidth - 2 * pad);
    /** 卡片右边与图标按钮右边对齐（再夹进可视区域） */
    let left = r.right - maxW;
    left = Math.max(pad, Math.min(left, window.innerWidth - maxW - pad));
    /** 卡片底边与图标按钮顶边仅留 gap；高度用实测值，不用假定大高度（避免整块「飘在上空」） */
    const gap = 6;
    const tipEl = fsShieldTipRef.current;
    let h = tipEl?.getBoundingClientRect?.()?.height ?? 0;
    if (!(h > 0)) {
      h = 96;
    }

    let top = r.top - gap - h;
    let placementBelow = false;
    if (top < pad) {
      placementBelow = true;
      top = r.bottom + gap;
    }

    if (placementBelow && top + h > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - pad - h);
    }

    setFsShieldTipRect({ top, left, width: maxW });
  }, []);

  const scheduleCloseFsShieldTip = useCallback(() => {
    clearFsShieldHideTimer();
    fsShieldHideTimerRef.current = window.setTimeout(() => {
      setFsShieldTipOpen(false);
      setFsShieldTipRect(null);
    }, 120);
  }, [clearFsShieldHideTimer]);

  const openFsShieldTip = useCallback(() => {
    clearFsShieldHideTimer();
    positionFsShieldTip();
    setFsShieldTipOpen(true);
  }, [clearFsShieldHideTimer, positionFsShieldTip]);

  useLayoutEffect(() => {
    if (!fsShieldTipOpen) {
      setFsShieldTipRect(null);
      return;
    }
    positionFsShieldTip();
    const onMove = () => positionFsShieldTip();
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [fsShieldTipOpen, positionFsShieldTip]);

  useEffect(() => () => clearFsShieldHideTimer(), [clearFsShieldHideTimer]);

  const deviceId = runtimeInfo?.device?.device_id ? String(runtimeInfo.device.device_id) : "";
  const coreVer = runtimeInfo?.core_version ? String(runtimeInfo.core_version) : "";
  const detailsState = runtimeInfo?.details_state ?? (runtimeInfo ? "current" : "unknown");
  const detailsPending = detailsState === "retrying" || detailsState === "unknown";
  const connectionState = runtimeInfo?.executor?.connection_state;
  const execReg = Boolean(runtimeInfo?.executor?.registered) && (!connectionState || connectionState === "connected");
  const coreStatusText = detailsState === "retrying" ? "运行中（详情重试中）"
    : detailsState === "unknown" ? "状态未知（等待重试）"
    : runtimeUp ? "运行中" : "未运行";
  const capabilitiesCheckedAt = runtimeInfo?.executor_capabilities_checked_at;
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
        detailsState,
        runtimeCtlLoading,
        execReg,
        executorLastError,
        runtimeControlError,
      }),
    [runtimeUp, detailsState, runtimeCtlLoading, execReg, executorLastError, runtimeControlError],
  );

  const executorTooltipValue = useMemo(() => {
    if (detailsPending) return "等待刷新，连接状态待确认";
    if (!runtimeUp) return "—（Core 未运行时不上报）";
    if (execReg) return "Core ↔ 服务器已连接（已注册）";
    if (executorLastError && executorRegistrationIsFatal(executorLastError)) {
      return `异常 · ${String(executorLastError)}`;
    }
    if (runtimeInfo?.executor?.connection_state === "reconnecting") return `Core ↔ 服务器已断开（重连中，${runtimeInfo.executor.retry_in_seconds || 1}s 后重试）`;
    if (executorLastError) return `Core ↔ 服务器未连接 · ${String(executorLastError)}`;
    return "待注册（连接中…）";
  }, [detailsPending, runtimeUp, execReg, executorLastError, runtimeInfo?.executor?.connection_state, runtimeInfo?.executor?.retry_in_seconds]);

  const dash = "--";

  const runtimeControlErrTrim = (runtimeControlError || "").trim();

  const dotAriaLabel = useMemo(() => {
    const suffix = "点击可立即刷新 Core 状态";
    if (detailsPending) return `${coreStatusText}；${suffix}`;
    if (cardState === "ready") return `就绪：Core 已运行且 Executor 已注册；${suffix}`;
    if (cardState === "waiting") return `请稍候：Core 启动中或 Executor 就绪中；${suffix}`;
    if (cardState === "error") return `异常：无法继续，请查看悬停详情；${suffix}`;
    return `Core 未运行；${suffix}`;
  }, [cardState, coreStatusText, detailsPending]);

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

  useEffect(
    () => () => {
      if (fsWarmTimerRef.current) clearTimeout(fsWarmTimerRef.current);
    },
    [],
  );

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

  /** macOS：主进程逐项访问常用路径，触发系统「文件访问」类提示（不等同于选文件夹 security-scoped bookmark） */
  const [fsWarmBusy, setFsWarmBusy] = useState(false);
  const [fsWarmHint, setFsWarmHint] = useState("");
  const fsWarmTimerRef = useRef(null);
  const fsWarmRunRef = useRef(false);

  useEffect(() => {
    if (!fsWarmBusy) return;
    clearFsShieldHideTimer();
    setFsShieldTipOpen(false);
    setFsShieldTipRect(null);
  }, [fsWarmBusy, clearFsShieldHideTimer]);

  const runFilesystemAccessWarmup = useCallback(async () => {
    if (
      !coreApi?.warmMacosFilesystemPrivacyProbes ||
      typeof coreApi?.warmMacosFilesystemPrivacyProbeViaCore !== "function" ||
      fsWarmRunRef.current
    ) {
      return;
    }
    fsWarmRunRef.current = true;
    if (fsWarmTimerRef.current) {
      clearTimeout(fsWarmTimerRef.current);
      fsWarmTimerRef.current = null;
    }
    setFsWarmBusy(true);
    setFsWarmHint("");
    try {
      const mainR = await coreApi.warmMacosFilesystemPrivacyProbes();
      if (!mainR || mainR.ok !== true) {
        const e = typeof mainR?.error === "string" ? mainR.error : "";
        setFsWarmHint(e || "主进程未完成探测");
        fsWarmTimerRef.current = setTimeout(() => setFsWarmHint(""), 8000);
        return;
      }
      let coreR;
      try {
        coreR = await coreApi.warmMacosFilesystemPrivacyProbeViaCore();
      } catch (e) {
        setFsWarmHint(
          `Electron 主进程已探测完毕；访问 Core 向导失败（请确认 Flops Core 在本机可达并已更新）：${
            e?.message || String(e)
          }`,
        );
        fsWarmTimerRef.current = setTimeout(() => setFsWarmHint(""), 11000);
        return;
      }
      if (!coreR || coreR.ok !== true) {
        const e = typeof coreR?.error === "string" ? coreR.error : "";
        setFsWarmHint(`主进程已完成；Core 侧未完成：${e || "未知错误"}`);
        fsWarmTimerRef.current = setTimeout(() => setFsWarmHint(""), 9000);
        return;
      }
      const mainCnt =
        typeof mainR.count === "number" ? mainR.count : Array.isArray(mainR.probes) ? mainR.probes.length : 0;
      const coreCnt =
        typeof coreR.count === "number" ? coreR.count : Array.isArray(coreR.probes) ? coreR.probes.length : 0;
      setFsWarmHint(
        mainCnt > 0 && coreCnt > 0
          ? `探测结束：Electron 主进程已试探 ${mainCnt} 条路径；Flops Core（Python）已试探 ${coreCnt} 条路径（请在此前弹出的对话框中逐项处理）。`
          : "探测结束：主进程与 Core 均已完成向导。",
      );
      fsWarmTimerRef.current = setTimeout(() => setFsWarmHint(""), 11000);
    } catch (e) {
      setFsWarmHint(e?.message || String(e));
      fsWarmTimerRef.current = setTimeout(() => setFsWarmHint(""), 6000);
    } finally {
      fsWarmRunRef.current = false;
      setFsWarmBusy(false);
    }
  }, [coreApi]);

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
    <>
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
                          if (e.isComposing || e.keyCode === 229) return;
                          e.preventDefault();
                          e.stopPropagation();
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
                    <span className="executor-core-version-value">{coreVer}{detailsPending ? "（上次）" : ""}</span>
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
                      {runtimeInfoRefreshing ? dash : coreStatusText}
                    </span>
                    <span className="executor-core-status-tooltip-k">Executor</span>
                    <span className="executor-core-status-tooltip-v">
                      {runtimeInfoRefreshing ? dash : executorTooltipValue}
                    </span>
                    {(coreVer || runtimeInfoRefreshing) && (
                      <>
                        <span className="executor-core-status-tooltip-k">版本</span>
                        <span className="executor-core-status-tooltip-v executor-core-status-tooltip-v--mono executor-core-status-tooltip-v--version-slot">
                          {runtimeInfoRefreshing ? dash : coreVer + (detailsPending ? "（上次）" : "")}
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
                disabled={runtimeCtlLoading || runtimeUp || detailsState === "unknown"}
                onClick={() => void onRuntimeStart?.()}
              >
                <Play size={16} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="executor-icon-btn"
                title="重启 Core"
                aria-label="重启 Core"
                disabled={runtimeCtlLoading || (!runtimeUp && detailsState !== "unknown")}
                onClick={() => void onRuntimeRestart?.()}
              >
                <RotateCw size={16} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="executor-icon-btn"
                title="停止 Core"
                aria-label="停止 Core"
                disabled={runtimeCtlLoading || (!runtimeUp && detailsState !== "unknown")}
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
          {capabilitiesCheckedAt ? (
            <p className="executor-hint-line">上次能力检测：{new Date(capabilitiesCheckedAt * 1000).toLocaleTimeString()}</p>
          ) : detailsPending ? (
            <p className="executor-hint-line">上次检测到的能力</p>
          ) : null}
          <p className={`executor-hint-line${hasCursor ? "" : " executor-hint-line--warn"}`}>
            Cursor Agent：{hasCursor ? "检测到 Cursor CLI" : "未检测到 Cursor CLI"}
          </p>
        </section>
      ) : runtimeUp ? (
        <p className="executor-muted-line">能力上报载入中…</p>
      ) : null}

      {runtimeUp && ["darwin", "win32"].includes(window.flopsCore?.platform) && <CodingAgentsSection api={window.flopsCore.codingAgents}
        accountKey={JSON.stringify([session?.server_base_url, session?.user_id, deviceId])} />}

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
                <div className="executor-switch-controls">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={executorAllowOutside}
                    onClick={() => {
                      const turningOn = !executorAllowOutside;
                      onExecutorAllowOutsideToggle();
                      if (
                        turningOn &&
                        coreApi?.platform === "darwin" &&
                        typeof coreApi?.warmMacosFilesystemPrivacyProbes === "function" &&
                        typeof coreApi?.warmMacosFilesystemPrivacyProbeViaCore === "function"
                      ) {
                        void runFilesystemAccessWarmup();
                      }
                    }}
                    className={`startup-toggle${executorAllowOutside ? " is-on" : ""}`}
                    title={
                      executorAllowOutside ? "已允许操作父目录等工作区外路径（仍存在安全检查）" : "仅限默认工作区目录树下操作"
                    }
                  >
                    <span className="startup-toggle-thumb" />
                  </button>
                  {coreApi?.platform === "darwin" &&
                  typeof coreApi?.warmMacosFilesystemPrivacyProbes === "function" &&
                  typeof coreApi?.warmMacosFilesystemPrivacyProbeViaCore === "function" ? (
                    <div
                      ref={fsShieldWrapRef}
                      className="executor-fs-shield-wrap"
                      onPointerEnter={() => {
                        if (!fsWarmBusy) openFsShieldTip();
                      }}
                      onPointerLeave={(e) => {
                        const next = e.relatedTarget;
                        if (
                          next instanceof Node &&
                          fsShieldTipRef.current &&
                          typeof fsShieldTipRef.current.contains === "function" &&
                          fsShieldTipRef.current.contains(next)
                        ) {
                          return;
                        }
                        scheduleCloseFsShieldTip();
                      }}
                    >
                      <button
                        type="button"
                        className={`executor-fs-shield-btn${fsWarmBusy ? " executor-fs-shield-btn--busy" : ""}`}
                        aria-label={
                          fsWarmBusy
                            ? "正在逐个访问路径以触发系统权限，请稍候"
                            : "一次性触发 macOS 常用路径的文件访问系统提示"
                        }
                        aria-busy={fsWarmBusy}
                        aria-describedby={fsShieldTipOpen && !fsWarmBusy ? fsShieldTooltipId : undefined}
                        disabled={fsWarmBusy}
                        onClick={() => void runFilesystemAccessWarmup()}
                      >
                        {fsWarmBusy ? (
                          <Loader2 size={14} strokeWidth={2} className="executor-fs-shield-spinner" aria-hidden />
                        ) : (
                          <Shield size={14} strokeWidth={2} aria-hidden />
                        )}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
              {coreApi?.platform === "darwin" && fsWarmHint ? (
                <p className="executor-fs-hook-status" role="status">
                  {fsWarmHint}
                </p>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </div>
    {fsShieldTipOpen &&
    fsShieldTipRect &&
    typeof document !== "undefined" &&
    createPortal(
      <div
        ref={fsShieldTipRef}
        id={fsShieldTooltipId}
        role="tooltip"
        className="executor-fs-shield-tooltip executor-fs-shield-tooltip--fixed"
        style={{
          position: "fixed",
          top: fsShieldTipRect.top,
          left: fsShieldTipRect.left,
          width: fsShieldTipRect.width,
          zIndex: 100002,
        }}
        onPointerEnter={clearFsShieldHideTimer}
        onPointerLeave={scheduleCloseFsShieldTip}
      >
        {MAC_FS_SHIELD_TOOLTIP}
      </div>,
      document.body,
    )}
    </>
  );
}
