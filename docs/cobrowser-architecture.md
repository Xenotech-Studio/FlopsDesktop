# Cobrowser（browser use）架构设计

> 内建浏览器（browser use / Cobrowser）的架构定位、资源模型、协议通路与归属权设计。
> 网页 → 外壳的对外协议（`window.flops.showDocument`，网页请求在 Cocoder 打开本地路径）另见 [cobrowser-web-api.md](./cobrowser-web-api.md)。
> 本文是权威设计说明；实现散落在 `main/browserView.js`（资源宿主）、`python_core/shared/service/browser_bridge.py`（执行端桥接客户端）、`bridge/preload.js`（渲染层 IPC）、`src/components/CobrowserPane.jsx`（消费者 UI——**唯一**的浏览器入口，见第一节）、以及后端 `backend/tools/tool_defs.py` + `server.py`（Agent 工具与路由）。

## 一、架构定位：浏览器是 executor 上的一种本地资源

Flops 的经典链路是：

```
前端 UI  ──►  服务器(Flops backend)  ──►  Executor(python_core)  ──►  本机资源
```

FlopsDesktop（Electron）**从来不是"纯前端"**：它同时是 **前端 UI** 和 **本地执行端管理器**（`python_core` 作为子进程随它启动）。因此，基于 Chrome/Chromium 的 browser use 遵循同一条链路——**执行端先打开浏览器，再与之交互**（就像 Chrome 之于 MCP）。由此得到三条定位推论：

1. **浏览器是 executor 上的本地资源**，物理上绑定在某台执行设备，有对应的 **executor id**。没有前端外壳的纯 CLI/headless SDK 执行端**无法**暴露这个资源——它没有可渲染 `WebContentsView` 的 Electron 主进程。这一点由能力上报体现：只有当执行端跑在带浏览器反向通道的 FlopsDesktop 外壳里时才上报 `executor.browser`（见 `python_core/shared/service/runtime_service.py::_base_executor_capabilities`，条件 `browser_bridge_available()`）。

2. **同机加速后门**：当"最终消费资源的前端"恰好就是"托管资源的那个软件"（同一台 FlopsDesktop）时，前端可以通过 `WebContentsView` **直连**浏览器：原生层叠、零帧传输、原生输入。这是一条性能特权通道，仅在同机时可用。

3. **跨机标准通路**：当 UI 与 executor 不在同一台机器时，**没有**这条后门，必须回落到标准链路：`本机资源(浏览器) → executor → server → 前端 cobrowser 界面`。资源始终在 executor 机器上，UI 只是它的**消费者**。同机时 UI 是**特权消费者**（后门直连），跨机时 UI 是**普通消费者**（server 中继：CDP screencast 帧回传 + 点击/键盘转 CDP input）。

### 资源 + 消费者模型

```
                       ┌──────────── EXECUTOR 机器（资源宿主）────────────┐
                       │   Electron 主进程 browserView.js                 │
   Agent(LLM,server) ──┼─► python_core ─(回环HTTP+token)─► WebContentsView │
                       │                                     ▲   ▲        │
   同机 UI ────────────┼──(IPC, 零传输, 原生层叠)────────────┘   │        │
                       └─────────────────────────────────────────┼────────┘
                                                                  │
   跨机 UI ──(HTTP → server → executor 中继：抓帧/输入回传)────────────┘  ← 标准通路（见第十节）
```

- **资源（Resource）**：浏览器窗口，宿主在 executor 机器的主进程。
- **消费者（Consumer）**：任何要看/操作它的实体——Agent（经回环 HTTP）、同机 UI（经 IPC 后门）、跨机 UI（经 server 中继）。
- **同机后门**：`CobrowserPane` → `preload(browser:command)` → 本机主进程 `execCommand` → 同一批 `WebContentsView`。
  UI 侧只有这一个入口：浏览器**长在对话的左栏里**，跟着对话走。曾经另有一个顶栏「浏览器」tab（`BrowserPanel`，全屏、默认全局组，左栏右上角一颗「最大化」按钮切过去），已删除——它与左栏共用同一批窗口、能力完全是左栏的子集（没有 ⋮ 菜单/设置弹窗、没有跨机中继、没有 ghost tab/拖拽），却要为「同一组被两处同时消费」额外维护一整套抢可见/回收锚点的协调逻辑（`flops:cobrowser-maximize` / `flops:cobrowser-reclaim`）。
- **Agent 通路**：`local_browser_*` 工具 → server 路由到 `executor.browser` 设备 → WS `run_tool`（带 `conversation_id`）→ `python_core` → `browser_bridge.call_browser`（回环 HTTP + token）→ 主进程 `execCommand(origin=agent)` → 同一批 `WebContentsView`。

## 二、原子对象：浏览器窗口（Browser Window）

系统里真正被交互的**原子级对象是"浏览器窗口"**（一个 tab，或一个独立窗口），而不是抽象的"浏览器"、也不是"某张网页"。类比本地文件：可以打开文件、与文件交互；这里可以打开窗口、与窗口交互。

- **主动打开**：`local_browser_navigate(new_tab=true)` / UI 新建标签。
- **被动接收**：网站自身的跳转（同窗口换页）与 `window.open` / target=_blank（**新建窗口**）必须被**感知并纳入管理**——它们也是这台 executor 上真实存在的窗口资源。

### 网页弹窗：保留原生 WindowProxy

普通网页的弹窗走 `setWindowOpenHandler` 的 `allow + createWindow`，但 Electron 40 有两条不同路径：

- `window.open()` / 普通 `target=_blank` / 普通 POST 开窗：回调提供真实 guest WebContents。
  通过 `webContents.fromId(id) === guest` 验证后，只将明确的 `webContents` 和 `webPreferences`
  字段传给 WebContentsView，返回同一个 `view.webContents`；保留原生 WindowProxy / opener。
- Cmd/中键/Shift 点击（OpenURLFromTab，包括修饰键提交表单）：回调的 `webContents` 是 **undefined**。
  不向构造器传这个字段，按既有安全配置创建 view，经 bootstrap 注册脚本后主动导航；从 handler 的
  `referrer` / `postBody` 保留 httpReferrer、postData 和 Content-Type（含 multipart boundary）。
  bootstrap 期间若用户明确改了目标地址，则丢弃原 POST 参数，避免向新地址重发请求体。

**不能整包传入 BrowserWindowConstructorOptions**：即便只是显式存在的 `webContents: undefined`，
WebContentsView 也会类型校验失败。也不能把真实 guest 替换成另一个实体，否则 Electron 会拒绝，
原生 WindowProxy 关系也会丢失。passive、owner conversation 和 agent 时序归因规则沿用原实现。

handler 异常返回 deny；createWindow 回调异常另行捕获。后者不能返回 `{action:'deny'}`：有 guest
时必须先返回原实体让 Electron 完成生命周期绑定，再异步关闭清理；无 guest 时取消建窗即可。

有 guest 的弹窗由 Chromium 发起首次导航，不跑普通标签的 bootstrap（否则会覆盖站点导航）。
它使用同一 sandbox preload，通过限定在该 WebContents 主 frame 的同步 IPC 取回本窗三份既有脚本，
在 preload 阶段执行；CDP 注册及晚注入兜底仍保留。这个内部 IPC 不暴露给网页，也不是 browser 中继命令。
`window.close()` 后清理实体与标签；子标签可以独立于 opener 存活。显式 `noopener` 仍遵循浏览器语义，
返回 null 是正常结果。同源策略仍由 Chromium 执行，不模拟或放宽 WindowProxy 权限。

默认页搜索继续走 `openFromNewtab` 的本机副本消费逻辑；外壳页面的 `externalUrlGuard` 仍负责外链改道，
不套用网页弹窗策略。回归探针：`scripts/test-cobrowser-injection.js`，覆盖返回值、location、opener、
postMessage、close、POST、命名复用、noopener、passive 生命周期、agent 前台规则和 document-start 注入。
另用真实 CDP 鼠标输入覆盖 Cmd/中键/Cmd+Shift/Shift 点击、两类 POST 编码，以及两条路径的挂载失败。

### object 与 session：同一个窗口的两个层次

"窗口"这个词其实盖住了两样寿命完全不同的东西，必须拆开，否则跨设备可见与重启可恢复都无从谈起：

| | **tab-object** | **tab-session** |
|---|---|---|
| 是什么 | "在这台 executor 上用浏览器打开某个页面"**这件事** | 活着的 `WebContentsView` 实例 |
| 身份 | `objectId`，一次分配、永不改变（`win-<16 位十六进制>`） | 无独立身份，由它所属的 object 指代 |
| 寿命 | 跨进程重启存活，落服务端 Redis | 进程退出 / GC 回收 / 显式关闭即消亡 |
| 可见性 | 跨设备可见（任何端都能查到） | 只存在于宿主 executor 的主进程内存 |
| url/title | 是它的**状态**（随导航改变），**不是**身份 | 实时值 |

