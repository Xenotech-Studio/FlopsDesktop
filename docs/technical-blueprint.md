# Flops Desktop 技术蓝图（v1）

## 1. 文档目标与背景

Flops Desktop 的核心定位不是聊天客户端，而是 Flops 的本地执行运行时（Local Runtime）。  
云端 Flops Agent 负责理解意图与规划，本地 Desktop/Headless 负责在用户设备上安全执行操作。

典型场景：
- 云端 Agent 需要在本机执行 `git clone`、安装依赖、运行测试、读取日志。
- 用户通过 GUI 或 CLI 进行授权、观察进度、介入控制（暂停/取消/重试）。

本蓝图用于统一 v1 的技术方向、边界和实现优先级，不包含具体代码实现细节。

## 2. 产品形态与原则

### 2.1 产品形态

- `flops-desktop`：`core + cli + gui`
- `flops-headless`：`core + cli`（无 GUI）

两者共享同一个 core runtime，差异仅在交互入口与分发形态。

### 2.2 架构原则

- 单一执行核心：所有系统操作只能由 core 执行。
- 双入口并列：CLI 与 GUI 同级，均通过统一 Core API 访问能力。
- 单一通信核心：GUI/CLI 禁止自行发起业务网络请求（登录、聊天、任务协商均走 Python core）。
- GUI 优先交互：v1 功能完整度以 GUI 为主，CLI 至少具备可用闭环。
- 默认跨平台：从接口层抽象 OS 差异，而非在业务层打补丁。
- 原生支持 headless：无 GUI 也可独立运行任务与云端会话。

## 3. 总体架构

## 3.1 逻辑分层

- `Core-Control`（控制面）
  - 云端通信、任务协商、会话状态、心跳与结果上报。
- `Core-Execution`（执行面）
  - 本地任务编排、系统操作执行、并发控制、取消与超时管理。
- `Interface Adapters`
  - GUI Adapter：面向 Electron 的 API 和事件订阅。
  - CLI Adapter：命令解析、输出格式化、交互式审批。
- `Infrastructure`
  - 文件系统、进程、网络、凭据、日志、更新、OS 适配器实现。

## 3.2 运行进程模型（推荐）

- 常驻进程：`flops-runtime`
  - 持有任务队列、执行状态、会话连接、审计流水。
- GUI 进程：`flops-desktop`
  - 连接 runtime，提供可视化操作与审批界面。
- CLI 命令：`flops`
  - 连接 runtime，提供命令式管理与自动化能力。

收益：
- GUI 关闭后任务仍可继续。
- CLI 和 GUI 看到同一状态，避免双状态源。
- 安全策略和审计集中治理。

### 3.3 Desktop v1 当前实现约束（macOS）

为避免后续维护时出现 Dock 图标分裂、状态栏与 Core 状态错位，Desktop v1 明确采用以下行为约束：

- **进程模型**
  - Electron 主进程承载 GUI + 状态栏（Tray）。
  - Core 为独立 runtime 进程（`flops-core`），不与 GUI 进程同生命周期。
  - 兼容启动参数 `--service` 仅用于拉起 runtime 后退出，不承担常驻 UI 能力。

- **Dock / 状态栏语义**
  - 只允许单个 Dock 应用实例（禁止通过托盘动作再拉起第二个 Electron GUI 进程）。
  - 关闭窗口后 GUI 可隐藏；状态栏用于恢复窗口。
  - 状态栏存在性与 Core 运行状态绑定：Core 不可达时应撤掉托盘图标（必要时收口退出驻留进程）。

- **快捷键与退出语义**
  - `Cmd+W` 与“关闭当前窗口”一致，仅关闭/隐藏窗口，不应默认退出整个应用栈。
  - `Cmd+Q` 允许按产品策略拦截为“关闭所有 UI、保留后台”；真正退出需显式走托盘 `Quit Flops`。
  - 托盘菜单中避免语义重复项（如同时存在 `Stop Core Service` 与 `Quit`）。

- **开机启动**
  - macOS 使用 LaunchAgent 管理开机启动。
  - LaunchAgent 目标应为 runtime 二进制（`flops-core`），而非 GUI App 进程，以减少 Dock/激活语义冲突。

## 4. 模块设计

## 4.1 Capability Registry（能力注册）

对外暴露的本地能力采用显式白名单，例如：
- `git.clone`
- `shell.run`
- `fs.read`
- `fs.write`
- `process.start`
- `process.stop`

