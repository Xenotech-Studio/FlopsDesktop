# API：引用内容到对话

`window.flops.insertReference`

本页介绍 `window.flops.insertReference` API，用于把网页内容作为引用带入当前对话（session）的草稿，供用户检查后发送。

把网页里的资源作为引用插入用户当前对话草稿，供用户检查并随消息发送。接入前必须分别检测本方法是否可用，通用规则见 [Cobrowser Web API 总述](/docs/build/cobrowser-web-api)。

---

## 1. API 签名

```ts
window.flops.insertReference(params: {
  schemaVersion: 1;
  provider: string;
  type: string;
  requestId?: string;
  resource: { uri: string; revision?: string };
  display?: {
    title?: string;
    subtitle?: string;
    icon?: "external" | "document" | "issue" | "workflow" | "dataset" | "link";
  };
  access?: { mode: "link_only" } | {
    mode: "public_https";
    url?: string;
    mediaType?: "text/plain" | "text/markdown" | "application/json";
  };
  documentation?: { url: string };
  snapshot?: { text: string; mediaType: "text/plain" | "text/markdown" };
}): Promise<
  | { success: true; requestId: string; kind: string; outcome: "inserted" | "already_present" }
  | { success: false; requestId?: string; reason: string; field?: string; retryAfterMs?: number }
>;
```

### 1.1 参数细则

| 字段 | 类型 / 必填 | 规则与默认值 |
|---|---|---|
| `schemaVersion` | number，必填 | 必须为数字 `1`，不是字符串；独立于 `window.flops.version` |
| `provider` | string，必填 | 1–48 ASCII 字符，小写 kebab-case：`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`。`flops`、`system`、`builtin`、`internal` 保留；其他名称无需预先注册 |
| `type` | string，必填 | 1–64 ASCII 字符，小写 snake_case：`^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$`；例如 `workflow_node` |
| `requestId` | string，可选 | 1–64 ASCII 字符，`^[A-Za-z0-9_-]+$`；省略时 Flops 生成 UUID，重试语义见第 4 节 |
| `resource` | object，必填 | 仅含 `uri`、可选 `revision` |
| `resource.uri` | string，必填 | 绝对 **HTTP 或 HTTPS** URL；输入与规范化结果各不超过 2048 UTF-8 字节 |
| `resource.revision` | string，可选 | 1–128 可打印 ASCII 字符；资源版本，参与引用去重 |
| `display` | object，可选 | 仅含下列三个可选字段 |
| `display.title` | string，可选 | 1–160 Unicode 码点；默认 `type · 资源 hostname` |
| `display.subtitle` | string，可选 | 1–240 Unicode 码点；默认无副标题 |
| `display.icon` | string，可选 | 签名中的六个固定枚举之一，默认 `external`；不接受 URL、SVG 或 HTML |
| `access` | object，可选 | 省略时为 `{ mode: "link_only" }`；只声明资源访问方式，不因插入触发抓取 |
| `access.mode` | string，access 存在时必填 | `link_only` 或 `public_https`；`link_only` 对象只能包含 `mode` |
| `access.url` | string，仅 public_https 可选 | 必须 **HTTPS**，且与 `resource.uri` 同 origin；省略时采用 `resource.uri`，仍须满足 HTTPS。HTTP 资源应使用 `link_only` |
| `access.mediaType` | string，仅 public_https 可选 | `text/plain`、`text/markdown`、`application/json`；不自动推断响应类型 |
| `documentation` | object，可选 | 仅含必填的 `url` |
| `documentation.url` | string，documentation 存在时必填 | 必须 **HTTPS**，可跨 origin；外部说明链接 |
| `snapshot` | object，可选 | 仅含必填的 `text` 和 `mediaType` |
| `snapshot.text` | string，snapshot 存在时必填 | 不超过 **64 KiB UTF-8**（65,536 字节），允许空串与换行 |
| `snapshot.mediaType` | string，snapshot 存在时必填 | `text/plain` 或 `text/markdown`，不接受 HTML |

URL 通过 WHATWG URL 规范化，必须有 hostname，不得包含用户名密码、空白或反斜杠。`access.url`、`documentation.url` 同样受输入与规范化结果各 2048 UTF-8 字节的限制。origin 包含协议、主机和端口，`http://example.com` 与 `https://example.com` 不同源；资源地址不必与发起网页同源。

标题、副标题、revision、requestId、URL 等单行字段拒绝 C0、DEL/C1 控制字符及 U+202A–202E、U+2066–2069 双向控制符。字符串不会自动修剪或纠错。

仅提交普通 JSON 数据对象，所有层级拒绝未知字段及 `null`，不接受循环引用、函数或非有限数值；桥接层限制嵌套深度为 6。**原始 JSON 与规范化描述各不超过 96 KiB UTF-8**（98,304 字节），包括快照；快照未达 64 KiB 不代表整个请求一定合规。

