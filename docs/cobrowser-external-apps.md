# CoBrowser 本机 App 链接

普通与无痕网页共享 `main/cobrowserExternalApps.js` 的 URL 分类、去重和并发限制。当前支持 `weixin:`、`zoommtg:`、`zoomus:`、`mailto:`、`tel:`、`sms:`、`facetime:`、`facetime-audio:`，以及下述限定格式的 `lark:` AppLink；新增协议必须审查后显式加入列表。未知协议、执行协议、javascript/data/file、Electron 内部协议、畸形 URL、凭据、控制字符及超长外部 URL不能交给 OS。HTTP(S)、blob 下载地址与 about:blank 继续由浏览器处理；无痕原有下载限制不变。

## 入口与确认

依据 Electron 45 的官方 [webContents API](https://github.com/electron/electron/blob/v45.0.0/docs/api/web-contents.md)、[外部协议处理](https://github.com/electron/electron/blob/v45.0.0/shell/browser/electron_browser_client.cc) 和 [权限请求实现](https://github.com/electron/electron/blob/v45.0.0/shell/browser/web_contents_permission_helper.cc)：

- `will-frame-navigate`、`will-navigate`、`will-redirect` 阻止禁止的导航。允许的 App 协议继续经过 Chromium sandbox 检查，再到现有 session 的 `openExternal` 权限入口。使用引擎提供的 `externalURL` 和 `requestingUrl`，不采用网页提交的来源字符串。
- `openExternal` 权限回调始终返回 false，避免引擎自行启动 OS；已登记的 CoBrowser WebContents 才能转到自绘确认。
- `setWindowOpenHandler` 拦截直接 App 链接；HTTP(S) 弹窗保持原路径。普通及无痕接纳 Chromium 的 popup guest，保留 `window.open('')` 后赋值 location 的导航链路。
- 确认是独立的本机 Flops BrowserWindow，使用 `bridge/cobrowser-external-app.html` / CSS 与隔离 preload，不注册为浏览器 tab，不接入 agent 命令、JS dialog 策略或远端中继。展示发起来源、当前页面、协议和完整可滚动目标；来源不可核实时明确说明。默认聚焦取消。
- preload 不暴露任意 URL 调用；只响应受信任点击/键盘事件。主进程 IPC 只接受该确认窗口主 frame 的布尔应答，URL 始终来自主进程保留的请求，并在确认时再分类。一次确认最多调用一次 `shell.openExternal`，不执行 shell 命令。
- 既有 `app:openExternal` IPC 限定为应用主 frame 的 HTTP(S) 外链，不能绕过此流程发送自定义协议。

本机全局最多一个提示，无排队；同一页面文档最多提示一次，跨标签/刷新还有 30 秒冷却。取消、关闭、页面离开或销毁不启动 App；需要重试时，关闭提示并等待冷却后刷新页面。没有“总允许”或新增持久授权。无痕 URL、授权及决策仅留在内存，不写历史、不记录原始异常、不加入普通浏览器的 agent/同步数据。

`openExternal` 成功仅表示 API 已交给系统，UI 不声称已可靠检测到 App 打开。拒绝时说明可能未安装、未注册协议或被系统拒绝；不伪造具体原因。

## 定向验证

```sh
node --test scripts/test-cobrowser-external-apps.cjs scripts/test-cobrowser-private.cjs scripts/test-cobrowser-private-paths.cjs scripts/test-cobrowser-private-ui.cjs scripts/test-cobrowser-dialog-single.cjs
```

这些测试调用真实导航控制器、普通入口回调、权限入口和确认主进程模块，但 WebContents、BrowserWindow 和 OS 调用均为替身，不启动 Electron。`scripts/test-cobrowser-external-app-ui.cjs` 可使用已有 Playwright 与隔离 headless Chromium 渲染真实 HTML/CSS/preload，测试取消、可信点击、脚本点击拒绝及成功/失败状态；参数见脚本注释，截图在 `/tmp`。

未用真实 Electron 45 进程验证 Chromium→Electron 的事件触发次序、跨进程 frame/重定向、macOS 原生窗口呈现或实际 App 安装/唤起。此类端到端验证必须在获准的隔离环境中进行，不能把替身测试视为真机入口验证。主进程和 preload 更新需要重新启动 Desktop 后生效。


## 飞书 / Lark AppLink

支持 `lark://applink.feishu.cn/client/<功能>/<动作>`、`lark://applink.larksuite.com/client/<功能>/<动作>`，以及官方落地页脚本的 `applink` host 形式；保留查询参数编码。仅开放此路由族，不接受任意 Lark 内部命令、凭据、端口、fragment、未知 host 或畸形编码。通用危险协议限制与用户确认不变。

依据：[飞书 AppLink 集成文档](https://open.feishu.cn/document/uAjLw4CM/uYjL24iN/mobile-app)、[Lark AppLink 结构](https://open.larksuite.com/document/uYjL24iN/ucjN1UjL3YTN14yN2UTN)，以及 [飞书官方落地页](https://applink.feishu.cn/client/calendar/open) 引用的 [官方构建脚本](https://lf-package-cn.feishucdn.com/obj/feishu-static/lark/open/applink_web/umi.0255ea30.js)。文档公开入口是 HTTPS；落地页脚本的默认 scheme 为 `lark`，将 AppLink host/path/编码后的参数组成外部协议 URL。因此不能把文档中的 HTTPS 入口误当成实际 OS 唤起协议。脚本也存在品牌/定制 scheme 分支，本次不泛化开放。

本机场景核实：macOS 的 `NSWorkspace.urlForApplication(toOpen:)` 只读查询将 `lark:`、`feishu:` 解析到 `/Applications/Lark.app`；该应用 `Info.plist` 声明了这些 scheme。这仅证明处理器已注册，不能证明实际唤起成功。此标准 AppLink 场景使用 `lark:`，不需要额外开放 `feishu:`、`x-feishu:` 或 `feishu-open:` 别名；注册声明本身也不是放行所有别名和内部命令的依据。

旧截图的“不支持或已阻止”来自分类层，尚未调用 OS。截图滚动区未展示完整目标 URL，回归使用官方格式构造的代表性 URL，不声称还原了截图中的完整链接。

修复需重启 **Desktop 主进程**，仅刷新 renderer 不会重载分类器。`gate` 的 WeakSet 和 30 秒冷却均为进程内存，重启后旧拒绝文档与冷却不会阻止重试；没有持久封禁需要清理。不为此放松去重/冷却。测试包含旧拒绝状态与新主进程 gate 的隔离，以及普通/无痕导航、重定向和 popup 到真实确认模块再到 OS 替身的链路。
