import Darwin
import Foundation

// ============================================================================
// Pure-Foundation Bounded NDJSON v1 Protocol Engine for Direct-UI Sandbox Target
// - Strictly additive side-by-side test target; leaves existing single/dual
//   checkbox acceptance targets and gates 100% untouched.
// - ZERO AppKit, ZERO GUI, ZERO AX, ZERO desktop permissions, ZERO network.
// - Fixed slots ONLY ("A" or "B"), fixed staggered screen frames, fixed
//   scenarioId "direct_ui_sandbox_multi_control_dual_window".
// - Read-only state observation channel over child stdin/stdout ONLY:
//   * Inbound commands: target:read-state, target:shutdown.
//   * ZERO arbitrary click/type/action commands over the pipe.
//   * Password field plaintext is NEVER serialized, logged, or transmitted.
// - Non-blocking O_NONBLOCK stdout with absolute deadline + single-winner exit.
// ============================================================================

public let kSandboxProtocolVersion = 1
public let kSandboxMaxNdjsonLineBytes = 16384
public let kSandboxFixedScenarioId = "direct_ui_sandbox_multi_control_dual_window"
public let kSandboxClockSourceDarwin = "darwin_clock_uptime_raw_ns"
public let kSandboxSelftestDoubleEnvKey = "FLOPS_SANDBOX_SELFTEST_DOUBLE"
public let kSandboxTargetSlotEnvKey = "FLOPS_SANDBOX_TARGET_SLOT"

public let kSandboxStdoutNormalWriteTimeoutMs: UInt64 = 250
public let kSandboxStdoutByeWriteTimeoutMs: UInt64 = 150
public let kSandboxStdoutPollSliceMs: Int32 = 20

public let kSandboxTargetKindAppKitGui = "macos_appkit_gui"
public let kSandboxTargetKindHeadlessPipeTest = "headless_pipe_test"

public let kSandboxMinLifetimeMs = 5000
public let kSandboxMaxLifetimeMs = 300000

public func sandboxMonotonicNowNs() -> UInt64 {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
}

public enum DirectUiSandboxSlot: String, Sendable {
    case slotA = "A"
    case slotB = "B"

    public var windowTitle: String {
        switch self {
        case .slotA: return "FlopsDirectUiSandbox-A"
        case .slotB: return "FlopsDirectUiSandbox-B"
        }
    }

    public var windowIdentifier: String {
        switch self {
        case .slotA: return "flops.sandbox.win.A"
        case .slotB: return "flops.sandbox.win.B"
        }
    }

    public var buttonIdentifier: String { "flops.sandbox.btn.\(rawValue)" }
    public var buttonTitle: String { "SandboxPushButton\(rawValue)" }

    public var checkboxIdentifier: String { "flops.sandbox.cb.\(rawValue)" }
    public var checkboxTitle: String { "SandboxCheckbox\(rawValue)" }

    public var textFieldIdentifier: String { "flops.sandbox.text.\(rawValue)" }
    public var textFieldTitle: String { "SandboxTextField\(rawValue)" }
    public var initialTextValue: String { "sandbox-initial-\(rawValue)" }

    public var secureFieldIdentifier: String { "flops.sandbox.secret.\(rawValue)" }
    public var secureFieldTitle: String { "SandboxPasswordField\(rawValue)" }
    // Purely synthetic sentinel — NEVER user data, NEVER logged or returned in NDJSON.
    public var initialSyntheticSecretSentinel: String { "FLOPS_SYNTHETIC_SECRET_SENTINEL_\(rawValue)" }

    // Fixed non-overlapping staggered window frames (clear of menu bar, Dock, and bottom-left HUD)
    public var originX: Int {
        switch self {
        case .slotA: return 40
        case .slotB: return 500
        }
    }

    public var originY: Int { return 80 }
    public var width: Int { return 420 }
    public var height: Int { return 260 }
}

public struct DirectUiSandboxProfile: Sendable {
    public let slot: DirectUiSandboxSlot
    public let targetKind: String
    public let windowNumber: Int

    public init(slot: DirectUiSandboxSlot, targetKind: String, windowNumber: Int) {
        self.slot = slot
        self.targetKind = targetKind
        self.windowNumber = windowNumber
    }
}

public struct DirectUiSandboxSessionConfig: Sendable {
    public let slot: DirectUiSandboxSlot
    public let sessionId: String
    public let nonce: String
    public let handshakeToken: String
    public let scenarioId: String
    public let userDataDir: String
    public let maxLifetimeMs: Int
    public let pid: Int32
    public let selftestDoubleRaw: String?

