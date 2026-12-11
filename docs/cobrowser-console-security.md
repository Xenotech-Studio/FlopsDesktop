# CoBrowser Console 日志只读工具安全边界

`local_browser_console` 只查询或显式清空 FlopsDesktop 已打开的普通 CoBrowser 网页窗口日志。它用于
让当前 Agent 诊断页面已有的 Console 输出，不是通用调试或脚本入口。`action` 缺省为 `query`，旧调用
保持原义；只有明确传 `action=clear` 才会清空。

扩展后的工具要求执行端能力 `executor.browser.console.v2`；新执行端同时保留上报 v1。服务端不会把含
`clear` 的新 schema 路由给只实现 v1 的旧执行端，避免旧端把清空请求误当成普通查询。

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
- 查询的 `document_scope` 缺省为 `all`；`current` 固定到查询开始时的当前文档代次，`specified` 必须
  同时给出非负整数 `document_seq`。筛选不改变采集或缓冲内容。

## 清空、游标与并发

- `clear` 仍先走 `resolveWindow`，只能清空当前对话有权访问的一个普通窗口；不能批量清空、不能接触
  无痕窗口，也不会关闭、导航、激活或切换标签页。
- 清空始终作用于该窗口的整个 Console 缓冲。模型的严格工具网关可能把 schema 中的可选字段补成
  `null`、空数组或数值默认值；路由会按 `action=clear` 忽略所有查询字段，避免这些填充值阻断清空。
- 同理，`document_seq` 只在 `document_scope=specified` 时消费；`all` / `current` 会忽略网关填入的
  `document_seq`。模型 schema 将所有可选字段显式声明为 nullable，缺失和 `null` 语义一致。
- Electron 主进程事件循环按顺序处理采集和清空。返回的 `cleared_through_seq` 是清空动作实际处理前
  已分配的最大序号；随后到达的日志从返回的 `next_seq` 继续。`capture_id` 和 `seq` 不重置，旧游标
  不会与清空后的记录碰撞；`clear_generation`、`cleared_at` 和累计数明确清空历史。
- `dropped_entries` 只累计环形缓冲溢出，不把显式清空混入其中；清空条数单独由 `cleared_entries` /
  `cleared_entries_total` 报告。清空仍只改内存，不产生持久化审计副本或敏感日志备份。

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
