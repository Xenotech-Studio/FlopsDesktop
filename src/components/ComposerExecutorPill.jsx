import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TaskStatusCapsules } from "./ConversationStatusCapsules.jsx";
import BackgroundTasksPill from "../flops-chat-ui/BackgroundTasksPill.jsx";
import ExecutorTaskDetailModal from "./ExecutorTaskDetailModal.jsx";
import ComposerDeviceListModal from "./ComposerDeviceListModal.jsx";
import { hasVisibleAriaModal, isEscClaimActive } from "../lib/escClaimRegistry.js";
import { shouldTriggerQuickDeviceListShortcut } from "../utils/quickDeviceListShortcut.mjs";

const SHORTCUT_ANCHOR_STYLE = {
  position: "absolute",
  width: 0,
  height: 0,
  overflow: "hidden",
  pointerEvents: "none",
};

export default function ComposerExecutorPill({
  runtimeUp = true,
  localDeviceId = "",
  onRefreshRuntimeInfo,
  onOpenDeviceSettings,
  onOpenExecutorSettings,
  renameDevice,
  deviceModalPollIntervalMs,
  statusCapsuleTarget,
  statusCapsulesVisible,
  onOpenSubagentView,
  ...props
}) {
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);
  const [closePopoverSignal, setClosePopoverSignal] = useState(0);
  const shortcutAnchorRef = useRef(null);
  const deviceModalOpenRef = useRef(deviceModalOpen);
  deviceModalOpenRef.current = deviceModalOpen;

  // 非激活面板不保留跨 tab 泄漏弹窗
  useEffect(() => {
    if (props.active === false) {
      setDeviceModalOpen(false);
    }
  }, [props.active]);

  const handleOpenDeviceList = useCallback(() => {
    setClosePopoverSignal((n) => n + 1);
    setDeviceModalOpen(true);
  }, []);

  const handleCloseDeviceModal = useCallback(() => {
    setDeviceModalOpen(false);
  }, []);

  const getFallbackFocusTarget = useCallback(() => {
    const composerWrap = shortcutAnchorRef.current?.closest?.(".chat-composer-wrap");
    if (!composerWrap) return null;
    return (
      composerWrap.querySelector(
        '.composer-field[contenteditable="true"], [contenteditable="true"], textarea:not(:disabled), input:not([type="hidden"]):not([type="file"]):not(:disabled)',
      ) || null
    );
  }, []);

  // Command+E (macOS) / Control+E (Windows/Linux) 复用同一入口打开快捷设备列表：
  // 挂在 bubble 阶段让聚焦中的代码编辑器/弹窗/自定义快捷键优先消费；
  // 同时避开代码编辑器、终端、浏览器、文档工作区、侧边栏、其他输入框、IME 与任何打开的浮层/弹窗。
  useEffect(() => {
    if (props.active === false || typeof window === "undefined") return undefined;
    let composing = false;
    let compositionEndedAt = 0;
    const onCompositionStart = () => {
      composing = true;
    };
    const onCompositionEnd = () => {
      composing = false;
      compositionEndedAt = Date.now();
    };
    const onBlur = () => {
      composing = false;
    };
    const onKeyDown = (e) => {
      const hostEl = shortcutAnchorRef.current?.parentElement || null;
      const shouldOpen = shouldTriggerQuickDeviceListShortcut(e, {
        platform: props.coreApi?.platform,
        composing,
        compositionEndedAt,
        active: props.active !== false,
        modalOpen: deviceModalOpenRef.current,
        hostEl,
        isBlockedOverlay: () => isEscClaimActive() || hasVisibleAriaModal(),
        activeElement: typeof document !== "undefined" ? document.activeElement : null,
      });
      if (!shouldOpen) return;
      e.preventDefault();
      e.stopPropagation();
      handleOpenDeviceList();
    };
    window.addEventListener("compositionstart", onCompositionStart, true);
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [props.active, props.coreApi?.platform, handleOpenDeviceList]);

  return (
    <>
      <span ref={shortcutAnchorRef} style={SHORTCUT_ANCHOR_STYLE} aria-hidden="true" />
      <BackgroundTasksPill
        {...props}
        DetailModal={ExecutorTaskDetailModal}
        renderStatusTasks={statusCapsuleTarget ? (entries, openTask) => createPortal(
          <TaskStatusCapsules
            entries={entries}
            visible={statusCapsulesVisible}
            openTask={openTask}
            onOpenSubagentView={onOpenSubagentView}
          />,
          statusCapsuleTarget,
  statusCapsulesVisible,
        ) : undefined}
        onOpenDeviceList={handleOpenDeviceList}
        closePopoverSignal={closePopoverSignal}
      />
      <ComposerDeviceListModal
        open={deviceModalOpen}
        onClose={handleCloseDeviceModal}
        getFallbackFocusTarget={getFallbackFocusTarget}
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
