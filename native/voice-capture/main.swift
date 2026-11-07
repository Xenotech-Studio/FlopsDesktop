import Foundation
import AVFoundation
import AudioToolbox
import CoreAudio
import Darwin

// A persistent process retains no audio engine between sessions. stdout: [uint32 BE JSON length][JSON][bytes PCM].
// stdin: bounded newline JSON commands. Diagnostics never share stdout.
func diagnostic(_ message: String) {
    // Best effort only: a closed/full diagnostic pipe must never abort or block release.
    let bytes = Array((message + "\n").utf8)
    bytes.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
            let count = Darwin.write(STDERR_FILENO, raw.baseAddress!.advanced(by: offset), raw.count - offset)
            if count > 0 { offset += count }
            else if count < 0 && errno == EINTR { continue }
            else { break }
        }
    }
}
enum CaptureError: Error { case audio(String, OSStatus), protocolError(String) }
func check(_ status: OSStatus, _ operation: String) throws {
    if status != noErr { throw CaptureError.audio(operation, status) }
}

// A stopped engine can retain its old device. Detect default-route changes even
// if an idle engine did not post a configuration notification.
func defaultDevice(_ selector: AudioObjectPropertySelector) throws -> AudioDeviceID {
    var address = AudioObjectPropertyAddress(mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var device = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject),
        &address, 0, nil, &size, &device), "default-device")
    return device
}

