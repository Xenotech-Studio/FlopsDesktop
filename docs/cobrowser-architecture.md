# Cobrowser（browser use）架构设计

> 内建浏览器（browser use / Cobrowser）的架构定位、资源模型、协议通路与归属权设计。
> 本文是权威设计说明；实现散落在 `main/browserView.js`（资源宿主）、`python_core/shared/service/browser_bridge.py`（执行端桥接客户端）、`bridge/preload.js`（渲染层 IPC）、`src/components/CobrowserPane.jsx` / `BrowserPanel.jsx`（消费者 UI）、以及后端 `backend/tools/tool_defs.py` + `server.py`（Agent 工具与路由）。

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
   跨机 UI ──(IPC 本机 → server WS → executor 中继：screencast/input)──┘  ← 标准通路（待实现）
```

- **资源（Resource）**：浏览器窗口，宿主在 executor 机器的主进程。
- **消费者（Consumer）**：任何要看/操作它的实体——Agent（经回环 HTTP）、同机 UI（经 IPC 后门）、跨机 UI（经 server 中继）。
- **同机后门**：`CobrowserPane`/`BrowserPanel` → `preload(browser:command)` → 本机主进程 `execCommand` → 同一批 `WebContentsView`。
- **Agent 通路**：`local_browser_*` 工具 → server 路由到 `executor.browser` 设备 → WS `run_tool`（带 `conversation_id`）→ `python_core` → `browser_bridge.call_browser`（回环 HTTP + token）→ 主进程 `execCommand(origin=agent)` → 同一批 `WebContentsView`。

## 二、原子对象：浏览器窗口（Browser Window）

系统里真正被交互的**原子级对象是"浏览器窗口"**（一个 tab，或一个独立窗口），而不是抽象的"浏览器"、也不是"某张网页"。类比本地文件：可以打开文件、与文件交互；这里可以打开窗口、与窗口交互。

- **主动打开**：`local_browser_navigate(new_tab=true)` / UI 新建标签。
- **被动接收**：网站自身的跳转（同窗口换页）与 `window.open` / target=_blank（**新建窗口**）必须被**感知并纳入管理**——它们也是这台 executor 上真实存在的窗口资源。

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
// 窗口资源注册表（客观资源，本 executor 机器）
windows: Map<windowId, {
  id,                       // 全局唯一窗口 ID（win-N），稳定，区别于历史的 tab-N
  view, debuggerAttached,   // WebContentsView + 进程内 CDP 状态
  executorId,               // 客观归属：本机 executor id（env.identify 注入）
  ownerConversationId,      // 主观第一归属：打开它的对话
  sharedWith: Set<convId>,  // 主观多对多：额外引用它的对话
  url, title,
  passive,                  // 被动窗口（站点 window.open/新窗口）vs 主动
  createdAt, lastAgentAt,   // 生命周期
}>

// 对话视图态（消费者列，每对话一列）
convs: Map<convId, {
  windowIds: [],            // 该对话引用的窗口有序表（= 它的标签条；owner + shared）
  activeWindowId,           // 该对话列当前前台窗口
  visible, bounds,          // 该对话列的显隐 + 锚点矩形（per-conversation，互不影响）
  controlHolder,            // idle|user|agent（turn-taking）
  lastActivity,             // 生命周期（GC 判据）
}>
```

- **一个窗口 = 一个 `WebContentsView`（一个原生对象，一个位置）**。同一窗口即便被多个对话引用，**同一时刻至多被一个对话"呈现"**（该对话列可见且把它设为 active）。`applyBounds` 对每个窗口求"呈现它的那个对话"，据其 `bounds`/`visible` 定位显隐；无对话呈现则停在 `DEFAULT_HIDDEN_BOUNDS` 且不可见（保住 layout 供 agent 离屏操作）。
- **显隐/锚点是 per-conversation 的**（不是模块全局单例）——这是之前"全屏 tab 与左栏共用 view 黑屏"的根因修复：一个对话列隐藏自己绝不波及另一个对话列。

## 四、两条协议通路的鉴权

| 通路 | 谁→谁 | 传输 | 鉴权 | origin |
|---|---|---|---|---|
| Agent | python_core → 主进程 | 回环 HTTP `127.0.0.1:随机端口` | 32 hex 随机 token（`X-Flops-Browser-Token`），仅绑 loopback | `agent` |
| 同机 UI | renderer → 主进程 | Electron IPC | 无 token（依赖 `contextIsolation`+`sandbox` 的进程内信任） | `user` |

两条通路的信任模型不同但各自成立：IPC 是进程树内，HTTP 是同机跨进程需显式密钥（token 在 core 的环境变量里，同用户进程可读——因此其安全边界实质是"同机同用户"，与 IPC 拿到的默认信任等价）。命令入口据 origin 区分 **agent / user**，这是 turn-taking 唯一的身份判据。