类比 inode 与 fd：inode 的身份既不是路径（可变的目录项）也不是内容（状态），而是一个分配一次就不变的合成 ID。同理，**用 `url` 做 object 的主键是错的**——导航即换身份、同 URL 多开会塌缩成一个。

**一个 object 同一时刻至多持有 1 个活 session（0 或 1，绝不 1:N）。** 这条约束由 `ensureSession` 单点强制：object 已有活 session 就复用，没有才用**同一个 objectId** 建新 session 回填。两个对话同时恢复同一个 object 会落到同一个 session 上，不会各开一个。

> **历史教训**：早期 objectId 用 `win-${++windowSeq}`（主进程内自增，重启归零），等于把 session 的 ID 当成了 object 的身份，造成两类**静默损坏**：重启后新窗口又叫 `win-1`，上报时覆盖掉上个进程的同名记录（两个无关页面被合并）；恢复影子标签时另分配 ID，原记录既不删也不复用（同一页面出现重复）。`isLegacyWindowId` 至今保留，作为"旧格式 ID 不可复用为 object 身份"的正确性防护。

### 窗口的双重归属（完全对标 FlowDoc 文件）

| 维度 | FlowDoc 文件 | 浏览器窗口 |
|---|---|---|
| **客观归属（不可变）** | 文件在哪个存储 | 窗口在哪台 executor（`executorId`）——资源提供方所在设备，与对话系统无关，不可迁移 |
| **主观归属（多对多，可查）** | 第一归属 owner + 协作者引用 | 第一归属 `ownerConversationId`（打开它的对话）+ `sharedWith`（额外引用它的对话集合） |
| **双向可查** | 对话→文件 / 文件→协作者 | 对话→它拥有/引用的窗口 / 窗口→现在被哪些对话交互（谁在它上面跑） |

要点：

1. **客观归属**：窗口物理属于某一台 executor，绑定 `executorId`。资源注册表本身就活在那台机器的主进程里，因此客观归属是**结构性**的（本机注册表只装本机的窗口），并在每条窗口记录上冗余标注 `executorId` 以便跨层表达。
2. **主观归属**：一个窗口**必然由某个对话打开**（第一归属 = `ownerConversationId`），但可以被**多个对话共同引用**（`sharedWith`），如同 FlowDoc 文件被多人协作。
3. **双向可查**：
   - `对话 → 窗口`：`windows.forConversation(cid)` 返回该对话 owner + shared 的所有窗口。
   - `窗口 → 对话`：`conversations.forWindow(wid)` 返回 `{owner, sharedWith[], interacting[]}`，其中 `interacting` = 当前把该窗口设为活动且列可见的对话（"谁在这个窗口上跑着"）。

## 三、数据模型（主进程 `browserView.js`）

```
// 窗口资源注册表：key = objectId（稳定身份），value = 当前 session
windows: Map<objectId, {
  id,                       // objectId：win-<16 位十六进制>，一次分配永不改变
  view, debuggerAttached,   // 这就是 session：WebContentsView + 进程内 CDP 状态
  executorId,               // 客观归属：本机 executor id（env.identify 注入）
  ownerConversationId,      // 主观第一归属：打开它的对话（决定记录归属，不决定分区）
  sharedWith: Set<convId>,  // 主观多对多：额外引用它的对话
  url, title,               // object 的**状态**（随导航变），非身份
  passive,                  // 被动窗口（站点 window.open/新窗口）vs 主动
  createdAt, lastAgentAt,
  _syncedAt,                // 服务端**确认收下**这条记录的时刻（0=从未同步成功）。
                            // 实体对账的准入门，见第十五节——没这一条就会把离线期间新建的窗口杀掉
}>

// 对话视图态（消费者列，每对话一列）
convs: Map<convId, {
  windowIds: [],            // 该对话引用的窗口有序表（= 它的标签条；owner + shared）
  activeWindowId,           // 【视图】该对话列当前前台窗口 = 用户看到的那一个
  agentWindowId,            // 【agent】agent 的当前工作窗口；null = 回落 activeWindowId
  followAgent,              // 用户视图是否跟随 agent 的目标窗口（per-对话，默认 true）
  visible, bounds,          // 该对话列的显隐 + 锚点矩形（per-conversation，互不影响）
  controlHolder,            // idle|agent（agent 变更类命令期间的瞬时态）
  lastActivity,             // 最后一次任意来源的命令
  lastAgentAt,              // 最后一次 **agent** 工具调用 —— GC 主判据
  uiRefs,                   // 当前挂载中的 UI 消费者数（>0 表示有人正在看）
}>
```

- **`windows` Map 本身就是 object→session 的引用**：`has(objectId)` 为真即"该 object 当前有活 session"，天然只能是 0 或 1。因此**不需要单独的 `session_ref` 字段，更不该把它落服务端**——落了会立刻陈旧（进程崩溃时没人去清）。进程重启 → Map 为空 → 所有引用自然归零，**零清理动作**。存活性永远实时问持有资源的那个进程。

- **一个窗口 = 一个 `WebContentsView`（一个原生对象，一个位置）**。同一窗口即便被多个对话引用，**同一时刻至多被一个对话"呈现"**（该对话列可见且把它设为 active）。`applyBounds` 对每个窗口求"呈现它的那个对话"，据其 `bounds`/`visible` 定位显隐；无对话呈现则停在 `DEFAULT_HIDDEN_BOUNDS` 且不可见（保住 layout 供 agent 离屏操作）。
- **显隐/锚点是 per-conversation 的**（不是模块全局单例）——这是之前"全屏 tab 与左栏共用 view 黑屏"的根因修复：一个对话列隐藏自己绝不波及另一个对话列。

## 四、两条协议通路的鉴权

| 通路 | 谁→谁 | 传输 | 鉴权 | origin |
|---|---|---|---|---|
| Agent | python_core → 主进程 | 回环 HTTP `127.0.0.1:随机端口` | 32 hex 随机 token（`X-Flops-Browser-Token`），仅绑 loopback | `agent` |
| 同机 UI | renderer → 主进程 | Electron IPC | 无 token（依赖 `contextIsolation`+`sandbox` 的进程内信任） | `user` |

两条通路的信任模型不同但各自成立：IPC 是进程树内，HTTP 是同机跨进程需显式密钥（token 在 core 的环境变量里，同用户进程可读——因此其安全边界实质是"同机同用户"，与 IPC 拿到的默认信任等价）。命令入口据 origin 区分 **agent / user**，这是"视图该不该跟着走"唯一的身份判据（第五节）。

## 五、视图跟随 / 输入护盾（主进程，per-conversation）

### 5.1 视图跟随（`followAgent`，默认开）

**一个字段拆成两个是这一节的全部要点。** `activeWindowId` 从前同时表示"用户看到哪一个"和"agent 不带 `window_id` 时操作哪一个"，于是 agent 每开一个新标签都会把用户正在读的页面顶掉。现在：

- `activeWindowId` = **视图**（`applyBounds` / `presentingConvForWindow` / 标签条选中态 / `frame.grab` / 远端 `input.*` 都只看它）；
- `agentWindowId` = **agent 的工作标签**（`null` 时回落视图那一个，故未设置时行为与从前逐字节相同）。

规则只有两条：

| origin | 效果 |
|---|---|
| `user`（点标签 / ＋ / 右键新标签 / 切设备 / 远端中继输入） | 两个指针**一起**走。人的手势永远抢前台，**不受 `followAgent` 影响** |
| `agent` | 只动 `agentWindowId`。视图跟不跟，由 `execCommand` 末尾按 `conv.followAgent` **统一**决定 |

跟随判定刻意收在 `execCommand` 的 `finally` **一处**（取"这一步真正动过的窗口"：本次新开的窗口 > `result.id` > `agentWindowId` > 预解析目标），因此 `read` / `query` / `screenshot` 这些只读命令在跟随开着时也会把视图切过去——"让我看到 agent 在看什么"本就是这个开关的全部意义。分散到各个 `attachWindowToConv` 调用点去判，必然漏掉只读那一半。

跟随**关掉**时不需要任何新机制：非活动窗口本来就停在 `HIDDEN_ORIGIN`，CDP 的点击/输入/截图对离屏窗口一样有效（见第十节 `frame.grab` 注释）。所以"agent 在后台标签里干活"是既有能力，从前只是被视图指针连坐了。

`window.open` / `target=_blank` 没有 origin，按时序归因（`agentJustActed`：agent 命令在飞，或刚结束 1.5s 内）。误判方向是安全的：判成 agent 只会"新标签不抢前台"，判成 user 才会抢，而人点 `target=_blank` 本就该前台打开。

落盘：`cobrowser-follow.json`（`{[convId]: false}`，只记"关"这个偏离默认的值，与 `composer-drafts.json` 同构）。**per-机器，不跨设备同步**——执行点在 executor 内存里，落服务端会造出第二个真源。