final class Capture {
    let probing = ProcessInfo.processInfo.environment["FLOPS_VOICE_PROBE"] == "1"
    var probeUntil: TimeInterval = 0
    var nextProbe: TimeInterval = 0
    func probe(_ stage: String) {
        guard probing else { return }
        var fields: [String: Any] = ["stage": stage, "ms": ProcessInfo.processInfo.systemUptime * 1000,
            "session": session, "enginePresent": engine != nil, "running": engine?.isRunning ?? false,
            "inputVP": engine?.inputNode.isVoiceProcessingEnabled ?? false,
            "outputVP": engine?.outputNode.isVoiceProcessingEnabled ?? false]
        lock.lock()
        fields["firstCallbackMs"] = firstCallbackMs
        fields["lastCallbackMs"] = lastCallbackMs
        fields["callbackCount"] = callbackCount
        fields["stableSinceMs"] = stableSinceMs
        lock.unlock()
        if let engine = engine {
            let format = engine.inputNode.outputFormat(forBus: 0)
            fields["channels"] = format.channelCount
            fields["sampleRate"] = format.sampleRate
            let hardware = engine.inputNode.inputFormat(forBus: 0)
            fields["deviceChannels"] = hardware.channelCount
            fields["deviceSampleRate"] = hardware.sampleRate
        }
        if let unit = engine?.inputNode.audioUnit {
            var running: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            let status = AudioUnitGetProperty(unit, kAudioOutputUnitProperty_IsRunning,
                kAudioUnitScope_Global, 0, &running, &size)
            fields["inputUnitRunning"] = status == noErr ? Int(running) : -1
        }
        if #available(macOS 14.2, *) {
            var pid = getpid()
            var process = AudioObjectID(kAudioObjectUnknown)
            var size = UInt32(MemoryLayout<AudioObjectID>.size)
            var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
                mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            let translated = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                UInt32(MemoryLayout<pid_t>.size), &pid, &size, &process)
            if translated == noErr && process != kAudioObjectUnknown {
                var running: UInt32 = 1
                address.mSelector = kAudioProcessPropertyIsRunningInput
                size = UInt32(MemoryLayout<UInt32>.size)
                let status = AudioObjectGetPropertyData(process, &address, 0, nil, &size, &running)
                fields["processInputRunning"] = status == noErr ? Int(running) : -1
            }
        }
        if let device = inputDevice {
            var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
                mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var running: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &running)
            fields["deviceRunning"] = status == noErr ? Int(running) : -1
        }
        if #available(macOS 14.0, *), let input = engine?.inputNode, input.isVoiceProcessingEnabled {
            let config = input.voiceProcessingOtherAudioDuckingConfiguration
            fields["advancedDucking"] = config.enableAdvancedDucking.boolValue
            fields["duckingLevel"] = Int(config.duckingLevel.rawValue)
        }
        let data = try! JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])
        diagnostic("capture-probe " + String(data: data, encoding: .utf8)!)
    }

    var session: String
    let persistent: Bool
    var engine: AVAudioEngine?
    var inputDevice: AudioDeviceID?
    var outputDevice: AudioDeviceID?
    var converter: AVAudioConverter?
    var observer: NSObjectProtocol?
    var tapped = false
    var formatChanged: Int32 = 0
    let lock = NSLock()
    var ring: [Data] = []
    var overflow = false
    var firstCallbackMs: Double = 0
    var firstPCMReported = false
    var readySent = false
    var stableSinceMs: Double = 0
    var lastCallbackMs: Double = 0
    var callbackCount = 0
    var active = false
    var stopping = false
    var output = Data()
    var outputOffset = 0
    var commands = Data()
    var sequence = 0
    var acknowledged = 0
    var deadline = Date().addingTimeInterval(10)
    var stopDeadline: Date?
    var ended = false
    let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

    init(session: String, persistent: Bool) { self.session = session; self.persistent = persistent }

    func frame(_ fields: [String: Any], pcm: Data = Data()) {
        var header = fields
        header["session"] = session
        header["bytes"] = pcm.count
        let json = try! JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
        var length = UInt32(json.count).bigEndian
        output.append(Data(bytes: &length, count: 4))
        output.append(json)
        output.append(pcm)
    }

    func start() throws {
        guard !active && !stopping else { throw CaptureError.protocolError("already-started") }
        firstCallbackMs = 0; firstPCMReported = false; readySent = false
        stableSinceMs = 0; lastCallbackMs = 0; callbackCount = 0
        probeUntil = 0; nextProbe = 0
        probe("start-command")
        if formatChanged != 0 { throw CaptureError.protocolError("input-device-or-format-changed") }
        guard #available(macOS 14.0, *) else { throw CaptureError.protocolError("unsupported-os") }
        let permission = AVCaptureDevice.authorizationStatus(for: .audio)
        diagnostic("capture-permission status=\(permission.rawValue) authorized=\(permission == .authorized) pid=\(getpid()) parent=\(getppid())")
        guard permission == .authorized else {
            throw CaptureError.protocolError("microphone-permission-required")
        }
        let currentInput = try defaultDevice(kAudioHardwarePropertyDefaultInputDevice)
        let currentOutput = try defaultDevice(kAudioHardwarePropertyDefaultOutputDevice)
        if engine != nil && (inputDevice != currentInput || outputDevice != currentOutput) {
            throw CaptureError.protocolError("input-device-or-format-changed")
        }
        inputDevice = currentInput; outputDevice = currentOutput
        probe("before-engine")
        let engine = self.engine ?? AVAudioEngine()
        self.engine = engine
        probe("engine-created")
        let input = engine.inputNode
        probe("before-vp-enable")
        if !input.isVoiceProcessingEnabled { try input.setVoiceProcessingEnabled(true) }
        probe("vp-enable-returned")
        input.voiceProcessingOtherAudioDuckingConfiguration =
            AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .mid)
        probe("vp-enabled")
        let format = input.outputFormat(forBus: 0)
        probe("format-read")
        guard format.sampleRate > 0, format.channelCount > 0,
              let converter = AVAudioConverter(from: format, to: target) else {
            throw CaptureError.protocolError("invalid-input-format")
        }
        // Voice processing can expose additional reference channels. Use the
        // processed microphone channel, never mix the reference into dictation.
        converter.channelMap = [0]
        self.converter = converter
        probe("converter-created")
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            guard buffer.format == format else {
                OSAtomicOr32Barrier(1, &self.formatChanged); return
            }
            guard buffer.frameLength > 0 else { return }
            // Consumer only removes one Data reference under this lock; JSON
            // encoding and pipe I/O happen outside it. Do not drop a callback
            // merely because the consumer was briefly scheduled concurrently.
            self.lock.lock()
            defer { self.lock.unlock() }
            let now = ProcessInfo.processInfo.systemUptime * 1000
            if self.firstCallbackMs == 0 { self.firstCallbackMs = now }
            if self.lastCallbackMs == 0 || now - self.lastCallbackMs > 150 { self.stableSinceMs = now }
            self.lastCallbackMs = now
            self.callbackCount += 1
            var supplied = false
            self.convert { _, status in
                if supplied { status.pointee = .noDataNow; return nil }
                supplied = true
                status.pointee = .haveData
                return buffer
            }
        }
        tapped = true
        probe("tap-installed")
        probe("before-prepare")
        engine.prepare()
        probe("prepared")
        probe("before-start")
        try engine.start()
        probe("engine-started")
        if let observer = observer { NotificationCenter.default.removeObserver(observer) }
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange,
            object: engine, queue: nil) { [weak self] _ in
                guard let self = self else { return }
                OSAtomicOr32Barrier(1, &self.formatChanged)
            }
        active = true
        deadline = Date().addingTimeInterval(5)
        diagnostic("capture-start session=\(session) waiting-for-pcm ducking=mid advanced=false")
    }

    // Called only under lock, or after the engine/tap have stopped.
    func convert(_ input: @escaping AVAudioConverterInputBlock) {
        guard let converter = converter else { return }
        while true {
            let buffer = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: 4096)!
            var error: NSError?
            let status = converter.convert(to: buffer, error: &error, withInputFrom: input)
            if error != nil || status == .error { overflow = true; return }
            if buffer.frameLength > 0 {
                if ring.count >= 32 { overflow = true; return }
                ring.append(Data(bytes: buffer.int16ChannelData![0], count: Int(buffer.frameLength) * 2))
            }
            if status != .haveData { return }
        }
    }

    // Dropping the entire graph releases VP without constructing replacement
    // non-VP I/O units. No engine or audio node may be retained by idle helpers.
    func idleEvidence() throws -> [String: Any] {
        guard engine == nil, !tapped else {
            throw CaptureError.protocolError("unsafe-idle-audio-state")
        }
        return ["voiceProcessingEnabled": false, "outputVoiceProcessingEnabled": false,
            "engineStopped": true, "engineDisposed": true]
    }

    func release() {
        probe("release-begin")
        if let observer = observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        if engine?.isRunning == true { engine?.stop() }
        probe("engine-stopped")
        if tapped { engine?.inputNode.removeTap(onBus: 0); tapped = false }
        probe("tap-removed")
        // Do not call setVoiceProcessingEnabled(false): that rebuilds ordinary
        // I/O units only to keep them unused until the next recording.
        engine = nil
        probe("engine-disposed")
        do {
            _ = try idleEvidence()
            diagnostic("capture-ducking-revoked session=\(session) engine=disposed input=false output=false")
        } catch {
            diagnostic("capture-release-failed \(error)")
            exit(1)
        }
        lock.lock()
        if active { convert { _, status in status.pointee = .endOfStream; return nil } }
        converter = nil
        lock.unlock()
        active = false
        probe("release-end")
        if probing { probeUntil = ProcessInfo.processInfo.systemUptime + 3; nextProbe = 0 }
    }

    func stop() {
        guard !stopping else { return }
        stopping = true
        release() // Revoke ducking now, before waiting for tail ACKs.
        stopDeadline = Date().addingTimeInterval(2)
        diagnostic("capture-released session=\(session)")
    }

    func command(_ message: [String: Any]) throws {
        if persistent && !active && !stopping && message["type"] as? String == "start" {
            guard let next = message["session"] as? String, UUID(uuidString: next) != nil else {
                throw CaptureError.protocolError("invalid-session")
            }
            session = next
        }
        guard message["session"] as? String == session else { throw CaptureError.protocolError("session-mismatch") }
        switch message["type"] as? String {
        case "start": try start()
        case "stop": stop()
        case "cancel": release(); exit(0)
        case "ack":
            guard let seq = message["sequence"] as? Int, seq >= acknowledged, seq <= sequence else {
                throw CaptureError.protocolError("invalid-ack")
            }
            acknowledged = seq
            deadline = Date().addingTimeInterval(5)
        default: throw CaptureError.protocolError("unknown-command")
        }
    }

    func tick() throws {
        let now = ProcessInfo.processInfo.systemUptime
        if probing && now >= nextProbe {
            if active { probe("capture-sample"); nextProbe = now + 0.1 }
            else if now < probeUntil { probe("idle-sample"); nextProbe = now + 0.02 }
        }
        var bytes = [UInt8](repeating: 0, count: 4096)
        let count = read(STDIN_FILENO, &bytes, bytes.count)
        if count == 0 { diagnostic("capture-stdin-eof"); release(); exit(0) }
        if count > 0 {
            commands.append(contentsOf: bytes.prefix(count))
            guard commands.count <= 8192 else { throw CaptureError.protocolError("command-too-large") }
            while let newline = commands.firstIndex(of: 10) {
                let line = commands.prefix(upTo: newline)
                let object = try JSONSerialization.jsonObject(with: line)
                commands.removeSubrange(...newline)
                guard let message = object as? [String: Any] else { throw CaptureError.protocolError("bad-command") }
                try command(message)
            }
        } else if errno != EAGAIN && errno != EINTR { release(); exit(1) }
        guard getppid() != 1 else { release(); exit(0) }
        var nextPcm: Data?
        lock.lock()
        let callbackMs = firstCallbackMs
        let stablePCM = callbackCount >= 3 && lastCallbackMs - stableSinceMs >= 200
            && ProcessInfo.processInfo.systemUptime * 1000 - lastCallbackMs <= 150
        let callbacks = callbackCount
        let failed = overflow
        if (readySent || stablePCM || stopping) && output.isEmpty && sequence - acknowledged < 8 && !ring.isEmpty {
            nextPcm = ring.removeFirst()
        }
        let drained = ring.isEmpty
        lock.unlock()
        if active && formatChanged != 0 { throw CaptureError.protocolError("input-device-or-format-changed") }
        if failed { throw CaptureError.protocolError("capture-conversion-or-backpressure-error") }
        if callbackMs > 0 && !firstPCMReported {
            firstPCMReported = true
            diagnostic("capture-first-callback ms=\(callbackMs) callbacks=\(callbacks)")
            probe("first-pcm")
        }
        if let pcm = nextPcm {
            if !readySent {
                readySent = true
                frame(["type": "ready", "version": 1, "sampleRate": 16000, "channels": 1,
                    "encoding": "s16le", "ducking": true, "advancedDucking": false])
                probe("ready")
            }
            sequence += 1
            frame(["type": "pcm", "sequence": sequence], pcm: pcm)
        }
        if stopping && drained && acknowledged == sequence && output.isEmpty && !ended {
            var evidence = try idleEvidence()
            evidence["type"] = "ended"
            evidence["sequence"] = sequence
            frame(evidence)
            ended = true
        }
        if !output.isEmpty {
            let written = output.withUnsafeBytes { raw in
                write(STDOUT_FILENO, raw.baseAddress!.advanced(by: outputOffset), output.count - outputOffset)
            }
            if written > 0 { outputOffset += written }
            else if written < 0 && errno != EAGAIN && errno != EINTR { release(); exit(1) }
            if outputOffset == output.count { output.removeAll(keepingCapacity: true); outputOffset = 0 }
        }
        if ended && output.isEmpty {
            if !persistent { exit(0) }
            // No engine, PCM or converter crosses a session boundary.
            stopping = false; ended = false; stopDeadline = nil
            sequence = 0; acknowledged = 0; overflow = false
            deadline = Date().addingTimeInterval(60)
        }
        if let until = stopDeadline, Date() > until {
            diagnostic("capture-stop-drain-timeout"); release(); exit(1)
        }
        if !stopping && Date() > deadline { throw CaptureError.protocolError("parent-ack-timeout") }
    }
}

