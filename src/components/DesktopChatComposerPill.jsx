import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import SlideToLock, { STL_THUMB_SIZE, STL_TRACK_PAD, STL_LOCK_RATIO } from "./SlideToLock.jsx";
import "./composer-focus-cue.css";
import "./unified-nav-focus.css";
import {
  buildUnifiedSlashOptions,
} from "../flops-chat-ui/directSubagent.js";
import {
  enumerateMicDevices,
  getPreferredMicDeviceId,
  setPreferredMicDeviceId,
} from "../utils/voiceDictation.js";

const MIC_LONG_PRESS_MS = 200;
const MIC_SLIDE_DEADZONE = 6;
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
  directSubagent = null,
  onSlashSkillMatchChange = null,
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
  // 输入首行 `/xxx` 触发下拉，懒加载 /api/global-skills（native + 用户全局），键盘/鼠标选中后
  // 经 composer.insertSkillPillFromSlash 插入 skill-pill（发送时序列化为 `/slug\n`）。
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  useEscClaim(slashMenuOpen || Boolean(directSubagent?.menuOpen));
  const slashDismissedQueryRef = useRef(null);
  const slashQueryRef = useRef(slashQuery);
  slashQueryRef.current = slashQuery;
  const [slashMenuActiveIdx, setSlashMenuActiveIdx] = useState(0);
  const [slashMenuSkills, setSlashMenuSkills] = useState([]);
  const [slashMenuLoading, setSlashMenuLoading] = useState(false);
  const slashMenuRef = useRef(null);

  const loadSlashSkills = useCallback(async () => {
    if (slashMenuLoading || slashMenuSkills.length > 0) return;
    setSlashMenuLoading(true);
    try {
      const base = String(serverBaseUrl || "").trim().replace(/\/$/, "");
      const r = await fetch(`${base}/api/global-skills`, {
        headers: typeof getAuthHeaders === "function" ? getAuthHeaders() : {},
      });
      if (!r.ok) return;
      const d = await r.json();
      const native = (Array.isArray(d.native_skills) ? d.native_skills : []).map((s) => ({
        ...s,
        _isNative: true,
        _label: s.description || s.slug,
      }));
      const user = (Array.isArray(d.global_skills) ? d.global_skills : []).map((s) => ({
        ...s,
        _isNative: false,
        _label: s.description || s.slug,
      }));
      setSlashMenuSkills([...native, ...user]);
    } catch {
      /* ignore */
    } finally {
      setSlashMenuLoading(false);
    }
  }, [slashMenuLoading, slashMenuSkills.length, serverBaseUrl, getAuthHeaders]);

  // 检测首行 `/xxx`：已有 skill-pill（skillSlug）时收起；否则据当前查询开合并更新过滤。
  useEffect(() => {
    if (!plainTextOnly && slashQuery !== null) {
      if (slashDismissedQueryRef.current === slashQuery) return;
      slashDismissedQueryRef.current = null;
      setSlashMenuActiveIdx(0);
      if (!slashMenuOpen) {
        setSlashMenuOpen(true);
        void loadSlashSkills();
      }
    } else {
      slashDismissedQueryRef.current = null;
      if (slashMenuOpen) setSlashMenuOpen(false);
    }
  }, [slashQuery, slashMenuOpen, loadSlashSkills, plainTextOnly]);

  const slashMenuFiltered = useMemo(
    () => buildUnifiedSlashOptions(slashMenuSkills, slashQuery),
    [slashMenuSkills, slashQuery],
  );
  // ref 供 keydown 同步读取（闭包问题）
  const slashMenuFilteredRef = useRef(slashMenuFiltered);
  slashMenuFilteredRef.current = slashMenuFiltered;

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
      composerRef.current?.insertSkillPillFromSlash(slug);
      setSlashMenuOpen(false);
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [composerRef, directSubagent],
  );

  const scrollSlashMenuItemIntoView = useCallback((idx) => {
    requestAnimationFrame(() => {
      const menu = slashMenuRef.current;
      if (!menu) return;
      const item = menu.querySelectorAll(".slash-skill-menu__item")[idx];
      if (item) item.scrollIntoView({ block: "nearest" });
    });
  }, []);

  // 斜杠菜单打开时拦截导航键；未打开（或非导航键）时透传给宿主的 onComposerKeyDown。
  // 平台穿插键不在选中分支内 → 让 send_queue 穿插路径继续走宿主 handler，两者不冲突。
  const handleComposerKeyDownWithSlash = useCallback(
    (e) => {
      if (directSubagent?.handleKeyDown?.(e)) {
        if (e.key === "Escape") e.nativeEvent?.stopPropagation?.();
        return;
      }
      if (slashMenuOpen && !directSubagent?.menuOpen && !directSubagent?.hasSelection) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashMenuActiveIdx((i) => {
            const next = Math.min(i + 1, slashMenuFilteredRef.current.length - 1);
            scrollSlashMenuItemIntoView(next);
            return next < 0 ? 0 : next;
          });
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashMenuActiveIdx((i) => {
            const next = Math.max(i - 1, 0);
            scrollSlashMenuItemIntoView(next);
            return next;
          });
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.nativeEvent?.stopPropagation?.();
          slashDismissedQueryRef.current = slashQueryRef.current;
          setSlashMenuOpen(false);
          return;
        }
        if (
          (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) ||
          (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)
        ) {
          // Tab / Enter（无修饰键）= 选中当前高亮项；preventDefault 同时阻止 composer 默认的 Enter→send
          e.preventDefault();
          const skill = slashMenuFilteredRef.current[slashMenuActiveIdx];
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

  // mic 按钮点击：手机语音进行中 → 委托 store 的远程分支（断开/取消邀请，与 chip 按钮等价）；
  // 锁定（连续免手）中 → 单击即解锁并定稿；否则启停本地听写（store 内部据 dictationState 决定
  // 启动 / 结束定稿）。锁定只能经长按弹出的滑动控件进入。
  const onMicClick = useCallback(() => {
    if (remoteMicActiveRef.current) {
      handleRemoteMicClick();
      return;
    }
    toggleLocalDictation();
  }, [handleRemoteMicClick, toggleLocalDictation]);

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
  const micLongPressTimerRef = useRef(null);
  const micLongPressFiredRef = useRef(false);
  const micPressedRef = useRef(false);

  const openMicMenu = useCallback(async () => {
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

  const clearMicLongPressTimer = useCallback(() => {
    if (micLongPressTimerRef.current) {
      clearTimeout(micLongPressTimerRef.current);
      micLongPressTimerRef.current = null;
    }
  }, []);

  // -------------------- 长按滑动锁定（麦克风向左展开成轨道） --------------------
  // 长按麦克风 → 轨道自按钮向左展开成 pointer-events:none 的纯展示 overlay；按钮在 pointerdown 时已
  // 抓取指针捕获，故其后所有 pointermove/up 都落回按钮上（且 pointerleave 被抑制）——同一次按压无缝
  // 转成拖动。pointermove 把「向左位移」换算成 thumbX 传给 SlideToLock；越过 LOCK_RATIO 即锁定，
  // 松手未越过则弹回；从未真正拖动（原地长按）则打开设备菜单（兼容旧长按手势）。
  const [slideActive, setSlideActive] = useState(false);
  const [slideX, setSlideX] = useState(0);
  const [sliding, setSliding] = useState(false);
  const [slideLocked, setSlideLocked] = useState(false);
  const [slideAtLock, setSlideAtLock] = useState(false);
  const slideActiveRef = useRef(false);
  const slideLockedRef = useRef(false);
  const slideAtLockRef = useRef(false);
  const slideMovedRef = useRef(false);
  const slideStartXRef = useRef(0);
  const slideMaxRef = useRef(0);
  const slideTrackRef = useRef(null);
  const micPointerXRef = useRef(0);
  const dictationLockedRef = useRef(false);
  dictationLockedRef.current = dictationLocked;

  const setSlideActiveBoth = useCallback((v) => {
    slideActiveRef.current = v;
    setSlideActive(v);
  }, []);

  // 轨道实际可用行程（像素）：轨道内宽 − 滑块 − 两侧内边距
  const computeSlideMax = useCallback(() => {
    const track = slideTrackRef.current;
    if (!track) return 0;
    return Math.max(0, track.clientWidth - STL_THUMB_SIZE - STL_TRACK_PAD * 2);
  }, []);

  // 拖到末端：闪一下「已锁定」后真正锁定并收起轨道
  const finishSlideLock = useCallback(() => {
    if (slideLockedRef.current) return;
    slideLockedRef.current = true;
    setSlideLocked(true);
    setSlideAtLock(false);
    setSliding(false);
    setSlideX(slideMaxRef.current || computeSlideMax());
    setTimeout(() => {
      lockDictation();
      setSlideActiveBoth(false);
    }, 220);
  }, [computeSlideMax, lockDictation, setSlideActiveBoth]);

  // 长按计时到点：展开轨道，进入拖动态（起点 = 当前指针 X，随后 pointermove 相对它算位移）
  const beginSlide = useCallback(() => {
    micLongPressFiredRef.current = true; // 抑制随后的 click，避免被当普通点击启停听写
    slideLockedRef.current = false;
    slideAtLockRef.current = false;
    slideMovedRef.current = false;
    slideStartXRef.current = micPointerXRef.current;
    slideMaxRef.current = 0;
    setSlideLocked(false);
    setSlideAtLock(false);
    setSlideX(0);
    setSliding(true);
    setSlideActiveBoth(true);
    // 轨道渲染后测量最大行程（此帧 DOM 尚未布局，放到下一帧）
    requestAnimationFrame(() => {
      slideMaxRef.current = computeSlideMax();
    });
  }, [computeSlideMax, setSlideActiveBoth]);

  // 长按 → 同时弹出输入源菜单 + 滑动锁定轨道
  const handleMicLongPress = useCallback(() => {
    if (dictationLockedRef.current || remoteMicActiveRef.current) {
      micLongPressFiredRef.current = true;
      void openMicMenu();
      return;
    }
    void openMicMenu();
    beginSlide();
  }, [beginSlide, openMicMenu]);

  // 拖动中的指针移动：换算 thumbX（向左为正）。始终记录最新指针 X 供 beginSlide 取起点。
  const onMicPointerMove = useCallback(
    (e) => {
      micPointerXRef.current = e.clientX;
      if (!slideActiveRef.current || slideLockedRef.current) return;
      const max = slideMaxRef.current || computeSlideMax();
      slideMaxRef.current = max;
      let dx = slideStartXRef.current - e.clientX; // 向左移动 = 正
      dx = Math.max(0, Math.min(max, dx));
      if (dx > MIC_SLIDE_DEADZONE) {
        if (!slideMovedRef.current) setMicMenuOpen(false); // 开始滑动即关菜单
        slideMovedRef.current = true;
      }
      setSlideX(dx);
      const atLock = max > 0 && dx >= max * STL_LOCK_RATIO;
      if (atLock !== slideAtLockRef.current) {
        slideAtLockRef.current = atLock;
        setSlideAtLock(atLock);
      }
    },
    [computeSlideMax],
  );

  // 松手/离开/取消：清计时器、释放捕获。若滑到了锁位置 → 执行锁定；否则弹回/开菜单。
  const endMicPress = useCallback(
    (e) => {
      micPressedRef.current = false;
      clearMicLongPressTimer();
      try {
        if (e?.pointerId != null) e.currentTarget?.releasePointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
      if (!slideActiveRef.current || slideLockedRef.current) return;
      // 滑到了锁位置 → 真正锁定
      if (slideAtLockRef.current) {
        finishSlideLock();
        return;
      }
      const moved = slideMovedRef.current;
      setSliding(false); // 关掉拖动态 → CSS 过渡生效
      setSlideX(0); // 弹簧回弹到起点
      if (!moved) {
        setSlideActiveBoth(false);
      } else {
        // 让回弹动画走完再卸载轨道
        setTimeout(() => {
          if (!slideLockedRef.current) setSlideActiveBoth(false);
        }, 260);
      }
    },
    [clearMicLongPressTimer, openMicMenu, setSlideActiveBoth],
  );

  const onMicPointerDown = useCallback(
    (e) => {
      // 关键：只在“真正按下”时启动长按计时。hover / pointermove 的 e.buttons 为 0，直接忽略；
      // 非主键（右键/中键）也忽略。捕获指针以保证之后一定能收到 pointerup。
      if (e.buttons === 0) return; // 无按压位 = 悬停，绝不触发
      if (e.button != null && e.button !== 0) return; // 非主键
      if (disabled) return;
      micPressedRef.current = true;
      micLongPressFiredRef.current = false;
      micPointerXRef.current = e.clientX;
      try {
        e.currentTarget?.setPointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
      clearMicLongPressTimer();
      micLongPressTimerRef.current = setTimeout(() => {
        micLongPressTimerRef.current = null;
        if (!micPressedRef.current) return;
        micLongPressFiredRef.current = true;
        handleMicLongPress();
      }, MIC_LONG_PRESS_MS);
    },
    [disabled, clearMicLongPressTimer, handleMicLongPress],
  );

  const handleMicButtonClick = useCallback(() => {
    if (micLongPressFiredRef.current) {
      micLongPressFiredRef.current = false;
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

  useEffect(() => () => clearMicLongPressTimer(), [clearMicLongPressTimer]);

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
          <div className="slash-skill-menu" role="listbox" aria-label="选择技能或直调命令" ref={slashMenuRef}>
            {slashMenuLoading && slashMenuFiltered.length === 0 ? (
              <div className="slash-skill-menu__loading">加载中…</div>
            ) : slashMenuFiltered.length === 0 ? (
              <div className="slash-skill-menu__empty">无匹配项</div>
            ) : (
              slashMenuFiltered.map((item, idx) => {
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
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={idx === slashMenuActiveIdx}
                    data-slash-kind="skill"
                    className={`slash-skill-menu__item${idx === slashMenuActiveIdx ? " is-active" : ""}`}
                    onMouseDown={(e) => {
                      /* 用 mousedown 而非 click，防止 editor blur 先触发 */
                      e.preventDefault();
                      handleSlashSelect(item);
                    }}
                    onMouseEnter={() => setSlashMenuActiveIdx(idx)}
                  >
                    <span className="slash-skill-menu__slug">/{skill.slug}</span>
                    {skill._isNative ? <span className="slash-skill-menu__badge">内置</span> : null}
                    {skill._label && skill._label !== skill.slug ? (
                      <span className="slash-skill-menu__desc">{skill._label.slice(0, 60)}</span>
                    ) : null}
                  </button>
                );
              })
            )}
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
            onPointerUp={endMicPress}
            onPointerLeave={endMicPress}
            onPointerCancel={endMicPress}
            onContextMenu={(e) => { e.preventDefault(); void openMicMenu(); }}
            disabled={plainTextOnly || disabled || dictationState === "finalizing"}
            aria-busy={dictationState === "starting"}
            aria-pressed={dictationActive}
            aria-haspopup="menu"
            aria-expanded={micMenuOpen}
            className={`composer-mic-button${dictationState === "starting" ? " is-preparing" : ""}${slideActive ? " is-sliding" : ""}${
              dictationLocked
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
              remoteMic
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
                    ? dictationState === "finalizing"
                      ? "正在定稿…"
                      : "可以说话 · 点击结束语音输入"
                    : "语音输入（长按锁定 / 选择麦克风）"
            }
            title={
              remoteMic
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
                    : "语音输入（长按锁定 / 选择麦克风）"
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
          {slideActive ? (
            <div className="composer-mic-slide" aria-hidden="true">
              <SlideToLock
                ref={slideTrackRef}
                thumbX={slideX}
                max={slideMaxRef.current}
                dragging={sliding}
                locked={slideLocked || slideAtLock}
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
