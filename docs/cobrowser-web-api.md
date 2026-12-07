# Cobrowser Web API：`window.flops`

> 给**网页开发者**的对外规范：在 Flops 内建浏览器（CoBrowser）顶层页面中，网页可通过冻结对象 `window.flops` 调用宿主提供的三类能力：
>
> - [`showDocument`](/docs/build/cobrowser-web-api/show-document)：请求在 Cocoder 中打开本地文件或文件夹。
> - [`insertReference`](/docs/build/cobrowser-web-api/insert-reference)：把网页资源作为引用插入当前对话草稿。
> - [`waitForTask`](/docs/build/cobrowser-web-api/wait-for-task)（及 `heartbeatTask` / `finishTask` / `siteWaitControl`）：让 Flops 等待网页或网站后端的异步任务完成并回报对话。
>
> 读完本组文档即可接入，无需了解 Flops 内部实现；当前没有单独的官方 npm / PyPI SDK 包需要安装。
>
> **English TL;DR** — Top-level HTTP(S) HTML pages rendered inside Flops CoBrowser receive a frozen `window.flops`
> object exposing `showDocument`, `insertReference`, and `waitForTask` (plus `heartbeatTask`, `finishTask`, and
> `siteWaitControl`). All capabilities require explicit user consent; `waitForTask` always prompts per request and
> supports both frontend heartbeats and offline-capable backend completion (including RFC 9180 HPKE-sealed dynamic
> notifications for encrypted conversations and bound encrypted Agents). Details below (Chinese).

---

## 1. 一句话定位

当用户通过 Flops 内建浏览器（CoBrowser）访问你的网页时，你可以按需接入 `window.flops` 能力：

| 能力 | 典型场景 | 详细规范 |
| --- | --- | --- |
| `showDocument` | 调试页、文档站或构建报告里放「在 IDE 中打开」按钮，在 Cocoder 打开对应文件并定位行号 | [API：跳转到本地文件](/docs/build/cobrowser-web-api/show-document) |
| `insertReference` | 把网页里的对象（工单、节点、文档等）作为结构化引用插入当前对话草稿，供用户确认后发送 | [API：引用内容到对话](/docs/build/cobrowser-web-api/insert-reference) |
| `waitForTask` | 让 Flops 持续等待网站前/后端耗时任务完成，支持自定义登记/完成文案与受保护会话端到端加密回执 | [API：等待网站任务](/docs/build/cobrowser-web-api/wait-for-task) |

本文先说明 `window.flops` 的通用注入条件、能力检测与 `showDocument` 基础规范，并在文末汇总 `insertReference` 与 `waitForTask` 的接入入口。

---

## 2. 可用性检测（必须做）

`window.flops` **只在下列条件同时满足时存在**：

- 页面在 Flops 内建浏览器（CoBrowser）里打开——普通 Chrome / Safari 里没有这个对象；
- 是**顶层 frame**——`<iframe>` 里 `window.flops` 恒为 `undefined`（明确不支持子 frame 发起）；
- 页面是普通 HTML 文档——PDF 查看器、浏览器错误页等特殊文档里可能不存在。

```js
const flopsApi = window.flops;
const canShowDocument = typeof flopsApi?.showDocument === "function";
const canInsertReference = typeof flopsApi?.insertReference === "function";
const canWaitForTask = typeof flopsApi?.waitForTask === "function";
```

对象是冻结的，当前暴露以下公开属性与方法：

- 版本与扩展能力标记：`version`（当前为 `1`，不兼容变更时递增；新增方法或扩展标记不递增）、`waitNotificationVersion`（`1`）、`waitEncryptedNotificationVersion`（`1`）、`waitBackendSealedNotificationVersion`（`1`）。
- 方法：`showDocument`、`insertReference`、`waitForTask`、`heartbeatTask`、`finishTask`、`siteWaitControl`。

接入任一能力前请**分别检测对应方法和能力标记**，不要只判断 `Boolean(window.flops)`。

**普通页面脚本避免顶层声明 `const flops` / `let flops`**：注入的 `window.flops` 属性不可配置，
普通 `<script>` 的同名全局词法声明会触发 `SyntaxError: Identifier 'flops' has already been declared`，
导致整段脚本不执行。请使用 `const flopsApi = window.flops`，或将别名放进函数局部作用域。
若检测结果一直停在 HTML 初始占位符，应先检查页面 Console 的脚本异常，不要据此判断 API 未注入。

