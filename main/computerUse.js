"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");

const {
  isSupportedPlatform,
  normalizeModifiers,
  resolveKeyCode,
  normalizeButton,
  normalizeClickCount,
  normalizeScrollDeltas,
  normalizeTypeText,
  collectDisplays,
  resolveDisplay,
  resolveDisplayPoint,
  describeActionForHud,
} = require("./computerUseProtocol");
const { createMacosComputerUseBackend } = require("./computerUseMacos");
const { createWindowsComputerUseBackend } = require("./computerUseWindows");

const HUD_WIDTH = 420;
const HUD_HEIGHT = 44;
const HUD_AUTO_HIDE_MS = 3500;

function createComputerUseController(deps = {}) {
  const {
    app,
    BrowserWindow,
    screen,
    desktopCapturer,
    systemPreferences,
    nativeTheme,
    settings,
    getMainWindow = () => null,
    effectiveAppearanceIsDark = () => Boolean(nativeTheme?.shouldUseDarkColors),
    platform = process.platform,
    arch = process.arch,
    appRoot = path.resolve(__dirname, ".."),
    backendOverride = null,
    hudAutoHideMs = HUD_AUTO_HIDE_MS,
    now = () => Date.now(),
  } = deps;

  const supported = isSupportedPlatform(platform);

  const backend = backendOverride || (
    platform === "darwin"
      ? createMacosComputerUseBackend({ desktopCapturer, systemPreferences, appRoot, arch })
      : platform === "win32"
        ? createWindowsComputerUseBackend({
            desktopCapturer,
            appRoot,
            resourcesPath: process.resourcesPath || "",
            isPackaged: Boolean(app?.isPackaged),
            arch,
          })
        : null
  );

  let bridgeServer = null;
  let bridgeInfo = null;
  let hudWindow = null;
  let hudHideTimer = null;
  let lastHudPayload = null;
  let lastActivity = null;
  let destroyed = false;

  function readEnabledSetting() {
    if (!supported) return false;
    try {
      const cfg = settings?.readWindowCloseSetting?.();
      return Boolean(cfg && cfg.computerUseEnabled === true);
    } catch (_e) {
      return false;
    }
  }

  function writeEnabledSetting(enabled) {
    if (!supported) return false;
    const next = Boolean(enabled);
    try {
      settings?.writeWindowCloseSetting?.({ computerUseEnabled: next });
    } catch (_e) {
      /* ignore */
    }
    if (!next) {
      hideHud();
    }
    broadcastState();
    return next;
  }

  function sendToMainWindow(channel, payload) {
    const win = typeof getMainWindow === "function" ? getMainWindow() : null;
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) {
      return;
    }
    try {
      win.webContents.send(channel, payload);
    } catch (_e) {
      /* ignore */
    }
  }

  function getBackendStatus() {
    if (!supported || !backend) {
      return {
        nativeAvailable: false,
        nativeError: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    return backend.getStatus();
  }

  function getStateSnapshot() {
    const enabled = readEnabledSetting();
    const backendStatus = getBackendStatus();
    const { displays } = supported && screen ? collectDisplays(screen) : { displays: [] };

    let readyForScreenshot = false;
    let readyForInput = false;
    if (supported && enabled) {
      if (platform === "darwin") {
        readyForScreenshot = Boolean(backendStatus.screenRecording?.granted);
        readyForInput = Boolean(backendStatus.nativeAvailable && backendStatus.accessibility?.granted);
      } else if (platform === "win32") {
        readyForScreenshot = Boolean(!backendStatus.nativeAvailable || backendStatus.inputDesktopAccessible);
        readyForInput = Boolean(backendStatus.nativeAvailable && backendStatus.inputDesktopAccessible);
      }
    }

    return {
      ok: true,
      supported,
      platform,
      enabled,
      ready: readyForScreenshot && readyForInput,
      ready_for_screenshot: readyForScreenshot,
      ready_for_input: readyForInput,
      permissions: backendStatus,
      displays,
      last_activity: lastActivity,
      bridge_listening: Boolean(bridgeInfo?.url),
      checked_at: now(),
    };
  }

  function broadcastState() {
    const state = getStateSnapshot();
    sendToMainWindow("computer-use:state-changed", state);
    return state;
  }

  function computeHudBounds(targetDisplay) {
    const workArea = targetDisplay?.work_area || { x: 0, y: 0, width: 1280, height: 800 };
    const width = Math.min(HUD_WIDTH, Math.max(260, workArea.width - 32));
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = Math.round(workArea.y + 8);
    return { x, y, width, height: HUD_HEIGHT };
  }

  function clearHudTimer() {
    if (hudHideTimer) {
      clearTimeout(hudHideTimer);
      hudHideTimer = null;
    }
  }

  function hideHud() {
    clearHudTimer();
    if (!hudWindow || hudWindow.isDestroyed?.()) return;
    try {
      hudWindow.hide();
    } catch (_e) {
      /* ignore */
    }
  }

  function showHudActivity(label, targetDisplay) {
    if (destroyed || !supported || typeof BrowserWindow !== "function") return;
    const bounds = computeHudBounds(targetDisplay);
    const dark = Boolean(effectiveAppearanceIsDark());

    if (!hudWindow || hudWindow.isDestroyed?.()) {
      hudWindow = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        acceptFirstMouse: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        show: false,
        hasShadow: false,
        title: "Flops AI 桌面控制",
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUseHudPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      try {
        hudWindow.setAlwaysOnTop?.(true, "screen-saver");
      } catch (_e) {
        /* ignore */
      }
      try {
        hudWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      } catch (_e) {
        /* ignore */
      }
      hudWindow.on("closed", () => {
        hudWindow = null;
        clearHudTimer();
      });
      hudWindow.webContents?.once?.("did-finish-load", () => {
        if (!hudWindow || hudWindow.isDestroyed?.() || !lastHudPayload) return;
        try {
          hudWindow.webContents.send("computer-use:hud:update", lastHudPayload);
        } catch (_e) {
          /* ignore */
        }
      });
      try {
        hudWindow.loadFile(path.join(appRoot, "bridge", "computer-use-hud.html"));
      } catch (_e) {
        /* ignore */
      }
    } else {
      try {
        hudWindow.setBounds(bounds);
      } catch (_e) {
        /* ignore */
      }
    }

    lastHudPayload = { label, dark };
    try {
      if (hudWindow.webContents && !hudWindow.webContents.isDestroyed?.()) {
        hudWindow.webContents.send("computer-use:hud:update", lastHudPayload);
      }
      if (typeof hudWindow.showInactive === "function") {
        hudWindow.showInactive();
      } else {
        hudWindow.show();
      }
    } catch (_e) {
      /* ignore */
    }

    clearHudTimer();
    hudHideTimer = setTimeout(() => {
      hideHud();
    }, hudAutoHideMs);
    hudHideTimer.unref?.();
  }

  function recordActivity(command, args, targetDisplay) {
    const label = describeActionForHud(command, args);
    lastActivity = { command, label, at: now() };
    showHudActivity(label, targetDisplay);
    sendToMainWindow("computer-use:activity", lastActivity);
  }

  function requireAuthorized() {
    if (!supported || !backend) {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    if (!readEnabledSetting()) {
      return {
        ok: false,
        errorCode: "computer_use_not_enabled",
        error: "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。请先在 FlopsDesktop 设置页手动开启后再试。",
      };
    }
    return { ok: true };
  }

  async function execCommand(command, rawArgs = {}) {
    const cmd = String(command || "").trim();
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

    if (!supported) {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: `Computer Use is not supported on platform '${platform}'.`,
      };
    }

    // Read-only status & display geometry (never captures pixels or injects input)
    if (cmd === "screen_info") {
      return getStateSnapshot();
    }

    const auth = requireAuthorized();
    if (!auth.ok) {
      return auth;
    }

    if (cmd === "screenshot") {
      const dispRes = resolveDisplay(screen, args.display_id);
      if (!dispRes.ok) return dispRes;
      recordActivity("screenshot", args, dispRes.display);
      return backend.captureDisplay(dispRes.display);
    }

    if (cmd === "mouse_move") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      recordActivity("mouse_move", args, pt.display);
      const res = await backend.moveMouse(pt);
      if (!res?.ok) return res;
      return {
        ok: true,
        display_id: pt.display.display_id,
        x: pt.localX,
        y: pt.localY,
        coordinate_space: "display_logical",
      };
    }

    if (cmd === "mouse_click") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      const btn = normalizeButton(args.button);
      if (!btn.ok) return btn;
      const cnt = normalizeClickCount(args.click_count);
      if (!cnt.ok) return cnt;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;

      recordActivity("mouse_click", { ...args, button: btn.button, click_count: cnt.clickCount }, pt.display);
      const res = await backend.clickMouse(pt, {
        buttonIndex: btn.buttonIndex,
        clickCount: cnt.clickCount,
        modifierMask: mods.mask,
      });
      if (!res?.ok) return res;
      return {
        ok: true,
        display_id: pt.display.display_id,
        x: pt.localX,
        y: pt.localY,
        button: btn.button,
        click_count: cnt.clickCount,
        modifiers: mods.modifiers,
        coordinate_space: "display_logical",
      };
    }

    if (cmd === "mouse_scroll") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      const deltas = normalizeScrollDeltas(args.delta_x, args.delta_y);
      if (!deltas.ok) return deltas;

      recordActivity("mouse_scroll", args, pt.display);
      const res = await backend.scrollMouse(pt, { deltaX: deltas.deltaX, deltaY: deltas.deltaY });
      if (!res?.ok) return res;
      return {
        ok: true,
        display_id: pt.display.display_id,
        x: pt.localX,
        y: pt.localY,
        delta_x: deltas.deltaX,
        delta_y: deltas.deltaY,
        coordinate_space: "display_logical",
      };
    }

    if (cmd === "type") {
      const textRes = normalizeTypeText(args.text);
      if (!textRes.ok) return textRes;
      const primary = resolveDisplay(screen, null);
      recordActivity("type", args, primary.ok ? primary.display : null);
      const res = await backend.typeText(textRes.text);
      if (!res?.ok) return res;
      return {
        ok: true,
        char_count: textRes.text.length,
      };
    }

    if (cmd === "press_key") {
      const keyRes = resolveKeyCode(args.key, platform);
      if (!keyRes.ok) return keyRes;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const primary = resolveDisplay(screen, null);
      recordActivity("press_key", { key: keyRes.key, modifiers: mods.modifiers }, primary.ok ? primary.display : null);
      const res = await backend.pressKey({ keyCode: keyRes.keyCode, modifierMask: mods.mask });
      if (!res?.ok) return res;
      return {
        ok: true,
        key: keyRes.key,
        modifiers: mods.modifiers,
      };
    }

    return {
      ok: false,
      errorCode: "unknown_command",
      error: `Unknown computer-use command: ${cmd}`,
    };
  }

  function startBridgeServer() {
    if (!supported) {
      return Promise.resolve(null);
    }
    if (bridgeServer && bridgeInfo) {
      return Promise.resolve(bridgeInfo);
    }

    const token = crypto.randomBytes(32).toString("hex");
    bridgeServer = http.createServer((req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };

      if (req.method === "GET" && req.url === "/health") {
        const snap = getStateSnapshot();
        return send(200, {
          ok: true,
          supported: snap.supported,
          platform: snap.platform,
          enabled: snap.enabled,
          ready: snap.ready,
        });
      }

      if (req.method !== "POST" || req.url !== "/exec") {
        return send(404, { ok: false, error: "not found" });
      }

      const providedToken = String(req.headers["x-flops-computer-use-token"] || "");
      if (!providedToken || providedToken.length !== token.length) {
        return send(403, { ok: false, error: "forbidden" });
      }
      try {
        if (!crypto.timingSafeEqual(Buffer.from(providedToken), Buffer.from(token))) {
          return send(403, { ok: false, error: "forbidden" });
        }
      } catch (_e) {
        return send(403, { ok: false, error: "forbidden" });
      }

      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 2 * 1024 * 1024) req.destroy();
      });
      req.on("end", async () => {
        let payload;
        try {
          payload = JSON.parse(raw || "{}");
        } catch (_e) {
          return send(400, { ok: false, error: "invalid json" });
        }
        try {
          const result = await execCommand(payload.command, payload.args || {});
          return send(200, { ok: true, result });
        } catch (error) {
          return send(200, { ok: false, error: error?.message || String(error) });
        }
      });
    });

    return new Promise((resolve) => {
      let settled = false;
      const finish = (info) => {
        if (settled) return;
        settled = true;
        resolve(info);
      };
      bridgeServer.on("error", (err) => {
        console.error(`[computer-use-bridge] server error: ${err && err.message}`);
        finish(null);
      });
      bridgeServer.listen(0, "127.0.0.1", () => {
        const addr = bridgeServer.address();
        const url = `http://127.0.0.1:${addr.port}`;
        bridgeInfo = { url, token };
        process.env.FLOPS_COMPUTER_USE_BRIDGE_URL = url;
        process.env.FLOPS_COMPUTER_USE_BRIDGE_TOKEN = token;
        console.log(`[computer-use-bridge] listening on ${url}`);
        finish(bridgeInfo);
      });
    });
  }

  function stopBridgeServer() {
    try {
      if (bridgeServer) bridgeServer.close();
    } catch (_e) {
      /* ignore */
    }
    bridgeServer = null;
    bridgeInfo = null;
  }

  function registerIpcHandlers(ipcMain, { trustedAppPage = () => true } = {}) {
    ipcMain.handle("computer-use:get-state", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      return getStateSnapshot();
    });

    ipcMain.handle("computer-use:set-enabled", (event, payload) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      writeEnabledSetting(Boolean(payload?.enabled));
      return getStateSnapshot();
    });

    ipcMain.handle("computer-use:emergency-stop", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      writeEnabledSetting(false);
      return getStateSnapshot();
    });

    ipcMain.handle("computer-use:hud:emergency-stop", (event) => {
      const isHudSender = Boolean(hudWindow && !hudWindow.isDestroyed?.() && event?.sender === hudWindow.webContents);
      if (!isHudSender) return { ok: false, error: "forbidden" };
      writeEnabledSetting(false);
      return { ok: true, enabled: false };
    });
  }

  function destroy() {
    destroyed = true;
    clearHudTimer();
    if (hudWindow && !hudWindow.isDestroyed?.()) {
      try {
        hudWindow.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    hudWindow = null;
    stopBridgeServer();
  }

  return {
    getBridgeInfo: () => bridgeInfo,
    startBridgeServer,
    stopBridgeServer,
    getStateSnapshot,
    setEnabled: writeEnabledSetting,
    execCommand,
    registerIpcHandlers,
    destroy,
  };
}

module.exports = {
  createComputerUseController,
};