    public var selftestDoubleFlagSet: Bool {
        return selftestDoubleRaw == "1"
    }

    private static func isStrict32Hex(_ s: String) -> Bool {
        let utf8 = s.utf8
        guard utf8.count == 32 else { return false }
        for b in utf8 {
            let isDigit = (b >= 0x30 && b <= 0x39)
            let isLowerHex = (b >= 0x61 && b <= 0x66)
            let isUpperHex = (b >= 0x41 && b <= 0x46)
            if !isDigit && !isLowerHex && !isUpperHex { return false }
        }
        return true
    }

    private static func isStrictAsciiDigits(_ s: String) -> Bool {
        let utf8 = s.utf8
        guard !utf8.isEmpty && utf8.count <= 9 else { return false }
        for b in utf8 {
            if b < 0x30 || b > 0x39 { return false }
        }
        return true
    }

    private static func isValidIsolatedUserDataDir(_ dir: String) -> Bool {
        guard !dir.isEmpty && dir.count <= 1024 else { return false }
        guard dir.hasPrefix("/") else { return false }
        let components = dir.split(separator: "/")
        guard !components.isEmpty else { return false }
        for comp in components {
            if comp == ".." { return false }
        }
        let lower = dir.lowercased()
        if lower.contains("/application support/electron") ||
           lower.contains("/application support/flopsdesktop") ||
           lower.contains("/appdata/roaming/electron") ||
           lower.contains("/appdata/roaming/flopsdesktop") {
            return false
        }
        return true
    }

    public static func fromEnvironment(
        _ env: [String: String] = ProcessInfo.processInfo.environment,
        arguments: [String] = CommandLine.arguments
    ) -> DirectUiSandboxSessionConfig? {
        guard arguments.count == 1 else { return nil }
        guard env["FLOPS_DIRECT_UI_SANDBOX"] == "1" else { return nil }
        guard env["FLOPS_SANDBOX_PROTOCOL_VERSION"] == String(kSandboxProtocolVersion) else { return nil }
        guard let rawSlot = env[kSandboxTargetSlotEnvKey], let slot = DirectUiSandboxSlot(rawValue: rawSlot) else { return nil }
        guard let sessionId = env["FLOPS_SANDBOX_SESSION_ID"], isStrict32Hex(sessionId) else { return nil }
        guard let nonce = env["FLOPS_SANDBOX_NONCE"], isStrict32Hex(nonce) else { return nil }
        guard let handshakeToken = env["FLOPS_SANDBOX_HANDSHAKE"], isStrict32Hex(handshakeToken) else { return nil }
        guard let scenarioId = env["FLOPS_SANDBOX_SCENARIO_ID"], scenarioId == kSandboxFixedScenarioId else { return nil }
        guard env["FLOPS_SANDBOX_DISABLE_RESUME"] == "1" else { return nil }
        guard let userDataDir = env["FLOPS_SANDBOX_USER_DATA_DIR"], isValidIsolatedUserDataDir(userDataDir) else { return nil }
        guard let rawLifetimeStr = env["FLOPS_SANDBOX_MAX_LIFETIME_MS"],
              isStrictAsciiDigits(rawLifetimeStr),
              let lifetime = Int(rawLifetimeStr),
              lifetime >= kSandboxMinLifetimeMs && lifetime <= kSandboxMaxLifetimeMs else {
            return nil
        }
        return DirectUiSandboxSessionConfig(
            slot: slot,
            sessionId: sessionId,
            nonce: nonce,
            handshakeToken: handshakeToken,
            scenarioId: scenarioId,
            userDataDir: userDataDir,
            maxLifetimeMs: lifetime,
            pid: getpid(),
            selftestDoubleRaw: env[kSandboxSelftestDoubleEnvKey]
        )
    }
}

public struct DirectUiSandboxSnapshot: Sendable {
    public let buttonPressCount: Int
    public let checkboxChecked: Bool
    public let checkboxDisabled: Bool
    public let checkboxActionCount: Int
    public let textValue: String
    public let textValueChangeCount: Int
    public let secureFieldPresent: Bool
    public let secureFieldUnmodified: Bool
    public let secureFieldChangeCount: Int
    public let secureFieldLength: Int
    public let nonControlInputCount: Int
    public let lastNonControlInputKind: String
    public let selfBecameFrontmost: Bool
    public let selfBecameActive: Bool
    public let anyWindowBecameKeyOrMain: Bool
    public let clockSource: String

