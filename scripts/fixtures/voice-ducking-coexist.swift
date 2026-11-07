import Foundation
import AVFoundation
import CoreAudio

func emit(_ fields: [String: Any]) {
    print(String(data: try! JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]), encoding: .utf8)!)
    fflush(stdout)
}
func deviceState() -> [String: Any] {
    var device: AudioDeviceID = 0
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
    var running: UInt32 = 99
    address.mSelector = kAudioDevicePropertyDeviceIsRunningSomewhere
    let runningStatus = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &running)
    address.mSelector = kAudioDevicePropertyStreamConfiguration
    address.mScope = kAudioDevicePropertyScopeInput
    var bytes: UInt32 = 0
    let formatStatus = AudioObjectGetPropertyDataSize(device, &address, 0, nil, &bytes)
    var channels: UInt32 = 0
    if formatStatus == noErr {
        let memory = UnsafeMutableRawPointer.allocate(byteCount: Int(bytes), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { memory.deallocate() }
        if AudioObjectGetPropertyData(device, &address, 0, nil, &bytes, memory) == noErr {
            for buffer in UnsafeMutableAudioBufferListPointer(memory.assumingMemoryBound(to: AudioBufferList.self)) { channels += buffer.mNumberChannels }
        }
    }
    return ["device": device, "deviceStatus": status, "running": running, "runningStatus": runningStatus, "channels": channels]
}
guard #available(macOS 14.0, *), AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { exit(2) }
var engine: AVAudioEngine?
emit(["stage": "boot", "device": deviceState()])
while let command = readLine() {
    do {
        if command == "start" {
            let start = ProcessInfo.processInfo.systemUptime
            let e = AVAudioEngine()
            engine = e
            let input = e.inputNode
            emit(["stage": "enabling", "device": deviceState()])
            try input.setVoiceProcessingEnabled(true)
            let enabled = ProcessInfo.processInfo.systemUptime
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .max)
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { _, _ in }
            e.prepare()
            try e.start()
            emit(["stage": "ready", "vpMs": (enabled-start)*1000, "startMs": (ProcessInfo.processInfo.systemUptime-start)*1000, "level": Int(input.voiceProcessingOtherAudioDuckingConfiguration.duckingLevel.rawValue), "device": deviceState()])
        } else if command == "stop" {
            let start = ProcessInfo.processInfo.systemUptime
            if let e = engine {
                e.inputNode.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
                e.inputNode.removeTap(onBus: 0)
                e.stop()
                try e.inputNode.setVoiceProcessingEnabled(false)
                emit(["stage": "stopped", "stopMs": (ProcessInfo.processInfo.systemUptime-start)*1000, "inputVP": e.inputNode.isVoiceProcessingEnabled, "outputVP": e.outputNode.isVoiceProcessingEnabled, "engineRunning": e.isRunning, "device": deviceState()])
            }
            engine = nil
        } else if command == "state" { emit(["stage": "state", "device": deviceState()])
        } else if command == "quit" { break }
    } catch { emit(["stage": "error", "error": String(describing: error)]); exit(1) }
}