## 五、turn-taking / 输入护盾（主进程，per-conversation）

- 每个对话列各自的 `controlHolder`（idle|user|agent）。
- Agent 变更类命令期间置 `agent` 并广播 `browser:agent-activity`；用户"接管"后置 `user`，此后 agent 命令直接返回 `user has taken over` 不执行，直至"交还"。
- `WebContentsView` 无 `setIgnoreMouseEvents`，故输入护盾用**页内覆盖层**实现（CDP 真实点击派发前后短暂开合）。
- Agent 点击/输入对目标 ref 注入瞬态高亮 + `scrollIntoView`。

## 六、生命周期

- **创建**：任一消费者（agent 或 UI）首次命中即惰性建对话视图态；窗口由 `tab.new`/`navigate` 或被动 `window.open` 创建。
- **owner 建模为对话**：窗口第一归属是打开它的对话。
- **销毁**：
  - UI 显式：`ChatConversationPanel` 卸载 / 对话删除 → `group.destroy`（`releaseConversation`）：解引用该对话的窗口，无任何对话再引用的窗口销毁其 `WebContentsView`。
  - **idle-TTL GC**：主进程周期性清扫，回收"孤儿对话"——agent 创建但无 UI 呈现、且 `lastActivity` 超过 TTL 的对话（连带其独占窗口）。解决"agent 在从未被 UI 打开的对话里用了浏览器 → 组永不回收"的泄漏。
  - 应用退出：`destroyAll`。
- **agent 会话结束显式信号**：当前无（后端不下发"某对话 agent run 结束"到执行端）。由 idle-TTL GC 兜底回收；显式信号列为后续项。

## 七、跨机（UI ≠ executor）：现状与降级

- **现状缺陷**：`CobrowserPane` 只走**本机 IPC**，驱动的是**本机**主进程的窗口组。Agent 却在**路由到的 executor 机器**上操作窗口。二者是两台机器上的两个 `WebContentsView`。`browser:state`/`agent-activity` 广播只发本机渲染层（`getMainWindow()`）。因此跨机时：agent 能看到页面（截图经 core→WS→server→LLM），**人看不到**；接管/turn-taking 作用在本机组，对 agent 用的远端组**无效**。
- **本期处理（检测 + 优雅降级）**：UI 侧比较"本机 executor id"与"该对话浏览器路由到的 executor id"；不一致时**灰化 cobrowser 列并提示**"浏览器运行在执行端 X，此界面不在同一台设备，暂无法直连显示"，**不做静默错误**（不再默默显示无关的本机空浏览器）。
- **完整跨机中继（后续）**：远端主进程经 server WS 把窗口的 CDP `Page.startScreencast` 帧中继给远端 UI 渲染到 `<canvas>`，UI 的点击/键盘转成 CDP `Input.*` 回传。代价：失去原生层叠/GPU 合成与"就是你本人的浏览器"的登录直觉，仅在跨机路径启用；同机仍走后门。

## 八、无能力优雅降级（已有，保留）

执行端不具备 `executor.browser`（非桌面/无浏览器桥）时：Agent 侧工具在能力门（`chat_toolset.py` 可见性过滤 + `server.py` 执行期校验）不暴露/拒绝；UI 侧 `browser` API 不可用时 `CobrowserPane` 显示"当前环境不支持内建浏览器"。保持不变。

## 九、现状差距 → 本次改造对照

| 差距 | 改造 |
|---|---|
| 窗口是惰性 Map 条目，非资源实体（无全局 ID、无 owner 记录、无反查） | 窗口资源注册表：`windowId` + `ownerConversationId` + `sharedWith` + 双向索引 |
| 被动窗口（站点 `window.open`/新窗口）无感知 | `setWindowOpenHandler` + `did-create-window` 纳入注册，标 `passive`，归属父窗 owner 对话 |
| 多对话共享窗口缺失（一窗只属一组） | `window.share`/`window.unshare` + `windows.forConversation`/`conversations.forWindow` |
| 生命周期：孤儿组无人回收、无 agent 结束信号 | owner=对话；`releaseConversation`；idle-TTL GC 回收孤儿对话；显式 agent-end 信号列后续 |
| 跨机 split-brain 静默 | UI 侧检测 executor id 不一致 → 灰化 + 提示；完整中继列后续 |

## 十、跨机中继（已实现：轮询-RPC 模型）

复用 cocoder 的"UI→server→executor 直连 RPC"通路（`POST /api/cocoder/*` 模式），不新增 WS 端点、不引流式反压：

