import { Code2, FileText, Workflow } from "lucide-react";

/**
 * 左侧工作区三态：文档(Cowriter) | 项目(Coplanner) | 代码(Cocoder)。
 * 单一来源，供 SidebarModeSwitcher（宽版分段胶囊）与 LeftPaneModeMenu（窄版图标下拉）共用，
 * 保证图标 / 文案 / 顺序一致。
 */
export const SIDEBAR_MODES = [
  { key: "cowriter", label: "文档", Icon: FileText },
  { key: "coplanner", label: "项目", Icon: Workflow },
  { key: "cocoder", label: "代码", Icon: Code2 },
];

export const SIDEBAR_MODE_MAP = SIDEBAR_MODES.reduce((acc, m) => {
  acc[m.key] = m;
  return acc;
}, {});
