import React, { useCallback, useState } from "react";
import DeviceManagementView from "../flops-chat-ui/DeviceManagementView.jsx";
import { useTopBarWidgets } from "../flops-chat-ui";
import { fetchDesktopApi } from "../lib/clientCompat.js";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { formatUserDateTime } from "../utils/userTime.js";
import "./DeviceManagementPanel.css";
import { peekUserInfo, requestUserInfo } from "../flowtaskCoreInit.js";

const REFRESH_INTERVAL_MS = 5000;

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
  if (payload && typeof payload === "object" && payload.shared === true) {
    return {
      device_name: String(payload.device_name ?? ""),
      personal_device_name: String(payload.personal_device_name ?? ""),
      owner_device_name: String(payload.owner_device_name ?? ""),
    };
  }
  return String(payload?.device_name || nextName);
}

/**
 * 桌面端 设置 →「设备管理」标签页：
 * 复用 flops-chat-ui 共享的 DeviceManagementView，与 Web 端保持一致的外观与交互；
 * 本组件只负责适配 Desktop 的 coreApi / fetchDesktopApi / useEscClaim / 时区格式化。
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
  hideNote = false,
  hideToolbar = false,
  onSummaryChange,
  searchQuery = "",
  selectedDeviceId = "",
  cardIdPrefix = "",
  onVisibleDevicesChange,
}) {
  const [shareModalOpen, setShareModalOpen] = useState(false);
  useEscClaim(shareModalOpen);
  const topBarWidgets = useTopBarWidgets();

  const shareSupported =
    typeof coreApi?.localExecutorShares === "function" &&
    typeof coreApi?.localExecutorShareGrant === "function" &&
    typeof coreApi?.localExecutorShareRevoke === "function";

  const loadDevices = useCallback(async () => {
    if (!coreApi?.localExecutorDevices) return [];
    const res = await coreApi.localExecutorDevices();
    return Array.isArray(res?.devices) ? res.devices : [];
  }, [coreApi]);

  const handleRenameDevice = useCallback(
    async (deviceId, nextName) => {
      const saved = await renameDevice(deviceId, nextName);
      if (localDeviceId && deviceId === localDeviceId) {
        void onRefreshRuntimeInfo?.();
      }
      return saved;
    },
    [localDeviceId, onRefreshRuntimeInfo, renameDevice],
  );

  const listShares = useCallback(
    async (deviceId) => {
      if (!coreApi?.localExecutorShares) return [];
      const res = await coreApi.localExecutorShares({ deviceId });
      return Array.isArray(res?.grantees) ? res.grantees : [];
    },
    [coreApi],
  );

  const grantShare = useCallback(
    async (deviceId, userId) => {
      const res = await coreApi.localExecutorShareGrant({ deviceId, userId });
      return res?.grantee && typeof res.grantee === "object" ? res.grantee : undefined;
    },
    [coreApi],
  );

  const revokeShare = useCallback(
    async (deviceId, userId) => {
      await coreApi.localExecutorShareRevoke({ deviceId, userId });
    },
    [coreApi],
  );

  const formatTime = useCallback(
    (raw) => {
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
    },
    [timeZone],
  );

  return (
    <DeviceManagementView
      loadDevices={loadDevices}
      peekUserInfo={peekUserInfo}
      requestUserInfo={requestUserInfo}
      renameDevice={handleRenameDevice}
      listShares={shareSupported ? listShares : undefined}
      grantShare={shareSupported ? grantShare : undefined}
      revokeShare={shareSupported ? revokeShare : undefined}
      shareSupported={shareSupported}
      formatTime={formatTime}
      pollIntervalMs={pollIntervalMs}
      onShareModalOpenChange={setShareModalOpen}
      disabled={runtimeUp === false}
      disabledMessage="本机 Core 当前未运行，暂无法读取设备列表。启动 Core 后将自动刷新。"
      disabledActionLabel={typeof onGoToExecutorTab === "function" ? "前往 Executor" : ""}
      onDisabledAction={onGoToExecutorTab}
      hideNote={hideNote}
      hideToolbar={hideToolbar}
      onSummaryChange={onSummaryChange}
      searchQuery={searchQuery}
      selectedDeviceId={selectedDeviceId}
      cardIdPrefix={cardIdPrefix}
      onVisibleDevicesChange={onVisibleDevicesChange}
      isPerformanceWidgetActive={topBarWidgets?.isPerformanceWidgetEnabled}
      onTogglePerformanceWidget={topBarWidgets?.togglePerformanceWidget}
      embedded
    />
  );
}
