import { useEffect } from "react";

/**
 * 全局 Esc 认领注册表：modal / 菜单 / popover 打开期间「认领」Esc，
 * ChatTab 的「Esc 开侧边栏」在有认领时让路（见 ChatTab.jsx 的 Esc keydown gate）。
 *
 * 计数器语义：acquire +1，返回的 release 幂等 -1。认领生命周期须与浮层 open 态
 * 一致——桌面端组件用 useEscClaim(open)；已有 open-gated effect 的也可在其中
 * acquire、cleanup 里 release。
 *
 * gate 必须在 keydown（armed 之前）判断而非 keyup：浮层多在 Esc keydown 上自关，
 * 到 keyup 时 open 态已清，只有「keydown 未 arm ⇒ keyup 不开」这条路径能兜住。
 *
 * 子模块（flops-chat-ui / flowdoc-editor-core）不能 import 桌面端模块，
 * 经 window.__flopsEscClaim 访问；宿主没装该全局时（FlopsWeb / FlowDoc）静默 no-op。
 */

let escClaimCount = 0;

export function acquireEscClaim() {
  escClaimCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // 递减推迟一个宏任务：浮层多在自己的 document keydown 监听里自关（document 先于
    // window 派发），真实按键事件的两个监听之间栈清空会触发微任务检查点，React 就地
    // flush 卸载 + effect cleanup ⇒ 同一次 keydown 走到 ChatTab 的 window gate 时
    // isEscClaimActive()/aria-modal 都已是假，侧边栏被同一下 Esc 误开。推迟到宏任务
    // 后，本次派发全程认领仍可见；下一次独立按键（含按住 repeat）才看到已释放。
    setTimeout(() => {
      escClaimCount -= 1;
    }, 0);
  };
}

export function isEscClaimActive() {
  return escClaimCount > 0;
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

if (typeof window !== "undefined" && !window.__flopsEscClaim) {
  window.__flopsEscClaim = { acquire: acquireEscClaim, isActive: isEscClaimActive };
}
