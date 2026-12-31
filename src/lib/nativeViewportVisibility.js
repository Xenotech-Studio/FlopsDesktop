import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 原生视口（内建浏览器的 WebContentsView）该不该上屏 —— **观察，而不是枚举**。
 *
 * 原生 WebContentsView 永远合成在窗口 DOM 之上（实测：主窗口 contentView.children 里只有子 view，
 * BrowserWindow 自己的 webContents 不在其中，没有任何 index 能把子 view 塞到 DOM 底下）。由此派生
 * 两类问题，过去都是靠**逐个场景加判断**来治，于是永远漏：
 *
 *   ① 页面切走了视图还留着 —— ChatTab 是 `display:none` 隐藏而**非卸载**，`isActive` 仍为真，
 *      于是切到设置页时浏览器还浮在上面。同类的还有全屏浏览器 tab、项目工作区、docs 覆盖层、
 *      面板收起……每加一个顶层界面就要补一条判断。
 *   ② DOM 浮层被视图挡住 —— 靠每个浮层自己「认领遮挡」，而全仓浮层挂载方式根本不统一
 *      （有的 portal 到 body，有的就地渲染），没有单一挂载点可以统一监听。
 *
 * 这里换一个问法：不问「现在是哪个页面 / 哪个浮层」，而是问 DOM 两个几何问题 ——
 *   **锚点此刻真的画在屏幕上吗？** / **锚点上面压着别的东西吗？**
 * 这两个判据对「将来新增的页面/浮层」自动成立，不需要任何登记。
 *
 * ── 判据一：锚点真实可见性（实测 /tmp/dp27）─────────────────────────────
 *                        ResizeObserver   IntersectionObserver   checkVisibility()
 *   祖先 display:none          0×0 ✅            false ✅              false ✅
 *   祖先 visibility:hidden     不触发 ❌          不触发 ❌              false ✅
 * 所以**判据**用 checkVisibility()（两种都抓得到），**触发**用 RO + IO（几何一变就醒）。
 *
 * ── 判据二：几何遮挡 ────────────────────────────────────────────────
 * document.elementsFromPoint 在锚点矩形上采样，看最顶层是不是锚点自己。它不关心浮层是谁、
 * 挂在哪、是不是 portal —— 这正是「不穷举」的关键。实测：全屏浮层五点全中，局部浮层角点中。
 *
 * **已知盲区**：elementsFromPoint 跳过 `pointer-events:none` 的元素，纯装饰浮层探测不到。
 * 这类留给 browserOcclusionRegistry 的显式认领（已降级为逃生舱）。反过来这也是好事 ——
 * 我们自己的定格图正是 pointer-events:none，不会把自己判成遮挡、进而自激振荡。
 *
 * ── 触发策略（实测 /tmp/dp28）───────────────────────────────────────
 *   聊天流式输出 40 条×50 token 期间：body childList **不带 subtree → 0 次**，带 subtree → 2160 次。
 *   portal 浮层挂到 body：不带 subtree 也能抓到（1 次）。
 * 所以 MutationObserver 只观察 body 的直接子节点。就地渲染的浮层（加号菜单、删除确认框这类
 * 不走 portal 的）由输入事件后的下一帧兜住 —— 浮层几乎总是由点击/按键打开的。
 * 5 点探测实测 36～55μs，按事件驱动的频率完全可以忽略。
 */

/** 采样点用**像素内缩**而不是百分比：角上的菜单尺寸是固定的，而面板宽度会变 —— 用百分比的话，
 *  面板一宽，25% 处就跑到菜单外面去了，那个菜单就再也检测不到。 */
const EDGE_INSET_PX = 16;

/** 不可见是**默认值**（fail-safe）。以前是「默认显示、发现问题才藏」，失败时浏览器浮在设置页上
 *  —— 破坏性且莫名其妙。现在反过来：探测链路任何一环出问题，结果都是「浏览器没出来」，
 *  同样是 bug，但无害且一眼看得见。 */
