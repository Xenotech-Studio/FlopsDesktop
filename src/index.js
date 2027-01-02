import { resetResumeInbox } from "./lib/conversationResumeInbox.js";
import { createConversationRunState } from "./lib/conversationRunState.js";
import SubscriptionUsageRing from "./components/SubscriptionUsageRing.jsx";
import DesktopUpdateCapsuleIndicator from "./components/DesktopUpdateCapsuleIndicator.jsx";
import { createDesktopUpdateRealtimeBridge } from "./lib/desktopReleaseRealtimeAdapter.mjs";
import { reduceInboxBackgroundTasks } from './lib/inboxBackgroundTasks.js';
import {
  mergeAwaitingUserFromConversations,
  reduceAwaitingUserFromInboxEvent,
} from './lib/conversationSidebarStatus.mjs';
import { dispatcher, useShortcut, useShortcutHost } from './shortcuts/store.js';
import { conversationCollapseMutation, isCommandBackquotePress, isCommandBackquoteRelease, isMac } from './shortcuts/core.mjs';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { startDesktopNetwork } from "./lib/desktopNetwork.mjs";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ExternalLink, FileText, Folder, Globe, MessagesSquare } from "lucide-react";
import {
  applyCowriterDocHandoffBeforeMount,
  clearMainReclaimHandoffs,
  consumeMainReclaimHandoff,
  extractFlowtaskHandoff,
  makeAuxItemKey,
  stashMainReclaimHandoff,
} from "./lib/auxWorkspaceHandoff.js";
import {
  DEFAULT_SERVER_URL,
  LAST_LAUNCHED_VERSION_KEY,
  RUNTIME_INFO_POLL_INTERVAL_MS,
} from "./constants.js";
import { normalizeUsageCurrencyMode } from "./constants/pricingDisplay.js";
import { compareVersions } from "./utils/version.js";
import LoginForm from "./components/LoginForm.jsx";
import StandaloneCobrowserPane from "./components/StandaloneCobrowserPane.jsx";
import {
  isStandaloneBrowserActive,
  openStandaloneBrowserState,
  transitionStandaloneBrowserOnLogin,
} from "./lib/standaloneBrowserNavigation.mjs";
import FloatBallOverlay from "./components/FloatBallOverlay.jsx";
import FloatBallQuickChatOverlay from "./components/FloatBallQuickChatOverlay.jsx";
import CobrowserChromeRoot from "./components/CobrowserChromeRoot.jsx";
import CobrowserDeviceBar from "./components/CobrowserDeviceBar.jsx";
import AuxWorkspaceWindowRoot from "./components/AuxWorkspaceWindowRoot.jsx";
import WelcomeDialog from "./components/WelcomeDialog.jsx";
import EncryptionReloginOverlay from "./components/EncryptionReloginOverlay.jsx";
import { OPEN_SKILL_MANAGE_EVENT } from "./lib/skillManageTarget.js";
import SettingsTab from "./components/SettingsTab.jsx";
import { refreshModelCatalogue } from "./utils/refreshModelCatalogue.mjs";
import { extractModelSpeedModes } from "./hooks/useSpeedPreference.js";
import ChatTab from "./components/ChatTab.jsx";
import { RemoteMicProvider } from "./lib/remoteMicStore.jsx";
import { LocalDictationProvider } from "./lib/localDictationStore.jsx";
import { TopBarWidgetsProvider, TopBarWidgets } from "./flops-chat-ui";
import { useEscClaim } from "./lib/escClaimRegistry.js";
import { getComposerReferenceTarget } from "./flops-chat-ui/useComposerReferences.js";
import { dispatchPointerChatRefDrop } from "./lib/chatDropSurfaceRegistry.js";
import { insertExternalReferenceIntoComposer } from "./utils/insertExternalReference.js";
import { truncateMentionTitle } from "./utils/chatRefs.js";
import {
  buildSelectionQuoteRef,
  getCobrowserShowDocHost,
  handleAuxPrepareShowDocument,
  handleAuxDeliverShowDocument,
  scrubComposerDraftCoordinatorMemory,
} from "./lib/cobrowserShowDocBridge.js";
import {
  dispatchCobrowserManagementOpen,
  registerTopLevelManagementRouter,
} from "./lib/cobrowserManagementRouter.js";
import PortForwardDialogHost from "./components/CocoderPorts.jsx";
import QuickOpenVoiceHost from "./lib/QuickOpenVoiceHost.jsx";
import BeaconReporter from "./lib/BeaconReporter.jsx";
import { dispatchInboxHistoryEvent, runInboxStreamLoop } from "./lib/streamInbox.js";
import { fetchRuntimeCoreOrV1 } from "./lib/runtimeCoreOrV1Fetch.js";
import {
  isDeletePendingRecoveryError,
  markConversationDeletingInList,
} from "./components/conversationDeletionState.js";
import { nextPlacementCausalEpoch } from "./lib/sidebarPlacementQueue.mjs";
import "./app.css";
import "./flops-chat-ui/chat-ui.css";
import "./cowriter-desktop.css";
import "./theme-desktop.css";
import "./composer-software-rendering.css";
import "./motion-preference.css";
import {
  installDesktopMotionRuntime,
  normalizeMotionMode,
  readInitialMotionMode,
} from "./lib/motionPreferenceRuntime.mjs";
import changelogData from "./changelog.json";
import { formatAgentDisplayLabel, resolveNewConversationAgentId } from "./utils/agentDisplay.js";
import { setFlowdocRemoteBase } from "./apis/file_to_url.js";
import loginErrorMessage from "./utils/loginErrorMessage.js";
import { buildRendererLoginDiagnostic, unwrapLoginResult } from "./utils/loginDiagnostic.js";
import {
  applyTopBarLayoutToElement,
  computeTopBarLayout,
  estimateMacTrafficLightSafeLeft,
  measureTopBarEndContentWidth,
  measureTopBarNaturalCapsuleWidth,
} from "./utils/desktopViewportCenterLayout.mjs";
import { installClientCompat, setDesktopApiContext, readOriginDeviceId } from "./lib/clientCompat.js";
import { installDownloadInterceptor } from "./lib/installDownloadInterceptor.js";
import { buildAuthHeaders, setFlowtaskTimeZone } from "./flowtaskCoreInit.js";
import { createPinSync, pinOperationsBetween } from "./utils/conversationPins.js";
import {
  createArchiveHttpError,
  createConversationArchiveSync,
} from "./utils/conversationArchives.js";

const EMPTY_AWAITING_USER = Object.freeze({});
const EMPTY_HISTORY_LIST = [];
const EMPTY_ARCHIVE_IDS = [];

function buildDesktopSessionAccountKey(session) {
  const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");
  const uid = session?.user_id != null ? String(session.user_id).trim() : "";
  return base && uid ? JSON.stringify([base, uid]) : "";
}

function composeArchiveRequestSignal(parentSignal, timeoutMs = 12000) {
  if (typeof AbortController === "undefined") return { signal: parentSignal, cleanup: () => {} };
  const controller = new AbortController();
  let timer = null;
  const onAbort = () => {
    try { controller.abort(parentSignal?.reason); } catch { /* ignore */ }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error("归档状态同步超时");
      err.name = "TimeoutError";
      try { controller.abort(err); } catch { /* ignore */ }
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer != null) clearTimeout(timer);
      if (parentSignal) {
        try { parentSignal.removeEventListener("abort", onAbort); } catch { /* ignore */ }
      }
    },
  };
}
import { reconcilePinTabSelection } from "./utils/pinTabSelection.js";
import { mergePinTabMetadata, refreshPinTabMetadata } from "./utils/pinTabMetadata.js";
import { mergeCowriterLayoutUpdate } from "./utils/bootWorkspaceLayoutHint.js";
import { mergeDesktopModelConfigPatch } from "./utils/models.js";
import {
  DEFAULT_MID_GEN_SEND_MODE,
  normalizeMidGenerationSendMode,
  clearCachedKAgent,
  clearCachedKConv,
} from "./flops-chat-ui";
import {
  DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE,
  normalizeDirectSubagentComposerMode,
} from "./flops-chat-ui/directSubagent.js";
import { lsGet, lsSet, lsGetJSON, lsSetJSON, lsSubscribe, LS_KEYS } from "./lib/localSettings.js";
import * as composerPerfDebug from "./lib/composerPerfDebug.js";
import { initComposerRendering } from "./lib/composerRendering.js";
import { decryptConvListTitles } from "./lib/convTitleDecrypt.js";
import { createRuntimeInfoStore } from "./lib/runtimeInfoStore.js";
import GlobalErrorBanner from "./components/GlobalErrorBanner.jsx";
import {
  GLOBAL_ERROR_KINDS,
  RETRYABLE_GLOBAL_ERROR_SOURCES,
  clearGlobalErrorBySource,
  createGlobalErrorEntry,
  createIdempotentReadController,
  dismissGlobalError,
  getAuxPersistenceWarningKey,
  isGlobalErrorRetryAvailable,
  resolveGlobalErrorPresentation,
} from "./lib/globalErrorBannerState.js";
import { cobrowserProxyAuthPayload } from "./lib/cobrowserProxyAuthSync.mjs";
import {
  applyInboxSnapshotToHold,
  applyInboxUnreadToHold,
  clearHold,
  setHold,
  shouldAutoClearActiveUnread,
} from "./lib/manualUnreadHold.mjs";

// 客户端最低支持版本网关：所有 fetch 自带 X-Client-Platform=desktop / Version，命中 426 弹强制升级遮罩
installClientCompat();

// composer 性能诊断：恢复上次持久化的采样开关（默认关闭），见 lib/composerPerfDebug.js
composerPerfDebug.initComposerPerfDebugFromStorage();
initComposerRendering();

// Desktop GUI 不再依赖 JS SDK；所有原本走 SDK 的操作（改密 / 会话 / 资料 / 头像 / 拉别人信息）
// 都迁到 IPC → python_core (window.flopsCore.*)。本地 token 只保存在 core 的 session store。
// 留这个函数签名是为了不动 setSession 调用点；它现在是空操作。
function syncAuthStorageFromSession(_sess) {
  // no-op: token 已经在 core session 里，UI 直接读 sess.access_token
}

/** Windows Segoe Fluent / MDL2：与系统标题栏相同的 Chrome 图标码位 */
const WIN_CAPTION_GLYPH = {
  minimize: "\uE921",
  maximize: "\uE922",
  restore: "\uE923",
  close: "\uE8BB",
};

function normalizeAppearanceMode(value) {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

const DEFAULT_TIME_ZONE = "Asia/Shanghai";
function normalizeTimeZone(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: raw }).resolvedOptions().timeZone || raw;
  } catch {
    return null;
  }
}

/** 项目工作区 sub-tab 定义（顺序即全局顶栏里的呈现顺序）。键须与 ProjectWorkspaceBody.activeTab 对齐。 */
const PROJECT_SUBTABS = [
  { key: "chat", label: "Chats" },
  { key: "graph", label: "Tasks" },
  { key: "info", label: "项目信息" },
];

/** 顺序与合法 key 以服务端 `allowlist_provider_catalog` 为准；legacy 人读标签仅对照 catalog 的 label */
function normalizeAllowlistProviderKeys(arr, catalog) {
  const orderKeys = Array.isArray(catalog) ? catalog.map((e) => e && e.key).filter(Boolean) : [];
  const labelToKey = Object.fromEntries(
    (Array.isArray(catalog) ? catalog : [])
      .filter((e) => e && e.label)
      .map((e) => [String(e.label), e.key]),
  );
  const keySet = new Set(orderKeys);
  const seen = new Set();
  for (const x of Array.isArray(arr) ? arr : []) {
    const s = String(x).trim();
    if (!s) continue;
    let k = null;
    if (keySet.size) {
      if (keySet.has(s)) k = s;
      else if (keySet.has(s.toLowerCase())) k = s.toLowerCase();
      else k = labelToKey[s] || null;
    } else {
      k = s;
    }
    if (k && (!keySet.size || keySet.has(k)) && !seen.has(k)) seen.add(k);
  }
  if (seen.size === 0) {
    return orderKeys.length ? orderKeys.slice() : [];
  }
  return orderKeys.length ? orderKeys.filter((k) => seen.has(k)) : Array.from(seen);
}

function providerKeysFromConfigResponse(res) {
  const cat = res?.allowlist_provider_catalog;
  // Explicit server keys (including an empty enabled set) are authoritative.
  // Catalogue ordering must not drop a newly introduced provider such as SIWC.
  if (Array.isArray(res?.allowlist_provider_keys)) {
    const keys = [...new Set(res.allowlist_provider_keys.filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim()))];
    const order = Array.isArray(cat) ? cat.map((e) => e?.key).filter(Boolean) : [];
    return [...order.filter((k) => keys.includes(k)), ...keys.filter((k) => !order.includes(k))];
  }
  const raw = Array.isArray(res?.allowlist_provider_labels)
    ? res.allowlist_provider_labels
    : null;
  if (raw == null) {
    return normalizeAllowlistProviderKeys([], cat);
  }
  return normalizeAllowlistProviderKeys(raw, cat);
}

/* 本机独立朗读开关（per-device，不随账号跨端同步，默认关闭）。
   历史账号级 layout-preferences.tts_autoplay 与旧缓存键 app.ttsAutoplay 不再作为本机开关读写。 */
function readLocalTtsEnabled() {
  try {
    return lsGet(LS_KEYS.ttsDeviceEnabled, "off") === "on";
  } catch {
    return false;
  }
}
function writeLocalTtsEnabled(enabled) {
  try {
    lsSet(LS_KEYS.ttsDeviceEnabled, enabled ? "on" : "off");
  } catch {
    /* 本地偏好不可用：仅本次会话生效 */
  }
}

/* 本机 Coding Agent 斜杠直调输入方式（per-device，不跨端同步，默认 builder=上方构建条）。 */
function readLocalDirectSubagentComposerModeDesktop() {
  try {
    return normalizeDirectSubagentComposerMode(
      lsGet(LS_KEYS.directSubagentComposerMode, DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE),
    );
  } catch {
    return DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE;
  }
}
function writeLocalDirectSubagentComposerModeDesktop(mode) {
  const next = normalizeDirectSubagentComposerMode(mode);
  try {
    lsSet(LS_KEYS.directSubagentComposerMode, next);
  } catch {
    /* 本地偏好不可用：仅本次会话生效 */
  }
  return next;
}

