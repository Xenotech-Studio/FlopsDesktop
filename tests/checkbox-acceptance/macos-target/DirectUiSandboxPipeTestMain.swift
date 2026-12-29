import Darwin
import Foundation

// ============================================================================
// Pure-Foundation Headless Pipe Selftest Double for Direct-UI Sandbox Protocol
// - ZERO AppKit, ZERO GUI, ZERO AX, ZERO desktop permissions.
// - Requires FLOPS_SANDBOX_SELFTEST_DOUBLE=1; emits targetKind="headless_pipe_test"
//   and windowNumber=0 so it can NEVER be confused with a real AppKit GUI window.
// ============================================================================

final class HeadlessSandboxStateProvider: DirectUiSandboxStateProvider, @unchecked Sendable {
    private let snapshot: DirectUiSandboxSnapshot

    init(slot: DirectUiSandboxSlot) {
        self.snapshot = DirectUiSandboxSnapshot(
            buttonPressCount: 0,
            checkboxChecked: false,
            checkboxDisabled: false,
            checkboxActionCount: 0,
            textValue: slot.initialTextValue,
            textValueChangeCount: 0,
            secureFieldPresent: true,
            secureFieldUnmodified: true,
            secureFieldChangeCount: 0,
            secureFieldLength: slot.initialSyntheticSecretSentinel.count
        )
    }

    func readSnapshot() -> DirectUiSandboxSnapshot {
        return snapshot
    }
}

@main
struct DirectUiSandboxPipeTestEntry {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        guard let config = DirectUiSandboxSessionConfig.fromEnvironment() else {
            fputs("missing/invalid Flops Direct-UI sandbox env vars or unexpected CLI arguments\n", stderr)
            Foundation.exit(2)
        }
        guard config.selftestDoubleFlagSet else {
            fputs("headless pipe selftest requires FLOPS_SANDBOX_SELFTEST_DOUBLE=1\n", stderr)
            Foundation.exit(3)
        }
        guard DirectUiSandboxNdjsonChannel.configureNonBlockingFd(STDOUT_FILENO) else {
            fputs("failed to configure STDOUT_FILENO as O_NONBLOCK; refusing blocking fallback\n", stderr)
            Foundation.exit(4)
        }

        let channel = DirectUiSandboxNdjsonChannel(config: config)
        let provider = HeadlessSandboxStateProvider(slot: config.slot)
        let profile = DirectUiSandboxProfile(
            slot: config.slot,
            targetKind: kSandboxTargetKindHeadlessPipeTest,
            windowNumber: 0
        )

        let finishOnce: @Sendable (String) -> Void = { reason in
            channel.signalShutdownRequested()
            guard channel.claimSingleExitOwnership() else { return }
            _ = channel.emitByeOnce(reason: reason)
            Foundation.exit(0)
        }

        let watchdog = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        watchdog.schedule(deadline: .now() + .milliseconds(config.maxLifetimeMs))
        watchdog.setEventHandler {
            finishOnce("duration_elapsed")
        }
        watchdog.resume()

        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        let sInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: DispatchQueue.global(qos: .utility))
        sInt.setEventHandler { finishOnce("sigint") }
        sInt.resume()

        let sTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .utility))
        sTerm.setEventHandler { finishOnce("sigterm") }
        sTerm.resume()

        if !channel.emitReady(profile: profile, initial: provider.readSnapshot()) {
            finishOnce("stdout_backpressure_or_broken_pipe")
            return
        }
        channel.runStdinLoop(provider: provider) { reason in
            finishOnce(reason)
        }
        finishOnce("stdin_loop_ended")
    }
}
