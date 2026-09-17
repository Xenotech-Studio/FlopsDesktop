import { lsGet, lsSet, LS_KEYS } from "./localSettings.js";

/**
 * Composer 输入卡顿诊断：默认关闭、零成本。打开后采集——
 *  - 按键→上屏延迟（PerformanceObserver Event Timing，durationThreshold 已是浏览器允许的最小值
 *    16ms，故 count=0 不代表没打字，而是没有按键慢过 16ms；这本身就是有用信号，见 buildDiagnosticsText）
 *    每条样本额外拆出 jsDurationMs（本次按键触发的同步 JS 任务耗时：Slate 模型更新 + React 状态
 *    提交，用 window 捕获阶段监听器起计时、queueMicrotask 收尾——微任务保证在同一 task 内全部
 *    同步/微任务批处理的 React 更新都已提交之后才运行，不依赖具体是哪条更新通道）；
 *    duration - jsDurationMs 近似「JS 之后、上屏之前」的布局/绘制/合成耗时，用来分清是我们的
 *    JS/React 慢还是合成器/GPU 慢。
 *  - 全局 FPS（rAF 采样）+ 主线程长任务（Long Tasks API，固定 50ms 阈值，分「偶发大阻塞」还是
 *    FPS 一直上不去的「持续小开销」）
 *  - IME 组合期间的放大倍数：compositionupdate 原生事件计数（分母，不经 Event Timing——那些事件
 *    多半 <16ms 会被阈值滤掉）对比 composer 自己 onChange 实际触发次数（分子，由 MiniSlateComposer
 *    的 reportChange 调用 noteComposerOnChange 上报），拿到「打一个词，我们的状态更新触发了几次」
 *    的实测比例，而不是只信代码读出来的判断。
 *  - 渲染进程 CPU/内存（主进程 app.getAppMetrics() 轻量轮询，2s 一次，仅在开关打开时跑）
 *  - 机器/环境快照（GPU 特性状态、GPU 子进程崩溃次数、窗口缩放/最大化经主进程 IPC；会话规模由
 *    宿主 setContextSnapshot 上报）
 *
 * 所有样本环形缓冲存储（O(1) 写入，不在热路径里做 O(n) work），避免诊断本身成为新的卡顿源。
 * 用法：setComposerPerfDebugEnabled(true) 开启 → 用户正常操作一段时间 → buildDiagnosticsText() 取文本。
 */

const COMPOSER_SELECTOR = ".composer-field--slate";
const EVENT_DURATION_THRESHOLD_MS = 16; // Event Timing 规范允许的最小 durationThreshold
const MAX_KEY_SAMPLES = 1500;
const MAX_FPS_SAMPLES = 3600; // ~60s @ 60fps
const MAX_RECENT_KEYDOWNS = 60; // 用于把 EventTiming 样本与按键类型/jsDurationMs 对上号的滑动窗口
const MAX_LONGTASK_SAMPLES = 500;
const MAX_APP_METRICS_SAMPLES = 90; // 2s 一次，约 3 分钟
const APP_METRICS_POLL_MS = 2000;
const LONGTASK_NEAR_KEYDOWN_MS = 500; // 长任务 startTime 与最近一次 composer 按键的容差

function createRingBuffer(capacity) {
  const buf = new Array(capacity);
  let len = 0;
  let idx = 0;
  return {
    push(item) {
      buf[idx] = item;
      idx = (idx + 1) % capacity;
      if (len < capacity) len += 1;
    },
    toArray() {
      if (len < capacity) return buf.slice(0, len);
      return buf.slice(idx).concat(buf.slice(0, idx));
    },
    clear() {
      len = 0;
      idx = 0;
    },
    get length() {
      return len;
    },
  };
}

function classifyKey(key) {
  if (key === "Enter") return "enter";
  if (key === "Backspace" || key === "Delete") return "delete";
  if (key === " ") return "space";
  if (typeof key === "string" && key.length === 1) return "char";
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(key)) return "modifier";
  if (typeof key === "string" && key.startsWith("Arrow")) return "arrow";
  return "other";
}

