import NetworkSettings from "./NetworkSettings.jsx";
import XResearchSettings from "./XResearchSettings.jsx";
import OAuthProviderModal from "./OAuthProviderModal.jsx";
import ModelPicker from "./ModelPicker.jsx";
import ModelCapabilityIcons from "./ModelCapabilityIcons.jsx";
import ModelTooltip from "./ModelTooltip.jsx";
import { modelContextWindow } from "../utils/modelContextWindow.mjs";
import ShortcutSettings from './ShortcutSettings.jsx';
import ConversationTabBadge from './ConversationTabBadge.jsx';
import { useKeymap } from '../shortcuts/store.js';
import { canonical, isMac } from '../shortcuts/core.mjs';
import {
  hasVisibleAriaModal,
  isEscClaimActive,
  useEscClaim,
} from '../lib/escClaimRegistry.js';
import {
  computeSettingsTabBadges,
  createSettingsEscapeController,
  hasOpenNativeOverlay,
  isSettingsTabNavModifier,
  isTextEditableElement,
  resolveSettingsTabShortcut,
} from '../lib/settingsShortcuts.mjs';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AppWindow,
  ArrowUpDown,
  BrainCog,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  GripVertical,
  Keyboard,
  PawPrint,
  Monitor,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  User,
  Zap,
} from "lucide-react";
import {
  USD_TO_CNY_FIXED,
  USAGE_CURRENCY_USD,
  USAGE_CURRENCY_CNY,
  USAGE_CURRENCY_BOTH,
} from "../constants/pricingDisplay.js";
import {
  groupModelsByProvider,
  getAllowlistProviderKeyFromModelId,
  providerKeyLabel,
  marketIdOf,
} from "../utils/models.js";

import useAgentMemory from "../hooks/useAgentMemory.js";
import { RealtimeSettingsSection } from "../flops-chat-ui/index.js";

import UsageStatsPanel from "./UsageStatsPanel.jsx";
import SettingsSkillsHub from "./SettingsSkillsHub.jsx";
import DictationDuckingSettings from "./DictationDuckingSettings.jsx";
import ComputerUseSettings from "./ComputerUseSettings.jsx";
import TtsVoiceSettings from "./TtsVoiceSettings.jsx";
import TrackpadTabSwipeSettings from "./TrackpadTabSwipeSettings.jsx";
import ComposerPerfDiagSettings from "./ComposerPerfDiagSettings.jsx";
import ExecuterTab from "./ExecuterTab.jsx";
import DeviceManagementPanel from "./DeviceManagementPanel.jsx";
import EditProfileModal from "./userAuth/EditProfileModal.jsx";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import ChangePasswordModal from "./userAuth/ChangePasswordModal.jsx";
import AccountSecurityModal from "./userAuth/AccountSecurityModal.jsx";
import { CLEARABLE_NAMESPACES } from "../lib/localSettings.js";
import {
  applySettingsBodyLayoutToElement,
  computeSettingsBodyLayout,
} from "../utils/desktopViewportCenterLayout.mjs";
import {
  DEFAULT_MID_GEN_SEND_MODE,
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_BOTH_INTERJECT,
  midGenerationModifierLabel,
} from "../flops-chat-ui";

/**
 * 可 BYOK 配置 key 的供应商：以服务端 `allowlist_provider_catalog` 为准（与 Web 同口径），
 * 剔除 official=官方套餐 / flops=资源节点 / siwc=OAuth订阅 / other=未归组。
 * 不能写死列表——新接入的供应商（如 kimicode / zhipu-coding）只在 catalog 里出现，
 * 写死会让已配 key 的供应商在设置页整块消失、且无法从「添加订阅」里选到。
 */
function byokProviderKeysFrom(providerKeys) {
  return (providerKeys || []).filter((k) => k && k !== "official" && k !== "flops" && k !== "siwc" && k !== "codex" && k !== "other");
}

/** 与 FlopsWeb `Settings.jsx` 对齐：显示名/称呼名长度上限 */
const AGENT_NAME_MAX = 64;

function recentCivilDays(timeZone, count = 7) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const base = new Date(Date.UTC(Number(byType.year), Number(byType.month) - 1, Number(byType.day)));
  const out = [];
  for (let i = 0; i < count; i++) {
    const current = new Date(base.getTime());
    current.setUTCDate(current.getUTCDate() - i);
    out.push(`${current.getUTCFullYear()}-${String(current.getUTCMonth() + 1).padStart(2, "0")}-${String(current.getUTCDate()).padStart(2, "0")}`);
  }
  return out;
}

/** 与 FlowUserSystemSDK / AccountSecurityModal 共用判定：本机持有 K_user。 */
function hasLocalKUser() {
  try {
    const v = window.localStorage?.getItem("flowuser_kUser");
    return typeof v === "string" && v.length > 0;
  } catch {
    return false;
  }
}

/** 服务端 artifact_changelog：整库数组（新）或旧版单对象 { version, changes }，按本条发行版本取 changes */
function linesFromArtifactChangelog(artifact, releaseVersion) {
  if (artifact == null) return [];
  if (Array.isArray(artifact)) {
    const ver = String(releaseVersion ?? "").trim();
    const entry = artifact.find((e) => e && String(e.version) === ver);
    const c = entry?.changes;
    return Array.isArray(c) ? c.map((x) => String(x ?? "").trim()).filter(Boolean) : [];
  }
  if (typeof artifact === "object" && Array.isArray(artifact.changes)) {
    return artifact.changes.map((x) => String(x ?? "").trim()).filter(Boolean);
  }
  return [];
}

