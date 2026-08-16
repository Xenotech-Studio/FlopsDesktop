import { useEffect, useState } from "react";

/**
 * 内建浏览器「遮挡认领」注册表：DOM 浮层（下拉菜单 / 右键菜单 / popover）打开期间认领，
 * CobrowserPane 据此把原生 WebContentsView 挪开，好让浮层真的能显示出来。
 *
 * **为什么非得让位**：Electron 的 WebContentsView 永远合成在窗口 DOM 之上，这不是层级配置
 * 问题而是合成模型 —— 实测（/tmp/dp20）主窗口 contentView.children 里**只有子 view**，
 * BrowserWindow 自己的 webContents 根本不在这个列表里（它是窗口底层画布）。兄弟 view 之间的
 * 次序完全可控（addChildView 带 index、重复添加会提到最顶），但没有任何 index 能把子 view
 * 塞到 DOM 底下。于是左栏模式菜单、标签右键菜单这类从面板上方往下弹的浮层，会被网页整个吃掉。
 *
 * 让位不等于「画面消失」：CobrowserPane 会先抓一张视口定格图顶住背景，再挪开原生视图，
 * 所以用户看到的仍然是那个网页（复用弹窗让位那套 view.viewportStill 机制）。
 * 代价是浮层开着的这一两秒画面是**静止**的 —— 页面在放视频时能看出来。菜单生命周期很短，
 * 这个取舍是明确接受的：看不见的菜单比静止一秒的背景糟糕得多。
 *
 * 与 escClaimRegistry 的两点不同（都是刻意的）：
 *  1. **释放不推迟宏任务**。那边推迟是为了兜住「同一次 keydown 里 document 先于 window 派发」
 *     的时序坑；这里没有按键时序可言，推迟只会让定格图多停留一帧。
 *  2. **需要订阅**。Esc 是在按键那一刻查一次即可（isEscClaimActive），而视口让位要在认领
 *     发生的当下就反应，所以这里带 listener 集合 + useIsBrowserOccluded 订阅 hook。
 */

let nextClaimId = 1;
/** claimId → { at: 认领时刻, stack: acquire 现场调用栈（排查谁忘了释放） } */
const activeClaims = new Map();
/** 订阅者（当前只有 CobrowserPane，但不假设唯一：可能同时开着多个会话的分栏） */
const listeners = new Set();

function emit() {
  const occluded = activeClaims.size > 0;
  // 复制一份再遍历：订阅者在回调里退订是合法的（React 卸载时序），直接遍历原集合会漏掉后续项。
  for (const fn of Array.from(listeners)) {
    try {
      fn(occluded);
    } catch (_e) {
      // 单个订阅者出错不能拖累其它订阅者 —— 让位失败的后果是菜单看不见，不该扩散
    }
  }
}

/** 落一条认领，返回**幂等**的释放函数。 */
export function acquireBrowserOcclusion() {
  const id = nextClaimId;
  nextClaimId += 1;
  activeClaims.set(id, { at: Date.now(), stack: new Error().stack });
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeClaims.delete(id);
    emit();
  };
}

export function isBrowserOccluded() {
  return activeClaims.size > 0;
}

/** 浮层侧：打开期间认领遮挡。`active` 与浮层的 open 态一致即可。 */
export function useBrowserOcclusionClaim(active) {
  useEffect(() => {
    if (!active) return undefined;
    return acquireBrowserOcclusion();
  }, [active]);
}

/** 视口侧：订阅「此刻是否被浮层遮挡」。 */
export function useIsBrowserOccluded() {
  const [occluded, setOccluded] = useState(() => activeClaims.size > 0);
  useEffect(() => {
    // 订阅**之前**可能已经有认领落地（浮层先于分栏挂载），先同步一次当前值再订阅。
    setOccluded(activeClaims.size > 0);
    listeners.add(setOccluded);
    return () => {
      listeners.delete(setOccluded);
    };
  }, []);
  return occluded;
}

/** 调试：谁还占着认领没释放。 */
export function dumpBrowserOcclusion() {
  const now = Date.now();
  return Array.from(activeClaims.entries()).map(([id, v]) => ({ id, heldForMs: now - v.at, stack: v.stack }));
}