function App() {
  const coreApi = window.flopsCore;
  useShortcutHost(coreApi);
  const [activeTab, setActiveTab] = useState("chat");
  const [standaloneBrowserOpen, setStandaloneBrowserOpen] = useState(false);
  const [guestBrowserOpen, setGuestBrowserOpen] = useState(false);
  const [standaloneBrowserUrls, setStandaloneBrowserUrls] = useState([]);
  const sessionRefForOpenUrl = useRef(null);
  const openLocalBrowserUrl = useCallback((rawUrl = "") => {
    const next = openStandaloneBrowserState(
      { pendingUrls: [] },
      { session: sessionRefForOpenUrl.current, rawUrl },
    );
    if (next.pendingUrls.length > 0) {
      setStandaloneBrowserUrls((prev) => [...prev, ...next.pendingUrls]);
    }
    if (sessionRefForOpenUrl.current) {
      setHistoryDropdownOpen(false);
      setStandaloneBrowserOpen(true);
    } else {
      setGuestBrowserOpen(true);
    }
  }, []);
  const closeStandaloneBrowser = useCallback(() => {
    setStandaloneBrowserOpen(false);
  }, []);
  const consumeStandaloneBrowserUrls = useCallback((count) => {
    setStandaloneBrowserUrls((prev) => prev.slice(Math.max(0, Number(count) || 0)));
  }, []);
  useEffect(() => {
    if (!coreApi || typeof coreApi.takePendingMacosOpenUrls !== "function") return undefined;
    let alive = true;
    void coreApi
      .takePendingMacosOpenUrls()
      .then((res) => {
        if (!alive || !res?.ok || !Array.isArray(res.urls) || res.urls.length === 0) return;
        for (const u of res.urls) openLocalBrowserUrl(u);
      })
      .catch(() => {});
    const off = typeof coreApi.onMacosOpenUrl === "function"
      ? coreApi.onMacosOpenUrl((payload) => {
          if (alive && payload?.url) openLocalBrowserUrl(payload.url);
        })
      : null;
    return () => {
      alive = false;
      off?.();
    };
  }, [coreApi, openLocalBrowserUrl]);
  /**
   * 当前选中的项目（来自 ChatTab 内 ConversationSidebar 的项目行点击）；null = 全局 Chat 视图。
   * 提到 App 层是因为全局顶栏（Chat/Docs/设置 那一行）在选中项目时要替换成项目子 tab + 项目名胶囊，
   * 需要知道当前项目与子 tab。ChatTab 通过 setter 回写、并据此渲染项目工作区 body。
   */
  const [selectedProject, setSelectedProject] = useState(null);
  /** 项目名胶囊下拉：是否展开 + 拉到的项目列表（点开时按需 fetch /api/flowtask/projects） */
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectMenuCoords, setProjectMenuCoords] = useState({ top: 0, left: 0 });
  const [projectMenuList, setProjectMenuList] = useState([]);
  /** 项目工作区 sub-tab：'chat'(Chats) | 'graph'(Tasks) | 'info'(Info) */
  const [projectSubTab, setProjectSubTab] = useState("chat");
  /**
   * 项目工作区右侧「对话卡」（ProjectChatDock）是否展开。提到 App 层是为了让顶栏（项目胶囊那一行）
   * 直接放开关按钮——项目页本身没有 chrome 可挂（header 已收成 14px 留白）。
   * 关闭时项目视图恢复整宽；开关本身跨项目/跨启动记忆。
   */
  const [projectChatOpen, setProjectChatOpen] = useState(
    () => lsGet(LS_KEYS.projectChatDockOpen, "off") === "on",
  );
  const handleSetProjectChatOpen = useCallback((next) => {
    setProjectChatOpen((cur) => {
      const v = typeof next === "function" ? Boolean(next(cur)) : Boolean(next);
      lsSet(LS_KEYS.projectChatDockOpen, v ? "on" : "off");
      return v;
    });
  }, []);
  /** Docs 工作区那份对话卡开关（与项目页独立记忆：两边想不想要 companion 是两回事） */
  const [docsChatOpen, setDocsChatOpen] = useState(
    () => lsGet(LS_KEYS.docsChatDockOpen, "off") === "on",
  );
  const handleSetDocsChatOpen = useCallback((next) => {
    setDocsChatOpen((cur) => {
      const v = typeof next === "function" ? Boolean(next(cur)) : Boolean(next);
      lsSet(LS_KEYS.docsChatDockOpen, v ? "on" : "off");
      return v;
    });
  }, []);
  /**
   * Docs 工作区是否打开（来自侧边栏 Docs 入口）。与 selectedProject 互斥：同一时刻只有一个工作区。
   * 取代旧的顶栏 Docs 按钮——顶栏在此为真时替换成 Docs 名胶囊（与项目胶囊同构）。
   */
  const [docsOpen, setDocsOpen] = useState(false);
  /** 对话 composer focus 信号：每次退出 workspace/切回 chat 时 +1，强制 active panel focus */
  const [composerFocusTickle, setComposerFocusTickle] = useState(0);

  /** 全局对话 composer 重新"可触达"时 +1，传下去给 ChatConversationPanel 强制 focus composer
   *  （解决 F2→F1 / 双击 Esc 后不聚焦的 bug）。
   *  composer 被挡住有两条独立路径，缺一不可：
   *    1) 工作区覆盖：selectedProject 非空 / docsOpen → workspace 兄弟层盖在上面；
   *    2) tab 隐藏：activeTab!=="chat" → 整个 ChatTab 被 hidden（display:none），composer 不在视口。
   *  F2→F1 只翻 activeTab（settings↔chat），不动 selectedProject/docsOpen，故旧的"退工作区"信号
   *  恒不触发——必须把 activeTab 也并进可触达判据。reachable false→true 即为补焦边。
   *  init null：首帧只记录、不补焦，避免 mount 时空打一发。 */
  const prevChatReachableRef = useRef(null);
  useEffect(() => {
    const reachable = activeTab === "chat" && !selectedProject && !docsOpen && !standaloneBrowserOpen;
    if (prevChatReachableRef.current === false && reachable) {
      setComposerFocusTickle((n) => n + 1);
    }
    prevChatReachableRef.current = reachable;
  }, [activeTab, selectedProject, docsOpen, standaloneBrowserOpen]);
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState(null);
  sessionRefForOpenUrl.current = session;
  useEffect(() => {
    if (session && guestBrowserOpen) {
      const next = transitionStandaloneBrowserOnLogin({ guestBrowserOpen, standaloneBrowserOpen });
      setGuestBrowserOpen(next.guestBrowserOpen);
      setStandaloneBrowserOpen(next.standaloneBrowserOpen);
    }
  }, [session, guestBrowserOpen, standaloneBrowserOpen]);
  // `null` is also the renderer's pre-hydration value. A UI hot reload must
  // not publish it as logout while the main process owns live CoBrowser tabs.
  const [sessionHydrated, setSessionHydrated] = useState(false);
  const [conversationId, setConversationId] = useState("");
  const [globalError, setGlobalError] = useState(null);
  const globalErrorSeqRef = useRef(0);
  const setError = useCallback((next) => {
    if (!next) {
      setGlobalError(null);
      return;
    }
    const entry = createGlobalErrorEntry(next, ++globalErrorSeqRef.current);
    setGlobalError(entry);
  }, []);
  const clearGlobalErrorSource = useCallback((source) => {
    setGlobalError((prev) => clearGlobalErrorBySource(prev, source));
  }, []);
  const dismissGlobalErrorEntry = useCallback((targetId) => {
    setGlobalError((prev) => dismissGlobalError(prev, targetId));
  }, []);
  const handlePanelError = useCallback((input) => {
    if (!input || (typeof input === "string" && !input.trim())) {
      setGlobalError((prev) => clearGlobalErrorBySource(prev, "panel"));
      return;
    }
    if (typeof input === "object" && !Array.isArray(input)) {
      const source = input.source === "panel-boot" ? "panel-boot" : "panel";
      const scope = typeof input.scope === "string" && input.scope.trim() ? input.scope.trim() : null;
      if (input.clear === true) {
        setGlobalError((prev) => clearGlobalErrorBySource(prev, source, scope));
        return;
      }
      const entry = createGlobalErrorEntry(
        { message: input.message, source, ...(scope ? { scope } : null) },
        ++globalErrorSeqRef.current,
      );
      if (!entry) return;
      setGlobalError(entry);
      return;
    }
    const entry = createGlobalErrorEntry(
      { message: input, source: "panel" },
      ++globalErrorSeqRef.current,
    );
    if (!entry) return;
    setGlobalError(entry);
  }, []);
  const [modelConfigReadController] = useState(createIdempotentReadController);
  const [modelConfigRetrying, setModelConfigRetrying] = useState(false);
  const [runtimeInfoReadController] = useState(createIdempotentReadController);
  const [runtimeInfoBannerRetrying, setRuntimeInfoBannerRetrying] = useState(false);
  const [dismissedAuxWarningKey, setDismissedAuxWarningKey] = useState("");
  const [loginDiagnostic, setLoginDiagnostic] = useState(null);
  const [loading, setLoading] = useState(false);
  const [runtimeInfoStore] = useState(createRuntimeInfoStore);
  const runtimeInfo = useSyncExternalStore(runtimeInfoStore.subscribe, runtimeInfoStore.getSummary);
  /** 手动拉取 runtimeInfo（如 Executor 点击状态圆点时）期间的 UI 占位与 loading */
  const [runtimeInfoRefreshing, setRuntimeInfoRefreshing] = useState(false);
  const [runtimeCtlLoading, setRuntimeCtlLoading] = useState(false);
  /** Executor 启停/重启等操作时最近一次的错误文案（用于设置页 Core 卡片红点）。refreshRuntimeInfo 失败不写此项 */
  const [runtimeControlError, setRuntimeControlError] = useState("");
  const [startupSetting, setStartupSetting] = useState({ supported: false, enabled: false });
  const [startupCtlLoading, setStartupCtlLoading] = useState(false);
  const [windowCloseBehavior, setWindowCloseBehavior] = useState({ destroyWindowOnClose: true });
  const [windowCloseCtlLoading, setWindowCloseCtlLoading] = useState(false);
  /** 主进程全局「新开对话」快捷键（主键 + 备用注册状态） */
  const [quickOpenGlobalShortcut, setQuickOpenGlobalShortcut] = useState(null);
  const [appIcon, setAppIcon] = useState({ appIcon: "tray-icon" });
  const [appIconOptions, setAppIconOptions] = useState([]);
  const [appIconCtlLoading, setAppIconCtlLoading] = useState(false);
  /** 界面主题：system 跟随 OS，light / dark 固定 */
  const [appearanceMode, setAppearanceMode] = useState("system");
  /** 界面动画：默认 all（保留所有动画），另支持 system（跟随系统）与 reduce（减少动画） */
  const [motionMode, setMotionMode] = useState(() => readInitialMotionMode(coreApi));
  const [motionError, setMotionError] = useState("");
  const motionReqSeqRef = useRef(0);
  const [availableModels, setAvailableModels] = useState({});
  const [modelPriceReference, setModelPriceReference] = useState({});
  const [selectedModel, setSelectedModel] = useState("");
  const [defaultModelLoading, setDefaultModelLoading] = useState(false);
  const [defaultModelSaving, setDefaultModelSaving] = useState(false);
  const [defaultModelError, setDefaultModelError] = useState("");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [agentIds, setAgentIds] = useState([]);
  const [draftAgentId, setDraftAgentId] = useState("");
  const [draftAgentProfile, setDraftAgentProfile] = useState({ display_name: "", call_name: "" });
  const [showModelPriceInDropdown, setShowModelPriceInDropdown] = useState(true);
  /** 本次窗口内已打开的对话（tab 行）；会持久化，下次启动后首次出现新 tab 时合并到右侧 */
  const [conversationList, setConversationListState] = useState([]);
  /** id → cowriter_layout（来自 GET /api/conversations 列表，含 layout_mode/doc_ids）。
   *  boot 时拉一次，让 ChatConversationPanel 在等首屏消息(meta+消息绑定、解密慢)时就知道要不要铺文档骨架。 */
  const [cowriterLayoutById, setCowriterLayoutById] = useState({});
  /**
   * B1：欢迎面板是 ChatTab 始终挂载的 ChatConversationPanel 实例（panelId 由 "" 适配为新 cid）。
   * - 没适配 cid 时（=""）：欢迎面板还在原生 welcome chrome；conversationList 可为空也可为非空（用户开了别的 tab）
   * - 适配 cid 后：欢迎面板的 panelId 变成 cid；conversationList[0].id === welcomeAdoptedCid，被 ChatTab 在 panel map 里跳过
   * - 用户关闭这个 cid：bump welcomeSlotInstance 让欢迎面板换 key 重挂载（清干净 React state）
   */
  const [welcomeAdoptedCid, setWelcomeAdoptedCid] = useState("");
  const [welcomeSlotInstance, setWelcomeSlotInstance] = useState(0);
  /** 启动恢复中：session 就绪到读完持久化已打开对话之间为 true，期间不渲染欢迎槽位，
   *  避免「先闪一下欢迎页(起头入场动画)再切到已恢复聊天」。恢复完置 false。 */
  const [bootRestoring, setBootRestoring] = useState(true);
  const [chatRestoreError, setChatRestoreError] = useState("");
  const [chatRestoreAttempt, setChatRestoreAttempt] = useState(0);
  /** 按 run 身份合并流与权威快照；tab 和项目对话卡共用同一投影 */
  const [panelStreamingById, setPanelStreamingById] = useState({});
  const runStateRef = useRef(null);
  if (!runStateRef.current) runStateRef.current = createConversationRunState({
    read: id => coreApi.getConversationMeta(id),
    publish: setPanelStreamingById,
  });
  const [panelUnreadById, setPanelUnreadById] = useState({});
  /** 手动标未读保护表：当前正打开会话被手动标未读（含跨端 manual 推送）时暂缓自动已读，
   *  切离/重点/起新 run/收到 unread=false 时释放。 */
  const [manualUnreadHoldById, setManualUnreadHoldById] = useState({});
  const manualUnreadHoldRef = useRef({});
  const prevActiveConvForUnreadRef = useRef("");
  /** 各会话「运行中的后台任务」集合：{ [cid]: { [taskId]: taskMeta } }。数据源为 inbox 的 task_status
   *  推送（启动 SADD / 结束 SREM），inbox_snapshot.tasks 种子（带具体 task_id）。tab ⏳ 用它判「agent
   *  未跑但后台任务在跑」。taskMeta 保留 task_status 已给的描述、设备和首次见到的开始时间，供 tab
   *  hover 卡片展示；快照只有 id 时存 true 作为降级。带具体 id 而非布尔：部分任务结束后按 id
   *  精确移除，不会残留 ⏳。 */
  const [panelRunningTasksById, setPanelRunningTasksById] = useState({});
  /** composer 性能诊断上下文：后台任务总数（默认关闭时 setContextSnapshot 只是一次廉价合并） */
  useEffect(() => {
    const total = Object.values(panelRunningTasksById).reduce(
      (sum, tasks) => sum + Object.keys(tasks || {}).length,
      0,
    );
    composerPerfDebug.setContextSnapshot({ backgroundTaskCount: total });
  }, [panelRunningTasksById]);
  /* WP3 档 B 对话访问授权 / 批量标题解密授权：已改真挂起 + 对话流内嵌卡（在发起方对话面板尾部渲染），
     inbox SSE 事件经 window 事件转给对应 panelId 的 ChatConversationPanel，不再在 App 顶层持状态/弹窗。 */
  /** eager-mint 去重：同一条子对话别因为重连收到重复事件而 mint 多次。 */
  const mintedChildrenRef = useRef(new Set());

  const sessionAccountKey = buildDesktopSessionAccountKey(session);
  const sessionAccountKeyRef = useRef(sessionAccountKey);
  sessionAccountKeyRef.current = sessionAccountKey;

  /** 等待用户结构化回应（按账号+服务端身份分桶，切号/登出首帧零残留、旧账号 SSE 尾帧自动隔离） */
  const [awaitingUserBucket, setAwaitingUserBucket] = useState({ accountKey: "", value: EMPTY_AWAITING_USER });
  const panelAwaitingUserById =
    awaitingUserBucket.accountKey === sessionAccountKey ? awaitingUserBucket.value : EMPTY_AWAITING_USER;
  const setPanelAwaitingUserById = useCallback((updater, targetKey = sessionAccountKeyRef.current) => {
    setAwaitingUserBucket((prev) => {
      const base = prev.accountKey === targetKey ? prev.value : EMPTY_AWAITING_USER;
      const next = typeof updater === "function" ? updater(base) : updater;
      return { accountKey: targetKey, value: next };
    });
  }, []);

  /** 历史对话下拉的完整列表（按账号+服务端身份绑定，切号首帧零残留、旧回包直接丢弃；
   *  fetchEpoch 记录每次 loadHistoryList 发起时的单调因果序，供侧栏区分确认前旧刷新与确认后权威刷新） */
  const [historySnapshot, setHistorySnapshot] = useState({
    accountKey: "",
    list: EMPTY_HISTORY_LIST,
    fetchEpoch: null,
  });
  const historyList =
    historySnapshot.accountKey === sessionAccountKey ? historySnapshot.list : EMPTY_HISTORY_LIST;
  const historyFetchEpoch =
    historySnapshot.accountKey === sessionAccountKey ? historySnapshot.fetchEpoch : null;
  const historyLoadSeqRef = useRef(0);
  const setHistoryList = useCallback(
    (updater, targetKey = sessionAccountKeyRef.current, fetchEpoch = undefined) => {
      setHistorySnapshot((prev) => {
        const sameAccount = prev.accountKey === targetKey;
        const base = sameAccount ? prev.list : EMPTY_HISTORY_LIST;
        const next = typeof updater === "function" ? updater(base) : updater;
        const nextEpoch =
          fetchEpoch !== undefined ? fetchEpoch : sameAccount ? prev.fetchEpoch : null;
        return { accountKey: targetKey, list: next, fetchEpoch: nextEpoch };
      });
    },
    [],
  );
  /** 账号级对话归档状态（服务端 SQLite 权威为准，按账号+服务端身份绑定，首帧零旧账号残留） */
  const [archiveSnapshot, setArchiveSnapshot] = useState(null);
  const activeArchiveSnapshot =
    archiveSnapshot && archiveSnapshot.accountKey === sessionAccountKey ? archiveSnapshot : null;
  const archiveIds = activeArchiveSnapshot ? activeArchiveSnapshot.archiveIds : EMPTY_ARCHIVE_IDS;
  const archiveSupported = Boolean(activeArchiveSnapshot?.supported);
  const archivedIds = useMemo(() => new Set(archiveIds), [archiveIds]);
  const unconfirmedArchiveIds = useMemo(
    () => new Set(activeArchiveSnapshot?.unconfirmedIds || []),
    [activeArchiveSnapshot],
  );
  const archiveSyncRef = useRef(null);
  const fetchedMissingArchiveIdsRef = useRef({ accountKey: "", ids: new Set() });
  /** 上次持久化的「已打开」对话（打开历史时从主进程读取，用于显示灰色 is-open） */
  const [persistedOpenConversations, setPersistedOpenConversations] = useState([]);
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  /** 聊天区 header tab 右键菜单：{ id, x, y } 或 null */
  const [tabContextMenu, setTabContextMenu] = useState(null);
  /** 设置页：模型 allowlist 全量数据（all_models, allowlist_ids, model_price_reference） */
  const [modelConfigForSettings, setModelConfigForSettings] = useState(null);
  const [modelCatalogueRefreshing, setModelCatalogueRefreshing] = useState(false);
  const [modelCatalogueRefreshError, setModelCatalogueRefreshError] = useState("");
  const modelCatalogueRefreshLock = useRef(false);
  const modelCatalogueSessionRef = useRef(session);
  modelCatalogueSessionRef.current = session;
  /** 设置页：当前勾选的模型 ID 列表（本地编辑态） */
  const [allowlistSelectedIds, setAllowlistSelectedIds] = useState([]);
  const [allowlistProviderKeys, setAllowlistProviderKeys] = useState(() => []);
  const [allowlistSaveError, setAllowlistSaveError] = useState("");
  const [allowlistProvidersExpanded, setAllowlistProvidersExpanded] = useState(() => ({}));
  // BYOK：每供应商 API key 输入草稿 + 保存中状态
  const [providerKeyDrafts, setProviderKeyDrafts] = useState(() => ({}));
  const [providerKeySaving, setProviderKeySaving] = useState(() => ({}));
  const [providerModelsRefreshing, setProviderModelsRefreshing] = useState(() => ({}));
  const [activeSettingsSection, setActiveSettingsSection] = useState("general");
  const [settingsAgentsTargetAgentId, setSettingsAgentsTargetAgentId] = useState("");
  const [settingsAgentsFocusToken, setSettingsAgentsFocusToken] = useState(0);
  const [showTokenUsageInChat, setShowTokenUsageInChat] = useState(true);
  const [usageCurrencyDisplay, setUsageCurrencyDisplay] = useState(() => normalizeUsageCurrencyMode());
  /** 用户偏好：闭合且 < 3s 的短思考整块不渲染（默认开启，与 web 一致） */
  const [hideShortThinking, setHideShortThinking] = useState(false);
  /** 用户偏好：生成回复时的中途发送快捷键分工（默认 enter_interject：Enter 立即穿插 / Mod+Enter 加入待发） */
  const [midGenerationSendMode, setMidGenerationSendMode] = useState(DEFAULT_MID_GEN_SEND_MODE);
  /** 本机朗读开关（per-device，仅保存在本机 localSettings，不跨端同步；默认关闭）。 */
  const [ttsAutoplay, setTtsAutoplay] = useState(() => readLocalTtsEnabled());
  /** 本机 Coding Agent 斜杠直调输入方式（per-device，默认 builder=上方构建条 / inline=输入框内联补全与胶囊）。 */
  const [directSubagentComposerMode, setDirectSubagentComposerMode] = useState(
    () => readLocalDirectSubagentComposerModeDesktop(),
  );
  /** IANA timezone belongs to the authenticated user, never this Electron process. */
  const timeZoneIdentity = session
    ? `${String(session.server_base_url || "")}\0${String(session.user_id || "")}`
    : "";
  const [timeZoneRecord, setTimeZoneRecord] = useState({ identity: "", value: DEFAULT_TIME_ZONE });
  const timeZoneIdentityRef = useRef(timeZoneIdentity);
  timeZoneIdentityRef.current = timeZoneIdentity;
  const timeZone = timeZoneRecord.identity === timeZoneIdentity
    ? timeZoneRecord.value
    : DEFAULT_TIME_ZONE;
  setFlowtaskTimeZone(timeZone);
  /** /models/config.model_thinking_strengths：每个 model_id → 支持的思考强度档列表 */
  const [modelThinkingStrengths, setModelThinkingStrengths] = useState({});
  /** /models/config.model_speed_modes：按当前 session 绑定，{ [fullModelId]: ('fast'|'ultrafast')[] } | null */
  const [modelSpeedModesState, setModelSpeedModesState] = useState(null);
  const [modelContextConfig, setModelContextConfig] = useState(null);
  /** /models/config.model_capabilities：每个 market_id → 实测能力画像（含 image_understanding / text_reading），
   *  聊天区据此判定当前模型是否能看图（决定图片附件渲染缩略图还是「图片已隐藏」占位卡片）。 */
  const [modelCapabilities, setModelCapabilities] = useState({});
  const [usageSummary, setUsageSummary] = useState(null);
  const [usageSummaryError, setUsageSummaryError] = useState(null);
  const [usageSummaryLoading, setUsageSummaryLoading] = useState(false);
  /** Executor 配置：默认工作区、允许工作区外路径 */
  const [executorConfigState, setExecutorConfigState] = useState(null);
  const [executorConfigLoading, setExecutorConfigLoading] = useState(false);
  const [executorWorkspaceRoot, setExecutorWorkspaceRoot] = useState("");
  const [executorAllowOutside, setExecutorAllowOutside] = useState(false);
  const [executorConfigSaveLoading, setExecutorConfigSaveLoading] = useState(false);
  const [executorConfigSaveError, setExecutorConfigSaveError] = useState("");
  /** 应用更新：当前版本、检查状态、新版本号、下载进度、是否已下载完成、错误信息 */
  const [appVersion, setAppVersion] = useState("");
  const [updateStatus, setUpdateStatus] = useState("idle"); // idle | checking | available | downloading | downloaded | up-to-date | error
  const [updateNewVersion, setUpdateNewVersion] = useState("");
  const [updateProgress, setUpdateProgress] = useState(0);
  const [updateError, setUpdateError] = useState("");
  const [desktopUpdateState, setDesktopUpdateState] = useState({
    status: "idle",
    availableVersion: "",
    downloadedVersion: "",
    targetVersion: "",
    progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
    error: "",
    installing: false,
    canRetry: false,
  });
  const updateInstallInFlightRef = useRef(false);
  /** 服务器返回 426：当前 Desktop 版本已被网关拒绝。null 表示未命中。 */
  const [clientOutdated, setClientOutdated] = useState(null);
  const [versionHistory, setVersionHistory] = useState([]);
  const [versionHistoryLoading, setVersionHistoryLoading] = useState(false);
  const [versionHistoryError, setVersionHistoryError] = useState("");
  const [downloadingVersion, setDownloadingVersion] = useState("");
  const [downloadingPercent, setDownloadingPercent] = useState(0);
  const [versionHistoryExpanded, setVersionHistoryExpanded] = useState(false);
  /** 构建时写入的随包 Core 版本等（bundled-manifest.json） */
  const [bundledManifest, setBundledManifest] = useState(null);
  /** 全局快捷键打开欢迎页时递增，供 ChatTab 聚焦居中输入框 */
  const [welcomeComposerFocusTick, setWelcomeComposerFocusTick] = useState(0);
  /** 仅点击主导航从非 Chat 切回 Chat 时递增，用于跳过欢迎页进场动画（快捷键不切 token，仍会播动画） */
  const [welcomeEntranceSkipToken, setWelcomeEntranceSkipToken] = useState(0);

  const selectMainTab = useCallback(
    (next) => {
      if (next === "chat" && activeTab !== "chat") {
        setWelcomeEntranceSkipToken((t) => t + 1);
      }
      setStandaloneBrowserOpen(false);
      setActiveTab(next);
    },
    [activeTab],
  );

  /** 展开更新说明的版本号，null 表示都折叠 */
  const [expandedChangelogVersion, setExpandedChangelogVersion] = useState(null);
  /** 欢迎弹窗：检测到版本变化（升级/降级）时展示；或从历史版本双击更新说明打开 */
  const [welcomeDialogOpen, setWelcomeDialogOpen] = useState(false);
  const [encryptionReloginVisible, setEncryptionReloginVisible] = useState(false);
  const [welcomeDialogKind, setWelcomeDialogKind] = useState("upgrade"); // 'upgrade' | 'downgrade'
  const [welcomeDialogPrevVersion, setWelcomeDialogPrevVersion] = useState("");
  const [welcomeDialogDisplayVersion, setWelcomeDialogDisplayVersion] = useState(""); // 弹窗中展示的版本（changelog）
  const [welcomeDialogFromDoubleClick, setWelcomeDialogFromDoubleClick] = useState(false);
  /** Windows frameless：主进程最大化状态（用于标题栏「还原」图标） */
  const [winCaptionMaximized, setWinCaptionMaximized] = useState(false);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);
  const projectChipRef = useRef(null);
  const projectMenuRef = useRef(null);
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  /** 默认工作区防抖保存：用 ref 存最新输入，避免闭包拿到旧值 */
  const executorWorkspaceRootRef = useRef("");
  const executorConfigStateRef = useRef(null);
  const executorConfigSaveLoadingRef = useRef(false);
  const executorSaveDebounceRef = useRef(null);
  const conversationListRef = useRef(conversationList);
  const conversationIdRef = useRef(conversationId);
  const pinSyncRef = useRef(null);
  const pinMetadataRef = useRef(new Map());
  const pinSelectionIdsRef = useRef([]);
  // Only user actions call this setter. Passive snapshots use setConversationListState.
  const setConversationList = useCallback((update) => {
    const previous = conversationListRef.current;
    const next = typeof update === "function" ? update(previous) : update;
    next.forEach(c => pinMetadataRef.current.set(c.id, c));
    conversationListRef.current = next;
    setConversationListState(next);
    pinSyncRef.current?.mutate(pinOperationsBetween(previous.map(c => c.id), next.map(c => c.id)));
  }, []);


  useEffect(() => {
    setFlowdocRemoteBase(session?.server_base_url || "");
  }, [session?.server_base_url]);

  // editor-core previewApi 走相对 /api/preview；desktop 把它重写到 server base 并补鉴权（#4 修 preview 401）
  useEffect(() => {
    const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    const tok = String(session?.access_token || "").trim();
    const dev = String(session?.device_id || "").trim();
    const headers = {};
    if (tok) headers.Authorization = `Bearer ${tok}`;
    if (dev) headers["X-Flops-Device-Id"] = dev;
    setDesktopApiContext({ base, headers });
  }, [session?.server_base_url, session?.access_token, session?.device_id]);

  // 同步当前登录态给主进程 cobrowserProxy（退出/切号会立即清空在线方案缓存，绝不串账号）。
  useEffect(() => {
    const payload = cobrowserProxyAuthPayload(session, sessionHydrated);
    if (!payload) return;
    try {
      void window.cobrowserProxy?.setAuth?.(payload);
    } catch {
      /* ignore */
    }
  }, [sessionHydrated, session?.user_id, session?.server_base_url, session?.access_token, session?.device_id]);

  /** macOS hiddenInset / Win frameless：顶栏布局类名 */
  useLayoutEffect(() => {
    const core = typeof window !== "undefined" ? window.flopsCore : null;
    if (!core) return;
    const root = document.documentElement;
    if (core.platform === "darwin") {
      root.classList.add("electron-macos-inset-titlebar");
    } else if (core.platform === "win32") {
      root.classList.add("electron-frameless-win");
    }
  }, []);

  const showWindowsCaptionDrag =
    typeof window !== "undefined" && window.flopsCore && window.flopsCore.platform === "win32";

  const showMacCaptionDrag =
    typeof window !== "undefined" && window.flopsCore && window.flopsCore.platform === "darwin";

  const appTopBarRef = useRef(null);
  const appTopBarCenterRef = useRef(null);
  const appTopBarEndRef = useRef(null);

  useLayoutEffect(() => {
    if (!session || typeof window === "undefined") return undefined;
    const topBarEl = appTopBarRef.current;
    const centerEl = appTopBarCenterRef.current;
    const endEl = appTopBarEndRef.current;
    if (!topBarEl || !centerEl) return undefined;

    const resolvePlatform = () => {
      const root = document.documentElement;
      if (root.classList.contains("electron-frameless-win")) return "win32";
      if (root.classList.contains("electron-macos-inset-titlebar")) return "darwin";
      return window.flopsCore?.platform || "other";
    };

    const syncTopBarLayout = () => {
      const platform = resolvePlatform();
      const viewportWidth =
        document.documentElement.clientWidth ||
        topBarEl.getBoundingClientRect().width ||
        0;
      if (viewportWidth <= 0) return;

      const capsuleNaturalWidth = measureTopBarNaturalCapsuleWidth(centerEl);
      const endContentWidth = measureTopBarEndContentWidth(endEl);
      const captionControlsEl =
        platform === "win32"
          ? document.querySelector(".window-caption-controls")
          : null;
      const captionControlsWidth = captionControlsEl
        ? captionControlsEl.getBoundingClientRect().width
        : 0;
      const macSafeLeft =
        platform === "darwin"
          ? estimateMacTrafficLightSafeLeft({
              outerWidth: window.outerWidth,
              innerWidth: window.innerWidth,
              outerHeight: window.outerHeight,
              innerHeight: window.innerHeight,
            })
          : 0;

      const layout = computeTopBarLayout({
        viewportWidth,
        capsuleNaturalWidth,
        endContentWidth,
        platform,
        captionControlsWidth,
        macSafeLeft,
      });
      applyTopBarLayoutToElement(topBarEl, layout);
    };

    syncTopBarLayout();

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncTopBarLayout();
      });
    };

    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            syncTopBarLayout();
          })
        : null;
    if (ro) {
      ro.observe(topBarEl);
      ro.observe(centerEl);
      if (centerEl.firstElementChild) ro.observe(centerEl.firstElementChild);
      if (endEl) {
        ro.observe(endEl);
        if (endEl.firstElementChild) ro.observe(endEl.firstElementChild);
      }
      const captionControlsEl = document.querySelector(".window-caption-controls");
      if (captionControlsEl) ro.observe(captionControlsEl);
    }

    const mo =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            if (ro) {
              if (centerEl.firstElementChild) ro.observe(centerEl.firstElementChild);
              if (endEl?.firstElementChild) ro.observe(endEl.firstElementChild);
            }
            syncTopBarLayout();
            scheduleSync();
          })
        : null;
    if (mo) {
      mo.observe(centerEl, { childList: true, subtree: true, attributes: true });
      if (endEl) {
        mo.observe(endEl, { childList: true, subtree: true, attributes: true });
      }
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    window.addEventListener("resize", syncTopBarLayout);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", syncTopBarLayout);
    };
  }, [session, activeTab, selectedProject, docsOpen, standaloneBrowserOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const core = window.flopsCore;
    if (!core || core.platform !== "win32") return;
    let unsub = () => {};
    (async () => {
      try {
        const r = await core.windowGetMaximized();
        if (r && typeof r.isMaximized === "boolean") setWinCaptionMaximized(r.isMaximized);
      } catch (_e) {}
    })();
    if (typeof core.onWindowMaximizedState === "function") {
      unsub = core.onWindowMaximizedState((data) => {
        if (data && typeof data.isMaximized === "boolean") setWinCaptionMaximized(data.isMaximized);
      });
    }
    return () => {
      try {
        unsub();
      } catch (_e) {}
    };
  }, []);

  const onWinDragStripDoubleClick = useCallback((e) => {
    e.preventDefault();
    const core = window.flopsCore;
    if (!core || core.platform !== "win32") return;
    core.windowToggleMaximize?.();
  }, []);

  const onWinCaptionMinimize = useCallback(() => {
    window.flopsCore?.windowMinimize?.();
  }, []);

  const onWinCaptionToggleMaximize = useCallback(async () => {
    const core = window.flopsCore;
    if (!core?.windowToggleMaximize) return;
    try {
      const r = await core.windowToggleMaximize();
      if (r && typeof r.isMaximized === "boolean") setWinCaptionMaximized(r.isMaximized);
    } catch (_e) {}
  }, []);

  const onWinCaptionClose = useCallback(() => {
    window.flopsCore?.windowClose?.();
  }, []);

  useEffect(() => {
    conversationListRef.current = conversationList;
    conversationIdRef.current = conversationId;
  }, [conversationList, conversationId]);

  const onPanelStreamingChange = useCallback((...args) => runStateRef.current.panel(...args), []);

  const clearPanelUnread = useCallback((id) => {
    if (!id) return;
    setPanelUnreadById((prev) => {
      if (!(id in prev)) return prev;
      const { [id]: _removed, ...rest } = prev;
      return rest;
    });
  }, []);

  const releaseManualUnreadHold = useCallback((id) => {
    const key = String(id || "").trim();
    if (!key) return;
    manualUnreadHoldRef.current = clearHold(manualUnreadHoldRef.current, key);
    setManualUnreadHoldById((prev) => clearHold(prev, key));
  }, []);

  const markConversationUnread = useCallback(async (id) => {
    const key = String(id || "").trim();
    if (!key) return;
    if (!coreApi || typeof coreApi.setConversationUnread !== "function") {
      setError("当前版本暂不支持手动标为未读");
      return;
    }
    const isActive = key === String(conversationIdRef.current || "").trim();
    if (isActive) {
      manualUnreadHoldRef.current = setHold(manualUnreadHoldRef.current, key);
      setManualUnreadHoldById((prev) => setHold(prev, key));
    }
    setPanelUnreadById((prev) => (prev[key] === true ? prev : { ...prev, [key]: true }));
    try {
      await coreApi.setConversationUnread({ conversationId: key, unread: true });
    } catch (e) {
      if (isActive) {
        releaseManualUnreadHold(key);
      }
      clearPanelUnread(key);
      setError(e?.message || "标为未读失败，请重试");
    }
  }, [coreApi, clearPanelUnread, releaseManualUnreadHold]);

  const fallbackModelName = useMemo(() => {
    const candidates = [
      runtimeInfo?.chat?.model,
      runtimeInfo?.chat?.model_name,
      runtimeInfo?.model,
      runtimeInfo?.model_name,
      runtimeInfo?.executor?.model,
      runtimeInfo?.executor?.model_name,
      runtimeInfo?.runtime?.model,
      runtimeInfo?.runtime?.model_name,
    ];
    const found = candidates.find((value) => typeof value === "string" && value.trim());
    return found ? found.trim() : "current-backend-model";
  }, [runtimeInfo]);

  const effectiveModelOptions = useMemo(() => {
    const entries = Object.entries(availableModels);
    if (entries.length > 0) {
      return entries
        .filter(([, modelId]) => typeof modelId === "string" && modelId.trim())
        .map(([label, modelId]) => ({
          label: label || modelId,
          value: modelId.trim(),
        }));
    }
    return [{ label: fallbackModelName, value: fallbackModelName }];
  }, [availableModels, fallbackModelName]);

  /**
   * 顶栏 picker 实际显示/高亮的模型（与 FlopsWeb effectiveSelectedModel 一致）：
   * 有活跃对话且其对话级 model 仍在可切换列表内 → 用对话 model；否则用用户默认 selectedModel（草稿/欢迎页同此）。
   */
  const effectiveSelectedModel = useMemo(() => {
    const cid = String(conversationId || "").trim();
    if (cid) {
      const conv = conversationList.find((c) => c.id === cid);
      const convModel = typeof conv?.model === "string" ? conv.model.trim() : "";
      if (convModel && effectiveModelOptions.some((o) => o.value === convModel)) {
        return convModel;
      }
    }
    return selectedModel;
  }, [conversationId, conversationList, selectedModel, effectiveModelOptions]);

  const selectedModelLabel = useMemo(() => {
    const matched = effectiveModelOptions.find((item) => item.value === effectiveSelectedModel);
    if (matched) {
      return matched.label;
    }
    return effectiveSelectedModel || fallbackModelName;
  }, [effectiveModelOptions, effectiveSelectedModel, fallbackModelName]);

  const runtimeUp = runtimeInfo ? runtimeInfo.runtime_up : false;

  const changelogByVersion = useMemo(() => {
    const map = {};
    if (Array.isArray(changelogData)) {
      for (const entry of changelogData) {
        if (entry && entry.version) map[String(entry.version)] = entry;
      }
    }
    return map;
  }, [changelogData]);

  useEffect(() => {
    function handleDocumentPointerDown(event) {
      if (modelMenuRef.current && !modelMenuRef.current.contains(event.target)) {
        setModelMenuOpen(false);
      }
      if (agentMenuRef.current && !agentMenuRef.current.contains(event.target)) {
        setAgentMenuOpen(false);
      }
      if (projectChipRef.current && !projectChipRef.current.contains(event.target)
        && !(projectMenuRef.current && projectMenuRef.current.contains(event.target))) {
        setProjectMenuOpen(false);
      }
      // historyDropdownRef 改由 ConversationSidebar 内部按「点击释放且非拖拽」收起，
      // 避免右侧按下拖顶部对话 tab 进侧栏项目/文件夹时在 mousedown 就提前关闭。
      if (tabContextMenuRef.current && !tabContextMenuRef.current.contains(event.target)) {
        setTabContextMenu(null);
      }
    }
    document.addEventListener("mousedown", handleDocumentPointerDown);
    return () => {
      document.removeEventListener("mousedown", handleDocumentPointerDown);
    };
  }, []);

  /**
   * 点击项目名胶囊 → 切换下拉。展开时按需拉一次项目列表（与 ConversationSidebar 同源 /api/flowtask/projects，
   * 同样的归档置底 + 名称本地化排序），让用户能直接跳到其他项目。
   */
  const handleToggleProjectMenu = useCallback(() => {
    setProjectMenuOpen((prev) => {
      const next = !prev;
      if (next) {
        if (projectChipRef.current) {
          const r = projectChipRef.current.getBoundingClientRect();
          setProjectMenuCoords({ top: r.bottom + 6, left: r.left });
        }
        const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");
        if (base) {
          (async () => {
            try {
              const res = await fetch(`${base}/api/flowtask/projects`, { headers: buildAuthHeaders() });
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              const data = await res.json();
              const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
              list.sort((a, b) => {
                const aa = a?.archived ? 1 : 0;
                const ab = b?.archived ? 1 : 0;
                if (aa !== ab) return aa - ab;
                return String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hans-CN");
              });
              setProjectMenuList(list);
            } catch {
              // 拉取失败保留上次列表（至少含当前项目），不打断切换交互
            }
          })();
        }
      }
      return next;
    });
  }, [session?.server_base_url]);

  const handlePickProject = useCallback((proj) => {
    setSelectedProject(proj);
    setProjectMenuOpen(false);
  }, []);

  /**
   * Mount 后（session 就绪即拉一次）预加载项目列表，让 Esc+数字能直切项目而无需先点开胶囊下拉。
   * 与 handleToggleProjectMenu 同源 /api/flowtask/projects（归档置底 + 名称本地化排序）。
   */
  useEffect(() => {
    const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    if (!base) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${base}/api/flowtask/projects`, { headers: buildAuthHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
        list.sort((a, b) => {
          const aa = a?.archived ? 1 : 0;
          const ab = b?.archived ? 1 : 0;
          if (aa !== ab) return aa - ab;
          return String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hans-CN");
        });
        if (!cancelled) setProjectMenuList(list);
      } catch {
        // 预加载失败静默：handleToggleProjectMenu 点开胶囊时还会再拉一次
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session?.server_base_url]);

  /**
   * macOS 按住 Command+` 再按数字 1-9 直切项目；Windows/Linux 保留 Esc 按住+数字。
   * projectMenuList 已在上面 mount 预加载。
   * 项目工作区仅在 activeTab==="chat" 时可见（见渲染处 selectedProject && activeTab==="chat"），故先切回 chat。
   *
   * 前缀 keyup 有多条正常丢失路径：按键中途焦点换到
   * WebContentsView（cobrowser 关浮层回焦、主进程 mw.webContents.focus()）、窗口失焦、原生菜单
   * 弹出、以及点过原生 video 控制条后的 Esc 黑洞。丢一次 held 就永久卡 true，此后在侧边栏搜索框
   * 打 1/2/3 会直接切项目。故补三道互相独立的防线：侧边栏 gate + 按住时长上限 + window blur 兜底。
   *
   * 注意这只是数字消费的其中一条路径：ConversationSidebar.jsx 自己还有一条无前缀的独立
   * 「侧边栏开着 + 按数字」监听（选项目，不依赖这里的 held），那条路径自己挡输入法/搜索框打字。
   */
  /** 跨组件信号：Command+` 后续数字已消费时，ChatTab 不再切换侧栏。 */
  const projectJumpEscConsumedRef = useRef(false);
  useEffect(() => {
    // 按住态和 5 秒超时由 dispatcher 管理；macOS 用 Command+` 作为项目导航前缀。
    const clearEscHold = () => {
      dispatcher.setEscapeHeld(false);
    };
    const onDown = (e) => {
      if (!isMac() && e.key === "Escape") {
        dispatcher.setEscapeHeld(true);
        projectJumpEscConsumedRef.current = false;
        return;
      }
      if (isCommandBackquotePress(e)) {
        dispatcher.setCommandBackquoteHeld(true);
        projectJumpEscConsumedRef.current = false;
        return;
      }

    };
    const releaseProjects = Array.from({length:9}, (_,i) => dispatcher.register(`workspace.project.select.${i+1}`, () => {
      const proj=projectMenuList[i];if(!proj)return;
      projectJumpEscConsumedRef.current=true;
      setStandaloneBrowserOpen(false);setActiveTab('chat');setDocsOpen(false);setSelectedProject(proj);
      setHistoryDropdownOpen(false);
      setProjectSubTab(lsGet(LS_KEYS.projectSubtab, '') || PROJECT_SUBTABS[0].key);
    }));
    const releaseDocs = dispatcher.register('workspace.docs.open', () => {
      clearEscHold();projectJumpEscConsumedRef.current=true;
      setStandaloneBrowserOpen(false);setSelectedProject(null);setDocsOpen(true);setHistoryDropdownOpen(false);
    });
    const onUp = (e) => {
      if (!isMac() && e.key === "Escape") {
        clearEscHold();
        return;
      }
      if (isCommandBackquoteRelease(e)) {
        dispatcher.setCommandBackquoteHeld(false);
        // 注意：不要在这里 reset projectJumpEscConsumedRef。它和 ChatTab 的 Backquote keyup
        // 都挂在 window 上，触发顺序不保证；若 index.js 的 keyup 先跑会把标记清成 false，
        // ChatTab keyup 读到 false 就误开侧边栏。consumed 已在每次 Backquote keydown（上面）重置，
        // 这里留给 ChatTab keyup 读完即可。
      }
    };
    const captureProjectPrefix = isMac();
    window.addEventListener("keydown", onDown, captureProjectPrefix);
    window.addEventListener("keyup", onUp, captureProjectPrefix);
    // 防线 3：焦点离开本渲染层（切到 WebContentsView / 别的窗口）后 keyup 必然收不到，就地清残留。
    const clearProjectPrefix = () => { clearEscHold(); dispatcher.setCommandBackquoteHeld(false); };
    window.addEventListener("blur", clearProjectPrefix);
    return () => {
      releaseProjects.forEach(fn=>fn());releaseDocs();
      window.removeEventListener("keydown", onDown, captureProjectPrefix);
      window.removeEventListener("keyup", onUp, captureProjectPrefix);
      window.removeEventListener("blur", clearProjectPrefix);
    };
  }, [projectMenuList, activeTab]);

  /** F1–F... → 当前上下文的第 N 个顶部 tab（不数的按 n 切）。
   *  Global Chat 态：F1=Chat, F2=Settings
   *  Project 态：F1=Chats, F2=Tasks, F3=Info
   *  Docs 态 / Settings 页：不响应 */
  useEffect(() => {
    const cleanups = [1,2,3].map(n => dispatcher.register(`workspace.tab.select.${n}`, () => {
      if (standaloneBrowserOpen) return;
      // 项目工作区（chat 页 + 选中 project）：切项目子 tab
      if (activeTab === "chat" && selectedProject) {
        const idx = n - 1;
        if (idx < PROJECT_SUBTABS.length) { const k = PROJECT_SUBTABS[idx].key; setProjectSubTab(k); lsSet(LS_KEYS.projectSubtab, k); }
        return;
      }
      // 全局 Chat 页（无项目且非 Docs）：切 Chat / Settings
      if (activeTab === "chat" && !selectedProject && !docsOpen) {
        if (n === 1) setActiveTab("chat");
        else if (n === 2) {
          setHistoryDropdownOpen(false);
          setActiveTab("settings");
        }
        return;
      }
      // 设置页：F1 回到 Chat
      if (activeTab === "settings") {
        if (n === 1) setActiveTab("chat");
        return;
      }
    }));
    return () => cleanups.forEach(fn => fn());
  }, [activeTab, selectedProject, docsOpen, standaloneBrowserOpen]);

  const sessionRefForModelConfig = useRef(session);
  sessionRefForModelConfig.current = session;
  const fallbackModelNameRef = useRef(fallbackModelName);
  fallbackModelNameRef.current = fallbackModelName;

  const applyModelConfigResponse = useCallback(
    (targetSession, res) => {
      setModelContextConfig({ session: targetSession, config: res });
      setModelSpeedModesState({ session: targetSession, map: extractModelSpeedModes(res) });
      const rawMap = res?.available_models;
      const normalizedMap =
        rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
          ? Object.fromEntries(
              Object.entries(rawMap)
                .filter(([label, modelId]) => typeof label === "string" && typeof modelId === "string")
                .map(([label, modelId]) => [label.trim(), modelId.trim()])
                .filter(([label, modelId]) => label && modelId && !modelId.split(":").pop().startsWith("xai/")),
            )
          : {};
      const firstModel = Object.values(normalizedMap)[0] || fallbackModelNameRef.current;
      setAvailableModels(normalizedMap);
      setModelPriceReference(res?.model_price_reference && typeof res.model_price_reference === "object" ? res.model_price_reference : {});
      setModelThinkingStrengths(
        res?.model_thinking_strengths && typeof res.model_thinking_strengths === "object" && !Array.isArray(res.model_thinking_strengths)
          ? res.model_thinking_strengths
          : {},
      );
      setModelCapabilities(
        res?.model_capabilities && typeof res.model_capabilities === "object" && !Array.isArray(res.model_capabilities)
          ? res.model_capabilities
          : {},
      );
      setSelectedModel(
        (typeof res?.selected_model === "string" && res.selected_model.trim()) ||
          firstModel,
      );
      setAllowlistProviderKeys(providerKeysFromConfigResponse(res));
      clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
    },
    [clearGlobalErrorSource],
  );

  const loadModelConfig = useCallback(
    (targetSession = sessionRefForModelConfig.current) => {
      if (!targetSession || !coreApi || typeof coreApi.getModelConfig !== "function") {
        return Promise.resolve({ status: "skipped" });
      }
      return modelConfigReadController.run({
        scope: targetSession,
        fetcher: () => coreApi.getModelConfig(),
        onBusyChange: setModelConfigRetrying,
        onSuccess: (res) => {
          applyModelConfigResponse(targetSession, res);
        },
        onError: (e) => {
          setError({
            message: e?.message || String(e),
            source: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
            retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG,
          });
        },
      });
    },
    [coreApi, modelConfigReadController, applyModelConfigResponse, setError],
  );

  useEffect(() => {
    clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
    if (!session || !coreApi || typeof coreApi.getModelConfig !== "function") {
      modelConfigReadController.invalidate(null);
      setAvailableModels({});
      setModelSpeedModesState(null);
      setSelectedModel("");
      setModelMenuOpen(false);
      return undefined;
    }

    modelConfigReadController.invalidate(session);
    void loadModelConfig(session);
    return () => {
      modelConfigReadController.invalidate(null);
    };
  }, [session, coreApi, modelConfigReadController, loadModelConfig, clearGlobalErrorSource]);

  /** 从主进程 settings.json 加载「是否在模型下拉框显示价格」 */
  useEffect(() => {
    if (!coreApi || typeof coreApi.getShowModelPriceInDropdown !== "function") return;
    coreApi
      .getShowModelPriceInDropdown()
      .then((res) => {
        if (res && typeof res.showModelPriceInDropdown === "boolean") {
          setShowModelPriceInDropdown(res.showModelPriceInDropdown);
        }
      })
      .catch(() => {});
  }, [coreApi]);

  const loadUsageSummary = useCallback(async () => {
    if (!coreApi || typeof coreApi.getUsageSummary !== "function") return;
    setUsageSummaryLoading(true);
    setUsageSummaryError(null);
    try {
      const data = await coreApi.getUsageSummary({ days: 90 });
      if (data && data.ok === false) {
        throw new Error(data.error || "加载失败");
      }
      const { ok: _ok, error: _err, ...rest } = data || {};
      setUsageSummary(Object.keys(rest).length > 0 ? rest : null);
    } catch (e) {
      setUsageSummaryError(e?.message || String(e));
      setUsageSummary(null);
    } finally {
      setUsageSummaryLoading(false);
    }
  }, [coreApi]);

  // ── 启动时同步服务端用户偏好 ──────────────────────────────────────────
  // 这里必须在 session 就绪后立即执行，不能等用户点开设置页。
  // 用户可能永远不进入设置页，但 thinking 显示、token 用量、货币单位、TTS
  // 这些偏好会影响所有页面的行为。漏拉 = 用错误默认值渲染 = bug。
  //
  // 历史教训：曾有一个 useEffect 只同步了 tts_autoplay，导致
  // hide_short_thinking 长期停留在 useState 默认值，用户看不到 thinking。
  //
  // 之后每次进入设置页也会重新拉取（跨端同步场景），但这个启动拉取是
  // 保底——确保 app 一打开就用正确的偏好渲染。
  const [prefsJustSynced, setPrefsJustSynced] = useState(false);
  useEffect(() => {
    if (session && coreApi && typeof coreApi.getLayoutPreferences === "function") {
      coreApi.getLayoutPreferences().then((res) => {
        const p = res?.preferences;
        if (!p || typeof p !== "object") return;
        if (typeof p.show_token_usage_in_chat === "boolean") {
          setShowTokenUsageInChat(p.show_token_usage_in_chat);
        }
        if (typeof p.hide_short_thinking === "boolean") {
          setHideShortThinking(p.hide_short_thinking);
        }
        setMidGenerationSendMode(normalizeMidGenerationSendMode(p.mid_generation_send_mode));
        if (p.usage_currency_display != null) {
          setUsageCurrencyDisplay(normalizeUsageCurrencyMode(p.usage_currency_display));
        }
        setPrefsJustSynced(true);
      }).catch(() => {});
    }
  }, [session, coreApi]);

  // FlowTask, daily-memory, and the web shell share this server-side identity
  // preference.  Missing old records intentionally retain Shanghai semantics.
  useEffect(() => {
    const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    const token = String(session?.access_token || "").trim();
    if (!base || !token) {
      setTimeZoneRecord({ identity: "", value: DEFAULT_TIME_ZONE });
      setFlowtaskTimeZone(DEFAULT_TIME_ZONE);
      return undefined;
    }
    let cancelled = false;
    setTimeZoneRecord((previous) => (
      previous.identity === timeZoneIdentity
        ? previous
        : { identity: timeZoneIdentity, value: DEFAULT_TIME_ZONE }
    ));
    fetch(`${base}/api/user/timezone`, { headers: { Authorization: `Bearer ${token}` } })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (cancelled || timeZoneIdentityRef.current !== timeZoneIdentity) return;
        const next = normalizeTimeZone(data?.time_zone ?? data?.timeZone) || DEFAULT_TIME_ZONE;
        setTimeZoneRecord({ identity: timeZoneIdentity, value: next });
        setFlowtaskTimeZone(next);
      })
      .catch(() => {
        if (!cancelled && timeZoneIdentityRef.current === timeZoneIdentity) {
          setTimeZoneRecord({ identity: timeZoneIdentity, value: DEFAULT_TIME_ZONE });
          setFlowtaskTimeZone(DEFAULT_TIME_ZONE);
        }
      });
    return () => { cancelled = true; };
  }, [session?.server_base_url, session?.access_token, timeZoneIdentity]);

  const handleTimeZoneChange = useCallback(async (value) => {
    const next = normalizeTimeZone(value);
    if (!next) throw new Error("请输入有效的 IANA 时区，例如 Asia/Shanghai。");
    const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    const token = String(session?.access_token || "").trim();
    if (!base || !token) throw new Error("登录状态不可用，无法保存时区。");
    const previous = timeZone;
    const requestIdentity = timeZoneIdentity;
    setTimeZoneRecord({ identity: requestIdentity, value: next });
    setFlowtaskTimeZone(next);
    try {
      const response = await fetch(`${base}/api/user/timezone`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ time_zone: next }),
      });
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(detail || `HTTP ${response.status}`);
      }
      const data = await response.json();
      const saved = normalizeTimeZone(data?.time_zone ?? data?.timeZone) || next;
      if (timeZoneIdentityRef.current === requestIdentity) {
        setTimeZoneRecord({ identity: requestIdentity, value: saved });
        setFlowtaskTimeZone(saved);
      }
      return saved;
    } catch (error) {
      if (timeZoneIdentityRef.current === requestIdentity) {
        setTimeZoneRecord({ identity: requestIdentity, value: previous });
        setFlowtaskTimeZone(previous);
      }
      throw error;
    }
  }, [session?.server_base_url, session?.access_token, timeZone, timeZoneIdentity]);

  useEffect(() => {
    if (activeTab !== "settings" || activeSettingsSection !== "usage" || !session) return;
    loadUsageSummary();
  }, [activeTab, activeSettingsSection, session, loadUsageSummary]);

  /** 设置页：进入时拉取 allowlist 全量数据 */
  useEffect(() => {
    if (activeTab !== "settings" || !session || !coreApi || typeof coreApi.getModelConfig !== "function") {
      return;
    }
    setAllowlistSaveError("");
    setDefaultModelLoading(true);
    setDefaultModelError("");
    let active = true;
    coreApi
      .getModelConfig()
      .then((res) => {
        if (!active) return;
        clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
        refreshModelSwitcherFromAllowlistResponse(res);
        const allModels = res?.all_models && typeof res.all_models === "object" ? res.all_models : {};
        const ids = Array.isArray(res?.allowlist_ids) ? res.allowlist_ids : [];
        const prov = providerKeysFromConfigResponse(res);
        setAllowlistProviderKeys(prov);
        setModelConfigForSettings({
          ...res, // Preserve context-window provenance and SIWC connection metadata.
          all_models: allModels,
          allowlist_ids: ids,
          allowlist_provider_keys: prov,
          allowlist_provider_catalog: Array.isArray(res?.allowlist_provider_catalog)
            ? res.allowlist_provider_catalog
            : [],
          model_price_reference: res?.model_price_reference || {},
          model_capabilities:
            res?.model_capabilities && typeof res.model_capabilities === "object"
              ? res.model_capabilities
              : {},
          model_provider_keys:
            res?.model_provider_keys &&
            typeof res.model_provider_keys === "object" &&
            !Array.isArray(res.model_provider_keys)
              ? res.model_provider_keys
              : {},
          model_thinking_strengths:
            res?.model_thinking_strengths && typeof res.model_thinking_strengths === "object"
              ? res.model_thinking_strengths
              : {},
          // BYOK key 状态 + 订阅信息（缺了这俩，刷新后已配置的供应商就不显示了）
          provider_key_status:
            res?.provider_key_status && typeof res.provider_key_status === "object"
              ? res.provider_key_status
              : {},
          official_subscription:
            res?.official_subscription && typeof res.official_subscription === "object"
              ? res.official_subscription
              : {},
        });
        setAllowlistSelectedIds(ids);
      })
      .catch((e) => {
        if (!active) return;
        setModelConfigForSettings(null);
        setAllowlistSelectedIds([]);
        setAllowlistSaveError(e?.message || String(e));
        setDefaultModelError("模型列表加载失败，请重新进入设置页重试。");
      })
      .finally(() => {
        if (active) setDefaultModelLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeTab, session, coreApi, clearGlobalErrorSource]);

  /** 把列表里的 cowriter_layout 合进 id→layout 映射（boot 骨架 + 历史下拉刷新共用） */
  const mergeCowriterLayoutMap = useCallback((list) => {
    if (!Array.isArray(list)) return;
    setCowriterLayoutById((prev) => {
      const next = { ...prev };
      for (const c of list) {
        if (c && c.id) next[c.id] = c.cowriter_layout && typeof c.cowriter_layout === "object" ? c.cowriter_layout : null;
      }
      return next;
    });
  }, []);

  // boot：session 就绪后即预载「全部对话」列表（historyList）——让侧栏一打开就有数据、计数/列表零延迟，
  // 不必等下拉打开。同一份 Core 列表顺带填 cowriterLayoutById（loadHistoryList 内已 mergeCowriterLayoutMap，
  // 赶在首屏消息解密完成前让面板知道要不要铺文档骨架），故不再单独拉一次轻量列表。失败静默保留旧列表。
  useEffect(() => {
    if (!session || !coreApi || typeof coreApi.listConversations !== "function") return;
    void loadHistoryList();
  }, [session, coreApi]);

  /** 仅在下拉打开时拉取，用于「历史对话」下拉列表，不参与 tab 行 */
  /**
   * 列表驱动自动 mint：把列表里所有 pre-mint 的加密子对话就地升级成 direct。
   *
   * eager-mint 靠 SSE subagent_child_spawned 触发，客户端不在线（或那条事件丢了）时 spawn
   * 出来的子对话就一直停在 pre-mint —— 侧栏显示「子对话 · 待解锁」，得等用户点进去才自愈。
   * 这里每次拉完列表顺手扫一遍，用户既不用打开侧栏、也不用打开子对话。
   *
   * 判定直接用 Core 在列表里标好的 locked_reason（Core 侧同一套形态判定），
   * 密钥编排也全在 Core（renderer 不直连 flops server、也不该在这里碰 K_user）。
   * mint 成功后重拉一次列表，把 Core 那边已经变 direct 的标题换上来。
   */
  async function autoMintPreMintChildren(list) {
    if (!coreApi || !Array.isArray(list) || list.length === 0) return;
    const pending = list
      .filter((c) => c && c.locked_reason === "need_parent")
      .map((c) => String(c.id || "").trim())
      .filter((id) => id && !mintedChildrenRef.current.has(id));
    if (pending.length === 0) return;
    let minted = 0;
    // 并发封顶 3：一次列表里可能有十几条待 mint，串行太慢、全并发又太冲
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const id = pending[cursor];
        cursor += 1;
        mintedChildrenRef.current.add(id);
        try {
          const res = await fetchRuntimeCoreOrV1(
            coreApi.runtimeBaseUrl,
            "/core/chat/mint_child_kconv",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ child_conversation_id: id }),
            },
          );
          if (!res.ok) {
            mintedChildrenRef.current.delete(id); // 网络失败 → 下一轮列表允许重试
            continue;
          }
          const data = await res.json().catch(() => ({}));
          if (data?.minted) minted += 1;
        } catch {
          mintedChildrenRef.current.delete(id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
    if (minted > 0) void loadHistoryList();
  }

  async function loadHistoryList() {
    if (!coreApi || typeof coreApi.listConversations !== "function" || !session) return;
    const capturedKey = sessionAccountKeyRef.current;
    if (!capturedKey) return;
    const reqSeq = ++historyLoadSeqRef.current;
    const fetchEpoch = nextPlacementCausalEpoch();
    try {
      const res = await coreApi.listConversations();
      if (sessionAccountKeyRef.current !== capturedKey || reqSeq !== historyLoadSeqRef.current) {
        return;
      }
      const list = res?.conversations && Array.isArray(res.conversations) ? res.conversations : [];
      mergeCowriterLayoutMap(list);
      setPanelAwaitingUserById((prev) => mergeAwaitingUserFromConversations(prev, list), capturedKey);
      setHistoryList(
        list.map((c) => ({
          id: c.id,
          title: c.title || "新对话",
          updated_at: c.updated_at,
          encrypted: c.encrypted,
          // 侧栏「项目/文件夹」分组用：归属字段随列表透传（null = 未归属）。
          // Core 列表已在 Python 侧解密 title，侧栏项目分组直接用这份数据，不再直连网关拉取。
          flowtask_project_id: c.flowtask_project_id ?? null,
          flowtask_folder_id: c.flowtask_folder_id ?? null,
          // S9 加密子对话：Core 解不开时标 'need_parent'（钥匙在发起它的那个对话手里）。
          // 不透传的话侧栏只能显示服务端哨兵 [encrypted title]，用户无从知道该怎么办。
          locked_reason: c.locked_reason ?? null,
          // Phase 2 可恢复删除状态：透传 deleting* 字段，确保侧栏立即/刷新后始终呈现「删除中 · 重试」灰态
          deleting: Boolean(c.deleting) || c.deletion_state === "deleting",
          deletion_state: c.deletion_state ?? null,
          deletion_error: c.deletion_error ?? null,
          deletion_retryable: Boolean(c.deletion_retryable),
        })),
        capturedKey,
        fetchEpoch,
      );
      list.forEach(c => pinMetadataRef.current.set(c.id, mergePinTabMetadata(pinMetadataRef.current.get(c.id), c)));
      const rows = refreshPinTabMetadata(conversationListRef.current, pinMetadataRef.current);
      conversationListRef.current = rows;
      setConversationListState(rows);
      // 列表已经渲染出去了，mint 在后台补做，不 await（它要打好几趟网络）
      void autoMintPreMintChildren(list);
    } catch (_e) {
      // 静默失败：保留已有 historyList（预载 / 后台刷新都不该因一次失败清空侧栏）；
      // 首次加载失败时 historyList 本即为初始空值，无需显式清空。
    }
  }

  /** 从服务器删除对话（对话对象及全部记录），并刷新历史、已打开列表与归档状态 */
  async function handleDeleteConversation(id) {
    if (!id || !coreApi || typeof coreApi.deleteConversation !== "function") return;
    const capturedKey = sessionAccountKeyRef.current;
    const sid = String(id);
    if (!capturedKey) return;
    try {
      await coreApi.deleteConversation(id);
      if (sessionAccountKeyRef.current !== capturedKey) return;
      try {
        window.dispatchEvent(new CustomEvent("flowdocDocTreeChanged"));
      } catch { /* ignore */ }
      // 使删除前发起的在途列表请求失效，避免旧 GET 回包把已删会话重新写回 historyList。
      historyLoadSeqRef.current += 1;
      pinMetadataRef.current.delete(id);
      setHistoryList((prev) => prev.filter((c) => String(c.id) !== sid), capturedKey);
      setConversationList((prev) => prev.filter((c) => String(c.id) !== sid));
      setPanelAwaitingUserById((prev) => {
        if (!(id in prev) && !(sid in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        delete next[sid];
        return next;
      }, capturedKey);
      // 服务端删除级联清除归档记录：清理内存未知状态并主动对账，确保即使 SSE 断流/延迟归档集也立即收敛。
      const archiveEntry = archiveSyncRef.current;
      if (archiveEntry && archiveEntry.accountKey === capturedKey) {
        archiveEntry.sync.clearConversation(sid);
        void archiveEntry.sync.refresh({ silentOnError: true }).catch(() => {});
      }
      /* B1: 删除欢迎面板适配的 cid → 重置欢迎槽位（与 closeConversationTab 一致） */
      setWelcomeAdoptedCid((adopted) => {
        if (adopted && String(adopted) === sid) {
          setWelcomeSlotInstance((v) => v + 1);
          return "";
        }
        return adopted;
      });
      if (
        sessionAccountKeyRef.current === capturedKey &&
        String(conversationIdRef.current || "") === sid
      ) {
        const remaining = (conversationListRef.current || []).filter((c) => String(c.id) !== sid);
        if (remaining.length > 0) {
          selectConversation(remaining[0].id);
        } else {
          setConversationId("");
        }
      }
    } catch (e) {
      if (sessionAccountKeyRef.current === capturedKey) {
        const msg = e?.message || String(e);
        if (isDeletePendingRecoveryError(e)) {
          setHistoryList((prev) => markConversationDeletingInList(prev, sid, msg), capturedKey);
          setConversationList((prev) => prev.filter((c) => String(c.id) !== sid));
          void loadHistoryList();
        }
        setError(msg);
      }
    }
  }

  // S9：打开父对话时 Core 顺带解出了它名下子对话的 K_conv（见 runtime_service
  // decrypt_subagent_children_into_cache）。此刻侧栏里那几条子会话还是「待解锁」，
  // 而列表数据本身没变化 —— 只有重拉一次 Core 列表才会带上解好的标题。
  useEffect(() => {
    if (!session) return undefined;
    const onKConvCacheUpdated = () => { void loadHistoryList(); };
    window.addEventListener('flops-kconv-cache-updated', onKConvCacheUpdated);
    return () => window.removeEventListener('flops-kconv-cache-updated', onKConvCacheUpdated);
  }, [session, coreApi]);

  // 侧栏打开时的静默后台刷新：historyList 已在 session 就绪时预载，这里只在打开瞬间悄悄对齐最新数据
  // （loadHistoryList 不清空、只在完成时替换，失败保留旧值），故打开不闪空态、不显示加载态。
  useEffect(() => {
    if (historyDropdownOpen && session) {
      loadHistoryList();
      setPersistedOpenConversations(conversationListRef.current);
    }
  }, [historyDropdownOpen]);

  /** Server owns membership/order/collapse; per-user cache retains titles and migration seeds. */
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    let restoringSelection = true;
    setBootRestoring(true);
    setChatRestoreError("");
    pinSelectionIdsRef.current = [];
    const cacheKey = `cache.conversationPins.${session.user_id}`;
    const cached = lsGetJSON(cacheKey, []);
    pinMetadataRef.current = new Map((Array.isArray(cached) ? cached : []).map(c => [c.id, c]));
    conversationListRef.current = [];
    setConversationListState([]);
    setConversationId("");
    const sync = createPinSync({
      cachedIds: [...pinMetadataRef.current.keys()],
      cachedCollapsedIds: [...pinMetadataRef.current.values()].filter(c => c.collapsed).map(c => c.id),
      request: async operations => {
        const base = String(session.server_base_url).replace(/\/$/, "");
        const res = await fetch(`${base}/api/user/conversation-pins`, {
          method: operations ? "POST" : "GET",
          signal: AbortSignal.timeout(12000),
          headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
          ...(operations ? { body: JSON.stringify({ operations }) } : {}),
        });
        if (!res.ok) throw new Error(`Pin 同步失败 (${res.status})`);
        return res.json();
      },
      onChange: (ids, _seq, collapsedIds, collapseInitialized) => {
        const previousIds = pinSelectionIdsRef.current;
        pinSelectionIdsRef.current = ids;
        // Retain migration seeds while an old-schema SSE races bootstrap or migration fails.
        const rows = ids.map(id => ({
          ...(pinMetadataRef.current.get(id) || { id, title: "新对话" }),
          collapsed: collapseInitialized ? collapsedIds.includes(id) : !!pinMetadataRef.current.get(id)?.collapsed,
        }));
        conversationListRef.current = rows;
        setConversationListState(rows);
        setPersistedOpenConversations(rows);
        lsSetJSON(cacheKey, rows);
        const savedId = lsGet(LS_KEYS.activeConversation, "");
        const restoring = restoringSelection;
        setConversationId(current => reconcilePinTabSelection(current, previousIds, ids, savedId, restoring));
        setWelcomeAdoptedCid(current => {
          if (current && !ids.includes(current)) {
            setWelcomeSlotInstance(v => v + 1);
            return "";
          }
          return current;
        });
      },
      onError: error => {
        if (cancelled) return;
        const message = error?.name === "TimeoutError"
          ? "加载已打开的对话超时（12 秒），请稍后重试。"
          : error?.message || String(error);
        if (restoringSelection) setChatRestoreError(message);
        else setError(message);
      },
    });
    pinSyncRef.current = sync;
    (async () => {
      // The legacy file is not account-scoped. Claim it once to prevent cross-account migration.
      const ownerKey = "app.conversationPinsLegacyOwner";
      const owner = lsGet(ownerKey, "");
      let legacy = [];
      if (!owner || owner === session.user_id) {
        lsSet(ownerKey, session.user_id);
        try { legacy = await coreApi?.getOpenConversations?.() || []; } catch {}
      }
      if (cancelled) return;
      legacy.forEach(c => { if (!pinMetadataRef.current.has(c.id)) pinMetadataRef.current.set(c.id, c); });
      const localCollapsedIds = [...pinMetadataRef.current.values()].filter(c => c.collapsed).map(c => c.id);
      const starting = sync.start(legacy.map(c => c.id).filter(Boolean), localCollapsedIds);
      await starting;
      restoringSelection = false;
      if (!cancelled) setBootRestoring(false);
    })();
    return () => { cancelled = true; sync.dispose(); if (pinSyncRef.current === sync) pinSyncRef.current = null; };
  }, [session?.user_id, session?.access_token, session?.server_base_url, coreApi, chatRestoreAttempt]);

  /** Account-scoped conversation archives: server owns membership, SSE converges across devices. */
  useEffect(() => {
    fetchedMissingArchiveIdsRef.current = { accountKey: sessionAccountKey, ids: new Set() };
    if (!session || !session.server_base_url || !session.access_token || !sessionAccountKey) {
      archiveSyncRef.current = null;
      return undefined;
    }
    let cancelled = false;
    const capturedKey = sessionAccountKey;
    const base = String(session.server_base_url).replace(/\/$/, "");
    const token = session.access_token;
    const sync = createConversationArchiveSync({
      request: async (change, { signal, opId, includeItemRevs } = {}) => {
        const suffix = change ? `/${encodeURIComponent(change.id)}` : "";
        const params = [];
        if (!change && includeItemRevs) params.push("include_item_revs=1");
        if (!change && opId) params.push(`op_id=${encodeURIComponent(opId)}`);
        const query = params.length > 0 ? `?${params.join("&")}` : "";
        const { signal: reqSignal, cleanup } = composeArchiveRequestSignal(signal, 12000);
        try {
          const res = await fetch(`${base}/api/user/conversation-archives${suffix}${query}`, {
            method: change ? "PUT" : "GET",
            signal: reqSignal,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(change ? { "Content-Type": "application/json" } : {}),
            },
            ...(change
              ? {
                  body: JSON.stringify({
                    archived: change.archived,
                    ...(change.op_id ? { op_id: change.op_id } : {}),
                    ...(change.expected_item_rev !== undefined
                      ? { expected_item_rev: change.expected_item_rev }
                      : {}),
                  }),
                }
              : {}),
          });
          if (!res.ok) {
            let detail = "";
            let conflictSnapshot = null;
            let conflictMessage = "";
            let casGateMode = "";
            let casGateMessage = "";
            let archiveErrorCode = "";
            let archiveErrorMessage = "";
            let archiveSnapshot = null;
            try {
              const body = await res.json();
              if (body && typeof body.detail === "string") {
                detail = body.detail;
              } else if (body && body.detail && typeof body.detail === "object") {
                if (typeof body.detail.message === "string") {
                  detail = body.detail.message;
                  conflictMessage = body.detail.message;
                  archiveErrorMessage = body.detail.message;
                }
                if (body.detail.snapshot && typeof body.detail.snapshot === "object") {
                  conflictSnapshot = body.detail.snapshot;
                  archiveSnapshot = body.detail.snapshot;
                }
                if (typeof body.detail.code === "string") {
                  archiveErrorCode = body.detail.code;
                }
                if (
                  body.detail.code === "archive_cas_gate_not_enforced" &&
                  typeof body.detail.cas_gate_mode === "string"
                ) {
                  casGateMode = body.detail.cas_gate_mode;
                  casGateMessage = typeof body.detail.message === "string" ? body.detail.message : "";
                }
              }
            } catch {
              /* ignore */
            }
            const extra = {};
            if (conflictSnapshot) extra.conflictSnapshot = conflictSnapshot;
            if (conflictMessage) extra.conflictMessage = conflictMessage;
            if (casGateMode) extra.casGateMode = casGateMode;
            if (casGateMessage) extra.casGateMessage = casGateMessage;
            if (archiveErrorCode) extra.archiveErrorCode = archiveErrorCode;
            if (archiveErrorMessage) extra.archiveErrorMessage = archiveErrorMessage;
            if (archiveSnapshot) extra.archiveSnapshot = archiveSnapshot;
            throw createArchiveHttpError(
              res.status,
              detail ? `归档同步失败 (${res.status}): ${detail}` : `归档同步失败 (${res.status})`,
              Object.keys(extra).length > 0 ? extra : null,
            );
          }
          return res.json();
        } catch (err) {
          if (reqSignal?.aborted && reqSignal.reason?.name === "TimeoutError") {
            throw reqSignal.reason;
          }
          throw err;
        } finally {
          cleanup();
        }
      },
      onChange: (next) => {
        if (cancelled || sessionAccountKeyRef.current !== capturedKey) return;
        setArchiveSnapshot({
          accountKey: capturedKey,
          archiveIds: next.archiveIds,
          unconfirmedIds: [...(next.unconfirmedIds || [])],
          supported: next.supported,
        });
      },
      onPinFrame: (pinFrame) => {
        if (cancelled || sessionAccountKeyRef.current !== capturedKey) return;
        pinSyncRef.current?.receive(pinFrame);
      },
      onError: (err) => {
        if (cancelled || err?.disposed || sessionAccountKeyRef.current !== capturedKey) return;
        const message =
          err?.name === "TimeoutError"
            ? "归档状态同步超时，请稍后重试。"
            : err?.message || String(err);
        setError(message);
      },
    });
    const entry = { accountKey: capturedKey, sync };
    archiveSyncRef.current = entry;
    void sync.start();
    const onOnline = () => {
      if (cancelled || archiveSyncRef.current !== entry) return;
      void sync.refresh({ silentOnError: true }).catch(() => {});
    };
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      window.removeEventListener("online", onOnline);
      sync.dispose();
      if (archiveSyncRef.current === entry) archiveSyncRef.current = null;
    };
  }, [sessionAccountKey, session?.access_token]);

  /** 别端新建并归档的会话可能尚未在 historyList 中：按需静默拉一次对齐卡片 */
  useEffect(() => {
    if (!sessionAccountKey || archiveIds.length === 0) return;
    if (fetchedMissingArchiveIdsRef.current.accountKey !== sessionAccountKey) {
      fetchedMissingArchiveIdsRef.current = { accountKey: sessionAccountKey, ids: new Set() };
    }
    const known = new Set(historyList.map((c) => String(c.id)));
    const missing = [];
    for (const id of archiveIds) {
      const sid = String(id);
      if (!known.has(sid) && !fetchedMissingArchiveIdsRef.current.ids.has(sid)) {
        missing.push(sid);
      }
    }
    if (missing.length === 0) return;
    missing.forEach((sid) => fetchedMissingArchiveIdsRef.current.ids.add(sid));
    void loadHistoryList();
  }, [sessionAccountKey, archiveIds, historyList]);

  const handleSetConversationArchived = useCallback(async (id, archived) => {
    const sid = String(id ?? "").trim();
    const entry = archiveSyncRef.current;
    if (!sid || !entry || entry.accountKey !== sessionAccountKeyRef.current) return null;
    if (archived) {
      // Drain any local in-flight pin mutations first so an earlier `add`/`move` cannot
      // race behind the archive PUT and re-pin the conversation.
      await pinSyncRef.current?.flush?.();
      if (archiveSyncRef.current !== entry || entry.accountKey !== sessionAccountKeyRef.current) {
        const err = new Error("归档会话已切换");
        err.disposed = true;
        throw err;
      }
      const res = await entry.sync.setArchived(sid, true);
      // Modern backend atomically unpins in Redis and returns `unpinned` + `pins` (fed via onPinFrame).
      // Fallback only when talking to an older backend (or preSync short-circuit) while still pinned.
      if (
        res &&
        typeof res.unpinned !== "boolean" &&
        archiveSyncRef.current === entry &&
        entry.accountKey === sessionAccountKeyRef.current &&
        pinSyncRef.current?.isPinned?.(sid)
      ) {
        await pinSyncRef.current.removeConfirmed(sid);
      }
      return res;
    }
    // Restoring an archived conversation NEVER auto-pins it.
    return entry.sync.setArchived(sid, false);
  }, []);

  const handleRefreshArchives = useCallback(async () => {
    const entry = archiveSyncRef.current;
    if (!entry || entry.accountKey !== sessionAccountKeyRef.current) return null;
    return entry.sync.refresh({ silentOnError: true }).catch(() => null);
  }, []);

  const handleCheckUnknownArchiveOp = useCallback(async (id) => {
    const entry = archiveSyncRef.current;
    if (!entry || entry.accountKey !== sessionAccountKeyRef.current) return null;
    return entry.sync.checkUnknownOp(id).catch(() => null);
  }, []);

  const handleDismissUnknownArchiveOp = useCallback((id) => {
    const entry = archiveSyncRef.current;
    if (!entry || entry.accountKey !== sessionAccountKeyRef.current) return null;
    const res = entry.sync.dismissUnknownOp(id);
    if (res?.dismissed && res.warning) {
      setError(res.warning);
    }
    return res;
  }, []);

  /**
   * 持久化当前活跃对话 id（供下次启动恢复选中态）。仅在非空时写入——不在 conversationId 为 ""
   * 时删除：启动初帧与登录流程都会短暂置空，若此时清掉会把上次的活跃 id 抹掉、导致恢复读不到。
   * 强制进欢迎页的操作已清空持久化的已打开列表，恢复时读不到列表即回欢迎，残留的活跃 id 无害。
   */
  useEffect(() => {
    if (!conversationId) return;
    try {
      lsSet(LS_KEYS.activeConversation, conversationId);
    } catch {
      /* ignore */
    }
  }, [conversationId]);

  /**
   * 常驻 inbox 实时流(经本地 core,与 FlopsWeb 侧栏 inbox 同源):
   * 别端发消息 / 后台任务在某会话起 run / 未读 / 结构变化时实时感知。
   * - conversation_run(running) → 派发 flopsInboxConversationRun,让打开着该会话的面板重拉+订阅实时回放;
   * - conversation_summary → 直接合并 tab 元数据；sidebar_refresh / conversation_unread 才刷新历史列表。
   * desktop 范式:renderer 不直连 flops server,统一走 core(coreApi.runtimeBaseUrl)。
   */
  useEffect(() => {
    if (!session || !coreApi || !coreApi.runtimeBaseUrl) return undefined;
    const account = buildDesktopSessionAccountKey(session);
    const sseAccountKey = account;
    const invalidateResumeInbox = () => resetResumeInbox(account);
    invalidateResumeInbox();
    window.addEventListener("flopsInboxDisconnected", invalidateResumeInbox);
    window.addEventListener("offline", invalidateResumeInbox);
    const desktopUpdateBridge = createDesktopUpdateRealtimeBridge({ coreApi });
    const onInbox = (ev, meta) => {
      if (!ev || typeof ev !== "object") return;
      if (sessionAccountKeyRef.current !== account) return;
      dispatchInboxHistoryEvent(ev, account);
      desktopUpdateBridge.handleInboxEvent(ev, meta);
      if (ev.type === "inbox_snapshot") {
        if (ev.running && typeof ev.running === "object") {
          void runStateRef.current.inbox(ev);
        }
        if (ev.unread && typeof ev.unread === "object") {
          const nextUnread = Object.fromEntries(Object.entries(ev.unread).filter(([, v]) => v === true));
          const nextManualUnread =
            ev.manual_unread && typeof ev.manual_unread === "object"
              ? Object.fromEntries(Object.entries(ev.manual_unread).filter(([, v]) => v === true))
              : null;
          manualUnreadHoldRef.current = applyInboxSnapshotToHold(
            manualUnreadHoldRef.current,
            nextUnread,
            nextManualUnread,
            conversationIdRef.current,
            chatVisibleRef.current,
          );
          setManualUnreadHoldById((prev) =>
            applyInboxSnapshotToHold(
              prev,
              nextUnread,
              nextManualUnread,
              conversationIdRef.current,
              chatVisibleRef.current,
            ),
          );
          setPanelUnreadById(nextUnread);
        }
        if (ev.awaiting_user && typeof ev.awaiting_user === "object" && !Array.isArray(ev.awaiting_user)) {
          setPanelAwaitingUserById((prev) => reduceAwaitingUserFromInboxEvent(prev, ev), sseAccountKey);
        }
        setPanelRunningTasksById(prev => reduceInboxBackgroundTasks(prev, ev));
      } else if (ev.type === "cloud_background") {
        setPanelRunningTasksById(prev => reduceInboxBackgroundTasks(prev, ev));
      } else if (ev.type === "task_status" && ev.conversation_id != null) {
        // 后台任务级实时状态：running 加入会话运行集，exited/killed 移除。驱动 tab ⏳；
        // 同时派发 DOM 事件让本对话的 ComposerExecutorPill 立即刷新（推送驱动，替代快轮询）。
        const id = String(ev.conversation_id).trim();
        const tid = String(ev.task_id || "").trim();
        const status = String(ev.status || "").toLowerCase();
        if (id && tid) {
          setPanelRunningTasksById(prev => reduceInboxBackgroundTasks(prev, ev));
        }
        try {
          window.dispatchEvent(
            new CustomEvent("flopsInboxTaskStatus", {
              detail: {
                conversationId: id,
                taskId: tid,
                status,
                deviceId: String(ev.device_id || "").trim(),
                exitCode: ev.exit_code,
              },
            }),
          );
        } catch {
          /* ignore */
        }
      } else if (ev.type === "remote_dictation") {
        // 跨设备语音输入（手机麦克风）：user 级广播，同账号可能多台 Desktop 都收到，
        // 只处理目标是本机的事件（forward_device_id = 发邀请时上报的 desktop_device_id =
        // session.device_id）。命中后派发 DOM 事件，由全局 RemoteMic store 单例消费，
        // 灰字路由到当前活跃对话窗的 composer（不再绑定发起邀请的那个对话）。
        const target = String(ev.forward_device_id || "").trim();
        const self = String(session?.device_id || "").trim();
        if (target && self && target === self) {
          try {
            window.dispatchEvent(
              new CustomEvent("flopsRemoteDictation", {
                detail: {
                  event: String(ev.event || ""),
                  sessionId: ev.session_id != null ? String(ev.session_id) : "",
                  inviteId: ev.invite_id != null ? String(ev.invite_id) : "",
                  // text 缺省保持 null（区分「done 没带 text」与「最终文本就是空串」）
                  text: typeof ev.text === "string" ? ev.text : null,
                  // result 帧的段定稿标记：pill 据此 commit 灰字（缺省 false）
                  final: ev.final === true,
                  // navigate 帧（手机手柄的一步）专属：axis=x 切对话 / y 滚消息区，delta 正负即方向。
                  // 不在这里透传的话，store 收到事件也读不出参数。
                  axis: typeof ev.axis === "string" ? ev.axis : "",
                  delta: Number.isFinite(Number(ev.delta)) ? Number(ev.delta) : 0,
                  message: String(ev.message || ev.error || ""),
                },
              }),
            );
          } catch {
            /* ignore */
          }
        }
      } else if (ev.type === "conversation_run" && ev.conversation_id != null) {
        const id = String(ev.conversation_id).trim();
        if (!id) return;
        if (ev.running) {
          releaseManualUnreadHold(id);
        }
        try {
          // run_id 透传给面板：让挂起恢复能精确区分「已 parked 在等用户态的那个 run」与「别端真正新起的 run」，
          // 只对前者退避（不重订阅），避免 boot→subscribe→再挂起→inbox 死循环。
          const evRunId =
            ev.run_id != null ? String(ev.run_id) : ev.runId != null ? String(ev.runId) : "";
          window.dispatchEvent(
            new CustomEvent("flopsInboxConversationRun", {
              detail: { conversationId: id, running: !!ev.running, runId: evRunId },
            }),
          );
          void runStateRef.current.inbox(ev);
        } catch {
          /* ignore */
        }
      } else if (ev.type === "conversation_pins") {
        pinSyncRef.current?.receive(ev);
        void loadHistoryList();
      } else if (ev.type === "conversation_archives") {
        const entry = archiveSyncRef.current;
        if (entry && entry.accountKey === account) {
          entry.sync.receive(ev, { connectionId: meta?.connectionId });
        }
      } else if (ev.type === "conversation_summary" && ev.conversation_id != null) {
        // 服务端推送保留 K_conv 密文；在 renderer 与列表读取走同一解密路径。只改
        // 现有内存元数据，不为一条小 patch 重拉全量历史列表，也不触发 Pin 用户操作同步。
        const id = String(ev.conversation_id).trim();
        const patch = ev.summary && typeof ev.summary === "object" ? ev.summary : null;
        if (id && patch) {
          const prior = pinMetadataRef.current.get(id) || { id };
          const merged = mergePinTabMetadata(prior, { ...patch, id });
          const [nextMeta] = decryptConvListTitles([merged]);
          pinMetadataRef.current.set(id, nextMeta || merged);
          const next = refreshPinTabMetadata(conversationListRef.current, pinMetadataRef.current);
          conversationListRef.current = next;
          setConversationListState(next);
        }
      } else if (ev.type === "cowriter_layout" && ev.conversation_id != null) {
        /* 协同布局跨端跟随：别的端（手机划走马灯 / 另一台 Desktop 开关文档）改了布局，
           服务端经 inbox 通道广播整桶过来。同步更新内存布局缓存供 Cmd+R 首屏外层骨架使用，
           同时转发给对应会话面板应用（seq 守卫会挡掉自己的回声）。 */
        const id = String(ev.conversation_id).trim();
        if (!id) return;
        const incomingLayout = ev.layout && typeof ev.layout === "object" ? ev.layout : null;
        if (incomingLayout) {
          setCowriterLayoutById((prev) => {
            const nextLayout = mergeCowriterLayoutUpdate(prev[id], incomingLayout);
            return prev[id] === nextLayout ? prev : { ...prev, [id]: nextLayout };
          });
          const prior = pinMetadataRef.current.get(id);
          if (prior) {
            pinMetadataRef.current.set(id, {
              ...prior,
              cowriter_layout: mergeCowriterLayoutUpdate(prior.cowriter_layout, incomingLayout),
            });
            const nextRows = refreshPinTabMetadata(conversationListRef.current, pinMetadataRef.current);
            conversationListRef.current = nextRows;
            setConversationListState(nextRows);
          }
        }
        try {
          window.dispatchEvent(
            new CustomEvent("flopsInboxCowriterLayout", {
              detail: {
                conversationId: id,
                seq: Math.floor(Number(ev.seq)) || 0,
                layout: incomingLayout,
              },
            }),
          );
        } catch {
          /* ignore */
        }
      } else if (ev.type === "cobrowser_shared_selection" && ev.conversation_id != null) {
        // Same inbox transport as document/code workspace selection; the
        // payload itself remains under shared-tab CAS authority.
        const id = String(ev.conversation_id).trim();
        const selection = ev.selection && typeof ev.selection === "object" ? ev.selection : null;
        if (!id || !selection) return;
        try {
          window.dispatchEvent(
            new CustomEvent("flopsInboxCobrowserSharedSelection", {
              detail: { conversationId: id, selection },
            }),
          );
        } catch {
          /* ignore */
        }
      } else if (ev.type === "cobrowser_shared_tabs_changed" && ev.conversation_id != null) {
        const id = String(ev.conversation_id).trim();
        if (!id) return;
        try {
          window.dispatchEvent(new CustomEvent("flopsInboxCobrowserSharedTabsChanged", { detail: { conversationId: id } }));
        } catch {
          /* ignore */
        }
      } else if (ev.type === "cobrowser_proxy_preference_changed") {
        try {
          void window.cobrowserProxy?.sync?.({
            reason: String(ev.reason || "sse"),
            preferenceId: String(ev.preference_id || ""),
          });
        } catch {
          /* ignore */
        }
      } else if (ev.type === "conversation_awaiting_user" && ev.conversation_id != null) {
        setPanelAwaitingUserById((prev) => reduceAwaitingUserFromInboxEvent(prev, ev), sseAccountKey);
      } else if (ev.type === "conversation_unread" && ev.conversation_id != null) {
        const id = String(ev.conversation_id).trim();
        if (id) {
          manualUnreadHoldRef.current = applyInboxUnreadToHold(
            manualUnreadHoldRef.current,
            ev,
            conversationIdRef.current,
            chatVisibleRef.current,
          );
          setManualUnreadHoldById((prev) =>
            applyInboxUnreadToHold(prev, ev, conversationIdRef.current, chatVisibleRef.current),
          );
          setPanelUnreadById((prev) => {
            if (ev.unread) {
              if (prev[id] === true) return prev;
              return { ...prev, [id]: true };
            }
            if (!(id in prev)) return prev;
            const { [id]: _removed, ...rest } = prev;
            return rest;
          });
        }
        try { window.dispatchEvent(new Event("conversation-updated")); } catch { /* ignore */ }
      } else if (ev.type === "subagent_child_spawned" && ev.child_conversation_id) {
        /* WP3 eager-mint：服务端刚 spawn 一条加密子对话，趁 Core 此刻手里有父对话的 K_conv，
           立刻把它 mint 成 direct。纯后台，失败也不打扰用户（打开子对话时还会再自愈一次）。 */
        const childId = String(ev.child_conversation_id).trim();
        if (childId && !mintedChildrenRef.current.has(childId)) {
          mintedChildrenRef.current.add(childId);
          void fetchRuntimeCoreOrV1(coreApi.runtimeBaseUrl, "/core/chat/mint_child_kconv", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ child_conversation_id: childId }),
          })
            .then((r) => {
              if (!r.ok) mintedChildrenRef.current.delete(childId); // 允许下次事件重试
            })
            .catch(() => mintedChildrenRef.current.delete(childId));
        }
      } else if (ev.type === "sidebar_refresh") {
        void loadHistoryList();
        try {
          window.dispatchEvent(new Event("conversation-updated"));
        } catch {
          /* ignore */
        }
      }
    };
    const stop = runInboxStreamLoop(coreApi.runtimeBaseUrl, onInbox, {
      desktopPlatform: desktopUpdateBridge.platformKey,
    });
    return () => {
      window.removeEventListener("flopsInboxDisconnected", invalidateResumeInbox);
      window.removeEventListener("offline", invalidateResumeInbox);
      resetResumeInbox();
      try {
        stop();
      } catch {
        /* ignore */
      }
    };
  }, [session, coreApi]);

  const chatVisible = activeTab === "chat" && !selectedProject && !docsOpen && !standaloneBrowserOpen;
  const chatVisibleRef = useRef(chatVisible);
  chatVisibleRef.current = chatVisible;
  const sessionForShowDocRef = useRef(session);
  sessionForShowDocRef.current = session;
  const bootRestoringRef = useRef(bootRestoring);
  bootRestoringRef.current = bootRestoring;
  const chatRestoreErrorRef = useRef(chatRestoreError);
  chatRestoreErrorRef.current = chatRestoreError;
  const appBlockingOverlayOpen = Boolean(welcomeDialogOpen || encryptionReloginVisible);
  const appBlockingOverlayOpenRef = useRef(appBlockingOverlayOpen);
  appBlockingOverlayOpenRef.current = appBlockingOverlayOpen;
  const clearChatTabShowDocBlockersRef = useRef(null);
  const prevChatVisibleForUnreadRef = useRef(chatVisible);
  const [passiveAuxUnreadHoldId, setPassiveAuxUnreadHoldId] = useState("");
  const passiveAuxSwitchRef = useRef(false);
  const incomingAuxConvSyncRef = useRef("");
  const lastAuxSyncSeqRef = useRef(0);
  const openOrSelectConversationRef = useRef(null);

  // 被动同步（辅助窗口切换对话、主窗口未聚焦）不提前清未读；主窗重新获焦后用 state 触发自动已读重评。
  useEffect(() => {
    const onWinFocus = () => {
      setPassiveAuxUnreadHoldId("");
    };
    window.addEventListener("focus", onWinFocus);
    return () => window.removeEventListener("focus", onWinFocus);
  }, []);

  const standaloneBrowserOpenRef = useRef(standaloneBrowserOpen);
  standaloneBrowserOpenRef.current = standaloneBrowserOpen;

  // Pointer-driven webpage tab drag -> commit webpage reference strictly to the actual
  // hovered target conversation's composer (works from both main window and aux windows,
  // without showing any full-window "drop into me" reclaim overlay!).
  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi) return undefined;
    const unsubCommit =
      typeof auxApi.onPtrDragCommitChatRef === "function"
        ? auxApi.onPtrDragCommitChatRef((payload) => {
            if (!payload || !payload.targetConversationId || !payload.refDescriptor) return;
            dispatchPointerChatRefDrop({
              targetConversationId: payload.targetConversationId,
              refDescriptor: payload.refDescriptor,
              clientPoint: payload.clientPoint || null,
            });
          })
        : null;
    const pushDocVis = () => {
      if (typeof auxApi.updateDropSurfaces !== "function") return;
      const docVisible = typeof document === "undefined" ? true : document.visibilityState === "visible";
      void auxApi.updateDropSurfaces({ docVisible }).catch(() => {});
    };
    pushDocVis();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", pushDocVis);
    }
    return () => {
      unsubCommit?.();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", pushDocVis);
      }
    };
  }, [coreApi]);

  // App-level CoBrowser webpage -> conversation APIs:
  // 1) Right-click "引用选中文字给 AI" (browser:selection-quote): routed strictly by payload.conversationId
  //    via per-conversation composer registry, so it works even when CobrowserPane is unmounted (S4)
  //    or main is on another conversation (S5), never leaking across conversations!
  useEffect(() => {
    const browserApi = coreApi?.browser;
    if (!browserApi || typeof browserApi.onSelectionQuote !== "function") return undefined;
    return browserApi.onSelectionQuote((payload) => {
      const cid = String(payload?.conversationId || "").trim();
      if (!cid || cid === "__global__") return;
      const target = getComposerReferenceTarget(cid);
      if (!target || typeof target.insertRef !== "function") return;
      const ref = buildSelectionQuoteRef(payload, truncateMentionTitle);
      const shouldFocus = Boolean(target.isActive?.() && typeof document !== "undefined" && document.hasFocus());
      if (ref) target.insertRef(ref, { focus: shouldFocus });
    });
  }, [coreApi]);

  // 2) Aux-window approved window.flops.insertReference delivery -> target conversation's composer
  //    with full getConversationMeta encryption/lock verification (never touches active conversation if != owner!).
  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onDeliverExternalReference !== "function") return undefined;
    return auxApi.onDeliverExternalReference(async (payload) => {
      const reqId = String(payload?.reqId || "").trim();
      const cid = String(payload?.conversationId || "").trim();
      const ref = payload?.ref;
      if (!reqId) return;
      const reply = (result) => auxApi.replyDeliverExternalReference?.(reqId, result);
      if (!cid || cid === "__global__" || !ref) {
        reply({ success: false, reason: "unavailable" });
        return;
      }
      const target = getComposerReferenceTarget(cid);
      if (!target) {
        reply({ success: false, reason: "unavailable" });
        return;
      }
      try {
        const shouldFocus = Boolean(target.isActive?.() && typeof document !== "undefined" && document.hasFocus());
        const result = await insertExternalReferenceIntoComposer(ref, {
          isCurrent: () => Boolean(getComposerReferenceTarget(cid)),
          getConversation: () => coreApi.getConversationMeta(cid),
          composer: target.composerRef,
          records: target.recordsRef,
          insertRef: (r) => target.insertRef(r, { focus: shouldFocus }),
        });
        reply(result);
      } catch (_e) {
        reply({ success: false, reason: "unavailable" });
      }
    });
  }, [coreApi]);

  // 3) Aux-window window.flops.showDocument prepare + delivery -> target conversation's registered host.
  //    - Prepare is strictly read-only (never switches tabs/workspaces or steals focus) and reports real
  //      surface visibility (`hostActive`) from ChatTab -> ChatConversationPanel.
  //    - Delivery (after user confirmation or explicit site grant) reveals the target conversation inside
  //      the visible main ChatTab without stealing OS focus, verifies the real left-pane host is genuinely
  //      visible & interactive, and fails truthfully if it cannot be revealed (no silent success or hidden modal).
  const canRevealConversationForShowDoc = useCallback((cid) => {
    const clean = String(cid || "").trim();
    if (!clean || clean === "__global__") return false;
    return Boolean(
      sessionForShowDocRef.current &&
      !bootRestoringRef.current &&
      !chatRestoreErrorRef.current &&
      !appBlockingOverlayOpenRef.current,
    );
  }, []);

  const revealConversationForShowDoc = useCallback((cid) => {
    const clean = String(cid || "").trim();
    if (!canRevealConversationForShowDoc(clean)) return false;
    clearChatTabShowDocBlockersRef.current?.();
    setStandaloneBrowserOpen(false);
    setSelectedProject(null);
    setDocsOpen(false);
    setActiveTab("chat");
    const unfocused = typeof document === "undefined" || !document.hasFocus();
    if (unfocused) {
      setPassiveAuxUnreadHoldId(clean);
      passiveAuxSwitchRef.current = true;
    }
    if (typeof openOrSelectConversationRef.current === "function") {
      openOrSelectConversationRef.current(clean);
    } else {
      setConversationId(clean);
    }
    return true;
  }, [canRevealConversationForShowDoc]);

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onPrepareShowDocument !== "function") return undefined;
    return auxApi.onPrepareShowDocument(async (payload) => {
      const reqId = String(payload?.reqId || "").trim();
      if (!reqId) return;
      const result = await handleAuxPrepareShowDocument({
        payload,
        canRevealConversation: canRevealConversationForShowDoc,
      });
      auxApi.replyPrepareShowDocument?.(reqId, result);
    });
  }, [coreApi, canRevealConversationForShowDoc]);

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onDeliverShowDocument !== "function") return undefined;
    return auxApi.onDeliverShowDocument(async (payload) => {
      const reqId = String(payload?.reqId || "").trim();
      if (!reqId) return;
      const result = await handleAuxDeliverShowDocument({
        payload,
        revealConversation: revealConversationForShowDoc,
      });
      auxApi.replyDeliverShowDocument?.(reqId, result);
    });
  }, [coreApi, revealConversationForShowDoc]);

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onCancelShowDocument !== "function") return undefined;
    return auxApi.onCancelShowDocument((payload) => {
      const cid = String(payload?.conversationId || "").trim();
      if (!cid || cid === "__global__") return;
      const host = getCobrowserShowDocHost(cid);
      host?.cancelShowDocumentPick?.();
    });
  }, [coreApi]);

  // 4) App-level CoBrowser management-tab routing (`cobrowserManagement:open`: passwords,
  //    settings, history, permissions, site data, proxy) so requests from auxiliary windows
  //    work even when main window's CoBrowser was locally collapsed (last tab moved to aux)
  //    or main window is viewing another conversation / non-chat page, without closing any
  //    existing collaborative editors or bypassing session/blocking-overlay guards.
  useEffect(() => {
    const managementBridge = typeof window !== "undefined" ? window.cobrowserManagement : null;
    if (!managementBridge || typeof managementBridge.onOpenTab !== "function") return undefined;
    const unregisterTop = registerTopLevelManagementRouter();
    const offOpen = managementBridge.onOpenTab((payload) => {
      const sendAck = (result) => {
        if (!result?.requestId) return;
        void Promise.resolve()
          .then(() => coreApi?.browser?.command?.("management.openAck", result, result.conversationId || payload?.conversationId || ""))
          .catch(() => {});
      };
      dispatchCobrowserManagementOpen(payload, {
        canRevealConversation: canRevealConversationForShowDoc,
        revealConversation: (cid) => {
          const clean = String(cid || "").trim();
          if (!canRevealConversationForShowDoc(clean)) return false;
          clearChatTabShowDocBlockersRef.current?.();
          setStandaloneBrowserOpen(false);
          setSelectedProject(null);
          setDocsOpen(false);
          setActiveTab("chat");
          if (typeof openOrSelectConversationRef.current === "function") {
            openOrSelectConversationRef.current(clean);
          } else {
            setConversationId(clean);
          }
          return true;
        },
        sendAck,
      });
    });
    return () => {
      offOpen?.();
      unregisterTop?.();
    };
  }, [coreApi, canRevealConversationForShowDoc]);

  // 主/辅窗口当前对话双向联动（接收端不抢焦点、未聚焦时不提前清未读、消费单调 seq 防乱序）。
  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onConversationSync !== "function") return undefined;
    return auxApi.onConversationSync((ev) => {
      const seq = Number(ev?.seq || 0);
      if (seq > 0 && seq <= lastAuxSyncSeqRef.current) return;
      if (seq > 0) lastAuxSyncSeqRef.current = seq;
      const nextId = String(ev?.conversationId || "").trim();
      if (!nextId) return;
      const wasStandalone = Boolean(standaloneBrowserOpenRef.current);
      if (nextId === "__global__") {
        incomingAuxConvSyncRef.current = "__global__";
        setStandaloneBrowserOpen(true);
        return;
      }
      if (nextId === "__flowtask__") {
        return;
      }
      if (ev?.openFromProjectWorkspace === true) {
        setStandaloneBrowserOpen(false);
        setSelectedProject(null);
        setDocsOpen(false);
        setActiveTab("chat");
        incomingAuxConvSyncRef.current = nextId;
        const isPinned = (conversationListRef.current || []).some((c) => c && c.id === nextId);
        if (isPinned) {
          setConversationId(nextId);
        } else if (typeof openOrSelectConversationRef.current === "function") {
          openOrSelectConversationRef.current(nextId);
        } else {
          setConversationId(nextId);
        }
        return;
      }
      const sameConv = nextId === String(conversationIdRef.current || "").trim();
      if (sameConv && !wasStandalone) return;
      const unfocused = typeof document === "undefined" || !document.hasFocus();
      if (ev?.clearUnread === false && unfocused) {
        setPassiveAuxUnreadHoldId(nextId);
      } else {
        setPassiveAuxUnreadHoldId("");
      }
      passiveAuxSwitchRef.current = true;
      incomingAuxConvSyncRef.current = nextId;
      if (wasStandalone) {
        setStandaloneBrowserOpen(false);
      }
      if (sameConv) return;
      const isPinned = (conversationListRef.current || []).some((c) => c && c.id === nextId);
      if (isPinned) {
        setConversationId(nextId);
      } else if (typeof openOrSelectConversationRef.current === "function") {
        openOrSelectConversationRef.current(nextId);
      } else {
        setConversationId(nextId);
      }
    });
  }, [coreApi]);

  useEffect(() => {
    const cid = standaloneBrowserOpen ? "__global__" : String(conversationId || "").trim();
    const auxApi = coreApi?.auxWorkspace;
    if (!cid || !auxApi || typeof auxApi.syncConversation !== "function") return;
    if (incomingAuxConvSyncRef.current === cid) {
      incomingAuxConvSyncRef.current = "";
      return;
    }
    void auxApi.syncConversation(cid, { userInitiated: true }).catch(() => {});
  }, [conversationId, standaloneBrowserOpen, coreApi]);

  const lastAuxOrderSigRef = useRef({ accountKey: "", sig: "" });
  const auxOrderSendSeqRef = useRef(0);
  const [auxPersistenceWarning, setAuxPersistenceWarning] = useState(null);
  const [auxHostedFlowtaskByProjectId, setAuxHostedFlowtaskByProjectId] = useState({});
  const [auxReclaimedProjectFocus, setAuxReclaimedProjectFocus] = useState(null);
  const detachedFlowtaskProjectsRef = useRef({});
  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const projectMenuListRef = useRef(projectMenuList);
  projectMenuListRef.current = projectMenuList;
  const sessionRefForAux = useRef(session);
  sessionRefForAux.current = session;

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi) return undefined;
    let alive = true;
    const stagedReclaimDeliveries = new Map(); // deliveryId -> reclaimHandoffByKey
    const syncAuxFlowtaskPlacements = (placements) => {
      if (!placements || typeof placements !== "object") return;
      const next = {};
      for (const p of Object.values(placements)) {
        if (p && p.kind === "coplanner" && p.ownerConversationId === "__flowtask__" && p.itemId && p.hostWindowId && p.hostWindowId !== "main") {
          next[String(p.itemId)] = String(p.hostWindowId);
        }
      }
      setAuxHostedFlowtaskByProjectId(next);
    };
    const processGlobalReclaimSnap = (snap) => {
      if (!alive || !snap || typeof snap !== "object") return;
      if (Object.prototype.hasOwnProperty.call(snap, "persistenceWarning")) {
        setAuxPersistenceWarning(snap.persistenceWarning || null);
      }
      if (snap.placements && typeof snap.placements === "object") {
        syncAuxFlowtaskPlacements(snap.placements);
      }
      const deliveryId = String(snap.reclaimDeliveryId || "").trim();
      const stagedForDelivery = deliveryId ? stagedReclaimDeliveries.get(deliveryId) : null;
      if (deliveryId) stagedReclaimDeliveries.delete(deliveryId);
      // B2: Filter staged handoffs strictly to itemKeys actually committed in `snap.reclaimedItems`
      // so a blocked/stale item retained in an aux window can NEVER pollute main window state or Yjs!
      const committedItemKeys = new Set(
        (Array.isArray(snap.reclaimedItems) ? snap.reclaimedItems : [])
          .map((it) => String(it?.itemKey || "").trim())
          .filter(Boolean),
      );
      const filteredStaged = {};
      if (stagedForDelivery && typeof stagedForDelivery === "object" && committedItemKeys.size > 0) {
        for (const [k, h] of Object.entries(stagedForDelivery)) {
          if (committedItemKeys.has(k)) filteredStaged[k] = h;
        }
      }
      const incomingHandoffs = {};
      if (snap.reclaimHandoffByKey && typeof snap.reclaimHandoffByKey === "object") {
        for (const [k, h] of Object.entries(snap.reclaimHandoffByKey)) {
          if (committedItemKeys.size === 0 || committedItemKeys.has(k)) incomingHandoffs[k] = h;
        }
      }
      const mergedHandoffs =
        Object.keys(filteredStaged).length > 0 || Object.keys(incomingHandoffs).length > 0
          ? { ...filteredStaged, ...incomingHandoffs }
          : null;
      if (mergedHandoffs) {
        for (const [k, handoff] of Object.entries(mergedHandoffs)) {
          stashMainReclaimHandoff(k, handoff);
          // Eagerly seed FlowDoc Yjs pool even if the owning conversation panel is currently unmounted!
          // `cowriterDocSession` keeps entries with pending queues alive until mounted & synced.
          if (handoff?.kind === "cowriter" && handoff.docId) {
            const m = String(k).match(/^cowriter:([^:]+)::/);
            if (m && m[1]) {
              applyCowriterDocHandoffBeforeMount(handoff.docId, m[1], handoff);
            }
          }
        }
      }
      if (Array.isArray(snap.reclaimedItems) && snap.reclaimedItems.length > 0) {
        const prefGlobalKey = String(snap.preferredActiveItemKey || "").trim();
        const isMultiItemWholeWindow =
          snap.reclaimReason === "user-reclaim-window" ||
          new Set(snap.reclaimedItems.map((x) => String(x?.ownerConversationId || ""))).size > 1;

        // H3: Standalone FlowTask (`__flowtask__`) MUST NOT hijack main window focus when
        // another conversation/modality was the preferred active item in a whole-window reclaim!
        const ftReclaimed = snap.reclaimedItems.filter(
          (it) => it && it.kind === "coplanner" && it.ownerConversationId === "__flowtask__",
        );
        const allReclaimedAreFlowtask =
          ftReclaimed.length > 0 && ftReclaimed.length === snap.reclaimedItems.length;
        for (const it of ftReclaimed) {
          const pid = String(it.itemId || "").trim();
          if (!pid) continue;
          const shouldActivateFt =
            snap.activateInMain !== false &&
            (!isMultiItemWholeWindow ||
              (prefGlobalKey ? prefGlobalKey === it.itemKey : allReclaimedAreFlowtask && it === ftReclaimed[0]));
          const handoff = shouldActivateFt ? consumeMainReclaimHandoff(it.itemKey) : null;
          if (shouldActivateFt) {
            if (handoff?.activeSubTab === "chat" || handoff?.activeSubTab === "graph" || handoff?.activeSubTab === "info") {
              setProjectSubTab(handoff.activeSubTab);
              lsSet(LS_KEYS.projectSubtab, handoff.activeSubTab);
            }
            const cached =
              detachedFlowtaskProjectsRef.current[pid] ||
              (Array.isArray(projectMenuListRef.current)
                ? projectMenuListRef.current.find((p) => String(p?.id) === pid)
                : null) ||
              { id: pid, name: String(handoff?.title || it.title || pid) };
            setStandaloneBrowserOpen(false);
            setDocsOpen(false);
            setActiveTab("chat");
            setSelectedProject(cached);
            if (handoff?.selectedTaskId) {
              setAuxReclaimedProjectFocus({
                requestId: `reclaim-${Date.now()}-${pid}`,
                projectId: pid,
                taskId: String(handoff.selectedTaskId),
              });
            }
            // If reclaimed after a restart where local cache only had the minimal fallback,
            // hydrate authoritative project metadata from /api/flowtask/projects!
            const curSession = sessionRefForAux.current;
            const base = String(curSession?.server_base_url || "").trim().replace(/\/$/, "");
            if (base && (!cached.description && !cached.users)) {
              void fetch(`${base}/api/flowtask/projects`, { headers: buildAuthHeaders() })
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => {
                  if (!alive || !data) return;
                  const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
                  const full = list.find((p) => String(p?.id) === pid);
                  if (full) {
                    detachedFlowtaskProjectsRef.current[pid] = full;
                    setSelectedProject((prev) => (prev && String(prev.id) === pid ? { ...prev, ...full } : prev));
                  }
                })
                .catch(() => {});
            }
          }
        }

        // H3: Reclaiming standalone CoBrowser (`__global__`) opens the standalone browser
        // when it was the preferred active item (or the only reclaimed group), instead of vanishing!
        const globalReclaimed = snap.reclaimedItems.filter(
          (it) => it && it.kind === "cobrowser" && it.ownerConversationId === "__global__",
        );
        const allReclaimedAreGlobal =
          globalReclaimed.length > 0 && globalReclaimed.length === snap.reclaimedItems.length;
        const shouldActivateGlobal =
          snap.activateInMain !== false &&
          globalReclaimed.length > 0 &&
          (!isMultiItemWholeWindow ||
            (prefGlobalKey ? globalReclaimed.some((it) => it.itemKey === prefGlobalKey) : allReclaimedAreGlobal));
        if (shouldActivateGlobal) {
          setDocsOpen(false);
          setSelectedProject(null);
          setStandaloneBrowserOpen(true);
        }
      }
      if (Array.isArray(snap.closedAuxItems) && snap.closedAuxItems.length > 0) {
        const ftClosed = snap.closedAuxItems.filter(
          (it) => it && it.kind === "coplanner" && it.ownerConversationId === "__flowtask__",
        );
        for (const it of ftClosed) {
          const pid = String(it.itemId || "").trim();
          delete detachedFlowtaskProjectsRef.current[pid];
          if (selectedProjectRef.current && String(selectedProjectRef.current.id) === pid) {
            setSelectedProject(null);
          }
        }
      }
      if (Array.isArray(snap.projectMutations) && snap.projectMutations.length > 0) {
        for (const m of snap.projectMutations) {
          const pid = String(m?.projectId || "").trim();
          if (!pid) continue;
          if (m.action === "deleted") {
            delete detachedFlowtaskProjectsRef.current[pid];
            setProjectMenuList((prev) => (Array.isArray(prev) ? prev.filter((p) => String(p?.id) !== pid) : prev));
            if (selectedProjectRef.current && String(selectedProjectRef.current.id) === pid) {
              setSelectedProject(null);
            }
          } else if (m.action === "updated" && m.project && typeof m.project === "object") {
            if (detachedFlowtaskProjectsRef.current[pid]) {
              detachedFlowtaskProjectsRef.current[pid] = { ...detachedFlowtaskProjectsRef.current[pid], ...m.project };
            }
            setProjectMenuList((prev) =>
              Array.isArray(prev) ? prev.map((p) => (String(p?.id) === pid ? { ...p, ...m.project } : p)) : prev,
            );
            setSelectedProject((prev) => (prev && String(prev.id) === pid ? { ...prev, ...m.project } : prev));
          }
        }
      }
      const ackIds = [];
      if (deliveryId) ackIds.push(deliveryId);
      if (Array.isArray(snap.pendingReclaimDeliveryIds)) {
        for (const pid of snap.pendingReclaimDeliveryIds) {
          const clean = String(pid || "").trim();
          if (clean && !ackIds.includes(clean)) ackIds.push(clean);
        }
      }
      if (ackIds.length > 0 && typeof auxApi.ackReclaimDelivery === "function") {
        void Promise.resolve(auxApi.ackReclaimDelivery({ deliveryIds: ackIds, stage: "committed" })).catch(() => {});
      }
    };

    // Subscribe to stage/abort/global-state BEFORE signaling `aux:main-ready` so no message is missed (C1).
    const unsubStage =
      typeof auxApi.onReclaimHandoffStage === "function"
        ? auxApi.onReclaimHandoffStage((payload) => {
            if (!alive || !payload || typeof payload !== "object") return;
            const id = String(payload.deliveryId || "").trim();
            if (!id) return;
            if (payload.reclaimHandoffByKey && typeof payload.reclaimHandoffByKey === "object") {
              stagedReclaimDeliveries.set(id, { ...payload.reclaimHandoffByKey });
            } else {
              stagedReclaimDeliveries.set(id, {});
            }
            if (typeof auxApi.ackReclaimDelivery === "function") {
              void Promise.resolve(auxApi.ackReclaimDelivery({ deliveryId: id, stage: "staged" })).catch(() => {});
            }
          })
        : null;
    const unsubAbort =
      typeof auxApi.onReclaimHandoffAbort === "function"
        ? auxApi.onReclaimHandoffAbort((payload) => {
            if (payload?.clearAll) {
              stagedReclaimDeliveries.clear();
              return;
            }
            const id = String(payload?.deliveryId || "").trim();
            if (!id) return;
            if (Array.isArray(payload?.itemKeys) && stagedReclaimDeliveries.has(id)) {
              const entry = stagedReclaimDeliveries.get(id);
              if (entry && typeof entry === "object") {
                for (const k of payload.itemKeys) delete entry[k];
              }
              return;
            }
            stagedReclaimDeliveries.delete(id);
          })
        : null;
    const unsub = typeof auxApi.onGlobalState === "function" ? auxApi.onGlobalState(processGlobalReclaimSnap) : null;

    const initialHandshake =
      typeof auxApi.mainReady === "function"
        ? auxApi.mainReady({ supportsReclaimAck: true })
        : (typeof auxApi.getState === "function" ? auxApi.getState() : null);
    if (initialHandshake) {
      void Promise.resolve(initialHandshake)
        .then((res) => {
          if (!alive) return;
          if (res?.ok && res.state) {
            processGlobalReclaimSnap(res.state);
          }
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
      stagedReclaimDeliveries.clear();
      unsubStage?.();
      unsubAbort?.();
      unsub?.();
    };
  }, [coreApi]);

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.setConversationTitles !== "function") return undefined;
    if (!session || !sessionAccountKey) {
      lastAuxOrderSigRef.current = { accountKey: "", sig: "" };
      auxOrderSendSeqRef.current += 1;
      return undefined;
    }
    let cancelled = false;
    let retryTimer = null;
    const retryDelays = [800, 2000, 4000];
    let retryIdx = 0;

    const map = { __global__: "独立浏览器", __flowtask__: "FlowTask 项目" };
    for (const item of [...(historyList || []), ...(conversationList || [])]) {
      if (item && item.id && item.title) map[item.id] = item.title;
    }
    const sessionMeta = {
      server_base_url: String(session.server_base_url || "").trim(),
      access_token: String(session.access_token || "").trim(),
      user_id: String(session.user_id || session.userId || "").trim(),
      device_id: String(session.device_id || "").trim(),
      nickname: String(session.nickname || session.display_name || "").trim(),
      time_zone: String(session.time_zone || "").trim(),
    };
    const serverNorm = String(session.server_base_url || "").trim().replace(/\/+$/, "").toLowerCase();
    const uidNorm = String(session.user_id || session.userId || "").trim();
    const canonicalAccountKey = serverNorm && uidNorm ? `${serverNorm}::${uidNorm}` : sessionAccountKey;

    const canSendOrder = !bootRestoring || (Array.isArray(conversationList) && conversationList.length > 0);
    const orderIds = canSendOrder
      ? (Array.isArray(conversationList) ? conversationList : [])
          .map((c) => String(c?.id || "").trim())
          .filter(Boolean)
      : null;
    const sig = orderIds ? orderIds.join("\0") : "";
    const needsOrderSync = Boolean(
      orderIds &&
      (lastAuxOrderSigRef.current.accountKey !== canonicalAccountKey ||
        lastAuxOrderSigRef.current.sig !== sig),
    );

    const seq = ++auxOrderSendSeqRef.current;
    const dispatch = () => {
      if (cancelled || seq !== auxOrderSendSeqRef.current) return;
      const basePayload = { ...map, __sessionMeta__: sessionMeta };
      const payload = needsOrderSync
        ? { ...basePayload, __mainConvOrder__: orderIds, __mainConvOrderAccountKey__: canonicalAccountKey }
        : basePayload;
      void Promise.resolve(auxApi.setConversationTitles(payload))
        .then((res) => {
          if (cancelled || seq !== auxOrderSendSeqRef.current) return;
          if (res && res.ok === false) {
            if (needsOrderSync && retryIdx < retryDelays.length) {
              const delay = retryDelays[retryIdx++];
              retryTimer = setTimeout(dispatch, delay);
            }
            return;
          }
          // B-3: Latch signature ONLY after IPC succeeds!
          if (needsOrderSync) {
            lastAuxOrderSigRef.current = { accountKey: canonicalAccountKey, sig };
          }
        })
        .catch(() => {
          if (cancelled || seq !== auxOrderSendSeqRef.current) return;
          if (needsOrderSync && retryIdx < retryDelays.length) {
            const delay = retryDelays[retryIdx++];
            retryTimer = setTimeout(dispatch, delay);
          }
        });
    };
    dispatch();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [conversationList, historyList, bootRestoring, session, sessionAccountKey, coreApi]);

  // 切离曾被手动标未读的活跃会话（换 tab 或离开聊天页去文档/项目/设置）时释放保护态，
  // 确保用户下一次切回该会话或返回聊天页时恢复正常自动已读。
  // 被动无焦点同步（辅窗触发）不释放旧对话的手动未读保护。
  useEffect(() => {
    const cur = String(conversationId || "").trim();
    const prev = prevActiveConvForUnreadRef.current;
    prevActiveConvForUnreadRef.current = cur;
    const wasPassive = passiveAuxSwitchRef.current;
    passiveAuxSwitchRef.current = false;
    if (wasPassive && (typeof document === "undefined" || !document.hasFocus())) {
      return;
    }
    if (prev && prev !== cur && manualUnreadHoldRef.current[prev]) {
      releaseManualUnreadHold(prev);
    }
  }, [conversationId, releaseManualUnreadHold]);

  useEffect(() => {
    const wasVisible = prevChatVisibleForUnreadRef.current;
    prevChatVisibleForUnreadRef.current = chatVisible;
    if (wasVisible && !chatVisible) {
      const cur = String(conversationIdRef.current || "").trim();
      if (cur && manualUnreadHoldRef.current[cur]) {
        releaseManualUnreadHold(cur);
      }
    }
  }, [chatVisible, releaseManualUnreadHold]);

  // 「当前打开的会话即已读」统一收口：只要某会话在聊天页可见时成为活动会话、或它在可见期间收到未读
  // （本端刚跑完，或别端跑完而我正看着它），就地灭点并通知服务端清 chat_v2_unread + 广播 unread=False
  // （对齐 Web 单未读标志语义，别端 / 侧栏的同一绿点一起灭）。非聊天页（设置/文档/项目工作区）不触发，
  // 避免用户没在看对话却把未读（尤其跨端手动未读）悄悄洗掉。
  // 例外：manualUnreadHoldById[id] 为真表示刚在当前会话手动标了未读，暂缓自动清直至用户切离或重新点击。
  useEffect(() => {
    const id = String(conversationId || "").trim();
    if (passiveAuxUnreadHoldId && passiveAuxUnreadHoldId === id) {
      return;
    }
    if (!shouldAutoClearActiveUnread(id, panelUnreadById, manualUnreadHoldById, chatVisible)) return;
    clearPanelUnread(id);
    if (coreApi && typeof coreApi.getConversation === "function") {
      void Promise.resolve(coreApi.getConversation(id, { messagesLimit: 1 })).catch(() => {});
    }
  }, [conversationId, panelUnreadById, manualUnreadHoldById, chatVisible, coreApi, clearPanelUnread, passiveAuxUnreadHoldId]);

  const selectConversation = useCallback((id) => {
    if (!id) return;
    setPassiveAuxUnreadHoldId("");
    setHistoryDropdownOpen(false);
    setConversationId(id);
    // 显式点击 tab（含再次点击当前手动标未读的 tab）：释放保护并本地立即灭点。
    releaseManualUnreadHold(id);
    clearPanelUnread(id);
    // 真正「打开会话」才清服务端 chat_v2_unread（panel 的 boot/done 加载都改走 markRead:false 不再清，
    // 否则后台对齐会把别端刚点亮的绿点误灭）。仅当该会话确有未读时发一次轻量 GET（默认 markRead=true →
    // 服务端 pop chat_v2_unread + 广播 unread=False，灭掉本用户其它端的同一绿点）；无未读则不发，省往返。
    if (panelUnreadById?.[id] && coreApi && typeof coreApi.getConversation === "function") {
      void Promise.resolve(coreApi.getConversation(id, { messagesLimit: 1 })).catch(() => {});
    }
  }, [coreApi, panelUnreadById, clearPanelUnread, releaseManualUnreadHold]);

  /** 从历史或外部打开：保证在已打开列表中并选中（各 Panel 自行 getConversation）。
   *  已打开 → 只选中、不移动位置；未打开 → 插到**当前活跃对话的右边**（而非最左），
   *  新 tab 紧挨着来源对话，符合"从这个对话里打开它"的空间直觉（打开原对话 / 分支 fork /
   *  历史 / 项目打开等所有新开入口同此）。无活跃锚点（如欢迎态）时回落到最前。 */
  const openOrSelectConversation = useCallback((id, seed = null) => {
    if (!id) return;
    setHistoryDropdownOpen(false);
    setDocsOpen(false);
    const anchorId = conversationId; // 插入锚点=点开这一刻的当前活跃对话（setConversationId 之前捕获）
    setConversationId(id);
    setConversationList((prev) => {
      const existing = prev.find((c) => c.id === id);
      if (existing) {
        const encrypted = seed?.encrypted;
        return typeof encrypted === "boolean" && encrypted !== existing.encrypted
          ? prev.map((c) => c === existing ? { ...c, encrypted } : c)
          : prev;
      }
      const cached = pinMetadataRef.current.get(id);
      const newTab = mergePinTabMetadata(cached, {
        id,
        title: seed?.title || cached?.title || "新对话",
        updated_at: seed?.updated_at || cached?.updated_at || "",
        encrypted: seed?.encrypted,
        collapsed: false,
        ...(seed?.bound_agent_id ? { bound_agent_id: seed.bound_agent_id } : {}),
        ...(seed?.agent_profile ? { agent_profile: seed.agent_profile } : {}),
      });
      if (seed?.insertAtStart) return [newTab, ...prev]; // 新建对话与顶栏「+」一致头插最左，不改打开已有对话的锚点右插语义
      const anchorIdx = prev.findIndex((c) => c.id === anchorId);
      if (anchorIdx < 0) return [newTab, ...prev]; // 无锚点：回落到最前
      const next = prev.slice();
      next.splice(anchorIdx + 1, 0, newTab); // 插到当前活跃对话右边
      return next;
    });
  }, [conversationId, setConversationList]);
  openOrSelectConversationRef.current = openOrSelectConversation;

  const updateConversationMeta = useCallback((id, patch) => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, "cowriter_layout")) {
      const incoming = patch.cowriter_layout;
      setCowriterLayoutById((prev) => {
        const nextLayout = mergeCowriterLayoutUpdate(prev[id], incoming);
        return prev[id] === nextLayout ? prev : { ...prev, [id]: nextLayout };
      });
      setConversationList((prev) =>
        prev.map((c) => {
          if (c.id !== id) return c;
          const nextLayout = mergeCowriterLayoutUpdate(c.cowriter_layout, incoming);
          return mergePinTabMetadata(c, { ...patch, cowriter_layout: nextLayout });
        }),
      );
      return;
    }
    setConversationList((prev) => prev.map((c) => (c.id === id ? mergePinTabMetadata(c, patch) : c)));
  }, [setConversationList]);

  /** 顶部 tab 拖拽排序：把 fromId 移到 toId 之前/之后。conversationList 顺序即 tab 顺序，
   *  用户操作写 Pin；远端整桶更新复用相同顺序。 */
  const reorderConversationTab = useCallback((fromId, toId, placeAfter) => {
    if (!fromId || fromId === toId) return;
    setConversationList((prev) => {
      const from = prev.findIndex((c) => c.id === fromId);
      if (from < 0 || !prev.some((c) => c.id === toId)) return prev;
      const next = [...prev];
      const [item] = next.splice(from, 1);
      const toAfterRemoval = next.findIndex((c) => c.id === toId);
      if (toAfterRemoval < 0) return prev;
      const insertAt = placeAfter ? toAfterRemoval + 1 : toAfterRemoval;
      next.splice(insertAt, 0, item);
      // 顺序未变则返回原引用，避免无谓重渲染/持久化
      if (next.every((c, i) => c.id === prev[i].id)) return prev;
      return next;
    });
  }, []);

  /**
   * 顶部 tab 折叠/展开：折叠后该 tab 在 tab 行里收成一个无内容的窄条（仍可点、可右键、可拖），
   * 且不参与 Cmd+数字的顺序计数（见 ChatTab 那个 effect）。折叠只是 tab 行的显示形态——
   * 对话本身没关、panel 照常常驻、活跃对话可以是折叠的（此时窄条走 is-active 底色）；
   * 刻意**不**做「切到它时自动展开」这类隐式规则，折叠态只由显式点击/右键菜单改变。
   *
   * collapsed 由服务端 Pin 保存，经同一队列同步；被动快照不产生写入。
   */
  const toggleConversationTabCollapsed = useCallback((id, collapsed) => {
    if (!id) return;
    const mutation = conversationCollapseMutation(conversationListRef.current, id, collapsed);
    if (mutation) pinSyncRef.current?.mutate([mutation]);
  }, []);

  const closeConversationTab = useCallback((id) => {
    if (!id) return;
    releaseManualUnreadHold(id);
    const prevList = conversationListRef.current;
    const currentIdx = prevList.findIndex((c) => c.id === id);
    const nextList = prevList.filter((c) => c.id !== id);
    if (nextList.length === prevList.length) return;
    setConversationList(nextList);
    /* B1: 关掉的是欢迎面板适配的 cid → 释放欢迎槽位（key 重挂载，清干净 React state）回到空欢迎页 */
    setWelcomeAdoptedCid((adopted) => {
      if (adopted && adopted === id) {
        setWelcomeSlotInstance((v) => v + 1);
        return "";
      }
      return adopted;
    });
    setConversationId((cur) => {
      if (cur !== id) return cur;
      setHistoryDropdownOpen(false);
      if (nextList.length > 0) {
        const pickIdx = currentIdx >= 0 ? Math.min(currentIdx, nextList.length - 1) : 0;
        return (nextList[pickIdx] ?? nextList[0]).id;
      }
      return "";
    });
  }, [releaseManualUnreadHold]);

  /**
   * B1：欢迎面板首条消息发出后 server 回了 cid，由欢迎面板（panelId="" 模式）通过 onConversationCreated 上拋。
   * 这里做 conversationList 头插 + 选中 + 标记 welcomeAdoptedCid（让 ChatTab 在 panel map 里跳过该 cid，仍由欢迎槽位渲染）。
   */
  const handleWelcomeConversationCreated = useCallback((cid, info) => {
    const id = String(cid || "").trim();
    if (!id) return;
    const boundAgentId = String(info?.boundAgentId || "").trim();
    setWelcomeAdoptedCid((cur) => (cur ? cur : id));
    setConversationId((cur) => (cur ? cur : id));
    setConversationList((prev) => {
      if (prev.some((c) => c.id === id)) return prev;
      return [
        mergePinTabMetadata(pinMetadataRef.current.get(id), {
          id,
          title: "新对话",
          updated_at: new Date().toISOString(),
          collapsed: false,
          ...(boundAgentId ? { bound_agent_id: boundAgentId } : {}),
        }),
        ...prev,
      ];
    });
  }, []);

  const retryRuntimeInfoFromBanner = useCallback(() => {
    if (!coreApi || typeof coreApi.runtimeInfo !== "function") {
      return Promise.resolve({ status: "skipped" });
    }
    return runtimeInfoReadController.run({
      scope: coreApi,
      fetcher: () => runtimeInfoStore.refresh(() => coreApi.runtimeInfo()),
      onBusyChange: setRuntimeInfoBannerRetrying,
      onSuccess: () => {
        clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO);
      },
      onError: (e) => {
        setError({
          message: e?.message || String(e),
          source: RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO,
          retryActionId: RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO,
        });
      },
    });
  }, [coreApi, runtimeInfoReadController, runtimeInfoStore, clearGlobalErrorSource, setError]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.session !== "function") {
      setError("Core bridge is not available. Please restart Electron app.");
      return;
    }
    coreApi
      .session()
      .then(async (res) => {
        if (res && res.session) {
          const deviceId = await readOriginDeviceId();
          if (deviceId) res.session = { ...res.session, device_id: deviceId };
          setSession(res.session);
          setUserId(res.session.user_id || "");
          syncAuthStorageFromSession(res.session);
        }
      })
      .catch((e) => setError(e.message || String(e)))
      .finally(() => setSessionHydrated(true));

    if (typeof coreApi.runtimeInfo === "function") {
      runtimeInfoReadController.invalidate(coreApi);
      void retryRuntimeInfoFromBanner();
      const timer = setInterval(() => {
        runtimeInfoStore
          .refresh(() => coreApi.runtimeInfo())
          .then(() => {
            clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO);
          })
          .catch(() => {});
      }, RUNTIME_INFO_POLL_INTERVAL_MS);
      return () => {
        clearInterval(timer);
        runtimeInfoReadController.invalidate(null);
      };
    }
    return undefined;
  }, [coreApi, runtimeInfoReadController, runtimeInfoStore, retryRuntimeInfoFromBanner, clearGlobalErrorSource, setError]);

  /** 欢迎页（无已打开 tab）：拉取逻辑 agent 列表与草稿展示名 */
  useEffect(() => {
    if (!session || !coreApi?.getAgentIds || conversationList.length !== 0) return;
    let cancelled = false;
    coreApi
      .getAgentIds()
      .then((res) => {
        if (cancelled) return;
        const ids = Array.isArray(res?.agent_ids) ? res.agent_ids.map(String) : [];
        setAgentIds(ids);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, coreApi, conversationList.length]);

  useEffect(() => {
    if (conversationList.length !== 0) return;
    if (!agentIds.length) return;
    setDraftAgentId((prev) => (prev && agentIds.includes(prev) ? prev : agentIds[0]));
  }, [conversationList.length, agentIds]);

  useEffect(() => {
    if (!session || !coreApi?.getAgentProfile || conversationList.length !== 0 || !draftAgentId) return;
    let cancelled = false;
    coreApi
      .getAgentProfile({ agent_id: draftAgentId })
      .then((data) => {
        if (cancelled) return;
        setDraftAgentProfile({
          display_name: typeof data?.display_name === "string" ? data.display_name : "",
          call_name: typeof data?.call_name === "string" ? data.call_name : "",
        });
      })
      .catch(() => {
        if (!cancelled) setDraftAgentProfile({ display_name: "", call_name: "" });
      });
    return () => {
      cancelled = true;
    };
  }, [session, coreApi, conversationList.length, draftAgentId]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.startupGet !== "function") {
      return;
    }
    coreApi
      .startupGet()
      .then((res) => {
        setStartupSetting({
          supported: Boolean(res?.supported),
          enabled: Boolean(res?.enabled),
        });
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getWindowCloseBehavior !== "function") {
      return;
    }
    coreApi
      .getWindowCloseBehavior()
      .then((res) => {
        setWindowCloseBehavior({
          destroyWindowOnClose: typeof res?.destroyWindowOnClose === "boolean" ? res.destroyWindowOnClose : true,
        });
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getQuickOpenGlobalShortcut !== "function") return;
    coreApi
      .getQuickOpenGlobalShortcut()
      .then((res) => {
        if (res && typeof res.primary === "string") {
          setQuickOpenGlobalShortcut(res);
        }
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getAppIcon !== "function" || typeof coreApi.getAppIconOptions !== "function") {
      return;
    }
    Promise.all([coreApi.getAppIcon(), coreApi.getAppIconOptions()])
      .then(([iconRes, optionsRes]) => {
        setAppIcon({ appIcon: typeof iconRes?.appIcon === "string" ? iconRes.appIcon : "tray-icon" });
        setAppIconOptions(Array.isArray(optionsRes) ? optionsRes : []);
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getAppearance !== "function") return;
    coreApi
      .getAppearance()
      .then((res) => {
        if (res && typeof res.appearance === "string") {
          setAppearanceMode(normalizeAppearanceMode(res.appearance));
        }
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getMotionPreference !== "function") return;
    const reqAtMount = motionReqSeqRef.current;
    coreApi
      .getMotionPreference()
      .then((res) => {
        if (motionReqSeqRef.current !== reqAtMount) return;
        if (res && typeof res.motionPreference === "string") {
          const next = normalizeMotionMode(res.motionPreference);
          setMotionMode(next);
          installDesktopMotionRuntime(window, next)?.applyRemoteMode(next);
        }
      })
      .catch(() => {});
  }, [coreApi]);

  // Single-source subscription: module boot registers the sole IPC onMotionPreferenceChanged
  // listener into the runtime (which gates remote sync during local in-flight switches).
  useEffect(() => {
    const rt = installDesktopMotionRuntime(window, motionMode);
    if (!rt || typeof rt.subscribe !== "function") return undefined;
    return rt.subscribe(({ mode }) => {
      setMotionMode(normalizeMotionMode(mode));
    });
  }, []);

  useEffect(() => {
    const apply = (t) => {
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = t === "dark" ? "dark" : "light";
    };
    if (appearanceMode === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const sync = () => apply(mq.matches ? "dark" : "light");
      sync();
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    apply(appearanceMode === "dark" ? "dark" : "light");
    return undefined;
  }, [appearanceMode]);

  /* Cmd/Ctrl+F1 切换亮色/暗色。自动（system）时按系统实际主题取反；不会切到 system */
  useShortcut('app.theme.toggle', () => {
    const dark = appearanceMode === 'system' ? window.matchMedia('(prefers-color-scheme: dark)').matches : appearanceMode === 'dark';
    handleAppearanceModeChange(dark ? 'light' : 'dark');
  });

  useEffect(() => {
    if (!coreApi || typeof coreApi.getAppVersion !== "function") return;
    coreApi.getAppVersion().then((v) => setAppVersion(String(v || ""))).catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.getBundledManifest !== "function") return;
    coreApi
      .getBundledManifest()
      .then((r) => {
        if (r?.ok && r.manifest) setBundledManifest(r.manifest);
      })
      .catch(() => {});
  }, [coreApi]);

  useEffect(() => {
    if (!appVersion) return;
    try {
      const last = lsGet(LS_KEYS.lastLaunchedVersion, "") || "";
      if (last !== appVersion) {
        const cmp = last ? compareVersions(last, appVersion) : -1; // 无上次记录视为「首次」，按升级展示欢迎 + changelog
        setWelcomeDialogPrevVersion(last || "");
        setWelcomeDialogKind(cmp > 0 ? "downgrade" : "upgrade");
        setWelcomeDialogDisplayVersion(appVersion);
        setWelcomeDialogFromDoubleClick(false);
        setWelcomeDialogOpen(true);
      }
      lsSet(LS_KEYS.lastLaunchedVersion, appVersion);
    } catch (_e) {
      /* ignore */
    }
  }, [appVersion]);

  useEffect(() => {
    if (!coreApi) return undefined;
    let disposed = false;

    const applyUpdateSnapshot = (snap) => {
      if (disposed || !snap || typeof snap !== "object") return;
      const status = String(snap.status || "idle");
      const version = String(
        snap.downloadedVersion || snap.availableVersion || snap.targetVersion || "",
      ).trim();
      const rawPercent = snap.progress && typeof snap.progress === "object" ? snap.progress.percent : 0;
      const percent = typeof rawPercent === "number" && Number.isFinite(rawPercent) ? rawPercent : 0;
      const installing = snap.installing === true;
      updateInstallInFlightRef.current = installing;
      setDesktopUpdateState({
        status,
        availableVersion: String(snap.availableVersion || ""),
        downloadedVersion: String(snap.downloadedVersion || ""),
        targetVersion: String(snap.targetVersion || ""),
        progress: {
          percent,
          bytesPerSecond: Number(snap.progress?.bytesPerSecond) || 0,
          transferred: Number(snap.progress?.transferred) || 0,
          total: Number(snap.progress?.total) || 0,
        },
        error: String(snap.error || ""),
        installing,
        canRetry: snap.canRetry === true,
      });
      setUpdateStatus(status);
      setUpdateNewVersion(version);
      setUpdateProgress(percent);
      setUpdateError(String(snap.error || ""));
    };

    if (typeof coreApi.onUpdateState === "function") {
      const unState = coreApi.onUpdateState(applyUpdateSnapshot);
      if (typeof coreApi.getUpdateState === "function") {
        coreApi
          .getUpdateState()
          .then(applyUpdateSnapshot)
          .catch(() => {});
      }
      return () => {
        disposed = true;
        if (typeof unState === "function") unState();
      };
    }

    if (!coreApi.onUpdateAvailable || typeof coreApi.onUpdateAvailable !== "function") return undefined;
    const unAvail = coreApi.onUpdateAvailable((data) => {
      const version = data?.version || "";
      setUpdateNewVersion(version);
      setUpdateStatus("available");
      setUpdateError("");
      setDesktopUpdateState((prev) => ({
        ...prev,
        status: "available",
        availableVersion: version,
        targetVersion: version || prev.targetVersion,
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
        error: "",
        canRetry: false,
      }));
    });
    const unNotAvail = coreApi.onUpdateNotAvailable(() => {
      setUpdateStatus("up-to-date");
      setUpdateNewVersion("");
      setUpdateError("");
      setDesktopUpdateState((prev) => ({
        ...prev,
        status: "up-to-date",
        availableVersion: "",
        targetVersion: "",
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
        error: "",
        canRetry: false,
      }));
    });
    const unProgress = coreApi.onUpdateDownloadProgress((data) => {
      const p = typeof data?.percent === "number" && Number.isFinite(data.percent) ? data.percent : 0;
      setUpdateStatus("downloading");
      setUpdateProgress(p);
      setDesktopUpdateState((prev) => ({
        ...prev,
        status: "downloading",
        progress: {
          percent: p,
          bytesPerSecond: Number(data?.bytesPerSecond) || 0,
          transferred: Number(data?.transferred) || 0,
          total: Number(data?.total) || 0,
        },
        error: "",
        canRetry: false,
      }));
    });
    const unDownloaded = coreApi.onUpdateDownloaded((data) => {
      setUpdateStatus("downloaded");
      setUpdateProgress(100);
      setDesktopUpdateState((prev) => {
        const version = String(data?.version || prev.availableVersion || prev.targetVersion || "");
        return {
          ...prev,
          status: "downloaded",
          availableVersion: version || prev.availableVersion,
          downloadedVersion: version,
          targetVersion: version || prev.targetVersion,
          progress: { ...prev.progress, percent: 100 },
          error: "",
          canRetry: false,
        };
      });
    });
    const unError = coreApi.onUpdateError((data) => {
      const message = data?.message || "检查更新失败";
      setUpdateStatus("error");
      setUpdateError(message);
      setDesktopUpdateState((prev) => ({
        ...prev,
        status: "error",
        downloadedVersion: "",
        error: message,
        canRetry: true,
      }));
    });
    return () => {
      disposed = true;
      [unAvail, unNotAvail, unProgress, unDownloaded, unError].forEach((fn) => typeof fn === "function" && fn());
    };
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi?.onVersionDownloadProgress) return;
    const unsub = coreApi.onVersionDownloadProgress((data) => {
      if (data?.version) setDownloadingVersion(data.version);
      setDownloadingPercent(data?.percent ?? 0);
    });
    return () => typeof unsub === "function" && unsub();
  }, [coreApi]);

  // 客户端最低支持版本：网络层命中 426 → 自动切到设置-应用更新 + 顶部横幅
  // 不阻断 UI，否则用户无法走应用内更新流程。
  useEffect(() => {
    const onOutdated = (ev) => {
      const detail = ev?.detail || {};
      setClientOutdated({
        min: String(detail.min || ""),
        reported: String(detail.reported || ""),
      });
      setActiveTab("settings");
      setActiveSettingsSection("updates");
    };
    window.addEventListener("flops:client-outdated", onOutdated);
    return () => window.removeEventListener("flops:client-outdated", onOutdated);
  }, []);

  useEffect(() => {
    const onOpenSkillManage = () => {
      selectMainTab("settings");
      setActiveSettingsSection("skills");
    };
    window.addEventListener(OPEN_SKILL_MANAGE_EVENT, onOpenSkillManage);
    return () => window.removeEventListener(OPEN_SKILL_MANAGE_EVENT, onOpenSkillManage);
  }, [selectMainTab]);

  useEffect(() => {
    if (!runtimeUp || !coreApi || typeof coreApi.getExecutorConfig !== "function") {
      return;
    }
    setExecutorConfigLoading(true);
    coreApi
      .getExecutorConfig()
      .then((res) => {
        setExecutorConfigState(res);
        const cfg = res?.config;
        if (cfg) {
          const ws = typeof cfg.workspace_root === "string" ? cfg.workspace_root : "";
          setExecutorWorkspaceRoot(ws);
          executorWorkspaceRootRef.current = ws;
          setExecutorAllowOutside(Boolean(cfg.allow_paths_outside_workspace));
        }
      })
      .catch(() => setExecutorConfigState(null))
      .finally(() => setExecutorConfigLoading(false));
  }, [coreApi, runtimeUp]);

  useEffect(() => {
    executorConfigStateRef.current = executorConfigState;
  }, [executorConfigState]);
  useEffect(() => {
    executorConfigSaveLoadingRef.current = executorConfigSaveLoading;
  }, [executorConfigSaveLoading]);

  async function handleLogin(event) {
    event.preventDefault();
    setError("");
    setLoginDiagnostic(null);
    setLoading(true);
    let bridgeUnavailable = false;
    try {
      if (!coreApi || typeof coreApi.login !== "function") {
        bridgeUnavailable = true;
        throw new Error("Core bridge is not available");
      }
      const result = unwrapLoginResult(
        await coreApi.login({
          user_id: userId.trim(),
          password,
          server_base_url: DEFAULT_SERVER_URL,
          device_name: "FlopsDesktopGUI",
        }),
      );
      const deviceId = await readOriginDeviceId();
      if (deviceId && result.session) result.session = { ...result.session, device_id: deviceId };
      setSession(result.session);
      syncAuthStorageFromSession(result.session);
      // K_user (Phase 1)：python_core 在 srp_login 里 materialize 完后塞在
      // result.k_user_base64；落本机 localStorage 让小锁亮起，后续 K_conv 用
      try {
        if (result?.k_user_base64) {
          window.localStorage?.setItem("flowuser_kUser", result.k_user_base64);
        }
      } catch {}
      setPassword("");
      setConversationId("");
      setLoginDiagnostic(null);
      await refreshRuntimeInfo();
    } catch (e) {
      setLoginDiagnostic(
        buildRendererLoginDiagnostic({
          error: e,
          serviceUrl: DEFAULT_SERVER_URL,
          platform: coreApi?.platform || null,
          desktopVersion: appVersion || null,
          bridgeUnavailable,
        }),
      );
      setError(loginErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleStartConversation(opts) {
    setError("");
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.startConversation !== "function") {
        throw new Error("Core bridge is not available");
      }
      // 加密对话：right-click → "新建加密对话"。core 端 start_conversation 会现场
      // generate K_conv（用 session.k_user_base64 派生）+ POST encrypted+k_conv_blob
      // 显式落 bound_agent_id：default 还在列表里就用 default，否则落列表第一个——
      // 不再让「不传」交给 server 端兜底成早已被删掉的 default。
      const boundAgentId = await resolveNewConversationAgentId(coreApi);
      const payload = {
        ...(opts && opts.encrypted ? { encrypted: true } : undefined),
        ...(boundAgentId ? { bound_agent_id: boundAgentId } : undefined),
      };
      const result = await coreApi.startConversation(payload);
      const newId = result?.conversation?.id;
      if (newId) {
        const newBoundAgentId = String(result?.conversation?.bound_agent_id || "").trim();
        const newAgentProfile = result?.conversation?.agent_profile;
        setConversationId(newId);
        setConversationList((prev) => {
          if (prev.some((c) => c.id === newId)) return prev;
          return [
            mergePinTabMetadata(pinMetadataRef.current.get(newId), {
              id: newId,
              title: "新对话",
              updated_at: new Date().toISOString(),
              collapsed: false,
              encrypted: result.conversation.encrypted,
              ...(newBoundAgentId ? { bound_agent_id: newBoundAgentId } : {}),
              ...(newAgentProfile ? { agent_profile: newAgentProfile } : {}),
            }),
            ...prev,
          ];
        });
        return newId;
      }
      return null;
    } catch (e) {
      setError(e.message || String(e));
      return null;
    } finally {
      setLoading(false);
    }
  }

  /**
   * 与首次进入聊天一致：清空 tab 列表 + 强制欢迎槽位换 key 重挂载（清干净 React state，包括草稿）。
   * B1：流式由各 ChatConversationPanel 自管，panel unmount 时会 abort in-flight stream，无需在此层 cancel。
   */
  function resetToWelcomeChatLayout() {
    setSelectedProject(null);
    setDocsOpen(false);
    setConversationList([]);
    setConversationId("");
    setWelcomeAdoptedCid("");
    setWelcomeSlotInstance((v) => v + 1);
    setLoading(false);
    setHistoryDropdownOpen(false);
    setTabContextMenu(null);
    runStateRef.current.reset();
    setError("");
    if (coreApi && typeof coreApi.setOpenConversations === "function") {
      coreApi.setOpenConversations([]).catch(() => {});
    }
  }

  async function handleQuickOpenNewChat() {
    setStandaloneBrowserOpen(false);
    setActiveTab("chat");
    let target = "";
    if (conversationListRef.current.length > 0) {
      setSelectedProject(null);
      setDocsOpen(false);
      setHistoryDropdownOpen(false);
      target = await handleStartConversation({});
    } else {
      resetToWelcomeChatLayout();
    }
    setWelcomeComposerFocusTick((n) => n + 1);
    return target;
  }

  useEffect(() => {
    if (!coreApi || typeof coreApi.onQuickOpenNewChat !== "function") return undefined;
    return coreApi.onQuickOpenNewChat(handleQuickOpenNewChat);
  }, [coreApi]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.onMainNavigate !== "function") return undefined;
    return coreApi.onMainNavigate((payload) => {
      if (!payload || typeof payload !== "object") return;
      if (payload.tab === "settings") {
        selectMainTab("settings");
        const sec = payload.settingsSection;
        if (typeof sec === "string" && sec.trim()) {
          const id = sec.trim();
          setActiveSettingsSection(id === "cli" ? "desktop" : id);
        }
      }
    });
  }, [coreApi, selectMainTab]);

  useEffect(() => {
    if (!coreApi || typeof coreApi.onReplayWelcomeEntrance !== "function") return undefined;
    return coreApi.onReplayWelcomeEntrance(() => {
      setWelcomeComposerFocusTick((n) => n + 1);
    });
  }, [coreApi]);

  const prevDesktopCryptoScopeRef = useRef("");
  useEffect(() => {
    const uid = String(session?.user_id || session?.user?.id || "").trim();
    const srv = String(session?.server_base_url || "").trim().replace(/\/+$/, "");
    const nextScope = session && uid && srv ? `${srv}::${uid}` : "";
    if (prevDesktopCryptoScopeRef.current && prevDesktopCryptoScopeRef.current !== nextScope) {
      try { clearCachedKAgent(); } catch {}
      try { clearCachedKConv(); } catch {}
    }
    prevDesktopCryptoScopeRef.current = nextScope;
  }, [session?.user_id, session?.user?.id, session?.server_base_url, session]);

  async function handleLogout() {
    setLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.logout !== "function") {
        throw new Error("Core bridge is not available");
      }
      try {
        clearMainReclaimHandoffs();
        detachedFlowtaskProjectsRef.current = {};
        setAuxHostedFlowtaskByProjectId({});
        setAuxReclaimedProjectFocus(null);
        await coreApi.auxWorkspace?.resetForAccountChange?.("logout");
      } catch {}
      await coreApi.logout();
      setSession(null);
      setStandaloneBrowserOpen(false);
      runStateRef.current.reset();
      setAwaitingUserBucket({ accountKey: "", value: EMPTY_AWAITING_USER });
      setSelectedProject(null);
      // 登出清掉本机 K_user 与内存 K_agent / K_conv / 草稿冲突内存缓存（不未经核实删除本地持久化草稿）
      try { window.localStorage?.removeItem("flowuser_kUser"); } catch {}
      try { clearCachedKAgent(); } catch {}
      try { clearCachedKConv(); } catch {}
      try { scrubComposerDraftCoordinatorMemory(); } catch {}
      setRuntimeControlError("");
      setConversationId("");
      setShowTokenUsageInChat(true);
      setHideShortThinking(true);
      setUsageCurrencyDisplay(normalizeUsageCurrencyMode());
      setUsageSummary(null);
      setUsageSummaryError(null);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  /**
   * @param {{ trackLoading?: boolean }} [options] - trackLoading：为 true 时在请求期间设置 runtimeInfoRefreshing
   */
  async function refreshRuntimeInfo(options = {}) {
    const trackLoading = Boolean(options.trackLoading);
    if (!coreApi || typeof coreApi.runtimeInfo !== "function") {
      return;
    }
    if (trackLoading) setRuntimeInfoRefreshing(true);
    try {
      await runtimeInfoStore.refresh(() => coreApi.runtimeInfo());
      clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO);
    } finally {
      if (trackLoading) setRuntimeInfoRefreshing(false);
    }
  }

  /** 可选 overrides 用于失焦/开关时用当前值保存，而不依赖 state 尚未更新的情况 */
  async function handleSaveExecutorConfig(overrides = {}) {
    if (!coreApi || typeof coreApi.setExecutorConfig !== "function") {
      return;
    }
    const workspaceRoot = (overrides.workspace_root ?? executorWorkspaceRoot ?? "").trim();
    const allowOutside = overrides.allow_paths_outside_workspace ?? executorAllowOutside;
    if (!workspaceRoot) {
      setExecutorConfigSaveError("默认工作区路径不能为空");
      return;
    }
    setExecutorConfigSaveError("");
    setExecutorConfigSaveLoading(true);
    try {
      const res = await coreApi.setExecutorConfig({
        workspace_root: workspaceRoot,
        allow_paths_outside_workspace: allowOutside,
      });
      setExecutorConfigState(res);
      await refreshRuntimeInfo();
    } catch (e) {
      setExecutorConfigSaveError(e?.message || String(e));
    } finally {
      setExecutorConfigSaveLoading(false);
    }
  }

  /** 仅更新本地配置的 `device_name`（与 workspace 必填校验无关）；写入后刷新 runtime_info */
  async function handleSaveExecutorDeviceName(nextRaw) {
    if (!coreApi || typeof coreApi.setExecutorConfig !== "function") {
      return;
    }
    const next = String(nextRaw ?? "").trim();
    if (!next) {
      setExecutorConfigSaveError("设备名称不能为空");
      throw new Error("device_name_empty");
    }
    if (next.length > 128) {
      setExecutorConfigSaveError("设备名称过长（最多 128 个字符）");
      throw new Error("device_name_too_long");
    }
    const prev = String(executorConfigState?.config?.device_name ?? "").trim();
    if (next === prev) {
      setExecutorConfigSaveError("");
      return;
    }
    setExecutorConfigSaveError("");
    setExecutorConfigSaveLoading(true);
    try {
      const res = await coreApi.setExecutorConfig({ device_name: next });
      setExecutorConfigState(res);
      await refreshRuntimeInfo();
    } catch (e) {
      setExecutorConfigSaveError(e?.message || String(e));
      throw e;
    } finally {
      setExecutorConfigSaveLoading(false);
    }
  }

  /**
   * 把主进程返回的结构化结果翻成一句人话。
   *
   * 这三个 IPC 都是 resolve 一个 {ok, mode, ...} 而不是抛错——以前调用方压根不看
   * 返回值，于是「停止失败」在界面上完全静默，用户只看到 Core 还亮着。
   */
  function describeRuntimeControlFailure(action, result) {
    const mode = String(result?.mode || "unknown");
    const targets = Array.isArray(result?.targets) ? result.targets.filter(Boolean) : [];
    const detail = String(result?.detail || "").trim();
    const known = {
      target_unresolved: "无法定位 Core 进程",
      still_running_after_kill: "强制结束后 Core 仍在响应",
      shutdown_timeout: "Core 未在超时内退出",
      shutdown_failed: "关停请求失败",
      service_start_timeout: "Core 启动超时",
      runtime_binary_missing: "找不到 Core 运行时（flops-core）",
      failed_to_start: "Core 进程启动失败",
      stopped_by_user: "Core 已被手动停止，请点「启动」恢复",
    }[mode];
    const parts = [`${action}失败：${known || mode}`];
    if (targets.length > 0) {
      parts.push(`目标：${targets.join("、")}`);
    }
    if (detail) {
      parts.push(detail);
    }
    return parts.join("。");
  }

  async function runRuntimeControl(action, invoke) {
    setRuntimeCtlLoading(true);
    setError("");
    setRuntimeControlError("");
    try {
      if (!coreApi) {
        throw new Error("Core bridge is not available");
      }
      const result = await invoke();
      await refreshRuntimeInfo();
      if (result && result.ok === false) {
        const msg = describeRuntimeControlFailure(action, result);
        setError(msg);
        setRuntimeControlError(msg);
        return result;
      }
      setRuntimeControlError("");
      return result;
    } catch (e) {
      const msg = e.message || String(e);
      setError(msg);
      setRuntimeControlError(msg);
      return { ok: false, mode: msg };
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleRuntimeStart() {
    return runRuntimeControl("启动 Core", () => {
      if (typeof coreApi.runtimeStart !== "function") {
        throw new Error("Core bridge is not available");
      }
      return coreApi.runtimeStart();
    });
  }

  async function handleRuntimeRestart() {
    // 走主进程的 restart：它内部是「三段式停止 + 启动」，比这里连打两个 IPC 更可靠
    // （两个 IPC 之间的空窗期会被自动重启逻辑钻空子）。
    return runRuntimeControl("重启 Core", () => {
      if (typeof coreApi.runtimeRestart === "function") {
        return coreApi.runtimeRestart();
      }
      if (typeof coreApi.runtimeStart !== "function" || typeof coreApi.runtimeStop !== "function") {
        throw new Error("Core bridge is not available");
      }
      return coreApi.runtimeStop().then(() => coreApi.runtimeStart());
    });
  }

  async function handleRuntimeStop() {
    return runRuntimeControl("停止 Core", () => {
      if (typeof coreApi.runtimeStop !== "function") {
        throw new Error("Core bridge is not available");
      }
      return coreApi.runtimeStop();
    });
  }

  async function handleToggleStartup() {
    setStartupCtlLoading(true);
    setError("");
    try {
      if (
        !coreApi ||
        typeof coreApi.startupGet !== "function" ||
        typeof coreApi.startupSet !== "function"
      ) {
        throw new Error("Core bridge is not available");
      }
      const current = await coreApi.startupGet();
      const nextEnabled = !Boolean(current?.enabled);
      const updated = await coreApi.startupSet({ enabled: nextEnabled });
      setStartupSetting({
        supported: Boolean(updated?.supported),
        enabled: Boolean(updated?.enabled),
      });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setStartupCtlLoading(false);
    }
  }

  async function handleToggleWindowCloseBehavior() {
    setWindowCloseCtlLoading(true);
    setError("");
    try {
      if (
        !coreApi ||
        typeof coreApi.getWindowCloseBehavior !== "function" ||
        typeof coreApi.setWindowCloseBehavior !== "function"
      ) {
        throw new Error("Core bridge is not available");
      }
      const current = await coreApi.getWindowCloseBehavior();
      const nextDestroy = !Boolean(current?.destroyWindowOnClose);
      const updated = await coreApi.setWindowCloseBehavior({ destroyWindowOnClose: nextDestroy });
      setWindowCloseBehavior({
        destroyWindowOnClose: Boolean(updated?.destroyWindowOnClose),
      });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setWindowCloseCtlLoading(false);
    }
  }

  const handleApplyQuickOpenGlobalShortcut = useCallback(
    async (primary) => {
      if (!coreApi || typeof coreApi.setQuickOpenGlobalShortcut !== "function") {
        return { ok: false, error: "当前环境无法修改快捷键" };
      }
      const res = await coreApi.setQuickOpenGlobalShortcut({ primary });
      if (res && typeof res.primary === "string") {
        setQuickOpenGlobalShortcut((prev) => ({
          ...(prev || {}),
          primary: res.primary,
          primaryRegistered: res.primaryRegistered,
          secondaryRegistered: res.secondaryRegistered,
          secondaryAccelerator: res.secondaryAccelerator,
          platform: res.platform ?? prev?.platform,
        }));
      }
      return res;
    },
    [coreApi],
  );

  async function handleSelectAppIcon(iconId) {
    const id = String(iconId || "").trim();
    if (!id || id === appIcon.appIcon) return;
    if (!coreApi || typeof coreApi.setAppIcon !== "function") return;
    setAppIconCtlLoading(true);
    setError("");
    try {
      const updated = await coreApi.setAppIcon({ appIcon: id });
      setAppIcon({ appIcon: typeof updated?.appIcon === "string" ? updated.appIcon : id });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setAppIconCtlLoading(false);
    }
  }

  async function handleAppearanceModeChange(mode) {
    const next = normalizeAppearanceMode(mode);
    setAppearanceMode(next);
    if (!coreApi || typeof coreApi.setAppearance !== "function") return;
    try {
      const res = await coreApi.setAppearance({ appearance: next });
      if (res && typeof res.appearance === "string") {
        setAppearanceMode(normalizeAppearanceMode(res.appearance));
      }
    } catch (_e) {
      /* ignore */
    }
  }

  async function handleMotionModeChange(mode) {
    const next = normalizeMotionMode(mode);
    const prev = normalizeMotionMode(motionMode);
    const reqSeq = ++motionReqSeqRef.current;
    const rt = installDesktopMotionRuntime(window, next);
    const endLocal = rt ? rt.beginLocalUpdate(next) : () => {};
    setMotionError("");
    setMotionMode(next);
    if (!coreApi || typeof coreApi.setMotionPreference !== "function") {
      endLocal();
      return;
    }
    try {
      const res = await coreApi.setMotionPreference({ motionPreference: next });
      if (reqSeq !== motionReqSeqRef.current) {
        endLocal();
        return;
      }
      if (res && res.stale) {
        endLocal();
        return;
      }
      if (res && res.ok === false) {
        const fallback = normalizeMotionMode(res.motionPreference || prev);
        setMotionMode(fallback);
        endLocal(fallback);
        setMotionError(res.error || "保存动画偏好设置失败");
        return;
      }
      if (res && typeof res.motionPreference === "string") {
        const confirmed = normalizeMotionMode(res.motionPreference);
        setMotionMode(confirmed);
        endLocal(confirmed);
        return;
      }
      endLocal();
    } catch (err) {
      if (reqSeq !== motionReqSeqRef.current) {
        endLocal();
        return;
      }
      const fallback = readInitialMotionMode(coreApi);
      setMotionMode(fallback);
      endLocal(fallback);
      setMotionError(err && err.message ? err.message : "保存动画偏好设置失败");
    }
  }

  function handleCheckForUpdates() {
    if (!coreApi || typeof coreApi.checkForUpdates !== "function") return;
    if (typeof coreApi.onUpdateState !== "function") {
      setUpdateStatus("checking");
      setUpdateError("");
      setUpdateNewVersion("");
    }
    Promise.resolve(coreApi.checkForUpdates()).catch(() => {});
  }

  function handleQuitAndInstall() {
    if (!coreApi || typeof coreApi.quitAndInstall !== "function") return;
    if (updateInstallInFlightRef.current) return;
    if (desktopUpdateState.status !== "downloaded" && updateStatus !== "downloaded") return;
    updateInstallInFlightRef.current = true;
    setDesktopUpdateState((prev) => ({ ...prev, installing: true }));
    Promise.resolve(coreApi.quitAndInstall())
      .then((res) => {
        if (res && res.ok === false) {
          updateInstallInFlightRef.current = false;
          setDesktopUpdateState((prev) => ({ ...prev, installing: false }));
        }
      })
      .catch(() => {
        updateInstallInFlightRef.current = false;
        setDesktopUpdateState((prev) => ({ ...prev, installing: false }));
      });
  }

  async function handleLoadVersionHistory() {
    if (!coreApi || typeof coreApi.getVersionHistory !== "function") return;
    setVersionHistoryLoading(true);
    setVersionHistoryError("");
    try {
      const res = await coreApi.getVersionHistory();
      if (res?.ok) {
        setVersionHistory(res.releases || []);
      } else {
        setVersionHistoryError(res?.error || "获取失败");
      }
    } catch (e) {
      setVersionHistoryError(e?.message || "获取失败");
    } finally {
      setVersionHistoryLoading(false);
    }
  }

  async function handleDownloadVersion(version, filename) {
    if (!coreApi || typeof coreApi.downloadVersion !== "function") return;
    setDownloadingVersion(version);
    setDownloadingPercent(0);
    try {
      const res = await coreApi.downloadVersion({ version, filename });
      if (!res?.ok) {
        setVersionHistoryError(res?.error || "下载失败");
      }
    } catch (e) {
      setVersionHistoryError(e?.message || "下载失败");
    } finally {
      setDownloadingVersion("");
      setDownloadingPercent(0);
    }
  }

  async function handleShowModelPriceChange(checked) {
    setShowModelPriceInDropdown(checked);
    if (coreApi && typeof coreApi.setShowModelPriceInDropdown === "function") {
      try {
        await coreApi.setShowModelPriceInDropdown({ showModelPriceInDropdown: checked });
      } catch (_) {}
    }
  }

  async function handleShowTokenUsageInChatChange(checked) {
    setShowTokenUsageInChat(checked);
    if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
      try {
        await coreApi.setLayoutPreferences({ show_token_usage_in_chat: checked });
      } catch (_) {
        /* ignore */
      }
    }
  }

  async function handleHideShortThinkingChange(checked) {
    const next = !!checked;
    setHideShortThinking(next);
    if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
      try {
        await coreApi.setLayoutPreferences({ hide_short_thinking: next });
      } catch (_) {
        /* ignore */
      }
    }
  }

  async function handleMidGenerationSendModeChange(mode) {
    const next = normalizeMidGenerationSendMode(mode);
    setMidGenerationSendMode(next);
    if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
      try {
        await coreApi.setLayoutPreferences({ mid_generation_send_mode: next });
      } catch (_) {
        /* ignore */
      }
    }
  }

  async function handleUsageCurrencyDisplayChange(mode) {
    const next = normalizeUsageCurrencyMode(mode);
    setUsageCurrencyDisplay(next);
    if (coreApi && typeof coreApi.setLayoutPreferences === "function") {
      try {
        await coreApi.setLayoutPreferences({ usage_currency_display: next });
      } catch (_) {
        /* ignore */
      }
    }
  }

  useEffect(() => lsSubscribe((patch) => {
    if (patch?.__cleared || Object.prototype.hasOwnProperty.call(patch || {}, LS_KEYS.ttsDeviceEnabled)) {
      setTtsAutoplay(readLocalTtsEnabled());
    }
    if (patch?.__cleared || Object.prototype.hasOwnProperty.call(patch || {}, LS_KEYS.directSubagentComposerMode)) {
      setDirectSubagentComposerMode(readLocalDirectSubagentComposerModeDesktop());
    }
  }), []);

  const handleSetDirectSubagentComposerMode = useCallback((value) => {
    const next = writeLocalDirectSubagentComposerModeDesktop(value);
    setDirectSubagentComposerMode(next);
  }, []);

  const handleSetTtsAutoplay = useCallback((value) => {
    const next = Boolean(value);
    writeLocalTtsEnabled(next);
    setTtsAutoplay(next);
  }, []);

  const handleToggleTtsAutoplay = useCallback(() => {
    setTtsAutoplay((prev) => {
      const next = !prev;
      writeLocalTtsEnabled(next);
      return next;
    });
  }, []);

  async function handleAllowlistProviderKeyToggle(providerKey, currentlyChecked) {
    const prevProv = allowlistProviderKeys;
    const next = currentlyChecked
      ? prevProv.filter((p) => p !== providerKey)
      : [...prevProv, providerKey];
    if (next.length === 0) return;
    const cat = modelConfigForSettings?.allowlist_provider_catalog;
    const orderKeys = Array.isArray(cat) ? cat.map((e) => e && e.key).filter(Boolean) : [];
    const ordered = [...orderKeys.filter((k) => next.includes(k)), ...next.filter((k) => !orderKeys.includes(k))];
    setAllowlistProviderKeys(ordered);
    setAllowlistSaveError("");
    if (!coreApi?.setProviderAllowlist) {
      setAllowlistProviderKeys(prevProv);
      return;
    }
    try {
      const res = await coreApi.setProviderAllowlist({ providers: ordered });
      const prov = providerKeysFromConfigResponse(res);
      setAllowlistProviderKeys(prov);
      setModelConfigForSettings((prev) =>
        mergeDesktopModelConfigPatch(prev, res, { providerKeys: prov }),
      );
      refreshModelSwitcherFromAllowlistResponse(res);
    } catch (e) {
      setAllowlistProviderKeys(prevProv);
      const msg = e?.message || String(e);
      setAllowlistSaveError(
        msg.includes("Not found") || msg.includes("404")
          ? "当前 Core 或服务器未支持供应商 allowlist，请更新后再试。"
          : msg,
      );
    }
  }

  async function handleOAuthModelsChanged(configResponse) {
    const current = session;
    const res = configResponse?.specialist_configs ? configResponse : await coreApi.getModelConfig();
    if (modelCatalogueSessionRef.current !== current) return;
    if (!res?.all_models || res.ok === false) throw new Error("模型配置刷新失败");
    clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
    setModelConfigForSettings(res);
    if (Array.isArray(res.allowlist_ids)) setAllowlistSelectedIds(res.allowlist_ids);
    if (Array.isArray(res.allowlist_provider_keys)) setAllowlistProviderKeys(providerKeysFromConfigResponse(res));
    // Connection changes update catalogue/usage caches without selecting a new default model.
    refreshModelSwitcherFromAllowlistResponse({ ...res, selected_model: undefined });
  }

  function handleRefreshModelCatalogue() {
    if (!session || !coreApi?.getModelConfig) return;
    const currentSession = session;
    return refreshModelCatalogue({
      lock: modelCatalogueRefreshLock,
      connected: modelConfigForSettings?.siwc?.connected === true,
      baseUrl: session.server_base_url,
      getAuthHeaders: buildAuthHeaders,
      fetchImpl: fetch,
      getConfig: () => coreApi.getModelConfig(),
      isCurrent: () => modelCatalogueSessionRef.current === currentSession,
      setBusy: setModelCatalogueRefreshing,
      setError: setModelCatalogueRefreshError,
      publish: (res) => {
        clearGlobalErrorSource(RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG);
        setModelConfigForSettings(res);
        // Reflect the server's normal allowlist adoption, never auto-toggle models locally.
        if (Array.isArray(res.allowlist_ids)) setAllowlistSelectedIds(res.allowlist_ids);
        if (Array.isArray(res.allowlist_provider_keys) || Array.isArray(res.allowlist_provider_labels)) {
          setAllowlistProviderKeys(providerKeysFromConfigResponse(res));
        }
        refreshModelSwitcherFromAllowlistResponse(res);
      },
    });
  }

  function refreshModelSwitcherFromAllowlistResponse(res) {
    if (res?.model_context_window_info || res?.model_context_windows || res?.model_context_window_default_info) {
      setModelContextConfig({ session, config: res });
    }
    if (res?.model_thinking_strengths && typeof res.model_thinking_strengths === "object") {
      setModelThinkingStrengths(res.model_thinking_strengths);
    }
    if (typeof setModelSpeedModesState === "function") {
      if (res && Object.prototype.hasOwnProperty.call(res, "model_speed_modes")) {
        const rawSpeed = res.model_speed_modes;
        setModelSpeedModesState({
          session,
          map: rawSpeed && typeof rawSpeed === "object" && !Array.isArray(rawSpeed) ? rawSpeed : null,
        });
      } else if (res && Object.prototype.hasOwnProperty.call(res, "all_models")) {
        setModelSpeedModesState({ session, map: null });
      }
    }
    if (res?.model_capabilities && typeof res.model_capabilities === "object") {
      setModelCapabilities(res.model_capabilities);
    }
    if (res?.available_models && typeof res.available_models === "object") {
      const rawMap = res.available_models;
      const normalizedMap = Object.fromEntries(
        Object.entries(rawMap)
          .filter(([label, id]) => typeof label === "string" && typeof id === "string")
          .map(([label, id]) => [label.trim(), id.trim()])
          .filter(([label, id]) => label && id && !id.split(":").pop().startsWith("xai/")),
      );
      setAvailableModels(normalizedMap);
    }
    if (res?.model_price_reference && typeof res.model_price_reference === "object") {
      setModelPriceReference(res.model_price_reference);
    }
    if (typeof res?.selected_model === "string" && res.selected_model.trim()) {
      setSelectedModel(res.selected_model.trim());
    }
  }

  async function handleAllowlistModelToggle(modelId, currentlyChecked) {
    const prevIds = allowlistSelectedIds;
    const nextIds = currentlyChecked
      ? prevIds.filter((id) => id !== modelId)
      : [...prevIds, modelId];
    if (nextIds.length === 0) return;
    setAllowlistSelectedIds(nextIds);
    setAllowlistSaveError("");
    if (!coreApi?.setModelAllowlist) return;
    try {
      const res = await coreApi.setModelAllowlist({ model_ids: nextIds });
      const prov =
        Array.isArray(res?.allowlist_provider_keys) || Array.isArray(res?.allowlist_provider_labels)
          ? providerKeysFromConfigResponse(res)
          : null;
      if (prov) setAllowlistProviderKeys(prov);
      setModelConfigForSettings((prev) =>
        mergeDesktopModelConfigPatch(prev, res, { allowlistIds: nextIds, providerKeys: prov }),
      );
      refreshModelSwitcherFromAllowlistResponse(res);
    } catch (e) {
      setAllowlistSelectedIds(prevIds);
      const msg = e?.message || String(e);
      setAllowlistSaveError(
        msg.includes("Not found") || msg.includes("404")
          ? "当前 Core 未支持 allowlist 接口，请更新 Core 并实现 POST /core/models/allowlist（参见 FlopsDesktop/docs/core-api.md）"
          : msg,
      );
    }
  }

  // BYOK：保存 / 清除某供应商 API key（apiKey 为空串=清除）。经 core 代理 → POST /api/models/provider_key。
  async function handleSaveProviderKey(providerKey, apiKey) {
    setProviderKeySaving((prev) => ({ ...prev, [providerKey]: true }));
    setAllowlistSaveError("");
    if (!coreApi?.setProviderKey) {
      setAllowlistSaveError("当前 Core 未支持自配 API Key，请更新 Core（POST /core/models/provider_key）。");
      setProviderKeySaving((prev) => ({ ...prev, [providerKey]: false }));
      return false;
    }
    try {
      const res = await coreApi.setProviderKey({ provider: providerKey, api_key: apiKey });
      // key 变化影响整张可用性，整体刷新 config
      setModelConfigForSettings(res);
      if (Array.isArray(res?.allowlist_ids)) setAllowlistSelectedIds(res.allowlist_ids);
      const prov = providerKeysFromConfigResponse(res);
      if (prov) setAllowlistProviderKeys(prov);
      setProviderKeyDrafts((prev) => ({ ...prev, [providerKey]: "" }));
      if (res?.catalog_discovery?.status === "failed") {
        setAllowlistSaveError(
          `已保存 API Key，但自动拉取模型目录失败（${res.catalog_discovery.error || "catalog_unavailable"}），保底模型仍可用，可点击「刷新模型」重试。`,
        );
      }
      refreshModelSwitcherFromAllowlistResponse(res);
      return true;
    } catch (e) {
      const msg = e?.message || String(e);
      setAllowlistSaveError(
        msg.includes("Not found") || msg.includes("404")
          ? "当前 Core 未支持自配 API Key，请更新 Core（POST /core/models/provider_key）。"
          : msg,
      );
      return false;
    } finally {
      setProviderKeySaving((prev) => ({ ...prev, [providerKey]: false }));
    }
  }

  async function handleRefreshProviderModels(providerKey) {
    setProviderModelsRefreshing((prev) => ({ ...prev, [providerKey]: true }));
    setAllowlistSaveError("");
    if (!coreApi?.refreshProviderModels) {
      setAllowlistSaveError("当前 Core 未支持刷新供应商模型目录，请更新 Core。");
      setProviderModelsRefreshing((prev) => ({ ...prev, [providerKey]: false }));
      return;
    }
    try {
      const res = await coreApi.refreshProviderModels({ provider: providerKey });
      setModelConfigForSettings(res);
      if (Array.isArray(res?.allowlist_ids)) setAllowlistSelectedIds(res.allowlist_ids);
      const prov = providerKeysFromConfigResponse(res);
      if (prov) setAllowlistProviderKeys(prov);
      refreshModelSwitcherFromAllowlistResponse(res);
    } catch (e) {
      setAllowlistSaveError(`刷新模型目录失败：${e?.message || String(e)}`);
    } finally {
      setProviderModelsRefreshing((prev) => ({ ...prev, [providerKey]: false }));
    }
  }

  function handleOpenWelcomeDialog(version, fromDoubleClick) {
    setWelcomeDialogDisplayVersion(version);
    setWelcomeDialogFromDoubleClick(fromDoubleClick);
    setWelcomeDialogOpen(true);
  }

  const handleOpenAgentMemorySettings = useCallback((agentId) => {
    setActiveTab("settings");
    setActiveSettingsSection("agents");
    setSettingsAgentsTargetAgentId(String(agentId || "").trim());
    setSettingsAgentsFocusToken((x) => x + 1);
  }, []);

  const refreshRuntimeInfoRef = useRef(refreshRuntimeInfo);
  refreshRuntimeInfoRef.current = refreshRuntimeInfo;
  const stableRefreshRuntimeInfo = useCallback((options) => refreshRuntimeInfoRef.current?.(options), []);

  const handleOpenSettingsSection = useCallback((section) => {
    setHistoryDropdownOpen(false);
    setProjectMenuOpen(false);
    setModelMenuOpen(false);
    setAgentMenuOpen(false);
    setTabContextMenu(null);
    selectMainTab("settings");
    setActiveSettingsSection(section);
  }, [selectMainTab]);

  const handleGoToExecutorInSettings = useCallback(() => {
    handleOpenSettingsSection("executor");
  }, [handleOpenSettingsSection]);
  useShortcut("settings.executor.open", handleGoToExecutorInSettings, Boolean(session));

  const handleGoToDevicesInSettings = useCallback(() => {
    handleOpenSettingsSection("devices");
  }, [handleOpenSettingsSection]);

  const agentPickerOptions = useMemo(
    () => agentIds.map((id) => ({ value: id, label: formatAgentDisplayLabel(id) })),
    [agentIds],
  );

  const draftComposerAgentLabel = useMemo(() => {
    const dn = (draftAgentProfile.display_name || "").trim();
    if (dn) return dn;
    return formatAgentDisplayLabel(draftAgentId);
  }, [draftAgentProfile.display_name, draftAgentId]);

  const handleSelectAgent = useCallback((agentId) => {
    const id = String(agentId || "").trim();
    if (!id) return;
    setDraftAgentId(id);
    setAgentMenuOpen(false);
  }, []);

  /** 欢迎页：Tab / Shift+Tab 按 agent 列表顺序切换草稿（与下拉选项顺序一致） */
  const handleCycleDraftAgent = useCallback((delta) => {
    setModelMenuOpen(false);
    setAgentMenuOpen(false);
    setDraftAgentId((prev) => {
      if (!Array.isArray(agentIds) || agentIds.length === 0) return prev;
      const ids = agentIds;
      const cur = String(prev || "").trim();
      let idx = ids.indexOf(cur);
      if (idx < 0) idx = 0;
      const len = ids.length;
      const nextIdx = ((idx + delta) % len + len) % len;
      return ids[nextIdx] ?? prev;
    });
  }, [agentIds]);

  async function handleDefaultModelChange(modelName) {
    const model = String(modelName || "").trim();
    if (!model || model === selectedModel || defaultModelSaving || defaultModelLoading) return;
    if (!Object.values(availableModels).includes(model)) return;
    setDefaultModelSaving(true);
    setDefaultModelError("");
    try {
      if (typeof coreApi?.setModel !== "function") {
        throw new Error("当前 Core 不支持更改默认模型，请更新后重试。");
      }
      // 不传 conversation_id：始终修改用户默认，即使当前有打开的对话。
      const res = await coreApi.setModel({ model });
      if (res?.ok === false) throw new Error(res.error || "保存默认模型失败");
      setSelectedModel(model);
      refreshModelSwitcherFromAllowlistResponse(res);
    } catch (e) {
      setDefaultModelError(`保存默认模型失败：${e?.message || String(e)}`);
    } finally {
      setDefaultModelSaving(false);
    }
  }

  const handleSelectModel = useCallback(async (modelName) => {
    const model = String(modelName || "").trim();
    if (!model) {
      return;
    }
    setAgentMenuOpen(false);
    setModelMenuOpen(false);
    if (model === effectiveSelectedModel) {
      return;
    }

    const applyAvailableModels = (res) => {
      if (res?.available_models && typeof res.available_models === "object" && !Array.isArray(res.available_models)) {
        const normalizedMap = Object.fromEntries(
          Object.entries(res.available_models)
            .filter(([label, modelId]) => typeof label === "string" && typeof modelId === "string")
            .map(([label, modelId]) => [label.trim(), modelId.trim()])
            .filter(([label, modelId]) => label && modelId && !modelId.split(":").pop().startsWith("xai/")),
        );
        setAvailableModels(normalizedMap);
      }
    };

    const cid = String(conversationId || "").trim();
    if (cid) {
      // 对话级：改当前对话的 model（带 conversation_id），用户默认不动（与 FlopsWeb 一致）
      const prevConv = conversationList.find((c) => c.id === cid);
      const prevModel = typeof prevConv?.model === "string" ? prevConv.model : "";
      setConversationList((prev) => prev.map((c) => (c.id === cid ? { ...c, model } : c)));
      try {
        if (!coreApi || typeof coreApi.setModel !== "function") return;
        const res = await coreApi.setModel({ model, conversation_id: cid });
        applyAvailableModels(res);
      } catch (e) {
        setConversationList((prev) => prev.map((c) => (c.id === cid ? { ...c, model: prevModel } : c)));
        setError(e.message || String(e));
      }
      return;
    }

    // 无活跃对话（草稿/欢迎页）：改用户默认（老语义）
    const previous = selectedModel;
    setSelectedModel(model);
    try {
      if (!coreApi || typeof coreApi.setModel !== "function") {
        return;
      }
      const res = await coreApi.setModel({ model });
      applyAvailableModels(res);
      if (typeof res?.selected_model === "string" && res.selected_model.trim()) {
        setSelectedModel(res.selected_model.trim());
      }
    } catch (e) {
      setSelectedModel(previous);
      setError(e.message || String(e));
    }
  }, [effectiveSelectedModel, conversationId, conversationList, selectedModel, coreApi, setConversationList]);

  const auxPersistenceWarningKey = getAuxPersistenceWarningKey(auxPersistenceWarning);
  useEffect(() => {
    if (!auxPersistenceWarningKey) {
      setDismissedAuxWarningKey("");
    }
  }, [auxPersistenceWarningKey]);

  const globalErrorRetryHandlers = useMemo(
    () => ({
      [RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG]: () => {
        void loadModelConfig();
      },
      [RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO]: () => {
        void retryRuntimeInfoFromBanner();
      },
    }),
    [loadModelConfig, retryRuntimeInfoFromBanner],
  );
  const globalErrorCanRetry = isGlobalErrorRetryAvailable(globalError, globalErrorRetryHandlers);
  const onCoreStatusSettingsPage = Boolean(
    session && activeTab === "settings" && activeSettingsSection === "executor" && !standaloneBrowserOpen,
  );
  const globalErrorPresentation = useMemo(
    () =>
      resolveGlobalErrorPresentation(globalError, {
        runtimeBaseUrl: coreApi?.runtimeBaseUrl,
        onCoreStatusPage: onCoreStatusSettingsPage,
      }),
    [globalError, coreApi?.runtimeBaseUrl, onCoreStatusSettingsPage],
  );
  const globalErrorCanNavigateCoreStatus = Boolean(
    session &&
      globalErrorPresentation?.kind === GLOBAL_ERROR_KINDS.LOCAL_CORE_UNREACHABLE &&
      globalErrorPresentation.canShowAction,
  );
  const globalErrorRetrying =
    globalError?.retryActionId === RETRYABLE_GLOBAL_ERROR_SOURCES.MODEL_CONFIG
      ? modelConfigRetrying
      : globalError?.retryActionId === RETRYABLE_GLOBAL_ERROR_SOURCES.RUNTIME_INFO
        ? runtimeInfoBannerRetrying
        : false;
  const showAuxPersistenceWarning = Boolean(
    session && auxPersistenceWarningKey && dismissedAuxWarningKey !== auxPersistenceWarningKey,
  );

  const [topBarWidgetPopoverOpen, setTopBarWidgetPopoverOpen] = useState(false);
  useEscClaim(topBarWidgetPopoverOpen);

  return (
    <RemoteMicProvider session={session}>
    <LocalDictationProvider session={session}>
    <TopBarWidgetsProvider session={session} getAuthHeaders={buildAuthHeaders}>
    <QuickOpenVoiceHost coreApi={coreApi}
      chatActive={Boolean(session) && activeTab === "chat" && !selectedProject && !docsOpen && !standaloneBrowserOpen}
      target={conversationId || ""} onOpen={handleQuickOpenNewChat} />
    <BeaconReporter session={session} />
    <div className="app-page">
      <div className="app-shell">
        {showWindowsCaptionDrag ? (
          <div className="window-caption-row">
            <div
              className="window-drag-strip"
              aria-hidden="true"
              onDoubleClick={onWinDragStripDoubleClick}
            />
            <div className="window-caption-controls" role="toolbar" aria-label="窗口">
              <button
                type="button"
                className="window-caption-btn"
                aria-label="最小化"
                onClick={onWinCaptionMinimize}
              >
                <span className="window-caption-glyph" aria-hidden="true">
                  {WIN_CAPTION_GLYPH.minimize}
                </span>
              </button>
              <button
                type="button"
                className="window-caption-btn"
                aria-label={winCaptionMaximized ? "还原" : "最大化"}
                onClick={onWinCaptionToggleMaximize}
              >
                <span className="window-caption-glyph" aria-hidden="true">
                  {winCaptionMaximized ? WIN_CAPTION_GLYPH.restore : WIN_CAPTION_GLYPH.maximize}
                </span>
              </button>
              <button
                type="button"
                className="window-caption-btn window-caption-btn-close"
                aria-label="关闭"
                onClick={onWinCaptionClose}
              >
                <span className="window-caption-glyph" aria-hidden="true">
                  {WIN_CAPTION_GLYPH.close}
                </span>
              </button>
            </div>
          </div>
        ) : null}
        {showMacCaptionDrag ? <div className="window-macos-drag-strip" aria-hidden="true" /> : null}
        <div className={`app-content${session ? "" : " app-content--prelogin"}`}>
          {session ? (
            <div className="app-top-bar" ref={appTopBarRef}>
              <div className="app-top-bar__start" aria-hidden="true" />
              <div className="app-top-bar__center" ref={appTopBarCenterRef}>
                {standaloneBrowserOpen ? (
              // 独立浏览器视图：顶栏临时切换为「独立浏览器胶囊 + 关闭叉」（与 Docs/项目胶囊同构），
              // 不占用常驻主导航胶囊位置；点 × 即返回进入前的原工作区（Chat / 项目 / Docs / 设置）。
              <div className="tabs tabs--project">
                <div className="project-nav-chip" title="独立浏览器">
                  <Globe size={14} strokeWidth={2} aria-hidden className="project-nav-chip-icon" />
                  <span className="project-nav-chip-label">独立浏览器</span>
                  <button
                    type="button"
                    className="project-nav-chip-close"
                    onClick={closeStandaloneBrowser}
                    title="退出独立浏览器，返回原工作区"
                    aria-label="退出独立浏览器"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              </div>
            ) : selectedProject && activeTab === "chat" ? (
              // 选中项目时：全局顶栏替换为「项目名胶囊 + 关闭叉 | 项目子 tab」
              <div className="tabs tabs--project">
                <div className="project-nav-chip-wrap" ref={projectChipRef}>
                  <div className="project-nav-chip">
                    <button
                      type="button"
                      className="project-nav-chip-trigger"
                      onClick={handleToggleProjectMenu}
                      aria-haspopup="menu"
                      aria-expanded={projectMenuOpen}
                      title={selectedProject.name || "(未命名项目)"}
                    >
                      <Folder size={14} strokeWidth={2} aria-hidden className="project-nav-chip-icon" />
                      <span className="project-nav-chip-label">
                        {selectedProject.name || "(未命名项目)"}
                      </span>
                      <ChevronDown
                        size={13}
                        strokeWidth={2.5}
                        aria-hidden
                        className={`project-nav-chip-caret${projectMenuOpen ? " is-open" : ""}`}
                      />
                    </button>
                    <button
                      type="button"
                      className="project-nav-chip-close"
                      onClick={() => setSelectedProject(null)}
                      title="退出项目，返回对话列表"
                      aria-label="退出项目"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                  {projectMenuOpen
                    ? createPortal(
                        <div
                          ref={projectMenuRef}
                          className="project-nav-menu"
                          role="menu"
                          aria-label="切换项目"
                          style={{
                            position: "fixed",
                            top: `${projectMenuCoords.top}px`,
                            left: `${projectMenuCoords.left}px`,
                          }}
                        >
                          {projectMenuList.length === 0 ? (
                            <div className="project-nav-menu-empty">暂无其他项目</div>
                          ) : (
                            projectMenuList.map((p) => {
                              const isCurrent = String(p.id) === String(selectedProject.id);
                              return (
                                <button
                                  key={p.id}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={isCurrent}
                                  className={`project-nav-menu-item${isCurrent ? " is-current" : ""}`}
                                  onClick={() => handlePickProject(p)}
                                  title={p.name || "(未命名项目)"}
                                >
                                  <span className="project-nav-menu-check" aria-hidden>
                                    {isCurrent ? <Check size={14} strokeWidth={2.5} /> : null}
                                  </span>
                                  <span className="project-nav-menu-label">
                                    {p.name || "(未命名项目)"}
                                  </span>
                                </button>
                              );
                            })
                          )}
                        </div>,
                        document.body,
                      )
                    : null}
                </div>
                <span className="project-nav-divider" aria-hidden="true" />
                <div className="project-nav-tabs" role="tablist" aria-label="项目视图">
                  {PROJECT_SUBTABS.map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      role="tab"
                      aria-selected={projectSubTab === t.key}
                      className={`tab-button${projectSubTab === t.key ? " is-active" : ""}`}
                      onClick={() => { setProjectSubTab(t.key); lsSet(LS_KEYS.projectSubtab, t.key); }}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <span className="project-nav-divider" aria-hidden="true" />
                {/* 项目页右侧对话卡开关：项目页本体没有 chrome 可挂按钮（header 已收成留白），
                    故入口放在这条顶栏里。关闭时项目视图恢复整宽。 */}
                <button
                  type="button"
                  className={`project-nav-chat-toggle${projectChatOpen ? " is-active" : ""}`}
                  onClick={() => handleSetProjectChatOpen((v) => !v)}
                  aria-pressed={projectChatOpen}
                  title={projectChatOpen ? "收起右侧对话区" : "在右侧打开对话"}
                  aria-label={projectChatOpen ? "收起右侧对话区" : "在右侧打开对话"}
                >
                  <MessagesSquare size={15} strokeWidth={2} aria-hidden />
                </button>
                {coreApi?.auxWorkspace?.detachItem ? (
                  <button
                    type="button"
                    className="project-nav-chat-toggle"
                    onClick={() => {
                      const pid = String(selectedProject?.id || "").trim();
                      if (!pid) return;
                      const hostEl = typeof document !== "undefined" ? document.querySelector(".chat-project-workspace") : null;
                      const extracted = extractFlowtaskHandoff(hostEl, {
                        conversationId: "__flowtask__",
                        projectId: pid,
                        title: selectedProject?.name || pid,
                        activeSubTab: projectSubTab,
                      });
                      if (!extracted.ok) {
                        setError(extracted.userMessage || "当前项目可能有正在编辑的内容或未关闭的弹窗，请先确认或关闭后再移到独立窗口。");
                        return;
                      }
                      detachedFlowtaskProjectsRef.current[pid] = { ...selectedProject };
                      void coreApi.auxWorkspace
                        .detachItem({
                          kind: "coplanner",
                          itemId: pid,
                          ownerConversationId: "__flowtask__",
                          title: selectedProject?.name || pid,
                          meta: { projectId: pid, activeSubTab: projectSubTab },
                          handoffState: extracted.handoff,
                        })
                        .then((res) => {
                          if (res && !res.ok && res.userMessage) {
                            setError(res.userMessage);
                          }
                        })
                        .catch(() => {});
                    }}
                    title="在独立辅助窗口打开项目"
                    aria-label="在独立辅助窗口打开项目"
                  >
                    <ExternalLink size={15} strokeWidth={2} aria-hidden />
                  </button>
                ) : null}
              </div>
            ) : docsOpen && activeTab === "chat" ? (
              // Docs 工作区：全局顶栏替换为「Docs 名胶囊 + 关闭叉」（与项目胶囊同构，无子 tab）
              <div className="tabs tabs--project">
                <div className="project-nav-chip" title="Docs">
                  <FileText size={14} strokeWidth={2} aria-hidden className="project-nav-chip-icon" />
                  <span className="project-nav-chip-label">Docs</span>
                  <button
                    type="button"
                    className="project-nav-chip-close"
                    onClick={() => setDocsOpen(false)}
                    title="退出 Docs，返回对话列表"
                    aria-label="退出 Docs"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
                <span className="project-nav-divider" aria-hidden="true" />
                {/* Docs 页右侧对话卡开关，与项目页那颗同款（同一个 ProjectChatDock，两个宿主） */}
                <button
                  type="button"
                  className={`project-nav-chat-toggle${docsChatOpen ? " is-active" : ""}`}
                  onClick={() => handleSetDocsChatOpen((v) => !v)}
                  aria-pressed={docsChatOpen}
                  title={docsChatOpen ? "收起右侧对话区" : "在右侧打开对话"}
                  aria-label={docsChatOpen ? "收起右侧对话区" : "在右侧打开对话"}
                >
                  <MessagesSquare size={15} strokeWidth={2} aria-hidden />
                </button>
              </div>
            ) : (
              <div className="main-mode-bar">
                <div className="tabs">
                  <button
                    type="button"
                    onClick={() => selectMainTab("chat")}
                    className={`tab-button${activeTab === "chat" ? " is-active" : ""}`}
                  >
                    Chat
                  </button>
                  <button
                    type="button"
                    onClick={() => selectMainTab("settings")}
                    className={`tab-button${activeTab === "settings" ? " is-active" : ""}`}
                  >
                    设置
                  </button>
                  <SubscriptionUsageRing session={session} getAuthHeaders={buildAuthHeaders} refreshKey={modelContextConfig} />
                  <DesktopUpdateCapsuleIndicator
                    updateState={desktopUpdateState}
                    onInstallUpdate={handleQuitAndInstall}
                    onRetryUpdate={handleCheckForUpdates}
                  />
                </div>
              </div>
            )}
              </div>
              <div className="app-top-bar__end" ref={appTopBarEndRef}>
                <TopBarWidgets slot="top-right" onPopoverOpenChange={setTopBarWidgetPopoverOpen} />
              </div>
            </div>
          ) : null}

          {session && globalError ? (
            <GlobalErrorBanner
              message={globalErrorPresentation?.displayMessage || globalError.message}
              rawDetail={globalErrorPresentation?.rawDetail || ""}
              detailsLabel={globalErrorPresentation?.detailsLabel || "技术详情"}
              actionLabel={globalErrorCanNavigateCoreStatus ? globalErrorPresentation.actionLabel : ""}
              actionTitle={globalErrorCanNavigateCoreStatus ? globalErrorPresentation.actionTitle : ""}
              onAction={globalErrorCanNavigateCoreStatus ? handleGoToExecutorInSettings : null}
              canRetry={globalErrorCanRetry}
              retrying={globalErrorRetrying}
              retryLabel={globalError.retryLabel || "重试"}
              onRetry={
                globalErrorCanRetry
                  ? globalErrorRetryHandlers[globalError.retryActionId]
                  : null
              }
              onDismiss={() => dismissGlobalErrorEntry(globalError.id)}
              dismissLabel="关闭错误提示"
              dataAttributes={{
                "data-global-error-source": globalError.source,
                ...(globalErrorPresentation?.kind &&
                globalErrorPresentation.kind !== GLOBAL_ERROR_KINDS.DEFAULT
                  ? { "data-global-error-kind": globalErrorPresentation.kind }
                  : null),
              }}
            />
          ) : null}
          {showAuxPersistenceWarning ? (
            <GlobalErrorBanner
              message={auxPersistenceWarning.message}
              canRetry={false}
              onDismiss={() => setDismissedAuxWarningKey(auxPersistenceWarningKey)}
              dismissLabel="关闭持久化告警"
              dataAttributes={{
                "data-aux-persistence-warning": auxPersistenceWarning.code || "error",
              }}
            />
          ) : null}

          {!session && !guestBrowserOpen ? (
            <LoginForm
              userId={userId}
              onUserIdChange={setUserId}
              password={password}
              onPasswordChange={setPassword}
              loading={loading}
              onSubmit={handleLogin}
              loginError={globalError?.message || ""}
              loginDiagnostic={loginDiagnostic}
            />
          ) : null}

          <StandaloneCobrowserPane
            active={isStandaloneBrowserActive({ standaloneBrowserOpen, guestBrowserOpen }, session)}
            pendingUrls={standaloneBrowserUrls}
            onConsumePendingUrls={consumeStandaloneBrowserUrls}
            showBackToLogin={!session}
            onBackToLogin={() => setGuestBrowserOpen(false)}
          />

          {session ? (
            <ChatTab
              hidden={activeTab !== "chat" || standaloneBrowserOpen}
              session={session}
              coreApi={coreApi}
              historyDropdownOpen={historyDropdownOpen}
              setHistoryDropdownOpen={setHistoryDropdownOpen}
              historyDropdownRef={historyDropdownRef}
              historyList={historyList}
              historyFetchEpoch={historyFetchEpoch}
              archivedIds={archivedIds}
              unconfirmedArchiveIds={unconfirmedArchiveIds}
              archiveSupported={archiveSupported}
              onSetConversationArchived={handleSetConversationArchived}
              onRefreshArchives={handleRefreshArchives}
              onCheckUnknownArchiveOp={handleCheckUnknownArchiveOp}
              onDismissUnknownArchiveOp={handleDismissUnknownArchiveOp}
              conversationList={conversationList}
              cowriterLayoutById={cowriterLayoutById}
              conversationId={conversationId}
              persistedOpenConversations={persistedOpenConversations}
              selectConversation={selectConversation}
              openOrSelectConversation={openOrSelectConversation}
              reorderConversationTab={reorderConversationTab}
              toggleConversationTabCollapsed={toggleConversationTabCollapsed}
              closeConversationTab={closeConversationTab}
              handleDeleteConversation={handleDeleteConversation}
              handleStartConversation={handleStartConversation}
              tabContextMenu={tabContextMenu}
              setTabContextMenu={setTabContextMenu}
              tabContextMenuRef={tabContextMenuRef}
              modelMenuRef={modelMenuRef}
              modelMenuOpen={modelMenuOpen}
              setModelMenuOpen={setModelMenuOpen}
              selectedModel={effectiveSelectedModel}
              selectedModelLabel={selectedModelLabel}
              effectiveModelOptions={effectiveModelOptions}
              modelPriceReference={modelPriceReference}
              showModelPriceInDropdown={showModelPriceInDropdown}
              handleSelectModel={handleSelectModel}
              updateConversationMeta={updateConversationMeta}
              panelStreamingById={panelStreamingById}
              panelUnreadById={panelUnreadById}
              panelAwaitingUserById={panelAwaitingUserById}
              manualUnreadHoldById={manualUnreadHoldById}
              panelRunningTasksById={panelRunningTasksById}
              clearPanelUnread={clearPanelUnread}
              onMarkConversationUnread={markConversationUnread}
              onPanelStreamingChange={onPanelStreamingChange}
              onPanelError={handlePanelError}
              showTokenUsageInChat={showTokenUsageInChat}
              usageCurrencyDisplay={usageCurrencyDisplay}
              modelThinkingStrengths={modelThinkingStrengths}
              modelSpeedModes={modelSpeedModesState?.session === session ? modelSpeedModesState.map : null}
              modelCapabilities={modelCapabilities}
              modelContextConfig={modelContextConfig?.session === session ? modelContextConfig.config : null}
              hideShortThinking={hideShortThinking}
              midGenerationSendMode={midGenerationSendMode}
              directSubagentComposerMode={directSubagentComposerMode}
              ttsAutoplay={ttsAutoplay}
              onToggleTtsAutoplay={handleToggleTtsAutoplay}
              onOpenAgentMemorySettings={handleOpenAgentMemorySettings}
              onOpenDeviceSettings={handleGoToDevicesInSettings}
              onOpenExecutorSettings={handleGoToExecutorInSettings}
              onOpenModelSettings={() => handleOpenSettingsSection("models")}
              onReturnToChatTab={() => selectMainTab("chat")}
              clearShowDocBlockersRef={clearChatTabShowDocBlockersRef}
              appOverlayBlocked={appBlockingOverlayOpen}
              runtimeUp={runtimeUp}
              localDeviceId={runtimeInfo?.device?.device_id || session?.device_id || ""}
              onRefreshRuntimeInfo={stableRefreshRuntimeInfo}
              welcomeComposerFocusTick={welcomeComposerFocusTick}
              welcomeEntranceSkipToken={welcomeEntranceSkipToken}
              agentMenuRef={agentMenuRef}
              agentMenuOpen={agentMenuOpen}
              setAgentMenuOpen={setAgentMenuOpen}
              agentPickerOptions={agentPickerOptions}
              draftAgentId={draftAgentId}
              draftComposerAgentLabel={draftComposerAgentLabel}
              handleSelectAgent={handleSelectAgent}
              handleCycleDraftAgent={handleCycleDraftAgent}
              welcomeAdoptedCid={welcomeAdoptedCid}
              welcomeSlotInstance={welcomeSlotInstance}
              bootRestoring={bootRestoring}
              restoreError={chatRestoreError}
              onRetryRestore={() => setChatRestoreAttempt(attempt => attempt + 1)}
              onWelcomeConversationCreated={handleWelcomeConversationCreated}
              selectedProject={selectedProject}
              setSelectedProject={setSelectedProject}
              auxHostedProjectWindowId={
                selectedProject ? auxHostedFlowtaskByProjectId[String(selectedProject.id)] || "" : ""
              }
              onFocusAuxProjectWindow={(auxWinId) => {
                if (auxWinId) void coreApi?.auxWorkspace?.focusWindow?.(auxWinId).catch(() => {});
              }}
              onReclaimAuxProject={(pid) => {
                const itemKey = makeAuxItemKey("coplanner", String(pid || ""), "__flowtask__");
                if (itemKey) void coreApi?.auxWorkspace?.reclaimItem?.({ itemKey, activateInMain: true }).catch(() => {});
              }}
              auxProjectFocusRequest={auxReclaimedProjectFocus}
              onAuxProjectFocusConsumed={() => setAuxReclaimedProjectFocus(null)}
              projectSubTab={projectSubTab}
              setProjectSubTab={setProjectSubTab}
              projectChatOpen={projectChatOpen}
              setProjectChatOpen={handleSetProjectChatOpen}
              docsOpen={docsOpen}
              setDocsOpen={setDocsOpen}
              docsChatOpen={docsChatOpen}
              setDocsChatOpen={handleSetDocsChatOpen}
              composerFocusTickle={composerFocusTickle}
              projectJumpEscConsumedRef={projectJumpEscConsumedRef}
              onClearWorkspace={() => { setSelectedProject(null); setDocsOpen(false); }}
            />
          ) : null}

          {session && activeTab === "settings" && !standaloneBrowserOpen ? (
            <SettingsTab
              coreApi={coreApi}
              activeSection={activeSettingsSection}
              onSectionChange={setActiveSettingsSection}
              onExitSettings={() => selectMainTab("chat")}
              onOpenStandaloneBrowser={() => openLocalBrowserUrl("")}
              showModelPriceInDropdown={showModelPriceInDropdown}
              onShowModelPriceChange={handleShowModelPriceChange}
              allowlistSaveError={allowlistSaveError}
              modelConfigForSettings={modelConfigForSettings}
              modelCatalogueRefreshing={modelCatalogueRefreshing}
              modelCatalogueRefreshError={modelCatalogueRefreshError}
              onRefreshModelCatalogue={handleRefreshModelCatalogue}
              onOAuthModelsChanged={handleOAuthModelsChanged}
              defaultModel={selectedModel}
              defaultModelOptions={Object.keys(availableModels).length > 0 ? effectiveModelOptions : []}
              defaultModelLoading={defaultModelLoading}
              defaultModelSaving={defaultModelSaving}
              defaultModelError={defaultModelError}
              onDefaultModelChange={handleDefaultModelChange}
              allowlistSelectedIds={allowlistSelectedIds}
              allowlistProviderKeys={allowlistProviderKeys}
              onAllowlistProviderKeyToggle={handleAllowlistProviderKeyToggle}
              onAllowlistModelToggle={handleAllowlistModelToggle}
              allowlistProvidersExpanded={allowlistProvidersExpanded}
              onAllowlistProviderToggle={(provider) =>
                setAllowlistProvidersExpanded((prev) => ({ ...prev, [provider]: !prev[provider] }))
              }
              providerKeyDrafts={providerKeyDrafts}
              providerKeySaving={providerKeySaving}
              providerModelsRefreshing={providerModelsRefreshing}
              onProviderKeyDraftChange={(provider, val) =>
                setProviderKeyDrafts((prev) => ({ ...prev, [provider]: val }))
              }
              onSaveProviderKey={handleSaveProviderKey}
              onRefreshProviderModels={handleRefreshProviderModels}
              startupSetting={startupSetting}
              onToggleStartup={handleToggleStartup}
              startupCtlLoading={startupCtlLoading}
              windowCloseBehavior={windowCloseBehavior}
              onToggleWindowClose={handleToggleWindowCloseBehavior}
              windowCloseCtlLoading={windowCloseCtlLoading}
              quickOpenGlobalShortcut={quickOpenGlobalShortcut}
              onApplyQuickOpenGlobalShortcut={handleApplyQuickOpenGlobalShortcut}
              appIcon={appIcon}
              onSelectAppIcon={handleSelectAppIcon}
              appIconOptions={appIconOptions}
              appIconCtlLoading={appIconCtlLoading}
              appearanceMode={appearanceMode}
              onAppearanceModeChange={handleAppearanceModeChange}
              motionMode={motionMode}
              onMotionModeChange={handleMotionModeChange}
              motionError={motionError}
              appVersion={appVersion}
              onCheckForUpdates={handleCheckForUpdates}
              updateStatus={updateStatus}
              updateNewVersion={updateNewVersion}
              updateProgress={updateProgress}
              updateError={updateError}
              clientOutdated={clientOutdated}
              onQuitAndInstall={handleQuitAndInstall}
              versionHistoryExpanded={versionHistoryExpanded}
              onVersionHistoryExpandToggle={setVersionHistoryExpanded}
              versionHistory={versionHistory}
              onLoadVersionHistory={handleLoadVersionHistory}
              versionHistoryLoading={versionHistoryLoading}
              versionHistoryError={versionHistoryError}
              changelogByVersion={changelogByVersion}
              bundledManifest={bundledManifest}
              runtimeInfoStore={runtimeInfoStore}
              expandedChangelogVersion={expandedChangelogVersion}
              onExpandedChangelogVersionChange={setExpandedChangelogVersion}
              onOpenWelcomeDialog={handleOpenWelcomeDialog}
              downloadingVersion={downloadingVersion}
              downloadingPercent={downloadingPercent}
              onDownloadVersion={handleDownloadVersion}
              showTokenUsageInChat={showTokenUsageInChat}
              onShowTokenUsageInChatChange={handleShowTokenUsageInChatChange}
              hideShortThinking={hideShortThinking}
              onHideShortThinkingChange={handleHideShortThinkingChange}
              midGenerationSendMode={midGenerationSendMode}
              onMidGenerationSendModeChange={handleMidGenerationSendModeChange}
              directSubagentComposerMode={directSubagentComposerMode}
              onDirectSubagentComposerModeChange={handleSetDirectSubagentComposerMode}
              ttsAutoplay={ttsAutoplay}
              onTtsAutoplayChange={handleSetTtsAutoplay}
              usageCurrencyDisplay={usageCurrencyDisplay}
              onUsageCurrencyDisplayChange={handleUsageCurrencyDisplayChange}
              timeZone={timeZone}
              onTimeZoneChange={handleTimeZoneChange}
              usageSummary={usageSummary}
              usageSummaryLoading={usageSummaryLoading}
              usageSummaryError={usageSummaryError}
              onRefreshUsageSummary={loadUsageSummary}
              initialAgentId={settingsAgentsTargetAgentId}
              focusAgentsToken={settingsAgentsFocusToken}
              onGoToExecutorTab={handleGoToExecutorInSettings}
              runtimeUp={runtimeUp}
              executorConfigLoading={executorConfigLoading}
              executorConfigSaveLoading={executorConfigSaveLoading}
              executorWorkspaceRoot={executorWorkspaceRoot}
              onExecutorWorkspaceChange={(v) => {
                setExecutorWorkspaceRoot(v);
                executorWorkspaceRootRef.current = v;
                if (executorSaveDebounceRef.current) clearTimeout(executorSaveDebounceRef.current);
                executorSaveDebounceRef.current = setTimeout(() => {
                  executorSaveDebounceRef.current = null;
                  const trimmed = (executorWorkspaceRootRef.current || "").trim();
                  if (!trimmed || executorConfigSaveLoadingRef.current) return;
                  const saved = (executorConfigStateRef.current?.config?.workspace_root ?? "").trim();
                  if (trimmed === saved) return;
                  handleSaveExecutorConfig({ workspace_root: trimmed });
                }, 1000);
              }}
              onExecutorWorkspaceBlur={() => {
                if (executorSaveDebounceRef.current) {
                  clearTimeout(executorSaveDebounceRef.current);
                  executorSaveDebounceRef.current = null;
                }
                const trimmed = (executorWorkspaceRoot || "").trim();
                if (!trimmed || executorConfigSaveLoading) return;
                if (trimmed === (executorConfigState?.config?.workspace_root ?? "").trim()) return;
                handleSaveExecutorConfig({ workspace_root: trimmed });
              }}
              executorAllowOutside={executorAllowOutside}
              onExecutorAllowOutsideToggle={() => {
                const next = !executorAllowOutside;
                setExecutorAllowOutside(next);
                const trimmed = (executorWorkspaceRoot || "").trim();
                if (trimmed && !executorConfigSaveLoading) {
                  handleSaveExecutorConfig({ allow_paths_outside_workspace: next });
                }
              }}
              executorConfigSaveError={executorConfigSaveError}
              onExecutorDeviceNameSave={handleSaveExecutorDeviceName}
              executorWorkspacePlaceholder={runtimeInfo?.device?.workspace_root || "例如 D:\\Projects"}
              onRuntimeStart={handleRuntimeStart}
              onRuntimeRestart={handleRuntimeRestart}
              onRuntimeStop={handleRuntimeStop}
              onRefreshRuntimeInfo={refreshRuntimeInfo}
              runtimeCtlLoading={runtimeCtlLoading}
              runtimeInfoRefreshing={runtimeInfoRefreshing}
              runtimeControlError={runtimeControlError}
              session={session}
              onLogout={handleLogout}
            />
          ) : null}
        </div>
      </div>
      <WelcomeDialog
        open={welcomeDialogOpen}
        onClose={() => setWelcomeDialogOpen(false)}
        kind={welcomeDialogKind}
        prevVersion={welcomeDialogPrevVersion}
        displayVersion={welcomeDialogDisplayVersion}
        appVersion={appVersion}
        fromDoubleClick={welcomeDialogFromDoubleClick}
        changelogByVersion={changelogByVersion}
      />
      <EncryptionReloginOverlay
        session={session}
        onLogout={handleLogout}
        onVisibleChange={setEncryptionReloginVisible}
      />
      <PortForwardDialogHost
        visible={true}
        fallbackOnly={true}
        session={session}
        roots={[]}
        localDeviceId={runtimeInfo?.device?.device_id || session?.device_id || ""}
      />
      {/* 档 B 对话访问授权 / 批量标题解密授权卡：已改真挂起 + 对话流内嵌（在 ChatConversationPanel
          消息流尾部渲染），不再挂 App 顶层全屏弹窗。 */}
    </div>
    </TopBarWidgetsProvider>
    </LocalDictationProvider>
    </RemoteMicProvider>
  );
}

const floatBallRoute = (() => {
  try {
    const raw = String(window.location.hash || "").replace(/^#/, "");
    if (raw === "float-ball" || raw === "/float-ball") return "ball";
    if (raw === "float-ball-quick" || raw === "/float-ball-quick") return "quick";
    if (raw === "cobrowser-chrome" || raw === "/cobrowser-chrome") return "cobrowser-chrome";
    if (raw === "cobrowser-device" || raw === "/cobrowser-device") return "cobrowser-device";
    if (raw === "aux-workspace" || raw === "/aux-workspace") return "aux-workspace";
    return null;
  } catch (_e) {
    return null;
  }
})();

const initialMotionApi =
  typeof window !== "undefined" ? (window.flopsCore || window.flopsAuxWindow || null) : null;
const bootMotionRuntime =
  typeof window !== "undefined"
    ? installDesktopMotionRuntime(window, readInitialMotionMode(initialMotionApi))
    : null;
if (initialMotionApi && typeof initialMotionApi.onMotionPreferenceChanged === "function") {
  initialMotionApi.onMotionPreferenceChanged((payload) => {
    if (!payload || typeof payload.motionPreference !== "string") return;
    bootMotionRuntime?.applyRemoteMode(payload.motionPreference, { seq: payload.seq });
  });
}

const root = createRoot(document.getElementById("root"));
if (floatBallRoute === "ball") {
  root.render(<FloatBallOverlay />);
} else if (floatBallRoute === "quick") {
  root.render(<FloatBallQuickChatOverlay />);
} else if (floatBallRoute === "cobrowser-device") {
  // 内建浏览器「设备模拟工具条」：同样是独立 WebContentsView，常驻在设备画面上方那一条。
  // 见 components/CobrowserDeviceBar.jsx 与 main/browserView.js 的 deviceBarView。
  root.render(<CobrowserDeviceBar />);
} else if (floatBallRoute === "cobrowser-chrome") {
  // 内建浏览器「chrome view」：独立 WebContentsView，只挂浏览器自有 UI（⋮ 菜单 / 设置弹窗），
  // 不加载整个 <App/>。见 components/CobrowserChromeRoot.jsx 与 main/browserView.js 的 chromeView。
  root.render(<CobrowserChromeRoot />);
} else if (floatBallRoute === "aux-workspace") {
  // 独立辅助窗口（VS Code 式）：同样安装下载拦截安全网（与主窗一致走主进程原生下载），
  // 共用 app.css / cowriter-desktop.css / CobrowserChromeShared，按需懒加载协同宿主。
  installDownloadInterceptor();
  root.render(
    <AuxWorkspaceWindowRoot
      loadMultiKindHosts={() => import("./components/AuxMultiKindHosts.jsx")}
    />,
  );
} else {
  // Desktop 安全网：把残余的 `<a download>` 下载改走主进程（原生保存 + 关窗不中断）。
  installDownloadInterceptor();
  void startDesktopNetwork().catch(error => console.error("Desktop network setup failed", error))
    .finally(() => root.render(<App />));
}
