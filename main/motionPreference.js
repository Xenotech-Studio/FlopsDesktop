"use strict";

/**
 * 桌面端「界面动画」三档偏好控制器（零 webContents.debugger 架构）：
 *   - "all"    : 保留所有动画（默认）。即使操作系统开启了「减少动态效果 / 关闭动画效果」
 *                （如 Windows 远程桌面或性能选项默认状态），桌面应用内仍保留完整动效。
 *   - "system" : 跟随系统。完全遵循操作系统的 prefers-reduced-motion 设置，并实时响应系统变更。
 *   - "reduce" : 减少动画。即使操作系统未开启减少动画，也在桌面应用内强制启用 reduced-motion。
 *
 * 架构安全原则：
 *   1. 绝不 attach `webContents.debugger`、绝不发送 CDP `Emulation.setEmulatedMedia`：
 *      - 与任意外部 CDP 消费者 / 自动化探针 / DevTools Rendering 面板零冲突、零相互覆盖；
 *      - 绝不泄漏到主/辅窗内嵌的跨源第三方 `<iframe>`（如 WebPageEditor / PaperEditor / AppView）；
 *      - 绝不触碰内建浏览器第三方网页 `WebContentsView`，也不修改任何操作系统设置。
 *   2. 仅作用于显式注册的桌面应用 UI WebContents 顶层文档：
 *      - 通过 IPC 推送（`core:settings:motionPreferenceChanged`）+ 顶层文档幂等同步脚本
 *        设置 `html[data-motion-mode]` 与 `html[data-motion="full"|"reduce"]`，并仅在桌面 UI
 *        顶层窗口内按需适配 `matchMedia('(prefers-reduced-motion: ...)')`；
 *      - 所有读写与同步结果均诚实上报，不静默吞错；使用单调递增 seq 防止快速切换竞态。
 */

const MOTION_MODES = Object.freeze(["all", "system", "reduce"]);
const MOTION_MODE_DEFAULT = "all";
const MOTION_CHANGED_IPC_CHANNEL = "core:settings:motionPreferenceChanged";
const APPLY_TIMEOUT_MS = 1500;

function normalizeMotionMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return MOTION_MODES.includes(v) ? v : MOTION_MODE_DEFAULT;
}

function isReducedMotionEffectiveForMode(mode, systemPreferences = null) {
  const normalized = normalizeMotionMode(mode);
  if (normalized === "all") return false;
  if (normalized === "reduce") return true;
  try {
    const anim =
      systemPreferences && typeof systemPreferences.getAnimationSettings === "function"
        ? systemPreferences.getAnimationSettings()
        : null;
    return Boolean(anim && anim.prefersReducedMotion);
  } catch (_e) {
    return false;
  }
}

function resolveEffectiveMotionForMode(mode, systemPreferences = null) {
  return isReducedMotionEffectiveForMode(mode, systemPreferences) ? "reduce" : "full";
}

function isWebContentsAlive(wc) {
  if (!wc || typeof wc !== "object") return false;
  if (typeof wc.isDestroyed === "function") {
    try {
      if (wc.isDestroyed()) return false;
    } catch (_e) {
      return false;
    }
  }
  return typeof wc.executeJavaScript === "function" || typeof wc.send === "function";
}

function hasLoadedUrl(wc) {
  if (!wc || typeof wc.getURL !== "function") return true;
  try {
    const u = String(wc.getURL() || "").trim();
    return Boolean(u && u !== "about:blank");
  } catch (_e) {
    return false;
  }
}

/**
 * 顶层桌面 UI 文档的轻量幂等同步脚本：
 * - 若页面已挂载完整的 `window.__flopsApplyMotionPreference`（React 入口 / motionPreferenceRuntime），
 *   直接委托给它；
 * - 否则（独立 bridge HTML 窗口如 HUD / cursor / agent-activity / passwords / webauthn / aux-drag-preview 等），
 *   安装幂等的顶层 `data-motion-mode` / `data-motion` 与仅限 `prefers-reduced-motion` 的 `matchMedia` 封装，
 *   不干扰任何其他媒体查询，也不会波及跨源 iframe。
 */
