"use strict";

function formatStateFlag(value) {
  if (value === true) return "开启";
  if (value === false) return "关闭";
  return "不可用";
}

function describeNetworkEnhancement(state, { isRuntimeRunning = false, busy = null } = {}) {
  const saved = typeof state?.saved === "boolean" ? state.saved : null;
  const guiEffective = typeof state?.gui_effective === "boolean" ? state.gui_effective : null;
  const coreEffective = typeof state?.core_effective === "boolean" ? state.core_effective : null;
  const error = typeof state?.error === "string" && state.error.trim() ? state.error.trim() : null;
  const available = Boolean(
    isRuntimeRunning && !error && saved !== null && guiEffective !== null && coreEffective !== null,
  );
  const pendingRestart = available && (saved !== guiEffective || saved !== coreEffective);
  const token = [
    `avail=${available ? 1 : 0}`,
    `s=${saved === null ? "n" : saved ? 1 : 0}`,
    `g=${guiEffective === null ? "n" : guiEffective ? 1 : 0}`,
    `c=${coreEffective === null ? "n" : coreEffective ? 1 : 0}`,
    `p=${pendingRestart ? 1 : 0}`,
    `b=${busy || ""}`,
    `e=${error || ""}`,
  ].join("|");

  return {
    available,
    saved,
    guiEffective,
    coreEffective,
    pendingRestart,
    busy: busy || null,
    error,
    token,
  };
}

function buildTrayMenuToken({ isRuntimeRunning, floatBallOn, networkState, busy }) {
  const net = describeNetworkEnhancement(networkState, { isRuntimeRunning, busy });
  return `${isRuntimeRunning ? "running" : "stopped"}|fb=${floatBallOn ? 1 : 0}|${net.token}`;
}

function buildTrayTooltip(isRuntimeRunning, networkState) {
  if (!isRuntimeRunning) return "Flops Core: stopped";
  const net = describeNetworkEnhancement(networkState, { isRuntimeRunning });
  if (!net.available) return "Flops Core: running";
  if (net.pendingRestart) return "Flops Core: running · 网络增强：待重启生效";
  if (net.saved) return "Flops Core: running · 网络增强：已开启";
  return "Flops Core: running";
}

function formatUnavailableDetail(state, isRuntimeRunning) {
  if (!isRuntimeRunning) {
    return "本机 Core 服务未运行，无法读取或保存网络增强设置。\n\n请先启动或重启 Core 服务后再试。";
  }
  const error = typeof state?.error === "string" && state.error.trim() ? state.error.trim() : "";
  const guidance = "请确认本机 Core 已运行且版本支持网络增强（含 HTTPS/WSS 中继需 Core 0.2.62 及以上），或检查 network-settings.json 配置。";
  if (error) {
    return `${error}\n\n${guidance}`;
  }
  return `尚未取得 Core 网络增强状态。\n\n${guidance}`;
}

