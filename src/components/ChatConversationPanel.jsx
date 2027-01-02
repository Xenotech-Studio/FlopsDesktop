import {
  base64ToBytes,
  wrapKConvForWire,
} from "../flops-chat-ui/crypto/index.js";
import { extractInjectionAttachments } from "../flops-chat-ui/userMessageMedia.js";
import MinimizeWorkspaceButton from "./MinimizeWorkspaceButton.jsx";
import { useStatusCapsuleMotion, WorkspaceStatusCapsule } from "./ConversationStatusCapsules.jsx";
import { normalizeCocoderLayout, performanceTabDevice, performanceTabKey } from "../cocoder-ui-core/lib/cocoderIdentity.js";
import { mergeDocumentBlocks } from "../utils/mergeCallDocumentBlocks.js";
import { injectionBlocks, reconcileInjections, upsertTriggerTaskEventMessage } from "../utils/injectionIdentity.mjs";
import { startInputPresentation, projectInputPresentation, reconcilePendingPresentation } from '../utils/inputPresentation.mjs';
import { cancelAndRefreshInput, isPendingInput } from '../utils/queueCancellation.mjs';
import { mergeDeliveredInput } from '../utils/inputOutbox.mjs';
import { createRegenerateRequest, regenerateRequestBody, findRegenerateTarget } from '../utils/regenerateRequest.mjs';
import { insertExternalReferenceIntoComposer } from "../utils/insertExternalReference";
import '../flops-chat-ui/conversationReferences.css';
import { ConversationReferencesProvider } from "../flops-chat-ui/ConversationReferences.jsx";
import { useComposerReferences, useConversationReferencePaste, useInsertConversationReference } from '../flops-chat-ui/useComposerReferences.js';
import { flopsRefsUnavailable, FLOPS_REFS_UNAVAILABLE_TEXT, requireReadableQueueMessage } from '../flops-chat-ui/flopsRefsState.js';
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, MoveHorizontal, Pin } from "lucide-react";
import { filterMainVisibleItemsByKind } from "./auxTabDisplayFilter.mjs";
import {
  applyCocoderDomHandoff,
  applyCowriterDocHandoffBeforeMount,
  buildCocoderDeviceStatusSnapshot,
  checkCocoderCloseSafety,
  consumeMainReclaimHandoff,
  extractCocoderDomHandoff,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
  makeAuxItemKey,
  snapshotCleanCocoderBaselinesInContainer,
  stashMainReclaimHandoff,
} from "../lib/auxWorkspaceHandoff.js";
import { createPortal, flushSync } from "react-dom";
import { fetchRuntimeCoreOrV1 } from "../lib/runtimeCoreOrV1Fetch.js";
import {
  MANUAL_COMPACTION_UNKNOWN_MESSAGE,
  manualCompactionStatusForUi,
  normalizeManualCompactionStatusPayload,
  resolveManualCompactionPost,
} from "../utils/manualCompactionStatus.js";
import {
  createManualCompactionRequestId,
  EXTREME_COMPACTION_MODE,
  readManualCompactionCapability,
} from "../utils/manualCompactionCapability.js";
import * as composerPerfDebug from "../lib/composerPerfDebug.js";
import {
  activeComposerFocusRegistry,
  clearComposerPillFocusCue,
  triggerComposerPillFocusCue,
} from "../lib/focusActiveComposer.mjs";
import {
  UsageHoverTooltip,
  resolveContextCompressDividerPlacement,
  RegenerateConfirmModal,
  FlowDocItemMetaProvider,
  ChatScrollRootContext,
  ConversationAttachmentsContext,
  ConversationDefaultExecutorContext,
  CocoderRefContext,
  CocoderWorkspaceContext,
  ModelVisionContext,
  TtsPlaybackContext,
  messageAudioController,
  resolveEffectiveSpeechRate,
  // show_visual 图卡回注：事件名/上限/溯源前缀都取共享契约，与 Web 宿主逐字一致
  WIDGET_ECHO_EVENT,
  WIDGET_ECHO_ACK_EVENT,
  WIDGET_ECHO_MAX_TEXT,
  WIDGET_ECHO_QUEUE_SOFT_MAX,
  formatWidgetEcho,
  // Coplanner 任务卡自动聚焦：对话级读/未读消费模型
  latestTaskJump,
  readCoplannerFocusWatermark,
  writeCoplannerFocusWatermark,
  useTopBarWidgets,
  ComposerAutoOpenPackagesHint,
  resolvePendingAutoOpenPackages,
  applyToolPackageNavResultToOpened,
  DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE,
  buildSlashSkillPayload,
  recordSlashRecentUsage,
  DIRECT_SUBAGENT_SOURCE,
  DirectSubagentComposerBar,
  useDirectSubagentComposer,
  isDirectSubagentQueueItem,
  detectDirectSubagentCommand,
} from "../flops-chat-ui";
import ChatConversationMessages from "./ChatConversationMessages.jsx";
import ProtectedReplyThread from "./ProtectedReplyThread.jsx";
import ReplyRecommendations, { CapsuleScrollOverflow } from "./ReplyRecommendations.jsx";
import { loadReplyRecommendations } from "../lib/loadReplyRecommendations.js";
import { useReplyRecommendations } from "../lib/useReplyRecommendations.js";
import {
  buildTabRecommendationSelection,
  finishDictationBeforeRecommendationSend,
  isEditableRecommendationPreview,
  resolveComposerProtectedAdoption,
  resolveRecommendationMatch,
  selectActiveRecommendations,
  shouldClearUnadoptedPreviewOnUnlink,
} from "../lib/replyRecommendationsState.js";
import {
  IDLE_DRAFT_CONTINUATION,
  appendContinuationToSlateDocument,
  beginDraftContinuationLoading,
  buildContinuationDraftContext,
  computeDraftSignature,
  cycleDraftContinuation,
  reconcileDraftContinuationOnUserEdit,
  resolveDraftContinuationSuccess,
  resolveEffectiveRecommendationDisplay,
  revertDraftContinuationPreview,
  shouldRevertContinuationOnRevoke,
  shouldSuppressDraftPersistForContinuation,
} from "../lib/draftContinuationState.js";
import { createReplyRecommendationsScrollController } from "../lib/replyRecommendationsScrollState.js";
import { useLocalDictation } from "../lib/localDictationStore.jsx";
import { resumeInboxEvidence, subscribeResumeInbox } from "../lib/conversationResumeInbox.js";
import {
  conversationResumeSuggestion, latestConversationInstant, resolveReplySuggestionOptions,
} from "../lib/conversationResumeSuggestion.js";
import { marketIdOf, modelSupportsVision } from "../utils/models.js";
import ChatSkeleton from "./ChatSkeleton.jsx";
import ComposerContextRing from "./ComposerContextRing.jsx";
import ContextRingHoverCard from "./ContextRingHoverCard.jsx";
import { useContextUsage } from "../hooks/useContextUsage.js";
import { contextUsageMeter } from "../utils/contextUsage.mjs";
import { loadRawMessagesThroughIndex } from "../utils/contextCompressNavigation.mjs";
import ComposerExecutorPill from "./ComposerExecutorPill.jsx";
import AgentPicker from "./AgentPicker.jsx";
import ConfirmDialog from "./ConfirmDialog.jsx";
import { formatAgentDisplayLabel } from "../utils/agentDisplay.js";
import { hasConversationAgentMessages } from "../utils/conversationAgentSwitch.js";
import { chatStreamRunId, classifyActiveRun, isRunAlreadyActiveError } from "../utils/activeRunFollow.js";
import ModelPicker from "./ModelPicker.jsx";
import ThinkingStrengthPicker from "./ThinkingStrengthPicker.jsx";
import { useThinkingStrength } from "../hooks/useThinkingStrength.js";
import { speedModesForModel, useSpeedPreference } from "../hooks/useSpeedPreference.js";
import {
  rawMessagesToLocal,
  truncateMessagesAfterLastUser,
  mapRawMessageIndexToLocalAssistantIndex,
  resolveLocalAssistantIndexFromRawUsageIndex,
} from "../utils/messageTransform.js";
import {
  formatUsageHoverDetail,
  formatConversationContextCompressionSummary,
  getConversationContextCompressionStats,
} from "../utils/formatUsage.js";
import { resolveCompletedAtByAssistantIdx } from "../utils/replyCompletionTime.js";
import { withTimeout, streamChatMessage, streamChatV2SubscribeLoop } from "../lib/streamChat.js";
import { subscribeAppForeground, getForegroundEpoch } from "../lib/appForeground.js";
import { createAssistantChatStreamSession } from "../lib/createAssistantChatStreamSession.js";
import { globalVoiceAudio } from "../utils/globalVoiceAudio.js";
import {
  fetchConversationTtsSpeechRate,
  fetchTtsVoicesState,
  isTtsSpeechRate,
  saveConversationTtsSpeechRate,
} from "../utils/ttsVoices.js";
import { ConversationAudioProvider } from "../utils/conversationAudio.js";
import { createComposerDraft, isComposerDraftEmpty, restoreComposerDraft } from "../utils/composerDraft.js";
import { markRegenerateConfirm, markChatSend, reportEotUiReady, markEotStage, markEotGetConv, markStopClick, markStopStage, reportStopReady } from "../lib/regenerateTimer.js";
import CowriterDocPane from "./CowriterDocPane.jsx";
import CoplannerPane from "./CoplannerPane.jsx";
import CocoderPane from "../cocoder-ui-core/components/CocoderPane.jsx";
import PortForwardDialogHost, { CocoderPortIndicator, openPortForwardDialog } from "./CocoderPorts.jsx";
import CobrowserPane from "./CobrowserPane.jsx";
import CocoderFileTree from "../cocoder-ui-core/components/CocoderFileTree.jsx";
import CocoderAddRootModal from "../cocoder-ui-core/components/CocoderAddRootModal.jsx";
// core CocoderPane 不再自 import 左区模式胶囊（宿主 chrome，含全部 sidebar 模式），由宿主注入。
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
import {
  dispatchCobrowserManagementOpen,
  hasTopLevelManagementRouter,
  notifyCobrowserManagementHostReady,
  registerCobrowserManagementHost,
} from "../lib/cobrowserManagementRouter.js";
import {
  registerCobrowserShowDocHost,
  resolveCobrowserShowDocPath,
  allocateComposerDraftTimestamp,
  advanceComposerDraftWatermark,
  getLastAllocatedComposerDraftTimestamp,
  registerComposerDraftHost,
  recordFlushedComposerDraft,
  getLatestFlushedComposerDraft,
  inspectComposerDraftConflict,
  notifyComposerDraftConflict,
  clearComposerDraftConflictForConversation,
  formatComposerDraftErrorNotice,
  runSerializedComposerDraftWrite,
  stashComposerDraftConflictBackups,
  getComposerDraftConflictBackups,
  loadComposerDraftConflictBackups,
  removeComposerDraftConflictBackups,
  clearComposerDraftConflictBackup,
  hasUnpersistedConflictBackups,
  retryUnpersistedConflictBackups,
  scrubComposerDraftCoordinatorMemory,
  hasComposingSiblingForConversation,
  getConflictingSiblingDrafts,
  getConflictingSiblingDraft,
  hasAnyDirtySiblingForConversation,
  extractComposerDraftPreviewText,
} from "../lib/cobrowserShowDocBridge.js";
import {
  formatCocoderOpenErrorMessage,
  isUnknownStatToolError,
  mergePickModalDevices,
  normalizeRefLineRange,
  resolvePickedTargetPath,
  showDocReasonFromError,
  suggestRootDirForRef,
} from "../cocoder-ui-core/lib/cocoderRefWorkspacePick.js";

/** CocoderPane（cocoder-ui-core 共享子模块）只接一个 LeadControls 组件、不透传形态开关，
 *  胶囊形态就绑成另一个组件递进去。模块级常量：身份稳定，不会每次渲染都换组件重挂。 */
function LeftPaneLeadControlsCapsule(props) {
  return <LeftPaneLeadControls {...props} switcher="capsule" />;
}
import MessageDetailsModal from "./MessageDetailsModal.jsx";
import SubagentViewModal from "./SubagentViewModal.jsx";
import {
  rootFromId,
  rootIdFor,
  parseRootId,
  pathBasename,
  isPathWithinRoot,
  cocoderListAgentTerminals,
  cocoderListDevices,
  cocoderListDir,
  cocoderStatFile,
} from "../cocoder-ui-core/lib/cocoderFs.js";
import { registerActiveUrlOpener } from "../lib/externalUrlRouter.js";
import { conversationLinkOpenRequest } from "./sharedTabLogic.mjs";
import {
  isTerminalKey,
  parseTerminalKey,
  terminalKeyFor,
  terminalKeyWithName,
  splitTerminalKeysAndNames,
  newTerminalId,
  killTerminalClient,
  mergeAgentTerminals,
  pruneExitedTermKeys,
  pruneTermGoneInfo,
  reconcileTerminalLayoutSync,
} from "../cocoder-ui-core/lib/cocoderTerminal.js";
import { useCocoderDeviceList } from "../cocoder-ui-core/lib/useCocoderDeviceList.js";
import { cocoderPrefKey, splitCocoderPrefKeys } from "../cocoder-ui-core/lib/cocoderLayoutPrefs.js";
import { isGitTabKey, gitTabKeyFor, parseGitTabKey } from "../cocoder-ui-core/lib/cocoderGitTab.js";
import { isLensTabKey, lensTabKeyFor, lensPendingTabKeyFor, parseLensTabKey } from "../cocoder-ui-core/lib/cocoderLensTab.js";
import SidebarModeSwitcher from "./SidebarModeSwitcher.jsx";
import CowriterFlowDocTreeSidebar from "./CowriterFlowDocTreeSidebar.jsx";
import CoplannerProjectTreeSidebar from "./CoplannerProjectTreeSidebar.jsx";
import FlowtaskCreateProjectModal from "./FlowtaskCreateProjectModal.jsx";
import LeftPaneSidebarPlaceholder from "./LeftPaneSidebarPlaceholder.jsx";
import { DocTreeManager } from "../tree/DocTreeManager.js";
import {
  readChatLayoutMap,
  normalizeCowriterLayoutFromSaved,
  defaultCowriterPaneWidthPx,
  maxCowriterPaneWidthForRow,
  clampCowriterPaneWidthPx,
  effectiveCowriterPaneWidthPx,
  cowriterPanePreferenceForRowPx,
  readCowriterDocPaneWidthFromStorage,
  persistCowriterDocPaneWidthPx,
  readCowriterFlowbasePaneWidthFromStorage,
  persistCowriterFlowbasePaneWidthPx,
  defaultCowriterFlowbasePaneWidthPx,
  readCowriterXwidePaneWidthFromStorage,
  persistCowriterXwidePaneWidthPx,
  defaultCowriterXwidePaneWidthPx,
  readCowriterChatContentMaxWidthFromStorage,
  persistCowriterChatContentMaxWidthPx,
  clampCowriterChatContentMaxWidthPx,
  maxCowriterChatContentWidthForMainPx,
  cowriterChatMainOuterWidthPx,
  COWRITER_CHAT_CONTENT_MAX_DEFAULT_PX,
  COWRITER_CHAT_CONTENT_HARD_MAX_PX,
  COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
  COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
} from "../lib/cowriterLayoutStorage.js";
import {
  THREE_COL_FIT_TREE_MIN_PX as COWRITER_EXTERNAL_TREE_MIN_WIDTH_PX,
  THREE_COL_FIT_TREE_MAX_PX as COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX,
  parseSavedExternalTreeWidthPx,
  resolveExternalTreeWidthPx,
  isNormalWidthThreeColFitEligible,
  computeNormalThreeColFit,
  computeCowriterGroupPaddingLeftPx,
  computeWorkspaceProportionalExpand,
} from "../lib/cowriterThreeColFit.js";
import {
  makeCowriterCreateDraftDocId,
  extractCreateDocFromMdStreamFields,
  cowriterLayoutDocIdsForServer,
  isCowriterCreateDraftDocId,
} from "../utils/cowriterCreateDocDraft.js";
import {
  resolveCowriterActivationTarget,
  resolveCowriterLayoutFromServerIds,
} from "../utils/cowriterSubdocActivation.js";
import {
  COWRITER_CHROME_TEXT_PRESET_STORAGE_KEY,
  readCowriterChromeTextPreset,
} from "../utils/cowriterEditorChromePreset.js";
import { focusOptionsFromServerFocus, serverFocusBodyFromOptions } from "../lib/cowriterServerLayout.js";
import { readCowriterDocItemSnapshot } from "../flowdoc/cowriterDocItemSnapshot.js";
import { resolveBootWorkspaceHint } from "../utils/bootWorkspaceLayoutHint.js";
import { lsGet, lsSet, lsSubscribe, LS_KEYS } from "../lib/localSettings.js";
import { setFlowdocRemoteBase } from "../apis/file_to_url.js";
import PendingImageAttachmentsRow from "./PendingImageAttachmentsRow.jsx";
import SendQueueItemMeta from "./SendQueueItemMeta.jsx";
import DesktopChatComposerPill from "./DesktopChatComposerPill.jsx";
import {
  COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS,
  COMPOSER_BOOT_ERROR_KINDS,
  canRetryComposerBoot,
  classifyComposerBootError,
  formatComposerBootFailureMessage,
  getComposerBootTransientRetryPlan,
  isComposerBootFailureVisible,
  normalizeComposerBootErrorText,
  planRuntimeRecoveryRetry,
} from "../lib/composerBootRecovery.js";
import {
  registerChatDropSurface,
  publishMainChatDropSurface,
  isChatSurfaceDomBlocked,
  observeChatDropBlockingOverlays,
} from "../lib/chatDropSurfaceRegistry.js";
import {
  createCobrowserPointerTabDragController,
  getUntransformedTabRect,
  serializeClientRect,
} from "../lib/cobrowserPointerTabDrag.mjs";
import { computeTabReorderSlot } from "../flops-chat-ui/tabDragSession.js";
import { createTabDragClickSuppressor } from "./CobrowserChromeShared.jsx";
import { useRemoteMicRegistry } from "../lib/remoteMicStore.jsx";
import { truncateMentionTitle, formatMentionLineRange, describeRefChip } from "../utils/chatRefs.js";
import {
  useChatImageAttachments,
  getReadyAttachmentsForSend,
  getQueueableImageAttachments,
  buildChatOutboundMessage,
} from "../utils/chatImageAttachments.js";
import { userMessageRegenDisabledConversationPanel } from "../utils/userMessageEditAvailability.js";
import {
  workspaceFlatTabs,
  activeFlatTabKey,
  planFlatTabStep,
  planWorkspaceModeStep,
  planFlatTabJump,
} from "../utils/workspaceFlatTabs.js";
import { useWorkspaceTabPreview } from "./useWorkspaceTabPreview.js";
import { mountWorkspaceTabBadges } from "../utils/workspaceTabBadges.js";
import { hasVisibleAriaModal, isEscClaimActive } from "../lib/escClaimRegistry.js";
import { isMac } from "../../main/shortcuts.mjs";
import { isWorkspaceNavModifier, isWorkspaceDigitAliasModifier, parseMacModeStepKey, parseMacWorkspaceFoldKey, parseNavDigit } from "../utils/navModifiers.js";
import {
  DEFAULT_MID_GEN_SEND_MODE,
  resolveMidGenerationEnterAction,
  resolveMidGenerationPrimaryAction,
} from "../utils/composerInterjectionShortcut.mjs";

/** 外置目录宽度 localStorage 与内联抽屉宽比（默认/上下限见 cowriterThreeColFit.js） */
const COWRITER_EXTERNAL_TREE_WIDTH_STORAGE_KEY = "flopsCowriterExternalTreeWidth";
const COWRITER_INLINE_TREE_MAX_RATIO = 0.86;
/**
 * 抽屉(全部对话侧栏)开/合的 .conv-sidebar 宽度过渡时长(conversation-sidebar.css = 0.18s)+ 缓冲。
 * 过渡窗口内冻结 .chat-body / .chat-body-main 的逐帧 RO setState，窗口结束后量一次最终宽度提交。
 */
const COWRITER_CONV_SIDEBAR_ANIM_MS = 260;

/**
 * 首屏消息窗口与上滚分页。首屏只拉尾部一小段（够铺满一屏 + 一点余量），
 * 其余上滚按需加载——400 条会让 fetch+解密+解析明显变慢（web 同样 400 也不快），
 * desktop 这里收窄到 60，首屏更快；不够再上滚拉 CHAT_MESSAGES_LOAD_OLDER 批。
 */
const CHAT_MESSAGES_INITIAL_LIMIT = 60;
const CHAT_MESSAGES_LOAD_OLDER = 200;
/** 实验开关：停用聊天列表虚拟化——所有消息按文档流渲染，位置由浏览器原生 overflow-anchor 维持，
 *  不再手动 bottom-anchor。代价：超长对话全挂 DOM。关掉即回 TanStack 虚拟化。 */
const USE_NON_VIRTUAL = true;

/** 实验开关：给非虚拟化的每行加 content-visibility:auto，让浏览器跳过屏外行的渲染/布局/绘制
 *  （接近虚拟化的收益但不卸载 DOM，锚点钉位/滚动稳定都保留）。代价：首次滚过「从没渲染过的屏外行」
 *  时用 intrinsic-size 估高、可能有一次轻微抖动（之后 auto 记住实测高度不再抖）。关掉即全量渲染。 */
const USE_ROW_CV = true;

/** FlowDoc 网页访问域（与 FlopsWeb VITE_FLOWDOC_WEB_ORIGIN 默认值一致），用于粘贴链接转引用 */
const FLOWDOC_WEB_ORIGIN = "https://doc.xenotech.studio";

/**
 * 解析 FlowDoc 访问链接为 docId（与 FlopsWeb Chat.jsx parseFlowDocUrl 一致）。
 * 支持 `<origin>/<docId12>`、`<origin>/r_<root12>`、`<origin>/r_<root12>/<itemId12>`。
 */
/**
 * 左栏宽度桶，三档：
 *   · "xwide"    extra wide（cowriterXwidePaneWidth，独立记忆、默认比宽版再宽一档）：浏览器、项目(coplanner)。
 *   · "flowbase" 宽版（cowriterFlowbasePaneWidth + 不限宽 cap）：Base(flowbase) 文档、
 *                论文双语阅读、代码的 git tab / 磁盘透镜。
 *   · ""         窄版（cowriterPaneWidth + 文字排版 cap）：其余。
 *
 * **必须只有这一个判据**。它曾经在两处各写一遍——渲染侧 leftPaneWidthKind 按它选桶**读**，
 * 拖拽侧按它选桶**写**。加 cobrowser 时只更新了渲染那处，于是在浏览器分栏里拖拽一路在改
 * 窄版的 cowriterPaneWidth，而画面读的是宽版的 cowriterFlowbasePaneWidth：改的和显示的是两个
 * 不同的值，表现为分隔条怎么拖都不动。抽成一处就是为了让这种漏项在结构上不可能发生。
 * 三档化沿用同一原则：读 / 写 / 默认 / 持久化四处都按本函数的返回值分派（见 paneWidthBucketOf）。
 *
 * 纯函数、模块级：拖拽起手的回调声明在组件靠前位置，引用不到渲染尾部才算出的常量。
 */
function leftPaneWidthBucket({ chatLayoutMode, cowriterDocKind, cowriterDocWide, cocoderActiveGitTab, cocoderActiveLensTab }) {
  if (chatLayoutMode === "cobrowser") return "xwide";
  if (chatLayoutMode === "coplanner") return "xwide";
  if (chatLayoutMode === "cowriter") {
    return cowriterDocKind === "flowbase" || (!!cowriterDocWide && cowriterDocKind === "paper") ? "flowbase" : "";
  }
  // cocoder：git 窗口 / 磁盘透镜(treemap) 需横向空间走宽版；普通文件走窄版（与 Web 对齐）。
  if (chatLayoutMode === "cocoder") return cocoderActiveGitTab || cocoderActiveLensTab ? "flowbase" : "";
  return "";
}

// AGENT_TERM_NAME / nextAgentTermNames / mergeAgentTerminals 已下沉 cocoder-ui-core/lib/cocoderTerminal.js
// （纯函数、与服务端 cocoder_layout.py 同款续号规则），此处经 import 复用。

function parseFlowDocUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (`${u.protocol}//${u.host}`.toLowerCase() !== FLOWDOC_WEB_ORIGIN.toLowerCase()) return null;
  if (u.search || u.hash) return null;
  const parts = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
  if (parts.length === 0) return null;
  const HEX12 = /^[0-9a-f]{12}$/i;
  if (parts.length === 1) {
    const p = parts[0];
    if (HEX12.test(p)) return p.toLowerCase();
    if (p.startsWith("r_") && HEX12.test(p.slice(2))) return p.slice(2).toLowerCase();
    return null;
  }
  if (
    parts.length === 2 &&
    parts[0].startsWith("r_") &&
    HEX12.test(parts[0].slice(2)) &&
    HEX12.test(parts[1])
  ) {
    return parts[1].toLowerCase();
  }
  return null;
}

function applyMessageWindowFromApiPayload(setter, conv) {
  const mw = conv && conv.messages_window;
  if (mw && typeof mw.total === "number") {
    setter({
      total: mw.total,
      viewStart: mw.returned_start,
      hasOlder: !!mw.has_older,
      // 窗口前缀（开头到 viewStart）里的非-meta user 数：发 after_user_index 时补上，把窗口相对
      // 序号还原成服务器要的全量绝对序号（否则窗口没含开头时会回退到更早的轮次）。
      userCountBefore: typeof mw.user_count_before === "number" ? mw.user_count_before : 0,
    });
  } else {
    setter(null);
  }
}

function conversationMessageCountForMeta(conv) {
  const mw = conv?.messages_window;
  if (mw && typeof mw.total === "number") return mw.total;
  const m = conv?.messages;
  return Array.isArray(m) ? m.length : 0;
}

const SUGGESTED_REPLY_PLACEHOLDER = "Tab to use a suggested reply";

/** 贴底：优先虚拟列表 scrollToEnd，否则直接滚滚动容器 */
function snapChatThreadToEndDesktop(scrollRootRef, virtualMessageListRef, shouldFollow) {
  if (virtualMessageListRef?.current?.scrollToEnd) {
    virtualMessageListRef.current.scrollToEnd(shouldFollow);
    return;
  }
  const list = scrollRootRef?.current;
  if (!list) return;
  const apply = () => {
    if (typeof shouldFollow === "function" && !shouldFollow()) return;
    list.scrollTop = list.scrollHeight;
  };
  apply();
  requestAnimationFrame(() => {
    apply();
    requestAnimationFrame(apply);
  });
}

/**
 * 流式跟随贴底。滚不滚由调用方的「跟随意图」(autoFollowRef) 决定，这里不再做距底判定——
 * 几何距离既挡不住「小步上滚被下一个 token 拽回来」，又会在大块内容一帧撑开时误判成
 * 「用户已离开底部」而停止跟随。见 autoFollowRef 处注释。
 */
function scrollThreadToEndDesktop(scrollRootRef, behavior) {
  const list = scrollRootRef?.current;
  if (!list) return;
  list.scrollTo({ top: list.scrollHeight, behavior });
}

function isConversationNotFoundError(e) {
  const m = String(e?.message || e || "").toLowerCase();
  return m.includes("conversation not found");
}

/** `.chat-area` 等滚动容器内将摘要锚点滚到大致垂直居中 */
function scrollChatToContextCompressCentered(scrollRootRef) {
  const container = scrollRootRef?.current;
  if (!container) return;
  const anchor = container.querySelector("[data-flops-context-compress-anchor]");
  if (!anchor) return;
  const cr = container.getBoundingClientRect();
  const er = anchor.getBoundingClientRect();
  const anchorTopInContent = container.scrollTop + (er.top - cr.top);
  const target = anchorTopInContent - container.clientHeight / 2 + er.height / 2;
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTo({ top: Math.min(maxScroll, Math.max(0, target)), behavior: "smooth" });
}

/**
 * 挂起/恢复（刷新/重启续恢复）：把 server GET 附带的 pending_safety_review / pending_ask_user_question
 * 落到 hydrate 出的本地 messages 上，重建可交互的确认/提问卡。
 *
 * - pending_safety_review：按 tool_call_id 匹配 tool block，置 status=awaiting_confirmation + review_id +
 *   review/command/cwd，让 ToolCardFrame 出 approve/reject 按钮（与 web Chat.jsx:2218-2244 同款）。
 * - pending_ask_user_question：防御性兼容（当前 server 尚未下发此字段）。ask_user_question 卡仅按
 *   block.result 判定是否已答，未答时本就会从持久化的 tool_call.arguments 自动渲染交互态；这里仅在 server
 *   将来下发该标记、且历史里混入了 result 时把对应 block 的 result 清空，确保仍渲染为待答态。
 */
function applyPendingUserInteractionToLocal(local, conv, conversationId) {
  if (!Array.isArray(local)) return local;
  let out = local;
  const psr = conv?.pending_safety_review;
  if (psr?.review_id && psr?.tool_call_id) {
    const tcid = String(psr.tool_call_id);
    out = out.map((msg) => {
      if (!Array.isArray(msg?.blocks)) return msg;
      let changed = false;
      const blocks = msg.blocks.map((b) => {
        if (
          b?.type === "tool" &&
          String(b.tool_call_id || "") === tcid &&
          b.status !== "awaiting_confirmation"
        ) {
          changed = true;
          return {
            ...b,
            status: "awaiting_confirmation",
            // P0 归一化出口：统一卡片优先用它的 prompt/options（没有则回退旧字段）
            pending_decision: conv?.pending_decision || undefined,
            review_id: psr.review_id,
            conversation_id: conversationId,
            review: psr.review,
            command: psr.command ?? b.command,
            cwd: psr.cwd ?? b.cwd,
          };
        }
        return b;
      });
      return changed ? { ...msg, blocks } : msg;
    });
  }
  const paq = conv?.pending_ask_user_question;
  if (paq?.tool_call_id) {
    const tcid = String(paq.tool_call_id);
    out = out.map((msg) => {
      if (!Array.isArray(msg?.blocks)) return msg;
      let changed = false;
      const blocks = msg.blocks.map((b) => {
        if (
          b?.type === "tool" &&
          b.tool_name === "ask_user_question" &&
          String(b.tool_call_id || "") === tcid &&
          b.result != null
        ) {
          changed = true;
          return { ...b, result: null };
        }
        return b;
      });
      return changed ? { ...msg, blocks } : msg;
    });
  }
  // 档 B 对话访问 / 批量标题解密授权：GET 投影（含 tool_call_id）→ 把触发它的 list_conversations /
  // request_conversation_access 工具 block 标成 awaiting_authorization + auth_request（按钮内嵌进该卡）。
  const pca = conv?.pending_conversation_access;
  const pta = conv?.pending_titles_authorization;
  const authSrc = pca?.request_id ? { kind: "access", p: pca } : pta?.request_id ? { kind: "titles", p: pta } : null;
  if (authSrc && authSrc.p.tool_call_id) {
    const p = authSrc.p;
    const tcid = String(p.tool_call_id);
    const authReq = {
      kind: authSrc.kind,
      // 重载后从 pending_conversation_access.action 还原 send/read 文案（决策路径不变）。
      action: (["send", "use_agent"].includes(p.action) ? p.action : "read"),
      request_id: String(p.request_id),
      requester_conversation_id: String(p.requester_conversation_id || conversationId || ""),
      count: Number(p.count || (Array.isArray(p.target_ids) ? p.target_ids.length : 0)),
      target_ids: Array.isArray(p.target_ids) ? p.target_ids.map(String) : [],
      target_conversation_id: String(p.target_conversation_id || ""),
      reason: String(p.reason || ""),
      // 刷新/重启恢复出来的卡也要带：否则点允许少带 target_k_agent_wire
      need_conv_key: p.need_conv_key !== false,
      need_agent_key: p.need_agent_key === true,
      target_agent_id: String(p.target_agent_id || ""),
    };
    out = out.map((msg) => {
      if (!Array.isArray(msg?.blocks)) return msg;
      let changed = false;
      const blocks = msg.blocks.map((b) => {
        if (b?.type === "tool" && String(b.tool_call_id || "") === tcid && b.status !== "awaiting_authorization") {
          changed = true;
          return { ...b, status: "awaiting_authorization", auth_request: authReq,
            // P0 归一化出口：同上
            pending_decision: conv?.pending_decision || undefined,
            authorization_error: "" };
        }
        return b;
      });
      return changed ? { ...msg, blocks } : msg;
    });
  }
  return out;
}

/** 从 ask_user_question block 的 arguments 里解析出 questions 列表（与 AskUserQuestionCard.parseQuestions 同口径）。 */
function parseAskQuestionsFromBlock(block) {
  let qs = null;
  try {
    const raw = block && block.arguments;
    const obj = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
    if (Array.isArray(obj.questions)) qs = obj.questions;
  } catch {
    qs = null;
  }
  if (!qs && block && block.result && Array.isArray(block.result.questions)) qs = block.result.questions;
  return Array.isArray(qs) ? qs : [];
}

const ASK_Q_KEY_SEP = "\u0000";
function askQuestionKeySet(items) {
  const set = new Set();
  for (const it of items || []) {
    if (it && typeof it === "object") {
      set.add(`${String(it.header || "")}${ASK_Q_KEY_SEP}${String(it.question || "")}`);
    }
  }
  return set;
}

/**
 * 续起「问题卡显示未选态」修复：去重后保留的是持久化「气泡 A」那张 ask 卡；它在 hydrate 后是新挂载的组件实例，
 * 丢了用户点击时的本地选中态（sel/submitted），只能靠 block.result.answers 还原已选高亮。但服务端落库的 ask
 * 结果常是 {status:"answered"} 而不带卡片要的结构化 answers 数组（web 端因点过的卡不卸载、靠本地态显示选中，
 * 从不依赖 result.answers，故掩盖了这点）→ 桌面续起重挂载后就露馅、渲染成未选可点。
 *
 * 宿主在 onAnswer 里本就拿到了用户提交的 answers（[{header,question,answer}]）。这里把它就近覆盖回匹配的 ask
 * block 的 result，凑齐卡片要的 {status:"answered", answers} → 卡片渲染已选态。匹配按问题文本(header+question)
 * 集合：该卡问题需覆盖本次提交的所有问题，避免错挂到别的 ask 卡。block.result 已带可用 answers（server 已落对
 * 结构）时不覆盖。仅打第一张命中的卡。 */
function applyLocalAskAnswerOverlay(local, answers) {
  if (!Array.isArray(local) || !Array.isArray(answers) || answers.length === 0) return local;
  const wantKeys = askQuestionKeySet(answers);
  if (wantKeys.size === 0) return local;
  let patched = false;
  return local.map((msg) => {
    if (patched || !Array.isArray(msg?.blocks)) return msg;
    let changed = false;
    const blocks = msg.blocks.map((b) => {
      if (patched) return b;
      if (b?.type !== "tool" || String(b?.tool_name || "") !== "ask_user_question") return b;
      // server 已落正确结构（带非空 answers 数组）的就不动。
      if (
        b.result &&
        typeof b.result === "object" &&
        b.result.status === "answered" &&
        Array.isArray(b.result.answers) &&
        b.result.answers.length > 0
      ) {
        return b;
      }
      const haveKeys = askQuestionKeySet(parseAskQuestionsFromBlock(b));
      if (haveKeys.size === 0) return b;
      for (const w of wantKeys) {
        if (!haveKeys.has(w)) return b; // 该卡未覆盖本次提交的某问 → 不是这张
      }
      changed = true;
      patched = true;
      return {
        ...b,
        status: "completed",
        result: { ...(b.result && typeof b.result === "object" ? b.result : {}), status: "answered", success: true, answers },
      };
    });
    return changed ? { ...msg, blocks } : msg;
  });
}

/** 会话已声明的默认执行端 device_id（与后端 _session_declared_device_id 同 fallback 链）。
 *  供 Cocoder 添加文件夹弹窗自动选中执行端（优先级里的「本对话默认执行端」）。 */
function readConvDefaultDeviceId(conv) {
  for (const k of [
    "session_default_device_id",
    "session_default_executor_id",
    "active_device_id",
    "active_executor_id",
    "bound_device_id",
  ]) {
    const v = String(conv?.[k] || "").trim();
    if (v) return v;
  }
  return "";
}

/** 会话 payload 里没有名字表时统一复用这一份常量，避免每次 hydrate 都换新对象引用触发下游重算。 */
const EMPTY_EXECUTOR_DEVICE_NAMES = Object.freeze({});

/** 会话涉及的执行端 device_id → 设备名（server GET 会话时现算下发，见 _augment_conversation_executor_names）。
 *  老服务端不带该字段 → 空表，徽章退回显示 device_id。 */
function readConvExecutorDeviceNames(conv) {
  const m = conv?.executor_device_names;
  return m && typeof m === "object" && !Array.isArray(m) ? m : EMPTY_EXECUTOR_DEVICE_NAMES;
}

/* ---- P2 待发队列：条目 content 既可能是纯文本，也可能是多模态数组（text + image_url +
 *      flops_attachment）。下面这组纯函数是「数组 content」在渲染/去重/复制各路径上的唯一口径。---- */

/** content（string | OpenAI 式数组）→ 纯文本。数组只取 text 段拼接，用于列表展示与按文本去重。 */
function extractQueueText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
  }
  return "";
}

/** content 原样透传给消息/穿插块（string 与数组都由下游渲染器识别），其余类型收敛成 ""。 */
function normalizeQueueContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content;
  return "";
}

/** 待发条 metadata 里的 flops_refs（Core 已本机解密 metadata），用于条目上的引用 chip。 */
function extractQueueRefs(metadata) {
  return Array.isArray(metadata?.flops_refs)
    ? metadata.flops_refs.filter((r) => r && typeof r === "object")
    : [];
}

/** 待发条 content 里的附件：image_url → 缩略图，flops_attachment → 📎 chip。
 *  同 URL 的「文本通道孪生」（一张图既发 image_url 又发 flops_attachment）按 UserMessageContent
 *  同款去重，避免一张图出两个位。 */
function extractQueueAttachments(content) {
  if (!Array.isArray(content)) return [];
  const imageUrls = new Set();
  for (const part of content) {
    if (part && typeof part === "object" && part.type === "image_url") {
      const iu = part.image_url;
      const url = typeof iu === "string" ? iu : iu?.url;
      if (typeof url === "string" && url.trim()) imageUrls.add(url.trim());
    }
  }
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "image_url") {
      const iu = part.image_url;
      const url = typeof iu === "string" ? iu : iu?.url;
      if (typeof url === "string" && url.trim()) out.push({ kind: "image", url: url.trim(), name: "" });
    } else if (part.type === "flops_attachment") {
      const url = typeof part.url === "string" ? part.url.trim() : "";
      const name = typeof part.filename === "string" && part.filename.trim() ? part.filename.trim() : "附件";
      if (url && !imageUrls.has(url)) out.push({ kind: "file", url, name });
    }
  }
  return out;
}

/** 待发条 → 剪贴板文本：正文 + 正文里没出现的引用 mention（用户删过 mention 时补上）+ 附件 URL，
 *  让复制出去的内容和条目上展示的一致，不只剩纯文字。 */
function queueItemClipboardText(item) {
  const text = String(item?.text || "");
  const lines = text ? [text] : [];
  for (const ref of Array.isArray(item?.refs) ? item.refs : []) {
    if (!ref || typeof ref !== "object") continue;
    const { mentionText, label } = describeRefChip(ref);
    const mention = mentionText || (label ? `@${label}` : "");
    if (mention && !text.includes(mention)) lines.push(mention);
  }
  for (const att of Array.isArray(item?.attachments) ? item.attachments : []) {
    if (!att?.url) continue;
    lines.push(att.kind === "image" ? `[图片] ${att.url}` : `[附件] ${att.name || "附件"} ${att.url}`);
  }
  return lines.join("\n");
}

// Composer updates may render the conversation without changing the workspace.
const MemoCocoderPane = memo(CocoderPane);
const MemoCocoderFileTree = memo(CocoderFileTree);

const EMPTY_COMPOSER_STATUS = { isEmpty: true, hasPendingRefs: false, hasSkill: false };

/**
 * 单个已打开会话：独立消息/流式状态；与 App 中空列表首条流式分离（由 hydrateMessages 注入）。
 */
function ChatConversationPanel({
  panelId,
  showAgentLoopDebug = false,
  panelRunningTasksById,
  conversationTitleById = null,
  onOpenConversation,
  isActive,
  /** 列表项里带来的 cowriter_layout（GET /api/conversations 已返回）：boot 期间就知道要不要铺文档骨架，
   *  不必等 getConversation 那次（meta+消息绑定、逐条解密慢）才知道。 */
  initialCowriterLayout,
  /** 登录会话：CoWriter 直连远端 FlowDoc 所需 */
  session,
  coreApi,
  onConversationMetaUpdate,
  onError,
  /** 会话已在服务端删除时，用户点击关闭从 tab 行移除 */
  onRequestCloseTab,
  /** 流式回答进行中时上报，供顶部 tab 显示 loading */
  onStreamingChange,
  /** 激活且 CoWriter 显隐变化时同步到 ChatTab，用于顶栏左内边距（见 cowriter-desktop.css变量） */
  onActivePanelCowriterChange,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  agentMenuRef,
  agentMenuOpen,
  setAgentMenuOpen,
  agentComposerDisplayLabel,
  boundAgentId = "",
  selectedModel,
  selectedModelLabel,
  effectiveModelOptions,
  modelPriceReference,
  showModelPriceInDropdown,
  handleSelectModel,
  showTokenUsageInChat = true,
  usageCurrencyDisplay = "both",
  /** 完整模型 ID 对应的窗口元数据；切模型时仅重算 ring 分母。 */
  modelContextConfig,
  /** 每个 model_id 对应的可下发思考强度档（来自 /api/models/config 的 model_thinking_strengths） */
  modelThinkingStrengths = {},
  /** 当前账号下每个完整模型 ID 对应的可用速度档（来自 /api/models/config 的 model_speed_modes；未读完/缺失时为 null） */
  modelSpeedModes = null,
  /** 每个 market_id 对应的实测能力画像（来自 /api/models/config 的 model_capabilities）；
   *  用于判定当前模型是否能看图，决定图片附件渲染缩略图还是「图片已隐藏」占位卡片 */
  modelCapabilities = {},
  /** 用户偏好：闭合且 < 3s 的思考块不渲染（与 web 一致） */
  hideShortThinking = false,
  /** 用户偏好：回复生成中的中途发送快捷键分工（默认 enter_interject：Enter 立即穿插 / Mod+Enter 加入待发） */
  midGenerationSendMode = DEFAULT_MID_GEN_SEND_MODE,
  /** 本机偏好：Coding Agent 斜杠直调输入方式（默认 builder=上方构建条 / inline=输入框内联补全与胶囊） */
  directSubagentComposerMode = DEFAULT_DIRECT_SUBAGENT_COMPOSER_MODE,
  /** 语音播放开关：开=连 /api/ws/audio 订阅后端合成语音，关=不连。见 utils/voiceSynthesis.js */
  ttsAutoplay = false,
  onOpenDeviceSettings,
  onOpenExecutorSettings,
  runtimeUp = true,
  localDeviceId = "",
  onRefreshRuntimeInfo,
  /** 实时通话写回/挂断时原位触发 canonical 重拉，不卸载重挂载面板（保住草稿与滚动位） */
  realtimeSyncNonce = 0,
  /** 麦克风按住向左拖拽锁定直连实时语音通话的宿主桥接（来自 ChatTab） */
  realtimeComposer = null,
  /**
   * B1：欢迎页模式
   * panelId === "" 且 isWelcomeChrome 为 true 时，render 欢迎装饰（标题/副标题/历史按钮 + 可写 agent picker），
   * 不渲染消息区与 Cowriter 分栏；首条发送会让 server 自行生成 cid 并通过 onConversationCreated 回调上拋。
   */
  isWelcomeChrome = false,
  welcomeUserId = "",
  welcomeAgentLabel = "",
  welcomeOpenHistory,
  welcomeAgentEditable = false,
  welcomeAgentPickerOptions = [],
  welcomeDraftAgentId = "",
  welcomeOnSelectAgent,
  welcomeOnCycleAgent,
  /** 首发携带的 bound_agent_id（仅 panelId="" 时生效） */
  welcomeBoundAgentId = "",
  /** 首发完成后 server 返回新 cid 时回调；签名 (cid, { boundAgentId }) */
  onConversationCreated,
  /** 入场动画 / 聚焦：与原 ChatTab 欢迎页 effect 等价 */
  welcomeFocusTick = 0,
  welcomeEntranceSkipToken = 0,
  /** 历史下拉打开时不播入场动画（与原 ChatTab effect 一致） */
  welcomeHistoryDropdownOpen = false,
  welcomeCmdBadgeVisible = false,
  convSidebarOpenWidthPx = 0,
  composerFocusTickle = 0,
  /**
   * 工作区对话卡（ProjectChatDock）下发的引用请求 —— 「反客为主」各页共用的一条通道：
   *   kind='task'    → `{ requestId, kind, taskId, projectId, title, mode }`（项目页任务图节点右键）
   *   kind='flowdoc' → `{ requestId, kind, docId, title }`（Docs 页文档树节点右键）
   * 语义与 CoplannerPane 的 onInsertTaskRef / CowriterDocPane 的 onPickDocAsChatRef 一致，只是方向反过来
   * ——被引用物在宿主侧、composer 在本面板里，故用「请求 + requestId 去重」跨组件传递。
   * 消费后经 onHostRefConsumed(requestId) 上报，让宿主清掉请求，避免换对话时把旧引用再插一遍。
   */
  hostRefRequest = null,
  onHostRefConsumed,
  /** 禁用左侧工作区分栏（Cowriter/Coplanner/Cocoder）：项目页对话卡里本面板自己就是 companion，
   *  再嵌一层分栏没有几何空间。仅影响本实例的渲染，不动会话已落库的 layout。 */
  disableLeftPane = false,
  /** 面板所在主界面容器是否真实可见且可交互（非 display:none / 非 inert / 非 hidden）。
   *  由 ChatTab 结合 !hidden && !workspaceActive && !overlayActive 显式透传；缺省时回退 isActive。 */
  surfaceVisible = undefined,
  /**
   * 任务聚焦请求外包给宿主：`onHostFocusTask(taskId, projectId) → Promise<boolean>`。
   * 传了就取代内建的「进 coplanner 模式 + 在本面板分栏里聚焦」——项目页对话卡场景下任务图本就在
   * 宿主侧，点任务工具卡标题 / 任务卡完成自动聚焦都应该去动那张主图（与 Coplanner 完全镜像）。
   */
  onHostFocusTask,
}) {
  const [messages, setMessages] = useState([]);
  const [agentSwitchNotice, setAgentSwitchNotice] = useState("");
  useEffect(() => {
    if (!agentSwitchNotice) return;
    const timer = window.setTimeout(() => setAgentSwitchNotice(""), 5000);
    return () => window.clearTimeout(timer);
  }, [agentSwitchNotice]);
  const [conversationAgentOptions, setConversationAgentOptions] = useState([]);
  const [pendingAgentId, setPendingAgentId] = useState("");
  const agentSwitchBusyRef = useRef(false);
  useEffect(() => {
    if (!isActive) setPendingAgentId("");
  }, [isActive]);
  const agentOptionsRequestRef = useRef(0);

  const openConversationAgentMenu = async (open) => {
    setAgentMenuOpen?.(open);
    const requestId = ++agentOptionsRequestRef.current;
    if (!open) return;
    setConversationAgentOptions([]);
    try {
      const result = await coreApi.getAgentIds();
      if (requestId !== agentOptionsRequestRef.current) return;
      const ids = Array.isArray(result?.agent_ids) ? result.agent_ids : [];
      setConversationAgentOptions(ids.map((id) => ({ value: String(id), label: formatAgentDisplayLabel(id) })));
      if (!ids.length) setAgentSwitchNotice("暂无可切换的 agent，请先在设置中创建。");
    } catch (e) {
      if (requestId !== agentOptionsRequestRef.current) return;
      setConversationAgentOptions([]);
      setAgentSwitchNotice(`加载 agent 列表失败：${e?.message || e}`);
    }
  };

  const switchConversationAgent = async (aid, confirmed = false) => {
    setAgentMenuOpen?.(false);
    if (!aid || aid === (boundAgentId || "default") || agentSwitchBusyRef.current) {
      setPendingAgentId("");
      return;
    }
    if (loadingRef.current) {
      setPendingAgentId("");
      setAgentSwitchNotice("请先停止当前生成，再切换 agent，以免运行中的请求与对话绑定不一致。");
      return;
    }
    if (bootLoadingRef.current) {
      setAgentSwitchNotice("对话正在加载，请稍后再切换 agent。");
      return;
    }
    if (!confirmed && hasConversationAgentMessages(messagesRef.current, rawServerMessages)) {
      setPendingAgentId(aid);
      return;
    }
    setPendingAgentId("");
    agentSwitchBusyRef.current = true;
    try {
      const result = await coreApi.setConversationAgent({ conversation_id: panelId, bound_agent_id: aid });
      if (!result?.ok || !result?.conversation?.bound_agent_id) throw new Error(result?.error || "服务端未返回新的 agent 绑定");
      scrubProtectedMemoryRef.current?.("rebind");
      setReceiptAccess({
        conversationId: panelId,
        agentId: result.conversation.bound_agent_id,
        locked: Boolean(result.conversation.locked_reason),
      });
      onConversationMetaUpdate?.(panelId, {
        bound_agent_id: result.conversation.bound_agent_id,
        agent_profile: result.conversation.agent_profile || {},
      });
      setPendingInboxHistory({ panelId });
    } catch (e) {
      setAgentSwitchNotice(`切换 agent 失败：${e?.message || e}`);
    } finally {
      agentSwitchBusyRef.current = false;
    }
  };
  /** 当前已渲染消息的同步快照：hydrate 在「撞上 save_merged_conversation 写空窗」时据此判定是否
   *  本地已有内容、需保留（见 hydrateFromServerConversation 的空读守卫）。 */
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  /** 挂起态敏感确认卡的响应式重建（对齐 web Chat.jsx:3989 的 useEffect）：hydrate 时把 GET 附带的
   *  pending_safety_review 存进此 state；下面的 effect 一旦它变化就把对应 tool block 标 awaiting_confirmation
   *  出确认按钮。此前 Desktop 只在 getConversation 一次性 hydrate（applyPendingUserInteractionToLocal）里应用，
   *  非响应式 → 挂起态在非全量 hydrate 的路径（如续起流式中途、轻量刷新）到达时确认卡不重建、按钮不出现，
   *  用户以为卡死（web 有响应式 effect 故正常）。 */
  const [pendingSafetyReview, setPendingSafetyReview] = useState(null);
  const [rawServerMessages, setRawServerMessages] = useState([]);
  /** 重新回复会删除后续独立 user 时，server 409 安全闸触发自定义确认 modal；null = 关闭。
   *  shape: { detail, request } */
  const [regenConfirmRequest, setRegenConfirmRequest] = useState(null);
  // 消息详情弹窗：null 关闭；右键「显示消息详情」时置为该本地消息对象（含 llmCalls）
  const [messageDetailsTarget, setMessageDetailsTarget] = useState(null);
  const handleShowMessageDetails = useCallback((msg) => {
    if (msg) setMessageDetailsTarget({ message: msg, conversationId: panelId });
  }, [panelId]);
  // 查看 flops 型子对话内容弹窗：工具卡「点开查看子对话」触发，Core 经父对话解出子 K_conv
  const [subagentViewOpen, setSubagentViewOpen] = useState(false);
  const [subagentViewTarget, setSubagentViewTarget] = useState("");
  const [subagentViewTitle, setSubagentViewTitle] = useState("");
  const [subagentViewAgentType, setSubagentViewAgentType] = useState("flops");
  const [subagentViewDeviceId, setSubagentViewDeviceId] = useState("");
  const [subagentViewCwd, setSubagentViewCwd] = useState("");
  const handleOpenSubagentView = useCallback((info) => {
    const sid = String(info?.sessionId || "").trim();
    if (!sid) return;
    setSubagentViewTarget(sid);
    setSubagentViewTitle(String(info?.title || "").trim());
    setSubagentViewAgentType(String(info?.agentType || "flops").trim() || "flops");
    setSubagentViewDeviceId(String(info?.deviceId || "").trim());
    setSubagentViewCwd(String(info?.cwd || "").trim());
    setSubagentViewOpen(true);
  }, []);
  const [usageStats, setUsageStats] = useState(null);
  const [usageRuns, setUsageRuns] = useState([]);
  /** 本对话附件清单（server 返回的 conversation.attachments）：供 MarkdownContent 把 agent
   *  markdown 里命中的附件链接渲染成附件卡（与 FlopsWeb conversationAttachmentsMap 一致）。 */
  const [conversationAttachments, setConversationAttachments] = useState([]);
  /** 本对话用过的执行端（server 返回的 conversation.mentioned_devices），composer 右下角 pill 用 */
  const [mentionedDevices, setMentionedDevices] = useState([]);
  const conversationAttachmentsMap = useMemo(() => {
    const list = Array.isArray(conversationAttachments) ? conversationAttachments : [];
    if (list.length === 0) return null;
    const m = new Map();
    for (const att of list) {
      if (!att || typeof att !== "object") continue;
      const url = String(att.url || "").trim();
      if (!url) continue;
      if (!m.has(url)) m.set(url, att);
    }
    return m.size > 0 ? m : null;
  }, [conversationAttachments]);
  /** 本对话涉及的执行端设备（server 返回的 conversation.mentioned_devices）：供 composer 执行端图标多设备显示 */
  const [conversationMentionedDevices, setConversationMentionedDevices] = useState([]);
  const conversationDeviceIds = useMemo(() => {
    const list = Array.isArray(conversationMentionedDevices) ? conversationMentionedDevices : [];
    return list.map((r) => String(r?.device_id || "").trim()).filter(Boolean);
  }, [conversationMentionedDevices]);
  /** 本对话已声明的默认执行端（server 返回的 session_default_device_id 等，见 readConvDefaultDeviceId）。 */
  const [conversationDefaultDeviceId, setConversationDefaultDeviceId] = useState("");
  /** device_id → 人类可读设备名（server 返回的 conversation.executor_device_names，读路径现算，
   *  覆盖 mentioned_devices 与会话默认/活跃/绑定执行端）：工具卡徽章在工具返回前只有 id，靠它出人名。 */
  const [conversationExecutorDeviceNames, setConversationExecutorDeviceNames] = useState(EMPTY_EXECUTOR_DEVICE_NAMES);
  /** 最近一次工具调用指向的执行端：mentioned_devices 里 last_seen_at 最大者（ISO 串按字典序即时序）。 */
  const recentMentionedDeviceId = useMemo(() => {
    const list = Array.isArray(conversationMentionedDevices) ? conversationMentionedDevices : [];
    let bestId = "";
    let bestTs = "";
    for (const it of list) {
      const did = String(it?.device_id || "").trim();
      if (!did) continue;
      const ts = String(it?.last_seen_at || it?.first_seen_at || "");
      if (!bestId || ts > bestTs) {
        bestId = did;
        bestTs = ts;
      }
    }
    return bestId;
  }, [conversationMentionedDevices]);
  /** 工具卡执行端徽章的兜底 device_id：调用参数没点名机器时，服务端按 pick_active_device 选
   *  「会话绑定 > 全场唯一在线」，这里用客户端已知的同序信息近似——会话默认执行端，没有则取本对话
   *  最近一次工具调用落在的那台（没绑定时说明全场只有那一台，正是服务端会选的）。
   *  仅用于工具返回前的显示；result.device_id 一到就以它为准（见 ExecutorBadgeIcon）。 */
  const toolCardDefaultExecutorId = useMemo(
    () => conversationDefaultDeviceId || recentMentionedDeviceId || "",
    [conversationDefaultDeviceId, recentMentionedDeviceId],
  );
  /** ConversationDefaultExecutorContext 的 value：必须 memo —— 每次渲染新建对象会让所有工具卡的
   *  徽章跟着重渲。 */
  const toolCardExecutorContextValue = useMemo(
    () => ({
      defaultExecutorId: toolCardDefaultExecutorId,
      executorDeviceNames: conversationExecutorDeviceNames,
    }),
    [toolCardDefaultExecutorId, conversationExecutorDeviceNames],
  );
  /** Cocoder 添加弹窗自动选中执行端的优先级数组：本机 device_id > 本对话默认执行端 > 最近工具调用执行端。
   *  弹窗内部按此顺序匹配 online 列表首个命中；用户仍可手动改选。 */
  const cocoderPreferredDeviceIds = useMemo(() => {
    const out = [];
    const add = (d) => {
      const s = String(d || "").trim();
      if (s && !out.includes(s)) out.push(s);
    };
    add(session?.device_id);
    add(conversationDefaultDeviceId);
    add(recentMentionedDeviceId);
    return out;
  }, [session?.device_id, conversationDefaultDeviceId, recentMentionedDeviceId]);
  const [activeContextSummaryId, setActiveContextSummaryId] = useState(null);
  const [contextSummaries, setContextSummaries] = useState([]);
  const [automaticCompaction, setAutomaticCompaction] = useState(null);
  const onCompactionActivity = useCallback((conversationId, token, running) => {
    setAutomaticCompaction((current) => running
      ? { conversationId, token }
      : current?.token === token ? null : current);
  }, []);
  const [manualCompactByConv, setManualCompactByConv] = useState({});
  const [manualCompactCapabilitiesByConv, setManualCompactCapabilitiesByConv] = useState({});
  const [manualCompactMonitorNonce, setManualCompactMonitorNonce] = useState(0);
  const [locatingContextCompress, setLocatingContextCompress] = useState(false);
  const manualCompactInflightRef = useRef(new Set());
  const manualCompactStatusEpochRef = useRef(new Map());
  const activePanelIdForCompactRef = useRef(panelId);
  activePanelIdForCompactRef.current = panelId;
  const activeSummaryIdForCompactRef = useRef(activeContextSummaryId);
  activeSummaryIdForCompactRef.current = activeContextSummaryId;
  const contextUsage = useContextUsage(session, panelId);
  const acceptContextUsageGet = contextUsage.acceptGet;
  const [composerStatus, setComposerStatus] = useState(EMPTY_COMPOSER_STATUS);
  const [composerRawText, setComposerRawText] = useState("");
  const [composerDirectPill, setComposerDirectPill] = useState(null);
  const [composerDirectPrompt, setComposerDirectPrompt] = useState("");
  const [composerCaretOffset, setComposerCaretOffset] = useState(null);
  const [loading, setLoading] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [trailingThinkingText, setTrailingThinkingText] = useState(null);
  const [currentAssistantBlocks, setCurrentAssistantBlocks] = useState([]);

  /* —— 服务端驱动 TTS —— 架构：整个 app 一条 /api/ws/audio/global（由 ChatTab 统一连接 + 上报
   * openTabIds + 只播聚焦对话），见 utils/globalVoiceAudio.js。本 panel 不再各自连 WS，只
   * 注册自己的 audio_saved 处理（按对话路由）：音频落库完成 → 给本对话对应 run 的 assistant
   * 消息即时注入 metadata.audio → 回放按钮立刻出现（不用等下次刷新，persist 晚于 done-refetch）。 */
  useEffect(() => {
    if (!panelId) return undefined;
    return globalVoiceAudio.registerAudioSaved(panelId, (runId, audio) => {
      if (!audio || !Array.isArray(audio.segments) || audio.segments.length === 0) return;
      setMessages((prev) => prev.map((m) => (
        m && m.role === "assistant" && String(m.run_id ?? "") === String(runId)
          ? { ...m, metadata: { ...(m.metadata || {}), audio } }
          : m
      )));
    });
  }, [panelId]);

  useEffect(() => {
    return () => {
      if (panelId) messageAudioController.stopForConversation(panelId);
    };
  }, [panelId]);
  /** 继续生成：本轮流式接到最后一条 assistant 内（不另起底部气泡），与 web Chat.jsx 同款 */
  const [streamingContinuesLastAssistant, setStreamingContinuesLastAssistant] = useState(false);
  /** P2 待发队列（agent 在跑时用户发的消息排这里，服务端存、多端可见）+ 立刻穿插乐观钉 */
  const [sendQueue, setSendQueue] = useState([]);
  const [directInputs, setDirectInputs] = useState([]);
  const inputPresentation = useMemo(
    () => projectInputPresentation(messages, sendQueue, directInputs, panelId),
    [messages, sendQueue, directInputs, panelId],
  );
  useEffect(() => {
    const deliveredIds = new Set(messages.map(message => message.metadata?.client_msg_id).filter(Boolean));
    if (deliveredIds.size) setDirectInputs(current => current.filter(item =>
      item.conversation_id !== (panelId || '') || !deliveredIds.has(item.id)));
  }, [messages, panelId]);

  const [liveInjections, setLiveInjections] = useState([]);
  const liveInjectionsRef = useRef([]);
  liveInjectionsRef.current = liveInjections;
  const [recallingInjectionIds, setRecallingInjectionIds] = useState(() => new Set());
  const recallingInjectionIdsRef = useRef(new Set());
  const injectingIdsRef = useRef(new Set());
  const loadingStateRef = useRef(false);
  loadingStateRef.current = Boolean(loading);
  /** 待发条「复制」反馈：暂存刚复制的条目 id，短暂显示 ✓ 后自动清（每条独立反馈）。 */
  const [copiedQueueId, setCopiedQueueId] = useState("");
  const copiedQueueTimerRef = useRef(null);
  /** sendQueue 最新镜像：injectQueueItem 同步取被点项文本（不能靠 setSendQueue updater 副作用，那是异步的） */
  const sendQueueRef = useRef([]);
  sendQueueRef.current = sendQueue;
  /** P2 兜底续发：done 带 send_queue_pending>0（本 run 收尾窗口里又入队、未被服务端自动续发的）时置位，
   *  loading 落定后的 effect 认领队首起新 run 消费。仅「非挂起的干净收尾」置位（挂起/取消/报错不置，队列保持）。 */
  const pendingAutoFireQueueRef = useRef(false);
  /** 兜底续发进行中守卫，避免多路径 / 多 effect 重入并发起多条 run。 */
  const autoFiringQueueRef = useRef(false);
  /** session done 回调：非挂起的干净收尾且待发余量>0 时置守卫。稳定引用，供 4 处 session 复用。 */
  const markSendQueuePendingFromDone = useCallback((info) => {
    if (info && !info.suspendedAwaitingUser && Number(info.send_queue_pending || 0) > 0) {
      pendingAutoFireQueueRef.current = true;
    }
  }, []);
  const [streamStatus, setStreamStatus] = useState("");
  /** server SIGTERM 期间收到 v2_reload_pending：消息流末尾显示「服务器热更新中」banner，
   *  下一次 fetch 收到任意非 reload_pending 事件时清掉。 */
  const [reloadPending, setReloadPending] = useState(false);
  // 档 B 对话访问 / 批量标题解密授权：授权按钮已内嵌进触发它的工具卡（handleAuthorizationDecision +
  // ToolCardFrame awaiting_authorization）。live 走 stream 的 tool_authorization_required 标记工具 block、
  // 刷新/重启走 applyPendingUserInteractionToLocal 按 tool_call_id 标记；不再用 window 事件 + 独立卡。
  const [submittingAuthorizationId, setSubmittingAuthorizationId] = useState("");
  const [toolCardViewMode, setToolCardViewMode] = useState({});
  const [stickyExpandVisibleByKey, setStickyExpandVisibleByKey] = useState({});
  const [submittingSafetyReviewId, setSubmittingSafetyReviewId] = useState("");
  const [bootLoading, setBootLoading] = useState(() =>
    Boolean(panelId && isActive && coreApi && typeof coreApi.getConversation === "function"),
  );
  const [conversationDeleted, setConversationDeleted] = useState(false);
  const [receiptAccess, setReceiptAccess] = useState(null);
  const historyRequestGenRef = useRef(0);
  const scrubProtectedMemoryRef = useRef(null);
  const scrubProtectedMemoryState = useCallback((reason, detail = {}) => {
    historyRequestGenRef.current += 1;
    const waitId = typeof detail?.waitId === "string" && detail.waitId ? detail.waitId : null;
    const nextState = reason === "lock" ? "needs_unlock" : "authorization_failed";
    const scrubEvent = (ev) => {
      if (!ev || typeof ev !== "object" || ev.kind !== "external_wait") return ev;
      const isAgentSealed = Boolean(ev.notification_agent_ciphertext || (ev.notification_agent_id && ev.notification_sealed));
      const isConvSealed = Boolean(ev.notification_ciphertext || (!ev.notification_agent_id && ev.notification_sealed));
      if (!isAgentSealed && !isConvSealed) return ev;
      if (waitId && ev.wait_id !== waitId) return ev;
      if (!waitId && reason === "rebind" && !isAgentSealed) return ev;
      return {
        ...ev,
        core_projection: {
          v: 1,
          state: nextState,
          run_status: isAgentSealed ? nextState : null,
        },
      };
    };
    const scrubBlock = (block) => {
      if (!block || typeof block !== "object") return block;
      if (block.type === "task_event" && block.task_event) {
        return { ...block, task_event: scrubEvent(block.task_event) };
      }
      return block;
    };
    const shouldDropProtectedAssistant = reason !== "wait_revoke";
    setRawServerMessages((prev) =>
      Array.isArray(prev)
        ? prev.map((msg) => {
            if (!msg || typeof msg !== "object") return msg;
            if (msg.kind === "task_event" && msg.task_event) {
              return { ...msg, task_event: scrubEvent(msg.task_event) };
            }
            if (shouldDropProtectedAssistant && msg.metadata?.protected_agent_run) {
              return { ...msg, content: "", reasoning_content: undefined, tool_calls: undefined };
            }
            return msg;
          })
        : prev,
    );
    setMessages((prev) =>
      Array.isArray(prev)
        ? prev.map((msg) => {
            if (!msg || typeof msg !== "object") return msg;
            if (msg.role === "task_event" && msg.task_event) {
              return { ...msg, task_event: scrubEvent(msg.task_event) };
            }
            if (msg.role === "assistant" && Array.isArray(msg.blocks)) {
              return { ...msg, blocks: msg.blocks.map(scrubBlock) };
            }
            return msg;
          })
        : prev,
    );
    setCurrentAssistantBlocks((prev) => (Array.isArray(prev) ? prev.map(scrubBlock) : prev));
    if (reason === "lock" || reason === "logout") {
      setReceiptAccess((prev) => ({
        conversationId: prev?.conversationId || panelIdRef.current || "",
        agentId: prev?.agentId,
        locked: true,
      }));
      // P2-1 + B4: 锁屏或登出时立即清零渲染层草稿告警、预览与内存冲突缓存（绝不未经核实删除本地持久化草稿）；
      // 注意不在此同步置 needsConflictBackupReloadRef，由下一拍 isConversationLocked 真正变为 true 时置位，
      // 防止同一 commit 内后续 effect 趁旧 isConversationLocked=false 抢跑回载并泄露预览！
      if (draftDiscardConfirmTimerRef.current) {
        window.clearTimeout(draftDiscardConfirmTimerRef.current);
        draftDiscardConfirmTimerRef.current = null;
      }
      armedDiscardKeysRef.current = null;
      pendingMergedBackupCleanupRef.current = null;
      if (reason === "logout") {
        needsConflictBackupReloadRef.current = false;
      }
      setDraftSaveNotice(null);
      setDraftNoticeCollapsed(false);
      setConflictBackupsState([]);
      setPendingDiscardConfirm(false);
      setComposerBootFailure(null);
      setComposerBootError(null);
      setComposerHistoryAccess(null);
      setComposerMetaAccess(null);
      loadedRef.current = false;
      bootRetryInFlightRef.current = false;
      bootTriggerReasonRef.current = "initial";
      draftReadFailedRef.current = false;
      cowriterLayoutApplyGenRef.current += 1;
      pendingRuntimeRecoveryScopeRef.current = null;
      if (reportedGlobalBootErrorScopeRef.current) {
        const prevScope = reportedGlobalBootErrorScopeRef.current;
        reportedGlobalBootErrorScopeRef.current = null;
        onErrorRef.current?.({ clear: true, source: "panel-boot", scope: prevScope });
      }
      scrubComposerDraftCoordinatorMemory(reason === "logout" ? "" : draftAccountScopeRef.current);
    }
  }, []);
  scrubProtectedMemoryRef.current = scrubProtectedMemoryState;

  const upsertTriggerTaskEvent = useCallback((eventPayload) => {
    if (!eventPayload || !eventPayload.task_event) return;
    setMessages((prev) => upsertTriggerTaskEventMessage(prev, eventPayload));
  }, []);

  const authSessionFingerprint = session
    ? JSON.stringify([
        session.server_base_url || "",
        session.user_id || "",
        session.access_token || "",
        Boolean(session.k_user_base64),
      ])
    : "";
  const composerScope = session && panelId
    ? JSON.stringify([session.server_base_url, session.user_id, panelId])
    : null;
  const composerAuthScope = composerScope ? JSON.stringify([authSessionFingerprint, composerScope]) : null;
  const composerAuthScopeRef = useRef(composerAuthScope);
  composerAuthScopeRef.current = composerAuthScope;
  const [composerMetaAccess, setComposerMetaAccess] = useState(null);
  const [composerHistoryAccess, setComposerHistoryAccess] = useState(null);
  const [composerBootFailure, setComposerBootFailure] = useState(null);
  const [composerBootError, setComposerBootError] = useState(null);
  const [bootRetryNonce, setBootRetryNonce] = useState(0);
  const [draftReadRetryNonce, setDraftReadRetryNonce] = useState(0);
  const bootRetryInFlightRef = useRef(false);
  const bootTriggerReasonRef = useRef("initial");
  const draftReadFailedRef = useRef(false);
  const reportedGlobalBootErrorScopeRef = useRef(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const runtimeUpRef = useRef(runtimeUp);
  runtimeUpRef.current = runtimeUp;
  const prevRuntimeUpRef = useRef(runtimeUp);
  const pendingRuntimeRecoveryScopeRef = useRef(null);
  const clearScopedBootGlobalError = useCallback((targetScope = null) => {
    const activeScope = reportedGlobalBootErrorScopeRef.current;
    if (!activeScope) return;
    if (targetScope != null && activeScope !== targetScope) return;
    reportedGlobalBootErrorScopeRef.current = null;
    onErrorRef.current?.({ clear: true, source: "panel-boot", scope: activeScope });
  }, []);
  const [composerDraftScope, setComposerDraftScope] = useState(null);
  const prevAuthSessionRef = useRef(authSessionFingerprint);
  const [sessionKeyLocked, setSessionKeyLocked] = useState(false);
  const sessionKeyLockedRef = useRef(false);
  sessionKeyLockedRef.current = sessionKeyLocked;
  useEffect(() => {
    if (prevAuthSessionRef.current === authSessionFingerprint) return;
    const hadKey = prevAuthSessionRef.current.endsWith("true]");
    const hasKey = authSessionFingerprint.endsWith("true]");
    prevAuthSessionRef.current = authSessionFingerprint;
    if (!authSessionFingerprint) {
      sessionKeyLockedRef.current = false;
      setSessionKeyLocked(false);
      scrubProtectedMemoryState("logout");
    } else if (hadKey && !hasKey) {
      sessionKeyLockedRef.current = true;
      setSessionKeyLocked(true);
      needsConflictBackupReloadRef.current = true;
      scrubProtectedMemoryState("lock");
    } else {
      if (hasKey && sessionKeyLockedRef.current) {
        sessionKeyLockedRef.current = false;
        setSessionKeyLocked(false);
      }
      historyRequestGenRef.current += 1;
      cowriterLayoutApplyGenRef.current += 1;
    }
  }, [authSessionFingerprint, scrubProtectedMemoryState]);
  /** inbox 实时触发重载：别端发消息/后台任务在本会话起 run 时 bump，让 boot 加载 effect 重跑(重拉新消息+订阅) */
  const [inboxReloadNonce, setInboxReloadNonce] = useState(0);
  /** 服务端仍有进行中的 chat_v2 run 时，由 getConversation 填入，用于 subscribe_only 恢复 */
  const [v2ResumeRunId, setV2ResumeRunId] = useState(null);
  /** 服务端权威标记：当前活跃 run 是否为同一轮续跑（resume_user_interaction / continue_agent） */
  const [activeRunContinuesTurn, setActiveRunContinuesTurn] = useState(null);
  /** 同时仅允许一条用户消息处于编辑态：afterUserIndex，null 表示无 */
  const [editingUserAfterIndex, setEditingUserAfterIndex] = useState(null);
  const v2ResumeInFlightRef = useRef(false);
  /**
   * 已"自然结束"（done / replay 到底）的恢复 run id。SSE 订阅幂等闸：续起 run 多次落进 setV2ResumeRunId(rid)
   * 时（旧版堆叠轮询、或任何把 v2ResumeRunId 重设回同值的路径），会与本 effect finally 的 setV2ResumeRunId(null)
   * 抢跑成 rid→null→rid 抖动，对一个早已结束的 run 反复 subscribe_only（瞬时回放，日志里 5× sse-subscribe-start /
   * sse-first-token 0.58ms）。记下已结束的 run 后，再次请求订阅同一 run 直接放行。仅"自然结束"才记；中止
   * （切走 tab 触发 abort）不记，故切回 tab 仍能重订续看。
   */
  const resumeCompletedRunIdRef = useRef(null);
  /**
   * 恢复流「断在」哪个 run 上（重连耗尽 / 网络断，而非跑完）。与上面的 completed 严格区分：断流时
   * 服务端那个 run 多半还活着，若也记成 completed 就等于永久封死对它的再订阅——inbox 后来推来同一个
   * run 会被幂等闸吞掉，面板从此再接不回去（用户视角＝「退到后台再回来，这个对话彻底不动了」）。
   * 记在这里，交给回到前台的重对齐（resyncAfterForeground）拿服务端真相决定要不要续。
   */
  const resumeFailedRunIdRef = useRef(null);
  /** 挂起恢复：确认/回答 POST 成功后轮询拉新 active run 的函数引用（晚于此处定义，先占位避免 TDZ/依赖环） */
  const pollResumeRunRef = useRef(null);
  /**
   * 挂起恢复：拿到新 run_id 后「抢占 poll + canonical hydrate + 触发 subscribe」的共享落地函数引用。
   * 两条路径都调它：①inbox 实时推送（conversation_run 带新 run_id，零等待）②poll 轮询命中（兜底）。
   * 谁先到谁落地，另一条凭其内部幂等闸 no-op —— 把原来「只能等 poll」的 2s 砍成「inbox 一到就续」。
   */
  const adoptResumeRunRef = useRef(null);
  /**
   * 「服务端报活跃 run → 本面板对账」的函数引用（定义在 adoptResumeRun 之后；hydrate 等早于它定义的
   * 回调经此 ref 调用）。见 reconcileActiveRun。
   */
  const reconcileActiveRunRef = useRef(null);
  /** 「按服务端真值（meta）对账一次」的函数引用（定义在 reconcileActiveRun 之后；boot / 流收尾经此调用）。 */
  const reconcileFromServerRef = useRef(null);
  /**
   * 正在 adopt（hydrate → setV2ResumeRunId）途中、订阅 effect 尚未接手的 run id。adopt 的同步前缀置上，
   * 订阅 effect 真正为它起流时清空。作用：这段异步空窗里再来同一 run 的续起信号（inbox / poll / hydrate
   * 对账）直接视作「已在跟」，不重复 adopt。它只描述本面板的动作，不是服务端镜像。
   */
  const adoptingRunIdRef = useRef(null);
  /**
   * 忙时（boot 加载中 / 自己的发送流或恢复流在飞）收到的 inbox 续起信号里的 run id。不能当场处理
   * （boot 的 GET 可能早于该 run 起跑、拉不到它；自己的流收尾前也不该被打断），但也不能像以前那样直接
   * 丢掉——丢了就再没有任何路径把面板接回这个 run。记下来，boot / 流收尾后用服务端真值对账一次。
   */
  const pendingInboxRunIdRef = useRef(null);
  /** v2ResumeRunId 的 ref 镜像：供异步回调同步读「订阅 effect 当前跟的是哪个 run」。 */
  const v2ResumeRunIdRef = useRef(null);
  v2ResumeRunIdRef.current = v2ResumeRunId;
  /**
   * 挂起恢复轮询的单飞标志（整个轮询循环存活期间为 true，含 getConversation await 窗口）。
   * 同 cid 多面板（欢迎槽 + 列表）共享全局监听器会各调一次轮询；置此 ref 让后到者直接放行，
   * 全程只存活一个轮询循环，避免并发 setInterval/计时器撞名/重复 hydrate。
   */
  const pollResumeActiveRef = useRef(false);
  /** 当前挂起的轮询 setTimeout 句柄（供面板重置/卸载时清理）。 */
  const pollResumeTimerRef = useRef(null);
  /**
   * 挂起恢复进行中（本地确认/回答后正在轮询新 active run）。挂起时 serverActiveChatV2RunIdRef 已被清成
   * null，此空窗里 inbox 上报续起 run 会让 inbox 守卫全部放行 → 触发整屏 boot 重载（骨架闪）抢在 SSE
   * 续订前面。置位本标志让 inbox 在该窗口内退避，把续跑交给 poll→v2ResumeRunId 的 SSE 续订路径。
   */
  const decisionResumePendingRef = useRef(false);
  /**
   * 已经订阅并把某 run 续到「等用户」态（ask_user_question / sensitive_review 挂起）后，把该 run_id 停在这里。
   * 续到等用户态时上面会把 serverActiveChatV2RunIdRef 清成 null（好让答完后的新 run 能被续起），但 server 仍把
   * 这个挂起 run 当 active 持续往 inbox 报 running —— 此刻 inbox 守卫全部放行 → 整屏 boot 重载 → 又订阅同一 run
   * → 又续到等用户态 → 又清 active → 又被 inbox 触发……陷入 boot→subscribe→再挂起→inbox 死循环（满屏重渲染 +
   * 反复 sse-subscribe）。置位本 ref 让 inbox / boot 对「这个已 parked 的 run」退避，直到用户真正答复/确认（届时清空，
   * 由 poll 拉新 run 续起）。
   */
  const resumedAwaitingRunIdRef = useRef(null);
  /**
   * 由 inbox 跨设备 follow 续起（adoptResumeRun source==="inbox"）的 run_id。subscribe replay 期间的
   * onHistoryRevision 会再跑一次 hydrate；此场景对端刚发的 user 是本端唯一来源、不能按 run 边界 truncate
   * （会连同 active-run partial 一起把它抹掉，表现为闪现即消失）。订阅 effect 读 `=== v2ResumeRunId` 判定本轮
   * 续起是否 inbox 来源，据此让 onHistoryRevision 跳过 truncate。run 结束（finally）清空，不影响 boot/poll 续起。 */
  const inboxResumeRunIdRef = useRef(null);
  /**
   * 用户刚提交的 ask_user_question 答案（[{header,question,answer}]）。续起后保留的持久化 ask 卡是重挂载的新
   * 实例、丢了本地选中态，而 server 落库的 ask 结果常不带卡片要的 answers 数组 → 渲染成未选可点。把这份答案就近
   * 覆盖回 hydrate 出的匹配 ask block（见 applyLocalAskAnswerOverlay），还原已选高亮。切会话时清空。 */
  const pendingAskAnswerOverlayRef = useRef(null);
  /** loading/bootLoading 的 ref 镜像：供 inbox 异步回调读最新值，避免 stale closure */
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const bootLoadingRef = useRef(bootLoading);
  bootLoadingRef.current = bootLoading;
  /** isActive 的 ref 镜像：供全局 window 监听器（onAnswer 等）判断本面板是否当前激活，避免 stale closure。 */
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const surfaceVisibleRef = useRef(surfaceVisible !== undefined ? Boolean(surfaceVisible) : Boolean(isActive));
  surfaceVisibleRef.current = surfaceVisible !== undefined ? Boolean(surfaceVisible) : Boolean(isActive);
  /** 本次 boot 重跑是否由 inbox 实时触发：是则不截断已持久化消息（run2 是全新一轮，内容靠订阅回放追加，
   *  此刻 task_event 可能还没落库，按 last user 截会误删已完成的 run1）。开机/刷新续同一轮仍需截断。 */
  const inboxReloadRef = useRef(false);
  const [messageWindowMeta, setMessageWindowMeta] = useState(null);
  /** 供回调里读最新窗口元信息（回前台重对齐用 total 做脏检查，不想为此把它列进依赖反复重建） */
  const messageWindowMetaRef = useRef(messageWindowMeta);
  messageWindowMetaRef.current = messageWindowMeta;
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  /** 当前模型支持的思考强度档（来自 /models/config 的 model_thinking_strengths[selectedModel]） */
  const currentModelThinkingOptions = useMemo(() => {
    const m = modelThinkingStrengths || {};
    const list = m[marketIdOf(selectedModel)];
    return Array.isArray(list) ? list : [];
  }, [modelThinkingStrengths, selectedModel]);

  /** 当前模型是否能看图：与后端 _strip_image_url_parts_for_nonvision_model 同口径判定。
   *  能力表尚未加载（空）时按支持处理，避免首屏把历史图片闪成占位。 */
  const visionSupported = useMemo(() => {
    const caps = modelCapabilities || {};
    if (typeof caps !== "object" || Object.keys(caps).length === 0) return true;
    return modelSupportsVision(caps, selectedModel);
  }, [modelCapabilities, selectedModel]);

  const [thinkingStrength, setThinkingStrength, adoptThinkingStrength] = useThinkingStrength({
    session,
    conversationId: panelId,
    model: selectedModel,
    // Keep missing entries distinct from a known empty list (no supported strengths).
    options: modelThinkingStrengths?.[marketIdOf(selectedModel)],
  });

  /** 当前账号+完整模型支持的速度偏好档（undefined = 目录未读完或字段缺失，[] = 不支持，['fast'|'ultrafast'] = 可用档） */
  const currentModelSpeedOptions = useMemo(
    () => speedModesForModel(modelSpeedModes, selectedModel),
    [modelSpeedModes, selectedModel],
  );
  const [speedPreference, setSpeedPreference, adoptSpeedPreference, speedFallbackFrom] = useSpeedPreference({
    session,
    conversationId: panelId,
    model: selectedModel,
    options: currentModelSpeedOptions,
  });
  const resolveOutboundSpeedPreference = useCallback(
    (candidate) => (
      Array.isArray(currentModelSpeedOptions) &&
      (candidate === "fast" || candidate === "ultrafast") &&
      currentModelSpeedOptions.includes(candidate)
        ? candidate
        : null
    ),
    [currentModelSpeedOptions],
  );

  const currentStreamAbortRef = useRef(null);
  /** 当前在跑的流式 session（createAssistantChatStreamSession 的返回值）：与 currentStreamAbortRef 同生命周期。
   *  两个用途：① 卸载/切换时调 cancelPendingSync() 丢弃尚未派发的合帧更新，防止串话；② handleStopCurrentRun
   *  手动打断时改读它的 getLocalAssistantBlocks/getFinalText（session 内部同步维护，不受合帧延迟影响），
   *  而不是可能还没赶上最后一帧的 currentAssistantBlocks/streamingText React state。 */
  const currentStreamSessionRef = useRef(null);
  const manualStopRef = useRef(false);

  /* [eot timer] 终点：loading 由 true→false 即本轮流彻底收尾——streamStatus 已置空、流式 UI 拆除、
     末尾行操作按钮（重新回复/复制/编辑）渲染、composer 解禁。useEffect 在 React commit 后触发，
     此刻 UI 已可操作，量「末 token → UI 就绪」延迟（起点在 createAssistantChatStreamSession 的 delta 处记）。 */
  const prevLoadingForEotRef = useRef(false);
  useEffect(() => {
    if (prevLoadingForEotRef.current && !loading) reportEotUiReady();
    prevLoadingForEotRef.current = loading;
  }, [loading]);
  /** B1：unmount 时（关闭 tab / resetToWelcomeChatLayout 等）取消进行中的 stream，避免后台跑空。 */
  useEffect(() => {
    return () => {
      const ac = currentStreamAbortRef.current;
      if (ac) {
        try {
          ac.abort();
        } catch (_e) {}
        currentStreamAbortRef.current = null;
      }
      currentStreamSessionRef.current?.cancelPendingSync?.();
      currentStreamSessionRef.current = null;
    };
  }, []);
  const composerRef = useRef(null);

  // 全局 remote mic 单例：本面板激活时把自己的 composerRef 注册为「当前活跃 composer」，
  // 手机灰字/听写文本就打到它身上（连接由哪个对话发起无关，只看谁激活）。registry 的
  // identity 恒稳，故本面板不会因手机按住阶段变化而重渲染。
  const {
    setActiveComposer,
    clearActiveComposer,
    setActiveSender,
    clearActiveSender,
    setActiveScroller,
    clearActiveScroller,
  } = useRemoteMicRegistry();
  useEffect(() => {
    if (!isActive) return undefined;
    setActiveComposer(composerRef);
    return () => clearActiveComposer(composerRef);
  }, [isActive, setActiveComposer, clearActiveComposer]);

  /** composer 性能诊断（默认关闭，见 lib/composerPerfDebug.js）：只有当前激活面板的规模/流式态有意义，
   *  非激活面板（常驻但隐藏）不上报，避免多 tab 互相覆盖。 */
  useEffect(() => {
    if (!isActive) return;
    composerPerfDebug.setStreamingActive(loading);
  }, [isActive, loading]);
  useEffect(() => {
    if (!isActive) return;
    composerPerfDebug.setContextSnapshot({ activeConversationMessageCount: messages.length });
  }, [isActive, messages.length]);

  /** 版本化多模态草稿；附件 hook 声明较晚，通过 ref 汇合，避免两个状态源互相覆盖。 */
  const latestComposerDocumentRef = useRef([{ type: "paragraph", children: [{ text: "" }] }]);
  const pendingAttachmentsForDraftRef = useRef([]);
  const draftChangedAtRef = useRef(0);
  const lastFlushedDraftAtRef = useRef(0);
  const diskBaselineStampRef = useRef(0);
  const draftConflictStampRef = useRef(0);
  const draftWriteTimerRef = useRef(null);
  const draftAutoRetryTimerRef = useRef(null);
  const draftAutoRetryCountRef = useRef(0);
  const draftDiscardConfirmTimerRef = useRef(null);
  const armedDiscardKeysRef = useRef(null);
  const pendingMergedBackupCleanupRef = useRef(null);
  const mergeInFlightRef = useRef(false);
  const pendingAtomicSendSnapshotKeyRef = useRef("");
  const atomicSendClearHandledRef = useRef(false);
  const needsConflictBackupReloadRef = useRef(false);
  const draftRestoredRef = useRef(false);
  const draftPersistEnabledRef = useRef(false);
  const composerIsComposingRef = useRef(false);
  const showWelcomeChromeRef = useRef(false);
  const syncingDraftFromPeerRef = useRef(false);
  const lastSyncedDraftDocJsonRef = useRef("");
  const lastNonEmptyDraftSnapshotKeyRef = useRef("");
  const draftHostTokenRef = useRef(Symbol("draft-host"));
  const draftAccountScope = session ? JSON.stringify([session.server_base_url || "", session.user_id || ""]) : "";
  const draftAccountScopeRef = useRef(draftAccountScope);
  draftAccountScopeRef.current = draftAccountScope;
  const [draftSaveNotice, setDraftSaveNotice] = useState(null);
  const [draftNoticeCollapsed, setDraftNoticeCollapsed] = useState(false);
  const [conflictBackupsState, setConflictBackupsState] = useState([]);
  const [pendingDiscardConfirm, setPendingDiscardConfirm] = useState(false);
  const protectedRecommendationDraftRef = useRef(false);
  const {
    dictationState,
    locked: dictationLocked,
    cancelLocalDictation,
    flushDictationForSend,
  } = useLocalDictation();
  const composerWasEmptyForDraftRef = useRef(true);
  const linkedRecommendationRef = useRef(null);
  const dismissedRecommendationRef = useRef(null);
  const recommendationMatchContextRef = useRef(null);
  const syncComposerLayoutRef = useRef(null);
  const [selectedRecommendation, setSelectedRecommendation] = useState(null);
  const [draftContinuation, setDraftContinuation] = useState(IDLE_DRAFT_CONTINUATION);
  const draftContinuationRef = useRef(IDLE_DRAFT_CONTINUATION);
  draftContinuationRef.current = draftContinuation;
  const draftContinuationSeqRef = useRef(0);
  const applyingContinuationRef = useRef(false);
  const composerDraftSignatureRef = useRef(computeDraftSignature());
  const [composerDraftSignature, setComposerDraftSignature] = useState(() => computeDraftSignature());
  const resumeAccount = JSON.stringify([session?.server_base_url, session?.user_id]);
  const getResumeEvidence = useCallback(() => resumeInboxEvidence(resumeAccount, panelId), [resumeAccount, panelId]);
  const resumeEvidence = useSyncExternalStore(subscribeResumeInbox, getResumeEvidence);
  const [resumeSnapshot, setResumeSnapshot] = useState(null);
  const [protectedResumeHistory, setProtectedResumeHistory] = useState(null);
  const [dismissedResume, setDismissedResume] = useState(() => new Map());
  const [resumeClockTick, refreshResumeClock] = useState(0);
  const composerWrapRef = useRef(null);
  const composerStackRef = useRef(null);
  const chatContentRef = useRef(null);
  const storeResumeSnapshot = useCallback((id, evidence, conversation) => {
    if (!conversation || conversation.id !== id || panelIdRef.current !== id) return;
    setResumeSnapshot({
      id, evidence, account: resumeAccount,
      idle: conversation.has_running_tasks === false && !conversation.active_chat_v2_run_id &&
        !conversation.pending_user_interaction && !conversation.locked_reason,
      epoch: latestConversationInstant(conversation.messages),
      protectedHistory: conversation.agent_profile?.encrypted === true && conversation.encrypted !== true,
    });
  }, [resumeAccount]);

  const isComposerCurrentlyComposing = useCallback(
    () => Boolean(composerIsComposingRef.current || composerRef.current?.isComposing?.()),
    [],
  );

  const isComposerCurrentlyFocused = useCallback(() => {
    if (!isActiveRef.current || typeof document === "undefined") return false;
    const activeEl = document.activeElement;
    if (!activeEl) return false;
    const container = showWelcomeChromeRef.current ? emptyStageRef.current : composerWrapRef.current;
    return Boolean(container && typeof container.contains === "function" && container.contains(activeEl));
  }, []);

  const buildCurrentDraftValue = useCallback((empty = false) => {
    if (empty) return null;
    const draft = createComposerDraft({
      document: latestComposerDocumentRef.current,
      refs: Array.from(refDataByKeyRef.current.values()),
      attachments: pendingAttachmentsForDraftRef.current,
    });
    return isComposerDraftEmpty(draft) ? null : draft;
  }, []);

  const getCurrentDraftSnapshotKey = useCallback(() => {
    try {
      return JSON.stringify(buildCurrentDraftValue(false));
    } catch (_e) {
      return undefined;
    }
  }, [buildCurrentDraftValue]);

  const hasOwnDirtyComposerDraft = useCallback(
    () =>
      Boolean(
        panelId &&
        draftPersistEnabledRef.current &&
        draftChangedAtRef.current > lastFlushedDraftAtRef.current &&
        !protectedRecommendationDraftRef.current &&
        !shouldSuppressDraftPersistForContinuation(draftContinuationRef.current),
      ),
    [panelId],
  );

  const draftSourceLabel = disableLeftPane ? "项目侧边对话" : "主对话窗口";

  const clearDraftAutoRetry = useCallback(() => {
    if (draftAutoRetryTimerRef.current) {
      window.clearTimeout(draftAutoRetryTimerRef.current);
      draftAutoRetryTimerRef.current = null;
    }
    draftAutoRetryCountRef.current = 0;
  }, []);

  const reportDraftSaveFailure = useCallback((reason, currentStamp = 0, { preview = "", sourceLabel = "" } = {}) => {
    if (currentStamp > 0) {
      draftConflictStampRef.current = Math.max(draftConflictStampRef.current, currentStamp);
    }
    const message = formatComposerDraftErrorNotice(reason);
    if (!message) return;
    setDraftSaveNotice((prev) => {
      if (
        prev &&
        prev.reason === reason &&
        prev.message === message &&
        prev.preview === preview &&
        prev.sourceLabel === sourceLabel
      ) {
        return prev;
      }
      return { reason, message, preview, sourceLabel };
    });
  }, []);

  const scheduleTransientDraftRetryRef = useRef(null);

  const clearPendingDiscardConfirm = useCallback(() => {
    if (draftDiscardConfirmTimerRef.current) {
      window.clearTimeout(draftDiscardConfirmTimerRef.current);
      draftDiscardConfirmTimerRef.current = null;
    }
    armedDiscardKeysRef.current = null;
    setPendingDiscardConfirm(false);
  }, []);

  // P2-1: 账号或服务器切换（含直接切账号或登出）时立即清零上一账号的草稿告警、预览与内存冲突缓存，杜绝跨账号残留泄露。
  const prevDraftAccountScopeRef = useRef(draftAccountScope);
  useEffect(() => {
    if (prevDraftAccountScopeRef.current === draftAccountScope) return;
    const prevScope = prevDraftAccountScopeRef.current;
    prevDraftAccountScopeRef.current = draftAccountScope;
    if (draftWriteTimerRef.current) {
      window.clearTimeout(draftWriteTimerRef.current);
      draftWriteTimerRef.current = null;
    }
    clearDraftAutoRetry();
    clearPendingDiscardConfirm();
    pendingMergedBackupCleanupRef.current = null;
    pendingAtomicSendSnapshotKeyRef.current = "";
    needsConflictBackupReloadRef.current = false;
    sessionKeyLockedRef.current = false;
    setSessionKeyLocked(false);
    setDraftSaveNotice(null);
    setDraftNoticeCollapsed(false);
    setConflictBackupsState([]);
    draftRestoredRef.current = false;
    draftReadFailedRef.current = false;
    draftPersistEnabledRef.current = false;
    draftChangedAtRef.current = 0;
    lastFlushedDraftAtRef.current = 0;
    diskBaselineStampRef.current = 0;
    draftConflictStampRef.current = 0;
    lastNonEmptyDraftSnapshotKeyRef.current = "";
    if (prevScope) {
      scrubComposerDraftCoordinatorMemory(prevScope);
    }
  }, [draftAccountScope, clearDraftAutoRetry, clearPendingDiscardConfirm]);

  /** 防抖结束、切对话、跨视图切换前或卸载时，整理并写入最新的编辑器内容，返回真实落盘结果并在确认成功后同步同会话兄弟实例。 */
  const flushComposerDraft = useCallback(async (empty = false, { forceOverwrite = false, isUnmounting = false, overrideValue = undefined, overrideStamp = undefined, prunePrePartialSendKey = "" } = {}) => {
    if (draftWriteTimerRef.current) {
      window.clearTimeout(draftWriteTimerRef.current);
      draftWriteTimerRef.current = null;
    }
    const accountScope = draftAccountScopeRef.current;
    if (!panelId || !draftPersistEnabledRef.current || (!draftChangedAtRef.current && overrideValue === undefined && !(Number(overrideStamp) > 0)) ||
        protectedRecommendationDraftRef.current ||
        shouldSuppressDraftPersistForContinuation(draftContinuationRef.current)) {
      return { ok: true, skipped: true };
    }
    // C3: IME 组字进行中绝不提前落盘或推进已落盘水位，等 compositionend 触发真实提交。
    if (!empty && isComposerCurrentlyComposing()) {
      return { ok: false, reason: "ime-composing" };
    }
    const hasExplicitStamp = Number(overrideStamp) > 0;
    const capturedStamp = hasExplicitStamp
      ? Number(overrideStamp)
      : draftChangedAtRef.current || allocateComposerDraftTimestamp();
    if (!empty && !forceOverwrite && overrideValue === undefined && !hasExplicitStamp && capturedStamp <= lastFlushedDraftAtRef.current) {
      return { ok: true, skipped: true };
    }
    const capturedValue = overrideValue !== undefined ? overrideValue : buildCurrentDraftValue(empty);

    // Helper: persist ALL conflicting drafts (this panel + all conflicting dirty siblings) to real disk immediately (P1-1 + P1-2)!
    const persistAllConflictingDraftsNow = async (curVal, curStamp, curSnapKey, alreadySerialized) => {
      const siblingDrafts = getConflictingSiblingDrafts(panelId, draftHostTokenRef.current, curSnapKey, accountScope);
      const items = [];
      if (curVal != null) {
        items.push({ value: curVal, updatedAt: curStamp, sourceLabel: draftSourceLabel });
      }
      for (const s of siblingDrafts) {
        if (s?.value != null) {
          items.push({ value: s.value, updatedAt: s.updatedAt || 0, sourceLabel: s.sourceLabel });
        }
      }
      if (items.length === 0) return { ok: true, siblingDrafts };
      const stashRes = await stashComposerDraftConflictBackups({
        conversationId: panelId,
        accountScope,
        items,
        coreApi,
        alreadySerialized,
      });
      return { ok: stashRes.ok, reason: stashRes.reason, siblingDrafts, entries: stashRes.entries };
    };

    // R1 + P1-1: 卸载瞬间立即同步登记冲突副本并排队落盘到独立冲突列表，确保关闭 Dock / 切项目 / 重载后不丢失。
    if (isUnmounting && !forceOverwrite) {
      let unmountSnapKey;
      try {
        unmountSnapKey = JSON.stringify(capturedValue);
      } catch (_e) {
        unmountSnapKey = undefined;
      }
      const preUnmountConflict = inspectComposerDraftConflict(panelId, draftHostTokenRef.current, unmountSnapKey, accountScope);
      if (preUnmountConflict.conflict) {
        const stashOut = await persistAllConflictingDraftsNow(capturedValue, capturedStamp, unmountSnapKey, false);
        notifyComposerDraftConflict(panelId, stashOut.ok ? "draft-conflict" : stashOut.reason || "draft-io-error", accountScope);
        return { ok: false, reason: stashOut.ok ? "draft-conflict" : stashOut.reason || "draft-io-error", stashed: stashOut.ok };
      }
    }

    // R2-1 + P1-3: 按 (accountScope, conversationId) 串行化所有写盘与冲突备份事务。
    return runSerializedComposerDraftWrite(panelId, async () => {
      if (!isUnmounting && panelIdRef.current !== panelId) {
        return { ok: true, skipped: true };
      }
      const stamp = isUnmounting || overrideValue !== undefined || hasExplicitStamp ? capturedStamp : draftChangedAtRef.current;
      if (!empty && !forceOverwrite && overrideValue === undefined && !hasExplicitStamp && stamp <= lastFlushedDraftAtRef.current) {
        return { ok: true, skipped: true };
      }
      const value = isUnmounting || overrideValue !== undefined ? capturedValue : buildCurrentDraftValue(empty);
      const isEffectiveEmpty = Boolean(empty || value == null);
      let snapKey;
      try {
        snapKey = JSON.stringify(value);
      } catch (_e) {
        snapKey = undefined;
      }

      // R3-2: 强制覆盖前检查兄弟是否正在 IME 组字；若兄弟正在组字则拒绝强制覆盖，防止 compositionend 后反覆写用户选择！
      if (forceOverwrite && hasComposingSiblingForConversation(panelId, draftHostTokenRef.current, accountScope)) {
        if (!isUnmounting) {
          setDraftNoticeCollapsed(false);
          const otherSibling =
            getConflictingSiblingDraft(panelId, draftHostTokenRef.current, snapKey, accountScope) ||
            getComposerDraftConflictBackups(panelId, accountScope).find((b) => b.snapshotKey !== snapKey);
          reportDraftSaveFailure("draft-conflict-ime-blocked", 0, {
            preview: otherSibling?.preview || "",
            sourceLabel: otherSibling?.sourceLabel || "",
          });
        }
        return { ok: false, reason: "ime-composing" };
      }

      // B1 + R2-3 + P1-1 + B-5 + E-1 + E-2: 统一双脏冲突检测；将兄弟 IME 组字分离为“静默延后”，并在冲突发生当下即把各方草稿落盘到独立冲突列表！
      // B-5 (双活脏面板直接发送): 若当前面板正在清空/发送（isEffectiveEmpty === true），绝不能因兄弟仍脏而跳过裁剪已发送的草稿或把已发稿留在盘上：
      // 先确保兄弟未发脏稿安全落盘进冲突备份，再精准裁剪刚发送的快照键（若裁剪失败必须保留快照键并上报错误），最后清空主槽位（脏兄弟本地编辑器因 forceAdopt=false 绝不被覆写）！
      let dualLiveEmptyPruneHandled = false;
      let dualLivePruneFailedReason = "";
      let dualLiveEffectiveBackups = null;
      if (!forceOverwrite) {
        const conflictCheck = inspectComposerDraftConflict(panelId, draftHostTokenRef.current, snapKey, accountScope);
        if (conflictCheck.imePaused) {
          if (!isUnmounting) {
            if (draftWriteTimerRef.current) window.clearTimeout(draftWriteTimerRef.current);
            draftWriteTimerRef.current = window.setTimeout(() => { void flushComposerDraftRef.current?.(isEffectiveEmpty); }, 600);
          }
          return { ok: false, reason: "ime-composing" };
        }
        if (conflictCheck.conflict) {
          if (isEffectiveEmpty) {
            const siblingDrafts = getConflictingSiblingDrafts(panelId, draftHostTokenRef.current, snapKey, accountScope);
            const siblingItems = siblingDrafts
              .filter((s) => s?.value != null)
              .map((s) => ({ value: s.value, updatedAt: s.updatedAt || 0, sourceLabel: s.sourceLabel }));
            if (siblingItems.length > 0) {
              const stashSib = await stashComposerDraftConflictBackups({
                conversationId: panelId,
                accountScope,
                items: siblingItems,
                coreApi,
                alreadySerialized: true,
              });
              if (!stashSib.ok) {
                const failReason = stashSib.reason || "draft-io-error";
                notifyComposerDraftConflict(panelId, failReason, accountScope);
                if (!isUnmounting) {
                  reportDraftSaveFailure(failReason, 0, {
                    preview: siblingDrafts[0]?.preview || "",
                    sourceLabel: siblingDrafts[0]?.sourceLabel || "",
                  });
                  scheduleTransientDraftRetryRef.current?.();
                }
                return { ok: false, reason: failReason };
              }
              dualLiveEffectiveBackups = stashSib.entries || [];
            }
            const sentKeyForDual = pendingAtomicSendSnapshotKeyRef.current || lastNonEmptyDraftSnapshotKeyRef.current;
            if (sentKeyForDual) {
              const pruneDual = await removeComposerDraftConflictBackups({
                conversationId: panelId,
                accountScope,
                snapshotKeys: [sentKeyForDual],
                coreApi,
                alreadySerialized: true,
                onlyIfPresentOnDisk: !(dualLiveEffectiveBackups || getComposerDraftConflictBackups(panelId, accountScope)).some(
                  (b) => b.snapshotKey === sentKeyForDual,
                ),
              });
              if (pruneDual.ok) {
                dualLiveEffectiveBackups = pruneDual.entries || [];
                lastNonEmptyDraftSnapshotKeyRef.current = "";
                pendingAtomicSendSnapshotKeyRef.current = "";
              } else {
                // E-2: 裁剪失败绝不吞错，也绝不清快照键，让错误态可感知且可重试。
                dualLivePruneFailedReason = pruneDual.reason || "draft-io-error";
              }
            }
            dualLiveEmptyPruneHandled = true;
          } else {
            const stashOut = await persistAllConflictingDraftsNow(value, stamp, snapKey, true);
            const otherSibling = stashOut.siblingDrafts?.[0] || getConflictingSiblingDraft(panelId, draftHostTokenRef.current, snapKey, accountScope);
            const failReason = stashOut.ok ? "draft-conflict" : stashOut.reason || "draft-io-error";
            notifyComposerDraftConflict(panelId, failReason, accountScope);
            if (!isUnmounting) {
              reportDraftSaveFailure(failReason, 0, {
                preview: otherSibling?.preview || "",
                sourceLabel: otherSibling?.sourceLabel || "",
              });
              if (!stashOut.ok) {
                scheduleTransientDraftRetryRef.current?.();
              }
            }
            return { ok: false, reason: failReason };
          }
        }
      }

      const writeOnce = async (writeStamp) => {
        if (typeof coreApi?.setComposerDraftDetailed === "function") {
          try {
            return await coreApi.setComposerDraftDetailed(panelId, value, writeStamp);
          } catch (err) {
            const msg = String(err?.message || err || "");
            if (/No handler registered/i.test(msg) && typeof coreApi?.setComposerDraft === "function") {
              return await coreApi.setComposerDraft(panelId, value, writeStamp);
            }
            throw err;
          }
        }
        if (typeof coreApi?.setComposerDraft === "function") {
          return await coreApi.setComposerDraft(panelId, value, writeStamp);
        }
        return { ok: true, updatedAt: writeStamp };
      };

      let finalStamp = stamp;
      const isSuperseded = () =>
        !isUnmounting &&
        overrideValue === undefined &&
        !hasExplicitStamp &&
        (panelIdRef.current !== panelId ||
          draftChangedAtRef.current !== finalStamp ||
          lastFlushedDraftAtRef.current >= finalStamp);

      if (typeof coreApi?.setComposerDraftDetailed === "function" || typeof coreApi?.setComposerDraft === "function") {
        let res;
        try {
          res = await writeOnce(finalStamp);
        } catch (_e) {
          if (isSuperseded()) return { ok: true, superseded: true };
          if (!isUnmounting) {
            reportDraftSaveFailure("draft-flush-rejected");
            scheduleTransientDraftRetryRef.current?.();
          }
          return { ok: false, reason: "draft-flush-rejected" };
        }
        const isOk = (r) => r === true || (Boolean(r) && typeof r === "object" && r.ok === true);
        if (!isOk(res)) {
          if (isSuperseded()) return { ok: true, superseded: true };
          // N1-B + R2-2: 仅当盘上 currentStamp 为重启前未来时钟或自身恢复基线，且在途期间无新变脏的冲突兄弟时，推进水位重试一次。
          if (res && typeof res === "object" && res.reason === "stale-timestamp") {
            const currentStamp = Number(res.currentStamp) || 0;
            const isPreExistingFutureOrBaseline =
              currentStamp > 0 &&
              (forceOverwrite ||
                currentStamp === diskBaselineStampRef.current ||
                (currentStamp > getLastAllocatedComposerDraftTimestamp() && currentStamp > Date.now()));
            if (isPreExistingFutureOrBaseline && (isUnmounting || overrideValue !== undefined || hasExplicitStamp || (panelIdRef.current === panelId && draftChangedAtRef.current === stamp))) {
              // R2-2: 重试前必须复检同会话冲突，防止异步在途期间兄弟变脏后被未来时间戳重试反杀！
              if (!forceOverwrite) {
                const recheck = inspectComposerDraftConflict(panelId, draftHostTokenRef.current, snapKey, accountScope);
                if (recheck.imePaused) {
                  if (!isUnmounting) {
                    if (draftWriteTimerRef.current) window.clearTimeout(draftWriteTimerRef.current);
                    draftWriteTimerRef.current = window.setTimeout(() => { void flushComposerDraftRef.current?.(isEffectiveEmpty); }, 600);
                  }
                  return { ok: false, reason: "ime-composing" };
                }
                if (recheck.conflict && !isEffectiveEmpty) {
                  const stashOut = await persistAllConflictingDraftsNow(value, stamp, snapKey, true);
                  const otherSibling = stashOut.siblingDrafts?.[0] || getConflictingSiblingDraft(panelId, draftHostTokenRef.current, snapKey, accountScope);
                  const failReason = stashOut.ok ? "draft-conflict" : stashOut.reason || "draft-io-error";
                  notifyComposerDraftConflict(panelId, failReason, accountScope);
                  if (!isUnmounting) {
                    reportDraftSaveFailure(failReason, 0, {
                      preview: otherSibling?.preview || "",
                      sourceLabel: otherSibling?.sourceLabel || "",
                    });
                    if (!stashOut.ok) {
                      scheduleTransientDraftRetryRef.current?.();
                    }
                  }
                  return { ok: false, reason: failReason };
                }
              }
              const retryStamp = allocateComposerDraftTimestamp(Math.max(finalStamp, currentStamp));
              if (!isUnmounting && overrideValue === undefined && !hasExplicitStamp) draftChangedAtRef.current = retryStamp;
              finalStamp = retryStamp;
              try {
                res = await writeOnce(retryStamp);
              } catch (_e) {
                if (isSuperseded()) return { ok: true, superseded: true };
                if (!isUnmounting) {
                  reportDraftSaveFailure("draft-flush-rejected");
                  scheduleTransientDraftRetryRef.current?.();
                }
                return { ok: false, reason: "draft-flush-rejected" };
              }
            } else {
              if (!isUnmounting) reportDraftSaveFailure("draft-timestamp-conflict", currentStamp);
              return { ok: false, reason: "draft-timestamp-conflict", currentStamp };
            }
          }
          if (!isOk(res)) {
            if (isSuperseded()) return { ok: true, superseded: true };
            if (res && typeof res === "object" && res.reason === "io-error") {
              if (!isUnmounting) {
                reportDraftSaveFailure("draft-io-error");
                scheduleTransientDraftRetryRef.current?.();
              }
              return { ok: false, reason: "draft-io-error" };
            }
            if (res && typeof res === "object" && res.reason === "stale-timestamp") {
              const cur = Number(res.currentStamp) || 0;
              if (!isUnmounting) reportDraftSaveFailure("draft-timestamp-conflict", cur);
              return { ok: false, reason: "draft-timestamp-conflict", currentStamp: cur };
            }
            if (!isUnmounting) {
              reportDraftSaveFailure("draft-flush-failed");
              scheduleTransientDraftRetryRef.current?.();
            }
            return { ok: false, reason: "draft-flush-failed" };
          }
        }
      }
      lastFlushedDraftAtRef.current = Math.max(lastFlushedDraftAtRef.current, finalStamp);
      diskBaselineStampRef.current = Math.max(diskBaselineStampRef.current, finalStamp);
      draftConflictStampRef.current = 0;
      clearDraftAutoRetry();
      const activeBackups = dualLiveEffectiveBackups || getComposerDraftConflictBackups(panelId, accountScope);
      if (snapKey && snapKey !== "null" && !pendingAtomicSendSnapshotKeyRef.current) {
        lastNonEmptyDraftSnapshotKeyRef.current = snapKey;
      }
      // P1-3 #4 + B1 + B-5 + Sec #4 + E-1 + E-2: 清空草稿（含重试时 value === null）仅移除与刚清空/发送内容完全一致的冲突备份项，
      // 绝不静默删除其他未发冲突草稿；若本窗口内存暂无缓存但对端窗口可能写了磁盘备份，则先读盘探测有匹配再原子删除。
      let effectiveBackups = activeBackups;
      let pruneFailedReason = dualLivePruneFailedReason;
      const sentSnapKey = pendingAtomicSendSnapshotKeyRef.current || lastNonEmptyDraftSnapshotKeyRef.current;
      if (isEffectiveEmpty && sentSnapKey && !dualLiveEmptyPruneHandled) {
        const hasLocalMatch = activeBackups.some((b) => b.snapshotKey === sentSnapKey);
        const pruneRes = await removeComposerDraftConflictBackups({
          conversationId: panelId,
          accountScope,
          snapshotKeys: [sentSnapKey],
          coreApi,
          alreadySerialized: true,
          onlyIfPresentOnDisk: !hasLocalMatch && !needsConflictBackupReloadRef.current,
        });
        if (pruneRes.ok) {
          effectiveBackups = pruneRes.entries || [];
          lastNonEmptyDraftSnapshotKeyRef.current = "";
          pendingAtomicSendSnapshotKeyRef.current = "";
        } else {
          pruneFailedReason = pruneRes.reason || "draft-io-error";
        }
      } else if (isEffectiveEmpty && !dualLivePruneFailedReason) {
        lastNonEmptyDraftSnapshotKeyRef.current = "";
        pendingAtomicSendSnapshotKeyRef.current = "";
      } else if (!isEffectiveEmpty && prunePrePartialSendKey && prunePrePartialSendKey !== snapKey) {
        // REG-1 部分上传中附件：剩余未发附件已安全写入主盘后，精准移除含已发附件的旧合并前备份快照，保留其他冲突草稿。
        const hasPartialLocalMatch = activeBackups.some((b) => b.snapshotKey === prunePrePartialSendKey);
        const partialPruneRes = await removeComposerDraftConflictBackups({
          conversationId: panelId,
          accountScope,
          snapshotKeys: [prunePrePartialSendKey],
          coreApi,
          alreadySerialized: true,
          onlyIfPresentOnDisk: !hasPartialLocalMatch && !needsConflictBackupReloadRef.current,
        });
        if (partialPruneRes.ok) {
          effectiveBackups = partialPruneRes.entries || [];
        } else {
          pruneFailedReason = partialPruneRes.reason || "draft-io-error";
        }
      }
      const distinctBackups = effectiveBackups.filter((b) => b.snapshotKey !== snapKey);
      if (!isUnmounting) {
        if (pruneFailedReason) {
          reportDraftSaveFailure(pruneFailedReason, 0, {
            preview: distinctBackups[0]?.preview || "",
            sourceLabel: distinctBackups[0]?.sourceLabel || "",
          });
        } else if (distinctBackups.length === 0 || forceOverwrite) {
          setDraftSaveNotice(null);
          setDraftNoticeCollapsed(false);
          clearPendingDiscardConfirm();
        } else if (isEffectiveEmpty && distinctBackups.length > 0) {
          reportDraftSaveFailure("draft-conflict", 0, {
            preview: distinctBackups[0].preview || extractComposerDraftPreviewText(distinctBackups[0].value),
            sourceLabel: distinctBackups[0].sourceLabel || "另一视图",
          });
        }
      }
      // R2-2: 仅当无其他脏兄弟且无未解决的冲突备份（或本次为用户显式强制解决）时才清理其他视图告警。
      if (forceOverwrite || (!hasAnyDirtySiblingForConversation(panelId, draftHostTokenRef.current, accountScope) && distinctBackups.length === 0)) {
        clearComposerDraftConflictForConversation(panelId, accountScope);
      }
      // 仅当异步写盘期间未发生更新编辑，且仍处于同一 panelId 时同步给兄弟实例。
      if ((isUnmounting || overrideValue !== undefined || (panelIdRef.current === panelId && draftChangedAtRef.current === finalStamp))) {
        recordFlushedComposerDraft({
          conversationId: panelId,
          accountScope,
          value,
          updatedAt: finalStamp,
          sourceInstance: draftHostTokenRef.current,
          forceAdopt: Boolean(forceOverwrite),
        });
      }
      return { ok: true, updatedAt: finalStamp };
    }, accountScope);
  }, [panelId, coreApi, draftSourceLabel, isComposerCurrentlyComposing, buildCurrentDraftValue, reportDraftSaveFailure, clearDraftAutoRetry, clearPendingDiscardConfirm]);

  // M2 + Sec #3a: 针对暂时性磁盘/写入失败（含未落盘冲突备份 unpersistedBackupsByConv）安排有限次退避重试，
  // 即使在用户收起提示后或兄弟面板卸载失败后，只要磁盘恢复即可自动补落盘并清除错误态。
  scheduleTransientDraftRetryRef.current = () => {
    const delays = [1200, 2500, 5000, 10000];
    if (draftAutoRetryCountRef.current >= delays.length) return;
    if (draftAutoRetryTimerRef.current) return;
    const delay = delays[draftAutoRetryCountRef.current];
    draftAutoRetryCountRef.current += 1;
    draftAutoRetryTimerRef.current = window.setTimeout(() => {
      draftAutoRetryTimerRef.current = null;
      const cid = panelIdRef.current;
      const scope = draftAccountScopeRef.current;
      if (!cid) return;
      if (hasUnpersistedConflictBackups(cid, scope)) {
        void retryUnpersistedConflictBackups(cid, coreApi, scope).then((retryRes) => {
          if (!retryRes?.ok) {
            scheduleTransientDraftRetryRef.current?.();
          }
        });
      }
      if (hasOwnDirtyComposerDraftRef.current?.()) {
        const curIsEmpty = buildCurrentDraftValueRef.current?.(false) == null;
        void flushComposerDraftRef.current?.(curIsEmpty);
      }
    }, delay);
  };

  const scheduleComposerDraft = useCallback(() => {
    if (!panelId || !draftPersistEnabledRef.current || !composerAccessRef.current.edit) return;
    // C3: 组字期只记脏状态、不抢在 compositionend 前刷盘；compositionend 会立刻再触发 handleComposerChange。
    if (isComposerCurrentlyComposing()) return;
    atomicSendClearHandledRef.current = true;
    draftChangedAtRef.current = allocateComposerDraftTimestamp(draftChangedAtRef.current);
    // 清空（含只剩空段落）立即删盘。其他内容由防抖回调统一整理。
    const empty = !pendingAttachmentsForDraftRef.current.length &&
      latestComposerDocumentRef.current.every(paragraph =>
        paragraph.children?.every(node => !node.type && node.text === ""));
    if (empty) {
      void flushComposerDraft(true);
      return;
    }
    if (pendingAtomicSendSnapshotKeyRef.current) {
      // REG-1 / 部分上传中附件：发送仅移除了已就绪附件，仍有 uploading 附件留在输入框中 ->
      // 立即落盘保留剩余未发送附件（清掉已发送的正文/就绪附件，防重载复活已发内容），并解除发送空清锁！
      const prePartialSentKey = pendingAtomicSendSnapshotKeyRef.current;
      pendingAtomicSendSnapshotKeyRef.current = "";
      const remSnap = getCurrentDraftSnapshotKey();
      if (remSnap && remSnap !== "null") {
        lastNonEmptyDraftSnapshotKeyRef.current = remSnap;
      }
      if (draftWriteTimerRef.current) {
        window.clearTimeout(draftWriteTimerRef.current);
        draftWriteTimerRef.current = null;
      }
      void flushComposerDraft(false, { prunePrePartialSendKey: prePartialSentKey });
      return;
    }
    const curSnap = getCurrentDraftSnapshotKey();
    if (curSnap && curSnap !== "null") {
      lastNonEmptyDraftSnapshotKeyRef.current = curSnap;
    }
    if (draftWriteTimerRef.current) window.clearTimeout(draftWriteTimerRef.current);
    draftWriteTimerRef.current = window.setTimeout(() => { void flushComposerDraft(); }, 600);
  }, [panelId, flushComposerDraft, isComposerCurrentlyComposing, getCurrentDraftSnapshotKey]);

  /** B-5 + REG-1: 真实发送（含正文+附件、纯附件、部分上传中附件、引用 pill、排队发送、穿插发送）清空前
   *  原子捕获完整待发草稿快照键并同步更新附件/引用 ref，再由 finishAtomicComposerClearForSend 保证即使
   *  编辑器本就是空文档（纯附件发送，composer.clear() 不触发 onChange）也必定立刻执行清盘/裁剪或落盘剩余未发附件！ */
  const beginAtomicComposerClearForSend = useCallback((removedAttachmentIds = "all") => {
    const fullSnap = getCurrentDraftSnapshotKey();
    if (fullSnap && fullSnap !== "null") {
      lastNonEmptyDraftSnapshotKeyRef.current = fullSnap;
      pendingAtomicSendSnapshotKeyRef.current = fullSnap;
    }
    if (removedAttachmentIds === "all") {
      pendingAttachmentsForDraftRef.current = [];
    } else if (Array.isArray(removedAttachmentIds) && removedAttachmentIds.length > 0) {
      const idSet = new Set(removedAttachmentIds);
      pendingAttachmentsForDraftRef.current = (pendingAttachmentsForDraftRef.current || []).filter(
        (a) => !idSet.has(a?.id),
      );
    }
    refDataByKeyRef.current = new Map();
    atomicSendClearHandledRef.current = false;
  }, [getCurrentDraftSnapshotKey]);

  const finishAtomicComposerClearForSend = useCallback(() => {
    if (atomicSendClearHandledRef.current) return;
    // 纯附件发送（无正文）场景下 composer.clear() 不会触发 handleComposerChange，在此显式触发 scheduleComposerDraft()：
    // - 全部已发（附件已清空）-> 立刻 flushComposerDraft(true) 清主盘并精准裁剪冲突备份；
    // - 仍有未发送的 uploading 附件 -> 立刻 flushComposerDraft(false) 仅保留剩余未发附件！
    scheduleComposerDraft();
  }, [scheduleComposerDraft]);

  const resolveOrdinaryRecommendationMatch = useCallback((text) => {
    const ctx = recommendationMatchContextRef.current;
    if (!ctx) return null;
    return resolveRecommendationMatch({
      text,
      options: ctx.options,
      resumeText: ctx.resumeText,
      resumeKey: ctx.resumeKey,
      recommendationKey: ctx.recommendationKey,
      isResumeCurrent: ctx.isResumeCurrent,
      dismissedKey: dismissedRecommendationRef.current,
      expiresAt: ctx.expiresAt,
      encrypted: ctx.encrypted,
      isProtected: ctx.isProtected,
    });
  }, []);

  const handleComposerChange = useCallback(
    (snap) => {
      setComposerRawText(typeof snap?.text === "string" ? snap.text : "");
      setComposerDirectPill(snap?.directSubagentPill || null);
      setComposerDirectPrompt(typeof snap?.directSubagentPrompt === "string" ? snap.directSubagentPrompt : "");
      setComposerCaretOffset(
        typeof snap?.firstParagraphCaretOffset === "number" ? snap.firstParagraphCaretOffset : null,
      );
      // B1 + B-5: 编辑器由非空被清空前捕获清空前真正的当前草稿快照键（若发送路径已通过 beginAtomicComposerClearForSend 锁定完整快照则不覆写）！
      if (snap.isEmpty && !composerWasEmptyForDraftRef.current && !pendingAtomicSendSnapshotKeyRef.current) {
        const prevNonEmpty = getCurrentDraftSnapshotKey();
        if (prevNonEmpty && prevNonEmpty !== "null") {
          lastNonEmptyDraftSnapshotKeyRef.current = prevNonEmpty;
        }
      } else if (!snap.isEmpty && pendingAtomicSendSnapshotKeyRef.current) {
        // 用户开始了新一轮非空输入，解除上一次发送锁定
        pendingAtomicSendSnapshotKeyRef.current = "";
      }
      latestComposerDocumentRef.current = snap.document;
      const nextSignature = computeDraftSignature({
        text: snap.text,
        skillSlug: snap.skillSlug,
        refKeys: snap.refKeys,
      });
      composerDraftSignatureRef.current = nextSignature;
      setComposerDraftSignature((prev) => (prev === nextSignature ? prev : nextSignature));
      if (!applyingContinuationRef.current) {
        const curCont = draftContinuationRef.current;
        if (curCont.status !== "idle") {
          const reconciled = reconcileDraftContinuationOnUserEdit(curCont, {
            currentSignature: nextSignature,
            isEmpty: Boolean(snap.isEmpty),
          });
          if (reconciled.abortInFlight) {
            draftContinuationSeqRef.current += 1;
          }
          if (reconciled.nextState !== curCont) {
            draftContinuationRef.current = reconciled.nextState;
            setDraftContinuation(reconciled.nextState);
          }
        }
      }
      const isPlain = !snap.pendingRefCount && !snap.refKeys?.length && !snap.skillSlug;
      const isComposing = Boolean(snap.isComposing);
      composerIsComposingRef.current = isComposing;
      const linked = linkedRecommendationRef.current;
      if (snap.isEmpty) {
        if (linked) {
          linkedRecommendationRef.current = null;
          setSelectedRecommendation(null);
        }
        protectedRecommendationDraftRef.current = false;
      } else if (isPlain && !isComposing) {
        if (isEditableRecommendationPreview({ linked, composerText: snap.text })) {
          // Still holding the exact unedited Tab preview; keep preview linkage and draft volatility.
        } else {
          const matched = resolveOrdinaryRecommendationMatch(snap.text);
          if (matched) {
            // User-typed or edited-back text matching an option is user-authored, never a volatile preview.
            protectedRecommendationDraftRef.current = false;
            if (!linked || linked.isTabPreview || linked.key !== matched.key || linked.text !== matched.text) {
              linkedRecommendationRef.current = matched;
              setSelectedRecommendation(matched);
            }
          } else if (linked) {
            linkedRecommendationRef.current = null;
            setSelectedRecommendation(null);
            protectedRecommendationDraftRef.current = false;
          }
        }
      } else if (linked) {
        linkedRecommendationRef.current = null;
        setSelectedRecommendation(null);
        protectedRecommendationDraftRef.current = false;
      }
      const volatileDraft =
        protectedRecommendationDraftRef.current ||
        shouldSuppressDraftPersistForContinuation(draftContinuationRef.current);
      const wasEmpty = composerWasEmptyForDraftRef.current;
      composerWasEmptyForDraftRef.current = snap.isEmpty;
      // C2: 真实 MiniSlateComposer 的 setDraftDocument/clear 与用户编辑不仅同步调 reportChange()，
      // 也会在后续微任务/React commit 触发 <Slate onChange> 与 <SlateMultilineSync> 的同文档回声。
      // 仅当 snap.document 相对上次已记录文档确有实质变化（且非兄弟同步期）时才调 scheduleComposerDraft()！
      let docChanged = true;
      let nextDocJson = "";
      try {
        nextDocJson = JSON.stringify(snap.document || []);
        docChanged = nextDocJson !== lastSyncedDraftDocJsonRef.current;
      } catch (_e) {}
      if (!syncingDraftFromPeerRef.current && docChanged && !volatileDraft && !(snap.isEmpty && wasEmpty)) {
        if (!isComposing && draftPersistEnabledRef.current && composerAccessRef.current?.edit && nextDocJson) {
          lastSyncedDraftDocJsonRef.current = nextDocJson;
        }
        scheduleComposerDraft();
      }
      const { isEmpty } = snap;
      const hasPendingRefs = snap.pendingRefCount > 0;
      const hasSkill = Boolean(snap.skillSlug);
      const nextRefKeys = Array.isArray(snap.refKeys) ? snap.refKeys : [];
      setComposerStatus(previous =>
        previous.isEmpty === isEmpty && previous.hasPendingRefs === hasPendingRefs && previous.hasSkill === hasSkill
          ? previous
          : { isEmpty, hasPendingRefs, hasSkill });
      setComposerRefState(previous => {
        const sameKeys =
          previous.refKeys.length === nextRefKeys.length &&
          previous.refKeys.every((k, idx) => k === nextRefKeys[idx]);
        if (sameKeys && previous.pendingRefCount === (snap.pendingRefCount || 0)) return previous;
        return { refKeys: nextRefKeys, pendingRefCount: snap.pendingRefCount || 0 };
      });
    },
    [resolveOrdinaryRecommendationMatch, scheduleComposerDraft],
  );

  const refDataByKeyRef = useRef(new Map());
  const [composerRefState, setComposerRefState] = useState({ refKeys: [], pendingRefCount: 0 });
  const [openedToolPackages, setOpenedToolPackages] = useState([]);
  const [skillOverlayPackages, setSkillOverlayPackages] = useState([]);
  const syncOpenedToolPackagesFromConv = useCallback((conv) => {
    setOpenedToolPackages(Array.isArray(conv?.opened_tool_packages) ? conv.opened_tool_packages : []);
    setSkillOverlayPackages(Array.isArray(conv?.skill_tool_package_overlay) ? conv.skill_tool_package_overlay : []);
  }, []);
  const syncOpenedToolPackagesFromToolResult = useCallback((toolName, result) => {
    setOpenedToolPackages((prev) => applyToolPackageNavResultToOpened(prev, toolName, result));
  }, []);
  const pendingAutoOpenPackages = useMemo(() => {
    const keys = composerRefState.refKeys;
    if (!keys.length) return [];
    const refs = keys
      .map((k) => refDataByKeyRef.current.get(k))
      .filter((r) => r && typeof r === "object");
    return resolvePendingAutoOpenPackages(refs, {
      openedPackages: openedToolPackages,
      overlayPackages: skillOverlayPackages,
    });
  }, [composerRefState, openedToolPackages, skillOverlayPackages]);
  const editComposerBridgeRef = useRef(null);
  const onEditComposerBridgeReady = useCallback((bridge) => {
    editComposerBridgeRef.current = bridge;
  }, []);
  const onEditComposerBridgeClear = useCallback(() => {
    editComposerBridgeRef.current = null;
  }, []);
  /**
   * B1：panelId 从 "" → 真实 cid 的过渡。
   * 首条 send 时 panelId 为空，server 在 SSE 第一帧塞 conversation_id；写入此 ref 后通过 onConversationCreated 上拋。
   * 之后父层会把 conversationList 加上此 cid，进而把本面板的 panelId prop 也变成 cid。
   * boot effect 用此 ref 跳过"刚刚自己创建的会话"的 GET（已经在内存里、还在 stream 中，重新 hydrate 会盖掉乐观状态）。
   */
  const assignedCidRef = useRef("");
  const assignedConversationAuthRef = useRef("");
  const composerHistoryReady = Boolean(composerScope &&
    (composerHistoryAccess === composerAuthScope ||
      (assignedCidRef.current === panelId && assignedConversationAuthRef.current === authSessionFingerprint)));
  const composerConversationAccessible = Boolean(session && !conversationDeleted &&
    (!panelId || (composerScope && composerBootFailure !== composerAuthScope &&
      !(receiptAccess?.conversationId === panelId && receiptAccess.locked) &&
      (composerHistoryReady || composerMetaAccess === composerAuthScope))));
  const composerCanEdit = composerConversationAccessible &&
    (!panelId || !coreApi?.getComposerDraft || composerDraftScope === composerScope);
  const composerCanAct = composerCanEdit && (!panelId || (composerHistoryReady && !bootLoading));
  const composerAccessRef = useRef(null);
  composerAccessRef.current = {
    edit: composerCanEdit,
    act: composerCanAct,
    accessible: composerConversationAccessible,
    scope: composerScope,
  };

  /** B1：welcome 模式专用 refs（动画 stage、agent 摆动包裹、焦点 tick 防重复） */
  const emptyStageRef = useRef(null);
  const welcomeAgentShakeWrapRef = useRef(null);
  /** -1：避免与首屏 tick=1 冲突（与原 ChatTab 同语义） */
  const lastAppliedWelcomeFocusTickRef = useRef(-1);
  const prevWelcomeFocusTickRef = useRef(welcomeFocusTick);
  const lastHandledWelcomeSkipTokenRef = useRef(0);
  const skipWelcomeEntranceForTabRemountRef = useRef(false);
  const subagentMetadataCapability = useCallback(() => coreApi.runtimeInfo().then(info =>
    info?.executor_capabilities?.includes('executor.subagent.metadata.v1') === true,
  ), [coreApi]);
  const conversationRefsApi = useMemo(() => ({
    loadClaudeTaskReceipt: async (deviceId, taskId) => {
      const detail = await coreApi.localExecutorBgTaskDetail({ deviceId, taskId, tailBytes: -1 });
      return detail?.receipt;
    },
    loadSubagentMetadata: async query => {
      if (!await subagentMetadataCapability()) return { title_status: 'client_upgrade_required' };
      return coreApi.getExecutorSubagentView({ ...query, metadata_only: true });
    },
    load: async id => {
      // A pointer reference needs only metadata; loading the whole history can take minutes.
      const result = await coreApi.getConversationMeta(id);
      if (!result?.conversation) throw new Error('对话已删除或不可访问');
      return result.conversation;
    },
    currentEncrypted: async () => Boolean(panelId && (await coreApi.getConversationMeta(panelId)).conversation?.encrypted),
    resolve: ref => coreApi.resolveConversationRef({ conversation_id: panelId, ref }),
    open: id => handleOpenSubagentView({ sessionId: id, agentType: "flops" }),
  }), [coreApi, panelId, handleOpenSubagentView, subagentMetadataCapability]);
  const { beginRef: beginComposerRef, insertRef: insertRefIntoComposer } = useComposerReferences({
    composerRef, recordsRef: refDataByKeyRef, scope: panelId, formatTitle: truncateMentionTitle, isActive,
  });
  /** Cocoder 代码区 Cmd+L：选中片段 → local_file_lines 引用（excerpt，直接嵌内容）插入 composer。 */
  const insertCocoderSelectionRef = useCallback(
    ({ text, lineStart, lineEnd, path, name, deviceId } = {}) => {
      const p = String(path || "").trim();
      const t = typeof text === "string" ? text : "";
      if (!p || !t) return;
      const dev = String(deviceId || "").trim();
      const fname = String(name || p.split(/[\\/]/).pop() || "文件");
      insertRefIntoComposer({
        key: `local_file_lines:${dev}:${p}:${lineStart}-${lineEnd}`,
        kind: "local_file_lines",
        title: `${fname}:${lineStart}-${lineEnd}`,
        mention_text: `@${fname}:${lineStart}-${lineEnd}`,
        content_md: t, // 非空 → excerpt 模式，直接嵌片段
        char_count: t.length,
        source: { path: p, device_id: dev || undefined, line_start: lineStart, line_end: lineEnd },
      });
      requestAnimationFrame(() => composerRef.current?.focus?.());
    },
    [insertRefIntoComposer],
  );
  /** Cocoder 文件树：目录节点「引用给 AI」→ local_dir 引用（pointer 模式，content_md 空；
   *  后端投影成列目录/按需读提示，agent 自取）。mention 尾部加「/」明示是目录。 */
  const insertCocoderDirRef = useCallback(
    ({ path, name, deviceId } = {}) => {
      const p = String(path || "").trim();
      if (!p) return;
      const dev = String(deviceId || "").trim();
      const fname = String(name || p.split(/[\\/]/).pop() || "文件夹");
      insertRefIntoComposer({
        key: `local_dir:${dev}:${p}`,
        kind: "local_dir",
        title: fname,
        mention_text: `@${fname}/`,
        content_md: "", // 空 → pointer 模式，不炸上下文；agent 按 hint 列目录/取文件
        char_count: 0,
        source: { path: p, device_id: dev || undefined },
      });
      requestAnimationFrame(() => composerRef.current?.focus?.());
    },
    [insertRefIntoComposer],
  );
  /** Cocoder 文件树：文件节点「引用给 AI」→ local_file_full 引用（同样 pointer 模式，content_md 空，
   *  agent 按 hint 自取全文）。与 insertCocoderDirRef 唯一的差别是 kind 与 mention 后缀（目录带 /）——
   *  形状对齐左区拖拽入口（insertLocalPathRefsFromEntries）里文件那一支，两个入口产出同一种 ref。
   *  注意与 insertCocoderSelectionRef 的分工：那个是选中片段（local_file_lines，直接嵌正文）。 */
  const insertCocoderFileRef = useCallback(
    ({ path, name, deviceId } = {}) => {
      const p = String(path || "").trim();
      if (!p) return;
      const dev = String(deviceId || "").trim();
      const fname = String(name || p.split(/[\\/]/).pop() || "文件");
      insertRefIntoComposer({
        key: `local_file_full:${dev}:${p}`,
        kind: "local_file_full",
        title: fname,
        mention_text: `@${fname}`,
        content_md: "", // 空 → pointer 模式，不炸上下文；agent 按 hint 自取
        char_count: 0,
        source: { path: p, device_id: dev || undefined },
      });
      requestAnimationFrame(() => composerRef.current?.focus?.());
    },
    [insertRefIntoComposer],
  );
  /** **已经拼好的 flops_ref 直插 composer**（不限 Cocoder：git 窗口右键「引用给 AI」、终端选区/
   *  会话引用、cobrowser 标签页引用都走这条）。
   *  与 insertCocoderSelectionRef / insertCocoderDirRef 的分工：那两个由本文件按参数拼 ref
   *  （文件/目录两种固定形状）；其余 ref 形状多、正文可能要现取（diff / scrollback），拼装留在
   *  各自的适配层（cocoderGitHostBridge / CocoderTerminal / CobrowserPane），这里只负责落进
   *  composer 并回焦。 */
  const insertReadyRef = useCallback(
    (ref) => {
      insertRefIntoComposer(ref);
      requestAnimationFrame(() => composerRef.current?.focus?.());
    },
    [insertRefIntoComposer],
  );
  // Bridge insertion uses the same visible-pill/onReady lifecycle as native references.
  const externalRefScope = useRef(panelId);
  externalRefScope.current = panelId;
  const insertExternalReference = useCallback((ref, isCurrent) => insertExternalReferenceIntoComposer(ref, {
    isCurrent: () => isActiveRef.current && externalRefScope.current === panelId && isCurrent(),
    getConversation: () => coreApi.getConversationMeta(panelId),
    composer: composerRef, records: refDataByKeyRef, insertRef: insertRefIntoComposer,
  }), [panelId, coreApi, insertRefIntoComposer]);
  const chatBottomRef = useRef(null);
  const virtualMessageListRef = useRef(null);
  const olderScrollRestoreRef = useRef(null);
  /** 上滚加载更早消息 prepend 那一次：抑制随后的自动滚底 effect，保住锚点恢复位置 */
  const suppressAutoScrollOnceRef = useRef(false);
  /** 用户主动发消息那一次：无条件贴底（不走「距底<100」的流式跟随判断，否则新气泡撑高后就判为「不在底部」而不滚） */
  const forceSnapOnceRef = useRef(false);
  /** 同步加载闸：防并发/重复触发上滚分页（loadingOlderMessages 状态异步来不及挡） */
  const loadingOlderRef = useRef(false);
  const fileCardScrollRefs = useRef({});
  const loadedRef = useRef(false);
  const chatAreaRef = useRef(null);

  /** 手机手柄上下推 → 滚本对话消息区（SSE event=navigate, axis=y）。本面板激活时注册，
   *  与 setActiveComposer 同一套「谁激活谁接管」语义。
   *  直接滚 chatAreaRef 这个 div 即可覆盖两种渲染模式：虚拟列表的 getScrollElement 拿的就是
   *  它（见 render 处 chatMessagesScrollRef={chatAreaRef}），virtualizer 监听它的 scroll 事件
   *  重算窗口；非虚拟模式下它本身就是滚动容器。
   *  一步 = 视口 35%，够快又不至于一步蹦过一整屏丢上下文。 */
  const remoteMicScroll = useCallback((delta) => {
    const el = chatAreaRef.current;
    if (!el) return;
    recommendationsScrollRef.current?.noteUserGesture(Date.now());
    const step = Math.max(120, Math.round(el.clientHeight * 0.35));
    el.scrollBy({ top: (delta < 0 ? -1 : 1) * step, behavior: "smooth" });
  }, []);
  useEffect(() => {
    if (!isActive) return undefined;
    setActiveScroller(remoteMicScroll);
    return () => clearActiveScroller(remoteMicScroll);
  }, [isActive, remoteMicScroll, setActiveScroller, clearActiveScroller]);
  /**
   * 「跟随贴底」意图：true = 新内容到底部就跟过去；用户一上滚就置 false，滚回底部再恢复 true。
   *
   * 为什么不能只靠「距底 < 100px」的几何判定（旧做法，形同虚设）：
   *   流式每个 token 都会重跑贴底 effect。用户用触控板上滚是一小步一小步来的（每个 wheel 事件才几 px），
   *   每退一步都还在 100px 阈内 → 判为「仍在底部」→ 立刻 smooth 拉回底部 → 下一步又被拉回，
   *   永远攒不够 100px 逃出去，表现就是「怎么都滚不上去」。
   *   反过来，一大块工具卡一帧撑开 800px 时几何判定又会误判成「用户已离开底部」而停止跟随。
   * 所以判据必须是「用户意图」而不是「当前距底多少」：只有用户手势能翻转它，程序滚动不改它
   * （否则跟随动画自己把 scrollTop 拉回底部，再被判回「在底部」，用户依然逃不掉）。
   */
  const autoFollowRef = useRef(true);
  const scrollFocusPendingRef = useRef(false);
  const scrollComposingRef = useRef(false);
  const scrollToBottomPendingRef = useRef(false);
  const recommendationsScrollRef = useRef(null);
  if (!recommendationsScrollRef.current) {
    recommendationsScrollRef.current = createReplyRecommendationsScrollController() || null;
  }
  const [recommendationsScrollHidden, setRecommendationsScrollHidden] = useState(false);
  const noteRecommendationsProgrammaticScroll = useCallback((durationMs) => {
    recommendationsScrollRef.current?.noteProgrammaticScroll?.(Date.now(), durationMs);
  }, []);
  const focusComposerAtBottom = useCallback(() => {
    const el = chatAreaRef.current;
    if (!isActiveRef.current || !el || !scrollFocusPendingRef.current) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 8) return;
    scrollFocusPendingRef.current = false;
    scrollToBottomPendingRef.current = false;
    if (!scrollComposingRef.current) {
      coreApi?.browser?.focusChatComposer?.();
      composerRef.current?.focusUnlessFocused?.(
        () => isActiveRef.current && !scrollComposingRef.current,
      );
    }
  }, [coreApi]);
  useEffect(() => {
    scrollFocusPendingRef.current = false;
    scrollToBottomPendingRef.current = false;
    if (!isActive) return;
    const start = () => {
      scrollComposingRef.current = true;
      scrollToBottomPendingRef.current = false;
      scrollFocusPendingRef.current = false;
    };
    const end = () => { scrollComposingRef.current = false; };
    window.addEventListener("compositionstart", start, true);
    window.addEventListener("compositionend", end, true);
    return () => {
      scrollFocusPendingRef.current = false;
      scrollComposingRef.current = false;
      window.removeEventListener("compositionstart", start, true);
      window.removeEventListener("compositionend", end, true);
    };
  }, [isActive, panelId]);
  /** 与 Web conversation.active_chat_v2_run_id 一致，供上滚 prepend 后是否 truncate 本地消息 */
  const serverActiveChatV2RunIdRef = useRef(null);

  const getAuthHeaders = useCallback(() => {
    const tok = String(session?.access_token || "").trim();
    const dev = String(session?.device_id || "").trim();
    const h = {};
    if (tok) h.Authorization = `Bearer ${tok}`;
    if (dev) h["X-Flops-Device-Id"] = dev;
    return h;
  }, [session]);

  const getServerBaseUrl = useCallback(
    () =>
      String(session?.server_base_url || "")
        .trim()
        .replace(/\/$/, ""),
    [session],
  );

  const panelIdRef = useRef(panelId);
  panelIdRef.current = panelId;
  // 挂起态敏感确认卡的响应式重建（对齐 web Chat.jsx:3989）：pendingSafetyReview 一变（GET/续起刷新带来的
  // psr）就把对应 tool block 标 awaiting_confirmation + review_id，ToolCardFrame 据此出「允许/拒绝」按钮。
  // 全量 hydrate 那次已在 applyPendingUserInteractionToLocal(4089) 里应用过；本 effect 兜住「psr 在非全量
  // hydrate 路径到达 / messages 被后续覆盖」时 Desktop 之前不重建、按钮不出现的缺口（web 一直有此 effect）。
  useEffect(() => {
    const psr = pendingSafetyReview;
    if (!psr?.review_id || !psr?.tool_call_id) return;
    const tcid = String(psr.tool_call_id);
    const cid = String(panelIdRef.current || "").trim();
    setMessages((prev) => {
      if (!Array.isArray(prev)) return prev;
      let anyChanged = false;
      const next = prev.map((msg) => {
        if (!Array.isArray(msg?.blocks)) return msg;
        let changed = false;
        const blocks = msg.blocks.map((b) => {
          if (
            b?.type === "tool" &&
            String(b.tool_call_id || "") === tcid &&
            b.status !== "awaiting_confirmation"
          ) {
            changed = true;
            return {
              ...b,
              status: "awaiting_confirmation",
              review_id: psr.review_id,
              conversation_id: cid,
              review: psr.review,
              command: psr.command ?? b.command,
              cwd: psr.cwd ?? b.cwd,
            };
          }
          return b;
        });
        if (changed) {
          anyChanged = true;
          return { ...msg, blocks };
        }
        return msg;
      });
      return anyChanged ? next : prev; // 无匹配/已是 awaiting → 返回原引用，不触发无谓 re-render / 循环
    });
  }, [pendingSafetyReview?.review_id, pendingSafetyReview?.tool_call_id]);
  const getAuthHeadersRef = useRef(getAuthHeaders);
  getAuthHeadersRef.current = getAuthHeaders;
  const getServerBaseUrlRef = useRef(getServerBaseUrl);
  getServerBaseUrlRef.current = getServerBaseUrl;

  /** Coplanner 任务节点「引用给 AI」：
   *  mode='task'    → flowtask_task 引用（pointer 模式，content_md 空；后端投影成"用 show_task_tree_in_project
   *                   定位该任务"提示，agent 按需自取实时状态）。
   *  mode='subtree' → flowtask_subtree 引用（excerpt 模式；插入时先拉「该任务 + 全部后代」文本子树内嵌 content_md，
   *                   让 agent 发送时即拿到完整前置依赖链，无需逐个 fetch）。 */
  const insertFlowtaskTaskRef = useCallback(
    async ({ taskId, projectId, title, mode = 'task' } = {}) => {
      const tid = String(taskId || '').trim();
      const pid = String(projectId || '').trim();
      if (!tid || !pid) return;
      const name = String(title || '').trim() || '任务';
      const subtree = mode === 'subtree';
      const preview = {
        key: `${subtree ? 'flowtask_subtree' : 'flowtask_task'}:${pid}:${tid}`,
        kind: subtree ? 'flowtask_subtree' : 'flowtask_task',
        title: subtree ? `${name} +子树` : name,
        mention_text: `@${truncateMentionTitle(name)}${subtree ? ' +子树' : ''}`,
        content_md: '', source: { task_id: tid, project_id: pid },
      };
      const begin = beginComposerRef;
      const ticket = begin(preview);
      if (!ticket) return;
      if (!subtree) { ticket.resolve(preview); return; }
      try {
        const res = await fetch(`${getServerBaseUrl()}/api/flowtask/task_subtree?project_id=${encodeURIComponent(pid)}&task_id=${encodeURIComponent(tid)}`, { headers: getAuthHeaders() });
        if (!res.ok) throw new Error('无法读取任务子树');
        const data = await res.json();
        if (typeof data?.tree !== 'string' || !data.tree.trim()) throw new Error('任务子树为空');
        ticket.resolve({ ...preview, content_md: data.tree, char_count: data.tree.length,
          source: { ...preview.source, task_count: data.task_count || 0 } });
      } catch (error) { ticket.reject(error); }
    },
    [beginComposerRef, getAuthHeaders, getServerBaseUrl],
  );

  const {
    pendingAttachments,
    attachmentInputRef,
    handleAttachmentSelected,
    handleAttachmentFiles,
    handleUpdateAnnotatedAttachment,
    handleRemoveAttachment,
    clearPendingAttachments,
    replacePendingAttachments,
    removePendingAttachmentsByIds,
  } = useChatImageAttachments({
    getServerBaseUrl,
    getUploadHeaders: getAuthHeaders,
  });

  useEffect(() => {
    const prevList = pendingAttachmentsForDraftRef.current || [];
    if (prevList !== pendingAttachments) {
      const sameAttachments =
        prevList.length === pendingAttachments.length &&
        prevList.every(
          (item, idx) =>
            item?.id === pendingAttachments[idx]?.id &&
            item?.status === pendingAttachments[idx]?.status &&
            item?.cosUrl === pendingAttachments[idx]?.cosUrl,
        );
      // 若之前已由 beginAtomicComposerClearForSend + finishAtomicComposerClearForSend 同步处理完且无待清理发送快照，跳过冗余触发；
      // 否则在清空最后一个附件前捕获非空快照键，支持纯附件草稿手动清空时的精准裁剪。
      if (sameAttachments && !pendingAtomicSendSnapshotKeyRef.current) {
        pendingAttachmentsForDraftRef.current = pendingAttachments;
        return;
      }
      if (pendingAttachments.length === 0 && prevList.length > 0 && !pendingAtomicSendSnapshotKeyRef.current) {
        const prevNonEmpty = getCurrentDraftSnapshotKey();
        if (prevNonEmpty && prevNonEmpty !== "null") {
          lastNonEmptyDraftSnapshotKeyRef.current = prevNonEmpty;
        }
      }
      pendingAttachmentsForDraftRef.current = pendingAttachments;
      scheduleComposerDraft();
    }
  }, [pendingAttachments, scheduleComposerDraft, getCurrentDraftSnapshotKey]);

  /* 粘贴 / 拖拽图片·文件作为附件（与 FlopsWeb Chat.jsx 一致）。 */
  const fileDragDepthRef = useRef(0);
  const [isFileDragging, setIsFileDragging] = useState(false);
  /** 拖拽悬停的目标区：'ref'=左(本地地址引用) / 'attach'=右(附件)；null=未定 */
  const [dropZone, setDropZone] = useState(null);
  /** 悬停右区(附件)但拖的是文件夹：附件区禁投放（dropEffect=none + overlay 灰掉/not-allowed）。 */
  const [dropZoneForbidden, setDropZoneForbidden] = useState(false);
  /** 拖文件夹到右区(附件)时的「不支持」提示 toast（右区只接受文件，文件夹须走左区引用）。 */
  const [dropFolderHint, setDropFolderHint] = useState(false);
  const dropFolderHintTimerRef = useRef(null);
  const showDropFolderHint = useCallback(() => {
    setDropFolderHint(true);
    if (dropFolderHintTimerRef.current) clearTimeout(dropFolderHintTimerRef.current);
    dropFolderHintTimerRef.current = setTimeout(() => setDropFolderHint(false), 2600);
  }, []);
  /**
   * onDrop 时把拖入项归一成 [{ file, isDir }]：优先经 dataTransfer.items 的 webkitGetAsEntry()
   * 同步判定目录（须在事件内同步取，异步后 items 失效）；无 items 时退回 files 列表（全按文件）。
   */
  const buildDropEntries = (e) => {
    const items = e.dataTransfer?.items ? Array.from(e.dataTransfer.items).filter((it) => it.kind === "file") : [];
    if (items.length) {
      return items
        .map((it) => {
          let isDir = false;
          try {
            const entry = it.webkitGetAsEntry?.();
            isDir = !!(entry && entry.isDirectory);
          } catch {
            isDir = false;
          }
          return { file: it.getAsFile?.() || null, isDir };
        })
        .filter((x) => x.file);
    }
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    return files.map((file) => ({ file, isDir: false }));
  };
  /**
   * dragover 期间「拖的是否含文件夹」判定。注意：dragover 时 Chromium 的拖拽数据仓处于「保护模式」，
   * getAsFile()/webkitGetAsEntry() 通常返回 null（仅 drop 时才可读），故此处：
   *   1) 优先 webkitGetAsEntry()——拿得到 entry 就精确判目录（若本 Electron 在 dragover 已放开则零误判）；
   *   2) entry 为 null 时退回启发式 `type === ""`——目录恒为空 MIME。局限：无扩展名文件（Makefile/LICENSE 等）
   *      也报空 MIME，会被误判为「疑似目录」而在悬停时禁投放；真正 drop 时 buildDropEntries 仍精确放行/拦截。
   */
  const dragHasFolder = (e) => {
    const items = e.dataTransfer?.items ? Array.from(e.dataTransfer.items).filter((it) => it.kind === "file") : [];
    if (!items.length) return false;
    return items.some((it) => {
      try {
        const entry = it.webkitGetAsEntry?.();
        if (entry) return !!entry.isDirectory; // 精确路径
      } catch {
        /* ignore，落到启发式 */
      }
      return it.type === ""; // 保护模式退化：空 MIME=疑似目录
    });
  };
  /** 按指针 X 落在 onDrop 元素的左半还是右半判定目标区 */
  const dropZoneFromEvent = (e) => {
    const rect = e.currentTarget?.getBoundingClientRect?.();
    if (!rect || !rect.width) return "attach";
    return e.clientX < rect.left + rect.width / 2 ? "ref" : "attach";
  };
  const dragHasFiles = (e) => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.items && dt.items.length) {
      return Array.from(dt.items).some((it) => it.kind === "file");
    }
    return dt.types && Array.from(dt.types).includes("Files");
  };
  const onChatPageDragEnter = useCallback((e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    fileDragDepthRef.current += 1;
    setIsFileDragging(true);
  }, []);
  const onChatPageDragOver = useCallback((e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    const zone = dropZoneFromEvent(e);
    // 右区(附件)不收文件夹：悬停即给禁投放反馈——dropEffect=none（OS 显示禁止光标、松手不触发 drop）。
    const forbidden = zone === "attach" && dragHasFolder(e);
    if (e.dataTransfer) e.dataTransfer.dropEffect = forbidden ? "none" : "copy";
    setDropZone(zone);
    setDropZoneForbidden(forbidden);
  }, []);
  const onChatPageDragLeave = useCallback((e) => {
    if (!dragHasFiles(e)) return;
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) {
      setIsFileDragging(false);
      setDropZone(null);
      setDropZoneForbidden(false);
    }
  }, []);
  /**
   * 左区「本地地址引用」：取每个拖入项的本地绝对路径，按后端正版契约插入 composer（pointer 模式：
   * content_md 空，后端投影成 `local_read_file`/`local_list_dir` 提示，agent 按需读）。目录 → `local_dir`，
   * 文件 → `local_file_full`。device_id = 本机执行端（拖入的是本桌面上的项，故用 session.device_id）。
   * 拿不到路径(非 Electron) 的文件兜底转附件；目录无法转附件，静默跳过。
   */
  const insertLocalPathRefsFromEntries = useCallback(
    (entries) => {
      const list = Array.isArray(entries) ? entries : [];
      const deviceId = String(session?.device_id || "").trim();
      let inserted = 0;
      const fallbackFiles = [];
      for (const { file, isDir } of list) {
        let p = "";
        try {
          p = coreApi?.getDroppedFilePath?.(file) || "";
        } catch {
          p = "";
        }
        if (!p) {
          if (!isDir && file) fallbackFiles.push(file);
          continue;
        }
        const name = p.split(/[\\/]/).pop() || file?.name || (isDir ? "文件夹" : "文件");
        insertRefIntoComposer(
          isDir
            ? {
                key: `local_dir:${deviceId}:${p}`,
                kind: "local_dir",
                title: name,
                mention_text: `@${name}/`,
                content_md: "",
                char_count: 0,
                source: { path: p, device_id: deviceId || undefined },
              }
            : {
                key: `local_file_full:${deviceId}:${p}`,
                kind: "local_file_full",
                title: name,
                mention_text: `@${name}`,
                content_md: "", // 空 → pointer 模式，不炸上下文；agent 按 hint 自取
                char_count: 0,
                source: { path: p, device_id: deviceId || undefined },
              },
        );
        inserted += 1;
      }
      if (inserted === 0 && fallbackFiles.length > 0) handleAttachmentFiles(fallbackFiles);
    },
    [coreApi, insertRefIntoComposer, handleAttachmentFiles, session?.device_id],
  );
  const onChatPageDrop = useCallback(
    (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      fileDragDepthRef.current = 0;
      setIsFileDragging(false);
      const zone = dropZoneFromEvent(e);
      setDropZone(null);
      setDropZoneForbidden(false);
      if (!composerAccessRef.current.act) return;
      const entries = buildDropEntries(e);
      if (entries.length === 0) return;
      if (zone === "ref") {
        insertLocalPathRefsFromEntries(entries);
      } else {
        // 右区=附件：只接受文件，文件夹无法作为附件上传 → 过滤掉并飘提示引导用户改拖左区。
        const files = entries.filter((x) => !x.isDir).map((x) => x.file);
        if (entries.some((x) => x.isDir)) showDropFolderHint();
        if (files.length > 0) handleAttachmentFiles(files);
      }
    },
    [handleAttachmentFiles, insertLocalPathRefsFromEntries, showDropFolderHint],
  );
  /*
   * 粘贴：剪贴板只有 Files（截图 / Copy Image）时阻止默认，防止 Slate 塞空 fragment；
   * 混合（图片 + 文本/HTML）则放行让 Slate 处理文字。
   */
  const onChatPagePaste = useCallback(
    (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const files = cd.files;
      if (!files || files.length === 0) return;
      if (!composerAccessRef.current.act) {
        e.preventDefault();
        return;
      }
      const hasText = (cd.getData?.("text/plain") || "").length > 0;
      const hasHtml = (cd.getData?.("text/html") || "").length > 0;
      if (!hasText && !hasHtml) e.preventDefault();
      handleAttachmentFiles(files);
    },
    [handleAttachmentFiles],
  );
  /* 离开窗口 / 拖拽中断时清掉 overlay，避免 dragleave 计数残留卡住遮罩 */
  useEffect(() => {
    if (!isFileDragging) return undefined;
    const reset = () => {
      fileDragDepthRef.current = 0;
      setIsFileDragging(false);
      setDropZone(null);
      setDropZoneForbidden(false);
    };
    window.addEventListener("blur", reset);
    window.addEventListener("dragend", reset);
    return () => {
      window.removeEventListener("blur", reset);
      window.removeEventListener("dragend", reset);
    };
  }, [isFileDragging]);

  /** 左侧工作区模式（互斥单选）："default" | "cowriter" | "coplanner" | "cocoder"。
   * 三个 mode 的「打开项」是完全独立的平行 state：切换只翻本值（哪个左区可见），
   * 不动其它 mode 的打开项；回切即恢复。跨 mode 切换会整列卸载（非隐藏）。 */
  const [chatLayoutMode, setChatLayoutMode] = useState("default");
  const workspaceMinimizedKey = panelId ? `flops.workspaceMinimized.${panelId}` : "";
  const [workspacePresentation, setWorkspacePresentation] = useState(null);
  const currentWorkspacePresentation = workspacePresentation?.key === workspaceMinimizedKey
    ? workspacePresentation : null;
  const storedWorkspaceMinimized = workspaceMinimizedKey ? lsGet(workspaceMinimizedKey) : null;
  const workspaceMinimized = currentWorkspacePresentation?.minimized ?? Boolean(storedWorkspaceMinimized);
  const foldedWorkspaceMode = currentWorkspacePresentation?.retainedMode || storedWorkspaceMinimized;
  const setWorkspaceMinimized = useCallback((minimized, retainedMode = null) => {
    if (workspaceMinimizedKey) lsSet(workspaceMinimizedKey, minimized ? retainedMode || "1" : null);
    setWorkspacePresentation({ key: workspaceMinimizedKey, minimized, retainedMode });
  }, [workspaceMinimizedKey]);
  const minimizeWorkspace = useCallback(() => {
    setWorkspaceMinimized(true, chatLayoutMode);
  }, [setWorkspaceMinimized, chatLayoutMode]);
  const [statusCapsuleTarget, setStatusCapsuleTarget] = useState(null);
  useStatusCapsuleMotion(statusCapsuleTarget?.parentElement);

  const [cowriterOpenDocIds, setCowriterOpenDocIds] = useState([]);
  const [cowriterActiveDocId, setCowriterActiveDocId] = useState(null);
  /** Cowriter 预览 tab（VS Code 风格，对标 cocoderPreviewFileKey）：文档树单击临时打开的文档 id
   *  （null=无），标签斜体；同一时刻至多一个，再单击别的文档原位替换；双击 tab 标题 / 编辑内容 /
   *  非预览方式再开 → 转常驻。会话内状态不落库（doc_ids 照常持久化，刷新后该 tab 恢复为常驻）。 */
  const [cowriterPreviewDocId, setCowriterPreviewDocId] = useState(null);
  /** 对话级偏好：打开/切换 Cowriter 文档时是否自动在文档树中定位（展开路径+滚动）。默认 true=当前行为。 */
  const [cowriterAutoRevealInTree, setCowriterAutoRevealInTree] = useState(true);
  /** tab 右键「在文件树中定位」目标（{docId,nonce}|null）：inline 抽屉树与宽树外置目录列共用一份，
   *  nonce 递增确保同一文档重复定位也触发（对标 cocoderTreeReveal）。 */
  const [cowriterTreeReveal, setCowriterTreeReveal] = useState(null);
  const cowriterTreeRevealNonceRef = useRef(0);
  /** Coplanner 打开的项目（多项目 tab，对标 cowriterOpenDocIds）；与 cowriter 打开项完全隔离。
   *  为空时 CoplannerPane 展示项目选择器。activeProjectId 为当前 tab 选中项。 */
  const [coplannerOpenProjectIds, setCoplannerOpenProjectIds] = useState([]);
  const [coplannerActiveProjectId, setCoplannerActiveProjectId] = useState(null);
  /** Cobrowser（内建浏览器左栏）：该对话是否已开过浏览器工作区（无“打开项”概念，用布尔即可）。
   *  为 true 才进模式切换器/回退候选；标签隔离在主进程按 conversationId 分组（Phase 3）。 */
  const [cobrowserOpen, setCobrowserOpen] = useState(false);
  /** Purely local display-layer collapse when all CoBrowser tabs of this conversation are
   *  currently hosted in auxiliary windows (never mutates server cowriter_layout). */
  const [cobrowserLocallyCollapsedConvId, setCobrowserLocallyCollapsedConvId] = useState("");
  const cobrowserLocallyCollapsed = Boolean(panelId && cobrowserLocallyCollapsedConvId === String(panelId));
  const cobrowserLocallyCollapsedRef = useRef(cobrowserLocallyCollapsed);
  cobrowserLocallyCollapsedRef.current = cobrowserLocallyCollapsed;
  const cobrowserLocalCollapseReturnRef = useRef(null);
  /** Purely local display-layer collapse when ALL items of a collaborative editor mode
   *  (cowriter / coplanner / cocoder) in this conversation are hosted in auxiliary windows
   *  (matches CoBrowser's local collapse: NEVER mutates server cowriter_layout). */
  const [auxCollabLocallyCollapsed, setAuxCollabLocallyCollapsed] = useState({
    cowriter: false,
    coplanner: false,
    cocoder: false,
  });
  const auxCollabLocallyCollapsedRef = useRef(auxCollabLocallyCollapsed);
  auxCollabLocallyCollapsedRef.current = auxCollabLocallyCollapsed;
  /** 会话绑定的 FlowTask 项目回填：读 getConversation 的 flowtask_project_id，进入 coplanner 时自动选中。
   *  仅当尚未打开任何项目时才回填，避免覆盖用户手动打开/切换的多项目状态。
   *  注：这是「单项目」回退恢复（服务端 flowtask_project_id 仅存 active）。刷新后完整的多项目打开列表
   *  由 cowriter_layout（layout_mode=coplanner）的 hydrate 恢复，见 applyCowriterLayoutFromServerPayload
   *  的 coplanner 分支；hydrate 会用完整列表覆盖此处回填的单项。 */
  const captureConversationBoundProject = useCallback((conv) => {
    const raw = conv?.flowtask_project_id;
    const pid = raw != null && String(raw).trim() ? String(raw).trim() : null;
    if (!pid) return;
    setCoplannerOpenProjectIds((prev) => (prev.length === 0 ? [pid] : prev));
    setCoplannerActiveProjectId((prev) => (prev == null ? pid : prev));
  }, []);
  /** 与服务端 cowriter_layout_seq 对齐；SSE 仅当 seq 更大时应用。
   *  声明在这里（而不是贴着 applyCowriterLayoutFromServerPayload）是因为下面的
   *  patchLayoutTracked 要用它，而那个又要被更下面的一堆落库函数放进依赖数组。 */
  const cowriterLayoutSeqRef = useRef(0);
  /** 尚未拿到响应的本端布局写入笔数。见 patchLayoutTracked 的说明。 */
  const cowriterLayoutInFlightRef = useRef(0);
  const onConversationMetaUpdateRef = useRef(onConversationMetaUpdate);
  onConversationMetaUpdateRef.current = onConversationMetaUpdate;
  /**
   * **所有**本端布局落库的唯一出口：发请求 + 把服务端回的 seq 记进 cowriterLayoutSeqRef。
   *
   * 记 seq 这一步是这套跨端同步的关键闭环，之前漏了，于是「自己的回声被自己当成别端的新
   * 改动应用回来」：
   *   1. 切到文档 B → setActive(B) + POST（服务端记 seq=N+1，本端却没记下来，seqRef 还是 N）
   *   2. 立刻切到文档 C → setActive(C) + POST（seq=N+2）
   *   3. 第 1 步的 SSE 回声到了，带着 active_doc_id=B、seq=N+1。守卫判 N+1 > N → 放行
   *      → setActive(B) → **视图被拉回上一个 tab**
   * 记了 seq 之后，第 3 步变成 N+1 <= N+2 直接丢，而别端真正的新改动 seq 更大、照常应用。
   *
   * inFlight 计数补住剩下那个窗口：SSE 与 HTTP 是两条通道，回声可能比自己这次 POST 的响应
   * 先到（那一刻 seqRef 还没来得及前进）。所以只要本端还有没落地的写入，就不让服务端帧改
   * active_*（列表照常合并）—— 用户刚动过手，最后一次本地意图优先。
   *
   * ⚠️ 依赖数组必须保持为空、身份恒定：十几个落库函数在闭包里直接引用它而没把它列进各自的
   * 依赖数组（列了反而要在声明前求值）。一旦这里加了依赖，那些闭包就会捉到旧的一份。
   */
  const patchLayoutTracked = useCallback((body) => {
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    if (!api || typeof api.patchCowriterLayout !== "function") return Promise.resolve(null);
    cowriterLayoutInFlightRef.current += 1;
    return Promise.resolve(api.patchCowriterLayout(body))
      .then((res) => {
        const s = Math.floor(Number(res?.cowriter_layout_seq));
        if (Number.isFinite(s) && s > cowriterLayoutSeqRef.current) cowriterLayoutSeqRef.current = s;
        const cid = String(body?.conversation_id || "").trim();
        if (cid && res?.cowriter_layout && typeof res.cowriter_layout === "object") {
          onConversationMetaUpdateRef.current?.(cid, { cowriter_layout: res.cowriter_layout });
        }
        return res;
      })
      .catch((e) => {
        console.warn("[left-pane] patch cowriter_layout failed", e);
        return null;
      })
      .finally(() => {
        cowriterLayoutInFlightRef.current = Math.max(0, cowriterLayoutInFlightRef.current - 1);
      });
  }, []);

  /** Coplanner/Cocoder 多项目落库：复用 cowriter_layout 端点，写
   *  layout_mode + project_ids + active_project_id。刷新后由 applyCowriterLayoutFromServerPayload 的
   *  coplanner/cocoder 分支回填完整打开列表 + active（对标 cowriter 的 doc_ids/active_doc_id）。
   *  空列表 = 退回 default（对标 removeCowriterDoc 关最后一个）。落库失败仅告警，不回滚 UI。
   *
   *  【注意】服务端 cowriter_layout 端点是 **schema 白名单**，不是任意 JSON：payload 里
   *  白名单外的新字段会被静默丢弃（Desktop Core proxy 侧已实证全字段透传，丢在服务端）。
   *  给桶加对话级扩展状态**不要新增 JSON 字段**，走 open_files 字符串数组的哨兵条目通道：
   *  终端显示名 = `term:...||name`（cocoderTerminal.js），偏好 = `pref:<name>=<value>`
   *  （cocoder-ui-core/lib/cocoderLayoutPrefs.js，如 md 默认视图）。 */
  const persistLeftPaneMultiProject = useCallback(
    (mode, projectIds, activeProjectId) => {
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      if (!cid || !api || typeof api.patchCowriterLayout !== "function") return;
      const ids = [
        ...new Set(
          (Array.isArray(projectIds) ? projectIds : [])
            .map((x) => String(x || "").trim())
            .filter(Boolean),
        ),
      ];
      if (ids.length === 0) {
        void patchLayoutTracked({ conversation_id: cid, layout_mode: "default" });
        return;
      }
      const rawActive = String(activeProjectId || "").trim();
      const active = rawActive && ids.includes(rawActive) ? rawActive : ids[0];
      Promise.resolve(
        patchLayoutTracked({
          conversation_id: cid,
          layout_mode: mode,
          project_ids: ids,
          active_project_id: active,
        }),
      ).catch((e) => {
        console.warn("[left-pane] persist multi-project failed", e);
      });
    },
    [panelId],
  );
  /** Coplanner 落库当前 active 项目：写 flowtask_project_id（服务端反向索引 + captureConversationBoundProject
   *  的单项回退恢复用）。传 null/空 = 解绑。落库失败仅告警，不回滚 UI。多项目列表另由
   *  persistLeftPaneMultiProject 走 cowriter_layout 落库。 */
  const persistActiveCoplannerProject = useCallback(
    (pid) => {
      const next = pid != null && String(pid).trim() ? String(pid).trim() : null;
      const cid = String(panelId || "").trim();
      if (!cid || typeof coreApi?.setConversationFlowtaskProject !== "function") return;
      coreApi
        .setConversationFlowtaskProject({ conversation_id: cid, flowtask_project_id: next })
        .catch((e) => {
          console.warn("[coplanner] persist flowtask_project_id failed", e);
        });
    },
    [panelId, coreApi],
  );
  /** 打开/激活项目：已打开则直接激活，否则加入打开列表并激活；落库多项目列表 + active。
   *  项目 tab 切换也走这里（onSelectProject），故打开/切换共用同一落库路径。 */
  const openCoplannerProject = useCallback(
    (pid) => {
      const next = pid != null && String(pid).trim() ? String(pid).trim() : null;
      if (!next) return;
      setCoplannerOpenProjectIds((prev) => {
        const list = prev.includes(next) ? prev : [...prev, next];
        persistLeftPaneMultiProject("coplanner", list, next);
        return list;
      });
      setCoplannerActiveProjectId(next);
      persistActiveCoplannerProject(next);
    },
    [persistActiveCoplannerProject, persistLeftPaneMultiProject],
  );
  /** 项目侧栏「新建项目」弹窗：创建成功后自动打开新项目 + 广播 flowtask-projects-changed
   *  让侧栏（及其它订阅该事件的项目视图）重拉列表。 */
  const [coplannerCreateProjectOpen, setCoplannerCreateProjectOpen] = useState(false);
  const openCoplannerCreateProject = useCallback(() => setCoplannerCreateProjectOpen(true), []);
  const closeCoplannerCreateProject = useCallback(() => setCoplannerCreateProjectOpen(false), []);
  const handleCoplannerProjectCreated = useCallback(
    (proj) => {
      const pid = proj?.id != null ? String(proj.id) : "";
      if (!pid) return;
      window.dispatchEvent(new Event("flowtask-projects-changed"));
      openCoplannerProject(pid);
    },
    [openCoplannerProject],
  );
  /** Coplanner 聚焦请求：点任务工具卡标题（create/update/delete）→ 进 coplanner 模式 +
   *  打开对应项目（create 带 project_id；update/delete 无则聚焦当前活动项目）+ 下发聚焦请求。
   *  requestId 单调自增，供 CoplannerPane→ProjectGraphPanel 去重（同一任务可重复点）。 */
  const [coplannerFocusTask, setCoplannerFocusTask] = useState(null);
  const coplannerFocusTaskSeqRef = useRef(0);
  /** 聚焦结果 promise 登记表：taskId → { resolve, timer }。FlowChart 经 onFocusResult 回报命中/放弃，
   *  据此 resolve onFocusCoplannerTask 返回的 promise。失败提示由本组件在 coplanner 区底部飘 toast，
   *  卡片无需关心（仍 resolve 真实值，仅作 fire-and-forget 语义完整）。 */
  const coplannerFocusResolversRef = useRef(new Map());
  /** coplanner 区底部聚焦失败 toast（黑底白字，2s 自动消失） */
  const [coplannerFocusToast, setCoplannerFocusToast] = useState(null); // string | null
  const coplannerFocusToastTimerRef = useRef(null);
  useEffect(
    () => () => {
      if (coplannerFocusToastTimerRef.current) clearTimeout(coplannerFocusToastTimerRef.current);
    },
    [],
  );
  const handleCoplannerFocusResult = useCallback((taskId, success) => {
    const key = taskId != null ? String(taskId).trim() : "";
    // 聚焦失败（任务已删/被过滤）：coplanner 区底部飘 toast 提示，2s 自动消失。
    if (!success) {
      const shortId = key.length > 8 ? key.slice(0, 8) : key;
      setCoplannerFocusToast(`任务 ${shortId} 不存在或已被删除，无法聚焦`);
      if (coplannerFocusToastTimerRef.current) clearTimeout(coplannerFocusToastTimerRef.current);
      coplannerFocusToastTimerRef.current = setTimeout(() => setCoplannerFocusToast(null), 2000);
    }
    const entry = coplannerFocusResolversRef.current.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    coplannerFocusResolversRef.current.delete(key);
    entry.resolve(!!success);
  }, []);
  const onFocusCoplannerTask = useCallback(
    (taskId, projectId, { background = false } = {}) => {
      const tid = taskId != null ? String(taskId).trim() : "";
      if (!tid) return Promise.resolve(true); // 无 id 不算失败，别误弹 toast
      const pid = projectId != null ? String(projectId).trim() : "";
      // 项目页对话卡：任务图就在卡左边（宿主侧），聚焦请求整体转交宿主——不铺本面板的 coplanner 分栏
      // （disableLeftPane 下它也铺不开），失败提示同样由宿主在图上飘。
      if (typeof onHostFocusTask === "function") {
        return Promise.resolve(onHostFocusTask(tid, pid || null)).catch(() => true);
      }
      if (background) {
        if (chatLayoutModeRef.current === "default") setWorkspaceMinimized(true);
      } else {
        setWorkspaceMinimized(false);
      }
      setChatLayoutMode("coplanner");
      if (pid) openCoplannerProject(pid);
      coplannerFocusTaskSeqRef.current += 1;
      setCoplannerFocusTask({
        requestId: coplannerFocusTaskSeqRef.current,
        taskId: tid,
        projectId: pid || null,
      });
      // 返回 promise：命中→true、放弃→false。同 tid 若有旧登记先按“未知”了结（true，不误弹）。
      return new Promise((resolve) => {
        const map = coplannerFocusResolversRef.current;
        const prev = map.get(tid);
        if (prev) { clearTimeout(prev.timer); prev.resolve(true); }
        // 超时兜底：FlowChart 一直没回报（如中途切走）→ 按“未知”了结，不弹 toast，避免误报。
        const timer = setTimeout(() => {
          if (map.get(tid)?.resolve === resolve) map.delete(tid);
          resolve(true);
        }, 12000);
        map.set(tid, { resolve, timer });
      });
    },
    [openCoplannerProject, onHostFocusTask, setWorkspaceMinimized],
  );
  // ── Coplanner 任务卡「完成即自动聚焦」——对话级读/未读消费模型 ──
  const committedLatestTaskJump = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && Array.isArray(m.blocks)) {
        const req = latestTaskJump(m.blocks);
        if (req) return req;
      }
    }
    return null;
  }, [messages]);
  const liveLatestTaskJump = useMemo(
    () => latestTaskJump(currentAssistantBlocks),
    [currentAssistantBlocks],
  );
  useEffect(() => {
    if (!panelId) return;
    const latest = liveLatestTaskJump || committedLatestTaskJump;
    if (!latest || !latest.toolCallId) return;
    if (latest.toolCallId === readCoplannerFocusWatermark(panelId)) return;
    writeCoplannerFocusWatermark(panelId, latest.toolCallId);
    onFocusCoplannerTask(latest.taskId, latest.projectId, { background: true });
  }, [panelId, liveLatestTaskJump, committedLatestTaskJump, onFocusCoplannerTask]);
  /** Cocoder 多根工作区状态。cocoderOpenProjectIds 复用 coplanner 同款桶（cowriter_layout）：
   *  含一个 "cocoder" 哨兵（保持 mode 可见/可回）+ 若干根 id（`${deviceId}:${absPath}`）。 */
  const [cocoderOpenProjectIds, setCocoderOpenProjectIds] = useState([]);
  const [cocoderActiveProjectId, setCocoderActiveProjectId] = useState(null);
  /** 已打开文件列表（key = deviceId:absPath，与 root id 同构）+ 当前激活文件 key。并入 cocoder 桶持久化，
   *  刷新/重开会话恢复文件 tab。cocoderActiveFile（{deviceId,path}）由 activeFileKey 派生，供查看器/树高亮。 */
  const [cocoderOpenFileKeys, setCocoderOpenFileKeys] = useState([]);
  const [cocoderActiveFileKey, setCocoderActiveFileKey] = useState(null);
  /** 终端底部面板（VS Code 风格，与文件 tab 系统分开）：term key（term:{deviceId}:{termId}）列表 + 面板内激活项。
   *  持久化时并入 open_files（term: 前缀区分、服务端 schema 不变），hydrate 时拆回——重开会话终端 tab 恢复即 reattach。 */
  const [cocoderTermKeys, setCocoderTermKeys] = useState([]);
  const [cocoderActiveTermKey, setCocoderActiveTermKey] = useState(null);
  /** 终端显示名：裸 term key → 名字（创建时自动编号「终端 N」，列表里双击可改）。持久化时编码进
   *  落库 key（term:...||name，服务端桶白名单不认新字段，借 open_files 字符串通道），hydrate 拆回。 */
  const [cocoderTermNames, setCocoderTermNames] = useState({});
  /** 已确认「会话没了」的终端 key（进程退出 / attach_only 撞空）。tab 置灰，点击问是否新开。
   *  刻意**不持久化**：服务端 cocoder 桶是字段白名单重建，加字段会被静默丢弃；而且重启后
   *  attach_only 会在首次连接时把该标的重新标上，自愈，不需要存。
   *  **声明必须留在 cocoderTerminals memo（下方）之前** —— 那个 memo 在渲染期同步读它。 */
  const [cocoderExitedTermKeys, setCocoderExitedTermKeys] = useState([]);
  /** 瞬态：已结束终端的执行端目录诊断信息 { [key]: { cwdStatus, lastCwd, reason } }（绝不写入云端布局）。 */
  const [cocoderTermGoneInfo, setCocoderTermGoneInfo] = useState({});
  /** 本次会话里**亲手新建**过的 termId 集合 —— 只有它们才允许执行端 create（其余一律 attach_only）。
   *  从布局恢复出来的 tab 不在这里面：它们的 session 可能早没了，照旧 create 会给用户一个同 id 的
   *  空壳 shell（历史没了、cwd 回默认）。与 cwd map 同款：瞬态、不持久化。 */
  const cocoderTermCreatableRef = useRef(new Set());
  /** 瞬态：重新激活新 termId 时带给首连 term_open 的 { reopenFrom, requireCwd }。 */
  const cocoderTermReactivateRef = useRef({});
  /** 瞬态：等待执行端 term_ready 验证通过后再落库云端 layout 的激活映射：
   *  nextKey -> { oldKey, oldTermId, oldName, nextTermId }。
   *  未通过前绝不写入云端 layout；若 cwd_required 立即回滚回 oldKey；若另一端抢先激活并经 SSE 换掉 oldKey 则 kill 孤儿 shell。 */
  const cocoderTermPendingReactivateRef = useRef({});
  const persistCocoderLayoutRef = useRef(null);
  /** 会话已建立 → 收回这个 termId 的创建通行证；清除该已存活终端的旧 exited 标记；若是待验证的重新激活，此时才正式持久化到云端 layout。 */
  const forgetCocoderTerminalCreatable = useCallback((termId) => {
    const t = String(termId || "").trim();
    if (!t) return;
    cocoderTermCreatableRef.current.delete(t);
    delete cocoderTermReactivateRef.current[t];
    const establishedKeys = cocoderTermKeysRef.current.filter((k) => parseTerminalKey(k)?.termId === t);
    if (establishedKeys.length) {
      const estSet = new Set(establishedKeys);
      setCocoderExitedTermKeys((prev) => {
        const next = prev.filter((x) => !estSet.has(x));
        return next.length === prev.length ? prev : next;
      });
      setCocoderTermGoneInfo((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const ek of establishedKeys) {
          if (ek in next) {
            delete next[ek];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    const pendingEntries = Object.entries(cocoderTermPendingReactivateRef.current);
    for (const [pendingKey, meta] of pendingEntries) {
      if (meta?.nextTermId !== t) continue;
      delete cocoderTermPendingReactivateRef.current[pendingKey];
      if (cocoderTermKeysRef.current.includes(pendingKey)) {
        persistCocoderLayoutRef.current?.(
          cocoderOpenProjectIdsRef.current,
          cocoderActiveProjectIdRef.current,
          cocoderOpenFileKeysRef.current,
          cocoderActiveFileKeyRef.current,
        );
      } else {
        // 已被另一端 SSE 抢先替代或 tab 已关闭 → 及时销毁本端孤儿 shell
        killTerminalClient(t);
      }
    }
  }, []);
  const markCocoderTerminalExited = useCallback((key, info = null) => {
    const k = String(key || "").trim();
    // 忽略陈旧/已关闭/已被替换的终端事件，避免污染新 terminal 或残留已结束键。
    if (!k || !cocoderTermKeysRef.current.includes(k)) return;
    delete cocoderTermPendingReactivateRef.current[k];
    setCocoderExitedTermKeys((prev) => (prev.includes(k) ? prev : [...prev, k]));
    if (info && typeof info === "object") {
      setCocoderTermGoneInfo((prev) => ({
        ...prev,
        [k]: {
          cwdStatus: String(info.cwdStatus || ""),
          lastCwd: String(info.lastCwd || ""),
          reason: String(info.reason || ""),
        },
      }));
    }
  }, []);
  const handleCocoderTerminalCwdRequired = useCallback((key, info = null) => {
    const k = String(key || "").trim();
    if (!k) return null;
    const tid = parseTerminalKey(k)?.termId;
    if (tid) {
      cocoderTermCreatableRef.current.delete(tid);
      delete cocoderTermReactivateRef.current[tid];
      delete cocoderTermCwdRef.current[tid];
    }
    const pending = cocoderTermPendingReactivateRef.current[k];
    if (pending) {
      delete cocoderTermPendingReactivateRef.current[k];
      const oldKey = pending.oldKey;
      const curKeys = cocoderTermKeysRef.current;
      const nextKeys = curKeys.includes(k)
        ? curKeys.map((x) => (x === k ? oldKey : x))
        : curKeys;
      const { [k]: currentName, ...restNames } = cocoderTermNamesRef.current;
      const restoredName = currentName || pending.oldName || "";
      const nextNames = { ...restNames };
      if (restoredName) nextNames[oldKey] = restoredName;
      cocoderTermKeysRef.current = nextKeys;
      setCocoderTermKeys(nextKeys);
      cocoderTermNamesRef.current = nextNames;
      setCocoderTermNames(nextNames);
      if (cocoderActiveTermKeyRef.current === k) {
        cocoderActiveTermKeyRef.current = oldKey;
        setCocoderActiveTermKey(oldKey);
      }
      setCocoderExitedTermKeys((prev) => {
        const cleaned = prev.filter((x) => x !== k);
        return cleaned.includes(oldKey) ? cleaned : [...cleaned, oldKey];
      });
      setCocoderTermGoneInfo((prev) => {
        const next = { ...prev };
        delete next[k];
        next[oldKey] = {
          cwdStatus: String(info?.cwdStatus || "missing"),
          lastCwd: String(info?.lastCwd || ""),
          reason: "cwd_required",
        };
        return next;
      });
      const oldParsed = parseTerminalKey(oldKey);
      return {
        key: oldKey,
        deviceId: oldParsed?.deviceId || "",
        termId: pending.oldTermId || oldParsed?.termId || "",
        name: restoredName || "终端",
      };
    }
    setCocoderExitedTermKeys((prev) => (prev.includes(k) ? prev : [...prev, k]));
    setCocoderTermGoneInfo((prev) => ({
      ...prev,
      [k]: {
        cwdStatus: String(info?.cwdStatus || "missing"),
        lastCwd: String(info?.lastCwd || ""),
        reason: "cwd_required",
      },
    }));
    return null;
  }, []);
  const handleCocoderTerminalAlreadyReactivated = useCallback((key, info = null) => {
    const k = String(key || "").trim();
    const activeTermId = String(info?.activeTermId || "").trim();
    if (!k) return;
    const parsed = parseTerminalKey(k);
    const tid = parsed?.termId;
    if (tid) {
      cocoderTermCreatableRef.current.delete(tid);
      delete cocoderTermReactivateRef.current[tid];
      delete cocoderTermCwdRef.current[tid];
    }
    const pending = cocoderTermPendingReactivateRef.current[k];
    delete cocoderTermPendingReactivateRef.current[k];
    if (!parsed?.deviceId || !activeTermId) return;
    const winnerKey = terminalKeyFor(parsed.deviceId, activeTermId);
    const curKeys = cocoderTermKeysRef.current;
    // 若 SSE 尚未到达，将本端落选 pending key 原位换成胜出 winnerKey（attach_only，不重复落库）；
    // 若 SSE 已把 winnerKey 写进列表，则直接摘除落选 key 避免重复 tab。
    let nextKeys;
    if (curKeys.includes(winnerKey)) {
      nextKeys = curKeys.filter((x) => x !== k);
    } else if (curKeys.includes(k)) {
      nextKeys = curKeys.map((x) => (x === k ? winnerKey : x));
    } else {
      return;
    }
    const { [k]: currentName, ...restNames } = cocoderTermNamesRef.current;
    const nextNames = { ...restNames };
    const preservedName = nextNames[winnerKey] || currentName || pending?.oldName || "";
    if (preservedName) nextNames[winnerKey] = preservedName;
    cocoderTermKeysRef.current = nextKeys;
    setCocoderTermKeys(nextKeys);
    cocoderTermNamesRef.current = nextNames;
    setCocoderTermNames(nextNames);
    setCocoderExitedTermKeys((prev) => prev.filter((x) => x !== k && x !== winnerKey && x !== pending?.oldKey));
    setCocoderTermGoneInfo((prev) => {
      if (!(k in prev) && !(winnerKey in prev) && !(pending?.oldKey && pending.oldKey in prev)) return prev;
      const next = { ...prev };
      delete next[k];
      delete next[winnerKey];
      if (pending?.oldKey) delete next[pending.oldKey];
      return next;
    });
    if (cocoderActiveTermKeyRef.current === k) {
      cocoderActiveTermKeyRef.current = winnerKey;
      setCocoderActiveTermKey(winnerKey);
    }
  }, []);
  /** 预览 tab（VS Code 风格）：树中单击以临时方式打开的 tab 的 key（null=无），标签斜体。同一时刻至多一个，
   *  再单击别的文件原位替换；双击 tab 标题 / 编辑内容 / 双击树节点（不带 preview 再开）→ 转常驻（置 null）。 */
  const [cocoderPreviewFileKey, setCocoderPreviewFileKey] = useState(null);
  /** 路径**不在**已打开的根内时弹的目录选择框（网页 showDocument 与代码引用点击共用同一套 CocoderAddRootModal）：
   *  { source: "cobrowser"|"coderef", deviceId, dir, target:{ path, realPath, kind, selection, preview } }｜null。
   *  用户在框里决定加哪个目录为根（预填目标所在目录，可删掉末尾几段改开上级），或取消（不改变现状）。
   *  cobrowser 来源的结果经 cobrowserShowDocResolveRef 回给 CobrowserPane 再回执页面。 */
  const [cocoderWorkspacePick, setCocoderWorkspacePick] = useState(null);
  const cobrowserShowDocResolveRef = useRef(null);
  const cocoderRefPickNonceRef = useRef(0);
  /** 目录选择框里刚加了根、等这个根在 cocoderRoots 里落地后再打开的目标：{ token, source, rootId, deviceId, path, kind, selection, preview }。
   *  不能在 onAdd 里同步接着开：addCocoderRoot 与 openCocoderFile 各自整桶落库 project_ids，同一拍里后者读到的
   *  还是旧根列表，会把刚加的根从服务端冲掉。 */
  const [cocoderOpenAfterRoot, setCocoderOpenAfterRoot] = useState(null);
  const cocoderOpenAfterRootTokenRef = useRef(0);
  const cocoderOpenAfterRootTimerRef = useRef(null);
  /** 对话级偏好：打开文件时是否自动在文件树中定位（选中+滚动）。默认 true=当前行为。跟 openFiles/activeFileKey 同级、随会话生命周期。 */
  const [cocoderAutoSelectInTree, setCocoderAutoSelectInTree] = useState(true);
  /** 目录树展开集合（nodeKey 字符串列表，格式 deviceId\0absPath）：跟 openFiles/activeFile 同级随会话持久化。 */
  const [cocoderExpandedKeys, setCocoderExpandedKeys] = useState([]);
  const [cocoderAddOpen, setCocoderAddOpen] = useState(false);
  const topBarWidgets = useTopBarWidgets();
  // 弹窗打开期间主动认领 CoBrowser 原生视图遮挡，避免在浏览器模式下点聊天代码引用时原生 WebContentsView 盖住工作区选择弹窗。
  useBrowserOcclusionClaim(isActive && (cocoderAddOpen || !!cocoderWorkspacePick));
  // 在线执行端列表轮询下沉 cocoder-ui-core（state + 6s poll + 手动重试都在 hook 内）。
  // 宿主据 devices 派生 cocoderOfflineDeviceIds / cocoderDeviceLabels（见下）。
  // 当本对话有代码文件移入辅助窗口时也保持轮询活跃，避免主窗折叠/切换模式后停止上报设备状态。
  const [cocoderHasAuxHosted, setCocoderHasAuxHosted] = useState(false);
  const cocoderDevicesPollActive =
    chatLayoutMode === "cocoder" || cocoderAddOpen || !!cocoderWorkspacePick || cocoderHasAuxHosted;
  const {
    devices: cocoderDevices,
    devicesLoaded: cocoderDevicesLoaded,
    refresh: refreshCocoderDevices,
  } = useCocoderDeviceList({ session, active: cocoderDevicesPollActive });
  const cocoderPickModalDevices = useMemo(
    () =>
      cocoderWorkspacePick
        ? mergePickModalDevices(
            cocoderDevices,
            cocoderWorkspacePick.deviceId,
            conversationExecutorDeviceNames[cocoderWorkspacePick.deviceId],
          )
        : cocoderDevices,
    [cocoderDevices, cocoderWorkspacePick, conversationExecutorDeviceNames],
  );
  // Git Graph 不再是独立浮层 state：它现在是一条普通 tab（key = git:{deviceId}:{absPath}），
  // 与文件 tab 同住 cocoderOpenFileKeys、一起落库进 open_files（hydrate 按 git: 前缀识别）。
  // 「当前该显示哪个 git 视图」由 activeFileKey 是否 git key 派生（见 cocoderActiveGitTab）。
  /** Cocoder 保护模式（Safe Mode）：默认关。开启后停自动保存（手动 Cmd+S 仍可存）。随工作区持久化到 cocoder 桶。 */
  const [cocoderSafeMode, setCocoderSafeMode] = useState(false);
  /** md 文件打开时的默认视图（"edit"|"preview"）：对话级偏好，整个 cocoder 一份、不分文件（夹）。
   *  借 open_files 的 pref: 哨兵条目落 cowriter_layout 桶（服务端 schema 不认新字段，同终端名 ||name 通道），
   *  对话隔离随桶天然成立。默认 edit = 不落条目。 */
  const [cocoderMdDefaultView, setCocoderMdDefaultView] = useState("edit");
  /** 点击 agent 回复里的代码引用 → 打开 Cocoder 文件后要 reveal+高亮的目标（{nonce,fileKey,lineStart,lineEnd}|null）。 */
  const [cocoderRevealTarget, setCocoderRevealTarget] = useState(null);
  const cocoderRevealNonceRef = useRef(0);
  /** 代码引用跳转失败或提示 toast（黑底白字，底部飘出，约 3.2s 自动消失）。 */
  const [cocoderRefToast, setCocoderRefToast] = useState(null); // string | null
  const cocoderRefToastTimerRef = useRef(null);
  const showCocoderRefToast = useCallback((msg) => {
    const text = String(msg || "").trim();
    if (!text) return;
    setCocoderRefToast(text);
    if (cocoderRefToastTimerRef.current) clearTimeout(cocoderRefToastTimerRef.current);
    cocoderRefToastTimerRef.current = setTimeout(() => setCocoderRefToast(null), 3200);
  }, []);
  useEffect(
    () => () => {
      if (cocoderRefToastTimerRef.current) clearTimeout(cocoderRefToastTimerRef.current);
      if (cocoderOpenAfterRootTimerRef.current) clearTimeout(cocoderOpenAfterRootTimerRef.current);
      cocoderRefPickNonceRef.current += 1;
      if (cobrowserShowDocResolveRef.current) {
        try {
          cobrowserShowDocResolveRef.current({ success: false, reason: "declined" });
        } catch (_e) {}
        cobrowserShowDocResolveRef.current = null;
      }
    },
    [],
  );
  /** tab 右键「在文件树中定位」目标（{deviceId,path,nonce}|null）：inline 抽屉树与宽树外置列共用一份，
   *  nonce 递增确保同一文件重复定位也触发。state 提升到此，因两种布局下生效的树分属不同组件。 */
  const [cocoderTreeReveal, setCocoderTreeReveal] = useState(null);
  const cocoderTreeRevealNonceRef = useRef(0);
  /** 每个执行端的工作区根（local_* 相对路径起点）：deviceId → wsRoot。添加根时由弹窗带出登记；
   *  供 breadcrumb 省略工作区前缀。刷新后为空，由 CocoderPane 惰性 list 补齐。 */
  const [cocoderDeviceWorkspaceRoots, setCocoderDeviceWorkspaceRoots] = useState({});
  // 实时快照 ref：持久化 / 开关文件等回调里读当前 roots/active/files（setState 异步，闭包直读 state 会过期）。
  const cocoderActiveProjectIdRef = useRef(cocoderActiveProjectId);
  const cocoderOpenFileKeysRef = useRef(cocoderOpenFileKeys);
  const cocoderActiveFileKeyRef = useRef(cocoderActiveFileKey);
  const cocoderTermKeysRef = useRef(cocoderTermKeys);
  const cocoderActiveTermKeyRef = useRef(cocoderActiveTermKey);
  const cocoderTermNamesRef = useRef(cocoderTermNames);
  const cocoderPreviewFileKeyRef = useRef(cocoderPreviewFileKey);
  const cocoderSafeModeRef = useRef(cocoderSafeMode);
  const cocoderExpandedKeysRef = useRef(cocoderExpandedKeys);
  const cocoderMdDefaultViewRef = useRef(cocoderMdDefaultView);
  cocoderActiveProjectIdRef.current = cocoderActiveProjectId;
  cocoderOpenFileKeysRef.current = cocoderOpenFileKeys;
  cocoderActiveFileKeyRef.current = cocoderActiveFileKey;
  cocoderTermKeysRef.current = cocoderTermKeys;
  cocoderActiveTermKeyRef.current = cocoderActiveTermKey;
  cocoderTermNamesRef.current = cocoderTermNames;
  cocoderPreviewFileKeyRef.current = cocoderPreviewFileKey;
  cocoderSafeModeRef.current = cocoderSafeMode;
  cocoderExpandedKeysRef.current = cocoderExpandedKeys;
  cocoderMdDefaultViewRef.current = cocoderMdDefaultView;
  /** Cocoder 落库：把 roots + active root + 已打开文件 + active 文件一起写进 cocoder 桶（服务端整桶重建，
   *  故每次都要带全）。roots 空 = 退回 default（对标关最后一个 root）。 */
  const persistCocoderLayout = useCallback(
    (projectIds, activeProjectId, fileKeys, activeFileKey) => {
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      if (!cid || !api || typeof api.patchCowriterLayout !== "function") return;
      const ids = [
        ...new Set((Array.isArray(projectIds) ? projectIds : []).map((x) => String(x || "").trim()).filter(Boolean)),
      ];
      if (ids.length === 0) {
        void patchLayoutTracked({ conversation_id: cid, layout_mode: "default" });
        return;
      }
      const rawActive = String(activeProjectId || "").trim();
      const active = rawActive && ids.includes(rawActive) ? rawActive : ids[0];
      const files = [
        ...new Set((Array.isArray(fileKeys) ? fileKeys : []).map((x) => String(x || "").trim()).filter(Boolean)),
      ];
      const af = String(activeFileKey || "").trim();
      const activeFile = af && files.includes(af) ? af : files[0] || null;
      const pv = String(cocoderPreviewFileKeyRef.current || "").trim();
      // 终端面板激活项：落库裸 key（不带 ||name 后缀，hydrate 侧拆完名字后比对的也是裸 key）。
      // 未通过 term_ready 验证的 pending 激活项在序列化时映射回 oldKey，避免未生效的 termId 泄漏到云端 layout。
      const pendingMap = cocoderTermPendingReactivateRef.current;
      const persistedTermKeys = cocoderTermKeysRef.current.map((k) => pendingMap[k]?.oldKey || k);
      const atRaw = String(cocoderActiveTermKeyRef.current || "").trim();
      const atMapped = (atRaw && pendingMap[atRaw]?.oldKey) || atRaw;
      const activeTerm = atMapped && persistedTermKeys.includes(atMapped) ? atMapped : null;
      Promise.resolve(
        patchLayoutTracked({
          conversation_id: cid,
          layout_mode: "cocoder",
          project_ids: ids,
          active_project_id: active,
          // 终端面板的 term key 追加进 open_files 一起落库（term: 前缀区分、服务端 schema 不变），
          // hydrate 侧按前缀拆回文件 tab / 终端面板两份 state。active/preview 只在真文件里取。
          // 终端显示名编码进落库 key（term:...||name），内存 key 保持裸格式。
          open_files: [
            ...files,
            ...cocoderTermKeysRef.current.map((k) => {
              const p = pendingMap[k];
              const persistedKey = p?.oldKey || k;
              const persistedName = cocoderTermNamesRef.current[k] || p?.oldName;
              return terminalKeyWithName(persistedKey, persistedName);
            }),
            // 对话级偏好走 pref: 哨兵条目（默认 edit 不落，见 cocoderLayoutPrefs.js）
            ...(cocoderMdDefaultViewRef.current === "preview" ? [cocoderPrefKey("md_default_view", "preview")] : []),
          ],
          active_file: activeFile,
          active_term: activeTerm,
          preview_file: pv && files.includes(pv) ? pv : null,
          safe_mode: cocoderSafeModeRef.current,
          expanded_keys: [...cocoderExpandedKeysRef.current],
        }),
      ).catch((e) => console.warn("[cocoder] persist layout failed", e));
    },
    [panelId],
  );
  persistCocoderLayoutRef.current = persistCocoderLayout;
  /** md 默认视图偏好变更（来自任一 md 文件工具栏的预览切换）：同值短路，否则同步 ref + 落库。 */
  const handleCocoderMdViewModeChange = useCallback(
    (mode) => {
      const next = mode === "preview" ? "preview" : "edit";
      if (cocoderMdDefaultViewRef.current === next) return;
      cocoderMdDefaultViewRef.current = next;
      setCocoderMdDefaultView(next);
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        cocoderActiveFileKeyRef.current,
      );
    },
    [persistCocoderLayout],
  );
  /** 切换 Cocoder 保护模式：翻转 + 立刻同步 ref（供 persist 读新值）+ 落库到 cocoder 桶。 */
  const toggleCocoderSafeMode = useCallback(() => {
    const next = !cocoderSafeModeRef.current;
    cocoderSafeModeRef.current = next;
    setCocoderSafeMode(next);
    persistCocoderLayout(
      cocoderOpenProjectIdsRef.current,
      cocoderActiveProjectIdRef.current,
      cocoderOpenFileKeysRef.current,
      cocoderActiveFileKeyRef.current,
    );
  }, [persistCocoderLayout]);
  /** 目录树展开集合变化（来自 CocoderFileTree 的 toggle/expand/自动展开/拖拽落点）：内容有变才更新 ref+state 并落库。
   *  受控回灌（persist→hydrate→prop→树内 sync）会再触发一次同值回调，靠内容比对短路，避免落库/setState 抖动。 */
  const handleCocoderExpandedChange = useCallback((keys) => {
    const list = Array.from(new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string" && k)));
    const prevSet = new Set(cocoderExpandedKeysRef.current);
    if (prevSet.size === list.length && list.every((k) => prevSet.has(k))) return; // 无变化：短路
    cocoderExpandedKeysRef.current = list;
    setCocoderExpandedKeys(list);
    persistCocoderLayout(
      cocoderOpenProjectIdsRef.current,
      cocoderActiveProjectIdRef.current,
      cocoderOpenFileKeysRef.current,
      cocoderActiveFileKeyRef.current,
    );
  }, [persistCocoderLayout]);
  /** roots：从桶里非哨兵、含冒号的 id 派生（id → {id,deviceId,path,label}）。 */
  const cocoderRoots = useMemo(
    () => cocoderOpenProjectIds.filter((id) => id !== "cocoder" && String(id).includes(":")).map(rootFromId),
    [cocoderOpenProjectIds],
  );
  // 实时快照：openCocoderRef 校验「引用路径是否在工作区内」时读当前根（不进 useCallback 依赖，闭包不过期）。
  const cocoderRootsRef = useRef(cocoderRoots);
  cocoderRootsRef.current = cocoderRoots;
  /** 当前激活文件 { deviceId, path } | null：由 activeFileKey 派生（key 与 root id 同构，parseRootId 可拆）。
   *  active tab 是 git 窗口时返回 null——文件查看器让位给 git 视图（叠层覆盖 body）。 */
  const cocoderActiveFile = useMemo(
    () =>
      cocoderActiveFileKey && !isGitTabKey(cocoderActiveFileKey) && !isLensTabKey(cocoderActiveFileKey) && !performanceTabDevice(cocoderActiveFileKey)
        ? parseRootId(cocoderActiveFileKey)
        : null,
    [cocoderActiveFileKey],
  );
  /** 当前激活的 git tab { deviceId, path } | null：active tab 是 git key 时派生，驱动 CocoderPane 里的 git 视图。 */
  const cocoderActiveGitTab = useMemo(
    () => (cocoderActiveFileKey && isGitTabKey(cocoderActiveFileKey) ? parseGitTabKey(cocoderActiveFileKey) : null),
    [cocoderActiveFileKey],
  );
  /** 当前激活的磁盘透镜 tab { deviceId, path } | null：同 cocoderActiveGitTab 套路，驱动 CocoderPane 的
   *  磁盘透镜(treemap)视图 + pane 宽度桶判定（走同一个 leftPaneWidthBucket）。 */
  const cocoderActiveLensTab = useMemo(
    () => (cocoderActiveFileKey && isLensTabKey(cocoderActiveFileKey) ? parseLensTabKey(cocoderActiveFileKey) : null),
    [cocoderActiveFileKey],
  );
  /** 已打开 tab 数据（供 CocoderPane 渲染）：文件 → { key, kind:"file", deviceId, path, name(basename) }；
   *  git 窗口 → { key, kind:"git", deviceId, path, name(仓库目录名) }。 */
  const cocoderOpenFiles = useMemo(
    () =>
      cocoderOpenFileKeys
        .filter((k) => String(k).includes(":"))
        .map((k) => {
          const performanceDevice = performanceTabDevice(k);
          if (performanceDevice) return { key: k, kind: "performance", deviceId: performanceDevice, path: "", name: "性能监控" };
          if (isGitTabKey(k)) {
            const g = parseGitTabKey(k) || { deviceId: "", path: "" };
            return { key: k, kind: "git", deviceId: g.deviceId, path: g.path, name: pathBasename(g.path) || g.path || "Git" };
          }
          if (isLensTabKey(k)) {
            const l = parseLensTabKey(k) || { deviceId: "", path: "" };
            return { key: k, kind: "lens", deviceId: l.deviceId, path: l.path, name: pathBasename(l.path) || l.path || "磁盘透镜" };
          }
          const { deviceId, path } = parseRootId(k);
          return { key: k, kind: "file", deviceId, path, name: pathBasename(path) || path };
        }),
    [cocoderOpenFileKeys],
  );
  // Hoisted here so `effectiveCocoderActiveFileKey` / `effectiveCocoderActiveGitTab` /
  // `effectiveCocoderActiveLensTab` drive BOTH width-bucket selection AND `CocoderPane` view props
  // when an active code file moves to an aux window and main falls back to a Git Graph / Disk Lens tab.
  const [auxPlacements, setAuxPlacements] = useState({});
  const visibleCocoderOpenFiles = useMemo(
    () =>
      filterMainVisibleItemsByKind({
        items: cocoderOpenFiles,
        kind: "cocoder",
        getItemId: (f) => (f?.kind === "file" ? String(f.key || "") : ""),
        placements: auxPlacements,
        ownerConversationId: panelId,
      }).visible,
    [cocoderOpenFiles, auxPlacements, panelId],
  );
  const effectiveCocoderActiveFileKey = useMemo(() => {
    if (cocoderActiveFileKey && visibleCocoderOpenFiles.some((f) => f.key === cocoderActiveFileKey)) {
      return cocoderActiveFileKey;
    }
    return visibleCocoderOpenFiles[0]?.key || null;
  }, [cocoderActiveFileKey, visibleCocoderOpenFiles]);
  const effectiveCocoderActiveFile = useMemo(() => {
    if (!effectiveCocoderActiveFileKey) return null;
    const f = visibleCocoderOpenFiles.find((x) => x.key === effectiveCocoderActiveFileKey);
    return f && f.kind === "file" ? { deviceId: f.deviceId, path: f.path } : null;
  }, [effectiveCocoderActiveFileKey, visibleCocoderOpenFiles]);
  const effectiveCocoderActiveGitTab = useMemo(
    () =>
      effectiveCocoderActiveFileKey && isGitTabKey(effectiveCocoderActiveFileKey)
        ? parseGitTabKey(effectiveCocoderActiveFileKey)
        : null,
    [effectiveCocoderActiveFileKey],
  );
  const effectiveCocoderActiveLensTab = useMemo(
    () =>
      effectiveCocoderActiveFileKey && isLensTabKey(effectiveCocoderActiveFileKey)
        ? parseLensTabKey(effectiveCocoderActiveFileKey)
        : null,
    [effectiveCocoderActiveFileKey],
  );
  /** 终端面板 tab 数据（供 CocoderPane 底部面板渲染）：{ key, deviceId, termId, name }。
   *  名称优先取 cocoderTermNames（创建时分配 / 用户改名，随 key 持久化）；旧数据无名字时按位置编号兜底。 */
  const cocoderTerminals = useMemo(
    () =>
      cocoderTermKeys.map((k, i) => {
        const t = parseTerminalKey(k);
        const gone = cocoderTermGoneInfo[k];
        return {
          key: k,
          deviceId: t?.deviceId || "",
          termId: t?.termId || "",
          name: cocoderTermNames[k] || (i > 0 ? `终端 ${i + 1}` : "终端"),
          // 会话已经没了（进程退出 / attach_only 撞空 / Core 重启对账）：tab 置灰，点它触发重新激活。
          exited: cocoderExitedTermKeys.includes(k),
          cwdStatus: gone?.cwdStatus || "",
          lastCwd: gone?.lastCwd || "",
        };
      }),
    [cocoderTermKeys, cocoderTermNames, cocoderExitedTermKeys, cocoderTermGoneInfo],
  );
  const cocoderDeviceLabels = useMemo(() => {
    const m = {};
    for (const d of cocoderDevices) m[d.deviceId] = d.name;
    return m;
  }, [cocoderDevices]);
  /** 离线执行端集合（Set<deviceId>）：根 / 打开文件 / 终端引用到的执行端里，列表明确 online:false、
   *  或首拉已回却查无此设备的，判离线。首拉未回（!loaded）一律当在线，避免首帧误置灰闪一下。 */
  const cocoderOfflineDeviceIds = useMemo(() => {
    const set = new Set();
    if (!cocoderDevicesLoaded) return set;
    const online = new Map();
    for (const d of cocoderDevices) online.set(d.deviceId, d.online !== false);
    const consider = (deviceId) => {
      if (!deviceId) return;
      if (online.has(deviceId)) { if (!online.get(deviceId)) set.add(deviceId); }
      else set.add(deviceId); // 已加载列表里查无此设备 → 视为离线（执行端下线后从列表消失的情形）
    };
    for (const r of cocoderRoots) consider(r.deviceId);
    for (const f of cocoderOpenFiles) consider(f.deviceId);
    for (const t of cocoderTerminals) consider(t.deviceId);
    return set;
  }, [cocoderDevicesLoaded, cocoderDevices, cocoderRoots, cocoderOpenFiles, cocoderTerminals]);
  const addCocoderRoot = useCallback(
    (deviceId, path, workspaceRoot, { activate = true } = {}) => {
      const id = rootIdFor(deviceId, path);
      if (!deviceId || !path || !id.includes(":")) return;
      const wr = String(workspaceRoot || "").trim();
      if (wr) setCocoderDeviceWorkspaceRoots((m) => (m[deviceId] === wr ? m : { ...m, [deviceId]: wr }));
      setCocoderOpenProjectIds((prev) => {
        const list = prev.includes(id) ? prev : [...prev, id];
        persistCocoderLayout(list, id, cocoderOpenFileKeysRef.current, cocoderActiveFileKeyRef.current);
        return list;
      });
      setCocoderActiveProjectId(id);
      setCocoderAddOpen(false);
      if (activate) {
        setWorkspaceMinimized(false);
        setChatLayoutMode("cocoder");
      }
    },
    [persistCocoderLayout, setWorkspaceMinimized],
  );
  /** CocoderPane 惰性 list 补齐某执行端工作区根后登记回中心 map（刷新/旧根无 wsRoot 时）。 */
  const registerCocoderWorkspaceRoot = useCallback((deviceId, wsRoot) => {
    const d = String(deviceId || "").trim();
    const w = String(wsRoot || "").trim();
    if (!d || !w) return;
    setCocoderDeviceWorkspaceRoots((m) => (m[d] === w ? m : { ...m, [d]: w }));
  }, []);
  // removeCocoderRoot 定义在 closeCocoderMode 之后（移除最后一个根需退出 cocoder，依赖后者）。
  /** 三个 mode 「打开项数量」的实时快照 ref：退出某 mode 时，pickFallbackLayoutMode 靠这些读到
   *  其它 mode 是否还有活着的打开项（setState 异步，闭包直读 state 会拿到过期值）。 */
  const cowriterOpenDocIdsRef = useRef(cowriterOpenDocIds);
  const coplannerOpenProjectIdsRef = useRef(coplannerOpenProjectIds);
  const cocoderOpenProjectIdsRef = useRef(cocoderOpenProjectIds);
  const cobrowserOpenRef = useRef(cobrowserOpen);
  cowriterOpenDocIdsRef.current = cowriterOpenDocIds;
  coplannerOpenProjectIdsRef.current = coplannerOpenProjectIds;
  cocoderOpenProjectIdsRef.current = cocoderOpenProjectIds;
  cobrowserOpenRef.current = cobrowserOpen;
  /** ⌘⇧←→ 工作区导航要读的另外两份快照：当前可见 mode、coplanner 的 active。
   *  监听器挂在 window 上、只在按键那一刻读，走 ref 才不会拿到过期闭包。 */
  const chatLayoutModeRef = useRef(chatLayoutMode);
  const coplannerActiveProjectIdRef = useRef(coplannerActiveProjectId);
  const beforeCobrowserModeRef = useRef("default");
  if (chatLayoutMode === "cobrowser" && chatLayoutModeRef.current !== "cobrowser") {
    beforeCobrowserModeRef.current = chatLayoutModeRef.current;
  }
  chatLayoutModeRef.current = chatLayoutMode;
  coplannerActiveProjectIdRef.current = coplannerActiveProjectId;

  /** Agent 终端补同步：把「本对话里 agent 还开着、但布局里没有」的终端接回终端面板。
   *
   *  为什么需要：终端 tab 的可见性来自布局桶，而布局桶是**创建时刻的快照**。两条会漏：
   *  ① 关掉工作区会把整个 cocoder 子桶清掉（closeCocoderMode 只 detach 不 kill），PTY 还在
   *     执行端上活着、agent 还在用它，用户却再也看不到，重开工作区也回不来；
   *  ② agent 在用户没开工作区时建的终端从一开始就没投影（服务端在 project_ids 为空时跳过，
   *     因为客户端无 root 时会丢掉整个 open_files）。
   *
   *  **只在两个事件上拉，刻意不做定时轮询**：进 cocoder（含切回本对话时恢复出的就是 cocoder，
   *  靠 isActive 触发）、以及根数量 0→1（补 ② 那段"无 root 窗口期"）。此后 agent 再建终端由
   *  创建时刻的投影 + SSE 立刻可见，轮询补不到任何新东西，却要给每台执行端加一轮
   *  local_terminal_list 往返（不同于隔壁那个 6s 设备轮询——那个只读服务端 Redis，不碰执行端）。
   *
   *  **只增不减**：绝不动用户已有的 tab；死掉的条目由服务端在查询时摘自己的索引，这里不管。 */
  const hasCocoderRoots = cocoderRoots.length > 0;
  useEffect(() => {
    if (!isActive || chatLayoutMode !== "cocoder" || !hasCocoderRoots || !session) return undefined;
    const cid = String(panelId || "").trim();
    if (!cid) return undefined;
    const ctrl = new AbortController();
    // effect 重跑 / 卸载即作废：切走对话、退出 cocoder 都会走到 cleanup，
    // 在途结果一律丢弃，绝不写进已经换了主人的状态里。
    let cancelled = false;
    void (async () => {
      let list = [];
      try {
        list = await cocoderListAgentTerminals({ session, conversationId: cid, signal: ctrl.signal });
      } catch {
        return; // 补偿性同步：失败静默，等下次触发再补，不弹错打断用户
      }
      if (cancelled || !list.length) return;
      const merged = mergeAgentTerminals(cocoderTermKeysRef.current, cocoderTermNamesRef.current, list);
      if (!merged.fresh.length) return;
      // 同步写 ref：紧随其后的 persistCocoderLayout 内部读的是 ref，等渲染刷新会拿到旧值。
      cocoderTermKeysRef.current = merged.keys;
      setCocoderTermKeys(merged.keys);
      cocoderTermNamesRef.current = merged.names;
      setCocoderTermNames(merged.names);
      // 仅在终端面板原本没有激活项时才指过去：已有激活项说明用户正看着某个终端，不抢。
      if (!cocoderActiveTermKeyRef.current) {
        cocoderActiveTermKeyRef.current = merged.fresh[0];
        setCocoderActiveTermKey(merged.fresh[0]);
      }
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        cocoderActiveFileKeyRef.current,
      );
    })();
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [isActive, chatLayoutMode, hasCocoderRoots, session, panelId, persistCocoderLayout]);

  // Cowriter active/preview 快照 ref：重排/预览打开等回调里读当前值（setState 异步，闭包直读会过期）。
  const cowriterActiveDocIdRef = useRef(cowriterActiveDocId);
  const cowriterPreviewDocIdRef = useRef(cowriterPreviewDocId);
  cowriterActiveDocIdRef.current = cowriterActiveDocId;
  cowriterPreviewDocIdRef.current = cowriterPreviewDocId;
  /** 关掉某 mode 后挑一个「兜底可见」的左区 mode：按 sidebar switcher 的优先级
   *  cowriter > coplanner > cocoder 依次看哪个还有打开项，全空才回 default。
   *  excludeMode = 正在退出的 mode（其打开项即将清空/已空，直接跳过不参与竞选）。 */
  const pickFallbackLayoutMode = useCallback((excludeMode) => {
    const collapsed = auxCollabLocallyCollapsedRef.current;
    if (excludeMode !== "cowriter" && cowriterOpenDocIdsRef.current.length > 0 && !collapsed.cowriter) return "cowriter";
    if (excludeMode !== "coplanner" && coplannerOpenProjectIdsRef.current.length > 0 && !collapsed.coplanner) return "coplanner";
    if (excludeMode !== "cocoder" && cocoderOpenProjectIdsRef.current.length > 0 && !collapsed.cocoder) return "cocoder";
    if (excludeMode !== "cobrowser" && cobrowserOpenRef.current && !cobrowserLocallyCollapsedRef.current) return "cobrowser";
    return "default";
  }, []);
  /** 模式切换器只显示「当前有打开项」的 mode：关掉某 mode 的最后一项后它从切换器消失，
   *  从未打开过的 mode（如占位的 cocoder）也不出现。空数组时切换器整块不渲染。 */
  const activeLeftPaneModes = useMemo(() => {
    const modes = [];
    if (cowriterOpenDocIds.length > 0 && !auxCollabLocallyCollapsed.cowriter) modes.push("cowriter");
    if (coplannerOpenProjectIds.length > 0 && !auxCollabLocallyCollapsed.coplanner) modes.push("coplanner");
    if (cocoderOpenProjectIds.length > 0 && !auxCollabLocallyCollapsed.cocoder) modes.push("cocoder");
    if (cobrowserOpen && !cobrowserLocallyCollapsed) modes.push("cobrowser");
    return modes;
  }, [
    cowriterOpenDocIds.length,
    coplannerOpenProjectIds.length,
    cocoderOpenProjectIds.length,
    cobrowserOpen,
    cobrowserLocallyCollapsed,
    auxCollabLocallyCollapsed.cowriter,
    auxCollabLocallyCollapsed.coplanner,
    auxCollabLocallyCollapsed.cocoder,
  ]);
  /** ⌘⇧←→ 的扁平列表只收「当前有打开项」的 mode，与切换器胶囊显示的那几格严格一致：
   *  眼睛看不到的模式就不该按得进去。当集合用，顺序以 WORKSPACE_FLAT_MODES 为准。 */
  const activeLeftPaneModesRef = useRef(activeLeftPaneModes);
  activeLeftPaneModesRef.current = activeLeftPaneModes;
  /** 当前活跃 Cowriter 文档类型（document/paper/flowbase），决定 pane 宽度方案；flowbase 用更宽的 cap */
  const [cowriterDocKind, setCowriterDocKind] = useState("");
  /** 论文双语阅读态：左右两栏并排，需放宽文档区宽度（由 CowriterDocPane 上抛） */
  const [cowriterDocWide, setCowriterDocWide] = useState(false);
  /** doc_create_from_md 流式阶段：本地草稿正文与 tab 标题 */
  const [cowriterDraftMarkdownByDocId, setCowriterDraftMarkdownByDocId] = useState({});
  const [cowriterDraftTabTitleByDocId, setCowriterDraftTabTitleByDocId] = useState({});
  const createDocFromMdSettledRef = useRef(new Set());
  /** 已对某次 doc_delete 工具结果处理过 CoWriter 关页，避免重复 patch */
  const deleteDocCowriterSettledRef = useRef(new Set());
  /** 工具卡打开文档时携带锚点，供 RichEditor 滚动并短暂高亮 */
  const [cowriterFocusAnchor, setCowriterFocusAnchor] = useState(null);
  /** 打开锚点后切换到内嵌 subdoc tab（仅 paper 等由 CowriterDocPane 消费） */
  const [cowriterPendingSubdocTab, setCowriterPendingSubdocTab] = useState(null);
  const cowriterFocusAnchorSeqRef = useRef(0);
  // cowriterLayoutSeqRef / cowriterLayoutInFlightRef 见上方 patchLayoutTracked 处的声明。
  /** 非 hydrate 的 SSE 布局异步应用：丢弃过期的 in-flight 解析结果 */
  const cowriterLayoutApplyGenRef = useRef(0);
  const [cowriterChromeTextPreset, setCowriterChromeTextPreset] = useState(() => readCowriterChromeTextPreset());
  const [cowriterPaneWidth, setCowriterPaneWidth] = useState(() => {
    const preset = readCowriterChromeTextPreset();
    const stored = readCowriterDocPaneWidthFromStorage();
    if (stored != null) {
      return clampCowriterPaneWidthPx(stored, undefined, preset);
    }
    return clampCowriterPaneWidthPx(defaultCowriterPaneWidthPx(preset), undefined, preset);
  });
  /** flowbase 文档区宽度：与普通文档宽度分离，默认铺到宽版上限，可独立拖拽/记忆 */
  const [cowriterFlowbasePaneWidth, setCowriterFlowbasePaneWidth] = useState(() => {
    const preset = readCowriterChromeTextPreset();
    const stored = readCowriterFlowbasePaneWidthFromStorage();
    if (stored != null) {
      return clampCowriterPaneWidthPx(stored, undefined, preset, "flowbase");
    }
    return clampCowriterPaneWidthPx(defaultCowriterFlowbasePaneWidthPx(preset), undefined, preset, "flowbase");
  });
  const cowriterFlowbasePaneWidthRef = useRef(cowriterFlowbasePaneWidth);
  /** extra wide（浏览器独占）分栏宽度：与 flowbase 宽版分开记忆，默认再宽一档，可独立拖拽 */
  const [cowriterXwidePaneWidth, setCowriterXwidePaneWidth] = useState(() => {
    const preset = readCowriterChromeTextPreset();
    const stored = readCowriterXwidePaneWidthFromStorage();
    if (stored != null) {
      return clampCowriterPaneWidthPx(stored, undefined, preset, "xwide");
    }
    return clampCowriterPaneWidthPx(defaultCowriterXwidePaneWidthPx(preset), undefined, preset, "xwide");
  });
  const cowriterXwidePaneWidthRef = useRef(cowriterXwidePaneWidth);
  const [cowriterPaneResizing, setCowriterPaneResizing] = useState(false);
  const cowriterPaneResizingRef = useRef(false);
  const cowriterPaneResizeStartX = useRef(0);
  const cowriterPaneResizeStartWidth = useRef(0);
  /** 本次拖拽写哪个桶（"xwide" | "flowbase" | ""；拖拽开始时定格，避免拖拽中 docKind 变化影响） */
  const cowriterResizeTargetBucketRef = useRef("");
  const cowriterPaneWidthRef = useRef(cowriterPaneWidth);
  /** `.chat-body` 行宽（文档壳 + 聊天列），用于文档有效宽度与拖拽钳制 */
  const chatBodyRef = useRef(null);
  const chatBodyMainRef = useRef(null);
  const [chatBodyMainWidthPx, setChatBodyMainWidthPx] = useState(0);
  const chatBodyMainWidthRef = useRef(0);
  const [chatBodyRowWidthPx, setChatBodyRowWidthPx] = useState(0);
  const chatBodyRowWidthRef = useRef(0);
  /** 不缓存拖拽宽度：每次从「非 CoWriter」进入 CoWriter 时用当前默认公式 */
  const cowriterWasVisibleRef = useRef(false);
  /** true：已读过本地持久化宽度，或本次会话用户拖过文档区分隔条；为 false 时行宽变化按默认比例重算 */
  const cowriterPanePinnedRef = useRef(readCowriterDocPaneWidthFromStorage() != null);
  /** 供异步 IPC / resize 回调判断当前是否仍处于 CoWriter（避免闭包过期） */
  const cowriterLayoutSyncRef = useRef(false);
  /** 稳定行宽（200ms 无变化才commit）：仅 cowriterWideTreeActive 用，避免侧边栏动画期间目录闪烁 */
  const [cowriterStableRowWidthPx, setCowriterStableRowWidthPx] = useState(0);
  const cowriterStableTimerRef = useRef(null);
  /**
   * 抽屉开/合的动画窗口进行中：true 时 .chat-body / .chat-body-main 的 RO 只刷新 ref，
   * 不逐帧 setState。push-overflow 后 .chat-body 宽已不随抽屉变化，此窗口只兜住二级布局
   * 扰动（如 group padding 变化牵动 .chat-body-main）在 inner 0.18s 滑入期间的 RO 抖动。
   */
  const convSidebarAnimatingRef = useRef(false);
  const convSidebarAnimTimerRef = useRef(null);
  /** 上一帧 convSidebarOpenWidthPx，用于检测「开/合切换」边沿（首挂载/无变化不进入动画窗口） */
  const prevConvSidebarOpenWidthRef = useRef(convSidebarOpenWidthPx);

  const [cowriterChatContentUserPx, setCowriterChatContentUserPx] = useState(() => {
    const s = readCowriterChatContentMaxWidthFromStorage();
    if (s != null) {
      return clampCowriterChatContentMaxWidthPx(s, 0, COWRITER_DESKTOP_CHAT_INLINE_PAD_PX);
    }
    return COWRITER_CHAT_CONTENT_MAX_DEFAULT_PX;
  });
  const [cowriterChatContentResizing, setCowriterChatContentResizing] = useState(false);
  const cowriterChatContentResizingRef = useRef(false);
  const cowriterChatResizeStartX = useRef(0);
  const cowriterChatResizeStartUserPx = useRef(0);
  const cowriterChatContentUserPxRef = useRef(cowriterChatContentUserPx);

  const [savedCowriterExternalTreeWidth, setSavedCowriterExternalTreeWidth] = useState(() => {
    try {
      return parseSavedExternalTreeWidthPx(lsGet(LS_KEYS.cowriterExternalTreeWidth, null));
    } catch {
      return null;
    }
  });
  const [cowriterExternalTreeResizing, setCowriterExternalTreeResizing] = useState(false);
  const cowriterExternalTreeResizingRef = useRef(false);
  const cowriterExternalTreeResizeStartX = useRef(0);
  const cowriterExternalTreeResizeStartWidth = useRef(0);
  const cowriterExternalTreeResizeSavedWidthRef = useRef(savedCowriterExternalTreeWidth);
  const cowriterExternalTreeResizeMinWidthRef = useRef(COWRITER_EXTERNAL_TREE_MIN_WIDTH_PX);
  const cowriterExternalTreeResizeMaxWidthRef = useRef(COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX);
  const cowriterExternalTreeResizeMovedRef = useRef(false);
  const cowriterWideTreeDragLockRef = useRef(null);
  const cowriterWideTreeActiveRef = useRef(false);
  const savedCowriterExternalTreeWidthRef = useRef(savedCowriterExternalTreeWidth);
  const cowriterExternalTreeWidthRef = useRef(
    resolveExternalTreeWidthPx({
      savedWidthPx: savedCowriterExternalTreeWidth,
      chatLayoutMode,
    }),
  );

  useEffect(() => {
    savedCowriterExternalTreeWidthRef.current = savedCowriterExternalTreeWidth;
  }, [savedCowriterExternalTreeWidth]);

  useEffect(() => {
    cowriterExternalTreeResizingRef.current = cowriterExternalTreeResizing;
  }, [cowriterExternalTreeResizing]);

  const syncCowriterExternalTreeWidthFromLocalSettings = useCallback((patch = { __cleared: true }) => {
    if (cowriterExternalTreeResizingRef.current) return;
    const all = patch?.__cleared === true;
    if (!all && !Object.prototype.hasOwnProperty.call(patch || {}, LS_KEYS.cowriterExternalTreeWidth)) return;
    let next = null;
    try {
      next = parseSavedExternalTreeWidthPx(lsGet(LS_KEYS.cowriterExternalTreeWidth, null));
    } catch {
      /* ignore */
    }
    savedCowriterExternalTreeWidthRef.current = next;
    setSavedCowriterExternalTreeWidth(next);
  }, []);

  useEffect(
    () => lsSubscribe(syncCowriterExternalTreeWidthFromLocalSettings),
    [syncCowriterExternalTreeWidthFromLocalSettings],
  );

  useEffect(() => {
    if (!isActive) return;
    syncCowriterExternalTreeWidthFromLocalSettings();
  }, [isActive, syncCowriterExternalTreeWidthFromLocalSettings]);

  // 拖拽结束策略：
  // · 正常松手（mouseup）或移出窗口释放/失焦/切后台/指针取消（window blur / pointercancel /
  //   visibilitychange hidden / mousemove 时主按键已松开 buttons&1===0）：
  //   清理 resizing、光标、userSelect 与宽树锁；若已有真实位移则保存最后拖到的宽度，否则不覆写保存值。
  // · 显式取消（拖拽中按 Escape）：恢复拖拽前保存宽度、不持久化，并清理全部状态与样式。
  // · 组件卸载时由 effect cleanup 统一移除全部 window/document 监听并复位 body 样式，不泄漏。
  useEffect(() => {
    if (!cowriterExternalTreeResizing) return undefined;
    let finished = false;
    const clearBodyDragStyle = () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
    const finishResize = ({ cancel = false } = {}) => {
      if (finished) return;
      finished = true;
      const moved = cowriterExternalTreeResizeMovedRef.current;
      cowriterExternalTreeResizeMovedRef.current = false;
      cowriterExternalTreeResizingRef.current = false;
      cowriterWideTreeDragLockRef.current = null;
      clearBodyDragStyle();
      if (cancel) {
        if (moved) {
          const restored = cowriterExternalTreeResizeSavedWidthRef.current;
          savedCowriterExternalTreeWidthRef.current = restored;
          setSavedCowriterExternalTreeWidth(restored);
        }
      } else if (moved && savedCowriterExternalTreeWidthRef.current != null) {
        try {
          lsSet(LS_KEYS.cowriterExternalTreeWidth, savedCowriterExternalTreeWidthRef.current);
        } catch {
          /* ignore */
        }
      }
      setCowriterExternalTreeResizing(false);
    };
    const handleMouseMove = (e) => {
      if (typeof e.buttons === "number" && (e.buttons & 1) === 0) {
        finishResize({ cancel: false });
        return;
      }
      const deltaX = e.clientX - cowriterExternalTreeResizeStartX.current;
      if (deltaX === 0 && !cowriterExternalTreeResizeMovedRef.current) return;
      cowriterExternalTreeResizeMovedRef.current = true;
      const minW = cowriterExternalTreeResizeMinWidthRef.current;
      const maxW = cowriterExternalTreeResizeMaxWidthRef.current;
      const next = Math.round(Math.max(minW, Math.min(maxW, cowriterExternalTreeResizeStartWidth.current + deltaX)));
      savedCowriterExternalTreeWidthRef.current = next;
      cowriterExternalTreeWidthRef.current = next;
      setSavedCowriterExternalTreeWidth(next);
    };
    const handleMouseUp = () => finishResize({ cancel: false });
    const handleBlur = () => finishResize({ cancel: false });
    const handlePointerCancel = () => finishResize({ cancel: false });
    const handleVisibilityChange = () => {
      if (document.hidden) finishResize({ cancel: false });
    };
    const handleKeyDown = (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      finishResize({ cancel: true });
    };
    document.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp, true);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("pointercancel", handlePointerCancel);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("keydown", handleKeyDown, true);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp, true);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("pointercancel", handlePointerCancel);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("keydown", handleKeyDown, true);
      if (!finished) {
        finished = true;
        cowriterExternalTreeResizeMovedRef.current = false;
        cowriterExternalTreeResizingRef.current = false;
        cowriterWideTreeDragLockRef.current = null;
      }
      clearBodyDragStyle();
    };
  }, [cowriterExternalTreeResizing]);

  const onCowriterExternalTreeResizeStart = useCallback((e) => {
    if (typeof e.button === "number" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    cowriterExternalTreeResizeStartX.current = e.clientX;
    cowriterExternalTreeResizeSavedWidthRef.current = savedCowriterExternalTreeWidthRef.current;
    cowriterExternalTreeResizeStartWidth.current = cowriterExternalTreeWidthRef.current;
    cowriterExternalTreeResizeMinWidthRef.current = COWRITER_EXTERNAL_TREE_MIN_WIDTH_PX;
    cowriterExternalTreeResizeMaxWidthRef.current = COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX;
    cowriterExternalTreeResizeMovedRef.current = false;
    cowriterWideTreeDragLockRef.current = cowriterWideTreeActiveRef.current;
    setCowriterExternalTreeResizing(true);
  }, []);

  /**
   * 窄屏抽屉拖拽调宽：与宽屏外置侧栏共用 cowriterExternalTreeWidth 状态与持久化键。
   * 起点取抽屉当前实际可见宽（受 86% 视口约束时避免向左拖出现死区），且仅在发生真实
   * 位移后才写入状态与本地设置，保证单纯点击或窗口变窄不意外覆盖用户保存值。
   */
  const onCowriterInlineTreeResizeStart = useCallback((e) => {
    if (typeof e.button === "number" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const panelEl = e.currentTarget?.closest?.(".cowriter-flowdoc-tree-panel") || null;
    const paneEl = panelEl?.offsetParent || panelEl?.closest?.(".cowriter-doc-pane") || null;
    const paneW = paneEl ? paneEl.clientWidth : 0;
    const maxW =
      paneW > 0
        ? Math.max(80, Math.min(COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX, Math.floor(paneW * COWRITER_INLINE_TREE_MAX_RATIO)))
        : COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX;
    const minW = Math.min(COWRITER_EXTERNAL_TREE_MIN_WIDTH_PX, maxW);
    const renderedW = panelEl ? Math.round(panelEl.getBoundingClientRect().width) : 0;
    cowriterExternalTreeResizeStartX.current = e.clientX;
    cowriterExternalTreeResizeSavedWidthRef.current = savedCowriterExternalTreeWidthRef.current;
    cowriterExternalTreeResizeStartWidth.current =
      renderedW > 0 ? renderedW : Math.min(cowriterExternalTreeWidthRef.current, maxW);
    cowriterExternalTreeResizeMinWidthRef.current = minW;
    cowriterExternalTreeResizeMaxWidthRef.current = maxW;
    cowriterExternalTreeResizeMovedRef.current = false;
    cowriterWideTreeDragLockRef.current = cowriterWideTreeActiveRef.current;
    setCowriterExternalTreeResizing(true);
  }, []);

  useEffect(() => {
    cowriterPaneWidthRef.current = cowriterPaneWidth;
  }, [cowriterPaneWidth]);

  useEffect(() => {
    cowriterFlowbasePaneWidthRef.current = cowriterFlowbasePaneWidth;
  }, [cowriterFlowbasePaneWidth]);
  useEffect(() => {
    cowriterXwidePaneWidthRef.current = cowriterXwidePaneWidth;
  }, [cowriterXwidePaneWidth]);

  useEffect(() => {
    chatBodyRowWidthRef.current = chatBodyRowWidthPx;
  }, [chatBodyRowWidthPx]);

  useEffect(() => {
    chatBodyMainWidthRef.current = chatBodyMainWidthPx;
  }, [chatBodyMainWidthPx]);

  /**
   * 抽屉无关的「窗口内容行宽」：CSS 侧抽屉为 push-overflow（.chat-tab-main 定宽 100% 被整体
   * 右推、超出窗口右缘部分裁掉，见 app.css / conversation-sidebar.css），.chat-body 测量宽
   * 天然不随抽屉开合变化，直接取稳定测量即可，仅随真实窗口缩放变化。
   * 用于钳制「存储/显示的文档分栏宽度」，使开合抽屉不再重夹 cowriterPaneWidth（切断反馈级联）。
   */
  const cowriterFullRowWidthPx = useMemo(() => {
    const base = cowriterStableRowWidthPx || chatBodyRowWidthPx;
    if (base <= 0) return 0;
    return base;
  }, [cowriterStableRowWidthPx, chatBodyRowWidthPx]);
  /**
   * 当前可见行宽（已扣抽屉）= 全宽 - 即时 convSidebarOpenWidthPx。
   * CSS 侧抽屉开合不改 .chat-body 宽（push-overflow），本减法就是窗口内实际可见的行宽，
   * 抽屉开合即时一步变化，无 200ms 滞后。整组居中偏移（cowriterGroupPaddingLeft）用它。
   */
  const cowriterLayoutRowWidthPx = useMemo(() => {
    if (cowriterFullRowWidthPx <= 0) return 0;
    return Math.max(0, cowriterFullRowWidthPx - convSidebarOpenWidthPx);
  }, [cowriterFullRowWidthPx, convSidebarOpenWidthPx]);
  const cowriterGroupPaddingLeftRef = useRef(0);

  // 首测后把稳定宽度同步一次，之后由 ResizeObserver 的 200ms 防抖接管
  useEffect(() => {
    if (chatBodyRowWidthPx > 0 && cowriterStableRowWidthPx === 0) {
      setCowriterStableRowWidthPx(chatBodyRowWidthPx);
    }
  }, [chatBodyRowWidthPx, cowriterStableRowWidthPx]);

  useEffect(() => {
    cowriterChatContentUserPxRef.current = cowriterChatContentUserPx;
  }, [cowriterChatContentUserPx]);

  useEffect(() => {
    cowriterChatContentResizingRef.current = cowriterChatContentResizing;
  }, [cowriterChatContentResizing]);

  useEffect(() => {
    cowriterPaneResizingRef.current = cowriterPaneResizing;
  }, [cowriterPaneResizing]);

  /**
   * All open conversations stay mounted while inactive, so their useState initializers do not run again when the
   * user switches tabs. Keep the three device-local width buckets aligned with the shared localSettings mirror.
   * A remote/sibling write to the bucket currently being dragged is intentionally ignored; mouseup persists the
   * local gesture as the final value. Other buckets remain independently live.
   */
  const syncCowriterPaneWidthsFromLocalSettings = useCallback((patch = { __cleared: true }) => {
    const all = patch?.__cleared === true;
    const draggingBucket = cowriterPaneResizingRef.current ? cowriterResizeTargetBucketRef.current : null;
    const shouldSync = (key, bucket) =>
      (all || Object.prototype.hasOwnProperty.call(patch || {}, key)) && draggingBucket !== bucket;

    if (shouldSync(LS_KEYS.cowriterDocPaneWidth, "")) {
      const stored = readCowriterDocPaneWidthFromStorage();
      cowriterPanePinnedRef.current = stored != null;
      setCowriterPaneWidth(
        clampCowriterPaneWidthPx(
          stored ?? defaultCowriterPaneWidthPx(cowriterChromeTextPreset),
          undefined,
          cowriterChromeTextPreset,
        ),
      );
    }
    if (shouldSync(LS_KEYS.cowriterFlowbasePaneWidth, "flowbase")) {
      const stored = readCowriterFlowbasePaneWidthFromStorage();
      setCowriterFlowbasePaneWidth(
        clampCowriterPaneWidthPx(
          stored ?? defaultCowriterFlowbasePaneWidthPx(cowriterChromeTextPreset),
          undefined,
          cowriterChromeTextPreset,
          "flowbase",
        ),
      );
    }
    if (shouldSync(LS_KEYS.cowriterXwidePaneWidth, "xwide")) {
      const stored = readCowriterXwidePaneWidthFromStorage();
      setCowriterXwidePaneWidth(
        clampCowriterPaneWidthPx(
          stored ?? defaultCowriterXwidePaneWidthPx(cowriterChromeTextPreset),
          undefined,
          cowriterChromeTextPreset,
          "xwide",
        ),
      );
    }
    // Chat width is one device-local preference shared by every collaboration layout. Keep the
    // unconstrained user value here; each mounted panel applies its own live main-column cap below.
    // This is deliberately a separate drag domain from the three left-pane buckets.
    if (
      (all || Object.prototype.hasOwnProperty.call(patch || {}, LS_KEYS.cowriterChatContentMaxWidth)) &&
      !cowriterChatContentResizingRef.current
    ) {
      const stored = readCowriterChatContentMaxWidthFromStorage();
      const next = clampCowriterChatContentMaxWidthPx(
        stored ?? COWRITER_CHAT_CONTENT_MAX_DEFAULT_PX,
        0,
        COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
      );
      cowriterChatContentUserPxRef.current = next;
      setCowriterChatContentUserPx(next);
    }
  }, [cowriterChromeTextPreset]);

  useEffect(() => lsSubscribe(syncCowriterPaneWidthsFromLocalSettings), [syncCowriterPaneWidthsFromLocalSettings]);

  // Reconcile on activation too: hidden panels are long-lived, and this also covers a renderer that missed an IPC
  // broadcast while suspended. Reads stay in the preload mirror; no server/account or localStorage state is involved.
  useEffect(() => {
    if (!isActive) return;
    syncCowriterPaneWidthsFromLocalSettings();
  }, [isActive, syncCowriterPaneWidthsFromLocalSettings]);

  useEffect(() => {
    try {
      lsSet(LS_KEYS.cowriterChromeTextPreset, cowriterChromeTextPreset);
    } catch {
      /* ignore */
    }
  }, [cowriterChromeTextPreset]);

  useEffect(() => {
    cowriterWasVisibleRef.current = false;
  }, [panelId]);

  useEffect(() => {
    setEditingUserAfterIndex(null);
  }, [panelId]);

  useEffect(() => {
    cowriterLayoutSyncRef.current =
      chatLayoutMode === "cowriter" &&
      cowriterOpenDocIds.length > 0 &&
      !conversationDeleted;
  }, [chatLayoutMode, cowriterOpenDocIds.length, conversationDeleted]);

  useEffect(() => {
    const vis =
      chatLayoutMode === "cowriter" &&
      cowriterOpenDocIds.length > 0 &&
      !conversationDeleted;
    if (vis && !cowriterWasVisibleRef.current) {
      const row = chatBodyRowWidthRef.current > 0 ? chatBodyRowWidthRef.current : undefined;
      setCowriterPaneWidth((w) =>
        cowriterPanePreferenceForRowPx(w, cowriterPanePinnedRef.current, row, cowriterChromeTextPreset),
      );
    }
    cowriterWasVisibleRef.current = vis;
  }, [chatLayoutMode, cowriterOpenDocIds.length, conversationDeleted, cowriterChromeTextPreset]);

  /**
   * 未持久化且未手动拖过分栏时：`.chat-body` 行宽变化则按当前窗口默认比例重算文档宽度。
   * 避免先在小窗（欢迎页）算死窄宽度，随后主进程放大窗口后文档仍保持旧值。
   */
  useEffect(() => {
    if (!isActive) return;
    if (!cowriterLayoutSyncRef.current) return;
    if (cowriterPaneResizingRef.current) return;
    // 已固定的用户偏好不写回 state；渲染侧 effectiveCowriterPaneWidthPx 会按当前全宽临时压缩，
    // 窗口恢复后即可从原偏好自动回弹。这里只保留「尚未手动设定」时的默认宽度响应窗口策略。
    if (cowriterFullRowWidthPx <= 0) return;
    setCowriterPaneWidth((w) =>
      cowriterPanePreferenceForRowPx(
        w,
        cowriterPanePinnedRef.current,
        cowriterFullRowWidthPx,
        cowriterChromeTextPreset,
      ),
    );
  }, [cowriterFullRowWidthPx, isActive, cowriterChromeTextPreset]);

  /** 测量 `.chat-body` 行宽 */
  useLayoutEffect(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    const w = Math.round(el.getBoundingClientRect().width);
    if (w > 0) setChatBodyRowWidthPx(w);
  }, [panelId, isActive]);

  useEffect(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const cr = entries[0]?.contentRect?.width;
      // 忽略 0/非正读数：面板切到非激活态时会被报成 0，若写回会让 cowriterWideTreeActive 翻成 false、
      // 目录侧栏消失，切回再测出宽度又出现 → 布局闪。保留上次有效宽度，激活时 useLayoutEffect 再校正。
      if (typeof cr === "number" && Number.isFinite(cr) && cr > 0) {
        const w = Math.round(cr);
        if (convSidebarAnimatingRef.current) {
          // 抽屉过渡中：仅刷新 live ref，不逐帧 setState（窗口结束后统一量测提交）
          chatBodyRowWidthRef.current = w;
        } else {
          setChatBodyRowWidthPx(w);
        }
        if (cowriterStableTimerRef.current) clearTimeout(cowriterStableTimerRef.current);
        cowriterStableTimerRef.current = setTimeout(() => {
          // push-overflow 抽屉不改 .chat-body 宽，稳定测量(cr)即抽屉无关全宽，直接提交。
          setCowriterStableRowWidthPx(Math.round(cr));
        }, 200);
      }
    });
    ro.observe(el);
    return () => { ro.disconnect(); if (cowriterStableTimerRef.current) clearTimeout(cowriterStableTimerRef.current); };
  }, [panelId, isActive]);

  useLayoutEffect(() => {
    const el = chatBodyMainRef.current;
    if (!el) return;
    const w = Math.round(el.getBoundingClientRect().width);
    if (w > 0) setChatBodyMainWidthPx(w);
  }, [panelId, isActive, chatLayoutMode, cowriterOpenDocIds.length, bootLoading, initialCowriterLayout]);

  useEffect(() => {
    const el = chatBodyMainRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const cr = entries[0]?.contentRect?.width;
      // 同上：忽略非激活态的 0 读数，避免列宽归零引发 cowriter 布局闪烁
      if (typeof cr === "number" && Number.isFinite(cr) && cr > 0) {
        const w = Math.round(cr);
        if (convSidebarAnimatingRef.current) {
          // 抽屉过渡中：仅刷新 live ref，不逐帧 setState（窗口结束后统一量测提交）
          chatBodyMainWidthRef.current = w;
        } else {
          setChatBodyMainWidthPx(w);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [panelId, isActive]);

  /**
   * 抽屉(全部对话侧栏)开/合边沿 → 开启「动画窗口」：期间两个 RO 不逐帧 setState
   * （切断 chatBodyRowWidthPx / chatBodyMainWidthPx → cowriter 派生值的逐帧重渲），
   * 结束后量一次 .chat-body / .chat-body-main 的最终宽度，各提交一次，恢复正常追踪。
   * push-overflow 后 .chat-body 宽在开合时恒定，此窗口仅防二级布局扰动（见 ref 注释）。
   */
  useEffect(() => {
    const prev = prevConvSidebarOpenWidthRef.current;
    prevConvSidebarOpenWidthRef.current = convSidebarOpenWidthPx;
    if (prev === convSidebarOpenWidthPx) return; // 首挂载 / 无开合变化：不进入动画窗口
    convSidebarAnimatingRef.current = true;
    if (convSidebarAnimTimerRef.current) clearTimeout(convSidebarAnimTimerRef.current);
    convSidebarAnimTimerRef.current = setTimeout(() => {
      convSidebarAnimatingRef.current = false;
      convSidebarAnimTimerRef.current = null;
      // 过渡落定：直接量 DOM 最终宽度（比依赖最后一帧 RO 暂存更稳），仅提交有效值
      const bodyEl = chatBodyRef.current;
      if (bodyEl) {
        const w = Math.round(bodyEl.getBoundingClientRect().width);
        if (w > 0) setChatBodyRowWidthPx(w);
      }
      const mainEl = chatBodyMainRef.current;
      if (mainEl) {
        const w = Math.round(mainEl.getBoundingClientRect().width);
        if (w > 0) setChatBodyMainWidthPx(w);
      }
    }, COWRITER_CONV_SIDEBAR_ANIM_MS);
    return () => {
      if (convSidebarAnimTimerRef.current) {
        clearTimeout(convSidebarAnimTimerRef.current);
        convSidebarAnimTimerRef.current = null;
      }
    };
  }, [convSidebarOpenWidthPx]);

  useEffect(() => {
    if (!cowriterPaneResizing) return;

    const handleMouseMove = (e) => {
      const deltaX = e.clientX - cowriterPaneResizeStartX.current;
      const row = chatBodyRowWidthRef.current;
      const bucket = cowriterResizeTargetBucketRef.current;
      const next = clampCowriterPaneWidthPx(
        cowriterPaneResizeStartWidth.current + deltaX,
        row > 0 ? row : undefined,
        cowriterChromeTextPreset,
        bucket,
      );
      if (bucket === "xwide") {
        cowriterXwidePaneWidthRef.current = next;
        setCowriterXwidePaneWidth(next);
      } else if (bucket === "flowbase") {
        cowriterFlowbasePaneWidthRef.current = next;
        setCowriterFlowbasePaneWidth(next);
      } else {
        cowriterPaneWidthRef.current = next;
        setCowriterPaneWidth(next);
      }
    };

    const handleMouseUp = () => {
      cowriterPanePinnedRef.current = true;
      const bucket = cowriterResizeTargetBucketRef.current;
      if (bucket === "xwide") {
        persistCowriterXwidePaneWidthPx(cowriterXwidePaneWidthRef.current);
      } else if (bucket === "flowbase") {
        persistCowriterFlowbasePaneWidthPx(cowriterFlowbasePaneWidthRef.current);
      } else {
        persistCowriterDocPaneWidthPx(cowriterPaneWidthRef.current);
      }
      cowriterPaneResizingRef.current = false;
      setCowriterPaneResizing(false);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [cowriterPaneResizing, cowriterChromeTextPreset]);

  useEffect(() => {
    if (!cowriterChatContentResizing) return;

    const handleMouseMove = (e) => {
      const deltaX = e.clientX - cowriterChatResizeStartX.current;
      const mainW = chatBodyMainWidthRef.current;
      // 整组居中时，拖宽对话列会同步回收左侧居中留白（cowriterGroupPaddingLeft -> 0），
      // 可展宽上限应计入可回收的居中留白，确保一次拖拽即可平滑直达物理右缘（padding + scrollbar）。
      const availableMainW = mainW > 0 ? mainW + cowriterGroupPaddingLeftRef.current : undefined;
      const next = clampCowriterChatContentMaxWidthPx(
        cowriterChatResizeStartUserPx.current + deltaX,
        availableMainW,
        COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
        COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
      );
      cowriterChatContentUserPxRef.current = next;
      setCowriterChatContentUserPx(next);
    };

    const handleMouseUp = () => {
      cowriterChatContentResizingRef.current = false;
      setCowriterChatContentResizing(false);
      persistCowriterChatContentMaxWidthPx(cowriterChatContentUserPxRef.current);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [cowriterChatContentResizing]);

  const onCowriterChatContentResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    cowriterChatResizeStartX.current = e.clientX;
    cowriterChatResizeStartUserPx.current = cowriterChatContentUserPxRef.current;
    cowriterChatContentResizingRef.current = true;
    setCowriterChatContentResizing(true);
  }, []);

  const onCowriterPaneResizeStart = useCallback(
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 选桶判据与渲染侧共用同一个纯函数，不再各写一遍（见 leftPaneWidthBucket）。
      const bucket = leftPaneWidthBucket({
        chatLayoutMode,
        cowriterDocKind,
        cowriterDocWide,
        cocoderActiveGitTab: effectiveCocoderActiveGitTab,
        cocoderActiveLensTab: effectiveCocoderActiveLensTab,
      });
      cowriterResizeTargetBucketRef.current = bucket;
      cowriterPaneResizeStartX.current = e.clientX;
      cowriterPaneResizeStartWidth.current =
        bucket === "xwide"
          ? cowriterXwidePaneWidthRef.current
          : bucket === "flowbase"
            ? cowriterFlowbasePaneWidthRef.current
            : cowriterPaneWidthRef.current;
      cowriterPaneResizingRef.current = true;
      setCowriterPaneResizing(true);
    },
    [chatLayoutMode, cowriterDocKind, cowriterDocWide, effectiveCocoderActiveGitTab, effectiveCocoderActiveLensTab],
  );

  const applyCowriterLayoutFromServerPayload = useCallback((payload, opts = {}) => {
    const hydrate = Boolean(opts.hydrate);
    const hydrateDone = () => (hydrate ? Promise.resolve() : undefined);

    const seq = Math.floor(Number(payload?.seq));
    if (!hydrate && (!Number.isFinite(seq) || seq <= cowriterLayoutSeqRef.current)) return hydrateDone();
    const layout = normalizeCocoderLayout(payload?.layout);
    if (!layout || typeof layout !== "object") return hydrateDone();

    // 分桶格式（无 layout_mode 字段）：per-mode 子桶 + active_mode，一次性恢复所有 mode 的打开项，
    // 当前可见 mode 由 active_mode 决定；其它 mode 的状态铺进各自 state，切过去即恢复。
    // 旧单槽格式 / 工具驱动 SSE delta 仍带 layout_mode，继续走下面既有单模式分支（向后兼容读旧数据）。
    const rawLayoutMode = typeof layout.layout_mode === "string" ? layout.layout_mode.trim() : "";
    if (!rawLayoutMode) {
      cowriterLayoutApplyGenRef.current += 1;
      const myGen = cowriterLayoutApplyGenRef.current;
      if (Number.isFinite(seq)) cowriterLayoutSeqRef.current = seq;
      if (!hydrate && panelIdRef.current) {
        onConversationMetaUpdateRef.current?.(panelIdRef.current, { cowriter_layout: layout });
      }
      const norm = (arr) => [
        ...new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || "").trim()).filter(Boolean)),
      ];
      const pickActive = (raw, ids) => {
        const a = String(raw || "").trim();
        return a && ids.includes(a) ? a : ids[0] || null;
      };
      // cobrowser 必须在列：它由 handleOpenCobrowserFromComposer 以 mode_only 落库 active_mode=cobrowser，
      // 漏掉就会在 hydrate 时被判成 default —— 刷新后浏览器分栏整个不见了，用户得手动再开一次。
      // 它没有「打开项」子桶（标签由主进程按 conversationId 分组），故下面的空桶守卫不适用于它。
      const activeMode = ["cowriter", "coplanner", "cocoder", "cobrowser"].includes(String(layout.active_mode || ""))
        ? String(layout.active_mode)
        : "default";

      // 本端还有没落地的布局写入 → 这一帧很可能是我们自己更早那次写入的回声（SSE 与 HTTP 是
      // 两条通道，回声可能比自己 POST 的响应先到，那一刻 seqRef 还没来得及前进）。打开项列表
      // 照常合并，但**不让它改 active_***：用户刚动过手，最后一次本地意图优先。
      // 不这么做就是「切了下一个 tab 又被拉回上一个」——⌘⇧←→ 连按时必现。
      const keepLocalActive = !hydrate && cowriterLayoutInFlightRef.current > 0;
      /** 列表已空时必须清 active（否则指向不存在的项），其余情况尊重 keepLocalActive。 */
      const setActiveUnlessLocalNewer = (setter, next) => {
        if (!keepLocalActive || next == null) setter(next);
      };

      // coplanner / cocoder 子桶：无内嵌 subdoc、无需远程 resolve，同步铺出。
      const cpIds = norm(layout.coplanner?.project_ids);
      setCoplannerOpenProjectIds(cpIds);
      setActiveUnlessLocalNewer(
        setCoplannerActiveProjectId,
        cpIds.length ? pickActive(layout.coplanner?.active_project_id, cpIds) : null,
      );
      const ccIds = norm(layout.cocoder?.project_ids);
      setCocoderOpenProjectIds(ccIds);
      setActiveUnlessLocalNewer(
        setCocoderActiveProjectId,
        ccIds.length ? pickActive(layout.cocoder?.active_project_id, ccIds) : null,
      );
      // cocoder 已打开文件 tab + 终端面板恢复（仅当仍有 root 时）：open_files 先拆 pref: 偏好哨兵，
      // 再按 term: 前缀拆文件 tab / 终端面板两份（哨兵不滤会渲成幽灵文件 tab）。
      const ccRaw = ccIds.length ? norm(layout.cocoder?.open_files) : [];
      const ccPrefSplit = splitCocoderPrefKeys(ccRaw);
      const ccAll = ccPrefSplit.keys;
      const ccMdView = ccPrefSplit.prefs.md_default_view === "preview" ? "preview" : "edit";
      setCocoderMdDefaultView(ccMdView);
      cocoderMdDefaultViewRef.current = ccMdView;
      const ccFiles = ccAll.filter((k) => !isTerminalKey(k));
      // 落库 term key 可能带 ||name 后缀：拆回裸 key 列表 + 名字表。
      const ccSplit = splitTerminalKeysAndNames(ccAll.filter(isTerminalKey));
      const ccTerms = ccSplit.keys;
      setCocoderOpenFileKeys(ccFiles);
      setActiveUnlessLocalNewer(
        setCocoderActiveFileKey,
        ccFiles.length ? pickActive(layout.cocoder?.active_file, ccFiles) : null,
      );
      // 终端面板：无论 hydrate（如 EOT / inbox / history_revision 重拉同一对话）还是增量 SSE，
      // 均走统一 reconcile，绝不清空仍在列表中的已确认死亡态或误杀在途重新激活 shell；仅摘除已离开列表的陈旧键。
      const ccActiveTermRaw = String(layout.cocoder?.active_term || "").trim();
      const reconciled = reconcileTerminalLayoutSync({
        incomingTerms: ccTerms,
        incomingNames: ccSplit.names,
        incomingActiveTerm: ccActiveTermRaw,
        currentNames: cocoderTermNamesRef.current,
        pendingReactivates: cocoderTermPendingReactivateRef.current,
      });
      cocoderTermPendingReactivateRef.current = reconciled.nextPending;
      for (const meta of reconciled.droppedPending) {
        if (meta?.nextTermId) {
          cocoderTermCreatableRef.current.delete(meta.nextTermId);
          delete cocoderTermReactivateRef.current[meta.nextTermId];
          delete cocoderTermCwdRef.current[meta.nextTermId];
          killTerminalClient(meta.nextTermId);
        }
      }
      const resolvedTerms = reconciled.resolvedTerms;
      const resolvedNames = reconciled.resolvedNames;
      const resolvedActiveTerm = reconciled.resolvedActiveTerm;
      setCocoderTermKeys(resolvedTerms);
      cocoderTermKeysRef.current = resolvedTerms;
      setCocoderTermNames(resolvedNames);
      cocoderTermNamesRef.current = resolvedNames;
      setCocoderActiveTermKey(resolvedActiveTerm);
      cocoderActiveTermKeyRef.current = resolvedActiveTerm;
      setCocoderExitedTermKeys((prev) => pruneExitedTermKeys(prev, resolvedTerms));
      setCocoderTermGoneInfo((prev) => pruneTermGoneInfo(prev, resolvedTerms));
      // 预览 tab 恢复（须仍在 open_files 里，否则视为无预览）。同步写 ref，供紧随其后的 persist 读新值。
      const ccPreviewRaw = String(layout.cocoder?.preview_file || "").trim();
      const ccPreview = ccPreviewRaw && ccFiles.includes(ccPreviewRaw) ? ccPreviewRaw : null;
      setCocoderPreviewFileKey(ccPreview);
      cocoderPreviewFileKeyRef.current = ccPreview;
      // cocoder 保护模式恢复（缺省 false）。
      setCocoderSafeMode(layout.cocoder?.safe_mode === true);
      // cocoder 目录树展开集合恢复（仅当仍有 root 时）。同步写 ref，供紧随其后的 persist 读到新值而非旧空集。
      const ccExpanded = ccIds.length ? norm(layout.cocoder?.expanded_keys) : [];
      setCocoderExpandedKeys(ccExpanded);
      cocoderExpandedKeysRef.current = ccExpanded;

      // cowriter 子桶：先按 raw ids 铺骨架（供切换/首屏），仅当 cowriter 为可见 mode 才远程精修。
      const cwIds = norm(layout.cowriter?.doc_ids);
      const cwActive = pickActive(layout.cowriter?.active_doc_id, cwIds);
      setCowriterOpenDocIds(cwIds);
      setActiveUnlessLocalNewer(setCowriterActiveDocId, cwActive);
      if (!cwIds.length) {
        setCowriterFocusAnchor(null);
        setCowriterPendingSubdocTab(null);
      }

      // cobrowser 子桶：无「打开项」列表，仅 {open:true} 占位（标签由主进程按 conversationId 分组）。
      // 是否在模式切换器里列出「浏览」，取决于该桶是否存在 —— 与 cowriter/coplanner/cocoder 一致
      //（各自的 open 状态由子桶内容 cwIds/cpIds/ccIds 决定），而非它是否恰为当前 active_mode。
      // 否则「开了 cobrowser 再切到别的 mode（如 cowriter）然后刷新」时，active_mode≠cobrowser 会把
      // 浏览项整个丢掉：切换器上看不到浏览模式、切走就再也切不回来（标签数据仍在主进程 cobrowser_store，
      // 故点＋新开时旧标签还在）。这正是本 bug 的根因。
      const cobrowserBucketOpen =
        !!layout.cobrowser && typeof layout.cobrowser === "object" && layout.cobrowser.open !== false;
      if (!cobrowserBucketOpen && cobrowserLocallyCollapsedRef.current) {
        cobrowserLocallyCollapsedRef.current = false;
        setCobrowserLocallyCollapsedConvId("");
      }
      const cobrowserAvailableInMain = cobrowserBucketOpen && !cobrowserLocallyCollapsedRef.current;

      // 可见 mode：active_mode 对应的桶若为空（或 cobrowser 仅因本机全员移出辅窗而在本地收起）则退回兜底。
      let effectiveMode = activeMode;
      if (effectiveMode === "cowriter" && !cwIds.length) effectiveMode = "default";
      if (effectiveMode === "coplanner" && !cpIds.length) effectiveMode = "default";
      if (effectiveMode === "cocoder" && !ccIds.length) effectiveMode = "default";
      if (effectiveMode === "cobrowser" && !cobrowserAvailableInMain) effectiveMode = "default";
      // 兜底：active_mode=default（如关掉某桶时服务端死写的）但仍有其它桶存活 → 自动恢复一个可见 mode，
      // 避免「关 cocoder 后 Cmd+R，还活着的 cowriter 也一起消失」。cobrowser 同理垫底（本地收起时不抢占）。
      if (effectiveMode === "default") {
        if (cwIds.length) effectiveMode = "cowriter";
        else if (cpIds.length) effectiveMode = "coplanner";
        else if (ccIds.length) effectiveMode = "cocoder";
        else if (cobrowserAvailableInMain) effectiveMode = "cobrowser";
      }
      // 在途本端写入未落地前（SSE 先于 HTTP POST 回包），若当前本地 mode 仍然有效，尊重最后一次本地意图，
      // 避免早到的 SSE 回声把本地刚切走或本地回退的 mode 拉回旧值或拉进已本地收起的 cobrowser。
      const curLocalMode = chatLayoutModeRef.current;
      const localModeStillValid =
        (curLocalMode === "cowriter" && cwIds.length > 0) ||
        (curLocalMode === "coplanner" && cpIds.length > 0) ||
        (curLocalMode === "cocoder" && ccIds.length > 0) ||
        (curLocalMode === "cobrowser" && cobrowserAvailableInMain) ||
        (curLocalMode === "default" && effectiveMode === "default");
      const appliedMode = keepLocalActive && localModeStillValid ? curLocalMode : effectiveMode;
      setChatLayoutMode(appliedMode);
      // 与 mode 同步：cobrowserOpen 决定模式切换器里是否列出「浏览」这一项，由子桶是否存在决定（见上），
      // 刷新后即使当前 active 的是别的 mode，浏览项也保留、可切回。
      setCobrowserOpen(cobrowserBucketOpen);

      if (appliedMode === "cowriter" && cwIds.length) {
        // 这次远程精修「打算把 active 停在哪」。resolve 是一次网络往返，期间用户完全可能自己
        // 又切了 tab（⌘⇧←→ 连按最容易撞上）。回来时若 active 已经不是我们出发时定的那个，
        // 说明有更新的本地意图接管了，这份结果就过期了 —— 只补列表，不再把人拉回去。
        const intendedActive = keepLocalActive ? cowriterActiveDocIdRef.current : cwActive;
        const startReqGen = historyRequestGenRef.current;
        const run = async () => {
          const cid = String(panelIdRef.current || "").trim();
          const resolved = await resolveCowriterLayoutFromServerIds(cwIds, cwActive || "", {
            getAuthHeaders: () => getAuthHeadersRef.current(),
            conversationId: cid,
            serverBaseUrl: getServerBaseUrlRef.current(),
          });
          if (!resolved || !resolved.openDocIds.length) return;
          if (
            myGen !== cowriterLayoutApplyGenRef.current ||
            startReqGen !== historyRequestGenRef.current ||
            cid !== String(panelIdRef.current || "").trim()
          ) {
            return;
          }
          const staleActive = cowriterActiveDocIdRef.current !== intendedActive;
          const { openDocIds, activeDocId, embeddedSubdocId, focusDocId } = resolved;
          setCowriterOpenDocIds(openDocIds);
          if (staleActive) return;
          setCowriterActiveDocId(activeDocId);
          if (embeddedSubdocId) {
            setCowriterPendingSubdocTab({ anchorId: activeDocId, subdocId: embeddedSubdocId });
            window.dispatchEvent(
              new CustomEvent("flowdocAnchorSubdocsRefresh", { detail: { anchorDocId: activeDocId } }),
            );
          } else {
            setCowriterPendingSubdocTab(null);
          }
          const fo = focusOptionsFromServerFocus(layout.cowriter?.focus);
          const fd = String(focusDocId || activeDocId || "").trim();
          if (fo && fd) {
            cowriterFocusAnchorSeqRef.current += 1;
            setCowriterFocusAnchor({ requestId: cowriterFocusAnchorSeqRef.current, docId: fd, ...fo });
          } else {
            setCowriterFocusAnchor(null);
          }
        };
        if (hydrate) return run();
        void run();
        return undefined;
      }
      return hydrateDone();
    }

    const mode = rawLayoutMode;
    if (mode === "default") {
      cowriterLayoutApplyGenRef.current += 1;
      if (Number.isFinite(seq)) cowriterLayoutSeqRef.current = seq;
      if (!hydrate && panelIdRef.current) {
        onConversationMetaUpdateRef.current?.(panelIdRef.current, { cowriter_layout: layout });
      }
      setChatLayoutMode("default");
      setCowriterOpenDocIds([]);
      setCowriterActiveDocId(null);
      setCowriterFocusAnchor(null);
      setCowriterPendingSubdocTab(null);
      return hydrateDone();
    }

    // Coplanner/Cocoder：多项目布局（project_ids/active_project_id，对标 cowriter 的 doc_ids/active_doc_id）。
    // 项目 tab 无内嵌 subdoc、无需远程 resolve，故同步铺出即可（不像 cowriter 要 await resolve 锚点）。
    if (mode === "coplanner" || mode === "cocoder") {
      cowriterLayoutApplyGenRef.current += 1;
      if (Number.isFinite(seq)) cowriterLayoutSeqRef.current = seq;
      if (!hydrate && panelIdRef.current) {
        onConversationMetaUpdateRef.current?.(panelIdRef.current, { cowriter_layout: layout });
      }
      const setOpen = mode === "coplanner" ? setCoplannerOpenProjectIds : setCocoderOpenProjectIds;
      const setActive = mode === "coplanner" ? setCoplannerActiveProjectId : setCocoderActiveProjectId;
      const rawIds = Array.isArray(layout.project_ids) ? layout.project_ids : [];
      const provIds = [...new Set(rawIds.map((x) => String(x || "").trim()).filter(Boolean))];
      if (provIds.length === 0) {
        // 空列表 = 无打开项目：退回单列聊天（对标 default 分支）。
        setChatLayoutMode("default");
        setOpen([]);
        setActive(null);
        if (mode === "cocoder") {
          for (const meta of Object.values(cocoderTermPendingReactivateRef.current)) {
            if (meta?.nextTermId) {
              cocoderTermCreatableRef.current.delete(meta.nextTermId);
              delete cocoderTermReactivateRef.current[meta.nextTermId];
              delete cocoderTermCwdRef.current[meta.nextTermId];
              killTerminalClient(meta.nextTermId);
            }
          }
          cocoderTermPendingReactivateRef.current = {};
          cocoderTermReactivateRef.current = {};
          setCocoderOpenFileKeys([]);
          setCocoderActiveFileKey(null);
          setCocoderTermKeys([]);
          cocoderTermKeysRef.current = [];
          setCocoderTermNames({});
          cocoderTermNamesRef.current = {};
          setCocoderActiveTermKey(null);
          cocoderActiveTermKeyRef.current = null;
          setCocoderExitedTermKeys([]);
          setCocoderTermGoneInfo({});
          setCocoderPreviewFileKey(null);
          cocoderPreviewFileKeyRef.current = null;
          setCocoderExpandedKeys([]);
          cocoderExpandedKeysRef.current = [];
        }
        return hydrateDone();
      }
      const activeRaw = String(layout.active_project_id || "").trim();
      const provActive = activeRaw && provIds.includes(activeRaw) ? activeRaw : provIds[0];
      setChatLayoutMode(mode);
      setOpen((prev) =>
        prev.length === provIds.length && prev.every((v, i) => v === provIds[i]) ? prev : provIds,
      );
      setActive(provActive);
      if (mode === "cocoder") {
        // cocoder 单模式 delta 里也带文件列表（若有）：open_files 先拆 pref: 偏好哨兵，
        // 再按 term: 前缀拆文件 tab / 终端面板两份。
        const fRaw = Array.isArray(layout.open_files) ? layout.open_files : [];
        const deltaPrefSplit = splitCocoderPrefKeys(
          [...new Set(fRaw.map((x) => String(x || "").trim()).filter(Boolean))],
        );
        const all = deltaPrefSplit.keys;
        const deltaMdView = deltaPrefSplit.prefs.md_default_view === "preview" ? "preview" : "edit";
        setCocoderMdDefaultView(deltaMdView);
        cocoderMdDefaultViewRef.current = deltaMdView;
        const files = all.filter((k) => !isTerminalKey(k));
        // 落库 term key 可能带 ||name 后缀：拆回裸 key 列表 + 名字表。
        const termSplit = splitTerminalKeysAndNames(all.filter(isTerminalKey));
        const terms = termSplit.keys;
        const afRaw = String(layout.active_file || "").trim();
        setCocoderOpenFileKeys(files);
        setCocoderActiveFileKey(files.length ? (afRaw && files.includes(afRaw) ? afRaw : files[0]) : null);
        const atRaw = String(layout.active_term || "").trim();
        const reconciled = reconcileTerminalLayoutSync({
          incomingTerms: terms,
          incomingNames: termSplit.names,
          incomingActiveTerm: atRaw,
          currentNames: cocoderTermNamesRef.current,
          pendingReactivates: cocoderTermPendingReactivateRef.current,
        });
        cocoderTermPendingReactivateRef.current = reconciled.nextPending;
        for (const meta of reconciled.droppedPending) {
          if (meta?.nextTermId) {
            cocoderTermCreatableRef.current.delete(meta.nextTermId);
            delete cocoderTermReactivateRef.current[meta.nextTermId];
            delete cocoderTermCwdRef.current[meta.nextTermId];
            killTerminalClient(meta.nextTermId);
          }
        }
        const resolvedTerms = reconciled.resolvedTerms;
        const resolvedNames = reconciled.resolvedNames;
        const activeTerm = reconciled.resolvedActiveTerm;
        setCocoderTermKeys(resolvedTerms);
        cocoderTermKeysRef.current = resolvedTerms;
        setCocoderTermNames(resolvedNames);
        cocoderTermNamesRef.current = resolvedNames;
        // 终端激活项（单模式 delta 里也可带）：须仍在列表里，否则退回第一个。
        setCocoderActiveTermKey(activeTerm);
        cocoderActiveTermKeyRef.current = activeTerm;
        setCocoderExitedTermKeys((prev) => pruneExitedTermKeys(prev, resolvedTerms));
        setCocoderTermGoneInfo((prev) => pruneTermGoneInfo(prev, resolvedTerms));
        // 预览 tab（须仍在 open_files 里）。同步写 ref，供后续 persist 读到新值。
        const pvRaw = String(layout.preview_file || "").trim();
        const pv = pvRaw && files.includes(pvRaw) ? pvRaw : null;
        setCocoderPreviewFileKey(pv);
        cocoderPreviewFileKeyRef.current = pv;
        // 展开集合恢复（单模式 delta 里也可带）。同步写 ref，供后续 persist 读到新值。
        const eRaw = Array.isArray(layout.expanded_keys) ? layout.expanded_keys : [];
        const eKeys = [...new Set(eRaw.map((x) => String(x || "")).filter(Boolean))];
        setCocoderExpandedKeys(eKeys);
        cocoderExpandedKeysRef.current = eKeys;
      }
      return hydrateDone();
    }

    const myGen = ++cowriterLayoutApplyGenRef.current;
    const startReqGen = historyRequestGenRef.current;
    const run = async () => {
      const rawIds = Array.isArray(layout.doc_ids) ? layout.doc_ids : [];
      const activeRaw = String(layout.active_doc_id || "").trim();
      const cid = String(panelIdRef.current || "").trim();

      // 先用 raw doc_ids 同步铺出文档区骨架：拿到会话 meta 就知道左边要显示 cowriter、几个文档，
      // 立刻把文档区（宽度/tab 数）渲染出来，内容再加载，避免「聊天先居中、文档区后弹」的布局跳动。
      // 下面 resolve 仅在含内嵌 subdoc 时精修锚点/active，常见情况 raw ids 即锚点、结果一致。
      if (hydrate) {
        const provIds = [...new Set(rawIds.map((x) => String(x || "").trim()).filter(Boolean))];
        if (provIds.length) {
          const provActive = activeRaw && provIds.includes(activeRaw) ? activeRaw : provIds[0];
          setChatLayoutMode("cowriter");
          setCowriterOpenDocIds((prev) =>
            prev.length === provIds.length && prev.every((v, i) => v === provIds[i]) ? prev : provIds,
          );
          setCowriterActiveDocId((prev) => prev || provActive);
        }
      }

      // 出发时的 active。resolve 是网络往返，期间用户可能自己切了 tab / 切了 mode；回来若已经
      // 变了，说明有更新的本地意图接管，这份结果过期 —— 只补列表，不把人拉回去。
      // hydrate 是首屏恢复，不存在"更新的本地意图"，不设这道门（否则上面刚铺的骨架会自我否决）。
      const activeAtStart = cowriterActiveDocIdRef.current;

      const resolved = await resolveCowriterLayoutFromServerIds(rawIds, activeRaw, {
        getAuthHeaders: () => getAuthHeadersRef.current(),
        conversationId: cid,
        serverBaseUrl: getServerBaseUrlRef.current(),
      });

      if (!resolved || !resolved.openDocIds.length) return;
      if (
        myGen !== cowriterLayoutApplyGenRef.current ||
        startReqGen !== historyRequestGenRef.current ||
        cid !== String(panelIdRef.current || "").trim()
      ) {
        return;
      }
      if (!hydrate && Number.isFinite(seq) && seq <= cowriterLayoutSeqRef.current) return;

      if (Number.isFinite(seq)) cowriterLayoutSeqRef.current = seq;
      if (!hydrate && cid) {
        onConversationMetaUpdateRef.current?.(cid, { cowriter_layout: layout });
      }

      const staleActive = !hydrate && cowriterActiveDocIdRef.current !== activeAtStart;
      const { openDocIds, activeDocId, embeddedSubdocId, focusDocId } = resolved;
      setCowriterOpenDocIds(openDocIds);
      if (staleActive) return;
      setChatLayoutMode("cowriter");
      setCowriterActiveDocId(activeDocId);
      if (embeddedSubdocId) {
        setCowriterPendingSubdocTab({ anchorId: activeDocId, subdocId: embeddedSubdocId });
        window.dispatchEvent(
          new CustomEvent("flowdocAnchorSubdocsRefresh", { detail: { anchorDocId: activeDocId } }),
        );
      } else {
        setCowriterPendingSubdocTab(null);
      }
      const fo = focusOptionsFromServerFocus(layout.focus);
      const fd = String(focusDocId || activeDocId || "").trim();
      if (fo && fd) {
        cowriterFocusAnchorSeqRef.current += 1;
        setCowriterFocusAnchor({
          requestId: cowriterFocusAnchorSeqRef.current,
          docId: fd,
          ...fo,
        });
      } else {
        setCowriterFocusAnchor(null);
      }
    };

    if (hydrate) return run();
    void run();
    return undefined;
  }, []);

  useEffect(() => {
    const cid = String(panelId || "").trim();
    if (!cid) {
      cowriterLayoutSeqRef.current = 0;
      setChatLayoutMode("default");
      setCowriterOpenDocIds([]);
      setCowriterActiveDocId(null);
      setCoplannerOpenProjectIds([]);
      setCoplannerActiveProjectId(null);
      setCocoderOpenProjectIds([]);
      setCocoderActiveProjectId(null);
      setCocoderExitedTermKeys([]);
      setCocoderTermGoneInfo({});
      cocoderTermReactivateRef.current = {};
      cocoderTermPendingReactivateRef.current = {};
      setCowriterFocusAnchor(null);
      setCowriterPendingSubdocTab(null);
      createDocFromMdSettledRef.current = new Set();
      deleteDocCowriterSettledRef.current = new Set();
      setCowriterDraftMarkdownByDocId({});
      setCowriterDraftTabTitleByDocId({});
      return;
    }
    cowriterLayoutSeqRef.current = 0;
    setChatLayoutMode("default");
    setCowriterOpenDocIds([]);
    setCowriterActiveDocId(null);
    setCoplannerOpenProjectIds([]);
    setCoplannerActiveProjectId(null);
    setCocoderOpenProjectIds([]);
    setCocoderActiveProjectId(null);
    setCocoderExitedTermKeys([]);
    setCocoderTermGoneInfo({});
    cocoderTermReactivateRef.current = {};
    cocoderTermPendingReactivateRef.current = {};
    setCowriterFocusAnchor(null);
    setCowriterPendingSubdocTab(null);
    createDocFromMdSettledRef.current = new Set();
    deleteDocCowriterSettledRef.current = new Set();
    setCowriterDraftMarkdownByDocId({});
    setCowriterDraftTabTitleByDocId({});
    const norm = normalizeCowriterLayoutFromSaved(readChatLayoutMap()[cid]);
    if (norm) {
      setChatLayoutMode("cowriter");
      setCowriterOpenDocIds(norm.ids);
      setCowriterActiveDocId(norm.active);
    }
  }, [panelId]);

  useEffect(() => {
    if (!panelId || conversationDeleted) return;
    let latest = null;
    for (let i = currentAssistantBlocks.length - 1; i >= 0; i--) {
      const b = currentAssistantBlocks[i];
      if (b.type !== "tool" || b.tool_name !== "doc_create_from_md") continue;
      if (b.status === "completed") continue;
      const idx = typeof b.index === "number" ? b.index : 0;
      const pendingId = makeCowriterCreateDraftDocId(panelId, idx);
      const { title, initialMd } = extractCreateDocFromMdStreamFields(b.arguments || "");
      latest = { pendingId, title, initialMd };
      break;
    }
    if (!latest) return;
    const label = (latest.title && latest.title.trim()) || "新建文档…";
    if (chatLayoutModeRef.current === "default") setWorkspaceMinimized(true);
    setChatLayoutMode("cowriter");
    setCowriterOpenDocIds((prev) => (prev.includes(latest.pendingId) ? prev : [...prev, latest.pendingId]));
    setCowriterActiveDocId(latest.pendingId);
    setCowriterDraftMarkdownByDocId((prev) =>
      prev[latest.pendingId] === latest.initialMd ? prev : { ...prev, [latest.pendingId]: latest.initialMd },
    );
    setCowriterDraftTabTitleByDocId((prev) =>
      prev[latest.pendingId] === label ? prev : { ...prev, [latest.pendingId]: label },
    );
  }, [currentAssistantBlocks, panelId, conversationDeleted, setWorkspaceMinimized]);

  useEffect(() => {
    if (
      chatLayoutMode !== "cowriter" ||
      cowriterOpenDocIds.length === 0 ||
      (cowriterActiveDocId && cowriterOpenDocIds.includes(cowriterActiveDocId))
    ) {
      return;
    }
    setCowriterActiveDocId(cowriterOpenDocIds[0]);
  }, [chatLayoutMode, cowriterOpenDocIds, cowriterActiveDocId]);

  // Coplanner 版本：active 不在打开列表时回落到第一个（对标上面 cowriter 的守卫）
  useEffect(() => {
    if (
      chatLayoutMode !== "coplanner" ||
      coplannerOpenProjectIds.length === 0 ||
      (coplannerActiveProjectId && coplannerOpenProjectIds.includes(coplannerActiveProjectId))
    ) {
      return;
    }
    setCoplannerActiveProjectId(coplannerOpenProjectIds[0]);
  }, [chatLayoutMode, coplannerOpenProjectIds, coplannerActiveProjectId]);

  const onCowriterFocusAnchorHandled = useCallback((requestId) => {
    setCowriterFocusAnchor((prev) => (prev && prev.requestId === requestId ? null : prev));
  }, []);

  const onConsumeCowriterPendingSubdocTab = useCallback(() => {
    setCowriterPendingSubdocTab(null);
  }, []);

  const onActivateCowriterFromDoc = useCallback(
    (docId, options = {}) => {
      void (async () => {
        const d0 = String(docId || "").trim();
        if (!d0) return;
        const cid = String(panelId || "").trim();
        // 出发时的 active。解析锚点是一次网络往返，期间用户完全可能已经自己切走（⌘⇧←→ 连按、
        // 或者又点了别的 tab）。回来若 active 已经变了，说明有更新的意图接管了 —— 整个放弃，
        // 否则这次迟到的打开会把视图从用户刚选的那一格拉回来。
        const activeAtStart = cowriterActiveDocIdRef.current;
        const { anchorDocId, embeddedSubdocId } = await resolveCowriterActivationTarget(d0, {
          getAuthHeaders,
          conversationId: cid,
          serverBaseUrl: getServerBaseUrl(),
        });
        if (cowriterActiveDocIdRef.current !== activeAtStart) return;
        const d = String(anchorDocId || "").trim() || d0;
        const api = typeof window !== "undefined" ? window.flopsCore : null;
        setWorkspaceMinimized(false);
        setChatLayoutMode("cowriter");
        setCowriterOpenDocIds((prev) => {
          const withoutSubTab = d0 !== d ? prev.filter((x) => String(x) !== d0) : prev;
          const next = withoutSubTab.includes(d) ? withoutSubTab : [...withoutSubTab, d];
          const foc = serverFocusBodyFromOptions(options);
          if (cid && api && typeof api.patchCowriterLayout === "function") {
            const serverIds = cowriterLayoutDocIdsForServer(next);
            void patchLayoutTracked({
              conversation_id: cid,
              layout_mode: "cowriter",
              doc_ids: serverIds.length > 0 ? serverIds : [d],
              active_doc_id: d,
              ...(foc ? { focus: foc } : {}),
            });
          }
          return next;
        });
        setCowriterActiveDocId(d);
        // 非预览方式打开：目标若正是当前预览 tab → 转常驻（VS Code 语义，双击树节点/引用跳转等走此路径）
        if (cowriterPreviewDocIdRef.current === d) {
          cowriterPreviewDocIdRef.current = null;
          setCowriterPreviewDocId(null);
        }
        if (embeddedSubdocId) {
          setCowriterPendingSubdocTab({ anchorId: d, subdocId: embeddedSubdocId });
        } else {
          setCowriterPendingSubdocTab(null);
        }
        const anchorText =
          options && typeof options.anchorText === "string" ? options.anchorText.trim() : "";
        const anchorOldString =
          options && typeof options.anchorOldString === "string" ? options.anchorOldString : "";
        const anchorNewString =
          options && typeof options.anchorNewString === "string" ? options.anchorNewString : "";
        const affectedBlockIds =
          options && Array.isArray(options.affectedBlockIds)
            ? options.affectedBlockIds.map((x) => String(x || "").trim()).filter(Boolean)
            : [];
        const affectedTopLevelIndices =
          options && Array.isArray(options.affectedTopLevelIndices)
            ? [
                ...new Set(
                  options.affectedTopLevelIndices
                    .map((x) => Math.floor(Number(x)))
                    .filter((n) => Number.isFinite(n) && n >= 0),
                ),
              ].sort((a, b) => a - b)
            : [];
        const hasFocus =
          Boolean(anchorText) ||
          Boolean(anchorOldString.trim()) ||
          Boolean(anchorNewString.trim()) ||
          affectedBlockIds.length > 0 ||
          affectedTopLevelIndices.length > 0;
        if (hasFocus) {
          cowriterFocusAnchorSeqRef.current += 1;
          setCowriterFocusAnchor({
            requestId: cowriterFocusAnchorSeqRef.current,
            docId: d0,
            anchorText,
            anchorOldString,
            anchorNewString,
            ...(affectedBlockIds.length > 0 ? { affectedBlockIds } : {}),
            ...(affectedTopLevelIndices.length > 0 ? { affectedTopLevelIndices } : {}),
          });
        } else {
          setCowriterFocusAnchor(null);
        }
      })();
    },
    [setWorkspaceMinimized, getAuthHeaders, getServerBaseUrl, panelId],
  );

  const cowriterFlowdocTxBase = useMemo(() => {
    const s = String(session?.server_base_url || "").trim().replace(/\/$/, "");
    if (s) return `${s}/api/flowdoc/tx`;
    return "/api/flowdoc/tx";
  }, [session?.server_base_url]);

  const getConversationIdForFlowdocPick = useCallback(() => String(panelId || "").trim(), [panelId]);

  const removeCowriterDoc = useCallback((docId) => {
    const id = String(docId || "").trim();
    if (!id) return;
    const cid = String(panelId || "").trim();
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    setCowriterFocusAnchor((prev) => (prev && prev.docId === id ? null : prev));
    setCowriterOpenDocIds((prev) => {
      const next = prev.filter((x) => x !== id);
      if (next.length === 0) {
        setChatLayoutMode(pickFallbackLayoutMode("cowriter"));
        setCowriterActiveDocId(null);
        if (cid && api && typeof api.patchCowriterLayout === "function") {
          void patchLayoutTracked({ conversation_id: cid, layout_mode: "cowriter", doc_ids: [] });
        }
      } else {
        setCowriterActiveDocId((cur) => {
          const na = cur === id ? next[0] : cur;
          const active = na && next.includes(na) ? na : next[0];
          if (cid && api && typeof api.patchCowriterLayout === "function") {
            const serverIds = cowriterLayoutDocIdsForServer(next);
            if (serverIds.length > 0) {
              const activeServer =
                active && !isCowriterCreateDraftDocId(active) && serverIds.includes(active)
                  ? active
                  : serverIds[0];
              void patchLayoutTracked({
                conversation_id: cid,
                layout_mode: "cowriter",
                doc_ids: serverIds,
                active_doc_id: activeServer,
              });
            }
          }
          return active;
        });
      }
      return next;
    });
  }, [panelId, pickFallbackLayoutMode]);

  /** tab 切换当前文档：本地立即切换，同时把 active_doc_id 落库（刷新后回填不丢）。 */
  const onSelectCowriterDocTab = useCallback(
    (docId) => {
      const d = String(docId || "").trim();
      if (!d) return;
      setCowriterActiveDocId(d);
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      if (!cid || !api || typeof api.patchCowriterLayout !== "function") return;
      if (isCowriterCreateDraftDocId(d)) return;
      // 用 setter 读取最新 openDocIds（不改内容），避免闭包拿到过期列表。
      setCowriterOpenDocIds((prev) => {
        const serverIds = cowriterLayoutDocIdsForServer(prev);
        if (serverIds.length > 0 && serverIds.includes(d)) {
          void patchLayoutTracked({
            conversation_id: cid,
            layout_mode: "cowriter",
            doc_ids: serverIds,
            active_doc_id: d,
          });
        }
        return prev;
      });
    },
    [panelId],
  );

  /** tab 右键「关闭其他」：一次 setState 收剩 keepId（逐个 removeCowriterDoc 时 ref 未随渲染刷新，
   *  各调用基于同一份旧列表互相覆盖，对标 closeCocoderFiles 的批量语义）。 */
  const closeOtherCowriterDocs = useCallback(
    (keepId) => {
      const keep = String(keepId || "").trim();
      const prev = cowriterOpenDocIdsRef.current;
      if (!keep || !prev.includes(keep) || prev.length <= 1) return;
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      setCowriterFocusAnchor((p) => (p && p.docId !== keep ? null : p));
      setCowriterOpenDocIds([keep]);
      setCowriterActiveDocId(keep);
      if (cid && api && typeof api.patchCowriterLayout === "function") {
        const serverIds = cowriterLayoutDocIdsForServer([keep]);
        if (serverIds.length > 0) {
          void patchLayoutTracked({
            conversation_id: cid,
            layout_mode: "cowriter",
            doc_ids: serverIds,
            active_doc_id: serverIds[0],
          });
        }
      }
    },
    [panelId],
  );

  /** tab 拖拽重排：把 openDocIds[fromIndex] 移到插入位 toIndex（0..len，按原数组计）。
   *  active/preview 引用的是 docId 而非索引，无需随位置调整；仅落库新顺序（对标 reorderCocoderFiles）。 */
  const reorderCowriterDocs = useCallback(
    (fromIndex, toIndex) => {
      const prev = cowriterOpenDocIdsRef.current;
      if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex < 0 ||
        toIndex > prev.length
      )
        return;
      // 插到自己原位（自身左缝或右缝）= 顺序不变，直接忽略
      if (toIndex === fromIndex || toIndex === fromIndex + 1) return;
      const list = [...prev];
      const [moved] = list.splice(fromIndex, 1);
      list.splice(toIndex > fromIndex ? toIndex - 1 : toIndex, 0, moved);
      setCowriterOpenDocIds(list);
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      if (cid && api && typeof api.patchCowriterLayout === "function") {
        const serverIds = cowriterLayoutDocIdsForServer(list);
        if (serverIds.length > 0) {
          const activeRaw = String(cowriterActiveDocIdRef.current || "").trim();
          void patchLayoutTracked({
            conversation_id: cid,
            layout_mode: "cowriter",
            doc_ids: serverIds,
            active_doc_id: activeRaw && serverIds.includes(activeRaw) ? activeRaw : serverIds[0],
          });
        }
      }
    },
    [panelId],
  );

  /** 文档树单击：以预览方式打开（斜体临时 tab，对标 openCocoderFile 的 preview 分支）。
   *  已打开则仅激活（常驻不降级、预览维持）；已有预览 tab → 原位替换；否则追加并标记为预览。
   *  列表/active 照常落库（preview 本身不落库）。树节点即锚点文档，无需 resolveCowriterActivationTarget。 */
  const openCowriterDocAsPreview = useCallback(
    (docId) => {
      const d = String(docId || "").trim();
      if (!d) return;
      const prev = cowriterOpenDocIdsRef.current;
      const prevPreview = cowriterPreviewDocIdRef.current;
      let list = prev;
      let nextPreview = prevPreview;
      if (prev.includes(d)) {
        // 已打开：单击只激活，不改预览态
      } else if (prevPreview && prev.includes(prevPreview)) {
        list = prev.map((x) => (x === prevPreview ? d : x)); // 替换现有预览 tab（保持位置）
        nextPreview = d;
      } else {
        list = [...prev, d];
        nextPreview = d;
      }
      cowriterPreviewDocIdRef.current = nextPreview;
      setCowriterPreviewDocId(nextPreview);
      setChatLayoutMode("cowriter");
      setCowriterOpenDocIds(list);
      setCowriterActiveDocId(d);
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      if (cid && api && typeof api.patchCowriterLayout === "function") {
        const serverIds = cowriterLayoutDocIdsForServer(list);
        if (serverIds.length > 0) {
          void patchLayoutTracked({
            conversation_id: cid,
            layout_mode: "cowriter",
            doc_ids: serverIds,
            active_doc_id: serverIds.includes(d) ? d : serverIds[0],
          });
        }
      }
    },
    [panelId],
  );

  /** 预览 tab 转常驻（斜体消失）：双击 tab 标题 / 编辑文档内容 / 双击树节点。仅当 docId 正是当前预览时生效。 */
  const promoteCowriterDoc = useCallback((docId) => {
    const d = String(docId || "").trim();
    if (!d || cowriterPreviewDocIdRef.current !== d) return;
    cowriterPreviewDocIdRef.current = null;
    setCowriterPreviewDocId(null);
  }, []);

  /** 预览 id 不在打开列表（关闭 tab / 布局恢复 / 退出模式）→ 清除，避免死引用残留斜体。 */
  useEffect(() => {
    if (cowriterPreviewDocId && !cowriterOpenDocIds.includes(cowriterPreviewDocId)) {
      cowriterPreviewDocIdRef.current = null;
      setCowriterPreviewDocId(null);
    }
  }, [cowriterOpenDocIds, cowriterPreviewDocId]);

  /** tab 右键「在文件树中定位」：nonce 递增驱动 inline 抽屉树 / 宽树外置目录列展开+滚动+高亮到该文档。 */
  const revealCowriterDocInTree = useCallback((docId) => {
    const d = String(docId || "").trim();
    if (!d) return;
    cowriterTreeRevealNonceRef.current += 1;
    setCowriterTreeReveal({ docId: d, nonce: cowriterTreeRevealNonceRef.current });
  }, []);
  const clearCowriterTreeReveal = useCallback(() => setCowriterTreeReveal(null), []);
  const toggleCowriterAutoRevealInTree = useCallback(
    () => setCowriterAutoRevealInTree((v) => !v),
    [],
  );

  /** 宽树外置目录列点文档：单击（opts.preview）走预览，双击走常驻（含锚点 resolve）。 */
  const openDocFromExternalTree = useCallback(
    (docId, e, opts) => {
      const doc = typeof docId === "string" ? docId.trim() : "";
      if (!doc) return;
      if (opts && opts.preview) {
        openCowriterDocAsPreview(doc);
        return;
      }
      onActivateCowriterFromDoc(doc);
    },
    [onActivateCowriterFromDoc, openCowriterDocAsPreview],
  );

  useEffect(() => {
    if (!panelId || conversationDeleted) return;
    for (const b of currentAssistantBlocks) {
      if (b.type !== "tool" || b.tool_name !== "doc_create_from_md" || b.status !== "completed") continue;
      const idx = typeof b.index === "number" ? b.index : -1;
      if (idx < 0) continue;
      const pendingId = makeCowriterCreateDraftDocId(panelId, idx);
      const r = b.result;
      const baseKey = `${panelId}:${idx}`;
      if (r && typeof r === "object" && r.success && r.doc_id) {
        const settleKey = `${baseKey}:ok`;
        if (createDocFromMdSettledRef.current.has(settleKey)) continue;
        createDocFromMdSettledRef.current.add(settleKey);
        const realId = String(r.doc_id);
        setCowriterDraftMarkdownByDocId((prev) => {
          if (!(pendingId in prev)) return prev;
          const next = { ...prev };
          delete next[pendingId];
          return next;
        });
        setCowriterDraftTabTitleByDocId((prev) => {
          if (!(pendingId in prev)) return prev;
          const next = { ...prev };
          delete next[pendingId];
          return next;
        });
        setCowriterOpenDocIds((prev) => {
          if (prev.includes(pendingId)) return prev.map((id) => (id === pendingId ? realId : id));
          if (prev.includes(realId)) return prev;
          return [...prev, realId];
        });
        setCowriterActiveDocId((cur) => (cur === pendingId ? realId : cur));
      } else if (r && typeof r === "object" && r.success === false) {
        const settleKey = `${baseKey}:fail`;
        if (createDocFromMdSettledRef.current.has(settleKey)) continue;
        createDocFromMdSettledRef.current.add(settleKey);
        removeCowriterDoc(pendingId);
        setCowriterDraftMarkdownByDocId((prev) => {
          if (!(pendingId in prev)) return prev;
          const next = { ...prev };
          delete next[pendingId];
          return next;
        });
        setCowriterDraftTabTitleByDocId((prev) => {
          if (!(pendingId in prev)) return prev;
          const next = { ...prev };
          delete next[pendingId];
          return next;
        });
      }
    }
  }, [currentAssistantBlocks, panelId, conversationDeleted, removeCowriterDoc]);

  useEffect(() => {
    if (!panelId || conversationDeleted) return;
    for (const b of currentAssistantBlocks) {
      if (b.type !== "tool" || b.tool_name !== "doc_delete" || b.status !== "completed") continue;
      const r = b.result;
      if (!r || typeof r !== "object") continue;
      const deletedRaw = r.deleted;
      if (!Array.isArray(deletedRaw) || deletedRaw.length === 0) continue;
      const idx = typeof b.index === "number" ? b.index : -1;
      const settleKey =
        idx >= 0 ? `${panelId}:${idx}:doc_delete` : `${panelId}:doc_delete:${JSON.stringify(deletedRaw)}`;
      if (deleteDocCowriterSettledRef.current.has(settleKey)) continue;
      deleteDocCowriterSettledRef.current.add(settleKey);
      const ids = [...new Set(deletedRaw.map((x) => String(x || "").trim()).filter(Boolean))];
      for (const docId of ids) {
        removeCowriterDoc(docId);
      }
    }
  }, [currentAssistantBlocks, panelId, conversationDeleted, removeCowriterDoc]);

  /** 收起整个左侧工作区，恢复单列聊天（floating bar 的 X）。清空所有 mode 的打开项。 */
  const exitLeftPaneLayout = useCallback(() => {
    const cid = String(panelId || "").trim();
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    setChatLayoutMode("default");
    setCowriterOpenDocIds([]);
    setCowriterActiveDocId(null);
    setCoplannerOpenProjectIds([]);
    setCoplannerActiveProjectId(null);
    setCocoderOpenProjectIds([]);
    setCocoderActiveProjectId(null);
    setCobrowserOpen(false);
    setCowriterFocusAnchor(null);
    setCowriterDraftMarkdownByDocId({});
    setCowriterDraftTabTitleByDocId({});
    if (cid && api && typeof api.patchCowriterLayout === "function") {
      void patchLayoutTracked({ conversation_id: cid, layout_mode: "default" });
    }
  }, [panelId]);

  /** 仅退出 coplanner 模式：清空 coplanner 前端状态 + 把该 mode slot 落库为 default，
   *  不动 cowriter/cocoder（per-mode 分桶天然隔离）。关最后一个项目 / coplanner pane X 兜底走这。 */
  const exitCoplannerMode = useCallback(() => {
    const cid = String(panelId || "").trim();
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    setChatLayoutMode(pickFallbackLayoutMode("coplanner"));
    // 注意：不在此处 setCoplannerOpenProjectIds([])。调用方（closeCoplannerProject 的
    // updater 返回空数组 / closeCoplannerActiveProject 仅在列表已空时调用）负责清空，
    // 避免在 setCoplannerOpenProjectIds 的 updater 内再触发一次 set 造成批处理竞争。
    setCoplannerActiveProjectId(null);
    if (cid && api && typeof api.patchCowriterLayout === "function") {
      void patchLayoutTracked({ conversation_id: cid, layout_mode: "default" });
    }
  }, [panelId, pickFallbackLayoutMode]);

  /** Cocoder pane 右上角 X：cocoder 仍是占位功能，无「关当前文件」细粒度逻辑，直接退出模式：
   *  清空 cocoder 前端状态 + 只清 cocoder 子桶（不动 cowriter/coplanner）。 */
  const closeCocoderMode = useCallback(() => {
    const cid = String(panelId || "").trim();
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    setChatLayoutMode(pickFallbackLayoutMode("cocoder"));
    setCocoderOpenProjectIds([]);
    setCocoderActiveProjectId(null);
    setCocoderOpenFileKeys([]);
    setCocoderActiveFileKey(null);
    // 终端面板一并清空（不 kill：与关窗同语义，只 detach，shell 由执行端 TTL 兜底）。
    setCocoderTermKeys([]);
    cocoderTermKeysRef.current = [];
    setCocoderTermNames({});
    cocoderTermNamesRef.current = {};
    setCocoderActiveTermKey(null);
    cocoderActiveTermKeyRef.current = null;
    setCocoderExitedTermKeys([]);
    setCocoderTermGoneInfo({});
    cocoderTermReactivateRef.current = {};
    cocoderTermPendingReactivateRef.current = {};
    setCocoderPreviewFileKey(null);
    cocoderPreviewFileKeyRef.current = null;
    setCocoderExpandedKeys([]);
    cocoderExpandedKeysRef.current = [];
    setCocoderAddOpen(false);
    // git tab 与文件 tab 同住 cocoderOpenFileKeys，已随上面 setCocoderOpenFileKeys([]) 一并清空。
    if (cid && api && typeof api.patchCowriterLayout === "function") {
      // 明确指定 layout_mode=cocoder 且不带 project_ids → 服务端 pop 掉 cocoder 子桶。
      // 不用 layout_mode=default：那样服务端是 pop「当前 active_mode」子桶，active 若已被别处切成
      // cowriter/coplanner 会误清别的 mode 的保存态。
      void patchLayoutTracked({ conversation_id: cid, layout_mode: "cocoder" });
    }
  }, [panelId, pickFallbackLayoutMode]);

  /**
   * Cobrowser（内建浏览器左栏）入口：进入 cobrowser 模式（标签由主进程按 conversationId 分组，
   * 不需前端维护打开项）。落库 active_mode=cobrowser（mode_only：只切 active_mode，不碰其它 mode 子桶）。
   */
  const handleOpenCobrowserFromComposer = useCallback(() => {
    const cid = String(panelId || "").trim();
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    cobrowserLocallyCollapsedRef.current = false;
    setCobrowserLocallyCollapsedConvId("");
    cobrowserLocalCollapseReturnRef.current = null;
    setWorkspaceMinimized(false);
    setCobrowserOpen(true);
    setChatLayoutMode("cobrowser");
    if (cid && api && typeof api.patchCowriterLayout === "function") {
      void patchLayoutTracked({ conversation_id: cid, layout_mode: "cobrowser", mode_only: true });
    }
  }, [panelId, setWorkspaceMinimized]);

  /** 聊天里点普通 http(s) 链接 → 在**本对话**的内建浏览器里开（主进程接住 window.open 后经
   *  externalUrlRouter 交到这里；见 main/externalUrlGuard.js）。
   *    · v2 走与「＋」相同的 /shared_tabs/open：服务端原子创建共享身份并更新共享选中态，再推实体；
   *      旧执行端才回退 /windows/open。落点固定**本机**执行端——链接是纯 URL、没有设备信息，人就在这台前面；
   *    · 已经在浏览器模式：只多一个标签（它会成为前台标签），不动布局；不在 → 切过去（没开过就先开）；
   *    · 本机没有在线的浏览器执行端 / 服务器没接受 → 返回 false，路由层退回系统浏览器，这里飘一句说明。
   *  返回 Promise<boolean>：true = 已在内建浏览器里开。 */
  const openUrlInCobrowser = useCallback(
    async (url) => {
      const cid = String(panelId || "").trim();
      const base = String(session?.server_base_url || "").replace(/\/+$/, "");
      const tok = String(session?.access_token || "").trim();
      const localId = String(session?.device_id || "").trim();
      if (!cid || !base || !tok || !localId || disableLeftPane) return false;
      const toast = (msg) => {
        setCocoderRefToast(msg);
        if (cocoderRefToastTimerRef.current) clearTimeout(cocoderRefToastTimerRef.current);
        cocoderRefToastTimerRef.current = setTimeout(() => setCocoderRefToast(null), 3200);
      };
      let local = null;
      try {
        const devices = await cocoderListDevices({ session });
        local = devices.find((d) => d.deviceId === localId) || null;
      } catch (_e) {
        local = null;
      }
      if (!(local && local.online && Array.isArray(local.capabilities) && local.capabilities.includes("executor.browser"))) {
        toast("本机执行端未在线，链接已用系统浏览器打开");
        return false;
      }
      try {
        const request = conversationLinkOpenRequest(
          local,
          cid,
          localId,
          url,
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random()}`,
        );
        const res = await fetch(`${base}${request.endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify(request.body),
        });
        if (!res.ok) {
          toast("内建浏览器没接受这个链接，已用系统浏览器打开");
          return false;
        }
      } catch (_e) {
        toast("网络不通，链接已用系统浏览器打开");
        return false;
      }
      if (chatLayoutModeRef.current !== "cobrowser") handleOpenCobrowserFromComposer();
      else setWorkspaceMinimized(false);
      return true;
    },
    [panelId, session, disableLeftPane, handleOpenCobrowserFromComposer, setWorkspaceMinimized],
  );
  // 只有活跃的那个面板接外链（其它面板 display:none 藏着，链接不可能从它们点出来）
  useEffect(() => {
    if (!isActive) return undefined;
    return registerActiveUrlOpener({ id: String(panelId || ""), open: openUrlInCobrowser });
  }, [isActive, panelId, openUrlInCobrowser]);

  /** Cobrowser pane X：退出浏览器模式，回退到其它仍有打开项的 mode（或 default）。前端不销毁标签组，
   *  切回即恢复；用户若要彻底释放标签用 destroyGroup（这里只清模式，保活登录态与页面）。 */
  const closeCobrowserMode = useCallback(() => {
    const cid = String(panelId || "").trim();
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    const previous = beforeCobrowserModeRef.current;
    const available = (previous === "cowriter" && cowriterOpenDocIdsRef.current.length > 0) ||
      (previous === "coplanner" && coplannerOpenProjectIdsRef.current.length > 0) ||
      (previous === "cocoder" && cocoderOpenProjectIdsRef.current.length > 0);
    const next = available ? previous : pickFallbackLayoutMode("cobrowser");
    cobrowserLocallyCollapsedRef.current = false;
    setCobrowserLocallyCollapsedConvId("");
    cobrowserLocalCollapseReturnRef.current = null;
    setCobrowserOpen(false);
    setChatLayoutMode(next);
    if (cid && api && typeof api.patchCowriterLayout === "function") {
      // Remove only the mode slot, then persist the chosen return mode. Tab meta is untouched.
      void (async () => {
        await patchLayoutTracked({ conversation_id: cid, layout_mode: "cobrowser" });
        if (next !== "default" && chatLayoutModeRef.current === next) {
          await patchLayoutTracked({ conversation_id: cid, layout_mode: next, mode_only: true });
        }
      })();
    }
  }, [panelId, pickFallbackLayoutMode]);

  /** Purely local collapse when every CoBrowser tab in this conversation moved to an aux window:
   *  preserves other collaborative editors (CoWriter/CoPlanner/CoCoder) and NEVER writes server layout. */
  const localCollapseCobrowserEmpty = useCallback(
    ({ fallbackMode = null } = {}) => {
      const cid = String(panelId || "").trim();
      if (!cid) return;
      cobrowserLocallyCollapsedRef.current = true;
      setCobrowserLocallyCollapsedConvId(cid);
      if (chatLayoutModeRef.current === "cobrowser") {
        const next = fallbackMode || pickFallbackLayoutMode("cobrowser");
        cobrowserLocalCollapseReturnRef.current = { convId: cid, switchedTo: next };
        setChatLayoutMode(next);
      }
    },
    [panelId, pickFallbackLayoutMode],
  );

  /** Purely local restore when a CoBrowser tab for this conversation is reclaimed from an aux window:
   *  never writes server cowriter_layout and never hijacks a background conversation or an explicitly
   *  switched editor mode. */
  const localRestoreCobrowserFromAux = useCallback(
    ({ activateInMain = false } = {}) => {
      const cid = String(panelId || "").trim();
      if (!cid) return;
      const autoReturn = cobrowserLocalCollapseReturnRef.current;
      cobrowserLocalCollapseReturnRef.current = null;
      cobrowserLocallyCollapsedRef.current = false;
      setCobrowserLocallyCollapsedConvId((prev) => (prev === cid ? "" : prev));
      setCobrowserOpen(true);
      if (!isActiveRef.current) return;
      const curMode = chatLayoutModeRef.current;
      const canLocallyShowBrowser =
        curMode === "cobrowser" ||
        curMode === "default" ||
        (autoReturn && autoReturn.convId === cid && curMode === autoReturn.switchedTo);
      if (activateInMain && canLocallyShowBrowser) {
        setWorkspaceMinimized(false);
        if (curMode !== "cobrowser") setChatLayoutMode("cobrowser");
      }
    },
    [panelId, setWorkspaceMinimized],
  );

  useEffect(() => {
    const auxApi = typeof window !== "undefined" ? window.flopsCore?.auxWorkspace : null;
    const cid = String(panelId || "").trim();
    if (!cid || disableLeftPane || !auxApi || typeof auxApi.onGlobalState !== "function") return undefined;
    return auxApi.onGlobalState((st) => {
      if (!st || !Array.isArray(st.reclaimedItems) || st.reclaimedItems.length === 0) return;
      const mine = st.reclaimedItems.filter((item) => item && String(item.ownerConversationId) === cid);
      const hit = mine.some((item) => item.kind === "cobrowser");
      if (hit) {
        const prefKey = String(st.preferredActiveItemByConv?.[cid] || st.preferredActiveItemKey || "").trim();
        const preferredInConv = prefKey ? mine.find((item) => item.itemKey === prefKey) : null;
        const shouldActivateBrowser =
          Boolean(st.activateInMain) && (!preferredInConv || preferredInConv.kind === "cobrowser");
        localRestoreCobrowserFromAux({ activateInMain: shouldActivateBrowser });
      }
    });
  }, [panelId, disableLeftPane, localRestoreCobrowserFromAux]);

  // Register this conversation panel as the management-tab host so requests from auxiliary
  // windows (passwords/settings/history/permissions/site-data/proxy) can uncollapse a locally
  // collapsed CoBrowser pane or switch locally to CoBrowser WITHOUT closing any existing
  // collaborative editors (CoWriter/CoCoder/CoPlanner) or mutating server layout/webpages.
  const conversationDeletedRef = useRef(conversationDeleted);
  conversationDeletedRef.current = conversationDeleted;
  const hasPaneSessionForMgmt =
    !disableLeftPane &&
    String(session?.access_token || "").trim().length > 0 &&
    String(session?.server_base_url || "").trim().length > 0;
  const hasPaneSessionForMgmtRef = useRef(hasPaneSessionForMgmt);
  hasPaneSessionForMgmtRef.current = hasPaneSessionForMgmt;

  const revealCobrowserForManagementTab = useCallback(() => {
    const cid = String(panelId || "").trim();
    if (!cid) {
      return { ok: false, reason: "no_conversation", userMessage: "当前对话尚未就绪，无法打开管理页。" };
    }
    if (conversationDeletedRef.current) {
      return { ok: false, reason: "conversation_deleted", userMessage: "该对话已被删除，无法打开管理页。" };
    }
    if (disableLeftPane) {
      return { ok: false, reason: "left_pane_disabled", userMessage: "当前视图不支持打开浏览器管理页。" };
    }
    if (!hasPaneSessionForMgmtRef.current) {
      return { ok: false, reason: "no_session", userMessage: "当前未登录或会话未就绪，无法打开管理页。" };
    }
    if (bootLoadingRef.current || !loadedRef.current || !isActiveRef.current) {
      return { ok: true, deferred: true };
    }
    cobrowserLocallyCollapsedRef.current = false;
    setCobrowserLocallyCollapsedConvId((prev) => (prev === cid ? "" : prev));
    cobrowserLocalCollapseReturnRef.current = null;
    setWorkspaceMinimized(false);
    setCobrowserOpen(true);
    if (chatLayoutModeRef.current !== "cobrowser") {
      setChatLayoutMode("cobrowser");
    }
    return { ok: true };
  }, [panelId, disableLeftPane, setWorkspaceMinimized]);

  useEffect(() => {
    const cid = String(panelId || "").trim();
    // Never let a disableLeftPane panel (e.g. ProjectChatDock sidebar card) claim or
    // overwrite the real conversation's management-tab host slot.
    if (!cid || disableLeftPane) return undefined;
    const unregister = registerCobrowserManagementHost(cid, {
      revealForManagementTab: revealCobrowserForManagementTab,
    });
    const managementBridge = typeof window !== "undefined" ? window.cobrowserManagement : null;
    const offDirect =
      managementBridge && typeof managementBridge.onOpenTab === "function"
        ? managementBridge.onOpenTab((payload) => {
            if (hasTopLevelManagementRouter()) return;
            const targetCid = String(payload?.conversationId || "").trim();
            if (targetCid && targetCid !== cid) return;
            const sendAck = (result) => {
              if (!result?.requestId) return;
              void Promise.resolve()
                .then(() => coreApi?.browser?.command?.("management.openAck", result, targetCid || cid))
                .catch(() => {});
            };
            dispatchCobrowserManagementOpen(
              { ...payload, conversationId: targetCid || cid },
              { sendAck },
            );
          })
        : null;
    return () => {
      offDirect?.();
      unregister?.();
    };
  }, [panelId, disableLeftPane, coreApi, revealCobrowserForManagementTab]);

  // Deferred management-tab replay runs below once showDocLayoutReady + loadedRef commit.

  /* 会话面板卸载时**不再销毁**本对话的浏览器窗口。
   *
   * 浏览器窗口是 executor 上的资源，归属**对话**（agent 的工作上下文），不归属这个面板。
   * 面板只是消费者之一（另有 agent 的 local_browser_* 工具、其它设备的中继查看）。
   * 旧实现在这里调 destroyGroup —— 人类关掉会话面板，就把 agent 正在用的窗口连页面带登录态
   * 一起拆了，而 agent 完全不知情（下次调用会被静默补一个空白窗口）。
   *
   * 现在的回收路径只有三条：agent/用户显式关闭标签、对话被永久删除（下面那个 effect）、
   * 主进程 idle-TTL 兜底（browserView.js 的 gcSweep，判据是最后一次真实使用）。
   * UI 的挂载/卸载只影响引用计数，由 CobrowserPane 的 attachUI/detachUI 负责。 */

  /** 会话被删除：销毁其浏览器窗口组 + 清该对话独立分区的持久化存储（登录态）。
   *  普通关闭/切走走 destroyGroup（保留分区登录态，切回可复用）；永久删除才清存储。 */
  useEffect(() => {
    if (!conversationDeleted) return;
    try {
      const b = typeof window !== "undefined" && window.flopsCore ? window.flopsCore.browser : null;
      if (b && typeof b.clearConversationStorage === "function") b.clearConversationStorage(String(panelId || ""));
      else if (b && typeof b.destroyGroup === "function") b.destroyGroup(String(panelId || ""));
    } catch (_e) {}
  }, [conversationDeleted, panelId]);

  /** 移除一个根目录：移除后若没有真根了（cocoder 不保留空状态）→ 退出 cocoder 模式；否则更新列表 + 落库。 */
  const removeCocoderRoot = useCallback(
    (id) => {
      const remaining = cocoderOpenProjectIdsRef.current.filter(
        (x) => x !== id && x !== "cocoder" && String(x).includes(":"),
      );
      if (remaining.length === 0) {
        closeCocoderMode();
        return;
      }
      // 该根下已打开的文件（含 git 窗口 tab）一并关闭（根移除后无从访问）。
      const { deviceId: rmDev, path: rmPath } = parseRootId(id);
      const underRemoved = (fileKey) => {
        if (performanceTabDevice(fileKey)) return false;
        const parsed = isGitTabKey(fileKey)
          ? parseGitTabKey(fileKey)
          : isLensTabKey(fileKey)
            ? parseLensTabKey(fileKey)
            : parseRootId(fileKey);
        if (!parsed) return false;
        return parsed.deviceId === rmDev && String(parsed.path).startsWith(rmPath);
      };
      const prunedFiles = cocoderOpenFileKeysRef.current.filter((k) => !underRemoved(k));
      const prevActive = cocoderActiveFileKeyRef.current;
      const nextActiveFile = prevActive && prunedFiles.includes(prevActive) ? prevActive : prunedFiles[0] || null;
      // 预览 tab 随根一起被剔除时清掉，避免残留指向已关闭文件的死 key。
      const prevPreview = cocoderPreviewFileKeyRef.current;
      if (prevPreview && !prunedFiles.includes(prevPreview)) {
        cocoderPreviewFileKeyRef.current = null;
        setCocoderPreviewFileKey(null);
      }
      // 该根下的展开 nodeKey（deviceId\0absPath）一并剔除，避免落库残留指向已关闭根的死键。
      const prunedExpanded = cocoderExpandedKeysRef.current.filter((k) => {
        const nb = k.indexOf("\u0000"); // nodeKey 分隔符：null byte（deviceId\0absPath）
        if (nb < 0) return true;
        return !(k.slice(0, nb) === rmDev && String(k.slice(nb + 1)).startsWith(rmPath));
      });
      cocoderExpandedKeysRef.current = prunedExpanded;
      setCocoderExpandedKeys(prunedExpanded);
      setCocoderOpenProjectIds((prev) => {
        const list = prev.filter((x) => x !== id);
        persistCocoderLayout(list, list[list.length - 1] || null, prunedFiles, nextActiveFile);
        return list;
      });
      setCocoderOpenFileKeys(prunedFiles);
      setCocoderActiveFileKey(nextActiveFile);
    },
    [closeCocoderMode, persistCocoderLayout],
  );

  /** 打开/激活一个文件（file key = deviceId:absPath）。已打开则仅激活，否则加入列表并激活。落库文件列表。
   *  opts.preview（树中单击）：以预览方式打开——已有预览 tab 则原位替换（不新增）；该 tab 标签斜体。
   *  不带 preview（双击 / 代码引用 pill 等）打开当前预览文件 → 转常驻。已常驻的文件单击只激活、不降级为预览。 */
  const openCocoderFile = useCallback(
    ({ deviceId, path } = {}, { preview = false } = {}) => {
      const dev = String(deviceId || "").trim();
      const p = String(path || "").trim();
      if (!dev || !p) return;
      const key = rootIdFor(dev, p);
      if (!key.includes(":")) return;
      const prev = cocoderOpenFileKeysRef.current;
      const prevPreview = cocoderPreviewFileKeyRef.current;
      let list = prev;
      let nextPreview = prevPreview;
      if (prev.includes(key)) {
        if (!preview && key === prevPreview) nextPreview = null; // 非预览方式再开当前预览 → 转常驻
      } else if (preview && prevPreview && prev.includes(prevPreview)) {
        list = prev.map((x) => (x === prevPreview ? key : x)); // 替换现有预览 tab（保持位置）
        nextPreview = key;
      } else {
        list = [...prev, key];
        if (preview) nextPreview = key;
      }
      cocoderPreviewFileKeyRef.current = nextPreview;
      setCocoderPreviewFileKey(nextPreview);
      setCocoderOpenFileKeys(list);
      setCocoderActiveFileKey(key);
      persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, list, key);
    },
    [persistCocoderLayout],
  );
  /** 预览 tab 转常驻（斜体消失）：双击 tab 标题 / 编辑器内容被编辑时调用。仅当 key 正是当前预览时生效。 */
  const promoteCocoderPreview = useCallback(
    (key) => {
      const k = String(key || "").trim();
      if (!k || cocoderPreviewFileKeyRef.current !== k) return;
      cocoderPreviewFileKeyRef.current = null;
      setCocoderPreviewFileKey(null);
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        cocoderActiveFileKeyRef.current,
      );
    },
    [persistCocoderLayout],
  );
  /** 关闭一个文件 tab：从列表移除；关的是 active → 切相邻（优先后一个）。关到空不退出 cocoder（仅关最后一个 root 才退）。 */
  const closeCocoderFile = useCallback(
    (key) => {
      const k = String(key || "").trim();
      if (!k) return;
      const prev = cocoderOpenFileKeysRef.current;
      const idx = prev.indexOf(k);
      if (idx < 0) return;
      const list = prev.filter((x) => x !== k);
      let nextActive = cocoderActiveFileKeyRef.current;
      if (nextActive === k) nextActive = list[idx] || list[idx - 1] || list[0] || null;
      if (cocoderPreviewFileKeyRef.current === k) {
        cocoderPreviewFileKeyRef.current = null;
        setCocoderPreviewFileKey(null);
      }
      setCocoderOpenFileKeys(list);
      setCocoderActiveFileKey(nextActive);
      persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, list, nextActive);
    },
    [persistCocoderLayout],
  );
  /** 批量关闭文件 tab（右键菜单：关闭其他/右侧/左侧/全部）。必须一次 setState 移除全部 key：
   *  逐个调 closeCocoderFile 时同一事件里 ref 尚未随渲染刷新，各调用基于同一份旧列表互相覆盖，只剩最后一次生效。 */
  const closeCocoderFiles = useCallback(
    (keys) => {
      const drop = new Set(
        (Array.isArray(keys) ? keys : []).map((k) => String(k || "").trim()).filter(Boolean),
      );
      if (drop.size === 0) return;
      const prev = cocoderOpenFileKeysRef.current;
      const list = prev.filter((x) => !drop.has(x));
      if (list.length === prev.length) return;
      let nextActive = cocoderActiveFileKeyRef.current;
      if (nextActive && !list.includes(nextActive)) {
        // 对齐单个关闭的语义：从原 active 位置向后找第一个存活项，否则向前找。
        const idx = prev.indexOf(nextActive);
        nextActive =
          prev.slice(idx + 1).find((x) => !drop.has(x)) ||
          prev.slice(0, Math.max(idx, 0)).reverse().find((x) => !drop.has(x)) ||
          null;
      }
      if (drop.has(cocoderPreviewFileKeyRef.current)) {
        cocoderPreviewFileKeyRef.current = null;
        setCocoderPreviewFileKey(null);
      }
      setCocoderOpenFileKeys(list);
      setCocoderActiveFileKey(nextActive);
      persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, list, nextActive);
    },
    [persistCocoderLayout],
  );
  /** 点文件 tab 切换 active：仅改 active + 落库 active_file。 */
  const selectCocoderFile = useCallback(
    (key) => {
      const k = String(key || "").trim();
      if (!k || !cocoderOpenFileKeysRef.current.includes(k)) return;
      setCocoderActiveFileKey(k);
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        k,
      );
    },
    [persistCocoderLayout],
  );

  /** 新开终端的初始 cwd（termId → 绝对路径）。仅新建时用一次：执行端 spawn PTY 后 cwd 归 shell 管，
   *  reattach 不需要；刻意不持久化，重启后空 map 走 reattach/默认目录即可。 */
  const cocoderTermCwdRef = useRef({});
  /** 新开一个交互式终端（真终端：执行端 PTY，经云端 WS 中继），落到底部终端面板。
   *  (deviceId, cwd)：树菜单「在此路径打开终端」按根传入；deviceId 缺省时（面板「+」按钮）
   *  依次回退：当前激活终端的设备 → 当前激活文件 tab 的设备 → 第一个 root 的设备。 */
  const openCocoderTerminal = useCallback((deviceId, cwd) => {
    let dev = String(deviceId || "");
    if (!dev) {
      const activeTerm = String(cocoderActiveTermKeyRef.current || "").trim();
      if (activeTerm) dev = parseTerminalKey(activeTerm)?.deviceId || "";
    }
    if (!dev) {
      const activeKey = String(cocoderActiveFileKeyRef.current || "").trim();
      // active tab 可能是 git 窗口 / 磁盘透镜：其 key 也编码了真实 deviceId，走对应 parse 取回（勿用 parseRootId 会拿到 "git"/"lens"）。
      if (activeKey)
        dev =
          performanceTabDevice(activeKey) || (isGitTabKey(activeKey)
            ? parseGitTabKey(activeKey)?.deviceId
            : isLensTabKey(activeKey)
              ? parseLensTabKey(activeKey)?.deviceId
              : parseRootId(activeKey).deviceId) || "";
    }
    if (!dev) {
      const firstRoot = (cocoderOpenProjectIdsRef.current || []).find(
        (id) => id !== "cocoder" && String(id).includes(":"),
      );
      if (firstRoot) dev = parseRootId(firstRoot).deviceId;
    }
    if (!dev) return;
    const termId = newTerminalId();
    const initialCwd = String(cwd || "").trim();
    if (initialCwd) cocoderTermCwdRef.current[termId] = initialCwd;
    // 亲手新建的才发创建通行证（其余 tab 一律 attach_only，见 cocoderTermCreatableRef 注释）
    cocoderTermCreatableRef.current.add(termId);
    const key = terminalKeyFor(dev, termId);
    // 自动命名「终端 N」：N = 现存终端有效名（含旧无名 tab 的位置兜底名）里最大编号 + 1。
    // 不用纯 ref 计数：刷新后 ref 归零会撞名；从现存名推导天然接续且跳过用户自定义名。
    let maxN = 0;
    cocoderTermKeysRef.current.forEach((k2, i) => {
      const nm = cocoderTermNamesRef.current[k2] || (i > 0 ? `终端 ${i + 1}` : "终端");
      const m = /^终端(?:\s*(\d+))?$/.exec(nm);
      if (m) maxN = Math.max(maxN, m[1] ? parseInt(m[1], 10) : 1);
    });
    const nextNames = { ...cocoderTermNamesRef.current, [key]: `终端 ${maxN + 1}` };
    const list = [...cocoderTermKeysRef.current, key];
    // 同步写 ref：persistCocoderLayout 内部读 term keys/names ref，等渲染刷新会拿旧值。
    cocoderTermKeysRef.current = list;
    setCocoderTermKeys(list);
    cocoderTermNamesRef.current = nextNames;
    setCocoderTermNames(nextNames);
    cocoderActiveTermKeyRef.current = key;
    setCocoderActiveTermKey(key);
    persistCocoderLayout(
      cocoderOpenProjectIdsRef.current,
      cocoderActiveProjectIdRef.current,
      cocoderOpenFileKeysRef.current,
      cocoderActiveFileKeyRef.current,
    );
  }, [persistCocoderLayout]);

  /** 文件树根菜单「Git Graph」：以一条普通 tab 打开 git-util-ui-core 面板（git:{deviceId}:{absPath}）。
   *  同一仓库已开则复用该 tab、切换到它（不新增）；否则追加到 tab 列表末尾并激活。落库 open_files。 */
  const openCocoderGitGraph = useCallback(
    (deviceId, path) => {
      const dev = String(deviceId || "").trim();
      const p = String(path || "").trim();
      if (!dev || !p) return;
      const key = gitTabKeyFor(dev, p);
      const prev = cocoderOpenFileKeysRef.current;
      const list = prev.includes(key) ? prev : [...prev, key];
      setCocoderOpenFileKeys(list);
      setCocoderActiveFileKey(key);
      persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, list, key);
    },
    [persistCocoderLayout],
  );
  /** git 视图头部的关闭按钮：git 视图只为当前激活 tab 渲染，故关的就是当前激活的 git tab（走文件 tab 同款关闭）。 */
  const closeCocoderGitGraph = useCallback(() => {
    const k = String(cocoderActiveFileKeyRef.current || "").trim();
    if (k && isGitTabKey(k)) closeCocoderFile(k);
  }, [closeCocoderFile]);

  /** 文件树目录菜单「磁盘透镜」→ 以一条普通 tab 打开 treemap 面板。新开（右键的目录此前没有
   *  对应 tab）一律走待确认态 key（lensp:{deviceId}:{absPath}）——CocoderDiskLensView 挂载即
   *  自动弹「选择扫描目标」弹窗，而非直接续扫；用户确认后 confirmCocoderDiskLensTarget 把 tab
   *  key 换成已确认态。已开的 tab（待确认或已确认，两种态都要认）直接复用切换、不重新弹窗/
   *  不建重复 tab——这是「关闭 tab 再重开」与「同一 tab 内再次右键同目录」的分野：前者 key
   *  已经随关闭被清出列表，故下面两个 includes 都会落空，走「新开」分支重新弹窗。 */
  const openCocoderPerformance = useCallback((deviceId) => {
    if (!deviceId) return;
    const key = performanceTabKey(deviceId);
    const previous = cocoderOpenFileKeysRef.current;
    const open = previous.includes(key) ? previous : [...previous, key];
    setCocoderOpenFileKeys(open);
    setCocoderActiveFileKey(key);
    persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, open, key);
  }, [persistCocoderLayout]);

  const openCocoderDiskLens = useCallback(
    (deviceId, path) => {
      const dev = String(deviceId || "").trim();
      const p = String(path || "").trim();
      if (!dev || !p) return;
      const confirmedKey = lensTabKeyFor(dev, p);
      const pendingKey = lensPendingTabKeyFor(dev, p);
      const prev = cocoderOpenFileKeysRef.current;
      const key = prev.includes(confirmedKey) ? confirmedKey : prev.includes(pendingKey) ? pendingKey : pendingKey;
      const list = prev.includes(key) ? prev : [...prev, key];
      setCocoderOpenFileKeys(list);
      setCocoderActiveFileKey(key);
      persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, list, key);
    },
    [persistCocoderLayout],
  );
  /** 磁盘透镜视图头部的关闭按钮：只为当前激活 tab 渲染，故关的就是当前激活的 lens tab。 */
  const closeCocoderDiskLens = useCallback(() => {
    const k = String(cocoderActiveFileKeyRef.current || "").trim();
    if (k && isLensTabKey(k)) closeCocoderFile(k);
  }, [closeCocoderFile]);
  /** 「选择扫描目标」弹窗确认（首次开 tab 自动弹出 / 顶栏「重新选择根目录」主动重开）：把
   *  oldKey（待确认态或已确认态，都可能）换成 confirmedKey = lens:{dev}:{absPath}——确认的
   *  目标未必等于右键原路径（用户可在弹窗里改），所以不能简单去掉 lensp: 前缀了事，必须整个
   *  重算。换成的 confirmedKey 若与列表里另一条已存在的 tab 撞了（重选到了一个已经开着的
   *  目录），丢弃这条（避免同目标开两条 tab），直接切到已存在那条。落库后下次刷新，这条 tab
   *  会恢复成已确认态、直接续扫，不再弹窗。 */
  const confirmCocoderDiskLensTarget = useCallback(
    (oldKey, deviceId, path) => {
      const ok = String(oldKey || "").trim();
      const dev = String(deviceId || "").trim();
      const p = String(path || "").trim();
      if (!ok || !dev || !p) return;
      const prev = cocoderOpenFileKeysRef.current;
      if (!prev.includes(ok)) return; // 确认送达前这条 tab 已被关闭（竞态）：忽略
      const confirmedKey = lensTabKeyFor(dev, p);
      const collides = confirmedKey !== ok && prev.includes(confirmedKey);
      const list = collides ? prev.filter((k) => k !== ok) : prev.map((k) => (k === ok ? confirmedKey : k));
      setCocoderOpenFileKeys(list);
      setCocoderActiveFileKey(confirmedKey);
      persistCocoderLayout(cocoderOpenProjectIdsRef.current, cocoderActiveProjectIdRef.current, list, confirmedKey);
    },
    [persistCocoderLayout],
  );

  /** 点终端面板 tab 切换激活终端：同步写 ref 并落库 active_term（重开会话恢复到同一个终端）。 */
  const selectCocoderTerminal = useCallback(
    (key) => {
      const k = String(key || "").trim();
      if (!k || !cocoderTermKeysRef.current.includes(k)) return;
      if (cocoderActiveTermKeyRef.current === k) return; // 同值：不重复落库
      cocoderActiveTermKeyRef.current = k;
      setCocoderActiveTermKey(k);
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        cocoderActiveFileKeyRef.current,
      );
    },
    [persistCocoderLayout],
  );

  /** 首次恢复布局时的一次性离线纠正：Cocoder 布局从上次会话恢复（active file/term 取自
   *  layout.cocoder.active_file / active_term）后，若那台执行端此时已离线，把激活项纠正到
   *  第一个仍在线设备的 tab，避免停在刚恢复就盖死的 tab 上。
   *  只发生这一次（cocoderDevicesLoaded 首次为 true 时）；之后用户手动切到离线 tab 不再自动切走，
   *  离线 tab 由全屏遮罩呈现，用户可自行决定。 */
  const cocoderInitialRestoreSwitchRef = useRef(false);
  useEffect(() => {
    if (cocoderInitialRestoreSwitchRef.current) return;
    if (!cocoderDevicesLoaded) return; // 设备列表未就绪：等首拉完成再纠正（不误判）
    cocoderInitialRestoreSwitchRef.current = true; // 无论有无可纠正项，只跑一次
    // 文件 tab：恢复出的 active 若设备离线 → 切到第一个在线文件 tab
    const activeFileKey = String(cocoderActiveFileKey || "").trim();
    if (activeFileKey) {
      const af = cocoderOpenFiles.find((f) => f.key === activeFileKey);
      if (af && af.deviceId && cocoderOfflineDeviceIds.has(af.deviceId)) {
        const liveFile = cocoderOpenFiles.find((f) => f.deviceId && !cocoderOfflineDeviceIds.has(f.deviceId));
        if (liveFile) selectCocoderFile(liveFile.key);
      }
    }
    // 终端：恢复出的 active 若设备离线 → 切到第一个在线终端
    const activeTermKey = String(cocoderActiveTermKey || "").trim();
    if (activeTermKey) {
      const at = cocoderTerminals.find((t) => t.key === activeTermKey);
      if (at && at.deviceId && cocoderOfflineDeviceIds.has(at.deviceId)) {
        const liveTerm = cocoderTerminals.find((t) => t.deviceId && !cocoderOfflineDeviceIds.has(t.deviceId));
        if (liveTerm) selectCocoderTerminal(liveTerm.key);
      }
    }
  }, [cocoderDevicesLoaded, cocoderOfflineDeviceIds, cocoderOpenFiles, cocoderActiveFileKey,
      cocoderTerminals, cocoderActiveTermKey, selectCocoderFile, selectCocoderTerminal]);

  /** 终端列表里双击名称改名：更新名字表 + 落库（名字编码进 term key 持久化）。空名 = 取消不生效。 */
  const renameCocoderTerminal = useCallback(
    (key, rawName) => {
      const k = String(key || "").trim();
      if (!k || !cocoderTermKeysRef.current.includes(k)) return;
      const name = String(rawName || "").trim().slice(0, 64);
      if (!name || cocoderTermNamesRef.current[k] === name) return;
      const nextNames = { ...cocoderTermNamesRef.current, [k]: name };
      cocoderTermNamesRef.current = nextNames;
      setCocoderTermNames(nextNames);
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        cocoderActiveFileKeyRef.current,
      );
    },
    [persistCocoderLayout],
  );

  /** 关闭一个终端 tab = 明确销毁执行端 shell（先 term_kill 再摘 tab）；与切走/关窗只 detach 区分。
   *  关的是激活项 → 切相邻（优先后一个）。 */
  const closeCocoderTerminal = useCallback(
    (key) => {
      const k = String(key || "").trim();
      const prev = cocoderTermKeysRef.current;
      const idx = prev.indexOf(k);
      if (idx < 0) return;
      killTerminalClient(parseTerminalKey(k)?.termId);
      delete cocoderTermPendingReactivateRef.current[k];
      const list = prev.filter((x) => x !== k);
      cocoderTermKeysRef.current = list;
      setCocoderTermKeys(list);
      setCocoderExitedTermKeys((s) => s.filter((x) => x !== k));
      setCocoderTermGoneInfo((prev) => {
        if (!(k in prev)) return prev;
        const next = { ...prev };
        delete next[k];
        return next;
      });
      if (k in cocoderTermNamesRef.current) {
        const { [k]: _dropped, ...restNames } = cocoderTermNamesRef.current;
        cocoderTermNamesRef.current = restNames;
        setCocoderTermNames(restNames);
      }
      if (cocoderActiveTermKeyRef.current === k) {
        const na = list[idx] || list[idx - 1] || list[0] || null;
        cocoderActiveTermKeyRef.current = na;
        setCocoderActiveTermKey(na);
      }
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        cocoderOpenFileKeysRef.current,
        cocoderActiveFileKeyRef.current,
      );
    },
    [persistCocoderLayout],
  );

  /** 「这个终端已结束，新开一个」：**原位**换一个新 termId，保留位置、名字与设备。
   *
   *  为什么不是"重连一下"：会话已经没了，能做的只有起一个新 shell。以前这件事由执行端的
   *  create-or-attach 在重挂载时**静默**完成（同 id 换了个进程，历史没了、cwd 回默认，看着像
   *  终端自己抽风）；现在 attach_only 把那条路堵死，改成用户点一下、明确知道自己在新开。
   *  cwd 无法恢复（初始 cwd 只在瞬态 map 里，且 shell 后来 cd 去哪儿执行端也不跟踪），
   *  新终端落在执行端默认工作目录 —— 这点在确认框文案里讲明。 */
  const restartCocoderTerminal = useCallback(
    (key, opts = {}) => {
      const k = String(key || "").trim();
      const parsed = parseTerminalKey(k);
      const prev = cocoderTermKeysRef.current;
      const idx = prev.indexOf(k);
      if (!parsed?.deviceId || idx < 0) return;
      // 已处于重新激活验证中的 tab 忽略重复点击，避免并发启动多个 shell。
      if (cocoderTermPendingReactivateRef.current[k]) return;
      const nextTermId = newTerminalId();
      const nextKey = terminalKeyFor(parsed.deviceId, nextTermId);
      const chosenCwd = String(opts?.cwd || "").trim();
      if (chosenCwd) cocoderTermCwdRef.current[nextTermId] = chosenCwd;
      else delete cocoderTermCwdRef.current[nextTermId];
      cocoderTermReactivateRef.current[nextTermId] = {
        reopenFrom: String(opts?.reopenFrom || parsed.termId || "").trim(),
        requireCwd: opts?.requireCwd !== false,
      };
      cocoderTermCreatableRef.current.add(nextTermId);
      const list = prev.map((x) => (x === k ? nextKey : x));
      // 名字跟着搬过去（用户可能已经改过名），旧 key 的名字条目一并清掉
      const { [k]: oldName, ...restNames } = cocoderTermNamesRef.current;
      const nextNames = { ...restNames };
      if (oldName) nextNames[nextKey] = oldName;
      cocoderTermPendingReactivateRef.current[nextKey] = {
        oldKey: k,
        oldTermId: parsed.termId,
        oldName: oldName || "",
        nextTermId,
      };
      cocoderTermKeysRef.current = list;
      setCocoderTermKeys(list);
      cocoderTermNamesRef.current = nextNames;
      setCocoderTermNames(nextNames);
      setCocoderExitedTermKeys((s) => s.filter((x) => x !== k));
      setCocoderTermGoneInfo((prevInfo) => {
        if (!(k in prevInfo)) return prevInfo;
        const next = { ...prevInfo };
        delete next[k];
        return next;
      });
      if (cocoderActiveTermKeyRef.current === k || !cocoderActiveTermKeyRef.current) {
        cocoderActiveTermKeyRef.current = nextKey;
        setCocoderActiveTermKey(nextKey);
      }
      // 先等待执行端 term_ready 验证目录与启动成功，再在 forgetCocoderTerminalCreatable 中持久化云端 layout。
    },
    [],
  );

  /** tab 拖拽重排：把 openFiles[fromIndex] 移到插入位 toIndex（0..len，按原数组计）。
   *  key 本身不变，active/preview 引用的是 key 而非索引，无需随位置调整；仅落库新顺序。 */
  const reorderCocoderFiles = useCallback(
    (fromIndex, toIndex) => {
      const prev = cocoderOpenFileKeysRef.current;
      if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex < 0 ||
        toIndex > prev.length
      )
        return;
      // 插到自己原位（自身左缝或右缝）= 顺序不变，直接忽略
      if (toIndex === fromIndex || toIndex === fromIndex + 1) return;
      const list = [...prev];
      const [moved] = list.splice(fromIndex, 1);
      list.splice(toIndex > fromIndex ? toIndex - 1 : toIndex, 0, moved);
      setCocoderOpenFileKeys(list);
      persistCocoderLayout(
        cocoderOpenProjectIdsRef.current,
        cocoderActiveProjectIdRef.current,
        list,
        cocoderActiveFileKeyRef.current,
      );
    },
    [persistCocoderLayout],
  );

  /**
   * 关闭一个 coplanner 项目 tab（对标 removeCowriterDoc）：
   * - 关最后一个 = 退出 coplanner 模式（exitCoplannerMode，仅清 coplanner，不动其它 mode）。
   * - 关非 active = 仅从列表移除，active 不变。
   * - 关 active = 切到列表里第一个剩余项目，并落库为新的 active。
   */
  const closeCoplannerProject = useCallback(
    (pid) => {
      const target = String(pid || "").trim();
      if (!target) return;
      setCoplannerOpenProjectIds((prev) => {
        const next = prev.filter((x) => String(x) !== target);
        if (next.length === 0) {
          exitCoplannerMode();
          return next;
        }
        setCoplannerActiveProjectId((cur) => {
          // 关的是 active → 切到第一个剩余项目；关非 active → active 不变。
          const changed = String(cur) === target;
          const na = changed ? next[0] : cur;
          // 列表变了就落库多项目状态（含关非 active 的情形）；active 单独绑定仅在真切换时写。
          persistLeftPaneMultiProject("coplanner", next, na);
          if (changed) persistActiveCoplannerProject(na);
          return na;
        });
        return next;
      });
    },
    [exitCoplannerMode, persistActiveCoplannerProject, persistLeftPaneMultiProject],
  );

  /** tab 右键「关闭其他」：一次 setState 收剩 keepId，对标 closeOtherCowriterDocs。 */
  const closeOtherCoplannerProjects = useCallback(
    (keepId) => {
      const keep = String(keepId || "").trim();
      const prev = coplannerOpenProjectIdsRef.current;
      if (!keep || !prev.includes(keep) || prev.length <= 1) return;
      setCoplannerOpenProjectIds([keep]);
      setCoplannerActiveProjectId(keep);
      persistLeftPaneMultiProject("coplanner", [keep], keep);
      persistActiveCoplannerProject(keep);
    },
    [persistLeftPaneMultiProject, persistActiveCoplannerProject],
  );

  /**
   * 三态切换器回调：只翻当前可见 mode，各 mode 打开项互不清空、回切即恢复。
   * 落库 active_mode（不带 project_ids/doc_ids → 服务端只改 active_mode、不碰各 mode 子桶内容），
   * 否则 Cmd+R 刷新后 active_mode 仍是旧值、回到上一个 mode。
   */
  const switchLeftPaneMode = useCallback(
    (next) => {
      if (next === "default") {
        exitLeftPaneLayout();
        return;
      }
      if (next !== "cowriter" && next !== "coplanner" && next !== "cocoder" && next !== "cobrowser") return;
      cobrowserLocalCollapseReturnRef.current = null;
      if (next === "cobrowser") {
        cobrowserLocallyCollapsedRef.current = false;
        setCobrowserLocallyCollapsedConvId("");
      }
      setWorkspaceMinimized(false);
      setChatLayoutMode((prev) => (prev === next ? prev : next));
      const cid = String(panelId || "").trim();
      const api = typeof window !== "undefined" ? window.flopsCore : null;
      if (cid && api && typeof api.patchCowriterLayout === "function") {
        // mode_only：只切 active_mode，不带 doc_ids/project_ids，避免服务端把目标 mode 子桶清空。
        void patchLayoutTracked({ conversation_id: cid, layout_mode: next, mode_only: true });
      }
    },
    [exitLeftPaneLayout, panelId, setWorkspaceMinimized],
  );

  // ── ⌘⇧← / ⌘⇧→：把四个 coxx 模式当作一个整体列表来走 ──────────────────────────
  /** Cobrowser 的标签条状态（由 CobrowserPane 上报）+ 下发选中的入口。
   *
   *  为什么用 ref 不用 state：这份数据**只在按键那一刻被读一次**，进 state 会让浏览器每导航
   *  一次（标签标题变一下都算）就重渲染整个对话面板，纯属白烧。
   *
   *  CobrowserPane 只在 cobrowser 可见时挂载，切走后这里留的是最后一次快照 —— 这正合用：
   *  cobrowserOpen 仍为真时它得在列表里占对应格数。跨模式选中先排队，等重新挂载的 pane
   *  上报新列表后再派发，避免旧 select 闭包把命令发给已卸载的 pane。 */
  const pendingWorkspaceBrowserTabRef = useRef(null);
  const cobrowserNavRef = useRef({ keys: [], activeKey: null, select: null });
  const onCobrowserNavStateChange = useCallback((s) => {
    cobrowserNavRef.current = s && typeof s === "object" ? s : { keys: [], activeKey: null, select: null };
    const pending = pendingWorkspaceBrowserTabRef.current;
    if (pending && s?.keys?.length && typeof s.select === "function") {
      pendingWorkspaceBrowserTabRef.current = null;
      s.select(s.keys.includes(pending) ? pending : s.keys[0]);
    }
  }, []);

  /** 组装扁平列表要的状态快照。全部走 ref：见上面 chatLayoutModeRef 的说明。
   *
   *  cocoder 那一格喂的是**顶部 tab 条**的 key 列表（cocoderOpenFileKeys，当前含文件与 Git Graph
   *  两种），不是底部终端面板。刻意按「顶部条列表」而非按类型取：日后顶部条支持别的 tab 类型，
   *  只要它进了这个列表就自动被 ⌘⇧←→ 遍历到，本文件与 workspaceFlatTabs 都不用改。 */
  const readWorkspaceFlatState = useCallback(
    () => ({
      activeModes: activeLeftPaneModesRef.current,
      mode: chatLayoutModeRef.current,
      coplanner: { ids: coplannerOpenProjectIdsRef.current, activeId: coplannerActiveProjectIdRef.current },
      cowriter: { ids: cowriterOpenDocIdsRef.current, activeId: cowriterActiveDocIdRef.current },
      cocoder: { ids: cocoderOpenFileKeysRef.current, activeId: cocoderActiveFileKeyRef.current },
      cobrowser: { ids: cobrowserNavRef.current.keys, activeId: cobrowserNavRef.current.activeKey },
    }),
    [],
  );

  /** 落到扁平列表的某一格。
   *
   *  跨模式时**先切模式再选中**：两步都要做，只切模式会停在该模式自己的旧 active 上，
   *  于是从右边走回来时落点和从左边走过去时不一样。
   *
   *  选中一律复用各模式现成的 handler，绝不直接 setState —— 那些 handler 里带着
   *  cowriter_layout 落库（刷新 / 跨端要能回到同一格），绕过去就等于这条路径不持久化。 */
  const focusWorkspaceFlatTab = useCallback(
    (tab) => {
      if (!tab) return;
      setWorkspaceMinimized(false);
      pendingWorkspaceBrowserTabRef.current = null;
      if (tab.mode !== chatLayoutModeRef.current) {
        if (tab.mode === "cobrowser" && !tab.placeholder) pendingWorkspaceBrowserTabRef.current = tab.id;
        switchLeftPaneMode(tab.mode);
        // Browser selection must run against the newly mounted pane, not its old closure.
        if (pendingWorkspaceBrowserTabRef.current) return;
      }
      // placeholder = 该模式一项都没打开，切过去就是全部，没有「具体哪一格」可选。
      if (tab.placeholder) return;
      if (tab.mode === "coplanner") openCoplannerProject(tab.id);
      else if (tab.mode === "cowriter") onSelectCowriterDocTab(tab.id);
      else if (tab.mode === "cocoder") selectCocoderFile(tab.id);
      else if (tab.mode === "cobrowser") {
        const sel = cobrowserNavRef.current.select;
        if (typeof sel === "function") sel(tab.id);
      }
    },
    [setWorkspaceMinimized, switchLeftPaneMode, openCoplannerProject, onSelectCowriterDocTab, selectCocoderFile],
  );

  /** 走一步。抽出来是因为有两个入口：本地 window keydown，以及焦点在内嵌浏览器网页里时
   *  由主进程 before-input-event 转发回来的那一路（见 main/browserView.js）。 */
  const stepWorkspaceFlatTab = useCallback(
    (delta, axis = "tab") => {
      const plan = axis === "mode" ? planWorkspaceModeStep : planFlatTabStep;
      const { handled, tab } = plan(readWorkspaceFlatState(), delta);
      if (tab) focusWorkspaceFlatTab(tab);
      return handled;
    },
    [readWorkspaceFlatState, focusWorkspaceFlatTab],
  );

  /** ⌘⇧+N 直达第 N 格。与 stepWorkspaceFlatTab 共用同一份扁平列表和同一个派发函数，
   *  所以「角标写着 4」「⌘⇧→ 走 4 步」「⌘⇧+4」三者落点必然是同一格。 */
  const jumpWorkspaceFlatTab = useCallback(
    (n) => {
      const { handled, tab } = planFlatTabJump(readWorkspaceFlatState(), n);
      if (tab) focusWorkspaceFlatTab(tab);
      return handled;
    },
    [readWorkspaceFlatState, focusWorkspaceFlatTab],
  );

  // Only the lightweight body overlay updates while navigation modifiers are held.
  // The snapshot and modifier predicate are shared with numeric navigation.
  useEffect(() => {
    if (!isActive) return undefined;
    const root = typeof document !== "undefined" ? document.body : null;
    if (!root) return undefined;
    const CLS = "workspace-tab-cmd-badge-on";
    const badges = mountWorkspaceTabBadges(readWorkspaceFlatState, {
      getHost: () => chatBodyRef.current || emptyStageRef.current,
      getChatArea: () => chatAreaRef.current,
    });
    const sync = (e) => {
      if (hasVisibleAriaModal()) {
        root.classList.remove(CLS);
        badges.setVisible(false);
        return;
      }
      const optionAlias = isWorkspaceDigitAliasModifier(e);
      const visible = isWorkspaceNavModifier(e) || optionAlias;
      root.classList.toggle(CLS, visible);
      badges.setVisible(visible, optionAlias);
    };
    const clear = () => { root.classList.remove(CLS); badges.setVisible(false); };
    const onVisibility = () => { if (document.hidden) clear(); };
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    // Cmd+Tab 切走 / 焦点进 WebContentsView / 原生菜单弹出时 keyup 收不到（对话角标那边
    // 也踩过这条），blur 与 visibilitychange 兜底，否则回来角标永久挂着。
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", onVisibility);
      clear();
      badges.destroy();
    };
  }, [isActive, readWorkspaceFlatState]);

  const readWorkspacePreviewSnapshot = useCallback(() => {
    if (!isActiveRef.current) return null;
    const hostEl = chatBodyRef.current;
    if (!hostEl || hostEl.getClientRects?.().length === 0 || hostEl.closest?.("[inert]")) return null;
    if (hasVisibleAriaModal() || isEscClaimActive()) return null;
    const state = readWorkspaceFlatState();
    const tabs = workspaceFlatTabs(state);
    const activeKey = activeFlatTabKey(state);
    if (!tabs.length || !activeKey) return null;
    return { activeKey, items: tabs, root: hostEl };
  }, [readWorkspaceFlatState]);

  const isWorkspaceHorizontalStepEvent = useCallback((event) => {
    if (!event) return false;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
    return isWorkspaceNavModifier(event) || isWorkspaceDigitAliasModifier(event);
  }, []);

  const workspaceTabPreview = useWorkspaceTabPreview(isActive, {
    read: readWorkspacePreviewSnapshot,
    commit: focusWorkspaceFlatTab,
    getHost: () => chatBodyRef.current,
    getActiveMode: () => chatLayoutModeRef.current,
    isStepEvent: isWorkspaceHorizontalStepEvent,
  });

  const cancelWorkspaceTabPreview = workspaceTabPreview.cancel;

  /** 协同编辑器左右键预选：复用统一预选会话（松修饰键或按 Enter 确认，失焦/Esc/数字跳/切模式取消）。 */
  const previewWorkspaceTabStep = useCallback(
    (delta, event) => {
      const mac = isMac();
      const arrowKey = delta < 0 ? "ArrowLeft" : "ArrowRight";
      const binding = isWorkspaceDigitAliasModifier(event)
        ? `Alt+${arrowKey}`
        : mac
          ? `Meta+Shift+${arrowKey}`
          : `Alt+Shift+${arrowKey}`;
      if (event?.repeat) {
        return planFlatTabStep(readWorkspaceFlatState(), delta).handled;
      }
      const res = workspaceTabPreview.stepByKeyboard(delta, event, { binding });
      if (res?.handled) return !res.blocked;
      return stepWorkspaceFlatTab(delta, "tab");
    },
    [readWorkspaceFlatState, workspaceTabPreview, stepWorkspaceFlatTab],
  );

  /**
   * 工作区导航全局监听：左右走扁平标签（预选+松手/Enter 确认），上下走模式，数字直达标签。
   *
   * **capture 阶段**：CodeMirror（Cocoder 代码编辑器）把 ⌘⇧←→ 绑成了「选到行首/行尾」并
   * preventDefault，Slate 文档区则会走 contenteditable 的原生选区扩展 —— 两者都挂在编辑器
   * DOM 上走冒泡。只有在 window 的捕获阶段才抢得到。这是刻意的取舍：工作区导航键必须处处
   * 一致，一个「看焦点脸色时灵时不灵」的快捷键比没有更难用。
   *
   * isActiveRef 守卫：每个打开的对话都挂着一份本组件，不守就是几份监听同时响应。
   *
   * 列表为空（左区压根没开）时**不** preventDefault，原样放行 —— 那种情况这个键不归我们管。
   */
  useEffect(() => {
    const onKey = (e) => {
      if (!isActiveRef.current) return;
      if (e.isComposing || e.keyCode === 229) return;
      const hostEl = typeof chatBodyRef !== "undefined" ? chatBodyRef.current : null;
      if (hostEl && (hostEl.getClientRects?.().length === 0 || hostEl.closest?.("[inert]"))) return;
      if (typeof hasVisibleAriaModal === "function" && hasVisibleAriaModal()) return;
      const isShiftWorkspace = isWorkspaceNavModifier(e);
      const isOptionAlias = isWorkspaceDigitAliasModifier(e);
      if (!isShiftWorkspace && !isOptionAlias) return;
      // ⌘⇧+1..9（Mac 也支持 Option+1..9）直达第 N 格（N = tab 上的角标）。用 e.code（KeyboardEvent.code 不随修饰键变）
      // 取物理数字键而不是 e.key，并先于方向键判定，避免 NumLock 关掉时 Numpad4/6/2/8（key=Arrow*）被误当成方向键。
      const n = parseNavDigit(e);
      if (n != null) {
        // **识别出数字就吞**，哪怕这一格不存在 / 没有工作区可导航。理由同对话层：
        // 防止漏给编辑器或页面，把导航数字当成文本输入。
        e.preventDefault();
        e.stopPropagation();
        if (typeof cancelWorkspaceTabPreview === "function") cancelWorkspaceTabPreview();
        jumpWorkspaceFlatTab(n);
        return;
      }
      // Mac 模态（工作区模式）切换：⌘⇧ 或 Option + 物理 Comma/Period（< / > 键，不分输入法）。
      // 不再占用 Mac 的 ⌘⇧↑/↓；Windows/Linux 保持 Alt+Shift+↑/↓。
      const macModeDelta = parseMacModeStepKey(e);
      if (macModeDelta !== 0) {
        if (typeof cancelWorkspaceTabPreview === "function") cancelWorkspaceTabPreview();
        if (!stepWorkspaceFlatTab(macModeDelta, "mode")) return;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const isHorizontalArrow = e.key === "ArrowLeft" || e.key === "ArrowRight";
      const isNonMacVerticalArrow = !isMac() && (e.key === "ArrowUp" || e.key === "ArrowDown");
      if ((isShiftWorkspace && (isHorizontalArrow || isNonMacVerticalArrow)) || (isOptionAlias && isHorizontalArrow)) {
        // 到头了动不了也照样吞掉（planFlatTabStep 在两端返回 handled:true / tab:null）：
        // 漏下去会变成编辑器的「选到行首」或 Option 按词移动，同一个键在最后一格上突然换个行为最费解。
        const axis = isNonMacVerticalArrow ? "mode" : "tab";
        const delta = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
        if (axis === "tab" && typeof previewWorkspaceTabStep === "function") {
          if (!previewWorkspaceTabStep(delta, e)) return;
        } else {
          if (axis === "mode" && typeof cancelWorkspaceTabPreview === "function") cancelWorkspaceTabPreview();
          if (!stepWorkspaceFlatTab(delta, axis)) return;
        }
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [stepWorkspaceFlatTab, jumpWorkspaceFlatTab, previewWorkspaceTabStep, cancelWorkspaceTabPreview]);

  /** 路径是否落在当前已打开的某个工作区根内（同执行端）——「这个引用现在能不能真的打开」的唯一判定。
   *  两个消费方：openCocoderRef 的前置校验（越界拒开 + toast），以及经 CocoderWorkspaceContext 下发给
   *  工具卡，让卡片在点击时于「跳 Cocoder」和「降级动作」之间选（ReadFileCard 跳不了就弹预览窗）。
   *  读 ref 而非 state：不进依赖数组，闭包不会过期。 */
  const isCocoderPathInWorkspace = useCallback((deviceId, path) => {
    const dev = String(deviceId || "").trim();
    const p = String(path || "").trim();
    if (!dev || !p) return false;
    return cocoderRootsRef.current.some(
      (r) => r.deviceId === dev && isPathWithinRoot(p, r.path),
    );
  }, []);

  /** 在已确认落于打开工作区内的前提下，直接切到 cocoder、打开文件并投递一次 reveal。 */
  const openCocoderFileAtLineNow = useCallback(
    ({ deviceId, path, lineStart, lineEnd, preview = false }) => {
      const { lineStart: ls, lineEnd: le } = normalizeRefLineRange(lineStart, lineEnd);
      switchLeftPaneMode("cocoder");
      openCocoderFile({ deviceId, path }, { preview: !!preview });
      cocoderRevealNonceRef.current += 1;
      // fileKey 用 rootIdFor（兼容普通与共享执行端），CocoderFileView 通过 revealFileKeyMatches 校验防串台。
      setCocoderRevealTarget({
        nonce: cocoderRevealNonceRef.current,
        fileKey: rootIdFor(deviceId, path),
        lineStart: ls,
        lineEnd: le,
      });
    },
    [switchLeftPaneMode, openCocoderFile],
  );

  /** 点击 agent 回复里的代码引用 pill / 全局搜索结果：
   *  - 已在某个打开工作区根内（同执行端）→ 立即切到 cocoder、打开文件并高亮到行（零回归快路径）；
   *  - 不在任何已打开工作区内 → 先经目标执行端预检可访问性，再复用 CoBrowser showDocument 同款
   *    CocoderAddRootModal 弹窗选择工作区根；确认添加后继续打开原文件和行号，取消不改变现状。 */
  const openCocoderRef = useCallback(
    ({ deviceId, path, lineStart, lineEnd, preview = false } = {}) => {
      const dev = String(deviceId || "").trim();
      const p = String(path || "").trim();
      if (!dev || !p) return;
      if (disableLeftPane) {
        showCocoderRefToast(`当前视图不支持打开「${pathBasename(p) || p}」所在代码工作区`);
        return;
      }
      if (isCocoderPathInWorkspace(dev, p)) {
        openCocoderFileAtLineNow({ deviceId: dev, path: p, lineStart, lineEnd, preview });
        return;
      }
      const { lineStart: ls, lineEnd: le } = normalizeRefLineRange(lineStart, lineEnd);
      const reqNonce = ++cocoderRefPickNonceRef.current;
      void (async () => {
        let realPath = "";
        try {
          const stat = await cocoderStatFile({ session, deviceId: dev, path: p });
          if (stat && stat.path) realPath = stat.path;
        } catch (e) {
          if (cocoderRefPickNonceRef.current !== reqNonce) return;
          if (!isUnknownStatToolError(e)) {
            showCocoderRefToast(formatCocoderOpenErrorMessage(p, showDocReasonFromError(e)));
            return;
          }
        }
        if (cocoderRefPickNonceRef.current !== reqNonce) return;
        const matchedOpenPath = isCocoderPathInWorkspace(dev, p)
          ? p
          : realPath && isCocoderPathInWorkspace(dev, realPath)
            ? realPath
            : "";
        if (matchedOpenPath) {
          openCocoderFileAtLineNow({ deviceId: dev, path: matchedOpenPath, lineStart: ls, lineEnd: le, preview });
          return;
        }
        if (cobrowserShowDocResolveRef.current) {
          try {
            cobrowserShowDocResolveRef.current({ success: false, reason: "declined" });
          } catch (_e) {}
          cobrowserShowDocResolveRef.current = null;
        }
        refreshCocoderDevices();
        setCocoderWorkspacePick({
          source: "coderef",
          deviceId: dev,
          dir: suggestRootDirForRef(realPath || p, "file"),
          target: {
            path: p,
            realPath,
            kind: "file",
            selection: { lineStart: ls, lineEnd: le },
            preview: !!preview,
          },
        });
      })();
    },
    [
      disableLeftPane,
      isCocoderPathInWorkspace,
      openCocoderFileAtLineNow,
      session,
      showCocoderRefToast,
      refreshCocoderDevices,
    ],
  );

  /** tab 右键「在文件树中定位」：递增 nonce 投递目标 {deviceId,path}，驱动当前生效的目录树逐层展开+高亮。 */
  /** 等一次 reveal 的结果：{ nonce, resolve, timer }。树定位完成（或失败）经 clearCocoderTreeReveal(result) 回来。 */
  const cocoderTreeRevealWaitRef = useRef(null);
  const revealCocoderFileInTree = useCallback(({ deviceId, path, kind } = {}, { wait = false, timeoutMs = 8000, callout = false } = {}) => {
    const dev = String(deviceId || "").trim();
    const p = String(path || "").trim();
    if (!dev || !p) return wait ? Promise.resolve({ ok: false, reason: "invalid" }) : undefined;
    cocoderTreeRevealNonceRef.current += 1;
    const nonce = cocoderTreeRevealNonceRef.current;
    // kind:"dir" → 树里定位到该目录后顺手展开它（网页 showDocument 打开文件夹的语义）；文件不带。
    // callout → 树在那一行下面贴一个带尖角的小气泡说"已定位（并展开）"：替别人做的定位才需要这句说明。
    setCocoderTreeReveal({
      deviceId: dev,
      path: p,
      ...(kind === "dir" ? { kind: "dir" } : {}),
      ...(callout ? { callout: true } : {}),
      nonce,
    });
    if (!wait) return undefined;
    // 需要结果的调用方（showDocument 打开文件夹）：树 onRevealed 回报即 resolve；树迟迟不回（没挂、没根）按超时算失败。
    return new Promise((resolve) => {
      const prev = cocoderTreeRevealWaitRef.current;
      if (prev) {
        clearTimeout(prev.timer);
        prev.resolve({ ok: false, reason: "superseded" });
      }
      const entry = {
        nonce,
        resolve,
        timer: setTimeout(() => {
          if (cocoderTreeRevealWaitRef.current === entry) {
            cocoderTreeRevealWaitRef.current = null;
            resolve({ ok: false, reason: "timeout" });
          }
        }, timeoutMs),
      };
      cocoderTreeRevealWaitRef.current = entry;
    });
  }, []);
  /** 树的 onRevealed：清 reveal 状态；带结果（{ ok, reason, absPath }）时叫醒等它的人。老树不传参也照常清。 */
  const clearCocoderTreeReveal = useCallback((result) => {
    setCocoderTreeReveal(null);
    const w = cocoderTreeRevealWaitRef.current;
    if (w) {
      cocoderTreeRevealWaitRef.current = null;
      clearTimeout(w.timer);
      w.resolve(result && typeof result === "object" ? result : { ok: true });
    }
  }, []);

  /** 在 Cocoder 里打开一条路径 —— **原子**：先确认能打开，再切模式。
   *
   *  「打开」在宿主这层只是加一个 tab key / 投一次 reveal，真正读文件是 CocoderFileView 挂起来之后走执行端
   *  local_read_file，那一步受执行端自己的 workspace_root / 权限口径约束，与主进程 realpath 那次核对不是一回事：
   *  文件确实存在但执行端拒读 → 以前就是"切到了 Cocoder、tab 打不开 / 什么都没打开"。所以切模式之前先拿同一条
   *  口径预检一次（文件 stat_file / 目录 list_files），预检不过就原地不动、把原因回给页面。
   *  返回 Promise<{ success, reason?, kind? }>；文件 → 常驻 tab + 定位到行 + 树里定位；文件夹 → 树里定位并展开。 */
  const openCocoderTarget = useCallback(
    async ({ deviceId, path, kind, selection, preview = false, callout = true }) => {
      if (!isCocoderPathInWorkspace(deviceId, path)) return { success: false, reason: "outside-roots" };
      try {
        if (kind === "dir") await cocoderListDir({ session, deviceId, path });
        else await cocoderStatFile({ session, deviceId, path });
      } catch (e) {
        if (!(kind !== "dir" && isUnknownStatToolError(e))) {
          return { success: false, reason: showDocReasonFromError(e) };
        }
      }
      if (kind === "dir") {
        // 文件夹的"打开" = 目录树里定位并展开。树只有切到 Cocoder 才挂载，所以先切、再等树回报；
        // 树说没定位到（不在树里 / 列目录失败 / 超时）→ 切回原模式并报错，不留"切了但什么都没开"。
        const prevMode = chatLayoutModeRef.current;
        switchLeftPaneMode("cocoder");
        // callout：可见反馈由树自己贴在那一行下面（带尖角的小气泡），不再飘全局 toast——那个在屏幕角落，
        // 与"定位到了哪一行"这件事毫无空间关系。
        const r = await revealCocoderFileInTree({ deviceId, path, kind: "dir" }, { wait: true, callout: !!callout });
        if (!r || !r.ok) {
          if (prevMode && prevMode !== "cocoder") switchLeftPaneMode(prevMode);
          return { success: false, reason: r && r.reason === "root-not-found" ? "outside-roots" : "open-failed" };
        }
        return { success: true, kind: "dir" };
      }
      openCocoderFileAtLineNow({
        deviceId,
        path,
        lineStart: selection && selection.lineStart ? selection.lineStart : undefined,
        lineEnd: selection && selection.lineEnd ? selection.lineEnd : undefined,
        preview: !!preview,
      });
      // 文件也得在树里定位。openCocoderFileAtLineNow 只把 activeFile 交给树，树那头是"activeFile → selectedKey"按绝对路径
      // 同步：(a) 祖先目录没展开时那一行根本不在 DOM 里，选中了也看不见；(b) key 用的是请求写法（/cloud/…），
      // 树的行是执行端列出来的 realpath（/mnt/cloud/…），永远对不上。走与文件夹同一条
      // reveal：按名字逐层展开祖先 → 选中 → 滚动（showDocument 才贴行气泡）。尊重「自动在文件树中定位」偏好。
      // 非致命：文件已经开成 tab 了，树定位失败只是少了高亮，不影响 success；等结果只为留一行 warn。
      if (cocoderAutoSelectInTree) {
        void revealCocoderFileInTree({ deviceId, path, kind: "file" }, { wait: true, callout: !!callout }).then((r) => {
          if (!r || !r.ok) console.warn("[cocoder] 打开文件后树定位未成功:", r && r.reason);
        });
      }
      return { success: true, kind: "file" };
    },
    [session, switchLeftPaneMode, revealCocoderFileInTree, isCocoderPathInWorkspace, openCocoderFileAtLineNow, cocoderAutoSelectInTree],
  );

  /** 网页 window.flops.showDocument 经 CobrowserPane 校验（来源授权 / 执行端上 realpath + 根包含判定）后的落地：
   *    · inRoots      → 直接打开；
   *    · 不在根内      → **不自动加根**，弹目录选择框，预填目标所在目录（文件则上升到其文件夹），用户可删掉末尾
   *                     几段改成上级目录再「添加并打开」，或取消。加根之后若目标仍在新根内就顺势打开它。
   *  返回 Promise<{ success, reason }>，由 CobrowserPane 回执给页面。 */
  const onCobrowserShowDocument = useCallback(
    (payload) => {
      const req = payload && typeof payload === "object" ? payload : {};
      const dev = String(req.deviceId || "").trim();
      const p = String(req.path || "").trim();
      if (!dev || !p) return Promise.resolve({ success: false, reason: "invalid-path" });
      if (req.inRoots) {
        return openCocoderTarget({ deviceId: dev, path: p, kind: req.kind, selection: req.selection, callout: true });
      }
      // 上一个还没答完就来了新的（理论上不会：每窗口只挂一个，且卡是模态的）→ 先把旧的按取消放掉
      if (cobrowserShowDocResolveRef.current) {
        try {
          cobrowserShowDocResolveRef.current({ success: false, reason: "declined" });
        } catch (_e) {}
      }
      cocoderRefPickNonceRef.current += 1;
      refreshCocoderDevices();
      return new Promise((resolve) => {
        cobrowserShowDocResolveRef.current = resolve;
        setCocoderWorkspacePick({
          source: "cobrowser",
          deviceId: dev,
          dir: String(req.suggestDir || suggestRootDirForRef(p, req.kind === "dir" ? "dir" : "file") || "").trim(),
          target: {
            path: p,
            realPath: String(req.realPath || "").trim(),
            kind: req.kind,
            selection: req.selection || null,
            preview: false,
          },
        });
      });
    },
    [openCocoderTarget, refreshCocoderDevices],
  );
  /** 把结果回给 CobrowserPane（它再回执页面），并收掉目录选择框。resolver 只用一次。 */
  const settleCocoderWorkspacePick = useCallback((result) => {
    const r = cobrowserShowDocResolveRef.current;
    cobrowserShowDocResolveRef.current = null;
    setCocoderWorkspacePick(null);
    if (r) {
      try {
        r(result);
      } catch (_e) {}
    }
  }, []);
  /** 目录选择框加了根之后的那一步：根在 cocoderRoots 里落地了才真正去开（预检 + 切模式），结果回给页面或提示用户。 */
  useEffect(() => {
    const t = cocoderOpenAfterRoot;
    if (!t) return;
    if (!cocoderRoots.some((r) => r.id === t.rootId)) return; // 根还没落地，等下一轮
    if (cocoderOpenAfterRootTimerRef.current) {
      clearTimeout(cocoderOpenAfterRootTimerRef.current);
      cocoderOpenAfterRootTimerRef.current = null;
    }
    setCocoderOpenAfterRoot(null);
    void openCocoderTarget({
      deviceId: t.deviceId,
      path: t.path,
      kind: t.kind,
      selection: t.selection,
      preview: !!t.preview,
      callout: t.source === "cobrowser",
    }).then(
      (result) => {
        if (t.source === "cobrowser") {
          settleCocoderWorkspacePick(result);
        } else if (!result || !result.success) {
          showCocoderRefToast(formatCocoderOpenErrorMessage(t.path, (result && result.reason) || "open-failed"));
        }
      },
      () => {
        if (t.source === "cobrowser") {
          settleCocoderWorkspacePick({ success: false, reason: "open-failed" });
        } else {
          showCocoderRefToast(formatCocoderOpenErrorMessage(t.path, "open-failed"));
        }
      },
    );
  }, [cocoderRoots, cocoderOpenAfterRoot, openCocoderTarget, settleCocoderWorkspacePick, showCocoderRefToast]);
  /** Conversation-level CoBrowser showDocument host (survives S4 mode switches & repeated calls B2-a,
   *  and reflects real conversation panel `isActive` even when CoBrowser left-pane is locally collapsed R3). */
  const cocoderDevicesForShowDocRef = useRef(cocoderDevices);
  cocoderDevicesForShowDocRef.current = cocoderDevices;
  const onCobrowserShowDocumentRef = useRef(onCobrowserShowDocument);
  onCobrowserShowDocumentRef.current = onCobrowserShowDocument;
  const settleCocoderWorkspacePickRef = useRef(settleCocoderWorkspacePick);
  settleCocoderWorkspacePickRef.current = settleCocoderWorkspacePick;
  const showDocSessionRef = useRef(session);
  showDocSessionRef.current = session;
  const conversationDeletedForShowDocRef = useRef(conversationDeleted);
  conversationDeletedForShowDocRef.current = conversationDeleted;
  const [showDocLayoutReady, setShowDocLayoutReady] = useState(false);
  const showDocLayoutCommittedRef = useRef(false);
  useEffect(() => {
    showDocLayoutCommittedRef.current = Boolean(showDocLayoutReady && loadedRef.current);
  }, [showDocLayoutReady, cocoderRoots, panelId]);
  // Replay any deferred management-tab request once the panel is active and initial
  // getConversation + hydrateLayout have committed (or immediately reject if deleted/logged out).
  useEffect(() => {
    const cid = String(panelId || "").trim();
    if (!cid || disableLeftPane) return;
    if (conversationDeleted || !hasPaneSessionForMgmt) {
      notifyCobrowserManagementHostReady(cid);
      return;
    }
    if (!isActive || bootLoading || !showDocLayoutReady || !loadedRef.current) return;
    notifyCobrowserManagementHostReady(cid);
  }, [panelId, disableLeftPane, isActive, bootLoading, showDocLayoutReady, hasPaneSessionForMgmt, conversationDeleted]);
  useEffect(() => {
    const cid = String(panelId || "").trim();
    if (!cid || disableLeftPane) return undefined;
    const isVisibleNow = () =>
      Boolean(!conversationDeletedForShowDocRef.current && isActiveRef.current && surfaceVisibleRef.current);
    return registerCobrowserShowDocHost(cid, {
      isActive: isVisibleNow,
      isVisibleAndInteractive: isVisibleNow,
      isHydrated: () => Boolean(showDocLayoutCommittedRef.current),
      isDeleted: () => Boolean(conversationDeletedForShowDocRef.current),
      getRoots: () => cocoderRootsRef.current || [],
      getDevices: () => cocoderDevicesForShowDocRef.current || [],
      getLocalDeviceId: () => String(showDocSessionRef.current?.device_id || "").trim(),
      resolvePath: (dev, targetPath) =>
        resolveCobrowserShowDocPath({
          deviceId: dev,
          localDeviceId: String(showDocSessionRef.current?.device_id || "").trim(),
          conversationId: cid,
          path: targetPath,
          roots: cocoderRootsRef.current || [],
          browser: typeof window !== "undefined" ? window.flopsCore?.browser : null,
          session: showDocSessionRef.current,
          statFile: ({ deviceId, path }) =>
            cocoderStatFile({ session: showDocSessionRef.current, deviceId, path }),
          isPathWithinRoot,
        }),
      onShowDocument: (payload) => onCobrowserShowDocumentRef.current?.(payload),
      cancelShowDocumentPick: () => {
        if (cobrowserShowDocResolveRef.current) {
          settleCocoderWorkspacePickRef.current?.({ success: false, reason: "cancelled" });
        }
      },
    });
  }, [panelId, disableLeftPane]);

  /** tab 右键菜单开关：切换「自动在文件树中定位」对话级偏好。 */
  const toggleCocoderAutoSelectInTree = useCallback(() => setCocoderAutoSelectInTree((v) => !v), []);

  useEffect(() => {
    setFlowdocRemoteBase(session?.server_base_url || "");
  }, [session?.server_base_url]);

  useEffect(() => {
    if (
      !isActive ||
      chatLayoutMode !== "cowriter" ||
      cowriterOpenDocIds.length === 0 ||
      conversationDeleted
    ) {
      return;
    }
    const api = typeof window !== "undefined" ? window.flopsCore : null;
    if (!api || typeof api.ensureCowriterLayoutSize !== "function") {
      return;
    }
    let cancelled = false;
    void (async () => {
      await api.ensureCowriterLayoutSize();
      if (cancelled) return;
    })();
    return () => {
      cancelled = true;
    };
  }, [isActive, chatLayoutMode, cowriterOpenDocIds.length, conversationDeleted, panelId]);

  const mergeUsageFromStreamEvent = useCallback((ev) => {
    if (!ev || typeof ev !== "object") return;
    if (ev.usage_stats) setUsageStats(ev.usage_stats);
    if (ev.usage_run) {
      setUsageRuns((prev) => {
        const ur = [...prev];
        const ix = ur.findIndex((r) => r.run_id === ev.usage_run.run_id);
        if (ix >= 0) ur[ix] = ev.usage_run;
        else ur.push(ev.usage_run);
        return ur;
      });
    }
  }, []);

  const hydrateFromServerConversation = useCallback(
    async (options = {}) => {
      /* B1: 首发刚发出、parent 还没把 panelId 同步成新 cid 时，用 ref 兜底 */
      const cid = String(panelId || "").trim() || assignedCidRef.current || "";
      if (!cid || sessionKeyLockedRef.current || !coreApi || typeof coreApi.getConversation !== "function") return false;
      const hydrateAuthScope = composerAuthScopeRef.current;
      const reqGen = ++historyRequestGenRef.current;
      try {
        // [getconv-perf] 临时埋点：把 644ms 后台 getConv 拆成两段——(a) await 往返(IPC→Core→远端 flops→Core 解密)
        // 与 (b) await 之后的纯前端转换+setMessages。背景 hydrate 在 eotReported 之后跑，markEotStage 全 no-op，
        // 故这里用独立的 performance.now 直接量，不依赖 EOT 窗口。诊断完即删，勿 commit。
        const _perfNow = () =>
          typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : Date.now();
        const _perfT0 = _perfNow();
        // [eot timer] 子段：getConversation IPC→Core GET（窗口化 + 逐条 E2E 解密）往返起讫，量服务端取数耗时。
        markEotStage("getConv-start");
        // hydrate 是后台 canonical 对齐，不是用户「打开会话」动作。markRead 透传：调用方（done 回调 /
        // 后台对齐走 hydrateInBackground）传 false → 不清服务端 chat_v2_unread、不广播 unread=False，
        // 避免把别端 run 结束刚点亮的未读绿点瞬间灭掉。流式途中的 hydrate 缺省（true）无害——彼时未读未置。
        const activityTicket = onStreamingChange?.(cid, false, { type: 'read' });
        const resumeTicket = getResumeEvidence();
        const res = await coreApi.getConversation(cid, {
          messagesLimit: CHAT_MESSAGES_INITIAL_LIMIT,
          ...(options.markRead === false ? { markRead: false } : {}),
        });
        if (
          reqGen !== historyRequestGenRef.current ||
          sessionKeyLockedRef.current ||
          (panelIdRef.current && panelIdRef.current !== cid) ||
          (hydrateAuthScope && hydrateAuthScope !== composerAuthScopeRef.current)
        ) {
          return false;
        }
        onStreamingChange?.(cid, false, { type: 'snapshot', ticket: activityTicket, conversation: res?.conversation });
        markEotStage("getConv-done");
        const _perfFetch = _perfNow();
        if (res && res.notFound === true) return false;
        // S9：刚打开的若是父对话，Core 会顺带解出它名下加密子对话的 K_conv。
        // 侧栏那些子会话此刻还显示「待解锁」，广播一声让它重拉列表换成真标题。
        if (Number(res?.child_keys_cached) > 0) {
          try {
            window.dispatchEvent(new CustomEvent('flops-kconv-cache-updated', {
              detail: { count: Number(res.child_keys_cached) },
            }));
          } catch { /* ignore */ }
        }
        const conv = res?.conversation;
        if (!conv || (conv.id && conv.id !== cid)) return false;
        storeResumeSnapshot(cid, resumeTicket, conv);
        setReceiptAccess({ conversationId: cid, agentId: conv?.bound_agent_id, locked: Boolean(conv?.locked_reason) });
        contextUsage.acceptGet(cid, conv);
        captureConversationBoundProject(conv);
        const raw = conv.messages && Array.isArray(conv.messages) ? conv.messages : [];
        // 防御：continue / 后台 run 正在 save_merged_conversation（message_order = delete+rpush 非原子）的
        // 瞬间，GET 可能读到空 message_order → 空 messages。本地已有内容时判定撞上写空窗，整段跳过这次覆盖
        // （含 window/usage/meta/messages），等下次 history_revision 或最终 hydrate 用 canonical 补齐。对齐 web
        // refetchConversationCanonical 的空读守卫——少了它，continue 流式途中的 onHistoryRevision 会把本地
        // 消息清空，最终只剩续写段（旧消息全部消失）。返回 false 让调用方按「未对齐 canonical」兜底追加。
        if (raw.length === 0 && Array.isArray(messagesRef.current) && messagesRef.current.length > 0) {
          return false;
        }
        applyMessageWindowFromApiPayload(setMessageWindowMeta, conv);
        setConversationAttachments(Array.isArray(conv.attachments) ? conv.attachments : []);
        syncOpenedToolPackagesFromConv(conv);
        setConversationMentionedDevices(Array.isArray(conv.mentioned_devices) ? conv.mentioned_devices : []);
        setConversationDefaultDeviceId(readConvDefaultDeviceId(conv));
        setConversationExecutorDeviceNames(readConvExecutorDeviceNames(conv));
        // 存进响应式 state：即使这次 setMessages(local) 之后又有别的路径覆盖 messages，下面的 effect
        // 也会据此把敏感确认卡重新标出来（对齐 web：conversation 存 state + useEffect 响应 psr 变化）。
        setPendingSafetyReview(conv?.pending_safety_review || null);
        const activeRunId = chatStreamRunId(conv?.active_chat_v2_run_id);
        serverActiveChatV2RunIdRef.current = activeRunId || null;
        setActiveRunContinuesTurn(
          activeRunId && typeof conv?.active_chat_v2_run_continues_turn === "boolean"
            ? conv.active_chat_v2_run_continues_turn
            : null,
        );
        // 对账：这次 GET 是服务端真值。它说有活跃 run 而本面板没在跟（典型：上一轮 done 后服务端紧接着
        // 自起了待发队列 / 后台触发的新 run，其 inbox 信号恰落在本端收尾窗口里被忽略）→ 就地续订。
        // 以前这里只刷镜像不订阅，镜像一非空反而把后续 inbox 信号也吞掉，面板从此接不回去。
        reconcileActiveRunRef.current?.(serverActiveChatV2RunIdRef.current, "hydrate");
        onConversationMetaUpdate?.(cid, {
          title: conv.title || "新对话",
          updated_at: conv.updated_at || "",
          created_at: conv.created_at || "",
          encrypted: conv.encrypted,
          message_count: conversationMessageCountForMeta(conv),
          bound_agent_id: conv.bound_agent_id || "",
          agent_profile: conv.agent_profile || {},
          memory_impressions: Array.isArray(conv.memory_impressions) ? conv.memory_impressions : [],
          // 对话级模型（后端 meta 字段，供顶栏 picker 显示当前对话所选模型；缺失则上层回退用户默认）
          model: typeof conv.model === "string" ? conv.model : "",
          ...(Object.prototype.hasOwnProperty.call(conv, "cowriter_layout")
            ? { cowriter_layout: conv.cowriter_layout && typeof conv.cowriter_layout === "object" ? conv.cowriter_layout : null }
            : {}),
        });
        setRawServerMessages(raw);
        setUsageStats(conv.usage_stats ?? null);
        setUsageRuns(Array.isArray(conv.usage_runs) ? conv.usage_runs : []);
        setActiveContextSummaryId(
          typeof conv.active_context_summary_id === "string" && conv.active_context_summary_id.trim()
            ? conv.active_context_summary_id.trim()
            : null,
        );
        setContextSummaries(Array.isArray(conv.context_summaries) ? conv.context_summaries : []);
        let local = rawMessagesToLocal(raw);
        const replayRunId = options.replayRunId || (options.truncateForActiveV2 && activeRunId);
        if (replayRunId) {
          // Only remove the output that this subscription will render again.
          local = truncateMessagesAfterLastUser(local, replayRunId);
        }
        // 挂起/恢复（刷新/重启续恢复）：awaiting 态只活在 SSE 内存里、没落库，历史消息会把"待确认"的
        // 敏感 tool_call 渲染成普通"成功"卡且丢确认按钮。server GET 附带 pending_safety_review，据此把
        // 对应 tool block（按 tool_call_id 匹配）重建成可点确认卡（对齐 web Chat.jsx 的同款重建逻辑）。
        // 含档 B 对话访问 / 批量标题解密授权：applyPendingUserInteractionToLocal 已据 GET 投影
        // （pending_conversation_access / pending_titles_authorization，含 tool_call_id）把对应工具 block
        // 标成 awaiting_authorization（授权按钮内嵌进该卡），刷新/重启即重建。
        local = applyPendingUserInteractionToLocal(local, conv, cid);
        // 续起：把用户刚提交、但 server 落库结果里缺结构化 answers 的 ask 卡补成已选态（见 applyLocalAskAnswerOverlay）。
        if (pendingAskAnswerOverlayRef.current) {
          local = applyLocalAskAnswerOverlay(local, pendingAskAnswerOverlayRef.current);
        }
        setMessages(local);
        // 若同会话 canonical hydrate 已成功应用（例如抢占了 boot 尚在进行的 cowriter_layout 水合），
        // 在严格校验 authScope / 未锁屏 / panelId 一致的前提下同步确认历史访问权限与加载完成标志，
        // 绝不放松 scope/锁/草稿保护（locked_reason 仍由上面的 setReceiptAccess 拦截），避免输入框永久只读。
        if (
          hydrateAuthScope &&
          hydrateAuthScope === composerAuthScopeRef.current &&
          !sessionKeyLockedRef.current &&
          panelIdRef.current === cid
        ) {
          pendingRuntimeRecoveryScopeRef.current = null;
          setComposerBootFailure(null);
          setComposerBootError(null);
          clearScopedBootGlobalError(hydrateAuthScope);
          setComposerHistoryAccess(hydrateAuthScope);
          loadedRef.current = true;
          setShowDocLayoutReady(true);
        }
        // [eot timer] 子段：getConv 之后的纯前端转换（rawMessagesToLocal + overlay）+ setMessages 入队完成。
        // 与上一段(getConv-done)之差 = 前端解析/转换成本；与终点 UI就绪之差含 cowriter hydrate + React commit。
        markEotStage("hydrate-applied");
        // [getconv-perf] 临时埋点：roundtrip = await 往返(IPC+Core+远端+解密)；transform = 前端 rawMessagesToLocal
        // + overlay + setMessages 入队。两段相加 ≈ markEotGetConv 报的 644ms。诊断完即删，勿 commit。
        // eslint-disable-next-line no-console
        console.log(
          `[getconv-perf] roundtrip=${(_perfFetch - _perfT0).toFixed(0)}ms ` +
            `transform+setMessages=${(_perfNow() - _perfFetch).toFixed(0)}ms ` +
            `msgs=${raw.length}`,
        );
        if (conv.cowriter_layout != null && typeof conv.cowriter_layout === "object") {
          const sq = Math.floor(Number(conv.cowriter_layout_seq ?? 0));
          cowriterLayoutSeqRef.current = Number.isFinite(sq) ? sq : 0;
          try {
            await applyCowriterLayoutFromServerPayload(
              { seq: cowriterLayoutSeqRef.current, layout: conv.cowriter_layout },
              { hydrate: true },
            );
          } catch (e) {
            console.warn("[cowriter_layout hydrate]", e);
          }
        } else {
          const saved = readChatLayoutMap()[cid];
          const norm = normalizeCowriterLayoutFromSaved(saved);
          if (norm) {
            setChatLayoutMode("cowriter");
            setCowriterOpenDocIds(norm.ids);
            setCowriterActiveDocId(norm.active);
          }
        }
        return true;
      } catch {
        return false;
      }
    },
    [panelId, coreApi, onConversationMetaUpdate, applyCowriterLayoutFromServerPayload, contextUsage.acceptGet,
      getResumeEvidence, storeResumeSnapshot, clearScopedBootGlobalError],
  );

  /**
   * done 之后的「后台 canonical 对齐」：不 await、不堵输入（对齐 web——done 时先 setLoading(false) 开放输入、
   * 无条件用本地流式 blocks 落最后一条消息，再由此后台 GET 用 canonical 覆盖/去重那一条）。
   * 用 setTimeout(0) 让出一帧：先让 loading→false 的 useEffect 触发 reportEotUiReady（EOT 终点在开放输入时
   * 即定，不含 GET），故 hydrate 内的 markEotStage("getConv-*") 此刻已 eotReported→no-op，GET 不再计入 EOT
   * 总时长；GET 往返经 markEotGetConv 并入「末token→UI就绪」那条日志一并打印。空读守卫仍在
   * hydrateFromServerConversation 内生效。
   */
  const hydrateInBackground = useCallback(
    (options) => {
      const nowMs = () =>
        typeof performance !== "undefined" && typeof performance.now === "function"
          ? performance.now()
          : Date.now();
      setTimeout(() => {
        const startedAt = nowMs();
        // 后台对齐（run done 后两端都会跑：本端本地 send done / 观察端 follow done）一律 markRead:false——
        // 这是 done 后纯内容对齐，绝不能清未读。否则任一端的 done 全量 GET 都会广播 unread=False 给全用户
        // 所有 SSE 连接，把观察端刚点亮的绿点瞬间灭掉（「亮一下就灭」的直接来源）。
        void Promise.resolve(
          hydrateFromServerConversation({ ...(options || {}), markRead: false }),
        ).finally(() => {
          // [eot timer] 后台 getConv 往返：交回计时器并入「末token→UI就绪」那条日志（不计入 EOT 总时长）。
          markEotGetConv(nowMs() - startedAt);
        });
      }, 0);
    },
    [hydrateFromServerConversation],
  );

  const loadOlderMessages = useCallback(async () => {
    if (!panelId || !coreApi?.getConversationMessagesBefore) return;
    // 同步 ref 闸：React 的 loadingOlderMessages 状态异步，上滚时多个 scroll 事件会在状态翻 true 前
    // 都穿过守卫 → 并发重复加载同一批（闭包里 vs/rawServerMessages 还是旧值）。用 ref 同步挡住。
    if (loadingOlderRef.current) return;
    if (!messageWindowMeta?.hasOlder) return;
    const vs = messageWindowMeta.viewStart;
    if (vs == null || vs <= 0) return;
    const curRaw = rawServerMessages;
    if (!Array.isArray(curRaw)) return;

    const scrollEl = chatAreaRef.current;
    const prev =
      scrollEl && scrollEl.scrollTop < 160 ? { h: scrollEl.scrollHeight, t: scrollEl.scrollTop } : null;

    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    // 非虚拟化下加载闸由「异步撑高补偿」结束时释放（见下方 settle）；置位后 finally 不立即释放
    let gateHeldBySettle = false;
    const reqGen = historyRequestGenRef.current;
    try {
      const data = await coreApi.getConversationMessagesBefore({
        conversationId: panelId,
        before_index: vs,
        limit: CHAT_MESSAGES_LOAD_OLDER,
      });
      if (reqGen !== historyRequestGenRef.current) return;
      const older = Array.isArray(data.messages) ? data.messages : [];
      const w = data.window;
      if (!w || typeof w.total !== "number") return;

      const combined = [...older, ...curRaw];
      let lm = rawMessagesToLocal(combined);
      if (serverActiveChatV2RunIdRef.current) {
        lm = truncateMessagesAfterLastUser(lm, serverActiveChatV2RunIdRef.current);
      }
      // prepend 不是「新内容到底部」，抑制本次 messages 变化触发的自动滚底
      suppressAutoScrollOnceRef.current = true;
      const wmeta = {
        total: w.total,
        viewStart: w.returned_start,
        hasOlder: !!w.has_older,
        userCountBefore: typeof w.user_count_before === "number" ? w.user_count_before : 0,
      };

      if (USE_NON_VIRTUAL && scrollEl) {
        // 锚定一个具体 DOM 节点（视口顶部那条既有消息），而不是用 scrollHeight 差值补偿。
        // 预置的旧消息全部插入到锚点之上；那块区域之后无论被异步撑高(图片加载)还是暴缩(工具卡 /
        // 思考块「先展开后折叠」)，只要每帧把锚点节点钉回它原来的视口位置，锚点下方的所有内容就纹丝
        // 不动。scrollHeight 差值法对此无能为力：差值按「collapse 前的瞬时高」算，折叠发生后就偏了，
        // 这正是「某些有大段工具结果的对话向下跳、另一些不跳」的根因。
        // data-row-key = messageKeyOffset(viewStart)+_key，prepend 后 viewStart 降、_key 升、绝对值
        // 不变，故同一条既有消息在 prepend 前后 key 一致，可据此重新定位锚点节点。
        const rowKey = (r) => r.getAttribute("data-row-key");
        const findRow = (key) => {
          const rows = scrollEl.querySelectorAll(".chat-virtual-row[data-row-key]");
          for (const r of rows) if (rowKey(r) === key) return r;
          return null;
        };
        // 选锚点：视口顶部第一条「消息行」(top>=0)。必须跳过 cc-before / no-reply 等分隔行——它们
        // 的 key 不带绝对编号、prepend 后位置会重算 → 对不上 → 钉不住。只有 user-/asst-/task-event-
        // 这类带绝对 key(messageKeyOffset+_key)的消息行在 prepend 前后 key 不变，才能重新定位。
        const isMsgKey = (k) => /^(user|asst|task-event)-/.test(k || "");
        let anchorKey = null;
        let targetGap = 0;
        {
          const top0 = scrollEl.getBoundingClientRect().top;
          const rows = scrollEl.querySelectorAll(".chat-virtual-row[data-row-key]");
          const msgRows = [];
          for (const r of rows) {
            const k = rowKey(r);
            if (isMsgKey(k)) msgRows.push({ k, top: r.getBoundingClientRect().top - top0 });
          }
          // 跳过第一条消息气泡：它跨 older|curRaw 边界，prepend 后可能吸收 older 尾部消息，其
          // groupStartRawIndex(_key) 会指向 older → key 变化 → 钉不住。第二条往后的气泡起点不受
          // 合并影响，key 在 prepend 前后恒定，是可靠锚点。
          const cands = msgRows.length > 1 ? msgRows.slice(1) : msgRows;
          const chosen = cands.find((c) => c.top >= 0) || cands[0] || null;
          if (chosen) {
            anchorKey = chosen.k;
            targetGap = chosen.top;
          }
        }
        // settle 期间关掉 overflow-anchor：我们手动钉锚点，避免浏览器再插一脚造成双重补偿
        scrollEl.style.overflowAnchor = "none";
        const pin = () => {
          const node = anchorKey ? findRow(anchorKey) : null;
          if (!node) return;
          const cur = node.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
          const diff = cur - targetGap;
          if (Math.abs(diff) > 0.5) scrollEl.scrollTop += diff;
        };
        flushSync(() => {
          setRawServerMessages(combined);
          setMessages(lm);
          setMessageWindowMeta(wmeta);
        });
        pin(); // 同步先钉一次（覆盖 flushSync 后的瞬时高度）
        // 锚点之上的异步高度变化(图片撑高、块折叠)会持续若干帧，每帧重钉，直到连续 3 帧稳定。
        gateHeldBySettle = true;
        let n = 0;
        let stable = 0;
        const rel = () => {
          const before = scrollEl.scrollTop;
          pin();
          if (Math.abs(scrollEl.scrollTop - before) < 0.5) stable += 1;
          else stable = 0;
          if (stable >= 3 || n >= 40) {
            scrollEl.style.overflowAnchor = "auto";
            loadingOlderRef.current = false;
            return;
          }
          n += 1;
          requestAnimationFrame(rel);
        };
        requestAnimationFrame(rel);
      } else {
        setRawServerMessages(combined);
        setMessages(lm);
        setMessageWindowMeta(wmeta);
        // 虚拟化：行陆续测量、scrollHeight 增长，交恢复 effect 每帧维持「距底距离」
        const anchorBottom = prev && scrollEl ? prev.h - prev.t : null;
        if (anchorBottom != null) {
          olderScrollRestoreRef.current = { el: scrollEl, anchorBottom };
        }
      }
    } catch {
      /* 上滚分页失败保持当前视窗 */
    } finally {
      setLoadingOlderMessages(false);
      // 虚拟化的锚点恢复 effect、或非虚拟化的异步撑高 settle，各自结束时释放加载闸；否则这里立即释放。
      if (!olderScrollRestoreRef.current && !gateHeldBySettle) loadingOlderRef.current = false;
    }
  }, [panelId, coreApi, messageWindowMeta, rawServerMessages]);

  useLayoutEffect(() => {
    const r = olderScrollRestoreRef.current;
    if (!r) return;
    olderScrollRestoreRef.current = null;
    // 仅虚拟化走这里（非虚拟化已在 loadOlderMessages 内用 flushSync 同步恢复，不设 olderScrollRestoreRef）。
    const { el, anchorBottom } = r;
    if (!el) {
      loadingOlderRef.current = false;
      return;
    }
    // 虚拟化：行陆续被测量、scrollHeight 增长，每帧维持「距底距离」直到稳定（落点对、但有过渡）。
    let tries = 0;
    let lastH = -1;
    const tick = () => {
      const h = el.scrollHeight;
      el.scrollTop = h - anchorBottom;
      if ((h === lastH && tries > 0) || tries >= 40) {
        requestAnimationFrame(() => {
          loadingOlderRef.current = false;
        });
        return;
      }
      lastH = h;
      tries += 1;
      requestAnimationFrame(tick);
    };
    tick();
  }, [messages.length]);

  useEffect(() => {
    const el = chatAreaRef.current;
    if (!el || !panelId) return;
    const onScroll = () => {
      if (el.scrollTop > 160) return;
      if (loadingOlderRef.current) return;
      if (!messageWindowMeta?.hasOlder) return;
      void loadOlderMessages();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [panelId, loadingOlderMessages, messageWindowMeta, loadOlderMessages]);

  const usageByAssistantIdx = useMemo(() => {
    const m = {};
    const runs = usageRuns;
    const raw = rawServerMessages;
    if (!Array.isArray(runs)) return m;
    const rawToLocal = Array.isArray(raw) && raw.length > 0 ? mapRawMessageIndexToLocalAssistantIndex(raw) : null;
    for (const r of runs) {
      const rawIdx = r.last_message_index;
      let localIdx = -1;
      if (rawToLocal) {
        localIdx = resolveLocalAssistantIndexFromRawUsageIndex(rawToLocal, rawIdx);
      }
      if (localIdx < 0 && typeof rawIdx === "number" && rawIdx >= 0) {
        localIdx = rawIdx;
      }
      if (localIdx >= 0 && r.usage) m[localIdx] = r.usage;
    }
    return m;
  }, [usageRuns, rawServerMessages]);

  const completedAtByAssistantIdx = useMemo(
    () =>
      resolveCompletedAtByAssistantIdx({
        messages: inputPresentation.messages,
        rawServerMessages,
        usageRuns,
        viewStart:
          messageWindowMeta && Number.isFinite(messageWindowMeta.viewStart)
            ? messageWindowMeta.viewStart
            : 0,
      }),
    [inputPresentation.messages, rawServerMessages, usageRuns, messageWindowMeta],
  );

  const conversationForContextCompress = useMemo(
    () => ({
      messages: rawServerMessages,
      context_summaries: contextSummaries,
      active_context_summary_id: activeContextSummaryId,
    }),
    [rawServerMessages, contextSummaries, activeContextSummaryId],
  );

  const composerContextMeter = useMemo(() => {
    if (!showTokenUsageInChat || !panelId || bootLoading || conversationDeleted) {
      return null;
    }
    const meter = contextUsageMeter(contextUsage.entry, selectedModel, modelContextConfig);
    const rawTotal =
      messageWindowMeta != null && Number.isFinite(messageWindowMeta.total)
        ? messageWindowMeta.total
        : Array.isArray(rawServerMessages)
          ? rawServerMessages.length
          : null;
    const compression = getConversationContextCompressionStats(conversationForContextCompress, rawTotal);
    const boundaryLoaded = Boolean(
      compression?.active &&
      messageWindowMeta != null &&
      Number.isFinite(messageWindowMeta.viewStart) &&
      compression.covered >= messageWindowMeta.viewStart &&
      compression.covered < messageWindowMeta.viewStart + rawServerMessages.length
    );
    const scrollable = Boolean(
      compression?.active &&
      (boundaryLoaded || typeof coreApi?.getConversationMessagesBefore === "function")
    );
    const compressionSummary = formatConversationContextCompressionSummary(compression);
    return { ...meter, scrollable, compression, compressionSummary };
  }, [showTokenUsageInChat, panelId, bootLoading, conversationDeleted,
    contextUsage.entry, selectedModel, modelContextConfig, conversationForContextCompress,
    messageWindowMeta, rawServerMessages, coreApi]);

  const contextCompressPlacement = useMemo(
    () =>
      resolveContextCompressDividerPlacement({
        messageCount: messages.length,
        rawMessages: rawServerMessages,
        contextSummaries,
        activeContextSummaryId,
        rawViewOffset: messageWindowMeta != null ? messageWindowMeta.viewStart : 0,
        rawTotal:
          messageWindowMeta != null
            ? messageWindowMeta.total
            : Array.isArray(rawServerMessages)
              ? rawServerMessages.length
              : 0,
      }),
    [messages.length, rawServerMessages, contextSummaries, activeContextSummaryId, messageWindowMeta],
  );

  const scrollToContextCompressAnchor = useCallback(async () => {
    const covered = composerContextMeter?.compression?.covered;
    if (!Number.isInteger(covered) || covered <= 0 || locatingContextCompress) return;
    // 主动跳到摘要分界 = 离开底部去看别处：停掉流式跟随，否则下一个 token 就把人拉回底部
    autoFollowRef.current = false;
    let placement = contextCompressPlacement;
    const viewStart = Number(messageWindowMeta?.viewStart);
    if (Number.isFinite(viewStart) && covered < viewStart) {
      if (!panelId || typeof coreApi?.getConversationMessagesBefore !== "function" || loadingOlderRef.current) return;
      loadingOlderRef.current = true;
      setLoadingOlderMessages(true);
      setLocatingContextCompress(true);
      try {
        const loaded = await loadRawMessagesThroughIndex({
          targetIndex: covered,
          initialMessages: rawServerMessages,
          initialWindow: messageWindowMeta,
          pageSize: CHAT_MESSAGES_LOAD_OLDER,
          fetchPage: ({ before_index, limit }) => coreApi.getConversationMessagesBefore({
            conversationId: panelId,
            before_index,
            limit,
          }),
          shouldContinue: () => activePanelIdForCompactRef.current === panelId,
        });
        if (!loaded) return;
        const combined = loaded.messages;
        const windowMeta = loaded.window;
        let local = rawMessagesToLocal(combined);
        if (serverActiveChatV2RunIdRef.current) {
          local = truncateMessagesAfterLastUser(local, serverActiveChatV2RunIdRef.current);
        }
        suppressAutoScrollOnceRef.current = true;
        flushSync(() => {
          setRawServerMessages(combined);
          setMessages(local);
          setMessageWindowMeta(windowMeta);
        });
        placement = resolveContextCompressDividerPlacement({
          messageCount: local.length,
          rawMessages: combined,
          contextSummaries,
          activeContextSummaryId,
          rawViewOffset: windowMeta.viewStart,
          rawTotal: windowMeta.total,
        });
      } finally {
        loadingOlderRef.current = false;
        setLoadingOlderMessages(false);
        setLocatingContextCompress(false);
      }
    }
    const doFine = () => {
      noteRecommendationsProgrammaticScroll(550);
      scrollChatToContextCompressCentered(chatAreaRef);
    };
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (activePanelIdForCompactRef.current !== panelId) return;
        if (virtualMessageListRef.current?.scrollToContextCompressAnchor) {
          virtualMessageListRef.current.scrollToContextCompressAnchor(placement, doFine);
        } else {
          doFine();
        }
      });
    });
  }, [composerContextMeter, locatingContextCompress, contextCompressPlacement, messageWindowMeta,
    panelId, coreApi, rawServerMessages, contextSummaries, activeContextSummaryId]);

  const streamBlocksForUi = useMemo(() => mergeDocumentBlocks(currentAssistantBlocks), [currentAssistantBlocks]);

  const userMessageRegenDisabled = useMemo(
    () =>
      userMessageRegenDisabledConversationPanel({
        panelId,
        bootLoading,
        loading,
        streamingText,
        currentAssistantBlocks,
        streamStatus,
      }),
    [panelId, bootLoading, loading, streamingText, currentAssistantBlocks, streamStatus],
  );

  useEffect(() => {
    const cid = String(panelId || "").trim();
    if (!cid || !isActive || bootLoading || conversationDeleted || !coreApi) {
      return undefined;
    }
    let disposed = false;
    let timer = null;
    const statusEpoch = manualCompactStatusEpochRef.current.get(cid);
    const isStale = () => disposed || statusEpoch !== manualCompactStatusEpochRef.current.get(cid)
      || manualCompactInflightRef.current.has(cid);

    const applyStatus = (payload) => {
      const capability = readManualCompactionCapability(payload);
      setManualCompactCapabilitiesByConv((prev) => (
        prev[cid]?.extreme === capability.extreme ? prev : { ...prev, [cid]: capability }
      ));
      payload = normalizeManualCompactionStatusPayload(payload, cid);
      const next = payload?.trigger_kind === "automatic" && payload?.status === "running"
        ? null
        : manualCompactionStatusForUi(payload);
      setManualCompactByConv((prev) => {
        if (disposed) return prev;
        if (next) return { ...prev, [cid]: next };
        if (!Object.prototype.hasOwnProperty.call(prev, cid)) return prev;
        const copy = { ...prev };
        delete copy[cid];
        return copy;
      });
      return next;
    };

    const readStatus = async () => {
      if (isStale()) return;
      try {
        let payload = null;
        if (typeof coreApi.getCompactionStatus === "function") {
          payload = await coreApi.getCompactionStatus({ conversation_id: cid });
        } else if (coreApi.runtimeBaseUrl) {
          const response = await fetchRuntimeCoreOrV1(
            coreApi.runtimeBaseUrl,
            `/core/chat/conversations/${encodeURIComponent(cid)}/compact`,
          );
          payload = await response.json().catch(() => null);
          if (!response.ok) {
            throw new Error(String(payload?.message || payload?.error || `请求失败（HTTP ${response.status}）`));
          }
        } else {
          throw new Error("桌面核心服务未就绪");
        }
        payload = normalizeManualCompactionStatusPayload(payload, cid);
        if (isStale()) return;
        const next = applyStatus(payload);
        if (next?.state === "running") {
          timer = window.setTimeout(readStatus, 1500);
        } else if (
          next?.state === "compacted" &&
          typeof payload?.current_active_context_summary_id === "string" &&
          payload.current_active_context_summary_id !== activeSummaryIdForCompactRef.current &&
          typeof coreApi.getConversationMeta === "function"
        ) {
          const metaResult = await coreApi.getConversationMeta(cid);
          if (isStale()) return;
          const conv = metaResult?.conversation;
          if (conv && typeof conv === "object") {
            setActiveContextSummaryId(
              typeof conv.active_context_summary_id === "string" && conv.active_context_summary_id.trim()
                ? conv.active_context_summary_id.trim()
                : null,
            );
            setContextSummaries(Array.isArray(conv.context_summaries) ? conv.context_summaries : []);
            acceptContextUsageGet(cid, conv);
          }
        }
      } catch (err) {
        if (isStale()) return;
        applyStatus({
          status: "unknown",
          message: String(err?.message || "暂时无法确认压缩状态，请稍后刷新。"),
        });
      }
    };

    void readStatus();
    return () => {
      disposed = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [
    panelId,
    isActive,
    bootLoading,
    conversationDeleted,
    coreApi,
    manualCompactMonitorNonce,
    acceptContextUsageGet,
  ]);

  const autoCompacting = Boolean(isActive && loading && automaticCompaction
    && automaticCompaction.conversationId === panelId);
  const manualCompactControl = useMemo(() => {
    const cid = String(panelId || "").trim();
    if (!cid) {
      return { canCompact: false, disabledReason: "尚未创建对话，暂无可压缩内容" };
    }
    if (conversationDeleted) {
      return { canCompact: false, disabledReason: "对话已删除" };
    }
    if (bootLoading) {
      return { canCompact: false, disabledReason: "对话加载中，请稍候" };
    }
    if (!coreApi?.compactConversation && !coreApi?.runtimeBaseUrl) {
      return { canCompact: false, disabledReason: "桌面核心服务未就绪" };
    }
    if (autoCompacting || manualCompactByConv[cid]?.state === "running") {
      return { canCompact: false, disabledReason: "当前对话正在压缩中，请稍候" };
    }
    const runBusy = Boolean(
      loading ||
        streamingText ||
        streamStatus ||
        (Array.isArray(currentAssistantBlocks) && currentAssistantBlocks.length > 0) ||
        v2ResumeRunId,
    );
    if (runBusy) {
      return { canCompact: false, disabledReason: "对话正在运行中，请等待本轮回复结束后再压缩" };
    }
    const rawCount =
      messageWindowMeta != null && Number.isFinite(messageWindowMeta.total)
        ? messageWindowMeta.total
        : Array.isArray(rawServerMessages)
          ? rawServerMessages.length
          : messages.length;
    if (rawCount < 2) {
      return { canCompact: false, disabledReason: "对话消息过少，暂无可压缩内容" };
    }
    return { canCompact: true, disabledReason: "" };
  }, [
    panelId,
    bootLoading,
    conversationDeleted,
    coreApi,
    loading,
    streamingText,
    streamStatus,
    currentAssistantBlocks,
    v2ResumeRunId,
    autoCompacting,
    manualCompactByConv,
    messageWindowMeta,
    rawServerMessages,
    messages.length,
  ]);

  const handleManualCompact = useCallback(async (mode = "standard") => {
    const cid = String(panelId || "").trim();
    if (!cid || !manualCompactControl.canCompact) return;
    const extreme = mode === EXTREME_COMPACTION_MODE;
    if (extreme && !manualCompactCapabilitiesByConv[cid]?.extreme) return;
    const clientRequestId = extreme ? createManualCompactionRequestId() : "";
    if (manualCompactInflightRef.current.has(cid)) return;
    manualCompactInflightRef.current.add(cid);
    manualCompactStatusEpochRef.current.set(cid, {});
    setManualCompactByConv((prev) => ({
      ...prev,
      [cid]: { state: "running", message: "正在压缩当前对话上下文…" },
    }));
    try {
      const resolved = await resolveManualCompactionPost({
        submit: async () => {
          if (coreApi && typeof coreApi.compactConversation === "function") {
            const payload = await coreApi.compactConversation({
              conversation_id: cid,
              ...(extreme ? { mode: EXTREME_COMPACTION_MODE, client_request_id: clientRequestId } : {}),
            });
            const status = Number(payload?.http_status);
            return {
              httpStatus: Number.isFinite(status) ? status : 200,
              payload,
            };
          }
          if (coreApi?.runtimeBaseUrl) {
            const response = await fetchRuntimeCoreOrV1(
              coreApi.runtimeBaseUrl,
              `/core/chat/conversations/${encodeURIComponent(cid)}/compact`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(extreme
                  ? { mode: EXTREME_COMPACTION_MODE, client_request_id: clientRequestId }
                  : {}),
              },
            );
            return {
              httpStatus: response.status,
              payload: await response.json().catch(() => null),
            };
          }
          throw new Error("桌面核心服务未就绪");
        },
        readStatus: async () => {
          if (coreApi && typeof coreApi.getCompactionStatus === "function") {
            const payload = await coreApi.getCompactionStatus({
              conversation_id: cid,
              ...(clientRequestId ? { request_id: clientRequestId } : {}),
            });
            return normalizeManualCompactionStatusPayload(payload, cid);
          }
          if (coreApi?.runtimeBaseUrl) {
            const response = await fetchRuntimeCoreOrV1(
              coreApi.runtimeBaseUrl,
              `/core/chat/conversations/${encodeURIComponent(cid)}/compact${
                clientRequestId ? `?request_id=${encodeURIComponent(clientRequestId)}` : ""
              }`,
            );
            const payload = await response.json().catch(() => null);
            if (!response.ok) {
              throw new Error(`压缩状态查询失败（HTTP ${response.status}）`);
            }
            return normalizeManualCompactionStatusPayload(payload, cid);
          }
          throw new Error("桌面核心服务未就绪");
        },
      });
      const res = resolved.payload;

      if (res && res.compacted === true) {
        const activeSummaryRaw = res.active_context_summary_id ?? res.current_active_context_summary_id;
        const nextAid = typeof activeSummaryRaw === "string" && activeSummaryRaw.trim()
          ? activeSummaryRaw.trim()
          : null;
        if (activePanelIdForCompactRef.current === cid) {
          if (nextAid) setActiveContextSummaryId(nextAid);
          if (Array.isArray(res.context_summaries)) {
            setContextSummaries(res.context_summaries);
          }
          if (res.context_usage) {
            contextUsage.acceptGet(cid, {
              id: cid,
              active_context_summary_id: nextAid,
              context_usage: res.context_usage,
            });
          }
        }
        const generation = Number.isInteger(res.generation) ? res.generation : res.current_generation;
        const genNote = Number.isInteger(generation) ? `（第 ${generation} 代）` : "";
        setManualCompactByConv((prev) => ({
          ...prev,
          [cid]: { state: "compacted", message: `已完成上下文压缩${genNote}` },
        }));
        if (
          (resolved.source !== "post" || res.display_data_complete === false) &&
          typeof coreApi?.getConversationMeta === "function"
        ) {
          try {
            const metaResult = await coreApi.getConversationMeta(cid);
            const conv = metaResult?.conversation;
            if (activePanelIdForCompactRef.current === cid && conv && typeof conv === "object") {
              setActiveContextSummaryId(
                typeof conv.active_context_summary_id === "string" && conv.active_context_summary_id.trim()
                  ? conv.active_context_summary_id.trim()
                  : nextAid,
              );
              setContextSummaries(Array.isArray(conv.context_summaries) ? conv.context_summaries : []);
              acceptContextUsageGet(cid, conv);
            }
          } catch {
            // Core success remains authoritative; a later refresh can refill display-only data.
          }
        }
      } else {
        const next = manualCompactionStatusForUi(res) || {
          state: "error",
          message: MANUAL_COMPACTION_UNKNOWN_MESSAGE,
        };
        setManualCompactByConv((prev) => ({
          ...prev,
          [cid]: next,
        }));
        if (next.state === "running") {
          setManualCompactMonitorNonce((value) => value + 1);
        }
      }
    } catch {
      setManualCompactByConv((prev) => ({
        ...prev,
        [cid]: {
          state: "error",
          message: MANUAL_COMPACTION_UNKNOWN_MESSAGE,
        },
      }));
    } finally {
      manualCompactInflightRef.current.delete(cid);
    }
  }, [panelId, manualCompactControl.canCompact, manualCompactCapabilitiesByConv,
    coreApi, contextUsage, acceptContextUsageGet]);

  const handlePickFlowDocRef = useCallback(
    (payload) => {
      const id = String(payload?.docId || "").trim();
      if (!id) return;
      // 与 FlopsWeb onPickDocument 一致：选文档全文引用时顺手切进 cowriter 打开该文档。
      // 放在 bridge 分支前，避免走 bridge.insertRef 提前 return 时漏掉激活。
      // activate:false —— Docs 独立页的对话卡走这条：文档已经是宿主主视图了，不该再把本会话
      // 切成 cowriter 布局（那还会把 layout_mode/doc_ids 落库，污染这条会话在别处的形态）。
      if (payload?.activate !== false) onActivateCowriterFromDoc(id);
      const name = String(payload?.title || "").trim() || id;
      const dt = typeof payload?.docType === "string" ? payload.docType.trim().toLowerCase() : "";
      const refPayload = {
        key: `flowdoc_full:${id}`,
        kind: "flowdoc_full",
        title: name,
        content_md: "",
        char_count: 0,
        captured_at: Math.floor(Date.now() / 1000),
        source: {
          doc_id: id,
          ...(dt ? { doc_type: dt } : {}),
        },
        mention_text: `@${truncateMentionTitle(name)}`,
      };
      const bridge = editComposerBridgeRef.current;
      if (bridge) {
        bridge.insertRef(refPayload);
        requestAnimationFrame(() => bridge.focus?.());
        return;
      }
      insertRefIntoComposer(refPayload);
      requestAnimationFrame(() => composerRef.current?.focus?.());
    },
    [insertRefIntoComposer, onActivateCowriterFromDoc],
  );

  /**
   * 工作区对话卡（项目页任务节点 / Docs 页文档节点右键「引用到对话」）下发的引用请求：
   * requestId 单调自增去重，消费一次即回报宿主清除。只有 ProjectChatDock 会下发该 prop，
   * 普通聊天 tab 恒为 null，不进此路径。
   */
  const handledHostRefReqIdRef = useRef(0);
  useEffect(() => {
    const req = hostRefRequest;
    if (!req || req.requestId == null) return;
    if (req.requestId === handledHostRefReqIdRef.current) return;
    handledHostRefReqIdRef.current = req.requestId;
    if (req.kind === "flowdoc") {
      handlePickFlowDocRef({ docId: req.docId, title: req.title, activate: false });
    } else {
      void insertFlowtaskTaskRef(req);
    }
    onHostRefConsumed?.(req.requestId);
  }, [hostRefRequest, insertFlowtaskTaskRef, handlePickFlowDocRef, onHostRefConsumed]);

  /**
   * Composer 加号 → Coplanner 项目：切进 coplanner 工作区并打开所选项目（非文档引用，不插 pill）。
   */
  const handleOpenCoplannerFromComposer = useCallback(
    (projectId) => {
      const pid = String(projectId || "").trim();
      if (!pid) return;
      setWorkspaceMinimized(false);
      setChatLayoutMode("coplanner");
      openCoplannerProject(pid);
    },
    [openCoplannerProject, setWorkspaceMinimized],
  );

  /**
   * Composer 加号 → Cocoder：只打开「添加根目录」弹窗，保留当前模式。
   * 确认添加真实根后由 addCocoderRoot 落库并切到 cocoder；取消不改变模式。已有根时再点 = 追加一个根。
   */
  const handleOpenCocoderFromComposer = useCallback(() => {
    setCocoderAddOpen(true);
  }, []);

  /**
   * 粘贴 FlowDoc 访问链接 → 转引用 pill + 顺手开 cowriter（与 FlopsWeb onComposerPasteText 一致）。
   * 返回 true 表示已消费（composer 阻止默认粘贴）。
   */
  const insertConversationRef = useInsertConversationReference({
    api: conversationRefsApi, beginRef: beginComposerRef, recordsRef: refDataByKeyRef,
  });
  const pasteConversationReference = useConversationReferencePaste({
    api: conversationRefsApi, beginRef: beginComposerRef, recordsRef: refDataByKeyRef,
  });
  /**
   * 顶部对话 / 文档 / 网页 / 代码标签拖入聊天 composer：在精确插入光标处落入对应既有引用类型，
   * 复用既有身份与权限语义（不做正文拷贝或纯文本降级）。
   */
  const auxRefInsertCallbacksRef = useRef({
    insertCocoderSelectionRef: null,
    handlePickSelectionAsChatRef: null,
    insertFlowtaskTaskRef: null,
  });

  const handleDropTabRef = useCallback(
    (refDesc) => {
      if (!refDesc || !composerAccessRef.current.act) return;
      if (refDesc.kind === "conversation_full") {
        const cid = String(refDesc.conversationId || "").trim();
        if (!cid) return;
        insertConversationRef(cid, null);
        return;
      }
      if (refDesc.kind === "flowdoc_full") {
        const id = String(refDesc.docId || "").trim();
        if (!id) return;
        const name = String(refDesc.title || "").trim() || id;
        const dt = typeof refDesc.docType === "string" ? refDesc.docType.trim().toLowerCase() : "";
        insertRefIntoComposer({
          key: `flowdoc_full:${id}`,
          kind: "flowdoc_full",
          title: name,
          content_md: "",
          char_count: 0,
          captured_at: Math.floor(Date.now() / 1000),
          source: {
            doc_id: id,
            ...(dt ? { doc_type: dt } : {}),
          },
          mention_text: `@${truncateMentionTitle(name)}`,
        });
        requestAnimationFrame(() => composerRef.current?.focus?.());
        return;
      }
      if (refDesc.kind === "browser_tab_full") {
        const wid = String(refDesc.windowId || "").trim();
        if (!wid) return;
        const url = String(refDesc.url || "").trim();
        const title = String(refDesc.title || "").trim() || url || "浏览器标签页";
        insertReadyRef({
          key: `browser_tab_full:${wid}`,
          kind: "browser_tab_full",
          title,
          mention_text: `@${truncateMentionTitle(title)}`,
          content_md: "",
          char_count: 0,
          captured_at: Math.floor(Date.now() / 1000),
          source: {
            window_id: wid,
            executor_id: String(refDesc.executorId || ""),
            url,
            title,
          },
        });
        return;
      }
      if (refDesc.kind === "local_file_full") {
        const p = String(refDesc.path || "").trim();
        if (!p) return;
        insertCocoderFileRef({
          deviceId: refDesc.deviceId,
          path: p,
          name: refDesc.name,
        });
        return;
      }
      if (refDesc.kind === "local_file_lines") {
        const p = String(refDesc.path || "").trim();
        if (!p) return;
        auxRefInsertCallbacksRef.current.insertCocoderSelectionRef?.({
          deviceId: refDesc.deviceId,
          path: p,
          name: refDesc.name,
          lineStart: refDesc.lineStart,
          lineEnd: refDesc.lineEnd,
          text: refDesc.text,
        });
        return;
      }
      if (refDesc.kind === "flowdoc_selection") {
        auxRefInsertCallbacksRef.current.handlePickSelectionAsChatRef?.({
          docId: refDesc.docId,
          title: refDesc.title,
          selectionMd: refDesc.selectionMd,
        });
        return;
      }
      if (refDesc.kind === "flowtask_task") {
        auxRefInsertCallbacksRef.current.insertFlowtaskTaskRef?.({
          taskId: refDesc.taskId,
          projectId: refDesc.projectId,
          title: refDesc.title,
          mode: refDesc.mode || "task",
        });
      }
    },
    [insertConversationRef, insertRefIntoComposer, insertReadyRef, insertCocoderFileRef],
  );

  const onComposerPasteText = useCallback(
    (text) => {
      if (pasteConversationReference(text)) return true;
      const docId = parseFlowDocUrl(text);
      if (!docId) return false;
      // cowriter 立开走同步路径，不等 title 拉回，匹配 picker 体验
      onActivateCowriterFromDoc(docId);
      (async () => {
        let label = "";
        let docType = "";
        try {
          const tm = new DocTreeManager({
            getAuthHeaders,
            getConversationId: () => String(panelId || "").trim(),
            baseUrl: cowriterFlowdocTxBase,
          });
          const item = await tm.getItem(docId);
          label = String(item?.name || "").trim();
          docType = String(item?.type || "").trim();
        } catch {
          /* 离线 / 无权限：用 docId 兜底，仍能插入 pill */
        }
        handlePickFlowDocRef({ docId, title: label, docType });
      })();
      return true;
    },
    [pasteConversationReference, onActivateCowriterFromDoc, getAuthHeaders, panelId, cowriterFlowdocTxBase, handlePickFlowDocRef],
  );

  const askAnswerInFlightRef = useRef(false);

  /**
   * ask_user_question 点选：共享卡片(UI 层)只派发抽象意图 flopsAskUserAnswer(detail.{conversationId, answers, nonce, ack})，
   * 不关心传输；协议层各端各管各的——
   *   - desktop：走 coreApi（renderer→core→server），由 core 取本机缓存的 K_conv 现场附 k_conv_wire
   *     （与 submitSafetyDecision 同款）。desktop 的 K_conv 在 core 手里，renderer 不直连 flops server。
   *   - web：在 Chat.jsx 里 renderer 直连 server（同源后端 + renderer 端 K_conv 缓存），不经过本路径。
   * 写后端解阻塞当前挂起等待的本轮 run，答案作为该工具返回值回到主 agent，同一轮续跑（不结束本轮）。
   * 仅在 Core 确认提交成功后才写入 pendingAskAnswerOverlayRef 与 messages 覆盖，失败时经 ack 回传错误供卡片重试。
   */
  useEffect(() => {
    const onAnswer = (e) => {
      const answers = e?.detail?.answers;
      if (!Array.isArray(answers) || !answers.length) return;
      const cid = String(panelId || "").trim();
      if (!cid) return;
      // 多 tab：所有打开的会话面板共享这个全局监听器。卡片在 detail 里带了所属会话 id；
      // 非本会话的事件直接放行，否则每个面板都会用各自 panelId 提交 → 命中「Not found」+ 计时器撞名。
      const evCid = String(e?.detail?.conversationId || "").trim();
      if (evCid && evCid !== cid) return;
      // 同一会话可能同时挂载两个面板实例（欢迎槽 adopt 的 cid 与列表里同 cid 的 tab），二者都挂着这个全局
      // 监听器、evCid 又都命中本 cid → 一次点击会被两个面板各处理一遍：双份 POST + 双份轮询（各自的单飞 ref
      // 互不相干），正是日志里「同一次点击却跑出多轮 poll / 多次 sse-subscribe」的来源之一。只让当前激活的那个
      // 面板处理；隐藏/inert 的副本（用户根本点不到它的卡）直接放行。
      if (!isActiveRef.current) return;
      const ack = typeof e?.detail?.ack === "function" ? e.detail.ack : null;
      if (!coreApi || typeof coreApi.submitAskAnswer !== "function") {
        console.error("[ask/answer] coreApi.submitAskAnswer 不可用");
        ack?.({ ok: false, error: "客户端提交接口不可用" });
        return;
      }
      if (askAnswerInFlightRef.current) {
        ack?.({ ok: false, error: "正在提交中，请稍候" });
        return;
      }
      askAnswerInFlightRef.current = true;
      const submitPromise = (async () => {
        try {
          // 续起窗口内先开 inbox 退避：Core 轮询期间若续起 run 的 inbox 信号先到，走快路径 adopt
          // （见下方 inbox-handler 的 decisionResumePendingRef 分支）抢在本次 IPC 返回前续订，且不触发整屏 boot。
          decisionResumePendingRef.current = true;
          // 方案 C：把"等新 run 出现"的轮询从 renderer 主线程（被上一题 SSE 流式渲染压满，实测回调被推迟 ~2.2s）
          // 下放到 Core——submitAskAnswer 内部 POST 后在 Core 进程轮询 /meta，命中即把新 run_id 随响应带回
          // （resume_run_id）。renderer 拿到单次 adopt 即订阅，无需前端 rAF/setTimeout 轮询。
          // prev_run_id：把答前已知的 active run 带上，让 Core 只接受"新"run（避免命中残留旧值）。
          const askRes = await coreApi.submitAskAnswer({
            conversation_id: cid,
            answers,
            prev_run_id: serverActiveChatV2RunIdRef.current || "",
          });
          if (askRes && typeof askRes === "object" && askRes.ok === false) {
            decisionResumePendingRef.current = false;
            const errMsg = askRes.error || askRes.detail || askRes.message || "提交失败，请重试";
            console.error("[ask/answer]", errMsg);
            return { ok: false, error: errMsg };
          }
          // 仅在 Core/服务端确认提交成功后记下答案并覆盖当前 messages，避免失败时误显「已回应」且锁死重试。
          pendingAskAnswerOverlayRef.current = answers;
          setMessages((prev) => applyLocalAskAnswerOverlay(prev, answers));
          // 用户已答复：解除上一轮「parked 的挂起 run」退避（见 resumedAwaitingRunIdRef）。
          resumedAwaitingRunIdRef.current = null;
          const resumeRid = String(askRes?.resume_run_id || "").trim();
          if (resumeRid) {
            // 快路径：Core 已在后台轮到新 run，直接走共享落地路径订阅（与 inbox 推送同一函数，内部幂等）。
            adoptResumeRunRef.current?.(resumeRid, "post");
          } else {
            // 兜底：老 Core 无 resume_run_id（或 Core 轮询超时未命中）→ 退回前端轮询（自带退避/收口）。
            pollResumeRunRef.current?.(cid);
          }
          return { ok: true };
        } catch (err) {
          // 失败别把 inbox 永久卡在退避态：清掉续起窗口标志；同时不污染 overlay/messages 供卡片重试。
          decisionResumePendingRef.current = false;
          const errMsg = err?.message || String(err || "提交失败，请重试");
          console.error("[ask/answer]", errMsg);
          return { ok: false, error: errMsg };
        } finally {
          askAnswerInFlightRef.current = false;
        }
      })();
      ack?.(submitPromise);
    };
    window.addEventListener("flopsAskUserAnswer", onAnswer);
    return () => window.removeEventListener("flopsAskUserAnswer", onAnswer);
  }, [panelId, coreApi]);

  /**
   * show_visual 图卡回注：与 ask_user_question 同一分工——共享卡片(iframe 里的 sendPrompt)只派发
   * 抽象意图 flopsWidgetSend，宿主负责拼【图卡·title】溯源前缀并把它当作一条新的**用户消息**发出，
   * agent 据前缀认出是自己画的哪张卡。空闲直发（handleSendMessage override），忙态入待发队列（P2）。
   * 去重(nonce)/软上限/回执逻辑与 Web Chat.jsx 逐字一致，常量同取 widgetEchoFormat.js。
   */
  const widgetEchoSeenNoncesRef = useRef(new Set());
  const widgetEchoQueuedRef = useRef(0);
  // 回合收尾（loading 落定）→ 队列由服务端依序续发，忙态计数归零
  useEffect(() => {
    if (!loading) widgetEchoQueuedRef.current = 0;
  }, [loading]);
  useEffect(() => {
    const ack = (nonce, status) => {
      try {
        window.dispatchEvent(new CustomEvent(WIDGET_ECHO_ACK_EVENT, { detail: { nonce, status } }));
      } catch {
        /* ignore */
      }
    };
    const onWidgetSend = (e) => {
      const d = e?.detail || {};
      const cid = String(panelId || "").trim();
      if (!cid) return;
      // 多 tab：全局监听器人手一份，只处理本会话；同 cid 双面板时只让当前激活那个动手（同 ask 卡）
      if (String(d.conversationId || "") !== cid) return;
      if (!isActiveRef.current) return;
      const nonce = String(d.nonce || "");
      if (!nonce || widgetEchoSeenNoncesRef.current.has(nonce)) return;
      widgetEchoSeenNoncesRef.current.add(nonce);
      if (widgetEchoSeenNoncesRef.current.size > 64) widgetEchoSeenNoncesRef.current.clear();
      const text = String(d.text || "").trim().slice(0, WIDGET_ECHO_MAX_TEXT);
      if (!text) return;
      if (!composerAccessRef.current.act) { ack(nonce, "dropped"); return; }
      const outbound = formatWidgetEcho(d.title, text);
      if (loadingRef.current) {
        // 忙态：入待发队列。软上限挡住「图卡狂点把队列灌满」，超出直接丢并回执给卡片提示。
        if (widgetEchoQueuedRef.current >= WIDGET_ECHO_QUEUE_SOFT_MAX) {
          ack(nonce, "dropped");
          return;
        }
        widgetEchoQueuedRef.current += 1;
        ack(nonce, "queued");
        void enqueueMessageRef.current?.({ overrideText: outbound });
      } else {
        ack(nonce, "sent");
        void handleSendMessageRef.current?.(undefined, { overrideText: outbound });
      }
    };
    window.addEventListener(WIDGET_ECHO_EVENT, onWidgetSend);
    return () => window.removeEventListener(WIDGET_ECHO_EVENT, onWidgetSend);
  }, [panelId]);

  const handlePickSelectionAsChatRef = useCallback(
    (payload) => {
      const { docId, title, selectionMd, lineStart, lineEnd, docType, hostDocId, hostDocType, hostTitle } = payload || {};
      const id = typeof docId === "string" ? docId.trim() : "";
      const md = typeof selectionMd === "string" ? selectionMd : "";
      if (!id || !md.trim()) return;
      const titleStr = String(title || id);
      const titleShort = truncateMentionTitle(titleStr);
      const lineSuffix = formatMentionLineRange(lineStart, lineEnd);
      const dt = typeof docType === "string" ? docType.trim().toLowerCase() : "";
      const hostId = typeof hostDocId === "string" ? hostDocId.trim() : "";
      const hostDt = typeof hostDocType === "string" ? hostDocType.trim().toLowerCase() : "";
      const hostTitleStr = typeof hostTitle === "string" ? hostTitle.trim() : "";
      const mention = lineSuffix ? `@${titleShort} ${lineSuffix}` : `@${titleShort}·摘录`;
      const head = md.slice(0, 24).replace(/\s+/g, " ");
      const lineKey = lineSuffix ? lineSuffix.slice(1, -1) : "noLine";
      // 加 host 段以避免同一 subdoc 被嵌进不同 paper 时键碰撞（与 FlopsWeb 一致）
      const hostKey = hostId ? `@${hostId}` : "";
      const key = `flowdoc_selection:${id}${hostKey}:${lineKey}:${md.length}:${head}`;
      const refPayload = {
        key,
        kind: "flowdoc_selection",
        title: titleStr,
        content_md: md,
        char_count: md.length,
        captured_at: Math.floor(Date.now() / 1000),
        source: {
          doc_id: id,
          ...(dt ? { doc_type: dt } : {}),
          ...(Number.isInteger(lineStart) && lineStart > 0 ? { line_start: lineStart } : {}),
          ...(Number.isInteger(lineEnd) && lineEnd > 0 ? { line_end: lineEnd } : {}),
          ...(hostId ? { host_doc_id: hostId } : {}),
          ...(hostId && hostDt ? { host_doc_type: hostDt } : {}),
          ...(hostId && hostTitleStr ? { host_title: hostTitleStr } : {}),
        },
        mention_text: mention,
      };
      const bridge = editComposerBridgeRef.current;
      if (bridge) {
        bridge.insertRef(refPayload);
        requestAnimationFrame(() => bridge.focus?.());
        return;
      }
      insertRefIntoComposer(refPayload);
      requestAnimationFrame(() => composerRef.current?.focus?.());
    },
    [insertRefIntoComposer],
  );

  const [recommendationRefresh, setRecommendationRefresh] = useState(0);
  const [protectedOfferState, setProtectedOfferState] = useState(null);
  const protectedAccount = `${session?.server_base_url || ""}:${session?.user_id || ""}`;
  useEffect(() => {
    if (!isActive || !panelId) return undefined;
    const refresh = () => setRecommendationRefresh(count => count + 1);
    const unsubscribe = subscribeAppForeground(refresh);
    return () => {
      unsubscribe();
    };
  }, [isActive, panelId]);

  const recommendationTail = inputPresentation.messages.at(-1);
  const recommendationMessageId = recommendationTail?.role === "assistant" ? recommendationTail._msg_id : null;
  const recommendationRefreshKey = useMemo(
    () => ({ rawServerMessages, recommendationRefresh }),
    [rawServerMessages, recommendationRefresh],
  );
  const loadRecommendations = useCallback((conversationId, signal) => loadReplyRecommendations({
    serverBase: getServerBaseUrl(), conversationId, headers: getAuthHeaders(), signal, coreApi,
  }), [coreApi, getAuthHeaders, getServerBaseUrl]);
  const replyRecommendations = useReplyRecommendations({
    conversationId: panelId,
    assistantMessageId: recommendationMessageId,
    runId: recommendationTail?.role === "assistant" ? recommendationTail.run_id : null,
    enabled: Boolean(session && getServerBaseUrl() && isActive && !bootLoading && !loading &&
      !conversationDeleted && !v2ResumeRunId && !pendingSafetyReview && !directInputs.length &&
      inputPresentation.queue.length === 0),
    load: loadRecommendations,
    refreshKey: recommendationRefreshKey,
  });
  const canUseReplyRecommendations = !composerStatus.hasPendingRefs &&
    !pendingAttachments.length && editingUserAfterIndex == null;
  const resumeSnapshotCurrent = resumeSnapshot?.id === panelId && resumeSnapshot.account === resumeAccount;
  const protectedHistoryCurrent = protectedResumeHistory?.id === panelId &&
    protectedResumeHistory.account === resumeAccount;
  const resumeProtectedHistoryKnown = !resumeSnapshot?.protectedHistory ||
    (protectedHistoryCurrent && protectedResumeHistory.safe);
  const resumeScope = JSON.stringify([resumeAccount, panelId]);
  const resumeKey = resumeSnapshotCurrent && JSON.stringify([resumeScope, resumeSnapshot.epoch]);
  const resumeEligible = resumeKey && resumeSnapshot.idle && resumeEvidence !== null &&
    resumeSnapshot.evidence === resumeEvidence && resumeProtectedHistoryKnown &&
    dismissedResume.get(resumeScope) !== resumeKey && dismissedRecommendationRef.current !== resumeKey &&
    session && isActive && !bootLoading && !loading && !conversationDeleted && !v2ResumeRunId &&
    !pendingSafetyReview && !directInputs.length && inputPresentation.queue.length === 0;
  const resumeEpoch = resumeEligible ? resumeSnapshot.epoch : null;
  const now = Date.now();
  const resumeSuggestion = conversationResumeSuggestion(resumeEpoch, now);
  useEffect(() => {
    if (resumeEpoch === null) return undefined;
    // Update the label at the next boundary, including the first three-hour threshold.
    const deadline = conversationResumeSuggestion(resumeEpoch)?.nextChange ?? resumeEpoch + 3 * 60 * 60 * 1000;
    const timer = setTimeout(() => refreshResumeClock(count => count + 1),
      Math.min(2_147_483_647, Math.max(1, deadline - Date.now())));
    const unsubscribe = subscribeAppForeground(() => refreshResumeClock(count => count + 1));
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [resumeEpoch, resumeSuggestion?.nextChange, resumeClockTick]);
  const resumeText = resumeSuggestion?.text || null;
  const isResumeCurrent = useCallback(option => (
    getResumeEvidence() === resumeEvidence && conversationResumeSuggestion(resumeEpoch)?.text === option
  ), [getResumeEvidence, resumeEvidence, resumeEpoch]);
  const dismissResumeSuggestion = useCallback(() => {
    if (resumeKey) setDismissedResume(previous => new Map(previous).set(resumeScope, resumeKey));
  }, [resumeScope, resumeKey]);

  const recommendationsEligible = Boolean(
    session && isActive && !bootLoading && !loading && !conversationDeleted &&
    !v2ResumeRunId && !pendingSafetyReview && !directInputs.length && inputPresentation.queue.length === 0,
  );
  const activeRecommendations = selectActiveRecommendations({
    replyRecommendations,
    protectedOfferState,
    panelId,
    protectedAccount,
    resumeAccount,
    eligible: recommendationsEligible,
  });
  const recommendationKey = activeRecommendations?.key ?? null;
  const modelOptions = recommendationKey && dismissedRecommendationRef.current !== recommendationKey
    ? activeRecommendations.options : null;
  const candidateOrdinaryOptions = !loading && canUseReplyRecommendations
    ? resolveReplySuggestionOptions(resumeText, modelOptions) : null;
  recommendationMatchContextRef.current = {
    options: candidateOrdinaryOptions,
    resumeText,
    resumeKey,
    recommendationKey,
    isResumeCurrent,
    expiresAt: activeRecommendations?.expiresAt ?? 0,
    encrypted: Boolean(activeRecommendations?.encrypted),
    isProtected: Boolean(activeRecommendations?.isProtected),
  };
  const selectedOption = selectedRecommendation?.isTabPreview &&
    (selectedRecommendation.key === recommendationKey || selectedRecommendation.key === resumeKey) &&
    candidateOrdinaryOptions?.includes(selectedRecommendation.text)
    ? selectedRecommendation.text : null;
  const ordinaryOptions = candidateOrdinaryOptions && (composerStatus.isEmpty || selectedOption)
    ? candidateOrdinaryOptions : null;
  const hasAvailableReplySuggestions = Boolean(ordinaryOptions?.length);
  const ordinaryRecommendationsGenerating = replyRecommendations?.status === "generating";
  const protectedRecommendationsGenerating = Boolean(
    protectedOfferState?.conversationId === panelId &&
    protectedOfferState.accountId === protectedAccount &&
    protectedOfferState.generating === true,
  );
  const recommendationsGenerating = Boolean(
    !hasAvailableReplySuggestions &&
    recommendationsEligible &&
    !loading &&
    canUseReplyRecommendations &&
    composerStatus.isEmpty &&
    (ordinaryRecommendationsGenerating || protectedRecommendationsGenerating),
  );
  const lastConvMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const continuationTailKey = `${panelId || ""}::${messages.length}::${lastConvMessage?._msg_id || lastConvMessage?.id || ""}::${lastConvMessage?.run_id || ""}`;
  const continuationTailKeyRef = useRef(continuationTailKey);
  continuationTailKeyRef.current = continuationTailKey;
  const continuationEligible = Boolean(
    panelId &&
    session &&
    isActive &&
    !bootLoading &&
    !loading &&
    !conversationDeleted &&
    !v2ResumeRunId &&
    !pendingSafetyReview &&
    !directInputs.length &&
    inputPresentation.queue.length === 0 &&
    !composerStatus.hasPendingRefs &&
    editingUserAfterIndex == null &&
    dictationState === "idle" &&
    !pendingAttachments.some((a) => a.status === "uploading" || a.status === "error") &&
    messages.length > 0,
  );
  const resetDraftContinuation = useCallback(({ revertProtectedPreview = false } = {}) => {
    draftContinuationSeqRef.current += 1;
    const cur = draftContinuationRef.current;
    if (revertProtectedPreview && shouldRevertContinuationOnRevoke(cur) && composerRef.current?.applyContinuationDocument) {
      applyingContinuationRef.current = true;
      try {
        composerRef.current.applyContinuationDocument(appendContinuationToSlateDocument(cur.baseDocument, ""));
      } finally {
        applyingContinuationRef.current = false;
      }
    }
    if (cur.status !== "idle") {
      draftContinuationRef.current = IDLE_DRAFT_CONTINUATION;
      setDraftContinuation(IDLE_DRAFT_CONTINUATION);
    }
  }, []);
  useEffect(() => {
    if (!continuationEligible) {
      resetDraftContinuation({ revertProtectedPreview: true });
    }
  }, [continuationEligible, resetDraftContinuation]);
  useEffect(() => {
    const cur = draftContinuationRef.current;
    if (cur.status !== "idle" && cur.tailKey !== continuationTailKey) {
      resetDraftContinuation({ revertProtectedPreview: true });
    }
  }, [continuationTailKey, resetDraftContinuation]);
  useEffect(() => {
    const onRevokeOrHide = () => {
      const cur = draftContinuationRef.current;
      if (cur.status === "loading" || cur.encrypted || cur.protected) {
        resetDraftContinuation({ revertProtectedPreview: true });
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") onRevokeOrHide();
    };
    const onAuthChanged = (event) => {
      if (!event?.detail?.conversationId || event.detail.conversationId === panelId) {
        onRevokeOrHide();
      }
    };
    window.addEventListener("offline", onRevokeOrHide);
    window.addEventListener("flopsInboxDisconnected", onRevokeOrHide);
    window.addEventListener("flopsReplyAuthorizationChanged", onAuthChanged);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("offline", onRevokeOrHide);
      window.removeEventListener("flopsInboxDisconnected", onRevokeOrHide);
      window.removeEventListener("flopsReplyAuthorizationChanged", onAuthChanged);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [panelId, resetDraftContinuation]);
  const applyContinuationDocumentSafe = useCallback((doc) => {
    const composer = composerRef.current;
    if (!composer?.applyContinuationDocument) return;
    applyingContinuationRef.current = true;
    try {
      composer.applyContinuationDocument(doc);
    } finally {
      applyingContinuationRef.current = false;
    }
  }, []);
  const applyDraftContinuationOption = useCallback((option, sendNow) => {
    const cur = draftContinuationRef.current;
    const composer = composerRef.current;
    if (
      !composer ||
      cur.status !== "ready" ||
      !cur.visible ||
      !cur.options.includes(option) ||
      !isActiveRef.current ||
      loadingRef.current ||
      !composerAccessRef.current.act ||
      panelIdRef.current !== panelId ||
      agentSwitchBusyRef.current ||
      scrollComposingRef.current ||
      composer.hasPendingRefs()
    ) {
      return false;
    }
    const nextDoc = appendContinuationToSlateDocument(cur.baseDocument, option);
    if (sendNow) {
      finishDictationBeforeRecommendationSend({
        dictationState,
        dictationLocked,
        flushDictationForSend,
        cancelLocalDictation,
      });
      draftContinuationSeqRef.current += 1;
      draftContinuationRef.current = IDLE_DRAFT_CONTINUATION;
      setDraftContinuation(IDLE_DRAFT_CONTINUATION);
      applyContinuationDocumentSafe(nextDoc);
      composer.focus();
      void handleSendMessageRef.current?.(undefined);
      return true;
    }
    const idx = cur.options.indexOf(option);
    const activeSignature = computeDraftSignature({
      text: `${cur.baseText}${option}`,
      skillSlug: cur.baseSkillSlug,
      refKeys: cur.baseRefKeys,
    });
    const nextState = { ...cur, activeIndex: idx, activeSignature, visible: true };
    draftContinuationRef.current = nextState;
    setDraftContinuation(nextState);
    applyContinuationDocumentSafe(nextDoc);
    composer.focus();
    return true;
  }, [
    panelId,
    dictationState,
    dictationLocked,
    flushDictationForSend,
    cancelLocalDictation,
    applyContinuationDocumentSafe,
  ]);
  const requestDraftContinuation = useCallback(async () => {
    const composer = composerRef.current;
    const cid = String(panelIdRef.current || "").trim();
    if (!composer || !cid || !continuationEligible || typeof coreApi?.replyContinuation !== "function") {
      return false;
    }
    const draftText = composer.getText();
    if (!draftText || !draftText.trim()) return false;
    const refKeys = composer.getRefKeys?.() || [];
    const skillSlug = composer.getSkillSlug?.() || null;
    const baseSignature = computeDraftSignature({ text: draftText, skillSlug, refKeys });
    const baseDocument = composer.getDocumentSnapshot?.() || latestComposerDocumentRef.current;
    const tailKey = continuationTailKeyRef.current;
    const seq = ++draftContinuationSeqRef.current;

    const loadingState = beginDraftContinuationLoading({
      conversationId: cid,
      tailKey,
      requestSeq: seq,
      baseSignature,
      baseText: draftText,
      baseSkillSlug: skillSlug,
      baseRefKeys: refKeys,
      baseDocument,
    });
    draftContinuationRef.current = loadingState;
    setDraftContinuation(loadingState);
    recommendationsScrollRef.current?.expand?.(Date.now());
    setRecommendationsScrollHidden(false);

    const { draftRefs, draftAttachments } = buildContinuationDraftContext({
      refKeys,
      refDataByKey: refDataByKeyRef.current,
      pendingAttachments: pendingAttachmentsForDraftRef.current,
    });

    try {
      const response = await coreApi.replyContinuation({
        conversationId: cid,
        draftText,
        maxOptions: 1,
        ...(draftRefs.length > 0 ? { draftRefs } : {}),
        ...(draftAttachments.length > 0 ? { draftAttachments } : {}),
      });
      if (
        draftContinuationSeqRef.current !== seq ||
        panelIdRef.current !== cid ||
        continuationTailKeyRef.current !== tailKey ||
        loadingRef.current ||
        !isActiveRef.current
      ) {
        return false;
      }
      const nextState = resolveDraftContinuationSuccess(draftContinuationRef.current, {
        conversationId: cid,
        tailKey,
        requestSeq: seq,
        currentSignature: composerDraftSignatureRef.current,
        options: response?.options,
        encrypted: Boolean(response?.encrypted),
        isProtected: Boolean(response?.protected),
      });
      draftContinuationRef.current = nextState;
      setDraftContinuation(nextState);
      return nextState.status === "ready";
    } catch (err) {
      const status = Number.isFinite(Number(err?.status)) ? Number(err.status) : null;
      const code = typeof err?.code === "string" && /^[a-z0-9_.:-]{1,64}$/i.test(err.code) ? err.code : "";
      const name = typeof err?.name === "string" && /^[a-z0-9_.-]{1,64}$/i.test(err.name) ? err.name : "Error";
      console.warn("[draft-continuation] request_failed", {
        name,
        ...(status !== null ? { status } : {}),
        ...(code ? { code } : {}),
      });
      if (draftContinuationSeqRef.current === seq) {
        draftContinuationRef.current = IDLE_DRAFT_CONTINUATION;
        setDraftContinuation(IDLE_DRAFT_CONTINUATION);
      }
      return false;
    }
  }, [continuationEligible, coreApi]);

  const effectiveRecommendations = resolveEffectiveRecommendationDisplay({
    ordinaryOptions,
    ordinarySelected: selectedOption,
    ordinaryGenerating: recommendationsGenerating,
    continuationState: draftContinuation,
    composerIsEmpty: composerStatus.isEmpty,
    composerSignature: composerDraftSignature,
    ordinaryPreviewActive: Boolean(selectedOption),
    continuationEligible,
  });
  const recommendationsScrollCollapsed = Boolean(
    recommendationsScrollHidden && !selectedOption && effectiveRecommendations.mode !== "continuation",
  );
  const recommendationTurnRunId = recommendationTail?.role === "assistant" ? (recommendationTail.run_id || "") : "";
  const recommendationScrollScopeKey = `${panelId || ""}::${recommendationMessageId || ""}::${recommendationTurnRunId}::${resumeKey || ""}`;
  const prevRecommendationScrollPanelIdRef = useRef(panelId);
  useEffect(() => {
    const el = chatAreaRef.current;
    const panelSwitched = prevRecommendationScrollPanelIdRef.current !== panelId;
    prevRecommendationScrollPanelIdRef.current = panelId;
    const distFromBottom = el
      ? Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop)
      : 0;
    const keepCollapsed =
      !panelSwitched &&
      !autoFollowRef.current &&
      recommendationsScrollRef.current?.collapsed === true &&
      distFromBottom > 36;
    recommendationsScrollRef.current?.reset?.({
      scrollTop: el?.scrollTop ?? 0,
      scrollHeight: el?.scrollHeight ?? 0,
      clientHeight: el?.clientHeight ?? 0,
      expanded: !keepCollapsed,
    });
    setRecommendationsScrollHidden(keepCollapsed);
  }, [recommendationScrollScopeKey, panelId]);
  useEffect(() => {
    if (!selectedOption) return;
    recommendationsScrollRef.current?.expand?.(Date.now());
    setRecommendationsScrollHidden(false);
  }, [selectedOption]);
  useEffect(() => {
    const composer = composerRef.current;
    if (!composer) return;
    const linked = linkedRecommendationRef.current;
    if (loading || !canUseReplyRecommendations || composer.isEmpty()) {
      if (linked && (loading || !canUseReplyRecommendations)) {
        const shouldClear = shouldClearUnadoptedPreviewOnUnlink({ linked, composerText: composer.getText() });
        linkedRecommendationRef.current = null;
        protectedRecommendationDraftRef.current = false;
        setSelectedRecommendation(null);
        if (shouldClear) {
          composer.clear();
        }
      }
      return;
    }
    const isPlain = !composer.hasPendingRefs?.() && !composer.getRefKeys?.()?.length && !composer.getSkillSlug?.();
    if (!isPlain || composer.isComposing?.()) {
      if (linked) {
        linkedRecommendationRef.current = null;
        protectedRecommendationDraftRef.current = false;
        setSelectedRecommendation(null);
      }
      return;
    }
    const matched = resolveOrdinaryRecommendationMatch(composer.getText());
    if (matched) {
      if (!linked || linked.key !== matched.key || linked.text !== matched.text) {
        linkedRecommendationRef.current = matched;
        protectedRecommendationDraftRef.current = false;
        setSelectedRecommendation(matched);
      }
    } else if (linked) {
      const shouldClear = shouldClearUnadoptedPreviewOnUnlink({ linked, composerText: composer.getText() });
      linkedRecommendationRef.current = null;
      protectedRecommendationDraftRef.current = false;
      setSelectedRecommendation(null);
      if (shouldClear) {
        composer.clear();
      }
    }
  }, [
    candidateOrdinaryOptions,
    recommendationKey,
    resumeKey,
    loading,
    canUseReplyRecommendations,
    resolveOrdinaryRecommendationMatch,
  ]);
  const applyReplyRecommendation = useCallback((option, sendNow) => {
    const composer = composerRef.current;
    const linked = linkedRecommendationRef.current;
    const isResume = option === resumeText;
    const key = isResume ? resumeKey : recommendationKey;
    // Draft IPC controls persistence, while the live editor decides whether a suggestion can replace its contents.
    if (!ordinaryOptions?.includes(option) || dismissedRecommendationRef.current === key ||
      (isResume ? !isResumeCurrent(option) : !activeRecommendations || (Number.isFinite(activeRecommendations.expiresAt) && activeRecommendations.expiresAt * 1000 <= Date.now())) ||
      !isActiveRef.current || loadingRef.current ||
      !composerAccessRef.current.act || panelIdRef.current !== panelId ||
      agentSwitchBusyRef.current || scrollComposingRef.current || !composer || composer.hasPendingRefs() ||
      pendingAttachmentsForDraftRef.current.length ||
      (!composer.isEmpty() && !(isEditableRecommendationPreview({ linked, composerText: composer.getText() }) && linked?.key === selectedRecommendation?.key))) return false;
    const protectedAdoption = !isResume && activeRecommendations?.isProtected
      ? (activeRecommendations.adoption || null)
      : null;
    if (sendNow) {
      finishDictationBeforeRecommendationSend({
        dictationState,
        dictationLocked,
        flushDictationForSend,
        cancelLocalDictation,
      });
      dismissedRecommendationRef.current = key;
      linkedRecommendationRef.current = null;
      protectedRecommendationDraftRef.current = false;
      setSelectedRecommendation(null);
      composer.focus();
      void handleSendMessageRef.current?.(undefined, {
        overrideText: option,
        clearRecommendationDraft: Boolean(linked?.isTabPreview),
        protectedRecommendationAdoption: protectedAdoption,
      });
      return true;
    }
    protectedRecommendationDraftRef.current = Boolean(!isResume && (activeRecommendations?.encrypted || activeRecommendations?.isProtected));
    const selection = buildTabRecommendationSelection({
      option,
      resumeText,
      resumeKey,
      recommendationKey,
      encrypted: Boolean(activeRecommendations?.encrypted),
      isProtected: Boolean(activeRecommendations?.isProtected),
      adoption: protectedAdoption,
    });
    linkedRecommendationRef.current = selection;
    setSelectedRecommendation(selection);
    composer.setPlainText(option);
    composer.focus();
    return true;
  }, [ordinaryOptions, resumeText, resumeKey, recommendationKey, isResumeCurrent,
    activeRecommendations, panelId, selectedRecommendation,
    dictationState, dictationLocked, flushDictationForSend, cancelLocalDictation]);

  const fetchDirectDevicesDesktop = useCallback(async () => {
    if (!coreApi?.localExecutorDevices) return [];
    const res = await coreApi.localExecutorDevices();
    if (res && res.ok === false) {
      const err = new Error(String(res.error || res.detail || "在线设备技能加载失败"));
      if (Number(res.status || res.httpStatus || 0) > 0) {
        err.status = Number(res.status || res.httpStatus);
      }
      throw err;
    }
    return Array.isArray(res?.devices) ? res.devices : [];
  }, [coreApi]);

  const fetchDirectCodingSessionsDesktop = useCallback(async ({ deviceId, agentType, conversationId: cid }) => {
    if (!coreApi?.localExecutorCodingSessions) {
      throw new Error("当前 Desktop 版本未暴露会话列表接口");
    }
    return coreApi.localExecutorCodingSessions({
      deviceId,
      agentType,
      conversationId: cid || "",
      limit: 30,
    });
  }, [coreApi]);

  const [, setHasMatchingSlashSkills] = useState(false);

  const directSubagent = useDirectSubagentComposer({
    mode: directSubagentComposerMode,
    fetchDevices: fetchDirectDevicesDesktop,
    fetchCodingSessions: fetchDirectCodingSessionsDesktop,
    defaultExecutorId: toolCardDefaultExecutorId || "",
    conversationId: panelId || "",
    messages,
    composerText: composerRawText,
    composerPill: composerDirectPill,
    composerPrompt: composerDirectPrompt,
    composerCaretOffset,
    clearComposerText: () => {
      composerRef.current?.clear?.();
      setComposerRawText("");
      setComposerDirectPill(null);
      setComposerDirectPrompt("");
      setComposerCaretOffset(null);
    },
    replaceLeadingRange: (startOffset, endOffset, replacementText) => {
      composerRef.current?.replaceFirstParagraphRange?.(startOffset, endOffset, replacementText);
    },
    collapsePrefixToPill: (prefixEndOffset, pillData, opts) => {
      composerRef.current?.collapsePrefixToDirectSubagentPill?.(prefixEndOffset, pillData, opts);
    },
    unwrapPillToText: (replacementText, opts) => {
      composerRef.current?.unwrapDirectSubagentPillToText?.(replacementText, opts);
    },
    setTextWithCaret: (text, caretOffset) => {
      composerRef.current?.setTextWithFirstParagraphCaret?.(text, caretOffset);
    },
    focusComposer: () => composerRef.current?.focus?.(),
    disabled: !composerCanAct,
  });
  const directSubagentRef = useRef(directSubagent);
  directSubagentRef.current = directSubagent;

  const canSend = useMemo(() => {
    if (!composerCanAct || loading || composerStatus.hasPendingRefs) return false;
    const hasReady = pendingAttachments.some((a) => a.status === "ready" && a.cosUrl);
    if (pendingAttachments.some((a) => a.status === "uploading" || a.status === "error")) return false;
    return Boolean(!composerStatus.isEmpty || hasReady || directSubagent?.hasSelection);
  }, [composerCanAct, loading, pendingAttachments, composerStatus.isEmpty, composerStatus.hasPendingRefs, directSubagent?.hasSelection]);

  const setToolCardMode = useCallback(
    (k, m) => {
      setToolCardViewMode((prev) => {
        if (prev[k] === m) return prev;
        return { ...prev, [k]: m };
      });
    },
    [],
  );

  useLayoutEffect(() => {
    if (!isActive) return;
    // 上滚加载更早消息的 prepend：不滚底，位置交给 olderScrollRestoreRef 的锚点恢复
    if (suppressAutoScrollOnceRef.current) {
      suppressAutoScrollOnceRef.current = false;
      return;
    }
    const root = chatAreaRef.current;
    if (!root) return;
    // 用户刚发消息/穿插/队列续发：无条件贴底，并重新开启跟随（发送本身就是「我要看新内容」）
    if (forceSnapOnceRef.current) {
      forceSnapOnceRef.current = false;
      autoFollowRef.current = true;
      noteRecommendationsProgrammaticScroll(450);
      snapChatThreadToEndDesktop(chatAreaRef, virtualMessageListRef, () => autoFollowRef.current);
      return;
    }
    // 用户已上滚离开底部：流式 token、落库 hydrate、挂起恢复一律不再把他拽回底部。
    // 这道闸要在所有贴底分支之前——原先「!loading（每轮结束 hydrate）」与「挂起恢复流式」
    // 两条都是无条件 snap，用户读旧消息时每轮结束/每个 token 都会被弹回底部。
    if (!autoFollowRef.current) return;
    const streamingFromResumeUi = Boolean(v2ResumeRunId && loading);
    if (bootLoading || !loading || streamingFromResumeUi) {
      noteRecommendationsProgrammaticScroll(350);
      snapChatThreadToEndDesktop(chatAreaRef, virtualMessageListRef, () => autoFollowRef.current);
      return;
    }
    noteRecommendationsProgrammaticScroll(450);
    scrollThreadToEndDesktop(chatAreaRef, "smooth");
  }, [
    isActive,
    messages,
    currentAssistantBlocks,
    bootLoading,
    loading,
    v2ResumeRunId,
    streamingText,
    reloadPending,
    // 穿插乐观钉（liveInjections）加入/移除也要触发一次贴底判断：inject 起的 forceSnap 才能在钉出现的
    // 那次 render 立刻生效，而非等下一个流式 token
    liveInjections,
  ]);

  useEffect(() => {
    const merged = mergeDocumentBlocks(currentAssistantBlocks);
    merged.forEach((block, idx) => {
      if (block.type !== "tool") return;
      if (block.tool_name !== "local_edit_file" && block.tool_name !== "local_write_file") return;
      if (block.status !== "pending" && block.status !== "running") return;
      const el = fileCardScrollRefs.current[`stream-tool-${idx}`];
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [currentAssistantBlocks]);

  // 浮动 sticky 展开条已停用（见 ToolCardFrame）：原先这里用 IntersectionObserver 监视每个展开条是否
  // 出视口、随滚动 setState 控制浮条显隐——但浮条占高度，显隐即让卡片高度跳 → 抖动 + 反馈循环；且这个
  // setState 本身每次滚动都触发重渲染。一并停用，滚动时不再因此抖/churn。

  useEffect(() => {
    /* B1：欢迎面板 panelId="" → cid 的"自我接管"不算切换会话，不要清掉用户在 streaming 中
       继续拼的草稿；其它字段在欢迎态本就是空的，重置等价无操作。 */
    if (assignedCidRef.current && assignedCidRef.current === panelId) return;
    // 换会话：跟随意图复位（上个会话里用户上滚过，不该让新会话一进来就停在半空不贴底）
    autoFollowRef.current = true;
    linkedRecommendationRef.current = null;
    dismissedRecommendationRef.current = null;
    protectedRecommendationDraftRef.current = false;
    setSelectedRecommendation(null);
    draftContinuationSeqRef.current += 1;
    draftContinuationRef.current = IDLE_DRAFT_CONTINUATION;
    setDraftContinuation(IDLE_DRAFT_CONTINUATION);
    setProtectedOfferState(null);
    // C4: panelId 切换（含欢迎槽位适配 cid 或切会话）在 clear() 之前先清掉上一会话的防抖定时器与草稿状态，
    // 防止真 MiniSlateComposer.clear() 同步触发 onChange 误把新 panelId 盘上草稿写成 null，或残留旧水位。
    if (draftWriteTimerRef.current) {
      window.clearTimeout(draftWriteTimerRef.current);
      draftWriteTimerRef.current = null;
    }
    clearDraftAutoRetry();
    clearPendingDiscardConfirm();
    pendingMergedBackupCleanupRef.current = null;
    pendingAtomicSendSnapshotKeyRef.current = "";
    needsConflictBackupReloadRef.current = false;
    draftChangedAtRef.current = 0;
    lastFlushedDraftAtRef.current = 0;
    diskBaselineStampRef.current = 0;
    draftConflictStampRef.current = 0;
    draftRestoredRef.current = false;
    draftReadFailedRef.current = false;
    draftPersistEnabledRef.current = false;
    composerIsComposingRef.current = false;
    lastSyncedDraftDocJsonRef.current = "";
    lastNonEmptyDraftSnapshotKeyRef.current = "";
    setDraftSaveNotice(null);
    setDraftNoticeCollapsed(false);
    setConflictBackupsState([]);
    setComposerBootFailure(null);
    setComposerBootError(null);
    bootRetryInFlightRef.current = false;
    bootTriggerReasonRef.current = "initial";
    pendingRuntimeRecoveryScopeRef.current = null;
    clearScopedBootGlobalError();
    setComposerDraftScope(null);
    composerRef.current?.clear();
    refDataByKeyRef.current = new Map();
    setComposerStatus(EMPTY_COMPOSER_STATUS);
    setComposerRefState({ refKeys: [], pendingRefCount: 0 });
    setOpenedToolPackages([]);
    setSkillOverlayPackages([]);
    setConversationDeleted(false);
    setV2ResumeRunId(null);
    setActiveRunContinuesTurn(null);
    v2ResumeInFlightRef.current = false;
    // 切会话/重置：杀掉在跑的恢复轮询，否则旧 cid 的轮询会带着旧 panelId 继续打日志、且单飞标志卡死。
    if (pollResumeTimerRef.current) {
      clearTimeout(pollResumeTimerRef.current);
      pollResumeTimerRef.current = null;
    }
    pollResumeActiveRef.current = false;
    decisionResumePendingRef.current = false;
    resumedAwaitingRunIdRef.current = null;
    pendingAskAnswerOverlayRef.current = null;
    // 换会话：上一会话已完成 / 断流 run 的记录失效（run id 跨会话不复用，但清掉避免悬挂引用）。
    resumeCompletedRunIdRef.current = null;
    resumeFailedRunIdRef.current = null;
    adoptingRunIdRef.current = null;
    pendingInboxRunIdRef.current = null;
    setRawServerMessages([]);
    setUsageStats(null);
    setUsageRuns([]);
    setActiveContextSummaryId(null);
    setContextSummaries([]);
    setMessageWindowMeta(null);
    serverActiveChatV2RunIdRef.current = null;
    historyRequestGenRef.current += 1;
    cowriterLayoutApplyGenRef.current += 1;
    showDocLayoutCommittedRef.current = false;
    setShowDocLayoutReady(false);
  }, [panelId]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer = null;
    let retrySleepResolve = null;
    const clearPendingRetrySleep = () => {
      if (retryTimer != null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (retrySleepResolve) {
        const resolveNow = retrySleepResolve;
        retrySleepResolve = null;
        resolveNow();
      }
    };
    const sleepCancellable = (ms) =>
      new Promise((resolve) => {
        if (cancelled) {
          resolve();
          return;
        }
        retrySleepResolve = resolve;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          retrySleepResolve = null;
          resolve();
        }, ms);
      });

    // 顶部消费 inbox 重载与触发原因标记(无论后续是否 early-return 都清掉,避免残留影响下次重载)
    const isInboxReload = inboxReloadRef.current;
    inboxReloadRef.current = false;
    const bootReason = bootTriggerReasonRef.current;
    bootTriggerReasonRef.current = "initial";
    if (loadedRef.current && prevAuthSessionRef.current === authSessionFingerprint &&
        composerHistoryAccess === composerAuthScope) {
      bootRetryInFlightRef.current = false;
      return () => {};
    }
    if (!session || !panelId || !coreApi || typeof coreApi.getConversation !== "function") {
      bootRetryInFlightRef.current = false;
      return () => {};
    }
    // 锁屏态（k_user 已清除）禁止发起 getConversation / getConversationMeta，避免锁屏后仍向外拉取会话。
    if (sessionKeyLocked || sessionKeyLockedRef.current) {
      bootRetryInFlightRef.current = false;
      setBootLoading(false);
      return () => {};
    }
    // #3 后台 tab 懒 boot：未激活且从未 boot 过的面板，推迟到首次被切到（isActive 变 true）。
    // 面板仍保持挂载，但不在开 app / 多 tab 恢复时一起拉 conversation + 挂文档，避免几十个请求齐发。
    // 切到该 tab 时 isActive 翻 true → 本 effect 依赖变化重跑 → 此时 boot。
    if (!isActive) {
      bootRetryInFlightRef.current = false;
      setBootLoading(false);
      return () => {};
    }
    /* B1: 刚由本面板 send 创建的会话，messages 已带乐观 user + 进行中流式；server GET 会拿不到 user 还在 dedup 的瞬态，直接跳过 */
    if (assignedCidRef.current === panelId && assignedConversationAuthRef.current === authSessionFingerprint) {
      loadedRef.current = true;
      bootRetryInFlightRef.current = false;
      setBootLoading(false);
      setShowDocLayoutReady(true);
      return () => {};
    }

    const bootGen = ++historyRequestGenRef.current;
    cowriterLayoutApplyGenRef.current += 1;
    let historySettled = false;
    let superseded = false;
    let hadAttemptUnderRuntimeUpTrue = false;
    bootRetryInFlightRef.current = true;
    setComposerBootFailure((prev) => (prev === composerAuthScope ? prev : null));
    setComposerBootError((prev) => (prev?.scope === composerAuthScope ? prev : null));
    setComposerHistoryAccess(null);
    setComposerMetaAccess(null);
    if (coreApi.getConversationMeta) {
      void coreApi.getConversationMeta(panelId).then(({ conversation }) => {
        if (!cancelled && !superseded && !historySettled && !sessionKeyLockedRef.current &&
            bootGen === historyRequestGenRef.current &&
            composerAccessRef.current.scope === composerScope &&
            conversation?.id === panelId && !conversation.locked_reason) {
          setComposerMetaAccess(composerAuthScope);
        }
      }).catch(() => {});
    }

    /** 本次 boot 的 GET 拉到的 active run（收尾时与加载期间吞掉的 inbox 信号比对） */
    let bootActiveRid = null;
    (async () => {
      setBootLoading(true);
      try {
        const bootStartedAt = Date.now();
        const maxNotFoundAttempts = 3;
        const notFoundDelayMs = 400;
        let notFoundAttempt = 0;
        let transientAttempt = 0;
        let currentAttemptTimeoutMs = COMPOSER_BOOT_ATTEMPT_TIMEOUT_MS;
        while (!cancelled) {
          if (cancelled || sessionKeyLockedRef.current) return;
          if (bootGen !== historyRequestGenRef.current) {
            superseded = true;
            return;
          }
          if (runtimeUpRef.current === true) {
            hadAttemptUnderRuntimeUpTrue = true;
          }
          try {
            // boot/挂载加载只取内容，不当作「打开会话」清未读（markRead:false）：跨设备 follow 下别端 run
            // 结束时本面板可能正后台挂载着，boot 重拉若清未读会广播 unread=False 灭掉绿点。真正「打开会话」
            // 清未读由 index.js selectConversation（用户点 tab）走默认 markRead=true 的轻量 GET 触发。
            // 每次尝试都现签与本次请求时刻匹配的 activityTicket / resumeTicket，绝不复用旧 Promise 覆盖活 run。
            const activityTicket = onStreamingChange?.(panelId, false, { type: 'read' });
            const resumeTicket = getResumeEvidence();
            const res = await coreApi.getConversation(panelId, {
              messagesLimit: CHAT_MESSAGES_INITIAL_LIMIT,
              markRead: false,
              timeoutMs: currentAttemptTimeoutMs,
            });
            if (cancelled || sessionKeyLockedRef.current) return;
            if (bootGen !== historyRequestGenRef.current) {
              superseded = true;
              return;
            }
            onStreamingChange?.(panelId, false, { type: 'snapshot', ticket: activityTicket, conversation: res?.conversation });
            if (res && res.notFound === true) {
              if (notFoundAttempt + 1 < maxNotFoundAttempts) {
                notFoundAttempt += 1;
                await sleepCancellable(notFoundDelayMs);
                if (cancelled || sessionKeyLockedRef.current) return;
                if (bootGen !== historyRequestGenRef.current) {
                  superseded = true;
                  return;
                }
                continue;
              }
              setMessages([]);
              setConversationDeleted(true);
              setComposerBootFailure(null);
              setComposerBootError(null);
              clearScopedBootGlobalError(composerAuthScope);
              setV2ResumeRunId(null);
              setActiveRunContinuesTurn(null);
              return;
            }
            const conv = res?.conversation;
            if (conv?.id !== panelId) throw new Error("对话标识不匹配");
            storeResumeSnapshot(panelId, resumeTicket, conv);
            setReceiptAccess({ conversationId: panelId, agentId: conv?.bound_agent_id, locked: Boolean(conv?.locked_reason) });
            captureConversationBoundProject(conv);
            applyMessageWindowFromApiPayload(setMessageWindowMeta, conv);
            setConversationAttachments(Array.isArray(conv?.attachments) ? conv.attachments : []);
            syncOpenedToolPackagesFromConv(conv);
            setConversationMentionedDevices(Array.isArray(conv?.mentioned_devices) ? conv.mentioned_devices : []);
            setConversationDefaultDeviceId(readConvDefaultDeviceId(conv));
            setConversationExecutorDeviceNames(readConvExecutorDeviceNames(conv));
            const activeRidStr = chatStreamRunId(conv?.active_chat_v2_run_id) || null;
            serverActiveChatV2RunIdRef.current = activeRidStr;
            setActiveRunContinuesTurn(
              activeRidStr && typeof conv?.active_chat_v2_run_continues_turn === "boolean"
                ? conv.active_chat_v2_run_continues_turn
                : null,
            );
            const rawMessages = conv?.messages && Array.isArray(conv.messages) ? conv.messages : [];
            setRawServerMessages(rawMessages);
            setUsageStats(conv?.usage_stats ?? null);
            setUsageRuns(Array.isArray(conv?.usage_runs) ? conv.usage_runs : []);
            setActiveContextSummaryId(
              typeof conv?.active_context_summary_id === "string" && conv.active_context_summary_id.trim()
                ? conv.active_context_summary_id.trim()
                : null,
            );
            setContextSummaries(Array.isArray(conv?.context_summaries) ? conv.context_summaries : []);
            contextUsage.acceptGet(panelId, conv);
            let localMessages = rawMessagesToLocal(rawMessages);
            // inbox 实时重载:run 是全新一轮,内容靠订阅回放追加,持久化里没有它的部分,
            // 且此刻 task_event 可能未落库 → 不截断,否则会按 last user 误删已完成的 run1。
            // 开机打开/刷新续接同一轮(非 inbox)才截断,去掉旧的局部 assistant 让回放重建。
            if (!isInboxReload && activeRidStr) {
              // 按 run 边界截断：只砍 active run 的 partial（SSE replay 重填），保留挂起轮 A 等其它 run 内容。
              localMessages = truncateMessagesAfterLastUser(localMessages, activeRidStr);
            }
            // 冷开 boot 路径同样接线挂起确认卡（对齐 hydrateFromServerConversation:4101/4141）：
            // 存进响应式 state 供 effect 兜底，并在建好的 localMessages 上按 tool_call_id 就地把待确认的
            // 敏感/授权 tool block 重建成可点卡——否则冷开挂起（子）对话时确认按钮永不出现（boot 路径此前漏接）。
            setPendingSafetyReview(conv?.pending_safety_review || null);
            localMessages = applyPendingUserInteractionToLocal(localMessages, conv, panelId);
            setMessages(localMessages);
            historySettled = true;
            pendingRuntimeRecoveryScopeRef.current = null;
            setComposerBootFailure(null);
            setComposerBootError(null);
            clearScopedBootGlobalError(composerAuthScope);
            onConversationMetaUpdate?.(panelId, {
              title: conv?.title || "新对话",
              updated_at: conv?.updated_at || "",
              encrypted: conv?.encrypted,
              bound_agent_id: conv?.bound_agent_id || "",
              agent_profile: conv?.agent_profile || {},
              model: typeof conv?.model === "string" ? conv.model : "",
              ...(conv && Object.prototype.hasOwnProperty.call(conv, "cowriter_layout")
                ? { cowriter_layout: conv.cowriter_layout && typeof conv.cowriter_layout === "object" ? conv.cowriter_layout : null }
                : {}),
            });
            bootActiveRid = activeRidStr;
            // 兜底（与 inbox 退避双保险）：若 boot 重拉到的 active run 正是已 parked 在「等用户」态的那个 run，
            // 不要再 setV2ResumeRunId 触发重订阅（否则又订阅→又挂起→inbox→死循环）。等用户答复时清空 parked 标志。
            // 在进入异步 cowriter_layout 水合前就同步确立 v2ResumeRunId 与 composerHistoryAccess，
            // 避免水合期间同会话 hydrateFromServerConversation 抢占 historyRequestGenRef 后跳过收尾导致输入框永久只读。
            const nextResumeRid =
              activeRidStr && activeRidStr === resumedAwaitingRunIdRef.current ? null : activeRidStr;
            v2ResumeRunIdRef.current = nextResumeRid;
            setV2ResumeRunId(nextResumeRid);
            v2ResumeInFlightRef.current = false;
            setComposerHistoryAccess(composerAuthScope);
            // 消息与续订状态已就绪即可显示，不再等 CoWriter 布局水合（那是又一次远程往返，~1s）。
            // 提前清 bootLoading：聊天先出来，文档面板由下方 hydrate 完成后再渐进挂上。
            // applyCowriterLayoutFromServerPayload 内部自带 cowriterLayoutApplyGenRef + historyRequestGenRef 守卫。
            setBootLoading(false);
            if (conv?.cowriter_layout != null && typeof conv.cowriter_layout === "object") {
              const sq = Math.floor(Number(conv.cowriter_layout_seq ?? 0));
              cowriterLayoutSeqRef.current = Number.isFinite(sq) ? sq : 0;
              try {
                await applyCowriterLayoutFromServerPayload(
                  { seq: cowriterLayoutSeqRef.current, layout: conv.cowriter_layout },
                  { hydrate: true },
                );
              } catch (e) {
                console.warn("[cowriter_layout hydrate]", e);
              }
            } else {
              const saved = readChatLayoutMap()[panelId];
              const norm = normalizeCowriterLayoutFromSaved(saved);
              if (norm) {
                setChatLayoutMode("cowriter");
                setCowriterOpenDocIds(norm.ids);
                setCowriterActiveDocId(norm.active);
              }
            }
            if (cancelled || sessionKeyLockedRef.current) return;
            return;
          } catch (e) {
            if (cancelled || sessionKeyLockedRef.current) return;
            if (bootGen !== historyRequestGenRef.current) {
              superseded = true;
              return;
            }
            const missing = isConversationNotFoundError(e);
            if (missing) {
              setMessages([]);
              setConversationDeleted(true);
              setComposerBootFailure(null);
              setComposerBootError(null);
              clearScopedBootGlobalError(composerAuthScope);
              setV2ResumeRunId(null);
              return;
            }
            const retryPlan = getComposerBootTransientRetryPlan({
              attempt: transientAttempt,
              bootReason,
              elapsedMs: Date.now() - bootStartedAt,
              error: e,
              runtimeUp: runtimeUpRef.current,
              runtimeBaseUrl: coreApi?.runtimeBaseUrl,
            });
            if (retryPlan != null) {
              transientAttempt += 1;
              currentAttemptTimeoutMs = retryPlan.nextAttemptTimeoutMs;
              await sleepCancellable(retryPlan.delayMs);
              if (cancelled || sessionKeyLockedRef.current) return;
              if (bootGen !== historyRequestGenRef.current) {
                superseded = true;
                return;
              }
              if (runtimeUpRef.current !== false) {
                continue;
              }
            }
            const errMsg = e?.message || String(e);
            const rawStatus = Number(e?.status ?? e?.statusCode);
            const errStatus =
              Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
                ? rawStatus
                : null;
            const errCode = typeof e?.code === "string" ? e.code : "";
            setComposerBootError({
              scope: composerAuthScope,
              message: normalizeComposerBootErrorText(errMsg),
              rawMessage: errMsg,
              status: errStatus,
              code: errCode,
            });
            // 当本面板输入框上方 boot 失败条已承接提示与手动重试时，不再同时向顶部 GlobalErrorBanner
            // 重复报错，避免同一次失败双弹且恢复后顶栏残留。
            if (!composerAuthScope) {
              const fallbackScope = panelId || "boot";
              reportedGlobalBootErrorScopeRef.current = fallbackScope;
              onError?.({ message: errMsg, source: "panel-boot", scope: fallbackScope });
            }
            return;
          }
        }
      } finally {
        clearPendingRetrySleep();
        if (!cancelled) {
          bootRetryInFlightRef.current = false;
          if (!superseded && !historySettled) {
            historySettled = true;
            // 若本次 boot 已在 runtimeUp===true 下实际尝试过并失败，则清除挂起的 deferred 恢复边沿，
            // 避免刚耗尽重试又被同一波 runtimeUp 边沿立刻二次拉起。
            if (hadAttemptUnderRuntimeUpTrue) {
              pendingRuntimeRecoveryScopeRef.current = null;
            }
            setComposerBootFailure(composerAuthScope);
            setComposerMetaAccess(null);
          }
          setBootLoading(false);
          if (!superseded && !sessionKeyLockedRef.current) {
            loadedRef.current = true;
            setShowDocLayoutReady(true);
          }
          // boot 期间吞掉的 inbox 续起信号：boot 的 GET 可能发出得比那个 run 起跑还早、拉不到它（此时
          // 面板闲着、服务端在跑、tab 转圈）。与本次拉到的 active run 不同才按真值再对账一次；相同则 boot
          // 自己的 setV2ResumeRunId 已接手。
          const pendingRid = pendingInboxRunIdRef.current;
          pendingInboxRunIdRef.current = null;
          if (!superseded && !sessionKeyLockedRef.current && pendingRid && pendingRid !== bootActiveRid) {
            void reconcileFromServerRef.current?.("boot-pending");
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      clearPendingRetrySleep();
      bootRetryInFlightRef.current = false;
    };
  }, [panelId, coreApi, isActive, sessionKeyLocked, onConversationMetaUpdate, onError, clearScopedBootGlobalError, applyCowriterLayoutFromServerPayload, inboxReloadNonce, bootRetryNonce, contextUsage.acceptGet, getResumeEvidence, storeResumeSnapshot, authSessionFingerprint, composerScope, composerAuthScope]);

  /**
   * inbox 实时:别端发消息 / 后台任务在本会话起了 run（index.js 的常驻 inbox 流派发 flopsInboxConversationRun）。
   * 若是当前打开的这个会话、本端没在流式/加载、且尚不知有 active run → 重置 loadedRef + bump nonce，
   * 让上面的 boot 加载 effect 重跑：重拉别端新消息 + active_chat_v2_run_id，再由 v2ResumeRunId 订阅实时回放。
   * 复用已测试的 boot 路径,避免手搓部分重取导致消息/截断错位。
   */
  useEffect(() => {
    const onInboxRun = (e) => {
      const cid = String(e?.detail?.conversationId || "").trim();
      if (!e?.detail?.running || !cid || cid !== panelId) return;
      const evRunId = String(e?.detail?.runId || "").trim();
      // 已订阅并续到「等用户」态、仍 parked 的挂起 run：server 还把它报成 running，但不能再整屏 boot 重载 + 重订阅它
      //（否则 boot→subscribe→再挂起→inbox 死循环：满屏重渲染 + 反复 sse-subscribe）。事件带 run_id 时只对「同一个
      // parked run」退避，别端真正新起的 run 仍照常续起；没带 run_id 则保守退避（loop 防护优先，新 run 会在用户答复/
      // 刷新后补上）。
      if (
        resumedAwaitingRunIdRef.current &&
        (!evRunId || evRunId === resumedAwaitingRunIdRef.current)
      ) {
        return;
      }
      if (evRunId) {
        // 带 run_id（当前服务端一律带）→ 统一走对账口径（reconcileActiveRun → classifyActiveRun）：
        //  - 已在跟 / parked / 跑完 → 无事；
        //  - 忙（boot 加载中、自己的发送流或恢复流在飞）→ 记到 pendingInboxRunIdRef，boot / 流收尾后按真值对账；
        //  - 否则 adopt（hydrateFromServerConversation 增量拉尾窗补回对端刚发的用户消息 + 按 run 边界 truncate，
        //    再 setV2ResumeRunId 续订 SSE 回放；不开 bootLoading → 无骨架闪现）。
        // 以前这里两道守卫直接丢信号：①loading/bootLoading 时丢（boot 的 GET 可能早于该 run 起跑、拉不到它；
        // 自己的流 done 后服务端紧接着自起的待发队列 run 也落在这个窗口）；②服务端镜像
        // serverActiveChatV2RunIdRef 非空就当「resume effect 已接手」（镜像会被 hydrate 无条件刷新、断流也不清）。
        // 两者都会造成「服务端在跑、tab 转圈、面板闲着、输入框可用、一发就 409」。
        // 本地确认/回答续跑窗口（decisionResumePendingRef）同样收口到这里：adopt 内部会清该标志、抢占 poll。
        reconcileActiveRunRef.current?.(evRunId, "inbox");
        return;
      }
      // 不带 run_id（旧服务端）才回落整屏 boot 重载兜底：拿不到 run_id 无法直接续订，靠重跑 boot 从 GET 发现 active run。
      if (loadingRef.current || bootLoadingRef.current) return; // 本端正在流/加载 → 不打扰
      if (v2ResumeInFlightRef.current) return;
      if (decisionResumePendingRef.current) return; // 续跑窗口交给 poll 兜底
      inboxReloadRef.current = true; // 标记本次 boot 重跑为 inbox 触发 → 不截断 run1/task_event
      loadedRef.current = false;
      setInboxReloadNonce((n) => n + 1);
    };
    window.addEventListener("flopsInboxConversationRun", onInboxRun);
    return () => window.removeEventListener("flopsInboxConversationRun", onInboxRun);
  }, [panelId]);

  /**
   * inbox 实时：**别的端改了协同布局**（手机划走马灯 / 另一台 Desktop 开关文档），
   * 服务端经 inbox 通道广播整桶过来（server.py _inbox_sse_notify_cowriter_layout）。
   *
   * 应用走的就是既有的 applyCowriterLayoutFromServerPayload：帧不带 layout_mode，正好命中
   * 它的分桶分支（与 hydrate 同一条路径），所以不需要为广播另写一套解析。
   * 它自带 `seq <= cowriterLayoutSeqRef.current 则丢` 的守卫 —— 本端自己那次 POST 触发的
   * 回声会被挡掉；而"跟随"只 setState、不回写服务端（所有 patchCowriterLayout 都在用户操作
   * 的 useCallback 里，没有 watch 布局 state 再写回的 effect），所以不会形成环。
   */
  useEffect(() => {
    const onInboxLayout = (e) => {
      const d = e?.detail || {};
      if (String(d.conversationId || "") !== String(panelId || "")) return;
      if (!d.layout || typeof d.layout !== "object") return;
      try {
        applyCowriterLayoutFromServerPayload({ seq: d.seq, layout: d.layout });
      } catch (err) {
        console.warn("[cowriter_layout inbox]", err);
      }
    };
    window.addEventListener("flopsInboxCowriterLayout", onInboxLayout);
    return () => window.removeEventListener("flopsInboxCowriterLayout", onInboxLayout);
  }, [panelId, applyCowriterLayoutFromServerPayload]);

  // 恢复订阅 effect 的依赖收敛：下列回调中 hydrateFromServerConversation 依赖 rawServerMessages/
  // messageWindowMeta，流式途中每次 history_revision→hydrate→setRawServerMessages 都会换新引用；若把它
  //（及 onError/onConversationMetaUpdate 等 prop 回调）列进下方 effect 依赖，每次 hydrate 都会 teardown
  // 当前 SSE 订阅再重订阅（subscribe_only 从头 replay → 整轮重渲染风暴 + sse-first-token 反复重置，正是日志里
  // sse-subscribe-start 出现多次、首 token 一会儿 14s 一会儿 0.5ms 的来源）。用 ref 取最新值并把它们移出依赖，
  // 让订阅只在 run/会话/传输 标识（v2ResumeRunId/panelId/coreApi/bootLoading/conversationDeleted）变化时重启。
  const resumeStreamCbRef = useRef({});
  resumeStreamCbRef.current = {
    onError,
    onConversationMetaUpdate,
    mergeUsage: mergeUsageFromStreamEvent,

    hydrate: hydrateFromServerConversation,
    hydrateBg: hydrateInBackground,
    applyLayout: applyCowriterLayoutFromServerPayload,
  };

  useEffect(() => {
    if (!v2ResumeRunId || !panelId || !coreApi?.runtimeBaseUrl || conversationDeleted || bootLoading) return;
    // 幂等闸：该 run 已自然结束（done/replay 到底）就别再订阅——subscribe_only 对已结束 run 只会从头瞬时回放
    // 一遍（日志里 sse-first-token≈0.5ms 的"重订阅"即此），既无新内容又触发整轮重渲染。只拦"已完成"的 run，
    // 中止（切走 tab 触发 abort）不入此集，故切回 tab 仍能重订续看。
    if (resumeCompletedRunIdRef.current === v2ResumeRunId) return;
    if (v2ResumeInFlightRef.current) return;
    v2ResumeInFlightRef.current = true;
    // adopt 的异步空窗到此结束：订阅 effect 已接手这个 run（此后由 v2ResumeInFlightRef + v2ResumeRunId 表达）。
    if (adoptingRunIdRef.current === v2ResumeRunId) adoptingRunIdRef.current = null;

    // 本轮续起是否 inbox 跨设备 follow 来源（adoptResumeRun source==="inbox" 落的标志）：是则 replay 期间的
    // onHistoryRevision 二次 hydrate 也跳过 truncate，保住对端刚发、本端无乐观副本兜底的那条 user 消息。
    const isInboxResume = inboxResumeRunIdRef.current === v2ResumeRunId;

    let cancelled = false;
    /** 本轮是「断流」而非「跑完」（重连耗尽 / 网络断）：决定 finally 记 failed 还是 completed */
    let streamFailed = false;
    const ac = new AbortController();
    currentStreamAbortRef.current = ac;

    (async () => {
      resumeStreamCbRef.current.onError?.("");
      setLoading(true);
      setStreamingText("");
      setTrailingThinkingText(null);
      setCurrentAssistantBlocks([]);
      setStreamStatus("thinking");
      const session = createAssistantChatStreamSession({
        onStreamingChange,
        panelId,
        coreApi,
        onConversationMetaUpdate: (...a) => resumeStreamCbRef.current.onConversationMetaUpdate?.(...a),
        setStreamStatus,
        setCurrentAssistantBlocks,
        setTrailingThinkingText,
        isResume: true,
        onUserInjection: (event) => {
          setLiveInjections((p) => reconcileInjections(p, [event]));
        },
        onTriggerTaskEvent: upsertTriggerTaskEvent,
        onSendQueueTrigger: ({ assistantBlocks, assistantText, content, metadata }) => {
          // 定格当前 assistant 回合 + 加 user trigger 气泡 + 移除已消费待发条（done 再 re-fetch 纠正）
          // 队列续发等同一次新发送：无条件贴底，让新 user 气泡 + 续跑的流式跟随到底（对齐普通发送；
          // 否则新气泡刚撑高 scrollHeight → 流式 near-bottom 跟随判为不在底部 → 不滚）
          forceSnapOnceRef.current = true;
          if ((assistantBlocks && assistantBlocks.length > 0) || (assistantText && assistantText.trim())) {
            setMessages((prev) => [
              ...prev,
              { role: "assistant", content: assistantText, blocks: assistantBlocks, local_unverified: true },
            ]);
          }
          // content 原样进消息（数组含 image_url 段时用户气泡才出得来图）；去重比对用抽出的纯文本
          const _tc = normalizeQueueContent(content);
          setMessages((prev) => mergeDeliveredInput(prev, { role: "user", content: _tc, metadata: metadata || {}, arrival: "trigger" }));
          setSendQueue((q) => q.filter((it) => it.id !== metadata?.client_msg_id));
        },
        onDone: markSendQueuePendingFromDone,
        setStreamingText,
        setReloadPending,
        allowConversationTitle: false,
        onUsageEvent: (ev) => resumeStreamCbRef.current.mergeUsage(ev),
        onContextUsageEvent: contextUsage.acceptEvent,
        onContextUsageHistory: contextUsage.history,
        onContextUsageEnd: contextUsage.finish,
        onCompactionActivity,
        contextUsageRunId: v2ResumeRunId,
        onResumedToolResult: completeSuspendedBlockByToolCallId,
        onToolPackageResult: syncOpenedToolPackagesFromToolResult,
        onHistoryRevision: (event) => resumeStreamCbRef.current.hydrate({
          truncateForActiveV2: event.before_output === true || !isInboxResume,
          replayRunId: event.before_output === true ? v2ResumeRunId : null,
          markRead: false,
        }),
        onCowriterLayout: (ev) => resumeStreamCbRef.current.applyLayout(ev),
      });
      currentStreamSessionRef.current = session;
      try {
        // 恢复流(subscribe_only)是被动订阅一个可能早已结束/孤立的 run，没有「请求—响应」语义。
        // 不加人为超时：到点抛错只会给用户弹一个无法消除的红气泡(web 端从不显示此类)。
        // 流自然结束 / 重连耗尽时由 streamChatV2SubscribeLoop 内部正常返回或抛出，统一在 catch 静默兜底。
        await streamChatV2SubscribeLoop(
          coreApi.runtimeBaseUrl,
          { conversation_id: panelId, run_id: v2ResumeRunId, onDisconnect: session.onDisconnect },
          session.onEvent,
          ac.signal,
        );
        if (cancelled) return;
        await session.applyStopDocSnapshot();
        // 挂起结束：本轮 run 已停（done:true），清掉已结束 run 的镜像，否则 inbox 续起信号的
        // `if (serverActiveChatV2RunIdRef.current) return` 守卫会以为还在跑而吞掉恢复。
        if (session.getSuspendedAwaitingUser?.()) {
          serverActiveChatV2RunIdRef.current = null;
          // 把这个已订阅、已续到「等用户」态的 run parked 起来：server 仍会把它当 active 持续往 inbox 报 running，
          // 而 active 镜像刚被清空 → 若不拦，inbox 守卫全放行 → boot 重载 → 又订阅同一 run → 又挂起 → 又清 active
          // → 死循环（满屏重渲染 + 反复 sse-subscribe）。退避到用户真正答复/确认时再解除（onAnswer/safety 里清空）。
          resumedAwaitingRunIdRef.current = v2ResumeRunId;
        }
        // done：无条件用本地流式 blocks 落最后一条 assistant（对齐 web，不堵于 GET）；后台 hydrate 再用
        // canonical 覆盖/去重。挂起态保留本地 awaiting 卡（server 消息无 review_id/awaiting），同样靠本地落条
        // 保住，并在下方 finally 跳过后台 hydrate。
        if (session.getStreamDone() || session.getFinalText().trim()) {
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
              run_id: session.getRunId?.() || v2ResumeRunId || null,
              blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
              local_unverified: true,
            },
          ]);
        }
      } catch (e) {
        // 恢复流失败(超时/重连耗尽/run 已结束)不是用户需要看到的事件，对齐 web：仅记日志，
        // 不弹错误气泡；finally 会从 server 重新 hydrate canonical 会话，UI 自然回到静态正确态。
        if (!cancelled && e?.name !== "AbortError") {
          streamFailed = true;
          console.error("恢复 chat_v2 流结束/失败（已静默兜底）:", e);
        }
      } finally {
        session.cancelPendingSync?.();
        if (currentStreamSessionRef.current === session) {
          currentStreamSessionRef.current = null;
        }
        v2ResumeInFlightRef.current = false;
        if (!cancelled) {
          if (streamFailed) {
            // 断流 ≠ 跑完：服务端那个 run 多半还在跑，记成 completed 会永久封死再订阅（见
            // resumeFailedRunIdRef 注释）。只记「断在这儿了」，等回前台重对齐拿服务端真相定夺。
            resumeFailedRunIdRef.current = v2ResumeRunId;
            // 镜像也别留着：没有任何流在跟它了，留着只会让 prev_run_id 之类的读者误以为还在跑。
            if (serverActiveChatV2RunIdRef.current === v2ResumeRunId) serverActiveChatV2RunIdRef.current = null;
          } else {
            // 本 run 已自然跑完（非 abort，cancelled=false）→ 记为已完成，封死对它的再次订阅（幂等闸，见上方守卫）。
            resumeCompletedRunIdRef.current = v2ResumeRunId;
          }
          // 本 run 的 inbox 续起标志用完即清（仅清本 run，避免误伤后续别 run）。abort 不清——切回 tab 重订阅时
          // 仍需 isInboxResume 重新生效；本 run 已 done 不会再被订阅，故只在自然结束清。
          if (inboxResumeRunIdRef.current === v2ResumeRunId) inboxResumeRunIdRef.current = null;
          setStreamingText("");
          setTrailingThinkingText(null);
          setCurrentAssistantBlocks([]);
          setStreamStatus("");
          setV2ResumeRunId(null);
          setActiveRunContinuesTurn(null);
          // [eot timer] 终点：翻 loading false 即开放输入、EOT 终点在此刻定，后台 GET 不再计入（详见 hydrateInBackground）。
          markEotStage("pre-loading-false");
          setLoading(false);
          if (currentStreamAbortRef.current === ac) {
            currentStreamAbortRef.current = null;
          }
          // 后台对齐 canonical（不 await、不堵输入）。挂起结束不 hydrate（否则冲掉本地 awaiting 卡）。
          if (!session.getSuspendedAwaitingUser?.()) {
            resumeStreamCbRef.current.hydrateBg();
          }
          // 本流在飞期间吞掉的 inbox 续起信号：是别的 run（服务端紧接着起的新一轮）就按真值对账一次；
          // 是本 run 自己的起跑广播则直接丢。hydrateBg 的 GET 也会对账，这里只补「没走 hydrate」的路径。
          const pendingRid = pendingInboxRunIdRef.current;
          pendingInboxRunIdRef.current = null;
          if (pendingRid && pendingRid !== v2ResumeRunId) {
            void reconcileFromServerRef.current?.("resume-pending");
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      v2ResumeInFlightRef.current = false;
      currentStreamSessionRef.current?.cancelPendingSync?.();
    };
    // 仅 run/会话/传输 标识变化才重启订阅；onError/onConversationMetaUpdate/mergeUsage/hydrate/applyLayout
    // 经 resumeStreamCbRef 取最新值，故意不入依赖（见上方 ref 注释）——否则流中 hydrate 换引用会反复重订阅。
  }, [v2ResumeRunId, panelId, bootLoading, conversationDeleted, coreApi, contextUsage.acceptEvent]);

  function patchToolBlocksByReviewId(reviewId, patch) {
    if (!reviewId) return;
    setCurrentAssistantBlocks((prev) =>
      prev.map((block) => (block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block)),
    );
    setMessages((prev) =>
      prev.map((msg) => {
        if (!msg?.blocks || !Array.isArray(msg.blocks)) return msg;
        return {
          ...msg,
          blocks: msg.blocks.map((block) =>
            block?.type === "tool" && block.review_id === reviewId ? { ...block, ...patch } : block,
          ),
        };
      }),
    );
  }

  // 挂起恢复：确认/回答 POST 成功后，续起是个新 run。主动轮询 getConversation 拿新的
  // active_chat_v2_run_id（每 600ms，最多 25 次≈15s）→ setV2ResumeRunId 触发 resume effect
  /**
   * 挂起恢复的「续起落地」共享路径：拿到新 run_id（来自 inbox 实时推送或 poll 命中）后统一处理——
   * 抢占在跑的 poll、置 active 镜像、canonical 重拉并按 run 边界 truncate、setV2ResumeRunId 触发订阅。
   * 同步前缀（守卫→置 adoptingRunIdRef→settle poll→置 active 镜像）跑完才 await hydrate：保证 inbox 与 poll
   * 并发各调一次时，后到的那次在 classifyActiveRun 的「following」判定处直接 no-op，全程只续订一次。
   */
  /**
   * 本面板此刻的订阅态快照（供 classifyActiveRun）。全部取自同步 ref，不读 React state：
   * - followingRunId：正在 adopt 的 > 在飞的流已捕获的 run_id > 订阅 effect 手里的 v2ResumeRunId
   *   （后者非空即「在跟 / 即将跟」：finally 一律置 null、切会话也置 null，不会陈旧）；
   * - streamActive：有 session 在飞（发送流 / 恢复流，起流前同步置、finally 清）或 boot 加载中。
   */
  const getRunFollowStateRef = useRef(() => ({}));
  getRunFollowStateRef.current = () => ({
    followingRunId:
      adoptingRunIdRef.current ||
      currentStreamSessionRef.current?.getRunId?.() ||
      v2ResumeRunIdRef.current ||
      null,
    streamActive:
      Boolean(currentStreamSessionRef.current) ||
      v2ResumeInFlightRef.current ||
      bootLoadingRef.current,
    parkedRunId: resumedAwaitingRunIdRef.current,
    completedRunId: resumeCompletedRunIdRef.current,
  });

  const adoptResumeRun = useCallback(
    async (rid, source) => {
      const runId = String(rid || "").trim();
      if (!runId) return;
      // 幂等闸：只看本面板**实际**订阅态（在飞的流跟的是谁 / 正在 adopt 谁 / parked / 已跑完），
      // 服务端镜像 serverActiveChatV2RunIdRef 不再参与——它会被 hydrate 无条件刷新、断流也不清，
      // 拿它当「已在跟」会把真正需要的续订吞掉（见 classifyActiveRun）。忙（别的流在飞）→ 记下待收尾后对账。
      const verdict = classifyActiveRun(runId, getRunFollowStateRef.current());
      if (verdict === "busy") {
        pendingInboxRunIdRef.current = runId;
        return;
      }
      if (verdict !== "follow") return;
      adoptingRunIdRef.current = runId;
      if (resumeFailedRunIdRef.current === runId) resumeFailedRunIdRef.current = null;
      // 抢占 poll：无论谁先到（inbox 推送 / poll 命中），settle 掉在跑的轮询，保证只续订一次。
      pollResumeActiveRef.current = false;
      if (pollResumeTimerRef.current) {
        clearTimeout(pollResumeTimerRef.current);
        pollResumeTimerRef.current = null;
      }
      // 先把 active run 镜像置上（同步、await 前）：此后 inbox 守卫 `if (serverActiveChatV2RunIdRef.current) return`
      // 接管退避，且并发的另一次 adopt 在上面的守卫处即被挡掉。故可同步清 decisionResumePendingRef。
      serverActiveChatV2RunIdRef.current = runId;
      // 续起前用 canonical 重拉并按 run 边界 truncate（对齐 web refetchConversationCanonical）：挂起时本地追加的
      // awaiting 快照带不到 run_id 跑不掉 truncate，而续起 run 的 SSE 会重放同一轮 → 不替换就问题卡/正文双份。
      // 例外——inbox 跨设备 follow（source==="inbox"）：对端刚发的 user 消息是本端的唯一来源（不像 web/续起有本地
      // 乐观副本兜底），此刻它常是该 run 在 SQLite 唯一落库内容、agent 输出尚未落库。按 run 边界 truncate 会砍掉
      // active-run 的 partial 尾段，叠加写空窗 / 落库时序后可能把这条 user 一起抹掉，表现为闪现即消失、只剩 SSE
      // replay 的 agent 输出。inbox 场景信任 hydrate 已按 messages_limit 裁好的尾窗、不再 truncate。
      const isInbox = source === "inbox";
      const truncateForActiveV2 = !isInbox;
      // 透传给订阅 effect：本轮续起若是 inbox 来源，subscribe replay 期间的 onHistoryRevision 二次 hydrate 同样
      // 跳过 truncate（否则刚保住的对端 user 又被砍）。非 inbox 续起置 null，避免上一轮 inbox 标志残留误判。
      inboxResumeRunIdRef.current = isInbox ? runId : null;
      try {
        // adopt 的 canonical 重拉是被动观察一个已存在的 run（跨设备 follow 或同端 poll 发现的后台 run），
        // 都不是「用户打开会话」动作，一律 markRead:false 不清未读——否则后台常驻 tab 续起 co 系列 run 时会把
        // run 结束刚点亮的绿点清掉。清未读只归真正的用户打开入口。isInbox 只管 truncate（保住对端唯一来源的 user）。
        await hydrateFromServerConversation({
          truncateForActiveV2,
          markRead: false,
        });
      } catch {
        /* ignore：hydrate 失败也继续续订，至多回到双份旧表现，不致更糟 */
      }
      decisionResumePendingRef.current = false;
      setV2ResumeRunId(runId);
    },
    [hydrateFromServerConversation],
  );
  adoptResumeRunRef.current = adoptResumeRun;

  /**
   * 对账入口：服务端说本会话活跃 run = rid（来源：GET/meta 真值、inbox conversation_run 推送、409 拒绝）。
   * 本面板没在跟它 → adopt 订阅；忙 → 记到 pendingInboxRunIdRef 等收尾；其余（已在跟 / parked / 跑完）无事。
   * 所有「发现服务端在跑」的路径都收口到这里，订阅不再依赖 inbox 信号恰好落在面板空闲的时刻。
   */
  const reconcileActiveRun = useCallback((rid, source) => {
    const runId = String(rid || "").trim();
    if (!runId) return "none";
    const verdict = classifyActiveRun(runId, getRunFollowStateRef.current());
    if (verdict === "busy") {
      pendingInboxRunIdRef.current = runId;
      return verdict;
    }
    if (verdict !== "follow") return verdict;
    void adoptResumeRunRef.current?.(runId, source);
    return verdict;
  }, []);
  reconcileActiveRunRef.current = reconcileActiveRun;

  /**
   * 按服务端真值对账一次：走 meta-only 端点（不拉 messages）读 active_chat_v2_run_id → reconcileActiveRun。
   * 用于「忙时吞掉过 inbox 信号」的收尾（boot 完成 / 流结束）与发送被 409 拒绝后的自愈。
   */
  const reconcileFromServer = useCallback(
    async (source) => {
      const cid = String(panelId || "").trim();
      if (!cid || !coreApi) return;
      try {
        const activityTicket = onStreamingChange?.(cid, false, { type: 'read' });
        const res =
          typeof coreApi.getConversationMeta === "function"
            ? await coreApi.getConversationMeta(cid)
            : await coreApi.getConversation(cid, { messagesLimit: 1, markRead: false });
        if (!res || res.notFound === true) return;
        onStreamingChange?.(cid, false, { type: 'snapshot', ticket: activityTicket, conversation: res.conversation });
        const runId = chatStreamRunId(res?.conversation?.active_chat_v2_run_id);
        // 镜像随真值走：没有活跃 run 时也要归零，否则 prev_run_id 之类的读者拿到陈旧值。
        serverActiveChatV2RunIdRef.current = runId || null;
        reconcileActiveRunRef.current?.(runId, source);
      } catch {
        /* 网络没缓过来：下一次信号（inbox / 前台 / hydrate）再对账 */
      }
    },
    [panelId, coreApi],
  );
  reconcileFromServerRef.current = reconcileFromServer;

  const [pendingInboxHistory, setPendingInboxHistory] = useState(null);
  // 实时通话写回/挂断时走既有 pendingInboxHistory 原位 hydrate 路径（不重挂载、不丢草稿、不丢滚动位；
  // 即使当前 tab 不活跃也会排队，切回该对话瞬间自动拉取最新 canonical 消息）。
  useEffect(() => {
    if (realtimeSyncNonce > 0 && panelId) {
      setPendingInboxHistory({ panelId });
    }
  }, [realtimeSyncNonce, panelId]);
  useEffect(() => {
    if (isActive && panelId && resumeEvidence !== null &&
        resumeSnapshotCurrent && resumeSnapshot.evidence !== resumeEvidence) {
      setPendingInboxHistory({ panelId });
    }
  }, [isActive, panelId, resumeEvidence, resumeSnapshotCurrent, resumeSnapshot?.evidence]);
  useEffect(() => {
    if (!isActive || !panelId) return undefined;
    const onHistoryChanged = (event) => {
      if (event.detail?.conversationId === panelId) setPendingInboxHistory({ panelId });
    };
    const onReconnect = () => setPendingInboxHistory({ panelId });
    const onAuthorizationChanged = (event) => {
      const cid = event?.detail?.conversationId;
      if (cid && cid !== panelId) return;
      scrubProtectedMemoryState("rebind");
      setPendingInboxHistory({ panelId });
    };
    const onWaitAuthorizationChanged = (event) => {
      const cid = event?.detail?.conversationId;
      if (cid && cid !== panelId) return;
      scrubProtectedMemoryState("wait_revoke", { waitId: event?.detail?.waitId });
      setPendingInboxHistory({ panelId });
    };
    window.addEventListener("flopsInboxConversationHistoryChanged", onHistoryChanged);
    window.addEventListener("flopsInboxReconnected", onReconnect);
    window.addEventListener("flopsReplyAuthorizationChanged", onAuthorizationChanged);
    window.addEventListener("flopsWaitAuthorizationChanged", onWaitAuthorizationChanged);
    return () => {
      window.removeEventListener("flopsInboxConversationHistoryChanged", onHistoryChanged);
      window.removeEventListener("flopsInboxReconnected", onReconnect);
      window.removeEventListener("flopsReplyAuthorizationChanged", onAuthorizationChanged);
      window.removeEventListener("flopsWaitAuthorizationChanged", onWaitAuthorizationChanged);
    };
  }, [isActive, panelId, scrubProtectedMemoryState]);

  useEffect(() => {
    if (!isActive || conversationDeleted || pendingInboxHistory?.panelId !== panelId ||
        !loadedRef.current || bootLoading || loading || v2ResumeRunId ||
        v2ResumeInFlightRef.current || decisionResumePendingRef.current) return;
    setPendingInboxHistory((current) => current === pendingInboxHistory ? null : current);
    void hydrateFromServerConversation({ truncateForActiveV2: false, markRead: false }).catch(() => {});
  }, [isActive, conversationDeleted, panelId, pendingInboxHistory, bootLoading, loading,
    v2ResumeRunId, hydrateFromServerConversation]);


  /**
   * 回到前台 / 系统唤醒后的会话重对齐。
   *
   * 后台期间两条长连都可能死成「半开」：不报错、不 EOF，于是对话 SSE 卡着、inbox 也推不进来，
   * 页面就停在离开时的那一刻——服务端跑完的回复看不到，别端发的新消息也进不来（用户视角＝
   * 「必须退回首页再进来才恢复」，因为那条路才会重跑 boot 拉一次 canonical）。这里把那次 canonical
   * 拉取变成回前台时自动发生的事。
   *
   * 顺序上先只取 meta（messagesLimit:1，便宜）问服务端要真相：本地那份 active run 镜像是离开前的
   * 旧值，断连期间 run 可能已经跑完、也可能换了新的，不能拿它当判据。
   *  - 服务端仍有活的 run → 清掉断连时留下的陈旧镜像/断流记录，走共享 adopt 路径重新 subscribe。
   *  - 没有活的 run → 只补 canonical（后台期间落库的回复、别端发的消息）。
   */
  const resyncAfterForeground = useCallback(async () => {
    if (!panelId || !coreApi || typeof coreApi.getConversation !== "function") return;
    if (conversationDeleted) return;
    // 首屏还没拉完 / 正在发或正在订阅 → 流是活的，别插一脚（boot 与 resume effect 自会收口）。
    if (!loadedRef.current || bootLoadingRef.current) return;
    if (loadingRef.current || v2ResumeInFlightRef.current) return;

    let conv = null;
    try {
      const res = await coreApi.getConversation(panelId, { messagesLimit: 1, markRead: false });
      if (res && res.notFound === true) return;
      conv = res?.conversation || null;
    } catch (_e) {
      return; // 网络还没缓过来：下一次前台/唤醒信号再试，不打扰用户
    }
    if (!conv) return;
    const runId = chatStreamRunId(conv.active_chat_v2_run_id);

    // 已 parked 在「等用户」态的 run：服务端照旧把它报成 running，但重订它只会再挂起一次（死循环），
    // 与 inbox / boot 的同款退避保持一致。
    if (runId && runId === resumedAwaitingRunIdRef.current) return;

    if (runId) {
      // 断连时留下的陈旧值会让 adopt 的幂等闸误判「已经在跟这个 run 了」而直接 no-op，先清掉。
      // 注意只清 failed，不动 completed：真正跑完的 run 依旧不许重订（否则每次回前台都瞬时重放一遍）。
      if (resumeFailedRunIdRef.current === runId) resumeFailedRunIdRef.current = null;
      if (serverActiveChatV2RunIdRef.current === runId) serverActiveChatV2RunIdRef.current = null;
      await adoptResumeRunRef.current?.(runId, "foreground");
      return;
    }

    // 服务端没有活 run：镜像归零（否则 inbox 守卫会拿这个陈旧值继续吞掉后续续起信号）。
    serverActiveChatV2RunIdRef.current = null;
    resumeFailedRunIdRef.current = null;

    // 脏检查：刚那次 meta GET 已经带回服务端消息总数，与本地窗口一致就说明离开期间什么都没发生，
    // 不必再拉一次整窗（否则用户每次切回应用都要重解密 60 条 + 整表重渲染，白付代价）。
    const serverTotal = conv?.messages_window?.total;
    const localTotal = messageWindowMetaRef.current?.total;
    if (
      typeof serverTotal === "number" &&
      typeof localTotal === "number" &&
      serverTotal === localTotal
    ) {
      return;
    }

    try {
      // 没有在跑的 run，就不该按 run 边界截断——直接用 canonical 覆盖即可。
      await hydrateFromServerConversation({ truncateForActiveV2: false, markRead: false });
    } catch (_e) {
      /* 静默：下次前台信号再补 */
    }
  }, [panelId, coreApi, conversationDeleted, hydrateFromServerConversation]);

  /**
   * 订阅前台信号。只有激活面板实时跟进（避免几十个后台 tab 回前台时齐发请求）；后台 tab 靠
   * foreground epoch 补账——切回来时若发现期间发生过前台事件，就地补一次对齐。
   */
  const syncedForegroundEpochRef = useRef(getForegroundEpoch());
  useEffect(() => {
    if (!isActive || !panelId) return undefined;
    if (syncedForegroundEpochRef.current !== getForegroundEpoch()) {
      syncedForegroundEpochRef.current = getForegroundEpoch();
      void resyncAfterForeground();
    }
    return subscribeAppForeground(({ epoch }) => {
      syncedForegroundEpochRef.current = epoch;
      void resyncAfterForeground();
    });
  }, [isActive, panelId, resyncAfterForeground]);

  // subscribe_only 订阅回放（绕过 inbox 的时序/抑制门，对齐 web pollResumeRunAfterDecision）。
  // 一旦本会话切走 / 已在恢复流 / 拉到新 run 即停。
  const pollResumeRunAfterDecision = useCallback(
    (cid) => {
      const id = String(cid || "").trim();
      if (!id || !coreApi || typeof coreApi.getConversation !== "function") return;
      // 单飞：已有一轮轮询在跑就直接放行。根因——旧实现每次调用都 setInterval(600ms) 一个独立循环，
      // 且 setInterval 不等上一拍 await 结束就再排下一拍；UI 重渲染抖动时 getConversation 一慢，
      // 几十个回调便堆叠在 in-flight，它们共享闭包 tries 与全局 console.time 标签，run 一出现就同时
      // 落进 found 分支 → 满屏「poll attempt #25 / foundNewRun=…」、计时器撞名「does not exist」、
      // 重复 hydrate + 重复 setV2ResumeRunId + decisionResumePendingRef 反复翻转。改为自调度循环：
      // 每拍真正结束后才排下一拍（杜绝并发），用 pollResumeActiveRef 做单飞 + settled 做一次性收口。
      if (pollResumeActiveRef.current) return;
      pollResumeActiveRef.current = true;
      // 轮询窗口内 inbox 退避（见 decisionResumePendingRef）：避免续起 run 的 inbox 信号触发整屏 boot 重载。
      decisionResumePendingRef.current = true;
      let tries = 0;
      let settled = false;
      const settle = () => {
        settled = true;
        pollResumeActiveRef.current = false;
        if (pollResumeTimerRef.current) {
          clearTimeout(pollResumeTimerRef.current);
          pollResumeTimerRef.current = null;
        }
      };
      // 排下一拍：setTimeout(delay)。窗口被遮挡时 Chromium 会节流计时器（已由主窗 backgroundThrottling:false
      // 关闭）。曾试 requestAnimationFrame 反而更糟：窗口被遮挡/最小化时 rAF 被完全暂停（setTimeout 仅被节流），
      // 故回退到 setTimeout。
      const scheduleNext = (delay) => {
        if (settled) return;
        pollResumeTimerRef.current = setTimeout(() => {
          tick();
        }, delay);
      };
      const tick = async () => {
        // setTimeout 触发即把句柄清空（本拍已消费）；单飞由 pollResumeActiveRef 持有，跨 await 仍生效。
        pollResumeTimerRef.current = null;
        if (settled) return;
        tries += 1;
        if (
          id !== String(panelId || "").trim() ||
          v2ResumeInFlightRef.current ||
          loadingRef.current ||
          tries >= 25
        ) {
          settle();
          decisionResumePendingRef.current = false;
          return;
        }
        let rid = "";
        try {
          // 每拍只为读 active_chat_v2_run_id：走 meta-only 端点（不带 messages、不逐条解密），
          // 比 getConversation 全量拉取省一大截。老 preload 无此方法时回退到 messagesLimit:1。
          const res =
            typeof coreApi.getConversationMeta === "function"
              ? await coreApi.getConversationMeta(id)
              : await coreApi.getConversation(id, { messagesLimit: 1, markRead: false });
          const conv = res?.conversation;
          rid = chatStreamRunId(conv?.active_chat_v2_run_id);
        } catch {
          /* ignore，继续轮询 */
        }
        // 收口兜底：本拍 await 期间若被切会话/卸载（panel-reset 清了 active 标志）则就此打住，
        // 别再为旧 cid 落 found 分支 / 排下一拍。
        if (settled || !pollResumeActiveRef.current) return;
        if (rid) {
          settle();
          // 命中即走共享落地路径（与 inbox 推送同一函数，内部幂等）。inbox 多半已先一步 adopt 同一 run，
          // 此处便在 adoptResumeRun 的 `serverActiveChatV2RunIdRef === runId` 守卫处 no-op，是兜底而非主路径。
          await adoptResumeRunRef.current?.(rid, "poll");
          return;
        }
        // 仅在本拍完全结束后才排下一拍：保证全程只有一个 in-flight getConversation。
        if (!settled) scheduleNext(100);
      };
      // 首拍尽快发（POST 返回到新 run 出现常 <600ms）：旧的固定 600ms 首延迟纯属死等，
      // 是 submit→续起 SSE 之间那段空窗的可控部分（HTTP 往返不可控，首延迟可省）。后续拍亦 100ms 节流。
      scheduleNext(100);
    },
    [panelId, coreApi, hydrateFromServerConversation],
  );
  pollResumeRunRef.current = pollResumeRunAfterDecision;
  // 卸载时清掉在跑的恢复轮询 setTimeout（panel-reset 只在 panelId 变化时跑，覆盖不到真正卸载）。
  useEffect(
    () => () => {
      if (pollResumeTimerRef.current) {
        clearTimeout(pollResumeTimerRef.current);
        pollResumeTimerRef.current = null;
      }
      pollResumeActiveRef.current = false;
    },
    [],
  );

  async function handleSafetyDecision(payload) {
    const reviewId = String(payload?.review_id || "").trim();
    const decision = String(payload?.decision || "").trim();
    const reviewConversationId = String(payload?.conversation_id || panelId || "").trim();
    if (!reviewId || !decision || !reviewConversationId) return;
    if (!coreApi || typeof coreApi.submitSafetyDecision !== "function") {
      onError?.("Core bridge is not available for safety decision");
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
      // 用户已确认：解除上一轮「parked 的挂起 run」退避（见 resumedAwaitingRunIdRef），续起交给下面的 poll。
      resumedAwaitingRunIdRef.current = null;
      // 挂起恢复：确认后服务端起的是新 run，本地不会自动接上 → 轮询拉回 active run 触发 subscribe 续跑。
      // approve/reject 都续起本轮（reject 也要把"已拒绝"的工具结果喂回 agent 让其收尾）。
      pollResumeRunRef.current?.(reviewConversationId);
    } catch (e) {
      patchToolBlocksByReviewId(reviewId, { status: "awaiting_confirmation" });
      onError?.(e.message || String(e));
    } finally {
      setSubmittingSafetyReviewId("");
    }
  }

  // 工具授权（批量标题解密 / 档B对话访问）：按钮内嵌进 list_conversations / request_conversation_access
  // 工具卡（ToolCardFrame awaiting_authorization）。点后按 request_id 打补丁 + 经 Core 提交决策 + 续起。
  function patchToolBlocksByAuthRequestId(requestId, patch) {
    if (!requestId) return;
    setCurrentAssistantBlocks((prev) =>
      prev.map((block) =>
        block?.type === "tool" && block.auth_request?.request_id === requestId ? { ...block, ...patch } : block,
      ),
    );
    setMessages((prev) =>
      prev.map((msg) => {
        if (!msg?.blocks || !Array.isArray(msg.blocks)) return msg;
        return {
          ...msg,
          blocks: msg.blocks.map((block) =>
            block?.type === "tool" && block.auth_request?.request_id === requestId ? { ...block, ...patch } : block,
          ),
        };
      }),
    );
  }

  // 续起完成信号：apply_resume 注入挂起工具结果后发 tool_result(resumed+tool_call_id)。据此把 messages 里
  // 「那条挂起/提交中的工具卡」（安全审核 / ask / 批量标题 / 档B访问 通用）按 tool_call_id 精确置 completed，
  // 不再只能等 history_revision 全量重取（慢且卡在「提交中」）。只动仍处挂起/乐观态的那条。
  function completeSuspendedBlockByToolCallId(toolCallId, result) {
    const id = String(toolCallId || "");
    if (!id) return;
    const patchBlock = (block) => {
      if (block?.type !== "tool" || String(block.tool_call_id || "") !== id) return block;
      const isSuspendedStatus =
        block.status === "awaiting_authorization" ||
        block.status === "awaiting_confirmation" ||
        block.status === "confirming";
      const isAskResumed = String(block.tool_name || "") === "ask_user_question" && result !== undefined;
      if (isSuspendedStatus || isAskResumed) {
        return { ...block, status: "completed", result: result !== undefined ? result : block.result, auth_request: undefined };
      }
      return block;
    };
    setCurrentAssistantBlocks((prev) => prev.map(patchBlock));
    setMessages((prev) =>
      prev.map((msg) => (Array.isArray(msg?.blocks) ? { ...msg, blocks: msg.blocks.map(patchBlock) } : msg)),
    );
  }

  async function handleAuthorizationDecision(payload) {
    const kind = payload?.kind === "access" ? "access" : "titles";
    const requestId = String(payload?.request_id || "").trim();
    const decision = String(payload?.decision || "").trim();
    const requester = String(payload?.requester_conversation_id || panelId || "").trim();
    if (!requestId || (decision !== "approve" && decision !== "reject") || !requester) return;
    if (submittingAuthorizationId) return;
    // 乐观态**在 await 之前**置好（与 safety 同款）：badge 立刻从「待授权」变「提交中」/「已拒绝」，
    // 按钮离开 awaiting_authorization 分支消失，不再「按钮提交中 + badge 待授权」并存。
    const optimisticStatus = decision === "approve" ? "confirming" : "rejected_by_user";
    try {
      setSubmittingAuthorizationId(requestId);
      patchToolBlocksByAuthRequestId(requestId, { status: optimisticStatus, authorization_error: "" });
      const path = kind === "access" ? "/core/chat/access/decision" : "/core/chat/access/titles_decision";
      const body =
        kind === "access"
          ? {
              request_id: requestId,
              decision,
              requester_conversation_id: requester,
              target_conversation_id: String(payload?.target_conversation_id || ""),
              // 本次要不要目标 agent 的密钥、要哪个 —— Core 据此现场解目标 K_agent 并包 wire
              // （renderer 不碰 K_user：密钥编排在 Core）。老服务端不发这两个字段 → false/""，行为不变。
              need_agent_key: payload?.need_agent_key === true,
              target_agent_id: String(payload?.target_agent_id || ""),
            }
          : {
              request_id: requestId,
              decision,
              requester_conversation_id: requester,
              target_ids: Array.isArray(payload?.target_ids) ? payload.target_ids : [],
            };
      const res = await fetchRuntimeCoreOrV1(coreApi?.runtimeBaseUrl, path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.json())?.detail || "";
        } catch {
          /* ignore */
        }
        throw new Error(detail || `提交失败（HTTP ${res.status}）`);
      }
      // 成功：乐观态已置（confirming/rejected），本卡离开 awaiting_authorization；续起是新 run，轮询接回。
      resumedAwaitingRunIdRef.current = null;
      pollResumeRunRef.current?.(requester);
    } catch (e) {
      // 失败回滚：让授权卡重新出现供重试（与 safety 回滚到 awaiting_confirmation 同款）。
      patchToolBlocksByAuthRequestId(requestId, {
        status: "awaiting_authorization",
        authorization_error: e?.message || String(e),
      });
    } finally {
      setSubmittingAuthorizationId("");
    }
  }

  async function handleSendMessage(event, opts) {
    event?.preventDefault?.();
    if (!composerAccessRef.current.act || composerAccessRef.current.scope !== composerScope) return;
    if (agentSwitchBusyRef.current) {
      setAgentSwitchNotice("正在切换 agent，请稍后再发送。");
      return;
    }
    // P2 兜底续发：opts.overrideContent/overrideText/overrideRefs 直发认领的待发队首（不读/不清
    // composer、不再入队），跳过 canSend / 附件门槛；普通发送 opts 为空，行为不变。
    // overrideContent 是队列里存的原始 content（可能是含 image_url 段的多模态数组）——有它就原样重发，
    // 否则退回 overrideText 纯文本。
    const override = opts && typeof opts === "object" ? opts : null;
    const hasOverride =
      override != null &&
      (typeof override.overrideText === "string" ||
        Array.isArray(override.overrideRefs) ||
        Array.isArray(override.overrideContent));
    // P2：agent 在跑时（canSend 因 loading 恒为 false）不能在此早退，否则下方 send_queue 入队分支
    // 变成死代码——按钮虽切成「发送」，回车/点击却无声无息。streaming 且有 panelId 时放行到入队分支。
    const streamingEnqueue = !hasOverride && loading && Boolean(String(panelId || "").trim());
    if (!hasOverride && !canSend && !streamingEnqueue) return;
    const overrideContent = hasOverride ? normalizeQueueContent(override.overrideContent) : "";
    const hasOverrideContentArray = Array.isArray(overrideContent) && overrideContent.length > 0;
    const editorText = hasOverride
      ? (hasOverrideContentArray ? extractQueueText(overrideContent) : override.overrideText || "")
      : composerRef.current?.getText() || "";
    if (!hasOverride && composerRef.current?.hasPendingRefs?.()) return;
    const editorRefKeys = hasOverride ? [] : composerRef.current?.getRefKeys() || [];
    const textPart = editorText.trim();
    const filesSnapshot = hasOverride ? [] : [...pendingAttachments];
    const readyItems = getReadyAttachmentsForSend(filesSnapshot);
    const hasReadyAttachments = readyItems.length > 0;
    const refsSnapshot = hasOverride
      ? Array.isArray(override.overrideRefs)
        ? override.overrideRefs
        : []
      : editorRefKeys
          .map((k) => refDataByKeyRef.current.get(k))
          .filter((r) => r && typeof r === "object");
    const hasRefs = refsSnapshot.length > 0;

    // P2：agent 在跑时发送 → 入待发队列（不打断当前 run）；空发送由按钮走停止，不会进这里。
    // override 认领续发时 loading 已落定、意在直发，即便竞态也不该回落入队，故仅非 override 走此分支。
    const uneditedProtectedPreview = !hasOverride && shouldClearUnadoptedPreviewOnUnlink({
      linked: linkedRecommendationRef.current,
      composerText: editorText,
    });
    if (streamingEnqueue) {
      // Unedited protected recommendation previews must never slip into /send_queue
      // when loading flips true; an active run already invalidates the offer.
      if (uneditedProtectedPreview) {
        linkedRecommendationRef.current = null;
        protectedRecommendationDraftRef.current = false;
        setSelectedRecommendation(null);
        setProtectedOfferState(null);
        composerRef.current?.clear?.();
        onError?.("当前有回复正在生成，原受保护推荐已失效，请重新输入或等待本轮结束。");
        return;
      }
      // 图片能随消息一起入队 → 与普通发送同款上传门槛：还在传/传失败时先拦住，
      // 否则这张图会被留在待发行里、和它本该同行的文字分家。
      const imageAtts = filesSnapshot;
      if (imageAtts.some((a) => a.status === "uploading")) {
        window.alert("附件仍在上传，请稍候再发送");
        return;
      }
      if (imageAtts.some((a) => a.status === "error")) {
        window.alert("有附件上传失败，请移除后再发送");
        return;
      }
      const hasQueueableImages = getReadyAttachmentsForSend(filesSnapshot).length > 0;
      if (textPart || hasRefs || hasQueueableImages || directSubagentRef.current?.hasSelection) {
        if (
          !directSubagentRef.current?.hasSelection &&
          !detectDirectSubagentCommand(editorText) &&
          resolveMidGenerationPrimaryAction(midGenerationSendMode) === "interject"
        ) {
          void enqueueAndInject();
        } else {
          void enqueueMessage();
        }
      }
      return;
    }

    const directSubagentCheck = hasOverride
      ? { intercept: false }
      : (await directSubagentRef.current?.prepareSubmissionAsync?.({
          rawPrompt: editorText,
          hasAttachments: filesSnapshot.length > 0,
        })) || { intercept: false };
    if (directSubagentCheck.intercept && !directSubagentCheck.ok) {
      return;
    }
    const directSubagentPayload =
      directSubagentCheck.intercept && directSubagentCheck.ok
        ? directSubagentCheck.direct_subagent
        : (override?.directSubagent || null);
    const slashSkillPayload = directSubagentPayload
      ? null
      : (override?.slashSkill || (!hasOverride ? buildSlashSkillPayload(composerRef.current?.getSkillTarget?.()) : null));

    if ((!textPart && !hasReadyAttachments && !hasRefs && !directSubagentPayload && !slashSkillPayload) || loading) return;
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

    // 计时起点：所有发送前校验已过、本次必然起流（排队/打断/空发送均已早返回）→ 普通消息口径开表。
    dismissResumeSuggestion();
    // Attach protected_recommendation_adoption ONLY for explicit clicks or unedited
    // Tab-populated protected previews. Once the user edits the text (or types/dictates
    // on their own), it is ordinary user text and must never fail/clear on stale offer 409.
    const protectedAdoption =
      override?.protectedRecommendationAdoption ||
      (!hasOverride
        ? resolveComposerProtectedAdoption({
            linked: linkedRecommendationRef.current,
            composerText: editorText,
          })
        : null) ||
      null;
    const clearUneditedPreviewOnOverride = Boolean(
      hasOverride &&
      shouldClearUnadoptedPreviewOnUnlink({
        linked: linkedRecommendationRef.current,
        composerText: composerRef.current?.getText() || "",
      }),
    );
    if (linkedRecommendationRef.current) {
      dismissedRecommendationRef.current = linkedRecommendationRef.current.key;
      linkedRecommendationRef.current = null;
      setSelectedRecommendation(null);
    }
    if (draftContinuationRef.current.status !== "idle") {
      draftContinuationSeqRef.current += 1;
      draftContinuationRef.current = IDLE_DRAFT_CONTINUATION;
      setDraftContinuation(IDLE_DRAFT_CONTINUATION);
    }
    markChatSend();
    // 对照 web Chat.jsx：用户主动发新消息仅停本对话旧语音，不误伤其他后台续播对话。
    if (panelId) globalVoiceAudio.stopForConversation(panelId);
    else globalVoiceAudio.stopPlayback();
    // 认领续发：队列里存的 content 原样重发（含图片段），不经 buildChatOutboundMessage 重拼
    const userMessage = directSubagentCheck.intercept && directSubagentCheck.ok
      ? directSubagentCheck.displayMessage
      : hasOverrideContentArray
        ? overrideContent
        : buildChatOutboundMessage(textPart, readyItems);
    const sendThinkingStrength = override && Object.prototype.hasOwnProperty.call(override, 'thinkingStrength')
      ? override.thinkingStrength : thinkingStrength;
    const sendSpeedPreference = resolveOutboundSpeedPreference(
      override && Object.prototype.hasOwnProperty.call(override, 'speedPreference')
        ? override.speedPreference
        : speedPreference,
    );
    const clientMessageId = override?.clientMsgId || crypto.randomUUID();
    startInputPresentation({ id: clientMessageId, content: userMessage, refs: refsSnapshot,
      conversationId: panelId, direct: true, thinkingStrength: sendThinkingStrength, speedPreference: sendSpeedPreference, historyLength: override?.historyLength ?? messages.length,
      protectedRecommendationAdoption: protectedAdoption,
      clearComposer: () => {
        if (!hasOverride) {
          beginAtomicComposerClearForSend("all");
        }
        if (!hasOverride || override.clearRecommendationDraft || clearUneditedPreviewOnOverride) {
          protectedRecommendationDraftRef.current = false;
          composerRef.current?.clear();
          setComposerRawText("");
        }
        if (!hasOverride) {
          refDataByKeyRef.current = new Map();
          clearPendingAttachments();
          finishAtomicComposerClearForSend();
          if (directSubagentPayload) directSubagentRef.current?.resetAll();
        }
      },
      publish: snapshot => setDirectInputs(current => [
        ...current.filter(item => item.id !== snapshot.id),
        directSubagentPayload
          ? {
              ...snapshot,
              metadata: {
                ...(snapshot.metadata || {}),
                direct_subagent: directSubagentPayload,
                direct_subagent_kind: DIRECT_SUBAGENT_SOURCE,
              },
            }
          : slashSkillPayload
            ? {
                ...snapshot,
                metadata: {
                  ...(snapshot.metadata || {}),
                  slash_skill: slashSkillPayload,
                },
              }
            : snapshot,
      ]),
    });
    onError?.("");
    setLoading(true);
    setStreamingText("");
    setTrailingThinkingText(null);
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");
    // 发送是用户主动行为：本次消息变化无条件贴底（loading 此刻已 true，否则会落到「距底<100」的流式
    // 跟随判断，而新用户气泡刚撑高 scrollHeight → 判为不在底部 → 不滚）
    forceSnapOnceRef.current = true;

    // The direct-input projection survives canonical hydration until its ID is delivered.

    const slashUsageApiBase = session?.server_base_url || "";
    let session = null;
    let acceptedOnly = false;
    let inputAccepted = false;
    let recordedSlashUsage = false;
    const markSlashUsageSubmitted = () => {
      if (recordedSlashUsage || (!slashSkillPayload && !directSubagentPayload)) return;
      recordedSlashUsage = true;
      void recordSlashRecentUsage({
        slashSkill: slashSkillPayload,
        directSubagent: directSubagentPayload,
        coreApi,
        apiBase: slashUsageApiBase,
        getAuthHeaders,
        scope: slashUsageApiBase,
      });
    };
    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      /* B1：panelId="" 时让 server 自己生成 cid；首发可附带 bound_agent_id（与原 index.js 顶层 handleSendMessage 行为一致） */
      const sendingFromWelcome = !String(panelId || "").trim();
      session = createAssistantChatStreamSession({
        onStreamingChange,
        panelId,
        coreApi,
        onConversationMetaUpdate,
        setStreamStatus,
        setCurrentAssistantBlocks,
        onUserInjection: (event) => {
          setLiveInjections((p) => reconcileInjections(p, [event]));
        },
        onTriggerTaskEvent: upsertTriggerTaskEvent,
        onSendQueueTrigger: ({ assistantBlocks, assistantText, content, metadata }) => {
          // 定格当前 assistant 回合 + 加 user trigger 气泡 + 移除已消费待发条（done 再 re-fetch 纠正）
          // 队列续发等同一次新发送：无条件贴底，让新 user 气泡 + 续跑的流式跟随到底（对齐普通发送；
          // 否则新气泡刚撑高 scrollHeight → 流式 near-bottom 跟随判为不在底部 → 不滚）
          forceSnapOnceRef.current = true;
          if ((assistantBlocks && assistantBlocks.length > 0) || (assistantText && assistantText.trim())) {
            setMessages((prev) => [
              ...prev,
              { role: "assistant", content: assistantText, blocks: assistantBlocks, local_unverified: true },
            ]);
          }
          // content 原样进消息（数组含 image_url 段时用户气泡才出得来图）；去重比对用抽出的纯文本
          const _tc = normalizeQueueContent(content);
          setMessages((prev) => mergeDeliveredInput(prev, { role: "user", content: _tc, metadata: metadata || {}, arrival: "trigger" }));
          setSendQueue((q) => q.filter((it) => it.id !== metadata?.client_msg_id));
        },
        onDone: markSendQueuePendingFromDone,
        setStreamingText,
        setTrailingThinkingText,
        setReloadPending,
        allowConversationTitle: true,
        onUsageEvent: mergeUsageFromStreamEvent,
        onContextUsageEvent: contextUsage.acceptEvent,
        onContextUsageHistory: contextUsage.history,
        onContextUsageEnd: contextUsage.finish,
        onCompactionActivity,
        onResumedToolResult: completeSuspendedBlockByToolCallId,
        onToolPackageResult: syncOpenedToolPackagesFromToolResult,
        onHistoryRevision: (event) => hydrateFromServerConversation({
          truncateForActiveV2: true,
          replayRunId: event.before_output === true ? currentStreamSessionRef.current?.getRunId() : null,
        }),
        onCowriterLayout: (ev) => applyCowriterLayoutFromServerPayload(ev),
      });
      currentStreamSessionRef.current = session;
      const wrapOnEvent = (eventPayload) => {
        if (eventPayload?.accepted_only) acceptedOnly = true;
        if (eventPayload?.type === 'input_accepted' && eventPayload.receipt?.client_msg_id === clientMessageId) {
          inputAccepted = true;
          markSlashUsageSubmitted();
          setDirectInputs(current => current.map(item => item.id === clientMessageId
            ? { ...item, pending: false, local_pending: false } : item));
        }

        if (sendingFromWelcome && eventPayload && typeof eventPayload === "object") {
          const cidFromEvent = String(eventPayload.conversation_id || "").trim();
          if (cidFromEvent && !assignedCidRef.current) {
            adoptThinkingStrength(cidFromEvent);
            adoptSpeedPreference(cidFromEvent);
            assignedCidRef.current = cidFromEvent;
            assignedConversationAuthRef.current = authSessionFingerprint;
            setDirectInputs(current => current.map(item => item.id === clientMessageId
              ? { ...item, conversation_id: cidFromEvent } : item));
            try {
              onConversationCreated?.(cidFromEvent, {
                boundAgentId: String(welcomeBoundAgentId || "").trim(),
              });
            } catch (e) {
              console.warn("[ChatConversationPanel] onConversationCreated callback threw:", e);
            }
          }
        }
        return session.onEvent(eventPayload);
      };
      await withTimeout(
        // 改用 SubscribeLoop with initialPayload：第一次按 message 发，断后自动转 subscribe_only +
        // replay_from 续上。让 server reload 不打断 desktop 上正在进行的对话。
        streamChatV2SubscribeLoop(
          coreApi.runtimeBaseUrl,
          {
            onDisconnect: session.onDisconnect,
            ...(sendingFromWelcome ? {} : { conversation_id: panelId }),
            initialPayload: {
              client_msg_id: clientMessageId,
              direct_input: true,
              message: userMessage,
              ...(refsSnapshot.length > 0 ? { flops_refs: refsSnapshot } : {}),
              ...(directSubagentPayload ? { direct_subagent: directSubagentPayload } : {}),
              ...(slashSkillPayload ? { slash_skill: slashSkillPayload } : {}),
              ...(sendingFromWelcome && String(welcomeBoundAgentId || "").trim()
                ? { bound_agent_id: String(welcomeBoundAgentId).trim() }
                : {}),
              ...(sendThinkingStrength ? { thinking_strength: sendThinkingStrength } : {}),
              ...(sendSpeedPreference ? { speed_preference: sendSpeedPreference } : {}),
              ...(protectedAdoption ? { protected_recommendation_adoption: protectedAdoption } : {}),
            },
          },
          wrapOnEvent,
          abortController.signal,
        ),
        Infinity,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      await session.applyStopDocSnapshot();
      markSlashUsageSubmitted();
      // 挂起结束：本轮 run 已停，清掉已结束 run 的镜像，避免 inbox 续起守卫吞掉恢复（详见 resume effect 同款处理）。
      const suspendedSend = Boolean(session.getSuspendedAwaitingUser?.());
      if (suspendedSend) {
        // 与 resume effect 同款：park 这个续到「等用户」态的 run（先于清空读取 id），避免 inbox/boot 重订阅它
        // 造成 boot→subscribe→再挂起→inbox 死循环。用户答复/确认时在 onAnswer/safety 里清空。
        resumedAwaitingRunIdRef.current =
          session.getRunId?.() || serverActiveChatV2RunIdRef.current || null;
        serverActiveChatV2RunIdRef.current = null;
      }
      // done → 立刻开放输入（对齐 web setStreaming(false)）：EOT 终点在此刻定，后台 GET 不堵输入。
      markEotStage("pre-loading-false");
      setLoading(false);
      // 无条件用本地流式 blocks 落最后一条 assistant（对齐 web）；后台 hydrate 回来再用 canonical 覆盖/去重。
      if (!acceptedOnly && (session.getStreamDone() || session.getFinalText().trim())) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
            run_id: session.getRunId?.() || serverActiveChatV2RunIdRef.current || null,
            blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
            local_unverified: true,
          },
        ]);
      }
      setStreamingText("");
      setTrailingThinkingText(null);
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
      // 后台对齐 canonical（不 await、不堵输入）。挂起态保留本地 awaiting 卡，跳过 hydrate。
      if (!suspendedSend) hydrateInBackground();
    } catch (e) {
      const rejectedProtectedAdoption = Boolean(
        !inputAccepted &&
        protectedAdoption &&
        ((Number.isInteger(e?.httpStatus) && e.httpStatus >= 400 && e.httpStatus < 500) || isRunAlreadyActiveError(e)),
      );
      const rejectedSlashSkill = Boolean(
        !inputAccepted &&
        slashSkillPayload &&
        Number.isInteger(e?.httpStatus) &&
        e.httpStatus >= 400 &&
        e.httpStatus < 500 &&
        !isRunAlreadyActiveError(e),
      );
      if (rejectedProtectedAdoption) {
        setDirectInputs(current => current.filter(item => item.id !== clientMessageId));
        setProtectedOfferState(null);
      } else if (rejectedSlashSkill) {
        setDirectInputs(current => current.filter(item => item.id !== clientMessageId));
      } else if (!inputAccepted) {
        setDirectInputs(current => current.map(item => item.id === clientMessageId
          ? { ...item, pending: false, local_pending: true } : item));
      }
      if (e?.name === "AbortError" && manualStopRef.current) {
        /* stop handler */
      } else if (
        !protectedAdoption &&
        !directSubagentPayload &&
        isRunAlreadyActiveError(e) &&
        String(panelId || "").trim()
      ) {
        // 服务端已有 run 在跑而本面板没在跟（对账漏网的兜底）：这不是用户的错，不弹红气泡。
        // 服务端排队等待当前 run 收束；本次直发的可见位置仍保留在对话流，
        // 并立刻按服务端真值对账把面板接回正在跑的 run（输入框随之进入排队态）。
        setStreamingText("");
        setTrailingThinkingText(null);
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
        onError?.("");
        // 这条发送流已经死了：先把 session 摘掉，下面的对账才会判「没人在跟」而直接续订，而不是判忙再等一轮。
        if (currentStreamSessionRef.current === session) currentStreamSessionRef.current = null;
        const cidForQueue = String(panelId || "").trim();
        let queued = false;
        if (coreApi?.enqueueSendQueue) {
          try {
            const data = await coreApi.enqueueSendQueue({
              conversation_id: cidForQueue,
              client_msg_id: clientMessageId,
              direct_input: true,
              message: userMessage,
              ...(refsSnapshot.length > 0 ? { flops_refs: refsSnapshot } : {}),
              ...(slashSkillPayload ? { slash_skill: slashSkillPayload } : {}),
              ...(sendSpeedPreference ? { speed_preference: sendSpeedPreference } : {}),
            });
            const queuedContent = normalizeQueueContent(userMessage);
            setSendQueue((q) => [
              ...q,
              {
                id: data?.id || clientMessageId,
                direct_input: true,
                ...(sendSpeedPreference ? { speed_preference: sendSpeedPreference } : {}),
                content: queuedContent,
                text: extractQueueText(queuedContent),
                refs: refsSnapshot,
                attachments: extractQueueAttachments(queuedContent),
                ...(slashSkillPayload ? { metadata: { flops_refs: refsSnapshot, slash_skill: slashSkillPayload } } : {}),
              },
            ]);
            queued = true;
          } catch {
            queued = false;
          }
        }
        if (queued) {
          setDirectInputs(current => current.map(item => item.id === clientMessageId ? { ...item, pending: false, local_pending: false } : item));
        } else {
          // 连队列都进不去：退回原来的报错表现，气泡留着让用户能复制重发。
          setMessages((prev) => [...prev, { role: "error", content: e.message || String(e) }]);
        }
        // 放在最后（其后紧接 finally 的 setLoading(false)，中间无 await）：续订 effect 的 setLoading(true)
        // 必然排在它之后，不会被本次 finally 反向盖成 false。
        void reconcileFromServerRef.current?.("send-rejected");
      } else {
        const errStatus = Number(e?.httpStatus || e?.status || e?.statusCode || 0);
        const recoveryCtx = directSubagentCheck?.recoveryContext;
        if (
          recoveryCtx &&
          !inputAccepted &&
          e?.name !== "AbortError" &&
          (errStatus === 400 || errStatus === 403 || isRunAlreadyActiveError(e))
        ) {
          setDirectInputs((current) => current.filter((item) => item.id !== clientMessageId));
          directSubagentRef.current?.recoverAutoResumeToComposer?.({
            command: recoveryCtx.command,
            background: Boolean(recoveryCtx.background),
            rawPrompt: recoveryCtx.rawPrompt,
            errorMessage: e?.message || String(e),
          });
          onError?.("");
          setStreamingText("");
          setTrailingThinkingText(null);
          setCurrentAssistantBlocks([]);
          setStreamStatus("");
          return;
        }
        const message = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        onError?.("");
        setMessages((prev) => [...prev, { role: "error", content: message }]);
        setStreamingText("");
        setTrailingThinkingText(null);
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      session?.cancelPendingSync?.();
      setTrailingThinkingText(null);
      if (currentStreamSessionRef.current === session) currentStreamSessionRef.current = null;
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      // [eot timer] 子段：进入 finally、即将翻 loading false。与终点 UI就绪之差 = React render/commit + 终点 useEffect。
      markEotStage("pre-loading-false");
      setLoading(false);
      // 本流在飞期间吞掉的 inbox 续起信号：是本 run 自己的起跑广播（run_id 相同）直接丢；是别的 run
      //（done 后服务端紧接着自起的待发队列 / 后台触发 run，或首发即被拒时真正在跑的那个）→ 按真值对账一次。
      // 成功路径的 hydrateInBackground 也会对账，这里补的是报错 / 挂起等没走 hydrate 的路径。
      const pendingRid = pendingInboxRunIdRef.current;
      pendingInboxRunIdRef.current = null;
      if (pendingRid && pendingRid !== (session?.getRunId?.() || null)) {
        void reconcileFromServerRef.current?.("send-pending");
      }
    }
  }

  async function handleRegenerate(request, { confirmNonLatestRegenerate = false, optimisticState = null } = {}) {
    if (!composerAccessRef.current.act) return;
    if (agentSwitchBusyRef.current) {
      setAgentSwitchNotice("正在切换 agent，请稍后再发送。");
      return;
    }
    if (!panelId || request.convId !== panelId || !coreApi?.runtimeBaseUrl) return;
    const { message: editedMessage, flops_refs: editedFlopsRefs } = request.payload;
    // 内部 confirm-retry 路径豁免 loading bail：外层 catch 把 loading 清掉了但闭包里
    // loading 还是 true（state 异步未刷新），不豁免就被这行直接 return 掉。
    if (editedMessage === undefined && loading && !confirmNonLatestRegenerate) return;
    let keepThroughIdx = -1;
    if (!confirmNonLatestRegenerate) {
      try {
        keepThroughIdx = findRegenerateTarget(messages, request, messageWindowMeta?.userCountBefore || 0);
      } catch (error) {
        onError?.(error.message);
        return;
      }
      if (keepThroughIdx < 0 && !request.payload.regenerate_reply_message_id && !request.payload.regenerate_user_message_id) {
        onError?.('重新回答目标不在当前窗口，请重新加载后重试');
        return;
      }
      if (flopsRefsUnavailable(messages[keepThroughIdx]?.metadata)) {
        onError?.(FLOPS_REFS_UNAVAILABLE_TEXT);
        return;
      }
    }

    // 计时起点：编辑后重发（edit & resend）语义上等同一次新发送 → chat 口径开表。所有 early-return guard
    // 已过、本次必然起流。仅 edited 路径开表；纯回退 regenerate / 重新处理 不动（其口径由 confirm 弹窗的
    // markRegenerateConfirm 决定，不可被这里覆盖成 chat）。
    if (editedMessage !== undefined) markChatSend();

    if (editedMessage !== undefined && loading) {
      await handleStopCurrentRun();
    }

    // 409 reload may replace the window entirely. Keep the first attempt's edited
    // projection and window cursor with the confirmation, separate from its wire body.
    const retryOptimisticState = optimisticState || (!confirmNonLatestRegenerate ? structuredClone({
      messages: (() => {
        const sliced = messages.slice(0, keepThroughIdx + 1);
        if (editedMessage === undefined) return sliced;
        return sliced.map((m, i) => {
          if (i !== keepThroughIdx || m.role !== "user") return m;
          const nextMeta = { ...(m.metadata || {}) };
          if (Array.isArray(editedFlopsRefs)) {
            nextMeta.flops_refs = editedFlopsRefs;
          } else {
            delete nextMeta.flops_refs;
          }
          return { ...m, content: editedMessage, metadata: nextMeta };
        });
      })(),
      messageWindowMeta: { ...messageWindowMeta },
    }) : null);
    if (retryOptimisticState) {
      setMessages(structuredClone(retryOptimisticState.messages));
      setMessageWindowMeta({ ...retryOptimisticState.messageWindowMeta });
    }
    onError?.("");
    setLoading(true);
    setStreamingText("");
    setTrailingThinkingText(null);
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");

    let session = null;
    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      session = createAssistantChatStreamSession({
        onStreamingChange,
        panelId,
        coreApi,
        onConversationMetaUpdate,
        setStreamStatus,
        setCurrentAssistantBlocks,
        setTrailingThinkingText,
        onUserInjection: (event) => {
          setLiveInjections((p) => reconcileInjections(p, [event]));
        },
        onSendQueueTrigger: ({ assistantBlocks, assistantText, content, metadata }) => {
          // 定格当前 assistant 回合 + 加 user trigger 气泡 + 移除已消费待发条（done 再 re-fetch 纠正）
          // 队列续发等同一次新发送：无条件贴底，让新 user 气泡 + 续跑的流式跟随到底（对齐普通发送；
          // 否则新气泡刚撑高 scrollHeight → 流式 near-bottom 跟随判为不在底部 → 不滚）
          forceSnapOnceRef.current = true;
          if ((assistantBlocks && assistantBlocks.length > 0) || (assistantText && assistantText.trim())) {
            setMessages((prev) => [
              ...prev,
              { role: "assistant", content: assistantText, blocks: assistantBlocks, local_unverified: true },
            ]);
          }
          // content 原样进消息（数组含 image_url 段时用户气泡才出得来图）；去重比对用抽出的纯文本
          const _tc = normalizeQueueContent(content);
          setMessages((prev) => mergeDeliveredInput(prev, { role: "user", content: _tc, metadata: metadata || {}, arrival: "trigger" }));
          setSendQueue((q) => q.filter((it) => it.id !== metadata?.client_msg_id));
        },
        onDone: markSendQueuePendingFromDone,
        setStreamingText,
        setReloadPending,
        allowConversationTitle: false,
        onUsageEvent: mergeUsageFromStreamEvent,
        onContextUsageEvent: contextUsage.acceptEvent,
        onContextUsageHistory: contextUsage.history,
        onContextUsageEnd: contextUsage.finish,
        onCompactionActivity,
        onResumedToolResult: completeSuspendedBlockByToolCallId,
        onToolPackageResult: syncOpenedToolPackagesFromToolResult,
        onHistoryRevision: (event) => hydrateFromServerConversation({
          truncateForActiveV2: true,
          replayRunId: event.before_output === true ? currentStreamSessionRef.current?.getRunId() : null,
        }),
        onCowriterLayout: (ev) => applyCowriterLayoutFromServerPayload(ev),
      });
      currentStreamSessionRef.current = session;
      await withTimeout(
        // Phase 4: regenerate 也通过 SubscribeLoop with initialPayload 走 reconnect-aware 路径
        streamChatV2SubscribeLoop(
          coreApi.runtimeBaseUrl,
          {
            conversation_id: panelId,
            onDisconnect: session.onDisconnect,
            initialPayload: regenerateRequestBody(request, confirmNonLatestRegenerate),
          },
          session.onEvent,
          abortController.signal,
        ),
        Infinity,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      await session.applyStopDocSnapshot();
      // done → 立刻开放输入（对齐 web setStreaming(false)）：EOT 终点在此刻定，后台 GET 不堵输入。
      markEotStage("pre-loading-false");
      setLoading(false);
      // 无条件用本地流式 blocks 落最后一条 assistant（对齐 web）；后台 hydrate 回来再用 canonical 覆盖/去重。
      if (session.getStreamDone() || session.getFinalText().trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
            run_id: session.getRunId?.() || serverActiveChatV2RunIdRef.current || null,
            blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
            local_unverified: true,
          },
        ]);
      }
      setStreamingText("");
      setTrailingThinkingText(null);
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
      // 后台对齐 canonical（不 await、不堵输入）。
      hydrateInBackground();
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        /* stop handler */
      } else if (
        e &&
        e.detail &&
        e.detail.error === "non_latest_regenerate_requires_confirm" &&
        !confirmNonLatestRegenerate
      ) {
        // server 安全闸：本次 regenerate target 不是最新 user，会丢中间消息。
        // 先把 UI 从乐观截断态拉回真实状态，再开自定义全屏 modal（共享自 flops-chat-ui）。
        try {
          await hydrateFromServerConversation();
        } catch (reloadError) {
          console.warn('重新回答确认前刷新失败，保留原请求供确认重试', reloadError);
        }
        setRegenConfirmRequest({ detail: e.detail, request, optimisticState: retryOptimisticState });
      } else {
        const errMsg = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        onError?.("");
        setMessages((prev) => [...prev, { role: "error", content: errMsg }]);
        setStreamingText("");
        setTrailingThinkingText(null);
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      session?.cancelPendingSync?.();
      setTrailingThinkingText(null);
      if (currentStreamSessionRef.current === session) currentStreamSessionRef.current = null;
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setSubmittingSafetyReviewId("");
      // [eot timer] 子段：进入 finally、即将翻 loading false。与终点 UI就绪之差 = React render/commit + 终点 useEffect。
      markEotStage("pre-loading-false");
      setLoading(false);
    }
  }

  /** 继续生成：服务端静默续写，不增可见 user，流式并入最后一条 assistant，完成后拉 canonical 对齐。
   *  对照 web Chat.jsx 的 sendMessage({ continueAgent: true })。 */
  async function handleContinueAgent() {
    if (!composerAccessRef.current.act) return;
    if (agentSwitchBusyRef.current) {
      setAgentSwitchNotice("正在切换 agent，请稍后再发送。");
      return;
    }
    if (!panelId || !coreApi?.runtimeBaseUrl || loading) return;
    onError?.("");
    setLoading(true);
    setStreamingContinuesLastAssistant(true);
    setStreamingText("");
    setTrailingThinkingText(null);
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");
    forceSnapOnceRef.current = true;

    let session = null;
    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      session = createAssistantChatStreamSession({
        onStreamingChange,
        panelId,
        coreApi,
        onConversationMetaUpdate,
        setStreamStatus,
        setCurrentAssistantBlocks,
        setTrailingThinkingText,
        onUserInjection: (event) => {
          setLiveInjections((p) => reconcileInjections(p, [event]));
        },
        onSendQueueTrigger: ({ assistantBlocks, assistantText, content, metadata }) => {
          // 定格当前 assistant 回合 + 加 user trigger 气泡 + 移除已消费待发条（done 再 re-fetch 纠正）
          // 队列续发等同一次新发送：无条件贴底，让新 user 气泡 + 续跑的流式跟随到底（对齐普通发送；
          // 否则新气泡刚撑高 scrollHeight → 流式 near-bottom 跟随判为不在底部 → 不滚）
          forceSnapOnceRef.current = true;
          if ((assistantBlocks && assistantBlocks.length > 0) || (assistantText && assistantText.trim())) {
            setMessages((prev) => [
              ...prev,
              { role: "assistant", content: assistantText, blocks: assistantBlocks, local_unverified: true },
            ]);
          }
          // content 原样进消息（数组含 image_url 段时用户气泡才出得来图）；去重比对用抽出的纯文本
          const _tc = normalizeQueueContent(content);
          setMessages((prev) => mergeDeliveredInput(prev, { role: "user", content: _tc, metadata: metadata || {}, arrival: "trigger" }));
          setSendQueue((q) => q.filter((it) => it.id !== metadata?.client_msg_id));
        },
        onDone: markSendQueuePendingFromDone,
        setStreamingText,
        setReloadPending,
        allowConversationTitle: false,
        onUsageEvent: mergeUsageFromStreamEvent,
        onContextUsageEvent: contextUsage.acceptEvent,
        onContextUsageHistory: contextUsage.history,
        onContextUsageEnd: contextUsage.finish,
        onCompactionActivity,
        onResumedToolResult: completeSuspendedBlockByToolCallId,
        onToolPackageResult: syncOpenedToolPackagesFromToolResult,
        onHistoryRevision: (event) => hydrateFromServerConversation({
          truncateForActiveV2: true,
          replayRunId: event.before_output === true ? currentStreamSessionRef.current?.getRunId() : null,
        }),
        onCowriterLayout: (ev) => applyCowriterLayoutFromServerPayload(ev),
      });
      currentStreamSessionRef.current = session;
      await withTimeout(
        streamChatV2SubscribeLoop(
          coreApi.runtimeBaseUrl,
          {
            conversation_id: panelId,
            initialPayload: {
              continue_agent: true,
              ...(thinkingStrength ? { thinking_strength: thinkingStrength } : {}),
              ...(speedPreference ? { speed_preference: speedPreference } : {}),
            },
            // 继续生成前服务端已剥除/删掉打断相关消息并写好 Redis；首包流之前拉一次 canonical 对齐，
            // 把本地（仍带打断文案的旧 messages）替换成 server 真相，再叠流式 CCCC，避免流结束 hydrate
            // 时本地与 canonical 错位导致旧消息被当作截断/越窗而消失。不带 truncateForActiveV2（=web
            // skipActiveRunTruncate:true）：此刻 active run 的打断 partial 要保留显示，等 SSE replay 续填。
            onDisconnect: session.onDisconnect,
            onConnected: () => hydrateFromServerConversation(),
          },
          session.onEvent,
          abortController.signal,
        ),
        Infinity,
        "响应超时：已自动结束本轮请求，请重试。（含 Cursor 分析时建议留足 15 分钟）",
      );

      await session.applyStopDocSnapshot();
      const suspendedContinue = Boolean(session.getSuspendedAwaitingUser?.());
      if (suspendedContinue) {
        serverActiveChatV2RunIdRef.current = null;
      }
      // done → 立刻开放输入（对齐 web setStreaming(false)）：EOT 终点在此刻定，后台 GET 不堵输入。
      markEotStage("pre-loading-false");
      setLoading(false);
      // 继续生成的本地流式 blocks 仅含续写段（CCCC）；无条件落成「与挂起轮相邻」的 assistant 续条
      //（渲染层 isContinuationAssistant 会拼成无缝一轮，不会双 header），后台 hydrate 再用 canonical 合并/覆盖。
      // setLoading(false) 后 mergeStreamIntoLastAssistant 失效，必须本地落条保住续写内容到 GET 返回，避免续段闪失。
      if (session.getStreamDone() || session.getFinalText().trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: (session.getFinalText() && session.getFinalText().trim()) || "(empty response)",
            run_id: session.getRunId?.() || serverActiveChatV2RunIdRef.current || null,
            blocks: mergeDocumentBlocks(session.getLocalAssistantBlocks()),
            local_unverified: true,
          },
        ]);
      }
      setStreamingText("");
      setTrailingThinkingText(null);
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
      // 后台对齐 canonical（不 await、不堵输入）。挂起态保留本地 awaiting 卡，跳过 hydrate。
      if (!suspendedContinue) hydrateInBackground();
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        /* stop handler */
      } else {
        const message = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        onError?.("");
        setMessages((prev) => [...prev, { role: "error", content: message }]);
        setStreamingText("");
        setTrailingThinkingText(null);
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      session?.cancelPendingSync?.();
      setTrailingThinkingText(null);
      if (currentStreamSessionRef.current === session) currentStreamSessionRef.current = null;
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setStreamingContinuesLastAssistant(false);
      setSubmittingSafetyReviewId("");
      // [eot timer] 子段：进入 finally、即将翻 loading false。与终点 UI就绪之差 = React render/commit + 终点 useEffect。
      markEotStage("pre-loading-false");
      setLoading(false);
    }
  }

  async function handleStopCurrentRun() {
    // [stop timer] 起点：点击「停止生成」那一刻（onStop → 本函数入口，同步链路）。
    markStopClick();
    onError?.("");
    // 服务端 TTS：用户主动「停止」→ 仅静音本对话当前语音，不误伤其他后台续播对话。
    if (panelId) globalVoiceAudio.stopForConversation(panelId);
    else globalVoiceAudio.stopPlayback();
    try {
      manualStopRef.current = true;
      // 流式帧合帧节流后，React state（currentAssistantBlocks/streamingText）可能还没赶上最新一帧
      // （最多滞后一帧 ~16ms）。手动打断要保住"最后一个字"，改读当前 session 闭包里同步维护的
      // localAssistantBlocks/finalText（不受合帧延迟影响）；没有活跃 session（理论上不该发生）时退回 state。
      const snapshotBlocks = currentStreamSessionRef.current?.getLocalAssistantBlocks?.() ?? currentAssistantBlocks;
      const snapshotText = currentStreamSessionRef.current?.getFinalText?.() ?? streamingText;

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
            local_unverified: true,
          },
        ]);
        // [stop timer] 子节点：手动打断的残卷已写入 messages。
        markStopStage("partial落盘");
      }

      if (currentStreamAbortRef.current) {
        currentStreamAbortRef.current.abort();
      }
      // [stop timer] 子节点：本地 SSE abort 信号已发（subscribe loop 随后退出）。
      markStopStage("abort信号");
      const cidForCancel = String(panelId || "").trim() || assignedCidRef.current || "";
      if (coreApi && typeof coreApi.cancelMessage === "function" && cidForCancel) {
        await coreApi.cancelMessage({ conversation_id: cidForCancel });
        // [stop timer] 子节点：Core 代理 cancel 往返返回（常为本链耗时大头）。
        markStopStage("Core cancel返回");
      }
    } catch (e) {
      onError?.(e.message || String(e));
    } finally {
      setLoading(false);
      setStreamStatus("");
      setStreamingText("");
      setTrailingThinkingText(null);
      setCurrentAssistantBlocks([]);
      // [stop timer] 终点：状态 setter 全部派发、UI 恢复可操作 → 打印点击→UI就绪时间线。
      reportStopReady();
    }
  }

  // ---- P2 待发队列：agent 在跑时用户发消息走这里（不打断当前 run），加密 wire 由 Core 现场算 ----
  const fetchSendQueue = useCallback(
    async (cid) => {
      const id = String(cid || panelId || "").trim();
      if (!id || !coreApi?.getSendQueue) return;
      try {
        const data = await coreApi.getSendQueue(id);
        if (String(panelId || "").trim() !== id) return;
        const items = Array.isArray(data?.items) ? data.items : [];
        const normalizedItems = items.filter(isPendingInput).map((m) => ({
          id: m?.id,
          client_msg_id: m?.client_msg_id || m?.id,
          arrival: m?.arrival || "trigger",
          local_pending: Boolean(m?.local_pending),
          state: m?.state,
          thinking_strength: m?.thinking_strength,
          ...(m?.speed_preference === "fast" || m?.speed_preference === "ultrafast"
            ? { speed_preference: m.speed_preference }
            : {}),
          direct_input: m?.direct_input || m?.metadata?.supersede_suspension,
          metadata: m?.metadata,
          // content 原样留着：穿插乐观钉 / 兜底续发 / 收回待发要按原样（含图片/附件）保留，不能只剩文本
          content: normalizeQueueContent(m?.content),
          text: m?.state === "waiting_key" ? "等待密钥，解锁后继续投递" : extractQueueText(m?.content),
          waiting_key: m?.state === "waiting_key",
          refs: extractQueueRefs(m?.metadata),
          attachments: extractQueueAttachments(m?.content),
        }));
        const remoteInjections = loadingStateRef.current
          ? normalizedItems.filter((it) => it.arrival === "injection" && !it.direct_input && !it.local_pending)
          : [];
        const remoteQueued = loadingStateRef.current
          ? normalizedItems.filter((it) => it.arrival !== "injection" || it.direct_input || it.local_pending)
          : normalizedItems;
        setSendQueue(current => reconcilePendingPresentation(
          remoteQueued,
          current,
        ));
        if (loadingStateRef.current) {
          setLiveInjections((current) => {
            const incomingIds = new Set(remoteInjections.map((it) => it.id));
            const preserved = current.filter((it) => it.pending && !incomingIds.has(it.id));
            return [
              ...remoteInjections.map((it) => ({
                id: it.id,
                client_msg_id: it.client_msg_id || it.id,
                content: it.content,
                text: it.text,
                metadata: it.metadata,
                refs: it.refs,
                attachments: it.attachments,
                waiting_key: it.waiting_key,
                pending: false,
              })),
              ...preserved,
            ];
          });
        }
      } catch {
        /* ignore */
      }
    },
    [coreApi, panelId],
  );
  /** 入队一条（agent 跑时发送走这里）。乐观显示 + 失败回滚。Core 用缓存的 K_conv 加密落盘。
   *  message 与普通发送同构：有图时是 text + image_url 的多模态数组，续发/穿插原样喂给模型。
   *  opts.overrideText：程序化入队一条纯文本（show_visual 图卡忙态回注），不读/不清 composer、
   *  不带附件与引用。无该字段时行为不变（含被直接当事件回调用、收到 Event 对象的情形）。 */
  const queueSubmitPendingRef = useRef(false);
  const enqueueMessage = useCallback(async (opts) => {
    if (!composerAccessRef.current.act) return;
    const id = String(panelId || "").trim();
    if (queueSubmitPendingRef.current) return;
    if (!id || !coreApi?.enqueueSendQueue) return;
    const overrideText =
      opts && typeof opts.overrideText === "string" ? opts.overrideText.trim() : "";
    const isOverride = Boolean(overrideText);
    const rawComposerText = isOverride ? "" : (composerRef.current?.getText() || "");
    if (
      !isOverride &&
      shouldClearUnadoptedPreviewOnUnlink({
        linked: linkedRecommendationRef.current,
        composerText: rawComposerText,
      })
    ) {
      linkedRecommendationRef.current = null;
      protectedRecommendationDraftRef.current = false;
      setSelectedRecommendation(null);
      setProtectedOfferState(null);
      composerRef.current?.clear?.();
      onError?.("当前有回复正在生成，原受保护推荐已失效，请重新输入或等待本轮结束。");
      return;
    }
    const editorText = isOverride ? overrideText : rawComposerText.trim();
    if (!isOverride && composerRef.current?.hasPendingRefs?.()) return;
    const editorRefKeys = isOverride ? [] : composerRef.current?.getRefKeys() || [];
    const refsSnapshot = editorRefKeys
      .map((k) => refDataByKeyRef.current.get(k))
      .filter((r) => r && typeof r === "object");
    const queueableRaw = isOverride ? [] : pendingAttachments.filter(a => a.status === "ready" && a.cosUrl);
    const queueableImages = getReadyAttachmentsForSend(queueableRaw);
    const dsQueueCheck = isOverride
      ? { intercept: false }
      : (await directSubagentRef.current?.prepareSubmissionAsync?.({
          rawPrompt: rawComposerText,
          hasAttachments: !isOverride && pendingAttachments.length > 0,
        })) || { intercept: false };
    if (dsQueueCheck.intercept && !dsQueueCheck.ok) return;
    const directSubagentPayload = dsQueueCheck.intercept && dsQueueCheck.ok ? dsQueueCheck.direct_subagent : null;
    const slashSkillPayload = directSubagentPayload
      ? null
      : (!isOverride ? buildSlashSkillPayload(composerRef.current?.getSkillTarget?.()) : null);
    if (!editorText && refsSnapshot.length === 0 && queueableImages.length === 0 && !directSubagentPayload && !slashSkillPayload) return;
    // 空正文 + 有图时 buildChatOutboundMessage 会补一句默认引导语 → 队列条目展示的正文取回它，
    // 保持「条目上看到的」与「真正发出去的」一致。
    const outbound = directSubagentPayload
      ? dsQueueCheck.displayMessage
      : buildChatOutboundMessage(editorText, queueableImages);
    const queuedText = extractQueueText(outbound);
    const queuedAttachments = extractQueueAttachments(outbound);
    const optimisticMeta = directSubagentPayload
      ? {
          flops_refs: refsSnapshot,
          direct_subagent: directSubagentPayload,
          direct_subagent_kind: DIRECT_SUBAGENT_SOURCE,
        }
      : slashSkillPayload
        ? { flops_refs: refsSnapshot, slash_skill: slashSkillPayload }
        : { flops_refs: refsSnapshot };
    queueSubmitPendingRef.current = true;
    const tempId = crypto.randomUUID();
    const queueSpeedPreference = resolveOutboundSpeedPreference(speedPreference);
    startInputPresentation({ id: tempId, content: outbound, refs: refsSnapshot, conversationId: id, direct: false,
      speedPreference: queueSpeedPreference,
      clearComposer: () => { if (!isOverride) {
        beginAtomicComposerClearForSend(queueableRaw.map(a => a.id));
        composerRef.current?.clear?.(); refDataByKeyRef.current = new Map();
        setComposerRawText("");
        removePendingAttachmentsByIds(queueableRaw.map(a => a.id));
        finishAtomicComposerClearForSend();
        if (directSubagentPayload) directSubagentRef.current?.resetAll();
      } },
      publish: snapshot => setSendQueue(q => [...q, { ...snapshot, text: queuedText, attachments: queuedAttachments, metadata: optimisticMeta }]),
    });

    try {
      const data = await coreApi.enqueueSendQueue({
        conversation_id: id,
        client_msg_id: tempId,
        message: outbound,
        ...(refsSnapshot.length > 0 ? { flops_refs: refsSnapshot } : {}),
        ...(queueSpeedPreference ? { speed_preference: queueSpeedPreference } : {}),
        ...(directSubagentPayload ? { direct_subagent: directSubagentPayload } : {}),
        ...(slashSkillPayload ? { slash_skill: slashSkillPayload } : {}),
      });
      const newId = data?.id;
      if (slashSkillPayload || directSubagentPayload) {
        void recordSlashRecentUsage({
          slashSkill: slashSkillPayload,
          directSubagent: directSubagentPayload,
          coreApi,
          apiBase: session?.server_base_url || "",
          getAuthHeaders,
          scope: session?.server_base_url || "",
        });
      }
      setSendQueue((q) =>
        q.map((it) =>
          it.id === tempId
            ? {
                id: newId || tempId,
                ...(queueSpeedPreference ? { speed_preference: queueSpeedPreference } : {}),
                content: outbound,
                text: queuedText,
                refs: refsSnapshot,
                attachments: queuedAttachments,
                metadata: optimisticMeta,
              }
            : it,
        ),
      );
    } catch (e) {
      const errStatus = Number(e?.httpStatus || e?.status || e?.statusCode || 0);
      const recoveryCtx = dsQueueCheck?.recoveryContext;
      const errMsg = String(e?.message || e || "");
      const isDirectReject =
        errStatus === 400 ||
        errStatus === 403 ||
        /HTTP\s+(400|403)\b|上一轮|待发队列|当前回复尚未结束|自动续接|无权访问|已加密锁定|不完整/.test(errMsg);
      if (recoveryCtx && isDirectReject) {
        setSendQueue((q) => q.filter((it) => it.id !== tempId));
        directSubagentRef.current?.recoverAutoResumeToComposer?.({
          command: recoveryCtx.command,
          background: Boolean(recoveryCtx.background),
          rawPrompt: recoveryCtx.rawPrompt,
          errorMessage: errMsg,
        });
        onError?.("");
        return;
      }
      if (slashSkillPayload && errStatus >= 400 && errStatus < 500) {
        setSendQueue((q) => q.filter((it) => it.id !== tempId));
        onError?.(errMsg);
        return;
      }
      setSendQueue((q) => q.map((it) => it.id === tempId ? { ...it, pending: false, local_pending: true } : it));
      onError?.(e?.message || String(e));
    } finally { queueSubmitPendingRef.current = false; }
  }, [coreApi, panelId, onError, pendingAttachments, removePendingAttachmentsByIds, resolveOutboundSpeedPreference, speedPreference]);
  /* enqueueMessage 定义在图卡回注 effect 之后：那边只能经 ref 取最新闭包（入 deps 会踩 TDZ） */
  const enqueueMessageRef = useRef(enqueueMessage);
  enqueueMessageRef.current = enqueueMessage;
  const retryPendingInput = useCallback(async (item) => {
    if (!composerAccessRef.current.act || panelId !== panelIdRef.current) return;
    try {
      const retrySpeed = resolveOutboundSpeedPreference(item?.speed_preference);
      await coreApi.enqueueSendQueue({
        conversation_id: panelId,
        client_msg_id: item.id,
        message: item.content,
        flops_refs: item.refs || [],
        ...(retrySpeed ? { speed_preference: retrySpeed } : {}),
        ...(item.metadata?.direct_subagent ? { direct_subagent: item.metadata.direct_subagent } : {}),
        ...(item.metadata?.slash_skill ? { slash_skill: item.metadata.slash_skill } : {}),
      });
      await fetchSendQueue(panelId);
    } catch (error) { onError?.(error.message); }
  }, [coreApi, panelId, fetchSendQueue, onError, resolveOutboundSpeedPreference]);
  const deleteQueueItem = useCallback(
    async (itemId) => {
      const id = String(panelId || "").trim();
      if (!id || !itemId || String(itemId).startsWith("tmp-") || !coreApi?.deleteSendQueueItem) return;
      try {
        await cancelAndRefreshInput({ id: itemId,
          cancel: () => coreApi.deleteSendQueueItem({ conversationId: id, itemId }),
          refresh: () => fetchSendQueue(id),
          remove: () => setSendQueue((q) => q.filter((it) => it.id !== itemId)),
          notify: (message) => onError?.(message),
        });
      } catch (error) {
        onError?.(error.message);
      }
    },
    [coreApi, panelId, onError, fetchSendQueue],
  );
  /** 把某条待发改为「立刻穿插」：移出队列 → 注入当前活跃 run（乐观钉在流式末尾）。 */
  const injectQueueItem = useCallback(
    async (itemId) => {
      if (!composerAccessRef.current.act) return;
      const id = String(panelId || "").trim();
      if (!id || !itemId || String(itemId).startsWith("tmp-") || !coreApi?.injectSendQueueItem) return;
      if (injectingIdsRef.current.has(itemId)) return;
      injectingIdsRef.current.add(itemId);
      // 同步从 ref 取内容（不能靠 setSendQueue updater 副作用，那是异步的，乐观钉会拿不到内容）
      const found = sendQueueRef.current.find((it) => it.id === itemId);
      const injContent = normalizeQueueContent(found?.content ?? found?.text ?? "");
      const injText = extractQueueText(injContent);
      setSendQueue((q) => q.filter((it) => it.id !== itemId));
      // 穿插会触发 AI 新回复：无条件贴底跟随（同 send_queue_trigger 续发的贴底修复）
      forceSnapOnceRef.current = true;
      // 钉子带上完整 content（含图片段）：块渲染器自己抽 text 显示，text 字段留给去重比对
      const metadata = found?.metadata ?? { flops_refs: found?.refs };
      if (injText || metadata.flops_refs?.length || extractInjectionAttachments(injContent, metadata).length) {
        setLiveInjections((p) => [
          ...p.filter((it) => it.id !== itemId),
          {
            id: itemId,
            client_msg_id: itemId,
            content: injContent,
            text: injText,
            metadata,
            refs: found?.refs,
            attachments: found?.attachments,
            pending: true,
          },
        ]);
      }
      try {
        await coreApi.injectSendQueueItem({ conversationId: id, itemId });
        setLiveInjections((p) => p.map((it) => (it.id === itemId ? { ...it, pending: false } : it)));
      } catch (err) {
        setLiveInjections((p) => p.filter((it) => it.id !== itemId));
        await fetchSendQueue(id);
        onError?.(err?.message || "立刻穿插失败，已刷新队列状态");
      } finally {
        injectingIdsRef.current.delete(itemId);
      }
    },
    [coreApi, panelId, fetchSendQueue, onError],
  );
  /** 「收回待发」：仅在服务端真实原子确认消息尚未被 agent 消化时，才移回待发队列（前端绝不凭显示状态判定）。 */
  const recallInjection = useCallback(
    async (itemId) => {
      if (!composerAccessRef.current.act) return;
      const id = String(panelId || "").trim();
      if (!id || !itemId || String(itemId).startsWith("tmp-") || !coreApi?.uninjectSendQueueItem) return;
      if (recallingInjectionIdsRef.current.has(itemId)) return;
      recallingInjectionIdsRef.current.add(itemId);
      setRecallingInjectionIds(new Set(recallingInjectionIdsRef.current));
      const found = liveInjectionsRef.current.find((it) => it.id === itemId || it.client_msg_id === itemId);
      try {
        const res = await coreApi.uninjectSendQueueItem({ conversationId: id, itemId });
        if (String(panelIdRef.current || "").trim() !== id) return;
        if (res?.ok && res?.protocol === 2 && (res.recalled === true || res.already_pending === true)) {
          setLiveInjections((p) => p.filter((it) => it.id !== itemId && it.client_msg_id !== itemId));
          const serverItem = res.item && typeof res.item === "object" ? res.item : null;
          if (serverItem) {
            const decContent = normalizeQueueContent(serverItem.content ?? found?.content ?? found?.text ?? "");
            const restored = {
              id: serverItem.id || itemId,
              client_msg_id: serverItem.client_msg_id || itemId,
              arrival: "trigger",
              state: serverItem.state || "pending",
              content: decContent,
              text: serverItem.state === "waiting_key" ? "等待密钥，解锁后继续投递" : extractQueueText(decContent),
              waiting_key: serverItem.state === "waiting_key",
              metadata: serverItem.metadata || found?.metadata,
              refs: extractQueueRefs(serverItem.metadata || found?.metadata),
              attachments: extractQueueAttachments(decContent),
            };
            setSendQueue((q) => [...q.filter((it) => it.id !== restored.id), restored]);
          } else if (found) {
            setSendQueue((q) => [
              ...q.filter((it) => it.id !== itemId),
              {
                id: itemId,
                arrival: "trigger",
                content: found.content ?? found.text,
                text: found.text,
                metadata: found.metadata,
                refs: found.refs || extractQueueRefs(found.metadata),
                attachments: found.attachments || extractQueueAttachments(found.content),
              },
            ]);
          }
          await fetchSendQueue(id);
          return;
        }
        if (res?.status === 409 || res?.reason === "already_consumed") {
          const recState = String(res?.receipt?.state || "");
          if (recState === "delivered" || recState === "completed" || res?.reason === "already_consumed") {
            setLiveInjections((p) =>
              p.map((it) => (it.id === itemId || it.client_msg_id === itemId ? { ...it, consumed: true } : it)),
            );
          } else {
            setLiveInjections((p) => p.filter((it) => it.id !== itemId && it.client_msg_id !== itemId));
          }
          onError?.(res?.detail || "消息已被助手接收，无法收回待发");
          await fetchSendQueue(id);
          return;
        }
        onError?.(res?.detail || "收回待发失败，请刷新后重试");
        await fetchSendQueue(id);
      } catch (err) {
        if (String(panelIdRef.current || "").trim() === id) {
          onError?.(err?.message || "收回待发未确认，请稍后重试");
          await fetchSendQueue(id);
        }
      } finally {
        recallingInjectionIdsRef.current.delete(itemId);
        setRecallingInjectionIds(new Set(recallingInjectionIdsRef.current));
      }
    },
    [coreApi, panelId, fetchSendQueue, onError],
  );
  /** 复制某条待发消息（正文 + 引用 + 附件）到剪贴板，短暂显示 ✓ 反馈。 */
  const copyQueueItem = useCallback(async (item) => {
    const text = queueItemClipboardText(item);
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedQueueId(item.id);
      if (copiedQueueTimerRef.current) clearTimeout(copiedQueueTimerRef.current);
      copiedQueueTimerRef.current = setTimeout(() => setCopiedQueueId(""), 1200);
    } catch {
      /* ignore：复制失败静默 */
    }
  }, []);
  /** streaming 期间按偏好立即穿插：把 composer 内容 enqueue 入队后立刻 inject 穿插进当前 run。 */
  const enqueueAndInject = useCallback(async () => {
    if (!composerAccessRef.current.act) return;
    const id = String(panelId || "").trim();
    if (!id || !coreApi?.enqueueSendQueue || !coreApi?.injectSendQueueItem) return;
    const rawComposerText = composerRef.current?.getText() || "";
    if (directSubagentRef.current?.hasSelection || detectDirectSubagentCommand(rawComposerText)) {
      await enqueueMessageRef.current?.();
      onError?.("直调 Coding Agent 指令不支持穿插到运行中的主模型对话，已加入待发队列，本轮结束后自动直调执行。");
      return;
    }
    if (
      shouldClearUnadoptedPreviewOnUnlink({
        linked: linkedRecommendationRef.current,
        composerText: rawComposerText,
      })
    ) {
      linkedRecommendationRef.current = null;
      protectedRecommendationDraftRef.current = false;
      setSelectedRecommendation(null);
      setProtectedOfferState(null);
      composerRef.current?.clear?.();
      onError?.("当前有回复正在生成，原受保护推荐已失效，请重新输入或等待本轮结束。");
      return;
    }
    const editorText = rawComposerText.trim();
    if (composerRef.current?.hasPendingRefs?.()) return;
    const editorRefKeys = composerRef.current?.getRefKeys() || [];
    const refsSnapshot = editorRefKeys
      .map((k) => refDataByKeyRef.current.get(k))
      .filter((r) => r && typeof r === "object");
    const queueableRaw = pendingAttachments.filter((a) => a.status === "ready" && a.cosUrl);
    const queueableImages = getReadyAttachmentsForSend(queueableRaw);
    const slashSkillPayload = buildSlashSkillPayload(composerRef.current?.getSkillTarget?.());
    if (!editorText && refsSnapshot.length === 0 && queueableImages.length === 0 && !slashSkillPayload) return;
    if (pendingAttachments.some((a) => a.status === "uploading")) {
      window.alert("附件仍在上传，请稍候再发送");
      return;
    }
    if (pendingAttachments.some((a) => a.status === "error")) {
      window.alert("有附件上传失败，请移除后再发送");
      return;
    }
    const outbound = buildChatOutboundMessage(editorText, queueableImages);
    const queuedText = extractQueueText(outbound);
    const queuedAttachments = extractQueueAttachments(outbound);
    const optimisticMeta = {
      flops_refs: refsSnapshot,
      ...(slashSkillPayload ? { slash_skill: slashSkillPayload } : {}),
      flops_attachments: queueableImages
        .filter((a) => a && a.url)
        .map((a) => ({ url: a.url, filename: a.filename || a.name, mime_type: a.mime_type || a.mimeType })),
    };
    const tempId = crypto.randomUUID();
    // 穿插会触发 AI 新回复：无条件贴底跟随（同 send_queue_trigger 续发的贴底修复）
    forceSnapOnceRef.current = true;
    if (queuedText || refsSnapshot.length > 0 || extractInjectionAttachments(outbound, optimisticMeta).length > 0) {
      setLiveInjections((p) => [
        ...p,
        {
          id: tempId,
          client_msg_id: tempId,
          content: outbound,
          text: queuedText,
          metadata: optimisticMeta,
          refs: refsSnapshot,
          attachments: queuedAttachments,
          pending: true,
        },
      ]);
    }
    beginAtomicComposerClearForSend(queueableRaw.map((a) => a.id));
    composerRef.current?.clear?.();
    refDataByKeyRef.current = new Map();
    removePendingAttachmentsByIds(queueableRaw.map((a) => a.id));
    finishAtomicComposerClearForSend();
    try {
      const data = await coreApi.enqueueSendQueue({
        conversation_id: id,
        client_msg_id: tempId,
        message: outbound,
        ...(refsSnapshot.length > 0 ? { flops_refs: refsSnapshot } : {}),
        ...(slashSkillPayload ? { slash_skill: slashSkillPayload } : {}),
      });
      const newId = data?.id || tempId;
      if (slashSkillPayload) {
        void recordSlashRecentUsage({
          slashSkill: slashSkillPayload,
          coreApi,
          apiBase: session?.server_base_url || "",
          getAuthHeaders,
          scope: session?.server_base_url || "",
        });
      }
      setLiveInjections((p) => p.map((it) => (it.id === tempId ? { ...it, id: newId, client_msg_id: newId } : it)));
      try {
        await coreApi.injectSendQueueItem({ conversationId: id, itemId: newId });
        setLiveInjections((p) => p.map((it) => (it.id === tempId || it.id === newId ? { ...it, id: newId, client_msg_id: newId, pending: false } : it)));
      } catch {
        // 穿插失败（如 run 恰好结束 → 409）：条目仍安全留在待发队列 → 撤乐观钉、落回待发队列 UI，
        // 交由续发/兜底发出，不丢消息。
        setLiveInjections((p) => p.filter((it) => it.id !== tempId && it.id !== newId));
        setSendQueue((q) => [
          ...q.filter((it) => it.id !== newId),
          {
            id: newId,
            content: outbound,
            text: queuedText,
            metadata: optimisticMeta,
            refs: refsSnapshot,
            attachments: queuedAttachments,
          },
        ]);
        await fetchSendQueue(id);
      }
    } catch (e) {
      setLiveInjections((p) => p.filter((it) => it.id !== tempId));
      setSendQueue((q) => [
        ...q.filter((it) => it.id !== tempId),
        {
          id: tempId,
          content: outbound,
          text: queuedText,
          metadata: optimisticMeta,
          refs: refsSnapshot,
          attachments: queuedAttachments,
          pending: false,
          local_pending: true,
        },
      ]);
      onError?.(e?.message || String(e));
    }
  }, [coreApi, panelId, onError, pendingAttachments, removePendingAttachmentsByIds, fetchSendQueue]);
  /** composer 键盘处理：区分 streaming 期间的 Enter 与 Mod+Enter（默认 Enter 立即穿插 / Command 或 Control+Enter 加入待发，可偏好反转）；其余按键交回 composer。 */
  const handleComposerKeyDown = useCallback(
    (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        const linked = linkedRecommendationRef.current;
        if (isEditableRecommendationPreview({ linked, composerText: composerRef.current?.getText() })) {
          linkedRecommendationRef.current = null;
          protectedRecommendationDraftRef.current = false;
          setSelectedRecommendation(null);
          composerRef.current.clear();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const curCont = draftContinuationRef.current;
        if (curCont.status === "loading") {
          resetDraftContinuation();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const reverted = revertDraftContinuationPreview(curCont);
        if (reverted) {
          draftContinuationRef.current = reverted.nextState;
          setDraftContinuation(reverted.nextState);
          applyContinuationDocumentSafe(reverted.document);
          composerRef.current?.focus();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (e.key === "Tab" && !e.defaultPrevented && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey &&
          !e.nativeEvent?.isComposing && !loading) {
        const dsState = directSubagentRef.current;
        const directSubagentTabActive = Boolean(
          dsState?.hasSelection ||
          dsState?.menuOpen ||
          (dsState?.stage && dsState.stage !== "none"),
        );
        const composer = composerRef.current;
        const canCyclePreview = Boolean(
          composer &&
          (composer.isEmpty() || isEditableRecommendationPreview({
            linked: linkedRecommendationRef.current,
            composerText: composer.getText(),
          })),
        );
        if (!directSubagentTabActive && ordinaryOptions?.length && canCyclePreview) {
          const currentIndex = selectedOption === null ? -1 : ordinaryOptions.indexOf(selectedOption);
          if (currentIndex === ordinaryOptions.length - 1) {
            linkedRecommendationRef.current = null;
            protectedRecommendationDraftRef.current = false;
            setSelectedRecommendation(null);
            composer.clear();
            composer.focus();
            e.preventDefault();
            return;
          }
          const next = ordinaryOptions[currentIndex + 1];
          if (next && applyReplyRecommendation(next, false)) {
            e.preventDefault();
            return;
          }
        }
        if (
          composer &&
          !composer.isEmpty() &&
          composer.getText().trim().length > 0 &&
          !canCyclePreview &&
          !directSubagentTabActive &&
          continuationEligible &&
          composerAccessRef.current.act &&
          !agentSwitchBusyRef.current &&
          composer.isCaretAtEnd?.()
        ) {
          const curCont = draftContinuationRef.current;
          const curSig = composerDraftSignatureRef.current;
          if (
            curCont.status === "ready" &&
            curCont.visible &&
            (curCont.activeIndex !== null || curCont.baseSignature === curSig)
          ) {
            const cycled = cycleDraftContinuation(curCont);
            if (cycled) {
              draftContinuationRef.current = cycled.nextState;
              setDraftContinuation(cycled.nextState);
              applyContinuationDocumentSafe(cycled.document);
              composer.focus();
              recommendationsScrollRef.current?.expand?.(Date.now());
              setRecommendationsScrollHidden(false);
              e.preventDefault();
              return;
            }
          }
          if (curCont.status === "loading" && curCont.baseSignature === curSig) {
            e.preventDefault();
            return;
          }
          if (typeof coreApi?.replyContinuation === "function") {
            e.preventDefault();
            void requestDraftContinuation();
            return;
          }
        }
      }
      if (loading && String(panelId || "").trim()) {
        const resolved = resolveMidGenerationEnterAction(e, { mode: midGenerationSendMode });
        if (!resolved) return;
        e.preventDefault(); // composer 见 defaultPrevented 即跳过普通 Enter → onSend 路径
        if (resolved.action === "consume") return;
        if (resolved.action === "interject") void enqueueAndInject();
        else void enqueueMessage();
      }
    },
    [
      loading,
      panelId,
      midGenerationSendMode,
      enqueueAndInject,
      enqueueMessage,
      ordinaryOptions,
      selectedOption,
      applyReplyRecommendation,
      continuationEligible,
      coreApi,
      resetDraftContinuation,
      applyContinuationDocumentSafe,
      requestDraftContinuation,
    ],
  );
  // Clients only notify the server consumer; queue ownership never moves to a UI.
  const claimSendQueueHead = useCallback(
    async (cid) => {
      const id = String(cid || panelId || "").trim();
      if (!composerAccessRef.current.act || id !== panelIdRef.current || !coreApi?.enqueueSendQueue) return null;
      try {
        await coreApi.enqueueSendQueue({ conversation_id: id, drain_only: true });
      } catch {
        // A failed wakeup cannot remove the durable message.
      }
      return null;
    },
    [coreApi, panelId],
  );
  useEffect(() => {
    if (composerCanAct && !loading && sendQueue.length > 0) void claimSendQueueHead(panelId);
  }, [composerCanAct, loading, sendQueue.length, panelId, claimSendQueueHead]);
  // 打开对话 / 流式起止时同步待发队列（消费由服务端在回合收尾做，这里拉最新态）
  useEffect(() => {
    if (String(panelId || "").trim()) fetchSendQueue(panelId);
    else setSendQueue([]);
    if (!loading) setLiveInjections([]); // 流结束清掉乐观穿插（持久化版已在 messages 里）
  }, [panelId, loading, fetchSendQueue]);
  // 卸载时清掉「复制反馈」定时器，避免 setState-after-unmount
  useEffect(() => () => {
    if (copiedQueueTimerRef.current) clearTimeout(copiedQueueTimerRef.current);
  }, []);
  // 持久化的穿插用户消息（user_injection block）到达 messages 后，移除对应的乐观钉，避免重复
  useEffect(() => {
    setLiveInjections((prev) => {
      if (prev.length === 0) return prev;
      return reconcileInjections(prev, injectionBlocks(messages));
    });
  }, [messages]);

  const realtimeComposerRef = useRef(realtimeComposer);
  realtimeComposerRef.current = realtimeComposer;
  const handleSlideLockRealtimeForPanel = useCallback(() => {
    realtimeComposerRef.current?.onSlideLockRealtimeCall?.(panelId || "");
  }, [panelId]);
  const realtimeCallLiveHere = Boolean(
    realtimeComposer?.isCallLive &&
    panelId &&
    String(realtimeComposer.boundConversationId || "") === String(panelId),
  );
  const realtimeCallMutedHere = Boolean(realtimeCallLiveHere && realtimeComposer?.muted);

  const handleSendMessageRef = useRef(handleSendMessage);
  handleSendMessageRef.current = handleSendMessage;
  /** composer 的 onSubmit/onStop 传这两个恒定身份的派发器，而不是 handleSendMessage/handleStopCurrentRun
   *  本身——后两者是普通函数声明，每次渲染都是新引用，会让 DesktopChatComposerPill 的 React.memo 判等
   *  失效：流式合帧后的每一帧仍会被判定为"props 变了"而重渲染 composer，光标/选区随之被打断。派发器身份
   *  永不变（useCallback 空依赖），内部始终转发到 ref 里最新的实现，不会读到过期闭包。 */
  const stableSendForComposer = useCallback((...args) => handleSendMessageRef.current?.(...args), []);
  const handleStopCurrentRunRef = useRef(handleStopCurrentRun);
  handleStopCurrentRunRef.current = handleStopCurrentRun;
  const stableStopForComposer = useCallback((...args) => handleStopCurrentRunRef.current?.(...args), []);

  // 手机远程麦克风的「发送」：本面板激活时把发送入口注册给全局 remote mic store，手机端点发送
  // 时经 SSE event=send 打到这里。与上面的 setActiveComposer 同一套「谁激活谁接管」的语义 ——
  // 连接由哪个对话发起无关，文字落在哪个窗就发哪个窗。
  // identity 恒稳（读 ref 取最新实现），注册后不会因本面板重渲染反复换绑。
  const remoteMicSend = useCallback(() => {
    // 空内容 / 附件在传 / agent 在跑时入待发队列等门槛都在 handleSendMessage 内部，这里直接转交
    void handleSendMessageRef.current?.(undefined);
  }, []);
  useEffect(() => {
    if (!isActive) return undefined;
    setActiveSender(remoteMicSend);
    return () => clearActiveSender(remoteMicSend);
  }, [isActive, remoteMicSend, setActiveSender, clearActiveSender]);
  // 兜底续发：非挂起的干净收尾 done 报 send_queue_pending>0（本 run 收尾窗口里又入队、未被服务端
  // 自动续发的条目）时，待 loading 落定后认领队首、用 override 起一条新 run 发出；其余条目由新 run 的
  // 回合边界 _try_continue_with_send_queue 依序续发。取消/挂起/报错路径不置位（队列保持）。
  useEffect(() => {
    if (!composerCanAct || loading) return;
    if (!pendingAutoFireQueueRef.current) return; // done 中没置位则不动作
    pendingAutoFireQueueRef.current = false;
    const cid = String(panelId || "").trim();
    if (!cid) return;
    let alive = true;
    (async () => {
      if (autoFiringQueueRef.current) return; // 防重入并发
      autoFiringQueueRef.current = true;
      try {
        const head = await claimSendQueueHead(cid); // 原子认领队首（GET → DELETE）
        if (
          alive &&
          String(panelId || "").trim() === cid &&
          head &&
          (head.text ||
            (Array.isArray(head.content) && head.content.length > 0) ||
            (Array.isArray(head.refs) && head.refs.length > 0))
        ) {
          // 用 override 起新 run 发出（不读 composer、不清用户新输入）
          await handleSendMessageRef.current?.(undefined, {
            overrideContent: head.content,
            overrideText: head.text || "",
            overrideRefs: head.refs,
            ...(Object.prototype.hasOwnProperty.call(head, "speed_preference")
              ? { speedPreference: head.speed_preference }
              : {}),
          });
        }
      } finally {
        autoFiringQueueRef.current = false;
      }
    })();
    return () => {
      alive = false;
    };
  }, [composerCanAct, loading, claimSendQueueHead, panelId]);

  const handleRegenerateRef = useRef(handleRegenerate);
  handleRegenerateRef.current = handleRegenerate;
  const requestRegenerate = useCallback((target, editedMessage) => {
    if (!target || typeof target !== 'object') return;
    void handleRegenerateRef.current?.(createRegenerateRequest({
      convId: panelId,
      ...target,
      editedPayload: editedMessage,
      userCountBefore: messageWindowMeta?.userCountBefore || 0, thinkingStrength, speedPreference,
    }));
  }, [panelId, messageWindowMeta?.userCountBefore, thinkingStrength, speedPreference]);
  const requestReprocess = useCallback((messageId) => {
    const mid = typeof messageId === 'string' ? messageId.trim() : '';
    if (mid) requestRegenerate({ reprocessMessageId: mid });
  }, [requestRegenerate]);

  const handleContinueAgentRef = useRef(handleContinueAgent);
  handleContinueAgentRef.current = handleContinueAgent;
  /** 继续生成（接最后一条 assistant 续写）：稳定引用，供 VirtualMessageList 的尾部按钮调用 */
  const requestContinueAgent = useCallback(() => {
    void handleContinueAgentRef.current?.();
  }, []);

  const handleSafetyDecisionRef = useRef(handleSafetyDecision);
  handleSafetyDecisionRef.current = handleSafetyDecision;
  const requestSafetyDecision = useCallback((payload) => {
    void handleSafetyDecisionRef.current?.(payload);
  }, []);

  const handleAuthorizationDecisionRef = useRef(handleAuthorizationDecision);
  handleAuthorizationDecisionRef.current = handleAuthorizationDecision;
  const requestAuthorizationDecision = useCallback((payload) => {
    void handleAuthorizationDecisionRef.current?.(payload);
  }, []);

  const fetchFlowDocItemName = useCallback(
    async (docId, convId) => {
      const api = coreApi;
      if (!api || typeof api.flowdocTreeItem !== "function") return null;
      const cid = String(convId ?? panelId ?? "").trim();
      try {
        const data = await api.flowdocTreeItem({
          doc_id: docId,
          conversation_id: cid,
        });
        if (!data || !data.success || data.name == null) return null;
        const n = String(data.name).trim();
        return n || null;
      } catch {
        return null;
      }
    },
    [coreApi, panelId],
  );

  // 左侧工作区共同的会话前置：desktop 无同源后端，pane 内容都需要 token + 绝对 server base。
  // disableLeftPane（项目页对话卡）下恒 false：卡本身已经是别人的 companion，再在卡里套一层
  // Coplanner/Cowriter 分栏既没有几何空间，也会出现「项目图里再套一个同项目图」。
  const hasPaneSession =
    !disableLeftPane &&
    String(session?.access_token || "").trim().length > 0 &&
    String(session?.server_base_url || "").trim().length > 0;

  const cowriterVisible =
    !workspaceMinimized && !auxCollabLocallyCollapsed.cowriter && chatLayoutMode === "cowriter" &&
    cowriterOpenDocIds.length > 0 &&
    !conversationDeleted &&
    hasPaneSession;

  // Coplanner/Cocoder 目前为占位：mode 命中即可见（不像 cowriter 需要打开文档才铺开）
  const coplannerVisible =
    !workspaceMinimized && !auxCollabLocallyCollapsed.coplanner && chatLayoutMode === "coplanner" && !conversationDeleted && hasPaneSession;
  // cocoder 不再空占位：必须有真实根目录才可见（进入时先弹添加弹窗，加了根才显示分栏）。
  const cocoderVisible =
    !workspaceMinimized && !auxCollabLocallyCollapsed.cocoder && chatLayoutMode === "cocoder" && !conversationDeleted && hasPaneSession && cocoderRoots.length > 0;
  // cobrowser：mode 命中且已完成顶层 bootLoading 才挂载（boot 骨架期不提前露出原生 WebContentsView）。
  const cobrowserVisible =
    !bootLoading && !workspaceMinimized && !cobrowserLocallyCollapsed && chatLayoutMode === "cobrowser" && !conversationDeleted && hasPaneSession;

  // 多态互斥：任一 mode 命中即左侧分栏可见（几何数学对各态通用，仅内容组件不同）
  // Keep the folded editor mounted to preserve its in-memory content and viewport.
  const retainedWorkspace = workspaceMinimized && hasPaneSession && !conversationDeleted
    && activeLeftPaneModes.includes(currentWorkspacePresentation?.retainedMode)
    ? currentWorkspacePresentation.retainedMode : null;
  const leftPaneVisible = cowriterVisible || coplannerVisible || cocoderVisible || cobrowserVisible;
  const preferredWorkspaceMode = activeLeftPaneModes.includes(foldedWorkspaceMode) ? foldedWorkspaceMode : chatLayoutMode;
  const workspaceRestoreMode = activeLeftPaneModes.includes(preferredWorkspaceMode)
    ? preferredWorkspaceMode : activeLeftPaneModes[0];

  useEffect(() => {
    if (!isActive || disableLeftPane || (!leftPaneVisible && !workspaceMinimized)) return undefined;
    const onWorkspaceFoldKey = (event) => {
      if (event.defaultPrevented || event.repeat) return;
      const action = parseMacWorkspaceFoldKey(event);
      if (!action || hasVisibleAriaModal() || chatBodyRef.current?.closest("[inert]")) return;
      if (action === "minimize" && leftPaneVisible) minimizeWorkspace();
      else if (action === "restore" && workspaceMinimized && hasPaneSession && !conversationDeleted && workspaceRestoreMode) {
        switchLeftPaneMode(workspaceRestoreMode);
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onWorkspaceFoldKey, true);
    return () => window.removeEventListener("keydown", onWorkspaceFoldKey, true);
  }, [isActive, disableLeftPane, leftPaneVisible, workspaceMinimized, minimizeWorkspace,
    hasPaneSession, conversationDeleted, workspaceRestoreMode, switchLeftPaneMode]);

  const effectiveCowriterDocKind =
    cowriterDocKind ||
    (cowriterVisible && cowriterActiveDocId
      ? String(readCowriterDocItemSnapshot(cowriterActiveDocId)?.type || "")
      : "");

  // 双语阅读放宽：仅在真实 cowriter 的 paper 文档区生效（切到非 paper 时即便标记残留也不放宽）
  const cowriterPaneWideActive = cowriterVisible && cowriterDocWide && effectiveCowriterDocKind === "paper";

  // 列表 meta / 上层已同步的 cowriter_layout（覆盖 cowriter / coplanner / cocoder / cobrowser）：
  // mount（含 Cmd+R 刷新重挂载）即知道当前会话的协作模式、宽度桶与是否需要外置侧栏——无需等
  // getConversation（含逐条解密）返回。未知或空布局返回 null，不凭空猜分栏。
  const bootLayoutHint = useMemo(
    () =>
      resolveBootWorkspaceHint(initialCowriterLayout, {
        readDocType: (docId) => readCowriterDocItemSnapshot(docId)?.type || "",
      }),
    [initialCowriterLayout],
  );
  const bootPaneSkeletonVisible =
    !workspaceMinimized &&
    bootLoading &&
    Boolean(bootLayoutHint) &&
    !conversationDeleted &&
    !leftPaneVisible &&
    !disableLeftPane &&
    hasPaneSession;
  // 仅支持外置目录侧栏的协作模式（cowriter / coplanner / cocoder）在 boot 骨架期允许铺 wide-tree；
  // cobrowser 恒无外置目录列，故 bootDocSkeletonVisible 对 cobrowser 为 false。
  const bootDocSkeletonVisible = bootPaneSkeletonVisible && Boolean(bootLayoutHint?.supportsWideTree);
  // boot 协作外层骨架与真实左栏共用同一套布局数学（文档区宽/正文宽/wide-tree 判定/外置目录 padding），
  // 这样骨架阶段就按实时测量算出真实分栏尺寸（含侧栏可见性），水合成真实协作面板时尺寸不跳。
  const leftPaneLayoutActive = leftPaneVisible || bootPaneSkeletonVisible || cocoderVisible;

  // 左区宽度方案（三档、各自独立存储）：浏览器/项目(coplanner)=extra wide(cowriterXwidePaneWidth，不限宽 cap，默认最宽)；
  // Base(flowbase) 文档=宽版(同 flowbase cap + cowriterFlowbasePaneWidth)；代码=窄版(同普通文档 cap + cowriterPaneWidth)；
  // 文档=沿用当前文档类型 cowriterDocKind。
  // 取代散落的 cowriterDocKind==="flowbase" 判定：flowbase 共享宽版，document/cocoder 共享窄版，coplanner/cobrowser 共享 xwide。
  // 论文双语阅读(paper wide)并入宽版：与 flowbase 共用同一套独立持久化宽度 + 可拖拽 + 宽度上限，
  // 从而与其完全一致（不再走已删除的双语专属 cap / 强制铺满路径）。xwide 不参与折算：浏览器/coplanner 恒 xwide。
  // cocoder：文件 tab=窄版；git tab（activeFileKey 是 git: key → cocoderActiveGitTab 真）并入宽版，
  // 与 cowriter Base(flowbase) 文档同口径——git graph 需要更宽的横向空间。
  const leftPaneWidthBucketVal = leftPaneWidthBucket({
    chatLayoutMode,
    cowriterDocKind: effectiveCowriterDocKind,
    cowriterDocWide,
    cocoderActiveGitTab: effectiveCocoderActiveGitTab,
    cocoderActiveLensTab: effectiveCocoderActiveLensTab,
  });
  const leftPaneWidthKind = bootPaneSkeletonVisible
    ? bootLayoutHint?.widthBucket || bootLayoutHint?.docKind || ""
    : leftPaneWidthBucketVal || (cocoderVisible ? "" : effectiveCowriterDocKind);

  const effectiveTreeLayoutMode = bootPaneSkeletonVisible
    ? bootLayoutHint?.mode || chatLayoutMode
    : chatLayoutMode;
  const cowriterExternalTreeWidth = resolveExternalTreeWidthPx({
    savedWidthPx: savedCowriterExternalTreeWidth,
    chatLayoutMode: effectiveTreeLayoutMode,
  });
  cowriterExternalTreeWidthRef.current = cowriterExternalTreeWidth;

  // 侧栏 aria 标签（wide-tree 下头部渲染的是切换器而非标题文本，标题仅存活于 aria）
  const leftPaneSidebarAriaLabel = coplannerVisible
    ? "项目目录"
    : cocoderVisible
      ? "代码目录"
      : "外置文档目录";


  useLayoutEffect(() => {
    const main = chatBodyMainRef.current;
    const content = chatContentRef.current;
    const row = statusCapsuleTarget?.parentElement?.parentElement;
    if (!isActive || !main || !content || !row) return undefined;

    const alignCapsuleRow = () => {
      const column = main.getBoundingClientRect();
      const messages = content.getBoundingClientRect();
      if (!column.width || !messages.width) return;
      row.style.setProperty("--status-content-left", `${messages.left - column.left}px`);
      row.style.setProperty("--status-content-right", `${column.right - messages.right}px`);
      row.style.setProperty("--status-viewport-cutoff", `${Math.max(0, column.right - document.documentElement.clientWidth)}px`);
    };

    alignCapsuleRow();
    const observer = new ResizeObserver(alignCapsuleRow);
    observer.observe(main);
    observer.observe(content);
    window.addEventListener("resize", alignCapsuleRow);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", alignCapsuleRow);
    };
  }, [isActive, leftPaneLayoutActive, panelId, statusCapsuleTarget]);

  const cowriterPaneEffectiveWidthPx = useMemo(() => {
    if (!leftPaneLayoutActive) return cowriterPaneWidth;
    // 抽屉无关全宽：文档分栏的显示宽度与「存储宽度的钳制口径」一致，开合抽屉时不视觉跳动。
    // 双语阅读(paper wide)已在 leftPaneWidthKind 折算为 "flowbase"，故与 flowbase/coplanner 共用
    // 同一条「独立持久化宽度 + min(userW, 行宽兜底) 可拖拽」路径，宽度上限亦随之对齐。
    // 浏览器走 "xwide"：同样的路径，但读自己那份 cowriterXwidePaneWidth。
    const userW =
      leftPaneWidthKind === "xwide"
        ? cowriterXwidePaneWidth
        : leftPaneWidthKind === "flowbase"
          ? cowriterFlowbasePaneWidth
          : cowriterPaneWidth;
    return effectiveCowriterPaneWidthPx(userW, cowriterFullRowWidthPx, cowriterChromeTextPreset, leftPaneWidthKind);
  }, [
    leftPaneLayoutActive,
    leftPaneWidthKind,
    cowriterPaneWidth,
    cowriterFlowbasePaneWidth,
    cowriterXwidePaneWidth,
    cowriterFullRowWidthPx,
    cowriterChromeTextPreset,
  ]);

  const effectiveCowriterChatContentMaxPx = useMemo(() => {
    if (!leftPaneLayoutActive) {
      return clampCowriterChatContentMaxWidthPx(
        cowriterChatContentUserPx,
        0,
        COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
      );
    }
    return clampCowriterChatContentMaxWidthPx(
      cowriterChatContentUserPx,
      chatBodyMainWidthPx,
      COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
      COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
    );
  }, [leftPaneLayoutActive, cowriterChatContentUserPx, chatBodyMainWidthPx]);

  /** 与 FlopsWeb Chat.jsx 一致：窄窗下正文已占满列宽时隐藏右侧拖拽条，避免 handle 的 left+gap 溢出触发横向滚动；拖拽中仍显示 */
  const cowriterChatColumnResizeHandleEligible = useMemo(() => {
    if (!leftPaneVisible || chatBodyMainWidthPx <= 0) return false;
    const cap = maxCowriterChatContentWidthForMainPx(
      chatBodyMainWidthPx,
      COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
      COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
    );
    return effectiveCowriterChatContentMaxPx < cap;
  }, [leftPaneVisible, chatBodyMainWidthPx, effectiveCowriterChatContentMaxPx]);

  const showCowriterChatColumnResizeHandle =
    leftPaneVisible &&
    (cowriterChatContentResizing || cowriterChatColumnResizeHandleEligible);

  const cowriterChatMainLayoutOuterPx = useMemo(
    () =>
      cowriterChatMainOuterWidthPx(
        clampCowriterChatContentMaxWidthPx(
          cowriterChatContentUserPx,
          0,
          COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
        ),
        COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
        COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
      ),
    [cowriterChatContentUserPx],
  );

  const transportPubkeyCacheRef = useRef({ base: "", pem: "" });
  const getCurrentConversationKConvWire = useCallback(async () => {
    const cid = String(panelId || "").trim();
    const srv = String(session?.server_base_url || "").trim().replace(/\/+$/, "");
    if (!cid || !srv) return null;
    const getKConv =
      coreApi?.getConversationKConv ||
      (typeof window !== "undefined" ? window.flopsCore?.getConversationKConv : null);
    if (typeof getKConv !== "function") return null;
    let keyBytes = null;
    try {
      const kconvRes = await getKConv({ conversation_id: cid });
      const b64 = kconvRes?.k_conv_b64;
      if (!b64 || (kconvRes?.conversation_id && String(kconvRes.conversation_id) !== cid)) return null;
      let pem =
        transportPubkeyCacheRef.current.base === srv ? transportPubkeyCacheRef.current.pem : "";
      if (!pem) {
        const res = await fetch(`${srv}/api/transport/pubkey`, {
          headers: getAuthHeaders(),
          cache: "no-store",
        });
        if (!res.ok) return null;
        const data = await res.json();
        pem = String(data?.pubkey_pem || "").trim();
        if (!pem) return null;
        transportPubkeyCacheRef.current = { base: srv, pem };
      }
      keyBytes = base64ToBytes(b64);
      return wrapKConvForWire(keyBytes, pem);
    } catch {
      return null;
    } finally {
      keyBytes?.fill(0);
    }
  }, [panelId, session?.server_base_url, coreApi, getAuthHeaders]);

  const [globalTtsSpeechRate, setGlobalTtsSpeechRate] = useState(0);
  const [convTtsSpeechRateOverride, setConvTtsSpeechRateOverride] = useState(null);
  const effectiveTtsSpeechRate = useMemo(
    () => resolveEffectiveSpeechRate(convTtsSpeechRateOverride, globalTtsSpeechRate),
    [convTtsSpeechRateOverride, globalTtsSpeechRate],
  );

  // 拉取对话级与账号级默认朗读语速（对话级覆盖全局默认）
  useEffect(() => {
    if (!session?.server_base_url || !session?.access_token) return undefined;
    let cancelled = false;
    const cid = String(panelId || "").trim();
    if (cid) {
      void fetchConversationTtsSpeechRate(cid, { session })
        .then((res) => {
          if (cancelled || !res) return;
          setConvTtsSpeechRateOverride(res.conversationSpeechRate);
          setGlobalTtsSpeechRate(res.globalSpeechRate);
        })
        .catch(() => {
          void fetchTtsVoicesState({ session, coreApi })
            .then((st) => {
              if (!cancelled && isTtsSpeechRate(st?.speechRate)) {
                setGlobalTtsSpeechRate(st.speechRate);
              }
            })
            .catch(() => {});
        });
    } else {
      void fetchTtsVoicesState({ session, coreApi })
        .then((st) => {
          if (!cancelled && isTtsSpeechRate(st?.speechRate)) {
            setGlobalTtsSpeechRate(st.speechRate);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [panelId, session, coreApi]);

  // 按 conversationId 注册各对话生效语速：仅同步自身或空闲态，绝不覆盖正在后台续播的其他对话语速
  useEffect(() => {
    if (!panelId) return;
    messageAudioController.setTargetSpeechRate(effectiveTtsSpeechRate, { conversationId: panelId });
    globalVoiceAudio.setConversationSpeechRate(panelId, effectiveTtsSpeechRate);
  }, [panelId, effectiveTtsSpeechRate]);

  const handleSetConversationSpeechRate = useCallback(
    async (nextRate) => {
      if (!isTtsSpeechRate(nextRate)) return;
      setConvTtsSpeechRateOverride(nextRate);
      messageAudioController.setTargetSpeechRate(nextRate, { conversationId: panelId });
      globalVoiceAudio.setConversationSpeechRate(panelId, nextRate);
      const cid = String(panelId || "").trim();
      if (!cid || !session) return;
      try {
        await saveConversationTtsSpeechRate(cid, nextRate, { session });
      } catch (e) {
        console.warn("[desktop tts speech rate] persist failed:", e?.message || e);
      }
    },
    [panelId, session],
  );

  const ttsPlaybackContextValue = useMemo(() => {
    const srv = String(session?.server_base_url || "").trim().replace(/\/+$/, "");
    return {
      conversationId: panelId || "",
      synthesizeMessage: async ({ conversationId: cid, msgId, runId, force = false }) => {
        if (!srv) throw new Error("服务端地址不可用");
        const targetCid = String(cid || panelId || "").trim();
        const body = {
          conversation_id: targetCid,
          ...(msgId ? { msg_id: String(msgId) } : {}),
          ...(runId ? { run_id: String(runId) } : {}),
          ...(force ? { force: true } : {}),
        };
        const isEnc = Boolean(
          targetCid && (await coreApi?.getConversationMeta?.(targetCid))?.conversation?.encrypted,
        );
        if (isEnc) {
          const wire = await getCurrentConversationKConvWire();
          if (!wire) throw new Error("加密对话尚未解锁，请解锁后再朗读");
          body.k_conv_wire = wire;
        }
        const resp = await fetch(`${srv}/api/tts/messages/synthesize`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
          body: JSON.stringify(body),
        });
        if (!resp.ok) {
          let detail = `语音合成失败（HTTP ${resp.status}）`;
          try {
            const errJson = await resp.json();
            if (errJson?.detail) detail = String(errJson.detail);
          } catch { /* ignore */ }
          throw new Error(detail);
        }
        return resp.json();
      },
      synthesizeMessageStream: async ({ conversationId: cid, msgId, runId, force = false, signal }) => {
        if (!srv) throw new Error("服务端地址不可用");
        const targetCid = String(cid || panelId || "").trim();
        const body = {
          conversation_id: targetCid,
          ...(msgId ? { msg_id: String(msgId) } : {}),
          ...(runId ? { run_id: String(runId) } : {}),
          ...(force ? { force: true } : {}),
        };
        const isEnc = Boolean(
          targetCid && (await coreApi?.getConversationMeta?.(targetCid))?.conversation?.encrypted,
        );
        if (isEnc) {
          const wire = await getCurrentConversationKConvWire();
          if (!wire) throw new Error("加密对话尚未解锁，请解锁后再朗读");
          body.k_conv_wire = wire;
        }
        const resp = await fetch(`${srv}/api/tts/messages/synthesize/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
          body: JSON.stringify(body),
          signal,
        });
        if (!resp.ok) {
          let detail = `语音合成失败（HTTP ${resp.status}）`;
          try {
            const errJson = await resp.json();
            if (errJson?.detail) detail = String(errJson.detail);
          } catch { /* ignore */ }
          throw new Error(detail);
        }
        return resp;
      },
      synthesizeSelection: async ({ conversationId: cid, text }) => {
        if (!srv) throw new Error("服务端地址不可用");
        const targetCid = String(cid || panelId || "").trim();
        const resp = await fetch(`${srv}/api/tts/selection/synthesize`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
          body: JSON.stringify({
            text: String(text || ""),
            ...(targetCid ? { conversation_id: targetCid } : {}),
          }),
        });
        if (!resp.ok) {
          let detail = `选区朗读失败（HTTP ${resp.status}）`;
          try {
            const errJson = await resp.json();
            if (errJson?.detail) detail = String(errJson.detail);
          } catch { /* ignore */ }
          throw new Error(detail);
        }
        return resp.json();
      },
      synthesizeSelectionStream: async ({ conversationId: cid, text, signal }) => {
        if (!srv) throw new Error("服务端地址不可用");
        const targetCid = String(cid || panelId || "").trim();
        const resp = await fetch(`${srv}/api/tts/selection/synthesize/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
          body: JSON.stringify({
            text: String(text || ""),
            ...(targetCid ? { conversation_id: targetCid } : {}),
          }),
          signal,
        });
        if (!resp.ok) {
          let detail = `选区朗读失败（HTTP ${resp.status}）`;
          try {
            const errJson = await resp.json();
            if (errJson?.detail) detail = String(errJson.detail);
          } catch { /* ignore */ }
          throw new Error(detail);
        }
        return resp;
      },
      fetchBlob: async (url) => {
        if (!srv) throw new Error("服务端地址不可用");
        const resp = await fetch(`${srv}/api/tts/blob?url=${encodeURIComponent(url)}`, {
          headers: getAuthHeaders(),
        });
        if (!resp.ok) throw new Error(`音频代理拉取失败（HTTP ${resp.status}）`);
        return new Uint8Array(await resp.arrayBuffer());
      },
      onAudioCached: ({ msgId, runId, audio }) => {
        if (!audio || !Array.isArray(audio.segments) || audio.segments.length === 0) return;
        setMessages((prev) =>
          prev.map((m) => {
            if (!m || m.role !== "assistant") return m;
            const matchById = msgId && String(m._msg_id ?? "") === String(msgId);
            const matchByRun = runId && String(m.run_id ?? "") === String(runId);
            return matchById || matchByRun
              ? { ...m, metadata: { ...(m.metadata || {}), audio } }
              : m;
          }),
        );
      },
      onQuoteSelection: (refPayload) => {
        if (refPayload) insertRefIntoComposer(refPayload);
      },
      effectiveSpeechRate: effectiveTtsSpeechRate,
      conversationSpeechRate: convTtsSpeechRateOverride,
      globalSpeechRate: globalTtsSpeechRate,
      onSetConversationSpeechRate: handleSetConversationSpeechRate,
    };
  }, [
    panelId,
    session?.server_base_url,
    coreApi,
    getAuthHeaders,
    getCurrentConversationKConvWire,
    insertRefIntoComposer,
    effectiveTtsSpeechRate,
    convTtsSpeechRateOverride,
    globalTtsSpeechRate,
    handleSetConversationSpeechRate,
  ]);

  const cowriterExternalTreeManager = useMemo(() => {
    if (!cowriterVisible) return null;
    return new DocTreeManager({
      getAuthHeaders,
      getConversationId: () => String(panelId || "").trim(),
      getKConvWire: getCurrentConversationKConvWire,
      treeScope: "session",
      baseUrl: cowriterFlowdocTxBase,
    });
  }, [cowriterVisible, getAuthHeaders, panelId, getCurrentConversationKConvWire, cowriterFlowdocTxBase]);

  /** 跟踪当前活跃 Cowriter 文档类型（document/paper/flowbase），用于决定 pane 宽度方案（与 FlopsWeb 一致） */
  useEffect(() => {
    if (!cowriterActiveDocId || !cowriterExternalTreeManager) {
      setCowriterDocKind("");
      return undefined;
    }
    let cancelled = false;
    // getItem 异步（回后端/缓存）；同步取 .type 恒 undefined → docKind 恒 ''，flowbase 宽度方案永不生效。
    (async () => {
      try {
        const item = await cowriterExternalTreeManager.getItem(cowriterActiveDocId);
        if (cancelled) return;
        const t = String(item?.type || "");
        setCowriterDocKind((prev) => (prev === t ? prev : t));
      } catch {
        if (!cancelled) setCowriterDocKind("");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cowriterActiveDocId, cowriterExternalTreeManager]);

  /**
   * 外置目录列阈值：严格按真实物理 CSS 占宽判定（不含任何虚拟预留）。
   * - DOC_SHELL_MARGIN_H = 28（外置目录左缘 --chat-doc-composer-inline 16px，与顶栏全局侧栏按钮对齐 + 文档↔对话间距 12px）
   * - TREE_OCCUPY_W = 目录宽 + 1px margin-right（wide-tree 下文档壳 margin-left 为 0）
   * - CHAT_MAIN_MAX_W = cowriterChatMainLayoutOuterPx（用户聊天正文宽 + 左右 10px inline pad + 9px 滚动条槽）
   */
  const cowriterWideTreeActive = useMemo(() => {
    // 三态泛化：cowriter 为文档树，coplanner/cocoder 为目录侧栏；宽度几何对三者通用，
    // 只要任一支持外置侧栏的左区可见（或对应 boot 外层骨架）且行宽足够，就铺开侧栏列。
    // cobrowser 例外：浏览器不需要外置目录侧栏，且自带模式切换器，永不铺 wide-tree 列（含 boot 骨架期）。
    if (cobrowserVisible) return false;
    if (!(leftPaneVisible || bootDocSkeletonVisible)) return false;
    if (cowriterExternalTreeResizing && cowriterWideTreeDragLockRef.current !== null) {
      return cowriterWideTreeDragLockRef.current;
    }
    const rowW = cowriterFullRowWidthPx;
    const CHAT_MAIN_MAX_W = cowriterChatMainLayoutOuterPx;
    const DOC_SHELL_MARGIN_H = 28;
    const TREE_OCCUPY_W = cowriterExternalTreeWidth + 1;
    const totalNeeded =
      TREE_OCCUPY_W + cowriterPaneEffectiveWidthPx + DOC_SHELL_MARGIN_H + CHAT_MAIN_MAX_W;
    return rowW >= totalNeeded;
  }, [cobrowserVisible, leftPaneVisible, bootDocSkeletonVisible, cowriterExternalTreeResizing, cowriterPaneEffectiveWidthPx, cowriterFullRowWidthPx, cowriterExternalTreeWidth, cowriterChatMainLayoutOuterPx]);
  cowriterWideTreeActiveRef.current = cowriterWideTreeActive;

  /**
   * 窄屏浮层目录「固定为三栏」：不新增独立布局模式，只复用现有拖拽下限与 cowriterWideTreeActive 判定，
   * 仅限普通宽度文档/代码桶（leftPaneWidthBucket === ""）。点击后一次性按比例调整三栏正常宽度并落库，
   * 让现有外置目录列自然展开，后续拖拽/缩放/收起均沿用既有逻辑。
   */
  const normalWidthThreeColFitEligible =
    !cowriterWideTreeActive &&
    !bootPaneSkeletonVisible &&
    !cobrowserVisible &&
    (cowriterVisible || cocoderVisible) &&
    isNormalWidthThreeColFitEligible({
      chatLayoutMode,
      leftPaneWidthBucket: leftPaneWidthBucketVal,
    });

  const normalWidthThreeColFit = useMemo(() => {
    if (!normalWidthThreeColFitEligible) return null;
    return computeNormalThreeColFit({
      rowWidthPx: cowriterFullRowWidthPx,
      currentTreePx: cowriterExternalTreeWidth,
      currentPanePx: cowriterPaneWidth,
      currentChatContentPx: cowriterChatContentUserPx,
      maxPanePx: maxCowriterPaneWidthForRow(cowriterFullRowWidthPx, cowriterChromeTextPreset, ""),
      inlinePadPx: COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
      scrollbarGutterPx: COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
    });
  }, [
    normalWidthThreeColFitEligible,
    cowriterFullRowWidthPx,
    cowriterExternalTreeWidth,
    cowriterPaneWidth,
    cowriterChatContentUserPx,
    cowriterChromeTextPreset,
  ]);

  const applyNormalThreeColFit = useCallback(() => {
    if (!normalWidthThreeColFit?.canFit) return;
    const { treeWidth, paneWidth, chatContentMaxPx } = normalWidthThreeColFit;
    savedCowriterExternalTreeWidthRef.current = treeWidth;
    cowriterExternalTreeWidthRef.current = treeWidth;
    setSavedCowriterExternalTreeWidth(treeWidth);
    try {
      lsSet(LS_KEYS.cowriterExternalTreeWidth, treeWidth);
    } catch {
      /* ignore */
    }
    cowriterPanePinnedRef.current = true;
    cowriterPaneWidthRef.current = paneWidth;
    setCowriterPaneWidth(paneWidth);
    persistCowriterDocPaneWidthPx(paneWidth);
    cowriterChatContentUserPxRef.current = chatContentMaxPx;
    setCowriterChatContentUserPx(chatContentMaxPx);
    persistCowriterChatContentMaxWidthPx(chatContentMaxPx);
  }, [normalWidthThreeColFit]);

  const treeDrawerPinAction = useMemo(() => {
    if (!normalWidthThreeColFitEligible) return null;
    const canFit = Boolean(normalWidthThreeColFit?.canFit);
    const minRowW = normalWidthThreeColFit?.minRowWidth || 858;
    return (
      <button
        type="button"
        className={`cowriter-flowdoc-tree-panel-pin${canFit ? "" : " cowriter-flowdoc-tree-panel-pin--disabled"}`}
        onClick={canFit ? applyNormalThreeColFit : undefined}
        disabled={!canFit}
        aria-label={canFit ? "固定目录为三栏" : "当前窗口过窄，无法固定为三栏"}
        title={canFit ? "调整宽度以固定三栏并排" : `当前窗口过窄（需至少 ${minRowW}px），无法三栏并排`}
        data-testid="tree-drawer-pin-btn"
      >
        <Pin size={14} strokeWidth={2} aria-hidden />
      </button>
    );
  }, [normalWidthThreeColFitEligible, normalWidthThreeColFit?.canFit, normalWidthThreeColFit?.minRowWidth, applyNormalThreeColFit]);

  /**
   * 左区顶栏那一格模式切换器的形态（LeftPaneLeadControls switcher）：
   *   · 超宽桶（xwide = 浏览器 / 项目）任何时候 → 分段胶囊（全 icon）
   *   · 屏幕较窄导致外置目录侧栏隐藏（cowriterWideTreeActive 假）时 → 四模态统一分段胶囊（全 icon），
   *     与左上角侧栏 header 的 SidebarModeSwitcher 共用同一组按 activeLeftPaneModes 筛选的 tabs
   * 目录列铺开时顶栏这一格本就不渲染（hideModeSwitcher / hideInlineTreeUI），胶囊在目录列 header
   * 上（带文字那版，原样不变）。浏览器永不铺目录列（见 cowriterWideTreeActive 的 cobrowser 例外），
   * 所以它恒走胶囊。
   */
  const leftPaneLeadSwitcher =
    leftPaneWidthKind === "xwide" || !cowriterWideTreeActive
      ? "capsule"
      : "menu";

  // 两列/三列作为一个整体按真实可见外缘（左目录/文档左缘 ↔ 对话正文/输入框右缘）在可用行宽内居中；
  // 紧窗/临界无余量时归 0，左缘保持 --chat-doc-composer-inline (16px，与顶栏全局侧栏按钮 / CoBrowser 对齐)，
  // 右缘保持 19px（10px inline pad + 9px 滚动条槽），不贴边、不裁剪、不产生虚算留白。
  const cowriterGroupPaddingLeft = useMemo(() => {
    if (!leftPaneLayoutActive) return 0;
    return computeCowriterGroupPaddingLeftPx({
      layoutRowWidthPx: cowriterLayoutRowWidthPx,
      wideTreeActive: cowriterWideTreeActive,
      treeWidthPx: cowriterExternalTreeWidth,
      paneWidthPx: cowriterPaneEffectiveWidthPx,
      chatMainOuterWidthPx: cowriterChatMainLayoutOuterPx,
      chatMinRightOuterPx: COWRITER_DESKTOP_CHAT_INLINE_PAD_PX + COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
    });
  }, [
    leftPaneLayoutActive,
    cowriterLayoutRowWidthPx,
    cowriterWideTreeActive,
    cowriterExternalTreeWidth,
    cowriterPaneEffectiveWidthPx,
    cowriterChatMainLayoutOuterPx,
  ]);
  cowriterGroupPaddingLeftRef.current = cowriterGroupPaddingLeft;

  /**
   * 宽屏等比拉宽建议胶囊：仅多区工作区可见（含 CoWriter / CoCoder / CoPlanner / CoBrowser；纯对话不造列），
   * 当真实可见内容外缘占当前可见窗口行宽严格小于 60% 且仍有合法等比放大空间时，
   * 在对话区域右上外侧与后台 agent 状态胶囊同一行同高悬挂一次性按钮。
   */
  const workspaceProportionalExpand = useMemo(() => {
    if (!leftPaneVisible || bootPaneSkeletonVisible || workspaceMinimized || conversationDeleted) {
      return null;
    }
    const rowW = cowriterLayoutRowWidthPx;
    if (rowW <= 0) return null;
    const clampedUserChatPx = clampCowriterChatContentMaxWidthPx(
      cowriterChatContentUserPx,
      0,
      COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
    );
    const jsPaneCap = maxCowriterPaneWidthForRow(
      cowriterFullRowWidthPx,
      cowriterChromeTextPreset,
      leftPaneWidthKind,
    );
    // 普通文档 small 预设 CSS 为 min(70vw, 820px)，低于 JS 的 0.72×innerWidth，一并纳入上限避免越过 CSS 实宽。
    const cssSmallVwCap =
      leftPaneWidthKind !== "flowbase" &&
      leftPaneWidthKind !== "xwide" &&
      cowriterChromeTextPreset === "small" &&
      cowriterFullRowWidthPx > 0
        ? Math.floor(cowriterFullRowWidthPx * 0.7)
        : Infinity;
    const maxPanePx = Math.min(jsPaneCap, cssSmallVwCap);
    return computeWorkspaceProportionalExpand({
      layoutRowWidthPx: rowW,
      wideTreeActive: cowriterWideTreeActive,
      currentTreePx: cowriterExternalTreeWidth,
      currentPanePx: cowriterPaneEffectiveWidthPx,
      currentChatContentPx: clampedUserChatPx,
      maxTreePx: COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX,
      maxPanePx,
      maxChatContentPx: COWRITER_CHAT_CONTENT_HARD_MAX_PX,
      chatInlinePadPx: COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
      chatScrollbarGutterPx: COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX,
    });
  }, [
    leftPaneVisible,
    bootPaneSkeletonVisible,
    workspaceMinimized,
    conversationDeleted,
    cowriterLayoutRowWidthPx,
    cowriterFullRowWidthPx,
    cowriterWideTreeActive,
    cowriterExternalTreeWidth,
    cowriterPaneEffectiveWidthPx,
    cowriterChatContentUserPx,
    cowriterChromeTextPreset,
    leftPaneWidthKind,
  ]);

  const applyWorkspaceProportionalExpand = useCallback(() => {
    if (!workspaceProportionalExpand?.canExpand) return;
    const { treeWidth, paneWidth, chatContentMaxPx } = workspaceProportionalExpand;
    if (cowriterWideTreeActive && treeWidth > 0) {
      savedCowriterExternalTreeWidthRef.current = treeWidth;
      cowriterExternalTreeWidthRef.current = treeWidth;
      setSavedCowriterExternalTreeWidth(treeWidth);
      try {
        lsSet(LS_KEYS.cowriterExternalTreeWidth, treeWidth);
      } catch {
        /* ignore */
      }
    }
    if (leftPaneWidthKind === "xwide") {
      cowriterXwidePaneWidthRef.current = paneWidth;
      setCowriterXwidePaneWidth(paneWidth);
      persistCowriterXwidePaneWidthPx(paneWidth);
    } else if (leftPaneWidthKind === "flowbase") {
      cowriterFlowbasePaneWidthRef.current = paneWidth;
      setCowriterFlowbasePaneWidth(paneWidth);
      persistCowriterFlowbasePaneWidthPx(paneWidth);
    } else {
      cowriterPanePinnedRef.current = true;
      cowriterPaneWidthRef.current = paneWidth;
      setCowriterPaneWidth(paneWidth);
      persistCowriterDocPaneWidthPx(paneWidth);
    }
    cowriterChatContentUserPxRef.current = chatContentMaxPx;
    setCowriterChatContentUserPx(chatContentMaxPx);
    persistCowriterChatContentMaxWidthPx(chatContentMaxPx);
  }, [workspaceProportionalExpand, cowriterWideTreeActive, leftPaneWidthKind]);

  const showWorkspaceProportionalExpand = Boolean(workspaceProportionalExpand?.canExpand);

  useLayoutEffect(() => {
    if (!onActivePanelCowriterChange || !isActive) return;
    // 顶栏左内边距对任一左侧工作区（含首屏 boot 外层骨架）都适用，刷新时不跳动
    onActivePanelCowriterChange(leftPaneLayoutActive);
  }, [isActive, leftPaneLayoutActive, onActivePanelCowriterChange]);

  /* ====================== B1 welcome chrome ====================== */

  /** 渲染欢迎装饰的条件：父层声明 isWelcomeChrome，并且本面板还在"未发"状态（无 panelId、无内部 assigned cid、无消息、不在 loading） */
  const showWelcomeChrome =
    isWelcomeChrome &&
    !String(panelId || "").trim() &&
    !assignedCidRef.current &&
    messages.length === 0 &&
    !loading;

  // Full chat-area webpage tab drop surface (not limited to composer input box):
  // placed AFTER `leftPaneLayoutActive` and `showWelcomeChrome` declarations to avoid TDZ
  // ReferenceErrors when React synchronously evaluates hook dependency arrays during render.
  // Visual feedback during chat-area hover is rendered as a compact cursor-following webpage
  // tab chip by the floating preview window (zero special chat drop-hint banner/overlay).
  const chatSurfaceOwnerRef = useRef({});
  const handleDropTabRefRef = useRef(handleDropTabRef);
  handleDropTabRefRef.current = handleDropTabRef;

  const isChatDropSurfaceLiveNow = useCallback(() => {
    const hostEl = chatBodyMainRef.current;
    const rect = serializeClientRect(hostEl);
    return Boolean(
      isActiveRef.current &&
      surfaceVisibleRef.current &&
      !conversationDeletedForShowDocRef.current &&
      composerAccessRef.current?.act &&
      rect &&
      !isChatSurfaceDomBlocked(hostEl),
    );
  }, []);

  useEffect(() => {
    const cid = String(panelId || "").trim();
    if (!cid || showWelcomeChrome || conversationDeleted) return undefined;
    return registerChatDropSurface(cid, {
      isActive: isChatDropSurfaceLiveNow,
      commitRefDrop: (refDesc, clientPoint) => {
        if (!isChatDropSurfaceLiveNow()) return false;
        if (composerRef.current?.commitPointerTabDrop) {
          return Boolean(composerRef.current.commitPointerTabDrop(refDesc, clientPoint));
        }
        handleDropTabRefRef.current?.(refDesc);
        return true;
      },
    });
  }, [panelId, showWelcomeChrome, conversationDeleted, isChatDropSurfaceLiveNow]);

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    const owner = chatSurfaceOwnerRef.current;
    const cid = String(panelId || "").trim();
    const eligibleSurface = Boolean(isActive && surfaceVisible && cid && !showWelcomeChrome && !conversationDeleted);
    if (!auxApi || !eligibleSurface) {
      publishMainChatDropSurface(auxApi, owner, null);
      composerRef.current?.clearPointerTabDropCaret?.();
      return undefined;
    }

    const pushBounds = () => {
      const hostEl = chatBodyMainRef.current;
      const docVisible = typeof document === "undefined" || document.visibilityState === "visible";
      const domBlocked = isChatSurfaceDomBlocked(hostEl);
      const rect = serializeClientRect(hostEl);
      if (!rect || !docVisible || domBlocked) {
        publishMainChatDropSurface(auxApi, owner, null);
        composerRef.current?.clearPointerTabDropCaret?.();
        return;
      }
      publishMainChatDropSurface(auxApi, owner, {
        conversationId: cid,
        canAcceptRef: Boolean(composerAccessRef.current?.act),
        docVisible,
        rect,
      });
    };

    pushBounds();
    const rafId = requestAnimationFrame(pushBounds);
    const el = chatBodyMainRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(pushBounds) : null;
    if (ro && el) ro.observe(el);
    const unobserveModals = observeChatDropBlockingOverlays(el, pushBounds);
    window.addEventListener("resize", pushBounds);
    document.addEventListener("visibilitychange", pushBounds);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      unobserveModals?.();
      window.removeEventListener("resize", pushBounds);
      document.removeEventListener("visibilitychange", pushBounds);
      publishMainChatDropSurface(auxApi, owner, null);
    };
  }, [coreApi, isActive, surfaceVisible, panelId, showWelcomeChrome, conversationDeleted, composerCanAct, leftPaneLayoutActive]);

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onPtrDragFeedback !== "function") return undefined;
    const cid = String(panelId || "").trim();
    return auxApi.onPtrDragFeedback((payload) => {
      const matchesHere = Boolean(
        cid &&
        isChatDropSurfaceLiveNow() &&
        payload &&
        payload.active &&
        payload.phase === "chat-ref" &&
        payload.targetConversationId === cid,
      );
      if (!matchesHere) {
        composerRef.current?.clearPointerTabDropCaret?.();
        return;
      }
      const cp = payload.clientPoint;
      if (cp) {
        composerRef.current?.updatePointerTabDropCaret?.(cp.x, cp.y);
      } else {
        composerRef.current?.clearPointerTabDropCaret?.();
      }
    });
  }, [coreApi, panelId, isChatDropSurfaceLiveNow]);

  const welcomeAgentCount = Array.isArray(welcomeAgentPickerOptions) ? welcomeAgentPickerOptions.length : 0;

  auxRefInsertCallbacksRef.current = {
    insertCocoderSelectionRef,
    handlePickSelectionAsChatRef,
    insertFlowtaskTaskRef,
  };

  /* ── Auxiliary Workspace Windows (CoCoder / FlowDoc / FlowTask) display-layer filtering,
   *    live-state handoff, drag-out, reclaim, and aux-close synchronization ── */
  const [auxWindowList, setAuxWindowList] = useState([]);
  const [auxCollabNotice, setAuxCollabNotice] = useState("");
  const [cocoderReclaimRecovery, setCocoderReclaimRecovery] = useState(null);
  const [cocoderTabAuxMenu, setCocoderTabAuxMenu] = useState(null);
  const auxCollabNoticeTimerRef = useRef(null);
  const [cocoderHandoffNonce, setCocoderHandoffNonce] = useState(0);
  const cocoderPaneShellRef = useRef(null);
  const cowriterPaneShellRef = useRef(null);
  const coplannerPaneShellRef = useRef(null);
  const auxHtml5DragRef = useRef({ dragId: "", promise: null, kind: "", itemId: "" });

  const clearAuxCollabNotice = useCallback(() => {
    if (auxCollabNoticeTimerRef.current) {
      clearTimeout(auxCollabNoticeTimerRef.current);
      auxCollabNoticeTimerRef.current = null;
    }
    setAuxCollabNotice("");
  }, []);
  const showAuxCollabNotice = useCallback((msg) => {
    const text = String(msg || "").trim();
    if (!text) return;
    setAuxCollabNotice(text);
    if (auxCollabNoticeTimerRef.current) clearTimeout(auxCollabNoticeTimerRef.current);
    auxCollabNoticeTimerRef.current = setTimeout(() => {
      auxCollabNoticeTimerRef.current = null;
      setAuxCollabNotice("");
    }, 3600);
  }, []);
  useEffect(() => () => {
    if (auxCollabNoticeTimerRef.current) clearTimeout(auxCollabNoticeTimerRef.current);
  }, []);
  useEffect(() => {
    clearAuxCollabNotice();
  }, [chatLayoutMode, panelId, clearAuxCollabNotice]);

  const closeCocoderFileRef = useRef(closeCocoderFile);
  closeCocoderFileRef.current = closeCocoderFile;
  const removeCowriterDocRef = useRef(removeCowriterDoc);
  removeCowriterDocRef.current = removeCowriterDoc;
  const closeCoplannerProjectRef = useRef(closeCoplannerProject);
  closeCoplannerProjectRef.current = closeCoplannerProject;
  const selectCocoderFileRef = useRef(selectCocoderFile);
  selectCocoderFileRef.current = selectCocoderFile;
  const onSelectCowriterDocTabRef = useRef(onSelectCowriterDocTab);
  onSelectCowriterDocTabRef.current = onSelectCowriterDocTab;
  const openCoplannerProjectRef = useRef(openCoplannerProject);
  openCoplannerProjectRef.current = openCoplannerProject;

  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi) return undefined;
    let alive = true;
    const cid = String(panelId || "").trim();
    let prevOwnedPlacementKeys = null;
    const applySnap = (snap) => {
      if (!alive || !snap || typeof snap !== "object") return;
      if (snap.placements && typeof snap.placements === "object") {
        setAuxPlacements(snap.placements);
        if (cid) {
          const nextOwned = new Set(
            Object.entries(snap.placements)
              .filter(([, p]) => p && String(p.ownerConversationId || "") === cid)
              .map(([k]) => k),
          );
          if (prevOwnedPlacementKeys !== null) {
            let addedDetach = false;
            for (const k of nextOwned) {
              if (!prevOwnedPlacementKeys.has(k)) {
                addedDetach = true;
                break;
              }
            }
            if (addedDetach) clearAuxCollabNotice();
          }
          prevOwnedPlacementKeys = nextOwned;
        }
      }
      if (Array.isArray(snap.auxWindows)) {
        setAuxWindowList(snap.auxWindows);
      }
      if (snap.reclaimHandoffByKey && typeof snap.reclaimHandoffByKey === "object") {
        for (const [k, handoff] of Object.entries(snap.reclaimHandoffByKey)) {
          stashMainReclaimHandoff(k, handoff);
          if (handoff?.kind === "cowriter" && handoff.docId && cid && k.startsWith(`cowriter:${cid}::`)) {
            applyCowriterDocHandoffBeforeMount(handoff.docId, cid, handoff);
          }
        }
      }
      if (cid && Array.isArray(snap.reclaimedItems) && snap.reclaimedItems.length > 0) {
        const mine = snap.reclaimedItems.filter((it) => it && String(it.ownerConversationId) === cid);
        const prefKey = String(snap.preferredActiveItemByConv?.[cid] || snap.preferredActiveItemKey || "").trim();
        const preferredInConv = prefKey ? mine.find((it) => it.itemKey === prefKey) : null;
        // M1: Pick ONE deterministic activation target per conversation so partial multi-modality
        // reclaim (when the original active tab was blocked in aux) never thrashes `chatLayoutMode`.
        const activationTarget = preferredInConv || mine[0] || null;
        const shouldActivateItem = (it) =>
          snap.activateInMain !== false && Boolean(activationTarget && activationTarget.itemKey === it.itemKey);
        for (const it of mine) {
          if (it.kind === "cocoder") {
            auxCollabLocallyCollapsedRef.current = { ...auxCollabLocallyCollapsedRef.current, cocoder: false };
            setAuxCollabLocallyCollapsed((prev) => (prev.cocoder ? { ...prev, cocoder: false } : prev));
            setCocoderHandoffNonce((n) => n + 1);
            if (shouldActivateItem(it)) {
              setChatLayoutMode("cocoder");
              selectCocoderFileRef.current?.(it.itemId);
            }
          } else if (it.kind === "cowriter") {
            auxCollabLocallyCollapsedRef.current = { ...auxCollabLocallyCollapsedRef.current, cowriter: false };
            setAuxCollabLocallyCollapsed((prev) => (prev.cowriter ? { ...prev, cowriter: false } : prev));
            if (shouldActivateItem(it)) {
              setChatLayoutMode("cowriter");
              onSelectCowriterDocTabRef.current?.(it.itemId);
            }
          } else if (it.kind === "coplanner") {
            auxCollabLocallyCollapsedRef.current = { ...auxCollabLocallyCollapsedRef.current, coplanner: false };
            setAuxCollabLocallyCollapsed((prev) => (prev.coplanner ? { ...prev, coplanner: false } : prev));
            const h = consumeMainReclaimHandoff(it.itemKey);
            if (shouldActivateItem(it)) {
              setChatLayoutMode("coplanner");
              openCoplannerProjectRef.current?.(it.itemId);
              if (h?.selectedTaskId) {
                coplannerFocusTaskSeqRef.current += 1;
                setCoplannerFocusTask({
                  requestId: coplannerFocusTaskSeqRef.current,
                  taskId: String(h.selectedTaskId),
                  projectId: String(it.itemId),
                });
              }
            }
          }
        }
      }
      if (cid && Array.isArray(snap.openedSubdocs) && snap.openedSubdocs.length > 0) {
        const subMine = snap.openedSubdocs.filter((sd) => sd && String(sd.ownerConversationId) === cid && sd.docId);
        if (subMine.length > 0) {
          const prevIds = Array.isArray(cowriterOpenDocIdsRef.current) ? cowriterOpenDocIdsRef.current : [];
          const next = [...prevIds];
          let changed = false;
          for (const sd of subMine) {
            const id = String(sd.docId);
            if (!next.includes(id)) {
              next.push(id);
              changed = true;
            }
          }
          if (changed) {
            setCowriterOpenDocIds(next);
            // Persist opened subdocuments to server cowriter_layout so restart restore retains them!
            const serverIds = next.filter((id) => !String(id).startsWith("draft:") && !String(id).startsWith("cowriter-create-draft:"));
            const activeSub = String(subMine[subMine.length - 1].docId || "");
            if (serverIds.length > 0) {
              void patchLayoutTracked({
                conversation_id: cid,
                layout_mode: "cowriter",
                doc_ids: serverIds,
                active_doc_id: serverIds.includes(activeSub) ? activeSub : serverIds[serverIds.length - 1],
              });
            }
          }
        }
      }
      if (cid && Array.isArray(snap.closedAuxItems) && snap.closedAuxItems.length > 0) {
        const closedMine = snap.closedAuxItems.filter((it) => it && String(it.ownerConversationId) === cid);
        for (const it of closedMine) {
          if (it.kind === "cocoder" && it.itemId) closeCocoderFileRef.current?.(it.itemId);
          else if (it.kind === "cowriter" && it.itemId) removeCowriterDocRef.current?.(it.itemId);
          else if (it.kind === "coplanner" && it.itemId) closeCoplannerProjectRef.current?.(it.itemId);
        }
      }
    };
    if (typeof auxApi.getState === "function") {
      void Promise.resolve(auxApi.getState())
        .then((res) => {
          if (res?.ok && res.state) applySnap(res.state);
        })
        .catch(() => {});
    }
    const offGlobal = typeof auxApi.onGlobalState === "function" ? auxApi.onGlobalState(applySnap) : null;
    const offDrag =
      typeof auxApi.onDragState === "function"
        ? auxApi.onDragState((payload) => {
            if (!alive || !payload?.active || !payload?.drag) return;
            const d = payload.drag;
            if (
              cid &&
              String(d.ownerConversationId || "") === cid &&
              d.sourceWindowId === "main" &&
              d.canLosslessTransfer !== false
            ) {
              clearAuxCollabNotice();
            }
          })
        : null;
    return () => {
      alive = false;
      offGlobal?.();
      offDrag?.();
    };
  }, [coreApi, panelId, clearAuxCollabNotice]);

  const visibleCowriterOpenDocIds = useMemo(
    () =>
      filterMainVisibleItemsByKind({
        items: cowriterOpenDocIds,
        kind: "cowriter",
        getItemId: (id) => String(id || ""),
        placements: auxPlacements,
        ownerConversationId: panelId,
      }).visible,
    [cowriterOpenDocIds, auxPlacements, panelId],
  );
  const effectiveCowriterActiveDocId = useMemo(() => {
    if (cowriterActiveDocId && visibleCowriterOpenDocIds.includes(cowriterActiveDocId)) {
      return cowriterActiveDocId;
    }
    return visibleCowriterOpenDocIds[0] || null;
  }, [cowriterActiveDocId, visibleCowriterOpenDocIds]);

  const visibleCoplannerOpenProjectIds = useMemo(
    () =>
      filterMainVisibleItemsByKind({
        items: coplannerOpenProjectIds,
        kind: "coplanner",
        getItemId: (id) => String(id || ""),
        placements: auxPlacements,
        ownerConversationId: panelId,
      }).visible,
    [coplannerOpenProjectIds, auxPlacements, panelId],
  );
  const effectiveCoplannerActiveProjectId = useMemo(() => {
    if (coplannerActiveProjectId && visibleCoplannerOpenProjectIds.includes(coplannerActiveProjectId)) {
      return coplannerActiveProjectId;
    }
    return visibleCoplannerOpenProjectIds[0] || null;
  }, [coplannerActiveProjectId, visibleCoplannerOpenProjectIds]);

  // Local display-layer collapse when the last main-visible tab of Cowriter / CoPlanner / CoCoder
  // moves into an auxiliary window (matches CoBrowser's local collapse: NEVER writes server layout).
  const cowriterAllHostedInAux = cowriterOpenDocIds.length > 0 && visibleCowriterOpenDocIds.length === 0;
  const coplannerAllHostedInAux = coplannerOpenProjectIds.length > 0 && visibleCoplannerOpenProjectIds.length === 0;
  const cocoderAllHostedInAux =
    cocoderOpenFiles.length > 0 &&
    visibleCocoderOpenFiles.length === 0 &&
    cocoderTerminals.length === 0;
  const hasAuxHostedCocoderFiles = cocoderOpenFiles.length > visibleCocoderOpenFiles.length;
  useEffect(() => {
    setCocoderHasAuxHosted(hasAuxHostedCocoderFiles);
  }, [hasAuxHostedCocoderFiles]);

  useEffect(() => {
    const prev = auxCollabLocallyCollapsedRef.current;
    const next = {
      cowriter: cowriterAllHostedInAux,
      coplanner: coplannerAllHostedInAux,
      cocoder: cocoderAllHostedInAux,
    };
    if (prev.cowriter === next.cowriter && prev.coplanner === next.coplanner && prev.cocoder === next.cocoder) {
      return;
    }
    auxCollabLocallyCollapsedRef.current = next;
    setAuxCollabLocallyCollapsed(next);
    const curMode = chatLayoutModeRef.current;
    if (
      (curMode === "cowriter" && next.cowriter) ||
      (curMode === "coplanner" && next.coplanner) ||
      (curMode === "cocoder" && next.cocoder)
    ) {
      setChatLayoutMode(pickFallbackLayoutMode(curMode));
    }
  }, [cowriterAllHostedInAux, coplannerAllHostedInAux, cocoderAllHostedInAux, pickFallbackLayoutMode]);

  // Sync account-global executor device online/offline status to main process ONLY after
  // cocoderDevices has loaded and polling is active. Derived strictly from the full
  // `/api/local_executor/devices` list (NEVER from conversation-local `cocoderOfflineDeviceIds`),
  // so another conversation can NEVER overwrite an offline device as online, and devices that
  // disappear from the server list remain treated as offline.
  const lastDeviceStatusSyncSigRef = useRef("");
  const deviceStatusAccountKey = `${String(session?.user_id || session?.userId || "").trim()}@${String(session?.server_base_url || session?.serverBaseUrl || "").trim().replace(/\/+$/, "").toLowerCase()}`;
  useEffect(() => {
    lastDeviceStatusSyncSigRef.current = "";
  }, [deviceStatusAccountKey]);
  useEffect(() => {
    if (!cocoderDevicesLoaded || !cocoderDevicesPollActive || !coreApi?.auxWorkspace?.setConversationTitles) return;
    const snapshot = buildCocoderDeviceStatusSnapshot({
      cocoderDevices,
      devicesLoaded: true,
    });
    if (!snapshot.loaded || !snapshot.sig || snapshot.sig === lastDeviceStatusSyncSigRef.current) return;
    lastDeviceStatusSyncSigRef.current = snapshot.sig;
    void coreApi.auxWorkspace
      .setConversationTitles({ __sessionMeta__: { cocoderDeviceStatus: snapshot } })
      .catch(() => {});
  }, [cocoderDevicesLoaded, cocoderDevicesPollActive, cocoderDevices, coreApi]);

  // Consume any stashed FlowDoc reclaim handoffs that arrived while this conversation panel was
  // unmounted or in background (never expires dirty/unsynced queues!).
  useEffect(() => {
    if (!panelId || visibleCowriterOpenDocIds.length === 0) return;
    for (const docId of visibleCowriterOpenDocIds) {
      const key = makeAuxItemKey("cowriter", docId, panelId);
      const handoff = consumeMainReclaimHandoff(key);
      if (handoff && handoff.kind === "cowriter") {
        applyCowriterDocHandoffBeforeMount(docId, panelId, handoff);
      }
    }
  }, [panelId, visibleCowriterOpenDocIds]);

  // Eagerly record clean CoCoder baselines for all mounted file views (active + background keep-alive)
  // so cross-window handoff can reliably detect concurrent remote modifications!
  useEffect(() => {
    const el = cocoderPaneShellRef.current;
    if (!el || !cocoderVisible) return undefined;
    const capture = () => {
      snapshotCleanCocoderBaselinesInContainer(el, visibleCocoderOpenFiles, cocoderDeviceLabels);
    };
    capture();
    const t = setTimeout(capture, 350);
    el.addEventListener("beforeinput", capture, true);
    el.addEventListener("keydown", capture, true);
    return () => {
      clearTimeout(t);
      el.removeEventListener("beforeinput", capture, true);
      el.removeEventListener("keydown", capture, true);
    };
  }, [cocoderVisible, visibleCocoderOpenFiles, cocoderDeviceLabels]);

  // Apply stashed unsaved CoCoder handoff (buffer/cursor/scroll) when a reclaimed file becomes active in main.
  useEffect(() => {
    if (!cocoderVisible || !effectiveCocoderActiveFileKey || !panelId) return undefined;
    const itemKey = makeAuxItemKey("cocoder", effectiveCocoderActiveFileKey, panelId);
    const handoff = consumeMainReclaimHandoff(itemKey);
    if (!handoff || !cocoderPaneShellRef.current) return undefined;
    return applyCocoderDomHandoff(cocoderPaneShellRef.current, handoff, {
      maxWaitMs: 12000,
      onApplied: () => {
        setCocoderReclaimRecovery(null);
      },
      onConflict: ({ reason, draftText, handoff: h }) => {
        setCocoderSafeMode(true);
        setCocoderReclaimRecovery({ type: "conflict", reason, draftText, handoff: h, fileKey: effectiveCocoderActiveFileKey });
        showAuxCollabNotice("收回代码文件时检测到远端并发修改，已开启保护模式并保留草稿，未覆盖远端。");
      },
      onTimeoutOrError: ({ reason, handoff: h }) => {
        setCocoderSafeMode(true);
        setCocoderReclaimRecovery({
          type: "load_failed",
          reason,
          draftText: typeof h?.content === "string" ? h.content : "",
          handoff: h,
          fileKey: effectiveCocoderActiveFileKey,
        });
        showAuxCollabNotice("收回代码文件加载超时或失败，未保存草稿已保留在内存保护中。");
      },
    });
  }, [cocoderVisible, effectiveCocoderActiveFileKey, panelId, cocoderHandoffNonce, showAuxCollabNotice]);

  const cobrowserVisibleRef = useRef(cobrowserVisible);
  cobrowserVisibleRef.current = cobrowserVisible;
  // Publish active non-cobrowser left-pane tab strip bounds so dragging back from aux windows docks cleanly!
  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.updateDropSurfaces !== "function") return undefined;
    const activeShell =
      isActive && surfaceVisible
        ? cocoderVisible
          ? cocoderPaneShellRef.current
          : cowriterVisible
            ? cowriterPaneShellRef.current
            : coplannerVisible
              ? coplannerPaneShellRef.current
              : null
        : null;
    if (!activeShell) return undefined;
    const syncStrip = () => {
      const bar = activeShell.querySelector(".cowriter-doc-floating-bar");
      const rect = serializeClientRect(bar);
      if (rect) void auxApi.updateDropSurfaces({ tabStripRect: rect }).catch(() => {});
    };
    syncStrip();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncStrip) : null;
    ro?.observe(activeShell);
    window.addEventListener("resize", syncStrip);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncStrip);
      if (!cobrowserVisibleRef.current) {
        void auxApi.updateDropSurfaces({ tabStripRect: null }).catch(() => {});
      }
    };
  }, [coreApi, isActive, surfaceVisible, cocoderVisible, cowriterVisible, coplannerVisible]);

  const detachCowriterDocToAux = useCallback(
    async (docId, opts = {}) => {
      const auxApi = coreApi?.auxWorkspace;
      const cid = String(panelId || "").trim();
      if (!auxApi?.detachItem || !cid || !docId) return;
      const extracted = extractCowriterDocHandoff(docId, cid, cowriterPaneShellRef.current, {
        docKind: opts.docKind || "",
        title: opts.title || "",
        isActiveDoc: opts.isActiveDoc !== false,
      });
      if (!extracted.ok) {
        showAuxCollabNotice(extracted.userMessage || "当前文档暂时无法移到独立窗口");
        return;
      }
      const res = await auxApi.detachItem({
        kind: "cowriter",
        itemId: String(docId),
        ownerConversationId: cid,
        title: opts.title || "",
        meta: { docKind: opts.docKind || "" },
        handoffState: extracted.handoff,
        targetAuxWindowId: opts.targetAuxWindowId || "",
      });
      if (res && !res.ok) {
        showAuxCollabNotice(res.userMessage || "移出文档到独立窗口失败");
      } else if (res?.ok) {
        clearAuxCollabNotice();
      }
    },
    [coreApi, panelId, showAuxCollabNotice, clearAuxCollabNotice],
  );

  const buildCowriterAuxDragPayload = useCallback(
    (docId, info = {}) => {
      const cid = String(panelId || "").trim();
      if (!cid || !docId) return null;
      const extracted = info.isDraft
        ? {
            ok: false,
            reason: "cowriter_local_draft_not_ready",
            userMessage: "AI 正在生成中的文档草稿暂不支持移到独立窗口，请等生成完成后再拖出。",
          }
        : extractCowriterDocHandoff(docId, cid, cowriterPaneShellRef.current, {
            docKind: info.docKind || "",
            title: info.title || "",
            isActiveDoc: info.isActiveDoc !== false,
          });
      if (extracted.ok) clearAuxCollabNotice();
      return {
        kind: "cowriter",
        itemId: String(docId),
        ownerConversationId: cid,
        title: info.title || "",
        meta: { docKind: info.docKind || "" },
        handoffState: extracted.ok ? extracted.handoff : null,
        canLosslessTransfer: extracted.ok,
        blockedCode: extracted.ok ? "" : (extracted.reason || ""),
        blockedReason: extracted.ok ? "" : (extracted.userMessage || ""),
      };
    },
    [panelId, clearAuxCollabNotice],
  );

  const handleCowriterAuxDragStart = useCallback(
    (docId, info = {}) => {
      const auxApi = coreApi?.auxWorkspace;
      const cid = String(panelId || "").trim();
      if (!auxApi?.dragStart || !cid || !docId) return;
      const extracted = info.isDraft
        ? {
            ok: false,
            reason: "cowriter_local_draft_not_ready",
            userMessage: "AI 正在生成中的文档草稿暂不支持移到独立窗口，请等生成完成后再拖出。",
          }
        : extractCowriterDocHandoff(docId, cid, cowriterPaneShellRef.current, {
            docKind: info.docKind || "",
            title: info.title || "",
            isActiveDoc: info.isActiveDoc !== false,
          });
      const promise = auxApi
        .dragStart({
          kind: "cowriter",
          itemId: String(docId),
          ownerConversationId: cid,
          title: info.title || "",
          meta: { docKind: info.docKind || "" },
          handoffState: extracted.ok ? extracted.handoff : null,
          canLosslessTransfer: extracted.ok,
          blockedCode: extracted.ok ? "" : (extracted.reason || ""),
          blockedReason: extracted.ok ? "" : (extracted.userMessage || ""),
        })
        .then((r) => {
          if (r?.ok && r.dragSession?.dragId) auxHtml5DragRef.current.dragId = r.dragSession.dragId;
          return r;
        })
        .catch(() => null);
      auxHtml5DragRef.current = { dragId: "", promise, kind: "cowriter", itemId: String(docId) };
    },
    [coreApi, panelId],
  );

  const handleCowriterAuxDragEnd = useCallback(
    (_docId, e) => {
      const auxApi = coreApi?.auxWorkspace;
      const cur = auxHtml5DragRef.current;
      auxHtml5DragRef.current = { dragId: "", promise: null, kind: "", itemId: "" };
      if (!auxApi || !cur.promise) return;
      const dropEffect = String(e?.dataTransfer?.dropEffect || "none").toLowerCase();
      const screenPoint =
        e && Number.isFinite(e.screenX) && Number.isFinite(e.screenY) && (e.screenX !== 0 || e.screenY !== 0)
          ? { x: Math.round(e.screenX), y: Math.round(e.screenY) }
          : null;
      void Promise.resolve(cur.promise).then((res) => {
        const dragId = res?.dragSession?.dragId || cur.dragId || "";
        if (!dragId) return;
        if (dropEffect !== "none") {
          void auxApi.dragCancel?.(dragId, { reason: "accepted-drop" });
          return;
        }
        void auxApi
          .dragComplete?.({ dragId, screenPoint, settledInSource: false, cancelled: false })
          .then((done) => {
            if (done?.blocked && done.userMessage) showAuxCollabNotice(done.userMessage);
          });
      });
    },
    [coreApi, showAuxCollabNotice],
  );

  const detachCoplannerProjectToAux = useCallback(
    async (pid, opts = {}) => {
      const auxApi = coreApi?.auxWorkspace;
      const cid = String(panelId || "").trim();
      if (!auxApi?.detachItem || !cid || !pid) return;
      const extracted = extractFlowtaskHandoff(coplannerPaneShellRef.current, {
        conversationId: cid,
        projectId: String(pid),
        title: opts.title || String(pid),
        isActiveProject: opts.isActiveProject !== false,
      });
      if (!extracted.ok) {
        showAuxCollabNotice(extracted.userMessage || "当前项目可能有正在编辑的内容或未关闭的弹窗，请先确认或关闭后再移到独立窗口。");
        return;
      }
      const res = await auxApi.detachItem({
        kind: "coplanner",
        itemId: String(pid),
        ownerConversationId: cid,
        title: opts.title || String(pid),
        meta: { projectId: String(pid) },
        handoffState: extracted.handoff,
        targetAuxWindowId: opts.targetAuxWindowId || "",
      });
      if (res && !res.ok) {
        showAuxCollabNotice(res.userMessage || "移出项目到辅助窗口失败");
      } else if (res?.ok) {
        clearAuxCollabNotice();
      }
    },
    [coreApi, panelId, showAuxCollabNotice, clearAuxCollabNotice],
  );

  const detachCocoderFileToAux = useCallback(
    async (fileKey, opts = {}) => {
      const auxApi = coreApi?.auxWorkspace;
      const cid = String(panelId || "").trim();
      if (!auxApi?.detachItem || !cid || !fileKey) return;
      const file = cocoderOpenFiles.find((f) => f.key === fileKey);
      if (!file || file.kind !== "file") {
        showAuxCollabNotice("CoCoder 终端/Git/磁盘透镜/性能监控标签暂不支持跨窗迁移，已阻止拖出。");
        return;
      }
      const isOffline = Boolean(cocoderOfflineDeviceIds && cocoderOfflineDeviceIds.has(file.deviceId));
      // Inspect the REAL mounted keep-alive `.cocoder-view` for BOTH active AND background tabs!
      let extracted = extractCocoderDomHandoff(cocoderPaneShellRef.current, {
        safeMode: cocoderSafeMode,
        offline: isOffline,
        file,
        deviceName: cocoderDeviceLabels[file.deviceId] || "",
      });
      if (!extracted.ok) {
        showAuxCollabNotice(extracted.userMessage || "当前代码文件状态暂不支持跨窗迁移");
        return;
      }
      // Prevent safeMode=false unmount double-write race: CocoderFileView auto-flushes on unmount
      // when `!safeMode && dirty`, which would race with aux window's initial read. Wait briefly for
      // save confirmation first; if still dirty, block safely instead of racing!
      if (extracted.dirty && !cocoderSafeMode) {
        const flushCheck = await checkCocoderCloseSafety(cocoderPaneShellRef.current, {
          safeMode: false,
          offline: isOffline,
          file,
          deviceName: cocoderDeviceLabels[file.deviceId] || "",
        });
        if (!flushCheck.ok) {
          showAuxCollabNotice("文件正待自动保存，请等待保存完成或开启保护模式后再移出，以避免双窗并发写盘冲突。");
          return;
        }
        extracted = extractCocoderDomHandoff(cocoderPaneShellRef.current, {
          safeMode: cocoderSafeMode,
          offline: isOffline,
          file,
          deviceName: cocoderDeviceLabels[file.deviceId] || "",
        });
        if (!extracted.ok) {
          showAuxCollabNotice(extracted.userMessage || "当前代码文件状态暂不支持跨窗迁移");
          return;
        }
      }
      const res = await auxApi.detachItem({
        kind: "cocoder",
        itemId: file.key,
        ownerConversationId: cid,
        title: file.name,
        meta: {
          fileKind: "file",
          deviceId: file.deviceId,
          path: file.path,
          name: file.name,
          safeMode: cocoderSafeMode,
          deviceName: cocoderDeviceLabels[file.deviceId] || "",
          workspaceRoot: cocoderDeviceWorkspaceRoots[file.deviceId] || "",
          dirty: Boolean(extracted.dirty),
          offlineDirty: Boolean(extracted.offlineDirty),
          extChanged: Boolean(extracted.extChanged),
        },
        handoffState: extracted.handoff,
        targetAuxWindowId: opts.targetAuxWindowId || "",
      });
      if (res && !res.ok) {
        showAuxCollabNotice(res.userMessage || "移出代码文件到辅助窗口失败");
      } else if (res?.ok) {
        clearAuxCollabNotice();
      }
    },
    [
      coreApi,
      panelId,
      cocoderOpenFiles,
      cocoderOfflineDeviceIds,
      cocoderSafeMode,
      cocoderDeviceLabels,
      cocoderDeviceWorkspaceRoots,
      showAuxCollabNotice,
      clearAuxCollabNotice,
    ],
  );

  // Preserve 100% of CocoderPane's native right-click context menu (关闭/关闭其他/复制路径/定位等)
  // for ALL tabs! Never call preventDefault/stopPropagation; for ordinary file tabs ONLY,
  // portal native-styled detach items directly into CocoderPane's mounted `.cocoder-tab-ctx-dropdown`.
  const handleCocoderWrapperContextMenu = useCallback(
    (e) => {
      if (!coreApi?.auxWorkspace?.detachItem) return;
      const tabEl = e.target?.closest?.("[data-cocoder-tab]");
      if (!tabEl) {
        setCocoderTabAuxMenu(null);
        return;
      }
      const fileKey = String(tabEl.getAttribute("data-cocoder-tab") || "").trim();
      if (!fileKey) return;
      const file = cocoderOpenFiles.find((f) => f.key === fileKey);
      // Do NOT alter context menu for non-file tabs (git / lens / performance).
      if (!file || file.kind !== "file") {
        setCocoderTabAuxMenu(null);
        return;
      }
      // Let CocoderPane's native onContextMenu run first, then attach portal onto its live menu container.
      requestAnimationFrame(() => {
        const menuEl = document.querySelector(".cocoder-tab-ctx-dropdown[role='menu']");
        if (menuEl && document.body.contains(menuEl)) {
          setCocoderTabAuxMenu({ fileKey, file, hostEl: menuEl });
        } else {
          setCocoderTabAuxMenu(null);
        }
      });
    },
    [coreApi, cocoderOpenFiles],
  );

  useEffect(() => {
    const hostEl = cocoderTabAuxMenu?.hostEl;
    if (!hostEl) return undefined;
    const clearIfDetached = () => {
      if (!document.body.contains(hostEl)) setCocoderTabAuxMenu(null);
    };
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(clearIfDetached) : null;
    mo?.observe(document.body, { childList: true });
    return () => {
      mo?.disconnect();
    };
  }, [cocoderTabAuxMenu]);

  const cocoderPointerDragRef = useRef(null);
  const cocoderAuxApiRef = useRef(coreApi?.auxWorkspace || null);
  cocoderAuxApiRef.current = coreApi?.auxWorkspace || null;
  const showAuxCollabNoticeRef = useRef(showAuxCollabNotice);
  showAuxCollabNoticeRef.current = showAuxCollabNotice;
  if (!cocoderPointerDragRef.current) {
    cocoderPointerDragRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => cocoderAuxApiRef.current,
      onBlocked: (msg) => showAuxCollabNoticeRef.current?.(msg),
    });
  }
  const cocoderTabClickSuppressorRef = useRef(null);
  if (!cocoderTabClickSuppressorRef.current) {
    cocoderTabClickSuppressorRef.current = createTabDragClickSuppressor();
  }
  const cocoderSuppressedTabKeyRef = useRef("");
  const cocoderDraggingTabElRef = useRef(null);
  const cocoderReorderIndicatorRef = useRef(null);
  const clearCocoderPointerVisuals = useCallback(() => {
    if (cocoderDraggingTabElRef.current) {
      try { cocoderDraggingTabElRef.current.classList.remove("browser-tab--dragging"); } catch (_e) {}
      cocoderDraggingTabElRef.current = null;
    }
    if (cocoderReorderIndicatorRef.current) {
      try { cocoderReorderIndicatorRef.current.remove(); } catch (_e) {}
      cocoderReorderIndicatorRef.current = null;
    }
  }, []);
  useEffect(() => () => {
    cocoderPointerDragRef.current?.cancel?.("unmount");
    clearCocoderPointerVisuals();
  }, [clearCocoderPointerVisuals]);
  useEffect(() => {
    const auxApi = coreApi?.auxWorkspace;
    if (!auxApi || typeof auxApi.onPtrDragCancelled !== "function") return undefined;
    return auxApi.onPtrDragCancelled((payload) => {
      cocoderPointerDragRef.current?.cancelFromMain?.(payload?.dragId || "", payload?.reason || "main-cancelled");
    });
  }, [coreApi]);

  const buildCocoderAuxDragPayload = useCallback(
    (fileKey) => {
      const cid = String(panelId || "").trim();
      const file = cocoderOpenFiles.find((f) => f.key === fileKey);
      const isOrdinaryFile = Boolean(file && file.kind === "file");
      const isOffline = Boolean(isOrdinaryFile && cocoderOfflineDeviceIds && cocoderOfflineDeviceIds.has(file.deviceId));
      let extracted = !isOrdinaryFile
        ? { ok: false, userMessage: "CoCoder 终端/Git/磁盘透镜/性能监控标签暂不支持跨窗迁移，已阻止拖出。" }
        : extractCocoderDomHandoff(cocoderPaneShellRef.current, {
            safeMode: cocoderSafeMode,
            offline: isOffline,
            file,
            deviceName: cocoderDeviceLabels[file.deviceId] || "",
          });
      if (extracted.ok && extracted.dirty && !cocoderSafeMode) {
        // Do NOT trigger synthetic Ctrl+S here at 5px drag start (user may only be reordering
        // tabs or dragging into chat as a reference). Only flush on an actual blocked tear-off drop.
        extracted = {
          ok: false,
          blocked: true,
          reason: "cocoder_autosave_pending",
          userMessage: "文件有尚未落盘的自动保存改动，请等待约 1 秒保存完成或开启保护模式后再拖出，以避免双窗并发写盘冲突。",
        };
      }
      if (extracted.ok) clearAuxCollabNotice();
      const refDescriptor =
        isOrdinaryFile && composerCanEdit && String(file?.path || "").trim()
          ? {
              kind: "local_file_full",
              deviceId: String(file.deviceId || "").trim(),
              path: String(file.path || "").trim(),
              name: String(file.name || pathBasename(file.path) || "文件"),
            }
          : null;
      return {
        kind: "cocoder",
        itemId: fileKey,
        ownerConversationId: cid,
        title: file?.name || fileKey,
        url: "",
        meta: isOrdinaryFile
          ? {
              fileKind: "file",
              deviceId: file.deviceId,
              path: file.path,
              name: file.name,
              safeMode: cocoderSafeMode,
              deviceName: cocoderDeviceLabels[file.deviceId] || "",
              workspaceRoot: cocoderDeviceWorkspaceRoots[file.deviceId] || "",
              dirty: Boolean(extracted.dirty),
              offlineDirty: Boolean(extracted.offlineDirty),
              extChanged: Boolean(extracted.extChanged),
            }
          : { fileKind: file?.kind || "special" },
        handoffState: extracted.ok ? extracted.handoff : null,
        canLosslessTransfer: extracted.ok,
        blockedCode: extracted.ok ? "" : (extracted.reason || ""),
        blockedReason: extracted.ok ? "" : (extracted.userMessage || ""),
        refDescriptor,
      };
    },
    [
      panelId,
      cocoderOpenFiles,
      cocoderOfflineDeviceIds,
      cocoderSafeMode,
      cocoderDeviceLabels,
      cocoderDeviceWorkspaceRoots,
      composerCanEdit,
      clearAuxCollabNotice,
    ],
  );

  const handleCocoderWrapperPointerDown = useCallback(
    (e) => {
      const auxApi = coreApi?.auxWorkspace;
      const cid = String(panelId || "").trim();
      if (!auxApi?.ptrDragStart || !cid || !cocoderPointerDragRef.current) return;
      const tabEl = e.target?.closest?.("[data-cocoder-tab]");
      if (!tabEl) return;
      const fileKey = String(tabEl.getAttribute("data-cocoder-tab") || "").trim();
      if (!fileKey) return;
      const trackEl = tabEl.closest(".cowriter-doc-tabs-track");
      const barEl = tabEl.closest(".cowriter-doc-floating-bar") || tabEl.closest(".cowriter-doc-tabs");
      cocoderPointerDragRef.current.begin(e, {
        captureEl: tabEl,
        getSourceTabStripRect: () => serializeClientRect(barEl || trackEl),
        getSourceContainerRect: () => serializeClientRect(cocoderPaneShellRef.current),
        getPreviewSize: () => {
          const r = serializeClientRect(cocoderPaneShellRef.current);
          return r ? { width: r.width, height: r.height } : { width: 920, height: 660 };
        },
        buildStartPayload: () => buildCocoderAuxDragPayload(fileKey),
        computeReorderSlot: (clientX) => {
          if (!trackEl || !Number.isFinite(Number(clientX))) return null;
          const els = Array.from(trackEl.querySelectorAll("[data-cocoder-tab]"));
          if (els.length <= 1) return null;
          const fromIndex = els.findIndex((el) => el.getAttribute("data-cocoder-tab") === fileKey);
          if (fromIndex < 0) return null;
          return computeTabReorderSlot({
            rects: els.map((el) => getUntransformedTabRect(el)),
            fromIndex,
            clientX: Number(clientX),
            trackLeft: trackEl.getBoundingClientRect().left,
            indicatorWidth: 2,
          });
        },
        onDragActiveChange: (isActiveDrag) => {
          if (isActiveDrag) {
            cocoderDraggingTabElRef.current = tabEl;
            try { tabEl.classList.add("browser-tab--dragging"); } catch (_err) {}
          } else {
            clearCocoderPointerVisuals();
          }
        },
        onReorderSlotChange: (slot) => {
          if (!slot || !trackEl) {
            if (cocoderReorderIndicatorRef.current) {
              try { cocoderReorderIndicatorRef.current.remove(); } catch (_err) {}
              cocoderReorderIndicatorRef.current = null;
            }
            return;
          }
          let ind = cocoderReorderIndicatorRef.current;
          if (!ind || ind.parentElement !== trackEl) {
            if (ind) {
              try { ind.remove(); } catch (_err) {}
            }
            ind = document.createElement("div");
            ind.className = "cowriter-doc-tab-drop-indicator";
            ind.setAttribute("aria-hidden", "true");
            trackEl.appendChild(ind);
            cocoderReorderIndicatorRef.current = ind;
          }
          ind.style.left = `${slot.left}px`;
        },
        onReorderCommit: (slot) => {
          if (!slot || typeof slot.index !== "number" || !trackEl) return;
          const keys = cocoderOpenFileKeysRef.current || [];
          const fromIdx = keys.indexOf(fileKey);
          if (fromIdx < 0) return;
          const domKeys = Array.from(trackEl.querySelectorAll("[data-cocoder-tab]"))
            .map((el) => String(el.getAttribute("data-cocoder-tab") || "").trim())
            .filter(Boolean);
          const toIdx =
            slot.index < domKeys.length
              ? keys.indexOf(domKeys[slot.index])
              : keys.length;
          if (toIdx < 0 || toIdx === fromIdx || toIdx === fromIdx + 1) return;
          reorderCocoderFiles(fromIdx, toIdx);
        },
        onDropBlocked: (res) => {
          if (res?.reason === "cocoder_autosave_pending") {
            const file = cocoderOpenFiles.find((f) => f.key === fileKey);
            const isOffline = Boolean(file && cocoderOfflineDeviceIds && cocoderOfflineDeviceIds.has(file.deviceId));
            if (file && file.kind === "file" && !isOffline && !cocoderSafeMode) {
              void checkCocoderCloseSafety(cocoderPaneShellRef.current, {
                safeMode: false,
                offline: false,
                file,
                deviceName: cocoderDeviceLabels[file.deviceId] || "",
              }).catch(() => {});
            }
          }
        },
        onSuppressClickStart: () => {
          cocoderSuppressedTabKeyRef.current = fileKey;
          cocoderTabClickSuppressorRef.current?.markDragStart?.();
        },
        onSuppressClickEnd: () => cocoderTabClickSuppressorRef.current?.markDragEnd?.(),
      });
    },
    [
      coreApi,
      panelId,
      buildCocoderAuxDragPayload,
      reorderCocoderFiles,
      clearCocoderPointerVisuals,
      cocoderOpenFiles,
      cocoderOfflineDeviceIds,
      cocoderSafeMode,
      cocoderDeviceLabels,
    ],
  );

  const handleCocoderWrapperClickCapture = useCallback((e) => {
    const tabEl = e.target?.closest?.("[data-cocoder-tab]");
    if (!tabEl) return;
    if (e.target?.closest?.(".cowriter-doc-tab-segment-dismiss")) return;
    const key = String(tabEl.getAttribute("data-cocoder-tab") || "").trim();
    if (!key || key !== cocoderSuppressedTabKeyRef.current) return;
    if (cocoderTabClickSuppressorRef.current?.isSuppressed?.()) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, []);

  const handleCocoderWrapperDragStart = useCallback(
    (e) => {
      const auxApi = coreApi?.auxWorkspace;
      const cid = String(panelId || "").trim();
      const tabEl = e.target?.closest?.("[data-cocoder-tab]");
      if (!tabEl) return;
      if (auxApi?.ptrDragStart && cid) {
        // Pointer-driven tab drag owns CoCoder tab dragging (translucent window preview +
        // in-strip reorder + chat ref); suppress native HTML5 DoDragDrop modal loop.
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!auxApi?.dragStart || !cid) return;
      const fileKey = String(tabEl.getAttribute("data-cocoder-tab") || "").trim();
      if (!fileKey) return;
      const file = cocoderOpenFiles.find((f) => f.key === fileKey);
      const isOrdinaryFile = Boolean(file && file.kind === "file");
      const isOffline = Boolean(isOrdinaryFile && cocoderOfflineDeviceIds && cocoderOfflineDeviceIds.has(file.deviceId));
      // Inspect the REAL mounted keep-alive `.cocoder-view` for BOTH active AND background tabs!
      let extracted = !isOrdinaryFile
        ? { ok: false, userMessage: "CoCoder 终端/Git/磁盘透镜/性能监控标签暂不支持跨窗迁移，已阻止拖出。" }
        : extractCocoderDomHandoff(cocoderPaneShellRef.current, {
            safeMode: cocoderSafeMode,
            offline: isOffline,
            file,
            deviceName: cocoderDeviceLabels[file.deviceId] || "",
          });
      // Prevent safeMode=false unmount double-write race during synchronous dragStart:
      // trigger save and ask user to drag once auto-save finishes (~1s) or enable safeMode!
      if (extracted.ok && extracted.dirty && !cocoderSafeMode) {
        void checkCocoderCloseSafety(cocoderPaneShellRef.current, {
          safeMode: false,
          offline: isOffline,
          file,
          deviceName: cocoderDeviceLabels[file.deviceId] || "",
        }).catch(() => {});
        extracted = {
          ok: false,
          blocked: true,
          reason: "cocoder_autosave_pending",
          userMessage: "文件有尚未落盘的自动保存改动，请等待约 1 秒保存完成或开启保护模式后再拖出，以避免双窗并发写盘冲突。",
        };
      }
      const promise = auxApi
        .dragStart({
          kind: "cocoder",
          itemId: fileKey,
          ownerConversationId: cid,
          title: file?.name || fileKey,
          meta: isOrdinaryFile
            ? {
                fileKind: "file",
                deviceId: file.deviceId,
                path: file.path,
                name: file.name,
                safeMode: cocoderSafeMode,
                deviceName: cocoderDeviceLabels[file.deviceId] || "",
                workspaceRoot: cocoderDeviceWorkspaceRoots[file.deviceId] || "",
                dirty: Boolean(extracted.dirty),
                offlineDirty: Boolean(extracted.offlineDirty),
                extChanged: Boolean(extracted.extChanged),
              }
            : { fileKind: file?.kind || "special" },
          handoffState: extracted.ok ? extracted.handoff : null,
          canLosslessTransfer: extracted.ok,
          blockedReason: extracted.ok ? "" : (extracted.userMessage || ""),
        })
        .then((r) => {
          if (r?.ok && r.dragSession?.dragId) auxHtml5DragRef.current.dragId = r.dragSession.dragId;
          return r;
        })
        .catch(() => null);
      auxHtml5DragRef.current = { dragId: "", promise, kind: "cocoder", itemId: fileKey };
    },
    [
      coreApi,
      panelId,
      cocoderOpenFiles,
      cocoderOfflineDeviceIds,
      cocoderSafeMode,
      cocoderDeviceLabels,
      cocoderDeviceWorkspaceRoots,
    ],
  );

  const handleCocoderWrapperDragEnd = useCallback(
    (e) => {
      const auxApi = coreApi?.auxWorkspace;
      const cur = auxHtml5DragRef.current;
      if (cur.kind !== "cocoder") return;
      auxHtml5DragRef.current = { dragId: "", promise: null, kind: "", itemId: "" };
      if (!auxApi || !cur.promise) return;
      const dropEffect = String(e?.dataTransfer?.dropEffect || "none").toLowerCase();
      const screenPoint =
        e && Number.isFinite(e.screenX) && Number.isFinite(e.screenY) && (e.screenX !== 0 || e.screenY !== 0)
          ? { x: Math.round(e.screenX), y: Math.round(e.screenY) }
          : null;
      void Promise.resolve(cur.promise).then((res) => {
        const dragId = res?.dragSession?.dragId || cur.dragId || "";
        if (!dragId) return;
        if (dropEffect !== "none") {
          void auxApi.dragCancel?.(dragId, { reason: "accepted-drop" });
          return;
        }
        void auxApi
          .dragComplete?.({ dragId, screenPoint, settledInSource: false, cancelled: false })
          .then((done) => {
            if (done?.blocked && done.userMessage) showAuxCollabNotice(done.userMessage);
          });
      });
    },
    [coreApi, showAuxCollabNotice],
  );

  const runWelcomeAgentTabWiggle = useCallback(() => {
    const el = welcomeAgentShakeWrapRef.current;
    if (!el) return;
    el.classList.remove("welcome-agent-tab-wiggle");
    void el.offsetWidth;
    el.classList.add("welcome-agent-tab-wiggle");
  }, []);

  const handleWelcomeTabCapture = useCallback(
    (e) => {
      if (welcomeAgentCount <= 1) return;
      if (typeof welcomeOnCycleAgent !== "function") return;
      if (e.key !== "Tab" && e.code !== "Tab") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const root = emptyStageRef.current;
      if (!root) return;
      // Never hijack Tab while slash-skill menu or direct-subagent completion menu is open!
      if (
        directSubagentRef.current?.menuOpen ||
        root.querySelector(".slash-skill-menu, .direct-subagent-menu")
      ) {
        return;
      }
      const t = e.target;
      const targetInside = t instanceof Node && root.contains(t);
      const ae = document.activeElement;
      const activeInside = ae instanceof Node && root.contains(ae);
      if (!targetInside && !activeInside) return;

      e.preventDefault();
      e.stopPropagation();
      welcomeOnCycleAgent(e.shiftKey ? -1 : 1);
      runWelcomeAgentTabWiggle();
    },
    [welcomeAgentCount, welcomeOnCycleAgent, runWelcomeAgentTabWiggle],
  );

  /** 入场动画：与原 ChatTab 中 emptyStageRef 上同名 effect 完全等价（class 名、时序常量保持一致） */
  useEffect(() => {
    const tickChanged = welcomeFocusTick !== prevWelcomeFocusTickRef.current;
    prevWelcomeFocusTickRef.current = welcomeFocusTick;
    if (tickChanged) {
      skipWelcomeEntranceForTabRemountRef.current = false;
    }

    if (!showWelcomeChrome || welcomeHistoryDropdownOpen) return;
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

    runWelcomeEntranceOnce();
    return () => {
      cancelled = true;
      cleanupTimersAndClasses();
    };
  }, [showWelcomeChrome, welcomeHistoryDropdownOpen, welcomeFocusTick, welcomeEntranceSkipToken]);

  /** 焦点：与原 ChatTab 中 emptyComposerTextareaRef focus effect 等价 */
  useLayoutEffect(() => {
    if (!showWelcomeChrome || welcomeHistoryDropdownOpen) return;
    const tick = welcomeFocusTick;
    if (tick <= lastAppliedWelcomeFocusTickRef.current) return;
    lastAppliedWelcomeFocusTickRef.current = tick;
    const focusComposer = () => {
      composerRef.current?.focus?.();
    };
    focusComposer();
    /* 全局快捷键唤起时，部分 Electron/系统组合下仅 layout 阶段 focus 会被吞；下一任务与入场动画稍后各补一次 */
    const t0 = window.setTimeout(focusComposer, 0);
    const t1 = window.setTimeout(focusComposer, 280);
    return () => {
      window.clearTimeout(t0);
      window.clearTimeout(t1);
    };
  }, [welcomeFocusTick, showWelcomeChrome, welcomeHistoryDropdownOpen]);

  // Focus after draft restoration or when returning to the active panel.
  const wasActiveRef = useRef(null);

  // 欢迎首发先显示聊天，收到 panelId 后 ConversationReferencesProvider 换 key，需重新测量并监听新节点。
  useLayoutEffect(() => {
    const wrap = composerWrapRef.current;
    const stack = composerStackRef.current;
    const scroll = chatAreaRef.current;
    const content = chatContentRef.current;
    if (!wrap || !stack || !scroll || !content) return undefined;
    const pill = wrap.querySelector(".composer-pill");
    let prevWrapHeight = null;
    let prevAboveHeight = null;
    let prevScrollHeight = null;
    let prevClientHeight = null;
    const syncComposerLayout = (entries) => {
      const frame = stack.getBoundingClientRect();
      const column = content.getBoundingClientRect();
      if (!frame.width || !column.width) return;
      const wrapRect = wrap.getBoundingClientRect();
      const activePill = pill?.isConnected ? pill : wrap.querySelector(".composer-pill");
      const pillRect = activePill?.getBoundingClientRect();
      // 仅把推荐/附件/待发队列等位于 composer(.composer-pill) 之上的高度重叠进消息区；
      // 消息滚动容器底边始终对齐实际 composer 顶部，随多行输入和窗口缩放动态跟随。
      const aboveComposerHeight = pillRect
        ? Math.max(0, Math.round((pillRect.top - wrapRect.top) * 100) / 100)
        : 0;
      // 取实际消息列的边缘，将滚动条占位、分栏宽度和列对齐交给消息布局。
      stack.style.setProperty("--chat-composer-content-left", `${column.left - frame.left}px`);
      stack.style.setProperty("--chat-composer-content-right", `${frame.right - column.right}px`);
      stack.style.setProperty("--chat-composer-above-height", `${aboveComposerHeight}px`);
      const nextScrollHeight = scroll.scrollHeight;
      const nextClientHeight = scroll.clientHeight;
      const onlyContentResized = Array.isArray(entries) && entries.length > 0 &&
        entries.every((entry) => entry.target === content);
      const geometryChanged =
        prevWrapHeight !== wrapRect.height ||
        prevAboveHeight !== aboveComposerHeight ||
        prevScrollHeight !== nextScrollHeight ||
        prevClientHeight !== nextClientHeight;
      prevWrapHeight = wrapRect.height;
      prevAboveHeight = aboveComposerHeight;
      prevScrollHeight = nextScrollHeight;
      prevClientHeight = nextClientHeight;
      // 布局变化（推荐/附件显隐、composer 多行增高、异步图片/受保护回复/row-cv 撑高）发生时，
      // ResizeObserver 回调里 scrollHeight/clientHeight 已是新值，不能再用旧的距底<=2px 几何门槛；
      // 统一以用户跟随意图 autoFollowRef 为准，避免贴底残留一段可向下滚动的空隙，也不抢用户上滚锚点。
      if (geometryChanged) {
        const ctrl = recommendationsScrollRef.current;
        if (ctrl?.noteGeometryChange?.({
          scrollTop: scroll.scrollTop,
          scrollHeight: nextScrollHeight,
          clientHeight: nextClientHeight,
          now: Date.now(),
        })) {
          setRecommendationsScrollHidden(Boolean(ctrl.collapsed));
        }
      }
      if (
        geometryChanged &&
        autoFollowRef.current &&
        !olderScrollRestoreRef.current &&
        !suppressAutoScrollOnceRef.current
      ) {
        const remaining = nextScrollHeight - nextClientHeight - scroll.scrollTop;
        if (remaining > 0.5) {
          noteRecommendationsProgrammaticScroll(loadingRef.current && onlyContentResized ? 450 : 280);
          if (loadingRef.current && onlyContentResized) {
            scrollThreadToEndDesktop(chatAreaRef, "smooth");
          } else {
            scroll.scrollTop = nextScrollHeight;
          }
        }
      }
    };
    syncComposerLayoutRef.current = syncComposerLayout;
    syncComposerLayout();
    const observer = new ResizeObserver((entries) => syncComposerLayout(entries));
    observer.observe(stack);
    observer.observe(wrap);
    if (pill) observer.observe(pill);
    observer.observe(scroll);
    observer.observe(content, { box: "border-box" });
    return () => {
      if (syncComposerLayoutRef.current === syncComposerLayout) syncComposerLayoutRef.current = null;
      observer.disconnect();
      stack.style.removeProperty("--chat-composer-content-left");
      stack.style.removeProperty("--chat-composer-content-right");
      stack.style.removeProperty("--chat-composer-above-height");
    };
  }, [panelId, conversationDeleted, showWelcomeChrome, leftPaneLayoutActive]);

  useLayoutEffect(() => {
    syncComposerLayoutRef.current?.();
  }, [
    ordinaryOptions,
    recommendationsGenerating,
    pendingAttachments.length,
    inputPresentation.queue.length,
    inputPresentation.retries.length,
  ]);

  const prevComposerEditableRef = useRef(false);
  const prevComposerFocusTickleRef = useRef(composerFocusTickle);
  useEffect(() => {
    const composerJustEnabled = !prevComposerEditableRef.current && composerCanEdit;
    prevComposerEditableRef.current = composerCanEdit;

    // 退出 workspace 信号边：父层每次退出 workspace（project→null / docs→false）把 tickle +1。
    // 本面板 isActive 仅随 conversationId 翻，workspace 是兄弟覆盖层、覆盖期间 isActive 恒不变，
    // 故回到 chat 时没有 activationEdge 可借——tickle 是让这种"常驻 active 面板"补焦的唯一触发边。
    const tickleEdge = composerFocusTickle !== prevComposerFocusTickleRef.current;
    prevComposerFocusTickleRef.current = composerFocusTickle;

    if (showWelcomeChrome) {
      if (!isActive || !tickleEdge || welcomeHistoryDropdownOpen || loading) return;
      const focusComposer = () => { composerRef.current?.focus?.(); };
      focusComposer();
      const t = window.setTimeout(focusComposer, 0);
      return () => window.clearTimeout(t);
    }
    if (!isActive) { wasActiveRef.current = false; return; }

    // 激活边：mount 即 active 或 false→true（初始 null 视为上一轮非 active）
    const activationEdge = wasActiveRef.current !== true;
    wasActiveRef.current = true;

    if (!composerCanEdit) return;
    if (!activationEdge && !composerJustEnabled && !tickleEdge) return;

    const focusComposer = () => { composerRef.current?.focus?.(); };
    focusComposer();
    const t = window.setTimeout(focusComposer, 0);
    return () => window.clearTimeout(t);
  }, [isActive, showWelcomeChrome, composerCanEdit, composerFocusTickle, welcomeHistoryDropdownOpen, loading]);

  showWelcomeChromeRef.current = Boolean(showWelcomeChrome);
  const composerEditableForShortcutRef = useRef(false);
  composerEditableForShortcutRef.current = showWelcomeChrome
    ? !loading
    : Boolean(composerCanEdit && !conversationDeleted);
  useEffect(() => {
    if (!isActive) return undefined;
    const getContainer = () => (showWelcomeChrome ? emptyStageRef.current : composerWrapRef.current);
    const unregister = activeComposerFocusRegistry.register({
      getContainer,
      canFocus: () => Boolean(isActiveRef.current && composerEditableForShortcutRef.current && composerRef.current),
      focus: () => composerRef.current?.focus?.(),
      triggerFocusCue: () => triggerComposerPillFocusCue(getContainer()),
    });
    return () => {
      clearComposerPillFocusCue(getContainer());
      unregister();
    };
  }, [isActive, showWelcomeChrome]);

  // Start the local read after access is established, even if history is still loading.
  // Keep the editor read-only until the read completes so a late draft cannot replace input.
  useEffect(() => {
    if (draftRestoredRef.current || draftReadFailedRef.current || !composerConversationAccessible || !panelId ||
        !isActive || (!coreApi?.getComposerDraft && !coreApi?.getComposerDraftMeta)) return;
    let cancelled = false;
    const readInitialDraft = async () => {
      if (typeof coreApi?.getComposerDraftMeta === "function") {
        try {
          const meta = await coreApi.getComposerDraftMeta(panelId);
          if (meta && typeof meta === "object") {
            if (meta.ok === false) {
              throw new Error(meta.reason || "io-error");
            }
            if (Object.prototype.hasOwnProperty.call(meta, "draft")) {
              return {
                rawDraft: meta.draft,
                diskUpdatedAt: Number.isFinite(Number(meta.updatedAt)) ? Number(meta.updatedAt) : 0,
              };
            }
          }
        } catch (err) {
          const msg = String(err?.message || err || "");
          if (!/No handler registered/i.test(msg) || typeof coreApi?.getComposerDraft !== "function") {
            throw err;
          }
        }
      }
      if (typeof coreApi?.getComposerDraft === "function") {
        const rawDraft = await coreApi.getComposerDraft(panelId);
        return { rawDraft, diskUpdatedAt: 0 };
      }
      return { rawDraft: null, diskUpdatedAt: 0 };
    };
    readInitialDraft().then(({ rawDraft, diskUpdatedAt }) => {
      if (cancelled || composerAccessRef.current.scope !== composerScope) return;
      if (diskUpdatedAt > 0) {
        // N1-B: 感知盘上既有 updatedAt（含未来时钟回拨残留），推进渲染层全局单调水位。
        advanceComposerDraftWatermark(diskUpdatedAt);
        diskBaselineStampRef.current = Math.max(diskBaselineStampRef.current, diskUpdatedAt);
        if (diskUpdatedAt > draftChangedAtRef.current) {
          draftChangedAtRef.current = diskUpdatedAt;
          lastFlushedDraftAtRef.current = Math.max(lastFlushedDraftAtRef.current, diskUpdatedAt);
        }
      }
      const draft = restoreComposerDraft(rawDraft);
      const liveDocSnapshot = composerRef.current?.getDocumentSnapshot?.();
      const liveText = composerRef.current?.getText?.() ?? "";
      const liveDraftCandidate =
        liveDocSnapshot != null
          ? createComposerDraft({
              document: liveDocSnapshot,
              refs: Array.from(refDataByKeyRef.current.values()),
              attachments: pendingAttachmentsForDraftRef.current,
            })
          : liveText.trim() || refDataByKeyRef.current.size > 0 || pendingAttachmentsForDraftRef.current.length > 0
            ? createComposerDraft({
                document: [{ type: "paragraph", children: [{ text: liveText }] }],
                refs: Array.from(refDataByKeyRef.current.values()),
                attachments: pendingAttachmentsForDraftRef.current,
              })
            : null;
      const typedDraftCandidate =
        buildCurrentDraftValueRef.current?.(false) ??
        (liveDraftCandidate && !isComposerDraftEmpty(liveDraftCandidate) ? liveDraftCandidate : null);
      const hasTypedBeforeRestore =
        Boolean(typedDraftCandidate && !isComposerDraftEmpty(typedDraftCandidate)) ||
        Boolean(liveText.trim()) ||
        pendingAttachmentsForDraftRef.current.length > 0 ||
        refDataByKeyRef.current.size > 0;
      const diskDraftNonEmpty = Boolean(draft && !isComposerDraftEmpty(draft));
      let typedConflictsWithDisk = false;
      let typedDraftValue = null;
      if (diskDraftNonEmpty && !hasTypedBeforeRestore) {
        syncingDraftFromPeerRef.current = true;
        try {
          refDataByKeyRef.current = new Map(draft.refs.map(ref => [ref.key, ref]));
          latestComposerDocumentRef.current = draft.document;
          pendingAttachmentsForDraftRef.current = draft.attachments;
          replacePendingAttachments(draft.attachments);
          composerRef.current?.setDraftDocument?.(draft.document);
          try {
            const normDoc = composerRef.current?.getDocumentSnapshot?.() ?? draft.document;
            lastSyncedDraftDocJsonRef.current = JSON.stringify(normDoc || []);
          } catch (_e) {}
          const restoredSnap = getCurrentDraftSnapshotKeyRef.current?.();
          if (restoredSnap && restoredSnap !== "null") {
            lastNonEmptyDraftSnapshotKeyRef.current = restoredSnap;
          }
          composerWasEmptyForDraftRef.current = false;
        } finally {
          syncingDraftFromPeerRef.current = false;
        }
      } else if (hasTypedBeforeRestore) {
        typedDraftValue = typedDraftCandidate;
        if (diskDraftNonEmpty && typedDraftValue != null) {
          let typedKey = "";
          let diskKey = "";
          try {
            typedKey = JSON.stringify(typedDraftValue);
            diskKey = JSON.stringify(draft);
          } catch (_e) {}
          if (typedKey && diskKey && typedKey !== diskKey) {
            typedConflictsWithDisk = true;
          }
        }
      }
      const latestPeer = getLatestFlushedComposerDraft(panelId, draftAccountScopeRef.current);
      if (latestPeer && latestPeer.updatedAt > draftChangedAtRef.current) {
        draftChangedAtRef.current = latestPeer.updatedAt;
        lastFlushedDraftAtRef.current = latestPeer.updatedAt;
        diskBaselineStampRef.current = Math.max(diskBaselineStampRef.current, latestPeer.updatedAt);
      }
      const restoreAccountScope = draftAccountScopeRef.current;
      if (typedConflictsWithDisk && typedDraftValue != null && draft != null) {
        // 初读 IO 失败期间用户已键入（含纯 void skill/ref 节点），重试读取后又发现磁盘上存在不同草稿：
        // 必须等双方冲突备份真正落盘成功（stashRes.ok === true）后才开放持久化，否则保持
        // draftPersistEnabledRef=false 防止备份失败后覆盖磁盘原有草稿。
        draftPersistEnabledRef.current = false;
        const handleStashFailure = () => {
          if (
            cancelled ||
            composerAccessRef.current.scope !== composerScope ||
            panelIdRef.current !== panelId ||
            isConversationLockedRef.current ||
            sessionKeyLockedRef.current
          ) {
            return;
          }
          draftRestoredRef.current = false;
          draftReadFailedRef.current = true;
          draftPersistEnabledRef.current = false;
          setComposerDraftScope(composerScope);
          setDraftNoticeCollapsed(false);
          reportDraftSaveFailureRef.current?.("draft-read-io-error", 0, {
            preview: extractComposerDraftPreviewText(draft),
            sourceLabel: "磁盘原有草稿",
          });
        };
        void stashComposerDraftConflictBackups({
          conversationId: panelId,
          accountScope: restoreAccountScope,
          items: [
            { value: typedDraftValue, updatedAt: allocateComposerDraftTimestamp(), sourceLabel: draftSourceLabel },
            { value: draft, updatedAt: diskUpdatedAt || 0, sourceLabel: "磁盘原有草稿" },
          ],
          coreApi,
        })
          .then((stashRes) => {
            if (
              cancelled ||
              composerAccessRef.current.scope !== composerScope ||
              panelIdRef.current !== panelId ||
              isConversationLockedRef.current ||
              sessionKeyLockedRef.current
            ) {
              return;
            }
            if (!stashRes?.ok) {
              handleStashFailure();
              return;
            }
            draftRestoredRef.current = true;
            draftReadFailedRef.current = false;
            draftPersistEnabledRef.current = true;
            setComposerDraftScope(composerScope);
            setDraftSaveNotice((prev) => (prev?.reason === "draft-read-io-error" ? null : prev));
            if (Array.isArray(stashRes.entries)) setConflictBackupsState(stashRes.entries);
            reportDraftSaveFailureRef.current?.("draft-conflict", 0, {
              preview: extractComposerDraftPreviewText(draft),
              sourceLabel: "磁盘原有草稿",
            });
          })
          .catch(() => {
            handleStashFailure();
          });
        return;
      }
      draftRestoredRef.current = true;
      draftReadFailedRef.current = false;
      draftPersistEnabledRef.current = true;
      setComposerDraftScope(composerScope);
      setDraftSaveNotice((prev) => (prev?.reason === "draft-read-io-error" ? null : prev));
      if (hasTypedBeforeRestore && !diskDraftNonEmpty && typedDraftValue != null) {
        // 初读 IO 失败期间用户已输入且磁盘草稿为空：恢复持久化后立即将当前输入落盘，避免丢失。
        draftChangedAtRef.current = allocateComposerDraftTimestamp(draftChangedAtRef.current);
        void flushComposerDraftRef.current?.(false);
      }
      // R1 + P1-1 + P1-2: 恢复时经串行锁与 epoch 校验读取全部冲突副本（含崩溃前即时落盘与历史 localStorage 安全迁移）。
      void loadComposerDraftConflictBackups(panelId, coreApi, restoreAccountScope).then((loadRes) => {
        if (
          cancelled ||
          panelIdRef.current !== panelId ||
          draftAccountScopeRef.current !== restoreAccountScope ||
          isConversationLockedRef.current ||
          sessionKeyLockedRef.current ||
          !composerAccessRef.current?.accessible
        ) {
          return;
        }
        const backups = Array.isArray(loadRes?.entries) ? loadRes.entries : [];
        if (backups.length === 0) {
          setConflictBackupsState([]);
          return;
        }
        // 若主槽位为空（含无纯附件与无纯 void skill/ref 节点），自动载入最新一份到编辑器，其余全部保留在冲突列表中可切换/合并！
        if (
          buildCurrentDraftValueRef.current?.(false) == null &&
          !composerRef.current?.getText?.().trim() &&
          pendingAttachmentsForDraftRef.current.length === 0 &&
          refDataByKeyRef.current.size === 0 &&
          backups[0]?.value != null
        ) {
          applyDraftLocallyForResolutionRef.current?.(backups[0].value);
        }
        const curKey = getCurrentDraftSnapshotKeyRef.current?.();
        const others = backups.filter((b) => b.snapshotKey !== curKey);
        setConflictBackupsState(backups);
        if (!loadRes?.ok) {
          reportDraftSaveFailureRef.current?.(loadRes?.reason || "draft-io-error", 0, {
            preview: others[0]?.preview || backups[0]?.preview || "",
            sourceLabel: others[0]?.sourceLabel || backups[0]?.sourceLabel || "另一视图",
          });
        } else if (others.length > 0) {
          reportDraftSaveFailureRef.current?.("draft-conflict", 0, {
            preview: others[0].preview || extractComposerDraftPreviewText(others[0].value),
            sourceLabel: others[0].sourceLabel || "另一视图",
          });
        }
      });
    }).catch(() => {
      if (!cancelled && composerAccessRef.current.scope === composerScope) {
        // 初读 IO 失败≠空草稿：保持 draftPersistEnabledRef=false 防止静默覆盖磁盘原草稿，
        // 允许继续输入但必须显式提示用户“自动保存已暂停”并提供「重试读取草稿」入口。
        draftReadFailedRef.current = true;
        draftPersistEnabledRef.current = false;
        setComposerDraftScope(composerScope);
        setDraftNoticeCollapsed(false);
        reportDraftSaveFailureRef.current?.("draft-read-io-error");
      }
    });
    return () => { cancelled = true; };
  }, [composerConversationAccessible, composerScope, panelId, isActive, coreApi, replacePendingAttachments, draftReadRetryNonce, draftSourceLabel]);

  // B4: 同账号锁屏（含 k_user 锁屏或 receiptAccess.locked）后解锁时重新从磁盘加载冲突备份，
  // 确保锁屏期清零内存不导致解锁后冲突副本消失，同时在 k_user 仍为空时绝不提前回载泄露！
  const isConversationLocked = Boolean(
    sessionKeyLocked || (receiptAccess?.conversationId === panelId && receiptAccess.locked),
  );
  const isConversationLockedRef = useRef(isConversationLocked);
  isConversationLockedRef.current = isConversationLocked;
  const prevConversationLockedRef = useRef(isConversationLocked);
  useEffect(() => {
    const wasLocked = prevConversationLockedRef.current;
    prevConversationLockedRef.current = isConversationLocked;
    if (isConversationLocked) {
      if (!wasLocked) {
        clearPendingDiscardConfirm();
        pendingMergedBackupCleanupRef.current = null;
        needsConflictBackupReloadRef.current = true;
        setDraftSaveNotice(null);
        setDraftNoticeCollapsed(false);
        setConflictBackupsState([]);
        if (draftAccountScopeRef.current) {
          // B-4: 仅当整会话密钥锁屏（sessionKeyLocked）时清整账号缓存；单对话 receiptAccess.locked 仅清本对话桶，绝不误伤同账号其他未锁对话！
          scrubComposerDraftCoordinatorMemory(
            draftAccountScopeRef.current,
            sessionKeyLockedRef.current ? "" : panelId,
          );
        }
      }
      return undefined;
    }
    if (!composerCanEdit || !isActive || !panelId || !draftRestoredRef.current) {
      return undefined;
    }
    if (!needsConflictBackupReloadRef.current && !wasLocked) {
      return undefined;
    }
    let cancelled = false;
    const unlockAccountScope = draftAccountScopeRef.current;
    void loadComposerDraftConflictBackups(panelId, coreApi, unlockAccountScope).then((loadRes) => {
      if (
        cancelled ||
        panelIdRef.current !== panelId ||
        draftAccountScopeRef.current !== unlockAccountScope ||
        isConversationLockedRef.current ||
        sessionKeyLockedRef.current ||
        !composerAccessRef.current?.accessible
      ) {
        return;
      }
      const backups = Array.isArray(loadRes?.entries) ? loadRes.entries : [];
      if (!loadRes?.ok) {
        // Sec #3b: 读盘失败时保留 needsConflictBackupReloadRef=true，允许后续重激活/重试再次加载
        if (backups.length > 0) setConflictBackupsState(backups);
        reportDraftSaveFailureRef.current?.(loadRes?.reason || "draft-io-error", 0, {
          preview: backups[0]?.preview || "",
          sourceLabel: backups[0]?.sourceLabel || "另一视图",
        });
        return;
      }
      needsConflictBackupReloadRef.current = false;
      if (backups.length === 0) {
        setConflictBackupsState([]);
        return;
      }
      if (!composerRef.current?.getText?.().trim() && pendingAttachmentsForDraftRef.current.length === 0 && backups[0]?.value != null) {
        applyDraftLocallyForResolutionRef.current?.(backups[0].value);
      }
      const curKey = getCurrentDraftSnapshotKeyRef.current?.();
      const others = backups.filter((b) => b.snapshotKey !== curKey);
      setConflictBackupsState(backups);
      if (others.length > 0) {
        reportDraftSaveFailureRef.current?.("draft-conflict", 0, {
          preview: others[0].preview || extractComposerDraftPreviewText(others[0].value),
          sourceLabel: others[0].sourceLabel || "另一视图",
        });
      }
    });
    return () => { cancelled = true; };
  }, [composerCanEdit, isConversationLocked, sessionKeyLocked, isActive, panelId, draftAccountScope, coreApi, clearPendingDiscardConfirm]);

  const showComposerBootFailureBanner = isComposerBootFailureVisible({
    panelId,
    hasSession: Boolean(session),
    conversationDeleted,
    isLocked: isConversationLocked,
    composerAuthScope,
    composerBootFailure,
    composerHistoryReady,
  });
  const activeComposerBootError = useMemo(
    () =>
      composerBootError?.scope === composerAuthScope
        ? {
            rawMessage: composerBootError.rawMessage || composerBootError.message || "",
            message: composerBootError.message || composerBootError.rawMessage || "",
            status: composerBootError.status ?? null,
            code: composerBootError.code || "",
          }
        : null,
    [composerBootError, composerAuthScope],
  );
  const composerBootErrorClassification = useMemo(
    () =>
      showComposerBootFailureBanner
        ? classifyComposerBootError(activeComposerBootError, {
            runtimeUp,
            runtimeBaseUrl: coreApi?.runtimeBaseUrl,
          })
        : { kind: COMPOSER_BOOT_ERROR_KINDS.UNKNOWN, retryableTransient: false, isAuthError: false, endpoint: "" },
    [showComposerBootFailureBanner, activeComposerBootError, runtimeUp, coreApi?.runtimeBaseUrl],
  );
  const composerBootFailureBannerText = useMemo(
    () =>
      showComposerBootFailureBanner
        ? formatComposerBootFailureMessage({
            error: activeComposerBootError,
            runtimeUp,
            runtimeBaseUrl: coreApi?.runtimeBaseUrl,
          })
        : "",
    [showComposerBootFailureBanner, activeComposerBootError, runtimeUp, coreApi?.runtimeBaseUrl],
  );
  const showComposerBootCoreStatusAction = Boolean(
    showComposerBootFailureBanner &&
      typeof onOpenExecutorSettings === "function" &&
      (composerBootErrorClassification.kind === COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNREACHABLE ||
        composerBootErrorClassification.kind === COMPOSER_BOOT_ERROR_KINDS.LOCAL_CORE_UNKNOWN),
  );
  const handleRetryConversationBoot = useCallback(() => {
    if (
      !canRetryComposerBoot({
        isActive,
        panelId,
        hasSession: Boolean(session),
        conversationDeleted,
        isLocked: isConversationLocked,
        bootLoading,
        retryInFlight: bootRetryInFlightRef.current,
        composerAuthScope,
        composerBootFailure,
        composerHistoryAccess,
      })
    ) {
      return;
    }
    bootRetryInFlightRef.current = true;
    bootTriggerReasonRef.current = "manual";
    pendingRuntimeRecoveryScopeRef.current = null;
    loadedRef.current = false;
    setBootRetryNonce((n) => n + 1);
  }, [
    isActive,
    panelId,
    session,
    conversationDeleted,
    isConversationLocked,
    bootLoading,
    composerAuthScope,
    composerBootFailure,
    composerHistoryAccess,
  ]);
  // 本地 Core 断连/未确认恢复（runtimeUp: false|null -> true）后，仅对当前激活且因 boot 失败停在只读态的面板
  // 触发单次只读重拉（getConversation/getConversationMeta），绝不绕过鉴权/锁定/草稿隔离或重发写操作。
  useEffect(() => {
    const prevRuntimeUp = prevRuntimeUpRef.current;
    prevRuntimeUpRef.current = runtimeUp;
    const plan = planRuntimeRecoveryRetry({
      prevRuntimeUp,
      runtimeUp,
      pendingRecoveryScope: pendingRuntimeRecoveryScopeRef.current,
      isActive,
      panelId,
      hasSession: Boolean(session),
      conversationDeleted,
      isLocked: isConversationLocked,
      bootLoading,
      retryInFlight: bootRetryInFlightRef.current,
      composerAuthScope,
      composerBootFailure,
      composerHistoryAccess,
    });
    pendingRuntimeRecoveryScopeRef.current = plan.nextPendingRecoveryScope;
    if (plan.action === "retry") {
      bootRetryInFlightRef.current = true;
      bootTriggerReasonRef.current = "runtime-recovery";
      loadedRef.current = false;
      setBootRetryNonce((n) => n + 1);
    }
  }, [
    runtimeUp,
    isActive,
    panelId,
    session,
    conversationDeleted,
    isConversationLocked,
    bootLoading,
    composerAuthScope,
    composerBootFailure,
    composerHistoryAccess,
  ]);
  useLayoutEffect(() => {
    syncComposerLayoutRef.current?.();
  }, [showComposerBootFailureBanner, bootLoading]);

  const syncDraftFromPeer = useCallback(({ value, updatedAt, forceAdopt = false } = {}, { allowFocusedTakeover = false } = {}) => {
    const stamp = Number(updatedAt) || 0;
    if (!panelId || stamp <= 0 || stamp <= draftChangedAtRef.current) return;
    if (!composerAccessRef.current?.scope) return;
    // C3: 绝不覆盖正处于 IME 组字态的编辑器！
    if (isComposerCurrentlyComposing()) return;
    // N2: 异步兄弟回推绝不打断/重置已聚焦的活跃编辑器（避免清空选区或取消插入中的引用 pill）；
    // 仅在非聚焦态或显式切回（allowFocusedTakeover=true）或用户显式选择覆盖（forceAdopt=true）时接管。
    if (!allowFocusedTakeover && !forceAdopt && isComposerCurrentlyFocused()) return;
    // N1-A + B1 + M2: 若本实例自身也有未落盘的脏草稿，且内容与兄弟不同，除非用户显式选择覆盖（forceAdopt=true），否则绝不静默覆盖丢弃！
    if (!forceAdopt && hasOwnDirtyComposerDraft()) {
      const localKey = getCurrentDraftSnapshotKey();
      let peerKey;
      try {
        // M2: 与 buildCurrentDraftValue 保持同一 createComposerDraft 口径，避免上传中附件 status 被 restoreComposerDraft 改写为 error 产生误判。
        const canonicalPeer = value && typeof value === "object"
          ? (() => {
              const d = createComposerDraft(value);
              return isComposerDraftEmpty(d) ? null : d;
            })()
          : value
            ? (() => {
                const d = restoreComposerDraft(value);
                return d && !isComposerDraftEmpty(d) ? d : null;
              })()
            : null;
        peerKey = JSON.stringify(canonicalPeer);
      } catch (_e) {
        peerKey = undefined;
      }
      if (typeof localKey !== "string" || typeof peerKey !== "string" || localKey !== peerKey) {
        return;
      }
      // 内容完全一致：只推进已落盘水位并清理防抖计时器，无需重置编辑器。
      if (draftWriteTimerRef.current) {
        window.clearTimeout(draftWriteTimerRef.current);
        draftWriteTimerRef.current = null;
      }
      draftChangedAtRef.current = Math.max(draftChangedAtRef.current, stamp);
      lastFlushedDraftAtRef.current = Math.max(lastFlushedDraftAtRef.current, stamp);
      diskBaselineStampRef.current = Math.max(diskBaselineStampRef.current, stamp);
      setDraftSaveNotice(null);
      return;
    }
    if (draftWriteTimerRef.current) {
      window.clearTimeout(draftWriteTimerRef.current);
      draftWriteTimerRef.current = null;
    }
    draftChangedAtRef.current = stamp;
    lastFlushedDraftAtRef.current = stamp;
    diskBaselineStampRef.current = Math.max(diskBaselineStampRef.current, stamp);
    draftConflictStampRef.current = 0;
    setDraftSaveNotice(null);
    // C2: 包裹 syncingDraftFromPeerRef，屏蔽真 MiniSlateComposer setDraftDocument/clear 同步触发的 scheduleComposerDraft 回写。
    syncingDraftFromPeerRef.current = true;
    try {
      if (value) {
        const draft = restoreComposerDraft(value);
        if (draft && !isComposerDraftEmpty(draft)) {
          refDataByKeyRef.current = new Map(draft.refs.map((ref) => [ref.key, ref]));
          latestComposerDocumentRef.current = draft.document;
          pendingAttachmentsForDraftRef.current = draft.attachments;
          replacePendingAttachments(draft.attachments);
          composerRef.current?.setDraftDocument?.(draft.document);
          try {
            const normDoc = composerRef.current?.getDocumentSnapshot?.() ?? draft.document;
            lastSyncedDraftDocJsonRef.current = JSON.stringify(normDoc || []);
          } catch (_e) {}
          const peerSnap = getCurrentDraftSnapshotKey();
          if (peerSnap && peerSnap !== "null") {
            lastNonEmptyDraftSnapshotKeyRef.current = peerSnap;
          }
          composerWasEmptyForDraftRef.current = false;
          return;
        }
      }
      const emptyDoc = [{ type: "paragraph", children: [{ text: "" }] }];
      refDataByKeyRef.current = new Map();
      latestComposerDocumentRef.current = emptyDoc;
      pendingAttachmentsForDraftRef.current = [];
      replacePendingAttachments([]);
      composerRef.current?.clear?.();
      try {
        const normDoc = composerRef.current?.getDocumentSnapshot?.() ?? emptyDoc;
        lastSyncedDraftDocJsonRef.current = JSON.stringify(normDoc || []);
      } catch (_e) {}
      lastNonEmptyDraftSnapshotKeyRef.current = "";
      composerWasEmptyForDraftRef.current = true;
    } finally {
      syncingDraftFromPeerRef.current = false;
    }
  }, [
    panelId,
    replacePendingAttachments,
    isComposerCurrentlyComposing,
    isComposerCurrentlyFocused,
    hasOwnDirtyComposerDraft,
    getCurrentDraftSnapshotKey,
  ]);

  const flushComposerDraftRef = useRef(flushComposerDraft);
  flushComposerDraftRef.current = flushComposerDraft;
  const syncDraftFromPeerRef = useRef(syncDraftFromPeer);
  syncDraftFromPeerRef.current = syncDraftFromPeer;
  const getCurrentDraftSnapshotKeyRef = useRef(getCurrentDraftSnapshotKey);
  getCurrentDraftSnapshotKeyRef.current = getCurrentDraftSnapshotKey;
  const hasOwnDirtyComposerDraftRef = useRef(hasOwnDirtyComposerDraft);
  hasOwnDirtyComposerDraftRef.current = hasOwnDirtyComposerDraft;

  const reportDraftSaveFailureRef = useRef(reportDraftSaveFailure);
  reportDraftSaveFailureRef.current = reportDraftSaveFailure;
  const buildCurrentDraftValueRef = useRef(buildCurrentDraftValue);
  buildCurrentDraftValueRef.current = buildCurrentDraftValue;

  const resolveAllOtherConflictDrafts = useCallback(() => {
    const accountScope = draftAccountScopeRef.current;
    const snapKey = getCurrentDraftSnapshotKey();
    const byKey = new Map();
    const liveSiblings = getConflictingSiblingDrafts(panelId, draftHostTokenRef.current, snapKey, accountScope);
    for (const s of liveSiblings) {
      if (s?.snapshotKey && s.snapshotKey !== snapKey) byKey.set(s.snapshotKey, s);
    }
    const backups = conflictBackupsState.length > 0
      ? conflictBackupsState
      : getComposerDraftConflictBackups(panelId, accountScope);
    for (const b of backups) {
      if (b?.value != null && b.snapshotKey && b.snapshotKey !== snapKey && !byKey.has(b.snapshotKey)) {
        byKey.set(b.snapshotKey, {
          value: b.value,
          snapshotKey: b.snapshotKey,
          preview: b.preview || extractComposerDraftPreviewText(b.value),
          sourceLabel: b.sourceLabel || "另一视图",
          updatedAt: b.updatedAt || 0,
          fromBackup: true,
        });
      }
    }
    return Array.from(byKey.values());
  }, [panelId, conflictBackupsState, getCurrentDraftSnapshotKey]);

  const resolveOtherConflictDraft = useCallback(
    () => resolveAllOtherConflictDrafts()[0] || null,
    [resolveAllOtherConflictDrafts],
  );

  const applyDraftLocallyForResolution = useCallback((draftObj) => {
    const restored = draftObj ? restoreComposerDraft(draftObj) : null;
    syncingDraftFromPeerRef.current = true;
    try {
      if (restored && !isComposerDraftEmpty(restored)) {
        refDataByKeyRef.current = new Map(restored.refs.map((ref) => [ref.key, ref]));
        latestComposerDocumentRef.current = restored.document;
        pendingAttachmentsForDraftRef.current = restored.attachments;
        replacePendingAttachments(restored.attachments);
        composerRef.current?.setDraftDocument?.(restored.document);
        try {
          const normDoc = composerRef.current?.getDocumentSnapshot?.() ?? restored.document;
          lastSyncedDraftDocJsonRef.current = JSON.stringify(normDoc || []);
        } catch (_e) {}
        const appliedSnap = getCurrentDraftSnapshotKeyRef.current?.();
        if (appliedSnap && appliedSnap !== "null") {
          lastNonEmptyDraftSnapshotKeyRef.current = appliedSnap;
        }
        composerWasEmptyForDraftRef.current = false;
      } else {
        const emptyDoc = [{ type: "paragraph", children: [{ text: "" }] }];
        refDataByKeyRef.current = new Map();
        latestComposerDocumentRef.current = emptyDoc;
        pendingAttachmentsForDraftRef.current = [];
        replacePendingAttachments([]);
        composerRef.current?.clear?.();
        try {
          const normDoc = composerRef.current?.getDocumentSnapshot?.() ?? emptyDoc;
          lastSyncedDraftDocJsonRef.current = JSON.stringify(normDoc || []);
        } catch (_e) {}
        lastNonEmptyDraftSnapshotKeyRef.current = "";
        composerWasEmptyForDraftRef.current = true;
      }
    } finally {
      syncingDraftFromPeerRef.current = false;
    }
  }, [replacePendingAttachments]);
  const applyDraftLocallyForResolutionRef = useRef(applyDraftLocallyForResolution);
  applyDraftLocallyForResolutionRef.current = applyDraftLocallyForResolution;

  /** R3-1 + R1 + P1-2 + P1-3 + B4 + Sec #2a/#2b/#2c: 无损合并当前草稿与全部未解决冲突副本；
   *  - mergeInFlightRef 阻止快速双击重入产生伪冲突；
   *  - 先用 overrideStamp + overrideValue 写盘，不投机篡改/回滚 draftChangedAtRef；
   *  - 除内存 pendingMergedBackupCleanupRef 外，对当前已合并段落按 "---" 分段去重，跨切会话/锁屏解锁/重载重试亦不重复拼接！ */
  const handleMergeConflictingDrafts = useCallback(async () => {
    const accountScope = draftAccountScopeRef.current;
    if (!panelId || !draftPersistEnabledRef.current) return;
    if (mergeInFlightRef.current) return;
    mergeInFlightRef.current = true;
    try {
      if (hasComposingSiblingForConversation(panelId, draftHostTokenRef.current, accountScope)) {
        const other = resolveOtherConflictDraft();
        setDraftNoticeCollapsed(false);
        reportDraftSaveFailure("draft-conflict-ime-blocked", 0, {
          preview: other?.preview || "",
          sourceLabel: other?.sourceLabel || "",
        });
        return;
      }
      const pendingCleanup =
        pendingMergedBackupCleanupRef.current &&
        pendingMergedBackupCleanupRef.current.conversationId === panelId &&
        pendingMergedBackupCleanupRef.current.accountScope === accountScope
          ? pendingMergedBackupCleanupRef.current
          : null;
      const alreadyMergedKeySet = new Set(pendingCleanup?.mergedKeys || []);

      const currentDraft = buildCurrentDraftValue(false);
      // Sec #2b: 按 "---" 分段提取当前已合并草稿的段落集合，即使跨切会话/锁屏解锁/重载丢失内存 ref 也能识别已包含副本、绝不重复拼接！
      const extractSegments = (draftObj) => {
        const restored = draftObj ? restoreComposerDraft(draftObj) : null;
        const doc = Array.isArray(restored?.document) ? restored.document : [];
        const segs = [];
        let buf = [];
        for (const p of doc) {
          const isSep =
            p &&
            p.type === "paragraph" &&
            Array.isArray(p.children) &&
            p.children.length === 1 &&
            !p.children[0]?.type &&
            String(p.children[0]?.text || "").trim() === "---";
          if (isSep) {
            if (buf.length > 0) {
              segs.push(JSON.stringify(buf));
              buf = [];
            }
          } else {
            buf.push(p);
          }
        }
        if (buf.length > 0) segs.push(JSON.stringify(buf));
        return {
          segs,
          refKeys: new Set((restored?.refs || []).map((r) => r?.key).filter(Boolean)),
          attIds: new Set((restored?.attachments || []).map((a) => a?.id).filter(Boolean)),
        };
      };
      const curInfo = extractSegments(currentDraft);
      const curSegSet = new Set(curInfo.segs);
      const isAlreadyContainedInCurrent = (draftObj) => {
        if (!currentDraft || isComposerDraftEmpty(currentDraft) || curInfo.segs.length === 0) return false;
        const otherInfo = extractSegments(draftObj);
        if (otherInfo.segs.length === 0) return false;
        const allSegsIn = otherInfo.segs.every((s) => curSegSet.has(s));
        const allRefsIn = Array.from(otherInfo.refKeys).every((k) => curInfo.refKeys.has(k));
        const allAttsIn = Array.from(otherInfo.attIds).every((id) => curInfo.attIds.has(id));
        return allSegsIn && allRefsIn && allAttsIn;
      };

      const others = resolveAllOtherConflictDrafts();
      const unmergedOthers = [];
      for (const o of others) {
        if (o?.snapshotKey && alreadyMergedKeySet.has(o.snapshotKey)) continue;
        if (o?.value != null && isAlreadyContainedInCurrent(o.value)) {
          if (o.snapshotKey) alreadyMergedKeySet.add(o.snapshotKey);
          continue;
        }
        unmergedOthers.push(o);
      }

      // B4 + Sec #2b: 所有备份均已包含在当前合并稿中（含主盘已成功、上次仅删备份失败或跨重载恢复）-> 直接清理备份，绝不重复拼接！
      if (alreadyMergedKeySet.size > 0 && unmergedOthers.length === 0) {
        if (hasOwnDirtyComposerDraft()) {
          const dirtyFlush = await flushComposerDraft(false, { forceOverwrite: true });
          if (!dirtyFlush?.ok) return;
        }
        const curKeyClean = getCurrentDraftSnapshotKey();
        if (curKeyClean && curKeyClean !== "null") alreadyMergedKeySet.add(curKeyClean);
        const cleanupKeys = Array.from(alreadyMergedKeySet);
        const clearRes = await removeComposerDraftConflictBackups({
          conversationId: panelId,
          accountScope,
          snapshotKeys: cleanupKeys,
          coreApi,
        });
        if (!clearRes.ok) {
          pendingMergedBackupCleanupRef.current = {
            conversationId: panelId,
            accountScope,
            mergedKeys: cleanupKeys,
          };
          reportDraftSaveFailure(clearRes.reason || "draft-io-error");
          return;
        }
        pendingMergedBackupCleanupRef.current = null;
        setConflictBackupsState(clearRes.entries || []);
        const curKeyAfter = getCurrentDraftSnapshotKey();
        const stillOthers = (clearRes.entries || []).filter((b) => b.snapshotKey !== curKeyAfter);
        if (stillOthers.length === 0) {
          setDraftSaveNotice(null);
          setDraftNoticeCollapsed(false);
          clearPendingDiscardConfirm();
        } else {
          reportDraftSaveFailure("draft-conflict", 0, {
            preview: stillOthers[0].preview || extractComposerDraftPreviewText(stillOthers[0].value),
            sourceLabel: stillOthers[0].sourceLabel || "另一视图",
          });
        }
        return;
      }

      if (unmergedOthers.length === 0) return;
      const mergedDoc = [];
      const mergedRefsMap = new Map();
      const mergedAttsMap = new Map();
      const appendDraft = (draftObj) => {
        const restored = draftObj ? restoreComposerDraft(draftObj) : null;
        const doc = Array.isArray(restored?.document) ? restored.document : [];
        if (doc.length > 0) {
          if (mergedDoc.length > 0) mergedDoc.push({ type: "paragraph", children: [{ text: "---" }] });
          mergedDoc.push(...doc);
        }
        for (const r of restored?.refs || []) {
          if (r?.key) mergedRefsMap.set(r.key, r);
        }
        for (const a of restored?.attachments || []) {
          if (a?.id) mergedAttsMap.set(a.id, a);
        }
      };
      if (currentDraft && !isComposerDraftEmpty(currentDraft)) {
        appendDraft(currentDraft);
      }
      let maxStamp = Math.max(draftChangedAtRef.current, draftConflictStampRef.current);
      const mergedKeys = new Set(alreadyMergedKeySet);
      const curKey = getCurrentDraftSnapshotKey();
      if (curKey && curKey !== "null") mergedKeys.add(curKey);
      for (const other of unmergedOthers) {
        if (other?.value != null) {
          appendDraft(other.value);
          if (other.snapshotKey) mergedKeys.add(other.snapshotKey);
          maxStamp = Math.max(maxStamp, Number(other.updatedAt) || 0);
        }
      }
      const mergedDraft = createComposerDraft({
        document: mergedDoc.length > 0 ? mergedDoc : [{ type: "paragraph", children: [{ text: "" }] }],
        refs: Array.from(mergedRefsMap.values()),
        attachments: Array.from(mergedAttsMap.values()),
      });
      const preMergeStamp = draftChangedAtRef.current;
      const preMergeSnapKey = curKey;
      const nextStamp = allocateComposerDraftTimestamp(maxStamp);
      // P1-3 #3 + B4: 传 overrideStamp，不提前改写 draftChangedAtRef；若失败，异步期间用户新编辑绝不被回滚或吞掉！
      const res = await flushComposerDraft(false, {
        forceOverwrite: true,
        overrideValue: mergedDraft,
        overrideStamp: nextStamp,
      });
      if (!res?.ok) {
        return;
      }
      if (panelIdRef.current !== panelId || draftAccountScopeRef.current !== accountScope) {
        return;
      }
      // B4 + Sec #2c: 若在途写盘期间用户继续编辑了当前输入框，绝不覆盖新编辑！把合并稿转存备份并检查落盘结果。
      if (draftChangedAtRef.current !== preMergeStamp || getCurrentDraftSnapshotKey() !== preMergeSnapKey) {
        const stashConcRes = await stashComposerDraftConflictBackups({
          conversationId: panelId,
          accountScope,
          items: [{ value: mergedDraft, updatedAt: res.updatedAt || nextStamp, sourceLabel: "合并结果" }],
          coreApi,
        });
        reportDraftSaveFailure(
          stashConcRes.ok ? "draft-conflict" : stashConcRes.reason || "draft-io-error",
          0,
          {
            preview: extractComposerDraftPreviewText(mergedDraft),
            sourceLabel: "合并结果",
          },
        );
        if (!stashConcRes.ok) {
          scheduleTransientDraftRetryRef.current?.();
        }
        return;
      }
      const finalMergedStamp = Number(res.updatedAt) || nextStamp;
      draftChangedAtRef.current = Math.max(draftChangedAtRef.current, finalMergedStamp);
      lastFlushedDraftAtRef.current = Math.max(lastFlushedDraftAtRef.current, finalMergedStamp);
      applyDraftLocallyForResolution(mergedDraft);
      clearPendingDiscardConfirm();
      const mergedKeysArr = Array.from(mergedKeys);
      const clearRes = await removeComposerDraftConflictBackups({
        conversationId: panelId,
        accountScope,
        snapshotKeys: mergedKeysArr,
        coreApi,
      });
      if (!clearRes.ok) {
        pendingMergedBackupCleanupRef.current = {
          conversationId: panelId,
          accountScope,
          mergedKeys: mergedKeysArr,
        };
        reportDraftSaveFailure(clearRes.reason || "draft-io-error");
        return;
      }
      pendingMergedBackupCleanupRef.current = null;
      setConflictBackupsState(clearRes.entries || []);
      const stillOthers = (clearRes.entries || []).filter((b) => b.snapshotKey !== JSON.stringify(mergedDraft));
      if (stillOthers.length === 0) {
        setDraftSaveNotice(null);
        setDraftNoticeCollapsed(false);
      } else {
        reportDraftSaveFailure("draft-conflict", 0, {
          preview: stillOthers[0].preview || extractComposerDraftPreviewText(stillOthers[0].value),
          sourceLabel: stillOthers[0].sourceLabel || "另一视图",
        });
      }
    } finally {
      mergeInFlightRef.current = false;
    }
  }, [
    panelId,
    coreApi,
    hasOwnDirtyComposerDraft,
    resolveAllOtherConflictDrafts,
    resolveOtherConflictDraft,
    buildCurrentDraftValue,
    getCurrentDraftSnapshotKey,
    applyDraftLocallyForResolution,
    flushComposerDraft,
    reportDraftSaveFailure,
    clearPendingDiscardConfirm,
  ]);

  /** R3-1 + R1 + P1-2 + B4: 可逆切换查看另一份冲突草稿（先将当前草稿安全追加进多条目备份列表，永不覆写已有其他备份或期间新编辑！）。 */
  const handleSwapToOtherConflictDraft = useCallback(async () => {
    const accountScope = draftAccountScopeRef.current;
    if (!panelId || !draftPersistEnabledRef.current) return;
    if (hasComposingSiblingForConversation(panelId, draftHostTokenRef.current, accountScope)) {
      const other = resolveOtherConflictDraft();
      setDraftNoticeCollapsed(false);
      reportDraftSaveFailure("draft-conflict-ime-blocked", 0, {
        preview: other?.preview || "",
        sourceLabel: other?.sourceLabel || "",
      });
      return;
    }
    const others = resolveAllOtherConflictDrafts();
    // LRU round-robin: pick the oldest distinct entry so repeated clicks cycle cleanly through 2, 3, ... N conflict drafts!
    const other = others.length > 0 ? others[others.length - 1] : null;
    if (!other || !other.value) return;
    const currentValue = buildCurrentDraftValue(false);
    const currentStamp = draftChangedAtRef.current || allocateComposerDraftTimestamp();
    const preSwapStamp = draftChangedAtRef.current;
    const preSwapSnapKey = getCurrentDraftSnapshotKey();
    if (currentValue != null) {
      const stashRes = await stashComposerDraftConflictBackups({
        conversationId: panelId,
        accountScope,
        items: [{ value: currentValue, updatedAt: currentStamp, sourceLabel: draftSourceLabel }],
        coreApi,
      });
      if (panelIdRef.current !== panelId || draftAccountScopeRef.current !== accountScope) return;
      setConflictBackupsState(stashRes.entries || []);
      if (!stashRes.ok) {
        reportDraftSaveFailure(stashRes.reason || "draft-io-error", 0, {
          preview: other.preview || "",
          sourceLabel: other.sourceLabel || "",
        });
        return;
      }
      // B4: 若在 stash 异步写盘期间用户输入了新内容，绝不覆盖新输入！
      if (draftChangedAtRef.current !== preSwapStamp || getCurrentDraftSnapshotKey() !== preSwapSnapKey) {
        return;
      }
    }
    clearPendingDiscardConfirm();
    pendingMergedBackupCleanupRef.current = null;
    applyDraftLocallyForResolution(other.value);
    draftChangedAtRef.current = allocateComposerDraftTimestamp(Math.max(currentStamp, other.updatedAt || 0));
    lastFlushedDraftAtRef.current = Math.min(lastFlushedDraftAtRef.current, draftChangedAtRef.current - 1);
    setDraftNoticeCollapsed(false);
    reportDraftSaveFailure("draft-conflict", 0, {
      preview: extractComposerDraftPreviewText(currentValue),
      sourceLabel: draftSourceLabel,
    });
  }, [
    panelId,
    coreApi,
    draftSourceLabel,
    resolveAllOtherConflictDrafts,
    resolveOtherConflictDraft,
    buildCurrentDraftValue,
    getCurrentDraftSnapshotKey,
    applyDraftLocallyForResolution,
    reportDraftSaveFailure,
    clearPendingDiscardConfirm,
  ]);

  const handleRetryOrKeepDraftSave = useCallback(async () => {
    const accountScope = draftAccountScopeRef.current;
    if (!panelId) return;
    if (draftSaveNotice?.reason === "draft-read-io-error" && !draftPersistEnabledRef.current) {
      draftReadFailedRef.current = false;
      setDraftReadRetryNonce((n) => n + 1);
      return;
    }
    if (!draftPersistEnabledRef.current) return;
    // B4: 若上一次合并仅因备份删除失败而停在 draft-io-error，直接复用幂等备份清理而不破坏任何未合并副本。
    const pendingCleanup =
      pendingMergedBackupCleanupRef.current &&
      pendingMergedBackupCleanupRef.current.conversationId === panelId &&
      pendingMergedBackupCleanupRef.current.accountScope === accountScope
        ? pendingMergedBackupCleanupRef.current
        : null;
    if (
      pendingCleanup &&
      (draftSaveNotice?.reason === "draft-io-error" ||
        draftSaveNotice?.reason === "draft-flush-failed" ||
        draftSaveNotice?.reason === "draft-flush-rejected")
    ) {
      await handleMergeConflictingDrafts();
      return;
    }
    const others = resolveAllOtherConflictDrafts();
    const isConflict =
      draftSaveNotice?.reason === "draft-conflict" ||
      draftSaveNotice?.reason === "draft-conflict-ime-blocked" ||
      draftSaveNotice?.reason === "draft-timestamp-conflict" ||
      others.length > 0;
    if (isConflict) {
      // R3-2: 若另一视图正在 IME 组字，拒绝强制覆盖，避免 compositionend 反覆写！
      if (hasComposingSiblingForConversation(panelId, draftHostTokenRef.current, accountScope)) {
        const other = others[0] || null;
        clearPendingDiscardConfirm();
        setDraftNoticeCollapsed(false);
        reportDraftSaveFailure("draft-conflict-ime-blocked", 0, {
          preview: other?.preview || "",
          sourceLabel: other?.sourceLabel || "",
        });
        return;
      }
      const currentOtherKeys = others.map((o) => o.snapshotKey).filter(Boolean);
      const hasUnseenConflictSinceArmed =
        Boolean(pendingDiscardConfirm) &&
        (!armedDiscardKeysRef.current ||
          currentOtherKeys.some((k) => !armedDiscardKeysRef.current.has(k)));
      // P2-2 + 二次确认防误删：武装期间若出现用户未见过的新冲突副本，立即重置武装态并更新提示，绝不一击丢弃！
      if (hasUnseenConflictSinceArmed) {
        clearPendingDiscardConfirm();
        const unseen = others.find((o) => o.snapshotKey && !armedDiscardKeysRef.current?.has(o.snapshotKey)) || others[0];
        reportDraftSaveFailure("draft-conflict", 0, {
          preview: unseen?.preview || "",
          sourceLabel: unseen?.sourceLabel || "另一视图",
        });
        return;
      }
      // P2-2: 破坏性丢弃必须经过原位二次确认（首击锁定当前已知冲突集合并切为「确认丢弃」，4s 超时自动复原；二次点击才执行删除）。
      if (others.length > 0 && !pendingDiscardConfirm) {
        armedDiscardKeysRef.current = new Set(currentOtherKeys);
        setPendingDiscardConfirm(true);
        if (draftDiscardConfirmTimerRef.current) window.clearTimeout(draftDiscardConfirmTimerRef.current);
        draftDiscardConfirmTimerRef.current = window.setTimeout(() => {
          draftDiscardConfirmTimerRef.current = null;
          armedDiscardKeysRef.current = null;
          setPendingDiscardConfirm(false);
        }, 4000);
        return;
      }
      const confirmedDiscardKeys = new Set(armedDiscardKeysRef.current || currentOtherKeys);
      clearPendingDiscardConfirm();
      const preKeepStamp = draftChangedAtRef.current;
      const preKeepSnapKey = getCurrentDraftSnapshotKey();
      const keepStamp = allocateComposerDraftTimestamp(
        Math.max(draftChangedAtRef.current, draftConflictStampRef.current),
      );
      const res = await flushComposerDraft(false, { forceOverwrite: true, overrideStamp: keepStamp });
      if (res?.ok) {
        if (panelIdRef.current !== panelId || draftAccountScopeRef.current !== accountScope) return;
        const finalKeepStamp = Number(res.updatedAt) || keepStamp;
        const userEditedDuringKeep =
          draftChangedAtRef.current !== preKeepStamp || getCurrentDraftSnapshotKey() !== preKeepSnapKey;
        if (userEditedDuringKeep) {
          // 异步写盘期间（含未来时钟重试）若用户键入新内容，确保新编辑时间戳严格高于已落盘水位，绝不被吞！
          if (draftChangedAtRef.current <= finalKeepStamp) {
            draftChangedAtRef.current = allocateComposerDraftTimestamp(finalKeepStamp);
          }
          if (draftWriteTimerRef.current) window.clearTimeout(draftWriteTimerRef.current);
          draftWriteTimerRef.current = window.setTimeout(() => { void flushComposerDraftRef.current?.(); }, 600);
        } else {
          draftChangedAtRef.current = Math.max(draftChangedAtRef.current, finalKeepStamp);
        }
        if (preKeepSnapKey && preKeepSnapKey !== "null") confirmedDiscardKeys.add(preKeepSnapKey);
        // 仅精准删除用户确认过的冲突键集合，绝不盲清空异步期间新到的未见备份！
        const clearRes =
          confirmedDiscardKeys.size > 0
            ? await removeComposerDraftConflictBackups({
                conversationId: panelId,
                accountScope,
                snapshotKeys: Array.from(confirmedDiscardKeys),
                coreApi,
              })
            : await clearComposerDraftConflictBackup(panelId, coreApi, accountScope);
        if (!clearRes.ok) {
          reportDraftSaveFailure(clearRes.reason || "draft-io-error");
          return;
        }
        const remEntries = clearRes.entries || [];
        setConflictBackupsState(remEntries);
        const curSnapAfter = getCurrentDraftSnapshotKey();
        const remOthers = remEntries.filter((b) => b.snapshotKey !== curSnapAfter);
        if (remOthers.length === 0 && draftChangedAtRef.current === Math.max(preKeepStamp, finalKeepStamp)) {
          setDraftSaveNotice(null);
          setDraftNoticeCollapsed(false);
        } else if (remOthers.length > 0) {
          reportDraftSaveFailure("draft-conflict", 0, {
            preview: remOthers[0].preview || extractComposerDraftPreviewText(remOthers[0].value),
            sourceLabel: remOthers[0].sourceLabel || "另一视图",
          });
        }
      }
      return;
    }
    // M1: 针对旧主进程（忽略 detailed:true 返回布尔 false 的 stale-timestamp 场景）与瞬态盘错，
    // 显式「重试保存」时推进单调时间戳后再试（仍走统一双脏冲突校验，绝不越权覆盖脏兄弟）。
    draftChangedAtRef.current = allocateComposerDraftTimestamp(
      Math.max(draftChangedAtRef.current, draftConflictStampRef.current),
    );
    clearDraftAutoRetry();
    await flushComposerDraft(false);
  }, [
    panelId,
    coreApi,
    draftSaveNotice,
    pendingDiscardConfirm,
    resolveAllOtherConflictDrafts,
    handleMergeConflictingDrafts,
    getCurrentDraftSnapshotKey,
    flushComposerDraft,
    reportDraftSaveFailure,
    clearDraftAutoRetry,
    clearPendingDiscardConfirm,
  ]);

  /** 注册到渲染层草稿协调器：showDocument 跨视图切回（可能卸载 ProjectChatDock）前可先 await 全部防抖草稿落盘，
   *  并把更新同步给同对话的其他实例（如后台已挂载的 ChatTab 副本），避免末尾字符丢失或被旧副本覆盖。 */
  useEffect(() => {
    if (!panelId) return undefined;
    return registerComposerDraftHost({
      token: draftHostTokenRef.current,
      getConversationId: () => panelId,
      getAccountScope: () => draftAccountScopeRef.current,
      getCoreApi: () => coreApi,
      getSourceLabel: () => draftSourceLabel,
      getDraftValue: () => buildCurrentDraftValueRef.current?.(false) ?? null,
      flush: () => flushComposerDraftRef.current?.(),
      syncFromPeer: (peer) => syncDraftFromPeerRef.current?.(peer),
      isComposing: () => isComposerCurrentlyComposing(),
      hasDirtyDraft: () => Boolean(hasOwnDirtyComposerDraftRef.current?.()),
      getDraftChangedAt: () => draftChangedAtRef.current,
      getDraftSnapshotKey: () => getCurrentDraftSnapshotKeyRef.current?.(),
      onConflictBackupsChanged: (entries) => {
        if (panelIdRef.current !== panelId || isConversationLockedRef.current) return;
        const list = Array.isArray(entries) ? entries : [];
        setConflictBackupsState(list);
        const curKey = getCurrentDraftSnapshotKeyRef.current?.();
        const others = list.filter((b) => b.value != null && b.snapshotKey !== curKey);
        if (armedDiscardKeysRef.current && others.some((b) => b.snapshotKey && !armedDiscardKeysRef.current.has(b.snapshotKey))) {
          clearPendingDiscardConfirm();
        }
        if (others.length > 0) {
          reportDraftSaveFailureRef.current?.("draft-conflict", 0, {
            preview: others[0].preview || extractComposerDraftPreviewText(others[0].value),
            sourceLabel: others[0].sourceLabel || "另一视图",
          });
        }
      },
      onDraftConflict: (reason) => {
        if (isConversationLockedRef.current) return;
        // B1 + M1: 发生双脏冲突时立刻暂停排队中的自动防抖写盘并展示明确非阻塞提示（附另一视图预览），保留双方内容。
        if (draftWriteTimerRef.current) {
          window.clearTimeout(draftWriteTimerRef.current);
          draftWriteTimerRef.current = null;
        }
        const curKey = getCurrentDraftSnapshotKeyRef.current?.();
        const scope = draftAccountScopeRef.current;
        const liveOthers = getConflictingSiblingDrafts(panelId, draftHostTokenRef.current, curKey, scope);
        const backupOthers = getComposerDraftConflictBackups(panelId, scope).filter((b) => b.snapshotKey !== curKey);
        if (
          armedDiscardKeysRef.current &&
          [...liveOthers, ...backupOthers].some((b) => b?.snapshotKey && !armedDiscardKeysRef.current.has(b.snapshotKey))
        ) {
          clearPendingDiscardConfirm();
        }
        const other = liveOthers[0] || backupOthers[0];
        const effReason = reason || "draft-conflict";
        reportDraftSaveFailureRef.current?.(effReason, 0, {
          preview: other?.preview || "",
          sourceLabel: other?.sourceLabel || "",
        });
        if (
          effReason === "draft-io-error" ||
          effReason === "draft-flush-failed" ||
          effReason === "draft-flush-rejected"
        ) {
          scheduleTransientDraftRetryRef.current?.();
        }
      },
      clearDraftNotice: () => {
        draftConflictStampRef.current = 0;
        clearDraftAutoRetry();
        clearPendingDiscardConfirm();
        setDraftSaveNotice(null);
        setDraftNoticeCollapsed(false);
      },
      markSyncedAt: (syncedAt, expectedStamp = null, expectedKey = null) => {
        const stamp = Number(syncedAt) || 0;
        if (stamp <= 0) return false;
        // M2: 仅当异步写盘期间本实例 stamp 与归一化草稿快照均未变化时才允许清计时器并清脏；
        // 若期间产生并发新编辑，绝不清脏或丢弃防抖！
        if (expectedStamp != null && draftChangedAtRef.current !== expectedStamp) {
          return false;
        }
        if (typeof expectedKey === "string") {
          const curKey = getCurrentDraftSnapshotKeyRef.current?.();
          if (curKey !== expectedKey) {
            return false;
          }
        }
        if (draftWriteTimerRef.current) {
          window.clearTimeout(draftWriteTimerRef.current);
          draftWriteTimerRef.current = null;
        }
        draftChangedAtRef.current = Math.max(draftChangedAtRef.current, stamp);
        lastFlushedDraftAtRef.current = Math.max(lastFlushedDraftAtRef.current, stamp);
        diskBaselineStampRef.current = Math.max(diskBaselineStampRef.current, stamp);
        clearDraftAutoRetry();
        clearPendingDiscardConfirm();
        setDraftSaveNotice(null);
        setDraftNoticeCollapsed(false);
        return true;
      },
    });
  }, [panelId, coreApi, draftSourceLabel, isComposerCurrentlyComposing, clearDraftAutoRetry, clearPendingDiscardConfirm]);

  /** 切走当前对话（isActive true→false）：立刻 flush 一次草稿；切回（false→true）时若兄弟实例刚 flush 了更新草稿则同步接管。 */
  const wasActiveForDraftRef = useRef(isActive);
  useEffect(() => {
    const scope = draftAccountScopeRef.current;
    if (wasActiveForDraftRef.current && !isActive) {
      void flushComposerDraft();
    } else if (!wasActiveForDraftRef.current && isActive && panelId && composerConversationAccessible) {
      const peer = getLatestFlushedComposerDraft(panelId, scope);
      if (peer && peer.updatedAt > draftChangedAtRef.current) {
        syncDraftFromPeer(peer, { allowFocusedTakeover: true });
      }
      const backups = getComposerDraftConflictBackups(panelId, scope);
      const curKey = getCurrentDraftSnapshotKeyRef.current?.();
      const others = backups.filter((b) => b.value != null && b.snapshotKey !== curKey);
      if (others.length > 0) {
        setConflictBackupsState(backups);
        reportDraftSaveFailureRef.current?.("draft-conflict", 0, {
          preview: others[0].preview || extractComposerDraftPreviewText(others[0].value),
          sourceLabel: others[0].sourceLabel || "另一视图",
        });
      }
    }
    wasActiveForDraftRef.current = isActive;
  }, [isActive, panelId, composerConversationAccessible, flushComposerDraft, syncDraftFromPeer]);

  /** 卸载时把待写草稿落盘（冲突时自动转存至可恢复冲突列表，也清掉 debounce/auto-retry/confirm 计时器）。 */
  useEffect(() => () => {
    clearDraftAutoRetry();
    clearPendingDiscardConfirm();
    void flushComposerDraft(false, { isUnmounting: true });
  }, [flushComposerDraft, clearDraftAutoRetry, clearPendingDiscardConfirm]);

  /**
   * 「跟随贴底」意图的唯一翻转处（读者是上面那个贴底 useLayoutEffect 里的 autoFollowRef）。
   *
   * 判据是用户手势方向，不是当前距底多少：
   *   · wheel / 触摸 / 上翻键 往上 → 立刻停跟随，并掐断在飞的 smooth 跟随动画
   *     （不掐的话动画会继续把 scrollTop 拉回底部，用户这一下白滚）；
   *   · scroll 事件里「向上且已明显离底」→ 停跟随。这条兜住拖滚动条——Blink 不把滚动条上的
   *     鼠标事件派发给 DOM，wheel/pointer 都收不到，只能从滚动量反推。程序滚动只会往下走
   *     （跟随贴底 / prepend 锚点恢复），所以「往上」必是用户；scrollHeight 变化的那一拍跳过，
   *     那是内容增删引起的 scroll anchoring 补偿 / 触底夹取，不是用户意图。
   *   · 回到底部 → 恢复跟随。但刚做过上滚手势的 REARM_GRACE_MS 内不恢复：触控板一小步才几 px，
   *     不设这个宽限就会「退一步→仍判在底部→恢复跟随→下个 token 拉回去」，用户永远滚不上去。
   */
  useEffect(() => {
    const el = chatAreaRef.current;
    if (!el) return undefined;

    const AT_BOTTOM_EPS = 8;       // 视作「就在底部」的距底像素
    const AWAY_MIN = 8;            // 判「已离底」的最小距底像素
    const UP_MIN = 4;              // 判「向上滚」的最小位移（滤掉亚像素抖动）
    const REARM_GRACE_MS = 400;    // 上滚手势后多久内不恢复跟随

    let lastTop = el.scrollTop;
    let lastH = el.scrollHeight;
    let lastUserUpAt = 0;
    let touchY = 0;

    /** 用户明确要往上看：停跟随 + 掐断在飞的跟随动画 */
    const stopFollow = () => {
      scrollFocusPendingRef.current = false;
      scrollToBottomPendingRef.current = false;
      lastUserUpAt = Date.now();
      if (!autoFollowRef.current) return;
      autoFollowRef.current = false;
      // 设成当前位置即可取消 Blink 的 programmatic smooth 动画；本次 wheel 的默认滚动随后照常生效
      el.scrollTo({ top: el.scrollTop, behavior: "auto" });
    };

    const onWheel = (e) => {
      if (e.deltaY !== 0) recommendationsScrollRef.current?.noteUserGesture?.(Date.now());
      if (e.deltaY < 0) stopFollow();
      else if (e.deltaY > 0 && !scrollComposingRef.current) {
        scrollFocusPendingRef.current = true;
        focusComposerAtBottom();
      }
    };
    const onTouchStart = (e) => {
      touchY = e.touches?.[0]?.clientY ?? 0;
      recommendationsScrollRef.current?.noteUserGesture?.(Date.now());
    };
    const onTouchMove = (e) => {
      const y = e.touches?.[0]?.clientY ?? 0;
      if (Math.abs(y - touchY) > 1) recommendationsScrollRef.current?.noteUserGesture?.(Date.now());
      if (y > touchY + 2) stopFollow(); // 手指下滑 = 内容上滚
      if (y < touchY - 2 && !scrollComposingRef.current) scrollFocusPendingRef.current = true;
      touchY = y;
    };
    const onKeyDown = (e) => {
      // ArrowUp 改由下方平台箭头滚动 handler 接管（它自己置 autoFollowRef=false），此处不再监听，避免双重触发。
      if (e.key === "PageUp" || e.key === "Home") {
        recommendationsScrollRef.current?.noteUserGesture?.(Date.now());
        stopFollow();
      } else if (e.key === "PageDown" || e.key === "End") {
        recommendationsScrollRef.current?.noteUserGesture?.(Date.now());
      }
    };
    const onScroll = () => {
      const top = el.scrollTop;
      const h = el.scrollHeight;
      const prevTop = lastTop;
      const prevH = lastH;
      lastTop = top;
      lastH = h;
      const recScrollCtrl = recommendationsScrollRef.current;
      if (recScrollCtrl?.onScroll) {
        const nextRecScroll = recScrollCtrl.onScroll({
          scrollTop: top,
          scrollHeight: h,
          clientHeight: el.clientHeight,
          now: Date.now(),
          // Streaming alone is not a scroll operation. Its follow/snap paths
          // mark their own programmatic scrolls, which a fresh gesture can interrupt.
          suppressed: Boolean(
            bootLoadingRef.current ||
            loadingOlderRef.current ||
            olderScrollRestoreRef.current ||
            suppressAutoScrollOnceRef.current ||
            scrollToBottomPendingRef.current,
          ),
        });
        if (nextRecScroll?.changed) {
          setRecommendationsScrollHidden(Boolean(nextRecScroll.collapsed));
        }
      }
      const dist = h - top - el.clientHeight;
      if (dist <= AT_BOTTOM_EPS) {
        // Scrollbar dragging has no DOM pointer event. A downward return while
        // follow is off is user scrolling; automatic initial/message snaps are not.
        if (!autoFollowRef.current && h === prevH && top > prevTop && !scrollComposingRef.current)
          scrollFocusPendingRef.current = true;
        focusComposerAtBottom();
        if (Date.now() - lastUserUpAt > REARM_GRACE_MS) autoFollowRef.current = true;
        return;
      }
      if (h === prevH && top < prevTop - UP_MIN && dist > AWAY_MIN) {
        autoFollowRef.current = false;
      }
    };

    const onScrollEnd = () => {
      focusComposerAtBottom();
      if (scrollToBottomPendingRef.current && isActiveRef.current && !scrollComposingRef.current) {
        // A cancelled first step or changing message heights may end a smooth
        // scroll short. Retarget the measured bottom, never assume a duration.
        noteRecommendationsProgrammaticScroll(450);
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      } else {
        scrollFocusPendingRef.current = false;
        if (
          autoFollowRef.current &&
          !olderScrollRestoreRef.current &&
          !suppressAutoScrollOnceRef.current &&
          el.scrollHeight - el.clientHeight - el.scrollTop > 0.5
        ) {
          noteRecommendationsProgrammaticScroll(250);
          el.scrollTop = el.scrollHeight;
        }
      }
    };
    el.addEventListener("scrollend", onScrollEnd);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scrollend", onScrollEnd);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("scroll", onScroll);
    };
    // showWelcomeChrome 翻 false 那次才有 .chat-area-scroll 这个 DOM，须重跑挂上监听
  }, [panelId, showWelcomeChrome, focusComposerAtBottom]);

  /**
   * Mac Option+↑/↓ 滚动消息区（包括输入框焦点），Shift 加速；裸箭头保留编辑。
   * Windows 保持原有非编辑区箭头映射。跳 100px / Shift 快跳 400px，350ms 双击 ↓ 到底。
   *
   * 约束：macOS 在 Cmd 按住时会吞掉箭头的 keyup，但浏览器 key-repeat 正常触发。
   * 因此 repeat 事件是"键仍被按住"的唯一证据，用它驱动并维持连贯滚动：
   *   · 单击（无 repeat）        → smooth 跳一次（松箭头不会进入连滚）
   *   · 按住（repeat 到达）      → rAF 时间基匀速连滚（任意刷新率/key-repeat 速度都稳）
   *   · 松箭头（repeat 停）      → 自适应心跳超时后停（无需 keyup）
   *   · 350ms 内两次单击 ↓        → 滚到底 + 恢复跟随
   *   · 松 Cmd / 失焦            → 立即停
   */
  useEffect(() => {
    if (!isActive) return undefined;

    const DBL_TAP_MS = 350;        // 两次单击 ↓ 触发"到底"的窗口
    const JUMP_PX = 100;           // 单击跳距
    const JUMP_PX_FAST = 400;      // Shift 单击跳距
    const HOLD_V = 1080;           // 连滚速度 px/秒（≈18px@60fps）
    const HOLD_V_FAST = 3240;      // Shift 连滚速度 px/秒（≈54px@60fps）
    const FIRST_GRACE_MS = 250;    // 收到首个 repeat 后、撑到第二个 repeat 的宽限
    const DEADLINE_MIN = 120;      // 心跳超时下限（key-repeat 很快时）
    const DEADLINE_MAX = 500;      // 心跳超时上限（key-repeat 很慢时，封顶让松手别太迟）

    let activeKey = null;          // 当前方向键（决定滚动方向），null = 未滚
    let raf = 0;
    let lastRepeatTime = 0;        // 上一次 repeat 时间，0 = 尚未收到
    let stopDeadline = 0;          // 超过此刻无新 repeat → 视为松手
    let lastFrameT = 0;            // 上一帧 rAF 时间戳（时间基匀速用）
    let acc = 0;                   // 亚像素累加，避免取整丢速
    let lastDownTapTime = 0;       // 上一次单击 ↓ 的时间（双击检测）
    let shiftHeld = false;

    const stop = () => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      activeKey = null;
      lastRepeatTime = 0;
      lastFrameT = 0;
      acc = 0;
    };

    const frame = (t) => {
      if (scrollComposingRef.current || !isActiveRef.current) { stop(); return; }
      if (!activeKey) { raf = 0; return; }
      if (Date.now() > stopDeadline) { stop(); return; }
      const el = chatAreaRef.current;
      if (!el) { raf = 0; return; }
      const dt = lastFrameT ? Math.min(50, t - lastFrameT) : 16;
      lastFrameT = t;
      const v = shiftHeld ? HOLD_V_FAST : HOLD_V;
      acc += (activeKey === 'ArrowUp' ? -1 : 1) * v * (dt / 1000);
      const whole = Math.trunc(acc);
      if (whole !== 0) { el.scrollBy({ top: whole, behavior: 'auto' }); acc -= whole; }
      raf = requestAnimationFrame(frame);
    };

    const onKeyDown = (e) => {
      if (!isActiveRef.current) return;
      if (e.key === 'Shift') { shiftHeld = true; return; }
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      if (e.isComposing || e.keyCode === 229 || scrollComposingRef.current) { stop(); return; }
      if (isWorkspaceNavModifier(e)) return;
      if (isMac()) {
        if (!e.altKey || e.metaKey || e.ctrlKey) return;
      } else {
        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      shiftHeld = e.shiftKey;

      const el = chatAreaRef.current;
      if (!el) return;
      const now = Date.now();
      // 键盘上滚同样是「我要往上看」：停掉流式跟随。这里显式置位而不指望 scroll 事件那条兜底规则——
      // 它走的是程序 scrollBy，流式期间 scrollHeight 每拍都在变，那条规则会被「高度变了就跳过」滤掉。
      if (e.key === 'ArrowUp') {
        recommendationsScrollRef.current?.noteUserGesture?.(now);
        autoFollowRef.current = false;
        scrollFocusPendingRef.current = false;
        lastDownTapTime = 0;
        scrollToBottomPendingRef.current = false;
      } else {
        recommendationsScrollRef.current?.noteUserGesture?.(now);
        scrollFocusPendingRef.current = true;
        focusComposerAtBottom();
      }

      // ── 按住中的 repeat：键仍被按下的唯一证据 → 驱动/维持连滚 ──
      if (e.repeat) {
        const interval = lastRepeatTime ? now - lastRepeatTime : 0;
        lastRepeatTime = now;
        stopDeadline = now + (interval > 0
          ? Math.min(DEADLINE_MAX, Math.max(DEADLINE_MIN, interval * 2.2))
          : FIRST_GRACE_MS);
        activeKey = e.key;                 // 支持按住中切换方向
        if (!raf) {
          lastDownTapTime = 0;             // 进入连滚 → 取消双击配对，避免误触
          lastFrameT = 0;
          raf = requestAnimationFrame(frame);
        }
        return;
      }

      // ── 首次按下 (e.repeat === false) ──

      // 双击 ↓ → 到底
      if (e.key === 'ArrowDown' && lastDownTapTime && now - lastDownTapTime < DBL_TAP_MS) {
        lastDownTapTime = 0;
        stop();
        scrollToBottomPendingRef.current = true;
        scrollFocusPendingRef.current = true;
        autoFollowRef.current = true; // 主动到底 = 重新跟随流式
        if (recommendationsScrollRef.current?.expand?.(now)) {
          setRecommendationsScrollHidden(false);
        }
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        focusComposerAtBottom();
        return;
      }

      activeKey = e.key;
      if (e.key === 'ArrowDown') lastDownTapTime = now;

      // 单击跳（smooth）。若此后键仍按住，repeat 会自然接管为连滚。
      const dist = (e.shiftKey ? JUMP_PX_FAST : JUMP_PX) * (e.key === 'ArrowUp' ? -1 : 1);
      el.scrollBy({ top: dist, behavior: 'smooth' });
    };

    const onKeyUp = (e) => {
      if (e.key === 'Shift') { shiftHeld = false; return; }
      if (e.key === 'Meta' || e.key === 'Control') {
        stop(); lastDownTapTime = 0;
        scrollFocusPendingRef.current = false;
        scrollToBottomPendingRef.current = false;
        return;
      }
      if (isMac() && e.key === 'Alt') { stop(); lastDownTapTime = 0; return; }
      // 非 macOS+Cmd 场景下箭头 keyup 会正常触发 → 立即停
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { stop(); return; }
      if (isMac() ? !e.altKey : (!e.metaKey && !e.ctrlKey)) stop();
    };
    const onBlur = () => { stop(); lastDownTapTime = 0; scrollFocusPendingRef.current = false; scrollToBottomPendingRef.current = false; };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      stop();
    };
  }, [isActive, panelId, focusComposerAtBottom]);

  /* ===================== /B1 welcome chrome ===================== */

  const openCocoderPortForward = useCallback(() => {
    openPortForwardDialog({ initialDeviceIds: [...new Set(cocoderRoots.map((root) => root.deviceId).filter(Boolean))] });
  }, [cocoderRoots]);
  const cocoderPortIndicator = useMemo(() => <CocoderPortIndicator visible={isActive} />, [isActive]);
  const cocoderTreeHeader = useMemo(() => (
    <SidebarModeSwitcher
      mode={chatLayoutMode}
      onSelectMode={switchLeftPaneMode}
      activeModes={activeLeftPaneModes}
    />
  ), [chatLayoutMode, switchLeftPaneMode, activeLeftPaneModes]);

  if (showWelcomeChrome) {
    return (
      <ConversationReferencesProvider api={conversationRefsApi}>
      <FlowDocItemMetaProvider conversationId="" fetchItemName={fetchFlowDocItemName}>
        <div
          ref={emptyStageRef}
          className="chat-empty-stage"
          onKeyDownCapture={handleWelcomeTabCapture}
        >
          <h1 className="welcome-title">Hi, {welcomeUserId || "用户"}</h1>
          <p className="welcome-subtitle">
            这里是 {(welcomeAgentLabel || "").trim() || "Flops"}。输入第一句话开始对话。
          </p>
          <PendingImageAttachmentsRow
            items={pendingAttachments}
            onRemove={handleRemoveAttachment}
            onAnnotateImage={handleUpdateAnnotatedAttachment}
            active={isActive}
            className="attachment-row-empty"
          />
          <DirectSubagentComposerBar controller={directSubagent} />
          <ComposerAutoOpenPackagesHint
            packages={pendingAutoOpenPackages}
            className="composer-auto-open-hint--empty"
          />
          <div className="composer-empty-row">
            <DesktopChatComposerPill
              composerRef={composerRef}
              coreApi={coreApi}
              directSubagent={directSubagent}
              fetchDevices={fetchDirectDevicesDesktop}
              localDeviceId={session?.device_id || ""}
              defaultExecutorId={toolCardDefaultExecutorId || ""}
              onSlashSkillMatchChange={setHasMatchingSlashSkills}
              onComposerChange={handleComposerChange}
              onSubmit={stableSendForComposer}
              onComposerKeyDown={handleComposerKeyDown}
              loading={loading}
              canSend={canSend}
              disabled={loading}
              textareaDisabled={false}
              attachmentInputRef={attachmentInputRef}
              onAttachmentSelected={handleAttachmentSelected}
              getAuthHeaders={getAuthHeaders}
              token={session?.access_token || ""}
              serverBaseUrl={session?.server_base_url || ""}
              flowdocTxBase={cowriterFlowdocTxBase}
              getConversationId={getConversationIdForFlowdocPick}
              getKConvWire={getCurrentConversationKConvWire}
              conversationTitleById={conversationTitleById}
              agentDisplayName={agentComposerDisplayLabel}
              onPickFlowDocRef={handlePickFlowDocRef}
              onOpenCoplanner={handleOpenCoplannerFromComposer}
              onOpenCocoder={handleOpenCocoderFromComposer}
              onOpenCobrowser={handleOpenCobrowserFromComposer}
              onPasteText={onComposerPasteText}
              placeholder={
                composerStatus.hasSkill ? "追加内容（可选）…" : "输入你的第一句话..."
              }
              showStopButton={false}
              className="composer-centered"
              onSlideLockRealtimeCall={realtimeComposer ? handleSlideLockRealtimeForPanel : null}
              realtimeCallLiveHere={realtimeCallLiveHere}
              realtimeCallMuted={realtimeCallMutedHere}
              onToggleRealtimeMute={realtimeComposer?.onToggleMute || null}
            />
            <button
              type="button"
              className="composer-empty-history-btn"
              onClick={() => welcomeOpenHistory?.()}
              title="历史对话"
              aria-label="历史对话"
              style={{ position: "relative" }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 6h13" />
                <path d="M8 12h13" />
                <path d="M8 18h13" />
                <path d="M3 6h.01" />
                <path d="M3 12h.01" />
                <path d="M3 18h.01" />
              </svg>
              {welcomeCmdBadgeVisible ? (
                <span className="conversation-tab-cmd-badge" data-sidebar-cmd-badge="`" aria-hidden="true">
                  `
                </span>
              ) : null}
            </button>
          </div>
          <div className="chat-composer-model-agent-row chat-empty-model-agent-row">
            <ModelPicker
              menuRef={modelMenuRef}
              isOpen={modelMenuOpen}
              onOpenChange={setModelMenuOpen}
              selectedModel={selectedModel}
              selectedModelLabel={selectedModelLabel}
              options={effectiveModelOptions}
              modelPriceReference={modelPriceReference}
              showCapabilities={false}
              modelCapabilitiesMap={modelCapabilities}
              modelThinkingStrengthsMap={modelThinkingStrengths}
              showModelPriceInDropdown={showModelPriceInDropdown}
              onSelect={handleSelectModel}
              extraClassName="model-row-empty"
            />
            <ThinkingStrengthPicker
              options={currentModelThinkingOptions}
              value={thinkingStrength}
              onChange={setThinkingStrength}
              speedOptions={currentModelSpeedOptions}
              speedValue={speedPreference}
              onSpeedChange={setSpeedPreference}
              speedFallbackFrom={speedFallbackFrom}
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
                onOpenChange={setAgentMenuOpen}
                readOnly={!welcomeAgentEditable}
                displayLabel={agentComposerDisplayLabel}
                options={welcomeAgentEditable ? welcomeAgentPickerOptions : []}
                selectedAgentId={welcomeAgentEditable ? welcomeDraftAgentId : ""}
                onSelect={welcomeAgentEditable ? welcomeOnSelectAgent : () => {}}
              />
            </div>
          </div>
        </div>
      </FlowDocItemMetaProvider>
      </ConversationReferencesProvider>
    );
  }

  return (
    <ConversationAudioProvider conversationId={panelId} active={isActive}>
    <FlowDocItemMetaProvider conversationId={panelId} fetchItemName={fetchFlowDocItemName}>
    {/* 提到最外层：composer（.chat-composer-wrap，在 .chat-area 之外）里的 ref pill 也要能跳 Cocoder */}
    <ConversationReferencesProvider key={panelId} api={conversationRefsApi}>
    <CocoderRefContext.Provider value={openCocoderRef}>
    {/* 与 openCocoderRef 同一个工作区判定：让工具卡在点击前就知道跳不跳得动，跳不动改做降级动作 */}
    <CocoderWorkspaceContext.Provider value={isCocoderPathInWorkspace}>
    <div
      ref={chatBodyRef}
      className={`chat-body${leftPaneLayoutActive ? " chat-body--cowriter" : ""}${
        cowriterWideTreeActive ? " chat-body--cowriter-wide-tree" : ""
      }`}
      style={{
        ...(leftPaneLayoutActive
          ? { "--cowriter-external-tree-width": `${cowriterExternalTreeWidth}px` }
          : {}),
        "--cowriter-group-padding-left": `${cowriterGroupPaddingLeft}px`,
      }}
    >
      {leftPaneVisible && cowriterWideTreeActive ? (
        <div className="cowriter-external-tree-wrap" aria-label={leftPaneSidebarAriaLabel}>
          {cowriterVisible && cowriterExternalTreeManager ? (
            <CowriterFlowDocTreeSidebar
              open
              onClose={() => {}}
              treeManager={cowriterExternalTreeManager}
              activeDocId={cowriterActiveDocId}
              openDocIds={cowriterOpenDocIds}
              onOpenDocument={openDocFromExternalTree}
              autoRevealActive={cowriterAutoRevealInTree}
              revealTarget={cowriterTreeReveal}
              onRevealed={clearCowriterTreeReveal}
              cacheKey={`${session?.user_id || "anon"}@${session?.server_base_url || ""}`}
              draftsSectionMode="session"
              currentConversationId={panelId}
              conversationTitleById={conversationTitleById}
              agentDisplayName={agentComposerDisplayLabel}
              headerSlot={
                <SidebarModeSwitcher
                  mode={chatLayoutMode}
                  onSelectMode={switchLeftPaneMode}
                  activeModes={activeLeftPaneModes}
                />
              }
            />
          ) : coplannerVisible ? (
            <CoplannerProjectTreeSidebar
              selectedProjectId={coplannerActiveProjectId}
              openProjectIds={coplannerOpenProjectIds}
              onSelectProject={(pid) => openCoplannerProject(pid)}
              onCreateProject={openCoplannerCreateProject}
              headerSlot={
                <SidebarModeSwitcher
                  mode={chatLayoutMode}
                  onSelectMode={switchLeftPaneMode}
                  activeModes={activeLeftPaneModes}
                />
              }
            />
          ) : cocoderVisible ? (
            <MemoCocoderFileTree
              roots={cocoderRoots}
              session={session}
              sessionId={panelId}
              deviceLabels={cocoderDeviceLabels}
              offlineDeviceIds={cocoderOfflineDeviceIds}
              onRetryDevice={refreshCocoderDevices}
              activeFile={cocoderActiveFile}
              autoSelectInTree={cocoderAutoSelectInTree}
              expandedKeys={cocoderExpandedKeys}
              onExpandedChange={handleCocoderExpandedChange}
              revealTarget={cocoderTreeReveal}
              onRevealed={clearCocoderTreeReveal}
              onOpenFile={openCocoderFile}
              onOpenFileAtLine={openCocoderRef}
              onInsertDirRef={composerCanEdit ? insertCocoderDirRef : null}
              onInsertFileRef={composerCanEdit ? insertCocoderFileRef : null}
              onRemoveRoot={removeCocoderRoot}
              onOpenPortForward={openCocoderPortForward}
              safeMode={cocoderSafeMode}
              onToggleSafeMode={toggleCocoderSafeMode}
              onOpenTerminal={openCocoderTerminal}
              onOpenGitGraph={openCocoderGitGraph}
              onOpenPerformance={openCocoderPerformance}
              onOpenDiskLens={openCocoderDiskLens}
              headerSlot={cocoderTreeHeader}
            />
          ) : (
            <LeftPaneSidebarPlaceholder
              mode={chatLayoutMode}
              headerSlot={
                <SidebarModeSwitcher
                  mode={chatLayoutMode}
                  onSelectMode={switchLeftPaneMode}
                  activeModes={activeLeftPaneModes}
                />
              }
            />
          )}
          <div
            className="cowriter-external-tree-resize-handle"
            onMouseDown={onCowriterExternalTreeResizeStart}
            title="拖拽调整目录宽度"
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={cowriterExternalTreeWidth}
          />
        </div>
      ) : null}
      {bootDocSkeletonVisible && cowriterWideTreeActive ? (
        <div
          className="cowriter-external-tree-wrap"
          data-boot-skeleton-tree={bootLayoutHint?.mode || undefined}
          aria-label={bootLayoutHint?.sidebarAriaLabel || "外置文档目录"}
        >
          <ChatSkeleton variant="tree" />
        </div>
      ) : null}
      {bootPaneSkeletonVisible ? (
        <div
          className="cowriter-doc-pane-shell"
          data-boot-skeleton-mode={bootLayoutHint?.mode || undefined}
          data-cowriter-chrome-text-preset={cowriterChromeTextPreset}
          data-left-pane-mode={bootLayoutHint?.mode && bootLayoutHint.mode !== "cowriter" ? bootLayoutHint.mode : undefined}
          data-cowriter-doc-kind={bootLayoutHint?.docKind || undefined}
          data-cowriter-width-bucket={bootLayoutHint?.widthBucket === "xwide" ? "xwide" : undefined}
          style={{ width: `${cowriterPaneEffectiveWidthPx}px` }}
        >
          <ChatSkeleton variant={bootLayoutHint?.skeletonVariant || "doc"} />
        </div>
      ) : null}
      {cowriterVisible || retainedWorkspace === "cowriter" ? (
        <div
          ref={cowriterPaneShellRef}
          className={`cowriter-doc-pane-shell${
            cowriterPaneResizing ? " cowriter-doc-pane-shell--resizing" : ""
          }`}
          data-cowriter-chrome-text-preset={cowriterChromeTextPreset}
          data-cowriter-doc-kind={effectiveCowriterDocKind}
          data-cowriter-doc-wide={cowriterPaneWideActive ? "1" : undefined}
          style={{ display: cowriterVisible ? undefined : "none", width: `${cowriterPaneEffectiveWidthPx}px` }}
        >
          <CowriterDocPane
            openDocIds={visibleCowriterOpenDocIds}
            activeDocId={effectiveCowriterActiveDocId}
            conversationId={panelId}
            conversationTitleById={conversationTitleById}
            agentDisplayName={agentComposerDisplayLabel}
            getKConvWire={getCurrentConversationKConvWire}
            serverBaseUrl={session?.server_base_url || ""}
            getAuthHeaders={getAuthHeaders}
            token={session?.access_token || ""}
            collabUser={
              session?.user_id
                ? {
                    id: String(session.user_id),
                    nickname:
                      typeof session?.nickname === "string"
                        ? session.nickname
                        : typeof session?.display_name === "string"
                          ? session.display_name
                          : "",
                  }
                : null
            }
            onSelectDoc={onSelectCowriterDocTab}
            onOpenDoc={onActivateCowriterFromDoc}
            onOpenDocAsPreview={openCowriterDocAsPreview}
            onCloseDoc={removeCowriterDoc}
            onCloseOtherDocs={closeOtherCowriterDocs}
            onReorderDocs={reorderCowriterDocs}
            previewDocId={cowriterPreviewDocId}
            onPromoteDoc={promoteCowriterDoc}
            onRequestRevealInTree={revealCowriterDocInTree}
            treeRevealTarget={cowriterTreeReveal}
            onTreeRevealed={clearCowriterTreeReveal}
            autoRevealInTree={cowriterAutoRevealInTree}
            onToggleAutoRevealInTree={toggleCowriterAutoRevealInTree}
            onMinimizePane={minimizeWorkspace}
            layoutMode={chatLayoutMode}
            onSelectLayoutMode={switchLeftPaneMode}
            activeLayoutModes={activeLeftPaneModes}
            leadSwitcher={leftPaneLeadSwitcher}
            focusAnchorRequest={cowriterFocusAnchor}
            onFocusAnchorHandled={onCowriterFocusAnchorHandled}
            pendingSubdocTab={cowriterPendingSubdocTab}
            onConsumePendingSubdocTab={onConsumeCowriterPendingSubdocTab}
            chromeTextPreset={cowriterChromeTextPreset}
            onChromeTextPresetChange={setCowriterChromeTextPreset}
            coreApi={coreApi}
            tabTitleOverrides={cowriterDraftTabTitleByDocId}
            localDraftMarkdownByDocId={cowriterDraftMarkdownByDocId}
            hideInlineTreeUI={cowriterWideTreeActive}
            treeWidth={cowriterExternalTreeWidth}
            onTreeResizeStart={onCowriterInlineTreeResizeStart}
            treeHeaderActions={treeDrawerPinAction}
            onPickSelectionAsChatRef={handlePickSelectionAsChatRef}
            onPickDocAsChatRef={(docId, opts) =>
              handlePickFlowDocRef({ docId, title: opts?.label || "", docType: opts?.docType || "" })
            }
            onDocWideChange={setCowriterDocWide}
            paneActive={isActive && cowriterVisible}
            auxWindows={auxWindowList}
            onAuxDetachDoc={coreApi?.auxWorkspace ? detachCowriterDocToAux : null}
            onAuxDragStartDoc={coreApi?.auxWorkspace ? handleCowriterAuxDragStart : null}
            onAuxDragEndDoc={coreApi?.auxWorkspace ? handleCowriterAuxDragEnd : null}
            onAuxBuildDragPayloadDoc={coreApi?.auxWorkspace?.ptrDragStart ? buildCowriterAuxDragPayload : null}
            onAuxNotice={showAuxCollabNotice}
          />
          {auxCollabNotice ? (
            <div className="coplanner-focus-toast" role="status">
              {auxCollabNotice}
            </div>
          ) : null}
          <div
            className="cowriter-doc-pane-resize-handle"
            onMouseDown={onCowriterPaneResizeStart}
            title="拖拽调整文档区宽度"
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={cowriterPaneEffectiveWidthPx}
          />
        </div>
      ) : null}
      {/* Coplanner / Cocoder：与 Cowriter 共用同一分栏外壳（宽度 + resize handle）；
          跨 mode 切换是整列卸载（三个块条件互斥），非隐藏，切回由各自 state 恢复。 */}
      {coplannerVisible || retainedWorkspace === "coplanner" ? (
        <div
          ref={coplannerPaneShellRef}
          className={`cowriter-doc-pane-shell${
            cowriterPaneResizing ? " cowriter-doc-pane-shell--resizing" : ""
          }`}
          data-cowriter-chrome-text-preset={cowriterChromeTextPreset}
          data-left-pane-mode="coplanner"
          // 宽度桶是 xwide（见 leftPaneWidthBucket）；doc-kind 仍标 flowbase 只为吃到 cowriter-desktop.css
          // 里 [data-cowriter-doc-kind="flowbase"] 的 max-width:none，宽度本身由内联 style 决定。
          data-cowriter-doc-kind="flowbase"
          data-cowriter-width-bucket="xwide"
          style={{ display: coplannerVisible ? undefined : "none", width: `${cowriterPaneEffectiveWidthPx}px` }}
        >
          <CoplannerPane
            isActive={isActive}
            paneVisible={coplannerVisible}
            layoutMode={chatLayoutMode}
            onSelectLayoutMode={switchLeftPaneMode}
            onMinimizePane={minimizeWorkspace}
            openProjectIds={visibleCoplannerOpenProjectIds}
            activeProjectId={effectiveCoplannerActiveProjectId}
            userId={session?.user_id ? String(session.user_id) : ""}
            onSelectProject={(pid) => openCoplannerProject(pid)}
            onCloseProject={(pid) => closeCoplannerProject(pid)}
            onCloseOtherProjects={closeOtherCoplannerProjects}
            onCreateProject={openCoplannerCreateProject}
            hideModeSwitcher={cowriterWideTreeActive}
            activeLayoutModes={activeLeftPaneModes}
            leadSwitcher={leftPaneLeadSwitcher}
            treeWidth={cowriterExternalTreeWidth}
            onTreeResizeStart={onCowriterInlineTreeResizeStart}
            focusTaskRequest={coplannerFocusTask}
            onFocusResult={handleCoplannerFocusResult}
            onInsertTaskRef={insertFlowtaskTaskRef}
            conversationId={panelId}
            auxWorkspace={coreApi?.auxWorkspace || null}
            auxWindows={auxWindowList}
            onAuxDetachProject={coreApi?.auxWorkspace ? detachCoplannerProjectToAux : null}
            onAuxNotice={showAuxCollabNotice}
          />
          {coplannerFocusToast || auxCollabNotice ? (
            <div className="coplanner-focus-toast" role="status">
              {coplannerFocusToast || auxCollabNotice}
            </div>
          ) : null}
          <div
            className="cowriter-doc-pane-resize-handle"
            onMouseDown={onCowriterPaneResizeStart}
            title="拖拽调整工作区宽度"
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={cowriterPaneEffectiveWidthPx}
          />
        </div>
      ) : null}
      <FlowtaskCreateProjectModal
        open={coplannerCreateProjectOpen}
        onClose={closeCoplannerCreateProject}
        onCreated={handleCoplannerProjectCreated}
      />
      {cocoderVisible || retainedWorkspace === "cocoder" ? (
        <div
          ref={cocoderPaneShellRef}
          className={`cowriter-doc-pane-shell${
            cowriterPaneResizing ? " cowriter-doc-pane-shell--resizing" : ""
          }`}
          data-cowriter-chrome-text-preset={cowriterChromeTextPreset}
          data-left-pane-mode="cocoder"
          // git tab 并入宽版：与 coplanner(flowbase) 同口径解除 max-width 上限（见 cowriter-desktop.css
          // [data-cowriter-doc-kind="flowbase"] max-width:none）。文件 tab 走窄版，保留默认 preset 上限。
          data-cowriter-doc-kind={leftPaneWidthKind === "flowbase" ? "flowbase" : undefined}
          style={{ display: cocoderVisible ? undefined : "none", width: `${cowriterPaneEffectiveWidthPx}px` }}
          onPointerDownCapture={coreApi?.auxWorkspace?.ptrDragStart ? handleCocoderWrapperPointerDown : undefined}
          onClickCapture={coreApi?.auxWorkspace?.ptrDragStart ? handleCocoderWrapperClickCapture : undefined}
          onDragStartCapture={coreApi?.auxWorkspace ? handleCocoderWrapperDragStart : undefined}
          onDragEndCapture={coreApi?.auxWorkspace ? handleCocoderWrapperDragEnd : undefined}
          onContextMenuCapture={coreApi?.auxWorkspace ? handleCocoderWrapperContextMenu : undefined}
        >
          {cocoderReclaimRecovery ? (
            <div className="aux-draft-recovery-banner" role="alert">
              <div className="aux-draft-recovery-banner__msg">
                <span>
                  {cocoderReclaimRecovery.type === "conflict"
                    ? "收回文件时检测到远端并发修改（或基线未知），已开启保护模式并保留草稿，未覆盖远端。"
                    : "收回文件加载失败或超时，跨窗未保存草稿已保留在内存中。"}
                </span>
              </div>
              <div className="aux-draft-recovery-banner__actions">
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--primary"
                  onClick={() => {
                    try { void navigator.clipboard?.writeText?.(cocoderReclaimRecovery.draftText || ""); } catch (_e) {}
                    showAuxCollabNotice("已复制未保存草稿到剪贴板");
                  }}
                >
                  复制草稿
                </button>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                  onClick={() => setCocoderReclaimRecovery(null)}
                >
                  关闭提示
                </button>
              </div>
            </div>
          ) : null}
          <MemoCocoderPane
            paneActive={isActive && cocoderVisible}
            layoutMode={chatLayoutMode}
            onSelectLayoutMode={switchLeftPaneMode}
            hideModeSwitcher={cowriterWideTreeActive}
            activeLayoutModes={activeLeftPaneModes}
            LeadControls={leftPaneLeadSwitcher === "capsule" ? LeftPaneLeadControlsCapsule : LeftPaneLeadControls}
            treeWidth={cowriterExternalTreeWidth}
            onTreeResizeStart={onCowriterInlineTreeResizeStart}
            treeHeaderActions={treeDrawerPinAction}
            session={session}
            sessionId={panelId}
            localDeviceId={localDeviceId || session?.device_id || ""}
            roots={cocoderRoots}
            devices={cocoderDevices}
            deviceLabels={cocoderDeviceLabels}
            offlineDeviceIds={cocoderOfflineDeviceIds}
            onRetryDevice={refreshCocoderDevices}
            deviceWorkspaceRoots={cocoderDeviceWorkspaceRoots}
            onResolveWorkspaceRoot={registerCocoderWorkspaceRoot}
            activeFile={effectiveCocoderActiveFile}
            openFiles={visibleCocoderOpenFiles}
            activeFileKey={effectiveCocoderActiveFileKey}
            previewFileKey={cocoderPreviewFileKey}
            onPromoteFile={promoteCocoderPreview}
            onOpenFile={openCocoderFile}
            onOpenFileAtLine={openCocoderRef}
            onSelectFile={selectCocoderFile}
            onCloseFile={closeCocoderFile}
            onCloseFiles={closeCocoderFiles}
            onReorderFiles={reorderCocoderFiles}
            onRemoveRoot={removeCocoderRoot}
            onOpenPortForward={openCocoderPortForward}
            onPinPerformanceWidget={topBarWidgets?.enablePerformanceWidget}
            isPerformanceWidgetPinned={topBarWidgets?.isPerformanceWidgetEnabled}
            endControls={(
              <div className="cowriter-doc-close-slot">
                {coreApi?.auxWorkspace && effectiveCocoderActiveFile && effectiveCocoderActiveFileKey ? (
                  <button
                    type="button"
                    className="cowriter-doc-pane-close"
                    title="将当前代码文件移出到独立辅助窗口"
                    aria-label="移出到独立辅助窗口"
                    onClick={() => void detachCocoderFileToAux(effectiveCocoderActiveFileKey)}
                  >
                    <ArrowUpRight size={15} strokeWidth={2} aria-hidden />
                  </button>
                ) : null}
                {cocoderPortIndicator}
                <MinimizeWorkspaceButton onClick={minimizeWorkspace} />
              </div>
            )}
            onInsertSelectionRef={insertCocoderSelectionRef}
            mdDefaultView={cocoderMdDefaultView}
            onMdViewModeChange={handleCocoderMdViewModeChange}
            onInsertDirRef={composerCanEdit ? insertCocoderDirRef : null}
            onInsertFileRef={composerCanEdit ? insertCocoderFileRef : null}
            onInsertRef={insertReadyRef}
            onBeginRef={beginComposerRef}
            safeMode={cocoderSafeMode}
            onToggleSafeMode={toggleCocoderSafeMode}
            revealTarget={cocoderRevealTarget}
            treeRevealTarget={cocoderTreeReveal}
            onRequestRevealInTree={revealCocoderFileInTree}
            onTreeRevealed={clearCocoderTreeReveal}
            autoSelectInTree={cocoderAutoSelectInTree}
            onToggleAutoSelectInTree={toggleCocoderAutoSelectInTree}
            onOpenTerminal={openCocoderTerminal}
            onOpenGitGraph={openCocoderGitGraph}
            gitView={isActive ? effectiveCocoderActiveGitTab : null}
            onCloseGitView={closeCocoderGitGraph}
            onOpenPerformance={openCocoderPerformance}
            onOpenDiskLens={openCocoderDiskLens}
            lensView={isActive ? effectiveCocoderActiveLensTab : null}
            onCloseDiskLens={closeCocoderDiskLens}
            onConfirmDiskLensTarget={confirmCocoderDiskLensTarget}
            terminals={cocoderTerminals}
            activeTermKey={cocoderActiveTermKey}
            onSelectTerminal={selectCocoderTerminal}
            onCloseTerminal={closeCocoderTerminal}
            onRenameTerminal={renameCocoderTerminal}
            onRestartTerminal={restartCocoderTerminal}
            onTerminalSessionGone={markCocoderTerminalExited}
            onTerminalCwdRequired={handleCocoderTerminalCwdRequired}
            onTerminalAlreadyReactivated={handleCocoderTerminalAlreadyReactivated}
            onTerminalEstablished={forgetCocoderTerminalCreatable}
            terminalCwds={cocoderTermCwdRef.current}
            terminalReactivateMeta={cocoderTermReactivateRef.current}
            terminalCreatableIds={cocoderTermCreatableRef.current}
            expandedKeys={cocoderExpandedKeys}
            onExpandedChange={handleCocoderExpandedChange}
            paneActive={isActive && cocoderVisible}
          />
          {auxCollabNotice ? (
            <div className="coplanner-focus-toast" role="status">
              {auxCollabNotice}
            </div>
          ) : null}
          {cocoderTabAuxMenu?.hostEl && document.body.contains(cocoderTabAuxMenu.hostEl)
            ? createPortal(
                <>
                  <div className="cocoder-tab-ctx-dropdown__sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item"
                    onClick={() => {
                      const fk = cocoderTabAuxMenu.fileKey;
                      setCocoderTabAuxMenu(null);
                      try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch (_e) {}
                      void detachCocoderFileToAux(fk);
                    }}
                  >
                    <ArrowUpRight size={12} className="cocoder-tab-ctx-dropdown__icon" aria-hidden /> 移到新辅助窗口
                  </button>
                  {(auxWindowList || []).map((win, idx) => (
                    <button
                      key={win.auxWindowId}
                      type="button"
                      role="menuitem"
                      className="webpage-header-subtab-dropdown__item"
                      onClick={() => {
                        const fk = cocoderTabAuxMenu.fileKey;
                        setCocoderTabAuxMenu(null);
                        try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch (_e) {}
                        void detachCocoderFileToAux(fk, { targetAuxWindowId: win.auxWindowId });
                      }}
                    >
                      <ArrowUpRight size={12} className="cocoder-tab-ctx-dropdown__icon" aria-hidden /> 移到辅助窗口 #{idx + 1}
                    </button>
                  ))}
                </>,
                cocoderTabAuxMenu.hostEl,
              )
            : null}
          <div
            className="cowriter-doc-pane-resize-handle"
            onMouseDown={onCowriterPaneResizeStart}
            title="拖拽调整工作区宽度"
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={cowriterPaneEffectiveWidthPx}
          />
        </div>
      ) : null}
      {cobrowserVisible || retainedWorkspace === "cobrowser" ? (
        <div
          className={`cowriter-doc-pane-shell${
            cowriterPaneResizing ? " cowriter-doc-pane-shell--resizing" : ""
          }`}
          data-cowriter-chrome-text-preset={cowriterChromeTextPreset}
          data-left-pane-mode="cobrowser"
          // 宽度桶是 xwide（见 leftPaneWidthBucket）；doc-kind 仍标 flowbase 只为吃到 cowriter-desktop.css
          // 里 [data-cowriter-doc-kind="flowbase"] 的 max-width:none，宽度本身由内联 style 决定。
          data-cowriter-doc-kind="flowbase"
          data-cowriter-width-bucket="xwide"
          style={{ display: cobrowserVisible ? undefined : "none", width: `${cowriterPaneEffectiveWidthPx}px` }}
        >
          <CobrowserPane
            conversationId={panelId}
            layoutMode={chatLayoutMode}
            onSelectLayoutMode={switchLeftPaneMode}
            onClosePane={closeCobrowserMode}
            onMinimizePane={minimizeWorkspace}
            hideModeSwitcher={false}
            activeLayoutModes={activeLeftPaneModes}
            leadSwitcher={leftPaneLeadSwitcher}
            paneActive={isActive && cobrowserVisible}
            onInsertRef={insertReadyRef}
            onInsertExternalReference={insertExternalReference}
            reflowSignal={cowriterPaneEffectiveWidthPx}
            session={session}
            onNavStateChange={onCobrowserNavStateChange}
            cocoderRoots={cocoderRoots}
            onShowDocument={onCobrowserShowDocument}
            onLocalCollapseEmpty={localCollapseCobrowserEmpty}
            onLocalRestoreFromAux={localRestoreCobrowserFromAux}
          />
          <div
            className="cowriter-doc-pane-resize-handle"
            onMouseDown={onCowriterPaneResizeStart}
            title="拖拽调整浏览器区宽度"
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={cowriterPaneEffectiveWidthPx}
          />
        </div>
      ) : null}
      <PortForwardDialogHost
        visible={isActive}
        session={session}
        devices={cocoderDevices}
        roots={cocoderRoots}
        localDeviceId={localDeviceId || session?.device_id || ""}
      />
      {isActive && cocoderWorkspacePick ? (
        <CocoderAddRootModal
          key={`${cocoderWorkspacePick.source}:${cocoderWorkspacePick.deviceId}:${cocoderWorkspacePick.dir}:${cocoderWorkspacePick.target?.path || ""}`}
          session={session}
          devices={cocoderPickModalDevices}
          preferredDeviceIds={[cocoderWorkspacePick.deviceId, ...cocoderPreferredDeviceIds]}
          initialPath={cocoderWorkspacePick.dir}
          title="该路径不在已打开的工作区内 —— 选择要添加为工作区根的目录"
          confirmLabel="添加并打开"
          ariaLabel="选择要添加为工作区根的目录"
          onAdd={(dev, absPath, workspaceRoot) => {
            const pick = cocoderWorkspacePick;
            const t = pick.target;
            addCocoderRoot(dev, absPath, workspaceRoot, { activate: false });
            // **不在这里切模式**：能不能打开要等根落地后预检了才知道（见 cocoderOpenAfterRoot 的 effect），
            // 打不开就原地不动、把原因回给页面或提示用户。目标要落在新根内（同一台执行端）；路径拼法与 realpath
            // 两种写法都认（macOS 上 /tmp 与 /private/tmp 这类），都不在 → outside-roots / wrong-device
            // （根照样加了，那是用户自己的动作）。
            const resolved = resolvePickedTargetPath({
              pickDeviceId: pick.deviceId,
              pickedDeviceId: dev,
              pickedRootPath: absPath,
              target: t,
            });
            if (!resolved.ok) {
              if (pick.source === "cobrowser") {
                settleCocoderWorkspacePick({ success: false, reason: "outside-roots" });
              } else {
                setCocoderWorkspacePick(null);
                showCocoderRefToast(
                  formatCocoderOpenErrorMessage(t && t.path, resolved.reason, { rootPath: absPath }),
                );
              }
              return;
            }
            setCocoderWorkspacePick(null); // 收框，cobrowser 的 resolver 留着等打开结果
            const openToken = ++cocoderOpenAfterRootTokenRef.current;
            setCocoderOpenAfterRoot({
              token: openToken,
              source: pick.source,
              rootId: rootIdFor(dev, absPath),
              deviceId: dev,
              path: resolved.path,
              kind: (t && t.kind) || "file",
              selection: (t && t.selection) || null,
              preview: Boolean(t && t.preview),
            });
            // 兜底：根迟迟不落地（不该发生）→ 别让页面等到 180s 超时或代码引用静默卡住
            if (cocoderOpenAfterRootTimerRef.current) clearTimeout(cocoderOpenAfterRootTimerRef.current);
            const pendingResolver = pick.source === "cobrowser" ? cobrowserShowDocResolveRef.current : null;
            cocoderOpenAfterRootTimerRef.current = setTimeout(() => {
              cocoderOpenAfterRootTimerRef.current = null;
              if (cocoderOpenAfterRootTokenRef.current !== openToken) return;
              setCocoderOpenAfterRoot((cur) => (cur && cur.token === openToken ? null : cur));
              if (pick.source === "cobrowser") {
                if (pendingResolver && cobrowserShowDocResolveRef.current === pendingResolver) {
                  settleCocoderWorkspacePick({ success: false, reason: "open-failed" });
                }
              } else {
                showCocoderRefToast(formatCocoderOpenErrorMessage(resolved.path, "open-failed"));
              }
            }, 10000);
          }}
          onClose={() => settleCocoderWorkspacePick({ success: false, reason: "declined" })}
        />
      ) : null}
      {isActive && cocoderAddOpen ? (
        <CocoderAddRootModal
          session={session}
          devices={cocoderDevices}
          preferredDeviceIds={cocoderPreferredDeviceIds}
          onAdd={addCocoderRoot}
          onClose={() => {
            setCocoderAddOpen(false);
          }}
        />
      ) : null}
      <div
        className={`chat-body-main${
          showCowriterChatColumnResizeHandle ? " chat-body-main--cowriter-chat-handle" : ""
        }${isFileDragging ? " chat-body-main--file-dragging" : ""}`}
        ref={chatBodyMainRef}
        style={
          leftPaneLayoutActive
            ? // boot 文档骨架与真实 cowriter 共用同一正文宽（leftPaneLayoutActive 下按实时列宽算），水合不跳
              { "--chat-content-max-width": `${effectiveCowriterChatContentMaxPx}px` }
            : undefined
        }
        onDragEnter={onChatPageDragEnter}
        onDragOver={onChatPageDragOver}
        onDragLeave={onChatPageDragLeave}
        onDrop={onChatPageDrop}
        onPaste={onChatPagePaste}
      >
        {isFileDragging ? (
          <div className="chat-file-drop-overlay" aria-hidden="true">
            <div
              className={`chat-file-drop-overlay__zone chat-file-drop-overlay__zone--ref${
                dropZone === "ref" ? " is-active" : ""
              }`}
            >
              <div className="chat-file-drop-overlay__card">
                <div className="chat-file-drop-overlay__title">作为本地地址引用</div>
                <div className="chat-file-drop-overlay__hint">引用文件本地路径，agent 按需读取（不上传内容）</div>
              </div>
            </div>
            <div
              className={`chat-file-drop-overlay__zone chat-file-drop-overlay__zone--attach${
                dropZone === "attach" ? (dropZoneForbidden ? " is-forbidden" : " is-active") : ""
              }`}
            >
              <div className="chat-file-drop-overlay__card">
                <div className="chat-file-drop-overlay__title">
                  {dropZoneForbidden ? "文件夹不能作为附件" : "作为附件添加"}
                </div>
                <div className="chat-file-drop-overlay__hint">
                  {dropZoneForbidden ? "请拖到左侧「作为本地地址引用」" : "上传文件内容到对话（仅文件，不含文件夹）"}
                </div>
              </div>
            </div>
          </div>
        ) : null}
        {agentSwitchNotice ? (
          <div className="chat-drop-folder-toast" role="status">{agentSwitchNotice}</div>
        ) : null}
        {dropFolderHint ? (
          <div className="chat-drop-folder-toast" role="status">
            文件夹不能作为附件上传，请拖到左侧「作为本地地址引用」
          </div>
        ) : null}
        {cocoderRefToast ? (
          <div className="chat-drop-folder-toast" role="status">
            {cocoderRefToast}
          </div>
        ) : null}
      <div
        className="conversation-status-capsules"
        role="group"
        aria-label="对话状态快捷入口"
        data-workspace-expanded={leftPaneLayoutActive}
        data-scroll-hidden={recommendationsScrollCollapsed}
        inert={recommendationsScrollCollapsed || undefined}
      >
        <div className="conversation-status-capsule-track">
          {workspaceMinimized && hasPaneSession && !conversationDeleted ? (
            <WorkspaceStatusCapsule
              modes={activeLeftPaneModes}
              restoreMode={workspaceRestoreMode}
              onRestore={switchLeftPaneMode}
            />
          ) : null}
          <div className="conversation-status-tasks" ref={setStatusCapsuleTarget} />
        </div>
        <CapsuleScrollOverflow />
      </div>
      {showWorkspaceProportionalExpand ? (
        <button
          type="button"
          className="reply-recommendations__option cowriter-workspace-expand-capsule"
          style={
            convSidebarOpenWidthPx > 0
              ? { "--workspace-expand-viewport-cutoff": `${convSidebarOpenWidthPx}px` }
              : undefined
          }
          onClick={applyWorkspaceProportionalExpand}
          aria-label={`按比例拉宽工作区内容（当前约占窗口 ${Math.round(workspaceProportionalExpand.occupancyRatio * 100)}%，内容区与对话区约 6:5）`}
          title={`当前内容占窗口 ${Math.round(workspaceProportionalExpand.occupancyRatio * 100)}%，点击拉宽至 ${workspaceProportionalExpand.targetSpanPx}px（内容区与对话区约 6:5）`}
          data-testid="workspace-proportional-expand-btn"
          data-occupancy-pct={Math.round(workspaceProportionalExpand.occupancyRatio * 100)}
          data-stop-reason={workspaceProportionalExpand.stopReason}
        >
          <MoveHorizontal size={14} strokeWidth={1.85} aria-hidden />
          <span className="cowriter-workspace-expand-capsule__label">拉宽</span>
        </button>
      ) : null}
      <div className="chat-body-main__stack" ref={composerStackRef}>
      <div
        className={`chat-area${conversationDeleted ? " chat-area--conversation-deleted" : ""}`}
      >
        <ConversationAttachmentsContext.Provider value={conversationAttachmentsMap}>
        <ConversationDefaultExecutorContext.Provider value={toolCardExecutorContextValue}>
        <ChatScrollRootContext.Provider value={chatAreaRef}>
        <div
          ref={chatAreaRef}
          className={`chat-area-scroll${conversationDeleted ? " chat-area-scroll--conversation-deleted" : ""}${USE_NON_VIRTUAL ? " chat-area-scroll--nonvirtual" : ""}${USE_NON_VIRTUAL && USE_ROW_CV ? " chat-area-scroll--rowcv" : ""}`}
        >
          <div className="chat-area-scroll-inner" ref={chatContentRef}>
            {messageWindowMeta?.hasOlder ? <ChatSkeleton variant="older" /> : null}
            <ModelVisionContext.Provider value={visionSupported}>
            <TtsPlaybackContext.Provider value={ttsPlaybackContextValue}>
            <ChatConversationMessages
              showAgentLoopDebug={showAgentLoopDebug}
              chatBottomRef={chatBottomRef}
              chatMessagesScrollRef={chatAreaRef}
              virtualMessageListRef={virtualMessageListRef}
              conversationDeleted={conversationDeleted}
              panelId={panelId}
              onRequestCloseTab={onRequestCloseTab}
              bootLoading={bootLoading}
              messages={inputPresentation.messages}
              messageKeyOffset={
                messageWindowMeta && Number.isFinite(messageWindowMeta.viewStart)
                  ? messageWindowMeta.viewStart
                  : 0
              }
              nonVirtual={USE_NON_VIRTUAL}
              loading={loading}
              streamingText={streamingText}
              trailingThinkingText={trailingThinkingText}
              autoCompacting={autoCompacting}
              streamBlocksForUi={streamBlocksForUi}
              streamStatus={streamStatus}
              rawServerMessages={rawServerMessages}
              receiptAccess={receiptAccess?.conversationId === panelId ? receiptAccess : null}
              usageByAssistantIdx={usageByAssistantIdx}
              completedAtByAssistantIdx={completedAtByAssistantIdx}
              contextCompressPlacement={contextCompressPlacement}
              showTokenUsageInChat={showTokenUsageInChat}
              usageCurrencyDisplay={usageCurrencyDisplay}
              hideShortThinking={hideShortThinking}
              modelPriceReference={modelPriceReference}
              selectedModel={selectedModel}
              toolCardViewMode={toolCardViewMode}
              setToolCardMode={setToolCardMode}
              stickyExpandVisibleByKey={stickyExpandVisibleByKey}
              fileCardScrollRefs={fileCardScrollRefs}
              submittingSafetyReviewId={submittingSafetyReviewId}
              submittingAuthorizationId={submittingAuthorizationId}
              editingUserAfterIndex={editingUserAfterIndex}
              setEditingUserAfterIndex={setEditingUserAfterIndex}
              requestRegenerate={requestRegenerate}
              requestReprocess={requestReprocess}
              requestContinueAgent={requestContinueAgent}
              streamingContinuesLastAssistant={streamingContinuesLastAssistant}
              requestSafetyDecision={requestSafetyDecision}
              requestAuthorizationDecision={requestAuthorizationDecision}
              onActivateCowriterFromDoc={onActivateCowriterFromDoc}
              onFocusCoplannerTask={onFocusCoplannerTask}
              userMessageRegenDisabled={userMessageRegenDisabled}
              streamingFromResume={Boolean(v2ResumeRunId && loading)}
              activeRunContinuesTurn={activeRunContinuesTurn}
              currentAssistantBlocks={currentAssistantBlocks}
              liveInjections={liveInjections}
              onRecallInjection={recallInjection}
              recallingInjectionIds={recallingInjectionIds}
              composerCanAct={composerCanAct}
              onEditComposerBridgeReady={onEditComposerBridgeReady}
              onEditComposerBridgeClear={onEditComposerBridgeClear}
              onShowMessageDetails={handleShowMessageDetails}
              onOpenSubagentView={handleOpenSubagentView}
              onOpenConversation={onOpenConversation}
            />
            </TtsPlaybackContext.Provider>
            </ModelVisionContext.Provider>
            <ProtectedReplyThread conversationId={panelId} accountId={protectedAccount}
              enabled={Boolean(isActive && panelId && session && !bootLoading && !conversationDeleted)}
              nativeReply={coreApi?.protectedReply}
              resumeAccount={resumeAccount}
              onResumeHistory={setProtectedResumeHistory}
              onOfferChange={setProtectedOfferState} />
            {reloadPending ? (
              <div className="chat-reload-pending-banner" aria-live="polite">
                <span className="chat-reload-pending-banner__dot" />
                <span className="chat-reload-pending-banner__dot" />
                <span className="chat-reload-pending-banner__dot" />
                <span className="chat-reload-pending-banner__text">服务器热更新中，稍后将继续…</span>
              </div>
            ) : null}
            {/* 档 B 对话访问授权 / 批量标题解密授权：授权按钮已内嵌进触发它的工具卡（ToolCardFrame
                awaiting_authorization 分支），不再在消息流尾部渲染独立卡。 */}
          </div>
        </div>
        </ChatScrollRootContext.Provider>
        </ConversationDefaultExecutorContext.Provider>
        </ConversationAttachmentsContext.Provider>
      </div>

      {!conversationDeleted ? (
        <div className="chat-composer-wrap" ref={composerWrapRef}>
          <div className="chat-composer-chrome-parent">
            <div className="chat-composer-chrome">
              <div className="chat-input-container">
                {showComposerBootFailureBanner ? (
                  <div
                    className="composer-boot-error-banner"
                    role="alert"
                    data-testid="composer-boot-error-banner"
                    data-runtime-up={runtimeUp === true ? "true" : runtimeUp === false ? "false" : "unknown"}
                    data-boot-error-kind={composerBootErrorClassification.kind}
                  >
                    <div className="composer-boot-error-banner__body">
                      <span className="composer-boot-error-banner__text">
                        {composerBootFailureBannerText}
                      </span>
                    </div>
                    <div className="composer-boot-error-banner__actions">
                      {showComposerBootCoreStatusAction ? (
                        <button
                          type="button"
                          className="composer-boot-error-banner__btn"
                          data-testid="composer-boot-core-status-btn"
                          onClick={() => onOpenExecutorSettings()}
                        >
                          查看内核状态
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="composer-boot-error-banner__btn composer-boot-error-banner__btn--primary"
                        data-testid="composer-boot-retry-btn"
                        disabled={bootLoading}
                        onClick={handleRetryConversationBoot}
                      >
                        {bootLoading ? "正在重试…" : "重试加载"}
                      </button>
                    </div>
                  </div>
                ) : null}
                {composerCanEdit && !isConversationLocked && draftSaveNotice && draftNoticeCollapsed ? (
                  <button
                    type="button"
                    className="composer-draft-warning composer-draft-warning--collapsed"
                    role="status"
                    data-testid="composer-draft-warning-collapsed"
                    data-reason={draftSaveNotice.reason}
                    onClick={() => setDraftNoticeCollapsed(false)}
                  >
                    <span className="composer-draft-warning__text">
                      {draftSaveNotice.reason === "draft-conflict" ||
                      draftSaveNotice.reason === "draft-conflict-ime-blocked" ||
                      draftSaveNotice.reason === "draft-timestamp-conflict"
                        ? `存在未解决的草稿冲突（已保留全部${Math.max(2, conflictBackupsState.length)}份）· 点击展开`
                        : draftSaveNotice.reason === "draft-read-io-error"
                          ? "读取本地草稿失败（已暂停自动保存）· 点击展开"
                          : "草稿尚未安全保存（已保留并自动重试）· 点击展开"}
                    </span>
                  </button>
                ) : composerCanEdit && !isConversationLocked && draftSaveNotice ? (
                  <div className="composer-draft-warning" role="alert" data-testid="composer-draft-warning" data-reason={draftSaveNotice.reason}>
                    <div className="composer-draft-warning__body">
                      <span className="composer-draft-warning__text">{draftSaveNotice.message}</span>
                      {draftSaveNotice.preview ? (
                        <span className="composer-draft-warning__preview" data-testid="composer-draft-conflict-preview">
                          另一份草稿（{draftSaveNotice.sourceLabel || "另一视图"}）：「{draftSaveNotice.preview}」
                          {conflictBackupsState.length > 2 ? `（共 ${conflictBackupsState.length} 份冲突备份已全部保留）` : ""}
                        </span>
                      ) : null}
                    </div>
                    <div className="composer-draft-warning__actions">
                      {draftSaveNotice.reason === "draft-conflict" ||
                      draftSaveNotice.reason === "draft-conflict-ime-blocked" ||
                      conflictBackupsState.length > 0 ? (
                        <>
                          <button
                            type="button"
                            className="composer-draft-warning__btn composer-draft-warning__btn--primary"
                            data-testid="composer-draft-action-merge"
                            onClick={() => void handleMergeConflictingDrafts()}
                          >
                            {conflictBackupsState.length > 2 ? "合并全部草稿" : "合并两份"}
                          </button>
                          <button
                            type="button"
                            className="composer-draft-warning__btn"
                            data-testid="composer-draft-action-swap"
                            onClick={() => void handleSwapToOtherConflictDraft()}
                          >
                            切换到另一份
                          </button>
                          <button
                            type="button"
                            className="composer-draft-warning__btn"
                            data-testid="composer-draft-warning-action"
                            data-confirm-step={pendingDiscardConfirm ? "armed" : "idle"}
                            onClick={() => void handleRetryOrKeepDraftSave()}
                          >
                            {pendingDiscardConfirm ? "确认丢弃其他草稿" : "仅保留当前（丢弃其他）"}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="composer-draft-warning__btn composer-draft-warning__btn--primary"
                          data-testid="composer-draft-warning-action"
                          onClick={() => void handleRetryOrKeepDraftSave()}
                        >
                          {draftSaveNotice.reason === "draft-timestamp-conflict"
                            ? "保留当前版本并覆盖"
                            : draftSaveNotice.reason === "draft-read-io-error"
                              ? "重试读取草稿"
                              : "重试保存"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="composer-draft-warning__btn"
                        data-testid="composer-draft-warning-dismiss"
                        onClick={() => {
                          clearPendingDiscardConfirm();
                          setDraftNoticeCollapsed(true);
                        }}
                      >
                        收起
                      </button>
                    </div>
                  </div>
                ) : null}
                {inputPresentation.retries.map(item => <button key={item.id} type="button"
                  disabled={!composerCanAct || loading} onClick={() => handleSendMessage(null, { overrideContent: item.content, overrideText: extractQueueText(item.content), overrideRefs: item.refs || item.metadata?.flops_refs || [], directSubagent: item.metadata?.direct_subagent || item.direct_subagent || null, slashSkill: item.metadata?.slash_skill || null, clientMsgId: item.id, thinkingStrength: item.thinking_strength, speedPreference: item.speed_preference, historyLength: item.history_length, protectedRecommendationAdoption: item.protected_recommendation_adoption || null })}>
                  发送未确认，重试</button>)}
                {inputPresentation.queue.length > 0 ? (
                  <div className="send-queue" aria-label="待发消息队列">
                    {inputPresentation.queue.map((it) => (
                      <div
                        key={it.id}
                        className={`send-queue-item${it.pending ? " send-queue-item--pending" : ""}`}
                      >
                        <div className="send-queue-body">
                          {/* 纯引用/纯附件的条目（正文为空）不占一行「（空）」，直接只出 chip 行 */}
                          {it.text || ((it.refs?.length || 0) + (it.attachments?.length || 0) === 0) ? (
                            <span className="send-queue-text">{it.text || "（空）"}</span>
                          ) : null}
                          <SendQueueItemMeta refs={it.refs} attachments={it.attachments} />
                        </div>
                        <div className="send-queue-actions">
                          {it.local_pending ? <button type="button" disabled={!composerCanAct} onClick={() => retryPendingInput(it)}>未确认，重试</button> : null}
                          {it.state === "processing" ? <span role="status">正在接收</span> : null}
                          {it.waiting_key ? <button type="button" disabled={!composerCanAct} onClick={() => claimSendQueueHead(panelId)}>供钥并继续</button> : null}
                          <button
                            type="button"
                            className="send-queue-btn send-queue-btn--icon"
                            onClick={() => copyQueueItem(it)}
                            title={copiedQueueId === it.id ? "已复制" : "复制"}
                            aria-label="复制待发消息"
                          >
                            {copiedQueueId === it.id ? (
                              <svg
                                width="15"
                                height="15"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <polyline points="20 6 9 17 4 12" />
                              </svg>
                            ) : (
                              <svg
                                width="15"
                                height="15"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                              </svg>
                            )}
                          </button>
                          {loading && !isDirectSubagentQueueItem(it) ? (
                            <button
                              type="button"
                              className="send-queue-btn send-queue-btn--icon"
                              disabled={!composerCanAct}
                              onClick={() => injectQueueItem(it.id)}
                              title="立刻穿插：注入当前回复，agent 马上看到"
                              aria-label="立刻穿插到当前回复"
                            >
                              <svg
                                width="15"
                                height="15"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <path d="M6 11l6-6 6 6" />
                                <path d="M6 19l6-6 6 6" />
                              </svg>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="send-queue-btn send-queue-btn--del"
                            onClick={() => deleteQueueItem(it.id)}
                            title="移除"
                            aria-label="移除待发消息"
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
                <PendingImageAttachmentsRow
                  items={composerCanEdit ? pendingAttachments : []}
                  onRemove={composerCanAct ? handleRemoveAttachment : undefined}
                  onAnnotateImage={composerCanAct ? handleUpdateAnnotatedAttachment : undefined}
                  active={isActive && composerCanAct}
                />
                <ReplyRecommendations
                  options={effectiveRecommendations.options}
                  selected={effectiveRecommendations.selected}
                  collapsed={recommendationsScrollCollapsed}
                  generating={effectiveRecommendations.generating}
                  onSelect={option => (
                    effectiveRecommendations.mode === "continuation"
                      ? applyDraftContinuationOption(option, true)
                      : applyReplyRecommendation(option, true)
                  )}
                />
                <DirectSubagentComposerBar controller={directSubagent} />
                <ComposerAutoOpenPackagesHint packages={pendingAutoOpenPackages} />
                <DesktopChatComposerPill
                  composerRef={composerRef}
                  coreApi={coreApi}
                  directSubagent={directSubagent}
                  fetchDevices={fetchDirectDevicesDesktop}
                  localDeviceId={session?.device_id || ""}
                  defaultExecutorId={toolCardDefaultExecutorId || ""}
                  onSlashSkillMatchChange={setHasMatchingSlashSkills}
                  recommendationPreview={Boolean(selectedOption)}
                  textareaDisabled={!composerCanEdit}
                  hideEditorContent={Boolean(composerDraftScope && !composerCanEdit)}
                  onComposerChange={handleComposerChange}
                  onSubmit={stableSendForComposer}
                  onComposerKeyDown={handleComposerKeyDown}
                  onStop={stableStopForComposer}
                  loading={loading}
                  canSend={canSend}
                  disabled={!composerCanAct}
                  attachmentInputRef={attachmentInputRef}
                  onAttachmentSelected={(event) => {
                    if (composerAccessRef.current.act) handleAttachmentSelected(event);
                    else event.target.value = "";
                  }}
                  getAuthHeaders={getAuthHeaders}
                  token={session?.access_token || ""}
                  serverBaseUrl={session?.server_base_url || ""}
                  pendingAttachments={pendingAttachments}
                  conversationId={panelId}
                  flowdocTxBase={cowriterFlowdocTxBase}
                  getConversationId={getConversationIdForFlowdocPick}
                  getKConvWire={getCurrentConversationKConvWire}
                  conversationTitleById={conversationTitleById}
                  agentDisplayName={agentComposerDisplayLabel}
                  onPickFlowDocRef={handlePickFlowDocRef}
                  // disableLeftPane（项目页对话卡）下这些入口点了也铺不开分栏，传 null 让菜单项直接不出现
                  onOpenCoplanner={disableLeftPane ? null : handleOpenCoplannerFromComposer}
                  onOpenCocoder={disableLeftPane ? null : handleOpenCocoderFromComposer}
                  onOpenCobrowser={disableLeftPane ? null : handleOpenCobrowserFromComposer}
                  onPasteText={composerCanAct ? onComposerPasteText : undefined}
                  onDropTabRef={composerCanAct ? handleDropTabRef : undefined}
                  onSlideLockRealtimeCall={realtimeComposer ? handleSlideLockRealtimeForPanel : null}
                  realtimeCallLiveHere={realtimeCallLiveHere}
                  realtimeCallMuted={realtimeCallMutedHere}
                  onToggleRealtimeMute={realtimeComposer?.onToggleMute || null}
                  placeholder={
                    composerStatus.hasSkill
                      ? "追加内容（可选）…"
                      : composerStatus.isEmpty && hasAvailableReplySuggestions
                        ? SUGGESTED_REPLY_PLACEHOLDER
                        : "Type a message"
                  }
                />
              </div>
              {isActive ||
              (showTokenUsageInChat && panelId && !bootLoading && (usageStats || composerContextMeter)) ? (
                <div className="chat-composer-model-agent-row">
                  {isActive ? (
                    <div className="composer-model-agent-inline">
                      <ModelPicker
                        menuRef={modelMenuRef}
                        isOpen={modelMenuOpen}
                        onOpenChange={setModelMenuOpen}
                        selectedModel={selectedModel}
                        selectedModelLabel={selectedModelLabel}
                        options={effectiveModelOptions}
                        modelPriceReference={modelPriceReference}
                        showCapabilities={false}
                        modelCapabilitiesMap={modelCapabilities}
                        modelThinkingStrengthsMap={modelThinkingStrengths}
                        showModelPriceInDropdown={showModelPriceInDropdown}
                        onSelect={handleSelectModel}
                      />
                      <ThinkingStrengthPicker
                        options={currentModelThinkingOptions}
                        value={thinkingStrength}
                        onChange={setThinkingStrength}
                        speedOptions={currentModelSpeedOptions}
                        speedValue={speedPreference}
                        onSpeedChange={setSpeedPreference}
                        speedFallbackFrom={speedFallbackFrom}
                      />
                      <AgentPicker
                        menuRef={agentMenuRef}
                        isOpen={agentMenuOpen}
                        onOpenChange={openConversationAgentMenu}
                        displayLabel={agentComposerDisplayLabel}
                        options={conversationAgentOptions}
                        selectedAgentId={boundAgentId || "default"}
                        onSelect={switchConversationAgent}
                      />
                    </div>
                  ) : (
                    <span className="composer-model-usage-row__spacer" aria-hidden />
                  )}
                  <div className="chat-composer-trailing-widgets">
                    {panelId ? (
                      <ComposerExecutorPill
                        deviceIds={conversationDeviceIds}
                        coreApi={coreApi}
                        active={isActive}
                        conversationId={panelId}
                        runningTasks={panelRunningTasksById?.[panelId]}
                        statusCapsuleTarget={isActive && !conversationDeleted ? statusCapsuleTarget : null}
                        statusCapsulesVisible={!recommendationsScrollCollapsed}
                        onOpenSubagentView={handleOpenSubagentView}
                        runtimeUp={runtimeUp}
                        localDeviceId={localDeviceId || session?.device_id || ""}
                        onRefreshRuntimeInfo={onRefreshRuntimeInfo}
                        onOpenDeviceSettings={onOpenDeviceSettings}
                        onOpenExecutorSettings={onOpenExecutorSettings}
                      />
                    ) : null}
                    {composerContextMeter || (showTokenUsageInChat && !panelId && !bootLoading && !conversationDeleted) ? (
                      <ContextRingHoverCard
                        ringPercent={composerContextMeter ? composerContextMeter.ringPercent : null}
                        hoverDetail={
                          composerContextMeter
                            ? composerContextMeter.hoverDetail
                            : "尚未创建对话 · 发送首条消息后统计上下文用量"
                        }
                        ariaLabel={
                          composerContextMeter
                            ? composerContextMeter.ariaLabel
                            : "尚未创建对话，暂无上下文用量"
                        }
                        compressionSummary={composerContextMeter?.compressionSummary || "压缩范围未知"}
                        scrollable={Boolean(composerContextMeter?.scrollable)}
                        summaryJumpPending={locatingContextCompress}
                        onScrollToSummary={
                          composerContextMeter?.scrollable ? scrollToContextCompressAnchor : undefined
                        }
                        canCompact={manualCompactControl.canCompact}
                        disabledReason={manualCompactControl.disabledReason}
                        compactStatus={panelId ? manualCompactByConv[panelId] || null : null}
                        autoCompacting={autoCompacting}
                        onCompactNow={handleManualCompact}
                        canExtremeCompact={Boolean(
                          manualCompactControl.canCompact && panelId && manualCompactCapabilitiesByConv[panelId]?.extreme
                        )}
                        extremeDisabledReason={manualCompactControl.canCompact
                          ? "当前服务端尚未支持极致压缩"
                          : manualCompactControl.disabledReason}
                        onExtremeCompact={() => handleManualCompact(EXTREME_COMPACTION_MODE)}
                      />
                    ) : null}
                    {showTokenUsageInChat && usageStats && panelId && !bootLoading ? (
                      <UsageHoverTooltip
                        className="chat-composer-usage-icon-tooltip"
                        content={formatUsageHoverDetail(usageStats, {
                          currencyMode: usageCurrencyDisplay,
                          modelPriceReference,
                          selectedModelId: selectedModel,
                          scope: "conversation",
                        })}
                        placement="above"
                        align="end"
                        openOnFocus
                      >
                        {/* 用量改为图标显示（参考移动端 stats-chart）；hover 出详情，与上下文环并排 */}
                        <span
                          className="chat-composer-usage-icon"
                          role="img"
                          aria-label="本对话用量"
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <line x1="18" y1="20" x2="18" y2="10" />
                            <line x1="12" y1="20" x2="12" y2="4" />
                            <line x1="6" y1="20" x2="6" y2="14" />
                          </svg>
                        </span>
                      </UsageHoverTooltip>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
          <div className="chat-composer-backdrop" aria-hidden="true" />
        </div>
      ) : null}
      </div>
      {showCowriterChatColumnResizeHandle ? (
        <div
          className={`chat-cowriter-chat-column-resize-handle${
            cowriterChatContentResizing ? " chat-cowriter-chat-column-resize-handle--active" : ""
          }`}
          onMouseDown={onCowriterChatContentResizeStart}
          title="拖拽调整对话正文宽度"
          role="separator"
          aria-orientation="vertical"
          aria-valuenow={effectiveCowriterChatContentMaxPx}
        />
      ) : null}
      </div>
    </div>
    <RegenerateConfirmModal
      open={Boolean(regenConfirmRequest)}
      detail={regenConfirmRequest?.detail}
      onCancel={() => setRegenConfirmRequest(null)}
      onConfirm={() => {
        const payload = regenConfirmRequest;
        setRegenConfirmRequest(null);
        if (payload) {
          markRegenerateConfirm();
          void handleRegenerateRef.current?.(
            payload.request,
            { confirmNonLatestRegenerate: true, optimisticState: payload.optimisticState },
          );
        }
      }}
    />
    <ConfirmDialog
      isOpen={Boolean(pendingAgentId) && isActive}
      title="切换 agent"
      message="此对话已有消息记录。切换 agent 会导致新 agent 以当前对话上下文继续工作，可能出现身份错乱，不建议这样做。仍要切换吗？"
      confirmText="仍要切换"
      onCancel={() => setPendingAgentId("")}
      onConfirm={() => switchConversationAgent(pendingAgentId, true)}
    />
    <MessageDetailsModal
      open={Boolean(messageDetailsTarget && messageDetailsTarget.conversationId === panelId)}
      onClose={() => setMessageDetailsTarget(null)}
      message={messageDetailsTarget?.message}
      conversationId={panelId}
      loading={loading}
    />
    <SubagentViewModal
      isOpen={subagentViewOpen && isActive}
      onClose={() => setSubagentViewOpen(false)}
      targetSessionId={subagentViewTarget}
      title={subagentViewTitle}
      agentType={subagentViewAgentType}
      deviceId={subagentViewDeviceId}
      cwd={subagentViewCwd}
      parentConversationId={panelId}
      coreApi={coreApi}
      onOpenConversation={
        onOpenConversation
          ? (cid) => {
              setSubagentViewOpen(false);
              onOpenConversation(cid);
            }
          : undefined
      }
    />
    </CocoderWorkspaceContext.Provider>
    </CocoderRefContext.Provider>
    </ConversationReferencesProvider>
    </FlowDocItemMetaProvider>
    </ConversationAudioProvider>
  );
}

export default memo(ChatConversationPanel);
