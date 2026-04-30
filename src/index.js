import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { mergeDocumentBlocks } from "./utils/messageTransform.js";
import { saveDocumentToFlowdoc } from "./lib/flowdocApi.js";
import { withTimeout, streamChatMessage } from "./lib/streamChat.js";
import {
  DEFAULT_SERVER_URL,
  LAST_LAUNCHED_VERSION_KEY,
  RUNTIME_INFO_POLL_INTERVAL_MS,
} from "./constants.js";
import { normalizeUsageCurrencyMode } from "./constants/pricingDisplay.js";
import { compareVersions } from "./utils/version.js";
import {
  mergeToolResultChunk,
  mergeFinalToolResultPreserveAttachmentTransfer,
} from "./flops-chat-ui/utils/toolResultPatch.js";
import { mergeToolBlockResultForSafetyEvent } from "./lib/mergeToolBlockResultForSafetyEvent.js";
import LoginForm from "./components/LoginForm.jsx";
import FloatBallOverlay from "./components/FloatBallOverlay.jsx";
import FloatBallQuickChatOverlay from "./components/FloatBallQuickChatOverlay.jsx";
import WelcomeDialog from "./components/WelcomeDialog.jsx";
import SettingsTab from "./components/SettingsTab.jsx";
import ChatTab from "./components/ChatTab.jsx";
import "./app.css";
import "./flops-chat-ui/chat-ui.css";
import "./cowriter-desktop.css";
import "./theme-desktop.css";
import changelogData from "./changelog.json";
import { formatAgentDisplayLabel } from "./utils/agentDisplay.js";
import { setFlowdocRemoteBase } from "./apis/file_to_url.js";
import {
  useChatImageAttachments,
  getReadyAttachmentsForSend,
  buildChatOutboundMessage,
} from "./utils/chatImageAttachments.js";
import { useComposerRefs } from "./utils/useComposerRefs.js";
import { authStorage, initSync } from "./userSystem/index.js";
import loginErrorMessage from "./utils/loginErrorMessage.js";

// 与 FlopsWeb 一致：供 flowdoc-editor-core 内 requestUserInfo / peekUserInfo
initSync({
  apiBase: "/api",
  storagePrefix: "flops",
  storageUserIdKey: "flops_userId",
  storageTokenKey: "flops_accessToken",
});

/** 桌面 session 与用户系统 localStorage（EditProfile / 会话 API）共用同一套 token */
function syncAuthStorageFromSession(sess) {
  const uid =
    sess &&
    (typeof sess.user_id === "string"
      ? sess.user_id.trim()
      : sess.user_id != null
        ? String(sess.user_id).trim()
        : "");
  const tok = sess && String(sess.access_token ?? "").trim();
  if (uid && tok) authStorage.set(uid, tok);
  else authStorage.clear();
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
  const raw = Array.isArray(res?.allowlist_provider_keys)
    ? res.allowlist_provider_keys
    : Array.isArray(res?.allowlist_provider_labels)
      ? res.allowlist_provider_labels
      : null;
  if (raw == null) {
    return normalizeAllowlistProviderKeys([], cat);
  }
  return normalizeAllowlistProviderKeys(raw, cat);
}

