import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, FolderOpen, RefreshCw, ShieldCheck } from "lucide-react";

const PERMISSION_ITEMS = [
  {
    id: "accessibility",
    title: "设备控制（辅助功能）",
    desc: "允许控制鼠标与键盘输入，用于后续 Computer Use 桌面操作。",
    paneHint: "隐私与安全性 → 辅助功能",
  },
  {
    id: "screenRecording",
    title: "屏幕录制",
    desc: "允许读取屏幕画面，用于后续 Computer Use 视觉理解。",
    paneHint: "隐私与安全性 → 录屏与系统录音",
  },
];

function getStatusMeta(perm) {
  if (!perm) {
    return { label: "检测中", className: "is-pending", granted: false };
  }
  if (perm.granted) {
    return { label: "已授权", className: "is-granted", granted: true };
  }
  if (perm.status === "restricted") {
    return { label: "受系统限制", className: "is-restricted", granted: false };
  }
  return { label: "未授权", className: "is-missing", granted: false };
}

export default function MacosComputerUsePermissionsSettings({ coreApi }) {
  const api = coreApi || (typeof window !== "undefined" ? window.flopsCore : null);
  const permApi = api?.computerUsePermissions;
  const isDarwin = api?.platform === "darwin";

  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyPerm, setBusyPerm] = useState("");
  const [openedScreenRecording, setOpenedScreenRecording] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const mountedRef = useRef(true);

  const applySnapshot = useCallback((next) => {
    if (!mountedRef.current || !next || typeof next !== "object") return;
    setSnapshot(next);
    if (next.screenRecording?.granted) {
      setOpenedScreenRecording(false);
    }
  }, []);

  const refreshStatus = useCallback(
    async ({ silent = false } = {}) => {
      if (!isDarwin || typeof permApi?.getStatus !== "function") return;
      if (!silent) {
        setLoading(true);
        setError("");
      }
      try {
        const res = await permApi.getStatus();
        if (res && res.ok !== false) {
          applySnapshot(res);
        } else if (!silent) {
          setError(res?.error || "无法读取 macOS 权限状态");
        }
      } catch (err) {
        if (!silent) {
          setError(err?.message || "无法读取 macOS 权限状态");
        }
      } finally {
        if (mountedRef.current && !silent) {
          setLoading(false);
        }
      }
    },
    [applySnapshot, isDarwin, permApi],
  );

  useEffect(() => {
    mountedRef.current = true;
    if (!isDarwin || !permApi) return undefined;

    const unsubscribe =
      typeof permApi.onStatusChanged === "function"
        ? permApi.onStatusChanged((next) => {
            applySnapshot(next);
          })
        : () => {};

    if (typeof permApi.startWatch === "function") {
      setLoading(true);
      permApi
        .startWatch()
        .then((res) => {
          if (res && res.ok !== false) applySnapshot(res);
        })
        .catch(() => {})
        .finally(() => {
          if (mountedRef.current) setLoading(false);
        });
    } else {
      void refreshStatus();
    }

    return () => {
      mountedRef.current = false;
      try {
        unsubscribe?.();
      } catch (_e) {
        /* ignore */
      }
      if (typeof permApi.stopWatch === "function") {
        void permApi.stopWatch().catch(() => {});
      }
    };
  }, [applySnapshot, isDarwin, permApi, refreshStatus]);

  const handleAuthorize = useCallback(
    async (permissionId) => {
      if (!isDarwin || typeof permApi?.authorize !== "function" || busyPerm) return;
      setBusyPerm(permissionId);
      setError("");
      setFeedback("");
      try {
        const res = await permApi.authorize(permissionId);
        if (res?.snapshot) {
          applySnapshot(res.snapshot);
        }
        if (permissionId === "screenRecording") {
          setOpenedScreenRecording(true);
        }
        if (!res || res.ok === false) {
          setError(res?.settingsError || res?.helperError || res?.error || "未能打开系统设置或引导浮窗");
        } else if (res.settingsOpened) {
          setFeedback("已打开「系统设置」与拖拽引导浮窗：请将浮窗中的应用拖入授权列表，完成后状态会自动更新。");
        } else {
          setFeedback("已打开拖拽引导浮窗，请手动前往「系统设置 → 隐私与安全性」完成授权。");
        }
      } catch (err) {
        setError(err?.message || "打开授权引导失败");
      } finally {
        if (mountedRef.current) {
          setBusyPerm("");
        }
      }
    },
    [applySnapshot, busyPerm, isDarwin, permApi],
  );

  const handleRevealBundle = useCallback(async () => {
    if (!isDarwin || typeof permApi?.revealBundle !== "function") return;
    setError("");
    try {
      const res = await permApi.revealBundle();
      if (res && res.ok === false) {
        setError("未能定位当前运行的 .app 应用包");
      }
    } catch (err) {
      setError(err?.message || "未能定位当前运行的 .app 应用包");
    }
  }, [isDarwin, permApi]);

  const handleRelaunch = useCallback(() => {
    if (typeof api?.relaunchApp === "function") {
      void api.relaunchApp();
    }
  }, [api]);

  if (!isDarwin || !permApi) return null;

  const appBundle = snapshot?.appBundle || null;
  const runningAppBundle = snapshot?.runningAppBundle || null;
  const tccResponsibility = snapshot?.tccResponsibility || null;
  const delegatedToHost = Boolean(appBundle?.delegatedToHost || tccResponsibility?.delegatedToHost);
  const allGranted = Boolean(snapshot?.allGranted);
  const showScreenRestartHint = openedScreenRecording && !snapshot?.screenRecording?.granted;

  return (
    <section className="settings-card macos-cu-perms-card" data-testid="macos-computer-use-permissions">
      <div className="settings-card-head">
        <div className="macos-cu-perms-title-wrap">
          <h2 className="settings-card-title">Computer Use 系统权限</h2>
          {allGranted ? (
            <span className="macos-cu-perms-pill is-granted">
              <Check size={12} strokeWidth={2.4} aria-hidden />
              <span>已就绪</span>
            </span>
          ) : null}
        </div>
        <div className="macos-cu-perms-head-actions">
          <button
            type="button"
            className="macos-cu-perms-refresh-btn"
            onClick={() => void refreshStatus()}
            disabled={loading}
            title="重新检查系统权限状态（不会触发弹窗）"
            aria-label="刷新权限状态"
          >
            <RefreshCw size={13} className={loading ? "macos-cu-perms-spin" : ""} aria-hidden />
            <span>刷新状态</span>
          </button>
          <span className="settings-scope-badge settings-scope-badge--desktop">仅 macOS</span>
        </div>
      </div>

      <p className="settings-card-desc">
        仅在点击「去授权」后打开对应系统设置并显示置顶拖拽浮窗；将当前真实权限归属应用{" "}
        <code className="settings-code-inline">{appBundle?.name || "FlopsDesktop.app"}</code>{" "}
        拖入系统授权列表即可，不会静默申请或修改系统权限数据库。
      </p>

      <div className="settings-pref-list">
        {PERMISSION_ITEMS.map((item) => {
          const permState = snapshot ? snapshot[item.id] : null;
          const statusMeta = getStatusMeta(permState);
          const isBusy = busyPerm === item.id;
          return (
            <div key={item.id} className="settings-pref-row" data-permission-row={item.id}>
              <div className="settings-pref-row-main">
                <div className="macos-cu-perms-row-head">
                  <span className="settings-pref-row-title">{item.title}</span>
                  <span className={`macos-cu-perms-pill ${statusMeta.className}`} data-permission-status={permState?.status || "loading"}>
                    {statusMeta.granted ? <Check size={11} strokeWidth={2.4} aria-hidden /> : null}
                    <span>{statusMeta.label}</span>
                  </span>
                </div>
                <p className="settings-pref-row-desc">{item.desc}</p>
              </div>
              <div className="settings-pref-row-control">
                <button
                  type="button"
                  className={
                    statusMeta.granted
                      ? "app-update-check-btn macos-cu-perms-btn"
                      : "app-update-check-btn macos-cu-perms-btn macos-cu-perms-btn--primary"
                  }
                  disabled={Boolean(busyPerm)}
                  onClick={() => void handleAuthorize(item.id)}
                  title={`打开「${item.paneHint}」并显示拖拽浮窗`}
                >
                  <ExternalLink size={13} aria-hidden />
                  <span>{isBusy ? "打开中…" : statusMeta.granted ? "打开设置" : "去授权"}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {showScreenRestartHint ? (
        <div className="macos-cu-perms-banner" role="status">
          <div className="macos-cu-perms-banner-text">
            <ShieldCheck size={14} aria-hidden />
            <span>
              {delegatedToHost
                ? `当前权限归属宿主应用「${appBundle?.displayName || "宿主应用"}」。在「系统设置 → 录屏与系统录音」勾选允许后，必须重启「${appBundle?.displayName || "宿主应用"}」（仅重启 FlopsDesktop 无法刷新宿主 TCC 缓存）。`
                : "若已在「系统设置 → 录屏与系统录音」勾选允许但状态仍为未授权，macOS 可能需要重启应用后才能刷新生效。"}
            </span>
          </div>
          {!delegatedToHost && typeof api?.relaunchApp === "function" ? (
            <button type="button" className="app-update-check-btn" onClick={handleRelaunch}>
              重启应用
            </button>
          ) : null}
        </div>
      ) : null}

      {feedback ? (
        <p className="macos-cu-perms-feedback" role="status">
          {feedback}
        </p>
      ) : null}
      {error ? (
        <p className="error-message settings-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="macos-cu-perms-footnote">
        <div className="macos-cu-perms-bundle-line">
          <span>
            {delegatedToHost ? "真实 TCC 权限归属宿主：" : "当前权限归属应用："}
            <code className="settings-code-inline" title={appBundle?.path || tccResponsibility?.responsiblePath || ""}>
              {appBundle?.path || tccResponsibility?.responsiblePath || "未解析到 .app 包"}
            </code>
          </span>
          {appBundle?.canDrag ? (
            <button
              type="button"
              className="macos-cu-perms-link-btn"
              onClick={() => void handleRevealBundle()}
            >
              <FolderOpen size={12} aria-hidden />
              <span>在访达中显示</span>
            </button>
          ) : null}
        </div>
        {delegatedToHost ? (
          <p className="macos-cu-perms-subnote">
            当前开发实例（<code className="settings-code-inline">{runningAppBundle?.path || "FlopsDesktop.app"}</code>）由{" "}
            <code className="settings-code-inline">{appBundle?.name || tccResponsibility?.responsiblePath || "宿主进程"}</code>{" "}
            拉起（responsible PID {tccResponsibility?.responsiblePid ?? "?"}）。macOS TCC 会向该宿主而非临时开发包校验权限；
            正式使用请直接从「应用程序」启动已签名的 <code className="settings-code-inline">/Applications/FlopsDesktop.app</code>。
          </p>
        ) : null}
        {!delegatedToHost && appBundle && !appBundle.isPackaged ? (
          <p className="macos-cu-perms-subnote">
            开发模式说明：当前为非打包/ad-hoc 签名开发实例，每次 <code className="settings-code-inline">yarn dev</code>{" "}
            都会生成新的 <code className="settings-code-inline">run-*</code> 路径，系统权限不与已安装的{" "}
            <code className="settings-code-inline">/Applications/FlopsDesktop.app</code> 共享。
          </p>
        ) : null}
        {appBundle?.translocated ? (
          <p className="macos-cu-perms-subnote">
            当前应用位于 macOS 临时隔离路径（App Translocation），建议先拖入「应用程序」文件夹后再授予权限。
          </p>
        ) : null}
      </div>
    </section>
  );
}
