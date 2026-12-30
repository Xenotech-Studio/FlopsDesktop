"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const PE_MACHINE = Object.freeze({ x64: 0x8664, arm64: 0xaa64 });

const WIN32_ZORDER_REFRESH_MIN_MS = 80;
const WIN32_ZORDER_MAX_AGE_MS = 500;
const WIN32_EXACT_HIT_MAX_AGE_MS = 300;
const WIN32_COLD_QUERY_TIMEOUT_MS = 400;
const WIN32_WARM_QUERY_TIMEOUT_MS = 120;
const WIN32_DAEMON_IDLE_SHUTDOWN_MS = 60000;

function readPeMachine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64) return null;
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) return null;
    const peOffset = dos.readUInt32LE(0x3c);
    const peHeader = Buffer.alloc(6);
    if (fs.readSync(fd, peHeader, 0, 6, peOffset) < 6) return null;
    if (peHeader[0] !== 0x50 || peHeader[1] !== 0x45 || peHeader[2] !== 0x00 || peHeader[3] !== 0x00) return null;
    return peHeader.readUInt16LE(4);
  } catch (_e) {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_e) {}
    }
  }
}

function resolveMacosWindowHitTestAddonPath({
  appRoot = path.resolve(__dirname, ".."),
  arch = process.arch,
  fsImpl = fs,
} = {}) {
  const candidates = [
    path.join(appRoot, "native", "window-hit-test", "bin", arch, "window_hit_test.node"),
    path.join(
      appRoot.replace(/app\.asar$/, "app.asar.unpacked"),
      "native",
      "window-hit-test",
      "bin",
      arch,
      "window_hit_test.node",
    ),
  ];
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch (_e) {}
  }
  return candidates[0];
}

function resolveWindowsWindowHitTestHelperPath({
  appRoot = path.resolve(__dirname, ".."),
  resourcesPath = process.resourcesPath || "",
  isPackaged = false,
  arch = process.arch,
  platform = process.platform,
  fsImpl = fs,
  verifyPe = fsImpl === fs && platform === "win32",
} = {}) {
  const candidates = [];
  if (isPackaged && resourcesPath) {
    candidates.push(path.join(resourcesPath, "window-hit-test", "window-hit-test.exe"));
  }
  candidates.push(path.join(appRoot, "native", "window-hit-test", "bin", arch, "window-hit-test.exe"));
  const expectedMachine = PE_MACHINE[arch] || null;
  for (const candidate of candidates) {
    try {
      if (!fsImpl.existsSync(candidate)) continue;
      if (verifyPe && expectedMachine) {
        const actual = readPeMachine(candidate);
        if (actual !== expectedMachine) continue;
      }
      return { exists: true, path: candidate };
    } catch (_e) {}
  }
  return { exists: false, path: candidates[0] || "" };
}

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
 * Extract the OS-level top-level window identifier matching our dedicated native hit-testers:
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

function pointInWindowEntry(pt, w) {
  if (!pt || !w) return false;
  const x = Number(pt.x);
  const y = Number(pt.y);
  const bx = Number(w.x);
  const by = Number(w.y);
  const bw = Number(w.width);
  const bh = Number(w.height);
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
  return x >= bx && x < bx + bw && y >= by && y < by + bh;
}