> **没有"接管 / 交还"了。** 那对按钮（以及 `control.takeover` / `control.resume` / `controlHolder==='user'` / `user has taken over`）已整体删除：一个常驻的大按钮把"人和 agent 抢同一个浏览器"当成了主要矛盾，而真实痛点是**视图被 agent 拽着到处跳**。现在这一层不拒绝 agent 的任何命令，只决定视口跟不跟。

### 5.2 输入护盾（保留）

- `controlHolder`（idle|agent）只剩 agent 变更类命令期间的**瞬时态**，供 UI 画「Agent 正在操作」药丸。
- Agent 变更类命令期间广播 `browser:agent-activity`（start/end）。
- `WebContentsView` 无 `setIgnoreMouseEvents`，故输入护盾用**页内覆盖层**实现（CDP 真实点击派发前后短暂开合）。
- 护盾判据是「**目标就是用户屏幕上那一个**」（`isVisibleGroup && conv.activeWindowId === targetWin.id`）。从前写成 `targetWin === activeBefore`，那在两个指针合一时等价；拆开之后必须按视图指针判，否则跟随关掉时会给一个离屏窗口做无谓注入、而真正该罩的那个漏掉。
- Agent 点击/输入对目标 ref 注入瞬态高亮 + `scrollIntoView`。

## 六、生命周期归属：资源归对话，消费者只 attach/detach

这是本设计里最容易写反的一处，单独立规。

**窗口归属「对话」**（agent 的工作上下文），**不归属任何 UI**。三类消费者——agent 工具、本机 UI、跨机中继 UI——一律只 attach/detach，**谁都不拥有它**。

由此，回收只由四件事触发，别无其他：

| # | 触发 | 落点 |
|---|---|---|
| ① | **显式关闭** | agent 的 `local_browser_tabs(op=close)` → `tab.close`；用户点标签 × → **先删服务端 meta，再补一条 `window.reap`**（第十五节） |
| ② | **对话被永久删除** | `conversation.clearStorage`（只释放窗口资源；**不**清浏览器存储——那是全机共享的） |
| ③ | **纯 idle 兜底** | 主进程 `gcSweep`，判据见第十一节 |
| ④ | **meta 对账** | `reconcileEntities` 60s 一轮：meta 里没有的实体销毁（第十五节）。这是"别的设备关掉了这个标签"「本机当时离线错过了回收」两种情况的唯一兜底 |

推论，每一条都曾被写反过：

- **UI 挂载/卸载绝不销毁资源**。会话面板卸载只减引用计数（`conversation.detachUI`），**不再** `group.destroy`。人类关掉对话面板不该把 agent 正在用的窗口连页面带登录态一起拆了。
- **进入空浏览器是一次显式打开请求**。`CobrowserPane` 等服务端 meta 与执行端状态读取成功后，若两者都没有标签，才通过既有 `windows/open` 创建默认页；已有影子标签不自动新建。每次进入只判断一次，轮询变空、GC、离线不触发新建。
- **"有没有人看过"不影响寿命**。GC 判据是最后一次**真实使用**，与 UI 是否存在过无关。
- **run 结束 ≠ 窗口该死**。窗口归属对话而非某一次 run，下一轮 agent 很可能接着用同一个页面。服务端在 run 落幕时下发的 `conversation.reapIfOrphan` 只是**提前触发一次判定**，判据与 idle GC 完全一致（见第十一节）。

`destroyConversationResources`（原名 `releaseConversation`，改名以免再被误当作"释放引用"）是唯一的破坏性入口，只允许上述三条路径与应用退出 `destroyAll` 调用。

## 七、跨机（UI ≠ executor）：消费者分级

同一个对话的浏览器只可能活在**某一台** executor 上，而看它的人可能坐在另一台机器前。两种消费者身份：

- **特权消费者（同机）**：目标 executor 就是本机 → 走 IPC 后门直连 `WebContentsView`，原生层叠、零帧传输、原生输入。
- **普通消费者（跨机）**：目标 executor 是另一台 → 走 server 中继（第十节的轮询-RPC）：抓帧回传渲染到 `<canvas>`，点击/键盘转 CDP `Input.*` 回传。代价是失去原生层叠/GPU 合成，以及"就是你本人的浏览器"那种登录直觉。

判定"目标是哪台"见第十三节。两条降级：

- **目标离线**：徽标转警示色并**停止轮询**（不空转打服务器），画面停在最后一帧。
- **执行端无 `executor.browser` 能力**：见第八节。

> 早期这里是个已修复的缺陷：`CobrowserPane` 只走本机 IPC，而 agent 在路由到的那台机器上操作窗口，二者是两台机器上的两个 `WebContentsView`——agent 看得到页面（截图经 core→server→LLM），**人看到的却是本机那个无关的空浏览器**，视图跟随/输入护盾也作用错了对象。

## 八、无能力优雅降级（已有，保留）

执行端不具备 `executor.browser`（非桌面/无浏览器桥）时：Agent 侧工具在能力门（`chat_toolset.py` 可见性过滤 + `server.py` 执行期校验）不暴露/拒绝；UI 侧 `browser` API 不可用时 `CobrowserPane` 显示"当前环境不支持内建浏览器"。保持不变。

## 九、演进记录（历次修正 → 现状）

保留这张表是因为其中几条是**反直觉的、修反过一次的**设计，值得让后来者看到为什么是现在这样。

| 曾经的问题 | 现在的做法 |
|---|---|
| 窗口是惰性 Map 条目，非资源实体（无全局 ID、无 owner 记录、无反查） | 资源注册表：稳定 `objectId` + `ownerConversationId` + `sharedWith` + 双向索引 |
| 被动窗口（站点 `window.open`/新窗口）无感知 | `setWindowOpenHandler` 纳入注册，标 `passive`，归属父窗 owner 对话 |
| 多对话共享窗口缺失（一窗只属一组） | `window.share`/`window.unshare` + 双向查 |
| `objectId` 用进程内自增 `win-N`，重启归零 → 记录互相覆盖、恢复产生重复 | 一次分配、永不改变的 `win-<16 位十六进制>`（第二节） |
| 一个 object 可能被开出多个活 session | `ensureSession` 单点强制 0/1（第二节） |
| 生命周期绑 UI：面板卸载即销毁；"没被 UI 打开过"的对话 3 分钟就回收 | 资源归对话，消费者只 attach/detach；GC 判据换成最后一次真实使用（第六、十一节） |
| agent 命中无窗口的对话 → 凭空造空白窗口，静默换掉工作台 | 先按服务端记录恢复原 URL + 原归属（第十四节） |
| 跨机 split-brain 静默（两台桌面端互相看不见） | 按对话绑定/窗口物理位置判定目标 + 设备分组行（第十三节） |
| 跨机时人看不到画面 | 轮询-RPC 中继（第十节） |
| run 结束无信号，靠短 TTL 猜 | 落幕下发 `reapIfOrphan` 提前触发判定（第十一节） |
| 标签条是"某台执行端内存"的投影：**执行端离线就关不掉标签**，记录删不掉、刷新重启都赶不走 | 标签条是**对话 meta 的即时投影**：开/关由 UI 直写服务端，实体反过来向 meta 看齐（第十五节） |
| 同一个"关掉"分裂成三条实现路径（本机 / 远端中继 / 影子删记录），失败模式各不相同 | 一条路径：`POST /windows/close` → 按服务端判定的 `removed` 才补 `window.reap` |
| 「关闭 vs 取消共享」由执行端判定，而它的 `sharedWith` 跨设备时不完整 | 判定收归服务端 `close_window`（唯一有全貌的一方） |

## 十、跨机中继（已实现：轮询-RPC 模型）

复用 cocoder 的"UI→server→executor 直连 RPC"通路（`POST /api/cocoder/*` 模式），不新增 WS 端点、不引流式反压：

- **通路**：`CobrowserPane` → `POST /api/cobrowser/exec {device_id, conversation_id, command, args}` → server `_send_run_tool_and_wait_stream(local_browser_relay, ...)` → executor `_run_local_browser_relay`（白名单命令，origin=user）→ `call_browser` → 主进程 `execCommand` → 窗口组。
- **下行帧**：`frame.start` / `frame.next` / `frame.stop` 推流（见第十九节）。老路径 `frame.grab`（CDP `Page.captureScreenshot`）保留，供老执行端回落。两者都带 `cssW/cssH` 视口尺寸，UI 绘制到 `<canvas>`，并从帧结果同步标签条/跟随态。
  - **抓帧不得有副作用**：远端该对话可能一个活 session 都没有（进程重启后服务端记录还在，`WebContentsView` 早没了）。此时如实返回 `{ok:true, empty:true}`，UI 显示"该设备上这个对话当前没有打开的浏览器窗口"的空态。**绝不能**为了截图而当场新建窗口——旧实现走 `ensureActiveWindow`，于是用户"切到远端看看"变成"在远端凭空开了个 `about:blank`"。
