"use strict";

/**
 * 桌面端「界面动画」三档偏好控制器：
 *   - "all"    : 保留所有动画（默认）。即使操作系统开启了「减少动态效果 / 关闭动画效果」
 *                （如 Windows 远程桌面或性能选项默认状态），桌面应用内仍保留完整动效。
 *   - "system" : 跟随系统。完全透传操作系统的 prefers-reduced-motion 设置。
 *   - "reduce" : 减少动画。即使操作系统未开启减少动画，也在桌面应用内强制启用 reduced-motion。
 *
 * 实现原则：
 *   1. 仅作用于显式注册的桌面应用 UI WebContents（主窗、辅窗、悬浮球、桌面控制 HUD、
 *      内建浏览器外壳等），绝不注册第三方网页 WebContentsView，也不修改任何操作系统设置。
 *   2. 通过 Chromium CDP `Emulation.setEmulatedMedia` 仅覆盖 `prefers-reduced-motion` 特性：
 *      - 不干扰 `prefers-color-scheme`（亮/暗色仍由 `nativeTheme.themeSource` 独立控制）；
 *      - 同时驱动全部 CSS `@media (prefers-reduced-motion: ...)` 与 JS `window.matchMedia(...)`，
 *        天然覆盖主仓与只读子仓中所有既有的 reduced-motion 规则及无障碍可见性防护。
 *   3. "system" 档清除覆盖并释放由本模块 attach 的 debugger 会话，不混淆"强制减少"与"跟随系统"。
 */

const MOTION_MODES = Object.freeze(["all", "system", "reduce"]);
const MOTION_MODE_DEFAULT = "all";

const CDP_PROTOCOL_VERSION = "1.3";
const APPLY_TIMEOUT_MS = 1500;
const DEVTOOLS_REAPPLY_DELAYS_MS = Object.freeze([0, 150, 400]);

function normalizeMotionMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return MOTION_MODES.includes(v) ? v : MOTION_MODE_DEFAULT;
}

/**
 * 将三档偏好映射为 CDP `Emulation.setEmulatedMedia` 中 `prefers-reduced-motion` 的目标值：
 *   - "all"    -> "no-preference"
 *   - "reduce" -> "reduce"
 *   - "system" -> "" (清除覆盖，恢复系统原值)
 */
function resolveEmulatedReducedMotionValue(mode) {
  const normalized = normalizeMotionMode(mode);
  if (normalized === "all") return "no-preference";
  if (normalized === "reduce") return "reduce";
  return "";
}

/**
 * 计算当前模式下桌面端是否应按 reduced-motion 处理（供主进程无 DOM 场景如辅窗过渡兜底使用）。
 */
function isReducedMotionEffectiveForMode(mode, systemPreferences = null) {
  const normalized = normalizeMotionMode(mode);
  if (normalized === "all") return false;
  if (normalized === "reduce") return true;
  try {
    const anim = systemPreferences && typeof systemPreferences.getAnimationSettings === "function"
      ? systemPreferences.getAnimationSettings()
      : null;
    return Boolean(anim && anim.prefersReducedMotion);
  } catch (_e) {
    return false;
  }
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
  return Boolean(wc.debugger && typeof wc.debugger.sendCommand === "function");
}

function hasLoadedUrl(wc) {
  if (!wc || typeof wc.getURL !== "function") return true;
  try {
    return Boolean(String(wc.getURL() || "").trim());
  } catch (_e) {
    return false;
  }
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
    timer = setTimeout(() => done({ timedOut: true }), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve(promise).then(
      (val) => done(val),
      () => done({ failed: true }),
    );
  });
}

