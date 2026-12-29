import Foundation

// ============================================================================
// Pure-Foundation Headless CLI Protocol Selftest Double (NO AppKit, NO GUI, NO AX)
// - targetKind = "headless_pipe_test", windowNumber = 0, distinct selftest identifiers.
// - Explicitly REQUIRES FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1 (refuses to launch otherwise).
// - Reuses the EXACT TargetProtocol.swift bounded NDJSON v1 module to verify
//   real Node.js <-> compiled Swift stdin/stdout pipe framing, session/nonce/PID
//   pairing, strict integer version parsing, readback, oversize/malformed/truncated
//   rejection, non-blocking stdout backpressure + TTL self-exit, EOF, and graceful shutdown.
// - Single-winner exit coordinator ensures zero bypass/racing exit and bounded termination.
// - NEVER creates a window or touches desktop/accessibility APIs.
// ============================================================================

final class HeadlessPipeStateProvider: TargetStateProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: TargetCheckboxSnapshot

    init(initial: TargetCheckboxSnapshot) {
        self.snapshot = initial
    }

    func readSnapshot() -> TargetCheckboxSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }
}

@main
struct HeadlessPipeTestMain {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)

        guard let config = TargetSessionConfig.fromEnvironment() else {
            fputs("missing/invalid Flops acceptance session environment variables or unexpected CLI arguments\n", stderr)
            Foundation.exit(2)
        }
        // Pure-CLI selftest double MUST require explicit FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1
        guard config.selftestDoubleRaw == "1" else {
            fputs("headless pipe selftest double requires FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1\n", stderr)
            Foundation.exit(3)
        }
        let profile = TargetIdentityProfile(
            targetKind: kTargetKindHeadlessPipeTest,
            windowTitle: kSelftestWindowTitle,
            windowIdentifier: kSelftestWindowIdentifier,
            elementIdentifier: kSelftestElementIdentifier,
            elementTitle: kSelftestElementTitle,
            windowNumber: 0
        )
        let initial = TargetCheckboxSnapshot(
            checked: false,
            disabled: false,
            actionCount: 0,
            selfBecameFrontmost: false,
            selfBecameActive: false,
            anyWindowBecameKeyOrMain: false
        )
        let provider = HeadlessPipeStateProvider(initial: initial)
        let channel = BoundedNdjsonChannel(config: config)
        guard channel.stdoutNonBlockingReady else {
            fputs("failed to configure STDOUT_FILENO as O_NONBLOCK; refusing blocking fallback\n", stderr)
            Foundation.exit(4)
        }

        let watchdog = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: DispatchQueue.global(qos: .utility))
        let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .utility))
        let winnerCompleted = DispatchSemaphore(value: 0)

        // Single-winner exit: only the winning caller emits target:bye (bounded non-blocking) and exits.
        // Losers NEVER bypass the winner or race Foundation.exit(0) mid-bye.
        let terminateOnce: @Sendable (String) -> Void = { reason in
            guard channel.claimSingleExitAndEmitBye(reason: reason, emitBye: true) else {
                return
            }
            watchdog.cancel()
            sigIntSource.cancel()
            sigTermSource.cancel()
            winnerCompleted.signal()
            Foundation.exit(0)
        }

        watchdog.schedule(deadline: .now() + .milliseconds(config.maxLifetimeMs))
        watchdog.setEventHandler {
            terminateOnce("duration_elapsed")
        }
        watchdog.resume()

        sigIntSource.setEventHandler { terminateOnce("sigint") }
        sigIntSource.resume()

        sigTermSource.setEventHandler { terminateOnce("sigterm") }
        sigTermSource.resume()

        if !channel.emitReady(profile: profile, initial: initial) {
            terminateOnce("stdout_backpressure_or_broken_pipe")
        } else {
            channel.runStdinLoop(provider: provider, onShutdown: terminateOnce)
        }

        // If runStdinLoop returned as an exit loser (e.g. watchdog won simultaneously), wait briefly for the
        // winner to finish its bounded target:bye before falling back so main() never prematurely cuts off bye.
        _ = winnerCompleted.wait(timeout: .now() + .milliseconds(Int(kStdoutByeWriteTimeoutMs) + 250))
        Foundation.exit(0)
    }
}
