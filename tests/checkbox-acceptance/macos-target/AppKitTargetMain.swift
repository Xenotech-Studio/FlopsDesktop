import AppKit
import Foundation

// ============================================================================
// Minimal Non-Activating Native AppKit Single-Checkbox Target (macOS)
// - Built ONLY out-of-tree for trusted dev acceptance; NEVER launched by headless tests.
// - targetKind = "macos_appkit_gui", real positive NSWindow.windowNumber (> 0).
// - Strictly rejects ANY FLOPS_ACCEPTANCE_SELFTEST_DOUBLE env value and ANY extra CLI args.
// - Process-local Resume disable ONLY (in-memory registration domain + isRestorable=false +
//   applicationSupportsSecureRestorableState=false; NEVER writes global defaults/plists).
// - Instant own-activation observation via NSWorkspace.didActivateApplicationNotification
//   (checking ONLY own PID, zero external app metadata inspection) + NSApplication activation
//   notifications + .common RunLoop mode sampling timer.
// - Orderly bounded shutdown: single-winner claim -> bounded main-thread window close (<=250ms)
//   -> emitByeOnce (appending :window_close_timeout if close could not be confirmed; never
//   falsely claims clean close) -> bounded NSApp.terminate + fallback exit (preserves stdout
//   backpressure safety and zero orphans).
// - ZERO external listeners, ZERO arbitrary target/action commands, ZERO CGEvent/AX/private SPI.
// ============================================================================

final class NonActivatingTargetWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class SingleCheckboxAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, TargetStateProvider, @unchecked Sendable {
    private let config: TargetSessionConfig
    private let channel: BoundedNdjsonChannel
    private let snapshotLock = NSLock()
    private let exitQueue = DispatchQueue(label: "flops.acceptance.target.exit", qos: .utility)

    private var window: NonActivatingTargetWindow?
    private var checkbox: NSButton?
    private var actionCount: Int = 0

    // Real activation observation (strictly own process PID / own window; never records external apps)
    private var selfBecameFrontmost: Bool = false
    private var selfBecameActive: Bool = false
    private var anyWindowBecameKeyOrMain: Bool = false
    private var latestSnapshot: TargetCheckboxSnapshot

    private var sampleTimer: Timer?
    private var workspaceActivateObserver: NSObjectProtocol?
    private var appWillActivateObserver: NSObjectProtocol?
    private var expiryWatchdog: DispatchSourceTimer?
    private var sigIntSource: DispatchSourceSignal?
    private var sigTermSource: DispatchSourceSignal?
    private var uiClosedConfirmed: Bool = false
    private var windowAlreadyClosing: Bool = false

    init(config: TargetSessionConfig) {
        self.config = config
        self.channel = BoundedNdjsonChannel(config: config)
        self.latestSnapshot = TargetCheckboxSnapshot(
            checked: false,
            disabled: false,
            actionCount: 0,
            selfBecameFrontmost: false,
            selfBecameActive: false,
            anyWindowBecameKeyOrMain: false
        )
        super.init()
    }

    private func publishSnapshot(_ snap: TargetCheckboxSnapshot) {
        snapshotLock.lock()
        latestSnapshot = snap
        snapshotLock.unlock()
    }

    private func readCachedSnapshot() -> TargetCheckboxSnapshot {
        snapshotLock.lock()
        let snap = latestSnapshot
        snapshotLock.unlock()
        return snap
    }

    private func sampleOwnActivationOnMain() {
        if let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier, frontPid == config.pid {
            selfBecameFrontmost = true
        }
        if NSApp.isActive {
            selfBecameActive = true
        }
        if let w = window, (w.isKeyWindow || w.isMainWindow) {
            anyWindowBecameKeyOrMain = true
        }
    }

    private func makeSnapshotOnMain() -> TargetCheckboxSnapshot {
        sampleOwnActivationOnMain()
        let isChecked = (checkbox?.state == .on)
        let isDisabled = !(checkbox?.isEnabled ?? false)
        let snap = TargetCheckboxSnapshot(
            checked: isChecked,
            disabled: isDisabled,
            actionCount: actionCount,
            selfBecameFrontmost: selfBecameFrontmost,
            selfBecameActive: selfBecameActive,
            anyWindowBecameKeyOrMain: anyWindowBecameKeyOrMain
        )
        publishSnapshot(snap)
        return snap
    }

