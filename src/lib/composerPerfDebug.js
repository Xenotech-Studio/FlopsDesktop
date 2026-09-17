import { lsGet, lsSet, LS_KEYS } from "./localSettings.js";

/**
 * Composer 输入卡顿诊断：默认关闭、零成本。打开后采集三类样本——
 *  - 按键→上屏延迟（PerformanceObserver Event Timing，durationThreshold 已是浏览器允许的最小值
 *    16ms，故 count=0 不代表没打字，而是没有按键慢过 16ms；这本身就是有用信号，见 buildDiagnosticsText）
 *  - 全局 FPS（rAF 采样）
 *  - 机器/环境快照（GPU 特性状态、窗口缩放/最大化经主进程 IPC；会话规模由宿主 setContextSnapshot 上报）
 *
 * 所有样本环形缓冲存储（O(1) 写入，不在热路径里做 O(n) work），避免诊断本身成为新的卡顿源。
 * 用法：setComposerPerfDebugEnabled(true) 开启 → 用户正常操作一段时间 → buildDiagnosticsText() 取文本。
 */

const COMPOSER_SELECTOR = ".composer-field--slate";
const EVENT_DURATION_THRESHOLD_MS = 16; // Event Timing 规范允许的最小 durationThreshold
const MAX_KEY_SAMPLES = 1500;
const MAX_FPS_SAMPLES = 3600; // ~60s @ 60fps
const MAX_RECENT_KEYDOWNS = 60; // 用于把 EventTiming 样本与按键类型对上号的滑动窗口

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

function formatLatencyStats(stats) {
  if (!stats || stats.count === 0) return "无样本（count=0）";
  return `count=${stats.count} p50=${fmtMs(stats.p50)} p95=${fmtMs(stats.p95)} max=${fmtMs(stats.max)}`;
}

function formatFpsStats(stats) {
  if (!stats || stats.count === 0) return "无样本（count=0）";
  return `count=${stats.count} p50=${fmtFps(stats.p50)} p5(差桢尾部)=${fmtFps(stats.p5)} min=${fmtFps(stats.min)} max=${fmtFps(stats.max)}`;
}

// ---- 模块内部状态 ----

let enabled = false;
let sessionStartedAt = null;
let streamingActive = false;
let imeComposing = false;
let keydownTotalCount = 0;

const keyLatencyBuf = createRingBuffer(MAX_KEY_SAMPLES);
const fpsBuf = createRingBuffer(MAX_FPS_SAMPLES);
const recentKeydownsBuf = createRingBuffer(MAX_RECENT_KEYDOWNS);

/** 由宿主（ChatConversationPanel / ChatTab / index.js）按需上报，仅用于诊断文本展示，不参与采样热路径 */
let contextSnapshot = {};

function isNodeInComposer(node) {
  return Boolean(node && typeof node.closest === "function" && node.closest(COMPOSER_SELECTOR));
}

function findKeyTagForEntry(startTime) {
  let best = null;
  let bestDelta = 4; // ms 容差：event.timeStamp 与 PerformanceEventTiming.startTime 同一时间线
  for (const k of recentKeydownsBuf.toArray()) {
    const d = Math.abs(k.ts - startTime);
    if (d <= bestDelta) {
      best = k;
      bestDelta = d;
    }
  }
  return best ? best.key : "unknown";
}

function handleEventTimingEntry(entry) {
  if (entry.name !== "keydown" && entry.name !== "keyup" && entry.name !== "keypress" && entry.name !== "input") {
    return;
  }
  const inComposer = isNodeInComposer(entry.target) || findKeyTagForEntry(entry.startTime) !== "unknown";
  keyLatencyBuf.push({
    duration: entry.duration,
    inComposer,
    isStreaming: streamingActive,
    isIme: imeComposing,
    keyType: inComposer ? findKeyTagForEntry(entry.startTime) : "n/a",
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
    recentKeydownsBuf.push({ ts: e.timeStamp, key: classifyKey(e.key) });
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
    keyLatencyBuf.clear();
    fpsBuf.clear();
    recentKeydownsBuf.clear();
    startEventTimingObserver();
    startGlobalKeydownListener();
    startFpsLoop();
  } else {
    stopEventTimingObserver();
    stopGlobalKeydownListener();
    stopFpsLoop();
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
    },
    fps: {
      overall: computeStats(fpsSamples.map((s) => s.fps)),
      streaming: fpsFiltered((s) => s.isStreaming),
      idle: fpsFiltered((s) => !s.isStreaming),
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
  lines.push("");
  lines.push("[FPS]（全局 rAF 采样，越低越卡）");
  lines.push(`  总体：${formatFpsStats(report.fps.overall)}`);
  lines.push(`  流式生成中：${formatFpsStats(report.fps.streaming)}`);
  lines.push(`  非流式：${formatFpsStats(report.fps.idle)}`);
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
