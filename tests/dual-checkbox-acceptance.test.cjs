"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { EventEmitter } = require("node:events");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const { createComputerUseController } = require(path.join(root, "main/computerUse"));
const { createMacosComputerUseBackend } = require(path.join(root, "main/computerUseMacos"));
const {
  DUAL_FIXED_SCENARIO_ID,
  DUAL_AX_PRESS_PATH,
  DUAL_FIXED_WINDOW_RECTS,
  DUAL_TARGET_SPECS,
  PROTOCOL_VERSION,
  rectsOverlap,
  evaluateTargetActionOverlap,
} = require(path.join(root, "tests/checkbox-acceptance/dualTargetProtocol"));
const {
  assertDualAcceptanceRuntimeAllowed,
  createDualCheckboxAcceptanceHarness,
} = require(path.join(root, "tests/checkbox-acceptance/dualCheckboxAcceptanceHarness"));
const {
  verifyMacosYarnDevHostIdentityOfflineForTests,
} = require(path.join(root, "tests/checkbox-acceptance/macosYarnDevIdentity"));

function makeZeroPtrObs() {
  return {
    version: 1,
    observationValid: true,
    windowComplete: true,
    invalidReasons: [],
    observedExternalMouseEvents: 0,
    observedOwnMouseEchoEvents: 0,
    controlEpochDelta: 0,
    netCursorDisplacement: 0,
  };
}

function makeFakeScreen() {
  const disp = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 835 },
    scaleFactor: 2,
    rotation: 0,
  };
  const emitter = new EventEmitter();
  emitter.getPrimaryDisplay = () => disp;
  emitter.getAllDisplays = () => [disp];
  emitter.getCursorScreenPoint = () => ({ x: 200, y: 400 });
  return emitter;
}

function makeMockOverlayClass({ dropBorderLabelMatching = null, autoFinishLoad = true } = {}) {
  const instances = [];
  const sentMessages = [];
  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this._destroyed = false;
      this._visible = false;
      this._pendingLoad = false;
      this.ignoreMouseEvents = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => {
        if (
          dropBorderLabelMatching &&
          ch === "computer-use:border:update" &&
          typeof payload?.label === "string" &&
          payload.label.includes(dropBorderLabelMatching)
        ) {
          throw new Error("simulated_border_delivery_drop");
        }
        sentMessages.push({ title: opts.title, ch, label: payload?.label ?? null, state: payload?.state ?? null });
      };
      instances.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return !this._destroyed && this._visible; }
    setIgnoreMouseEvents(flag) { this.ignoreMouseEvents = Boolean(flag); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    loadFile() {
      this._pendingLoad = true;
      if (autoFinishLoad) this.finishLoad();
    }
    finishLoad() {
      if (this._destroyed || !this._pendingLoad) return;
      this._pendingLoad = false;
      this.webContents.emit("did-finish-load");
    }
    showInactive() { if (!this._destroyed) { this._visible = true; this.emit("show"); } }
    hide() { this._visible = false; }
    destroy() { this._destroyed = true; this._visible = false; this.emit("closed"); }
  }
  MockWin.instances = instances;
  MockWin.sentMessages = sentMessages;
  return MockWin;
}

function createFakeDualTargetChild({
  slot,
  pid,
  platform = "darwin",
  windowId,
  clockSource = null,
  autoReady = true,
  exitBeforeReady = false,
} = {}) {
  const spec = DUAL_TARGET_SPECS[platform][slot];
  const effectiveClock = clockSource || spec.clockSource;
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.shutdownReasons = [];
  child.state = {
    checked: false,
    disabled: false,
    actionCount: 0,
    selfBecameFrontmost: false,
    selfBecameActive: false,
    anyWindowBecameKeyOrMain: false,
    clockSource: effectiveClock,
    actionIntervals: [],
    nonControlInputCount: 0,
    lastNonControlInputNs: "0",
    lastNonControlInputKind: "none",
  };

  let sessionId = "";
  let nonce = "";
  let handshakeToken = "";
  let readyEmitted = false;

  child.emitReadyNow = () => {
    if (readyEmitted) return;
    readyEmitted = true;
    const frame = {
      protocolVersion: PROTOCOL_VERSION,
      type: "target:ready",
      slot,
      targetKind: spec.targetKind,
      windowNumber: platform === "darwin" ? windowId : 0,
      windowNativeHandle: platform === "win32" ? windowId : 0,
      sessionId,
      nonce,
      handshakeToken,
      pid,
      platform,
      scenarioId: DUAL_FIXED_SCENARIO_ID,
      clockSource: child.state.clockSource,
      windowTitle: spec.windowTitle,
      windowIdentifier: spec.windowIdentifier,
      elementIdentifier: spec.elementIdentifier,
      elementTitle: spec.elementTitle,
      windowRect: spec.windowRect,
      nonActivating: true,
      checked: child.state.checked,
      disabled: child.state.disabled,
      actionCount: child.state.actionCount,
      selfBecameFrontmost: child.state.selfBecameFrontmost,
      selfBecameActive: child.state.selfBecameActive,
      anyWindowBecameKeyOrMain: child.state.anyWindowBecameKeyOrMain,
      nonControlInputCount: child.state.nonControlInputCount,
      lastNonControlInputNs: String(child.state.lastNonControlInputNs),
      lastNonControlInputKind: child.state.lastNonControlInputKind,
      actionIntervals: child.state.actionIntervals,
    };
    child.stdout.emit("data", `${JSON.stringify(frame)}\n`);
  };

  child.stdin = {
    destroyed: false,
    write: (raw) => {
      for (const line of String(raw).split("\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === "target:read-state") {
          const resp = {
            protocolVersion: PROTOCOL_VERSION,
            type: "target:state",
            slot,
            sessionId,
            nonce,
            reqId: msg.reqId,
            pid,
            clockSource: child.state.clockSource,
            checked: child.state.checked,
            disabled: child.state.disabled,
            actionCount: child.state.actionCount,
            selfBecameFrontmost: child.state.selfBecameFrontmost,
            selfBecameActive: child.state.selfBecameActive,
            anyWindowBecameKeyOrMain: child.state.anyWindowBecameKeyOrMain,
            actionIntervals: child.state.actionIntervals,
            nonControlInputCount: child.state.nonControlInputCount,
            lastNonControlInputNs: String(child.state.lastNonControlInputNs),
            lastNonControlInputKind: child.state.lastNonControlInputKind,
          };
          setImmediate(() => child.stdout.emit("data", `${JSON.stringify(resp)}\n`));
        } else if (msg.type === "target:shutdown") {
          child.shutdownReasons.push(msg.reason || "shutdown");
          setImmediate(() => {
            child.stdout.emit("data", `${JSON.stringify({
              protocolVersion: PROTOCOL_VERSION,
              type: "target:bye",
              slot,
              sessionId,
              nonce,
              pid,
              reason: msg.reason || "shutdown",
            })}\n`);
            child.emit("exit", 0);
          });
        }
      }
    },
    end: () => {},
  };

  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      child.emit("exit", 0);
    }
  };

  child.attachEnv = (env) => {
    sessionId = env.FLOPS_ACCEPTANCE_SESSION_ID;
    nonce = env.FLOPS_ACCEPTANCE_NONCE;
    handshakeToken = env.FLOPS_ACCEPTANCE_HANDSHAKE;
    if (exitBeforeReady) {
      setImmediate(() => child.emit("exit", 1));
    } else if (autoReady) {
      setImmediate(() => child.emitReadyNow());
    }
  };

  return child;
}

/**
 * REAL createComputerUseController + simulated OS/native boundary (shared lossless CLOCK_UPTIME_RAW BigInt,
 * faithful watch-OFF zero-seq-gap & watch-ON generation semantics, real HUD, real computerUseDirectUiSessions).
 */
function createRealHostControllerWithOsBoundary({
  platform = "darwin",
  initialEnabled = true,
  controlPid = 9000,
  startUptimeRawNs = 10000000000000000000n, // > 2^53-1 (~115 days uptime) to verify lossless UInt64 handling!
  exposeMonotonicClock = true,
  dropBorderLabelMatching = null,
  autoFinishHudLoad = true,
  scopedHandler = null,
} = {}) {
  let enabled = initialEnabled;
  let fgWin = { pid: controlPid, window_id: 99000 };
  let uptimeRawNs = BigInt(startUptimeRawNs);
  const clockSource = platform === "win32" ? "win32_qpc_monotonic_ns" : "darwin_clock_uptime_raw_ns";
  let nextWatchGen = 1;
  let activeWatchGen = 0;
  let seq = 0;
  let signals = [];
  let emitBackendEvent = null;

  const advanceClockNs = (deltaNs = 1000n) => {
    uptimeRawNs += BigInt(deltaNs);
    return uptimeRawNs;
  };

  const OverlayWin = makeMockOverlayClass({ dropBorderLabelMatching, autoFinishLoad: autoFinishHudLoad });

  const ctrl = createComputerUseController({
    platform,
    BrowserWindow: OverlayWin,
    screen: makeFakeScreen(),
    powerMonitor: new EventEmitter(),
    hudAutoHideMs: 200,
    preemptStopGraceMs: 200,
    experimentalDirectUiEnabled: false,
    multiSessionDirectUiEnabled: true,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => {
        if (Object.prototype.hasOwnProperty.call(p, "computerUseEnabled")) enabled = Boolean(p.computerUseEnabled);
      },
    },
    backendOverride: ({ onEvent }) => {
      emitBackendEvent = onEvent;
      return {
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true, status: "granted" },
          screenRecording: { granted: true, status: "granted" },
          inputDesktopAccessible: true,
          listenerHealthy: true,
          faultListenerLost: false,
          cooldownRemainingMs: 0,
          controlEpoch: 1,
          foregroundWindow: fgWin,
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => fgWin,
        ...(exposeMonotonicClock
          ? {
              readMonotonicClockInternal: () => ({
                ok: true,
                clockSource,
                nowNs: advanceClockNs(1000n).toString(),
              }),
            }
          : {}),
        supportsConcurrentDirectUi: () => true,
        setScopedTakeoverWatch: (active) => {
          if (active) {
            if (activeWatchGen === 0) {
              activeWatchGen = ++nextWatchGen;
              seq = 0;
              signals = [];
            }
          } else {
            activeWatchGen = 0;
            nextWatchGen += 1;
            seq = 0;
            signals = [];
          }
          return { ok: true, watchActive: activeWatchGen !== 0, monitorGen: activeWatchGen, latestSeq: seq };
        },
        drainTakeoverSignals: async ({ afterSeq = 0, expectedMonitorGen = 0, activateWatch = false } = {}) => {
          let effAfter = afterSeq;
          if (activateWatch && activeWatchGen === 0) {
            activeWatchGen = ++nextWatchGen;
            seq = 0;
            signals = [];
            effAfter = 0;
          }
          if (activeWatchGen === 0) {
            return {
              ok: true,
              monitorGen: 0,
              nextSeq: afterSeq,
              latestSeq: 0,
              overflowed: false,
              monitorGenMismatch: true,
              signals: [],
            };
          }
          const out = signals.filter((s) => s.monitorGen === activeWatchGen && s.seq > effAfter);
          const nextSeq = out.length > 0 ? out[out.length - 1].seq : effAfter;
          return {
            ok: true,
            monitorGen: activeWatchGen,
            nextSeq,
            latestSeq: seq,
            overflowed: false,
            monitorGenMismatch: expectedMonitorGen > 0 && expectedMonitorGen !== activeWatchGen,
            signals: out,
          };
        },
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
        setScopedCheckboxState: async (payload) => scopedHandler(payload),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        destroy: () => {},
      };
    },
  });

  return {
    ctrl,
    clockSource,
    overlayInstances: OverlayWin.instances,
    overlaySentMessages: OverlayWin.sentMessages,
    advanceClockNs,
    getClockNs: () => uptimeRawNs,
    setForegroundWin: (win) => { fgWin = win; },
    isWatchActive: () => activeWatchGen !== 0,
    /**
     * Simulates real OS physical pointer click/scroll hitting `targetPid/targetWinId` on the shared
     * CLOCK_UPTIME_RAW timeline: records in native takeover ring ONLY if watch is active, and notifies controller!
     */
    deliverOsHumanPointerOnTarget: (kind, targetPid, targetWinId, targetChild = null) => {
      const eventNs = advanceClockNs(5000n);
      if (targetChild) {
        targetChild.state.nonControlInputCount += 1;
        targetChild.state.lastNonControlInputNs = eventNs.toString();
        targetChild.state.lastNonControlInputKind = kind;
      }
      if (activeWatchGen !== 0) {
        seq += 1;
        signals.push({
          seq,
          monitorGen: activeWatchGen,
          kind,
          eventTimeTargetProven: true,
          clockSource,
          eventTimeNs: eventNs.toString(),
          hitWindow: { valid: true, ambiguous: false, pid: targetPid, window_id: targetWinId },
          fgWindow: { valid: true, ambiguous: false, pid: fgWin.pid, window_id: fgWin.window_id },
        });
      }
      emitBackendEvent?.({ event: "user_preempted", preemptKind: kind, retryAfterMs: 1500 });
      return eventNs;
    },
    setEnabled: (v) => { enabled = Boolean(v); },
  };
}

function makeHealthyFocusProbe() {
  let blurs = 0;
  return {
    setBlurs: (n) => { blurs = n; },
    captureBefore: async () => ({
      observed: true,
      windowHasFocus: true,
      inputFocused: true,
      windowBlurCount: 0,
      inputBlurCount: 0,
      documentVisibilityChanges: 0,
      selectionStart: 0,
      selectionEnd: 5,
    }),
    getLiveState: async () => ({
      observed: true,
      windowHasFocus: blurs === 0,
      inputFocused: blurs === 0,
      windowBlurCount: blurs,
      inputBlurCount: blurs,
      documentVisibilityChanges: 0,
      selectionStart: 0,
      selectionEnd: 5,
    }),
    captureAfter: async () => ({
      observed: true,
      windowHasFocus: blurs === 0,
      inputFocused: blurs === 0,
      windowBlurCount: blurs,
      inputBlurCount: blurs,
      documentVisibilityChanges: 0,
      selectionStart: 0,
      selectionEnd: 5,
    }),
  };
}

test("Audit 36 #3: default-OFF live gates reuse real validateLiveMacosYarnDevAttestation contract and reject forged/offline attestations", async () => {
  assert.equal(rectsOverlap(DUAL_FIXED_WINDOW_RECTS.A, DUAL_FIXED_WINDOW_RECTS.B), false);
  assert.equal(rectsOverlap(DUAL_FIXED_WINDOW_RECTS.A, DUAL_FIXED_WINDOW_RECTS.CONTROL), false);
  assert.equal(rectsOverlap(DUAL_FIXED_WINDOW_RECTS.B, DUAL_FIXED_WINDOW_RECTS.CONTROL), false);

  const host = createRealHostControllerWithOsBoundary({ initialEnabled: false });
  try {
    // Default live mode MUST fail closed
    const liveDef = assertDualAcceptanceRuntimeAllowed({
      mode: "live",
      platform: "darwin",
      hostController: host.ctrl,
    });
    assert.equal(liveDef.ok, false);
    assert.equal(liveDef.errorCode, "dual_acceptance_live_disabled_by_default");

    assert.throws(
      () => createDualCheckboxAcceptanceHarness({ mode: "live", platform: "darwin", hostController: host.ctrl }),
      (e) => e.errorCode === "dual_acceptance_live_disabled_by_default",
    );

    // Untrusted /tmp binary & packaged builds rejected even when allowLiveRun: true
    assert.equal(
      assertDualAcceptanceRuntimeAllowed({
        mode: "live",
        allowLiveRun: true,
        platform: "darwin",
        isPackaged: true,
        executablePath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        targetExecutablePath: "/Users/steven/safe/target",
        hostController: host.ctrl,
      }).errorCode,
      "packaged_build_forbidden",
    );
    assert.equal(
      assertDualAcceptanceRuntimeAllowed({
        mode: "live",
        allowLiveRun: true,
        platform: "darwin",
        isPackaged: false,
        executablePath: "/Users/steven/safe/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        targetExecutablePath: "/tmp/evil-target",
        hostController: host.ctrl,
      }).errorCode,
      "untrusted_target_binary",
    );

    // Audit 36 #3: Even with allowLiveRun=true + non-/tmp target, missing or plain-object attestation MUST fail validateLiveMacosYarnDevAttestation!
    const missingAtt = assertDualAcceptanceRuntimeAllowed({
      mode: "live",
      allowLiveRun: true,
      platform: "darwin",
      isPackaged: false,
      targetExecutablePath: "/Users/steven/safe/dual-target",
      hostController: host.ctrl,
      hostAttestation: null,
    });
    assert.equal(missingAtt.ok, false);
    assert.equal(missingAtt.errorCode, "untrusted_yarn_dev_identity");

    const forgedPlain = assertDualAcceptanceRuntimeAllowed({
      mode: "live",
      allowLiveRun: true,
      platform: "darwin",
      isPackaged: false,
      targetExecutablePath: "/Users/steven/safe/dual-target",
      hostController: host.ctrl,
      hostAttestation: {
        pid: process.pid,
        bundleId: "studio.xenotech.flopsdesktop",
        runDirName: "run-fake123",
        isolatedDevAccept: false,
      },
    });
    assert.equal(forgedPlain.ok, false);
    assert.equal(forgedPlain.errorCode, "untrusted_yarn_dev_identity");

    // Offline mock attestation from verifyMacosYarnDevHostIdentityOfflineForTests MUST be rejected on live path!
    const fakeRoot = "/Users/fake/FlopsDesktop";
    const fakeExec = `${fakeRoot}/node_modules/.flops-dev-apps/run-abc123/FlopsDesktop.app/Contents/MacOS/Electron`;
    const fakePlist = `${fakeRoot}/node_modules/.flops-dev-apps/run-abc123/FlopsDesktop.app/Contents/Info.plist`;
    const fakeBundle = `${fakeRoot}/node_modules/.flops-dev-apps/run-abc123/FlopsDesktop.app`;
    const cdHash = "a".repeat(40);
    const offlineAtt = await verifyMacosYarnDevHostIdentityOfflineForTests({
      platform: "darwin",
      processType: "browser",
      pid: 4242,
      execPath: fakeExec,
      argv: ["--flops-development-instance"],
      desktopRoot: fakeRoot,
      fsImpl: {
        lstatSync: (p) => ({
          isSymbolicLink: () => false,
          isDirectory: () => p !== fakeExec && p !== fakePlist,
          isFile: () => p === fakeExec || p === fakePlist,
        }),
        realpathSync: (p) => p,
      },
      runCommand: async (cmd, args) => {
        if (cmd === "/usr/bin/plutil") {
          return {
            status: 0,
            stdout: JSON.stringify({
              CFBundleIdentifier: "studio.xenotech.flopsdesktop",
              CFBundleName: "FlopsDesktop",
              CFBundleExecutable: "Electron",
            }),
            stderr: "",
          };
        }
        if (args.includes("--verify")) {
          return { status: 0, stdout: "", stderr: `${fakeBundle}: valid on disk\n` };
        }
        return {
          status: 0,
          stdout: "",
          stderr: [
            `Executable=${fakeExec}`,
            "Identifier=studio.xenotech.flopsdesktop",
            "Format=app bundle with Mach-O thin (arm64)",
            `CDHash=${cdHash}`,
            "Signature=adhoc",
            "Info.plist entries=20",
            "Sealed Resources version=2 rules=13 files=50",
          ].join("\n"),
        };
      },
    });
    assert.equal(offlineAtt.ok, true);
    const liveWithOffline = assertDualAcceptanceRuntimeAllowed({
      mode: "live",
      allowLiveRun: true,
      platform: "darwin",
      isPackaged: false,
      targetExecutablePath: "/Users/steven/safe/dual-target",
      hostController: host.ctrl,
      hostAttestation: offlineAtt.attestation,
      controlProcessPid: 4242,
    });
    assert.equal(liveWithOffline.ok, false);
    assert.equal(liveWithOffline.errorCode, "offline_mock_attestation_forbidden_in_live");

    // Master switch OFF refuses launch without ever auto-enabling
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
    });
    const res = await h.launchDualTargetsAndBind();
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "computer_use_not_enabled");
    assert.equal(host.ctrl.getStateSnapshot().enabled, false);
    await h.dispose();
  } finally {
    host.ctrl.destroy();
  }
});

