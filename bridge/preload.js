const { contextBridge, ipcRenderer } = require("electron");
const RUNTIME_BASE_URL = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";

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

contextBridge.exposeInMainWorld("flopsCore", {
  runtimeBaseUrl: RUNTIME_BASE_URL,
  platform: process.platform,
  login: (payload) => ipcRenderer.invoke("core:auth:login", payload),
  logout: () => ipcRenderer.invoke("core:auth:logout"),
  session: () => ipcRenderer.invoke("core:auth:session"),
  validate: () => ipcRenderer.invoke("core:auth:validate"),
  runtimeInfo: () => ipcRenderer.invoke("core:runtime:info"),
  runtimeStart: () => ipcRenderer.invoke("core:runtime:start"),
  runtimeRestart: () => ipcRenderer.invoke("core:runtime:restart"),
  runtimeStop: () => ipcRenderer.invoke("core:runtime:stop"),
  startupGet: () => ipcRenderer.invoke("core:startup:get"),
  startupSet: (payload) => ipcRenderer.invoke("core:startup:set", payload),
  getWindowCloseBehavior: () => ipcRenderer.invoke("core:settings:getWindowCloseBehavior"),
  setWindowCloseBehavior: (payload) => ipcRenderer.invoke("core:settings:setWindowCloseBehavior", payload),
  getShowModelPriceInDropdown: () => ipcRenderer.invoke("core:settings:getShowModelPriceInDropdown"),
  setShowModelPriceInDropdown: (payload) => ipcRenderer.invoke("core:settings:setShowModelPriceInDropdown", payload),
  getAppIcon: () => ipcRenderer.invoke("core:settings:getAppIcon"),
  getAppIconOptions: () => ipcRenderer.invoke("core:settings:getAppIconOptions"),
  setAppIcon: (payload) => ipcRenderer.invoke("core:settings:setAppIcon", payload),
  getOpenConversations: () => ipcRenderer.invoke("core:openConversations:get"),
  setOpenConversations: (list) => ipcRenderer.invoke("core:openConversations:set", list),
  listConversations: () => ipcRenderer.invoke("core:chat:listConversations"),
  getConversation: (conversationId) => ipcRenderer.invoke("core:chat:getConversation", conversationId),
  deleteConversation: (conversationId) => ipcRenderer.invoke("core:chat:deleteConversation", conversationId),
  startConversation: (payload) => ipcRenderer.invoke("core:chat:startConversation", payload),
  sendMessage: (payload) => ipcRenderer.invoke("core:chat:send", payload),
  cancelMessage: (payload) => ipcRenderer.invoke("core:chat:cancel", payload),
  submitSafetyDecision: (payload) => ipcRenderer.invoke("core:chat:safetyDecision", payload),
  getModelConfig: () => ipcRenderer.invoke("core:model:getConfig"),
  setModel: (payload) => ipcRenderer.invoke("core:model:set", payload),
  setModelAllowlist: (payload) => ipcRenderer.invoke("core:model:setAllowlist", payload),
  getUsageSummary: (payload) => ipcRenderer.invoke("core:user:usageSummary", payload),
  getLayoutPreferences: () => ipcRenderer.invoke("core:user:layoutPreferencesGet"),
  setLayoutPreferences: (payload) => ipcRenderer.invoke("core:user:layoutPreferencesSet", payload),
  getExecutorConfig: () => ipcRenderer.invoke("core:executor:getConfig"),
  getAgentIds: () => ipcRenderer.invoke("core:agentf:agentIds"),
  getAgentProfile: (payload) => ipcRenderer.invoke("core:agent:profile:get", payload),
  setAgentProfile: (payload) => ipcRenderer.invoke("core:agent:profile:set", payload),
  getAgentFile: (payload) => ipcRenderer.invoke("core:agentf:get", payload),
  setAgentFile: (payload) => ipcRenderer.invoke("core:agentf:set", payload),
  setExecutorConfig: (payload) => ipcRenderer.invoke("core:executor:setConfig", payload),
  execCommand: (payload) => ipcRenderer.invoke("core:executor:execCommand", payload),
  listFiles: (payload) => ipcRenderer.invoke("core:executor:listFiles", payload),
  readFile: (payload) => ipcRenderer.invoke("core:executor:readFile", payload),
  detectRunSummary: (payload) => ipcRenderer.invoke("core:executor:detectRunSummary", payload),
  getAppVersion: () => ipcRenderer.invoke("app:getVersion"),
  openExternal: (url) => ipcRenderer.invoke("app:openExternal", url),
  checkForUpdates: () => ipcRenderer.invoke("app:checkForUpdates"),
  quitAndInstall: () => ipcRenderer.invoke("app:quitAndInstall"),
  getVersionHistory: () => ipcRenderer.invoke("app:getVersionHistory"),
  downloadVersion: (payload) => ipcRenderer.invoke("app:downloadVersion", payload),
  onVersionDownloadProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:version-download-progress", handler);
    return () => ipcRenderer.removeListener("app:version-download-progress", handler);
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
  /** 全局快捷键（Shift+Space 或 Ctrl+Shift+G）：聚焦窗口并回到欢迎页（居中输入，不预建对话）（由主进程发送） */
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
    openMain: () => ipcRenderer.invoke("app:deskPet:openMain"),
    getState: () => ipcRenderer.invoke("app:deskPet:getState"),
    setEnabled: (payload) => ipcRenderer.invoke("app:deskPet:setEnabled", payload),
    reload: () => ipcRenderer.invoke("app:deskPet:reload"),
  },
});