function buildTrayMenuTemplate({
  isRuntimeRunning,
  floatBallOn,
  networkState,
  busy = null,
  actions = {},
}) {
  const net = describeNetworkEnhancement(networkState, { isRuntimeRunning, busy });
  const networkItems = [];

  if (net.available) {
    let toggleLabel = "网络增强";
    if (net.busy === "saving") toggleLabel = "网络增强（保存中…）";
    else if (net.busy === "restarting") toggleLabel = "网络增强（正在重启…）";
    else if (net.pendingRestart) toggleLabel = "网络增强（待重启生效）";

    networkItems.push({
      id: "network-enhancement-toggle",
      label: toggleLabel,
      type: "checkbox",
      checked: net.saved === true,
      enabled: !net.busy,
      click: () => {
        if (typeof actions.toggleNetworkEnhancement === "function") {
          void actions.toggleNetworkEnhancement(!net.saved);
        }
      },
    });

    networkItems.push({
      id: "network-enhancement-status",
      label: net.pendingRestart
        ? `状态：已保存${formatStateFlag(net.saved)} · GUI ${formatStateFlag(net.guiEffective)} · Core ${formatStateFlag(net.coreEffective)}`
        : net.saved
          ? "状态：已开启（业务直连 + 主站故障中继）"
          : "状态：已关闭（跟随系统代理）",
      enabled: false,
    });

    if (net.pendingRestart) {
      networkItems.push({
        id: "network-enhancement-restart",
        label: net.busy === "restarting" ? "正在安全重启以生效…" : "立即重启以生效网络增强",
        enabled: !net.busy,
        click: () => {
          if (typeof actions.confirmAndRestartNetworkEnhancement === "function") {
            void actions.confirmAndRestartNetworkEnhancement();
          }
        },
      });
    }
  } else {
    networkItems.push({
      id: "network-enhancement-unavailable",
      label: net.busy === "refreshing" ? "网络增强（检查状态中…）" : "网络增强（不可用）",
      enabled: !net.busy,
      click: () => {
        if (typeof actions.inspectNetworkUnavailable === "function") {
          void actions.inspectNetworkUnavailable();
        }
      },
    });

    networkItems.push({
      id: "network-enhancement-status",
      label: !isRuntimeRunning ? "状态：Core 未运行" : "状态：无法读取设置（点击查看原因）",
      enabled: false,
    });
  }

  return [
    {
      label: "Open FlopsDesktop",
      click: () => actions.showMainWindow?.(),
    },
    {
      label: "显示悬浮球",
      type: "checkbox",
      checked: Boolean(floatBallOn),
      click: (item) => {
        actions.setFloatBallEnabled?.(Boolean(item.checked));
      },
    },
    {
      label: "重新加载悬浮球",
      enabled: Boolean(floatBallOn),
      click: () => {
        actions.reloadFloatBallWindow?.();
      },
    },
    { type: "separator" },
    ...networkItems,
    { type: "separator" },
    {
      label: "Restart Core Service",
      enabled: Boolean(isRuntimeRunning) && !net.busy,
      click: () => actions.restartCoreService?.(),
    },
    { type: "separator" },
    {
      label: "Quit Flops",
      click: () => actions.quitApp?.(),
    },
  ];
}

function applyTrayMenuForPlatform({ tray, menu, platform = process.platform }) {
  if (!tray || !menu) return;
  // Linux AppIndicator/StatusNotifier relies on setContextMenu because right-click
  // events are not consistently delivered; Windows and macOS keep left-click to
  // open the main window and right-click to pop up trayMenu.
  if (platform === "linux" && typeof tray.setContextMenu === "function") {
    tray.setContextMenu(menu);
  }
}

