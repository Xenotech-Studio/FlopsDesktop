import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Monitor, Settings } from "lucide-react";
import { hasVisibleAriaModal, isEscClaimActive, useEscClaim } from "../lib/escClaimRegistry.js";
import {
  resolveComposerEditableToBlurOnEscape,
  resolveComposerEditableToExitOnEmptyTab,
} from "../lib/focusActiveComposer.mjs";
import {
  armEscGlobalTabNavigation,
  enterGlobalTabNavigationFromComposer,
} from "../lib/globalTabFocusNav.mjs";
import { useRemoteMic } from "../lib/remoteMicStore.jsx";
import { registerQuickOpenMic } from "../lib/quickOpenMic.js";
import { useLocalDictation } from "../lib/localDictationStore.jsx";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";
import { useComposerStackedForSlate } from "../utils/useComposerStackedForSlate.js";
import MiniSlateComposer from "./MiniSlateComposer.jsx";
import SlideToLock from "./SlideToLock.jsx";
import {
  computeSlideTrackMax,
  createMicHoldDragController,
} from "../flops-chat-ui/realtime/micHoldDragGesture.js";
import "./composer-focus-cue.css";
import "./unified-nav-focus.css";
import "./realtime-desktop-mic.css";
import "./slash-skill-menu-actions.css";
import { openDesktopSkillManage } from "../lib/skillManageTarget.js";
import {
  buildUnifiedSlashOptions,
} from "../flops-chat-ui/directSubagent.js";
import {
  buildSlashSkillCatalog,
  buildSlashSkillManageTarget,
  createSlashCatalogLoader,
  formatSlashSkillManageLabel,
  SLASH_MENU_INITIAL_LIMIT,
  SLASH_MENU_PAGE_SIZE,
  computeSlashMenuVisibleSlice,
  getCachedSlashRecentUsage,
  nextSlashMenuActiveState,
  readSlashRecentUsage,
  subscribeSlashRecentUsage,
} from "../flops-chat-ui/slashSkills.js";
import {
  enumerateMicDevices,
  getPreferredMicDeviceId,
  setPreferredMicDeviceId,
} from "../utils/voiceDictation.js";

const EMPTY_COMPOSER_UI = {
  isEmpty: true,
  isMultiline: false,
  hasPendingRefs: false,
  slashQuery: null,
  replaceEpoch: 0,
};

/**
 * 桌面端 composer：与 FlopsWeb 对齐的 Slate 内联 ref/skill pill + 加号菜单 + 发送。
 * 发送键旁独立的麦克风按钮（无背景纯 icon，风格同左侧加号），点击启动/结束实时语音听写；
 * 发送键本身只负责发送/停止，不再化身麦克风。
 */
