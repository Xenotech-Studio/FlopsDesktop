# Core API 定义

本文档描述 **Core** 对外暴露的 API，供 **CLI** 与 **GUI（桌面端）** 与之交互时使用。

---

## 1. 系统介绍

### 1.1 Core 是什么

**Core** 是运行在**用户本机**上的本地服务，默认监听 `http://127.0.0.1:18300`。它是 Flops 桌面端/命令行与远端 Flops 系统（服务器）之间的**桥梁**。

### 1.2 为何通过 Core 与系统通信

- **CLI**（如 `flops_cli.py`）和 **GUI**（Flops Desktop 应用）**只与 Core 通信**，不直接请求部署在远端的 Flops 服务器。
- Core 负责：维护当前用户的 **session**（服务器地址 + 访问令牌）、在请求时自动携带认证信息、将请求**代理**到正确的服务器端点。
- 这样 CLI/GUI 无需各自管理服务器 URL 和 token，逻辑统一、也便于本机能力（如执行器注册、流式拉取）与云端能力（对话、模型配置）在同一套 API 下使用。

### 1.3 本文档的用途

本文档定义**与 Core 交互的 API**，即 Core 对外提供的 HTTP 接口的路径、方法、请求与响应约定。实现 Core 时应按此约定提供接口；实现 CLI 或 GUI 时按此约定调用 Core。

---

## 2. 通用约定

- **Base URL**：默认 `http://127.0.0.1:18300`，可通过环境变量等配置。
- **请求格式**：JSON，`Content-Type: application/json`。
- **认证**：需要登录的接口由 Core 在代理到服务器时自动附加当前 session 的 `Authorization: Bearer {access_token}`；调用方只需保证已通过 Core 完成登录（见认证接口）。
- **健康检查**：`GET /health`，用于探测 Core 是否已启动。
- **桌面端兼容**：Electron 主进程与渲染进程对本地 Core 请求优先使用本文档中的 `/core/*`；若收到 **HTTP 404**，会自动再试与路径等价的 **`/v1/*`**（旧版 Core 仍只注册 `v1` 时，可正常完成登录、`runtime/shutdown` 等）。

---

## 3. API 列表

### 3.1 运行时

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /core/runtime/info | 获取运行时状态（是否已连接服务器、执行器是否已注册等）。响应可包含 `core_version`（字符串，可选）：**当前运行中的 Core** 对外宣称的语义化版本，**仅**由 Core 读取本机 `python_core/version.txt` 首行得到；**不**读取环境变量 `FLOPDESKTOP_CORE_VERSION`（启动方注入亦无效）。用于与 Electron **应用版本**区分，并与服务器记录的「随包 Core」对照。 |
| POST | /core/executor/offline | 上报本机执行器离线 |
| POST | /core/runtime/shutdown | 请求 Core 关闭自身 |

### 3.2 认证

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | /core/auth/login | 登录。body: `{ user_id, password, server_base_url, device_name }`。Core 向服务器发起登录并保存 session。 |
| POST | /core/auth/logout | 登出，清除本地 session。 |
| GET | /core/auth/session | 获取当前 session（若已登录）。 |
| GET | /core/auth/validate | 校验当前 session 是否仍有效。 |

### 3.3 聊天

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /core/chat/conversations | 获取当前用户的对话列表。 |
| GET | /core/chat/conversations/:id | 获取指定对话详情。 |
| DELETE | /core/chat/conversations/:id | 删除指定对话（对话对象及全部消息记录）。代理到服务器 `DELETE /api/conversations/:id`。 |
| POST | /core/chat/start | 创建新对话。 |
| POST | /core/chat/send | 发送消息。body: `{ message, conversation_id? }`。 |
| POST | /core/chat/cancel | 取消当前轮回复。body: `{ conversation_id? }` 等。 |
| POST | /core/chat/conversations/:id/compact | 手动立即触发指定对话的上下文压缩。代理到服务器 `POST /api/conversations/:id/compact`（加密对话由 Core 自动附加 `k_conv_wire` / `k_agent_wire`）。 |
| GET | /core/chat/conversations/:id/compact | 查询当前或最近一次手动压缩状态；只返回状态与时间，不返回对话正文。 |
| POST | /core/chat/safety/decision | 提交安全确认（工具执行确认）。body 由前端约定。 |
| POST (SSE) | /core/chat/stream | 流式接收回复（Server-Sent Events）。body 可为发消息、`regenerate`、或 `subscribe_only`+`run_id`+`replay_from`（与 Web `chat_v2` 一致）；Core 代理到远端 `POST .../api/conversations/{id}/chat_v2`。 |

