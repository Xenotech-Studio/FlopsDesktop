import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Monitor, RefreshCw, ShieldAlert } from "lucide-react";
import MacosComputerUsePermissionsSettings from "./MacosComputerUsePermissionsSettings.jsx";

export default function ComputerUseSettings({ coreApi }) {
  const api = coreApi || (typeof window !== "undefined" ? window.flopsCore : null);
  const cuApi = api?.computerUse;
  const platform = api?.platform || "";
  const isDarwin = platform === "darwin";
  const isSupported = isDarwin || platform === "win32";

  const [state, setState] = useState(null);
  const [macPermsSnapshot, setMacPermsSnapshot] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);

  const refresh = useCallback(async ({ silent = false, includePermissions = false } = {}) => {
    if (!isSupported || typeof cuApi?.getState !== "function") return;
    if (!silent) {
      setLoading(true);
      setError("");
    }
    if (includePermissions && isDarwin) {
      setRefreshTick((n) => n + 1);
    }
    try {
      const next = await cuApi.getState();
      if (mountedRef.current && next && next.ok !== false) {
        setState(next);
      }
    } catch (err) {
      if (mountedRef.current && !silent) {
        setError(err?.message || "无法读取桌面控制状态");
      }
    } finally {
      if (mountedRef.current && !silent) {
        setLoading(false);
      }
    }
  }, [cuApi, isDarwin, isSupported]);

  useEffect(() => {
    mountedRef.current = true;
    if (!isSupported || !cuApi) return undefined;
    void refresh({ silent: false });

    const unsubState = typeof cuApi.onStateChanged === "function"
      ? cuApi.onStateChanged((next) => {
          if (mountedRef.current && next) setState(next);
        })
      : () => {};
    const unsubActivity = typeof cuApi.onActivity === "function"
      ? cuApi.onActivity((activity) => {
          if (mountedRef.current && activity) {
            setState((prev) => (prev ? { ...prev, last_activity: activity } : prev));
          }
        })
      : () => {};
    return () => {
      mountedRef.current = false;
      unsubState();
      unsubActivity();
    };
  }, [cuApi, isSupported, refresh]);

  const handleToggle = useCallback(async () => {
    if (!isSupported || typeof cuApi?.setEnabled !== "function" || saving) return;
    setSaving(true);
    setError("");
    try {
      const next = await cuApi.setEnabled(!state?.enabled);
      if (mountedRef.current && next && next.ok !== false) {
        setState(next);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err?.message || "更新桌面控制开关失败");
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [cuApi, isSupported, saving, state?.enabled]);

  if (!isSupported || !cuApi) return null;

  const enabled = Boolean(state?.enabled);
  const perms = state?.permissions || {};
  const winNativeMissing = Boolean(platform === "win32" && state && perms.nativeAvailable === false);
  const displaysCount = Array.isArray(state?.displays) ? state.displays.length : 0;
  const macPermsLoaded = Boolean(isDarwin && macPermsSnapshot);
  const macPermsReady = Boolean(isDarwin && macPermsSnapshot?.allGranted);

  return (
    <section className="settings-card macos-cu-perms-card" data-testid="computer-use-settings">
      <div className="settings-card-head">
        <div className="macos-cu-perms-title-wrap">
          <h2 className="settings-card-title">桌面控制（Computer Use）</h2>
          <span className={`macos-cu-perms-pill ${enabled && !winNativeMissing ? "is-granted" : "is-missing"}`}>
            <Monitor size={11} aria-hidden />
            <span>{winNativeMissing ? "不可用" : enabled ? "已开启" : "默认关闭"}</span>
          </span>
          {winNativeMissing ? (
            <span className="macos-cu-perms-pill is-missing">
              <span>原生助手未就绪</span>
            </span>
          ) : null}
          {isDarwin && macPermsLoaded && !macPermsReady ? (
            <span className="macos-cu-perms-pill is-missing">
              <span>待系统授权</span>
            </span>
          ) : null}
          {isDarwin && !enabled && macPermsReady ? (
            <span className="macos-cu-perms-pill is-granted">
              <Check size={11} strokeWidth={2.4} aria-hidden />
              <span>权限就绪</span>
            </span>
          ) : null}
        </div>
        <div className="macos-cu-perms-head-actions">
          <button
            type="button"
            className="macos-cu-perms-refresh-btn"
            onClick={() => void refresh({ includePermissions: true })}
            disabled={loading}
            title="刷新桌面控制与系统权限状态（不会触发弹窗）"
            aria-label="刷新桌面控制与系统权限状态"
          >
            <RefreshCw size={13} className={loading ? "macos-cu-perms-spin" : ""} aria-hidden />
            <span>刷新</span>
          </button>
          <span className="settings-scope-badge settings-scope-badge--desktop">
            {isDarwin ? "macOS" : "Windows"}
          </span>
        </div>
      </div>

      <p className="settings-card-desc">
        默认关闭，不会在后台静默截屏或控制键鼠。开启后仅在您显式指定的对话设备实际执行桌面操作时生效，
        操作期间受控屏幕四周显示穿透式蓝色渐变光边，左下角保留可随时点击的「立即停止」按钮以立即撤回授权。
      </p>

      <div className="settings-pref-list">
        <div className="settings-pref-row">
          <div className="settings-pref-row-main">
            <span className="settings-pref-row-title">允许 AI 控制此桌面</span>
            <p className="settings-pref-row-desc">
              允许通过 <code className="settings-code-inline">/tools/on_executor/computer_use</code> 截取桌面画面及发送鼠标/键盘输入（已检测到 {displaysCount} 台显示器）。
            </p>
          </div>
          <div className="settings-pref-row-control">
            <button
              type="button"
              className={enabled ? "app-update-check-btn" : "app-update-check-btn macos-cu-perms-btn--primary"}
              disabled={saving || (winNativeMissing && !enabled)}
              title={winNativeMissing && !enabled ? (perms.nativeError || "Windows 原生输入助手未就绪") : undefined}
              onClick={() => void handleToggle()}
            >
              {saving ? "保存中…" : enabled ? "立即关闭" : winNativeMissing ? "暂不可用" : "开启授权"}
            </button>
          </div>
        </div>
      </div>

      {isDarwin ? (
        <MacosComputerUsePermissionsSettings
          coreApi={api}
          embedded
          refreshTrigger={refreshTick}
          onSnapshotChange={setMacPermsSnapshot}
        />
      ) : null}

      {isDarwin && enabled && state?.control_state === "fault_listener_lost" ? (
        <div className="macos-cu-perms-footnote">
          <p className="macos-cu-perms-subnote" role="alert">
            <ShieldAlert size={12} aria-hidden />{" "}
            {perms.abiMismatch
              ? `macOS 原生模块版本过旧（ABI ${perms.nativeAbiVersion ?? 0}），已安全停用输入，请重新构建原生模块后重启。`
              : perms.listenAccessGranted === false
                ? "macOS 物理输入监听未就绪（已安全暂停输入）：请在「系统设置 → 隐私与安全性 → 输入监控」中勾选当前应用，再重新开启上方开关。"
                : "macOS 物理输入监听异常（已安全暂停输入），请重新开启上方开关以恢复。"}
          </p>
        </div>
      ) : null}

      {platform === "win32" && perms ? (
        <div className="macos-cu-perms-footnote">
          <p className="macos-cu-perms-subnote">
            <ShieldAlert size={12} aria-hidden />{" "}
            {perms.nativeAvailable
              ? `Windows 原生输入通道就绪（Session ${perms.sessionId ?? "?"}，${perms.elevated ? "管理员提权" : "标准用户 / 受 UIPI 约束"}）。`
              : `Windows 原生输入助手未就绪：${perms.nativeError || "尚未构建 computer-use.exe"}。`}
          </p>
          {perms.uipiNotice ? <p className="macos-cu-perms-subnote">{perms.uipiNotice}</p> : null}
        </div>
      ) : null}

      {state?.last_activity?.label ? (
        <p className="macos-cu-perms-feedback" role="status">
          最近桌面活动：{state.last_activity.label}
        </p>
      ) : null}
      {error ? (
        <p className="error-message settings-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
