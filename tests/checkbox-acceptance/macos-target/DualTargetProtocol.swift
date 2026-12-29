import Darwin
import Foundation

// ============================================================================
// Pure-Foundation Bounded NDJSON v1 Protocol Engine for Dual-Target Acceptance
// - Additive module: leaves single-window TargetProtocol.swift 100% untouched.
// - ZERO AppKit, ZERO GUI, ZERO AX, ZERO desktop permissions, ZERO network sockets.
// - Fixed slots ONLY ("A" or "B"), fixed staggered screen frames, fixed scenarioId
//   "dual_checkbox_concurrent_off_to_on_readback".
// - Uses system-wide monotonic CLOCK_UPTIME_RAW (`darwin_clock_uptime_raw_ns`)
//   shared across independent macOS processes for truthful target-side action
//   interval overlap and pre-dispatch non-control human input timestamps.
// - ZERO coordinates, ZERO keycodes, ZERO arbitrary target/action commands.
// ============================================================================

public let kDualProtocolVersion = 1
public let kDualMaxNdjsonLineBytes = 16384
public let kDualFixedScenarioId = "dual_checkbox_concurrent_off_to_on_readback"
public let kDualClockSourceDarwin = "darwin_clock_uptime_raw_ns"
public let kDualAxPressPath = "accessibility_perform_press"
public let kDualSelftestDoubleEnvKey = "FLOPS_ACCEPTANCE_SELFTEST_DOUBLE"
public let kDualTargetSlotEnvKey = "FLOPS_ACCEPTANCE_TARGET_SLOT"

public let kDualStdoutNormalWriteTimeoutMs: UInt64 = 250
public let kDualStdoutByeWriteTimeoutMs: UInt64 = 150
public let kDualStdoutPollSliceMs: Int32 = 20
public let kDualMaxRecordedActionIntervals = 16

public let kDualTargetKindAppKitGui = "macos_appkit_gui"
public let kDualTargetKindHeadlessPipeTest = "headless_pipe_test"

public func dualMonotonicNowNs() -> UInt64 {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
}

public enum DualTargetSlot: String, Sendable {
    case slotA = "A"
    case slotB = "B"

    public var windowTitle: String {
        switch self {
        case .slotA: return "FlopsDualCheckboxTarget-A"
        case .slotB: return "FlopsDualCheckboxTarget-B"
        }
    }

    public var windowIdentifier: String {
        switch self {
        case .slotA: return "flops.dual.target.win.A"
        case .slotB: return "flops.dual.target.win.B"
        }
    }

    public var elementIdentifier: String {
        switch self {
        case .slotA: return "flops.dual.target.cb.A"
        case .slotB: return "flops.dual.target.cb.B"
        }
    }

    public var elementTitle: String {
        switch self {
        case .slotA: return "DualCheckboxA"
        case .slotB: return "DualCheckboxB"
        }
    }

    // Fixed non-overlapping staggered window coordinates (zero arbitrary caller positioning)
    public var originX: Int {
        switch self {
        case .slotA: return 40
        case .slotB: return 480
        }
    }

    public var originY: Int { return 80 }
    public var width: Int { return 380 }
    public var height: Int { return 150 }
}

public struct DualActionInterval: Sendable {
    public let seq: Int
    public let path: String
    public let route: String
    public let performedOk: Bool
    public let startNs: UInt64
    public let endNs: UInt64

    public init(
        seq: Int,
        path: String = kDualAxPressPath,
        route: String = "button",
        performedOk: Bool,
        startNs: UInt64,
        endNs: UInt64
    ) {
        self.seq = seq
        self.path = path
        self.route = route
        self.performedOk = performedOk
        self.startNs = startNs
        self.endNs = endNs
    }

    public func toDictionary() -> [String: Any] {
        return [
            "seq": seq,
            "path": path,
            "route": route,
            "performedOk": performedOk,
            // Serialize UInt64 CLOCK_UPTIME_RAW ns as lossless decimal strings so JS JSON.parse never truncates >2^53-1!
            "startNs": String(startNs),
            "endNs": String(endNs),
        ]
    }
}