- **上行输入**：canvas 鼠标/滚轮/键盘按 `cssW/cssH` 映射成窗口 CSS 像素 → `input.click/move/scroll/key/type` → CDP `Input.*`。origin=user → 视作**人的手势**（视图跟随开关不管人）。
- **鉴权**：复用 executor WS + token（`_cocoder_require_online_executor` 校验 `executor.browser`）；`conversation_id` 穿透命中窗口组。
- **同机不变**：`isCross=false` 仍走原生 `WebContentsView` 层叠快路径，零传输。
- **权衡/后续**：帧仍逐帧过一次 server 中转（非服务端主动推）；下一步可把 `frame.next` 换成执行端 WS 上推 + 查看端 WS 下推（第十九节末）。断线重连由取帧循环天然容错。

## 十一、idle-TTL 回收：判据与取值

第六节定了"谁有权销毁"，这里定"闲置多久才收"。

### 判据

`gcSweep` 每 5 分钟扫一次，逐个对话看三条：

```
uiRefs > 0        → 跳过（有消费者正在看）
visible           → 跳过（正在呈现）
now - max(lastAgentAt, lastActivity) <= IDLE_TTL_MS → 跳过
否则 destroyConversationResources(convId)
```

- 判据是**最后一次真实使用**——agent 工具调用或用户操作，取二者较新。`lastAgentAt` 在 `runCommand` 入口按 `origin === "agent"` 刷新。
- "有消费者正在看就不收"**不等于**"UI 拥有资源"：它只表达"有人正在用"。区别在于**没有 UI 绝不缩短寿命**——早期按 `hadUI` 分两档（没被 UI 打开过的对话 3 分钟、有过的 30 分钟）已彻底删除，那等于让"有没有人类看过"决定 agent 资源的寿命。
- `conversation.reapIfOrphan`（relay 白名单内、服务端 run 落幕时下发）用**同一套判据**，只是提前触发，不会杀掉还热着的资源。

### TTL 取值：默认 2 小时

`IDLE_TTL_MS` 默认 120 分钟，可用环境变量 `FLOPS_COBROWSER_IDLE_TTL_MIN` 覆盖，夹在 `[5min, 24h]`。这是工程判断而非实测值，权衡如下：

- **被回收的代价（决定下限）**：object 记录留在服务端，下次 agent 命中会按原 URL + 原 owner 重新绑定一个 session（第十四节），**登录态因此保留**。真正丢的只是 URL 之外的页内状态——滚动位置、已填表单、SPA 客户端状态。所以"被回收"是**可恢复的降级**，不再是早期那种"agent 静默换了个空白工作台"的硬故障，下限可以比过去激进。
- **不回收的代价（决定上限）**：每个 session 是一个 Chromium 渲染进程，几十到上百 MB，全压在用户自己或另一台执行端的机器上。

取值只需覆盖"同一件事的自然间隔"：问一句、走开吃个饭回来接着问，是 1~2 小时量级；隔夜再回来本就该算新一轮，丢掉页内状态可以接受。

### 服务端 run 落幕信号

`server.py::_on_session_run_cleared`（run 落幕的产品语义层，**非** chat_v2 内核路径）向持有该对话窗口的执行端下发 `conversation.reapIfOrphan`。三层保护确保不影响落幕流程：后台 fire-and-forget，不 await 不抛错；**先查该对话有没有窗口记录，没有就直接返回**（绝大多数 run 走这条，完全不打扰执行端）；只发给记录里实际持有窗口的 executor，离线/超时静默忽略。

## 十二、浏览器状态按执行端共享（已实现）

- **一台机器一个罐子**：本执行端所有窗口共用 `persist:flopsbrowser`，与对话无关。登录一次，这台机器上所有对话的浏览器窗口都认。
- **为什么不按对话分**：曾经是 `persist:flopsbrowser:{convId}`，换来对话间的登录隔离。代价远大于收益——内建浏览器的定位是「我的浏览器」，人对它的预期是登录一次到处能用；分罐之后每开一个新对话就是一个全新的匿名浏览器，同一站点反复登录，用户感受是「重启后登录态全丢、像无痕浏览」（其实没丢，只是留在上一个对话的罐子里）。真需要多身份隔离，应当是显式的 profile 能力，而不是隐式跟着对话走。
- **清理**：对话永久删除**不再**清浏览器存储（那会把整台机器的登录态一起清掉，越权）。清空浏览数据应该是设置里一个显式入口。
- **迁移**：改动前产生的 `Partitions/flopsbrowser%3A{convId}/` 目录不再被使用，里面的旧登录态不会自动并入共享罐；可直接删除回收空间。

## 十三、跨机判定：以「浏览器实际在哪台机器」为准（已实现）

早期判据是「本机是不是 browser executor」，有一个致命漏判：**两台桌面端都上报 `executor.browser`
时，双方都自认同机**，各自驱动各自本机的 `WebContentsView`，谁也看不到对方的窗口，且连降级提示
都不出（agent 明明在另一台上操作）。

现判据改为**该对话的浏览器实际落在哪台执行端**。判定是纯函数 `src/lib/cobrowserRouting.js::deriveBrowserTarget`（抽出来是因为这段逻辑错过一次且肉眼难辨，必须能被单独验证），优先级从高到低：

```
0. 用户手动切换的查看目标（点了设备分组行）           —— 视图层显式选择
1. 对话显式绑定的执行端（session_default_device_id…）  —— 与 agent 侧 local_* 路由一致
2. **窗口的物理位置**：本机有该对话的窗口 → 本机；否则 → 持有窗口的远端（多台取最近活跃）
3. 无任何窗口记录 → 纯路由镜像：唯一在线 > 唯一注册 > 不明确降级
```

**第 2 条是关键**。只按第 1、3 条判定会出现自相矛盾的状态：`isCross=false`（自认同机、显示本机原生浏览器），标签条里却混着另一台机器的窗口——"驱动哪台"（单数判定）与"窗口在哪台"（复数事实）用了两个不同的事实源。二者必须由同一个事实源决定。

- 目标 == 本机 → 同机后门；目标 != 本机 → 跨机中继。
- **持有过该对话窗口 = 它确实是浏览器执行端**，即便此刻离线也据此判跨机；在线与否交给离线徽标表达，不能因为对端离线就退回"同机"这个错误结论。
- **不明确**（多台在线、未绑定、且该对话还没有任何窗口）→ 不猜：本机有浏览器能力就留在本机（用户仍可手动浏览，开出来的窗口会立刻让第 2 条命中本机），否则才指向唯一的在线浏览器执行端。与 agent 侧"多台在线必须先 `select_default_executor`"一致。
- **用户的显式选择即便设备不在注册表也要尊重**（本机 core 未注册、远端已注销等）；静默忽略会让"点了本机没反应"——自动判定会因为"本机没有该对话的窗口"立刻把目标推回远端。

绑定值由前端从会话 meta 读取（`ChatConversationPanel.readConvDefaultDeviceId` → `CobrowserPane` 的 `boundDeviceId` prop），服务端 GET 会话时已镜像下发，无需新增接口。

### 标签条是两层：先选设备，再选该设备上的窗口

```
[本机 6] [XENO-PC 2]        ← 设备分组行（仅当对话跨机器有窗口时出现）
 前馈GS │ Flops短信 │ …      ← 只列**当前所选设备**的窗口
```

一个标签条不可能同时是"本机实时列表"和"远端列表"。早期把远端窗口作为对等条目混进本机标签条，等于让一次点击同时承担"切设备"和"切标签"两个语义，内容区与选中态必然各说各话。拆成两层后，标签条永远只表示当前所选设备的窗口，与内容区显示的机器严格一致，**矛盾态从结构上不可构造**。

> 实现注意：切换设备时必须立刻清空上一台的 `tabs`。两台机器的 objectId 各自独立，留着旧列表会让"实时/影子"判断张冠李戴。

## 十四、窗口状态的服务端持久化（已实现）

注册表原先是各台主进程的纯内存，后果是跨设备互不可见、重启即失忆。现增加一层**元数据镜像**。

### 存储（Redis，`backend/tools/cobrowser_store.py`）

权威副本在 `win` 键，`conv`/`exec` 是纯索引（Set），避免同一记录在多个对话下重复落地：

- `cobrowser:win:{uid}:{wid}` → JSON 窗口记录（权威）
- `cobrowser:conv:{uid}:{cid}` → Set[window_id]（对话 → 窗口）
- `cobrowser:exec:{uid}:{eid}` → Set[window_id]（执行端 → 窗口，供显式对账）

`window_id` 由执行端命名空间化为 `{executorId}:{objectId}`。`objectId` 本身已是全局唯一的随机串，
前缀保留是为了服务端按执行端索引与日志可读性。记录 30 天 TTL，每次写入刷新。

**落服务端的是 object，不是 session**：归属 + url/title 这层元数据。session 实例不出宿主进程，
它的存活性也不落库（第三节）。

> 注意：`redis_client_user` 是 `decode_responses=False`，`smembers` 返回 `set[bytes]`。
> 存储层的 `_s()` 必须解码 bytes，否则 `str(b"win-1")` 得到 `"b'win-1'"`，索引全部对不上。

