import { useEffect } from "react";

/**
 * 全局 Esc 认领注册表：modal / 菜单 / popover 打开期间「认领」Esc，
 * ChatTab 的「Esc 开侧边栏」在有认领时让路（见 ChatTab.jsx 的 Esc keydown gate）。
 *
 * 认领以 Map（claimId → 现场信息）承载，size 即原先的计数：acquire 落一条，
 * 返回的 release 幂等删一条。认领生命周期须与浮层 open 态一致——桌面端组件用
 * useEscClaim(open)；已有 open-gated effect 的也可在其中 acquire、cleanup 里 release。
 * 用 Map 而非裸计数还有一层用意：forceClearEscClaims 之后迟到的 release 只是
 * delete 一个不存在的 key，不会把计数减成负数。
 *
 * gate 必须在 keydown（armed 之前）判断而非 keyup：浮层多在 Esc keydown 上自关，
 * 到 keyup 时 open 态已清，只有「keydown 未 arm ⇒ keyup 不开」这条路径能兜住。
 *
 * 子模块（flops-chat-ui / flowdoc-editor-core）不能 import 桌面端模块，
 * 新共享代码经 window.__overlayEscClaim 访问；旧共享模块仍临时兼容
 * window.__flopsEscClaim。宿主没装该全局时（FlopsWeb / FlowDoc）静默 no-op。
 */

let nextClaimId = 1;
/** claimId → { at: 认领时刻, stack: acquire 现场调用栈（排查谁泄漏） } */
const activeClaims = new Map();

export function acquireEscClaim() {
  const id = nextClaimId;
  nextClaimId += 1;
  activeClaims.set(id, { at: Date.now(), stack: new Error().stack });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // 删除推迟一个宏任务：浮层多在自己的 document keydown 监听里自关（document 先于
    // window 派发），真实按键事件的两个监听之间栈清空会触发微任务检查点，React 就地
    // flush 卸载 + effect cleanup ⇒ 同一次 keydown 走到 ChatTab 的 window gate 时
    // isEscClaimActive()/aria-modal 都已是假，侧边栏被同一下 Esc 误开。推迟到宏任务
    // 后，本次派发全程认领仍可见；下一次独立按键（含按住 repeat）才看到已释放。
    setTimeout(() => {
      activeClaims.delete(id);
      // 有认领正常落地释放 = 注册表健康，清掉泄漏判定的连击计数
      staleEscStrikes = 0;
    }, 0);
  };
}

export function isEscClaimActive() {
  return activeClaims.size > 0;
}

/**
 * DOM 兜底：可见的 aria-modal="true" 也视为认领，覆盖没接注册表的对话框
 * （含子模块里 open 时才渲染的纯展示 modal，如 BranchConfirmModal / RegenerateConfirmModal）。
 * 树侧栏（CowriterFlowDocTreeSidebar / CoplannerProjectTreeSidebar）常驻挂载、
 * 关着时 aria-hidden="true"，故须排除；getClientRects 再滤掉 display:none 祖先下的。
 */
export function hasVisibleAriaModal() {
  const els = document.querySelectorAll('[aria-modal="true"]:not([aria-hidden="true"])');
  for (const el of els) {
    if (el.getClientRects().length) return true;
  }
  return false;
}

/** 浮层组件在 active 期间认领 Esc */
export function useEscClaim(active) {
  useEffect(() => {
    if (!active) return undefined;
    return acquireEscClaim();
  }, [active]);
}

/* ===================== 泄漏兜底 ===================== */

/**
 * 认领方异常退出 / 忘记 release 会让计数永久 > 0，Esc 开侧边栏从此失灵且只能重启。
 * 兜底判据取「用户在狂按 Esc 而没有任何认领释放落地」这个症状本身：
 * 2s 内连续 3 次独立按下（非 repeat）期间 activeClaims 无一条 delete ⇒ 判定泄漏，
 * dump 各认领的 acquire 调用栈到 console 后强制清空。
 *
 * 误清的安全垫：可见 aria-modal 存在时不计连击（真 modal 开着，认领可信）；
 * 且即便清空，ChatTab gate 还有 hasVisibleAriaModal 这道独立 DOM 检查，侧边栏
 * 不会盖到真 modal 头上。会被「误伤」的只剩既无 aria-modal 又刻意不响应 Esc
 * 还长期持有认领的浮层——这类浮层本就该标 aria-modal。
 *
 * 探针挂 window capture（清空发生在同一下 Esc 到达 gate 之前），只观察不
 * preventDefault/stopPropagation；健康浮层自关时 release 落地会把连击清零，
 * 所以正常关浮层永远攒不满 3 击。
 */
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
    stack: c.stack,
  }));
}

/** 手动/自动逃生舱：清空全部认领，返回清掉的现场快照 */
export function forceClearEscClaims() {
  const dumped = dumpEscClaims();
  activeClaims.clear();
  staleEscStrikes = 0;
  return dumped;
}

function onEscLeakProbe(e) {
  if (e.key !== "Escape" || e.repeat) return;
  if (activeClaims.size === 0 || hasVisibleAriaModal()) {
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

if (typeof window !== "undefined" && !window.__overlayEscClaim) {
  window.__overlayEscClaim = {
    acquire: acquireEscClaim,
    isActive: isEscClaimActive,
    dump: dumpEscClaims,
    forceClear: forceClearEscClaims,
  };
  // 兼容尚未迁移的 flops-chat-ui / flowdoc-editor-core 调用点；两键共享同一注册表。
  window.__flopsEscClaim ||= window.__overlayEscClaim;
  window.addEventListener("keydown", onEscLeakProbe, true);
}
