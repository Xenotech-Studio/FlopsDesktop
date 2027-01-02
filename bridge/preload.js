const { contextBridge, ipcRenderer, webUtils } = require("electron");
const RUNTIME_BASE_URL = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";

// Capability is established before the main window loads. No arbitrary IPC or
// native handles cross this read-only, main-frame-only subscription boundary.
const nativeScrollAvailable = ipcRenderer.sendSync('native-scroll:available') === true;
contextBridge.exposeInMainWorld('flopsNativeScroll', {
  available: nativeScrollAvailable,
  onEvent: callback => {
    if (!nativeScrollAvailable || typeof callback !== 'function') return () => {};
    const listener = (_event, sample) => callback(Number.isFinite(sample.perfSentAt)
      ? { ...sample, perfReceivedAt: performance.timeOrigin + performance.now() } : sample);
    ipcRenderer.on('native-scroll:event', listener);
    return () => { ipcRenderer.removeListener('native-scroll:event', listener); };
  },
});
if (ipcRenderer.sendSync('scroll-perf:available') === true) {
  contextBridge.exposeInMainWorld('flopsScrollDiagnostics', {
    start: () => ipcRenderer.invoke('scroll-perf:start'),
    clock: () => ipcRenderer.invoke('scroll-perf:clock'),
    finish: report => ipcRenderer.invoke('scroll-perf:finish', report),
  });
}
const cobrowserPresentationDiagnosticsAvailable =
  ipcRenderer.sendSync('browser:presentation-diagnostics-available') === true;

let replayWelcomeEntrancePending = false;
const replayWelcomeEntranceListeners = new Set();
ipcRenderer.on("app:replay-welcome-entrance", () => {
  if (replayWelcomeEntranceListeners.size === 0) {
    replayWelcomeEntrancePending = true;
    return;
  }
  replayWelcomeEntranceListeners.forEach((fn) => {
    try {
      fn();
    } catch (_e) {}
  });
});

/** 主进程主导航（设置分区等）；可能早于 React 挂载，缓冲最后一条 */
let mainNavigatePending = null;
const mainNavigateListeners = new Set();
ipcRenderer.on("app:main-navigate", (_e, data) => {
  if (mainNavigateListeners.size === 0) {
    mainNavigatePending = data;
    return;
  }
  mainNavigateListeners.forEach((fn) => {
    try {
      fn(data);
    } catch (_e) {}
  });
});

// A single consumer, installed before signaling readiness. Cache replies so an
// accidentally repeated IPC cannot toggle the microphone a second time.
let quickOpenConsumer = null;
const quickOpenResults = new Map();
ipcRenderer.on("app:quick-open-command", async (_event, command) => {
  if (!quickOpenConsumer || typeof command?.id !== "string") return;
  if (!quickOpenResults.has(command.id)) {
    const consumer = quickOpenConsumer;
    quickOpenResults.set(command.id, Promise.resolve().then(() => consumer(command)).catch(() => "failed"));
    if (quickOpenResults.size > 128) quickOpenResults.delete(quickOpenResults.keys().next().value);
  }
  const result = await quickOpenResults.get(command.id);
  ipcRenderer.send("app:quick-open-result", { id: command.id, result });
});