另外，**只有 `http:` / `https:` 页面能成功调用**：`file://`、`about:blank` 等来源的页面即使有这个对象，调用也会得到
`reason: "forbidden"`。

---

## 3. API 签名

```ts
window.flops.showDocument(params: {
  uri?: string;        // file URI，如 "file:///Users/me/proj/src/a.ts"；与 path 二选一，同时给时 uri 优先
  path?: string;       // 绝对路径，如 "/Users/me/proj/src/a.ts" 或 "C:\\proj\\a.ts"
  deviceId?: string;   // 可选：路径所在的 Flops 执行端 id；不填 = 默认按"本标签页所在的设备"解析（见第 6 节）
  selection?: {        // 可选：打开后定位到的行范围，零基（同 LSP）
    start: { line: number; character: number };
    end:   { line: number; character: number };
  };
}): Promise<{
  success: boolean;
  reason?: string;     // success=false 时的原因码（见第 4 节）
  kind?: "file" | "dir"; // success=true 时打开的是文件还是文件夹
}>;
```

参数细则：

| 参数 | 必填 | 规则 |
|---|---|---|
| `uri` / `path` | 二选一 | **必须是绝对路径**：POSIX（`/…`）、Windows 盘符（`C:\…` / `C:/…`）、或 `file:///…`（`file://localhost/…` 也可，其它主机名不收）。`file:` URI 会做百分号解码。相对路径、`~` 开头、别的 scheme（`https://…`）一律 `invalid-path`，**不会**去猜"相对于哪个根"。 |
| `deviceId` | 否 | 只在宿主**认识**这个设备时采纳（它得是用户可见的执行端）；不认识的 id 静默忽略、退回默认。见第 6 节。 |
| `selection` | 否 | 只取 `start.line` 与 `end.line`（**零基**；`character` 目前忽略）。宿主把它换成编辑器的 1 基行号定位：`start.line = 4` → 定位到第 5 行。`end.line < start.line` 时按 `start.line`。格式不对 → 当作没传。对文件夹无意义、忽略。 |

调用不会抛异常（内部已兜底）；所有失败都以 `success: false` + `reason` 回来。

---

## 4. 返回值与原因码

### 4.1 ⚠️ 先读这一条：未授权站点看到的否定应答**一律是 `declined`，且至少延迟 1.5 秒**

宿主把站点分两种：

- **未永久授权**（默认；用户每次都要在确认卡上点「打开」）：**任何**否定结果——路径不存在、不在工作区内、用户点了取消、
  用户在目录选择框里取消——统一返回 `{ success: false, reason: "declined" }`，并且从调用到应答**不少于 1.5 秒**。
- **已永久授权**（用户在确认卡上选过「永远允许此站点…」）：不弹卡、直接执行，否定原因**如实**返回（`not-found`、`outside-roots`…），也不加延迟。

这是刻意设计：否则任何网页都能用错误码/响应时间探测用户本机某个路径存不存在。所以：

- **不要**据错误码判断"文件是否存在"；
- **不要**试图用错误码差异判断自己有没有被授权——授权是用户在 Flops 里的选择，网页不应关心，也拿不到可靠信号；
- 未授权时收到 `declined` 只表示"这次没打开"，请按"用户没同意"处理（例如提示"请在 Flops 里确认"），不要重试轰炸。

### 4.2 原因码表

