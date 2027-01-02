import { useAgentLoopDebug } from "../hooks/useAgentLoopDebug.js";
import { dispatcher, useShortcut, useShortcutScope, useChatTabCloseSurface, useKeymap } from '../shortcuts/store.js';
import {
  canonical,
  createSidebarShortcutController,
  eventBinding,
  formatBinding,
  isMac,
  isSidebarSearchFocused,
  mountSidebarFindShortcut,
  resolveSidebarFindAction,
} from '../shortcuts/core.mjs';
import { copyConversationRef } from '../flops-chat-ui/conversationReferences.js';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, Quote, Info, ExternalLink, Pencil, PanelLeftClose, PanelLeftOpen, X, Trash2, Volume2, Mail } from "lucide-react";
import { shouldShowTabUnread } from "../lib/manualUnreadHold.mjs";
import { isEscClaimActive, hasVisibleAriaModal, useEscClaim } from "../lib/escClaimRegistry.js";
import { activeComposerFocusRegistry, hasBlockingComposerFocusOverlay } from "../lib/focusActiveComposer.mjs";
import {
  clearShortcutFocusCue,
  focusAndTriggerShortcutCue,
  scheduleShortcutFocusCueOnFocus,
} from "../lib/shortcutFocusCue.mjs";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
import { anyCobrowserAnchorOverlaps } from "../lib/nativeViewportVisibility.js";
import { useRemoteMicRegistry } from "../lib/remoteMicStore.jsx";
import { LS_KEYS, lsGet } from "../lib/localSettings.js";
import * as composerPerfDebug from "../lib/composerPerfDebug.js";
import { formatAgentDisplayLabel, resolveNewConversationAgentId } from "../utils/agentDisplay.js";
import { buildAuthHeaders } from "../flowtaskCoreInit.js";
import {
  MISSING_KUSER_ERROR,
  bindConversationToProject,
  createProjectConversation,
} from "../lib/sidebarRecentFilter.mjs";
import { conversationSwipeRegion } from "../lib/trackpadTabSwipe.mjs";
import { useTrackpadTabSwipe } from "./useTrackpadTabSwipe.js";
import { useCommandWheelTabPreview } from "./useCommandWheelTabPreview.js";
import ChatConversationPanel from "./ChatConversationPanel.jsx";
import ConversationSidebar from "./ConversationSidebar.jsx";
import ConversationHeaderMenu from "./ConversationHeaderMenu.jsx";
import NewConversationMenu from "./NewConversationMenu.jsx";
import VoiceToggleButton from "./VoiceToggleButton.jsx";
import { globalVoiceAudio } from "../utils/globalVoiceAudio.js";
import ConversationDiagModal from "./ConversationDiagModal.jsx";
import ConversationDraftVisibility from "./ConversationDraftVisibility.jsx";
import {
  BranchConfirmModal,
  TAB_DRAG_MIMES,
  computeTabReorderSlot,
  tabDragSession,
  useRealtimeCall,
  RealtimeCallPanel,
  RealtimeCallFloatingBar,
} from "../flops-chat-ui/index.js";
import { getPreferredMicDeviceId } from "../utils/voiceDictation.js";
import { createDesktopRealtimeKeyManager } from "../utils/desktopRealtimeKeys.js";
import RenameConversationModal from "./RenameConversationModal.jsx";
import ProjectWorkspaceBody from "./ProjectWorkspace.jsx";
import ProjectChatDock from "./ProjectChatDock.jsx";
import DocsWorkspace from "./DocsWorkspace.jsx";
import ConversationTabBadge from "./ConversationTabBadge.jsx";
import { adjacentConversation, conversationTabBadges } from "../utils/conversationTabNavigation.js";
import ConversationTabHoverCard from "./ConversationTabHoverCard.jsx";
import { loadConversationHoverTasks } from "../utils/conversationHoverTasks.js";
import { isConversationNavModifier } from "../utils/navModifiers.js";

/** FlopsWeb 网页访问域，用于 tab 右键菜单「在浏览器打开」外链（对话页路由 /c/:conversationId）。 */
const CHAT_WEB_ORIGIN = "https://flops.xenotech.studio";
const TAB_HOVER_DELAY_MS = 300;
const EMPTY_ARCHIVED_IDS = new Set();