function computeStats(values) {
  if (!values || values.length === 0) return { count: 0 };
  const sorted = values.slice().sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return {
    count: sorted.length,
    min: sorted[0],
    p5: pick(5),
    p50: pick(50),
    p95: pick(95),
    max: sorted[sorted.length - 1],
  };
}

function fmtMs(v) {
  return typeof v === "number" ? `${v.toFixed(1)}ms` : "-";
}

function fmtFps(v) {
  return typeof v === "number" ? v.toFixed(1) : "-";
}

function formatLatencyStats(stats, fmt = fmtMs) {
  if (!stats || stats.count === 0) return "无样本（count=0）";
  return `count=${stats.count} p50=${fmt(stats.p50)} p95=${fmt(stats.p95)} max=${fmt(stats.max)}`;
}

function formatFpsStats(stats) {
  if (!stats || stats.count === 0) return "无样本（count=0）";
  return `count=${stats.count} p50=${fmtFps(stats.p50)} p5(差桢尾部)=${fmtFps(stats.p5)} min=${fmtFps(stats.min)} max=${fmtFps(stats.max)}`;
}

function fmtPct(v) {
  return typeof v === "number" ? `${v.toFixed(1)}%` : "-";
}

function fmtMB(v) {
  return typeof v === "number" ? `${v.toFixed(0)}MB` : "-";
}

// ---- 模块内部状态 ----

let enabled = false;
let sessionStartedAt = null;
let streamingActive = false;
let imeComposing = false;
let keydownTotalCount = 0;
let imeCompositionUpdateCount = 0;
let composerOnChangeCount = 0;
let composerOnChangeDuringImeCount = 0;

const keyLatencyBuf = createRingBuffer(MAX_KEY_SAMPLES);
const fpsBuf = createRingBuffer(MAX_FPS_SAMPLES);
const recentKeydownsBuf = createRingBuffer(MAX_RECENT_KEYDOWNS);
const longTaskBuf = createRingBuffer(MAX_LONGTASK_SAMPLES);
const appMetricsBuf = createRingBuffer(MAX_APP_METRICS_SAMPLES);

/** 由宿主（ChatConversationPanel / ChatTab / index.js）按需上报，仅用于诊断文本展示，不参与采样热路径 */
let contextSnapshot = {};

function isNodeInComposer(node) {
  return Boolean(node && typeof node.closest === "function" && node.closest(COMPOSER_SELECTOR));
}

function findRecentKeydownForEntry(startTime) {
  let best = null;
  let bestDelta = 4; // ms 容差：event.timeStamp 与 PerformanceEventTiming.startTime 同一时间线
  for (const k of recentKeydownsBuf.toArray()) {
    const d = Math.abs(k.ts - startTime);
    if (d <= bestDelta) {
      best = k;
      bestDelta = d;
    }
  }
  return best;
}

function handleEventTimingEntry(entry) {
  if (entry.name !== "keydown" && entry.name !== "keyup" && entry.name !== "keypress" && entry.name !== "input") {
    return;
  }
  const matched = findRecentKeydownForEntry(entry.startTime);
  const inComposer = isNodeInComposer(entry.target) || Boolean(matched);
  keyLatencyBuf.push({
    duration: entry.duration,
    jsDurationMs: matched && typeof matched.jsDurationMs === "number" ? matched.jsDurationMs : null,
    inComposer,
    isStreaming: streamingActive,
    isIme: imeComposing,
    keyType: inComposer ? matched?.key || "unknown" : "n/a",
  });
}

let eventObserver = null;
function startEventTimingObserver() {
  if (eventObserver || typeof PerformanceObserver === "undefined") return;
  try {
    eventObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) handleEventTimingEntry(entry);
    });
    eventObserver.observe({ type: "event", durationThreshold: EVENT_DURATION_THRESHOLD_MS });
  } catch (_e) {
    eventObserver = null;
  }
}
function stopEventTimingObserver() {
  if (eventObserver) {
    try {
      eventObserver.disconnect();
    } catch (_e) {
      /* noop */
    }
  }
  eventObserver = null;
}