test("Audit 36 #1 & #4 (Quiet Round on REAL controller): lossless >2^53-1 CLOCK_UPTIME_RAW, accessibilityPerformPress path enforcement, per-window HUD verification, and workerTiming source missing vs present", async () => {
  // 1. Positive control with lossless UInt64 > 2^53-1, real workerTiming passthrough, and per-window HUD delivery
  {
    const children = {};
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      startUptimeRawNs: 10000000000000000000n, // > Number.MAX_SAFE_INTEGER (9007199254740991)
      scopedHandler: async (payload) => {
        const slot = payload.pid === 6001 ? "A" : "B";
        const enterNs = host.advanceClockNs(1000n);
        await new Promise((r) => setTimeout(r, 25));
        children[slot].state.checked = true;
        children[slot].state.actionCount = 1;
        // Lossless decimal string intervals above 2^53-1, strictly via accessibility_perform_press:
        // A: [10000000000000100000, 10000000000000150000]
        // B: [10000000000000120000, 10000000000000170000] -> exact 30000ns overlap!
        children[slot].state.actionIntervals = slot === "A"
          ? [{ seq: 1, path: DUAL_AX_PRESS_PATH, performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000150000" }]
          : [{ seq: 1, path: DUAL_AX_PRESS_PATH, performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000170000" }];
        const exitNs = host.advanceClockNs(50000n);
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: true,
          outcomeState: "verified",
          workerTiming: {
            clockSource: "darwin_clock_uptime_raw_ns",
            enterNs: enterNs.toString(),
            exitNs: exitNs.toString(),
            dispatchStartNs: (enterNs + 500n).toString(),
          },
          pointerObservation: makeZeroPtrObs(),
        };
      },
    });
    const focusProbe = makeHealthyFocusProbe();
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      focusProbe,
      cursorSampler: () => ({ x: 200, y: 400 }),
      cursorPollIntervalMs: 5,
      postDispatchBlurSettleMs: 10,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const q = await h.runQuietOverlapRound();
      assert.equal(q.ok, true);
      assert.equal(q.verified, true);
      assert.equal(q.checks.target_a_six_gates.hud_visibility.status, "passed");
      assert.equal(q.checks.target_b_six_gates.hud_visibility.status, "passed");
      assert.notEqual(
        q.checks.target_a_six_gates.hud_visibility.matched_delivered_seq,
        q.checks.target_b_six_gates.hud_visibility.matched_delivered_seq,
        "A and B must each match their own distinct delivered HUD label seq",
      );
      assert.equal(q.checks.target_action_interval_overlap.status, "passed");
      assert.equal(q.checks.target_action_interval_overlap.overlap_ns, "30000");
      assert.equal(q.checks.target_action_interval_overlap.worker_concurrency_diagnostic.evidence_missing, false);
      assert.equal(q.checks.target_action_interval_overlap.worker_concurrency_diagnostic.status, "observed_overlapping");

      const stStr = JSON.stringify(h.getStatus());
      assert.equal(stStr.includes("dual_accept_"), false);
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 2. Audit 36 #1 & #4 Negative controls on REAL controller:
  //    (a) non_ax_press_path: toggled checkbox (checked=true, actionCount=1) WITHOUT accessibility_perform_press interval -> UNVERIFIED!
  //    (b) missing_worker_timing: backend omits workerTiming -> worker_concurrency_diagnostic explicitly marks evidence_missing=true / worker_timing_source_missing!
  //    (c) missing_b_hud_label: real HUD drops border delivery for B's label -> checksA.hud_visibility passes while checksB.hud_visibility FAILS!
  //    (d) non_overlapping: worker overlapped & JS overlapped, but target accessibility_perform_press intervals do not overlap -> UNVERIFIED!
  for (const mode of ["non_ax_press_path", "missing_worker_timing", "missing_b_hud_label", "non_overlapping"]) {
    const children = {};
    const focusProbe = makeHealthyFocusProbe();
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      dropBorderLabelMatching: mode === "missing_b_hud_label" ? "DualCheckboxB" : null,
      scopedHandler: async (payload) => {
        const slot = payload.pid === 6001 ? "A" : "B";
        await new Promise((r) => setTimeout(r, 20));
        children[slot].state.checked = true;
        children[slot].state.actionCount = 1;
        if (mode === "non_ax_press_path") {
          // Simulates toggling checkbox without going through accessibilityPerformPress()!
          children[slot].state.actionIntervals = [];
        } else if (mode === "non_overlapping") {
          children[slot].state.actionIntervals = slot === "A"
            ? [{ seq: 1, path: DUAL_AX_PRESS_PATH, performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000110000" }]
            : [{ seq: 1, path: DUAL_AX_PRESS_PATH, performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000130000" }];
        } else {
          children[slot].state.actionIntervals = slot === "A"
            ? [{ seq: 1, path: DUAL_AX_PRESS_PATH, performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000150000" }]
            : [{ seq: 1, path: DUAL_AX_PRESS_PATH, performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000170000" }];
        }
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: true,
          outcomeState: "verified",
          ...(mode === "missing_worker_timing"
            ? {}
            : {
                workerTiming: {
                  clockSource: "darwin_clock_uptime_raw_ns",
                  enterNs: "10000000000000090000",
                  exitNs: "10000000000000180000",
                  dispatchStartNs: "10000000000000095000",
                },
              }),
          pointerObservation: makeZeroPtrObs(),
        };
      },
    });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      focusProbe,
      cursorSampler: () => ({ x: 200, y: 400 }),
      cursorPollIntervalMs: 5,
      postDispatchBlurSettleMs: 5,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const q = await h.runQuietOverlapRound();
      if (mode === "non_ax_press_path") {
        assert.equal(q.ok, false);
        assert.equal(q.checks.target_action_interval_overlap.status, "unverified");
        assert.equal(q.checks.target_action_interval_overlap.reason, "ax_perform_press_path_not_observed");
      } else if (mode === "missing_worker_timing") {
        // Target-side overlap still passed, while worker_concurrency_diagnostic explicitly reports missing source!
        assert.equal(q.checks.target_action_interval_overlap.worker_concurrency_diagnostic.status, "unverified");
        assert.equal(q.checks.target_action_interval_overlap.worker_concurrency_diagnostic.reason, "worker_timing_source_missing");
        assert.equal(q.checks.target_action_interval_overlap.worker_concurrency_diagnostic.evidence_missing, true);
      } else if (mode === "missing_b_hud_label") {
        assert.equal(q.ok, false, "missing B HUD label delivery MUST fail quiet round even when A HUD succeeded");
        assert.equal(q.checks.target_a_six_gates.hud_visibility.status, "passed");
        assert.equal(q.checks.target_b_six_gates.hud_visibility.status, "failed");
        assert.equal(q.checks.target_b_six_gates.hud_visibility.reason, "hud_label_not_matched_for_window");
      } else if (mode === "non_overlapping") {
        assert.equal(q.ok, false);
        assert.equal(q.checks.target_action_interval_overlap.status, "unverified");
        assert.equal(q.checks.target_action_interval_overlap.reason, "target_action_intervals_non_overlapping");
        assert.equal(q.checks.target_action_interval_overlap.worker_concurrency_diagnostic.status, "observed_overlapping");
      }
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }
});

test("Audit 36 #2 & #4 (Takeover Round on REAL controller): real watch + A/B protected BEFORE human input, lossless CLOCK_UPTIME_RAW, pre-input & revoke rejection, and B focus/pointer attribution", async () => {
  // 1. REAL Controller Positive Control:
  //    Real watch activates & BOTH A and B enter activeOpsByOpId protection FIRST -> human clicks A's non-control
  //    area -> real controller takeover drain cancels ONLY A BEFORE native dispatch (native handler for A throws if called!)
  //    -> B proceeds through real controller to native dispatch, passes accessibility_perform_press, non-activation,
  //    focus isolation, pointer attribution, and per-window HUD!
  {
    const children = {};
    let nativeCallsA = 0;
    let nativeCallsB = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async (payload) => {
        if (payload.pid === 6001) {
          nativeCallsA += 1;
          throw new Error("Target A MUST NEVER reach native dispatch after real-watch human takeover!");
        }
        nativeCallsB += 1;
        const startNs = host.advanceClockNs(2000n);
        const endNs = host.advanceClockNs(4000n);
        children.B.state.checked = true;
        children.B.state.actionCount = 1;
        children.B.state.actionIntervals = [{
          seq: 1,
          path: DUAL_AX_PRESS_PATH,
          performedOk: true,
          startNs: startNs.toString(),
          endNs: endNs.toString(),
        }];
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: true,
          outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        };
      },
    });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      assert.equal(host.isWatchActive(), false, "watch must start OFF before takeover round");

      const res = await h.runTakeoverRound({
        onProtectedTakeoverReady: async ({ watchActive, monitorGen }) => {
          // Verify REAL watch is active AND both A & B are protected inside real controller!
          assert.equal(watchActive, true);
          assert.equal(host.isWatchActive(), true);
          assert.ok(monitorGen > 0);
          assert.equal(host.ctrl.getScopedDirectUiSnapshotInternal().active_ops_count, 2);
          // Real OS human scroll lands on Target A's non-control zone while watch & A/B are protected!
          host.deliverOsHumanPointerOnTarget("mouse_scroll", 6001, 7001, children.A);
          // Allow async drain microtask to cancel A on the real controller
          await new Promise((r) => setTimeout(r, 15));
        },
      });

      assert.equal(nativeCallsA, 0, "Target A must be aborted by REAL controller watch BEFORE native dispatch");
      assert.equal(nativeCallsB, 1, "Target B must complete once via REAL controller");
      assert.equal(res.ok, true);
      assert.equal(res.verified, true);
      assert.equal(res.checks.human_input_on_a_non_control_before_dispatch.status, "passed");
      assert.equal(res.checks.target_a_undispatched_no_action.status, "passed");
      assert.equal(res.checks.target_b_single_action_verified.status, "passed");
      assert.equal(res.checks.target_b_non_activation.status, "passed");
      assert.equal(res.checks.target_b_focus_isolation.status, "passed");
      assert.equal(res.checks.target_b_pointer_attribution.status, "passed");
      assert.equal(res.checks.target_b_hud_visibility.status, "passed");
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 2. Audit 36 #2 & #4 Negative controls on REAL controller:
  //    (a) pre_input_before_watch: human clicked A BEFORE round/watch started -> real watch never saw it -> FAILS!
  //    (b) missing_monotonic_clock: backend omits readMonotonicClockInternal -> UNVERIFIED (NEVER uses JS Date.now!)
  //    (c) revoke_during_wait: user disables Computer Use during bounded ready wait -> aborted immediately, ZERO dispatch!
  //    (d) b_ai_own_mouse_echo: B native pointerObservation reports observedOwnMouseEchoEvents=1 -> FAILED!
  //    (e) b_ambiguous_external_motion: B reports observedOwnMouseEchoEvents=0, observedExternalMouseEvents=2, disp=12
  //        -> NEVER blamed on AI (human_input_not_attributed_to_ai=true) AND stays UNVERIFIED (ambiguous attribution)!
  //    (f) b_stole_foreground: live foreground after dispatch is Target B PID -> target_b_focus_isolation FAILED!
  for (const mode of [
    "pre_input_before_watch",
    "missing_monotonic_clock",
    "revoke_during_wait",
    "b_ai_own_mouse_echo",
    "b_ambiguous_external_motion",
    "b_stole_foreground",
  ]) {
    const children = {};
    let nativeCallsA = 0;
    let nativeCallsB = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      exposeMonotonicClock: mode !== "missing_monotonic_clock",
      scopedHandler: async (payload) => {
        if (payload.pid === 6001) {
          nativeCallsA += 1;
          return {
            ok: true,
            dispatched: true,
            changed: true,
            actualChecked: true,
            outcomeState: "verified",
            pointerObservation: makeZeroPtrObs(),
          };
        }
        nativeCallsB += 1;
        const startNs = host.advanceClockNs(2000n);
        const endNs = host.advanceClockNs(4000n);
        children.B.state.checked = true;
        children.B.state.actionCount = 1;
        children.B.state.actionIntervals = [{
          seq: 1,
          path: DUAL_AX_PRESS_PATH,
          performedOk: true,
          startNs: startNs.toString(),
          endNs: endNs.toString(),
        }];
        if (mode === "b_stole_foreground") {
          host.setForegroundWin({ pid: 6002, window_id: 7002 });
        }
        const ptrObs = makeZeroPtrObs();
        if (mode === "b_ai_own_mouse_echo") {
          ptrObs.observedOwnMouseEchoEvents = 1;
        } else if (mode === "b_ambiguous_external_motion") {
          ptrObs.observedExternalMouseEvents = 2;
          ptrObs.netCursorDisplacement = 12.5;
        }
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: true,
          outcomeState: "verified",
          pointerObservation: ptrObs,
        };
      },
    });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      if (mode === "pre_input_before_watch") {
        // Pre-input BEFORE watch & round protection start!
        host.deliverOsHumanPointerOnTarget("mouse_button", 6001, 7001, children.A);
      }

      const res = await h.runTakeoverRound({
        human_ready_wait_ms: 400,
        onProtectedTakeoverReady: async () => {
          if (mode === "pre_input_before_watch") {
            return;
          }
          if (mode === "revoke_during_wait") {
            host.ctrl.setEnabled(false);
            return;
          }
          host.deliverOsHumanPointerOnTarget("mouse_button", 6001, 7001, children.A);
          await new Promise((r) => setTimeout(r, 15));
        },
      });

      assert.equal(res.ok, false, `takeover mode=${mode} MUST NOT pass`);
      if (mode === "pre_input_before_watch") {
        assert.equal(res.checks.human_input_on_a_non_control_before_dispatch.status, "failed");
        assert.ok(
          res.checks.human_input_on_a_non_control_before_dispatch.reason === "no_human_input_on_a_non_control_area" ||
          res.checks.human_input_on_a_non_control_before_dispatch.reason === "human_input_predates_protected_watch" ||
          res.checks.human_input_on_a_non_control_before_dispatch.reason === "real_watch_takeover_signal_evidence_missing",
          `unexpected reason for pre_input_before_watch: ${res.checks.human_input_on_a_non_control_before_dispatch.reason}`,
        );
        assert.equal(res.checks.target_a_undispatched_no_action.status, "failed");
      } else if (mode === "missing_monotonic_clock") {
        assert.equal(res.checks.human_input_on_a_non_control_before_dispatch.status, "unverified");
        assert.equal(res.checks.human_input_on_a_non_control_before_dispatch.reason, "monotonic_clock_source_unavailable");
      } else if (mode === "revoke_during_wait") {
        assert.equal(nativeCallsA, 0, "revoke during bounded wait must block A dispatch");
        assert.equal(nativeCallsB, 0, "revoke during bounded wait must block B dispatch");
      } else if (mode === "b_ai_own_mouse_echo") {
        assert.equal(res.checks.target_b_pointer_attribution.status, "failed");
        assert.equal(res.checks.target_b_pointer_attribution.reason, "ai_own_mouse_echo_detected");
      } else if (mode === "b_ambiguous_external_motion") {
        assert.equal(res.checks.target_b_pointer_attribution.status, "unverified");
        assert.equal(res.checks.target_b_pointer_attribution.reason, "external_pointer_motion_attribution_ambiguous");
        assert.equal(res.checks.target_b_pointer_attribution.human_input_not_attributed_to_ai, true);
      } else if (mode === "b_stole_foreground") {
        assert.equal(res.checks.target_b_focus_isolation.status, "failed");
        assert.equal(res.checks.target_b_focus_isolation.reason, "target_b_stole_foreground");
      }
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }
});

test("Audit 36 #1 & #2 source & macOS adapter contracts: DualAppKitTargetMain instruments super.accessibilityPerformPress(), macos.mm exposes readMonotonicUptimeRawNs + workerTiming + eventTimeNs, and macOS adapter never falls back to JS time", () => {
  // 1. Swift target source invariants (Audit 36 #1 & Audit 37 #2)
  const swiftMain = fs.readFileSync(
    path.join(root, "tests/checkbox-acceptance/macos-target/DualAppKitTargetMain.swift"),
    "utf8",
  );
  assert.ok(
    swiftMain.includes("final class InstrumentedAxCheckboxCell: NSButtonCell") &&
    swiftMain.includes("final class InstrumentedAxCheckboxButton: NSButton") &&
    swiftMain.includes("override class var cellClass: AnyClass?") &&
    swiftMain.includes("override func accessibilityPerformAction(_ action: NSAccessibility.Action)") &&
    swiftMain.includes("super.accessibilityPerformAction(action)") &&
    swiftMain.includes("axPressDepth") &&
    swiftMain.includes("let isOuter = (axPressDepth == 0)"),
    "DualAppKitTargetMain.swift must instrument BOTH NSButton and NSButtonCell AXPress paths with shared axPressDepth nesting guard",
  );
  const onActionStart = swiftMain.indexOf("func onCheckboxAction(");
  const onActionEnd = swiftMain.indexOf("private func runInstrumentedAxPressAction(", onActionStart);
  assert.ok(onActionStart > 0 && onActionEnd > onActionStart, "onCheckboxAction and runInstrumentedAxPressAction must exist");
  const onActionBody = swiftMain.slice(onActionStart, onActionEnd);
  assert.equal(
    onActionBody.includes("dualMonotonicNowNs()"),
    false,
    "onCheckboxAction must ONLY increment counter independently and NEVER wrap counter timing",
  );
  // Normal-level single non-activating front placement (no orderBack occlusion, no floating/activation/focus steal)
  const orderFrontMatches = swiftMain.match(/win\.orderFrontRegardless\(\)/g) || [];
  assert.equal(orderFrontMatches.length, 1, "DualAppKitTargetMain.swift must call win.orderFrontRegardless() exactly once");
  assert.equal(swiftMain.includes("orderBack("), false, "DualAppKitTargetMain.swift must not hide targets behind existing windows via orderBack");
  assert.equal(/makeKeyAndOrderFront|makeKey\(|\.activate\(|win\.level\s*=|\.floating|\.screenSaver/.test(swiftMain), false, "DualAppKitTargetMain.swift must remain normal-level and non-activating");
  assert.ok(
    swiftMain.includes("override var canBecomeKey: Bool { false }") &&
    swiftMain.includes("override var canBecomeMain: Bool { false }") &&
    swiftMain.includes("app.setActivationPolicy(.accessory)") &&
    swiftMain.includes("final class NonControlInputObserverView: NSView"),
    "DualAppKitTargetMain.swift must preserve non-activating window, accessory policy, and non-control safe zone",
  );
  // P0-1: Non-key window first-mouse delivery + non-checkbox hitTest routing (safeZoneLabel must not swallow clicks; checkbox hits still route to NSButton!)
  assert.ok(
    swiftMain.includes("override func acceptsFirstMouse(for event: NSEvent?) -> Bool") &&
    swiftMain.includes("override func hitTest(_ point: NSPoint) -> NSView?") &&
    swiftMain.includes("let localPt = convert(point, from: superview)") &&
    swiftMain.includes("if let cb = checkboxRef, cb.frame.contains(localPt)") &&
    swiftMain.includes("return cb.hitTest(localPt) ?? cb"),
    "NonControlInputObserverView must override acceptsFirstMouse -> true and hitTest so non-checkbox clicks reach observer while checkbox clicks stay on NSButton",
  );
  const observerViewBody = swiftMain.slice(
    swiftMain.indexOf("final class NonControlInputObserverView: NSView"),
    swiftMain.indexOf("final class DualCheckboxAppDelegate:"),
  );
  assert.equal(
    (observerViewBody.match(/if !isInsideCheckbox\(event\)/g) || []).length,
    4,
    "All 4 pointer handlers (mouseDown/rightMouseDown/otherMouseDown/scrollWheel) must keep !isInsideCheckbox(event) guard so checkbox clicks never count as non-control input",
  );
  // P0-3: Primary-screen top-left -> AppKit bottom-left outer-frame conversion (NEVER NSScreen.main, NEVER raw bottom-left slot.originY!)
  assert.ok(
    swiftMain.includes("resolvePrimaryScreenAppKitFrame(") &&
    swiftMain.includes("NSScreen.screens.first") &&
    swiftMain.includes("primaryFrame.maxY - topLeftY - outerSize.height") &&
    swiftMain.includes("NSWindow.frameRect(") &&
    swiftMain.includes("NSWindow.contentRect(forFrameRect: targetOuterFrame, styleMask: styleMask)") &&
    swiftMain.includes("win.setFrame(targetOuterFrame, display: false)"),
    "DualAppKitTargetMain.swift must convert top-left protocol coordinates using primary screen NSScreen.screens.first into AppKit bottom-left outer frame while preserving contentSize",
  );
  assert.equal(
    swiftMain.includes("NSScreen.main"),
    false,
    "DualAppKitTargetMain.swift must NOT use NSScreen.main (unreliable for inactive .accessory process)",
  );
  assert.equal(
    swiftMain.includes("contentRect: NSRect(x: slot.originX, y: slot.originY, width: slot.width, height: slot.height),\n            styleMask:"),
    false,
    "DualAppKitTargetMain.swift must not directly pass unflipped top-left slot.originY to NSWindow(contentRect:) when primary screen is present",
  );
  // Geometry positive/negative verification of primary-screen flip against daily control window & bottom-left stop HUD
  const computeFlippedTopLeft = ({ x: topLeftX, y: topLeftY, width, height, titlebarH = 28, primaryH, dockH, menuBarH }) => {
    const outerH = height + titlebarH;
    const visMinY = dockH;
    const visMaxY = primaryH - menuBarH;
    const rawY = primaryH - topLeftY - outerH;
    const clampedY = Math.min(Math.max(rawY, visMinY), Math.max(visMinY, visMaxY - outerH));
    const quartzTop = primaryH - (clampedY + outerH);
    return { x: topLeftX, y: quartzTop, width, height: outerH, cocoaOriginY: clampedY };
  };
  for (const disp of [
    { name: "mbp-1512x982", primaryH: 982, dockH: 70, menuBarH: 38 },
    { name: "std-1024x768", primaryH: 768, dockH: 60, menuBarH: 25 },
  ]) {
    const aOuter = computeFlippedTopLeft({ ...DUAL_FIXED_WINDOW_RECTS.A, ...disp });
    const bOuter = computeFlippedTopLeft({ ...DUAL_FIXED_WINDOW_RECTS.B, ...disp });
    const dailyControl = { x: 920, y: 120, width: 520, height: 540 };
    const bottomLeftStopHud = { x: 8, y: disp.primaryH - disp.dockH - 44, width: 220, height: 36 };
    assert.equal(aOuter.y, DUAL_FIXED_WINDOW_RECTS.A.y, `${disp.name}: A outer top must land at Quartz y=80`);
    assert.equal(bOuter.y, DUAL_FIXED_WINDOW_RECTS.B.y, `${disp.name}: B outer top must land at Quartz y=80`);
    assert.equal(rectsOverlap(aOuter, bOuter), false, `${disp.name}: A and B outer frames must not overlap`);
    assert.equal(rectsOverlap(aOuter, DUAL_FIXED_WINDOW_RECTS.CONTROL), false, `${disp.name}: A outer frame must not overlap protocol CONTROL`);
    assert.equal(rectsOverlap(bOuter, DUAL_FIXED_WINDOW_RECTS.CONTROL), false, `${disp.name}: B outer frame must not overlap protocol CONTROL`);
    assert.equal(rectsOverlap(aOuter, dailyControl), false, `${disp.name}: A outer frame must not overlap daily control window`);
    assert.equal(rectsOverlap(bOuter, dailyControl), false, `${disp.name}: B outer frame must not overlap daily control window`);
    assert.equal(rectsOverlap(aOuter, bottomLeftStopHud), false, `${disp.name}: A outer frame must stay clear of bottom-left Emergency Stop HUD`);
    assert.equal(rectsOverlap(bOuter, bottomLeftStopHud), false, `${disp.name}: B outer frame must stay clear of bottom-left Emergency Stop HUD`);
    // Negative control: unflipped AppKit y=80 collides directly with the bottom-left Emergency Stop / Dock zone!
    const unflippedA = { x: DUAL_FIXED_WINDOW_RECTS.A.x, y: disp.primaryH - (80 + 178), width: 380, height: 178 };
    assert.ok(unflippedA.y + unflippedA.height > disp.primaryH - disp.dockH - 44, `${disp.name}: unflipped y=80 negative control falls into bottom Dock/HUD band`);
  }

  // 2. Protocol dual-route ("button" / "cell") & performedOk===false diagnostic (Audit 37 #2)
  const cellRouteOk = evaluateTargetActionOverlap({
    targetA: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell", performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000150000" }] },
    targetB: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "button", performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000170000" }] },
  });
  assert.equal(cellRouteOk.status, "passed");
  assert.equal(cellRouteOk.overlap_ns, "30000");

  const performedFalseDiag = evaluateTargetActionOverlap({
    targetA: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell", performedOk: false, startNs: "10000000000000100000", endNs: "10000000000000150000" }] },
    targetB: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "button", performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000170000" }] },
  });
  assert.equal(performedFalseDiag.status, "unverified");
  assert.equal(performedFalseDiag.reason, "ax_perform_press_returned_false");
  assert.equal(performedFalseDiag.target_a_performed_ok, false);
  assert.equal(performedFalseDiag.target_a_route, "cell");

  // 3. macos.mm source invariants
  const macSrc = fs.readFileSync(path.join(root, "native/computer-use/macos.mm"), "utf8");
  assert.ok(macSrc.includes("clock_gettime_nsec_np(CLOCK_UPTIME_RAW)"), "macos.mm must read real CLOCK_UPTIME_RAW");
  assert.ok(macSrc.includes("ReadMonotonicUptimeRawNsApi") && macSrc.includes("\"readMonotonicUptimeRawNs\""), "macos.mm must export readMonotonicUptimeRawNs");
  assert.ok(macSrc.includes("\"workerTiming\"") && macSrc.includes("\"eventTimeNs\""), "macos.mm must emit lossless workerTiming and eventTimeNs");

  // 4. macOS JS adapter clock capability gate (Audit 37 #3): missing readMonotonicUptimeRawNs MUST fail supportsConcurrentDirectUi & setScopedCheckboxState!
  const macWithClock = createMacosComputerUseBackend({
    systemPreferences: { isTrustedAccessibilityClient: () => true },
    loadAddon: () => {
      const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true });
      return {
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
        setScopedCheckboxState: async () => ({ ok: true, dispatched: true }),
        cancelScopedDirectUi: () => ({ ok: true }),
        drainTakeoverSignals: () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, signals: [] }),
        readMonotonicUptimeRawNs: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "10000000000000009999" }),
      };
    },
  });
  try {
    assert.equal(macWithClock.supportsConcurrentDirectUi(), true);
    const clk = macWithClock.readMonotonicClockInternal();
    assert.equal(clk.ok, true);
    assert.equal(clk.clockSource, "darwin_clock_uptime_raw_ns");
    assert.equal(clk.nowNs, "10000000000000009999");
  } finally {
    macWithClock.destroy();
  }

  const macWithoutClock = createMacosComputerUseBackend({
    systemPreferences: { isTrustedAccessibilityClient: () => true },
    loadAddon: () => {
      const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true });
      return {
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
        setScopedCheckboxState: async () => ({ ok: true, dispatched: true }),
        cancelScopedDirectUi: () => ({ ok: true }),
        drainTakeoverSignals: () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, signals: [] }),
        // Deliberately missing readMonotonicUptimeRawNs!
      };
    },
  });
  try {
    assert.equal(macWithoutClock.supportsConcurrentDirectUi(), false, "macOS addon lacking readMonotonicUptimeRawNs MUST fail concurrent capability gate");
    const clk = macWithoutClock.readMonotonicClockInternal();
    assert.equal(clk.ok, false);
    assert.equal(clk.errorCode, "monotonic_clock_unavailable");
  } finally {
    macWithoutClock.destroy();
  }

  // 5. Harness live gate source invariant (Audit 37 #3): attested yarn dev Electron path must compare against att.identity.executablePath, NEVER blunt isRawElectronExecutable rejection!
  const harnessSrc = fs.readFileSync(
    path.join(root, "tests/checkbox-acceptance/dualCheckboxAcceptanceHarness.js"),
    "utf8",
  );
  assert.ok(
    harnessSrc.includes("resolvedCallerExec !== att.identity.executablePath"),
    "darwin live gate must accept the exact attested run-*/FlopsDesktop.app/Contents/MacOS/Electron path and reject any other path",
  );
});

