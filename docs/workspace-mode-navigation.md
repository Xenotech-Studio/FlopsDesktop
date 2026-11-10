# 协作工作区上下箭头导航

- macOS：Command + Shift + ↑ / ↓；Windows、Linux：Alt + Shift + ↑ / ↓。沿用左右箭头和数字导航的修饰键判据、捕获监听和落点分发。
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

## 隐藏对话角标泄漏修复（df48449 回归）

`workspaceModeBadges(state)` 原来就只返回当前模式的前后可达目标，并非每个模式各自的邻居；计算语义无需改变。错误在 DOM 投影层：全局匹配按钮时，只检查 `getClientRects()` 和尺寸。后台 `.chat-panel-layer` 使用 `visibility:hidden` 保留布局，隐藏按钮仍有矩形；这些按钮的角标被挂到可见的 body 浮层，按后台对话各自的折叠布局落在前台其它格子上，产生多余、错位与重复箭头。

修复在投影前调用 `checkVisibility`（检查 visibility 与 opacity），并排除 inert / aria-hidden 子树。数字标签与模式角标共同使用此过滤；邻居计算继续与实际导航同源。单测新增全部 16 种打开模式组合 × 4 种当前模式的精确结果断言，并明确中间只有两个、首尾只有一个、当前模式不标。

Electron 集成夹具使用生产模式组件、生产 CSS 和键盘监听，同时挂载三个保留布局的后台对话切换器。新断言在旧代码上失败：当前 Coplanner 时应只有一个 Cowriter ↓，实际出现四个；修复后通过。覆盖 4 当前模式 × 3 外形 × 2 主题，以及仅 Coplanner/Cocoder 打开时的双向跳跃，共 36 张新增截图：`artifacts/workspace-badges/adjacent-{auto,collapsed,menu}-{mode}-{light,dark}.png` 与 `skip-{auto,collapsed,menu}-{mode}-{light,dark}.png`。这是本机 Electron 组件集成截图，不是完整应用人工验收。

| 当前模式 | 仅有的模式角标 | 亮色截图 |
| --- | --- | --- |
| Coplanner | FlowDoc ↓ | [截图](../artifacts/workspace-badges/adjacent-auto-coplanner-light.png) |
| FlowDoc | Coplanner ↑、Cocoder ↓ | [截图](../artifacts/workspace-badges/adjacent-auto-cowriter-light.png) |
| Cocoder | FlowDoc ↑、Cobrowser ↓ | [截图](../artifacts/workspace-badges/adjacent-auto-cocoder-light.png) |
| Cobrowser | Cocoder ↑ | [截图](../artifacts/workspace-badges/adjacent-auto-cobrowser-light.png) |

补充：[暗色 Cocoder](../artifacts/workspace-badges/adjacent-auto-cocoder-dark.png)、[窄版菜单](../artifacts/workspace-badges/adjacent-menu-cocoder-light.png)、[跳过 FlowDoc](../artifacts/workspace-badges/skip-auto-coplanner-light.png)。

本次以开始时 HEAD `71f6de8` 在独立 worktree 作基线，链接相同子模块与依赖。全量 `node --test $(rg --files tests src scripts | rg '\.test\.(js|mjs|cjs)$')`：基线 287 通过 / 15 失败 / 2 跳过；角标修改后 290 / 15 / 2，失败名称集合完全一致。14 项为子模块缺少 vitest；另 1 项是 `browser persisted selection restores memory or first tab` 仍截取已在 `71f6de8` 删除的定时恢复代码。为使快捷键 CI 可通过，同步更新该测试去执行当前生产恢复回调，最终 291 / 14 / 2，无新增失败。

## 跨模式边界双箭头

左右跨模式是既有行为，无需修改导航：`workspaceFlatTabs()` 按 `WORKSPACE_FLAT_MODES` 的模式顺序，再按每个模式的 ids 顺序拼接；`planFlatTabStep()` 对完整列表做 index ± 1，仅在整个列表首尾返回 null。`ChatConversationPanel.jsx` 的 `stepWorkspaceFlatTab` 将左右键交给这个 planner，再通过同一个聚焦函数切换模式和选中项。

新增 `workspaceModeShortcutBadges()`：保留相邻模式的 ↑/↓，当 `planFlatTabStep()` 的落点在该模式时再附加 ←/→。模式按钮显示 `↑ | ←` 或 `↓ | →`，复用数字加箭头胶囊及细分隔线；普通 tab 继续显示数字与左右箭头。上下键恢复目标模式的记忆选中项，左右键进入其最后/第一项，两个箭头表示同一目标模式，不要求两个按键选中同一个 tab。

