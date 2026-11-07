# getUserMedia 与独立 VP helper 共存实验（2026-11-07）

结论：本机未通过连续录音门槛，暂不实施架构改造。两个消费者能同时获得音频，但启用/关闭 VP 会打断 Chromium 的 PCM 时间线；把 VP 初始化移到另一个进程并不能保证用户开始说话后的音频完整。按需求停在实验阶段，后续由用户决定 A 保留压低接受慢、B 压低默认关闭、C 移除压低。

## 方法与复现

- macOS 27.2 (26B123)，Electron 45.0.0，本机系统默认输入；只打开真实麦克风，不播放声音、不修改系统音量、不保存 PCM。只将聚合统计及时间戳写入 JSON。
- 新增独立 Swift helper，只创建 AVAudioEngine、开启 VP、设 max / advanced=false、安装丢弃数据的 tap。没有 PCM 传输、ACK、转换器或产品主进程依赖。
- Chromium 使用产品相同的 `channelCount:1 / echoCancellation:true / noiseSuppression:true / autoGainControl:true`，16 kHz AudioContext、无输出的 AudioWorklet，统计第一个通道。track 报告单声道 48 kHz，worklet 输入是 Web Audio 默认混合后的双声道；此双声道数不是硬件的三通道数，也不是格式损坏的证据。
- 每 128 样本（8ms）记录样本数、能量、峰值、非零数、非有限数及 worklet `currentFrame`；不保留样本值。记录主线程到达时间和大于 100ms 的帧间隔。阶段标签按回调收到时划分，因此跨边界的中断可能落在 `vp-active` 或 `after-vp`。
- `delayed`：getUserMedia 稳定采集 2.5 秒后启动 helper；`parallel`：同一主进程调用点发送 helper start 并开始 getUserMedia；`control`：同样的等待与采集，但不创建原生引擎、不启用 VP。
- helper 进程预先启动到等待命令，以隔离 VP 初始化成本。计时不含冷进程加载、产品按钮、IPC、权限申请和识别服务；不能冒称完整产品“点击到第一帧”。JSON 中 `browser.gumMs` 实际包含 getUserMedia 和浏览器管线建好耗时，`firstPcmMs` 才是从 renderer 开始请求到首帧。
- `interleaved` 交错执行 control / delayed / control / delayed / parallel / control；每轮前静置 5 秒，浏览器停止后再等 3 秒读取设备运行状态。不得同时运行多个硬件探针。
- 为观察对已运行录音的影响，实验故意先关闭 helper、让浏览器继续录 2.5 秒，再停止浏览器。这不是提议中的产品停止顺序。helper 停止顺序为 min → removeTap → stop → disable VP → 释放 engine；不使用历史的空闲 VP 常驻折中。

```sh
FLOPS_ALLOW_MIC_TEST=1 FLOPS_COEXIST_MODE=interleaved \
  node_modules/.bin/electron scripts/test-voice-ducking-coexist.cjs \
  --user-data-dir=/tmp/flops-probe-coexist-unique
```

仅在用户明确授权真实麦克风实验时运行；需要已有 granted 权限，不主动弹授权框。省略环境变量会拒绝执行。输出在指定临时目录的 evidence.json。脚本退出成功仅代表完成采集；必须查看 gaps / continuityPassed 判断连续性，不能把零退出码当成方案通过。

## 证据与判断边界

统计原始记录见 [共存实验数据](voice-ducking-coexist-validation.json)。设备 groupId 已删除；没有原始音频。

初始三轮 delayed 的首帧为 437.8 / 240.8 / 258.4ms，VP ready 为 1363.3 / 1386.3 / 1393.3ms；启用过程最大缺口为 857.1 / 862.0 / 850.1ms。初始硬件已是三通道，不能拿这组三轮证明 1 → 3 的变化。

补测 parallel 三轮首帧为 424.7 / 680.6 / 668.3ms，VP ready 为 1413.2 / 2140.3 / 2128.8ms；均有数百毫秒缺口。第一次 control 紧接前序 VP 实验也出现缺口，后两轮没有，因此进一步增加静置并交错对照；不隐藏这次异常，也不把所有中断都直接归因于当前 helper。前序系统路由恢复和其它音频使用者可能影响结果，实验没有重启 CoreAudio 或终止其它应用。

