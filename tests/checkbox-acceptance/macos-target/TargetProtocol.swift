import Foundation

// ============================================================================
// Pure-Foundation Bounded NDJSON v1 Protocol Engine (child stdin/stdout)
// - ZERO AppKit, ZERO GUI, ZERO AX, ZERO desktop permissions, ZERO network sockets.
// - Shared unchanged by both:
//   1) AppKitTargetMain.swift (targetKind = "macos_appkit_gui", positive windowNumber, rejects SELFTEST_DOUBLE=1)
//   2) PipeTestMain.swift (targetKind = "headless_pipe_test", windowNumber = 0, requires SELFTEST_DOUBLE=1)
// - Fixed commands ONLY: target:read-state, target:shutdown.
//   NO arbitrary targets, NO click/toggle/action commands over the pipe.
// - Non-blocking bounded stdout writes with absolute deadline + single-winner exit:
//   * Prevents TTL watchdog vs stdoutWriteLock deadlock under stdout backpressure.
//   * Never continues writing onto a partial/corrupted stdout frame.
//   * Emits a unique complete target:bye on normal exit paths; bounded self-exit on broken pipe/backpressure.
// ============================================================================

public let kProtocolVersion = 1
public let kMaxNdjsonLineBytes = 16384
public let kFixedScenarioId = "standard_checkbox_off_to_on_readback"
public let kSelftestDoubleEnvKey = "FLOPS_ACCEPTANCE_SELFTEST_DOUBLE"

public let kStdoutNormalWriteTimeoutMs: UInt64 = 250
public let kStdoutByeWriteTimeoutMs: UInt64 = 150
public let kStdoutPollSliceMs: Int32 = 20

public let kTargetKindAppKitGui = "macos_appkit_gui"
public let kTargetKindHeadlessPipeTest = "headless_pipe_test"

public let kMacWindowTitle = "FlopsCheckboxTarget-Standard"
public let kMacWindowIdentifier = "flops.target.win.standard"
public let kMacElementIdentifier = "flops.target.cb.std_off"
public let kMacElementTitle = "StdCheckboxOff"

public let kSelftestWindowTitle = "FlopsCheckboxTarget-HeadlessPipeSelftest"
public let kSelftestWindowIdentifier = "flops.target.win.headless_pipe_selftest"
public let kSelftestElementIdentifier = "flops.target.cb.headless_pipe_selftest"
public let kSelftestElementTitle = "HeadlessPipeSelftestCheckbox"

public struct TargetIdentityProfile: Sendable {
    public let targetKind: String
    public let windowTitle: String
    public let windowIdentifier: String
    public let elementIdentifier: String
    public let elementTitle: String
    public let windowNumber: Int

    public init(
        targetKind: String,
        windowTitle: String,
        windowIdentifier: String,
        elementIdentifier: String,
        elementTitle: String,
        windowNumber: Int
    ) {
        self.targetKind = targetKind
        self.windowTitle = windowTitle
        self.windowIdentifier = windowIdentifier
        self.elementIdentifier = elementIdentifier
        self.elementTitle = elementTitle
        self.windowNumber = windowNumber
    }
}

