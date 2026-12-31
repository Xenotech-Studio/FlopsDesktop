/**
 * 渲染端本地偏好门面的薄封装。
 *
 * 生产（Electron）走 `window.localSettings`（preload 注入：同步内存镜像 + 异步落盘 local-settings.json）；
 * 非 Electron / 测试环境无该对象时，退回 `window.localStorage`，键名照旧点分命名空间字符串，
 * 保证独立运行/单测不炸。值透明存取：Electron 侧存原生 JSON，fallback 侧存字符串——
 * 调用方本就自己 parseInt/Number/JSON.parse，双端都能吃。
 *
 * 仅供 FlopsDesktop 自有渲染代码使用；共享子模块（flowtask-core / flowdoc-editor-core /
 * flops-chat-ui）不得直接引用（Web 无此对象），须走各自的 PreferenceStore 注入。
 */

const hasFacade = () => typeof window !== "undefined" && !!window.localSettings;

export function lsGet(key, fallback = undefined) {
  try {
    if (hasFacade()) {
      const v = window.localSettings.get(key, undefined);
      return v === undefined ? fallback : v;
    }
    const raw = window?.localStorage?.getItem(key);
    return raw === null || raw === undefined ? fallback : raw;
  } catch (_e) {
    return fallback;
  }
}

export function lsSet(key, value) {
  try {
    if (value === undefined || value === null) return lsRemove(key);
    if (hasFacade()) {
      window.localSettings.set(key, value);
      return;
    }
    window?.localStorage?.setItem(key, typeof value === "string" ? value : String(value));
  } catch (_e) {
    /* ignore */
  }
}

export function lsRemove(key) {
  try {
    if (hasFacade()) {
      window.localSettings.remove(key);
      return;
    }
    window?.localStorage?.removeItem(key);
  } catch (_e) {
    /* ignore */
  }
}

/**
 * Subscribe to Electron local-setting mirror changes (same renderer and other windows).
 * The callback receives a shallow patch; `__cleared` means callers should re-read their keys.
 */
export function lsSubscribe(onChanged) {
  try {
    if (hasFacade() && typeof window.localSettings.onChanged === "function") {
      return window.localSettings.onChanged(onChanged);
    }
  } catch (_e) {
    /* ignore */
  }
  return () => {};
}

/** 存/取 JSON 对象：Electron 侧原生对象直存；fallback 侧 stringify。读时容错解析。 */
export function lsGetJSON(key, fallback = null) {
  const v = lsGet(key, undefined);
  if (v === undefined) return fallback;
  if (typeof v === "object") return v; // facade 原生对象
  try {
    return JSON.parse(v);
  } catch (_e) {
    return fallback;
  }
}

export function lsSetJSON(key, obj) {
  if (hasFacade()) {
    lsSet(key, obj);
  } else {
    try {
      window?.localStorage?.setItem(key, JSON.stringify(obj));
    } catch (_e) {
      /* ignore */
    }
  }
}

/**
 * 本地偏好命名空间键。集中定义，避免散落魔法字符串。
 * 迁移前的旧 localStorage 键 → 新点分命名空间键。
 */
