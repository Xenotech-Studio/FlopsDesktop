"use strict";

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function resolveWindowsHelperPath({
  appRoot = path.resolve(__dirname, ".."),
  resourcesPath = process.resourcesPath || "",
  isPackaged = false,
  arch = process.arch,
  fsImpl = fs,
} = {}) {
  const candidates = [];
  if (isPackaged && resourcesPath) {
    candidates.push(path.join(resourcesPath, "computer-use", "computer-use.exe"));
  }
  candidates.push(path.join(appRoot, "native", "computer-use", "bin", arch, "computer-use.exe"));
  if (arch !== "x64") {
    candidates.push(path.join(appRoot, "native", "computer-use", "bin", "x64", "computer-use.exe"));
  }
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) {
        return { exists: true, path: candidate };
      }
    } catch (_e) {
      /* try next */
    }
  }
  return { exists: false, path: candidates[0] || "" };
}

function createWindowsComputerUseBackend(deps = {}) {
  const {
    desktopCapturer,
    appRoot = path.resolve(__dirname, ".."),
    resourcesPath = process.resourcesPath || "",
    isPackaged = false,
    arch = process.arch,
    fsImpl = fs,
    spawnImpl = spawn,
    useDaemon = typeof deps.runHelper !== "function",
    onDaemonEvent = null,
    now = () => Date.now(),
    daemonStartupTimeoutMs = 2500,
    statusCacheTtlMs = 10000,
    runHelper = (exePath, args) =>
      execFileSync(exePath, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 1024 * 1024,
      }),
  } = deps;

  let daemonProc = null;
  let daemonProcState = null;
  let daemonReady = false;
  let daemonStartPromise = null;
  let daemonStdoutBuf = "";
  let daemonSeq = 0;
  let cachedDaemonStatus = null;
  let cachedSyncStatus = null;
  let cachedSyncStatusAtMs = 0;
  let cooldownUntilWallMs = 0;
  let daemonFaulted = false;
  const pendingReqs = new Map();

  function rejectAllPending(code, error) {
    for (const [, entry] of pendingReqs.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, errorCode: code, error });
    }
    pendingReqs.clear();
  }

  function updateCooldownDeadline(remainingMs) {
    const rem = Number(remainingMs);
    if (Number.isFinite(rem) && rem > 0) {
      const target = now() + rem;
      if (target > cooldownUntilWallMs) {
        cooldownUntilWallMs = target;
      }
    } else if (Number.isFinite(rem) && rem === 0) {
      cooldownUntilWallMs = 0;
    }
  }

  function terminateChild(procState) {
    if (!procState || !procState.proc) return;
    procState.stopping = true;
    const proc = procState.proc;
    try {
      proc.stdin?.write("0\temergency-release\n0\tshutdown\n");
      proc.stdin?.end();
    } catch (_e) {
      try {
        proc.kill?.();
      } catch (_k) {
        /* ignore */
      }
      return;
    }
    // Grace period so daemon finishes EmergencyReleaseLedgerLocked before force-kill fallback
    if (typeof proc.kill === "function") {
      procState.killTimer = setTimeout(() => {
        try {
          if (!proc.killed) proc.kill();
        } catch (_k) {
          /* ignore */
        }
      }, 600);
      procState.killTimer.unref?.();
    }
  }

  function handleDaemonLine(line, procState) {
    if (procState !== daemonProcState) return;
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_e) {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.event === "ready") {
      daemonReady = true;
      if (msg.status && typeof msg.status === "object") {
        cachedDaemonStatus = msg.status;
        updateCooldownDeadline(msg.status.cooldownRemainingMs);
        daemonFaulted = Boolean(msg.status.faultListenerLost || msg.status.listenerHealthy === false);
      }
      return;
    }

    if (msg.event === "user_preempted") {
      updateCooldownDeadline(msg.retryAfterMs);
      if (cachedDaemonStatus) {
        cachedDaemonStatus = {
          ...cachedDaemonStatus,
          controlEpoch: msg.controlEpoch ?? cachedDaemonStatus.controlEpoch,
          cooldownRemainingMs: msg.retryAfterMs ?? cachedDaemonStatus.cooldownRemainingMs,
          lastPreemptKind: msg.preemptKind || cachedDaemonStatus.lastPreemptKind,
        };
      }
      try {
        onDaemonEvent?.(msg);
      } catch (_e) {
        /* ignore */
      }
      return;
    }

    if (msg.event === "listener_fault") {
      daemonFaulted = true;
      if (cachedDaemonStatus) {
        cachedDaemonStatus = {
          ...cachedDaemonStatus,
          listenerHealthy: false,
          faultListenerLost: true,
        };
      }
      try {
        onDaemonEvent?.(msg);
      } catch (_e) {
        /* ignore */
      }
      return;
    }

    if (msg.id != null && pendingReqs.has(String(msg.id))) {
      const entry = pendingReqs.get(String(msg.id));
      pendingReqs.delete(String(msg.id));
      clearTimeout(entry.timer);
      const result = msg.result && typeof msg.result === "object" ? msg.result : { ok: false, error: "empty daemon result" };
      if (entry.cmd === "status" && result.ok) {
        cachedDaemonStatus = result;
        updateCooldownDeadline(result.cooldownRemainingMs);
        daemonFaulted = Boolean(result.faultListenerLost || result.listenerHealthy === false);
      }
      entry.resolve(result);
    }
  }

  function ensureDaemonStarted() {
    if (!useDaemon) {
      return Promise.resolve({ ok: true, mode: "oneshot" });
    }
    if (daemonFaulted) {
      return Promise.resolve({
        ok: false,
        listenerHealthy: false,
        faultListenerLost: true,
        errorCode: "input_listener_unavailable",
        error: "Windows physical input monitor previously faulted; explicit recovery is required before resuming (fail-closed).",
      });
    }
    if (daemonProc && !daemonProc.killed && daemonReady) {
      return Promise.resolve({ ok: true, mode: "daemon" });
    }
    if (daemonStartPromise) {
      return daemonStartPromise;
    }

    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, fsImpl });
    if (!resolved.exists) {
      return Promise.resolve({
        ok: false,
        errorCode: "native_helper_missing",
        error: `Windows Computer Use native helper not found (${resolved.path}). Run 'node scripts/build-windows-computer-use.cjs' on Windows x64.`,
      });
    }

    let myStartPromise = null;
    let settled = false;
    myStartPromise = new Promise((resolve) => {
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (daemonStartPromise === myStartPromise) {
          daemonStartPromise = null;
        }
        resolve(res);
      };

      let proc;
      try {
        proc = spawnImpl(resolved.path, ["--daemon"], {
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
        });
      } catch (err) {
        finish({ ok: false, errorCode: "helper_exec_failed", error: err?.message || String(err) });
        return;
      }

      const procState = { proc, stopping: false, killTimer: null };
      daemonProc = proc;
      daemonProcState = procState;
      daemonReady = false;
      daemonFaulted = false;
      daemonStdoutBuf = "";

      const readyTimer = setTimeout(() => {
        if (settled) return;
        // Cleanly kill timed-out child so no orphaned helper process leaks
        if (daemonProcState === procState) {
          daemonProc = null;
          daemonProcState = null;
          daemonReady = false;
        }
        terminateChild(procState);
        finish({
          ok: false,
          errorCode: "input_listener_unavailable",
          error: "Windows Computer Use daemon timed out waiting for listener readiness.",
        });
      }, daemonStartupTimeoutMs);

      proc.stdout?.on("data", (chunk) => {
        if (daemonProcState !== procState) return;
        daemonStdoutBuf += String(chunk || "");
        let nl = daemonStdoutBuf.indexOf("\n");
        while (nl >= 0) {
          const line = daemonStdoutBuf.slice(0, nl);
          daemonStdoutBuf = daemonStdoutBuf.slice(nl + 1);
          handleDaemonLine(line, procState);
          if (daemonReady && !settled) {
            clearTimeout(readyTimer);
            if (daemonFaulted) {
              // Immediately terminate broken daemon when hooksOk === false so it never leaks
              if (daemonProcState === procState) {
                daemonProc = null;
                daemonProcState = null;
                daemonReady = false;
              }
              terminateChild(procState);
              finish({
                ok: false,
                listenerHealthy: false,
                faultListenerLost: true,
                errorCode: "input_listener_unavailable",
                error: "Windows Computer Use daemon started but failed to install physical input hooks.",
              });
            } else {
              finish({ ok: true, mode: "daemon" });
            }
          }
          nl = daemonStdoutBuf.indexOf("\n");
        }
      });

      proc.on("exit", () => {
        clearTimeout(readyTimer);
        if (procState.killTimer) {
          clearTimeout(procState.killTimer);
          procState.killTimer = null;
        }
        // Intentional stopMonitor() or stale process exit must NEVER clobber a newer daemon or emit listener_fault
        if (procState.stopping || daemonProcState !== procState) {
          finish({ ok: false, errorCode: "cancelled", error: "Windows helper daemon stopped." });
          return;
        }
        daemonProc = null;
        daemonProcState = null;
        daemonReady = false;
        daemonFaulted = true;
        rejectAllPending("input_listener_unavailable", "Windows Computer Use helper daemon exited unexpectedly.");
        try {
          onDaemonEvent?.({ event: "listener_fault", errorCode: "input_listener_unavailable" });
        } catch (_e) {
          /* ignore */
        }
        finish({ ok: false, errorCode: "input_listener_unavailable", error: "Windows helper daemon exited during startup." });
      });

      proc.on("error", (err) => {
        clearTimeout(readyTimer);
        if (procState.killTimer) {
          clearTimeout(procState.killTimer);
          procState.killTimer = null;
        }
        if (procState.stopping || daemonProcState !== procState) {
          finish({ ok: false, errorCode: "cancelled", error: "Windows helper daemon stopped." });
          return;
        }
        daemonProc = null;
        daemonProcState = null;
        daemonReady = false;
        daemonFaulted = true;
        rejectAllPending("helper_exec_failed", err?.message || String(err));
        try {
          onDaemonEvent?.({ event: "listener_fault", errorCode: "helper_exec_failed" });
        } catch (_e) {
          /* ignore */
        }
        finish({ ok: false, errorCode: "helper_exec_failed", error: err?.message || String(err) });
      });
    });

    if (!settled) {
      daemonStartPromise = myStartPromise;
    }
    return myStartPromise;
  }

  function sendDaemonCommand(args, timeoutMs = 8000, { allowWhenFaulted = false } = {}) {
    const startStep = allowWhenFaulted && daemonProc && !daemonProc.killed && daemonReady
      ? Promise.resolve({ ok: true, mode: "daemon" })
      : ensureDaemonStarted();
    return startStep.then((started) => {
      if (!started.ok) return started;
      if (!daemonProc || daemonProc.killed || !daemonProc.stdin || daemonProc.stdin.destroyed) {
        return {
          ok: false,
          errorCode: "input_listener_unavailable",
          error: "Windows Computer Use helper daemon stdin unavailable.",
        };
      }
      const reqId = String(++daemonSeq);
      const cmd = String(args[0] || "");
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingReqs.delete(reqId);
          resolve({
            ok: false,
            errorCode: "helper_timeout",
            error: `Windows Computer Use daemon command '${cmd}' timed out after ${timeoutMs}ms.`,
          });
        }, timeoutMs);
        pendingReqs.set(reqId, { resolve, timer, cmd });
        const line = [reqId, ...args.map((a) => String(a).replace(/[\t\r\n]/g, " "))].join("\t") + "\n";
        try {
          daemonProc.stdin.write(line);
        } catch (err) {
          clearTimeout(timer);
          pendingReqs.delete(reqId);
          resolve({ ok: false, errorCode: "helper_exec_failed", error: err?.message || String(err) });
        }
      });
    });
  }

  function invokeHelperSync(args) {
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, fsImpl });
    if (!resolved.exists) {
      return {
        ok: false,
        errorCode: "native_helper_missing",
        error: `Windows Computer Use native helper not found (${resolved.path}). Run 'node scripts/build-windows-computer-use.cjs' on Windows x64.`,
      };
    }
    try {
      const stdout = String(runHelper(resolved.path, args) || "").trim();
      const parsed = JSON.parse(stdout || "{}");
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
      return { ok: false, errorCode: "helper_invalid_response", error: "Windows helper returned non-object JSON." };
    } catch (error) {
      const stdout = typeof error?.stdout === "string" ? error.stdout.trim() : "";
      if (stdout) {
        try {
          const parsed = JSON.parse(stdout);
          if (parsed && typeof parsed === "object" && parsed.ok === false) {
            return parsed;
          }
        } catch (_e) {
          /* ignore */
        }
      }
      return {
        ok: false,
        errorCode: "helper_exec_failed",
        error: error?.message || String(error),
      };
    }
  }

  function invokeCommand(args, timeoutMs = 8000) {
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, fsImpl });
    if (!resolved.exists) {
      return {
        ok: false,
        errorCode: "native_helper_missing",
        error: `Windows Computer Use native helper not found (${resolved.path}). Run 'node scripts/build-windows-computer-use.cjs' on Windows x64.`,
      };
    }
    if (useDaemon) {
      return sendDaemonCommand(args, timeoutMs);
    }
    return invokeHelperSync(args);
  }

  function formatStatusFromRaw(res) {
    if (!res || !res.ok) {
      return {
        nativeAvailable: false,
        nativeError: res?.error || "Windows Computer Use helper unavailable",
        nativeErrorCode: res?.errorCode || "native_helper_missing",
        inputDesktopAccessible: false,
        elevated: null,
        foregroundElevated: null,
        sessionId: null,
        listenerHealthy: false,
        faultListenerLost: Boolean(daemonFaulted),
        controlEpoch: 1,
        cooldownRemainingMs: 0,
        foregroundWindow: null,
        uipiNotice: "Windows 非提权（Medium Integrity）进程受 UIPI 限制，无法向管理员提权（Elevated）窗口注入键鼠事件。",
        cursor: null,
      };
    }
    const listenerHealthy = useDaemon
      ? Boolean(daemonReady && !daemonFaulted && res.listenerHealthy !== false)
      : true;
    const decayedCooldown = useDaemon
      ? Math.max(0, cooldownUntilWallMs - now())
      : (Number.isFinite(Number(res.cooldownRemainingMs)) ? Math.max(0, Number(res.cooldownRemainingMs)) : 0);
    return {
      nativeAvailable: true,
      nativeError: null,
      nativeErrorCode: null,
      inputDesktopAccessible: Boolean(res.inputDesktopAccessible),
      elevated: Boolean(res.elevated),
      foregroundElevated: typeof res.foregroundElevated === "boolean" ? res.foregroundElevated : null,
      sessionId: typeof res.sessionId === "number" ? res.sessionId : null,
      daemonMode: Boolean(res.daemonMode),
      listenerHealthy,
      hooksInstalled: typeof res.hooksInstalled === "boolean" ? res.hooksInstalled : null,
      rawInputInstalled: typeof res.rawInputInstalled === "boolean" ? res.rawInputInstalled : null,
      faultListenerLost: Boolean(res.faultListenerLost || daemonFaulted),
      controlEpoch: Number.isFinite(Number(res.controlEpoch)) ? Number(res.controlEpoch) : 1,
      cooldownRemainingMs: decayedCooldown,
      lastPreemptAtMs: Number.isFinite(Number(res.lastPreemptAtMs)) ? Number(res.lastPreemptAtMs) : 0,
      lastPreemptKind: typeof res.lastPreemptKind === "string" ? res.lastPreemptKind : "none",
      mouseOwnEchoCount: Number.isFinite(Number(res.mouseOwnEchoCount)) ? Number(res.mouseOwnEchoCount) : 0,
      keyOwnEchoCount: Number.isFinite(Number(res.keyOwnEchoCount)) ? Number(res.keyOwnEchoCount) : 0,
      ownEchoCount: Number.isFinite(Number(res.ownEchoCount)) ? Number(res.ownEchoCount) : 0,
      foregroundWindow: res.foregroundWindow || null,
      uipiNotice: res.elevated
        ? "当前进程处于管理员提权状态（High Integrity）。"
        : "当前进程处于标准用户权限（Medium Integrity），受 Windows UIPI 限制无法向管理员提权窗口或 UAC 安全桌面发送输入。",
      cursor: Number.isFinite(res.cursorX) && Number.isFinite(res.cursorY)
        ? { x: res.cursorX, y: res.cursorY, unit: "physical_px" }
        : null,
      virtualScreen: {
        left: res.virtualLeft,
        top: res.virtualTop,
        width: res.virtualWidth,
        height: res.virtualHeight,
      },
    };
  }

  function getStatus({ forceRefresh = false } = {}) {
    if (useDaemon && daemonProc && !daemonProc.killed && cachedDaemonStatus) {
      // Trigger non-blocking background refresh so sync callers stay fast
      void sendDaemonCommand(["status"], 2000).catch(() => {});
      return formatStatusFromRaw(cachedDaemonStatus);
    }
    const ts = now();
    if (!forceRefresh && cachedSyncStatus && (ts - cachedSyncStatusAtMs) < statusCacheTtlMs) {
      return formatStatusFromRaw(cachedSyncStatus);
    }
    const res = invokeHelperSync(["status"]);
    cachedSyncStatus = res;
    cachedSyncStatusAtMs = ts;
    return formatStatusFromRaw(res);
  }

  async function startMonitor(options = {}) {
    if (!useDaemon) return { ok: true, listenerHealthy: true };
    const explicitReset = Boolean(options && options.explicitReset === true);
    if (daemonFaulted && !explicitReset) {
      return {
        ok: false,
        listenerHealthy: false,
        faultListenerLost: true,
        errorCode: "input_listener_unavailable",
        error: "Windows physical input monitor previously faulted; explicit recovery is required before resuming (fail-closed).",
      };
    }
    if (explicitReset && daemonFaulted) {
      stopMonitor();
      daemonFaulted = false;
    }
    const started = await ensureDaemonStarted();
    if (!started.ok) return started;
    const st = await sendDaemonCommand(["status"], 3000);
    return {
      ok: Boolean(st?.ok && st.listenerHealthy !== false),
      listenerHealthy: Boolean(st?.ok && st.listenerHealthy !== false),
      faultListenerLost: Boolean(st?.faultListenerLost),
      ...(st?.ok ? {} : { errorCode: st?.errorCode || "input_listener_unavailable", error: st?.error }),
    };
  }

  function stopMonitor() {
    daemonStartPromise = null;
    if (!daemonProcState) {
      daemonProc = null;
      daemonReady = false;
      daemonFaulted = false;
      return { ok: true };
    }
    const state = daemonProcState;
    daemonProc = null;
    daemonProcState = null;
    daemonReady = false;
    daemonFaulted = false;
    terminateChild(state);
    rejectAllPending("cancelled", "Windows helper daemon stopped.");
    return { ok: true };
  }

  async function getForegroundWindow() {
    if (useDaemon && daemonReady) {
      const res = await sendDaemonCommand(["foreground"], 2000);
      return res?.foregroundWindow || null;
    }
    const st = getStatus({ forceRefresh: true });
    return st.foregroundWindow || null;
  }

  function cancelActive(reason = "cancelled") {
    if (useDaemon && daemonProc && !daemonProc.killed) {
      return sendDaemonCommand(["cancel"], 2000, { allowWhenFaulted: true }).then((res) => ({ ok: true, ...res, reason }));
    }
    return { ok: true, cancelSignaled: true, releaseDeferred: false, releasedInputs: [], reason };
  }

  function emergencyRelease(reason = "emergency_stop") {
    if (useDaemon && daemonProc && !daemonProc.killed) {
      return sendDaemonCommand(["emergency-release"], 2000, { allowWhenFaulted: true }).then((res) => ({ ok: Boolean(res?.ok !== false), ...res, reason }));
    }
    return { ok: true, releasedInputs: [], reason };
  }

  async function captureDisplay(display) {
    const status = getStatus({ forceRefresh: true });
    if (status.nativeAvailable && !status.inputDesktopAccessible) {
      return {
        ok: false,
        errorCode: "input_desktop_unavailable",
        error: "Windows 交互桌面当前处于锁屏或 UAC 安全桌面状态，无法截屏。",
        permissions: status,
      };
    }
    if (typeof desktopCapturer?.getSources !== "function") {
      return {
        ok: false,
        errorCode: "capture_unavailable",
        error: "Electron desktopCapturer is unavailable in this process.",
      };
    }

    const targetWidth = Math.max(1, Math.round(display.logical_width));
    const targetHeight = Math.max(1, Math.round(display.logical_height));
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: targetWidth, height: targetHeight },
      fetchWindowIcons: false,
    });
    if (!Array.isArray(sources) || sources.length === 0) {
      return {
        ok: false,
        errorCode: "capture_failed",
        error: "desktopCapturer returned no screen sources.",
      };
    }

    let source = sources.find((s) => String(s?.display_id || "") === String(display.display_id));
    if (!source && display.is_primary) {
      source = sources[0];
    }
    if (!source) {
      return {
        ok: false,
        errorCode: "display_capture_not_found",
        error: `No screen capture source matched display '${display.display_id}'.`,
      };
    }

    const img = source.thumbnail;
    if (!img || (typeof img.isEmpty === "function" && img.isEmpty())) {
      return {
        ok: false,
        errorCode: "capture_empty",
        error: "Screen capture returned an empty image.",
      };
    }

    const size = typeof img.getSize === "function" ? img.getSize() : { width: targetWidth, height: targetHeight };
    const pngBuffer = img.toPNG();
    return {
      ok: true,
      base64: pngBuffer.toString("base64"),
      mime_type: "image/png",
      display_id: display.display_id,
      origin_x: display.origin_x,
      origin_y: display.origin_y,
      logical_width: display.logical_width,
      logical_height: display.logical_height,
      scale_factor: display.scale_factor,
      image_width: size.width,
      image_height: size.height,
      coordinate_space: "display_logical",
    };
  }

  function moveMouse(point) {
    return invokeCommand(["move", String(point.globalPhysicalX), String(point.globalPhysicalY)]);
  }

  function clickMouse(point, { buttonIndex, clickCount, modifierMask, restoreCursor = false }) {
    return invokeCommand([
      "click",
      String(point.globalPhysicalX),
      String(point.globalPhysicalY),
      String(buttonIndex),
      String(clickCount),
      String(modifierMask),
      restoreCursor ? "1" : "0",
    ]);
  }

  function dragMouse(fromPoint, toPoint, { buttonIndex, durationMs, modifierMask, restoreCursor = false }) {
    return invokeCommand(
      [
        "drag",
        String(fromPoint.globalPhysicalX),
        String(fromPoint.globalPhysicalY),
        String(toPoint.globalPhysicalX),
        String(toPoint.globalPhysicalY),
        String(buttonIndex),
        String(durationMs),
        String(modifierMask),
        restoreCursor ? "1" : "0",
      ],
      Math.max(8000, Number(durationMs || 400) + 4000),
    );
  }

  function scrollMouse(point, { deltaX, deltaY, restoreCursor = false }) {
    return invokeCommand([
      "scroll",
      String(point.globalPhysicalX),
      String(point.globalPhysicalY),
      String(deltaX),
      String(deltaY),
      restoreCursor ? "1" : "0",
    ]);
  }

  function typeText(text) {
    const b64 = Buffer.from(String(text), "utf8").toString("base64");
    return invokeCommand(["type-b64", b64], 20000);
  }

  function pressKey({ keyCode, modifierMask }) {
    return invokeCommand(["press", String(keyCode), String(modifierMask)]);
  }

  function destroy() {
    // terminateChild sends emergency-release + shutdown with 600ms grace before force-kill
    stopMonitor();
  }

  return {
    platform: "win32",
    getStatus,
    startMonitor,
    stopMonitor,
    getForegroundWindow,
    cancelActive,
    emergencyRelease,
    captureDisplay,
    moveMouse,
    clickMouse,
    dragMouse,
    scrollMouse,
    typeText,
    pressKey,
    destroy,
  };
}

module.exports = {
  resolveWindowsHelperPath,
  createWindowsComputerUseBackend,
};