public struct DualTargetIdentityProfile: Sendable {
    public let slot: DualTargetSlot
    public let targetKind: String
    public let windowTitle: String
    public let windowIdentifier: String
    public let elementIdentifier: String
    public let elementTitle: String
    public let windowNumber: Int

    public init(
        slot: DualTargetSlot,
        targetKind: String,
        windowNumber: Int
    ) {
        self.slot = slot
        self.targetKind = targetKind
        self.windowTitle = slot.windowTitle
        self.windowIdentifier = slot.windowIdentifier
        self.elementIdentifier = slot.elementIdentifier
        self.elementTitle = slot.elementTitle
        self.windowNumber = windowNumber
    }
}

public struct DualTargetSessionConfig: Sendable {
    public let slot: DualTargetSlot
    public let sessionId: String
    public let nonce: String
    public let handshakeToken: String
    public let scenarioId: String
    public let userDataDir: String
    public let maxLifetimeMs: Int
    public let pid: Int32
    public let selftestDoubleRaw: String?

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
    ) -> DualTargetSessionConfig? {
        guard arguments.count == 1 else { return nil }
        guard env["FLOPS_OFFLINE_CHECKBOX_ACCEPTANCE"] == "1" else { return nil }
        guard env["FLOPS_ACCEPTANCE_PROTOCOL_VERSION"] == String(kDualProtocolVersion) else { return nil }
        guard let rawSlot = env[kDualTargetSlotEnvKey], let slot = DualTargetSlot(rawValue: rawSlot) else { return nil }
        guard let sessionId = env["FLOPS_ACCEPTANCE_SESSION_ID"], isStrict32Hex(sessionId) else { return nil }
        guard let nonce = env["FLOPS_ACCEPTANCE_NONCE"], isStrict32Hex(nonce) else { return nil }
        guard let handshakeToken = env["FLOPS_ACCEPTANCE_HANDSHAKE"], isStrict32Hex(handshakeToken) else { return nil }
        guard let scenarioId = env["FLOPS_ACCEPTANCE_SCENARIO_ID"], scenarioId == kDualFixedScenarioId else { return nil }
        guard env["FLOPS_ACCEPTANCE_DISABLE_RESUME"] == "1" else { return nil }
        guard let userDataDir = env["FLOPS_ACCEPTANCE_USER_DATA_DIR"], isValidIsolatedUserDataDir(userDataDir) else { return nil }
        guard let rawLifetimeStr = env["FLOPS_ACCEPTANCE_MAX_LIFETIME_MS"],
              isStrictAsciiDigits(rawLifetimeStr),
              let lifetime = Int(rawLifetimeStr),
              lifetime >= 5000 && lifetime <= 120000 else {
            return nil
        }
        return DualTargetSessionConfig(
            slot: slot,
            sessionId: sessionId,
            nonce: nonce,
            handshakeToken: handshakeToken,
            scenarioId: scenarioId,
            userDataDir: userDataDir,
            maxLifetimeMs: lifetime,
            pid: getpid(),
            selftestDoubleRaw: env[kDualSelftestDoubleEnvKey]
        )
    }
}

public struct DualTargetCheckboxSnapshot: Sendable {
    public let checked: Bool
    public let disabled: Bool
    public let actionCount: Int
    public let selfBecameFrontmost: Bool
    public let selfBecameActive: Bool
    public let anyWindowBecameKeyOrMain: Bool
    public let clockSource: String
    public let actionIntervals: [DualActionInterval]
    public let nonControlInputCount: Int
    public let lastNonControlInputNs: UInt64
    public let lastNonControlInputKind: String