### 3.4 模型

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /core/models/config | 获取当前用户的模型配置。代理到服务器 `GET /api/models/config`，返回包含 `available_models`（模型 allowlist ∩ 供应商 allowlist ∩ flops 在线后的可切换列表）、`all_models`（全量目录）、`allowlist_ids`、`allowlist_provider_keys`（供应商 allowlist，与 `model_id` 路由首段一致的 key）、`allowlist_provider_catalog`（`{ key, label }[]`，供应商展示顺序与名称，**以服务端为准**）、`selected_model`、`default_model`、`model_price_reference` 等。 |
| POST | /core/models/select | 设置当前使用的模型。body: `{ "model": "<model_id>" }`。代理到服务器 `POST /api/models/select`。 |
| POST | /core/models/allowlist | 设置当前用户的模型 allowlist。body: `{ "model_ids": ["id1", "id2", ...] }`。**需在 Core 中实现**：代理到服务器 `POST {server_base_url}/api/models/allowlist`，携带当前 session 的 Authorization。返回与 GET /core/models/config 结构一致（含更新后的 `allowlist_ids`、`available_models` 等）。若未实现，GUI/CLI 会收到 404。 |
| POST | /core/models/provider_allowlist | 设置当前用户的供应商 allowlist。body: `{ "providers": ["openrouter", "flops", ...] }`（与 `model_id` 前缀一致；服务端兼容旧版人读标签）。代理到服务器 `POST {server_base_url}/api/models/provider_allowlist`。返回与 GET /core/models/config 结构一致。 |

### 3.5 用户用量与显示偏好

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /core/user/usage-summary?days=90 | 当前用户用量汇总（UTC 按日聚合等）。代理到 `GET {server_base_url}/api/user/usage-summary`。`days` 1–366，默认 90。 |
| GET | /core/user/layout-preferences | 读取布局/显示偏好（含 `show_token_usage_in_chat`、`usage_currency_display` 等）。代理到 `GET .../api/user/layout-preferences`。 |
| POST | /core/user/layout-preferences | 合并写入显示偏好。body 为 JSON 对象，字段与 Web 端一致。代理到 `POST .../api/user/layout-preferences`。 |
| GET | /core/agentf?file=…&meta=1 | 读取逻辑 agent 文件。`file` 例：`default/SOUL.md`。代理到 `GET {server_base_url}/api/agentf?file=…&meta=1`，返回 `content`、`file`、`max_chars`。 |
| POST | /core/agentf?file=… | 写入逻辑文件。body: `{ "content": "..." }`。代理到 `POST {server_base_url}/api/agentf?file=…`。 |

### 3.6 执行器

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /core/executor/config | 获取执行器配置。 |
| POST | /core/executor/config | 设置执行器配置。 |
| POST | /core/executor/command | 执行命令。 |
| POST | /core/executor/files/list | 列出文件。 |
| POST | /core/executor/files/read | 读取文件内容。 |
| POST | /core/executor/project/run-summary | 获取项目运行摘要。 |

---

### 3.7 私有端口转发（不在本 HTTP API 上）

端口转发（`flops ports export/import/ls/revoke`）**刻意不经** `127.0.0.1:18300`：这里无鉴权、CORS 全开，本机任何进程和网页都摸得到。Core 另起一条只对当前 OS 用户开放的控制通道（Windows 命名管道 + 显式 DACL；macOS / Linux 私有 Unix socket），实现见 `python_core/portfwd/`，用法见 `python_cli/README.md`。本 HTTP API 不提供任何端口转发路由。

