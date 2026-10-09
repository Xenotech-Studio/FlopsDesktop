# Cobrowser Web API：`window.flops`

> 给**网页开发者 / 适配 agent**看的对外规范：网页通过 Flops 内建浏览器（Cobrowser）提供的宿主能力，打开本地路径或插入外部资源引用。本文说明通用规则，方法细节见第 3 节。
>
> **English TL;DR** — The Flops built-in browser exposes a frozen `window.flops` object in the top frame.
> `showDocument` opens a local file or folder in Cocoder; `insertReference` inserts an external resource reference into the current conversation draft without sending it. Check each method before calling. Permissions are scoped to the page origin and explicitly granted operations; future methods are not covered. API version remains `1`.

---

## 1. 一句话定位

`window.flops` 是网页与 Flops 互通的宿主能力入口：用户点击网页按钮，即可请求在 Cocoder 打开文件或文件夹，或把网页资源作为引用插入当前对话草稿。

典型场景：调试页一键跳回源码，或把工作流节点、工单、数据集的链接与快照带入对话。网页发出请求，Flops 负责来源校验、授权与执行；插入引用不会自动发送消息。

---

## 2. 可用性检测（必须做）

`window.flops` **只在下列条件同时满足时存在**：

- 页面在 Flops 内建浏览器（Cobrowser）里打开——普通 Chrome / Safari 里没有这个对象；
- 是**顶层 frame**——`<iframe>` 里 `window.flops` 恒为 `undefined`（明确不支持子 frame 发起）；
- 页面是普通 HTML 文档——PDF 查看器、浏览器错误页等特殊文档里可能不存在。

```js
const canShowDocument = typeof window.flops?.showDocument === "function";
const canInsertReference = typeof window.flops?.insertReference === "function";
```

对象是冻结的；公开方法为 `showDocument` 和 `insertReference`。**分别检测要调用的方法**：只有对象存在、另一个方法可用或 `version === 1`，都不能保证当前客户端已提供所需方法。不要在经典脚本顶层声明 `const flops` / `let flops`，以免遮蔽全局标识符；直接使用 `window.flops`。

`version` 目前为 `1`；新增兼容字段或方法不递增版本，详见第 7 节。
另外，**只有 `http:` / `https:` 页面能成功调用**：`file://`、`about:blank` 等来源的页面即使有这个对象，调用也会得到
`reason: "forbidden"`。

---

## 3. 功能模块

- [跳转到本地文件（`showDocument`）](/docs/build/cobrowser-web-api/show-document)：在 Cocoder 中打开文件或文件夹，包含完整签名、参数、原因码、示例与排错。
- [引用内容到聊天（`insertReference`）](/docs/build/cobrowser-web-api/insert-reference)：把网页资源作为引用插入用户当前对话草稿，包含参数 schema、错误码、授权边界与完整示例。

---

## 4. 授权模型与调用边界

### 4.1 showDocument：仅挂起后的业务否定按授权状态掩码