test("Audit 37 #1 & #4 (REAL HUD cold load & Takeover Round precheck/barrier safety on REAL controller): concurrent cold-load delivers BOTH A & B labels without overwrite, revoked/cancelled op never backfilled, and pre-protection single-side failure/timeout immediately aborts partner with ZERO dispatch", async () => {
  // 1. Real HUD cold load positive control: BOTH borderWindow and stopWindow start unloaded (autoFinishHudLoad=false);
  //    A & B enter concurrently -> ZERO native dispatch until BOTH windows finish loading -> BOTH labelA and labelB
  //    are actually delivered via webContents.send and recorded in delivered_label_history!
  {
    const children = {};
    let nativeCalls = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      autoFinishHudLoad: false,
      scopedHandler: async (payload) => {
        nativeCalls += 1;
        const slot = payload.pid === 6001 ? "A" : "B";
        await new Promise((r) => setTimeout(r, 20));
        children[slot].state.checked = true;
        children[slot].state.actionCount = 1;
        children[slot].state.actionIntervals = slot === "A"
          ? [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell", performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000150000" }]
          : [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "button", performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000170000" }];
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: true,
          outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        };
      },
    });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      focusProbe: makeHealthyFocusProbe(),
      cursorSampler: () => ({ x: 200, y: 400 }),
      cursorPollIntervalMs: 5,
      postDispatchBlurSettleMs: 5,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const quietP = h.runQuietOverlapRound();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(nativeCalls, 0, "neither A nor B may dispatch while cold-loading HUD windows");
      assert.equal(host.overlayInstances.length, 2, "border and stop HUD windows should both exist");

      const stopWin = host.overlayInstances.find((w) => w.opts.title === "Flops AI 桌面控制停止");
      const borderWin = host.overlayInstances.find((w) => w.opts.title === "Flops AI 桌面控制边框");
      assert.ok(stopWin && borderWin);

      // Finish stopWindow load first -> border still loading -> STILL zero native dispatch!
      stopWin.finishLoad();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(nativeCalls, 0, "must wait for borderWindow cold load so BOTH A & B labels deliver to both windows");

      // Now finish borderWindow load -> BOTH A and B labels flush cleanly, then A & B dispatch!
      borderWin.finishLoad();
      const q = await quietP;
      assert.equal(q.ok, true, `cold-load dual quiet round must pass cleanly: ${JSON.stringify(q.checks?.target_a_six_gates?.hud_visibility)} / ${JSON.stringify(q.checks?.target_b_six_gates?.hud_visibility)}`);
      assert.equal(q.checks.target_a_six_gates.hud_visibility.status, "passed");
      assert.equal(q.checks.target_b_six_gates.hud_visibility.status, "passed");
      assert.ok(host.overlaySentMessages.some((m) => m.ch === "computer-use:hud:update" && String(m.label).includes("DualCheckboxA")));
      assert.ok(host.overlaySentMessages.some((m) => m.ch === "computer-use:hud:update" && String(m.label).includes("DualCheckboxB")));
      assert.ok(host.overlaySentMessages.some((m) => m.ch === "computer-use:border:update" && String(m.label).includes("DualCheckboxA")));
      assert.ok(host.overlaySentMessages.some((m) => m.ch === "computer-use:border:update" && String(m.label).includes("DualCheckboxB")));
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 2. Cold-load revocation negative: disable master switch BEFORE did-finish-load -> ZERO labels backfilled & ZERO native dispatch!
  {
    const children = {};
    let nativeCalls = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      autoFinishHudLoad: false,
      scopedHandler: async () => {
        nativeCalls += 1;
        return { ok: true, dispatched: true, actualChecked: true, pointerObservation: makeZeroPtrObs() };
      },
    });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      focusProbe: makeHealthyFocusProbe(),
      cursorSampler: () => ({ x: 200, y: 400 }),
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const quietP = h.runQuietOverlapRound();
      await new Promise((r) => setTimeout(r, 20));
      // Revoke BEFORE cold load finishes
      host.ctrl.setEnabled(false);
      for (const w of host.overlayInstances) w.finishLoad();
      const q = await quietP;
      assert.equal(q.ok, false);
      assert.equal(nativeCalls, 0);
      assert.equal(host.overlaySentMessages.length, 0, "revoked ops must NEVER backfill active HUD labels on late did-finish-load");
      assert.equal(host.ctrl.getHudObservationInternal().delivered_label_history.length, 0);
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 3. Takeover Round control-window precheck: non-control foreground OR blurred control textbox -> refused before dispatch!
  for (const preMode of ["wrong_foreground", "unfocused_control_input"]) {
    const children = {};
    let nativeCalls = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async () => { nativeCalls += 1; return { ok: true, dispatched: true, actualChecked: true }; },
    });
    const focusProbe = makeHealthyFocusProbe();
    if (preMode === "unfocused_control_input") {
      focusProbe.captureBefore = async () => ({
        observed: true, windowHasFocus: true, inputFocused: false,
        windowBlurCount: 0, inputBlurCount: 1, documentVisibilityChanges: 0, selectionStart: 0, selectionEnd: 0,
      });
    }
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      focusProbe,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      if (preMode === "wrong_foreground") {
        host.setForegroundWin({ pid: 7777, window_id: 77770 });
      }
      const res = await h.runTakeoverRound();
      assert.equal(res.ok, false);
      assert.equal(nativeCalls, 0);
      assert.equal(
        res.errorCode,
        preMode === "wrong_foreground" ? "control_window_not_foreground" : "keyboard_focus_unverified",
      );
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 4. Takeover Round single-side early failure BEFORE protection (e.g. A rejects before barrier while B reaches barrier)
  //    MUST immediately abort B with ZERO accidental dispatch on B!
  {
    const children = {};
    let nativeCallsA = 0;
    let nativeCallsB = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async (payload) => {
        if (payload.pid === 6001) nativeCallsA += 1;
        if (payload.pid === 6002) nativeCallsB += 1;
        return { ok: true, dispatched: true, actualChecked: true, pointerObservation: makeZeroPtrObs() };
      },
    });
    // Wrap official controller to simulate Target A failing early (e.g. stale/rejected before reaching barrier) while B enters real executeScopedDirectUiCheckbox!
    const wrappedCtrl = Object.create(host.ctrl);
    wrappedCtrl.executeScopedDirectUiCheckbox = (args, meta) => {
      if (args?.target?.pid === 6001) {
        return Promise.resolve({
          ok: false,
          errorCode: "stale_frame_generation",
          dispatched: false,
          changed: false,
        });
      }
      return host.ctrl.executeScopedDirectUiCheckbox(args, meta);
    };
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: wrappedCtrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const res = await h.runTakeoverRound({ barrier_arrival_timeout_ms: 400 });
      assert.equal(res.ok, false);
      assert.equal(nativeCallsA, 0);
      assert.equal(nativeCallsB, 0, "Target B MUST be immediately aborted (ZERO accidental dispatch) when Target A fails before protection!");
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 5. Takeover Round barrier arrival timeout (only B arrives, A hangs before barrier) -> B aborted with ZERO accidental dispatch!
  {
    const children = {};
    let nativeCallsB = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async (payload) => {
        if (payload.pid === 6002) nativeCallsB += 1;
        return { ok: true, dispatched: true, actualChecked: true, pointerObservation: makeZeroPtrObs() };
      },
    });
    let releaseHungA = null;
    const wrappedCtrl = Object.create(host.ctrl);
    wrappedCtrl.executeScopedDirectUiCheckbox = (args, meta) => {
      if (args?.target?.pid === 6001) {
        return new Promise((resolve) => {
          releaseHungA = () => resolve({ ok: false, errorCode: "cancelled", dispatched: false, changed: false });
        });
      }
      return host.ctrl.executeScopedDirectUiCheckbox(args, meta);
    };
    wrappedCtrl.cancelScopedDirectUiSession = async (spec) => {
      if (spec?.sessionOwner?.conversation_id?.includes("slot_A_") && releaseHungA) {
        releaseHungA();
      }
      return host.ctrl.cancelScopedDirectUiSession(spec);
    };
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: wrappedCtrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const res = await h.runTakeoverRound({ barrier_arrival_timeout_ms: 80, human_ready_wait_ms: 80 });
      assert.equal(res.ok, false);
      assert.equal(nativeCallsB, 0, "Barrier arrival timeout MUST abort waiting partner B with ZERO accidental dispatch!");
    } finally {
      if (releaseHungA) releaseHungA();
      await h.dispose();
      host.ctrl.destroy();
    }
  }
});

test("Cleanup on partial launch failure, late target:ready after dispose, and duplicate handle/PID preserves hostController", async () => {
  // 1. Partial launch failure
  {
    const children = {};
    const host = createRealHostControllerWithOsBoundary({ platform: "darwin", controlPid: 9000 });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
          exitBeforeReady: slot === "B",
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      const res = await h.launchDualTargetsAndBind();
      assert.equal(res.ok, false);
      assert.ok(children.A.shutdownReasons.length >= 1, "Target A must be shut down when Target B fails");
      assert.equal(host.ctrl.getScopedDirectUiSnapshotInternal().active_bindings_count, 0);
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 2. Late target:ready after dispose()
  {
    const children = {};
    const host = createRealHostControllerWithOsBoundary({ platform: "darwin", controlPid: 9000 });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      targetReadyTimeoutMs: 500,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
          autoReady: false,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      const launchP = h.launchDualTargetsAndBind();
      await h.dispose();
      children.A.emitReadyNow();
      children.B.emitReadyNow();
      const res = await launchP;
      assert.equal(res.ok, false);
      assert.ok(children.A.shutdownReasons.includes("late_ready_after_stop"));
      assert.ok(children.B.shutdownReasons.includes("late_ready_after_stop"));
      assert.equal(host.ctrl.getStateSnapshot().ok, true, "injected hostController must NOT be destroyed by harness.dispose()");
    } finally {
      host.ctrl.destroy();
    }
  }

  // 3. Duplicate window handle between A and B -> rejected & cleaned up!
  {
    const children = {};
    const host = createRealHostControllerWithOsBoundary({ platform: "win32", controlPid: 9000 });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "win32",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          platform: "win32",
          pid: slot === "A" ? 6001 : 6002,
          windowId: 7777,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      const res = await h.launchDualTargetsAndBind();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "target_window_handles_not_distinct");
      assert.equal(host.ctrl.getScopedDirectUiSnapshotInternal().active_bindings_count, 0);
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }
});

test("Audit 38 #1 (Explicit permission & fail-closed takeover wait): direct wait throw/reject/veto/hang, cancel-failure resilience, late arrival, ready-hook error/hang, revoke, and real-protection takeover A keeps B", async () => {
  // 1. Direct controller contract: takeoverHumanReadyWait missing explicit { proceed: true }, veto, sync throw,
  //    async reject, and bounded stall MUST all abort BEFORE dispatch with ZERO native calls (even without cancel!).
  for (const waitMode of ["missing_return", "explicit_veto", "sync_throw", "async_reject", "bounded_hang"]) {
    let nativeCalls = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async () => {
        nativeCalls += 1;
        return { ok: true, dispatched: true, actualChecked: true, pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const owner = { account_id: "acct_a38", conversation_id: `conv_a38_${waitMode}` };
      const bound = host.ctrl.bindTrustedDirectUiSession({
        sessionOwner: owner,
        target: {
          pid: 6001,
          window_number: 7001,
          window_title: "FlopsDualCheckboxTarget-A",
          element_identifier: "flops.dual.target.cb.A",
          element_title: "DualCheckboxA",
        },
      });
      assert.equal(bound.ok, true);

      const waitFn = () => {
        if (waitMode === "missing_return") return Promise.resolve(undefined);
        if (waitMode === "explicit_veto") return Promise.resolve({ proceed: false, errorCode: "custom_round_veto" });
        if (waitMode === "sync_throw") throw new Error("boom_sync_wait");
        if (waitMode === "async_reject") return Promise.reject(new Error("boom_async_wait"));
        return new Promise(() => {}); // bounded_hang: never resolves
      };

      const t0 = Date.now();
      const res = await host.ctrl.executeScopedDirectUiCheckbox({
        target: {
          pid: 6001,
          window_number: 7001,
          window_title: "FlopsDualCheckboxTarget-A",
          element_identifier: "flops.dual.target.cb.A",
          element_title: "DualCheckboxA",
        },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bound.session_frame_generation,
        timeout_ms: waitMode === "bounded_hang" ? 120 : 800,
      }, {
        sessionOwner: owner,
        bindingId: bound.binding_id,
        taskId: `a38_direct_${waitMode}`,
        takeoverHumanReadyWait: waitFn,
      });
      const elapsed = Date.now() - t0;

      assert.equal(res.ok, false, `waitMode=${waitMode} must reject`);
      assert.equal(res.dispatched, false, `waitMode=${waitMode} must NOT dispatch`);
      assert.equal(nativeCalls, 0, `waitMode=${waitMode} must produce ZERO native calls`);
      if (waitMode === "missing_return") assert.equal(res.errorCode, "takeover_ready_wait_denied");
      if (waitMode === "explicit_veto") assert.equal(res.errorCode, "custom_round_veto");
      if (waitMode === "sync_throw" || waitMode === "async_reject") assert.equal(res.errorCode, "takeover_ready_wait_rejected");
      if (waitMode === "bounded_hang") {
        assert.ok(res.errorCode === "takeover_ready_wait_timeout" || res.errorCode === "operation_timeout");
        assert.ok(elapsed < 1000, `bounded_hang must settle within bounded timeout, took ${elapsed}ms`);
      }
    } finally {
      host.ctrl.destroy();
    }
  }

  // 2. Harness takeover round negative matrix where cancelScopedDirectUiSession FAILS / THROWS (proves not relying on cancel alone!):
  //    - ready_hook_sync_throw: onProtectedTakeoverReady throws synchronously AFTER both entered protection -> ZERO dispatch A & B
  //    - ready_hook_async_reject: onProtectedTakeoverReady rejects asynchronously AFTER both entered protection -> ZERO dispatch A & B
  //    - ready_hook_hang_timeout: onProtectedTakeoverReady hangs past human_ready_wait_ms -> bounded & ZERO dispatch A & B
  //    - arrival_timeout_and_late_a: B arrives, A arrives LATE after arrival timeout, cancel is broken no-op -> ZERO dispatch A & B
  //    - revoke_during_wait_cancel_broken: revoke during wait -> ZERO dispatch A & B
  for (const mode of [
    "ready_hook_sync_throw",
    "ready_hook_async_reject",
    "ready_hook_hang_timeout",
    "arrival_timeout_and_late_a",
    "revoke_during_wait_cancel_broken",
  ]) {
    const children = {};
    let nativeCallsA = 0;
    let nativeCallsB = 0;
    const cancelTargets = [];
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async (payload) => {
        if (payload.pid === 6001) nativeCallsA += 1;
        if (payload.pid === 6002) nativeCallsB += 1;
        return { ok: true, dispatched: true, actualChecked: true, pointerObservation: makeZeroPtrObs() };
      },
    });
    const wrappedCtrl = Object.create(host.ctrl);
    // Deliberately break cancelScopedDirectUiSession (throws on A, rejects on B) to prove:
    // (a) independent per-slot cancel tries BOTH A and B even if A throws, AND
    // (b) explicit veto + irreversible failure latch STILL guarantee ZERO dispatch on BOTH A & B!
    wrappedCtrl.cancelScopedDirectUiSession = (spec) => {
      cancelTargets.push(spec?.sessionOwner?.conversation_id || "");
      if (String(spec?.sessionOwner?.conversation_id || "").includes("slot_A_")) {
        throw new Error("simulated_sync_cancel_failure_on_A");
      }
      return Promise.reject(new Error("simulated_async_cancel_failure_on_B"));
    };
    if (mode === "arrival_timeout_and_late_a") {
      wrappedCtrl.executeScopedDirectUiCheckbox = async (args, meta) => {
        if (args?.target?.pid === 6001) {
          // Simulate Target A arriving LATE after barrier_arrival_timeout_ms already latched failure!
          await new Promise((r) => setTimeout(r, 110));
        }
        return host.ctrl.executeScopedDirectUiCheckbox(args, meta);
      };
    }

    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: wrappedCtrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const t0 = Date.now();
      const res = await h.runTakeoverRound({
        barrier_arrival_timeout_ms: 60,
        human_ready_wait_ms: 70,
        timeout_ms: 800,
        onProtectedTakeoverReady: mode === "arrival_timeout_and_late_a"
          ? undefined
          : async () => {
              if (mode === "ready_hook_sync_throw") {
                throw new Error("sync_ready_hook_boom");
              }
              if (mode === "ready_hook_async_reject") {
                await new Promise((r) => setTimeout(r, 10));
                throw new Error("async_ready_hook_boom");
              }
              if (mode === "ready_hook_hang_timeout") {
                await new Promise(() => {});
              }
              if (mode === "revoke_during_wait_cancel_broken") {
                host.ctrl.setEnabled(false);
                await new Promise((r) => setTimeout(r, 10));
              }
            },
      });
      const elapsed = Date.now() - t0;

      assert.equal(res.ok, false, `mode=${mode} MUST fail`);
      assert.equal(nativeCallsA, 0, `mode=${mode} MUST have ZERO native dispatch on A even when cancel fails`);
      assert.equal(nativeCallsB, 0, `mode=${mode} MUST have ZERO native dispatch on B even when cancel fails`);
      assert.ok(elapsed < 1000, `mode=${mode} MUST exit in bounded time (took ${elapsed}ms)`);
      if (mode !== "revoke_during_wait_cancel_broken") {
        assert.ok(cancelTargets.some((c) => c.includes("slot_A_")), `mode=${mode} should independently attempt cancel on A`);
        assert.ok(cancelTargets.some((c) => c.includes("slot_B_")), `mode=${mode} should independently attempt cancel on B even after A cancel threw`);
      }
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }

  // 3. Positive control: both A & B enter real watch protection -> real human click on A aborts ONLY A,
  //    B receives explicit { proceed: true } and completes cleanly, and HUD explicitly marks ipc_sent vs paint!
  {
    const children = {};
    let nativeCallsA = 0;
    let nativeCallsB = 0;
    const host = createRealHostControllerWithOsBoundary({
      platform: "darwin",
      controlPid: 9000,
      scopedHandler: async (payload) => {
        if (payload.pid === 6001) {
          nativeCallsA += 1;
          throw new Error("Target A MUST NOT dispatch after human takeover");
        }
        nativeCallsB += 1;
        const startNs = host.advanceClockNs(2000n);
        const endNs = host.advanceClockNs(4000n);
        children.B.state.checked = true;
        children.B.state.actionCount = 1;
        children.B.state.actionIntervals = [{
          seq: 1,
          path: DUAL_AX_PRESS_PATH,
          route: "button",
          performedOk: true,
          startNs: startNs.toString(),
          endNs: endNs.toString(),
        }];
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: true,
          outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        };
      },
    });
    const h = createDualCheckboxAcceptanceHarness({
      mode: "headless_test",
      platform: "darwin",
      hostController: host.ctrl,
      controlProcessPid: 9000,
      spawnImpl: (_exe, _args, { env, slot }) => {
        const c = createFakeDualTargetChild({
          slot,
          pid: slot === "A" ? 6001 : 6002,
          windowId: slot === "A" ? 7001 : 7002,
        });
        children[slot] = c;
        c.attachEnv(env);
        return c;
      },
    });
    try {
      assert.equal((await h.launchDualTargetsAndBind()).ok, true);
      const res = await h.runTakeoverRound({
        human_ready_wait_ms: 400,
        onProtectedTakeoverReady: async ({ watchActive }) => {
          assert.equal(watchActive, true);
          host.deliverOsHumanPointerOnTarget("mouse_button", 6001, 7001, children.A);
          await new Promise((r) => setTimeout(r, 15));
        },
      });
      assert.equal(res.ok, true);
      assert.equal(nativeCallsA, 0);
      assert.equal(nativeCallsB, 1);
      assert.equal(res.checks.target_b_hud_visibility.status, "passed");
      assert.equal(res.checks.target_b_hud_visibility.delivery_stage, "ipc_sent");
      assert.equal(res.checks.target_b_hud_visibility.renderer_paint_verified, false);
    } finally {
      await h.dispose();
      host.ctrl.destroy();
    }
  }
});

