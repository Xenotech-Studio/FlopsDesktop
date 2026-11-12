# CoBrowser JavaScript 对话框

普通和无痕 WebContents 在首次导航前安装 `main/cobrowserDialogs.js`。`alert`、`confirm`、`prompt` 都交给 Flops 卡片；网页仍由 Chromium 同步等待，返回 `undefined`、boolean、string/null。网站自己的 HTML modal 仍由网站处理。默认等待用户或 agent 明确应答，没有超时自动确认；`on_dialog=accept/dismiss` 仍限于一次显式 agent 操作并留下结果记录。

旧实现只在 agent/远程画面活跃时注入覆盖函数，手动操作、首次脚本和部分 frame 会漏接。CDP opening 事件仅表示观察到对话框，不能阻止 Electron 创建系统窗口。

## 已核对的机制

- Electron 45 的 [`RunJavaScriptDialog`](https://github.com/electron/electron/blob/v45.0.0/shell/browser/api/electron_api_web_contents.cc) 发出内部 `-run-dialog`，附带 frame 和一次性回调；[`web-contents.ts`](https://github.com/electron/electron/blob/v45.0.0/lib/browser/api/web-contents.ts) 的默认监听器调用 `dialog.showMessageBox`。适配器在页面加载前替换这个默认监听器，直接保留并应答 Chromium 回调。不是更换一个猜测的公开事件，也不通过 CDP 应答原生框。
- Electron 在主世界和 preload 世界把 prompt 换成了抛错函数（[`window_setup.cc`](https://github.com/electron/electron/blob/v45.0.0/shell/renderer/window_setup.cc)）。顶层 preload 在专用 Blink 世界 1002 取得绑定到当前 Window 的原生 prompt，经 contextBridge 同步交给主世界。[`webFrame` 实现](https://github.com/electron/electron/blob/v45.0.0/shell/renderer/api/electron_api_web_frame.cc) 使用 `EvaluationTiming::kSynchronous`，完成回调交回函数；方法返回的 Promise 从未充当网页 prompt 返回值。同步初始化失败会报错。
- 子 frame 关闭 Electron Node/preload 接入，保留完整 Blink API，包括父页面刚插入就立即调用的空 iframe；有 Node preload 时，这个初始空文档尚未运行 preload，Electron 的 prompt stub 已经存在。普通 frame 的原有导航快捷键和 Command+wheel 改由独立 CDP 世界捕获，跨进程 iframe 也单独注册，只接受真实 DOM 输入并保留编辑框保护。这个通道不参与对话框。无痕页没有 CDP、普通窗口注册表或中继入口。

这是受版本检查保护的 Electron 45 私有事件适配器。升级 Electron 必须重跑真实测试。浏览器本身的 sandbox/allow-modals 限制继续生效；`beforeunload`、权限、下载、文件选择和应用自身的关闭确认不属于这三个 API。

每个请求使用独立 ID，同一原生回调最多调用一次。过期应答不会接受下一条请求；关闭、导航、frame 销毁和渲染进程退出清理请求。Chromium 的 `-cancel-dialogs` 表示回调已由引擎取消，此时只移除卡片，不再次调用回调。CDP opening/closed/detach 不改动对话框所有权。无痕销毁时先移除 tab 再发布状态，避免重入正在销毁的原生 view。

## 复现与证据

仅使用独立 userData 和 Xvfb，不启动应用 main.js、开发服务或用户桌面；测试服务器/桥接只绑定临时 loopback 端口。

```sh
node --test scripts/test-cobrowser-dialog-single.cjs scripts/test-cobrowser-private.cjs scripts/test-cobrowser-private-paths.cjs scripts/test-cobrowser-private-ui.cjs
profile=$(mktemp -d /tmp/flops-probe-dialog.XXXXXX)
FLOPS_DIALOG_XVFB=1 timeout -k 5s 75s xvfb-run -a ./node_modules/.bin/electron scripts/test-cobrowser-dialog-electron.cjs --user-data-dir="$profile" --disable-gpu --no-sandbox --live-page
```

`--live-page` 只访问现有 `https://flops.xenotech.studio/_dev/browser-test`，点击无业务副作用的标准调用和 HTML modal；省略参数则只用本地 fixture。网页 API、Chromium 阻塞、原生回调、普通/无痕创建入口、React 卡片及 HTTP 桥接都是真实实现。测试把系统 `showMessageBox` 设为失败探针，防止回归时真的弹出系统窗口；仅隔离无痕会话的应用关闭确认由 fixture 明确应答。

FlopsServer，2026-11-13，Electron 45.0.0 / Chromium 156.0.8078.48：

- 静默测试 237 项通过。
- 首段脚本和缓存函数；同步调用顺序；alert void；confirm 确认/取消；prompt 默认值/编辑/空串/null；Escape 和重复应答通过。
- 同源、跨源/跨进程、初始空 iframe、sandboxed srcdoc、新窗口立即 document.write、无痕页/新窗口/frame 通过；普通 frame 的真实快捷键与编辑框保护通过。
- 导航取消、关闭等待中的 prompt、debugger detach、agent 策略与应答、真实 loopback HTTP 桥接和 JSON 状态到 React 卡片通过。系统 JS 弹窗调用数 **0**。
- 未修改的线上测试页标准调用通过；HTML modal 不产生宿主对话框；只读 GET 200 且响应与仓库静态文件逐字节相同。
- 完整 renderer 构建在临时文件快照中使用 HEAD 锁定的递归子模块版本通过（production，关闭压缩）。当前共享工作区他人的 FlowDoc 指针缺少 `deviceAttribution.js`，原工作区全量构建因此失败，未改动其 WIP。
- 后端隔离回归与之前基线相同：1748 passed / 19 failed / 2 errors / 4 skipped，失败集合无新增；排除三个会自行启动其它 Electron 探针的既有集成测试。server golden 仍有既有 20 项漂移；steward golden 通过。

macOS/Windows 安装包、真实双设备网络中继未在本服务器验证。跨机使用需要执行端和查看端都更新 Desktop：新状态使用 `via=electron`，旧查看端不会显示这种卡片。现有服务端/CLI 中继原样传递参数，无需改协议、测试页或 nginx；运行中的 Desktop 需要更新并重启客户端后生效。本次不发布安装包或重启生产。