function onGlobalKeydownCapture(e) {
  try {
    if (!isNodeInComposer(e.target)) return;
    keydownTotalCount += 1;
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const record = { ts: e.timeStamp, key: classifyKey(e.key), jsDurationMs: null };
    recentKeydownsBuf.push(record);
    // 微任务：同一 task 内所有同步/微任务批处理的 React 更新都已提交之后才会运行（不管 React
    // 走的是同步 discrete flush 还是微任务 flush，都发生在本 task 的其余微任务之前），
    // 所以这里量到的是「这次按键触发的全部 JS 工作」，不只是 composer 自己那一小段。
    queueMicrotask(() => {
      record.jsDurationMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    });
  } catch (_e) {
    /* noop */
  }
}
function startGlobalKeydownListener() {
  if (typeof window === "undefined") return;
  window.addEventListener("keydown", onGlobalKeydownCapture, { capture: true, passive: true });
}
function stopGlobalKeydownListener() {
  if (typeof window === "undefined") return;
  window.removeEventListener("keydown", onGlobalKeydownCapture, { capture: true });
}

function onGlobalCompositionUpdateCapture(e) {
  try {
    if (!isNodeInComposer(e.target)) return;
    imeCompositionUpdateCount += 1;
  } catch (_e) {
    /* noop */
  }
}
function startGlobalCompositionListener() {
  if (typeof window === "undefined") return;
  window.addEventListener("compositionupdate", onGlobalCompositionUpdateCapture, { capture: true, passive: true });
}
function stopGlobalCompositionListener() {
  if (typeof window === "undefined") return;
  window.removeEventListener("compositionupdate", onGlobalCompositionUpdateCapture, { capture: true });
}

let rafId = null;
let lastFrameTs = null;
function fpsLoop(ts) {
  if (!enabled) {
    rafId = null;
    return;
  }
  if (lastFrameTs != null) {
    const delta = ts - lastFrameTs;
    if (delta > 0) {
      fpsBuf.push({ fps: 1000 / delta, isStreaming: streamingActive, isIme: imeComposing });
    }
  }
  lastFrameTs = ts;
  rafId = requestAnimationFrame(fpsLoop);
}
function startFpsLoop() {
  if (rafId != null || typeof requestAnimationFrame === "undefined") return;
  lastFrameTs = null;
  rafId = requestAnimationFrame(fpsLoop);
}
function stopFpsLoop() {
  if (rafId != null && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(rafId);
  rafId = null;
}

function isNearComposerKeydown(startTime) {
  for (const k of recentKeydownsBuf.toArray()) {
    if (Math.abs(k.ts - startTime) <= LONGTASK_NEAR_KEYDOWN_MS) return true;
  }
  return false;
}

let longTaskObserver = null;
function startLongTaskObserver() {
  if (longTaskObserver || typeof PerformanceObserver === "undefined") return;
  try {
    longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTaskBuf.push({
          duration: entry.duration,
          isStreaming: streamingActive,
          isIme: imeComposing,
          nearComposerKeydown: isNearComposerKeydown(entry.startTime),
        });
      }
    });
    longTaskObserver.observe({ type: "longtask" });
  } catch (_e) {
    longTaskObserver = null;
  }
}
function stopLongTaskObserver() {
  if (longTaskObserver) {
    try {
      longTaskObserver.disconnect();
    } catch (_e) {
      /* noop */
    }
  }
  longTaskObserver = null;
}

let appMetricsTimer = null;
/** getAppMetrics 不按 webContents id 精确标出"哪个 Tab 进程是主窗口"，多窗口/内建浏览器场景下
 *  按 type 汇总（同类进程求和）比挑第一条更诚实——本 app 通常只有一个主窗口在打字，其它 Tab
 *  类型进程（cobrowser 等）空闲时贡献接近 0，汇总值基本约等于主窗口那一个。 */