| `reason` | 谁返回 | 含义 | 网页怎么处理 |
|---|---|---|---|
| `invalid-path` | 宿主，立即 | `uri`/`path` 不是绝对路径 / `file:` URI，或两者都没给 | 修正调用；这是开发期错误 |
| `forbidden` | 宿主，立即 | 页面不是 `http(s)` 来源，或请求不是来自本页面顶层文档 | 不可恢复；通常只在非 http(s) 页面出现 |
| `busy` | 宿主，立即 | 本标签页已有一个请求在等用户裁决；或 1 分钟内超过 10 次 | 等上一个 Promise 结束再调；别并发/轮询 |
| `unknown-window` | 宿主，立即 | 发起页面所在的浏览器标签页已不存在（极少见） | 不可恢复 |
| `declined` | 宿主 | 用户取消（确认卡 / 目录选择框），**以及未授权站点的一切其它否定结果**（见 4.1） | 按"用户没同意"处理 |
| `not-found` | 宿主（仅已授权站点可见） | 目标设备上不存在这个路径 | 提示用户 |
| `outside-roots` | 宿主（仅已授权站点可见） | 路径不在用户已打开的 Cocoder 工作区根内。正常情况会先弹目录选择框让用户加根；用户加的根**不包含**目标时也回这个（根照样加了） | 提示用户先在 Cocoder 里打开对应文件夹 |
| `not-accessible` | 宿主（仅已授权站点可见） | 路径存在，但目标设备上的 Flops 执行端拒绝读它（在执行端配置的工作区范围之外 / 无权限） | 提示用户检查执行端的工作区设置 |
| `executor-offline` | 宿主（仅已授权站点可见） | 目标设备的 Flops 执行端此刻不在线，Cocoder 打不开它上面的文件 | 提示用户 |
| `open-failed` | 宿主（仅已授权站点可见） | 打开前的预检失败但原因认不出（执行端返回了别的错误、服务器异常等） | 当作失败 |
| `unsupported-kind` | 宿主（仅已授权站点可见） | 路径存在但既不是普通文件也不是目录（socket、设备文件等） | 提示用户 |
| `timeout` | 宿主 | **180 秒**内没有得到裁决（用户一直没点、或没有任何 Flops 界面在看这个标签页——比如页面是 agent 在后台开的） | 提示用户到 Flops 里确认后重试；所有站点都能看到这个码 |
| `unavailable` | 页面侧脚本；宿主（仅已授权站点可见） | 请求根本发不出去（浏览器正在关闭等），或宿主里没有能执行它的界面组件 | 当作功能不可用 |
| `bad-response` | 页面侧脚本 | 宿主应答不是合法 JSON（不应出现） | 当作失败 |
| `error` | 宿主（仅已授权站点可见） | 宿主执行时内部出错 | 当作失败 |

成功：`{ success: true, kind: "file" | "dir" }`。

**原子性**：`success: true` 意味着 Cocoder **确实**打开了那个文件 / 定位到了那个文件夹。宿主在切换左栏模式之前会先按
Cocoder 自己的口径预检一次（文件能 stat、目录能 list），预检不过就**什么都不动**——用户仍停在你的页面上，你拿到的是
上面那些原因码；不会出现"切到了 Cocoder 但什么都没打开"。

### 4.3 看不到结果的两种情况

- **页面导航走了**（顶层换文档）：挂起的请求被中止，Promise 随旧文档一起消失，页面不会观察到任何结果。同文档的 hash
  变化不算导航。
- **标签页被关闭 / 浏览器销毁**：同上。

---

## 5. 授权机制与用户看到的界面

### 5.1 默认：确认卡

首次（或未永久授权时）每次调用，Flops 都会在**这个标签页的画面上**盖一张确认卡，用户看到的是：

- 标题「网页请求在 Cocoder 中打开本地路径」+ 你传的路径；
- 一行核对结果：`文件 · 位于已打开的工作区「…」内` / `文件夹 · …` / `不在已打开的工作区内——点「打开」后可以选择要添加为工作区根的目录` / `该执行端上不存在这个路径`；
- **执行端**下拉（预选见第 6 节，可改；改了会在那台设备上重新核对）；
- **授权**下拉：`仅本次`（默认）/ `永远允许此站点打开本地路径` / `永远允许此站点的当前全部操作（不含未来新增）`；
- 「取消」/「打开」；页脚标注「来自 `<你的 origin>` 的请求」。

用户点「打开」→ 执行；点「取消」或按 Esc → `declined`。

### 5.2 永久授权

用户在卡上选了「永远允许…」并点「打开」后，该 **origin**（`scheme://host[:port]`，http 与 https 分开算）被记在用户**本机**的
Flops 设置里（内建浏览器设置 → 「安全」页 → 「网页 API 授权」，可撤销）。此后：

- 该站点的调用**不弹卡**，直接按第 6 节的默认设备解析并执行；
- 否定原因如实返回、无延迟（见 4.1）；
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

### 5.3 路径不在工作区内：目录选择框

工作区根 = 用户在 Cocoder 里用「+ 添加文件夹」打开的目录（可以有多个、可以分布在多台设备上）。你传的路径必须落在
其中之一**之内**（含等于根本身）。不在时，用户点「打开」后不会被拒，而是弹出「该路径不在已打开的工作区内 —— 选择要添加为
工作区根的目录」框：