function App() {
  const coreApi = window.flopsCore;
  const [activeTab, setActiveTab] = useState("chat");
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState(null);
  const [conversationId, setConversationId] = useState("");
  const [messageInput, setMessageInput] = useState("");
  /**
   * 顶层 composer refs：与 ChatTab 欢迎页 + AppStreamMirror 共享同一份；
   * ChatConversationPanel 各自一个 hook 实例，与本份独立。
   * 不传 getTextareaEl：欢迎/镜像窗口很短，refs 插入到末尾即可。
   */
  const composerRefs = useComposerRefs({ setTextValue: setMessageInput });
  const [messages, setMessages] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [currentAssistantBlocks, setCurrentAssistantBlocks] = useState([]);
  const [streamStatus, setStreamStatus] = useState("");
  const [runtimeInfo, setRuntimeInfo] = useState(null);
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
  const [availableModels, setAvailableModels] = useState({});
  const [modelPriceReference, setModelPriceReference] = useState({});
  const [selectedModel, setSelectedModel] = useState("");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [agentIds, setAgentIds] = useState([]);
  const [draftAgentId, setDraftAgentId] = useState("");
  const [draftAgentProfile, setDraftAgentProfile] = useState({ display_name: "", call_name: "" });
  const [showModelPriceInDropdown, setShowModelPriceInDropdown] = useState(true);
  const [submittingSafetyReviewId, setSubmittingSafetyReviewId] = useState("");
  /** 空欢迎页首条发送后、tab 已出现但本轮流式仍由 App 状态驱动时，由 ChatTab 镜像展示 */
  const [streamingFromEmptyLayout, setStreamingFromEmptyLayout] = useState(false);
  /** 工具卡片展示状态：key -> 'collapsed' | 'preview' | 'full'（仅首条流式镜像路径使用） */
  const [toolCardViewMode, setToolCardViewMode] = useState({});
  /** 当底部展开行滚出视口时，在可见区底部显示粘性折叠按钮：key -> true */
  const [stickyExpandVisibleByKey, setStickyExpandVisibleByKey] = useState({});
  /** 本次窗口内已打开的对话（tab 行）；会持久化，下次启动后首次出现新 tab 时合并到右侧 */
  const [conversationList, setConversationList] = useState([]);
  /**
   * B1：欢迎面板是 ChatTab 始终挂载的 ChatConversationPanel 实例（panelId 由 "" 适配为新 cid）。
   * - 没适配 cid 时（=""）：欢迎面板还在原生 welcome chrome；conversationList 可为空也可为非空（用户开了别的 tab）
   * - 适配 cid 后：欢迎面板的 panelId 变成 cid；conversationList[0].id === welcomeAdoptedCid，被 ChatTab 在 panel map 里跳过
   * - 用户关闭这个 cid：bump welcomeSlotInstance 让欢迎面板换 key 重挂载（清干净 React state）
   */
  const [welcomeAdoptedCid, setWelcomeAdoptedCid] = useState("");
  const [welcomeSlotInstance, setWelcomeSlotInstance] = useState(0);
  /** 各已挂载 Panel 是否正在流式回答（tab 右侧 loading，关闭 tab 时随列表修剪） */
  const [panelStreamingById, setPanelStreamingById] = useState({});
  /** 历史对话下拉的完整列表（打开下拉时从服务端拉取） */
  const [historyList, setHistoryList] = useState([]);
  /** 上次持久化的「已打开」对话（打开历史时从主进程读取，用于显示灰色 is-open） */
  const [persistedOpenConversations, setPersistedOpenConversations] = useState([]);
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  /** 聊天区 header tab 右键菜单：{ id, x, y } 或 null */
  const [tabContextMenu, setTabContextMenu] = useState(null);
  /** 设置页：模型 allowlist 全量数据（all_models, allowlist_ids, model_price_reference） */
  const [modelConfigForSettings, setModelConfigForSettings] = useState(null);
  /** 设置页：当前勾选的模型 ID 列表（本地编辑态） */
  const [allowlistSelectedIds, setAllowlistSelectedIds] = useState([]);
  const [allowlistProviderKeys, setAllowlistProviderKeys] = useState(() => []);
  const [allowlistSaveError, setAllowlistSaveError] = useState("");
  const [allowlistProvidersExpanded, setAllowlistProvidersExpanded] = useState(() => ({}));
  const [activeSettingsSection, setActiveSettingsSection] = useState("general");
  const [settingsAgentsTargetAgentId, setSettingsAgentsTargetAgentId] = useState("");
  const [settingsAgentsFocusToken, setSettingsAgentsFocusToken] = useState(0);
  const [showTokenUsageInChat, setShowTokenUsageInChat] = useState(true);
  const [usageCurrencyDisplay, setUsageCurrencyDisplay] = useState(() => normalizeUsageCurrencyMode());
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
  const [updateStatus, setUpdateStatus] = useState("idle"); // idle | checking | available | downloading | downloaded | error
  const [updateNewVersion, setUpdateNewVersion] = useState("");
  const [updateProgress, setUpdateProgress] = useState(0);
  const [updateError, setUpdateError] = useState("");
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
      setActiveTab(next);
    },
    [activeTab],
  );

  /** 展开更新说明的版本号，null 表示都折叠 */
  const [expandedChangelogVersion, setExpandedChangelogVersion] = useState(null);
  /** 欢迎弹窗：检测到版本变化（升级/降级）时展示；或从历史版本双击更新说明打开 */
  const [welcomeDialogOpen, setWelcomeDialogOpen] = useState(false);
  const [welcomeDialogKind, setWelcomeDialogKind] = useState("upgrade"); // 'upgrade' | 'downgrade'
  const [welcomeDialogPrevVersion, setWelcomeDialogPrevVersion] = useState("");
  const [welcomeDialogDisplayVersion, setWelcomeDialogDisplayVersion] = useState(""); // 弹窗中展示的版本（changelog）
  const [welcomeDialogFromDoubleClick, setWelcomeDialogFromDoubleClick] = useState(false);
  /** Windows frameless：主进程最大化状态（用于标题栏「还原」图标） */
  const [winCaptionMaximized, setWinCaptionMaximized] = useState(false);
  const currentStreamAbortRef = useRef(null);
  const manualStopRef = useRef(false);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const hasMergedPersistedOpenRef = useRef(false);
  const chatBottomRef = useRef(null);
  const fileCardScrollRefs = useRef({});
  /** 默认工作区防抖保存：用 ref 存最新输入，避免闭包拿到旧值 */
  const executorWorkspaceRootRef = useRef("");
  const executorConfigStateRef = useRef(null);
  const executorConfigSaveLoadingRef = useRef(false);
  const executorSaveDebounceRef = useRef(null);
  const conversationListRef = useRef(conversationList);
  const conversationIdRef = useRef(conversationId);
  const streamingFromEmptyLayoutRef = useRef(streamingFromEmptyLayout);

  const getServerBaseUrlForUpload = useCallback(
    () =>
      String(session?.server_base_url || "")
        .trim()
        .replace(/\/$/, ""),
    [session],
  );

  const getUploadHeaders = useCallback(() => {
    const tok = String(session?.access_token || "").trim();
    const dev = String(session?.device_id || "").trim();
    const h = {};
    if (tok) h.Authorization = `Bearer ${tok}`;
    if (dev) h["X-Flops-Device-Id"] = dev;
    return h;
  }, [session]);

  const {
    pendingAttachments,
    attachmentInputRef,
    handleAttachmentSelected,
    handleRemoveAttachment,
    clearPendingAttachments,
  } = useChatImageAttachments({
    getServerBaseUrl: getServerBaseUrlForUpload,
    getUploadHeaders,
  });

  useEffect(() => {
    setFlowdocRemoteBase(session?.server_base_url || "");
  }, [session?.server_base_url]);

  const canSend = useMemo(() => {
    if (!session || loading) return false;
    const text = messageInput.trim();
    const hasReady = pendingAttachments.some((a) => a.status === "ready" && a.cosUrl);
    const hasComposerRefs = composerRefs.pendingRefs.length > 0;
    if (pendingAttachments.some((a) => a.status === "uploading" || a.status === "error")) return false;
    return Boolean(text || hasReady || hasComposerRefs);
  }, [session, messageInput, loading, pendingAttachments, composerRefs.pendingRefs.length]);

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
    if (!streamingFromEmptyLayout) return;
    chatBottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [streamingFromEmptyLayout, loading, streamingText, currentAssistantBlocks, messages.length]);

  useEffect(() => {
    if (!streamingFromEmptyLayout) return;
    const merged = mergeDocumentBlocks(currentAssistantBlocks);
    merged.forEach((block, idx) => {
      if (block.type !== "tool") return;
      if (block.tool_name !== "local_edit_file" && block.tool_name !== "local_write_file") return;
      if (block.status !== "pending" && block.status !== "running") return;
      const el = fileCardScrollRefs.current[`stream-tool-${idx}`];
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [streamingFromEmptyLayout, currentAssistantBlocks]);

  useEffect(() => {
    if (!streamingFromEmptyLayout) return;
    const els = document.querySelectorAll(".tool-card-expand-row[data-card-key]");
    if (els.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setStickyExpandVisibleByKey((prev) => {
          const next = { ...prev };
          entries.forEach((entry) => {
            const k = entry.target.dataset.cardKey;
            if (k != null) next[k] = !entry.isIntersecting;
          });
          return next;
        });
      },
      { root: null, rootMargin: "0px", threshold: 0 },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [streamingFromEmptyLayout, messages, currentAssistantBlocks, toolCardViewMode]);

  useEffect(() => {
    conversationListRef.current = conversationList;
    conversationIdRef.current = conversationId;
    streamingFromEmptyLayoutRef.current = streamingFromEmptyLayout;
  }, [conversationList, conversationId, streamingFromEmptyLayout]);

  useEffect(() => {
    const ids = new Set(conversationList.map((c) => c.id));
    setPanelStreamingById((prev) => {
      let changed = false;
      const next = {};
      for (const [k, v] of Object.entries(prev)) {
        if (ids.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [conversationList]);

  const onPanelStreamingChange = useCallback((id, streaming) => {
    if (!id) return;
    setPanelStreamingById((prev) => {
      if (streaming) {
        if (prev[id] === true) return prev;
        return { ...prev, [id]: true };
      }
      if (!(id in prev)) return prev;
      const { [id]: _removed, ...rest } = prev;
      return rest;
    });
  }, []);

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

  const selectedModelLabel = useMemo(() => {
    const matched = effectiveModelOptions.find((item) => item.value === selectedModel);
    if (matched) {
      return matched.label;
    }
    return selectedModel || fallbackModelName;
  }, [effectiveModelOptions, selectedModel, fallbackModelName]);

  const runtimeUp = useMemo(() => {
    if (!runtimeInfo) {
      return false;
    }
    if (typeof runtimeInfo.runtime_up === "boolean") {
      return runtimeInfo.runtime_up;
    }
    // Backward compatibility: older runtime info payloads may only expose `ok`.
    if (typeof runtimeInfo.ok === "boolean") {
      return runtimeInfo.ok;
    }
    return false;
  }, [runtimeInfo]);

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
      if (historyDropdownRef.current && !historyDropdownRef.current.contains(event.target)) {
        setHistoryDropdownOpen(false);
      }
      if (tabContextMenuRef.current && !tabContextMenuRef.current.contains(event.target)) {
        setTabContextMenu(null);
      }
    }
    document.addEventListener("mousedown", handleDocumentPointerDown);
    return () => {
      document.removeEventListener("mousedown", handleDocumentPointerDown);
    };
  }, []);

  useEffect(() => {
    if (!session || !coreApi || typeof coreApi.getModelConfig !== "function") {
      setAvailableModels({});
      setSelectedModel("");
      setModelMenuOpen(false);
      return;
    }

    coreApi
      .getModelConfig()
      .then((res) => {
        const rawMap = res?.available_models;
        const normalizedMap =
          rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
            ? Object.fromEntries(
                Object.entries(rawMap)
                  .filter(([label, modelId]) => typeof label === "string" && typeof modelId === "string")
                  .map(([label, modelId]) => [label.trim(), modelId.trim()])
                  .filter(([label, modelId]) => label && modelId),
              )
            : {};
        const firstModel = Object.values(normalizedMap)[0] || fallbackModelName;
        setAvailableModels(normalizedMap);
        setModelPriceReference(res?.model_price_reference && typeof res.model_price_reference === "object" ? res.model_price_reference : {});
        setSelectedModel(
          (typeof res?.selected_model === "string" && res.selected_model.trim()) ||
            firstModel,
        );
        setAllowlistProviderKeys(providerKeysFromConfigResponse(res));
      })
      .catch((e) => setError(e.message || String(e)));
  }, [session, coreApi, fallbackModelName]);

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

  useEffect(() => {
    if (!session || !coreApi || typeof coreApi.getLayoutPreferences !== "function") return;
    coreApi
      .getLayoutPreferences()
      .then((res) => {
        const p = res?.preferences;
        if (!p || typeof p !== "object") return;
        if (typeof p.show_token_usage_in_chat === "boolean") {
          setShowTokenUsageInChat(p.show_token_usage_in_chat);
        }
        if (p.usage_currency_display != null) {
          setUsageCurrencyDisplay(normalizeUsageCurrencyMode(p.usage_currency_display));
        }
      })
      .catch(() => {});
  }, [session, coreApi]);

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
    coreApi
      .getModelConfig()
      .then((res) => {
        const allModels = res?.all_models && typeof res.all_models === "object" ? res.all_models : {};
        const ids = Array.isArray(res?.allowlist_ids) ? res.allowlist_ids : [];
        const prov = providerKeysFromConfigResponse(res);
        setAllowlistProviderKeys(prov);
        setModelConfigForSettings({
          all_models: allModels,
          allowlist_ids: ids,
          allowlist_provider_keys: prov,
          allowlist_provider_catalog: Array.isArray(res?.allowlist_provider_catalog)
            ? res.allowlist_provider_catalog
            : [],
          model_price_reference: res?.model_price_reference || {},
        });
        setAllowlistSelectedIds(ids);
      })
      .catch((e) => {
        setModelConfigForSettings(null);
        setAllowlistSelectedIds([]);
        setAllowlistSaveError(e?.message || String(e));
      });
  }, [activeTab, session, coreApi]);

  /** 仅在下拉打开时拉取，用于「历史对话」下拉列表，不参与 tab 行 */
  async function loadHistoryList() {
    if (!coreApi || typeof coreApi.listConversations !== "function" || !session) return;
    try {
      const res = await coreApi.listConversations();
      const list = res?.conversations && Array.isArray(res.conversations) ? res.conversations : [];
      setHistoryList(
        list.map((c) => ({
          id: c.id,
          title: c.title || "新对话",
          updated_at: c.updated_at,
        })),
      );
      /** 服务端列表为权威：已打开 tab 中已被删除的对话从 tab 行移除（持久化由 setOpenConversations effect 跟进） */
      const serverIds = new Set(list.map((c) => c.id).filter(Boolean));
      const prevTabs = conversationListRef.current;
      const protectId =
        streamingFromEmptyLayoutRef.current && conversationIdRef.current
          ? conversationIdRef.current
          : null;
      const nextTabs = prevTabs.filter((c) => c && c.id && (serverIds.has(c.id) || c.id === protectId));
      if (nextTabs.length !== prevTabs.length) {
        setConversationList(nextTabs);
        const cur = conversationIdRef.current;
        if (cur && !nextTabs.some((t) => t.id === cur)) {
          const fallback = nextTabs[0]?.id ?? "";
          setConversationId(fallback);
          if (nextTabs.length === 0) {
            setStreamingFromEmptyLayout(false);
            setMessages([]);
            setStreamingText("");
            setCurrentAssistantBlocks([]);
            setStreamStatus("");
          }
        }
      }
    } catch (_e) {
      setHistoryList([]);
    }
  }

  /** 从服务器删除对话（对话对象及全部记录），并刷新历史与已打开列表 */
  async function handleDeleteConversation(id) {
    if (!id || !coreApi || typeof coreApi.deleteConversation !== "function") return;
    try {
      await coreApi.deleteConversation(id);
      setHistoryList((prev) => prev.filter((c) => c.id !== id));
      setConversationList((prev) => prev.filter((c) => c.id !== id));
      /* B1: 删除欢迎面板适配的 cid → 重置欢迎槽位（与 closeConversationTab 一致） */
      setWelcomeAdoptedCid((adopted) => {
        if (adopted && adopted === id) {
          setWelcomeSlotInstance((v) => v + 1);
          return "";
        }
        return adopted;
      });
      if (conversationId === id) {
        const remaining = conversationList.filter((c) => c.id !== id);
        if (remaining.length > 0) {
          selectConversation(remaining[0].id);
        } else {
          setConversationId("");
          setStreamingFromEmptyLayout(false);
          setMessages([]);
          setStreamingText("");
          setCurrentAssistantBlocks([]);
          setStreamStatus("");
        }
      }
    } catch (e) {
      setError(e.message || String(e));
    }
  }

  useEffect(() => {
    if (historyDropdownOpen && session) {
      loadHistoryList();
      if (coreApi && typeof coreApi.getOpenConversations === "function") {
        coreApi.getOpenConversations().then(setPersistedOpenConversations).catch(() => setPersistedOpenConversations([]));
      } else {
        setPersistedOpenConversations([]);
      }
    }
  }, [historyDropdownOpen]);

  /** 持久化已打开对话列表到主进程 userData（关窗口后下次可合并到新 tab 右侧） */
  useEffect(() => {
    if (!session || conversationList.length === 0 || !coreApi || typeof coreApi.setOpenConversations !== "function")
      return;
    if (conversationList.length === 1 && !hasMergedPersistedOpenRef.current) return;
    coreApi.setOpenConversations(conversationList).catch(() => {});
  }, [session, conversationList, coreApi]);

  /** 首次出现「本窗口内的新 tab」后，把上次持久化的已打开对话合并到当前列表右侧 */
  useEffect(() => {
    if (conversationList.length < 1 || hasMergedPersistedOpenRef.current) return;
    hasMergedPersistedOpenRef.current = true;
    if (!coreApi || typeof coreApi.getOpenConversations !== "function") return;
    coreApi
      .getOpenConversations()
      .then((stored) => {
        if (!Array.isArray(stored) || stored.length === 0) return;
        setConversationList((prev) => {
          const ids = new Set(prev.map((c) => c.id));
          const toAppend = stored.filter((p) => p && p.id && !ids.has(p.id));
          if (toAppend.length === 0) return prev;
          return [...prev, ...toAppend];
        });
      })
      .catch(() => {});
  }, [conversationList.length, coreApi]);

  function selectConversation(id) {
    if (!id) return;
    setHistoryDropdownOpen(false);
    setConversationId(id);
  }

  /** 从历史或外部打开：保证在已打开列表中并选中（各 Panel 自行 getConversation） */
  function openOrSelectConversation(id, seed = null) {
    if (!id) return;
    setHistoryDropdownOpen(false);
    setConversationId(id);
    setConversationList((prev) => {
      if (prev.some((c) => c.id === id)) return prev;
      const title = seed?.title || "新对话";
      const updated_at = seed?.updated_at || "";
      return [{ id, title, updated_at }, ...prev];
    });
  }

  const updateConversationMeta = useCallback((id, patch) => {
    setConversationList((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }, []);

  const closeConversationTab = useCallback((id) => {
    if (!id) return;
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
      setStreamingFromEmptyLayout(false);
      setMessages([]);
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
      return "";
    });
  }, []);

  /**
   * B1：欢迎面板首条消息发出后 server 回了 cid，由欢迎面板（panelId="" 模式）通过 onConversationCreated 上拋。
   * 这里做 conversationList 头插 + 选中 + 标记 welcomeAdoptedCid（让 ChatTab 在 panel map 里跳过该 cid，仍由欢迎槽位渲染）。
   * 不再走 App 顶层 handleSendMessage 的「先 setStreamingFromEmptyLayout(true)、再首事件 setConversationId」那条老路径。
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
        {
          id,
          title: "新对话",
          updated_at: new Date().toISOString(),
          ...(boundAgentId ? { bound_agent_id: boundAgentId } : {}),
        },
        ...prev,
      ];
    });
  }, []);

  useEffect(() => {
    if (!coreApi || typeof coreApi.session !== "function") {
      setError("Core bridge is not available. Please restart Electron app.");
      return;
    }
    coreApi
      .session()
      .then((res) => {
        if (res && res.session) {
          setSession(res.session);
          setUserId(res.session.user_id || "");
          syncAuthStorageFromSession(res.session);
        } else {
          authStorage.clear();
        }
      })
      .catch((e) => setError(e.message || String(e)));

    if (typeof coreApi.runtimeInfo === "function") {
      coreApi
        .runtimeInfo()
        .then((res) => setRuntimeInfo(res))
        .catch((e) => setError(e.message || String(e)));
      const timer = setInterval(() => {
        coreApi.runtimeInfo().then((res) => setRuntimeInfo(res)).catch(() => {});
      }, RUNTIME_INFO_POLL_INTERVAL_MS);
      return () => clearInterval(timer);
    }
    return undefined;
  }, [coreApi]);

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
      const last = (typeof localStorage !== "undefined" && localStorage.getItem(LAST_LAUNCHED_VERSION_KEY)) || "";
      if (last !== appVersion) {
        const cmp = last ? compareVersions(last, appVersion) : -1; // 无上次记录视为「首次」，按升级展示欢迎 + changelog
        setWelcomeDialogPrevVersion(last || "");
        setWelcomeDialogKind(cmp > 0 ? "downgrade" : "upgrade");
        setWelcomeDialogDisplayVersion(appVersion);
        setWelcomeDialogFromDoubleClick(false);
        setWelcomeDialogOpen(true);
      }
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LAST_LAUNCHED_VERSION_KEY, appVersion);
      }
    } catch (_e) {
      /* ignore */
    }
  }, [appVersion]);

  useEffect(() => {
    if (!coreApi?.onUpdateAvailable || typeof coreApi.onUpdateAvailable !== "function") return;
    const unAvail = coreApi.onUpdateAvailable((data) => {
      setUpdateNewVersion(data?.version || "");
      setUpdateStatus("available");
      setUpdateError("");
    });
    const unNotAvail = coreApi.onUpdateNotAvailable(() => {
      setUpdateStatus("up-to-date");
      setUpdateNewVersion("");
      setUpdateError("");
    });
    const unProgress = coreApi.onUpdateDownloadProgress((data) => {
      setUpdateStatus("downloading");
      const p = data?.percent ?? 0;
      setUpdateProgress(typeof p === "number" ? p : 0);
    });
    const unDownloaded = coreApi.onUpdateDownloaded(() => {
      setUpdateStatus("downloaded");
      setUpdateProgress(100);
    });
    const unError = coreApi.onUpdateError((data) => {
      setUpdateStatus("error");
      setUpdateError(data?.message || "检查更新失败");
    });
    return () => {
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
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.login !== "function") {
        throw new Error("Core bridge is not available");
      }
      const result = await coreApi.login({
        user_id: userId.trim(),
        password,
        server_base_url: DEFAULT_SERVER_URL,
        device_name: "FlopsDesktopGUI",
      });
      setSession(result.session);
      syncAuthStorageFromSession(result.session);
      setPassword("");
      setMessages([]);
      setConversationId("");
      setStreamingFromEmptyLayout(false);
      if (typeof coreApi.runtimeInfo === "function") {
        const info = await coreApi.runtimeInfo();
        setRuntimeInfo(info);
      }
    } catch (e) {
      setError(loginErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleStartConversation() {
    setError("");
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.startConversation !== "function") {
        throw new Error("Core bridge is not available");
      }
      const result = await coreApi.startConversation();
      const newId = result?.conversation?.id;
      if (newId) {
        setConversationId(newId);
        setMessages([]);
        setConversationList((prev) => {
          if (prev.some((c) => c.id === newId)) return prev;
          return [{ id: newId, title: "新对话", updated_at: new Date().toISOString() }, ...prev];
        });
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleSendMessage(event) {
    event.preventDefault();
    if (conversationList.length > 0 && !streamingFromEmptyLayout) {
      return;
    }
    if (!canSend) {
      return;
    }
    const textPart = messageInput.trim();
    const filesSnapshot = [...pendingAttachments];
    const readyItems = getReadyAttachmentsForSend(filesSnapshot);
    const hasReadyAttachments = readyItems.length > 0;
    const hasComposerRefs = composerRefs.pendingRefs.length > 0;

    if (!textPart && !hasReadyAttachments && !hasComposerRefs) return;
    if (filesSnapshot.some((a) => a.status === "uploading")) {
      window.alert("附件仍在上传，请稍候再发送");
      return;
    }
    if (filesSnapshot.some((a) => a.status === "error")) {
      window.alert("有附件上传失败，请移除后再发送");
      return;
    }
    if (filesSnapshot.length > 0 && !hasReadyAttachments) {
      window.alert("请等待附件上传完成");
      return;
    }

    const userMessage = buildChatOutboundMessage(textPart, readyItems);
    const refsSnapshot = composerRefs.snapshot(textPart);

    if (conversationList.length === 0) {
      setStreamingFromEmptyLayout(true);
    }
    setMessageInput("");
    clearPendingAttachments();
    composerRefs.clear();
    setError("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");
    {
      const optimisticMeta = { timestamp: new Date().toISOString() };
      if (refsSnapshot.length > 0) optimisticMeta.flops_refs = refsSnapshot;
      setMessages((prev) => [
        ...prev,
        { role: "user", content: userMessage, metadata: optimisticMeta },
      ]);
    }

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      let finalText = "";
      let streamDone = false;
      let localAssistantBlocks = [];
      let saveDocDebounceTimer = null;
      let stopDocSavePromise = null;

      const syncBlocks = () => {
        setCurrentAssistantBlocks([...localAssistantBlocks]);
        finalText = localAssistantBlocks
          .filter((b) => b.type === "text")
          .map((b) => b.content)
          .join("");
        setStreamingText(finalText);
        // 流式阶段：有 document_block 且 in_progress 时，debounced 同步到 FlowDoc
        const merged = mergeDocumentBlocks(localAssistantBlocks);
        const docBlock = merged.find((b) => b.type === "document_block" && b.in_progress && b.doc_id);
        if (docBlock && docBlock.content !== undefined && coreApi?.runtimeBaseUrl) {
          if (saveDocDebounceTimer) clearTimeout(saveDocDebounceTimer);
          saveDocDebounceTimer = setTimeout(() => {
            saveDocDebounceTimer = null;
            saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docBlock.doc_id, docBlock.content).catch((err) =>
              console.warn("[FlowDoc] 流式同步失败:", err),
            );
          }, 600);
        }
      };

      const appendTextChunk = (chunk) => {
        if (!chunk) {
          return;
        }
        const last = localAssistantBlocks[localAssistantBlocks.length - 1];
        if (last && last.type === "text") {
          last.content += chunk;
        } else {
          localAssistantBlocks = [...localAssistantBlocks, { type: "text", content: chunk }];
        }
        syncBlocks();
      };

      const upsertToolBlock = (toolName, patch) => {
        const normalizedName = String(toolName || "unknown_tool");
        let updated = false;
        localAssistantBlocks = localAssistantBlocks.map((item) => {
          if (
            !updated &&
            item.type === "tool" &&
            item.tool_name === normalizedName &&
            item.status !== "completed"
          ) {
            updated = true;
            const mergedPatch = { ...patch };
            if (patch.status === "completed" && patch.result !== undefined) {
              mergedPatch.result = mergeFinalToolResultPreserveAttachmentTransfer(item.result, patch.result);
            }
            return { ...item, ...mergedPatch };
          }
          return item;
        });
        if (!updated) {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            {
              type: "tool",
              tool_name: normalizedName,
              status: patch.status || "running",
              arguments: patch.arguments ?? "",
              result: patch.result ?? null,
            },
          ];
        }
        syncBlocks();
      };

      const findLastToolBlockByIndex = (index) => {
        for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
          if (localAssistantBlocks[i].type === "tool" && localAssistantBlocks[i].index === index) return i;
        }
        return -1;
      };

      const upsertToolBlockByIndex = (idx, name, patch) => {
        const i = findLastToolBlockByIndex(idx);
        const existingCompleted = i >= 0 && localAssistantBlocks[i].status === "completed";
        if (i >= 0 && !existingCompleted) {
          localAssistantBlocks[i] = { ...localAssistantBlocks[i], ...patch };
        } else {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            { type: "tool", index: idx, tool_name: name || "", status: "pending", arguments: "", result: null, ...patch },
          ];
        }
        syncBlocks();
      };

      const boundAgentForSend = String(draftAgentId || "").trim();
      const boundProfileSnap = {
        display_name: typeof draftAgentProfile?.display_name === "string" ? draftAgentProfile.display_name : "",
        call_name: typeof draftAgentProfile?.call_name === "string" ? draftAgentProfile.call_name : "",
      };
      const streamPayload = {
        conversation_id: conversationId || undefined,
        message: userMessage,
      };
      if (refsSnapshot.length > 0) {
        streamPayload.flops_refs = refsSnapshot;
      }
      if (!String(conversationId || "").trim() && boundAgentForSend) {
        streamPayload.bound_agent_id = boundAgentForSend;
      }

      await withTimeout(
        streamChatMessage(
          coreApi.runtimeBaseUrl,
          streamPayload,
          (eventPayload) => {
            if (eventPayload.conversation_id && !conversationId) {
              const cid = eventPayload.conversation_id;
              setConversationId(cid);
              setConversationList((prev) => {
                if (prev.some((c) => c.id === cid)) return prev;
                return [
                  {
                    id: cid,
                    title: "新对话",
                    updated_at: new Date().toISOString(),
                    bound_agent_id: boundAgentForSend,
                    agent_profile: boundProfileSnap,
                  },
                  ...prev,
                ];
              });
            }
            if (eventPayload.type === "conversation_title" && typeof eventPayload.title === "string") {
              const cid = eventPayload.conversation_id || conversationId;
              if (cid) {
                setConversationList((prev) =>
                  prev.map((c) => (c.id === cid ? { ...c, title: eventPayload.title } : c)),
                );
              }
            }
            if (eventPayload.error) {
              throw new Error(eventPayload.error);
            }
            if (eventPayload.type === "thinking") {
              setStreamStatus("thinking");
            }
            if (eventPayload.type === "checking_tools") {
              setStreamStatus("checking_tools");
            }
            if (eventPayload.type === "tool_call_start") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", status: "pending", arguments: "", streaming_content: "" });
            }
            if (eventPayload.type === "tool_call_delta") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], arguments: (localAssistantBlocks[i].arguments || "") + (eventPayload.arguments_delta || "") };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_ready") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", arguments: eventPayload.arguments ?? "{}", status: "waiting" });
            }
            if (eventPayload.type === "tool_call_executing") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "running" };
                setStreamStatus("tool_running");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_done") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed" };
                setStreamStatus("tool_result");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_start") {
              setStreamStatus("tool_running");
              if (typeof eventPayload.index === "number") {
                upsertToolBlockByIndex(eventPayload.index, eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              } else {
                upsertToolBlock(eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              }
            }
            if (eventPayload.type === "tool_stream") {
              const chunk = typeof eventPayload.chunk === "string" ? eventPayload.chunk : "";
              if (chunk) {
                setCurrentAssistantBlocks((prev) => {
                  const list = [...prev];
                  const toolName = eventPayload.tool_name || "local_cursor_agent";
                  for (let i = list.length - 1; i >= 0; i--) {
                    if (list[i].type === "tool" && list[i].tool_name === toolName && list[i].status === "running") {
                      const cur = list[i].streaming_content || "";
                      let next;
                      if (chunk.startsWith(cur)) {
                        next = chunk;
                      } else if (cur.endsWith(chunk) || chunk === cur) {
                        next = cur;
                      } else {
                        next = cur + chunk;
                      }
                      list[i] = { ...list[i], streaming_content: next };
                      break;
                    }
                  }
                  return list;
                });
              }
            }
            if (eventPayload.type === "safety_confirmation_required") {
              setStreamStatus("awaiting_safety_confirmation");
              const toolName = eventPayload.tool_name || "";
              let updated = false;
              for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
                const item = localAssistantBlocks[i];
                if (item.type === "tool" && item.tool_name === toolName && item.status !== "completed") {
                  const merged = mergeToolBlockResultForSafetyEvent(item.result, eventPayload);
                  localAssistantBlocks[i] = {
                    ...item,
                    status: "awaiting_confirmation",
                    arguments: eventPayload.command || eventPayload.arguments || item.arguments,
                    review_id: eventPayload.review_id || "",
                    conversation_id: eventPayload.conversation_id || conversationId || "",
                    review: eventPayload.review || {},
                    command: eventPayload.command || "",
                    cwd: eventPayload.cwd || item.cwd || "",
                    ...(merged != null ? { result: merged } : {}),
                  };
                  updated = true;
                  break;
                }
              }
              if (!updated) {
                const merged = mergeToolBlockResultForSafetyEvent(null, eventPayload);
                localAssistantBlocks.push({
                  type: "tool",
                  tool_name: toolName,
                  status: "awaiting_confirmation",
                  arguments: eventPayload.command || eventPayload.arguments || "",
                  review_id: eventPayload.review_id || "",
                  conversation_id: eventPayload.conversation_id || conversationId || "",
                  review: eventPayload.review || {},
                  command: eventPayload.command || "",
                  cwd: eventPayload.cwd || "",
                  result: merged,
                });
              }
              syncBlocks();
            }
            if (eventPayload.type === "tool_result_chunk") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                const result = mergeToolResultChunk(localAssistantBlocks[i].result, eventPayload);
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], result };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_result") {
              setStreamStatus("tool_result");
              if (typeof eventPayload.index === "number") {
                const i = findLastToolBlockByIndex(eventPayload.index);
                if (i >= 0) {
                  const prevR = localAssistantBlocks[i].result;
                  localAssistantBlocks[i] = {
                    ...localAssistantBlocks[i],
                    status: "completed",
                    result: mergeFinalToolResultPreserveAttachmentTransfer(prevR, eventPayload.result),
                  };
                  syncBlocks();
                }
              } else {
                upsertToolBlock(eventPayload.tool_name, { status: "completed", result: eventPayload.result });
              }
              if (eventPayload.tool_name === "stop_doc_recording") {
                const docId = eventPayload.result?.doc_id;
                const startIdx = localAssistantBlocks.findIndex(
                  (b) => b.type === "tool" && b.tool_name === "start_doc_recording",
                );
                const textParts =
                  startIdx >= 0
                    ? localAssistantBlocks
                        .slice(startIdx + 1)
                        .filter((b) => b.type === "text")
                        .map((b) => b.content || "")
                    : [];
                const content = textParts.join("\n\n").trim();
                if (docId && coreApi?.runtimeBaseUrl) {
                  stopDocSavePromise = saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docId, content).catch((err) => {
                    console.warn("[FlowDoc] 文档落盘失败:", err);
                    return null;
                  });
                }
              }
            }
            if (typeof eventPayload.content === "string" && eventPayload.content.length > 0) {
              setStreamStatus("streaming_text");
              appendTextChunk(eventPayload.content);
            }
            if (eventPayload.done === true) {
              streamDone = true;
            }
          },
          abortController.signal,
        ),
        900000,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      if (stopDocSavePromise) {
        const snapshotId = await stopDocSavePromise;
        if (snapshotId != null) {
          localAssistantBlocks = localAssistantBlocks.map((item) => {
            if (item.type === "tool" && item.tool_name === "stop_doc_recording") {
              return { ...item, result: { ...(item.result || {}), snapshot_id: snapshotId } };
            }
            return item;
          });
        }
      }

      if (streamDone || finalText.trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (finalText && finalText.trim()) || "(empty response)",
            blocks: mergeDocumentBlocks(localAssistantBlocks),
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        // Stop 按钮触发的中断：由 stop handler 接管 UI 收尾。
      } else {
        const message = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        setError("");
        setMessages((prev) => [...prev, { role: "error", content: message }]);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      setStreamingFromEmptyLayout(false);
      setMessages([]);
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
      setLoading(false);
    }
  }

  /** 回退到第 (afterUserIndex+1) 条 user 消息处并重新生成该条 AI 回复；editedMessage 可选，先替换该条 user 正文 */
  async function handleRegenerate(afterUserIndex, editedMessage) {
    if (!conversationId || !coreApi?.runtimeBaseUrl || afterUserIndex == null) {
      return;
    }
    if (editedMessage === undefined && loading) return;
    if (editedMessage !== undefined && loading) {
      await handleStopCurrentRun();
    }
    setMessages((prev) => {
      let userCount = 0;
      let keepThroughIdx = -1;
      for (let i = 0; i < prev.length; i++) {
        if (prev[i].role === "user") {
          userCount++;
          if (userCount === afterUserIndex + 1) {
            keepThroughIdx = i;
            break;
          }
        }
      }
      if (keepThroughIdx < 0) return prev;
      const sliced = prev.slice(0, keepThroughIdx + 1);
      if (editedMessage === undefined) return sliced;
      return sliced.map((m, i) =>
        i === keepThroughIdx && m.role === "user" ? { ...m, content: editedMessage } : m,
      );
    });
    setError("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      let finalText = "";
      let streamDone = false;
      let localAssistantBlocks = [];
      let saveDocDebounceTimer = null;
      let stopDocSavePromise = null;

      const syncBlocks = () => {
        setCurrentAssistantBlocks([...localAssistantBlocks]);
        finalText = localAssistantBlocks
          .filter((b) => b.type === "text")
          .map((b) => b.content)
          .join("");
        setStreamingText(finalText);
        const merged = mergeDocumentBlocks(localAssistantBlocks);
        const docBlock = merged.find((b) => b.type === "document_block" && b.in_progress && b.doc_id);
        if (docBlock && docBlock.content !== undefined && coreApi?.runtimeBaseUrl) {
          if (saveDocDebounceTimer) clearTimeout(saveDocDebounceTimer);
          saveDocDebounceTimer = setTimeout(() => {
            saveDocDebounceTimer = null;
            saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docBlock.doc_id, docBlock.content).catch((err) =>
              console.warn("[FlowDoc] 流式同步失败:", err),
            );
          }, 600);
        }
      };

      const appendTextChunk = (chunk) => {
        if (!chunk) return;
        const last = localAssistantBlocks[localAssistantBlocks.length - 1];
        if (last && last.type === "text") {
          last.content += chunk;
        } else {
          localAssistantBlocks = [...localAssistantBlocks, { type: "text", content: chunk }];
        }
        syncBlocks();
      };

      const upsertToolBlock = (toolName, patch) => {
        const normalizedName = String(toolName || "unknown_tool");
        let updated = false;
        localAssistantBlocks = localAssistantBlocks.map((item) => {
          if (
            !updated &&
            item.type === "tool" &&
            item.tool_name === normalizedName &&
            item.status !== "completed"
          ) {
            updated = true;
            const mergedPatch = { ...patch };
            if (patch.status === "completed" && patch.result !== undefined) {
              mergedPatch.result = mergeFinalToolResultPreserveAttachmentTransfer(item.result, patch.result);
            }
            return { ...item, ...mergedPatch };
          }
          return item;
        });
        if (!updated) {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            {
              type: "tool",
              tool_name: normalizedName,
              status: patch.status || "running",
              arguments: patch.arguments ?? "",
              result: patch.result ?? null,
            },
          ];
        }
        syncBlocks();
      };

      const findLastToolBlockByIndex = (index) => {
        for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
          if (localAssistantBlocks[i].type === "tool" && localAssistantBlocks[i].index === index) return i;
        }
        return -1;
      };

      const upsertToolBlockByIndex = (idx, name, patch) => {
        const i = findLastToolBlockByIndex(idx);
        const existingCompleted = i >= 0 && localAssistantBlocks[i].status === "completed";
        if (i >= 0 && !existingCompleted) {
          localAssistantBlocks[i] = { ...localAssistantBlocks[i], ...patch };
        } else {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            { type: "tool", index: idx, tool_name: name || "", status: "pending", arguments: "", result: null, ...patch },
          ];
        }
        syncBlocks();
      };

      await withTimeout(
        streamChatMessage(
          coreApi.runtimeBaseUrl,
          {
            conversation_id: conversationId,
            regenerate: true,
            after_user_index: afterUserIndex,
            ...(editedMessage !== undefined ? { message: editedMessage } : {}),
          },
          (eventPayload) => {
            if (eventPayload.error) {
              throw new Error(eventPayload.error);
            }
            if (eventPayload.type === "thinking") {
              setStreamStatus("thinking");
            }
            if (eventPayload.type === "checking_tools") {
              setStreamStatus("checking_tools");
            }
            if (eventPayload.type === "tool_call_start") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", status: "pending", arguments: "", streaming_content: "" });
            }
            if (eventPayload.type === "tool_call_delta") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], arguments: (localAssistantBlocks[i].arguments || "") + (eventPayload.arguments_delta || "") };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_ready") {
              const idx = eventPayload.index ?? 0;
              upsertToolBlockByIndex(idx, eventPayload.name, { tool_name: eventPayload.name || "", arguments: eventPayload.arguments ?? "{}", status: "waiting" });
            }
            if (eventPayload.type === "tool_call_executing") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "running" };
                setStreamStatus("tool_running");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_call_done") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], status: "completed" };
                setStreamStatus("tool_result");
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_start") {
              setStreamStatus("tool_running");
              if (typeof eventPayload.index === "number") {
                upsertToolBlockByIndex(eventPayload.index, eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              } else {
                upsertToolBlock(eventPayload.tool_name, {
                  status: "running",
                  arguments: eventPayload.arguments ?? "",
                  streaming_content: "",
                });
              }
            }
            if (eventPayload.type === "tool_stream") {
              const chunk = typeof eventPayload.chunk === "string" ? eventPayload.chunk : "";
              if (chunk) {
                setCurrentAssistantBlocks((prev) => {
                  const list = [...prev];
                  const toolName = eventPayload.tool_name || "local_cursor_agent";
                  for (let i = list.length - 1; i >= 0; i--) {
                    if (list[i].type === "tool" && list[i].tool_name === toolName && list[i].status === "running") {
                      const cur = list[i].streaming_content || "";
                      const next = chunk.startsWith(cur) ? chunk : cur.endsWith(chunk) || chunk === cur ? cur : cur + chunk;
                      list[i] = { ...list[i], streaming_content: next };
                      break;
                    }
                  }
                  return list;
                });
              }
            }
            if (eventPayload.type === "safety_confirmation_required") {
              setStreamStatus("awaiting_safety_confirmation");
              const toolName = eventPayload.tool_name || "";
              let updated = false;
              for (let i = localAssistantBlocks.length - 1; i >= 0; i--) {
                const item = localAssistantBlocks[i];
                if (item.type === "tool" && item.tool_name === toolName && item.status !== "completed") {
                  const merged = mergeToolBlockResultForSafetyEvent(item.result, eventPayload);
                  localAssistantBlocks[i] = {
                    ...item,
                    status: "awaiting_confirmation",
                    arguments: eventPayload.command || eventPayload.arguments || item.arguments,
                    review_id: eventPayload.review_id || "",
                    conversation_id: eventPayload.conversation_id || conversationId || "",
                    review: eventPayload.review || {},
                    command: eventPayload.command || "",
                    cwd: eventPayload.cwd || item.cwd || "",
                    ...(merged != null ? { result: merged } : {}),
                  };
                  updated = true;
                  break;
                }
              }
              if (!updated) {
                const merged = mergeToolBlockResultForSafetyEvent(null, eventPayload);
                localAssistantBlocks.push({
                  type: "tool",
                  tool_name: toolName,
                  status: "awaiting_confirmation",
                  arguments: eventPayload.command || eventPayload.arguments || "",
                  review_id: eventPayload.review_id || "",
                  conversation_id: eventPayload.conversation_id || conversationId || "",
                  review: eventPayload.review || {},
                  command: eventPayload.command || "",
                  cwd: eventPayload.cwd || "",
                  result: merged,
                });
              }
              syncBlocks();
            }
            if (eventPayload.type === "tool_result_chunk") {
              const idx = eventPayload.index ?? 0;
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0) {
                const result = mergeToolResultChunk(localAssistantBlocks[i].result, eventPayload);
                localAssistantBlocks[i] = { ...localAssistantBlocks[i], result };
                syncBlocks();
              }
            }
            if (eventPayload.type === "tool_result") {
              setStreamStatus("tool_result");
              if (typeof eventPayload.index === "number") {
                const i = findLastToolBlockByIndex(eventPayload.index);
                if (i >= 0) {
                  const prevR = localAssistantBlocks[i].result;
                  localAssistantBlocks[i] = {
                    ...localAssistantBlocks[i],
                    status: "completed",
                    result: mergeFinalToolResultPreserveAttachmentTransfer(prevR, eventPayload.result),
                  };
                  syncBlocks();
                }
              } else {
                upsertToolBlock(eventPayload.tool_name, { status: "completed", result: eventPayload.result });
              }
              if (eventPayload.tool_name === "stop_doc_recording") {
                const docId = eventPayload.result?.doc_id;
                const startIdx = localAssistantBlocks.findIndex(
                  (b) => b.type === "tool" && b.tool_name === "start_doc_recording",
                );
                const textParts =
                  startIdx >= 0
                    ? localAssistantBlocks
                        .slice(startIdx + 1)
                        .filter((b) => b.type === "text")
                        .map((b) => b.content || "")
                    : [];
                const content = textParts.join("\n\n").trim();
                if (docId && coreApi?.runtimeBaseUrl) {
                  stopDocSavePromise = saveDocumentToFlowdoc(coreApi.runtimeBaseUrl, docId, content).catch((err) => {
                    console.warn("[FlowDoc] 文档落盘失败:", err);
                    return null;
                  });
                }
              }
            }
            if (typeof eventPayload.content === "string" && eventPayload.content.length > 0) {
              setStreamStatus("streaming_text");
              appendTextChunk(eventPayload.content);
            }
            if (eventPayload.done === true) {
              streamDone = true;
            }
          },
          abortController.signal,
        ),
        900000,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      if (stopDocSavePromise) {
        const snapshotId = await stopDocSavePromise;
        if (snapshotId != null) {
          localAssistantBlocks = localAssistantBlocks.map((item) => {
            if (item.type === "tool" && item.tool_name === "stop_doc_recording") {
              return { ...item, result: { ...(item.result || {}), snapshot_id: snapshotId } };
            }
            return item;
          });
        }
      }

      if (streamDone || finalText.trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (finalText && finalText.trim()) || "(empty response)",
            blocks: mergeDocumentBlocks(localAssistantBlocks),
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        // 由 stop 按钮接管
      } else {
        const errMsg = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        setError("");
        setMessages((prev) => [...prev, { role: "error", content: errMsg }]);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      setLoading(false);
    }
  }

  async function handleStopCurrentRun() {
    setError("");
    try {
      manualStopRef.current = true;
      const snapshotBlocks = currentAssistantBlocks;
      const snapshotText = streamingText;

      // 先把已显示内容固化到消息历史，避免 Stop 后消失。
      if ((snapshotBlocks && snapshotBlocks.length > 0) || (snapshotText && snapshotText.trim())) {
        const stopNote = "[用户手动打断回复]";
        const normalizedText = (snapshotText || "").trim();
        const stoppedText = normalizedText ? `${normalizedText}\n\n${stopNote}` : stopNote;
        const rawStoppedBlocks =
          snapshotBlocks && snapshotBlocks.length > 0
            ? [...snapshotBlocks, { type: "text", content: stopNote }]
            : [{ type: "text", content: stoppedText }];
        const stoppedBlocks = mergeDocumentBlocks(rawStoppedBlocks);
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: stoppedText,
            blocks: stoppedBlocks,
          },
        ]);
      }

      if (currentStreamAbortRef.current) {
        currentStreamAbortRef.current.abort();
      }
      if (coreApi && typeof coreApi.cancelMessage === "function" && conversationId) {
        await coreApi.cancelMessage({ conversation_id: conversationId });
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
      setStreamStatus("");
      setStreamingText("");
      setCurrentAssistantBlocks([]);
    }
  }

  /** 与首次进入聊天一致：无 tab、居中输入框；不预创建服务端对话 */
  function resetToWelcomeChatLayout() {
    const cid = conversationIdRef.current;
    if (currentStreamAbortRef.current) {
      try {
        currentStreamAbortRef.current.abort();
      } catch (_e) {}
      currentStreamAbortRef.current = null;
    }
    manualStopRef.current = false;
    if (coreApi && typeof coreApi.cancelMessage === "function" && cid) {
      coreApi.cancelMessage({ conversation_id: cid }).catch(() => {});
    }
    setConversationList([]);
    setConversationId("");
    setMessages([]);
    setMessageInput("");
    setPendingAttachments([]);
    setStreamingFromEmptyLayout(false);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("");
    setLoading(false);
    setHistoryDropdownOpen(false);
    setTabContextMenu(null);
    setToolCardViewMode({});
    setStickyExpandVisibleByKey({});
    setPanelStreamingById({});
    setError("");
    setSubmittingSafetyReviewId("");
    if (coreApi && typeof coreApi.setOpenConversations === "function") {
      coreApi.setOpenConversations([]).catch(() => {});
    }
  }

  useEffect(() => {
    if (!coreApi || typeof coreApi.onQuickOpenNewChat !== "function") return undefined;
    return coreApi.onQuickOpenNewChat(() => {
      setActiveTab("chat");
      resetToWelcomeChatLayout();
      setWelcomeComposerFocusTick((n) => n + 1);
    });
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
          setActiveSettingsSection(id === "cli" ? "general" : id);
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

  async function handleLogout() {
    setLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.logout !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.logout();
      authStorage.clear();
      setSession(null);
      setRuntimeControlError("");
      setConversationId("");
      setStreamingFromEmptyLayout(false);
      setMessages([]);
      setStreamingText("");
      setShowTokenUsageInChat(true);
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
      const info = await coreApi.runtimeInfo();
      setRuntimeInfo(info);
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
      if (typeof coreApi.runtimeInfo === "function") {
        const info = await coreApi.runtimeInfo();
        setRuntimeInfo(info);
      }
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
      if (typeof coreApi.runtimeInfo === "function") {
        const info = await coreApi.runtimeInfo();
        setRuntimeInfo(info);
      }
    } catch (e) {
      setExecutorConfigSaveError(e?.message || String(e));
      throw e;
    } finally {
      setExecutorConfigSaveLoading(false);
    }
  }

  async function handleRuntimeStart() {
    setRuntimeCtlLoading(true);
    setError("");
    setRuntimeControlError("");
    try {
      if (!coreApi || typeof coreApi.runtimeStart !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStart();
      await refreshRuntimeInfo();
      setRuntimeControlError("");
    } catch (e) {
      const msg = e.message || String(e);
      setError(msg);
      setRuntimeControlError(msg);
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleRuntimeRestart() {
    setRuntimeCtlLoading(true);
    setError("");
    setRuntimeControlError("");
    try {
      if (
        !coreApi ||
        typeof coreApi.runtimeStart !== "function" ||
        typeof coreApi.runtimeStop !== "function"
      ) {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStop();
      await coreApi.runtimeStart();
      await refreshRuntimeInfo();
      setRuntimeControlError("");
    } catch (e) {
      const msg = e.message || String(e);
      setError(msg);
      setRuntimeControlError(msg);
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleRuntimeStop() {
    setRuntimeCtlLoading(true);
    setError("");
    setRuntimeControlError("");
    try {
      if (!coreApi || typeof coreApi.runtimeStop !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStop();
      await refreshRuntimeInfo();
      setRuntimeControlError("");
    } catch (e) {
      const msg = e.message || String(e);
      setError(msg);
      setRuntimeControlError(msg);
    } finally {
      setRuntimeCtlLoading(false);
    }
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

  function handleCheckForUpdates() {
    if (!coreApi || typeof coreApi.checkForUpdates !== "function") return;
    setUpdateStatus("checking");
    setUpdateError("");
    setUpdateNewVersion("");
    coreApi.checkForUpdates();
  }

  function handleQuitAndInstall() {
    if (!coreApi || typeof coreApi.quitAndInstall !== "function") return;
    coreApi.quitAndInstall();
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

  async function handleAllowlistProviderKeyToggle(providerKey, currentlyChecked) {
    const prevProv = allowlistProviderKeys;
    const next = currentlyChecked
      ? prevProv.filter((p) => p !== providerKey)
      : [...prevProv, providerKey];
    if (next.length === 0) return;
    const cat = modelConfigForSettings?.allowlist_provider_catalog;
    const orderKeys = Array.isArray(cat) ? cat.map((e) => e && e.key).filter(Boolean) : [];
    const ordered = orderKeys.length ? orderKeys.filter((k) => next.includes(k)) : [...next];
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
        prev
          ? {
              ...prev,
              allowlist_provider_keys: prov,
              allowlist_provider_catalog: Array.isArray(res?.allowlist_provider_catalog)
                ? res.allowlist_provider_catalog
                : prev.allowlist_provider_catalog,
              allowlist_ids: res?.allowlist_ids ?? prev.allowlist_ids,
              all_models: res?.all_models ?? prev.all_models,
              model_price_reference: res?.model_price_reference ?? prev.model_price_reference,
            }
          : prev,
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

  function refreshModelSwitcherFromAllowlistResponse(res) {
    if (res?.available_models && typeof res.available_models === "object") {
      const rawMap = res.available_models;
      const normalizedMap = Object.fromEntries(
        Object.entries(rawMap)
          .filter(([label, id]) => typeof label === "string" && typeof id === "string")
          .map(([label, id]) => [label.trim(), id.trim()])
          .filter(([label, id]) => label && id),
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
        prev
          ? {
              ...prev,
              allowlist_ids: res?.allowlist_ids ?? nextIds,
              all_models: res?.all_models ?? prev.all_models,
              model_price_reference: res?.model_price_reference ?? prev.model_price_reference,
              ...(prov ? { allowlist_provider_keys: prov } : {}),
              ...(Array.isArray(res?.allowlist_provider_catalog)
                ? { allowlist_provider_catalog: res.allowlist_provider_catalog }
                : {}),
            }
          : prev,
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

  const handleGoToExecutorInSettings = useCallback(() => {
    selectMainTab("settings");
    setActiveSettingsSection("executor");
  }, [selectMainTab]);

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

  async function handleSelectModel(modelName) {
    const model = String(modelName || "").trim();
    if (!model) {
      return;
    }
    setAgentMenuOpen(false);
    setModelMenuOpen(false);
    if (model === selectedModel) {
      return;
    }

    const previous = selectedModel;
    setSelectedModel(model);
    try {
      if (!coreApi || typeof coreApi.setModel !== "function") {
        return;
      }
      const res = await coreApi.setModel({ model });
      if (res?.available_models && typeof res.available_models === "object" && !Array.isArray(res.available_models)) {
        const normalizedMap = Object.fromEntries(
          Object.entries(res.available_models)
            .filter(([label, modelId]) => typeof label === "string" && typeof modelId === "string")
            .map(([label, modelId]) => [label.trim(), modelId.trim()])
            .filter(([label, modelId]) => label && modelId),
        );
        setAvailableModels(normalizedMap);
      }
      if (typeof res?.selected_model === "string" && res.selected_model.trim()) {
        setSelectedModel(res.selected_model.trim());
      }
    } catch (e) {
      setSelectedModel(previous);
      setError(e.message || String(e));
    }
  }

  function patchToolBlocksByReviewId(reviewId, patch) {
    if (!reviewId) {
      return;
    }
    setCurrentAssistantBlocks((prev) =>
      prev.map((block) => (block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block)),
    );
    setMessages((prev) =>
      prev.map((msg) => {
        if (!msg?.blocks || !Array.isArray(msg.blocks)) {
          return msg;
        }
        return {
          ...msg,
          blocks: msg.blocks.map((block) =>
            block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block,
          ),
        };
      }),
    );
  }

  async function handleSafetyDecision(payload) {
    const reviewId = String(payload?.review_id || "").trim();
    const decision = String(payload?.decision || "").trim();
    const reviewConversationId = String(payload?.conversation_id || conversationId || "").trim();
    if (!reviewId || !decision || !reviewConversationId) {
      return;
    }
    if (!coreApi || typeof coreApi.submitSafetyDecision !== "function") {
      setError("Core bridge is not available for safety decision");
      return;
    }
    try {
      setSubmittingSafetyReviewId(reviewId);
      patchToolBlocksByReviewId(reviewId, {
        status: decision === "approve" ? "confirming" : "rejected_by_user",
      });
      await coreApi.submitSafetyDecision({
        conversation_id: reviewConversationId,
        review_id: reviewId,
        decision,
      });
      if (decision === "approve") {
        setStreamStatus("tool_running");
      }
    } catch (e) {
      patchToolBlocksByReviewId(reviewId, { status: "awaiting_confirmation" });
      setError(e.message || String(e));
    } finally {
      setSubmittingSafetyReviewId("");
    }
  }

  return (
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
            </div>
          ) : null}

          {session && error ? <p className="error-message">{error}</p> : null}

          {!session ? (
            <LoginForm
              userId={userId}
              onUserIdChange={setUserId}
              password={password}
              onPasswordChange={setPassword}
              loading={loading}
              onSubmit={handleLogin}
              loginError={error}
            />
          ) : null}

          {session && activeTab === "chat" ? (
            <ChatTab
              session={session}
              coreApi={coreApi}
              historyDropdownOpen={historyDropdownOpen}
              setHistoryDropdownOpen={setHistoryDropdownOpen}
              historyDropdownRef={historyDropdownRef}
              historyList={historyList}
              conversationList={conversationList}
              conversationId={conversationId}
              persistedOpenConversations={persistedOpenConversations}
              selectConversation={selectConversation}
              openOrSelectConversation={openOrSelectConversation}
              closeConversationTab={closeConversationTab}
              handleDeleteConversation={handleDeleteConversation}
              handleStartConversation={handleStartConversation}
              tabContextMenu={tabContextMenu}
              setTabContextMenu={setTabContextMenu}
              tabContextMenuRef={tabContextMenuRef}
              pendingAttachments={pendingAttachments}
              handleRemoveAttachment={handleRemoveAttachment}
              attachmentInputRef={attachmentInputRef}
              handleAttachmentSelected={handleAttachmentSelected}
              messageInput={messageInput}
              setMessageInput={setMessageInput}
              canSend={canSend}
              loading={loading}
              handleSendMessage={handleSendMessage}
              handleStopCurrentRun={handleStopCurrentRun}
              handleRegenerate={handleRegenerate}
              messages={messages}
              streamStatus={streamStatus}
              currentAssistantBlocks={currentAssistantBlocks}
              streamingText={streamingText}
              toolCardViewMode={toolCardViewMode}
              setToolCardViewMode={setToolCardViewMode}
              stickyExpandVisibleByKey={stickyExpandVisibleByKey}
              fileCardScrollRefs={fileCardScrollRefs}
              handleSafetyDecision={handleSafetyDecision}
              submittingSafetyReviewId={submittingSafetyReviewId}
              chatBottomRef={chatBottomRef}
              streamingFromEmptyLayout={streamingFromEmptyLayout}
              modelMenuRef={modelMenuRef}
              modelMenuOpen={modelMenuOpen}
              setModelMenuOpen={setModelMenuOpen}
              selectedModel={selectedModel}
              selectedModelLabel={selectedModelLabel}
              effectiveModelOptions={effectiveModelOptions}
              modelPriceReference={modelPriceReference}
              showModelPriceInDropdown={showModelPriceInDropdown}
              handleSelectModel={handleSelectModel}
              updateConversationMeta={updateConversationMeta}
              panelStreamingById={panelStreamingById}
              onPanelStreamingChange={onPanelStreamingChange}
              onPanelError={setError}
              showTokenUsageInChat={showTokenUsageInChat}
              usageCurrencyDisplay={usageCurrencyDisplay}
              onOpenAgentMemorySettings={handleOpenAgentMemorySettings}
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
              agentIdsLength={agentIds.length}
              composerPendingRefs={composerRefs.pendingRefs}
              onPickFlowDocRef={composerRefs.pickFlowDocRef}
              onRemoveComposerRef={composerRefs.removeRef}
              welcomeAdoptedCid={welcomeAdoptedCid}
              welcomeSlotInstance={welcomeSlotInstance}
              onWelcomeConversationCreated={handleWelcomeConversationCreated}
            />
          ) : null}

          {session && activeTab === "settings" ? (
            <SettingsTab
              coreApi={coreApi}
              activeSection={activeSettingsSection}
              onSectionChange={setActiveSettingsSection}
              showModelPriceInDropdown={showModelPriceInDropdown}
              onShowModelPriceChange={handleShowModelPriceChange}
              allowlistSaveError={allowlistSaveError}
              modelConfigForSettings={modelConfigForSettings}
              allowlistSelectedIds={allowlistSelectedIds}
              allowlistProviderKeys={allowlistProviderKeys}
              onAllowlistProviderKeyToggle={handleAllowlistProviderKeyToggle}
              onAllowlistModelToggle={handleAllowlistModelToggle}
              allowlistProvidersExpanded={allowlistProvidersExpanded}
              onAllowlistProviderToggle={(provider) =>
                setAllowlistProvidersExpanded((prev) => ({ ...prev, [provider]: !prev[provider] }))
              }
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
              appVersion={appVersion}
              onCheckForUpdates={handleCheckForUpdates}
              updateStatus={updateStatus}
              updateNewVersion={updateNewVersion}
              updateProgress={updateProgress}
              updateError={updateError}
              onQuitAndInstall={handleQuitAndInstall}
              versionHistoryExpanded={versionHistoryExpanded}
              onVersionHistoryExpandToggle={setVersionHistoryExpanded}
              versionHistory={versionHistory}
              onLoadVersionHistory={handleLoadVersionHistory}
              versionHistoryLoading={versionHistoryLoading}
              versionHistoryError={versionHistoryError}
              changelogByVersion={changelogByVersion}
              bundledManifest={bundledManifest}
              runtimeInfo={runtimeInfo}
              expandedChangelogVersion={expandedChangelogVersion}
              onExpandedChangelogVersionChange={setExpandedChangelogVersion}
              onOpenWelcomeDialog={handleOpenWelcomeDialog}
              downloadingVersion={downloadingVersion}
              downloadingPercent={downloadingPercent}
              onDownloadVersion={handleDownloadVersion}
              showTokenUsageInChat={showTokenUsageInChat}
              onShowTokenUsageInChatChange={handleShowTokenUsageInChatChange}
              usageCurrencyDisplay={usageCurrencyDisplay}
              onUsageCurrencyDisplayChange={handleUsageCurrencyDisplayChange}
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
    </div>
  );
}

const floatBallRoute = (() => {
  try {
    const raw = String(window.location.hash || "").replace(/^#/, "");
    if (raw === "float-ball" || raw === "/float-ball") return "ball";
    if (raw === "float-ball-quick" || raw === "/float-ball-quick") return "quick";
    return null;
  } catch (_e) {
    return null;
  }
})();

const root = createRoot(document.getElementById("root"));
if (floatBallRoute === "ball") {
  root.render(<FloatBallOverlay />);
} else if (floatBallRoute === "quick") {
  root.render(<FloatBallQuickChatOverlay />);
} else {
  root.render(<App />);
}
