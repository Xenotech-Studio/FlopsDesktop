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

默认情况下 Core 查询当前账号的会员状态：具备资格且服务端已配置时，新启动的 AGY 进程使用 `127.0.0.1:17890` CONNECT 入口；明确非会员保持直连，状态不可用则报错。可在本机用户目录的 `.gemini/antigravity-cli/flops-agy-use-settings.json` 中用 `{"mode":"member"}` 要求会员代理，或用 `{"mode":"direct"}` 明确直连；有效的 `proxy` 字段优先。旧式 `{"proxy":""}` 继续表示明确直连。每条连接仍由服务器重新授权，拒绝或不可用时不会回退到直连。修改只影响新进程，现有 ACP owner 保持原环境。Core 不修改 AGY 的原生代理配置。

该入口只接受 HTTP/1.1 CONNECT 到 443，监听回环地址，但回环并非操作系统用户认证边界，本机其他进程也可能访问。Core 不会复用已经被其他进程占用的端口。状态查询只用于选择策略，不替代每条连接的授权；其他执行器不受此设置影响。