function createTrayNetworkController({
  getStatus,
  initialize,
  save,
  restartForNetwork,
  isRuntimeRunning,
  showMessageBox,
  onStateChange,
}) {
  let busy = null;

  function notify(forceMenuRebuild = true) {
    onStateChange?.({ forceMenuRebuild });
  }

  async function runSafeRestart() {
    if (busy) return { ok: false, busy: true };
    busy = "restarting";
    notify(true);
    try {
      const result = await restartForNetwork();
      if (!result?.ok) {
        throw new Error(result?.error || "重启失败，请稍后重试。");
      }
      return { ok: true, restarted: true };
    } catch (error) {
      busy = null;
      notify(true);
      const detail = error?.message || String(error);
      await showMessageBox({
        type: "error",
        title: "网络增强",
        message: "未能安全重启以应用网络增强",
        detail,
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return { ok: false, restarted: false, error: detail };
    }
  }

  async function toggleNetworkEnhancement(nextValue) {
    const desired = Boolean(nextValue);
    if (busy) {
      notify(true);
      return { ok: false, busy: true };
    }
    if (!isRuntimeRunning()) {
      notify(true);
      await showMessageBox({
        type: "warning",
        title: "网络增强不可用",
        message: "当前无法切换网络增强",
        detail: formatUnavailableDetail(getStatus(), false),
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return { ok: false, reason: "core_not_running" };
    }

    busy = "saving";
    notify(true);
    let savedState;
    try {
      savedState = await save(desired);
      if (!savedState || savedState.error || savedState.saved !== desired) {
        throw new Error(savedState?.error || "Core 返回了无效的网络设置状态");
      }
    } catch (error) {
      busy = null;
      notify(true);
      const detail = error?.message || String(error);
      await showMessageBox({
        type: "error",
        title: "网络增强",
        message: "保存网络增强设置失败",
        detail,
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return { ok: false, error: detail };
    }

    busy = null;
    notify(true);

    const pendingRestart =
      savedState.saved !== savedState.gui_effective || savedState.saved !== savedState.core_effective;
    if (!pendingRestart) {
      return { ok: true, saved: savedState.saved, restarted: false, pendingRestart: false };
    }

    const message = desired
      ? "已开启网络增强，需要重启桌面程序和 Core 才能生效。"
      : "已关闭网络增强，需要重启桌面程序和 Core 才能生效。";
    const detail = desired
      ? "开启后，业务连接将绕过系统代理；Core 连不上 Flops 主站时会自动尝试 HTTPS/WSS 中继（仍保持完整 TLS 证书校验）。浏览器内网页仍使用自己的代理设置。\n\n是否立即重启？重启会中断当前聊天、传输和子任务。"
      : "关闭后，业务连接将恢复跟随系统代理设置。\n\n是否立即重启？重启会中断当前聊天、传输和子任务。";

    const choice = await showMessageBox({
      type: "question",
      title: "网络增强",
      message,
      detail,
      buttons: ["立即重启", "稍后"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (choice?.response === 0) {
      return runSafeRestart();
    }
    return { ok: true, saved: savedState.saved, restarted: false, pendingRestart: true };
  }

  async function confirmAndRestartNetworkEnhancement() {
    if (busy) return { ok: false, busy: true };
    const choice = await showMessageBox({
      type: "question",
      title: "网络增强",
      message: "立即重启桌面程序和 Core 以生效网络增强？",
      detail: "重启会中断当前聊天、传输和子任务。",
      buttons: ["立即重启", "稍后"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (choice?.response === 0) {
      return runSafeRestart();
    }
    return { ok: true, restarted: false, cancelled: true };
  }

  async function inspectNetworkUnavailable() {
    if (busy) return { ok: false, busy: true };
    if (!isRuntimeRunning()) {
      await showMessageBox({
        type: "warning",
        title: "网络增强不可用",
        message: "当前无法切换网络增强",
        detail: formatUnavailableDetail(getStatus(), false),
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return { ok: false, recovered: false, reason: "core_not_running" };
    }

    busy = "refreshing";
    notify(true);
    let freshState;
    try {
      freshState = await initialize();
    } catch (error) {
      freshState = { ...getStatus(), error: error?.message || String(error) };
    } finally {
      busy = null;
      notify(true);
    }

    const info = describeNetworkEnhancement(freshState, {
      isRuntimeRunning: isRuntimeRunning(),
      busy: null,
    });
    if (info.available) {
      await showMessageBox({
        type: "info",
        title: "网络增强",
        message: "已重新连接 Core 网络设置",
        detail: "现在可再次右键托盘图标切换「网络增强」。",
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return { ok: true, recovered: true };
    }

    await showMessageBox({
      type: "warning",
      title: "网络增强不可用",
      message: "当前无法切换网络增强",
      detail: formatUnavailableDetail(freshState, isRuntimeRunning()),
      buttons: ["知道了"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return { ok: false, recovered: false, error: info.error };
  }

  return {
    getBusy: () => busy,
    toggleNetworkEnhancement,
    confirmAndRestartNetworkEnhancement,
    inspectNetworkUnavailable,
  };
}

module.exports = {
  formatStateFlag,
  describeNetworkEnhancement,
  buildTrayMenuToken,
  buildTrayTooltip,
  formatUnavailableDetail,
  buildTrayMenuTemplate,
  applyTrayMenuForPlatform,
  createTrayNetworkController,
};
