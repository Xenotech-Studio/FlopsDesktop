import React, { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Search, Settings, X } from "lucide-react";
import DeviceManagementPanel from "./DeviceManagementPanel.jsx";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { getUserTimeZone, subscribeUserTimeZone } from "../utils/timeZoneState.js";
import {
  deviceItemKey,
  hasOtherVisibleModal,
  isImeShortcutEvent,
  isRestorableFocusTarget,
  resolveDeviceSearchHighlightIndex,
  shouldToggleCloseQuickDeviceListModal,
  stepDeviceSearchHighlightIndex,
} from "../utils/quickDeviceListShortcut.mjs";
import "../cocoder-ui-core/components/cocoder-desktop.css";
import "./ComposerDeviceListModal.css";

/**
 * 桌面端 composer 右下角「查看设备列表」快捷弹窗：
 * - 外壳复用 Cocoder「添加工作区」弹窗样式（cocoder-add-backdrop / cocoder-add-modal / header / close）
 * - 顶部常驻设备搜索框：大小写不敏感实时筛选可见设备名与设备 ID，不额外发请求，重开清词并自动聚焦
 * - 正文直接复用设置页的 DeviceManagementPanel（快捷变体：隐藏顶部说明框，将在线/总计与更新时间/刷新合入顶栏）
 * - 支持键盘上下选择设备卡、回车展开并聚焦卡片详情、Esc / 点击外侧关闭，不抢夺内联改名与共享弹窗快捷键
 * - 固定最小/最大高度，内容超出滚动；底部中央常驻悬浮胶囊「在设置中打开」直达设置页设备列表
 */
