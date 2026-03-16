/**
 * 工具卡片注册表：tool_name -> 自定义卡片组件。
 * 未注册的工具使用 DefaultToolCard 渲染。
 * 新增自定义卡片：在 cards/ 下新建组件，在此处 register 即可。
 */
import {
  CursorAgentCard,
  ToolPackageNav,
  FileEditCard,
  FileWriteCard,
} from "./cards/index.js";

const registry = new Map();

export function registerToolCard(toolName, Component) {
  registry.set(toolName, Component);
}

export function getToolCard(toolName) {
  return registry.get(toolName) ?? null;
}

// 内置自定义卡片
registerToolCard("local_cursor_agent", CursorAgentCard);
registerToolCard("open_tool_packages", ToolPackageNav);
registerToolCard("close_tool_packages", ToolPackageNav);
registerToolCard("local_edit_file", FileEditCard);
registerToolCard("local_write_file", FileWriteCard);
