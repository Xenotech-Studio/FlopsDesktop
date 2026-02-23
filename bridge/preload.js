const { contextBridge, ipcRenderer } = require("electron");
const RUNTIME_BASE_URL = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";

contextBridge.exposeInMainWorld("flopsCore", {
  runtimeBaseUrl: RUNTIME_BASE_URL,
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
  listConversations: () => ipcRenderer.invoke("core:chat:listConversations"),
  startConversation: () => ipcRenderer.invoke("core:chat:startConversation"),
  sendMessage: (payload) => ipcRenderer.invoke("core:chat:send", payload),
  cancelMessage: (payload) => ipcRenderer.invoke("core:chat:cancel", payload),
  submitSafetyDecision: (payload) => ipcRenderer.invoke("core:chat:safetyDecision", payload),
  getModelConfig: () => ipcRenderer.invoke("core:model:getConfig"),
  setModel: (payload) => ipcRenderer.invoke("core:model:set", payload),
  getExecutorConfig: () => ipcRenderer.invoke("core:executor:getConfig"),
  setExecutorConfig: (payload) => ipcRenderer.invoke("core:executor:setConfig", payload),
  execCommand: (payload) => ipcRenderer.invoke("core:executor:execCommand", payload),
  listFiles: (payload) => ipcRenderer.invoke("core:executor:listFiles", payload),
  readFile: (payload) => ipcRenderer.invoke("core:executor:readFile", payload),
  detectRunSummary: (payload) => ipcRenderer.invoke("core:executor:detectRunSummary", payload),
});