export default function ComposerDeviceListModal({
  open = false,
  onClose,
  getFallbackFocusTarget,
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
  const cardIdPrefix = useId();
  const [summary, setSummary] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleDevices, setVisibleDevices] = useState([]);
  const [highlightIndex, setHighlightIndex] = useState(-1);

  const modalSectionRef = useRef(null);
  const searchInputRef = useRef(null);
  const modalBodyRef = useRef(null);
  const wasOpenRef = useRef(false);
  const prevFocusRef = useRef(null);
  const skipFocusRestoreRef = useRef(false);
  const getFallbackFocusTargetRef = useRef(getFallbackFocusTarget);
  getFallbackFocusTargetRef.current = getFallbackFocusTarget;
  const platformRef = useRef(coreApi?.platform);
  platformRef.current = coreApi?.platform;
  const prevQueryRef = useRef("");
  const highlightIndexRef = useRef(-1);
  const highlightKeyRef = useRef("");
  const imeComposingRef = useRef(false);
  const imeCompositionEndedAtRef = useRef(0);

  const userTimeZone = useSyncExternalStore(
    subscribeUserTimeZone,
    getUserTimeZone,
    getUserTimeZone,
  );
  const resolvedTimeZone = timeZone || userTimeZone;

  useEscClaim(open);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const trimmedQuery = searchQuery.trim();
  const searching = Boolean(trimmedQuery);

  const selectedDevice = useMemo(
    () => (highlightIndex >= 0 && highlightIndex < visibleDevices.length ? visibleDevices[highlightIndex] : null),
    [highlightIndex, visibleDevices],
  );
  const selectedDeviceKey = selectedDevice ? deviceItemKey(selectedDevice) : "";
  highlightIndexRef.current = highlightIndex;
  highlightKeyRef.current = selectedDeviceKey;

  // 打开时记录原焦点、清空旧搜索词并自动聚焦搜索框；关闭时清状态并按需归还焦点
  useEffect(() => {
    if (!open) {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = false;
      setSummary(null);
      setSearchQuery("");
      setVisibleDevices([]);
      setHighlightIndex(-1);
      prevQueryRef.current = "";
      highlightKeyRef.current = "";
      imeComposingRef.current = false;
      imeCompositionEndedAtRef.current = 0;

      const prevEl = prevFocusRef.current;
      prevFocusRef.current = null;
      const skipRestore = skipFocusRestoreRef.current;
      skipFocusRestoreRef.current = false;
      if (wasOpen && !skipRestore) {
        const targetEl = isRestorableFocusTarget(prevEl)
          ? prevEl
          : (() => {
              const fallback = getFallbackFocusTargetRef.current?.();
              return isRestorableFocusTarget(fallback) ? fallback : null;
            })();
        if (targetEl) {
          targetEl.focus({ preventScroll: true });
        }
      }
      return undefined;
    }

    wasOpenRef.current = true;
    skipFocusRestoreRef.current = false;
    prevFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
    setSearchQuery("");
    setHighlightIndex(-1);
    prevQueryRef.current = "";
    highlightKeyRef.current = "";

    const inputNow = searchInputRef.current;
    if (inputNow && inputNow.isConnected) {
      inputNow.focus({ preventScroll: true });
    }
    const focusTimer = requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (input && input.isConnected && document.activeElement !== input) {
        input.focus({ preventScroll: true });
      }
    });

    const onCompositionStart = () => {
      imeComposingRef.current = true;
    };
    const onCompositionEnd = () => {
      imeComposingRef.current = false;
      imeCompositionEndedAtRef.current = Date.now();
    };
    const onWindowBlur = () => {
      imeComposingRef.current = false;
    };

    const onKeyDown = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (
          isImeShortcutEvent(e, {
            composing: imeComposingRef.current,
            compositionEndedAt: imeCompositionEndedAtRef.current,
          })
        ) {
          return;
        }
        e.preventDefault();
        onCloseRef.current?.();
        return;
      }

      // 快捷设备列表自身打开时，再次按 Command+E / Control+E 作为开关直接关闭（无论搜索框是否聚焦）；
      // 嵌套共享/授权弹窗、IME 组合态、编辑器与浏览器保持各自快捷键优先。
      if (
        shouldToggleCloseQuickDeviceListModal(e, {
          platform: platformRef.current,
          open: true,
          composing: imeComposingRef.current,
          compositionEndedAt: imeCompositionEndedAtRef.current,
          hasNestedModal: hasOtherVisibleModal(modalSectionRef.current),
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        })
      ) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current?.();
      }
    };
    window.addEventListener("compositionstart", onCompositionStart, true);
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(focusTimer);
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // 当 Core 从 disabled 恢复时，若弹窗仍打开且焦点不在弹窗内，补一次搜索框聚焦
  const isDisabled = Boolean(summary?.disabled);
  useEffect(() => {
    if (!open || isDisabled) return;
    const input = searchInputRef.current;
    if (!input || !input.isConnected) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (!active || active === document.body || !active.closest?.(".composer-device-list-modal")) {
      input.focus({ preventScroll: true });
    }
  }, [open, isDisabled]);

  // 搜索词或可见设备列表变化时校准高亮索引：搜索态默认高亮第 1 条，后台刷新尽量保留原设备高亮
  useEffect(() => {
    if (!open) return;
    const queryChanged = prevQueryRef.current !== trimmedQuery;
    prevQueryRef.current = trimmedQuery;
    setHighlightIndex((prev) =>
      resolveDeviceSearchHighlightIndex({
        searching,
        items: visibleDevices,
        prevIndex: prev,
        prevKey: highlightKeyRef.current,
        queryChanged,
      }),
    );
  }, [open, searching, trimmedQuery, visibleDevices]);

  // 将当前键盘高亮的设备卡滚入可视区域（避开底部悬浮设置胶囊遮挡）
  const scrollCardIntoView = useCallback((idx) => {
    if (idx < 0) return;
    const body = modalBodyRef.current;
    if (!body) return;
    const cards = body.querySelectorAll(".device-card");
    const card = cards[idx];
    if (!card) return;
    if (typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ block: "nearest" });
    }
    const bodyRect = body.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const bottomClearance = 68;
    const visibleBottom = bodyRect.bottom - bottomClearance;
    if (cardRect.bottom > visibleBottom) {
      body.scrollTop += cardRect.bottom - visibleBottom + 8;
    } else if (cardRect.top < bodyRect.top) {
      body.scrollTop -= bodyRect.top - cardRect.top + 8;
    }
  }, []);

  useEffect(() => {
    if (!open || highlightIndex < 0) return;
    const raf = requestAnimationFrame(() => scrollCardIntoView(highlightIndex));
    return () => cancelAnimationFrame(raf);
  }, [open, highlightIndex, scrollCardIntoView]);

  // 回车打开高亮设备卡：展开详情折叠并聚焦其触发摘要，零副作用且兼容自有/共享与在线/离线设备
  const openHighlightedCard = useCallback(
    (idx) => {
      if (idx < 0) return false;
      const body = modalBodyRef.current;
      if (!body) return false;
      const cards = body.querySelectorAll(".device-card");
      const card = cards[idx];
      if (!card) return false;
      scrollCardIntoView(idx);
      const firstDetails = card.querySelector("details.device-fold");
      if (firstDetails) {
        firstDetails.open = true;
        const summaryEl = firstDetails.querySelector("summary.device-fold-summary");
        if (summaryEl && typeof summaryEl.focus === "function") {
          summaryEl.focus({ preventScroll: true });
          return true;
        }
      }
      const fallbackAction = card.querySelector(
        "button:not(:disabled), summary, [tabindex]:not([tabindex='-1'])",
      );
      if (fallbackAction && typeof fallbackAction.focus === "function") {
        fallbackAction.focus({ preventScroll: true });
        return true;
      }
      return false;
    },
    [scrollCardIntoView],
  );

  const handleModalKeyDown = useCallback(
    (e) => {
      if (!open) return;
      // 嵌套共享弹窗打开时不接管任何键盘事件
      if (typeof document !== "undefined" && document.querySelector(".device-share-modal-backdrop")) {
        return;
      }
      if (
        isImeShortcutEvent(e, {
          composing: imeComposingRef.current,
          compositionEndedAt: imeCompositionEndedAtRef.current,
        })
      ) {
        return;
      }

      const target = e.target;
      const inSearchInput = target === searchInputRef.current;
      // 不抢夺卡片内联改名输入框或其他输入控件的按键
      if (
        !inSearchInput &&
        target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])')
      ) {
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        if (visibleDevices.length === 0) return;
        // 仅在搜索框内或非原生按钮/折叠摘要焦点下接管上下键，避免破坏原生控件操作
        if (!inSearchInput && target?.closest?.("button,summary,a[href]")) return;
        e.preventDefault();
        const nextIdx = stepDeviceSearchHighlightIndex({
          key: e.key,
          searching,
          items: visibleDevices,
          highlightIndex: highlightIndexRef.current,
        });
        highlightIndexRef.current = nextIdx;
        setHighlightIndex(nextIdx);
        if (nextIdx < 0 && searchInputRef.current) {
          searchInputRef.current.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        // 仅当焦点在搜索框内时回车打开高亮卡片，避免抢夺按钮/摘要/改名框原生 Enter
        if (!inSearchInput) return;
        if (visibleDevices.length === 0) return;
        const currentIdx = highlightIndexRef.current;
        const targetIdx = currentIdx >= 0 ? currentIdx : 0;
        if (targetIdx !== currentIdx) {
          highlightIndexRef.current = targetIdx;
          setHighlightIndex(targetIdx);
        }
        e.preventDefault();
        openHighlightedCard(targetIdx);
      }
    },
    [open, visibleDevices, searching, highlightIndex, openHighlightedCard],
  );

  if (!open || typeof document === "undefined") return null;

  const handleClose = () => onCloseRef.current?.();
  const handleOpenInSettings = () => {
    skipFocusRestoreRef.current = true;
    onCloseRef.current?.();
    onOpenInSettings?.();
  };
  const handleGoToExecutorTab =
    typeof onOpenExecutorSettings === "function"
      ? () => {
          skipFocusRestoreRef.current = true;
          onCloseRef.current?.();
          onOpenExecutorSettings();
        }
      : undefined;

  const showHeaderStats = Boolean(summary && !summary.disabled);
  const showSearchRow = !summary?.disabled;
  const activeDescendantId =
    highlightIndex >= 0 && highlightIndex < visibleDevices.length
      ? `${cardIdPrefix}-${highlightIndex}`
      : undefined;

  return createPortal(
    <div
      className="cocoder-add-backdrop composer-device-list-backdrop"
      role="presentation"
      {...backdropDismiss(handleClose)}
    >
      <section
        ref={modalSectionRef}
        className="cocoder-add-modal composer-device-list-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleModalKeyDown}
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

        {showSearchRow ? (
          <div className="composer-device-list-search-row">
            <label className="composer-device-list-search-box">
              <Search
                size={14}
                strokeWidth={2}
                className="composer-device-list-search-icon"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                className="composer-device-list-search-input"
                value={searchQuery}
                placeholder="搜索设备名称或 ID..."
                aria-label="搜索设备"
                aria-activedescendant={activeDescendantId}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setSearchQuery(e.target.value)}
                onCompositionStart={() => {
                  imeComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  imeComposingRef.current = false;
                  imeCompositionEndedAtRef.current = Date.now();
                }}
              />
              {searching && summary && !summary.loading ? (
                <span className="composer-device-list-search-count" aria-live="polite">
                  {visibleDevices.length} / {summary.totalCount}
                </span>
              ) : null}
              {searchQuery ? (
                <button
                  type="button"
                  className="composer-device-list-search-clear"
                  aria-label="清空搜索"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              ) : null}
            </label>
          </div>
        ) : null}

        <div className="composer-device-list-body-wrap">
          <div className="composer-device-list-body" ref={modalBodyRef}>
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
              searchQuery={searchQuery}
              selectedDeviceId={selectedDeviceKey}
              cardIdPrefix={cardIdPrefix}
              onVisibleDevicesChange={setVisibleDevices}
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
