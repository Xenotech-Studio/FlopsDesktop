import MinimizeWorkspaceButton from "./MinimizeWorkspaceButton.jsx";
import { ZOOM_LADDER, ZOOM_DEFAULT, nextZoom, normalizeZoom } from "../lib/cobrowserZoom.mjs";
import ExternalReferenceCard from "./ExternalReferenceCard";
import ExternalWaitCard from "./ExternalWaitCard";
import { dialogForCard } from '../../main/cobrowserDialogPresentation';
import CobrowserNavigationStatus, { hasNavigationStatus, CobrowserNavigationNotice } from './CobrowserNavigationStatus';
import { olderNavigation, mergeNavigationTabs } from '../../main/cobrowserNavigationProjection';
import useBrowserAddress from '../lib/useBrowserAddress';
import CobrowserPrivatePane, { usePrivateGroup, PrivateGroupToggle } from './CobrowserPrivatePane';
import CobrowserTabIcon from "./CobrowserTabIcon";
import useBrowserTabEdgeFade from '../lib/useBrowserTabEdgeFade';
import { projectInsertions } from "../../main/cobrowserTabOrder.js";
import { selectionRestoreTarget } from "../../main/cobrowserSelectionRestore.js";
import { webApiGranted, webApiGrantSelection } from "../../main/cobrowserWebApiGrants.js";
import { isSensitiveCallbackUrl } from "../../main/cobrowserSharedNavigation.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, RotateCw, Plus, X, XCircle, ChevronLeft, ChevronRight, Copy, Globe, MonitorOff, AtSign, MoreHorizontal, MoreVertical, Minus, LocateFixed, LocateOff, Network, KeyRound, Star, LibraryBig, Volume2, VolumeX, Cable, History, Database, ShieldCheck, Settings } from "lucide-react";
import { dispatchCobrowserReload } from "../utils/cobrowserReload.mjs";
import {
  SHARED_RESTORE_TIMEOUT_MS,
  SHARED_SELECTION_MAX_CONFLICT_RETRIES,
  SHARED_SELECTION_TIMEOUT_MS,
  beginPendingSharedSelection,
  canDispatchRemoteCanvasInput,
  createRemoteFrameGate,
  dispatchCobrowserPresentationSwitch,
  reconcileIncomingSharedSelection,
  recordSubmittedSelection,
  resolveDisplaySharedSelection,
  resolveRemoteSharedSelection,
  shouldPresentLocalNativeView,
  shouldRunLegacySelectionRestore,
} from "../utils/cobrowserTabSwitch.mjs";
import CobrowserSettingsModal from "./CobrowserSettingsModal.jsx";
import { closeInternalTab, isSafeHttpUrl, openOrReuseInternalTab, parseInternalTabUrl } from "../lib/cobrowserInternalTabs.mjs";
import CobrowserRelayStats, { createRelayStats, recordRelayFrame, measureRelayRequest } from "./CobrowserRelayStats.jsx";
import { supportsRelayVp9, createRelayVideoDecoder } from "../lib/cobrowserVideo.js";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import { cocoderListDevices, cocoderStatFile, isPathWithinRoot, pathDirname } from "../cocoder-ui-core/lib/cocoderFs.js";
import { truncateMentionTitle } from "../utils/chatRefs.js";
import CobrowserDialog from "./CobrowserDialog";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { useBrowserOcclusionClaim, useIsBrowserOccluded, isBrowserOccluded } from "../lib/browserOcclusionRegistry.js";
import { lsGet, lsSet, LS_KEYS } from "../lib/localSettings.js";
import { useNativeViewportPresence, useViewportSurfacePresence, probeAnchor, probeSurfaceVisible } from "../lib/nativeViewportVisibility.js";
import { deriveBrowserTarget, groupWindowsByExecutor, isCrossTarget, isDefaultPageTab } from "../lib/cobrowserRouting.js";
import { localNewtabSnapshot } from "../lib/cobrowserLocalNewtabs.js";
import { acceptSharedTabSelection, canvasPointToPage, containedFrameRect, createSharedOpenGate, hasSharedTabV2Capability, orderedSharedTabs, presentationSharedTabs, resolveEffectivePresentation, sharedCloseTargets, sharedDeleteBatches, sharedTabSelection, shouldCloseCobrowserPaneAfterPrivateTabClose, shouldCloseCobrowserPaneAfterTabClose, tabIsSelected, visibleCloseFallback, workspaceHasVisibleTabs } from "./sharedTabLogic.mjs";
import { decideEmptyMainPaneAfterAuxMove, filterMainVisibleCobrowserTabs, pickMainFallbackAfterAuxMove } from "./auxTabDisplayFilter.mjs";
import {
  hasRegisteredManagementHost,
  hasTopLevelManagementRouter,
  registerCobrowserManagementPane,
} from "../lib/cobrowserManagementRouter.js";
import { openPortForwardDialog } from "./CocoderPorts.jsx";
import { CobrowserAddressTrailingControls, CobrowserBookmarkStarButton } from "./CobrowserAddressBarControls.jsx";
import {
  TAB_DRAG_MIMES,
  applyTabReorder,
  computeTabReorderSlot,
  tabDragSession,
} from "../flops-chat-ui/index.js";
import { createCobrowserAuxDragGuard } from "../lib/cobrowserAuxDragGuard.mjs";
import {
  createCobrowserPointerTabDragController,
  getUntransformedTabRect,
  serializeClientRect,
} from "../lib/cobrowserPointerTabDrag.mjs";
import { CobrowserAddressBar, CobrowserTabItem, isTabActivationKey, shouldToggleAddressBarOnTabClick } from "./CobrowserChromeShared.jsx";

let relayTimingSequence = 0;

const HOME_URL = "flops://newtab";
const EMPTY_LIST = Object.freeze([]);
const EMPTY_SHARED_SELECTION = Object.freeze({ shared_tab_id: "", revision: 0 });


/** 关闭墓碑的有效期（见 closedTombstonesRef）。取 120s：实体最迟由执行端 60s 一轮的对账收掉
 *  （browserView.js reconcileEntities），留一倍余量。这不是"关闭多久后生效"，只是一个防呆上限——
 *  正常情况下墓碑早在实体消失、或该记录重新出现在服务端列表时就作废了。 */
const CLOSE_TOMBSTONE_TTL_MS = 120 * 1000;

/** 关闭标签的收窄动画时长（与 app.css 的 @keyframes cobrowser-tab-collapse 必须一致）。
 *  150ms：对齐 Chrome 关标签的手感——短到不拖沓，又足够让"这一格正在离开"被看清；
 *  同时它大致盖住了「UI → 服务器 → 执行端」那一跳，于是标签收完时下面的页面往往已经切好。 */
const TAB_CLOSE_ANIM_MS = 150;

/** 新标签的展开动画时长（与 app.css 的 @keyframes cobrowser-tab-expand 必须一致）。
 *  与关闭动画取同一个值：开合是一对镜像动作，节奏不同会显得一头快一头慢。 */
const TAB_OPEN_ANIM_MS = 150;

/** 标签轨道的 flex gap（app.css 里 .cobrowser-bar .cobrowser-tabs-track 的 gap:4px）。
 *  判断"右边还塞不塞得下一格"时要把这条缝算进去，否则会在刚好差一条缝时播出挤压动画。 */
const TAB_TRACK_GAP_PX = 4;

/** 还没拿到网页标题时标签上显示的占位。
 *
 *  **刻意用英文字面量、不做本地化**：它对齐的是浏览器的既有约定（Chrome 对无标题文档就显示
 *  Untitled），用户在这里期待的是"浏览器的样子"，而不是一句本地化的产品文案。
 *  链路：新窗口建出来时 webContents.getTitle() 是空串，服务端记录的 title 也是空串（open_window
 *  写的就是 ""），要等页面 page-title-updated / did-navigate 才有真标题（见 browserView 的 onNav
 *  与 windowSummary）。这中间的每一拍，标签上显示的都是这个占位。 */
const UNTITLED_LABEL = "Untitled";

/** 关掉 `closed` 之后，选中态该落到标签条上的哪一格。**左邻优先。**
 *
 *  对应用户开标签的方式：新标签总是开在当前标签的右边（父 → 子），所以关掉一个标签时，
 *  直觉上回到它左边那个——多半正是把它开出来的"父"。旧行为落到整串的最左端，每关一个子标签
 *  就被甩回队首。
 *
 *  **按标签条看到的顺序算**（传进来的 list 就是 allTabs：已经过 sort_key / 拖拽乐观序排好，
 *  且混着多台执行端的标签）。这件事只有这一层算得了：主进程的 windowIds 只是本机 attach 顺序，
 *  既不含别的设备的标签、也不知道用户拖成了什么样。
 *
 *  候选是**这台执行端上的标签**（`isCurrentDevice`），**不要求它此刻有活实体**：
 *   - 影子标签照样算数。用户的心智里标签就是标签，"这一格背后的 WebContentsView 建没建出来"
 *     是实现细节，不该让左邻在视觉上被跳过去。落到影子标签时**就地把实体恢复出来**（按原
 *     objectId + 原 url 走 ensureSession，与点影子标签同一套，见 window.reap 的 activateAfter）。
 *     这不违反"UI 不凭空创建资源"——这是用户显式动作（关标签）的直接延续，与他点那一格等价。
 *   - 远端标签仍然不算：选中它意味着**切设备**，那是另一个量级的动作，不该由"关个标签"顺手触发。
 *   - 正在同一批被关掉的（closingGids）当然也不算。
 *  左边找不到就向右找（关掉的是最左那个时走这条）；两边都没有 → null，落成空态。 */
function pickFallbackTab(closed, list, closingGids) {
  const i = (list || []).findIndex((x) => x && x.globalId === closed.globalId);
  if (i < 0) return null;
  const usable = (x) => x && !closingGids.has(x.globalId) && x.isCurrentDevice;
  for (let k = i - 1; k >= 0; k--) if (usable(list[k])) return list[k];
  for (let k = i + 1; k < list.length; k++) if (usable(list[k])) return list[k];
  return null;
}
/** 标签拖拽的自定义 MIME：与共享 tabDragSession 同源，只认本组件发起的拖拽。 */
const TAB_DRAG_MIME = TAB_DRAG_MIMES.BROWSER;
const GLOBAL_GROUP = "__global__";

/** 归一化命令返回值，取出「字段体」。
 *
 *  统一走中继后返回形如 `{ok:true, tabs, activeId, ...}`（服务端把 execCommand 结果平铺回来）；
 *  而历史上的本机 IPC 通路返回 `{ok:true, result:{...}}` —— 两种形态曾散落在各调用点自行解包，
 *  改通路时极易漏改一处、拿到 undefined 还不报错。这里收口：调用方一律 cmdPayload(res) 后再用。 */
function cmdPayload(res) {
  if (!res || typeof res !== "object") return null;
  if (res.ok === false) return null;
  return res.result && typeof res.result === "object" ? res.result : res;
}

/** 命令 → 中文名，只用于给用户看的失败文案。查不到就原样显示命令名。 */
/** 刷新按钮 tooltip 里的快捷键写法：按运行平台给（preload 暴露的 process.platform 是事实，比嗅 UA 可靠）。 */
const RELOAD_HINT = (() => {
  const mac = typeof window !== "undefined" && window.flopsCore && window.flopsCore.platform === "darwin";
  return mac ? "刷新（⌘R）· ⇧点击 / ⇧⌘R 强制刷新（忽略缓存）" : "刷新（Ctrl+R / F5）· Shift+点击 / Ctrl+Shift+R 强制刷新（忽略缓存）";
})();

const COMMAND_CN = {
  "frame.start": "开始推流",
  "frame.next": "取帧",
  "frame.stop": "停止推流",
  "tab.new": "新建标签页",
  "tab.close": "关闭标签页",
  "tab.activate": "切换标签页",
  navigate: "导航",
  get_state: "读取状态",
  "conversation.activate": "恢复窗口",
  "control.setFollow": "切换跟随",
};

function groupKeyOf(conversationId) {
  const s = String(conversationId == null ? "" : conversationId).trim();
  return s || GLOBAL_GROUP;
}

/**
 * Cobrowser 左栏（协同浏览）：把内建浏览器嵌进对话区左侧一列，与 Cowriter/Coplanner/Cocoder 复用
 * 同一分栏外壳（.cowriter-doc-pane）。用户和 agent 共用同一浏览器实例（同一会话标签组）：
 *  - 用户可直接在其中浏览/点击/输入（原生 WebContentsView 覆盖在锚点上）。
 *  - agent 经 local_browser_* 操作同一组标签，操作实时可见（页内高亮 + 顶栏「Agent 正在操作」徽标 + 操作日志）。
 *  - 地址栏那个开关控制「视图跟不跟着 agent 走」：开 = agent 读/查/跳转/开新标签，这一列都跟过去；
 *    关 = 你浏览你的、agent 在后台标签里做它的（新标签在未选中状态打开，不打断你正看的页面）。
 *    **它只管视图，不拦 agent 的操作** —— 从前那对「接管 / 交还」按钮已删除。
 *
 * 标签按会话隔离（Phase 3）：所有 browser.command 都带 conversationId；主进程据此命中本会话标签组。
 * 主进程广播 browser:state / browser:agent-activity 带 groupKey，此组件按本会话 groupKey 过滤。
 */
/** 弹窗的来源标注 —— **防钓鱼用，不能删掉**。
 *
 *  各家浏览器都有这一行（Chrome 的「example.com 显示」）：页面能让 confirm 显示任意文字，
 *  而我们这个弹窗长得像 Flops 自己的 UI，不标出处就等于给了任意网页一个伪装成系统提示的入口。
 *
 *  只取 hostname：完整 URL 又长又得 break-all 折行，正是观感差的来源，而路径部分对
 *  「这是谁在问我」毫无帮助 —— 判断可信与否靠的就是域名。
 */
/** 底部反圆角遮罩的配置，取自 CSS 变量 + 当前主题的面板背景色。
 *
 *  让 app.css 当**唯一真源**：半径改一处就够，不必渲染层和主进程各写一份再对齐。变量声明在
 *  .cobrowser-viewport-wrap 上，锚点是它的子元素故能继承到。
 *
 *  颜色必须一起下发：遮罩画的是「网页下摆之外那块面板背景」，明暗主题下不是同一个颜色，
 *  拿错了圆角外面就是一块突兀的白（或黑）。 */
function readCornerConfig(anchorEl) {
  if (!anchorEl) return null;
  try {
    // 从**外壳**读，不是从锚点读：遮罩要遮出来的那条弧线，必须和外壳那圈 1px 描边环
    // （box-shadow 的第一层，沿 border-radius 走）完全重合，否则左下角会露出楔形。
    const pane = anchorEl.closest(".cowriter-doc-pane");
    if (!pane) return null;
    const cs = getComputedStyle(pane);
    // 读**解析后**的 border-radius，而不是自定义属性 —— 这一步是刻意的：
    // getPropertyValue("--x") 返回的是声明时的记号流，很可能是 "var(...)" 或 "calc(54px / 2)"
    // （外壳半径正是 calc(--composer-pill-height / 2)），parseFloat 会得到 NaN、遮罩直接消失。
    // borderBottom*Radius 则一定是解析好的像素值。副作用是好的：CSS 怎么改，遮罩就怎么跟。
    const px = (v) => {
      const n = parseFloat(v);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    const bl = px(cs.borderBottomLeftRadius);
    const br = px(cs.borderBottomRightRadius);
    if (!bl && !br) return null;
    // **聊天区底色，不是面板背景**：圆弧之外那块地方在外壳**外面**（视口是齐平贴边的，网页方角
    // 捅出去了），本该露出的是外壳背后那层底色。上一版错刷了面板白，结果是一块白方角戳在圆角
    // 外面压住阴影。往上找第一个真正有底色的祖先，比写死变量名可靠。
    let color = "";
    for (let n = pane.parentElement; n && !color; n = n.parentElement) {
      const bg = getComputedStyle(n).backgroundColor;
      if (bg && bg !== "transparent" && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(bg.replace(/\s/g, "$&"))) color = bg;
    }
    // 外壳真实的三层投影，原样交给遮罩复刻。getComputedStyle 拿到的已经是当前主题**实际生效**
    // 的那一组（暗色有单独规则），所以主题同步是白给的 —— 切换时重发一次 bounds 即可。
    const shadow = cs.boxShadow && cs.boxShadow !== "none" ? cs.boxShadow : "";
    return { bl, br, color: color || cs.backgroundColor || "#ffffff", shadow };
  } catch (_e) {
    return null;
  }
}

/** 本渲染进程已经**应答过**的 showDocument requestId。
 *
 *  必须是模块级、跨组件实例：CobrowserPane 在切模式时会整个卸载，而「打开」这个动作本身就会把左栏切到
 *  Cocoder —— 组件里的 ref 随之归零。若应答没送达主进程（例如执行端 python_core 版本旧、中继白名单里
 *  还没有 showdoc.answer），那条请求就一直挂在主进程；用户切回浏览器 → 组件重挂 → 轮询又看到同一个
 *  pendingShowDocument → 已授权站点会**再执行一遍**，立刻又被切回 Cocoder（实测反复弹回就是这么来的）。
 *  记住"我已经答过它"，重挂后同一个 requestId 一律不再处理；主进程那边靠 180s 超时自行放行。 */
const showDocSettledIds = new Set();

export default function CobrowserPane(props) {
  const group = usePrivateGroup(props.conversationId, props.paneActive !== false, props.reflowSignal);
  const { state, command, hostRef } = group;
  const ordinaryTabsPresentRef = useRef(false);
  const prevPrivateRef = useRef({ cid: String(props.conversationId || ""), count: 0 });
  useEffect(() => {
    const cid = String(props.conversationId || "");
    const count = state.tabs.length;
    const prev = prevPrivateRef.current;
    prevPrivateRef.current = { cid, count };
    if (shouldCloseCobrowserPaneAfterPrivateTabClose({
      previousConversationId: prev.cid,
      currentConversationId: cid,
      previousPrivateCount: prev.count,
      currentPrivateCount: count,
      hasOrdinaryTabs: ordinaryTabsPresentRef.current,
    })) {
      props.onClosePane?.();
    }
  }, [props.conversationId, props.onClosePane, state.tabs.length]);
  // The ordinary branch receives only a boolean/icon, never private IDs or URLs.
  const toggle = <PrivateGroupToggle available={state.tabs.length > 0} selected={state.selected} command={command} />;
  const onNavStateChange = useCallback(snapshot => {
    // Only ordinary keys reach the existing cross-mode flat navigator.
    props.onNavStateChange?.({ ...snapshot, select: key => {
      if (state.tabs.length) void command('select', { selected: false }); snapshot.select?.(key);
    } });
  }, [props.onNavStateChange, command, state.tabs.length]);
  return <div className="cobrowser-group-host" ref={hostRef}>
    <div className="cobrowser-ordinary-branch" style={{ display: state.selected ? 'none' : 'contents' }}>
      <OrdinaryCobrowserPane {...props} paneActive={props.paneActive !== false && !state.selected}
        hasPrivateTabs={state.tabs.length > 0} privateGroupReady={group.ready !== false}
        ordinaryTabsPresentRef={ordinaryTabsPresentRef}
        privacySwitcher={toggle} onNavStateChange={onNavStateChange} />
    </div>
    {state.selected && <CobrowserPrivatePane group={group} paneProps={props} toggle={toggle} />}
  </div>;
}

function OrdinaryCobrowserPane({
  privacySwitcher = null,
  hasPrivateTabs = false,
  privateGroupReady = true,
  ordinaryTabsPresentRef = null,
  conversationId,
  layoutMode,
  onSelectLayoutMode,
  onClosePane,
  onMinimizePane,
  hideModeSwitcher = false,
  activeLayoutModes = undefined,
  /** 顶栏模式切换器形态 "menu" | "capsule"，由宿主按宽度桶 / 目录列状态决定（见 LeftPaneLeadControls） */
  leadSwitcher = "menu",
  paneActive = true,
  /** 把拼好的 flops_ref 插进 composer（宿主的 insertReadyRef）。缺省时不渲染引用入口。 */
  onInsertRef = null,
  onInsertExternalReference = null,
  /** 分栏宽度/模式切换的重排信号（父级拖拽分隔条或切 mode 时自增），驱动锚点重新 setBounds 跟手 */
  reflowSignal = 0,
  /** 会话（用于跨机检测：session.device_id = 本机 executor id；并拉取在线执行端能力） */
  session = null,
  onNavStateChange = null,
  /** Cocoder 当前打开的根 [{ deviceId, path }]：网页 showDocument 请求的路径沙箱（见 showDoc 一节）。 */
  cocoderRoots = [],
  /** 网页 showDocument 请求已通过来源 / 路径校验后交给宿主执行（切到 Cocoder 打开 / 弹目录选择框）。
   *  形参 { deviceId, path, kind, selection, origin, inRoots, suggestDir }，须返回 Promise<{ success, reason }>。 */
  onShowDocument = null,
  /** Optional local-only collapse callback (does NOT mutate server cowriter_layout) when all CoBrowser
   *  tabs of this conversation are currently hosted in auxiliary windows. */
  onLocalCollapseEmpty = null,
  /** Optional local-only restore callback when a tab is reclaimed back from an auxiliary window. */
  onLocalRestoreFromAux = null,
}) {
  const api = typeof window !== "undefined" ? window.flopsCore : null;
  const browser = api && api.browser ? api.browser : null;
  const auxWorkspace = api && api.auxWorkspace ? api.auxWorkspace : null;
  const myGroupKey = groupKeyOf(conversationId);
  const [auxGlobalState, setAuxGlobalState] = useState({ placements: {}, auxWindows: [] });
  const [auxGlobalStateReady, setAuxGlobalStateReady] = useState(() => !auxWorkspace);
  const [localMainSharedOverrideId, setLocalMainSharedOverrideId] = useState("");
  const [auxActiveDrag, setAuxActiveDrag] = useState(null);
  const auxActiveDragRef = useRef(null);
  auxActiveDragRef.current = auxActiveDrag;
  const auxReclaimActivateRef = useRef(null);
  const paneActiveRef = useRef(paneActive);
  paneActiveRef.current = paneActive;
  const onSelectLayoutModeRef = useRef(onSelectLayoutMode);
  onSelectLayoutModeRef.current = onSelectLayoutMode;
  const onLocalRestoreFromAuxRef = useRef(onLocalRestoreFromAux);
  onLocalRestoreFromAuxRef.current = onLocalRestoreFromAux;
  const auxDragTokenRef = useRef(0);
  const [incomingMainTabStripDrop, setIncomingMainTabStripDrop] = useState(false);
  const paneContainerRef = useRef(null);
  const cobrowserBarRef = useRef(null);
  useEffect(() => {
    setLocalMainSharedOverrideId("");
  }, [conversationId]);
  useEffect(() => {
    if (!auxWorkspace) {
      setAuxGlobalStateReady(true);
      return undefined;
    }
    let alive = true;
    setAuxGlobalStateReady(false);
    void auxWorkspace.getState?.().then((res) => {
      if (alive && res?.ok && res.state) {
        setAuxGlobalState({
          placements: res.state.placements || {},
          auxWindows: Array.isArray(res.state.auxWindows) ? res.state.auxWindows : [],
        });
      }
    }).catch(() => {}).finally(() => {
      if (alive) setAuxGlobalStateReady(true);
    });
    const offGlobal = auxWorkspace.onGlobalState?.((st) => {
      if (!alive || !st) return;
      setAuxGlobalState({
        placements: st.placements || {},
        auxWindows: Array.isArray(st.auxWindows) ? st.auxWindows : [],
      });
      setAuxGlobalStateReady(true);
      if (st.activateInMain && Array.isArray(st.reclaimedItems) && st.reclaimedItems.length > 0) {
        const mineInConv = st.reclaimedItems.filter(
          (item) => item && item.ownerConversationId === myGroupKey && item.itemId,
        );
        const prefKey = String(st.preferredActiveItemByConv?.[myGroupKey] || st.preferredActiveItemKey || "").trim();
        const preferredInConv = prefKey ? mineInConv.find((item) => item.itemKey === prefKey) : null;
        // H2 & M1: Only activate cobrowser when it IS the preferred active modality for this
        // conversation (or the single deterministic fallback winner `mineInConv[0]` when the
        // original active tab was blocked in aux). Never clobber FlowDoc/CoCoder/FlowTask!
        const activationWinner = preferredInConv || mineInConv[0] || null;
        if (activationWinner && activationWinner.kind === "cobrowser") {
          auxReclaimActivateRef.current?.(activationWinner.itemId);
        }
      }
    });
    const offDrag = auxWorkspace.onDragState?.((payload) => {
      if (!alive) return;
      const d = payload && typeof payload === "object"
        ? (payload.active && payload.drag && typeof payload.drag === "object" ? payload.drag : (payload.dragId ? payload : null))
        : null;
      const next = d && d.dragId ? d : null;
      setAuxActiveDrag(next);
    });
    const offPtrFeedback = auxWorkspace.onPtrDragFeedback?.((payload) => {
      if (!alive) return;
      const targeted = Boolean(
        payload &&
        payload.active &&
        payload.phase === "target-tab-strip" &&
        payload.targetWindowId === "main",
      );
      setIncomingMainTabStripDrop(targeted);
    });
    const offPtrCancelled = auxWorkspace.onPtrDragCancelled?.((payload) => {
      if (!alive) return;
      pointerTabDragRef.current?.cancelFromMain?.(payload?.dragId || "", payload?.reason || "main-cancelled");
    });
    return () => {
      alive = false;
      offGlobal?.();
      offDrag?.();
      offPtrFeedback?.();
      offPtrCancelled?.();
      setAuxActiveDrag(null);
      setIncomingMainTabStripDrop(false);
    };
  }, [auxWorkspace, myGroupKey]);
  const auxPlacementForLocalId = useCallback(
    (localId) => {
      const id = String(localId || "").trim();
      if (!id) return null;
      return auxGlobalState?.placements?.[`cobrowser:${id}`] || null;
    },
    [auxGlobalState],
  );
  const localDeviceId = String(session?.device_id || "").trim();
  // Monotonic conversation visit epoch (survives A -> B -> A): computed
  // synchronously during render so the transition frame of a conversation
  // switch never exposes the previous conversation's tabs/selection to effects,
  // and every in-flight async response/timer validates exact visit identity.
  const convEpochStateRef = useRef({ id: conversationId, epoch: 1 });
  if (convEpochStateRef.current.id !== conversationId) {
    convEpochStateRef.current = {
      id: conversationId,
      epoch: convEpochStateRef.current.epoch + 1,
    };
  }
  const convEpoch = convEpochStateRef.current.epoch;
  const conversationEpochRef = useRef(convEpoch);
  conversationEpochRef.current = convEpoch;

  // ── 在线执行端列表 ───────────────────────────────────────────────────────────
  const [devices, setDevices] = useState([]);
  useEffect(() => {
    if (!session) return undefined;
    let alive = true;
    const pull = async () => {
      try {
        const list = await cocoderListDevices({ session });
        if (alive) setDevices(Array.isArray(list) ? list : []);
      } catch {
        /* 抖动：保留上一次结果 */
      }
    };
    void pull();
    // 在线态会变（对端上下线直接影响 isCross/离线徽标），与窗口列表同频刷新即可。
    const t = setInterval(() => void pull(), 15000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [session]);

  // ── 服务端窗口记录（跨设备可见 + 重启可恢复）────────────────────────────────
  // 主进程注册表是本机内存，重启即失忆、跨设备互不可见。服务器上那份是**元数据**镜像：
  // 这个对话在哪些执行端上开过哪些窗口。它同时是下面跨机判定的输入——「窗口在哪台机器」
  // 是客观事实，必须由它来决定「这一列显示哪台机器的浏览器」。
  const [serverWindowsBucket, setServerWindowsBucket] = useState(() => ({ epoch: convEpoch, items: EMPTY_LIST }));
  const serverWindows = serverWindowsBucket.epoch === convEpoch ? serverWindowsBucket.items : EMPTY_LIST;
  const setServerWindows = useCallback((updater, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setServerWindowsBucket((prev) => {
      const cur = prev.epoch === epoch ? prev.items : EMPTY_LIST;
      const items = typeof updater === "function" ? updater(cur) : updater;
      return { epoch, items };
    });
  }, []);

  // v2 shared tabs are intentionally fetched separately from legacy windows.
  // A shared tab can exist with zero local WebContentsViews, so it must not be
  // inferred from `tabs` or from a remote device's current selection.
  const [sharedTabsBucket, setSharedTabsBucket] = useState(() => ({ epoch: convEpoch, items: EMPTY_LIST }));
  const sharedTabs = sharedTabsBucket.epoch === convEpoch ? sharedTabsBucket.items : EMPTY_LIST;
  const setSharedTabs = useCallback((updater, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setSharedTabsBucket((prev) => {
      const cur = prev.epoch === epoch ? prev.items : EMPTY_LIST;
      const items = typeof updater === "function" ? updater(cur) : updater;
      return { epoch, items };
    });
  }, []);
  const [sharedOrderRevision, setSharedOrderRevision] = useState(0);
  const sharedOrderRevisionRef = useRef({ epoch: convEpoch, value: 0 });
  if (sharedOrderRevisionRef.current.epoch !== convEpoch) {
    sharedOrderRevisionRef.current = { epoch: convEpoch, value: 0 };
  }
  const [pendingSharedOrder, setPendingSharedOrder] = useState(null);
  // An empty array before the first successful shared-list response is unknown,
  // not evidence that this workspace has no v2 identities.
  const [sharedTabsFetchedBucket, setSharedTabsFetchedBucket] = useState(() => ({ epoch: convEpoch, cid: "" }));
  const sharedTabsFetchedFor = sharedTabsFetchedBucket.epoch === convEpoch ? sharedTabsFetchedBucket.cid : "";
  const setSharedTabsFetchedFor = useCallback((cid, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setSharedTabsFetchedBucket({ epoch, cid: String(cid || "") });
  }, []);
  const [sharedBootstrapFailure, setSharedBootstrapFailure] = useState("");
  const [sharedSelectionBucket, setSharedSelectionBucket] = useState(() => ({ epoch: convEpoch, value: EMPTY_SHARED_SELECTION }));
  const sharedSelection = sharedSelectionBucket.epoch === convEpoch ? sharedSelectionBucket.value : EMPTY_SHARED_SELECTION;
  const sharedSelectionRef = useRef({ epoch: convEpoch, value: EMPTY_SHARED_SELECTION });
  if (sharedSelectionRef.current.epoch !== convEpoch) {
    sharedSelectionRef.current = { epoch: convEpoch, value: EMPTY_SHARED_SELECTION };
  }
  const readSharedSelection = useCallback(
    (epoch = conversationEpochRef.current) => (
      sharedSelectionRef.current.epoch === epoch ? sharedSelectionRef.current.value : EMPTY_SHARED_SELECTION
    ),
    [],
  );
  const writeSharedSelection = useCallback((value, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return false;
    sharedSelectionRef.current = { epoch, value };
    setSharedSelectionBucket({ epoch, value });
    return true;
  }, []);
  const [pendingSharedSelectionBucket, setPendingSharedSelectionBucket] = useState(() => ({ epoch: convEpoch, value: null }));
  const pendingSharedSelection = pendingSharedSelectionBucket.epoch === convEpoch ? pendingSharedSelectionBucket.value : null;
  const pendingSharedSelectionRef = useRef({ epoch: convEpoch, value: null });
  if (pendingSharedSelectionRef.current.epoch !== convEpoch) {
    pendingSharedSelectionRef.current = { epoch: convEpoch, value: null };
  }
  const readPendingSharedSelection = useCallback(
    (epoch = conversationEpochRef.current) => (
      pendingSharedSelectionRef.current.epoch === epoch ? pendingSharedSelectionRef.current.value : null
    ),
    [],
  );
  const writePendingSharedSelection = useCallback((value, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return false;
    pendingSharedSelectionRef.current = { epoch, value };
    setPendingSharedSelectionBucket({ epoch, value });
    return true;
  }, []);
  const sharedSelectionAbortRef = useRef(null);
  const syncPendingSharedSelectionRef = useRef(null);
  const switchEpochRef = useRef(typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `sw-${Date.now()}`);
  const switchSeqRef = useRef(0);
  const activationInFlightRef = useRef(0);
  const reconcileMismatchAttemptedRef = useRef("");
  const [presentationApplyNonce, setPresentationApplyNonce] = useState(0);
  const [sharedRestoreBucket, setSharedRestoreBucket] = useState(() => ({ epoch: convEpoch, value: null }));
  const sharedRestoreState = sharedRestoreBucket.epoch === convEpoch ? sharedRestoreBucket.value : null;
  const setSharedRestoreState = useCallback((updater, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setSharedRestoreBucket((prev) => {
      const cur = prev.epoch === epoch ? prev.value : null;
      const value = typeof updater === "function" ? updater(cur) : updater;
      return { epoch, value };
    });
  }, []);
  const sharedRestoreTimerRef = useRef(null);
  const [legacyRestoringId, setLegacyRestoringId] = useState("");
  const remoteFrameGateRef = useRef(createRemoteFrameGate());
  const clearRemoteCanvasRef = useRef(null);
  const [remoteSwitching, setRemoteSwitching] = useState(false);
  const [remoteSwitchError, setRemoteSwitchError] = useState("");
  const displaySharedSelection = useMemo(
    () => resolveDisplaySharedSelection(sharedSelection, pendingSharedSelection),
    [sharedSelection, pendingSharedSelection],
  );
  const [presentationBucket, setPresentationBucket] = useState(() => ({
    epoch: convEpoch,
    source: "user",
    seq: 0,
    dismissedFollowSeq: 0,
  }));
  const presentationSource = presentationBucket.epoch === convEpoch ? presentationBucket.source : "user";
  const presentationSeq = presentationBucket.epoch === convEpoch ? presentationBucket.seq : 0;
  const dismissedFollowSeq = presentationBucket.epoch === convEpoch ? presentationBucket.dismissedFollowSeq : 0;
  const presentationSeqRef = useRef({ epoch: convEpoch, value: 0 });
  if (presentationSeqRef.current.epoch !== convEpoch) {
    presentationSeqRef.current = { epoch: convEpoch, value: 0 };
  }
  const presentationMetaRef = useRef({ epoch: convEpoch, source: "user", seq: 0, dismissedFollowSeq: 0 });
  if (presentationMetaRef.current.epoch !== convEpoch) {
    presentationMetaRef.current = { epoch: convEpoch, source: "user", seq: 0, dismissedFollowSeq: 0 };
  }
  const [sharedChoiceBucket, setSharedChoiceBucket] = useState(() => ({ epoch: convEpoch, value: null }));
  const sharedChoice = sharedChoiceBucket.epoch === convEpoch ? sharedChoiceBucket.value : null;
  const setSharedChoice = useCallback((updater, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setSharedChoiceBucket((prev) => {
      const cur = prev.epoch === epoch ? prev.value : null;
      const value = typeof updater === "function" ? updater(cur) : updater;
      return { epoch, value };
    });
  }, []);
  const [sharedPreview, setSharedPreview] = useState("");
  const [sharedDeleteConfirm, setSharedDeleteConfirm] = useState(null);
  const [sharedBatchDeleteConfirm, setSharedBatchDeleteConfirm] = useState(null);
  const [sharedDeleteJob, setSharedDeleteJob] = useState(null);
  const sharedDeleteJobRef = useRef(null);
  // A shared identity is created by a human "new tab" action, never by a
  // render/refresh retry.  The empty-workspace effect and a quick + click can
  // otherwise overlap before metadata has painted.  Keep that operation
  // single-flight per conversation; opening an existing local instance has a
  // separate key and remains independently retryable.
  const sharedOpenRequestsRef = useRef(createSharedOpenGate());
  const locallyClosedSharedTabsRef = useRef(new Map()); // sharedTabId -> generation
  const sharedMigrationAttemptedRef = useRef(new Set());
  const sharedSelectionIntentRef = useRef(0);
  // A list refresh commonly changes object identities.  Remembering the exact
  // selection application prevents it from replaying tab.activate (and its
  // user-facing side effects) for every poll.
  const appliedSharedSelectionRef = useRef("");
  const clearSharedRestoreTimer = useCallback(() => {
    if (sharedRestoreTimerRef.current) {
      clearTimeout(sharedRestoreTimerRef.current);
      sharedRestoreTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => {
    clearSharedRestoreTimer();
    sharedSelectionAbortRef.current?.abort();
  }, [clearSharedRestoreTimer]);
  useEffect(() => {
    // In-flight requests belong to their original workspace; invalidate them
    // before exposing the next conversation's rail.
    sharedSelectionIntentRef.current += 1;
    sharedSelectionAbortRef.current?.abort();
    sharedSelectionAbortRef.current = null;
    clearSharedRestoreTimer();
    switchEpochRef.current = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `sw-${Date.now()}-${Math.random()}`;
    switchSeqRef.current = 0;
    activationInFlightRef.current = 0;
    reconcileMismatchAttemptedRef.current = "";
    appliedSharedSelectionRef.current = "";
    locallyClosedSharedTabsRef.current.clear();
    if (sharedDeleteJobRef.current) sharedDeleteJobRef.current.cancelled = true;
    sharedOrderRevisionRef.current = { epoch: convEpoch, value: 0 };
    sharedSelectionRef.current = { epoch: convEpoch, value: EMPTY_SHARED_SELECTION };
    pendingSharedSelectionRef.current = { epoch: convEpoch, value: null };
    presentationSeqRef.current = { epoch: convEpoch, value: 0 };
    presentationMetaRef.current = { epoch: convEpoch, source: "user", seq: 0, dismissedFollowSeq: 0 };
    remoteFrameGateRef.current.reset();
    setPresentationBucket({ epoch: convEpoch, source: "user", seq: 0, dismissedFollowSeq: 0 });
    setPendingSharedSelectionBucket({ epoch: convEpoch, value: null });
    setSharedRestoreBucket({ epoch: convEpoch, value: null });
    setLegacyRestoringId(""); setRemoteSwitching(false); setRemoteSwitchError("");
    setServerWindowsBucket({ epoch: convEpoch, items: EMPTY_LIST });
    setSharedTabsBucket({ epoch: convEpoch, items: EMPTY_LIST });
    setSharedOrderRevision(0); setPendingSharedOrder(null);
    setSharedTabsFetchedBucket({ epoch: convEpoch, cid: "" });
    setSharedSelectionBucket({ epoch: convEpoch, value: EMPTY_SHARED_SELECTION });
    setSharedChoiceBucket({ epoch: convEpoch, value: null });
    setSharedDeleteConfirm(null); setSharedBatchDeleteConfirm(null); setSharedDeleteJob(null); setSharedPreview("");
  }, [conversationId, convEpoch, clearSharedRestoreTimer]);
  const dismissFollowPresentation = useCallback((epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    const curSeq = presentationSeqRef.current.epoch === epoch ? presentationSeqRef.current.value : 0;
    const prevMeta = presentationMetaRef.current.epoch === epoch
      ? presentationMetaRef.current
      : { epoch, source: "user", seq: curSeq, dismissedFollowSeq: 0 };
    const wasFollowing = prevMeta.source === "follow" && curSeq > prevMeta.dismissedFollowSeq;
    const nextDismissed = Math.max(prevMeta.dismissedFollowSeq, curSeq);
    presentationMetaRef.current = { ...prevMeta, seq: curSeq, dismissedFollowSeq: nextDismissed };
    setPresentationBucket((prev) => {
      const base = prev.epoch === epoch ? prev : { epoch, source: "user", seq: curSeq, dismissedFollowSeq: 0 };
      const targetDismissed = Math.max(base.dismissedFollowSeq, curSeq);
      if (base.dismissedFollowSeq === targetDismissed && prev.epoch === epoch) return prev;
      return { ...base, dismissedFollowSeq: targetDismissed };
    });
    if (wasFollowing) {
      appliedSharedSelectionRef.current = "";
    }
  }, []);
  const applyPresentationMeta = useCallback((payload, epoch = conversationEpochRef.current) => {
    if (!payload || typeof payload !== "object" || epoch !== conversationEpochRef.current) return;
    const hasSource = typeof payload.presentationSource === "string";
    const hasSeq = typeof payload.presentationSeq === "number" && Number.isFinite(payload.presentationSeq);
    if (!hasSource && !hasSeq) return;
    if (hasSeq) {
      presentationSeqRef.current = { epoch, value: payload.presentationSeq };
    }
    const prevMeta = presentationMetaRef.current.epoch === epoch
      ? presentationMetaRef.current
      : { epoch, source: "user", seq: 0, dismissedFollowSeq: 0 };
    presentationMetaRef.current = {
      ...prevMeta,
      source: hasSource ? payload.presentationSource : prevMeta.source,
      seq: hasSeq ? payload.presentationSeq : prevMeta.seq,
    };
    setPresentationBucket((prev) => {
      const base = prev.epoch === epoch ? prev : { epoch, source: "user", seq: 0, dismissedFollowSeq: 0 };
      return {
        ...base,
        source: hasSource ? payload.presentationSource : base.source,
        seq: hasSeq ? payload.presentationSeq : base.seq,
      };
    });
  }, []);
  const applyIncomingSharedSelection = useCallback((incoming, source = "poll", epoch = conversationEpochRef.current) => {
    if (!incoming || typeof incoming !== "object" || epoch !== conversationEpochRef.current) return;
    const outcome = reconcileIncomingSharedSelection({
      serverSelection: readSharedSelection(epoch),
      pendingSelection: readPendingSharedSelection(epoch),
      incoming,
      source,
    });
    if (outcome.cancelInFlightLocal) {
      // A genuinely newer peer selection (or server convergence) invalidated any
      // stale in-flight local POST /select so its delayed 409/200 can never
      // rebase or overwrite the authoritative selection.
      sharedSelectionIntentRef.current += 1;
    }
    writeSharedSelection(outcome.serverSelection, epoch);
    writePendingSharedSelection(outcome.pendingSelection, epoch);
    if (outcome.dismissFollow) dismissFollowPresentation(epoch);
    if (outcome.shouldSyncPending && outcome.pendingSelection && epoch === conversationEpochRef.current) {
      syncPendingSharedSelectionRef.current?.(
        outcome.pendingSelection.shared_tab_id,
        outcome.serverSelection.revision,
        epoch,
      );
    }
  }, [readSharedSelection, readPendingSharedSelection, writeSharedSelection, writePendingSharedSelection, dismissFollowPresentation]);
  const fetchSharedTabs = useCallback(async ({ source = "poll" } = {}) => {
    const capturedEpoch = conversationEpochRef.current;
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    const cid = String(conversationId || "").trim();
    if (!base || !tok || !cid) return null;
    try {
      const res = await fetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(cid)}`, {
        headers: { Authorization: `Bearer ${tok}` },
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(SHARED_SELECTION_TIMEOUT_MS) : undefined,
      });
      if (capturedEpoch !== conversationEpochRef.current) return null;
      if (!res.ok) return null;
      const data = await res.json();
      if (capturedEpoch !== conversationEpochRef.current) return null;
      const rows = Array.isArray(data?.shared_tabs) ? data.shared_tabs : [];
      const orderRevision = Number(data?.shared_order_revision || 0);
      const curOrderRev = sharedOrderRevisionRef.current.epoch === capturedEpoch ? sharedOrderRevisionRef.current.value : 0;
      if (orderRevision >= curOrderRev) {
        sharedOrderRevisionRef.current = { epoch: capturedEpoch, value: orderRevision };
        setSharedTabs(rows, capturedEpoch);
        setSharedOrderRevision(orderRevision);
      }
      setSharedTabsFetchedFor(cid, capturedEpoch);
      if (data?.shared_selection && typeof data.shared_selection === "object") {
        applyIncomingSharedSelection(data.shared_selection, source, capturedEpoch);
      }
      return rows;
    } catch { return null; }
  }, [session?.server_base_url, session?.access_token, conversationId, setSharedTabs, setSharedTabsFetchedFor, applyIncomingSharedSelection]);
  const canFetchSharedTabs = Boolean(session?.server_base_url && session?.access_token && conversationId);
  useEffect(() => {
    let active = true;
    const capturedEpoch = convEpoch;
    setSharedBootstrapFailure("");
    if (canFetchSharedTabs) {
      void fetchSharedTabs({ source: "poll" }).then(rows => {
        if (active && capturedEpoch === conversationEpochRef.current && rows === null) {
          setSharedBootstrapFailure(conversationId);
        }
      });
    }
    return () => { active = false; };
  }, [canFetchSharedTabs, conversationId, convEpoch, fetchSharedTabs]);

  // The user-wide inbox SSE is the existing real-time channel for document
  // and code workspace selections. GET is bootstrap/reconnect reconciliation.
  useEffect(() => {
    const capturedEpoch = convEpoch;
    const onSelection = (event) => {
      if (capturedEpoch !== conversationEpochRef.current) return;
      const detail = event?.detail || {};
      if (String(detail.conversationId || "") !== String(conversationId || "")) return;
      applyIncomingSharedSelection(detail.selection, "sse", capturedEpoch);
      // Selection and metadata are separate records, so either inbox ordering
      // must converge without waiting for the normal list refresh.
      void fetchSharedTabs({ source: "poll" });
    };
    const onSharedTabsChanged = (event) => {
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (String(event?.detail?.conversationId || "") === String(conversationId || "")) void fetchSharedTabs({ source: "poll" });
    };
    const onInboxReconnected = () => {
      if (capturedEpoch !== conversationEpochRef.current) return;
      void fetchSharedTabs({ source: "reconnect" });
    };
    const onBrowserOnline = () => {
      if (capturedEpoch !== conversationEpochRef.current) return;
      void fetchSharedTabs({ source: "reconnect" });
    };
    window.addEventListener("flopsInboxCobrowserSharedSelection", onSelection);
    window.addEventListener("flopsInboxCobrowserSharedTabsChanged", onSharedTabsChanged);
    window.addEventListener("flopsInboxReconnected", onInboxReconnected);
    window.addEventListener("online", onBrowserOnline);
    return () => {
      window.removeEventListener("flopsInboxCobrowserSharedSelection", onSelection);
      window.removeEventListener("flopsInboxCobrowserSharedTabsChanged", onSharedTabsChanged);
      window.removeEventListener("flopsInboxReconnected", onInboxReconnected);
      window.removeEventListener("online", onBrowserOnline);
    };
  }, [conversationId, convEpoch, fetchSharedTabs, applyIncomingSharedSelection]);

  const updateSharedSelection = useCallback((sharedTabId, requestedBaseRevision, expectedEpoch = conversationEpochRef.current) => {
    const capturedEpoch = expectedEpoch;
    if (capturedEpoch !== conversationEpochRef.current) return;
    const targetId = String(sharedTabId || "");
    const currentServer = readSharedSelection(capturedEpoch);
    const currentPending = readPendingSharedSelection(capturedEpoch);
    const startRevision = requestedBaseRevision != null
      ? Number(requestedBaseRevision)
      : Number(currentServer.revision || 0);
    const intent = ++sharedSelectionIntentRef.current;
    sharedSelectionAbortRef.current?.abort();
    const nextPending = beginPendingSharedSelection({
      previousPending: currentPending,
      serverSelection: currentServer,
      sharedTabId: targetId,
      intentId: intent,
      convEpoch: capturedEpoch,
      submittedBaseRevision: startRevision,
    });
    writePendingSharedSelection(nextPending, capturedEpoch);

    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    if (!base || !tok) {
      const failedPending = { ...nextPending, status: "failed" };
      writePendingSharedSelection(failedPending, capturedEpoch);
      return;
    }

    const submit = async (baseRevision, attempt = 0) => {
      if (capturedEpoch !== conversationEpochRef.current || intent !== sharedSelectionIntentRef.current) return;
      if (attempt > 0) {
        const curPending = readPendingSharedSelection(capturedEpoch);
        if (curPending && curPending.intentId === intent) {
          writePendingSharedSelection({
            ...curPending,
            baseRevision: Math.max(Number(curPending.baseRevision || 0), Number(baseRevision || 0)),
            submitted: recordSubmittedSelection(curPending.submitted, {
              sharedTabId: targetId,
              baseRevision,
            }),
          }, capturedEpoch);
        }
      }
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      sharedSelectionAbortRef.current = controller;
      let timer = null;
      if (controller) {
        timer = setTimeout(() => controller.abort(), SHARED_SELECTION_TIMEOUT_MS);
      }
      try {
        const res = await fetch(`${base}/api/cobrowser/shared_tabs/select`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ conversation_id: conversationId, shared_tab_id: targetId, base_revision: baseRevision }),
          signal: controller?.signal,
        });
        if (capturedEpoch !== conversationEpochRef.current) return;
        const data = await res.json().catch(() => null);
        if (capturedEpoch !== conversationEpochRef.current) return;
        if (res.ok && data?.selection) {
          if (intent === sharedSelectionIntentRef.current) {
            const accepted = acceptSharedTabSelection(readSharedSelection(capturedEpoch), data.selection);
            writeSharedSelection(accepted, capturedEpoch);
            writePendingSharedSelection(null, capturedEpoch);
            dismissFollowPresentation(capturedEpoch);
          } else {
            // Same conversation visit, superseded click's delayed 200: reconcile
            // through CAS-history so our own echo advances serverSelection for
            // rebasing without overwriting a newer local click or peer choice.
            applyIncomingSharedSelection(data.selection, "poll", capturedEpoch);
          }
          return;
        }
        // Rapid clicks or concurrent peer updates can race CAS. Rebase the latest
        // local intent up to a bounded retry count; superseded or peer-preempted
        // clicks stop immediately.
        if (
          res.status === 409
          && attempt < SHARED_SELECTION_MAX_CONFLICT_RETRIES
          && capturedEpoch === conversationEpochRef.current
          && intent === sharedSelectionIntentRef.current
        ) {
          let latestSelection = data?.selection && typeof data.selection === "object" ? data.selection : null;
          if (!latestSelection) {
            const fresh = await fetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(conversationId)}`, {
              headers: { Authorization: `Bearer ${tok}` },
              signal: controller?.signal,
            });
            if (capturedEpoch !== conversationEpochRef.current) return;
            const snapshot = fresh.ok ? await fresh.json().catch(() => null) : null;
            if (capturedEpoch !== conversationEpochRef.current) return;
            latestSelection = snapshot?.shared_selection && typeof snapshot.shared_selection === "object"
              ? snapshot.shared_selection
              : null;
          }
          if (latestSelection && capturedEpoch === conversationEpochRef.current && intent === sharedSelectionIntentRef.current) {
            const accepted = acceptSharedTabSelection(readSharedSelection(capturedEpoch), latestSelection);
            writeSharedSelection(accepted, capturedEpoch);
            await submit(Number(accepted.revision || 0), attempt + 1);
            return;
          }
        }
        if (capturedEpoch === conversationEpochRef.current && intent === sharedSelectionIntentRef.current) {
          const curPending = readPendingSharedSelection(capturedEpoch);
          const failedPending = { ...(curPending || nextPending), shared_tab_id: targetId, intentId: intent, status: "failed" };
          writePendingSharedSelection(failedPending, capturedEpoch);
          setCmdError("云端标签选中同步失败（弱网或冲突），本机视图已保留；网络恢复后将自动同步。");
        }
      } catch {
        if (capturedEpoch === conversationEpochRef.current && intent === sharedSelectionIntentRef.current) {
          const curPending = readPendingSharedSelection(capturedEpoch);
          const failedPending = { ...(curPending || nextPending), shared_tab_id: targetId, intentId: intent, status: "failed" };
          writePendingSharedSelection(failedPending, capturedEpoch);
          setCmdError("云端标签选中同步超时或网络不通，本机视图已保留；网络恢复后将自动同步。");
        }
      } finally {
        if (timer) clearTimeout(timer);
        if (sharedSelectionAbortRef.current === controller) sharedSelectionAbortRef.current = null;
      }
    };
    void submit(startRevision, 0);
  }, [
    session?.server_base_url,
    session?.access_token,
    conversationId,
    readSharedSelection,
    readPendingSharedSelection,
    writeSharedSelection,
    writePendingSharedSelection,
    dismissFollowPresentation,
    applyIncomingSharedSelection,
  ]);
  syncPendingSharedSelectionRef.current = updateSharedSelection;

  const clearSharedSelection = useCallback(() => {
    const epoch = conversationEpochRef.current;
    if (readSharedSelection(epoch).shared_tab_id || readPendingSharedSelection(epoch)?.shared_tab_id) {
      updateSharedSelection("", undefined, epoch);
    }
  }, [readSharedSelection, readPendingSharedSelection, updateSharedSelection]);

  /** 最近一次**成功**拉取的发起时刻。allTabs 用它判定「本地有、服务端没有」的窗口是新开的
   *  还是已经被别处删掉的：拉取必须晚于本地出现和服务端发布 ACK，缺席才构成删除证据。 */
  const [serverFetchedAt, setServerFetchedAt] = useState(0);
  useEffect(() => setServerFetchedAt(0), [conversationId]);

  const fetchServerWindows = useCallback(async () => {
    const capturedEpoch = conversationEpochRef.current;
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    const cid = String(conversationId || "").trim();
    if (!base || !tok || !cid) return;
    const startedAt = Date.now();
    try {
      const res = await fetch(`${base}/api/cobrowser/windows?conversation_id=${encodeURIComponent(cid)}`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (!res.ok) return;
      const data = await res.json();
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (!Array.isArray(data?.windows)) return;
      setServerWindows(data.windows, capturedEpoch);
      setServerFetchedAt(startedAt);
      return data.windows;
    } catch {
      /* 离线/抖动：保留上一次结果，下一拍再刷 */
    }
  }, [session?.server_base_url, session?.access_token, conversationId, setServerWindows]);

  useEffect(() => {
    // 首轮无条件拉（不等 paneActive）：影子标签是「之前开过什么」的唯一来源，面板一挂载就该有。
    void fetchServerWindows();
    if (!paneActive) return undefined;
    // 另一端开窗口不会推送到这里，低频轮询即可（标签条不是高频信息）。
    const t = setInterval(() => void fetchServerWindows(), 15000);
    return () => clearInterval(t);
  }, [paneActive, fetchServerWindows]);

  /** 用户手动切换的查看目标（点「影子·远端」标签切到那台机器看）。这是**视图选择**，
   *  不改变 agent 的路由（agent 走服务端会话绑定）。换对话时清空。 */
  const [viewTargetOverride, setViewTargetOverride] = useState("");
  useEffect(() => setViewTargetOverride(""), [conversationId]);

  /** 用户主动操作失败时的一句话。
   *
   *  relayTo 把所有失败（HTTP 非 2xx、执行端不在线、网络异常）都吞成 null —— 对轮询是对的，
   *  对**用户点的按钮**是灾难：点了没反应，既不知道有没有发出去，也不知道错在哪。
   *  这里给出唯一的可见出口，几秒后自动消失。
   *
   *  声明位置刻意提到 sendCmdTo 之前：useCallback 的依赖数组在渲染期就求值，放在下面会撞 TDZ。 */
  const [cmdError, setCmdError] = useState("");
  useEffect(() => {
    if (!cmdError) return undefined;
    const t = setTimeout(() => setCmdError(""), 8000);
    return () => clearTimeout(t);
  }, [cmdError]);
  useEffect(() => setCmdError(""), [conversationId]);

  /** 该对话的窗口按执行端分布：executorId → {count, lastAt}。这是「浏览器物理上在哪」的事实。 */
  const windowsByExecutor = useMemo(() => groupWindowsByExecutor(serverWindows), [serverWindows]);

  // 跨机判定（UI≠executor）：浏览器是 executor 上的本地资源，这一列同一时刻只能显示**一台**机器的。
  //
  // 判据优先级（越靠前越权威）：
  // 判据见 cobrowserRouting.js：用户手选 > 本机优先 > （本机托管不了时）窗口物理位置 > 路由镜像。
  // **刻意不消费 agent 的会话默认执行端**——那是「工具在哪跑」，不是「人要看哪台」。
  const routing = useMemo(
    () => deriveBrowserTarget({ devices, windowsByExecutor, localDeviceId, viewTargetOverride }),
    [devices, windowsByExecutor, localDeviceId, viewTargetOverride],
  );

  const targetDeviceId = routing?.targetId || "";
  const isCross = isCrossTarget(routing, localDeviceId);
  const crossDeviceId = isCross ? targetDeviceId : "";
  const crossDeviceName = routing?.targetName || targetDeviceId;
  const crossOffline = isCross && !routing?.targetOnline;
  const viewportWrapRef = useRef(null);
  const anchorRef = useRef(null);
  const canvasRef = useRef(null);
  const frameBufferRef = useRef(null);
  const relayBusyRef = useRef(false);
  const relayStatsRef = useRef(createRelayStats());
  const lastFrameRef = useRef({ cssW: 0, cssH: 0, imgW: 0, imgH: 0, content: null, boxW: 0, boxH: 0, windowId: "" });

  // 跨机中继 RPC：POST /api/cobrowser/exec，经 server 转发到**指定** executor 的浏览器（非 LLM 路径）。
  const relayTo = useCallback(
    async (deviceId, command, cmdArgs = {}, timing = null) => {
      const base = String(session?.server_base_url || "").replace(/\/+$/, "");
      const tok = String(session?.access_token || "").trim();
      if (!base || !deviceId) return null;
      try {
        // Keep a distinct URL for this non-overlapping probe loop. Reuse it across
        // samples so the CORS preflight cache is not invalidated every 3 seconds.
        const url = `${base}/api/cobrowser/exec${timing ? `?timing=${timing.requestKey}` : ""}`;
        const request = async () => {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
            body: JSON.stringify({ device_id: deviceId, conversation_id: conversationId, command, args: cmdArgs }),
          });
          if (!res.ok) return null;
          return await res.json();
        };
        if (!timing) return await request();
        const measured = await measureRelayRequest(url, request);
        Object.assign(timing, measured.timing);
        return measured.result;
      } catch {
        return null;
      }
    },
    [session, conversationId],
  );

  /** 发给「当前查看的那台」。关闭别的设备上的窗口时要用 relayTo 指名道姓，不能用这个。 */
  const relay = useCallback(
    (command, cmdArgs = {}, timing = null) => (crossDeviceId ? relayTo(crossDeviceId, command, cmdArgs, timing) : Promise.resolve(null)),
    [relayTo, crossDeviceId],
  );

  // A preview is a single already-supported relay frame, held only in React
  // memory. It is deliberately blurred and discarded on deselection; neither
  // Redis nor the shared-tab API sees image bytes.
  useEffect(() => {
    const row = sharedChoice?.instances?.find((item) => item?.device_id && item.device_id !== localDeviceId);
    if (!row) { setSharedPreview(""); return undefined; }
    let alive = true;
    setSharedPreview("");
    void relayTo(row.device_id, "frame.grab", { quality: 35 }).then((raw) => {
      const value = cmdPayload(raw);
      if (alive && value?.base64) setSharedPreview(`data:${value.mime || "image/jpeg"};base64,${value.base64}`);
    });
    return () => { alive = false; };
  }, [sharedChoice, localDeviceId, relayTo]);

  /** **唯一命令出口**：一律走「前端 → 服务器 → 执行端 → 浏览器资源」完整通路，本机远端一视同仁。
   *
   *  此前是 `isCross ? relay : browser.command` 双通路：同机抄近道走 Electron IPC，跨机才走中继。
   *  两条路的语义、返回形态、失败模式都不同，导致同一个功能在本机能用、跨机不能用（或反过来）
   *  的问题反复出现——跨机关闭窗口那个 bug 就是典型：本机分支真关了窗口，远端分支只删了条记录。
   *
   *  统一之后只有一套语义，一处修好处处生效。代价是**断网即不可操作**——这是明确接受的取舍：
   *  Flops 整体本就依赖服务器，浏览器资源也确实长在某台执行端上，本机只是恰好是其中一台。
   *
   *  注意：setBounds / setVisible / identify / attachUI / onState / onActivity **不在此列**——
   *  它们是本地视图管线（原生 view 的定位显隐、渲染层订阅），语义上没有「远端」可言，仍走 IPC。 */
  /** 指名道姓发给某台执行端。**所有**命令都必须经这里，包括发给本机的——
   *
   *  「＋」曾经绕过这个出口直接调 relayTo，代价立刻显形：它既没有日志（排查时只能看到 get_state，
   *  看不到 tab.new 到底发没发出去），失败也无人接住（relayTo 一律吞成 null）。用户点了没反应，
   *  而我们连"发出去了吗、服务端怎么答的"都答不上来。这正是上一轮统一通路要消灭的分叉。 */
  const restorePresentationRef = useRef(null);
  const sendCmdTo = useCallback(
    async (deviceId, command, cmdArgs = {}) => {
      const target = String(deviceId || "").trim();
      const where = target ? target + (target === localDeviceId ? "(本机)" : "(远端)") : "(空!)";
      const restoresPresentation = target === localDeviceId && ["tab.activate", "tab.new"].includes(command);
      if (restoresPresentation) await restorePresentationRef.current?.("tab-before");
      const res = await relayTo(target, command, cmdArgs);
      if (restoresPresentation) await restorePresentationRef.current?.("tab-after");
      // 失败必须留痕。null＝请求本身没成（缺 base/deviceId、非 2xx、网络异常），
      // {ok:false}＝服务端或执行端明确拒绝（不在线、白名单、浏览器桥不可用……）。
      if (!res || res.ok === false) {
        const why = !target
          ? "没有目标执行端（session.device_id 为空且路由未定）"
          : res && res.error
            ? String(res.error)
            : "请求未成功（网络 / 非 2xx / 执行端不在线）";
        try {
          // Navigation diagnostics are memory-only; do not log URLs or response state.
          if (!res?.navigation) console.warn("[cobrowser] 命令失败:", command, "→", where, "|", why);
        } catch (_e) {}
        setCmdError(`${COMMAND_CN[command] || command}失败：${why}`);
      }
      return res;
    },
    // **刻意不依赖 routing**。它曾因为日志里读 routing?.reason 而被列进来，函数体早已不再引用它，
    // 而 routing 是个 useMemo 对象，devices / serverWindows 每 15s 轮询各换一次新数组就让它换新
    // 身份 → sendCmdTo → sendCmd → refreshState 连锁换新 → 可见性 effect（依赖 refreshState）被
    // 重挂 → cleanup 的 setVisible(false) 与 body 的 setVisible(true) 背靠背各发一次。
    // 那对 IPC 曾是「画面周期性抽搐」的触发源（现已由隐藏位只平移不缩放根治），留着也只是白跑。
    [relayTo, localDeviceId],
  );

  /** **唯一命令出口**（发给当前查看的那台）。 */
  const sendCmd = useCallback(
    (command, cmdArgs = {}) => sendCmdTo(targetDeviceId, command, cmdArgs),
    [sendCmdTo, targetDeviceId],
  );

  /**
   * 仅限「本机已有实体的呈现切换」（tab.activate / sharedtab.default）的本地 IPC 快通路。
   * 跨机目标仍走既有服务器中继；导航、开新页、恢复缺失实体等命令绝不走此处。
   */
  const switchPresentation = useCallback(
    async (command, cmdArgs = {}) => {
      const capturedEpoch = conversationEpochRef.current;
      const switchSeq = ++switchSeqRef.current;
      const argsWithOrder = {
        ...cmdArgs,
        switchEpoch: switchEpochRef.current,
        switchSeq,
      };
      const isLocalTarget = !!targetDeviceId && !!localDeviceId && targetDeviceId === localDeviceId;
      if (isLocalTarget && typeof browser?.command === "function") {
        await restorePresentationRef.current?.("tab-before");
        if (capturedEpoch !== conversationEpochRef.current) {
          return { ok: false, stale: true, error: "conversation_changed" };
        }
        let raw = null;
        try {
          raw = await dispatchCobrowserPresentationSwitch({
            browser,
            conversationId,
            localDeviceId,
            targetDeviceId,
            command,
            args: argsWithOrder,
            relay: sendCmd,
          });
        } catch (error) {
          raw = { ok: false, error: String(error?.message || error) };
        }
        if (capturedEpoch !== conversationEpochRef.current) {
          return { ok: false, stale: true, error: "conversation_changed" };
        }
        const payload = cmdPayload(raw);
        if (!payload || payload.ok === false) {
          const why = payload?.error || raw?.error || "本机切换失败";
          setCmdError(`${COMMAND_CN[command] || command}失败：${why}`);
          return { ok: false, error: why };
        }
        if (!payload.stale) {
          await restorePresentationRef.current?.("tab-after");
        }
        return payload;
      }
      const raw = await sendCmd(command, argsWithOrder);
      if (capturedEpoch !== conversationEpochRef.current) {
        return { ok: false, stale: true, error: "conversation_changed" };
      }
      const payload = cmdPayload(raw);
      return payload || { ok: false, error: raw?.error || "relay_failed" };
    },
    [browser, conversationId, localDeviceId, targetDeviceId, sendCmd],
  );

  // Always read consumption from this machine, even while the pane is viewing a remote page.
  const [localNewtabState, setLocalNewtabState] = useState(null);
  const localNewtabsReady = !browser || localNewtabState?.executorId === localDeviceId;
  const consumedNewtabIds = useMemo(() => new Set(localNewtabsReady ? localNewtabState?.consumedNewtabIds || [] : []),
    [localNewtabState, localNewtabsReady]);
  useEffect(() => {
    if (!browser || !localDeviceId) return undefined;
    let cancelled = false;
    let sawBroadcast = false;
    const accept = (data) => {
      const snapshot = localNewtabSnapshot(data, localDeviceId);
      if (!cancelled && snapshot) setLocalNewtabState(snapshot);
      return !!snapshot;
    };
    const off = browser.onState((data) => {
      if (accept(data)) sawBroadcast = true;
    });
    void browser.command("get_state", {}, conversationId).then((raw) => {
      if (!sawBroadcast) accept(cmdPayload(raw));
    }).catch(() => {});
    return () => { cancelled = true; off?.(); };
  }, [browser, localDeviceId, conversationId]);

  const [tabsBucket, setTabsBucket] = useState(() => ({ epoch: convEpoch, items: EMPTY_LIST }));
  const tabs = tabsBucket.epoch === convEpoch ? tabsBucket.items : EMPTY_LIST;
  const tabsForAuxReclaimRef = useRef(tabs);
  tabsForAuxReclaimRef.current = tabs;
  const setTabs = useCallback((updater, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setTabsBucket((prev) => {
      const cur = prev.epoch === epoch ? prev.items : EMPTY_LIST;
      const items = typeof updater === "function" ? updater(cur) : updater;
      return { epoch, items };
    });
  }, []);
  const [activeIdBucket, setActiveIdBucket] = useState(() => ({ epoch: convEpoch, value: null }));
  const activeId = activeIdBucket.epoch === convEpoch ? activeIdBucket.value : null;
  const setActiveId = useCallback((updater, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setActiveIdBucket((prev) => {
      const cur = prev.epoch === epoch ? prev.value : null;
      const value = typeof updater === "function" ? updater(cur) : updater;
      return { epoch, value };
    });
  }, []);
  auxReclaimActivateRef.current = (reclaimedLocalId) => {
    const epoch = conversationEpochRef.current;
    setLocalMainSharedOverrideId("");
    setActiveId(reclaimedLocalId, epoch);
    // R4: never call onSelectLayoutMode("cobrowser") (which mutates server cowriter_layout
    // and hijacks unrelated/background modes). Only invoke purely-local restore callback.
    if (!paneActiveRef.current && typeof onLocalRestoreFromAuxRef.current === "function") {
      onLocalRestoreFromAuxRef.current({ activateInMain: true });
    }
    const localTab = (tabsForAuxReclaimRef.current || []).find((tab) => tab && tab.id === reclaimedLocalId);
    if (localTab?.sharedTabId && typeof syncPendingSharedSelectionRef.current === "function") {
      const sharedRow = (sharedTabsRef.current || []).find((row) => row?.shared_tab_id === localTab.sharedTabId);
      if (sharedRow) {
        syncPendingSharedSelectionRef.current(sharedRow.shared_tab_id, undefined, epoch);
      }
    }
  };
  // Native broadcasts supersede reads/creation replies already in flight.
  const nativeStateEpochRef = useRef(0);
  /** agent 的工作标签（主进程 conv.agentWindowId）。跟随关掉时它可以不是 activeId ——
   *  标签条据此点一颗小点，否则「agent 在后台标签里干活」对用户就是全然不可见的。 */
  const [agentActiveId, setAgentActiveId] = useState(null);
  const [bookmarks, setBookmarks] = useState([]);
  const [controlHolder, setControlHolder] = useState("idle");
  /** 视图是否跟随 agent（per-对话，主进程权威 + 本机落盘）。默认 true —— 与主进程 getConv 一致，
   *  免得首帧显示"不跟随"、拿到广播后又跳回"跟随"。 */
  const [followAgent, setFollowAgentState] = useState(true);
  const [activityLog, setActivityLog] = useState([]);
  const [agentBusy, setAgentBusy] = useState(false);
  const [reloadPressed, setReloadPressed] = useState(false);
  const reloadFeedbackTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(reloadFeedbackTimerRef.current), []);

  // Device-local browser management tabs (flops://passwords, flops://history,
  // flops://data, flops://permissions). Never synced to serverWindows/sharedTabs
  // or browserView's website registry; isolated from peer devices and agents.
  const managementBridge = typeof window !== "undefined" ? window.cobrowserManagement : null;
  const [internalTabs, setInternalTabs] = useState([]);
  const [activeInternalTabId, setActiveInternalTabId] = useState(null);
  const [addressBarHidden, setAddressBarHidden] = useState(false);
  const addressBlurRef = useRef(null);
  const chromeMenuOpenRef = useRef(false);
  const [internalRefreshNonce, setInternalRefreshNonce] = useState(0);
  const internalTabsRef = useRef([]);
  internalTabsRef.current = internalTabs;
  const activeInternalTab = useMemo(
    () => (activeInternalTabId ? internalTabs.find((t) => t.id === activeInternalTabId) || null : null),
    [internalTabs, activeInternalTabId],
  );
  useEffect(() => {
    setInternalTabs([]);
    setActiveInternalTabId(null);
    void managementBridge?.passwordSurface?.({ action: "close" });
  }, [conversationId, managementBridge]);
  useEffect(() => () => {
    void managementBridge?.passwordSurface?.({ action: "close" });
  }, [managementBridge]);

  // Pure local display-layer filter: tabs whose live local entity is hosted in an
  // auxiliary window are hidden from main window's tab bar & presentation (no placeholder,
  // no "已移出" card, no server layout/ownership mutation).
  const isLocalIdAuxHidden = useCallback(
    (lid) => Boolean(!isCross && lid && auxPlacementForLocalId(lid)),
    [isCross, auxPlacementForLocalId],
  );
  const auxHiddenSharedIds = useMemo(() => {
    const set = new Set();
    if (isCross) return set;
    for (const t of tabs) {
      if (t?.id && t?.sharedTabId && auxPlacementForLocalId(t.id)) {
        set.add(String(t.sharedTabId));
      }
    }
    for (const shared of sharedTabs) {
      const sid = String(shared?.shared_tab_id || "").trim();
      if (!sid) continue;
      for (const inst of Array.isArray(shared?.instances) ? shared.instances : []) {
        if (!inst) continue;
        if (localDeviceId && inst.device_id && String(inst.device_id) !== String(localDeviceId)) continue;
        const instWinId = String(inst.window_id || inst.local_window_id || inst.localId || "").trim();
        if (instWinId && auxPlacementForLocalId(instWinId)) {
          set.add(sid);
        }
      }
    }
    return set;
  }, [tabs, sharedTabs, isCross, localDeviceId, auxPlacementForLocalId]);
  const mainEffectiveDisplaySharedSelection = useMemo(() => {
    const cloudId = String(displaySharedSelection?.shared_tab_id || "");
    if (!cloudId || !auxHiddenSharedIds.has(cloudId)) return displaySharedSelection;
    if (localMainSharedOverrideId && !auxHiddenSharedIds.has(localMainSharedOverrideId) &&
        sharedTabs.some((row) => row?.shared_tab_id === localMainSharedOverrideId)) {
      return { ...displaySharedSelection, shared_tab_id: localMainSharedOverrideId };
    }
    return { ...displaySharedSelection, shared_tab_id: "" };
  }, [displaySharedSelection, auxHiddenSharedIds, localMainSharedOverrideId, sharedTabs]);
  const mainVisibleLiveTabs = useMemo(
    () => (!isCross ? tabs.filter((t) => !(t?.id && auxPlacementForLocalId(t.id))) : tabs),
    [tabs, isCross, auxPlacementForLocalId],
  );
  const mainVisibleActiveId = activeId && !isLocalIdAuxHidden(activeId) ? activeId : null;
  const activeTab = mainVisibleLiveTabs.find((t) => t.id === mainVisibleActiveId) || null;
  const activePendingSharedClaim = !!activeTab?.awaitingSharedClaim;
  const effectivePresentation = useMemo(
    () => resolveEffectivePresentation({
      activeInternalTab,
      activeId: mainVisibleActiveId,
      activeTab,
      tabs: mainVisibleLiveTabs,
      sharedTabs: sharedTabs.filter((row) => !auxHiddenSharedIds.has(String(row?.shared_tab_id || ""))),
      sharedSelection: mainEffectiveDisplaySharedSelection,
      presentationSource,
      presentationSeq,
      dismissedFollowSeq,
      sharedChoice,
      localDeviceId,
      homeUrl: HOME_URL,
    }),
    [activeInternalTab, mainVisibleActiveId, activeTab, mainVisibleLiveTabs, sharedTabs, auxHiddenSharedIds, mainEffectiveDisplaySharedSelection, presentationSource, presentationSeq, dismissedFollowSeq, sharedChoice, localDeviceId],
  );
  const followPresenting = effectivePresentation.followPresenting;
  const effectiveSharedSelectionId = effectivePresentation.effectiveSharedSelectionId;
  const selectedSharedTab = effectivePresentation.selectedSharedTab;
  const selectedSharedLocalTab = effectivePresentation.selectedSharedLocalTab;
  const selectedSharedHasLocalInstance = !!selectedSharedTab?.instances?.some(
    (row) => row?.device_id === localDeviceId,
  );
  const showingSharedChoice = effectivePresentation.showingSharedChoice;
  // Mirror canonical_url into the address bar whenever the selected shared
  // identity has no live website entity here (preview-choice / locally closed).
  const addressTab = followPresenting
    ? activeTab
    : activeInternalTab
      ? { url: activeInternalTab.url, navigation: null }
      : selectedSharedTab
        ? (showingSharedChoice || !selectedSharedLocalTab
            ? { url: selectedSharedTab.canonical_url || "", navigation: null }
            : selectedSharedLocalTab)
        : activeTab;
  const addressInput = useBrowserAddress(
    JSON.stringify([conversationId, targetDeviceId, activeInternalTab ? `${activeInternalTab.id}:${activeInternalTab.url}` : (followPresenting ? `follow:${activeId}` : (selectedSharedTab?.shared_tab_id || activeId))]),
    addressTab,
  );
  const address = addressInput.value;
  addressBlurRef.current = addressInput.blur;
  const remoteDefaultPage = isCross && isDefaultPageTab(activeTab);
  const legacyDefaultPage = isDefaultPageTab(activeTab) && activeTab?.special !== "newtab";

  // Electron callbacks and legacy overrides own this card. Raw CDP
  // observations do not prove native presentation was suppressed.
  // This same ownership gate controls occlusion, input blocking and Escape.
  const pendingDialog = dialogForCard(activeTab?.pendingDialog);

  const dialogKey = pendingDialog ? String(pendingDialog.requestId || pendingDialog.at || "1") : "";

  /** 原生视图**让位**的两个来源，统一成一条路：
   *    ① 挂起弹窗 —— 页面等待主进程应答，我们的弹窗要浮上来；
   *    ② 浮层遮挡认领 —— 下拉/右键菜单要浮上来（见 lib/browserOcclusionRegistry.js）。
   *  合并成一个 stillReason 是刻意的：两套各自抓图、各自控显隐的话，菜单在弹窗期间打开就会
   *  互相覆盖对方的图、并对 setVisible 打架。弹窗优先——它那张图是页面冻住那一刻抓的，更准。 */
  /** 视口此刻**真的**在屏幕上吗 / 上面压着东西吗 —— 观察 DOM 得出，不枚举页面和浮层。
   *  见 lib/nativeViewportVisibility.js：判据是锚点的 checkVisibility + elementsFromPoint 采样。
   *  跨机时不必探测（那边是 DOM 画布，浮层本来就盖得住）。 */
  const surfacePresence = useViewportSurfacePresence(viewportWrapRef, { active: !!paneActive && (!isCross || !!activeInternalTab), refreshKey: `${reflowSignal}:${addressBarHidden}` });
  const presence = useNativeViewportPresence(anchorRef, {
    active: !!paneActive && !isCross && !activeInternalTab,
    refreshKey: `${activeId}:${showingSharedChoice}:${addressBarHidden}`,
    targetKey: `${isCross}:${showingSharedChoice}:${activeInternalTab?.id || ""}`,
  });
  const passwordSurfacePresence = useNativeViewportPresence(viewportWrapRef, {
    active: !!paneActive && activeInternalTab?.kind === "passwords",
    refreshKey: `${activeInternalTab?.openRevision || 0}:${reflowSignal}:${addressBarHidden}`,
    targetKey: `${activeInternalTab?.id || ""}`,
  });
  /** 显式认领**降级为逃生舱**：几何探测看不见 pointer-events:none 的装饰浮层，也赶不上
   *  「浮层已决定要开、但还没落进 DOM」的那一帧。主路是上面的 presence。 */
  const occludedByClaim = useIsBrowserOccluded();
  const occluded = presence.occluded || occludedByClaim;
  /** 网页 showDocument 请求的确认卡（见下方 showDoc 一节）：与 JS 弹窗同款，也要原生视图让位。 */
  const [showDocCard, setShowDocCard] = useState(null);
  const [externalRefBusy, setExternalRefBusy] = useState(false);
  const [externalWaitBusy, setExternalWaitBusy] = useState(false);
  const [webauthnWaiting, setWebauthnWaiting] = useState(null);
  useEffect(() => {
    if (!browser || typeof browser.onWebAuthnWaiting !== "function") return undefined;
    let alive = true;
    void browser.getWebAuthnWaiting?.().then((res) => {
      if (alive && res?.ok) setWebauthnWaiting(res.waiting || null);
    }).catch(() => {});
    const off = browser.onWebAuthnWaiting((payload) => {
      if (alive) setWebauthnWaiting(payload || null);
    });
    return () => { alive = false; off?.(); };
  }, [browser]);
  const stillReason = pendingDialog
    ? `dialog:${dialogKey}`
    : showDocCard
      ? `showdoc:${showDocCard.requestId}`
      : externalRefBusy
        ? "external-reference"
        : externalWaitBusy
        ? "external-wait"
        : occluded
        ? "overlay"
        : "";

  /** 视口定格图：`undefined`＝还没取，`string|null`＝取过了（null＝没取到）。
   *
   *  三态是必须的，不能只用 `string|null`：下面那个可见性 effect 要等**取回来之后**才把原生视图
   *  挪开 —— 先挪开再等图片，中间就会闪一帧空白面板，正是上一轮修掉的观感问题。 */
  const [viewportStill, setViewportStill] = useState(undefined);
  useEffect(() => {
    if (!browser || !stillReason || isCross) {
      setViewportStill(undefined); // 无需让位 / 跨机（中继画面本身就是 DOM，浮层自然盖得住）
      return undefined;
    }
    let alive = true;
    void (async () => {
      let img = null;
      try {
        const r = await browser.viewportStill(conversationId);
        img = (r && r.result && r.result.still) || null;
      } catch (_e) {
        img = null;
      }
      if (alive) setViewportStill(img); // 取不到也要落定成 null，否则视图永远不让位、浮层看不见
    })();
    return () => {
      alive = false;
    };
  }, [browser, conversationId, stillReason, isCross]);

  /** 导航态直接从当前活动标签派生，**不另存一份 state**。
   *
   *  tabs 本机由主进程的 browser:state 广播实时推（导航事件一触发就推），跨机由 frame.grab
   *  每拍回包更新 —— 导航态挂在它上面就自动跟着走，不需要任何额外的轮询或刷新调用。
   *
   *  此前是一份独立的 navState，只有 refreshState()（get_state）写它；而 refreshState 只在
   *  挂载 / 切执行端 / 从全屏回收时被调，页面内导航一次都不会触发。于是它永远停在新窗口刚建好
   *  那一刻的 canGoBack=false，前进后退按钮就此永久置灰。单一事实源杜绝这种「tabs 更新了、
   *  navState 没跟上」的偏差。 */
  const navState = activeInternalTab
    ? { canGoBack: false, canGoForward: false, loading: false }
    : {
        canGoBack: !!activeTab?.canGoBack,
        canGoForward: !!activeTab?.canGoForward,
        loading: !!activeTab?.loading,
      };

  // 实时标签的全局 id：主进程给的是稳定的 tab-object id，服务端记录统一带执行端前缀。
  // 「有活 session」= 该 object id 出现在实时标签里；否则它就是下面的影子标签。
  const liveGlobalIds = useMemo(
    () => new Set(tabs.map((t) => (t.globalId || `${targetDeviceId}:${t.id}`))),
    [tabs, targetDeviceId],
  );


  /** device_id → 人类可读设备名。图标只表达「不在这台机器上」，具体是哪台留给 hover 说明。 */
  const deviceNameOf = useCallback(
    (eid) => {
      const d = (devices || []).find((x) => x.deviceId === eid);
      return (d && (d.name || d.deviceId)) || eid || "未知设备";
    },
    [devices],
  );

  /** 本机此刻能不能真的托管浏览器 —— 即「＋」有没有资格落在本机。
   *
   *  判据必须是**服务端的执行端注册表**（/api/local_executor/devices），不能只看 session.device_id
   *  非空：这台机器有没有以执行端身份连上服务器、有没有上报 executor.browser，是服务器说了算的。
   *  统一走中继之后尤其如此 —— 命令是 POST /api/cobrowser/exec 由服务器按 device_id 转发的，
   *  发给一个服务器路由不到的 id，只会得到一个被 relayTo 吞掉的 null。
   *
   *  这正是刚才那个 bug：把「＋」的落点直接钉成 localDeviceId，而本机压根不在注册表里
   *  （所以路由才会一直把视图推到远端），于是点「＋」既不落本机也不落远端，静默什么都没发生。 */
  /** 某台执行端此刻能不能托管浏览器（在线 + 上报了 executor.browser）。判据是**服务端的执行端
   *  注册表**，不是本地推测 —— 见 localCanHostBrowser 的注释，那是同一条判据的本机特例。 */
  const canHostBrowser = useCallback(
    (eid) => {
      if (!eid) return false;
      const d = (devices || []).find((x) => x.deviceId === eid);
      return !!(d && d.online && Array.isArray(d.capabilities) && d.capabilities.includes("executor.browser"));
    },
    [devices],
  );

  const localCanHostBrowser = useMemo(() => canHostBrowser(localDeviceId), [canHostBrowser, localDeviceId]);
  const canHostSharedTabs = useCallback(
    (eid) => {
      const d = (devices || []).find((x) => x.deviceId === eid);
      return hasSharedTabV2Capability(d);
    },
    [devices],
  );
  const localCanHostSharedTabs = useMemo(() => canHostSharedTabs(localDeviceId), [canHostSharedTabs, localDeviceId]);

  // Migration is device-scoped and one-to-one, never URL-based.  It runs only
  // after this executor advertises the real v2 capability; old/unknown devices
  // retain their untouched v1 records and therefore cannot be broken by this UI.
  useEffect(() => {
    if (!localCanHostSharedTabs || !localDeviceId) return;
    const candidates = (serverWindows || []).filter((row) =>
      row?.executor_id === localDeviceId && row?.special !== "newtab" && !row?.shared_with?.length && row?.window_id,
    );
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    if (!base || !tok) return;
    for (const row of candidates) {
      const key = String(row.window_id);
      if (sharedMigrationAttemptedRef.current.has(key)) continue;
      sharedMigrationAttemptedRef.current.add(key);
      void fetch(`${base}/api/cobrowser/shared_tabs/migrate_legacy`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ conversation_id: conversationId, device_id: localDeviceId, window_id: key }),
      }).then((res) => {
        if (res.ok) { void fetchServerWindows(); void fetchSharedTabs(); }
      }).catch(() => {});
    }
  }, [serverWindows, localCanHostSharedTabs, localDeviceId, session?.server_base_url, session?.access_token, conversationId, fetchServerWindows, fetchSharedTabs]);

  /** 刚被用户点叉、但服务端记录可能还没删干净的窗口（globalId）。
   *
   *  为什么需要它：allTabs 以 serverWindows 为骨架、用 tabs 标记谁活着。点叉后本机 session
   *  立刻没了（broadcastConvState 秒回），但客户端缓存的 serverWindows 里那条记录还在，
   *  于是它不是消失、而是**降级成虚线影子**——看起来像"离线了"，要等下一拍 15s 轮询才真没。
   *  这里先本地隐藏，等服务端确认后再放手；万一删除失败，下一拍轮询会把它恢复显示，
   *  不会造成「以为删了其实还在」的假象。 */
  /** 本机活窗口首次被看到的时刻（globalId → ts），用于判断「服务端没有它」是没来得及同步、
   *  还是已被别处删除。仅作缓存，不参与渲染。 */
  const firstSeenLiveRef = useRef(new Map());
  useEffect(() => {
    firstSeenLiveRef.current = new Map();
  }, [conversationId]);

  const [justClosed, setJustClosed] = useState(() => new Set());
  useEffect(() => setJustClosed(new Set()), [conversationId]);

  /** **关闭墓碑**：本会话主动关掉过的 globalId → 关闭时刻。allTabs 第二趟据此拒绝"复活"。
   *
   *  为什么 justClosed 不够：它只活到「POST 回来 + 重拉列表」为止（closeTabs 末尾就撤），
   *  而**实体（WebContentsView）的死比记录的死晚**——中间那段窗口里，标签在 meta 里已经没了、
   *  在本机 `tabs` 里却还活着，正好命中第二趟那条「本机活着、服务端没有 → 大概是刚开还没同步」
   *  的兜底，于是被当作新标签重新 push 回列表：**关掉的标签闪回来**，要等下一拍 15s 轮询
   *  把它证伪才真的消失。用户看到的就是「关掉 → 闪一下又出现 → 过一会儿才没」。
   *
   *  这段窗口比想象中长得多，2.5 秒的等待盖不住它：
   *    - `unshared` / 403 / 没有 executorId 这几条分支根本不回收实体，closeOne 直接就返回了；
   *    - reap 的 HTTP 响应与主进程 `broadcastConvState` 是两条独立通道，响应先到是常态；
   *    - 执行端是旧版（中继白名单没有 window.reap）时 reap 秒失败，实体活到 60s 对账才死；
   *    - 远端设备的 `tabs` 靠抓帧/get_state 轮询刷新，与 reap 完全不同步。
   *
   *  所以正确的判据不是"等实体死"，而是**"这条记录是我自己删的"**——这件事一旦发生就是确定的，
   *  不依赖任何后续时序。墓碑就是记这个。两种情况下作废：
   *    ① 这个 gid 又出现在服务端记录里（被恢复/重新共享进本对话）——见第一趟；
   *    ② 超过 TTL（120s，覆盖 60s 对账最坏情况还有余量）——防止某条记录因为未知原因永远不死时，
   *       墓碑把一个真实存在的标签永久藏起来。 */
  const closedTombstonesRef = useRef(new Map());
  useEffect(() => {
    closedTombstonesRef.current = new Map();
  }, [conversationId]);

  /** refreshState 的 ref 镜像（赋值点在 refreshState 声明之后）。closeTabs 关完标签要主动
   *  收敛一次执行端视图态，而它声明在前，只能经 ref 取。 */
  const refreshStateRef = useRef(null);

  /** 正在播关闭动画的标签：globalId → { w, tab }。
   *
   *  `w` 是点叉那一刻量到的实际宽度——CSS 动画插值不了 `auto`，收窄必须有个确定的起点，
   *  而标签宽度是内容自适应的（96–220px），只能现量。`tab` 是那一格的完整快照：动画期间
   *  它的数据来源随时可能消失（meta 已删、实体已销毁），有了快照就不依赖任何数据源，
   *  150ms 一定播得完，不会播到一半被卸载。
   *
   *  **纯视觉层**：逻辑层（POST /close、墓碑、reap）照旧在点击那一刻就并行发出去，动画不拦它们，
   *  也不存在"动画期间反悔"——关闭在服务端已经落定，这里只是把消失这件事画得像 Chrome 一点。 */
  const [closingTabs, setClosingTabs] = useState(() => new Map());
  useEffect(() => setClosingTabs(new Map()), [conversationId]);

  /** 正在播「展开」动画的标签（globalId 集合）。closingTabs 的镜像，但**只装我们自己刚开的那一格**。
   *
   *  为什么不是"凡是新出现在列表里的都播"：标签条的新增来源有好几种——切对话后的首次渲染、
   *  15s 轮询拉回别的设备开的标签、进程重启后恢复出的一批、agent 自己开的。那些"新增"对用户
   *  而言并不是"刚刚打开"，无差别播动画会变成每次刷新标签条集体抽搐一次（尤其首次挂载，
   *  一排标签同时展开）。所以只在**用户点＋、服务端确认建好**的那一拍标记这一个 gid，
   *  别的新增一律照旧直接出现。
   *
   *  值是**展开动画的目标宽度**（px）。等宽均分下这个值不用预测 flex 的计算结果——任何一个
   *  现存标签的当前宽度就是它，量一下即可。只有"右侧富余空间装得下这一格"时才会有值：
   *  装不下就没有富余空间可占，展开必然要挤窄别人，那时宁可不播动画、让位一次性发生
   *  （见 openNewTab 里的判定）。 */
  const [openingTabs, setOpeningTabs] = useState(() => new Map());
  useEffect(() => setOpeningTabs(new Map()), [conversationId]);

  /** justClosed 的对偶：刚点「＋」在服务端建好、但本地缓存的 serverWindows 还没拉到的记录
   *  （globalId → {rec, at}）。
   *
   *  为什么需要它：开标签现在是「先写服务端 meta」，写完那一刻标签就**该**出现在标签条上了，
   *  但客户端手上的 serverWindows 是 15s 一拍的快照。没有这层占位，用户点＋之后要盯着一个
   *  没变化的标签条等一次往返（在线时还要再等执行端把 session 建出来才有实时标签兜底，
   *  离线时则永远等不到）——观感就是"点了没反应"。
   *
   *  收口方式与 firstSeenLiveRef 同一套「被一轮拉取证伪就放手」：任何一次**在它之后发起**
   *  的成功拉取回来后就丢掉这条占位，不管那次结果里有没有它。有 → 真身已到位，占位多余；
   *  没有 → 记录已被别处删掉，占位不该赖着不走。 */
  const [pendingOpen, setPendingOpen] = useState(() => new Map());
  useEffect(() => setPendingOpen(new Map()), [conversationId]);
  useEffect(() => {
    if (!serverFetchedAt || !pendingOpen.size) return;
    let changed = false;
    const next = new Map(pendingOpen);
    for (const [gid, v] of pendingOpen) {
      if (serverFetchedAt > (v?.at || 0)) {
        next.delete(gid);
        changed = true;
      }
    }
    if (changed) setPendingOpen(next);
  }, [serverFetchedAt, pendingOpen]);

  /** **单行混排的完整窗口列表**：这个对话在**所有设备**上的窗口，一条也不漏。
   *
   *  之前标签条只列当前设备的窗口，别的设备靠一行设备芯片承载 —— 结果是同一个对话里
   *  Mac 只看得到自己开的 3 个、XENO-PC 只看得到自己的 4 个，对方的完全不可见
   *  （那行设备芯片还被绝对定位的浮动顶栏推到了原生 WebContentsView 底下，彻底看不见）。
   *
   *  现在一行铺开，靠视觉区分而不是靠分行：
   *    - live=true  当前设备上活着的 session   → 实线，直接驱动
   *    - live=false 服务端有记录但此刻没有活 session → 虚线；带设备名的是别的机器上的
   *
   *  数据源是 serverWindows（全量，跨设备），再并上本机刚开、还没同步上去的活窗口
   *  （上报有 800ms 防抖，不并的话新开标签会闪一下才出现）。 */
  // ── 标签顺序：拖拽重排 + 服务端持久化 ────────────────────────────────────────
  //
  // 顺序存在**服务端**（窗口记录的 sort_key），不是本地：标签条里混着多台执行端上的窗口，
  // 顺序是这个对话的属性而非某台机器的属性。存本地的话，换台设备看就是另一个顺序，
  // 重启也留不住 —— 而窗口记录本来就已经跨设备持久化了，顺序理应同处一地。
  /** 拖拽后的乐观顺序（globalId 数组）。松手即生效，不等服务器往返；确认后清空回归服务端口径。 */
  const [pendingOrder, setPendingOrder] = useState(null);
  useEffect(() => setPendingOrder(null), [conversationId]);

  const persistOrder = useCallback(
    async (gids) => {
      const base = String(session?.server_base_url || "").replace(/\/+$/, "");
      const tok = String(session?.access_token || "").trim();
      const cid = String(conversationId || "").trim();
      setPendingOrder(gids);
      if (!base || !tok || !cid) return;
      try {
        const res = await fetch(`${base}/api/cobrowser/windows/reorder`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ conversation_id: cid, order: gids }),
        });
        if (!res.ok) setCmdError("标签顺序没能保存（服务器未接受），已恢复原顺序。");
      } catch {
        setCmdError("标签顺序没能保存（网络不通），已恢复原顺序。");
      }
      await fetchServerWindows();
      // 放手回归服务端口径。保存成功时两者一致、无感；失败时顺序弹回去 ——
      // 宁可让用户看见没排成，也不能留一个只有本机才有的假象。
      setPendingOrder(null);
    },
    [session?.server_base_url, session?.access_token, conversationId, fetchServerWindows],
  );

  const persistSharedOrder = useCallback(async (ids) => {
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    const cid = String(conversationId || "").trim();
    setPendingSharedOrder(ids);
    if (!base || !tok || !cid) { setPendingSharedOrder(null); return; }
    try {
      const res = await fetch(`${base}/api/cobrowser/shared_tabs/reorder`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ conversation_id: cid, order: ids, base_revision: sharedOrderRevision }),
      });
      if (!res.ok) setCmdError("共享标签顺序已被另一台设备更新，已采用服务器上的最新顺序。");
    } catch {
      setCmdError("共享标签顺序没能保存（网络不通），已恢复服务器顺序。");
    }
    await fetchSharedTabs();
    setPendingSharedOrder(null);
  }, [session?.server_base_url, session?.access_token, conversationId, sharedOrderRevision, fetchSharedTabs]);

  const tabsTrackRef = useRef(null);
  /** allTabs 的镜像。拖拽回调声明在 allTabs 之前（它们要被 allTabs 之后的 JSX 用到，而 allTabs
   *  又要用到 pendingOrder），直接把 allTabs 写进依赖数组会撞 TDZ —— 依赖数组在渲染期就求值。
   *  用 ref 读取最新值，回调本身不必因列表变化而重建。 */
  const allTabsRef = useRef([]);
  const sharedTabsRef = useRef([]);
  const hasPrivateTabsRef = useRef(hasPrivateTabs);
  hasPrivateTabsRef.current = hasPrivateTabs;
  const initialPageHandledRef = useRef(false);
  const openingPageRef = useRef(false);
  const [stateReadyBucket, setStateReadyBucket] = useState(() => ({ epoch: convEpoch, key: "" }));
  const stateReadyFor = stateReadyBucket.epoch === convEpoch ? stateReadyBucket.key : "";
  const setStateReadyFor = useCallback((key, epoch = conversationEpochRef.current) => {
    if (epoch !== conversationEpochRef.current) return;
    setStateReadyBucket({ epoch, key: String(key || "") });
  }, []);
  useEffect(() => {
    initialPageHandledRef.current = false;
    setStateReadyBucket({ epoch: convEpoch, key: "" });
  }, [conversationId, convEpoch]);
  const [dragTabId, setDragTabId] = useState(null);
  const [dropLeft, setDropLeft] = useState(null);

  // ── 标签条溢出：标签太多时中段横向滚动，模式切换器钉左、＋钉右始终可见 ──────────
  // 复用 Cowriter 的 --overflowing 机制（见 CowriterDocPane / cowriter-desktop.css）：
  // 基类 .cowriter-doc-tabs-scroll 平时 overflow:visible（不裁，选中标签的投影能透出）；
  // 只有实测到内容溢出（scrollWidth>clientWidth）才加 --overflowing 打开 overflow-x:auto + 裁切。
  // 根因就在这里——cobrowser 此前从不加这个 class，于是 scroll 恒 visible、标签/＋ 直接戳出容器。
  const tabsScrollRef = useRef(null);
  const [tabsOverflowing, setTabsOverflowing] = useState(false);
  useBrowserTabEdgeFade(tabsScrollRef, tabsOverflowing);

  const syncTabsOverflow = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    const next = el.scrollWidth > el.clientWidth + 1;
    setTabsOverflowing((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    const scrollEl = tabsScrollRef.current;
    const trackEl = tabsTrackRef.current;
    if (!scrollEl) return undefined;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(syncTabsOverflow);
    };
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(scrollEl);
    if (trackEl) ro.observe(trackEl);
    let mo;
    if (trackEl && typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(schedule);
      mo.observe(trackEl, { subtree: true, childList: true, characterData: true });
    }
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo?.disconnect();
    };
  }, [syncTabsOverflow]);

  // 鼠标滚轮竖向 → 横向滚动标签区（触控板横向手势浏览器原生支持，这里补鼠标滚轮）。
  // 必须 addEventListener + passive:false：React 的 onWheel 默认 passive，preventDefault 会被忽略。
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const dragTabIdRef = useRef(null);
  const tabDragSessionIdRef = useRef(null);
  const auxWorkspaceRef = useRef(auxWorkspace);
  auxWorkspaceRef.current = auxWorkspace;
  const auxDragGuardRef = useRef(null);
  if (!auxDragGuardRef.current) {
    auxDragGuardRef.current = createCobrowserAuxDragGuard({
      getAuxWorkspace: () => auxWorkspaceRef.current,
      onBlocked: (msg) => setCmdError(msg),
    });
  }
  const pointerTabDragRef = useRef(null);
  if (!pointerTabDragRef.current) {
    pointerTabDragRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => auxWorkspaceRef.current,
      onBlocked: (msg) => setCmdError(msg),
    });
  }
  const usePointerTabDrag = Boolean(auxWorkspace && typeof auxWorkspace.ptrDragStart === "function");
  const persistOrderRef = useRef(persistOrder);
  persistOrderRef.current = persistOrder;
  const persistSharedOrderRef = useRef(persistSharedOrder);
  persistSharedOrderRef.current = persistSharedOrder;

  useEffect(() => () => {
    if (tabDragSessionIdRef.current != null) {
      tabDragSession.endSession(tabDragSessionIdRef.current);
      tabDragSessionIdRef.current = null;
    }
    auxDragGuardRef.current?.cancelCurrent();
    pointerTabDragRef.current?.cancel?.("unmount");
  }, []);

  // Publish main CoBrowser tab strip rect while this pane is active so auxiliary windows
  // can merge/reclaim tabs cleanly by hovering the tab bar (no full-pane overlay!).
  const syncMainTabStripSurface = useCallback(() => {
    const auxApi = auxWorkspaceRef.current;
    if (!auxApi?.updateDropSurfaces) return;
    if (!paneActiveRef.current) return;
    const rect = serializeClientRect(cobrowserBarRef.current || tabsTrackRef.current);
    void auxApi.updateDropSurfaces({ tabStripRect: rect }).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    if (!paneActive) return undefined;
    syncMainTabStripSurface();
    const rafId = requestAnimationFrame(() => syncMainTabStripSurface());
    return () => cancelAnimationFrame(rafId);
  }, [paneActive, syncMainTabStripSurface, reflowSignal, tabs.length]);

  useEffect(() => {
    if (!paneActive) return undefined;
    const el = cobrowserBarRef.current || tabsTrackRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncMainTabStripSurface()) : null;
    if (ro && el) ro.observe(el);
    window.addEventListener("resize", syncMainTabStripSurface);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncMainTabStripSurface);
      void auxWorkspaceRef.current?.updateDropSurfaces?.({ tabStripRect: null }).catch(() => {});
    };
  }, [paneActive, syncMainTabStripSurface]);

  const computeMainTabReorderSlot = useCallback((dragId, clientX) => {
    const track = tabsTrackRef.current;
    if (!track || !dragId || !Number.isFinite(Number(clientX))) return null;
    const sharedId = dragId.startsWith("shared:") ? dragId.slice(7) : "";
    const els = Array.from(
      track.querySelectorAll(sharedId ? ".browser-tab--shared" : ".browser-tab:not(.browser-tab--shared)"),
    );
    if (els.length <= 1) return null;
    const source = sharedId ? sharedTabsRef.current : allTabsRef.current;
    const fromIndex = source.findIndex((t) =>
      sharedId ? t.shared_tab_id === sharedId : t.globalId === dragId,
    );
    return computeTabReorderSlot({
      rects: els.map((el) => getUntransformedTabRect(el)),
      fromIndex,
      clientX: Number(clientX),
      trackLeft: track.getBoundingClientRect().left,
      indicatorWidth: 3,
    });
  }, []);

  const commitMainTabReorderSlot = useCallback((dragId, slot) => {
    if (!dragId || !slot || typeof slot.index !== "number") return;
    const sharedId = dragId.startsWith("shared:") ? dragId.slice(7) : "";
    if (sharedId) {
      const list = sharedTabsRef.current || [];
      const fromIdx = list.findIndex((row) => row.shared_tab_id === sharedId);
      const next = applyTabReorder(list.map((row) => row.shared_tab_id), fromIdx, slot.index);
      if (next.length === list.length && next.some((v, idx) => v !== list[idx]?.shared_tab_id)) {
        void persistSharedOrderRef.current(next);
      }
      return;
    }
    const list = allTabsRef.current || [];
    const fromIdx = list.findIndex((t) => t.globalId === dragId);
    const next = applyTabReorder(list.map((t) => t.globalId), fromIdx, slot.index);
    if (next.length === list.length && next.some((v, idx) => v !== list[idx]?.globalId)) {
      void persistOrderRef.current(next);
    }
  }, []);

  const startPointerBrowserTabDrag = useCallback(
    (e, clickSuppressor, dragId, refDescriptor, auxDragInfo = null) => {
      const id = String(dragId || "").trim();
      if (!id || !pointerTabDragRef.current) return;
      pointerTabDragRef.current.begin(e, {
        getSourceTabStripRect: () => serializeClientRect(cobrowserBarRef.current || tabsTrackRef.current),
        getSourceContainerRect: () => serializeClientRect(paneContainerRef.current || viewportWrapRef.current),
        getPreviewSize: () => {
          const pane = serializeClientRect(paneContainerRef.current);
          if (pane) return { width: pane.width, height: pane.height };
          const vp = serializeClientRect(viewportWrapRef.current);
          return vp ? { width: Math.max(640, vp.width), height: Math.max(480, vp.height + 76) } : null;
        },
        buildStartPayload: () => ({
          kind: "cobrowser",
          itemId: auxDragInfo?.localId || "",
          ownerConversationId: auxDragInfo?.ownerConversationId || myGroupKey,
          title: auxDragInfo?.title || "",
          url: auxDragInfo?.url || "",
          canLosslessTransfer: Boolean(auxDragInfo && auxDragInfo.eligible !== false),
          blockedReason: auxDragInfo?.blockedReason || "",
          refDescriptor: refDescriptor || null,
        }),
        computeReorderSlot: (clientX) => computeMainTabReorderSlot(id, clientX),
        onDragActiveChange: (isActiveDrag) => {
          dragTabIdRef.current = isActiveDrag ? id : null;
          setDragTabId(isActiveDrag ? id : null);
        },
        onReorderSlotChange: (slot) => {
          setDropLeft(slot ? slot.left : null);
        },
        onReorderCommit: (slot) => {
          commitMainTabReorderSlot(id, slot);
        },
        onSuppressClickStart: () => clickSuppressor?.markDragStart?.(),
        onSuppressClickEnd: () => clickSuppressor?.markDragEnd?.(),
      });
    },
    [myGroupKey, computeMainTabReorderSlot, commitMainTabReorderSlot],
  );

  const buildBrowserTabRefDescriptor = useCallback(
    (tab, fallbackExecutorId = "") => {
      if (!tab) return null;
      const execId = String(tab.executorId || fallbackExecutorId || "").trim();
      const wid = String(tab.globalId || (execId && tab.id ? `${execId}:${tab.id}` : "")).trim();
      if (!wid) return null;
      const url = String(tab.url || "").trim();
      const title = String(tab.title || "").trim() || url || "浏览器标签页";
      return {
        kind: "browser_tab_full",
        windowId: wid,
        executorId: execId,
        url,
        title,
      };
    },
    [],
  );

  const startBrowserTabDrag = useCallback(
    (e, dragId, refDescriptor, auxDragInfo = null) => {
      const id = String(dragId || "").trim();
      if (!id) return;
      e.dataTransfer.setData(TAB_DRAG_MIME, id);
      e.dataTransfer.effectAllowed = refDescriptor ? "copyMove" : "move";
      dragTabIdRef.current = id;
      setDragTabId(id);
      const auxDragToken = auxDragInfo
        ? auxDragGuardRef.current.start({
            kind: "cobrowser",
            itemId: auxDragInfo.localId || id,
            ownerConversationId: auxDragInfo.ownerConversationId || myGroupKey,
            title: auxDragInfo.title || "",
            url: auxDragInfo.url || "",
            canLosslessTransfer: auxDragInfo.eligible !== false,
            blockedReason: auxDragInfo.blockedReason || "",
          })
        : 0;
      auxDragTokenRef.current = auxDragToken;
      const sessionId = tabDragSession.startSession({
        sourceKind: "browser",
        mime: TAB_DRAG_MIME,
        dragItemId: id,
        refDescriptor: refDescriptor || null,
        onCommitReorder: (slot) => {
          if (auxDragToken) auxDragGuardRef.current.markTabSessionEnded(auxDragToken);
          if (!slot || typeof slot.index !== "number") return;
          const sharedId = id.startsWith("shared:") ? id.slice(7) : "";
          if (sharedId) {
            const list = sharedTabsRef.current || [];
            const fromIdx = list.findIndex((row) => row.shared_tab_id === sharedId);
            const next = applyTabReorder(list.map((row) => row.shared_tab_id), fromIdx, slot.index);
            if (next.length === list.length && next.some((v, idx) => v !== list[idx]?.shared_tab_id)) {
              void persistSharedOrderRef.current(next);
            }
            return;
          }
          const list = allTabsRef.current || [];
          const fromIdx = list.findIndex((t) => t.globalId === id);
          const next = applyTabReorder(list.map((t) => t.globalId), fromIdx, slot.index);
          if (next.length === list.length && next.some((v, idx) => v !== list[idx]?.globalId)) {
            void persistOrderRef.current(next);
          }
        },
        onSyncVisual: () => {
          const visible = tabDragSession.getVisibleReorderTarget(sessionId);
          setDropLeft(visible ? visible.left : null);
        },
        onEnd: () => {
          if (auxDragToken) auxDragGuardRef.current.markTabSessionEnded(auxDragToken);
          if (tabDragSessionIdRef.current === sessionId) {
            tabDragSessionIdRef.current = null;
          }
          dragTabIdRef.current = null;
          setDragTabId(null);
          setDropLeft(null);
        },
      });
      tabDragSessionIdRef.current = sessionId;
    },
    [myGroupKey],
  );

  const clearDrag = useCallback((e) => {
    const tabSessionStillActive = tabDragSessionIdRef.current != null;
    void auxDragGuardRef.current?.finishOnDragEnd({
      event: e || null,
      tabSessionStillActive,
    });
    const sessionId = tabDragSessionIdRef.current;
    if (sessionId != null) {
      tabDragSession.endSession(sessionId);
    } else {
      dragTabIdRef.current = null;
      setDragTabId(null);
      setDropLeft(null);
    }
  }, []);

  // 只认本组件 dragstart 发起的拖拽，或来自独立辅助窗口的回拖；外部文件拖入原样冒泡给页面级处理。
  const onTabsDragOver = useCallback((e) => {
    const incomingAux = auxActiveDragRef.current;
    if (incomingAux && incomingAux.sourceWindowId && incomingAux.sourceWindowId !== "main") {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      return;
    }
    const sessionId = tabDragSessionIdRef.current;
    const currentDragId = dragTabIdRef.current;
    if (sessionId == null || !currentDragId) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    const track = tabsTrackRef.current;
    if (!track) return;
    const trackLeft = track.getBoundingClientRect().left;
    const sharedId = currentDragId.startsWith("shared:") ? currentDragId.slice(7) : "";
    const els = Array.from(
      track.querySelectorAll(sharedId ? ".browser-tab--shared" : ".browser-tab:not(.browser-tab--shared)"),
    );
    if (!els.length) return;
    const source = sharedId ? sharedTabsRef.current : allTabsRef.current;
    const fromIndex = source.findIndex((t) =>
      sharedId ? t.shared_tab_id === sharedId : t.globalId === currentDragId,
    );
    const slot = computeTabReorderSlot({
      rects: els.map((el) => el.getBoundingClientRect()),
      fromIndex,
      clientX: e.clientX,
      trackLeft,
      indicatorWidth: 3,
    });
    tabDragSession.setReorderTarget(sessionId, slot);
  }, []);

  // 离开轨道不清空已激活的排序落点；松手在窗内非 composer 区仍按白线落位。
  const onTabsDragLeave = useCallback(() => {}, []);

  const onTabsDrop = useCallback((e) => {
    const incomingAux = auxActiveDragRef.current;
    if (incomingAux && incomingAux.sourceWindowId && incomingAux.sourceWindowId !== "main" && auxWorkspaceRef.current?.acceptReclaimDrop) {
      e.preventDefault();
      e.stopPropagation();
      void auxWorkspaceRef.current.acceptReclaimDrop({
        dragId: incomingAux.dragId,
        activateInMain: true,
      });
      return;
    }
    const sessionId = tabDragSessionIdRef.current;
    if (sessionId == null) return;
    e.preventDefault();
    e.stopPropagation();
    tabDragSession.commitReorder(sessionId);
  }, []);

  // Chrome 式指针拖拽期间不再隐藏/定格主窗原生 WebContentsView，也不弹出窗内投放遮罩。

  // ── 标签右键菜单 ────────────────────────────────────────────────────────────
  const [tabMenu, setTabMenu] = useState(null); // { tab | shared, placement: { top, left } }
  const tabMenuRef = useRef(null);
  const [tabCloseSubmenuOpen, setTabCloseSubmenuOpen] = useState(false);
  const [tabCloseSubmenuPos, setTabCloseSubmenuPos] = useState({ top: 0, left: 0, side: "right" });
  const tabCloseSubmenuOpenRef = useRef(false);
  const tabCloseSubmenuRef = useRef(null);
  const tabCloseMoreBtnRef = useRef(null);
  const tabCloseSubmenuFocusRef = useRef(false);
  tabCloseSubmenuOpenRef.current = tabCloseSubmenuOpen;
  useEscClaim(!!paneActive && (!!tabMenu || !!sharedDeleteConfirm || !!sharedBatchDeleteConfirm || !!sharedDeleteJob));
  // 右键菜单从标签条往下弹，正压在网页视口上；不认领就会被原生视图整个吃掉。
  useBrowserOcclusionClaim(!!paneActive && (!!tabMenu || !!sharedDeleteConfirm || !!sharedBatchDeleteConfirm || !!sharedDeleteJob));
  useEffect(() => {
    setTabMenu(null);
    setTabCloseSubmenuOpen(false);
  }, [conversationId]);
  useEffect(() => {
    setTabCloseSubmenuOpen(false);
  }, [tabMenu?.tab?.globalId, tabMenu?.shared?.shared_tab_id, tabMenu]);

  // 位置跟随（窗口 resize / 滚动时同步到 tab 底部左对齐，并贴边防溢出视口）
  useLayoutEffect(() => {
    if (!tabMenu) return undefined;
    const sync = () => {
      const tabId = tabMenu.internal?.id || tabMenu.shared?.shared_tab_id || tabMenu.tab?.globalId;
      const el = tabId ? document.querySelector(`[data-cobrowser-tab="${CSS.escape(tabId)}"]`) : null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const box = tabMenuRef.current?.getBoundingClientRect();
      const menuW = box?.width || 0;
      const menuH = box?.height || 0;
      const maxLeft = Math.max(8, window.innerWidth - menuW - 8);
      const maxTop = Math.max(8, window.innerHeight - menuH - 8);
      const left = Math.max(8, Math.min(r.left, maxLeft));
      const top = Math.max(8, Math.min(r.bottom + 2, maxTop));
      setTabMenu((prev) => {
        if (!prev) return null;
        if (prev.placement.top === top && prev.placement.left === left) return prev;
        return { ...prev, placement: { top, left } };
      });
    };
    sync();
    const ro = typeof ResizeObserver === "undefined" || !tabMenuRef.current ? null : new ResizeObserver(sync);
    if (ro && tabMenuRef.current) ro.observe(tabMenuRef.current);
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [tabMenu?.tab?.globalId, tabMenu?.shared?.shared_tab_id]);

  // 「关闭」行右侧「⋯」二级菜单贴边定位：默认贴主菜单右缘展开，右侧空间不足时自动翻到左侧。
  useLayoutEffect(() => {
    if (!tabMenu || !tabCloseSubmenuOpen) return undefined;
    const place = () => {
      const menuEl = tabMenuRef.current;
      const triggerEl = tabCloseMoreBtnRef.current;
      const subEl = tabCloseSubmenuRef.current;
      if (!menuEl || !triggerEl || !subEl) return;
      const menuRect = menuEl.getBoundingClientRect();
      const rowRect = triggerEl.getBoundingClientRect();
      const subRect = subEl.getBoundingClientRect();
      const gap = 4;
      const rightLeft = menuRect.right + gap;
      const rightFits = rightLeft + subRect.width <= window.innerWidth - 8;
      const rawLeft = rightFits ? rightLeft : menuRect.left - subRect.width - gap;
      const left = Math.max(8, Math.min(rawLeft, window.innerWidth - subRect.width - 8));
      const top = Math.max(8, Math.min(rowRect.top - 4, window.innerHeight - subRect.height - 8));
      const side = rightFits ? "right" : "left";
      setTabCloseSubmenuPos((prev) => (prev.left === left && prev.top === top && prev.side === side ? prev : { left, top, side }));
    };
    place();
    if (tabCloseSubmenuFocusRef.current) {
      tabCloseSubmenuFocusRef.current = false;
      const subEl = tabCloseSubmenuRef.current;
      if (subEl) (subEl.querySelector("button:not(:disabled)") || subEl).focus();
    }
    const ro = typeof ResizeObserver === "undefined" || !tabCloseSubmenuRef.current ? null : new ResizeObserver(place);
    if (ro && tabCloseSubmenuRef.current) ro.observe(tabCloseSubmenuRef.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [tabMenu, tabCloseSubmenuOpen]);

  useEffect(() => {
    if (!tabMenu) return undefined;
    const close = () => {
      setTabCloseSubmenuOpen(false);
      setTabMenu(null);
    };
    const onPointerDown = (ev) => {
      if (tabMenuRef.current?.contains(ev.target) || tabCloseSubmenuRef.current?.contains(ev.target)) return;
      close();
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") {
        if (tabCloseSubmenuOpenRef.current) {
          ev.preventDefault();
          ev.stopPropagation();
          setTabCloseSubmenuOpen(false);
          requestAnimationFrame(() => tabCloseMoreBtnRef.current?.focus());
          return;
        }
        close();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [tabMenu]);

  // ── 地址栏「⋮」菜单：显示比例（page zoom，跨对话共享）+ 「设置…」入口。 ─────────
  const [zoom, setZoomState] = useState(ZOOM_DEFAULT);
  const zoomRef = useRef(zoom);
  const [moreMenu, setMoreMenu] = useState(null); // { placement: { top, right } } | null
  const moreMenuRef = useRef(null);
  const moreBtnRef = useRef(null);
  /** 本机 ⋮ 菜单是否开着（画在独立的 chrome view 里，见 CobrowserChromeRoot）。仅用于外壳补发
   *  dismiss（方案 b）：chrome view 盖住的点击进不了外壳，点外壳其它地方才要外壳这边关它。 */
  const [chromeMenuOpen, setChromeMenuOpen] = useState(false);
  chromeMenuOpenRef.current = chromeMenuOpen;
  const toggleAddressBar = useCallback(() => {
    setAddressBarHidden((prev) => !prev);
  }, []);
  useEffect(() => {
    if (!addressBarHidden) return;
    addressBlurRef.current?.();
    setMoreMenu(null);
    if (chromeMenuOpenRef.current) {
      chromeMenuOpenRef.current = false;
      try {
        window.cobrowserChrome?.dismiss?.();
      } catch (_e) {}
      setChromeMenuOpen(false);
    }
  }, [addressBarHidden]);
  useEscClaim(!!paneActive && !!moreMenu);
  // 菜单从地址栏往下弹，压在网页视口上；不认领遮挡就会被原生 WebContentsView 整个吃掉。
  // 仅**降级路径**（跨机）会用外壳下拉，那时才认领遮挡。本机 ⋮ 菜单与设置弹窗都已搬进独立的
  // chrome view（见 CobrowserChromeRoot / 主进程 chromeView）：那是网页 view 的兄弟视图，不需要
  // 挪开原生视图、也不冻结页面，所以本机路径不再认领遮挡（设置弹窗的 settingsOpen 一并退役）。
  useBrowserOcclusionClaim(!!paneActive && !!moreMenu);
  useEffect(() => setMoreMenu(null), [conversationId]);
  useEffect(() => setChromeMenuOpen(false), [conversationId]);

  /** 外壳 DOM 下拉，仅**跨机降级**用（isCross）：chrome view 只在本机画、远端看不到，
   *  而在 5fps 的中继帧上点 −/+ 小按钮手感很差，所以跨机直接用外壳这份下拉。
   *  本机走独立 chrome view（见 onMoreClick / CobrowserChromeRoot）。 */
  const openShellMoreMenu = useCallback(() => {
    setMoreMenu((prev) => (prev ? null : { opened: Date.now(), placement: null }));
  }, []);

  // ── 功能区那颗代理按钮（SwitchyOmega 那种）─────────────────────────────────
  // 状态由主进程推（cobrowserProxy:state）：情景表、当前情景、以及"这颗按钮要不要显示"。
  // 点击开的是 chrome view 的 proxy 下拉 —— 与 ⋮ 同一套机制（原生 view 才盖得住网页，
  // 外壳 DOM 盖不住），锚点 x 由这里量好传过去，下拉就挂在按钮正下方。
  const proxyBtnRef = useRef(null);
  const [proxyState, setProxyState] = useState({ mode: "direct", server: null, buttonEnabled: false });
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.cobrowserProxy : null;
    if (!bridge) return undefined;
    void (async () => {
      try {
        const st = await bridge.getState();
        if (st) setProxyState(st);
      } catch (_e) {}
    })();
    return bridge.onState ? bridge.onState((st) => st && setProxyState(st)) : undefined;
  }, []);
  // 图标状态：直连灰、代理蓝、自动切换蓝（都算"代理在起作用"）
  const proxyMode = proxyState.mode || "direct";
  const proxyOn = proxyMode !== "direct";
  const effectiveAuto = proxyState.effectiveAuto || {};
  const manualSource = proxyState.manualSource || null;
  const proxyModeLabel =
    proxyMode === "direct"
      ? "直接连接"
      : proxyMode === "proxy"
        ? manualSource
          ? `代理（${manualSource.name}）`
          : effectiveAuto.kind === "online_revoked"
            ? "代理（共享方案已失效，点此恢复）"
            : effectiveAuto.kind === "online_approval_required"
              ? "代理（共享方案地址变更待确认）"
              : "代理（未激活方案，点此设置）"
        : effectiveAuto.kind === "online_active"
          ? `自动切换（${effectiveAuto.name}）`
          : effectiveAuto.kind === "online_revoked"
            ? "自动切换（共享方案已失效，点此恢复）"
            : effectiveAuto.kind === "online_approval_required"
              ? "自动切换（共享方案地址变更待确认）"
              : effectiveAuto.kind === "online_offline"
                ? "自动切换（未登录或连接中断，点此设置）"
                : effectiveAuto.kind === "online_error"
                  ? "自动切换（方案同步失败，点此设置）"
                  : "自动切换（未激活方案，点此设置）";
  const chromeToggleViewport = useCallback((btnRef) => {
    const surfaceEl = viewportWrapRef.current || anchorRef.current;
    let anchorX = null;
    let bounds = null;
    try {
      const surface = probeSurfaceVisible(surfaceEl);
      if (surface.onScreen && surface.rect) {
        bounds = surface.rect;
        const btn = btnRef?.current?.getBoundingClientRect?.();
        if (btn) anchorX = Math.round(btn.right - surface.rect.x);
      }
    } catch (_e) {}
    return { anchorX, bounds };
  }, []);
  const onProxyClick = useCallback(async () => {
    if (isCross) return; // chrome view 只在本机画
    const { anchorX, bounds } = chromeToggleViewport(proxyBtnRef);
    try {
      const res = await api?.browser?.command?.("chrome.toggle", { mode: "proxy", anchorX, bounds }, conversationId);
      setChromeMenuOpen(!!cmdPayload(res)?.visible);
    } catch (_e) {
      setChromeMenuOpen(false);
    }
  }, [isCross, api, conversationId, chromeToggleViewport]);

  const openInternalTab = useCallback((spec) => {
    const result = openOrReuseInternalTab(internalTabsRef.current, spec);
    if (!result.tab) return;
    internalTabsRef.current = result.tabs;
    setInternalTabs(result.tabs);
    setActiveInternalTabId(result.activeId);
    setChromeMenuOpen(false);
    setMoreMenu(null);
  }, []);

  const closeInternalTabById = useCallback((id) => {
    const closing = internalTabsRef.current.find((t) => t.id === id);
    const result = closeInternalTab(internalTabsRef.current, activeInternalTabId, id);
    internalTabsRef.current = result.tabs;
    setInternalTabs(result.tabs);
    setActiveInternalTabId(result.nextActiveId);
    if (closing?.kind === "passwords") {
      void managementBridge?.passwordSurface?.({ action: "close" });
    }
    const remainingLegacyTabs = allTabsRef.current.filter(
      (t) => !closedTombstonesRef.current.has(t.globalId),
    );
    if (shouldCloseCobrowserPaneAfterTabClose({
      remainingSharedTabs: sharedTabsRef.current.length ? sharedTabsRef.current : sharedTabs,
      remainingLegacyTabs,
      remainingInternalTabs: result.tabs,
      hasPrivateTabs: hasPrivateTabsRef.current,
      openingPage: openingPageRef.current,
    })) {
      onClosePane?.();
    }
  }, [activeInternalTabId, managementBridge, sharedTabs, onClosePane]);

  useEffect(() => {
    const unregisterPane = registerCobrowserManagementPane(myGroupKey, (spec) => {
      openInternalTab({
        kind: spec.kind,
        ...(Object.prototype.hasOwnProperty.call(spec, "subpage") ? { subpage: spec.subpage || "" } : {}),
        ...(Object.prototype.hasOwnProperty.call(spec, "origin") ? { origin: spec.origin || "" } : {}),
        ...(spec.kind === "passwords" ? { targetWindowId: spec.targetWindowId || null } : {}),
      });
    });
    const offDirect =
      managementBridge?.onOpenTab
        ? managementBridge.onOpenTab((payload) => {
            if (hasTopLevelManagementRouter() || hasRegisteredManagementHost(myGroupKey)) return;
            if (!payload || !payload.kind) return;
            const targetGroup = String(payload.conversationId || "").trim();
            if (targetGroup && targetGroup !== myGroupKey) return;
            openInternalTab({
              kind: payload.kind,
              ...(Object.prototype.hasOwnProperty.call(payload, "subpage") ? { subpage: payload.subpage || "" } : {}),
              ...(Object.prototype.hasOwnProperty.call(payload, "origin") ? { origin: payload.origin || "" } : {}),
              ...(payload.kind === "passwords" ? { targetWindowId: payload.targetWindowId || null } : {}),
            });
            if (payload.requestId) {
              void Promise.resolve()
                .then(() => browser?.command?.("management.openAck", { requestId: payload.requestId, ok: true }, myGroupKey))
                .catch(() => {});
            }
          })
        : null;
    return () => {
      offDirect?.();
      unregisterPane?.();
    };
  }, [managementBridge, myGroupKey, openInternalTab, browser]);

  const onMoreClick = useCallback(async () => {
    if (isCross && !activeInternalTab) {
      // 跨机：chrome view 只在本机画、远端看不到 → 保持外壳下拉降级路径。
      openShellMoreMenu();
      return;
    }
    // 本机：切独立 chrome view 的 ⋮ 菜单（不冻结页面、能戳出视口边界、页面零感知）。
    // 归本地视图管线（直连 IPC，不走服务器中继）——见主进程 chrome.toggle 命令。
    const { anchorX, bounds } = chromeToggleViewport(moreBtnRef);
    try {
      // 显式带上 mode：主进程按它决定开哪一种（menu = ⋮，proxy = 功能区那颗代理按钮）。
      // 同时传递 ⋮ 按钮的 anchorX，便于菜单内切到收藏夹等面板时继续贴着触发位展开。
      const payload = {
        mode: "menu",
        bounds,
        ...(anchorX != null ? { anchorX } : {}),
        ...(activeInternalTab ? { page: { url: activeInternalTab.url, title: activeInternalTab.title } } : {}),
      };
      const res = await api?.browser?.command?.("chrome.toggle", payload, conversationId);
      setChromeMenuOpen(!!cmdPayload(res)?.visible);
    } catch (_e) {
      setChromeMenuOpen(false);
    }
  }, [isCross, activeInternalTab, api, conversationId, openShellMoreMenu, chromeToggleViewport]);

  const bookmarkBtnRef = useRef(null);
  const bookmarkListBtnRef = useRef(null);
  const refreshBookmarks = useCallback(async () => {
    try {
      const raw = await api?.browser?.command?.("bookmarks.list", {}, conversationId);
      const res = raw?.result || raw;
      if (Array.isArray(res?.bookmarks)) setBookmarks(res.bookmarks);
    } catch (_e) {}
  }, [api, conversationId]);
  useEffect(() => { void refreshBookmarks(); }, [refreshBookmarks]);
  useEffect(() => browser?.onBookmarksChanged?.((payload) => {
    if (Array.isArray(payload?.bookmarks)) setBookmarks(payload.bookmarks);
  }), [browser]);
  useEffect(() => browser?.onBookmarkOpened?.((payload) => {
    if (payload?.groupKey !== myGroupKey || !localDeviceId) return;
    setActiveInternalTabId(null);
    // 收藏列表永远在这台 Electron 上开；若刚才正在查看远端，随即切回本机让新标签可见。
    setViewTargetOverride(localDeviceId);
    void fetchServerWindows();
  }), [browser, myGroupKey, localDeviceId, fetchServerWindows]);
  const bookmarked = !activeInternalTab && !!activeTab?.url && bookmarks.some((item) => item.url === activeTab.url);
  const onBookmarkClick = useCallback(async () => {
    if (activeInternalTab || !activeTab?.url || activeTab.url === "flops://newtab") return;
    const { anchorX, bounds } = chromeToggleViewport(bookmarkBtnRef);
    try {
      const res = await api?.browser?.command?.("chrome.toggle", {
        mode: "bookmark", anchorX, bounds,
        page: { url: activeTab.url, title: activeTab.title || activeTab.url, iconCandidates: activeTab.iconCandidates },
      }, conversationId);
      setChromeMenuOpen(!!cmdPayload(res)?.visible);
    } catch (_e) {
      setChromeMenuOpen(false);
    }
  }, [activeTab?.url, activeTab?.title, activeTab?.iconCandidates, api, chromeToggleViewport, conversationId]);
  const onBookmarkListClick = useCallback(async () => {
    const { anchorX, bounds } = chromeToggleViewport(bookmarkListBtnRef);
    try {
      const res = await api?.browser?.command?.("chrome.toggle", {
        mode: "bookmarks", anchorX, bounds,
      }, conversationId);
      setChromeMenuOpen(!!cmdPayload(res)?.visible);
    } catch (_e) {
      setChromeMenuOpen(false);
    }
  }, [api, chromeToggleViewport, conversationId]);

  // 方案 b：chrome ⋮ 菜单开着时，点外壳其它地方（chrome view 盖不到的区域）→ 外壳补发 dismiss。
  // 点网页由主进程的 page-focus 兜底关闭；点菜单本身进不了外壳（被 chrome view 吃掉）。
  useEffect(() => {
    if (isCross || !chromeMenuOpen) return undefined;
    const onDown = (ev) => {
      if (moreBtnRef.current?.contains(ev.target)) return; // 点 ⋮ 由 onMoreClick 自己 toggle
      if (proxyBtnRef.current?.contains(ev.target)) return; // 代理按钮同理，由 onProxyClick 自己 toggle
      if (bookmarkBtnRef.current?.contains(ev.target)) return; // 收藏按钮同理
      if (bookmarkListBtnRef.current?.contains(ev.target)) return; // 收藏夹按钮同理
      try {
        window.cobrowserChrome?.dismiss?.();
      } catch (_e) {}
      setChromeMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [isCross, chromeMenuOpen]);

  // 初始比例：从主进程全局设置读一次（菜单显示当前档位）。
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await api?.getCobrowserZoom?.();
        const z = Number(res && res.zoom);
        if (alive && Number.isFinite(z) && z > 0) {
          zoomRef.current = z;
          setZoomState(z);
        }
      } catch (_e) {}
    })();
    return () => {
      alive = false;
    };
  }, [api]);

  // 菜单开着时：位置跟随（相对「⋮」按钮右对齐下弹）+ 外部点击/Esc 关闭。
  useLayoutEffect(() => {
    if (!moreMenu) return undefined;
    const sync = () => {
      const el = moreBtnRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setMoreMenu((prev) =>
        prev ? { ...prev, placement: { top: r.bottom + 4, right: window.innerWidth - r.right } } : null,
      );
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [moreMenu?.opened]);

  useEffect(() => {
    if (!moreMenu) return undefined;
    const close = () => setMoreMenu(null);
    const onPointerDown = (ev) => {
      if (moreMenuRef.current?.contains(ev.target)) return;
      if (moreBtnRef.current?.contains(ev.target)) return;
      close();
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") close();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreMenu]);

  /** 应用新比例：本地乐观更新 UI + 发本地视图命令（主进程改全局缓存/落盘/应用到所有活窗口）。
   *  菜单开着时原生视图正让位（面板显示定格图），主进程会回一张缩放后的实时定格图 —— 命中就
   *  立刻替换背景，用户不必关掉菜单即可看到缩放效果。 */
  const applyZoom = useCallback(
    (next) => {
      if (!Number.isFinite(Number(next))) return;
      const z = normalizeZoom(next);
      zoomRef.current = z;
      setZoomState(z);
      void (async () => {
        try {
          const res = await browser?.setZoom?.(z, conversationId);
          const still = cmdPayload(res)?.still;
          // 只在仍处于让位态（显示定格图）时更新，避免覆盖掉正常的实时画面/落定成旧图。
          if (still && stillReason) setViewportStill(still);
        } catch (_e) {}
      })();
    },
    [browser, conversationId, stillReason],
  );
  const stepZoom = useCallback(
    (dir) => {
      applyZoom(nextZoom(zoomRef.current, dir));
    },
    [applyZoom],
  );
  // Only the pane presenting the guest consumes its shortcut; zoom broadcasts stay global.
  useEffect(() => browser?.onZoomShortcut?.((d) => {
    if (!paneActive || isCross || d?.groupKey !== myGroupKey || d?.windowId !== activeId) return;
    if (d.direction === "reset") applyZoom(ZOOM_DEFAULT);
    else stepZoom(d.direction);
  }), [browser, paneActive, isCross, myGroupKey, activeId, applyZoom, stepZoom]);

  useEffect(() => {
    if (!paneActive) return undefined;
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const direction = e.key === "0" ? "reset"
        : ["+", "="].includes(e.key) ? "in" : e.key === "-" ? "out" : null;
      if (!direction) return;
      e.preventDefault();
      e.stopPropagation();
      if (direction === "reset") applyZoom(ZOOM_DEFAULT);
      else stepZoom(direction);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [paneActive, applyZoom, stepZoom]);

  const zoomAtMin = zoom <= ZOOM_LADDER[0] + 1e-6;
  const zoomAtMax = zoom >= ZOOM_LADDER[ZOOM_LADDER.length - 1] - 1e-6;

  const orderedAuthoritativeSharedTabs = useMemo(
    () => orderedSharedTabs(sharedTabs, pendingSharedOrder),
    [sharedTabs, pendingSharedOrder],
  );
  const presentedSharedTabs = useMemo(
    () => presentationSharedTabs(orderedAuthoritativeSharedTabs, tabs, localDeviceId),
    [orderedAuthoritativeSharedTabs, tabs, localDeviceId],
  );

  const allTabs = useMemo(() => {
    const liveByGlobalId = new Map(tabs.map((t) => [(t.globalId || `${targetDeviceId}:${t.id}`), t]));
    const seen = new Set();
    const out = [];
    // 服务端记录 + 刚建好还没拉到的占位（见 pendingOpen）。占位与真身同形（就是服务端回给
    // 我们的那条记录本身），所以下面整套渲染/排序逻辑一视同仁，不必为它开分支。
    const recs = [...(serverWindows || [])];
    const known = new Set(recs.map((w) => String(w?.window_id || "")));
    for (const [gid, v] of pendingOpen) if (v?.rec && !known.has(gid)) recs.push(v.rec);
    const tombstones = closedTombstonesRef.current;
    for (const w of recs) {
      const gid = String(w?.window_id || "");
      if (!gid) continue;
      // Retain consumed meta as a position anchor until replacements are placed.
      seen.add(gid);
      // 服务端记录里又有它了 → 关闭墓碑作废（被恢复 / 重新共享进本对话，是个真实存在的标签）。
      // 第一趟是唯一看得到"meta 全集"的地方，作废点必须在这里。
      //
      // **但必须先确认这份快照比那次关闭新**：15s 轮询可能在关闭之前就发出去了、关闭之后才回来，
      // 那份 serverWindows 里当然还带着这条已经被删掉的记录。照它销墓碑并渲染，就等于让一个
      // 陈旧的快照把刚关掉的标签变回来——闪回会以更窄的窗口重新出现。快照旧就整条跳过：
      // 既不渲染，也不动墓碑，等下一拍真正的结果。
      const closedAt = tombstones.get(gid);
      if (closedAt != null) {
        if (!(serverFetchedAt > closedAt)) continue;
        tombstones.delete(gid);
      }
      const live = w.special === "newtab" && targetDeviceId !== localDeviceId ? null : liveByGlobalId.get(gid) || null;
      const special = w.special === "newtab";
      const eid = special ? "" : String(w.executor_id || "");
      out.push({
        key: gid,
        globalId: gid,
        localId: live ? live.id : gid.slice(gid.lastIndexOf(":") + 1),
        executorId: eid,
        special: special ? "newtab" : "",
        isCurrentDevice: special ? !!localDeviceId && targetDeviceId === localDeviceId : eid === String(targetDeviceId || ""),
        live: !!live,
        metaSyncedAt: live?.metaSyncedAt,
        faviconUrls: live?.faviconUrls || [],
        iconScopeEpoch: live?.iconScopeEpoch || 0,
        iconDocSeq: live?.iconDocSeq ?? null,
        loading: !!live?.loading,
        awaitingSharedClaim: !!live?.awaitingSharedClaim,
        audible: !!live?.audible,
        dictationMuted: !!live?.dictationMuted,
        title: (live && live.title) || w.title || "",
        url: live?.url && live.url !== 'about:blank' ? live.url : (w.url || live?.requested_url || live?.url || ''),
        ownerConversationId: String(w.owner_conversation_id || ""),
        createdAt: Number(w.created_at || 0),
        // 用户排定的次序（服务端 sort_key）。null = 没排过，按创建时间排在已排序的之后。
        sortKey: Number.isFinite(Number(w.sort_key)) && w.sort_key !== null ? Number(w.sort_key) : null,
      });
    }
    // 第二趟：本机活着、但服务端记录里没有的窗口。
    //
    // 它有两种可能，必须区分：**刚开还没同步上去**（上报有 800ms 防抖 + 列表 15s 轮询），
    // 还是**已经被别处删掉了**。此前不加区分一律显示，于是别人删掉的窗口在本机会一直挂着，
    // 刷新不掉、只能重启（渲染层重载不动主进程内存）。
    //
    // 判据不用计时器，用「有没有被一轮拉取证伪」：若某次拉取**在窗口出现且发布 ACK 之后才发起**、
    // 结果里仍然没有它，那就是真没了，不再兜底显示。自纠正周期 = 一个轮询间隔，
    // 且随 serverWindows/serverFetchedAt 更新自然重算，不需要额外 tick。
    const firstSeen = firstSeenLiveRef.current;
    for (const t of tabs) {
      // A shared v2 local entity is rendered exactly once by sharedTabs above.
      // It has no v1 /windows record by design, so without this fence the
      // legacy optimistic fallback would draw the same identity a second time
      // as soon as it navigates away from flops://newtab.
      if (t.sharedTabId) continue;
      if (isDefaultPageTab(t) && t.special !== "newtab") continue;
      const gid = (t.globalId || `${targetDeviceId}:${t.id}`);
      if (isDefaultPageTab(t) && consumedNewtabIds.has(gid)) continue;
      if (seen.has(gid)) {
        firstSeen.delete(gid); // 已同步上去，不必再跟踪
        continue;
      }
      // **这条 gid 是我们自己关掉的** → 记录已经删了，实体只是还没回收完（见 closedTombstonesRef）。
      // 它不是"刚开还没同步"，绝不能被下面那条兜底当成新标签重新显示出来。
      const closedAt = tombstones.get(gid);
      if (closedAt != null) {
        if (Date.now() - closedAt < CLOSE_TOMBSTONE_TTL_MS) continue;
        // 超过 TTL 还活着：实体的死彻底失灵了（60s 对账都没收掉）。此时宁可把它显示出来让用户
        // 能再关一次，也不要用墓碑把一个真实存在的窗口永久藏起来。
        tombstones.delete(gid);
      }
      let since = firstSeen.get(gid);
      if (since == null) {
        since = Date.now();
        firstSeen.set(gid, since);
      }
      // A list fetched before publication ACK cannot disprove a new local tab.
      // Bookmark clicks fetch meta immediately, ahead of the 800ms sync debounce.
      // Older executors omit this capability: retain their existing fallback.
      const publishedAt = t.metaSyncedAt;
      const canDisprove = publishedAt == null || (publishedAt > 0 && serverFetchedAt > publishedAt);
      if (canDisprove && serverFetchedAt && serverFetchedAt > since) continue;
      out.push({
        key: gid,
        globalId: gid,
        localId: t.id,
        executorId: t.special === "newtab" ? "" : String(targetDeviceId || ""),
        special: t.special || "",
        isCurrentDevice: t.special === "newtab" ? targetDeviceId === localDeviceId : true,
        live: true,
        metaSyncedAt: t.metaSyncedAt,
        faviconUrls: t.faviconUrls || [],
        iconScopeEpoch: t.iconScopeEpoch || 0,
        iconDocSeq: t.iconDocSeq ?? null,
        loading: !!t.loading,
        awaitingSharedClaim: !!t.awaitingSharedClaim,
        audible: !!t.audible,
        dictationMuted: !!t.dictationMuted,
        title: t.title || "",
        url: (!t.url || t.url === "about:blank") ? (t.requested_url || t.url || "") : t.url,
        ownerConversationId: String(conversationId || ""),
        createdAt: Number.MAX_SAFE_INTEGER, // 尚未同步的新窗口排在最后
        sortKey: null,
      });
    }
    // 排序口径必须与服务端 cobrowser_store._order_key 完全一致，否则同一份数据在两边显示成
    // 两种顺序。三层：排过序的在前（按 sort_key）→ 没排过的按创建时间 → window_id 兜底成全序。
    // 兜底那层不是装饰：少了它，created_at 相同的记录顺序取决于 Redis Set 的返回次序，
    // 每次刷新都可能不同 —— 这正是「排序似乎很不固定」的一半来源（另一半是 created_at 被
    // 恢复操作重置，已在服务端改成不可变）。
    //
    // pendingOrder 是拖拽后的乐观顺序：本地立刻生效，不等服务器往返，松手即到位。
    const pending = pendingOrder;
    const rank = (t) => {
      if (pending) {
        const i = pending.indexOf(t.globalId);
        if (i >= 0) return [0, i];
      }
      return t.sortKey == null ? [2, t.createdAt] : [1, t.sortKey];
    };
    // 正在播关闭动画的那几格：数据源里已经没有它们了（meta 删了、实体也可能销毁了），
    // 用点叉那一刻存下的快照补回来，让动画一定播得完。排序在后面，快照带着 sortKey/createdAt，
    // 于是它们**留在原来的位置**上收窄消失，而不是先跳到队尾再消失。
    for (const [gid, v] of closingTabs) {
      if (v?.tab && !out.some((x) => x.globalId === gid)) out.push(v.tab);
    }
    out.sort((a, b) => {
      const [ba, va] = rank(a);
      const [bb, vb] = rank(b);
      return ba - bb || va - vb || a.globalId.localeCompare(b.globalId);
    });
    // justClosed 是乐观隐藏，但正在播动画的那几格要**继续渲染**（动画结束后从 closingTabs
    // 移除，那一刻才真正从列表消失，与乐观隐藏无缝交接）。
    return projectInsertions(out, tabs, known, pendingOrder).filter((t) =>
      !consumedNewtabIds.has(t.globalId) && (closingTabs.has(t.globalId) || !justClosed.has(t.globalId)));
  }, [serverWindows, tabs, targetDeviceId, localDeviceId, conversationId, justClosed, serverFetchedAt, pendingOrder, pendingOpen, closingTabs, localNewtabsReady, consumedNewtabIds]);

  // Display-layer split: full `presentedSharedTabs`/`allTabs` preserve authoritative
  // metadata (never deleting/unsharing), while `mainVisibleSharedTabs`/`mainVisibleAllTabs`
  // hide aux-hosted local tabs in main window's UI rail without any placeholder.
  const mainDisplayFilter = useMemo(
    () => filterMainVisibleCobrowserTabs({
      presentedSharedTabs,
      allTabs,
      liveTabs: tabs,
      targetDeviceId,
      localDeviceId,
      placements: auxGlobalState?.placements || null,
    }),
    [presentedSharedTabs, allTabs, tabs, targetDeviceId, localDeviceId, auxGlobalState?.placements],
  );
  const mainVisibleSharedTabs = mainDisplayFilter.visibleSharedTabs;
  const mainVisibleAllTabs = mainDisplayFilter.visibleLegacyTabs;
  const hiddenAuxTabCount = mainDisplayFilter.hiddenAuxCount;

  // 镜像同步：拖拽回调经 allTabsRef 读当前列表（见上面的声明注释）。
  allTabsRef.current = mainVisibleAllTabs;
  const baseRailKeys = useMemo(() => [
    ...mainVisibleSharedTabs.map((shared) => String(shared.presentationKey || shared.shared_tab_id || "")),
    ...mainVisibleAllTabs.map((tab) => String(tab.key || tab.globalId || "")),
  ], [mainVisibleSharedTabs, mainVisibleAllTabs]);
  const presentedRailKeys = baseRailKeys;
  const railOrder = new Map(presentedRailKeys.map((key, index) => [key, index]));
  sharedTabsRef.current = presentedSharedTabs.filter((row) => !row.optimistic);
  if (ordinaryTabsPresentRef) {
    ordinaryTabsPresentRef.current = Boolean(
      sharedTabsRef.current.length ||
      sharedTabs.length ||
      internalTabs.length ||
      openingPageRef.current ||
      hiddenAuxTabCount > 0 ||
      allTabs.some((t) => !closedTombstonesRef.current.has(t.globalId)),
    );
  }
  // Keep the decision order identical to the rendered rail: v2 shared chips
  // and legacy chips share one stable key order. The entries are presentation
  // only; only an explicit shared selection mutates collaborative selection.
  const visibleRail = [
    ...mainVisibleSharedTabs.map((shared) => ({ presentationKey: String(shared.presentationKey || shared.shared_tab_id || ""), globalId: `shared:${shared.shared_tab_id}`, sharedTabId: shared.shared_tab_id, shared })),
    ...mainVisibleAllTabs.map((tab) => ({ ...tab, presentationKey: String(tab.key || tab.globalId || "") })),
  ].sort((a, b) => (railOrder.get(a.presentationKey) ?? Number.MAX_SAFE_INTEGER) - (railOrder.get(b.presentationKey) ?? Number.MAX_SAFE_INTEGER));
  const presentedTabOrder = JSON.stringify(allTabs.map(t => t.globalId));
  useEffect(() => {
    if (!browser || !localCanHostBrowser || targetDeviceId !== localDeviceId) return;
    // Mirror drag/meta order into the local registry without selecting a tab or
    // touching its view. Older snapshots cannot drop newly-created local IDs.
    void browser.command('tab.reorder', { order: JSON.parse(presentedTabOrder) }, conversationId).catch(() => {});
  }, [presentedTabOrder, browser, conversationId, localCanHostBrowser, targetDeviceId, localDeviceId]);

  /** 右键命中的标签在**当前显示顺序**里的位置。「关闭左侧/右侧」只有相对这个顺序才有意义，
   *  所以必须现算，不能记在菜单 state 里 —— 菜单开着的时候顺序仍可能被轮询刷新改变。 */
  const tabMenuIndex = tabMenu?.tab ? mainVisibleAllTabs.findIndex((x) => x.globalId === tabMenu.tab.globalId) : -1;

  /** 切设备后要落地激活的那个窗口。切设备是异步的（viewTargetOverride → routing → targetDeviceId），
   *  命令又必须按新的 isCross 分流，所以先挂起、等 targetDeviceId 真的变过去再发。 */
  const [pendingFocus, setPendingFocus] = useState(null);

  /** 「影子标签」＝当前设备上有记录但无活 session 的（供空态提示计数用）。 */
  const ghostTabs = useMemo(
    () =>
      (serverWindows || [])
        .filter(
          (w) =>
            w &&
            w.window_id &&
            (!isDefaultPageTab(w) || !consumedNewtabIds.has(w.window_id)) &&
            (w.special === "newtab" ? !!localDeviceId && targetDeviceId === localDeviceId :
              String(w.executor_id || "") === String(targetDeviceId || "")) &&
            !liveGlobalIds.has(w.window_id),
        )
        .map((w) => ({
          id: w.window_id,
          url: w.url || "",
          title: w.title || "",
          executorId: String(w.executor_id || ""),
          // object 的第一归属对话：恢复时要用它决定浏览器分区（persist:flopsbrowser:{convId}）。
          // 用当前对话去建会换分区 → 共享窗口被另一个对话恢复时静默丢登录态。
          ownerConversationId: String(w.owner_conversation_id || ""),
        })),
    [serverWindows, liveGlobalIds, targetDeviceId, localDeviceId, localNewtabsReady, consumedNewtabIds],
  );

  /** 点影子标签：在**当前所选设备**上重开该 URL（恢复缺失实体始终走既有 sendCmd 链路，不走本地呈现切换快路）。 */
  const onGhostClick = useCallback(
    async (g) => {
      const capturedEpoch = conversationEpochRef.current;
      const gid = String(g?.id || "");
      if (!isCross && gid) setLegacyRestoringId(gid);
      try {
        // 带上 object id：主进程据此把新 session **绑回同一个 tab-object**，而不是新建一个。
        // 不带的话原记录会永远留作影子、旁边再多一个同 URL 的活标签（重复）。
        await sendCmd("tab.new", { url: g.url, title: g.title, windowId: g.id, ownerConversationId: g.ownerConversationId });
        if (capturedEpoch !== conversationEpochRef.current) return;
        void fetchServerWindows();
      } finally {
        if (capturedEpoch === conversationEpochRef.current) {
          setLegacyRestoringId((cur) => (cur === gid ? "" : cur));
        }
      }
    },
    [isCross, sendCmd, fetchServerWindows],
  );

  /** 标签条统一点击入口 —— 单行混排的关键，保证「选中态」与「内容区」永远同一台机器。
   *
   *  当初拆成两层（设备行 + 当前设备标签行）就是怕这里出岔子：一次点击既要切设备又要选标签，
   *  处理不好就会「选了个远端标签、内容区还显示本机画面」。现在把这件事收成一条链：
   *
   *    远端标签 → 先切 targetDeviceId（内容区随 isCross 一起翻到那台）→ 落地后再激活那个窗口
   *
   *  切设备是异步的（viewTargetOverride → routing → targetDeviceId），命令又必须按**新的** isCross
   *  分流，所以不能在这里直接发 —— 挂起，等 targetDeviceId 真的变过去（下面那个 effect）。 */
  const onTabClick = useCallback(
    (t) => {
      setLocalMainSharedOverrideId("");
      setActiveInternalTabId(null);
      setSharedRestoreState(null);
      clearSharedRestoreTimer();
      dismissFollowPresentation();
      clearSharedSelection();
      if (t.special === "newtab" && !localCanHostBrowser) {
        setCmdError("默认页由本机独立显示；本机浏览器执行端不可用，请在桌面端启动本机执行端。");
        return;
      }
      if (t.isCurrentDevice) {
        // 同一台机器：活着就切前台（本机走本地 IPC 快路，远端仍走中继），没活 session 就按原 objectId 恢复。
        if (t.live) {
          const capturedEpoch = conversationEpochRef.current;
          setLegacyRestoringId("");
          if (isCross) {
            remoteFrameGateRef.current.beginSwitch({ windowId: t.localId });
            clearRemoteCanvasRef.current?.();
            setRemoteSwitchError("");
            setRemoteSwitching(true);
            void switchPresentation("tab.activate", { id: t.localId, url: t.url, title: t.title, ownerConversationId: t.ownerConversationId })
              .then((res) => {
                if (capturedEpoch !== conversationEpochRef.current) return;
                if (!res || res.ok === false) {
                  remoteFrameGateRef.current.clearExpected();
                  setRemoteSwitchError(String(res?.error || "远程标签切换失败（网络异常或远端不可达）"));
                }
              })
              .finally(() => {
                if (capturedEpoch === conversationEpochRef.current) setRemoteSwitching(false);
              });
          } else {
            setActiveId(t.localId, capturedEpoch);
            void switchPresentation("tab.activate", { id: t.localId, url: t.url, title: t.title, ownerConversationId: t.ownerConversationId });
          }
        } else {
          void onGhostClick({ id: t.globalId, url: t.url, title: t.title, ownerConversationId: t.ownerConversationId });
        }
        return;
      }
      const renderDeviceId = t.special === "newtab" ? localDeviceId : t.executorId;
      if (!renderDeviceId) return;
      if (renderDeviceId !== localDeviceId) {
        remoteFrameGateRef.current.beginSwitch({ windowId: t.localId });
        clearRemoteCanvasRef.current?.();
        setRemoteSwitching(true);
      }
      setViewTargetOverride(renderDeviceId);
      setPendingFocus({
        executorId: renderDeviceId,
        windowId: t.globalId,
        url: t.url,
        title: t.title,
        ownerConversationId: t.ownerConversationId,
      });
    },
    [isCross, switchPresentation, onGhostClick, localDeviceId, localCanHostBrowser, dismissFollowPresentation, clearSharedSelection, clearSharedRestoreTimer, auxPlacementForLocalId, auxWorkspace],
  );

  // A remote executor can select its own replica. Viewing that state must not share its input/page.
  useEffect(() => {
    if ((!remoteDefaultPage && !legacyDefaultPage) || !localCanHostBrowser || pendingFocus) return;
    const tab = allTabs.find((t) => t.special === "newtab" && t.localId === activeId) ||
      allTabs.find((t) => t.special === "newtab");
    if (tab) onTabClick(tab);
  }, [remoteDefaultPage, legacyDefaultPage, localCanHostBrowser, pendingFocus, allTabs, activeId, onTabClick]);

  // A metadata poll may finish after an empty replica was materialized. Reuse
  // the activation command; the executor owns idempotence and navigation intent.
  useEffect(() => {
    const live = tabs.find(t => t.id === activeId && t.needsRestore);
    const meta = live && serverWindows.find(w => w.window_id === live.globalId);
    if (meta?.url && meta.url !== 'about:blank' && meta.url !== HOME_URL) {
      void sendCmd('tab.activate', { id: live.id, url: meta.url, title: meta.title, ownerConversationId: meta.owner_conversation_id });
    }
  }, [tabs, serverWindows, activeId, sendCmd]);

  /** 按 globalId 选中某个标签（宿主的 ⌘⇧←→ 走到 cobrowser 的某一格时下发）。
   *  刻意复用 onTabClick 而不是直接发 tab.activate：本机 / 远端 / 影子三种标签的落点逻辑
   *  （切前台 vs 恢复 session vs 切查看目标）全在那里，绕过去就得把它重写一遍。
   *  经 allTabsRef 现读列表，不进依赖数组 —— 否则每次轮询换新数组都要重建回调。 */
  const selectTabByGlobalId = useCallback(
    (globalId) => {
      const gid = String(globalId || "").trim();
      if (!gid) return;
      if (gid.startsWith("internal:")) {
        const internal = (internalTabsRef.current || []).find((x) => x.id === gid);
        if (internal) setActiveInternalTabId(internal.id);
        return;
      }
      const t = (allTabsRef.current || []).find((x) => x.globalId === gid);
      if (t) onTabClick(t);
    },
    [onTabClick],
  );

  /** 标签条快照上报给宿主。宿主只在按键那一刻读它，故这里给的是 ref 友好的纯数据 + 一个入口函数。
   *  activeKey 的判据与标签条高亮 (`selected`) 完全一致：必须是本机那一格且 localId 命中 activeId，
   *  两处口径不同就会出现「高亮在 A、⌘⇧→ 却从 B 开始走」。 */
  const onNavStateChangeRef = useRef(onNavStateChange);
  onNavStateChangeRef.current = onNavStateChange;
  useEffect(() => {
    const cb = onNavStateChangeRef.current;
    if (typeof cb !== "function") return;
    const activeTab = mainVisibleAllTabs.find((t) => t.isCurrentDevice && t.localId === mainVisibleActiveId);
    cb({
      keys: [...mainVisibleAllTabs.map((t) => t.globalId), ...internalTabs.map((t) => t.id)],
      activeKey: activeInternalTab ? activeInternalTab.id : (activeTab ? activeTab.globalId : null),
      select: selectTabByGlobalId,
    });
  }, [mainVisibleAllTabs, internalTabs, activeInternalTab, mainVisibleActiveId, selectTabByGlobalId]);

  // ── 上次选中的那一格：记住 + 重启后复原 ──────────────────────────────────────
  //
  // 重启后为什么会"一个都没选中"：选中态（conv.activeWindowId）住在执行端主进程的内存里，
  // 进程一重启就没了；而标签条是从**服务端 meta** 画出来的，记录都还在。于是标签全在、
  // 没有一格是选中的，下面自然也是空白 —— 用户报的正是这个。
  //
  // 落点选在渲染层、记在本机偏好（uiState.cobrowserActiveTab.<groupKey>）：这是"这台机器上
  // 看的是哪一格"，与视口/缩放同类，跟 Docs 工作区记 openDocs 是同一套范式；换台机器本就该各看各的。
  // 只记**本机**的标签：记住远端那一格的话，一开对话就会自动把查看目标切到别的设备去，太意外。
  const activeTabKey = myGroupKey ? `${LS_KEYS.cobrowserActiveTabPrefix}${myGroupKey}` : "";
  useEffect(() => {
    if (!activeTabKey || isCross || stateReadyFor !== `${conversationId}:${targetDeviceId}`) return;
    const cur = mainVisibleAllTabs.find((t) => t.isCurrentDevice && t.live && t.localId === mainVisibleActiveId);
    if (cur) lsSet(activeTabKey, cur.globalId);
  }, [activeTabKey, isCross, mainVisibleAllTabs, mainVisibleActiveId, stateReadyFor, conversationId, targetDeviceId]);

  // One local recovery path for ordinary pages AND newtabs. Wait for actual
  // readiness, not a cancellable 400ms timer; a failed bridge call is retryable.
  const selectionRestoreRef = useRef(null);
  useEffect(() => {
    if (!activeTabKey || !paneActive || isCross || !localCanHostBrowser || !localNewtabsReady ||
        targetDeviceId !== localDeviceId || pendingFocus || !serverFetchedAt ||
        selectionRestoreRef.current === activeTabKey) return;
    // Single selection authority: never let legacy v1 tab restoration compete
    // with an active shared-tab selection, follow-agent presentation, or a live
    // local shared WebContentsView (which would ping-pong against shared-tab
    // reconciliation). Wait for v2 shared metadata before falling back to v1.
    if (!shouldRunLegacySelectionRestore({
      canFetchSharedTabs,
      sharedTabsReady: sharedTabsFetchedFor === conversationId,
      displaySharedSelectionId: displaySharedSelection.shared_tab_id,
      selectedSharedTab,
      followPresenting,
      tabs,
      activeId,
    })) return;
    if (stateReadyFor !== `${conversationId}:${targetDeviceId}`) {
      // The first read may precede core's bridge rebind. Retry as metadata or
      // capability becomes ready instead of permanently waiting on that read.
      void refreshStateRef.current?.();
      return;
    }
    const target = selectionRestoreTarget(mainVisibleAllTabs.filter((t) => !t?.awaitingSharedClaim), mainVisibleActiveId, String(lsGet(activeTabKey, "") || ""), justClosed);
    if (!target) return;
    const restoreEpoch = typeof conversationEpochRef === "object" && conversationEpochRef ? conversationEpochRef.current : 0;
    selectionRestoreRef.current = activeTabKey;
    const restoreCall = target.live
      ? switchPresentation('tab.activate', {
          id: target.localId, windowId: target.globalId, url: target.url,
          title: target.title, ownerConversationId: target.ownerConversationId,
        })
      : sendCmd('tab.new', {
          id: target.localId, windowId: target.globalId, url: target.url,
          title: target.title, ownerConversationId: target.ownerConversationId,
        });
    void restoreCall.then(raw => {
      const sameEpoch = typeof conversationEpochRef !== "object" || !conversationEpochRef || restoreEpoch === conversationEpochRef.current;
      if (sameEpoch && cmdPayload(raw)?.ok) void refreshStateRef.current?.();
    }).catch(() => {}).finally(() => {
      if (selectionRestoreRef.current === activeTabKey) selectionRestoreRef.current = null;
      // A successful native broadcast confirms selection. Failure does not mark
      // restoration complete: the next metadata/readiness update retries it.
    });
  }, [activeTabKey, paneActive, convEpoch, isCross, localCanHostBrowser, localNewtabsReady, targetDeviceId,
      localDeviceId, pendingFocus, serverFetchedAt, stateReadyFor, conversationId, allTabs, tabs, activeId, justClosed,
      canFetchSharedTabs, sharedTabsFetchedFor, displaySharedSelection.shared_tab_id, selectedSharedTab, followPresenting,
      sendCmd, switchPresentation]);

  /** 标签条统一「叉」入口：**meta 先行**——先让服务端删记录，再给执行端补一条实体回收。
   *
   *  对用户只有一个语义：**这个标签页关掉**。所以这里也只有一条实现路径，本机/远端/影子
   *  三种标签一视同仁：
   *
   *    POST /windows/close（记录即刻消失，标签条当场少一格）→ best-effort window.reap（实体）
   *
   *  改造前是按「窗口恰好在哪」分三条路：本机活 session 走 tab.close、远端中继 tab.close、
   *  影子删记录。三条路各有各的病：
   *    - **执行端离线就关不掉**（前两条都要那台机器在场才删得掉记录）——这是最刺眼的一条；
   *    - 「关闭 vs 取消共享」的判定分散在执行端，跨设备时它看不到全貌；
   *    - 后两条分支引用了一个根本不存在的 `gid`（重构时丢了 `const gid = t.globalId`），
   *      ReferenceError 被 catch 静默吞掉 —— 影子标签点叉实际上什么都没做。
   *
   *  现在记录归服务端单一权威（它才知道这个窗口还被哪些对话引用，见 close_window），实体归
   *  执行端。**实体回收失败不影响关闭成功**：那台机器 60s 一轮的对账会把 meta 里没有的实体
   *  收掉（见 browserView.js reconcileEntities），所以这条 reap 只是"在线时顺手快一点"。
   *
   *  先本地隐藏（justClosed）再确认：不隐藏的话它会先降级成虚线影子挂在那儿，观感是
   *  「点了叉没反应，还变灰了」。确认后无论成败都放手 —— 删失败它会重新出现，
   *  宁可让用户看见「没删掉」，也不能假装删了。 */
  const closeOne = useCallback(
    async (t, activateAfter) => {
      const base = String(session?.server_base_url || "").replace(/\/+$/, "");
      const tok = String(session?.access_token || "").trim();
      const cid = String(conversationId || "").trim();
      const gid = String(t?.globalId || "");
      if (!base || !tok || !cid || !gid) return;
      let action = "";
      try {
        if (t.special === 'newtab' && t.isCurrentDevice && t.metaSyncedAt === 0 && browser) {
          const raw = await browser.command('tab.close', { id: t.localId }, cid);
          if (cmdPayload(raw)?.ok === false) return false;
          closedTombstonesRef.current.set(gid, Date.now());
          return true;
        }
        const res = await fetch(`${base}/api/cobrowser/windows/close`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ conversation_id: cid, window_id: gid }),
        });
        // 403 = 服务端说"本对话没有引用这个窗口"。那是标签条拿着一份过期快照（这条引用已被
        // 别处摘掉），对用户而言它**本来就该消失**——按成功处理，别弹一条莫名其妙的失败。
        // 记录这边已经干净了，实体不归我们判（可能正在别的对话里开着），所以也不补 reap。
        if (res.status !== 403 && !res.ok) {
          setCmdError("关闭标签页失败（服务器未接受），已恢复显示。");
          return;
        }
        action = res.status === 403 ? "not_in_conversation" : String((await res.json())?.action || "");
      } catch {
        setCmdError("关闭标签页失败（网络不通），已恢复显示。");
        return;
      }
      // **立墓碑**：走到这里就意味着「本对话的 meta 里已经没有这个窗口了」——removed（整条删）、
      // unshared（只摘本对话这条引用）、missing（本来就没有）、not_in_conversation（别处摘的）
      // 四种都成立。墓碑必须在这里立、且**对四种一视同仁**：实体的死总是晚于记录的死（甚至根本
      // 不死，比如 unshared），而标签条一看到"本机活着、服务端没有"就会把它当新标签重新显示。
      // 这是「关掉的标签闪回来」的根因，见 closedTombstonesRef 的注释。
      closedTombstonesRef.current.set(gid, Date.now());
      // unshare：这个窗口在别的对话里还开着，**实体必须留着**，只是本对话不再引用它。
      // 判定在服务端做（只有它有全貌），这里照着结论行事即可。
      const reapDeviceId = t.special === "newtab" ? localDeviceId : t.executorId;
      if (action !== "removed" || !reapDeviceId) return true;
      // 实体回收：刻意**不走 sendCmdTo**（那会在失败时弹一条"关闭窗口失败"）——记录已经删了，
      // 关闭对用户而言已经成功，此刻再报错只会让人以为没关掉。失败留在控制台，由对账兜底。
      //
      // **不 await**（此处曾有一个"最多等 2.5 秒"的 race，已删）：那是在墓碑之前，用"等实体死"
      // 来避开闪回，可它盖不住 unshared/403/无 executorId 这些根本不回收实体的分支，也盖不住
      // 「reap 的 HTTP 响应先于主进程 broadcastConvState 到达」这种常态时序。现在闪回由墓碑
      // 从判据上根治，这条 reap 回到它本来的身份：best-effort 的加速，失败就等 60s 对账。
      // 顺带把执行端离线时那 2.5 秒的干等也省了。
      // activateAfter：关掉的若正是当前选中那一格，把"该轮到谁"一并告诉执行端（标签条上的左邻，
      // 见 pickFallbackTab）。**跟着 reap 一起发**而不是事后补一条 tab.activate：那样会先看到
      // 执行端自己挑的窗口、再跳到我们要的那个，白闪一下。
      //
      // url / ownerConversationId 一并带上：左邻可能是**影子标签**（记录在、实体没建出来），
      // 那边要按原 objectId + 原 url 就地恢复一个 session（与点影子标签同一套）。这两个字段
      // 只有这一层有——执行端手里没有服务端记录，自己恢复只能退化成 HOME_URL，等于把用户的
      // 页面换成一张空白页。
      const reapArgs = {
        windowId: t.localId,
        activateAfter: activateAfter ? activateAfter.localId : "",
        activateAfterUrl: activateAfter ? activateAfter.url || "" : "",
        activateAfterOwner: activateAfter ? activateAfter.ownerConversationId || "" : "",
      };
      const reap = reapDeviceId === localDeviceId && browser
        ? browser.command('window.reap', reapArgs, conversationId)
        : relayTo(reapDeviceId, 'window.reap', reapArgs);
      void reap.then((r) => {
        if (!r || r.ok === false) {
          try {
            console.warn("[cobrowser] 实体回收未成功（已由 meta 关闭，等对账兜底）:", gid, r);
          } catch (_e) {}
        }
      }).catch(error => console.warn('[cobrowser] local entity reap failed', error));
      return true;
    },
    [session?.server_base_url, session?.access_token, conversationId, relayTo, localDeviceId, browser],
  );

  /** 关闭一批标签（单个叉、以及右键菜单的关闭其他/左侧/右侧/全部，走的都是这里）。
   *
   *  批量必须是**一次**乐观隐藏 + **一次**确认，不能循环调单个版本：那样会发 N 轮
   *  「等 600ms → 重拉列表」，关 5 个标签要 3 秒才收敛，中途列表还会一格一格地跳。
   *  各条关闭动作彼此独立，并行发出即可。 */
  const closeTabs = useCallback(
    async (list) => {
      const items = (list || []).filter(Boolean);
      if (!items.length) return;
      const gids = items.map((t) => t.globalId);
      // ── 关闭动画（纯视觉，不拦任何逻辑）────────────────────────────────────────
      // 先量宽度：必须在这一拍同步做完，此刻 DOM 里那几格还在。CSS 插值不了 auto，收窄要有起点。
      // 量完连同快照一起进 closingTabs，本次渲染那几格就带上 is-closing 开始收窄+渐隐；
      // 与此同时下面的 POST /close、reap 照常并行发出——**动画的 150ms 与网络往返是重叠的**，
      // 而不是先播完再去关。用户看到的因此是一个连贯动作：标签收窄的同时下面的页面正在切。
      const anim = new Map();
      const track = tabsTrackRef.current;
      if (track) {
        for (const el of track.querySelectorAll("[data-cobrowser-tab]")) {
          const gid = el.getAttribute("data-cobrowser-tab") || "";
          const item = items.find((t) => t.globalId === gid);
          if (!item) continue;
          anim.set(gid, { w: Math.round(el.getBoundingClientRect().width), tab: item });
        }
      }
      if (anim.size) {
        setClosingTabs((prev) => {
          const next = new Map(prev);
          for (const [g, v] of anim) next.set(g, v);
          return next;
        });
        // 动画结束就把它们从 closingTabs 摘掉 —— 那一刻起由 justClosed / 墓碑接手隐藏，无缝。
        setTimeout(() => {
          setClosingTabs((prev) => {
            if (!prev.size) return prev;
            const next = new Map(prev);
            let changed = false;
            for (const g of anim.keys()) if (next.delete(g)) changed = true;
            return changed ? next : prev;
          });
        }, TAB_CLOSE_ANIM_MS);
      }
      setJustClosed((prev) => {
        const next = new Set(prev);
        gids.forEach((g) => next.add(g));
        return next;
      });
      // 只有「被关的正是当前选中那一格」才需要指定回落目标 —— 关别的标签时选中态本来就不该动
      // （执行端那边同理：destroyWindow 只在 activeWindowId 命中被关窗口时才回落）。
      // 批量关闭（关闭其他/左侧/右侧/全部）要把**同一批里的其它标签**排除在候选之外，
      // 否则会回落到一个下一秒也要消失的标签上。
      const closing = new Set(gids);
      const activeItem = items.find((t) => t.isCurrentDevice && t.live && t.localId === activeId);
      const fallback = activeItem ? visibleCloseFallback(visibleRail, activeItem.globalId, closing) : null;
      // **选中态跟着乐观隐藏一起走，不等执行端。**
      //
      // 少了这一句就是用户看到的那个中间态：标签格立刻没了（乐观隐藏是本地的），可 activeId
      // 还指着刚被关掉的那个窗口——而那一格已经不渲染了，于是**没有任何标签显示为选中**，
      // 直到执行端把 reap 做完、广播回来才归位。那段空缺 = 一次「UI → 服务器 → 执行端」中继
      // 往返（服务器在公网上，几百毫秒到一秒都可能），足够看得清清楚楚。
      //
      // Native presentation follows the same optimistic transition as the strip.
      // Retain (but detach) the old page until metadata confirms deletion, so a
      // rejected close can restore it without a reload or lost form state.
      if (activeItem && fallback?.sharedTabId) updateSharedSelection(fallback.sharedTabId);
      else if (activeItem && fallback?.isCurrentDevice) setActiveId(fallback.localId);
      else if (activeItem && fallback) onTabClick(fallback);
      initialPageHandledRef.current = true;
      const localItems = browser && targetDeviceId === localDeviceId ? items.filter(t => t.isCurrentDevice) : [];
      const token = crypto.randomUUID();
      let prepared = false;
      if (localItems.length) {
        try {
          const raw = await browser.command('view.closeTransition', {
            phase: 'prepare', token, ids: localItems.map(t => t.localId),
            fallback: fallback?.isCurrentDevice ? { id: fallback.localId, url: fallback.url, ownerConversationId: fallback.ownerConversationId } : null,
          }, conversationId);
          prepared = cmdPayload(raw)?.ok === true;
        } catch (error) { console.warn('[cobrowser] close presentation unavailable', error); }
      }
      const closed = await Promise.all(items.map((t) => closeOne(t, t === activeItem ? fallback : null)));
      if (prepared) {
        try {
          await browser.command('view.closeTransition', { phase: 'settle', token,
            closedIds: items.filter((t, i) => closed[i] && localItems.includes(t)).map(t => t.localId),
          }, conversationId);
        } catch (error) { console.warn('[cobrowser] close settlement unavailable', error); }
      }
      // 这里曾等 600ms 再重拉：那时记录是**执行端**关完窗口后回头删的，要留一个往返的余量。
      // 现在删记录就是 closeOne 那次 POST 的直接结果（响应回来时服务端已经删干净了），
      // 等待没有任何意义 —— 立刻重拉，标签条收敛快一拍。
      const remaining = (await fetchServerWindows())?.filter((w) =>
        !isDefaultPageTab(w) || !consumedNewtabIds.has(w.window_id));
      // v2 identities deliberately do not appear in the legacy /windows
      // collection.  Therefore a last local WebContentsView is *not* a last
      // visible tab: a remote shared page and a device-neutral newtab both
      // keep this workspace open.  Use the already-rendered v2 snapshot
      // conservatively; a stale positive may leave the pane open until the
      // inbox/list catches up, while a false negative could incorrectly exit.
      const hasVisibleSharedTabs = workspaceHasVisibleTabs({ legacyTabs: [], sharedTabs });
      // 再主动读一次执行端的视图态（tabs / activeId）。正常情况下这是多余的：实体销毁时主进程
      // 会广播 conv 状态，渲染层订阅那条广播。但这一层**不能只靠广播**——广播漏一次（本文件
      // 就因此出过「页面切走了、标签却不消失、还没有任何标签显示选中」），UI 就会一直停在旧
      // 快照上，而本机路径没有任何轮询会把它拉回来。关标签是低频的显式动作，多一次往返换一个
      // 确定收敛的终态，值。走 ref 镜像是因为 refreshState 声明在本回调之后（依赖数组在渲染期
      // 求值，直接引用会撞 TDZ），且它的身份每轮都会变，进依赖数组会引起无谓的重建。
      //
      // **执行端不在线就别读**：get_state 走统一命令出口，失败会弹一条「读取状态失败」——
      // 而"执行端离线也能关掉标签"恰恰是这次改造的招牌，关成功了却弹个红字是自己打自己。
      // 离线时也没什么可收敛的：那边根本没有活 session。
      if (canHostBrowser(targetDeviceId)) {
        try {
          await refreshStateRef.current?.();
        } catch (_e) {}
      }
      setJustClosed((prev) => {
        const next = new Set(prev);
        let changed = false;
        gids.forEach((g) => {
          if (next.delete(g)) changed = true;
        });
        return changed ? next : prev;
      });
      // Only confirmed user closes exit the mode. Live-state loss, GC and remote polling do not.
      // Include other executors/ghosts and concurrent opens when deciding whether this was the last tab.
      const remainingLocalLegacy = allTabsRef.current.filter(
        (t) => !closing.has(t.globalId) && !closedTombstonesRef.current.has(t.globalId),
      );
      if (closed.every(Boolean) && shouldCloseCobrowserPaneAfterTabClose({
        remainingSharedTabs: hasVisibleSharedTabs ? sharedTabs : [],
        remainingLegacyTabs: [...(remaining || []), ...remainingLocalLegacy],
        remainingInternalTabs: internalTabsRef.current,
        hasPrivateTabs: hasPrivateTabsRef.current,
        openingPage: openingPageRef.current,
      })) {
        onClosePane?.();
      }
    },
    [closeOne, fetchServerWindows, canHostBrowser, targetDeviceId, activeId, onClosePane, consumedNewtabIds, browser, localDeviceId, conversationId, sharedTabs, visibleRail, updateSharedSelection, onTabClick],
  );

  const onTabClose = useCallback((t) => closeTabs([t]), [closeTabs]);

  const openSharedTabHere = useCallback(async (shared = null, initialUrl = HOME_URL) => {
    const capturedEpoch = conversationEpochRef.current;
    setActiveInternalTabId(null);
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    if (!base || !tok || !localDeviceId || !localCanHostSharedTabs) {
      setCmdError("本机浏览器执行端不可用，无法在本机打开。");
      return false;
    }
    const requestKey = shared
      ? `instance:${shared.shared_tab_id}:${shared.generation}`
      : `new:${conversationId}:${initialUrl === HOME_URL ? "home" : initialUrl}`;
    if (!sharedOpenRequestsRef.current.begin(requestKey)) return true;
    try {
      const endpoint = shared ? "/api/cobrowser/shared_tabs/instances/open" : "/api/cobrowser/shared_tabs/open";
      const body = shared
        ? { shared_tab_id: shared.shared_tab_id, generation: shared.generation, device_id: localDeviceId }
        : { conversation_id: conversationId, device_id: localDeviceId, url: initialUrl || HOME_URL, mutation_id: crypto.randomUUID(), select: true };
      const res = await fetch(`${base}${endpoint}`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify(body),
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
      if (capturedEpoch !== conversationEpochRef.current) return false;
      const data = await res.json().catch(() => null);
      if (capturedEpoch !== conversationEpochRef.current) return false;
      if (!res.ok) throw new Error("rejected");
      if (shared?.shared_tab_id) {
        locallyClosedSharedTabsRef.current.delete(shared.shared_tab_id);
      }
      setSharedChoice(null, capturedEpoch);
      // Creation is a human selection as well as an instance request.  Apply
      // the server's CAS result immediately; the inbox event carries it to the
      // other device.  Opening an already-owned instance deliberately leaves
      // the conversation-wide selection alone.
      if (!shared && data?.selection) {
        const accepted = acceptSharedTabSelection(readSharedSelection(capturedEpoch), data.selection);
        writeSharedSelection(accepted, capturedEpoch);
        writePendingSharedSelection(null, capturedEpoch);
      }
      await fetchSharedTabs({ source: "poll" });
      return true;
    } catch {
      if (capturedEpoch !== conversationEpochRef.current) return false;
      setCmdError("本机打开共享标签失败。 ");
      if (shared?.shared_tab_id) {
        clearSharedRestoreTimer();
        setSharedRestoreState((prev) => ({
          sharedTabId: shared.shared_tab_id,
          generation: Number(shared.generation || 0),
          status: "failed",
          error: "恢复本机网页失败（网络异常或服务器未接受），可点击重试。",
          attempt: Number(prev?.attempt || 0),
        }), capturedEpoch);
      }
      return false;
    }
    finally { sharedOpenRequestsRef.current.end(requestKey); }
  }, [session?.server_base_url, session?.access_token, localDeviceId, localCanHostSharedTabs, conversationId, fetchSharedTabs, clearSharedRestoreTimer, readSharedSelection, writeSharedSelection, writePendingSharedSelection, setSharedChoice, setSharedRestoreState]);

  const deleteSharedTabs = useCallback(async (rows, { presentProgress = true } = {}) => {
    const capturedEpoch = conversationEpochRef.current;
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    const batches = sharedDeleteBatches(rows);
    const closingIds = new Set(batches.flat().map((row) => `shared:${row.shared_tab_id}`));
    const activeSharedId = displaySharedSelection.shared_tab_id;
    const fallback = activeSharedId && closingIds.has(`shared:${activeSharedId}`)
      ? visibleCloseFallback(visibleRail, `shared:${activeSharedId}`, closingIds) : null;
    let finalSelection = null;
    if (!base || !tok || !batches.length) {
      if (!batches.length) return false;
      setCmdError("删除共享标签失败：缺少连接信息。");
      return false;
    }
    if (sharedDeleteJobRef.current) {
      setCmdError("共享标签关闭正在进行，请等待或停止后续关闭。");
      return false;
    }
    const job = { cancelled: false, total: batches.reduce((n, batch) => n + batch.length, 0), completed: 0, conversationId, convEpoch: capturedEpoch };
    sharedDeleteJobRef.current = job;
    if (presentProgress) setSharedDeleteJob({ total: job.total, completed: 0, cancelling: false });
    try {
      for (const targets of batches) {
        if (job.cancelled) break;
        if (capturedEpoch !== conversationEpochRef.current) { job.cancelled = true; break; }
        const res = await fetch(`${base}/api/cobrowser/shared_tabs/delete_batch`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ conversation_id: conversationId, targets }),
        });
        if (capturedEpoch !== conversationEpochRef.current) { job.cancelled = true; break; }
        const data = await res.json().catch(() => null);
        if (capturedEpoch !== conversationEpochRef.current) { job.cancelled = true; break; }
        if (!res.ok || data?.ok === false) throw new Error(String(data?.detail || data?.error || `HTTP ${res.status}`));
        job.completed += targets.length;
        const ids = new Set(targets.map((target) => target.shared_tab_id));
        setSharedTabs((previous) => previous.filter((tab) => !ids.has(tab.shared_tab_id)), capturedEpoch);
        if (data?.shared_selection && typeof data.shared_selection === "object") {
          const accepted = acceptSharedTabSelection(readSharedSelection(capturedEpoch), data.shared_selection);
          writeSharedSelection(accepted, capturedEpoch);
          const curPending = readPendingSharedSelection(capturedEpoch);
          if (curPending && ids.has(curPending.shared_tab_id)) {
            writePendingSharedSelection(null, capturedEpoch);
          }
          finalSelection = data.shared_selection;
        }
        if (presentProgress && !job.cancelled) setSharedDeleteJob({ total: job.total, completed: job.completed, cancelling: false });
      }
      if (job.cancelled || capturedEpoch !== conversationEpochRef.current) return false;
      const deletedSharedIds = new Set(batches.flat().map((row) => row.shared_tab_id));
      setSharedChoice(null, capturedEpoch);
      const refreshedSharedTabs = await fetchSharedTabs();
      if (job.cancelled || capturedEpoch !== conversationEpochRef.current) return false;
      const remainingSharedTabs = Array.isArray(refreshedSharedTabs)
        ? refreshedSharedTabs
        : sharedTabsRef.current.filter((tab) => !deletedSharedIds.has(tab.shared_tab_id));
      const remainingLegacyTabs = allTabsRef.current.filter(
        (t) => !closedTombstonesRef.current.has(t.globalId),
      );
      if (!job.cancelled && shouldCloseCobrowserPaneAfterTabClose({
        remainingSharedTabs,
        remainingLegacyTabs,
        remainingInternalTabs: internalTabsRef.current,
        hasPrivateTabs: hasPrivateTabsRef.current,
        openingPage: openingPageRef.current,
      })) {
        onClosePane?.();
        return true;
      }
      // Deleting the selected shared chip is the sole case that may move
      // focus.  The server moves the selection to the left-first shared
      // neighbour in the delete transaction itself, whoever deletes; writing
      // it again here would only race other devices' explicit choices.  This
      // rail's fallback applies only when the server selected nothing (no
      // shared neighbour, or an older server).  Rebase against the server's
      // delete revision so a delayed pre-delete inbox event cannot restore
      // the tombstoned identity.
      const serverMovedSelection = !!finalSelection?.shared_tab_id;
      if (!job.cancelled && !serverMovedSelection && fallback?.sharedTabId) {
        updateSharedSelection(fallback.sharedTabId, Number(finalSelection?.revision || 0), capturedEpoch);
      } else if (!job.cancelled && !serverMovedSelection && fallback) {
        onTabClick(fallback);
      } else if (!job.cancelled && !serverMovedSelection && !remainingSharedTabs.length && !remainingLegacyTabs.length && internalTabsRef.current.length) {
        setActiveInternalTabId((prev) => prev || internalTabsRef.current[0]?.id || null);
      }
      return !job.cancelled;
    } catch (error) {
      if (capturedEpoch === conversationEpochRef.current) {
        setCmdError(`删除共享标签失败：${error instanceof Error ? error.message : "网络或服务器未接受请求"}`);
      }
      return false;
    } finally {
      if (sharedDeleteJobRef.current === job) {
        sharedDeleteJobRef.current = null;
        if (presentProgress) setSharedDeleteJob(null);
      }
    }
  }, [session?.server_base_url, session?.access_token, conversationId, fetchSharedTabs, displaySharedSelection.shared_tab_id, visibleRail, updateSharedSelection, onTabClick, onClosePane, setSharedTabs, setSharedChoice, readSharedSelection, writeSharedSelection, readPendingSharedSelection, writePendingSharedSelection]);

  const requestSharedTabClose = useCallback((rows) => {
    const targets = (rows || []).filter(Boolean);
    if (!targets.length) return;
    // Match the existing x-button rule: only warn when deleting would close
    // an entity on another device.  The same applies to any batch target.
    if (targets.some((shared) => (shared.instances || []).length > 1)) {
      setSharedBatchDeleteConfirm(targets);
      return;
    }
    void deleteSharedTabs(targets);
  }, [deleteSharedTabs]);

  const closeSharedInstance = useCallback(async (shared, targetDeviceId) => {
    const capturedEpoch = conversationEpochRef.current;
    const base = String(session?.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session?.access_token || "").trim();
    const tabId = String(shared?.shared_tab_id || "");
    const generation = Number(shared?.generation || 0);
    const deviceId = String(targetDeviceId || "").trim();
    if (!tabId || !generation || !deviceId || !(shared?.instances || []).some((row) => row?.device_id === deviceId)) return;
    // Mark local-only close BEFORE awaiting the server response so an early
    // cobrowser_shared_tabs_changed inbox refresh cannot race in and reopen
    // this device before sharedtab.reap completes.  Strip localDeviceId from
    // the card snapshot immediately so the "在本机打开" card renders even if a
    // stale pre-close snapshot arrives.
    const stripLocal = (row) => ({
      ...row,
      instances: (row?.instances || []).filter((item) => item?.device_id !== localDeviceId),
    });
    const isLocalTarget = deviceId === localDeviceId;
    if (isLocalTarget) {
      locallyClosedSharedTabsRef.current.set(tabId, generation);
      if (displaySharedSelection.shared_tab_id === tabId) setSharedChoice(stripLocal(shared), capturedEpoch);
    }
    try {
      const res = await fetch(`${base}/api/cobrowser/shared_tabs/instances/close`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ shared_tab_id: tabId, generation, device_id: deviceId }),
      });
      if (capturedEpoch !== conversationEpochRef.current) return;
      const data = await res.json().catch(() => null);
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (!res.ok) throw new Error("rejected");
      // Reap only the selected instance. This action never calls open/activate.
      await sendCmdTo(deviceId, "sharedtab.reap", { sharedTabId: tabId, generation });
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (displaySharedSelection.shared_tab_id === tabId) {
        const next = data?.shared_tab || { ...shared, instances: (shared.instances || []).filter((row) => row?.device_id !== deviceId) };
        setSharedChoice(isLocalTarget ? stripLocal(next) : next, capturedEpoch);
      }
      setTabMenu((prev) => prev?.shared?.shared_tab_id === tabId
        ? { ...prev, shared: data?.shared_tab || { ...prev.shared, instances: (prev.shared.instances || []).filter((row) => row?.device_id !== deviceId) } }
        : prev);
      await fetchSharedTabs();
    } catch {
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (isLocalTarget) {
        locallyClosedSharedTabsRef.current.delete(tabId);
        setSharedChoice((prev) => (prev?.shared_tab_id === tabId ? null : prev), capturedEpoch);
      }
      setCmdError(`关闭 ${deviceNameOf(deviceId)} 上的网页实体失败。`);
    }
  }, [session?.server_base_url, session?.access_token, localDeviceId, displaySharedSelection.shared_tab_id, sendCmdTo, fetchSharedTabs, deviceNameOf, setSharedChoice]);

  const selectSharedTab = useCallback((shared) => {
    const capturedEpoch = conversationEpochRef.current;
    if (!shared?.shared_tab_id) return;
    setLocalMainSharedOverrideId("");
    setActiveInternalTabId(null);
    setLegacyRestoringId("");
    const wasFollow = followPresenting;
    const currentSelectedId = displaySharedSelection.shared_tab_id;
    const isSameTab = currentSelectedId === shared.shared_tab_id;
    const needsRestoreRetry =
      sharedRestoreState?.sharedTabId === shared.shared_tab_id && sharedRestoreState?.status === "failed";
    const localTab = !isCross
      ? tabs.find((tab) => tab?.sharedTabId === shared.shared_tab_id &&
          (String(shared.canonical_url || "").replace(/\/$/, "") === HOME_URL || tab?.special !== "newtab"))
      : null;
    const sharedAuxPlaced = localTab?.id ? auxPlacementForLocalId(localTab.id) : null;
    if (sharedAuxPlaced && auxWorkspace?.focusWindow) {
      void auxWorkspace.focusWindow(sharedAuxPlaced.hostWindowId).catch(() => {});
      return;
    }
    const viewMismatch = !!localTab && activeId !== localTab.id;
    const remoteTab = isCross
      ? tabs.find((tab) => tab?.sharedTabId === shared.shared_tab_id && tab?.special !== "newtab")
      : null;
    const remoteMismatch = !!remoteTab && activeId !== remoteTab.id;
    const cloudFailed = readPendingSharedSelection(capturedEpoch)?.status === "failed";
    const cloudDifferent = readSharedSelection(capturedEpoch).shared_tab_id !== shared.shared_tab_id;

    dismissFollowPresentation(capturedEpoch);
    if (needsRestoreRetry) {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, capturedEpoch);
    }
    if (!isSameTab || wasFollow || needsRestoreRetry || viewMismatch || remoteMismatch) {
      appliedSharedSelectionRef.current = "";
      reconcileMismatchAttemptedRef.current = "";
      setPresentationApplyNonce((n) => n + 1);
    } else if (!isCross && localTab && activeId === localTab.id) {
      void restorePresentationRef.current?.("tab-reclick");
    }
    if (!isSameTab || cloudFailed || cloudDifferent) {
      updateSharedSelection(shared.shared_tab_id, undefined, capturedEpoch);
    }
  }, [
    followPresenting,
    displaySharedSelection.shared_tab_id,
    sharedRestoreState,
    isCross,
    tabs,
    activeId,
    readPendingSharedSelection,
    readSharedSelection,
    dismissFollowPresentation,
    clearSharedRestoreTimer,
    setSharedRestoreState,
    updateSharedSelection,
    auxPlacementForLocalId,
    auxWorkspace,
  ]);

  // Clear any pending optimistic selection if the target tab was deleted remotely.
  useEffect(() => {
    const pendingId = pendingSharedSelection?.shared_tab_id;
    if (!pendingId || sharedTabsFetchedFor !== conversationId) return;
    if (presentedSharedTabs.some((row) => row?.shared_tab_id === pendingId)) return;
    writePendingSharedSelection(null, convEpoch);
  }, [pendingSharedSelection?.shared_tab_id, sharedTabsFetchedFor, conversationId, convEpoch, presentedSharedTabs, writePendingSharedSelection]);

  // Clear restore spinner/timer as soon as the local live WebContentsView materializes.
  useEffect(() => {
    if (!selectedSharedTab || !selectedSharedLocalTab) return;
    if (sharedRestoreState?.sharedTabId === selectedSharedTab.shared_tab_id) {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, convEpoch);
    }
  }, [selectedSharedTab, selectedSharedLocalTab, sharedRestoreState?.sharedTabId, clearSharedRestoreTimer, setSharedRestoreState, convEpoch]);

  useEffect(() => {
    const effectEpoch = convEpoch;
    if (!paneActive) return;
    if (followPresenting) { setSharedChoice(null, effectEpoch); return; }
    const activeSelectedId = mainEffectiveDisplaySharedSelection.shared_tab_id;
    const shared = mainVisibleSharedTabs.find((row) => row.shared_tab_id === activeSelectedId);
    if (!shared) {
      appliedSharedSelectionRef.current = "";
      setSharedChoice(null, effectEpoch);
      clearSharedRestoreTimer();
      return;
    }
    // "仅关闭本机" is an explicit presentation choice.  Server snapshots can
    // legitimately arrive out of order (including a queued pre-close instance
    // list or subsequent peer canonical navigation), but none of them may
    // silently undo that choice.  Keep the selected shared identity as a
    // preview card until this user explicitly clicks "在本机打开".
    const markedLocallyClosed =
      Number(locallyClosedSharedTabsRef.current.get(shared.shared_tab_id) || 0) === Number(shared.generation || 0);
    if (markedLocallyClosed) {
      clearSharedRestoreTimer();
      setSharedRestoreState((prev) => (prev?.sharedTabId === shared.shared_tab_id ? null : prev), effectEpoch);
      const sanitized = {
        ...shared,
        instances: (shared.instances || []).filter((row) => row?.device_id !== localDeviceId),
      };
      setSharedChoice((prev) => {
        if (prev && prev.shared_tab_id === sanitized.shared_tab_id &&
            prev.canonical_revision === sanitized.canonical_revision &&
            prev.canonical_url === sanitized.canonical_url &&
            JSON.stringify(prev.instances || []) === JSON.stringify(sanitized.instances || [])) {
          return prev;
        }
        return sanitized;
      }, effectEpoch);
      return;
    }
    const selection = sharedTabSelection(shared, localDeviceId, tabs);
    const remoteSelection = resolveRemoteSharedSelection(shared, { isCross, crossDeviceId, tabs });
    const viewingRemoteInstance = !!remoteSelection;
    // Selection identity normally stays stable across navigation.  Canonical
    // metadata is a separate stream, so it must participate in the apply key:
    // otherwise a follower that is locally rendering flops://newtab treats the
    // later website revision as already applied and never switches into the
    // preview-choice card (or retires its neutral newtab view).
    // Capability hydration is part of presentation readiness. A durable local
    // instance can be selected before /devices reports this executor; treating
    // that first offline-looking pass as applied strands the content pane in
    // its empty state even though the selected chip is already correct.
    // Deliberately exclude cloud `revision` so optimistic local activation is
    // not replayed when the async /shared_tabs/select response or SSE arrives.
    const applicationKey = `${effectEpoch}:${activeSelectedId}:${shared.canonical_revision || 0}:${shared.canonical_url || ""}:${selection.kind}:${selection.windowId || ""}:${remoteSelection ? `${remoteSelection.kind}:${remoteSelection.windowId || ""}:${remoteSelection.deviceId}` : ""}:${localCanHostSharedTabs ? "ready" : "waiting"}:${presentationApplyNonce}`;
    if (appliedSharedSelectionRef.current === applicationKey) return;
    appliedSharedSelectionRef.current = applicationKey;
    if (remoteSelection?.kind === "remote-activate") {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, effectEpoch);
      setSharedChoice(null, effectEpoch);
      setRemoteSwitchError("");
      remoteFrameGateRef.current.beginSwitch({ windowId: remoteSelection.windowId, sharedTabId: shared.shared_tab_id });
      clearRemoteCanvasRef.current?.();
      setRemoteSwitching(true);
      const token = ++activationInFlightRef.current;
      void switchPresentation("tab.activate", { id: remoteSelection.windowId, sharedTabId: shared.shared_tab_id, preserveAgent: true })
        .then((res) => {
          if (effectEpoch !== conversationEpochRef.current) return;
          if (!res || res.ok === false) {
            if (appliedSharedSelectionRef.current === applicationKey) appliedSharedSelectionRef.current = "";
            remoteFrameGateRef.current.clearExpected();
            setRemoteSwitchError(String(res?.error || "远程标签切换失败（网络异常或远端不可达）"));
          }
        })
        .finally(() => {
          if (effectEpoch !== conversationEpochRef.current) return;
          if (activationInFlightRef.current === token) activationInFlightRef.current = 0;
          setRemoteSwitching(false);
        });
    } else if (remoteSelection?.kind === "remote-pending") {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, effectEpoch);
      setSharedChoice(null, effectEpoch);
      setRemoteSwitchError("");
      remoteFrameGateRef.current.beginSwitch({ sharedTabId: shared.shared_tab_id });
      clearRemoteCanvasRef.current?.();
    } else if (isCross && localDeviceId && (selection.kind === "default" || (shared.instances || []).some((row) => row?.device_id === localDeviceId))) {
      // Returning from remote view to a shared tab that lives on this Mac
      // (or a device-neutral newtab): switch presentation target back to local.
      appliedSharedSelectionRef.current = "";
      setRemoteSwitchError("");
      setViewTargetOverride(localDeviceId);
    } else if (selection.kind === "activate") {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, effectEpoch);
      setSharedChoice(null, effectEpoch);
      const token = ++activationInFlightRef.current;
      // Follower presentation must not move the Agent's target/pointer.
      void switchPresentation("tab.activate", { id: selection.windowId, sharedTabId: shared.shared_tab_id, preserveAgent: true })
        .then((res) => {
          if (effectEpoch !== conversationEpochRef.current) return;
          if (!res || res.ok === false) {
            if (appliedSharedSelectionRef.current === applicationKey) appliedSharedSelectionRef.current = "";
          }
        })
        .finally(() => {
          if (effectEpoch !== conversationEpochRef.current) return;
          if (activationInFlightRef.current === token) activationInFlightRef.current = 0;
        });
    } else if (selection.kind === "default") {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, effectEpoch);
      setSharedChoice(null, effectEpoch);
      const token = ++activationInFlightRef.current;
      void switchPresentation("sharedtab.default", { sharedTabId: shared.shared_tab_id, generation: shared.generation })
        .then((res) => {
          if (effectEpoch !== conversationEpochRef.current) return;
          if (!res || res.ok === false) {
            if (appliedSharedSelectionRef.current === applicationKey) appliedSharedSelectionRef.current = "";
          }
        })
        .finally(() => {
          if (effectEpoch !== conversationEpochRef.current) return;
          if (activationInFlightRef.current === token) activationInFlightRef.current = 0;
        });
    } else if (selection.kind === "restore") {
      // This device already owns a durable instance. Re-materialize that exact
      // instance after process loss; /instances/open is idempotent per device
      // and never creates an entity on a device that did not own one.
      setSharedChoice(null, effectEpoch);
      if (localCanHostSharedTabs) {
        clearSharedRestoreTimer();
        const tabId = shared.shared_tab_id;
        const generation = Number(shared.generation || 0);
        setSharedRestoreState({
          sharedTabId: tabId,
          generation,
          status: "restoring",
          error: "",
          attempt: presentationApplyNonce,
        }, effectEpoch);
        sharedRestoreTimerRef.current = setTimeout(() => {
          sharedRestoreTimerRef.current = null;
          if (effectEpoch !== conversationEpochRef.current) return;
          setSharedRestoreState((prev) =>
            prev && prev.sharedTabId === tabId && prev.status === "restoring"
              ? { ...prev, status: "failed", error: "本机网页恢复超时（弱网或执行端未送达），未展示旧画面；可点击重试。" }
              : prev,
            effectEpoch,
          );
        }, SHARED_RESTORE_TIMEOUT_MS);
      }
      if (localCanHostSharedTabs) void openSharedTabHere(shared);
    } else {
      clearSharedRestoreTimer();
      setSharedRestoreState(null, effectEpoch);
      // Explicit opt-in only: never auto-create a website entity or load a
      // mirror on a peer that has no local instance.  Retire any leftover
      // device-neutral newtab placeholder and show the preview-choice card
      // (while the address bar reflects canonical_url in real time).
      const neutralLocal = tabs.find(
        (tab) => tab?.sharedTabId === shared.shared_tab_id && tab?.special === "newtab",
      );
      if (neutralLocal && localDeviceId) {
        void sendCmdTo(localDeviceId, "sharedtab.reap", {
          sharedTabId: shared.shared_tab_id,
          generation: shared.generation,
          neutralOnly: true,
        });
      }
      if (!viewingRemoteInstance) {
        const sanitized = {
          ...shared,
          instances: (shared.instances || []).filter((row) => row?.device_id !== localDeviceId),
        };
        setSharedChoice((prev) => {
          if (prev && prev.shared_tab_id === sanitized.shared_tab_id &&
              prev.canonical_revision === sanitized.canonical_revision &&
              prev.canonical_url === sanitized.canonical_url &&
              JSON.stringify(prev.instances || []) === JSON.stringify(sanitized.instances || [])) {
            return prev;
          }
          return sanitized;
        }, effectEpoch);
      }
    }
  }, [mainVisibleSharedTabs, sharedTabs, sharedSelection.shared_tab_id, sharedSelection.revision,
      displaySharedSelection.shared_tab_id, mainEffectiveDisplaySharedSelection.shared_tab_id,
      paneActive, convEpoch, presentationApplyNonce, localDeviceId, localCanHostSharedTabs, isCross, crossDeviceId, tabs,
      switchPresentation, sendCmdTo, openSharedTabHere, followPresenting, clearSharedRestoreTimer, setSharedChoice, setSharedRestoreState]);

  // When the active tab in main window is moved out to an auxiliary window, seamlessly
  // switch local main presentation to a remaining main-visible tab (zero server mutation);
  // when zero main-visible tabs remain after an active drag-out transition, naturally collapse
  // the empty pane locally without creating any "已移出" placeholder or mutating server layout.
  // Never auto-collapse before remote/server tab metadata finishes loading, and never kick the
  // user back out on a cold mount when they explicitly switched to Browser while main already had 0 pages.
  const auxCollapsedForConvRef = useRef("");
  const auxCollapseVisitRef = useRef({ key: "", observedMainVisible: false });
  const mainVisibleTabCount =
    mainVisibleSharedTabs.length +
    mainVisibleAllTabs.length +
    internalTabs.length +
    (hasPrivateTabs ? 1 : 0);
  const localBrowserStateReady = Boolean(
    isCross || !browser || stateReadyFor === `${conversationId}:${targetDeviceId}`,
  );
  const remoteMetadataReady = Boolean(
    !canFetchSharedTabs ||
    sharedTabsFetchedFor === conversationId ||
    serverFetchedAt > 0 ||
    sharedBootstrapFailure === conversationId,
  );
  const auxAutoCollapseDataReady = Boolean(
    auxGlobalStateReady &&
    localBrowserStateReady &&
    privateGroupReady &&
    remoteMetadataReady,
  );
  const allLocalTabsHiddenInAux = Boolean(
    hiddenAuxTabCount > 0 &&
    mainVisibleTabCount === 0 &&
    !openingPageRef.current,
  );
  useEffect(() => {
    const visitKey = `${conversationId}:${convEpoch}`;
    if (auxCollapseVisitRef.current.key !== visitKey) {
      auxCollapseVisitRef.current = { key: visitKey, observedMainVisible: false };
    }
    if (auxGlobalStateReady && localBrowserStateReady && mainVisibleTabCount > 0) {
      auxCollapseVisitRef.current.observedMainVisible = true;
    }
    if (!allLocalTabsHiddenInAux) {
      auxCollapsedForConvRef.current = "";
    }
  }, [allLocalTabsHiddenInAux, auxGlobalStateReady, localBrowserStateReady, mainVisibleTabCount, conversationId, convEpoch]);
  useEffect(() => {
    if (isCross || hiddenAuxTabCount <= 0) return;
    const activeLegacyHidden = Boolean(activeId && isLocalIdAuxHidden(activeId));
    const activeSharedHidden = Boolean(
      displaySharedSelection?.shared_tab_id &&
      auxHiddenSharedIds.has(String(displaySharedSelection.shared_tab_id)) &&
      (!localMainSharedOverrideId || auxHiddenSharedIds.has(localMainSharedOverrideId)),
    );
    const hasVisibleMainSelection = Boolean(
      activeInternalTab ||
      (selectedSharedTab && !auxHiddenSharedIds.has(String(selectedSharedTab.shared_tab_id || ""))) ||
      (mainVisibleActiveId && mainVisibleAllTabs.some((t) => t.isCurrentDevice && t.localId === mainVisibleActiveId)),
    );
    if (activeInternalTab) return;
    if (!allLocalTabsHiddenInAux && !activeLegacyHidden && !activeSharedHidden && hasVisibleMainSelection) return;

    const fallback = pickMainFallbackAfterAuxMove({
      visibleSharedTabs: mainVisibleSharedTabs,
      visibleLegacyTabs: mainVisibleAllTabs,
      internalTabs,
      liveTabs: mainVisibleLiveTabs,
      localDeviceId,
    });
    if (fallback) {
      if (fallback.kind === "shared" && fallback.sharedTabId) {
        if (localMainSharedOverrideId !== fallback.sharedTabId) {
          setLocalMainSharedOverrideId(fallback.sharedTabId);
        }
        return;
      }
      if (fallback.kind === "legacy" && fallback.localId) {
        const epoch = conversationEpochRef.current;
        setActiveId(fallback.localId, epoch);
        if (fallback.tab?.live) {
          void switchPresentation("tab.activate", {
            id: fallback.localId,
            url: fallback.tab.url,
            title: fallback.tab.title,
            ownerConversationId: fallback.tab.ownerConversationId,
          });
        }
        return;
      }
      if (fallback.kind === "internal" && fallback.internalId) {
        setActiveInternalTabId(fallback.internalId);
        return;
      }
    }

    if (!paneActive || !allLocalTabsHiddenInAux || !auxAutoCollapseDataReady) return;
    const collapseKey = `${conversationId}:${convEpoch}`;
    if (auxCollapseVisitRef.current.key !== collapseKey || !auxCollapseVisitRef.current.observedMainVisible) return;
    if (auxCollapsedForConvRef.current === collapseKey) return;
    const decision = decideEmptyMainPaneAfterAuxMove({
      visibleSharedCount: mainVisibleSharedTabs.length,
      visibleLegacyCount: mainVisibleAllTabs.length,
      internalTabCount: internalTabs.length,
      hasPrivateTabs,
      openingPage: Boolean(openingPageRef.current),
      hiddenAuxCount: hiddenAuxTabCount,
      activeLayoutModes,
    });
    if (!decision.shouldCollapse) return;
    auxCollapsedForConvRef.current = collapseKey;
    if (typeof onLocalCollapseEmpty === "function") {
      onLocalCollapseEmpty({ fallbackMode: decision.fallbackMode });
    } else if (decision.collapseAction === "minimize-pane" && typeof onMinimizePane === "function") {
      // Purely localStorage-backed collapse (ZERO server cowriter_layout mutation); keeps
      // CobrowserPane mounted in retainedWorkspace so reclaiming a tab immediately restores it.
      onMinimizePane();
    }
  }, [
    isCross,
    hiddenAuxTabCount,
    activeId,
    isLocalIdAuxHidden,
    displaySharedSelection?.shared_tab_id,
    auxHiddenSharedIds,
    localMainSharedOverrideId,
    activeInternalTab,
    selectedSharedTab,
    mainVisibleActiveId,
    mainVisibleSharedTabs,
    mainVisibleAllTabs,
    internalTabs,
    mainVisibleLiveTabs,
    localDeviceId,
    paneActive,
    allLocalTabsHiddenInAux,
    auxAutoCollapseDataReady,
    conversationId,
    convEpoch,
    hasPrivateTabs,
    activeLayoutModes,
    onLocalCollapseEmpty,
    onMinimizePane,
    setActiveId,
    switchPresentation,
  ]);

  // Bounded single-shot self-heal if native activeId drifts away from the
  // selected local shared entity after an activation settles (never loops).
  useEffect(() => {
    const effectEpoch = convEpoch;
    if (!paneActive || followPresenting || isCross || !selectedSharedTab || !selectedSharedLocalTab || !activeId) return;
    if (selectedSharedLocalTab.id === activeId) {
      reconcileMismatchAttemptedRef.current = "";
      return;
    }
    if (activationInFlightRef.current !== 0) return;
    const mismatchKey = `${effectEpoch}:${selectedSharedTab.shared_tab_id}:${selectedSharedLocalTab.id}:${activeId}`;
    if (reconcileMismatchAttemptedRef.current === mismatchKey) return;
    reconcileMismatchAttemptedRef.current = mismatchKey;
    const token = ++activationInFlightRef.current;
    void switchPresentation("tab.activate", {
      id: selectedSharedLocalTab.id,
      sharedTabId: selectedSharedTab.shared_tab_id,
      preserveAgent: true,
    }).finally(() => {
      if (effectEpoch === conversationEpochRef.current && activationInFlightRef.current === token) {
        activationInFlightRef.current = 0;
      }
    });
  }, [paneActive, convEpoch, followPresenting, isCross, selectedSharedTab, selectedSharedLocalTab, activeId, switchPresentation]);

  // Retire any background device-neutral newtab placeholder once its shared
  // identity has moved to a real website on another device without a local
  // instance here: never keep the bookmark home view or mistake it for a site.
  useEffect(() => {
    if (!localDeviceId || !sharedTabs.length || !tabs.length) return;
    for (const shared of sharedTabs) {
      if (String(shared?.canonical_url || "").replace(/\/$/, "") === HOME_URL) continue;
      if ((shared?.instances || []).some((row) => row?.device_id === localDeviceId)) continue;
      const neutral = tabs.find((tab) => tab?.sharedTabId === shared.shared_tab_id && tab?.special === "newtab");
      if (neutral) {
        void sendCmdTo(localDeviceId, "sharedtab.reap", {
          sharedTabId: shared.shared_tab_id,
          generation: shared.generation,
          neutralOnly: true,
        });
      }
    }
  }, [sharedTabs, tabs, localDeviceId, sendCmdTo]);

  /** 默认页只创建对话 meta，不绑定设备、也不由服务端推向某台执行端。
   * 当前查看端按需在本机恢复；无本机能力仍可保留标签，不能借用远端来冒充本机默认页。 */
  const openNewTab = useCallback(async () => {
    // v2 owns all newly created tabs. Do not fall through to the legacy
    // default-page publication path merely because the pane began empty.
    if (localCanHostSharedTabs) return openSharedTabHere();
    setCmdError("本机浏览器执行端不可用；共享标签只会在当前机器创建实体。");
    return;
    const anchor = allTabsRef.current.find(t => t.isCurrentDevice && t.localId === activeId)?.globalId || '';
    // Native default pages are local presentation, not a remote browser action.
    // Allocate/attach over IPC immediately; the same metaSyncedAt ACK used by
    // bookmark replacements protects them while publication proceeds asynchronously.
    if (localCanHostBrowser && browser) {
      initialPageHandledRef.current = true;
      setViewTargetOverride(localDeviceId);
      void restorePresentationRef.current?.('newtab-local');
      const epoch = nativeStateEpochRef.current;
      try {
        const raw = await browser.command('tab.new', { url: HOME_URL, localFirst: true,
          // On the local executor use its current pointer (also correct for rapid
          // consecutive clicks before React commits). Remote presentation needs
          // the global anchor: the local executor cannot infer that selection.
          insertAfter: targetDeviceId !== localDeviceId ? anchor : undefined,
        }, conversationId);
        const result = cmdPayload(raw);
        if (!result || result.ok === false) setCmdError('新建标签页失败。');
        else if (epoch === nativeStateEpochRef.current) {
          setTabs(previous => mergeNavigationTabs(previous, result.tabs || []));
          setActiveId(result.activeId || null);
        }
      } catch (_e) { setCmdError('新建标签页失败。'); }
      return;
    }
    if (openingPageRef.current) return;
    initialPageHandledRef.current = true;
    openingPageRef.current = true;
    try {
      const base = String(session?.server_base_url || "").replace(/\/+$/, "");
      const tok = String(session?.access_token || "").trim();
      const cid = String(conversationId || "").trim();
      if (!base || !tok || !cid) return;
      let rec = null;
      try {
        const res = await fetch(`${base}/api/cobrowser/windows/open`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ conversation_id: cid, url: HOME_URL, insert_after: anchor }),
        });
        if (!res.ok) {
          setCmdError("新建标签页失败（服务器未接受）。");
          return;
        }
        rec = (await res.json())?.window || null;
      } catch {
        setCmdError("新建标签页失败（网络不通）。");
        return;
      }
      const gid = String(rec?.window_id || "");
      if (gid) {
        // ── 展开动画的两个前提，必须在**加进列表之前**的这一拍量 ──────────────────
        //  ① 目标宽度：等宽均分下，任何一个现存标签的当前宽度就是新标签的目标宽；
        //  ② 富余空间够不够：轨道右边还剩多少（可用宽 = 承载它的 .cowriter-doc-tabs 的宽度，
        //     scroll 自己是 fit-content、量不出富余）。够 → 新标签占的是空白，其他标签全程
        //     纹丝不动；不够 → 展开必然挤窄别人，那就**不播动画**，让位一次性发生，
        //     总比整排跟着抖 150ms 强。一个标签都没有时也不播：没有"其他标签"可打扰，
        //     也没有可参照的宽度。
        let openW = 0;
        const scrollEl = tabsScrollRef.current;
        const trackEl = tabsTrackRef.current;
        const sibling = trackEl ? trackEl.querySelector("[data-cobrowser-tab]") : null;
        if (scrollEl && trackEl && sibling) {
          const w = Math.round(sibling.getBoundingClientRect().width);
          const rail = scrollEl.parentElement;
          const host = rail?.parentElement; // .cowriter-doc-tabs: available width
          const controls = rail ? Array.from(rail.children).filter(el => el !== scrollEl && el.getBoundingClientRect().width > 0) : [];
          const occupied = controls.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0);
          const room = (host ? host.clientWidth : 0) - occupied - controls.length * TAB_TRACK_GAP_PX - trackEl.scrollWidth;
          if (w > 0 && room >= w + TAB_TRACK_GAP_PX) openW = w;
        }
        setPendingOpen((prev) => new Map(prev).set(gid, { rec, at: Date.now() }));
        if (openW) {
          // 与乐观占位同一拍标记，于是这一格**从出现的第一帧起**就是收拢态，由 CSS 把它展开
          //（见 browser-tab--opening），而不是先啪地画出全宽再动。
          setOpeningTabs((prev) => new Map(prev).set(gid, openW));
          setTimeout(() => {
            setOpeningTabs((prev) => {
              if (!prev.has(gid)) return prev;
              const next = new Map(prev);
              next.delete(gid);
              return next;
            });
          }, TAB_OPEN_ANIM_MS);
        }
      }
      // 立刻重拉一次让真身尽早顶上占位；实体那边由服务端推的 tab.new 建，稍后经 broadcastConvState
      // 变成实时标签（同一个 globalId，allTabs 里就地从虚线变实线，不会多出一格）。
      if (gid && localCanHostBrowser) {
        setViewTargetOverride(localDeviceId);
        setPendingFocus({ executorId: localDeviceId, windowId: gid, url: HOME_URL,
          ownerConversationId: cid });
      } else if (gid) {
        setCmdError("默认页已建立；本机浏览器执行端不可用，启动后点击标签即可显示。");
      }
      await fetchServerWindows();
    } finally {
      openingPageRef.current = false;
    }
  }, [
    session?.server_base_url,
    session?.access_token,
    conversationId,
    localCanHostBrowser,
    localCanHostSharedTabs,
    localDeviceId,
    targetDeviceId,
    canHostBrowser,
    deviceNameOf,
    fetchServerWindows,
    browser,
    activeId,
  ]);

  // 切设备落地：targetDeviceId 已经是目标机器了，这时才发激活命令（sendCmd 此刻按新 isCross 分流）。
  // tab.new 带 windowId 走 ensureSession —— 活着就复用、死了就按原 objectId + 原 owner 分区恢复，
  // 两种情况都会把它设为该对话的前台窗口，于是选中态与内容区自然对齐。
  useEffect(() => {
    if (!pendingFocus || pendingFocus.executorId !== targetDeviceId) return undefined;
    const p = pendingFocus;
    setPendingFocus(null);
    let cancelled = false;
    (async () => {
      await sendCmd("tab.new", {
        url: p.url,
        title: p.title,
        windowId: p.windowId,
        ownerConversationId: p.ownerConversationId,
      });
      if (!cancelled) void fetchServerWindows();
    })();
    return () => {
      cancelled = true;
    };
  }, [pendingFocus, targetDeviceId, sendCmd, fetchServerWindows]);

  // onGhostDelete 已删除：它是「影子标签直接删服务端记录」的专用路径（POST /windows/sync
  // 带 removed），而 closeOne 现在对所有标签都走 POST /windows/close —— 影子标签本就是
  // 「有记录、没实体」，那条统一路径处理它天然正确，且多了归属判定（unshare vs 删除）。

  /** 远端该对话当前没有任何活窗口：中继帧回报 empty，用于显示空态而不是一片空白画布。 */
  const [remoteEmpty, setRemoteEmpty] = useState(false);

  /** 跨机画面是否已经建立（收到过任意一次成功的中继回包）。
   *
   *  点一个别的设备上的标签，到第一帧画出来之间要跑完：切视图 → conversation.activate（远端
   *  按记录 ensureSession，可能要重新加载页面）→ tab.activate → frame.grab 抓帧回传，每一步
   *  都是一次「前端 → 服务器 → 执行端」往返。此前这段时间画布就是一块黑的，既没有"正在连接"
   *  也没有"连不上"，用户无从判断该等还是该放弃。这个状态就是用来把那段空白说清楚的。 */
  const [relayConnected, setRelayConnected] = useState(false);
  /** 等太久了。用于把文案从"正常等待"换成"比平时慢"，而不是让用户对着同一句话干等。 */
  const [relaySlow, setRelaySlow] = useState(false);
  /** 最近一次抓帧失败的原因。有它就能回答"到底是还在连，还是根本连不上" ——
   *  比如远端 core 还活着但 Electron 关了，会一路返回 browser bridge unreachable。 */
  const [relayError, setRelayError] = useState("");
  /** 对端执行端太旧（中继白名单里没有 frame.*）→ 已回落到老的 frame.grab 轮询。
   *  必须显式告诉用户：降级路径只有 ~0.5fps（隐藏窗口每帧截图要 1~2 秒），他看到的"卡"
   *  与推流侧的优化毫无关系 —— 不说出来，这个变量会污染一切体感判断。 */
  const [relayLegacy, setRelayLegacy] = useState(false);
  useEffect(() => {
    setRelayConnected(false);
    setRelaySlow(false);
    setRelayError("");
    setRelayLegacy(false);
    if (!isCross || !crossDeviceId || crossOffline) return undefined;
    const t = setTimeout(() => setRelaySlow(true), 8000);
    return () => clearTimeout(t);
  }, [isCross, crossDeviceId, crossOffline]);

  /** 空态提示语。
   *
   *  措辞的要害：空画布只说明**当前驱动的这台执行端**上没有活窗口，而这个对话完全可能还有别的
   *  标签页 —— executor 是**每个窗口自己的字段**（服务端记录里 executor_id 与 owner_conversation_id
   *  并列，见 backend/tools/cobrowser_store.py），对话下面挂的是一个可以分散在多台机器上的窗口集合。
   *  所以不能说成「这个对话没有窗口」，那是把视图状态当成了对话的归属。
   *
   *  但也不该反过来把机器名摆到用户脸上 —— 顶部就是一排标签页，落在哪台执行端是内部路由。
   *  于是这里只讲用户能直接行动的事实：还有几个标签页、在哪儿（上方标签条）、怎么打开（点一下）。 */
  const emptyHint = useMemo(() => {
    const parts = [];
    let total = 0;
    for (const [eid, v] of windowsByExecutor) if (eid !== targetDeviceId) total += v.count;
    if (total > 0) {
      parts.push(`这个对话还有 ${total} 个标签页，就在上方标签条里，点一下即可打开。`);
    }
    if (ghostTabs.length) parts.push("点上方虚线标签可重开之前的页面。");
    parts.push("点「＋」新建标签页。");
    return parts.join("");
  }, [windowsByExecutor, targetDeviceId, ghostTabs.length]);

  const sendBounds = useCallback(() => {
    if (!browser || !anchorRef.current) return;
    const r = anchorRef.current.getBoundingClientRect();
    // 离屏/收起时 rect 为 0：不发送 0 锚点（显隐由 setVisible 控制）。否则会把该组 bounds 清成 0，
    // 切回来时原生视图没有有效矩形可贴 → 黑屏。
    if (!(r.width > 0 && r.height > 0)) return;
    // radius=0：浏览器视图铺满、四角不裁（顶部因此天然是直角，正好衔接上方 header）。
    // corners：底部两角交给主进程叠的反圆角遮罩 view 去做 —— setBorderRadius 只吃一个数字，
    // 表达不了「上直角 + 下大圆角」，详见 main/browserView.js 的 cornerMasks 注释。
    browser.setBounds(
      {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        radius: 0,
        corners: readCornerConfig(anchorRef.current),
      },
      conversationId,
    );
  }, [browser, conversationId]);

  // A tab action must renew the existing pane owner from live geometry, even if
  // React's visibility effect dependencies have not changed. Never reveal remote,
  // hidden panes or cover a real dialog/overlay to repair a stale owner.
  useLayoutEffect(() => {
    const restore = async (reason) => {
      if (!browser || isCross || !paneActive) return;
      const current = probeAnchor(anchorRef.current);
      const canPresent = shouldPresentLocalNativeView({
        paneActive,
        isCross,
        onScreen: current.onScreen,
        showingSharedChoice,
        selectedSharedTab,
        selectedSharedLocalTab,
        followPresenting,
        legacyRestoring: Boolean(legacyRestoringId),
        activeInternalTab,
      });
      const blocked = current.occluded || isBrowserOccluded() || !!pendingDialog || !!showDocCard || externalRefBusy || externalWaitBusy;
      if (!canPresent || blocked) return;
      try {
        sendBounds();
        await browser.setVisible(true, conversationId, "pane", reason);
      } catch (error) {
        console.error("[cobrowser] pane visibility renewal failed", error);
      }
    };
    restorePresentationRef.current = restore;
    return () => { if (restorePresentationRef.current === restore) restorePresentationRef.current = null; };
  }, [browser, isCross, paneActive, showingSharedChoice, selectedSharedTab, selectedSharedLocalTab, followPresenting, legacyRestoringId, activeInternalTab, pendingDialog, showDocCard, externalRefBusy, externalWaitBusy, sendBounds, conversationId]);

  const refreshState = useCallback(async () => {
    // 与所有命令一样走统一通路：读的永远是「当前查看的那台设备」的状态，本机远端同一套代码。
    const capturedEpoch = conversationEpochRef.current;
    const epoch = nativeStateEpochRef.current;
    try {
      const r = cmdPayload(await sendCmd("get_state"));
      if (capturedEpoch !== conversationEpochRef.current) return;
      if (r && r.ok !== false && epoch === nativeStateEpochRef.current) {
        setStateReadyFor(`${conversationId}:${targetDeviceId}`, capturedEpoch);
        setTabs(previous => mergeNavigationTabs(previous, r.tabs || []), capturedEpoch);
        setActiveId(r.activeId || null, capturedEpoch);
        if (r.sharedSelection && typeof r.sharedSelection === "object") {
          applyIncomingSharedSelection(r.sharedSelection, "state", capturedEpoch);
        }
        setAgentActiveId(r.agentActiveId || null);
        if (typeof r.controlHolder === "string") setControlHolder(r.controlHolder);
        if (typeof r.followAgent === "boolean") setFollowAgentState(r.followAgent);
        applyPresentationMeta(r, capturedEpoch);
        // 导航态不在这里写：它由 activeTab 派生（见上面的声明），r.tabs 一落地就跟着更新了。
      }
    } catch (_e) {}
  }, [sendCmd, conversationId, targetDeviceId, setStateReadyFor, setTabs, setActiveId, applyPresentationMeta, applyIncomingSharedSelection]);

  // ref 镜像：closeTabs 声明在 refreshState 之前（关标签后要主动收敛一次视图态），
  // 依赖数组在渲染期求值，直接引用会撞 TDZ；且 refreshState 的身份每轮都变，进依赖数组会
  // 让 closeTabs → 各处回调连锁重建（本文件别处已因这类 churn 出过抽搐问题）。
  refreshStateRef.current = refreshState;

  // 订阅主进程状态广播（导航 / 标签 / 接管态），按本会话 groupKey 过滤。跨机时以 relay 帧为准，不订本机。
  //
  // isCross **必须在依赖里**：早先只有 [browser, myGroupKey]，body 里的 isCross 判断因此形同虚设——
  // 切到远端后这个订阅不会重建，仍在用本机广播覆盖 setTabs/setActiveId，把中继拿到的远端标签冲掉，
  // 表现为「切到远端后选中项跳回本地标签」。
  useEffect(() => {
    if (!browser || isCross) return undefined;
    const effectEpoch = convEpoch;
    const off = browser.onState((data) => {
      if (effectEpoch !== conversationEpochRef.current) return;
      if (!data || data.groupKey !== myGroupKey) return;
      nativeStateEpochRef.current += 1;
      setStateReadyFor(`${conversationId}:${targetDeviceId}`, effectEpoch);
      setTabs(previous => mergeNavigationTabs(previous, data.tabs || []), effectEpoch);
      setActiveId(data.activeId || null, effectEpoch);
      if (data.sharedSelection && typeof data.sharedSelection === "object") {
        applyIncomingSharedSelection(data.sharedSelection, "state", effectEpoch);
      }
      if (data.closedSharedTab && typeof data.closedSharedTab === "object") {
        const closedId = String(data.closedSharedTab.sharedTabId || "").trim();
        const closedGen = Number(data.closedSharedTab.generation || 0);
        const closedMode = String(data.closedSharedTab.mode || "");
        if (closedId) {
          if (closedMode === "deleted") {
            setSharedTabs((prev) => prev.filter((row) => row?.shared_tab_id !== closedId), effectEpoch);
            setSharedChoice((prev) => (prev?.shared_tab_id === closedId ? null : prev), effectEpoch);
          } else if (closedMode === "local_closed" && closedGen > 0) {
            locallyClosedSharedTabsRef.current.set(closedId, closedGen);
            setSharedChoice((prev) => (prev?.shared_tab_id === closedId
              ? { ...prev, instances: (prev.instances || []).filter((inst) => inst?.device_id !== localDeviceId) }
              : prev), effectEpoch);
          }
          void fetchSharedTabs();
        }
      }
      const syncError = data.tabs?.find(t => t.metaSyncError)?.metaSyncError;
      if (syncError) setCmdError(syncError);
      setAgentActiveId(data.agentActiveId || null);
      if (typeof data.controlHolder === "string") setControlHolder(data.controlHolder);
      if (typeof data.followAgent === "boolean") setFollowAgentState(data.followAgent);
      applyPresentationMeta(data, effectEpoch);
    });
    return off;
  }, [browser, myGroupKey, isCross, conversationId, convEpoch, targetDeviceId, localDeviceId, fetchSharedTabs, setStateReadyFor, setTabs, setActiveId, applyPresentationMeta, applyIncomingSharedSelection]);

  // Opt-in local diagnostics only. The preload omits this capability unless
  // the main process was explicitly started with the diagnostics switch.
  useEffect(() => {
    if (!browser?.reportPresentationState || isCross) return;
    browser.reportPresentationState({
      conversationId,
      activeWindowId: activeId || null,
      sharedId: effectiveSharedSelectionId || null,
    });
  }, [browser, isCross, conversationId, activeId, effectiveSharedSelectionId]);

  // 查看目标（哪台执行端）变化时：先丢弃上一台的标签，**紧接着按新目标重新读一次**。
  //
  // 两件事必须在同一个 effect 里，否则就有时序坑：targetDeviceId 依赖 devices / serverWindows /
  // session 这些异步到位的输入，首帧算出的值未必是最终值。若「清空」单独成一个 effect，
  // 挂载时读到的活标签会被随后的一次目标变化清掉，而没有任何 effect 会再读第二次 ——
  // 表现就是「Ctrl+R 刷新后 cobrowser 空了」，哪怕主进程里的窗口一直活着（渲染层重载不影响
  // 主进程，窗口本就该还在）。
  //
  // 清空本身是必要的：标签属于某台执行端上的 tab-object，留着上一台的列表会让 liveGlobalIds
  // 用新设备前缀去套旧 id，把两台机器的 object 张冠李戴。
  useEffect(() => {
    nativeStateEpochRef.current += 1;
    setTabs(EMPTY_LIST, convEpoch);
    setActiveId(null, convEpoch);
    setAgentActiveId(null);
    presentationSeqRef.current = { epoch: convEpoch, value: 0 };
    presentationMetaRef.current = { epoch: convEpoch, source: "user", seq: 0, dismissedFollowSeq: 0 };
    setPresentationBucket({ epoch: convEpoch, source: "user", seq: 0, dismissedFollowSeq: 0 });
    setRemoteEmpty(false);
    // followAgent **刻意不清**：它是 per-对话的偏好，不属于某台执行端的标签快照。清成默认值
    // 只会让开关在切设备时闪一下（关 → 跟随 → 关），而紧随其后的 get_state 本就会把真值带回来。
    // 导航态无需单独重置：它派生自 activeTab，上面清空 tabs 后自然归零。
    // 切到这台设备 = 表达了「我要看它」的意图 → 让该对话在这台机器上的 object 重新拥有活
    // session（conversation.activate：有记录才恢复，没有则保持空态，不凭空建）。
    // 不发这个信号的话，UI 就只是被动展示：跨机轮询只有 frame.grab（刻意不造窗口），
    // 用户切过去只能看到一句空态文案，还得自己去点虚线标签 —— 而 agent 那条路早就自动恢复了。
    let cancelled = false;
    (async () => {
      // Local recovery waits for metadata and the remembered selection above.
      // Selecting recs[0] here would overwrite that preference before it is read.
      if (isCross) await sendCmd("conversation.activate", { includeDefaultPages: false });
      if (!cancelled) refreshState();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetDeviceId, browser, conversationId, isCross]);

  // 缩放改变广播 → 同步外壳这份 state（跨机下拉的读数 / 步进起点）。缩放是全局设置
  // （跨对话共享），故**不按 groupKey 过滤**；任何来源（chrome view ⋮ / view.setZoom）都收。
  useEffect(() => {
    if (!browser || typeof browser.onZoom !== "function") return undefined;
    return browser.onZoom((d) => {
      const z = Number(d && d.zoom);
      if (Number.isFinite(z) && z > 0) {
        zoomRef.current = z;
        setZoomState(z);
      }
    });
  }, [browser]);

  useEffect(() => {
    if (!browser || typeof browser.onActivity !== "function") return undefined;
    const off = browser.onActivity((ev) => {
      if (!ev || ev.groupKey !== myGroupKey) return;
      if (ev.phase === "start") setAgentBusy(true);
      else if (ev.phase === "end") setAgentBusy(false);
      setActivityLog((prev) => {
        const next = [
          { command: ev.command, label: ev.label || ev.command, phase: ev.phase, ref: ev.ref ?? null, ok: ev.ok, ts: Date.now() },
          ...prev,
        ];
        return next.slice(0, 30);
      });
    });
    return off;
  }, [browser, myGroupKey]);

  // 客观归属：注入本机 executor id（供窗口标注 executorId）+ 服务端同步凭据（主进程据此把
  // 窗口注册表元数据镜像到服务器，实现跨设备可见/重启恢复）。token 变化时会重注入。
  useEffect(() => {
    if (!browser || typeof browser.identify !== "function") return;
    if (!localDeviceId && session?.access_token) return;
    try {
      browser.identify(
        localDeviceId,
        String(session?.server_base_url || ""),
        String(session?.access_token || ""),
        String(session?.user_id || ""),
      );
    } catch (_e) {}
  }, [browser, localDeviceId, session?.server_base_url, session?.access_token, session?.user_id]);

  // UI 消费者引用计数：挂载 +1、卸载 -1，供主进程 GC 判定不回收有 UI 的对话。
  useEffect(() => {
    if (!browser || typeof browser.attachUI !== "function") return undefined;
    try {
      browser.attachUI(conversationId);
    } catch (_e) {}
    return () => {
      try {
        browser.detachUI(conversationId);
      } catch (_e) {}
    };
  }, [browser, conversationId]);

  // An empty workspace is a presentation state, not an identity-creation
  // request.  Only an explicit +/new-window action may call /shared_tabs/open.
  // In particular, reconnect/list refresh/default-page rendering must never
  // manufacture an Untitled identity merely because both lists are empty.
  useEffect(() => {
    if (!paneActive || !serverFetchedAt || stateReadyFor !== `${conversationId}:${targetDeviceId}` ||
        initialPageHandledRef.current || !localNewtabsReady || sharedTabsFetchedFor !== conversationId) return;
    if (allTabs.length || sharedTabs.length) {
      initialPageHandledRef.current = true;
      return;
    }
    // Mark this bootstrap as observed.  Do not call openNewTab here: it would
    // make reconnect and an actual user + race to create independent IDs.
    initialPageHandledRef.current = true;
  }, [paneActive, serverFetchedAt, stateReadyFor, conversationId, targetDeviceId, allTabs,
      sharedTabs, sharedTabsFetchedFor, localNewtabsReady]);

  // 显隐：pane 挂载即显示本会话组，卸载/切走时隐藏（不销毁组，切回即恢复）。跨机时恒隐藏本机浏览器。
  //
  // **有挂起弹窗时必须让开**：原生 WebContentsView 渲染在所有 DOM 之上，不挪走的话下面那个
  // 我们自己的弹窗会被页面画面整个盖住 —— 人看不见也点不到，页面却正冻在同步 XHR 上等他点。
  //
  // （这一段曾经因为相反的理由被删掉过：那时覆盖层还有 native 分支，本机弹的是 Electron 原生
  // 模态，人本来就看得见、点得动，再把画面藏起来只会平白多一层。现在没有原生框了，前提反转。）
  // Derive primitive visibility inputs outside the effect so routine `setTabs`
  // updates (which replace `selectedSharedLocalTab` object identities) never
  // re-trigger `setVisible` -> `rAF` -> `refreshState` in an infinite loop.
  const yieldLocalViewport = !!stillReason && viewportStill !== undefined;
  const presentingLocalNativeView = shouldPresentLocalNativeView({
    paneActive,
    isCross,
    onScreen: presence.onScreen,
    showingSharedChoice,
    selectedSharedTab: Boolean(selectedSharedTab),
    selectedSharedLocalTab: Boolean(selectedSharedLocalTab),
    followPresenting,
    legacyRestoring: Boolean(legacyRestoringId),
    activeInternalTab: Boolean(activeInternalTab),
  });
  const wantLocalNativeVisible = presentingLocalNativeView && !yieldLocalViewport && auxGlobalStateReady && !allLocalTabsHiddenInAux &&
    Boolean(selectedSharedLocalTab || mainVisibleActiveId);
  const localNativeVisibilityReason = presentingLocalNativeView && yieldLocalViewport ? `yield:${stillReason}` : "presence";
  useEffect(() => {
    if (!browser) return undefined;
    browser.setVisible(wantLocalNativeVisible, conversationId, "pane", localNativeVisibilityReason);
    let frame = 0;
    if (wantLocalNativeVisible) {
      frame = requestAnimationFrame(() => {
        sendBounds();
        void refreshStateRef.current?.();
      });
    }
    return () => cancelAnimationFrame(frame);
    // Selection is applied by the main process before its broadcast. Renewing
    // this lease on activeId or fresh tab object references would re-enter
    // refreshState() every animation frame.
  }, [browser, conversationId, wantLocalNativeVisible, localNativeVisibilityReason, sendBounds]);

  useEffect(() => () => {
    if (browser) void browser.setVisible(false, conversationId, "pane", "effect-cleanup").catch(() => {});
  }, [browser, conversationId]);

  // 页面真正卸载（整页刷新/导航/关闭）时 React unmount cleanup 不会运行：在 pagehide 主动发出隐藏提示，
  // 并由主进程主框架导航/失效监听兜底，避免原生 WebContentsView 滞留在重载或骨架屏前方。
  useEffect(() => {
    if (!browser || typeof window === "undefined") return undefined;
    const onPageHide = () => {
      void browser.setVisible(false, conversationId, "pane", "pagehide").catch(() => {});
      void browser.command("view.setPanePresence", { visible: false }, conversationId).catch(() => {});
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [browser, conversationId]);

  // 分栏自身在屏态与视口矩形（与网页视图让位解耦）：chrome 菜单（代理/⋮/收藏）只看分栏本身是否在屏。
  useEffect(() => {
    if (!browser) return;
    const visible = !!paneActive && (!isCross || !!activeInternalTab) && surfacePresence.onScreen;
    void browser.command("view.setPanePresence", { visible, bounds: visible ? surfacePresence.rect : null }, conversationId).catch(() => {});
  }, [browser, conversationId, paneActive, isCross, activeInternalTab, surfacePresence.onScreen, surfacePresence.rectKey]);

  // Sync the isolated password-manager WebContentsView surface when the
  // flops://passwords management tab is active. Plaintext passwords never enter
  // mainWindow's JS realm or persist:flopsbrowser.
  useLayoutEffect(() => {
    if (!managementBridge?.passwordSurface) return undefined;
    const isPasswordTab = activeInternalTab?.kind === "passwords";
    if (!isPasswordTab) {
      void managementBridge.passwordSurface({
        action: "layout",
        conversationId,
        active: false,
        visible: false,
        bounds: null,
      });
      return undefined;
    }
    const send = () => {
      const surfaceEl = viewportWrapRef.current;
      const rect = surfaceEl?.getBoundingClientRect?.();
      const surface = surfaceEl ? probeSurfaceVisible(surfaceEl) : { onScreen: false, rect: null };
      const box = surface.rect || (rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null);
      const visible = !!paneActive && surface.onScreen && passwordSurfacePresence.onScreen && !passwordSurfacePresence.occluded && !occludedByClaim && !stillReason && !!box && box.width > 0 && box.height > 0;
      const corners = readCornerConfig(surfaceEl);
      void managementBridge.passwordSurface({
        action: "layout",
        conversationId,
        active: true,
        visible,
        bounds: box,
        corners,
        targetWindowId: activeInternalTab.targetWindowId || null,
      });
    };
    send();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(send) : null;
    if (observer && viewportWrapRef.current) observer.observe(viewportWrapRef.current);
    window.addEventListener("resize", send);
    window.addEventListener("scroll", send, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", send);
      window.removeEventListener("scroll", send, true);
    };
  }, [
    managementBridge,
    conversationId,
    activeInternalTab?.kind,
    activeInternalTab?.targetWindowId,
    activeInternalTab?.openRevision,
    paneActive,
    surfacePresence.onScreen,
    surfacePresence.rectKey,
    passwordSurfacePresence.onScreen,
    passwordSurfacePresence.occluded,
    passwordSurfacePresence.rectKey,
    occludedByClaim,
    stillReason,
    reflowSignal,
    addressBarHidden,
  ]);

  useEffect(() => {
    if (!browser) return undefined;
    return () => {
      void browser.command("view.setPanePresence", { visible: false }, conversationId).catch(() => {});
    };
  }, [browser, conversationId]);

  // 锚点尺寸/位置变化（含分隔条拖拽引起的 shell 宽度变化）→ 重新 setBounds。
  useEffect(() => {
    if (!browser || !anchorRef.current) return undefined;
    const ro = new ResizeObserver(() => {
      if (paneActive) sendBounds();
    });
    ro.observe(anchorRef.current);
    const onWinResize = () => {
      if (paneActive) sendBounds();
    };
    window.addEventListener("resize", onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
    };
  }, [browser, paneActive, isCross, showingSharedChoice, sendBounds]);

  /** 明暗主题切换 → 重发一次 bounds，让底部遮罩换成新主题的面板背景色。
   *  只观察 documentElement 的 data-theme/class：主题就是在那儿翻的，观察面更大只会白跑。 */
  useEffect(() => {
    if (!browser) return undefined;
    const mo = new MutationObserver(() => {
      if (paneActive) sendBounds();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => mo.disconnect();
  }, [browser, paneActive, sendBounds]);

  /** 锚点几何一变就重新贴合原生视图 —— 关键是它**能感知纯平移**。
   *
   *  「全部对话」侧边栏是 push-overflow 式抽屉：展开时整列被右推 296px 而**列宽不变**
   *  （app.css 原话「push 只平移不改列宽，chat 区零 reflow（ResizeObserver 不触发）」）。
   *  于是锚点平移了、下面那个 ResizeObserver 却一声不响，原生视图就赖在原地不让开。
   *  presence.rectKey 由 lib 里的移动观察器驱动（实测 260ms 动画期间回调 20 次≈每帧一次），
   *  所以视图是跟着抽屉动画一起滑的，不是最后跳一下。 */
  useEffect(() => {
    if (!browser || !presence.onScreen) return;
    sendBounds();
  }, [browser, presence.onScreen, presence.rectKey, sendBounds]);

  // 父级重排信号（拖拽分隔条 / 切 mode）：ResizeObserver 有批处理延迟，这里额外强制跟手一帧。
  useEffect(() => {
    if (paneActive) requestAnimationFrame(sendBounds);
  }, [reflowSignal, paneActive, sendBounds]);

  // 地址栏显隐切换：同步重算原生视口矩形，避免等待 ResizeObserver 批处理。
  useLayoutEffect(() => {
    if (!paneActive) return undefined;
    sendBounds();
    const rafId = requestAnimationFrame(() => sendBounds());
    return () => cancelAnimationFrame(rafId);
  }, [addressBarHidden, paneActive, sendBounds]);

  const renderRemoteFrame = useCallback(() => {
    const canvas = canvasRef.current;
    const buf = frameBufferRef.current;
    const f = lastFrameRef.current;
    if (!canvas || !buf || !f.imgW || !f.imgH || buf.width !== f.imgW || buf.height !== f.imgH) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
    const pixelW = Math.max(1, Math.round(rect.width * dpr));
    const pixelH = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const content = containedFrameRect(rect.width, rect.height, f.imgW, f.imgH);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(pixelW / rect.width, 0, 0, pixelH / rect.height, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.drawImage(buf, content.x, content.y, content.width, content.height);
    f.content = content;
    f.boxW = rect.width;
    f.boxH = rect.height;
  }, []);

  const presentRemoteFrame = useCallback((source, rawFrameW, rawFrameH, rawCssW, rawCssH, windowId = "") => {
    const frameW = Math.round(Number(rawFrameW) || 0);
    const frameH = Math.round(Number(rawFrameH) || 0);
    if (!source || frameW < 1 || frameH < 1) return;
    let buf = frameBufferRef.current;
    if (!buf) {
      buf = document.createElement("canvas");
      frameBufferRef.current = buf;
    }
    if (buf.width !== frameW) buf.width = frameW;
    if (buf.height !== frameH) buf.height = frameH;
    const bctx = buf.getContext("2d");
    if (!bctx) return;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, frameW, frameH);
    bctx.drawImage(source, 0, 0, frameW, frameH);
    lastFrameRef.current = {
      cssW: Number(rawCssW) || frameW,
      cssH: Number(rawCssH) || frameH,
      imgW: frameW,
      imgH: frameH,
      content: null,
      boxW: 0,
      boxH: 0,
      windowId: String(windowId || ""),
    };
    renderRemoteFrame();
  }, [renderRemoteFrame]);

  const clearRemoteCanvas = useCallback(() => {
    lastFrameRef.current = { cssW: 0, cssH: 0, imgW: 0, imgH: 0, content: null, boxW: 0, boxH: 0, windowId: "" };
    if (frameBufferRef.current) {
      frameBufferRef.current.width = 0;
      frameBufferRef.current.height = 0;
    }
    const c = canvasRef.current;
    if (c) {
      try {
        const ctx = c.getContext("2d");
        if (ctx) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, c.width, c.height);
        }
      } catch (_e) {}
    }
  }, []);
  clearRemoteCanvasRef.current = clearRemoteCanvas;

  const remoteCanvasActive = isCross && !showingSharedChoice;

  // 远端画布随视口尺寸 / 分隔条拖拽 / DPR 变化重绘，静止页 resize 时也不会被 CSS 拉伸。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!remoteCanvasActive || !canvas) return undefined;
    renderRemoteFrame();
    const ro = new ResizeObserver(() => {
      renderRemoteFrame();
    });
    ro.observe(canvas);
    const onWinResize = () => renderRemoteFrame();
    window.addEventListener("resize", onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
    };
  }, [remoteCanvasActive, renderRemoteFrame]);

  useEffect(() => {
    if (remoteCanvasActive && paneActive) requestAnimationFrame(renderRemoteFrame);
  }, [reflowSignal, addressBarHidden, remoteCanvasActive, paneActive, renderRemoteFrame]);

  /** 跨机看画面：推流（frame.start/next/stop）+ canvas 绘制，并从帧结果同步标签条/接管态。
   *
   *  老做法是 `frame.grab` 定时轮询（180ms 一发、单发在途守卫）。真正的瓶颈不在那个间隔，而在
   *  **执行端抓帧**：本机没显示这个网页时 view 不被合成，`Page.captureScreenshot` 每帧要 ~1075ms
   *  （可见时 ~75ms），于是实际只有 ~0.9fps。现在执行端改用 `Page.startScreencast`：帧在合成那一刻
   *  就编码好排队（JPEG 体积还小 3.5 倍），这边 `frame.next` 长轮询把最新一张取走，取走即 ack，
   *  产帧速率自动跟着消费速率走（背压）。并发 2 条 next 让"下一帧"在"这一帧还在画"时就已上路。
   *
   *  老执行端不认 frame.* （中继白名单里没有）→ 自动回落到 frame.grab 轮询，跨版本不白屏。 */
  useEffect(() => {
    const stats = createRelayStats();
    relayStatsRef.current = stats;
    // 目标执行端离线时不空转轮询（server 会直接 400，徒增噪声）。
    if (!isCross || !paneActive || !crossDeviceId || crossOffline) return undefined;
    let stopped = false;
    let timer = null;
    let rttTimer = null;
    const requestKey = `${performance.timeOrigin}-${++relayTimingSequence}`;
    // A small, non-overlapping request measures the full relay round trip even on static pages
    // and legacy executors. Never confuse capture/long-poll waiting with network latency.
    const probeRtt = async () => {
      const timing = { requestKey };
      try {
        const result = cmdPayload(await relay("get_state", {}, timing));
        if (!stopped && result) {
          Object.assign(stats, timing);
          stats.rttAt = performance.now();
          // Independent control plane: a hung/unavailable compositor must not
          // prevent the viewer receiving DNS/TLS/crash/slow-navigation state.
          if (Array.isArray(result.tabs)) {
            const expectedWin = remoteFrameGateRef.current.expectedWindowId;
            setTabs(previous => mergeNavigationTabs(previous, result.tabs));
            if (!expectedWin || !result.activeId || result.activeId === expectedWin) {
              setActiveId(result.activeId || null);
            }
            setAgentActiveId(result.agentActiveId || null);
            applyPresentationMeta(result);
            const active = result.tabs.find(t => t.id === result.activeId);
            if (active && !olderNavigation(receivedNavigation.get(active.id), active.navigation)) {
              if (active.navigation) receivedNavigation.set(active.id, active.navigation);
              if (hasNavigationStatus(active.navigation)) {
                pageUnavailable = true; pixelEpoch++; video.reset();
                setRelayConnected(true);
                clearRemoteCanvas();
              }
            }
          }
        }
      } catch (_e) {}
      if (!stopped) rttTimer = setTimeout(probeRtt, 3000);
    };
    void probeRtt();
    /** 推流不可用（老执行端 / screencast 起不来）→ 回落轮询。 */
    let legacy = false;
    let codec = "jpeg";
    let requestKeyframe = true;
    let decoderFailures = 0;
    let jpegSecondPump = false;
    let pageUnavailable = false;
    const video = createRelayVideoDecoder((frame, packet, decodeMs) => {
      if (stopped || pageUnavailable || !canvasRef.current) return;
      const expectedWin = remoteFrameGateRef.current.expectedWindowId;
      if (expectedWin && packet.id && packet.id !== expectedWin) return;
      presentRemoteFrame(
        frame,
        frame.displayWidth || frame.codedWidth,
        frame.displayHeight || frame.codedHeight,
        packet.cssW,
        packet.cssH,
        packet.id || "",
      );
      stats.frames++;
      stats.decodeMs = decodeMs;
    });
    const receivedNavigation = new Map();
    let pixelEpoch = 0;
    /** 上一帧的 transportMs = 往返耗时 − 执行端自报的等待耗时（waitMs）。
     *  **必须扣掉 waitMs**：长轮询在页面静止时会在执行端一直等到 400ms 超时，不扣的话
     *  "页面没动"会被当成"网络慢"，画质白白掉档。执行端拿它自校准往返下限并升降档
     *  （见 browserView.js 的 overheadFrom / adaptFrameLadder）。 */
    let pendingTransport = -1;
    /** 画一帧 + 同步随帧回来的标签条/接管态。按窗口 ID 重置 seq，并拒绝切标签在途的旧窗口残帧。 */
    const applyResult = (r, seq) => {
      const activeRemoteTab = Array.isArray(r.tabs) ? r.tabs.find(t => t.id === r.id) : null;
      const frameGate = remoteFrameGateRef.current.evaluateFrame({
        windowId: r.id || "",
        sharedTabId: activeRemoteTab?.sharedTabId || "",
        seq,
        codec: r.codec || "jpeg",
        hasPixels: Boolean(r.base64),
      });
      if (frameGate.staleTarget) {
        if (Array.isArray(r.tabs)) setTabs(previous => mergeNavigationTabs(previous, r.tabs));
        return;
      }
      if (frameGate.windowChanged) {
        pixelEpoch++;
        video.reset();
        requestKeyframe = true;
        clearRemoteCanvas();
      }
      const incomingNavigation = r.navigation || activeRemoteTab?.navigation;
      if (r.id && olderNavigation(receivedNavigation.get(r.id), incomingNavigation)) return;
      if (r.id && incomingNavigation) receivedNavigation.set(r.id, incomingNavigation);
      pageUnavailable = !!r.pageUnavailable || !!r.empty;
      if (pageUnavailable) video.reset();
      if (r.pageUnavailable || r.empty) pixelEpoch++;
      const epoch = pixelEpoch;
      // 拿到任意一次成功回包 = 「前端 → 服务器 → 执行端 → 浏览器」整条链是通的，
      // 据此收起"正在连接"。不必等到有像素：远端没有活窗口时回的是 empty，
      // 那也是一个明确结论，该显示空态而不是继续转圈。
      setRelayConnected(true);
      setRelayError(r.captureError || "");
      // 远端该对话没有活窗口：主进程如实回报 empty（不再凭空造 about:blank 来截图）。
      // 清掉画布，避免停留在上一台设备的残帧上。
      setRemoteEmpty(!!r.empty);
      if (r.empty || r.pageUnavailable) clearRemoteCanvas();
      if (r.codec !== "vp9" && r.base64 && canvasRef.current && frameGate.accept) {
        const decodeStarted = performance.now();
        const frameWindowId = String(r.id || "");
        const img = new Image();
        img.onload = () => {
          // 解码是异步的：等到这里时可能已经切到其他窗口或有更新的帧画过了，别用旧帧盖掉新帧。
          if (stopped || epoch !== pixelEpoch) return;
          if (frameWindowId && remoteFrameGateRef.current.currentWindowId && frameWindowId !== remoteFrameGateRef.current.currentWindowId) return;
          if (seq < remoteFrameGateRef.current.drawnSeq) return;
          try {
            presentRemoteFrame(
              img,
              img.naturalWidth || img.width,
              img.naturalHeight || img.height,
              r.cssW,
              r.cssH,
              frameWindowId,
            );
            stats.frames += 1;
            stats.decodeMs = performance.now() - decodeStarted;
          } catch (_e) {}
        };
        img.src = `data:image/jpeg;base64,${r.base64}`;
      }
      if (typeof r.controlHolder === "string") setControlHolder(r.controlHolder);
      if (typeof r.followAgent === "boolean") setFollowAgentState(r.followAgent);
      applyPresentationMeta(r);
      if (Array.isArray(r.tabs)) {
        setTabs(previous => mergeNavigationTabs(previous, r.tabs));
        setActiveId(r.activeId || null);
        setAgentActiveId(r.agentActiveId || null);
      }
      if (r.base64 && r.codec === "vp9" && frameGate.accept) return video.decode(r);
    };

    // ── 回落路径：老执行端不认 frame.*，照旧 180ms 轮询 frame.grab ──
    const tickLegacy = async () => {
      if (stopped) return;
      if (!relayBusyRef.current) {
        relayBusyRef.current = true;
        try {
          const started = performance.now();
          const raw = await relay("frame.grab", { quality: 50 });
          if (stopped) return;
          const r = cmdPayload(raw);
          // 失败原因要留住。轮询是 5fps，但相同字符串的 setState 会被 React 自行短路，不会重渲。
          if (!r) setRelayError(raw && raw.error ? String(raw.error) : "");
          else {
            recordRelayFrame(stats, r, performance.now() - started);
            applyResult(r, 0);
          }
        } catch (_e) {} finally {
          relayBusyRef.current = false;
        }
      }
      if (!stopped) timer = setTimeout(tickLegacy, 180);
    };

    // ── 推流路径：两条 frame.next 并发长轮询，取到就画、取到就续 ──
    let pumpId = 0;
    const pump = async () => {
      const timingKey = `${requestKey}-frames-${++pumpId}`;
      while (!stopped && !legacy) {
        let raw;
        const tFetch = performance.now();
        const timing = { requestKey: timingKey };
        try {
          raw = await relay("frame.next", { timeout_ms: 400, viewer_id: requestKey, codec, after_seq: video.sequence, keyframe: requestKeyframe, ...(pendingTransport >= 0 ? { transport_ms: Math.round(pendingTransport) } : {}) }, timing);
        } catch (_e) {
          await new Promise((res) => setTimeout(res, 300));
          continue;
        }
        if (stopped) return;
        const elapsed = timing.rttMs ?? performance.now() - tFetch;
        const r = cmdPayload(raw);
        // 只有真带了帧的那一拍才有传输代价可言；空手而归的不报（它的耗时几乎全是长轮询等待）。
        pendingTransport = r && r.base64 ? Math.max(0, elapsed - (Number(r.waitMs) || 0) - (Number(r.codecPipelineMs) || 0)) : -1;
        if (!r) {
          // 中继本身失败（执行端掉线/非 2xx）：留住原因，缓一拍再试，别打成忙等。
          setRelayError(raw && raw.error ? String(raw.error) : "");
          await new Promise((res) => setTimeout(res, 300));
          continue;
        }
        recordRelayFrame(stats, r, elapsed);
        // unchanged：这 400ms 里页面压根没动（静止页不产生合成帧）。不是错误，接着等下一帧。
        if (codec === "vp9" && r.codec !== "vp9" && !r.empty) {
          codec = "jpeg"; video.reset();
          if (!jpegSecondPump) { jpegSecondPump = true; void pump(); }
        }
        try {
          await applyResult(r, Number(r.seq) || 0);
          if (r.base64 && r.codec === "vp9") { requestKeyframe = false; decoderFailures = 0; }
        } catch (_error) {
          video.reset(); requestKeyframe = true;
          if (++decoderFailures >= 2) {
            codec = "jpeg";
            stats.fallbackReason = "查看端 VP9 解码失败";
            if (!jpegSecondPump) { jpegSecondPump = true; void pump(); }
          }
        }
      }
    };

    void (async () => {
      const supported = await supportsRelayVp9();
      if (stopped) return;
      const raw = await relay("frame.start", { quality: 55, maxWidth: 1600, maxHeight: 1200,
        viewer_id: requestKey, codec: supported ? "vp9" : "jpeg" });
      const r = cmdPayload(raw);
      if (stopped) return;
      if (!r || !r.streaming) {
        // 老执行端：中继白名单里没有 frame.start，回的是 {ok:false,error:"relay: command not allowed"}。
        legacy = true;
        setRelayLegacy(true);
        tickLegacy();
        return;
      }
      setRelayLegacy(false);
      recordRelayFrame(stats, r, null);
      codec = r.codec === "vp9" ? "vp9" : "jpeg";
      applyResult(r, 0);
      void pump();
      // JPEG frames are independent. VP9 deltas must arrive and decode in order.
      if (codec === "jpeg") { jpegSecondPump = true; void pump(); }
    })();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (rttTimer) clearTimeout(rttTimer);
      video.reset();
      remoteFrameGateRef.current.reset();
      clearRemoteCanvas();
      // 退订：面板关掉/切走/换设备后执行端不该再为我们保持合成与编码。不等结果（fire-and-forget）。
      // 即便这条没送到，执行端的 idle 看门狗也会在 6s 后自行停流。
      if (!legacy) void relay("frame.stop", { viewer_id: requestKey });
    };
  }, [isCross, paneActive, crossDeviceId, crossOffline, relay, presentRemoteFrame, clearRemoteCanvas]);

  // 跨机：把 canvas 上的鼠标/滚轮/键盘映射成远端窗口 CSS 像素坐标，经 relay 转 CDP input。
  const canvasToPage = useCallback((e) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    return canvasPointToPage({ x: e.clientX, y: e.clientY }, canvas.getBoundingClientRect(), lastFrameRef.current);
  }, []);
  const onCanvasClick = useCallback(
    (e) => {
      if (!canDispatchRemoteCanvasInput({
        remoteDefaultPage,
        pendingFocus,
        activeId,
        frameWindowId: lastFrameRef.current.windowId,
        switching: remoteSwitching,
      })) return;
      const point = canvasToPage(e);
      if (!point) return;
      const { x, y } = point;
      relay("input.click", { windowId: activeId, x, y, clickCount: e.detail || 1, button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" });
    },
    [relay, canvasToPage, remoteDefaultPage, pendingFocus, activeId, remoteSwitching],
  );
  const onCanvasWheel = useCallback(
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (e.deltaY) stepZoom(e.deltaY < 0 ? 1 : -1);
        return;
      }
      if (!canDispatchRemoteCanvasInput({
        remoteDefaultPage,
        pendingFocus,
        activeId,
        frameWindowId: lastFrameRef.current.windowId,
        switching: remoteSwitching,
      })) return;
      const point = canvasToPage(e);
      if (!point) return;
      const { x, y } = point;
      relay("input.scroll", { windowId: activeId, x, y, dx: e.deltaX, dy: e.deltaY });
    },
    [relay, canvasToPage, remoteDefaultPage, pendingFocus, activeId, remoteSwitching, stepZoom],
  );
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!remoteCanvasActive || !canvas) return undefined;
    canvas.addEventListener("wheel", onCanvasWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onCanvasWheel);
  }, [remoteCanvasActive, onCanvasWheel]);
  const onCanvasKeyDown = useCallback(
    (e) => {
      e.preventDefault();
      if (!canDispatchRemoteCanvasInput({
        remoteDefaultPage,
        pendingFocus,
        activeId,
        frameWindowId: lastFrameRef.current.windowId,
        switching: remoteSwitching,
      })) return;
      if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        relay("input.type", { windowId: activeId, text: e.key });
      } else {
        relay("input.key", { windowId: activeId, type: "rawKeyDown", key: e.key, code: e.code, keyCode: e.keyCode });
        relay("input.key", { windowId: activeId, type: "keyUp", key: e.key, code: e.code, keyCode: e.keyCode });
      }
    },
    [relay, remoteDefaultPage, pendingFocus, activeId, remoteSwitching],
  );

  const openExternalUrlInOrdinaryTab = useCallback(
    (rawUrl, { requireHttp = false } = {}) => {
      const text = String(rawUrl || "").trim();
      if (!text) return;
      if (requireHttp && !isSafeHttpUrl(text)) return;
      setActiveInternalTabId(null);
      const targetUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)
        ? text
        : /^[^\s/]+\.[^\s/]+/.test(text)
          ? `https://${text}`
          : `https://www.bing.com/search?q=${encodeURIComponent(text)}`;
      if (localCanHostSharedTabs && !isSensitiveCallbackUrl(targetUrl)) {
        void openSharedTabHere(null, targetUrl);
        return;
      }
      void sendCmd("navigate", { url: targetUrl, new_tab: true, wait: false });
    },
    [localCanHostSharedTabs, openSharedTabHere, sendCmd],
  );

  const go = useCallback(
    (url) => {
      // Intercept local internal management routes before any shared-tab or
      // remote-relay navigation so local management pages never sync to peers.
      const internalTarget = parseInternalTabUrl(url);
      if (internalTarget) {
        openInternalTab({
          kind: internalTarget.kind,
          ...(internalTarget.kind === "settings" ? { subpage: internalTarget.subpage, ...(internalTarget.subpage === "data" ? { origin: internalTarget.origin } : {}) } : {}),
          ...(internalTarget.kind === "passwords" && !activeInternalTab && !isCross ? { targetWindowId: activeTab?.id || null } : {}),
        });
        return;
      }
      if (activeInternalTab) {
        openExternalUrlInOrdinaryTab(url);
        return;
      }
      if (showingSharedChoice && selectedSharedTab) {
        if (!isSensitiveCallbackUrl(url)) {
          const base = String(session?.server_base_url || "").replace(/\/+$/, "");
          const tok = String(session?.access_token || "").trim();
          if (base && tok) void fetch(`${base}/api/cobrowser/shared_tabs/navigate`, {
            method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
            body: JSON.stringify({ shared_tab_id: selectedSharedTab.shared_tab_id, generation: selectedSharedTab.generation,
              base_revision: selectedSharedTab.canonical_revision, url, source: "explicit", device_id: localDeviceId }),
          }).then(() => fetchSharedTabs()).catch(() => {});
        }
        return;
      }
      sendCmd("navigate", { url, wait: false });
      // Address-bar submit is an unambiguous explicit user navigation. Browser
      // redirects that follow it are observed only as local instance state and
      // do not issue another publication.
      if (activeTab?.sharedTabId && !isSensitiveCallbackUrl(url)) {
        const shared = sharedTabs.find((row) => row.shared_tab_id === activeTab.sharedTabId);
        const base = String(session?.server_base_url || "").replace(/\/+$/, "");
        const tok = String(session?.access_token || "").trim();
        if (shared && base && tok) void fetch(`${base}/api/cobrowser/shared_tabs/navigate`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ shared_tab_id: shared.shared_tab_id, generation: shared.generation,
            base_revision: shared.canonical_revision, url, source: "explicit", device_id: localDeviceId }),
        }).then(() => fetchSharedTabs()).catch(() => {});
      }
    },
    [openInternalTab, activeInternalTab, isCross, openExternalUrlInOrdinaryTab, showingSharedChoice, selectedSharedTab, sendCmd, activeTab, sharedTabs, session?.server_base_url, session?.access_token, localDeviceId, fetchSharedTabs],
  );

  /** 把某个标签页引用进对话。
   *
   *  **身份是 window_id，不是 URL。** 用户要引用的是「我这个标签页此刻这个 session 的状态」——
   *  含登录态、滚动位置、页面自己的 DOM。同一个 URL 换个 session 打开可以是完全不同的东西，
   *  所以 url/title 只是引用那一刻的**观测属性**（写进 source 供漂移检测与降级展示），
   *  真正的身份是那个稳定的 tab-object id。也正因如此不能复用 url_full：那个 kind 的语义是
   *  「去抓这个地址」（服务端无状态抓取，不带用户 cookie），拿不到登录墙后面的真实内容。
   *
   *  **恒为指针**（content_md 空）：页面是活的，塞一份正文快照进历史只会过期 + 每轮复读涨 token。
   *  agent 需要内容时按 refetch hint 走 local_browser_read(window_id=...)，读到的才是「我的 session」。 */
  const insertTabRef = useCallback(
    (tab) => {
      if (typeof onInsertRef !== "function" || !tab) return;
      const wid = String(tab.globalId || "").trim();
      if (!wid) return;
      const title = String(tab.title || "").trim() || String(tab.url || "").trim() || "浏览器标签页";
      onInsertRef({
        // key 用完整 window_id：同一个标签页重复引用只留一条 chip（register 按 key 去重）
        key: `browser_tab_full:${wid}`,
        kind: "browser_tab_full",
        title,
        mention_text: `@${truncateMentionTitle(title)}`,
        content_md: "", // 恒指针
        char_count: 0,
        captured_at: Math.floor(Date.now() / 1000),
        source: {
          window_id: wid, // ← 身份
          executor_id: String(tab.executorId || ""),
          url: String(tab.url || ""), // ← 以下均为引用那一刻的观测属性
          title,
        },
      });
    },
    [onInsertRef],
  );

  /** 内容级引用：把网页选中文字 + 多重锚点引用进对话（kind=browser_tab_selection）。
   *
   *  与 tab 级（browser_tab_full 恒指针、content_md 空）相反——**内容级必须带摘录 content_md**：
   *  选区易失（滚动/改版/重排就没了），当场把文本快照进历史，同时保留多重锚点让 agent 能
   *  refetch 回到现场（local_browser_read(window_id=...)，降级链 text_quote→selector→text_position→
   *  scroll_ratio→只跳 URL）。身份仍是 window_id，url/title 是引用那一刻的观测属性。 */
  const insertSelectionRef = useCallback(
    (payload) => {
      if (typeof onInsertRef !== "function" || !payload) return;
      const wid = String(payload.window_id || "").trim();
      const exact = String(payload.exact || "").trim();
      if (!wid || !exact) return;
      const a = payload.anchors && typeof payload.anchors === "object" ? payload.anchors : {};
      const capturedAt = Number(payload.captured_at) || Math.floor(Date.now() / 1000);
      const pageTitle = String(payload.title || "").trim();
      // 标题取选区文本首段（更贴近「引用了什么」），退化到页面标题。
      const snippet = exact.replace(/\s+/g, " ").trim();
      const title = snippet.length > 40 ? snippet.slice(0, 40) + "…" : snippet || pageTitle || "网页选区";
      onInsertRef({
        // key 带 captured_at：同一标签的多次选区各留一条 chip（内容级每次都是新摘录，不同于 tab 级恒定 key）
        key: `browser_tab_selection:${wid}:${capturedAt}`,
        kind: "browser_tab_selection",
        title,
        mention_text: `@${truncateMentionTitle(title)}`,
        content_md: exact, // ← 内容级必带摘录
        char_count: exact.length,
        captured_at: capturedAt,
        source: {
          window_id: wid, // ← 身份
          executor_id: String(payload.executor_id || ""),
          url: String(payload.url || ""), // ← 以下为引用那一刻的观测属性
          title: pageTitle,
          captured_at: capturedAt,
          text_quote: {
            exact,
            prefix: String(a.prefix || ""),
            suffix: String(a.suffix || ""),
          },
          selector: String(a.selector || ""),
          text_position:
            a.text_position && typeof a.text_position === "object"
              ? { start: Number(a.text_position.start) || 0, end: Number(a.text_position.end) || 0 }
              : null,
          scroll_ratio: Number(a.scroll_ratio) || 0,
        },
      });
    },
    [onInsertRef],
  );

  // 注：browser:selection-quote 已提升到 App 顶层（src/index.js）经 per-conversation composer 注册表直达，
  // 不再依赖 CobrowserPane 挂载，确保主窗切 Cocoder/CoWriter/其他对话时辅窗右键引用也不丢失且不重复插入。

  const answerDialog = useCallback(async (accept, promptText, requestId) => {
    const result = await sendCmd("dialog.handle", { accept, promptText, requestId });
    void refreshState();
    return result;
  }, [sendCmd, refreshState]);

  // ── 网页 → 外壳：window.flops.showDocument（请求在 Cocoder 打开本地路径）────────────────
  /** 挂起请求由主进程随 tabs 下发（pendingShowDocument：本机广播 / 远端轮询同一份）。这里是查看端的
   *  全部编排：读授权表 → 已授权站点自动执行、否则弹卡 → 在目标执行端 realpath/stat + 与该执行端的
   *  Cocoder 根做包含判定（showdoc.resolve）→ 交宿主打开 / 弹目录选择框 → showdoc.answer 回执给页面。
   *
   *  两个"执行端"要分清：请求挂在**标签页所在**的那台（targetDeviceId，回执发回它）；路径解析在
   *  **用户选定**的那台（页面给了 deviceId 就默认它，否则默认与标签页同一台；卡上可改）。 */
  const showDocReq = useMemo(() => {
    const isMainLocalTab = (x) => Boolean(x && x.pendingShowDocument && !auxPlacementForLocalId(x.id));
    const t =
      (activeTab && isMainLocalTab(activeTab) ? activeTab : tabs.find(isMainLocalTab)) || null;
    return t ? { tab: t, req: t.pendingShowDocument } : null;
  }, [tabs, activeTab, auxPlacementForLocalId]);
  const showDocHandledRef = useRef("");
  const showDocRootsRef = useRef(cocoderRoots);
  showDocRootsRef.current = cocoderRoots;
  const onShowDocumentRef = useRef(onShowDocument);
  onShowDocumentRef.current = onShowDocument;
  const showDocDevicesRef = useRef(devices);
  showDocDevicesRef.current = devices;
  const showDocTargetRef = useRef(targetDeviceId);
  showDocTargetRef.current = targetDeviceId;

  /** showdoc.* 两条命令的出口：与其它命令一样先走中继（本机远端一视同仁）；**本机**且中继没成时退回
   *  Electron 直连 IPC（browser.command → 同一个 execCommand）。中继会没成的现实原因：本机执行端 python_core
   *  的中继白名单还是旧版（没放行 showdoc.*），而这两条命令是查看端自己的编排，主进程本来就在本机，
   *  没理由被执行端版本卡住 —— 尤其 showdoc.answer 丢了会让请求永远挂着（见 showDocSettledIds）。 */
  const sendShowDocCmd = useCallback(
    async (dev, command, cmdArgs) => {
      let r = null;
      try {
        r = await relayTo(dev, command, cmdArgs);
      } catch (_e) {
        r = null;
      }
      if (r && r.ok !== false) return r;
      if (dev && dev === localDeviceId && browser && typeof browser.command === "function") {
        try {
          console.warn("[cobrowser] showdoc 中继未成，改走本机直连:", command, r && r.error);
        } catch (_e) {}
        try {
          const d = await browser.command(command, cmdArgs, conversationId);
          if (d && d.ok && d.result) return d.result;
          return d && d.result ? d.result : { ok: false, error: (d && d.error) || "ipc failed" };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      }
      return r;
    },
    [relayTo, localDeviceId, browser, conversationId],
  );

  /** 在执行端 dev 上解析路径。主路 showdoc.resolve（那台机器上 realpath + stat + 与其 Cocoder 根做
   *  realpath 后的包含判定，防符号链接逃逸）；那台不是 FlopsDesktop（中继不通）时退回 Cocoder 文件 API
   *  探存在性 + 字符串前缀判根——与引用 pill 同口径，只是没有 realpath，结果标 degraded。 */
  const resolveShowDocPath = useCallback(
    async (dev, p) => {
      const roots = (showDocRootsRef.current || []).filter((r) => r && r.deviceId === dev).map((r) => r.path);
      const r = await sendShowDocCmd(dev, "showdoc.resolve", { path: p, roots });
      if (r && r.ok !== false && typeof r.exists === "boolean") return r;
      let exists = false;
      let kind = null;
      try {
        await cocoderStatFile({ session, deviceId: dev, path: p });
        exists = true;
        kind = "file";
      } catch (e) {
        const m = String((e && e.message) || e || "");
        if (/not a file/i.test(m)) {
          exists = true;
          kind = "dir";
        }
      }
      const root = roots.find((rp) => isPathWithinRoot(p, rp)) || null;
      return { ok: true, exists, kind, realPath: p, matchedRoot: root ? { path: root, realPath: root } : null, openPath: root ? p : "", degraded: true };
    },
    [sendShowDocCmd, session],
  );

  /** 回执给页面（挂在标签页所在执行端上的那条请求）。先记"已答"，再发：发送失败也不能让重挂后的组件再执行一遍。 */
  const settleShowDoc = useCallback(
    async (tab, req, result) => {
      showDocSettledIds.add(req.requestId);
      let r = null;
      try {
        r = await sendShowDocCmd(showDocTargetRef.current, "showdoc.answer", { id: tab.id, requestId: req.requestId, ...result });
      } catch (_e) {
        r = null;
      }
      if (!r || r.ok === false) {
        try {
          console.warn("[cobrowser] showdoc.answer 未送达主进程，请求会挂到超时:", req.requestId, r && r.error);
        } catch (_e) {}
      }
      setShowDocCard((c) => (c && c.requestId === req.requestId ? null : c));
      await refreshState();
    },
    [sendShowDocCmd, refreshState],
  );

  /** 校验通过（或已授权）之后的执行：交宿主打开 / 弹目录选择框，拿到结果回执。 */
  const runShowDoc = useCallback(
    async (tab, req, dev, resolved, expose) => {
      const host = onShowDocumentRef.current;
      if (!resolved || !resolved.exists) return settleShowDoc(tab, req, { success: false, reason: "not-found", expose });
      if (resolved.kind !== "file" && resolved.kind !== "dir") {
        return settleShowDoc(tab, req, { success: false, reason: "unsupported-kind", expose });
      }
      if (typeof host !== "function") return settleShowDoc(tab, req, { success: false, reason: "unavailable", expose });
      const inRoots = !!resolved.matchedRoot;
      const p = (inRoots ? resolved.openPath : "") || resolved.realPath || req.path;
      let out;
      try {
        // 宿主负责「原子打开」：先按 Cocoder 自己的口径预检（stat / list），过了才切模式；不过就原地不动、
        // 把原因（not-found / not-accessible / executor-offline / open-failed / outside-roots）回上来。
        out = await host({
          deviceId: dev,
          path: p,
          realPath: resolved.realPath || "",
          kind: resolved.kind,
          selection: req.selection || null,
          origin: req.origin,
          inRoots,
          suggestDir: resolved.kind === "dir" ? p : pathDirname(p),
        });
      } catch (_e) {
        out = { success: false, reason: "error" };
      }
      return settleShowDoc(tab, req, {
        success: !!(out && out.success),
        reason: (out && out.reason) || "declined",
        expose,
        kind: (out && out.kind) || resolved.kind,
      });
    },
    [settleShowDoc],
  );

  useEffect(() => {
    if (!showDocReq) {
      showDocHandledRef.current = "";
      setShowDocCard(null);
      return;
    }
    const { tab, req } = showDocReq;
    if (showDocHandledRef.current === req.requestId) return;
    // 本进程已经答过（应答可能没送达，主进程还挂着）：别再执行一遍，等它超时放行
    if (showDocSettledIds.has(req.requestId)) return;
    showDocHandledRef.current = req.requestId;
    void (async () => {
      let grants = [];
      try {
        const g = await api?.getCobrowserWebApiGrants?.();
        grants = (g && g.grants) || [];
      } catch (_e) {}
      const granted = webApiGranted(grants, req.origin, "showDocument");
      // 页面声称的执行端只在"我认识它"时采纳；否则默认与标签页同一台。
      const known = new Set((showDocDevicesRef.current || []).map((d) => d.deviceId));
      const target = showDocTargetRef.current;
      const dev = req.deviceId && (known.has(req.deviceId) || req.deviceId === target) ? req.deviceId : target;
      if (granted) {
        const resolved = await resolveShowDocPath(dev, req.path);
        // 不弹卡，但仍挂一张 phase:"host" 的卡：让原生视图让位（定格图垫底），否则路径不在根内时
        // 宿主弹出的目录选择框（DOM）会被合成在上面的原生视图整个盖住。settle 时一并清掉。
        setShowDocCard({
          requestId: req.requestId,
          tabId: tab.id,
          origin: req.origin,
          path: req.path,
          deviceId: dev,
          deviceFromPage: !!req.deviceId,
          resolved,
          resolving: false,
          grant: "granted",
          phase: "host",
        });
        await runShowDoc(tab, req, dev, resolved, true);
        return;
      }
      setShowDocCard({
        requestId: req.requestId,
        tabId: tab.id,
        origin: req.origin,
        path: req.path,
        deviceId: dev,
        deviceFromPage: !!req.deviceId,
        resolved: null,
        resolving: true,
        grant: "once", // "once" | "showDocument" | "all-current"
        phase: "ask", // "ask"（卡在屏上）| "host"（交宿主执行中：卡收起、定格图仍垫着，给目录选择框让位）
      });
      const resolved = await resolveShowDocPath(dev, req.path);
      setShowDocCard((c) => (c && c.requestId === req.requestId && c.deviceId === dev ? { ...c, resolved, resolving: false } : c));
    })();
  }, [showDocReq, api, resolveShowDocPath, runShowDoc]);

  const onShowDocDeviceChange = useCallback(
    (dev) => {
      const c = showDocCard;
      if (!c || c.deviceId === dev) return;
      setShowDocCard({ ...c, deviceId: dev, resolved: null, resolving: true });
      void resolveShowDocPath(dev, c.path).then((resolved) =>
        setShowDocCard((cur) => (cur && cur.requestId === c.requestId && cur.deviceId === dev ? { ...cur, resolved, resolving: false } : cur)),
      );
    },
    [showDocCard, resolveShowDocPath],
  );
  const confirmShowDoc = useCallback(async () => {
    const c = showDocCard;
    if (!c || !showDocReq || c.phase !== "ask") return;
    const { tab, req } = showDocReq;
    if (c.grant === "showDocument" || c.grant === "all-current") {
      try {
        await api?.grantCobrowserWebApi?.({ origin: c.origin, ...webApiGrantSelection(c.grant) });
      } catch (_e) {}
    }
    setShowDocCard({ ...c, phase: "host" });
    const resolved = c.resolved || (await resolveShowDocPath(c.deviceId, c.path));
    await runShowDoc(tab, req, c.deviceId, resolved, c.grant !== "once");
  }, [showDocCard, showDocReq, api, resolveShowDocPath, runShowDoc]);
  const cancelShowDoc = useCallback(() => {
    const c = showDocCard;
    if (!c || !showDocReq || c.phase !== "ask") return;
    setShowDocCard(null);
    void settleShowDoc(showDocReq.tab, showDocReq.req, { success: false, reason: "declined", expose: false });
  }, [showDocCard, showDocReq, settleShowDoc]);
  const showDocCardVisible = !!showDocCard && showDocCard.phase === "ask" && !pendingDialog;
  useEscClaim(!!paneActive && showDocCardVisible);
  const cancelShowDocRef = useRef(cancelShowDoc);
  cancelShowDocRef.current = cancelShowDoc;
  useEffect(() => {
    if (!paneActive || !showDocCardVisible) return undefined;
    const onKey = (ev) => {
      if (ev.key !== "Escape" || ev.repeat) return;
      if (tabMenu) return;
      ev.preventDefault();
      cancelShowDocRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [paneActive, showDocCardVisible, tabMenu]);
  /** 卡上那行"这条路径怎么样"的判定文案。 */
  const showDocStatus = useMemo(() => {
    const c = showDocCard;
    if (!c) return "";
    if (c.resolving || !c.resolved) return "正在核对路径…";
    const r = c.resolved;
    if (!r.exists) return "该执行端上不存在这个路径";
    const what = r.kind === "dir" ? "文件夹" : r.kind === "file" ? "文件" : "不支持的类型";
    if (r.matchedRoot) return `${what} · 位于已打开的工作区「${r.matchedRoot.path}」内${r.degraded ? "（未做符号链接核对）" : ""}`;
    return `${what} · 不在已打开的工作区内——点「打开」后可以选择要添加为工作区根的目录`;
  }, [showDocCard]);

  /** extra：随 action 一起带给 navigate 的附加参数（目前只有 reload 的 ignore_cache＝强制刷新）。 */
  const navAction = useCallback(
    (action, extra = {}) => {
      if (activeInternalTab) {
        if (action === "reload") {
          if (activeInternalTab.kind === "passwords") return managementBridge?.passwordSurface?.({ action: "refresh" });
          setInternalRefreshNonce((n) => n + 1);
        }
        return;
      }
      if (showingSharedChoice) {
        if (action === "reload") void fetchSharedTabs();
        return;
      }
      if (action === "reload") {
        return dispatchCobrowserReload({
          browser,
          conversationId,
          localDeviceId,
          targetDeviceId,
          relay: sendCmd,
          hard: !!extra.ignore_cache,
        });
      }
      return sendCmd("navigate", { action, wait: false, ...extra });
    },
    [activeInternalTab, managementBridge, browser, conversationId, localDeviceId, targetDeviceId, sendCmd, showingSharedChoice, fetchSharedTabs],
  );

  const pressReload = useCallback((hard) => {
    clearTimeout(reloadFeedbackTimerRef.current);
    setReloadPressed(true);
    const done = () => {
      clearTimeout(reloadFeedbackTimerRef.current);
      reloadFeedbackTimerRef.current = setTimeout(() => setReloadPressed(false), 180);
    };
    Promise.resolve(navAction("reload", hard ? { ignore_cache: true } : {})).then(done, done);
  }, [navAction]);

  /** 切「视图跟随 agent」。乐观置位 —— 主进程广播（含落盘后的权威值）随后会回填。 */
  const onToggleFollow = useCallback(() => {
    const next = !followAgent;
    setFollowAgentState(next);
    void sendCmd("control.setFollow", { follow: next }).then((raw) => {
      const r = cmdPayload(raw);
      if (!r || r.ok === false) return;
      if (typeof r.followAgent === "boolean") setFollowAgentState(r.followAgent);
      if (Array.isArray(r.tabs)) {
        setTabs((previous) => mergeNavigationTabs(previous, r.tabs));
        setActiveId(r.activeId || null);
        setAgentActiveId(r.agentActiveId || null);
      }
      applyPresentationMeta(r);
    }).catch(() => {});
  }, [followAgent, sendCmd, applyPresentationMeta]);

  /** agent 此刻在**别的**标签上干活（跟随关掉时的常态）。用于把状态药丸说清楚。 */
  const agentElsewhere = !!agentActiveId && !!activeId && agentActiveId !== activeId;

  const [forwardOpenBusy, setForwardOpenBusy] = useState(false);
  const forwardedDevPage = useMemo(() => {
    if (!isCross || !activeTab?.url || !crossDeviceId) return null;
    try {
      const parsed = new URL(activeTab.url);
      if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) return null;
      const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
      return Number.isInteger(port) && port > 0 ? { parsed, port } : null;
    } catch (_e) { return null; }
  }, [isCross, activeTab?.url, crossDeviceId]);
  const openThroughForward = useCallback(async () => {
    if (!forwardedDevPage || forwardOpenBusy) return;
    const ports = typeof window !== 'undefined' ? window.flopsCore?.ports : null;
    if (!ports) { setCmdError('当前 Desktop 不支持端口转发'); return; }
    setForwardOpenBusy(true);
    try {
      // remoteList is the Core's already-authorized export view.  Match both
      // source device and port; never treat a remote localhost URL as local.
      const listed = await ports.remoteList();
      const match = listed?.ok && Array.isArray(listed.result) ? listed.result.find(row =>
        String(row?.device_id || '') === String(crossDeviceId) && Number(row?.port) === forwardedDevPage.port) : null;
      if (!match?.export) { setCmdError('源设备尚未显式导出这个端口，请先在 Cocoder「端口」中创建转发'); return; }
      const current = await ports.status();
      const existing = current?.ok && Array.isArray(current.result?.imports) ? current.result.imports.find(row =>
        String(row?.remote_device || '') === String(crossDeviceId) && Number(row?.remote_port) === forwardedDevPage.port) : null;
      const imported = existing ? { ok: true, result: existing } : await ports.importPort({ export: match.export });
      if (!imported?.ok) { setCmdError(imported?.message || '连接转发失败'); return; }
      const localPort = Number(imported.result?.local_port);
      if (!Number.isInteger(localPort) || localPort <= 0) { setCmdError('Core 未返回本机转发端口'); return; }
      const local = new URL(forwardedDevPage.parsed.toString());
      local.hostname = '127.0.0.1'; local.port = String(localPort);
      const opened = await browser.command('tab.new', { url: local.toString(), localFirst: true, localOnly: true }, conversationId);
      if (!opened?.ok) setCmdError(opened?.error || '无法在本机打开转发页面');
    } finally { setForwardOpenBusy(false); }
  }, [forwardedDevPage, forwardOpenBusy, crossDeviceId, browser, conversationId]);

  const lastActivity = activityLog[0] || null;
  const statusText = useMemo(() => {
    // 用户操作失败优先级最高：它是对刚才那一次点击的直接回应，压过 agent 的状态播报。
    if (cmdError) return cmdError;
    if (agentBusy || controlHolder === "agent") {
      const what = lastActivity ? `Agent 正在${lastActivity.label}` : "Agent 正在操作";
      // 不跟随时 agent 的动作在屏幕上毫无痕迹 —— 必须说清"它在另一个标签页"，
      // 否则用户只看到一个转圈的药丸而页面一动不动，会以为卡住了。
      return agentElsewhere ? `${what}（另一个标签页）…` : `${what}…`;
    }
    return "";
  }, [cmdError, controlHolder, agentBusy, lastActivity, agentElsewhere]);

  if (!browser) {
    return (
      <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser" aria-label="浏览器工作区">
        <div className="left-pane-placeholder__body">
          <p style={{ margin: "auto", color: "var(--color-text-muted)" }}>
            当前环境不支持内建浏览器（需在 FlopsDesktop 应用内运行）。
          </p>
        </div>
      </aside>
    );
  }

  const showAddressBar = !addressBarHidden || (mainVisibleSharedTabs.length === 0 && mainVisibleAllTabs.length === 0 && internalTabs.length === 0);

  return (
    <aside
      ref={paneContainerRef}
      className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser"
      data-addressbar-hidden={showAddressBar ? "false" : "true"}
      aria-label="浏览器工作区"
    >
      {/* 顶栏：模式切换器 + 标签条 + 最大化/收起 */}
      <div className="cowriter-doc-floating-bar cobrowser-bar" ref={cobrowserBarRef}>
        <div className="cowriter-doc-tabs" role="tablist" aria-label="浏览器标签页">
          <div className="cobrowser-tab-rail">
            {/* Controls must never be descendants of the clipped tab viewport. */}
            <div className="cobrowser-lead-controls">
              {!hideModeSwitcher ? (
                <LeftPaneLeadControls mode={layoutMode} onSelectMode={onSelectLayoutMode}
                  activeModes={activeLayoutModes} catalogMode="menu" switcher={leadSwitcher} />
              ) : null}
              {privacySwitcher}
            </div>
          <div
            className={`cowriter-doc-tabs-scroll${tabsOverflowing ? " cowriter-doc-tabs-scroll--overflowing" : ""}`}
            ref={tabsScrollRef}
          >
            <div
              className="cowriter-doc-tabs-track cobrowser-tabs-track"
              ref={tabsTrackRef}
              onDragOver={onTabsDragOver}
              onDragLeave={onTabsDragLeave}
              onDrop={onTabsDrop}
            >
              {/* 放置指示线：落点在两个标签之间的那条缝上。插回原位或拖离标签栏时不画。 */}
              {dropLeft != null ? <div className="cobrowser-tab-drop-line" style={{ left: dropLeft }} aria-hidden /> : null}
              {incomingMainTabStripDrop && dropLeft == null ? (
                <div
                  className="cobrowser-tab-drop-line"
                  data-testid="cobrowser-main-tab-strip-insert-line"
                  style={{ right: 0 }}
                  aria-hidden
                />
              ) : null}
              {/* v2 shared identities are one chip regardless of how many device
                  instances exist. They intentionally do not enter the v1
                  window-id list below during the migration. */}
              {[...mainVisibleSharedTabs.map((shared) => {
                const local = (shared.instances || []).find((row) => row?.device_id === localDeviceId);
                // The server owns the durable shared title; the live local
                // instance is fresher during its initial navigation/title
                // event, so use it as a presentation overlay rather than
                // creating a second legacy tab merely to show that title.
                const localTab = targetDeviceId === localDeviceId
                  ? tabs.find((tab) => tab?.sharedTabId === shared.shared_tab_id)
                  : null;
                const sharedLabel = localTab?.title || shared.title || shared.canonical_url || UNTITLED_LABEL;
                // Per-tab sound is a property of a live WebContents on this
                // Mac, not of the shared cloud identity. A peer may own and
                // play the same identity without making this machine audible.
                const localAudioTab = localTab;
                const sharedSelected = !activeInternalTab && !activePendingSharedClaim && tabIsSelected({ sharedSelectionId: effectiveSharedSelectionId, sharedTabId: shared.shared_tab_id });
                const markedLocallyClosed =
                  Number(locallyClosedSharedTabsRef.current.get(shared.shared_tab_id) || 0) === Number(shared.generation || 0);
                const effectiveSharedForSelection = markedLocallyClosed
                  ? { ...shared, instances: (shared.instances || []).filter((row) => row?.device_id !== localDeviceId) }
                  : shared;
                const authSelection = sharedTabSelection(effectiveSharedForSelection, localDeviceId, tabs);
                const authRemoteSelection = resolveRemoteSharedSelection(effectiveSharedForSelection, {
                  isCross,
                  crossDeviceId,
                  tabs,
                });
                const sharedNeedsRecovery = Boolean(
                  followPresenting ||
                  (isCross
                    ? authRemoteSelection?.kind === "remote-pending" ||
                      (authRemoteSelection?.kind === "remote-activate" && activeId !== authRemoteSelection.windowId)
                    : (authSelection.kind === "restore" && localCanHostSharedTabs) ||
                      (authSelection.kind === "activate" && activeId !== authSelection.windowId) ||
                      (authSelection.kind === "default" && Boolean(localTab) && activeId !== localTab.id)),
                );
                const activeLocalWindowId =
                  authSelection.kind === "activate"
                    ? authSelection.windowId
                    : authSelection.kind === "default"
                      ? localTab?.id || null
                      : null;
                const sharedIcon = localTab ? (
                  <CobrowserTabIcon local newtab={localTab.special === "newtab"} loading={localTab.loading}
                    urls={localTab.faviconUrls || []} pageUrl={localTab.url || shared.canonical_url}
                    scopeEpoch={localTab.iconScopeEpoch} windowId={localTab.id} docSeq={localTab.iconDocSeq} />
                ) : targetDeviceId === localDeviceId && (local || !(shared.instances || []).length) ? (
                  <CobrowserTabIcon local newtab={shared.canonical_url === "flops://newtab"} loading={false}
                    urls={[]} pageUrl={shared.canonical_url || ""} cacheOnly />
                ) : (
                  <Globe size={14} aria-hidden />
                );
                return (
                  <CobrowserTabItem
                    key={shared.presentationKey || shared.shared_tab_id}
                    tabId={shared.shared_tab_id}
                    className="browser-tab--shared"
                    label={sharedLabel}
                    active={sharedSelected}
                    dragging={dragTabId === `shared:${shared.shared_tab_id}`}
                    draggable={!usePointerTabDrag && !shared.optimistic}
                    icon={sharedIcon}
                    dictationMuted={Boolean(localAudioTab?.special !== "newtab" && localAudioTab?.dictationMuted)}
                    audible={Boolean(localAudioTab?.special !== "newtab" && localAudioTab?.audible)}
                    title={local ? "共享标签：本机有网页实体" : "共享标签：本机尚未打开"}
                    closeTitle="删除共享标签"
                    closeAriaLabel="删除共享标签"
                    onPointerDown={
                      usePointerTabDrag && !shared.optimistic
                        ? (e, clickSuppressor) => {
                            const id = `shared:${shared.shared_tab_id}`;
                            const liveLocal = targetDeviceId === localDeviceId
                              ? tabs.find((tab) => tab?.sharedTabId === shared.shared_tab_id) || null
                              : null;
                            const refDesc = onInsertRef && liveLocal
                              ? buildBrowserTabRefDescriptor(
                                  {
                                    ...liveLocal,
                                    title: liveLocal.title || shared.title || shared.canonical_url,
                                    url: liveLocal.url || shared.canonical_url,
                                  },
                                  targetDeviceId || localDeviceId,
                                )
                              : null;
                            startPointerBrowserTabDrag(e, clickSuppressor, id, refDesc, {
                              localId: liveLocal?.id || "",
                              ownerConversationId: liveLocal?.ownerConversationId || myGroupKey,
                              title: sharedLabel,
                              url: liveLocal?.url || shared.canonical_url || "",
                              eligible: Boolean(liveLocal?.id),
                              blockedReason: liveLocal?.id
                                ? ""
                                : "该共享标签目前在本机尚未打开存活页面，已阻止拖出以避免新建副本。",
                            });
                          }
                        : undefined
                    }
                    onDragStart={
                      usePointerTabDrag
                        ? undefined
                        : (e) => {
                            const id = `shared:${shared.shared_tab_id}`;
                            const liveLocal = targetDeviceId === localDeviceId
                              ? tabs.find((tab) => tab?.sharedTabId === shared.shared_tab_id) || null
                              : null;
                            const refDesc = onInsertRef && liveLocal
                              ? buildBrowserTabRefDescriptor(
                                  {
                                    ...liveLocal,
                                    title: liveLocal.title || shared.title || shared.canonical_url,
                                    url: liveLocal.url || shared.canonical_url,
                                  },
                                  targetDeviceId || localDeviceId,
                                )
                              : null;
                            startBrowserTabDrag(e, id, refDesc, {
                              localId: liveLocal?.id || "",
                              ownerConversationId: liveLocal?.ownerConversationId || myGroupKey,
                              title: sharedLabel,
                              url: liveLocal?.url || shared.canonical_url || "",
                              eligible: Boolean(liveLocal?.id),
                              blockedReason: liveLocal?.id
                                ? ""
                                : "该共享标签目前在本机尚未打开存活页面，已阻止拖出以避免新建副本。",
                            });
                          }
                    }
                    onDragEnd={usePointerTabDrag ? undefined : clearDrag}
                    canToggleActiveClick={!sharedNeedsRecovery}
                    onClick={() => selectSharedTab(shared)}
                    onActiveClick={() => {
                      toggleAddressBar();
                      if (!isCross && activeLocalWindowId && activeId === activeLocalWindowId) {
                        void restorePresentationRef.current?.("tab-reclick");
                      }
                    }}
                    onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setTabMenu({ shared, placement: { top: r.bottom + 2, left: r.left } }); }}
                    onClose={() => void deleteSharedTabs([shared], { presentProgress: false })}
                  />
                );
              }),
              /* **tab 就是 tab**：这个对话的全部标签页排成一行，都是同一种东西、彼此平级。
                  没有「本地浏览器的标签」和「远程浏览器的标签」两个物种之分 —— 系统本身也不区分
                  远程/本地，只区分「恰好落在同一个执行端上，于是能走近路直连」这一条通路差异。
                  所以这里没有分行、没有设备徽标、没有二等公民样式，点哪个就打开哪个。

                  平级不等于长得一模一样。两个正交的视觉通道各表达一件事，互不侵占：
                    · 本机显示网站 favicon 和主文档加载环；默认页/无图标回退地球仪。
                      远端暂保留显示器图标，不把缺失的实时状态猜成加载完成。
                    · **虚线 + 降透明 = 还没加载**。＝我们确知它此刻没有活 session（只有当前正在
                      驱动的那台执行端能给出这个事实），点一下按原 URL 加载回来，与浏览器丢弃
                      休眠标签后重新加载同理。 */
              ...mainVisibleAllTabs.map((t, tabIndex) => {
                // ⌘⇧ 按住时的快捷键角标（⌘⇧+N 直达）。cobrowser 排在工作区扁平列表最后，
                // 基数由宿主给，这里只按本地顺序续号 —— 与 ⌘⇧←→ 走的步数天然一致。
                // **选中不要求 live**：回落目标可能是影子标签（记录在、实体还没建出来），
                // 关标签时 UI 会立刻把选中态乐观切过去，而它的实体要等执行端恢复完才回来。
                // 要求 live 的话，那段时间里这一格照样不高亮 —— 正是要消除的"无选中"空缺。
                // 虚线（未加载）与选中是两个正交的视觉通道，本来就该能同时出现。
                const selected = !activeInternalTab && (t.awaitingSharedClaim
                  ? t.isCurrentDevice && t.localId === activeId
                  : tabIsSelected({ sharedSelectionId: effectiveSharedSelectionId, localId: t.localId, activeId, currentDevice: t.isCurrentDevice }));
                // 「本地快通路」按**本机**判，不是按当前查看的执行端判：能走近路的定义就是
                // 「这个窗口长在我这台机器的主进程里」。
                const nearby = t.special === "newtab" || (!!localDeviceId && t.executorId === localDeviceId);
                // 活/死只有当前驱动的那台执行端回报得了；别处的标签无从判断，一律不画成未加载。
                const sleeping = t.isCurrentDevice && !t.live;
                // **agent 的工作标签**（而且不是你正在看的那一个）。不跟随时 agent 的动作全在
                // 屏幕之外，标签条上这颗小点是它唯一的痕迹 —— 点这个标签就能过去看。
                const agentHere = t.isCurrentDevice && t.live && t.localId === agentActiveId && !selected;
                // 正在播关闭动画的那一格：收窄 + 渐隐，动画结束才真正从列表里消失（见 closingTabs）。
                const closing = closingTabs.get(t.globalId) || null;
                // 刚由本人点＋建出来的那一格：从收拢态展开（见 openingTabs；值 = 目标宽度）。
                // 关闭优先于打开——同一格不可能同时开合，真撞上了以"正在离开"为准。
                const opening = closing ? 0 : openingTabs.get(t.globalId) || 0;
                const extraCls = [
                  sleeping ? "browser-tab--sleeping" : "",
                  agentHere ? "browser-tab--agent-active" : "",
                  closing ? "browser-tab--closing" : "",
                  opening ? "browser-tab--opening" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                const where = nearby ? "" : `运行在「${deviceNameOf(t.executorId)}」上（画面经中继）`;
                const state = t.special === "newtab" && !localCanHostBrowser ? "本机浏览器执行端不可用" : sleeping ? "未加载，点击加载" : agentHere ? "Agent 正在用这个标签页，点一下过去看" : "";
                return (
                  <CobrowserTabItem
                    key={t.key}
                    tabId={t.globalId}
                    className={extraCls}
                    label={t.title || UNTITLED_LABEL}
                    active={selected}
                    dragging={dragTabId === t.globalId}
                    // 开合动画的宽度端点（都由 JS 现量：CSS 插值不了 auto，也算不出 flex 的分配结果）。
                    // 关：起点 = 点叉那刻的实际宽度，收到 0；开：终点 = 现存标签的宽度，从 0 长过去。
                    style={
                      closing
                        ? { "--cobrowser-tab-closing-w": `${closing.w}px` }
                        : opening
                          ? { "--cobrowser-tab-opening-w": `${opening}px` }
                          : undefined
                    }
                    draggable={!usePointerTabDrag}
                    iconProps={{
                      local: nearby && targetDeviceId === localDeviceId,
                      newtab: t.special === "newtab",
                      loading: nearby && targetDeviceId === localDeviceId ? t.loading : false,
                      urls: nearby && targetDeviceId === localDeviceId && t.live ? t.faviconUrls : [],
                      pageUrl: t.url,
                      cacheOnly: nearby && targetDeviceId === localDeviceId && !t.live,
                      scopeEpoch: t.iconScopeEpoch,
                      windowId: nearby && targetDeviceId === localDeviceId && t.live ? t.localId : "",
                      docSeq: t.iconDocSeq,
                    }}
                    agentHere={agentHere}
                    dictationMuted={Boolean(nearby && t.special !== "newtab" && t.dictationMuted)}
                    audible={Boolean(nearby && t.special !== "newtab" && t.audible)}
                    title={[state, where, t.url || t.title || ""].filter(Boolean).join("\n")}
                    closeTitle="关闭标签页"
                    closeAriaLabel="关闭标签页"
                    onPointerDown={
                      usePointerTabDrag
                        ? (e, clickSuppressor) => {
                            const refDesc = onInsertRef
                              ? buildBrowserTabRefDescriptor(t, targetDeviceId || localDeviceId)
                              : null;
                            startPointerBrowserTabDrag(e, clickSuppressor, t.globalId, refDesc, {
                              localId: nearby && t.live ? t.localId : "",
                              ownerConversationId: t.ownerConversationId || myGroupKey,
                              title: t.title || t.url || "",
                              url: t.url || "",
                              eligible: Boolean(nearby && t.live && t.localId && t.special !== "newtab"),
                              blockedReason: t.special === "newtab"
                                ? "空白默认新标签页没有需要保留的网页状态，请先打开目标网址后再拖出。"
                                : !nearby
                                  ? "该标签运行在远端设备，暂不支持本机 WebContentsView 无损拖出。"
                                  : !t.live
                                    ? "该标签处于未加载/休眠态，请先点击恢复后再拖入辅助窗口。"
                                    : "",
                            });
                          }
                        : undefined
                    }
                    onDragStart={
                      usePointerTabDrag
                        ? undefined
                        : (e) => {
                            const refDesc = onInsertRef
                              ? buildBrowserTabRefDescriptor(t, targetDeviceId || localDeviceId)
                              : null;
                            startBrowserTabDrag(e, t.globalId, refDesc, {
                              localId: nearby && t.live ? t.localId : "",
                              ownerConversationId: t.ownerConversationId || myGroupKey,
                              title: t.title || t.url || "",
                              url: t.url || "",
                              eligible: Boolean(nearby && t.live && t.localId && t.special !== "newtab"),
                              blockedReason: t.special === "newtab"
                                ? "空白默认新标签页没有需要保留的网页状态，请先打开目标网址后再拖出。"
                                : !nearby
                                  ? "该标签运行在远端设备，暂不支持本机 WebContentsView 无损拖出。"
                                  : !t.live
                                    ? "该标签处于未加载/休眠态，请先点击恢复后再拖入辅助窗口。"
                                    : "",
                            });
                          }
                    }
                    onDragEnd={usePointerTabDrag ? undefined : clearDrag}
                    canToggleActiveClick={!sleeping && !followPresenting}
                    onClick={() => onTabClick(t)}
                    onActiveClick={toggleAddressBar}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      setTabMenu({ tab: t, placement: { top: r.bottom + 2, left: r.left } });
                    }}
                    onClose={() => void onTabClose(t)}
                  />
                );
              })].sort((a, b) => (railOrder.get(String(a.key)) ?? Number.MAX_SAFE_INTEGER) - (railOrder.get(String(b.key)) ?? Number.MAX_SAFE_INTEGER))}
              {internalTabs.map((item) => {
                const isSelected = activeInternalTabId === item.id;
                const Icon = item.kind === "passwords"
                  ? KeyRound
                  : item.subpage === "history"
                    ? History
                    : item.subpage === "data"
                      ? Database
                      : item.subpage === "permissions"
                        ? ShieldCheck
                        : Settings;
                return (
                  <div
                    key={item.id}
                    className={`browser-tab browser-tab--internal${isSelected ? " is-active" : ""}`}
                    data-cobrowser-tab={item.id}
                    role="tab"
                    tabIndex={0}
                    aria-selected={isSelected}
                    onClick={(e) => {
                      if (isSelected) {
                        if (shouldToggleAddressBarOnTabClick({ isActive: true, event: e })) {
                          toggleAddressBar();
                        }
                        return;
                      }
                      if (e && typeof e.button === "number" && e.button !== 0) return;
                      setActiveInternalTabId(item.id);
                    }}
                    onKeyDown={(e) => {
                      if (!isTabActivationKey(e)) return;
                      e.preventDefault();
                      if (isSelected) {
                        toggleAddressBar();
                        return;
                      }
                      setActiveInternalTabId(item.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      setTabMenu({ internal: item, placement: { top: r.bottom + 2, left: r.left } });
                    }}
                    title={`${item.title}（仅此设备）\n${item.url}`}
                  >
                    <span className="cobrowser-tab-site-icon" aria-hidden="true"><Icon size={13} /></span>
                    <span className="browser-tab-label">{item.title}</span>
                    <button
                      type="button"
                      className="browser-tab-close"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeInternalTabById(item.id);
                      }}
                      title={`关闭 ${item.title}`}
                      aria-label={`关闭 ${item.title}`}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
              <button
                type="button"
                className="browser-tab-new"
                onClick={() => void openSharedTabHere()}
                title="新建标签页"
                aria-label="新建标签页"
              >
                <Plus size={15} />
              </button>
          </div>
        </div>
        <div className="cowriter-doc-close-slot cobrowser-actions">
          <MinimizeWorkspaceButton onClick={onMinimizePane} />
        </div>
      </div>

      {/* 地址栏 + 接管状态（与独立辅助窗口共用 CobrowserAddressBar 单源组件） */}
      {showAddressBar ? (
      <CobrowserAddressBar
        canGoBack={Boolean(navState.canGoBack)}
        canGoForward={Boolean(navState.canGoForward)}
        canStop={Boolean(!activeInternalTab && (activeTab?.navigation?.loading || activeTab?.loading))}
        reloadPressed={reloadPressed}
        reloadTitle={RELOAD_HINT}
        onBack={() => navAction("back")}
        onForward={() => navAction("forward")}
        onReload={(hard) => pressReload(hard)}
        onStop={() => navAction("stop")}
        address={address}
        placeholder="输入网址或搜索内容"
        onAddressChange={(val) => addressInput.edit(val)}
        onAddressFocus={(e) => {
          addressInput.edit(address);
          e.target.select();
        }}
        onAddressBlur={addressInput.blur}
        onAddressSubmit={() => go(addressInput.submit())}
        addressSuffix={
          <CobrowserBookmarkStarButton
            buttonRef={bookmarkBtnRef}
            bookmarked={bookmarked}
            disabled={!!activeInternalTab || !activeTab?.url || activeTab.url === "flops://newtab"}
            title={activeInternalTab ? "内部管理页不能收藏" : activeTab?.url === "flops://newtab" ? "默认页不能收藏" : bookmarked ? "编辑收藏" : "添加收藏"}
            onClick={() => void onBookmarkClick()}
          />
        }
        trailingControls={
          <CobrowserAddressTrailingControls
            leadingSlot={
              <>
                {forwardedDevPage ? (
                  <button
                    type="button"
                    className="cobrowser-control-btn"
                    disabled={forwardOpenBusy}
                    onClick={() => void openThroughForward()}
                    title="仅在点击后按源设备与已授权导出匹配并建立连接"
                  >
                    <Cable size={13} />
                    <span>{forwardOpenBusy ? "正在连接…" : "通过转发打开"}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`cobrowser-control-btn ${followAgent ? "cobrowser-control-btn--follow-on" : "cobrowser-control-btn--follow-off"}`}
                  onClick={onToggleFollow}
                  aria-pressed={followAgent}
                  title={
                    followAgent
                      ? "正在跟随 Agent：它打开、切换、读取哪个标签页，这一列就跟着切过去。\n点一下改为静默浏览：你看你的，它在后台标签页里做它的。"
                      : "静默浏览中：你浏览自己的页面，Agent 在后台标签页里做它的事（它新开的标签不会打断你，只在标签条上点一个小点）。\n点一下改为跟随它。"
                  }
                >
                  {followAgent ? (
                    <LocateFixed size={13} strokeWidth={2} aria-hidden />
                  ) : (
                    <LocateOff size={13} strokeWidth={2} aria-hidden />
                  )}
                  <span>{followAgent ? "正在跟随 Agent" : "静默浏览中"}</span>
                </button>
              </>
            }
            portForwardVisible={paneActive}
            showProxy={!isCross && proxyState.buttonEnabled}
            proxyBtnRef={proxyBtnRef}
            proxyModeLabel={proxyModeLabel}
            proxyOn={proxyOn}
            onProxyClick={() => void onProxyClick()}
            passwordsActive={activeInternalTab?.kind === "passwords"}
            passwordsTitle={isCross && !activeInternalTab ? "请在页面所在设备打开密码与通行密钥库" : "密码与通行密钥管理"}
            passwordsDisabled={(isCross && !activeInternalTab) || !managementBridge}
            onPasswordsClick={() => openInternalTab({ kind: "passwords", ...(!activeInternalTab && !isCross ? { targetWindowId: activeTab?.id || null } : {}) })}
            bookmarkListBtnRef={bookmarkListBtnRef}
            onBookmarkListClick={() => void onBookmarkListClick()}
            moreBtnRef={moreBtnRef}
            moreExpanded={!!moreMenu}
            onMoreClick={() => void onMoreClick()}
          />
        }
      />
      ) : null}

      {/* 视口：同机 = 原生 WebContentsView 覆盖锚点；跨机 = server 中继帧渲染到 canvas + 输入回传 */}
      {!activeInternalTab && (!isCross || !crossOffline) && <CobrowserNavigationNotice navigation={activeTab?.navigation} onStop={() => navAction('stop')} />}
      {!activeInternalTab && isCross && !crossOffline && activeTab?.pendingDialog?.via === 'cdp' &&
        <div className="cobrowser-navigation-notice" role="status">执行设备上有原生网页对话框，请在执行设备上处理；这里不会重复弹出确认卡。</div>}
      {!activeInternalTab && !isCross && webauthnWaiting?.active && (!webauthnWaiting.windowId || webauthnWaiting.windowId === activeTab?.id) &&
        <div className="cobrowser-navigation-notice" role="status">{webauthnWaiting.message || `正在等待本机本人确认通行密钥（${webauthnWaiting.relyingPartyId || ''}）…`} 请在可信本机确认窗口中操作，AI 与远端无法代批。</div>}
      <div className="cobrowser-viewport-wrap" ref={viewportWrapRef}>
        {!activeInternalTab && (!isCross || !crossOffline) && <CobrowserNavigationStatus navigation={activeTab?.navigation}
          device={isCross ? crossDeviceName : '本机'} onRetry={() => navAction('reload')}
          onStop={() => navAction('stop')} onBack={() => navAction('back')} canGoBack={activeTab?.canGoBack} />}
        {/* 页内 JS 对话框的应答入口 —— **本机、跨机一律渲染**。
            页面的 alert/confirm/prompt 已在注入层被全部收编（不再有原生框这条分叉），所以无论
            触发者是人还是 agent、浏览器在本机还是别的设备，这里都是唯一的应答入口。
            此刻页面正阻塞在同步 XHR 上等这个决定，上面那个 effect 已经把原生视图挪开让位。
            z-index 要压过中继画布与各类空态覆盖层；alert 没有「取消」语义，只给一个确定。 */}
        {stillReason && viewportStill ? (
          // 视口定格图，顶住背景让原生视图挪开。弹窗场景下页面**真的**静止（JS 线程冻着），
          // 静态图与实时画面没有视觉区别；浮层场景下页面仍在跑，这一两秒是静止的（已知取舍）。
          <img className="cobrowser-viewport-still" src={viewportStill} alt="" draggable={false} />
        ) : null}
        {stillReason && viewportStill === null ? (
          <div role="status" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", pointerEvents: "none", color: "var(--text-secondary)" }}>
            关闭浮层后恢复网页显示
          </div>
        ) : null}
        {pendingDialog && <CobrowserDialog key={dialogKey} dialog={pendingDialog} onAnswer={answerDialog}
          active={!!paneActive} blocked={!!tabMenu} />}
        {/* 网页 showDocument 请求的确认卡（未永久授权的站点）。与 JS 弹窗同一张皮：
            来源 / 路径 / 核对结果 / 执行端下拉（页面没说在哪台就默认与标签页同一台，可改）/ 授权档位。 */}
        <ExternalReferenceCard browser={browser} conversationId={conversationId} windowId={activeTab?.id}
          active={!!paneActive && !isCross} blocked={!!pendingDialog || !!showDocCard}
          onInsert={onInsertExternalReference} onBusy={setExternalRefBusy} />
        {/* 网页 waitForTask 确认卡：每次都要确认，绑定此刻呈现该标签页的对话与来源。 */}
        <ExternalWaitCard browser={browser} conversationId={conversationId} windowId={activeTab?.id}
          active={!!paneActive && !isCross} blocked={!!pendingDialog || !!showDocCard || externalRefBusy}
          onBusy={setExternalWaitBusy} />
        {showDocCardVisible ? (
          <div className="cobrowser-jsdialog" role="alertdialog" aria-modal="true">
            <div className="cobrowser-jsdialog-card cobrowser-showdoc-card" tabIndex={-1}>
              <div className="cobrowser-jsdialog-title">网页请求在 Cocoder 中打开本地路径</div>
              <p className="cobrowser-jsdialog-msg cobrowser-showdoc-path" title={showDocCard.path}>
                {showDocCard.path}
              </p>
              <p className="cobrowser-showdoc-status">{showDocStatus}</p>
              <label className="cobrowser-showdoc-row">
                <span>执行端</span>
                <select value={showDocCard.deviceId} onChange={(e) => onShowDocDeviceChange(e.target.value)}>
                  {showDocCard.deviceId && !devices.some((d) => d.deviceId === showDocCard.deviceId) ? (
                    <option value={showDocCard.deviceId}>{showDocCard.deviceId}</option>
                  ) : null}
                  {devices.map((d) => (
                    <option key={d.deviceId} value={d.deviceId} disabled={!d.online}>
                      {d.name}
                      {d.online ? "" : "（离线）"}
                    </option>
                  ))}
                </select>
              </label>
              <label className="cobrowser-showdoc-row">
                <span>授权</span>
                <select
                  value={showDocCard.grant}
                  onChange={(e) => {
                    const v = e.target.value;
                    setShowDocCard((c) => (c ? { ...c, grant: v } : c));
                  }}
                >
                  <option value="once">仅本次</option>
                  <option value="showDocument">永远允许此站点打开本地路径</option>
                  <option value="all-current">永远允许当前全部操作（打开路径、插入引用；不含未来新增）</option>
                </select>
              </label>
              <div className="cobrowser-jsdialog-actions">
                <button type="button" className="cobrowser-jsdialog-btn" onClick={cancelShowDoc}>
                  取消
                </button>
                <button
                  type="button"
                  className="cobrowser-jsdialog-btn cobrowser-jsdialog-btn--primary"
                  onClick={() => void confirmShowDoc()}
                  disabled={
                    showDocCard.resolving ||
                    !showDocCard.resolved ||
                    !showDocCard.resolved.exists ||
                    (showDocCard.resolved.kind !== "file" && showDocCard.resolved.kind !== "dir")
                  }
                >
                  打开
                </button>
              </div>
              <p className="cobrowser-jsdialog-hint">
                来自 {showDocCard.origin} 的请求
                {showDocCard.deviceFromPage ? "（页面指定了执行端）" : ""}
                。永久授权可在浏览器设置的「安全」页撤销。
              </p>
            </div>
          </div>
        ) : null}
        {activeInternalTab ? (
          activeInternalTab.kind === "settings" ? (
            <CobrowserSettingsModal
              variant="tab"
              activeSubpage={activeInternalTab.subpage || ""}
              onSubpageChange={(nextSubpage) => openInternalTab({
                kind: "settings",
                subpage: nextSubpage,
                ...(nextSubpage === "data" ? { origin: "" } : {}),
              })}
              managementBridge={managementBridge}
              currentOrigin={activeInternalTab.origin || ""}
              refreshNonce={internalRefreshNonce}
              onOpenUrl={(url) => openExternalUrlInOrdinaryTab(url, { requireHttp: true })}
              onOpenTab={(spec) => openInternalTab(spec)}
            />
          ) : (
            <div className="cobrowser-remote-empty cobrowser-internal-password-surface" data-native-viewport-surface="password-tab" role="status">
              <KeyRound size={22} strokeWidth={1.5} aria-hidden />
              <p>本机浏览器密码管理</p>
              <p className="cobrowser-remote-empty-hint">
                {managementBridge ? "关闭当前浮层后恢复密码管理视图（仅此设备，不会同步到其它设备）。" : "当前环境不支持本机密码管理。"}
              </p>
            </div>
          )
        ) : sharedChoice && !(sharedChoice.instances || []).some((row) => row?.device_id === localDeviceId) ? (() => {
          const remoteInstance = (sharedChoice.instances || []).find((row) => row?.device_id && row.device_id !== localDeviceId) || null;
          return (
            <div className={`cobrowser-shared-choice${sharedPreview ? " cobrowser-shared-choice--with-preview" : ""}`} role="region" aria-label="共享标签设备选择">
              {sharedPreview ? (
                <div className="cobrowser-shared-choice__backdrop">
                  <img className="cobrowser-shared-choice__preview" src={sharedPreview} alt="远端网页模糊预览" />
                  <div className="cobrowser-shared-choice__scrim" aria-hidden />
                </div>
              ) : null}
              <div className="cobrowser-shared-choice__content">
                <p>此共享标签尚未在本机打开</p>
                <p className="cobrowser-remote-empty-hint">{(sharedChoice.instances || []).length
                  ? `网页实体位于：${(sharedChoice.instances || []).map((row) => deviceNameOf(row.device_id)).join("、")}。登录态、滚动位置和表单数据始终保留在各自设备。`
                  : "目前没有任何设备网页实体。"}</p>
                <div className="cobrowser-shared-choice__actions">
                  <button type="button" onClick={() => void openSharedTabHere(sharedChoice)} disabled={!localCanHostBrowser}>本机打开</button>
                  {remoteInstance ? <button type="button" onClick={() => {
                    // Explicit user choice is the only path that switches remote
                    // viewing; it never changes Agent executor routing.
                    setViewTargetOverride(remoteInstance.device_id);
                    setSharedChoice(null);
                  }}>远程查看</button> : null}
                </div>
              </div>
            </div>
          );
        })() : isCross ? (
          <>
            {!remoteDefaultPage && <CobrowserRelayStats
              key={`${conversationId}:${crossDeviceId}:${paneActive}:${crossOffline}`}
              statsRef={relayStatsRef}
              deviceName={crossDeviceName}
              offline={crossOffline}
              active={paneActive}
              connected={relayConnected}
              legacy={relayLegacy}
              error={relayError}
            />}
            <canvas
              ref={canvasRef}
              className="cobrowser-remote-canvas"
              style={remoteDefaultPage || hasNavigationStatus(activeTab?.navigation) ? { visibility: "hidden" } : undefined}
              tabIndex={remoteDefaultPage || hasNavigationStatus(activeTab?.navigation) ? -1 : 0}
              onMouseDown={onCanvasClick}
              onContextMenu={(e) => e.preventDefault()}
              onKeyDown={onCanvasKeyDown}
            />
            {/* 没有活窗口：如实说明，而不是干瞪一块空画布。
                （旧行为更糟：抓帧会凭空新建一个 about:blank 再截图。）
                文案不提机器名 —— 对用户而言"没有标签页"就是没有标签页，在哪台机器上没有区别。 */}
            {/* 画布上的三种覆盖态，**互斥且按确定性排序**：离线（确知连不上）> 连接中（还不知道）
                > 没有标签页（确知连上了且远端为空）。此前只有最后一种，于是前两种情况下用户面对的
                是一块纯黑画布 —— 分不清"正在建立连接"还是"永远连不上"。 */}
            {remoteDefaultPage ? (
              <div className="cobrowser-remote-empty">
                <p>{localCanHostBrowser ? "正在打开本机默认页…" : "默认页需要本机浏览器执行端，请启动本机执行端。"}</p>
              </div>
            ) : crossOffline ? (
              <div className="cobrowser-remote-empty">
                <MonitorOff size={22} strokeWidth={1.5} aria-hidden />
                <p>「{crossDeviceName}」当前离线</p>
                <p className="cobrowser-remote-empty-hint">
                  这个标签页在那台机器上，画面无法中继过来。等它重新上线即可查看；或点「＋」在本机新建一个。
                </p>
              </div>
            ) : hasNavigationStatus(activeTab?.navigation) ? null : relayError && relayConnected ? (
              <div className="cobrowser-remote-empty" role="status"><p>网站状态可达，但画面暂时不可用</p>
                <p className="cobrowser-remote-empty-hint">投屏暂时无法提供画面，正在重试。这不等于网站加载失败。</p></div>
            ) : remoteSwitchError ? (
              <div className="cobrowser-remote-empty" role="status">
                <MonitorOff size={22} strokeWidth={1.5} aria-hidden />
                <p>远程标签页切换失败</p>
                <p className="cobrowser-remote-empty-hint">{remoteSwitchError}</p>
                {selectedSharedTab ? (
                  <div className="cobrowser-shared-choice__actions">
                    <button type="button" onClick={() => selectSharedTab(selectedSharedTab)}>重试切换</button>
                  </div>
                ) : null}
              </div>
            ) : remoteSwitching ? (
              <div className="cobrowser-remote-empty" role="status">
                <RotateCw size={22} strokeWidth={1.5} className="cobrowser-connecting-spin" aria-hidden />
                <p>正在切换「{crossDeviceName}」的标签页…</p>
                <p className="cobrowser-remote-empty-hint">等待目标页面首帧到达，当前不会展示旧标签画面。</p>
              </div>
            ) : !relayConnected ? (
              <div className="cobrowser-remote-empty">
                <RotateCw size={22} strokeWidth={1.5} className="cobrowser-connecting-spin" aria-hidden />
                <p>正在连接「{crossDeviceName}」的浏览器…</p>
                <p className="cobrowser-remote-empty-hint">
                  {relayError
                    ? `那台机器暂时给不出画面：${relayError}。仍在持续重试；也可以点上方其它标签，或点「＋」在本机新建一个。`
                    : relaySlow
                      ? "比平时慢了。那台机器可能正在按记录重新加载这个标签页，或者网络较差 —— 仍在持续重试，可以继续等，也可以点上方其它标签或「＋」在本机新建。"
                      : "画面经服务器中继，首帧通常一两秒。"}
                </p>
              </div>
            ) : remoteEmpty ? (
              <div className="cobrowser-remote-empty">
                <Globe size={22} strokeWidth={1.5} aria-hidden />
                <p>这个对话还没有打开的标签页</p>
                <p className="cobrowser-remote-empty-hint">{emptyHint}</p>
              </div>
            ) : null}
            {statusText ? (
              <div
                className="cobrowser-status cobrowser-status--agent"
                role="status"
              >
                <span className="cobrowser-status-dot" aria-hidden />
                {statusText}
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="browser-viewport-anchor cobrowser-viewport-anchor" ref={anchorRef} />
            {/* 没有活标签：显示空态而不是自动开一个页面（UI 不创建资源）。
                虚线标签＝服务端有记录但当前无活 session，点它就地恢复。 */}
            {selectedSharedTab && !selectedSharedLocalTab ? (() => {
              const restoreFailed =
                sharedRestoreState?.sharedTabId === selectedSharedTab.shared_tab_id &&
                sharedRestoreState?.status === "failed";
              return (
              <div className="cobrowser-remote-empty" data-native-viewport-surface="shared-pending" role="status">
                {restoreFailed
                  ? <MonitorOff size={22} strokeWidth={1.5} aria-hidden />
                  : localCanHostSharedTabs
                    ? <RotateCw size={22} strokeWidth={1.5} className="cobrowser-connecting-spin" aria-hidden />
                    : <MonitorOff size={22} strokeWidth={1.5} aria-hidden />}
                <p>{restoreFailed
                  ? "本机网页恢复未完成"
                  : selectedSharedHasLocalInstance
                    ? (localCanHostSharedTabs ? "正在恢复上次选中的标签页…" : "上次选中的标签页正在等待本机浏览器执行端")
                    : "此共享标签尚未在本机打开"}</p>
                <p className="cobrowser-remote-empty-hint">{restoreFailed
                  ? (sharedRestoreState.error || "网络较慢或恢复超时，当前不会展示旧页面。")
                  : selectedSharedHasLocalInstance
                    ? (localCanHostSharedTabs
                        ? "正在恢复这台设备已有的网页实体；不会新建标签或改变云端选中项。"
                        : "顶部标签和云端选中项仍然有效；本机执行端上线后会恢复这台设备已有的网页实体。")
                    : "这里只同步标签身份、网址和预览；未明确在本机打开前，不会加载网站或发送网页请求。"}</p>
                {restoreFailed && localCanHostSharedTabs ? (
                  <div className="cobrowser-shared-choice__actions">
                    <button type="button" onClick={() => selectSharedTab(selectedSharedTab)}>重试恢复</button>
                  </div>
                ) : null}
              </div>
              );
            })() : legacyRestoringId ? (
              <div className="cobrowser-remote-empty" data-native-viewport-surface="legacy-restoring" role="status">
                <RotateCw size={22} strokeWidth={1.5} className="cobrowser-connecting-spin" aria-hidden />
                <p>正在恢复标签页…</p>
                <p className="cobrowser-remote-empty-hint">正在等待本机网页实体恢复，当前不会继续展示旧标签画面。</p>
              </div>
            ) : !allLocalTabsHiddenInAux && tabs.length === 0 && sharedTabs.length === 0 && canFetchSharedTabs &&
                sharedTabsFetchedFor !== conversationId && sharedBootstrapFailure === conversationId ? (
              <div className="cobrowser-remote-empty" data-native-viewport-surface="empty" role="status">
                <p>无法读取此对话的标签页</p>
              </div>
            ) : !allLocalTabsHiddenInAux && tabs.length === 0 && sharedTabsFetchedFor === conversationId && sharedTabs.length === 0 ? (
              <div className="cobrowser-remote-empty" data-native-viewport-surface="empty">
                <Globe size={22} strokeWidth={1.5} aria-hidden />
                <p>这个对话还没有打开的标签页</p>
                <p className="cobrowser-remote-empty-hint">{emptyHint}</p>
              </div>
            ) : !allLocalTabsHiddenInAux && tabs.length === 0 && sharedTabs.length > 0 ? (
              <div className="cobrowser-remote-empty" data-native-viewport-surface="shared-unselected" role="status">
                <Globe size={22} strokeWidth={1.5} aria-hidden />
                <p>请选择上方的共享标签页</p>
                <p className="cobrowser-remote-empty-hint">共享标签仍然存在；这里不会把“尚未选中”误报成“没有标签页”。</p>
              </div>
            ) : null}
            {statusText ? (
              <div
                className="cobrowser-status cobrowser-status--agent"
                role="status"
              >
                <span className="cobrowser-status-dot" aria-hidden />
                {statusText}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 标签右键菜单：portal 到 body，对齐 tab 底部左沿（非跟随鼠标 —— 与 cocoder 文件 tab 一致）。
          portal 是必须的：标签条所在的浮动栏有自己的层叠上下文与 overflow，就地渲染会被裁掉。 */}
      {paneActive && sharedDeleteConfirm
        ? createPortal(
            <div className="cobrowser-shared-confirm" role="dialog" aria-modal="true" aria-label="确认删除共享标签">
              <div className="cobrowser-shared-confirm__card">
                <p>此共享标签在 {sharedDeleteConfirm.instances?.length || 0} 台设备有网页实体。删除会关闭全部实体，离线设备回连也不会复活。</p>
                <div><button type="button" onClick={() => setSharedDeleteConfirm(null)}>取消</button><button type="button" onClick={() => { const tab = sharedDeleteConfirm; setSharedDeleteConfirm(null); void deleteSharedTabs([tab]); }}>删除共享标签</button></div>
              </div>
            </div>, document.body,
          )
        : null}
      {paneActive && sharedBatchDeleteConfirm
        ? createPortal(
            <div className="cobrowser-shared-confirm" role="dialog" aria-modal="true" aria-label="确认删除共享标签">
              <div className="cobrowser-shared-confirm__card">
                <p>将删除 {sharedBatchDeleteConfirm.length} 个共享标签，其中包含多设备网页实体。删除会关闭全部实体，离线设备回连也不会复活。</p>
                <div><button type="button" onClick={() => setSharedBatchDeleteConfirm(null)}>取消</button><button type="button" onClick={() => { const tabs = sharedBatchDeleteConfirm; setSharedBatchDeleteConfirm(null); void deleteSharedTabs(tabs); }}>删除共享标签</button></div>
              </div>
            </div>, document.body,
          )
        : null}
      {paneActive && sharedDeleteJob
        ? createPortal(
            <div className="cobrowser-shared-confirm" role="dialog" aria-modal="true" aria-label="正在关闭共享标签">
              <div className="cobrowser-shared-confirm__card">
                <p>正在关闭共享标签：{sharedDeleteJob.completed} / {sharedDeleteJob.total}。已关闭的标签不会恢复。</p>
                <div><button type="button" disabled={sharedDeleteJob.cancelling} onClick={() => {
                  const job = sharedDeleteJobRef.current;
                  if (!job) return;
                  job.cancelled = true;
                  setSharedDeleteJob((previous) => previous ? { ...previous, cancelling: true } : previous);
                }}>{sharedDeleteJob.cancelling ? "将在当前批次后停止" : "停止后续关闭"}</button></div>
              </div>
            </div>, document.body,
          )
        : null}
      {paneActive && tabMenu
        ? createPortal(
            <>
            <div
              ref={tabMenuRef}
              className="webpage-header-subtab-dropdown cobrowser-tab-ctx-dropdown"
              style={{ position: "fixed", top: tabMenu.placement.top, left: tabMenu.placement.left }}
              role="menu"
              onClick={(e) => e.stopPropagation()}
            >
              {tabMenu.internal ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item"
                    onClick={() => {
                      const id = tabMenu.internal.id;
                      setTabMenu(null);
                      closeInternalTabById(id);
                    }}
                  >
                    <X size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 关闭
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item"
                    onClick={() => {
                      const url = tabMenu.internal.url || "";
                      setTabMenu(null);
                      if (url) void navigator.clipboard?.writeText(url).catch(() => {});
                    }}
                  >
                    <Copy size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 复制地址
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item"
                    onClick={() => {
                      setTabMenu(null);
                      void openNewTab();
                    }}
                  >
                    <Plus size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 新建标签页
                  </button>
                </>
              ) : tabMenu.shared ? (() => {
                const closeTargets = sharedCloseTargets(sharedTabs, tabMenu.shared.shared_tab_id, "one");
                return <>
                <div className="cobrowser-tab-ctx-dropdown__close-row">
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item cobrowser-tab-ctx-dropdown__close-main"
                    disabled={!closeTargets.length}
                    onClick={() => {
                      setTabCloseSubmenuOpen(false);
                      setTabMenu(null);
                      requestSharedTabClose(closeTargets);
                    }}
                  >
                    <X size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 关闭
                  </button>
                  <button
                    ref={tabCloseMoreBtnRef}
                    type="button"
                    role="menuitem"
                    className={`cobrowser-tab-ctx-dropdown__more-btn${tabCloseSubmenuOpen ? " is-open" : ""}`}
                    aria-label="更多关闭选项"
                    title="更多关闭选项"
                    aria-haspopup="menu"
                    aria-expanded={tabCloseSubmenuOpen}
                    aria-controls={tabCloseSubmenuOpen ? "cobrowser-tab-close-submenu" : undefined}
                    onClick={(e) => {
                      e.stopPropagation();
                      setTabCloseSubmenuOpen((open) => !open);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        tabCloseSubmenuFocusRef.current = true;
                        setTabCloseSubmenuOpen(true);
                      }
                    }}
                  >
                    <MoreHorizontal size={13} aria-hidden />
                  </button>
                </div>
                {[
                  ["others", "关闭其他标签页", XCircle],
                  ["right", "关闭右侧标签页", ChevronRight],
                  ["left", "关闭左侧标签页", ChevronLeft],
                  ["all", "全部关闭", XCircle],
                ].map(([scope, label, Icon]) => {
                  const rawTargets = sharedCloseTargets(sharedTabs, tabMenu.shared.shared_tab_id, scope);
                  const targets = targetDeviceId === localDeviceId
                    ? rawTargets.filter((row) => {
                        const lt = tabs.find((t) => t?.sharedTabId === row?.shared_tab_id);
                        return !(lt?.id && auxPlacementForLocalId(lt.id));
                      })
                    : rawTargets;
                  return <button key={scope} type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" disabled={!targets.length} onClick={() => {
                    setTabCloseSubmenuOpen(false);
                    setTabMenu(null);
                    requestSharedTabClose(targets);
                  }}><Icon size={12} className="cobrowser-tab-ctx-dropdown__icon" /> {label}</button>;
                })}
                <div className="cobrowser-tab-ctx-dropdown__sep" role="separator" />
                {auxWorkspace && targetDeviceId === localDeviceId && (() => {
                  const localTab = tabs.find((tab) => tab?.sharedTabId === tabMenu.shared.shared_tab_id);
                  const placed = localTab ? auxPlacementForLocalId(localTab.id) : null;
                  const realOwner = localTab?.ownerConversationId || myGroupKey;
                  if (placed) {
                    return <>
                      <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                        setTabCloseSubmenuOpen(false);
                        setTabMenu(null);
                        void auxWorkspace.focusWindow(placed.hostWindowId);
                      }}><LocateFixed size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 聚焦所在辅助窗口</button>
                      <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                        setTabCloseSubmenuOpen(false);
                        setTabMenu(null);
                        void auxWorkspace.reclaimItem({ kind: "cobrowser", itemId: localTab.id, activateInMain: true });
                      }}><ArrowLeft size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 收回主窗口</button>
                    </>;
                  }
                  if (!localTab) return null;
                  return <>
                    <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                      setTabCloseSubmenuOpen(false);
                      setTabMenu(null);
                      void auxWorkspace.detachItem({ kind: "cobrowser", itemId: localTab.id, ownerConversationId: realOwner }).then((res) => {
                        if (res?.blocked && res?.userMessage) setCmdError(res.userMessage);
                      });
                    }}><ArrowRight size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 移到独立辅助窗口</button>
                    {(auxGlobalState.auxWindows || []).map((aw, idx) => (
                      <button key={aw.auxWindowId} type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                        setTabCloseSubmenuOpen(false);
                        setTabMenu(null);
                        void auxWorkspace.detachItem({ kind: "cobrowser", itemId: localTab.id, ownerConversationId: realOwner, targetAuxWindowId: aw.auxWindowId }).then((res) => {
                          if (res?.blocked && res?.userMessage) setCmdError(res.userMessage);
                        });
                      }}><ArrowRight size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 移入辅助窗口 {idx + 1}</button>
                    ))}
                  </>;
                })()}
                {onInsertRef && (() => {
                  const localTab = tabs.find((tab) => tab?.sharedTabId === tabMenu.shared.shared_tab_id);
                  return localTab ? <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                    setTabCloseSubmenuOpen(false);
                    setTabMenu(null);
                    insertTabRef(localTab);
                  }}><AtSign size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 引用此标签页</button> : null;
                })()}
                <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" disabled={!tabMenu.shared.canonical_url} onClick={() => {
                  const url = tabMenu.shared.canonical_url || "";
                  setTabCloseSubmenuOpen(false);
                  setTabMenu(null);
                  if (url) void navigator.clipboard?.writeText(url).catch(() => {});
                }}><Copy size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 复制链接</button>
                <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => { setTabCloseSubmenuOpen(false); setTabMenu(null); void openNewTab(); }}><Plus size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 新建标签页</button>
                <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                  const shared = tabMenu.shared;
                  setTabCloseSubmenuOpen(false);
                  setTabMenu(null);
                  requestSharedTabClose([shared]);
                }}><XCircle size={12} className="cobrowser-tab-ctx-dropdown__icon" />删除共享标签</button>
              </>;
              })() : <>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const t = tabMenu.tab;
                  setTabMenu(null);
                  void closeTabs([t]);
                }}
              >
                <X size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 关闭
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={mainVisibleAllTabs.length <= 1}
                onClick={() => {
                  const t = tabMenu.tab;
                  setTabMenu(null);
                  void closeTabs(mainVisibleAllTabs.filter((x) => x.globalId !== t.globalId));
                }}
              >
                <XCircle size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 关闭其他标签页
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={tabMenuIndex < 0 || tabMenuIndex >= mainVisibleAllTabs.length - 1}
                onClick={() => {
                  setTabMenu(null);
                  void closeTabs(mainVisibleAllTabs.slice(tabMenuIndex + 1));
                }}
              >
                <ChevronRight size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 关闭右侧标签页
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={tabMenuIndex <= 0}
                onClick={() => {
                  setTabMenu(null);
                  void closeTabs(mainVisibleAllTabs.slice(0, Math.max(0, tabMenuIndex)));
                }}
              >
                <ChevronLeft size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 关闭左侧标签页
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  setTabMenu(null);
                  void closeTabs(mainVisibleAllTabs);
                }}
              >
                <XCircle size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 全部关闭
              </button>
              <div className="cobrowser-tab-ctx-dropdown__sep" role="separator" />
              {auxWorkspace && (() => {
                const t = tabMenu.tab;
                const nearbyTab = t.special === "newtab" || (!!localDeviceId && t.executorId === localDeviceId);
                const placed = t.localId ? auxPlacementForLocalId(t.localId) : null;
                const realOwner = t.ownerConversationId || myGroupKey;
                if (placed) {
                  return <>
                    <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                      setTabMenu(null);
                      void auxWorkspace.focusWindow(placed.hostWindowId);
                    }}><LocateFixed size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 聚焦所在辅助窗口</button>
                    <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                      setTabMenu(null);
                      void auxWorkspace.reclaimItem({ kind: "cobrowser", itemId: t.localId, activateInMain: true });
                    }}><ArrowLeft size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 收回主窗口</button>
                  </>;
                }
                const eligible = Boolean(nearbyTab && t.live && t.localId && t.special !== "newtab");
                return <>
                  <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" disabled={!eligible} title={eligible ? "保留原网页会话与对话归属移入独立辅助窗口" : "仅本机存活网页支持无损移入辅助窗口"} onClick={() => {
                    setTabMenu(null);
                    void auxWorkspace.detachItem({ kind: "cobrowser", itemId: t.localId, ownerConversationId: realOwner }).then((res) => {
                      if (res?.blocked && res?.userMessage) setCmdError(res.userMessage);
                    });
                  }}><ArrowRight size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 移到独立辅助窗口</button>
                  {eligible ? (auxGlobalState.auxWindows || []).map((aw, idx) => (
                    <button key={aw.auxWindowId} type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                      setTabMenu(null);
                      void auxWorkspace.detachItem({ kind: "cobrowser", itemId: t.localId, ownerConversationId: realOwner, targetAuxWindowId: aw.auxWindowId }).then((res) => {
                        if (res?.blocked && res?.userMessage) setCmdError(res.userMessage);
                      });
                    }}><ArrowRight size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 移入辅助窗口 {idx + 1}</button>
                  )) : null}
                </>;
              })()}
              {onInsertRef ? (
                // 挂在标签右键菜单上，而不是标签条上的通用按钮：引用的身份是**被右键的那个**
                // 标签页，不是「当前活动的那个」。菜单天然带着 tab 对象，语义正好对上。
                <button
                  type="button"
                  role="menuitem"
                  className="webpage-header-subtab-dropdown__item"
                  onClick={() => {
                    const t = tabMenu.tab;
                    setTabMenu(null);
                    insertTabRef(t);
                  }}
                >
                  <AtSign size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 引用此标签页
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={!tabMenu.tab.url}
                onClick={() => {
                  const url = tabMenu.tab.url || "";
                  setTabMenu(null);
                  if (url) void navigator.clipboard?.writeText(url).catch(() => {});
                }}
              >
                <Copy size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 复制链接
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  setTabMenu(null);
                  void openNewTab();
                }}
              >
                <Plus size={12} className="cobrowser-tab-ctx-dropdown__icon" /> 新建标签页
              </button>
              </>}
            </div>
            {tabMenu.shared && tabCloseSubmenuOpen ? (() => {
              const instances = [...(tabMenu.shared.instances || [])]
                .filter((row) => row?.device_id)
                .sort((a, b) => Number(b.device_id === localDeviceId) - Number(a.device_id === localDeviceId));
              return (
                <div
                  ref={tabCloseSubmenuRef}
                  id="cobrowser-tab-close-submenu"
                  className="webpage-header-subtab-dropdown cobrowser-tab-ctx-dropdown cobrowser-tab-ctx-dropdown__submenu"
                  style={{ position: "fixed", top: tabCloseSubmenuPos.top, left: tabCloseSubmenuPos.left }}
                  role="menu"
                  aria-label="关闭选项"
                  tabIndex={-1}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft" || e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setTabCloseSubmenuOpen(false);
                      requestAnimationFrame(() => tabCloseMoreBtnRef.current?.focus());
                    }
                  }}
                >
                  {instances.map((row) => {
                    const name = deviceNameOf(row.device_id);
                    const label = row.device_id === localDeviceId ? `本机（${name}）` : name;
                    return <div className="cobrowser-instance-close-row" key={row.device_id} role="group" aria-label={label}>
                      <span>{label}</span>
                      <button type="button" className="cobrowser-instance-close-row__button" aria-label={`关闭 ${label} 的网页实体`}
                        title={`只关闭 ${label} 的网页实体`} onClick={() => void closeSharedInstance(tabMenu.shared, row.device_id)}>
                        <X size={12} aria-hidden />
                      </button>
                    </div>;
                  })}
                </div>
              );
            })() : null}
            </>,
            document.body,
          )
        : null}

      {/* 地址栏「⋮」菜单：portal 到 body（同 tab 右键菜单，就地渲染会被浮动栏 overflow 裁掉）。
          目前只含「显示比例」步进器；比例是全局设置（跨对话共享）。 */}
      {paneActive && moreMenu && moreMenu.placement
        ? createPortal(
            <div
              ref={moreMenuRef}
              className="webpage-header-subtab-dropdown cobrowser-more-dropdown"
              style={{ position: "fixed", top: moreMenu.placement.top, right: moreMenu.placement.right }}
              role="menu"
              onClick={(e) => e.stopPropagation()}
            >
          <div className="cobrowser-more-zoom" role="group" aria-label="显示比例">
                <span className="cobrowser-more-zoom__label">显示比例</span>
                <div className="cobrowser-more-zoom__ctrl">
                  <button
                    type="button"
                    className="cobrowser-more-zoom__btn"
                    aria-label="缩小"
                    title="缩小（网页排版更宽、看到更多）"
                    disabled={zoomAtMin}
                    onClick={() => stepZoom(-1)}
                  >
                    <Minus size={14} />
                  </button>
                  <button
                    type="button"
                    className="cobrowser-more-zoom__val"
                    title="点击重置为 100%"
                    onClick={() => applyZoom(ZOOM_DEFAULT)}
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="cobrowser-more-zoom__btn"
                    aria-label="放大"
                    title="放大"
                    disabled={zoomAtMax}
                    onClick={() => stepZoom(1)}
                  >
                    <Plus size={14} />
                  </button>
                </div>
              </div>
              <div className="cobrowser-tab-ctx-dropdown__sep" role="separator" />
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={() => {
                setMoreMenu(null);
                openPortForwardDialog({ showAllDevices: true });
              }}><Cable size={13} className="cobrowser-tab-ctx-dropdown__icon" /> 端口转发…</button>
            </div>,
            document.body,
          )
        : null}

    </aside>
  );
}
