"use strict";

const { ipcRenderer } = require("electron");

const EXPECTED_SNAPSHOT_SCHEMA_VERSION = 2;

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

function isSnapshotVersionMismatch(snapshot, initSchemaVersion) {
  if (!snapshot || typeof snapshot !== "object") return false;
  const snapVer = Number(snapshot.schemaVersion);
  if (!Number.isFinite(snapVer) || snapVer !== EXPECTED_SNAPSHOT_SCHEMA_VERSION) {
    return true;
  }
  if (initSchemaVersion !== undefined && Number(initSchemaVersion) !== EXPECTED_SNAPSHOT_SCHEMA_VERSION) {
    return true;
  }
  if (snapshot.supported && !snapshot.tccResponsibility?.resolutionMethod) {
    return true;
  }
  return false;
}

window.addEventListener("DOMContentLoaded", async () => {
  const headerEl = document.querySelector(".perm-helper-header");
  const tabsEl = document.querySelector(".perm-helper-tabs");
  const bodyEl = document.querySelector(".perm-helper-body");
  const footerEl = document.querySelector(".perm-helper-footer");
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
    initSchemaVersion: undefined,
    activePermission: "accessibility",
    permissions: FALLBACK_PERMISSIONS,
    canRelaunch: false,
    iconDataUrl: null,
  };
  let fitRaf = 0;

  function scheduleFitWindowHeight() {
    if (fitRaf) cancelAnimationFrame(fitRaf);
    fitRaf = requestAnimationFrame(() => {
      fitRaf = 0;
      let naturalBodyHeight = bodyEl?.scrollHeight || 0;
      if (bodyEl) {
        const bodyRect = bodyEl.getBoundingClientRect();
        let contentBottom = bodyRect.top;
        for (const child of bodyEl.children) {
          if (!child.hidden) {
            contentBottom = Math.max(contentBottom, child.getBoundingClientRect().bottom);
          }
        }
        const computedBottomPad = Number.parseFloat(getComputedStyle(bodyEl).paddingBottom) || 10;
        const measured = Math.ceil(Math.max(0, contentBottom - bodyRect.top) + computedBottomPad);
        naturalBodyHeight =
          bodyEl.scrollHeight > bodyEl.clientHeight + 2
            ? Math.max(measured, bodyEl.scrollHeight)
            : measured;
      }
      const h =
        (headerEl?.offsetHeight || 0) +
        (tabsEl?.offsetHeight || 0) +
        naturalBodyHeight +
        (footerEl?.offsetHeight || 0) +
        4;
      if (h > 0) {
        void ipcRenderer.invoke("computer-use-permissions:helper:fit-height", { height: h }).catch(() => {});
      }
    });
  }

  function setFeedback(text) {
    if (!text) {
      feedbackEl.hidden = true;
      feedbackEl.textContent = "";
      scheduleFitWindowHeight();
      return;
    }
    feedbackEl.textContent = text;
    feedbackEl.hidden = false;
    scheduleFitWindowHeight();
  }

  function setCardIcon({ dataUrl, fallbackText }) {
    if (dataUrl) {
      appIconEl.src = dataUrl;
      appIconEl.hidden = false;
      appIconFallbackEl.hidden = true;
    } else {
      appIconEl.removeAttribute("src");
      appIconEl.hidden = true;
      appIconFallbackEl.textContent = fallbackText || "F";
      appIconFallbackEl.hidden = false;
    }
  }

  function render() {
    const snap = state.snapshot;
    const versionMismatch = isSnapshotVersionMismatch(snap, state.initSchemaVersion);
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

    const bundle = snap?.appBundle || null;
    const tcc = snap?.tccResponsibility || null;
    const resolutionMethod = bundle?.resolutionMethod || tcc?.resolutionMethod || "unverified";
    const delegatedToHost = Boolean(bundle?.delegatedToHost || tcc?.delegatedToHost);
    const canDrag = !versionMismatch && Boolean(bundle?.canDrag && bundle?.path);
    const targetDisplayName = bundle?.displayName || (bundle?.name ? bundle.name.replace(/\.app$/i, "") : "FlopsDesktop");

    if (versionMismatch) {
      permGuideEl.textContent = "请先重启应用后再授权，避免将错误的应用拖入系统设置。";
    } else if (current.granted) {
      permGuideEl.textContent = snap?.allGranted
        ? "两项权限均已开启，现在可以关闭此窗口。"
        : `「${meta.label}」已开启，可切换另一项继续授权，或点击完成。`;
    } else if (!canDrag) {
      permGuideEl.textContent = "暂无法可靠确认应授权的应用，已禁用拖拽以避免拖错。";
    } else {
      permGuideEl.textContent = `把下方「${targetDisplayName}」拖入「${meta.settingsPaneName}」列表，并打开右侧开关。`;
    }

    dragCardEl.draggable = canDrag;
    dragCardEl.classList.toggle("is-disabled", !canDrag);
    dragCardEl.dataset.bundlePath = canDrag ? bundle.path : "";
    revealBtn.disabled = !canDrag;

    if (versionMismatch) {
      bundleNameEl.textContent = "需要重启应用以同步版本";
      bundlePathEl.textContent = "当前后台进程版本较旧，已禁用拖拽";
      bundlePathEl.title = "";
      dragPillEl.textContent = "需重启";
      setCardIcon({ dataUrl: null, fallbackText: "!" });
    } else if (!canDrag) {
      bundleNameEl.textContent = bundle?.identityKind === "responsible-binary"
        ? (bundle?.name || "当前运行环境不支持拖拽")
        : "暂无法确认应授权应用";
      bundlePathEl.textContent = bundle?.identityKind === "responsible-binary"
        ? (tcc?.responsiblePath || "当前运行环境不是标准 .app 应用")
        : "已暂停拖拽，防止拖入错误应用";
      bundlePathEl.title = tcc?.responsiblePath || "";
      dragPillEl.textContent = "已禁用";
      setCardIcon({ dataUrl: null, fallbackText: "?" });
    } else {
      bundleNameEl.textContent = bundle.name || "FlopsDesktop.app";
      bundlePathEl.textContent = bundle.path;
      bundlePathEl.title = bundle.path;
      dragPillEl.textContent = "按住拖拽";
      setCardIcon({
        dataUrl: state.iconDataUrl,
        fallbackText: (targetDisplayName[0] || "F").toUpperCase(),
      });
    }

    let noteText = "";
    let noteVariant = "";
    if (versionMismatch) {
      noteText =
        "检测到当前后台主进程版本较旧，与新版引导界面不匹配，已禁用拖拽。请手动退出并重新启动 FlopsDesktop（开发模式请重新运行 yarn dev）后再试。";
      noteVariant = "danger";
    } else if (!canDrag) {
      noteVariant = "danger";
      if (bundle?.identityKind === "responsible-binary") {
        noteText =
          "当前运行环境由命令行或系统服务直接启动，无法通过拖拽应用包授权。请改从「应用程序」直接打开正式版 FlopsDesktop.app。";
      } else {
        noteText =
          "未能可靠识别当前应授权的应用，已禁用默认拖拽以避免拖错。请从「应用程序」直接打开已安装的 FlopsDesktop.app。";
      }
    } else if (resolutionMethod === "ancestor-heuristic") {
      noteText = `已根据当前启动环境推断需授权「${targetDisplayName}」（非系统底层实测）。如打开开关并重启「${targetDisplayName}」后仍未生效，请改从「应用程序」打开正式版 FlopsDesktop.app。`;
      noteVariant = "accent";
    } else if (delegatedToHost) {
      noteText = `当前开发模式通过「${targetDisplayName}」运行，系统要求授权「${targetDisplayName}」，直接拖入即可（正式版请直接授权 FlopsDesktop.app）。`;
    } else if (bundle?.translocated) {
      noteText = "检测到应用正从临时隔离路径运行，建议先移入「应用程序」文件夹后再授权。";
      noteVariant = "accent";
    } else if (bundle && !bundle.isPackaged) {
      noteText =
        bundle.identityKind === "dev-branded" || bundle.isAdHocSigned === true
          ? "当前为开发模式临时签名应用，重新启动 yarn dev 后路径会变化；日常使用请直接打开正式版 FlopsDesktop.app。"
          : "当前为开发运行环境，拖入的将是当前 Electron 应用包。";
    }

    bundleNoteEl.classList.toggle("perm-helper-note--accent", noteVariant === "accent");
    bundleNoteEl.classList.toggle("perm-helper-note--danger", noteVariant === "danger");
    bundleNoteEl.textContent = noteText;
    bundleNoteEl.hidden = !noteText;

    const showRestartHint = Boolean(!versionMismatch && canDrag && meta.needsRestartHint && !current.granted);
    if (showRestartHint) {
      restartNoteEl.textContent = delegatedToHost
        ? `系统开启「屏幕录制」开关后，请手动退出并重新打开「${targetDisplayName}」才能生效。`
        : "系统开启「屏幕录制」开关后，如系统提示重启或状态未刷新，请重启 FlopsDesktop 使其生效。";
    }
    restartNoteEl.hidden = !showRestartHint;
    relaunchBtn.hidden = !(showRestartHint && state.canRelaunch && !delegatedToHost);
    doneBtn.hidden = !current.granted;

    scheduleFitWindowHeight();
  }

  const initData = await ipcRenderer.invoke("computer-use-permissions:helper:init");
  if (initData) {
    applyTheme(Boolean(initData.dark));
    state = {
      snapshot: initData.snapshot || null,
      initSchemaVersion: initData.schemaVersion,
      activePermission: initData.activePermission || "accessibility",
      permissions: initData.permissions || FALLBACK_PERMISSIONS,
      canRelaunch: Boolean(initData.canRelaunch),
      iconDataUrl: initData.iconDataUrl || null,
    };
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
