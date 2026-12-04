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
| `coding_agents.list` | 无 | `agents[]`，含 `agent_id`、`label`、`available`、`capability_tags`、`install_supported`、`terminal_supported`、`login_supported` |
| `coding_agents.get_config` | `agent_id` | `configured_mode`、`effective_mode`、`display_mode`（只读界面档位，无法确定时为 null，不会迁移旧配置）、`revision`、`config_file`、`proxy_url`（仅无口令的单一值，否则 null）、`has_http_proxy`、`conflicts[]`、`supported_modes[]`、`eligibility`、`bridge_supported`、`bridge_unsupported_reason`、`bridge_enforcement`、`bridge_state`、`applies_to` |
| `coding_agents.verify_egress` | `agent_id`，可选布尔值 `fresh`，默认 false | `available`、`stage`、`error`（安全固定码或 null）、`elapsed_ms`、`checked_at`（Unix 秒） |
| `coding_agents.update_config` | `agent_id`、`mode`、`expected_revision`，仅 local 传 `proxy_url`，替换已有不同 HTTP/HTTPS 项时传 `accept_replace_http_proxy_keys: true` | 最新配置及 `changed` |
| `coding_agents.start_install` | `agent_id`、`idempotency_key`、可选 `force`、可选 `download_route: inherit \| local_proxy`，仅 local_proxy 传 `download_proxy_url` | `job_id`、`agent_id`、`state`、`phase` |
| `coding_agents.install_status` | `job_id` | 安装快照，结束时可有 `exit_code`、`available_after`、`skipped`、`error` |

响应为 `{ok:true,result:…}` 或 `{ok:false,error:code,message:…}`。Agent ID 为 `codex`、`claude`、`cursor`、`agy`。安装任务与能力状态以正在运行的 Core 为准，同一时刻只接受一个安装任务。任务状态保留在 Core 内存中。CLI 的安装命令可使用同一安装器独立运行。已有私有 socket 的首次连接被拒绝时，CLI 仅在确认没有本机 Core 且 socket 未被替换后独立安装。Windows 也仅在管道不存在且确认无本机 Core 时独立安装。请求发出后遇到断连或结果未知时，不会重投。

各 Agent 配置弹窗的标题旁有终端图标。新 Core 通过 `terminal_supported` 声明能力，使用 `coding_agents.login_start_agent` 接收 `agent_id` 和 `login_id`。旧 `coding_agents.login_start_native` 和 `login_supported` 继续服务 AGY。Core 在临时目录用 macOS PTY 或 Windows ConPTY 启动对应的原生交互 CLI，沿用已保存的代理档位。同一 Core 一次只运行一个这类终端。后续通过 `coding_agents.login_exchange` 转发终端输入、输出和尺寸。授权由各原生 CLI 处理。关闭弹窗或退出终端时，`coding_agents.login_close` 回收本次终端。Windows 的客户端使用 `--coding-agent-control-stdin` 传终端请求。

启动使用会员桥的新 AGY、Claude、Codex 终端或 subagent 进程时，Core 在资格、配置和监听检查后，经同一回环代理做固定业务入口的 TLS 握手。AGY 检查 `daily-cloudcode-pa.googleapis.com`、`cloudcode-pa.googleapis.com`，Claude 检查 `api.anthropic.com`，Codex 检查 ChatGPT 入口 `chatgpt.com` 和 API 入口 `api.openai.com`。同一 agent 的任一内置入口验证通过即放行，状态注明实际通过的目标。Core 不读取供应商凭据来推断登录方式，也不探测用户自定义端点。验证失败会阻断该 agent 的新进程。目标故障只影响该目标，共享的会员资格、配额和服务错误会影响同一账号下的监听。没有直连回退。

探测校验证书链和目标主机名，成功只证明对应目标经会员桥的 TLS 可达性。HTTP 服务行为、当前 CLI 的实际入口、API、模型和 OAuth 独立验收。探测不发送 HTTP 请求、供应商凭据、账号和设备标识或任务数据；目标可见 Flops 出口 IP 和 TLS 握手时间。Flops token 仍只通过已有的 Flops HTTPS/WSS 认证传递，握手流量使用会员桥额度。

等待探测锁、连接、CONNECT 与 TLS 使用同一个 8 秒单调截止时间。备用入口使用剩余预算，超时关闭探测 socket；已经发出 WSS hello 的本地转发在探测端取消后及时关闭。未到这一阶段的账号查询和 WSS 建连继续受桥自身超时约束。Core 按监听、登录上下文和目标保存结果，10 秒内可复用。不同目标的结果分别记录。成功超过 120 秒、失败超过 180 秒后回到「未验证」，历史原因和时间仍可查看。已授权的 CONNECT 可更新对应目标的恢复观测，但不会生成或续期 TLS 证明。旧连接迟到的结果不会盖过同一目标的新观测。异常仅结束对应隧道，桥不重连或重放请求。