### 通路

- **上行**：主进程 `browserView.js` 的 serverSync —— 窗口创建/导航/share/unshare/显式关闭时打标，
  **800ms 防抖合并**（一次导航会连打 `did-start/stop-loading`、`page-title-updated` 等多枪）后
  `POST /api/cobrowser/windows/sync`。凭据（server base + token）随 `env.identify` 由渲染层注入——
  主进程自身没有用户 token，与 `executorId` 同一注入点。
- **UI 直写**（第十五节，与上行并列的另一条写入面）：`POST /windows/open`、`POST /windows/close`、
  `POST /windows/reorder`。写的都是「标签成员关系与次序」这层**对话级**的事实——它不属于任何
  一台执行端，单台机器既看不到全貌也无权替别人决定。
- **下行**：`GET /api/cobrowser/windows?conversation_id=` （对话 → 窗口）、
  `GET /api/cobrowser/windows/{window_id}`（窗口 → 对话，反查）、
  `GET /api/cobrowser/executor_windows?executor_id=`（执行端 → 它名下 window_id 全集，**跨对话**，
  供实体对账；路径刻意不挂在 `/windows/` 下，那里有 `{window_id:path}` 这个 catch-all 会撞上）。
  主进程侧的读取通路是
  `fetchConvRecords`（与 `postSync` 对称），**3s 超时**，拿不到就退回新建，绝不让 agent 的工具
  调用挂在网络上；带 **30s 负缓存**（只缓存"查不到"与"查询失败"——查到记录必然紧跟一次恢复，
  之后就走不回这条冷路径了。没有它的话，一个从没开过浏览器的对话里 agent 每条命令都要白等
  一次往返，离线时是满 3 秒）。

### 影子标签 = object 有记录、但当前无活 session

`WebContentsView` 物理上只能在它自己的 executor 机器上存在。标签条里的每一项都是一个 object，
按有没有活 session 分两种呈现：

| 呈现 | 含义 | 点击行为 |
|---|---|---|
| 实时标签（实线） | 当前所选设备上的活 session | 切换/操作，完全可驱动 |
| 影子标签（虚线 + ↻） | 服务端有记录、该设备上却没有活 session（多为进程重启后遗留） | **就地恢复**：按记录的 URL + objectId 重新绑定一个 session（走 `ensureSession`，1:1 复用） |

影子标签**只列当前所选设备的**——别的设备的窗口归它自己的分组（第十三节），不混进来。

**惰性而非自动恢复**是刻意的：启动即自动重开 N 个页面会静默发起一堆网络请求、触发登录/弹窗/
自动播放，不该是默认行为。

### agent 命中无窗口的对话：按记录恢复，不凭空造

`ensureActiveWindow` 在对话一个活 session 都没有时（进程重启过、被 idle-GC 回收过），**先查服务端
记录恢复**：取最近更新的一条，按其 `url` + **原 `owner_conversation_id`** 走 `ensureSession` 重新
绑定；查不到记录才新建 `HOME_URL`。

- 用原 owner 而非当前对话，是因为归属是 object 的固有属性，不能被「这次恰好是谁恢复了它」改写。
- 只恢复**一条**：批量重开 N 页同样会触发一堆请求与登录弹窗。其余留作影子标签，由 agent
  （`tab.list` 能看到）或用户按需恢复。
- 旧实现直接 `createWindow(HOME_URL)`：agent 上一轮开的页面、登录态、滚动位置全没了，却拿到
  一个"看起来正常"的空白窗口——**静默换工作台**，比报错难查得多。

### 生命周期：什么时候删记录

这是本期最容易写错的一处，`destroyWindow(wid, {forget})` 显式区分：

- `forget=true`（**agent 的显式关闭**：`tab.close`、`window.unshare` 掉最后一个引用）→ 连服务端
  记录一起删。
- `forget=false`（**隐式回收**：应用退出 `destroyAll`、idle-TTL GC、`window.reap`、
  `reconcileEntities`）→ 只回收本机原生资源（session），**object 记录保留**。默认即 false——
  应用退出走的正是 `destroyAll`，若默认删记录，退出即清空，"重启可恢复"就是空话。
  （注：面板卸载已**不再**销毁任何资源，见第六节，因此不在此列。）
- **用户点 ×** 不走上面任何一条：记录由 UI 直接让服务端删，实体再单独回收（第十五节）。
- 对话永久删除 → `server.py::delete_conversation` 调 `clear_conversation`：只属于该对话的窗口整条
  删除，被其它对话共享的只摘引用并把 owner 顺位移交。

另注：`replace_executor_windows`（全量对账，`/windows/sync` 的 `full_reconcile` 分支）**没有任何
执行端调用方**，端点保留给显式修复场景。执行端侧那个对称的 `reconcileSync` 已删除：它方向是反的
（实体权威、meta 向实体看齐），与第十五节的模型正相反，留着早晚有人顺手接上——一接就会把
"离线期间在别的设备上开的标签"和"本机还没恢复出 session 的影子标签"整批删掉。

### 与浏览器分区的关系（别误解）

同步的是**元数据**（归属/URL/标题），**不含 cookie/登录态**——后者在执行端本机磁盘的
`persist:flopsbrowser` 分区里，不出这台机器。因此：

- 同机重启恢复窗口 → 分区还在 → **登录态保留**；
- 同机换一个对话打开 → 同一个分区 → **登录态照样在**（这正是取消 per-conversation 分区要解决的）；
- 换一台设备看到同一条记录、在那台机器上打开 → 那是**另一台机器的分区**，需要重新登录。

跨设备"看到"的是"这个对话开过什么"，不是"把登录好的会话搬过去"。

## 十五、标签的开与关：meta 先行，实体最终一致

前面十六节讲的是"窗口是什么、活在哪、谁能碰"。这一节只讲一件事：**用户点「＋」和点「×」时，
到底谁先动。**

### 病灶：标签条曾是"某台执行端内存"的投影

改造前，开/关标签都要那台执行端在场：点 × → `sendCmd("tab.close")` 中继到执行端 →
`detachWindowFromConv` → `destroyWindow({forget:true})` → 由**它**回头删服务端记录。于是：

- **执行端离线就关不掉标签**。记录删不掉，标签永远挂在标签条上，刷新不掉、重启也不掉
  （记录在服务端），用户没有任何办法把它弄走。
- 「关闭 vs 取消共享」的判定落在执行端，而它只有自己内存里那份 `sharedWith`，跨设备时不完整。
- 同一个"关掉"分裂成三条实现路径（本机活 session / 远端中继 / 影子标签删记录），三条路的失败
  模式各不相同，修好一条不等于修好另外两条。

### 模型：标签条 = 对话 meta 的即时投影

**标签的成员关系是对话的属性，不是某台机器的属性。** 因此：

- **开/关 = UI 直接写服务端 meta**（`POST /windows/open` / `/close`），立刻生效、立刻反映在所有
  设备的标签条上，**与执行端在不在线无关**；
- **实体（`WebContentsView`）向 meta 看齐**，两个方向：
  - **多退**：meta 里没有的实体 → 销毁（`reconcileEntities`，60s 一轮）；
  - **少补**：meta 里有而本机没有的 → **不批量补**。开标签时服务端顺手推一条 `tab.new`（在线才
    收得到），错过就降级成影子标签，用户点一下（或 agent 引用到）再恢复。批量重开一台机器上的
    全部记录会静默发一堆请求、触发一片登录弹窗。

### 权威边界（三条，别混用）

| 事实 | 权威 | 理由 |
|---|---|---|
| **标签成员关系**（这个对话有哪些标签、次序） | **服务端 meta** | 对话级、跨执行端，单台机器看不到全貌 |
| **视图态**（`activeWindowId` / `agentWindowId` / `followAgent` / 显隐 / 锚点） | **执行端本机** | 天然是本机的、per-对话的呈现状态，落库只会立刻陈旧 |
| **实体存活**（哪个 `WebContentsView` 还活着） | **执行端**，但由 meta 驱动对账 | 资源在它手里，只有它答得了"还在不在"；但"该不该在"由 meta 说了算 |

### 关：`POST /windows/close` → best-effort `window.reap`

1. UI 对**任何**标签（本机实时 / 远端 / 影子）都只发这一条 `POST /windows/close`；
2. 服务端 `close_window` 做**唯一一次**归属判定：还有别的对话引用 → `unshared`（只摘本对话这条
   引用，owner 必要时顺位移交，**实体留着**）；没有了 → `removed`（记录整条删）；
3. UI 只在 `removed` 时补一条 `window.reap` 给那台执行端（只销毁实体、**不碰 meta**，
   因此用 `forget:false`）。这条命令失败/超时/机器离线都无所谓——60s 对账会兜底。

