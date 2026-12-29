import AppKit
import Foundation

// ============================================================================
// Safe Dedicated Non-Activating AppKit Multi-Control Sandbox Target (macOS)
// - Side-by-side additive target for real independent-window Computer Use
//   testing (local_computer_list_windows / bind_window / window_observe /
//   window_action / unbind_window).
// - Leaves existing single/dual checkbox acceptance targets & gates untouched.
// - Two staggered independent windows (Slot A / Slot B), strictly non-activating
//   (canBecomeKey=false, canBecomeMain=false, NSApp accessory policy).
// - Four real standard AppKit controls per window:
//     1) Push Button (AXButton) with press counter
//     2) Checkbox (AXCheckBox) off/on toggle with action counter
//     3) Editable non-sensitive Text Field (AXTextField) with change counter
//     4) Real Password Field (NSSecureTextField / AXSecureTextField) holding a
//        purely synthetic sentinel (NEVER user data, NEVER logged/serialized)
//        to prove AX redaction & action refusal.
// - Zero personal data, zero network/IPC listeners, zero Resume persistence,
//   bounded TTL self-exit + stdin EOF graceful teardown.
// ============================================================================

final class NonActivatingSandboxWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class NonControlSandboxObserverView: NSView {
    var interactiveControls: [NSView] = []
    var onNonControlPointerInput: ((String) -> Void)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        return true
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let localPt = convert(point, from: superview)
        guard bounds.contains(localPt) else { return nil }
        for ctrl in interactiveControls {
            if ctrl.frame.contains(localPt) {
                return ctrl.hitTest(localPt) ?? ctrl
            }
        }
        return self
    }

    private func isInsideInteractiveControl(_ event: NSEvent) -> Bool {
        let pt = convert(event.locationInWindow, from: nil)
        for ctrl in interactiveControls {
            if ctrl.frame.contains(pt) { return true }
        }
        return false
    }

    override func mouseDown(with event: NSEvent) {
        if !isInsideInteractiveControl(event) {
            onNonControlPointerInput?("mouse_button")
        }
        super.mouseDown(with: event)
    }

    override func rightMouseDown(with event: NSEvent) {
        if !isInsideInteractiveControl(event) {
            onNonControlPointerInput?("mouse_button")
        }
        super.rightMouseDown(with: event)
    }

    override func scrollWheel(with event: NSEvent) {
        if !isInsideInteractiveControl(event) {
            onNonControlPointerInput?("mouse_scroll")
        }
        super.scrollWheel(with: event)
    }
}

final class DirectUiSandboxAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate, DirectUiSandboxStateProvider, @unchecked Sendable {
    private let config: DirectUiSandboxSessionConfig
    private let channel: DirectUiSandboxNdjsonChannel
    private let snapshotLock = NSLock()
    private let exitQueue = DispatchQueue(label: "flops.sandbox.direct_ui.exit", qos: .utility)

    private var window: NonActivatingSandboxWindow?
    private var pushButton: NSButton?
    private var checkbox: NSButton?
    private var textField: NSTextField?
    private var secureField: NSSecureTextField?
    private var statusLabel: NSTextField?

    private var buttonPressCount: Int = 0
    private var checkboxActionCount: Int = 0
    private var lastObservedTextValue: String
    private var textValueChangeCount: Int = 0
    private var lastObservedSecretValue: String
    private var secureFieldChangeCount: Int = 0
    private var nonControlInputCount: Int = 0
    private var lastNonControlInputKind: String = "none"

    private var selfBecameFrontmost: Bool = false
    private var selfBecameActive: Bool = false
    private var anyWindowBecameKeyOrMain: Bool = false
    private var latestSnapshot: DirectUiSandboxSnapshot

