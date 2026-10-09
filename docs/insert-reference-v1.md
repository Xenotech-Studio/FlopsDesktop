# insertReference v1：接口契约与阶段 1 实施边界

> 状态：`insertReference` 已作为正式对外 API 公开，接入请见 [insertReference 模块页](/docs/build/cobrowser-web-api/insert-reference)。下文保留阶段 1 的实施记录与历史验收边界，不代表当前发布状态；其中 HTTPS-only 资源 URI、每次确认目标、统一拒绝加密会话的描述已被新契约替代。当前规则为 resource.uri 支持 HTTP/HTTPS、相应 scope 授权后免确认、加密对话仅缺钥时拒绝。阶段 2 清单不应据此视为全部已实现。

本文件是跨端协调基准。阶段 1 仅实现同机 Desktop Cobrowser → 用户确认 → 当前对话 composer 草稿；没有发送、读取资源、服务端来源认证或跨设备中继。实现依据见文末索引。阶段 2 项目均明确标为待协调。

## 1. 最终网页接口

```ts
type InsertReferenceParams = {
  schemaVersion: 1;
  provider: string;
  type: string;
  requestId?: string;
  resource: { uri: string; revision?: string };
  display?: {
    title?: string;
    subtitle?: string;
    icon?: 'external' | 'document' | 'issue' | 'workflow' | 'dataset' | 'link';
  };
  access?: { mode: 'link_only' } | {
    mode: 'public_https'; url?: string;
    mediaType?: 'text/plain' | 'text/markdown' | 'application/json';
  };
  documentation?: { url: string };
  snapshot?: { text: string; mediaType: 'text/plain' | 'text/markdown' };
};
type InsertReferenceResult =
  | { success: true; requestId: string; kind: string; outcome: 'inserted' | 'already_present' }
  | { success: false; requestId?: string; reason: InsertReferenceError;
      field?: string; retryAfterMs?: number };
type InsertReferenceError = 'invalid_params' | 'unsupported_version' | 'unsupported_access'
  | 'invalid_url' | 'payload_too_large' | 'request_conflict' | 'forbidden'
  | 'busy' | 'declined' | 'cancelled' | 'timeout' | 'unavailable' | 'encrypted_unavailable';

window.flops.insertReference(params: InsertReferenceParams): Promise<InsertReferenceResult>;
```

`window.flops.version` 保持 **1**：新增方法不增加主接口版本。`schemaVersion` 独立控制外部引用格式；v1 必填且必须为数字 1。网页先检查 `typeof window.flops?.insertReference === 'function'`。返回值不包含会话 ID、composer 内容、内部 ref key、授权表或来源凭据。

```js
const result = await window.flops.insertReference({
  schemaVersion: 1,
  provider: 'hololab',
  type: 'workflow_node',
  requestId: crypto.randomUUID(),
  resource: { uri: 'https://hololab.example/workflows/42/nodes/7', revision: 'r2' },
  display: { title: '发布流程', subtitle: '校验节点', icon: 'workflow' },
  access: { mode: 'link_only' },
  documentation: { url: 'https://hololab.example/docs/workflows' },
  snapshot: { text: '节点说明：运行单元测试。', mediaType: 'text/plain' },
});
```

## 2. 精确校验与默认值

所有对象只接受表中/签名中列出的字段，字段不支持 `null`。未知字段（包括任意层级的 `__proto__` / `constructor` / `prototype`）拒绝；不得传入原始 FlowRef、HTML 图标、脚本、HTTP headers、token、cookie、工具名、设备 ID 或目标对话 ID。仅 JSON 值；循环、函数、非有限数值等拒绝；网页桥限制嵌套深度 6，主进程再次严格解析整个 schema。