function DesktopChatComposerPill({
  composerRef,
  recommendationPreview = false,
  plainTextOnly = false,
  onComposerChange,
  onSubmit,
  onComposerKeyDown,
  onStop,
  loading = false,
  canSend,
  disabled = false,
  textareaDisabled,
  hideEditorContent = false,
  attachmentInputRef,
  onAttachmentSelected,
  getAuthHeaders,
  token = "",
  serverBaseUrl = "",
  flowdocTxBase,
  getConversationId,
  getKConvWire = null,
  conversationTitleById = null,
  agentDisplayName = "",
  onPickFlowDocRef,
  onOpenCoplanner,
  onOpenCocoder,
  onOpenCobrowser,
  onPasteText,
  onDropTabRef,
  placeholder = "Type a message",
  showStopButton = true,
  className,
  pendingAttachments = [],
  conversationId,
  coreApi = null,
  directSubagent = null,
  fetchDevices = null,
  localDeviceId = "",
  defaultExecutorId = "",
  onSlashSkillMatchChange = null,
  onSlideLockRealtimeCall = null,
  realtimeCallLiveHere = false,
  realtimeCallMuted = false,
  onToggleRealtimeMute = null,
}) {
  const formRef = useRef(null);
  const internalComposerRef = useRef(null);
  const assignComposerRef = useCallback(
    (instance) => {
      internalComposerRef.current = instance;
      if (typeof composerRef === "function") {
        composerRef(instance);
      } else if (composerRef && typeof composerRef === "object") {
        composerRef.current = instance;
      }
    },
    [composerRef],
  );
  const textareaDisabledFinal = typeof textareaDisabled === "boolean" ? textareaDisabled : disabled;
  const [composerUi, setComposerUi] = useState(EMPTY_COMPOSER_UI);
  const { isEmpty, isMultiline, hasPendingRefs, slashQuery, replaceEpoch } = composerUi;
  const handleReverifySingleLine = useCallback(() => {
    internalComposerRef.current?.syncMultilineLayout?.();
  }, []);
  const composerStacked = useComposerStackedForSlate({
    isEmpty,
    isMultiline,
    resetKey: conversationId,
    replaceEpoch,
    onReverifySingleLine: handleReverifySingleLine,
  });
  const handleComposerMultilineChange = useCallback((nextIsMultiline) => {
    const normalized = Boolean(nextIsMultiline);
    setComposerUi((previous) =>
      previous.isMultiline === normalized
        ? previous
        : { ...previous, isMultiline: normalized },
    );
  }, []);
  const handleComposerChange = useCallback((snapshot) => {
    const { isEmpty, isMultiline, skillSlug, directSubagentPill, text } = snapshot;
    const nextReplaceEpoch = Number.isFinite(snapshot.replaceEpoch) ? snapshot.replaceEpoch : 0;
    const hasPendingRefs = snapshot.pendingRefCount > 0;
    const slash = !skillSlug && !directSubagentPill && text.startsWith("/")
      ? text.split("\n", 1)[0].match(/^\/([^\s]*)$/)
      : null;
    const slashQuery = slash?.[1] ?? null;
    setComposerUi(previous =>
      previous.isEmpty === isEmpty && previous.isMultiline === isMultiline &&
      previous.hasPendingRefs === hasPendingRefs && previous.slashQuery === slashQuery &&
      previous.replaceEpoch === nextReplaceEpoch
        ? previous
        : { isEmpty, isMultiline, hasPendingRefs, slashQuery, replaceEpoch: nextReplaceEpoch });
    onComposerChange?.(snapshot);
  }, [onComposerChange]);

  // -------------------- skill 斜杠菜单（与 FlopsWeb Chat.jsx 同源） --------------------
  // 输入首行 `/xxx` 触发下拉：并行拉取 /api/global-skills（native + 用户全局）与在线设备
  // workspace_skills（/api/local_executor/devices），支持刷新、标明设备与同名区分；
  // 选中后经 composer.insertSkillPillFromSlash 插入带 device_id 的 skill-pill。
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  useEscClaim(slashMenuOpen || Boolean(directSubagent?.menuOpen));
  const slashDismissedQueryRef = useRef(null);
  const slashQueryRef = useRef(slashQuery);
  slashQueryRef.current = slashQuery;
  const [slashMenuActiveIdx, setSlashMenuActiveIdx] = useState(0);
  const [slashMenuVisibleLimit, setSlashMenuVisibleLimit] = useState(SLASH_MENU_INITIAL_LIMIT);
  const slashMenuVisibleLimitRef = useRef(slashMenuVisibleLimit);
  slashMenuVisibleLimitRef.current = slashMenuVisibleLimit;
  const [slashGlobalData, setSlashGlobalData] = useState(null);
  const [slashDevices, setSlashDevices] = useState([]);
  const [slashRecentUsage, setSlashRecentUsage] = useState(() =>
    getCachedSlashRecentUsage(serverBaseUrl),
  );
  const [slashCloudLoading, setSlashCloudLoading] = useState(false);
  const [slashDevicesLoading, setSlashDevicesLoading] = useState(false);
  const [slashCloudError, setSlashCloudError] = useState("");
  const [slashDevicesError, setSlashDevicesError] = useState("");
  const slashMenuLoading = slashCloudLoading || slashDevicesLoading;
  const slashMenuRef = useRef(null);
  const slashMenuListRef = useRef(null);

  const slashLoaderDepsRef = useRef({ coreApi, serverBaseUrl, getAuthHeaders, fetchDevices });
  slashLoaderDepsRef.current = { coreApi, serverBaseUrl, getAuthHeaders, fetchDevices };
  const slashLoaderRef = useRef(null);

  if (!slashLoaderRef.current) {
    slashLoaderRef.current = createSlashCatalogLoader({
      fetchCloud: async ({ signal }) => {
        const { serverBaseUrl: srv, getAuthHeaders: authFn } = slashLoaderDepsRef.current;
        const base = String(srv || "").trim().replace(/\/$/, "");
        const headers = typeof authFn === "function" ? authFn() : {};
        const r = await fetch(`${base}/api/global-skills`, { headers, signal });
        if (!r.ok) {
          const err = new Error(`HTTP ${r.status}`);
          err.status = r.status;
          throw err;
        }
        return r.json();
      },
      fetchDevices: async ({ signal }) => {
        const { serverBaseUrl: srv, getAuthHeaders: authFn, fetchDevices: fetchFn } = slashLoaderDepsRef.current;
        if (typeof fetchFn === "function") {
          const list = await fetchFn();
          return Array.isArray(list) ? list : [];
        }
        const base = String(srv || "").trim().replace(/\/$/, "");
        const headers = typeof authFn === "function" ? authFn() : {};
        const r = await fetch(`${base}/api/local_executor/devices`, { headers, signal });
        if (!r.ok) {
          const err = new Error(`HTTP ${r.status}`);
          err.status = r.status;
          throw err;
        }
        const d = await r.json();
        return Array.isArray(d?.devices) ? d.devices : [];
      },
      fetchRecentUsage: async () => {
        const { coreApi: api, serverBaseUrl: srv, getAuthHeaders: authFn } = slashLoaderDepsRef.current;
        const base = String(srv || "").trim().replace(/\/$/, "");
        return readSlashRecentUsage({
          coreApi: api,
          apiBase: base,
          getAuthHeaders: authFn,
          scope: srv,
        });
      },
      onStateChange: (next) => {
        setSlashGlobalData(next.cloudData);
        setSlashDevices(next.devices);
        if (next.recentUsage) setSlashRecentUsage(next.recentUsage);
        setSlashCloudLoading(next.cloudLoading);
        setSlashDevicesLoading(next.devicesLoading);
        setSlashCloudError(next.cloudError);
        setSlashDevicesError(next.devicesError);
      },
    });
  }

  useEffect(() => () => {
    slashLoaderRef.current?.dispose?.();
  }, []);

  useEffect(() => {
    setSlashRecentUsage(getCachedSlashRecentUsage(serverBaseUrl));
    return subscribeSlashRecentUsage(setSlashRecentUsage, serverBaseUrl);
  }, [serverBaseUrl]);

  const loadSlashSkills = useCallback(({ force = false } = {}) => {
    return slashLoaderRef.current?.load({ force });
  }, []);

  const retrySlashSource = useCallback((source) => {
    return slashLoaderRef.current?.retrySource(source);
  }, []);

  const handleManageSlashSkill = useCallback((skill) => {
    const target = buildSlashSkillManageTarget(skill);
    if (!target) return;
    slashDismissedQueryRef.current = slashQueryRef.current;
    setSlashMenuOpen(false);
    slashLoaderRef.current?.cancel?.();
    openDesktopSkillManage(target);
  }, []);

  const slashCatalog = useMemo(
    () =>
      buildSlashSkillCatalog({
        globalData: slashGlobalData,
        devices: slashDevices,
        localDeviceId,
        defaultExecutorId,
      }),
    [slashGlobalData, slashDevices, localDeviceId, defaultExecutorId],
  );
  const slashMenuSkills = slashCatalog.skills;

  // 检测首行 `/xxx`：已有 skill-pill（skillSlug）时收起；否则据当前查询开合并更新过滤。
  useEffect(() => {
    if (!plainTextOnly && slashQuery !== null) {
      if (slashDismissedQueryRef.current === slashQuery) return;
      slashDismissedQueryRef.current = null;
      setSlashMenuActiveIdx(0);
      setSlashMenuVisibleLimit(SLASH_MENU_INITIAL_LIMIT);
      if (slashMenuListRef.current) slashMenuListRef.current.scrollTop = 0;
      if (!slashMenuOpen) {
        setSlashMenuOpen(true);
        void loadSlashSkills();
      }
    } else {
      slashDismissedQueryRef.current = null;
      if (slashMenuOpen) {
        setSlashMenuOpen(false);
        slashLoaderRef.current?.cancel?.();
      }
    }
  }, [slashQuery, slashMenuOpen, loadSlashSkills, plainTextOnly]);

  const slashMenuFiltered = useMemo(
    () => buildUnifiedSlashOptions(slashMenuSkills, slashQuery, { recentUsage: slashRecentUsage }),
    [slashMenuSkills, slashQuery, slashRecentUsage],
  );
  // ref 供 keydown 同步读取（闭包问题）
  const slashMenuFilteredRef = useRef(slashMenuFiltered);
  slashMenuFilteredRef.current = slashMenuFiltered;
  const slashMenuActiveIdxRef = useRef(slashMenuActiveIdx);
  slashMenuActiveIdxRef.current = slashMenuActiveIdx;

  const slashMenuSlice = useMemo(
    () => computeSlashMenuVisibleSlice(slashMenuFiltered, slashMenuVisibleLimit),
    [slashMenuFiltered, slashMenuVisibleLimit],
  );

  useEffect(() => {
    if (slashMenuFiltered.length === 0) {
      if (slashMenuActiveIdx !== 0) setSlashMenuActiveIdx(0);
    } else if (slashMenuActiveIdx >= slashMenuFiltered.length) {
      setSlashMenuActiveIdx(slashMenuFiltered.length - 1);
    }
  }, [slashMenuFiltered.length, slashMenuActiveIdx]);

  const handleSlashMenuListScroll = useCallback((e) => {
    const el = e.currentTarget;
    if (!el) return;
    const total = slashMenuFilteredRef.current.length;
    if (slashMenuVisibleLimitRef.current >= total) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 28) {
      setSlashMenuVisibleLimit((prev) => Math.min(total, prev + SLASH_MENU_PAGE_SIZE));
    }
  }, []);

  const hasMatchingSlashSkills = Boolean(
    slashMenuOpen && slashMenuFiltered.some((item) => item.kind === "skill"),
  );
  useEffect(() => {
    onSlashSkillMatchChange?.(hasMatchingSlashSkills);
  }, [hasMatchingSlashSkills, onSlashSkillMatchChange]);

  const handleSlashSelect = useCallback(
    (item) => {
      if (!item) return;
      if (item.kind === "direct_command") {
        setSlashMenuOpen(false);
        directSubagent?.selectCommand?.(item.commandSpec);
        return;
      }
      const skill = item.skill || item;
      const slug = String(skill?.slug || "").trim();
      if (!slug) return;
      composerRef.current?.insertSkillPillFromSlash(skill);
      setSlashMenuOpen(false);
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [composerRef, directSubagent],
  );

  const scrollSlashMenuItemIntoView = useCallback((idx, waitExtraFrame = false) => {
    const run = () => {
      const container = slashMenuListRef.current || slashMenuRef.current;
      if (!container) return;
      const item = container.querySelectorAll(".slash-skill-menu__item")[idx];
      if (item) item.scrollIntoView({ block: "nearest" });
    };
    requestAnimationFrame(() => {
      if (waitExtraFrame) requestAnimationFrame(run);
      else run();
    });
  }, []);

  // 斜杠菜单打开时拦截导航键；未打开（或非导航键）时透传给宿主的 onComposerKeyDown。
  // 平台穿插键不在选中分支内 → 让 send_queue 穿插路径继续走宿主 handler，两者不冲突。
  const handleComposerKeyDownWithSlash = useCallback(
    (e) => {
      if (
        e.nativeEvent?.isComposing ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.key === "Process" ||
        composerRef.current?.isComposing?.()
      ) {
        return;
      }
      if (directSubagent?.handleKeyDown?.(e)) {
        if (e.key === "Escape") e.nativeEvent?.stopPropagation?.();
        return;
      }
      if (slashMenuOpen && !directSubagent?.menuOpen && !directSubagent?.hasSelection) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          const next = nextSlashMenuActiveState({
            currentIdx: slashMenuActiveIdxRef.current,
            direction: "down",
            totalCount: slashMenuFilteredRef.current.length,
            visibleLimit: slashMenuVisibleLimitRef.current,
            pageSize: SLASH_MENU_PAGE_SIZE,
          });
          if (next.expanded) {
            slashMenuVisibleLimitRef.current = next.visibleLimit;
            setSlashMenuVisibleLimit(next.visibleLimit);
          }
          slashMenuActiveIdxRef.current = next.activeIdx;
          setSlashMenuActiveIdx(next.activeIdx);
          scrollSlashMenuItemIntoView(next.activeIdx, next.expanded);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          const next = nextSlashMenuActiveState({
            currentIdx: slashMenuActiveIdxRef.current,
            direction: "up",
            totalCount: slashMenuFilteredRef.current.length,
            visibleLimit: slashMenuVisibleLimitRef.current,
            pageSize: SLASH_MENU_PAGE_SIZE,
          });
          slashMenuActiveIdxRef.current = next.activeIdx;
          setSlashMenuActiveIdx(next.activeIdx);
          scrollSlashMenuItemIntoView(next.activeIdx, false);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.nativeEvent?.stopPropagation?.();
          slashDismissedQueryRef.current = slashQueryRef.current;
          setSlashMenuOpen(false);
          slashLoaderRef.current?.cancel?.();
          return;
        }
        if (
          (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) ||
          (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)
        ) {
          // Tab / Enter（无修饰键）= 选中当前高亮项；preventDefault 同时阻止 composer 默认的 Enter→send
          e.preventDefault();
          const skill = slashMenuFilteredRef.current[slashMenuActiveIdxRef.current];
          if (skill) handleSlashSelect(skill);
          return;
        }
      }
      if (typeof onComposerKeyDown === "function") onComposerKeyDown(e);

      // 主对话 composer 无文字且无活跃建议（未被推荐回复/斜杠/@ 菜单/非空续写消费）时：
      // 按普通 Tab 退出输入框，直接跳到全局首个可聚焦项（软件顶部 Tab 切换），而非落到 Composer 左下角。
      const editableToExitOnEmptyTab = resolveComposerEditableToExitOnEmptyTab(e, {
        activeElement: typeof document !== "undefined" ? document.activeElement : null,
        composerRoot: formRef.current,
        isComposerEmpty: Boolean(composerRef.current?.isEmpty?.()),
        isComposing: Boolean(composerRef.current?.isComposing?.()),
        hasActiveSuggestion: Boolean(
          slashMenuOpen ||
          directSubagent?.menuOpen ||
          directSubagent?.hasSelection ||
          (directSubagent?.stage && directSubagent.stage !== "none"),
        ),
        isEscClaimActive,
        hasVisibleAriaModal,
      });
      if (editableToExitOnEmptyTab && enterGlobalTabNavigationFromComposer()) {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent?.preventDefault?.();
        e.nativeEvent?.stopPropagation?.();
        return;
      }

      // 主对话 composer 聚焦且未被更高层（补全菜单/推荐回复预览/预选/弹窗/IME）消费时：
      // 第一次纯 Esc 仅让 composer 失焦并阻止本次打开侧边栏，使后续原生 Tab 能在整个界面流动；
      // 第二次 Esc 按既有规则打开侧边栏。
      const editableToBlur = resolveComposerEditableToBlurOnEscape(e, {
        activeElement: typeof document !== "undefined" ? document.activeElement : null,
        composerRoot: formRef.current,
        isEscClaimActive,
        hasVisibleAriaModal,
      });
      if (editableToBlur) {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent?.preventDefault?.();
        e.nativeEvent?.stopPropagation?.();
        editableToBlur.blur();
        armEscGlobalTabNavigation();
      }
    },
    [composerRef, directSubagent, slashMenuOpen, slashMenuActiveIdx, handleSlashSelect, scrollSlashMenuItemIntoView, onComposerKeyDown],
  );

  // -------------------- 跨设备语音输入（手机麦克风）：全局单例 --------------------
  // 连接态 / 邀请 / 断开 / SSE 事件机全在 store 里。本 pill 只读同一份 remoteMic 态
  // （所有对话窗共享 → 同一个蓝色 mic），并转发邀请/取消/断开交互。手机灰字由 store 打到
  // 当前活跃对话窗的 composer（见 ChatConversationPanel 的 setActiveComposer 注册）。
  const {
    remoteMic,
    remoteMicError,
    startRemoteInvite,
    cancelRemoteInvite,
    handleRemoteMicClick,
  } = useRemoteMic();
  // onMicClick 是 memoized 回调：用 ref 镜像取 remoteMic 最新值判断远程/本地分支
  const remoteMicActiveRef = useRef(false);
  remoteMicActiveRef.current = Boolean(remoteMic);

  // -------------------- 本地语音听写（内置麦克风）：全局单例 --------------------
  // 与 remoteMic 同构：会话实例 / dictationState / 错误全在 localDictationStore 里，Provider
  // 生命周期 = app 生命周期。切对话时活跃 composer 由 ChatConversationPanel 经 setActiveComposer
  // 换绑（与手机语音共用同一注册），session 不卸载 → mic 保持红、灰字续流到新窗。本 pill 只读
  // 同一份 dictationState 并转发点击。
  const {
    dictationState,
    dictationError,
    locked: dictationLocked,
    dictationSpeaking,
    toggleLocalDictation,
    stopLocalDictation,
    lockDictation,
    unlockDictation,
    flushDictationForSend,
  } = useLocalDictation();
  const dictationActive = dictationState !== "idle";

  const handleComposerSend = useCallback(() => {
    if (disabled || composerRef.current?.hasPendingRefs?.()) return;
    if (dictationLocked) {
      // 锁定（连续免手）：发送不结束听写。先让提交读走当前灰字，再重置当前 ASR 段——
      // 提交会清空 composer，flush 丢弃当前段并清锚点，后续语音开新段续写到新对话/新草稿。
      if (loading ? !isEmpty : canSend) {
        formRef.current?.requestSubmit();
        flushDictationForSend();
      }
      return;
    }
    // 发送即结束本地听写：立即变灰，不等火山引擎最后一帧识别；已识别的灰字在此同步转正成正文，
    // 下面 requestSubmit 读 composer 时才带得上（store 内是同步的 Slate 写入，无需等 React 刷新）。
    if (dictationState === "recording") stopLocalDictation(false);
    if (loading) {
      if (isEmpty && !directSubagent?.hasSelection) return;
      formRef.current?.requestSubmit();
      return;
    }
    if (!canSend && !directSubagent?.hasSelection) return;
    formRef.current?.requestSubmit();
  }, [
    disabled,
    loading,
    canSend,
    isEmpty,
    directSubagent?.hasSelection,
    dictationState,
    dictationLocked,
    stopLocalDictation,
    flushDictationForSend,
    composerRef,
  ]);

  // Keep Stop button accessible whenever the user hasn't typed a prompt yet,
  // even if they started selecting a direct-subagent prefix while AI is streaming.
  const isStopMode = Boolean(loading && showStopButton && isEmpty);

  // mic 按钮点击：
  // - 本对话正在实时语音通话 → 切换静音/取消静音（绝不冲突启动语音转文字）
  // - 手机语音进行中 → 委托 store 的远程分支（断开/取消邀请）
  // - 其余 → 启停原有本地语音转文字听写（保持原短按行为不变）
  const onMicClick = useCallback(() => {
    if (realtimeCallLiveHere) {
      onToggleRealtimeMute?.();
      return;
    }
    if (remoteMicActiveRef.current) {
      handleRemoteMicClick();
      return;
    }
    toggleLocalDictation();
  }, [realtimeCallLiveHere, onToggleRealtimeMute, handleRemoteMicClick, toggleLocalDictation]);

  const quickOpenMicRef = useRef(null);
  quickOpenMicRef.current = () => ({
    target: conversationId || "",
    // Includes hidden chat tabs, inert overlays and workspace panels. Focus can
    // remain in a browser view or anywhere else inside the conversation window.
    // The form is display:contents in production, so it has no visibility box.
    // Inspect the mic wrapper, which has a box even when focus is elsewhere.
    available: Boolean(micWrapRef.current?.checkVisibility() && !micWrapRef.current.closest('[inert]')),
    ready: !plainTextOnly && !disabled && dictationState !== "finalizing",
    invoke: onMicClick,
  });
  useLayoutEffect(() => registerQuickOpenMic(composerRef, () => quickOpenMicRef.current()), [composerRef]);

  // -------------------- 手机麦克风菜单（列表拉取，本地菜单态） --------------------
  // 长按菜单里的「手机麦克风」分组：拉可用手机列表；选中即委托全局 store 发起邀请（单例）。
  // 手机不是本机音频设备，刻意不写入 setPreferredMicDeviceId 持久化。
  const [phoneMics, setPhoneMics] = useState([]);
  const [phoneMicsLoading, setPhoneMicsLoading] = useState(false);

  const loadPhoneMics = useCallback(async () => {
    setPhoneMicsLoading(true);
    try {
      const base = String(serverBaseUrl || "").trim().replace(/\/$/, "");
      const r = await fetch(`${base}/api/remote_mic/phones`, {
        headers: typeof getAuthHeaders === "function" ? getAuthHeaders() : {},
      });
      if (!r.ok) {
        setPhoneMics([]);
        return;
      }
      const d = await r.json();
      const list = Array.isArray(d) ? d : Array.isArray(d?.phones) ? d.phones : [];
      // 选择键已切到 beacon device_id。Android 无 APNs token → token_hash 恒为空，旧的
      // 「按 token_hash 过滤」会把整台 Android 漏掉。改为 device_id 或 token_hash 有其一即保留
      // （token_hash 兜无 device_id 的旧 iOS token 记录）。
      setPhoneMics(list.filter((p) => p && (p.device_id || p.token_hash)));
    } catch {
      setPhoneMics([]);
    } finally {
      setPhoneMicsLoading(false);
    }
  }, [serverBaseUrl, getAuthHeaders]);

  // 选中某台手机：关菜单 + 委托全局 store 发起邀请（store 内部对已有连接会忽略）。
  // conversationId 只作邀请元数据传给 store（手机侧展示/落库），不参与灰字路由。
  const handleSelectPhoneMic = useCallback(
    (phone) => {
      setMicMenuOpen(false);
      void startRemoteInvite(phone, conversationId);
    },
    [startRemoteInvite, conversationId],
  );

  // -------------------- 麦克风设备选择（长按弹出，向上展开） --------------------
  // selectedMicId 仅供菜单勾选态显示；实际听写会话由 store 读 getPreferredMicDeviceId()
  // （handleSelectMic 已 setPreferredMicDeviceId 持久化，两者同源）。
  const [selectedMicId, setSelectedMicId] = useState(() => getPreferredMicDeviceId());
  const [micMenuOpen, setMicMenuOpen] = useState(false);
  useEscClaim(micMenuOpen);
  const [micDevices, setMicDevices] = useState([]);
  const [micDevicesLoading, setMicDevicesLoading] = useState(false);
  const micWrapRef = useRef(null);

  const openMicMenu = useCallback(async () => {
    if (micGestureDepsRef.current?.realtimeCallLiveHere) return;
    setMicMenuOpen(true);
    setMicDevicesLoading(true);
    // 本机设备枚举与手机列表并行加载，各自更新自己的 loading 态，互不拖慢
    await Promise.allSettled([
      (async () => {
        try {
          const devices = await enumerateMicDevices({ requestPermission: true });
          setMicDevices(devices);
        } finally {
          setMicDevicesLoading(false);
        }
      })(),
      loadPhoneMics(),
    ]);
  }, [loadPhoneMics]);

  // -------------------- 长按滑动锁定（直接进入持续实时语音通话） --------------------
  // 短按麦克风：原样触发语音转文字听写（toggleLocalDictation），绝不改变既有行为。
  // 长按原地松手（未拖拽、非通话中）：松手后弹出麦克风设备/手机麦克风菜单（避免按住 200ms 时提前探针权限干扰拖拽）。
  // 长按并向左拖拽超过 82% 锁住松手：直接进入绑定当前会话的持续实时语音通话（而非旧的免手听写锁定）。
  const [slideUi, setSlideUi] = useState({
    slideActive: false,
    slideX: 0,
    sliding: false,
    slideLocked: false,
    slideAtLock: false,
    max: 0,
  });
  const slideTrackRef = useRef(null);
  const micGestureDepsRef = useRef(null);
  micGestureDepsRef.current = {
    disabled: Boolean(plainTextOnly || disabled || dictationState === "finalizing"),
    realtimeCallLiveHere: Boolean(realtimeCallLiveHere),
    canLongPress: () => !realtimeCallLiveHere,
    canSlideToLock: () =>
      !realtimeCallLiveHere &&
      !dictationLocked &&
      !remoteMicActiveRef.current &&
      typeof onSlideLockRealtimeCall === "function",
    openMicMenu,
    closeMicMenu: () => setMicMenuOpen(false),
    triggerRealtimeLock: () => {
      if (dictationState !== "idle") {
        stopLocalDictation(false);
      }
      onSlideLockRealtimeCall?.();
    },
  };

  const micGestureRef = useRef(null);
  if (!micGestureRef.current) {
    micGestureRef.current = createMicHoldDragController({
      isDisabled: () => Boolean(micGestureDepsRef.current?.disabled),
      canLongPress: () => Boolean(micGestureDepsRef.current?.canLongPress?.()),
      canSlideToLock: () => Boolean(micGestureDepsRef.current?.canSlideToLock?.()),
      computeMax: () => computeSlideTrackMax(slideTrackRef.current?.clientWidth || 0),
      onLongPressRelease: () => {
        if (!micGestureDepsRef.current?.realtimeCallLiveHere) {
          void micGestureDepsRef.current?.openMicMenu?.();
        }
      },
      onDragStart: () => {
        micGestureDepsRef.current?.closeMicMenu?.();
      },
      onStateChange: (next) => {
        setSlideUi(next);
      },
      onLockTriggered: () => {
        micGestureDepsRef.current?.triggerRealtimeLock?.();
      },
    });
  }

  useEffect(() => {
    if (!slideUi.slideActive) return undefined;
    const raf = requestAnimationFrame(() => {
      const m = computeSlideTrackMax(slideTrackRef.current?.clientWidth || 0);
      if (m > 0) micGestureRef.current?.updateMeasuredMax(m);
    });
    return () => cancelAnimationFrame(raf);
  }, [slideUi.slideActive]);

  useEffect(() => {
    const onBlur = () => micGestureRef.current?.cancel();
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      micGestureRef.current?.destroy();
    };
  }, []);

  const onMicPointerDown = useCallback((e) => {
    micGestureRef.current?.handlePointerDown(e);
  }, []);

  const onMicPointerMove = useCallback((e) => {
    micGestureRef.current?.handlePointerMove(e);
  }, []);

  const onMicPointerUp = useCallback((e) => {
    micGestureRef.current?.handlePointerUp(e);
  }, []);

  const onMicPointerCancel = useCallback((e) => {
    micGestureRef.current?.handlePointerCancel(e);
  }, []);

  const onMicPointerLeave = useCallback((e) => {
    micGestureRef.current?.handlePointerLeave(e);
  }, []);

  const handleMicButtonClick = useCallback(() => {
    if (micGestureRef.current?.consumeSuppressClick()) {
      return;
    }
    void onMicClick();
  }, [onMicClick]);

  const handleSelectMic = useCallback(
    (deviceId) => {
      setSelectedMicId(deviceId);
      setPreferredMicDeviceId(deviceId);
      setMicMenuOpen(false);
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [composerRef],
  );

  // 菜单打开时：Esc / 点击外部关闭
  useEffect(() => {
    if (!micMenuOpen) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") setMicMenuOpen(false);
    };
    const onDown = (e) => {
      const el = micWrapRef.current;
      if (!el || el.contains(e.target)) return;
      setMicMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [micMenuOpen]);

  return (
    <form ref={formRef} onSubmit={onSubmit} className={className || "chat-composer-inline-form"}>
      <div
        className={`composer-pill${composerStacked ? " composer-pill--stacked" : ""}`}
        onDragOver={(e) => composerRef.current?.handleTabDragOver?.(e, e.currentTarget)}
        onDragLeave={(e) => composerRef.current?.handleTabDragLeave?.(e, e.currentTarget)}
        onDrop={(e) => composerRef.current?.handleTabDrop?.(e)}
      >
        <input
          ref={attachmentInputRef}
          type="file"
          accept="*/*"
          multiple
          className="hidden-file-input"
          onChange={onAttachmentSelected}
        />
        <ComposerAttachWithFlowdoc
          disabled={disabled || plainTextOnly}
          attachmentInputRef={attachmentInputRef}
          getAuthHeaders={getAuthHeaders}
          flowdocTxBase={flowdocTxBase}
          getConversationId={getConversationId}
          getKConvWire={getKConvWire}
          conversationTitleById={conversationTitleById}
          agentDisplayName={agentDisplayName}
          onPickFlowDocRef={onPickFlowDocRef}
          onOpenCoplanner={onOpenCoplanner}
          onOpenCocoder={onOpenCocoder}
          onOpenCobrowser={onOpenCobrowser}
          composerRef={composerRef}
        />
        <div className="composer-input-wrap" style={hideEditorContent ? { visibility: "hidden" } : undefined}>
          <MiniSlateComposer
            ref={assignComposerRef}
            disabled={textareaDisabledFinal}
            placeholder={placeholder}
            onChange={handleComposerChange}
            onMultilineChange={handleComposerMultilineChange}
            onSend={handleComposerSend}
            onKeyDown={handleComposerKeyDownWithSlash}
            onPasteText={onPasteText}
            onDropTabRef={onDropTabRef}
            recommendationPreview={recommendationPreview}
            plainTextOnly={plainTextOnly}
          />
        </div>
        {slashMenuOpen && !directSubagent?.menuOpen && !directSubagent?.hasSelection ? (
          <div className="slash-skill-menu" ref={slashMenuRef}>
            <div className="slash-skill-menu__head" role="note">
              <span className="slash-skill-menu__head-title">
                {slashQuery && slashQuery.trim()
                  ? `继续打字筛选 · 共 ${slashMenuFiltered.length} 项匹配`
                  : "继续打字筛选技能或命令（名称 / 设备 / 描述）"}
              </span>
              <button
                type="button"
                className="slash-skill-menu__refresh"
                disabled={slashMenuLoading}
                tabIndex={-1}
                onMouseDown={(e) => {
                  e.preventDefault();
                  void loadSlashSkills({ force: true });
                }}
                title="刷新云端与在线设备技能列表"
              >
                {slashMenuLoading ? "刷新中…" : "刷新"}
              </button>
            </div>
            {slashCloudError || slashDevicesError ? (
              <div className="slash-skill-menu__notices">
                {slashCloudError ? (
                  <div className="slash-skill-menu__notice" role="status" aria-live="polite">
                    <span className="slash-skill-menu__notice-text">{slashCloudError}</span>
                    <button
                      type="button"
                      className="slash-skill-menu__notice-retry"
                      disabled={slashCloudLoading}
                      aria-label="重试加载云端技能"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void retrySlashSource("cloud");
                      }}
                    >
                      {slashCloudLoading ? "重试中…" : "重试"}
                    </button>
                  </div>
                ) : null}
                {slashDevicesError ? (
                  <div className="slash-skill-menu__notice" role="status" aria-live="polite">
                    <span className="slash-skill-menu__notice-text">{slashDevicesError}</span>
                    <button
                      type="button"
                      className="slash-skill-menu__notice-retry"
                      disabled={slashDevicesLoading}
                      aria-label="重试加载在线设备技能"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void retrySlashSource("devices");
                      }}
                    >
                      {slashDevicesLoading ? "重试中…" : "重试"}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
            <div
              className="slash-skill-menu__list"
              role="listbox"
              aria-label="选择技能或直调命令"
              ref={slashMenuListRef}
              onScroll={handleSlashMenuListScroll}
            >
              {slashMenuLoading && slashMenuFiltered.length === 0 ? (
                <div className="slash-skill-menu__loading" role="status">加载中…</div>
              ) : slashMenuFiltered.length === 0 ? (
                <div className="slash-skill-menu__empty" role="status">
                  {slashQuery && slashQuery.trim()
                    ? `未找到与 “/${slashQuery.trim()}” 匹配的技能或命令`
                    : "暂无可用技能或命令"}
                </div>
              ) : (
                <>
                  {slashMenuSlice.visibleItems.map((item, idx) => {
                    if (item.kind === "direct_command") {
                      const cmd = item.commandSpec;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          role="option"
                          aria-selected={idx === slashMenuActiveIdx}
                          data-slash-kind="direct_command"
                          data-slash-command={cmd.command}
                          className={`slash-skill-menu__item${idx === slashMenuActiveIdx ? " is-active" : ""}`}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSlashSelect(item);
                          }}
                          onMouseEnter={() => setSlashMenuActiveIdx(idx)}
                        >
                          <span className="slash-skill-menu__slug">{cmd.command}</span>
                          <span className="slash-skill-menu__badge slash-skill-menu__badge--direct">{cmd.label}</span>
                          <span className="slash-skill-menu__desc">{cmd.description}</span>
                        </button>
                      );
                    }
                    const skill = item.skill;
                    const isLocal = skill._source === "local";
                    const isGlobal = skill._source === "global";
                    const manageLabel = formatSlashSkillManageLabel(skill);
                    return (
                      <div
                        key={item.key}
                        role="option"
                        aria-selected={idx === slashMenuActiveIdx}
                        data-slash-kind="skill"
                        data-slash-source={skill._source || "cloud"}
                        data-slash-device-id={isLocal ? skill._deviceId : undefined}
                        className={`slash-skill-menu__item${idx === slashMenuActiveIdx ? " is-active" : ""}`}
                        onMouseDown={(e) => {
                          if (e.target instanceof Element && e.target.closest(".slash-skill-menu__manage-btn")) {
                            return;
                          }
                          /* 用 mousedown 而非 click，防止 editor blur 先触发 */
                          e.preventDefault();
                          handleSlashSelect(item);
                        }}
                        onMouseEnter={() => setSlashMenuActiveIdx(idx)}
                      >
                        <span className="slash-skill-menu__slug">/{skill.slug}</span>
                        {skill._isNative ? <span className="slash-skill-menu__badge">内置</span> : null}
                        {isGlobal ? (
                          <span className="slash-skill-menu__badge slash-skill-menu__badge--cloud">云端</span>
                        ) : null}
                        {isLocal ? (
                          <span
                            className="slash-skill-menu__badge slash-skill-menu__badge--local"
                            title={`${skill._deviceDisplayLabel || skill._badge}${skill._isCurrentDevice ? "（本机）" : ""} · 设备 ID: ${skill._deviceId}${skill.skill_md_relative ? ` · ${skill.skill_md_relative}` : ""}`}
                          >
                            <Monitor
                              size={11}
                              strokeWidth={2}
                              className="slash-skill-menu__badge-icon"
                              aria-hidden="true"
                            />
                            <span className="slash-skill-menu__badge-text">
                              {skill._deviceDisplayLabel || skill._badge}
                            </span>
                          </span>
                        ) : null}
                        {skill._label && skill._label !== skill.slug ? (
                          <span className="slash-skill-menu__desc">{skill._label.slice(0, 60)}</span>
                        ) : null}
                        <button
                          type="button"
                          className="slash-skill-menu__manage-btn"
                          aria-label={manageLabel}
                          title={manageLabel}
                          onMouseDown={(e) => {
                            e.stopPropagation();
                          }}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            handleManageSlashSkill(skill);
                          }}
                          onFocus={() => setSlashMenuActiveIdx(idx)}
                        >
                          <Settings size={13} strokeWidth={1.9} aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                  {slashMenuSlice.hasMore ? (
                    <div className="slash-skill-menu__more" aria-hidden="true">
                      已显示 {slashMenuSlice.visibleCount} / {slashMenuSlice.totalCount} 项 · 向下滚动或按 ↓ 加载更多
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        ) : null}
        {/* 本地听写错误（本 pill）或全局手机语音错误（store，仅活跃窗可见）合并展示 */}
        {dictationError || remoteMicError ? (
          <div className="composer-dictation-error" role="alert">
            {dictationError || remoteMicError}
          </div>
        ) : null}
        {/* 邀请 chip 只在 inviting/pending 显示；accepted 后撤下，连接状态全由 mic 图标
            蓝色表达（静态蓝=已连接空闲、脉冲蓝=手机按住中，点击即断开） */}
        {remoteMic && (remoteMic.phase === "inviting" || remoteMic.phase === "pending") ? (
          <div className="composer-remote-mic-chip" role="status">
            <span className="composer-remote-mic-chip__icon" aria-hidden="true">
              📱
            </span>
            <span className="composer-remote-mic-chip__text">
              {remoteMic.phase === "inviting"
                ? `正在邀请 ${remoteMic.phoneName}…`
                : `已发送邀请到 ${remoteMic.phoneName}…`}
            </span>
            <button
              type="button"
              className="composer-remote-mic-chip__action"
              onMouseDown={(e) => {
                /* mousedown 防 editor blur，与菜单项一致 */
                e.preventDefault();
                cancelRemoteInvite();
              }}
            >
              取消
            </button>
          </div>
        ) : null}
        <div className="composer-mic-wrap" ref={micWrapRef}>
          <button
            type="button"
            onClick={handleMicButtonClick}
            onPointerDown={onMicPointerDown}
            onPointerMove={onMicPointerMove}
            onPointerUp={onMicPointerUp}
            onPointerLeave={onMicPointerLeave}
            onPointerCancel={onMicPointerCancel}
            onContextMenu={(e) => { e.preventDefault(); void openMicMenu(); }}
            disabled={plainTextOnly || disabled || dictationState === "finalizing"}
            aria-busy={dictationState === "starting"}
            aria-pressed={realtimeCallLiveHere || dictationActive}
            aria-haspopup="menu"
            aria-expanded={micMenuOpen}
            data-testid="composer-mic-button"
            className={`composer-mic-button${dictationState === "starting" ? " is-preparing" : ""}${slideUi.slideActive ? " is-sliding" : ""}${
              realtimeCallLiveHere
                ? realtimeCallMuted
                  ? " is-realtime-live is-realtime-muted"
                  : " is-realtime-live"
                : dictationLocked
                  ? ` is-locked${dictationSpeaking ? " is-locked-speaking" : ""}`
                  : dictationActive
                    ? " is-dictation"
                    : ""
            }${dictationState === "finalizing" ? " is-finalizing" : ""}${
              remoteMic
                ? remoteMic.phase === "recording"
                  ? " is-remote-recording"
                  : remoteMic.phase === "connected" || remoteMic.phase === "finalizing"
                    ? " is-remote-idle"
                    : "" // inviting/pending：邀请 chip 在场，图标保持默认色
                : ""
            }`}
            aria-label={
              realtimeCallLiveHere
                ? realtimeCallMuted
                  ? "实时通话已静音 · 点击取消静音"
                  : "实时通话中 · 点击静音"
                : remoteMic
                  ? remoteMic.phase === "inviting" || remoteMic.phase === "pending"
                    ? "取消手机邀请"
                    : `${remoteMic.phoneName} 已连接 · 点击断开`
                  : dictationState === "starting"
                    ? "语音输入 · 点击取消"
                    : dictationState === "finalizing"
                      ? "正在定稿…"
                      : dictationLocked
                        ? "可以说话 · 连续语音输入已锁定 · 点击解锁"
                        : dictationActive
                          ? "可以说话 · 点击结束语音输入"
                          : "语音输入（短按语音转文字 · 按住向左拖拽锁住进入实时通话 / 长按选麦克风）"
            }
            title={
              realtimeCallLiveHere
                ? realtimeCallMuted
                  ? "实时通话已静音 · 点击取消静音"
                  : "实时通话中 · 点击静音"
                : remoteMic
                  ? remoteMic.phase === "inviting" || remoteMic.phase === "pending"
                    ? "取消手机邀请"
                    : `${remoteMic.phoneName} 已连接 · 点击断开`
                  : dictationState === "starting"
                    ? "语音输入 · 点击取消"
                    : dictationState === "finalizing"
                      ? "正在定稿…"
                      : dictationLocked
                        ? "可以说话 · 连续语音输入已锁定 · 点击解锁"
                        : dictationActive
                          ? "可以说话 · 点击结束语音输入"
                          : "语音输入（短按语音转文字 · 按住向左拖拽锁住进入实时通话 / 长按选麦克风）"
            }
          >
            {dictationLocked ? (
              <svg viewBox="0 0 24 24" fill="none" className="mic-icon" aria-hidden="true">
                <rect
                  x="5"
                  y="10.5"
                  width="14"
                  height="9.5"
                  rx="2.2"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <path
                  d="M8 10.5V8a4 4 0 0 1 8 0v2.5"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none" className="mic-icon" aria-hidden="true">
                <rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.5" />
                <path
                  d="M5.5 11.5a6.5 6.5 0 0 0 13 0"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <path d="M12 18v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            )}
          </button>
          {slideUi.slideActive ? (
            <div className="composer-mic-slide" aria-hidden="true">
              <SlideToLock
                ref={slideTrackRef}
                thumbX={slideUi.slideX}
                max={slideUi.max}
                dragging={slideUi.sliding}
                locked={slideUi.slideLocked || slideUi.slideAtLock}
                mode="realtime"
              />
            </div>
          ) : null}
          {micMenuOpen ? (
            <div className="composer-mic-menu" role="menu" aria-label="选择麦克风设备">
              {/* 连续免手（锁定后麦克风常驻、发送不停、静音自动分段）经「长按麦克风 → 向左滑动」进入。
                  这里的菜单只留设备选择；已锁定时顶部给一个解锁入口。 */}
              {dictationLocked ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="composer-mic-menu__unlock"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setMicMenuOpen(false);
                      unlockDictation();
                    }}
                  >
                    <span className="composer-mic-menu__unlock-icon" aria-hidden="true">🔒</span>
                    <span>连续语音已锁定 · 点此解锁</span>
                  </button>
                  <div className="composer-mic-menu__divider" role="separator" />
                </>
              ) : null}
              <div className="composer-mic-menu__header">麦克风设备</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!selectedMicId}
                className={`composer-mic-menu__item${!selectedMicId ? " is-selected" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelectMic("");
                }}
              >
                <span className="composer-mic-menu__check" aria-hidden="true">
                  {!selectedMicId ? "✓" : ""}
                </span>
                <span className="composer-mic-menu__label">系统默认</span>
              </button>
              {micDevicesLoading && micDevices.length === 0 ? (
                <div className="composer-mic-menu__hint">正在获取设备…</div>
              ) : micDevices.length === 0 ? (
                <div className="composer-mic-menu__hint">未找到可用麦克风</div>
              ) : (
                micDevices.map((d) => (
                  <button
                    key={d.deviceId || d.label}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selectedMicId === d.deviceId}
                    className={`composer-mic-menu__item${
                      selectedMicId === d.deviceId ? " is-selected" : ""
                    }`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleSelectMic(d.deviceId);
                    }}
                  >
                    <span className="composer-mic-menu__check" aria-hidden="true">
                      {selectedMicId === d.deviceId ? "✓" : ""}
                    </span>
                    <span className="composer-mic-menu__label">{d.label}</span>
                  </button>
                ))
              )}
              <div className="composer-mic-menu__divider" role="separator" />
              <div className="composer-mic-menu__header">手机麦克风</div>
              {phoneMicsLoading && phoneMics.length === 0 ? (
                <div className="composer-mic-menu__hint">正在获取手机…</div>
              ) : phoneMics.length === 0 ? (
                <div className="composer-mic-menu__hint">没有可用的手机</div>
              ) : (
                phoneMics.map((p) => {
                  const offline = p.availability === "offline";
                  return (
                    <button
                      key={p.device_id || p.token_hash}
                      type="button"
                      role="menuitem"
                      disabled={offline}
                      className={`composer-mic-menu__item composer-mic-menu__item--phone${
                        offline ? " is-offline" : ""
                      }`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        void handleSelectPhoneMic(p);
                      }}
                    >
                      <span className="composer-mic-menu__check" aria-hidden="true" />
                      <span className="composer-mic-menu__label">
                        {String(p.device_name || "").trim() || "手机"}
                      </span>
                      <span className="composer-mic-menu__badge">
                        {offline ? "离线" : p.availability === "wakeable" ? "可唤醒" : "在线"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          onClick={isStopMode ? onStop : handleComposerSend}
          disabled={disabled || (!isStopMode && (hasPendingRefs || (loading ? (isEmpty && !directSubagent?.hasSelection) : (!canSend && !directSubagent?.hasSelection))))}
          className={`send-button${isStopMode ? " is-stop" : ""}`}
          aria-label={isStopMode ? "Stop" : "Send"}
        >
          {isStopMode ? "■" : "↑"}
        </button>
      </div>
    </form>
  );
}

/**
 * memo 边界：流式合帧后 ChatConversationPanel 每帧仍会整体重渲染，composer 若跟着重渲染会打断
 * Slate 编辑器内部维护的光标/选区。onSubmit/onStop 由父组件传入恒定身份的派发器（见
 * ChatConversationPanel 的 stableSendForComposer/stableStopForComposer），其余 props 在纯流式期间
 * （用户没在打字/换模型/加附件）本就不变——两者叠加，此 memo 能在流式 token 到达时真正跳过整棵
 * composer 子树的重渲染。
 */
export default memo(DesktopChatComposerPill);