- 目录路径框**预填目标所在目录**（传的是文件 → 上升到它的文件夹）；
- 用户可以删掉末尾几段改成上级目录、或换设备，然后点「添加并打开」：该目录成为新的工作区根，目标随后按 5.4 的原子规则打开（`success: true`，
  或预检失败的原因码）；用户选的目录不包含目标 → `outside-roots`（根照样加了，不切模式）；
- 用户取消 → `declined`。

Flops **不会**自动把任何目录变成工作区根；这一步永远由用户决定。

### 5.4 打开后发生什么

- **文件**：Flops 左栏切到 Cocoder，以常驻标签页打开该文件，并在目录树里定位到它（展开祖先、选中、滚到可见）；给了 `selection` 就滚动并高亮对应行。
- **文件夹**：切到 Cocoder，在目录树里定位到该文件夹并展开它。
- **你的网页不会被关掉**：Cobrowser 视图只是被隐藏，用户按 ⌘⌃← / 点左栏顶部的模式切换胶囊回到浏览器时，页面状态原样保留；
  你的 Promise 也照常在页面里 resolve。

---

## 6. 设备维度：`deviceId`

Flops 里的一个本地资源 = **设备 id + 机内路径**。网页通常只知道路径、不知道自己在哪台设备的浏览器里被渲染，所以：

- **不传 `deviceId`**（推荐的默认）：宿主按**这个标签页所在的设备**解析路径。本地 dev server 的页面几乎总是这种情况——
  页面和源码在同一台机器上。用户在确认卡的「执行端」下拉里可以改成别的设备。
- **传 `deviceId`**：只有当你确实知道路径在哪台设备上（例如页面 URL / 后端配置里带了 Flops 执行端 id）才传。宿主只在
  认识这个 id 时采纳；不认识就退回上面的默认，**不会报错**。已授权站点 + 传了可识别的 `deviceId` → 直接在那台设备上执行。
- 确认卡会标注「（页面指定了执行端）」让用户知道这是你指定的。

路径核对（存在性、文件/文件夹、是否在工作区内、符号链接是否指向工作区外）都在**被选中的那台设备**上做。符号链接指向工作区
外的路径不算在工作区内。macOS 上大小写不同的写法、`/System/Volumes/Data/...` 与 `/...` 两种拼法、路径里的 `..` 都能正确归一。

---

## 7. 完整示例

```html
<!doctype html>
<meta charset="utf-8" />
<button id="open" hidden>在 Flops 中打开 src/App.tsx</button>
<p id="msg"></p>
<script>
  const btn = document.getElementById("open");
  const msg = document.getElementById("msg");

  // 1. 能力检测：不在 Flops 内建浏览器里（或在 iframe 里）就不显示按钮
  if (typeof window.flops?.showDocument === "function") btn.hidden = false;

  // 2. 用户手势触发（不要在页面加载时静默调用——那会弹卡骚扰用户）
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    msg.textContent = "请在 Flops 里确认…";
    try {
      const res = await window.flops.showDocument({
        // 绝对路径；相对路径会被拒（invalid-path）
        uri: "file:///Users/me/proj/src/App.tsx",
        // 零基行号（同 LSP）：这里定位到第 42 行
        selection: { start: { line: 41, character: 0 }, end: { line: 41, character: 0 } },
        // deviceId 通常留空：按本标签页所在设备解析
      });
      if (res.success) {
        msg.textContent = res.kind === "dir" ? "已在 Cocoder 中定位到文件夹" : "已在 Cocoder 中打开";
        return;
      }
      // 3. 失败处理：未授权站点只会看到 declined / busy / invalid-path / timeout 这几种
      switch (res.reason) {
        case "declined":     msg.textContent = "未打开（用户未确认）"; break;
        case "busy":         msg.textContent = "上一个请求还在等待确认"; break;
        case "timeout":      msg.textContent = "等待确认超时，请到 Flops 里确认后重试"; break;
        case "invalid-path": msg.textContent = "路径不合法（需要绝对路径）"; break;
        case "not-found":    msg.textContent = "目标设备上不存在该路径"; break;         // 仅已授权站点可见
        case "outside-roots":msg.textContent = "路径不在已打开的工作区内"; break;       // 仅已授权站点可见
        default:             msg.textContent = "无法打开：" + (res.reason || "unknown");
      }
    } finally {
      btn.disabled = false;
    }
  });
</script>
```

---

## 8. 最佳实践与注意事项

