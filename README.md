# FlopsDesktop

Electron 桌面端，聊天界面 + 本机执行器。

## 开发者说明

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
