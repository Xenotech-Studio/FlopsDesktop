import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpDown,
  BrainCog,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  GripVertical,
  PawPrint,
  Monitor,
  RefreshCw,
  SlidersHorizontal,
  User,
  Zap,
} from "lucide-react";
import {
  USAGE_CURRENCY_USD,
  USAGE_CURRENCY_CNY,
  USAGE_CURRENCY_BOTH,
} from "../constants/pricingDisplay.js";
import {
  groupModelsByProvider,
  getAllowlistProviderKeyFromModelId,
  providerKeyLabel,
} from "../utils/models.js";
import UsageStatsPanel from "./UsageStatsPanel.jsx";
import SettingsSkillsHub from "./SettingsSkillsHub.jsx";
import ExecuterTab from "./ExecuterTab.jsx";
import EditProfileModal from "./userAuth/EditProfileModal.jsx";
import ChangePasswordModal from "./userAuth/ChangePasswordModal.jsx";
import AccountSecurityModal from "./userAuth/AccountSecurityModal.jsx";

/** 与 FlopsWeb `Settings.jsx` 对齐：显示名/称呼名长度上限 */
const AGENT_NAME_MAX = 64;
const DEFAULT_SOUL_MAX = 32000;
const DEFAULT_MEMORY_LONG_MAX = 32000;
const DEFAULT_MEMORY_RECENT_MAX = 12000;
const DEFAULT_MEMORY_DAY_MAX = 8000;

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

