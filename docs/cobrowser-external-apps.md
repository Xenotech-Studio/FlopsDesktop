# CoBrowser 本机 App 链接

普通与无痕网页共享 `main/cobrowserExternalApps.js` 的 URL 分类、去重和并发限制。当前支持 `weixin:`、`zoommtg:`、`zoomus:`、`mailto:`、`tel:`、`sms:`、`facetime:`、`facetime-audio:`；新增协议必须审查后显式加入列表。未知协议、执行协议、javascript/data/file、Electron 内部协议、畸形 URL、凭据、控制字符及超长外部 URL不能交给 OS。HTTP(S)、blob 下载地址与 about:blank 继续由浏览器处理；无痕原有下载限制不变。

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