export const LS_KEYS = {
  // uiState.*
  projectSubtab: "uiState.projectSubtab",
  /** 项目工作区右侧对话卡是否展开（ProjectChatDock） */
  projectChatDockOpen: "uiState.projectChatDockOpen",
  /** Docs 工作区右侧对话卡是否展开（与项目页那份独立） */
  docsChatDockOpen: "uiState.docsChatDockOpen",
  /** Docs 工作区已打开的文档 tab（{docIds, activeDocId}）——本页无会话可挂，只记本机 */
  docsWorkspaceOpenDocs: "uiState.docsWorkspaceOpenDocs",
  /**
   * Docs 工作区对话卡里已打开的对话（{convs:[{id,title}], activeId}，数组顺序即 tab 顺序）。
   * 主页 tab 行走 coreApi.setOpenConversations（主进程 userData 里的**单一**槽位，专属那一行），
   * 对话卡不能共用那个槽位，故与本页其它状态（打开的文档、卡宽）一致记在本机偏好里。
   */
  docsChatDockOpenConvs: "uiState.docsChatDockOpenConvs",
  /**
   * 项目页对话卡「已打开对话」的键**前缀**，后面接 project id（每个项目各记各的，互不覆盖）。
   * 值的形状与 docsChatDockOpenConvs 完全一致。用「前缀 + id」而非「一个键装一张 map」：
   * 卡按 key={projectId} 重挂载、同一时刻只有一个项目在写，分键天然无并发读改写；
   * 与 cache.doctree. 那条同款约定。清偏好时按 uiState 前缀整批清掉，不留孤儿。
   */
  projectChatDockOpenConvsPrefix: "uiState.projectChatDockOpenConvs.",
  /**
   * 内建浏览器标签条上次选中的那一格（值 = 全局 windowId），键**前缀**后接对话的 groupKey
   * （每个对话各记各的，互不覆盖；同 projectChatDockOpenConvsPrefix 那条约定）。
   * 为什么记在本机而不是随会话上服务端：这是"这台机器上看到的是哪一格"，与视口、缩放同类，
   * 换台机器本就该各看各的。
   */
  cobrowserActiveTabPrefix: "uiState.cobrowserActiveTab.",
  activeConversation: "uiState.activeConversation",
  dictationMicDeviceId: "uiState.dictationMicDeviceId",
  convSidebarExpandedFolders: "uiState.convSidebarExpandedFolders",
  convSidebarExpandedProjects: "uiState.convSidebarExpandedProjects",
  convSidebarProjectArchivedExpanded: "uiState.convSidebarProjectArchivedExpanded",
  convSidebarGlobalArchivedExpanded: "uiState.convSidebarGlobalArchivedExpanded",
  // app.*（应用级、非"布局"，清空偏好时保留）
  lastLaunchedVersion: "app.lastLaunchedVersion",
  ttsAutoplay: "app.ttsAutoplay",
  /** 本机独立朗读开关（per-device，不随账号跨端同步，清空布局偏好时保留；默认关闭） */
  ttsDeviceEnabled: "app.ttsDeviceEnabled",
  /** 本机端口转发弹窗已置顶设备 ID 列表（按手动顺序，不跨设备同步，清空布局偏好时保留） */
  portForwardPinnedDevices: "app.portForwardPinnedDevices",
  /** 本机 Coding Agent 斜杠直调输入方式（per-device，不跨端同步，默认 builder=上方构建条 / inline=输入框内联补全与胶囊） */
  directSubagentComposerMode: "app.directSubagentComposerMode",
  encryptionReloginDeferUntil: "app.encryptionReloginDeferUntil",
  /** composer 输入延迟 / FPS 诊断采样开关（见 lib/composerPerfDebug.js），默认关闭 */
  composerPerfDebugEnabled: "app.composerPerfDebugEnabled",
  trackpadTabSwipeV1: "app.trackpadTabSwipeV1",
  // layout.*（布局/尺寸，清空偏好会重置）
  cowriterDocPaneWidth: "layout.cowriter.docPaneWidth",
  cowriterFlowbasePaneWidth: "layout.cowriter.flowbasePaneWidth",
  /** extra wide 桶（内建浏览器独占）的分栏宽，与 flowbase 宽版分开记忆 */
  cowriterXwidePaneWidth: "layout.cowriter.xwidePaneWidth",
  cowriterChatContentMaxWidth: "layout.cowriter.chatContentMaxWidth",
  cowriterExternalTreeWidth: "layout.cowriter.externalTreeWidth",
  cocoderTermPanelHeight: "layout.cocoder.termPanelHeight",
  /** Coplanner 任务详情底部卡片高度（流程图卡片下方的第二张卡） */
  coplannerDetailCardHeight: "layout.coplanner.detailCardHeight",
  projectChatDockWidth: "layout.projectChatDockWidth",
  /** Docs 工作区那张对话卡的宽度：与项目页那份分开存，两边各拖各的互不影响 */
  docsChatDockWidth: "layout.docsChatDockWidth",
  docsWorkspaceTreeWidth: "layout.docsWorkspaceTreeWidth",
  conversationLayoutMap: "layout.conversationLayoutMap",
  // editor.*
  cowriterChromeTextPreset: "editor.cowriterChromeTextPreset",
  // cache.*（可重建缓存前缀）
  doctreeCachePrefix: "cache.doctree.",
};

/** 清空本地偏好按钮清除的命名空间（保留 app.* / device.* / 加密密钥）。 */
export const CLEARABLE_NAMESPACES = ["layout", "viewport", "uiState", "view", "editor", "cache"];