- **通路**：`CobrowserPane` → `POST /api/cobrowser/exec {device_id, conversation_id, command, args}` → server `_send_run_tool_and_wait_stream(local_browser_relay, ...)` → executor `_run_local_browser_relay`（白名单命令，origin=user）→ `call_browser` → 主进程 `execCommand` → 窗口组。
- **下行帧**：`frame.grab` 用 CDP `Page.captureScreenshot(jpeg)` 抓当前活动窗口一帧（隐藏窗口也能离屏取），带 `cssW/cssH` 视口尺寸；UI ~5fps 轮询（in-flight 守卫）绘制到 `<canvas>`，并从帧结果同步标签条/接管态。
- **上行输入**：canvas 鼠标/滚轮/键盘按 `cssW/cssH` 映射成窗口 CSS 像素 → `input.click/move/scroll/key/type` → CDP `Input.*`。origin=user → turn-taking 视作用户。
- **鉴权**：复用 executor WS + token（`_cocoder_require_online_executor` 校验 `executor.browser`）；`conversation_id` 穿透命中窗口组。
- **同机不变**：`isCross=false` 仍走原生 `WebContentsView` 层叠快路径，零传输。
- **权衡/后续**：轮询帧率有往返上限（server 中转，非推流）；可后续升级为 `Page.startScreencast` 推流 + WS 长连提升帧率/降带宽；断线重连由轮询天然容错。

## 十一、生命周期回收（已实现）

- UI 显式：`ChatConversationPanel` 卸载 → `group.destroy`；对话删除 → `conversation.clearStorage`（释放 + 清该对话独立分区存储）。
- **分档 idle-TTL GC**：纯 agent 孤儿组（从未有过 UI，`hadUI=false`）短 TTL（3min）快速回收；有过 UI 但已卸载的长 TTL（30min）兜底；`uiRefs>0` 或可见的永不回收。
- **显式信号命令**：`conversation.reapIfOrphan`（relay 白名单内）供后端在"对话 agent run 结束"时下发即时回收孤儿组。**注**：为不触碰 chat_v2 内核 golden run 路径，暂未在服务器 run 生命周期内注入触发点；3min 短 TTL 已实现同等效果，服务器侧触发作为可选后续。

## 十二、每对话独立浏览器分区（已实现）

- 窗口按其 owner 对话落到 `persist:flopsbrowser:{convId}`；全局/全屏浏览器组沿用共享 `persist:flopsbrowser`。
- **登录态隔离影响**：不同对话的 cookie/localStorage 互相隔离（对话 A 登录不带到 B），换来隐私/串号隔离；代价是同一站点在不同对话各自登录一次。共享窗口沿用 owner 分区（同一 `WebContentsView` 只有一个分区）。
- **清理**：对话永久删除时 `session.fromPartition(...).clearStorageData()` 清盘；普通关闭/切走保留分区登录态供切回复用。

## 十三、跨机判定：以「对话绑定的执行端」为准（已实现）

早期判据是「本机是不是 browser executor」，有一个致命漏判：**两台桌面端都上报 `executor.browser`
时，双方都自认同机**，各自驱动各自本机的 `WebContentsView`，谁也看不到对方的窗口，且连降级提示
都不出（agent 明明在另一台上操作）。

现判据改为**该对话的浏览器会落到哪台执行端**，镜像后端 `local_*` 路由优先级
（`backend/tools/executor_routing.py::_bound_executor_id_from_conversation` + `server.py` 的
`active_device_id` 解析）：

```
显式绑定（session_default_device_id / session_default_executor_id / active_device_id …）
  > 唯一在线执行端 > 唯一注册执行端 > 不明确
```

- 目标 == 本机 → 同机后门（原生 `WebContentsView`，零传输）。
- 目标 != 本机且目标具备 `executor.browser` → **跨机中继**（第十节的轮询-RPC）。
- 目标离线 → 徽标转警示色并停止轮询，不空转。
- **不明确**（多台在线且本对话未绑定）→ 不猜：本机有浏览器能力就留在同机（用户仍可手动浏览），
  否则才指向唯一的在线浏览器执行端。与 agent 侧「多台在线必须先 `select_default_executor`」一致。

绑定值由前端从会话 meta 读取（`ChatConversationPanel.readConvDefaultDeviceId` → `CobrowserPane`
的 `boundDeviceId` prop），服务端 GET 会话时已镜像下发，无需新增接口。

## 十四、窗口状态的服务端持久化（已实现）

注册表原先是各台主进程的纯内存，后果是跨设备互不可见、重启即失忆。现增加一层**元数据镜像**。

### 存储（Redis，`backend/tools/cobrowser_store.py`）