| 字段 | 必填、类型与限制 | 默认/含义 |
|---|---|---|
| `schemaVersion` | 必填，数字 1 | 未支持版本拒绝新请求 |
| `provider` | 必填，1–48 ASCII；`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$` | `flops/system/builtin/internal` 保留；其余无需注册 |
| `type` | 必填，1–64 ASCII；`^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$` | 可未知；不能决定工具权限 |
| `requestId` | 可选，1–64 ASCII；`^[A-Za-z0-9_-]+$` | 缺省主进程生成 UUID；重试应传相同 ID |
| `resource.uri` | 必填，绝对 HTTP/HTTPS URL；输入/规范化结果各 ≤2048 UTF-8 字节 | 用 WHATWG URL 规范化；无用户名密码、空白、反斜杠；必须有 hostname |
| `resource.revision` | 可选，1–128 可打印 ASCII | 资源版本；参与引用身份 |
| `display.title` | 可选，1–160 Unicode 码点 | 默认 `type · 资源 hostname`（系统生成标题不适用网页标题限额） |
| `display.subtitle` | 可选，1–240 Unicode 码点 | 无副标题 |
| `display.icon` | 可选，签名中的固定枚举 | `external`；不接受 URL/SVG/HTML |
| `access.mode` | access 存在时必填，只能 `link_only/public_https` | 省略 access 规范化为 `link_only`；快照独立可用 |
| `access.url` | 仅 public_https，可选，必须 HTTPS，其余同 URL 规则；必须与 resource.uri 同 origin | 默认 resource.uri，默认值同样校验 HTTPS；HTTP 资源不能使用 public_https；与发起网页 origin 可不同，确认卡展示目标 |
| `access.mediaType` | 仅 public_https，可选，上述三种 MIME | 不推断响应类型；v1 不设置隐式 Accept 或发起请求 |
| `documentation.url` | documentation 存在时必填，必须 HTTPS，其余同 URL 规则 | 可跨 origin；只是外部说明链接 |
| `snapshot.text` | snapshot 存在时必填，字符串，≤64 KiB UTF-8；允许空串、换行 | 外部不可信快照；不当作指令或可信系统内容 |
| `snapshot.mediaType` | snapshot 存在时必填，text/plain 或 text/markdown | 不允许 HTML |

标题/副标题/revision/requestId/URL 等单行字段拒绝 C0、DEL/C1 控制字符以及 U+202A–202E / U+2066–2069 双向控制符。字符串不静默修剪/纠错。原始 JSON 与规范化描述各 ≤96 KiB UTF-8；快照字符数 `char_count` 沿用现有 JS UTF-16 code units 口径，不代表字节数。

**kind 只由主进程生成**：`external:${provider}:${type}`；固定三段、两个冒号、最长 122 ASCII 字节。网页传 `kind: 'flowdoc_full'` 直接拒绝；`type: 'local_file_full'` 生成的仍是 external kind，不能进入本地文件分支。其他顶层命名空间全部保留。provider 不是认证品牌；来源 origin + provider + type 共同区分身份。

URL 校验只是声明校验，不是 SSRF 防护：阶段 1 不执行网络访问，也不声称这些 URL 可安全抓取。阶段 2 读取器必须独立校验解析后的 IP、连接地址、每次重定向、响应大小/解压大小、超时与 MIME，禁回环/私网/云元数据，不转发用户 cookie 或 Flops 凭证。

## 3. 桌面端实际链路与权限

1. Cobrowser 顶层文档在 document-start 注入 `window.flops`；独立 sandbox preload 暴露仅可提交 JSON 的窄接口。
2. `browser:insertReference` 主进程处理器检查实际 `event.senderFrame === sender.mainFrame`，并匹配受管理 Cobrowser WebContents；origin 从真实 frame URL 取得，只接收 HTTP/HTTPS 来源。iframe 不注入接口；同源脚本可使用父页面能力，不能把 iframe 当作同源脚本安全隔离边界。
3. 入站必须有正在呈现此标签页的本机对话；绑定 window/document 导航代次、URL、origin、conversationId。网页不能选会话。每窗口至多一个在途请求、滚动一分钟最多 10 个新有效请求；每文档最多缓存 100 个请求 ID，满后 busy，不淘汰后重新插入。
4. 独立本机 IPC 把请求下发给可信主窗口，确认卡列出来源、完整资源 URL、类型、可展开的完整快照和草稿限定。未授权来源显示确认卡与“总是允许”复选框；旧 `*` 没有 insertReference 权限。用户可单次批准，或勾选保存当前显式 scope 快照 `showDocument, insertReference`（不含未来新增 API）。已有 insertReference 授权时不弹卡，直接经主进程授权复核和当前活动 composer 校验插入；授权被撤销则回到确认卡。
5. 只有真实主窗口主 frame 能调用 host 决策 IPC；不经过任意 executor `browser:command` 中继。点击确认后主进程再次验证文档身份，生成 ref；可信 renderer 核对目标仍活动并查询会话元数据。Core 根据本地 K_conv 缓存（含本次从密钥包或父对话解析的密钥）补齐 locked_reason；已解锁加密会话允许插入，缺钥/未明确解锁返回 `encrypted_unavailable`（兼容旧错误码）；删除/非加密锁定/查询失败返回 unavailable。元数据异步返回后再次核对目标。
6. 使用桌面端 `MiniSlateComposer` + 共享 `useComposerReferences` 的 begin/resolve/onReady 生命周期插入 pill；只有真实可见 pill 就绪才写入待发 refs map。已有同 key 的可见就绪 pill 返回 already_present。不会发送消息、改历史消息、自动读取或转发凭证。
7. renderer 回执完成后网页 Promise 返回成功。导航开始/窗口关闭/取消/切换活动目标取消在途请求；180 秒未完成超时。已插入的草稿不会因网页离开而撤回。进程崩溃或 IPC 丢失时不能提供跨进程持久化的 exactly-once 保证；网页不能把“未收到成功”理解为“必然未插入”。