async function pollAppMetricsOnce() {
  try {
    if (typeof window === "undefined" || !window.flopsCore?.getAppMetrics) return;
    const list = await window.flopsCore.getAppMetrics();
    if (!Array.isArray(list)) return;
    const sumBy = (pred, pick) => list.filter(pred).reduce((s, p) => s + (Number(pick(p)) || 0), 0);
    const isTab = (p) => p.type === "Tab" || p.type === "Renderer";
    const isGpu = (p) => p.type === "GPU";
    const isBrowser = (p) => p.type === "Browser";
    appMetricsBuf.push({
      t: typeof performance !== "undefined" ? performance.now() : Date.now(),
      rendererCpuPct: sumBy(isTab, (p) => p.cpu?.percentCPUUsage),
      rendererMemMB: sumBy(isTab, (p) => p.memory?.workingSetSize) / 1024,
      gpuCpuPct: sumBy(isGpu, (p) => p.cpu?.percentCPUUsage),
      browserCpuPct: sumBy(isBrowser, (p) => p.cpu?.percentCPUUsage),
      tabProcessCount: list.filter(isTab).length,
    });
  } catch (_e) {
    /* noop：拿不到就跳过这一拍，不影响下一拍 */
  }
}
function startAppMetricsPolling() {
  if (appMetricsTimer != null || typeof window === "undefined") return;
  pollAppMetricsOnce();
  appMetricsTimer = setInterval(pollAppMetricsOnce, APP_METRICS_POLL_MS);
}
function stopAppMetricsPolling() {
  if (appMetricsTimer != null) clearInterval(appMetricsTimer);
  appMetricsTimer = null;
}

// ---- 对外 API ----

export function isComposerPerfDebugEnabled() {
  return enabled;
}

export function setComposerPerfDebugEnabled(next) {
  const value = Boolean(next);
  if (value === enabled) return;
  enabled = value;
  lsSet(LS_KEYS.composerPerfDebugEnabled, value);
  if (enabled) {
    sessionStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    keydownTotalCount = 0;
    imeCompositionUpdateCount = 0;
    composerOnChangeCount = 0;
    composerOnChangeDuringImeCount = 0;
    keyLatencyBuf.clear();
    fpsBuf.clear();
    recentKeydownsBuf.clear();
    longTaskBuf.clear();
    appMetricsBuf.clear();
    startEventTimingObserver();
    startGlobalKeydownListener();
    startGlobalCompositionListener();
    startFpsLoop();
    startLongTaskObserver();
    startAppMetricsPolling();
  } else {
    stopEventTimingObserver();
    stopGlobalKeydownListener();
    stopGlobalCompositionListener();
    stopFpsLoop();
    stopLongTaskObserver();
    stopAppMetricsPolling();
  }
}

/** 启动时读取持久化开关（跨重启保持采样状态，方便用户"打开开关→重启应用→复现问题→导出"）。 */
export function initComposerPerfDebugFromStorage() {
  try {
    const v = lsGet(LS_KEYS.composerPerfDebugEnabled, false);
    if (v === true || v === "true") setComposerPerfDebugEnabled(true);
  } catch (_e) {
    /* noop */
  }
}

/** MiniSlateComposer 的 onCompositionStart/onCompositionEnd 调用；enabled=false 时是一次廉价赋值。 */
export function setImeComposing(v) {
  imeComposing = Boolean(v);
}

/** ChatConversationPanel 在 isActive 面板的 loading 变化时调用，标记"当前是否有生成在流式输出"。 */
export function setStreamingActive(v) {
  streamingActive = Boolean(v);
}

/** MiniSlateComposer 的 reportChange（每键必调）调用一次：只是两个计数器自增，O(1)，
 *  enabled=false 时也是一次廉价判断，不额外分支。用来实测"IME 组合期间我们的状态更新触发了几次"
 *  ——对比 compositionupdate 原生事件计数，能不能证实"输入法候选阶段放大渲染次数"这个猜想。 */
