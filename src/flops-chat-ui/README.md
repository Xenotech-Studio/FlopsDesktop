# flops-chat-ui

共享聊天 UI 模块（与 `flowdoc-editor-core` 一样放在 `src/` 下）：纯展示层，无业务/宿主依赖。

- **ToolBlock/**：工具调用卡片（默认卡片 + 自定义卡片注册表）
- **ExpandableResult** / **MarkdownContent**：结果展开、Markdown 渲染
- **ChatMessageList**：消息列表纯展示（数据与回调由宿主通过 props 传入）
- **mergeDocumentBlocks** / **formatMessageTime**：展示用工具函数

引用方式：`import { ... } from "@/flops-chat-ui"`。