contextBridge.exposeInMainWorld("flopsCore", {
  desktopGateway: (options) =>
    ipcRenderer.invoke("core:desktop-network:gateway", options?.refresh ? { refresh: true } : undefined),
  codingAgents: {
    diagnosticSummary: () => ipcRenderer.invoke("core:coding-agents:control", { op: "coding_agents.diagnostic_summary" }),
    login: (action, payload) => ipcRenderer.invoke("core:coding-agents:login", action, payload),
    list: () => ipcRenderer.invoke("core:coding-agents:control", { op: "coding_agents.list" }),
    interrupt: (agent_id, display_id) => ipcRenderer.invoke("core:coding-agents:control", {
      op: "coding_agents.interrupt", agent_id, display_id,
    }),
    listRunning: agent_id => ipcRenderer.invoke("core:coding-agents:control", { op: "coding_agents.list_running", agent_id }),
    getConfig: agent_id => ipcRenderer.invoke("core:coding-agents:control", { op: "coding_agents.get_config", agent_id }),
    verifyEgress: (agent_id, fresh = false) => ipcRenderer.invoke("core:coding-agents:control", {
      op: "coding_agents.verify_egress", agent_id, fresh,
    }),
    updateConfig: (agent_id, fields) => ipcRenderer.invoke("core:coding-agents:control", {
      ...fields, agent_id, op: "coding_agents.update_config",
    }),
    startInstall: (agent_id, fields) => ipcRenderer.invoke("core:coding-agents:control", {
      ...fields, agent_id, op: "coding_agents.start_install",
    }),
    installStatus: job_id => ipcRenderer.invoke("core:coding-agents:control", { op: "coding_agents.install_status", job_id }),
  },
  ports: {
    status: () => ipcRenderer.invoke("core:ports:control", { op: "status" }),
    remoteList: () => ipcRenderer.invoke("core:ports:control", { op: "remote_ls" }),
    exportPort: payload => ipcRenderer.invoke("core:ports:control", { op: "export", ...payload }),
    importPort: payload => ipcRenderer.invoke("core:ports:control", { op: "import", ...payload }),
    suggestLocalPort: payload => ipcRenderer.invoke("core:ports:control", { op: "suggest_local_port", ...payload }),
    stop: payload => ipcRenderer.invoke("core:ports:control", { op: "revoke", ...payload }),
    deviceStatus: payload => ipcRenderer.invoke("core:ports:control", { op: "device_status", ...payload }),
    deviceExport: payload => ipcRenderer.invoke("core:ports:control", { op: "device_export", ...payload }),
    deviceStop: payload => ipcRenderer.invoke("core:ports:control", { op: "device_revoke", ...payload }),
    onOpenRequested: callback => {
      const listener = () => callback();
      ipcRenderer.on("core:ports:open", listener);
      return () => ipcRenderer.removeListener("core:ports:open", listener);
    },
  },
  networkGet: () => ipcRenderer.invoke('core:network:get'),
  networkSet: (value) => ipcRenderer.invoke('core:network:set', value),
  networkRestart: () => ipcRenderer.invoke('core:network:restart'),
  networkContinue: () => ipcRenderer.invoke('core:network:continue'),
  onQuickOpenCommand: (consumer) => {
    quickOpenConsumer = consumer;
    ipcRenderer.send("app:quick-open-ready");
    return () => { if (quickOpenConsumer === consumer) quickOpenConsumer = null; };
  },
  runtimeBaseUrl: RUNTIME_BASE_URL,
  platform: process.platform,
  arch: process.arch,
  systemVolume: {
    setEnabled: (enabled) => ipcRenderer.invoke('system-volume:set-enabled', { enabled }),
    start: (session) => ipcRenderer.invoke('system-volume:start', { session }),
    stop: (session) => ipcRenderer.invoke('system-volume:stop', { session }),
  },
  conversationAudio: {
    report: (payload) => ipcRenderer.send("conversation-audio:source-state", payload),
    release: (sourceId) => ipcRenderer.send("conversation-audio:source-release", sourceId),
    snapshot: () => ipcRenderer.invoke("conversation-audio:snapshot"),
    onChanged: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on("conversation-audio:changed", listener);
      return () => ipcRenderer.removeListener("conversation-audio:changed", listener);
    },
  },
  // 拖入/选择的 File 取本地绝对路径（Electron 30+ 已移除 File.path，须经 webUtils）。
  // 用于「拖文件→左区作为本地地址引用」：不上传内容，仅把路径作为引用交给 agent。
  getDroppedFilePath: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  // 内建浏览器（browser use）：渲染层控制标签页/导航/锚点跟随；agent 侧走 python_core 反向通道。
  // conversationId：Cobrowser 每会话独立标签组（Phase 3）；传空 → 全局组（agent 无对话上下文时）。
  browser: {
    iconAsset: payload => ipcRenderer.invoke('browser:iconAsset', payload),
    onIconVariants: callback => {
      const listener = (_event, payload) => callback(payload); ipcRenderer.on('browser:iconVariants', listener);
      return () => ipcRenderer.removeListener('browser:iconVariants', listener);
    },
    openPasswords: (windowId) => ipcRenderer.invoke("browser:passwords:open", { windowId }),
    getWebAuthnWaiting: () => ipcRenderer.invoke("browser:webauthn:waiting"),
    onWebAuthnWaiting: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on("browser:webauthnWaiting", listener);
      return () => ipcRenderer.removeListener("browser:webauthnWaiting", listener);
    },
    externalReferenceAction: (payload) => ipcRenderer.invoke("browser:externalReferenceAction", payload),
    externalWaitAction: (payload) => ipcRenderer.invoke("browser:externalWaitAction", payload),
    onExternalWaits: (cb) => {
      const listener = (_event, requests) => cb(requests);
      ipcRenderer.on("browser:externalWaits", listener);
      return () => ipcRenderer.removeListener("browser:externalWaits", listener);
    },
    onExternalReferences: (cb) => {
      const listener = (_event, requests) => cb(requests);
      ipcRenderer.on("browser:externalReferences", listener);
      return () => ipcRenderer.removeListener("browser:externalReferences", listener);
    },
    command: (command, args, conversationId) =>
      ipcRenderer.invoke("browser:command", { command, args, conversationId }),
    ...(cobrowserPresentationDiagnosticsAvailable ? {
      reportPresentationState: payload => ipcRenderer.send('browser:presentation-ui-state', payload),
    } : {}),
    onBookmarksChanged: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on("browser:bookmarks-changed", listener);
      return () => ipcRenderer.removeListener("browser:bookmarks-changed", listener);
    },
    onBookmarkOpened: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on("browser:bookmark-opened", listener);
      return () => ipcRenderer.removeListener("browser:bookmark-opened", listener);
    },
    /** rect 可带 radius：原生视图的圆角（cobrowser 分栏铺满传 0，下两角交给主进程的反圆角遮罩）。 */
    setBounds: (rect, conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "view.setBounds", args: rect, conversationId }),
    /** owner：哪个 UI 消费者在要求可见（当前只有 "pane" = cobrowser 左栏）。
     *  主进程按 owner 集合取并集 —— 同一会话组被多处同时消费时，一边撤销不会把另一边关掉。 */
    setVisible: (visible, conversationId, owner, reason) =>
      ipcRenderer.invoke("browser:command", { command: "view.setVisible", args: { visible, owner, reason }, conversationId }),
    /** 视口定格图：原生视图挪开前先抓一张顶住背景，视觉上网页「还在」。
     *  两个消费场景共用——页面弹窗挂起、DOM 浮层要浮到视口上。纯本地视图管线，不走服务器中继。 */
    viewportStill: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "view.viewportStill", args: {}, conversationId }),
    /** 网页显示比例（page zoom）。全局一份、跨对话共享：主进程改全局缓存 + 应用到所有活窗口 + 落盘。
     *  纯本地视图管线，不走服务器中继（同 setBounds/setVisible）。 */
    setZoom: (zoom, conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "view.setZoom", args: { zoom }, conversationId }),
    getZoom: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "view.getZoom", args: {}, conversationId }),
    /** 释放整个会话组（关窗口、清 map）——会话删除/退出时调用。 */
    destroyGroup: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "group.destroy", args: {}, conversationId }),
    /** 对话被永久删除：释放窗口 + 清该对话独立分区的持久化存储（登录态）。 */
    clearConversationStorage: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "conversation.clearStorage", args: {}, conversationId }),
    /** UI 消费者引用计数：CobrowserPane 挂载 +1、卸载 -1；GC 据此不回收有 UI 的对话。 */
    attachUI: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "conversation.attachUI", args: {}, conversationId }),
    detachUI: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "conversation.detachUI", args: {}, conversationId }),
    /** 客观归属：注入本机 executor id，供窗口资源标注 executorId + 跨机检测。
     *  同时注入服务端同步凭据（主进程自身没有用户 token）：窗口注册表的元数据据此镜像到服务器，
     *  实现跨设备可见与重启后恢复。凭据变化（登录/刷新 token）时重新调用即可。 */
    identify: (executorId, serverBaseUrl, accessToken, userId) =>
      ipcRenderer.invoke("browser:command", {
        command: "env.identify",
        args: { executorId, serverBaseUrl, accessToken, ...(userId === undefined ? {} : { userId: String(userId || "") }) },
      }),
    /** 双向查：对话→窗口。 */
    windowsForConversation: (conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "windows.forConversation", args: {}, conversationId }),
    /** 双向查：窗口→对话（owner / sharedWith / interacting）。 */
    conversationsForWindow: (windowId) =>
      ipcRenderer.invoke("browser:command", { command: "conversations.forWindow", args: { windowId } }),
    /** 多对话共享窗口（FlowDoc 式）：把已存在窗口引用进目标对话。 */
    shareWindow: (windowId, conversationId, active) =>
      ipcRenderer.invoke("browser:command", { command: "window.share", args: { windowId, conversationId, active } }),
    unshareWindow: (windowId, conversationId) =>
      ipcRenderer.invoke("browser:command", { command: "window.unshare", args: { windowId, conversationId } }),
    onState: (cb) => {
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("browser:state", listener);
      return () => ipcRenderer.removeListener("browser:state", listener);
    },
    /** 「引用选中文字给 AI」：主进程把选区 + 多重锚点推来，渲染层拼 browser_tab_selection ref 落进 composer。
     *  payload: { conversationId, window_id, executor_id, url, title, captured_at, exact, anchors }。 */
    onSelectionQuote: (cb) => {
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("browser:selection-quote", listener);
      return () => ipcRenderer.removeListener("browser:selection-quote", listener);
    },
    /** Raw navigation keys from the isolated webpage preload; one host listener
     * redispatches them through the ordinary keyboard handlers and badge listeners. */
    focusChatComposer: () => ipcRenderer.send("browser:focus-chat-composer"),
    claimSidebarFocus: () => ipcRenderer.invoke("browser:sidebar-focus", "claim"),
    restoreSidebarFocus: () => ipcRenderer.invoke("browser:sidebar-focus", "restore"),
    clearSidebarFocus: () => ipcRenderer.invoke("browser:sidebar-focus", "clear"),
    onNavigationKey: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on("browser:navigation-key", listener);
      return () => ipcRenderer.removeListener("browser:navigation-key", listener);
    },
    onZoomShortcut: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on("browser:zoom-shortcut", listener);
      return () => ipcRenderer.removeListener("browser:zoom-shortcut", listener);
    },
    /** 缩放改变广播：{ zoom }。任何来源（chrome view ⋮ 菜单 / view.setZoom）改了缩放，
     *  外壳那份 zoom state 要跟着走（跨机下拉的读数 / 步进起点）。 */
    onZoom: (cb) => {
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("browser:zoom", listener);
      return () => ipcRenderer.removeListener("browser:zoom", listener);
    },
    /** agent 操作事件（协同可视化）：{ groupKey, command, label, ref, tabId, phase }。 */
    onActivity: (cb) => {
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("browser:agent-activity", listener);
      return () => ipcRenderer.removeListener("browser:agent-activity", listener);
    },
  },
  /** VS Code 式独立辅助窗口与跨窗对话同步（非主窗口，保留页面逻辑归属）。 */
  auxWorkspace: {
    getState: (auxWindowId) =>
      ipcRenderer.invoke("aux:get-state", auxWindowId ? { auxWindowId } : {}),
    mainReady: (opts) => ipcRenderer.invoke("aux:main-ready", opts || { supportsReclaimAck: true }),
    ackReclaimDelivery: (payload) => ipcRenderer.invoke("aux:ack-reclaim-delivery", payload || {}),
    setConversationTitles: (titleMap) =>
      ipcRenderer.invoke("aux:set-conversation-titles", titleMap),
    syncConversation: (conversationId, { userInitiated = true } = {}) =>
      ipcRenderer.invoke("aux:sync-conversation", { conversationId, userInitiated }),
    detachItem: (payload) => ipcRenderer.invoke("aux:detach-item", payload),
    reclaimItem: (payload) => ipcRenderer.invoke("aux:reclaim-item", payload),
    focusWindow: (auxWindowId) => ipcRenderer.invoke("aux:focus-window", { auxWindowId }),
    selectInnerTab: (auxWindowId, itemKey) =>
      ipcRenderer.invoke("aux:select-inner-tab", { auxWindowId, itemKey }),
    dragStart: (payload) => ipcRenderer.invoke("aux:drag-start", payload),
    dragComplete: (payload) => ipcRenderer.invoke("aux:drag-complete", payload),
    dragCancel: (dragId, opts) =>
      ipcRenderer.invoke("aux:drag-cancel", { dragId, ...(opts && typeof opts === "object" ? opts : {}) }),
    ptrDragStart: (payload) => ipcRenderer.invoke("aux:ptr-drag-start", payload),
    ptrDragMove: (payload) => ipcRenderer.invoke("aux:ptr-drag-move", payload),
    ptrDragEnd: (payload) => ipcRenderer.invoke("aux:ptr-drag-end", payload),
    ptrDragCancel: (dragId, reason = "cancelled") =>
      ipcRenderer.invoke("aux:ptr-drag-cancel", { dragId, reason }),
    updateDropSurfaces: (payload) => ipcRenderer.invoke("aux:update-drop-surfaces", payload || {}),
    resetForAccountChange: (reason = "logout") =>
      ipcRenderer.invoke("aux:reset-for-account-change", { reason }),
    acceptReclaimDrop: (payload) => ipcRenderer.invoke("aux:accept-reclaim-drop", payload || {}),
    acceptTearOffDrop: (payload) => ipcRenderer.invoke("aux:accept-tear-off-drop", payload || {}),
    onPtrDragFeedback: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:ptr-drag-feedback", listener);
      return () => ipcRenderer.removeListener("aux:ptr-drag-feedback", listener);
    },
    onPtrDragCancelled: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:ptr-drag-cancelled", listener);
      return () => ipcRenderer.removeListener("aux:ptr-drag-cancelled", listener);
    },
    onPtrDragCommitChatRef: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:ptr-drag-commit-chat-ref", listener);
      return () => ipcRenderer.removeListener("aux:ptr-drag-commit-chat-ref", listener);
    },
    onGlobalState: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:global-state", listener);
      return () => ipcRenderer.removeListener("aux:global-state", listener);
    },
    onReclaimHandoffStage: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:reclaim-handoff-stage", listener);
      return () => ipcRenderer.removeListener("aux:reclaim-handoff-stage", listener);
    },
    onReclaimHandoffAbort: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:reclaim-handoff-abort", listener);
      return () => ipcRenderer.removeListener("aux:reclaim-handoff-abort", listener);
    },
    onConversationSync: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:conversation-sync", listener);
      return () => ipcRenderer.removeListener("aux:conversation-sync", listener);
    },
    onDragState: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:drag-state", listener);
      return () => ipcRenderer.removeListener("aux:drag-state", listener);
    },
    onDeliverExternalReference: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:deliver-external-reference", listener);
      return () => ipcRenderer.removeListener("aux:deliver-external-reference", listener);
    },
    replyDeliverExternalReference: (reqId, result) => {
      ipcRenderer.send("aux:deliver-external-reference-result", { reqId, result });
    },
    onPrepareShowDocument: (cb) => {
      if (typeof cb !== "function") return () => {};
      const handler = (_e, payload) => { try { cb(payload); } catch {} };
      ipcRenderer.on("aux:prepare-showdoc", handler);
      return () => ipcRenderer.removeListener("aux:prepare-showdoc", handler);
    },
    replyPrepareShowDocument: (reqId, result) =>
      ipcRenderer.send("aux:prepare-showdoc-result", { reqId, result }),
    onDeliverShowDocument: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:deliver-showdoc", listener);
      return () => ipcRenderer.removeListener("aux:deliver-showdoc", listener);
    },
    replyDeliverShowDocument: (reqId, result) => {
      ipcRenderer.send("aux:deliver-showdoc-result", { reqId, result });
    },
    onCancelShowDocument: (cb) => {
      if (typeof cb !== "function") return () => {};
      const listener = (_e, data) => {
        try {
          cb(data);
        } catch (_err) {}
      };
      ipcRenderer.on("aux:cancel-showdoc", listener);
      return () => ipcRenderer.removeListener("aux:cancel-showdoc", listener);
    },
  },
  // Return the plain structured IPC result across contextBridge; throwing an Error
  // from an isolated preload strips custom properties such as err.loginDiagnostic.
  // The renderer unwraps `{ __flopsLoginError: true, message, loginDiagnostic }`.
  login: (payload) => ipcRenderer.invoke("core:auth:login", payload),
  logout: () => ipcRenderer.invoke("core:auth:logout"),
  session: () => ipcRenderer.invoke("core:auth:session"),
  validate: () => ipcRenderer.invoke("core:auth:validate"),
  changePassword: (payload) => ipcRenderer.invoke("core:auth:changePassword", payload),
  listSessions: () => ipcRenderer.invoke("core:auth:listSessions"),
  revokeSession: (payload) => ipcRenderer.invoke("core:auth:revokeSession", payload),
  logoutAllDevices: () => ipcRenderer.invoke("core:auth:logoutAll"),
  createManualToken: (payload) => ipcRenderer.invoke("core:auth:createManualToken", payload),
  getUserInfo: (userId) => ipcRenderer.invoke("core:user:get", userId),
  updateUserProfile: (payload) => ipcRenderer.invoke("core:user:update", payload),
  uploadAvatar: (payload) => ipcRenderer.invoke("core:user:avatar", payload),
  runtimeInfo: () => ipcRenderer.invoke("core:runtime:info"),
  runtimeStart: () => ipcRenderer.invoke("core:runtime:start"),
  runtimeRestart: () => ipcRenderer.invoke("core:runtime:restart"),
  runtimeStop: () => ipcRenderer.invoke("core:runtime:stop"),
  startupGet: () => ipcRenderer.invoke("core:startup:get"),
  startupSet: (payload) => ipcRenderer.invoke("core:startup:set", payload),
  getWindowCloseBehavior: () => ipcRenderer.invoke("core:settings:getWindowCloseBehavior"),
  setWindowCloseBehavior: (payload) => ipcRenderer.invoke("core:settings:setWindowCloseBehavior", payload),
  getKeymap: () => ipcRenderer.invoke("core:settings:getKeymap"),
  setKeymap: (payload) => ipcRenderer.invoke("core:settings:setKeymap", payload),
  getAppearance: () => ipcRenderer.invoke("core:settings:getAppearance"),
  setAppearance: (payload) => ipcRenderer.invoke("core:settings:setAppearance", payload),
  getMotionPreferenceSync: () => {
    try {
      const res = ipcRenderer.sendSync("core:settings:getMotionPreferenceSync");
      return res && typeof res.motionPreference === "string" ? res : { motionPreference: "all" };
    } catch (_e) {
      return { motionPreference: "all" };
    }
  },
  getMotionPreference: () => ipcRenderer.invoke("core:settings:getMotionPreference"),
  setMotionPreference: (payload) => ipcRenderer.invoke("core:settings:setMotionPreference", payload),
  onMotionPreferenceChanged: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("core:settings:motionPreferenceChanged", listener);
    return () => ipcRenderer.removeListener("core:settings:motionPreferenceChanged", listener);
  },
  getCobrowserZoom: () => ipcRenderer.invoke("core:settings:getCobrowserZoom"),
  getCobrowserMemorySaver: () => ipcRenderer.invoke("core:settings:getCobrowserMemorySaver"),
  setCobrowserMemorySaver: (payload) => ipcRenderer.invoke("core:settings:setCobrowserMemorySaver", payload),
  /** 内建浏览器「安全上下文白名单」（http origin 数组）。
   *  返回 { origins（存盘的）, applied（本次启动生效的）, needsRestart }——这个开关是启动参数，改完要重启。 */
  getCobrowserTrustedInsecureOrigins: () => ipcRenderer.invoke("core:settings:getCobrowserTrustedInsecureOrigins"),
  /** 网页调用外壳 API（window.flops.showDocument）的永久授权表：[{ origin, scopes, at }]。
   *  grant({origin, scope}) 追加一条（scope = "showDocument" | "*"），revoke({origin}) 撤销整个 origin。 */
  getCobrowserWebApiGrants: () => ipcRenderer.invoke("core:settings:getCobrowserWebApiGrants"),
  setCobrowserWebApiGrants: (payload) => ipcRenderer.invoke("core:settings:setCobrowserWebApiGrants", payload),
  grantCobrowserWebApi: (payload) => ipcRenderer.invoke("core:settings:grantCobrowserWebApi", payload),
  revokeCobrowserWebApi: (payload) => ipcRenderer.invoke("core:settings:revokeCobrowserWebApi", payload),
  setCobrowserTrustedInsecureOrigins: (payload) =>
    ipcRenderer.invoke("core:settings:setCobrowserTrustedInsecureOrigins", payload),
  getShowModelPriceInDropdown: () => ipcRenderer.invoke("core:settings:getShowModelPriceInDropdown"),
  setShowModelPriceInDropdown: (payload) => ipcRenderer.invoke("core:settings:setShowModelPriceInDropdown", payload),
  getAppIcon: () => ipcRenderer.invoke("core:settings:getAppIcon"),
  getAppIconOptions: () => ipcRenderer.invoke("core:settings:getAppIconOptions"),
  setAppIcon: (payload) => ipcRenderer.invoke("core:settings:setAppIcon", payload),
  getOpenConversations: () => ipcRenderer.invoke("core:openConversations:get"),
  setOpenConversations: (list) => ipcRenderer.invoke("core:openConversations:set", list),
  getComposerDraft: (conversationId) => {
    console.log("[preload] getComposerDraft called", { conversationId });
    return ipcRenderer.invoke("core:composerDraft:get", conversationId);
  },
  getComposerDraftMeta: (conversationId) =>
    ipcRenderer.invoke("core:composerDraft:getMeta", conversationId),
  setComposerDraft: (conversationId, draft, updatedAt) =>
    ipcRenderer.invoke("core:composerDraft:set", { conversationId, draft, updatedAt }),
  setComposerDraftDetailed: (conversationId, draft, updatedAt) =>
    ipcRenderer.invoke("core:composerDraft:set", { conversationId, draft, updatedAt, detailed: true }),
  mutateComposerDraftConflictBackups: (payload) =>
    ipcRenderer.invoke("core:composerDraft:mutateConflictBackups", payload),
  // 项目视口(pan/zoom)持久化：flowtask-core ViewportStore 的 Desktop 后端
  getViewportState: (projectId) => ipcRenderer.invoke("core:viewportState:get", projectId),
  setViewportState: (projectId, kind, vp) =>
    ipcRenderer.invoke("core:viewportState:set", { projectId, kind, vp }),
  listConversations: () => ipcRenderer.invoke("core:chat:listConversations"),
  getConversation: (conversationId, options) =>
    ipcRenderer.invoke("core:chat:getConversation", { conversationId, ...(options && typeof options === "object" ? options : {}) }),
  getConversationMeta: (conversationId) =>
    ipcRenderer.invoke("core:chat:getConversationMeta", { conversationId }),
  getConversationMessagesBefore: (payload) => ipcRenderer.invoke("core:chat:getConversationMessagesBefore", payload),
  patchCowriterLayout: (payload) => ipcRenderer.invoke("core:chat:patchCowriterLayout", payload),
  setConversationFlowtaskProject: (payload) => ipcRenderer.invoke("core:chat:setConversationFlowtaskProject", payload),
  deleteConversation: (conversationId) => ipcRenderer.invoke("core:chat:deleteConversation", conversationId),
  /** 用户手动改对话标题（后端置 title_user_set，自动起名 agent 不再覆盖） */
  setConversationAgent: (payload) => ipcRenderer.invoke("core:chat:setConversationAgent", payload),
  setConversationTitle: (payload) => ipcRenderer.invoke("core:chat:setConversationTitle", payload),
  setConversationUnread: (payload) => ipcRenderer.invoke("core:chat:setConversationUnread", payload),
  /** 手动立即触发当前对话上下文压缩（加密对话的 k_conv_wire / k_agent_wire 由 Core 现场包装） */
  compactConversation: (payload) => ipcRenderer.invoke("core:chat:compactConversation", payload),
  /** 查询当前或最近一次手动压缩状态；不返回消息正文。 */
  getCompactionStatus: (payload) => ipcRenderer.invoke("core:chat:getCompactionStatus", payload),
  /** P2 待发队列：agent 在跑时用户发消息排队 / 立刻穿插（经 Core 代理远端 Flops，加密 wire 由 Core 现场算） */
  resolveConversationRef: (payload) => ipcRenderer.invoke("core:chat:resolveConversationRef", payload),
  enqueueSendQueue: (payload) => ipcRenderer.invoke("core:chat:enqueueSendQueue", payload),
  getSendQueue: (conversationId) => ipcRenderer.invoke("core:chat:getSendQueue", conversationId),
  deleteSendQueueItem: (payload) => ipcRenderer.invoke("core:chat:deleteSendQueueItem", payload),
  injectSendQueueItem: (payload) => ipcRenderer.invoke("core:chat:injectSendQueueItem", payload),
  uninjectSendQueueItem: (payload) => ipcRenderer.invoke("core:chat:uninjectSendQueueItem", payload),
  /** FlowDoc 工具卡片：经 Core 向远端 Flops 查询文档显示名 */
  flowdocTreeItem: (payload) => ipcRenderer.invoke("core:flowdoc:treeItem", payload),
  startConversation: (payload) => ipcRenderer.invoke("core:chat:startConversation", payload),
  /** 从已存在对话整段 fork 出新对话（续聊）；加密 K_parent/K_child 全在 core 处理 */
  continueConversation: (payload) => ipcRenderer.invoke("core:chat:continueConversation", payload),
  sendMessage: (payload) => ipcRenderer.invoke("core:chat:send", payload),
  cancelMessage: (payload) => ipcRenderer.invoke("core:chat:cancel", payload),
  submitSafetyDecision: (payload) => ipcRenderer.invoke("core:chat:safetyDecision", payload),
  /** ask_user_question 答案回传（加密对话续起所需 k_conv_wire 由 core 现场附） */
  submitAskAnswer: (payload) => ipcRenderer.invoke("core:chat:askAnswer", payload),
  /** 「复制诊断资料」取某对话 K_conv 原始字节（base64）——桌面端 K_conv 只在 Core 缓存，
   * renderer localStorage 里没有；返回 { ok, conversation_id, k_conv_b64 }，非加密时 k_conv_b64=null */
  openAgentWaitNotification: (payload) => ipcRenderer.invoke("core:chat:openAgentWaitNotification", payload),
  protectedReply: (payload) => ipcRenderer.invoke("core:chat:protectedReply", payload),
  replyContinuation: (payload) => ipcRenderer.invoke("core:chat:replyContinuation", payload),
  getConversationKConv: (payload) => ipcRenderer.invoke("core:chat:getConversationKConv", payload),
  /** 查看 flops 型子对话内容：子对话 K_conv 只在 Core 缓存，Core 经父对话绕出并本机解密后返回明文 */
  getSubagentView: (payload) => ipcRenderer.invoke("core:chat:getSubagentView", payload),
  /** 查看 claude / cursor 型 CLI 子对话内容：session 活在执行端上，Core 经远端 server 派发拉取 */
  getExecutorSubagentView: (payload) => ipcRenderer.invoke("core:chat:getExecutorSubagentView", payload),
  oauth: (action, payload) => ipcRenderer.invoke("core:oauth", action, payload),
  getModelConfig: () => ipcRenderer.invoke("core:model:getConfig"),
  setModel: (payload) => ipcRenderer.invoke("core:model:set", payload),
  setModelAllowlist: (payload) => ipcRenderer.invoke("core:model:setAllowlist", payload),
  setProviderAllowlist: (payload) => ipcRenderer.invoke("core:model:setProviderAllowlist", payload),
  setProviderKey: (payload) => ipcRenderer.invoke("core:model:setProviderKey", payload),
  setSpecialistConfig: (payload) => ipcRenderer.invoke("core:model:setSpecialistConfig", payload),
  testProviderKey: (payload) => ipcRenderer.invoke("core:model:testProviderKey", payload),
  refreshProviderModels: (payload) => ipcRenderer.invoke("core:model:refreshProviderModels", payload),
  getUsageSummary: (payload) => ipcRenderer.invoke("core:user:usageSummary", payload),
  getLayoutPreferences: () => ipcRenderer.invoke("core:user:layoutPreferencesGet"),
  setLayoutPreferences: (payload) => ipcRenderer.invoke("core:user:layoutPreferencesSet", payload),
  getExecutorConfig: () => ipcRenderer.invoke("core:executor:getConfig"),
  /** 本地执行端后台任务列表（composer 执行端图标 hover 面板用） */
  getExecutorBgTasks: (opts) => ipcRenderer.invoke("core:executor:bgTasks", opts),
  getExecutorSkillsShow: () => ipcRenderer.invoke("core:executor:skillsShow"),
  uninstallExecutorSkill: (payload) => ipcRenderer.invoke("core:executor:skillsUninstall", payload),
  skillRegistryHot: (query) => ipcRenderer.invoke("core:skillRegistry:hot", query),
  skillRegistrySearch: (query) => ipcRenderer.invoke("core:skillRegistry:search", query),
  skillRegistryDetail: (query) => ipcRenderer.invoke("core:skillRegistry:detail", query),
  localExecutorDevices: () => ipcRenderer.invoke("core:localExecutor:devices"),
  localExecutorCodingSessions: (payload) => ipcRenderer.invoke("core:localExecutor:codingSessions", payload),
  localExecutorBgTasks: (payload) => ipcRenderer.invoke("core:localExecutor:bgTasks", payload),
  localExecutorShares: (payload) => ipcRenderer.invoke("core:localExecutor:shares", payload),
  localExecutorShareGrant: (payload) => ipcRenderer.invoke("core:localExecutor:shareGrant", payload),
  localExecutorShareRevoke: (payload) => ipcRenderer.invoke("core:localExecutor:shareRevoke", payload),
  localExecutorBgTaskDetail: (payload) =>
    ipcRenderer.invoke("core:localExecutor:bgTaskDetail", payload),
  skillRegistryInstall: (payload) => ipcRenderer.invoke("core:skillRegistry:install", payload),
  skillRegistryUninstall: (payload) => ipcRenderer.invoke("core:skillRegistry:uninstall", payload),
  getAgentIds: () => ipcRenderer.invoke("core:agentf:agentIds"),
  setAgentIdOrder: (payload) => ipcRenderer.invoke("core:agentf:agentOrder:set", payload),
  getAgentProfile: (payload) => ipcRenderer.invoke("core:agent:profile:get", payload),
  setAgentProfile: (payload) => ipcRenderer.invoke("core:agent:profile:set", payload),
  cancelAgentRead: (payload) => ipcRenderer.invoke("core:agent:read:cancel", payload),
  getAgentFile: (payload) => ipcRenderer.invoke("core:agentf:get", payload),
  setAgentFile: (payload) => ipcRenderer.invoke("core:agentf:set", payload),
  setExecutorConfig: (payload) => ipcRenderer.invoke("core:executor:setConfig", payload),
  execCommand: (payload) => ipcRenderer.invoke("core:executor:execCommand", payload),
  listFiles: (payload) => ipcRenderer.invoke("core:executor:listFiles", payload),
  readFile: (payload) => ipcRenderer.invoke("core:executor:readFile", payload),
  detectRunSummary: (payload) => ipcRenderer.invoke("core:executor:detectRunSummary", payload),
  getAppVersion: () => ipcRenderer.invoke("app:getVersion"),
  getBundledManifest: () => ipcRenderer.invoke("app:getBundledManifest"),
  openExternal: (url) => ipcRenderer.invoke("app:openExternal", url),
  openLocalPath: (payload) => ipcRenderer.invoke("app:openLocalPath", payload),
  chooseDirectoryForFilesystemAccess: () => ipcRenderer.invoke("app:chooseDirectoryForFilesystemAccess"),
  /** macOS：对常用用户路径做 stat/opendir，触发系统文件访问类提示（与选文件夹书签不同） */
  warmMacosFilesystemPrivacyProbes: () => ipcRenderer.invoke("app:warmMacosFilesystemPrivacyProbes"),
  /** macOS：由 Core（Python）进程对相同思路的路径再试探一遍（与主进程分列 TCC） */
  warmMacosFilesystemPrivacyProbeViaCore: () => ipcRenderer.invoke("core:system:macosFilesystemPrivacyProbe"),
  /** macOS Computer Use 系统权限（辅助功能 / 屏幕录制）：只读状态、用户触发系统设置引导与拖拽浮窗 */
  computerUsePermissions: {
    getStatus: () => ipcRenderer.invoke("computer-use-permissions:get-status"),
    startWatch: () => ipcRenderer.invoke("computer-use-permissions:start-watch"),
    stopWatch: () => ipcRenderer.invoke("computer-use-permissions:stop-watch"),
    authorize: (permission) => ipcRenderer.invoke("computer-use-permissions:authorize", { permission }),
    openHelper: (permission) => ipcRenderer.invoke("computer-use-permissions:open-helper", { permission }),
    closeHelper: () => ipcRenderer.invoke("computer-use-permissions:close-helper"),
    revealBundle: () => ipcRenderer.invoke("computer-use-permissions:reveal-bundle"),
    onStatusChanged: (cb) => {
      if (typeof cb !== "function") return () => {};
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("computer-use-permissions:status-changed", handler);
      return () => ipcRenderer.removeListener("computer-use-permissions:status-changed", handler);
    },
  },
  /** 跨平台桌面控制（Computer Use：macOS / Windows）：用户显式总开关、只读状态与紧急停止 */
  computerUse: {
    getState: () => ipcRenderer.invoke("computer-use:get-state"),
    setEnabled: (enabled) => ipcRenderer.invoke("computer-use:set-enabled", { enabled: Boolean(enabled) }),
    emergencyStop: () => ipcRenderer.invoke("computer-use:emergency-stop"),
    onStateChanged: (cb) => {
      if (typeof cb !== "function") return () => {};
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("computer-use:state-changed", handler);
      return () => ipcRenderer.removeListener("computer-use:state-changed", handler);
    },
    onActivity: (cb) => {
      if (typeof cb !== "function") return () => {};
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("computer-use:activity", handler);
      return () => ipcRenderer.removeListener("computer-use:activity", handler);
    },
  },
  getUpdateState: () => ipcRenderer.invoke("app:getUpdateState"),
  reportServerRelease: (payload) => ipcRenderer.invoke("app:reportServerRelease", payload),
  checkForUpdates: () => ipcRenderer.invoke("app:checkForUpdates"),
  quitAndInstall: () => ipcRenderer.invoke("app:quitAndInstall"),
  /** 关闭并重新打开应用（退出后自动起新实例）。启动参数类设置改完要靠它生效。 */
  relaunchApp: () => ipcRenderer.invoke("app:relaunch"),
  getVersionHistory: () => ipcRenderer.invoke("app:getVersionHistory"),
  downloadVersion: (payload) => ipcRenderer.invoke("app:downloadVersion", payload),
  /**
   * 对话内文件下载：原生保存对话框 + 主进程流式下载，进度经 onProgress 广播。
   * 下载不绑定窗口生命周期（主窗关了仍继续）。见 main/downloadManager.js。
   */
  fileDownload: {
    start: (payload) => ipcRenderer.invoke("file-download:start", payload),
    getState: (payload) => ipcRenderer.invoke("file-download:get-state", payload),
    showInFolder: (payload) => ipcRenderer.invoke("file-download:show-in-folder", payload),
    cancel: (payload) => ipcRenderer.invoke("file-download:cancel", payload),
    onProgress: (cb) => {
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("file-download:progress", handler);
      return () => ipcRenderer.removeListener("file-download:progress", handler);
    },
  },
  /** 主进程接住的「渲染层要开外链」（window.open / <a target="_blank"> / 顶层导航出应用）：
   *  { url, disposition }。由当前活跃对话在它的内建浏览器里开；没人接就退回系统浏览器（见 src/lib/externalUrlRouter.js）。 */
  onOpenUrlRequest: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:open-url", handler);
    return () => ipcRenderer.removeListener("app:open-url", handler);
  },
  takePendingMacosOpenUrls: () => ipcRenderer.invoke("app:macosBrowserOpenUrl:takePending"),
  onMacosOpenUrl: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:macos-browser-open-url", handler);
    return () => ipcRenderer.removeListener("app:macos-browser-open-url", handler);
  },
  onVersionDownloadProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:version-download-progress", handler);
    return () => ipcRenderer.removeListener("app:version-download-progress", handler);
  },
  onUpdateState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:update-state", handler);
    return () => ipcRenderer.removeListener("app:update-state", handler);
  },
  onUpdateAvailable: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:update-available", handler);
    return () => ipcRenderer.removeListener("app:update-available", handler);
  },
  onUpdateNotAvailable: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("app:update-not-available", handler);
    return () => ipcRenderer.removeListener("app:update-not-available", handler);
  },
  onUpdateDownloadProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:update-download-progress", handler);
    return () => ipcRenderer.removeListener("app:update-download-progress", handler);
  },
  onUpdateDownloaded: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("app:update-downloaded", handler);
    return () => ipcRenderer.removeListener("app:update-downloaded", handler);
  },
  onUpdateError: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:update-error", handler);
    return () => ipcRenderer.removeListener("app:update-error", handler);
  },
  /** 全局「新开对话」快捷键配置（主键可改，另见 getQuickOpenGlobalShortcut 返回的 secondaryAccelerator） */
  getQuickOpenGlobalShortcut: () => ipcRenderer.invoke("core:settings:getQuickOpenGlobalShortcut"),
  setQuickOpenGlobalShortcut: (payload) => ipcRenderer.invoke("core:settings:setQuickOpenGlobalShortcut", payload),
  /** 全局快捷键触发：主窗口欢迎页（居中输入）；主进程在桌宠场景下可能先只开桌宠输入框（由主进程发送） */
  onQuickOpenNewChat: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("app:quick-open-new-chat", handler);
    return () => ipcRenderer.removeListener("app:quick-open-new-chat", handler);
  },
  /**
   * Windows：主进程在首窗 show 后发 app:replay-welcome-entrance；可能早于 React 注册，preload 缓冲 pending。
   */
  onReplayWelcomeEntrance: (cb) => {
    const fn = () => cb();
    replayWelcomeEntranceListeners.add(fn);
    if (replayWelcomeEntrancePending) {
      replayWelcomeEntrancePending = false;
      queueMicrotask(fn);
    }
    return () => replayWelcomeEntranceListeners.delete(fn);
  },
  /** Windows frameless：主窗口标题栏按钮（最小化 / 最大化 / 关闭） */
  windowMinimize: () => ipcRenderer.invoke("app:window:minimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("app:window:toggleMaximize"),
  windowClose: () => ipcRenderer.invoke("app:window:close"),
  windowGetMaximized: () => ipcRenderer.invoke("app:window:getMaximized"),
  /** composer 性能诊断用：GPU 硬件加速特性状态 + 窗口缩放/最大化/全屏（见 lib/composerPerfDebug.js） */
  getMachineDiagSnapshot: () => ipcRenderer.invoke("app:diag:machineSnapshot"),
  /** composer 性能诊断：渲染/GPU/主进程 CPU%、内存，轻量轮询用 */
  getAppMetrics: () => ipcRenderer.invoke("app:diag:appMetrics"),
  /** composer 性能诊断的 GPU A/B 对比开关：只读当前是否处于"已禁用硬件加速"状态 */
  getGpuAccelOverride: () => ipcRenderer.invoke("app:diag:getGpuAccelOverride"),
  /** 持久化 GPU A/B 开关并立刻重启生效（对比"关掉硬件加速还卡不卡"） */
  setGpuAccelOverrideAndRelaunch: (disabled) =>
    ipcRenderer.invoke("app:diag:setGpuAccelOverrideAndRelaunch", { disabled: Boolean(disabled) }),
  /** CoWriter：主窗口小于预设时放大（退出 CoWriter 不缩小） */
  ensureCowriterLayoutSize: () => ipcRenderer.invoke("app:window:ensureCowriterLayoutSize"),
  onWindowMaximizedState: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:window-maximized-state", handler);
    return () => ipcRenderer.removeListener("app:window-maximized-state", handler);
  },
  /**
   * 系统休眠唤醒 / 锁屏解锁（主进程 powerMonitor 转发）。此刻各条长连可能已是半开死连接，
   * renderer 据此重建（见 src/lib/appForeground.js）——合盖唤醒时窗口常没失焦过，
   * focus/visibilitychange 都不会触发，只有这条信号靠得住。
   */
  onSystemResume: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:system-resume", handler);
    return () => ipcRenderer.removeListener("app:system-resume", handler);
  },
  /** 主窗口打开后切换到指定主标签 / 设置子分区（由主进程发送） */
  onMainNavigate: (cb) => {
    const fn = (payload) => cb(payload);
    mainNavigateListeners.add(fn);
    if (mainNavigatePending != null) {
      const p = mainNavigatePending;
      mainNavigatePending = null;
      queueMicrotask(() => fn(p));
    }
    return () => mainNavigateListeners.delete(fn);
  },
  /** 桌宠：仅主进程 + 本地设置，不经 Runtime Core HTTP */
  deskPet: {
    getSettings: () => ipcRenderer.invoke("app:deskPet:getSettings"),
    setFloatBallSize: (payload) => ipcRenderer.invoke("app:deskPet:setFloatBallSize", payload),
    setStyle: (payload) => ipcRenderer.invoke("app:deskPet:setStyle", payload),
    moveBy: (payload) => ipcRenderer.invoke("app:deskPet:moveBy", payload),
    toggleQuickChat: () => ipcRenderer.invoke("app:deskPet:toggleQuickChat"),
    setQuickChatExpandExtra: (payload) =>
      ipcRenderer.invoke("app:deskPet:setQuickChatExpandExtra", payload),
    syncQuickChatLayout: () => ipcRenderer.invoke("app:deskPet:syncQuickChatLayout"),
    onQuickChatLayout: (cb) => {
      const handler = (_e, layout) => cb(layout);
      ipcRenderer.on("app:deskPet:quick-chat-layout", handler);
      return () => ipcRenderer.removeListener("app:deskPet:quick-chat-layout", handler);
    },
    /** 主进程原地调整球窗尺寸后通知球窗渲染层（避免整窗销毁重建） */
    onBallSizeApplied: (cb) => {
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("app:deskPet:ball-size-applied", handler);
      return () => ipcRenderer.removeListener("app:deskPet:ball-size-applied", handler);
    },
    /** 主进程每次 show 快捷对话窗时发送（hide 不销毁 WebContents，需据此重置面板状态） */
    onQuickChatShown: (cb) => {
      const handler = () => cb();
      ipcRenderer.on("app:deskPet:quick-chat-shown", handler);
      return () => ipcRenderer.removeListener("app:deskPet:quick-chat-shown", handler);
    },
    openMain: (payload) => ipcRenderer.invoke("app:deskPet:openMain", payload && typeof payload === "object" ? payload : {}),
    getState: () => ipcRenderer.invoke("app:deskPet:getState"),
    setEnabled: (payload) => ipcRenderer.invoke("app:deskPet:setEnabled", payload),
    reload: () => ipcRenderer.invoke("app:deskPet:reload"),
  },
});

