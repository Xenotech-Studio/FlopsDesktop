# Ducking 启停跳变调查（2026-11-07）

本次没有播放测试音、没有保存 PCM；硬件测试只读取并丢弃麦克风数据。原始状态时间序列见 [验证数据](voice-capture-transition-validation.json)。系统 macOS 27.2。探针查询 CoreAudio/格式有耗时，表格含打点成本；两组不是受控声学实验，不能把耗时差异全部归因于补丁。

## 音量跳变与 API 的对应：已知与未知

| 用户观察 | 已确认的 API/状态变化 | 归因边界 |
| --- | --- | --- |
| 启动先部分压低 | setVoiceProcessingEnabled(true) 将 VP 双 false→true，默认 level=0；同时输入格式 1/3ch 48k→9ch 44.1k | 首段压低发生在 VP 初始化窗口是合理推断；没有测到其它应用的混音增益 |
| 短暂回到全音量 | 原实现启用 VP 后到 start/首 PCM，四轮格式均保持 9ch/44.1k；没有应用侧第二次 VP 开关 | **不能定位为某个 API 已证实导致**，也未证实“start 后 1→3 重配置”的假设。系统内部重配置/ducking 包络仍可能发生 |
| 再变成近乎静音 | 原配置 max=30，advanced=false，start 后读回不变；旧 ready 提前约 106–108ms | 不是已观察到的 advanced 动态切换。最大衰减、路由或系统内部状态的听感不能静默判定；改为 mid=20，未承诺特定 dB 或绝不静音 |
| 停止恢复→静音→恢复 | stop 先令输入运行 1→0，之后 disable VP 又使 9ch/44.1k→3ch/48k，耗时约 0.6 秒 | 第二次配置是可删除的操作，已移除；不能声称三段实际音量已由日志逐一测量 |