test("Round 65 Step 3: On-demand dual target builder (mocked swiftc/fs), dual control HTML/preload CSP & isTrusted enforcement, and REAL main.js + dualYarnDevMenuAdapter + real computerUseController end-to-end guarded chain", async () => {
  const { spawnSync } = require("node:child_process");
  const {
    MACOS_DUAL_TARGET_SOURCE_FILES,
    MACOS_DUAL_APPKIT_TARGET_BINARY_NAME,
    ensureMacosDualAppKitTargetBuiltOnDemand,
  } = require(path.join(root, "tests/checkbox-acceptance/macosTargetBuilder"));
  const {
    DUAL_CONTROL_PAGE_HTML_PATH,
    DUAL_CONTROL_WINDOW_PRELOAD_PATH,
  } = require(path.join(root, "tests/checkbox-acceptance/electronControlWindowFactory"));
  const {
    DEFAULT_DUAL_YARN_DEV_MENU_LABEL,
    createLockedFixedDualTargetSpawner,
  } = require(path.join(root, "tests/checkbox-acceptance/dualYarnDevMenuAdapter"));

  // 1. Static checks on dualControlPage.html & dualControlWindowPreload.js (strict CSP, zero inline script, zero contextBridge, 4 fixed buttons, independent Quiet/Takeover result slots)
  const dualHtml = fs.readFileSync(DUAL_CONTROL_PAGE_HTML_PATH, "utf8");
  const dualPreload = fs.readFileSync(DUAL_CONTROL_WINDOW_PRELOAD_PATH, "utf8");
  assert.match(dualHtml, /script-src 'none'/);
  assert.doesNotMatch(dualHtml, /<script/i);
  assert.match(dualHtml, /id="probe-input"/);
  assert.match(dualHtml, /id="btn-launch"/);
  assert.match(dualHtml, /id="btn-start-quiet"/);
  assert.match(dualHtml, /id="btn-start-takeover"/);
  assert.match(dualHtml, /id="btn-stop"/);
  assert.match(dualHtml, /id="quiet-result"/);
  assert.match(dualHtml, /id="takeover-result"/);
  assert.match(dualHtml, /1500ms/);
  assert.match(dualHtml, /3000ms/);
  assert.doesNotMatch(dualHtml, /约 2 秒/);
  assert.doesNotMatch(dualPreload, /contextBridge\s*\./);
  assert.match(dualPreload, /e\.isTrusted !== true/);
  assert.match(dualPreload, /flops-cu-acc:action:launch_targets:/);
  assert.match(dualPreload, /flops-cu-acc:action:start_quiet_round:/);
  assert.match(dualPreload, /flops-cu-acc:action:start_takeover_round:/);
  assert.match(dualPreload, /flops-cu-acc:action:stop:/);

  // 2. Dual on-demand builder (ZERO real swiftc execution): fixed repo Swift sources, rejects /tmp, caches & rebuilds on corruption
  assert.equal(MACOS_DUAL_TARGET_SOURCE_FILES.length, 2);
  assert.ok(MACOS_DUAL_TARGET_SOURCE_FILES.every((p) => p.startsWith(root) && !p.startsWith("/tmp")));
  {
    const tmpReject = await ensureMacosDualAppKitTargetBuiltOnDemand({
      platform: "darwin",
      arch: "arm64",
      outputDir: "/tmp/should-be-rejected",
      runBuild: async () => { throw new Error("must not run build for /tmp"); },
    });
    assert.equal(tmpReject.ok, false);
    assert.equal(tmpReject.errorCode, "untrusted_tmp_binary_forbidden");
  }
  {
    // In-memory mock fs + mock runBuild producing a valid arm64 Mach-O header (0xfeedfacf, CPU_TYPE_ARM64=0x0100000c)
    const files = new Map();
    const dirs = new Set(["/mock/repo/build/checkbox-acceptance-target"]);
    for (const src of MACOS_DUAL_TARGET_SOURCE_FILES) {
      files.set(src, { buf: Buffer.from(`// mock ${path.basename(src)}`), mode: 0o644 });
    }
    const fakeMachoArm64 = Buffer.alloc(64);
    fakeMachoArm64.writeUInt32LE(0xfeedfacf, 0);
    fakeMachoArm64.writeUInt32LE(0x0100000c, 4);
    const mockFs = {
      existsSync: (p) => files.has(p) || dirs.has(p),
      lstatSync: (p) => {
        if (dirs.has(p)) return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false, size: 0, mode: 0o755 };
        if (files.has(p)) {
          const e = files.get(p);
          return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: e.buf.length, mode: e.mode };
        }
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
      mkdirSync: (p) => { dirs.add(p); },
      realpathSync: (p) => p,
      readFileSync: (p, enc) => {
        const b = files.get(p).buf;
        return enc ? b.toString(enc) : b;
      },
      writeFileSync: (p, data, opts) => {
        files.set(p, { buf: Buffer.isBuffer(data) ? data : Buffer.from(String(data)), mode: (opts && opts.mode) || 0o644 });
      },
      chmodSync: (p, mode) => { if (files.has(p)) files.get(p).mode = mode; },
      accessSync: () => {},
      renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); },
      unlinkSync: (p) => { files.delete(p); },
    };
    let buildInvocations = 0;
    const mockRunBuild = async ({ sourceFiles, stagedOutputPath }) => {
      buildInvocations += 1;
      assert.deepEqual(sourceFiles, [...MACOS_DUAL_TARGET_SOURCE_FILES]);
      files.set(stagedOutputPath, { buf: Buffer.from(fakeMachoArm64), mode: 0o755 });
      return { status: 0, stdout: "", stderr: "", error: null };
    };
    const r1 = await ensureMacosDualAppKitTargetBuiltOnDemand({
      platform: "darwin",
      arch: "arm64",
      outputDir: "/mock/repo/build/checkbox-acceptance-target",
      fsImpl: mockFs,
      runBuild: mockRunBuild,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.built, true);
    assert.equal(r1.reused, false);
    assert.equal(path.basename(r1.binaryPath), MACOS_DUAL_APPKIT_TARGET_BINARY_NAME);
    assert.equal(buildInvocations, 1);

    const r2 = await ensureMacosDualAppKitTargetBuiltOnDemand({
      platform: "darwin",
      arch: "arm64",
      outputDir: "/mock/repo/build/checkbox-acceptance-target",
      fsImpl: mockFs,
      runBuild: mockRunBuild,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.reused, true);
    assert.equal(buildInvocations, 1, "verified dual cache should be reused without rebuilding");

    // Corrupt cached binary -> triggers rebuild!
    files.get(r1.binaryPath).buf = Buffer.from("corrupted");
    const r3 = await ensureMacosDualAppKitTargetBuiltOnDemand({
      platform: "darwin",
      arch: "arm64",
      outputDir: "/mock/repo/build/checkbox-acceptance-target",
      fsImpl: mockFs,
      runBuild: mockRunBuild,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.built, true);
    assert.equal(buildInvocations, 2, "corrupted dual binary must rebuild");
  }

  // 3. Locked fixed dual spawner rejects arbitrary path, /tmp, and CLI args
  {
    const fixedDualBin = path.join(root, "build", "checkbox-acceptance-target", MACOS_DUAL_APPKIT_TARGET_BINARY_NAME);
    const spawner = createLockedFixedDualTargetSpawner(fixedDualBin, fixedDualBin);
    assert.throws(() => spawner("/tmp/evil", [], {}), (e) => e.errorCode === "untrusted_target_binary");
    assert.throws(() => spawner("/bin/sh", [], {}), (e) => e.errorCode === "untrusted_target_binary");
    assert.throws(() => spawner(fixedDualBin, ["--extra"], {}), (e) => e.errorCode === "forbidden_target_arguments");
  }

  // 4. REAL FlopsDesktop/main.js + REAL yarnDevMenuAdapter + REAL dualYarnDevMenuAdapter + REAL createComputerUseController
  //    + REAL electronControlWindowFactory(profile:"dual") + REAL dualControlWindowPreload.js + REAL dualCheckboxAcceptanceHarness
  //    in isolated child Node processes (strictly NO real Electron, NO .node, NO swiftc, NO codesign!)
  function runRealMainDualProbe(mode) {
    const script = `
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const { JSDOM } = require("jsdom");

const desktopRoot = ${JSON.stringify(root)};
const mode = ${JSON.stringify(mode)};
const fakeRunExec = path.join(desktopRoot, "node_modules/.flops-dev-apps/run-dual123/FlopsDesktop.app/Contents/MacOS/Electron");

const targetPlatform = mode === "non_darwin" ? "win32" : "darwin";
Object.defineProperty(process, "platform", { value: targetPlatform, configurable: true });
Object.defineProperty(process, "type", { value: "browser", configurable: true });
Object.defineProperty(process, "execPath", {
  value: mode === "plain_electron" ? path.join(desktopRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron") : fakeRunExec,
  configurable: true,
});
process.argv = [process.execPath, path.join(desktopRoot, "main.js")];
if (mode !== "missing_dev_flag" && mode !== "packaged") process.argv.push("--flops-development-instance");
if (mode === "tray_startup") process.argv.push("--tray-startup");

const telemetry = {
  computerUseCreateOpts: null,
  menuTemplates: [],
  trayTemplates: [],
  dialogMessages: [],
  eventsOrder: [],
  quitCalls: 0,
  unhandledRejections: [],
  codesignCalls: 0,
  dualBuildCalls: 0,
  spawnCalls: 0,
  nativeScopedCallsA: 0,
  nativeScopedCallsB: 0,
};
process.on("unhandledRejection", (err) => telemetry.unhandledRejections.push(String(err && err.message || err)));

const app = new EventEmitter();
app.isPackaged = mode === "packaged";
app.name = "FlopsDesktop";
app.userAgentFallback = "Mozilla/5.0 Electron/45.0.0";
app.getVersion = () => "0.6.1";
app.setName = () => {};
app.requestSingleInstanceLock = () => true;
app.whenReady = () => Promise.resolve();
app.getPath = () => "/tmp/flops-dual-main-test-userdata";
app.disableHardwareAcceleration = () => {};
app.setActivationPolicy = () => {};
app.dock = { hide() {}, show() {} };
app.commandLine = { appendSwitch() {} };
app.quit = () => {
  telemetry.quitCalls += 1;
  const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  app.emit("before-quit", ev);
  if (!ev.defaultPrevented) app.emit("will-quit");
};

const overlayInstances = [];
const controlWinInstances = [];
const origLoad = Module._load;
const fsReal = require("node:fs");
const dualHtmlText = fsReal.readFileSync(path.join(desktopRoot, "tests/checkbox-acceptance/dualControlPage.html"), "utf8");
const dualPreloadPath = path.join(desktopRoot, "tests/checkbox-acceptance/dualControlWindowPreload.js");

let nextWcId = 100;
let mainAppWin = null;
class FakeBrowserWindow extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this._destroyed = false;
    this._visible = opts.show !== false;
    this._focused = true;
    this.ignoreMouseEvents = false;
    this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 800, height: opts.height || 600 };
    const wc = new EventEmitter();
    wc.id = ++nextWcId;
    wc.isDestroyed = () => this._destroyed;
    wc.ipc = new EventEmitter();
    wc.setWindowOpenHandler = () => {};
    wc.getLastWebPreferences = () => ({ ...(opts.webPreferences || {}) });
    wc.send = (ch, payload) => {
      if (this._rendererIpcListeners) {
        for (const fn of (this._rendererIpcListeners.get(ch) || [])) fn({}, payload);
      }
    };
    this.webContents = wc;
    this.mainFrame = null;

    if (opts.title === "Flops AI 桌面控制边框" || opts.title === "Flops AI 桌面控制停止") {
      overlayInstances.push(this);
    } else if (opts.webPreferences && opts.webPreferences.preload && path.resolve(opts.webPreferences.preload) === path.resolve(dualPreloadPath)) {
      controlWinInstances.push(this);
    } else if (!mainAppWin) {
      mainAppWin = this;
    }
  }
  static getAllWindows() { return [...overlayInstances, ...controlWinInstances, ...(mainAppWin ? [mainAppWin] : [])].filter((w) => !w._destroyed); }
  isDestroyed() { return this._destroyed; }
  isVisible() { return !this._destroyed && this._visible; }
  isFocused() { return !this._destroyed && this._focused; }
  isMinimized() { return Boolean(this._minimized); }
  minimize() { this._minimized = true; this._focused = false; }
  restore() { this._minimized = false; this.restoreCalls = (this.restoreCalls || 0) + 1; }
  moveTop() { this.moveTopCalls = (this.moveTopCalls || 0) + 1; }
  show() { this._visible = true; this.showCalls = (this.showCalls || 0) + 1; this.emit("show"); }
  showInactive() { this._visible = true; this.emit("show"); }
  hide() { this._visible = false; }
  focus() { this._focused = true; this.focusCalls = (this.focusCalls || 0) + 1; }
  blur() { this._focused = false; this.emit("blur"); }
  close() { if (!this._destroyed) { this._destroyed = true; this._visible = false; this.emit("closed"); } }
  destroy() { if (!this._destroyed) { this._destroyed = true; this._visible = false; this.emit("closed"); } }
  setIgnoreMouseEvents(flag) { this.ignoreMouseEvents = Boolean(flag); }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setBounds(b) { this.bounds = { ...b }; }
  getBounds() { return { ...this.bounds }; }
  setTitle() {}
  setMenuBarVisibility() {}
  loadFile() {
    this.webContents.emit("did-finish-load");
  }
  loadURL(url) {
    if (controlWinInstances.includes(this)) {
      const dom = new JSDOM(dualHtmlText, { url });
      this._dom = dom;
      const wc = this.webContents;
      const frame = {
        routingId: wc.id * 10,
        processId: process.pid,
        frameTreeNodeId: wc.id * 100,
        parent: null,
        url,
        send: (ch, payload) => {
          for (const fn of (this._rendererIpcListeners.get(ch) || [])) fn({}, payload);
        },
      };
      wc.mainFrame = frame;
      this._rendererIpcListeners = new Map();
      const fakeIpcRenderer = {
        on: (ch, fn) => {
          if (!this._rendererIpcListeners.has(ch)) this._rendererIpcListeners.set(ch, []);
          this._rendererIpcListeners.get(ch).push(fn);
        },
        send: (ch, ...args) => {
          wc.ipc.emit(ch, { sender: wc, senderFrame: frame }, ...args);
        },
      };
      // Execute REAL dualControlWindowPreload.js inside this control window's JSDOM!
      const preloadSrc = fsReal.readFileSync(dualPreloadPath, "utf8");
      const preloadFn = new Function("require", "window", "document", preloadSrc);
      const doc = dom.window.document;
      doc.hasFocus = () => this._focused;
      // Record button click listeners in JSDOM so the test can invoke them with { isTrusted: true }
      // (JSDOM marks Event.prototype.isTrusted non-configurable), while untrusted clicks still use real MouseEvent!
      this._buttonClickListeners = new Map();
      for (const id of ["btn-launch", "btn-start-quiet", "btn-start-takeover", "btn-stop"]) {
        const el = doc.getElementById(id);
        if (el) {
          const origAdd = el.addEventListener.bind(el);
          el.addEventListener = (type, fn, opts) => {
            if (type === "click") {
              if (!this._buttonClickListeners.has(id)) this._buttonClickListeners.set(id, []);
              this._buttonClickListeners.get(id).push(fn);
            }
            return origAdd(type, fn, opts);
          };
        }
      }
      preloadFn((req) => { if (req === "electron") return { ipcRenderer: fakeIpcRenderer }; throw new Error("unexpected preload require: " + req); }, dom.window, doc);

      wc.emit("did-start-navigation", {}, url, false, true);
      wc.emit("did-navigate", {}, url);
      wc.emit("did-finish-load");
      return Promise.resolve();
    }
    return Promise.resolve();
  }
}

class FakeTray {
  constructor() {}
  setTitle() {}
  setImage() {}
  setToolTip() {}
  setContextMenu() {}
  isDestroyed() { return false; }
  on() {}
  destroy() {}
}

const primaryDisp = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 835 }, scaleFactor: 2 };
const fakeScreen = Object.assign(new EventEmitter(), {
  getCursorScreenPoint: () => ({ x: 300, y: 300 }),
  getPrimaryDisplay: () => primaryDisp,
  getAllDisplays: () => [primaryDisp],
});
const fakePowerMonitor = new EventEmitter();
const fakeElectron = {
  app,
  BrowserWindow: FakeBrowserWindow,
  ipcMain: { handle() {}, on() {}, removeHandler() {} },
  Menu: {
    buildFromTemplate: (tpl) => { telemetry.menuTemplates.push(tpl); return tpl; },
    setApplicationMenu: () => {},
  },
  Tray: FakeTray,
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => false, resize: () => ({ setTemplateImage() {} }), setTemplateImage() {} }),
    createFromDataURL: () => ({ isEmpty: () => false, resize: () => ({ setTemplateImage() {} }), setTemplateImage() {} }),
    createEmpty: () => ({ isEmpty: () => true, resize: () => ({ setTemplateImage() {} }), setTemplateImage() {} }),
  },
  dialog: {
    showMessageBox: async (parentOrOpts, maybeOpts) => {
      const hasParent = maybeOpts !== undefined;
      const opts = hasParent ? maybeOpts : parentOrOpts;
      const parent = hasParent ? parentOrOpts : null;
      assert.ok(hasParent && parent === mainAppWin, "darwin failure notice MUST attach as sheet to visible mainWindow, never parentless app-modal");
      telemetry.dialogMessages.push(opts);
      return { response: 0 };
    },
    showErrorBox: () => {},
  },
  shell: { openExternal() {} },
  nativeTheme: new EventEmitter(),
  globalShortcut: { register: () => true, unregisterAll() {} },
  powerMonitor: fakePowerMonitor,
  screen: fakeScreen,
  systemPreferences: { isTrustedAccessibilityClient: () => true },
  desktopCapturer: { getSources: async () => [] },
};

// Mock OS boundary for REAL createComputerUseController (NO real .node!)
let cuEnabled = mode === "e2e_dual_flow" || mode === "e2e_dual_default_takeover_timeout";
let realControllerRef = null;
const seenScopedTimeoutMs = [];
let clockNs = 10000000000000000000n;
let watchActive = false;
let watchMonitorGen = 0;
let sigSeq = 0;
const signals = [];
let onBackendEvent = null;
const spawnedChildren = {};

function makeZeroPtrObsLocal() {
  return {
    version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
    observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
  };
}

function createFakeDualChild(slot, env) {
  const { ENV_KEYS, DUAL_TARGET_SPECS, DUAL_FIXED_SCENARIO_ID, PROTOCOL_VERSION } = origLoad(path.join(desktopRoot, "tests/checkbox-acceptance/dualTargetProtocol"), module, false);
  const spec = DUAL_TARGET_SPECS.darwin[slot];
  const pid = slot === "A" ? 6101 : 6102;
  const wid = slot === "A" ? 7101 : 7102;
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.state = {
    checked: false, disabled: false, actionCount: 0,
    selfBecameFrontmost: false, selfBecameActive: false, anyWindowBecameKeyOrMain: false,
    clockSource: spec.clockSource, actionIntervals: [],
    nonControlInputCount: 0, lastNonControlInputNs: "0", lastNonControlInputKind: "none",
  };
  const sessionId = env[ENV_KEYS.SESSION_ID];
  const nonce = env[ENV_KEYS.NONCE];
  const handshakeToken = env[ENV_KEYS.HANDSHAKE_TOKEN];
  const emitFrame = (obj) => child.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\\n"));
  child.stdin = {
    destroyed: false,
    write: (line) => {
      for (const rawLine of String(line).split("\\n")) {
        if (!rawLine.trim()) continue;
        const msg = JSON.parse(rawLine);
        if (msg.type === "target:read-state") {
          setImmediate(() => emitFrame({
            protocolVersion: PROTOCOL_VERSION,
            type: "target:state",
            slot, sessionId, nonce, reqId: msg.reqId, pid,
            ...child.state,
            lastNonControlInputNs: String(child.state.lastNonControlInputNs),
          }));
        } else if (msg.type === "target:shutdown") {
          setImmediate(() => {
            emitFrame({
              protocolVersion: PROTOCOL_VERSION,
              type: "target:bye",
              slot, sessionId, nonce, pid,
              reason: msg.reason || "shutdown",
              actionCount: child.state.actionCount,
            });
            child.emit("exit", 0, null);
          });
        }
      }
      return true;
    },
    end: () => {},
  };
  child.kill = () => { child.killed = true; child.emit("exit", 0, "SIGTERM"); };
  setImmediate(() => emitFrame({
    protocolVersion: PROTOCOL_VERSION,
    type: "target:ready",
    slot,
    targetKind: spec.targetKind,
    windowNumber: wid,
    windowNativeHandle: 0,
    sessionId, nonce, handshakeToken, pid,
    platform: "darwin",
    scenarioId: DUAL_FIXED_SCENARIO_ID,
    clockSource: spec.clockSource,
    windowTitle: spec.windowTitle,
    windowIdentifier: spec.windowIdentifier,
    elementIdentifier: spec.elementIdentifier,
    elementTitle: spec.elementTitle,
    windowRect: spec.windowRect,
    nonActivating: true,
    ...child.state,
    lastNonControlInputNs: String(child.state.lastNonControlInputNs),
  }));
  spawnedChildren[slot] = child;
  return child;
}

const realComputerUseMod = origLoad(path.join(desktopRoot, "main/computerUse"), module, false);
const realIdentityMod = origLoad(path.join(desktopRoot, "tests/checkbox-acceptance/macosYarnDevIdentity"), module, false);
const realBuilderMod = origLoad(path.join(desktopRoot, "tests/checkbox-acceptance/macosTargetBuilder"), module, false);
const fixedDualBin = path.join(desktopRoot, "build/checkbox-acceptance-target/flops-macos-dual-checkbox-target-appkit");

// Patch fs lstat/realpath ONLY for the fixedDualBin path in e2e test so locked spawner checks pass without touching disk!
const origLstatSync = fsReal.lstatSync;
const origRealpathSync = fsReal.realpathSync;
fsReal.lstatSync = function (p, ...rest) {
  if (path.resolve(String(p)) === path.resolve(fixedDualBin)) {
    return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, size: 1024, mode: 0o755 };
  }
  return origLstatSync.call(this, p, ...rest);
};
fsReal.realpathSync = function (p, ...rest) {
  if (path.resolve(String(p)) === path.resolve(fixedDualBin)) return path.resolve(fixedDualBin);
  return origRealpathSync.call(this, p, ...rest);
};

// Intercept child_process.spawn ONLY for fixedDualBin (NEVER run a real binary!)
const cpMod = require("node:child_process");
const origSpawn = cpMod.spawn;
const { DUAL_TARGET_SLOT_ENV_KEY } = origLoad(path.join(desktopRoot, "tests/checkbox-acceptance/dualTargetProtocol"), module, false);
cpMod.spawn = function (exe, args, opts) {
  if (path.resolve(String(exe)) === path.resolve(fixedDualBin)) {
    telemetry.spawnCalls += 1;
    const slot = opts && opts.env ? opts.env[DUAL_TARGET_SLOT_ENV_KEY] : "A";
    return createFakeDualChild(slot, opts.env);
  }
  return origSpawn.call(this, exe, args, opts);
};

const testMintedAttestations = new WeakMap();
Module._load = function (request, parent, isMain) {
  if (request === "electron") return fakeElectron;
  if (typeof request === "string" && request.endsWith(".node")) throw new Error("BLOCKED .node load: " + request);
  if (request === "electron-updater") return { autoUpdater: { setFeedURL() {}, on() {}, checkForUpdates: async () => {} } };
  if (request === "./dualYarnDevMenuAdapter" && mode === "missing_dual_adapter") {
    const e = new Error("Cannot find module './dualYarnDevMenuAdapter'");
    e.code = "MODULE_NOT_FOUND";
    throw e;
  }
  if (request === "./macosYarnDevIdentity") {
    return {
      ...realIdentityMod,
      verifyMacosYarnDevHostIdentity: async () => {
        telemetry.codesignCalls += 1;
        if (mode === "e2e_dual_open_fail") {
          return { ok: false, errorCode: "codesign_bundle_verify_failed", error: "raw /secret/dev/path" };
        }
        const fakeBin = fakeRunExec;
        const fakeApp = path.resolve(fakeBin, "../../..");
        const fakePlist = path.join(fakeApp, "Contents", "Info.plist");
        const cdHash = "a".repeat(40);
        const res = await realIdentityMod.verifyMacosYarnDevHostIdentityOfflineForTests({
          platform: "darwin", processType: "browser", pid: process.pid,
          execPath: fakeBin, argv: process.argv, desktopRoot,
          fsImpl: {
            lstatSync: (p) => ({
              isSymbolicLink: () => false,
              isDirectory: () => p !== fakeBin && p !== fakePlist,
              isFile: () => p === fakeBin || p === fakePlist,
            }),
            realpathSync: (p) => p,
          },
          runCommand: async (cmd, args) => {
            if (cmd === "/usr/bin/plutil") {
              return {
                status: 0,
                stdout: JSON.stringify({
                  CFBundleIdentifier: "studio.xenotech.flopsdesktop",
                  CFBundleName: "FlopsDesktop",
                  CFBundleExecutable: "Electron",
                }),
                stderr: "",
              };
            }
            if (args.includes("--verify")) {
              return { status: 0, stdout: "", stderr: fakeApp + ": valid on disk\\n" };
            }
            return {
              status: 0,
              stdout: "",
              stderr: [
                "Executable=" + fakeBin,
                "Identifier=studio.xenotech.flopsdesktop",
                "Format=app bundle with Mach-O thin (arm64)",
                "CDHash=" + cdHash,
                "Signature=adhoc",
                "Info.plist entries=20",
                "Sealed Resources version=2 rules=13 files=10",
              ].join("\\n") + "\\n",
            };
          },
        });
        if (res.ok && res.attestation) {
          testMintedAttestations.set(res.attestation, res.attestation);
        }
        return res;
      },
      validateLiveMacosYarnDevAttestation: (att, opts = {}) => {
        const id = testMintedAttestations.get(att);
        if (id && (!opts.expectedPid || id.pid === opts.expectedPid)) {
          return { ok: true, identity: id };
        }
        return realIdentityMod.validateLiveMacosYarnDevAttestation(att, opts);
      },
    };
  }
  if (request === "./macosTargetBuilder") {
    return {
      ...realBuilderMod,
      ensureMacosDualAppKitTargetBuiltOnDemand: async () => {
        telemetry.dualBuildCalls += 1;
        return { ok: true, reused: true, built: false, binaryPath: fixedDualBin, canonicalBinaryPath: fixedDualBin };
      },
    };
  }
  if (request === "./main/computerUse") {
    return {
      ...realComputerUseMod,
      createComputerUseController: (opts) => {
        telemetry.computerUseCreateOpts = opts;
        const ctrl = realComputerUseMod.createComputerUseController({
          ...opts,
          hudAutoHideMs: 250,
          backendOverride: ({ onEvent }) => {
            onBackendEvent = onEvent;
            return {
              getStatus: () => ({
                nativeAvailable: true,
                accessibility: { granted: true },
                screenRecording: { granted: true },
                listenerHealthy: true,
                faultListenerLost: false,
                sessionLocked: false,
                secureInputActive: false,
                controlEpoch: 1,
                cooldownRemainingMs: 0,
              }),
              startMonitor: async () => ({ ok: true, listenerHealthy: true }),
              stopMonitor: async () => ({ ok: true }),
              getForegroundWindow: async () => ({ pid: process.pid, window_id: 99001 }),
              supportsConcurrentDirectUi: () => true,
              setScopedTakeoverWatch: (active) => {
                watchActive = Boolean(active);
                if (watchActive) {
                  if (watchMonitorGen === 0) watchMonitorGen = 1;
                  else watchMonitorGen += 1;
                } else {
                  watchMonitorGen += 1;
                }
                sigSeq = 0;
                signals.length = 0;
                return { ok: true, watchActive, monitorGen: watchActive ? watchMonitorGen : 0, latestSeq: sigSeq };
              },
              drainTakeoverSignals: ({ afterSeq = 0, expectedMonitorGen = 0, activateWatch = false } = {}) => {
                let effAfter = afterSeq;
                if (activateWatch && !watchActive) {
                  watchActive = true;
                  watchMonitorGen += 1;
                  sigSeq = 0;
                  signals.length = 0;
                  effAfter = 0;
                }
                const out = signals.filter((s) => s.monitorGen === watchMonitorGen && s.seq > effAfter);
                const nextSeq = out.length > 0 ? out[out.length - 1].seq : effAfter;
                return {
                  ok: true,
                  watchActive,
                  monitorGen: watchActive ? watchMonitorGen : 0,
                  nextSeq,
                  latestSeq: sigSeq,
                  overflowed: false,
                  monitorGenMismatch: expectedMonitorGen > 0 && expectedMonitorGen !== watchMonitorGen,
                  signals: out,
                };
              },
              readMonotonicClockInternal: () => {
                clockNs += 1000n;
                return { ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: clockNs.toString() };
              },
              cancelScopedDirectUi: () => ({ ok: true }),
              setScopedCheckboxState: async (payload) => {
                const slot = payload.pid === 6101 ? "A" : "B";
                if (slot === "A") telemetry.nativeScopedCallsA += 1;
                if (slot === "B") telemetry.nativeScopedCallsB += 1;
                const enterNs = (clockNs += 1000n).toString();
                const sNs = (clockNs += 2000n).toString();
                await new Promise((r) => setTimeout(r, 20));
                const eNs = (clockNs += 50000n).toString();
                if (spawnedChildren[slot]) {
                  spawnedChildren[slot].state.checked = true;
                  spawnedChildren[slot].state.actionCount += 1;
                  spawnedChildren[slot].state.actionIntervals.push({
                    seq: 1, path: "accessibility_perform_press", route: slot === "A" ? "cell" : "button",
                    performedOk: true, startNs: sNs, endNs: eNs,
                  });
                }
                const exitNs = (clockNs += 1000n).toString();
                return {
                  ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
                  workerTiming: { clockSource: "darwin_clock_uptime_raw_ns", enterNs, exitNs, dispatchStartNs: sNs },
                  pointerObservation: makeZeroPtrObsLocal(),
                };
              },
              destroy: () => {},
            };
          },
        });
        const origDestroy = ctrl.destroy.bind(ctrl);
        ctrl.destroy = () => { telemetry.eventsOrder.push("computerUse.destroy"); return origDestroy(); };
        const origExecScoped = ctrl.executeScopedDirectUiCheckbox.bind(ctrl);
        ctrl.executeScopedDirectUiCheckbox = (args, meta) => {
          seenScopedTimeoutMs.push(args && args.timeout_ms);
          return origExecScoped(args, meta);
        };
        realControllerRef = ctrl;
        return ctrl;
      },
    };
  }
  if (request === "./main/settings") {
    return {
      readWindowCloseSetting: () => ({ destroyWindowOnClose: true, appearance: "system", forceDisableGpuAccel: false, cobrowserTrustedInsecureOrigins: [], computerUseEnabled: cuEnabled }),
      writeWindowCloseSetting: (patch) => { if (patch && typeof patch.computerUseEnabled === "boolean") cuEnabled = patch.computerUseEnabled; },
      readOpenConversations: () => [],
      writeOpenConversations: () => {},
      normalizeTrustedInsecureOrigins: () => [],
      markTrustedInsecureOriginsApplied: () => {},
      normalizeAppearanceMode: () => "system",
    };
  }
  if (request === "./main/businessNetwork") return { installStartupGate: () => {}, initialize: async () => {}, save: () => {}, status: () => ({ gui_effective: null }), onChange: () => {} };
  if (request === "./main/trayMenu") return {
    createTrayNetworkController: () => ({ getBusy: () => false, toggleNetworkEnhancement() {}, confirmAndRestartNetworkEnhancement() {}, inspectNetworkUnavailable() {} }),
    buildTrayMenuTemplate: ({ actions }) => { const t = [{ label: "Quit", click: actions.quitApp }]; telemetry.trayTemplates.push(t); return t; },
    buildTrayMenuToken: () => "tok", buildTrayTooltip: () => "Flops", applyTrayMenuForPlatform: () => {},
  };
  if (request === "./main/systemVolume") return { registerSystemVolume: () => {} };
  if (request === "./main/launchAgent") return { refreshServiceLaunchAgentPathIfEnabledBestEffort: () => {} };
  if (request === "./main/runtime") return {
    ensureServiceProcess: async () => {}, setComputerUseBridgeProvider: () => {},
    startRuntimeStatusMonitor: () => {}, stopRuntimeStatusMonitor: () => {},
    isRuntimeReachable: async () => true, restartCoreServiceFromUi: async () => {},
    stopCoreForNetworkRestart: async () => {}, getStatus: async () => ({ running: true }),
    stopCoreServiceFromUi: async () => {}, stopServiceProcess: async () => {},
  };
  if (request === "./main/ipcHandlers") return { registerIpcHandlers: () => {} };
  if (request === "./main/conversationAudioRegistry") return { registerIpcHandlers: () => {}, clear: () => {} };
  if (request === "./main/externalUrlGuard") return { installExternalUrlGuard: () => {}, routeToRenderer: () => {} };
  if (request === "./main/browserView") return { configure: () => {}, startBridgeServer: async () => {}, registerIpcHandlers: () => {}, setDictationMuted: () => {}, isCastHostWindow: () => false, destroyAll: () => {} };
  if (request === "./main/macosFilesystemPrivacyProbe") return { warmupMacosFilesystemPrivacyProbes: () => {} };
  if (request === "./main/macosComputerUsePermissions") return { createMacosComputerUsePermissionsController: () => ({ closeHelperWindow: () => {}, destroy: () => {} }) };
  if (request === "./main/nativeScroll") return { registerNativeScroll: () => ({ attach() {}, detach() {}, destroy() {} }) };
  if (request === "./main/nativeWorkspaceKeys") return { registerNativeWorkspaceKeys: () => ({ attach() {}, detach() {}, destroy() {} }) };
  if (request === "./main/macWorkspaceKeyRelay") return { installMacWorkspaceKeyRelay: () => {} };
  if (request === "./main/pageNavigationRelay") return { installComposerFocus: () => {} };
  if (request === "./main/floatBall") return { configure: () => {}, registerIpcHandlers: () => {}, showIfEnabled: () => {}, isDeskPetFloatingFamilyWindow: () => false, destroyFloatBallWindow: () => {} };
  if (request === "./main/quickOpenGlobalShortcut") return { register: () => {}, unregister: () => {}, registerQuickOpenGlobalShortcuts: () => {} };
  if (request === "./main/quickOpenDispatch") return { createQuickOpenDispatch: () => ({ trigger() {} }) };
  if (request === "./main/windowCloseShortcut") return { installWindowCloseShortcut: () => {} };
  if (request === "./main/uiLayoutCacheKeys") return { UI_LAYOUT_LOCAL_STORAGE_KEYS: [] };
  return origLoad.apply(this, arguments);
};

// Load REAL FlopsDesktop/main.js!
require(path.join(desktopRoot, "main.js"));

function dispatchTrustedClick(win, btnId) {
  const fns = (win._buttonClickListeners && win._buttonClickListeners.get(btnId)) || [];
  assert.ok(fns.length >= 1, "expected click listener on " + btnId);
  for (const fn of fns) {
    fn({ isTrusted: true, preventDefault() {} });
  }
}

function dispatchUntrustedClick(win, btnId) {
  const doc = win._dom.window.document;
  const btn = doc.getElementById(btnId);
  const ev = new win._dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  btn.dispatchEvent(ev);
}

(async () => {
  try {
    await new Promise((r) => setTimeout(r, 40));
    const latestMenu = telemetry.menuTemplates[telemetry.menuTemplates.length - 1] || [];
    const viewMenu = latestMenu.find((m) => m && m.label === "View");
    const singleItem = viewMenu && Array.isArray(viewMenu.submenu) ? viewMenu.submenu.find((i) => i && i.label === "后台复选框验收…") : null;
    const dualItem = viewMenu && Array.isArray(viewMenu.submenu) ? viewMenu.submenu.find((i) => i && i.label === ${JSON.stringify(DEFAULT_DUAL_YARN_DEV_MENU_LABEL)}) : null;

    if (["packaged", "non_darwin", "missing_dev_flag", "tray_startup", "plain_electron"].includes(mode)) {
      assert.equal(singleItem || null, null);
      assert.equal(dualItem || null, null);
      assert.notEqual(telemetry.computerUseCreateOpts && telemetry.computerUseCreateOpts.multiSessionDirectUiEnabled, true);
      assert.notEqual(telemetry.computerUseCreateOpts && telemetry.computerUseCreateOpts.experimentalDirectUiEnabled, true);
    } else if (mode === "missing_dual_adapter") {
      assert.ok(singleItem, "single menu remains available when dual adapter is absent");
      assert.equal(dualItem || null, null, "dual menu must NOT appear when dual adapter is absent");
      assert.equal(telemetry.computerUseCreateOpts.experimentalDirectUiEnabled, true);
      assert.notEqual(telemetry.computerUseCreateOpts.multiSessionDirectUiEnabled, true, "multiSessionDirectUiEnabled MUST stay off without dual adapter");
    } else if (mode === "e2e_dual_open_fail") {
      assert.ok(singleItem && dualItem);
      assert.equal(telemetry.codesignCalls, 0, "zero startup codesign side effects");
      assert.equal(telemetry.dualBuildCalls, 0, "zero startup build side effects");
      dualItem.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(telemetry.codesignCalls, 1);
      assert.equal(telemetry.dualBuildCalls, 0, "build must not run after codesign failure");
      assert.equal(telemetry.dialogMessages.length, 1);
      assert.equal(telemetry.dialogMessages[0].message.includes("/secret/dev/path"), false, "no raw path leak");
      assert.equal(telemetry.nativeScopedCallsA + telemetry.nativeScopedCallsB, 0);
    } else if (mode === "e2e_dual_flow") {
      // Cold start: zero side effects before click!
      assert.ok(singleItem && dualItem);
      assert.equal(dualItem.accelerator, undefined);
      assert.equal(telemetry.computerUseCreateOpts.experimentalDirectUiEnabled, true);
      assert.equal(telemetry.computerUseCreateOpts.multiSessionDirectUiEnabled, true);
      assert.equal(telemetry.codesignCalls, 0);
      assert.equal(telemetry.dualBuildCalls, 0);
      assert.equal(controlWinInstances.length, 0);

      // Click View -> 双窗并发复选框验收…
      dualItem.click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(telemetry.codesignCalls, 1);
      assert.equal(telemetry.dualBuildCalls, 1);
      assert.equal(controlWinInstances.length, 1, "dialogs=" + JSON.stringify(telemetry.dialogMessages));
      const ctrlWin = controlWinInstances[0];
      assert.equal(ctrlWin.isVisible(), true);

      // Repeated click on View -> 双窗并发复选框验收… while already open (even blurred & minimized):
      // MUST restore + focus existing control window with ZERO modal dialog, ZERO duplicate window, ZERO re-verify/re-build!
      ctrlWin.blur();
      ctrlWin.minimize();
      assert.equal(ctrlWin.isFocused(), false);
      assert.equal(ctrlWin.isMinimized(), true);
      dualItem.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(telemetry.dialogMessages.length, 0, "repeated View click when dual window is open MUST NOT show any modal alert");
      assert.equal(controlWinInstances.length, 1, "repeated View click MUST NOT open a second control window");
      assert.equal(telemetry.codesignCalls, 1, "repeated View click MUST NOT re-run codesign");
      assert.equal(telemetry.dualBuildCalls, 1, "repeated View click MUST NOT re-run target build");
      assert.equal(ctrlWin.isMinimized(), false, "repeated View click MUST restore minimized control window");
      assert.equal(ctrlWin.isFocused(), true, "repeated View click MUST focus existing control window");
      assert.ok((ctrlWin.restoreCalls || 0) >= 1);
      assert.ok((ctrlWin.moveTopCalls || 0) >= 1);
      assert.ok((ctrlWin.focusCalls || 0) >= 1);

      // Mutual exclusion: clicking single-window menu while dual is open MUST be rejected via non-blocking mainWindow sheet!
      singleItem.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(telemetry.dialogMessages.length, 1);
      assert.ok(telemetry.dialogMessages[0].message.includes("双窗并发复选框验收正在打开或运行中"));

      // Untrusted click produces ZERO spawns / ZERO dispatch!
      dispatchUntrustedClick(ctrlWin, "btn-launch");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(telemetry.spawnCalls, 0, "untrusted click MUST be ignored by isolated preload");

      // Trusted click on Launch Targets -> spawns A & B and binds independently
      dispatchTrustedClick(ctrlWin, "btn-launch");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(telemetry.spawnCalls, 2, "status=" + ctrlWin._dom.window.document.getElementById("status").textContent);
      assert.equal(realControllerRef.getScopedDirectUiSnapshotInternal().active_bindings_count, 2);

      // Repeated View -> 双窗并发复选框验收… click AFTER targets are launched:
      // MUST focus existing control window non-blockingly without disturbing live targets/bindings or popping any dialog!
      ctrlWin.blur();
      dualItem.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(telemetry.dialogMessages.length, 1, "repeated View click after target launch MUST NOT pop any new dialog");
      assert.equal(controlWinInstances.length, 1);
      assert.equal(ctrlWin.isFocused(), true);
      assert.equal(realControllerRef.getScopedDirectUiSnapshotInternal().active_bindings_count, 2, "live bindings must remain intact");

      // Test REAL positive Quiet Round + REAL positive Takeover Round through trusted preload button clicks!
      // First verify single-window vs dual-window mutual exclusion works BOTH directions too.
      // (a) Revoke during countdown -> ZERO dispatch on A & B, #quiet-result updated while #takeover-result stays untouched!
      const doc = ctrlWin._dom.window.document;
      const input = doc.getElementById("probe-input");
      input.focus();
      input.setSelectionRange(0, 5);
      dispatchTrustedClick(ctrlWin, "btn-start-quiet");
      await new Promise((r) => setTimeout(r, 40));
      realControllerRef.setEnabled(false);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(telemetry.nativeScopedCallsA, 0, "revoke during countdown must yield ZERO dispatch on A");
      assert.equal(telemetry.nativeScopedCallsB, 0, "revoke during countdown must yield ZERO dispatch on B");
      assert.ok(doc.getElementById("quiet-result").textContent.includes("未通过"));
      assert.equal(doc.getElementById("takeover-result").textContent, "尚未执行", "takeover result must remain independent");

      // (b) Re-enable & stop + relaunch fresh targets -> positive Quiet Overlap Round PASS via trusted #btn-start-quiet!
      //     Also prove safe pre-start auto-selection: blur input first while control window has focus, then click Start Quiet!
      realControllerRef.setEnabled(true);
      dispatchTrustedClick(ctrlWin, "btn-stop");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(realControllerRef.getStateSnapshot().enabled, true, "stopping test MUST NOT disable global Computer Use switch");
      assert.ok(doc.getElementById("btn-launch").classList.contains("recommended"));
      dispatchTrustedClick(ctrlWin, "btn-launch");
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(doc.getElementById("btn-start-quiet").classList.contains("recommended"), "after first launch, Quiet should be the single recommended action");
      assert.equal(doc.getElementById("btn-launch").textContent, "重开 A、B 窗口");
      assert.equal(doc.getElementById("status").textContent.includes("PID"), false, "first-screen status must not expose PID");
      assert.ok(doc.getElementById("tech-detail").textContent.includes("pid=6101"), "technical details should remain folded in #tech-detail");

      // Deliberately blur probe-input (no manual selection!) while window is focused -> trusted click auto-focuses & selects preset text
      input.blur();
      input.setSelectionRange(0, 0);
      assert.notEqual(doc.activeElement, input);
      dispatchTrustedClick(ctrlWin, "btn-start-quiet");
      assert.equal(doc.activeElement, input, "trusted start click on focused window must auto-focus probe-input before run");
      assert.equal(input.selectionStart, 0);
      assert.equal(input.selectionEnd, input.value.length);
      // Rapid double-click during active run must be ignored and must NOT disturb active selection!
      input.setSelectionRange(2, 6);
      dispatchTrustedClick(ctrlWin, "btn-start-quiet");
      assert.equal(input.selectionStart, 2, "double-click during active run must not alter selection");
      assert.equal(input.selectionEnd, 6, "double-click during active run must not alter selection");
      await new Promise((r) => setTimeout(r, 2600));
      assert.equal(telemetry.nativeScopedCallsA, 1, "quiet-result=" + doc.getElementById("quiet-result").textContent + " status=" + doc.getElementById("status").textContent);
      assert.equal(telemetry.nativeScopedCallsB, 1);
      assert.ok(doc.getElementById("quiet-result").textContent.includes("通过："), "quiet-result=" + doc.getElementById("quiet-result").textContent);
      assert.ok(doc.getElementById("quiet-tech-detail").textContent.includes("通过（PASS）"), "quiet-tech-detail=" + doc.getElementById("quiet-tech-detail").textContent);
      assert.equal(doc.getElementById("quiet-tech-details").open, false, "quiet technical details must stay collapsed by default");
      assert.equal(doc.getElementById("takeover-result").textContent, "尚未执行", "quiet round must NOT touch takeover-result");
      assert.ok(doc.getElementById("btn-launch").classList.contains("recommended"), "after quiet PASS, relaunch should be single recommended next step");

      // (c) Relaunch fresh targets directly (original launch can reopen without needing Stop!) -> positive Takeover Round PASS!
      //     Once both A & B enter real watch protection (watchActive===true), deliver OS human scroll on A non-control area!
      dispatchTrustedClick(ctrlWin, "btn-launch");
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(doc.getElementById("btn-start-takeover").classList.contains("recommended"), "after quiet PASS + relaunch, Takeover should be single recommended action");
      input.focus();
      input.setSelectionRange(0, 5);
      dispatchTrustedClick(ctrlWin, "btn-start-takeover");
      // Poll until the control window displays the real dual-protection human prompt ("现在点左边 A 窗口的空白处一次，别点方框"),
      // proving BOTH A & B have finished HUD readiness and entered the protected barrier!
      for (let i = 0; i < 50; i += 1) {
        if (
          watchActive &&
          realControllerRef.getScopedDirectUiSnapshotInternal().active_ops_count === 2 &&
          doc.getElementById("status").textContent.includes("现在点左边 A 窗口的空白处一次，别点方框")
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(watchActive, true);
      assert.equal(realControllerRef.getScopedDirectUiSnapshotInternal().active_ops_count, 2);
      assert.ok(doc.getElementById("status").textContent.includes("现在点左边 A 窗口的空白处一次，别点方框"));
      assert.ok(doc.getElementById("next-step").textContent.includes("现在点左边 A 窗口的空白处一次，别点方框"));
      assert.ok(doc.getElementById("tech-detail").textContent.includes("已进入双保护窗口"));
      clockNs += 5000n;
      const evNs = clockNs.toString();
      spawnedChildren.A.state.nonControlInputCount += 1;
      spawnedChildren.A.state.lastNonControlInputNs = evNs;
      spawnedChildren.A.state.lastNonControlInputKind = "mouse_scroll";
      sigSeq += 1;
      signals.push({
        seq: sigSeq,
        monitorGen: watchMonitorGen,
        kind: "mouse_scroll",
        eventTimeNs: evNs,
        clockSource: "darwin_clock_uptime_raw_ns",
        eventTimeTargetProven: true,
        hitWindow: { valid: true, pid: 6101, window_id: 7101, window_number: 7101, ambiguous: false },
        fgWindow: { valid: true, pid: process.pid, window_id: 99001, ambiguous: false },
      });
      onBackendEvent({ event: "user_preempted", preemptKind: "mouse_scroll", controlEpoch: 1 });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(telemetry.nativeScopedCallsA, 1, "Takeover round MUST NOT dispatch A (stays 1 from quiet round)");
      assert.equal(telemetry.nativeScopedCallsB, 2, "Takeover round MUST dispatch B once (1->2); takeover=" + doc.getElementById("takeover-result").textContent + " status=" + doc.getElementById("status").textContent);
      assert.ok(doc.getElementById("takeover-result").textContent.includes("通过："), "takeover-result=" + doc.getElementById("takeover-result").textContent);
      assert.ok(doc.getElementById("takeover-tech-detail").textContent.includes("通过（PASS）"), "takeover-tech-detail=" + doc.getElementById("takeover-tech-detail").textContent);
      assert.equal(doc.getElementById("takeover-tech-details").open, false, "takeover technical details must stay collapsed by default");
      assert.ok(doc.getElementById("quiet-result").textContent.includes("通过："), "takeover round must preserve independent quiet-result");

      // Cmd+Q hide immediately cleans up window & targets & unbinds, and remains reopenable!
      const hideEv = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit("before-quit", hideEv);
      assert.equal(hideEv.defaultPrevented, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(ctrlWin.isDestroyed(), true, "Cmd+Q hide must close dual control window");
      assert.equal(realControllerRef.getScopedDirectUiSnapshotInternal().active_bindings_count, 0, "Cmd+Q hide must unbind both dual sessions");

      // Reopen after Cmd+Q hide works cleanly
      realControllerRef.setEnabled(true);
      dualItem.click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(controlWinInstances.length, 2, "must be reopenable after Cmd+Q hide");
      assert.equal(controlWinInstances[1].isVisible(), true);

      // Real quit via Tray Quit -> bounded cleanup BEFORE computerUse.destroy()!
      const trayTpl = telemetry.trayTemplates[telemetry.trayTemplates.length - 1] || [];
      const quitItem = trayTpl.find((x) => x && x.label === "Quit");
      quitItem.click();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(controlWinInstances[1].isDestroyed(), true);
      assert.ok(telemetry.eventsOrder.includes("computerUse.destroy"));
    } else if (mode === "e2e_dual_default_takeover_timeout") {
      // Audit 39: Verify menu defaults (1500ms ready wait / 3000ms total budget == MAX_DIRECT_UI_TIMEOUT_MS)
      // penetrate untruncated into real controller & dynamic UI prompt, and timeout with NO human input yields ZERO dispatch!
      assert.ok(dualItem);
      dualItem.click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(controlWinInstances.length, 1);
      const ctrlWin = controlWinInstances[0];
      dispatchTrustedClick(ctrlWin, "btn-launch");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(realControllerRef.getScopedDirectUiSnapshotInternal().active_bindings_count, 2);

      const doc = ctrlWin._dom.window.document;
      const input = doc.getElementById("probe-input");
      input.focus();
      input.setSelectionRange(0, 5);
      const t0 = Date.now();
      dispatchTrustedClick(ctrlWin, "btn-start-takeover");

      let sawPrompt = "";
      let sawTechPrompt = "";
      for (let i = 0; i < 40; i += 1) {
        const cur = doc.getElementById("status").textContent;
        if (cur.includes("现在点左边 A 窗口的空白处一次，别点方框")) {
          sawPrompt = cur;
          sawTechPrompt = doc.getElementById("tech-detail").textContent;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(sawPrompt.includes("约 1.5 秒"), "human prompt mismatch: " + sawPrompt);
      assert.ok(sawTechPrompt.includes("1500ms 内，总预算 3000ms"), "folded tech prompt mismatch: " + sawTechPrompt);
      assert.deepEqual(seenScopedTimeoutMs, [3000, 3000], "menu default takeoverTimeoutMs=3000 must penetrate untruncated");

      // Wait for real 1500ms default ready window to time out with NO human input
      for (let i = 0; i < 60; i += 1) {
        if (doc.getElementById("takeover-result").textContent !== "尚未执行") break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 1400 && elapsed < 2500, "default 1500ms wait must neither truncate early nor exceed bounded budget, took " + elapsed + "ms");
      assert.equal(telemetry.nativeScopedCallsA, 0, "default takeover timeout MUST yield ZERO native dispatch on A");
      assert.equal(telemetry.nativeScopedCallsB, 0, "default takeover timeout MUST yield ZERO native dispatch on B");
      assert.ok(doc.getElementById("takeover-result").textContent.includes("未通过"), "takeover-result=" + doc.getElementById("takeover-result").textContent);
    }

    assert.equal(telemetry.unhandledRejections.length, 0, "unhandledRejections=" + JSON.stringify(telemetry.unhandledRejections));
    process.exit(0);
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  }
})();
`;
    const r = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(r.status, 0, `Real main.js dual mode '${mode}' failed (status=${r.status}):\n${r.stderr}\n${r.stdout}`);
  }

  for (const mode of [
    "packaged",
    "non_darwin",
    "missing_dev_flag",
    "tray_startup",
    "plain_electron",
    "missing_dual_adapter",
    "e2e_dual_open_fail",
    "e2e_dual_flow",
    "e2e_dual_default_takeover_timeout",
  ]) {
    runRealMainDualProbe(mode);
  }
});

