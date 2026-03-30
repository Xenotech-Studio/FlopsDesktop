# Flops Desktop — 命令行（CLI）

`flops_cli.py` 是 Flops 桌面生态下的命令行入口：**只与本机 Core（runtime）通信**，不直接请求远端 Flops 服务器。行为与桌面 GUI 一致：需要访问 Core 的操作前会 `ensure_runtime()`，检测 `http://127.0.0.1:18300` 是否就绪，未运行则自动后台拉起。

更完整的 HTTP 约定见仓库内 [`docs/core-api.md`](../docs/core-api.md)。

---

## 用户使用（安装包 / zip，无需 Python）

CLI 会通过 **PyInstaller** 打成独立目录（例如 `flops-cli/`，内含 `flops-cli` 或 Windows 下的 `flops-cli.exe`）。**最终用户不需要安装 Python，也不需要 `pip install` 任何依赖**。

**当前**：解压安装包（zip 等）后，直接运行包内提供的入口即可（见下节 Headless 目录结构）。

**在线安装（Linux / macOS）**：Flops 服务端提供 `GET /api/cli/install`（bash 脚本）与 `GET /api/cli/info`（JSON，含可复制的一行 `curl … | bash`）。管理员在 Web 后台上传并发布 headless 包后，用户可在 **Web / 桌面端设置 →「命令行 CLI」** 复制指令。维护者在本仓库执行 **`yarn cli:build-upload`**（见 `scripts/build-cli-upload.js`）可构建并上传 `flops-headless-*.tar.gz`。上传使用的 CLI 版本号来自 `cli_version.txt`（可用环境变量 `FLOPS_CLI_VERSION` 临时覆盖）；**发版说明**维护在 **`python_cli/changelog.json`**（与 `src/changelog.json` 相同结构：对象数组）。每次上传会把**整份** `python_cli/changelog.json` 与 **整份** `python_core/changelog.json` 一并提交，覆盖服务端对应存储。脚本会把包解压到 `~/.local/share/flops-cli/versions/<版本>` 并 `ln -sf …/bin/flops ~/.local/bin/flops`（若包为 zip 则仅支持手动下载，脚本会提示）。

若分发的是 **Headless 整包**（由 `scripts/build-headless.js` 产出，常见再打成 **zip** 或 Linux/macOS 下的 **`*.tar.gz`**），目录内通常包含：

| 路径 | 说明 |
|------|------|
| `bin/flops`（或 Windows 的 `bin/flops.cmd`） | 便捷入口，内部调用 `bin/flops-cli/` 下的 CLI |
| `bin/flops-cli/` | PyInstaller 打好的 CLI 目录 |
| `bin/flops-core/` | 本机 Core（runtime）目录 |

日常只需**不带参数**启动，进入下面的交互式界面（示例）：

```bash
./bin/flops
```

在尚未使用安装脚本前：Windows 可将 `bin` 加入 PATH，或始终通过 `bin\flops.cmd` 调用。

包内若已打入 `prompt_toolkit`，交互模式下的 Tab 补全、`F2`、`Esc` 会话列表等与源码安装可选依赖时的体验一致；**对用户而言仍无需自行安装任何东西**。

---

## 仓库内开发（需要 Python）

仅在**从本仓库源码**跑 CLI 时才需要本机 Python 环境。

- **Python 3**（与 `python_core` 一致）
- **可选**：`pip install -r python_cli/requirements.txt`（`prompt_toolkit`），用于交互模式 Tab / `F2` / `Esc` 等；不装则退化为标准 `input()`（启动时会提示）。

| 方式 | 说明 |
|------|------|
| **`yarn cli`**（在 `FlopsDesktop` 根目录、**不要跟子命令参数**） | `scripts/run-cli-dev.js` 设置 `FLOPS_CLI_USE_RUNTIME_SOURCE=1`，**优先用本仓库** `python_core/runtime.py` 启动 Core。 |
| **`python python_cli/flops_cli.py`**（工作目录为 `FlopsDesktop`、无额外参数） | 不设上述变量时，CLI **优先查找本机 `flops-core` / `flops-runtime` 二进制**，找不到再回退到 `runtime.py`。 |

可通过环境变量 **`PYTHON`** 指定解释器（`yarn cli` 会读取）。

构建安装包侧：`scripts/build-cli.js`（仅 CLI）、`scripts/build-headless.js`（CLI + Core + `bin/flops` 包装脚本）。

---

## 交互式命令行（默认用法）

**不带任何参数**启动即进入对话界面，这是 CLI 的预期使用方式。

### 首次进入与登录