    public init(
        buttonPressCount: Int,
        checkboxChecked: Bool,
        checkboxDisabled: Bool,
        checkboxActionCount: Int,
        textValue: String,
        textValueChangeCount: Int,
        secureFieldPresent: Bool,
        secureFieldUnmodified: Bool,
        secureFieldChangeCount: Int,
        secureFieldLength: Int,
        nonControlInputCount: Int = 0,
        lastNonControlInputKind: String = "none",
        selfBecameFrontmost: Bool = false,
        selfBecameActive: Bool = false,
        anyWindowBecameKeyOrMain: Bool = false,
        clockSource: String = kSandboxClockSourceDarwin
    ) {
        self.buttonPressCount = buttonPressCount
        self.checkboxChecked = checkboxChecked
        self.checkboxDisabled = checkboxDisabled
        self.checkboxActionCount = checkboxActionCount
        self.textValue = String(textValue.prefix(256))
        self.textValueChangeCount = textValueChangeCount
        self.secureFieldPresent = secureFieldPresent
        self.secureFieldUnmodified = secureFieldUnmodified
        self.secureFieldChangeCount = secureFieldChangeCount
        self.secureFieldLength = secureFieldLength
        self.nonControlInputCount = nonControlInputCount
        self.lastNonControlInputKind = lastNonControlInputKind
        self.selfBecameFrontmost = selfBecameFrontmost
        self.selfBecameActive = selfBecameActive
        self.anyWindowBecameKeyOrMain = anyWindowBecameKeyOrMain
        self.clockSource = clockSource
    }

    // Privacy invariant: NEVER serializes the secure password field plaintext!
    public func toDictionary() -> [String: Any] {
        return [
            "buttonPressCount": buttonPressCount,
            "checkboxChecked": checkboxChecked,
            "checkboxDisabled": checkboxDisabled,
            "checkboxActionCount": checkboxActionCount,
            "textValue": textValue,
            "textValueChangeCount": textValueChangeCount,
            "secureFieldPresent": secureFieldPresent,
            "secureFieldUnmodified": secureFieldUnmodified,
            "secureFieldChangeCount": secureFieldChangeCount,
            "secureFieldLength": secureFieldLength,
            "nonControlInputCount": nonControlInputCount,
            "lastNonControlInputKind": lastNonControlInputKind,
            "selfBecameFrontmost": selfBecameFrontmost,
            "selfBecameActive": selfBecameActive,
            "anyWindowBecameKeyOrMain": anyWindowBecameKeyOrMain,
            "clockSource": clockSource,
        ]
    }
}

public protocol DirectUiSandboxStateProvider: AnyObject, Sendable {
    func readSnapshot() -> DirectUiSandboxSnapshot
}

public enum SandboxInboundFrame: Sendable {
    case readState(reqId: String)
    case shutdown(reason: String)
}

public enum SandboxProtocolDecodeError: Error, Sendable {
    case lineTooLong
    case emptyLine
    case malformedJson
    case invalidFrame
    case versionMismatch
    case sessionMismatch
    case nonceMismatch
    case disallowedType(String)
    case invalidReqId
}

public func extractStrictSandboxJsonInt(_ raw: Any?) -> Int? {
    guard let raw = raw else { return nil }
    let cfObj = raw as AnyObject
    if CFGetTypeID(cfObj) == CFBooleanGetTypeID() {
        return nil
    }
    guard let num = raw as? NSNumber else { return nil }
    let d = num.doubleValue
    guard d.isFinite, floor(d) == d else { return nil }
    return num.intValue
}

public final class DirectUiSandboxNdjsonChannel: @unchecked Sendable {
    private let config: DirectUiSandboxSessionConfig
    private let sessionDeadlineNs: UInt64

    private let stateLock = NSLock()
    private let stdoutWriteLock = NSLock()

    private var shutdownRequested: Bool = false
    private var exitClaimed: Bool = false
    private var byeEmitted: Bool = false
    private var stdoutStreamCorrupted: Bool = false
    public let stdoutNonBlockingReady: Bool

    public static func configureNonBlockingFd(_ fd: Int32) -> Bool {
        let flags = fcntl(fd, F_GETFL, 0)
        guard flags >= 0 else { return false }
        if (flags & O_NONBLOCK) == 0 {
            guard fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { return false }
        }
        let verified = fcntl(fd, F_GETFL, 0)
        return verified >= 0 && ((verified & O_NONBLOCK) != 0)
    }

    public init(config: DirectUiSandboxSessionConfig) {
        self.config = config
        self.sessionDeadlineNs = sandboxMonotonicNowNs() &+ (UInt64(config.maxLifetimeMs) * 1_000_000)
        signal(SIGPIPE, SIG_IGN)
        self.stdoutNonBlockingReady = Self.configureNonBlockingFd(STDOUT_FILENO)
    }

