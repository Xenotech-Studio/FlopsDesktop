"use strict";

/**
 * 主进程清除「界面布局」本地缓存时删除的 localStorage 键。
 * 须与渲染层 `src/lib/cowriterLayoutStorage.js` 中 `CHAT_LAYOUT_STORAGE_KEY`、
 * `COWRITER_DOC_PANE_WIDTH_STORAGE_KEY` 等保持一致。
 */
const UI_LAYOUT_LOCAL_STORAGE_KEYS = [
  "flops-desktop-conversation-layout-v1",
  "flopsCowriterDocPaneWidth",
  "flopsCowriterChatContentMaxWidthPx",
];

module.exports = { UI_LAYOUT_LOCAL_STORAGE_KEYS };
