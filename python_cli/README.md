# Flops Desktop — 命令行（CLI）

`flops_cli.py` 是 Flops 桌面生态下的命令行入口：**只与本机 Core（runtime）通信**，不直接请求远端 Flops 服务器。行为与桌面 GUI 一致：需要访问 Core 的操作前会 `ensure_runtime()`，检测 `http://127.0.0.1:18300` 是否就绪，未运行则自动后台拉起。

更完整的 HTTP 约定见仓库内 [`docs/core-api.md`](../docs/core-api.md)。

---

## 用户使用（安装包 / zip，无需 Python）

CLI 会通过 **PyInstaller** 打成独立目录（例如 `flops-cli/`，内含 `flops-cli` 或 Windows 下的 `flops-cli.exe`）。**最终用户不需要安装 Python，也不需要 `pip install` 任何依赖**。

**当前**：解压安装包（zip 等）后，直接运行包内提供的入口即可（见下节 Headless 目录结构）。

**在线安装（Linux / macOS）**：Flops 服务端提供 `GET /api/cli/install`（bash 脚本）与 `GET /api/cli/info`（JSON，含可复制的 Bash 和 PowerShell 安装命令）。管理员在 Web 后台上传并发布 headless 包后，用户可在 **Web / 桌面端设置 →「命令行 CLI」** 复制指令。维护者在本仓库执行 **`yarn cli:build-upload`**（见 `scripts/build-cli-upload.js`）可构建并上传 `flops-headless-*.tar.gz`。上传使用的 CLI 版本号来自 `cli_version.txt`（可用环境变量 `FLOPS_CLI_VERSION` 临时覆盖）；**发版说明**维护在 **`python_cli/changelog.json`**（与 `src/changelog.json` 相同结构：对象数组）。每次上传会把**整份** `python_cli/changelog.json` 与 **整份** `python_core/changelog.json` 一并提交，覆盖服务端对应存储。脚本会把包解压到 `~/.local/share/flops-cli/versions/<版本>` 并 `ln -sf …/bin/flops ~/.local/bin/flops`（若包为 zip 则仅支持手动下载，脚本会提示）。
安装命令会在完整下载 HTTPS 脚本后执行。生产主站发生连接故障时会尝试 Flops 中继，脚本中的版本元数据和安装包下载也支持中继。Windows 请在 PowerShell 中执行对应命令。安装和 `flops update` 可独立于 Core 运行。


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

## 网盘（`drive`）

列出、上传、下载 **FlowDrive** 网盘内容。`download` 走广义 ref（含跨用户公开分享、COS 直链）时**可以**不依赖登录态；`ls` / `upload` / `configure` / 自身网盘下载仍然**需已登录**（`login` 或交互里按提示登录）。本机 **Core 正常运行**（默认同端口 `18300`）。

- **`drive ls`**：列表经 **Core → Flops 代理** 访问网盘元数据接口（与网页列表同源）。
- **`drive upload` / `drive download`**：由 **Core 直连网盘存储域名**传文件，不经 Flops 转发文件流。
- **`drive configure`**：对已存在文件或文件夹设置是否公开分享（`--shared` 或 `--share on` / `--share off`），需登录。

从源码目录开发时，子命令前多写一层 `--`，例如 **`yarn cli -- drive ls`**；已安装 `flops` 时直接 **`flops drive ls`**。

### 目录 ref（`drive ls` / `drive upload` 的 `--parent`）

与网页地址栏「从网盘根起的路径」一致（模块说明见 `python_core/shared/flowdrive_paths.py`）：

| 写法 | 含义 |
|------|------|
| **省略** `--parent` | 网盘根目录（你账号下自动创建的「drive」根之下用户可见区域，与 CLI 打印的「当前目录」一致）。 |
| **`文件夹/子文件夹`** | 从根起用 `/` 分隔，按**文件夹名**逐级解析；**不区分大小写**（路径不要以单独的 `/` 开头）。 |
| **`id=<UUID>`** 或 **裸 UUID** | 直接使用该文件夹或文件的 ID（与网页只用 ID 打开等价）。 |

> `--parent` 兼容裸 UUID，是历史行为。`download REF` 已收紧（见下）。

### 文件 ref（`drive download <REF>`）

下载命令的 `<REF>` 接受**五种形态**，**优先级自上而下**判断：