若本机尚未登录，启动后会**直接出现提示**（无需事先记住任何命令）：按提示输入 **账号（user_id）** 与 **密码** 即可连上默认远端；**账号处直接回车**可暂时跳过，仍可使用例如 `/core status` 等不依赖会话的功能。登录成功后即可正常对话。

默认连接的服务器与 Core 本机地址见文末「网络约定」。

### 对话

- **普通输入行**（不以 `/` 开头）：作为**发给当前 agent 的聊天内容**，多轮连续输入会**留在同一会话**里。
- 提示符会显示当前对象（如 `To: <显示名> >`）；回复以流式出现在终端中（具体排版随是否安装 `prompt_toolkit` 略有差异，逻辑一致）。

若上一条回复仍在生成中又发送了新消息，会提示稍候再发。

### 斜杠指令（`/…`）

系统与执行器相关操作都在终端里用**行首斜杠**完成，**不必**退到外壳去敲子命令。

| 前缀 | 作用 |
|------|------|
| **`/help`**、`/?` | 打印完整交互说明（与下列条目一致，以终端内为准）。 |
| **`/exit`**、**`/quit`**、**`/q`** | 退出 CLI。 |
| **`/core …`** | 调用与 Core 相关的操作：除下表特例外，**`/` 后面的部分**与在外壳里传给 `flops` 的子命令写法一致（例如 `session`、`model`、`allowlist`、`logout`，以及带参数的 `login`、`chat` 等）。常用特例： |
| | **`/core status`** — 查看本机 runtime 状态（`GET /core/runtime/info`） |
| | **`/core restart`** — 结束占用 Core 端口的进程并重新拉起 runtime（不经 Core HTTP API） |
| | **`/core help`** — 打印（脚本模式用的）子命令帮助，供需要查参数名时参考 |
| **`/executer …`** | 读写本机执行器配置（兼容拼写 **`/executor`**） |
| | `config.allow_paths_outside_workspace get \| set true\|false` |
| | `config.workspace_root get \| set <path>` |
| **`/agent`**、**`/next`**、**`/a`** | 在多个逻辑 agent 之间切换（会清空当前会话 id，下一条消息开新对话）。 |
| **`/history`**、`/hist` | 重新从服务器拉取**当前会话**历史并清屏后显示。 |

在已安装 **`prompt_toolkit`** 的环境下，还可以：

- **Tab**：补全以 `/` 开头的指令；若有多候选会先补到公共前缀并列出候选项。
- **F2**：切换 agent（与 `/agent` 同类）。
- **输入区为空时 Esc**：打开会话列表，↑↓ 选择、Enter 进入；进入后会载入该会话历史。
- 若 IDE 占用了 **F2**，请用 **`/agent`**。

### 网络约定（背景信息）

- **Core**：默认 `http://127.0.0.1:18300`（代码常量 `RUNTIME_BASE_URL`）。
- **登录默认远端**：`https://flops.xenotech.studio/`（交互登录走该默认值；若必须通过参数指定其它服务器，需在 `/core login …` 或脚本模式中携带 `--server`，详见 `/core help`。）

---

## 脚本模式（可选）

若在启动时**附带参数**（例如 `flops chat --message "…"` 或 `flops login --user-id …`），会走 **argparse 一次性执行**路径，适合自动化或 CI，**不是日常手动使用方式**。能力与交互模式里 **`/core …`** 对齐；参数列表请在外壳执行 **`flops --help`** / **`flops <子命令> --help`** 查看（源码开发可用 `yarn cli -- --help`）。

---

## 故障排查

- **Core 起不来 / 一直连不上 18300**：确认无其它程序占用该端口；若曾用旧版 Flops Desktop 或其它 runtime，先结束对应进程再重试。开发时可用 `yarn cli` 确保拉起的是本仓库 `runtime.py`。
- **拉 agent 列表异常（如 HTTP 404）**：常见原因是 **18300 上跑的不是当前版本的 Core**（过旧、未注册 `GET /core/agents`），或端口被其它进程占用。可先关闭旧 Desktop / 旧 runtime，再使用与 CLI 同包的 `flops-core` 或本仓库 `python_core/runtime.py`。

---

## 相关路径

| 路径 | 说明 |
|------|------|
| `python_cli/flops_cli.py` | CLI 入口与实现（源码） |
| `python_core/runtime.py` | 本机 Core 启动脚本（源码） |
| `scripts/run-cli-dev.js` | `yarn cli`：强制优先源码 runtime |
| `scripts/build-cli.js` | PyInstaller 构建 CLI 安装目录 |
| `scripts/build-headless.js` | 组装 CLI + Core + `bin/flops` 包装脚本 |
| `docs/core-api.md` | Core HTTP API 说明 |
