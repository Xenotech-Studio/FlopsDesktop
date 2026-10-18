# 后台标签的加载、渲染与播放

页面资源和 DOM 继续加载；普通后台标签开启 `backgroundThrottling`。本机展示、远端
frame stream、agent 命令期间关闭节流。离屏 agent 操作临时借用投屏宿主保证截图有合成帧，
命令结束（包括异常）归还；这种渲染租约不等于用户选择标签，不放行首次播放。

Electron 40 的节流从 false 改回 true 时，已隐藏 view 可能仍报告 visible；在屏外刷新
一次显隐，再恢复最终布局。投屏宿主本身仍不节流，既有 JPEG/VP9 管线不变。

## 为什么不能只改两个偏好

2026-10-18，Electron 40.10.6、独立 profile、本地静音音轨测试页：每次采样 2.2 秒。

| 对照 | 后台 visibility | rAF | video.currentTime |
| --- | --- | --- | --- |
| 原实现 | visible | 120Hz | 1.302 → 3.505 |
| 仅开启节流 | hidden | 0Hz | 1.305 → 3.512 |
| 仅 document-user-activation-required | visible | 120Hz | 0 → 0 |
| 两者组合 | hidden | 0Hz | 0 → 0，但切入仍不播放 |

真实 B 站 `BV1j9pS6fEnr` 的组合对照还会把有声播放失败降级成静音播放：加载初期
`muted=true`、currentTime 持续推进，到约 9.75 秒才暂停。仅采样加载后的稳态会误判通过。
`user-gesture-required` 同样未能阻止该静音降级。

Chrome 还在自身 renderer 层实现 MediaLoadDeferrer；共享 Chromium 不等于 Electron
具备完整 Chrome 标签策略。参考 [Chromium 的媒体延后实现](https://chromium.googlesource.com/chromium/src.git/+/refs/tags/128.0.6555.2%5E%21/)。

## 首次播放门控

保留 Electron 既有 autoplayPolicy，不额外伪造文档用户激活。document-start 暂时延后
HTMLMediaElement.play()，保留 Promise，到首次本机展示或投屏观看时才调用原生 play。
pause/load 会取消等待；属性 autoplay 通过捕获 play 事件暂停并记住播放意图。展示后
恢复原生方法，已展示的页面切到后台不会被强制暂停（兼容音乐/播放列表）。不修改
window.open、不冻结整个页面，也不因 agent 读取或截图放行媒体。

这是一个有限的页面媒体兼容层，不是安全边界：站点可以保存原生方法或改写这些属性；
它也不是 Web Audio 的全局暂停器。首次展示前，站点观察到的 play Promise 会保持 pending。
前台文档在 preload 就放行，避免顶层 await play() 等待 dom-ready 的循环等待。

## 验证

- 实际 B 站 Cmd+点击：隐藏阶段 readyState=4，paused=true，currentTime 始终为 0，
  rAF=0；切入后 1.158→3.365 秒、约 120Hz。
- `scripts/test-cobrowser-playback.js`：真实 Electron，资源完成加载、有声属性自动播放、
  静音脚本播放、pause 取消、agent 后台 read/screenshot/query/type、切换放行、投屏及租约回收。
- `scripts/test-cobrowser-vp9.js`：原有屏外宿主、JPEG/VP9 编码和查看端解码回归。
  同机管线基准（含 80ms 人为 pacing）：JPEG 12.34→12.09fps，VP9 11.30→11.37fps；
  不限速简单动画探针约 96fps。小幅波动不代表完成了两台实体机器的网络验收。
- 默认页搜索/消费、链接改道及 POST/window.open、密码管理、收藏回归另跑各自既有脚本。

探针始终用独立 `/tmp/flops-probe-<uuid>` profile 直接启动 Electron，不运行 dev server，
不清理其他进程。