public struct TargetSessionConfig: Sendable {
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
            if !isDigit && !isLowerHex && !isUpperHex {
                return false
            }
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
    ) -> TargetSessionConfig? {
        // Strictly reject ANY extra CLI arguments (only argv[0] allowed)
        guard arguments.count == 1 else { return nil }
        guard env["FLOPS_OFFLINE_CHECKBOX_ACCEPTANCE"] == "1" else { return nil }
        guard env["FLOPS_ACCEPTANCE_PROTOCOL_VERSION"] == String(kProtocolVersion) else { return nil }
        guard let sessionId = env["FLOPS_ACCEPTANCE_SESSION_ID"], isStrict32Hex(sessionId) else { return nil }
        guard let nonce = env["FLOPS_ACCEPTANCE_NONCE"], isStrict32Hex(nonce) else { return nil }
        guard let handshakeToken = env["FLOPS_ACCEPTANCE_HANDSHAKE"], isStrict32Hex(handshakeToken) else { return nil }
        guard let scenarioId = env["FLOPS_ACCEPTANCE_SCENARIO_ID"], scenarioId == kFixedScenarioId else { return nil }
        guard env["FLOPS_ACCEPTANCE_DISABLE_RESUME"] == "1" else { return nil }
        guard let userDataDir = env["FLOPS_ACCEPTANCE_USER_DATA_DIR"], isValidIsolatedUserDataDir(userDataDir) else { return nil }
        guard let rawLifetimeStr = env["FLOPS_ACCEPTANCE_MAX_LIFETIME_MS"],
              isStrictAsciiDigits(rawLifetimeStr),
              let lifetime = Int(rawLifetimeStr),
              lifetime >= 5000 && lifetime <= 120000 else {
            return nil
        }
        let selftestRaw = env[kSelftestDoubleEnvKey]
        return TargetSessionConfig(
            sessionId: sessionId,
            nonce: nonce,
            handshakeToken: handshakeToken,
            scenarioId: scenarioId,
            userDataDir: userDataDir,
            maxLifetimeMs: lifetime,
            pid: getpid(),
            selftestDoubleRaw: selftestRaw
        )
    }
}

public struct TargetCheckboxSnapshot: Sendable {
    public let checked: Bool
    public let disabled: Bool
    public let actionCount: Int
    public let selfBecameFrontmost: Bool
    public let selfBecameActive: Bool
    public let anyWindowBecameKeyOrMain: Bool

    public init(
        checked: Bool,
        disabled: Bool,
        actionCount: Int,
        selfBecameFrontmost: Bool,
        selfBecameActive: Bool,
        anyWindowBecameKeyOrMain: Bool
    ) {
        self.checked = checked
        self.disabled = disabled
        self.actionCount = actionCount
        self.selfBecameFrontmost = selfBecameFrontmost
        self.selfBecameActive = selfBecameActive
        self.anyWindowBecameKeyOrMain = anyWindowBecameKeyOrMain
    }
}

public protocol TargetStateProvider: AnyObject, Sendable {
    func readSnapshot() -> TargetCheckboxSnapshot
}

public enum InboundFrame: Sendable {
    case readState(reqId: String)
    case shutdown(reason: String)
}