---

## 4. 与服务器的对应关系

除健康检查、运行时启停、本机执行器上报等本地行为外，Core 的多数接口会**代理**到用户登录时指定的 Flops 服务器（`server_base_url`），并在请求头中带上该用户的 `Authorization: Bearer {access_token}`。具体路径对应关系由 Core 实现决定，例如：

- `GET /core/models/config` → `GET {server_base_url}/api/models/config`
- `POST /core/models/select` → `POST {server_base_url}/api/models/select`
- `POST /core/models/allowlist` → `POST {server_base_url}/api/models/allowlist`
- `POST /core/models/provider_allowlist` → `POST {server_base_url}/api/models/provider_allowlist`
- `GET /core/user/usage-summary` → `GET {server_base_url}/api/user/usage-summary`
- `GET|POST /core/user/layout-preferences` → 同上路径的 `layout-preferences`
- `GET|POST /core/agentf?file=…` → `GET|POST {server_base_url}/api/agentf?file=…`（`meta=1` 用于读取 JSON 元数据）
- 认证、聊天、执行器等同理，对应服务器端相应 API。

服务器端 API 的详细定义见项目根目录下面向**整个系统/服务端**的文档，不在此 Core API 文档中重复。

### 4.1 执行器 WebSocket 与 `core_version`

本机 Core 在连接部署端**执行器 WebSocket** 时，首条 `auth` 消息中应携带 `core_version` 字段，语义与上文 `GET /core/runtime/info` 的 `core_version` 一致。服务器可将该版本与配置的最低支持版本比较；过旧时返回 `auth_fail`，客户端应提示升级桌面端或 headless 包。

### AGY 会员代理（本机）

使用旧版 AGY 配置（尚未在新界面保存档位）时，Core 为每个新 AGY 进程查询当前账号的会员状态：具备资格且服务端已配置时，优先使用 `127.0.0.1:17890` CONNECT 入口，即使本机配置了代理或直连。未登录、状态未知或会员代理不可用时会报错，不回退。明确非会员时，沿用本机用户目录 `.gemini/antigravity-cli/flops-agy-use-settings.json` 中的代理或直连选择；显式要求会员代理但不具备资格时会报错。每条会员代理连接仍由服务器重新授权。修改只影响新进程，现有 ACP owner 保持原环境。Core 不修改 AGY 的原生代理配置。

该入口只接受 HTTP/1.1 CONNECT 到 443，监听回环地址，但回环并非操作系统用户认证边界，本机其他进程也可能访问。Core 不会复用已经被其他进程占用的端口。状态查询只用于选择策略，不替代每条连接的授权；其他执行器不受此设置影响。

### macOS / Windows Coding Agent 本机控制

macOS 通过 `~/.flops-desktop/coding-agents/control.sock` 提供同 OS 用户的私有控制。目录权限为 0700，socket 为 0600，服务端核对 peer UID。Windows 从 Core 0.2.54 起使用 `\\.\pipe\flops-coding-agents-<hash>`，后缀由用户 SID 和 Core 数据目录派生。端口转发关闭时仍启动该管道。管道拒绝远程客户端，从两端校验进程 SID，Desktop 通过启动目标的 `--coding-agent-control` 子命令接入。协议沿用端口转发的 4 字节大端长度及 UTF-8 JSON，请求和响应各至多 64 KiB。Desktop 主进程从受信任主窗口调用，CLI 也可直接使用。本机通用 HTTP、Web 及执行端 WS 不提供写配置或安装路由。

