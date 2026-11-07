# macOS 录音期间压低其它应用音频

默认开启；设置 → 语音输入可关闭，下次录音生效。macOS 14 及以上、默认麦克风（包括与默认项具有相同非空 groupId 的具体设备选择）使用独立 Swift helper，配置 AVAudioEngine 的 voice processing：`enableAdvancedDucking = false`、`duckingLevel = .max`。不播放任何测试音或远端音频。强度由系统决定，不承诺特定 dB 数值。

## 生命周期与降级

- 主进程先申请麦克风权限，再按需创建 helper；正常停止后最多复用 60 秒的 helper 与已停止引擎；每个 helper 按需只创建一次引擎，仅录音期间启动引擎，不做启动预热。
- 输入格式在启用 voice processing 后获取，使用 processed microphone 的第一个通道，经 AVAudioConverter 转为 16 kHz 单声道 Int16 PCM。管道头包含会话、长度、递增序号；主进程验证后交给 renderer 的 `_pushPcm`，沿用 WebSocket/VAD。
- 停止首先停止引擎、移除 tap；然后排空并释放转换器和 PCM 队列。helper 等待 renderer 对全部尾段的 ACK 后发送 `ended`，renderer 才发送识别 `finish`。每次停止都关闭并验证双节点 voice processing，保留已停止的 engine 对象，不 reset、不置 nil。恢复不等待服务端识别结果。
- 启动中停止、取消、页面导航/销毁、renderer 崩溃、stdin EOF、父进程退出、信号、管道错误均释放资源。应用退出等待子进程关闭；不响应时主进程 2.5 秒后强杀。helper 无 ACK 5 秒超时，停止排空上限 2 秒，启动主进程上限 10 秒。
- 权限拒绝、旧系统、helper 缺失、设备初始化失败：主进程确认子进程退出后才能回退 getUserMedia。IPC 错误导致无法确认释放时，终止录音，不叠加第二路采集。
- 非 macOS、关闭设置：保持 getUserMedia。具体设备与 Chromium 默认项具有相同非空 groupId 时使用原生采集；其它设备 ID 尚未映射原生 UID，使用普通录音并在麦克风旁和设置页显示原因。
- 录音中设备/格式变化、队列溢出或 helper 崩溃会安全终止并提示重新开始；不在缺帧后悄悄继续。空闲期间引擎已停止且 voice processing 关闭，每次启动重新读取 CoreAudio 默认输入/输出设备 ID；默认路由发生变化时退出旧 helper，禁止重用旧设备，下一次请求创建新 helper；每次重新读取格式并创建转换器，避免重用上一段的转换状态。
- 设置页显示启动中、原生压低、普通录音、降级原因或中断；正常原生停止后回到待录音。

## 构建与签名

开发环境 `start` / `electron` 的前置脚本自动构建 helper，也可运行 `npm run build:voice-capture`。脚本分别编译 arm64 / x86_64，再以 lipo 合并，并检查两个架构均存在。部署目标 macOS 12，功能在 macOS 14 以下主动回退。

electron-builder 的 beforePack 包装器先调用现有 mac-notarization 凭据门禁，再构建 helper。mac.extraResources 将 helper 放在 `Contents/Resources/voice-capture/flops-voice-capture`，位于 asar 外；mac.binaries 将其显式纳入嵌套签名。builder 的 osx-sign 按深度先签内部可执行文件，最后签应用。主应用及继承 entitlement 均含 audio-input，Info.plist 有中文麦克风使用说明。App / DMG 公证仍使用原有 mac-notarization 流程，不复制或输出 upload-config 中的凭据。

## 本轮静默验证（2026-11-06）

全程没有播放声音，没有启动麦克风，没有启动/安装产品应用。

- 原生 helper 两个架构编译和 lipo 架构检查通过。
- universal helper 使用 Developer ID、hardened runtime、audio-input entitlement 签名，并通过 codesign --verify --strict。
- `npm run test:voice-capture`：模拟管道、模拟浏览器桥接/WS，验证分帧、字节数、会话隔离、尾段顺序、停止竞态、超时/崩溃、权限拒绝和权限等待期间停止/退出，以及打包配置与 hook 调用次序。
- `node --test scripts/test-mac-notarization.cjs`：既有公证门禁回归测试通过（使用模拟凭据）。
- webpack production 构建通过，仅 bundle 大小警告。
- 实际整包签名、公证、Gatekeeper、干净安装及 Intel 真机运行尚未重新执行；helper 的单独签名校验不能替代这些发布验收。

