# macOS 录音期间压低其它应用音频

默认开启；设置 → 语音输入可关闭，下次录音生效。macOS 14 及以上、默认麦克风使用独立 Swift helper，配置 AVAudioEngine 的 voice processing：`enableAdvancedDucking = false`、`duckingLevel = .max`。不播放任何测试音或远端音频。强度由系统决定，不承诺特定 dB 数值。

## 生命周期与降级

- 主进程先申请麦克风权限，再创建每次会话独立的 helper；仅录音期间启动引擎。
- 输入格式在启用 voice processing 后获取，使用 processed microphone 的第一个通道，经 AVAudioConverter 转为 16 kHz 单声道 Int16 PCM。管道头包含会话、长度、递增序号；主进程验证后交给 renderer 的 `_pushPcm`，沿用 WebSocket/VAD。
- 停止首先停止引擎、移除 tap、关闭 voice processing；然后排空转换器和 PCM 队列。helper 等待 renderer 对全部尾段的 ACK 后结束，renderer 才发送识别 `finish`。恢复不等待服务端识别结果。
- 启动中停止、取消、页面导航/销毁、renderer 崩溃、stdin EOF、父进程退出、信号、管道错误均释放资源。应用退出等待子进程关闭；不响应时主进程 2.5 秒后强杀。helper 无 ACK 5 秒超时，停止排空上限 2 秒，启动主进程上限 10 秒。
- 权限拒绝、旧系统、helper 缺失、设备初始化失败：主进程确认子进程退出后才能回退 getUserMedia。IPC 错误导致无法确认释放时，终止录音，不叠加第二路采集。
- 非 macOS、关闭设置：保持 getUserMedia。显式选择的 Chromium 麦克风 ID 尚未映射原生 UID，使用普通录音并显示降级原因。
- 录音中设备/格式变化、队列溢出或 helper 崩溃会安全终止并提示重新开始；不在缺帧后悄悄继续。下次录音重新读取设备与格式。
- 设置页显示启动中、原生压低、普通录音、降级原因或中断；正常原生停止后回到待录音。

## 构建与签名

开发环境先运行 `npm run build:voice-capture`。脚本分别编译 arm64 / x86_64，再以 lipo 合并，并检查两个架构均存在。部署目标 macOS 12，功能在 macOS 14 以下主动回退。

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