| `op` | 请求字段 | `result` |
|---|---|---|
| `coding_agents.list` | 无 | `agents[]`，含 `agent_id`、`label`、`available`、`capability_tags`、`install_supported` |
| `coding_agents.get_config` | `agent_id` | `configured_mode`、`effective_mode`、`display_mode`（只读界面档位，无法确定时为 null，不会迁移旧配置）、`revision`、`config_file`、`proxy_url`（仅无口令的单一值，否则 null）、`has_http_proxy`、`conflicts[]`、`supported_modes[]`、`eligibility`、`bridge_supported`、`bridge_unsupported_reason`、`bridge_enforcement`、`bridge_state`、`applies_to` |
| `coding_agents.update_config` | `agent_id`、`mode`、`expected_revision`，仅 local 传 `proxy_url`，替换已有不同 HTTP/HTTPS 项时传 `accept_replace_http_proxy_keys: true` | 最新配置及 `changed` |
| `coding_agents.start_install` | `agent_id`、`idempotency_key`、可选 `force`、可选 `download_route: inherit \| local_proxy`，仅 local_proxy 传 `download_proxy_url` | `job_id`、`agent_id`、`state`、`phase` |
| `coding_agents.install_status` | `job_id` | 安装快照，结束时可有 `exit_code`、`available_after`、`skipped`、`error` |

响应为 `{ok:true,result:…}` 或 `{ok:false,error:code,message:…}`。Agent ID 为 `codex`、`claude`、`cursor`、`agy`。安装任务与能力状态以正在运行的 Core 为准，同一时刻只接受一个安装任务。任务状态保留在 Core 内存中。CLI 的安装命令可使用同一安装器独立运行。已有私有 socket 的首次连接被拒绝时，CLI 仅在确认没有本机 Core 且 socket 未被替换后独立安装。Windows 也仅在管道不存在且确认无本机 Core 时独立安装。请求发出后遇到断连或结果未知时，不会重投。

AGY 使用独立的 `coding_agents.check_agy_login` 查询（无参数），返回 `state`、`reason` 和探测执行时的 `diagnostics`。打开设置、保存代理、安装完成或退出登录终端时自动查询。macOS Core 在系统沙盒内运行限时 ACP 子进程。沙盒只允许写入临时目录，并禁止外部连接及已配置的本机代理端口，保留 AGY 内部需要的回环连接。当前代理设置及用户启动的 AGY 进程照常工作。探测只握手并查询临时工作目录的会话列表。仅 ACP 明确返回 `-32000 Authentication required` 且没有网络失败迹象时返回 `logged_out`。成功列表、超时、网络异常和 CLI 启动失败均返回 `unknown`。未知时可手动打开 AGY 终端。

`diagnostics` 只包含固定枚举和毫秒整数。 `stage` 指最后进入的阶段（`launch`、`initialize` 或 `session_list`），`elapsed_ms` 是整次探测耗时。已执行的 `initialize` 和 `session_list` 各带 `outcome` 与 `elapsed_ms`。 `process` 表示子进程退出情况，`network` 表示临时诊断日志中是否发现失败迹象。Core 不对外返回 ACP 响应正文、会话、日志原文、账号或凭据。诊断可附带 `network_cause: proxy` 或 `network_cause: auth_service`，分别表示明确的代理错误及认证服务异常迹象，顶层原因仍为 `network_failure`。例如 `reason: session_list_succeeded` 表示 AGY 可访问会话，`state` 仍为 `unknown`，因为列表成功无法验证账号登录。桌面设置在这种情况下单独显示会话可访问，并提供登录或切换账号的入口。

Windows Core 对 AGY 1.5.20 运行官方 `agy -p /usage --output-format json`，复用受管任务解析的代理档位和当前登录环境，直接启动 CLI，在空的临时工作目录运行。单次运行去掉继承的 `NO_PROXY`，防止系统环境绕开已选代理。版本检查、额度查询和必要的 ACP 检查共享 12 秒执行预算，管道每个子进程限制 1 MiB。独立的 Windows Job 在超时或取消时只清理本次进程。Core 同一时刻只运行一个检查，通常至少间隔 30 秒，交互登录结束后可立即复查。