export function noteComposerOnChange(isImeComposing) {
  composerOnChangeCount += 1;
  if (isImeComposing) composerOnChangeDuringImeCount += 1;
}

/** 宿主上报会话规模上下文（消息数/tab 数/后台任务数），仅用于诊断文本展示。 */
export function setContextSnapshot(partial) {
  if (!partial || typeof partial !== "object") return;
  contextSnapshot = { ...contextSnapshot, ...partial };
}

export function getComposerPerfReport() {
  const allSamples = keyLatencyBuf.toArray();
  const composerSamples = allSamples.filter((s) => s.inComposer);
  const byKeyTypeCounts = {};
  for (const s of composerSamples) byKeyTypeCounts[s.keyType] = (byKeyTypeCounts[s.keyType] || 0) + 1;

  const fpsSamples = fpsBuf.toArray();
  const fpsFiltered = (pred) => computeStats(fpsSamples.filter(pred).map((s) => s.fps));

  // jsDurationMs 只在对应的 microtask 已经回填时才有值（几乎总是——PerformanceObserver 的
  // event 回调本身要等到上屏后才派发，比 microtask 晚得多），没回填的样本不计入这个细分。
  const withJs = composerSamples.filter((s) => typeof s.jsDurationMs === "number");
  const paintPipelineValues = withJs.map((s) => Math.max(0, s.duration - s.jsDurationMs));

  const longTaskSamples = longTaskBuf.toArray();
  const longTaskDurations = longTaskSamples.map((s) => s.duration);
  const longTaskNearComposer = longTaskSamples.filter((s) => s.nearComposerKeydown);

  const appMetricsSamples = appMetricsBuf.toArray();

  return {
    sampledSeconds:
      sessionStartedAt != null
        ? Math.round(((typeof performance !== "undefined" ? performance.now() : Date.now()) - sessionStartedAt) / 1000)
        : 0,
    keydownTotalCount,
    keyLatency: {
      overall: computeStats(composerSamples.map((s) => s.duration)),
      streaming: computeStats(composerSamples.filter((s) => s.isStreaming).map((s) => s.duration)),
      idle: computeStats(composerSamples.filter((s) => !s.isStreaming).map((s) => s.duration)),
      ime: computeStats(composerSamples.filter((s) => s.isIme).map((s) => s.duration)),
      byKeyType: byKeyTypeCounts,
      jsPortion: computeStats(withJs.map((s) => s.jsDurationMs)),
      paintPipelinePortion: computeStats(paintPipelineValues),
      jsSampleCount: withJs.length,
    },
    fps: {
      overall: computeStats(fpsSamples.map((s) => s.fps)),
      streaming: fpsFiltered((s) => s.isStreaming),
      idle: fpsFiltered((s) => !s.isStreaming),
    },
    longTask: {
      count: longTaskSamples.length,
      totalBlockingMs: longTaskDurations.reduce((a, b) => a + b, 0),
      stats: computeStats(longTaskDurations),
      nearComposerKeydownCount: longTaskNearComposer.length,
    },
    ime: {
      compositionUpdateCount: imeCompositionUpdateCount,
      onChangeDuringImeCount: composerOnChangeDuringImeCount,
      onChangeTotalCount: composerOnChangeCount,
    },
    appMetrics: {
      sampleCount: appMetricsSamples.length,
      rendererCpuPct: computeStats(appMetricsSamples.map((s) => s.rendererCpuPct).filter((v) => typeof v === "number")),
      gpuCpuPct: computeStats(appMetricsSamples.map((s) => s.gpuCpuPct).filter((v) => typeof v === "number")),
      rendererMemMB: computeStats(appMetricsSamples.map((s) => s.rendererMemMB).filter((v) => typeof v === "number")),
      lastTabProcessCount: appMetricsSamples.length > 0 ? appMetricsSamples[appMetricsSamples.length - 1].tabProcessCount : null,
    },
  };
}