export default function SettingsTab({
  coreApi,
  activeSection,
  onSectionChange,
  onExitSettings,
  onOpenStandaloneBrowser = null,
  // models
  showModelPriceInDropdown,
  onShowModelPriceChange,
  allowlistSaveError,
  modelConfigForSettings,
  modelCatalogueRefreshing,
  modelCatalogueRefreshError,
  onRefreshModelCatalogue,
  onOAuthModelsChanged,
  defaultModel,
  defaultModelOptions = [],
  defaultModelLoading,
  defaultModelSaving,
  defaultModelError,
  onDefaultModelChange,
  allowlistSelectedIds,
  allowlistProviderKeys,
  onAllowlistProviderKeyToggle,
  onAllowlistModelToggle,
  allowlistProvidersExpanded,
  onAllowlistProviderToggle,
  // BYOK：每供应商 API key 配置
  providerKeyDrafts = {},
  providerKeySaving = {},
  providerModelsRefreshing = {},
  onProviderKeyDraftChange,
  onSaveProviderKey,
  onRefreshProviderModels,
  // general
  startupSetting,
  onToggleStartup,
  startupCtlLoading,
  windowCloseBehavior,
  onToggleWindowClose,
  windowCloseCtlLoading,
  quickOpenGlobalShortcut,
  onApplyQuickOpenGlobalShortcut,
  appIcon,
  onSelectAppIcon,
  appIconOptions,
  appIconCtlLoading,
  appearanceMode,
  onAppearanceModeChange,
  motionMode = "all",
  onMotionModeChange,
  motionError = "",
  // updates
  appVersion,
  onCheckForUpdates,
  updateStatus,
  updateNewVersion,
  updateProgress,
  updateError,
  clientOutdated,
  onQuitAndInstall,
  versionHistoryExpanded,
  onVersionHistoryExpandToggle,
  versionHistory,
  onLoadVersionHistory,
  versionHistoryLoading,
  versionHistoryError,
  changelogByVersion,
  bundledManifest,
  runtimeInfoStore,
  expandedChangelogVersion,
  onExpandedChangelogVersionChange,
  onOpenWelcomeDialog,
  downloadingVersion,
  downloadingPercent,
  onDownloadVersion,
  showTokenUsageInChat,
  onShowTokenUsageInChatChange,
  hideShortThinking,
  onHideShortThinkingChange,
  midGenerationSendMode = DEFAULT_MID_GEN_SEND_MODE,
  onMidGenerationSendModeChange,
  ttsAutoplay = false,
  onTtsAutoplayChange,
  usageCurrencyDisplay,
  onUsageCurrencyDisplayChange,
  timeZone = "Asia/Shanghai",
  onTimeZoneChange,
  usageSummary,
  usageSummaryLoading,
  usageSummaryError,
  onRefreshUsageSummary,
  initialAgentId,
  focusAgentsToken,
  onGoToExecutorTab,
  /** Executor（本机执行端，由设置页底部入口进入） */
  runtimeUp,
  executorConfigLoading,
  executorConfigSaveLoading,
  executorWorkspaceRoot,
  onExecutorWorkspaceChange,
  onExecutorWorkspaceBlur,
  executorAllowOutside,
  onExecutorAllowOutsideToggle,
  executorConfigSaveError,
  onExecutorDeviceNameSave,
  executorWorkspacePlaceholder,
  onRuntimeStart,
  onRuntimeRestart,
  onRuntimeStop,
  onRefreshRuntimeInfo,
  runtimeCtlLoading,
  runtimeInfoRefreshing,
  runtimeControlError,
  session,
  onLogout,
}) {
  const runtimeInfo = useSyncExternalStore(runtimeInfoStore.subscribe, runtimeInfoStore.getSnapshot);
  const handleOpenCliDownload = useCallback(async () => {
    const url = "https://flops.xenotech.studio/download";
    try {
      if (coreApi?.openExternal) {
        await coreApi.openExternal(url);
        return;
      }
    } catch (_e) {}
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (_e) {}
  }, [coreApi]);

  /** 清空本地偏好缓存：分栏宽度、视口、视图模式等本地布局偏好回默认。
   *  仅清 layout/viewport/uiState/view/editor/cache 命名空间——账号、加密密钥、设备身份、
   *  应用设置（外观/图标/快捷键/窗口行为）不受影响。清后 reload 让各组件重读默认。 */
  const handleClearLocalPreferences = useCallback(async () => {
    if (!window.confirm("清空本地偏好缓存？\n\n将把分栏宽度、画布视口、视图模式等本地布局偏好恢复为默认。\n不影响账号、密钥与应用设置。此操作不可撤销。")) {
      return;
    }
    try {
      if (window.localSettings?.clearNamespace) {
        await window.localSettings.clearNamespace(CLEARABLE_NAMESPACES);
      }
    } catch (_e) {
      /* ignore：即便失败也 reload，至少内存镜像已在 preload 侧就地清过 */
    }
    try {
      window.location.reload();
    } catch (_e) {}
  }, []);

  const [defaultModelMenuOpen, setDefaultModelMenuOpen] = useState(false);
  const [timeZoneDraft, setTimeZoneDraft] = useState(timeZone);
  const [timeZoneSaving, setTimeZoneSaving] = useState(false);
  const [timeZoneError, setTimeZoneError] = useState("");
  useEffect(() => { setTimeZoneDraft(timeZone); }, [timeZone]);

  const saveTimeZone = useCallback(async (event) => {
    event?.preventDefault?.();
    if (typeof onTimeZoneChange !== "function") return;
    setTimeZoneSaving(true);
    setTimeZoneError("");
    try {
      const saved = await onTimeZoneChange(timeZoneDraft);
      if (saved) setTimeZoneDraft(saved);
    } catch (error) {
      setTimeZoneError(error?.message || String(error));
    } finally {
      setTimeZoneSaving(false);
    }
  }, [onTimeZoneChange, timeZoneDraft]);

  // BYOK「添加订阅 / 配置」弹窗：step=''(关) | 'pick'(选供应商) | 'new'(新建填 key) | 'manage'(管理已配置)
  const [addProviderStep, setAddProviderStep] = useState("");
  const [addProviderType, setAddProviderType] = useState("");
  const [addProviderToken, setAddProviderToken] = useState("");
  const [addProviderSearch, setAddProviderSearch] = useState(""); // 'pick' 步的供应商搜索词
  const [addProviderTesting, setAddProviderTesting] = useState(false);
  const [addProviderTestResult, setAddProviderTestResult] = useState(null); // {ok, message} | null
  const [addProviderSaving, setAddProviderSaving] = useState(false);

  // 第一步：打开「选供应商」弹窗
  const openAddProviderModal = useCallback(() => {
    setAddProviderSearch("");
    setAddProviderType("");
    setAddProviderToken("");
    setAddProviderTestResult(null);
    setAddProviderTesting(false);
    setAddProviderSaving(false);
    setAddProviderStep("pick");
  }, []);

  // 选中某供应商 → 进第二步「填 token，新建」
  const pickAddProvider = useCallback((pk) => {
    if (!byokProviderKeysFrom([pk]).length) return;
    setAddProviderType(pk);
    setAddProviderToken("");
    setAddProviderTestResult(null);
    setAddProviderStep("new");
  }, []);

  // 点已配置卡片的「配置」→ 打开管理弹窗（更换 Key / 测试 / 删除）
  const openManageProvider = useCallback((pk) => {
    if (!byokProviderKeysFrom([pk]).length) return;
    setAddProviderType(pk);
    setAddProviderToken("");
    setAddProviderTestResult(null);
    setAddProviderTesting(false);
    setAddProviderSaving(false);
    setAddProviderStep("manage");
  }, []);

  const desktopServerBase = String(session?.server_base_url || "").trim().replace(/\/+$/, "");
  const desktopRealtimeApiBase = desktopServerBase ? `${desktopServerBase}/api` : "/api";
  const desktopAccessToken = String(session?.access_token || "").trim();
  const getDesktopRealtimeSettingsFetchInit = useCallback(
    (baseInit = {}) => {
      const headers = {
        "Content-Type": "application/json",
        ...(baseInit.headers || {}),
      };
      if (desktopAccessToken) {
        headers.Authorization = `Bearer ${desktopAccessToken}`;
      }
      return { ...baseInit, headers };
    },
    [desktopAccessToken],
  );
  const handleOpenRealtimeProviderKeyModal = useCallback(
    (byokRoute) => {
      const configured = Boolean(modelConfigForSettings?.provider_key_status?.[byokRoute]?.configured);
      if (configured) {
        openManageProvider(byokRoute);
      } else {
        pickAddProvider(byokRoute);
      }
    },
    [modelConfigForSettings, openManageProvider, pickAddProvider],
  );

  const closeAddProviderModal = useCallback(() => setAddProviderStep(""), []);
  const addProviderInlineModalOpen =
    addProviderStep === "pick" ||
    ((addProviderStep === "new" || addProviderStep === "manage") &&
      addProviderType !== "xai" &&
      byokProviderKeysFrom([addProviderType]).length > 0);
  useEscClaim(addProviderInlineModalOpen);
  useEffect(() => {
    if (!addProviderInlineModalOpen) return undefined;
    const onKeyDown = (event) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        addProviderSaving
      ) {
        return;
      }
      event.preventDefault();
      closeAddProviderModal();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [addProviderInlineModalOpen, addProviderSaving, closeAddProviderModal]);

  // 测试 key 连通性（不落库）；token 为空时后端用已存的老 key 测
  const handleTestProviderKey = useCallback(async () => {
    const provider = addProviderType;
    const tk = addProviderToken.trim();
    if (!provider) return;
    setAddProviderTesting(true);
    setAddProviderTestResult(null);
    try {
      if (!coreApi?.testProviderKey) {
        throw new Error("当前 Core 未支持测试 API Key，请更新 Core。");
      }
      const res = await coreApi.testProviderKey({ provider, api_key: tk });
      setAddProviderTestResult({
        ok: !!res?.ok,
        message: res?.message || (res?.ok ? "连接成功" : "连接失败"),
      });
    } catch (e) {
      setAddProviderTestResult({ ok: false, message: e?.message || String(e) });
    } finally {
      setAddProviderTesting(false);
    }
  }, [addProviderType, addProviderToken, coreApi]);

  // 创建 / 保存：保存 key（即创建/更新该订阅），仅成功时关闭弹窗，失败留在弹窗便于修正
  const handleCreateProvider = useCallback(async () => {
    const provider = addProviderType;
    const tk = addProviderToken.trim();
    if (!provider || !tk) return;
    setAddProviderSaving(true);
    try {
      const ok = onSaveProviderKey ? await onSaveProviderKey(provider, tk) : false;
      if (ok !== false) setAddProviderStep("");
    } finally {
      setAddProviderSaving(false);
    }
  }, [addProviderType, addProviderToken, onSaveProviderKey]);

  // 删除订阅：清除已存 key（api_key=''），仅成功时关弹窗刷新
  const handleDeleteProvider = useCallback(async () => {
    const provider = addProviderType;
    if (!provider) return;
    setAddProviderSaving(true);
    try {
      const ok = onSaveProviderKey ? await onSaveProviderKey(provider, "") : false;
      if (ok !== false) setAddProviderStep("");
    } finally {
      setAddProviderSaving(false);
    }
  }, [addProviderType, onSaveProviderKey]);
  const [agentIds, setAgentIds] = useState([]);
  const [agentReorderMode, setAgentReorderMode] = useState(false);
  const [agentIdsLoading, setAgentIdsLoading] = useState(false);
  const [agentErr, setAgentErr] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [agentFileTab, setAgentFileTab] = useState("basic");
  const [deskPetEnabled, setDeskPetEnabled] = useState(false);
  const [deskPetSize, setDeskPetSize] = useState(60);
  const [deskPetMin, setDeskPetMin] = useState(40);
  const [deskPetMax, setDeskPetMax] = useState(100);
  const [deskPetStyle, setDeskPetStyle] = useState("orb");
  const [deskPetStyleOptions, setDeskPetStyleOptions] = useState([{ id: "orb", label: "Orb（默认）" }]);
  const [deskPetLoaded, setDeskPetLoaded] = useState(false);
  const [deskPetBusy, setDeskPetBusy] = useState(false);
  const [deskPetErr, setDeskPetErr] = useState("");
  const deskPetLoadCancelRef = useRef(false);
  const deskPetSizeDebounceRef = useRef(null);
  /** 桌宠尺寸滑块拖动中：在拇指上方显示当前 px */
  const [deskPetSizeSliding, setDeskPetSizeSliding] = useState(false);
  const agentDragIdRef = useRef(null);

  const applyDeskPetSettings = useCallback((r) => {
    const min = Number(r?.floatBallSizeMin) || 40;
    const max = Number(r?.floatBallSizeMax) || 100;
    const def = Number(r?.floatBallSizeDefault) || 60;
    const styleId =
      typeof r?.floatBallStyle === "string" && r.floatBallStyle.trim() ? r.floatBallStyle.trim() : "orb";
    const options = Array.isArray(r?.floatBallStyleOptions)
      ? r.floatBallStyleOptions
          .map((opt) => ({
            id: typeof opt?.id === "string" ? opt.id.trim() : "",
            label: typeof opt?.label === "string" ? opt.label.trim() : "",
          }))
          .filter((opt) => opt.id)
      : [];
    const sizeRaw =
      r?.floatBallSize != null && Number.isFinite(r.floatBallSize)
        ? Number(r.floatBallSize)
        : Number(r?.floatBallSizeDefault) || def;
    const size = Math.max(min, Math.min(max, Math.round(sizeRaw)));

    setDeskPetEnabled(Boolean(r?.floatBallEnabled));
    setDeskPetMin(min);
    setDeskPetMax(max);
    setDeskPetStyle(styleId);
    setDeskPetStyleOptions(options.length > 0 ? options : [{ id: "orb", label: "Orb（默认）" }]);
    setDeskPetSize(size);
  }, []);

  const [quickOpenBusy, setQuickOpenBusy] = useState(false);
  const [quickOpenErr, setQuickOpenErr] = useState("");
  const [customShortcutDraft, setCustomShortcutDraft] = useState("");
  const [quickOpenUiMode, setQuickOpenUiMode] = useState(null);

  const quickOpenDarwin = quickOpenGlobalShortcut?.platform === "darwin";
  const quickOpenPrimary = quickOpenGlobalShortcut?.primary ?? "Shift+Space";
  const quickOpenDerivedPreset = useMemo(() => {
    if (quickOpenPrimary === "Shift+Space") return "shift";
    if (quickOpenDarwin && quickOpenPrimary === "Alt+Space") return "alt";
    return "custom";
  }, [quickOpenDarwin, quickOpenPrimary]);

  const deskPetSizeThumbPct = useMemo(() => {
    const span = deskPetMax - deskPetMin;
    if (!Number.isFinite(span) || span <= 0) return 0;
    const v = Number(deskPetSize);
    if (!Number.isFinite(v)) return 0;
    return ((v - deskPetMin) / span) * 100;
  }, [deskPetSize, deskPetMin, deskPetMax]);

  const quickOpenPresetSelection = quickOpenUiMode ?? quickOpenDerivedPreset;

  useEffect(() => {
    setQuickOpenUiMode(null);
  }, [quickOpenPrimary]);

  useEffect(() => {
    if (quickOpenDerivedPreset === "custom") {
      setCustomShortcutDraft(quickOpenPrimary);
    }
  }, [quickOpenDerivedPreset, quickOpenPrimary]);

  const applyQuickOpenPrimary = useCallback(
    async (nextPrimary) => {
      if (!onApplyQuickOpenGlobalShortcut) return;
      setQuickOpenBusy(true);
      setQuickOpenErr("");
      try {
        const res = await onApplyQuickOpenGlobalShortcut(nextPrimary);
        if (!res?.ok) {
          setQuickOpenErr(typeof res?.error === "string" ? res.error : "未能保存快捷键");
        }
      } catch (e) {
        setQuickOpenErr(e?.message || String(e));
      } finally {
        setQuickOpenBusy(false);
      }
    },
    [onApplyQuickOpenGlobalShortcut],
  );

  const memoryDayCandidates = useMemo(() => {
    return recentCivilDays(timeZone);
  }, [timeZone]);

  const agentMemory = useAgentMemory(coreApi, activeSection === "agents" ? selectedAgentId : "", memoryDayCandidates[0]);
  const { soul, long: longMemory, recent, day, profile } = agentMemory.resources;
  const soulText = soul.value, soulMax = soul.max;
  const memoryLongText = longMemory.value, memoryLongMax = longMemory.max;
  const memoryRecentText = recent.value, memoryRecentMax = recent.max;
  const memoryDayText = day.value, memoryDayMax = day.max;
  const memoryDayDate = agentMemory.dayDate;
  const { display_name: displayName, call_name: callName } = profile.value;
  const agentSaveLoading = !!agentMemory.saving;
  const agentSaveOk = !!agentMemory.saved;
  const hasAgentDraftChanges = agentMemory.hasChanges;
  const saveAgentsMemory = agentMemory.save;
  const handleResetAgentDraft = agentMemory.reset;
  const switchDayMemory = agentMemory.switchDay;
  const resourceStatus = (resource, label) => !selectedAgentId || resource.status === "ready" ? null : (
    <div className="conversation-meta startup-toggle-status" role={resource.status === "error" ? "alert" : "status"}>
      {resource.status === "error" ? `${label}加载失败：${resource.error}` : `${label}加载中...`}
      {resource.status === "error" ? <button type="button" onClick={resource.retry}>重试</button> : null}
    </div>
  );

  const loadAgentIds = useCallback(async () => {
    if (!coreApi?.getAgentIds) return;
    setAgentIdsLoading(true);
    setAgentErr("");
    try {
      const res = await coreApi.getAgentIds();
      const ids = Array.isArray(res?.agent_ids) ? res.agent_ids.map(String) : [];
      setAgentIds(ids);
      setSelectedAgentId((prev) => (prev && ids.includes(prev) ? prev : ids[0] || ""));
    } catch (e) {
      setAgentErr(e?.message || String(e));
      setAgentIds([]);
      setSelectedAgentId("");
    } finally {
      setAgentIdsLoading(false);
    }
  }, [coreApi]);

  const handleAgentDragStart = useCallback((e, id) => {
    agentDragIdRef.current = id;
    e.dataTransfer.setData("text/plain", id);
    e.dataTransfer.effectAllowed = "move";
  }, []);

  const handleAgentDragEnd = useCallback(() => {
    agentDragIdRef.current = null;
  }, []);

  const handleAgentRowDragOver = useCallback((e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  }, []);

  const handleAgentRowDrop = useCallback(
    async (e, targetId) => {
      e.preventDefault();
      const fromId = (agentDragIdRef.current || e.dataTransfer.getData("text/plain") || "").trim();
      agentDragIdRef.current = null;
      if (!fromId || fromId === targetId) return;
      const from = agentIds.indexOf(fromId);
      const to = agentIds.indexOf(targetId);
      if (from < 0 || to < 0) return;
      const next = [...agentIds];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      setAgentIds(next);
      setAgentErr("");
      if (typeof coreApi?.setAgentIdOrder !== "function") {
        setAgentErr("当前客户端版本不支持保存排序，请更新。");
        void loadAgentIds();
        return;
      }
      try {
        const res = await coreApi.setAgentIdOrder({ agent_ids: next });
        if (res && res.ok === false) {
          throw new Error(res?.error || "保存失败");
        }
      } catch (err) {
        setAgentErr(err?.message || String(err));
        void loadAgentIds();
      }
    },
    [agentIds, coreApi, loadAgentIds],
  );

  useEffect(() => {
    if (activeSection !== "agents") {
      setAgentReorderMode(false);
      return;
    }
    loadAgentIds();
  }, [activeSection, loadAgentIds]);

  useEffect(() => {
    if (agentIds.length < 2) setAgentReorderMode(false);
  }, [agentIds.length]);

  useEffect(() => {
    if (activeSection !== "agents") return;
    const aid = String(initialAgentId || "").trim();
    if (!aid) return;
    setSelectedAgentId(aid);
    setAgentFileTab("memory-long");
  }, [activeSection, initialAgentId, focusAgentsToken]);

  useEffect(() => {
    return () => {
      if (deskPetSizeDebounceRef.current) clearTimeout(deskPetSizeDebounceRef.current);
    };
  }, []);

  useEffect(() => {
    if (!deskPetSizeSliding) return undefined;
    const end = () => setDeskPetSizeSliding(false);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [deskPetSizeSliding]);

  useEffect(() => {
    if (activeSection !== "deskPet") {
      deskPetLoadCancelRef.current = true;
      return;
    }
    if (!coreApi?.deskPet?.getSettings) return;
    deskPetLoadCancelRef.current = false;
    setDeskPetErr("");
    (async () => {
      try {
        const r = await coreApi.deskPet.getSettings();
        if (deskPetLoadCancelRef.current) return;
        applyDeskPetSettings(r);
        setDeskPetLoaded(true);
      } catch (e) {
        if (!deskPetLoadCancelRef.current) {
          setDeskPetErr(e?.message || String(e));
          setDeskPetLoaded(false);
        }
      }
    })();
    return () => {
      deskPetLoadCancelRef.current = true;
    };
  }, [activeSection, applyDeskPetSettings, coreApi]);

  const [accountProfile, setAccountProfile] = useState(null);
  const [accountProfileLoading, setAccountProfileLoading] = useState(false);
  const [accountProfileError, setAccountProfileError] = useState("");
  const [editProfileOpen, setEditProfileOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [accountSecurityOpen, setAccountSecurityOpen] = useState(false);

  const loadAccountProfile = useCallback(async () => {
    if (!coreApi || typeof coreApi.validate !== "function" || !session) return;
    setAccountProfileLoading(true);
    setAccountProfileError("");
    try {
      const res = await coreApi.validate();
      if (!res || res.ok === false) {
        setAccountProfile(null);
        setAccountProfileError(
          typeof res?.error === "string" && res.error.trim() ? res.error : "无法加载用户信息",
        );
        return;
      }
      const u = res.user && typeof res.user === "object" ? res.user : {};
      const id =
        (typeof u.id === "string" && u.id.trim()) ||
        (typeof u.user_id === "string" && u.user_id.trim()) ||
        (session.user_id != null ? String(session.user_id).trim() : "");
      setAccountProfile({
        id,
        nickname:
          typeof u.nickname === "string"
            ? u.nickname
            : typeof u.display_name === "string"
              ? u.display_name
              : "",
        avatarUrl:
          typeof u.avatar_url === "string"
            ? u.avatar_url
            : typeof u.avatarUrl === "string"
              ? u.avatarUrl
              : "",
      });
    } catch (e) {
      setAccountProfile(null);
      setAccountProfileError(e?.message || String(e));
    } finally {
      setAccountProfileLoading(false);
    }
  }, [coreApi, session]);

  useEffect(() => {
    if (activeSection !== "account") return;
    loadAccountProfile();
  }, [activeSection, loadAccountProfile]);

  const editProfileModalUser = useMemo(() => {
    const id = session?.user_id != null ? String(session.user_id) : accountProfile?.id;
    if (!id) return null;
    return {
      id,
      nickname: accountProfile?.nickname ?? "",
      avatarUrl: accountProfile?.avatarUrl ?? "",
    };
  }, [session, accountProfile]);

  /** 侧栏分组：上组与 FlopsWeb 设置分区一一对应，下组集中桌面软件特有能力 */
  const sidebarGroups = [
    {
      id: "shared",
      label: "通用",
      items: [
        { id: "general", label: "偏好设置", Icon: SlidersHorizontal },
        { id: "models", label: "模型", Icon: Cpu },
        { id: "usage", label: "用量统计", Icon: ChartColumn },
        { id: "agents", label: "身份与记忆", Icon: BrainCog },
        { id: "devices", label: "设备管理", Icon: Monitor },
        { id: "skills", label: "技能", Icon: Zap },
        { id: "account", label: "账号", Icon: User },
      ],
    },
    {
      id: "desktopOnly",
      label: "桌面端专属",
      items: [
        { id: "desktop", label: "桌面偏好", Icon: AppWindow },
        { id: "deskPet", label: "桌宠", Icon: PawPrint },
        { id: "shortcuts", label: "快捷键", Icon: Keyboard },
        { id: "updates", label: "应用更新", Icon: Download },
      ],
    },
  ];
  const sections = sidebarGroups.flatMap((group) => group.items);
  const orderedSectionIds = useMemo(
    () => [
      "general",
      "models",
      "usage",
      "agents",
      "devices",
      "skills",
      "account",
      "desktop",
      "deskPet",
      "shortcuts",
      "updates",
      "executor",
    ],
    [],
  );

  const activeSectionLabel = useMemo(
    () => sections.find((s) => s.id === activeSection)?.label ?? (activeSection === "executor" ? "Executor" : ""),
    [activeSection],
  );

  const activeSectionSubtitle = useMemo(() => {
    if (activeSection === "general") {
      return "与网页版对应的通用偏好设置；标注「账号同步」的选项跨端共享，标注「仅本机」的仅作用于当前设备。";
    }
    if (activeSection === "desktop") {
      return "仅作用于当前桌面软件的窗口行为、系统集成、网络与诊断设置，不会同步到网页版或移动端。";
    }
    return "";
  }, [activeSection]);

  const agentFooterPrimaryText = useMemo(() => {
    if (agentFileTab === "basic") {
      return `名称 ${displayName.length}/${AGENT_NAME_MAX} · ${callName.length}/${AGENT_NAME_MAX} · SOUL ${soulText.length}/${soulMax}`;
    }
    if (agentFileTab === "memory-long") {
      return `长期记忆 ${memoryLongText.length}/${memoryLongMax}`;
    }
    if (agentFileTab === "memory-recent") {
      return `近期记忆 ${memoryRecentText.length}/${memoryRecentMax}`;
    }
    if (agentFileTab === "memory-day") {
      return `每日记忆 ${memoryDayDate || "—"} · ${memoryDayText.length}/${memoryDayMax}`;
    }
    return "";
  }, [
    agentFileTab,
    displayName,
    callName,
    soulText,
    soulMax,
    memoryLongText,
    memoryLongMax,
    memoryRecentText,
    memoryRecentMax,
    memoryDayDate,
    memoryDayText,
    memoryDayMax,
  ]);

  const [oauthProvider, setOAuthProvider] = useState("");
  const settingsPageRef = useRef(null);
  const settingsSidebarRef = useRef(null);
  const settingsMainRef = useRef(null);
  const settingsMainInnerRef = useRef(null);
  useLayoutEffect(() => {
    if (typeof window === "undefined") return undefined;
    const pageEl = settingsPageRef.current;
    const sidebarEl = settingsSidebarRef.current;
    const mainEl = settingsMainRef.current;
    const innerEl = settingsMainInnerRef.current;
    if (!pageEl || !mainEl || !innerEl) return undefined;

    const syncSettingsBodyCenter = () => {
      const viewportWidth =
        document.documentElement.clientWidth ||
        pageEl.getBoundingClientRect().width ||
        0;
      const mainRect = mainEl.getBoundingClientRect();
      const mainClientWidth = mainEl.clientWidth || mainRect.width || 0;
      if (viewportWidth <= 0 || mainClientWidth <= 0) return;

      const mainStyle = window.getComputedStyle(mainEl);
      const innerStyle = window.getComputedStyle(innerEl);
      const rawMaxWidth = innerStyle.maxWidth;
      if (!rawMaxWidth) return;

      let maxWidth = null;
      if (rawMaxWidth !== "none") {
        const parsed = parseFloat(rawMaxWidth);
        if (!Number.isFinite(parsed) || parsed <= 0) return;
        maxWidth = parsed;
      }

      const layout = computeSettingsBodyLayout({
        viewportWidth,
        mainLeft: mainRect.left,
        mainClientWidth,
        padLeft: parseFloat(mainStyle.paddingLeft) || 0,
        padRight: parseFloat(mainStyle.paddingRight) || 0,
        maxWidth,
      });
      applySettingsBodyLayoutToElement(mainEl, layout);
    };

    syncSettingsBodyCenter();

    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            syncSettingsBodyCenter();
          })
        : null;
    if (ro) {
      ro.observe(pageEl);
      if (sidebarEl) ro.observe(sidebarEl);
      ro.observe(mainEl);
      ro.observe(innerEl);
    }

    window.addEventListener("resize", syncSettingsBodyCenter);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncSettingsBodyCenter);
    };
  }, [activeSection]);
  useEffect(() => {
    if (settingsMainRef.current) {
      settingsMainRef.current.scrollTop = 0;
    }
    const activeItem = settingsSidebarRef.current?.querySelector(".settings-sidebar-item.is-active");
    activeItem?.scrollIntoView?.({ block: "nearest" });
  }, [activeSection]);
  const { getBinding: getShortcutBinding } = useKeymap();
  const settingsMac = coreApi?.platform ? coreApi.platform === "darwin" : isMac();
  const [cmdHeld, setCmdHeld] = useState(false);
  const activeSectionRef = useRef(activeSection);
  activeSectionRef.current = activeSection;
  const onSectionChangeRef = useRef(onSectionChange);
  onSectionChangeRef.current = onSectionChange;
  const onExitSettingsRef = useRef(onExitSettings);
  onExitSettingsRef.current = onExitSettings;
  const hasUnsavedTimeZoneDraft = String(timeZoneDraft || "").trim() !== String(timeZone || "").trim();
  const hasUnsavedCustomQuickOpenDraft =
    quickOpenPresetSelection === "custom" &&
    Boolean(customShortcutDraft.trim()) &&
    customShortcutDraft.trim() !== String(quickOpenPrimary || "").trim();
  const hasUnsavedSettingsDraftRef = useRef(false);
  hasUnsavedSettingsDraftRef.current = Boolean(
    hasAgentDraftChanges || hasUnsavedTimeZoneDraft || hasUnsavedCustomQuickOpenDraft,
  );
  useEffect(() => {
    const isBlocked = () => isEscClaimActive() || hasVisibleAriaModal() || hasOpenNativeOverlay(document);
    const escapeController = createSettingsEscapeController({
      isBlocked,
      hasUnsavedDraft: () => hasUnsavedSettingsDraftRef.current,
      onExitSettings: () => onExitSettingsRef.current?.(),
      getActiveElement: () => document.activeElement,
    });
    const syncModifier = (e) => {
      const held =
        !isBlocked() &&
        !escapeController.isComposing() &&
        isSettingsTabNavModifier(e, { mac: settingsMac });
      setCmdHeld(held);
    };
    const clearAll = () => {
      escapeController.clear();
      setCmdHeld(false);
    };
    const onCaptureKeyDown = (e) => {
      escapeController.onCaptureKeyDown(e);
      syncModifier(e);
    };
    const onCaptureKeyUp = (e) => {
      syncModifier(e);
    };
    const onBubbleKeyDown = (e) => {
      if (e.key === "Escape") {
        escapeController.onBubbleKeyDown(e);
        return;
      }
      if (isBlocked()) return;
      const action = resolveSettingsTabShortcut(e, {
        sectionIds: orderedSectionIds,
        activeSection: activeSectionRef.current,
        mac: settingsMac,
        composing: escapeController.isComposing(),
        compositionEndedAt: escapeController.getCompositionEndedAt(),
        targetEditable: isTextEditableElement(e.target) || isTextEditableElement(document.activeElement),
      });
      if (action?.sectionId) {
        e.preventDefault();
        e.stopPropagation();
        onSectionChangeRef.current?.(action.sectionId);
      }
    };
    const onCompositionStart = () => {
      escapeController.onCompositionStart();
      setCmdHeld(false);
    };
    const onCompositionEnd = () => {
      escapeController.onCompositionEnd();
    };
    const onVisibility = () => {
      if (document.hidden) clearAll();
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keyup", onCaptureKeyUp, true);
    window.addEventListener("keydown", onBubbleKeyDown, false);
    window.addEventListener("compositionstart", onCompositionStart, true);
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("blur", clearAll);
    window.addEventListener("contextmenu", clearAll, true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keyup", onCaptureKeyUp, true);
      window.removeEventListener("keydown", onBubbleKeyDown, false);
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("blur", clearAll);
      window.removeEventListener("contextmenu", clearAll, true);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [orderedSectionIds, settingsMac]);
  const executorCmdHint = useMemo(() => {
    if (!settingsMac) return "";
    const b = getShortcutBinding("settings.executor.open");
    try {
      return b && canonical(b, true) === "Meta+escape" ? "Esc" : "";
    } catch {
      return "";
    }
  }, [getShortcutBinding, settingsMac]);
  const settingsTabBadges = useMemo(
    () =>
      cmdHeld
        ? computeSettingsTabBadges({
            sectionIds: orderedSectionIds,
            activeSection,
            mac: settingsMac,
            executorCmdHint,
          })
        : null,
    [cmdHeld, orderedSectionIds, activeSection, settingsMac, executorCmdHint],
  );

  return (
    <div className="settings-page" ref={settingsPageRef}>
      {oauthProvider ? <OAuthProviderModal key={JSON.stringify([oauthProvider, session?.user_id, session?.server_base_url])}
        provider={oauthProvider} coreApi={coreApi} onClose={() => setOAuthProvider("")} onChanged={onOAuthModelsChanged} /> : null}
      <nav className="settings-sidebar" ref={settingsSidebarRef} aria-label="设置分区">
        <h3 className="settings-sidebar-title">设置</h3>
        <div className="settings-sidebar-main">
          {sidebarGroups.map((group) => (
            <div key={group.id} className="settings-sidebar-group" data-sidebar-group={group.id}>
              <div className="settings-sidebar-group-label">{group.label}</div>
              <ul className="settings-sidebar-list">
                {group.items.map((item) => {
                  const SidebarIcon = item.Icon;
                  const tabBadge = settingsTabBadges?.get(item.id);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        data-settings-tab={item.id}
                        className={`settings-sidebar-item${activeSection === item.id ? " is-active" : ""}`}
                        onClick={() => onSectionChange(item.id)}
                      >
                        <span className="settings-sidebar-item-icon" aria-hidden>
                          <SidebarIcon size={16} strokeWidth={2} />
                        </span>
                        <span className="settings-sidebar-item-label">{item.label}</span>
                        {tabBadge ? (
                          <ConversationTabBadge
                            {...tabBadge}
                            dataAttributes={{ "data-settings-tab-badge": item.id }}
                          />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
        <div className="settings-sidebar-footer">
          <ul className="settings-sidebar-list">
            <li>
              <button
                type="button"
                data-settings-tab="executor"
                className={`settings-sidebar-item${activeSection === "executor" ? " is-active" : ""}`}
                onClick={() => onSectionChange("executor")}
              >
                <span className="settings-sidebar-item-icon" aria-hidden>
                  <Monitor size={16} strokeWidth={2} />
                </span>
                <span className="settings-sidebar-item-label">Executor</span>
                {settingsTabBadges?.has("executor") ? (
                  <ConversationTabBadge
                    {...settingsTabBadges.get("executor")}
                    dataAttributes={{
                      "data-settings-tab-badge": "executor",
                      ...(executorCmdHint ? { "data-executor-cmd-badge": executorCmdHint } : {}),
                    }}
                  />
                ) : null}
              </button>
            </li>
          </ul>
        </div>
      </nav>
      <div
        ref={settingsMainRef}
        className={`settings-main settings-main--section-${activeSection}${activeSection === "agents" ? " settings-main--agents" : ""}${activeSection === "devices" ? " settings-main--devices" : ""}`}
        data-settings-section={activeSection}
      >
        <div className="settings-main-inner" ref={settingsMainInnerRef}>
        {activeSectionLabel ? (
          <>
            <div className={`settings-main-heading-row${activeSectionSubtitle ? " has-subtitle" : ""}`}>
              <h2 className="settings-main-section-heading">{activeSectionLabel}</h2>
              {activeSection === "models" ? (
                <button type="button" className="app-update-check-btn"
                  disabled={modelCatalogueRefreshing || modelConfigForSettings == null}
                  onClick={onRefreshModelCatalogue}
                  title={modelConfigForSettings?.siwc?.connected
                    ? "更新已连接的 ChatGPT 模型目录并重新加载配置"
                    : "重新加载模型配置（不联网更新静态供应商目录）"}>
                  {modelCatalogueRefreshing ? "刷新中…" : "刷新"}
                </button>
              ) : null}
            </div>
            {activeSectionSubtitle ? (
              <p className="settings-main-section-lead">{activeSectionSubtitle}</p>
            ) : null}
          </>
        ) : null}
        <div className="settings-sections">
          {activeSection === "shortcuts" ? <ShortcutSettings /> : null}
          {activeSection === "models" ? (
            <>
            {modelCatalogueRefreshError ? <p className="error-message settings-error" role="alert">{modelCatalogueRefreshError}</p> : null}
            <section className="settings-section settings-section--models-allowlist">
              <h4 className="settings-section-title">默认模型</h4>
              <p className="settings-section-desc" id="default-model-description">
                选择后自动保存，新建对话将使用此模型。已有对话仍可在聊天页单独切换模型。
              </p>
              <div className="startup-toggle-row">
                <label className="startup-toggle-label" htmlFor="default-model-select">更改默认模型</label>
                <ModelPicker
                  id="default-model-select"
                  describedBy="default-model-description"
                  extraClassName="desktop-default-model-picker"
                  isOpen={defaultModelMenuOpen}
                  onOpenChange={setDefaultModelMenuOpen}
                  selectedModel={defaultModel}
                  selectedModelLabel={defaultModelOptions.find((option) => option.value === defaultModel)?.label
                    || (defaultModelLoading ? "加载中…" : defaultModelOptions.length === 0 ? "暂无可用模型" : "请选择默认模型")}
                  options={defaultModelOptions}
                  disabled={defaultModelLoading || defaultModelSaving || modelConfigForSettings == null || defaultModelOptions.length === 0 || !coreApi?.setModel}
                  modelCapabilitiesMap={modelConfigForSettings?.model_capabilities}
                  modelThinkingStrengthsMap={modelConfigForSettings?.model_thinking_strengths}
                  compactCapabilities={false}
                  onSelect={onDefaultModelChange}
                />
              </div>
              {defaultModelSaving ? <p className="settings-section-desc" role="status">保存中…</p> : null}
              {defaultModelError ? <p className="error-message settings-error" role="alert">{defaultModelError}</p> : null}
              {!defaultModelLoading && !defaultModelError && defaultModelOptions.length === 0 ? (
                <p className="settings-section-desc">暂无可用模型，请在下方检查供应商配置与模型勾选。</p>
              ) : null}
            </section>
            <RealtimeSettingsSection
              userId={session?.user_id || session?.user?.id || ""}
              serverBaseUrl={desktopServerBase}
              apiBase={desktopRealtimeApiBase}
              getFetchInit={getDesktopRealtimeSettingsFetchInit}
              modelConfig={modelConfigForSettings}
              onOpenProviderKeyModal={handleOpenRealtimeProviderKeyModal}
              onConfigSaved={(_norm, fullPayload) => {
                if (fullPayload && typeof onOAuthModelsChanged === "function") {
                  onOAuthModelsChanged(fullPayload);
                }
              }}
            />
            <section className="settings-section settings-section--models-allowlist">
              <h4 className="settings-section-title">模型 allowlist</h4>
              <p className="settings-section-desc">
                聊天页模型列表 = 已启用供应商 ∩ 下方模型勾选 ∩（Flops Resource Node 还须在线节点上报该模型）。每个分组标题：展开箭头 →
                整供应商开关 → 名称与模型数量。
              </p>
              <div className="settings-checkbox-row">
                <label className="settings-checkbox-label">
                  <input
                    type="checkbox"
                    checked={showModelPriceInDropdown}
                    onChange={(e) => onShowModelPriceChange(e.target.checked)}
                  />
                  <span>在聊天页模型下拉框中显示价格</span>
                </label>
              </div>
              {allowlistSaveError ? (
                <p className="error-message settings-error">{allowlistSaveError}</p>
              ) : null}
              {modelConfigForSettings == null ? (
                <p className="settings-section-desc">加载中…</p>
              ) : (
                <>
                  <p className="settings-section-desc">以下为各模型是否在目录中勾选（可先于启用供应商预勾选）。</p>
                  {(function renderAllowlist() {
                    const allModels = modelConfigForSettings.all_models || {};
                    const groups = groupModelsByProvider(
                      Object.fromEntries(
                        Object.entries(allModels).filter(([, id]) => !String(id).split(":").pop().startsWith("xai/")),
                      ),
                      modelConfigForSettings,
                    );
                    const catalog = modelConfigForSettings.allowlist_provider_catalog || [];
                    // Catalogue orders known groups, but must not hide models from omitted groups.
                    const orderKeys = [...new Set([
                      ...catalog.map((e) => e && e.key).filter(Boolean),
                      ...Object.keys(groups).sort(),
                      ...["siwc", "codex"].filter(pk => modelConfigForSettings[pk]?.connected),
                    ])];
                    // BYOK 供应商：允许用户自行配置 key（排除官方/资源节点/其他）
                    const byokProviderKeys = byokProviderKeysFrom(orderKeys).filter(pk => pk !== "xai");
                    const priceRefMap = modelConfigForSettings.model_price_reference || {};
                    const providerKeyStatus = modelConfigForSettings.provider_key_status || {};
                    const officialInfo = modelConfigForSettings.official_subscription || {};
                    const renderRow = (label, modelId) => {
                      const contextWindow = modelContextWindow(modelConfigForSettings, modelId);
                      const checked = allowlistSelectedIds.includes(modelId);
                      const vendorAllowed = (allowlistProviderKeys || []).includes(
                        getAllowlistProviderKeyFromModelId(modelId, modelConfigForSettings),
                      );
                      const priceRef = priceRefMap[marketIdOf(modelId)];
                      const isFree = priceRef === 0;
                      const priceObj =
                        typeof priceRef === "object" && priceRef != null ? priceRef : null;
                      return (
                        <label
                          key={modelId}
                          className={`allowlist-checkbox-row${checked ? " is-checked" : ""}${vendorAllowed ? "" : " allowlist-row--vendor-off"}`}
                        >
                          <span className="allowlist-checkbox-wrap">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => onAllowlistModelToggle(modelId, checked)}
                            />
                          </span>
                          <span className="allowlist-checkbox-label">{label}</span>
                          <span className="allowlist-model-details">
                            <span className="allowlist-price-wrap">
                              {isFree ? (
                                <span className="allowlist-price-badge is-free">免费</span>
                              ) : priceObj ? (
                                <span className="allowlist-price-badge">
                                  入 ${priceObj.input} · 出 ${priceObj.output} /M
                                </span>
                              ) : null}
                            </span>
                            <span className="allowlist-model-capabilities">
                              <ModelTooltip text={contextWindow.tooltip}>
                                <span className={`allowlist-context-window${contextWindow.fallback ? " is-fallback" : ""}`}
                                  aria-label={`上下文窗口 ${contextWindow.text}`}>{contextWindow.text}</span>
                              </ModelTooltip>
                              <ModelCapabilityIcons
                                capabilities={modelConfigForSettings.model_capabilities?.[marketIdOf(modelId)]}
                                supportedThinkingStrengths={modelConfigForSettings.model_thinking_strengths?.[marketIdOf(modelId)]}
                                size={14}
                              />
                            </span>
                          </span>
                        </label>
                      );
                    };
                    // 用户的 BYOK 列表：已配 key 的供应商（provider_key_status）
                    const configuredProviders = Object.keys(providerKeyStatus);
                    const shownByok = byokProviderKeys.filter((p) => configuredProviders.includes(p));
                    // 默认只展示 订阅 + 在线资源节点 + 用户已添加（已配 key）的 BYOK 供应商
                    const visibleKeys = orderKeys.filter(
                      (pk) => ["siwc", "codex"].includes(pk)
                        ? modelConfigForSettings[pk]?.connected === true
                        : pk === "official" || pk === "flops" || pk === "other" || shownByok.includes(pk),
                    );
                    const addableProviders = byokProviderKeys.filter((p) => !shownByok.includes(p));
                    const renderProviderSection = (providerKey) => {
                      const entries = groups[providerKey];
                      if (!entries || entries.length === 0) return null;
                      const isExpanded = allowlistProvidersExpanded[providerKey] === true;
                      const providerTitle = providerKeyLabel(catalog, providerKey);
                      const vendorChecked = (allowlistProviderKeys || []).includes(providerKey);
                      const totalModels = entries.length;
                      const startedModels = vendorChecked
                        ? entries.filter(([_, modelId]) => allowlistSelectedIds.includes(modelId)).length
                        : 0;
                      return (
                        <div key={providerKey} className="allowlist-provider-section">
                          <div className="allowlist-provider-header">
                            <button
                              type="button"
                              className="allowlist-provider-expand-btn"
                              onClick={() => onAllowlistProviderToggle(providerKey)}
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? "收起该供应商模型列表" : "展开该供应商模型列表"}
                            >
                              <span className="allowlist-provider-chevron">
                                {isExpanded ? (
                                  <ChevronDown size={15} aria-hidden />
                                ) : (
                                  <ChevronRight size={15} aria-hidden />
                                )}
                              </span>
                            </button>
                            <label
                              className="allowlist-provider-vendor-toggle"
                              title="启用后，该供应商下已勾选的模型才会出现在聊天页列表"
                            >
                              <input
                                type="checkbox"
                                checked={vendorChecked}
                                onChange={() => onAllowlistProviderKeyToggle(providerKey, vendorChecked)}
                              />
                            </label>
                            <button
                              type="button"
                              className="allowlist-provider-title-btn"
                              onClick={() => onAllowlistProviderToggle(providerKey)}
                            >
                              <span className="allowlist-provider-name">{providerTitle}</span>
                              <span
                                className="allowlist-provider-count"
                                title="供应商已启用且已在目录中勾选：可用模型数 / 该供应商下列出的模型总数"
                              >
                                {startedModels}/{totalModels} 已启动
                              </span>
                            </button>
                            {["siwc", "codex"].includes(providerKey) ? <button type="button" className="allowlist-provider-config-btn" onClick={() => setOAuthProvider(providerKey)}>详情</button> : null}
                            {providerKey === "xingchiapi" && typeof onRefreshProviderModels === "function" ? (
                              <button
                                type="button"
                                className="allowlist-provider-config-btn"
                                disabled={Boolean(providerModelsRefreshing?.[providerKey])}
                                onClick={() => onRefreshProviderModels(providerKey)}
                                title="使用已保存的个人 API Key 刷新 /v1/models 目录"
                              >
                                <RefreshCw size={13} aria-hidden /> {providerModelsRefreshing?.[providerKey] ? "刷新中…" : "刷新模型"}
                              </button>
                            ) : null}
                            {byokProviderKeys.includes(providerKey) ? (
                              <button
                                type="button"
                                className="allowlist-provider-config-btn"
                                onClick={() => openManageProvider(providerKey)}
                                title="配置该供应商的 API Key"
                              >
                                <SlidersHorizontal size={13} aria-hidden /> 配置
                              </button>
                            ) : null}
                          </div>
                          {isExpanded ? (
                            <div className="allowlist-checkbox-list allowlist-provider-body">
                              {providerKey === "official" ? (
                                <p className="settings-section-desc allowlist-provider-byok-note">
                                  {officialInfo.subscribed
                                    ? "由平台后台订阅提供，无需自配 Key。"
                                    : "联系管理员开通订阅后即可使用。"}
                                </p>
                              ) : null}
                              {providerKey === "siwc" ? (
                                <p className="settings-section-desc allowlist-provider-byok-note">
                                  已连接 ChatGPT App Connect，无需 API Key。
                                </p>
                              ) : null}
                              {providerKey === "xingchiapi" ? (
                                <p className="settings-section-desc allowlist-provider-byok-note">
                                  第三方中转服务（非 OpenAI 官方），使用你自行配置的 API Key；未收录价目按未知处理。
                                  {modelConfigForSettings.provider_catalog_status?.xingchiapi?.error
                                    ? `（最近一次目录发现失败：${modelConfigForSettings.provider_catalog_status.xingchiapi.error}，可点右上角「刷新模型」重试）`
                                    : ""}
                                </p>
                              ) : null}
                              {entries.map(([label, modelId]) => renderRow(label, modelId))}
                            </div>
                          ) : null}
                        </div>
                      );
                    };
                    return (
                      <>
                        {visibleKeys.filter(pk => pk !== "xai").map((pk) => renderProviderSection(pk))}
                        {(modelConfigForSettings.specialist_configs?.x_research || catalog.some(e => e.key === 'xai')) && <div className="allowlist-provider-section" data-purpose="x_research">
                          <div className="allowlist-provider-header"><span className="allowlist-provider-name">Grok / xAI · X研究</span><span>{modelConfigForSettings.specialist_configs?.x_research?.enabled ? '已启用' : modelConfigForSettings.specialist_configs?.x_research?.configured ? '已停用' : '未配置密钥'}</span><button type="button" className="allowlist-provider-config-btn" onClick={()=>{setAddProviderType('xai');setAddProviderStep('specialist');}}>配置</button></div>
                          <p className="settings-section-desc">仅用于X信息检索专项subagent，不作为主对话模型</p>
                        </div>}
                        <div className="allowlist-add-provider">
                          <button
                            type="button"
                            className="allowlist-add-provider-btn"
                            disabled={!catalog.some(e => e.key === "xai") && addableProviders.length === 0 && ["siwc", "codex"].every(pk => modelConfigForSettings[pk]?.connected)}
                            onClick={() => openAddProviderModal()}
                          >
                            <Plus size={15} aria-hidden /> 添加订阅
                          </button>
                        </div>
                      </>
                    );
                  })()}
                  {/* 第一步：选供应商弹窗（只列还没配置过的供应商类型） */}
                  {addProviderStep === "pick"
                    ? (() => {
                        const cat = modelConfigForSettings.allowlist_provider_catalog || [];
                        const configured = Object.keys(modelConfigForSettings.provider_key_status || {});
                        const modalByok = byokProviderKeysFrom(
                          [...new Set([
                            ...(Array.isArray(cat) ? cat : []).map((e) => e && e.key).filter(Boolean),
                            ...Object.keys(groupModelsByProvider(modelConfigForSettings.all_models || {}, modelConfigForSettings)),
                          ])],
                        );
                        // 搜索匹配 key 与展示名两者（与 Web 同口径）
                        const q = addProviderSearch.trim().toLowerCase();
                        const addable = modalByok.filter(
                          (p) =>
                            (p === "xai" || !configured.includes(p)) &&
                            (!q ||
                              p.toLowerCase().includes(q) ||
                              providerKeyLabel(cat, p).toLowerCase().includes(q)),
                        );
                        return (
                          <div className="allowlist-modal-backdrop" {...backdropDismiss(closeAddProviderModal)}>
                            <div
                              className="allowlist-modal"
                              role="dialog"
                              aria-modal="true"
                              aria-label="选择供应商"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <h3 className="allowlist-modal-title">选择供应商</h3>
                              <input
                                type="text"
                                className="allowlist-modal-input allowlist-modal-search"
                                placeholder="搜索供应商…"
                                value={addProviderSearch}
                                autoFocus
                                autoComplete="off"
                                spellCheck={false}
                                onChange={(e) => setAddProviderSearch(e.target.value)}
                              />
                              <div className="allowlist-modal-picker">
                                {["siwc", "codex"].filter(pk => !modelConfigForSettings[pk]?.connected && (!q || `${pk} ChatGPT App Connect Codex`.toLowerCase().includes(q))).map(pk => (
                                  <button key={pk} type="button" className="allowlist-modal-picker-item" onClick={() => { closeAddProviderModal(); setOAuthProvider(pk); }}>
                                    {pk === "siwc" ? "ChatGPT App Connect（官方 SIWC）" : "Codex 订阅"}
                                  </button>
                                ))}
                                {addable.length === 0 ? (
                                  <span className="allowlist-add-provider-empty">
                                    {addProviderSearch ? "无匹配供应商" : "已添加全部可配置供应商"}
                                  </span>
                                ) : (
                                  addable.map((pk) => (
                                    <button
                                      key={pk}
                                      type="button"
                                      className="allowlist-modal-picker-item"
                                      onClick={() => pk === "xai" ? (setAddProviderType(pk), setAddProviderStep("specialist")) : pickAddProvider(pk)}
                                    >
                                      {providerKeyLabel(cat, pk)}
                                    </button>
                                  ))
                                )}
                              </div>
                              <div className="allowlist-modal-actions">
                                <span className="allowlist-modal-actions-spacer" />
                                <button
                                  type="button"
                                  className="app-update-check-btn"
                                  onClick={closeAddProviderModal}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })()
                    : null}
                  {addProviderStep === "specialist" && <XResearchSettings key={`${session?.user_id || ""}:${session?.server_base_url || ""}`} config={modelConfigForSettings.specialist_configs?.x_research} coreApi={coreApi} onChanged={onOAuthModelsChanged} onClose={closeAddProviderModal} />}
                  {/* 第二步 / 管理：填 token + 测试 + 创建/保存（manage 额外有删除 + 已配置状态） */}
                  {(addProviderStep === "new" || addProviderStep === "manage") && addProviderType !== "xai" && byokProviderKeysFrom([addProviderType]).length > 0
                    ? (() => {
                        const cat = modelConfigForSettings.allowlist_provider_catalog || [];
                        const isManage = addProviderStep === "manage";
                        const st = (modelConfigForSettings.provider_key_status || {})[addProviderType];
                        const label = providerKeyLabel(cat, addProviderType);
                        const tokenTrim = addProviderToken.trim();
                        return (
                          <div className="allowlist-modal-backdrop" {...backdropDismiss(closeAddProviderModal)}>
                            <div
                              className="allowlist-modal"
                              role="dialog"
                              aria-modal="true"
                              aria-label={isManage ? `配置 ${label} 订阅` : `添加 ${label} 订阅`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <h3 className="allowlist-modal-title">
                                {isManage ? `配置 ${label} 订阅` : `添加 ${label} 订阅`}
                              </h3>
                              {isManage && st ? (
                                <div className="allowlist-modal-status is-ok allowlist-modal-configured">
                                  <span className="allowlist-modal-status-icon">✓</span>
                                  <span>
                                    已配置 <code>{st.hint}</code>
                                  </span>
                                </div>
                              ) : null}
                              <label className="allowlist-modal-label">
                                {isManage ? "更换 Key（留空则不修改）" : "API Key"}
                              </label>
                              <input
                                type="text"
                                className="allowlist-modal-input allowlist-key-mask"
                                placeholder={
                                  isManage ? "输入新的 API Key 以替换" : `填入你的 ${label} API Key`
                                }
                                value={addProviderToken}
                                autoFocus
                                autoComplete="off"
                                autoCorrect="off"
                                autoCapitalize="off"
                                spellCheck={false}
                                name="flops-provider-key"
                                data-lpignore="true"
                                data-1p-ignore=""
                                data-form-type="other"
                                onChange={(e) => {
                                  setAddProviderToken(e.target.value);
                                  setAddProviderTestResult(null);
                                }}
                              />
                              {addProviderTesting ? (
                                <div className="allowlist-modal-status is-testing">
                                  <span className="allowlist-spinner" />
                                  <span>正在测试连接，请稍候…</span>
                                </div>
                              ) : addProviderTestResult ? (
                                <div
                                  className={`allowlist-modal-status ${addProviderTestResult.ok ? "is-ok" : "is-err"}`}
                                >
                                  <span className="allowlist-modal-status-icon">
                                    {addProviderTestResult.ok ? "✓" : "✗"}
                                  </span>
                                  <span>
                                    {addProviderTestResult.ok
                                      ? "测试成功，可以使用"
                                      : addProviderTestResult.message}
                                  </span>
                                </div>
                              ) : null}
                              {allowlistSaveError ? (
                                <div className="allowlist-modal-status is-err">
                                  <span className="allowlist-modal-status-icon">✗</span>
                                  <span>{allowlistSaveError}</span>
                                </div>
                              ) : null}
                              <div className="allowlist-modal-actions">
                                {isManage ? (
                                  <button
                                    type="button"
                                    className="app-update-check-btn allowlist-modal-danger"
                                    disabled={addProviderSaving}
                                    onClick={() => {
                                      if (
                                        window.confirm(`删除 ${label} 订阅（清除已保存的 API Key）？`)
                                      ) {
                                        void handleDeleteProvider();
                                      }
                                    }}
                                  >
                                    删除订阅
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="app-update-check-btn"
                                    onClick={() => setAddProviderStep("pick")}
                                  >
                                    返回
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="app-update-check-btn"
                                  disabled={addProviderTesting || (!isManage && !tokenTrim)}
                                  onClick={() => void handleTestProviderKey()}
                                >
                                  {addProviderTesting ? "测试中…" : tokenTrim ? "测试" : "测试当前 Key"}
                                </button>
                                <span className="allowlist-modal-actions-spacer" />
                                <button
                                  type="button"
                                  className="app-update-check-btn"
                                  onClick={closeAddProviderModal}
                                >
                                  {isManage ? "关闭" : "取消"}
                                </button>
                                <button
                                  type="button"
                                  className="app-update-check-btn allowlist-modal-primary"
                                  disabled={!tokenTrim || addProviderSaving || addProviderTesting}
                                  onClick={() => void handleCreateProvider()}
                                >
                                  {addProviderSaving ? "保存中…" : isManage ? "保存" : "创建"}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })()
                    : null}
                </>
              )}
            </section>
            </>
          ) : null}

          {activeSection === "general" ? (
            <div className="settings-sections settings-sections--cards" data-prefs-group="web-shared">
              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">时区</h2>
                  <span className="settings-scope-badge settings-scope-badge--account">账号同步</span>
                </div>
                <p className="settings-card-desc">
                  用 IANA 时区决定任务的日期分界、日程的当地时间和按日记忆；绝对时刻仍按 UTC 保存。
                  旧数据及未设置账户默认按 Asia/Shanghai 解释。
                </p>
                <form className="settings-timezone-form" onSubmit={saveTimeZone}>
                  <label className="settings-timezone-label" htmlFor="desktop-settings-time-zone">IANA 时区</label>
                  <div className="settings-timezone-controls">
                    <input
                      id="desktop-settings-time-zone"
                      className="settings-timezone-input"
                      list="desktop-settings-time-zone-options"
                      value={timeZoneDraft}
                      onChange={(event) => setTimeZoneDraft(event.target.value)}
                      placeholder="Asia/Shanghai"
                      spellCheck="false"
                      autoComplete="off"
                      disabled={timeZoneSaving}
                    />
                    <button type="submit" className="settings-timezone-save" disabled={timeZoneSaving || typeof onTimeZoneChange !== "function"}>
                      {timeZoneSaving ? "保存中…" : "保存"}
                    </button>
                  </div>
                  <datalist id="desktop-settings-time-zone-options">
                    <option value="Asia/Shanghai" />
                    <option value="Asia/Tokyo" />
                    <option value="UTC" />
                    <option value="Europe/London" />
                    <option value="America/New_York" />
                    <option value="America/Los_Angeles" />
                  </datalist>
                </form>
                {timeZoneError ? <p className="settings-error" role="alert">{timeZoneError}</p> : null}
              </section>

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">外观</h2>
                  <span className="settings-scope-badge settings-scope-badge--device">仅本机</span>
                </div>
                <p className="settings-card-desc">选择浅色、深色，或跟随系统外观偏好（仅作用于当前设备）。</p>
                <div className="settings-radio-pills" role="radiogroup" aria-label="外观主题">
                  <label className={`settings-radio-pill${appearanceMode === "light" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="flops-appearance-mode"
                      checked={appearanceMode === "light"}
                      onChange={() => onAppearanceModeChange?.("light")}
                    />
                    <span>浅色</span>
                  </label>
                  <label className={`settings-radio-pill${appearanceMode === "dark" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="flops-appearance-mode"
                      checked={appearanceMode === "dark"}
                      onChange={() => onAppearanceModeChange?.("dark")}
                    />
                    <span>深色</span>
                  </label>
                  <label className={`settings-radio-pill${appearanceMode === "system" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="flops-appearance-mode"
                      checked={appearanceMode === "system"}
                      onChange={() => onAppearanceModeChange?.("system")}
                    />
                    <span>跟随系统</span>
                  </label>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">对话界面</h2>
                  <span className="settings-scope-badge settings-scope-badge--account">账号同步</span>
                </div>
                <p className="settings-card-desc">
                  控制对话中是否显示每条回复的 token 用量（参考价），以及是否隐藏 3 秒以内的短思考。关闭用量显示后聊天区不再展示用量行，「用量统计」页仍可查看统计。
                </p>
                <div className="settings-pref-list">
                  <label className="settings-toggle-row settings-pref-row">
                    <input
                      type="checkbox"
                      checked={showTokenUsageInChat}
                      onChange={(e) => onShowTokenUsageInChatChange(e.target.checked)}
                    />
                    <span>在对话中显示 token 用量</span>
                  </label>
                  <label className="settings-toggle-row settings-pref-row">
                    <input
                      type="checkbox"
                      checked={!!hideShortThinking}
                      onChange={(e) => onHideShortThinkingChange?.(e.target.checked)}
                    />
                    <span>隐藏 3 秒以内的短思考</span>
                  </label>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">回复生成中的发送快捷键</h2>
                  <span className="settings-scope-badge settings-scope-badge--account">账号同步</span>
                </div>
                <p className="settings-card-desc">
                  控制助手生成回复时按 Enter 与 {midGenerationModifierLabel()} 的发送方式（非生成中的普通 Enter 发送、Shift + Enter 换行与输入法选字不受影响）。也可选择两种按键都立即穿插，不通过快捷键送入待发区；已有的待发队列、历史待发消息以及「收回待发」功能仍会保留。
                </p>
                <div className="settings-radio-pills" role="radiogroup" aria-label="回复生成中的发送快捷键">
                  <label
                    className={`settings-radio-pill${midGenerationSendMode === MID_GEN_SEND_MODE_ENTER_INTERJECT ? " is-selected" : ""}`}
                  >
                    <input
                      type="radio"
                      name="mid-generation-send-mode-desktop"
                      checked={midGenerationSendMode === MID_GEN_SEND_MODE_ENTER_INTERJECT}
                      onChange={() => onMidGenerationSendModeChange?.(MID_GEN_SEND_MODE_ENTER_INTERJECT)}
                    />
                    <span>Enter 立即穿插 / {midGenerationModifierLabel()} 加入待发（默认）</span>
                  </label>
                  <label
                    className={`settings-radio-pill${midGenerationSendMode === MID_GEN_SEND_MODE_ENTER_QUEUE ? " is-selected" : ""}`}
                  >
                    <input
                      type="radio"
                      name="mid-generation-send-mode-desktop"
                      checked={midGenerationSendMode === MID_GEN_SEND_MODE_ENTER_QUEUE}
                      onChange={() => onMidGenerationSendModeChange?.(MID_GEN_SEND_MODE_ENTER_QUEUE)}
                    />
                    <span>Enter 加入待发 / {midGenerationModifierLabel()} 立即穿插</span>
                  </label>
                  <label
                    className={`settings-radio-pill${midGenerationSendMode === MID_GEN_SEND_MODE_BOTH_INTERJECT ? " is-selected" : ""}`}
                  >
                    <input
                      type="radio"
                      name="mid-generation-send-mode-desktop"
                      checked={midGenerationSendMode === MID_GEN_SEND_MODE_BOTH_INTERJECT}
                      onChange={() => onMidGenerationSendModeChange?.(MID_GEN_SEND_MODE_BOTH_INTERJECT)}
                    />
                    <span>Enter 与 {midGenerationModifierLabel()} 都立即穿插（不使用快捷键送入待发区）</span>
                  </label>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">本机语音朗读</h2>
                  <span className="settings-scope-badge settings-scope-badge--device">仅本机</span>
                </div>
                <p className="settings-card-desc">
                  仅控制当前设备是否启用自动朗读，不会同步或影响其他设备（默认关闭，离线也可切换）。多台已启用朗读的设备同时在线时，系统仍会按智能选声规则只选一台设备播放。
                </p>
                <label className="settings-toggle-row">
                  <input
                    type="checkbox"
                    checked={!!ttsAutoplay}
                    onChange={(e) => onTtsAutoplayChange?.(e.target.checked)}
                  />
                  <span>本机启用自动朗读</span>
                </label>
              </section>

              <TtsVoiceSettings coreApi={coreApi} session={session} />

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">用量金额显示</h2>
                  <span className="settings-scope-badge settings-scope-badge--account">账号同步</span>
                </div>
                <p className="settings-card-desc">
                  对话页与用量统计中的「参考价」以何种货币展示（人民币由美元按固定汇率换算，与网页版一致）。
                </p>
                <div className="settings-radio-pills" role="radiogroup" aria-label="用量展示币种">
                  <label className={`settings-radio-pill${usageCurrencyDisplay === USAGE_CURRENCY_USD ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="usage-currency-desktop"
                      checked={usageCurrencyDisplay === USAGE_CURRENCY_USD}
                      onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_USD)}
                    />
                    <span>仅美元（~$）</span>
                  </label>
                  <label className={`settings-radio-pill${usageCurrencyDisplay === USAGE_CURRENCY_CNY ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="usage-currency-desktop"
                      checked={usageCurrencyDisplay === USAGE_CURRENCY_CNY}
                      onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_CNY)}
                    />
                    <span>仅人民币（~¥）</span>
                  </label>
                  <label className={`settings-radio-pill${usageCurrencyDisplay === USAGE_CURRENCY_BOTH ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="usage-currency-desktop"
                      checked={usageCurrencyDisplay === USAGE_CURRENCY_BOTH}
                      onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_BOTH)}
                    />
                    <span>美元 + 人民币</span>
                  </label>
                </div>
                <p className="settings-card-footnote">
                  参考汇率（展示用）：<strong>1 USD = {USD_TO_CNY_FIXED} CNY</strong>
                </p>
              </section>

              <section className="settings-card settings-card--motion" data-settings-card="motion-preference">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">界面动画</h2>
                  <span className="settings-scope-badge settings-scope-badge--device">仅本机</span>
                </div>
                <p className="settings-card-desc">
                  控制本应用界面的过渡与加载动效（仅作用于当前设备，不修改系统设置，也不影响内嵌第三方网页）。
                </p>
                <div className="settings-radio-pills" role="radiogroup" aria-label="界面动画偏好">
                  <label className={`settings-radio-pill${motionMode === "all" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="flops-motion-mode"
                      checked={motionMode === "all"}
                      onChange={() => onMotionModeChange?.("all")}
                    />
                    <span>保留所有动画</span>
                  </label>
                  <label className={`settings-radio-pill${motionMode === "system" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="flops-motion-mode"
                      checked={motionMode === "system"}
                      onChange={() => onMotionModeChange?.("system")}
                    />
                    <span>跟随系统</span>
                  </label>
                  <label className={`settings-radio-pill${motionMode === "reduce" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="flops-motion-mode"
                      checked={motionMode === "reduce"}
                      onChange={() => onMotionModeChange?.("reduce")}
                    />
                    <span>减少动画</span>
                  </label>
                </div>
                {motionError ? <p className="settings-error" role="alert">{motionError}</p> : null}
              </section>
            </div>
          ) : null}

          {activeSection === "desktop" ? (
            <div className="settings-sections settings-sections--cards" data-prefs-group="desktop-only">
              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">启动与窗口</h2>
                  <span className="settings-scope-badge settings-scope-badge--desktop">仅桌面</span>
                </div>
                <p className="settings-card-desc">
                  控制桌面客户端的开机自启、关闭主窗口行为及任务栏/托盘图标外观。
                </p>
                <div className="settings-pref-list">
                  <div className="settings-pref-row">
                    <div className="settings-pref-row-main">
                      <div className="settings-pref-row-title">开机自动启动 Core Service</div>
                      <p className="settings-pref-row-desc">
                        {!startupSetting.supported
                          ? "开发模式下不支持开机自启"
                          : startupCtlLoading
                            ? "正在更新…"
                            : startupSetting.enabled
                              ? "已开启：登录系统时自动启动后台服务"
                              : "已关闭：仅在打开应用时启动后台服务"}
                      </p>
                    </div>
                    <div className="settings-pref-row-control">
                      <button
                        type="button"
                        role="switch"
                        aria-label="开机自动启动 Core Service"
                        aria-checked={startupSetting.enabled}
                        onClick={onToggleStartup}
                        disabled={startupCtlLoading || !startupSetting.supported}
                        className={`startup-toggle${startupSetting.enabled ? " is-on" : ""}`}
                        title={
                          !startupSetting.supported
                            ? "当前模式不支持"
                            : startupSetting.enabled
                              ? "点击关闭开机自动启动"
                              : "点击开启开机自动启动"
                        }
                      >
                        <span className="startup-toggle-thumb" />
                      </button>
                    </div>
                  </div>

                  <div className="settings-pref-row">
                    <div className="settings-pref-row-main">
                      <div className="settings-pref-row-title">关闭窗口时保留后台</div>
                      <p className="settings-pref-row-desc">
                        {windowCloseCtlLoading
                          ? "正在更新…"
                          : windowCloseBehavior.destroyWindowOnClose
                            ? "当前：关闭即销毁（再次打开为新建窗口）"
                            : "当前：关闭仅隐藏（再次打开为恢复原窗口）"}
                      </p>
                    </div>
                    <div className="settings-pref-row-control">
                      <button
                        type="button"
                        role="switch"
                        aria-label="关闭窗口时保留后台"
                        aria-checked={!windowCloseBehavior.destroyWindowOnClose}
                        onClick={onToggleWindowClose}
                        disabled={windowCloseCtlLoading}
                        className={`startup-toggle${!windowCloseBehavior.destroyWindowOnClose ? " is-on" : ""}`}
                        title={
                          windowCloseBehavior.destroyWindowOnClose
                            ? "当前：关闭即销毁，再次打开为新建窗口。点击改为保留窗口。"
                            : "当前：关闭仅隐藏，再次打开为恢复。点击改为关闭即销毁。"
                        }
                      >
                        <span className="startup-toggle-thumb" />
                      </button>
                    </div>
                  </div>

                  <div className="settings-pref-row">
                    <div className="settings-pref-row-main">
                      <div className="settings-pref-row-title">应用图标</div>
                      <p className="settings-pref-row-desc">
                        {appIconCtlLoading ? "正在切换图标…" : "切换任务栏、系统托盘与窗口上显示的应用图标"}
                      </p>
                    </div>
                    <div className="settings-pref-row-control">
                      <select
                        className="app-icon-select"
                        aria-label="应用图标"
                        value={appIcon.appIcon}
                        onChange={(e) => onSelectAppIcon(e.target.value)}
                        disabled={appIconCtlLoading || appIconOptions.length === 0}
                        title="切换任务栏/托盘与窗口上显示的图标"
                      >
                        {appIconOptions.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              </section>

              <ComputerUseSettings coreApi={coreApi} />

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">全局呼出快捷键</h2>
                  <span className="settings-scope-badge settings-scope-badge--desktop">仅桌面</span>
                </div>
                {quickOpenGlobalShortcut ? (
                  <div className="settings-quick-open-card-body">
                    <p className="settings-card-desc">
                      主窗口已显示时：按下后切到聊天欢迎页并聚焦输入。主窗口未显示且已开启桌宠、桌宠快捷对话未打开时，第一次只打开桌宠输入框，再按一次打开主窗口。另会尝试注册备用{" "}
                      <code className="settings-code-inline">{quickOpenGlobalShortcut.secondaryAccelerator || "Control+Shift+G"}</code>
                      （与主键相同时只注册其一）。自定义须为 Electron Accelerator 格式。
                    </p>
                    <div className="settings-radio-pills" role="radiogroup" aria-label="全局新开对话主快捷键">
                      <label className={`settings-radio-pill${quickOpenPresetSelection === "shift" ? " is-selected" : ""}`}>
                        <input
                          type="radio"
                          name="flops-quick-open-preset"
                          checked={quickOpenPresetSelection === "shift"}
                          disabled={quickOpenBusy}
                          onChange={() => {
                            setQuickOpenUiMode(null);
                            applyQuickOpenPrimary("Shift+Space");
                          }}
                        />
                        <span>Shift + 空格（默认）</span>
                      </label>
                      {quickOpenDarwin ? (
                        <label className={`settings-radio-pill${quickOpenPresetSelection === "alt" ? " is-selected" : ""}`}>
                          <input
                            type="radio"
                            name="flops-quick-open-preset"
                            checked={quickOpenPresetSelection === "alt"}
                            disabled={quickOpenBusy}
                            onChange={() => {
                              setQuickOpenUiMode(null);
                              applyQuickOpenPrimary("Alt+Space");
                            }}
                          />
                          <span>Option + 空格</span>
                        </label>
                      ) : null}
                      <label className={`settings-radio-pill${quickOpenPresetSelection === "custom" ? " is-selected" : ""}`}>
                        <input
                          type="radio"
                          name="flops-quick-open-preset"
                          checked={quickOpenPresetSelection === "custom"}
                          disabled={quickOpenBusy}
                          onChange={() => {
                            setQuickOpenUiMode("custom");
                            if (quickOpenDerivedPreset === "custom") {
                              setCustomShortcutDraft(quickOpenPrimary);
                            } else {
                              setCustomShortcutDraft("");
                            }
                          }}
                        />
                        <span>自定义</span>
                      </label>
                    </div>
                    {quickOpenPresetSelection === "custom" ? (
                      <div className="settings-quick-open-custom-row">
                        <input
                          type="text"
                          className="settings-quick-open-input"
                          value={customShortcutDraft}
                          onChange={(e) => setCustomShortcutDraft(e.target.value)}
                          placeholder="例如 CommandOrControl+Shift+N"
                          disabled={quickOpenBusy}
                          spellCheck={false}
                          autoComplete="off"
                          aria-label="自定义全局快捷键（Electron Accelerator）"
                        />
                        <button
                          type="button"
                          className="app-update-check-btn"
                          disabled={quickOpenBusy}
                          onClick={() => {
                            const t = customShortcutDraft.trim();
                            if (!t) {
                              setQuickOpenErr("请填写自定义快捷键（Electron Accelerator 格式）");
                              return;
                            }
                            applyQuickOpenPrimary(t);
                          }}
                        >
                          应用
                        </button>
                      </div>
                    ) : null}
                    {quickOpenErr ? <p className="error-message settings-error">{quickOpenErr}</p> : null}
                    {quickOpenGlobalShortcut.primaryRegistered === false ? (
                      <p className="error-message settings-error">
                        当前主快捷键未能注册（可能被系统或其他应用占用），请换一组组合。
                      </p>
                    ) : null}
                    <p className="settings-card-footnote">
                      {quickOpenBusy ? "正在应用…" : `当前主键：${quickOpenPrimary}`}
                    </p>
                  </div>
                ) : (
                  <p className="settings-card-desc">正在加载快捷键设置…</p>
                )}
              </section>

              <DictationDuckingSettings />
              <TrackpadTabSwipeSettings />
              <NetworkSettings />

              <section className="settings-card">
                <div className="settings-card-head">
                  <h2 className="settings-card-title">工具与诊断</h2>
                  <span className="settings-scope-badge settings-scope-badge--desktop">仅桌面</span>
                </div>
                <p className="settings-card-desc">
                  命令行安装、本地布局缓存清理，以及输入卡顿或显卡渲染异常时的本地排查工具。
                </p>
                <div className="settings-pref-list">
                  {typeof onOpenStandaloneBrowser === "function" ? (
                    <div className="settings-pref-row">
                      <div className="settings-pref-row-main">
                        <div className="settings-pref-row-title">独立浏览器</div>
                        <p className="settings-pref-row-desc">
                          打开本机独立浏览视图（不关联对话、不发给 AI、不同步到其他设备）；退出后再次进入可继续浏览已开标签
                        </p>
                      </div>
                      <div className="settings-pref-row-control">
                        <button
                          type="button"
                          className="app-update-check-btn"
                          onClick={onOpenStandaloneBrowser}
                          title="打开本机独立浏览器"
                        >
                          打开浏览器
                        </button>
                      </div>
                    </div>
                  ) : null}
                  <div className="settings-pref-row">
                    <div className="settings-pref-row-main">
                      <div className="settings-pref-row-title">命令行 CLI</div>
                      <p className="settings-pref-row-desc">在系统默认浏览器打开 Flops 命令行工具下载页</p>
                    </div>
                    <div className="settings-pref-row-control">
                      <button
                        type="button"
                        className="app-update-check-btn"
                        onClick={handleOpenCliDownload}
                        title="在系统默认浏览器打开下载页"
                      >
                        安装 CLI
                      </button>
                    </div>
                  </div>
                  <div className="settings-pref-row">
                    <div className="settings-pref-row-main">
                      <div className="settings-pref-row-title">本地偏好缓存</div>
                      <p className="settings-pref-row-desc">重置分栏宽度、视口与视图模式等本地布局缓存，不影响账号、密钥与应用设置</p>
                    </div>
                    <div className="settings-pref-row-control">
                      <button
                        type="button"
                        className="app-update-check-btn"
                        onClick={handleClearLocalPreferences}
                        title="清空本地布局/视图偏好（分栏宽度、视口、视图模式等），恢复默认；不影响账号、密钥与应用设置"
                      >
                        清空缓存
                      </button>
                    </div>
                  </div>
                  <ComposerPerfDiagSettings />
                </div>
              </section>
            </div>
          ) : null}

          {activeSection === "deskPet" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">桌宠</h4>
              <p className="settings-section-desc">
                桌面悬浮光球。也可在系统托盘菜单中开关、重新加载。
              </p>
              {deskPetErr ? <p className="error-message settings-error">{deskPetErr}</p> : null}
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">显示桌面悬浮球</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={deskPetEnabled}
                  disabled={deskPetBusy || !deskPetLoaded || !coreApi?.deskPet?.setEnabled}
                  onClick={async () => {
                    if (!coreApi?.deskPet?.setEnabled || deskPetBusy) return;
                    setDeskPetBusy(true);
                    setDeskPetErr("");
                    try {
                      const next = !deskPetEnabled;
                      await coreApi.deskPet.setEnabled({ enabled: next });
                      setDeskPetEnabled(next);
                    } catch (e) {
                      setDeskPetErr(e?.message || String(e));
                    } finally {
                      setDeskPetBusy(false);
                    }
                  }}
                  className={`startup-toggle${deskPetEnabled ? " is-on" : ""}`}
                  title={deskPetEnabled ? "点击关闭悬浮球" : "点击显示悬浮球"}
                >
                  <span className="startup-toggle-thumb" />
                </button>
                <span className="conversation-meta startup-toggle-status">
                  {!deskPetLoaded
                    ? "加载中…"
                    : deskPetBusy
                      ? "处理中…"
                      : deskPetEnabled
                        ? "已开启"
                        : "已关闭"}
                </span>
              </div>
              <div className="startup-toggle-row" style={{ marginTop: 12 }}>
                <span className="startup-toggle-label">桌宠样式</span>
                <select
                  className="app-icon-select"
                  value={deskPetStyle}
                  disabled={deskPetBusy || !deskPetLoaded || !coreApi?.deskPet?.setStyle || deskPetStyleOptions.length === 0}
                  onChange={async (e) => {
                    const next = String(e.target.value || "").trim();
                    if (!next || next === deskPetStyle || !coreApi?.deskPet?.setStyle) return;
                    setDeskPetBusy(true);
                    setDeskPetErr("");
                    try {
                      await coreApi.deskPet.setStyle({ floatBallStyle: next });
                      if (coreApi?.deskPet?.getSettings) {
                        const r = await coreApi.deskPet.getSettings();
                        applyDeskPetSettings(r);
                      } else {
                        setDeskPetStyle(next);
                      }
                    } catch (err) {
                      setDeskPetErr(err?.message || String(err));
                    } finally {
                      setDeskPetBusy(false);
                    }
                  }}
                  title="切换桌宠视觉样式"
                >
                  {deskPetStyleOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label || opt.id}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ marginTop: 18 }}>
                <div className="startup-toggle-row" style={{ marginTop: 0 }}>
                  <span className="startup-toggle-label">桌宠尺寸</span>
                </div>
                <div className="settings-deskpet-size-range-wrap">
                  {deskPetSizeSliding ? (
                    <span
                      className="settings-deskpet-size-thumb-label"
                      style={{ left: `${deskPetSizeThumbPct}%` }}
                      aria-hidden
                    >
                      {Math.round(deskPetSize)} px
                    </span>
                  ) : null}
                  <input
                    type="range"
                    className="settings-deskpet-size-range"
                    min={deskPetMin}
                    max={deskPetMax}
                    step={1}
                    value={deskPetSize}
                    disabled={deskPetBusy || !deskPetLoaded || !coreApi?.deskPet?.setFloatBallSize}
                    onPointerDown={() => {
                      if (deskPetBusy || !deskPetLoaded || !coreApi?.deskPet?.setFloatBallSize) return;
                      setDeskPetSizeSliding(true);
                    }}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isFinite(v)) return;
                      setDeskPetSize(v);
                      if (deskPetSizeDebounceRef.current) clearTimeout(deskPetSizeDebounceRef.current);
                      deskPetSizeDebounceRef.current = setTimeout(async () => {
                        deskPetSizeDebounceRef.current = null;
                        if (!coreApi?.deskPet?.setFloatBallSize) return;
                        try {
                          await coreApi.deskPet.setFloatBallSize({ floatBallSize: v });
                          setDeskPetErr("");
                        } catch (err) {
                          setDeskPetErr(err?.message || String(err));
                        }
                      }, 450);
                    }}
                    aria-label="悬浮球边长"
                  />
                </div>
                <p className="settings-section-desc" style={{ marginTop: 10 }}>
                  小 ↔ 大（滑动后自动应用）。
                </p>
              </div>
            </section>
          ) : null}

          {activeSection === "agents" ? (
            <section className="settings-section settings-section--agents">
              <div className="settings-agents-head">
                <h4 className="settings-section-title">身份与记忆</h4>
                {agentErr ? <p className="error-message settings-error">{agentErr}</p> : null}
              </div>

              <div className="settings-agents-workspace">
                <div className="settings-agent-tabs-wrap">
                  <div className="settings-agent-tabs-line">
                    <div className="settings-agent-tab-row settings-agent-tab-row--agent-ids">
                      {agentIds.length > 0 ? (
                        agentIds.map((id) =>
                          agentReorderMode && agentIds.length > 1 ? (
                            <div
                              key={id}
                              className="settings-agent-order-row"
                              onDragOver={handleAgentRowDragOver}
                              onDrop={(ev) => handleAgentRowDrop(ev, id)}
                            >
                              <span
                                className="settings-agent-order-handle"
                                draggable
                                onDragStart={(ev) => handleAgentDragStart(ev, id)}
                                onDragEnd={handleAgentDragEnd}
                                title="拖曳排序"
                                aria-label={`拖曳排序 ${id}`}
                              >
                                <GripVertical size={14} aria-hidden />
                              </span>
                              <button
                                type="button"
                                className={`settings-agent-tab${selectedAgentId === id ? " is-active" : ""}`}
                                onClick={() => setSelectedAgentId(id)}
                              >
                                {id}
                              </button>
                            </div>
                          ) : (
                            <button
                              key={id}
                              type="button"
                              className={`settings-agent-tab${selectedAgentId === id ? " is-active" : ""}`}
                              onClick={() => setSelectedAgentId(id)}
                            >
                              {id}
                            </button>
                          ),
                        )
                      ) : (
                        <span className="conversation-meta startup-toggle-status">
                          {agentIdsLoading ? "加载 Agent 中..." : "暂无可用 Agent"}
                        </span>
                      )}
                    </div>
                    {agentIds.length > 1 ? (
                      <div className="settings-agent-tabs-head-actions">
                        {agentReorderMode ? (
                          <button
                            type="button"
                            className="settings-agent-tabs-head-icon"
                            title="完成排序"
                            aria-label="完成排序"
                            onClick={() => setAgentReorderMode(false)}
                          >
                            <Check size={13} strokeWidth={1.5} aria-hidden />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="settings-agent-tabs-head-icon"
                            title="调整顺序"
                            aria-label="调整顺序"
                            onClick={() => setAgentReorderMode(true)}
                          >
                            <ArrowUpDown size={13} strokeWidth={1.5} aria-hidden />
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="settings-agent-tabs-wrap settings-agent-tabs-wrap--file">
                  <div className="settings-agent-tab-row">
                    {[
                      ["basic", "SOUL"],
                      ["memory-long", "长期记忆"],
                      ["memory-recent", "近期记忆"],
                      ["memory-day", "每日记忆"],
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className={`settings-agent-tab${agentFileTab === id ? " is-active" : ""}`}
                        onClick={() => setAgentFileTab(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="settings-agent-editor-body">
                  {agentFileTab === "basic" ? (
                    <>
                      {resourceStatus(profile, "名称")}
                      <div className="settings-agent-basic-fields">
                        <div className="settings-agent-profile-grid">
                          <label className="settings-agent-field">
                            <span className="settings-agent-field-label">显示名</span>
                            <input
                              type="text"
                              className="app-icon-select"
                              disabled={!selectedAgentId || profile.status !== "ready"}
                              value={displayName}
                              onChange={(e) => profile.update({ ...profile.value, display_name: e.target.value })}
                              placeholder="默认如 FLOPS"
                              maxLength={AGENT_NAME_MAX}
                            />
                          </label>
                          <label className="settings-agent-field">
                            <span className="settings-agent-field-label">称呼名</span>
                            <input
                              type="text"
                              className="app-icon-select"
                              disabled={!selectedAgentId || profile.status !== "ready"}
                              value={callName}
                              onChange={(e) => profile.update({ ...profile.value, call_name: e.target.value })}
                              placeholder="例如：小智"
                              maxLength={AGENT_NAME_MAX}
                            />
                          </label>
                        </div>
                      </div>
                      {resourceStatus(soul, "SOUL")}
                      <textarea
                        className="settings-agent-editor settings-agent-code-editor"
                        disabled={!selectedAgentId || soul.status !== "ready"}
                        value={soulText}
                        onChange={(e) => soul.update(e.target.value)}
                        placeholder="SOUL.md"
                        maxLength={soulMax + 500}
                        spellCheck={false}
                      />
                    </>
                  ) : null}
                  {agentFileTab === "memory-long" ? (
                    <>
                      {resourceStatus(longMemory, "长期记忆")}
                      <textarea
                        className="settings-agent-editor settings-agent-code-editor"
                        disabled={!selectedAgentId || longMemory.status !== "ready"}
                        value={memoryLongText}
                        onChange={(e) => longMemory.update(e.target.value)}
                        placeholder="MEMORY.md（长期记忆）"
                        maxLength={memoryLongMax + 500}
                        spellCheck={false}
                      />
                    </>
                  ) : null}
                  {agentFileTab === "memory-recent" ? (
                    <>
                      {resourceStatus(recent, "近期记忆")}
                      <textarea
                        className="settings-agent-editor settings-agent-code-editor"
                        disabled={!selectedAgentId || recent.status !== "ready"}
                        value={memoryRecentText}
                        onChange={(e) => recent.update(e.target.value)}
                        placeholder="MEMORY_RECENT.md（近期记忆）"
                        maxLength={memoryRecentMax + 500}
                        spellCheck={false}
                      />
                    </>
                  ) : null}
                  {agentFileTab === "memory-day" ? (
                    <>
                      <div className="settings-agent-day-strip">
                        <div className="settings-agent-tab-row settings-agent-day-row">
                          {memoryDayCandidates.map((dt) => (
                            <button
                              key={dt}
                              type="button"
                              className={`settings-agent-tab settings-agent-tab--day${memoryDayDate === dt ? " is-active" : ""}`}
                              onClick={() => void switchDayMemory(dt)}
                            >
                              {dt.slice(5)}
                            </button>
                          ))}
                        </div>
                      </div>
                      {resourceStatus(day, "每日记忆")}
                      <textarea
                        className="settings-agent-editor settings-agent-code-editor"
                        disabled={!selectedAgentId || day.status !== "ready"}
                        value={memoryDayText}
                        onChange={(e) => day.update(e.target.value)}
                        placeholder={`memory/${memoryDayDate || "YYYY-MM-DD"}.md`}
                        maxLength={memoryDayMax + 500}
                        spellCheck={false}
                      />
                    </>
                  ) : null}
                </div>
              </div>

              <div className="settings-agents-footer">
                {agentMemory.error ? <div role="alert">{agentMemory.error}</div> : null}
                <div className="startup-toggle-row settings-agents-footer-row">
                  <span className="conversation-meta startup-toggle-status">
                    {agentFooterPrimaryText}
                    {agentSaveLoading ? " · 保存中..." : ""}
                    {agentSaveOk ? " · 已保存" : ""}
                  </span>
                  <div className="settings-agents-footer-actions">
                    {hasAgentDraftChanges ? (
                      <button
                        type="button"
                        className="settings-refresh-usage settings-refresh-usage-ghost"
                        onClick={handleResetAgentDraft}
                        disabled={agentSaveLoading}
                      >
                        取消
                      </button>
                    ) : null}
                    {hasAgentDraftChanges ? (
                      <button
                        type="button"
                        className="settings-refresh-usage"
                        onClick={() => void saveAgentsMemory()}
                        disabled={!selectedAgentId || agentSaveLoading}
                      >
                        保存
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </section>
          ) : null}

          {activeSection === "skills" ? (
            <SettingsSkillsHub coreApi={coreApi} onGoToExecutorTab={onGoToExecutorTab} session={session} />
          ) : null}

          {activeSection === "usage" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">用量统计（参考）</h4>
              <p className="settings-section-desc">
                与对话页的用量显示共用同一份服务端数据，可在此完整查看汇总。是否在对话中显示用量、以及金额货币，均在「偏好设置」中调整。
              </p>
              <button
                type="button"
                className="settings-refresh-usage"
                onClick={onRefreshUsageSummary}
                disabled={usageSummaryLoading}
              >
                {usageSummaryLoading ? "刷新中…" : "刷新"}
              </button>
              <div className="settings-usage-body">
                <UsageStatsPanel
                  usageCurrencyDisplay={usageCurrencyDisplay}
                  usageSummary={usageSummary}
                  loading={usageSummaryLoading}
                  error={usageSummaryError}
                  noteClassName="usage-stats-note"
                  sectionClassName="usage-stats-section"
                  labelClassName="usage-stats-label"
                  listClassName="usage-stats-list"
                  dailyClassName="usage-stats-daily"
                  monthClassName="usage-stats-month"
                  dateClassName="usage-stats-date"
                  numsClassName="usage-stats-nums"
                  mutedClassName="usage-stats-muted"
                  errClassName="usage-stats-err"
                />
              </div>
            </section>
          ) : null}

          {activeSection === "updates" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">应用更新</h4>
              {clientOutdated ? (
                <div
                  className="app-update-banner"
                  style={{
                    margin: "0 0 12px",
                    padding: "10px 14px",
                    borderRadius: 8,
                    background: "rgba(220, 38, 38, 0.12)",
                    border: "1px solid rgba(220, 38, 38, 0.45)",
                    color: "var(--text-primary, #111)",
                    fontSize: 13,
                    lineHeight: 1.55,
                  }}
                >
                  服务器已不再支持当前版本
                  {clientOutdated.reported ? ` ${clientOutdated.reported}` : ""}
                  {clientOutdated.min ? `（要求 ≥ ${clientOutdated.min}）` : ""}
                  ，请点击下方"检查更新"下载新版本。
                </div>
              ) : null}
              <div className="startup-toggle-row app-update-row">
                <span className="startup-toggle-label">当前版本</span>
                <span className="conversation-meta app-update-version">
                  {appVersion ? appVersion : "—"}
                </span>
                <button
                  type="button"
                  className="app-update-check-btn"
                  onClick={onCheckForUpdates}
                  disabled={updateStatus === "checking" || updateStatus === "downloading"}
                  title="检查是否有新版本"
                >
                  {updateStatus === "checking" ? "检查中…" : "检查更新"}
                </button>
                {updateStatus !== "idle" || updateError ? (
                  <span className="conversation-meta startup-toggle-status app-update-status">
                    {updateStatus === "checking" ? "正在检查…" : null}
                    {updateStatus === "up-to-date" ? "已是最新版" : null}
                    {updateStatus === "available"
                      ? `发现新版本 ${updateNewVersion}，正在下载…`
                      : null}
                    {updateStatus === "downloading"
                      ? `下载中 ${Math.round(updateProgress)}%`
                      : null}
                    {updateStatus === "downloaded" ? "新版本已就绪" : null}
                    {updateStatus === "error" && updateError ? updateError : null}
                  </span>
                ) : null}
                {updateStatus === "downloaded" ? (
                  <button
                    type="button"
                    className="app-update-install-btn"
                    onClick={onQuitAndInstall}
                    title="立即重启并安装新版本"
                  >
                    安装并重启
                  </button>
                ) : null}
              </div>
              <div className="version-history-section">
                <div className="version-history-header">
                  <button
                    type="button"
                    className="version-history-toggle"
                    onClick={() => {
                      const next = !versionHistoryExpanded;
                      onVersionHistoryExpandToggle(next);
                      if (next && versionHistory.length === 0) {
                        onLoadVersionHistory();
                      }
                    }}
                    title={versionHistoryExpanded ? "点击收起" : "点击展开"}
                  >
                    <span
                      className={`version-history-chevron${!versionHistoryExpanded ? " is-expanded" : ""}`}
                    />
                    <h5 className="version-history-title">
                      历史版本
                      {versionHistory.length > 0 ? ` (${versionHistory.length})` : ""}
                    </h5>
                  </button>
                  {versionHistoryExpanded ? (
                    <button
                      type="button"
                      className="version-history-refresh-btn"
                      onClick={onLoadVersionHistory}
                      disabled={versionHistoryLoading}
                      title="刷新列表"
                    >
                      <RefreshCw
                        size={16}
                        className={
                          versionHistoryLoading
                            ? "version-history-refresh-icon spinning"
                            : "version-history-refresh-icon"
                        }
                      />
                    </button>
                  ) : null}
                </div>
                {versionHistoryError ? (
                  <p className="error-message settings-error">{versionHistoryError}</p>
                ) : null}
                {versionHistoryExpanded ? (
                  <div className="version-history-list">
                    <div className="version-history-item is-current">
                      <div className="version-history-item-info">
                        <span className="version-history-version">
                          v{appVersion}
                          <span className="version-history-current-badge">当前</span>
                        </span>
                        <span className="version-history-meta">当前安装的版本</span>
                      </div>
                      <div className="version-history-item-actions" />
                      {bundledManifest?.bundled_core_version ? (
                        <p className="conversation-meta version-core-meta">
                          随包 Core：v{bundledManifest.bundled_core_version}
                        </p>
                      ) : null}
                      {runtimeInfo?.core_version ? (
                        <p className="conversation-meta version-core-meta">
                          {["retrying", "unknown"].includes(runtimeInfo.details_state) ? "上次读取的 Core 版本" : "当前运行 Core"}：v{runtimeInfo.core_version}
                        </p>
                      ) : null}
                      {bundledManifest?.core_changelog_entry?.changes?.length ? (
                        <div className="version-item-changelog">
                          <button
                            type="button"
                            className="version-changelog-toggle"
                            onClick={() =>
                              onExpandedChangelogVersionChange(
                                expandedChangelogVersion === "__core_bundled__" ? null : "__core_bundled__",
                              )
                            }
                            title={
                              expandedChangelogVersion === "__core_bundled__" ? "点击收起" : "点击展开"
                            }
                          >
                            <span className="version-changelog-chevron">
                              {expandedChangelogVersion === "__core_bundled__" ? (
                                <ChevronDown size={16} />
                              ) : (
                                <ChevronRight size={16} />
                              )}
                            </span>
                            随包 Core 更新说明
                          </button>
                          {expandedChangelogVersion === "__core_bundled__" ? (
                            <ul className="changelog-changes">
                              {(bundledManifest.core_changelog_entry.changes || []).map((line, i) => (
                                <li key={i} className="changelog-change-item">
                                  {line}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                      {changelogByVersion[appVersion] ? (
                        <div className="version-item-changelog">
                          <button
                            type="button"
                            className="version-changelog-toggle"
                            onClick={() =>
                              onExpandedChangelogVersionChange(
                                expandedChangelogVersion === appVersion ? null : appVersion,
                              )
                            }
                            title={
                              expandedChangelogVersion === appVersion ? "点击收起" : "点击展开"
                            }
                          >
                            <span className="version-changelog-chevron">
                              {expandedChangelogVersion === appVersion ? (
                                <ChevronDown size={16} />
                              ) : (
                                <ChevronRight size={16} />
                              )}
                            </span>
                            更新说明
                          </button>
                          {expandedChangelogVersion === appVersion ? (
                            <ul
                              className="changelog-changes"
                              onDoubleClick={() =>
                                onOpenWelcomeDialog(appVersion, true)
                              }
                              title="双击弹出更新说明弹窗"
                            >
                              {(changelogByVersion[appVersion].changes || []).map((line, i) => (
                                <li key={i} className="changelog-change-item">
                                  {line}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    {versionHistoryLoading && versionHistory.length === 0 ? (
                      <p className="settings-section-desc">加载中…</p>
                    ) : null}
                    {!versionHistoryLoading && versionHistory.length > 0
                      ? versionHistory
                          .filter((rel) => rel.version !== appVersion)
                          .map((rel) => {
                            const isDownloading = downloadingVersion === rel.version;
                            const entry = changelogByVersion[rel.version];
                            const linesFromServer = linesFromArtifactChangelog(
                              rel.artifact_changelog,
                              rel.version,
                            );
                            const displayLines =
                              entry?.changes?.length > 0 ? entry.changes : linesFromServer;
                            const coreBlocks = Array.isArray(rel.core_changelog) ? rel.core_changelog : [];
                            let coreLines = [];
                            const bcvRel = rel.bundled_core_version;
                            if (bcvRel) {
                              const hit = coreBlocks.find((c) => c && String(c.version) === String(bcvRel));
                              coreLines = Array.isArray(hit?.changes) ? hit.changes : [];
                            } else if (
                              coreBlocks.length === 1 &&
                              Array.isArray(coreBlocks[0]?.changes)
                            ) {
                              coreLines = coreBlocks[0].changes;
                            }
                            return (
                              <div
                                key={`${rel.version}-${rel.platform}`}
                                className="version-history-item"
                              >
                                <div className="version-history-item-info">
                                  <span className="version-history-version">
                                    v{rel.version}
                                  </span>
                                  <span className="version-history-meta">
                                    {rel.platform_label || rel.platform}
                                    {rel.uploaded_at
                                      ? ` · ${rel.uploaded_at.slice(0, 10)}`
                                      : ""}
                                    {rel.size
                                      ? ` · ${(rel.size / 1024 / 1024).toFixed(1)} MB`
                                      : ""}
                                    {rel.bundled_core_version
                                      ? ` · 随包 Core ${rel.bundled_core_version}`
                                      : ""}
                                  </span>
                                </div>
                                <div className="version-history-item-actions">
                                  {isDownloading ? (
                                    <span className="version-history-downloading">
                                      下载中 {downloadingPercent}%
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="version-history-install-btn"
                                      onClick={() =>
                                        onDownloadVersion(rel.version, rel.filename)
                                      }
                                      disabled={!!downloadingVersion}
                                      title={`下载并安装 v${rel.version}`}
                                    >
                                      安装此版本
                                    </button>
                                  )}
                                </div>
                                {displayLines.length > 0 || coreLines.length > 0 ? (
                                  <div className="version-item-changelog">
                                    {displayLines.length > 0 ? (
                                      <>
                                        <button
                                          type="button"
                                          className="version-changelog-toggle"
                                          onClick={() =>
                                            onExpandedChangelogVersionChange(
                                              expandedChangelogVersion === rel.version
                                                ? null
                                                : rel.version,
                                            )
                                          }
                                          title={
                                            expandedChangelogVersion === rel.version
                                              ? "点击收起"
                                              : "点击展开"
                                          }
                                        >
                                          <span className="version-changelog-chevron">
                                            {expandedChangelogVersion === rel.version ? (
                                              <ChevronDown size={16} />
                                            ) : (
                                              <ChevronRight size={16} />
                                            )}
                                          </span>
                                          更新说明
                                        </button>
                                        {expandedChangelogVersion === rel.version ? (
                                          <ul
                                            className="changelog-changes"
                                            onDoubleClick={() =>
                                              onOpenWelcomeDialog(rel.version, true)
                                            }
                                            title="双击弹出更新说明弹窗"
                                          >
                                            {displayLines.map((line, i) => (
                                              <li key={i} className="changelog-change-item">
                                                {line}
                                              </li>
                                            ))}
                                          </ul>
                                        ) : null}
                                      </>
                                    ) : null}
                                    {coreLines.length > 0 ? (
                                      <>
                                        <button
                                          type="button"
                                          className="version-changelog-toggle"
                                          onClick={() =>
                                            onExpandedChangelogVersionChange(
                                              expandedChangelogVersion === `${rel.version}:core`
                                                ? null
                                                : `${rel.version}:core`,
                                            )
                                          }
                                          title={
                                            expandedChangelogVersion === `${rel.version}:core`
                                              ? "点击收起"
                                              : "点击展开"
                                          }
                                        >
                                          <span className="version-changelog-chevron">
                                            {expandedChangelogVersion === `${rel.version}:core` ? (
                                              <ChevronDown size={16} />
                                            ) : (
                                              <ChevronRight size={16} />
                                            )}
                                          </span>
                                          随包 Core 更新说明
                                        </button>
                                        {expandedChangelogVersion === `${rel.version}:core` ? (
                                          <ul className="changelog-changes">
                                            {coreLines.map((line, i) => (
                                              <li key={`c-${i}`} className="changelog-change-item">
                                                {line}
                                              </li>
                                            ))}
                                          </ul>
                                        ) : null}
                                      </>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })
                      : null}
                    {!versionHistoryLoading && versionHistory.length === 0 ? (
                      <p className="settings-section-desc">暂无已发布版本。</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {activeSection === "account" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">账号</h4>
              <p className="settings-section-desc">
                管理头像、昵称、登录密码与各设备登录会话；与 Flops Web 使用同一套后端。
              </p>
              {accountProfileLoading && accountProfile == null ? (
                <p className="settings-section-desc">加载中…</p>
              ) : null}
              {accountProfileError ? <p className="error-message settings-error">{accountProfileError}</p> : null}
              <div className="settings-account-overview">
                <div className="settings-account-avatar-wrap" aria-hidden>
                  {accountProfile?.avatarUrl ? (
                    <img
                      className="settings-account-avatar-img"
                      src={accountProfile.avatarUrl}
                      alt=""
                    />
                  ) : (
                    <div className="settings-account-avatar-placeholder" aria-hidden>
                      {(() => {
                        const n = accountProfile?.nickname?.trim();
                        if (n) return n.slice(0, 1).toUpperCase();
                        const uid = session?.user_id != null ? String(session.user_id) : "";
                        return uid ? uid.slice(0, 1).toUpperCase() : "?";
                      })()}
                    </div>
                  )}
                </div>
                <div className="settings-account-meta">
                  <div className="settings-account-name">
                    {accountProfile?.nickname?.trim() ? accountProfile.nickname : "未设置昵称"}
                    {hasLocalKUser() ? (
                      <span
                        className="settings-account-name-lock"
                        title="安全设备：本机持有加密主密钥（K_user），具备加密通讯能力，可创建端到端加密对话。"
                        aria-label="安全设备 — 具备加密通讯能力"
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                        </svg>
                      </span>
                    ) : null}
                  </div>
                  <div className="settings-account-id">
                    <span className="settings-account-id-label">用户 ID</span>
                    <code>{session?.user_id != null ? String(session.user_id) : "—"}</code>
                  </div>
                </div>
              </div>
              <div className="settings-account-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={!editProfileModalUser}
                  onClick={() => setEditProfileOpen(true)}
                >
                  编辑资料
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={!session?.user_id}
                  onClick={() => setChangePasswordOpen(true)}
                >
                  修改密码
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={!session?.user_id}
                  onClick={() => setAccountSecurityOpen(true)}
                >
                  账号与安全
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!onLogout}
                  onClick={() => {
                    if (!window.confirm("确定在本设备退出登录？")) return;
                    onLogout?.();
                  }}
                >
                  退出登录
                </button>
              </div>
            </section>
          ) : null}

          {activeSection === "devices" ? (
            <DeviceManagementPanel
              coreApi={coreApi}
              runtimeUp={runtimeUp}
              timeZone={timeZone}
              localDeviceId={runtimeInfo?.device?.device_id || session?.device_id || ""}
              onRefreshRuntimeInfo={onRefreshRuntimeInfo}
              onGoToExecutorTab={() => onSectionChange("executor")}
            />
          ) : null}

          {activeSection === "executor" ? (
            <section className="settings-section settings-section--executor">
              <h4 className="settings-section-title">Executor</h4>
              <p className="settings-section-desc settings-section-desc--executor-lead">
                本机作为执行端：与对话侧配合的 Core 状态、可手动启停与路径策略。
              </p>
              <ExecuterTab
                coreApi={coreApi}
                session={session}
                runtimeInfo={runtimeInfo}
                runtimeUp={runtimeUp}
                executorConfigLoading={executorConfigLoading}
                executorConfigSaveLoading={executorConfigSaveLoading}
                executorWorkspaceRoot={executorWorkspaceRoot}
                onExecutorWorkspaceChange={onExecutorWorkspaceChange}
                onExecutorWorkspaceBlur={onExecutorWorkspaceBlur}
                executorAllowOutside={executorAllowOutside}
                onExecutorAllowOutsideToggle={onExecutorAllowOutsideToggle}
                executorConfigSaveError={executorConfigSaveError}
                onExecutorDeviceNameSave={onExecutorDeviceNameSave}
                workspacePlaceholder={executorWorkspacePlaceholder}
                onRuntimeStart={onRuntimeStart}
                onRuntimeRestart={onRuntimeRestart}
                onRuntimeStop={onRuntimeStop}
                onRefreshRuntimeInfo={onRefreshRuntimeInfo}
                runtimeCtlLoading={runtimeCtlLoading}
                runtimeInfoRefreshing={runtimeInfoRefreshing}
                runtimeControlError={runtimeControlError}
              />
              <div className="executor-devices-redirect">
                <p className="executor-devices-redirect-text">
                  多设备查看、改名与账号共享已统一移至「设备管理」标签页。
                </p>
                <button
                  type="button"
                  className="app-update-check-btn"
                  onClick={() => onSectionChange("devices")}
                >
                  前往设备管理
                </button>
              </div>
            </section>
          ) : null}
        </div>
        </div>
        <EditProfileModal
          open={editProfileOpen}
          onClose={() => setEditProfileOpen(false)}
          user={editProfileModalUser}
          onSaved={() => {
            loadAccountProfile();
          }}
        />
        <ChangePasswordModal
          open={changePasswordOpen}
          onClose={() => setChangePasswordOpen(false)}
          userId={session?.user_id != null ? String(session.user_id) : ""}
          onSuccess={() => setChangePasswordOpen(false)}
        />
        <AccountSecurityModal
          open={accountSecurityOpen}
          onClose={() => setAccountSecurityOpen(false)}
          userId={session?.user_id != null ? String(session.user_id) : ""}
          onRevokedCurrentSession={async () => {
            setAccountSecurityOpen(false);
            await onLogout?.();
          }}
        />
      </div>
    </div>
  );
}
