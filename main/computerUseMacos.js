"use strict";

const fs = require("node:fs");
const path = require("node:path");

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
    loadAddon = require,
    fsImpl = fs,
  } = deps;

  let addon = null;
  let addonError = null;

  function ensureAddon() {
    if (addon) return { ok: true, addon };
    const addonPath = resolveMacosAddonPath({ appRoot, arch, fsImpl });
    try {
      addon = loadAddon(addonPath);
      addonError = null;
      return { ok: true, addon };
    } catch (error) {
      addonError = error?.message || String(error);
      return {
        ok: false,
        errorCode: "native_addon_unavailable",
        error: `macOS Computer Use native addon could not be loaded (${addonPath}): ${addonError}`,
      };
    }
  }

  function readPermissionsReadOnly() {
    const loaded = ensureAddon();
    let nativeStatus = null;
    if (loaded.ok && typeof loaded.addon.getStatus === "function") {
      try {
        nativeStatus = loaded.addon.getStatus();
      } catch (_e) {
        nativeStatus = null;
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

    const listenerHealthy = typeof nativeStatus?.listenerHealthy === "boolean"
      ? nativeStatus.listenerHealthy
      : true;
    const faultListenerLost = Boolean(nativeStatus?.faultListenerLost);
    const secureInputActive = Boolean(nativeStatus?.secureInputActive);
    const sessionLocked = Boolean(nativeStatus?.sessionLocked);

    return {
      nativeAvailable: loaded.ok,
      nativeError: loaded.ok ? null : loaded.error,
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
        : accessibilityGranted,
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

  function startMonitor() {
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    if (typeof loaded.addon.startMonitor !== "function") {
      return { ok: true, listenerHealthy: true };
    }
    try {
      return loaded.addon.startMonitor();
    } catch (error) {
      return {
        ok: false,
        errorCode: "input_listener_unavailable",
        error: error?.message || String(error),
      };
    }
  }

  function stopMonitor() {
    if (!addon || typeof addon.stopMonitor !== "function") return { ok: true };
    try {
      return addon.stopMonitor();
    } catch (_e) {
      return { ok: true };
    }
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
      return { ok: true, releasedInputs: [], reason };
    }
    try {
      const res = addon.cancelActive();
      return { ok: true, ...res, reason };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), releasedInputs: [] };
    }
  }

  function emergencyRelease(reason = "emergency_stop") {
    if (!addon || typeof addon.emergencyRelease !== "function") {
      return { ok: true, releasedInputs: [], reason };
    }
    try {
      const res = addon.emergencyRelease();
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

  function requireInputReady() {
    const loaded = ensureAddon();
    if (!loaded.ok) return loaded;
    const perms = readPermissionsReadOnly();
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

  function dragMouse(fromPoint, toPoint, { buttonIndex, durationMs, modifierMask }) {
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

  function destroy() {
    emergencyRelease("destroy");
    stopMonitor();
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
    destroy,
  };
}

module.exports = {
  resolveMacosAddonPath,
  createMacosComputerUseBackend,
};