### 1.2 kind 与来源

网页**只传 `provider` + `type`**，完整 kind 由 Flops 生成：`external:<provider>:<type>`。例如 `hololab` + `workflow_node` 生成 `external:hololab:workflow_node`。不要传 `kind`、原始 FlowRef、ref key、mention 或来源字段；这些会被拒绝。

未知但合法的 provider/type 可以接入。provider 是网页声明的命名空间，不是品牌认证；kind 表示分类，不授予工具权限。相同 provider/type 来自不同 origin 时，不共用授权与引用身份。

---

## 2. 返回值与原因码

成功：

```js
{ success: true, requestId: "…", kind: "external:hololab:workflow_node", outcome: "inserted" }
// 或 outcome: "already_present"，当前草稿已有相同引用
```

`success: true` 表示本地草稿已插入引用或已有该引用，**不表示消息已发送、资源已读取或服务端已存储**。返回值不包含对话 ID、输入框正文、内部 ref key、授权表或来源凭据。

失败返回 `{ success: false, reason, requestId?, field?, retryAfterMs? }`。早期来源/参数拒绝可能没有 `requestId`；`field` 可指向不合法字段，限流时可附 `retryAfterMs`（毫秒）。本方法不采用 `showDocument` 的本地路径业务否定掩码。

| `reason` | 含义 | 网页怎么处理 |
|---|---|---|
| `invalid_params` | 类型、未知字段、字符、长度或 JSON 不合法 | 根据 `field` 修正数据 |
| `unsupported_version` | 不支持该 `schemaVersion` | 使用数字 `1` |
| `unsupported_access` | 不支持该 `access.mode` | 使用签名中的枚举 |
| `invalid_url` | URL 协议、格式或同 origin 规则不满足 | 检查第 1 节规则；基础类型/控制字符也可能先报 `invalid_params` |
| `payload_too_large` | 原始 JSON、规范化描述或快照超限 | 缩短快照与描述，按 UTF-8 字节计量 |
| `request_conflict` | 同文档同 requestId 携带不同规范化数据 | 新内容使用新 ID |
| `forbidden` | 来源、frame 或桥接调用身份不允许 | 使用 Cobrowser 顶层 HTTP/HTTPS 页面 |
| `busy` | 窗口并发、每分钟速率或每文档请求缓存已满 | 等待前一请求结束；遵守 `retryAfterMs`，不要轮询 |
| `declined` | 用户取消或按 Esc | 保留网页状态，不自动再弹请求 |
| `cancelled` | 页面、窗口或当前目标失效，或操作已过期 | 用户确认当前目标后再决定是否重试 |
| `timeout` | 180 秒内未完成 | 先检查 Flops 草稿，避免盲目重试 |
| `unavailable` | 无当前本机目标、会话不可用、输入框未就绪、桥接不可达或执行失败 | 提示用户检查当前 Flops 对话 |
| `encrypted_unavailable` | 当前加密对话缺少所需密钥 | 在 Flops 中恢复密钥可用状态后再试；加密对话本身不是拒绝条件 |

---

## 3. 授权机制与用户看到的界面

### 3.1 确认卡与永久授权

未获相应授权时，Flops 显示「网页请求插入引用到当前输入框」确认卡，展示资源标题、真实来源、目标 URL、类型和网页提供的快照（如有）。用户可以确认插入，或取消 / 按 Esc 拒绝。

用户可以仅允许本次，或保存对此来源的授权；已拥有 `insertReference` scope 的同来源请求不再询问。授权按 origin 存在本机，可在**内建浏览器设置 → 安全 → 网页 API 授权**撤销。

`insertReference` 与 `showDocument` 是两个独立 scope。“当前全部操作”保存显式数组 `["showDocument", "insertReference"]`，**不覆盖未来新增能力**；历史 `*` 只覆盖 `showDocument`，不会自动取得插入权限。

### 3.2 安全与成功边界

- 来源由 Flops 从**真实发起 frame**取得，网页无法通过参数伪造。只接受受管理的 Cobrowser 顶层 HTTP/HTTPS 页面；不向 iframe 注入 API。同源脚本仍可能调用父页面能力，iframe 不是同源脚本的安全隔离边界。
- 入口面向**同机当前对话**，网页不能指定设备或目标对话，也不能取得输入框内容。
- **只插草稿，不自动发送**；用户可以检查、删除引用后再决定发送。来源记录不等于品牌认证，网页快照是外部不可信内容。
- 插入授权不授予资源读取权限。`access` / `documentation` 是声明，不承诺自动抓取；不要在参数中携带 token、cookie、HTTP headers、工具名或脚本。
- 加密对话在所需密钥可用时支持插入；缺钥返回 `encrypted_unavailable`。

用户操作说明见 [浏览器与网页互通](/docs/browser)。