历史 `voice-capture-stage1-validation.json` 仅保留追溯，旧扬声器外放+麦克风回采无法区分 AEC 与输出压低，不能作为衰减结论，也不能指导再次外放测试。真实麦克风脚本默认拒绝执行，只有用户在场显式设置 FLOPS_ALLOW_MIC_TEST=1 才可运行，不属于自动测试。

## 留给用户验收（方便且允许出声时自行进行）

- [ ] 播放音乐 → 点击录音：其它应用声音变小；说话能正常生成文字。
- [ ] 点击停止：音乐立即恢复，恢复不依赖识别结果返回；句末文字完整。
- [ ] 快速开始后立即停止、取消、连续重复录音：没有残留压低或上一段音频串入下一段。
- [ ] 录音期间退出应用：音乐恢复，麦克风指示消失。
- [ ] 关闭设置后录音：音乐不压低；重新开启后下次录音生效。
- [ ] 拒绝麦克风权限、显式选择麦克风：状态与实际一致；授权后可恢复。
- [ ] 蓝牙耳机、拔插/切换默认设备：出现中断时释放干净，重新开始能使用当前设备。
- [ ] 连续/锁定听写：跨段录音正常；解锁停止恢复音量，末段不丢字。
- [ ] 正式 arm64 / x64 公证安装包分别完成安装、首次授权、录音与退出验收。


## 2026-11-07 实机故障定位与修复

