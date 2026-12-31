# FlopsDesktop

Electron 桌面端，聊天界面 + 本机执行器。

## 开发者说明

macOS 正式构建与首次签名/公证配置见 [macOS 构建与公证](docs/build-mac.md)。每台 Mac 首次配置本地忽略文件 `upload-config.json` 后，后续直接运行 `yarn build`。

### macOS dev Cookie 加密（手动启用）

先自行退出使用本仓 Electron 的 dev 进程及 Helper，然后在本仓执行 `yarn fuse:dev`。
脚本只改 `node_modules/electron/dist/Electron.app`：检查占用 → 开启 Cookie fuse →
保留 entitlements/runtime flags 并 ad-hoc 重签 → 校验签名与 fuse。已开启且签名有效时不重签。
占用、检查超时或检查失败均拒绝修改；不会 kill、启动 Electron、访问 Keychain 或修改用户数据。
执行期间不要同时启动 dev 或运行 yarn install。脚本锁只防止两个脚本并发，不阻止外部启动应用。

`yarn install` 重装/更新 Electron 时会还原原装二进制（普通无变更 install 不一定重装），之后须重跑
`yarn fuse:dev`，**再**启动 `yarn dev`。没有自动接入 postinstall/predev。macOS 启动时的进程确认和内核复用规则见
[开发版启动说明](docs/macos-development-identity.md#existing-instances-and-data)。开启过加密的 profile 不应再用 fuse 关闭的二进制打开。
脚本失败后不要启动签名不完整的副本，重跑脚本可补签；必要时退出所有实例后重装 Electron 再启用。

dev 可用 OSCrypt/Keychain 加密，不要求正式 Developer ID 才能尝试，但 ad-hoc 不是跨版本稳定身份。
首次创建/访问条目、旧条目 ACL 不匹配、Keychain 锁定、Electron 更新或重签时可能提示授权；
不能保证无弹窗，也不能断言每次启动都弹。只改业务 JS 不会自动重签 Electron。
拒绝/锁定可能导致密钥不可用和 Cookie 持久化失败，需要实际验收，不能把 fuse=Enabled 当作落盘成功。
不要用“允许所有应用”、`security ... -A`、mock keychain 或修改生产条目 ACL 来消除提示。
固定条目名称本身不能稳定签名身份；长期免提示开发环境应另配稳定签名身份（本脚本不配置证书）。
dev/正式版可能共享 app 名称对应的 Keychain 条目及默认 userData，不能假设完全隔离。
只改本仓二进制不改 `/Applications`，但身份变化可能重新触发 TCC/Keychain 授权。
保留现有签名权限，不关闭 Chromium sandbox；仍需人工确认 dev 启动、渲染和媒体功能正常。

依据：[Electron 45 fuse](https://github.com/electron/electron/blob/v45.0.0/docs/tutorial/fuses.md#cookieencryption)、
[safeStorage 签名与 Keychain](https://github.com/electron/electron/blob/v45.0.0/docs/api/safe-storage.md)、
[Apple Keychain 身份追踪](https://developer.apple.com/library/archive/technotes/tn2206/_index.html)。

#### 人工运行时验证（会启动一个 Electron 进程；不要在正在工作时执行）

自行退出 dev 后执行。探针不创建窗口、不访问网站；Keychain 仍可能弹系统授权框。
使用独立临时 profile 和测试 app 名，不读写真实 Cookie，不验证真实 Flops 条目的既有 ACL。

```sh
yarn fuse:dev
probe_dir=$(mktemp -d /tmp/flops-cookie-probe.XXXXXX)
./node_modules/.bin/electron scripts/probe-cookie-encryption.cjs "$probe_dir"
# 等上面进程自行退出后，只查计数，绝不 SELECT Cookie value 本身：
sqlite3 -readonly "$probe_dir/Partitions/cookie-probe/Cookies" \
  "SELECT count(*) AS total, sum(length(value)>0) AS plaintext, sum(length(encrypted_value)>0) AS encrypted FROM cookies;"
```

预期 `1|0|1`。`1|1|0` 表示未加密；零行/无数据库或报错不算通过。
不要删除 Keychain 条目进行重试。探针 profile 保留供排查；只在确认路径后自行移走这个临时目录。
真实 `yarn dev` 的体验还需单独核对：正常启动、授权提示是否可接受、退出再启动后登录是否保留。
正式发布仍必须走原有 fuse + 签名 + 公证门禁，ad-hoc 验证不等于可发布。

### Git 子模块（必做）

本仓库依赖 `src/userSystem`、`src/flowdoc-editor-core`、`src/flops-chat-ui` 等 **git submodule**。若直接打开工程就运行 `yarn` / `webpack` 且未检出子模块，会出现 **`Can't resolve '../userSystem/index.js'`** 等错误。

- **单独克隆本仓库**：`git clone …` 后务必执行  
  `git submodule update --init --recursive`
- **在 Flops 父仓库里使用 `Flops/` 子目录**：请在 **Flops 仓库根目录** 执行  
  `git submodule update --init --recursive`（会递归拉取 FlopsDesktop 及其内部子模块）

安装依赖时 `postinstall` 会尝试自动执行 `git submodule update --init --recursive`；若仍失败，请手动执行上述命令并检查 SSH 对 GitHub 的访问权限。

**Electron 渲染进程中的 `localStorage` 不会持久化**（进程或数据目录变化后可能丢失），因此不要用其存储用户偏好。需要持久化的设置应通过主进程写入 `userData` 下的 `settings.json`（如关闭窗口行为、是否在模型下拉框显示价格等），参见 `main.js` 中的 `readWindowCloseSetting` / `writeWindowCloseSetting` 及 `core:settings:*` IPC。


### Python 依赖（源码运行必做）

`yarn dev` 通过 `main/runtime.js` 启动本仓库的 `python_core/runtime.py`，
依赖清单是 `python_core/requirements.txt`。`yarn` 不安装 Python 依赖；
源码启动也不会执行构建脚本中的 pip 安装步骤。

Windows 默认使用 PATH 中的 `python`，也可通过 `PYTHON_EXECUTABLE` 指定解释器。
安装依赖与启动桌面端必须使用同一个 Python 环境。在 `FlopsDesktop` 目录的
PowerShell 中执行（先激活要使用的 conda / venv 环境）：

```powershell
$env:PYTHON_EXECUTABLE = (python -c "import sys; print(sys.executable)").Trim()
& $env:PYTHON_EXECUTABLE -m pip install -r python_core/requirements.txt
& $env:PYTHON_EXECUTABLE -c "from python_core.client import srp_client; from python_core.shared.service.server import run_server; import websocket"
yarn dev
```

`PYTHON_EXECUTABLE` 使用绝对路径，避免 Electron 重建 PATH 后选到其它环境。
登录加密模块延迟导入依赖，因此仅运行 `runtime.py --help` 不能确认登录依赖齐全。

# Flops Core

### Debugging toolcall

```bash
FLOPS_EXEC_STREAM_DEBUG=1 python python_core/runtime.py 
```