- **只在用户手势里调用**。每次调用都可能弹确认卡；页面加载即调、定时调、循环调都是骚扰，而且会撞上 `busy` 限流（每标签页同时一个、每分钟 10 次）。
- **等 Promise 结束再发下一个**。同一标签页上并发的第二个请求立即得到 `busy`。
- **Promise 可能挂很久**：用户在看卡、在目录选择框里改路径，最长 **180 秒**才超时。UI 上给"正在等待确认"的状态，别当成卡死。
- **不要用错误码做存在性探测**（第 4.1 节）。未授权站点拿到的一律是 `declined`；已授权站点虽然能看到 `not-found`，那是给它自己的开发者调试用的，不是探针接口。
- **只传绝对路径**。不要传相对路径然后期待宿主帮你拼；如果你只有相对路径，用你自己知道的项目根拼成绝对路径再传。
- **`selection` 是零基的**（LSP 约定）。第 1 行 = `line: 0`。
- **页面导航会中止挂起的请求**，页面不会收到任何结果；如果你在点击后要跳转，先等 Promise 结束。
- **`deviceId` 留空为宜**，除非你确切知道路径所在的 Flops 执行端。
- 想在 Flops 之外的浏览器里也能用？本 API 没有任何降级通道（没有 URL scheme 可以拉起 Flops）；请用能力检测隐藏入口。

---

## 9. 版本与能力演进

| 能力标识 | 说明 |
| --- | --- |
| `window.flops.version === 1` | 基础对象，提供 `showDocument`、`insertReference`、`waitForTask` 等方法 |
| `window.flops.waitNotificationVersion === 1` | `waitForTask` / `finishTask` 支持经用户授权的登记与完成自定义文案 |
| `window.flops.waitEncryptedNotificationVersion === 1` | 受保护会话与绑定加密 Agent 的本机加密回执支持 |
| `window.flops.waitBackendSealedNotificationVersion === 1` | 后端模式动态完成文案的 RFC 9180 HPKE 公钥密封与 `notificationSealPubkey` 防降级校验 |


## insertReference：插入外部资源引用

完整接口契约、参数 schema 与错误码见 [API：引用内容到对话](/docs/build/cobrowser-web-api/insert-reference)。

`requestId` 可省略，由宿主自动生成。普通 HTTP 页面可能没有 `crypto.randomUUID()`，
简单调用请直接省略该字段；需要用同一 ID 重试去重时，再显式提供符合接口契约的稳定 ID。

```js
if (typeof window.flops?.insertReference === 'function') {
  const result = await window.flops.insertReference({
    schemaVersion: 1, provider: 'hololab', type: 'workflow_node',
    resource: { uri: 'https://hololab.example/nodes/7' },
    display: { title: '发布流程' },
  });
}
```

网页传 `provider` 与 `type`，Flops 规范化为外部引用类型，不接受任意内部类型。
仅 CoBrowser 顶层 HTTP/HTTPS 页面可用，使用独立的 `insertReference` 授权范围；未授权来源显示确认卡，勾选「总是允许」只保存当前显式授权范围，不覆盖未来新增 API。
已有 `insertReference` 授权的同来源不再弹卡，校验当前目标后直接插入对话输入框草稿，**不发送消息、不自动读取**；撤销授权后恢复询问。
已解锁的加密会话支持插入；缺钥或未解锁时返回 `encrypted_unavailable`。消息发送后，完整引用随会话端到端加密保护，网站无需自行加密。

## waitForTask：让 Flops 等待网站任务完成

- **`mode: "frontend"`**：由原网页调用 `heartbeatTask` 和 `finishTask`，适合网页打开期间即可持续观察任务的场景。
- **`mode: "backend"`**：由网站后端凭一次性认领码兑换单次等待凭据，即使关闭网页、退出 Desktop 或 Core 离线仍可续租并回报完成；在受保护会话和绑定加密 Agent 中，站点后端可使用一次性 X25519 公钥按 RFC 9180 HPKE Base Mode 密封动态完成文案（`title`、`subtitle`、`agentText`、`url`），由客户端重连解锁后解封展示并唤醒 Agent。
- 可配合 `client_finish: true` 与 `window.flops.siteWaitControl()` / `siteWaitControl(waitId)`，支持用户在当前对话内向站点请求提前结束。

两种模式都需要用户**逐次确认**（常驻授权永不覆盖），结果回到确认时呈现标签页的对话。完整接口签名、后端协议、HPKE 公钥密封规范与可运行最小示例见 [API：等待网站任务](/docs/build/cobrowser-web-api/wait-for-task)。
