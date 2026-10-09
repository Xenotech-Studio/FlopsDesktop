# Cobrowser Web API：`window.flops`

> 给**网页开发者 / 适配 agent** 看的对外规范：在 Flops 内建浏览器（Cobrowser）里打开的网页，如何请求宿主
> 「在 Cocoder 里打开一个本地文件或文件夹」。本文说明通用规则；方法级细节见 [showDocument](/docs/build/cobrowser-web-api/show-document)。不需要了解 Flops 内部实现。
> 实现以 `main/browserView.js`（注入脚本 `WEB_API_JS` / 处理器 `onShowDocumentRequest`）、
> `src/components/CobrowserPane.jsx`（确认卡）为准；本文与实现同步维护。
>
> **English TL;DR** — Pages rendered inside the Flops built-in browser get a frozen `window.flops` object
> (top frame only). `window.flops.showDocument({ uri | path, deviceId?, selection? })` asks the host to open that
> local file/folder in the Cocoder workspace pane and resolves to `{ success, reason?, kind? }`. Shape mirrors LSP
> `window/showDocument`. The user is asked to confirm (unless they granted the site permanently); the path must
> lie inside a workspace root the user has opened in Cocoder. **For sites without a permanent grant, business
> denials after the request is pending are masked as `reason: "declined"`, with a ≥ 1.5 s floor measured from host
> request handling. Preflight rejections, timeout, and page-side failures are not masked.** File success confirms
> preflight and invocation of the file-open flow; directory success also waits for the tree callback, not final painting.
> Input access or conversion may throw synchronously before fetch. Details below (Chinese).

---

## 1. 一句话定位

网页里放一个「在 IDE 中打开」的按钮：用户点了，Flops 切到左栏的 **Cocoder**（代码工作区），打开对应文件并定位到行，
或者在目录树里定位并展开对应文件夹。典型场景：本地 dev server 渲染出的调试页 / 文档站 / 构建报告，想让用户一键跳回源码。

形状对标 LSP 的 [`window/showDocument`](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#window_showDocument)：
`{ uri, selection }` → `{ success }`，多一个可选的 `deviceId`（Flops 是跨设备系统，见第 5 节）和一个 `reason`。

---

## 2. 可用性检测（必须做）

`window.flops` **只在下列条件同时满足时存在**：

- 页面在 Flops 内建浏览器（Cobrowser）里打开——普通 Chrome / Safari 里没有这个对象；
- 是**顶层 frame**——`<iframe>` 里 `window.flops` 恒为 `undefined`（明确不支持子 frame 发起）；
- 页面是普通 HTML 文档——PDF 查看器、浏览器错误页等特殊文档里可能不存在。

```js
const canShowDocument = typeof window.flops?.showDocument === "function";
```

对象是冻结的；本文已提供的公开能力为 `showDocument`，`insertReference` 仍按提案管理（见文末），不作为可依赖能力。`version` 目前为 `1`，
以后有不兼容变更时递增；新增字段/新方法不会递增。

另外，**只有 `http:` / `https:` 页面能成功调用**：`file://`、`about:blank` 等来源的页面即使有这个对象，调用也会得到
`reason: "forbidden"`。

---

## 3. 功能模块

- [showDocument](/docs/build/cobrowser-web-api/show-document)：在 Cocoder 中打开文件或文件夹，包含完整签名、参数、原因码、示例与排错。

---

## 4. 授权模型与调用边界

### 4.1 仅挂起后的业务否定按授权状态掩码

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

用户在卡上选了「永远允许…」并点「打开」后，该 **origin**（`scheme://host[:port]`，http 与 https 分开算）被记在用户**本机**的
Flops 设置里（内建浏览器设置 → 「安全」页 → 「网页 API 授权」，可撤销）。此后：

- 该站点的调用**不弹卡**，直接按第 5 节的默认设备解析并执行；
- 挂起后的业务否定原因如实返回、不加掩码延迟（见 4.1）；
- 路径不在工作区根内时仍会弹「选择目录」框（授权覆盖"自动执行"，不覆盖"扩张工作区"）。

授权粒度：`打开本地路径`（只覆盖本 API）或 `当前全部操作`（只覆盖用户确认时明确列出的 API）。
“当前全部”保存当时的显式 scope 数组，**未来新增的 API 默认未授权**，需要用户另行确认。

授权记录使用 `grantSchemaVersion: 2`，形如
`{ origin: "https://example.com", scopes: ["showDocument"], at: 0, grantSchemaVersion: 2 }`。
无版本或版本 1 的历史 `scopes: ["*"]`，以及旧客户端继续提交的 `*`，始终只解释为
`["showDocument"]`；不会随着 API 清单增加而扩大权限。读取时兼容归一化，下次保存设置时写成
版本 2 的显式数组，不在读取时改写文件。已有站点的 `showDocument` 权限保持有效。
这是对旧版“覆盖未来全部操作”承诺的安全收紧；设置页可查看实际授权操作并撤销。
授权是用户的事，网页**没有**任何接口查询或申请它。

### 4.3 调用与成功边界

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

## 5. 设备维度：`deviceId`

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
- **不要用错误码做存在性探测**（第 4.1 节）。未授权请求挂起后的业务否定统一为 `declined`，前置拒绝、超时和页面侧失败除外；已授权站点虽然能看到 `not-found`，那是给它自己的开发者调试用的，不是探针接口。
- **只传绝对路径**。不要传相对路径然后期待宿主帮你拼；如果你只有相对路径，用你自己知道的项目根拼成绝对路径再传。
- **`selection` 是零基的**（LSP 约定）。第 1 行 = `line: 0`。
- **页面导航会中止挂起的请求**，页面不会收到任何结果；如果你在点击后要跳转，先等 Promise 结束。
- **`deviceId` 留空为宜**，除非你确切知道路径所在的 Flops 执行端。
- 想在 Flops 之外的浏览器里也能用？本 API 没有任何降级通道（没有 URL scheme 可以拉起 Flops）；请用能力检测隐藏入口。

---

## 7. 版本

| `window.flops.version` | 变更 |
|---|---|
| `1` | 首版：[`showDocument`](/docs/build/cobrowser-web-api/show-document) |

---

## insertReference：插入外部资源引用（提案，非已提供能力）

`insertReference` 与 `external:<provider>:<type>` **仍是提案，不作为已提供的对外能力**。工作区中的实现片段或
能力检测结果不代表已发布契约。以下仅为提案调用形状，不是接入承诺。

```js
if (typeof window.flops?.insertReference === 'function') {
  const result = await window.flops.insertReference({
    schemaVersion: 1, provider: 'hololab', type: 'workflow_node',
    resource: { uri: 'https://hololab.example/nodes/7' },
    display: { title: '发布流程' },
  });
}
```

提案约定网页传 provider + type，由 Flops 生成 `external:<provider>:<type>`，不接受任意 kind/原始 FlowRef。
拟限定同机 Cobrowser 顶层 HTTP/HTTPS 页面、独立 `insertReference` scope，历史 `*` 不覆盖。
拟在用户每次确认当前目标后插入 composer 草稿，**不发送消息、不自动读取**；已授权站点也需确认目标。
提案拟保持 `window.flops.version` 为 1，并以 `encrypted_unavailable` 表示加密会话不可用。
通用 pill、声明保存以及专用展示、点击和模型读取的发布范围仍待跨端协调，不构成当前公开能力。
