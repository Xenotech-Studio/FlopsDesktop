"use strict";

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PE_MACHINE = Object.freeze({ x64: 0x8664, arm64: 0xaa64 });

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
      try { fs.closeSync(fd); } catch (_e) { /* ignore */ }
    }
  }
}

function formatMissingHelperError(resolved, arch = process.arch) {
  if (resolved && resolved.mismatch) {
    const exp = resolved.expectedMachine ? `0x${resolved.expectedMachine.toString(16)}` : "unknown";
    const got = resolved.actualMachine === null || resolved.actualMachine === undefined
      ? "invalid-pe"
      : `0x${resolved.actualMachine.toString(16)}`;
    return (
      `Windows Computer Use native helper PE architecture mismatch (${resolved.path}: ` +
      `expected Windows ${arch} ${exp}, got ${got}). Rebuild with ` +
      `'node scripts/build-windows-computer-use.cjs ${arch}'.`
    );
  }
  return (
    `Windows Computer Use native helper not found (${resolved?.path || ""}). ` +
    `Install Visual Studio C++ Build Tools for Windows ${arch} and run ` +
    `'node scripts/build-windows-computer-use.cjs ${arch}'.`
  );
}

function resolveWindowsHelperPath({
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
    candidates.push(path.join(resourcesPath, "computer-use", "computer-use.exe"));
  }
  candidates.push(path.join(appRoot, "native", "computer-use", "bin", arch, "computer-use.exe"));
  const expectedMachine = PE_MACHINE[arch] || null;
  let firstMismatch = null;
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) {
        if (verifyPe && expectedMachine) {
          const actualMachine = readPeMachine(candidate);
          if (actualMachine !== expectedMachine) {
            if (!firstMismatch) {
              firstMismatch = {
                exists: false,
                path: candidate,
                mismatch: true,
                actualMachine,
                expectedMachine,
              };
            }
            continue;
          }
        }
        return { exists: true, path: candidate };
      }
    } catch (_e) {
      /* try next */
    }
  }
  if (firstMismatch) return firstMismatch;
  return { exists: false, path: candidates[0] || "" };
}