    /// Non-deadlocking snapshot read (never uses DispatchQueue.main.sync).
    func readSnapshot() -> TargetCheckboxSnapshot {
        if Thread.isMainThread {
            return makeSnapshotOnMain()
        }
        if channel.isShutdownRequested() {
            return readCachedSnapshot()
        }
        let sem = DispatchSemaphore(value: 0)
        var captured: TargetCheckboxSnapshot?
        DispatchQueue.main.async { [weak self] in
            if let self = self, !self.uiClosedConfirmed {
                captured = self.makeSnapshotOnMain()
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + .milliseconds(100))
        return captured ?? readCachedSnapshot()
    }

    @objc private func onCheckboxAction(_ sender: NSButton) {
        guard sender === checkbox else { return }
        actionCount += 1
        _ = makeSnapshotOnMain()
    }

    func windowDidBecomeKey(_ notification: Notification) {
        anyWindowBecameKeyOrMain = true
        _ = makeSnapshotOnMain()
    }

    func windowDidBecomeMain(_ notification: Notification) {
        anyWindowBecameKeyOrMain = true
        _ = makeSnapshotOnMain()
    }

    func windowWillClose(_ notification: Notification) {
        windowAlreadyClosing = true
        // Non-blocking: return immediately so main thread can complete bounded close before bye
        triggerSingleWinnerShutdown(reason: "window_closed")
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        return false
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        selfBecameActive = true
        _ = makeSnapshotOnMain()
    }

    /// Closes window and detaches timers/observers strictly on the main thread.
    /// Returns true ONLY when window close/orderOut has actually executed.
    private func closeWindowAndTeardownOnMain() -> Bool {
        if uiClosedConfirmed { return true }
        uiClosedConfirmed = true
        sampleTimer?.invalidate()
        sampleTimer = nil
        if let obs = workspaceActivateObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
            workspaceActivateObserver = nil
        }
        if let obs = appWillActivateObserver {
            NotificationCenter.default.removeObserver(obs)
            appWillActivateObserver = nil
        }
        if let w = window {
            w.delegate = nil
            w.orderOut(nil)
            if !windowAlreadyClosing {
                w.close()
            }
            window = nil
        }
        return true
    }