**重试语义**：同文档相同 requestId + 规范化 payload 返回同一个 Promise/已缓存结果，不重插；相同 ID 不同 payload 为 request_conflict。新 requestId 相同引用内容由 composer 去重；用户删掉 pill 后用新 requestId 可重新插入。同 ID 缓存不会因用户删除 pill 而改写。无 requestId 的每次调用均视为新请求。确认时输入不合法不会弹卡。

**授权存储**：grantSchemaVersion 仍为 2；当前显式 catalog 是 `showDocument, insertReference`。新“当前全部”存这两个 scope；历史 `*`、旧客户端继续写的 `*`、旧显式 showDocument 快照都不覆盖新 API。scope 授予插入资格，不授予外部资源读取、品牌认证、发送消息或任意目标选择。

| 错误码 | 确切含义 |
|---|---|
| invalid_params | 类型、未知字段、字符集、长度或 JSON 不合法；通常附 field |
| unsupported_version / unsupported_access | schemaVersion 或 access.mode 不支持 |
| invalid_url | URL 协议/同 origin 规则不满足（resource 允许 HTTP/HTTPS；access/documentation 仅 HTTPS）（基础类型/控制字符可先报 invalid_params） |
| payload_too_large | 原始/规范化 JSON 或快照超限 |
| request_conflict | 同文档同 requestId 携带不同规范化数据 |
| forbidden | 来源、frame 或 host 决策 IPC 身份不允许 |
| busy | 单窗口并发、每分钟速率或每文档缓存已满；速率限制附 retryAfterMs |
| declined | 用户取消/按 Esc |
| cancelled | 页面/窗口/目标失效或操作已过期 |
| timeout | 180 秒仍未完成 |
| unavailable | 无当前本机目标、会话不可用、composer 未就绪、桥不可达或执行失败 |
| encrypted_unavailable | 加密会话缺钥、未解锁，或 Core 未明确确认解锁；已解锁会话支持此入口 |

早期校验/来源拒绝可能没有 requestId；完成 schema 校验后的请求响应带 requestId。错误不泄露 composer 正文或本地文件信息。

## 4. 存储形状与阶段 1 降级

主进程生成现有 FlowRef 顶层字段：key、kind、title、mention_text、content_md、char_count、captured_at、source。key 是 `external-ref:` + SHA-256(origin、kind、规范化完整描述)，包括 display/access/documentation/snapshot，**不含 requestId、时间**；不同来源不共用 key。mention 由主进程按标题 + 外部资源标记 + 来源 host + 摘要前 8 位分配；若当前 refs map 已占用同名 mention，composer 层再分配数字后缀；禁止网页自定 key/mention/source。

```json
{
  "kind": "external:hololab:workflow_node",
  "source": {
    "external": {
      "schemaVersion": 1,
      "resource": { "uri": "https://hololab.example/n/7" },
      "display": { "title": "发布流程", "icon": "workflow" },
      "access": { "mode": "link_only" },
      "provenance": { "status": "desktop_observed", "origin": "https://hololab.example" }
    }
  }
}
```

`desktop_observed` **只表示本机桥观察到的来源**，没有服务端签名。服务端直接导入同样 JSON 不能视为来源已验证；本阶段不使用 `bridge_verified` 或认证品牌标记。snapshot 同时保存在 descriptor 及顶层 content_md；后者沿用现有摘录管道，整份 ref 上限需由服务端阶段 2 对齐（快照重复，不能把 96 KiB 描述上限当成整条 ref 上限）。

未知 provider/type 合法 v1 接受。阶段 1 使用现有共享组件的 **FileText 通用 pill**，显示带外部资源/来源标识的标题；display.subtitle/icon 仅保存声明，暂未做专门图标映射。现有 pill 点击不打开外部 URL，也不进入 local_file 路由。无快照时没有可读取正文；public_https/documentation 仅声明，**没有 resolver、通用读取提示或抓取功能**。后续可按完整 external schema 统一增强，而无需逐 provider 注册。

