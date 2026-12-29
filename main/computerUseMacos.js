"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REQUIRED_MACOS_NATIVE_ABI_VERSION = 2;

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
  let monitorOpSeq = 0;
  let listenerFaultSeq = 0;
  let pendingStart = null; // { seq, explicitReset, faultSeq, started, promise }
  let monitorOpChain = Promise.resolve();

  function handleNativeEvent(ev) {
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

  function readPermissionsReadOnly() {
    const loaded = ensureAddon();
    let nativeStatus = null;
    let statusError = null;
    if (loaded.ok && typeof loaded.addon.getStatus === "function") {
      try {
        nativeStatus = loaded.addon.getStatus();
      } catch (err) {
        nativeStatus = null;
        statusError = err?.message || String(err);
      }
    }

    let accessibilityGranted = Boolean(nativeStatus?.accessibilityGranted);
    if (!nativeStatus && typeof systemPreferences?.isTrustedAccessibilityClient === "function") {
      try {
        accessibilityGranted = Boolean(systemPreferences.isTrustedAccessibilityClient(false));
      } catch (_e) {
        accessibilityGranted = false;
      }
    }

    let screenStatus = "unknown";
    let screenRecordingGranted = Boolean(nativeStatus?.screenRecordingGranted);
    if (typeof systemPreferences?.getMediaAccessStatus === "function") {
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

    // Strict fail-closed ABI check: reject outdated synchronous binaries (including v1 / pre-ABI-v2 addons
    // that have startMonitor but lack async N-API, setEventCallback TSFN, or abiVersion >= 2).
    const addonAbiVersion = loaded.ok
      ? (Number.isFinite(Number(loaded.addon.abiVersion))
          ? Number(loaded.addon.abiVersion)
          : (Number.isFinite(Number(nativeStatus?.abiVersion)) ? Number(nativeStatus.abiVersion) : 0))
      : 0;
    const hasRequiredAbi = Boolean(
      loaded.ok &&
      addonAbiVersion >= REQUIRED_MACOS_NATIVE_ABI_VERSION &&
      typeof loaded.addon.startMonitor === "function" &&
      typeof loaded.addon.setEventCallback === "function",
    );
    const abiError = loaded.ok && !hasRequiredAbi
      ? `Loaded macOS computer_use.node ABI version (${addonAbiVersion}) is outdated (requires >= ${REQUIRED_MACOS_NATIVE_ABI_VERSION} with async N-API & TSFN); rebuild with 'node scripts/build-computer-use.cjs'.`
      : null;
    const listenerHealthy = Boolean(
      loaded.ok &&
      hasRequiredAbi &&
      nativeStatus &&
      nativeStatus.listenerHealthy === true &&
      !nativeStatus.faultListenerLost,
    );
    const faultListenerLost = Boolean(
      !loaded.ok ||
      !hasRequiredAbi ||
      !nativeStatus ||
      statusError ||
      nativeStatus.faultListenerLost,
    );
    const secureInputActive = Boolean(nativeStatus?.secureInputActive);
    const sessionLocked = Boolean(nativeStatus?.sessionLocked);

    return {
      nativeAvailable: loaded.ok,
      nativeAbiVersion: addonAbiVersion,
      abiMismatch: Boolean(loaded.ok && !hasRequiredAbi),
      nativeError: loaded.ok ? (abiError || statusError) : loaded.error,
      accessibility: {
        granted: accessibilityGranted,
        status: accessibilityGranted ? "granted" : "not-granted",
      },
      screenRecording: {
        granted: screenRecordingGranted,
        status: screenStatus,
      },
      listenAccessGranted: typeof nativeStatus?.listenAccessGranted === "boolean"
        ? nativeStatus.listenAccessGranted
        : false,
      monitorRunning: Boolean(nativeStatus?.monitorRunning),
      listenerHealthy,
      faultListenerLost,
      secureInputActive,
      sessionLocked,
      controlEpoch: Number.isFinite(Number(nativeStatus?.controlEpoch)) ? Number(nativeStatus.controlEpoch) : 1,
      cooldownRemainingMs: Number.isFinite(Number(nativeStatus?.cooldownRemainingMs))
        ? Math.max(0, Number(nativeStatus.cooldownRemainingMs))
        : 0,
      lastPreemptAtMs: Number.isFinite(Number(nativeStatus?.lastPreemptAtMs))
        ? Number(nativeStatus.lastPreemptAtMs)
        : 0,
      lastPreemptKind: typeof nativeStatus?.lastPreemptKind === "string" ? nativeStatus.lastPreemptKind : "none",
      mouseOwnEchoCount: Number.isFinite(Number(nativeStatus?.mouseOwnEchoCount)) ? Number(nativeStatus.mouseOwnEchoCount) : 0,
      keyOwnEchoCount: Number.isFinite(Number(nativeStatus?.keyOwnEchoCount)) ? Number(nativeStatus.keyOwnEchoCount) : 0,
      ownEchoCount: Number.isFinite(Number(nativeStatus?.ownEchoCount)) ? Number(nativeStatus.ownEchoCount) : 0,
      foregroundWindow: nativeStatus?.foregroundWindow || null,
      responsibleIdentity: nativeStatus
        ? {
            pid: nativeStatus.pid,
            processPath: nativeStatus.processPath || "",
            responsiblePid: nativeStatus.responsiblePid,
            responsiblePath: nativeStatus.responsiblePath || "",
          }
        : {
            pid: process.pid,
            processPath: process.execPath || "",
            responsiblePid: null,
            responsiblePath: "",
          },
      cursor: nativeStatus && Number.isFinite(nativeStatus.cursorX) && Number.isFinite(nativeStatus.cursorY)
        ? { x: nativeStatus.cursorX, y: nativeStatus.cursorY }
        : null,
    };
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
      typeof loaded.addon.setEventCallback !== "function"
    ) {
      // Strict fail-closed: outdated synchronous addon cannot protect physical user control or non-blocking cancel
      return Promise.resolve({
        ok: false,
        listenerHealthy: false,
        faultListenerLost: true,
        errorCode: "native_abi_mismatch",
        error: `Loaded macOS computer_use.node ABI (${loadedAbi}) is outdated (requires >= ${REQUIRED_MACOS_NATIVE_ABI_VERSION}); rebuild native addon (fail-closed).`,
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

  async function captureDisplay(display) {
    const perms = readPermissionsReadOnly();
    if (!perms.screenRecording.granted) {
      return {
        ok: false,
        errorCode: "screen_recording_denied",
        error: "macOS 屏幕录制权限未授予当前进程责任实体。请在 FlopsDesktop 设置 → 权限引导中完成「屏幕录制」授权后重启应用。",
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

  function requireInputReady() {
    if (activeCheckboxToken !== null) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX direct UI operation has not yet settled; refusing concurrent desktop input.",
      };
    }
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const perms = readPermissionsReadOnly();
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

  function moveMouse(point) {
    const ready = requireInputReady();
    if (!ready.ok) return ready;
    return ready.addon.moveMouse(point.globalLogicalX, point.globalLogicalY);
  }

  function clickMouse(point, { buttonIndex, clickCount, modifierMask, restoreCursor = false }) {
    const ready = requireInputReady();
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

  function dragMouse(fromPoint, toPoint, { buttonIndex, durationMs, modifierMask, restoreCursor = false }) {
    const ready = requireInputReady();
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

  function scrollMouse(point, { deltaX, deltaY, restoreCursor = false }) {
    const ready = requireInputReady();
    if (!ready.ok) return ready;
    return ready.addon.scrollMouse(
      point.globalLogicalX,
      point.globalLogicalY,
      deltaX,
      deltaY,
      Boolean(restoreCursor),
    );
  }

  function typeText(text) {
    const ready = requireInputReady();
    if (!ready.ok) return ready;
    return ready.addon.typeText(text);
  }

  function pressKey({ keyCode, modifierMask }) {
    const ready = requireInputReady();
    if (!ready.ok) return ready;
    return ready.addon.pressKey(keyCode, modifierMask);
  }

  function setCheckboxState(payload = {}) {
    if (destroyed) {
      return Promise.resolve({
        ok: false,
        errorCode: "cancelled",
        error: "macOS Computer Use backend has been destroyed.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      });
    }
    if (typeof payload.shouldAbort === "function" && payload.shouldAbort()) {
      return Promise.resolve({
        ok: false,
        errorCode: "cancelled",
        error: "macOS AX setCheckboxState aborted before dispatch.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      });
    }
    if (activeCheckboxToken !== null) {
      return Promise.resolve({
        ok: false,
        errorCode: "control_busy",
        error: "Previous macOS AX setCheckboxState native call has not yet settled; refusing overlapping execution.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      });
    }
    const ready = requireInputReady();
    if (!ready.ok) {
      return Promise.resolve({
        ...ready,
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      });
    }
    if (typeof ready.addon.setCheckboxState !== "function") {
      return Promise.resolve({
        ok: false,
        errorCode: "unsupported_operation",
        error: "Loaded macOS computer_use.node does not support setCheckboxState; rebuild native addon.",
        dispatched: false,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      });
    }
    const timeoutMs = Math.max(200, Math.min(3000, Math.round(Number(payload.timeoutMs) || 1500)));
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
    const jsTimeoutMs = timeoutMs + 1500;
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
          });
        },
      );
    });
  }

  function destroy() {
    destroyed = true;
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

  return {
    platform: "darwin",
    getStatus: readPermissionsReadOnly,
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
    setCheckboxState,
    isDirectUiBusy,
    destroy,
  };
}

module.exports = {
  resolveMacosAddonPath,
  createMacosComputerUseBackend,
};