    /// Orderly bounded single-winner shutdown:
    /// 1. Raise shutdownRequested immediately (aborts any in-progress stdout poll within <= 20ms).
    /// 2. Atomically claim single-winner ownership on exitQueue (never blocks main thread).
    /// 3. Perform bounded main-thread window close (<= 250ms) BEFORE emitting target:bye.
    ///    If main-thread close cannot be confirmed within 250ms, explicitly tag bye reason with
    ///    `:window_close_timeout` rather than falsely claiming clean close.
    /// 4. Emit bounded non-blocking target:bye (<= 150ms, skipped if stdout stream corrupted).
    /// 5. Invoke NSApp.terminate(nil) with a bounded 250ms Foundation.exit(0) fallback so no orphan remains.
    private func triggerSingleWinnerShutdown(reason: String) {
        channel.signalShutdownRequested()
        exitQueue.async { [weak self] in
            guard let self = self else { return }
            guard self.channel.claimSingleExitOwnership() else {
                return
            }
            self.expiryWatchdog?.cancel()
            self.expiryWatchdog = nil
            self.sigIntSource?.cancel()
            self.sigIntSource = nil
            self.sigTermSource?.cancel()
            self.sigTermSource = nil

            let closeSem = DispatchSemaphore(value: 0)
            let confirmLock = NSLock()
            var confirmedClosed = false
            DispatchQueue.main.async { [weak self] in
                if let self = self {
                    let ok = self.closeWindowAndTeardownOnMain()
                    confirmLock.lock()
                    confirmedClosed = ok
                    confirmLock.unlock()
                }
                closeSem.signal()
            }
            let waitRes = closeSem.wait(timeout: .now() + .milliseconds(250))
            confirmLock.lock()
            let didClose = (waitRes == .success) && confirmedClosed
            confirmLock.unlock()

            let finalByeReason = didClose ? reason : "\(reason):window_close_timeout"
            _ = self.channel.emitByeOnce(reason: finalByeReason)

            // Bounded fallback guarantees zero orphan process even if AppKit event loop is unresponsive
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(250)) {
                Foundation.exit(0)
            }
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Instant own-activation listeners (checks ONLY own PID; zero external app data inspection)
        let ownPid = config.pid
        workspaceActivateObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self = self else { return }
            if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
               app.processIdentifier == ownPid {
                self.selfBecameFrontmost = true
                self.selfBecameActive = true
                _ = self.makeSnapshotOnMain()
            }
        }
        appWillActivateObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.willBecomeActiveNotification,
            object: NSApp,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.selfBecameActive = true
            _ = self.makeSnapshotOnMain()
        }

        let win = NonActivatingTargetWindow(
            contentRect: NSRect(x: 40, y: 40, width: 380, height: 120),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        win.title = kMacWindowTitle
        win.identifier = NSUserInterfaceItemIdentifier(kMacWindowIdentifier)
        win.setAccessibilityIdentifier(kMacWindowIdentifier)
        win.isRestorable = false
        win.restorationClass = nil
        win.isReleasedWhenClosed = false
        win.hidesOnDeactivate = false
        win.collectionBehavior = [.ignoresCycle]
        win.delegate = self

        let root = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 120))
        win.contentView = root

        let btn = NSButton(checkboxWithTitle: kMacElementTitle, target: self, action: #selector(onCheckboxAction(_:)))
        btn.frame = NSRect(x: 24, y: 48, width: 320, height: 26)
        btn.identifier = NSUserInterfaceItemIdentifier(kMacElementIdentifier)
        btn.setAccessibilityIdentifier(kMacElementIdentifier)
        btn.setAccessibilityTitle(kMacElementTitle)
        if let cell = btn.cell as? NSButtonCell {
            cell.setAccessibilityIdentifier(kMacElementIdentifier)
            cell.setAccessibilityTitle(kMacElementTitle)
        }
        btn.isEnabled = true
        btn.allowsMixedState = false
        btn.state = .off
        root.addSubview(btn)

        self.window = win
        self.checkbox = btn

        // Place behind active windows without activating app or stealing focus
        win.orderBack(nil)

        let winNum = win.windowNumber
        guard winNum > 0 else {
            fputs("real AppKit target failed to obtain positive NSWindow.windowNumber\n", stderr)
            triggerSingleWinnerShutdown(reason: "invalid_window_number")
            return
        }

        let profile = TargetIdentityProfile(
            targetKind: kTargetKindAppKitGui,
            windowTitle: kMacWindowTitle,
            windowIdentifier: kMacWindowIdentifier,
            elementIdentifier: kMacElementIdentifier,
            elementTitle: kMacElementTitle,
            windowNumber: winNum
        )
        let initialSnap = makeSnapshotOnMain()

        // Independent GCD watchdog enforces maxLifetimeMs without depending on main RunLoop availability
        let watchdog = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        watchdog.schedule(deadline: .now() + .milliseconds(config.maxLifetimeMs))
        watchdog.setEventHandler { [weak self] in
            self?.triggerSingleWinnerShutdown(reason: "duration_elapsed")
        }
        watchdog.resume()
        expiryWatchdog = watchdog

        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        let sInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: DispatchQueue.global(qos: .utility))
        sInt.setEventHandler { [weak self] in self?.triggerSingleWinnerShutdown(reason: "sigint") }
        sInt.resume()
        sigIntSource = sInt

        let sTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .utility))
        sTerm.setEventHandler { [weak self] in self?.triggerSingleWinnerShutdown(reason: "sigterm") }
        sTerm.resume()
        sigTermSource = sTerm

        // Schedule sampling timer in .common RunLoop modes so tracking/modal loops cannot pause observation
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in
            _ = self?.makeSnapshotOnMain()
        }
        RunLoop.main.add(timer, forMode: .common)
        sampleTimer = timer

        // Perform bounded emitReady + stdin NDJSON loop entirely off the main thread so main thread never blocks on stdout
        let channelRef = self.channel
        let thread = Thread { [weak self] in
            guard let self = self else { return }
            if !channelRef.emitReady(profile: profile, initial: initialSnap) {
                self.triggerSingleWinnerShutdown(reason: "stdout_backpressure_or_broken_pipe")
                return
            }
            channelRef.runStdinLoop(provider: self) { reason in
                self.triggerSingleWinnerShutdown(reason: reason)
            }
        }
        thread.name = "flops-target-ndjson-stdin"
        thread.start()
    }
}

@main
struct AppKitCheckboxTargetEntry {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        guard let config = TargetSessionConfig.fromEnvironment() else {
            fputs("missing/invalid Flops acceptance session environment variables or unexpected CLI arguments\n", stderr)
            Foundation.exit(2)
        }
        // Real AppKit GUI target MUST reject ANY FLOPS_ACCEPTANCE_SELFTEST_DOUBLE value
        guard config.selftestDoubleRaw == nil else {
            fputs("real AppKit target refuses to launch when FLOPS_ACCEPTANCE_SELFTEST_DOUBLE is present\n", stderr)
            Foundation.exit(3)
        }
        // Fail-closed: refuse to launch if STDOUT_FILENO cannot be verified as O_NONBLOCK (never fall back to blocking)
        guard BoundedNdjsonChannel.configureNonBlockingFd(STDOUT_FILENO) else {
            fputs("failed to configure STDOUT_FILENO as O_NONBLOCK; refusing blocking fallback\n", stderr)
            Foundation.exit(4)
        }
        // Process-local in-memory Resume disable ONLY (volatile NSRegistrationDomain; NEVER writes global defaults)
        UserDefaults.standard.register(defaults: [
            "NSQuitAlwaysKeepsWindows": false,
            "ApplePersistenceIgnoreState": true,
        ])
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = SingleCheckboxAppDelegate(config: config)
        app.delegate = delegate
        app.run()
    }
}
