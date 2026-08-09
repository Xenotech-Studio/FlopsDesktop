import { Code2, FileText, Workflow, Globe } from "lucide-react";

/**
 * 左侧工作区四态：文档(Cowriter) | 项目(Coplanner) | 代码(Cocoder) | 浏览(Cobrowser)。
 * 单一来源，供 SidebarModeSwitcher（宽版分段胶囊）与 LeftPaneModeMenu（窄版图标下拉）共用，
 * 保证图标 / 文案 / 顺序一致。
 */
export const SIDEBAR_MODES = [
  { key: "cowriter", label: "文档", Icon: FileText },
  { key: "coplanner", label: "项目", Icon: Workflow },
  { key: "cocoder", label: "代码", Icon: Code2 },
  { key: "cobrowser", label: "浏览", Icon: Globe },
];

export const SIDEBAR_MODE_MAP = SIDEBAR_MODES.reduce((acc, m) => {
  acc[m.key] = m;
  return acc;
}, {});