**关闭墓碑**（`closedTombstonesRef`）：记录的死总是早于实体的死（`unshared` 时实体根本不死），
中间那段窗口里 `allTabs` 第二趟会看到"本机活着、服务端没有"，按"刚开还没同步"把它重新 push
回列表——关掉的标签闪回来。判据不能是"等实体死"（曾试过等 reap 最多 2.5 秒，盖不住：unshared /
403 / 无 executorId 这几条压根不回收实体，reap 的 HTTP 响应又常常先于主进程的状态广播到达），
而应该是**"这条记录是我自己删的"**：服务端确认后立墓碑，第二趟见墓碑直接跳过。两个作废口：
① 该 gid 又出现在**比关闭更新**的服务端快照里（旧快照不算，否则关闭前发出的那拍轮询会把它变
回来）；② 120s TTL 兜底，防止实体万一永不消亡时墓碑把一个真实存在的窗口永久藏起来。

**回落语义：左邻优先。** 关掉的若正是当前选中那一格，视图落到它**左边最近的那个可就地顶上的
标签**——与开标签的方向对称（新标签开在当前标签右边，父 → 子），所以关掉子标签就回到父标签，
而不是被甩回整串的最左端。两层各算各的，但权威在 UI：

- **UI（`pickFallbackTab`）**：按标签条**看到的顺序**（`allTabs`：sort_key / 拖拽序，且混着多台
  执行端的标签）向左找第一个 `isCurrentDevice` 的，没有再向右找；批量关闭时排除同一批里的
  其它标签。**不要求它此刻有活实体**——用户心智里标签就是标签，"背后的 `WebContentsView` 建没
  建出来"是实现细节，不该让左邻在视觉上被跳过去；落到影子标签就**就地恢复实体**（`window.reap`
  带上 `activateAfterUrl`/`activateAfterOwner`，执行端按原 objectId + 原 url 走 `ensureSession`，
  与点影子标签同一套）。这是用户显式动作的直接延续，与他手点那一格等价。
  远端标签仍然不算——选中它意味着**切设备**，那是另一个量级的动作。
  结果随 `window.reap` 的 `activateAfter` 一起下发。
- **执行端（`fallbackActiveWindowId`）**：UI 没给目标时（agent `tab.close` / idle GC /
  `pruneDeadWindows` / 崩溃清理这些根本没有 UI 参与的路径）按本机 `windowIds` 的位置兜底，
  但**先在左侧找有活 session 的**，都没有才退回位置上的左邻。与 UI 那条的差异是刻意的：
  执行端手里没有服务端记录，对一个只剩 object 的标签，它自己恢复只能退化成 `HOME_URL`
  （见 `ensureActiveWindow`），等于把用户的页面换成一张空白页；能带着正确 url 恢复的只有 UI。
  `window.reap` 里**先落位（必要时先恢复）再销毁**，`destroyWindow` 只在 `activeWindowId` 恰好是
  被销毁那个时才自己挑，于是不会先跳到别处再跳回来，也只广播一次。

`agentWindowId` 不参与这套挑选：它指着被关窗口时置 `null`（= 回落视图那一个，既有语义），
指着别的窗口时**一个字都不动**——agent 可能正在那儿填表单。

### 开：`POST /windows/open` → 服务端 fire-and-forget 推 `tab.new`

1. UI 先验**在线**（离线就拦住不发——meta 先行意味着记录照样写得成功，但用户点「＋」要的是一个
   *能用*的页面，不是一个影子）；
2. 服务端分配 `win-<16hex>`（与执行端 `newWindowObjectId` 同形制）、写下三键记录、**返回记录本身**；
3. 服务端随后 fire-and-forget 推一条 `tab.new`（带同一个 `window_id`）给那台执行端，
   它走 `ensureSession` 按这个 object id 绑 session——于是实体与记录天生是同一条 tab-object，
   不需要任何 id 转译或事后认领。推不到就是个影子标签，不影响本次成功；
4. UI 侧 `pendingOpen` 乐观占位（`justClosed` 的对偶）：占位就是服务端回的那条记录，标签条当场
   多一格，实体到位后原地从虚线变实线，不会多出一格。

### `reconcileEntities` 的三道门（少一道都会误杀）

| 门 | 判据 | 挡住的事故 |
|---|---|---|
| ① 拉取失败整轮跳过 | `fetchExecutorWindowIds()` 返回 `null` ≠ 返回 `[]` | 断网时"meta 说你没有窗口"根本不成立，混同两者 = 断网即全杀 |
| ② destroy-only | 只按"逐个实体在不在集合里"判，没有任何"集合空则全删"分支 | 真正要防的是**假空集**，由门 ① 挡住；真空集（这台机器上的标签确实都被关了）本就该全销毁 |
| ③ 时序门 | `_syncedAt > 0` 且 `_syncedAt < pullStartedAt` 且 `now - createdAt > 8s` | 杀掉"刚建出来、meta 还没来得及知道"的窗口：没上报成功过的（离线期间建的）不参与；上报发生在本次拉取之后的，这份快照本就看不见它；再叠一个 8s 宽限覆盖 800ms 防抖 + 网络往返 |

`_syncedAt` 是"服务端确认收下过这条记录"的时刻，只在 `flushSync` 拿到 ACK 时回写——它是门 ③ 的
唯一凭据，也是这套对账敢下手的全部底气。

### 已知的不对称（有意留下）

- **agent 的 `tab.close` 仍走执行端本地判定**（`detachWindowFromConv`）。对"实体活在本机"的窗口，
  本机的 `sharedWith` 就是完整的，判定不会错；agent 也只能操作它够得着的窗口。UI 那条路才必须
  上服务端——它要关的可能是一台离线机器上、自己从没见过的窗口。
- **窗口列表下行仍是 15s 轮询**：别的设备开/关标签，本机最多 15s 后才看到（第十七节第 2 条）。
  meta 先行让写入即时了，读取的即时化是另一件事。

## 十六、legacy 记录清理：一次性脚本，不是常驻机制

早期的 `win-N` 自增 ID 记录（第二节）已无法与任何活 session 对应，只会当僵尸影子挂在标签条上。

**代码里没有任何常驻的 legacy 清理路径**——不在读路径惰性删、不在执行端上线时扫。这是刻意的：
一次性的数据订正不该固化成永久代码，否则每次读都要为一个早晚归零的历史包袱付出判断成本。

清理入口只有 `backend/scripts/purge_legacy_cobrowser.py`：

```bash
python3 backend/scripts/purge_legacy_cobrowser.py           # 预览（默认）
python3 backend/scripts/purge_legacy_cobrowser.py --apply   # 执行
```

**默认 dry-run，必须显式 `--apply`**——全局删除脚本误跑的代价不对称。安全边界：只删 objectId 段
匹配 `^win-\d+$` 的；用 `SCAN` 游标不用 `KEYS`（后者阻塞 Redis）；记录键 + `conv` 索引 + `exec`
索引三处一并清；索引里的悬挂 legacy 引用（记录键已过期而索引还留着）也扫掉；不碰任何非
`cobrowser:` 前缀的键。

运行时仅保留 `isLegacyWindowId` 作为**正确性防护**（旧格式 ID 不可复用为 object 身份），它不做
任何清理动作。

## 十七、遗留 / 后续项

1. 跨机中继升级为 CDP screencast 推流 + WS 长连（更高帧率/更低带宽），替代当前轮询-RPC。
2. 窗口列表下行目前是 15s 轮询（`CobrowserPane`），另一端开窗口最多 15s 后可见；可后续走既有推送通道即时化。
3. 影子标签的恢复只还原 URL，不还原滚动位置/表单态/历史栈（`WebContentsView` 无法跨进程迁移）。
4. `ensureActiveWindow` 只自动恢复最近一条；若 agent 上一轮开了多个页面协同工作，其余需它自己
   `tab.list` 看到影子后按需恢复。
5. `IDLE_TTL_MS` 的 2 小时是工程判断而非实测值（第十一节已列权衡）；有 env 旋钮，实际用下来
   不合适直接调，不必改代码。

## 十八、外壳拦下的键盘快捷键（`before-input-event`）

网页里的按键默认全被页面自己吃掉，主进程收不到；反过来，页面**不吃**的组合键会落到应用菜单的 role 上，
而 `reload` / `forceReload` / `toggleDevTools` 这些 role 作用在"焦点所在的 BrowserWindow"——也就是外壳
（React UI）自己，不是焦点所在的 `WebContentsView`（实测：焦点在网页 view 里时 `forceReload` role 触发的是
外壳的 `did-start-loading`，网页纹丝不动）。所以浏览器外壳该管的键一律在 `before-input-event` 里截：
事件来自哪个 webContents 就作用在哪一页，`preventDefault` 连同菜单加速键一起挡下。**不用 `globalShortcut`**
（全局抢占，应用没聚焦也吃键）。