// ── window.cobrowserChrome：内建浏览器「chrome view」自有 UI 的桥 ───────────────
// 只给加载在 #/cobrowser-chrome 路由里的那个独立 WebContentsView 用（主窗口不消费）。
// 主进程 → chrome：present（该渲染什么：menu/settings + zoom + groupKey）、zoom（读数变更）；
// chrome → 主进程：setMode（菜单→设置，把 view 放大到整块视口）、
// setDevtoolsDock（标准 Electron DevTools 的应用侧停靠外壳）、dismiss（收起 view）。
// 缩放/设置数据仍复用 window.flopsCore 现有 API，不在这里重复。
// Only the local main-frame shell is accepted by the private controller. This
// capability has no browser:command, HTTP bridge or cross-device relay counterpart.
contextBridge.exposeInMainWorld('cobrowserPrivate', {
  command: payload => ipcRenderer.invoke('cobrowserPrivate:embedded', payload),
  onState: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('cobrowserPrivate:state', listener);
    return () => ipcRenderer.removeListener('cobrowserPrivate:state', listener);
  },
});
contextBridge.exposeInMainWorld("cobrowserChrome", {
  permissions: request => ipcRenderer.invoke('cobrowserChrome:permissions', request),
  data: request => ipcRenderer.invoke('cobrowserChrome:data', request),
  history: request => ipcRenderer.invoke('cobrowserChrome:history', request),
  openTab: payload => ipcRenderer.invoke('cobrowserChrome:openTab', payload),
  onPresent: (cb) => {
    const listener = (_e, data) => {
      try {
        cb(data);
      } catch (_err) {}
    };
    ipcRenderer.on("cobrowserChrome:present", listener);
    return () => ipcRenderer.removeListener("cobrowserChrome:present", listener);
  },
  onZoom: (cb) => {
    const listener = (_e, data) => {
      try {
        cb(data);
      } catch (_err) {}
    };
    ipcRenderer.on("cobrowserChrome:zoom", listener);
    return () => ipcRenderer.removeListener("cobrowserChrome:zoom", listener);
  },
  /** page：settings 模式打开时先落在哪一页（"proxy" | "security"）。 */
  setMode: (mode, page) => ipcRenderer.invoke("cobrowserChrome:setMode", { mode, page }),
  openPrivate: () => ipcRenderer.invoke('cobrowserChrome:private'),
  openPortForward: () => ipcRenderer.invoke('cobrowserChrome:openPortForward'),
  ready: () => ipcRenderer.invoke("cobrowserChrome:ready"),
  /** 代理下拉里切模式：direct | proxy | auto（当前状态随 present 一起下发）。 */
  setProxyMode: (mode) => ipcRenderer.invoke("cobrowserChrome:setProxyMode", { mode }),
  setManualProxySource: (sourceId) => ipcRenderer.invoke("cobrowserChrome:setManualProxySource", { sourceId }),
  addProxyConditions: payload => ipcRenderer.invoke('cobrowserChrome:addProxyConditions', payload),
  setDevtoolsDock: (dock) => ipcRenderer.invoke("cobrowserChrome:setDevtoolsDock", { dock }),
  dismiss: () => ipcRenderer.invoke("cobrowserChrome:dismiss"),
});