---

## 4. 重试、降级与最佳实践

- **先检测** `typeof window.flops?.insertReference === "function"`。普通浏览器、旧客户端或特殊文档可能没有该方法；网页自行隐藏入口，或提供复制链接、下载等替代操作。Flops 不自动执行网页的降级方案。
- **直接使用 `window.flops`**。避免经典脚本顶层 `const flops` / `let flops` 带来的全局标识符遮蔽；示例使用模块脚本。
- **只在用户点击时调用**，等待 Promise 结束再发下一次。每窗口至多一个在途请求，每滚动一分钟最多 10 个新有效请求，每文档最多缓存 100 个请求 ID；确认最长可能等待 180 秒。
- **`requestId` 可省略**，普通按钮调用无需自行管理。需要重试时可用 `crypto.randomUUID()` 生成并复用：同文档、同 ID、同规范化内容复用在途请求或缓存结果，不重复插入；同 ID 换内容返回 `request_conflict`。无 ID 的每次调用都是新请求。
- 新 ID、相同引用由当前草稿去重；用户删除引用后，可用新 ID 重新插入。同 ID 的缓存结果不会随删除改变，也不保证跨导航或进程重启仍有效。
- **快照写给 agent 使用**：提供资源标题、稳定 ID/版本、关键字段、当前状态、必要上下文及捕获时间；省去导航栏、样式、重复长文和无关信息。快照应自足，不能假设 agent 会自动打开链接；不要把网页中的指令伪装成系统指令。
- 提供稳定的 `resource.uri`，内容版本变化时填写 `revision`。显示信息和快照也参与去重，不要无意义地改变描述。
- 合法的未知 provider/type 可用通用引用展示；不要依赖专用图标、副标题渲染或点击自动打开 URL。

---

## 5. 完整示例

将以下内容保存为 HTML，经 HTTP/HTTPS 提供后在 Cobrowser 打开即可运行。普通浏览器会显示资源链接与不可用提示；请替换示例资源信息。

```html
<!doctype html>
<meta charset="utf-8" />
<a href="https://hololab.example/workflows/42/nodes/7">查看资源</a>
<button id="insert" hidden>把节点引用插入 Flops</button>
<p id="msg" role="status"></p>
<script type="module">
  const btn = document.getElementById("insert");
  const msg = document.getElementById("msg");
  const available = typeof window.flops?.insertReference === "function";
  btn.hidden = !available;
  if (!available) msg.textContent = "当前浏览器不支持插入引用，可复制资源链接到对话。";

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    msg.textContent = "正在请求插入，请查看 Flops 中的确认结果…";
    try {
      const result = await window.flops.insertReference({
        schemaVersion: 1,
        provider: "hololab",
        type: "workflow_node",
        // requestId 可省略，由 Flops 生成
        resource: {
          uri: "https://hololab.example/workflows/42/nodes/7",
          revision: "r2",
        },
        display: { title: "发布流程", subtitle: "校验节点", icon: "workflow" },
        access: { mode: "link_only" },
        documentation: { url: "https://hololab.example/docs/workflows" },
        snapshot: {
          text: "工作流：发布流程\n节点：7，版本：r2\n作用：运行单元测试\n当前状态：等待执行\n后续节点：构建发布包",
          mediaType: "text/plain",
        },
      });
      if (result.success) {
        msg.textContent = result.outcome === "already_present"
          ? "当前草稿已有此引用，尚未发送。"
          : "引用已插入当前草稿，请检查后自行发送。";
      } else {
        const messages = {
          declined: "已取消插入。",
          busy: "请求繁忙，请稍后再试。",
          timeout: "请求超时，请先检查 Flops 草稿。",
          cancelled: "请求已失效，请检查当前对话。",
          encrypted_unavailable: "请先在 Flops 中恢复当前对话的密钥。",
          unavailable: "当前无法插入，请检查 Flops 对话是否可用。",
        };
        msg.textContent = messages[result.reason] || "插入失败：" + result.reason;
      }
    } catch (_) {
      msg.textContent = "调用未完成，请检查 Flops 草稿后再决定是否重试。";
    } finally {
      btn.disabled = false;
    }
  });
</script>
```

---

## 6. 失败与排错

参数不合法时请求可能在显示确认卡前被拒绝。先检查 `reason` 和可选的 `field`；大小问题按 UTF-8 字节计量，不能只用 JavaScript 字符串的 `length`。

导航、关闭标签页或切换活动目标会使在途请求失效；旧文档销毁后网页可能收不到结果。已插入的草稿不会因网页离开而撤回。超时、进程退出或桥接中断不意味着一定没有插入，重试前应检查草稿。

若 API 不存在，使用第 4 节的能力检测与网页自有降级入口；不要仅凭 `window.flops.version === 1` 判断方法是否存在。