只有进程正常退出、JSON 返回 `SUCCESS`、包含明确的额度报告、零模型 token 且无会话 ID，才返回 `state: authenticated` 和 `reason: usage_succeeded`。它表示当前 CLI 认证可以完成额度查询。认证方式和缓存贡献未知。额度失败本身不会产生需要登录的提示，只有后续 ACP 返回明确的认证要求才显示该状态。未知版本不会收到 `/usage`，返回 `usage_build_unsupported`。网络、代理、进程、超时、输出上限及未识别格式使用固定原因。Windows 诊断另有 `version` 和 `usage` 阶段。临时目录遇到 Windows 共享冲突会限次重试，最终失败用 `workspace_cleanup` 记录，进程清理故障用 `process_cleanup` 记录。超时或取消仍保留主原因。额度报告与通用后台网络日志独立判读，只有关联额度请求的故障可推翻成功报告。原始输出、额度、账号和凭据均不返回。CLI 仍可按自身启动流程更新用户日志或缓存。

Windows 1.5.20 的终端代理实测返回额度、零模型 token、无会话 ID。不可达代理及阻断 Google 后端均失败。生产验收需用隔离的 Core 在本机代理、会员桥和直连下分别观察已选路由。使用真正无 Windows Credential Manager 凭据的测试账号验证 ACP 认证提示，并分别验证有效 API key/ADC、已撤销或过期的凭据、代理和桥故障、取消和退出清理。终端代理结果仅覆盖终端链路。

显式安装代理接受 `host:port`（HTTP）或 HTTP(S) URL。固定安装脚本使用 curl 禁用绕过并经该代理下载，执行阶段只对子进程移除 `NO_PROXY`、`ALL_PROXY` 及其大小写变体，并设置同一 HTTP(S) 代理。Windows PowerShell 同时设置进程内的 .NET 默认代理。显式代理失败或 curl 不可用时安装失败。使用显式代理时，安装脚本还会继承一个临时 `CURL_HOME`。其中的最小配置替代 curl 自动加载的用户配置，原文件和用户 HOME 保持原样。此约束适用于遵循 curl 默认配置查找和代理环境的调用。脚本主动传入 `--noproxy` 或 `--config`、改写环境、使用其他网络客户端或直接打开 socket，均超出该约束。未指定代理时沿用当前环境和 curl 配置。

配置保留在对应工具已有的配置位置。Codex 和 Claude 使用实际配置根的 `.env` 与 `settings.json`，HTTP/HTTPS 值由原生 CLI 读取。Codex 用一条 dotenv 注释、Claude 用 `env.FLOPS_CODING_AGENT_PROXY_MODE` 标记用户明确的档位。AGY 在原有 `flops-agy-use-settings.json` 加入版本以区分过去的资格优先语义。Cursor 仅为 Flops 注入在 Cursor 配置根创建 `flops-cursor-use-settings.json`，保留原生 CLI 设置。回退旧 Core 前需先评估新格式，尤其是 AGY 的显式档位。

没有新标记的配置继续使用原逻辑。配置更新影响之后开启的进程，仍在使用旧配置的 owner 不接受新提交，已有工作自然收尾。直连在目标进程去掉 HTTP/HTTPS/ALL_PROXY，保留磁盘上的 NO_PROXY 及无关设置。会重新导入代理的原生配置需先解决冲突。桥接按当前账号验证，使用账号绑定的回环入口和 Mac 子进程出站约束，桥不可用、权限未知或失效时阻断。Mac Codex 0.172.0 和 Claude Code 2.1.267 按构建放行。AGY 1.5.14 曾完成隔离 CONNECT 探测。AGY 会员桥接按平台能力和账号权益开放，CLI 版本不作为准入条件。Cursor 的供应商传输尚未验证，仅开放本机配置和直连。服务端状态 `configured` 表示出口已配置，实际目标连接仍由桥逐条授权。

