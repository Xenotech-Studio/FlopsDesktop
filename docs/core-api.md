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

---

## 3. API 列表

### 3.1 运行时

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /v1/runtime/info | 获取运行时状态（是否已连接服务器、执行器是否已注册等）。响应可包含 `core_version`（字符串，可选）：当前 Core 进程版本号，由启动方注入，便于与桌面端本体版本对比。 |
| POST | /v1/executor/offline | 上报本机执行器离线 |
| POST | /v1/runtime/shutdown | 请求 Core 关闭自身 |

### 3.2 认证

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | /v1/auth/login | 登录。body: `{ user_id, password, server_base_url, device_name }`。Core 向服务器发起登录并保存 session。 |
| POST | /v1/auth/logout | 登出，清除本地 session。 |
| GET | /v1/auth/session | 获取当前 session（若已登录）。 |
| GET | /v1/auth/validate | 校验当前 session 是否仍有效。 |

### 3.3 聊天

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /v1/chat/conversations | 获取当前用户的对话列表。 |
| GET | /v1/chat/conversations/:id | 获取指定对话详情。 |
| DELETE | /v1/chat/conversations/:id | 删除指定对话（对话对象及全部消息记录）。代理到服务器 `DELETE /api/conversations/:id`。 |
| POST | /v1/chat/start | 创建新对话。 |
| POST | /v1/chat/send | 发送消息。body: `{ message, conversation_id? }`。 |
| POST | /v1/chat/cancel | 取消当前轮回复。body: `{ conversation_id? }` 等。 |
| POST | /v1/chat/safety/decision | 提交安全确认（工具执行确认）。body 由前端约定。 |
| GET (SSE) | /v1/chat/stream | 流式接收回复（Server-Sent Events）。参数由前端约定。 |

### 3.4 模型

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /v1/models/config | 获取当前用户的模型配置。代理到服务器 `GET /api/models/config`，返回包含 `available_models`（当前 allowlist 内的模型）、`all_models`（全量目录）、`allowlist_ids`（当前用户勾选的模型 ID 列表）、`selected_model`、`default_model`、`model_price_reference` 等。 |
| POST | /v1/models/select | 设置当前使用的模型。body: `{ "model": "<model_id>" }`。代理到服务器 `POST /api/models/select`。 |
| POST | /v1/models/allowlist | 设置当前用户的模型 allowlist。body: `{ "model_ids": ["id1", "id2", ...] }`。**需在 Core 中实现**：代理到服务器 `POST {server_base_url}/api/models/allowlist`，携带当前 session 的 Authorization。返回与 GET /v1/models/config 结构一致（含更新后的 `allowlist_ids`、`available_models` 等）。若未实现，GUI/CLI 会收到 404。 |

### 3.5 执行器

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /v1/executor/config | 获取执行器配置。 |
| POST | /v1/executor/config | 设置执行器配置。 |
| POST | /v1/executor/command | 执行命令。 |
| POST | /v1/executor/files/list | 列出文件。 |
| POST | /v1/executor/files/read | 读取文件内容。 |
| POST | /v1/executor/project/run-summary | 获取项目运行摘要。 |

---

## 4. 与服务器的对应关系

除健康检查、运行时启停、本机执行器上报等本地行为外，Core 的多数接口会**代理**到用户登录时指定的 Flops 服务器（`server_base_url`），并在请求头中带上该用户的 `Authorization: Bearer {access_token}`。具体路径对应关系由 Core 实现决定，例如：

- `GET /v1/models/config` → `GET {server_base_url}/api/models/config`
- `POST /v1/models/select` → `POST {server_base_url}/api/models/select`
- `POST /v1/models/allowlist` → `POST {server_base_url}/api/models/allowlist`
- 认证、聊天、执行器等同理，对应服务器端相应 API。

服务器端 API 的详细定义见项目根目录下面向**整个系统/服务端**的文档，不在此 Core API 文档中重复。