- [Cocoder 首格：前一模式 ↑ | ←，数字与普通 → 共存](../artifacts/workspace-badges/boundary-auto-cocoder-first-light.png)
- [Cocoder 末格：后一模式 ↓ | →（暗色菜单）](../artifacts/workspace-badges/boundary-menu-cocoder-last-dark.png)
- [暗色折叠态](../artifacts/workspace-badges/boundary-collapsed-cocoder-first-dark.png)

Electron 覆盖四模式 × 首尾 × 三形态 × 明暗主题的 48 张边界截图，并发送原生左右按键核对目标模式和目标 tab；另验单格、空占位、跳过关闭模式、全局两端不循环、数字大于 9、普通左右箭头共存。菜单遮挡下不投影被覆盖的标签；命中检测取圆角内部，避免把正常胶囊的裁切角当成遮挡。单测穷举 16 种打开组合及空/单/多项模式。截图均为真实组件与生产监听组成的 Electron 集成夹具，并非完整应用人工验收。

本地验证：导航相关 95 项单测通过；角标 Electron 夹具通过；生产 webpack 构建通过（3 项包体积提示）。旧版角标模块运行新增后台面板断言可复现多余 Cowriter ↓，新版通过。

## 工作区修饰键迁移（2026-11-10）

工作区统一为 macOS `⌘⇧`、Windows / Linux `Alt+Shift` + 数字 1–9 / ←→ / ↑↓；对话层仍为 `⌘` / `Alt` + 数字 / ←→。Shift 决定层级，两层都排除 Control 和另一平台主修饰键，所以旧 Control 组合、AltGr 以及多余修饰键不会导航。角标显隐直接使用同一判据，释放 Shift 或主修饰键、窗口失焦均清理。

注册表原先没有 coxx 导航声明，只有顶部 F1–F3 与项目 Escape+数字。新增 `workspace.nav.*` 共 13 项 `Nav+Shift+…` 默认声明（Nav 在 mac 为 Meta，其它平台为 Alt），用于设置页显示和冲突提示。它们仍由工作区捕获监听处理，因此设置页标记固定键位，导入也拒绝覆盖；不改变顶部与项目快捷键。

冲突清查：

1. **macOS**：[Apple 截图文档](https://support.apple.com/en-euro/guide/mac-help/mh26782/mac) 确认 `⌘⇧3/4/5` 与截图完全重合。本实现只使用 renderer 捕获与 Electron `before-input-event`，没有为工作区注册 `globalShortcut` 或系统键盘钩子。推断应用不能保证收到这些系统快捷键；应用 `preventDefault` 是否影响本机截图、物理键盘下 3/4/5 的最终优先级**未确认**。Chromium 注入通过不代表系统冲突消失。
2. **Windows**：[Microsoft 输入语言文档](https://support.microsoft.com/en-us/office/languages/switch-between-languages-using-the-language-bar) 确认 `Alt+Shift` 用于切换键盘布局。有多个输入语言且启用该绑定时存在冲突。先按住修饰键再按箭头/数字是否先切输入语言、具体触发时机**未确认**，本机没有 Windows 系统输入环境；应用层消费事件不能证明可阻止系统切换。
3. **应用内**：默认注册表未发现其它 `Alt+Shift` 动作；已有 mac `⌘⇧R` 强制刷新、`⌘⇧I` 检查元素，与本次数字/箭头不重合。工作区捕获会优先于编辑器的 `⌘⇧` 选区扩展。全局新建对话默认 Shift+Space，备用 Control+Shift+G；用户自定义绑定是否冲突未确认。

验证：相关单测 92 项通过（含两平台全部 16 种修饰键、三平台浏览器镜像四方向/keyUp）。全量基线 332 通过 / 14 失败 / 2 跳过，迁移后 325 / 14 / 2；失败名称集合完全相同，均为子模块测试依赖 vitest 不可用。通过数变化来自将旧修饰键逐条测试合并为平台参数化测试，并新增镜像和注册表断言。

mac Electron 夹具使用生产捕获/显隐监听与生产组件/CSS，验证工作区四方向及 1–9、释放 Shift 或主修饰键、blur 清理；对话夹具追加 Chromium 输入验证未改的 ⌘数字 1–9 与 ⌘左右键。生产 webpack 构建通过（3 项包体积提示）。这些是 Electron 组件集成测试，不是完整应用物理键盘与系统快捷键验收。内嵌网页现有转发仅覆盖四方向，网页焦点下数字与角标同步不在本次迁移范围。

额外运行设置页 Electron 夹具，在 mac 上停于既有 Windows 假设：合成 Ctrl+R 保存为 `Ctrl+r`，断言却期待 `Mod+r`。从 HEAD 取出的原版夹具同样失败；该夹具 CI 目标为 Linux / Windows，本次未改写其平台行为。
