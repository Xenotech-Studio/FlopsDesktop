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


# Flops Core

### Debugging toolcall

```bash
FLOPS_EXEC_STREAM_DEBUG=1 python python_core/runtime.py 
```