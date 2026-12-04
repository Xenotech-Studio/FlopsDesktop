import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Settings, X } from "lucide-react";
import DeviceManagementPanel from "./DeviceManagementPanel.jsx";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { getUserTimeZone, subscribeUserTimeZone } from "../utils/timeZoneState.js";
import "../cocoder-ui-core/components/cocoder-desktop.css";
import "./ComposerDeviceListModal.css";

/**
 * 桌面端 composer 右下角「查看设备列表」快捷弹窗：
 * - 外壳复用 Cocoder「添加工作区」弹窗样式（cocoder-add-backdrop / cocoder-add-modal / header / close）
 * - 正文直接复用设置页的 DeviceManagementPanel（快捷变体：隐藏顶部说明框，将在线/总计与更新时间/刷新合入顶栏）
 * - 固定最小/最大高度，内容超出滚动；底部中央常驻悬浮胶囊「在设置中打开」直达设置页设备列表
 */
export default function ComposerDeviceListModal({
  open = false,
  onClose,
  onOpenInSettings,
  onOpenExecutorSettings,
  coreApi,
  runtimeUp = true,
  timeZone,
  localDeviceId = "",
  onRefreshRuntimeInfo,
  renameDevice,
  pollIntervalMs,
}) {
  const titleId = useId();
  const [summary, setSummary] = useState(null);
  const userTimeZone = useSyncExternalStore(
    subscribeUserTimeZone,
    getUserTimeZone,
    getUserTimeZone,
  );
  const resolvedTimeZone = timeZone || userTimeZone;

  useEscClaim(open);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      setSummary(null);
      return undefined;
    }
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        onCloseRef.current?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const handleClose = () => onCloseRef.current?.();
  const handleOpenInSettings = () => {
    onCloseRef.current?.();
    onOpenInSettings?.();
  };
  const handleGoToExecutorTab =
    typeof onOpenExecutorSettings === "function"
      ? () => {
          onCloseRef.current?.();
          onOpenExecutorSettings();
        }
      : undefined;

  const showHeaderStats = Boolean(summary && !summary.disabled);

  return createPortal(
    <div
      className="cocoder-add-backdrop composer-device-list-backdrop"
      role="presentation"
      {...backdropDismiss(handleClose)}
    >
      <section
        className="cocoder-add-modal composer-device-list-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="cocoder-add-header composer-device-list-header">
          <div className="composer-device-list-header-main">
            <div className="composer-device-list-header-left">
              <h2 id={titleId} className="cocoder-add-title composer-device-list-title">
                设备列表（快捷展开）
              </h2>
              {showHeaderStats ? (
                <span className="composer-device-list-counts">
                  在线：<strong>{summary.onlineCount}</strong> / 总计：<strong>{summary.totalCount}</strong>
                </span>
              ) : null}
            </div>
            {showHeaderStats ? (
              <div className="composer-device-list-header-right">
                <span className="composer-device-list-updated">
                  更新时间：{summary.formattedUpdatedAt}
                </span>
                <button
                  type="button"
                  className="devices-btn composer-device-list-refresh-btn"
                  onClick={() => void summary.refresh?.()}
                >
                  刷新
                </button>
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="cocoder-add-close composer-device-list-close"
            onClick={handleClose}
            aria-label="关闭"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="composer-device-list-body-wrap">
          <div className="composer-device-list-body">
            <DeviceManagementPanel
              coreApi={coreApi}
              runtimeUp={runtimeUp}
              timeZone={resolvedTimeZone}
              localDeviceId={localDeviceId}
              onRefreshRuntimeInfo={onRefreshRuntimeInfo}
              onGoToExecutorTab={handleGoToExecutorTab}
              renameDevice={renameDevice}
              pollIntervalMs={pollIntervalMs}
              hideNote
              hideToolbar
              onSummaryChange={setSummary}
            />
          </div>

          {typeof onOpenInSettings === "function" ? (
            <div className="composer-device-list-float-bar">
              <button
                type="button"
                className="composer-device-list-settings-pill"
                onClick={handleOpenInSettings}
              >
                <Settings size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>在设置中打开</span>
              </button>
            </div>
          ) : null}
        </div>
      </section>
    </div>,
    document.body,
  );
}
