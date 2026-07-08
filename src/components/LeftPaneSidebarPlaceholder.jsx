import React from "react";

/**
 * 左区侧栏占位（Coplanner/Cocoder 尚无目录内容）：复用 Cowriter 文档树侧栏的外壳类名，
 * 以继承 wide-tree 下的透明底 / 无边框 / 头部内边距 / 隐藏关闭钮等样式。
 * 头部放模式切换器（headerSlot），正文暂为「即将推出」占位，待真实内容接入后替换。
 */
const LEFT_PANE_SIDEBAR_LABEL = {
  coplanner: "项目目录",
  cocoder: "代码目录",
};

export default function LeftPaneSidebarPlaceholder({ mode, headerSlot = null }) {
  const label = LEFT_PANE_SIDEBAR_LABEL[mode] || "工作区目录";
  return (
    <div
      className="cowriter-flowdoc-tree-panel cowriter-flowdoc-tree-panel--open"
      role="region"
      aria-label={label}
    >
      <div className="cowriter-flowdoc-tree-panel-header">
        {headerSlot ? (
          <div className="cowriter-flowdoc-tree-panel-header-slot">{headerSlot}</div>
        ) : (
          <span className="cowriter-flowdoc-tree-panel-title">{label}</span>
        )}
      </div>
      <div className="cowriter-flowdoc-tree-panel-body">
        <p className="cowriter-flowdoc-tree-hint">即将推出</p>
      </div>
    </div>
  );
}