显式会员档位在终端关闭按钮旁显示状态。现有终端交换携带脱敏 `bridge` 元数据，可含 `state`、`reason`、`checked_at`、`target`、`source`、`observed_reason` 与单调递增的 `sequence`。目标仅从内置列表取值，原因是固定码。状态更新仅读本地观察，不分析终端内容，也不额外发起 TLS 探测。`open_target_tunnels` 与 `open_other_tunnels` 按当前登录身份和终端所用监听统计已建立且尚未关闭的业务 CONNECT，以前者匹配该 agent 的预检目标。探针不计入，其他监听不计入。若 TLS 证据已过期，界面仍可显示隧道观测，但不把它当成目标 TLS、当前传输或终端归属的证明。独立探测、启动预检、终端输入输出仍各走已有入口。

`{"op":"coding_agents.diagnostic_summary"}` 通过同一本机权限边界返回脱敏事件，不交换终端数据、不续租或发起网络请求。Core 在数据目录的 `coding-agent-diagnostics` 保留有界本机记录，分别记录终端启动、预检、退出，以及各业务隧道的授权、CONNECT 和关闭结果。记录仅含固定分类、时间、序列、可用时的退出码和随机短编号。终端用 16 位十六进制编号，业务隧道用 32 位随机 `attempt_id`，随已有 WSS 握手发给支持关联的后端。共享监听的隧道没有终端归属，Core TLS 探针不进入业务隧道记录。每次内部 CONNECT 为该候选生成独立的 32 位十六进制 `attempt_id`，沿用 WSS v1 的可选字段。探针诊断在预检后异步落盘，摘要的 `probe_events` 最多返回 48 条，仅含关联号、候选序号（从 1 起算）、阶段（`relay_ready` 或 `target_tls`）、固定结果和阶段耗时。CONNECT 失败时没有 TLS 阶段。目标 TLS 失败固定分类为 `tls_certificate_failed`（证书校验）、`tls_eof`（TLS 提前关闭）、`tls_timeout`（超时）和 `tls_io_failed`（其他 TLS 或 I/O 错误）。诊断不记录异常文本，既有预检判定规则保持不变。本地与服务端证据以关联号配对，采集先后不作为关联依据。支持关联字段的服务端才可跨端查该编号，旧服务端仍可转发。`account_status_failed` 指 Flops 会员资格或服务状态读取失败，不能据此判断 Codex 客户端的 `account/read` 调用。读取最多各返回 64 条终端和任务事件，以及 128 条隧道事件，磁盘记录有各自的条数上限。新 Core 只能记录启用后的事件。

摘要仅向当前已登录账号返回本次 Core 运行期间属于该账号及服务端的记录。未登录、旧版未标记的记录及前次 Core 运行的记录不会通过摘要返回。队列满或磁盘写入失败时，摘要的 `journal` 提供本次 Core 运行中当前账号的 `queue_dropped`、`write_failed` 和 `pending` 计数，单位为事件条数（探针批次按其包含的事件条数计算）。读取失败时，`journal.read_status` 将受影响的 `events` 或 `probe_events` 标为 `unavailable`。正常停机先关闭常驻及安装临时桥的监听端口，再给所有桥连接合计最多 250 毫秒收尾，超时告警只包含仍在收尾的连接数，再给日志最多 500 毫秒落盘，超出预算后放弃的排队事件计入 `shutdown_dropped`，停机日志报告丢弃、写入失败和结果未确认的事件条数。队列封闭后的迟到事件也计入 `shutdown_dropped`，首批触发一条脱敏告警。Core 异常退出可能丢失尚未写入的数据，内存计数也随之清除。收到 WSS 关闭帧时记录就绪前后的阶段及可用的数字关闭码。关闭帧与本地 EOF 都可能出现在同一记录中，不能据此判断谁先触发断联。

业务 CONNECT 记录建立、WSS 已连接、hello 已发送、转发和关闭阶段。WSS 关闭帧提供数值时才记录关闭码，不保存关闭原因文本。每次实际 CONNECT 有独立编号。共享监听器无法证明后来的尝试是否属于之前的连接或任务，摘要中的 `reconnect` 和 `task_attribution` 分别保留为 `unknown`。受管任务定稿使用独立的本地启动编号，记录确认的结果或未知状态，以及可取得的退出码。任务事件与隧道事件没有隐式关联。