function createMotionPreferenceController({
  initialMode = MOTION_MODE_DEFAULT,
  systemPreferences = null,
  applyTimeoutMs = APPLY_TIMEOUT_MS,
  devtoolsReapplyDelaysMs = DEVTOOLS_REAPPLY_DELAYS_MS,
} = {}) {
  let currentMode = normalizeMotionMode(initialMode);
  const tracked = new Map(); // wc -> entry

  function clearEntryTimers(entry) {
    if (!entry || !entry.timers) return;
    for (const t of entry.timers) {
      try {
        clearTimeout(t);
      } catch (_e) {}
    }
    entry.timers.clear();
  }

  function scheduleReapply(entry, delays) {
    if (!entry || entry.disposed) return;
    clearEntryTimers(entry);
    for (const delay of delays) {
      const t = setTimeout(() => {
        entry.timers.delete(t);
        if (entry.disposed || !isWebContentsAlive(entry.wc)) return;
        if (currentMode === "system") return;
        void applyToEntry(entry, { reason: "devtools-reapply" });
      }, delay);
      if (typeof t.unref === "function") t.unref();
      entry.timers.add(t);
    }
  }

  async function applyToEntry(entry, { waitForResult = false } = {}) {
    if (!entry || entry.disposed) return false;
    const wc = entry.wc;
    if (!isWebContentsAlive(wc)) {
      cleanupWebContents(wc);
      return false;
    }

    const modeSnapshot = currentMode;
    const targetValue = resolveEmulatedReducedMotionValue(modeSnapshot);
    const gen = ++entry.gen;
    const dbg = wc.debugger;

    if (modeSnapshot === "system") {
      clearEntryTimers(entry);
      let attached = false;
      try {
        attached = Boolean(typeof dbg.isAttached === "function" ? dbg.isAttached() : entry.attachedByUs);
      } catch (_e) {
        attached = false;
      }
      if (!attached) {
        entry.attachedByUs = false;
        return true;
      }

      const clearWork = (async () => {
        try {
          await dbg.sendCommand("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-reduced-motion", value: "" }],
          });
        } catch (_e) {
          // Ignore if renderer navigated/closed mid-command
        }
        if (entry.disposed || entry.gen !== gen || currentMode !== "system") return false;
        if (entry.attachedByUs) {
          entry.attachedByUs = false;
          try {
            if (isWebContentsAlive(wc) && typeof dbg.detach === "function" && (!dbg.isAttached || dbg.isAttached())) {
              dbg.detach();
            }
          } catch (_e) {}
        }
        return true;
      })();

      if (!waitForResult || !hasLoadedUrl(wc)) {
        void clearWork;
        return true;
      }
      await withTimeout(clearWork, applyTimeoutMs);
      return true;
    }

    // "all" -> "no-preference", "reduce" -> "reduce"
    try {
      const alreadyAttached = Boolean(typeof dbg.isAttached === "function" && dbg.isAttached());
      if (!alreadyAttached) {
        if (typeof dbg.attach !== "function") return false;
        dbg.attach(CDP_PROTOCOL_VERSION);
        entry.attachedByUs = true;
      }
    } catch (_e) {
      return false;
    }

    const sendWork = Promise.resolve()
      .then(() => {
        if (entry.disposed || entry.gen !== gen || !isWebContentsAlive(wc)) return false;
        return dbg.sendCommand("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: targetValue }],
        });
      })
      .then(
        () => true,
        () => false,
      );

    if (!waitForResult || !hasLoadedUrl(wc)) {
      void sendWork;
      return true;
    }
    await withTimeout(sendWork, applyTimeoutMs);
    return true;
  }

  function cleanupWebContents(wc) {
    const entry = tracked.get(wc);
    if (!entry) return;
    entry.disposed = true;
    clearEntryTimers(entry);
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
      if (currentMode !== "system") {
        void applyToEntry(tracked.get(wc), { waitForResult: false });
      }
      return true;
    }

    const entry = {
      wc,
      gen: 0,
      attachedByUs: false,
      disposed: false,
      timers: new Set(),
      listeners: [],
    };
    tracked.set(wc, entry);

    const bind = (emitter, event, fn) => {
      if (!emitter || typeof emitter.on !== "function") return;
      emitter.on(event, fn);
      entry.listeners.push([emitter, event, fn]);
    };

    bind(wc, "did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (entry.disposed || isInPlace || isMainFrame === false) return;
      if (currentMode !== "system") {
        void applyToEntry(entry, { waitForResult: false });
      }
    });
    bind(wc, "dom-ready", () => {
      if (entry.disposed) return;
      if (currentMode !== "system") {
        void applyToEntry(entry, { waitForResult: false });
      }
    });
    bind(wc, "did-finish-load", () => {
      if (entry.disposed) return;
      if (currentMode !== "system") {
        void applyToEntry(entry, { waitForResult: false });
      }
    });
    bind(wc, "devtools-opened", () => {
      if (entry.disposed || currentMode === "system") return;
      scheduleReapply(entry, devtoolsReapplyDelaysMs);
    });
    bind(wc, "devtools-closed", () => {
      if (entry.disposed) return;
      clearEntryTimers(entry);
      if (currentMode !== "system") {
        void applyToEntry(entry, { waitForResult: false });
      }
    });
    bind(wc, "destroyed", () => {
      cleanupWebContents(wc);
    });
    bind(wc.debugger, "detach", () => {
      entry.attachedByUs = false;
    });

    if (currentMode !== "system") {
      // Non-blocking on initial register so pre-load BrowserWindows never stall loadURL()
      void applyToEntry(entry, { waitForResult: false });
    }
    return true;
  }

  function unregisterWebContents(wc) {
    const entry = tracked.get(wc);
    if (!entry) return;
    if (entry.attachedByUs && isWebContentsAlive(wc)) {
      try {
        wc.debugger.detach();
      } catch (_e) {}
    }
    cleanupWebContents(wc);
  }

  function getMode() {
    return currentMode;
  }

  function isReducedMotionEffective() {
    return isReducedMotionEffectiveForMode(currentMode, systemPreferences);
  }

  async function setMode(nextMode) {
    currentMode = normalizeMotionMode(nextMode);
    const entries = [...tracked.values()];
    await Promise.all(entries.map((entry) => applyToEntry(entry, { waitForResult: true })));
    return {
      motionPreference: currentMode,
      effectiveReducedMotion: isReducedMotionEffective(),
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
      unregisterWebContents(entry.wc);
    }
  }

  return {
    getMode,
    setMode,
    registerWebContents,
    unregisterWebContents,
    isReducedMotionEffective,
    getTrackedCount,
    destroy,
  };
}

module.exports = {
  MOTION_MODES,
  MOTION_MODE_DEFAULT,
  normalizeMotionMode,
  resolveEmulatedReducedMotionValue,
  isReducedMotionEffectiveForMode,
  createMotionPreferenceController,
};
