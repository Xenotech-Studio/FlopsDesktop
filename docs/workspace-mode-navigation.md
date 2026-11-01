# 协作工作区上下箭头导航

- macOS：Command + Ctrl + ↑ / ↓；Windows、Linux：Ctrl + Alt + ↑ / ↓。沿用左右箭头和数字导航的修饰键判据、捕获监听和落点分发。
- 顺序取自 `WORKSPACE_FLAT_MODES`：coplanner、cowriter、cocoder、cobrowser。上下切换模式；左右继续沿原有扁平标签列表导航，数字继续直达 1–9。
- 仅导航已打开模式，跳过不在 `activeLeftPaneModes` 的模式；当前可见模式始终作为锚点。首尾夹住并消费按键，不循环。已打开但没有标签的模式可进入，只切模式，不选择具体标签。default 没有模式锚点时放行上下箭头。
- 目标模式优先选择有效的 `activeId`，无记录或记录已关闭时选择第一项。浏览器跨模式选中等待重新挂载的 pane 上报新列表，再使用新回调选中；排队目标失效时选择新列表第一项。

## 占用与记忆查证

默认快捷键注册表、Electron 菜单 accelerator / globalShortcut、工作区键盘监听和内嵌浏览器转发中，没有已注册的同组合上下箭头。消息区通用上下滚动监听没有排除这些修饰键，原本会接收该组合；本次明确排除工作区导航组合。编辑器内部上下箭头由已有工作区捕获层优先处理。自定义快捷键仍应避免绑定这组保留导航键。

无需新增记忆表：Coplanner 的 `active_project_id`、Cowriter 的 `active_doc_id`、Cocoder 的 `active_file` 已随各模式布局桶持久化到服务端，由 `applyCowriterLayoutFromServerPayload` 恢复；切模式只写 `active_mode`，保留其它桶。Cobrowser 主进程保留会话选中窗口，本机选中标签另由 `uiState.cobrowserActiveTab.<groupKey>` 通过设置门面持久化到 `local-settings.json`，重启后恢复。未增加 localStorage 调用。浏览器原有无记忆恢复到最右项的行为改为第一项，与本次规则统一；跨设备浏览器原有本机偏好边界保持不变。

## 验证

- 89 项相关单测通过：四模式双向切换、第三项往返记忆、无效记忆、首尾、空模式、跳过未打开模式、default 放行、左右及数字回归，以及 macOS / Windows / Linux 内嵌浏览器转发和浏览器重挂载选择。
- Electron 回归使用生产组件中的捕获 handler，验证上下真实按键、模式落点与记忆，同时覆盖原有左右和数字导航、明暗主题、折叠标签、横向滚动与角标清理。该夹具验证生产 handler 和真实 CSS，不代表完整应用人工验收。
- 快捷键 CI 已纳入新增单测，并在 Linux / Windows 运行 Electron 回归。

## 模式切换器角标

按住相同修饰键时，只在上一个可达模式显示 ↑、下一个可达模式显示 ↓（候选 A）。当前模式、非相邻模式不显示；首尾不循环，缺失方向不显示。直接使用 `planWorkspaceModeStep` 的目标，因此跳过未打开模式、空模式和当前锚点的规则与按键行为一致。没有数字直达模式，不显示模式序号。

四格模式胶囊实际是 `SidebarModeSwitcher.jsx`：`.sidebar-mode-switcher[role="tablist"]` 下的 `button.sidebar-mode-switcher__seg[role="tab"]`，包含图标和可折叠文字，选中状态用 `aria-selected` 与 `--active` 类。仓库没有 `.workspace-mode-*` 样式。`LeftPaneModeMenu.jsx` 则是窄版按钮及 body portal 的 `button[role="menuitemradio"]` 菜单项。两种目标都新增 `data-workspace-mode={key}`；关闭的菜单不产生目标，单按钮不标箭头。

`workspaceTabBadges.js` 原有 attributes 映射定位的是各模式内部的普通标签，不是模式切换器。此次增加模式目标描述，复用同一个 body 浮层、逐帧位置同步、可见性过滤和显隐生命周期。模式目标限定为 button，避免浮层自身的标记再次被当作锚点。沿用 `.workspace-tab-cmd-badge` 胶囊、Lucide 箭头和明暗配色；单箭头没有分隔线，数字与左右箭头之间的细分隔线保留。浮层 `pointer-events:none`，不改变按钮点击、hover 或选中样式。

验证：新增 3 项模式角标单测；全量 `node --test $(rg --files tests src scripts | rg '\.test\.(js|mjs|cjs)$')` 从基线 279 通过 / 10 失败 / 2 跳过变为 282 / 10 / 2，失败集合完全一致，均为子模块测试缺少 vitest。Electron 夹具使用真实模式组件、生产捕获 handler 与生产显隐监听，覆盖四模式、首尾、跳过未打开模式、空模式、两主题、自动折叠/全图标/菜单、点击穿透、同步显示/释放和失焦清理。截图位于 `artifacts/workspace-badges/mode-*.png`；这是组件集成夹具截图，不是完整应用人工验收。
