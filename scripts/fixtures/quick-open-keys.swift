// Test-only OS event injection. Never shipped with the application.
import Cocoa
let source = CGEventSource(stateID: .hidSystemState)
let mode = CommandLine.arguments.dropFirst().first ?? "press"
var flags: CGEventFlags = []
func key(_ code: CGKeyCode, _ down: Bool, _ repeatKey: Bool = false) {
    if code == 58 { if down { flags.insert(.maskAlternate) } else { flags.remove(.maskAlternate) } }
    if code == 56 { if down { flags.insert(.maskShift) } else { flags.remove(.maskShift) } }
    let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)!
    event.flags = flags
    event.setIntegerValueField(.keyboardEventAutorepeat, value: repeatKey ? 1 : 0)
    event.post(tap: .cghidEventTap)
}
if !AXIsProcessTrusted() { print("Accessibility permission unavailable"); exit(2) }
// Activate only the explicitly supplied isolated test PID, immediately before
// injection. Launching a helper/tool can otherwise change the macOS front app.
if CommandLine.arguments.count > 2, let pid = Int32(CommandLine.arguments[2]), pid > 0 {
    NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
    Thread.sleep(forTimeInterval: 0.15)
}
key(58, true); key(56, true); Thread.sleep(forTimeInterval: 0.02)
key(49, true); Thread.sleep(forTimeInterval: 0.04)
if mode == "repeat" || mode == "held" {
    Thread.sleep(forTimeInterval: 0.6)
    for _ in 0..<12 { key(49, true, true); Thread.sleep(forTimeInterval: 0.045) }
}
key(49, false)
if mode == "held" || mode == "rapid" {
    Thread.sleep(forTimeInterval: mode == "held" ? 0.25 : 0.025)
    key(49, true); Thread.sleep(forTimeInterval: 0.04); key(49, false)
}
Thread.sleep(forTimeInterval: 0.02); key(56, false); key(58, false)