权威副本在 `win` 键，`conv`/`exec` 是纯索引（Set），避免同一记录在多个对话下重复落地：

- `cobrowser:win:{uid}:{wid}` → JSON 窗口记录（权威）
- `cobrowser:conv:{uid}:{cid}` → Set[window_id]（对话 → 窗口）
- `cobrowser:exec:{uid}:{eid}` → Set[window_id]（执行端 → 窗口，供显式对账）

`window_id` 由执行端命名空间化为 `{executorId}:{win-N}`——主进程内序号是 per-process 的，
两台机器都会产出 `win-1`，不加前缀会在服务端互相覆盖。记录 30 天 TTL，每次写入刷新。

> 注意：`redis_client_user` 是 `decode_responses=False`，`smembers` 返回 `set[bytes]`。
> 存储层的 `_s()` 必须解码 bytes，否则 `str(b"win-1")` 得到 `"b'win-1'"`，索引全部对不上。

### 通路

- **上行**：主进程 `browserView.js` 的 serverSync —— 窗口创建/导航/share/unshare/显式关闭时打标，
  **800ms 防抖合并**（一次导航会连打 `did-start/stop-loading`、`page-title-updated` 等多枪）后
  `POST /api/cobrowser/windows/sync`。凭据（server base + token）随 `env.identify` 由渲染层注入——
  主进程自身没有用户 token，与 `executorId` 同一注入点。
- **下行**：`GET /api/cobrowser/windows?conversation_id=` （对话 → 窗口）、
  `GET /api/cobrowser/windows/{window_id}`（窗口 → 对话，反查）。

### 「看得到」≠「驱动得了」

`WebContentsView` 物理上只能在它自己的 executor 机器上存在。因此 UI 把两类东西分开呈现：

| 呈现 | 含义 | 可操作性 |
|---|---|---|
| 实时标签 | IPC/中继拿到的真活窗口 | 完全可驱动 |
| 影子标签 · 未恢复（虚线 + ↻） | 服务端有记录、属于本对话绑定的执行端，但那台机器重启后没了 | 点击**惰性重建**（就地重开该 URL） |
| 影子标签 · 远端（虚线 + ⃠） | 记录属于另一台执行端 | **只可见**，点击不动作，tooltip 说明须切换本对话默认执行端 |

**惰性而非自动恢复**是刻意的：启动即自动重开 N 个页面会静默发起一堆网络请求、触发登录/弹窗/
自动播放，不该是默认行为。

### 生命周期：什么时候删记录

这是本期最容易写错的一处，`destroyWindow(wid, {forget})` 显式区分：

- `forget=true`（**显式关闭**：`tab.close`、`window.unshare` 掉最后一个引用）→ 连服务端记录一起删。
- `forget=false`（**隐式回收**：应用退出 `destroyAll`、idle-TTL GC、面板卸载 `releaseConversation`）
  → 只回收本机原生资源，**服务端记录保留**。默认即 false——应用退出走的正是 `destroyAll`，
  若默认删记录，退出即清空，"重启可恢复"就是空话。
- 对话永久删除 → `server.py::delete_conversation` 调 `clear_conversation`：只属于该对话的窗口整条
  删除，被其它对话共享的只摘引用并把 owner 顺位移交。

另注：`replace_executor_windows`（全量对账）**刻意不在启动时调用**——新进程 `windows` 是空的，
启动即对账会把上一次会话的记录全删光，而那正是恢复要读的数据。悬挂记录由 TTL + 显式关闭 +
影子标签本身（点开即重建，本就无害）兜底。

### 与 per-conversation 分区的关系（别误解）

同步的是**元数据**（归属/URL/标题），**不含 cookie/登录态**——后者在执行端本机磁盘的
`persist:flopsbrowser:{convId}` 分区里。因此：

- 同机重启恢复窗口 → 分区还在 → **登录态保留**；
- 换一台设备看到同一条记录、在那台机器上打开 → 那是**另一份分区**，需要重新登录。

跨设备"看到"的是"这个对话开过什么"，不是"把登录好的会话搬过去"。

## 十五、遗留 / 后续项

1. 跨机中继升级为 CDP screencast 推流 + WS 长连（更高帧率/更低带宽），替代当前轮询-RPC。
2. 服务器 run 生命周期内注入 `conversation.reapIfOrphan` 触发点（当前用 3min 短 TTL 达到同等回收，未触碰 golden run 路径）。
3. 窗口列表下行目前是 15s 轮询（`CobrowserPane`），另一端开窗口最多 15s 后可见；可后续走既有推送通道即时化。
4. 影子标签的惰性重建只还原 URL，不还原滚动位置/表单态/历史栈（`WebContentsView` 无法跨进程迁移）。