public enum ProtocolDecodeError: Error, Sendable {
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

/// Strictly parses a JSON integer while rejecting CFBoolean (`true`/`false`), floats, and strings.
public func extractStrictJsonInt(_ raw: Any?) -> Int? {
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

public final class BoundedNdjsonChannel: @unchecked Sendable {
    private let config: TargetSessionConfig
    private let sessionDeadlineNs: UInt64

    // Lock hierarchy (strict, acyclic):
    // - stateLock protects ONLY fast boolean flags (never held across I/O or poll()).
    // - stdoutWriteLock protects STDOUT_FILENO non-blocking writes + stdoutStreamCorrupted.
    //   Inside stdoutWriteLock, only brief stateLock flag reads (isShutdownRequested) are allowed.
    private let stateLock = NSLock()
    private let stdoutWriteLock = NSLock()

    private var shutdownRequested: Bool = false
    private var exitClaimed: Bool = false
    private var byeEmitted: Bool = false
    private var stdoutStreamCorrupted: Bool = false
    public let stdoutNonBlockingReady: Bool

    /// Configures `fd` as O_NONBLOCK and verifies via F_GETFL that O_NONBLOCK is actually active.
    /// Returns false on ANY fcntl failure — callers MUST NEVER fall back to blocking writes.
    public static func configureNonBlockingFd(_ fd: Int32) -> Bool {
        let flags = fcntl(fd, F_GETFL, 0)
        guard flags >= 0 else { return false }
        if (flags & O_NONBLOCK) == 0 {
            guard fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { return false }
        }
        let verified = fcntl(fd, F_GETFL, 0)
        return verified >= 0 && ((verified & O_NONBLOCK) != 0)
    }

    public init(config: TargetSessionConfig) {
        self.config = config
        self.sessionDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ (UInt64(config.maxLifetimeMs) * 1_000_000)
        // Ignore SIGPIPE so broken stdout pipe returns EPIPE cleanly instead of abruptly terminating
        signal(SIGPIPE, SIG_IGN)
        // Strictly require O_NONBLOCK on STDOUT_FILENO; if fcntl fails, NEVER fall back to blocking mode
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

    /// Single-winner exit ownership step 1:
    /// - Sets shutdownRequested immediately so any in-progress normal stdout poll() aborts within <= 20ms.
    /// - Exactly ONE caller wins exit ownership; all concurrent callers get `false` and MUST NOT race/bypass exit.
    /// - Allows UI targets (AppKit) to perform bounded main-thread window close BEFORE emitting target:bye.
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

    /// Combined single-winner exit + bounded target:bye helper for headless CLI targets.
    @discardableResult
    public func claimSingleExitAndEmitBye(reason: String, emitBye: Bool = true) -> Bool {
        guard claimSingleExitOwnership() else { return false }
        if emitBye {
            _ = emitByeOnce(reason: reason)
        }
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

    /// Bounded, non-blocking write of a single complete NDJSON frame to STDOUT_FILENO.
    /// - Normal frames clamp their write deadline to `min(now + kStdoutNormalWriteTimeoutMs, sessionDeadlineNs)`
    ///   and abort promptly whenever `shutdownRequested` is set.
    /// - Bye frames use a short bounded deadline (`kStdoutByeWriteTimeoutMs`) so TTL expiry can still flush a
    ///   clean bye on healthy pipes while exiting promptly under stdout backpressure.
    /// - If a write fails or times out AFTER writing > 0 bytes (partial frame), `stdoutStreamCorrupted` is latched
    ///   so NO subsequent frame is ever written onto the partial line.
    private func writeJsonObject(_ dict: [String: Any], timeoutMs: UInt64, isBye: Bool) -> Bool {
        // Fail-closed: NEVER fall back to blocking Darwin.write if O_NONBLOCK configuration failed!
        guard stdoutNonBlockingReady else {
            return false
        }
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
              data.count + 1 <= kMaxNdjsonLineBytes else {
            return false
        }
        var payload = data
        payload.append(0x0A) // '\n'

        let nowNs = DispatchTime.now().uptimeNanoseconds
        let timeoutNs = timeoutMs * 1_000_000
        let effectiveDeadlineNs: UInt64
        if isBye {
            effectiveDeadlineNs = nowNs &+ timeoutNs
        } else {
            if isShutdownRequested() || nowNs >= sessionDeadlineNs {
                return false
            }
            effectiveDeadlineNs = min(nowNs &+ timeoutNs, sessionDeadlineNs)
        }

        stdoutWriteLock.lock()
        defer { stdoutWriteLock.unlock() }

        if stdoutStreamCorrupted {
            return false
        }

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
                if err == EINTR {
                    continue
                }
                if err == EAGAIN || err == EWOULDBLOCK {
                    let curNs = DispatchTime.now().uptimeNanoseconds
                    if curNs >= effectiveDeadlineNs {
                        if written > 0 { stdoutStreamCorrupted = true }
                        return false
                    }
                    let remMsU64 = (effectiveDeadlineNs - curNs) / 1_000_000
                    let sliceMs = Int32(min(UInt64(kStdoutPollSliceMs), max(UInt64(1), remMsU64)))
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
                // EPIPE, EBADF, or other fatal write error
                if written > 0 { stdoutStreamCorrupted = true }
                return false
            }
            return true
        }
    }

    @discardableResult
    public func emitReady(profile: TargetIdentityProfile, initial: TargetCheckboxSnapshot) -> Bool {
        let frame: [String: Any] = [
            "protocolVersion": kProtocolVersion,
            "type": "target:ready",
            "targetKind": profile.targetKind,
            "windowNumber": profile.windowNumber,
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "handshakeToken": config.handshakeToken,
            "pid": Int(config.pid),
            "platform": "darwin",
            "scenarioId": config.scenarioId,
            "windowTitle": profile.windowTitle,
            "windowIdentifier": profile.windowIdentifier,
            "windowNativeHandle": 0,
            "elementIdentifier": profile.elementIdentifier,
            "elementTitle": profile.elementTitle,
            "nonActivating": true,
            "checked": initial.checked,
            "disabled": initial.disabled,
            "actionCount": initial.actionCount,
            "selfBecameFrontmost": initial.selfBecameFrontmost,
            "selfBecameActive": initial.selfBecameActive,
            "anyWindowBecameKeyOrMain": initial.anyWindowBecameKeyOrMain,
        ]
        return writeJsonObject(frame, timeoutMs: kStdoutNormalWriteTimeoutMs, isBye: false)
    }

    @discardableResult
    public func emitState(reqId: String, snapshot: TargetCheckboxSnapshot) -> Bool {
        let frame: [String: Any] = [
            "protocolVersion": kProtocolVersion,
            "type": "target:state",
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "reqId": reqId,
            "pid": Int(config.pid),
            "checked": snapshot.checked,
            "disabled": snapshot.disabled,
            "actionCount": snapshot.actionCount,
            "selfBecameFrontmost": snapshot.selfBecameFrontmost,
            "selfBecameActive": snapshot.selfBecameActive,
            "anyWindowBecameKeyOrMain": snapshot.anyWindowBecameKeyOrMain,
        ]
        return writeJsonObject(frame, timeoutMs: kStdoutNormalWriteTimeoutMs, isBye: false)
    }

    @discardableResult
    public func emitByeOnce(reason: String) -> Bool {
        // Lock ONLY around the once-flag check/flip, then unlock BEFORE formatting/writing!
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
            "protocolVersion": kProtocolVersion,
            "type": "target:bye",
            "sessionId": config.sessionId,
            "nonce": config.nonce,
            "pid": Int(config.pid),
            "reason": String(reason.prefix(128)),
        ]
        return writeJsonObject(frame, timeoutMs: kStdoutByeWriteTimeoutMs, isBye: true)
    }

    public func decodeInboundLine(_ lineData: Data) -> Result<InboundFrame, ProtocolDecodeError> {
        var trimmed = lineData
        if trimmed.last == 0x0D { // Strip optional CR
            trimmed.removeLast()
        }
        if trimmed.isEmpty {
            return .failure(.emptyLine)
        }
        guard let raw = try? JSONSerialization.jsonObject(with: trimmed, options: []),
              let obj = raw as? [String: Any] else {
            return .failure(.malformedJson)
        }
        guard let ver = extractStrictJsonInt(obj["protocolVersion"]), ver == kProtocolVersion else {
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

    /// Blocking bounded NDJSON read loop on STDIN_FILENO.
    /// - Enforces exact kMaxNdjsonLineBytes (accepts 16383 payload bytes + '\n' = 16384B; rejects > 16384B).
    /// - Distinguishes clean empty-buffer EOF (`stdin_eof`) from unterminated partial frame at EOF (`protocol_truncated_frame`).
    /// - Delegates ALL terminal exits to `onShutdown(reason)` so callers enforce single-winner bye + exit without races.
    public func runStdinLoop(
        provider: TargetStateProvider,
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
                // Clean EOF if no unterminated bytes remain; otherwise strictly report truncated frame
                let eofReason = lineBuffer.isEmpty ? "stdin_eof" : "protocol_truncated_frame"
                onShutdown(eofReason)
                return
            }

            var idx = 0
            while idx < n {
                if isShutdownRequested() {
                    return
                }
                let byte = readChunk[idx]
                idx += 1
                if byte == 0x0A { // '\n'
                    if lineBuffer.count + 1 > kMaxNdjsonLineBytes {
                        onShutdown("protocol_line_too_long")
                        return
                    }
                    let lineData = lineBuffer
                    lineBuffer.removeAll(keepingCapacity: true)

                    switch decodeInboundLine(lineData) {
                    case .success(.readState(let reqId)):
                        if isShutdownRequested() {
                            return
                        }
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
                    // Preserve exact 16384B limit: up to 16383 non-newline bytes + '\n' = 16384B allowed.
                    if lineBuffer.count + 1 >= kMaxNdjsonLineBytes {
                        onShutdown("protocol_line_too_long")
                        return
                    }
                    lineBuffer.append(byte)
                }
            }
        }
    }
}