function buildDocumentMotionSyncScript(mode) {
  const safeMode = normalizeMotionMode(mode);
  return `(() => {
    const mode = ${JSON.stringify(safeMode)};
    if (typeof window.__flopsApplyMotionPreference === "function") {
      return window.__flopsApplyMotionPreference(mode);
    }
    const root = document.documentElement;
    if (!root) return { ok: false, reason: "no-document-element" };
    const PRM_RE = /^\\(\\s*prefers-reduced-motion\\s*:\\s*(reduce|no-preference)\\s*\\)$/i;
    if (!window.__flopsBridgeMotionState) {
      const origMM = typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : null;
      const nativeReduceMq = origMM ? origMM("(prefers-reduced-motion: reduce)") : null;
      const listeners = new Set();
      const st = {
        mode: "all",
        reduced: false,
        origMM,
        nativeReduceMq,
        listeners,
        notify() {
          for (const fn of [...listeners]) {
            try { fn(st.reduced, st.mode); } catch (_e) {}
          }
        },
        apply(nextMode) {
          const m = nextMode === "all" || nextMode === "system" || nextMode === "reduce" ? nextMode : "all";
          const prevReduced = st.reduced;
          st.mode = m;
          const nativeReduced = Boolean(st.nativeReduceMq && st.nativeReduceMq.matches);
          st.reduced = m === "reduce" ? true : m === "all" ? false : nativeReduced;
          root.dataset.motionMode = m;
          root.dataset.motion = st.reduced ? "reduce" : "full";
          if (prevReduced !== st.reduced) st.notify();
          return { ok: true, mode: m, effectiveMotion: root.dataset.motion };
        },
        reset() {
          delete root.dataset.motionMode;
          delete root.dataset.motion;
          return { ok: true };
        },
      };
      if (nativeReduceMq) {
        const onNativeChange = () => {
          if (st.mode === "system") st.apply("system");
        };
        if (typeof nativeReduceMq.addEventListener === "function") {
          nativeReduceMq.addEventListener("change", onNativeChange);
        } else if (typeof nativeReduceMq.addListener === "function") {
          nativeReduceMq.addListener(onNativeChange);
        }
      }
      if (origMM) {
        window.matchMedia = function flopsBridgeMatchMedia(query) {
          const match = typeof query === "string" ? query.trim().match(PRM_RE) : null;
          if (!match) return origMM(query);
          const wantReduce = match[1].toLowerCase() === "reduce";
          const ownListeners = new Set();
          const mql = {
            media: query,
            get matches() { return wantReduce ? st.reduced : !st.reduced; },
            onchange: null,
            addEventListener(type, fn) { if (type === "change" && typeof fn === "function") ownListeners.add(fn); },
            removeEventListener(type, fn) { if (type === "change") ownListeners.delete(fn); },
            addListener(fn) { if (typeof fn === "function") ownListeners.add(fn); },
            removeListener(fn) { ownListeners.delete(fn); },
            dispatchEvent(ev) {
              for (const fn of [...ownListeners]) { try { fn.call(mql, ev); } catch (_e) {} }
              if (typeof mql.onchange === "function") { try { mql.onchange.call(mql, ev); } catch (_e) {} }
              return true;
            },
          };
          listeners.add(() => {
            const ev = { type: "change", media: query, matches: mql.matches };
            mql.dispatchEvent(ev);
          });
          return mql;
        };
      }
      window.__flopsBridgeMotionState = st;
      window.__flopsApplyMotionPreference = (m) => st.apply(m);
      window.__flopsResetMotionPreference = () => st.reset();
    }
    return window.__flopsApplyMotionPreference(mode);
  })()`;
}

function buildDocumentMotionResetScript() {
  return `(() => {
    if (typeof window.__flopsResetMotionPreference === "function") {
      return window.__flopsResetMotionPreference();
    }
    const root = document.documentElement;
    if (root) {
      delete root.dataset.motionMode;
      delete root.dataset.motion;
    }
    return { ok: true };
  })()`;
}

function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer = null;
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };
    timer = setTimeout(() => done({ ok: false, timedOut: true, error: `apply timeout (${timeoutMs}ms)` }), timeoutMs);
    Promise.resolve(promise).then(
      (val) => done(val),
      (err) => done({ ok: false, error: err && err.message ? err.message : String(err) }),
    );
  });
}