| 组合键（mac / 其它） | 作用 | 挂在哪些 webContents 上 |
|---|---|---|
| F12 · ⌥⌘I / Ctrl+Shift+I | 开/关**这一页**的内嵌 devtools | 网页 view；外壳（屏幕上有内嵌网页时兜底） |
| ⌘⌃← / ⌘⌃→ · Ctrl+Alt+←/→ | 工作区扁平 tab 导航（转发渲染层决定往哪走） | 网页 view |
| ⌘R · Ctrl+R / F5 | 刷新**这一页** | 网页 view；chrome view；外壳（屏幕上有内嵌网页时兜底） |
| ⇧⌘R · Ctrl+Shift+R / Ctrl+F5 / Shift+F5 | 强制刷新（忽略缓存，`reloadIgnoringCache`） | 同上 |

刷新只动网页 view 的 webContents（`reloadPage`）：chrome view / 设备外壳 / devtools 都是我们自己的常驻 UI 页，
任何入口都不刷它们。外壳兜底那份只在 `presentedWindow()` 存在时拦——屏幕上没有内嵌网页时，⌘R 仍是应用菜单
那条「重新加载」（刷外壳自己，「清除界面布局缓存」的提示语指的就是它）。

同一动作的其它入口：工具条刷新按钮（⇧点击＝强制刷新）走 `navigate {action:"reload", ignore_cache}` 命令，
本机/跨机同一通路（中继白名单按命令名放行，`args` 原样透传，不必另加命令）；网页右键菜单「重新加载 /
强制重新加载（忽略缓存）」直调 `reloadPage`。


## 十九、帧推流：`Page.startScreencast` + 投屏宿主窗口

跨机看画面原先是 `frame.grab` 定时轮询（180ms 一发）。真正的瓶颈**不是那个间隔**，是执行端抓帧——
实测数据（本机 macOS，Electron 40，1200×800 动画页）：

| 场景 | 单帧耗时 | 体积 |
|---|---|---|
| `Page.captureScreenshot`，view 在屏（被合成） | ~75ms | JPEG q50 ≈ 32.6KB |
| `Page.captureScreenshot`，**view 隐藏**（跨机时的常态） | **~1075ms** | 同上 |
| `Page.startScreencast`，view 被合成 | ~11ms（92fps） | JPEG q60 ≈ **9.2KB** |

即：远端看画面时执行端本机并没有显示这个网页，`WebContentsView` 处于隐藏态、**不被合成**，
Chromium 每次截图都等不到新合成帧、走"强制取一帧"的慢路，于是上限约 **0.9fps**——与轮询间隔无关。

### 为什么要有"投屏宿主窗口"

隐藏的 view 不被合成，`startScreencast` 同样一帧都不推（实测只收到首帧，之后 2s 零帧）。实测过的
隐藏形态与结果：

| 形态 | screencast 帧率 |
|---|---|
| `view.setVisible(false)` | 0.5fps（只有首帧） |
| view 可见但 bounds 挪到 `-10000`（现行隐藏做法） | 0.5fps |
| view 可见但 bounds 在窗口内容区之外（`y=2000`） | 0.5fps |
| `BrowserWindow.hide()` / 最小化 | 0.5fps |
| view 被另一个 view **完全盖住** | 92fps ✅ |
| **整个 BrowserWindow 挪到桌面之外**（`x=-12000`，`showInactive`） | 92fps ✅ |

取最后一种：`ensureCastHostWindow()` 开一个 `showInactive`、`focusable:false`、`skipTaskbar` 的窗口，
常驻桌面之外；`frame.start` 时把被观看、而本机又没上屏的 view **reparent** 进去（实测 0ms，
webContents 不重建、URL 与页面 JS 状态原样），`frame.stop` / 上屏 / 窗口销毁时接回主窗口。
`applyBounds` 是布局单一出口，这两步收在它的循环开头，避免和隐藏逻辑打架。

**main.js 两处要排除它**（`browserView.isCastHostWindow`）：「隐藏所有窗口到后台」不能 hide 它
（整窗隐藏＝掐断远端画面），「有没有可见窗口」不能算它（它不代表用户开着界面）。

### 背压：懒 ack

CDP 规定未 ack 的 screencast 帧最多 3 张（实测正是 3 张后停推、补 ack 立刻恢复）。我们**只在帧被
取走时才 ack**，于是 Chromium 的产帧速率自动收敛到观看端的消费速率——看得慢就编得少，省的是执行端
CPU。取走时只要最新那张，被跳过的旧帧一并 ack（它们已过期，ack 只为放开在途窗口）。
`everyNthFrame` 保持 1：固定降帧看起来是一卡一卡的，节流交给懒 ack。

静止页面不产生合成帧 → 3s 只推 1 帧，**不动的页面带宽几乎为零**（老轮询是不管页面动不动都 5fps×32KB）。

### 为什么下行仍是长轮询而不是服务端推

帧要穿「执行端主进程 → core → server → 查看端」四跳，每一跳都得新开推送通路（主进程→core 的
本地桥是 `POST /exec` 请求-响应，core→server 有现成 WS 上行，server→查看端则要新开端点）。而
**抓帧+编码这个大头已经被 screencast 消掉了**，剩下的只是一次往返。`frame.next` 长轮询复用现成的
中继通路——鉴权、白名单、超时语义全不动，**服务端一行不改、不用重新部署**，查看端并发 2 条
（`timeout_ms=400`）即可连续出帧；乱序到达按 `seq` 丢旧帧。

**下一步**（真正的推送）选型：executor→server 走**现有的 executor WS**（`/api/ws/executor`），
不新开连接——`backend/agent/tools/file_stream.py` 已经在那条 WS 上跑大流量（per-transfer 信用 +
`maxsize=6` 有界队列，保证共享接收端不被拖住），帧流照抄这套即可；server→查看端新开一条
`/api/ws/cobrowser`，对标 `/api/ws/terminal`（一条流一个连接、不落库、不进对话消息历史）。
**不要**复用聊天 SSE：那是 per-run 的消息流，把帧塞进去会污染对话历史且无法多观看者分发。

### 自适应画质（档位表）

真实网页一帧很贵：实测 Wikipedia 持续滚动、1440x900 视口、1600 宽 q55 → **161KB/帧**，13fps 就是 17Mbps，
公网上的执行端上行吃不下。而静止页面 3s 只产 1 帧——**"贵"只发生在运动的那几秒，正好是人眼对清晰度最不敏感的那几秒**。

**档位是一张实测排好序的 (scale, quality) 表**，不是两个独立旋钮。实测同一张页面：

| 质量轴（宽固定 1600） | 每帧 | | 尺寸轴（质量固定 55） | 每帧 |
|---|---|---|---|---|
| q70 | 196 KB | | 1.0 | 161 KB |
| q55 | 162 KB | | **0.7** | **96 KB（−41%）** |
| q40 | 138 KB | | 0.5 | 55 KB（−66%） |
| q20 | 96 KB | | 0.4 | 37 KB（−77%） |

**一个 scale 档（−41%）比 quality 从 70 砍到 20（−51%，而且糊得没法看）还管用。**
最初照搬 HoloViewerPy 的"先降质量、到底再降尺寸"，实测 5Mbps 链路下降了两档、每帧 161.3KB → 160.4KB，
等于没降——步数全浪费在弱杠杆上。现在直接按实测字节数排表（`FRAME_LADDER`）。

**判据不是丢帧率。** HoloViewerPy 那套是推送式：发送端自顾自按 30fps 发，客户端跟不上就丢，丢帧率真实
反映拥塞。我们是拉取式 + 懒 ack，**产帧速率被 ack 节奏限制成等于消费速率**，跟不上时 Chromium 干脆不产
那些帧，`skipped` 恒等于 0（实测：滚动 8s、101 帧，档位一步没动）——自己的背压把信号吃掉了。

改用查看端实测的 `transportMs` = 一次往返耗时 − 执行端为等新帧阻塞的时间（`waitMs` 随回包带下去）。
**必须扣掉 waitMs**，否则长轮询在静止页上等满 400ms 会被当成"网络慢"。并发 2 条取帧 → 达成帧间隔
≈ `transportMs/2`，于是阈值直接表达目标帧率：>170ms（<12fps）降档、<70ms（>28fps）升档；
超阈值两倍一次降两档（掉得快、回得慢）。静止超过 1.2s 则逐档升回——停下来就该看清楚。

实测（真实网页持续滚动 8s，注入实测 RTT 38ms，模拟链路带宽）：

| 链路 | 改前（固定 q55/1600） | 改后（自适应） |
|---|---|---|
| 不限（回环） | 12.0 fps / 164.5KB | 11.7 fps / 164.5KB —— **不动档，正确** |
| 10 Mbps | 10.5 fps / 161.8KB | **12.0 fps** / **104.1KB** |
| 5 Mbps | 6.4 fps / 161.5KB | **10.7 fps（+67%）** / **67KB（−59%）** |

静止后 6s 内档位逐级升回顶档（s0.5q55 → s0.7q40 → s0.7q55 → s1q55）。

### 输入延迟：等待者"哑弹"曾吃掉三分之二

画面流畅度（帧率）与**操作延迟**（点下去到看见变化）是两件事，后者单独测过：测试页点击即整屏变黑，
查看端解码后按像素判定"真的变了"，两端时间戳分段归因。

