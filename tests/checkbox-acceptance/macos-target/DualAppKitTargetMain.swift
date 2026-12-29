import AppKit
import Foundation

// ============================================================================
// Minimal Non-Activating Native AppKit Dual-Slot Checkbox Target (macOS)
// - Additive source for dual-target concurrent Direct-UI acceptance (Slot A / B).
// - Leaves existing single-window AppKitTargetMain.swift 100% untouched.
// - Fixed staggered screen frame per slot (A: x=40,y=80; B: x=480,y=80),
//   strictly non-activating (canBecomeKey=false, canBecomeMain=false).
// - Records truthful target-side AX interval [startNs, endNs] on system-wide
//   CLOCK_UPTIME_RAW strictly around real AppKit AXPress execution inside
//   `NSButtonCell.accessibilityPerformAction(.press)` (ZERO sleep/delay,
//   NEVER wraps counter increment in onCheckboxAction!).
// - On macOS AppKit, stock `NSButton.accessibilityPerformPress()` delegates to
//   `NSCell.accessibilityPerformPress()`, which synchronously invokes
//   `NSButtonCell.accessibilityPerformAction(.press)` -> `NSButtonCell.performClick:`
//   -> `NSControl.sendAction:to:` -> `onCheckboxAction`, and then stock `NSCell`
//   returns `false`. Therefore we do NOT override `accessibilityPerformPress()`
//   (preserving stock AppKit dispatch/return semantics) and instead instrument the
//   actual `accessibilityPerformAction(.press)` implementation with strict triple
//   synchronous coverage proof inside `[startNs, endNs]`:
//     1) `performClick(_:)` observed inside `[startNs, endNs]`
//     2) `actionCount` incremented by exactly 1 inside `[startNs, endNs]`
//     3) `checkbox.state` transitioned inside `[startNs, endNs]` and `endNs > startNs`.
//   Any failure of these 3 synchronous conditions records `performedOk = false` (fail-closed).
// - `actionCount` and `checked` state are observed independently via target/action
//   and NSButton.state; if AXPress did not run, actionIntervals remains empty!
// - Records real human pointer input (mouseDown/scrollWheel) landing strictly on
//   the window's NON-CONTROL area (outside checkbox.frame) using CLOCK_UPTIME_RAW
//   (ZERO coordinates stored or transmitted; ZERO keycode capture).
// - NEVER launched by headless tests; typechecked out-of-repo only in Step 1.
// ============================================================================

final class NonActivatingDualTargetWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class InstrumentedAxCheckboxCell: NSButtonCell {
    var onPerformPressActionAround: ((String, () -> Void) -> Void)?
    var onPerformClickObserved: (() -> Void)?

    override func accessibilityPerformAction(_ action: NSAccessibility.Action) {
        if action == .press, let wrapper = onPerformPressActionAround {
            wrapper("cell_action") { super.accessibilityPerformAction(action) }
            return
        }
        super.accessibilityPerformAction(action)
    }

    override func performClick(_ sender: Any?) {
        onPerformClickObserved?()
        super.performClick(sender)
    }
}

final class InstrumentedAxCheckboxButton: NSButton {
    override class var cellClass: AnyClass? {
        get { InstrumentedAxCheckboxCell.self }
        set {}
    }

    var onPerformPressActionAround: ((String, () -> Void) -> Void)? {
        didSet {
            if let c = self.cell as? InstrumentedAxCheckboxCell {
                c.onPerformPressActionAround = onPerformPressActionAround
            }
        }
    }

    var onPerformClickObserved: (() -> Void)? {
        didSet {
            if let c = self.cell as? InstrumentedAxCheckboxCell {
                c.onPerformClickObserved = onPerformClickObserved
            }
        }
    }

    override func accessibilityPerformAction(_ action: NSAccessibility.Action) {
        if action == .press, let wrapper = onPerformPressActionAround {
            wrapper("button_action") { super.accessibilityPerformAction(action) }
            return
        }
        super.accessibilityPerformAction(action)
    }

    override func performClick(_ sender: Any?) {
        onPerformClickObserved?()
        super.performClick(sender)
    }
}