要求：
- 每个 capability 具备输入 schema、风险等级、平台支持信息。
- 云端只能请求已注册能力，禁止任意命令直通。

## 4.1.1 Auth & Chat Core Service（登录与聊天核心服务）

定位：
- 该服务属于 Python `Core-Control`，是 GUI/CLI 共用的登录与聊天入口。
- 任何与服务端会话相关能力（登录、刷新 token、发送消息、拉取历史、流式响应）必须由该服务统一提供。

边界约束：
- GUI 与 CLI 只调用本地 Core API（如 IPC/本地 socket），不直接调用远端 HTTP/WebSocket。
- GUI 与 CLI 不持有独立鉴权逻辑，不维护分叉 token 生命周期。
- 网络重试、超时、幂等、错误映射统一在 Python core 中处理。

建议接口（示意）：
- `auth.login(credentials)`
- `auth.logout()`
- `auth.refresh()`
- `chat.send(conversation_id, message, stream=true)`
- `chat.list_conversations()`
- `chat.list_messages(conversation_id)`

## 4.2 Policy Engine（策略与授权）

职责：
- 根据能力风险等级决定是否需要用户确认。
- 按模式（desktop/headless）切换审批方式。
- 施加资源边界（工作目录、超时、并发、网络域名白名单等）。

示例策略：
- `fs.write` 到用户工作区内：可自动放行或一次性授权。
- `shell.run` 包含高危指令：必须逐次确认。
- 涉及系统目录与提权：默认拒绝，除非显式开启。

## 4.3 Execution Engine（任务执行）

职责：
- 任务队列、优先级、并发限制、幂等任务去重。
- 流式日志采集（stdout/stderr/结构化事件）。
- 任务生命周期：`pending -> running -> succeeded/failed/cancelled`。
- 支持暂停、取消、重试与失败恢复建议。

## 4.4 Session & Transport（云端会话）

职责：
- 与云端 Agent 进行可靠双向通信（建议 WebSocket + 回执）。
- 断线重连与状态恢复。
- 请求去重与事件幂等（event id + delivery state）。

## 4.5 Audit & Observability（审计与可观测性）

必须记录：
- 谁触发（用户/云端任务 id）
- 执行了什么（capability + 参数摘要）
- 在哪里执行（机器/工作区）
- 结果如何（退出码、错误、耗时）

输出渠道：
- 本地日志文件（可导出）
- 结构化 telemetry（后续可上报）
- GUI/CLI 实时事件流

## 5. GUI 与 CLI 设计边界

## 5.1 GUI（功能优先）

v1 GUI 必备能力：
- 登录/登出、会话状态展示（由 core 返回）。
- 基础聊天界面（发送消息、查看历史、流式回包）。
- 任务列表与状态面板
- 实时日志与执行树
- 风险操作审批弹窗
- 会话连接状态与错误提示
- 一键取消/重试

## 5.2 CLI（先可用）

v1 CLI 必备命令（示意）：
- `flops login`：登录并保存会话（调用 core）
- `flops chat`：进入基础聊天会话
- `flops chat send "<message>"`：发送单条消息并输出回复
- `flops status`：查看 runtime 与会话状态
- `flops jobs list`：查看任务
- `flops jobs logs <id>`：查看日志
- `flops jobs cancel <id>`：取消任务
- `flops approve <request-id>`：审批请求

CLI v1 不追求 GUI 同等体验，但必须保证关键流程可闭环。

## 5.3 一致性约束

- 功能先定义 Core API，再由 GUI/CLI 接入。
- 禁止 GUI/CLI 绕过 Core 直接访问系统操作。
- 同一能力在 GUI/CLI 上使用同一错误码与结果模型。

## 6. 跨平台架构（Darwin / Linux / Windows）

## 6.1 适配器层策略

以接口隔离差异：
- `ShellAdapter`
- `PathAdapter`
- `ProcessAdapter`
- `CredentialAdapter`
- `SystemServiceAdapter`

业务层只能依赖抽象接口，不依赖具体平台实现。

## 6.2 平台差异重点

- 路径与编码：分隔符、权限位、换行符、文件锁行为。
- 进程控制：信号语义、树形进程终止策略差异。
- Shell 语义：bash/zsh/powershell/cmd 参数转义差异。
- 凭据存储：Keychain / Credential Manager / Secret Service 差异。
- 后台服务：launchd / systemd / Windows Service 差异。

