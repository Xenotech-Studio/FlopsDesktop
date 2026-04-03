# FlopsDesktop

Electron 桌面端，聊天界面 + 本机执行器。

## 开发者说明

**Electron 渲染进程中的 `localStorage` 不会持久化**（进程或数据目录变化后可能丢失），因此不要用其存储用户偏好。需要持久化的设置应通过主进程写入 `userData` 下的 `settings.json`（如关闭窗口行为、是否在模型下拉框显示价格等），参见 `main.js` 中的 `readWindowCloseSetting` / `writeWindowCloseSetting` 及 `core:settings:*` IPC。


# Flops Core

### Debugging toolcall

```bash
FLOPS_EXEC_STREAM_DEBUG=1 python python_core/runtime.py 
```