Apple [WWDC23](https://developer.apple.com/videos/play/wwdc2023/10235/) 区分固定压低和基于双方说话活动的 advanced ducking，未承诺 max 的特定衰减值。SDK `AVAudioIONode.h` / [setVoiceProcessingEnabled](https://developer.apple.com/documentation/avfaudio/avaudioionode/setvoiceprocessingenabled(_:)) 明确只允许停止状态切换 VP。因此没有用不受支持的“运行后直接开 VP”试验；先 start 再 stop 再开 VP 只会增加一次启停。

必须保留的是使用 VP 所需的初始化及设备协商；**不能证明某个可听跳变是 Apple 侧不可避免的**。目前保留这一不确定性，等待听感验收。UI 等待只能避免过早说话，不能掩盖或消除实际音量跳变。

## 修复

- 所有 VP、格式、转换器、tap 配置仍在 prepare/start 前完成，启动后不再主动切 VP 或改格式。
- 停止改为 stop → removeTap → 销毁整个引擎，不再关闭 VP 以创建随后闲置的普通 I/O 单元。空闲进程不保留引擎、节点、转换器或 PCM；不是之前的 min ducking 留驻方案。ended 的 VP=false 表示无节点，另带 engineDisposed=true，不伪称对销毁节点读回 false。PID 级输入活动采样提供独立验证。
- 使用固定 mid 压低而非 max；advanced=false。
- 原生 ready 要求至少三次非空回调连续覆盖 200ms；超过 150ms 的回调间隔会重新计时，最新回调距当前也须 ≤150ms，且已有转换后的 PCM。准备期间数据保留，ready 和首片 PCM 一起发出，不丢开头。
- 麦克风旁持续显示“准备中，请稍候”，按钮琥珀色及 aria-busy；ready 后 store 才切 recording 并显示“可以说话”。停止即显示“正在结束录音”，避免释放期间仍诱导说话。准备中可以取消；无 PCM 会超时失败，不会假就绪。
- 修复零 PCM 时 stop/ended 入池却没有结算 start Promise 的竞态。

## 细粒度时序

以下取最终第四轮，单位 ms，相对 helper 收到 start；“间隔”含前一打点自身查询时间，不等同纯 API 耗时。VP 指输入，输出与输入相同；VP 有效阶段 advanced 始终 false。deviceChannels/deviceSampleRate 与此轮表中格式一致，完整字段在 JSON 中。

| 阶段 | 相对 start | 与上一行间隔 | 声道 / Hz | VP | duckingLevel |
| --- | ---: | ---: | --- | --- | --- |
| engine-created | 14.23 | 14.23 | 1 / 48000 | false | — |
| before-vp-enable | 104.18 | 89.96 | 1 / 48000 | false | — |
| vp-enable-returned | 2160.07 | 2055.89 | 9 / 44100 | true | 0 |
| vp-enabled | 2178.67 | 18.60 | 9 / 44100 | true | 20 |
| format-read | 2196.95 | 18.28 | 9 / 44100 | true | 20 |
| converter-created | 2214.72 | 17.77 | 9 / 44100 | true | 20 |
| tap-installed | 2232.37 | 17.65 | 9 / 44100 | true | 20 |
| before-prepare | 2250.49 | 18.12 | 9 / 44100 | true | 20 |
| prepared | 2285.18 | 34.68 | 9 / 44100 | true | 20 |
| before-start | 2286.05 | 0.88 | 9 / 44100 | true | 20 |
| engine-started | 2466.25 | 180.20 | 9 / 44100 | true | 20 |
| first-pcm | 2572.99 | 106.74 | 9 / 44100 | true | 20 |
| ready | 2874.38 | 301.39 | 9 / 44100 | true | 20 |
| release-begin | 3876.73 | 1002.35 | 9 / 44100 | true | 20 |
| engine-stopped | 3882.17 | 5.44 | 9 / 44100 | true | 20 |
| tap-removed | 3900.77 | 18.60 | 9 / 44100 | true | 20 |
| engine-disposed | 4130.79 | 230.02 | 无节点 | false | — |
| release-end | 4131.73 | 0.94 | 无节点 | false | — |

## 连续四轮

ready 是父进程收到消息，stop 是请求到 ended（包含尾段 ACK）；旧实现的 ready 未等待 PCM，因此不能当作同一就绪指标比较。

| 轮 | 旧 ready ms | 新 ready ms | 旧 stop ms | 新 stop ms | 新 idle 样本 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 2588.79 | 2302.89 | 715.90 | 374.42 | 129 |
| 2 | 2384.18 | 1794.21 | 703.55 | 362.03 | 135 |
| 3 | 2470.75 | 3373.79 | 686.76 | 258.69 | 130 |
| 4 | 2469.34 | 2875.56 | 696.35 | 256.46 | 130 |

最终四轮配置序列均为：无引擎 → VP=false，1/3ch/48k → VP=true，9ch/44.1k，level=0 → level=20/advanced=false → 首 PCM → 连续 PCM ready → stop（VP 仍 true、格式不变）→ 无引擎。录音采样没有 level/VP/格式来回切换；停止后三秒共 524 个样本均无引擎、进程输入活动为 0。没有声音增益采样，不能将这称为“音量序列已干净”。

最终第一轮 callback 调度出现 >150ms 间隙，准备窗口被重新计时：首 PCM 后约 1295ms 才 ready，ready 时已收到 14 次回调，最近稳定段 228ms。这是等待真实连续采集的证据，不能隐藏为只有一次固定延时。其余三轮首 PCM 后约 300ms ready。

异常批次中一次启动发生 7→9 声道变化、engine 停止、没有 PCM，报 input-device-or-format-changed 并销毁引擎，未发送 ready；不计作原定 drain-timeout 通过。取消、EOF、SIGTERM、SIGINT、stdout 断管已完成；排空超时、非法命令、背压、关闭信号均单独补测通过并记录在 JSON。没有通过重试隐藏失败。

## 本地验证及验收

- 37 项语音、打包、公证和 cookie 相关回归通过；universal helper 编译通过；production webpack 通过（3 条原有体积警告）。
- 父仓要求：steward golden 通过；pytest 收集仍有 33 个环境错误；server golden 缺少 transport key 配置，未读取或修改 backend/secrets。
- 未在运行中的产品进程热替换 helper；重启使用新构建后验收。

用户方便出声时：

1. 播放熟悉的稳定音频，点击麦克风，观察准备中→可以说话；提示后立刻说短句，确认句首完整。
2. 确认中等压低可接受，不出现全音量反弹或近乎静音；若仍发生，记录相对提示的时间。
3. 连续至少四轮停止，确认恢复只发生一次，没有恢复→静音→恢复，句尾完整；等待 60 秒进程淘汰后也不应再改变音量。
4. 准备中取消、锁定听写、录音中退出、切换实际使用的蓝牙路由分别检查；停止后确认没有持续占麦（系统“最近使用”不等于正在占用）。
