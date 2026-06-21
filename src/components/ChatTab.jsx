import React, { useCallback, useRef, useState } from "react";
import { formatAgentDisplayLabel } from "../utils/agentDisplay.js";
import ChatConversationPanel from "./ChatConversationPanel.jsx";
import ConversationHeaderMenu from "./ConversationHeaderMenu.jsx";
import ConversationDiagModal from "./ConversationDiagModal.jsx";
import { BranchConfirmModal } from "../flops-chat-ui/index.js";
import RenameConversationModal from "./RenameConversationModal.jsx";

export default function ChatTab({
  /** 非 chat tab 时隐藏而非卸载（保住已加载对话 panel 的 state，避免切回时全部重新加载） */
  hidden = false,
  session,
  coreApi,
  historyDropdownOpen,
  setHistoryDropdownOpen,
  historyDropdownRef,
  historyList,
  conversationList,
  cowriterLayoutById,
  conversationId,
  persistedOpenConversations,
  selectConversation,
  openOrSelectConversation,
  reorderConversationTab,
  closeConversationTab,
  handleDeleteConversation,
  handleStartConversation,
  tabContextMenu,
  setTabContextMenu,
  tabContextMenuRef,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  selectedModel,
  selectedModelLabel,
  effectiveModelOptions,
  modelPriceReference,
  showModelPriceInDropdown,
  handleSelectModel,
  updateConversationMeta,
  onPanelError,
  panelStreamingById,
  onPanelStreamingChange,
  showTokenUsageInChat,
  usageCurrencyDisplay,
  modelThinkingStrengths,
  hideShortThinking,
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
  /**
   * B1：欢迎面板适配的 cid 与槽位实例号。
   * - welcomeAdoptedCid !== "" 时，conversationList 里 id 等于它的那一项由欢迎槽位渲染（map 跳过该项）
   * - welcomeSlotInstance 变化 → 欢迎槽位换 key 重挂载（清干净 React state）
   */
  welcomeAdoptedCid = "",
  welcomeSlotInstance = 0,
  bootRestoring = false,
  onWelcomeConversationCreated,
}) {
  const [conversationInfoModalId, setConversationInfoModalId] = useState("");
  /** ⋯ 菜单的"复制诊断资料"二级弹框 */
  const [diagModalOpen, setDiagModalOpen] = useState(false);
  /** 续聊（fork 对话）二次确认弹窗：避免在 ⋯ 菜单误点。确认后才真正 fork。 */
  const [branchConfirmOpen, setBranchConfirmOpen] = useState(false);
  /** 重命名对话 modal（取代 Electron 不支持的 window.prompt）：{ id, title } 或 null */
  const [renameTarget, setRenameTarget] = useState(null);
  /** per-会话刷新计数：递增后拼进面板 key，强制重挂载（从服务端重新 boot，卡死自救） */
  const [refreshNonce, setRefreshNonce] = useState({});
  const handleRefreshConversation = useCallback(() => {
    const id = conversationId;
    if (!id) return;
    setRefreshNonce((m) => ({ ...m, [id]: (m[id] || 0) + 1 }));
  }, [conversationId]);
  const [branchForking, setBranchForking] = useState(false);

  /** 顶部 tab 拖拽排序（原生 HTML5 DnD，与 SettingsTab Agent 排序同款）。 */
  const tabDragIdRef = useRef(null);
  const [tabDragId, setTabDragId] = useState(null); // 拖拽源 tab（置半透明）
  const [tabDropTarget, setTabDropTarget] = useState(null); // { id, after } 插入指示
  const handleTabDragStart = useCallback((e, id) => {
    tabDragIdRef.current = id;
    setTabDragId(id);
    e.dataTransfer.setData("text/plain", id);
    e.dataTransfer.effectAllowed = "move";
  }, []);
  const handleTabDragEnd = useCallback(() => {
    tabDragIdRef.current = null;
    setTabDragId(null);
    setTabDropTarget(null);
  }, []);
  const handleTabDragOver = useCallback((e, id) => {
    if (!tabDragIdRef.current) return; // 只接受 tab 间拖拽，忽略外部拖入（文件等）
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const r = e.currentTarget.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    setTabDropTarget((prev) => (prev && prev.id === id && prev.after === after ? prev : { id, after }));
  }, []);
  const handleTabDrop = useCallback(
    (e, id) => {
      if (!tabDragIdRef.current && !e.dataTransfer.getData("text/plain")) return;
      e.preventDefault();
      const fromId = (tabDragIdRef.current || e.dataTransfer.getData("text/plain") || "").trim();
      const placeAfter = tabDropTarget && tabDropTarget.id === id ? tabDropTarget.after : false;
      tabDragIdRef.current = null;
      setTabDragId(null);
      setTabDropTarget(null);
      if (fromId) reorderConversationTab?.(fromId, id, placeAfter);
    },
    [tabDropTarget, reorderConversationTab],
  );

  /** 当前激活的对话对象（驱动 header ⋯ 菜单 + 诊断弹框 + 续聊）。 */
  const activeConversation =
    conversationList.find((c) => c.id === conversationId) || null;

  const handleContinueConversation = useCallback(async () => {
    if (!activeConversation || branchForking) return;
    if (!coreApi || typeof coreApi.continueConversation !== "function") {
      if (typeof onPanelError === "function") onPanelError("当前版本不支持续聊");
      return;
    }
    setBranchForking(true);
    try {
      const res = await coreApi.continueConversation({
        conversation_id: activeConversation.id,
        src_title: String(activeConversation.title || "").trim(),
      });
      const newConv = res?.conversation;
      const newId = String(newConv?.id || "").trim();
      if (newId) {
        setBranchConfirmOpen(false);
        openOrSelectConversation(newId, { title: newConv.title, updated_at: newConv.updated_at });
      } else {
        if (typeof onPanelError === "function") onPanelError("续聊失败：未返回新对话");
      }
    } catch (e) {
      if (typeof onPanelError === "function") onPanelError(`续聊失败：${e?.message || e}`);
    } finally {
      setBranchForking(false);
    }
  }, [activeConversation, branchForking, coreApi, onPanelError, openOrSelectConversation]);

  const hasKUser = (() => {
    try {
      return Boolean(window.localStorage?.getItem("flowuser_kUser"));
    } catch {
      return false;
    }
  })();

  /** 当前激活会话处于 CoWriter 分栏时加在 .chat-tab-layout 上，用于顶栏左内边距变量 */
  const [activePanelCowriterLayout, setActivePanelCowriterLayout] = useState(false);
  const onActivePanelCowriterChange = useCallback((v) => {
    setActivePanelCowriterLayout(Boolean(v));
  }, []);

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

  const conversationInfoSummary =
    conversationInfoModalId && conversationList.length > 0
      ? conversationList.find((c) => c.id === conversationInfoModalId) || null
      : null;

  /* B1：历史/对话信息以 overlay 形式叠在 chat-tab-layout 之上，避免卸载下面的 ChatConversationPanel
     （否则欢迎面板的草稿、各 panel 的本地 UI state 会在 overlay 开关之间被丢弃）。 */
  const overlayActive = Boolean(historyDropdownOpen || conversationInfoSummary);

  /* B1：欢迎槽位渲染条件：要么欢迎面板已适配 cid（panelId 是 cid），要么 conversationList 为空（panelId 仍为 ""）。
     bootRestoring 期间（启动恢复已打开对话中）先不渲染欢迎槽位，避免闪现欢迎页 + 起头入场动画。 */
  const showWelcomeSlot =
    !bootRestoring && (Boolean(welcomeAdoptedCid) || conversationList.length === 0);
  /* 欢迎槽位接管 welcomeAdoptedCid 这条 tab，map 时跳过它 */
  const visibleConvList = welcomeAdoptedCid
    ? conversationList.filter((c) => c.id !== welcomeAdoptedCid)
    : conversationList;
  const welcomeSlotKey = `welcome-slot-${welcomeSlotInstance}`;
  const welcomeSlotIsActive = welcomeAdoptedCid
    ? welcomeAdoptedCid === conversationId
    : !String(conversationId || "").trim();

  // 始终用同一棵布局（chat-tab-layout）；conversationList 为空时仅渲染欢迎槽位（无 conversation bar）
  return (
    <div
      className={`chat-tab-layout${activePanelCowriterLayout ? " chat-tab-layout--cowriter" : ""}${overlayActive ? " chat-tab-layout--overlay-active" : ""}`}
      style={hidden ? { display: "none" } : undefined}
    >
      {conversationList.length > 0 ? (
      <div
        className="conversation-bar"
        ref={overlayActive ? null : historyDropdownRef}
        inert={overlayActive || undefined}
        aria-hidden={overlayActive || undefined}
      >
        <div className="conversation-tabs-wrap">
          <div className="conversation-tabs">
            {conversationList.map((c) => {
              const tabStreaming = Boolean(panelStreamingById?.[c.id]);
              return (
              <button
                key={c.id}
                type="button"
                className={`conversation-tab${conversationId === c.id ? " is-active" : ""}${tabStreaming ? " is-streaming" : ""}${tabDragId === c.id ? " is-dragging" : ""}${tabDropTarget && tabDropTarget.id === c.id ? (tabDropTarget.after ? " drag-over-after" : " drag-over-before") : ""}`}
                onClick={() => selectConversation(c.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabContextMenu({ id: c.id, x: e.clientX, y: e.clientY });
                }}
                draggable
                onDragStart={(e) => handleTabDragStart(e, c.id)}
                onDragEnd={handleTabDragEnd}
                onDragOver={(e) => handleTabDragOver(e, c.id)}
                onDrop={(e) => handleTabDrop(e, c.id)}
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
                const id = tabContextMenu.id;
                setTabContextMenu(null);
                const cur = String(conversationList.find((c) => c.id === id)?.title || "").trim();
                setRenameTarget({ id, title: cur });
              }}
            >
              重命名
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
            onClick={() => {
              // 新对话始终加密；本机无 K_user 直接报错引导重登
              const hasKUser = (() => {
                try { return Boolean(window.localStorage?.getItem('flowuser_kUser')); } catch { return false; }
              })();
              if (!hasKUser) {
                window.alert('本机暂未持有加密主密钥（K_user），请重新登录以解锁新建对话能力。');
                return;
              }
              handleStartConversation({ encrypted: true });
            }}
            title="新建对话（端到端加密）"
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
          {activeConversation ? (
            <ConversationHeaderMenu
              conversation={activeConversation}
              hasKUser={hasKUser}
              onOpenInfo={() => setConversationInfoModalId(activeConversation.id)}
              onOpenDiag={() => setDiagModalOpen(true)}
              onContinue={() => setBranchConfirmOpen(true)}
              onRefresh={handleRefreshConversation}
            />
          ) : null}
        </div>
      </div>
      ) : null}

      <div
        className="chat-panels-stack"
        inert={overlayActive || undefined}
        aria-hidden={overlayActive || undefined}
      >
        {showWelcomeSlot ? (
          <div
            key={welcomeSlotKey}
            className={`chat-panel-layer${welcomeSlotIsActive ? " is-active" : ""}`}
            inert={!welcomeSlotIsActive || undefined}
            aria-hidden={!welcomeSlotIsActive}
          >
            <ChatConversationPanel
              key={`welcome-panel:${refreshNonce[welcomeAdoptedCid] || 0}`}
              panelId={welcomeAdoptedCid || ""}
              isActive={welcomeSlotIsActive}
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
              agentComposerDisplayLabel={draftComposerAgentLabel}
              selectedModel={selectedModel}
              selectedModelLabel={selectedModelLabel}
              effectiveModelOptions={effectiveModelOptions}
              modelPriceReference={modelPriceReference}
              showModelPriceInDropdown={showModelPriceInDropdown}
              handleSelectModel={handleSelectModel}
              showTokenUsageInChat={showTokenUsageInChat}
              usageCurrencyDisplay={usageCurrencyDisplay}
              modelThinkingStrengths={modelThinkingStrengths}
              hideShortThinking={hideShortThinking}
              isWelcomeChrome
              welcomeUserId={session?.user_id || ""}
              welcomeAgentLabel={draftComposerAgentLabel}
              welcomeOpenHistory={() => setHistoryDropdownOpen(true)}
              welcomeAgentEditable
              welcomeAgentPickerOptions={agentPickerOptions}
              welcomeDraftAgentId={draftAgentId}
              welcomeOnSelectAgent={handleSelectAgent}
              welcomeOnCycleAgent={handleCycleDraftAgent}
              welcomeBoundAgentId={draftAgentId}
              welcomeFocusTick={welcomeComposerFocusTick}
              welcomeEntranceSkipToken={welcomeEntranceSkipToken}
              welcomeHistoryDropdownOpen={historyDropdownOpen}
              onConversationCreated={onWelcomeConversationCreated}
            />
          </div>
        ) : null}
        {visibleConvList.map((c) => {
          const isActive = c.id === conversationId;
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
              <ChatConversationPanel
                key={`panel:${refreshNonce[c.id] || 0}`}
                panelId={c.id}
                isActive={isActive}
                session={session}
                coreApi={coreApi}
                initialCowriterLayout={c.cowriter_layout || cowriterLayoutById?.[c.id]}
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
                modelThinkingStrengths={modelThinkingStrengths}
                hideShortThinking={hideShortThinking}
              />
            </div>
          );
        })}
      </div>
      {overlayActive ? (
        <div className="chat-tab-overlay">
          {historyDropdownOpen ? (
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
                          onClick={() =>
                            openOrSelectConversation(c.id, { title: c.title, updated_at: c.updated_at })
                          }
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
          ) : conversationInfoSummary ? (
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
          ) : null}
        </div>
      ) : null}
      <ConversationDiagModal
        open={diagModalOpen}
        onClose={() => setDiagModalOpen(false)}
        conversation={activeConversation}
        userId={session?.user_id || ""}
      />
      <BranchConfirmModal
        open={branchConfirmOpen}
        title={activeConversation?.title || ""}
        messageCount={
          typeof activeConversation?.message_count === "number"
            ? activeConversation.message_count
            : null
        }
        onCancel={() => {
          if (!branchForking) setBranchConfirmOpen(false);
        }}
        onConfirm={handleContinueConversation}
      />
      <RenameConversationModal
        open={!!renameTarget}
        initialValue={renameTarget?.title || ""}
        onCancel={() => setRenameTarget(null)}
        onConfirm={async (title) => {
          const id = renameTarget?.id;
          const cur = String(renameTarget?.title || "").trim();
          setRenameTarget(null);
          if (!id) return;
          // 乐观更新；后端置 title_user_set，自动起名 agent 不再覆盖（与 Web 一致）
          updateConversationMeta?.(id, { title });
          try {
            await coreApi?.setConversationTitle?.({ conversation_id: id, title });
          } catch (e) {
            updateConversationMeta?.(id, { title: cur });
            if (typeof onPanelError === "function") onPanelError(e?.message || String(e));
          }
        }}
      />
    </div>
  );
}