历史未知版本的只读展示/详情/升级提示由阶段 2 统一实现；本入口对新提交的未知 schemaVersion 直接拒绝。正常草稿/用户显式发送沿用现有 refs 管道，**尚未全局验证服务端/其他端是否完整保留新描述**，阶段 1 成功仅代表本地草稿插入成功。

## 5. 需要 Flops 协调（阶段 2，未实施）

| 负责层 | 协调工作与验收点 |
|---|---|
| backend 协议 | 所有 chat/edit/regenerate/send_queue/fork 入口统一校验 external 三段 kind 与 schema；不得仅凭 kind/source 认定可信；禁止外部数据落内建读取分支；统一大小限额（含重复快照） |
| 来源凭据 | 设计认证提交/签发及消息入口验签；绑定用户、origin、描述摘要、版本；网页不得获取读取 bearer token；无凭据标 unverified，不能伪造 desktop_observed 获能力 |
| backend 读取 | 整族读取提示 + 按 ref-ID 查描述的 resolver；snapshot 不可信文本，link_only 无隐式工具能力；public_https 单独授权/SSRF/重定向/大小限制；provider 适配器必须绑定受验证 origin |
| 加密/存储 | 核实并启用 flops_refs_ciphertext 写入；新描述、快照、来源凭据整体入密文；覆盖草稿、发送、编辑、队列、fork、日志、解密失败；Desktop 已改为仅拒绝缺钥/未明确解锁；发布前仍须核实服务端启用整体 refs 加密写入，本地纯文本草稿未加密 |
| 共享 chat-ui / FlopsWeb | 整族显示 external 标记、可信来源区分、枚举图标/副标题、详情与明确打开目标；未知 schema 惰性降级；保留 source.external；更新共享模块并协调两端指针 |
| FlopsMobile | 独立实现相同校验/展示降级与明确点击行为、历史/编辑还原 |
| 跨设备 Cobrowser | 当前只走本机可信 renderer IPC；远端 executor 的确认、来源证据、活动目标与取消生命周期需设计中继，不能只开放任意 host action 命令 |
| 发布/全局验证 | 按契约校验发送/编辑/草稿恢复/移动端/复制/fork/加密往返，发布后再开放完整读取能力；本次不部署、不重启用户应用 |

可选 provider 注册只能增强已验证 origin + provider + type 的展示/读取，不能改变零预定义通用族，也不能扩大历史 scope。未来单次读取授权与插入 scope 必须分开。

## 6. 改动索引与本地验证

行号对应本次实施工作区（已有用户聊天界面修改未纳入提交）。

| 实施内容 | file:line |
|---|---|
| 严格 schema、namespace、URL/大小校验 | `main/externalReference.js:22` |
| FlowRef/摘要 key/来源声明生成 | `main/externalReference.js:73` |
| 网页 sandbox preload 与 JSON 消息 | `bridge/cobrowserWebApiPreload.js:2` |
| window.flops 方法注入；version 保持 1 | `main/browserView.js:4735` |
| 实际 frame 来源绑定；host IPC 身份限制 | `main/browserView.js:8017` |
| 请求状态机、限额、幂等与超时 | `main/externalReferenceRequests.js:4` |
| 独立 insertReference scope；历史 wildcard 不变 | `main/cobrowserWebApiGrants.js:3` |
| 主窗口订阅/决策桥 | `bridge/preload.js:48` |
| 确认卡、记住授权后的自动插入与取消 | `src/components/ExternalReferenceCard.jsx:5` |
| Cobrowser 卡片接入与原生网页让位 | `src/components/CobrowserPane.jsx:512` |
| 桌面聊天面板 composer 接线 | `src/components/ChatConversationPanel.jsx:1363` |
| 元数据/加密门禁、目标复核和同名 mention 处理 | `src/utils/insertExternalReference.js:2` |
| 设置 UI 的新 scope 说明 | `src/components/CobrowserSettingsModal.jsx:348` |
| 对外 API 文档入口 | `docs/cobrowser-web-api.md:269` |
| 真实桌面 composer（既有能力，未修改） | `src/components/MiniSlateComposer.jsx:579` |
| 共享引用生命周期（只复用，未修改共享模块） | `src/flops-chat-ui/useComposerReferences.js:5` |
| schema/冒充/重试/超时/加密竞态单测 | `scripts/test-external-reference.cjs:13` |
| 授权/旧 wildcard/showDocument 回归 | `scripts/test-cobrowser-web-api-grants.cjs:57` |
| 隔离 Electron 真桥/确认卡/Slate 集成测试 | `scripts/test-insert-reference-electron.cjs:30` |