独立预检示例为 `{"op":"coding_agents.verify_egress","agent_id":"agy","fresh":true}`。Windows 用已有的 `--coding-agent-control` 客户端调用现役 Core。macOS 使用同一私有 Unix 控制协议。受信任的 Desktop 页面也可调用 `window.flopsCore.codingAgents.verifyEgress("agy", true)`。此操作需要运行支持该操作的 Core；要使用 Desktop API 还需配套的 Desktop 构建。旧 Core 会返回 `unknown_op`。

独立预检只接受已明确选择会员桥的内置 agent。它校验基础配置和当前 Core 身份，不启动 CLI 或检查 CLI 版本，不改配置，也不接收目标地址或登录凭据。它通过原有 WSS 握手重新验证会员权限。缺少受管监听时，仅在本次调用期间启动限制目标、受一次性本机随机凭证保护的回环监听，结束时关闭。已有监听及在途流保留。并发独立调用返回 `verification_busy`。默认只有现有监听近期成功时才可复用 TLS 证明，复用前仍须建立同目标的已授权 CONNECT；`fresh:true` 要求重新做 TLS 握手。调用期间会话或配置改变时废弃结果。返回的 `checked_at` 是本次检查完成时间，`stage` 表示通过或失败的阶段。结果不包含域名、账号、token 或上游响应。

生产验收需使用隔离账号验证各自目标的 TLS 可达性、Google 与 Anthropic/OpenAI 互不阻断、并发超时、撤权和断线观测，并分别检查实际业务和授权链路。Windows 进程代理的网络边界仍见下文。

显式安装代理接受 `host:port`（HTTP）或 HTTP(S) URL。固定安装脚本使用 curl 禁用绕过并经该代理下载，执行阶段只对子进程移除 `NO_PROXY`、`ALL_PROXY` 及其大小写变体，并设置同一 HTTP(S) 代理。Windows PowerShell 同时设置进程内的 .NET 默认代理。显式代理失败或 curl 不可用时安装失败。使用显式代理时，安装脚本还会继承一个临时 `CURL_HOME`。其中的最小配置替代 curl 自动加载的用户配置，原文件和用户 HOME 保持原样。此约束适用于遵循 curl 默认配置查找和代理环境的调用。脚本主动传入 `--noproxy` 或 `--config`、改写环境、使用其他网络客户端或直接打开 socket，均超出该约束。未指定代理时沿用当前环境和 curl 配置。

配置保留在对应工具已有的配置位置。Codex 和 Claude 使用实际配置根的 `.env` 与 `settings.json`，HTTP/HTTPS 值由原生 CLI 读取。Codex 用一条 dotenv 注释、Claude 用 `env.FLOPS_CODING_AGENT_PROXY_MODE` 标记用户明确的档位。AGY 在原有 `flops-agy-use-settings.json` 加入版本以区分过去的资格优先语义。Cursor 仅为 Flops 注入在 Cursor 配置根创建 `flops-cursor-use-settings.json`，保留原生 CLI 设置。回退旧 Core 前需先评估新格式，尤其是 AGY 的显式档位。

没有新标记的配置继续使用原逻辑。配置更新影响之后开启的进程，仍在使用旧配置的 owner 不接受新提交，已有工作自然收尾。直连在目标进程去掉 HTTP/HTTPS/ALL_PROXY，保留磁盘上的 NO_PROXY 及无关设置。会重新导入代理的原生配置需先解决冲突。桥接按当前账号验证，使用账号绑定的回环入口和 Mac 子进程出站约束，桥不可用、权限未知或失效时阻断。Mac Codex 0.172.0 和 Claude Code 2.1.267 按构建放行。AGY 1.5.14 曾完成隔离 CONNECT 探测。AGY 会员桥接按平台能力和账号权益开放，CLI 版本不作为准入条件。Cursor 在 macOS 和 Windows 开放会员桥试用。服务端状态 `configured` 表示出口已配置，实际目标连接仍由桥逐条授权。

在受支持的 Mac Claude CLI 上保存会员桥接时，Core 先绑定 `127.0.0.1:17891`，再把 Claude 用户 `settings.json` 的四个大小写 HTTP/HTTPS 代理键写为同一地址。Core 启动时会尝试恢复此监听，受管启动会再次验证资格和监听。同一 Core 进程内，该监听绑定创建时的账号身份。端口冲突或资格失效会阻断受管启动。单独运行的 Claude 若采用该配置，其代理请求在 Core 停止时会连接失败。外部启动的 Claude 仍可能受到自身环境变量、项目或组织策略覆盖。

