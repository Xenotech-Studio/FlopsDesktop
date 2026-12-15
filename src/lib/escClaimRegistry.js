import { useEffect, useRef } from "react";
import { hasActiveTabPreviewSession } from "./commandWheelTabPreview.mjs";

/**
 * 全局 Esc 认领与 LIFO 栈注册表：modal / 菜单 / popover 打开期间「认领」Esc，
 * ChatTab 的「Esc 开侧边栏」在有认领时让路（见 ChatTab.jsx 的 Esc keydown gate）。
 *
 * 认领以插入有序 Map（claimId → 现场信息）承载，天然形成后开先关的 LIFO 栈：
 * - acquireEscClaim()：仅认领阻断侧边栏 Esc（兼容全部既有调用方，默认 blocking: true）。
 * - acquireEscClaim({ onEscape }) / useEscClaim(open, onEscape)：同时把关闭回调入栈；
 *   按下无修饰 Esc 时由全局单一监听只派发给栈顶活跃认领（例如二级菜单先于一级菜单、
 *   一级菜单先于侧边栏），避免各浮层各自挂全局 document/window keydown 监听争抢。
 *   若更上层存在仅认领未传 onEscape 的浮层或可见模态框，则栈调度器主动让路，
 *   绝不越级关闭下层菜单。
 * - acquireEscClaim({ onEscape, blocking: false, shouldHandle })：低优先级非模态 Esc 消费层
 *   （例如原生 Tab 分组焦点导航模式）。平时不让 `isEscClaimActive()` 变 true，以免阻断
 *   Command+T / Command+E / F1 / ⌘1 等直达快捷键；仅当没有任何高优先级预选、可见模态框
 *   或 blocking 认领时才在栈底响应 Esc，并在本次消费期间持有一个宏任务的瞬态阻断标记，
 *   确保该次 Esc 只退出当前模式而绝不顺手打开侧边栏。
 *
 * release 语义：
 * - 调用 release() 时同步标记 `entry.released = true`（确保后续 Esc 立刻跳过已卸载层，
 *   绝不触发过期回调）；
 * - blocking 认领从 activeClaims Map 删除推迟一个宏任务（setTimeout(..., 0)），保证同一次 Esc
 *   keydown 派发全程 `isEscClaimActive()` 仍为 true，防止侧边栏在同一键被误开。
 *
 * 子模块（flops-chat-ui / flowdoc-editor-core）不能 import 桌面端模块，
 * 新共享代码经 window.__overlayEscClaim 访问；旧共享模块仍临时兼容
 * window.__flopsEscClaim。宿主没装该全局时（FlopsWeb / FlowDoc）静默 no-op。
 */

let nextClaimId = 1;
/** claimId → { at, stack, onEscape, blocking, shouldHandle, released } */
const activeClaims = new Map();
/** 非模态 Esc 消费后的单宏任务瞬态阻断计数（防止同一次 Esc 冒泡误开侧边栏） */
let transientEscConsumedCount = 0;

function armTransientEscConsumed() {
  transientEscConsumedCount += 1;
  setTimeout(() => {
    transientEscConsumedCount = Math.max(0, transientEscConsumedCount - 1);
  }, 0);
}

function normalizeClaimOptions(options) {
  if (typeof options === "function") {
    return { onEscape: options, blocking: true, shouldHandle: null };
  }
  if (options && typeof options === "object") {
    return {
      onEscape: typeof options.onEscape === "function" ? options.onEscape : null,
      blocking: options.blocking !== false,
      shouldHandle: typeof options.shouldHandle === "function" ? options.shouldHandle : null,
    };
  }
  return { onEscape: null, blocking: true, shouldHandle: null };
}

function isPlainEscapeKeyDown(e) {
  return (
    !!e &&
    !e.defaultPrevented &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !e.repeat &&
    e.key === "Escape" &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey
  );
}

export function hasVisibleBlockingModal() {
  if (hasVisibleAriaModal()) return true;
  if (typeof document === "undefined") return false;
  try {
    if (document.querySelector("dialog:modal")) return true;
  } catch {
    /* jsdom 等环境不支持 :modal 伪类 */
  }
  const jsDialogs = document.querySelectorAll('.cobrowser-jsdialog:not([aria-hidden="true"])');
  for (const el of jsDialogs) {
    if (el.getClientRects().length) return true;
  }
  return false;
}

function hasBlockingEscClaim() {
  for (const entry of activeClaims.values()) {
    if (entry.blocking !== false) return true;
  }
  return false;
}

function findTopActiveBlockingClaim() {
  let top = null;
  for (const entry of activeClaims.values()) {
    if (!entry.released && entry.blocking !== false) top = entry;
  }
  return top;
}

function findTopActiveNonBlockingClaim(e) {
  const candidates = [];
  for (const entry of activeClaims.values()) {
    if (!entry.released && entry.blocking === false && typeof entry.onEscape === "function") {
      candidates.push(entry);
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i];
    if (!entry.shouldHandle || entry.shouldHandle(e)) return entry;
  }
  return null;
}

/**
 * 派发一次纯 Esc 给栈顶活跃认领。
 * - 若存在活跃标签预选或可见模态框，让位给更高层处理。
 * - 若存在 blocking 认领：栈顶有 onEscape 则派发给它；无 onEscape（浮层自己处理 Esc）则让位，
 *   绝不越级消费下层菜单或非模态认领。
 * - 仅当无任何 blocking 认领时，才派发给栈顶非模态（blocking: false）认领，并挂单宏任务
 *   瞬态阻断，保证同一次 Esc 绝不误开侧边栏。
 */