交错组结果见下表（ms）：

| 顺序 / 模式 | 首帧 PCM | helper ready | 全程 >100ms 缺口 | helper stop |
| --- | ---: | ---: | --- | ---: |
| 1 / control | 372.9 | — | 无 | — |
| 2 / delayed | 218.8 | 2452.3 | 520.9 / 705.1 / 522.2 / 497.2 | 338.5 |
| 3 / control | 238.2 | — | 无 | — |
| 4 / delayed | 213.1 | 2366.5 | 516.0 / 603.5 / 521.4 / 492.4 | 333.5 |
| 5 / parallel | 639.1 | 2100.4 | 433.3 / 669.8 / 514.5 / 493.9 | 315.9 |
| 6 / control | 232.3 | — | 无 | — |

- 缺口两端的 worklet `currentFrame` 只相差 128，即 8ms；累计 PCM 时长也明显短于实际经过时间。不能用“主线程阻塞后补发消息”解释这些数百毫秒间隔，消费者收到的采样序列不能覆盖墙钟时间。没有已知输入信号，不能给出具体丢失了哪个词的声学结论。
- 稳态 VP 开启后能采到非零波形，没有 NaN/Infinity；没有 track mute / ended 事件。但“没报错”不代表音频完整，连续性失败足以否决本次架构。环境声不受控，RMS 差异不能当成音质或 ducking 衰减测量。
- 交错组原生设备状态确认启用前一通道、ready 时三通道，停止并恢复后回到一通道；这个路由重配与中断同时发生。结合可重复的对照差异，推断 VP 的系统音频重配影响 Chromium；尚未定位 CoreAudio/Chromium 内部具体阻塞点，不宣称所有 macOS/设备都必然失败。
- Apple 的 [AVAudioEngine 说明](https://developer.apple.com/videos/play/wwdc2019/510/)要求引擎停止时切换 VP，且输入/输出节点一起切换。此 API 约束不提供与另一个消费者无缝共存的保证；本次判断以真机结果为准。

## 尚未通过的验收

- ducking：max 等级读回为 30；这不是其它应用实际增益测量。没有播放测试音，没有测量实际压低开始时刻或 dB。上表是 helper ready 时间，不能标为“音量已生效”。
- 释放：helper 读回双节点 VP=false、engineRunning=false，浏览器 track=ended、context=closed；交错组每轮结束后的默认输入设备 running=0。菜单栏指示灯没有目视确认，系统“最近使用”提示也不等于仍在录音。
- 恢复抖动：本次没有测其它应用输出增益，不能证明“播一下又停再播”已消失，也不能将 PCM 中断直接等同于播放抖动。产品停止顺序尚未实现或验收。
- 音质：只验证非零、有限数及连续性；语音可懂度、识别准确率、蓝牙、Intel 和其它系统版本未验收。

若未来选 A 或继续研究，在用户允许出声时自行验收：稳定音乐开始录音后是否压低；停止是否一次恢复且无反复；快速停止/取消/退出是否恢复；菜单栏当前麦克风使用是否结束。此次自动实验不执行这些声学操作。

## 改动范围

只新增独立实验、聚合数据和本报告。没有修改 `_openCapture`、产品 helper、生命周期、默认设置或状态 UI；不把未通过门槛的方案交付为功能。工作区原有未提交录音和浏览器改动保持原样，不纳入本次提交。

## 验证结果

- 真实硬件共执行 15 轮，包括最终 6 轮交错对照；最终 3 个 control 均连续，3 个 VP 轮均有大于 100ms 的缺口。结论为连续性失败，不是测试程序启动失败。
- `node --check scripts/test-voice-ducking-coexist.cjs` 和无授权环境变量时的拒绝执行检查通过；Swift 实验 helper 已实际编译运行。
- 既有 `test-voice-capture.cjs` / `test-voice-capture-packaging.cjs` 共 18 项通过。未运行麦克风之外的整产品声学验收或打包公证。