final class DualAxPressActionRecorder {
    private var axPressCount: Int = 0
    private var axPressDepth: Int = 0
    private var performClickObservedInCurrentPress: Bool = false
    private(set) var actionIntervals: [DualActionInterval] = []

    func notePerformClickObserved() {
        if axPressDepth > 0 {
            performClickObservedInCurrentPress = true
        }
    }

    func runAroundPressAction(
        route: String,
        readActionCount: () -> Int,
        readState: () -> NSControl.StateValue?,
        onRecorded: () -> Void,
        body: () -> Void
    ) {
        let isOuter = (axPressDepth == 0)
        axPressDepth += 1
        if isOuter {
            performClickObservedInCurrentPress = false
        }
        let countBefore = isOuter ? readActionCount() : 0
        let stateBefore = isOuter ? readState() : nil
        let startNs = isOuter ? dualMonotonicNowNs() : 0
        body()
        let endNs = isOuter ? dualMonotonicNowNs() : 0
        let countAfter = isOuter ? readActionCount() : 0
        let stateAfter = isOuter ? readState() : nil
        let clickedInside = isOuter ? performClickObservedInCurrentPress : false
        axPressDepth -= 1
        if isOuter {
            let actionObservedInside =
                clickedInside &&
                (countAfter == countBefore + 1) &&
                (stateAfter != stateBefore) &&
                (endNs > startNs)
            axPressCount += 1
            if actionIntervals.count < kDualMaxRecordedActionIntervals {
                actionIntervals.append(
                    DualActionInterval(
                        seq: axPressCount,
                        path: kDualAxPressPath,
                        route: route,
                        performedOk: actionObservedInside,
                        startNs: startNs,
                        endNs: endNs
                    )
                )
            }
            onRecorded()
        }
    }
}

final class NonControlInputObserverView: NSView {
    weak var checkboxRef: NSButton?
    var onNonControlPointerInput: ((String, UInt64) -> Void)?

    // Required on macOS AppKit for non-key windows (canBecomeKey == false):
    // without acceptsFirstMouse -> true, AppKit drops the initial left mouseDown
    // before delivering it to mouseDown(with:).
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        return true
    }

    // Route hits inside the checkbox to NSButton normally; route all other hits
    // inside content bounds (including static label subviews) to self so non-control
    // takeover clicks never get absorbed by child labels.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let localPt = convert(point, from: superview)
        guard bounds.contains(localPt) else {
            return nil
        }
        if let cb = checkboxRef, cb.frame.contains(localPt) {
            return cb.hitTest(localPt) ?? cb
        }
        return self
    }

    private func isInsideCheckbox(_ event: NSEvent) -> Bool {
        guard let cb = checkboxRef else { return false }
        let pt = convert(event.locationInWindow, from: nil)
        return cb.frame.contains(pt)
    }

    override func mouseDown(with event: NSEvent) {
        if !isInsideCheckbox(event) {
            onNonControlPointerInput?("mouse_button", dualMonotonicNowNs())
        }
        super.mouseDown(with: event)
    }

    override func rightMouseDown(with event: NSEvent) {
        if !isInsideCheckbox(event) {
            onNonControlPointerInput?("mouse_button", dualMonotonicNowNs())
        }
        super.rightMouseDown(with: event)
    }

    override func otherMouseDown(with event: NSEvent) {
        if !isInsideCheckbox(event) {
            onNonControlPointerInput?("mouse_button", dualMonotonicNowNs())
        }
        super.otherMouseDown(with: event)
    }

    override func scrollWheel(with event: NSEvent) {
        if !isInsideCheckbox(event) {
            onNonControlPointerInput?("mouse_scroll", dualMonotonicNowNs())
        }
        super.scrollWheel(with: event)
    }
}

final class DualCheckboxAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, DualTargetStateProvider, @unchecked Sendable {
    private let config: DualTargetSessionConfig
    private let channel: DualBoundedNdjsonChannel
    private let snapshotLock = NSLock()
    private let exitQueue = DispatchQueue(label: "flops.acceptance.dual_target.exit", qos: .utility)