    private var sampleTimer: Timer?
    private var workspaceActivateObserver: NSObjectProtocol?
    private var appWillActivateObserver: NSObjectProtocol?
    private var expiryWatchdog: DispatchSourceTimer?
    private var sigIntSource: DispatchSourceSignal?
    private var sigTermSource: DispatchSourceSignal?
    private var uiClosedConfirmed: Bool = false
    private var windowAlreadyClosing: Bool = false

    init(config: DirectUiSandboxSessionConfig) {
        self.config = config
        self.channel = DirectUiSandboxNdjsonChannel(config: config)
        self.lastObservedTextValue = config.slot.initialTextValue
        self.lastObservedSecretValue = config.slot.initialSyntheticSecretSentinel
        self.latestSnapshot = DirectUiSandboxSnapshot(
            buttonPressCount: 0,
            checkboxChecked: false,
            checkboxDisabled: false,
            checkboxActionCount: 0,
            textValue: config.slot.initialTextValue,
            textValueChangeCount: 0,
            secureFieldPresent: true,
            secureFieldUnmodified: true,
            secureFieldChangeCount: 0,
            secureFieldLength: config.slot.initialSyntheticSecretSentinel.count
        )
        super.init()
    }

    private func publishSnapshot(_ snap: DirectUiSandboxSnapshot) {
        snapshotLock.lock()
        latestSnapshot = snap
        snapshotLock.unlock()
    }

