import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatAgentDisplayLabel } from "../utils/agentDisplay.js";
import AgentPicker from "./AgentPicker.jsx";
import ModelPicker from "./ModelPicker.jsx";
import ChatConversationPanel from "./ChatConversationPanel.jsx";
import AppStreamMirror from "./AppStreamMirror.jsx";
import PendingImageAttachmentsRow from "./PendingImageAttachmentsRow.jsx";
import { useComposerStackedLayout } from "../utils/useComposerStackedLayout.js";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";

export default function ChatTab({
  session,
  coreApi,
  historyDropdownOpen,
  setHistoryDropdownOpen,
  historyDropdownRef,
  historyList,
  conversationList,
  conversationId,
  persistedOpenConversations,
  selectConversation,
  openOrSelectConversation,
  closeConversationTab,
  handleDeleteConversation,
  handleStartConversation,
  tabContextMenu,
  setTabContextMenu,
  tabContextMenuRef,
  pendingAttachments,
  handleRemoveAttachment,
  attachmentInputRef,
  handleAttachmentSelected,
  messageInput,
  setMessageInput,
  canSend,
  loading,
  handleSendMessage,
  handleStopCurrentRun,
  handleRegenerate,
  messages,
  streamStatus,
  currentAssistantBlocks,
  streamingText,
  toolCardViewMode,
  setToolCardViewMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  handleSafetyDecision,
  submittingSafetyReviewId,
  chatBottomRef,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  selectedModel,
  selectedModelLabel,
  effectiveModelOptions,
  modelPriceReference,
  showModelPriceInDropdown,
  handleSelectModel,
  streamingFromEmptyLayout,
  updateConversationMeta,
  onPanelError,
  panelStreamingById,
  onPanelStreamingChange,
  showTokenUsageInChat,
  usageCurrencyDisplay,
  onOpenAgentMemorySettings,
  welcomeComposerFocusTick = 0,
  welcomeEntranceSkipToken = 0,
  agentMenuRef,
  agentMenuOpen,
  setAgentMenuOpen,
  agentPickerOptions,
  draftAgentId,
  draftComposerAgentLabel,
  handleSelectAgent,
  handleCycleDraftAgent,
  agentIdsLength = 0,
}) {
  const setToolCardMode = useCallback(
    (k, m) => {
      setToolCardViewMode((prev) => {
        if (prev[k] === m) return prev;
        return { ...prev, [k]: m };
      });
    },
    [setToolCardViewMode],
  );

  const emptyComposerTextareaRef = useRef(null);
  const emptyStageRef = useRef(null);
  /** 欢迎页：Tab 切换 agent 时包一层做轻微摆动 */
  const welcomeAgentShakeWrapRef = useRef(null);
  const [conversationInfoModalId, setConversationInfoModalId] = useState("");
  /** 与 welcomeEntranceSkipToken 同步：切 tab 回 Chat 时 token 增大，跳过本场挂载的进场（快捷键会改 tick 以取消跳过） */
  const lastHandledWelcomeSkipTokenRef = useRef(0);
  const prevWelcomeComposerFocusTickRef = useRef(welcomeComposerFocusTick);
  const skipWelcomeEntranceForTabRemountRef = useRef(false);
  /**
   * 仅当 tick 严格大于上次已应用值时聚焦。
   * 初始为 -1：避免 Win 冷启动时主进程 replay 先把 tick 加到 1、首屏 welcomeComposerFocusTick 已是 1，
   * 若用 useRef(welcomeComposerFocusTick) 会得到 lastApplied=1，导致 1<=1 永远不 focus。
   */
  const lastAppliedWelcomeFocusTickRef = useRef(-1);
  const emptyComposerStacked = useComposerStackedLayout(messageInput, emptyComposerTextareaRef);

  const desktopChatGetAuthHeaders = useCallback(() => {
    const tok = String(session?.access_token || "").trim();
    const dev = String(session?.device_id || "").trim();
    const h = {};
    if (tok) h.Authorization = `Bearer ${tok}`;
    if (dev) h["X-Flops-Device-Id"] = dev;
    return h;
  }, [session]);

  const desktopChatFlowdocTxBase = useMemo(() => {
    const s = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    if (s) return `${s}/api/flowdoc/tx`;
    return "/api/flowdoc/tx";
  }, [session?.server_base_url]);

  const welcomeFlowdocConversationId = useCallback(() => String(conversationId || "").trim(), [conversationId]);

  /** 当前激活会话处于 CoWriter 分栏时加在 .chat-tab-layout 上，用于顶栏左内边距变量 */
  const [activePanelCowriterLayout, setActivePanelCowriterLayout] = useState(false);
  const onActivePanelCowriterChange = useCallback((v) => {
    setActivePanelCowriterLayout(Boolean(v));
  }, []);

  const welcomeAgentCount = Array.isArray(agentPickerOptions) ? agentPickerOptions.length : agentIdsLength;

  const runWelcomeAgentTabWiggle = useCallback(() => {
    const el = welcomeAgentShakeWrapRef.current;
    if (!el) return;
    el.classList.remove("welcome-agent-tab-wiggle");
    void el.offsetWidth;
    el.classList.add("welcome-agent-tab-wiggle");
  }, []);

  /** 每次进入欢迎态（含全局快捷键）重播入场强调动效；网格渐隐与输入条 welcomeComposerDock 回落段对齐 */
  useEffect(() => {
    const tickChanged = welcomeComposerFocusTick !== prevWelcomeComposerFocusTickRef.current;
    prevWelcomeComposerFocusTickRef.current = welcomeComposerFocusTick;
    if (tickChanged) {
      skipWelcomeEntranceForTabRemountRef.current = false;
    }

    if (conversationList.length !== 0 || historyDropdownOpen) return;
    const el = emptyStageRef.current;
    if (!el) return;

    if (!tickChanged && welcomeEntranceSkipToken > lastHandledWelcomeSkipTokenRef.current) {
      lastHandledWelcomeSkipTokenRef.current = welcomeEntranceSkipToken;
      skipWelcomeEntranceForTabRemountRef.current = true;
      return;
    }
    if (skipWelcomeEntranceForTabRemountRef.current && !tickChanged) {
      return;
    }
    skipWelcomeEntranceForTabRemountRef.current = false;
    /* 须与 app.css 中 .composer-empty-row 的 welcomeComposerDock / .composer-pill 的 welcomePillHalo / .chat-composer-model-agent-row 的 welcomeLineIn 一致 */
    const COMPOSER_DOCK_DELAY_MS = 180;
    const COMPOSER_DOCK_DURATION_MS = 1050;
    const COMPOSER_SETTLE_START_RATIO = 0.58;
    const GRID_FADE_START_MS = COMPOSER_DOCK_DELAY_MS + COMPOSER_DOCK_DURATION_MS * COMPOSER_SETTLE_START_RATIO;
    const GRID_FADE_DURATION_MS = COMPOSER_DOCK_DURATION_MS * (1 - COMPOSER_SETTLE_START_RATIO);
    const PILL_HALO_DELAY_MS = 240;
    const PILL_HALO_DURATION_MS = 1150;
    const ENTER_CLEANUP_MS = PILL_HALO_DELAY_MS + PILL_HALO_DURATION_MS;
    let cancelled = false;
    let rafId = 0;
    let tGridFade = 0;
    let tCleanup = 0;

    function runWelcomeEntranceOnce() {
      el.classList.remove("chat-empty-stage--enter");
      el.classList.remove("chat-empty-stage--exit-grid");
      void el.offsetWidth;
      rafId = requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!cancelled) el.classList.add("chat-empty-stage--enter");
        });
      });
      tGridFade = window.setTimeout(() => {
        if (!cancelled) el.classList.add("chat-empty-stage--exit-grid");
      }, GRID_FADE_START_MS);
      tCleanup = window.setTimeout(() => {
        if (!cancelled) {
          el.classList.remove("chat-empty-stage--enter");
          el.classList.remove("chat-empty-stage--exit-grid");
        }
      }, ENTER_CLEANUP_MS);
    }

    function cleanupTimersAndClasses() {
      if (rafId) cancelAnimationFrame(rafId);
      if (tGridFade) window.clearTimeout(tGridFade);
      if (tCleanup) window.clearTimeout(tCleanup);
      el.classList.remove("chat-empty-stage--enter");
      el.classList.remove("chat-empty-stage--exit-grid");
    }

    /* 不在此等待 visibilitychange：部分 Windows/Electron 组合下该事件不可靠，会导致永远不播进场 */
    runWelcomeEntranceOnce();
    return () => {
      cancelled = true;
      cleanupTimersAndClasses();
    };
  }, [conversationList.length, historyDropdownOpen, welcomeComposerFocusTick, welcomeEntranceSkipToken]);

  useLayoutEffect(() => {
    if (conversationList.length !== 0 || historyDropdownOpen) return;
    const el = emptyComposerTextareaRef.current;
    if (!el || el.disabled) return;
    const tick = welcomeComposerFocusTick;
    if (tick <= lastAppliedWelcomeFocusTickRef.current) return;
    lastAppliedWelcomeFocusTickRef.current = tick;
    const focusComposer = () => {
      const t = emptyComposerTextareaRef.current;
      if (!t || t.disabled) return;
      t.focus({ preventScroll: true });
    };
    focusComposer();
    /* 全局快捷键唤起时，部分 Electron/系统组合下仅 layout 阶段 focus 会被吞；下一任务与入场动画稍后各补一次 */
    const t0 = window.setTimeout(focusComposer, 0);
    const t1 = window.setTimeout(focusComposer, 280);
    return () => {
      window.clearTimeout(t0);
      window.clearTimeout(t1);
    };
  }, [welcomeComposerFocusTick, conversationList.length, historyDropdownOpen]);

  /**
   * 欢迎页：Tab / Shift+Tab 循环切换 agent。
   * 使用欢迎区根节点 capture 而非 document，避免 Windows 上 Electron/Chromium 在 textarea 上
   * 对 Tab 的默认焦点行为在 document 捕获阶段无法可靠 preventDefault。
   */
  const handleWelcomeTabCapture = useCallback(
    (e) => {
      if (welcomeAgentCount <= 1) return;
      if (typeof handleCycleDraftAgent !== "function") return;
      if (e.key !== "Tab" && e.code !== "Tab") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const root = emptyStageRef.current;
      if (!root) return;
      const t = e.target;
      const targetInside = t instanceof Node && root.contains(t);
      const ae = document.activeElement;
      const activeInside = ae instanceof Node && root.contains(ae);
      if (!targetInside && !activeInside) return;

      e.preventDefault();
      e.stopPropagation();
      handleCycleDraftAgent(e.shiftKey ? -1 : 1);
      runWelcomeAgentTabWiggle();
    },
    [welcomeAgentCount, handleCycleDraftAgent, runWelcomeAgentTabWiggle],
  );

  const handleEmptyComposerKeyDown = useCallback(
    (e) => {
      if (e.key !== "Enter") return;
      if (e.shiftKey) return;
      if (e.isComposing || e.nativeEvent?.isComposing) return;
      e.preventDefault();
      if (loading) return;
      if (!canSend) return;
      e.currentTarget.form?.requestSubmit();
    },
    [loading, canSend],
  );

  const handleModelMenuOpenChange = useCallback(
    (open) => {
      setModelMenuOpen(open);
      if (open) setAgentMenuOpen(false);
    },
    [setModelMenuOpen, setAgentMenuOpen],
  );

  const handleAgentMenuOpenChange = useCallback(
    (open) => {
      setAgentMenuOpen(open);
      if (open) setModelMenuOpen(false);
    },
    [setModelMenuOpen, setAgentMenuOpen],
  );

  const activeConversation = useMemo(
    () => conversationList.find((c) => c.id === conversationId) || null,
    [conversationList, conversationId],
  );

  const activeConversationAgentLabel = useMemo(() => {
    const prof = activeConversation?.agent_profile;
    const name = typeof prof?.display_name === "string" ? prof.display_name.trim() : "";
    if (name) return name;
    const bound = String(activeConversation?.bound_agent_id || "").trim();
    return formatAgentDisplayLabel(bound || "default");
  }, [activeConversation]);

  const conversationInfoSummary =
    conversationInfoModalId && conversationList.length > 0
      ? conversationList.find((c) => c.id === conversationInfoModalId) || null
      : null;

  if (historyDropdownOpen) {
    return (
      <div className="conversation-history-view" ref={historyDropdownRef}>
        <div className="conversation-history-view-inner">
          <div className="conversation-history-head">
            <h2 className="conversation-history-panel-title">历史对话</h2>
          </div>
          {historyList.length === 0 ? (
            <div className="conversation-history-empty">暂无历史对话</div>
          ) : (
            <div className="conversation-history-list">
              {historyList.map((c) => (
                <div
                  key={c.id}
                  className={`conversation-history-row${conversationId === c.id ? " is-active" : ""}${(conversationList.some((x) => x.id === c.id) || persistedOpenConversations.some((x) => x.id === c.id)) ? " is-open" : ""}`}
                >
                  <button
                    type="button"
                    className="conversation-history-item"
                    onClick={() => openOrSelectConversation(c.id, { title: c.title, updated_at: c.updated_at })}
                  >
                    <span className="conversation-history-title">{c.title}</span>
                  </button>
                  <button
                    type="button"
                    className="conversation-history-delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteConversation(c.id);
                    }}
                    title="删除对话（不可恢复）"
                    aria-label="删除此对话"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      <line x1="10" y1="11" x2="10" y2="17" />
                      <line x1="14" y1="11" x2="14" y2="17" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="conversation-history-footer">
            <button
              type="button"
              className="conversation-history-close"
              onClick={() => setHistoryDropdownOpen(false)}
              title="关闭"
              aria-label="关闭"
            >
              <svg className="conversation-history-close-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (conversationInfoSummary) {
    return (
      <div className="conversation-history-view">
        <div className="conversation-history-view-inner">
          <div className="conversation-history-head">
            <h2 className="conversation-history-panel-title">对话信息</h2>
          </div>
          <div className="conversation-info-summary-list">
            <div className="conversation-info-summary-item">
              <span className="conversation-info-summary-label">标题</span>
              <span className="conversation-info-summary-value">
                {conversationInfoSummary.title || "新对话"}
              </span>
            </div>
            <div className="conversation-info-summary-item">
              <span className="conversation-info-summary-label">对话 ID</span>
              <span className="conversation-info-summary-value conversation-info-summary-mono">
                {conversationInfoSummary.id}
              </span>
            </div>
            <div className="conversation-info-summary-item">
              <span className="conversation-info-summary-label">逻辑 agent</span>
              <span className="conversation-info-summary-value">
                {conversationInfoSummary.agent_profile?.display_name ||
                  conversationInfoSummary.bound_agent_id ||
                  "default"}
              </span>
            </div>
            <div className="conversation-info-summary-item">
              <span className="conversation-info-summary-label">消息条数</span>
              <span className="conversation-info-summary-value">
                {conversationInfoSummary.message_count ?? "—"}
              </span>
            </div>
            <div className="conversation-info-summary-item conversation-info-summary-item-block">
              <span className="conversation-info-summary-label">本对话的对话印象</span>
              {Array.isArray(conversationInfoSummary.memory_impressions) &&
              conversationInfoSummary.memory_impressions.length > 0 ? (
                <ul className="conversation-info-summary-impressions">
                  {conversationInfoSummary.memory_impressions.map((seg, idx) => (
                    <li
                      key={seg.segment_id || `seg-${idx}`}
                      className="conversation-info-summary-impression-item"
                    >
                      <div className="conversation-info-summary-impression-meta">
                        {seg.calendar_day || seg.started_at || "—"}
                      </div>
                      <pre className="conversation-info-summary-impression-pre">
                        {typeof seg.summary === "string" ? seg.summary : ""}
                      </pre>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="conversation-info-summary-empty">暂无</div>
              )}
            </div>
            <div className="conversation-info-summary-item">
              <span className="conversation-info-summary-label">中长期记忆</span>
              <span className="conversation-info-summary-value">
                <button
                  type="button"
                  className="conversation-info-summary-link"
                  onClick={() => {
                    onOpenAgentMemorySettings?.(
                      String(conversationInfoSummary.bound_agent_id || "").trim(),
                    );
                    setConversationInfoModalId("");
                  }}
                >
                  查看 &gt;&gt;
                </button>
              </span>
            </div>
          </div>
          <div className="conversation-history-footer">
            <button
              type="button"
              className="conversation-history-close"
              onClick={() => setConversationInfoModalId("")}
              title="关闭"
              aria-label="关闭"
            >
              <svg
                className="conversation-history-close-icon"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (conversationList.length === 0) {
    return (
      <div ref={emptyStageRef} className="chat-empty-stage" onKeyDownCapture={handleWelcomeTabCapture}>
        <h1 className="welcome-title">Hi, {session?.user_id ?? "用户"}</h1>
        <p className="welcome-subtitle">
          这里是 {(draftComposerAgentLabel || "").trim() || "Flops"}。输入第一句话开始对话。
        </p>
        <PendingImageAttachmentsRow
          items={pendingAttachments}
          onRemove={handleRemoveAttachment}
          className="attachment-row-empty"
        />
        <div className="composer-empty-row">
          <form onSubmit={handleSendMessage} className="composer-centered">
            <div className={`composer-pill${emptyComposerStacked ? " composer-pill--stacked" : ""}`}>
              <input
                ref={attachmentInputRef}
                type="file"
                accept="*/*"
                multiple
                className="hidden-file-input"
                onChange={handleAttachmentSelected}
              />
              <ComposerAttachWithFlowdoc
                disabled={loading}
                attachmentInputRef={attachmentInputRef}
                setMessageInput={setMessageInput}
                messageTextareaRef={emptyComposerTextareaRef}
                getAuthHeaders={desktopChatGetAuthHeaders}
                flowdocTxBase={desktopChatFlowdocTxBase}
                getConversationId={welcomeFlowdocConversationId}
              />
              <textarea
                ref={emptyComposerTextareaRef}
                className="composer-field"
                rows={1}
                value={messageInput}
                onChange={(e) => setMessageInput(e.target.value)}
                onKeyDown={handleEmptyComposerKeyDown}
                placeholder="输入你的第一句话..."
                autoComplete="off"
                spellCheck
              />
              <button type="submit" disabled={!canSend} className="send-button" aria-label="Send">
                ↑
              </button>
            </div>
          </form>
          <button
            type="button"
            className="composer-empty-history-btn"
            onClick={() => setHistoryDropdownOpen(true)}
            title="历史对话"
            aria-label="历史对话"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 6h13" />
              <path d="M8 12h13" />
              <path d="M8 18h13" />
              <path d="M3 6h.01" />
              <path d="M3 12h.01" />
              <path d="M3 18h.01" />
            </svg>
          </button>
        </div>
        <div className="chat-composer-model-agent-row chat-empty-model-agent-row">
          <ModelPicker
            menuRef={modelMenuRef}
            isOpen={modelMenuOpen}
            onOpenChange={handleModelMenuOpenChange}
            selectedModel={selectedModel}
            selectedModelLabel={selectedModelLabel}
            options={effectiveModelOptions}
            modelPriceReference={modelPriceReference}
            showModelPriceInDropdown={showModelPriceInDropdown}
            onSelect={handleSelectModel}
            extraClassName="model-row-empty"
          />
          <div
            ref={welcomeAgentShakeWrapRef}
            className="welcome-agent-picker-shake"
            onAnimationEnd={(e) => {
              e.currentTarget.classList.remove("welcome-agent-tab-wiggle");
            }}
          >
            <AgentPicker
              menuRef={agentMenuRef}
              isOpen={agentMenuOpen}
              onOpenChange={handleAgentMenuOpenChange}
              readOnly={false}
              displayLabel={draftComposerAgentLabel}
              options={agentPickerOptions}
              selectedAgentId={draftAgentId}
              onSelect={handleSelectAgent}
            />
          </div>
        </div>
      </div>
    );
  }

  // conversationList.length > 0: conversation bar + chat area + composer
  return (
    <div
      className={`chat-tab-layout${activePanelCowriterLayout ? " chat-tab-layout--cowriter" : ""}`}
    >
      <div className="conversation-bar" ref={historyDropdownRef}>
        <div className="conversation-tabs-wrap">
          <div className="conversation-tabs">
            {conversationList.map((c) => {
              const tabStreaming =
                Boolean(panelStreamingById?.[c.id]) ||
                Boolean(streamingFromEmptyLayout && conversationId === c.id && loading);
              return (
              <button
                key={c.id}
                type="button"
                className={`conversation-tab${conversationId === c.id ? " is-active" : ""}${tabStreaming ? " is-streaming" : ""}`}
                onClick={() => selectConversation(c.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabContextMenu({ id: c.id, x: e.clientX, y: e.clientY });
                }}
                title={c.title}
              >
                <span className="conversation-tab-label">{c.title}</span>
                {tabStreaming ? (
                  <span className="conversation-tab-stream-slot" aria-hidden="true">
                    <span className="conversation-tab-stream-spinner" />
                  </span>
                ) : null}
                <span className="conversation-tab-close" aria-hidden="true">
                  <span
                    className="conversation-tab-close-hit"
                    role="button"
                    tabIndex={-1}
                    aria-label="关闭此对话"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeConversationTab(c.id);
                    }}
                  >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </span>
                  <span className="conversation-tab-close-gradient" />
                </span>
              </button>
            );
            })}
          </div>
        </div>
        {tabContextMenu ? (
          <div
            ref={tabContextMenuRef}
            className="conversation-tab-context-menu"
            style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
            role="menu"
            aria-label="对话 tab 菜单"
          >
            <button
              type="button"
              role="menuitem"
              className="conversation-tab-context-menu-item"
              onClick={() => {
                setConversationInfoModalId(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              查看对话信息
            </button>
            <button
              type="button"
              role="menuitem"
              className="conversation-tab-context-menu-item"
              onClick={() => {
                closeConversationTab(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              关闭
            </button>
            <button
              type="button"
              role="menuitem"
              className="conversation-tab-context-menu-item"
              onClick={() => {
                handleDeleteConversation(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              删除
            </button>
          </div>
        ) : null}
        <div className="conversation-bar-actions">
          <button
            type="button"
            className="conversation-icon-btn"
            onClick={handleStartConversation}
            title="新建对话"
            aria-label="新建对话"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button
            type="button"
            className="conversation-icon-btn"
            onClick={() => setHistoryDropdownOpen(true)}
            title="历史对话"
            aria-label="历史对话"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 6h13" />
              <path d="M8 12h13" />
              <path d="M8 18h13" />
              <path d="M3 6h.01" />
              <path d="M3 12h.01" />
              <path d="M3 18h.01" />
            </svg>
          </button>
        </div>
      </div>

      <div className="chat-panels-stack">
        {conversationList.map((c) => {
          const isActive = c.id === conversationId;
          const mirrorHere = Boolean(streamingFromEmptyLayout && isActive);
          const panelAgentLabel = (() => {
            const prof = c.agent_profile;
            const name = typeof prof?.display_name === "string" ? prof.display_name.trim() : "";
            if (name) return name;
            const bound = String(c.bound_agent_id || "").trim();
            return formatAgentDisplayLabel(bound || "default");
          })();
          return (
            <div
              key={c.id}
              className={`chat-panel-layer${isActive ? " is-active" : ""}`}
              inert={!isActive || undefined}
              aria-hidden={!isActive}
            >
              {mirrorHere ? (
                <AppStreamMirror
                  conversationId={c.id}
                  messages={messages}
                  loading={loading}
                  streamStatus={streamStatus}
                  currentAssistantBlocks={currentAssistantBlocks}
                  streamingText={streamingText}
                  toolCardViewMode={toolCardViewMode}
                  setToolCardMode={setToolCardMode}
                  stickyExpandVisibleByKey={stickyExpandVisibleByKey}
                  fileCardScrollRefs={fileCardScrollRefs}
                  handleSafetyDecision={handleSafetyDecision}
                  submittingSafetyReviewId={submittingSafetyReviewId}
                  chatBottomRef={chatBottomRef}
                  pendingAttachments={pendingAttachments}
                  handleRemoveAttachment={handleRemoveAttachment}
                  attachmentInputRef={attachmentInputRef}
                  handleAttachmentSelected={handleAttachmentSelected}
                  getAuthHeaders={desktopChatGetAuthHeaders}
                  flowdocTxBase={desktopChatFlowdocTxBase}
                  messageInput={messageInput}
                  setMessageInput={setMessageInput}
                  canSend={canSend}
                  handleSendMessage={handleSendMessage}
                  handleStopCurrentRun={handleStopCurrentRun}
                  handleRegenerate={handleRegenerate}
                  modelMenuRef={modelMenuRef}
                  modelMenuOpen={modelMenuOpen}
                  setModelMenuOpen={handleModelMenuOpenChange}
                  agentMenuRef={agentMenuRef}
                  agentMenuOpen={agentMenuOpen}
                  setAgentMenuOpen={handleAgentMenuOpenChange}
                  agentComposerDisplayLabel={activeConversationAgentLabel}
                  selectedModel={selectedModel}
                  selectedModelLabel={selectedModelLabel}
                  effectiveModelOptions={effectiveModelOptions}
                  modelPriceReference={modelPriceReference}
                  showModelPriceInDropdown={showModelPriceInDropdown}
                  handleSelectModel={handleSelectModel}
                />
              ) : (
                <ChatConversationPanel
                  panelId={c.id}
                  isActive={isActive}
                  session={session}
                  coreApi={coreApi}
                  onConversationMetaUpdate={updateConversationMeta}
                  onError={onPanelError}
                  onRequestCloseTab={closeConversationTab}
                  onStreamingChange={onPanelStreamingChange}
                  onActivePanelCowriterChange={onActivePanelCowriterChange}
                  modelMenuRef={modelMenuRef}
                  modelMenuOpen={modelMenuOpen}
                  setModelMenuOpen={handleModelMenuOpenChange}
                  agentMenuRef={agentMenuRef}
                  agentMenuOpen={agentMenuOpen}
                  setAgentMenuOpen={handleAgentMenuOpenChange}
                  agentComposerDisplayLabel={panelAgentLabel}
                  selectedModel={selectedModel}
                  selectedModelLabel={selectedModelLabel}
                  effectiveModelOptions={effectiveModelOptions}
                  modelPriceReference={modelPriceReference}
                  showModelPriceInDropdown={showModelPriceInDropdown}
                  handleSelectModel={handleSelectModel}
                  showTokenUsageInChat={showTokenUsageInChat}
                  usageCurrencyDisplay={usageCurrencyDisplay}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
