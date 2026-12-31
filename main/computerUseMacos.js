"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REQUIRED_MACOS_NATIVE_ABI_VERSION = 3;

function resolveMacosAddonPath({ appRoot = path.resolve(__dirname, ".."), arch = process.arch, fsImpl = fs } = {}) {
  const candidates = [
    path.join(appRoot, "native", "computer-use", "bin", arch, "computer_use.node"),
    path.join(appRoot.replace(/app\.asar$/, "app.asar.unpacked"), "native", "computer-use", "bin", arch, "computer_use.node"),
  ];
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) {
        return candidate;
      }
    } catch (_e) {
      /* try next */
    }
  }
  return candidates[0];
}

function createMacosComputerUseBackend(deps = {}) {
  const {
    desktopCapturer,
    systemPreferences,
    appRoot = path.resolve(__dirname, ".."),
    arch = process.arch,
    addonPath: addonPathOverride = null,
    loadAddon = require,
    fsImpl = fs,
    onEvent = null,
  } = deps;

  let addon = null;
  let addonError = null;
  let eventCallbackRegistered = false;
  let destroyed = false;
  let activeCheckboxToken = null;
  const activeScopedOps = new Map(); // operationId -> { targetKey, token }
  const activeScopedTargets = new Map(); // targetKey -> operationId
  const cancelledScopedOpIds = new Set(); // bounded early-cancel tombstone set
  let monitorOpSeq = 0;

  function rememberCancelledScopedOp(opId) {
    if (!opId) return;
    cancelledScopedOpIds.add(opId);
    while (cancelledScopedOpIds.size > 256) {
      const oldest = cancelledScopedOpIds.values().next().value;
      if (oldest === undefined) break;
      cancelledScopedOpIds.delete(oldest);
    }
  }
  let listenerFaultSeq = 0;
  let inputAbortSeq = 0;
  let pendingStart = null; // { seq, explicitReset, faultSeq, started, promise }
  let monitorOpChain = Promise.resolve();

  function bumpInputAbortSeq() {
    inputAbortSeq += 1;
  }

  function handleNativeEvent(ev) {
    if (ev && (ev.event === "listener_fault" || ev.event === "user_preempted" || ev.event === "session_locked")) {
      bumpInputAbortSeq();
    }
    if (ev && ev.event === "listener_fault") {
      listenerFaultSeq += 1;
      pendingStart = null;
    }
    if (typeof onEvent === "function") {
      onEvent(ev);
    }
  }

  function ensureAddon() {
    if (addon) return { ok: true, addon };
    const resolvedPath = addonPathOverride || resolveMacosAddonPath({ appRoot, arch, fsImpl });
    try {
      addon = loadAddon(resolvedPath);
      addonError = null;
      if (typeof addon.setEventCallback === "function" && !eventCallbackRegistered) {
        try {
          addon.setEventCallback(handleNativeEvent);
          eventCallbackRegistered = true;
        } catch (_e) {
          /* ignore */
        }
      }
      return { ok: true, addon };
    } catch (error) {
      addonError = error?.message || String(error);
      return {
        ok: false,
        errorCode: "native_addon_unavailable",
        error: `macOS Computer Use native addon could not be loaded (${resolvedPath}): ${addonError}`,
      };
    }
  }

  const inFlightStatusByKey = new Map();

  function hasStaticRequiredAbi(loaded) {
    if (!loaded || !loaded.ok || !loaded.addon) return false;
    const addonAbiVersion = Number.isFinite(Number(loaded.addon.abiVersion)) ? Number(loaded.addon.abiVersion) : 0;
    return Boolean(
      addonAbiVersion >= REQUIRED_MACOS_NATIVE_ABI_VERSION &&
      typeof loaded.addon.startMonitor === "function" &&
      typeof loaded.addon.setEventCallback === "function" &&
      typeof loaded.addon.getStatusAsync === "function" &&
      typeof loaded.addon.getProcessIdentity === "function",
    );
  }

  function buildPermissionsFromNativeStatus(loaded, nativeStatus, statusError) {
    // Strict fail-closed ABI check FIRST: reject outdated binaries (including v1/v2 addons lacking async
    // getStatusAsync / getProcessIdentity) so old binaries NEVER fall back to main-thread sync TCC or
    // allow captureDisplay() with stale sessionLocked=false!
    const addonAbiVersion = loaded.ok
      ? (Number.isFinite(Number(loaded.addon.abiVersion))
          ? Number(loaded.addon.abiVersion)
          : (Number.isFinite(Number(nativeStatus?.abiVersion)) ? Number(nativeStatus.abiVersion) : 0))
      : 0;
    const hasRequiredAbi = Boolean(
      loaded.ok &&
      addonAbiVersion >= REQUIRED_MACOS_NATIVE_ABI_VERSION &&
      typeof loaded.addon.startMonitor === "function" &&
      typeof loaded.addon.setEventCallback === "function" &&
      typeof loaded.addon.getStatusAsync === "function" &&
      typeof loaded.addon.getProcessIdentity === "function",
    );
    const abiMismatch = Boolean(loaded.ok && !hasRequiredAbi);
    const abiError = abiMismatch
      ? `Loaded macOS computer_use.node ABI version (${addonAbiVersion}) is outdated (requires >= ${REQUIRED_MACOS_NATIVE_ABI_VERSION} with async getStatusAsync & getProcessIdentity); rebuild with 'node scripts/build-computer-use.cjs'.`
      : null;

    const statusFailed = Boolean(nativeStatus && nativeStatus.ok === false);
    const effectiveStatusError = abiError || statusError || (statusFailed
      ? String(nativeStatus.error || nativeStatus.errorCode || "Native macOS status probe returned ok=false.")
      : null);
    const validNativeStatus = (!abiMismatch && nativeStatus && !statusFailed) ? nativeStatus : null;

    let accessibilityGranted = Boolean(validNativeStatus?.accessibilityGranted);
    let accessibilityStatus = accessibilityGranted ? "granted" : "not-granted";
    if (abiMismatch) {
      accessibilityGranted = false;
      accessibilityStatus = "abi_mismatch";
    } else if (
      !validNativeStatus &&
      !effectiveStatusError &&
      typeof systemPreferences?.isTrustedAccessibilityClient === "function"
    ) {
      try {
        accessibilityGranted = Boolean(systemPreferences.isTrustedAccessibilityClient(false));
        accessibilityStatus = accessibilityGranted ? "granted" : "not-granted";
      } catch (_e) {
        accessibilityGranted = false;
        accessibilityStatus = "not-granted";
      }
    }

    let screenStatus = "unknown";
    let screenRecordingGranted = Boolean(validNativeStatus?.screenRecordingGranted);
    // Avoid a redundant synchronous main-thread TCC XPC call via systemPreferences.getMediaAccessStatus("screen")
    // when the native addon already queried CGPreflightScreenCaptureAccess(), failed, or has an ABI mismatch.
    if (abiMismatch) {
      screenRecordingGranted = false;
      screenStatus = "abi_mismatch";
    } else if (effectiveStatusError) {
      screenRecordingGranted = false;
      screenStatus = "error";
    } else if (validNativeStatus && typeof validNativeStatus.screenRecordingGranted === "boolean") {
      screenStatus = screenRecordingGranted ? "granted" : "denied";
    } else if (typeof systemPreferences?.getMediaAccessStatus === "function") {
      try {
        screenStatus = String(systemPreferences.getMediaAccessStatus("screen") || "unknown").trim().toLowerCase();
        if (screenStatus === "granted") {
          screenRecordingGranted = true;
        } else if (screenStatus === "denied" || screenStatus === "restricted" || screenStatus === "not-determined") {
          screenRecordingGranted = false;
        }
      } catch (_e) {
        /* keep preflight result */
      }
    } else {
      screenStatus = screenRecordingGranted ? "granted" : "not-granted";
    }

    const listenerHealthy = Boolean(
      loaded.ok &&
      hasRequiredAbi &&
      validNativeStatus &&
      !effectiveStatusError &&
      validNativeStatus.listenerHealthy === true &&
      !validNativeStatus.faultListenerLost,
    );
    const faultListenerLost = Boolean(
      !loaded.ok ||
      !hasRequiredAbi ||
      !validNativeStatus ||
      effectiveStatusError ||
      validNativeStatus.faultListenerLost,
    );
    const secureInputActive = Boolean(validNativeStatus?.secureInputActive);
    const sessionLocked = Boolean(validNativeStatus?.sessionLocked);

    return {
      nativeAvailable: loaded.ok,
      nativeAbiVersion: addonAbiVersion,
      abiMismatch,
      nativeError: loaded.ok ? (abiError || effectiveStatusError) : loaded.error,
      accessibility: {
        granted: accessibilityGranted,
        status: accessibilityStatus,
      },
      screenRecording: {
        granted: screenRecordingGranted,
        status: screenStatus,
      },
      listenAccessGranted: typeof validNativeStatus?.listenAccessGranted === "boolean"
        ? validNativeStatus.listenAccessGranted
        : false,
      monitorRunning: Boolean(validNativeStatus?.monitorRunning),
      listenerHealthy,
      faultListenerLost,
      secureInputActive,
      sessionLocked,
      controlEpoch: Number.isFinite(Number(validNativeStatus?.controlEpoch)) ? Number(validNativeStatus.controlEpoch) : 1,
      cooldownRemainingMs: Number.isFinite(Number(validNativeStatus?.cooldownRemainingMs))
        ? Math.max(0, Number(validNativeStatus.cooldownRemainingMs))
        : 0,
      lastPreemptAtMs: Number.isFinite(Number(validNativeStatus?.lastPreemptAtMs))
        ? Number(validNativeStatus.lastPreemptAtMs)
        : 0,
      lastPreemptKind: typeof validNativeStatus?.lastPreemptKind === "string" ? validNativeStatus.lastPreemptKind : "none",
      mouseOwnEchoCount: Number.isFinite(Number(validNativeStatus?.mouseOwnEchoCount)) ? Number(validNativeStatus.mouseOwnEchoCount) : 0,
      keyOwnEchoCount: Number.isFinite(Number(validNativeStatus?.keyOwnEchoCount)) ? Number(validNativeStatus.keyOwnEchoCount) : 0,
      ownEchoCount: Number.isFinite(Number(validNativeStatus?.ownEchoCount)) ? Number(validNativeStatus.ownEchoCount) : 0,
      foregroundWindow: validNativeStatus?.foregroundWindow || null,
      responsibleIdentity: validNativeStatus
        ? {
            pid: validNativeStatus.pid,
            processPath: validNativeStatus.processPath || "",
            responsiblePid: validNativeStatus.responsiblePid,
            responsiblePath: validNativeStatus.responsiblePath || "",
          }
        : {
            pid: process.pid,
            processPath: process.execPath || "",
            responsiblePid: null,
            responsiblePath: "",
          },
      cursor: validNativeStatus && Number.isFinite(validNativeStatus.cursorX) && Number.isFinite(validNativeStatus.cursorY)
        ? { x: validNativeStatus.cursorX, y: validNativeStatus.cursorY }
        : null,
    };
  }

  function readPermissionsReadOnly(options = {}) {
    const loaded = ensureAddon();
    if (loaded.ok && !hasStaticRequiredAbi(loaded)) {
      // Fail closed immediately on outdated ABI (< v3) without calling legacy sync getStatus() or systemPreferences.
      return buildPermissionsFromNativeStatus(loaded, null, null);
    }
    let nativeStatus = null;
    let statusError = null;
    const includeForegroundWindow = options?.includeForegroundWindow !== false;
    const includeCursor = options?.includeCursor !== false;
    if (loaded.ok && typeof loaded.addon.getStatus === "function") {
      try {
        nativeStatus = loaded.addon.getStatus({ includeForegroundWindow, includeCursor });
      } catch (err) {
        nativeStatus = null;
        statusError = err?.message || String(err);
      }
    }
    return buildPermissionsFromNativeStatus(loaded, nativeStatus, statusError);
  }

  // Non-blocking live permission/session/security status probe off CrBrowserMain.
  // Background callers may coalesce in-flight probes (coalesce: true, zero settled cache).
  // Action/capture prechecks pass coalesce: false so they ALWAYS start a fresh live OS probe.
  function readPermissionsAsync(options = {}) {
    const loaded = ensureAddon();
    const includeForegroundWindow = Boolean(options?.includeForegroundWindow);
    const includeCursor = options?.includeCursor !== false;
    const coalesce = options?.coalesce !== false;
    if (!loaded.ok) {
      return Promise.resolve(buildPermissionsFromNativeStatus(loaded, null, loaded.error));
    }
    if (!hasStaticRequiredAbi(loaded) || typeof loaded.addon.getStatusAsync !== "function") {
      // Fail closed immediately on outdated ABI (< v3 or missing getStatusAsync) WITHOUT silently
      // falling back to blocking main-thread sync getStatus().
      return Promise.resolve(buildPermissionsFromNativeStatus(loaded, null, null));
    }
    const key = `${includeForegroundWindow ? 1 : 0}:${includeCursor ? 1 : 0}`;
    if (coalesce) {
      const existing = inFlightStatusByKey.get(key);
      if (existing) return existing;
    }
    const pending = Promise.resolve()
      .then(() => loaded.addon.getStatusAsync({ includeForegroundWindow, includeCursor }))
      .then(
        (nativeStatus) => buildPermissionsFromNativeStatus(loaded, nativeStatus, null),
        (err) => buildPermissionsFromNativeStatus(loaded, null, err?.message || String(err)),
      )
      .finally(() => {
        if (coalesce && inFlightStatusByKey.get(key) === pending) {
          inFlightStatusByKey.delete(key);
        }
      });
    if (coalesce) {
      inFlightStatusByKey.set(key, pending);
    }
    return pending;
  }

  function startMonitor(options = {}) {
    if (destroyed) {
      return Promise.resolve({
        ok: false,
        listenerHealthy: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
      });
    }
    const loaded = ensureAddon();
    if (!loaded.ok) {
      return Promise.resolve({
        ...loaded,
        listenerHealthy: false,
        faultListenerLost: true,
      });
    }
    const loadedAbi = Number.isFinite(Number(loaded.addon.abiVersion)) ? Number(loaded.addon.abiVersion) : 0;
    if (
      loadedAbi < REQUIRED_MACOS_NATIVE_ABI_VERSION ||
      typeof loaded.addon.startMonitor !== "function" ||
      typeof loaded.addon.setEventCallback !== "function" ||
      typeof loaded.addon.getStatusAsync !== "function" ||
      typeof loaded.addon.getProcessIdentity !== "function"
    ) {
      // Strict fail-closed: outdated addon cannot guarantee non-blocking status or user-takeover protection
      return Promise.resolve({
        ok: false,
        listenerHealthy: false,
        faultListenerLost: true,
        errorCode: "native_abi_mismatch",
        error: `Loaded macOS computer_use.node ABI (${loadedAbi}) is outdated (requires >= ${REQUIRED_MACOS_NATIVE_ABI_VERSION} with async getStatusAsync & getProcessIdentity); rebuild native addon (fail-closed).`,
      });
    }
    const explicitReset = Boolean(options && options.explicitReset === true);
    // Coalesce into an active start in the same unbroken generation without bumping monitorOpSeq:
    // - Routine start(false) waits on the queued/in-flight start (preserving explicitReset without elevating routine starts).
    // - Duplicate explicitReset(true) coalesces only while the prior explicitReset is still queued.
    // - Never coalesces across stopMonitor, destroy, settlement, or a new listener_fault.
    if (
      pendingStart &&
      pendingStart.seq === monitorOpSeq &&
      pendingStart.faultSeq === listenerFaultSeq &&
      (!explicitReset || (pendingStart.explicitReset && !pendingStart.started))
    ) {
      return pendingStart.promise;
    }

    const mySeq = ++monitorOpSeq;
    const entry = {
      seq: mySeq,
      explicitReset,
      faultSeq: listenerFaultSeq,
      started: false,
      promise: null,
    };
    const run = async () => {
      try {
        if (destroyed) {
          return {
            ok: false,
            listenerHealthy: false,
            errorCode: "cancelled",
            error: "macOS Computer Use backend has been destroyed.",
          };
        }
        if (listenerFaultSeq !== entry.faultSeq) {
          return {
            ok: false,
            listenerHealthy: false,
            faultListenerLost: true,
            errorCode: "input_listener_unavailable",
            error: "macOS monitor start aborted because a new listener fault occurred before start executed.",
          };
        }
        if (monitorOpSeq !== mySeq) {
          return {
            ok: false,
            listenerHealthy: false,
            errorCode: "cancelled",
            error: "macOS startMonitor superseded by a newer lifecycle request.",
          };
        }
        entry.started = true;
        const res = await loaded.addon.startMonitor(explicitReset);
        if (destroyed) {
          return {
            ok: false,
            listenerHealthy: false,
            errorCode: "cancelled",
            error: "macOS Computer Use backend has been destroyed.",
          };
        }
        if (listenerFaultSeq !== entry.faultSeq && (!res || res.ok !== false)) {
          return {
            ok: false,
            listenerHealthy: false,
            faultListenerLost: true,
            errorCode: "input_listener_unavailable",
            error: "macOS input listener faulted while startMonitor was completing.",
          };
        }
        return res;
      } catch (error) {
        return {
          ok: false,
          listenerHealthy: false,
          faultListenerLost: true,
          errorCode: "input_listener_unavailable",
          error: error?.message || String(error),
        };
      } finally {
        if (pendingStart === entry) {
          pendingStart = null;
        }
      }
    };
    const next = monitorOpChain.then(run, run);
    entry.promise = next;
    pendingStart = entry;
    monitorOpChain = next.catch(() => {});
    return next;
  }

  function stopMonitor() {
    bumpInputAbortSeq();
    pendingStart = null;
    if (!addon || typeof addon.stopMonitor !== "function") {
      ++monitorOpSeq;
      return Promise.resolve({ ok: true });
    }
    const mySeq = ++monitorOpSeq;
    const targetAddon = addon;
    const run = async () => {
      if (monitorOpSeq !== mySeq) {
        // Superseded by a newer startMonitor/stopMonitor; never tear down a newer monitor!
        return { ok: true, superseded: true };
      }
      try {
        return await targetAddon.stopMonitor();
      } catch (_e) {
        return { ok: true };
      }
    };
    const next = monitorOpChain.then(run, run);
    monitorOpChain = next.catch(() => {});
    return next;
  }

  function getForegroundWindow() {
    const loaded = ensureAddon();
    if (!loaded.ok) return null;
    if (typeof loaded.addon.getForegroundWindow === "function") {
      try {
        const res = loaded.addon.getForegroundWindow();
        return res?.foregroundWindow || null;
      } catch (_e) {
        return null;
      }
    }
    return readPermissionsReadOnly().foregroundWindow || null;
  }

  function cancelActive(reason = "cancelled") {
    bumpInputAbortSeq();
    if (!addon || typeof addon.cancelActive !== "function") {
      return { ok: true, cancelSignaled: true, releaseDeferred: false, releasedInputs: [], reason };
    }
    try {
      const res = addon.cancelActive();
      return { ok: true, ...res, reason };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), releasedInputs: [] };
    }
  }

  async function emergencyRelease(reason = "emergency_stop") {
    bumpInputAbortSeq();
    if (!addon || typeof addon.emergencyRelease !== "function") {
      return { ok: true, releasedInputs: [], reason };
    }
    try {
      const res = await addon.emergencyRelease();
      return { ok: true, ...res, reason };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), releasedInputs: [] };
    }
  }

  function evaluateShouldAbort(shouldAbort, fallbackMessage) {
    if (typeof shouldAbort !== "function") return null;
    const aborted = shouldAbort();
    if (!aborted) return null;
    if (typeof aborted === "object" && aborted.errorCode) {
      return {
        ok: false,
        errorCode: String(aborted.errorCode),
        error: String(aborted.error || fallbackMessage || "Desktop control operation was aborted."),
      };
    }
    return {
      ok: false,
      errorCode: "cancelled",
      error: fallbackMessage || "Desktop control operation was aborted.",
    };
  }

  async function captureDisplay(display, options = {}) {
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
      };
    }
    const preAbort = evaluateShouldAbort(options?.shouldAbort, "Desktop screenshot was aborted before permission check.");
    if (preAbort) return preAbort;

    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
      };
    }
    const postPermAbort = evaluateShouldAbort(options?.shouldAbort, "Desktop screenshot was aborted during permission check.");
    if (postPermAbort) return postPermAbort;

    if (perms.abiMismatch) {
      return {
        ok: false,
        errorCode: "native_abi_mismatch",
        error: perms.nativeError || "Loaded macOS computer_use.node ABI is outdated; rebuild native addon.",
        permissions: perms,
      };
    }
    if (perms.sessionLocked) {
      return {
        ok: false,
        errorCode: "session_locked",
        error: "macOS 当前处于锁屏或非活动控制台会话，无法截屏。",
        permissions: perms,
      };
    }
    if (!perms.screenRecording.granted) {
      return {
        ok: false,
        errorCode: "screen_recording_denied",
        error: "macOS 屏幕录制权限未授予当前进程责任实体。请在 FlopsDesktop 设置 → 权限引导中完成「屏幕录制」授权后重启应用。",
        permissions: perms,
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
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
      };
    }
    const postCaptureAbort = evaluateShouldAbort(options?.shouldAbort, "Desktop screenshot was aborted while capturing screen.");
    if (postCaptureAbort) return postCaptureAbort;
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
        error: "Screen capture returned an empty image (verify macOS Screen Recording permission).",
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

  function isDirectUiBusy() {
    return activeCheckboxToken !== null;
  }

  function hasActiveScopedDirectUi() {
    return activeScopedOps.size > 0;
  }

  function supportsConcurrentDirectUi() {
    const loaded = ensureAddon();
    if (!loaded.ok) return false;
    if (!hasStaticRequiredAbi(loaded)) return false;
    return Boolean(
      typeof loaded.addon.setScopedCheckboxState === "function" &&
      typeof loaded.addon.cancelScopedDirectUi === "function" &&
      typeof loaded.addon.drainTakeoverSignals === "function" &&
      typeof loaded.addon.readMonotonicUptimeRawNs === "function",
    );
  }

  async function requireInputReadyAsync(options = {}) {
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
      };
    }
    const preAbort = evaluateShouldAbort(options?.shouldAbort, "Desktop control input was aborted before preflight check.");
    if (preAbort) return preAbort;
    if (activeCheckboxToken !== null || activeScopedOps.size > 0) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX direct UI operation has not yet settled; refusing concurrent desktop input.",
      };
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const startAbortSeq = inputAbortSeq;
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
      };
    }
    const postAbort = evaluateShouldAbort(options?.shouldAbort, "Desktop control input was aborted during preflight status check.");
    if (postAbort) return postAbort;
    if (inputAbortSeq !== startAbortSeq) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "Desktop control input was aborted during preflight status check.",
      };
    }
    if (activeCheckboxToken !== null || activeScopedOps.size > 0) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX direct UI operation has not yet settled; refusing concurrent desktop input.",
      };
    }
    if (perms.abiMismatch) {
      return {
        ok: false,
        errorCode: "native_abi_mismatch",
        error: perms.nativeError || "Loaded macOS computer_use.node ABI is outdated; rebuild native addon.",
        permissions: perms,
      };
    }
    if (!perms.accessibility.granted) {
      return {
        ok: false,
        errorCode: "accessibility_denied",
        error: "macOS 辅助功能（Accessibility）权限未授予当前进程责任实体。请在 FlopsDesktop 设置 → 权限引导中完成「设备控制（辅助功能）」授权。",
        permissions: perms,
      };
    }
    if (perms.sessionLocked) {
      return {
        ok: false,
        errorCode: "session_locked",
        error: "macOS 桌面会话当前处于锁屏或后台用户状态，已拒绝输入注入。",
      };
    }
    if (perms.secureInputActive) {
      return {
        ok: false,
        errorCode: "secure_input_active",
        error: "macOS 当前处于安全输入模式（如密码框或系统认证弹窗），已拒绝输入注入。",
      };
    }
    return { ok: true, addon: loaded.addon };
  }

  async function moveMouse(point, options = {}) {
    const ready = await requireInputReadyAsync(options);
    if (!ready.ok) return ready;
    return ready.addon.moveMouse(point.globalLogicalX, point.globalLogicalY);
  }

  async function clickMouse(point, { buttonIndex, clickCount, modifierMask, restoreCursor = false, shouldAbort } = {}) {
    const ready = await requireInputReadyAsync({ shouldAbort });
    if (!ready.ok) return ready;
    return ready.addon.clickMouse(
      point.globalLogicalX,
      point.globalLogicalY,
      buttonIndex,
      clickCount,
      modifierMask,
      Boolean(restoreCursor),
    );
  }

  async function dragMouse(fromPoint, toPoint, { buttonIndex, durationMs, modifierMask, restoreCursor = false, shouldAbort } = {}) {
    const ready = await requireInputReadyAsync({ shouldAbort });
    if (!ready.ok) return ready;
    if (typeof ready.addon.dragMouse !== "function") {
      return {
        ok: false,
        errorCode: "unsupported_operation",
        error: "Loaded macOS computer_use.node does not support dragMouse; rebuild native addon.",
      };
    }
    return ready.addon.dragMouse(
      fromPoint.globalLogicalX,
      fromPoint.globalLogicalY,
      toPoint.globalLogicalX,
      toPoint.globalLogicalY,
      buttonIndex,
      durationMs,
      modifierMask,
      Boolean(restoreCursor),
    );
  }

  async function scrollMouse(point, { deltaX, deltaY, restoreCursor = false, shouldAbort } = {}) {
    const ready = await requireInputReadyAsync({ shouldAbort });
    if (!ready.ok) return ready;
    return ready.addon.scrollMouse(
      point.globalLogicalX,
      point.globalLogicalY,
      deltaX,
      deltaY,
      Boolean(restoreCursor),
    );
  }

  async function typeText(text, options = {}) {
    const ready = await requireInputReadyAsync(options);
    if (!ready.ok) return ready;
    return ready.addon.typeText(text);
  }

  async function pressKey({ keyCode, modifierMask, shouldAbort } = {}) {
    const ready = await requireInputReadyAsync({ shouldAbort });
    if (!ready.ok) return ready;
    return ready.addon.pressKey(keyCode, modifierMask);
  }

  async function setCheckboxState(payload = {}) {
    if (destroyed) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      };
    }
    if (typeof payload.shouldAbort === "function" && payload.shouldAbort()) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS AX setCheckboxState aborted before dispatch.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      };
    }
    if (activeCheckboxToken !== null) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX setCheckboxState native call has not yet settled; refusing overlapping execution.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: {
          version: 1,
          observationValid: false,
          windowComplete: false,
          invalidReasons: ["window_incomplete"],
          observedExternalMouseEvents: null,
          observedOwnMouseEchoEvents: null,
          controlEpochDelta: null,
          netCursorDisplacement: null,
        },
      };
    }
    const makeInvalidObs = (reason) => ({
      version: 1,
      observationValid: false,
      windowComplete: false,
      invalidReasons: [reason || "window_incomplete"],
      observedExternalMouseEvents: null,
      observedOwnMouseEchoEvents: null,
      controlEpochDelta: null,
      netCursorDisplacement: null,
    });
    const mapReadyReason = (code) => {
      if (code === "accessibility_denied") return "permission_missing";
      if (code === "input_listener_unavailable") return "listener_unhealthy";
      if (code === "cancelled" || code === "interrupted_by_user") return "cancelled";
      if (code === "operation_timeout") return "timeout";
      return "window_incomplete";
    };
    const ready = await requireInputReadyAsync();
    if (destroyed || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS AX setCheckboxState aborted before dispatch.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("cancelled"),
      };
    }
    if (activeCheckboxToken !== null) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX setCheckboxState native call has not yet settled; refusing overlapping execution.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      };
    }
    if (!ready.ok) {
      return {
        ...ready,
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs(mapReadyReason(ready.errorCode)),
      };
    }
    if (typeof ready.addon.setCheckboxState !== "function") {
      return {
        ok: false,
        errorCode: "unsupported_operation",
        error: "Loaded macOS computer_use.node does not support setCheckboxState; rebuild native addon.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("legacy_backend_missing_evidence"),
      };
    }
    const timeoutMs = Math.max(200, Math.min(5000, Math.round(Number(payload.timeoutMs) || 2500)));
    const nativeArgs = {
      pid: payload.pid,
      expectedForegroundPid: Number.isInteger(Number(payload.expectedForegroundPid)) ? Number(payload.expectedForegroundPid) : 0,
      windowTitle: payload.window_title || "",
      windowIdentifier: payload.window_identifier || "",
      elementIdentifier: payload.element_identifier || "",
      elementTitle: payload.element_title || "",
      expectedChecked: Boolean(payload.expectedChecked),
      targetChecked: Boolean(payload.targetChecked),
      timeoutMs,
    };
    const jsTimeoutMs = timeoutMs + 2500;
    const myToken = {};
    activeCheckboxToken = myToken;
    const releaseMyToken = () => {
      if (activeCheckboxToken === myToken) {
        activeCheckboxToken = null;
      }
    };
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // Actively signal native cancel so a queued or pre-dispatch AX worker cannot late-dispatch after timeout (P0-2)
        // Keep activeCheckboxToken pinned until callPromise actually settles (S1A & B1)!
        try {
          cancelActive("timeout");
        } catch (_e) {
          /* ignore */
        }
        resolve({
          ok: false,
          errorCode: "outcome_unknown",
          error: `macOS AX setCheckboxState timed out after ${jsTimeoutMs}ms; cancel signaled, side effects cannot be ruled out and must not be retried blindly.`,
          dispatched: true,
          changed: null,
          actualChecked: null,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidObs("timeout"),
        });
      }, jsTimeoutMs);

      let callPromise;
      try {
        callPromise = Promise.resolve(ready.addon.setCheckboxState(nativeArgs));
      } catch (error) {
        releaseMyToken();
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            actualChecked: null,
            outcomeState: "unknown",
            sideEffectPossible: true,
            retrySafe: false,
            pointerObservation: makeInvalidObs("exception"),
          });
        }
        return;
      }

      callPromise.then(
        (res) => {
          releaseMyToken();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
            resolve({
              ok: false,
              errorCode: "outcome_unknown",
              error: res?.error || "macOS AX setCheckboxState returned without verifiable dispatched proof.",
              dispatched: true,
              changed: null,
              actualChecked: null,
              outcomeState: "unknown",
              sideEffectPossible: true,
              retrySafe: false,
              pointerObservation: makeInvalidObs("malformed_observation"),
            });
            return;
          }
          if (res.pointerObservation === undefined) {
            resolve({
              ...res,
              pointerObservation: makeInvalidObs("legacy_backend_missing_evidence"),
            });
            return;
          }
          resolve(res);
        },
        (error) => {
          releaseMyToken();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            actualChecked: null,
            outcomeState: "unknown",
            sideEffectPossible: true,
            retrySafe: false,
            pointerObservation: makeInvalidObs("exception"),
          });
        },
      );
    });
  }

  function getPointerTargetWindow() {
    const loaded = ensureAddon();
    if (!loaded.ok || typeof loaded.addon.getPointerTargetWindow !== "function") {
      return null;
    }
    try {
      const res = loaded.addon.getPointerTargetWindow();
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

  function setScopedTakeoverWatch(active) {
    if (destroyed) return { ok: false, errorCode: "cancelled" };
    const loaded = ensureAddon();
    if (!loaded.ok || typeof loaded.addon.setScopedTakeoverWatch !== "function") {
      return { ok: false, errorCode: "independent_direct_ui_unsupported" };
    }
    try {
      return loaded.addon.setScopedTakeoverWatch(Boolean(active));
    } catch (error) {
      return { ok: false, errorCode: "native_exception", error: error?.message || String(error) };
    }
  }

  function drainTakeoverSignals({ afterSeq = 0, expectedMonitorGen = 0, activateWatch = false } = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    const loaded = ensureAddon();
    if (!loaded.ok || typeof loaded.addon.drainTakeoverSignals !== "function") {
      return {
        ok: false,
        errorCode: "independent_direct_ui_unsupported",
        error: "Loaded macOS computer_use.node does not support takeover signal queue; rebuild native addon.",
      };
    }
    try {
      const res = loaded.addon.drainTakeoverSignals(
        Math.max(0, Math.floor(Number(afterSeq) || 0)),
        Math.max(0, Math.floor(Number(expectedMonitorGen) || 0)),
        Boolean(activateWatch),
      );
      if (!res || typeof res !== "object") {
        return { ok: false, errorCode: "takeover_signal_evidence_inconsistent", error: "Malformed takeover signal drain result." };
      }
      return res;
    } catch (error) {
      return { ok: false, errorCode: "takeover_signal_unavailable", error: error?.message || String(error) };
    }
  }

  function cancelScopedDirectUi(operationId, reason = "cancelled") {
    const opId = typeof operationId === "string" ? operationId.trim() : "";
    if (!opId) return { ok: false, errorCode: "invalid_arguments", error: "operationId is required." };
    rememberCancelledScopedOp(opId);
    const loaded = ensureAddon();
    if (!loaded.ok || typeof loaded.addon.cancelScopedDirectUi !== "function") {
      return { ok: false, errorCode: "independent_direct_ui_unsupported", error: "Native cancelScopedDirectUi unavailable." };
    }
    try {
      const res = loaded.addon.cancelScopedDirectUi(opId);
      return { ok: Boolean(res?.ok !== false), ...(res || {}), operationId: opId, reason };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), operationId: opId, reason };
    }
  }

  async function setScopedCheckboxState(payload = {}) {
    const makeInvalidObs = (reason) => ({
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
        error: "macOS Computer Use backend has been destroyed.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("disconnected"),
      });
    }
    const opId = typeof payload.operationId === "string" ? payload.operationId.trim() : "";
    const targetKey = typeof payload.targetKey === "string" ? payload.targetKey.trim() : "";
    if (!opId || !targetKey) {
      return Promise.resolve({
        ok: false,
        errorCode: "invalid_arguments",
        error: "macOS setScopedCheckboxState requires non-empty operationId and targetKey.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      });
    }
    if (cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return Promise.resolve({
        ok: false,
        errorCode: "cancelled",
        error: "macOS AX setScopedCheckboxState aborted before dispatch.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("cancelled"),
      });
    }
    if (activeCheckboxToken !== null) {
      return Promise.resolve({
        ok: false,
        errorCode: "control_busy",
        error: "Exclusive macOS AX direct UI call is active; refusing scoped Direct-UI overlap.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      });
    }
    if (activeScopedTargets.has(targetKey)) {
      return Promise.resolve({
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX scoped operation on this target window has not yet settled.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      });
    }
    const loaded = ensureAddon();
    if (!loaded.ok) {
      return Promise.resolve({
        ...loaded,
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("legacy_backend_missing_evidence"),
      });
    }
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed || cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "macOS AX setScopedCheckboxState aborted before dispatch.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("cancelled"),
      };
    }
    if (activeCheckboxToken !== null) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Exclusive macOS AX direct UI call is active; refusing overlap.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      };
    }
    if (activeScopedTargets.has(targetKey)) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX scoped operation on this target window has not yet settled.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      };
    }
    if (
      perms.abiMismatch ||
      typeof loaded.addon.setScopedCheckboxState !== "function" ||
      typeof loaded.addon.cancelScopedDirectUi !== "function" ||
      typeof loaded.addon.drainTakeoverSignals !== "function" ||
      typeof loaded.addon.readMonotonicUptimeRawNs !== "function"
    ) {
      return Promise.resolve({
        ok: false,
        errorCode: "independent_direct_ui_unsupported",
        error: "Loaded macOS computer_use.node does not support concurrent scoped Direct-UI with takeover signal queue; rebuild native addon.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("legacy_backend_missing_evidence"),
      });
    }
    if (!perms.accessibility.granted) {
      return Promise.resolve({
        ok: false,
        errorCode: "accessibility_denied",
        error: "macOS Accessibility permission is not granted.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("permission_missing"),
      });
    }
    if (perms.sessionLocked || perms.secureInputActive) {
      return Promise.resolve({
        ok: false,
        errorCode: perms.sessionLocked ? "session_locked" : "secure_input_active",
        error: perms.sessionLocked ? "macOS session is locked." : "macOS Secure Event Input is active.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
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
        error: "macOS setScopedCheckboxState requires valid baselineSignalSeq and baselineMonitorGen.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
        pointerObservation: makeInvalidObs("window_incomplete"),
      });
    }

    const timeoutMs = Math.max(200, Math.min(5000, Math.round(Number(payload.timeoutMs) || 2500)));
    const nativeArgs = {
      operationId: opId,
      targetKey,
      pid: payload.pid,
      windowNumber: Number.isSafeInteger(Number(payload.window_number || payload.window_id)) && Number(payload.window_number || payload.window_id) > 0
        ? Number(payload.window_number || payload.window_id)
        : 0,
      windowTitle: payload.window_title || "",
      windowIdentifier: payload.window_identifier || "",
      elementIdentifier: payload.element_identifier || "",
      elementTitle: payload.element_title || "",
      expectedChecked: Boolean(payload.expectedChecked),
      targetChecked: Boolean(payload.targetChecked),
      timeoutMs,
      baselineSignalSeq,
      baselineMonitorGen,
    };
    const jsTimeoutMs = timeoutMs + 2500;
    const myToken = {};
    activeScopedOps.set(opId, { targetKey, token: myToken });
    activeScopedTargets.set(targetKey, opId);

    const releaseMyScopedLock = () => {
      const cur = activeScopedOps.get(opId);
      if (cur && cur.token === myToken) {
        activeScopedOps.delete(opId);
      }
      if (activeScopedTargets.get(targetKey) === opId) {
        activeScopedTargets.delete(targetKey);
      }
    };

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          cancelScopedDirectUi(opId, "timeout");
        } catch (_e) {
          /* ignore */
        }
        resolve({
          ok: false,
          errorCode: "outcome_unknown",
          error: `macOS AX setScopedCheckboxState timed out after ${jsTimeoutMs}ms; target stays locked until settled.`,
          dispatched: true,
          changed: null,
          actualChecked: null,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidObs("timeout"),
        });
      }, jsTimeoutMs);

      let callPromise;
      try {
        callPromise = Promise.resolve(loaded.addon.setScopedCheckboxState(nativeArgs));
      } catch (error) {
        releaseMyScopedLock();
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            actualChecked: null,
            outcomeState: "unknown",
            sideEffectPossible: true,
            retrySafe: false,
            pointerObservation: makeInvalidObs("exception"),
          });
        }
        return;
      }

      callPromise.then(
        (res) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
            resolve({
              ok: false,
              errorCode: "outcome_unknown",
              error: res?.error || "macOS AX setScopedCheckboxState returned without verifiable dispatched proof.",
              dispatched: true,
              changed: null,
              actualChecked: null,
              outcomeState: "unknown",
              sideEffectPossible: true,
              retrySafe: false,
              pointerObservation: makeInvalidObs("malformed_observation"),
            });
            return;
          }
          if (res.pointerObservation === undefined) {
            resolve({ ...res, pointerObservation: makeInvalidObs("legacy_backend_missing_evidence") });
            return;
          }
          resolve(res);
        },
        (error) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            actualChecked: null,
            outcomeState: "unknown",
            sideEffectPossible: true,
            retrySafe: false,
            pointerObservation: makeInvalidObs("exception"),
          });
        },
      );
    });
  }

  // Internal read-only lossless CLOCK_UPTIME_RAW nanosecond clock from native macOS addon.
  // NEVER falls back to JS Date.now() or process.hrtime.bigint()!
  function readMonotonicClockInternal() {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    const loaded = ensureAddon();
    if (!loaded.ok || typeof loaded.addon?.readMonotonicUptimeRawNs !== "function") {
      return {
        ok: false,
        errorCode: "monotonic_clock_unavailable",
        error: "Loaded macOS computer_use.node does not expose readMonotonicUptimeRawNs.",
      };
    }
    try {
      const res = loaded.addon.readMonotonicUptimeRawNs();
      if (
        res &&
        res.ok === true &&
        res.clockSource === "darwin_clock_uptime_raw_ns" &&
        typeof res.nowNs === "string" &&
        /^[0-9]{1,20}$/.test(res.nowNs)
      ) {
        return { ok: true, clockSource: res.clockSource, nowNs: res.nowNs };
      }
      return { ok: false, errorCode: "monotonic_clock_invalid", error: "Native readMonotonicUptimeRawNs returned invalid payload." };
    } catch (error) {
      return { ok: false, errorCode: "monotonic_clock_unavailable", error: error?.message || String(error) };
    }
  }

  function supportsWindowDirectUi() {
    if (destroyed) return false;
    const loaded = ensureAddon();
    if (!loaded.ok) return false;
    if (!hasStaticRequiredAbi(loaded)) return false;
    return Boolean(
      typeof loaded.addon.listWindows === "function" &&
      typeof loaded.addon.captureWindow === "function" &&
      typeof loaded.addon.inspectWindowAxTree === "function" &&
      typeof loaded.addon.performScopedAxAction === "function" &&
      typeof loaded.addon.cancelScopedDirectUi === "function" &&
      typeof loaded.addon.drainTakeoverSignals === "function" &&
      typeof loaded.addon.readMonotonicUptimeRawNs === "function",
    );
  }

  async function listWindows(options = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    if (perms.abiMismatch || typeof loaded.addon.listWindows !== "function") {
      return {
        ok: false,
        errorCode: "window_direct_ui_unsupported",
        error: "Loaded macOS computer_use.node does not expose listWindows; rebuild native addon.",
      };
    }
    if (perms.sessionLocked) {
      return { ok: false, errorCode: "session_locked", error: "macOS GUI session is locked." };
    }
    try {
      const targetPid = Number(options.targetPid);
      const targetWindowId = Number(options.targetWindowId);
      const res = await loaded.addon.listWindows({
        excludeWindowIds: Array.isArray(options.excludeWindowIds) ? options.excludeWindowIds : [],
        maxWindows: Number.isInteger(options.maxWindows) ? options.maxWindows : 48,
        includeOffscreen: Boolean(options.includeOffscreen),
        ...(Number.isInteger(targetPid) && targetPid > 0 ? { targetPid } : {}),
        ...(Number.isSafeInteger(targetWindowId) && targetWindowId > 0 ? { targetWindowId } : {}),
      });
      return res && typeof res === "object"
        ? res
        : { ok: false, errorCode: "window_list_unavailable", error: "listWindows returned invalid payload." };
    } catch (error) {
      return { ok: false, errorCode: "window_list_unavailable", error: error?.message || String(error) };
    }
  }

  async function queryWindowsVisibility(options = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const addonAbi = Number.isFinite(Number(loaded.addon.abiVersion)) ? Number(loaded.addon.abiVersion) : 0;
    if (addonAbi < REQUIRED_MACOS_NATIVE_ABI_VERSION || typeof loaded.addon.queryWindowsVisibility !== "function") {
      return {
        ok: false,
        errorCode: "unsupported_operation",
        error: "Loaded macOS computer_use.node does not expose queryWindowsVisibility.",
      };
    }
    // Note: Do NOT call readPermissionsReadOnly() / addon.getStatus() here on the 180ms tracker tick
    // (that synchronously queries foreground AX on the Electron main thread); native QueryWindowsVisibilityApi
    // already checks QuerySessionState() (session_locked) off the main thread.
    const rawTargets = Array.isArray(options.targets) ? options.targets : [];
    const targets = [];
    for (const t of rawTargets) {
      const pid = Number(t?.pid);
      const windowId = Number(t?.windowId ?? t?.window_id ?? t?.window_number);
      if (Number.isInteger(pid) && pid > 0 && Number.isSafeInteger(windowId) && windowId > 0) {
        targets.push({ pid, windowId });
      }
      if (targets.length >= 32) break;
    }
    if (targets.length === 0) {
      return { ok: true, windows: [], results: [] };
    }
    try {
      const res = await loaded.addon.queryWindowsVisibility({
        targets,
        excludeWindowIds: Array.isArray(options.excludeWindowIds) ? options.excludeWindowIds : [],
      });
      if (!res || typeof res !== "object") {
        return { ok: false, errorCode: "window_list_unavailable", error: "queryWindowsVisibility returned invalid payload." };
      }
      if (res.ok) {
        const list = Array.isArray(res.windows) ? res.windows : (Array.isArray(res.results) ? res.results : []);
        return { ...res, windows: list, results: list };
      }
      return res;
    } catch (error) {
      return { ok: false, errorCode: "window_list_unavailable", error: error?.message || String(error) };
    }
  }

  async function captureWindow(payload = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    if (perms.abiMismatch || typeof loaded.addon.captureWindow !== "function") {
      return {
        ok: false,
        errorCode: "window_direct_ui_unsupported",
        error: "Loaded macOS computer_use.node does not expose captureWindow; rebuild native addon.",
      };
    }
    if (!perms.screenRecording.granted) {
      return {
        ok: false,
        errorCode: "screen_recording_denied",
        error: "macOS 屏幕录制权限未授予当前进程责任实体。请在 FlopsDesktop 设置 → 权限引导中完成「屏幕录制」授权后重启应用。",
      };
    }
    if (perms.sessionLocked) {
      return { ok: false, errorCode: "session_locked", error: "macOS GUI session is locked." };
    }
    const pid = Number(payload.pid);
    const windowNumber = Number(payload.windowNumber ?? payload.window_id ?? payload.window_number);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowNumber) || windowNumber <= 0) {
      return { ok: false, errorCode: "invalid_arguments", error: "captureWindow requires positive pid and windowNumber." };
    }
    const timeoutMs = Math.max(500, Math.min(10000, Math.round(Number(payload.timeoutMs) || 4000)));
    const maxDimension = Math.max(320, Math.min(2560, Math.round(Number(payload.maxDimension) || 1920)));
    const jsTimeoutMs = timeoutMs + 1500;
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        done({
          ok: false,
          errorCode: "operation_timeout",
          error: `macOS captureWindow JS watchdog expired after ${jsTimeoutMs}ms (native capture did not return).`,
          timeoutOrigin: "js_capture_watchdog",
        });
      }, jsTimeoutMs);
      let callPromise;
      try {
        callPromise = Promise.resolve(loaded.addon.captureWindow({ pid, windowNumber, maxDimension, timeoutMs }));
      } catch (error) {
        done({ ok: false, errorCode: "capture_failed", error: error?.message || String(error) });
        return;
      }
      callPromise.then(
        (res) => {
          done(
            res && typeof res === "object"
              ? res
              : { ok: false, errorCode: "capture_failed", error: "captureWindow returned invalid payload." },
          );
        },
        (error) => {
          done({ ok: false, errorCode: "capture_failed", error: error?.message || String(error) });
        },
      );
    });
  }

  async function inspectWindowAxTree(payload = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed) {
      return { ok: false, errorCode: "cancelled", error: "macOS Computer Use backend has been destroyed." };
    }
    if (perms.abiMismatch || typeof loaded.addon.inspectWindowAxTree !== "function") {
      return {
        ok: false,
        errorCode: "window_direct_ui_unsupported",
        error: "Loaded macOS computer_use.node does not expose inspectWindowAxTree; rebuild native addon.",
      };
    }
    if (!perms.accessibility.granted) {
      return {
        ok: false,
        errorCode: "accessibility_denied",
        error: "macOS 辅助功能（Accessibility）权限未授予当前进程责任实体。",
      };
    }
    if (perms.sessionLocked || perms.secureInputActive) {
      return {
        ok: false,
        errorCode: perms.sessionLocked ? "session_locked" : "secure_input_active",
        error: perms.sessionLocked ? "macOS GUI session is locked." : "macOS Secure Event Input is active.",
      };
    }
    const pid = Number(payload.pid);
    const windowNumber = Number(payload.windowNumber ?? payload.window_id ?? payload.window_number ?? 0);
    if (!Number.isInteger(pid) || pid <= 0) {
      return { ok: false, errorCode: "invalid_arguments", error: "inspectWindowAxTree requires positive pid." };
    }
    if (pid === process.pid) {
      return {
        ok: false,
        errorCode: "self_process_ax_unsupported",
        error: "In-process macOS AX tree inspection on FlopsDesktop's own window is disabled for Electron thread safety; use the window screenshot instead.",
      };
    }
    const timeoutMs = Math.max(200, Math.min(5000, Math.round(Number(payload.timeoutMs) || 2500)));
    const maxDepth = Math.max(1, Math.min(16, Math.round(Number(payload.maxDepth) || 10)));
    const maxNodes = Math.max(1, Math.min(250, Math.round(Number(payload.maxNodes) || 120)));
    const jsTimeoutMs = timeoutMs + 1500;
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        done({
          ok: false,
          errorCode: "operation_timeout",
          error: `macOS inspectWindowAxTree JS watchdog expired after ${jsTimeoutMs}ms (native AX inspection did not return).`,
          timeoutOrigin: "js_ax_inspect_watchdog",
        });
      }, jsTimeoutMs);
      let callPromise;
      try {
        callPromise = Promise.resolve(loaded.addon.inspectWindowAxTree({
          pid,
          windowNumber: Number.isSafeInteger(windowNumber) && windowNumber > 0 ? windowNumber : 0,
          windowTitle: typeof payload.windowTitle === "string" ? payload.windowTitle : "",
          windowIdentifier: typeof payload.windowIdentifier === "string" ? payload.windowIdentifier : "",
          maxDepth,
          maxNodes,
          timeoutMs,
        }));
      } catch (error) {
        done({ ok: false, errorCode: "ax_tree_unavailable", error: error?.message || String(error) });
        return;
      }
      callPromise.then(
        (res) => {
          done(
            res && typeof res === "object"
              ? res
              : { ok: false, errorCode: "ax_tree_unavailable", error: "inspectWindowAxTree returned invalid payload." },
          );
        },
        (error) => {
          done({ ok: false, errorCode: "ax_tree_unavailable", error: error?.message || String(error) });
        },
      );
    });
  }

  async function performScopedAxAction(payload = {}) {
    const makeInvalidObs = (reason) => ({
      version: 1,
      observationValid: false,
      windowComplete: false,
      invalidReasons: [reason],
      observedExternalMouseEvents: null,
      observedOwnMouseEchoEvents: null,
      controlEpochDelta: null,
      netCursorDisplacement: null,
    });
    const preErr = (code, error, reason = "window_incomplete") => Promise.resolve({
      ok: false,
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      alreadyInTargetState: false,
      sideEffectPossible: false,
      retrySafe: true,
      outcomeState: "rejected_before_dispatch",
      pointerObservation: makeInvalidObs(reason),
    });

    if (destroyed) return preErr("cancelled", "macOS Computer Use backend has been destroyed.", "disconnected");
    const opId = typeof payload.operationId === "string" ? payload.operationId.trim() : "";
    const targetKey = typeof payload.targetKey === "string" ? payload.targetKey.trim() : "";
    if (!opId || !targetKey) return preErr("invalid_arguments", "performScopedAxAction requires operationId and targetKey.");
    if (Number(payload.pid) === process.pid) {
      return preErr(
        "self_process_ax_unsupported",
        "In-process macOS AX actions on FlopsDesktop's own window are disabled for Electron thread safety.",
      );
    }
    if (cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return preErr("cancelled", "macOS AX performScopedAxAction aborted before dispatch.", "cancelled");
    }
    if (activeCheckboxToken !== null) {
      return preErr("control_busy", "Exclusive macOS AX direct UI call is active; refusing overlap.");
    }
    if (activeScopedTargets.has(targetKey)) {
      return preErr("control_busy", "Previous macOS AX scoped operation on this target window has not yet settled.");
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return preErr(loaded.errorCode || "native_addon_unavailable", loaded.error, "legacy_backend_missing_evidence");
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed || cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return preErr("cancelled", "macOS AX performScopedAxAction aborted before dispatch.", "cancelled");
    }
    if (activeCheckboxToken !== null) {
      return preErr("control_busy", "Exclusive macOS AX direct UI call is active; refusing overlap.");
    }
    if (activeScopedTargets.has(targetKey)) {
      return preErr("control_busy", "Previous macOS AX scoped operation on this target window has not yet settled.");
    }
    if (
      perms.abiMismatch ||
      typeof loaded.addon.performScopedAxAction !== "function" ||
      typeof loaded.addon.cancelScopedDirectUi !== "function" ||
      typeof loaded.addon.drainTakeoverSignals !== "function" ||
      typeof loaded.addon.readMonotonicUptimeRawNs !== "function"
    ) {
      return preErr(
        "window_direct_ui_unsupported",
        "Loaded macOS computer_use.node does not support generalized scoped AX actions; rebuild native addon.",
        "legacy_backend_missing_evidence",
      );
    }
    if (!perms.accessibility.granted) return preErr("accessibility_denied", "macOS Accessibility permission is not granted.", "permission_missing");
    if (perms.sessionLocked || perms.secureInputActive) {
      return preErr(
        perms.sessionLocked ? "session_locked" : "secure_input_active",
        perms.sessionLocked ? "macOS session is locked." : "macOS Secure Event Input is active.",
      );
    }
    const baselineSignalSeq = Number(payload.baselineSignalSeq);
    const baselineMonitorGen = Number(payload.baselineMonitorGen);
    if (!Number.isSafeInteger(baselineSignalSeq) || baselineSignalSeq < 0 || !Number.isSafeInteger(baselineMonitorGen) || baselineMonitorGen <= 0) {
      return preErr("takeover_signal_evidence_inconsistent", "performScopedAxAction requires valid baselineSignalSeq and baselineMonitorGen.");
    }

    const timeoutMs = Math.max(200, Math.min(5000, Math.round(Number(payload.timeoutMs) || 2500)));
    const nativeArgs = {
      operationId: opId,
      targetKey,
      pid: payload.pid,
      windowNumber: Number.isSafeInteger(Number(payload.windowNumber ?? payload.window_number ?? payload.window_id)) &&
        Number(payload.windowNumber ?? payload.window_number ?? payload.window_id) > 0
        ? Number(payload.windowNumber ?? payload.window_number ?? payload.window_id)
        : 0,
      windowTitle: typeof payload.windowTitle === "string" ? payload.windowTitle : "",
      windowIdentifier: typeof payload.windowIdentifier === "string" ? payload.windowIdentifier : "",
      elementPath: Array.isArray(payload.elementPath) ? payload.elementPath : [],
      expectedRole: typeof payload.expectedRole === "string" ? payload.expectedRole : "",
      expectedSubrole: typeof payload.expectedSubrole === "string" ? payload.expectedSubrole : "",
      elementIdentifier: typeof payload.elementIdentifier === "string" ? payload.elementIdentifier : "",
      elementTitle: typeof payload.elementTitle === "string" ? payload.elementTitle : "",
      action: payload.action,
      ...(typeof payload.targetChecked === "boolean" ? { targetChecked: payload.targetChecked } : {}),
      ...(typeof payload.expectedChecked === "boolean" ? { expectedChecked: payload.expectedChecked } : {}),
      ...(payload.value !== undefined ? { value: payload.value } : {}),
      ...(typeof payload.expectedValue === "string" ? { expectedValue: payload.expectedValue } : {}),
      timeoutMs,
      baselineSignalSeq,
      baselineMonitorGen,
    };

    const jsTimeoutMs = timeoutMs + 2500;
    const myToken = {};
    activeScopedOps.set(opId, { targetKey, token: myToken });
    activeScopedTargets.set(targetKey, opId);
    const releaseMyScopedLock = () => {
      const cur = activeScopedOps.get(opId);
      if (cur && cur.token === myToken) activeScopedOps.delete(opId);
      if (activeScopedTargets.get(targetKey) === opId) activeScopedTargets.delete(targetKey);
    };

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          cancelScopedDirectUi(opId, "timeout");
        } catch (_e) {
          /* ignore */
        }
        resolve({
          ok: false,
          errorCode: "outcome_unknown",
          error: `macOS AX performScopedAxAction timed out after ${jsTimeoutMs}ms; target stays locked until settled.`,
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "unknown",
          pointerObservation: makeInvalidObs("timeout"),
        });
      }, jsTimeoutMs);

      let callPromise;
      try {
        callPromise = Promise.resolve(loaded.addon.performScopedAxAction(nativeArgs));
      } catch (error) {
        releaseMyScopedLock();
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeInvalidObs("exception"),
          });
        }
        return;
      }

      callPromise.then(
        (res) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
            resolve({
              ok: false,
              errorCode: "outcome_unknown",
              error: res?.error || "macOS AX performScopedAxAction returned without verifiable dispatched proof.",
              dispatched: true,
              changed: null,
              sideEffectPossible: true,
              retrySafe: false,
              outcomeState: "unknown",
              pointerObservation: makeInvalidObs("malformed_observation"),
            });
            return;
          }
          resolve(res);
        },
        (error) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeInvalidObs("exception"),
          });
        },
      );
    });
  }

  async function performScopedWindowCoordAction(payload = {}) {
    const makeInvalidObs = (reason) => ({
      version: 1,
      observationValid: false,
      windowComplete: false,
      invalidReasons: [reason],
      observedExternalMouseEvents: null,
      observedOwnMouseEchoEvents: null,
      controlEpochDelta: null,
      netCursorDisplacement: null,
    });
    const preErr = (code, error, reason = "window_incomplete", extra = {}) => Promise.resolve({
      ok: false,
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      sideEffectPossible: false,
      retrySafe: true,
      outcomeState: "rejected_before_dispatch",
      pointerObservation: makeInvalidObs(reason),
      ...extra,
    });

    if (destroyed) return preErr("cancelled", "macOS Computer Use backend has been destroyed.", "disconnected");
    const opId = typeof payload.operationId === "string" ? payload.operationId.trim() : "";
    const targetKey = typeof payload.targetKey === "string" ? payload.targetKey.trim() : "";
    const pid = Number(payload.pid);
    const windowNumber = Number(payload.windowNumber ?? payload.window_number ?? payload.window_id ?? 0);
    if (!opId || !targetKey || !Number.isInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowNumber) || windowNumber <= 0) {
      return preErr("invalid_arguments", "performScopedWindowCoordAction requires operationId, targetKey, positive pid, and windowNumber.");
    }
    if (pid === process.pid) {
      return preErr("self_process_input_denied", "Independent coordinate input onto FlopsDesktop's own process is disabled.");
    }
    if (cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return preErr("cancelled", "macOS performScopedWindowCoordAction aborted before dispatch.", "cancelled");
    }
    if (activeCheckboxToken !== null) {
      return preErr("control_busy", "Exclusive macOS AX direct UI call is active; refusing overlap.");
    }
    if (activeScopedTargets.has(targetKey)) {
      return preErr("control_busy", "Previous macOS scoped operation on this target window has not yet settled.");
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return preErr(loaded.errorCode || "native_addon_unavailable", loaded.error, "legacy_backend_missing_evidence");
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed || cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return preErr("cancelled", "macOS performScopedWindowCoordAction aborted before dispatch.", "cancelled");
    }
    if (activeCheckboxToken !== null) {
      return preErr("control_busy", "Exclusive macOS AX direct UI call is active; refusing overlap.");
    }
    if (activeScopedTargets.has(targetKey)) {
      return preErr("control_busy", "Previous macOS scoped operation on this target window has not yet settled.");
    }
    if (
      perms.abiMismatch ||
      typeof loaded.addon.performScopedWindowCoordAction !== "function" ||
      typeof loaded.addon.cancelScopedDirectUi !== "function" ||
      typeof loaded.addon.drainTakeoverSignals !== "function" ||
      typeof loaded.addon.readMonotonicUptimeRawNs !== "function"
    ) {
      return preErr(
        "window_coord_action_unsupported",
        "Loaded macOS computer_use.node does not support independent window-local coordinate actions; rebuild native addon.",
        "legacy_backend_missing_evidence",
        { fallback_refused: true },
      );
    }
    if (!perms.accessibility.granted) return preErr("accessibility_denied", "macOS Accessibility permission is not granted.", "permission_missing");
    if (perms.sessionLocked || perms.secureInputActive) {
      return preErr(
        perms.sessionLocked ? "session_locked" : "secure_input_active",
        perms.sessionLocked ? "macOS session is locked." : "macOS Secure Event Input is active.",
      );
    }
    const baselineSignalSeq = Number(payload.baselineSignalSeq);
    const baselineMonitorGen = Number(payload.baselineMonitorGen);
    if (!Number.isSafeInteger(baselineSignalSeq) || baselineSignalSeq < 0 || !Number.isSafeInteger(baselineMonitorGen) || baselineMonitorGen <= 0) {
      return preErr("takeover_signal_evidence_inconsistent", "performScopedWindowCoordAction requires valid baselineSignalSeq and baselineMonitorGen.");
    }

    const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
    const durationMs = action === "drag"
      ? Math.max(80, Math.min(3000, Math.round(Number(payload.durationMs ?? payload.duration_ms) || 320)))
      : 0;
    const steps = action === "drag"
      ? Math.max(2, Math.min(30, Math.round(Number(payload.steps) || 8)))
      : 0;
    let timeoutMs = Math.max(200, Math.min(5000, Math.round(Number(payload.timeoutMs) || 2500)));
    if (action === "drag") {
      timeoutMs = Math.max(timeoutMs, Math.min(5000, durationMs + 800));
    }

    const nativeArgs = {
      operationId: opId,
      targetKey,
      pid,
      windowNumber,
      action,
      ...(action === "drag"
        ? {
            fromX: Number(payload.fromX ?? payload.from_x),
            fromY: Number(payload.fromY ?? payload.from_y),
            toX: Number(payload.toX ?? payload.to_x),
            toY: Number(payload.toY ?? payload.to_y),
            durationMs,
            steps,
          }
        : {
            x: Number(payload.x),
            y: Number(payload.y),
            ...(action === "click" && typeof (payload.clickDelivery ?? payload.click_delivery) === "string" && (payload.clickDelivery ?? payload.click_delivery).trim()
              ? { clickDelivery: String(payload.clickDelivery ?? payload.click_delivery).trim().toLowerCase() }
              : {}),
          }),
      timeoutMs,
      baselineSignalSeq,
      baselineMonitorGen,
    };

    const jsTimeoutMs = timeoutMs + 2500;
    const myToken = {};
    activeScopedOps.set(opId, { targetKey, token: myToken });
    activeScopedTargets.set(targetKey, opId);
    const releaseMyScopedLock = () => {
      const cur = activeScopedOps.get(opId);
      if (cur && cur.token === myToken) activeScopedOps.delete(opId);
      if (activeScopedTargets.get(targetKey) === opId) activeScopedTargets.delete(targetKey);
    };

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          cancelScopedDirectUi(opId, "timeout");
        } catch (_e) {
          /* ignore */
        }
        resolve({
          ok: false,
          errorCode: "outcome_unknown",
          error: `macOS performScopedWindowCoordAction timed out after ${jsTimeoutMs}ms; target stays locked until settled.`,
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "unknown",
          pointerObservation: makeInvalidObs("timeout"),
        });
      }, jsTimeoutMs);

      let callPromise;
      try {
        callPromise = Promise.resolve(loaded.addon.performScopedWindowCoordAction(nativeArgs));
      } catch (error) {
        releaseMyScopedLock();
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeInvalidObs("exception"),
          });
        }
        return;
      }

      callPromise.then(
        (res) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
            resolve({
              ok: false,
              errorCode: "outcome_unknown",
              error: res?.error || "macOS performScopedWindowCoordAction returned without verifiable dispatched proof.",
              dispatched: true,
              changed: null,
              sideEffectPossible: true,
              retrySafe: false,
              outcomeState: "unknown",
              pointerObservation: makeInvalidObs("malformed_observation"),
            });
            return;
          }
          resolve(res);
        },
        (error) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeInvalidObs("exception"),
          });
        },
      );
    });
  }

  async function performScopedWindowKeyboardAction(payload = {}) {
    const makeInvalidObs = (reason) => ({
      version: 1,
      observationValid: false,
      windowComplete: false,
      invalidReasons: [reason],
      observedExternalMouseEvents: null,
      observedOwnMouseEchoEvents: null,
      controlEpochDelta: null,
      netCursorDisplacement: null,
    });
    const preErr = (code, error, reason = "window_incomplete", extra = {}) => Promise.resolve({
      ok: false,
      errorCode: code,
      error,
      dispatched: false,
      changed: false,
      sideEffectPossible: false,
      retrySafe: true,
      outcomeState: "rejected_before_dispatch",
      pointerObservation: makeInvalidObs(reason),
      ...extra,
    });

    if (destroyed) return preErr("cancelled", "macOS Computer Use backend has been destroyed.", "disconnected");
    const opId = typeof payload.operationId === "string" ? payload.operationId.trim() : "";
    const targetKey = typeof payload.targetKey === "string" ? payload.targetKey.trim() : "";
    const pid = Number(payload.pid);
    const windowNumber = Number(payload.windowNumber ?? payload.window_number ?? payload.window_id ?? 0);
    if (!opId || !targetKey || !Number.isInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowNumber) || windowNumber <= 0) {
      return preErr("invalid_arguments", "performScopedWindowKeyboardAction requires operationId, targetKey, positive pid, and windowNumber.");
    }
    if (pid === process.pid) {
      return preErr("self_process_input_denied", "Independent keyboard input onto FlopsDesktop's own process is disabled.");
    }
    if (cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return preErr("cancelled", "macOS performScopedWindowKeyboardAction aborted before dispatch.", "cancelled");
    }
    if (activeCheckboxToken !== null) {
      return preErr("control_busy", "Exclusive macOS AX direct UI call is active; refusing overlap.");
    }
    if (activeScopedTargets.has(targetKey)) {
      return preErr("control_busy", "Previous macOS scoped operation on this target window has not yet settled.");
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return preErr(loaded.errorCode || "native_addon_unavailable", loaded.error, "legacy_backend_missing_evidence");
    const perms = await readPermissionsAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (destroyed || cancelledScopedOpIds.has(opId) || (typeof payload.shouldAbort === "function" && payload.shouldAbort())) {
      return preErr("cancelled", "macOS performScopedWindowKeyboardAction aborted before dispatch.", "cancelled");
    }
    if (activeCheckboxToken !== null) {
      return preErr("control_busy", "Exclusive macOS AX direct UI call is active; refusing overlap.");
    }
    if (activeScopedTargets.has(targetKey)) {
      return preErr("control_busy", "Previous macOS scoped operation on this target window has not yet settled.");
    }
    if (
      perms.abiMismatch ||
      typeof loaded.addon.performScopedWindowKeyboardAction !== "function" ||
      typeof loaded.addon.cancelScopedDirectUi !== "function" ||
      typeof loaded.addon.drainTakeoverSignals !== "function" ||
      typeof loaded.addon.readMonotonicUptimeRawNs !== "function"
    ) {
      return preErr(
        "window_keyboard_action_unsupported",
        "Loaded macOS computer_use.node does not support independent bound-window keyboard actions; rebuild native addon.",
        "legacy_backend_missing_evidence",
        { fallback_refused: true },
      );
    }
    if (!perms.accessibility.granted) return preErr("accessibility_denied", "macOS Accessibility permission is not granted.", "permission_missing");
    if (perms.sessionLocked || perms.secureInputActive) {
      return preErr(
        perms.sessionLocked ? "session_locked" : "secure_input_active",
        perms.sessionLocked ? "macOS session is locked." : "macOS Secure Event Input is active.",
      );
    }
    const baselineSignalSeq = Number(payload.baselineSignalSeq);
    const baselineMonitorGen = Number(payload.baselineMonitorGen);
    if (!Number.isSafeInteger(baselineSignalSeq) || baselineSignalSeq < 0 || !Number.isSafeInteger(baselineMonitorGen) || baselineMonitorGen <= 0) {
      return preErr("takeover_signal_evidence_inconsistent", "performScopedWindowKeyboardAction requires valid baselineSignalSeq and baselineMonitorGen.");
    }

    const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
    if (action !== "type" && action !== "press_key") {
      return preErr("invalid_arguments", `Unsupported scoped window keyboard action '${payload.action}'.`);
    }
    const timeoutMs = Math.max(200, Math.min(5000, Math.round(Number(payload.timeoutMs) || 2500)));
    const hasClickPoint = payload.x !== undefined && payload.x !== null && payload.y !== undefined && payload.y !== null;
    const nativeArgs = {
      operationId: opId,
      targetKey,
      pid,
      windowNumber,
      action,
      ...(hasClickPoint ? { x: Number(payload.x), y: Number(payload.y) } : {}),
      ...(action === "type"
        ? { text: String(payload.text || "") }
        : {
            keyCode: Number(payload.keyCode ?? payload.key_code),
            modifierMask: Number(payload.modifierMask ?? payload.modifier_mask ?? 0) >>> 0,
          }),
      timeoutMs,
      baselineSignalSeq,
      baselineMonitorGen,
    };

    const jsTimeoutMs = timeoutMs + 2500;
    const myToken = {};
    activeScopedOps.set(opId, { targetKey, token: myToken });
    activeScopedTargets.set(targetKey, opId);
    const releaseMyScopedLock = () => {
      const cur = activeScopedOps.get(opId);
      if (cur && cur.token === myToken) activeScopedOps.delete(opId);
      if (activeScopedTargets.get(targetKey) === opId) activeScopedTargets.delete(targetKey);
    };

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          cancelScopedDirectUi(opId, "timeout");
        } catch (_e) {
          /* ignore */
        }
        resolve({
          ok: false,
          errorCode: "outcome_unknown",
          error: `macOS performScopedWindowKeyboardAction timed out after ${jsTimeoutMs}ms; target stays locked until settled.`,
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "unknown",
          pointerObservation: makeInvalidObs("timeout"),
        });
      }, jsTimeoutMs);

      let callPromise;
      try {
        callPromise = Promise.resolve(loaded.addon.performScopedWindowKeyboardAction(nativeArgs));
      } catch (error) {
        releaseMyScopedLock();
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeInvalidObs("exception"),
          });
        }
        return;
      }

      callPromise.then(
        (res) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (!res || typeof res !== "object" || typeof res.dispatched !== "boolean") {
            resolve({
              ok: false,
              errorCode: "outcome_unknown",
              error: res?.error || "macOS performScopedWindowKeyboardAction returned without verifiable dispatched proof.",
              dispatched: true,
              changed: null,
              sideEffectPossible: true,
              retrySafe: false,
              outcomeState: "unknown",
              pointerObservation: makeInvalidObs("malformed_observation"),
            });
            return;
          }
          resolve(res);
        },
        (error) => {
          releaseMyScopedLock();
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          resolve({
            ok: false,
            errorCode: "outcome_unknown",
            error: error?.message || String(error),
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeInvalidObs("exception"),
          });
        },
      );
    });
  }

  function destroy() {
    destroyed = true;
    bumpInputAbortSeq();
    pendingStart = null;
    ++monitorOpSeq;
    if (addon && typeof addon.setEventCallback === "function") {
      try {
        addon.setEventCallback(null);
      } catch (_e) {
        /* ignore */
      }
      eventCallbackRegistered = false;
    }
    cancelActive("destroy");
    void Promise.resolve(emergencyRelease("destroy"))
      .catch(() => {})
      .finally(() => {
        stopMonitor();
      });
  }

  function setOverlayWindowIds({ clickThroughIds = [], interactiveIds = [] } = {}) {
    if (destroyed) return { ok: false };
    const loaded = ensureAddon();
    if (!loaded.ok || typeof loaded.addon.setOverlayWindowIds !== "function") {
      return { ok: false };
    }
    try {
      const ct = Array.isArray(clickThroughIds)
        ? clickThroughIds.map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0)
        : [];
      const ia = Array.isArray(interactiveIds)
        ? interactiveIds.map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0)
        : [];
      return loaded.addon.setOverlayWindowIds({ clickThroughIds: ct, interactiveIds: ia });
    } catch (_e) {
      return { ok: false };
    }
  }

  return {
    platform: "darwin",
    getStatus: readPermissionsReadOnly,
    getStatusAsync: readPermissionsAsync,
    startMonitor,
    stopMonitor,
    getForegroundWindow,
    getPointerTargetWindow,
    drainTakeoverSignals,
    setScopedTakeoverWatch,
    setOverlayWindowIds,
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
    supportsWindowDirectUi,
    listWindows,
    queryWindowsVisibility,
    captureWindow,
    inspectWindowAxTree,
    performScopedAxAction,
    performScopedWindowCoordAction,
    performScopedWindowKeyboardAction,
    hasActiveScopedDirectUi,
    isDirectUiBusy,
    readMonotonicClockInternal,
    destroy,
  };
}

module.exports = {
  resolveMacosAddonPath,
  createMacosComputerUseBackend,
};