## 6.3 Capability Matrix（能力矩阵）

每个 capability 标注：
- 支持平台：`darwin/linux/windows`
- 实现状态：`ga/beta/unsupported`
- 降级策略：不可用时 fallback 或明确报错

该矩阵作为发布门禁的一部分。

## 7. Headless 模式设计

## 7.1 运行要求

- `flops-runtime --headless` 可在无桌面环境下启动。
- 不依赖 GUI 的审批与控制链路。
- 可接入 system service 作为长期进程运行。

## 7.2 Headless 交互

- 通过 CLI 进行审批、日志查看、任务控制。
- 支持非交互参数（CI 场景），例如预设策略文件。
- 支持结构化输出（json）以便脚本集成。

## 7.3 与 Desktop 的关系

- Headless 与 Desktop 使用同一 core、同一协议、同一审计。
- Desktop 只是多了可视化与交互增强，不应引入独占业务逻辑。

## 8. 协议与数据模型（v1）

## 8.0 Auth & Chat 协议（基础能力）

登录模型建议：
- `LoginRequest`: 用户标识、认证方式、客户端信息
- `LoginResult`: access token、refresh token、过期时间、用户摘要

聊天模型建议：
- `ChatSendRequest`: conversation_id、message、stream、metadata
- `ChatEvent`: `thinking`/`token`/`tool_call`/`done`/`error`
- `ChatMessage`: role、content、timestamp、message_id

一致性要求：
- GUI/CLI 使用同一套消息事件模型，不允许各自定义聊天协议。
- 流式聊天的事件顺序与结束条件由 core 保证。

## 8.1 Execution Intent（云端下发）

字段建议：
- `intent_id`
- `requested_capabilities`
- `operation_plan`
- `risk_level`
- `workspace_context`

## 8.2 Job 模型（本地执行）

字段建议：
- `job_id`
- `intent_id`
- `state`
- `started_at/ended_at`
- `result`
- `logs_ref`

## 8.3 Approval Request（审批）

字段建议：
- `request_id`
- `job_id`
- `capability`
- `reason`
- `expires_at`
- `decision`（pending/approved/rejected）

## 8.4 错误码体系

分类建议：
- `E_POLICY_*`：策略与权限
- `E_EXEC_*`：执行失败
- `E_TRANSPORT_*`：通信与会话
- `E_PLATFORM_*`：平台能力不支持

CLI 通过退出码映射，GUI 通过可读文案映射。

## 9. 安全与合规基线

- 默认拒绝未知能力和高危操作。
- 强制参数校验，禁止拼接式任意 shell 执行。
- 工作目录边界保护，防止越界写入敏感路径。
- 审批操作最小化与可追溯。
- 审计日志支持脱敏与导出。

## 10. 发布与版本策略

## 10.1 版本策略

- 统一版本号：core/cli/gui 同步主版本。
- 协议版本显式声明，支持最小兼容窗口。

## 10.2 分发策略

- Desktop：按平台打包安装（dmg/msi/appimage）。
- Headless：提供独立安装包或单文件可执行。
- CLI：随 Desktop 安装，且可独立安装到服务器环境。

## 10.3 升级策略

- runtime 可独立升级，CLI/GUI 与 core 协议向后兼容一个小版本窗口。
- 升级前进行 capability matrix 自检与数据迁移检查。

## 11. v1 里程碑建议

- `M1` Python core 打底：本地 runtime + 统一 Auth/Chat 服务可用。
- `M2` 双端打通：GUI/CLI 都可完成登录与基础聊天（仅经 core）。
- `M3` 执行闭环：intent 下发、本地执行、结果回传、审批链路可用。
- `M4` GUI 增强：任务监控、日志流、风险审批体验完善。
- `M5` 跨平台与发布：Darwin + Linux GA、Windows beta，并发布 headless 形态。

## 12. 非目标（v1 不做）

- 全平台完全一致的“高级系统能力”（仅保证核心能力一致）。
- 插件生态与第三方 capability 市场。
- 复杂多租户与企业级集中管控（留给 v2）。
- GUI/CLI 各自维护独立网络通信栈与独立鉴权状态。

---

该蓝图为 v1 基线文档。后续实施建议配套 ADR（Architecture Decision Record）逐项固化关键决策，如进程模型、通信协议、审批策略、日志格式与发布门禁。
