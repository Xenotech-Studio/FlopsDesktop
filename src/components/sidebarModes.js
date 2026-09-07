import { Code2, FileText, Workflow, Globe } from "lucide-react";

import { WORKSPACE_FLAT_MODES } from "../utils/workspaceFlatTabs.js";

/**
 * 左侧工作区四态：文档(Cowriter) | 项目(Coplanner) | 代码(Cocoder) | 浏览(Cobrowser)。
 * 单一来源，供 SidebarModeSwitcher（宽版分段胶囊）与 LeftPaneModeMenu（窄版图标下拉）共用，
 * 保证图标 / 文案 / 顺序一致。
 *
 * **顺序不在这里定**，而是取自 workspaceFlatTabs 的 WORKSPACE_FLAT_MODES —— 胶囊上看到的
 * 左右顺序，必须与 ⌘⌃← / ⌘⌃→ 走的顺序是同一个，否则「按右键却往左跳」。两边各写一份数组
 * 迟早会漂移，所以这里只提供每个模式的图标/文案，排列交给那份常量。
 */
const MODE_CHROME = {
  coplanner: { label: "项目", Icon: Workflow },
  cowriter: { label: "文档", Icon: FileText },
  cocoder: { label: "代码", Icon: Code2 },
  cobrowser: { label: "浏览", Icon: Globe },
};

export const SIDEBAR_MODES = WORKSPACE_FLAT_MODES.map((key) => ({ key, ...MODE_CHROME[key] }));

export const SIDEBAR_MODE_MAP = SIDEBAR_MODES.reduce((acc, m) => {
  acc[m.key] = m;
  return acc;
}, {});
