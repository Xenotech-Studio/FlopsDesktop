import Foundation
import AVFoundation
import AudioToolbox
import CoreAudio

func emit(_ fields: [String: Any]) {
    print(String(data: try! JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]), encoding: .utf8)!)
    fflush(stdout)
}
guard #available(macOS 14.0, *), AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { exit(2) }
let engine = AVAudioEngine()
let input = engine.inputNode
var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
var device: AudioDeviceID = 0
var size = UInt32(MemoryLayout<AudioDeviceID>.size)
guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr else { exit(3) }
func state(_ stage: String, _ cycle: Int) {
    let config = input.voiceProcessingOtherAudioDuckingConfiguration
    var running: UInt32 = 99
    var size = UInt32(MemoryLayout<UInt32>.size)
    let unitStatus = AudioUnitGetProperty(input.audioUnit!, kAudioOutputUnitProperty_IsRunning, kAudioUnitScope_Global, 0, &running, &size)
    var deviceRunning: UInt32 = 99
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let deviceStatus = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &deviceRunning)
    emit(["stage": stage, "cycle": cycle, "ms": ProcessInfo.processInfo.systemUptime * 1000,
        "level": Int(config.duckingLevel.rawValue), "advanced": config.enableAdvancedDucking.boolValue,
        "inputVP": input.isVoiceProcessingEnabled, "outputVP": engine.outputNode.isVoiceProcessingEnabled,
        "running": engine.isRunning, "inputUnitRunning": running, "unitStatus": unitStatus,
        "deviceRunning": deviceRunning, "deviceStatus": deviceStatus])
}
for cycle in 0..<4 {
    let start = ProcessInfo.processInfo.systemUptime
    if !input.isVoiceProcessingEnabled { try input.setVoiceProcessingEnabled(true) }
    let enabled = ProcessInfo.processInfo.systemUptime
    input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .max)
    input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { _, _ in }
    engine.prepare()
    try engine.start()
    let ready = ProcessInfo.processInfo.systemUptime
    Thread.sleep(forTimeInterval: 0.15)
    state("before-min", cycle)
    let stop = ProcessInfo.processInfo.systemUptime
    input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
    state("after-min", cycle)
    input.removeTap(onBus: 0)
    state("tap-removed", cycle)
    engine.stop()
    state("stopped", cycle)
    emit(["stage": "timing", "cycle": cycle, "startMs": (ready-start)*1000,
        "vpMs": (enabled-start)*1000, "remainingStartMs": (ready-enabled)*1000,
        "stopMs": (ProcessInfo.processInfo.systemUptime-stop)*1000])
    for _ in 0..<150 { Thread.sleep(forTimeInterval: 0.02); state("idle", cycle) }
}