| 形态 | 示例 | 说明 |
|------|------|------|
| 自身网盘路径 | `公司资料/产品手册.pdf`、`/公司资料/产品手册.pdf` | 当前登录用户网盘下，前导 `/` 可有可无；最后一段是文件名（不区分大小写）；含空格/中文请加引号。 |
| `drive://<userid \| ~>/<path>` | `drive://steven/公司资料/产品手册.pdf`、`drive://~/公司资料/产品手册.pdf` | 显式指定网盘所有者；`~` 表示当前登录用户。**必须**给 userid，`drive://公司资料/...`（缺省 userid）会被拒绝。 |
| `id=<UUID>` 严格形 | `id=6f9d8a3e-1c2b-4f5a-9abc-1234567890ab` | 整串恰为 `id=` + UUID 且**不含斜杠**。 |
| 网页 URL | `https://drive.xenotech.studio/<userid>/<path>` | FlowDrive 网页分享/直接访问的 URL；跨用户须命中 `publicShare` 链。 |
| 腾讯云 COS HTTPS 直链 | `https://flowdrive-12345.cos.ap-shanghai.myqcloud.com/raw/x.bin?sign=...` | 仅限 `*.myqcloud.com`。**这条不需要登录态**。 |

**已经不再支持**（行为变更）：
- **裸 UUID**（如 `flops drive download 6f9d8a3e-…`）：现在被当作「文件名为该 UUID 的相对路径」，通常 404；要按 ID 下载请用 `id=<UUID>` 显式形式。
- 其他域名的 `https://` URL（如 `example.com`）：直接拒绝，避免变 wget。

**歧义化解**：仅当整串**恰好**是 `id=<UUID>` 且不含 `/` 时才识别为 ID；像 `id=foo/bar.pdf` 一律按路径解析（保留「文件夹名以 `id=` 开头」的合法用法）。

**用户ID 限制**：FlowDrive 用户ID 必须为 ASCII 英数字 + `_`/`-`（首位非连接符，长度 ≤64），且不可为 `~`。任何不符合的 user 段在 `drive://` / 网页 URL 里会被拒绝。

### 常用示例

```bash
# 列出当前网盘根下内容（人类可读表格）
flops drive ls

# 列出某子目录（路径含空格时请加引号）
flops drive ls --parent "公司资料/周报"

# 使用文件夹 id
flops drive ls --parent id=a1b2c3d4-e5f6-7890-abcd-ef1234567890

# 原始 JSON（含 parent_id、每条文件的 id / name / size 等）
flops drive ls --json

# 上传一个或多个本地文件到网盘根
flops drive upload ./笔记.txt ./图.png

# 上传到指定目录，且上传后即公开分享（匿名可读，受服务端 publicShare 规则约束）
flops drive upload ./对外材料.pdf --parent "共享/外发" --share

# 对已存在的文件关闭公开分享
flops drive configure "共享/外发/对外材料.pdf" --share off

# 按 id 打开公开分享（以下三种等价）
flops drive configure id=a1b2c3d4-e5f6-7890-abcd-ef1234567890 --share
flops drive configure id=a1b2c3d4-e5f6-7890-abcd-ef1234567890 --share on
flops drive configure id=a1b2c3d4-e5f6-7890-abcd-ef1234567890 --shared

# === 下载（download）：五种 ref 形态 ===

# 自身网盘相对路径（前导 / 可有可无，含中文/空格请加引号）
flops drive download "公司资料/产品手册.pdf" -o /tmp/手册.pdf
flops drive download "/公司资料/产品手册.pdf"

# 显式指定用户的 drive:// 路径（~ 表示自己）
flops drive download "drive://steven/公司资料/产品手册.pdf" -o ~/Downloads/x.pdf
flops drive download "drive://~/公司资料/产品手册.pdf"

# 严格按 ID（必须 id=<UUID> 形式）
flops drive download id=6f9d8a3e-1c2b-4f5a-9abc-1234567890ab -o /tmp/论文.pdf

# 网页 URL（自己的或别人公开分享）
flops drive download "https://drive.xenotech.studio/steven/公司资料/产品手册.pdf"

# 腾讯云 COS HTTPS 直链（无需登录）
flops drive download "https://flowdrive-12345.cos.ap-shanghai.myqcloud.com/raw/x.bin?sign=..."
```

上传/下载结果也可加 **`--json`**，便于脚本解析。

### 与交互模式的关系

网盘子命令是 **外壳一次性执行**用的；交互 REPL 里如需同等能力，可用 **`/core drive ls`**（及带 `--parent` 等参数），与上面 `flops drive …` 等价。

### Agent 工具：`local_flowdrive_download`

