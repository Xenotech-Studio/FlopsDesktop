"use strict";

const { execFileSync } = require("node:child_process");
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
    runHelper = (exePath, args) =>
      execFileSync(exePath, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 1024 * 1024,
      }),
  } = deps;

  function invokeHelper(args) {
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

  function getStatus() {
    const res = invokeHelper(["status"]);
    if (!res.ok) {
      return {
        nativeAvailable: false,
        nativeError: res.error || "Windows Computer Use helper unavailable",
        nativeErrorCode: res.errorCode || "native_helper_missing",
        inputDesktopAccessible: false,
        elevated: null,
        foregroundElevated: null,
        sessionId: null,
        uipiNotice: "Windows 非提权（Medium Integrity）进程受 UIPI 限制，无法向管理员提权（Elevated）窗口注入键鼠事件。",
        cursor: null,
      };
    }
    return {
      nativeAvailable: true,
      nativeError: null,
      nativeErrorCode: null,
      inputDesktopAccessible: Boolean(res.inputDesktopAccessible),
      elevated: Boolean(res.elevated),
      foregroundElevated: typeof res.foregroundElevated === "boolean" ? res.foregroundElevated : null,
      sessionId: typeof res.sessionId === "number" ? res.sessionId : null,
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

  async function captureDisplay(display) {
    const status = getStatus();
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
    return invokeHelper(["move", String(point.globalPhysicalX), String(point.globalPhysicalY)]);
  }

  function clickMouse(point, { buttonIndex, clickCount, modifierMask }) {
    return invokeHelper([
      "click",
      String(point.globalPhysicalX),
      String(point.globalPhysicalY),
      String(buttonIndex),
      String(clickCount),
      String(modifierMask),
    ]);
  }

  function scrollMouse(point, { deltaX, deltaY }) {
    return invokeHelper([
      "scroll",
      String(point.globalPhysicalX),
      String(point.globalPhysicalY),
      String(deltaX),
      String(deltaY),
    ]);
  }

  function typeText(text) {
    const b64 = Buffer.from(String(text), "utf8").toString("base64");
    return invokeHelper(["type-b64", b64]);
  }

  function pressKey({ keyCode, modifierMask }) {
    return invokeHelper(["press", String(keyCode), String(modifierMask)]);
  }

  return {
    platform: "win32",
    getStatus,
    captureDisplay,
    moveMouse,
    clickMouse,
    scrollMouse,
    typeText,
    pressKey,
  };
}

module.exports = {
  resolveWindowsHelperPath,
  createWindowsComputerUseBackend,
};