/**
 * Dedicated, zero-hook, zero-permission production OS-level window occlusion checker.
 *
 * Architecture & invariants:
 * 1. Completely decoupled from Computer Use: NEVER calls `computer_use.node`, NEVER calls
 *    `getStatus()`, NEVER spawns `computer-use.exe`, NEVER installs WH_MOUSE_LL / WH_KEYBOARD_LL /
 *    Raw Input / CGEventTap hooks, and NEVER triggers Accessibility/Screen Recording prompts.
 * 2. macOS: synchronous `<1ms` call to `native/window-hit-test/bin/<arch>/window_hit_test.node`
 *    `hitTestPoint(x, y, excludeWindowIds)` at exact cursor coordinates, accurately handling
 *    layer 0..101 third-party floating/always-on-top windows and skipping invisible (alpha <= 0.01)
 *    or own preview/overlay windows.
 * 3. Windows: dedicated read-only `native/window-hit-test/bin/<arch>/window-hit-test.exe --daemon`
 *    (pure `EnumWindows` + `DwmGetWindowAttribute` + click-through/transparent filter, zero hooks!).
 *    - During `movePointerDrag`: evaluates exact DIP->physical cursor against a fresh numeric-only
 *      `zorder-snapshot` (0px movement-tolerance jitter, zero HiDPI flicker).
 *    - At `endPointerDrag`: awaits exact `hit-test-point <px> <py> <excludeCsv>` with cold-start
 *      safe budget (400ms cold / 120ms warm) before committing.
 * 4. Strictly distinguishes authoritative occlusion (`authoritative: true`) from query failure
 *    (`authoritative: false`) so `auxWorkspaceManager` never silently drops into a hidden chat AND
 *    never silently turns an unverified cross-window drop into a surprise new window.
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
    getExcludedOverlayWindows = () => [],
    fsImpl = fs,
    loadAddon = require,
    macosAddonOverride = null,
    spawnImpl = spawn,
    resolveWindowsHelper = resolveWindowsWindowHitTestHelperPath,
    coldQueryTimeoutMs = WIN32_COLD_QUERY_TIMEOUT_MS,
    warmQueryTimeoutMs = WIN32_WARM_QUERY_TIMEOUT_MS,
    now = () => Date.now(),
  } = options;

  let destroyed = false;

  // --- macOS state ---
  let macAddon = macosAddonOverride || null;
  let macAddonLoadAttempted = Boolean(macosAddonOverride);

  // --- Windows dedicated read-only helper state ---
  let winProc = null;
  let winProcWarm = false;
  let winStdoutBuf = "";
  let winReqSeq = 0;
  const winPending = new Map(); // reqId -> { resolve, timer }
  let winIdleTimer = null;
  let winHelperMissingOrBroken = false;
  let winZOrderSnapshot = null; // { atMs, windows: [{ pid, windowId, x, y, width, height }] }
  let winZOrderInFlight = null;
  let winZOrderLastStartedMs = 0;
  let winLastExactHit = null; // { atMs, physX, physY, valid, ambiguous, onEmptyDesktop, pid, windowId }
  let winFinalEvalActive = false;
  let winFinalEvalSucceeded = false;
  let winFinalEvalFailureReason = "";

  function collectExcludeWindowIds(plat) {
    const out = [];
    const pushIfValid = (bw) => {
      const id = extractNativeWindowId(bw, plat);
      if (id > 0 && !out.includes(id)) out.push(id);
    };
    try {
      pushIfValid(getPreviewWindow?.());
    } catch (_e) {}
    try {
      const extras = getExcludedOverlayWindows?.();
      if (Array.isArray(extras)) {
        for (const bw of extras) pushIfValid(bw);
      }
    } catch (_e) {}
    return out;
  }

  function ensureMacAddon() {
    if (platform !== "darwin") return null;
    if (macAddon) return macAddon;
    if (macAddonLoadAttempted) return null;
    macAddonLoadAttempted = true;
    try {
      const addonPath = resolveMacosWindowHitTestAddonPath({ appRoot, arch, fsImpl });
      if (!addonPath || !fsImpl.existsSync(addonPath)) return null;
      const loaded = loadAddon(addonPath);
      if (loaded && typeof loaded.hitTestPoint === "function") {
        macAddon = loaded;
        return macAddon;
      }
    } catch (_e) {
      /* fail closed */
    }
    return null;
  }

  function evaluateMacOcclusion(screenPoint, targetBw) {
    const addon = ensureMacAddon();
    if (!addon) {
      return { occluded: true, authoritative: false, reason: "macos_native_unavailable" };
    }
    const x = Number(screenPoint?.x);
    const y = Number(screenPoint?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { occluded: true, authoritative: false, reason: "macos_invalid_point" };
    }
    const targetWindowId = extractNativeWindowId(targetBw, "darwin");
    if (targetWindowId <= 0) {
      return { occluded: true, authoritative: false, reason: "macos_missing_target_window_id" };
    }

    const excludeIds = collectExcludeWindowIds("darwin");
    let res;
    try {
      res = addon.hitTestPoint(x, y, excludeIds);
    } catch (_e) {
      return { occluded: true, authoritative: false, reason: "macos_hit_test_error" };
    }

    if (!res || res.ok !== true) {
      return { occluded: true, authoritative: false, reason: "macos_hit_test_failed" };
    }
    if (res.sessionLocked === true) {
      return { occluded: true, authoritative: true, reason: "macos_session_locked" };
    }
    if (res.valid !== true || res.ambiguous === true) {
      return { occluded: true, authoritative: false, reason: "macos_hit_test_ambiguous" };
    }
    if (res.onEmptyDesktop === true || Number(res.pid || 0) <= 0 || Number(res.windowId || 0) <= 0) {
      return { occluded: true, authoritative: true, reason: "macos_empty_desktop" };
    }
    if (Number(res.pid) !== ownPid) {
      return { occluded: true, authoritative: true, reason: "macos_external_app_on_top" };
    }
    if (Number(res.windowId) === targetWindowId) {
      return { occluded: false, authoritative: true, reason: "macos_target_window_on_top" };
    }
    return { occluded: true, authoritative: true, reason: "macos_other_own_window_on_top" };
  }

  // --- Windows dedicated read-only helper daemon (ZERO hooks, ZERO Raw Input) ---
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
    winProcWarm = false;
    winStdoutBuf = "";
    winZOrderInFlight = null;
    winZOrderSnapshot = null;
    winLastExactHit = null;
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
    if (destroyed || platform !== "win32" || winHelperMissingOrBroken) return null;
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
      winProcWarm = false;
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
            winProcWarm = true;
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
          winProcWarm = false;
          winStdoutBuf = "";
          winZOrderInFlight = null;
          winZOrderSnapshot = null;
          winLastExactHit = null;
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

  function sendWinDaemonCommand(cmdLine, timeoutMs) {
    const proc = ensureWinDaemon();
    if (!proc) return Promise.resolve(null);
    const reqId = `wht-${++winReqSeq}`;
    const budget = Math.max(
      20,
      Number(timeoutMs) || (winProcWarm ? warmQueryTimeoutMs : coldQueryTimeoutMs),
    );
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        winPending.delete(reqId);
        resolve(null);
      }, budget);
      winPending.set(reqId, {
        timer,
        resolve: (result) => {
          if (result && result.ok === false && result.errorCode === "unknown_command") {
            winHelperMissingOrBroken = true;
            stopWinDaemon();
            resolve(null);
            return;
          }
          resolve(result);
        },
      });
      try {
        proc.stdin.write(`${reqId}\t${cmdLine}\n`);
      } catch (_e) {
        clearTimeout(timer);
        winPending.delete(reqId);
        resolve(null);
      }
    });
  }

  function toWin32PhysicalPoint(screenPoint) {
    if (!screenPoint) return null;
    const x = Number(screenPoint.x);
    const y = Number(screenPoint.y);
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

  function refreshWinZOrderSnapshot(force = false) {
    if (destroyed || platform !== "win32" || winHelperMissingOrBroken || winFinalEvalActive) {
      return Promise.resolve(null);
    }
    const t = now();
    if (winZOrderInFlight) return winZOrderInFlight;
    if (!force && t - winZOrderLastStartedMs < WIN32_ZORDER_REFRESH_MIN_MS) {
      return Promise.resolve(winZOrderSnapshot);
    }
    winZOrderLastStartedMs = t;
    const excludeCsv = collectExcludeWindowIds("win32").join(",") || "0";
    const timeout = winProcWarm ? warmQueryTimeoutMs : coldQueryTimeoutMs;
    winZOrderInFlight = sendWinDaemonCommand(`zorder-snapshot\t${excludeCsv}`, timeout)
      .then((res) => {
        if (destroyed || winFinalEvalActive) return null;
        if (res && res.ok === true && Array.isArray(res.windows)) {
          winZOrderSnapshot = {
            atMs: now(),
            windows: res.windows,
          };
          return winZOrderSnapshot;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        winZOrderInFlight = null;
      });
    return winZOrderInFlight;
  }

  async function queryWinExactHitPoint(screenPoint) {
    winFinalEvalActive = true;
    winFinalEvalSucceeded = false;
    winFinalEvalFailureReason = "";
    winLastExactHit = null;
    if (destroyed || platform !== "win32" || winHelperMissingOrBroken) {
      winZOrderSnapshot = null;
      winFinalEvalFailureReason = "win32_helper_unavailable";
      return null;
    }
    const phys = toWin32PhysicalPoint(screenPoint);
    if (!phys) {
      winZOrderSnapshot = null;
      winFinalEvalFailureReason = "win32_invalid_point";
      return null;
    }
    const excludeCsv = collectExcludeWindowIds("win32").join(",") || "0";
    const timeout = winProcWarm ? warmQueryTimeoutMs : coldQueryTimeoutMs;
    const res = await sendWinDaemonCommand(`hit-test-point\t${phys.x}\t${phys.y}\t${excludeCsv}`, timeout);
    if (!res || res.ok !== true) {
      // Critical fail-closed invariant: invalidate stale move-time Z-order snapshot on final query
      // failure/timeout/crash so finalizeEndPointerDrag NEVER falls back to an outdated snapshot!
      winZOrderSnapshot = null;
      winLastExactHit = null;
      winFinalEvalSucceeded = false;
      winFinalEvalFailureReason = "win32_final_hit_test_failed";
      return null;
    }
    winLastExactHit = {
      atMs: now(),
      physX: phys.x,
      physY: phys.y,
      valid: res.valid === true,
      ambiguous: res.ambiguous === true,
      onEmptyDesktop: res.onEmptyDesktop === true,
      pid: Number(res.pid || 0),
      windowId: Number(res.windowId || 0),
    };
    winFinalEvalSucceeded = true;
    return winLastExactHit;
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

    // 1. If we just ran an exact live hit-test for this point (e.g. during endPointerDrag),
    //    always evaluate strictly against that exact live result.
    const hasFreshExactHit = Boolean(
      winLastExactHit &&
      t - winLastExactHit.atMs <= WIN32_EXACT_HIT_MAX_AGE_MS &&
      Math.hypot(phys.x - winLastExactHit.physX, phys.y - winLastExactHit.physY) <= 2,
    );
    if (hasFreshExactHit) {
      if (!winLastExactHit.valid || winLastExactHit.ambiguous) {
        return {
          occluded: true,
          authoritative: false,
          finalQueryFailed: winFinalEvalActive,
          reason: "win32_hit_ambiguous",
        };
      }
      if (winLastExactHit.onEmptyDesktop || winLastExactHit.pid <= 0 || winLastExactHit.windowId <= 0) {
        return { occluded: true, authoritative: true, reason: "win32_empty_desktop" };
      }
      if (winLastExactHit.pid !== ownPid) {
        return { occluded: true, authoritative: true, reason: "win32_external_app_on_top" };
      }
      if (winLastExactHit.windowId === targetHwnd) {
        return { occluded: false, authoritative: true, reason: "win32_target_window_on_top" };
      }
      return { occluded: true, authoritative: true, reason: "win32_other_own_window_on_top" };
    }

    // 1b. During final drop commit evaluation, NEVER fall back to move-time winZOrderSnapshot!
    if (winFinalEvalActive) {
      return {
        occluded: true,
        authoritative: false,
        finalQueryFailed: true,
        reason: winFinalEvalFailureReason || "win32_final_hit_test_failed",
      };
    }

    // 2. During continuous pointer movement: evaluate synchronously against fresh Z-order snapshot
    //    (zero 14px tolerance jitter / zero HiDPI flicker!) while refreshing asynchronously every 80ms.
    void refreshWinZOrderSnapshot(false);
    if (!winZOrderSnapshot || t - winZOrderSnapshot.atMs > WIN32_ZORDER_MAX_AGE_MS) {
      return { occluded: true, authoritative: false, reason: "win32_helper_unavailable_or_cold" };
    }
    const excludeSet = new Set(collectExcludeWindowIds("win32"));
    for (const w of winZOrderSnapshot.windows) {
      const wid = Number(w?.windowId || 0);
      if (wid > 0 && excludeSet.has(wid)) continue;
      if (!pointInWindowEntry(phys, w)) continue;
      const wpid = Number(w?.pid || 0);
      if (wpid === ownPid && wid === targetHwnd) {
        return { occluded: false, authoritative: true, reason: "win32_zorder_target_on_top" };
      }
      return { occluded: true, authoritative: true, reason: "win32_zorder_occluded" };
    }
    return { occluded: true, authoritative: true, reason: "win32_zorder_empty_desktop" };
  }

  function needsAsyncFinalEvaluation() {
    if (destroyed) return false;
    // macOS is 100% synchronous (<1ms); only Windows uses async helper pipe at drop time.
    return platform === "win32" && !winHelperMissingOrBroken;
  }

  function onDragStart() {
    if (destroyed) return;
    if (platform === "win32") {
      winLastExactHit = null;
      winFinalEvalActive = false;
      winFinalEvalSucceeded = false;
      winFinalEvalFailureReason = "";
      winZOrderLastStartedMs = 0;
      ensureWinDaemon();
      void refreshWinZOrderSnapshot(true);
    }
  }

  function onDragMove(screenPoint) {
    if (destroyed || !screenPoint) return;
    if (platform === "win32") {
      void refreshWinZOrderSnapshot(false);
    }
  }

  async function prepareFinalEvaluation(screenPoint) {
    if (destroyed || !screenPoint) return;
    if (platform === "win32") {
      await queryWinExactHitPoint(screenPoint);
    }
  }

  function onDragEnd() {
    if (platform === "win32") {
      winLastExactHit = null;
      winFinalEvalActive = false;
      winFinalEvalSucceeded = false;
      winFinalEvalFailureReason = "";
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
    winZOrderSnapshot = null;
    winLastExactHit = null;
    winFinalEvalActive = false;
    winFinalEvalSucceeded = false;
    winFinalEvalFailureReason = "";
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
  resolveMacosWindowHitTestAddonPath,
  resolveWindowsWindowHitTestHelperPath,
};