    private var window: NonActivatingDualTargetWindow?
    private var checkbox: InstrumentedAxCheckboxButton?
    private var actionCount: Int = 0
    private let axPressRecorder = DualAxPressActionRecorder()
    private var nonControlInputCount: Int = 0
    private var lastNonControlInputNs: UInt64 = 0
    private var lastNonControlInputKind: String = "none"

    private var selfBecameFrontmost: Bool = false
    private var selfBecameActive: Bool = false
    private var anyWindowBecameKeyOrMain: Bool = false
    private var latestSnapshot: DualTargetCheckboxSnapshot

    private var sampleTimer: Timer?
    private var workspaceActivateObserver: NSObjectProtocol?
    private var appWillActivateObserver: NSObjectProtocol?
    private var expiryWatchdog: DispatchSourceTimer?
    private var sigIntSource: DispatchSourceSignal?
    private var sigTermSource: DispatchSourceSignal?
    private var uiClosedConfirmed: Bool = false
    private var windowAlreadyClosing: Bool = false

    init(config: DualTargetSessionConfig) {
        self.config = config
        self.channel = DualBoundedNdjsonChannel(config: config)
        self.latestSnapshot = DualTargetCheckboxSnapshot(
            checked: false,
            disabled: false,
            actionCount: 0,
            selfBecameFrontmost: false,
            selfBecameActive: false,
            anyWindowBecameKeyOrMain: false
        )
        super.init()
    }

    private func publishSnapshot(_ snap: DualTargetCheckboxSnapshot) {
        snapshotLock.lock()
        latestSnapshot = snap
        snapshotLock.unlock()
    }