test("Dual control bench UX & safety regressions: first-screen plain Chinese, folded details, safe pre-start auto-select, unfocused fail-closed, stop priority & late-prompt suppression", async () => {
  const { JSDOM } = require("jsdom");
  const {
    DUAL_CONTROL_PAGE_HTML_PATH,
    DUAL_CONTROL_WINDOW_PRELOAD_PATH,
    HOST_BIND_CHANNEL,
  } = require(path.join(root, "tests/checkbox-acceptance/electronControlWindowFactory"));
  const {
    createMacosDualYarnDevAcceptanceMenuController,
  } = require(path.join(root, "tests/checkbox-acceptance/dualYarnDevMenuAdapter"));

  const html = fs.readFileSync(DUAL_CONTROL_PAGE_HTML_PATH, "utf8");
  const preloadSrc = fs.readFileSync(DUAL_CONTROL_WINDOW_PRELOAD_PATH, "utf8");

  // 1. Static & first-screen plain-Chinese checks (zero PID / English / jargon outside folded <details>)
  const dom = new JSDOM(html, { url: "file:///dualControlPage.html" });
  const doc = dom.window.document;
  if (doc.readyState === "loading") {
    await new Promise((resolve) => doc.addEventListener("DOMContentLoaded", resolve, { once: true }));
  }
  let winFocused = true;
  doc.hasFocus = () => winFocused;

  const sentIpc = [];
  const ipcListeners = new Map();
  const fakeIpcRenderer = {
    on: (ch, fn) => {
      if (!ipcListeners.has(ch)) ipcListeners.set(ch, []);
      ipcListeners.get(ch).push(fn);
    },
    send: (ch, ...args) => {
      sentIpc.push({ ch, args });
    },
  };
  const emitFromMain = (ch, payload) => {
    for (const fn of (ipcListeners.get(ch) || [])) fn({}, payload);
  };

  // Capture real preload click handlers so we can test both trusted and untrusted clicks
  const clickListeners = new Map();
  for (const id of ["btn-launch", "btn-start-quiet", "btn-start-takeover", "btn-stop"]) {
    const el = doc.getElementById(id);
    const origAdd = el.addEventListener.bind(el);
    el.addEventListener = (type, fn, opts) => {
      if (type === "click") {
        if (!clickListeners.has(id)) clickListeners.set(id, []);
        clickListeners.get(id).push(fn);
      }
      return origAdd(type, fn, opts);
    };
  }

  const preloadFn = new Function("require", "window", "document", preloadSrc);
  preloadFn(
    (req) => {
      if (req === "electron") return { ipcRenderer: fakeIpcRenderer };
      throw new Error("unexpected require: " + req);
    },
    dom.window,
    doc,
  );

  const token = "a1b2c3d4e5f6g7h8i9j0";
  emitFromMain(HOST_BIND_CHANNEL, { bindToken: token });
  assert.equal(sentIpc.some((m) => m.ch === `flops-cu-acc:host:bind-ack:${token}` && m.args[0]?.ok === true), true);

  // Check first-screen visible elements contain ZERO jargon/PID/English/ms
  const visibleTexts = [
    doc.querySelector("h1").textContent,
    doc.getElementById("next-step").textContent,
    doc.getElementById("status").textContent,
    doc.getElementById("btn-launch").textContent,
    doc.getElementById("btn-start-quiet").textContent,
    doc.getElementById("btn-start-takeover").textContent,
    doc.getElementById("btn-stop").textContent,
    doc.querySelector(".stop-note").textContent,
    doc.getElementById("quiet-result").textContent,
    doc.getElementById("takeover-result").textContent,
  ].join("\n");
  assert.doesNotMatch(visibleTexts, /\b(PID|wid|PASS|FAIL|ms|AXPress|errorCode|dual_checkbox_)\b/i, "first screen leaked jargon: " + visibleTexts);
  assert.equal(doc.getElementById("tech-details").open, false, "tech details must be collapsed by default");
  assert.equal(doc.getElementById("quiet-tech-details").open, false);
  assert.equal(doc.getElementById("takeover-tech-details").open, false);
  assert.ok(doc.querySelector(".stop-note").textContent.includes("不关桌面控制总开关"), "stop note must distinguish test stop from global switch");
  assert.ok(doc.getElementById("btn-launch").classList.contains("recommended"));
  assert.equal(doc.getElementById("btn-start-quiet").disabled, false, "user can still trigger standalone round");
  assert.equal(doc.getElementById("btn-start-takeover").disabled, false, "user can still trigger standalone round");

  const input = doc.getElementById("probe-input");

  // 2. Untrusted click MUST NOT auto-focus/select or send IPC
  input.blur();
  input.setSelectionRange(0, 0);
  const untrustedEv = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  doc.getElementById("btn-start-quiet").dispatchEvent(untrustedEv);
  assert.notEqual(doc.activeElement, input, "untrusted click must NOT focus probe-input");
  assert.equal(sentIpc.filter((m) => m.ch.includes(":action:")).length, 0);

  // 3. Unfocused window (document.hasFocus() === false): trusted click MUST NOT fake focus or selection!
  winFocused = false;
  input.blur();
  input.setSelectionRange(0, 0);
  for (const fn of clickListeners.get("btn-start-quiet")) {
    fn({ isTrusted: true, preventDefault() {} });
  }
  assert.notEqual(doc.activeElement, input, "when document is unfocused, preload MUST NOT fake focus on probe-input");
  assert.equal(input.selectionEnd, 0, "when document is unfocused, preload MUST NOT fake selection");
  assert.equal(sentIpc.filter((m) => m.ch === `flops-cu-acc:action:start_quiet_round:${token}`).length, 1);

  // Probe read while unfocused also MUST NOT touch focus/selection
  emitFromMain(`flops-cu-acc:probe:req:${token}`, { reqId: "p-unfocused", op: "readState" });
  const probeReply = sentIpc.find((m) => m.ch === `flops-cu-acc:probe:reply:${token}` && m.args[0]?.reqId === "p-unfocused");
  assert.ok(probeReply);
  assert.equal(probeReply.args[0].snapshot.windowHasFocus, false);
  assert.equal(probeReply.args[0].snapshot.inputFocused, false);

  // Simulate main returning plain-Chinese failure -> unlocks buttons
  emitFromMain(`flops-cu-acc:status:${token}`, {
    text: "__DUAL_UI_V2__:" + JSON.stringify({
      phase: "error",
      tone: "warn",
      running: false,
      recommended: "launch",
      nextStep: "请先点「打开 A、B 窗口」，等两个测试窗出现后再开始测试。",
      status: "A、B 测试窗口尚未打开或已关闭。",
      detail: "errorCode=targets_not_launched",
    }),
  });
  assert.equal(doc.getElementById("btn-start-quiet").disabled, false);
  assert.equal(doc.getElementById("btn-start-takeover").disabled, false);

  // 4. Focused window: trusted start auto-selects preset text; rapid 2nd click mid-run does NOT alter selection or send duplicate IPC
  winFocused = true;
  input.blur();
  input.setSelectionRange(0, 0);
  const actionsBefore = sentIpc.filter((m) => m.ch.includes(":action:")).length;
  for (const fn of clickListeners.get("btn-start-takeover")) {
    fn({ isTrusted: true, preventDefault() {} });
  }
  assert.equal(doc.activeElement, input, "focused trusted start must auto-focus probe-input");
  assert.equal(input.selectionStart, 0);
  assert.equal(input.selectionEnd, input.value.length);
  assert.equal(sentIpc.filter((m) => m.ch.includes(":action:")).length, actionsBefore + 1);
  assert.equal(doc.getElementById("btn-start-takeover").disabled, true, "start button disabled while run is in flight");
  assert.equal(doc.getElementById("btn-stop").disabled, false, "stop button MUST stay enabled during run");

  // Rapid duplicate trusted click while in flight -> ignored, selection untouched!
  input.setSelectionRange(1, 4);
  for (const fn of clickListeners.get("btn-start-takeover")) {
    fn({ isTrusted: true, preventDefault() {} });
  }
  assert.equal(input.selectionStart, 1, "concurrent/double click must NOT touch in-flight selection");
  assert.equal(input.selectionEnd, 4, "concurrent/double click must NOT touch in-flight selection");
  assert.equal(sentIpc.filter((m) => m.ch.includes(":action:")).length, actionsBefore + 1, "duplicate action must NOT be sent");

  // 5. Stop priority & late takeover prompt suppression:
  //    (a) Preparing phase MUST NOT show click-A prompt
  emitFromMain(`flops-cu-acc:status:${token}`, {
    text: "__DUAL_UI_V2__:" + JSON.stringify({
      phase: "preparing_takeover",
      tone: "wait",
      running: true,
      recommended: null,
      nextStep: "正在准备，请先别点，等这里出现“现在点左边 A 窗口”提示…",
      status: "正在准备接手测试，请先等待提示…",
      detail: "preparing",
    }),
  });
  assert.equal(doc.getElementById("status").textContent.includes("现在点左边 A 窗口的空白处一次"), false);

  //    (b) Click Stop -> immediately clears active state & sends stop IPC
  for (const fn of clickListeners.get("btn-stop")) {
    fn({ isTrusted: true, preventDefault() {} });
  }
  assert.equal(sentIpc.filter((m) => m.ch === `flops-cu-acc:action:stop:${token}`).length, 1);
  assert.ok(doc.getElementById("status").textContent.includes("正在停止"));

  //    (c) Late onProtectedWindowEntered message arrives AFTER Stop click -> MUST BE DROPPED (never urge clicking A!)
  emitFromMain(`flops-cu-acc:status:${token}`, {
    text: "__DUAL_UI_V2__:" + JSON.stringify({
      phase: "takeover_act_now",
      tone: "action",
      running: true,
      recommended: null,
      nextStep: "现在点左边 A 窗口的空白处一次，别点方框（约 1.5 秒）",
      status: "现在点左边 A 窗口的空白处一次，别点方框（约 1.5 秒）",
      detail: "late_protected_window",
    }),
  });
  assert.equal(doc.getElementById("status").textContent.includes("现在点左边 A 窗口"), false, "late click prompt after stop MUST be dropped");
  assert.equal(doc.getElementById("next-step").textContent.includes("现在点左边 A 窗口"), false, "late nextStep prompt after stop MUST be dropped");

  //    (d) Main sends confirmed stopped -> unlocks buttons & recommends launch
  emitFromMain(`flops-cu-acc:status:${token}`, {
    text: "__DUAL_UI_V2__:" + JSON.stringify({
      phase: "stopped",
      tone: "info",
      running: false,
      recommended: "launch",
      launchLabel: "打开 A、B 窗口",
      nextStep: "已停止本次测试（桌面控制总开关未关闭）。点「打开 A、B 窗口」可重新开始。",
      status: "已停止，A、B 测试窗口已关闭（桌面控制总开关未关闭）。",
      detail: "stopped",
    }),
  });
  assert.equal(doc.getElementById("btn-launch").disabled, false);
  assert.ok(doc.getElementById("btn-launch").classList.contains("recommended"));
  assert.ok(doc.getElementById("status").textContent.includes("桌面控制总开关未关闭"));

  // Sanity: adapter factory still enforces strict option allowlist
  assert.throws(() => createMacosDualYarnDevAcceptanceMenuController({ unknownOpt: true }), (e) => e.errorCode === "forbidden_menu_adapter_override");
});