- 产品内点击真实麦克风按钮（Electron sendInputEvent 鼠标按下/抬起）复现：主进程麦克风权限 granted，但原生 ACK 为 0。保存的是 MacBook Pro Microphone 具体 ID，它与 default 项的非空 groupId 相同；旧代码仍无条件把具体 ID 降级。这是本机“完全没有压低”的已确认根因。
- 保持原设备偏好不变，修复后再次点击相同产品按钮，收到 157 个原生 PCM ACK；停止后无 helper 残留。录音入口出现“原生录音 · 已启用音频压低”。其它设备降级说明如何恢复原生模式，启动失败显示具体原因，普通录音也失败则显示“录音不可用”。原生停止后设置页保留上次使用模式。
- helper 并非传 UUID 即录音，必须向 stdin 写入同 session 的 start JSON 行；stdin EOF 会退出。stderr 使用 FileHandle.write，不经过 stdio 缓冲。本轮增加启动、EOF、权限原始值诊断，避免把无命令退出误判为权限拒绝。
- 真实 Electron 子进程 stderr：`capture-permission status=3 authorized=true`，随后 `capture-start ... processed-uplink=mono/16000/s16le ducking=max advanced=false` 和 `capture-released`。这否定“裸可执行文件必然无法授权”。保留主应用申请权限、直接 spawn 嵌套签名 helper 的方案；不改变 TCC、不重置权限、不以另建 app 或 N-API 作为未经证实的修复。
- TCC 的归属涉及 responsible process，不能概括为所有子进程独立授权，也不能保证任意启动方式都复用授权。打包程序仍需正确的使用说明、audio-input entitlement 与签名。参考 [Qt 对 responsible process 的实测说明](https://www.qt.io/blog/the-curious-case-of-the-responsible-process)、[Apple 麦克风授权要求](https://developer.apple.com/documentation/bundleresources/requesting-authorization-for-media-capture-on-macos)。
- 真实麦克风集成脚本通过：48000 字节 PCM 经 Swift → main → preload → `_pushPcm` → 本地 WebSocket，finish 正常。只统计音频，不将 PCM 纳入仓库。该脚本验证传输，不代表服务端识别准确性。
- 全程未主动播放声音；音乐实际衰减与停止恢复仍须用户听感验收。Apple 的 [voice processing 说明](https://developer.apple.com/videos/play/wwdc2023/10235/) 定义 ducking 配置，但成功设置属性不等于本轮已测得声学衰减。
- ChatGPT 的内部 ducking 实现未获得可核实证据，不能以其安装包结构断定使用 A 或 C。正式签名安装包首次授权、Intel、非默认输入设备与声学效果仍按上方清单验收。

## 2026-11-07 启动延迟优化与静默测量（历史方案，已撤回引擎复用）

**下述输入运行状态检查未验证 ducking 释放，结论不足。引擎复用造成停止后持续压低，已由下方释放契约替代；85 ms 指标不再适用于当前实现。**

选择录音后短时保留 **已停止的引擎**。正常停止后最多 60 秒复用 helper 和 voice processing 单元；超时或异常销毁，下次重新初始化。无应用启动预热，不提前显示“录音中”。converter 初始化不足 0.3 ms，继续每次重建，以隔离格式和转换器尾段。空闲期由 stdin 事件唤醒，计时器仅每秒检查一次；录音期保持原来的 5 ms 调度。

### 测量方法与边界

- 临时 Swift 打点覆盖 main、engine 创建及 voice processing、format/converter、tap/prepare/start、ready 入队与写出；最终源码已去掉全部临时计时。原始分项记录见 [startup-validation](voice-capture-startup-validation.json)。
- “首次”是重新编译后 helper 首次进程启动；“热”是同一测试会话第二、三次录音，旧版每次仍重新 spawn，新版复用同一 PID。未重启电脑或系统音频服务，不能保证系统音频栈完全冷，也不能宣称改善了绝对冷启动。
- 各组三次，ready 到达后立即 stop，PCM 为 0。分项使用 Swift 单调时钟差值；spawn→main 使用同机墙钟（约 1 ms 精度），端到端使用父进程单调时钟。不能直接相减 Swift uptime 与 Node hrtime，二者在本机有睡眠时钟偏移。
- 冷进程启动另有 OS 加载缓存波动：两轮优化版首次为 1704 / 1583 ms，旧版为 1778 / 1569 ms。首次加载后，同一 Electron 会话的新进程首次录音测得 1008 ms。这些不是重启系统后的受控实验。

下表采用有完整墙钟打点的一组，单位 ms；热启动为第二、三次的均值。

| 阶段 | 优化前首次 | 优化后首次 | 优化前热 | 优化后热 |
| --- | ---: | ---: | ---: | ---: |
| spawn → main | 603.29 | 621.85 | 8.55 | 0（复用） |
| main → engine 开始（命令、权限等） | 23.81 | 27.75 | 26.75 | 不经过 main |
| engine + voice processing 配置 | 882.98 | 870.84 | 884.67 | 0.07 |
| format + converter | 0.17 | 0.21 | 0.18 | 0.17 |
| installTap + prepare + start | 58.46 | 61.74 | 58.20 | 62.52 |
| start 完成 → ready 入队 | 0.27 | 0.30 | 0.32 | 0.06 |
| ready 入队 → write 完成 | 未单独打点 | 0.01 | 未单独打点 | 0.01 |
| 父进程发起 → 收到 ready | **1569.06** | **1582.93** | **978.44** | **84.59** |
| stop → 释放确认（旧版等进程退出） | 288.17 | 4.50 | 286.51 | 4.68 |

热启动减少约 **91.4%**；首次启动没有实质改善。端到端还包含权限查询、管道调度等，热启动分项不含每次权限查询约 20 ms，因此不是分项简单相加。60 秒后、取消后、设备配置变化后均需要再次支付初始化成本。

### 回归与隐私

- 移除计时后的最终 universal helper 编译通过。隔离的隐藏 Electron 窗口按钮回调 → 正式 preload → 正式主进程 → ready：新编译首次 **1758.5 ms**，热 **85.9 / 87.5 / 98.9 ms**；停止确认 **5.6 / 3.7 / 4.9 / 5.2 ms**。这是 IPC 按钮测试，不包含产品 React 按钮前的设备身份枚举，不是完整产品 UI 实测。
- 每次 stop 后读取 CoreAudio `kAudioDevicePropertyDeviceIsRunningSomewhere`，默认输入设备均为 **0**；保留进程和 voice processing 单元没有让本机输入设备继续运行。没有后台 tap、转换器或未排空的 PCM 留到下一次会话。只在已有会话正常停止后缓存引擎，不预先请求录音权限。
- 仅 PCM 回归那次允许等待首批 PCM（150 ms 硬上限），收到 **2 帧 / 3200 字节**，验证单声道 16 kHz s16le、连续序号、ACK 和排空。未播放音频，未保存 PCM。前三次性能测量拿到 ready 立即停止。
- `.max` ducking / `enableAdvancedDucking=false` 配置每次重新设置，ready 握手与处理后的第 0 通道保持原样。没有播放测试音，因此本轮不声称测得衰减 dB 或完成听感验收；保留此前用户确认的配置。
- 真 helper 的空闲淘汰（测试将父端空闲上限缩短为 100 ms）、cancel、stdin EOF 验证通过，结束后默认输入运行状态均为 0；隔离 Electron 退出后无 helper 残留。
- 自动测试覆盖复用前尾段 ACK、会话状态重置、旧 listener/ACK 清理、非法尾帧不复用、空闲子进程退出、超时 SIGKILL、应用退出，以及既有权限拒绝、启动取消、崩溃、分帧与 renderer 尾段顺序。CI 增加语音静默测试及 macOS universal helper 编译，不在 CI 打开麦克风。
- 新副作用仅为正常停止后最多 60 秒保留 helper/已停止引擎的内存；本机未观察到持续麦克风占用。其它声卡、蓝牙设备、正式签名安装包仍需各自验收，不将本机结果泛化为全部设备保证。


## Ducking 的释放契约（046f6a8 历史记录，现行契约见下一节）

- 责任边界：Swift helper 拥有 AVAudioEngine 与 voice-processing 单元，Electron 仅管理子进程。`engine.stop()` / 输入设备运行状态为 0 / helper 消失，均不能单独作为正常 stop 已撤销 ducking 的证据。系统主音量也不等价于其它应用的实际 ducking 增益。
- 每次 stop 必须在尾段 ACK、`ended` 和识别 finish 之前执行统一 `release()`：停止 engine、移除 tap、调用 `setVoiceProcessingEnabled(false)`，读取并确认输入与输出节点 `isVoiceProcessingEnabled == false`，reset 并清空 engine 引用。转换器随后排空并释放。不得缓存引擎或 voice-processing 单元。
- 成功读取属性后才输出 `capture-ducking-revoked ... input=false output=false`；正常 `ended` 必须携带 `voiceProcessingEnabled:false` 与 `engineReleased:true`，主进程缺任一字段即拒绝复用并取消/强杀。关闭抛错或属性仍为 true 时 helper 退出失败，不发送正常释放确认，不进入池。
- cancel、stdin EOF/读错误、stdout 写错误、父进程消失、SIGTERM/SIGINT、配置变化、转换/背压错误、ACK 超时和停止排空超时共用 release。启动中失败也走外层 catch 释放。崩溃/SIGKILL 无法执行 Swift 清理，由操作系统回收进程音频单元；主进程等待 close，卡死 2.5 秒强杀。此硬退出路径不能宣称读到了 false。
- 空闲池只容纳已撤销并销毁音频单元的进程；60 秒淘汰不承担“延迟撤销”职责。应用 before-quit 先取消会话，再关闭池并等待子进程退出。异常父进程退出由 stdin EOF / getppid 检测兜底。
- 自动回归：`npm run test:voice-capture` 检查 stop 调用撤销、双节点属性断言、失败退出，以及缺失/错误释放确认时禁止复用；覆盖尾段、取消、崩溃、超时、空闲淘汰、退出等既有协议行为。CI 不打开麦克风。
- 真实静默检查：用户授权后运行 `FLOPS_ALLOW_MIC_TEST=1 node_modules/.bin/electron scripts/test-voice-capture-release.cjs --user-data-dir=/tmp/flops-probe-ducking-release`。无窗口、无播放、不保存 PCM，不改音量、不申请新权限；同 PID 三次 start → stop，逐次断言实际双节点属性为 false 和引擎已释放，再验证空闲淘汰、cancel、EOF、SIGTERM、非法命令及不 ACK 导致的背压退出。该检查验证音频单元状态；声学恢复仍由上方用户验收清单确认，不能宣称测得实际输出增益。
- 首轮实机：三次均读到 input=false/output=false 且 engineReleased=true；首次 ready 1258.7 ms，复用进程后 390.4 / 372.6 ms；stop 确认 353.6 / 313.2 / 328.3 ms。相比历史 85 ms 热启动牺牲约 0.3 秒，换取每次释放。保留进程池仍有价值，但历史 spawn 首次约 600 ms、热进程约 9 ms 有缓存波动，不能保证每次省 600 ms。
- 旧版已存活 helper 不会被源码更新热替换；用户需重启应用加载重建后的 helper。本次不终止用户正在使用的应用，不修改当前音量。

实机异常验证结果：cancel、stdin EOF、SIGTERM、非法命令、不 ACK 导致背压退出均在退出前读到双节点 false；三轮正常停止和空闲淘汰也通过。ACK 超时、父进程崩溃、SIGKILL 与整应用退出属于代码路径审查/模拟测试覆盖，未冒充本轮真实硬件测量。

## 现行生命周期与静默复测（2026-11-07，保留引擎）

正常 stop 保留同一个 AVAudioEngine；每个 helper 只在首次 start 创建一次。每次 start 重新启用 voice processing、读取格式、创建 converter、安装 tap、prepare/start。每次 release 移除配置 observer，停止正在运行的 engine、移除 tap、关闭 voice processing，并读取输入/输出节点确认都为 false；不再 reset，也不清空 engine 引用。重复 release 不重复 stop 或切换已关闭的语音处理。默认输入/输出路由变化或收到配置变化时退出旧 helper，下一次请求用新进程创建引擎，避免重用旧设备。

**顺序约束**：Apple SDK 的 AVAudioIONode.h 明确规定 “Voice processing can only be be enabled or disabled when the engine is in a stopped state.” 因此不能在运行中关闭 VP 再 stop；本次保留必需的 stop → disable，移除 reset/dealloc。参见 [Apple API](https://developer.apple.com/documentation/avfaudio/avaudioionode/setvoiceprocessingenabled(_:))。这个约束也意味着保留 AVAudioEngine 对象不等于保留已启用的 VoiceProcessingIO 单元。

释放契约现在是 `voiceProcessingEnabled:false`、`outputVoiceProcessingEnabled:false`、`engineStopped:true`，三个字段均由实际属性读取生成；主进程缺任一项即拒绝入池。关闭抛错或任一节点仍为 true，helper 直接失败退出，不发送正常结束确认。converter 尾段仍在撤销之后排空，等待 PCM ACK 后才发 ended。取消、EOF、信号、读写错误、超时和应用关闭继续共用 release；进程退出由 OS 销毁最后保留的对象。空闲池最多 60 秒，不承担延迟撤销职责。

为什么可以保留引擎：engine 是图对象，停止后不运行采集，且本轮明确关闭了双节点 VP；没有 tap、converter 或跨会话 PCM。保留对象本身不应被当作麦克风正在运行，也不能把“对象仍在”当作“VP 初始化成本已经缓存”。硬件运行状态和 VP 释放状态必须分别验证。

### 测量方法与结果

系统 macOS 27.2 (26B123)，同机默认输入/输出，全程不播放、不修改音量、不保存 PCM。基线为 046f6a8 加相同探针，前后都以 arm64 / macOS 12 deployment target 编译；修改后另编译 universal。每组 3 个新 helper，每个两次 start，共冷进程 3 次、同 PID 热启动 3 次。ready 后等待 150ms，确保采集实际运行，再 stop；每次 stop 后采样 3 秒，名义间隔 20ms，实际受调度影响约 20–30ms。这里“冷”指新进程，不是重启系统音频服务后的冷机。前后非交错运行，缓存与系统负载有波动，不能把冷启动差值全归因于修改。

探针通过 `FLOPS_VOICE_PROBE=1` 开启，正常运行没有采样计时器。启动分项使用 Swift monotonic uptime，端到端使用父进程 performance.now；没有跨时钟相减。读取属性本身有开销，分项包括相邻探针的开销。

| 阶段（ms，3 次均值） | 修改前冷 | 修改后冷 | 修改前热 | 修改后热 |
| --- | ---: | ---: | ---: | ---: |
| 命令、权限、默认设备查询 | 102.36 | 93.66 | 22.77 | 24.43 |
| engine 创建/取回 | 0.63 | 0.61 | 0.14 | 0.11 |
| 启用 VP 并设置 ducking | 1163.94 | 1133.44 | 1117.28 | 1024.92 |
| format/converter | 0.24 | 0.22 | 0.22 | 0.16 |
| tap/prepare/start | 617.31 | 363.11 | 362.58 | 373.55 |
| 父进程请求 → ready | 2068.91 | 1597.80 | 1503.84 | 1425.26 |
| stop → ended | 502.51 | 640.52 | 708.95 | 657.75 |

逐次端到端：修改前冷 2179.28 / 2204.88 / 1822.58，热 1492.20 / 1512.45 / 1506.89；修改后冷 1579.08 / 1612.52 / 1601.79，热 1443.97 / 1392.51 / 1439.29。

**100ms 目标未达成。** 耗时主要落在重新启用 VP，而不是创建 engine。本机保留对象只带来有限改善，不能声称恢复了历史 85ms；历史方案跳过了关闭/重新启用 VP，释放保证不同。关闭探针后的正式 CapturePool 实测 ready 1707 / 2409 / 1504ms，也排除了“延迟完全来自探针”的解释。当前方案没有解决启动前语音丢失的问题；不能通过后台常开麦克风或跳过 VP 撤销掩盖这一点。

### 状态序列、隐私与异常

- 修改后 6 次正常 stop，每次输入/输出 VP 均只出现一次 true → false，之后 3 秒无反跳；每次 125–132 个空闲样本，合计 778 个。全部 enginePresent=true、running=false、inputVP=false、outputVP=false、deviceRunning=0。
- 每个停止的阶段序列为：运行/VP 双 true → engineStopped/VP 双 true → VP 双 false → 3 秒稳定 false。运行时 ducking 配置为 advanced=false / level=30（max）；关闭 VP 后不再查询仅适用于 VP 单元的配置。
- **这些属性不是实际其它应用音量的时间序列。旧版探针也只有一次 VP true → false，所以无法用该属性排除旧版的听感抖动，亦无法证明新版抖动消失。** 本次去掉 reset/dealloc，减少可控切换，但其是否是听感抖动根因仍未证实。公开 ducking 配置不提供实际混音增益，静默测试不能冒充声学验收。
- 输入设备运行状态全为 0，未发现保留 engine 导致持续采集；**没有直接观察菜单栏麦克风指示灯**。设备停止可作为隐私证据，但不能冒称肉眼确认了灯灭（系统可能保留最近使用提示）。
- 实机取消、stdin EOF、SIGTERM、stdout 管道断开、停止排空超时、非法命令、背压错误、关闭信号均在 release-end 读到双节点 false、engineStopped、deviceRunning=0。正式 CapturePool 的空闲淘汰、活动会话 pool.close 也通过。整产品 before-quit 和启动超时的取消/强杀由既有模拟测试覆盖，未关闭用户正在使用的产品实例；SIGKILL 不会产生属性读取证据。
- 自动语音/打包测试 18 项通过；macOS universal helper 编译通过；公证门禁回归通过。未重新执行整包签名/公证。

复现：`FLOPS_ALLOW_MIC_TEST=1 FLOPS_PROBE_ABNORMAL=1 node_modules/.bin/electron scripts/test-voice-capture-timeline.cjs --user-data-dir=/tmp/flops-voice-timeline`。输出默认 `/tmp/flops-voice-timeline.json`，可用 FLOPS_PROBE_OUTPUT 指定；FLOPS_PROBE_BINARY 可对比基线。`FLOPS_PROBE_MODE=idle-timeout` 单独等待 native 的 60 秒空闲超时；池淘汰与 pool.close 用 test-voice-capture-release.cjs。探针失败即非零退出。采样原始状态和分项见 [本轮记录](voice-capture-retained-validation.json)。

补充：真实等待 native 60 秒空闲超时，退出前再次读取 inputVP=false/outputVP=false、engine.isRunning=false、inputUnitRunning=0、deviceRunning=0，通过。第一次长等待检查的全局 DeviceIsRunningSomewhere 非零，无法区分音频使用者，故增加当前 helper 的 AudioUnit `kAudioOutputUnitProperty_IsRunning` 探针再验证；不将全局值直接归因为本 helper。记录中早期没有该探针的样本为 null。此原生超时返回失败码 1（parent-ack-timeout），属于预期超时退出，不是正常 ended 回池。
