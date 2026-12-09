# CoBrowser Console 日志只读工具安全边界

`local_browser_console` 只查询 FlopsDesktop 已打开的普通 CoBrowser 网页窗口。它用于让当前 Agent
诊断页面已有的 Console 输出，不是通用调试或脚本入口。

## 授权与隔离

- 查询复用普通浏览器工具的 `resolveWindow`：只能访问当前对话拥有、或明确共享进当前对话的窗口。
  `window_id` 为空时只读取该对话自己的 Agent 活动窗口；其它对话的窗口会被明确拒绝。
- 无痕窗口由独立模块和内存 session 管理，从不进入普通 `windows` / `convs` 注册表，也不安装本采集器。
- 采集器只监听 Electron 主进程的 `console-message` 事件。它不调用 `executeJavaScript`，不安装网页
  preload，不打开 CDP/远程调试，不向网页注入内容，也不提供网络目标发现或扫描。

## 生命周期与限额

- 起点是普通窗口当前本机 WebContents session 的创建时刻；返回 `capture_id` 和
  `capture_started_at`。休眠后恢复会得到新的 session/起点，关闭窗口或退出应用会永久丢弃缓冲。
- 日志只在该窗口对象内存中保存，不写文件、设置、历史、服务端元数据或同步通道。
- 每窗最多 256 条且最多 256 KiB；单条消息最多 8 KiB。超限从最旧条目开始丢弃，并返回
  `oldest_seq` / `next_seq` / `dropped_entries`。
- 单次最多返回 100 条、64 KiB（默认 50 条），用 `truncated` 明示结果是否还有截断。
- `document_seq` 区分同一窗口内的顶层文档导航；`since_seq` 支持增量读取。

## 类型与敏感信息

级别统一为 `debug`、`info`、`log`、`warn`、`error`。明显的未捕获异常或未处理 Promise 拒绝标为
`type=exception`；其它记录为 `type=console`。Electron 没有为所有框架异常提供可靠结构化分类，工具
不会猜测更细的异常类。HTTP(S) `source` 会移除 query 和 fragment，但消息正文由页面产生，仍可能
含 token、表单值或业务数据；Agent 仅应在确有诊断需要时查询和展示。

## 开发者工具与外部调试入口迁移

旧的“开发者工具增强模式”及 `cobrowserDevtoolsEnhanced` 设置已移除；读取旧设置文件时会删除该键。
应用不再添加 `--remote-debugging-port` / `--remote-allow-origins`，不读取 `DevToolsActivePort`，也不再
把该文件中的端口视作 Flops Core 内部端口。后果是依赖这个应用内开关的外部 CDP 客户端将无法连接；
这是刻意收窄攻击面，不提供替代外部入口。F12、现有菜单、停靠/独立窗口以及已有 Agent 浏览器工具
继续使用 Electron 进程内调试连接，不受影响。
