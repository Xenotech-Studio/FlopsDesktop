# CoBrowser 本机 App 链接

普通与无痕网页共享 `main/cobrowserExternalApps.js` 的 URL 分类、去重和并发限制。当前支持 `weixin:`、`zoommtg:`、`zoomus:`、`mailto:`、`tel:`、`sms:`、`facetime:`、`facetime-audio:`，以及下述限定格式的 `lark:` AppLink；新增协议必须审查后显式加入列表。未知协议、执行协议、javascript/data/file、Electron 内部协议、畸形 URL、凭据、控制字符及超长外部 URL不能交给 OS。HTTP(S)、blob 下载地址与 about:blank 继续由浏览器处理；无痕原有下载限制不变。

## 入口与确认

依据 Electron 45 的官方 [webContents API](https://github.com/electron/electron/blob/v45.0.0/docs/api/web-contents.md)、[外部协议处理](https://github.com/electron/electron/blob/v45.0.0/shell/browser/electron_browser_client.cc) 和 [权限请求实现](https://github.com/electron/electron/blob/v45.0.0/shell/browser/web_contents_permission_helper.cc)：

- `will-frame-navigate`、`will-navigate`、`will-redirect` 阻止禁止的导航。允许的 App 协议继续经过 Chromium sandbox 检查，再到现有 session 的 `openExternal` 权限入口。使用引擎提供的 `externalURL` 和 `requestingUrl`，不采用网页提交的来源字符串。
- `openExternal` 权限回调始终返回 false，避免引擎自行启动 OS；已登记的 CoBrowser WebContents 才能转到自绘确认。
- `setWindowOpenHandler` 拦截直接 App 链接；HTTP(S) 弹窗保持原路径。普通及无痕接纳 Chromium 的 popup guest，保留 `window.open('')` 后赋值 location 的导航链路。
- 确认是本机浏览器内容区顶层的隔离 WebContentsView，使用 `bridge/cobrowser-external-app.html` / CSS 与隔离 preload，不注册为浏览器 tab，不接入 agent 命令、JS dialog 策略或远端中继。展示发起来源、当前页面、协议和完整可滚动目标；来源不可核实时明确说明。默认聚焦取消。
- preload 不暴露任意 URL 调用；只响应受信任点击/键盘事件。主进程 IPC 只接受该确认窗口主 frame 的布尔应答，URL 始终来自主进程保留的请求，并在确认时再分类。一次确认最多调用一次 `shell.openExternal`，不执行 shell 命令。
- 既有 `app:openExternal` IPC 限定为应用主 frame 的 HTTP(S) 外链，不能绕过此流程发送自定义协议。

本机全局最多一个提示，无排队；自动请求仍受每文档一次与跨标签/刷新 30 秒冷却限制。页面新的原生鼠标按下（左键/中键）或非自动重复的 Enter/Space 激活，提供 5 秒有效、只消费一次的重新确认机会，可绕过自动请求的去重和冷却，但不能绕过全局并发锁，更不能授权 OS 调用。DOM click/dispatchEvent 不产生该原生输入。真实 popup 创建回调可将这一次机会从 opener 移交给唯一 guest，支持 HTTP 中转后唤起；不会复制到多个标签。确认前取消、关闭、页面离开或销毁不启动 App；再次点击即可重试，无需关闭标签或等待冷却。没有“总允许”或新增持久授权。无痕 URL、授权及决策仅留在内存，不写历史、不记录原始异常、不加入普通浏览器的 agent/同步数据。

点击确认后立即销毁确认窗，主进程保留已锁定的同意及异步 `openExternal` 调用；晚到的取消或重复确认不能改变结果。异步调用结束前仍占用请求 gate，不显示成功页。`openExternal` 成功仅表示 API 已交给系统，不声称已可靠检测到 App 打开。拒绝时由主进程独立显示通用错误对话框，说明可能未安装、未注册协议或被系统拒绝，不显示原始异常或 URL；不为等待失败而保留确认窗。

## 定向验证

```sh
node --test scripts/test-cobrowser-external-apps.cjs scripts/test-cobrowser-private.cjs scripts/test-cobrowser-private-paths.cjs scripts/test-cobrowser-private-ui.cjs scripts/test-cobrowser-dialog-single.cjs
```

这些测试调用真实导航控制器、普通入口回调、权限入口和确认主进程模块，但 WebContents、WebContentsView 和 OS 调用均为替身，不启动 Electron。`scripts/test-cobrowser-external-app-ui.cjs` 可使用已有 Playwright 与隔离 headless Chromium 渲染真实 HTML/CSS/preload，测试取消、可信点击、脚本点击拒绝；还将真实 preload IPC 接到真实主进程确认模块，验证立即关闭、异步交接、失败反馈和重复应答拒绝；参数见脚本注释，截图在 `/tmp`。

未用真实 Electron 45 进程验证 Chromium→Electron 的事件触发次序、跨进程 frame/重定向、macOS 原生窗口呈现或实际 App 安装/唤起。此类端到端验证必须在获准的隔离环境中进行，不能把替身测试视为真机入口验证。主进程和 preload 更新需要重新启动 Desktop 后生效。


## 飞书 / Lark AppLink

支持 `lark://applink.feishu.cn/client/<功能>/<动作>`、`lark://applink.larksuite.com/client/<功能>/<动作>`，以及官方落地页脚本的 `applink` host 形式；保留查询参数编码。仅开放此路由族，不接受任意 Lark 内部命令、凭据、端口、fragment、未知 host 或畸形编码。通用危险协议限制与用户确认不变。

依据：[飞书 AppLink 集成文档](https://open.feishu.cn/document/uAjLw4CM/uYjL24iN/mobile-app)、[Lark AppLink 结构](https://open.larksuite.com/document/uYjL24iN/ucjN1UjL3YTN14yN2UTN)，以及 [飞书官方落地页](https://applink.feishu.cn/client/calendar/open) 引用的 [官方构建脚本](https://lf-package-cn.feishucdn.com/obj/feishu-static/lark/open/applink_web/umi.0255ea30.js)。文档公开入口是 HTTPS；落地页脚本的默认 scheme 为 `lark`，将 AppLink host/path/编码后的参数组成外部协议 URL。因此不能把文档中的 HTTPS 入口误当成实际 OS 唤起协议。脚本也存在品牌/定制 scheme 分支，本次不泛化开放。

本机场景核实：macOS 的 `NSWorkspace.urlForApplication(toOpen:)` 只读查询将 `lark:`、`feishu:` 解析到 `/Applications/Lark.app`；该应用 `Info.plist` 声明了这些 scheme。这仅证明处理器已注册，不能证明实际唤起成功。此标准 AppLink 场景使用 `lark:`，不需要额外开放 `feishu:`、`x-feishu:` 或 `feishu-open:` 别名；注册声明本身也不是放行所有别名和内部命令的依据。

旧截图的“不支持或已阻止”来自分类层，尚未调用 OS。截图滚动区未展示完整目标 URL，回归使用官方格式构造的代表性 URL，不声称还原了截图中的完整链接。

修复需重启 **Desktop 主进程**，仅刷新 renderer 不会重载分类器。`gate` 的 WeakSet 和 30 秒冷却均为进程内存，重启后旧拒绝文档与冷却不会阻止重试；没有持久封禁需要清理。不为此放松去重/冷却。测试包含旧拒绝状态与新主进程 gate 的隔离，以及普通/无痕导航、重定向和 popup 到真实确认模块再到 OS 替身的链路。

## 确认层渲染入口

`main.js → browserView / cobrowserPrivateEmbedded → cobrowserExternalApps → cobrowserExternalAppPrompt → cobrowserExternalAppSurface` 完全由 Desktop 主进程负责，不经过 Python core。外部 App 授权不接入普通 JS 弹窗的 agent 应答接口。

普通浏览器使用 `presentingConvForWindow(...).bounds`，无痕使用当前可见 surface 的 bounds；它们来自挂载 `CobrowserDialog` 的 viewport 锚点。没有可见页面时不猜测屏幕中心、不显示授权。独立 WebContentsView 放在该内容区顶层，随布局更新同步重排并拦截遮罩区域的点击，切换页面/隐藏后关闭。取消与确认销毁的仅是授权 view，原网页 view 保留。没有 BrowserWindow/sheet 的原生框或屏幕级定位。

`bridge/cobrowser-dialog-shared.css` 原样提取当前普通 `CobrowserDialog` 的布局、卡片和按钮规则，`src/app.css` 与外部确认 HTML 同时加载；普通组件/事件处理不改。外部确认从可信 shell 读取当前计算后的颜色、字体与圆角 token，沿用同样的 420px 最大宽度、内容区居中、27px 圆角、协调 padding、按钮及遮罩。外部确认额外保留可滚动来源/协议/目标，内容决定高度；同源的重复“当前页面”行折叠。按钮维持无 outline，焦点采用填充变化。

与普通 JS 弹窗一样，外部确认在内存中使用网页定格图作为 DOM blur 的底图（原生兄弟 view 不能被 CSS backdrop-filter 采样）；捕获超时不阻塞取消。截图及授权信息不写历史/磁盘。页面直接加载 `bridge/cobrowser-external-app.html`，该 HTML 及共享 CSS 通过打包 `bridge/**/*` 原样收录；主应用 webpack 则通过 CSS import 引入同一份规则。

无头验证编译真实 `CobrowserDialog.jsx` 并加载完整当前应用 CSS，对比两类界面的中心、宽度、padding、圆角、标题和按钮字体、主色、遮罩/blur，覆盖亮暗及 480/280px 内容区；同时测试真实 preload 到主进程处理模块的关闭/异步系统替身调用，以及原生 view 边界/层序替身。仍未验证 macOS 原生合成与实际 App 唤起。主进程改动需重启 Electron，重启 core 无关。

## 外部交接后的导航与临时标签

外部协议不再进入普通导航的 requested/final URL 或失败页状态。主进程在拒绝 Chromium 原生启动后，用当前真实文档结束本次 pending/loading，取消对应的首帧等待；不调用 reload/loadURL/stop。普通与无痕复用 `cobrowserNavigation`，同页链接以及尚未提交新文档的 HTTP 30x 链保留原文档、表单和滚动。

页面主动导航到已提交的 HTTP 中转文档后再自动请求 App 时，记住的是原生历史条目的 index/URL，而不是自建浏览历史；完成、取消、失败后调用 Electron `navigationHistory.goToIndex` 返回真正的发起页。用户输入、显式导航或同文档导航会撤销这条自动返回链。若网站通过 replace 删除原条目或原历史已改变，就保留真实中转页，不能伪装原 URL 或重建其文档。已提交中转页的返回依赖 Chromium 原生历史/BFCache，不能保证任意网站的 JS 内存、表单和滚动都恢复；这不同于未离开原文档的直接协议交接。

只有真实 popup 创建回调登记的子标签拥有临时归属：记录 opener WebContents、文档与导航标识，支持 `target=_blank`、HTTP 中转与 `window.open('')` 后赋值 location。确认后立即关闭的是确认层；系统 API 交接完成后才关闭临时标签，取消和失败也会关闭，失败提示独立存在。恢复 opener 仅在仍选中临时标签时进行，不抢走已切换的其它标签。已有用户标签不会因为 URL 或 about:blank 被认作临时标签。用户在子页交互、继续导航、跨越初始文档链或 opener 已变化时保守保留该标签。

异步清理用 WebContents instance、navigation sequence 和 document epoch 校验，迟到的协议错误、旧权限请求、确认或系统交接完成不能覆盖更新后的页面。去重、冷却、危险协议拒绝、显式用户同意与一次系统调用保持不变。API 成功仅是系统交接完成，不是实际 App 已打开的检测。

定向回归还包括 `scripts/test-cobrowser-navigation.cjs`。连接测试执行真实导航控制器、普通 popup/归属回调、无痕 controller、权限入口及确认模块；只有 native WebContents/history 与 OS 使用替身。测试覆盖同页、30x、已提交中转、空白 guest、取消/失败、重复应答和迟到导航。不代表真实 Electron 事件顺序或 macOS App 唤起已验收。

## 同标签再次点击的回归

旧 gate 即使 done 已结束也保留 seen；同文档第二次请求因此被拒。普通刷新提交会删除 seen，但全局 nextAllowed 仍可拒绝 30 秒内请求。这两个自动防骚扰条件原来没有原生输入例外，不能把它们误报为 OS 打开失败。连接测试验证取消、确认、失败后同标签连续三次激活，无须推进时钟；也覆盖刷新、hard reload 导航控制器、自动重定向风暴及原生键盘自动重复。

当前 gate 在导航取消确认时先解绑旧请求，再销毁其 surface；done 只能清掉自身 token，迟到的旧 done 不影响新提示。已确认但尚未结束的 OS handoff 不因导航/销毁而释放并发锁。surface 的 native detach/focus/close 若与销毁竞态抛错，仍发出 closed 来结束逻辑生命周期，避免残留锁；这属于竞态防护，未声称是真机症状已定位到的原因。所有输入机会、seen、锁均仅在内存；原有可信确认 IPC 与 agent 不可自动应答边界不变。

回归对照：用 `/tmp` 的 Node module loader 仅将新 gate 的 explicit 判定恢复为 false（不改工作树），同标签重复点击的 6 个连接用例全部失败；当前实现全部通过。该对照定位的是 seen/cooldown 的无条件拦截，不是 macOS 真机事件采样。