/** 主进程侧机器快照（GPU 特性/窗口状态）+ 渲染进程侧环境信息，异步（GPU 信息经 IPC 取）。 */
export async function buildMachineSnapshot() {
  const nav = typeof navigator !== "undefined" ? navigator : {};
  const scr = typeof screen !== "undefined" ? screen : {};
  let ipcDiag = null;
  try {
    if (typeof window !== "undefined" && window.flopsCore?.getMachineDiagSnapshot) {
      ipcDiag = await window.flopsCore.getMachineDiagSnapshot();
    }
  } catch (e) {
    ipcDiag = { error: String(e?.message || e) };
  }
  return {
    platform: nav.platform || "",
    userAgent: nav.userAgent || "",
    hardwareConcurrency: nav.hardwareConcurrency ?? null,
    deviceMemoryGB: nav.deviceMemory ?? null,
    devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio : null,
    screen: { width: scr.width, height: scr.height, availWidth: scr.availWidth, availHeight: scr.availHeight },
    innerSize: typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : null,
    visibilityState: typeof document !== "undefined" ? document.visibilityState : null,
    ipc: ipcDiag,
  };
}

/** 「复制诊断信息」按钮用：纯文本，非技术用户可直接粘贴发回；不走 flops-diag blob（那套是给加密对话钥匙用的，这里没有任何用户内容需要加密）。 */
export async function buildComposerDiagnosticsText() {
  const report = getComposerPerfReport();
  const machine = await buildMachineSnapshot();
  const lines = [];
  lines.push("Flops composer 性能诊断 v1");
  lines.push(`导出时间：${new Date().toISOString()}`);
  lines.push(`采样时长：约 ${report.sampledSeconds}s；composer 内按键共 ${report.keydownTotalCount} 次`);
  lines.push("");
  lines.push("[按键→上屏延迟]（composer 内，Event Timing API；硬性下限 16ms，count=0 代表没有按键慢过 16ms，本身也是信号）");
  lines.push(`  总体：${formatLatencyStats(report.keyLatency.overall)}`);
  lines.push(`  流式生成中：${formatLatencyStats(report.keyLatency.streaming)}`);
  lines.push(`  非流式：${formatLatencyStats(report.keyLatency.idle)}`);
  lines.push(`  IME 组合提交：${formatLatencyStats(report.keyLatency.ime)}`);
  const keyTypeStr =
    Object.keys(report.keyLatency.byKeyType).length > 0
      ? Object.entries(report.keyLatency.byKeyType)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")
      : "（无慢按键样本）";
  lines.push(`  慢按键类型分布：${keyTypeStr}`);
  lines.push(
    `  拆分「我们的 JS/React」vs「之后的布局绘制合成」（仅对上面这些 ≥16ms 的慢样本拆，` +
      `样本数 ${report.keyLatency.jsSampleCount}）：`,
  );
  lines.push(`    JS/React 部分：${formatLatencyStats(report.keyLatency.jsPortion)}`);
  lines.push(`    之后的布局/绘制/合成部分：${formatLatencyStats(report.keyLatency.paintPipelinePortion)}`);
  lines.push("");
  lines.push("[FPS]（全局 rAF 采样，越低越卡）");
  lines.push(`  总体：${formatFpsStats(report.fps.overall)}`);
  lines.push(`  流式生成中：${formatFpsStats(report.fps.streaming)}`);
  lines.push(`  非流式：${formatFpsStats(report.fps.idle)}`);
  lines.push("");
  lines.push("[主线程长任务]（Long Tasks API，固定 ≥50ms 才算一次；越多说明越接近「偶发大阻塞」而不是「持续小开销」）");
  lines.push(
    `  次数=${report.longTask.count} 累计阻塞=${report.longTask.totalBlockingMs.toFixed(0)}ms ` +
      `${formatLatencyStats(report.longTask.stats)}`,
  );
  lines.push(`  其中发生在 composer 按键附近(±${LONGTASK_NEAR_KEYDOWN_MS}ms)：${report.longTask.nearComposerKeydownCount} 次`);
  lines.push("");
  lines.push("[IME 组合放大倍数]（中文等输入法候选阶段，我们的状态更新到底触发了几次）");
  lines.push(`  compositionupdate 原生事件：${report.ime.compositionUpdateCount} 次`);
  lines.push(
    `  composer 自己 onChange 触发：组合态中 ${report.ime.onChangeDuringImeCount} 次` +
      `（全程共 ${report.ime.onChangeTotalCount} 次）`,
  );
  lines.push("");
  lines.push("[渲染进程 CPU/内存]（主进程 app.getAppMetrics() 每 2s 轮询一次；CPU% 单核=100%，多核可超 100%）");
  lines.push(
    `  Tab 进程 CPU：${formatLatencyStats(report.appMetrics.rendererCpuPct, fmtPct)}` +
      `（进程数 ${report.appMetrics.lastTabProcessCount ?? "-"}）`,
  );
  lines.push(`  GPU 进程 CPU：${formatLatencyStats(report.appMetrics.gpuCpuPct, fmtPct)}`);
  lines.push(`  Tab 进程内存：${formatLatencyStats(report.appMetrics.rendererMemMB, fmtMB)}`);
  lines.push("");
  lines.push("[机器/环境]");
  lines.push(`  平台：${machine.platform}`);
  lines.push(`  UA：${machine.userAgent}`);
  lines.push(`  CPU 核心数：${machine.hardwareConcurrency ?? "-"}`);
  lines.push(`  内存(近似 GB)：${machine.deviceMemoryGB ?? "-"}`);
  lines.push(`  devicePixelRatio：${machine.devicePixelRatio}`);
  lines.push(
    `  屏幕：${machine.screen.width}x${machine.screen.height}（可用 ${machine.screen.availWidth}x${machine.screen.availHeight}）`,
  );
  lines.push(`  窗口内容区：${machine.innerSize?.width}x${machine.innerSize?.height}`);
  lines.push(`  页面可见性：${machine.visibilityState}`);
  if (machine.ipc && !machine.ipc.error) {
    lines.push(
      `  A/B 对比开关：${machine.ipc.forceDisableGpuAccel ? "当前已【禁用】硬件加速（对比模式）" : "当前【未】禁用（正常模式）"}`,
    );
    lines.push(`  窗口最大化：${machine.ipc.window?.isMaximized}`);
    lines.push(`  全屏：${machine.ipc.window?.isFullScreen}`);
    lines.push(`  页面缩放系数：${machine.ipc.window?.zoomFactor}`);
    lines.push(`  本次运行 GPU 子进程崩溃/异常退出次数：${machine.ipc.gpuProcessGoneCount ?? "-"}`);
    lines.push("  GPU 硬件加速特性状态：");
    const fs = machine.ipc.gpuFeatureStatus || {};
    const fsKeys = Object.keys(fs);
    if (fsKeys.length === 0) lines.push("    （取不到）");
    for (const k of fsKeys) lines.push(`    - ${k}: ${fs[k]}`);
    if (machine.ipc.gpuBasicInfo) {
      lines.push(`  GPU 基本信息：${JSON.stringify(machine.ipc.gpuBasicInfo)}`);
    }
  } else {
    lines.push(`  （未取到主进程 GPU/窗口信息${machine.ipc?.error ? `：${machine.ipc.error}` : ""}）`);
  }
  lines.push("");
  lines.push("[会话状态]");
  lines.push(`  当前对话消息数：${contextSnapshot.activeConversationMessageCount ?? "-"}`);
  lines.push(`  打开的对话 tab 数：${contextSnapshot.openTabCount ?? "-"}`);
  lines.push(`  后台任务数：${contextSnapshot.backgroundTaskCount ?? "-"}`);
  return lines.join("\n");
}