// Device-local CoBrowser management tabs bridge (trusted main-window shell only).
// Never exposes credentials to the main renderer; password management renders in its
// own isolated WebContentsView via cobrowserPasswordUiPreload.js.
contextBridge.exposeInMainWorld("cobrowserManagement", {
  history: request => ipcRenderer.invoke('cobrowserChrome:history', request),
  data: request => ipcRenderer.invoke('cobrowserChrome:data', request),
  permissions: request => ipcRenderer.invoke('cobrowserChrome:permissions', request),
  passwordSurface: payload => ipcRenderer.invoke('cobrowserManagement:passwordSurface', payload),
  onOpenTab: (cb) => {
    const listener = (_e, data) => {
      try { cb(data); } catch (_err) {}
    };
    ipcRenderer.on("cobrowserManagement:open", listener);
    return () => ipcRenderer.removeListener("cobrowserManagement:open", listener);
  },
});

// ── window.cobrowserProxy：内建浏览器的代理（以账号方案为唯一来源 + 独立运行模式）──────
// 代理是 session 级的，作用于整条 persist:flopsbrowser 分区（= 本机所有 cobrowser 页面）。
// 模型与 PAC 编译都在主进程 main/cobrowserProxy.js，这里只是转发。
contextBridge.exposeInMainWorld("cobrowserProxy", {
  getState: () => ipcRenderer.invoke("cobrowserProxy:getState"),
  /** 切模式：direct | proxy | auto（仅当前设备运行选择，不写入方案）。 */
  setMode: (mode) => ipcRenderer.invoke("cobrowserProxy:setMode", { mode }),
  /** 选择手动代理模式要走的命名来源 ID（从当前激活方案选择，不写入方案）。 */
  setManualSource: (sourceId) => ipcRenderer.invoke("cobrowserProxy:setManualSource", { sourceId }),
  /** 保存运行选择：{ mode, manualSourceId }。 */
  save: (config) => ipcRenderer.invoke("cobrowserProxy:save", config || {}),
  /** 功能区那颗按钮显不显示（只管显示，不影响代理本身）。 */
  setButtonEnabled: (enabled) => ipcRenderer.invoke("cobrowserProxy:setButtonEnabled", { enabled }),
  /** 代理状态变化广播（切模式 / 改配置 / 开关按钮）—— 地址栏那颗按钮据此更新。 */
  onState: (cb) => {
    const listener = (_e, data) => {
      try {
        cb(data);
      } catch (_err) {}
    };
    ipcRenderer.on("cobrowserProxy:state", listener);
    return () => ipcRenderer.removeListener("cobrowserProxy:state", listener);
  },
  /** 这条 URL 现在会走哪儿（用来验路由结果）。 */
  resolve: (url) => ipcRenderer.invoke("cobrowserProxy:resolve", { url }),
  /** 当前生效的 PAC 源码（auto 模式的编译结果，设置页可预览）。 */
  currentPac: () => ipcRenderer.invoke("cobrowserProxy:currentPac"),
  /** 注入/清除服务端方案鉴权（仅主窗口渲染层在登录/登出/切号时调用）。 */
  setAuth: (payload) => ipcRenderer.invoke("cobrowserProxy:setAuth", payload || {}),
  sync: (payload) => ipcRenderer.invoke("cobrowserProxy:sync", payload || {}),
  createPreference: (payload) => ipcRenderer.invoke("cobrowserProxy:createPreference", payload || {}),
  updatePreference: (id, data) => ipcRenderer.invoke("cobrowserProxy:updatePreference", { id, data }),
  deletePreference: (id) => ipcRenderer.invoke("cobrowserProxy:deletePreference", { id }),
  listTokens: (id) => ipcRenderer.invoke("cobrowserProxy:listTokens", { id }),
  createToken: (id, label) => ipcRenderer.invoke("cobrowserProxy:createToken", { id, label }),
  revokeToken: (id, tokenId) => ipcRenderer.invoke("cobrowserProxy:revokeToken", { id, tokenId }),
  previewShare: (payload) => ipcRenderer.invoke("cobrowserProxy:previewShare", payload || {}),
  activatePreference: (payload) => ipcRenderer.invoke("cobrowserProxy:activatePreference", payload || {}),
  approveActiveAddresses: (payload) => ipcRenderer.invoke("cobrowserProxy:approveActiveAddresses", payload || {}),
  deactivatePreference: () => ipcRenderer.invoke("cobrowserProxy:deactivatePreference"),
});