在受支持的 Mac Claude CLI 上保存会员桥接时，Core 先绑定 `127.0.0.1:17891`，再把 Claude 用户 `settings.json` 的四个大小写 HTTP/HTTPS 代理键写为同一地址。Core 启动时会尝试恢复此监听，受管启动会再次验证资格和监听。同一 Core 进程内，该监听绑定创建时的账号身份。端口冲突或资格失效会阻断受管启动。单独运行的 Claude 若采用该配置，其代理请求在 Core 停止时会连接失败。外部启动的 Claude 仍可能受到自身环境变量、项目或组织策略覆盖。

Windows 的 AGY 支持显式会员桥接、本机配置和直连。会员桥通过 Core 的本机 CONNECT 监听与进程级 HTTP/HTTPS 环境变量接入，`bridge_enforcement` 为 `process_proxy`。新启动的前后台任务和 ACP owner 都使用该档位。Flops 遇到未登录、失权、资格未知或桥不可用会报错，CLI 自行发出的连接不受操作系统级拦截。Cursor 的 Windows 桥接仍不可选。macOS 受管桥接继续使用原有 `sandbox` 策略。旧版未明确选档的 AGY 保持原有解析和路由。Claude 的项目冲突检查使用启动工作目录的 `.claude`，无需向父目录查找。Windows 在写入临时文件内容前，核对所有者、顺序一致的 ACE 和 DACL 保护状态。未受保护的 DACL 由 Win32 根据父目录处理继承，要求读回的继承位和 ACE 都一致。已受保护的 DACL 禁止从父目录传播 ACE，允许 Win32 对 `SE_DACL_AUTO_INHERITED` 作规范化，例如将 `D:PAI` 写回为 `D:P`。这种情况仍须保留所有者、保护位和每条 ACE，Core 不手工补写 AI。无法保留这些权限语义时原文件保持原样。新文件继承目录 ACL。

Windows 的 Claude Code 2.1.285 和 Codex 0.169.0 可试用进程级会员桥。Flops 启动的前后台任务、流式会话和模型目录查询使用账号绑定的回环 CONNECT 监听。两款 CLI 都继承原有认证和配置目录。Claude 只在用户 `settings.json` 的 `env` 里保存档位和按需移除经确认替换的代理键，Codex 则在 `.env` 保存档位注释和按需移除对应键。代理地址只传给新进程。已知的 Claude 项目及本机受管代理配置冲突会阻断，Codex 本机企业要求文件也会阻断。Codex 启动参数关闭 `respect_system_proxy` 和 `system_proxy_fallback`，使正常的 HTTPS 和 WSS 路径使用进程代理。Windows 上的进程代理没有系统级网络隔离。

生产验收需在 Windows 上以独立用户目录、工作目录、Core 实例和端口验证。逐一观察 Claude HTTPS 和 Codex HTTPS/WSS 的 CONNECT，覆盖前台、后台、新建及续接、流式 owner 和模型目录。用拒绝 CONNECT 的测试桥、失权账号、配置冲突和 Windows 系统代理检查失败路径。企业云策略、OAuth 浏览器、插件和工具子进程另行验证。实际授权由用户在官方流程中完成。

Windows 部署前在 **FlopsDesktop 仓库根目录**用现有 Python 环境执行以下隔离验收。用例使用临时用户目录、独立管道及端口，覆盖真实管道启动、关闭和重开、跨客户端访问取舍、写文件及 DACL 保留。安装作业用固定夹具替代供应商安装，便于在验收机上重复。测试会自行启动和关闭它创建的 Core 实例。

```powershell
python -m pytest python_core/tests/test_agy_auth_status.py python_core/tests/test_coding_agents_windows.py python_core/tests/test_portfwd_control_windows.py python_core/tests/test_coding_agent_install_routing.py -q
```

Windows PowerShell 安装阶段为进程配置 .NET 默认代理。验收曾观察到 `Invoke-WebRequest` 对 localhost 仍直连，应将它作为单独的回环用例。测试公网等价路径时使用受控、非回环名称的 HTTPS 目标和受控代理分别观察 CONNECT 与直连连接；localhost 的结果不能用来判断公网路径。无 OS 级出站隔离可约束任意第三方安装脚本。
