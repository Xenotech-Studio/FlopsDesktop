import React, { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Search, Settings, X } from "lucide-react";
import DeviceManagementPanel from "./DeviceManagementPanel.jsx";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { getUserTimeZone, subscribeUserTimeZone } from "../utils/timeZoneState.js";
import {
  deviceItemKey,
  getCardFocusableElements,
  hasOtherVisibleModal,
  isImeShortcutEvent,
  isRestorableFocusTarget,
  resolveCardTabTarget,
  resolveDeviceSearchHighlightIndex,
  resolveHighlightedCardElement,
  shouldFocusQuickDeviceListSearch,
  shouldToggleCloseQuickDeviceListModal,
  stepDeviceSearchHighlightIndex,
} from "../utils/quickDeviceListShortcut.mjs";
import {
  clearShortcutFocusCue,
  focusAndTriggerShortcutCue,
} from "../lib/shortcutFocusCue.mjs";
import "../cocoder-ui-core/components/cocoder-desktop.css";
import "./shortcut-focus-cue.css";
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
  const searchBoxRef = useRef(null);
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
  const visibleDevicesRef = useRef([]);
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
  const queryPendingSync = prevQueryRef.current !== trimmedQuery;

  const selectedDevice = useMemo(
    () =>
      !queryPendingSync && highlightIndex >= 0 && highlightIndex < visibleDevices.length
        ? visibleDevices[highlightIndex]
        : null,
    [queryPendingSync, highlightIndex, visibleDevices],
  );
  const selectedDeviceKey = selectedDevice ? deviceItemKey(selectedDevice) : "";
  visibleDevicesRef.current = visibleDevices;
  if (!queryPendingSync) {
    highlightIndexRef.current = highlightIndex;
    highlightKeyRef.current = selectedDeviceKey;
  }

  const setHighlightSync = useCallback((nextIdx, list = visibleDevicesRef.current) => {
    const safeIdx = nextIdx >= 0 && nextIdx < list.length ? nextIdx : -1;
    highlightIndexRef.current = safeIdx;
    highlightKeyRef.current = safeIdx >= 0 ? deviceItemKey(list[safeIdx]) : "";
    setHighlightIndex(safeIdx);
  }, []);

  // 打开时记录原焦点、清空旧搜索词并自动聚焦搜索框；关闭时清状态并按需归还焦点
  useEffect(() => {
    if (!open) {
      clearShortcutFocusCue(searchBoxRef.current);
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = false;
      setSummary(null);
      setSearchQuery("");
      setVisibleDevices([]);
      visibleDevicesRef.current = [];
      highlightIndexRef.current = -1;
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
    highlightIndexRef.current = -1;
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

      // 快捷设备列表自身最上层打开时，Command+F / Control+F 聚焦本列表顶部搜索框并保留搜索词，
      // 阻止事件落到底层全局侧边栏搜索或浏览器原生查找。
      if (
        shouldFocusQuickDeviceListSearch(e, {
          platform: platformRef.current,
          open: true,
          searchAvailable: Boolean(searchInputRef.current && searchInputRef.current.isConnected),
          composing: imeComposingRef.current,
          compositionEndedAt: imeCompositionEndedAtRef.current,
          hasNestedModal: hasOtherVisibleModal(modalSectionRef.current),
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        })
      ) {
        e.preventDefault();
        e.stopPropagation();
        focusAndTriggerShortcutCue(searchInputRef.current, searchBoxRef.current);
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
      clearShortcutFocusCue(searchBoxRef.current);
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

  // 可见设备列表更新时立即同步校准高亮索引，避免过滤/刷新与快速按键之间出现错卡
  const handleVisibleDevicesChange = useCallback(
    (nextDevices) => {
      const list = Array.isArray(nextDevices) ? nextDevices : [];
      visibleDevicesRef.current = list;
      setVisibleDevices(list);
      const queryChanged = prevQueryRef.current !== trimmedQuery;
      prevQueryRef.current = trimmedQuery;
      const nextIdx = resolveDeviceSearchHighlightIndex({
        searching,
        items: list,
        prevIndex: highlightIndexRef.current,
        prevKey: highlightKeyRef.current,
        queryChanged,
      });
      setHighlightSync(nextIdx, list);
    },
    [searching, trimmedQuery, setHighlightSync],
  );

  // 搜索词变化时也校准高亮索引（兜底同列表引用或空列表场景）
  useEffect(() => {
    if (!open) return;
    const list = visibleDevicesRef.current;
    const queryChanged = prevQueryRef.current !== trimmedQuery;
    prevQueryRef.current = trimmedQuery;
    const nextIdx = resolveDeviceSearchHighlightIndex({
      searching,
      items: list,
      prevIndex: highlightIndexRef.current,
      prevKey: highlightKeyRef.current,
      queryChanged,
    });
    setHighlightSync(nextIdx, list);
  }, [open, searching, trimmedQuery, setHighlightSync]);

  // 将当前键盘高亮的设备卡滚入可视区域（避开底部悬浮设置胶囊遮挡）
  const scrollCardElementIntoView = useCallback((card) => {
    const body = modalBodyRef.current;
    if (!body || !card) return;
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

  const scrollCardIntoView = useCallback(
    (idx, key = "") => {
      if (idx < 0 && !key) return;
      const card = resolveHighlightedCardElement(modalBodyRef.current, { index: idx, key });
      if (card) scrollCardElementIntoView(card);
    },
    [scrollCardElementIntoView],
  );

  useEffect(() => {
    if (!open || highlightIndex < 0) return;
    const raf = requestAnimationFrame(() => scrollCardIntoView(highlightIndex, highlightKeyRef.current));
    return () => cancelAnimationFrame(raf);
  }, [open, highlightIndex, scrollCardIntoView]);

  // 鼠标点击或原生焦点落入某张设备卡时同步高亮索引，保持视觉高亮与真实焦点一致
  const handleBodyFocusCapture = useCallback(
    (e) => {
      if (!open || hasOtherVisibleModal(modalSectionRef.current)) return;
      const card = e.target?.closest?.(".device-card");
      if (!card) return;
      const cardKey = card.getAttribute("data-device-key") || card.getAttribute("data-device-id") || "";
      const list = visibleDevicesRef.current;
      let idx = cardKey ? list.findIndex((item) => deviceItemKey(item) === cardKey) : -1;
      if (idx < 0 && modalBodyRef.current) {
        const cards = Array.from(modalBodyRef.current.querySelectorAll(".device-card"));
        idx = cards.indexOf(card);
      }
      if (idx >= 0 && idx !== highlightIndexRef.current) {
        setHighlightSync(idx, list);
      }
    },
    [open, setHighlightSync],
  );

  // 回车打开高亮设备卡：展开详情折叠并聚焦其触发摘要，零副作用且兼容自有/共享与在线/离线设备
  const openHighlightedCard = useCallback(
    (idx, key = "") => {
      if (idx < 0 && !key) return false;
      const card = resolveHighlightedCardElement(modalBodyRef.current, { index: idx, key });
      if (!card) return false;
      scrollCardElementIntoView(card);
      const firstDetails = card.querySelector("details.device-fold");
      if (firstDetails) {
        firstDetails.open = true;
        const summaryEl = firstDetails.querySelector("summary.device-fold-summary");
        if (summaryEl && typeof summaryEl.focus === "function") {
          summaryEl.focus({ preventScroll: true });
          return true;
        }
      }
      const focusables = getCardFocusableElements(card);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
        return true;
      }
      return false;
    },
    [scrollCardElementIntoView],
  );

  const handleModalKeyDown = useCallback(
    (e) => {
      if (!open) return;
      // 嵌套共享/授权弹窗打开时不接管任何键盘事件
      if (hasOtherVisibleModal(modalSectionRef.current)) {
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
      const inSearchControls = Boolean(target?.closest?.(".composer-device-list-search-row"));
      const targetCard = target?.closest?.(".device-card") || null;

      // 不抢夺卡片内联改名输入框或其他输入控件的按键
      if (
        !inSearchInput &&
        target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])')
      ) {
        return;
      }

      if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // 存在高亮设备卡时：
        // - 从搜索框按 Tab / Shift+Tab 进入当前高亮卡的首/末个可聚焦控件（而非误入第一张卡）
        // - 已在当前高亮卡内按 Tab / Shift+Tab 在该卡内部可聚焦控件之间正/反向循环
        // - 高亮卡无可聚焦控件时阻止误跳到第一张卡，安全保留焦点
        const activeIdx = highlightIndexRef.current;
        const activeKey = highlightKeyRef.current;
        if (activeIdx >= 0 || activeKey) {
          const activeCard = resolveHighlightedCardElement(modalBodyRef.current, {
            index: activeIdx,
            key: activeKey,
          });
          if (activeCard && (inSearchControls || targetCard === activeCard || target === modalSectionRef.current)) {
            e.preventDefault();
            scrollCardElementIntoView(activeCard);
            const focusables = getCardFocusableElements(activeCard);
            const currentFocus =
              typeof document !== "undefined" && activeCard.contains(document.activeElement)
                ? document.activeElement
                : activeCard.contains(target)
                  ? target
                  : null;
            const nextEl = resolveCardTabTarget({
              cardFocusables: focusables,
              activeElement: currentFocus,
              shiftKey: e.shiftKey,
            });
            if (nextEl) {
              nextEl.focus({ preventScroll: true });
            } else if (searchInputRef.current && searchInputRef.current.isConnected) {
              searchInputRef.current.focus({ preventScroll: true });
            }
            return;
          }
        }
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        const list = visibleDevicesRef.current;
        if (list.length === 0) return;
        // 焦点在搜索框、设备卡片内或弹窗容器上时接管上下切换；焦点在顶栏/底栏独立按钮时不抢占
        if (!inSearchControls && !targetCard && target !== modalSectionRef.current) return;
        e.preventDefault();
        const nextIdx = stepDeviceSearchHighlightIndex({
          key: e.key,
          searching,
          items: list,
          highlightIndex: highlightIndexRef.current,
        });
        setHighlightSync(nextIdx, list);
        if (nextIdx >= 0) {
          scrollCardIntoView(nextIdx, highlightKeyRef.current);
        }
        // 焦点若原本在旧卡片控件内，上下切换高亮后将 DOM 焦点同步回带 aria-activedescendant 的搜索框，
        // 保持真实焦点、虚拟选中与后续 Tab/Enter/输入行为完全一致
        if (!inSearchInput && searchInputRef.current && searchInputRef.current.isConnected) {
          searchInputRef.current.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        // 仅当焦点在搜索框内时回车打开高亮卡片，避免抢夺按钮/摘要/改名框原生 Enter
        if (!inSearchInput) return;
        const list = visibleDevicesRef.current;
        if (list.length === 0) return;
        const currentIdx = highlightIndexRef.current;
        const targetIdx = currentIdx >= 0 && currentIdx < list.length ? currentIdx : 0;
        if (targetIdx !== currentIdx) {
          setHighlightSync(targetIdx, list);
        }
        e.preventDefault();
        openHighlightedCard(targetIdx, highlightKeyRef.current);
      }
    },
    [
      open,
      searching,
      setHighlightSync,
      scrollCardElementIntoView,
      scrollCardIntoView,
      openHighlightedCard,
    ],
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
            <label ref={searchBoxRef} className="composer-device-list-search-box">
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
                onChange={(e) => {
                  const nextVal = e.target.value;
                  const nextTrimmed = nextVal.trim();
                  if (nextTrimmed !== prevQueryRef.current) {
                    const nextIdx = nextTrimmed ? 0 : -1;
                    // 立即校准同步索引并清空旧卡片 key，防止过滤瞬间快速按 Tab/Enter 命中旧卡片
                    highlightKeyRef.current = "";
                    highlightIndexRef.current = nextIdx;
                    setHighlightIndex(nextIdx);
                  }
                  setSearchQuery(nextVal);
                }}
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
                    highlightKeyRef.current = "";
                    highlightIndexRef.current = -1;
                    setHighlightIndex(-1);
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
          <div
            className="composer-device-list-body"
            ref={modalBodyRef}
            onFocusCapture={handleBodyFocusCapture}
          >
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
              onVisibleDevicesChange={handleVisibleDevicesChange}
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
