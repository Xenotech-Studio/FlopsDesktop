import React, { useCallback, useEffect, useState } from "react";
import BackgroundTasksPill from "../flops-chat-ui/BackgroundTasksPill.jsx";
import ExecutorTaskDetailModal from "./ExecutorTaskDetailModal.jsx";
import ComposerDeviceListModal from "./ComposerDeviceListModal.jsx";

export default function ComposerExecutorPill({
  runtimeUp = true,
  localDeviceId = "",
  onRefreshRuntimeInfo,
  onOpenDeviceSettings,
  onOpenExecutorSettings,
  renameDevice,
  deviceModalPollIntervalMs,
  ...props
}) {
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);

  // 非激活面板不保留跨 tab 泄漏弹窗
  useEffect(() => {
    if (props.active === false) {
      setDeviceModalOpen(false);
    }
  }, [props.active]);

  const handleOpenDeviceList = useCallback(() => {
    setDeviceModalOpen(true);
  }, []);

  const handleCloseDeviceModal = useCallback(() => {
    setDeviceModalOpen(false);
  }, []);

  return (
    <>
      <BackgroundTasksPill
        {...props}
        DetailModal={ExecutorTaskDetailModal}
        onOpenDeviceList={handleOpenDeviceList}
      />
      <ComposerDeviceListModal
        open={deviceModalOpen}
        onClose={handleCloseDeviceModal}
        onOpenInSettings={onOpenDeviceSettings}
        onOpenExecutorSettings={onOpenExecutorSettings}
        coreApi={props.coreApi}
        runtimeUp={runtimeUp}
        localDeviceId={localDeviceId}
        onRefreshRuntimeInfo={onRefreshRuntimeInfo}
        renameDevice={renameDevice}
        pollIntervalMs={deviceModalPollIntervalMs}
      />
    </>
  );
}