验证结果：

- 新增/更新测试 11 项通过；连同当前工作区既有 Node 回归共 142 项通过（包含共享 composer 生命周期与历史引用还原）。
- 隔离 Electron 测试通过：非主窗口不能调用 host 决策 IPC；document-start 方法可用、version=1、iframe 隔离；旧 `*` 仍出现新权限确认；真实网页→确认卡→MiniSlateComposer pill 和待发 map→网页成功回执；重试、去重、拒绝、加密门禁、目标失效、导航取消。
- 既有 Cobrowser 注入场景 S1–S8 全通过；默认页路由和 agent 切换脚本通过。
- Desktop webpack development 全量构建成功（输出到临时目录）；没有启动开发服务、打包部署、访问线上 backend、修改真实用户数据或重启用户 Flops。
- 集成测试使用真实组件和 Electron 消息，**会话元数据由隔离 fixture 提供**。未验证线上消息发送/服务端存储/多端回显、真实帐号权限与服务端加密；这些仍属于阶段 2。

复现命令：

```sh
node --test scripts/test-external-reference.cjs scripts/test-cobrowser-web-api-grants.cjs
./node_modules/.bin/electron scripts/test-insert-reference-electron.cjs
./node_modules/.bin/electron scripts/test-cobrowser-injection.js
node scripts/test-cobrowser-default-routing.js
node scripts/test-conversation-agent-switch.cjs
```

提交仅含 Desktop 改动。工作区原有的聊天界面修改、共享子模块变化均保留；前置授权提交 a33f431 在当前基线缺失，已先按原补丁恢复为本次实现的前置提交。未 push。


### 加密对话准入与本地回归

已解锁的加密对话可插入 external 引用；`encrypted_unavailable` 保留为缺钥/未明确解锁的兼容错误码。
Core 的轻量 meta 查询先尝试准备密钥缓存，再明确返回 `locked_reason: null | "missing_key"`。
旧 Core 未返回明确解锁状态时，Desktop 拒绝插入。发送时仍由接收对话提供 K_conv，网站无需加密。

本次回归覆盖：本地 blob、已缓存密钥、父对话密钥、缺钥、损坏 blob、缓存准备异常；
独立 Electron 中验证已解锁插入与缺钥拒绝；有/无快照的 external 描述经过 Core 发送参数、
真实 SQLite 密文写入、服务端/Core 解密、队列入口、编辑与清空。
跨仓测试的 HTTP 和队列传输使用替身，数据库由工作区根 conftest 隔离；不等同于线上部署验证。

运行（在 Flops 工作区根目录，需检出 backend）：

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=FlopsDesktop:backend:backend/flops_agent/src python -m pytest FlopsDesktop/python_core/tests/test_flops_refs_crypto.py FlopsDesktop/python_core/tests/test_external_reference_encrypted_roundtrip.py -q
```

发布协调：确认运行中的服务端已启用 `FLOPS_REFS_ENCRYPTION_WRITES_ENABLED`，并验证目标客户端读回。
backend/message_crypto 的“默认关闭”旧注释需由 backend 维护者修正；本次不修改 backend。
本地纯文本草稿仍按既有方式保存，并未因解除消息 refs 门禁而加密。
Python Core 改动需在联调结束后重启/更新进程生效；本次不重启运行中的 Flops。


### HTTP 资源标识与网页错误反馈

`resource.uri` 允许 HTTP/HTTPS；仅标识资源，不自动请求。`public_https` 的显式 URL 和省略时的默认 URL
都必须 HTTPS，并保持与资源 URI 同源。`documentation.url` 仍只允许 HTTPS。因此 HTTP 资源使用
`link_only`（或省略 access），可另附 HTTPS documentation。

不新增 `insecure_origin` 字段：资源 URL 与发起网页 origin 是不同概念，协议可直接从各自 URL 判断。
不把 HTTP 标识转换为 HTTPS，也不改变 provenance 的来源观察语义。

API 失败仍返回 `{ success: false, reason, field? }`；调用方必须消费 reason。网页的红色状态图标由网页
自己渲染，Desktop 不向第三方 DOM 强插提示。可复制 [就近错误提示按钮示例](./examples/InsertReferenceButton.jsx)
及其 [样式](./examples/insert-reference-button.css)：兼容鼠标和键盘，错误紧邻按钮，支持双主题，无角落 toast。
这是供网页接入的代码，未自动部署到 HoloLab。