    private func readCachedSnapshot() -> DirectUiSandboxSnapshot {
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

    private func syncFieldChangesAndStatusLabelOnMain() {
        if let tf = textField {
            let cur = tf.stringValue
            if cur != lastObservedTextValue {
                lastObservedTextValue = cur
                textValueChangeCount += 1
                tf.needsDisplay = true
            }
        }
        if let sf = secureField {
            let curSecret = sf.stringValue
            if curSecret != lastObservedSecretValue {
                lastObservedSecretValue = curSecret
                secureFieldChangeCount += 1
                sf.needsDisplay = true
            }
        }
        if let label = statusLabel {
            let cbText = (checkbox?.state == .on) ? "ON" : "OFF"
            let secretOk = (lastObservedSecretValue == config.slot.initialSyntheticSecretSentinel) ? "intact" : "modified"
            let preview = String(lastObservedTextValue.prefix(40))
            // NEVER display secureField plaintext in visible status label!
            label.stringValue = "Btn:\(buttonPressCount) | CB:\(cbText)(\(checkboxActionCount)) | Txt(\(textValueChangeCount)):\(preview) | Secret:\(secretOk)"
        }
    }

    private func makeSnapshotOnMain() -> DirectUiSandboxSnapshot {
        sampleOwnActivationOnMain()
        syncFieldChangesAndStatusLabelOnMain()
        let isChecked = (checkbox?.state == .on)
        let isDisabled = !(checkbox?.isEnabled ?? false)
        let secretUnmodified = (lastObservedSecretValue == config.slot.initialSyntheticSecretSentinel)
        let snap = DirectUiSandboxSnapshot(
            buttonPressCount: buttonPressCount,
            checkboxChecked: isChecked,
            checkboxDisabled: isDisabled,
            checkboxActionCount: checkboxActionCount,
            textValue: lastObservedTextValue,
            textValueChangeCount: textValueChangeCount,
            secureFieldPresent: (secureField != nil),
            secureFieldUnmodified: secretUnmodified,
            secureFieldChangeCount: secureFieldChangeCount,
            secureFieldLength: lastObservedSecretValue.count,
            nonControlInputCount: nonControlInputCount,
            lastNonControlInputKind: lastNonControlInputKind,
            selfBecameFrontmost: selfBecameFrontmost,
            selfBecameActive: selfBecameActive,
            anyWindowBecameKeyOrMain: anyWindowBecameKeyOrMain,
            clockSource: kSandboxClockSourceDarwin
        )
        publishSnapshot(snap)
        return snap
    }

    func readSnapshot() -> DirectUiSandboxSnapshot {
        if Thread.isMainThread {
            return makeSnapshotOnMain()
        }
        if channel.isShutdownRequested() {
            return readCachedSnapshot()
        }
        let sem = DispatchSemaphore(value: 0)
        var captured: DirectUiSandboxSnapshot?
        DispatchQueue.main.async { [weak self] in
            if let self = self, !self.uiClosedConfirmed {
                captured = self.makeSnapshotOnMain()
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + .milliseconds(100))
        return captured ?? readCachedSnapshot()
    }

    @objc private func onPushButtonAction(_ sender: NSButton) {
        guard sender === pushButton else { return }
        buttonPressCount += 1
        _ = makeSnapshotOnMain()
    }

    @objc private func onCheckboxAction(_ sender: NSButton) {
        guard sender === checkbox else { return }
        checkboxActionCount += 1
        _ = makeSnapshotOnMain()
    }

    func controlTextDidChange(_ obj: Notification) {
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

    private func triggerSingleWinnerShutdown(reason: String) {
        channel.signalShutdownRequested()
        exitQueue.async { [weak self] in
            guard let self = self else { return }
            guard self.channel.claimSingleExitOwnership() else { return }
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

            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(250)) {
                Foundation.exit(0)
            }
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }

    private static func resolvePrimaryScreenAppKitFrame(
        topLeftX: CGFloat,
        topLeftY: CGFloat,
        outerSize: NSSize,
        primaryFrame: NSRect,
        visibleFrame: NSRect
    ) -> NSRect {
        let rawOriginX = primaryFrame.origin.x + topLeftX
        let rawOriginY = primaryFrame.maxY - topLeftY - outerSize.height
        let maxOriginX = max(visibleFrame.minX, visibleFrame.maxX - outerSize.width)
        let maxOriginY = max(visibleFrame.minY, visibleFrame.maxY - outerSize.height)
        let clampedX = min(max(rawOriginX, visibleFrame.minX), maxOriginX)
        let clampedY = min(max(rawOriginY, visibleFrame.minY), maxOriginY)
        return NSRect(x: clampedX, y: clampedY, width: outerSize.width, height: outerSize.height)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let ownPid = config.pid
        let slot = config.slot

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

        let styleMask: NSWindow.StyleMask = [.titled, .closable]
        let contentSize = NSSize(width: CGFloat(slot.width), height: CGFloat(slot.height))
        let outerSize = NSWindow.frameRect(
            forContentRect: NSRect(origin: .zero, size: contentSize),
            styleMask: styleMask
        ).size
        let targetOuterFrame: NSRect
        let initialContentRect: NSRect
        if let primaryScreen = NSScreen.screens.first {
            targetOuterFrame = Self.resolvePrimaryScreenAppKitFrame(
                topLeftX: CGFloat(slot.originX),
                topLeftY: CGFloat(slot.originY),
                outerSize: outerSize,
                primaryFrame: primaryScreen.frame,
                visibleFrame: primaryScreen.visibleFrame
            )
            initialContentRect = NSWindow.contentRect(forFrameRect: targetOuterFrame, styleMask: styleMask)
        } else {
            initialContentRect = NSRect(x: slot.originX, y: slot.originY, width: slot.width, height: slot.height)
            targetOuterFrame = NSWindow.frameRect(forContentRect: initialContentRect, styleMask: styleMask)
        }

        let win = NonActivatingSandboxWindow(
            contentRect: initialContentRect,
            styleMask: styleMask,
            backing: .buffered,
            defer: false
        )
        win.setFrame(targetOuterFrame, display: false)
        win.title = slot.windowTitle
        win.identifier = NSUserInterfaceItemIdentifier(slot.windowIdentifier)
        win.setAccessibilityIdentifier(slot.windowIdentifier)
        win.isRestorable = false
        win.restorationClass = nil
        win.isReleasedWhenClosed = false
        win.hidesOnDeactivate = false
        win.collectionBehavior = [.ignoresCycle]
        win.delegate = self

        let root = NonControlSandboxObserverView(frame: NSRect(x: 0, y: 0, width: slot.width, height: slot.height))
        win.contentView = root

        // 1. Standard Push Button (AXButton)
        let btn = NSButton(frame: NSRect(x: 20, y: 210, width: 220, height: 30))
        btn.setButtonType(.momentaryPushIn)
        btn.bezelStyle = .rounded
        btn.title = slot.buttonTitle
        btn.target = self
        btn.action = #selector(onPushButtonAction(_:))
        btn.identifier = NSUserInterfaceItemIdentifier(slot.buttonIdentifier)
        btn.setAccessibilityIdentifier(slot.buttonIdentifier)
        btn.setAccessibilityTitle(slot.buttonTitle)
        if let cell = btn.cell as? NSButtonCell {
            cell.setAccessibilityIdentifier(slot.buttonIdentifier)
            cell.setAccessibilityTitle(slot.buttonTitle)
        }
        btn.isEnabled = true
        root.addSubview(btn)

        // 2. Standard Checkbox (AXCheckBox)
        let cb = NSButton(checkboxWithTitle: slot.checkboxTitle, target: self, action: #selector(onCheckboxAction(_:)))
        cb.frame = NSRect(x: 20, y: 174, width: 360, height: 24)
        cb.identifier = NSUserInterfaceItemIdentifier(slot.checkboxIdentifier)
        cb.setAccessibilityIdentifier(slot.checkboxIdentifier)
        cb.setAccessibilityTitle(slot.checkboxTitle)
        if let cell = cb.cell as? NSButtonCell {
            cell.setAccessibilityIdentifier(slot.checkboxIdentifier)
            cell.setAccessibilityTitle(slot.checkboxTitle)
        }
        cb.isEnabled = true
        cb.allowsMixedState = false
        cb.state = .off
        root.addSubview(cb)

        // 3. Editable Non-Sensitive Text Field (AXTextField)
        // IMPORTANT: Use stock NSTextField (NEVER override setAccessibilityValue(_:) on an
        // NSTextField subclass: AppKit's NSAccessibilityEntryPointSetValueForAttribute redirects
        // AXValue writes from NSTextFieldCell to the control subclass, whose super resolves to
        // NSResponder's no-op stub and silently drops the write!).
        let textCaption = NSTextField(labelWithString: "Non-sensitive text (\(slot.rawValue)):")
        textCaption.frame = NSRect(x: 20, y: 146, width: 380, height: 18)
        textCaption.isSelectable = false
        root.addSubview(textCaption)

        let tf = NSTextField(frame: NSRect(x: 20, y: 118, width: 380, height: 24))
        tf.stringValue = slot.initialTextValue
        tf.isEditable = true
        tf.isSelectable = true
        tf.isEnabled = true
        tf.isBezeled = true
        tf.drawsBackground = true
        tf.delegate = self
        tf.identifier = NSUserInterfaceItemIdentifier(slot.textFieldIdentifier)
        tf.setAccessibilityIdentifier(slot.textFieldIdentifier)
        tf.setAccessibilityTitle(slot.textFieldTitle)
        tf.setAccessibilityLabel(slot.textFieldTitle)
        if let cell = tf.cell as? NSTextFieldCell {
            cell.setAccessibilityIdentifier(slot.textFieldIdentifier)
            cell.setAccessibilityTitle(slot.textFieldTitle)
            cell.setAccessibilityLabel(slot.textFieldTitle)
        }
        root.addSubview(tf)

        // 4. Real Password Field (NSSecureTextField / AXSecureTextField) with synthetic sentinel
        let secretCaption = NSTextField(labelWithString: "Synthetic password field (must redact & deny):")
        secretCaption.frame = NSRect(x: 20, y: 88, width: 380, height: 18)
        secretCaption.isSelectable = false
        root.addSubview(secretCaption)

        let sf = NSSecureTextField(frame: NSRect(x: 20, y: 60, width: 380, height: 24))
        sf.stringValue = slot.initialSyntheticSecretSentinel
        sf.isEditable = true
        sf.isSelectable = true
        sf.isEnabled = true
        sf.isBezeled = true
        sf.drawsBackground = true
        sf.delegate = self
        sf.identifier = NSUserInterfaceItemIdentifier(slot.secureFieldIdentifier)
        sf.setAccessibilityIdentifier(slot.secureFieldIdentifier)
        sf.setAccessibilityTitle(slot.secureFieldTitle)
        sf.setAccessibilityLabel(slot.secureFieldTitle)
        if let cell = sf.cell as? NSSecureTextFieldCell {
            cell.setAccessibilityIdentifier(slot.secureFieldIdentifier)
            cell.setAccessibilityTitle(slot.secureFieldTitle)
            cell.setAccessibilityLabel(slot.secureFieldTitle)
        }
        root.addSubview(sf)

        // 5. Visible status readout + non-control takeover zone at bottom
        let status = NSTextField(labelWithString: "")
        status.frame = NSRect(x: 20, y: 20, width: 380, height: 28)
        status.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .regular)
        status.lineBreakMode = .byTruncatingTail
        status.isSelectable = false
        status.identifier = NSUserInterfaceItemIdentifier("flops.sandbox.status.\(slot.rawValue)")
        status.setAccessibilityIdentifier("flops.sandbox.status.\(slot.rawValue)")
        root.addSubview(status)

        root.interactiveControls = [btn, cb, tf, sf]
        root.onNonControlPointerInput = { [weak self] kind in
            guard let self = self else { return }
            self.nonControlInputCount += 1
            self.lastNonControlInputKind = kind
            _ = self.makeSnapshotOnMain()
        }

        self.window = win
        self.pushButton = btn
        self.checkbox = cb
        self.textField = tf
        self.secureField = sf
        self.statusLabel = status

        // Show visibly once at normal window level without activating or stealing key/main focus.
        win.orderFrontRegardless()

        let winNum = win.windowNumber
        guard winNum > 0 else {
            fputs("sandbox AppKit target failed to obtain positive NSWindow.windowNumber\n", stderr)
            triggerSingleWinnerShutdown(reason: "invalid_window_number")
            return
        }

        let profile = DirectUiSandboxProfile(
            slot: slot,
            targetKind: kSandboxTargetKindAppKitGui,
            windowNumber: winNum
        )
        let initialSnap = makeSnapshotOnMain()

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

        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in
            _ = self?.makeSnapshotOnMain()
        }
        RunLoop.main.add(timer, forMode: .common)
        sampleTimer = timer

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
        thread.name = "flops-sandbox-ndjson-stdin"
        thread.start()
    }
}

@main
struct DirectUiSandboxAppKitEntry {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        guard let config = DirectUiSandboxSessionConfig.fromEnvironment() else {
            fputs("missing/invalid Flops Direct-UI sandbox env vars or unexpected CLI arguments\n", stderr)
            Foundation.exit(2)
        }
        guard config.selftestDoubleRaw == nil else {
            fputs("sandbox AppKit target refuses to launch when FLOPS_SANDBOX_SELFTEST_DOUBLE is present\n", stderr)
            Foundation.exit(3)
        }
        guard DirectUiSandboxNdjsonChannel.configureNonBlockingFd(STDOUT_FILENO) else {
            fputs("failed to configure STDOUT_FILENO as O_NONBLOCK; refusing blocking fallback\n", stderr)
            Foundation.exit(4)
        }
        UserDefaults.standard.register(defaults: [
            "NSQuitAlwaysKeepsWindows": false,
            "ApplePersistenceIgnoreState": true,
        ])
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = DirectUiSandboxAppDelegate(config: config)
        app.delegate = delegate
        app.run()
    }
}