export default function ChatTab({
  /** 非 chat tab 时隐藏而非卸载（保住已加载对话 panel 的 state，避免切回时全部重新加载） */
  hidden = false,
  session,
  coreApi,
  historyDropdownOpen,
  setHistoryDropdownOpen,
  historyDropdownRef,
  historyList,
  historyFetchEpoch = null,
  archivedIds = EMPTY_ARCHIVED_IDS,
  unconfirmedArchiveIds = EMPTY_ARCHIVED_IDS,
  archiveSupported = false,
  onSetConversationArchived = null,
  onRefreshArchives = null,
  onCheckUnknownArchiveOp = null,
  onDismissUnknownArchiveOp = null,
  conversationList,
  cowriterLayoutById,
  conversationId,
  persistedOpenConversations,
  selectConversation,
  openOrSelectConversation,
  reorderConversationTab,
  /** 顶部 tab 折叠/展开开关（折叠态=无内容窄条，不参与 Cmd+数字计数），见 index.js 说明 */
  toggleConversationTabCollapsed,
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
  panelUnreadById,
  panelAwaitingUserById = null,
  manualUnreadHoldById,
  panelRunningTasksById,
  clearPanelUnread,
  onMarkConversationUnread,
  onPanelStreamingChange,
  showTokenUsageInChat,
  usageCurrencyDisplay,
  modelThinkingStrengths,
  modelSpeedModes,
  modelCapabilities,
  modelContextConfig,
  hideShortThinking,
  midGenerationSendMode,
  directSubagentComposerMode,
  ttsAutoplay = false,
  onToggleTtsAutoplay,
  onOpenAgentMemorySettings,
  onOpenDeviceSettings,
  onOpenExecutorSettings,
  onOpenModelSettings = null,
  runtimeUp = true,
  localDeviceId = "",
  onRefreshRuntimeInfo,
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
  restoreError = "",
  onRetryRestore,
  onWelcomeConversationCreated,
  /**
   * 项目选中态由 App(index.js) 持有：全局顶栏（Chat/Docs/设置 行）在选中项目时要替换成
   * 项目子 tab + 项目名胶囊，故需提到 App 层。这里通过 setter 回写、并据 selectedProject 渲染工作区 body。
   */
  selectedProject = null,
  setSelectedProject,
  auxHostedProjectWindowId = "",
  onFocusAuxProjectWindow = null,
  onReclaimAuxProject = null,
  auxProjectFocusRequest = null,
  onAuxProjectFocusConsumed = null,
  projectSubTab = "chat",
  setProjectSubTab,
  /** 项目工作区右侧「对话卡」开关（ProjectChatDock）；由 App 持有以便顶栏按钮直接切换 */
  projectChatOpen = false,
  setProjectChatOpen,
  /** Docs 工作区开关，由 App 持有（与 selectedProject 互斥），见 index.js docsOpen 说明 */
  docsOpen = false,
  setDocsOpen,
  /** Docs 工作区右侧「对话卡」开关；与项目页那份独立（同一组件、两个宿主） */
  docsChatOpen = false,
  setDocsChatOpen,
  composerFocusTickle,
  /** index.js 项目前缀+数字消费标记：数字被消费后不再打开侧边栏 */
  projectJumpEscConsumedRef,
  /** 双击 Esc（500ms 内快速开→关侧边栏）时清除项目/Docs 工作区，切回全局 Chat */
  onClearWorkspace,
  /** 从非 Chat 主页签（如设置/CoBrowser）跳回 Chat 页签（供跨页签通话悬浮条返回原对话使用） */
  onReturnToChatTab,
  /** 供 App 在用户确认 aux 网页 showDocument 打开时清除 ChatTab 内阻挡可见性的 overlay/pending 创建态 */
  clearShowDocBlockersRef,
  /** App 顶层全屏阻塞遮罩（如 WelcomeDialog / EncryptionReloginOverlay）覆盖在 ChatTab 之上时为 true */
  appOverlayBlocked = false,
}) {
  const selectedProjectId = selectedProject ? String(selectedProject.id) : null;
  /** 任一工作区（项目 / Docs）占据主区时，对话面板让位隐藏 */
  const workspaceActive = Boolean(selectedProject) || docsOpen;

  /** 侧边栏项目「新建对话」的本地即时占位状态（不写入 conversationList / 服务端 Pin）：
   *  点击后 0ms 进入最左侧占位 tab，待 startConversation + flowtask_project_id 绑定均成功后
   *  在同一批渲染里替换为真实最左 tab，零跳闪且绑定未成功前绝不允许发送。 */
  const [pendingProjectCreate, setPendingProjectCreate] = useState(null);
  const pendingProjectCreateRef = useRef(null);
  pendingProjectCreateRef.current = pendingProjectCreate;
  const pendingProjectCreateSeqRef = useRef(0);
  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const docsOpenRef = useRef(docsOpen);
  docsOpenRef.current = docsOpen;

  const deactivatePendingProjectCreate = useCallback(() => {
    setPendingProjectCreate((prev) => {
      if (!prev || !prev.active) return prev;
      const next = { ...prev, active: false };
      pendingProjectCreateRef.current = next;
      return next;
    });
  }, []);

  /** 左侧项目行被点：进入该项目工作区（默认 Chats sub-tab），并收起侧边栏；退出 Docs */
  const handleSelectProject = useCallback(
    (project) => {
      if (!project || project.id == null) return;
      deactivatePendingProjectCreate();
      setDocsOpen?.(false);
      setSelectedProject?.(project);
      setProjectSubTab?.("chat");
      setHistoryDropdownOpen(false);
    },
    [deactivatePendingProjectCreate, setDocsOpen, setSelectedProject, setProjectSubTab, setHistoryDropdownOpen],
  );

  /** 左侧 Docs 入口被点：进入 Docs 工作区（与项目互斥），并收起侧边栏 */
  const handleSelectDocs = useCallback(() => {
    deactivatePendingProjectCreate();
    setSelectedProject?.(null);
    setDocsOpen?.(true);
    setHistoryDropdownOpen(false);
  }, [deactivatePendingProjectCreate, setSelectedProject, setDocsOpen, setHistoryDropdownOpen]);

  /** 从项目工作区点开某对话：退出项目视图 + 在主 Chat 打开该对话 */
  const handleOpenConversationFromProject = useCallback(
    (id, seed) => {
      if (!id) return;
      deactivatePendingProjectCreate();
      setSelectedProject?.(null);
      openOrSelectConversation?.(id, seed);
    },
    [deactivatePendingProjectCreate, setSelectedProject, openOrSelectConversation],
  );

  const handleDismissPendingProjectCreate = useCallback(
    (restorePrev = true) => {
      const cur = pendingProjectCreateRef.current;
      pendingProjectCreateSeqRef.current += 1;
      pendingProjectCreateRef.current = null;
      setPendingProjectCreate(null);
      if (restorePrev && cur?.active) {
        if (cur.prevSelectedProject) {
          setDocsOpen?.(false);
          setSelectedProject?.(cur.prevSelectedProject);
        } else if (cur.prevDocsOpen) {
          setSelectedProject?.(null);
          setDocsOpen?.(true);
        }
      }
    },
    [setDocsOpen, setSelectedProject],
  );

  const finishBoundProjectConversation = useCallback(
    (token, cid, seed) => {
      const cur = pendingProjectCreateRef.current;
      if (!cur || cur.token !== token) return;
      pendingProjectCreateRef.current = null;
      setPendingProjectCreate(null);
      // 仅当用户仍停留在当前占位（未关闭、未切回项目/Docs、未切到其他 tab）时无缝接管进入对话；
      // 否则静默收掉占位，绝不打断用户当前页面或误发消息。
      if (!cur.active || selectedProjectRef.current || docsOpenRef.current) return;
      openOrSelectConversation?.(cid, seed);
    },
    [openOrSelectConversation],
  );

  const handleCreateProjectConversation = useCallback(
    async (project) => {
      const pid = project?.id != null ? String(project.id).trim() : "";
      if (!pid) return { ok: false, error: "无效的项目 ID" };
      const projectName = String(project?.name || "(未命名项目)");

      // 防重：已有创建/绑定在途时绝不重复发请求；若是同项目且占位在后台，重新激活占位即可
      const activePending = pendingProjectCreateRef.current;
      if (activePending && (activePending.phase === "creating" || activePending.phase === "binding")) {
        if (activePending.projectId === pid) {
          const next = { ...activePending, active: true };
          pendingProjectCreateRef.current = next;
          setPendingProjectCreate(next);
          setHistoryDropdownOpen(false);
          setSelectedProject?.(null);
          setDocsOpen?.(false);
        }
        return { ok: true, deduped: true };
      }

      if (!coreApi || typeof coreApi.startConversation !== "function") {
        return { ok: false, error: "当前版本不支持新建对话" };
      }
      const hasKUser = (() => {
        try {
          return Boolean(window.localStorage?.getItem("flowuser_kUser"));
        } catch {
          return false;
        }
      })();
      if (!hasKUser) {
        return { ok: false, error: MISSING_KUSER_ERROR };
      }

      const token = ++pendingProjectCreateSeqRef.current;
      const initialPending = {
        token,
        projectId: pid,
        projectName,
        phase: "creating",
        error: null,
        createdId: null,
        createdSeed: null,
        active: true,
        prevSelectedProject: selectedProjectRef.current,
        prevDocsOpen: docsOpenRef.current,
      };
      pendingProjectCreateRef.current = initialPending;
      setPendingProjectCreate(initialPending);
      setHistoryDropdownOpen(false);
      setSelectedProject?.(null);
      setDocsOpen?.(false);

      const sessionBase = String(session?.server_base_url || "").trim().replace(/\/$/, "");
      try {
        const res = await createProjectConversation({
          coreApi,
          projectId: pid,
          sessionBase,
          buildAuthHeaders,
          hasKUser: () => true,
          resolveAgentId: resolveNewConversationAgentId,
          requireBindSuccess: true,
          onPhaseChange: (phase) => {
            setPendingProjectCreate((prev) => {
              if (!prev || prev.token !== token) return prev;
              const next = { ...prev, phase };
              pendingProjectCreateRef.current = next;
              return next;
            });
          },
          onCreated: (cid, seed) => {
            setPendingProjectCreate((prev) => {
              if (!prev || prev.token !== token) return prev;
              const next = { ...prev, createdId: cid, createdSeed: seed };
              pendingProjectCreateRef.current = next;
              return next;
            });
          },
          onOpenConversation: (cid, seed) => {
            finishBoundProjectConversation(token, cid, seed);
          },
        });
        if (!res.ok) {
          setPendingProjectCreate((prev) => {
            if (!prev || prev.token !== token) return prev;
            const next = {
              ...prev,
              phase: "error",
              error: res.stage === "bind"
                ? `对话已创建，但绑定到项目「${projectName}」失败：${res.error || "未知错误"}`
                : `新建对话失败：${res.error || "未知错误"}`,
              createdId: res.id || prev.createdId,
              createdSeed: res.seed || prev.createdSeed,
            };
            pendingProjectCreateRef.current = next;
            return next;
          });
        }
        return res;
      } catch (e) {
        const msg = `新建对话失败：${e?.message || e}`;
        setPendingProjectCreate((prev) => {
          if (!prev || prev.token !== token) return prev;
          const next = { ...prev, phase: "error", error: msg };
          pendingProjectCreateRef.current = next;
          return next;
        });
        return { ok: false, error: msg };
      }
    },
    [
      coreApi,
      session?.server_base_url,
      setHistoryDropdownOpen,
      setSelectedProject,
      setDocsOpen,
      finishBoundProjectConversation,
    ],
  );

  const handleRetryPendingProjectCreate = useCallback(async () => {
    const cur = pendingProjectCreateRef.current;
    if (!cur || cur.phase !== "error") return;
    if (!cur.createdId) {
      void handleCreateProjectConversation({ id: cur.projectId, name: cur.projectName });
      return;
    }
    const token = cur.token;
    const bindingState = { ...cur, phase: "binding", error: null, active: true };
    pendingProjectCreateRef.current = bindingState;
    setPendingProjectCreate(bindingState);
    const sessionBase = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    const { bound, error } = await bindConversationToProject({
      coreApi,
      conversationId: cur.createdId,
      projectId: cur.projectId,
      sessionBase,
      buildAuthHeaders,
    });
    if (bound) {
      finishBoundProjectConversation(token, cur.createdId, cur.createdSeed);
      return;
    }
    setPendingProjectCreate((prev) => {
      if (!prev || prev.token !== token) return prev;
      const next = {
        ...prev,
        phase: "error",
        error: `对话已创建，但绑定到项目「${prev.projectName}」失败：${error?.message || error || "未知错误"}`,
      };
      pendingProjectCreateRef.current = next;
      return next;
    });
  }, [coreApi, session?.server_base_url, handleCreateProjectConversation, finishBoundProjectConversation]);
  /* ── 工作区右侧对话卡（ProjectChatDock）：Coplanner 关系的镜像 ──
     Coplanner 是「对话为主 + 工作区 companion」，这里反过来：工作区主体（项目任务图 / Docs 文档）
     为主，对话是 companion。两个工作区互斥（selectedProject 与 docsOpen 同时至多一个），故引用请求
     与「卡内活动对话」共用一份 state，谁挂载谁收。
     引用来源两处，走同一条 hostRefRequest 通道（requestId 单调自增去重，面板消费后回报清除）：
       项目页 → flowtask-core 通用 nodeContextMenuExtras（任务节点右键）
       Docs 页 → CowriterFlowDocTreeSidebar 的 rowContextMenuExtras（文档树节点右键） */
  const [workspaceRefRequest, setWorkspaceRefRequest] = useState(null);
  const workspaceRefSeqRef = useRef(0);
  /** 卡内当前激活的对话 id：同一对话若也在主聊天 tab 行里打开着，让位给卡内实例，避免两个
      实例同时 isActive（会互抢「当前 composer」注册，语音听写等会灌错输入框）。 */
  const [workspaceDockActiveConvId, setWorkspaceDockActiveConvId] = useState("");

  const requestInsertProjectTaskRef = useCallback(
    ({ taskId, projectId, title, mode }) => {
      const tid = String(taskId || "").trim();
      if (!tid) return;
      setProjectChatOpen?.(true);
      workspaceRefSeqRef.current += 1;
      setWorkspaceRefRequest({
        requestId: workspaceRefSeqRef.current,
        kind: "task",
        taskId: tid,
        projectId: String(projectId || "").trim(),
        title: String(title || "").trim(),
        mode: mode === "subtree" ? "subtree" : "task",
      });
    },
    [setProjectChatOpen],
  );

  /** Docs 页文档树行右键「引用到对话」：开卡 + 下发 flowdoc 引用请求 */
  const requestInsertDocRef = useCallback(
    ({ docId, title }) => {
      const id = String(docId || "").trim();
      if (!id) return;
      setDocsChatOpen?.(true);
      workspaceRefSeqRef.current += 1;
      setWorkspaceRefRequest({
        requestId: workspaceRefSeqRef.current,
        kind: "flowdoc",
        docId: id,
        title: String(title || "").trim(),
      });
    },
    [setDocsChatOpen],
  );

  const handleWorkspaceRefConsumed = useCallback((requestId) => {
    setWorkspaceRefRequest((cur) => (cur && cur.requestId === requestId ? null : cur));
  }, []);


  /* ── 卡内对话 → 主图聚焦（Coplanner「点任务工具卡标题跳转 / 任务卡完成自动聚焦」的镜像）──
     协议与 CoplannerPane 那条一模一样：requestId 单调自增的 focusTaskRequest 下发给
     ProjectGraphPanel，FlowChart 经 onFocusResult 回报命中/放弃，据此 resolve 卡片的 promise，
     失败时在图上飘 2s toast。 */
  const [projectGraphFocusRequest, setProjectGraphFocusRequest] = useState(null);
  const projectGraphFocusSeqRef = useRef(0);
  const projectGraphFocusResolversRef = useRef(new Map());
  const [projectGraphFocusToast, setProjectGraphFocusToast] = useState(null);
  const projectGraphFocusToastTimerRef = useRef(null);
  useEffect(
    () => () => {
      if (projectGraphFocusToastTimerRef.current) clearTimeout(projectGraphFocusToastTimerRef.current);
    },
    [],
  );

  const handleProjectGraphFocusResult = useCallback((taskId, success) => {
    const key = taskId != null ? String(taskId).trim() : "";
    if (!success) {
      const shortId = key.length > 8 ? key.slice(0, 8) : key;
      setProjectGraphFocusToast(`任务 ${shortId} 不存在或已被删除，无法聚焦`);
      if (projectGraphFocusToastTimerRef.current) clearTimeout(projectGraphFocusToastTimerRef.current);
      projectGraphFocusToastTimerRef.current = setTimeout(() => setProjectGraphFocusToast(null), 2000);
    }
    const entry = projectGraphFocusResolversRef.current.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    projectGraphFocusResolversRef.current.delete(key);
    entry.resolve(!!success);
  }, []);

  const requestProjectGraphFocus = useCallback(
    (taskId, projectId) => {
      const tid = taskId != null ? String(taskId).trim() : "";
      if (!tid) return Promise.resolve(true);
      // 任务图只在 Tasks sub-tab 挂载，先切过去（对标 Coplanner 的 setChatLayoutMode("coplanner")）
      setProjectSubTab?.("graph");
      projectGraphFocusSeqRef.current += 1;
      setProjectGraphFocusRequest({
        requestId: projectGraphFocusSeqRef.current,
        taskId: tid,
        projectId: projectId != null && String(projectId).trim() ? String(projectId).trim() : null,
      });
      return new Promise((resolve) => {
        const map = projectGraphFocusResolversRef.current;
        const prev = map.get(tid);
        if (prev) {
          clearTimeout(prev.timer);
          prev.resolve(true);
        }
        // 超时兜底：图一直没回报（切走 sub-tab 等）→ 按「未知」了结，不误弹 toast
        const timer = setTimeout(() => {
          if (map.get(tid)?.resolve === resolve) map.delete(tid);
          resolve(true);
        }, 12000);
        map.set(tid, { resolve, timer });
      });
    },
    [setProjectSubTab],
  );

  // Focus reclaimed standalone FlowTask selectedTaskId when returning from an aux window.
  useEffect(() => {
    if (!auxProjectFocusRequest?.taskId || !selectedProject) return;
    if (auxProjectFocusRequest.projectId && String(selectedProject.id) !== String(auxProjectFocusRequest.projectId)) return;
    void requestProjectGraphFocus(auxProjectFocusRequest.taskId, auxProjectFocusRequest.projectId);
    onAuxProjectFocusConsumed?.();
  }, [auxProjectFocusRequest, selectedProject, requestProjectGraphFocus, onAuxProjectFocusConsumed]);

  /** 任务节点右键菜单额外项：与 CoplannerPane 里那两项一字不差（同一业务语义，反向宿主）。 */
  const projectGraphNodeMenuExtras = useMemo(() => {
    if (!selectedProjectId) return [];
    return [
      {
        key: "insert_task_ref",
        label: "引用到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) =>
          requestInsertProjectTaskRef({
            taskId: nodeId,
            projectId: selectedProjectId,
            title: nodeData?.title,
            mode: "task",
          }),
      },
      {
        key: "insert_task_ref_subtree",
        label: "引用任务及子树到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) =>
          requestInsertProjectTaskRef({
            taskId: nodeId,
            projectId: selectedProjectId,
            title: nodeData?.title,
            mode: "subtree",
          }),
      },
    ];
  }, [selectedProjectId, requestInsertProjectTaskRef]);

  const [conversationInfoModalId, setConversationInfoModalId] = useState("");
  /** ⋯ 菜单的"复制诊断资料"二级弹框 */
  const [diagModalOpen, setDiagModalOpen] = useState(false);
  /** 续聊（fork 对话）二次确认弹窗：避免在 ⋯ 菜单误点。确认后才真正 fork。 */
  const [branchConfirmOpen, setBranchConfirmOpen] = useState(false);
  /** 重命名对话 modal（取代 Electron 不支持的 window.prompt）：{ id, title } 或 null */
  const [renameTarget, setRenameTarget] = useState(null);
  /** per-会话刷新计数：递增后拼进面板 key，强制重挂载（从服务端重新 boot，卡死自救） */
  const [refreshNonce, setRefreshNonce] = useState({});
  const { enabledByConversation: agentLoopDebug, toggle: toggleAgentLoopDebug } = useAgentLoopDebug();
  const handleRefreshConversation = useCallback(() => {
    const id = conversationId;
    if (!id) return;
    setRefreshNonce((m) => ({ ...m, [id]: (m[id] || 0) + 1 }));
  }, [conversationId]);
  const [branchForking, setBranchForking] = useState(false);

  /* 语音开关是否被其他更高优先级或同级活跃设备压制：globalVoiceAudio 收到 channel_status 控制帧后经此订阅通知 UI。 */
  const [voiceSuppressed, setVoiceSuppressed] = useState(false);
  const [voiceSuppressedBy, setVoiceSuppressedBy] = useState("");
  useEffect(() => {
    return globalVoiceAudio.onStatusChange(({ suppressed, suppressedBy }) => {
      setVoiceSuppressed(Boolean(suppressed));
      setVoiceSuppressedBy(suppressedBy || "");
    });
  }, []);

  /* 音频 WS 连接态：connecting=正在连（按钮脉冲）、disconnected=意外断开退避重连中（按钮转红）。
     globalVoiceAudio 断线自动退避重连，这里订阅其 state 变化驱动按钮外观。 */
  const [voiceConnState, setVoiceConnState] = useState("idle");
  useEffect(() => {
    return globalVoiceAudio.onStateChange(setVoiceConnState);
  }, []);

  const [audibleConversations, setAudibleConversations] = useState(() => new Set());
  useEffect(() => {
    const api = window.flopsCore?.conversationAudio;
    if (!api) return undefined;
    let alive = true;
    let revision = -1;
    const apply = (payload) => {
      if (!alive || !payload || Number(payload.revision) < revision) return;
      revision = Number(payload.revision) || 0;
      const id = String(payload.conversationId || "");
      if (!id) return;
      setAudibleConversations((prev) => {
        const next = new Set(prev);
        if (payload.audible) next.add(id); else next.delete(id);
        return next;
      });
    };
    const off = api.onChanged?.(apply);
    api.snapshot?.().then((snap) => {
      if (!alive || !snap || Number(snap.revision) < revision) return;
      revision = Number(snap.revision) || 0;
      setAudibleConversations(new Set(Object.entries(snap.conversations || {}).filter(([, value]) => value?.audible).map(([id]) => id)));
    }).catch(() => {});
    return () => { alive = false; off?.(); };
  }, []);

  /* 侧边栏回调用 useCallback 稳定引用：否则每次 ChatTab 重渲染（如流式 token）都会
     生成新函数，使 memo 化的 ConversationSidebar 失效、连带其所有行重渲染。 */
  const handleSidebarRename = useCallback((id) => {
    const cur = String(conversationList.find((c) => c.id === id)?.title || '').trim();
    setRenameTarget({ id, title: cur });
  }, [conversationList]);
  const handleSidebarClose = useCallback(() => {
    setHistoryDropdownOpen(false);
  }, [setHistoryDropdownOpen]);

  /* 快捷键打开侧边栏时保存原焦点，供 Esc / Command+` 关闭时恢复。 */
  const sidebarSearchRef = useRef(null);
  const sidebarPrevFocusRef = useRef(null);
  const sidebarRestorePendingRef = useRef(false);

  /** Cmd+数字、Cmd+←→ 与手机手柄共用的顺序基准：折叠的 tab 收起了不占序号——数的是「tab 行里正常显示的第几个」，
   *  与眼睛看到的顺序一致。数字、相邻跳转与角标共用这一份未折叠列表。 */
  const numberedConversations = useMemo(
    () => conversationList.filter((c) => !c.collapsed),
    [conversationList],
  );

  /** 手机录音页左侧手柄左右推 → 切换已打开对话（SSE event=navigate, axis=x）。
   *  与上面 Cmd+←→ 同一套语义：跳过折叠项、两端不循环。刻意不跟键盘处理器
   *  合并 —— 那边还要排掉工作区导航的修饰键（⌘⇧ / Alt+Shift）并管 preventDefault，
   *  掺进来只会互相牵制。
   *  ChatTab 是单例，无需 isActive 门控；conversationList / conversationId 变化时重新注册
   *  （store 侧只是给 ref 赋值，代价可忽略）。 */
  const { setActiveSwitcher, clearActiveSwitcher } = useRemoteMicRegistry();
  const remoteMicSwitch = useCallback(
    (delta) => {
      const next = adjacentConversation(numberedConversations, conversationId, delta, conversationList);
      if (next) openOrSelectConversation(next.id, next);
    },
    [numberedConversations, conversationList, conversationId, openOrSelectConversation],
  );
  useEffect(() => {
    setActiveSwitcher(remoteMicSwitch);
    return () => clearActiveSwitcher(remoteMicSwitch);
  }, [remoteMicSwitch, setActiveSwitcher, clearActiveSwitcher]);

  /** 按住对话层修饰键（mac ⌘ / Windows Alt）期间在 tab 上显示数字与相邻箭头角标（松开即消失）。
   *  数字跳转由 dispatcher 统一处理；改过键的动作不再显示默认数字角标。 */
  const [cmdBadgeVisible, setCmdBadgeVisible] = useState(false);
  const { getBinding } = useKeymap();
  const tabBadges = cmdBadgeVisible ? conversationTabBadges(numberedConversations, conversationId, getBinding, conversationList) : null;
  useShortcutScope('chat', !hidden);
  const [sidebarProjectHighlighted, setSidebarProjectHighlighted] = useState(false);
  const canCollapse = !hidden && !selectedProject && !docsOpen && !!conversationId;
  useShortcut('chat.tab.collapse', () => toggleConversationTabCollapsed?.(conversationId, true), canCollapse);
  useShortcut(
    'chat.tab.expand',
    () => toggleConversationTabCollapsed?.(conversationId, false),
    canCollapse && !sidebarProjectHighlighted,
  );
  useShortcut('chat.refresh', () => handleRefreshConversation(), !hidden);
  const handleFocusComposerShortcut = useCallback(() => {
    if (chatHiddenRef.current) return;
    activeComposerFocusRegistry.focusActive({
      isBlocked: () =>
        hasBlockingComposerFocusOverlay(document, {
          isEscClaimActive,
          hasVisibleAriaModal,
        }),
      reclaimNativeFocus: () => coreApi?.browser?.focusChatComposer?.(),
    });
  }, [coreApi]);
  useShortcut('chat.composer.focus', handleFocusComposerShortcut, !hidden && !bootRestoring && !restoreError);
  useEffect(() => {
    if(hidden) return;
    const cleanups = Array.from({length:9}, (_,i) => dispatcher.register(`chat.tab.select.${i+1}`, () => {
      const c = numberedConversations[i];
      if(c) openOrSelectConversation(c.id,c);
    }));
    return () => cleanups.forEach(fn => fn());
  },[hidden,numberedConversations,openOrSelectConversation]);


  /** 对话层 + 数字 1-9 跳转到第 N 个已打开对话（mac ⌘、Windows Alt；顺序 = numberedConversations） */
  useEffect(() => {
    const onKey = (e) => {
      // 对话层修饰键：mac ⌘ / Windows Alt，且已排掉工作区层多按的那颗（见 navModifiers.js）。
      // 不排的话工作区的组合会连带点亮对话角标、甚至被下面的数字跳转吃掉。
      const held = isConversationNavModifier(e);
      // 按住 Shift 或存在可见模态框时不出对话/侧栏角标：Shift+数字在 mac 上是 !@#$…，
      // 模态框打开时后台入口也不可直接触发。
      setCmdBadgeVisible(!hasVisibleAriaModal() && held && !e.shiftKey);

    };
    // 松开修饰键的那个 keyup 自身 metaKey/altKey 已为 false（修饰键 keyup 反映的是键后状态），
    // 故这里同样只看修饰键状态，无需按 e.key 分辨是哪颗键。
    const onKeyUp = (e) => setCmdBadgeVisible(!hasVisibleAriaModal() && isConversationNavModifier(e) && !e.shiftKey);
    // Cmd+Tab 切走 / 焦点进 WebContentsView / 原生菜单弹出时 keyup 收不到（本仓 Esc 按住态踩过），
    // blur 兜底清角标，否则回来后角标永久挂着。
    const onBlur = () => setCmdBadgeVisible(false);
    const onVisibility = () => { if (document.hidden) setCmdBadgeVisible(false); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [numberedConversations, openOrSelectConversation]);

  useEffect(() => {
    if (hidden) setCmdBadgeVisible(false);
  }, [hidden]);


  /* 「对话信息」是 ChatTab 内嵌 overlay（无 aria-modal），在这里认领 Esc；
     其余浮层各自认领（useEscClaim）或带 aria-modal 由 DOM 兜底覆盖。 */
  useEscClaim(!!conversationInfoModalId);

  /** 全局侧栏开关：全平台支持单按 Esc（Windows 语义：冒泡阶段监听、尊重 defaultPrevented/IME/
   *  useEscClaim/aria-modal；关着时 keyup 打开，开着时 keydown 立刻收起且 500ms 内双击清空项目/
   *  Docs 工作区）；macOS 同时保留捕获阶段的 Command+物理 ` 切换与按住加数字 1-9 直切项目。 */
  const chatHiddenRef = useRef(hidden);
  chatHiddenRef.current = hidden;
  const historyDropdownOpenRef = useRef(historyDropdownOpen);
  historyDropdownOpenRef.current = historyDropdownOpen;
  const onClearWorkspaceRef = useRef(onClearWorkspace);
  onClearWorkspaceRef.current = onClearWorkspace;
  useEffect(() => {
    const isBlocked = () => isEscClaimActive() || hasVisibleAriaModal();
    let cancelPendingSidebarFindCue = null;
    const clearSidebarFindCue = () => {
      cancelPendingSidebarFindCue?.();
      cancelPendingSidebarFindCue = null;
      clearShortcutFocusCue(sidebarSearchRef.current?.closest?.(".conv-sidebar-search"));
    };
    const controller = createSidebarShortcutController({
      mac: isMac(),
      isOpen: () => historyDropdownOpenRef.current,
      isBlocked: () => chatHiddenRef.current || isBlocked(),
      isProjectJumpConsumed: () => !!projectJumpEscConsumedRef?.current,
      onArm: () => {
        sidebarPrevFocusRef.current = document.activeElement;
      },
      onOpen: () => {
        setHistoryDropdownOpen(true);
      },
      onClose: () => {
        clearSidebarFindCue();
        sidebarRestorePendingRef.current = true;
        setHistoryDropdownOpen(false);
      },
      onDoubleEscClose: () => {
        onClearWorkspaceRef.current?.();
      },
    });
    const unmountFind = mountSidebarFindShortcut(window, {
      platform: coreApi?.platform,
      isBlocked: () => chatHiddenRef.current || !sidebarSearchRef.current ||
        isBlocked() || !!document.querySelector("dialog:modal"),
      isOwnedEvent: (event) => {
        if (!historyDropdownOpenRef.current) return false;
        const input = sidebarSearchRef.current;
        const root = historyDropdownRef?.current;
        const active = document.activeElement;
        if (isSidebarSearchFocused({ isOpen: true, searchInput: input, activeElement: active, eventTarget: event?.target })) {
          return true;
        }
        return Boolean(
          root &&
          ((active && root.contains(active)) ||
            (typeof Node !== "undefined" && event?.target instanceof Node && root.contains(event.target))),
        );
      },
      onFind: (event) => {
        const action = resolveSidebarFindAction({
          isOpen: historyDropdownOpenRef.current,
          searchInput: sidebarSearchRef.current,
          activeElement: document.activeElement,
          eventTarget: event?.target,
        });
        if (action === "open") {
          clearSidebarFindCue();
          controller.openForFind();
          cancelPendingSidebarFindCue = scheduleShortcutFocusCueOnFocus({
            getFocusTarget: () => sidebarSearchRef.current,
            getCueTarget: () => sidebarSearchRef.current?.closest?.(".conv-sidebar-search"),
          });
        } else if (action === "close") {
          clearSidebarFindCue();
          controller.closeForFind();
        } else {
          cancelPendingSidebarFindCue?.();
          cancelPendingSidebarFindCue = null;
          focusAndTriggerShortcutCue(
            sidebarSearchRef.current,
            sidebarSearchRef.current?.closest?.(".conv-sidebar-search"),
          );
        }
      },
    });
    window.addEventListener('keydown', controller.onCaptureKeyDown, true);
    window.addEventListener('keyup', controller.onCaptureKeyUp, true);
    window.addEventListener('keydown', controller.onBubbleKeyDown, false);
    window.addEventListener('keyup', controller.onBubbleKeyUp, false);
    window.addEventListener('blur', controller.clear);
    return () => {
      clearSidebarFindCue();
      unmountFind();
      window.removeEventListener('keydown', controller.onCaptureKeyDown, true);
      window.removeEventListener('keyup', controller.onCaptureKeyUp, true);
      window.removeEventListener('keydown', controller.onBubbleKeyDown, false);
      window.removeEventListener('keyup', controller.onBubbleKeyUp, false);
      window.removeEventListener('blur', controller.clear);
    };
  }, [setHistoryDropdownOpen, projectJumpEscConsumedRef, coreApi?.platform]);

  /** Esc / Command+` 关闭侧边栏后，把焦点还给打开前聚焦的元素（CoBrowser WebContentsView
      或对话输入框/文档编辑器等）；若通过选中会话/项目关闭，则清掉旧的 CoBrowser 焦点记录。
      useEffect 在 DOM commit 后跑，此时侧边栏搜索框已卸载，focus 不会被它再抢走。 */
  useEffect(() => {
    if (historyDropdownOpen) return;
    clearShortcutFocusCue(sidebarSearchRef.current?.closest?.(".conv-sidebar-search"));
    const shouldRestore = sidebarRestorePendingRef.current;
    sidebarRestorePendingRef.current = false;
    const el = sidebarPrevFocusRef.current;
    sidebarPrevFocusRef.current = null;
    if (!shouldRestore) {
      Promise.resolve(coreApi?.browser?.clearSidebarFocus?.()).catch(() => {});
      return;
    }
    const restoreDomFocus = () => {
      if (el && typeof el.focus === 'function' && document.contains(el)) {
        el.focus();
      }
    };
    const restoreWebView = coreApi?.browser?.restoreSidebarFocus;
    if (typeof restoreWebView === 'function') {
      Promise.resolve(restoreWebView()).then(
        (res) => { if (!res?.restored) restoreDomFocus(); },
        () => restoreDomFocus(),
      );
    } else {
      restoreDomFocus();
    }
  }, [historyDropdownOpen, coreApi]);

  /** 顶部 tab 行：把竖直滚轮映射成横向滚动。
      Chromium/Electron 不会把 deltaY 自动转成横向滚动——只会沿祖先链找竖直可滚元素，
      导致横向-only 容器的鼠标滚轮失灵。这里手动 scrollLeft += delta。
      必须用原生 non-passive 监听：React 的 onWheel 在 root 上按 passive 注册，
      其中 preventDefault 无效（还会告警）；用原生监听才能吃掉事件不冒泡去滚外层。
      用 callback ref + state 跟踪真实挂载节点，避免启动期 bootRestoring/restoreError
      早返回导致首次 effect 时 ref 为空、恢复完成后依赖未变从而漏挂监听。 */
  const [tabsWrapEl, setTabsWrapEl] = useState(null);
  useEffect(() => {
    const el = tabsWrapEl;
    if (!el) return undefined;
    const onWheel = (e) => {
      if (e.ctrlKey || e.metaKey) return; // 保留触控板双指缩放与 macOS Command+滚轮预选对话
      if (el.scrollWidth <= el.clientWidth + 1) return; // 无横向溢出，放行
      // 横向主导（触控板横滑 / 支持横向的滚轮 / 系统已转成 deltaX 的 Shift+滚轮）交给浏览器原生横向滚动
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (!e.deltaY) return;
      const unit =
        e.deltaMode === 1
          ? 16
          : e.deltaMode === 2
            ? Math.max(el.clientWidth, 120)
            : 1;
      el.scrollLeft += e.deltaY * unit;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [tabsWrapEl]);

  /** 顶部 tab 拖拽排序 + 拖入 composer 引用（共享 tabDragSession 状态机）：
   *  - 排序指示线与落点同源（均为 session.lastValidReorder），整条轨道含缝隙/尾空白统一按几何判定；
   *  - 离开轨道不丢最近有效落点，松手在窗内非 composer 区仍按白线位置落位；
   *  - 拖入 composer 激活光标时隐藏顶部白线，离开 composer 立刻恢复原白线，在 composer 内松手只插引用不重排。 */
  const conversationListRef = useRef(conversationList);
  conversationListRef.current = conversationList;
  const tabsTrackRef = useRef(null);
  const tabDragIdRef = useRef(null);
  const tabDragSessionIdRef = useRef(null);
  const [tabDragId, setTabDragId] = useState(null); // 拖拽源 tab（置半透明）
  const [tabDropIndicatorLeft, setTabDropIndicatorLeft] = useState(null); // 独立插入指示线 left（px）

  const tabAutoScrollRef = useRef({ timer: null, dir: 0 });
  const stopTabAutoScroll = useCallback(() => {
    const s = tabAutoScrollRef.current;
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
    s.dir = 0;
  }, []);
  const updateTabAutoScroll = useCallback(
    (clientX) => {
      const scrollEl = tabsWrapEl;
      let dir = 0;
      if (scrollEl && scrollEl.scrollWidth > scrollEl.clientWidth + 1) {
        const rect = scrollEl.getBoundingClientRect();
        if (clientX < rect.left + 36) dir = -1;
        else if (clientX > rect.right - 36) dir = 1;
      }
      const s = tabAutoScrollRef.current;
      if (dir === s.dir) return;
      stopTabAutoScroll();
      if (!dir) return;
      s.dir = dir;
      s.timer = setInterval(() => {
        if (scrollEl) scrollEl.scrollLeft += dir * 8;
      }, 16);
    },
    [tabsWrapEl, stopTabAutoScroll],
  );
  useEffect(() => () => {
    stopTabAutoScroll();
    if (tabDragSessionIdRef.current != null) {
      tabDragSession.endSession(tabDragSessionIdRef.current);
      tabDragSessionIdRef.current = null;
    }
  }, [stopTabAutoScroll]);

  const handleTabDragStart = useCallback(
    (e, conv) => {
      const id = String(conv?.id || "").trim();
      if (!id) return;
      tabDragIdRef.current = id;
      setTabDragId(id);
      e.dataTransfer.setData(TAB_DRAG_MIMES.CONVERSATION, id);
      e.dataTransfer.effectAllowed = "copyMove";
      const sessionId = tabDragSession.startSession({
        sourceKind: "conversation",
        mime: TAB_DRAG_MIMES.CONVERSATION,
        dragItemId: id,
        refDescriptor: {
          kind: "conversation_full",
          conversationId: id,
          title: String(conv?.title || ""),
          encrypted: Boolean(conv?.encrypted),
        },
        onCommitReorder: (slot) => {
          const list = conversationListRef.current || [];
          if (!slot || typeof slot.index !== "number" || !list.length) return;
          const insertIndex = Math.max(0, Math.min(slot.index, list.length));
          if (insertIndex < list.length) {
            reorderConversationTab?.(id, list[insertIndex].id, false);
          } else {
            reorderConversationTab?.(id, list[list.length - 1].id, true);
          }
        },
        onSyncVisual: () => {
          const visible = tabDragSession.getVisibleReorderTarget(sessionId);
          setTabDropIndicatorLeft(visible ? visible.left : null);
        },
        onEnd: () => {
          if (tabDragSessionIdRef.current === sessionId) {
            tabDragSessionIdRef.current = null;
          }
          tabDragIdRef.current = null;
          setTabDragId(null);
          setTabDropIndicatorLeft(null);
          stopTabAutoScroll();
        },
      });
      tabDragSessionIdRef.current = sessionId;
    },
    [reorderConversationTab, stopTabAutoScroll],
  );

  const handleTabDragEnd = useCallback(() => {
    const sessionId = tabDragSessionIdRef.current;
    if (sessionId != null) {
      tabDragSession.endSession(sessionId);
    } else {
      tabDragIdRef.current = null;
      setTabDragId(null);
      setTabDropIndicatorLeft(null);
      stopTabAutoScroll();
    }
  }, [stopTabAutoScroll]);

  const handleTabsTrackDragOver = useCallback(
    (e) => {
      const sessionId = tabDragSessionIdRef.current;
      if (sessionId == null) return; // 只接受本顶栏 tab 拖拽，忽略外部文件/其他区域 tab
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      const track = tabsTrackRef.current;
      if (!track) return;
      const tabEls = Array.from(track.querySelectorAll(".conversation-tab"));
      if (!tabEls.length) return;
      const rects = tabEls.map((el) => el.getBoundingClientRect());
      const fromIndex = tabEls.findIndex((el) => el.dataset.tabId === tabDragIdRef.current);
      const slot = computeTabReorderSlot({
        rects,
        fromIndex,
        clientX: e.clientX,
        trackLeft: track.getBoundingClientRect().left,
        indicatorWidth: 2,
      });
      tabDragSession.setReorderTarget(sessionId, slot);
      updateTabAutoScroll(e.clientX);
    },
    [updateTabAutoScroll],
  );

  const handleTabsTrackDragLeave = useCallback(
    (e) => {
      const rt = e.relatedTarget;
      if (rt && e.currentTarget.contains(rt)) return;
      // 离开轨道不清空已激活的排序落点，仅停自动滚动
      stopTabAutoScroll();
    },
    [stopTabAutoScroll],
  );

  const handleTabsTrackDrop = useCallback((e) => {
    const sessionId = tabDragSessionIdRef.current;
    if (sessionId == null) return;
    e.preventDefault();
    e.stopPropagation();
    tabDragSession.commitReorder(sessionId);
  }, []);

  /** 顶部 tab hover 详情卡：延迟打开，扫过 tab 行时不闪；卡片本身 pointer-events:none，
   * 所以离开 tab 就立刻收起，绝不挡住下面正文的点击。 */
  const tabHoverTimerRef = useRef(null);
  const [tabHoverCard, setTabHoverCard] = useState(null); // { id, left, top }
  const [tabHoverNow, setTabHoverNow] = useState(() => Date.now());
  const clearTabHoverTimer = useCallback(() => {
    if (tabHoverTimerRef.current) {
      window.clearTimeout(tabHoverTimerRef.current);
      tabHoverTimerRef.current = null;
    }
  }, []);
  const scheduleTabHoverCard = useCallback(
    (event, id) => {
      clearTabHoverTimer();
      const rect = event.currentTarget.getBoundingClientRect();
      const left = rect.left;
      const top = rect.bottom + 8;
      tabHoverTimerRef.current = window.setTimeout(() => {
        tabHoverTimerRef.current = null;
        setTabHoverCard({ id, left, top });
      }, TAB_HOVER_DELAY_MS);
    },
    [clearTabHoverTimer],
  );
  const scheduleTabHoverCardForElement = useCallback(
    (element, id) => {
      clearTabHoverTimer();
      setTabHoverCard(null);
      if (!element || !id) return;
      tabHoverTimerRef.current = window.setTimeout(() => {
        tabHoverTimerRef.current = null;
        if (!element.isConnected) return;
        const rect = element.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        setTabHoverCard({ id, left: rect.left, top: rect.bottom + 8 });
      }, TAB_HOVER_DELAY_MS);
    },
    [clearTabHoverTimer],
  );
  const hideTabHoverCard = useCallback(() => {
    clearTabHoverTimer();
    setTabHoverCard(null);
  }, [clearTabHoverTimer]);
  useEffect(
    () => () => clearTabHoverTimer(),
    [clearTabHoverTimer],
  );
  useEffect(() => {
    if (!tabHoverCard) return undefined;
    setTabHoverNow(Date.now());
    const timer = window.setInterval(() => setTabHoverNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [tabHoverCard]);
  const hoveredConversation = tabHoverCard
    ? conversationList.find((c) => c.id === tabHoverCard.id) || null
    : null;
  const hoveredTasks = useMemo(() => {
    if (!hoveredConversation) return [];
    return Object.entries(panelRunningTasksById?.[hoveredConversation.id] || {}).map(
      ([taskId, task]) => ({
        id: taskId,
        ...(task && typeof task === "object" ? task : {}),
      }),
    );
  }, [hoveredConversation, panelRunningTasksById]);
  const [hoveredTaskDetails, setHoveredTaskDetails] = useState(null);
  useEffect(() => {
    if (!hoveredConversation || !hoveredTasks.length) return undefined;
    let cancelled = false;
    loadConversationHoverTasks(coreApi, hoveredConversation.id, hoveredTasks).then((tasks) => {
      if (!cancelled) setHoveredTaskDetails({ source: hoveredTasks, tasks });
    });
    return () => { cancelled = true; };
  }, [coreApi, hoveredConversation, hoveredTasks]);

  /** tab 右键菜单是否压在内建浏览器（cobrowser）原生视图上——原生 WebContentsView 永远合成在
   *  DOM 之上，菜单不主动认领遮挡就会被网页整个吃掉（见 lib/browserOcclusionRegistry.js 头注释，
   *  这个场景当初就是它的设计初衷）。菜单不像 hover 卡片那样 pointer-events:none，理论上能被
   *  nativeViewportVisibility 的 elementsFromPoint 探测到，但那边只在锚点自身的 5 个采样点上找，
   *  菜单从右键落点弹出、尺寸小，很容易一个点都不落在锚点上——量出菜单真实矩形主动判重叠更可靠。
   *  无重叠时 contextMenuOverlapsCobrowser 恒 false，零成本。 */
  const [contextMenuOverlapsCobrowser, setContextMenuOverlapsCobrowser] = useState(false);
  useLayoutEffect(() => {
    if (!tabContextMenu) {
      setContextMenuOverlapsCobrowser(false);
      return undefined;
    }
    const measure = () => {
      const el = tabContextMenuRef?.current;
      if (!el) return;
      // 锚点元素可能已随标签关闭而卸载：直接收起菜单，避免菜单停在旧位置。
      const anchor = tabContextMenu.anchor;
      if (anchor && !anchor.isConnected) {
        setTabContextMenu(null);
        return;
      }
      // 每次重取锚点位置（而非用点击时的死坐标）：标签栏横向滚动/窗口变化时菜单跟着标签走。
      const aRect = anchor ? anchor.getBoundingClientRect() : null;
      const desiredX = aRect ? aRect.left : tabContextMenu.x;
      const desiredY = aRect ? aRect.bottom + 4 : tabContextMenu.y;
      const rect = el.getBoundingClientRect();
      el.style.left = `${Math.max(8, Math.min(desiredX, window.innerWidth - rect.width - 8))}px`;
      el.style.top = `${Math.max(8, Math.min(desiredY, window.innerHeight - rect.height - 8))}px`;
      setContextMenuOverlapsCobrowser(anyCobrowserAnchorOverlaps(el.getBoundingClientRect()));
    };
    measure();
    window.addEventListener("resize", measure);
    // 捕获阶段监听滚动：标签栏自身横向滚动（以及任何祖先滚动）都能让菜单跟随。
    window.addEventListener("scroll", measure, true);
    // 菜单开着期间 cobrowser 锚点仍可能挪动（侧边栏切换等与菜单无关的操作）；菜单存活期短，
    // 轮询兜底代价可忽略（与 hover 卡片同一取舍）。
    const poll = window.setInterval(measure, 300);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      window.clearInterval(poll);
    };
  }, [tabContextMenu, tabContextMenuRef]);
  useBrowserOcclusionClaim(contextMenuOverlapsCobrowser);
  /** 「在新对话续聊」二次确认弹窗打开期间主动认领内建浏览器遮挡，防止原生 WebContentsView 盖住弹窗；
   *  与上面右键菜单各自持有一条独立 claimId，多浮层叠加关闭时互不提前释放。 */
  useBrowserOcclusionClaim(branchConfirmOpen);

  /** 当前激活的对话对象（驱动 header ⋯ 菜单 + 诊断弹框 + 续聊）。 */
  const activeConversation =
    conversationList.find((c) => c.id === conversationId) || null;

  const desktopRealtimeKeysRef = useRef(null);
  if (!desktopRealtimeKeysRef.current) {
    desktopRealtimeKeysRef.current = createDesktopRealtimeKeyManager();
  }
  const [realtimeSyncNonceById, setRealtimeSyncNonceById] = useState({});
  const desktopServerBaseUrl = String(session?.server_base_url || "").trim().replace(/\/+$/, "");
  const desktopUserId = String(session?.user_id || session?.user?.id || "").trim();
  const desktopAccessToken = String(session?.access_token || "").trim();
  const desktopApiBase = desktopServerBaseUrl ? `${desktopServerBaseUrl}/api` : "/api";

  // Synchronously clear K_agent / K_conv / agentProfile / transportPubkey caches on logout, userId, or server switch
  useEffect(() => {
    desktopRealtimeKeysRef.current?.syncScope({
      authenticated: Boolean(session && desktopServerBaseUrl && desktopUserId),
      serverBaseUrl: desktopServerBaseUrl,
      userId: desktopUserId,
    });
  }, [session, desktopServerBaseUrl, desktopUserId]);

  useEffect(() => {
    return () => {
      desktopRealtimeKeysRef.current?.resetAll();
    };
  }, []);

  const getDesktopRealtimeFetchInit = useCallback((baseInit = {}) => {
    const headers = {
      "Content-Type": "application/json",
      ...(baseInit.headers || {}),
    };
    if (desktopAccessToken) {
      headers.Authorization = `Bearer ${desktopAccessToken}`;
    }
    return { ...baseInit, headers };
  }, [desktopAccessToken]);

  const resolveDesktopRealtimeKeys = useCallback(async ({
    conversationId: targetCid,
    encrypted: isEnc,
    boundAgentId,
  }) => {
    return desktopRealtimeKeysRef.current.resolveKeys({
      conversationId: targetCid,
      encrypted: isEnc,
      boundAgentId,
      session,
      conversationList,
      coreApi,
      apiBase: desktopApiBase,
      serverBaseUrl: desktopServerBaseUrl,
      getFetchInit: getDesktopRealtimeFetchInit,
    });
  }, [conversationList, coreApi, desktopApiBase, desktopServerBaseUrl, getDesktopRealtimeFetchInit, session]);

  const acquireDesktopRealtimeMicGuard = useCallback((holderId) => {
    globalVoiceAudio.acquireMicGuard(holderId);
  }, []);

  const releaseDesktopRealtimeMicGuard = useCallback((holderId) => {
    globalVoiceAudio.releaseMicGuard(holderId);
  }, []);

  const handleDesktopRealtimeReload = useCallback((targetCid, { reason } = {}) => {
    if (!targetCid) return;
    // In-place canonical reload (preserves composer draft & scroll position; no remount!)
    if (reason === "write_back" || reason === "call_ended" || reason === "remote_end") {
      setRealtimeSyncNonceById((m) => ({ ...m, [targetCid]: (m[targetCid] || 0) + 1 }));
    }
  }, []);

  const handleDesktopRealtimeNavigate = useCallback((targetCid) => {
    if (!targetCid) return;
    if (typeof onReturnToChatTab === "function") onReturnToChatTab();
    if (typeof onClearWorkspace === "function") onClearWorkspace();
    const conv = conversationList.find((c) => String(c.id) === String(targetCid));
    openOrSelectConversation(targetCid, conv);
  }, [conversationList, onClearWorkspace, onReturnToChatTab, openOrSelectConversation]);

  const realtimeCall = useRealtimeCall({
    authenticated: Boolean(session && desktopServerBaseUrl && desktopAccessToken),
    userId: session?.user_id || session?.user?.id || "",
    viewingConversationId: conversationId || null,
    viewingConversation: activeConversation,
    apiBase: desktopApiBase,
    serverBaseUrl: desktopServerBaseUrl,
    accessToken: desktopAccessToken,
    getFetchInit: getDesktopRealtimeFetchInit,
    resolveCallKeys: resolveDesktopRealtimeKeys,
    acquireMicGuard: acquireDesktopRealtimeMicGuard,
    releaseMicGuard: releaseDesktopRealtimeMicGuard,
    getPreferredMicDeviceId,
    providerKeyStatus: modelContextConfig?.provider_key_status || null,
    onReloadConversation: handleDesktopRealtimeReload,
    onNavigateToConversation: handleDesktopRealtimeNavigate,
  });
  useBrowserOcclusionClaim(Boolean(realtimeCall.isCallLive && (hidden || workspaceActive)));

  const realtimeGestureArgsRef = useRef(null);
  realtimeGestureArgsRef.current = {
    conversationId: conversationId || null,
    conversation: activeConversation,
    normalTurnActive: Boolean(conversationId && panelStreamingById?.[conversationId]),
    providerKeyStatus: modelContextConfig?.provider_key_status || null,
    startCallFromGesture: realtimeCall.startCallFromGesture,
    toggleMute: realtimeCall.toggleMute,
  };
  const handleSlideLockRealtimeCall = useCallback((overrideCid = null, extraOpts = null) => {
    const cur = realtimeGestureArgsRef.current;
    if (!cur?.startCallFromGesture) return;
    const cid = overrideCid !== null ? overrideCid : cur.conversationId;
    const conv = cid
      ? (conversationList.find((c) => String(c.id) === String(cid)) || cur.conversation)
      : null;
    cur.startCallFromGesture({
      ...(extraOpts && typeof extraOpts === "object" ? extraOpts : {}),
      conversationId: cid || "",
      conversation: conv,
      normalTurnActive: Boolean(cid && panelStreamingById?.[cid]),
      providerKeyStatus: cur.providerKeyStatus,
    });
  }, [conversationList, panelStreamingById]);
  const handleRealtimePanelStart = useCallback(
    (extraOpts = {}) => handleSlideLockRealtimeCall(null, extraOpts),
    [handleSlideLockRealtimeCall],
  );
  const handleToggleRealtimeMuteStable = useCallback(() => {
    realtimeGestureArgsRef.current?.toggleMute?.();
  }, []);
  const realtimeComposerBridge = useMemo(
    () => ({
      onSlideLockRealtimeCall: handleSlideLockRealtimeCall,
      isCallLive: realtimeCall.isCallLive,
      boundConversationId: realtimeCall.boundConversationId,
      muted: Boolean(realtimeCall.callState?.muted),
      onToggleMute: handleToggleRealtimeMuteStable,
    }),
    [
      handleSlideLockRealtimeCall,
      realtimeCall.isCallLive,
      realtimeCall.boundConversationId,
      realtimeCall.callState?.muted,
      handleToggleRealtimeMuteStable,
    ],
  );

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
        openOrSelectConversation(newId, newConv);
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

  /** 两个工作区对话卡共用的一包 ChatConversationPanel 公共 props（模型 / agent 菜单等） */
  const conversationTitleById = useMemo(() => {
    const map = new Map();
    const ingest = (arr) => {
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i += 1) {
        const item = arr[i];
        const cid = String(item?.id ?? "").trim();
        const title = typeof item?.title === "string" ? item.title.trim() : "";
        if (cid && title) map.set(cid, title);
      }
    };
    ingest(historyList);
    ingest(conversationList);
    return map;
  }, [historyList, conversationList]);

  const dockPanelProps = useMemo(
    () => ({
      panelRunningTasksById,
      conversationTitleById,
      modelMenuRef,
      modelMenuOpen,
      setModelMenuOpen: handleModelMenuOpenChange,
      agentMenuRef,
      agentMenuOpen,
      setAgentMenuOpen: handleAgentMenuOpenChange,
      selectedModel,
      selectedModelLabel,
      effectiveModelOptions,
      modelPriceReference,
      showModelPriceInDropdown,
      handleSelectModel,
      showTokenUsageInChat,
      usageCurrencyDisplay,
      modelThinkingStrengths,
      modelSpeedModes,
      modelCapabilities,
      modelContextConfig,
      hideShortThinking,
      midGenerationSendMode,
      directSubagentComposerMode,
      ttsAutoplay,
      composerFocusTickle,
      onOpenDeviceSettings,
      onOpenExecutorSettings,
      runtimeUp,
      localDeviceId,
      onRefreshRuntimeInfo,
      realtimeComposer: realtimeComposerBridge,
    }),
    [
      panelRunningTasksById,
      conversationTitleById,
      modelMenuRef,
      modelMenuOpen,
      handleModelMenuOpenChange,
      agentMenuRef,
      agentMenuOpen,
      handleAgentMenuOpenChange,
      selectedModel,
      selectedModelLabel,
      effectiveModelOptions,
      modelPriceReference,
      showModelPriceInDropdown,
      handleSelectModel,
      showTokenUsageInChat,
      usageCurrencyDisplay,
      modelThinkingStrengths,
      modelSpeedModes,
      modelCapabilities,
      modelContextConfig,
      hideShortThinking,
      midGenerationSendMode,
      directSubagentComposerMode,
      ttsAutoplay,
      composerFocusTickle,
      onOpenDeviceSettings,
      onOpenExecutorSettings,
      runtimeUp,
      localDeviceId,
      onRefreshRuntimeInfo,
      realtimeComposerBridge,
    ],
  );

  const conversationInfoSummary =
    conversationInfoModalId && conversationList.length > 0
      ? conversationList.find((c) => c.id === conversationInfoModalId) || null
      : null;

  /* 「全部对话」改为左侧抽屉侧边栏（见 ConversationSidebar），不再走 overlay。
     overlay 现仅服务「对话信息」摘要面板：以 overlay 形式叠在 chat-tab-layout 之上，
     避免卸载下面的 ChatConversationPanel（否则欢迎面板草稿、各 panel 本地 UI state 会丢）。 */
  const overlayActive = Boolean(conversationInfoSummary);

  /* B1：欢迎槽位渲染条件：要么欢迎面板已适配 cid（panelId 是 cid），要么 conversationList 为空（panelId 仍为 ""）。
     bootRestoring 期间（启动恢复已打开对话中）先不渲染欢迎槽位，避免闪现欢迎页 + 起头入场动画。 */
  const showWelcomeSlot =
    !restoreError && !bootRestoring && (Boolean(welcomeAdoptedCid) || conversationList.length === 0);
  /* 欢迎槽位接管 welcomeAdoptedCid 这条 tab，map 时跳过它 */
  const visibleConvList = welcomeAdoptedCid
    ? conversationList.filter((c) => c.id !== welcomeAdoptedCid)
    : conversationList;
  const welcomeSlotKey = `welcome-slot-${welcomeSlotInstance}`;
  const pendingTabActive = Boolean(pendingProjectCreate?.active) && !workspaceActive;
  const welcomeSlotIsActive = !pendingTabActive && (
    welcomeAdoptedCid
      ? welcomeAdoptedCid === conversationId
      : !String(conversationId || "").trim()
  );

  /* 全局 TTS 音频：整个 app 一条 /api/ws/audio/global（取代每 panel 各连一条）。
     开关开且有 session → 连；上报全部已打开对话（含欢迎槽位已认领的 welcomeAdoptedCid）为兴趣集。
     后端优先级裁决：Mobile 在场时根本不推给 Desktop，这里连着也静默。 */
  const openTabIdsKey = conversationList.map((c) => c.id).join(",");
  /** composer 性能诊断上下文（默认关闭时是一次廉价合并，见 lib/composerPerfDebug.js） */
  useEffect(() => {
    composerPerfDebug.setContextSnapshot({ openTabCount: visibleConvList.length });
  }, [visibleConvList.length]);
  const voiceDeviceId = String(localDeviceId || session?.device_id || lsGet("deviceId", "") || "").trim();
  useEffect(() => {
    if (ttsAutoplay && session?.access_token) {
      globalVoiceAudio.connect({
        token: session.access_token,
        serverBaseUrl: session.server_base_url,
        deviceId: voiceDeviceId,
      });
    } else {
      globalVoiceAudio.disconnect();
    }
  }, [ttsAutoplay, session?.access_token, session?.server_base_url, voiceDeviceId]);
  useEffect(() => {
    if (!ttsAutoplay) return undefined;
    const onFocus = () => globalVoiceAudio.notifyActive();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [ttsAutoplay]);
  useEffect(() => {
    globalVoiceAudio.setInterest(openTabIdsKey ? openTabIdsKey.split(",") : []);
  }, [openTabIdsKey]);
  useEffect(() => {
    globalVoiceAudio.setFocusedConversation(conversationId || "");
  }, [conversationId]);

  const swipeRootRef = useRef(null);
  const tabPreviewActive = !hidden && !workspaceActive && !overlayActive && !restoreError && !bootRestoring;
  /** 主对话面板区（.chat-panels-stack）此刻是否真正可见且可交互（未 hidden / 未被项目或 Docs 工作区 display:none / 未被 overlay inert / 未被 App 全屏弹窗遮挡） */
  const chatPanelsSurfaceVisible = tabPreviewActive && !appOverlayBlocked;
  /** 项目 / Docs 工作区伴随对话卡（ProjectChatDock）此刻是否未被外层 hidden / overlayActive / appOverlayBlocked 遮挡 */
  const workspaceDockSurfaceVisible = !hidden && !overlayActive && !restoreError && !bootRestoring && !appOverlayBlocked;
  const welcomeSlotVisible =
    chatPanelsSurfaceVisible &&
    welcomeSlotIsActive &&
    (!welcomeAdoptedCid || welcomeAdoptedCid !== workspaceDockActiveConvId);

  useEffect(() => {
    if (!clearShowDocBlockersRef || typeof clearShowDocBlockersRef !== "object") return undefined;
    const clear = () => {
      setConversationInfoModalId("");
      deactivatePendingProjectCreate();
    };
    clearShowDocBlockersRef.current = clear;
    return () => {
      if (clearShowDocBlockersRef.current === clear) {
        clearShowDocBlockersRef.current = null;
      }
    };
  }, [clearShowDocBlockersRef, deactivatePendingProjectCreate]);
  const readConversationTabs = (blockOnEscClaim = false) => {
    const root = swipeRootRef.current;
    if (!root || hasVisibleAriaModal() || (blockOnEscClaim && isEscClaimActive())) return null;
    return {
      activeKey: conversationId,
      items: conversationList.filter(({ id, collapsed }) => !collapsed || id === conversationId)
        .map(({ id }) => ({ key: id })),
      regionFor: target => conversationSwipeRegion(root, target),
      root,
    };
  };
  const locateConversationTab = item => ({
    element: swipeRootRef.current?.querySelector(
      `.conversation-tabs [data-tab-id="${CSS.escape(item.key)}"]`,
    ),
  });
  const commitConversationTab = item => selectConversation(item.key);
  const isConversationTabStepEvent = useCallback(
    (event) => {
      const mac = isMac();
      const raw = eventBinding(event, mac);
      if (!raw) return false;
      let got = "";
      try {
        got = canonical(raw, mac);
      } catch {
        return false;
      }
      for (const actionId of ["chat.tab.previous", "chat.tab.next"]) {
        const b = canonical(getBinding(actionId), mac);
        if (b && !b.includes(" ") && b === got) return true;
      }
      return false;
    },
    [getBinding],
  );
  useTrackpadTabSwipe(tabPreviewActive, {
    read: () => readConversationTabs(false),
    locate: locateConversationTab,
    commit: commitConversationTab,
  });
  const handleTabPreviewChange = useCallback(
    (item, element) => {
      if (!item || !element) {
        hideTabHoverCard();
        return;
      }
      scheduleTabHoverCardForElement(element, item.key);
    },
    [hideTabHoverCard, scheduleTabHoverCardForElement],
  );
  const tabPreviewApi = useCommandWheelTabPreview(tabPreviewActive, {
    read: () => readConversationTabs(true),
    locate: locateConversationTab,
    commit: commitConversationTab,
    isStepEvent: isConversationTabStepEvent,
    onPreviewChange: handleTabPreviewChange,
  });
  /** 对话层 ← → 预选已打开对话，松开对应修饰键后一次提交切换（与 Command+滚轮共用预选态与白色高亮；
   *  非修饰单键或两段和弦等自定义键自动回退立即切换，模态弹窗期间不穿透切换）。 */
  const handleTabStepShortcut = useCallback(
    (delta, event, actionId) => {
      if (hasVisibleAriaModal() || isEscClaimActive()) return;
      const binding = getBinding(actionId);
      const res = tabPreviewApi?.stepByKeyboard?.(delta, event, { binding });
      if (res?.handled) return;
      remoteMicSwitch(delta);
    },
    [getBinding, remoteMicSwitch, tabPreviewApi],
  );
  useShortcut('chat.tab.previous', (e) => handleTabStepShortcut(-1, e, 'chat.tab.previous'), !hidden);
  useShortcut('chat.tab.next', (e) => handleTabStepShortcut(1, e, 'chat.tab.next'), !hidden);

  const chatTabSurfaceActive = !hidden && !selectedProject && !docsOpen && !bootRestoring && !restoreError;
  useChatTabCloseSurface(chatTabSurfaceActive);
  const canCloseActiveTab = chatTabSurfaceActive && (pendingTabActive || Boolean(activeConversation));
  const handleCloseActiveConversationTab = useCallback(() => {
    if (pendingTabActive) {
      handleDismissPendingProjectCreate(true);
      return;
    }
    if (!activeConversation) return;
    hideTabHoverCard();
    setTabContextMenu?.(null);
    closeConversationTab?.(activeConversation.id);
  }, [
    pendingTabActive,
    handleDismissPendingProjectCreate,
    activeConversation,
    hideTabHoverCard,
    setTabContextMenu,
    closeConversationTab,
  ]);
  useShortcut('chat.tab.close', handleCloseActiveConversationTab, canCloseActiveTab);

  if (restoreError || bootRestoring) {
    return (
      <div className="chat-tab-layout chat-restore-state" style={hidden ? { display: "none" } : undefined}>
        <div className="chat-restore-state__content" role={restoreError ? "alert" : "status"} aria-live="polite" aria-busy={!restoreError}>
          {!restoreError && (
            <div className="chat-startup" aria-hidden="true">
              <div className="chat-startup__bubble"><span /><span /><span /></div>
              <span className="chat-startup__brand">Flops</span>
            </div>
          )}
          <h2>{restoreError ? "无法加载对话" : "正在恢复对话"}</h2>
          <p>{restoreError || "你的对话，即将就绪"}</p>
          {restoreError && <button type="button" onClick={onRetryRestore}>重新加载</button>}
        </div>
      </div>
    );
  }

  // 始终用同一棵布局（chat-tab-layout）；conversationList 为空时仅渲染欢迎槽位（无 conversation bar）
  return (
    <div
      ref={swipeRootRef}
      className={`chat-tab-layout${activePanelCowriterLayout ? " chat-tab-layout--cowriter" : ""}${overlayActive ? " chat-tab-layout--overlay-active" : ""}`}
      style={hidden ? { display: "none" } : undefined}
    >
      <div className="chat-tab-body">
      <ConversationSidebar
        open={historyDropdownOpen}
        rootRef={historyDropdownRef}
        searchInputRef={sidebarSearchRef}
        coreApi={coreApi}
        cmdBadgeVisible={cmdBadgeVisible && isMac()}
        docsCmdHint={(() => {
          if (!isMac()) return "";
          const b = getBinding("workspace.docs.open");
          try { return b && canonical(b, true) === "Meta+d" ? "D" : ""; } catch { return ""; }
        })()}
        session={session}
        historyList={historyList}
        historyFetchEpoch={historyFetchEpoch}
        archivedIds={archivedIds}
        unconfirmedArchiveIds={unconfirmedArchiveIds}
        archiveSupported={archiveSupported}
        onSetConversationArchived={onSetConversationArchived}
        onRefreshArchives={onRefreshArchives}
        onCheckUnknownArchiveOp={onCheckUnknownArchiveOp}
        onDismissUnknownArchiveOp={onDismissUnknownArchiveOp}
        conversationList={conversationList}
        conversationId={conversationId}
        onOpenConversation={handleOpenConversationFromProject}
        onDeleteConversation={handleDeleteConversation}
        onRenameConversation={handleSidebarRename}
        onClose={handleSidebarClose}
        selectedProjectId={selectedProjectId}
        onSelectProject={handleSelectProject}
        onCreateProjectConversation={handleCreateProjectConversation}
        onHighlightedProjectChange={setSidebarProjectHighlighted}
        docsActive={docsOpen}
        onSelectDocs={handleSelectDocs}
        panelStreamingById={panelStreamingById}
        panelRunningTasksById={panelRunningTasksById}
        panelUnreadById={panelUnreadById}
        panelAwaitingUserById={panelAwaitingUserById}
        manualUnreadHoldById={manualUnreadHoldById}
        audibleConversations={audibleConversations}
      />
      <div className="chat-tab-main">
      {!workspaceActive && (conversationList.length > 0 || Boolean(pendingProjectCreate)) ? (
      <div
        className="conversation-bar"
        inert={overlayActive || undefined}
        aria-hidden={overlayActive || undefined}
      >
        <div className="conversation-bar-actions conversation-bar-actions--left">
          <button
            type="button"
            className={`conversation-icon-btn${historyDropdownOpen ? " is-active" : ""}`}
            /* mousedown 阻断冒泡：规避 index.js document 监听「点 sidebar 外即收起」与本次 toggle 的竞态 */
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setHistoryDropdownOpen((v) => !v)}
            title="全部对话"
            aria-label="全部对话"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 6h13" />
              <path d="M8 12h13" />
              <path d="M8 18h13" />
              <path d="M3 6h.01" />
              <path d="M3 12h.01" />
              <path d="M3 18h.01" />
            </svg>
            {cmdBadgeVisible && isMac() ? (
              <span className="conversation-tab-cmd-badge" data-sidebar-cmd-badge="`" aria-hidden="true">
                `
              </span>
            ) : null}
          </button>
          <NewConversationMenu
            session={session}
            coreApi={coreApi}
            fallbackAgentOptions={agentPickerOptions}
            onCreatedConversation={(cid, seed) => {
              deactivatePendingProjectCreate();
              openOrSelectConversation?.(cid, seed);
            }}
            onError={onPanelError}
            shortcutEnabled={tabPreviewActive}
          />
        </div>
        <div
          className="conversation-tabs-wrap"
          ref={setTabsWrapEl}
          onDragOver={handleTabsTrackDragOver}
          onDragLeave={handleTabsTrackDragLeave}
          onDrop={handleTabsTrackDrop}
        >
          <div className="conversation-tabs" ref={tabsTrackRef}>
            {pendingProjectCreate ? (
              <div
                key={`pending-project-${pendingProjectCreate.token}`}
                data-tab-id="__pending_project_create__"
                data-pending-project-id={pendingProjectCreate.projectId}
                data-pending-phase={pendingProjectCreate.phase}
                className={`conversation-tab is-creating${pendingTabActive ? " is-active" : ""}${pendingProjectCreate.phase === "error" ? " is-create-error" : ""}`}
                role="tab"
                aria-selected={pendingTabActive}
                title={
                  pendingProjectCreate.phase === "error"
                    ? pendingProjectCreate.error || "新建对话失败"
                    : `正在项目「${pendingProjectCreate.projectName}」中创建对话…`
                }
                onClick={() => {
                  setPendingProjectCreate((prev) => {
                    if (!prev || prev.active) return prev;
                    const next = { ...prev, active: true };
                    pendingProjectCreateRef.current = next;
                    return next;
                  });
                }}
              >
                {pendingProjectCreate.phase === "error" ? (
                  <span className="conversation-tab-creating-error-dot" aria-hidden="true" />
                ) : (
                  <span className="conversation-tab-creating-spinner" aria-hidden="true" />
                )}
                <span className="conversation-tab-title">
                  {pendingProjectCreate.phase === "error" ? "创建失败" : "新对话"}
                </span>
                <button
                  type="button"
                  className="conversation-tab-creating-close"
                  aria-label="关闭新建对话占位"
                  title="关闭"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDismissPendingProjectCreate(true);
                  }}
                >
                  <X size={12} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </div>
            ) : null}
            {conversationList.map((c) => {
              // 优先级：等待你回应 > streaming spinner > 后台任务 ⏳ > 未读绿勾 > 普通。
              // 打开会话不清除「等待你回应」（直到作答/确认/失效）。
              const tabAwaitingUser = Boolean(panelAwaitingUserById?.[c.id]);
              const tabStreaming = !tabAwaitingUser && Boolean(panelStreamingById?.[c.id]);
              // 有未完成后台任务：agent 未在等待用户/流式回答（否则更高优先级已覆盖），但该会话仍有未完成的后台任务（包括等待解锁）。
              const tabHasTasks =
                !tabAwaitingUser &&
                !tabStreaming &&
                Object.keys(panelRunningTasksById?.[c.id] || {}).length > 0;
              // 正在查看的 tab 通常不显示未读绿勾，除非刚被手动标为未读（manualUnreadHoldById[c.id] 为真）；
              // 服务端清未读由 index.js 的活动会话守卫 effect / selectConversation 异步完成。
              const tabUnread = !tabAwaitingUser && shouldShowTabUnread({
                tabId: c.id,
                activeConversationId: conversationId,
                tabStreaming,
                tabHasTasks,
                unreadById: panelUnreadById,
                holdById: manualUnreadHoldById,
              });
              const tabCollapsed = Boolean(c.collapsed);
              const tabAudible = audibleConversations.has(String(c.id));
              const tabStatusLabel = tabAwaitingUser
                ? "等待你回应"
                : tabStreaming
                  ? "回复生成中"
                  : tabHasTasks
                    ? "有未完成后台任务"
                    : tabUnread
                      ? "有新回复"
                      : "";
              return (
              <button
                key={c.id}
                type="button"
                data-tab-id={c.id}
                className={`conversation-tab${tabCollapsed ? " is-collapsed" : ""}${!pendingTabActive && conversationId === c.id ? " is-active" : ""}${tabAwaitingUser ? " is-awaiting-user" : ""}${tabStreaming ? " is-streaming" : ""}${tabHasTasks ? " is-tasks-running" : ""}${tabUnread ? " is-unread" : ""}${tabDragId === c.id ? " is-dragging" : ""}`}
                /* 折叠态点击=就地展开（不切对话）：窄条上没有标题可读，先还原成正常 tab 再决定切不切 */
                onClick={() => {
                  if (tabCollapsed) {
                    toggleConversationTabCollapsed?.(c.id);
                    return;
                  }
                  deactivatePendingProjectCreate();
                  selectConversation(c.id);
                }}
                onMouseEnter={(e) => scheduleTabHoverCard(e, c.id)}
                onMouseLeave={hideTabHoverCard}
                onContextMenu={(e) => {
                  e.preventDefault();
                  hideTabHoverCard();
                  // 存锚点元素而非死坐标：标签栏横向滚动时按下方的 measure 重取位置，菜单跟着标签走。
                  setTabContextMenu({ id: c.id, anchor: e.currentTarget });
                }}
                draggable
                onDragStart={(e) => {
                  hideTabHoverCard();
                  handleTabDragStart(e, c);
                }}
                onDragEnd={handleTabDragEnd}
                aria-label={tabCollapsed ? `${c.title}（已折叠，点击展开）` : c.title}
                aria-description={[tabStatusLabel, tabAudible ? "正在播放声音" : ""].filter(Boolean).join("，") || undefined}
              >
                {tabCollapsed ? (
                  /* 折叠态：无标题/状态图标/关闭钮，只保留一个状态点——后台还在跑的对话被折叠后
                     仍要有存在感，否则等于失去感知。无状态时窄条内是空的。 */
                  tabAudible ? <Volume2 size={12} strokeWidth={2.2} className="conversation-tab-audio is-collapsed" aria-label="正在播放声音" role="img" />
                    : tabStatusLabel ? <span className="conversation-tab-collapsed-dot" aria-hidden="true" /> : null
                ) : (
                <>
                <span className="conversation-tab-label">{c.title}</span>
                {tabAudible ? (
                  <span className="conversation-tab-audio" role="img" aria-label="正在播放声音">
                    <Volume2 size={14} strokeWidth={2.2} aria-hidden="true" />
                  </span>
                ) : null}
                {tabAwaitingUser || tabStreaming || tabHasTasks || tabUnread ? (
                  /* 四种状态（等待回应 / 转圈 / 时钟 / 对勾）共用固定宽度状态槽，切换状态不改变布局宽度、消除抖动 */
                  <span
                    className="conversation-tab-status"
                    aria-label={tabStatusLabel}
                  >
                    {tabAwaitingUser ? (
                      <span className="conversation-tab-awaiting-user" aria-hidden="true">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
                          <circle cx="8" cy="12" r="1.15" fill="currentColor" stroke="none" />
                          <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
                          <circle cx="16" cy="12" r="1.15" fill="currentColor" stroke="none" />
                        </svg>
                      </span>
                    ) : tabStreaming ? (
                      <span className="conversation-tab-stream-spinner" aria-hidden="true" />
                    ) : tabHasTasks ? (
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="conversation-tab-task-icon">
                        <circle cx="12" cy="12" r="9" />
                        <polyline points="12 7 12 12 15 14" />
                      </svg>
                    ) : (
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="conversation-tab-unread-check">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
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
                </>
                )}
                {cmdBadgeVisible && <ConversationTabBadge {...tabBadges.get(c.id)} />}
              </button>
            );
            })}
            {tabDropIndicatorLeft !== null ? (
              <div
                className="conversation-tab-drop-indicator"
                style={{ left: tabDropIndicatorLeft }}
                aria-hidden="true"
              />
            ) : null}
          </div>
        </div>
        {tabHoverCard && hoveredConversation && typeof document !== "undefined"
          ? createPortal(
              <ConversationTabHoverCard
                key={hoveredConversation.id}
                conversation={hoveredConversation}
                tasks={hoveredTaskDetails?.source === hoveredTasks ? hoveredTaskDetails.tasks : hoveredTasks}
                awaitingUser={Boolean(panelAwaitingUserById?.[hoveredConversation.id])}
                unread={Boolean(panelUnreadById?.[hoveredConversation.id])}
                streaming={Boolean(panelStreamingById?.[hoveredConversation.id])}
                now={tabHoverNow}
                style={{ left: tabHoverCard.left, top: tabHoverCard.top }}
              />,
              document.body,
            )
          : null}
        {tabContextMenu ? createPortal(
          <div
            ref={tabContextMenuRef}
            className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu conversation-tab-context-menu"
            style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
            role="menu"
            aria-label="对话 tab 菜单"
          >
            <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item"
              onClick={async () => {
                const id = tabContextMenu.id;
                try {
                  await copyConversationRef(conversationList.find(c => c.id === id) || { id });
                  setTabContextMenu(null);
                } catch { onPanelError?.('复制引用失败，请重试'); }
              }}>
              <Quote className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
              复制此对话的引用
            </button>
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={() => {
                setConversationInfoModalId(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              <Info className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
              查看对话信息
            </button>
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={() => {
                const id = tabContextMenu.id;
                setTabContextMenu(null);
                if (!id) return;
                // FlopsWeb 对话路由是 /c/:conversationId（App.jsx），id 走 URL 编码的路径段。
                // 不带 encrypted / bound_agent_id 等 query——web 端从 API 返回的 conversation
                // 对象自行判定加密，URL 上没有对应参数（与 ConversationList 打开对话的口径一致）。
                const url = `${CHAT_WEB_ORIGIN}/c/${encodeURIComponent(id)}`;
                if (coreApi && typeof coreApi.openExternal === "function") {
                  void coreApi.openExternal(url);
                } else {
                  window.open(url, "_blank", "noopener,noreferrer");
                }
              }}
            >
              <ExternalLink className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
              在浏览器打开
            </button>
            <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
            {onMarkConversationUnread &&
            !panelUnreadById?.[tabContextMenu.id] &&
            !panelStreamingById?.[tabContextMenu.id] ? (
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const id = tabContextMenu.id;
                  setTabContextMenu(null);
                  void onMarkConversationUnread(id);
                }}
              >
                <Mail className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                标为未读
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={() => {
                const id = tabContextMenu.id;
                setTabContextMenu(null);
                const cur = String(conversationList.find((c) => c.id === id)?.title || "").trim();
                setRenameTarget({ id, title: cur });
              }}
            >
              <Pencil className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
              重命名
            </button>
            {/* 折叠/展开：折叠态窄条上没有关闭钮，右键菜单是它唯一的操作入口（本项+关闭+删除） */}
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={() => {
                toggleConversationTabCollapsed?.(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              {conversationList.find((c) => c.id === tabContextMenu.id)?.collapsed
                ? <PanelLeftOpen size={14} strokeWidth={2} aria-hidden />
                : <PanelLeftClose size={14} strokeWidth={2} aria-hidden />}
              {conversationList.find((c) => c.id === tabContextMenu.id)?.collapsed ? "展开" : "折叠"}
              <span style={{ marginLeft: 'auto', opacity: 0.6 }}>{formatBinding(getBinding(conversationList.find(c => c.id === tabContextMenu.id)?.collapsed ? 'chat.tab.expand' : 'chat.tab.collapse'))}</span>
            </button>
            {archiveSupported &&
            onSetConversationArchived &&
            !unconfirmedArchiveIds.has(String(tabContextMenu.id)) ? (
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const id = String(tabContextMenu.id);
                  const nextArchived = !archivedIds.has(id);
                  setTabContextMenu(null);
                  void Promise.resolve(onSetConversationArchived(id, nextArchived)).catch(() => {});
                }}
              >
                {archivedIds.has(String(tabContextMenu.id)) ? (
                  <>
                    <ArchiveRestore className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                    取消归档
                  </>
                ) : (
                  <>
                    <Archive className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                    归档
                  </>
                )}
              </button>
            ) : null}
            <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={() => {
                closeConversationTab(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              <X className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
              关闭
              <span style={{ marginLeft: 'auto', opacity: 0.6 }}>{formatBinding(getBinding('chat.tab.close'))}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="webpage-header-subtab-dropdown__item"
              onClick={() => {
                handleDeleteConversation(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              <Trash2 className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
              删除
            </button>
          </div>,
          document.body,
        ) : null}
        <div className="conversation-bar-actions">
          {activeConversation ? (
            <VoiceToggleButton
              enabled={ttsAutoplay}
              suppressed={ttsAutoplay && voiceSuppressed}
              suppressedBy={voiceSuppressedBy}
              connState={ttsAutoplay ? voiceConnState : "idle"}
              onToggle={onToggleTtsAutoplay}
            />
          ) : null}
          {activeConversation ? (
            <ConversationHeaderMenu
              conversation={activeConversation}
              isArchived={Boolean(archivedIds.has(String(activeConversation.id)))}
              onToggleArchive={
                archiveSupported &&
                onSetConversationArchived &&
                !unconfirmedArchiveIds.has(String(activeConversation.id))
                  ? () => {
                      const id = String(activeConversation.id);
                      void Promise.resolve(
                        onSetConversationArchived(id, !archivedIds.has(id)),
                      ).catch(() => {});
                    }
                  : undefined
              }
              showAgentLoopDebug={!!agentLoopDebug[activeConversation.id]}
              onToggleAgentLoopDebug={() => toggleAgentLoopDebug(activeConversation.id)}
              hasKUser={hasKUser}
              onOpenInfo={() => setConversationInfoModalId(activeConversation.id)}
              onOpenDiag={() => setDiagModalOpen(true)}
              onContinue={() => setBranchConfirmOpen(true)}
              onRefresh={handleRefreshConversation}
              shortcutEnabled={tabPreviewActive}
            />
          ) : null}
        </div>
      </div>
      ) : null}

      {realtimeCall.isCallLive && (hidden || workspaceActive) && typeof document !== "undefined"
        ? createPortal(
            <RealtimeCallFloatingBar
              isCallLive={realtimeCall.isCallLive}
              isViewingBoundConversation={realtimeCall.isViewingBoundConversation}
              forceShow
              floatingPortalMode
              boundConversationId={realtimeCall.boundConversationId}
              boundConversationTitle={realtimeCall.boundConversationTitle}
              callState={realtimeCall.callState}
              elapsedSeconds={realtimeCall.elapsedSeconds}
              onReturnToCall={realtimeCall.returnToBoundConversation}
              onToggleMute={realtimeCall.toggleMute}
              onEndCall={realtimeCall.endCall}
            />,
            document.body,
          )
        : (
          <RealtimeCallFloatingBar
            isCallLive={realtimeCall.isCallLive}
            isViewingBoundConversation={realtimeCall.isViewingBoundConversation}
            boundConversationId={realtimeCall.boundConversationId}
            boundConversationTitle={realtimeCall.boundConversationTitle}
            callState={realtimeCall.callState}
            elapsedSeconds={realtimeCall.elapsedSeconds}
            onReturnToCall={realtimeCall.returnToBoundConversation}
            onToggleMute={realtimeCall.toggleMute}
            onEndCall={realtimeCall.endCall}
          />
        )}
      <RealtimeCallPanel
        conversationId={conversationId || null}
        conversationTitle={activeConversation?.title || ""}
        conversationModelId={selectedModel || ""}
        conversationModelLabel={selectedModelLabel || ""}
        encrypted={Boolean(activeConversation?.encrypted || activeConversation?.is_encrypted)}
        normalTurnActive={Boolean(conversationId && panelStreamingById?.[conversationId])}
        panelOpen={realtimeCall.panelOpen}
        statusLoading={realtimeCall.statusLoading}
        statusSnapshot={realtimeCall.statusSnapshot}
        statusError={realtimeCall.statusError}
        remoteStopNotice={realtimeCall.remoteStopNotice}
        selectedProvider={realtimeCall.selectedProvider}
        selectedModel={realtimeCall.selectedModel}
        selectedVoice={realtimeCall.selectedVoice}
        callState={realtimeCall.callState}
        isCallLive={realtimeCall.isCallLive}
        isViewingBoundConversation={realtimeCall.isViewingBoundConversation}
        elapsedSeconds={realtimeCall.elapsedSeconds}
        onSelectProvider={realtimeCall.setSelectedProvider}
        onSelectModel={realtimeCall.setSelectedModel}
        onSelectVoice={realtimeCall.setSelectedVoice}
        onRefreshStatus={realtimeCall.refreshStatus}
        onStartCall={handleRealtimePanelStart}
        onRedial={handleRealtimePanelStart}
        onEndCall={realtimeCall.endCall}
        onEndRemoteCall={realtimeCall.endRemoteCall}
        onToggleMute={realtimeCall.toggleMute}
        onInterrupt={realtimeCall.interrupt}
        onSendText={realtimeCall.sendText}
        onUnlockAudio={realtimeCall.unlockAudioPlayback}
        onClearError={realtimeCall.clearError}
        onClosePanel={() => realtimeCall.setPanelOpen(false)}
        onOpenProviderSettings={onOpenModelSettings || undefined}
      />

      <div
        className="chat-panels-stack"
        inert={overlayActive || workspaceActive ? true : undefined}
        aria-hidden={overlayActive || workspaceActive || undefined}
        /* 进入工作区（项目 / Docs）时不卸载对话面板（保住流式/草稿 state），仅隐藏让位 */
        style={workspaceActive ? { display: "none" } : undefined}
      >
        {pendingTabActive && pendingProjectCreate ? (
          <div
            key={`pending-project-panel-${pendingProjectCreate.token}`}
            className="chat-panel-layer is-active"
            data-pending-project-chat={pendingProjectCreate.projectId}
            data-pending-phase={pendingProjectCreate.phase}
          >
            <div className="chat-pending-create-stage" role={pendingProjectCreate.phase === "error" ? "alert" : "status"} aria-live="polite">
              <div className="chat-pending-create-card">
                {pendingProjectCreate.phase === "error" ? (
                  <>
                    <div className="chat-pending-create-title">无法进入项目对话</div>
                    <p className="chat-pending-create-desc">{pendingProjectCreate.error}</p>
                    <div className="chat-pending-create-actions">
                      <button
                        type="button"
                        className="chat-pending-create-btn chat-pending-create-btn--primary"
                        onClick={() => void handleRetryPendingProjectCreate()}
                      >
                        {pendingProjectCreate.createdId ? "重试绑定项目" : "重试创建"}
                      </button>
                      <button
                        type="button"
                        className="chat-pending-create-btn"
                        onClick={() => handleDismissPendingProjectCreate(true)}
                      >
                        返回
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="chat-pending-create-spinner" aria-hidden="true" />
                    <div className="chat-pending-create-title">
                      {pendingProjectCreate.phase === "binding"
                        ? `正在绑定到项目「${pendingProjectCreate.projectName}」…`
                        : `正在项目「${pendingProjectCreate.projectName}」中创建对话…`}
                    </div>
                    <p className="chat-pending-create-desc">项目归属绑定完成后将自动进入对话，暂不可发送消息。</p>
                    <div className="chat-pending-create-actions">
                      <button
                        type="button"
                        className="chat-pending-create-btn"
                        onClick={() => handleDismissPendingProjectCreate(true)}
                      >
                        取消
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        ) : null}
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
              showAgentLoopDebug={!!agentLoopDebug[welcomeAdoptedCid]}
              panelRunningTasksById={panelRunningTasksById}
              conversationTitleById={conversationTitleById}
              onOpenConversation={openOrSelectConversation}
              isActive={welcomeSlotIsActive}
              surfaceVisible={welcomeSlotVisible}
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
              modelSpeedModes={modelSpeedModes}
              modelCapabilities={modelCapabilities}
              modelContextConfig={modelContextConfig}
              hideShortThinking={hideShortThinking}
              midGenerationSendMode={midGenerationSendMode}
              directSubagentComposerMode={directSubagentComposerMode}
              ttsAutoplay={ttsAutoplay}
              onOpenDeviceSettings={onOpenDeviceSettings}
              onOpenExecutorSettings={onOpenExecutorSettings}
              runtimeUp={runtimeUp}
              localDeviceId={localDeviceId}
              onRefreshRuntimeInfo={onRefreshRuntimeInfo}
              realtimeSyncNonce={welcomeAdoptedCid ? (realtimeSyncNonceById[welcomeAdoptedCid] || 0) : 0}
              realtimeComposer={realtimeComposerBridge}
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
              welcomeCmdBadgeVisible={cmdBadgeVisible && isMac()}
              /* 仅激活面板（唯一可见者）需随侧边栏抢占 296px 重算 wide-tree；
                 非激活面板恒传 0，使其 cowriterWideTreeActive useMemo 在侧边栏开合时不重算、
                 不触发外置树列 mount/unmount——根治"一开侧边栏所有面板齐重算 layout"。 */
              convSidebarOpenWidthPx={welcomeSlotIsActive && historyDropdownOpen ? 296 : 0}
              composerFocusTickle={composerFocusTickle}
              onConversationCreated={onWelcomeConversationCreated}
            />
          </div>
        ) : null}
        {visibleConvList.map((c) => {
          /* 同一对话若正被项目页对话卡渲染着，这里的实例让位（不认 active）：两个实例同时
             active 会互抢「当前 composer」注册（远程/本地听写会灌到看不见的那个）。 */
          const isActive = !pendingTabActive && c.id === conversationId && c.id !== workspaceDockActiveConvId;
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
                showAgentLoopDebug={!!agentLoopDebug[c.id]}
                panelRunningTasksById={panelRunningTasksById}
              conversationTitleById={conversationTitleById}
              onOpenConversation={openOrSelectConversation}
                isActive={isActive}
                surfaceVisible={chatPanelsSurfaceVisible && isActive}
                session={session}
                coreApi={coreApi}
                initialCowriterLayout={c.cowriter_layout !== undefined ? c.cowriter_layout : cowriterLayoutById?.[c.id]}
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
                boundAgentId={c.bound_agent_id}
                selectedModel={selectedModel}
                selectedModelLabel={selectedModelLabel}
                effectiveModelOptions={effectiveModelOptions}
                modelPriceReference={modelPriceReference}
                showModelPriceInDropdown={showModelPriceInDropdown}
                handleSelectModel={handleSelectModel}
                showTokenUsageInChat={showTokenUsageInChat}
                usageCurrencyDisplay={usageCurrencyDisplay}
                modelThinkingStrengths={modelThinkingStrengths}
                modelSpeedModes={modelSpeedModes}
                modelCapabilities={modelCapabilities}
                modelContextConfig={modelContextConfig}
                hideShortThinking={hideShortThinking}
                midGenerationSendMode={midGenerationSendMode}
                directSubagentComposerMode={directSubagentComposerMode}
                ttsAutoplay={ttsAutoplay}
                onOpenDeviceSettings={onOpenDeviceSettings}
                onOpenExecutorSettings={onOpenExecutorSettings}
                runtimeUp={runtimeUp}
                localDeviceId={localDeviceId}
                onRefreshRuntimeInfo={onRefreshRuntimeInfo}
                realtimeSyncNonce={realtimeSyncNonceById[c.id] || 0}
                realtimeComposer={realtimeComposerBridge}
                /* 仅激活面板需随侧边栏宽度重算 wide-tree；非激活面板恒 0 → 侧边栏开合不连锁重算 */
                convSidebarOpenWidthPx={isActive && historyDropdownOpen ? 296 : 0}
                composerFocusTickle={composerFocusTickle}
              />
            </div>
          );
        })}
      </div>
      {selectedProject ? (
        <div className="chat-project-workspace">
          <div className="project-workspace-split">
            <div
              className="project-workspace-split__main"
              data-aux-standalone-flowtask-main="true"
              data-aux-owner-conv="__flowtask__"
              data-aux-owner-project={selectedProjectId ? String(selectedProjectId) : undefined}
            >
              {auxHostedProjectWindowId ? (
                <div
                  className="aux-empty-card"
                  style={{ margin: "auto", maxWidth: 420, padding: "24px 28px", textAlign: "center" }}
                >
                  <div className="aux-empty-title" style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>
                    项目「{selectedProject.name || selectedProjectId}」已在独立辅助窗口中打开
                  </div>
                  <p className="aux-empty-desc" style={{ fontSize: 13, opacity: 0.78, marginBottom: 16 }}>
                    为避免双窗同时编辑冲突，当前主窗口已暂停重复挂载。可切换至辅助窗口继续编辑，或将项目收回主窗口。
                  </p>
                  <div style={{ display: "inline-flex", gap: 10 }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onFocusAuxProjectWindow?.(auxHostedProjectWindowId)}
                    >
                      聚焦辅助窗口
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => onReclaimAuxProject?.(selectedProjectId)}
                    >
                      收回主窗口
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <ProjectWorkspaceBody
                    key={selectedProjectId}
                    project={selectedProject}
                    projectId={selectedProjectId}
                    userId={session?.user_id ? String(session.user_id) : ""}
                    session={session}
                    activeTab={projectSubTab}
                    onOpenConversation={handleOpenConversationFromProject}
                    archivedIds={archivedIds}
                    nodeContextMenuExtras={projectGraphNodeMenuExtras}
                    focusTaskRequest={projectGraphFocusRequest}
                    onFocusResult={handleProjectGraphFocusResult}
                  />
                  {projectGraphFocusToast ? (
                    <div className="coplanner-focus-toast" role="status">
                      {projectGraphFocusToast}
                    </div>
                  ) : null}
                </>
              )}
            </div>
            {projectChatOpen ? (
              <ProjectChatDock
                key={selectedProjectId}
                projectId={selectedProjectId}
                projectName={selectedProject.name || ""}
                session={session}
                coreApi={coreApi}
                onClose={() => setProjectChatOpen?.(false)}
                onError={onPanelError}
                /* 卡内开着哪些对话 / 什么顺序 / 选中谁：逐项目分键记忆（卡按 key={projectId}
                   重挂载，切项目即换键重读，各项目互不覆盖）。宽度仍是全项目共用一份。 */
                openConvsStorageKey={`${LS_KEYS.projectChatDockOpenConvsPrefix}${selectedProjectId}`}
                hostRefRequest={workspaceRefRequest}
                onHostRefConsumed={handleWorkspaceRefConsumed}
                onHostFocusTask={requestProjectGraphFocus}
                onActiveConversationChange={setWorkspaceDockActiveConvId}
                onConversationMetaUpdate={updateConversationMeta}
                onPanelStreamingChange={onPanelStreamingChange}
                panelStreamingById={panelStreamingById}
                panelAwaitingUserById={panelAwaitingUserById}
                panelProps={dockPanelProps}
                surfaceVisible={workspaceDockSurfaceVisible}
              />
            ) : null}
          </div>
        </div>
      ) : docsOpen ? (
        /* Docs 工作区：与项目页同构的「主体 + 右侧对话卡」两列（卡是定宽 flex 项，会挤窄文档区） */
        <div className="chat-project-workspace">
          <div className="project-workspace-split">
            <div className="project-workspace-split__main">
              <DocsWorkspace
                session={session}
                coreApi={coreApi}
                onPickDocRef={requestInsertDocRef}
                chatDockOpen={docsChatOpen}
                conversationTitleById={conversationTitleById}
              />
            </div>
            {docsChatOpen ? (
              <ProjectChatDock
                /* projectId 空 = 无项目归属形态：不显「项目内/全部」分段、新建对话不绑项目 */
                projectId=""
                /* 卡宽与项目页那张分开记忆：文档旁与流程图旁想要的宽度不是一回事 */
                widthStorageKey={LS_KEYS.docsChatDockWidth}
                /* 卡内开着哪些对话 / 什么顺序 / 选中谁，也记住（对标主页 tab 行） */
                openConvsStorageKey={LS_KEYS.docsChatDockOpenConvs}
                session={session}
                coreApi={coreApi}
                onClose={() => setDocsChatOpen?.(false)}
                onError={onPanelError}
                hostRefRequest={workspaceRefRequest}
                onHostRefConsumed={handleWorkspaceRefConsumed}
                onActiveConversationChange={setWorkspaceDockActiveConvId}
                onConversationMetaUpdate={updateConversationMeta}
                onPanelStreamingChange={onPanelStreamingChange}
                panelStreamingById={panelStreamingById}
                panelAwaitingUserById={panelAwaitingUserById}
                panelProps={dockPanelProps}
                surfaceVisible={workspaceDockSurfaceVisible}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      </div>
      </div>
      {overlayActive ? (
        <div className="chat-tab-overlay">
          {conversationInfoSummary ? (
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
                  <ConversationDraftVisibility
                    conversationId={conversationInfoSummary.id}
                    apiBase={desktopApiBase}
                    accessToken={desktopAccessToken}
                    conversationTitleById={conversationTitleById}
                  />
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
        coreApi={coreApi}
      />
      {branchConfirmOpen && typeof document !== "undefined"
        ? createPortal(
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
              busy={branchForking}
            />,
            document.body,
          )
        : null}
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