// Configure diagnostics before even usage/launch logging.
signal(SIGPIPE, SIG_IGN)
_ = fcntl(STDERR_FILENO, F_SETFL, O_NONBLOCK)
guard (CommandLine.arguments.count == 2 || (CommandLine.arguments.count == 3 && CommandLine.arguments[2] == "--persistent")), UUID(uuidString: CommandLine.arguments[1]) != nil else {
    diagnostic("usage: flops-voice-capture <uuid>; send newline JSON start/ack/stop commands on stdin")
    exit(64)
}
diagnostic("capture-launched waiting-for-start")
signal(SIGPIPE, SIG_IGN)
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
_ = fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK)
_ = fcntl(STDOUT_FILENO, F_SETFL, O_NONBLOCK)
let capture = Capture(session: CommandLine.arguments[1], persistent: CommandLine.arguments.count == 3)
let signals = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { capture.release(); exit(0) }
    source.resume()
    return source
}
let timer = DispatchSource.makeTimerSource(queue: .main)
var fastPolling = false
func service() {
    do { try capture.tick() }
    catch { capture.release(); diagnostic("capture-error \(error)"); exit(1) }
    let needsFastPolling = capture.active || capture.stopping || (capture.probing && ProcessInfo.processInfo.systemUptime < capture.probeUntil)
    if needsFastPolling != fastPolling {
        fastPolling = needsFastPolling
        timer.schedule(deadline: .now(), repeating: needsFastPolling ? .milliseconds(5) : .seconds(1))
    }
}
// Commands wake an idle helper immediately without polling it 200 times/second.
let inputSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
inputSource.setEventHandler(handler: service)
inputSource.resume()
timer.schedule(deadline: .now(), repeating: .seconds(1))
timer.setEventHandler(handler: service)
timer.resume()
dispatchMain()