// ── window.cobrowserDevice：设备模拟工具条的桥 ─────────────────────────────────// ── window.cobrowserDevice：设备模拟工具条的桥 ─────────────────────────────────
// 只给加载在 #/cobrowser-device 路由里的那条原生 view 用（见 main/browserView.js 的 deviceBarView）。
// 主进程 → 栏：present（当前设备、缩放、预设表 —— 真源在主进程，渲染层不另写一份）。
// 栏 → 主进程：set（换预设 / 自定义宽高）、setZoom（"fit" 或倍率）、setSkin（外壳皮肤）、
// rotate（宽高互换）、close（退出模拟）。
contextBridge.exposeInMainWorld("cobrowserDevice", {
  onPresent: (cb) => {
    const listener = (_e, data) => {
      try {
        cb(data);
      } catch (_err) {}
    };
    ipcRenderer.on("cobrowserDevice:present", listener);
    return () => ipcRenderer.removeListener("cobrowserDevice:present", listener);
  },
  set: (spec) => ipcRenderer.invoke("cobrowserDevice:set", spec || {}),
  setZoom: (zoom) => ipcRenderer.invoke("cobrowserDevice:setZoom", { zoom }),
  setSkin: (skin) => ipcRenderer.invoke("cobrowserDevice:setSkin", { skin }),
  rotate: () => ipcRenderer.invoke("cobrowserDevice:rotate"),
  close: () => ipcRenderer.invoke("cobrowserDevice:close"),
});