function createWindowsComputerUseBackend(deps = {}) {
  const {
    desktopCapturer,
    appRoot = path.resolve(__dirname, ".."),
    resourcesPath = process.resourcesPath || "",
    isPackaged = false,
    arch = process.arch,
    platform = process.platform,
    fsImpl = fs,
    verifyPe = fsImpl === fs && platform === "win32",
    spawnImpl = spawn,
    useDaemon = typeof deps.runHelper !== "function",
    onDaemonEvent = null,
    now = () => Date.now(),
    daemonStartupTimeoutMs = 2500,
    statusCacheTtlMs = 10000,
    runHelper = (exePath, args, timeoutMs = 4000) =>
      execFileSync(exePath, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: Math.max(4000, Number(timeoutMs) || 4000),
        maxBuffer: 1024 * 1024,
      }),
  } = deps;

  let destroyed = false;
  let cancelEpoch = 0;
  let stopSeq = 0;
  let daemonSpawnGen = 0;
  const COMPOSITE_GEN_STRIDE = 100000;
  let ignoredOverlayHwnds = [];
  let checkboxTokenSeq = 0;
  let checkboxInFlight = null; // { reqId, procState, token } — stays active across JS timeout until daemon replies or process exits/stops
  const activeScopedOps = new Map(); // operationId -> { targetKey, reqId, procState, token }
  const activeScopedTargets = new Map(); // targetKey -> operationId
  const scopedOpByReqId = new Map(); // reqId -> { operationId, targetKey, procState, token }
  const cancelledScopedOpIds = new Set(); // bounded early-cancel tombstone set
  let scopedUnsupportedLatched = false;

  function rememberCancelledScopedOp(opId) {
    if (!opId) return;
    cancelledScopedOpIds.add(opId);
    while (cancelledScopedOpIds.size > 256) {
      const oldest = cancelledScopedOpIds.values().next().value;
      if (oldest === undefined) break;
      cancelledScopedOpIds.delete(oldest);
    }
  }

  function releaseScopedOpLock(opId, targetKey, token, reqId = null) {
    const cur = activeScopedOps.get(opId);
    if (cur && cur.token === token) {
      activeScopedOps.delete(opId);
    }
    if (activeScopedTargets.get(targetKey) === opId) {
      activeScopedTargets.delete(targetKey);
    }
    if (reqId && scopedOpByReqId.get(reqId)?.token === token) {
      scopedOpByReqId.delete(reqId);
    }
  }

  function releaseAllScopedOpsForProc(procState) {
    for (const [reqId, entry] of [...scopedOpByReqId.entries()]) {
      if (entry.procState === procState) {
        releaseScopedOpLock(entry.operationId, entry.targetKey, entry.token, reqId);
      }
    }
  }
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

  function isDirectUiBusy() {
    return Boolean(checkboxInFlight && daemonProcState && checkboxInFlight.procState === daemonProcState);
  }

  function hasActiveScopedDirectUi() {
    return activeScopedOps.size > 0;
  }

  function toCompositeMonitorGen(nativeGen) {
    const ng = Number(nativeGen);
    if (!Number.isSafeInteger(ng) || ng <= 0 || ng >= COMPOSITE_GEN_STRIDE) return 0;
    return daemonSpawnGen * COMPOSITE_GEN_STRIDE + ng;
  }

  function fromCompositeMonitorGen(compGen) {
    const cg = Number(compGen);
    if (!Number.isSafeInteger(cg) || cg <= 0) return { ok: false, nativeGen: 0 };
    const spawnPart = Math.floor(cg / COMPOSITE_GEN_STRIDE);
    const nativePart = cg % COMPOSITE_GEN_STRIDE;
    if (spawnPart !== daemonSpawnGen || nativePart <= 0) {
      return { ok: false, nativeGen: 0 };
    }
    return { ok: true, nativeGen: nativePart };
  }

  function pushOverlayHwndsToActiveDaemon({ skipIfEmpty = false } = {}) {
    if (skipIfEmpty && ignoredOverlayHwnds.length === 0) return;
    if (!useDaemon || destroyed || !daemonProc || daemonProc.killed || !daemonReady || !daemonProcState || daemonProcState.stopping) {
      return;
    }
    const csv = ignoredOverlayHwnds.join(",");
    void sendDaemonCommand(["set-overlay-hwnds", String(process.pid), csv], 1500, {
      allowWhenFaulted: true,
      writeSyncIfReady: true,
    }).catch(() => {});
  }

  function setClickThroughOverlayWindowIds(hwnds = []) {
    const next = [];
    for (const raw of Array.isArray(hwnds) ? hwnds : []) {
      const n = Number(raw);
      if (Number.isSafeInteger(n) && n > 0 && !next.includes(n)) {
        next.push(n);
        if (next.length >= 16) break;
      }
    }
    ignoredOverlayHwnds = next;
    pushOverlayHwndsToActiveDaemon();
  }

  function supportsConcurrentDirectUi() {
    if (!useDaemon || destroyed || scopedUnsupportedLatched) return false;
    if (cachedDaemonStatus && cachedDaemonStatus.scopedTakeoverSignalsSupported !== true) {
      return false;
    }
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, fsImpl });
    return Boolean(resolved.exists);
  }

  function handleDaemonLine(line, procState) {
    if (procState !== daemonProcState || procState.stopping) return;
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
      } else if (typeof msg.scopedTakeoverSignalsSupported === "boolean") {
        cachedDaemonStatus = {
          ...(cachedDaemonStatus || {}),
          scopedTakeoverSignalsSupported: msg.scopedTakeoverSignalsSupported,
          listenerHealthy: msg.listenerHealthy !== false,
        };
      }
      pushOverlayHwndsToActiveDaemon({ skipIfEmpty: true });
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

    if (checkboxInFlight && checkboxInFlight.procState === procState && msg.id != null && String(msg.id) === checkboxInFlight.reqId) {
      checkboxInFlight = null;
    }
    if (msg.id != null && scopedOpByReqId.has(String(msg.id))) {
      const sc = scopedOpByReqId.get(String(msg.id));
      if (sc.procState === procState) {
        releaseScopedOpLock(sc.operationId, sc.targetKey, sc.token, String(msg.id));
      }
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
    if (destroyed) {
      return Promise.resolve({
        ok: false,
        listenerHealthy: false,
        errorCode: "cancelled",
        error: "Windows Computer Use backend has been destroyed.",
      });
    }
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

    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, platform, fsImpl, verifyPe });
    if (!resolved.exists) {
      return Promise.resolve({
        ok: false,
        errorCode: "native_helper_missing",
        error: formatMissingHelperError(resolved, arch),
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
      daemonSpawnGen += 1;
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
        if (procState.stopping || daemonProcState !== procState) return;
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
        if (checkboxInFlight && checkboxInFlight.procState === procState) {
          checkboxInFlight = null;
        }
        releaseAllScopedOpsForProc(procState);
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
        if (checkboxInFlight && checkboxInFlight.procState === procState) {
          checkboxInFlight = null;
        }
        releaseAllScopedOpsForProc(procState);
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

  function writeDaemonCommandNow(args, timeoutMs, { beforeWrite = null, trackCheckboxInFlight = false } = {}) {
    if (
      !daemonProc ||
      daemonProc.killed ||
      !daemonProcState ||
      daemonProcState.stopping ||
      daemonProcState.proc !== daemonProc ||
      !daemonProc.stdin ||
      daemonProc.stdin.destroyed
    ) {
      return Promise.resolve({
        ok: false,
        errorCode: "input_listener_unavailable",
        error: "Windows Computer Use helper daemon stdin unavailable.",
      });
    }
    if (typeof beforeWrite === "function") {
      const abortResult = beforeWrite();
      if (abortResult) {
        return Promise.resolve(abortResult);
      }
    }
    const reqId = String(++daemonSeq);
    const cmd = String(args[0] || "");
    const targetProcState = daemonProcState;
    const myToken = trackCheckboxInFlight ? ++checkboxTokenSeq : 0;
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
      if (trackCheckboxInFlight) {
        checkboxInFlight = { reqId, procState: targetProcState, token: myToken };
      }
      const line = [reqId, ...args.map((a) => String(a).replace(/[\t\r\n]/g, " "))].join("\t") + "\n";
      try {
        daemonProc.stdin.write(line);
      } catch (err) {
        clearTimeout(timer);
        pendingReqs.delete(reqId);
        if (trackCheckboxInFlight && checkboxInFlight && checkboxInFlight.token === myToken && checkboxInFlight.reqId === reqId) {
          checkboxInFlight = null;
        }
        resolve({ ok: false, errorCode: "helper_exec_failed", error: err?.message || String(err) });
      }
    });
  }

  function sendDaemonCommand(args, timeoutMs = 8000, { allowWhenFaulted = false, writeSyncIfReady = false, beforeWrite = null, trackCheckboxInFlight = false } = {}) {
    if (
      writeSyncIfReady &&
      daemonProc &&
      !daemonProc.killed &&
      daemonProcState &&
      !daemonProcState.stopping &&
      daemonProcState.proc === daemonProc &&
      daemonReady
    ) {
      return writeDaemonCommandNow(args, timeoutMs, { beforeWrite, trackCheckboxInFlight });
    }
    const startStep = allowWhenFaulted && daemonProc && !daemonProc.killed && daemonProcState && !daemonProcState.stopping && daemonReady
      ? Promise.resolve({ ok: true, mode: "daemon" })
      : ensureDaemonStarted();
    return startStep.then((started) => {
      if (!started.ok) return started;
      return writeDaemonCommandNow(args, timeoutMs, { beforeWrite, trackCheckboxInFlight });
    });
  }

  function invokeHelperSync(args, timeoutMs = 4000) {
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, platform, fsImpl, verifyPe });
    if (!resolved.exists) {
      return {
        ok: false,
        errorCode: "native_helper_missing",
        error: formatMissingHelperError(resolved, arch),
      };
    }
    try {
      const stdout = String(runHelper(resolved.path, args, timeoutMs) || "").trim();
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
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "Windows Computer Use backend has been destroyed.",
      };
    }
    if (isDirectUiBusy() || hasActiveScopedDirectUi()) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous Windows UIA direct UI operation has not yet settled; refusing concurrent desktop input.",
      };
    }
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, platform, fsImpl, verifyPe });
    if (!resolved.exists) {
      return {
        ok: false,
        errorCode: "native_helper_missing",
        error: formatMissingHelperError(resolved, arch),
      };
    }
    if (useDaemon) {
      return sendDaemonCommand(args, timeoutMs, {
        beforeWrite: () => {
          if (destroyed) {
            return {
              ok: false,
              errorCode: "cancelled",
              error: "Windows Computer Use backend has been destroyed.",
            };
          }
          if (isDirectUiBusy() || hasActiveScopedDirectUi()) {
            return {
              ok: false,
              errorCode: "control_busy",
              error: "Previous Windows UIA direct UI operation has not yet settled; refusing concurrent desktop input.",
            };
          }
          return null;
        },
      });
    }
    return invokeHelperSync(args, timeoutMs);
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
    if (destroyed) {
      return formatStatusFromRaw({
        ok: false,
        errorCode: "cancelled",
        error: "Windows Computer Use backend has been destroyed.",
      });
    }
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
    if (destroyed) {
      return {
        ok: false,
        listenerHealthy: false,
        errorCode: "cancelled",
        error: "Windows Computer Use backend has been destroyed.",
      };
    }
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
    cancelEpoch += 1;
    stopSeq += 1;
    daemonSpawnGen += 1;
    daemonStartPromise = null;
    checkboxInFlight = null;
    cachedDaemonStatus = null;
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
    cancelEpoch += 1;
    if (useDaemon && daemonProc && !daemonProc.killed && daemonProcState && !daemonProcState.stopping) {
      return sendDaemonCommand(["cancel"], 2000, { allowWhenFaulted: true, writeSyncIfReady: true }).then((res) => ({ ok: true, ...res, reason }));
    }
    return { ok: true, cancelSignaled: true, releaseDeferred: false, releasedInputs: [], reason };
  }

  function emergencyRelease(reason = "emergency_stop") {
    cancelEpoch += 1;
    if (useDaemon && daemonProc && !daemonProc.killed && daemonProcState && !daemonProcState.stopping) {
      return sendDaemonCommand(["emergency-release"], 2000, { allowWhenFaulted: true, writeSyncIfReady: true }).then((res) => ({ ok: Boolean(res?.ok !== false), ...res, reason }));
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

  function setCheckboxState(payload = {}) {
    const makeInvalidWinObs = (reason) => ({
      version: 1,
      observationValid: false,
      windowComplete: false,
      invalidReasons: [reason || "window_incomplete"],
      observedExternalMouseEvents: null,
      observedOwnMouseEchoEvents: null,
      controlEpochDelta: null,
      netCursorDisplacement: null,
    });
    if (destroyed) {
      return Promise.resolve({
        ok: false,
        errorCode: "cancelled",
        error: "Windows Computer Use backend has been destroyed.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("disconnected"),
      });
    }
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, platform, fsImpl, verifyPe });
    if (!resolved.exists) {
      return Promise.resolve({
        ok: false,
        errorCode: "native_helper_missing",
        error: formatMissingHelperError(resolved, arch),
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("legacy_backend_missing_evidence"),
      });
    }
    const timeoutMs = Math.max(200, Math.min(3000, Math.round(Number(payload.timeoutMs) || 1500)));
    // Capture synchronous cancellation/lifecycle/deadline snapshot BEFORE any async handoff (S3A/S3B/S3C)
    const startCancelEpoch = cancelEpoch;
    const startStopSeq = stopSeq;
    const deadlineMs = now() + timeoutMs;

    const mapWinCodeToPointerReason = (code) => {
      if (code === "unsupported_operation") return "legacy_backend_missing_evidence";
      if (code === "input_desktop_unavailable" || code === "uipi_elevated_target") return "permission_missing";
      if (code === "input_listener_unavailable") return daemonFaulted ? "listener_faulted" : "listener_unhealthy";
      if (code === "cancelled" || code === "interrupted_by_user") return "cancelled";
      if (code === "operation_timeout" || code === "helper_timeout") return "timeout";
      return "window_incomplete";
    };

    const makePreAbort = (code, error) => ({
      ok: false,
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      actualChecked: null,
      outcomeState: "rejected_before_dispatch",
      sideEffectPossible: false,
      retrySafe: true,
      pointerObservation: makeInvalidWinObs(mapWinCodeToPointerReason(code)),
    });

    const checkBeforeWrite = () => {
      if (destroyed) {
        return makePreAbort("cancelled", "Windows Computer Use backend was destroyed before writing set-checkbox-b64.");
      }
      if (cancelEpoch !== startCancelEpoch || stopSeq !== startStopSeq) {
        return makePreAbort("cancelled", "Windows setCheckboxState was cancelled/stopped before writing to daemon stdin.");
      }
      if (typeof payload.shouldAbort === "function" && payload.shouldAbort()) {
        return makePreAbort("cancelled", "Windows setCheckboxState was aborted by controller before writing to daemon stdin.");
      }
      if (now() >= deadlineMs) {
        return makePreAbort("operation_timeout", "Windows setCheckboxState expired before writing to daemon stdin.");
      }
      if (isDirectUiBusy()) {
        return makePreAbort("control_busy", "Previous Windows UIA set-checkbox-b64 request has not yet settled; refusing overlapping execution.");
      }
      if (useDaemon && cachedDaemonStatus && cachedDaemonStatus.directUiCheckboxSupported !== true) {
        return makePreAbort("unsupported_operation", "Loaded Windows computer-use.exe does not advertise directUiCheckboxSupported; rebuild Windows helper.");
      }
      return null;
    };

    const immediateAbort = checkBeforeWrite();
    if (immediateAbort) {
      return Promise.resolve(immediateAbort);
    }

    const encodeStr = (s) => Buffer.from(String(s || ""), "utf8").toString("base64");
    const kvLines = [
      `pid=${Number(payload.pid) || 0}`,
      `expected_foreground_pid=${Number(payload.expectedForegroundPid) || 0}`,
      `window_native_handle=${Number(payload.window_native_handle) || 0}`,
      `expected_checked=${payload.expectedChecked ? 1 : 0}`,
      `target_checked=${payload.targetChecked ? 1 : 0}`,
      `timeout_ms=${timeoutMs}`,
      `window_title_b64=${encodeStr(payload.window_title)}`,
      `window_identifier_b64=${encodeStr(payload.window_identifier)}`,
      `element_identifier_b64=${encodeStr(payload.element_identifier)}`,
      `element_title_b64=${encodeStr(payload.element_title)}`,
    ].join("\n");
    const b64 = Buffer.from(kvLines, "utf8").toString("base64");

    const finalize = (res) => {
      if (
        res &&
        res.ok === false &&
        res.errorCode === "invalid_arguments" &&
        typeof res.error === "string" &&
        res.error.toLowerCase().includes("unsupported command")
      ) {
        return makePreAbort(
          "unsupported_operation",
          "Loaded Windows computer-use.exe does not support set-checkbox-b64; rebuild Windows helper.",
        );
      }
      if (res && res.errorCode === "helper_timeout") {
        // Actively signal cancel synchronously to prevent late Toggle() after JS timeout (P0-2 & S1B)
        try {
          void Promise.resolve(cancelActive("timeout")).catch(() => {});
        } catch (_e) {
          /* ignore */
        }
        return {
          ok: false,
          errorCode: "outcome_unknown",
          error: `Windows UIA setCheckboxState timed out after ${timeoutMs + 2000}ms; cancel signaled, side effects cannot be ruled out and must not be retried blindly.`,
          dispatched: true,
          changed: null,
          actualChecked: null,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidWinObs("timeout"),
        };
      }
      // Strict fail-closed (P0-1 & S2A/B/C): once command was written to helper/daemon, ANY reply without explicit
      // boolean res.dispatched (e.g., daemon exit/crash, stopMonitor rejectAllPending, exec failure)
      // MUST resolve as outcome_unknown (dispatched: true, sideEffectPossible: true, retrySafe: false).
      if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
        const reason = res?.errorCode === "cancelled"
          ? "cancelled"
          : (useDaemon ? "disconnected" : "exception");
        return {
          ok: false,
          errorCode: "outcome_unknown",
          error: res?.error || "Windows UIA setCheckboxState ended without verifiable pre-dispatch proof; side effects cannot be ruled out.",
          dispatched: true,
          changed: null,
          actualChecked: null,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidWinObs(reason),
        };
      }
      if (!useDaemon) {
        return {
          ...res,
          pointerObservation: makeInvalidWinObs("listener_unhealthy"),
        };
      }
      if (res.pointerObservation === undefined) {
        return {
          ...res,
          pointerObservation: makeInvalidWinObs("legacy_backend_missing_evidence"),
        };
      }
      return res;
    };

    if (!useDaemon) {
      return Promise.resolve()
        .then(() => {
          const pre = checkBeforeWrite();
          if (pre) return pre;
          return invokeHelperSync(["set-checkbox-b64", b64], timeoutMs + 2000);
        })
        .then(finalize, (error) => ({
          ok: false,
          errorCode: "outcome_unknown",
          error: error?.message || String(error),
          dispatched: true,
          changed: null,
          actualChecked: null,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidWinObs("exception"),
        }));
    }

    return ensureDaemonStarted().then((started) => {
      if (!started.ok) {
        return {
          ...started,
          dispatched: false,
          changed: false,
          actualChecked: null,
          outcomeState: "rejected_before_dispatch",
          sideEffectPossible: false,
          retrySafe: true,
          pointerObservation: makeInvalidWinObs(mapWinCodeToPointerReason(started.errorCode) || "disconnected"),
        };
      }
      const pre = checkBeforeWrite();
      if (pre) return pre;
      return sendDaemonCommand(["set-checkbox-b64", b64], timeoutMs + 2000, {
        writeSyncIfReady: true,
        beforeWrite: checkBeforeWrite,
        trackCheckboxInFlight: true,
      }).then(finalize, (error) => ({
        ok: false,
        errorCode: "outcome_unknown",
        error: error?.message || String(error),
        dispatched: true,
        changed: null,
        actualChecked: null,
        outcomeState: "unknown",
        sideEffectPossible: true,
        retrySafe: false,
        pointerObservation: makeInvalidWinObs("exception"),
      }));
    });
  }

  async function getPointerTargetWindow() {
    if (!useDaemon || destroyed || !daemonProc || daemonProc.killed || !daemonReady) {
      return null;
    }
    try {
      const res = await sendDaemonCommand(["pointer-window"], 1500, {
        allowWhenFaulted: true,
        writeSyncIfReady: true,
      });
      const win = res?.pointerWindow || res;
      if (!win || win.valid !== true || win.ambiguous === true) return null;
      const pid = Number(win.pid);
      const wid = Number(win.window_id !== undefined ? win.window_id : win.windowId);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return { valid: true, pid, window_id: Number.isSafeInteger(wid) && wid > 0 ? wid : 0 };
    } catch (_e) {
      return null;
    }
  }

  async function setScopedTakeoverWatch(active) {
    if (!useDaemon || destroyed || !daemonProc || daemonProc.killed || !daemonReady) {
      return { ok: false, errorCode: "input_listener_unavailable" };
    }
    try {
      const res = await sendDaemonCommand(["set-scoped-watch", active ? "1" : "0"], 1500, {
        allowWhenFaulted: true,
        writeSyncIfReady: true,
      });
      return res || { ok: false, errorCode: "takeover_signal_unavailable" };
    } catch (error) {
      return { ok: false, errorCode: "takeover_signal_unavailable", error: error?.message || String(error) };
    }
  }

  async function drainTakeoverSignals({ afterSeq = 0, expectedMonitorGen = 0, activateWatch = false } = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "Windows Computer Use backend has been destroyed." };
    }
    if (!useDaemon || scopedUnsupportedLatched) {
      return {
        ok: false,
        errorCode: "independent_direct_ui_unsupported",
        error: "Windows takeover signal queue requires daemon mode with scopedTakeoverSignalsSupported.",
      };
    }
    if (cachedDaemonStatus && cachedDaemonStatus.scopedTakeoverSignalsSupported !== true) {
      return {
        ok: false,
        errorCode: "independent_direct_ui_unsupported",
        error: "Loaded Windows computer-use.exe does not advertise scopedTakeoverSignalsSupported; rebuild Windows helper.",
      };
    }
    if (!daemonProc || daemonProc.killed || !daemonReady) {
      return { ok: false, errorCode: "input_listener_unavailable", error: "Windows helper daemon is not ready." };
    }
    const cleanAfterSeq = Math.max(0, Math.floor(Number(afterSeq) || 0));
    const cleanExpectedGen = Math.max(0, Math.floor(Number(expectedMonitorGen) || 0));
    let nativeExpectedGen = 0;
    if (cleanExpectedGen > 0) {
      const decoded = fromCompositeMonitorGen(cleanExpectedGen);
      if (!decoded.ok) {
        return {
          ok: true,
          monitorGen: toCompositeMonitorGen(1),
          nextSeq: cleanAfterSeq,
          latestSeq: cleanAfterSeq,
          overflowed: false,
          monitorGenMismatch: true,
          signals: [],
        };
      }
      nativeExpectedGen = decoded.nativeGen;
    }
    const spawnGenAtSend = daemonSpawnGen;
    try {
      const res = await sendDaemonCommand(
        ["drain-takeover-signals", String(cleanAfterSeq), String(nativeExpectedGen), activateWatch ? "1" : "0"],
        1500,
        { allowWhenFaulted: true, writeSyncIfReady: true },
      );
      if (
        res &&
        res.ok === false &&
        (res.errorCode === "unknown_command" ||
          res.errorCode === "unsupported_operation" ||
          (res.errorCode === "invalid_arguments" && typeof res.error === "string" && res.error.toLowerCase().includes("unsupported command")))
      ) {
        scopedUnsupportedLatched = true;
        return {
          ok: false,
          errorCode: "independent_direct_ui_unsupported",
          error: "Loaded Windows computer-use.exe does not support drain-takeover-signals; rebuild Windows helper.",
        };
      }
      if (!res || res.ok !== true) {
        return {
          ok: false,
          errorCode: res?.errorCode || "takeover_signal_unavailable",
          error: res?.error || "Windows daemon failed to drain takeover signals.",
        };
      }
      if (daemonSpawnGen !== spawnGenAtSend) {
        return {
          ok: true,
          monitorGen: toCompositeMonitorGen(1),
          nextSeq: cleanAfterSeq,
          latestSeq: cleanAfterSeq,
          overflowed: false,
          monitorGenMismatch: true,
          signals: [],
        };
      }
      const compGen = toCompositeMonitorGen(res.monitorGen);
      if (compGen <= 0) {
        return { ok: false, errorCode: "takeover_signal_evidence_inconsistent", error: "Invalid native monitorGen from Windows daemon." };
      }
      const mappedSignals = Array.isArray(res.signals)
        ? res.signals.map((s) => ({
            ...s,
            monitorGen: toCompositeMonitorGen(s?.monitorGen),
          }))
        : null;
      return {
        ...res,
        monitorGen: compGen,
        signals: mappedSignals,
      };
    } catch (error) {
      return { ok: false, errorCode: "takeover_signal_unavailable", error: error?.message || String(error) };
    }
  }

  function cancelScopedDirectUi(operationId, reason = "cancelled") {
    const opId = typeof operationId === "string" ? operationId.trim() : "";
    if (!opId) return Promise.resolve({ ok: false, errorCode: "invalid_arguments", error: "operationId is required." });
    rememberCancelledScopedOp(opId);
    if (useDaemon && daemonProc && !daemonProc.killed && daemonReady) {
      return sendDaemonCommand(["cancel-scoped-op", opId], 2000, {
        allowWhenFaulted: true,
        writeSyncIfReady: true,
      }).then((res) => ({ ok: Boolean(res?.ok !== false), ...(res || {}), operationId: opId, reason }));
    }
    return Promise.resolve({ ok: true, operationId: opId, reason, daemonNotRunning: true });
  }

  function setScopedCheckboxState(payload = {}) {
    const makeInvalidWinObs = (reason) => ({
      version: 1,
      observationValid: false,
      windowComplete: false,
      invalidReasons: [reason || "window_incomplete"],
      observedExternalMouseEvents: null,
      observedOwnMouseEchoEvents: null,
      controlEpochDelta: null,
      netCursorDisplacement: null,
    });
    if (destroyed) {
      return Promise.resolve({
        ok: false,
        errorCode: "cancelled",
        error: "Windows Computer Use backend has been destroyed.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("disconnected"),
      });
    }
    if (!useDaemon || scopedUnsupportedLatched || (cachedDaemonStatus && cachedDaemonStatus.scopedTakeoverSignalsSupported !== true)) {
      return Promise.resolve({
        ok: false,
        errorCode: "independent_direct_ui_unsupported",
        error: "Windows concurrent scoped Direct-UI requires active daemon mode with scopedTakeoverSignalsSupported.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("legacy_backend_missing_evidence"),
      });
    }
    const opId = typeof payload.operationId === "string" ? payload.operationId.trim() : "";
    const targetKey = typeof payload.targetKey === "string" ? payload.targetKey.trim() : "";
    if (!opId || !targetKey) {
      return Promise.resolve({
        ok: false,
        errorCode: "invalid_arguments",
        error: "Windows setScopedCheckboxState requires non-empty operationId and targetKey.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("window_incomplete"),
      });
    }
    if (isDirectUiBusy() || activeScopedTargets.has(targetKey)) {
      return Promise.resolve({
        ok: false,
        errorCode: "control_busy",
        error: "Target window or exclusive UIA operation is currently busy/draining.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("window_incomplete"),
      });
    }
    const resolved = resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, fsImpl });
    if (!resolved.exists) {
      return Promise.resolve({
        ok: false,
        errorCode: "native_helper_missing",
        error: `Windows Computer Use native helper not found (${resolved.path}).`,
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("legacy_backend_missing_evidence"),
      });
    }

    const baselineSignalSeq = Number(payload.baselineSignalSeq);
    const baselineMonitorGen = Number(payload.baselineMonitorGen);
    if (
      !Number.isSafeInteger(baselineSignalSeq) ||
      baselineSignalSeq < 0 ||
      !Number.isSafeInteger(baselineMonitorGen) ||
      baselineMonitorGen <= 0
    ) {
      return Promise.resolve({
        ok: false,
        errorCode: "takeover_signal_evidence_inconsistent",
        error: "Windows setScopedCheckboxState requires valid baselineSignalSeq and baselineMonitorGen.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("window_incomplete"),
      });
    }
    const decodedBaselineGen = fromCompositeMonitorGen(baselineMonitorGen);
    if (!decodedBaselineGen.ok) {
      return Promise.resolve({
        ok: false,
        errorCode: "takeover_signal_evidence_inconsistent",
        error: "Windows setScopedCheckboxState baselineMonitorGen belongs to a previous daemon lifecycle.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidWinObs("window_incomplete"),
      });
    }

    const timeoutMs = Math.max(200, Math.min(3000, Math.round(Number(payload.timeoutMs) || 1500)));
    const startStopSeq = stopSeq;
    const startDaemonSpawnGen = daemonSpawnGen;
    const deadlineMs = now() + timeoutMs;

    const makePreAbort = (code, error, reason = "cancelled") => ({
      ok: false,
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      actualChecked: null,
      outcomeState: "rejected_before_dispatch",
      sideEffectPossible: false,
      retrySafe: true,
      pointerObservation: makeInvalidWinObs(reason),
    });

    const checkBeforeWrite = () => {
      if (destroyed || stopSeq !== startStopSeq || cancelledScopedOpIds.has(opId)) {
        return makePreAbort("cancelled", "Windows backend cancelled/stopped before writing set-scoped-checkbox-b64.");
      }
      if (daemonSpawnGen !== startDaemonSpawnGen) {
        return makePreAbort("takeover_signal_evidence_inconsistent", "Windows daemon restarted before writing set-scoped-checkbox-b64.");
      }
      if (cachedDaemonStatus && cachedDaemonStatus.scopedTakeoverSignalsSupported !== true) {
        return makePreAbort(
          "independent_direct_ui_unsupported",
          "Loaded Windows computer-use.exe lacks scopedTakeoverSignalsSupported.",
          "legacy_backend_missing_evidence",
        );
      }
      if (typeof payload.shouldAbort === "function" && payload.shouldAbort()) {
        return makePreAbort("cancelled", "Windows setScopedCheckboxState aborted before writing to daemon stdin.");
      }
      if (now() >= deadlineMs) {
        return makePreAbort("operation_timeout", "Windows setScopedCheckboxState expired before dispatch.", "timeout");
      }
      return null;
    };

    const sanitizeKv = (s) => String(s || "").replace(/[\r\n=]/g, " ");
    const encodeStr = (s) => Buffer.from(String(s || ""), "utf8").toString("base64");
    const kvLines = [
      "scoped_mode=1",
      `operation_id=${sanitizeKv(opId)}`,
      `target_key=${sanitizeKv(targetKey)}`,
      `pid=${Math.round(Number(payload.pid) || 0)}`,
      `window_title_b64=${encodeStr(payload.window_title)}`,
      `window_identifier_b64=${encodeStr(payload.window_identifier)}`,
      `window_native_handle=${Math.round(Number(payload.window_native_handle) || 0)}`,
      `element_identifier_b64=${encodeStr(payload.element_identifier)}`,
      `element_title_b64=${encodeStr(payload.element_title)}`,
      `expected_checked=${payload.expectedChecked ? 1 : 0}`,
      `target_checked=${payload.targetChecked ? 1 : 0}`,
      `timeout_ms=${timeoutMs}`,
      `baseline_signal_seq=${baselineSignalSeq}`,
      `baseline_monitor_gen=${decodedBaselineGen.nativeGen}`,
    ].join("\n");
    const b64 = Buffer.from(kvLines, "utf8").toString("base64");

    const myToken = {};
    let writtenReqId = null;
    let keepLockedUntilDaemonReplies = false;
    activeScopedOps.set(opId, { targetKey, reqId: null, procState: null, token: myToken });
    activeScopedTargets.set(targetKey, opId);

    const finalize = (res) => {
      if (
        res &&
        typeof res === "object" &&
        (res.errorCode === "unknown_command" ||
          res.errorCode === "unsupported_operation" ||
          (res.errorCode === "invalid_arguments" && typeof res.error === "string" && res.error.toLowerCase().includes("unsupported command")))
      ) {
        scopedUnsupportedLatched = true;
        return makePreAbort(
          "independent_direct_ui_unsupported",
          "Loaded Windows computer-use.exe does not support concurrent set-scoped-checkbox-b64; rebuild helper.",
          "legacy_backend_missing_evidence",
        );
      }
      if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
        const isTimeout = res?.errorCode === "helper_timeout" || res?.errorCode === "operation_timeout";
        if (isTimeout && writtenReqId && scopedOpByReqId.has(writtenReqId)) {
          // Keep targetKey pinned until the real daemon NDJSON reply arrives or daemon exits!
          keepLockedUntilDaemonReplies = true;
          void cancelScopedDirectUi(opId, "timeout");
        }
        const reason = isTimeout
          ? "timeout"
          : (res?.errorCode === "cancelled" ? "cancelled" : "disconnected");
        return {
          ok: false,
          errorCode: "outcome_unknown",
          error: res?.error || "Windows UIA setScopedCheckboxState ended without verifiable pre-dispatch proof.",
          dispatched: true,
          changed: null,
          actualChecked: null,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidWinObs(reason),
        };
      }
      if (res.pointerObservation === undefined) {
        return { ...res, pointerObservation: makeInvalidWinObs("legacy_backend_missing_evidence") };
      }
      return res;
    };

    const writeScopedNow = () => new Promise((resolve) => {
      const pre = checkBeforeWrite();
      if (pre) return resolve(pre);
      if (!daemonProc || daemonProc.killed || !daemonProcState || daemonProcState.stopping || daemonProcState.proc !== daemonProc) {
        return resolve(makePreAbort("input_listener_unavailable", "Windows daemon not running.", "disconnected"));
      }
      const reqId = `r${++daemonSeq}`;
      writtenReqId = reqId;
      const procState = daemonProcState;
      activeScopedOps.set(opId, { targetKey, reqId, procState, token: myToken });
      scopedOpByReqId.set(reqId, { operationId: opId, targetKey, procState, token: myToken });

      const timer = setTimeout(() => {
        pendingReqs.delete(reqId);
        resolve({ ok: false, errorCode: "helper_timeout", error: `Windows helper daemon timed out on set-scoped-checkbox-b64 after ${timeoutMs + 2000}ms` });
      }, timeoutMs + 2000);
      timer.unref?.();
      pendingReqs.set(reqId, { resolve, timer });
      try {
        daemonProc.stdin.write(`${reqId}\tset-scoped-checkbox-b64\t${b64}\n`);
      } catch (err) {
        clearTimeout(timer);
        pendingReqs.delete(reqId);
        releaseScopedOpLock(opId, targetKey, myToken, reqId);
        resolve({ ok: false, errorCode: "helper_exec_failed", error: err?.message || String(err) });
      }
    });

    return ensureDaemonStarted()
      .then((started) => {
        if (!started.ok) {
          return {
            ...started,
            dispatched: false,
            changed: false,
            actualChecked: null,
            outcomeState: "rejected_before_dispatch",
            sideEffectPossible: false,
            retrySafe: true,
            pointerObservation: makeInvalidWinObs("disconnected"),
          };
        }
        const pre = checkBeforeWrite();
        if (pre) return pre;
        return writeScopedNow().then(finalize);
      })
      .catch((error) => ({
        ok: false,
        errorCode: "outcome_unknown",
        error: error?.message || String(error),
        dispatched: true,
        changed: null,
        actualChecked: null,
        outcomeState: "unknown",
        sideEffectPossible: true,
        retrySafe: false,
        pointerObservation: makeInvalidWinObs("exception"),
      }))
      .finally(() => {
        if (!keepLockedUntilDaemonReplies) {
          releaseScopedOpLock(opId, targetKey, myToken, writtenReqId);
        }
      });
  }

  function destroy() {
    destroyed = true;
    // terminateChild sends emergency-release + shutdown with 600ms grace before force-kill
    stopMonitor();
  }

  function hasNativeHelper() {
    return resolveWindowsHelperPath({ appRoot, resourcesPath, isPackaged, arch, platform, fsImpl, verifyPe }).exists;
  }

  return {
    platform: "win32",
    hasNativeHelper,
    getStatus,
    startMonitor,
    stopMonitor,
    getForegroundWindow,
    getPointerTargetWindow,
    setClickThroughOverlayWindowIds,
    drainTakeoverSignals,
    setScopedTakeoverWatch,
    cancelActive,
    emergencyRelease,
    captureDisplay,
    moveMouse,
    clickMouse,
    dragMouse,
    scrollMouse,
    typeText,
    pressKey,
    setCheckboxState,
    setScopedCheckboxState,
    cancelScopedDirectUi,
    supportsConcurrentDirectUi,
    hasActiveScopedDirectUi,
    isDirectUiBusy,
    destroy,
  };
}

module.exports = {
  resolveWindowsHelperPath,
  createWindowsComputerUseBackend,
};
