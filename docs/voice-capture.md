# macOS 录音期间压低其它应用音频

默认关闭，使用原有 getUserMedia；不加载原生采集模块、不创建或预热 helper、不申请原生额外权限。设置 → 语音输入主动开启后，下次录音生效，每次启动需要数秒准备；等“可以说话”再开始。关闭时立即 SIGTERM 清理 idle helper，并等待退出；活动录音停止后不会再入池。macOS 14 及以上、默认麦克风（包括与默认项具有相同非空 groupId 的具体设备选择）使用独立 Swift helper，配置 AVAudioEngine 的 voice processing：`enableAdvancedDucking = false`、`duckingLevel = .mid`。不播放任何测试音或远端音频。强度由系统决定，不承诺特定 dB 数值。

## 生命周期与降级

- 主进程先申请麦克风权限，再按需创建 helper；正常停止后最多复用 60 秒的 helper 进程；每次录音新建引擎，停止后销毁整个音频图，不保留 VP 单元，不做启动预热。
- 输入格式在启用 voice processing 后获取，使用 processed microphone 的第一个通道，经 AVAudioConverter 转为 16 kHz 单声道 Int16 PCM。管道头包含会话、长度、递增序号；主进程验证后交给 renderer 的 `_pushPcm`，沿用 WebSocket/VAD。
- 停止先停引擎、移除 tap、销毁引擎，断言没有 engine/tap；ended 增加 engineDisposed=true。VP false 表示没有持有节点，不是对已销毁节点调用 getter。失败立即退出，不发送 ended、不入池。不使用 duckingLevel 释放。尾段排空和 ACK 后才发送 ended，恢复不依赖服务端识别。
- 启动中停止、取消、页面导航/销毁、renderer 崩溃、stdin EOF、父进程退出、信号、管道错误均释放资源。应用退出等待子进程关闭；不响应时主进程 2.5 秒后强杀。helper 无 ACK 5 秒超时，停止排空上限 2 秒，启动主进程上限 10 秒。
- 权限拒绝、旧系统、helper 缺失、设备初始化失败：主进程确认子进程退出后才能回退 getUserMedia。IPC 错误导致无法确认释放时，终止录音，不叠加第二路采集。
- 非 macOS、关闭设置：保持 getUserMedia。具体设备与 Chromium 默认项具有相同非空 groupId 时使用原生采集；其它设备 ID 尚未映射原生 UID，使用普通录音并在麦克风旁和设置页显示原因。
- 录音中设备/格式变化、队列溢出或 helper 崩溃会安全终止并提示重新开始；不在缺帧后悄悄继续。空闲期间没有引擎，每次启动重新读取 CoreAudio 默认输入/输出设备 ID 并创建新引擎；每次重新读取格式并创建转换器，避免重用上一段的转换状态。
- 原生 ready 必须已有转换后的 PCM，且至少三次非空输入回调连续覆盖 200ms、间隔不超过 150ms、最新回调距当前不超过 150ms。准备期间保留 PCM，ready 与首个 PCM 一同写入管道。界面显示“准备中”，之后才显示“可以说话”；停止即显示“正在结束录音”。设置页显示采集模式、降级原因或中断。

## 构建与签名

开发环境 `start` / `electron` 的前置脚本自动构建 helper，也可运行 `npm run build:voice-capture`。脚本分别编译 arm64 / x86_64，再以 lipo 合并，并检查两个架构均存在。部署目标 macOS 12，功能在 macOS 14 以下主动回退。

electron-builder 的 beforePack 包装器先调用现有 mac-notarization 凭据门禁，再构建 helper。mac.extraResources 将 helper 放在 `Contents/Resources/voice-capture/flops-voice-capture`，位于 asar 外；mac.binaries 将其显式纳入嵌套签名。builder 的 osx-sign 按深度先签内部可执行文件，最后签应用。主应用及继承 entitlement 均含 audio-input，Info.plist 有中文麦克风使用说明。App / DMG 公证仍使用原有 mac-notarization 流程，不复制或输出 upload-config 中的凭据。

## 历史验证（2026-11-06；以下历史方案已由方案 C 替代）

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


## Ducking 的释放契约（046f6a8 历史记录，现行契约见文末最小 ducking 方案）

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

## 03f978d 历史方案与静默复测（保留引擎、每次关闭 VP；已被下节替代）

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

## 现行方案：VP 常驻、停止时切到最小 ducking（2026-11-07）