function createMotionPreferenceController({
  initialMode = MOTION_MODE_DEFAULT,
  systemPreferences = null,
  applyTimeoutMs = APPLY_TIMEOUT_MS,
} = {}) {
  let currentMode = normalizeMotionMode(initialMode);
  let modeSeq = 0;
  const tracked = new Map(); // wc -> entry

  async function applyToEntry(entry, { waitForResult = false } = {}) {
    if (!entry || entry.disposed) return { ok: true, skipped: true };
    const wc = entry.wc;
    if (!isWebContentsAlive(wc)) {
      cleanupWebContents(wc);
      return { ok: true, skipped: true };
    }

    const modeSnapshot = currentMode;
    const seqSnapshot = modeSeq;
    const gen = ++entry.gen;
    let ipcFailedError = "";

    // 1. Push via IPC channel for preload/React consumers
    if (typeof wc.send === "function") {
      try {
        wc.send(MOTION_CHANGED_IPC_CHANNEL, {
          motionPreference: modeSnapshot,
          seq: seqSnapshot,
        });
      } catch (err) {
        ipcFailedError = err && err.message ? err.message : String(err);
      }
    }

    // 2. Push directly to top-level document for all desktop windows (including bridge HTMLs without React)
    if (typeof wc.executeJavaScript !== "function") {
      return ipcFailedError ? { ok: false, error: ipcFailedError } : { ok: true };
    }

    if (!hasLoadedUrl(wc)) {
      // Unloaded / pre-navigation window: dom-ready / did-finish-load will apply once loaded
      return { ok: true, deferred: true };
    }

    const execWork = Promise.resolve()
      .then(() => {
        if (entry.disposed || entry.gen !== gen || !isWebContentsAlive(wc)) {
          return { ok: true, stale: true };
        }
        return wc.executeJavaScript(buildDocumentMotionSyncScript(modeSnapshot), false);
      })
      .then(
        (res) => {
          if (res && res.ok === false) {
            return { ok: false, error: String(res.reason || res.error || "apply returned ok:false") };
          }
          return ipcFailedError ? { ok: false, error: ipcFailedError } : { ok: true };
        },
        (err) => {
          if (!isWebContentsAlive(wc) || entry.disposed) return { ok: true, stale: true };
          return { ok: false, error: err && err.message ? err.message : String(err) };
        },
      );

    if (!waitForResult) {
      void execWork;
      return { ok: true };
    }
    return withTimeout(execWork, applyTimeoutMs);
  }

  function cleanupWebContents(wc) {
    const entry = tracked.get(wc);
    if (!entry) return;
    entry.disposed = true;
    tracked.delete(wc);
    for (const [emitter, event, fn] of entry.listeners) {
      try {
        if (emitter && typeof emitter.removeListener === "function") {
          emitter.removeListener(event, fn);
        }
      } catch (_e) {}
    }
    entry.listeners.length = 0;
  }

  function registerWebContents(wc) {
    if (!isWebContentsAlive(wc)) return false;
    if (tracked.has(wc)) {
      void applyToEntry(tracked.get(wc), { waitForResult: false });
      return true;
    }

    const entry = {
      wc,
      gen: 0,
      disposed: false,
      listeners: [],
    };
    tracked.set(wc, entry);

    const bind = (emitter, event, fn) => {
      if (!emitter || typeof emitter.on !== "function") return;
      emitter.on(event, fn);
      entry.listeners.push([emitter, event, fn]);
    };

    bind(wc, "dom-ready", () => {
      if (entry.disposed) return;
      void applyToEntry(entry, { waitForResult: false });
    });
    bind(wc, "did-finish-load", () => {
      if (entry.disposed) return;
      void applyToEntry(entry, { waitForResult: false });
    });
    bind(wc, "destroyed", () => {
      cleanupWebContents(wc);
    });

    if (hasLoadedUrl(wc)) {
      void applyToEntry(entry, { waitForResult: false });
    }
    return true;
  }

  function unregisterWebContents(wc) {
    const entry = tracked.get(wc);
    if (!entry) return;
    cleanupWebContents(wc);
    if (isWebContentsAlive(wc) && typeof wc.executeJavaScript === "function" && hasLoadedUrl(wc)) {
      try {
        void Promise.resolve(wc.executeJavaScript(buildDocumentMotionResetScript(), false)).catch(() => {});
      } catch (_e) {}
    }
  }

  function getMode() {
    return currentMode;
  }

  function getSeq() {
    return modeSeq;
  }

  function isReducedMotionEffective() {
    return isReducedMotionEffectiveForMode(currentMode, systemPreferences);
  }

  function getEffectiveMotion() {
    return resolveEffectiveMotionForMode(currentMode, systemPreferences);
  }

  async function setMode(nextMode) {
    currentMode = normalizeMotionMode(nextMode);
    const seq = ++modeSeq;
    const entries = [...tracked.values()];
    const results = await Promise.all(
      entries.map((entry) => applyToEntry(entry, { waitForResult: true })),
    );
    let appliedCount = 0;
    let failedCount = 0;
    const errors = [];
    for (const r of results) {
      if (!r || r.skipped || r.stale) continue;
      if (r.ok === false) {
        failedCount += 1;
        if (r.error) errors.push(r.error);
      } else {
        appliedCount += 1;
      }
    }
    return {
      ok: failedCount === 0,
      seq,
      motionPreference: currentMode,
      effectiveMotion: getEffectiveMotion(),
      effectiveReducedMotion: isReducedMotionEffective(),
      appliedCount,
      failedCount,
      ...(errors.length ? { error: errors[0], errors } : {}),
    };
  }

  function getTrackedCount() {
    for (const [wc] of tracked) {
      if (!isWebContentsAlive(wc)) cleanupWebContents(wc);
    }
    return tracked.size;
  }

  function destroy() {
    const entries = [...tracked.values()];
    for (const entry of entries) {
      cleanupWebContents(entry.wc);
    }
  }

  return {
    getMode,
    getSeq,
    setMode,
    registerWebContents,
    unregisterWebContents,
    isReducedMotionEffective,
    getEffectiveMotion,
    getTrackedCount,
    destroy,
  };
}

module.exports = {
  MOTION_MODES,
  MOTION_MODE_DEFAULT,
  MOTION_CHANGED_IPC_CHANNEL,
  normalizeMotionMode,
  isReducedMotionEffectiveForMode,
  resolveEffectiveMotionForMode,
  buildDocumentMotionSyncScript,
  buildDocumentMotionResetScript,
  createMotionPreferenceController,
};