云端 Agent 也有等价能力：在 `/tools/flowdrive` 包下注册的 **`local_flowdrive_download`** 工具接受同一组 ref 形态（自身路径、`drive://<user|~>/<path>`、`id=<UUID>`、网页 URL、COS 直链），**下载到执行端本机**（即用户这台 Flops Desktop）。Agent 调用时只需传 `ref`、可选 `output_path`、多机时传 `executor_id`；语义与 CLI `drive download` 一致。需要执行端在线并具备 `executor.files.write`。

---

## 私有端口转发（`ports`）

把本机一个**回环开发服务端口**（Vite / Next / 自写服务等）导出给**同一账号的其它已注册执行端**，在那台设备上导入到它自己的 `127.0.0.1`。字节流经 Flops server 内置中继转发：不开放公网、不跨账号、不进局域网，也不是任意代理。

```bash
# 设备 A：导出本机 5173（必须是当前 OS 用户的进程在回环上监听）
flops ports export 5173 --name vite
# 设备 B：看同账号有哪些导出，导入到本机 127.0.0.1（默认同端口号，冲突时用 --local-port）
flops ports ls --remote
flops ports import ex_XXXXXXXXXXXX --local-port 5173
# 两边都可以看 / 撤销；撤销立即断开所有长连接（含 WebSocket / HMR）
flops ports ls
flops ports revoke ex_XXXXXXXXXXXX      # 导出方：export id 或端口号
flops ports revoke im_XXXXXXXX          # 导入方：import id 或本地端口号
```

所有子命令都支持 `--json`。要点：

- **只经本机私有控制通道**（Windows 命名管道，显式 DACL 仅当前用户；macOS / Linux 为 `~/.flops-desktop/portfwd/control.sock`，0700 目录 + 对端 uid 校验），不走 18300 HTTP API；**不会自动拉起 Core**，Core 没在跑时直接报 `core_not_running`。
- **不可导出**：1024 以下端口、远程管理 / 调试端口（RDP、WinRM、VNC、9222、9229、OAuth 回调 1455）、Core 自己的内部端口（Core API、浏览器桥、CDP、导入监听）、调试协议端点、别的 OS 用户的服务。
- 导入监听只绑 `127.0.0.1`，且只接受本 OS 用户进程发起的连接。
- 全部状态只在内存：Core 重启、登出、掉线即清空，**不自动恢复**；导入授权短时续期，导出方离线 / 撤权后自动拆除。
- 设备身份沿用现有执行端边界：账号 token 确认账号，`device_id` 由客户端自报并按账号内执行端目录路由；它不是不可伪造的物理设备凭据。持有账号 token 的客户端可注册或冒用设备 ID，这是所有执行端能力共享的既有信任限制，未来统一治理。
- 中继地址：`FLOPS_PORTFWD_RELAY_URL` > `~/.flops-desktop/config.json` 的 `portfwd_relay_url` > 由登录服务器推出（`/portfwd/v1/session`）。非回环中继必须 `wss://`。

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
| `python_cli/ports_cli.py` | `flops ports`：经本机私有控制通道驱动端口转发 |
| `python_core/portfwd/` | Core 侧端口转发（中继会话、导出 / 导入、流控、控制通道） |

## 本机 coding agent 管理

`flops coding` 用当前 OS 用户的私有控制通道连接已启动的 Core。支持 Linux、macOS 和 Windows。请先启动支持此命令的 Core。配置和启动使用 Core 识别的用户目录、供应商 CLI 和启动策略。Agent ID 为 `claude`、`codex`、`cursor`、`agy`。Linux 会员模式在启动前验证认证隧道，预检失败时拒绝启动。启动后通过进程代理设置接入会员桥，这些设置不具备 OS 级出站隔离。

裸命令列出 Core 可发现的 Agent，`-v` 加上简要代理状态。`show` 即使 Agent 尚未安装也会显示设备上的代理配置。

```text
flops coding [-v]
flops coding show AGENT
flops coding set-proxy AGENT ADDRESS|bridge|direct
flops coding install AGENT [--proxy ADDRESS|bridge|direct] [--setup-proxy ADDRESS|bridge|direct]
flops coding update AGENT [--setup-proxy ADDRESS|bridge|direct]
flops update [--beta] [--version X.Y.Z]
```

`set-proxy` 修改以后启动的 Agent。地址可写 `127.0.0.1:7890` 或 HTTP(S) URL。`bridge` 是原有 `member` 模式的新名称，旧值和旧命令继续可用。