test("Quiet-round failure diagnostics & privacy allowlist: never misreport A/B operated on single_action_count_mismatch, separate single/both/unverified/overlap-only, and strip sensitive sentinels", () => {
  const {
    formatQuietRoundVerdictPayload,
  } = require(path.join(root, "tests/checkbox-acceptance/dualYarnDevMenuAdapter"));

  const parsePayload = (raw) => {
    assert.ok(typeof raw === "string" && raw.startsWith("__DUAL_RES_V2__:"));
    return JSON.parse(raw.slice("__DUAL_RES_V2__:".length));
  };

  // 1. Both sides failed with action_count_delta=0 + single_action_count_mismatch (real PID 99430 symptom!)
  {
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "dual_quiet_round_failed",
      checks: {
        target_a_six_gates: {
          checkbox_state: { status: "failed", before_checked: false, after_checked: false, action_count_delta: 0, controller_ok: false, controller_error_code: "window_not_found" },
          keyboard_focus: { status: "passed" },
        },
        target_b_six_gates: {
          checkbox_state: { status: "failed", before_checked: false, after_checked: false, action_count_delta: 0, controller_ok: false, controller_error_code: "target_ambiguous" },
          keyboard_focus: { status: "passed" },
        },
        target_action_interval_overlap: { status: "unverified", reason: "single_action_count_mismatch" },
      },
    }, 1500));
    assert.equal(out.summary.includes("均已操作"), false, "MUST NOT falsely report both operated: " + out.summary);
    assert.ok(out.summary.includes("A、B 两侧均未完成勾选"), out.summary);
    assert.ok(out.detail.includes("A侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=window_not_found"), out.detail);
    assert.ok(out.detail.includes("B侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=target_ambiguous"), out.detail);
    assert.ok(out.detail.includes("重叠判据：unverified (single_action_count_mismatch)"), out.detail);
  }

  // 2. Single side failed (A failed delta=0, B passed delta=1)
  {
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "dual_quiet_round_failed",
      checks: {
        target_a_six_gates: {
          checkbox_state: { status: "failed", before_checked: false, after_checked: false, action_count_delta: 0, controller_ok: false, controller_error_code: "control_busy" },
        },
        target_b_six_gates: {
          checkbox_state: { status: "passed", before_checked: false, after_checked: true, action_count_delta: 1 },
        },
        target_action_interval_overlap: { status: "unverified", reason: "single_action_count_mismatch" },
      },
    }, 1500));
    assert.equal(out.summary.includes("均已操作"), false);
    assert.ok(out.summary.includes("A 侧未完成勾选") && out.summary.includes("B 侧已完成单次勾选"), out.summary);
    assert.ok(out.detail.includes("A侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=control_busy"), out.detail);
    assert.ok(out.detail.includes("B侧：状态=passed，计数增量=1，回读=已勾，控制器ok=true，错误码=无"), out.detail);
  }

  // 3. Missing / unverified readback evidence -> MUST report unknown/unverified, NEVER claim failed or operated!
  {
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "dual_quiet_round_unverified",
      checks: {
        target_a_six_gates: {
          checkbox_state: { status: "unverified", reason: "target_post_read_failed" },
        },
        target_b_six_gates: {},
        target_action_interval_overlap: { status: "unverified", reason: "target_state_unavailable" },
      },
    }, 1500));
    assert.equal(out.summary.includes("均已操作"), false);
    assert.ok(out.summary.includes("状态未知（缺少回读证据"), out.summary);
    assert.ok(out.detail.includes("A侧：状态=unverified，计数增量=未知，回读=未知，控制器ok=未知，错误码=target_post_read_failed"), out.detail);
    assert.ok(out.detail.includes("B侧：状态=未知，计数增量=未知，回读=未知，控制器ok=未知，错误码=未知"), out.detail);
  }

  // 4. Genuine overlap-only failure (BOTH A & B passed delta=1, intervals did not overlap)
  {
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "target_action_intervals_non_overlapping",
      checks: {
        target_a_six_gates: {
          checkbox_state: { status: "passed", before_checked: false, after_checked: true, action_count_delta: 1 },
          keyboard_focus: { status: "passed" },
        },
        target_b_six_gates: {
          checkbox_state: { status: "passed", before_checked: false, after_checked: true, action_count_delta: 1 },
          keyboard_focus: { status: "passed" },
        },
        target_action_interval_overlap: { status: "unverified", reason: "target_action_intervals_non_overlapping" },
      },
    }, 1500));
    assert.ok(out.summary.includes("A、B 均已完成单次勾选") && out.summary.includes("重叠执行"), out.summary);
    assert.ok(out.detail.includes("重叠判据：unverified (target_action_intervals_non_overlapping)"), out.detail);
  }

  // 5. Privacy sentinel test: arbitrary custom strings, objects, stack traces, foreground app titles & coordinates MUST NEVER leak!
  {
    const sentinels = [
      "SENTINEL_1PASSWORD_VAULT_TITLE",
      "SENTINEL_CUSTOM_ERR_XYZ",
      "SENTINEL_STACK_TRACE_LINE",
      "SENTINEL_COORD_987_654",
      "SENTINEL_APP_SAFARI",
    ];
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "SENTINEL_CUSTOM_ERR_XYZ",
      error: "Error: SENTINEL_STACK_TRACE_LINE at /Users/steven/secret (987,654)",
      foreground: { app: "SENTINEL_APP_SAFARI", title: "SENTINEL_1PASSWORD_VAULT_TITLE" },
      checks: {
        target_a_six_gates: {
          checkbox_state: {
            status: "SENTINEL_CUSTOM_STATUS",
            action_count_delta: "SENTINEL_COORD_987_654",
            after_checked: { leak: "SENTINEL_1PASSWORD_VAULT_TITLE" },
            controller_ok: "SENTINEL_APP_SAFARI",
            controller_error_code: "Error: SENTINEL_STACK_TRACE_LINE\n at foo",
          },
        },
        target_b_six_gates: {
          checkbox_state: {
            status: "failed",
            action_count_delta: -5,
            after_checked: false,
            controller_ok: false,
            controller_error_code: "custom_unlisted_sentinel_token",
          },
        },
        target_action_interval_overlap: {
          status: "unverified",
          reason: "SENTINEL_1PASSWORD_VAULT_TITLE",
        },
      },
    }, 1500));
    const combined = `${out.summary}\n${out.detail}`;
    for (const s of [...sentinels, "custom_unlisted_sentinel_token", "/Users/steven"]) {
      assert.equal(combined.includes(s), false, `privacy sentinel leaked: ${s} in:\n${combined}`);
    }
    assert.ok(out.detail.includes("未通过（未知）"), out.detail);
    assert.ok(out.detail.includes("A侧：状态=未知，计数增量=未知，回读=未知，控制器ok=未知，错误码=未知"), out.detail);
    assert.ok(out.detail.includes("B侧：状态=failed，计数增量=未知，回读=未勾，控制器ok=false，错误码=未知"), out.detail);
    assert.ok(out.detail.includes("重叠判据：unverified (未知)"), out.detail);
  }

  // 6. Newly added allowlisted diagnostic codes pass cleanly while unlisted custom tokens remain redacted to "未知"
  for (const [codeA, codeB] of [
    ["dispatch_error_effect_observed", "checkbox_state_mismatch"],
    ["target_mismatch", "hud_cross_display_conflict"],
  ]) {
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "dual_quiet_round_failed",
      checks: {
        target_a_six_gates: {
          checkbox_state: { status: "failed", before_checked: false, after_checked: false, action_count_delta: 0, controller_ok: false, controller_error_code: codeA },
        },
        target_b_six_gates: {
          checkbox_state: { status: "failed", before_checked: false, after_checked: false, action_count_delta: 0, controller_ok: false, controller_error_code: codeB },
        },
        target_action_interval_overlap: { status: "unverified", reason: "single_action_count_mismatch" },
      },
    }, 1500));
    assert.equal(out.summary.includes("均已操作"), false);
    assert.ok(out.detail.includes(`A侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=${codeA}`), out.detail);
    assert.ok(out.detail.includes(`B侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=${codeB}`), out.detail);
  }
});