先做独立最小实验，确认配置切换与麦克风释放可行，再改正式 helper。首次 start 启用 VP；之后 start 只设 `.max` / advanced=false、安装 tap、prepare/start。所有正常/异常 release 都先设 `.min` / advanced=false，再移除 tap、stop；不关闭 VP、不 reset、不释放 engine。重复 release 读到已经是 min 时不重复设置。空闲淘汰/应用退出才由进程销毁音频单元；不会为等待淘汰而把 max 留在空闲期。

### `.min` 的含义及最小实验

Apple 文档只将 [`.min`](https://developer.apple.com/documentation/avfaudio/avaudiovoiceprocessingotheraudioduckingconfiguration/level/min) 定义为 minimum ducking，没有“禁用”或 0 dB 保证。用户提供的旧原型恢复到 0.74 dB 以内是待复核线索：`/tmp/flops-ducking-prototype/` 已不存在；仓库的 stage1 历史记录明确指出麦克风回采受 AEC/格式影响、切回 min 未恢复原始频谱，不是校准衰减数据。本次不复用该数字作验收依据。

最小实验源为 `scripts/fixtures/voice-ducking-min.swift`，独立于正式 helper；仅安装丢弃 PCM 的 tap，没有播放节点、播放器或音频文件保存。运行方式：`FLOPS_ALLOW_MIC_TEST=1 node_modules/.bin/electron scripts/test-voice-ducking-min.cjs --user-data-dir=/tmp/flops-ducking-min-check`。仅使用既有 granted 权限，不弹授权框。编译目标 macOS 14；正式 helper 仍编译为 macOS 12 deployment target 的 universal。

| 最小实验（ms） | 首次 | 热 1 | 热 2 | 热 3 |
| --- | ---: | ---: | ---: | ---: |
| start | 1958.40 | 95.71 | 92.58 | 83.72 |
| VP 启用/已开启检查 | 1294.12 | 0.0007 | 0.0012 | 0.0004 |
| 设置 max、tap/prepare/start | 664.29 | 95.71 | 92.58 | 83.72 |
| min、移除 tap、stop | 41.51 | 44.49 | 44.52 | 43.51 |

每次 stop 后 150 次、20ms 间隔采样，合计 600 个：level=10（min）、advanced=false、VP 双 true、engineRunning=false、inputUnitRunning=0、deviceRunning=0。每轮仅一次 level 30 → 10，没有回到 30。**这证明最小配置读回稳定和未继续采集，不能证明实际混音增益等于 0 dB。** 因此协议与日志改称 minimized，不再称 revoked。

### 正式实现与释放契约

`idleEvidence()` 在 release 和 ended 之前各自读取配置/双节点状态及 `kAudioOutputUnitProperty_IsRunning`。结束帧必须包含 `duckingLevel:10`、`advancedDucking:false`、`voiceProcessingEnabled:true`、`outputVoiceProcessingEnabled:true`、`engineStopped:true`、`inputUnitStopped:true`。主进程逐项验证，任一缺失或不符均拒绝复用。Swift 读回失败或 AudioUnit 查询失败时退出，进程回收作为最终兜底；不发送正常 ended。只承诺已请求并验证最小 ducking，不把其命名为完全撤销。

停止先改等级，避免 stop 后仍保留 max，再经历 VP disable/reset/dealloc 的多次切换。尾段转换和 ACK 顺序不变。取消、EOF、SIGTERM/SIGINT、stdout 断管、配置改变、背压、ACK/排空超时和池关闭共用 release。启动失败若尚无可用 VP 单元，直接失败退出，不得入池。SIGKILL/崩溃无法执行任何 setter，由 OS 回收，不声称这类退出读到了 min。

### 正式 helper 实机数据

同一个 helper 连续 4 次 start→stop，第一轮冷、后三轮热；ready 后短暂采集再停止，每次停止后持续采样 3 秒。macOS 27.2 (26B123)。只统计并丢弃 PCM，不播放、不改音量。

| 正式 helper（ms） | 首次 | 热 1 | 热 2 | 热 3 |
| --- | ---: | ---: | ---: | ---: |
| 父进程请求 → ready | 2403.23 | 101.69 | 109.53 | 97.85 |
| stop → ended | 341.82 | 40.94 | 43.61 | 43.35 |

热启动均值 103.02ms，明显低于上次每轮重新启用 VP 的 1425ms，也低于本轮设想的约 363ms。两轮不是交错受控实验，不能把所有差值都归因为修改；最小实验的 VP 分项已经直接显示热轮不再支付约 1 秒初始化成本。首次仍慢，没有后台预热或提前占麦。

正式四轮共 520 个 idle 样本，全部 min / advanced=false / VP 双 true / engineStopped / inputUnitRunning=0 / deviceRunning=0。每次等级序列仅 `max → min → 保持 min`，VP 全程不变；配置层面没有反复。与前一方案相比，本次采样的主要变化量是 duckingLevel，不再误用 VP 开关作为音量变化代理。**实际听感抖动、完全恢复其它应用音量仍未静默证实。**

麦克风：保留 VP 的 600+520 个样本中，本 helper 输入单元均已停止，设备全局运行状态也为 0；没有观察到此方案持续占麦。没有可用的桌面菜单栏观察接口，**指示灯未目视确认**；不把 API 运行状态写成肉眼确认灯灭。

### 用户听感验收与是否保留

在用户允许出声时自行验收，自动测试不播放：

- 播放熟悉的稳定音频并记住基线，开始录音确认明显压低；停止后比较是否恢复到可接受的基线，持续观察至少 5 秒。
- 连续至少 3 次 start→stop，确认恢复只发生一次，没有“先播、再压、再恢复”；句首和句尾识别正常。
- 停止后等待 60 秒淘汰，确认淘汰瞬间没有再次抬高音量；若有，说明 min 仍有残余衰减，不能接受为完全释放。
- 停止后查看菜单栏麦克风状态；区分当前占用与系统“最近使用”提示。取消、退出应用也应结束占用。
- 内置设备和实际使用的蓝牙设备分别验收；min 的效果不保证跨路由相同。

判断：值得作为可选功能保留。这条路径把本机热启动降到约 100ms，同时输入单元已停止，明显改善了可用性；但它是“空闲时最小 ducking”的折中，未获得“完全无 ducking”保证。若用户仍能听到停止后的残余压低或抖动，建议默认关闭该可选功能；要求严格撤销时继续用关闭 VP 的慢路径。单纯把开关默认关闭不会改变用户启用后的每轮 VP 初始化成本，不能宣传成只慢首次。

### 异常矩阵与补充证据

- 取消、stdin EOF、SIGTERM、SIGINT、stdout 断管、非法命令、背压和关闭信号分别实测，退出前均读到 min / advanced=false / VP 双 true / engineStopped / inputUnitRunning=0。
- 排空超时测试明确等待首帧 PCM 后不 ACK：第一次 release-end 后 2003ms 再进入 release，第二次仍为 min / 单元停止，日志为 `capture-stop-drain-timeout`。
- native 空闲超时：收到 ended 后等待 60 秒，约 60003ms 后再次 release，等级始终为 min、输入单元为 0。此时设备全局值为 1，不能据此断言是 helper 占用。
- 为区分全局设备与本进程，增加仅在探针模式启用的 CoreAudio PID→Process 对象查询（macOS 14.2+）。补充一轮停止采样 133 次，`kAudioProcessPropertyIsRunningInput=0`、输入单元=0，设备全局=1；同轮停止前进程输入与单元均为 1，提供正对照。说明本 helper 已停止输入，即使此时设备仍被其它音频活动使用。它仍不能代替菜单栏的目视检查。
- 正式 CapturePool、关闭探针，四轮 ready 后立即 stop：ready 2841.99 / 403.82 / 50.11 / 49.99ms，stop 1.76 / 3.82 / 2.79 / 2.67ms。该组未保证实际 PCM 已开始，不与前面的等待 150ms 采集组混为同一条件。真实池空闲淘汰及活动会话 pool.close 均通过；整产品 before-quit 为模拟测试覆盖，没有退出用户正在使用的产品实例。
- 首轮取消被配置变更抢先终止、首次 idle-timeout 在 ended 前退出（未保存原生原因），不作为对应路径成功证据。已分别重测；旧“排空超时”脚本可能在零 PCM 时退化为空闲超时，现明确要求先收到 PCM，并断言专用超时诊断，防止错误归类。
- 本地与 mac notarization guards 工作流相同的 31 项测试通过，最终 universal 编译通过。父仓另外要求的后端检查：steward golden 通过；pytest 收集阶段 33 个错误，server golden 缺少本地 transport key 配置，无法完成；没有改动后端或放宽隔离/钩子。

完整数据见 [minimum-validation](voice-capture-minimum-validation.json)，包括最小实验、正式时间序列、异常、超时、PID 隐私探针和无探针池数据。最小实验的 start 是 Swift 内部区间，不含 spawn/权限查询；正式 helper 的 ready 是父进程端到端。所有设备运行读数都保留，未删除全局值为 1 的样本。当前使用中的旧 helper 不会随源码更新热替换，需重启应用加载新构建。

## 方案 C + B 释放策略（2026-11-07，历史实现）

以上 min ducking 留驻策略已撤回。现在默认关闭；只有用户主动开启后的录音才懒加载 native 模块并创建 helper。没有设置值等同关闭，已明确保存的开关值继续保留。主进程轻量 IPC bridge 在注册、关闭开关、stop、ack 时均不导入 native 模块。模拟执行生产 renderer 的未设置/关闭路径，所有 helper bridge 方法设为调用即失败，仍能进入 recording 且仅调用一次 getUserMedia；覆盖切换后下一次录音立即使用新路径。

停止顺序为 engine.stop → removeTap → setVoiceProcessingEnabled(false) → 双节点 false/engine stopped 断言。只有通过断言的 ended 才能入池；失败立即退出。关闭开关立即 SIGTERM 清理 idle helper，等待 close，2.5 秒无响应才 SIGKILL；已在录音的 helper 停止后也禁止入池。池全生命周期保留最近 8192 字节 stderr，记录淘汰原因、PID、退出码、信号与强杀超时。

`diagnostic()` 改用非阻塞 POSIX write；第一条诊断前忽略 SIGPIPE，处理 EINTR，断管/满管直接放弃诊断，避免 Foundation FileHandle 写异常导致 SIGABRT 或阻塞释放。真实 stderr 断管 + SIGTERM 测试正常 code=0 退出；此场景无法读取释放诊断，不虚称观察到了节点状态。

静默原生池测试四次启停均读到双节点 false，启动 2159.56 / 2369.55 / 1620.55 / 1807.06ms，停止 513.03 / 1110.08 / 321.12 / 333.97ms；耗时不作为通过标准。关闭开关清理约 3.40ms，children 集合为空。取消、stdin EOF、SIGTERM、非法命令、背压、stdout 断管、stderr 断管及 pool.close 均通过；应用 before-quit 用模拟覆盖，未退出用户运行中的产品。原始汇总见 [方案 C 验证](voice-capture-option-c-validation.json)。全程不播放或保存音频，不能用静默节点状态替代实际混音音量、听写识别或麦克风指示灯验收。

用户验收：

- 默认关闭：正常听写，播放中的音乐音量无变化，无 flops-voice-capture 进程。
- 开启后连续录音至少三轮：录音时压低，停止后完全恢复，空闲无残余；接受每次约 1.5 秒额外启动开销，实际依设备而变。
- 停止后立即关闭开关：helper 立即退出；无需重启，下次录音走普通路径；重新开启后再次压低。
- 快速取消、录音中退出应用、切换蓝牙/默认设备后无残余压低，句首句尾与连续听写正常。

补充时间序列：四轮 stop 后持续约 3 秒采样均为双 VP false、engine stopped，进程输入活动为 0；取消、EOF、SIGTERM/SIGINT、stdout 断管、排空超时及非法命令通过。第一次背压与整组重跑的 EOF 被设备/格式变化抢先终止，仍成功撤销 VP，但不计作对应路径通过；背压单独重跑通过。35 项 CI 同款检查、universal helper 编译及 webpack production 构建通过（仅三条体积/性能警告）。

最新时序、释放修复和听感验收见 [启动/停止跳变调查](voice-capture-transition-validation.md)。

## Windows 主音量实现与实测（2026-11-07）

Windows 与 macOS 共用 `VolumeController` 和 `system-volume:start/stop` IPC，浏览器仍直接采集麦克风。Windows 使用随安装包分发的独立 C++ COM helper，直接调用 `IMMDeviceEnumerator` / `IAudioEndpointVolume`，而非系统通信衰减。helper 使用 `/MT` 静态运行库，构建机需要 Visual Studio C++ 工具和 Windows SDK，用户不需要安装额外依赖。相比 N-API，独立进程隔离原生崩溃，且无需 Electron ABI 适配；不引入第三方音量 npm 包。开发启动与 beforePack 自动编译，安装时放在 `resources/system-volume/system-volume.exe`。

设备使用 `IMMDevice::GetId` 返回的 endpoint ID；以 UTF-16 hex 传输，防止本地编码和分隔符歧义。读取 master Float32 scalar，用 9 位有效数字传输，再 `Math.fround` 精确还原。设置前持久化恢复日志，硬件回读使用 `1e-6` 容差，日志保存实际接受值。Windows 跳过目录 fsync（该操作不受 Windows 文件句柄支持），保留临时文件内容 fsync 和同目录原子 rename。此保证针对进程崩溃/强杀，不承诺断电时的目录元数据持久性。

原控制器继续处理低音量（≤0.08）、静音、手动调整、设备切换及拔出后重新插入。不存在的旧 endpoint 保留恢复条目，不向新 endpoint 写旧值；恢复未完成时保守跳过新一轮压低。关闭设置、录音失败、取消、渲染进程退出和正常退出均走 stop。API 不可用时录音继续。采样接口只枚举 active render endpoints；拔出设备恢复等待其重新出现。Windows 当前只构建发布 x64，其他架构明确拒绝构建。

实测原始数据见 `windows-system-volume-validation.json`。使用真实 WinMM 循环播放、Chromium getUserMedia 与 WASAPI loopback 连续五轮，主音量均为 `0.4000000059604645 → 0.10000000894069672 → 0.4000000059604645`。录音中模拟系统手动设置 0.33，停止后保留 `0.33000001311302185`；强杀独立 Electron 测试进程后，重启读取落盘日志恢复为 `0.4000000059604645`。测试结束恢复 master=0、mute=1，所有本次启动的播放和测试子进程结束，保留原开发实例。

**电平验收限制：** 五轮 loopback RMS 约 0.08483644，录音中没有可测的下降。额外校准将主音量设为 0.4、0.1、0，loopback RMS 始终相同，说明本设备 loopback 采样不能观测硬件主音量增益。物理麦克风测试音信噪比不足且不稳定，同样不能提供可接受的声学证据。不能将五轮 scalar 验证表述为“实测约 -12 dB 通过”；实际声学衰减仍需可测的物理回路。Windows scalar 是 audio-tapered，25% scalar 本来也不保证严格 -12 dB。未额外修改播放器 session 音量，以保持指定的 master scalar 契约。

相关自动测试覆盖恢复日志、不同设备 UID、Float32 回读偏差、Windows 录音调用、helper 缺失与安装包资源。macOS 原生代码未修改；macOS 构建和回归由原 CI 继续检查。实际蓝牙/耳机插拔未做硬件操作，使用控制器设备切换测试覆盖。

### Windows 10% 调整（用户试听反馈后）

Windows 目标从原值 25% 改为原值 10%，使用 `WINDOWS_ATTENUATION_RATIO` 具名常量；macOS 仍为 25%。保留原值 ≤0.08 和静音不调整的规则，不加目标下限，避免改变 10% 比例和削弱压低力度；原值刚超过阈值时目标可接近 0.008，这是本次选择的行为。不新增设置项，仅同步现有描述的 Windows 百分比。

真实循环播放 + Chromium 录音连续三轮均回读 `0.4000000059604645 → 0.040000006556510925 → 0.4000000059604645`。手动改到 0.33 后停止保持 `0.33000001311302185`；强杀测试进程并重启后恢复 `0.4000000059604645`。本次测试前后系统音量均为 `0.27000001072883606`，mute=0，全部测试子进程已结束。原始数据见 `windows-system-volume-10-validation.json`。不重复 loopback 声学测量，最终听感由用户验收。

### Windows 5% 调整（用户再次试听反馈后）

将 `WINDOWS_ATTENUATION_RATIO` 从 0.10 调整为 0.05，macOS 仍为 0.25。继续跳过原值 ≤0.08 和静音，不加目标下限，以保持用户要求的压低力度。原值 0.4 时目标 scalar 为 0.02（系统满量程的 2%）；原值最高为 1 时目标也只有 0.05，原值刚超过跳过阈值时目标约 0.004。这是 scalar 数值量级，不代表线性响度或固定 dB。继续下调将接近静音；由于调整整个输出端点，Flops 自己的提示音同样受影响。常量旁已说明此含义，便于后续调整。

真实循环播放 + Chromium 录音连续三轮均回读 `0.4000000059604645 → 0.019999995827674866 → 0.4000000059604645`。录音中手动设置 0.33 后停止保留 `0.33000001311302185`；强杀测试进程后重启恢复 `0.4000000059604645`。测试结束恢复原音量 `0.27000001072883606`、mute=0，测试子进程全部结束。证据见 `windows-system-volume-5-validation.json`；不重复 loopback 测量，实际听感继续由用户验收。