// ── window.cobrowserSplitter：网页 ↔ devtools 中缝拖拽条的桥 ────────────────────
// 只给 bridge/cobrowser-splitter.html 那条窄原生 view 用。坐标一律是屏幕坐标
// （拖拽期间那条 view 会被主进程临时放大成沿缝的一条带，页面内坐标系不可靠）。
contextBridge.exposeInMainWorld("cobrowserSplitter", {
  begin: (p) => ipcRenderer.send("cobrowserSplitter:begin", p),
  move: (p) => ipcRenderer.send("cobrowserSplitter:move", p),
  end: (p) => ipcRenderer.send("cobrowserSplitter:end", p),
  /** 拖拽期间主进程逐帧下发「那条线该画在这条放大带的第几个像素」（带内偏移，px）。
   *  放大之后页面自己算不出真实中缝在哪 —— 几何只有主进程知道。 */
  onLine: (cb) => ipcRenderer.on("cobrowserSplitter:line", (_e, px) => cb(px)),
});

// ── window.localSettings：本地偏好统一门面 ─────────────────────────────
// 同步语义（对齐 localStorage）：启动时 sendSync 一次性水合整份偏好到内存镜像，
// get() 同步读镜像，set()/remove() 同步改镜像 + debounce 批量异步落盘，
// 主进程写入后广播其它窗口令各自镜像同步。点分命名空间键（layout.* / view.* ...）。
(() => {
  let mirror = {};
  const changeListeners = new Set();
  const notifyChanged = (patch) => {
    for (const listener of [...changeListeners]) {
      try {
        listener(patch);
      } catch (_e) {
        // One renderer subscriber must not prevent the remaining subscribers from updating.
      }
    }
  };
  try {
    const snap = ipcRenderer.sendSync("localSettings:hydrate");
    if (snap && typeof snap === "object" && !Array.isArray(snap)) mirror = snap;
  } catch (_e) {
    mirror = {};
  }

  // 待落盘的增量补丁（key -> value，value=null 表示删除），debounce 合并后一次性发送。
  let pendingPatch = null;
  let flushTimer = null;
  const FLUSH_DELAY_MS = 150;
  const flush = () => {
    flushTimer = null;
    if (!pendingPatch) return;
    const patch = pendingPatch;
    pendingPatch = null;
    try {
      ipcRenderer.send("localSettings:set", patch);
    } catch (_e) {
      // ignore：本次会话仍有内存镜像兜底
    }
  };
  const schedule = (key, value) => {
    if (!pendingPatch) pendingPatch = {};
    pendingPatch[key] = value === undefined ? null : value;
    if (flushTimer == null) flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
  };

  // 主进程广播：其它窗口写入/清除后同步本窗口镜像。
  ipcRenderer.on("localSettings:changed", (_e, patch) => {
    if (!patch || typeof patch !== "object") return;
    if (patch.__cleared) {
      try {
        const snap = ipcRenderer.sendSync("localSettings:hydrate");
        mirror = snap && typeof snap === "object" && !Array.isArray(snap) ? snap : {};
      } catch (_err) {
        /* ignore */
      }
      notifyChanged({ __cleared: true });
      return;
    }
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined) delete mirror[k];
      else mirror[k] = v;
    }
    notifyChanged(patch);
  });

  const isKey = (k) => typeof k === "string" && k.length > 0;

  contextBridge.exposeInMainWorld("localSettings", {
    /** Send pending preferences before an immediate renderer reload. */
    flush: () => {
      if (flushTimer != null) clearTimeout(flushTimer);
      flush();
    },
    /** 同步读；不存在返回 fallback（默认 undefined）。 */
    get: (key, fallback = undefined) => {
      if (!isKey(key)) return fallback;
      const v = mirror[key];
      return v === undefined ? fallback : v;
    },
    /** 同步写镜像 + 异步落盘。 */
    set: (key, value) => {
      if (!isKey(key)) return;
      if (value === undefined || value === null) {
        delete mirror[key];
        schedule(key, null);
        notifyChanged({ [key]: null });
      } else {
        mirror[key] = value;
        schedule(key, value);
        notifyChanged({ [key]: value });
      }
    },
    /** 删除单键。 */
    remove: (key) => {
      if (!isKey(key)) return;
      delete mirror[key];
      schedule(key, null);
      notifyChanged({ [key]: null });
    },
    /** Subscribe to same-renderer writes and main-process broadcasts. Returns an unsubscribe function. */
    onChanged: (cb) => {
      if (typeof cb !== "function") return () => {};
      changeListeners.add(cb);
      return () => changeListeners.delete(cb);
    },
    /** 全量快照（浅拷贝，避免外部改到镜像）。 */
    getAll: () => ({ ...mirror }),
    /** 按命名空间清除（清空本地偏好按钮），返回 Promise（清完调用方自行 reload）。 */
    clearNamespace: (namespaces) => {
      const nss = Array.isArray(namespaces) ? namespaces : [namespaces];
      // 先本地镜像即时清（避免 reload 前的读残留），再落主进程。
      for (const key of Object.keys(mirror)) {
        if (nss.some((ns) => isKey(ns) && (key === ns || key.startsWith(ns + ".")))) {
          delete mirror[key];
        }
      }
      notifyChanged({ __cleared: true });
      return ipcRenderer.invoke("localSettings:clear", nss);
    },
    /** 水合已在 preload 同步完成；提供 Promise 供极少数需 await 的场景。 */
    whenReady: Promise.resolve(),
  });
})();