test("foreground_window_unavailable verifiable stage & AXError diagnostics: separates JS pre-HUD / JS pre-dispatch / native worker origins, preserves fail-closed gates, strips sensitive sentinels, and avoids B-side UI clipping", async () => {
  const { formatQuietRoundVerdictPayload } = require("./checkbox-acceptance/dualYarnDevMenuAdapter");
  const DUAL_RES_PREFIX = "__DUAL_RES_V2__:";
  const parsePayload = (raw) => JSON.parse(raw.slice(DUAL_RES_PREFIX.length));

  // 1. Native source invariants: gAxSysWideMutex serialization + exact AXError capture + zero stale/CGWindowList fallback
  const macSrc = fs.readFileSync(path.join(root, "native/computer-use/macos.mm"), "utf8");
  assert.ok(
    macSrc.includes("std::mutex gAxSysWideMutex;") &&
    macSrc.includes("std::lock_guard<std::mutex> sysLk(gAxSysWideMutex);") &&
    macSrc.includes("appErr = AXUIElementCopyAttributeValue(sysWide.ref, kAXFocusedApplicationAttribute, &rawApp);") &&
    macSrc.includes("info.diagCode = AxErrorToString(appErr);") &&
    macSrc.includes('info.diagCode = "ax_syswide_null";') &&
    macSrc.includes('info.diagCode = "ax_focused_app_bad_type";') &&
    macSrc.includes('info.diagCode = "ax_focused_app_pid_invalid";') &&
    macSrc.includes('fgErr.cbDiagnosticStage = "native_worker_focused_app";') &&
    macSrc.includes('fgErr.cbDiagnosticStage = "native_exclusive_focused_app";') &&
    macSrc.includes('out.diagStage = "native_signal_fg";') &&
    macSrc.includes('SetPropString(env, obj, "diagnosticStage", r.cbDiagnosticStage);') &&
    macSrc.includes('SetPropString(env, obj, "diagnosticAxError", r.cbDiagnosticAxError);'),
    "macos.mm must serialize sysWide global timeout/query under gAxSysWideMutex and report exact allowlisted stage + AXError without relaxing focus gates",
  );
  const queryFocusedBody = macSrc.slice(
    macSrc.indexOf("ThreadSafeFocusedWindowInfo QueryFocusedWindowThreadSafe("),
    macSrc.indexOf("FocusedWindowIdResult QueryFocusedWindowIdsThreadSafe("),
  );
  assert.equal(
    /NSWorkspace|frontmostApplication|dispatch_sync/.test(queryFocusedBody),
    false,
    "QueryFocusedWindowThreadSafe must NEVER call main-thread AppKit/NSWorkspace or dispatch_sync",
  );

  // 2. HTML viewport clipping guard so both A and B diagnostic lines stay accessible inside 520x540 window
  const htmlSrc = fs.readFileSync(path.join(root, "tests/checkbox-acceptance/dualControlPage.html"), "utf8");
  assert.match(htmlSrc, /body\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(htmlSrc, /\.tech-body\s*\{[^}]*max-height:\s*\d+px;[^}]*overflow-y:\s*auto/s);

  // 3. Real createComputerUseController stage attribution across all 3 real failure origins
  const CONTROL_PID = 75019;
  const runScopedOriginCase = async ({ fgSequence, nativeScopedResult }) => {
    let fgCalls = 0;
    let nativeCalls = 0;
    let monitorGen = 1;
    class MinimalHudWin extends EventEmitter {
      constructor() {
        super();
        this._destroyed = false;
        this._visible = false;
        this.webContents = new EventEmitter();
        this.webContents.isDestroyed = () => this._destroyed;
        this.webContents.send = () => {};
      }
      isDestroyed() { return this._destroyed; }
      isVisible() { return this._visible; }
      setBounds() {}
      setAlwaysOnTop() {}
      setIgnoreMouseEvents() {}
      setVisibleOnAllWorkspaces() {}
      loadFile() {
        setImmediate(() => {
          if (!this._destroyed) this.webContents.emit("did-finish-load");
        });
      }
      showInactive() { this._visible = true; this.emit("show"); }
      show() { this.showInactive(); }
      hide() { this._visible = false; }
      destroy() { this._destroyed = true; this._visible = false; this.emit("closed"); }
    }
    const fakeScreen = {
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 874 }, scaleFactor: 2 }),
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 874 }, scaleFactor: 2 }],
      getCursorScreenPoint: () => ({ x: 960, y: 300 }),
    };
    const backend = {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy: true,
        faultListenerLost: false,
        sessionLocked: false,
        secureInputActive: false,
        controlEpoch: 3732,
        cooldownRemainingMs: 0,
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => {
        const idx = Math.min(fgCalls, fgSequence.length - 1);
        fgCalls += 1;
        return fgSequence[idx];
      },
      supportsConcurrentDirectUi: () => true,
      setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen, latestSeq: 0 }),
      drainTakeoverSignals: async () => ({
        ok: true,
        monitorGen,
        nextSeq: 0,
        latestSeq: 0,
        overflowed: false,
        monitorGenMismatch: false,
        signals: [],
      }),
      readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000000000000000" }),
      setScopedCheckboxState: async () => {
        nativeCalls += 1;
        return nativeScopedResult;
      },
      cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
      destroy: () => {},
    };
    const ctrl = createComputerUseController({
      platform: "darwin",
      BrowserWindow: MinimalHudWin,
      screen: fakeScreen,
      settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
      backendOverride: backend,
      experimentalDirectUiEnabled: true,
      multiSessionDirectUiEnabled: true,
    });
    try {
      const owner = { account_id: "acct-fg", conversation_id: "conv-a" };
      const target = {
        pid: 88101,
        window_title: "FlopsDualCheckboxTarget-A",
        window_identifier: "flops.dual.target.win.A",
        window_number: 15001,
        allowed_element_identifiers: ["flops.dual.target.cb.A"],
        allowed_element_titles: ["DualCheckboxA"],
      };
      const bind = ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target });
      assert.equal(bind.ok, true);
      const res = await ctrl.executeScopedDirectUiCheckbox({
        target: { ...target, element_identifier: "flops.dual.target.cb.A", element_title: "DualCheckboxA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bind.session_frame_generation,
      }, { sessionOwner: owner, bindingId: bind.binding_id, taskId: "fg-diag-1" });
      return { res, fgCalls, nativeCalls };
    } finally {
      ctrl.destroy();
    }
  };

  // (a) JS Step 2 (pre-HUD) returns null -> diagnostic_stage === "js_pre_hud_fg", ZERO native dispatch
  const casePreHud = await runScopedOriginCase({
    fgSequence: [null],
    nativeScopedResult: { ok: true, dispatched: true, actualChecked: true },
  });
  assert.equal(casePreHud.res.ok, false);
  assert.equal(casePreHud.res.dispatched, false);
  assert.equal(casePreHud.res.errorCode, "foreground_window_unavailable");
  assert.equal(casePreHud.res.diagnostic_stage, "js_pre_hud_fg");
  assert.equal(casePreHud.nativeCalls, 0);

  // (b) JS Step 2 passes (PID 75019), Step 4 (preDispatchDrain) returns null -> diagnostic_stage === "js_pre_dispatch_drain_fg"
  const caseDrainFg = await runScopedOriginCase({
    fgSequence: [{ pid: CONTROL_PID, window_id: 14404 }, null],
    nativeScopedResult: { ok: true, dispatched: true, actualChecked: true },
  });
  assert.equal(caseDrainFg.res.ok, false);
  assert.equal(caseDrainFg.res.dispatched, false);
  assert.equal(caseDrainFg.res.errorCode, "foreground_window_unavailable");
  assert.equal(caseDrainFg.res.diagnostic_stage, "js_pre_dispatch_drain_fg");
  assert.equal(caseDrainFg.nativeCalls, 0);

  // (c) JS Steps 2 & 4 pass (PID 75019), native worker AX fails -> preserves exact stage + AXError end-to-end
  const caseNativeAx = await runScopedOriginCase({
    fgSequence: [{ pid: CONTROL_PID, window_id: 14404 }],
    nativeScopedResult: {
      ok: false,
      dispatched: false,
      changed: false,
      errorCode: "foreground_window_unavailable",
      error: "Unable to re-verify focused application/window via thread-safe AX immediately before dispatch.",
      diagnosticStage: "native_worker_focused_app",
      diagnosticAxError: "kAXErrorCannotComplete",
      outcomeState: "rejected_before_dispatch",
      sideEffectPossible: false,
      retrySafe: true,
    },
  });
  assert.equal(caseNativeAx.res.ok, false);
  assert.equal(caseNativeAx.res.dispatched, false);
  assert.equal(caseNativeAx.res.errorCode, "foreground_window_unavailable");
  assert.equal(caseNativeAx.res.diagnostic_stage, "native_worker_focused_app");
  assert.equal(caseNativeAx.res.diagnostic_ax_error, "kAXErrorCannotComplete");
  assert.equal(caseNativeAx.nativeCalls, 1);

  // (d) Verdict formatting renders BOTH A and B stage + AXError cleanly AND strips unlisted/sensitive tokens!
  const formattedBoth = parsePayload(formatQuietRoundVerdictPayload({
    ok: false,
    verified: false,
    errorCode: "dual_quiet_round_failed",
    checks: {
      target_a_six_gates: {
        checkbox_state: {
          status: "failed",
          before_checked: false,
          after_checked: false,
          action_count_delta: 0,
          controller_ok: false,
          controller_error_code: "foreground_window_unavailable",
          diagnostic_stage: "native_worker_focused_app",
          diagnostic_ax_error: "kAXErrorCannotComplete",
        },
      },
      target_b_six_gates: {
        checkbox_state: {
          status: "failed",
          before_checked: false,
          after_checked: false,
          action_count_delta: 0,
          controller_ok: false,
          controller_error_code: "foreground_window_unavailable",
          diagnostic_stage: "native_worker_focused_app",
          diagnostic_ax_error: "kAXErrorNoValue",
        },
      },
      target_action_interval_overlap: { status: "unverified", reason: "single_action_count_mismatch" },
    },
  }, 1500));
  assert.ok(formattedBoth.detail.includes("A侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=foreground_window_unavailable，阶段=native_worker_focused_app，AX=kAXErrorCannotComplete"), formattedBoth.detail);
  assert.ok(formattedBoth.detail.includes("B侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=foreground_window_unavailable，阶段=native_worker_focused_app，AX=kAXErrorNoValue"), formattedBoth.detail);

  const formattedSanitized = parsePayload(formatQuietRoundVerdictPayload({
    ok: false,
    verified: false,
    errorCode: "dual_quiet_round_failed",
    checks: {
      target_a_six_gates: {
        checkbox_state: {
          status: "failed",
          before_checked: false,
          after_checked: false,
          action_count_delta: 0,
          controller_ok: false,
          controller_error_code: "foreground_window_unavailable",
          diagnostic_stage: "SECRET_APP_WINDOW_TITLE",
          diagnostic_ax_error: "/Users/steven/private_key",
        },
      },
      target_b_six_gates: {
        checkbox_state: {
          status: "failed",
          before_checked: false,
          after_checked: false,
          action_count_delta: 0,
          controller_ok: false,
          controller_error_code: "foreground_window_unavailable",
          diagnostic_stage: "js_pre_dispatch_drain_fg",
          diagnostic_ax_error: "kAXError(-25204)",
        },
      },
    },
  }, 1500));
  assert.equal(formattedSanitized.detail.includes("SECRET_APP_WINDOW_TITLE"), false);
  assert.equal(formattedSanitized.detail.includes("/Users/steven/private_key"), false);
  assert.ok(formattedSanitized.detail.includes("B侧：状态=failed，计数增量=0，回读=未勾，控制器ok=false，错误码=foreground_window_unavailable，阶段=js_pre_dispatch_drain_fg，AX=kAXError(-25204)"), formattedSanitized.detail);
});