function readMaxChars(res, fallback) {
  const n = res?.max_chars;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export default function SettingsTab({
  coreApi,
  activeSection,
  onSectionChange,
  // models
  showModelPriceInDropdown,
  onShowModelPriceChange,
  allowlistSaveError,
  modelConfigForSettings,
  allowlistSelectedIds,
  allowlistProviderKeys,
  onAllowlistProviderKeyToggle,
  onAllowlistModelToggle,
  allowlistProvidersExpanded,
  onAllowlistProviderToggle,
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
  runtimeInfo,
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
  usageCurrencyDisplay,
  onUsageCurrencyDisplayChange,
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

  const [agentIds, setAgentIds] = useState([]);
  const [agentReorderMode, setAgentReorderMode] = useState(false);
  const [agentIdsLoading, setAgentIdsLoading] = useState(false);
  const [agentErr, setAgentErr] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [agentFileTab, setAgentFileTab] = useState("basic");
  const [displayName, setDisplayName] = useState("");
  const [callName, setCallName] = useState("");
  const [profileSaving, setProfileSaving] = useState(false);
  const [soulText, setSoulText] = useState("");
  const [memoryLongText, setMemoryLongText] = useState("");
  const [memoryRecentText, setMemoryRecentText] = useState("");
  const [memoryDayText, setMemoryDayText] = useState("");
  const [memoryDayDate, setMemoryDayDate] = useState("");
  const [agentSaveLoading, setAgentSaveLoading] = useState(false);
  const [agentSaveOk, setAgentSaveOk] = useState(false);
  const [agentDraftBase, setAgentDraftBase] = useState(null);
  const [soulMax, setSoulMax] = useState(DEFAULT_SOUL_MAX);
  const [memoryLongMax, setMemoryLongMax] = useState(DEFAULT_MEMORY_LONG_MAX);
  const [memoryRecentMax, setMemoryRecentMax] = useState(DEFAULT_MEMORY_RECENT_MAX);
  const [memoryDayMax, setMemoryDayMax] = useState(DEFAULT_MEMORY_DAY_MAX);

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
    const out = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      out.push(`${y}-${m}-${day}`);
    }
    return out;
  }, []);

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

  const loadAgentFiles = useCallback(async () => {
    if (!selectedAgentId || !coreApi?.getAgentFile) return;
    setAgentErr("");
    const today = memoryDayCandidates[0] || "";
    try {
      const [soul, longMem, recentMem, dayMem, profile] = await Promise.all([
        coreApi.getAgentFile({ file: `${selectedAgentId}/SOUL.md` }),
        coreApi.getAgentFile({ file: `${selectedAgentId}/MEMORY.md` }),
        coreApi.getAgentFile({ file: `${selectedAgentId}/MEMORY_RECENT.md` }),
        coreApi.getAgentFile({ file: `${selectedAgentId}/memory/${today}.md` }),
        coreApi.getAgentProfile ? coreApi.getAgentProfile({ agent_id: selectedAgentId }) : Promise.resolve({}),
      ]);
      setSoulText(typeof soul?.content === "string" ? soul.content : "");
      setSoulMax(readMaxChars(soul, DEFAULT_SOUL_MAX));
      setMemoryLongText(typeof longMem?.content === "string" ? longMem.content : "");
      setMemoryLongMax(readMaxChars(longMem, DEFAULT_MEMORY_LONG_MAX));
      setMemoryRecentText(typeof recentMem?.content === "string" ? recentMem.content : "");
      setMemoryRecentMax(readMaxChars(recentMem, DEFAULT_MEMORY_RECENT_MAX));
      setMemoryDayText(typeof dayMem?.content === "string" ? dayMem.content : "");
      setMemoryDayMax(readMaxChars(dayMem, DEFAULT_MEMORY_DAY_MAX));
      setMemoryDayDate(today);
      setDisplayName(typeof profile?.display_name === "string" ? profile.display_name : "");
      setCallName(typeof profile?.call_name === "string" ? profile.call_name : "");
      setAgentDraftBase({
        soulText: typeof soul?.content === "string" ? soul.content : "",
        memoryLongText: typeof longMem?.content === "string" ? longMem.content : "",
        memoryRecentText: typeof recentMem?.content === "string" ? recentMem.content : "",
        memoryDayText: typeof dayMem?.content === "string" ? dayMem.content : "",
        memoryDayDate: today,
        displayName: typeof profile?.display_name === "string" ? profile.display_name : "",
        callName: typeof profile?.call_name === "string" ? profile.call_name : "",
      });
    } catch (e) {
      setAgentErr(e?.message || String(e));
    }
  }, [coreApi, selectedAgentId, memoryDayCandidates]);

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
    if (activeSection !== "agents" || !selectedAgentId) return;
    loadAgentFiles();
  }, [activeSection, selectedAgentId, loadAgentFiles]);

  useEffect(() => {
    if (activeSection !== "agents") return;
    const aid = String(initialAgentId || "").trim();
    if (!aid) return;
    setSelectedAgentId(aid);
    setAgentFileTab("memory-long");
  }, [activeSection, initialAgentId, focusAgentsToken]);

  const saveAgentsMemory = useCallback(async () => {
    if (!selectedAgentId || !coreApi?.setAgentFile) return;
    setAgentSaveLoading(true);
    setAgentErr("");
    setAgentSaveOk(false);
    try {
      await coreApi.setAgentFile({ file: `${selectedAgentId}/SOUL.md`, content: soulText });
      await coreApi.setAgentFile({ file: `${selectedAgentId}/MEMORY.md`, content: memoryLongText });
      await coreApi.setAgentFile({ file: `${selectedAgentId}/MEMORY_RECENT.md`, content: memoryRecentText });
      if (memoryDayDate) {
        await coreApi.setAgentFile({
          file: `${selectedAgentId}/memory/${memoryDayDate}.md`,
          content: memoryDayText,
        });
      }
      if (coreApi?.setAgentProfile) {
        setProfileSaving(true);
        await coreApi.setAgentProfile({
          agent_id: selectedAgentId,
          display_name: displayName,
          call_name: callName,
        });
      }
      setAgentDraftBase({
        soulText,
        memoryLongText,
        memoryRecentText,
        memoryDayText,
        memoryDayDate,
        displayName,
        callName,
      });
      setAgentSaveOk(true);
      setTimeout(() => setAgentSaveOk(false), 1800);
    } catch (e) {
      setAgentErr(e?.message || String(e));
    } finally {
      setProfileSaving(false);
      setAgentSaveLoading(false);
    }
  }, [
    coreApi,
    selectedAgentId,
    soulText,
    memoryLongText,
    memoryRecentText,
    memoryDayDate,
    memoryDayText,
    displayName,
    callName,
  ]);

  const switchDayMemory = useCallback(
    async (dt) => {
      if (!selectedAgentId || !coreApi?.getAgentFile || !dt || dt === memoryDayDate) return;
      setAgentErr("");
      try {
        const res = await coreApi.getAgentFile({ file: `${selectedAgentId}/memory/${dt}.md` });
        setMemoryDayDate(dt);
        setMemoryDayMax(readMaxChars(res, DEFAULT_MEMORY_DAY_MAX));
        const nextText = typeof res?.content === "string" ? res.content : "";
        setMemoryDayText(nextText);
        setAgentDraftBase((prev) =>
          prev
            ? {
                ...prev,
                memoryDayDate: dt,
                memoryDayText: nextText,
              }
            : prev,
        );
      } catch (e) {
        setAgentErr(e?.message || String(e));
      }
    },
    [coreApi, selectedAgentId, memoryDayDate],
  );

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

  /** 侧栏图标与 FlopsWeb `SETTINGS_SECTIONS` 对齐：同类目用同一 lucide 图标 */
  const sections = [
    { id: "general", label: "常规", Icon: SlidersHorizontal },
    { id: "models", label: "模型", Icon: Cpu },
    { id: "usage", label: "用量统计", Icon: ChartColumn },
    { id: "agents", label: "身份与记忆", Icon: BrainCog },
    { id: "deskPet", label: "桌宠", Icon: PawPrint },
    { id: "skills", label: "技能", Icon: Zap },
    { id: "updates", label: "应用更新", Icon: Download },
    { id: "account", label: "账号", Icon: User },
  ];

  const hasAgentDraftChanges = useMemo(() => {
    if (!agentDraftBase) return false;
    return (
      soulText !== agentDraftBase.soulText ||
      memoryLongText !== agentDraftBase.memoryLongText ||
      memoryRecentText !== agentDraftBase.memoryRecentText ||
      memoryDayText !== agentDraftBase.memoryDayText ||
      memoryDayDate !== agentDraftBase.memoryDayDate ||
      displayName !== agentDraftBase.displayName ||
      callName !== agentDraftBase.callName
    );
  }, [
    agentDraftBase,
    soulText,
    memoryLongText,
    memoryRecentText,
    memoryDayText,
    memoryDayDate,
    displayName,
    callName,
  ]);

  const handleResetAgentDraft = useCallback(() => {
    if (!agentDraftBase) return;
    setSoulText(agentDraftBase.soulText);
    setMemoryLongText(agentDraftBase.memoryLongText);
    setMemoryRecentText(agentDraftBase.memoryRecentText);
    setMemoryDayText(agentDraftBase.memoryDayText);
    setMemoryDayDate(agentDraftBase.memoryDayDate);
    setDisplayName(agentDraftBase.displayName);
    setCallName(agentDraftBase.callName);
    setAgentSaveOk(false);
    setAgentErr("");
  }, [agentDraftBase]);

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

  return (
    <div className="settings-page">
      <nav className="settings-sidebar" aria-label="设置分区">
        <h3 className="settings-sidebar-title">设置</h3>
        <div className="settings-sidebar-main">
          <ul className="settings-sidebar-list">
            {sections.map((item) => {
              const SidebarIcon = item.Icon;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`settings-sidebar-item${activeSection === item.id ? " is-active" : ""}`}
                    onClick={() => onSectionChange(item.id)}
                  >
                    <span className="settings-sidebar-item-icon" aria-hidden>
                      <SidebarIcon size={16} strokeWidth={2} />
                    </span>
                    <span className="settings-sidebar-item-label">{item.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="settings-sidebar-footer">
          <ul className="settings-sidebar-list">
            <li>
              <button
                type="button"
                className={`settings-sidebar-item${activeSection === "executor" ? " is-active" : ""}`}
                onClick={() => onSectionChange("executor")}
              >
                <span className="settings-sidebar-item-icon" aria-hidden>
                  <Monitor size={16} strokeWidth={2} />
                </span>
                <span className="settings-sidebar-item-label">Executor</span>
              </button>
            </li>
          </ul>
        </div>
      </nav>
      <div className={`settings-main${activeSection === "agents" ? " settings-main--agents" : ""}`}>
        <div className="settings-sections">
          {activeSection === "models" ? (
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
                    const groups = groupModelsByProvider(allModels);
                    const catalog = modelConfigForSettings.allowlist_provider_catalog || [];
                    const orderKeys =
                      catalog.length > 0
                        ? catalog.map((e) => e && e.key).filter(Boolean)
                        : [...new Set(Object.keys(groups))].sort();
                    const priceRefMap = modelConfigForSettings.model_price_reference || {};
                    const renderRow = (label, modelId) => {
                      const checked = allowlistSelectedIds.includes(modelId);
                      const vendorAllowed = (allowlistProviderKeys || []).includes(
                        getAllowlistProviderKeyFromModelId(modelId),
                      );
                      const priceRef = priceRefMap[modelId];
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
                          <span className="allowlist-price-wrap">
                            {isFree ? (
                              <span className="allowlist-price-badge is-free">免费</span>
                            ) : priceObj ? (
                              <span className="allowlist-price-badge">
                                入 ${priceObj.input} · 出 ${priceObj.output} /M
                              </span>
                            ) : null}
                          </span>
                        </label>
                      );
                    };
                    return orderKeys.map((providerKey) => {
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
                          </div>
                          {isExpanded ? (
                            <div className="allowlist-checkbox-list allowlist-provider-body">
                              {entries.map(([label, modelId]) => renderRow(label, modelId))}
                            </div>
                          ) : null}
                        </div>
                      );
                    });
                  })()}
                </>
              )}
            </section>
          ) : null}

          {activeSection === "general" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">常规</h4>
              <p className="settings-section-desc">选择浅色、深色，或与系统外观一致。</p>
              <div className="settings-checkbox-row settings-usage-currency-row">
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="flops-appearance-mode"
                    checked={appearanceMode === "system"}
                    onChange={() => onAppearanceModeChange?.("system")}
                  />
                  <span>跟随系统</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="flops-appearance-mode"
                    checked={appearanceMode === "light"}
                    onChange={() => onAppearanceModeChange?.("light")}
                  />
                  <span>浅色</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="flops-appearance-mode"
                    checked={appearanceMode === "dark"}
                    onChange={() => onAppearanceModeChange?.("dark")}
                  />
                  <span>深色</span>
                </label>
              </div>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">开机自动启动 Core Service</span>
                <button
                  type="button"
                  role="switch"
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
                <span className="conversation-meta startup-toggle-status">
                  {!startupSetting.supported
                    ? "not supported in dev"
                    : startupCtlLoading
                      ? "updating..."
                      : startupSetting.enabled
                        ? "enabled"
                        : "disabled"}
                </span>
              </div>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">关闭窗口时</span>
                <button
                  type="button"
                  role="switch"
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
                <span className="conversation-meta startup-toggle-status">
                  {windowCloseCtlLoading
                    ? "updating..."
                    : windowCloseBehavior.destroyWindowOnClose
                      ? "关闭即销毁（再次打开为新建）"
                      : "关闭仅隐藏（再次打开为恢复）"}
                </span>
              </div>
              {quickOpenGlobalShortcut ? (
                <div className="settings-quick-open-block">
                  <div className="settings-quick-open-title">全局快捷键（新开对话）</div>
                  <p className="settings-section-desc settings-quick-open-desc">
                    主窗口已显示时：按下后主窗口会切到聊天欢迎页并聚焦输入。主窗口未显示且已开启桌宠、桌宠快捷对话未打开时，第一次只打开桌宠输入框，再按一次则打开主窗口并回到欢迎页。未开启桌宠时行为与「直接打开主窗口」一致。另会尝试注册备用{" "}
                    <code className="settings-code-inline">{quickOpenGlobalShortcut.secondaryAccelerator || "Control+Shift+G"}</code>
                    （与主键相同时只注册其一）。自定义须为 Electron Accelerator 格式，可参考官方文档「Accelerator」。
                  </p>
                  <div className="settings-quick-open-options" role="radiogroup" aria-label="全局新开对话主快捷键">
                    <label className="settings-quick-open-option">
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
                      <label className="settings-quick-open-option">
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
                        <span>Option + 空格（Alt+Space）</span>
                      </label>
                    ) : null}
                    <label className="settings-quick-open-option">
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
                  <p className="conversation-meta startup-toggle-status">
                    {quickOpenBusy ? "正在应用…" : `当前主键：${quickOpenPrimary}`}
                  </p>
                </div>
              ) : (
                <p className="settings-section-desc">正在加载快捷键设置…</p>
              )}
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">应用图标</span>
                <select
                  className="app-icon-select"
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
                <span className="conversation-meta startup-toggle-status">
                  {appIconCtlLoading ? "updating..." : ""}
                </span>
              </div>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">命令行 CLI</span>
                <button
                  type="button"
                  className="app-update-check-btn"
                  onClick={handleOpenCliDownload}
                  title="在系统默认浏览器打开下载页"
                >
                  安装 CLI
                </button>
                <span className="conversation-meta startup-toggle-status">打开下载页</span>
              </div>
            </section>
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
                      <div className="settings-agent-basic-fields">
                        <div className="settings-agent-profile-grid">
                          <label className="settings-agent-field">
                            <span className="settings-agent-field-label">显示名</span>
                            <input
                              type="text"
                              className="app-icon-select"
                              value={displayName}
                              onChange={(e) => setDisplayName(e.target.value)}
                              placeholder="默认如 FLOPS"
                              maxLength={AGENT_NAME_MAX}
                            />
                          </label>
                          <label className="settings-agent-field">
                            <span className="settings-agent-field-label">称呼名</span>
                            <input
                              type="text"
                              className="app-icon-select"
                              value={callName}
                              onChange={(e) => setCallName(e.target.value)}
                              placeholder="例如：小智"
                              maxLength={AGENT_NAME_MAX}
                            />
                          </label>
                        </div>
                      </div>
                      <textarea
                        className="settings-agent-editor settings-agent-code-editor"
                        value={soulText}
                        onChange={(e) => setSoulText(e.target.value)}
                        placeholder="SOUL.md"
                        maxLength={soulMax + 500}
                        spellCheck={false}
                      />
                    </>
                  ) : null}
                  {agentFileTab === "memory-long" ? (
                    <textarea
                      className="settings-agent-editor settings-agent-code-editor"
                      value={memoryLongText}
                      onChange={(e) => setMemoryLongText(e.target.value)}
                      placeholder="MEMORY.md（长期记忆）"
                      maxLength={memoryLongMax + 500}
                      spellCheck={false}
                    />
                  ) : null}
                  {agentFileTab === "memory-recent" ? (
                    <textarea
                      className="settings-agent-editor settings-agent-code-editor"
                      value={memoryRecentText}
                      onChange={(e) => setMemoryRecentText(e.target.value)}
                      placeholder="MEMORY_RECENT.md（近期记忆）"
                      maxLength={memoryRecentMax + 500}
                      spellCheck={false}
                    />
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
                      <textarea
                        className="settings-agent-editor settings-agent-code-editor"
                        value={memoryDayText}
                        onChange={(e) => setMemoryDayText(e.target.value)}
                        placeholder={`memory/${memoryDayDate || "YYYY-MM-DD"}.md`}
                        maxLength={memoryDayMax + 500}
                        spellCheck={false}
                      />
                    </>
                  ) : null}
                </div>
              </div>

              <div className="settings-agents-footer">
                <div className="startup-toggle-row settings-agents-footer-row">
                  <span className="conversation-meta startup-toggle-status">
                    {agentFooterPrimaryText}
                    {agentSaveLoading || profileSaving ? " · 保存中..." : ""}
                    {agentSaveOk ? " · 已保存" : ""}
                  </span>
                  <div className="settings-agents-footer-actions">
                    {hasAgentDraftChanges ? (
                      <button
                        type="button"
                        className="settings-refresh-usage settings-refresh-usage-ghost"
                        onClick={handleResetAgentDraft}
                        disabled={agentSaveLoading || profileSaving}
                      >
                        取消
                      </button>
                    ) : null}
                    {hasAgentDraftChanges ? (
                      <button
                        type="button"
                        className="settings-refresh-usage"
                        onClick={() => void saveAgentsMemory()}
                        disabled={!selectedAgentId || agentSaveLoading || profileSaving}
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
              <h4 className="settings-section-title">对话中的用量显示</h4>
              <p className="settings-section-desc">
                与 Web 端共用服务端偏好：是否在每条助手回复旁显示本段 token 与参考价；关闭后聊天区不再展示用量行，本页仍可查看汇总。
              </p>
              <div className="settings-checkbox-row">
                <label className="settings-checkbox-label">
                  <input
                    type="checkbox"
                    checked={showTokenUsageInChat}
                    onChange={(e) => onShowTokenUsageInChatChange(e.target.checked)}
                  />
                  <span>在对话中显示 token 用量</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="checkbox"
                    checked={!!hideShortThinking}
                    onChange={(e) => onHideShortThinkingChange?.(e.target.checked)}
                  />
                  <span>隐藏 3 秒以内的短思考</span>
                </label>
              </div>
              <h4 className="settings-section-title" style={{ marginTop: "1.25rem" }}>
                用量金额显示
              </h4>
              <p className="settings-section-desc">
                「参考价」以何种货币展示（人民币由美元按固定汇率换算，与 Web 一致）。
              </p>
              <div className="settings-checkbox-row settings-usage-currency-row">
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="usage-currency-desktop"
                    checked={usageCurrencyDisplay === USAGE_CURRENCY_USD}
                    onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_USD)}
                  />
                  <span>仅美元</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="usage-currency-desktop"
                    checked={usageCurrencyDisplay === USAGE_CURRENCY_CNY}
                    onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_CNY)}
                  />
                  <span>仅人民币</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="usage-currency-desktop"
                    checked={usageCurrencyDisplay === USAGE_CURRENCY_BOTH}
                    onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_BOTH)}
                  />
                  <span>美元 + 人民币</span>
                </label>
              </div>
              <h4 className="settings-section-title" style={{ marginTop: "1.25rem" }}>
                用量统计（参考）
              </h4>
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
                          当前运行 Core：v{runtimeInfo.core_version}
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
            </section>
          ) : null}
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