    private func readCachedSnapshot() -> DualTargetCheckboxSnapshot {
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

    private func makeSnapshotOnMain() -> DualTargetCheckboxSnapshot {
        sampleOwnActivationOnMain()
        let isChecked = (checkbox?.state == .on)
        let isDisabled = !(checkbox?.isEnabled ?? false)
        let snap = DualTargetCheckboxSnapshot(
            checked: isChecked,
            disabled: isDisabled,
            actionCount: actionCount,
            selfBecameFrontmost: selfBecameFrontmost,
            selfBecameActive: selfBecameActive,
            anyWindowBecameKeyOrMain: anyWindowBecameKeyOrMain,
            clockSource: kDualClockSourceDarwin,
            actionIntervals: axPressRecorder.actionIntervals,
            nonControlInputCount: nonControlInputCount,
            lastNonControlInputNs: lastNonControlInputNs,
            lastNonControlInputKind: lastNonControlInputKind
        )
        publishSnapshot(snap)
        return snap
    }

    func readSnapshot() -> DualTargetCheckboxSnapshot {
        if Thread.isMainThread {
            return makeSnapshotOnMain()
        }
        if channel.isShutdownRequested() {
            return readCachedSnapshot()
        }
        let sem = DispatchSemaphore(value: 0)
        var captured: DualTargetCheckboxSnapshot?
        DispatchQueue.main.async { [weak self] in
            if let self = self, !self.uiClosedConfirmed {
                captured = self.makeSnapshotOnMain()
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + .milliseconds(100))
        return captured ?? readCachedSnapshot()
    }

    // Independent target/action counter ONLY (NEVER times counter increment!).
    @objc private func onCheckboxAction(_ sender: NSButton) {
        guard sender === checkbox else { return }
        actionCount += 1
        _ = makeSnapshotOnMain()
    }

    private func runInstrumentedAxPressAction(route: String, body: () -> Void) {
        axPressRecorder.runAroundPressAction(
            route: route,
            readActionCount: { [weak self] in self?.actionCount ?? 0 },
            readState: { [weak self] in self?.checkbox?.state },
            onRecorded: { [weak self] in _ = self?.makeSnapshotOnMain() },
            body: body
        )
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

    // Convert protocol top-left outer coordinates on the primary display (NSScreen.screens.first)
    // into AppKit bottom-left screen coordinates, keeping the window strictly inside visibleFrame
    // (clear of the menu bar, Dock, and bottom-left Emergency Stop HUD).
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

        let win = NonActivatingDualTargetWindow(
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

        let root = NonControlInputObserverView(frame: NSRect(x: 0, y: 0, width: slot.width, height: slot.height))
        win.contentView = root

        // Upper strip holds the standard checkbox subclass (explicitly guaranteed to use
        // InstrumentedAxCheckboxCell + switch button type); lower area is a dedicated non-control takeover zone.
        let btn = InstrumentedAxCheckboxButton(frame: NSRect(x: 24, y: 96, width: 320, height: 26))
        if !(btn.cell is InstrumentedAxCheckboxCell) {
            let customCell = InstrumentedAxCheckboxCell(textCell: slot.elementTitle)
            btn.cell = customCell
        }
        btn.setButtonType(.switch)
        btn.title = slot.elementTitle
        btn.target = self
        btn.action = #selector(onCheckboxAction(_:))
        btn.onPerformPressActionAround = { [weak self] route, body in
            guard let self = self else { body(); return }
            self.runInstrumentedAxPressAction(route: route, body: body)
        }
        btn.onPerformClickObserved = { [weak self] in
            self?.axPressRecorder.notePerformClickObserved()
        }
        btn.identifier = NSUserInterfaceItemIdentifier(slot.elementIdentifier)
        btn.setAccessibilityIdentifier(slot.elementIdentifier)
        btn.setAccessibilityTitle(slot.elementTitle)
        if let cell = btn.cell as? NSButtonCell {
            cell.setAccessibilityIdentifier(slot.elementIdentifier)
            cell.setAccessibilityTitle(slot.elementTitle)
        }
        btn.isEnabled = true
        btn.allowsMixedState = false
        btn.state = .off
        root.addSubview(btn)

        let safeZoneLabel = NSTextField(labelWithString: "Non-control takeover zone (\(slot.rawValue))")
        safeZoneLabel.frame = NSRect(x: 24, y: 24, width: 320, height: 20)
        safeZoneLabel.isSelectable = false
        root.addSubview(safeZoneLabel)

        root.checkboxRef = btn
        root.onNonControlPointerInput = { [weak self] kind, tsNs in
            guard let self = self else { return }
            self.nonControlInputCount += 1
            self.lastNonControlInputNs = tsNs
            self.lastNonControlInputKind = kind
            _ = self.makeSnapshotOnMain()
        }

        self.window = win
        self.checkbox = btn
        // Order visibly once at normal window level without activating or stealing key/main focus.
        win.orderFrontRegardless()

        let winNum = win.windowNumber
        guard winNum > 0 else {
            fputs("dual AppKit target failed to obtain positive NSWindow.windowNumber\n", stderr)
            triggerSingleWinnerShutdown(reason: "invalid_window_number")
            return
        }

        let profile = DualTargetIdentityProfile(
            slot: slot,
            targetKind: kDualTargetKindAppKitGui,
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

        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in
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
        thread.name = "flops-dual-target-ndjson-stdin"
        thread.start()
    }
}

@main
struct DualAppKitCheckboxTargetEntry {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        guard let config = DualTargetSessionConfig.fromEnvironment() else {
            fputs("missing/invalid Flops dual acceptance session env vars or unexpected CLI arguments\n", stderr)
            Foundation.exit(2)
        }
        guard config.selftestDoubleRaw == nil else {
            fputs("dual AppKit target refuses to launch when FLOPS_ACCEPTANCE_SELFTEST_DOUBLE is present\n", stderr)
            Foundation.exit(3)
        }
        guard DualBoundedNdjsonChannel.configureNonBlockingFd(STDOUT_FILENO) else {
            fputs("failed to configure STDOUT_FILENO as O_NONBLOCK; refusing blocking fallback\n", stderr)
            Foundation.exit(4)
        }
        UserDefaults.standard.register(defaults: [
            "NSQuitAlwaysKeepsWindows": false,
            "ApplePersistenceIgnoreState": true,
        ])
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = DualCheckboxAppDelegate(config: config)
        app.delegate = delegate
        app.run()
    }
}