Windows 的 AGY 支持显式会员桥接、本机配置和直连。会员桥通过 Core 的本机 CONNECT 监听与进程级 HTTP/HTTPS 环境变量接入，`bridge_enforcement` 为 `process_proxy`。新启动的前后台任务和 ACP owner 都使用该档位。Flops 遇到未登录、失权、资格未知或桥不可用会报错，CLI 自行发出的连接不受操作系统级拦截。macOS 受管桥接继续使用原有 `sandbox` 策略。旧版未明确选档的 AGY 保持原有解析和路由。Claude 的项目冲突检查使用启动工作目录的 `.claude`，无需向父目录查找。Windows 在写入临时文件内容前，核对所有者、顺序一致的 ACE 和 DACL 保护状态。未受保护的 DACL 由 Win32 根据父目录处理继承，要求读回的继承位和 ACE 都一致。已受保护的 DACL 禁止从父目录传播 ACE，允许 Win32 对 `SE_DACL_AUTO_INHERITED` 作规范化，例如将 `D:PAI` 写回为 `D:P`。这种情况仍须保留所有者、保护位和每条 ACE，Core 不手工补写 AI。无法保留这些权限语义时原文件保持原样。新文件继承目录 ACL。

Cursor 会员桥接受日期加构建号格式的 CLI 版本。Mac 的无登录隔离检查使用 `2026.10.01-e373342`、空用户目录、只可连接回环的沙箱与拒绝代理，模型目录和 headless 引导都观察到 `api2.cursor.sh:443` 的 CONNECT。未验证真实账号授权后的模型流。预检只检查供应商公布的 `api2.cursor.sh` 和 `api5.cursor.sh` 业务入口 TLS。交互终端、模型目录、前后台子代理及续接沿用现有权限检查和连接失败处理。Cursor 原生配置与外部浏览器登录保持原样。Windows 使用受管进程的代理变量，子代理和模型目录使用无配置文件启动的 PowerShell。进程代理不提供系统级出站隔离，浏览器授权、实际登录后的流式任务及工具子进程须在 Windows 实机分别确认。

Windows 的 Claude Code 2.1.285 和 Codex 0.169.0 可试用进程级会员桥。Flops 启动的前后台任务、流式会话和模型目录查询使用账号绑定的回环 CONNECT 监听。两款 CLI 都继承原有认证和配置目录。Claude 只在用户 `settings.json` 的 `env` 里保存档位和按需移除经确认替换的代理键，Codex 则在 `.env` 保存档位注释和按需移除对应键。代理地址只传给新进程。已知的 Claude 项目及本机受管代理配置冲突会阻断，Codex 本机企业要求文件也会阻断。Codex 启动参数关闭 `respect_system_proxy` 和 `system_proxy_fallback`，使正常的 HTTPS 和 WSS 路径使用进程代理。Windows 上的进程代理没有系统级网络隔离。

生产验收需在 Windows 上以独立用户目录、工作目录、Core 实例和端口验证。逐一观察 Claude HTTPS 和 Codex HTTPS/WSS 的 CONNECT，覆盖前台、后台、新建及续接、流式 owner 和模型目录。用拒绝 CONNECT 的测试桥、失权账号、配置冲突和 Windows 系统代理检查失败路径。企业云策略、OAuth 浏览器、插件和工具子进程另行验证。实际授权由用户在官方流程中完成。

Windows 部署前在 **FlopsDesktop 仓库根目录**用现有 Python 环境执行以下隔离验收。用例使用临时用户目录、独立管道及端口，覆盖真实管道启动、关闭和重开、跨客户端访问取舍、写文件及 DACL 保留。安装作业用固定夹具替代供应商安装，便于在验收机上重复。测试会自行启动和关闭它创建的 Core 实例。

```powershell
python -m pytest python_core/tests/test_agy_auth_status.py python_core/tests/test_coding_agents_windows.py python_core/tests/test_portfwd_control_windows.py python_core/tests/test_coding_agent_install_routing.py -q
```

Windows PowerShell 安装阶段为进程配置 .NET 默认代理。验收曾观察到 `Invoke-WebRequest` 对 localhost 仍直连，应将它作为单独的回环用例。测试公网等价路径时使用受控、非回环名称的 HTTPS 目标和受控代理分别观察 CONNECT 与直连连接；localhost 的结果不能用来判断公网路径。无 OS 级出站隔离可约束任意第三方安装脚本。