const HIDDEN = { onScreen: false, occluded: false, rectKey: "" };
const HIDDEN_SURFACE = { onScreen: false, rect: null, rectKey: "" };

/** 遮挡持续这么久还没解除就告警一次：万一有个常驻元素压在采样点上，会表现为「浏览器永远不出现」。
 *  这种静默卡死最难查，所以宁可在控制台留一条线索。 */
const STUCK_WARN_MS = 3000;

function isVisibleEl(el) {
  if (typeof el.checkVisibility === "function") {
    // display:none / visibility:hidden / content-visibility / opacity:0 一次全覆盖
    return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

function isOwnViewportSurface(el, top) {
  const surface = typeof top.closest === "function" ? top.closest("[data-native-viewport-surface]") : null;
  return !!surface && !!el.parentElement && el.parentElement.contains(surface);
}

/** 纯函数，便于单测：给定锚点元素，算出它此刻该不该让原生视图上屏。 */
export function probeAnchor(el) {
  if (!el || !el.isConnected || !isVisibleEl(el)) return HIDDEN;

  const r = el.getBoundingClientRect();
  if (!(r.width > 1 && r.height > 1)) return HIDDEN;

  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  // 整个滚出视口 / 窗口小到容不下：同样按不可见处理
  if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return HIDDEN;

  const inset = Math.min(EDGE_INSET_PX, Math.floor(Math.min(r.width, r.height) / 3));
  const pts = [
    [r.left + r.width / 2, r.top + r.height / 2],
    [r.left + inset, r.top + inset],
    [r.right - inset, r.top + inset],
    [r.left + inset, r.bottom - inset],
    [r.right - inset, r.bottom - inset],
  ];

  let blocker = null;
  for (const [px, py] of pts) {
    const x = Math.min(vw - 1, Math.max(0, px));
    const y = Math.min(vh - 1, Math.max(0, py));
    const top = document.elementsFromPoint(x, y)[0];
    // **空数组要显式处理**：点落在视口外时 elementsFromPoint 返回 []，top 是 undefined。
    // 实测踩过这个坑（探针把它当成了「被遮挡」）。这里按不可见处理，语义才对。
    if (!top) return HIDDEN;
    if (top !== el && !el.contains(top) && !isOwnViewportSurface(el, top)) {
      blocker = top;
      break;
    }
  }
  // rectKey 让调用方能发现「几何变了」—— 尤其是**纯平移**（见 observeMove 的注释）。
  const rectKey = `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
  return blocker
    ? { onScreen: true, occluded: true, rectKey, blocker }
    : { onScreen: true, occluded: false, rectKey };
}

const COBROWSER_ANCHOR_SELECTOR = ".cobrowser-viewport-anchor";

/**
 * 反向探测：给定一个矩形（调用方量出来的浮层实际渲染范围），问它是否压在**任意**已挂载、当前
 * 可见的内建浏览器锚点上 —— 给「pointer-events:none 的浮层该不该主动认领遮挡」一个零猜测的判据。
 *
 * 为什么不能靠上面那套 probeAnchor：那是锚点反过来问「我头上压着什么」，用 elementsFromPoint
 * 五点采样，两个天生盲区对这类浮层正好都踩中 —— ① pointer-events:none 的装饰浮层直接跳过
 * （详见文件顶注释）；② 采样只在锚点自己的 5 个点上，锚点常常是整个内建浏览器视口那么大，
 * 一个从 tab 下方弹出的小卡片/菜单很容易一个点都不落在上面。这里反过来，由浮层带着自己量出的
 * 真实矩形主动问「我是不是压在锚点上」，用完整矩形相交而非采样点，对任意大小/位置都成立。
 * 多个会话分栏可能各自挂着一个锚点（keep-alive 池），命中任意一个即算重叠。
 */
export function anyCobrowserAnchorOverlaps(rect) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
  if (typeof document === "undefined") return false;
  const anchors = document.querySelectorAll(COBROWSER_ANCHOR_SELECTOR);
  for (const el of anchors) {
    if (!el.isConnected || !isVisibleEl(el)) continue;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (rect.left < r.right && rect.right > r.left && rect.top < r.bottom && rect.bottom > r.top) {
      return true;
    }
  }
  return false;
}

/**
 * 观察元素的**位置**变化（含纯平移）—— 浏览器没有 PositionObserver，这是 Floating UI 用的
 * rootMargin 取景法：用元素当前矩形反算一组负 rootMargin，让交集比例恰好为 1；元素一旦移动，
 * 比例就偏离 1 → 回调 → 重新取景。无轮询、无常驻开销。
 *
 * **为什么非要它不可**：全部对话侧边栏是 push-overflow 式抽屉 —— `.chat-tab-main` 恒 `flex:0 0 100%`，
 * 展开时整列被右推 296px 而**列宽不变**（app.css 的注释原话：「push 只平移不改列宽，chat 区零
 * reflow（ResizeObserver 不触发）」）。于是锚点平移了 296px，而 RO 看尺寸、IO 看与视口的交集，
 * 两者都不响，原生视图就停在原地不跟着让开。实测（/tmp/dp30）一次 260ms 抽屉动画：
 *   RO 触发 0 次 / IO 触发 1 次 / **移动观察器 20 次**，left 轨迹 29→316 平滑收敛到终点。
 * 20 次≈每帧一次，所以视图是跟着动画走的，不是最后跳一下。
 */
const OBSERVE_MOVE_RATIO_EPSILON = 1e-4;
const OBSERVE_MOVE_MAX_STATIC_RETRIES = 2;
const OBSERVE_MOVE_COARSE_THRESHOLDS = [0, 0.05, 0.25, 0.5, 0.75, 0.95, 1];
const OBSERVE_MOVE_OFFSCREEN_THRESHOLDS = [1e-7, 0.5, 1];

export function observeMove(element, onMove) {
  let io = null;
  let zeroSizeRo = null;
  let timeoutId = 0;
  let disposed = false;
  let lastReportedRectKey = "";
  let lastExactRectKey = "";
  let consecutiveStaticRetries = 0;
  const root = document.documentElement;
  const disconnectObservers = () => {
    clearTimeout(timeoutId);
    timeoutId = 0;
    if (io) io.disconnect();
    io = null;
    if (zeroSizeRo) zeroSizeRo.disconnect();
    zeroSizeRo = null;
  };
  const cleanup = () => {
    disposed = true;
    disconnectObservers();
  };
  const readRectKeys = (r) => ({
    reported: `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`,
    exact: `${r.left.toFixed(2)},${r.top.toFixed(2)},${r.width.toFixed(2)},${r.height.toFixed(2)}`,
  });
  // 静止态连续校准超限时降级为无自激的被动多阈值观察器（不永久断连）：
  // 静止期间零重框、零定时轮询，一旦元素发生真实位移跨过任一阈值立即恢复逐帧精准追踪。
  const armPassiveFallback = (options, wakeOnlyWhenIntersecting = false) => {
    disconnectObservers();
    if (disposed || !element || element.isConnected === false) return;
    let isFirst = true;
    const cb = (entries) => {
      if (disposed || !entries || !entries.length) return;
      const ratio = entries[0].intersectionRatio;
      if (isFirst) {
        isFirst = false;
        if (wakeOnlyWhenIntersecting && ratio > 0) {
          consecutiveStaticRetries = 0;
          refresh(false, 1);
        }
        return;
      }
      if (wakeOnlyWhenIntersecting && ratio <= 0) return;
      consecutiveStaticRetries = 0;
      refresh(false, 1);
    };
    try {
      io = new IntersectionObserver(cb, options);
      io.observe(element);
    } catch (_e) {
      io = null;
    }
  };
  function refresh(skip, threshold) {
    if (disposed) return;
    disconnectObservers();
    if (!element || element.isConnected === false) return;
    const rect = element.getBoundingClientRect();
    const { left, top, width, height } = rect;
    const keys = readRectKeys(rect);
    const exactMoved = Boolean(lastExactRectKey) && keys.exact !== lastExactRectKey;
    const reportedMoved = Boolean(lastReportedRectKey) && keys.reported !== lastReportedRectKey;
    if (exactMoved) {
      consecutiveStaticRetries = 0;
    }
    const isInitial = !lastReportedRectKey;
    lastExactRectKey = keys.exact;
    lastReportedRectKey = keys.reported;
    if (!skip && (reportedMoved || isInitial)) {
      onMove();
    }
    if (!width || !height) {
      // 元素此刻没有尺寸（祖先 display:none 等）：优先用 ResizeObserver 事件唤醒，
      // 避免常驻 500ms 轮询；仅在无 ResizeObserver 时回退到有限重试。
      if (typeof ResizeObserver === "function") {
        try {
          zeroSizeRo = new ResizeObserver(() => {
            if (disposed) return;
            const r = element.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              consecutiveStaticRetries = 0;
              refresh(false, 1);
            }
          });
          zeroSizeRo.observe(element);
          return;
        } catch (_e) {
          zeroSizeRo = null;
        }
      }
      if (consecutiveStaticRetries < OBSERVE_MOVE_MAX_STATIC_RETRIES) {
        consecutiveStaticRetries += 1;
        timeoutId = setTimeout(() => refresh(true, 1), 500 * consecutiveStaticRetries);
      }
      return;
    }
    const rootMargin =
      `${-Math.floor(top)}px ${-Math.floor(root.clientWidth - (left + width))}px ` +
      `${-Math.floor(root.clientHeight - (top + height))}px ${-Math.floor(left)}px`;
    const th = Math.max(0, Math.min(1, threshold)) || 1;
    // 阈值极小（如 1e-7）时不得被固定 1e-4 容差吞掉。
    const eps = th < 1e-3 ? th / 2 : OBSERVE_MOVE_RATIO_EPSILON;
    let isFirst = true;
    const cb = (entries) => {
      if (disposed || !entries || !entries.length) return;
      const ratio = entries[0].intersectionRatio;
      if (Math.abs(ratio - th) > eps) {
        if (!isFirst) {
          const cur = element.getBoundingClientRect();
          const curKeys = readRectKeys(cur);
          if (curKeys.exact !== lastExactRectKey) {
            // 哪怕是亚像素起步/收尾（<0.5px）也必须立即重框，防止 IO 卡在阈值下方失明。
            consecutiveStaticRetries = 0;
            return refresh(false, 1);
          }
          consecutiveStaticRetries += 1;
          if (consecutiveStaticRetries <= OBSERVE_MOVE_MAX_STATIC_RETRIES) {
            return refresh(true, 1);
          }
          // 静止状态仍反复跌破阈值：降级为被动多阈值监听（永不永久自杀，且不再高频重框）。
          armPassiveFallback({ rootMargin, threshold: OBSERVE_MOVE_COARSE_THRESHOLDS }, false);
          return;
        }
        // 首帧就不等于目标比例：仅做阈值校准（skip=true，不触发虚假 onMove）。
        if (ratio === 0) {
          consecutiveStaticRetries += 1;
          if (consecutiveStaticRetries === 1) {
            timeoutId = setTimeout(() => refresh(true, 1e-7), 100);
          } else {
            // 确实在当前取景框外/离屏：切入基于默认视口的被动入屏监听，零轮询，
            // 元素后续移回视口任意新位置时立即恢复精准追踪。
            armPassiveFallback({ threshold: OBSERVE_MOVE_OFFSCREEN_THRESHOLDS }, true);
          }
          return;
        }
        consecutiveStaticRetries += 1;
        if (consecutiveStaticRetries > OBSERVE_MOVE_MAX_STATIC_RETRIES) {
          armPassiveFallback({ rootMargin, threshold: OBSERVE_MOVE_COARSE_THRESHOLDS }, false);
          return;
        }
        refresh(true, ratio);
      } else {
        // 正常收敛：重置静止重试计数，避免长会话跨时间偶发抖动单调累积。
        consecutiveStaticRetries = 0;
      }
      isFirst = false;
    };
    try {
      io = new IntersectionObserver(cb, { rootMargin, threshold: th });
      io.observe(element);
    } catch (_e) {
      io = null; // rootMargin 非法（元素在视口外很远）等情况：静默降级，靠其它触发源
    }
  }
  refresh(true, 1);
  return cleanup;
}

/** 纯函数：只判断容器本身此刻是否真画在屏幕上及其矩形，不判内部子覆盖层遮挡。
 *  供浏览器 chrome（代理/⋮/收藏等独立原生叠加视图）定位用：无论网页加载失败、卡加载、空态、
 *  共享标签选择卡还是弹窗让位，只要分栏视口容器本身在屏幕上，工具栏菜单就应该可打开。 */
export function probeSurfaceVisible(el) {
  if (!el || !el.isConnected || !isVisibleEl(el)) return HIDDEN_SURFACE;
  const r = el.getBoundingClientRect();
  if (!(r.width > 1 && r.height > 1)) return HIDDEN_SURFACE;
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return HIDDEN_SURFACE;
  const rect = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  return { onScreen: true, rect, rectKey: `${rect.x},${rect.y},${rect.width},${rect.height}` };
}

/** 订阅分栏视口容器自身的在屏状态与矩形（独立于网页视图让位/遮挡）。 */
export function useViewportSurfacePresence(surfaceRef, { active = true, refreshKey = null } = {}) {
  const [surface, setSurface] = useState(HIDDEN_SURFACE);
  const rafRef = useRef(0);

  const schedule = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const next = probeSurfaceVisible(surfaceRef.current);
      setSurface((prev) =>
        prev.onScreen === next.onScreen && prev.rectKey === next.rectKey ? prev : next,
      );
    });
  }, [surfaceRef]);

  useEffect(() => {
    if (!active) {
      setSurface(HIDDEN_SURFACE);
      return undefined;
    }
    const el = surfaceRef.current;
    if (!el) {
      setSurface(HIDDEN_SURFACE);
      return undefined;
    }
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    const io = new IntersectionObserver(schedule, { threshold: [0, 0.01, 1] });
    io.observe(el);
    const stopMove = observeMove(el, schedule);
    const onWin = () => schedule();
    window.addEventListener("resize", onWin);
    window.addEventListener("scroll", onWin, true);
    return () => {
      ro.disconnect();
      io.disconnect();
      stopMove();
      window.removeEventListener("resize", onWin);
      window.removeEventListener("scroll", onWin, true);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [active, surfaceRef, schedule]);

  useEffect(() => { if (active) schedule(); }, [active, refreshKey, schedule]);
  return surface;
}

/**
 * 订阅锚点的「该不该上屏 / 有没有被盖住 / 几何变没变」。
 *
 * @param anchorRef 视口占位元素的 ref（原生视图就贴在它的矩形上）
 * @param active    false 时停掉所有观察并直接报不可见（对话切走、跨机中继等场景没必要探测）
 * @param targetKey 锚点 DOM 可能卸载/重挂时的键（如共享标签选择卡切换），变化时重挂观察器
 * @returns {{ onScreen: boolean, occluded: boolean, rectKey: string }}
 *          rectKey 是锚点矩形的指纹，变了就说明该重新贴合原生视图（含纯平移）。
 */
export function useNativeViewportPresence(anchorRef, { active = true, refreshKey = null, targetKey = null } = {}) {
  const [presence, setPresence] = useState(HIDDEN);
  const rafRef = useRef(0);
  const occludedRef = useRef(false);
  const stuckSinceRef = useRef(0);
  const warnedRef = useRef(false);

  const schedule = useCallback(() => {
    if (rafRef.current) return; // 同一帧内多个信号合并成一次探测
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const next = probeAnchor(anchorRef.current);
      occludedRef.current = next.occluded;

      // 遮挡卡死告警：只在「持续被挡」时计时，正常开合菜单不会触发
      if (next.occluded) {
        if (!stuckSinceRef.current) stuckSinceRef.current = Date.now();
        else if (!warnedRef.current && Date.now() - stuckSinceRef.current > STUCK_WARN_MS) {
          warnedRef.current = true;
          try {
            console.warn(
              "[cobrowser] 视口被持续遮挡超过 3s，浏览器画面不会出现。压在上面的元素：",
              next.blocker,
            );
          } catch (_e) {}
        }
      } else {
        stuckSinceRef.current = 0;
        warnedRef.current = false;
      }

      setPresence((prev) =>
        prev.onScreen === next.onScreen && prev.occluded === next.occluded && prev.rectKey === next.rectKey
          ? prev
          : next,
      );
    });
  }, [anchorRef]);

  useEffect(() => {
    if (!active) {
      setPresence(HIDDEN);
      return undefined;
    }
    const el = anchorRef.current;
    if (!el) {
      setPresence(HIDDEN);
      return undefined;
    }

    schedule(); // 挂载时先测一次：默认值是「不可见」，不测就永远不上屏

    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    // display:none 时 IO 会报 isIntersecting:false（实测），与 RO 互为补充
    const io = new IntersectionObserver(schedule, { threshold: [0, 0.01, 1] });
    io.observe(el);
    // **只观察 body 的直接子节点**：portal 浮层都挂在这里；带 subtree 会被聊天流式输出打爆
    // （实测 2160 次 vs 0 次）
    const mo = new MutationObserver(schedule);
    mo.observe(document.body, { childList: true });
    // 纯平移只有它能发现（侧边栏 push 布局：位置变、尺寸不变，RO/IO 都不响）
    const stopMove = observeMove(el, schedule);

    const onWin = () => schedule();
    window.addEventListener("resize", onWin);
    window.addEventListener("scroll", onWin, true);
    // 就地渲染（不走 portal）的浮层：加号菜单、删除确认框这类 body MutationObserver 看不到，
    // 但它们几乎总是由点击/按键打开的，所以在输入之后补一次探测。
    const onInput = () => schedule();
    document.addEventListener("pointerdown", onInput, true);
    document.addEventListener("click", onInput, true);
    document.addEventListener("keydown", onInput, true);
    document.addEventListener("focusin", onInput, true);

    // 兜底轮询**只在被遮挡时跑**：浮层可能自己定时关掉（toast），那种情况没有任何事件通知我们。
    // 未被遮挡时不轮询，所以常态零开销。
    const tick = setInterval(() => {
      if (occludedRef.current) schedule();
    }, 400);

    return () => {
      ro.disconnect();
      io.disconnect();
      mo.disconnect();
      stopMove();
      clearInterval(tick);
      window.removeEventListener("resize", onWin);
      window.removeEventListener("scroll", onWin, true);
      document.removeEventListener("pointerdown", onInput, true);
      document.removeEventListener("click", onInput, true);
      document.removeEventListener("keydown", onInput, true);
      document.removeEventListener("focusin", onInput, true);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [active, anchorRef, schedule, targetKey]);

  // Selection can change without geometry or input events (new tab / programmatic focus).
  useEffect(() => { if (active) schedule(); }, [active, refreshKey, schedule]);
  return presence;
}