曾有一个 bug 专打这条路：`takeFrame` 的等待者超时自行了结后**没有从 `st.waiters` 里摘掉**，留下一枚
哑弹。新帧到达时 `onScreencastFrame` 做 `waiters.shift()` 正好弹出哑弹，调用无副作用，**真正在等的那条
取帧连接没被叫醒**，这一帧只能干等到它自己 400ms 超时。页面越静止，哑弹攒得越多——而"页面静止"正是
用户将要点击的那一刻。实测（静止页面、点击）：

| 链路 | 修复前 total | 修复后 total | 其中"产帧→被取走" |
|---|---|---|---|
| 理想（0ms RTT） | 98ms | **36ms** | 66ms → **0ms** |
| 40ms RTT | 142ms | **76ms** | 68ms → **0ms** |

页面**持续动**时这个 bug 几乎不显形（空窗 4ms vs 5ms，total 99ms vs 90ms）——因为取帧连接很少超时，
哑弹攒不起来。它专门惩罚"静止很久之后的第一次操作"，也就是人感知最强的那一次。

修复后的分段（40ms 链路、静止页面）：上行 22ms + 页面自身重绘 26ms + 抓帧 6ms + 空窗 0ms + 下行 21ms
= 76ms，而架构理论下限是 RTT 40 + 重绘 26 + 抓帧 6 ≈ 72ms，**我们代码里只剩 ~4ms 余量**。

因此**改推送对输入延迟没有价值**：实测 WS 推送 95ms，并不优于长轮询修复后的 76ms——空窗已经是 0，
推送没有东西可以消除。（上一轮在**吞吐**维度测到的 +12% 仍然成立，两者不矛盾：推送省的是并发窗口与
空转请求，不是这条关键路径。）

### 兼容与回收

- 老执行端的中继白名单里没有 `frame.*`，会回 `relay: command not allowed`；查看端据此**自动回落**到
  `frame.grab` 轮询（`legacy` 分支），跨版本不白屏。
- 看门狗：`FRAME_STREAM_IDLE_MS`（6s）内没人来取帧就自动停流、把 view 接回主窗口——面板关了、
  切走了、网断了都兜得住，不会留一个常驻合成的窗口白烧 GPU。
- 切标签 / 跟随 agent 换窗口：`frame.next` 每次都对齐该对话**当前活动窗口**，旧窗口上的流就地停掉。

## 二十、默认页

默认页是窗口模型的显式例外：meta 保存 `special: "newtab"`、空 `executor_id`、不带设备前缀的
`newtab-<16hex>` ID 和 `flops://newtab`。它属于对话，不属于执行端；同一台执行端上仍由
`ensureSession` 保证同一 ID 至多一个实体，不同设备各建自己的实体，输入、主题、焦点互不干扰。

- **创建**：UI「＋」和 agent 新开默认页均先写 `windows/open`，不传设备 ID；服务端不向任一
  执行端推 `tab.new`。查看端进入或点击时才在自己的本机执行端恢复，重复读取不重复建实体。
- **标签与路由**：`groupWindowsByExecutor` 跳过默认页；标签条通过 `special` 识别，使用完整的
  `globalId` 匹配本机实体，不拼设备前缀，不显示运行设备。查看端点击它切回本机，不借用远端。
  远端的 `conversation.activate` 带 `includeDefaultPages:false`，不会为远端查看额外创建默认页。
  抓帧/推流对默认页返回空画面；若远端选中了默认页，查看端切回自己的副本，不共享其输入。
- **导航**：搜索、地址栏输入或 agent 导航采用“新建普通页 + 仅消费本机默认页副本”。
  默认页表单通过 `window.open` 请求主进程，`openFromNewtab` 先创建本机普通结果标签，再回收
  本机默认页实体（`forget:false`），不删除、改写共同 meta。另一台设备仍保留自己的默认页；
  结果网页按普通跨设备标签规则出现。`will-navigate` 同时兼容旧 HTML 的同页导航。
  已消费 ID 按执行端保存在本机 local-settings，随既有 `get_state`/状态广播传给查看端。
  标签条、影子列表、空态/最后标签关闭判断都排除本机已消费默认页；读取另一台的帧不会覆盖
  本机消费状态。原生 IPC 若来自旧主进程（缺少消费字段），按“没有消费记录”兼容，不能把
  未就绪误当作隐藏所有默认页；等待期间仍显示已有标签。新版主进程身份尚未注入时等待广播，
  `env.identify` 到位后会实际回收身份注入前误恢复的已消费实体，再发布一致的标签/活动视图。
  执行端恢复与 `tab.new` 也拒绝复活旧 ID，重启后依然生效。
  点击“＋”产生全新 ID，不受旧消费记录影响。此状态不写服务器、不增加中继命令。
- **同步与回收**：默认页副本不向 `windows/sync` 上报 URL、标题或设备；服务端拒收默认页副本
  的 upsert/removed。`env.identify` 也不回填设备。服务端单独维护 `cobrowser:newtabs:{uid}` 索引，
  将有效默认页 ID 加入每个执行端的保留集合，执行端全量对账不拥有这个索引。
- **关闭**：任一端显式关闭就是关闭共同标签（服务端仍负责 close/unshare 判定）。关闭端顺手
  reap 本地实体；其他端在后续 meta 轮询看到标签消失，实体最长在下一次 60s 对账时回收，离线端
  重连后收敛。单个副本的 GC/退出不会删 meta。Agent 的 `tab.close` 同样走服务端关闭路径。
- **不可用与兼容**：本机执行端不可用时，桌面标签保留并提示本机不可用；不自动远端渲染。
  无 Electron bridge 的环境沿用「需在 FlopsDesktop 运行」占位。旧的 `flops://newtab` 记录在
  读取对话列表时以 Redis WATCH/MULTI 原子迁移：替换成稳定无设备 ID，保留创建时间、排序和
  对话关系，移除旧执行端索引。旧 ID 的迁移标记阻止迟到同步复活记录，兼容旧 UI 的关闭与排序。
  执行端后续对账回收旧实体；迁移宽限期内，URL 仍为默认页的旧实体也不能输出远端画面或接受
  `input.*`。输入不再隐式创建窗口，携带 windowId 时还会拒绝已经切换窗口的迟到输入。
  标签路由忽略旧默认页 URL 的设备归属，迁移后选择本地副本；切换未完成时不发送画布输入。
  先升级服务端，再升级桌面端；仅重启客户端不会迁移旧服务端记录。

页面是网页 WebContentsView 中的独立 HTML，无外部资源、无外壳 bundle。开发环境直接读
`bridge/cobrowser-home.html`（外壳仍可跑 localhost:4000），webpack 同时生成
`dist/cobrowser-home.html` 供打包环境加载。逻辑 URL 只在执行端导航边界解析为本机文件路径。
两种环境都离线可显示已加载的页面；新建 meta 和命令通路仍需服务端。`prefers-color-scheme`
跟随 Electron 的 `nativeTheme.themeSource`。未新增中继命令，继续使用白名单已有的命令与参数。

### 最后一个标签与模式退出

用户在当前界面关闭最后一个标签（含批量关闭、本机、远端、影子）时，只有关闭请求成功且
重新读取 meta 确认无剩余标签，才调用现有 `onClosePane` 退出模式；并发新建或关闭失败均不退出。
仍有标签时保留左邻优先回落。模式退出本身只清布局桶，不额外删除服务端窗口记录；显式关闭的
标签仍按既有服务端 close/unshare 规则处理。优先返回进入浏览器前仍有打开项的模式，否则使用
既有模式优先级回退。下次进入没有标签时显示默认页。

## 二十一、收藏夹

收藏夹是用户级资源，与对话和窗口 meta 完全分离。服务端 Redis 键
`cobrowser:bookmarks:{user_id}` 保存一份 JSON 列表，记录形状为
`{id,url,title,createdAt,updatedAt,folder}`；URL 在单用户范围内唯一，重复收藏转为编辑。
桌面端只在 `userData/cobrowser-bookmarks-<用户摘要>.json` 留按账号隔离的可替换缓存：每次成功读取服务端就整份覆盖，
因此冲突以服务端为准；离线时可读缓存，但增删改必须得到服务端确认，失败会明确反馈且不改缓存。

地址栏星标打开 chrome view 的当前页编辑模式，旁边的收藏夹按钮打开同一 chrome view 的列表模式；
搜索只在已拉取列表上按标题/URL 过滤。列表项的打开命令经本机 IPC 直接在当前 Electron 主进程创建
`WebContentsView`，不会把 URL 送给当前正在查看的远端执行端。删除前由 chrome view 二次确认。
相关命令为 `bookmarks.list/upsert/delete/open`，并同步列入执行端 relay 白名单以保证协议版本一致。

其他设备或 agent 清空标签、执行端断线或 GC 不主动切走本界面的模式：资源变化不代表当前用户
要求改变工作区。只有本界面的显式关闭动作触发退出，避免读取过程中的暂时空态打断用户。