本节仅适用于 `showDocument`；`insertReference` 的错误码直接表示对应失败，见其[返回值与原因码](/docs/build/cobrowser-web-api/insert-reference#2-返回值与原因码)。

失败分三类：

- **前置拒绝**：`unknown-window`、`forbidden`、`busy`、路径校验的 `invalid-path` 在挂起之前返回，所有站点都可能看到，不加统一掩码或 1.5 秒延迟。
- **挂起后的业务否定**：未永久授权时（默认；用户每次都要在确认卡上点「打开」），路径不存在、不在工作区内、用户取消等
  统一返回 `{ success: false, reason: "declined" }`，从宿主开始处理请求到应答**不少于 1.5 秒**。
  已永久授权，或本次在卡上选择永久授权并点「打开」时，业务否定原因如实返回（`not-found`、`outside-roots`…），不加这层延迟。
- **超时与页面侧失败**：挂起后 **180 秒**仍未完成裁决回执，显式返回 `timeout`，所有站点可见；页面侧 Promise 链失败返回
  `unavailable`，解析出的 JSON 为 `null` 或非对象时返回 `bad-response`，均不受掩码影响。调用前的同步异常见下文调用边界；完整原因码见 [showDocument](/docs/build/cobrowser-web-api/show-document)。

业务否定掩码旨在减少未授权网页通过错误码/响应时间探测本地路径的机会，不是对所有失败或所有时间差的统一隐藏。所以：

- **不要**据错误码判断"文件是否存在"；
- **不要**试图用错误码差异判断自己有没有被授权——授权是用户在 Flops 里的选择，网页不应关心，也拿不到可靠信号；
- 未授权时收到 `declined` 只表示"这次没打开"，不能断定用户点了取消；可提示"未打开，请检查 Flops 中的确认结果"，不要重试轰炸。

### 4.2 永久授权

用户在卡上选了「永远允许…」并确认执行后，该 **origin**（`scheme://host[:port]`，http 与 https 分开算）被记在用户**本机**的
Flops 设置里（内建浏览器设置 → 「安全」页 → 「网页 API 授权」，可撤销）。此后：

- 该站点已获相应 scope 的调用**不弹卡**；`showDocument` 按第 5 节解析设备，`insertReference` 插入当前对话草稿；
- `showDocument` 挂起后的业务否定原因如实返回、不加掩码延迟（见 4.1）；
- 路径不在工作区根内时仍会弹「选择目录」框（授权覆盖"自动执行"，不覆盖"扩张工作区"）。

授权 scope 为 `showDocument`（打开本地路径）和 `insertReference`（插入外部引用），可单独授权；`当前全部操作` 保存 `["showDocument", "insertReference"]`。插入权限不授予发送消息、读取外部资源或选择任意对话的能力。
“当前全部”保存当时的显式 scope 数组，**未来新增的 API 默认未授权**，需要用户另行确认。

授权记录使用 `grantSchemaVersion: 2`，形如
`{ origin: "https://example.com", scopes: ["showDocument"], at: 0, grantSchemaVersion: 2 }`。
无版本或版本 1 的历史 `scopes: ["*"]`，以及旧客户端继续提交的 `*`，始终只解释为
`["showDocument"]`；不会随着 API 清单增加而扩大权限。读取时兼容归一化，下次保存设置时写成
版本 2 的显式数组，不在读取时改写文件。已有站点的 `showDocument` 权限保持有效。
这是对旧版“覆盖未来全部操作”承诺的安全收紧；设置页可查看实际授权操作并撤销。
授权是用户的事，网页**没有**任何接口查询或申请它。

### 4.3 showDocument：调用与成功边界

`uri` 只有缺省、`undefined` 或 `null` 时才退回 `path`；`uri: ""` 仍覆盖有效的 `path`，路径校验时返回 `invalid-path`。

常规宿主否定结果以 `success: false` + `reason` 返回；`fetch` 返回的 Promise 链中的请求或 JSON 解析异常会转为
`unavailable`。但参数属性读取、`String(uri/path/deviceId)` 转换和 URI 编码发生在该链之前，可能**同步抛异常**，
此时甚至还没有返回 Promise。`selection` 的序列化/编码失败会被忽略，但读取 `selection` 属性本身不在这层兜底内。
不要依赖“所有失败都不会抛异常”；调用方应按需用 `try/catch` 包住调用及 `await`，并传入普通字符串和数据对象。

**成功边界**：切换左栏模式前先按 Cocoder 文件接口预检（文件 stat、目录 list）。预检失败不进入后续切换/打开步骤，
但此前经用户确认添加的工作区根不会回滚。文件返回 `success: true` 表示预检通过、已调用常驻标签/行定位的打开逻辑，
通常会提交模式切换、标签和行定位状态；**不表示编辑器已读完文件或已完成高亮**。若预检期间工作区根发生变化，打开逻辑还可能拒开，
其结果没有再次汇入文件的成功应答。文件树定位仅在开启自动定位偏好时发起，失败不改变文件成功结果。
文件夹还会**等待目录树成功回执**：已找到目标、完成所需目录加载并提交展开/选中状态；滚动与提示的绘制另行调度，
不保证页面收到成功时已呈现在屏幕上。树回执失败或等待超过 8 秒时返回业务失败，并尝试切回先前模式；不承诺完整 UI 事务回滚。

---

## 5. showDocument 的设备维度：`deviceId`

`insertReference` 不接受 `deviceId` 或目标对话 ID，当前入口用于同机 Cobrowser 与当前对话草稿。

Flops 里的一个本地资源 = **设备 id + 机内路径**。网页通常只知道路径、不知道自己在哪台设备的浏览器里被渲染，所以：

- **不传 `deviceId`**（推荐的默认）：宿主按**这个标签页所在的设备**解析路径。本地 dev server 的页面几乎总是这种情况——
  页面和源码在同一台机器上。用户在确认卡的「执行端」下拉里可以改成别的设备。
- **传 `deviceId`**：只有当你确实知道路径在哪台设备上（例如页面 URL / 后端配置里带了 Flops 执行端 id）才传。宿主只在
  认识这个 id 时采纳；不认识就退回上面的默认，**不会报错**。已授权站点 + 传了可识别的 `deviceId` → 直接在那台设备上执行。
- 确认卡会标注「（页面指定了执行端）」让用户知道这是你指定的。

路径核对（存在性、文件/文件夹、是否在工作区内、符号链接是否指向工作区外）都在**被选中的那台设备**上做。符号链接指向工作区
外的路径不算在工作区内。macOS 上大小写不同的写法、`/System/Volumes/Data/...` 与 `/...` 两种拼法、路径里的 `..` 都能正确归一。

---

## 6. 最佳实践与注意事项

- **只在用户手势里调用**。每次调用都可能弹确认卡；页面加载即调、定时调、循环调都是骚扰，而且会撞上 `busy` 限流（每标签页同时一个、每分钟 10 次）。
- **等 Promise 结束再发下一个**。同一标签页上并发的第二个请求立即得到 `busy`。
- **Promise 可能挂很久**：用户在看卡、在目录选择框里改路径，最长 **180 秒**才超时。UI 上给"正在等待确认"的状态，别当成卡死。
- **showDocument：不要用错误码做存在性探测**（第 4.1 节）。未授权请求挂起后的业务否定统一为 `declined`，前置拒绝、超时和页面侧失败除外；已授权站点虽然能看到 `not-found`，那是给它自己的开发者调试用的，不是探针接口。
- **showDocument：只传绝对路径**。不要传相对路径然后期待宿主帮你拼；如果你只有相对路径，用你自己知道的项目根拼成绝对路径再传。
- **showDocument：`selection` 是零基的**（LSP 约定）。第 1 行 = `line: 0`。
- **页面导航会中止挂起的请求**，页面不会收到任何结果；如果你在点击后要跳转，先等 Promise 结束。
- **`deviceId` 留空为宜**，除非你确切知道路径所在的 Flops 执行端。
- 想在 Flops 之外的浏览器里也能用？先检测所需 API；网页自行隐藏入口或提供复制链接、下载等替代操作。API 不会自动降级，也没有用于这些方法的 URL scheme 拉起通道。

---

## 7. 版本

| `window.flops.version` | 变更 |
|---|---|
| `1` | 提供 [showDocument](/docs/build/cobrowser-web-api/show-document) 与 [insertReference](/docs/build/cobrowser-web-api/insert-reference) |

新增兼容字段或方法不递增 `window.flops.version`；不兼容变更才递增。`insertReference` 的 `schemaVersion: 1` 是独立的引用格式版本，不能替代方法可用性检测。

---

## 8. insertReference：插入外部资源引用

网页提交资源描述，Flops 按来源授权后将引用插入当前对话草稿，**不自动发送消息，也不因插入而自动读取资源**。网页仅提供 `provider` 与 `type`，完整 `external:<provider>:<type>` 由 Flops 生成。

接入所需的字段约束、URL 规则、快照限额、错误码及可运行示例见 [insertReference 模块页](/docs/build/cobrowser-web-api/insert-reference)。