export function dispatchTopEscClaim(e) {
  if (!isPlainEscapeKeyDown(e)) return false;
  if (hasActiveTabPreviewSession()) return false;
  if (hasVisibleBlockingModal()) return false;

  const topBlocking = findTopActiveBlockingClaim();
  if (topBlocking) {
    if (typeof topBlocking.onEscape !== "function") return false;
    e.preventDefault?.();
    e.stopPropagation?.();
    e.stopImmediatePropagation?.();
    topBlocking.onEscape(e);
    return true;
  }

  const topNonBlocking = findTopActiveNonBlockingClaim(e);
  if (!topNonBlocking) return false;
  armTransientEscConsumed();
  e.preventDefault?.();
  e.stopPropagation?.();
  e.stopImmediatePropagation?.();
  topNonBlocking.onEscape(e);
  return true;
}

function ensureWindowHooks() {
  if (typeof window === "undefined") return;
  if (!window.__overlayEscClaim) {
    window.__overlayEscClaim = {
      acquire: acquireEscClaim,
      isActive: isEscClaimActive,
      dump: dumpEscClaims,
      forceClear: forceClearEscClaims,
    };
    // 兼容尚未迁移的 flops-chat-ui / flowdoc-editor-core 调用点；两键共享同一注册表。
    window.__flopsEscClaim ||= window.__overlayEscClaim;
  }
  if (!window.__overlayEscClaimInstalled) {
    window.__overlayEscClaimInstalled = true;
    window.addEventListener("keydown", onEscLeakProbe, true);
    window.addEventListener("keydown", dispatchTopEscClaim, true);
  }
}

export function acquireEscClaim(options) {
  ensureWindowHooks();
  const { onEscape, blocking, shouldHandle } = normalizeClaimOptions(options);
  const id = nextClaimId;
  nextClaimId += 1;
  const entry = {
    at: Date.now(),
    stack: new Error().stack,
    onEscape,
    blocking,
    shouldHandle,
    released: false,
  };
  activeClaims.set(id, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.released = true;
    entry.onEscape = null;
    entry.shouldHandle = null;
    if (entry.blocking === false) {
      activeClaims.delete(id);
      return;
    }
    // 删除推迟一个宏任务：同一次 Esc keydown 派发全程 isEscClaimActive() 仍为 true，
    // 防止 ChatTab 的 window gate 误开侧边栏；同时 entry.released 已同步置 true，
    // 紧接着的下一次独立按键不会误命中已关闭层级。
    setTimeout(() => {
      activeClaims.delete(id);
      staleEscStrikes = 0;
    }, 0);
  };
}

export function isEscClaimActive() {
  return transientEscConsumedCount > 0 || hasBlockingEscClaim();
}

/**
 * DOM 兜底：可见的 aria-modal="true" 也视为认领，覆盖没接注册表的对话框
 * （含子模块里 open 时才渲染的纯展示 modal，如 BranchConfirmModal / RegenerateConfirmModal）。
 * 树侧栏（CowriterFlowDocTreeSidebar / CoplannerProjectTreeSidebar）常驻挂载、
 * 关着时 aria-hidden="true"，故须排除；getClientRects 再滤掉 display:none 祖先下的。
 */
export function hasVisibleAriaModal() {
  if (typeof document === "undefined") return false;
  const els = document.querySelectorAll('[aria-modal="true"]:not([aria-hidden="true"])');
  for (const el of els) {
    if (el.getClientRects().length) return true;
  }
  return false;
}

/** 浮层组件在 active 期间认领 Esc；可选传入 onEscape 加入全局 LIFO Esc 关闭栈 */
export function useEscClaim(active, onEscape) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const hasHandler = typeof onEscape === "function";

  useEffect(() => {
    if (!active) return undefined;
    if (!hasHandler) return acquireEscClaim();
    return acquireEscClaim({
      onEscape: (event) => onEscapeRef.current?.(event),
    });
  }, [active, hasHandler]);
}

/* ===================== 泄漏兜底 ===================== */

const STALE_STRIKE_LIMIT = 3;
const STALE_STRIKE_WINDOW_MS = 2000;
let staleEscStrikes = 0;
let lastStaleStrikeAt = 0;

/** 活跃认领快照（devtools 里 __overlayEscClaim.dump() 查谁没放手） */
export function dumpEscClaims() {
  const now = Date.now();
  return Array.from(activeClaims, ([id, c]) => ({
    id,
    heldForMs: now - c.at,
    hasHandler: typeof c.onEscape === "function",
    blocking: c.blocking !== false,
    released: Boolean(c.released),
    stack: c.stack,
  }));
}

/** 手动/自动逃生舱：清空全部认领，返回清掉的现场快照 */
export function forceClearEscClaims() {
  const dumped = dumpEscClaims();
  activeClaims.clear();
  transientEscConsumedCount = 0;
  staleEscStrikes = 0;
  return dumped;
}

function onEscLeakProbe(e) {
  if (e.key !== "Escape" || e.repeat) return;
  if (!hasBlockingEscClaim() || hasVisibleAriaModal()) {
    staleEscStrikes = 0;
    return;
  }
  const now = Date.now();
  if (now - lastStaleStrikeAt > STALE_STRIKE_WINDOW_MS) staleEscStrikes = 0;
  lastStaleStrikeAt = now;
  staleEscStrikes += 1;
  if (staleEscStrikes >= STALE_STRIKE_LIMIT) {
    console.warn(
      "[escClaimRegistry] 连续 Esc 无认领释放，强制清空疑似泄漏的认领：",
      forceClearEscClaims(),
    );
  }
}

ensureWindowHooks();
