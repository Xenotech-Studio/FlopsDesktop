"use strict";

const { ipcRenderer } = require("electron");

const FALLBACK_PERMISSIONS = {
  accessibility: {
    id: "accessibility",
    label: "设备控制（辅助功能）",
    settingsPaneName: "隐私与安全性 → 辅助功能",
    needsRestartHint: false,
  },
  screenRecording: {
    id: "screenRecording",
    label: "屏幕录制",
    settingsPaneName: "隐私与安全性 → 录屏与系统录音",
    needsRestartHint: true,
  },
};

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

function getPermissionState(snapshot, permId) {
  if (!snapshot) return { granted: false, status: "unknown" };
  return permId === "screenRecording"
    ? snapshot.screenRecording || { granted: false, status: "unknown" }
    : snapshot.accessibility || { granted: false, status: "unknown" };
}

window.addEventListener("DOMContentLoaded", async () => {
  const closeBtn = document.getElementById("close-btn");
  const tabAccessibility = document.getElementById("tab-accessibility");
  const tabScreenRecording = document.getElementById("tab-screenRecording");
  const dotAccessibility = document.getElementById("dot-accessibility");
  const dotScreenRecording = document.getElementById("dot-screenRecording");
  const permNameEl = document.getElementById("perm-name");
  const permBadgeEl = document.getElementById("perm-badge");
  const permGuideEl = document.getElementById("perm-guide");
  const dragCardEl = document.getElementById("drag-card");
  const dragPillEl = document.getElementById("drag-pill");
  const appIconEl = document.getElementById("app-icon");
  const appIconFallbackEl = document.getElementById("app-icon-fallback");
  const bundleNameEl = document.getElementById("bundle-name");
  const bundlePathEl = document.getElementById("bundle-path");
  const bundleNoteEl = document.getElementById("bundle-note");
  const restartNoteEl = document.getElementById("restart-note");
  const feedbackEl = document.getElementById("feedback-line");
  const openSettingsBtn = document.getElementById("open-settings-btn");
  const revealBtn = document.getElementById("reveal-btn");
  const relaunchBtn = document.getElementById("relaunch-btn");
  const refreshBtn = document.getElementById("refresh-btn");
  const doneBtn = document.getElementById("done-btn");

  let state = {
    snapshot: null,
    activePermission: "accessibility",
    permissions: FALLBACK_PERMISSIONS,
    canRelaunch: false,
  };

  function setFeedback(text) {
    if (!text) {
      feedbackEl.hidden = true;
      feedbackEl.textContent = "";
      return;
    }
    feedbackEl.textContent = text;
    feedbackEl.hidden = false;
  }

  function render() {
    const snap = state.snapshot;
    const permId = state.activePermission === "screenRecording" ? "screenRecording" : "accessibility";
    const meta = state.permissions[permId] || FALLBACK_PERMISSIONS[permId];
    const current = getPermissionState(snap, permId);
    const accGranted = Boolean(snap?.accessibility?.granted);
    const scrGranted = Boolean(snap?.screenRecording?.granted);

    tabAccessibility.setAttribute("aria-selected", permId === "accessibility" ? "true" : "false");
    tabScreenRecording.setAttribute("aria-selected", permId === "screenRecording" ? "true" : "false");
    dotAccessibility.classList.toggle("is-granted", accGranted);
    dotScreenRecording.classList.toggle("is-granted", scrGranted);

    permNameEl.textContent = meta.label;
    permBadgeEl.classList.toggle("is-granted", Boolean(current.granted));
    permBadgeEl.textContent = current.granted
      ? "已授权"
      : current.status === "restricted"
        ? "受限制"
        : "待授权";

    if (current.granted) {
      permGuideEl.textContent = snap?.allGranted
        ? "两项 Computer Use 权限均已就绪，现在可以关闭本浮窗。"
        : `「${meta.label}」已生效。可切换到另一项继续授权，或点击完成关闭浮窗。`;
    } else {
      permGuideEl.textContent =
        `将下方应用拖入「${meta.settingsPaneName}」列表；若列表已有条目，直接打开右侧开关即可。`;
    }

    const bundle = snap?.appBundle || null;
    const runningBundle = snap?.runningAppBundle || null;
    const delegatedToHost = Boolean(bundle?.delegatedToHost || snap?.tccResponsibility?.delegatedToHost);
    const canDrag = Boolean(bundle?.canDrag && bundle?.path);
    dragCardEl.draggable = canDrag;
    dragCardEl.classList.toggle("is-disabled", !canDrag);
    dragCardEl.dataset.bundlePath = bundle?.path || "";
    bundleNameEl.textContent = bundle?.name || "FlopsDesktop.app";
    bundlePathEl.textContent = bundle?.path || snap?.tccResponsibility?.responsiblePath || "未定位到当前 .app 应用包";
    bundlePathEl.title = bundle?.path || snap?.tccResponsibility?.responsiblePath || "";
    dragPillEl.textContent = canDrag ? "按住拖拽" : "不可拖拽";
    revealBtn.disabled = !canDrag;

    let noteText = "";
    if (delegatedToHost) {
      const hostName = bundle?.name || snap?.tccResponsibility?.responsiblePath || "宿主应用";
      const runningName = runningBundle?.name || "FlopsDesktop.app";
      noteText = canDrag
        ? `当前 ${runningName} 由宿主应用「${hostName}」启动，macOS TCC 实际校验的是「${hostName}」而非临时开发包。拖入下方「${hostName}」并重启「${hostName}」后生效；正式使用请直接从访达/程序坞启动已安装的 FlopsDesktop.app。`
        : `当前进程由非 .app 宿主（${hostName}）拉起，macOS TCC 归属于该宿主，拖入临时开发包无效；请直接从访达/程序坞启动已安装的 FlopsDesktop.app。`;
    } else if (!canDrag) {
      noteText = "未能解析当前运行的 .app 包路径，请点击「+」手动选择 FlopsDesktop.app。";
    } else if (bundle.translocated) {
      noteText = "检测到应用正从临时隔离路径运行，建议先移入「应用程序」文件夹后再授权。";
    } else if (!bundle.isPackaged) {
      noteText =
        bundle.identityKind === "dev-branded"
          ? "当前为开发模式临时签名包（ad-hoc），每次 yarn dev 都会生成新的 run-* 路径；正式使用请直接启动已安装的 FlopsDesktop.app。"
          : "当前为非打包开发运行环境，拖入的将是当前 Electron 运行包。";
    }
    bundleNoteEl.textContent = noteText;
    bundleNoteEl.hidden = !noteText;

    const showRestartHint = Boolean(meta.needsRestartHint && !current.granted);
    if (showRestartHint) {
      restartNoteEl.textContent = delegatedToHost
        ? `macOS 授予「屏幕录制」给「${bundle?.displayName || "宿主应用"}」后，必须重启「${bundle?.displayName || "宿主应用"}」（仅重启 FlopsDesktop 无法刷新宿主 TCC 缓存）。`
        : "macOS 授予「屏幕录制」后，当前进程状态可能需要重启应用才能刷新生效。";
    }
    restartNoteEl.hidden = !showRestartHint;
    relaunchBtn.hidden = !(showRestartHint && state.canRelaunch && !delegatedToHost);
    doneBtn.hidden = !current.granted;
  }

  const initData = await ipcRenderer.invoke("computer-use-permissions:helper:init");
  if (initData) {
    applyTheme(Boolean(initData.dark));
    state = {
      snapshot: initData.snapshot || null,
      activePermission: initData.activePermission || "accessibility",
      permissions: initData.permissions || FALLBACK_PERMISSIONS,
      canRelaunch: Boolean(initData.canRelaunch),
    };
    if (initData.iconDataUrl) {
      appIconEl.src = initData.iconDataUrl;
      appIconEl.hidden = false;
      appIconFallbackEl.hidden = true;
    }
    render();
  }

  ipcRenderer.on("computer-use-permissions:helper:state", (_event, payload) => {
    if (!payload) return;
    if (typeof payload.dark === "boolean") applyTheme(payload.dark);
    if (payload.snapshot) state.snapshot = payload.snapshot;
    if (payload.activePermission) state.activePermission = payload.activePermission;
    render();
  });

  ipcRenderer.on("computer-use-permissions:helper:theme", (_event, payload) => {
    if (typeof payload?.dark === "boolean") applyTheme(payload.dark);
  });

  dragCardEl.addEventListener("dragstart", (event) => {
    if (!event.isTrusted) return;
    if (!dragCardEl.draggable) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    setFeedback("已开始拖拽，请松手放入系统设置右侧列表。");
    ipcRenderer.send("computer-use-permissions:helper:start-drag");
  });

  const switchPermission = async (permissionId) => {
    setFeedback("");
    const res = await ipcRenderer.invoke("computer-use-permissions:helper:switch-permission", {
      permission: permissionId,
      openSettings: true,
    });
    if (res?.snapshot) {
      state.snapshot = res.snapshot;
      state.activePermission = res.activePermission || permissionId;
      render();
    }
  };

  tabAccessibility.addEventListener("click", (event) => {
    if (event.isTrusted) void switchPermission("accessibility");
  });

  tabScreenRecording.addEventListener("click", (event) => {
    if (event.isTrusted) void switchPermission("screenRecording");
  });

  openSettingsBtn.addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    setFeedback("");
    const res = await ipcRenderer.invoke("computer-use-permissions:helper:open-settings", {
      permission: state.activePermission,
    });
    if (res && res.ok === false) {
      setFeedback("未能自动打开系统设置，请手动进入「系统设置 → 隐私与安全性」。");
    }
  });

  revealBtn.addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    setFeedback("");
    const res = await ipcRenderer.invoke("computer-use-permissions:helper:reveal-bundle");
    if (res && res.ok === false) {
      setFeedback("无法在访达中定位当前应用包。");
    }
  });

  refreshBtn.addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    setFeedback("");
    const res = await ipcRenderer.invoke("computer-use-permissions:helper:refresh");
    if (res?.snapshot) {
      state.snapshot = res.snapshot;
      render();
      setFeedback("状态已刷新。");
    }
  });

  relaunchBtn.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    void ipcRenderer.invoke("computer-use-permissions:helper:relaunch");
  });

  const closeHelper = () => {
    void ipcRenderer.invoke("computer-use-permissions:helper:close");
  };

  closeBtn.addEventListener("click", (event) => {
    if (event.isTrusted) closeHelper();
  });

  doneBtn.addEventListener("click", (event) => {
    if (event.isTrusted) closeHelper();
  });

  document.addEventListener("keydown", (event) => {
    if (event.isTrusted && event.key === "Escape") {
      event.preventDefault();
      closeHelper();
    }
  });
});