    public init(
        checked: Bool,
        disabled: Bool,
        actionCount: Int,
        selfBecameFrontmost: Bool,
        selfBecameActive: Bool,
        anyWindowBecameKeyOrMain: Bool,
        clockSource: String = kDualClockSourceDarwin,
        actionIntervals: [DualActionInterval] = [],
        nonControlInputCount: Int = 0,
        lastNonControlInputNs: UInt64 = 0,
        lastNonControlInputKind: String = "none"
    ) {
        self.checked = checked
        self.disabled = disabled
        self.actionCount = actionCount
        self.selfBecameFrontmost = selfBecameFrontmost
        self.selfBecameActive = selfBecameActive
        self.anyWindowBecameKeyOrMain = anyWindowBecameKeyOrMain
        self.clockSource = clockSource
        self.actionIntervals = actionIntervals
        self.nonControlInputCount = nonControlInputCount
        self.lastNonControlInputNs = lastNonControlInputNs
        self.lastNonControlInputKind = lastNonControlInputKind
    }
}

public protocol DualTargetStateProvider: AnyObject, Sendable {
    func readSnapshot() -> DualTargetCheckboxSnapshot
}

public enum DualInboundFrame: Sendable {
    case readState(reqId: String)
    case shutdown(reason: String)
}

public enum DualProtocolDecodeError: Error, Sendable {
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

public func extractStrictDualJsonInt(_ raw: Any?) -> Int? {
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

public final class DualBoundedNdjsonChannel: @unchecked Sendable {
    private let config: DualTargetSessionConfig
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

    public init(config: DualTargetSessionConfig) {
        self.config = config
        self.sessionDeadlineNs = dualMonotonicNowNs() &+ (UInt64(config.maxLifetimeMs) * 1_000_000)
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
              data.count + 1 <= kDualMaxNdjsonLineBytes else {
            return false
        }
        var payload = data
        payload.append(0x0A)

        let nowNs = dualMonotonicNowNs()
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
            guard let base = rawBuf.baseAddress else { return false }
            var written = 0
            while written < payload.count {
                if !isBye && isShutdownRequested() {
                    if written > 0 { stdoutStreamCorrupted = true }
                    return false
                }
                let n = Darwin.write(STDOUT_FILENO, base.advanced(by: written), payload.count - written)
                if n > 0 {
                    written += n
                    continue
                }
                if n == 0 {
                    if written > 0 { stdoutStreamCorrupted = true }
                    return false
                }
                let err = errno
                if err == EINTR { continue }
                if err == EAGAIN || err == EWOULDBLOCK {
                    let curNs = dualMonotonicNowNs()
                    if curNs >= effectiveDeadlineNs {
                        if written > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    let remMsU64 = (effectiveDeadlineNs - curNs) / 1_000_000
                    let sliceMs = Int32(min(UInt64(kDualStdoutPollSliceMs), max(UInt64(1), remMsU64)))
                    var pfd = pollfd(fd: STDOUT_FILENO, events: Int16(POLLOUT), revents: 0)
                    let pr = Darwin.poll(&pfd, 1, sliceMs)
                    if pr < 0 {
                        if errno == EINTR { continue }
                        if written > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    if pr > 0 && (pfd.revents & Int16(POLLERR | POLLHUP | POLLNVAL)) != 0 {
                        if written > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    continue
                }
                if written > 0 { stdoutStreamCorrupted = true }
                return false
            }
            return true
        }
    }

    @discardableResult
    public func emitReady(profile: DualTargetIdentityProfile, initial: DualTargetCheckboxSnapshot) -> Bool {
        let frame: [String: Any] = [
            "protocolVersion": kDualProtocolVersion,
            "type": "target:ready",
            "slot": profile.slot.rawValue,
            "targetKind": profile.targetKind,
            "windowNumber": profile.windowNumber,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "handshakeToken": config.handshakeToken,
            "pid": Int(config.pid),
            "platform": "darwin",
            "scenarioId": config.scenarioId,
            "clockSource": initial.clockSource,
            "windowTitle": profile.windowTitle,
            "windowIdentifier": profile.windowIdentifier,
            "windowNativeHandle": 0,
            "elementIdentifier": profile.elementIdentifier,
            "elementTitle": profile.elementTitle,
            "windowRect": [
                "x": profile.slot.originX,
                "y": profile.slot.originY,
                "width": profile.slot.width,
                "height": profile.slot.height,
            ],
            "nonActivating": true,
            "checked": initial.checked,
            "disabled": initial.disabled,
            "actionCount": initial.actionCount,
            "selfBecameFrontmost": initial.selfBecameFrontmost,
            "selfBecameActive": initial.selfBecameActive,
            "anyWindowBecameKeyOrMain": initial.anyWindowBecameKeyOrMain,
            "nonControlInputCount": initial.nonControlInputCount,
            "lastNonControlInputNs": String(initial.lastNonControlInputNs),
            "lastNonControlInputKind": initial.lastNonControlInputKind,
            "actionIntervals": initial.actionIntervals.map { $0.toDictionary() },
        ]
        return writeJsonObject(frame, timeoutMs: kDualStdoutNormalWriteTimeoutMs, isBye: false)
    }

    @discardableResult
    public func emitState(reqId: String, snapshot: DualTargetCheckboxSnapshot) -> Bool {
        let frame: [String: Any] = [
            "protocolVersion": kDualProtocolVersion,
            "type": "target:state",
            "slot": config.slot.rawValue,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "reqId": reqId,
            "pid": Int(config.pid),
            "clockSource": snapshot.clockSource,
            "checked": snapshot.checked,
            "disabled": snapshot.disabled,
            "actionCount": snapshot.actionCount,
            "selfBecameFrontmost": snapshot.selfBecameFrontmost,
            "selfBecameActive": snapshot.selfBecameActive,
            "anyWindowBecameKeyOrMain": snapshot.anyWindowBecameKeyOrMain,
            "actionIntervals": snapshot.actionIntervals.map { $0.toDictionary() },
            "nonControlInputCount": snapshot.nonControlInputCount,
            "lastNonControlInputNs": String(snapshot.lastNonControlInputNs),
            "lastNonControlInputKind": snapshot.lastNonControlInputKind,
        ]
        return writeJsonObject(frame, timeoutMs: kDualStdoutNormalWriteTimeoutMs, isBye: false)
    }

    @discardableResult
    public func emitByeOnce(reason: String) -> Bool {
        stateLock.lock()
        let shouldEmit: Bool
        if byeEmitted {
            shouldEmit = false
        } else {
            byeEmitted = true
            shouldEmit = true
        }
        stateLock.unlock()
        guard shouldEmit else { return true }
        let frame: [String: Any] = [
            "protocolVersion": kDualProtocolVersion,
            "type": "target:bye",
            "slot": config.slot.rawValue,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "pid": Int(config.pid),
            "reason": String(reason.prefix(128)),
        ]
        return writeJsonObject(frame, timeoutMs: kDualStdoutByeWriteTimeoutMs, isBye: true)
    }

    public func decodeInboundLine(_ lineData: Data) -> Result<DualInboundFrame, DualProtocolDecodeError> {
        var trimmed = lineData
        if trimmed.last == 0x0D { trimmed.removeLast() }
        if trimmed.isEmpty { return .failure(.emptyLine) }
        guard let raw = try? JSONSerialization.jsonObject(with: trimmed, options: []),
              let obj = raw as? [String: Any] else {
            return .failure(.malformedJson)
        }
        guard let ver = extractStrictDualJsonInt(obj["protocolVersion"]), ver == kDualProtocolVersion else {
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
        provider: DualTargetStateProvider,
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
                    if lineBuffer.count + 1 > kDualMaxNdjsonLineBytes {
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
                    if lineBuffer.count + 1 >= kDualMaxNdjsonLineBytes {
                        onShutdown("protocol_line_too_long")
                        return
                    }
                    lineBuffer.append(byte)
                }
            }
        }
    }
}