    public func signalShutdownRequested() {
        stateLock.lock()
        shutdownRequested = true
        stateLock.unlock()
    }

    public func isShutdownRequested() -> Bool {
        stateLock.lock()
        let v = shutdownRequested
        stateLock.unlock()
        return v
    }

    @discardableResult
    public func claimSingleExitOwnership() -> Bool {
        stateLock.lock()
        shutdownRequested = true
        if exitClaimed {
            stateLock.unlock()
            return false
        }
        exitClaimed = true
        stateLock.unlock()
        return true
    }

    private func constantTimeEquals(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard !ab.isEmpty, ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }

    private func writeJsonObject(_ dict: [String: Any], timeoutMs: UInt64, isBye: Bool) -> Bool {
        guard stdoutNonBlockingReady else { return false }
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
              data.count + 1 <= kSandboxMaxNdjsonLineBytes else {
            return false
        }
        var payload = data
        payload.append(0x0A)

        let nowNs = sandboxMonotonicNowNs()
        let timeoutNs = timeoutMs * 1_000_000
        let effectiveDeadlineNs: UInt64
        if isBye {
            effectiveDeadlineNs = nowNs &+ timeoutNs
        } else {
            if isShutdownRequested() || nowNs >= sessionDeadlineNs { return false }
            effectiveDeadlineNs = min(nowNs &+ timeoutNs, sessionDeadlineNs)
        }

        stdoutWriteLock.lock()
        defer { stdoutWriteLock.unlock() }
        if stdoutStreamCorrupted { return false }

        return payload.withUnsafeBytes { rawBuf -> Bool in
            guard let basePtr = rawBuf.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                return false
            }
            var offset = 0
            let total = payload.count
            while offset < total {
                if !isBye && isShutdownRequested() {
                    if offset > 0 { stdoutStreamCorrupted = true }
                    return false
                }
                let written = Darwin.write(STDOUT_FILENO, basePtr.advanced(by: offset), total - offset)
                if written > 0 {
                    offset += written
                    continue
                }
                if written == 0 {
                    if offset > 0 { stdoutStreamCorrupted = true }
                    return false
                }
                let err = errno
                if err == EINTR { continue }
                if err == EAGAIN || err == EWOULDBLOCK {
                    let curNs = sandboxMonotonicNowNs()
                    if curNs >= effectiveDeadlineNs {
                        if offset > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    let remMs = (effectiveDeadlineNs - curNs) / 1_000_000
                    let sliceMs = Int32(min(UInt64(kSandboxStdoutPollSliceMs), max(UInt64(1), remMs)))
                    var pfd = pollfd(fd: STDOUT_FILENO, events: Int16(POLLOUT), revents: 0)
                    let pr = Darwin.poll(&pfd, 1, sliceMs)
                    if pr < 0 && errno != EINTR {
                        if offset > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    if pr > 0 && ((pfd.revents & Int16(POLLERR | POLLHUP | POLLNVAL)) != 0) {
                        if offset > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    continue
                }
                if offset > 0 { stdoutStreamCorrupted = true }
                return false
            }
            return true
        }
    }

    @discardableResult
    public func emitReady(profile: DirectUiSandboxProfile, initial: DirectUiSandboxSnapshot) -> Bool {
        let slot = profile.slot
        let frame: [String: Any] = [
            "protocolVersion": kSandboxProtocolVersion,
            "type": "target:ready",
            "targetKind": profile.targetKind,
            "slot": slot.rawValue,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "handshakeToken": config.handshakeToken,
            "scenarioId": config.scenarioId,
            "pid": Int(config.pid),
            "windowNumber": profile.windowNumber,
            "windowTitle": slot.windowTitle,
            "windowIdentifier": slot.windowIdentifier,
            "controls": [
                "button": ["identifier": slot.buttonIdentifier, "title": slot.buttonTitle, "role": "AXButton"],
                "checkbox": ["identifier": slot.checkboxIdentifier, "title": slot.checkboxTitle, "role": "AXCheckBox"],
                "textField": ["identifier": slot.textFieldIdentifier, "title": slot.textFieldTitle, "role": "AXTextField"],
                "secureField": ["identifier": slot.secureFieldIdentifier, "title": slot.secureFieldTitle, "role": "AXSecureTextField"],
            ],
            "state": initial.toDictionary(),
        ]
        return writeJsonObject(frame, timeoutMs: kSandboxStdoutNormalWriteTimeoutMs, isBye: false)
    }

    @discardableResult
    public func emitState(reqId: String, snapshot: DirectUiSandboxSnapshot) -> Bool {
        let frame: [String: Any] = [
            "protocolVersion": kSandboxProtocolVersion,
            "type": "target:state",
            "slot": config.slot.rawValue,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "reqId": reqId,
            "pid": Int(config.pid),
            "state": snapshot.toDictionary(),
        ]
        return writeJsonObject(frame, timeoutMs: kSandboxStdoutNormalWriteTimeoutMs, isBye: false)
    }

    @discardableResult
    public func emitByeOnce(reason: String) -> Bool {
        var shouldEmit = false
        stateLock.lock()
        if !byeEmitted {
            byeEmitted = true
            shouldEmit = true
        }
        stateLock.unlock()
        guard shouldEmit else { return true }
        let frame: [String: Any] = [
            "protocolVersion": kSandboxProtocolVersion,
            "type": "target:bye",
            "slot": config.slot.rawValue,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "pid": Int(config.pid),
            "reason": String(reason.prefix(128)),
        ]
        return writeJsonObject(frame, timeoutMs: kSandboxStdoutByeWriteTimeoutMs, isBye: true)
    }

    public func decodeInboundLine(_ lineData: Data) -> Result<SandboxInboundFrame, SandboxProtocolDecodeError> {
        var trimmed = lineData
        if trimmed.last == 0x0D { trimmed.removeLast() }
        if trimmed.isEmpty { return .failure(.emptyLine) }
        guard let raw = try? JSONSerialization.jsonObject(with: trimmed, options: []),
              let obj = raw as? [String: Any] else {
            return .failure(.malformedJson)
        }
        guard let ver = extractStrictSandboxJsonInt(obj["protocolVersion"]), ver == kSandboxProtocolVersion else {
            return .failure(.versionMismatch)
        }
        guard let sessionId = obj["sessionId"] as? String, constantTimeEquals(sessionId, config.sessionId) else {
            return .failure(.sessionMismatch)
        }
        guard let nonce = obj["nonce"] as? String, constantTimeEquals(nonce, config.nonce) else {
            return .failure(.nonceMismatch)
        }
        guard let msgType = obj["type"] as? String else {
            return .failure(.invalidFrame)
        }
        switch msgType {
        case "target:read-state":
            guard let reqId = obj["reqId"] as? String, !reqId.isEmpty, reqId.count <= 128 else {
                return .failure(.invalidReqId)
            }
            return .success(.readState(reqId: reqId))
        case "target:shutdown":
            let reason = (obj["reason"] as? String) ?? "shutdown"
            return .success(.shutdown(reason: reason))
        default:
            return .failure(.disallowedType(msgType))
        }
    }

    public func runStdinLoop(
        provider: DirectUiSandboxStateProvider,
        onShutdown: @escaping @Sendable (String) -> Void
    ) {
        var lineBuffer = Data()
        lineBuffer.reserveCapacity(1024)
        var readChunk = [UInt8](repeating: 0, count: 4096)

        while !isShutdownRequested() {
            let n = Darwin.read(STDIN_FILENO, &readChunk, readChunk.count)
            if n < 0 {
                if errno == EINTR { continue }
                onShutdown("stdin_read_error")
                return
            }
            if n == 0 {
                let eofReason = lineBuffer.isEmpty ? "stdin_eof" : "protocol_truncated_frame"
                onShutdown(eofReason)
                return
            }
            var idx = 0
            while idx < n {
                if isShutdownRequested() { return }
                let byte = readChunk[idx]
                idx += 1
                if byte == 0x0A {
                    if lineBuffer.count + 1 > kSandboxMaxNdjsonLineBytes {
                        onShutdown("protocol_line_too_long")
                        return
                    }
                    let lineData = lineBuffer
                    lineBuffer.removeAll(keepingCapacity: true)
                    switch decodeInboundLine(lineData) {
                    case .success(.readState(let reqId)):
                        if isShutdownRequested() { return }
                        let snap = provider.readSnapshot()
                        if !emitState(reqId: reqId, snapshot: snap) {
                            onShutdown("stdout_backpressure_or_broken_pipe")
                            return
                        }
                    case .success(.shutdown(let reason)):
                        onShutdown(reason)
                        return
                    case .failure(let err):
                        onShutdown("protocol_error:\(err)")
                        return
                    }
                } else {
                    if lineBuffer.count + 1 >= kSandboxMaxNdjsonLineBytes {
                        onShutdown("protocol_line_too_long")
                        return
                    }
                    lineBuffer.append(byte)
                }
            }
        }
    }
}