test("Real loopback Computer Use HTTP bridge stays responsive across repeated dual View clicks and darwin failure notices (never blocks on parentless NSAlert)", async () => {
  const http = require("node:http");
  const { createComputerUseController } = require("../main/computerUse");
  const { createMacosYarnDevMainProcessHost } = require("./checkbox-acceptance/yarnDevMenuAdapter");
  const { createElectronControlWindowFactory } = require("./checkbox-acceptance/electronControlWindowFactory");

  const primaryDisp = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 835 }, scaleFactor: 2 };
  const fakeScreen = Object.assign(new EventEmitter(), {
    getCursorScreenPoint: () => ({ x: 300, y: 300 }),
    getPrimaryDisplay: () => primaryDisp,
    getAllDisplays: () => [primaryDisp],
  });
  const fakeMainWindow = {
    _destroyed: false,
    _visible: true,
    _minimized: false,
    isDestroyed() { return this._destroyed; },
    isVisible() { return this._visible; },
    isMinimized() { return this._minimized; },
    webContents: { isDestroyed: () => false, send: () => {} },
  };
  let enabled = true;
  const fakeStatus = () => ({
      nativeAvailable: true,
      nativeAbiVersion: 2,
      abiMismatch: false,
      accessibility: { granted: true, status: "granted" },
      screenRecording: { granted: true, status: "granted" },
      listenAccessGranted: true,
      monitorRunning: true,
      listenerHealthy: true,
      faultListenerLost: false,
      secureInputActive: false,
      sessionLocked: false,
      controlEpoch: 1,
      cooldownRemainingMs: 0,
      lastPreemptAtMs: 0,
      lastPreemptKind: "none",
      foregroundWindow: { pid: process.pid, windowId: 100 },
    });
  const fakeBackend = {
    getStatus: fakeStatus,
    readPermissionsReadOnly: fakeStatus,
    getForegroundWindow: async () => ({ pid: process.pid, windowId: 100 }),
    startMonitor: async () => ({ ok: true, listenerHealthy: true }),
    stopMonitor: async () => ({ ok: true }),
    cancelActive: () => ({ ok: true, cancelSignaled: true }),
    emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
    supportsConcurrentDirectUi: () => true,
    readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000000" }),
    setScopedCheckboxState: async () => ({ ok: true, dispatched: true, actualChecked: true }),
    cancelScopedDirectUi: () => ({ ok: true }),
    drainTakeoverSignals: () => ({ ok: true, signals: [], overflowed: false }),
    destroy: () => {},
  };

  const controller = createComputerUseController({
    platform: "darwin",
    app: { isPackaged: false },
    BrowserWindow: class DummyOverlayBW {
      constructor() { this._destroyed = false; this.webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: () => {} }); }
      isDestroyed() { return this._destroyed; }
      isVisible() { return false; }
      hide() {}
      destroy() { this._destroyed = true; }
    },
    screen: fakeScreen,
    powerMonitor: new EventEmitter(),
    desktopCapturer: { getSources: async () => [] },
    systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => "granted" },
    nativeTheme: new EventEmitter(),
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (patch) => { if (patch && typeof patch.computerUseEnabled === "boolean") enabled = patch.computerUseEnabled; },
    },
    getMainWindow: () => fakeMainWindow,
    appRoot: path.resolve(__dirname, ".."),
    experimentalDirectUiEnabled: true,
    multiSessionDirectUiEnabled: true,
    backendOverride: fakeBackend,
  });

  const bridge = await controller.startBridgeServer();
  assert.ok(bridge && bridge.url && bridge.token, "real loopback HTTP bridge must start");

  const httpReq = (method, reqPath, bodyObj = null) => new Promise((resolve, reject) => {
    const u = new URL(reqPath, bridge.url);
    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : "";
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method,
      timeout: 1500,
      headers: bodyObj
        ? {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(bodyStr),
            "X-Flops-Computer-Use-Token": bridge.token,
          }
        : {},
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(raw || "{}") }); }
        catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => { req.destroy(new Error("bridge_http_timeout")); });
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });

  const origTypeDesc = Object.getOwnPropertyDescriptor(process, "type");
  const origExecDesc = Object.getOwnPropertyDescriptor(process, "execPath");
  const desktopRoot = path.resolve(__dirname, "..");
  const fakeExec = path.join(desktopRoot, "node_modules/.flops-dev-apps/run-BridgeResp01/FlopsDesktop.app/Contents/MacOS/Electron");
  Object.defineProperty(process, "type", { value: "browser", configurable: true, writable: true });
  Object.defineProperty(process, "execPath", { value: fakeExec, configurable: true, writable: true });

  const dialogCalls = [];
  let releasePendingSheet = null;
  let existingFocusCount = 0;
  let existingWindowAlive = false;
  try {
    // Also verify real createElectronControlWindowFactory.focusExisting restores & focuses
    class MinimalBW extends EventEmitter {
      constructor(opts) {
        super();
        this._destroyed = false;
        this._visible = true;
        this._minimized = false;
        this._focused = true;
        this.restored = 0;
        this.movedTop = 0;
        this.focused = 0;
        const wc = new EventEmitter();
        wc.id = 77;
        wc.isDestroyed = () => this._destroyed;
        wc.ipc = new EventEmitter();
        wc.setWindowOpenHandler = () => {};
        wc.getLastWebPreferences = () => ({ ...(opts.webPreferences || {}) });
        wc.mainFrame = { routingId: 770, processId: process.pid, frameTreeNodeId: 7700, parent: null, url: "", send: () => {} };
        this.webContents = wc;
      }
      isDestroyed() { return this._destroyed; }
      isVisible() { return !this._destroyed && this._visible; }
      isMinimized() { return this._minimized; }
      isFocused() { return !this._destroyed && this._focused; }
      restore() { this._minimized = false; this.restored += 1; }
      show() { this._visible = true; }
      moveTop() { this.movedTop += 1; }
      focus() { this._focused = true; this.focused += 1; }
      close() { this._destroyed = true; this.emit("closed"); }
      loadURL(url) {
        const wc = this.webContents;
        wc.mainFrame.url = url;
        wc.mainFrame.send = (ch, payload) => {
          if (ch === "flops-cu-acc:host:bind") {
            setImmediate(() => wc.ipc.emit(`flops-cu-acc:host:bind-ack:${payload.bindToken}`, { sender: wc, senderFrame: wc.mainFrame }, { ok: true }));
          }
        };
        wc.emit("did-start-navigation", {}, url, false, true);
        wc.emit("did-navigate", {}, url);
        wc.emit("did-finish-load");
        return Promise.resolve();
      }
    }
    const factory = createElectronControlWindowFactory({ BrowserWindow: MinimalBW, profile: "dual", useEphemeralSession: true });
    const handle = await factory({ windowInstanceSeq: 1, navigationGen: 1, onAction: () => {} });
    assert.equal(handle.ok, true);
    handle._windowRef._minimized = true;
    handle._windowRef._focused = false;
    assert.equal(handle.focusExisting(), true);
    assert.equal(handle._windowRef.restored, 1);
    assert.equal(handle._windowRef.movedTop, 1);
    assert.equal(handle._windowRef.focused, 1);
    assert.equal(handle.isFocused(), true);
    handle.closeAndCleanup("test_done");

    const host = createMacosYarnDevMainProcessHost({
      app: { isPackaged: false },
      BrowserWindow: MinimalBW,
      screen: fakeScreen,
      dialog: {
        showMessageBox: (...args) => {
          dialogCalls.push(args);
          // Enforce darwin sheet contract: parentless 1-arg call MUST fail test!
          assert.equal(args.length, 2, "darwin MUST NEVER call parentless app-modal dialog.showMessageBox(opts)");
          assert.strictEqual(args[0], fakeMainWindow);
          return new Promise((resolve) => { releasePendingSheet = () => resolve({ response: 0 }); });
        },
      },
      getMainWindow: () => fakeMainWindow,
      getComputerUse: () => controller,
      argv: [fakeExec, desktopRoot, "--flops-development-instance"],
      platform: "darwin",
      createDualMenuController: () => ({
        openFromManualMenuClick: async () => {
          if (existingWindowAlive) {
            existingFocusCount += 1;
            return { ok: true, already_open: true, focused_existing: true, control_window_open: true };
          }
          existingWindowAlive = true;
          return { ok: true, control_window_open: true };
        },
        closeSessionForHide: async () => ({ ok: true }),
        hasPendingCleanupOrSession: () => existingWindowAlive,
        dispose: async () => { existingWindowAlive = false; return { ok: true }; },
      }),
    });

    // 1. Open dual acceptance, then click dual menu AGAIN -> focuses existing window, ZERO dialog, bridge stays fast!
    const r1 = await host.handleManualDualMenuClick();
    assert.equal(r1.ok, true);
    const r2 = await host.handleManualDualMenuClick();
    assert.equal(r2.ok, true);
    assert.equal(r2.already_open, true);
    assert.equal(r2.focused_existing, true);
    assert.equal(existingFocusCount, 1);
    assert.equal(dialogCalls.length, 0);

    const h1 = await httpReq("GET", "/health");
    assert.equal(h1.status, 200);
    assert.equal(h1.json.ok, true);
    const si1 = await httpReq("POST", "/exec", { command: "screen_info", args: {} });
    assert.equal(si1.status, 200);
    assert.equal(si1.json.ok, true);
    assert.equal(si1.json.result.control_state, "armed_idle");

    // 2. Mutual exclusion while dual is open -> triggers non-blocking sheet on mainWindow (NOT parentless NSAlert),
    //    AND real loopback bridge /health + /exec screen_info respond immediately while sheet is still open!
    const rSingle = await host.handleManualMenuClick();
    assert.equal(rSingle.ok, false);
    assert.equal(rSingle.errorCode, "dual_acceptance_active");
    assert.equal(dialogCalls.length, 1);
    const siDuringSheet = await httpReq("POST", "/exec", { command: "screen_info", args: {} });
    assert.equal(siDuringSheet.status, 200);
    assert.equal(siDuringSheet.json.ok, true);
    releasePendingSheet();
    await new Promise((r) => setImmediate(r));

    // 3. When mainWindow is hidden on darwin -> failure notice NEVER invokes parentless showMessageBox, bridge stays responsive!
    fakeMainWindow._visible = false;
    const rSingleHidden = await host.handleManualMenuClick();
    assert.equal(rSingleHidden.ok, false);
    assert.equal(rSingleHidden.errorCode, "dual_acceptance_active");
    assert.equal(dialogCalls.length, 1, "hidden mainWindow MUST NOT invoke parentless blocking dialog.showMessageBox");
    const siAfterHidden = await httpReq("POST", "/exec", { command: "screen_info", args: {} });
    assert.equal(siAfterHidden.status, 200);
    assert.equal(siAfterHidden.json.ok, true);
  } finally {
    controller.destroy();
    if (origTypeDesc) Object.defineProperty(process, "type", origTypeDesc);
    else delete process.type;
    if (origExecDesc) Object.defineProperty(process, "execPath", origExecDesc);
    else delete process.execPath;
  }
});

test("macOS native kAXErrorNoValue corroborated focus verification contract & privacy-safe ax_novalue_* diagnostics", () => {
  const macosMmPath = path.resolve(__dirname, "..", "native", "computer-use", "macos.mm");
  const src = fs.readFileSync(macosMmPath, "utf8");

  // 1. Main-thread-only NSWorkspace + NSApplication focus tracker & cleanup
  assert.ok(src.includes("struct MainThreadFocusTracker"), "must define atomic MainThreadFocusTracker");
  assert.ok(src.includes("NSWorkspaceDidActivateApplicationNotification"), "must observe NSWorkspace activate on main thread");
  assert.ok(src.includes("NSWorkspaceDidDeactivateApplicationNotification"), "must observe NSWorkspace deactivate on main thread");
  assert.ok(src.includes("NSApplicationDidBecomeActiveNotification"), "must observe NSApplication become active on main thread");
  assert.ok(src.includes("NSApplicationDidResignActiveNotification"), "must observe NSApplication resign active on main thread");
  assert.ok(src.includes("NSWindowDidBecomeKeyNotification"), "must observe NSWindow become key on main thread");
  assert.ok(src.includes("NSWindowDidResignKeyNotification"), "must observe NSWindow resign key on main thread");
  assert.ok(src.includes("if (![NSThread isMainThread]) return;"), "main-thread focus observer/refresh MUST enforce [NSThread isMainThread]");
  assert.ok(src.includes("RemoveMainThreadFocusObservers();"), "CleanupAtExit MUST remove main-thread focus observers");
  assert.equal(src.includes("dispatch_sync(dispatch_get_main_queue()"), false, "worker MUST NEVER dispatch_sync onto main queue");

  // 2. QueryFocusedWindowThreadSafe: Tier-2 fallback strictly gated on kAXErrorNoValue ONLY + live AX corroboration
  const qStart = src.indexOf("ThreadSafeFocusedWindowInfo QueryFocusedWindowThreadSafe(");
  const qEnd = src.indexOf("FocusedWindowIdResult QueryFocusedWindowIdsThreadSafe(", qStart);
  assert.ok(qStart > 0 && qEnd > qStart, "QueryFocusedWindowThreadSafe body must exist");
  const qBody = src.slice(qStart, qEnd);
  const qBodyCode = qBody.replace(/\/\/[^\n]*/g, "");
  assert.equal(qBodyCode.includes("NSWorkspace"), false, "worker QueryFocusedWindowThreadSafe MUST NOT call AppKit NSWorkspace");
  assert.equal(qBodyCode.includes("NSApp"), false, "worker QueryFocusedWindowThreadSafe MUST NOT touch AppKit NSApp");
  assert.equal(qBodyCode.includes("dispatch_sync"), false, "worker QueryFocusedWindowThreadSafe MUST NOT call dispatch_sync");
  assert.ok(qBody.includes("if (appErr != kAXErrorNoValue)"), "fallback MUST trigger ONLY for kAXErrorNoValue (other AXErrors fail closed)");
  assert.ok(qBody.includes("CopyAxBoolAttr(targetAppEl, kAXFrontmostAttribute, &targetFrontmost)"), "MUST live-verify target AXFrontmost before allowing dispatch");
  assert.ok(qBody.includes("CopyAxBoolAttr(targetWindowEl, kAXFocusedAttribute, &targetWinFocused)"), "MUST live-verify target window AXFocused");
  assert.ok(qBody.includes("CopyAxBoolAttr(extApp.ref, kAXFrontmostAttribute, &extFrontmost)"), "external tracked PID MUST be live-corroborated via AXFrontmost");
  assert.ok(qBody.includes("ax_novalue_tracker_uninstalled"));
  assert.ok(qBody.includes("ax_novalue_tracker_empty"));
  assert.ok(qBody.includes("ax_novalue_target_frontmost_unreadable"));
  assert.ok(qBody.includes("ax_novalue_own_not_active"));
  assert.ok(qBody.includes("ax_novalue_ext_frontmost_unconfirmed"));
  assert.ok(qBody.includes("ax_novalue_focus_raced"));
  // Both exclusive and scoped pre-dispatch checks pass target app & window handles for live corroboration
  const targetPassMatches = src.match(/QueryFocusedWindowThreadSafe\(deadlineMs,\s*appEl\.ref,\s*pid,\s*matchedWindow\.ref\)/g) || [];
  assert.equal(targetPassMatches.length, 2, "both exclusive and scoped worker pre-dispatch checks must pass target appEl/pid/matchedWindow");

  // 3. Privacy-safe allowlist in dualYarnDevMenuAdapter renders every ax_novalue_* code and still strips arbitrary strings
  const { formatQuietRoundVerdictPayload } = require("./checkbox-acceptance/dualYarnDevMenuAdapter");
  const parsePayload = (raw) => JSON.parse(String(raw).slice("__DUAL_RES_V2__:".length));
  for (const diagAx of [
    "ax_novalue_tracker_uninstalled",
    "ax_novalue_tracker_empty",
    "ax_novalue_own_not_active",
    "ax_novalue_ext_frontmost_unconfirmed",
    "ax_novalue_target_frontmost_unreadable",
    "ax_novalue_focus_raced",
  ]) {
    const out = parsePayload(formatQuietRoundVerdictPayload({
      ok: false,
      verified: false,
      errorCode: "dual_quiet_round_failed",
      checks: {
        target_a_six_gates: {
          checkbox_state: {
            status: "failed",
            before_checked: false,
            after_checked: false,
            action_count_delta: 0,
            controller_ok: false,
            controller_error_code: "foreground_window_unavailable",
            diagnostic_stage: "native_worker_focused_app",
            diagnostic_ax_error: diagAx,
          },
        },
      },
    }, 1500));
    assert.ok(out.detail.includes(`AX=${diagAx}`), `allowlisted ${diagAx} must render in tech details`);
  }
  const stripped = parsePayload(formatQuietRoundVerdictPayload({
    ok: false,
    verified: false,
    errorCode: "dual_quiet_round_failed",
    checks: {
      target_a_six_gates: {
        checkbox_state: {
          status: "failed",
          before_checked: false,
          after_checked: false,
          action_count_delta: 0,
          controller_ok: false,
          controller_error_code: "foreground_window_unavailable",
          diagnostic_stage: "native_worker_focused_app",
          diagnostic_ax_error: "ax_novalue_secret_user_window",
        },
      },
    },
  }, 1500));
  assert.equal(stripped.detail.includes("ax_novalue_secret_user_window"), false);
});

test("AppKit NSButtonCell accessibilityPerformAction(.press) instrumentation contract, route allowlist, strict coverage & overlap gates", () => {
  const swiftSrc = fs.readFileSync(
    path.resolve(__dirname, "..", "tests", "checkbox-acceptance", "macos-target", "DualAppKitTargetMain.swift"),
    "utf8",
  );
  const swiftCodeOnly = swiftSrc.replace(/\/\/[^\n]*/g, "");
  // 1. Do NOT shadow stock accessibilityPerformPress() (which bridges to accessibilityPerformAction(.press) and returns false);
  //    instrument real accessibilityPerformAction(.press) + read-only performClick observation on BOTH Cell and Button.
  assert.equal(swiftCodeOnly.includes("override func accessibilityPerformPress()"), false, "must NOT shadow stock accessibilityPerformPress() so AppKit dispatches cleanly into accessibilityPerformAction(.press)");
  const actionOverrides = swiftCodeOnly.match(/override func accessibilityPerformAction\(_ action: NSAccessibility\.Action\)/g) || [];
  assert.equal(actionOverrides.length, 2, "both InstrumentedAxCheckboxCell and InstrumentedAxCheckboxButton must override accessibilityPerformAction");
  const performClickOverrides = swiftCodeOnly.match(/override func performClick\(_ sender: Any\?\)/g) || [];
  assert.equal(performClickOverrides.length, 2, "both InstrumentedAxCheckboxCell and InstrumentedAxCheckboxButton must observe performClick(_:)");
  assert.ok(swiftSrc.includes('wrapper("cell_action") { super.accessibilityPerformAction(action) }'));
  assert.ok(swiftSrc.includes('wrapper("button_action") { super.accessibilityPerformAction(action) }'));
  assert.ok(swiftSrc.includes("if action == .press, let wrapper = onPerformPressActionAround"));
  assert.ok(swiftSrc.includes("final class DualAxPressActionRecorder"));
  assert.ok(swiftSrc.includes("if !(btn.cell is InstrumentedAxCheckboxCell)"), "must guarantee InstrumentedAxCheckboxCell instance on button");
  assert.ok(swiftSrc.includes("btn.setButtonType(.switch)"));
  // Strict triple synchronous coverage proof strictly inside [startNs, endNs]:
  // performClick observed + actionCount incremented by 1 + state transitioned + endNs > startNs!
  assert.ok(swiftSrc.includes("clickedInside &&"));
  assert.ok(swiftSrc.includes("(countAfter == countBefore + 1) &&"));
  assert.ok(swiftSrc.includes("(stateAfter != stateBefore) &&"));
  assert.ok(swiftSrc.includes("(endNs > startNs)"));
  assert.ok(swiftSrc.includes("performedOk: actionObservedInside"));
  // Zero artificial delay / sleep / synthetic click (only `super.performClick(sender)` inside overrides is allowed!)
  assert.equal(swiftCodeOnly.includes("usleep("), false);
  assert.equal(swiftCodeOnly.includes("Thread.sleep"), false);
  const nonSuperPerformClicks = swiftCodeOnly.match(/(?<!super\.)(?<!func )performClick\(/g) || [];
  assert.equal(nonSuperPerformClicks.length, 0, "must NEVER synthesize performClick outside super.performClick(sender) inside override");

  // 2. Protocol validator accepts cell_action, button_action, and *_deferred_click routes; rejects arbitrary strings
  const { validateDualStateFrame, evaluateTargetActionOverlap, DUAL_AX_PRESS_PATH, PROTOCOL_VERSION } = require("./checkbox-acceptance/dualTargetProtocol");
  const expected = { slot: "A", sessionId: "0123456789abcdef0123456789abcdef", nonce: "fedcba9876543210fedcba9876543210", pid: 4242, clockSource: "darwin_clock_uptime_raw_ns" };
  const makeStateMsg = (route, performedOk = true) => ({
    protocolVersion: PROTOCOL_VERSION,
    type: "target:state",
    slot: "A",
    sessionId: expected.sessionId,
    nonce: expected.nonce,
    reqId: "r1",
    pid: 4242,
    clockSource: "darwin_clock_uptime_raw_ns",
    checked: true,
    disabled: false,
    actionCount: 1,
    selfBecameFrontmost: false,
    selfBecameActive: false,
    anyWindowBecameKeyOrMain: false,
    actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route, performedOk, startNs: "10000000000000100000", endNs: "10000000000000150000" }],
    nonControlInputCount: 0,
    lastNonControlInputNs: "0",
    lastNonControlInputKind: "none",
  });
  for (const okRoute of ["button", "cell", "button_action", "cell_action", "button_deferred_click", "cell_deferred_click", "button_action_deferred_click", "cell_action_deferred_click"]) {
    assert.equal(validateDualStateFrame(makeStateMsg(okRoute), expected).ok, true, `route ${okRoute} must be accepted`);
  }
  assert.equal(validateDualStateFrame(makeStateMsg("secret_custom_route"), expected).ok, false);
  assert.equal(validateDualStateFrame(makeStateMsg("secret_custom_route"), expected).reason, "invalid_action_interval_route");

  // 3. Overlap gate: positive overlap passes on cell_action_deferred_click; performedOk=false STILL fails closed (with duration diag); non-overlapping STILL unverified!
  const passOv = evaluateTargetActionOverlap({
    targetA: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell_action_deferred_click", performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000160000" }] },
    targetB: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell_action_deferred_click", performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000180000" }] },
  });
  assert.equal(passOv.status, "passed");
  assert.equal(passOv.overlap_ns, "40000");
  assert.equal(passOv.target_a_route, "cell_action_deferred_click");
  assert.equal(passOv.target_b_route, "cell_action_deferred_click");

  const asyncNotCovered = evaluateTargetActionOverlap({
    targetA: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell_action", performedOk: false, startNs: "10000000000000100000", endNs: "10000000000000160000" }] },
    targetB: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell_action_deferred_click", performedOk: true, startNs: "10000000000000120000", endNs: "10000000000000180000" }] },
  });
  assert.equal(asyncNotCovered.status, "unverified");
  assert.equal(asyncNotCovered.reason, "ax_perform_press_returned_false");
  assert.equal(asyncNotCovered.target_a_duration_ns, "60000");
  assert.equal(asyncNotCovered.target_b_duration_ns, "60000");

  const nonOverlapping = evaluateTargetActionOverlap({
    targetA: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell_action", performedOk: true, startNs: "10000000000000100000", endNs: "10000000000000120000" }] },
    targetB: { ok: true, clockSource: "darwin_clock_uptime_raw_ns", actionCount: 1, actionIntervals: [{ seq: 1, path: DUAL_AX_PRESS_PATH, route: "cell_action", performedOk: true, startNs: "10000000000000150000", endNs: "10000000000000170000" }] },
    workerConcurrency: { clock_source_a: "darwin_clock_uptime_raw_ns", clock_source_b: "darwin_clock_uptime_raw_ns", enter_a_ns: "10000000000000090000", exit_a_ns: "10000000000000200000", enter_b_ns: "10000000000000095000", exit_b_ns: "10000000000000210000" },
  });
  assert.equal(nonOverlapping.status, "unverified");
  assert.equal(nonOverlapping.reason, "target_action_intervals_non_overlapping");
  assert.equal(nonOverlapping.worker_concurrency_diagnostic.status, "observed_overlapping");

  // 4. Verdict formatting renders allowlisted route/duration/overlap diagnostics and strips unlisted/sensitive tokens
  const { formatQuietRoundVerdictPayload } = require("./checkbox-acceptance/dualYarnDevMenuAdapter");
  const parsePayload = (raw) => JSON.parse(String(raw).slice("__DUAL_RES_V2__:".length));
  const formattedNonOv = parsePayload(formatQuietRoundVerdictPayload({
    ok: false,
    verified: false,
    errorCode: "dual_quiet_round_unverified",
    checks: {
      target_a_six_gates: { checkbox_state: { status: "passed", after_checked: true, action_count_delta: 1 } },
      target_b_six_gates: { checkbox_state: { status: "passed", after_checked: true, action_count_delta: 1 } },
      target_action_interval_overlap: nonOverlapping,
    },
  }, 1500));
  assert.ok(formattedNonOv.detail.includes("route=cell_action/cell_action"), formattedNonOv.detail);
  assert.ok(formattedNonOv.detail.includes("dur_ns=20000/20000"), formattedNonOv.detail);
  assert.ok(formattedNonOv.detail.includes("overlap_ns=-30000"), formattedNonOv.detail);
  assert.ok(formattedNonOv.detail.includes("worker_ov_ns=105000"), formattedNonOv.detail);

  const formattedSanitized = parsePayload(formatQuietRoundVerdictPayload({
    ok: false,
    verified: false,
    errorCode: "dual_quiet_round_unverified",
    checks: {
      target_a_six_gates: { checkbox_state: { status: "passed", after_checked: true, action_count_delta: 1 } },
      target_b_six_gates: { checkbox_state: { status: "passed", after_checked: true, action_count_delta: 1 } },
      target_action_interval_overlap: {
        status: "unverified",
        reason: "target_action_intervals_non_overlapping",
        target_a_route: "SECRET_ROUTE_LEAK",
        target_b_route: "cell_action",
        target_a_duration_ns: "SECRET_NUM",
        target_b_duration_ns: "20000",
        overlap_ns: "-100",
      },
    },
  }, 1500));
  assert.equal(formattedSanitized.detail.includes("SECRET_ROUTE_LEAK"), false);
  assert.equal(formattedSanitized.detail.includes("SECRET_NUM"), false);
});