`coding install` 的 `--proxy` 在安装成功后保存为运行代理。`--setup-proxy` 只用于本次安装。未显式指定时，有 bridge 权益的账号默认使用 bridge，已知无权益或未登录时默认直连。已有的运行代理配置会保留，除非显式指定 `--proxy`。权益未知会报错，bridge 失败不会重试直连。若已安装，命令立即提示并退出。`coding update` 需要已安装的 Agent，保留运行代理。AGY 调用原生 `agy update`，因为其安装脚本在检测到已有二进制时会直接退出。其余 Agent 使用已有的供应商安装入口。安装成功后用 `flops coding run AGENT` 启动，登录由 Agent 自己处理。供应商脚本及其下载域名能否经选定的代理访问取决于实际网络和供应商发布。Linux 和 Windows 使用进程代理设置。AGY 安装仅执行与已审阅版本 SHA-256 完全相符的官方脚本。脚本变更时会明确拒绝执行。Flops 不限制安装、更新或供应商脚本的总执行时长。托管下载和 bridge 仍有单次网络操作的超时，供应商脚本也可能有自己的网络时限。Unix 上的 AGY 安装单独显示 release manifest 和 payload 阶段。终端用一行刷新阶段、代理和已运行时间，重定向时只记录阶段或代理变化及最终结果。进度使用固定状态，避免显示供应商日志中的地址或其他数据。如果 CLI 在取得作业 ID 前失去联系，安装可能已开始。确认结果前不要重复提交。安装作业只对提交时的 Flops 账号可见。重新登录同一账号可恢复访问该 Core 仍保留的作业。未登录安装使用本机的匿名作用域，仍可直连。如果提交运行代理前换号、登出后重新登录，或本机登录凭据变更，Core 拒绝保存，并明确提示供应商安装已经完成、运行代理未保存。若在查询进度时失去联系，安装可能仍在运行。Ctrl-C 会请求 Core 取消安装。POSIX 平台会终止该步骤原有的独立进程组，Windows 会在当前步骤结束后取消余下工作。下载安装步骤已经启动时，Core 会明确提示无法确认脱离原进程组的子进程已停止。供应商安装步骤若已启动，安装变更也可能已发生。

旧的顶层 `flops install` 参数语义保持兼容。Flops 自更新首选 `flops update`，`flops upgrade` 继续可用。

`flops update` 安装新包，正在运行的 Core 会继续服务。完成现有任务后按正常方式切换 Core，登录和登出继续使用原有本机会话。安装命令只向当前 HTTP Core 对应的进程提交作业。不同端口共享同一数据目录仍按单实例使用。如果保存代理前无法确认 Core 仍在管理该数据目录，会跳过保存。如果文件替换期间失去确认，CLI 会提示运行代理结果未确认。

```text
flops coding proxy get AGENT [--json]
flops coding proxy set AGENT direct|member|local [--url ADDRESS] [--if-revision REV] [--replace-http-proxy] [--json]
flops coding proxy check AGENT [--fresh] [--json]
flops coding run AGENT [--cwd DIR]
flops coding list [AGENT] [--background] [--json]
flops coding interrupt AGENT DISPLAY_ID [--json]
```

- `local` 必须给 `--url`，支持无凭据的 HTTP(S) 地址，也可写成 `HOST:PORT`。保存影响之后启动的进程。`--if-revision` 使用 `proxy get` 输出的修订号，可防止覆盖并发更新。`--replace-http-proxy` 仅确认替换已有 HTTP(S) 代理键。
- `proxy check` 验证已配置的会员线路，`--fresh` 要求新探测。会员启动由 Core 复核权限与线路，失败时保留原配置并报告错误。旧配置仍按既有策略解释。
- `run` 使用当前真实终端并要求 Core 已登录。默认目录为调用目录，`--cwd` 可选择本机目录。Core 仍检查该目录中的代理覆盖。进入后按供应商自己的方式交互与退出。Windows 为此入口创建私有标准伪控制台，Ctrl-C 按键透传给原生程序，效果取决于程序自身的输入模式和处理方式；无法确认控制台归属时启动失败，不会重试目标。关闭终端会结束该会话的受管进程树。
- `list` 显示当前账号在本机 Core 下的活动会话，包括前台终端，`--background` 仅显示有后台任务的会话。`interrupt` 使用完整 `DISPLAY_ID` 向可打断的任务发出请求，执行终态可随后通过 `list` 查看。前台交互终端由其附着客户端控制。
