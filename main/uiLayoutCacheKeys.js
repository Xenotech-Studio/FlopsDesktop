"use strict";

/**
 * 「界面布局 / 本地偏好」清除时涉及的命名空间。
 *
 * 历史：曾是渲染层散落 localStorage 键的清单（settings/pane 宽等）。现全部本地偏好已收敛到
 * `window.localSettings`（落盘 userData/local-settings.json，点分命名空间），清除按命名空间进行，
 * 不再枚举具体键。见 `main/settings.js` 的 clearLocalSettingsNamespaces 与
 * 渲染层 `src/lib/localSettings.js` 的 CLEARABLE_NAMESPACES。
 *
 * viewport 目前仍单独落 viewport-states.json（flowtask-core ViewportStore 注入），清除 'viewport'
 * 命名空间时由 ipcHandlers 一并清该文件。
 */
const CLEARABLE_LOCAL_SETTINGS_NAMESPACES = [
  "layout", // cowriter 各分栏宽、会话布局图
  "viewport", // flowchart 平移/缩放（另落 viewport-states.json）
  "uiState", // 项目子 tab、上次活跃对话、麦克风选择
  "view", // paper/flowbase 视图模式（子模块注入键）
  "editor", // 编辑器字号预设
  "cache", // 可重建缓存（文档树等）
];

module.exports = { CLEARABLE_LOCAL_SETTINGS_NAMESPACES };
