"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { resolveMacosAddonPath } = require("./computerUseMacos");
const { resolveWindowsHelperPath } = require("./computerUseWindows");

const MACOS_ZORDER_REFRESH_MIN_MS = 60;
const MACOS_ZORDER_MAX_AGE_MS = 500;
const WIN32_HITTEST_MIN_MS = 24;
const WIN32_HITTEST_MAX_AGE_MS = 350;
const WIN32_HITTEST_POINT_TOLERANCE_PX = 14;
const WIN32_FINAL_QUERY_TIMEOUT_MS = 80;
const WIN32_DAEMON_IDLE_SHUTDOWN_MS = 5000;

function parseMediaSourceWindowId(bw) {
  if (!bw || bw.isDestroyed?.() || typeof bw.getMediaSourceId !== "function") return 0;
  try {
    const raw = String(bw.getMediaSourceId() || "");
    const m = raw.match(/^window:(\d+):/);
    if (!m) return 0;
    const id = Number(m[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
  } catch (_e) {
    return 0;
  }
}

function parseWin32NativeHwnd(bw) {
  if (!bw || bw.isDestroyed?.() || typeof bw.getNativeWindowHandle !== "function") return 0;
  try {
    const buf = bw.getNativeWindowHandle();
    if (!Buffer.isBuffer(buf) || buf.length < 4) return 0;
    if (buf.length >= 8) {
      const v = Number(buf.readBigUInt64LE(0));
      return Number.isSafeInteger(v) && v > 0 ? v : 0;
    }
    const v = buf.readUInt32LE(0);
    return Number.isSafeInteger(v) && v > 0 ? v : 0;
  } catch (_e) {
    return 0;
  }
}

/**
 * Extract the OS-level top-level window identifier matching our native hit-testers:
 * - macOS: CGWindowNumber from `BrowserWindow.getMediaSourceId()` ("window:<CGWindowNumber>:0")
 *   (note: `getNativeWindowHandle()` on macOS returns an NSView*, NOT CGWindowNumber).
 * - Windows: HWND from `BrowserWindow.getNativeWindowHandle()` (with mediaSourceId fallback).
 */
function extractNativeWindowId(bw, platform = process.platform) {
  if (!bw || bw.isDestroyed?.()) return 0;
  if (platform === "darwin") {
    return parseMediaSourceWindowId(bw);
  }
  if (platform === "win32") {
    return parseWin32NativeHwnd(bw) || parseMediaSourceWindowId(bw);
  }
  return parseMediaSourceWindowId(bw);
}

function pointInBounds(pt, b) {
  if (!pt || !b) return false;
  const x = Number(pt.x);
  const y = Number(pt.y);
  const bx = Number(b.x);
  const by = Number(b.y);
  const bw = Number(b.width);
  const bh = Number(b.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(bx) ||
    !Number.isFinite(by) ||
    !Number.isFinite(bw) ||
    !Number.isFinite(bh) ||
    bw <= 0 ||
    bh <= 0
  ) {
    return false;
  }
  return x >= bx && x <= bx + bw && y >= by && y <= by + bh;
}

/**
 * Production OS-level top-window occlusion checker for Chrome-style tab dragging.
 *
 * Security & UX invariants (strict fail-closed):
 * 1. NEVER relies on `BrowserWindow.isVisible()` or app-internal z-order as a proxy
 *    for OS window occlusion.
 * 2. macOS: reuses the existing compiled native addon `native/computer-use/bin/<arch>/computer_use.node`:
 *    - Primary fast path (<1ms synchronous, zero Screen Recording / Accessibility prompts):
 *      when Computer Use's EventTap monitor has never cached a stale cursor (`monitorGen === 0`)
 *      OR is actively running (`monitorRunning === true`), `addon.getPointerTargetWindow()`
 *      queries `CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements)`
 *      at the instantaneous live cursor, skipping our own click-through floating preview panel
 *      (`wpid === ownPid && layer > 0`).
 *    - Post-Computer-Use fallback (`monitorGen > 0 && !monitorRunning`, where `gLastPhysEventX`
 *      may hold the last tap coordinate): switches to async `addon.listWindows({ maxWindows: 64 })`
 *      front-to-back Z-order snapshots, failing closed if any sensitive app was filtered out
 *      (`filteredSensitiveCount > 0`) or if the snapshot is stale/unavailable.
 * 3. Windows: reuses `computer-use.exe --daemon` with the read-only `hit-test-point <px> <py> [excludeHwnd]`
 *    command (WindowFromPoint + EnumWindows Z-order walk + IsWindowDwmCloaked, zero hooks / zero input injection).
 *    If the helper binary is unavailable, incompatible, fails, or times out, fails closed.
 * 4. Whenever occlusion cannot be authoritatively disproved, returns `{ occluded: true, authoritative: false }`
 *    so background Flops chats NEVER silently receive drops and background tab strips NEVER hijack tear-off!
 */
function createAuxWindowOcclusionChecker(options = {}) {
  const {
    appRoot = path.resolve(__dirname, ".."),
    resourcesPath = process.resourcesPath || "",
    isPackaged = false,
    platform = process.platform,
    arch = process.arch,
    ownPid = process.pid,
    screen = null,
    getPreviewWindow = () => null,
    fsImpl = fs,
    loadAddon = require,
    macosAddonOverride = null,
    spawnImpl = spawn,
    resolveWindowsHelper = resolveWindowsHelperPath,
    now = () => Date.now(),
  } = options;

  let destroyed = false;

  // --- macOS state ---
  let macAddon = macosAddonOverride || null;
  let macAddonLoadAttempted = Boolean(macosAddonOverride);
  let macZOrderSnapshot = null; // { atMs, ok, filteredSensitiveCount, windows }
  let macZOrderInFlight = null;
  let macZOrderLastStartedMs = 0;

  // --- Windows read-only daemon state ---
  let winProc = null;
  let winStdoutBuf = "";
  let winReqSeq = 0;
  let winPending = new Map(); // reqId -> { resolve, timer }
  let winIdleTimer = null;
  let winUnsupportedOrBroken = false;
  let winLastHit = null; // { atMs, physX, physY, valid, ambiguous, pid, windowId }
  let winLastQueryStartedMs = 0;

  function ensureMacAddon() {
    if (platform !== "darwin") return null;
    if (macAddon) return macAddon;
    if (macAddonLoadAttempted) return null;
    macAddonLoadAttempted = true;
    try {
      const addonPath = resolveMacosAddonPath({ appRoot, arch, fsImpl });
      if (!addonPath || !fsImpl.existsSync(addonPath)) return null;
      const loaded = loadAddon(addonPath);
      if (loaded && typeof loaded.getPointerTargetWindow === "function") {
        macAddon = loaded;
        return macAddon;
      }
    } catch (_e) {
      /* fail closed */
    }
    return null;
  }

  function isMacPointerTargetLive(addon) {
    if (!addon || typeof addon.getPointerTargetWindow !== "function") return false;
    if (typeof addon.getStatus !== "function") return true;
    try {
      const st = addon.getStatus();
      if (!st || st.ok === false) return false;
      if (st.sessionLocked === true || st.onConsole === false) return false;
      const monitorGen = Number(st.monitorGen || 0);
      return monitorGen === 0 || st.monitorRunning === true;
    } catch (_e) {
      return false;
    }
  }

  function refreshMacZOrderSnapshot(force = false) {
    if (destroyed || platform !== "darwin") return Promise.resolve(null);
    const addon = ensureMacAddon();
    if (!addon || typeof addon.listWindows !== "function") return Promise.resolve(null);
    const t = now();
    if (macZOrderInFlight) return macZOrderInFlight;
    if (!force && t - macZOrderLastStartedMs < MACOS_ZORDER_REFRESH_MIN_MS) {
      return Promise.resolve(macZOrderSnapshot);
    }
    macZOrderLastStartedMs = t;
    macZOrderInFlight = Promise.resolve()
      .then(() => addon.listWindows({ maxWindows: 64 }))
      .then((res) => {
        if (destroyed) return null;
        if (res && res.ok === true && Array.isArray(res.windows)) {
          macZOrderSnapshot = {
            atMs: now(),
            ok: true,
            filteredSensitiveCount: Number(res.filteredSensitiveCount || 0),
            windows: res.windows,
          };
        } else {
          macZOrderSnapshot = {
            atMs: now(),
            ok: false,
            filteredSensitiveCount: 0,
            windows: [],
          };
        }
        return macZOrderSnapshot;
      })
      .catch(() => {
        macZOrderSnapshot = null;
        return null;
      })
      .finally(() => {
        macZOrderInFlight = null;
      });
    return macZOrderInFlight;
  }

  function evaluateMacOcclusion(screenPoint, targetBw) {
    const addon = ensureMacAddon();
    if (!addon) {
      return { occluded: true, authoritative: false, reason: "macos_native_unavailable" };
    }

    let status = null;
    if (typeof addon.getStatus === "function") {
      try {
        status = addon.getStatus();
      } catch (_e) {
        status = null;
      }
      if (status && (status.sessionLocked === true || status.onConsole === false)) {
        return { occluded: true, authoritative: true, reason: "macos_session_locked" };
      }
    }

    const targetWindowId = extractNativeWindowId(targetBw, "darwin");
    if (targetWindowId <= 0) {
      return { occluded: true, authoritative: false, reason: "macos_missing_target_window_id" };
    }

    // Fast path (<1ms synchronous): live CGWindowList hit-test at instantaneous cursor.
    const livePointer = !status || Number(status.monitorGen || 0) === 0 || status.monitorRunning === true;
    if (livePointer && typeof addon.getPointerTargetWindow === "function") {
      try {
        const res = addon.getPointerTargetWindow();
        const pw = res && res.ok === true ? res.pointerWindow : null;
        if (!pw || pw.valid !== true || pw.ambiguous === true) {
          return { occluded: true, authoritative: false, reason: "macos_pointer_hit_ambiguous" };
        }
        const hitPid = Number(pw.pid || 0);
        const hitWid = Number(pw.window_id || 0);
        if (hitPid <= 0 || hitWid <= 0) {
          return { occluded: true, authoritative: true, reason: "macos_empty_desktop" };
        }
        if (hitPid !== ownPid) {
          return { occluded: true, authoritative: true, reason: "macos_external_app_on_top" };
        }
        if (hitWid === targetWindowId) {
          return { occluded: false, authoritative: true, reason: "macos_target_window_on_top" };
        }
        return { occluded: true, authoritative: true, reason: "macos_other_own_window_on_top" };
      } catch (_e) {
        return { occluded: true, authoritative: false, reason: "macos_pointer_hit_error" };
      }
    }

    // Post-Computer-Use fallback: monitorGen > 0 && !monitorRunning -> gLastPhysEventX may be stale.
    // Consult async layer-0 Z-order snapshot; fail closed if stale/missing or if any sensitive app was filtered!
    void refreshMacZOrderSnapshot(false);
    if (
      !macZOrderSnapshot ||
      !macZOrderSnapshot.ok ||
      now() - macZOrderSnapshot.atMs > MACOS_ZORDER_MAX_AGE_MS ||
      macZOrderSnapshot.filteredSensitiveCount > 0
    ) {
      return { occluded: true, authoritative: false, reason: "macos_zorder_unavailable_or_sensitive" };
    }
    const previewWindowId = extractNativeWindowId(getPreviewWindow?.(), "darwin");
    for (const w of macZOrderSnapshot.windows) {
      const wid = Number(w?.window_id || 0);
      if (previewWindowId > 0 && wid === previewWindowId) continue;
      if (!pointInBounds(screenPoint, w?.bounds)) continue;
      const wpid = Number(w?.pid || 0);
      if (wpid === ownPid && wid === targetWindowId) {
        return { occluded: false, authoritative: true, reason: "macos_zorder_target_on_top" };
      }
      return { occluded: true, authoritative: true, reason: "macos_zorder_occluded" };
    }
    return { occluded: true, authoritative: true, reason: "macos_zorder_no_window_at_point" };
  }

  // --- Windows read-only daemon helpers ---
  function clearWinIdleTimer() {
    if (winIdleTimer) {
      clearTimeout(winIdleTimer);
      winIdleTimer = null;
    }
  }

  function settleAllWinPending(value) {
    for (const [, entry] of winPending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve(value);
    }
    winPending.clear();
  }

  function stopWinDaemon() {
    clearWinIdleTimer();
    const proc = winProc;
    winProc = null;
    winStdoutBuf = "";
    settleAllWinPending(null);
    if (!proc) return;
    try {
      proc.stdin?.write("0\tshutdown\n");
      proc.stdin?.end();
    } catch (_e) {
      try { proc.kill?.(); } catch (_k) {}
    }
  }

  function scheduleWinIdleShutdown() {
    clearWinIdleTimer();
    if (!winProc) return;
    winIdleTimer = setTimeout(() => {
      winIdleTimer = null;
      stopWinDaemon();
    }, WIN32_DAEMON_IDLE_SHUTDOWN_MS);
    if (winIdleTimer.unref) winIdleTimer.unref();
  }

  function ensureWinDaemon() {
    if (destroyed || platform !== "win32" || winUnsupportedOrBroken) return null;
    if (winProc && !winProc.killed) {
      clearWinIdleTimer();
      return winProc;
    }
    try {
      const resolved = resolveWindowsHelper({
        appRoot,
        resourcesPath,
        isPackaged,
        arch,
        platform,
        fsImpl,
      });
      if (!resolved || !resolved.exists || !resolved.path) {
        return null;
      }
      const proc = spawnImpl(resolved.path, ["--daemon"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      if (!proc || !proc.stdin || !proc.stdout) return null;
      winProc = proc;
      winStdoutBuf = "";
      proc.stdout.setEncoding?.("utf8");
      proc.stdout.on("data", (chunk) => {
        if (winProc !== proc) return;
        winStdoutBuf += String(chunk || "");
        let nl = winStdoutBuf.indexOf("\n");
        while (nl >= 0) {
          const line = winStdoutBuf.slice(0, nl).trim();
          winStdoutBuf = winStdoutBuf.slice(nl + 1);
          nl = winStdoutBuf.indexOf("\n");
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            const reqId = String(msg?.id || "");
            const pending = reqId ? winPending.get(reqId) : null;
            if (pending) {
              winPending.delete(reqId);
              clearTimeout(pending.timer);
              pending.resolve(msg?.result || null);
            }
          } catch (_e) {
            /* ignore malformed line */
          }
        }
      });
      const onGone = () => {
        if (winProc === proc) {
          winProc = null;
          winStdoutBuf = "";
          settleAllWinPending(null);
        }
      };
      proc.on("error", onGone);
      proc.on("exit", onGone);
      proc.on("close", onGone);
      return proc;
    } catch (_e) {
      return null;
    }
  }

  function toWin32PhysicalPoint(screenPoint) {
    if (!screenPoint) return null;
    let x = Number(screenPoint.x);
    let y = Number(screenPoint.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    try {
      if (typeof screen?.dipToScreenPoint === "function") {
        const phys = screen.dipToScreenPoint({ x: Math.round(x), y: Math.round(y) });
        if (phys && Number.isFinite(Number(phys.x)) && Number.isFinite(Number(phys.y))) {
          return { x: Math.round(Number(phys.x)), y: Math.round(Number(phys.y)) };
        }
      }
    } catch (_e) {}
    return { x: Math.round(x), y: Math.round(y) };
  }

  function queryWinHitTestAsync(screenPoint, timeoutMs = WIN32_FINAL_QUERY_TIMEOUT_MS) {
    if (destroyed || platform !== "win32" || winUnsupportedOrBroken) return Promise.resolve(null);
    const phys = toWin32PhysicalPoint(screenPoint);
    if (!phys) return Promise.resolve(null);
    const proc = ensureWinDaemon();
    if (!proc) return Promise.resolve(null);

    const previewHwnd = extractNativeWindowId(getPreviewWindow?.(), "win32");
    const reqId = `occ-${++winReqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        winPending.delete(reqId);
        resolve(null);
      }, Math.max(15, Number(timeoutMs) || WIN32_FINAL_QUERY_TIMEOUT_MS));
      if (timer.unref) timer.unref();
      winPending.set(reqId, {
        timer,
        resolve: (result) => {
          if (result && result.ok === false && result.errorCode === "invalid_arguments") {
            // Older helper binary without hit-test-point command: stop retrying and stay fail-closed.
            winUnsupportedOrBroken = true;
            stopWinDaemon();
            resolve(null);
            return;
          }
          const pw = result && result.ok === true ? result.pointerWindow : null;
          if (pw && typeof pw === "object") {
            winLastHit = {
              atMs: now(),
              physX: phys.x,
              physY: phys.y,
              valid: pw.valid === true,
              ambiguous: pw.ambiguous === true,
              pid: Number(pw.pid || 0),
              windowId: Number(pw.window_id || 0),
            };
            resolve(winLastHit);
            return;
          }
          resolve(null);
        },
      });
      try {
        proc.stdin.write(`${reqId}\thit-test-point\t${phys.x}\t${phys.y}\t${previewHwnd || 0}\n`);
      } catch (_e) {
        clearTimeout(timer);
        winPending.delete(reqId);
        resolve(null);
      }
    });
  }

  function evaluateWinOcclusion(screenPoint, targetBw) {
    const targetHwnd = extractNativeWindowId(targetBw, "win32");
    if (targetHwnd <= 0) {
      return { occluded: true, authoritative: false, reason: "win32_missing_target_hwnd" };
    }
    const phys = toWin32PhysicalPoint(screenPoint);
    if (!phys) {
      return { occluded: true, authoritative: false, reason: "win32_invalid_point" };
    }
    const t = now();
    if (t - winLastQueryStartedMs >= WIN32_HITTEST_MIN_MS) {
      winLastQueryStartedMs = t;
      void queryWinHitTestAsync(screenPoint, 120);
    }
    if (!winLastHit || t - winLastHit.atMs > WIN32_HITTEST_MAX_AGE_MS) {
      return { occluded: true, authoritative: false, reason: "win32_hit_unavailable_or_stale" };
    }
    const dist = Math.hypot(phys.x - winLastHit.physX, phys.y - winLastHit.physY);
    if (dist > WIN32_HITTEST_POINT_TOLERANCE_PX) {
      return { occluded: true, authoritative: false, reason: "win32_hit_point_moved" };
    }
    if (!winLastHit.valid || winLastHit.ambiguous) {
      return { occluded: true, authoritative: false, reason: "win32_hit_ambiguous" };
    }
    if (winLastHit.pid <= 0 || winLastHit.windowId <= 0) {
      return { occluded: true, authoritative: true, reason: "win32_empty_desktop" };
    }
    if (winLastHit.pid !== ownPid) {
      return { occluded: true, authoritative: true, reason: "win32_external_app_on_top" };
    }
    if (winLastHit.windowId === targetHwnd) {
      return { occluded: false, authoritative: true, reason: "win32_target_window_on_top" };
    }
    return { occluded: true, authoritative: true, reason: "win32_other_own_window_on_top" };
  }

  function needsAsyncFinalEvaluation() {
    if (destroyed) return false;
    if (platform === "win32") {
      return !winUnsupportedOrBroken;
    }
    if (platform === "darwin") {
      const addon = ensureMacAddon();
      if (!addon) return false;
      return !isMacPointerTargetLive(addon) && typeof addon.listWindows === "function";
    }
    return false;
  }

  function onDragStart(screenPoint = null) {
    if (destroyed) return;
    if (platform === "darwin") {
      const addon = ensureMacAddon();
      if (addon && !isMacPointerTargetLive(addon)) {
        void refreshMacZOrderSnapshot(true);
      }
      return;
    }
    if (platform === "win32") {
      winLastHit = null;
      winLastQueryStartedMs = 0;
      ensureWinDaemon();
      if (screenPoint) {
        winLastQueryStartedMs = now();
        void queryWinHitTestAsync(screenPoint, 120);
      }
    }
  }

  function onDragMove(screenPoint) {
    if (destroyed || !screenPoint) return;
    if (platform === "darwin") {
      const addon = ensureMacAddon();
      if (addon && !isMacPointerTargetLive(addon)) {
        void refreshMacZOrderSnapshot(false);
      }
      return;
    }
    if (platform === "win32") {
      const t = now();
      if (t - winLastQueryStartedMs >= WIN32_HITTEST_MIN_MS) {
        winLastQueryStartedMs = t;
        void queryWinHitTestAsync(screenPoint, 120);
      }
    }
  }

  async function prepareFinalEvaluation(screenPoint) {
    if (destroyed || !screenPoint) return;
    if (platform === "darwin") {
      const addon = ensureMacAddon();
      if (addon && !isMacPointerTargetLive(addon)) {
        await Promise.race([
          refreshMacZOrderSnapshot(true),
          new Promise((r) => {
            const t = setTimeout(r, 80);
            if (t.unref) t.unref();
          }),
        ]);
      }
      return;
    }
    if (platform === "win32") {
      await queryWinHitTestAsync(screenPoint, WIN32_FINAL_QUERY_TIMEOUT_MS);
    }
  }

  function onDragEnd() {
    if (platform === "win32") {
      winLastHit = null;
      scheduleWinIdleShutdown();
    }
  }

  function evaluateOcclusion(screenPoint, targetBw, _targetWindowId = "") {
    if (destroyed) {
      return { occluded: true, authoritative: false, reason: "destroyed" };
    }
    if (platform === "darwin") {
      return evaluateMacOcclusion(screenPoint, targetBw);
    }
    if (platform === "win32") {
      return evaluateWinOcclusion(screenPoint, targetBw);
    }
    return { occluded: true, authoritative: false, reason: "unsupported_platform" };
  }

  function destroy() {
    destroyed = true;
    macZOrderSnapshot = null;
    winLastHit = null;
    stopWinDaemon();
  }

  return {
    evaluateOcclusion,
    needsAsyncFinalEvaluation,
    onDragStart,
    onDragMove,
    prepareFinalEvaluation,
    onDragEnd,
    destroy,
    getPlatform: () => platform,
  };
}

module.exports = {
  createAuxWindowOcclusionChecker,
  extractNativeWindowId,
};
