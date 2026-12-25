import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, FolderOpen, RefreshCw, ShieldCheck } from "lucide-react";

const EXPECTED_SNAPSHOT_SCHEMA_VERSION = 2;

const PERMISSION_ITEMS = [
  {
    id: "accessibility",
    title: "设备控制（辅助功能）",
    desc: "允许控制鼠标与键盘输入，用于桌面操作。",
    compactDesc: "鼠标与键盘输入控制",
    paneHint: "隐私与安全性 → 辅助功能",
  },
  {
    id: "screenRecording",
    title: "屏幕录制",
    desc: "允许读取屏幕画面，用于视觉理解。",
    compactDesc: "屏幕画面读取",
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

export default function MacosComputerUsePermissionsSettings({
  coreApi,
  embedded = false,
  refreshTrigger = 0,
  onSnapshotChange = null,
}) {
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
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;

  const applySnapshot = useCallback((next) => {
    if (!mountedRef.current || !next || typeof next !== "object") return;
    setSnapshot(next);
    if (typeof onSnapshotChangeRef.current === "function") {
      onSnapshotChangeRef.current(next);
    }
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
    if (refreshTrigger > 0) {
      void refreshStatus({ silent: false });
    }
  }, [refreshStatus, refreshTrigger]);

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
  const tccResponsibility = snapshot?.tccResponsibility || null;
  const versionMismatch = Boolean(
    snapshot &&
      (Number(snapshot.schemaVersion) !== EXPECTED_SNAPSHOT_SCHEMA_VERSION ||
        (snapshot.supported && !tccResponsibility?.resolutionMethod)),
  );
  const resolutionMethod = appBundle?.resolutionMethod || tccResponsibility?.resolutionMethod || "unverified";
  const delegatedToHost = Boolean(appBundle?.delegatedToHost || tccResponsibility?.delegatedToHost);
  const canDrag = !versionMismatch && Boolean(appBundle?.canDrag && appBundle?.path);
  const targetDisplayName = appBundle?.displayName || (appBundle?.name ? appBundle.name.replace(/\.app$/i, "") : "FlopsDesktop");
  const allGranted = Boolean(snapshot?.allGranted);
  const showCompactGranted = Boolean(allGranted && !versionMismatch);
  const showScreenRestartHint = !versionMismatch && canDrag && openedScreenRecording && !snapshot?.screenRecording?.granted;

  const guideBlock = showCompactGranted ? null : (
    <p className={embedded ? "macos-cu-perms-embedded-guide" : "settings-card-desc"}>
      {versionMismatch ? (
        "检测到当前后台主进程版本较旧，请先手动退出并重新启动 FlopsDesktop（开发模式请重新运行 yarn dev）后再进行授权。"
      ) : canDrag ? (
        <>
          点击「去授权」后打开系统设置与拖拽浮窗，把{" "}
          <code className="settings-code-inline">{appBundle?.name || "FlopsDesktop.app"}</code>{" "}
          拖入列表并打开开关即可；不会静默申请或修改系统权限数据库。
        </>
      ) : (
        "暂无法可靠确认当前应授权的应用，浮窗已禁用默认拖拽以避免拖错。建议从「应用程序」直接打开正式版 FlopsDesktop.app。"
      )}
    </p>
  );

  const content = (
    <>
      {guideBlock}

      {versionMismatch ? (
        <div className="macos-cu-perms-banner" role="alert">
          <div className="macos-cu-perms-banner-text">
            <ShieldCheck size={14} aria-hidden />
            <span>
              当前运行的后台主进程版本较旧，权限识别结果可能已过期。请手动退出并重新启动 FlopsDesktop（开发模式请重新运行 yarn dev）。
            </span>
          </div>
        </div>
      ) : null}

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
                <p className="settings-pref-row-desc">
                  {showCompactGranted ? item.compactDesc : item.desc}
                </p>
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
                ? `在「系统设置 → 录屏与系统录音」打开「${targetDisplayName}」开关后，请手动退出并重新打开「${targetDisplayName}」才能生效。`
                : "在「系统设置 → 录屏与系统录音」打开开关后，若状态仍未刷新，请重启 FlopsDesktop 使其生效。"}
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
            {versionMismatch
              ? "需重启主进程后重新识别授权应用"
              : canDrag
                ? (
                  <>
                    {resolutionMethod === "ancestor-heuristic"
                      ? "推断应授权应用（非系统底层实测）："
                      : showCompactGranted
                        ? "已授权主体："
                        : "应授权应用："}
                    <code className="settings-code-inline" title={appBundle?.path || ""}>
                      {appBundle?.path}
                    </code>
                  </>
                )
                : "未能可靠确认应授权应用（已禁用拖拽）"}
          </span>
          {canDrag ? (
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
        {!versionMismatch && resolutionMethod === "ancestor-heuristic" ? (
          <p className="macos-cu-perms-subnote">
            当前通过启动环境推断应授权 <code className="settings-code-inline">{appBundle?.name || targetDisplayName}</code>（非系统底层实测）。
            如授权并重启后仍未生效，请直接从「应用程序」打开正式版 <code className="settings-code-inline">/Applications/FlopsDesktop.app</code>。
          </p>
        ) : null}
        {!versionMismatch && resolutionMethod !== "ancestor-heuristic" && delegatedToHost && canDrag ? (
          <p className="macos-cu-perms-subnote">
            {showCompactGranted ? (
              <>
                开发模式由 <code className="settings-code-inline">{appBundle?.name || targetDisplayName}</code> 承载系统权限；日常使用请打开{" "}
                <code className="settings-code-inline">/Applications/FlopsDesktop.app</code>。
              </>
            ) : (
              <>
                当前开发模式通过 <code className="settings-code-inline">{appBundle?.name || targetDisplayName}</code> 运行，直接拖入该应用即可；
                日常使用请从「应用程序」直接打开正式版 <code className="settings-code-inline">/Applications/FlopsDesktop.app</code>。
              </>
            )}
          </p>
        ) : null}
        {!versionMismatch && !canDrag ? (
          <p className="macos-cu-perms-subnote">
            {appBundle?.identityKind === "responsible-binary"
              ? "当前运行环境由命令行或系统服务直接启动，无法通过拖拽应用包授权。请从「应用程序」直接打开正式版 FlopsDesktop.app。"
              : "未能可靠确认当前应授权的应用，已禁用默认拖拽以避免拖错。请从「应用程序」直接打开正式版 FlopsDesktop.app。"}
          </p>
        ) : null}
        {!versionMismatch && canDrag && !delegatedToHost && appBundle && !appBundle.isPackaged ? (
          <p className="macos-cu-perms-subnote">
            当前为开发模式临时签名应用，重新启动 <code className="settings-code-inline">yarn dev</code> 后路径会变化，权限不与正式版{" "}
            <code className="settings-code-inline">/Applications/FlopsDesktop.app</code> 共享。
          </p>
        ) : null}
        {!versionMismatch && appBundle?.translocated ? (
          <p className="macos-cu-perms-subnote">
            当前应用位于 macOS 临时隔离路径（App Translocation），建议先拖入「应用程序」文件夹后再授予权限。
          </p>
        ) : null}
      </div>
    </>
  );

  if (embedded) {
    return (
      <div className="macos-cu-perms-embedded" data-testid="macos-computer-use-permissions">
        {content}
      </div>
    );
  }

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
      {content}
    </section>
  );
}
