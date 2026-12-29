"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const vm = require("node:vm");

const {
  ACCEPTANCE_ENV_FLAG,
  PROTOCOL_VERSION,
  MAX_NDJSON_LINE_BYTES,
  ENV_KEYS,
  MACOS_TARGET_KINDS,
  WIN32_TARGET_KINDS,
  FIXED_SCENARIO_ID,
  NATIVE_TARGET_SPECS,
  assertAcceptanceRuntimeAllowed,
  evaluateNativePointerObservation,
  createOfflineCheckboxAcceptanceHarness,
} = require("./checkbox-acceptance/harnessCore");
const {
  CONTROL_PAGE_PROBE_SAMPLE_TEXT,
  CONTROL_PAGE_HTML_PATH,
  CONTROL_WINDOW_PRELOAD_PATH,
  EXPECTED_CONTROL_PAGE_URL,
  CONTROL_WINDOW_WEB_PREFERENCES,
  verifyRealWebPreferencesIfAvailable,
  createElectronControlWindowFactory,
  validateDevHostVerification,
  createDevHostCheckboxAcceptanceAdapter,
} = require("./checkbox-acceptance/devHostAdapter");
const { createComputerUseController } = require("../main/computerUse");
const {
  createBoundedNdjsonParser,
  encodeParentFrame,
  validateReadyFrame,
  validateStateFrame,
} = require("./checkbox-acceptance/ndjsonProtocol");
const {
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
  MACOS_DEV_ACCEPT_REQUIREMENT,
  MACOS_LIVE_BUNDLE_ID,
  MACOS_IDENTITY_SOURCE,
  resolveExpectedMacosDevAcceptPaths,
  verifyMacosDevAcceptHostIdentity,
  validateLiveMacosDevAcceptAttestation,
  verifyMacosDevAcceptHostIdentityOfflineForTests,
} = require("./checkbox-acceptance/macosDevHostIdentity");
const {
  evaluateMacosPreInitIsolation,
  bootstrapMacosDevHostAcceptance,
} = require("./checkbox-acceptance/devHostBootstrap");
const {
  YARN_DEV_IDENTITY_SOURCE,
  YARN_DEV_SWITCH_FLAG,
  parseExpectedYarnDevBundlePaths,
  verifyMacosYarnDevHostIdentity,
  validateLiveMacosYarnDevAttestation,
  verifyMacosYarnDevHostIdentityOfflineForTests,
} = require("./checkbox-acceptance/macosYarnDevIdentity");
const {
  MACOS_APPKIT_TARGET_BINARY_NAME,
  computeMacosAppKitTargetSourceFingerprint,
  ensureMacosAppKitTargetBuiltOnDemand,
} = require("./checkbox-acceptance/macosTargetBuilder");
const {
  DEFAULT_YARN_DEV_MENU_LABEL,
  formatSafeMenuFailureNotice,
  canExposeMacosYarnDevMenu,
  createMacosYarnDevMenuItemSpec,
  createYarnDevConcurrentInterferenceGuard,
  createMacosYarnDevAcceptanceMenuController,
  createMacosYarnDevMainProcessHost,
} = require("./checkbox-acceptance/yarnDevMenuAdapter");

function makeValidZeroPointerObservation(overrides = {}) {
  return {
    version: 1,
    observationValid: true,
    windowComplete: true,
    invalidReasons: [],
    observedExternalMouseEvents: 0,
    observedOwnMouseEchoEvents: 0,
    controlEpochDelta: 0,
    netCursorDisplacement: 0,
    ...overrides,
  };
}

function makeFakeScreen() {
  const display = {
    id: 1001,
    label: "Primary",
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
    scaleFactor: 2,
  };
  return Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => display,
    getAllDisplays: () => [display],
    dipToScreenPoint: ({ x, y }) => ({ x, y }),
  });
}

class MockNativeNonActivatingChild extends EventEmitter {
  constructor(pid, env, spec, opts = {}) {
    super();
    this.pid = pid;
    this.env = env;
    this.spec = spec;
    this.platform = opts.platform ?? ((spec.kind === "windows_win32_non_activating" || spec.kind === "windows_headless_pipe_selftest_double") ? "win32" : "darwin");
    this.killed = false;
    this.killSignals = [];
    this.exitCode = null;
    this.signalCode = null;
    this.checked = opts.initialChecked ?? false;
    this.disabled = opts.disabled ?? false;
    this.actionCount = opts.initialActionCount ?? 0;
    this.selfBecameFrontmost = Object.prototype.hasOwnProperty.call(opts, "selfBecameFrontmost") ? opts.selfBecameFrontmost : false;
    this.selfBecameActive = Object.prototype.hasOwnProperty.call(opts, "selfBecameActive") ? opts.selfBecameActive : false;
    this.anyWindowBecameKeyOrMain = Object.prototype.hasOwnProperty.call(opts, "anyWindowBecameKeyOrMain") ? opts.anyWindowBecameKeyOrMain : false;
    this.omitNonActivationFields = Boolean(opts.omitNonActivationFields);
    this.corruptActivationOnlyAfterPreRead = Boolean(opts.corruptActivationOnlyAfterPreRead);
    this.readStateReplyCount = 0;
    this.omitActionCount = Boolean(opts.omitActionCount);
    this.omitDisabled = Boolean(opts.omitDisabled);
    this.stateReplyActionCount = Object.prototype.hasOwnProperty.call(opts, "stateReplyActionCount") ? opts.stateReplyActionCount : null;
    this.ignoreShutdown = Boolean(opts.ignoreShutdown);
    this.shutdownDelayMs = opts.shutdownDelayMs ?? 15;
    this.sentMessages = [];

    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();

    let stdinBuf = "";
    this.stdin.on("data", (chunk) => {
      stdinBuf += chunk.toString("utf8");
      while (true) {
        const nl = stdinBuf.indexOf("\n");
        if (nl === -1) break;
        const line = stdinBuf.slice(0, nl).replace(/\r$/, "");
        stdinBuf = stdinBuf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (_e) {
          continue;
        }
        this.handleParentMessage(msg);
      }
    });
    this.stdin.on("end", () => {
      if (!this.ignoreShutdown && !this.killed) {
        setTimeout(() => this.terminate(0), this.shutdownDelayMs);
      }
    });

    if (!opts.skipReady) {
      const delay = opts.readyDelayMs ?? 0;
      const emitReady = () => {
        if (this.killed) return;
        if (typeof opts.rawStdoutOnReady === "string") {
          this.stdout.write(opts.rawStdoutOnReady);
          return;
        }
        const resolvedTargetKind = Object.prototype.hasOwnProperty.call(opts, "spoofTargetKind")
          ? opts.spoofTargetKind
          : (spec.targetKind || (this.platform === "darwin" ? MACOS_TARGET_KINDS.APPKIT_GUI : WIN32_TARGET_KINDS.WIN32_GUI));
        const resolvedWindowNumber = Object.prototype.hasOwnProperty.call(opts, "spoofWindowNumber")
          ? opts.spoofWindowNumber
          : (resolvedTargetKind === MACOS_TARGET_KINDS.APPKIT_GUI ? 4182 : 0);
        const resolvedNativeHandle = Object.prototype.hasOwnProperty.call(opts, "windowNativeHandle")
          ? opts.windowNativeHandle
          : (this.platform === "win32" && spec.windowNativeHandleRequired !== false ? 196942 : 0);
        this.writeFrame({
          protocolVersion: opts.spoofProtocolVersion ?? PROTOCOL_VERSION,
          type: "target:ready",
          ...(!opts.omitTargetKind ? { targetKind: resolvedTargetKind } : {}),
          ...(this.platform === "darwin" && !opts.omitWindowNumber ? { windowNumber: resolvedWindowNumber } : {}),
          sessionId: opts.spoofSessionId ?? env[ENV_KEYS.SESSION_ID],
          nonce: opts.spoofNonce ?? env[ENV_KEYS.NONCE],
          handshakeToken: opts.spoofToken ?? env[ENV_KEYS.HANDSHAKE_TOKEN],
          pid: opts.spoofPid ?? pid,
          platform: opts.spoofPlatform ?? this.platform,
          scenarioId: opts.spoofScenarioId ?? FIXED_SCENARIO_ID,
          windowTitle: opts.spoofWindowTitle ?? spec.windowTitle,
          windowIdentifier: opts.spoofWindowId ?? spec.windowIdentifier,
          ...(opts.omitWindowNativeHandle ? {} : { windowNativeHandle: resolvedNativeHandle }),
          elementIdentifier: opts.spoofElementId ?? spec.elementIdentifier,
          elementTitle: opts.spoofElementTitle ?? spec.elementTitle,
          nonActivating: opts.nonActivating ?? true,
          checked: this.checked,
          disabled: this.disabled,
          actionCount: this.actionCount,
          selfBecameFrontmost: false,
          selfBecameActive: false,
          anyWindowBecameKeyOrMain: false,
        });
      };
      if (delay > 0) setTimeout(emitReady, delay);
      else setImmediate(emitReady);
    }
  }
  writeFrame(obj) {
    if (this.killed || this.stdout.destroyed) return;
    this.stdout.write(`${JSON.stringify(obj)}\n`, "utf8");
  }
  handleParentMessage(msg) {
    this.sentMessages.push(msg);
    if (msg.type === "target:shutdown") {
      if (!this.ignoreShutdown) {
        this.writeFrame({
          protocolVersion: PROTOCOL_VERSION,
          type: "target:bye",
          sessionId: this.env[ENV_KEYS.SESSION_ID],
          nonce: this.env[ENV_KEYS.NONCE],
          pid: this.pid,
          reason: msg.reason || "shutdown",
        });
        setTimeout(() => this.terminate(0), this.shutdownDelayMs);
      }
      return;
    }
    if (msg.type === "target:read-state") {
      setImmediate(() => {
        if (this.killed) return;
        this.readStateReplyCount += 1;
        const applyActivationCorruption = !this.corruptActivationOnlyAfterPreRead || this.readStateReplyCount >= 2;
        this.writeFrame({
          protocolVersion: PROTOCOL_VERSION,
          type: "target:state",
          sessionId: this.env[ENV_KEYS.SESSION_ID],
          nonce: this.env[ENV_KEYS.NONCE],
          reqId: msg.reqId,
          pid: this.pid,
          checked: this.checked,
          ...(this.omitDisabled ? {} : { disabled: this.disabled }),
          ...(this.omitActionCount ? {} : { actionCount: this.stateReplyActionCount !== null ? this.stateReplyActionCount : this.actionCount }),
          ...(applyActivationCorruption && this.omitNonActivationFields
            ? {}
            : {
                selfBecameFrontmost: applyActivationCorruption ? this.selfBecameFrontmost : false,
                selfBecameActive: applyActivationCorruption ? this.selfBecameActive : false,
                anyWindowBecameKeyOrMain: applyActivationCorruption ? this.anyWindowBecameKeyOrMain : false,
              }),
        });
      });
    }
  }
  terminate(code = 0) {
    if (this.killed) return;
    this.killed = true;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
  kill(sig) {
    this.killSignals.push(sig || "SIGTERM");
    this.terminate(0);
  }
}

test("Offline acceptance runtime gates: denies live by default, rejects raw Electron / Resume / shared userData / /tmp binaries / packaged / CLI target flags", () => {
  // Packaged, missing env, forbidden CLI flags
  assert.equal(assertAcceptanceRuntimeAllowed({ isPackaged: true, env: { [ACCEPTANCE_ENV_FLAG]: "1" } }).errorCode, "packaged_build_forbidden");
  assert.equal(assertAcceptanceRuntimeAllowed({ isPackaged: false, env: {} }).errorCode, "test_build_flag_required");
  assert.equal(assertAcceptanceRuntimeAllowed({ isPackaged: false, env: { [ACCEPTANCE_ENV_FLAG]: "1" }, argv: ["--pid=999"] }).errorCode, "forbidden_cli_argument");
  assert.equal(assertAcceptanceRuntimeAllowed({ isPackaged: false, env: { [ACCEPTANCE_ENV_FLAG]: "1" }, argv: ["--auto-run"] }).errorCode, "forbidden_cli_argument");

  // /tmp binary is ALWAYS forbidden (even in headless mode)
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      targetExecutablePath: "/tmp/flops-macos-checkbox-target-20261225/target",
    }).errorCode,
    "untrusted_tmp_binary_forbidden",
  );

  // Default headless mode allowed without live identity
  const headlessGate = assertAcceptanceRuntimeAllowed({ isPackaged: false, env: { [ACCEPTANCE_ENV_FLAG]: "1" } });
  assert.equal(headlessGate.ok, true);
  assert.equal(headlessGate.mode, "headless_only");

  // Live execution requires trusted non-raw Electron identity, isolated userData, Resume disabled, official switch, non-/tmp target
  // On macOS (darwin), plain objects (even claiming FlopsDesktopDevAccept.app/Contents/MacOS/Electron) are strictly rejected!
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      liveExecutionRequested: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" },
      isolatedUserDataDir: "/var/folders/isolated-test",
      resumeDisabled: true,
      officialSwitchBound: true,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "untrusted_live_identity",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      liveExecutionRequested: true,
      trustedDevIdentity: {
        verified: true,
        isRawElectron: false,
        bundleId: MACOS_DEV_ACCEPT_BUNDLE_ID,
        teamId: "ABCDE12345",
        executablePath: resolveExpectedMacosDevAcceptPaths().executablePath,
      },
      isolatedUserDataDir: "/var/folders/isolated-test",
      resumeDisabled: true,
      officialSwitchBound: true,
      hostControllerInjected: true,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "untrusted_live_identity",
  );
  // Windows live gates remain preserved unchanged (including downstream isolation/Resume/switch/controller/target checks)
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "C:\\FlopsDev\\FlopsDesktop.exe" },
      isolatedUserDataDir: "/Users/dev/Library/Application Support/FlopsDesktop",
      resumeDisabled: true,
      officialSwitchBound: true,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "missing_isolated_user_data",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "C:\\FlopsDev\\FlopsDesktop.exe" },
      isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
      resumeDisabled: false,
      officialSwitchBound: true,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "macos_resume_not_disabled",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "C:\\FlopsDev\\FlopsDesktop.exe" },
      isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
      resumeDisabled: true,
      officialSwitchBound: false,
      hostControllerInjected: true,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "official_switch_not_bound",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "C:\\FlopsDev\\FlopsDesktop.exe" },
      isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
      resumeDisabled: true,
      officialSwitchBound: true,
      hostControllerInjected: false,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "host_controller_required",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "C:\\FlopsDev\\FlopsDesktop.exe" },
      isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
      resumeDisabled: true,
      officialSwitchBound: true,
      hostControllerInjected: true,
      targetExecutablePath: "/repo/build/dev-accept/FlopsDesktopDevAccept.app/Contents/MacOS/Electron",
    }).errorCode,
    "untrusted_target_binary",
  );

  // Confirm Windows profile matches Win32 numeric control 2001 & FlopsTarget_NormalCheckbox
  assert.equal(NATIVE_TARGET_SPECS.win32.elementIdentifier, "2001");
  assert.equal(NATIVE_TARGET_SPECS.win32.elementTitle, "FlopsTarget_NormalCheckbox");
  assert.equal(NATIVE_TARGET_SPECS.win32.windowIdentifier, "");
  assert.equal(NATIVE_TARGET_SPECS.win32.windowNativeHandleRequired, true);

  // Confirm raw Electron launcher files are removed & tests/ excluded from package.json build.files
  assert.equal(fs.existsSync(path.join(__dirname, "checkbox-acceptance/electronMain.js")), false);
  assert.equal(fs.existsSync(path.join(__dirname, "checkbox-acceptance/targetProcess.js")), false);
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));
  assert.equal((pkg.build?.files || []).some((f) => String(f).startsWith("tests")), false);
});

test("Offline acceptance harness: settle countdown clears click cooldown & cancels on new input/focus/stop/disconnect; eliminates HUD/cursor/blur/actionCount false passes", async () => {
  const CONTROL_PID = 7000;
  const spawned = [];
  let nextPid = 80000;
  let nextChildOpts = {};
  let fakeNow = 10000;
  let cooldownRemainingMs = 0;
  let controlEpoch = 1;
  let fgWindow = { pid: CONTROL_PID, app_name: "FlopsDev", title: "Control" };
  let cursorPoint = { x: 300, y: 400 };
  let hudSnapshot = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
  let activeHudRunSnapshot = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
  let dispatchPending = false;
  let releasePendingDispatch = null;
  let waitForInDispatchSample = true;
  let focusBefore = { observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 4, selectionEnd: 9 };
  let focusAfter = {
    observed: true,
    windowHasFocus: true,
    inputFocused: true,
    selectionStart: 4,
    selectionEnd: 9,
    windowBlurCount: 0,
    inputBlurCount: 0,
    documentVisibilityChanges: 0,
  };
  let onDispatchHook = null;
  let checkboxBackendCalls = 0;
  let mouseOrKeyCalls = 0;
  const countdownTicks = [];

  const mockBackend = {
    getStatus: () => ({
      nativeAvailable: true,
      accessibility: { granted: true, status: "granted" },
      screenRecording: { granted: true, status: "granted" },
      listenerHealthy: true,
      faultListenerLost: false,
      cooldownRemainingMs,
      controlEpoch,
      foregroundWindow: fgWindow,
      cursor: cursorPoint,
    }),
    startMonitor: async () => ({ ok: true, listenerHealthy: true }),
    stopMonitor: async () => ({ ok: true }),
    getForegroundWindow: async () => fgWindow,
    cancelActive: async () => ({ ok: true, releasedInputs: [] }),
    emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
    moveMouse: () => { mouseOrKeyCalls += 1; return { ok: true }; },
    clickMouse: () => { mouseOrKeyCalls += 1; return { ok: true }; },
    pressKey: () => { mouseOrKeyCalls += 1; return { ok: true }; },
    typeText: () => { mouseOrKeyCalls += 1; return { ok: true }; },
    setCheckboxState: async (payload) => {
      checkboxBackendCalls += 1;
      activeHudRunSnapshot = { ...hudSnapshot };
      const child = spawned[spawned.length - 1];
      if (typeof onDispatchHook === "function") {
        await onDispatchHook(child, payload);
      } else if (waitForInDispatchSample) {
        // Controllable suspended mock: stays unsettled until the real poller captures at least one in_dispatch cursor sample
        dispatchPending = true;
        await new Promise((resolve) => {
          const keepAlive = setTimeout(resolve, 200);
          releasePendingDispatch = () => {
            clearTimeout(keepAlive);
            resolve();
          };
        });
        dispatchPending = false;
        releasePendingDispatch = null;
        if (child) {
          child.checked = payload.targetChecked;
          child.actionCount += 1;
        }
      } else if (child) {
        child.checked = payload.targetChecked;
        child.actionCount += 1;
      }
      return {
        ok: true,
        dispatched: true,
        changed: true,
        alreadyInTargetState: false,
        actualChecked: payload.targetChecked,
        expectedChecked: payload.expectedChecked,
        targetChecked: payload.targetChecked,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "verified",
        pointerObservation: makeValidZeroPointerObservation(),
      };
    },
    destroy: () => {},
  };

  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    controlProcessPid: CONTROL_PID,
    now: () => fakeNow,
    sleepImpl: async (ms) => {
      fakeNow += ms;
      if (cooldownRemainingMs > 0) {
        cooldownRemainingMs = Math.max(0, cooldownRemainingMs - ms);
      }
      await new Promise((r) => setTimeout(r, Math.min(ms, 35)));
    },
    settleCountdownMs: 60,
    maxCooldownWaitMs: 300,
    countdownPollIntervalMs: 15,
    postDispatchBlurSettleMs: 30,
    cursorPollIntervalMs: 5,
    spawnImpl: (_exe, _args, opts) => {
      const child = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin, nextChildOpts);
      nextChildOpts = {};
      spawned.push(child);
      return child;
    },
    focusProbe: {
      captureBefore: async () => focusBefore,
      captureAfter: async () => focusAfter,
      getLiveState: async () => focusAfter,
    },
    hudObserver: {
      resetRun: async () => {
        activeHudRunSnapshot = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
      },
      getVisibilitySnapshot: async () => activeHudRunSnapshot,
    },
    cursorSampler: () => {
      const pt = cursorPoint;
      if (dispatchPending && typeof releasePendingDispatch === "function") {
        const done = releasePendingDispatch;
        releasePendingDispatch = null;
        setImmediate(done);
      }
      return pt;
    },
    onCountdownTick: (t) => countdownTicks.push(t),
    controllerDeps: {
      screen: makeFakeScreen(),
      backendOverride: mockBackend,
    },
  });

  try {
    // 1. Concurrent launch single-flight lock (prevents orphan leak on double-click)
    nextChildOpts = { readyDelayMs: 25 };
    const pLaunch1 = harness.launchControlledTarget();
    const rLaunchConcurrent = await harness.launchControlledTarget();
    assert.equal(rLaunchConcurrent.ok, false);
    assert.equal(rLaunchConcurrent.errorCode, "controlled_target_launch_in_progress");
    const rLaunch1 = await pLaunch1;
    assert.equal(rLaunch1.ok, true);
    assert.equal(spawned.length, 1, "concurrent launch must not spawn a 2nd child");

    // 2. Manual master enable (starts OFF)
    assert.equal(harness.getStatus().master_enabled, false);
    harness.setMasterEnabled(true);

    // 3. POSITIVE CONTROL with REAL initial click cooldown (120ms):
    //    countdown waits out cooldown cleanly -> fresh snapshot -> single dispatch -> ALL 6 channels pass!
    cooldownRemainingMs = 120;
    countdownTicks.length = 0;
    const passRes = await harness.runStandardCheckboxCheck();
    assert.equal(passRes.ok, true);
    assert.equal(passRes.verified, true);
    assert.ok(countdownTicks.some((t) => t.phase === "cooling_down" && t.cooldownRemainingMs > 0));
    assert.equal(countdownTicks[countdownTicks.length - 1].phase, "ready");
    assert.equal(passRes.checks.control_foreground.status, "passed");
    assert.equal(passRes.checks.keyboard_focus.status, "passed");
    assert.equal(passRes.checks.checkbox_state.status, "passed");
    assert.equal(passRes.checks.checkbox_state.action_count_delta, 1);
    assert.equal(passRes.checks.hud_visibility.status, "passed");
    assert.equal(passRes.checks.cursor_displacement.status, "passed");
    assert.equal(passRes.checks.cursor_displacement.verdict, "no_motion_observed");
    assert.equal(passRes.checks.cursor_displacement.max_displacement_px, 0);
    assert.equal(passRes.checks.cursor_displacement.sampling_limitation, "discrete_polling_cannot_prove_sub_interval_zero_movement");
    assert.equal(passRes.checks.cursor_displacement.native_pointer_observation.status, "no_motion_observed");
    assert.equal(Object.prototype.hasOwnProperty.call(passRes.checks.cursor_displacement, "baseline"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(passRes.checks.cursor_displacement, "final"), false);
    assert.equal(passRes.checks.target_non_activation.status, "passed");
    assert.equal(checkboxBackendCalls, 1);

    // 4. NEGATIVE: New user input (controlEpoch advances) during countdown -> cancels cleanly, zero dispatch, no retry!
    spawned[0].checked = false;
    spawned[0].actionCount = 0;
    cooldownRemainingMs = 120;
    const pNewInput = harness.runStandardCheckboxCheck();
    setTimeout(() => { controlEpoch += 1; }, 10);
    const rNewInput = await pNewInput;
    assert.equal(rNewInput.ok, false);
    assert.equal(rNewInput.errorCode, "cancelled_by_new_user_input");
    assert.equal(rNewInput.dispatched, false);
    assert.equal(checkboxBackendCalls, 1);

    // 5. NEGATIVE: Master switch disabled / emergencyStop during countdown -> cancelled_by_stop, zero dispatch!
    cooldownRemainingMs = 120;
    const pStop = harness.runStandardCheckboxCheck();
    setTimeout(() => { harness.setMasterEnabled(false); }, 10);
    const rStop = await pStop;
    assert.equal(rStop.ok, false);
    assert.equal(rStop.errorCode, "cancelled_by_stop");
    assert.equal(rStop.dispatched, false);
    assert.equal(checkboxBackendCalls, 1);
    harness.setMasterEnabled(true);

    // 6. NEGATIVE: Foreground PID is NOT control window -> refused before dispatch!
    cooldownRemainingMs = 0;
    fgWindow = { pid: 9999, app_name: "OtherApp", title: "Other" };
    const rNotFg = await harness.runStandardCheckboxCheck();
    assert.equal(rNotFg.ok, false);
    assert.equal(rNotFg.errorCode, "control_window_not_foreground");
    assert.equal(rNotFg.dispatched, false);
    fgWindow = { pid: CONTROL_PID, app_name: "FlopsDev", title: "Control" };

    // 7. NEGATIVE (P0-4 cursor jump & snap-back): cursor starts (300,400), jumps to (520,400) mid-dispatch, returns to (300,400) -> MUST FAIL!
    spawned[0].checked = false;
    spawned[0].actionCount = 0;
    onDispatchHook = async (child, payload) => {
      cursorPoint = { x: 520, y: 400 };
      await new Promise((r) => setTimeout(r, 18)); // let multi-point poller sample mid-flight jump
      cursorPoint = { x: 300, y: 400 };
      child.checked = payload.targetChecked;
      child.actionCount += 1;
    };
    const rCursorJump = await harness.runStandardCheckboxCheck();
    onDispatchHook = null;
    assert.equal(rCursorJump.ok, false);
    assert.equal(rCursorJump.verified, false);
    assert.equal(rCursorJump.errorCode, "cursor_moved_during_dispatch");
    assert.equal(rCursorJump.checks.cursor_displacement.end_displacement_px, 0);
    assert.ok(rCursorJump.checks.cursor_displacement.max_displacement_px >= 200, "mid-flight jump must fail even when end_displacement_px === 0");

    // 8. NEGATIVE (P1-2 delayed blur): blur arrives AFTER experimentalSetCheckboxState resolves (during blur settle window) -> MUST FAIL!
    spawned[0].checked = false;
    spawned[0].actionCount = 0;
    onDispatchHook = async (child, payload) => {
      child.checked = payload.targetChecked;
      child.actionCount += 1;
      setTimeout(() => {
        focusAfter = { ...focusAfter, inputBlurCount: 1 };
      }, 10);
    };
    const rLateBlur = await harness.runStandardCheckboxCheck();
    onDispatchHook = null;
    focusAfter = { ...focusAfter, inputBlurCount: 0 };
    assert.equal(rLateBlur.ok, false);
    assert.equal(rLateBlur.verified, false);
    assert.equal(rLateBlur.errorCode, "keyboard_focus_lost");
    assert.equal(rLateBlur.checks.keyboard_focus.input_blur_count, 1);

    // 9. NEGATIVE (P0-4 HUD false pass): real HUD observer reports NOT visible -> MUST FAIL even though last_activity is set!
    spawned[0].checked = false;
    spawned[0].actionCount = 0;
    hudSnapshot = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
    const rNoHud = await harness.runStandardCheckboxCheck();
    hudSnapshot = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
    assert.equal(rNoHud.ok, false);
    assert.equal(rNoHud.verified, false);
    assert.equal(rNoHud.errorCode, "hud_not_visible");
    assert.equal(rNoHud.checks.hud_visibility.last_activity_present_diagnostic_only, true, "last_activity alone must NOT pass HUD visibility");

    // 10. NEGATIVE: Double state change (actionCount += 2) -> MUST FAIL single-transition check!
    spawned[0].checked = false;
    spawned[0].actionCount = 0;
    onDispatchHook = async (child, payload) => {
      child.checked = payload.targetChecked;
      child.actionCount += 2;
    };
    const rDoubleAction = await harness.runStandardCheckboxCheck();
    onDispatchHook = null;
    assert.equal(rDoubleAction.ok, false);
    assert.equal(rDoubleAction.errorCode, "checkbox_single_transition_failed");
    assert.equal(rDoubleAction.checks.checkbox_state.action_count_delta, 2);

    // 11. Graceful shutdown (P1-1): sends target:shutdown and waits grace period WITHOUT calling proc.kill()!
    const stopRes = await harness.stopControlledTarget("normal_end");
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.graceful, true);
    assert.equal(spawned[0].killSignals.length, 0, "normal graceful shutdown must not force-kill child");
    assert.ok(spawned[0].sentMessages.some((m) => m.type === "target:shutdown"));

    // 12. Missing HUD/cursor observers -> marked 'unverified' and CANNOT pass!
    const noObserversHarness = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      controlProcessPid: CONTROL_PID,
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 0,
      spawnImpl: (_exe, _args, opts) => {
        const child = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin);
        spawned.push(child);
        return child;
      },
      focusProbe: {
        captureBefore: async () => focusBefore,
        captureAfter: async () => focusAfter,
      },
      // Intentionally omit hudObserver and cursorSampler!
      controllerDeps: {
        screen: makeFakeScreen(),
        backendOverride: mockBackend,
      },
    });
    try {
      waitForInDispatchSample = false;
      noObserversHarness.setMasterEnabled(true);
      await noObserversHarness.launchControlledTarget();
      const unvRes = await noObserversHarness.runStandardCheckboxCheck();
      assert.equal(unvRes.ok, false);
      assert.equal(unvRes.verified, false);
      assert.equal(unvRes.errorCode, "acceptance_evidence_unverified");
      assert.equal(unvRes.checks.hud_visibility.status, "unverified");
      assert.equal(unvRes.checks.cursor_displacement.status, "unverified");
    } finally {
      waitForInDispatchSample = true;
      await noObserversHarness.dispose();
    }

    assert.equal(mouseOrKeyCalls, 0, "harness must never fall back to mouse/keyboard simulation");
  } finally {
    await harness.dispose();
  }
});

// ---- Helper to build an isolated headless acceptance fixture for strict negative-case regression tests ----
async function createStrictNegativeFixture(overrides = {}) {
  const CONTROL_PID = 7100;
  let nextPid = 91000;
  let fakeNow = 20000;
  let cursorPoint = { x: 300, y: 400 };
  let dispatchPending = false;
  let releasePendingDispatch = null;
  const fgWindow = { pid: CONTROL_PID, app_name: "FlopsDev", title: "Control" };
  let childRef = null;

  const defaultHudState = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
  let currentHudState = { ...defaultHudState };

  const defaultFocusBefore = {
    observed: true,
    windowHasFocus: true,
    inputFocused: true,
    selectionStart: 2,
    selectionEnd: 6,
  };
  const defaultFocusAfter = {
    observed: true,
    windowHasFocus: true,
    inputFocused: true,
    selectionStart: 2,
    selectionEnd: 6,
    windowBlurCount: 0,
    inputBlurCount: 0,
    documentVisibilityChanges: 0,
  };

  const focusBefore = overrides.focusBefore ?? defaultFocusBefore;
  const focusAfter = overrides.focusAfter ?? defaultFocusAfter;

  const mockBackend = {
    getStatus: () => ({
      nativeAvailable: true,
      accessibility: { granted: true, status: "granted" },
      screenRecording: { granted: true, status: "granted" },
      listenerHealthy: true,
      faultListenerLost: false,
      cooldownRemainingMs: 0,
      controlEpoch: 1,
      foregroundWindow: fgWindow,
      cursor: cursorPoint,
    }),
    startMonitor: async () => ({ ok: true, listenerHealthy: true }),
    stopMonitor: async () => ({ ok: true }),
    getForegroundWindow: async () => fgWindow,
    cancelActive: async () => ({ ok: true, releasedInputs: [] }),
    emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
    setCheckboxState: async (payload) => {
      if (typeof overrides.onSetCheckboxState === "function") {
        await overrides.onSetCheckboxState({
          child: childRef,
          payload,
          advanceNow: (ms) => { fakeNow += ms; },
          waitForInDispatchSample: async () => {
            dispatchPending = true;
            await new Promise((resolve) => {
              const keepAlive = setTimeout(resolve, 200);
              releasePendingDispatch = () => {
                clearTimeout(keepAlive);
                resolve();
              };
            });
            dispatchPending = false;
            releasePendingDispatch = null;
          },
        });
      } else {
        dispatchPending = true;
        await new Promise((resolve) => {
          const keepAlive = setTimeout(resolve, 200);
          releasePendingDispatch = () => {
            clearTimeout(keepAlive);
            resolve();
          };
        });
        dispatchPending = false;
        releasePendingDispatch = null;
      }
      if (childRef) {
        childRef.checked = payload.targetChecked;
        childRef.actionCount += 1;
      }
      if (overrides.hudAfterDispatch) {
        currentHudState = { ...overrides.hudAfterDispatch };
      } else if (!overrides.preserveStaleHud) {
        currentHudState = { ...defaultHudState };
      }
      const resolvedPointerObs = Object.prototype.hasOwnProperty.call(overrides, "pointerObservation")
        ? overrides.pointerObservation
        : makeValidZeroPointerObservation();
      return {
        ok: true,
        dispatched: true,
        changed: true,
        alreadyInTargetState: false,
        actualChecked: payload.targetChecked,
        expectedChecked: payload.expectedChecked,
        targetChecked: payload.targetChecked,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "verified",
        ...(resolvedPointerObs !== undefined ? { pointerObservation: resolvedPointerObs } : {}),
      };
    },
    destroy: () => {},
  };

  const defaultHudObserver = {
    resetRun: async () => {
      currentHudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
    },
    getVisibilitySnapshot: async () => currentHudState,
  };

  const defaultCursorSampler = () => {
    if (dispatchPending && typeof releasePendingDispatch === "function") {
      const done = releasePendingDispatch;
      releasePendingDispatch = null;
      setImmediate(done);
    }
    return cursorPoint;
  };

  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    controlProcessPid: CONTROL_PID,
    now: () => fakeNow,
    sleepImpl: async (ms) => {
      fakeNow += ms;
      await new Promise((r) => setTimeout(r, Math.min(ms, 30)));
    },
    settleCountdownMs: 0,
    maxCooldownWaitMs: 100,
    countdownPollIntervalMs: 10,
    postDispatchBlurSettleMs: overrides.postDispatchBlurSettleMs ?? 20,
    cursorPollIntervalMs: overrides.cursorPollIntervalMs ?? 5,
    ...(overrides.maxCursorSampleGapMs !== undefined ? { maxCursorSampleGapMs: overrides.maxCursorSampleGapMs } : {}),
    spawnImpl: (_exe, _args, opts) => {
      childRef = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin, overrides.childOpts || {});
      return childRef;
    },
    focusProbe: overrides.focusProbe ?? {
      captureBefore: async () => focusBefore,
      captureAfter: async () => focusAfter,
      getLiveState: async () => focusAfter,
    },
    hudObserver: Object.prototype.hasOwnProperty.call(overrides, "hudObserver") ? overrides.hudObserver : defaultHudObserver,
    cursorSampler: Object.prototype.hasOwnProperty.call(overrides, "cursorSampler")
      ? () => overrides.cursorSampler({
          isDispatchPending: () => dispatchPending,
          releaseDispatch: () => {
            if (typeof releasePendingDispatch === "function") {
              const done = releasePendingDispatch;
              releasePendingDispatch = null;
              setImmediate(done);
            }
          },
          advanceNow: (ms) => { fakeNow += ms; },
        })
      : defaultCursorSampler,
    controllerDeps: {
      screen: makeFakeScreen(),
      backendOverride: mockBackend,
    },
  });

  harness.setMasterEnabled(true);
  const launchRes = await harness.launchControlledTarget();
  assert.equal(launchRes.ok, true);
  return { harness, getChild: () => childRef };
}

test("Strict negative 1 (target_non_activation): missing or non-boolean activation telemetry must be unverified and fail acceptance", async () => {
  const { harness: hOmit } = await createStrictNegativeFixture({
    childOpts: { omitNonActivationFields: true, corruptActivationOnlyAfterPreRead: true },
  });
  try {
    const res = await hOmit.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.target_non_activation.status, "unverified");
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await hOmit.dispose();
  }

  const { harness: hBadType } = await createStrictNegativeFixture({
    childOpts: {
      selfBecameFrontmost: false,
      selfBecameActive: "false",
      anyWindowBecameKeyOrMain: null,
      corruptActivationOnlyAfterPreRead: true,
    },
  });
  try {
    const res = await hBadType.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.target_non_activation.status, "unverified");
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await hBadType.dispose();
  }

  const { harness: hActivated } = await createStrictNegativeFixture({
    childOpts: { selfBecameFrontmost: true, selfBecameActive: false, anyWindowBecameKeyOrMain: false },
  });
  try {
    const res = await hActivated.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.target_non_activation.status, "failed");
    assert.equal(res.errorCode, "target_window_activated");
  } finally {
    await hActivated.dispose();
  }
});

test("Strict negative 2 (HUD resetRun): async rejection, sync throw, or missing resetRun must fail HUD check and never reuse stale previous-run state", async () => {
  const staleSnapshot = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
  const badObservers = [
    {
      name: "async_reject",
      observer: {
        resetRun: async () => Promise.reject(new Error("hud_reset_ipc_rejected")),
        getVisibilitySnapshot: async () => staleSnapshot,
      },
    },
    {
      name: "sync_throw",
      observer: {
        resetRun: () => { throw new Error("hud_reset_sync_boom"); },
        getVisibilitySnapshot: async () => staleSnapshot,
      },
    },
    {
      name: "missing_resetRun",
      observer: {
        getVisibilitySnapshot: async () => staleSnapshot,
      },
    },
  ];

  for (const { name, observer } of badObservers) {
    const { harness } = await createStrictNegativeFixture({
      preserveStaleHud: true,
      hudObserver: observer,
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${name}: must not pass when resetRun fails or is missing`);
      assert.equal(res.verified, false, `${name}: verified must be false`);
      assert.equal(res.checks.hud_visibility.status, "unverified", `${name}: hud_visibility must be unverified`);
      assert.equal(res.checks.hud_visibility.reset_succeeded, false, `${name}: must record reset_succeeded=false`);
      assert.equal(res.errorCode, "acceptance_evidence_unverified", `${name}: errorCode must be acceptance_evidence_unverified`);
    } finally {
      await harness.dispose();
    }
  }
});

test("Strict negative 3 (HUD labelMatched): missing/undefined or non-boolean labelMatched must be unverified (strict labelMatched === true required)", async () => {
  const { harness } = await createStrictNegativeFixture({
    hudAfterDispatch: { observed: true, shownDuringRun: true, windowVisible: true }, // labelMatched omitted!
  });
  try {
    const res = await harness.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.hud_visibility.status, "unverified");
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await harness.dispose();
  }
});

test("Strict negative 4 (focus strict integers): missing/NaN/negative documentVisibilityChanges, blur counts, or inverted selection must be unverified (never coerced to 0)", async () => {
  const badFocusCases = [
    {
      name: "missing_documentVisibilityChanges",
      focusAfter: {
        observed: true,
        windowHasFocus: true,
        inputFocused: true,
        selectionStart: 2,
        selectionEnd: 6,
        windowBlurCount: 0,
        inputBlurCount: 0,
        // documentVisibilityChanges intentionally omitted!
      },
    },
    {
      name: "nan_documentVisibilityChanges",
      focusAfter: {
        observed: true,
        windowHasFocus: true,
        inputFocused: true,
        selectionStart: 2,
        selectionEnd: 6,
        windowBlurCount: 0,
        inputBlurCount: 0,
        documentVisibilityChanges: Number.NaN,
      },
    },
    {
      name: "negative_windowBlurCount",
      focusAfter: {
        observed: true,
        windowHasFocus: true,
        inputFocused: true,
        selectionStart: 2,
        selectionEnd: 6,
        windowBlurCount: -1,
        inputBlurCount: 0,
        documentVisibilityChanges: 0,
      },
    },
    {
      name: "inverted_selection_range",
      focusAfter: {
        observed: true,
        windowHasFocus: true,
        inputFocused: true,
        selectionStart: 6,
        selectionEnd: 2,
        windowBlurCount: 0,
        inputBlurCount: 0,
        documentVisibilityChanges: 0,
      },
    },
  ];

  for (const { name, focusAfter } of badFocusCases) {
    const { harness } = await createStrictNegativeFixture({
      focusAfter,
      focusProbe: {
        captureBefore: async () => ({
          observed: true,
          windowHasFocus: true,
          inputFocused: true,
          selectionStart: 2,
          selectionEnd: 6,
        }),
        captureAfter: async () => focusAfter,
        getLiveState: async () => ({
          observed: true,
          windowHasFocus: true,
          inputFocused: true,
          selectionStart: 2,
          selectionEnd: 6,
          windowBlurCount: 0,
          inputBlurCount: 0,
          documentVisibilityChanges: 0,
        }),
      },
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${name}: must not pass`);
      assert.equal(res.verified, false, `${name}: verified must be false`);
      assert.equal(res.checks.keyboard_focus.status, "unverified", `${name}: keyboard_focus must be unverified`);
      assert.equal(res.errorCode, "acceptance_evidence_unverified", `${name}: errorCode must be acceptance_evidence_unverified`);
    } finally {
      await harness.dispose();
    }
  }
});

test("Strict negative 5 (cursor phased sampling): zero in_dispatch samples cannot be spoofed by pre/post samples during postDispatchBlurSettleMs", async () => {
  const { harness } = await createStrictNegativeFixture({
    postDispatchBlurSettleMs: 30,
    cursorPollIntervalMs: 5,
    // Resolves immediately without waiting -> 0 samples captured while experimentalSetCheckboxState is unsettled!
    onSetCheckboxState: async () => {},
  });
  try {
    const res = await harness.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.cursor_displacement.status, "unverified");
    assert.equal(res.checks.cursor_displacement.reason, "missing_in_dispatch_cursor_sample");
    assert.equal(res.checks.cursor_displacement.phase_counts.in_dispatch, 0);
    assert.ok(res.checks.cursor_displacement.phase_counts.pre >= 1);
    assert.ok(res.checks.cursor_displacement.phase_counts.post >= 1);
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await harness.dispose();
  }
});

test("Strict negative 6 (cursor sampler throw): throwing during in_dispatch sampling must mark cursor_displacement unverified", async () => {
  let inDispatchCalls = 0;
  const { harness } = await createStrictNegativeFixture({
    cursorSampler: ({ isDispatchPending, releaseDispatch }) => {
      if (isDispatchPending()) {
        inDispatchCalls += 1;
        if (inDispatchCalls === 1) {
          throw new Error("transient_cursor_query_failure");
        }
        if (inDispatchCalls >= 2) {
          releaseDispatch();
        }
      }
      return { x: 300, y: 400 };
    },
  });
  try {
    const res = await harness.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.cursor_displacement.status, "unverified");
    assert.equal(res.checks.cursor_displacement.reason, "cursor_sampler_error_or_invalid_sample");
    assert.ok(res.checks.cursor_displacement.sample_error_count >= 1);
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await harness.dispose();
  }
});

test("Strict negative 7 (cursor sampler NaN / null): non-finite or non-numeric coordinates during sampling must mark cursor_displacement unverified", async () => {
  for (const badPoint of [{ x: Number.NaN, y: 400 }, { x: null, y: 400 }]) {
    let inDispatchCalls = 0;
    const { harness } = await createStrictNegativeFixture({
      cursorSampler: ({ isDispatchPending, releaseDispatch }) => {
        if (isDispatchPending()) {
          inDispatchCalls += 1;
          if (inDispatchCalls === 1) {
            return badPoint;
          }
          if (inDispatchCalls >= 2) {
            releaseDispatch();
          }
        }
        return { x: 300, y: 400 };
      },
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false);
      assert.equal(res.verified, false);
      assert.equal(res.checks.cursor_displacement.status, "unverified");
      assert.equal(res.checks.cursor_displacement.reason, "cursor_sampler_error_or_invalid_sample");
      assert.ok(res.checks.cursor_displacement.sample_error_count >= 1);
      assert.equal(res.errorCode, "acceptance_evidence_unverified");
    } finally {
      await harness.dispose();
    }
  }
});

test("Strict negative 8 (cursor sampling gap): time hole exceeding maxCursorSampleGapMs must mark cursor_displacement unverified", async () => {
  let inDispatchCalls = 0;
  const { harness } = await createStrictNegativeFixture({
    maxCursorSampleGapMs: 50,
    cursorSampler: ({ isDispatchPending, releaseDispatch, advanceNow }) => {
      if (isDispatchPending()) {
        inDispatchCalls += 1;
        if (inDispatchCalls === 1) {
          advanceNow(180); // simulate 180ms sampling hole before first in_dispatch sample
          releaseDispatch();
        }
      }
      return { x: 300, y: 400 };
    },
  });
  try {
    const res = await harness.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.checks.cursor_displacement.status, "unverified");
    assert.equal(res.checks.cursor_displacement.reason, "cursor_sampling_gap_detected");
    assert.ok(res.checks.cursor_displacement.max_sample_gap_ms > 50);
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await harness.dispose();
  }
});

test("Bounded NDJSON v1 protocol hardening & Windows 2001/FlopsTarget_NormalCheckbox compatibility", async () => {
  // 1. Oversize line (> MAX_NDJSON_LINE_BYTES) rejected before buffering unboundedly
  const oversizeErrors = [];
  const parser = createBoundedNdjsonParser({
    maxLineBytes: 512,
    onMessage: () => assert.fail("oversize line must never emit parsed message"),
    onProtocolError: (err) => oversizeErrors.push(err),
  });
  parser.push(Buffer.alloc(600, "a"));
  assert.equal(oversizeErrors.length, 1);
  assert.equal(oversizeErrors[0].code, "protocol_line_too_long");

  // 2. Disallowed parent-to-target action command rejected by encoder
  assert.throws(() => encodeParentFrame({ type: "target:click", x: 10, y: 20 }), /Disallowed parent-to-target/);

  // 3. Malformed JSON from child during handshake fails cleanly with controlled_target_protocol_error
  let nextPid = 95000;
  const badHarness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin, {
      rawStdoutOnReady: "{not-valid-json\n",
    }),
    controllerDeps: { screen: makeFakeScreen() },
  });
  try {
    const badRes = await badHarness.launchControlledTarget();
    assert.equal(badRes.ok, false);
    assert.equal(badRes.errorCode, "controlled_target_protocol_error");
  } finally {
    await badHarness.dispose();
  }

  // 4. Windows profile requires positive windowNativeHandle (HWND) and pins numeric control 2001 + FlopsTarget_NormalCheckbox
  const winMissingHwnd = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "win32",
    spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32, {
      platform: "win32",
      windowNativeHandle: 0,
    }),
    controllerDeps: { screen: makeFakeScreen() },
  });
  try {
    const rMissing = await winMissingHwnd.launchControlledTarget();
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.errorCode, "controlled_target_verification_failed");
  } finally {
    await winMissingHwnd.dispose();
  }

  let capturedWinPayload = null;
  let winDispatchPending = false;
  let releaseWinDispatch = null;
  let winChild = null;
  let winHudSnap = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
  const winFg = { pid: 7200, app_name: "FlopsDev", title: "Control" };
  const winBackend = {
    getStatus: () => ({
      nativeAvailable: true,
      accessibility: { granted: true, status: "granted" },
      screenRecording: { granted: true, status: "granted" },
      listenerHealthy: true,
      faultListenerLost: false,
      cooldownRemainingMs: 0,
      controlEpoch: 1,
      foregroundWindow: winFg,
      cursor: { x: 100, y: 100 },
    }),
    startMonitor: async () => ({ ok: true, listenerHealthy: true }),
    stopMonitor: async () => ({ ok: true }),
    getForegroundWindow: async () => winFg,
    cancelActive: async () => ({ ok: true, releasedInputs: [] }),
    emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
    setCheckboxState: async (payload) => {
      capturedWinPayload = payload;
      winHudSnap = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
      winDispatchPending = true;
      await new Promise((resolve) => {
        const keepAlive = setTimeout(resolve, 200);
        releaseWinDispatch = () => {
          clearTimeout(keepAlive);
          resolve();
        };
      });
      winDispatchPending = false;
      releaseWinDispatch = null;
      winChild.checked = payload.targetChecked;
      winChild.actionCount += 1;
      return {
        ok: true,
        dispatched: true,
        changed: true,
        alreadyInTargetState: false,
        actualChecked: true,
        expectedChecked: false,
        targetChecked: true,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "verified",
        pointerObservation: makeValidZeroPointerObservation(),
      };
    },
    destroy: () => {},
  };

  const winHarness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "win32",
    controlProcessPid: 7200,
    settleCountdownMs: 0,
    postDispatchBlurSettleMs: 15,
    cursorPollIntervalMs: 5,
    spawnImpl: (_exe, _args, opts) => {
      winChild = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32, {
        platform: "win32",
        windowNativeHandle: 196942,
      });
      return winChild;
    },
    focusProbe: {
      captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 3 }),
      captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 3, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
    },
    hudObserver: {
      resetRun: async () => { winHudSnap = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false }; },
      getVisibilitySnapshot: async () => winHudSnap,
    },
    cursorSampler: () => {
      if (winDispatchPending && typeof releaseWinDispatch === "function") {
        const done = releaseWinDispatch;
        releaseWinDispatch = null;
        setImmediate(done);
      }
      return { x: 100, y: 100 };
    },
    controllerDeps: { screen: makeFakeScreen(), backendOverride: winBackend },
  });
  try {
    winHarness.setMasterEnabled(true);
    const launchRes = await winHarness.launchControlledTarget();
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.window_native_handle, 196942);
    assert.equal(launchRes.element_identifier, "2001");
    assert.equal(launchRes.element_title, "FlopsTarget_NormalCheckbox");
    const runRes = await winHarness.runStandardCheckboxCheck();
    assert.equal(runRes.ok, true);
    assert.equal(runRes.verified, true);
    assert.equal(capturedWinPayload.window_native_handle, 196942);
    assert.equal(capturedWinPayload.element_identifier, "2001");
    assert.equal(capturedWinPayload.element_title, "FlopsTarget_NormalCheckbox");
    assert.equal(capturedWinPayload.window_identifier, "");
  } finally {
    await winHarness.dispose();
  }
});

test("Host-injected controller isolation: never mutates real switch/settings or destroys host controller", async () => {
  const CONTROL_PID = 7300;
  let hostEnabled = false;
  let setEnabledCalls = 0;
  let destroyCalls = 0;
  let cancelCalls = 0;
  let execCalls = 0;
  let childRef = null;
  let dispatchPending = false;
  let releaseDispatch = null;
  let hudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };

  const injectedHostController = {
    getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
    getStateSnapshot: () => ({
      enabled: hostEnabled,
      frame_generation: "gen-host-1",
      control_epoch: 1,
      cooldown_remaining_ms: 0,
      foreground_window: { pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" },
      last_activity: execCalls > 0 ? { command: "experimental_set_checkbox" } : null,
    }),
    setEnabled: () => {
      setEnabledCalls += 1;
      throw new Error("Harness MUST NEVER call setEnabled on injected hostController!");
    },
    destroy: () => {
      destroyCalls += 1;
      throw new Error("Harness MUST NEVER call destroy on injected hostController!");
    },
    cancelActiveInput: async () => {
      cancelCalls += 1;
      return { ok: true, released_inputs: [] };
    },
    experimentalSetCheckboxState: async (args) => {
      execCalls += 1;
      hudState = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
      dispatchPending = true;
      await new Promise((resolve) => {
        const keepAlive = setTimeout(resolve, 200);
        releaseDispatch = () => {
          clearTimeout(keepAlive);
          resolve();
        };
      });
      dispatchPending = false;
      releaseDispatch = null;
      childRef.checked = args.target_checked;
      childRef.actionCount += 1;
      return {
        ok: true,
        dispatched: true,
        changed: true,
        actual_checked: true,
        side_effect_possible: true,
        retry_safe: false,
        foreground_changed: false,
        pointerObservation: makeValidZeroPointerObservation(),
      };
    },
  };

  let nextPid = 96000;
  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    controlProcessPid: CONTROL_PID,
    hostController: injectedHostController,
    foregroundWindowSampler: async () => ({ pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" }),
    settleCountdownMs: 0,
    postDispatchBlurSettleMs: 15,
    cursorPollIntervalMs: 5,
    spawnImpl: (_exe, _args, opts) => {
      childRef = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin);
      return childRef;
    },
    focusProbe: {
      captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 1, selectionEnd: 4 }),
      captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 1, selectionEnd: 4, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
    },
    hudObserver: {
      resetRun: async () => { hudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false }; },
      getVisibilitySnapshot: async () => hudState,
    },
    cursorSampler: () => {
      if (dispatchPending && typeof releaseDispatch === "function") {
        const done = releaseDispatch;
        releaseDispatch = null;
        setImmediate(done);
      }
      return { x: 200, y: 200 };
    },
  });

  // 1. Harness refuses to mutate host master switch
  const switchAttempt = harness.setMasterEnabled(true);
  assert.equal(switchAttempt.ok, false);
  assert.equal(switchAttempt.errorCode, "host_controller_switch_read_only");
  assert.equal(setEnabledCalls, 0);

  // 2. While host switch is OFF, acceptance run is refused (never auto-enables)
  const launchRes = await harness.launchControlledTarget();
  assert.equal(launchRes.ok, true);
  const offRes = await harness.runStandardCheckboxCheck();
  assert.equal(offRes.ok, false);
  assert.equal(offRes.errorCode, "computer_use_not_enabled");
  assert.equal(execCalls, 0);

  // 3. User toggles official switch ON in host -> acceptance runs cleanly via injected hostController
  hostEnabled = true;
  const passRes = await harness.runStandardCheckboxCheck();
  assert.equal(passRes.ok, true);
  assert.equal(passRes.verified, true);
  assert.equal(execCalls, 1);

  // 4. Emergency stop cancels in-flight input WITHOUT mutating host switch or destroying host
  await harness.emergencyStop();
  assert.equal(cancelCalls, 1);
  assert.equal(setEnabledCalls, 0);
  assert.equal(destroyCalls, 0);

  // 5. Dispose stops controlled target WITHOUT destroying hostController
  const disposeRes = await harness.dispose();
  assert.equal(disposeRes.ok, true);
  assert.equal(disposeRes.host_controller_preserved, true);
  assert.equal(setEnabledCalls, 0);
  assert.equal(destroyCalls, 0);
});

test("Real JS <-> compiled Swift TargetProtocol.swift pure-CLI stdin/stdout bounded NDJSON pipe test (NO AppKit/GUI/AX)", async (t) => {
  const pipeBin = process.env.FLOPS_PIPE_TEST_BIN || "";
  if (!pipeBin) {
    t.skip("Set FLOPS_PIPE_TEST_BIN to the out-of-tree compiled PipeTestMain.swift + TargetProtocol.swift pure-Foundation binary to run real JS<->Swift pipe verification.");
    return;
  }
  assert.equal(fs.existsSync(pipeBin), true, `FLOPS_PIPE_TEST_BIN does not exist: ${pipeBin}`);

  // 1. Full harnessCore launch in trusted headless_pipe_test mode -> real compiled Swift target:ready handshake -> graceful shutdown -> exit(0)
  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    selftestPipeDoubleMode: true,
    targetExecutablePath: pipeBin,
    spawnImpl: (exe, args, opts) => spawn(exe, args, opts),
    controllerDeps: { screen: makeFakeScreen() },
  });
  try {
    const launchRes = await harness.launchControlledTarget();
    assert.equal(launchRes.ok, true, `Swift pipe handshake failed: ${launchRes.error || launchRes.errorCode}`);
    assert.equal(launchRes.protocol_version, PROTOCOL_VERSION);
    assert.equal(launchRes.target_kind, MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST);
    assert.equal(launchRes.window_number, 0);
    assert.equal(launchRes.window_title, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.windowTitle);
    assert.equal(launchRes.window_identifier, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.windowIdentifier);
    assert.equal(launchRes.element_identifier, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.elementIdentifier);
    assert.equal(launchRes.element_title, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.elementTitle);
    assert.equal(launchRes.non_activating, true);
    assert.equal(launchRes.initial_checked, false);

    // Attempting to run checkbox acceptance dispatch against selftest double MUST refuse with zero dispatch!
    harness.setMasterEnabled(true);
    const dispatchAttempt = await harness.runStandardCheckboxCheck();
    assert.equal(dispatchAttempt.ok, false);
    assert.equal(dispatchAttempt.dispatched, false);
    assert.equal(dispatchAttempt.errorCode, "selftest_double_dispatch_forbidden");

    const stopRes = await harness.stopControlledTarget("pipe_protocol_verified");
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.graceful, true);
  } finally {
    await harness.dispose();
  }

  // 2. Direct real-pipe verification: paired target:read-state -> target:state, disallowed command rejection, boolean version rejection, broken stdout pipe, and stdin EOF graceful exit
  async function runDirectSwiftPipe(onReadyAction, { includeSelftestFlag = true } = {}) {
    const sessionId = "11112222333344445555666677778888";
    const nonce = "aaaabbbbccccddddeeeeffff00001111";
    const handshakeToken = "99998888777766665555444433332222";
    const childEnv = {
      ...process.env,
      [ENV_KEYS.ACCEPTANCE_FLAG]: "1",
      [ENV_KEYS.PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
      [ENV_KEYS.SESSION_ID]: sessionId,
      [ENV_KEYS.NONCE]: nonce,
      [ENV_KEYS.HANDSHAKE_TOKEN]: handshakeToken,
      [ENV_KEYS.SCENARIO_ID]: FIXED_SCENARIO_ID,
      [ENV_KEYS.MAX_LIFETIME_MS]: "15000",
      [ENV_KEYS.USER_DATA_DIR]: "/Users/dev/.flops-acceptance-direct-pipe-isolated",
      [ENV_KEYS.DISABLE_RESUME]: "1",
    };
    if (includeSelftestFlag) {
      childEnv[ENV_KEYS.SELFTEST_DOUBLE] = "1";
    } else {
      delete childEnv[ENV_KEYS.SELFTEST_DOUBLE];
    }
    const child = spawn(pipeBin, [], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const frames = [];
    const protocolErrors = [];
    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, sig) => resolve({ code, sig }));
    });
    const parser = createBoundedNdjsonParser({
      onMessage: (msg) => {
        frames.push(msg);
        if (msg.type === "target:ready") {
          onReadyAction?.({ child, sessionId, nonce, ready: msg });
        }
      },
      onProtocolError: (err) => protocolErrors.push(err),
    });
    child.stdout.on("data", (c) => parser.push(c));
    child.stdout.on("end", () => parser.end());
    const exitInfo = await exitPromise;
    return { frames, protocolErrors, exitInfo, pid: child.pid };
  }

  // 2a. Paired read-state + graceful shutdown
  const rPaired = await runDirectSwiftPipe(({ child, sessionId, nonce }) => {
    child.stdin.write(encodeParentFrame({ type: "target:read-state", sessionId, nonce, reqId: "req-42" }));
    child.stdin.end(encodeParentFrame({ type: "target:shutdown", sessionId, nonce, reason: "paired_done" }));
  });
  assert.equal(rPaired.protocolErrors.length, 0);
  assert.equal(rPaired.exitInfo.code, 0);
  assert.equal(rPaired.frames.map((f) => f.type).join(","), "target:ready,target:state,target:bye");
  assert.equal(rPaired.frames[1].reqId, "req-42");
  assert.equal(rPaired.frames[1].pid, rPaired.pid);
  assert.equal(rPaired.frames[1].checked, false);
  assert.equal(rPaired.frames[1].actionCount, 0);
  assert.equal(rPaired.frames[1].selfBecameFrontmost, false);
  assert.equal(rPaired.frames[1].selfBecameActive, false);
  assert.equal(rPaired.frames[1].anyWindowBecameKeyOrMain, false);

  // 2b. Disallowed action command ("target:click") -> Swift rejects cleanly with protocol_error bye & exit(0)
  const rBadCmd = await runDirectSwiftPipe(({ child, sessionId, nonce }) => {
    child.stdin.write(`${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, type: "target:click", sessionId, nonce })}\n`);
  });
  assert.equal(rBadCmd.protocolErrors.length, 0);
  assert.equal(rBadCmd.exitInfo.code, 0);
  assert.equal(rBadCmd.frames[rBadCmd.frames.length - 1].type, "target:bye");
  assert.match(rBadCmd.frames[rBadCmd.frames.length - 1].reason, /protocol_error:disallowedType/);

  // 2c. Oversize line (> 16 KiB) -> Swift rejects cleanly with protocol_line_too_long bye & exit(0)
  const rOversize = await runDirectSwiftPipe(({ child }) => {
    child.stdin.write(`${"x".repeat(MAX_NDJSON_LINE_BYTES + 64)}\n`);
  });
  assert.equal(rOversize.protocolErrors.length, 0);
  assert.equal(rOversize.exitInfo.code, 0);
  assert.equal(rOversize.frames[rOversize.frames.length - 1].type, "target:bye");
  assert.equal(rOversize.frames[rOversize.frames.length - 1].reason, "protocol_line_too_long");

  // 2d. Stdin EOF without shutdown -> Swift exits gracefully with stdin_eof bye & exit(0)
  const rEof = await runDirectSwiftPipe(({ child }) => {
    child.stdin.end();
  });
  assert.equal(rEof.protocolErrors.length, 0);
  assert.equal(rEof.exitInfo.code, 0);
  assert.equal(rEof.frames[rEof.frames.length - 1].type, "target:bye");
  assert.equal(rEof.frames[rEof.frames.length - 1].reason, "stdin_eof");

  // 2e. Boolean protocolVersion: true MUST NOT be mistaken as integer 1 by Swift JSONSerialization!
  const rBoolVer = await runDirectSwiftPipe(({ child, sessionId, nonce }) => {
    child.stdin.write(`${JSON.stringify({ protocolVersion: true, type: "target:read-state", sessionId, nonce, reqId: "bool-1" })}\n`);
  });
  assert.equal(rBoolVer.protocolErrors.length, 0);
  assert.equal(rBoolVer.exitInfo.code, 0);
  assert.equal(rBoolVer.frames[rBoolVer.frames.length - 1].type, "target:bye");
  assert.equal(rBoolVer.frames[rBoolVer.frames.length - 1].reason, "protocol_error:versionMismatch");

  // 2f. Pure-CLI selftest double WITHOUT FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1 MUST refuse to start (exit 3, zero target:ready)
  const rMissingFlag = await runDirectSwiftPipe(null, { includeSelftestFlag: false });
  assert.equal(rMissingFlag.exitInfo.code, 3);
  assert.equal(rMissingFlag.frames.length, 0);

  // 2g. Broken stdout pipe (parent destroys stdout before requesting read-state) -> Swift exits cleanly without hanging or SIGPIPE crash
  const rBrokenPipe = await runDirectSwiftPipe(({ child, sessionId, nonce }) => {
    child.stdout.destroy();
    child.stdin.write(encodeParentFrame({ type: "target:read-state", sessionId, nonce, reqId: "broken-1" }));
  });
  assert.equal(rBrokenPipe.exitInfo.code, 0);
  assert.equal(rBrokenPipe.exitInfo.sig, null);
});

test("Pre-audit negative 1 (dispose/stop before handshake): dispose() or stopControlledTarget() before target:ready must reject late ready and gracefully close child", async () => {
  // 1a. dispose() called while launchControlledTarget() is still waiting for target:ready
  let childA = null;
  let nextPid = 97000;
  const harnessA = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    shutdownGraceMs: 250,
    spawnImpl: (_exe, _args, opts) => {
      childA = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin, {
        readyDelayMs: 40,
        shutdownDelayMs: 10,
      });
      return childA;
    },
    controllerDeps: { screen: makeFakeScreen() },
  });

  const pLaunchA = harnessA.launchControlledTarget();
  // Trigger dispose BEFORE readyDelayMs (40ms) elapses!
  const pDisposeA = harnessA.dispose();
  const [launchResA, disposeResA] = await Promise.all([pLaunchA, pDisposeA]);
  // Even after waiting past readyDelayMs, no late ready may bind a zombie target
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(launchResA.ok, false, "launch must fail when harness is disposed before target:ready");
  assert.equal(disposeResA.ok, true);
  assert.equal(disposeResA.target_stop.stopped, true, "dispose must stop in-flight launching child");
  assert.equal(disposeResA.target_stop.graceful, true, "in-flight launching child must exit gracefully");
  assert.equal(childA.killed, true, "in-flight child must be exited, not left orphaned");
  assert.equal(childA.killSignals.length, 0, "must use graceful target:shutdown, not force kill");
  assert.ok(childA.sentMessages.some((m) => m.type === "target:shutdown"), "must send target:shutdown to in-flight child");
  assert.equal(harnessA.getStatus().controlled_target.alive, false, "disposed harness must never bind late target:ready");

  // 1b. stopControlledTarget() called before target:ready arrives
  let childB = null;
  const harnessB = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    shutdownGraceMs: 250,
    spawnImpl: (_exe, _args, opts) => {
      childB = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin, {
        readyDelayMs: 40,
        shutdownDelayMs: 10,
      });
      return childB;
    },
    controllerDeps: { screen: makeFakeScreen() },
  });
  try {
    const pLaunchB = harnessB.launchControlledTarget();
    const pStopB = harnessB.stopControlledTarget("user_cancelled_launch");
    const [launchResB, stopResB] = await Promise.all([pLaunchB, pStopB]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(launchResB.ok, false, "launch must fail when stopped before target:ready");
    assert.equal(stopResB.ok, true);
    assert.equal(stopResB.stopped, true);
    assert.equal(childB.killed, true);
    assert.equal(harnessB.getStatus().controlled_target.alive, false);
  } finally {
    await harnessB.dispose();
  }
});

test("Pre-audit negative 2 (strict pre-read invariants): missing disabled (not === false) or non-zero/missing initial actionCount must refuse before dispatch", async () => {
  const cases = [
    { name: "missing_disabled", childOpts: { omitDisabled: true } },
    { name: "nonzero_initial_action_count", childOpts: { stateReplyActionCount: 1 } },
    { name: "missing_initial_action_count", childOpts: { omitActionCount: true } },
  ];

  for (const { name, childOpts } of cases) {
    let execCalls = 0;
    const { harness } = await createStrictNegativeFixture({
      childOpts,
      onSetCheckboxState: async () => {
        execCalls += 1;
      },
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${name}: must refuse`);
      assert.equal(res.dispatched, false, `${name}: must refuse BEFORE dispatch`);
      assert.equal(execCalls, 0, `${name}: backend must NOT be called`);
    } finally {
      await harness.dispose();
    }
  }
});

test("Pre-audit negative 3 (same-sync-stack recheck after resetRun): target disconnect during async hudObserver.resetRun must abort with zero dispatch", async () => {
  let execCalls = 0;
  let childGetter = null;
  const { harness, getChild } = await createStrictNegativeFixture({
    onSetCheckboxState: async () => {
      execCalls += 1;
    },
    hudObserver: {
      resetRun: async () => {
        // Target disconnects while resetRun is awaiting, right before dispatch!
        childGetter().terminate(0);
        await new Promise((r) => setTimeout(r, 5));
      },
      getVisibilitySnapshot: async () => ({ observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true }),
    },
  });
  childGetter = getChild;
  try {
    const res = await harness.runStandardCheckboxCheck();
    assert.equal(res.ok, false);
    assert.equal(res.dispatched, false, "must abort before dispatch when target disconnects during resetRun");
    assert.equal(res.errorCode, "cancelled_by_target_disconnect");
    assert.equal(execCalls, 0, "must never invoke backend after target disconnect");
  } finally {
    await harness.dispose();
  }
});

test("Pre-audit negative 4 (same-sync-stack recheck after resetRun): host switch OFF, new user input, or dispose during async resetRun must abort with zero dispatch", async () => {
  const CONTROL_PID = 7400;
  const scenarios = ["switch_off", "new_user_input", "harness_dispose"];

  for (const scenario of scenarios) {
    let hostEnabled = true;
    let hostEpoch = 1;
    let execCalls = 0;
    let nextPid = 97500;
    let harnessRef = null;

    const hostController = {
      getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
      getStateSnapshot: () => ({
        enabled: hostEnabled,
        frame_generation: "gen-recheck-1",
        control_epoch: hostEpoch,
        cooldown_remaining_ms: 0,
        foreground_window: { pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" },
        last_activity: null,
      }),
      cancelActiveInput: async () => ({ ok: true, released_inputs: [] }),
      experimentalSetCheckboxState: async () => {
        execCalls += 1;
        return { ok: true, dispatched: true, changed: true, actual_checked: true, foreground_changed: false };
      },
    };

    const harness = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      controlProcessPid: CONTROL_PID,
      hostController,
      foregroundWindowSampler: async () => ({ pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" }),
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 10,
      cursorPollIntervalMs: 5,
      spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin),
      focusProbe: {
        captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2 }),
        captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
      },
      hudObserver: {
        resetRun: async () => {
          await new Promise((r) => setTimeout(r, 5));
          if (scenario === "switch_off") hostEnabled = false;
          if (scenario === "new_user_input") hostEpoch += 1;
          if (scenario === "harness_dispose") await harnessRef.dispose();
        },
        getVisibilitySnapshot: async () => ({ observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true }),
      },
      cursorSampler: () => ({ x: 100, y: 100 }),
    });
    harnessRef = harness;

    try {
      const launchRes = await harness.launchControlledTarget();
      assert.equal(launchRes.ok, true);
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${scenario}: must abort before dispatch`);
      assert.equal(res.dispatched, false, `${scenario}: dispatched must be false`);
      assert.equal(execCalls, 0, `${scenario}: experimentalSetCheckboxState must NOT be called`);
      if (scenario === "switch_off") assert.equal(res.errorCode, "cancelled_by_stop");
      if (scenario === "new_user_input") assert.equal(res.errorCode, "cancelled_by_new_user_input");
      if (scenario === "harness_dispose") assert.equal(res.errorCode, "cancelled_by_close");
    } finally {
      await harness.dispose();
    }
  }
});

test("Pre-audit negative 5 (hostController live foreground): missing or failing live foreground sampler must NEVER fall back to cached host snapshot", async () => {
  const CONTROL_PID = 7500;
  let nextPid = 98000;
  let execCalls = 0;

  const makeHost = () => ({
    getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
    getStateSnapshot: () => ({
      enabled: true,
      frame_generation: "gen-fg-1",
      control_epoch: 1,
      cooldown_remaining_ms: 0,
      // Cached foreground_window matches CONTROL_PID — MUST NOT be trusted when live sampler is missing/failing!
      foreground_window: { pid: CONTROL_PID, app_name: "FlopsDev", title: "CachedStaleHost" },
      last_activity: { command: "experimental_set_checkbox" },
    }),
    cancelActiveInput: async () => ({ ok: true, released_inputs: [] }),
    experimentalSetCheckboxState: async () => {
      execCalls += 1;
      return { ok: true, dispatched: true, changed: true, actual_checked: true, foreground_changed: false };
    },
  });

  // 5a. hostController WITHOUT foregroundWindowSampler -> MUST refuse pre-dispatch (not trust cached foreground_window!)
  const hNoFg = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    controlProcessPid: CONTROL_PID,
    hostController: makeHost(),
    // Intentionally omit foregroundWindowSampler!
    settleCountdownMs: 0,
    postDispatchBlurSettleMs: 10,
    cursorPollIntervalMs: 5,
    spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin),
    focusProbe: {
      captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2 }),
      captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
    },
    hudObserver: {
      resetRun: async () => {},
      getVisibilitySnapshot: async () => ({ observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true }),
    },
    cursorSampler: () => ({ x: 100, y: 100 }),
  });
  try {
    await hNoFg.launchControlledTarget();
    const res = await hNoFg.runStandardCheckboxCheck();
    assert.equal(res.ok, false, "hostController without live foreground sampler must refuse");
    assert.equal(res.dispatched, false, "must refuse BEFORE dispatch");
    assert.equal(res.errorCode, "foreground_window_unavailable");
    assert.equal(res.checks.control_foreground.status, "unverified");
    assert.equal(execCalls, 0);
  } finally {
    await hNoFg.dispose();
  }

  // 5b. hostController WITH live foregroundWindowSampler that fails post-dispatch -> MUST NOT fall back to cached snapshot!
  let fgCallCount = 0;
  let childB = null;
  let dispatchPending = false;
  let releaseDispatch = null;
  let hudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
  const hostB = {
    ...makeHost(),
    experimentalSetCheckboxState: async (args) => {
      hudState = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
      dispatchPending = true;
      await new Promise((resolve) => {
        const keepAlive = setTimeout(resolve, 200);
        releaseDispatch = () => {
          clearTimeout(keepAlive);
          resolve();
        };
      });
      dispatchPending = false;
      releaseDispatch = null;
      childB.checked = args.target_checked;
      childB.actionCount += 1;
      return {
        ok: true,
        dispatched: true,
        changed: true,
        actual_checked: true,
        foreground_changed: false,
        pointerObservation: makeValidZeroPointerObservation(),
      };
    },
  };
  const hFailPostFg = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    controlProcessPid: CONTROL_PID,
    hostController: hostB,
    foregroundWindowSampler: async () => {
      fgCallCount += 1;
      if (fgCallCount === 1) return { pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" };
      throw new Error("live_fg_query_failed_post_dispatch");
    },
    settleCountdownMs: 0,
    postDispatchBlurSettleMs: 10,
    cursorPollIntervalMs: 5,
    spawnImpl: (_exe, _args, opts) => {
      childB = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin);
      return childB;
    },
    focusProbe: {
      captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2 }),
      captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
    },
    hudObserver: {
      resetRun: async () => { hudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false }; },
      getVisibilitySnapshot: async () => hudState,
    },
    cursorSampler: () => {
      if (dispatchPending && typeof releaseDispatch === "function") {
        const done = releaseDispatch;
        releaseDispatch = null;
        setImmediate(done);
      }
      return { x: 100, y: 100 };
    },
  });
  try {
    await hFailPostFg.launchControlledTarget();
    const res = await hFailPostFg.runStandardCheckboxCheck();
    assert.equal(res.ok, false, "post-dispatch live foreground query failure must NOT fall back to cached snapshot");
    assert.equal(res.verified, false);
    assert.equal(res.checks.control_foreground.status, "unverified");
    assert.equal(res.errorCode, "acceptance_evidence_unverified");
  } finally {
    await hFailPostFg.dispose();
  }
});

test("Pre-audit negative 6 (real Swift pure-CLI pipe): dispose() before target:ready closes real compiled Swift child cleanly with zero orphan", async (t) => {
  const pipeBin = process.env.FLOPS_PIPE_TEST_BIN || "";
  if (!pipeBin) {
    t.skip("Set FLOPS_PIPE_TEST_BIN to run real Swift pure-CLI pipe dispose-before-ready verification.");
    return;
  }
  let realChild = null;
  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    selftestPipeDoubleMode: true,
    targetExecutablePath: pipeBin,
    shutdownGraceMs: 500,
    spawnImpl: (exe, args, opts) => {
      realChild = spawn(exe, args, opts);
      return realChild;
    },
    controllerDeps: { screen: makeFakeScreen() },
  });

  // Immediately dispose right after launchControlledTarget spawns the real Swift binary (before target:ready arrives)
  const pLaunch = harness.launchControlledTarget();
  const pDispose = harness.dispose();
  try {
    const [launchRes, disposeRes] = await Promise.all([pLaunch, pDispose]);
    assert.equal(launchRes.ok, false, "real Swift pipe launch must fail when disposed before ready");
    assert.equal(disposeRes.ok, true);
    assert.equal(disposeRes.target_stop.stopped, true, "dispose must stop real Swift child");
    assert.equal(disposeRes.target_stop.graceful, true, "real Swift child must exit gracefully");
    assert.equal(realChild.exitCode, 0, "real Swift child must exit cleanly with code 0");
    assert.equal(harness.getStatus().controlled_target.alive, false);
  } finally {
    if (realChild && realChild.exitCode === null && !realChild.killed) {
      try { realChild.stdin?.end(); } catch (_e) {}
    }
  }
});

test("Real controller internal read-only observation (Phase 1): live foreground only (no cache fallback) & monotonic HUD visibility/label evidence", async () => {
  const CONTROL_PID = 7600;
  let hostEnabled = true;

  class MockHudBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this._destroyed = false;
      this._visible = false;
      this.failShow = false;
      this.failShowHits = 0;
      this.showInactiveCalls = 0;
      this.failSend = false;
      this.stayHiddenOnShow = false;
      this.omitIsVisible = false;
      this.sentHudUpdates = [];
      this.sentBorderUpdates = [];
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => {
        if (this.failSend) throw new Error("hud_send_failed");
        if (ch === "computer-use:hud:update") {
          this.sentHudUpdates.push(payload);
        } else if (ch === "computer-use:border:update") {
          this.sentBorderUpdates.push(payload);
        }
      };
      if (typeof MockHudBrowserWindow.onConstruct === "function") {
        MockHudBrowserWindow.onConstruct(this);
      }
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    setBounds() {}
    setAlwaysOnTop() {}
    setIgnoreMouseEvents(flag) {
      assert.equal(flag, true, "border overlay must enforce setIgnoreMouseEvents(true)");
      this._ignoreMouseEvents = true;
    }
    setVisibleOnAllWorkspaces() {}
    loadFile() {
      if (MockHudBrowserWindow.autoFinishLoad) {
        setImmediate(() => {
          if (!this._destroyed) this.webContents.emit("did-finish-load");
        });
      }
    }
    showInactive() {
      this.showInactiveCalls += 1;
      if (this.failShow) {
        this.failShowHits += 1;
        throw new Error("hud_show_failed");
      }
      if (!this.stayHiddenOnShow) {
        this._visible = true;
        this.emit("show");
      }
    }
    show() { this.showInactive(); }
    hide() { this._visible = false; }
    destroy() {
      this._destroyed = true;
      this._visible = false;
      this.emit("closed");
    }
  }

  // Helper to build a real ComputerUseController + injected harness with controllable BrowserWindow & live foreground backend
  async function runRealControllerObsCase({
    platform = "darwin",
    hasLiveFg = true,
    liveFgThrows = false,
    autoFinishLoad = true,
    configureWindow = null,
    preTriggerPriorHud = false,
    afterPriorHud = null,
  } = {}) {
    let createdWin = null;
    const createdWindows = [];
    MockHudBrowserWindow.autoFinishLoad = autoFinishLoad;
    MockHudBrowserWindow.onConstruct = (win) => {
      createdWin = win;
      createdWindows.push(win);
      if (typeof configureWindow === "function") configureWindow(win);
    };

    let childRef = null;
    let dispatchPending = false;
    let releaseDispatch = null;
    let nextPid = 98500;
    const fgObj = { pid: CONTROL_PID, app_name: "FlopsDev", title: "RealHost" };

    const backend = {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        inputDesktopAccessible: true,
        listenerHealthy: true,
        faultListenerLost: false,
        cooldownRemainingMs: 0,
        controlEpoch: 1,
        // Cached status ALWAYS reports CONTROL_PID — must NOT be used when live getForegroundWindow is missing/failing!
        foregroundWindow: fgObj,
        cursor: { x: 150, y: 150 },
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      ...(hasLiveFg
        ? {
            getForegroundWindow: async () => {
              if (liveFgThrows) throw new Error("live_fg_ipc_down");
              return fgObj;
            },
          }
        : {}),
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      captureDisplay: async () => ({ ok: true, imageBase64: "", mimeType: "image/png", imageWidth: 100, imageHeight: 100 }),
      setCheckboxState: async (payload) => {
        dispatchPending = true;
        await new Promise((resolve) => {
          const keepAlive = setTimeout(resolve, 200);
          releaseDispatch = () => {
            clearTimeout(keepAlive);
            resolve();
          };
        });
        dispatchPending = false;
        releaseDispatch = null;
        if (childRef) {
          childRef.checked = payload.targetChecked;
          childRef.actionCount += 1;
        }
        return {
          ok: true,
          dispatched: true,
          changed: true,
          alreadyInTargetState: false,
          actualChecked: payload.targetChecked,
          expectedChecked: payload.expectedChecked,
          targetChecked: payload.targetChecked,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "verified",
          pointerObservation: makeValidZeroPointerObservation(),
        };
      },
      destroy: () => {},
    };

    const realController = createComputerUseController({
      platform,
      BrowserWindow: MockHudBrowserWindow,
      screen: makeFakeScreen(),
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: hostEnabled }),
        writeWindowCloseSetting: () => { throw new Error("Harness must never mutate host settings"); },
      },
      backendOverride: backend,
      experimentalDirectUiEnabled: true,
    });

    const spec = NATIVE_TARGET_SPECS[platform];
    const harness = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform,
      controlProcessPid: CONTROL_PID,
      hostController: realController,
      // Intentionally omit foregroundWindowSampler & hudObserver so harness uses real controller internal read-only methods!
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 15,
      cursorPollIntervalMs: 5,
      spawnImpl: (_exe, _args, opts) => {
        childRef = new MockNativeNonActivatingChild(++nextPid, opts.env, spec, {
          platform,
          windowNativeHandle: platform === "win32" ? 196942 : 0,
        });
        return childRef;
      },
      focusProbe: {
        captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 3 }),
        captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 3, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
      },
      cursorSampler: () => {
        if (dispatchPending && typeof releaseDispatch === "function") {
          const done = releaseDispatch;
          releaseDispatch = null;
          setImmediate(done);
        }
        return { x: 150, y: 150 };
      },
    });

    try {
      const launchRes = await harness.launchControlledTarget();
      assert.equal(launchRes.ok, true);

      if (preTriggerPriorHud) {
        // Trigger an earlier HUD display (simulating prior run) and wait for did-finish-load
        await realController.execCommand("screenshot", {});
        await new Promise((r) => setTimeout(r, 15));
        const borderWin = createdWindows[0] || null;
        const stopWin = createdWindows[1] || createdWin;
        assert.ok(borderWin && stopWin && borderWin !== stopWin, "expected both border and stop HUD windows from prior run");
        assert.equal(borderWin.isVisible(), true);
        assert.equal(stopWin.isVisible(), true);
        assert.ok(realController.getHudObservationInternal().actual_shown_seq >= 1);
        if (typeof afterPriorHud === "function") {
          afterPriorHud({ borderWin, stopWin, createdWindows, realController });
        } else {
          // Leave prior border visible with prior actual_shown_seq >= 1, but simulate stop window hidden
          // so the next run MUST attempt showInactive() to restore stop — and fail when showInactive throws!
          stopWin._visible = false;
          stopWin.failShow = true;
        }
      }

      const res = await harness.runStandardCheckboxCheck();
      return {
        res,
        createdWin,
        borderWin: createdWindows[0] || null,
        stopWin: createdWindows[1] || createdWin,
        createdWindows,
        realController,
      };
    } finally {
      await harness.dispose();
      realController.destroy();
      MockHudBrowserWindow.onConstruct = null;
    }
  }

  // 1. POSITIVE CONTROL (macOS + Windows): real controller live foreground + real monotonic HUD observation PASS!
  const posMac = await runRealControllerObsCase({ platform: "darwin" });
  assert.equal(posMac.res.ok, true, `macOS real controller observation should pass: ${posMac.res.error || posMac.res.errorCode}`);
  assert.equal(posMac.res.verified, true);
  assert.equal(posMac.res.checks.control_foreground.status, "passed");
  assert.equal(posMac.res.checks.hud_visibility.status, "passed");
  assert.equal(posMac.res.checks.hud_visibility.observation_source, "controller_internal_monotonic_baseline");
  assert.equal(posMac.res.checks.hud_visibility.renderer_paint_ack_available, false);
  assert.ok(posMac.res.checks.hud_visibility.shown_seq_after > posMac.res.checks.hud_visibility.shown_seq_before);
  assert.ok(posMac.res.checks.hud_visibility.label_seq_after > posMac.res.checks.hud_visibility.label_seq_before);

  const posWin = await runRealControllerObsCase({ platform: "win32" });
  assert.equal(posWin.res.ok, true, `win32 real controller observation should pass: ${posWin.res.error || posWin.res.errorCode}`);
  assert.equal(posWin.res.checks.hud_visibility.status, "passed");

  // 2. NEGATIVE (foreground cache rejection): backend lacks getForegroundWindow -> refused BEFORE dispatch (even though getStatus().foregroundWindow has CONTROL_PID!)
  const negNoFg = await runRealControllerObsCase({ hasLiveFg: false });
  assert.equal(negNoFg.res.ok, false);
  assert.equal(negNoFg.res.dispatched, false);
  assert.equal(negNoFg.res.errorCode, "foreground_window_unavailable");
  assert.equal(negNoFg.res.checks.control_foreground.status, "unverified");

  // 3. NEGATIVE (live foreground throws): backend.getForegroundWindow throws -> refused BEFORE dispatch (no cache fallback!)
  const negFgThrows = await runRealControllerObsCase({ hasLiveFg: true, liveFgThrows: true });
  assert.equal(negFgThrows.res.ok, false);
  assert.equal(negFgThrows.res.dispatched, false);
  assert.equal(negFgThrows.res.errorCode, "foreground_window_unavailable");

  // 4. NEGATIVE (request show != actually visible): showInactive called but window stays hidden (isVisible() === false) -> FAILED (hud_not_visible)!
  const negStayHidden = await runRealControllerObsCase({
    configureWindow: (w) => { w.stayHiddenOnShow = true; },
  });
  assert.equal(negStayHidden.res.ok, false);
  assert.equal(negStayHidden.res.verified, false);
  assert.equal(negStayHidden.res.checks.hud_visibility.status, "failed");
  assert.equal(negStayHidden.res.errorCode, "hud_not_visible");

  // 5. NEGATIVE (unloaded HUD content -> never guess rendering!): did-finish-load never fires -> UNVERIFIED!
  const negUnloaded = await runRealControllerObsCase({ autoFinishLoad: false });
  assert.equal(negUnloaded.res.ok, false);
  assert.equal(negUnloaded.res.verified, false);
  assert.equal(negUnloaded.res.checks.hud_visibility.status, "unverified");
  assert.equal(negUnloaded.res.checks.hud_visibility.reason, "hud_content_not_loaded_unverified");
  assert.equal(negUnloaded.res.errorCode, "acceptance_evidence_unverified");

  // 6. NEGATIVE (stale prior-run HUD isolated by monotonic baseline): prior border & seq remain from prior run,
  //    stop dock is hidden and current showInactive fails -> MUST actually hit failShow and FAIL!
  const negStalePriorHud = await runRealControllerObsCase({ preTriggerPriorHud: true });
  assert.ok(negStalePriorHud.stopWin && negStalePriorHud.stopWin.failShowHits >= 1, "negative control must exercise failing showInactive()");
  assert.equal(negStalePriorHud.res.ok, false);
  assert.equal(negStalePriorHud.res.verified, false);
  assert.equal(negStalePriorHud.res.checks.hud_visibility.status, "failed");
  assert.equal(negStalePriorHud.res.checks.hud_visibility.shown_during_run, false);
  assert.equal(negStalePriorHud.res.errorCode, "hud_not_visible");

  // 6b. POSITIVE (genuine same-display HUD reuse): both border & stop stay genuinely visible on the same display ->
  //     reuses without redundant showInactive() AND delivers fresh label for this run!
  let reuseBaseline = null;
  const posReuseSameDisplay = await runRealControllerObsCase({
    preTriggerPriorHud: true,
    afterPriorHud: ({ borderWin, stopWin }) => {
      reuseBaseline = {
        borderShows: borderWin.showInactiveCalls,
        stopShows: stopWin.showInactiveCalls,
        borderUpdates: borderWin.sentBorderUpdates.length,
        stopUpdates: stopWin.sentHudUpdates.length,
      };
    },
  });
  assert.ok(reuseBaseline);
  assert.equal(posReuseSameDisplay.res.ok, true, `same-display live HUD reuse should pass: ${posReuseSameDisplay.res.error || posReuseSameDisplay.res.errorCode}`);
  assert.equal(posReuseSameDisplay.res.verified, true);
  assert.equal(posReuseSameDisplay.res.checks.hud_visibility.status, "passed");
  assert.equal(posReuseSameDisplay.borderWin.showInactiveCalls, reuseBaseline.borderShows, "same-display reuse must not redundantly call border.showInactive()");
  assert.equal(posReuseSameDisplay.stopWin.showInactiveCalls, reuseBaseline.stopShows, "same-display reuse must not redundantly call stop.showInactive()");
  assert.ok(posReuseSameDisplay.borderWin.sentBorderUpdates.length > reuseBaseline.borderUpdates, "same-display reuse must deliver fresh border label update");
  assert.ok(posReuseSameDisplay.stopWin.sentHudUpdates.length > reuseBaseline.stopUpdates, "same-display reuse must deliver fresh stop label update");
  assert.ok(posReuseSameDisplay.res.checks.hud_visibility.label_seq_after > posReuseSameDisplay.res.checks.hud_visibility.label_seq_before);

  // 6c. NEGATIVE (same-display reuse WITHOUT fresh label delivery): both windows visible, but new label IPC fails ->
  //     MUST NOT pass using stale prior-run label!
  const negReuseNoNewLabel = await runRealControllerObsCase({
    preTriggerPriorHud: true,
    afterPriorHud: ({ stopWin }) => {
      stopWin.failSend = true;
    },
  });
  assert.equal(negReuseNoNewLabel.res.ok, false);
  assert.equal(negReuseNoNewLabel.res.verified, false);
  assert.notEqual(negReuseNoNewLabel.res.checks.hud_visibility.status, "passed");
  assert.equal(
    negReuseNoNewLabel.res.checks.hud_visibility.label_seq_after,
    negReuseNoNewLabel.res.checks.hud_visibility.label_seq_before,
  );

  // 7. Confirm production default experimentalDirectUiEnabled remains false!
  const defaultCtrl = createComputerUseController({
    platform: "darwin",
    screen: makeFakeScreen(),
    settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
    backendOverride: { getStatus: () => ({ nativeAvailable: true }), destroy: () => {} },
  });
  try {
    const expOff = await defaultCtrl.experimentalSetCheckboxState({ target: { pid: 1, window_title: "x", element_title: "y" }, expected_checked: false, target_checked: true, expected_frame_generation: "g", expected_foreground_pid: 1 });
    assert.equal(expOff.ok, false);
    assert.equal(expOff.errorCode, "experimental_direct_ui_disabled");
  } finally {
    defaultCtrl.destroy();
  }
});

test("Phase 2 protocol separation: macOS targetKind/windowNumber/SELFTEST_DOUBLE isolation & zero-dispatch negatives", async () => {
  let nextPid = 99000;

  // 1. Live execution and hostController paths strictly forbid selftestPipeDoubleMode
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      liveExecutionRequested: true,
      selftestPipeDoubleMode: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "/Users/dev/FlopsDesktopDev.app/Contents/MacOS/FlopsDesktop" },
      isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
      resumeDisabled: true,
      officialSwitchBound: true,
      hostControllerInjected: true,
      targetExecutablePath: "/repo/build/native-target",
    }).errorCode,
    "selftest_double_forbidden_in_live_or_host",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      liveExecutionRequested: false,
      hostControllerInjected: true,
      selftestPipeDoubleMode: true,
    }).errorCode,
    "selftest_double_forbidden_in_live_or_host",
  );

  // 2. Parent env pollution hygiene: polluted FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1 MUST be stripped on macos_appkit_gui launch
  let observedChildEnv = null;
  const hHygiene = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1", [ENV_KEYS.SELFTEST_DOUBLE]: "1" },
    platform: "darwin",
    spawnImpl: (_exe, _args, opts) => {
      observedChildEnv = opts.env;
      return new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin);
    },
    controllerDeps: { screen: makeFakeScreen() },
  });
  try {
    const r = await hHygiene.launchControlledTarget();
    assert.equal(r.ok, true);
    assert.equal(r.target_kind, MACOS_TARGET_KINDS.APPKIT_GUI);
    assert.equal(r.window_number, 4182);
    assert.equal(Object.prototype.hasOwnProperty.call(observedChildEnv, ENV_KEYS.SELFTEST_DOUBLE), false, "polluted SELFTEST_DOUBLE must be stripped from GUI child env");
  } finally {
    await hHygiene.dispose();
  }

  // 3. Handshake rejections (zero dispatch) for missing/spoofed targetKind, missing/zero/float windowNumber, or mixing CLI double into GUI mode
  const badHandshakeCases = [
    { name: "missing_targetKind", childOpts: { omitTargetKind: true } },
    { name: "unknown_targetKind", childOpts: { spoofTargetKind: "unknown_fake_kind" } },
    { name: "cli_double_in_gui_mode", childOpts: { spoofTargetKind: MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST, spoofWindowNumber: 0 } },
    { name: "gui_missing_windowNumber", childOpts: { omitWindowNumber: true } },
    { name: "gui_zero_windowNumber", childOpts: { spoofWindowNumber: 0 } },
    { name: "gui_negative_windowNumber", childOpts: { spoofWindowNumber: -5 } },
    { name: "gui_float_windowNumber", childOpts: { spoofWindowNumber: 12.5 } },
  ];

  for (const { name, childOpts } of badHandshakeCases) {
    let execCalls = 0;
    const h = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin, childOpts),
      controllerDeps: {
        screen: makeFakeScreen(),
        backendOverride: {
          getStatus: () => ({ nativeAvailable: true, accessibility: { granted: true }, screenRecording: { granted: true }, listenerHealthy: true }),
          setCheckboxState: async () => { execCalls += 1; return { ok: true, dispatched: true }; },
          destroy: () => {},
        },
      },
    });
    try {
      const lRes = await h.launchControlledTarget();
      assert.equal(lRes.ok, false, `${name}: handshake must fail`);
      assert.equal(lRes.errorCode, "controlled_target_verification_failed", `${name}: must fail verification`);
      h.setMasterEnabled(true);
      const runRes = await h.runStandardCheckboxCheck();
      assert.equal(runRes.ok, false, `${name}: run must refuse after rejected handshake`);
      assert.equal(runRes.dispatched, false, `${name}: zero dispatch`);
      assert.equal(execCalls, 0, `${name}: backend must never be called`);
    } finally {
      await h.dispose();
    }
  }

  // 4. Selftest double mode rejects non-zero windowNumber and rejects child claiming macos_appkit_gui
  for (const childOpts of [
    { spoofTargetKind: MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST, spoofWindowNumber: 99 },
    { spoofTargetKind: MACOS_TARGET_KINDS.APPKIT_GUI, spoofWindowNumber: 4182 },
  ]) {
    const hSelf = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      selftestPipeDoubleMode: true,
      spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin_headless_pipe_test, childOpts),
      controllerDeps: { screen: makeFakeScreen() },
    });
    try {
      const r = await hSelf.launchControlledTarget();
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, "controlled_target_verification_failed");
    } finally {
      await hSelf.dispose();
    }
  }

  // 5. Real compiled Swift pure-CLI double launched under default macos_appkit_gui mode (even with polluted parent env!) -> rejected cleanly, zero dispatch!
  const pipeBin = process.env.FLOPS_PIPE_TEST_BIN || "";
  if (pipeBin) {
    const hMix = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1", [ENV_KEYS.SELFTEST_DOUBLE]: "1" },
      platform: "darwin",
      // Default mode = macos_appkit_gui (NOT selftestPipeDoubleMode!)
      targetExecutablePath: pipeBin,
      spawnImpl: (exe, args, opts) => spawn(exe, args, opts),
      controllerDeps: { screen: makeFakeScreen() },
    });
    try {
      const rMix = await hMix.launchControlledTarget();
      assert.equal(rMix.ok, false, "real CLI selftest double must fail when launched under GUI mode");
      assert.equal(hMix.getStatus().controlled_target.alive, false);
    } finally {
      await hMix.dispose();
    }
  }
});

test("Protocol & Swift hardening regressions: strict handle/targetKind/state validation, truncated EOF, exact 16384B frame, and non-blocking stdout backpressure exit", async () => {
  // 1. validateReadyFrame: reject boolean/string windowNativeHandle directly (with canonical Win32 targetKind!)
  const winExpectedWithKind = {
    sessionId: "sess-1",
    nonce: "nonce-1",
    handshakeToken: "tok-1",
    pid: 42101,
    platform: "win32",
    expectedTargetKind: WIN32_TARGET_KINDS.WIN32_GUI,
    scenarioId: FIXED_SCENARIO_ID,
    windowTitle: NATIVE_TARGET_SPECS.win32.windowTitle,
    windowIdentifier: "",
    windowNativeHandleRequired: true,
    elementIdentifier: "2001",
    elementTitle: "FlopsTarget_NormalCheckbox",
  };
  const baseWinReady = {
    protocolVersion: PROTOCOL_VERSION,
    type: "target:ready",
    targetKind: WIN32_TARGET_KINDS.WIN32_GUI,
    sessionId: "sess-1",
    nonce: "nonce-1",
    handshakeToken: "tok-1",
    pid: 42101,
    platform: "win32",
    scenarioId: FIXED_SCENARIO_ID,
    windowTitle: NATIVE_TARGET_SPECS.win32.windowTitle,
    windowIdentifier: "",
    windowNativeHandle: 196942,
    elementIdentifier: "2001",
    elementTitle: "FlopsTarget_NormalCheckbox",
    nonActivating: true,
    checked: false,
    disabled: false,
    actionCount: 0,
    selfBecameFrontmost: false,
    selfBecameActive: false,
    anyWindowBecameKeyOrMain: false,
  };
  assert.equal(validateReadyFrame(baseWinReady, winExpectedWithKind).ok, true);
  for (const badHandle of [true, false, "196942", 1.5, -1, Number.MAX_SAFE_INTEGER + 1, null, undefined]) {
    const r = validateReadyFrame({ ...baseWinReady, windowNativeHandle: badHandle }, winExpectedWithKind);
    assert.equal(r.ok, false, `windowNativeHandle=${JSON.stringify(badHandle)} must fail`);
    assert.equal(r.reason, "invalid_window_native_handle");
  }
  // Strict Win32 targetKind closure: omitted, old label ("windows_win32_gui"), mismatched, or empty expectedTargetKind MUST ALL FAIL!
  const omittedKind = { ...baseWinReady };
  delete omittedKind.targetKind;
  assert.equal(validateReadyFrame(omittedKind, winExpectedWithKind).ok, false);
  assert.equal(validateReadyFrame({ ...baseWinReady, targetKind: "windows_win32_gui" }, winExpectedWithKind).ok, false);
  assert.equal(validateReadyFrame({ ...baseWinReady, targetKind: "other_kind" }, winExpectedWithKind).ok, false);
  assert.equal(validateReadyFrame(omittedKind, { ...winExpectedWithKind, expectedTargetKind: "" }).ok, false);
  assert.equal(validateReadyFrame(baseWinReady, { ...winExpectedWithKind, expectedTargetKind: "" }).ok, false);

  // 2. validateStateFrame: all 6 state fields strictly required with exact types
  const stateExpected = { sessionId: "sess-1", nonce: "nonce-1", pid: 42101 };
  const validState = {
    protocolVersion: PROTOCOL_VERSION,
    type: "target:state",
    sessionId: "sess-1",
    nonce: "nonce-1",
    reqId: "1",
    pid: 42101,
    checked: false,
    disabled: false,
    actionCount: 0,
    selfBecameFrontmost: false,
    selfBecameActive: false,
    anyWindowBecameKeyOrMain: false,
  };
  assert.equal(validateStateFrame(validState, stateExpected).ok, true);
  for (const field of [
    "checked",
    "disabled",
    "actionCount",
    "selfBecameFrontmost",
    "selfBecameActive",
    "anyWindowBecameKeyOrMain",
  ]) {
    const omitted = { ...validState };
    delete omitted[field];
    const r = validateStateFrame(omitted, stateExpected);
    assert.equal(r.ok, false, `omitted ${field} must fail validateStateFrame`);
    assert.equal(r.reason, "invalid_state_fields");
  }
  for (const patch of [
    { checked: "false" },
    { disabled: 0 },
    { actionCount: -1 },
    { actionCount: 1.5 },
    { actionCount: true },
    { actionCount: "0" },
    { actionCount: Number.MAX_SAFE_INTEGER + 1 },
    { selfBecameFrontmost: 0 },
    { selfBecameActive: "false" },
    { anyWindowBecameKeyOrMain: null },
  ]) {
    const r = validateStateFrame({ ...validState, ...patch }, stateExpected);
    assert.equal(r.ok, false, `bad patch ${JSON.stringify(patch)} must fail validateStateFrame`);
    assert.equal(r.reason, "invalid_state_fields");
  }

  // 2b. End-to-end pre-read fail-closed rejection when activation fields are missing/corrupt on pre-read
  let preReadDispatchCalls = 0;
  const { harness: hPreCorrupt } = await createStrictNegativeFixture({
    childOpts: { omitNonActivationFields: true },
    onSetCheckboxState: async () => { preReadDispatchCalls += 1; },
  });
  try {
    const rPre = await hPreCorrupt.runStandardCheckboxCheck();
    assert.equal(rPre.ok, false);
    assert.equal(rPre.dispatched, false);
    assert.equal(rPre.errorCode, "controlled_target_verification_failed");
    assert.equal(preReadDispatchCalls, 0);
  } finally {
    await hPreCorrupt.dispose();
  }

  // 3. Real compiled Swift pure-CLI double tests (if FLOPS_PIPE_TEST_BIN is provided)
  const pipeBin = process.env.FLOPS_PIPE_TEST_BIN || "";
  if (pipeBin) {
    const spawnSwiftDouble = (ttlMs = 10000) => {
      const sessionId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      const nonce = "102030405060708090a0b0c0d0e0f001";
      const handshake = "ffeeddccbbaa99887766554433221100";
      const env = {
        ...process.env,
        [ACCEPTANCE_ENV_FLAG]: "1",
        [ENV_KEYS.PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
        [ENV_KEYS.SESSION_ID]: sessionId,
        [ENV_KEYS.NONCE]: nonce,
        [ENV_KEYS.HANDSHAKE_TOKEN]: handshake,
        [ENV_KEYS.SCENARIO_ID]: FIXED_SCENARIO_ID,
        [ENV_KEYS.MAX_LIFETIME_MS]: String(ttlMs),
        [ENV_KEYS.USER_DATA_DIR]: "/Users/dev/.flops-acceptance-swift-test-isolated",
        [ENV_KEYS.DISABLE_RESUME]: "1",
        [ENV_KEYS.SELFTEST_DOUBLE]: "1",
      };
      const child = spawn(pipeBin, [], { env, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.on("error", () => {});
      child.stdout.on("error", () => {});
      return { child, sessionId, nonce };
    };
    const collectFramesUntilExit = (child, timeoutMs = 4000) => new Promise((resolve) => {
      const frames = [];
      const errors = [];
      const parser = createBoundedNdjsonParser({
        onMessage: (m) => frames.push(m),
        onProtocolError: (e) => errors.push(e),
      });
      child.stdout.on("data", (chunk) => parser.push(chunk));
      child.stdout.on("end", () => parser.end());
      let done = false;
      const finish = (exited, code, signal) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ exited, code, signal, frames, errors });
      };
      const timer = setTimeout(() => finish(false, child.exitCode, child.signalCode), timeoutMs);
      child.once("exit", (code, signal) => {
        setTimeout(() => finish(true, code, signal), 20);
      });
    });

    // 3a. Unterminated partial frame at EOF -> protocol_truncated_frame (single unique bye)
    {
      const { child } = spawnSwiftDouble(10000);
      const doneP = collectFramesUntilExit(child, 3000);
      child.stdin.write('{"protocolVersion":1,"type":"target:shutdown"'); // no trailing '\n'
      child.stdin.end();
      const res = await doneP;
      assert.equal(res.exited, true);
      assert.equal(res.code, 0);
      assert.equal(res.errors.length, 0);
      const byes = res.frames.filter((f) => f.type === "target:bye");
      assert.equal(byes.length, 1, "must emit exactly one target:bye");
      assert.equal(byes[0].reason, "protocol_truncated_frame");
    }

    // 3b. Clean empty-buffer EOF -> stdin_eof (preserved!)
    {
      const { child } = spawnSwiftDouble(10000);
      const doneP = collectFramesUntilExit(child, 3000);
      child.stdin.end();
      const res = await doneP;
      assert.equal(res.exited, true);
      assert.equal(res.code, 0);
      const byes = res.frames.filter((f) => f.type === "target:bye");
      assert.equal(byes.length, 1);
      assert.equal(byes[0].reason, "stdin_eof");
    }

    // 3c. Exact 16384-byte valid frame accepted (and 16385-byte line rejected with protocol_line_too_long)
    {
      const { child, sessionId, nonce } = spawnSwiftDouble(10000);
      const doneP = collectFramesUntilExit(child, 3000);
      const baseFrame = { type: "target:shutdown", sessionId, nonce, reason: "" };
      const overhead = Buffer.byteLength(encodeParentFrame(baseFrame), "utf8");
      const padLen = MAX_NDJSON_LINE_BYTES - overhead;
      const exactLine = encodeParentFrame({ ...baseFrame, reason: "z".repeat(padLen) });
      assert.equal(Buffer.byteLength(exactLine, "utf8"), MAX_NDJSON_LINE_BYTES);
      child.stdin.end(exactLine, "utf8");
      const res = await doneP;
      assert.equal(res.exited, true);
      assert.equal(res.code, 0);
      const byes = res.frames.filter((f) => f.type === "target:bye");
      assert.equal(byes.length, 1);
      assert.equal(byes[0].reason, "z".repeat(128));
    }
    {
      const { child } = spawnSwiftDouble(10000);
      const doneP = collectFramesUntilExit(child, 3000);
      child.stdin.end(`${"a".repeat(MAX_NDJSON_LINE_BYTES)}\n`, "utf8"); // 16385 bytes total
      const res = await doneP;
      assert.equal(res.exited, true);
      assert.equal(res.code, 0);
      const byes = res.frames.filter((f) => f.type === "target:bye");
      assert.equal(byes.length, 1);
      assert.equal(byes[0].reason, "protocol_line_too_long");
    }

    // 3d. Non-blocking stdout backpressure: child self-exits bounded well before TTL without force-kill
    {
      const { child, sessionId, nonce } = spawnSwiftDouble(5000);
      try {
        await new Promise((resolve) => {
          const onData = (chunk) => {
            if (chunk.includes(0x0a)) {
              child.stdout.off("data", onData);
              resolve();
            }
          };
          child.stdout.on("data", onData);
        });
        child.stdout.pause();
        const t0 = Date.now();
        for (let i = 1; i <= 800; i += 1) {
          if (child.exitCode !== null || child.signalCode !== null) break;
          const ok = child.stdin.write(encodeParentFrame({
            type: "target:read-state",
            sessionId,
            nonce,
            reqId: String(i),
          }), "utf8");
          if (!ok) break;
        }
        const exited = await new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            return resolve({ exited: true, code: child.exitCode, signal: child.signalCode });
          }
          const timer = setTimeout(() => resolve({ exited: false, code: child.exitCode, signal: child.signalCode }), 4500);
          child.once("exit", (code, signal) => {
            clearTimeout(timer);
            resolve({ exited: true, code, signal });
          });
        });
        const elapsed = Date.now() - t0;
        assert.equal(exited.exited, true, `backpressured Swift CLI must self-exit bounded before TTL (elapsed=${elapsed}ms)`);
        assert.equal(exited.code, 0);
        assert.equal(exited.signal, null);
        assert.ok(elapsed < 4500, `expected bounded self-exit < 4500ms, got ${elapsed}ms`);
      } finally {
        child.stdout.resume();
        if (!child.stdin.writableEnded) child.stdin.end();
      }
    }

    // 3e. Real fcntl(STDOUT_FILENO, ...) failure (closed fd 1 -> EBADF): MUST fail-closed with exit code 4,
    //     NEVER fall back to blocking stdout writes!
    {
      const env = {
        ...process.env,
        [ACCEPTANCE_ENV_FLAG]: "1",
        [ENV_KEYS.PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
        [ENV_KEYS.SESSION_ID]: "a1b2c3d4e5f60718293a4b5c6d7e8f91",
        [ENV_KEYS.NONCE]: "102030405060708090a0b0c0d0e0f002",
        [ENV_KEYS.HANDSHAKE_TOKEN]: "ffeeddccbbaa99887766554433221101",
        [ENV_KEYS.SCENARIO_ID]: FIXED_SCENARIO_ID,
        [ENV_KEYS.MAX_LIFETIME_MS]: "5000",
        [ENV_KEYS.USER_DATA_DIR]: "/Users/dev/.flops-acceptance-fcntl-isolated",
        [ENV_KEYS.DISABLE_RESUME]: "1",
        [ENV_KEYS.SELFTEST_DOUBLE]: "1",
      };
      const child = spawn("/bin/sh", ["-c", 'exec 1>&-; exec "$0"', pipeBin], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderrText = "";
      child.stderr.on("data", (d) => { stderrText += d.toString("utf8"); });
      const res = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ exited: false, code: child.exitCode, signal: child.signalCode }), 3000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ exited: true, code, signal });
        });
      });
      assert.equal(res.exited, true, "child with invalid/closed stdout fd must exit immediately");
      assert.equal(res.code, 4, `expected fail-closed exit code 4 when fcntl fails, got ${res.code} (stderr=${stderrText})`);
      assert.equal(res.signal, null);
      assert.match(stderrText, /O_NONBLOCK|blocking fallback/i);
    }
  }

  // 4. Static fail-closed invariant check on Swift sources: both CLI and AppKit refuse blocking fallback on fcntl failure
  const targetProtoSrc = fs.readFileSync(path.join(__dirname, "checkbox-acceptance/macos-target/TargetProtocol.swift"), "utf8");
  const appKitSrc = fs.readFileSync(path.join(__dirname, "checkbox-acceptance/macos-target/AppKitTargetMain.swift"), "utf8");
  assert.ok(targetProtoSrc.includes("guard stdoutNonBlockingReady else"), "TargetProtocol.swift writeJsonObject must fail-closed if O_NONBLOCK failed");
  assert.ok(appKitSrc.includes("guard BoundedNdjsonChannel.configureNonBlockingFd(STDOUT_FILENO) else"), "AppKitTargetMain.swift must refuse blocking fallback on fcntl failure");
});

test("Check #5 native pointerObservation integration: strict v1 8-key gate, inter-poll micro-movement snap-back, conflict preservation, and zero coordinate leakage", async () => {
  // 1. Direct validator unit checks: valid zero, non-zero signals, malformed extra keys/coords, invalid flags
  const okEval = evaluateNativePointerObservation(makeValidZeroPointerObservation());
  assert.equal(okEval.status, "passed");
  assert.equal(okEval.verdict, "no_motion_observed");

  const snapBackEval = evaluateNativePointerObservation(makeValidZeroPointerObservation({
    observedExternalMouseEvents: 2,
    netCursorDisplacement: 0,
  }));
  assert.equal(snapBackEval.status, "failed");
  assert.equal(snapBackEval.reason, "native_pointer_motion_detected");
  assert.deepEqual(snapBackEval.detectedSignals, ["external_mouse_events"]);

  const leakedCoordsEval = evaluateNativePointerObservation({
    ...makeValidZeroPointerObservation(),
    x: 412,
    y: 789,
    debugRaw: "secret",
  });
  assert.equal(leakedCoordsEval.status, "unverified");
  assert.equal(leakedCoordsEval.reason, "native_pointer_observation_malformed");
  assert.equal(leakedCoordsEval.sanitizedRaw, null);
  assert.equal(JSON.stringify(leakedCoordsEval).includes("412"), false);
  assert.equal(JSON.stringify(leakedCoordsEval).includes("debugRaw"), false);

  for (const badPayload of [
    null,
    undefined,
    [],
    { ...makeValidZeroPointerObservation(), version: 2 },
    { ...makeValidZeroPointerObservation(), version: "1" },
    { ...makeValidZeroPointerObservation(), windowComplete: false },
    { ...makeValidZeroPointerObservation(), invalidReasons: ["listener_faulted"] },
    { ...makeValidZeroPointerObservation(), observationValid: false, invalidReasons: ["unknown_reason"] },
    { ...makeValidZeroPointerObservation(), observedExternalMouseEvents: -1 },
    { ...makeValidZeroPointerObservation(), observedOwnMouseEchoEvents: 1.5 },
    { ...makeValidZeroPointerObservation(), controlEpochDelta: "0" },
    { ...makeValidZeroPointerObservation(), netCursorDisplacement: Number.NaN },
  ]) {
    const r = evaluateNativePointerObservation(badPayload);
    assert.equal(r.status, "unverified", `bad payload ${JSON.stringify(badPayload)} must be unverified`);
  }

  // 2. End-to-end positive control: polling passed + valid complete all-zero native -> passed + verdict=no_motion_observed, zero coordinates leaked
  {
    const { harness } = await createStrictNegativeFixture({
      pointerObservation: makeValidZeroPointerObservation(),
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, true);
      assert.equal(res.verified, true);
      assert.equal(res.checks.cursor_displacement.status, "passed");
      assert.equal(res.checks.cursor_displacement.verdict, "no_motion_observed");
      assert.equal(res.checks.cursor_displacement.polling_status, "passed");
      assert.equal(res.checks.cursor_displacement.native_pointer_observation.status, "no_motion_observed");
      assert.equal(Object.prototype.hasOwnProperty.call(res.checks.cursor_displacement, "baseline"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(res.checks.cursor_displacement, "final"), false);
    } finally {
      await harness.dispose();
    }
  }

  // 3. Inter-poll micro-movement & snap-back (polling max_displacement_px===0 AND netCursorDisplacement===0,
  //    but observedExternalMouseEvents>0) + own echo + epoch delta + non-zero netCursorDisplacement MUST ALL FAIL!
  const nativeMotionCases = [
    {
      name: "zero_net_micro_movement_snap_back",
      obs: makeValidZeroPointerObservation({ observedExternalMouseEvents: 2, netCursorDisplacement: 0 }),
      expectSignal: "external_mouse_events",
    },
    {
      name: "own_mouse_echo_events",
      obs: makeValidZeroPointerObservation({ observedOwnMouseEchoEvents: 1 }),
      expectSignal: "own_mouse_echo_events",
    },
    {
      name: "control_epoch_delta",
      obs: makeValidZeroPointerObservation({ controlEpochDelta: 1 }),
      expectSignal: "control_epoch_delta",
    },
    {
      name: "nonzero_net_cursor_displacement",
      obs: makeValidZeroPointerObservation({ netCursorDisplacement: 0.25 }),
      expectSignal: "net_cursor_displacement",
    },
  ];
  for (const { name, obs, expectSignal } of nativeMotionCases) {
    const { harness } = await createStrictNegativeFixture({ pointerObservation: obs });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${name}: must fail`);
      assert.equal(res.verified, false, `${name}: must not verify`);
      assert.equal(res.errorCode, "cursor_moved_during_dispatch", `${name}: expected cursor_moved_during_dispatch`);
      assert.equal(res.checks.cursor_displacement.status, "failed", `${name}: check #5 must fail`);
      assert.equal(res.checks.cursor_displacement.reason, "native_pointer_motion_detected", `${name}: reason`);
      assert.equal(res.checks.cursor_displacement.polling_status, "passed", `${name}: polling saw 0 displacement`);
      assert.ok(res.checks.cursor_displacement.detected_signals.includes(expectSignal), `${name}: missing signal ${expectSignal}`);
    } finally {
      await harness.dispose();
    }
  }

  // 4. Legacy backend omitting pointerObservation -> unverified (NEVER fake-pass)
  {
    const { harness } = await createStrictNegativeFixture({ pointerObservation: undefined });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false);
      assert.equal(res.verified, false);
      assert.equal(res.errorCode, "acceptance_evidence_unverified");
      assert.equal(res.checks.cursor_displacement.status, "unverified");
      assert.equal(res.checks.cursor_displacement.reason, "native_pointer_observation_invalid");
      assert.ok(res.checks.cursor_displacement.native_pointer_observation.invalid_reasons.includes("legacy_backend_missing_evidence"));
    } finally {
      await harness.dispose();
    }
  }

  // 5. Direct hostController returning missing OR malformed/coordinate-leaking pointerObservation -> unverified + zero coordinate/extra-key leakage!
  for (const { name, rawObs, expectReason } of [
    { name: "host_missing_obs", rawObs: undefined, expectReason: "native_pointer_observation_missing" },
    {
      name: "host_leaked_coords_extra_keys",
      rawObs: { ...makeValidZeroPointerObservation(), x: 777, y: 888, extraRawField: "LEAK_ME_NOT" },
      expectReason: "native_pointer_observation_malformed",
    },
    {
      name: "host_invalid_obs",
      rawObs: {
        version: 1, observationValid: false, windowComplete: false, invalidReasons: ["listener_faulted"],
        observedExternalMouseEvents: null, observedOwnMouseEchoEvents: null, controlEpochDelta: null, netCursorDisplacement: null,
      },
      expectReason: "native_pointer_observation_invalid",
    },
  ]) {
    let childRef = null;
    let dispatchPending = false;
    let releaseDispatch = null;
    let hudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false };
    let nextPid = 98500;
    const CONTROL_PID = 7600;
    const hostController = {
      getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
      getStateSnapshot: () => ({
        enabled: true,
        frame_generation: "gen-obs-host-1",
        control_epoch: 1,
        cooldown_remaining_ms: 0,
        foreground_window: { pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" },
        last_activity: null,
      }),
      cancelActiveInput: async () => ({ ok: true, released_inputs: [] }),
      experimentalSetCheckboxState: async (args) => {
        hudState = { observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true };
        dispatchPending = true;
        await new Promise((resolve) => {
          const keepAlive = setTimeout(resolve, 200);
          releaseDispatch = () => { clearTimeout(keepAlive); resolve(); };
        });
        dispatchPending = false;
        releaseDispatch = null;
        childRef.checked = args.target_checked;
        childRef.actionCount += 1;
        return {
          ok: true,
          dispatched: true,
          changed: true,
          actual_checked: true,
          foreground_changed: false,
          unfilteredHostSecret: "SHOULD_BE_STRIPPED",
          ...(rawObs !== undefined ? { pointerObservation: rawObs } : {}),
        };
      },
    };
    const hHost = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "darwin",
      controlProcessPid: CONTROL_PID,
      hostController,
      foregroundWindowSampler: async () => ({ pid: CONTROL_PID, app_name: "FlopsDev", title: "Host" }),
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 10,
      cursorPollIntervalMs: 5,
      spawnImpl: (_exe, _args, opts) => {
        childRef = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin);
        return childRef;
      },
      focusProbe: {
        captureBefore: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2 }),
        captureAfter: async () => ({ observed: true, windowHasFocus: true, inputFocused: true, selectionStart: 0, selectionEnd: 2, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0 }),
      },
      hudObserver: {
        resetRun: async () => { hudState = { observed: true, shownDuringRun: false, windowVisible: false, labelMatched: false }; },
        getVisibilitySnapshot: async () => hudState,
      },
      cursorSampler: () => {
        if (dispatchPending && releaseDispatch) { const d = releaseDispatch; releaseDispatch = null; setImmediate(d); }
        return { x: 250, y: 350 };
      },
    });
    try {
      assert.equal((await hHost.launchControlledTarget()).ok, true);
      const res = await hHost.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${name}: must not pass`);
      assert.equal(res.errorCode, "acceptance_evidence_unverified", `${name}: must be unverified`);
      assert.equal(res.checks.cursor_displacement.status, "unverified", `${name}: check #5 unverified`);
      assert.equal(res.checks.cursor_displacement.reason, expectReason, `${name}: reason`);
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes("LEAK_ME_NOT"), false, `${name}: must strip malformed pointerObservation extra keys`);
      assert.equal(serialized.includes("SHOULD_BE_STRIPPED"), false, `${name}: must strip unfiltered controller_result keys`);
      assert.equal(serialized.includes("777"), false, `${name}: must not echo raw coordinates`);
    } finally {
      await hHost.dispose();
    }
  }

  // 6. Conflicts:
  //    (6a) Polling FAILED + native valid all-zero -> MUST stay FAILED (native zero never overrides polling failure!)
  //    (6b) Polling FAILED + native missing/invalid -> MUST stay FAILED (missing native never downgrades explicit polling failure to unverified!)
  for (const [name, obsOverride] of [
    ["polling_failed_vs_native_zero", makeValidZeroPointerObservation()],
    ["polling_failed_vs_native_missing", undefined],
  ]) {
    let cursorPt = { x: 100, y: 100 };
    const { harness } = await createStrictNegativeFixture({
      pointerObservation: obsOverride,
      cursorSampler: ({ isDispatchPending, releaseDispatch }) => {
        if (isDispatchPending()) {
          cursorPt = { x: 280, y: 100 };
          releaseDispatch();
        }
        return cursorPt;
      },
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false, `${name}: must fail`);
      assert.equal(res.errorCode, "cursor_moved_during_dispatch", `${name}: must keep explicit failure errorCode`);
      assert.equal(res.checks.cursor_displacement.status, "failed", `${name}: must keep status='failed'`);
      assert.equal(res.checks.cursor_displacement.polling_status, "failed");
    } finally {
      await harness.dispose();
    }
  }

  //    (6c) Polling UNVERIFIED (0 in_dispatch samples) + native valid all-zero -> MUST stay UNVERIFIED (native never replaces missing in_dispatch!)
  {
    const { harness } = await createStrictNegativeFixture({
      onSetCheckboxState: async () => {},
      pointerObservation: makeValidZeroPointerObservation(),
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "acceptance_evidence_unverified");
      assert.equal(res.checks.cursor_displacement.status, "unverified");
      assert.equal(res.checks.cursor_displacement.reason, "missing_in_dispatch_cursor_sample");
      assert.equal(res.checks.cursor_displacement.native_pointer_observation.status, "no_motion_observed");
    } finally {
      await harness.dispose();
    }
  }

  //    (6d) Polling UNVERIFIED (0 in_dispatch samples) + native detected motion -> MUST FAIL (never pass or hide proven motion!)
  {
    const { harness } = await createStrictNegativeFixture({
      onSetCheckboxState: async () => {},
      pointerObservation: makeValidZeroPointerObservation({ observedExternalMouseEvents: 1 }),
    });
    try {
      const res = await harness.runStandardCheckboxCheck();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "cursor_moved_during_dispatch");
      assert.equal(res.checks.cursor_displacement.status, "failed");
      assert.equal(res.checks.cursor_displacement.reason, "native_pointer_motion_detected");
      assert.equal(res.checks.cursor_displacement.polling_status, "unverified");
      assert.equal(res.checks.cursor_displacement.polling_reason, "missing_in_dispatch_cursor_sample");
    } finally {
      await harness.dispose();
    }
  }
});

test("Dev host adapter layer (win32 lifecycle mock ONLY — NOT a macOS live-identity positive control): Electron 45 window factory load lifecycle, isolated sandbox preload, main-frame private IPC, anti-forgery, and 6-channel checks", async () => {
  // 1. Static source security invariants: zero main-world script/bridge, zero global ipcMain, zero executeJavaScript
  const htmlText = fs.readFileSync(CONTROL_PAGE_HTML_PATH, "utf8");
  const preloadSrc = fs.readFileSync(CONTROL_WINDOW_PRELOAD_PATH, "utf8");
  const factorySrc = fs.readFileSync(path.join(__dirname, "checkbox-acceptance/electronControlWindowFactory.js"), "utf8");
  const adapterSrc = fs.readFileSync(path.join(__dirname, "checkbox-acceptance/devHostAdapter.js"), "utf8");

  assert.ok(htmlText.includes(CONTROL_PAGE_PROBE_SAMPLE_TEXT));
  assert.ok(htmlText.includes("script-src 'none'"), "controlPage.html must disable main-world JS via script-src 'none'");
  assert.equal(/<script\b/i.test(htmlText), false, "controlPage.html must contain ZERO <script> tags");
  assert.equal(/https?:\/\//i.test(htmlText), false, "controlPage.html must contain ZERO external URLs");
  assert.ok(htmlText.includes('id="btn-launch" type="button" disabled'));
  assert.ok(htmlText.includes('id="btn-start" class="primary" type="button" disabled'));
  assert.ok(htmlText.includes('id="btn-stop" class="danger" type="button" disabled'));

  const stripJsComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const preloadCode = stripJsComments(preloadSrc);
  const factoryCode = stripJsComments(factorySrc);
  const adapterCode = stripJsComments(adapterSrc);

  assert.equal(preloadCode.includes("contextBridge"), false, "sandbox preload must NOT expose main-world bridge");
  assert.equal(preloadCode.includes("exposeInMainWorld"), false, "sandbox preload must NOT expose anything to main world");
  assert.equal(/\brequire\(\s*["'](?:node:)?(?:fs|path|child_process|http|https|net)["']\s*\)/.test(preloadCode), false, "sandbox preload must only require electron");
  assert.equal(factoryCode.includes("ipcMain"), false, "window factory must use per-WebContents wc.ipc, NEVER global ipcMain");
  assert.equal(adapterCode.includes("ipcMain"), false, "adapter must NEVER use global ipcMain");
  assert.equal(adapterCode.includes("executeJavaScript"), false, "adapter must NEVER call executeJavaScript");

  assert.equal(CONTROL_WINDOW_WEB_PREFERENCES.contextIsolation, true);
  assert.equal(CONTROL_WINDOW_WEB_PREFERENCES.nodeIntegration, false);
  assert.equal(CONTROL_WINDOW_WEB_PREFERENCES.sandbox, true);
  assert.equal(CONTROL_WINDOW_WEB_PREFERENCES.webSecurity, true);
  assert.equal(CONTROL_WINDOW_WEB_PREFERENCES.preload, CONTROL_WINDOW_PRELOAD_PATH);

  // Helper that ACTUALLY executes real controlWindowPreload.js in an isolated sandboxed VM (ONLY require("electron").ipcRenderer!)
  function runRealPreloadInSandbox({ omitElements = false, initialReadyState = "loading" } = {}) {
    const makeNode = (id, props = {}) => {
      const listeners = new Map();
      return {
        id,
        ...props,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(ev) {
          const event = {
            type: ev.type,
            isTrusted: ev.isTrusted === true,
            cancelable: ev.cancelable !== false,
            defaultPrevented: false,
            preventDefault() {
              if (this.cancelable) this.defaultPrevented = true;
            },
          };
          for (const fn of listeners.get(ev.type) || []) fn(event);
          return event;
        },
      };
    };

    let docHasFocus = true;
    const probeInput = makeNode("probe-input", { value: CONTROL_PAGE_PROBE_SAMPLE_TEXT, selectionStart: 4, selectionEnd: 12 });
    const statusEl = makeNode("status", { textContent: "Blocked: waiting for trusted host binding." });
    const btnLaunch = makeNode("btn-launch", { disabled: true });
    const btnStart = makeNode("btn-start", { disabled: true });
    const btnStop = makeNode("btn-stop", { disabled: true });
    const elements = omitElements
      ? {}
      : { "probe-input": probeInput, status: statusEl, "btn-launch": btnLaunch, "btn-start": btnStart, "btn-stop": btnStop };

    const winNode = makeNode("window", {});
    const docNode = makeNode("document", {
      readyState: initialReadyState,
      activeElement: probeInput,
      hasFocus: () => docHasFocus,
      getElementById: (id) => elements[id] || null,
    });

    const rendererListeners = new Map();
    const sentToHost = [];
    let hostDeliverFn = null;
    const ipcRenderer = {
      on(channel, fn) {
        if (!rendererListeners.has(channel)) rendererListeners.set(channel, []);
        rendererListeners.get(channel).push(fn);
      },
      send(channel, ...args) {
        sentToHost.push({ channel, args });
        if (typeof hostDeliverFn === "function") hostDeliverFn(channel, ...args);
      },
    };

    // Strict sandbox: ONLY require("electron") -> { ipcRenderer }; NO fs/path/process/global Node APIs!
    const sandboxRequire = (mod) => {
      if (mod === "electron") return { ipcRenderer };
      throw new Error(`Sandbox preload attempted forbidden require('${mod}')`);
    };

    const sandbox = {
      require: sandboxRequire,
      window: winNode,
      document: docNode,
      Date,
      Object,
      Boolean,
      String,
      Promise,
    };
    winNode.window = winNode;
    winNode.document = docNode;

    const ctx = vm.createContext(sandbox);
    vm.runInContext(preloadSrc, ctx, { filename: CONTROL_WINDOW_PRELOAD_PATH });

    return {
      winNode,
      docNode,
      probeInput,
      statusEl,
      btnLaunch,
      btnStart,
      btnStop,
      sentToHost,
      setHostDeliver(fn) { hostDeliverFn = fn; },
      deliverFromHost(channel, ...args) {
        for (const fn of rendererListeners.get(channel) || []) {
          fn({}, ...args);
        }
      },
      fireDomContentLoaded() {
        docNode.readyState = "interactive";
        docNode.dispatchEvent({ type: "DOMContentLoaded", isTrusted: true });
      },
      clickButton(btn, { isTrusted = true } = {}) {
        const md = btn.dispatchEvent({ type: "mousedown", isTrusted, cancelable: true });
        if (!md.defaultPrevented && !btn.disabled) {
          if (docNode.activeElement === probeInput) {
            docNode.activeElement = btn;
            probeInput.dispatchEvent({ type: "blur", isTrusted });
          }
        }
        const ck = btn.dispatchEvent({ type: "click", isTrusted, cancelable: true });
        return { mousedownEvent: md, clickEvent: ck };
      },
    };
  }

  // 1a. Real preload BEFORE host bind: buttons stay disabled, clicking sends 0 IPC, zero main-world globals exposed!
  {
    const pre = runRealPreloadInSandbox({ initialReadyState: "loading" });
    pre.fireDomContentLoaded();
    assert.equal(pre.btnLaunch.disabled, true);
    assert.equal(pre.btnStart.disabled, true);
    assert.equal(pre.btnStop.disabled, true);
    assert.equal(pre.winNode.__flopsAcceptanceHostBridge, undefined, "main world must have ZERO action bridge");
    assert.equal(pre.winNode.__flopsAcceptanceProbe, undefined, "main world must have ZERO probe global");
    pre.clickButton(pre.btnStart, { isTrusted: true });
    assert.equal(pre.sentToHost.length, 0);
  }

  // Realistic Electron 45 BrowserWindow double that models async initial load, provisional->committed mainFrame swap,
  // per-WebContents wc.ipc, and executes the REAL controlWindowPreload.js file!
  function createFakeElectronBrowserWindowClass(behavior = {}) {
    const instances = [];
    class FakeElectron45BrowserWindow extends EventEmitter {
      constructor(opts) {
        super();
        this.ctorOpts = opts;
        this._destroyed = false;
        this._focused = true;
        this.closeCalls = 0;
        this.windowOpenHandler = null;
        this.preloadSandbox = null;

        const wc = new EventEmitter();
        wc.id = behavior.webContentsId ?? 4501;
        wc.ipc = new EventEmitter();
        wc.setWindowOpenHandler = (fn) => { this.windowOpenHandler = fn; };

        if (!behavior.omitGetLastWebPrefs) {
          wc.getLastWebPreferences = () => (behavior.overrideLastWebPrefs !== undefined ? behavior.overrideLastWebPrefs : opts.webPreferences);
        }

        // Starts on provisional about:blank frame (routingId=1) before loadURL commits!
        this.provisionalFrame = {
          routingId: 1,
          processId: 100,
          frameTreeNodeId: 1,
          url: "about:blank",
          parent: null,
          send: () => {},
        };
        wc.mainFrame = this.provisionalFrame;
        this.webContents = wc;
        instances.push(this);
      }

      isDestroyed() { return this._destroyed; }
      isFocused() { return !this._destroyed && this._focused; }
      close() {
        if (this._destroyed) return;
        this.closeCalls += 1;
        this._destroyed = true;
        this._focused = false;
        this.emit("closed");
      }
      destroy() { this.close(); }

      loadURL(url) {
        return new Promise((resolve, reject) => {
          setImmediate(() => {
            if (this._destroyed) return resolve();
            if (behavior.rejectLoadUrl) {
              return reject(new Error("ERR_LOAD_REJECTED"));
            }
            if (behavior.closeMidLoad) {
              this.close();
              return resolve();
            }
            if (behavior.failLoad) {
              this.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", url, true);
              return resolve();
            }
            if (behavior.crashMidLoad) {
              this.webContents.emit("render-process-gone", {}, { reason: "crashed" });
              return resolve();
            }

            const commitUrl = behavior.commitWrongUrl || url;
            const navEv = { preventDefault: () => {} };
            this.webContents.emit("will-navigate", navEv, commitUrl);
            if (this._destroyed) return resolve();
            this.webContents.emit("did-start-navigation", {}, commitUrl, false, true);
            if (this._destroyed) return resolve();

            // Simulate Electron 45 frame swap on commit: new mainFrame with routingId=2!
            const committedFrame = {
              routingId: 2,
              processId: 100,
              frameTreeNodeId: 1,
              url: commitUrl,
              parent: null,
              send: (channel, ...args) => {
                if (this.preloadSandbox && !behavior.suppressBindAck) {
                  this.preloadSandbox.deliverFromHost(channel, ...args);
                }
              },
            };
            this.committedFrame = committedFrame;
            this.webContents.mainFrame = committedFrame;
            this.webContents.emit("did-navigate", {}, commitUrl);
            if (this._destroyed) return resolve();

            // Execute REAL controlWindowPreload.js in isolated sandbox!
            if (!behavior.skipPreloadExecution) {
              this.preloadSandbox = runRealPreloadInSandbox({
                omitElements: Boolean(behavior.omitPreloadDomElements),
                initialReadyState: "loading",
              });
              this.preloadSandbox.setHostDeliver((channel, ...args) => {
                // Deliver over per-WebContents wc.ipc with real Chromium event { sender, senderFrame }!
                this.webContents.ipc.emit(channel, { sender: this.webContents, senderFrame: committedFrame }, ...args);
              });
              this.preloadSandbox.fireDomContentLoaded();
            }

            this.webContents.emit("did-finish-load");
            resolve();
          });
        });
      }
    }
    FakeElectron45BrowserWindow.instances = instances;
    return FakeElectron45BrowserWindow;
  }

  class MockHudWindow extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this._visible = false;
      this.webContents = new EventEmitter();
      this.webContents.executeJavaScript = async () => undefined;
      this.webContents.send = () => {};
      this.webContents.isDestroyed = () => this._destroyed;
    }
    loadFile() { this.webContents.emit("did-finish-load"); }
    loadURL() { this.webContents.emit("did-finish-load"); }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    showInactive() { if (!this._destroyed) this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return !this._destroyed && this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  // Note: This headless fixture uses platform="win32" STRICTLY to exercise BrowserWindow/preload/IPC/6-channel
  // adapter lifecycle without relaxing macOS unforgeable host-identity rules (NOT a macOS positive control,
  // and does NOT relax Windows gates). Real macOS host identity is verified separately by B4 + devHostBootstrap tests.
  const CONTROL_PID = 8100;
  const fakeFs = { existsSync: (p) => p === "/Users/dev/Flops/build/flops-win32-checkbox-target.exe" };
  const baseHostVerification = {
    isPackaged: false,
    platform: "win32",
    controlProcessPid: CONTROL_PID,
    targetExecutablePath: "/Users/dev/Flops/build/flops-win32-checkbox-target.exe",
    appIdentity: {
      verified: true,
      source: "host_app_bundle",
      isRawElectron: false,
      translocated: false,
      executablePath: "/Users/dev/FlopsDesktop/FlopsDesktop.exe",
    },
    isolation: {
      isolatedUserDataDir: "/Users/dev/.flops-acceptance-isolated-user-data",
      defaultUserDataDir: "/Users/dev/Library/Application Support/FlopsDesktop",
      resumeDisabled: true,
      officialSwitchBound: true,
    },
  };

  const makeMockController = () => ({
    getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
    getStateSnapshot: () => ({ enabled: true, frame_generation: "g1", control_epoch: 1, cooldown_remaining_ms: 0 }),
    experimentalSetCheckboxState: async () => ({ ok: true, dispatched: true }),
    cancelActiveInput: async () => ({ ok: true, released_inputs: [] }),
    readLiveForegroundWindowInternal: async () => ({ pid: CONTROL_PID }),
    getHudObservationInternal: () => ({ window_alive: true, window_visible: true, content_loaded: true, actual_shown_seq: 1, label_delivered_seq: 1 }),
  });

  const dummyTrustedFactory = createElectronControlWindowFactory({
    BrowserWindow: createFakeElectronBrowserWindowClass(),
  });

  // 2. Fail-closed verification gate negatives (including rejecting arbitrary untrusted factories & renderer/env self-claims!)
  const gateNegatives = [
    { name: "missing_host_verification", args: { hostVerification: null }, expectCode: "host_verification_required" },
    { name: "packaged_build", args: { hostVerification: { ...baseHostVerification, isPackaged: true } }, expectCode: "packaged_build_forbidden" },
    {
      name: "renderer_self_claimed_identity",
      args: { hostVerification: { ...baseHostVerification, appIdentity: { ...baseHostVerification.appIdentity, source: "renderer" } } },
      expectCode: "untrusted_live_identity",
    },
    {
      name: "env_self_claimed_identity",
      args: {
        hostVerification: { ...baseHostVerification, appIdentity: { ...baseHostVerification.appIdentity, source: "env" } },
        env: { [ACCEPTANCE_ENV_FLAG]: "1", FLOPS_TRUSTED_DEV: "1" },
      },
      expectCode: "untrusted_live_identity",
    },
    {
      name: "darwin_plain_object_forged_identity_rejected",
      args: {
        hostVerification: {
          ...baseHostVerification,
          platform: "darwin",
          controlProcessPid: process.pid,
          appIdentity: {
            verified: true,
            source: MACOS_IDENTITY_SOURCE,
            isRawElectron: false,
            translocated: false,
            bundleId: MACOS_DEV_ACCEPT_BUNDLE_ID,
            teamId: "ABCDE12345",
            executablePath: resolveExpectedMacosDevAcceptPaths().executablePath,
          },
        },
      },
      expectCode: "untrusted_live_identity",
    },
    {
      name: "raw_electron_executable",
      args: {
        hostVerification: {
          ...baseHostVerification,
          appIdentity: { ...baseHostVerification.appIdentity, executablePath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" },
        },
      },
      expectCode: "untrusted_live_identity",
    },
    {
      name: "shared_default_user_data_dir",
      args: {
        hostVerification: {
          ...baseHostVerification,
          isolation: { ...baseHostVerification.isolation, isolatedUserDataDir: "/Users/dev/Library/Application Support/FlopsDesktop" },
        },
      },
      expectCode: "missing_isolated_user_data",
    },
    {
      name: "resume_not_disabled",
      args: { hostVerification: { ...baseHostVerification, isolation: { ...baseHostVerification.isolation, resumeDisabled: false } } },
      expectCode: "macos_resume_not_disabled",
    },
    {
      name: "official_switch_not_bound",
      args: { hostVerification: { ...baseHostVerification, isolation: { ...baseHostVerification.isolation, officialSwitchBound: false } } },
      expectCode: "official_switch_not_bound",
    },
    {
      name: "selftest_double_forbidden",
      args: { hostVerification: { ...baseHostVerification, selftestPipeDoubleMode: true } },
      expectCode: "selftest_double_forbidden_in_live_or_host",
    },
    {
      name: "tmp_target_binary_forbidden",
      args: { hostVerification: { ...baseHostVerification, targetExecutablePath: "/tmp/flops-target" } },
      expectCode: "untrusted_tmp_binary_forbidden",
    },
    {
      name: "missing_target_binary_on_disk",
      args: { hostVerification: { ...baseHostVerification, targetExecutablePath: "/Users/dev/Flops/build/does-not-exist" } },
      expectCode: "target_binary_not_found",
    },
    {
      name: "host_controller_missing_internal_observers",
      args: {
        hostController: {
          getBridgeInfo: () => ({}),
          getStateSnapshot: () => ({ enabled: true }),
          experimentalSetCheckboxState: async () => ({}),
          cancelActiveInput: async () => ({}),
        },
      },
      expectCode: "invalid_host_controller",
    },
    { name: "missing_screen_getCursorScreenPoint", args: { screen: {} }, expectCode: "cursor_screen_api_required" },
    { name: "missing_control_window_factory", args: { controlWindowFactory: null }, expectCode: "control_window_factory_required" },
    {
      name: "arbitrary_untrusted_factory_self_claiming_ok",
      args: { controlWindowFactory: async () => ({ ok: true, fixedActionsBound: true }) },
      expectCode: "untrusted_control_window_factory",
    },
  ];

  for (const { name, args, expectCode } of gateNegatives) {
    const res = validateDevHostVerification({
      hostVerification: baseHostVerification,
      hostController: makeMockController(),
      screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
      controlWindowFactory: dummyTrustedFactory,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      fsImpl: fakeFs,
      ...args,
    });
    assert.equal(res.ok, false, `${name}: must fail`);
    assert.equal(res.errorCode, expectCode, `${name}: expected ${expectCode}, got ${res.errorCode}`);
  }

  // 3. Full end-to-end fixture using REAL createElectronControlWindowFactory + REAL controlWindowPreload.js + REAL createComputerUseController!
  const createRealDevHostFixture = (overrides = {}) => {
    let hostEnabled = overrides.initialHostEnabled ?? false;
    let hostWriteCalls = 0;
    let fakeNow = 50000;
    let cooldownRemainingMs = overrides.initialCooldownMs ?? 0;
    let controlEpoch = 1;
    let cursorPoint = { x: 400, y: 300 };
    let cursorPointCalls = 0;
    let cursorPointHook = overrides.cursorPointHook || null;
    let dispatchPending = false;
    let releaseDispatch = null;
    let onDispatchHook = overrides.onDispatchHook || null;
    let childRef = null;
    let nextPid = 99100;

    const FakeBW = createFakeElectronBrowserWindowClass(overrides.windowBehavior || {});
    const factory = createElectronControlWindowFactory({
      BrowserWindow: FakeBW,
      loadTimeoutMs: overrides.loadTimeoutMs ?? 1000,
      bindAckTimeoutMs: overrides.bindAckTimeoutMs ?? 250,
    });

    const fgObj = { pid: CONTROL_PID, app_name: "FlopsDev", title: "Flops Offline Checkbox Acceptance (Dev Host)" };
    const backend = {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy: true,
        faultListenerLost: false,
        cooldownRemainingMs,
        controlEpoch,
        foregroundWindow: fgObj,
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => fgObj,
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      captureDisplay: async () => ({ ok: true, imageBase64: "", mimeType: "image/png", imageWidth: 100, imageHeight: 100 }),
      setCheckboxState: async (payload) => {
        dispatchPending = true;
        if (typeof onDispatchHook === "function") {
          await onDispatchHook({ winRef: FakeBW.instances[FakeBW.instances.length - 1], childRef, payload });
        }
        await new Promise((resolve) => {
          const keepAlive = setTimeout(resolve, 200);
          releaseDispatch = () => { clearTimeout(keepAlive); resolve(); };
        });
        dispatchPending = false;
        releaseDispatch = null;
        if (childRef) {
          childRef.checked = payload.targetChecked;
          childRef.actionCount += 1;
        }
        return {
          ok: true,
          dispatched: true,
          changed: true,
          alreadyInTargetState: false,
          actualChecked: payload.targetChecked,
          expectedChecked: payload.expectedChecked,
          targetChecked: payload.targetChecked,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "verified",
          pointerObservation: makeValidZeroPointerObservation(),
        };
      },
      destroy: () => { throw new Error("Adapter MUST NEVER destroy injected hostController/backend!"); },
    };

    const realHostController = createComputerUseController({
      platform: "win32",
      BrowserWindow: MockHudWindow,
      screen: makeFakeScreen(),
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: hostEnabled }),
        writeWindowCloseSetting: () => {
          hostWriteCalls += 1;
          throw new Error("Adapter MUST NEVER mutate official host switch/settings!");
        },
      },
      backendOverride: backend,
      experimentalDirectUiEnabled: true,
    });

    const realScreen = {
      getCursorScreenPoint: () => {
        cursorPointCalls += 1;
        if (dispatchPending && releaseDispatch) {
          const d = releaseDispatch;
          releaseDispatch = null;
          setImmediate(d);
        }
        if (typeof cursorPointHook === "function") {
          return cursorPointHook({ cursorPointCalls, dispatchPending });
        }
        return cursorPoint;
      },
    };

    const spawnedChildren = [];
    const adapter = createDevHostCheckboxAcceptanceAdapter({
      hostVerification: baseHostVerification,
      hostController: realHostController,
      screen: realScreen,
      controlWindowFactory: factory,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      fsImpl: fakeFs,
      spawnImpl: (_exe, _args, opts) => {
        childRef = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32);
        spawnedChildren.push(childRef);
        return childRef;
      },
      now: () => fakeNow,
      sleepImpl: async (ms) => {
        fakeNow += ms;
        if (cooldownRemainingMs > 0) cooldownRemainingMs = Math.max(0, cooldownRemainingMs - ms);
        await new Promise((r) => setTimeout(r, Math.min(ms, 25)));
      },
      settleCountdownMs: overrides.settleCountdownMs ?? 50,
      maxCooldownWaitMs: 300,
      countdownPollIntervalMs: 10,
      postDispatchBlurSettleMs: overrides.postDispatchBlurSettleMs ?? 25,
      cursorPollIntervalMs: 5,
    });

    return {
      adapter,
      realHostController,
      spawnedChildren,
      getWin: () => FakeBW.instances[FakeBW.instances.length - 1] || null,
      getChild: () => childRef,
      getCursorPointCalls: () => cursorPointCalls,
      getHostWriteCalls: () => hostWriteCalls,
      setHostEnabled: (v) => { hostEnabled = Boolean(v); },
    };
  };

  // 2b. Initial-load failure modes, relaxed getLastWebPreferences, and missing bind-ack MUST fail closed and reclaim window!
  for (const { name, windowBehavior, expectCodePrefix } of [
    { name: "initial_did_fail_load", windowBehavior: { failLoad: true }, expectCodePrefix: "control_window_load_failed" },
    { name: "initial_load_rejected", windowBehavior: { rejectLoadUrl: true }, expectCodePrefix: "control_window_load_rejected" },
    { name: "initial_wrong_url_commit", windowBehavior: { commitWrongUrl: "https://evil.example/" }, expectCodePrefix: "control_window_navigated" },
    { name: "closed_mid_load", windowBehavior: { closeMidLoad: true }, expectCodePrefix: "control_window_closed" },
    { name: "crashed_mid_load", windowBehavior: { crashMidLoad: true }, expectCodePrefix: "control_window_render_gone" },
    { name: "preload_bind_ack_timeout", windowBehavior: { suppressBindAck: true }, expectCodePrefix: "preload_bind_ack_timeout" },
    { name: "preload_missing_dom_elements", windowBehavior: { omitPreloadDomElements: true }, expectCodePrefix: "preload_bind_failed" },
    {
      name: "relaxed_nodeIntegration_true",
      windowBehavior: { overrideLastWebPrefs: { ...CONTROL_WINDOW_WEB_PREFERENCES, nodeIntegration: true } },
      expectCodePrefix: "insecure_control_window_preferences",
    },
    {
      name: "relaxed_sandbox_false",
      windowBehavior: { overrideLastWebPrefs: { ...CONTROL_WINDOW_WEB_PREFERENCES, sandbox: false } },
      expectCodePrefix: "insecure_control_window_preferences",
    },
    {
      name: "wrong_preload_path",
      windowBehavior: { overrideLastWebPrefs: { ...CONTROL_WINDOW_WEB_PREFERENCES, preload: "/tmp/evil-preload.js" } },
      expectCodePrefix: "insecure_control_window_preferences",
    },
  ]) {
    const fx = createRealDevHostFixture({ windowBehavior, bindAckTimeoutMs: 80 });
    try {
      const openRes = await fx.adapter.openControlWindow();
      assert.equal(openRes.ok, false, `${name}: openControlWindow must fail`);
      assert.ok(String(openRes.errorCode || "").startsWith(expectCodePrefix), `${name}: expected ${expectCodePrefix}*, got ${openRes.errorCode}`);
      assert.equal(fx.getWin().isDestroyed(), true, `${name}: unqualified/failed window must be reclaimed`);
      assert.equal(fx.adapter.getStatus().control_window_open, false);
    } finally {
      await fx.adapter.dispose();
    }
  }
  assert.equal(verifyRealWebPreferencesIfAvailable({ webContents: {} }).ok, true);

  // 3a. REAL Electron 45 async first load (about:blank routingId=1 -> committed controlPage.html routingId=2)
  //     + REAL controlWindowPreload.js click chains + forged senderFrame rejection + 6-channel PASS!
  {
    const fx = createRealDevHostFixture({ initialHostEnabled: false, initialCooldownMs: 90 });
    try {
      const openRes = await fx.adapter.openControlWindow();
      assert.equal(openRes.ok, true, "legitimate initial own-page load must NOT self-destruct!");
      assert.equal(openRes.main_frame_routing_id, 2, "must bind FINAL committed mainFrame (routingId=2), NOT provisional about:blank (1)");
      assert.equal(openRes.expected_url, EXPECTED_CONTROL_PAGE_URL);
      assert.equal(fx.spawnedChildren.length, 0);
      assert.equal(fx.getHostWriteCalls(), 0);

      const win = fx.getWin();
      const pre = win.preloadSandbox;
      assert.equal(pre.btnLaunch.disabled, false);
      assert.equal(pre.btnStart.disabled, false);
      assert.equal(pre.btnStop.disabled, false);
      assert.equal(pre.winNode.__flopsAcceptanceHostBridge, undefined, "main world must have ZERO action bridge");

      // Verify forged senderFrame (provisional routingId=1 OR subframe parent!=null) on private wc.ipc channel is DROPPED!
      const actionCh = win.webContents.ipc.eventNames().find((n) => String(n).includes(":action:launch_target:"));
      assert.ok(actionCh, "private per-WebContents launch_target channel must be registered");
      win.webContents.ipc.emit(actionCh, { sender: win.webContents, senderFrame: win.provisionalFrame });
      win.webContents.ipc.emit(actionCh, {
        sender: win.webContents,
        senderFrame: { routingId: 3, processId: 100, frameTreeNodeId: 2, url: EXPECTED_CONTROL_PAGE_URL, parent: win.committedFrame },
      });
      assert.equal(fx.spawnedChildren.length, 0, "provisional frame & subframe MUST be rejected by main-process senderFrame check");

      // Untrusted synthetic DOM click (isTrusted=false) blocked by real preload -> 0 IPC!
      const beforeSends = pre.sentToHost.length;
      pre.clickButton(pre.btnLaunch, { isTrusted: false });
      pre.clickButton(pre.btnStart, { isTrusted: false });
      assert.equal(pre.sentToHost.length, beforeSends, "synthetic untrusted DOM clicks must never emit IPC");

      // REAL trusted manual click on #btn-launch -> spawns controlled target!
      pre.clickButton(pre.btnLaunch, { isTrusted: true });
      const lRes = await openRes.getLastActionPromise();
      assert.equal(lRes.ok, true);
      assert.equal(fx.spawnedChildren.length, 1);

      // Re-focus #probe-input with selection [4, 12]; master switch OFF -> preserves focus, refuses without auto-enabling!
      pre.docNode.activeElement = pre.probeInput;
      const offClick = pre.clickButton(pre.btnStart, { isTrusted: true });
      assert.equal(offClick.mousedownEvent.defaultPrevented, true);
      assert.equal(pre.docNode.activeElement, pre.probeInput);
      const offRes = await openRes.getLastActionPromise();
      assert.equal(offRes.ok, false);
      assert.equal(offRes.errorCode, "computer_use_not_enabled");
      assert.equal(offRes.dispatched, false);
      assert.equal(fx.getHostWriteCalls(), 0);

      // User turns official host switch ON -> REAL preload click chain on #btn-start passes all 6 channels!
      fx.setHostEnabled(true);
      const startClick = pre.clickButton(pre.btnStart, { isTrusted: true });
      assert.equal(startClick.mousedownEvent.defaultPrevented, true);
      assert.equal(pre.docNode.activeElement, pre.probeInput);
      const passRes = await openRes.getLastActionPromise();
      assert.equal(passRes.ok, true);
      assert.equal(passRes.verified, true);
      assert.equal(passRes.checks.control_foreground.status, "passed");
      assert.equal(passRes.checks.keyboard_focus.status, "passed");
      assert.equal(passRes.checks.checkbox_state.status, "passed");
      assert.equal(passRes.checks.hud_visibility.status, "passed");
      assert.equal(passRes.checks.hud_visibility.observation_source, "controller_internal_monotonic_baseline");
      assert.equal(passRes.checks.cursor_displacement.status, "passed");
      assert.equal(passRes.checks.cursor_displacement.verdict, "no_motion_observed");
      assert.equal(passRes.checks.target_non_activation.status, "passed");
      assert.ok(fx.getCursorPointCalls() >= 3);
      assert.equal(fx.getHostWriteCalls(), 0);
    } finally {
      const disp = await fx.adapter.dispose();
      assert.equal(disp.ok, true);
      assert.equal(disp.host_controller_preserved, true);
      assert.equal(fx.getWin().isDestroyed(), true);
      assert.equal(fx.getChild().killed, true);
      assert.equal(fx.getWin().webContents.ipc.eventNames().length, 0, "dispose must remove ALL scoped wc.ipc listeners");
    }
  }

  // 3a-stop. Stop button priority via REAL preload click during countdown -> preempts immediately with zero dispatch & stops target!
  {
    const fx = createRealDevHostFixture({ initialHostEnabled: true, initialCooldownMs: 150, settleCountdownMs: 120 });
    try {
      const openRes = await fx.adapter.openControlWindow();
      const pre = fx.getWin().preloadSandbox;
      pre.clickButton(pre.btnLaunch, { isTrusted: true });
      assert.equal((await openRes.getLastActionPromise()).ok, true);

      pre.docNode.activeElement = pre.probeInput;
      pre.clickButton(pre.btnStart, { isTrusted: true });
      const pStart = openRes.getLastActionPromise();

      await new Promise((r) => setTimeout(r, 10));
      const stopClick = pre.clickButton(pre.btnStop, { isTrusted: true });
      assert.equal(stopClick.mousedownEvent.defaultPrevented, true);
      const stopRes = await openRes.getLastActionPromise();
      assert.equal(stopRes.ok, true);
      const startRes = await pStart;
      assert.equal(startRes.ok, false);
      assert.equal(startRes.dispatched, false);
      assert.equal(fx.getChild().killed, true);
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3a-nav. Second navigation (will-navigate) AFTER initial load -> preventDefault, cancel countdown with zero dispatch, reclaim window!
  {
    const fx = createRealDevHostFixture({ initialHostEnabled: true, initialCooldownMs: 150, settleCountdownMs: 120 });
    try {
      const openRes = await fx.adapter.openControlWindow();
      const win = fx.getWin();
      const pre = win.preloadSandbox;
      pre.clickButton(pre.btnLaunch, { isTrusted: true });
      assert.equal((await openRes.getLastActionPromise()).ok, true);

      pre.docNode.activeElement = pre.probeInput;
      pre.clickButton(pre.btnStart, { isTrusted: true });
      const pStart = openRes.getLastActionPromise();

      await new Promise((r) => setTimeout(r, 10));
      let navPrevented = false;
      win.webContents.emit("will-navigate", { preventDefault: () => { navPrevented = true; } }, "https://evil.example/");
      assert.equal(navPrevented, true);
      const startRes = await pStart;
      assert.equal(startRes.ok, false);
      assert.equal(startRes.dispatched, false);
      assert.equal(win.isDestroyed(), true);
      assert.equal(fx.adapter.getStatus().control_window_open, false);
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3a-swap. Frame swap after bind (wc.mainFrame changes to routingId=99) -> action dropped & window invalidated!
  {
    const fx = createRealDevHostFixture({ initialHostEnabled: true, settleCountdownMs: 0 });
    try {
      const openRes = await fx.adapter.openControlWindow();
      assert.equal(openRes.ok, true);
      const win = fx.getWin();
      win.webContents.mainFrame = { routingId: 99, processId: 100, frameTreeNodeId: 1, url: EXPECTED_CONTROL_PAGE_URL, parent: null };
      assert.equal(fx.adapter.getStatus().control_window_open, false, "frame swap must immediately invalidate control window");
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3b. Spoofed renderer cannot hide host BrowserWindow blur during countdown -> cancelled_by_focus_change, zero dispatch!
  {
    const fx = createRealDevHostFixture({ initialHostEnabled: true, initialCooldownMs: 120, settleCountdownMs: 80 });
    try {
      await fx.adapter.openControlWindow();
      assert.equal((await fx.adapter.launchTarget()).ok, true);
      const pRun = fx.adapter.runSingleCheckboxCheck({ userInitiated: true });
      setTimeout(() => {
        fx.getWin()._focused = false;
        fx.getWin().emit("blur");
      }, 10);
      const res = await pRun;
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "cancelled_by_focus_change");
      assert.equal(res.dispatched, false);
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3c. Control window closed during countdown -> cancels with zero dispatch and stops target cleanly!
  {
    const fx = createRealDevHostFixture({ initialHostEnabled: true, initialCooldownMs: 120, settleCountdownMs: 80 });
    try {
      await fx.adapter.openControlWindow();
      assert.equal((await fx.adapter.launchTarget()).ok, true);
      const pRun = fx.adapter.runSingleCheckboxCheck({ userInitiated: true });
      setTimeout(() => { fx.getWin().close(); }, 10);
      const res = await pRun;
      assert.equal(res.ok, false);
      assert.equal(res.dispatched, false);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(fx.getChild().killed, true);
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3d. Delayed host BrowserWindow blur arriving AFTER dispatch during postDispatchBlurSettleMs -> keyboard_focus_lost!
  {
    const fx = createRealDevHostFixture({
      initialHostEnabled: true,
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 40,
      onDispatchHook: async ({ winRef }) => {
        setTimeout(() => { winRef.emit("blur"); }, 12);
      },
    });
    try {
      await fx.adapter.openControlWindow();
      assert.equal((await fx.adapter.launchTarget()).ok, true);
      const res = await fx.adapter.runSingleCheckboxCheck({ userInitiated: true });
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "keyboard_focus_lost");
      assert.equal(res.checks.keyboard_focus.status, "failed");
      assert.ok(res.checks.keyboard_focus.window_blur_count >= 1);
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3e. Selection range mutated in real preload DOM after dispatch -> keyboard_focus_lost!
  {
    const fx = createRealDevHostFixture({
      initialHostEnabled: true,
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 15,
      onDispatchHook: async ({ winRef }) => {
        winRef.preloadSandbox.probeInput.selectionStart = 0;
        winRef.preloadSandbox.probeInput.selectionEnd = 0;
      },
    });
    try {
      await fx.adapter.openControlWindow();
      assert.equal((await fx.adapter.launchTarget()).ok, true);
      const res = await fx.adapter.runSingleCheckboxCheck({ userInitiated: true });
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "keyboard_focus_lost");
      assert.equal(res.checks.keyboard_focus.status, "failed");
      assert.equal(res.checks.keyboard_focus.selection_preserved, false);
    } finally {
      await fx.adapter.dispose();
    }
  }

  // 3f. screen.getCursorScreenPoint() returning NaN -> Check #5 unverified (never falls back to cache)!
  {
    const fx = createRealDevHostFixture({
      initialHostEnabled: true,
      settleCountdownMs: 0,
      postDispatchBlurSettleMs: 15,
      cursorPointHook: ({ dispatchPending }) => (dispatchPending ? { x: Number.NaN, y: 300 } : { x: 400, y: 300 }),
    });
    try {
      await fx.adapter.openControlWindow();
      assert.equal((await fx.adapter.launchTarget()).ok, true);
      const res = await fx.adapter.runSingleCheckboxCheck({ userInitiated: true });
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "acceptance_evidence_unverified");
      assert.equal(res.checks.cursor_displacement.status, "unverified");
    } finally {
      await fx.adapter.dispose();
    }
  }
});

test("Windows targetKind & CLI selftest double protocol closure (windows_win32_non_activating vs headless_pipe_test)", async () => {
  let nextPid = 99500;

  // 1. Profile invariants
  assert.equal(NATIVE_TARGET_SPECS.win32.targetKind, WIN32_TARGET_KINDS.WIN32_GUI);
  assert.equal(NATIVE_TARGET_SPECS.win32.targetKind, "windows_win32_non_activating");
  assert.equal(NATIVE_TARGET_SPECS.win32.elementIdentifier, "2001");
  assert.equal(NATIVE_TARGET_SPECS.win32.elementTitle, "FlopsTarget_NormalCheckbox");
  assert.equal(NATIVE_TARGET_SPECS.win32.windowNativeHandleRequired, true);

  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.targetKind, WIN32_TARGET_KINDS.HEADLESS_PIPE_TEST);
  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.targetKind, "headless_pipe_test");
  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.windowTitle, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.windowTitle);
  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.windowIdentifier, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.windowIdentifier);
  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.elementIdentifier, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.elementIdentifier);
  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.elementTitle, NATIVE_TARGET_SPECS.darwin_headless_pipe_test.elementTitle);
  assert.equal(NATIVE_TARGET_SPECS.win32_headless_pipe_test.windowNativeHandleRequired, false);

  // 2. Live execution and hostController paths strictly forbid Win32 selftestPipeDoubleMode
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: true,
      selftestPipeDoubleMode: true,
      trustedDevIdentity: { verified: true, isRawElectron: false, executablePath: "C:\\FlopsDev\\FlopsDesktop.exe" },
      isolatedUserDataDir: "C:\\Users\\dev\\.flops-isolated-run",
      resumeDisabled: true,
      officialSwitchBound: true,
      hostControllerInjected: true,
      targetExecutablePath: "C:\\FlopsDev\\win32-target.exe",
    }).errorCode,
    "selftest_double_forbidden_in_live_or_host",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      liveExecutionRequested: false,
      hostControllerInjected: true,
      selftestPipeDoubleMode: true,
    }).errorCode,
    "selftest_double_forbidden_in_live_or_host",
  );
  assert.equal(
    assertAcceptanceRuntimeAllowed({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "linux",
      selftestPipeDoubleMode: true,
    }).errorCode,
    "selftest_double_unsupported_platform",
  );

  // 3. Win32 GUI mode positive + parent env hygiene (polluted SELFTEST_DOUBLE=1 MUST be stripped!)
  let observedWinGuiEnv = null;
  const hWinGui = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1", [ENV_KEYS.SELFTEST_DOUBLE]: "1" },
    platform: "win32",
    spawnImpl: (_exe, _args, opts) => {
      observedWinGuiEnv = opts.env;
      return new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32, { platform: "win32" });
    },
    controllerDeps: { screen: makeFakeScreen() },
  });
  try {
    const r = await hWinGui.launchControlledTarget();
    assert.equal(r.ok, true);
    assert.equal(r.target_kind, WIN32_TARGET_KINDS.WIN32_GUI);
    assert.equal(r.window_native_handle, 196942);
    assert.equal(Object.prototype.hasOwnProperty.call(observedWinGuiEnv, ENV_KEYS.SELFTEST_DOUBLE), false, "polluted SELFTEST_DOUBLE must be stripped on Win32 GUI launch");
  } finally {
    await hWinGui.dispose();
  }

  // 4. Win32 CLI selftest double positive: handshake passes with strict windowNativeHandle=0 & SELFTEST_DOUBLE=1,
  //    AND runStandardCheckboxCheck() MUST refuse dispatch with selftest_double_dispatch_forbidden!
  let observedWinCliEnv = null;
  let winCliDispatchCalls = 0;
  const hWinCli = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "win32",
    selftestPipeDoubleMode: true,
    spawnImpl: (_exe, _args, opts) => {
      observedWinCliEnv = opts.env;
      return new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32_headless_pipe_test, {
        platform: "win32",
        windowNativeHandle: 0,
      });
    },
    controllerDeps: {
      screen: makeFakeScreen(),
      backendOverride: {
        getStatus: () => ({ nativeAvailable: true, accessibility: { granted: true }, screenRecording: { granted: true }, listenerHealthy: true }),
        setCheckboxState: async () => { winCliDispatchCalls += 1; return { ok: true, dispatched: true }; },
        destroy: () => {},
      },
    },
  });
  try {
    const lRes = await hWinCli.launchControlledTarget();
    assert.equal(lRes.ok, true);
    assert.equal(lRes.target_kind, WIN32_TARGET_KINDS.HEADLESS_PIPE_TEST);
    assert.equal(lRes.window_native_handle, 0);
    assert.equal(observedWinCliEnv[ENV_KEYS.SELFTEST_DOUBLE], "1");

    hWinCli.setMasterEnabled(true);
    const runRes = await hWinCli.runStandardCheckboxCheck();
    assert.equal(runRes.ok, false);
    assert.equal(runRes.errorCode, "selftest_double_dispatch_forbidden");
    assert.equal(runRes.dispatched, false);
    assert.equal(winCliDispatchCalls, 0);
  } finally {
    await hWinCli.dispose();
  }

  // 5. Win32 GUI mode handshake negatives (zero dispatch): empty/omitted/old-label/wrong-type targetKind, CLI mixed into GUI, invalid/zero HWND
  const badWinGuiCases = [
    { name: "win_gui_omitted_targetKind", childOpts: { omitTargetKind: true } },
    { name: "win_gui_empty_targetKind", childOpts: { spoofTargetKind: "" } },
    { name: "win_gui_old_label_windows_win32_gui", childOpts: { spoofTargetKind: "windows_win32_gui" } },
    { name: "win_gui_macos_kind_spoof", childOpts: { spoofTargetKind: MACOS_TARGET_KINDS.APPKIT_GUI } },
    { name: "win_gui_nonstring_targetKind_bool", childOpts: { spoofTargetKind: true } },
    { name: "win_gui_nonstring_targetKind_num", childOpts: { spoofTargetKind: 2001 } },
    { name: "win_gui_cli_double_mixed_into_gui", childOpts: { spoofTargetKind: WIN32_TARGET_KINDS.HEADLESS_PIPE_TEST, windowNativeHandle: 0 } },
    { name: "win_gui_zero_hwnd", childOpts: { windowNativeHandle: 0 } },
    { name: "win_gui_omitted_hwnd", childOpts: { omitWindowNativeHandle: true } },
    { name: "win_gui_bool_hwnd", childOpts: { windowNativeHandle: true } },
    { name: "win_gui_string_hwnd", childOpts: { windowNativeHandle: "196942" } },
    { name: "win_gui_float_hwnd", childOpts: { windowNativeHandle: 196.5 } },
  ];
  for (const { name, childOpts } of badWinGuiCases) {
    let execCalls = 0;
    const h = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32, {
        platform: "win32",
        ...childOpts,
      }),
      controllerDeps: {
        screen: makeFakeScreen(),
        backendOverride: {
          getStatus: () => ({ nativeAvailable: true, accessibility: { granted: true }, screenRecording: { granted: true }, listenerHealthy: true }),
          setCheckboxState: async () => { execCalls += 1; return { ok: true, dispatched: true }; },
          destroy: () => {},
        },
      },
    });
    try {
      const lRes = await h.launchControlledTarget();
      assert.equal(lRes.ok, false, `${name}: handshake must fail`);
      assert.equal(lRes.errorCode, "controlled_target_verification_failed", `${name}: expected controlled_target_verification_failed`);
      h.setMasterEnabled(true);
      const rRun = await h.runStandardCheckboxCheck();
      assert.equal(rRun.ok, false, `${name}: run must refuse`);
      assert.equal(rRun.dispatched, false, `${name}: zero dispatch`);
      assert.equal(execCalls, 0, `${name}: backend must never be called`);
    } finally {
      await h.dispose();
    }
  }

  // 6. Win32 CLI selftest mode negatives: non-zero/missing/boolean/string handle OR claiming GUI kind -> rejected!
  for (const [name, childOpts] of [
    ["win_cli_nonzero_hwnd", { windowNativeHandle: 196942 }],
    ["win_cli_omitted_hwnd", { omitWindowNativeHandle: true }],
    ["win_cli_null_hwnd", { windowNativeHandle: null }],
    ["win_cli_bool_false_hwnd", { windowNativeHandle: false }],
    ["win_cli_string_zero_hwnd", { windowNativeHandle: "0" }],
    ["win_cli_claims_gui_kind", { spoofTargetKind: WIN32_TARGET_KINDS.WIN32_GUI, windowNativeHandle: 196942 }],
    ["win_cli_claims_old_gui_kind", { spoofTargetKind: "windows_win32_gui", windowNativeHandle: 0 }],
  ]) {
    const h = createOfflineCheckboxAcceptanceHarness({
      isPackaged: false,
      env: { [ACCEPTANCE_ENV_FLAG]: "1" },
      platform: "win32",
      selftestPipeDoubleMode: true,
      spawnImpl: (_exe, _args, opts) => new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.win32_headless_pipe_test, {
        platform: "win32",
        ...childOpts,
      }),
      controllerDeps: { screen: makeFakeScreen() },
    });
    try {
      const lRes = await h.launchControlledTarget();
      assert.equal(lRes.ok, false, `${name}: handshake must fail`);
      assert.equal(lRes.errorCode, "controlled_target_verification_failed", `${name}: expected verification failure`);
    } finally {
      await h.dispose();
    }
  }
});

test("Privacy allowlist projection & Swift strict env/arg/AppKit exit hardening regressions", async () => {
  // 1. Privacy projection: getStatus + success + foreground switch + exception + hud/cursor errors leak ZERO external window metadata or raw error strings
  const CONTROL_PID = 7900;
  const controlFg = {
    pid: CONTROL_PID,
    app_name: "PRIV_SENTINEL_CTRL_APP",
    bundle_id: "com.priv.sentinel.ctrl",
    title: "PRIV_SENTINEL_CTRL_TITLE",
    window_id: 91234567,
  };
  const externalFg = {
    pid: 89901,
    app_name: "PRIV_SENTINEL_EXT_APP",
    bundle_id: "com.priv.sentinel.ext",
    title: "PRIV_SENTINEL_EXT_TITLE",
    window_id: 97654321,
  };
  const rawErrSecret = "PRIV_RAW_ERR_SECRET_TOKEN";
  const rawPermSecret = "PRIV_RAW_PERM_SECRET_PATH";

  let currentFg = controlFg;
  let nextCbImpl = null;
  let nextHudResetThrows = false;
  let nextCursorThrows = false;
  let nextPid = 99800;
  let childRef = null;
  let dispatchPending = false;
  let releaseDispatch = null;

  const backend = {
    getStatus: () => ({
      nativeAvailable: true,
      accessibility: { granted: true, status: "granted", secretNestedField: rawPermSecret },
      screenRecording: { granted: true, status: "granted", secretNestedField: rawPermSecret },
      listenerHealthy: true,
      faultListenerLost: false,
      cooldownRemainingMs: 0,
      controlEpoch: 1,
      foregroundWindow: currentFg,
      cursor: { x: 111, y: 222 },
    }),
    startMonitor: async () => ({ ok: true, listenerHealthy: true }),
    stopMonitor: async () => ({ ok: true }),
    getForegroundWindow: async () => currentFg,
    cancelActive: async () => ({ ok: true, releasedInputs: [] }),
    emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
    setCheckboxState: async (payload) => nextCbImpl(payload),
    destroy: () => {},
  };

  const focusSnap = {
    observed: true, windowHasFocus: true, inputFocused: true,
    selectionStart: 1, selectionEnd: 4, windowBlurCount: 0, inputBlurCount: 0, documentVisibilityChanges: 0,
  };
  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    platform: "darwin",
    controlProcessPid: CONTROL_PID,
    settleCountdownMs: 0,
    postDispatchBlurSettleMs: 10,
    cursorPollIntervalMs: 5,
    spawnImpl: (_exe, _args, opts) => {
      childRef = new MockNativeNonActivatingChild(++nextPid, opts.env, NATIVE_TARGET_SPECS.darwin);
      return childRef;
    },
    focusProbe: {
      captureBefore: async () => ({ ...focusSnap }),
      getLiveState: async () => ({ ...focusSnap }),
      captureAfter: async () => ({ ...focusSnap }),
    },
    hudObserver: {
      resetRun: async () => {
        if (nextHudResetThrows) throw new Error(rawErrSecret);
      },
      getVisibilitySnapshot: async () => ({ observed: true, shownDuringRun: true, windowVisible: true, labelMatched: true }),
    },
    cursorSampler: () => {
      if (dispatchPending && releaseDispatch) {
        const d = releaseDispatch;
        releaseDispatch = null;
        setImmediate(d);
      }
      if (nextCursorThrows) throw new Error(rawErrSecret);
      return { x: 111, y: 222 };
    },
    controllerDeps: { screen: makeFakeScreen(), backendOverride: backend },
  });

  const assertZeroPrivacyLeaks = (obj, label) => {
    const s = JSON.stringify(obj);
    for (const token of [
      controlFg.app_name, controlFg.bundle_id, controlFg.title, String(controlFg.window_id),
      externalFg.app_name, externalFg.bundle_id, externalFg.title, String(externalFg.window_id),
      rawErrSecret, rawPermSecret,
    ]) {
      assert.equal(s.includes(token), false, `${label}: leaked sensitive token '${token}'`);
    }
  };

  try {
    // 1a. getStatus minimal allowlist projection
    const st = harness.getStatus();
    assert.equal(st.controller_state.foreground_pid, CONTROL_PID);
    assert.equal(st.controller_state.accessibility_granted, true);
    assert.equal(st.controller_state.screen_recording_granted, true);
    assert.equal(Object.prototype.hasOwnProperty.call(st.controller_state, "foreground_window"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(st.controller_state, "permissions"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(st.controller_state, "accessibility"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(st.controller_state, "screen_recording"), false);
    assertZeroPrivacyLeaks(st, "getStatus");

    harness.setMasterEnabled(true);
    assert.equal((await harness.launchControlledTarget()).ok, true);

    // 1b. Backend exception -> outcome_unknown + dispatched/side_effect/retry_safe preserved + zero raw exception leak
    nextCbImpl = async () => {
      currentFg = externalFg;
      throw new Error(`${rawErrSecret} ${externalFg.title}`);
    };
    const rEx = await harness.runStandardCheckboxCheck();
    assert.equal(rEx.ok, false);
    assert.equal(rEx.errorCode, "outcome_unknown");
    assert.equal(rEx.dispatched, true);
    assert.equal(rEx.side_effect_possible, true);
    assert.equal(rEx.retry_safe, false);
    assert.equal(rEx.checks.control_foreground.before_pid, CONTROL_PID);
    assert.equal(rEx.checks.control_foreground.after_pid, externalFg.pid);
    assertZeroPrivacyLeaks(rEx, "backend_exception");

    // 1c. HUD resetRun throw + cursorSampler throw -> raw exception messages stripped
    currentFg = controlFg;
    nextHudResetThrows = true;
    nextCursorThrows = true;
    nextCbImpl = async (payload) => {
      dispatchPending = true;
      await new Promise((r) => {
        const t = setTimeout(r, 100);
        releaseDispatch = () => { clearTimeout(t); r(); };
      });
      dispatchPending = false;
      releaseDispatch = null;
      childRef.checked = payload.targetChecked;
      childRef.actionCount += 1;
      return {
        ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
        sideEffectPossible: true, retrySafe: false, pointerObservation: makeValidZeroPointerObservation(),
      };
    };
    const rThrows = await harness.runStandardCheckboxCheck();
    assert.equal(rThrows.ok, false);
    assert.equal(rThrows.checks.hud_visibility.status, "unverified");
    assert.equal(rThrows.checks.cursor_displacement.status, "unverified");
    assertZeroPrivacyLeaks(rThrows, "hud_and_cursor_throws");
  } finally {
    await harness.dispose();
  }

  // 2. Swift strict required env, 32-hex, TTL 5000..120000, isolated userDataDir, and extra CLI args rejection (real compiled pure-CLI double)
  const pipeBin = process.env.FLOPS_PIPE_TEST_BIN || "";
  if (pipeBin) {
    const validEnv = {
      PATH: process.env.PATH || "/usr/bin:/bin",
      [ACCEPTANCE_ENV_FLAG]: "1",
      [ENV_KEYS.PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
      [ENV_KEYS.SESSION_ID]: "a1b2c3d4e5f60718293a4b5c6d7e8f92",
      [ENV_KEYS.NONCE]: "102030405060708090a0b0c0d0e0f003",
      [ENV_KEYS.HANDSHAKE_TOKEN]: "ffeeddccbbaa99887766554433221102",
      [ENV_KEYS.SCENARIO_ID]: FIXED_SCENARIO_ID,
      [ENV_KEYS.MAX_LIFETIME_MS]: "5000",
      [ENV_KEYS.USER_DATA_DIR]: "/Users/dev/.flops-acceptance-strict-env-isolated",
      [ENV_KEYS.DISABLE_RESUME]: "1",
      [ENV_KEYS.SELFTEST_DOUBLE]: "1",
    };
    const runSwiftExpectExit = (args, envPatch, deleteKeys = []) => new Promise((resolve) => {
      const env = { ...validEnv, ...envPatch };
      for (const k of deleteKeys) delete env[k];
      const child = spawn(pipeBin, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => resolve({ exited: false, code: child.exitCode, signal: child.signalCode }), 2500);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ exited: true, code, signal });
      });
    });

    const invalidCases = [
      { name: "extra_cli_arg", args: ["--pid=1"], patch: {}, del: [] },
      { name: "non_32hex_session", args: [], patch: { [ENV_KEYS.SESSION_ID]: "short-not-hex" }, del: [] },
      { name: "non_32hex_nonce", args: [], patch: { [ENV_KEYS.NONCE]: "g1b2c3d4e5f60718293a4b5c6d7e8f92" }, del: [] },
      { name: "non_32hex_handshake", args: [], patch: { [ENV_KEYS.HANDSHAKE_TOKEN]: "ffeeddcc" }, del: [] },
      { name: "missing_scenario", args: [], patch: {}, del: [ENV_KEYS.SCENARIO_ID] },
      { name: "missing_disable_resume", args: [], patch: {}, del: [ENV_KEYS.DISABLE_RESUME] },
      { name: "disable_resume_not_1", args: [], patch: { [ENV_KEYS.DISABLE_RESUME]: "0" }, del: [] },
      { name: "missing_user_data_dir", args: [], patch: {}, del: [ENV_KEYS.USER_DATA_DIR] },
      { name: "relative_user_data_dir", args: [], patch: { [ENV_KEYS.USER_DATA_DIR]: "relative/dir" }, del: [] },
      { name: "traversal_user_data_dir", args: [], patch: { [ENV_KEYS.USER_DATA_DIR]: "/Users/dev/../etc" }, del: [] },
      { name: "shared_default_user_data_dir", args: [], patch: { [ENV_KEYS.USER_DATA_DIR]: "/Users/dev/Library/Application Support/FlopsDesktop" }, del: [] },
      { name: "missing_ttl", args: [], patch: {}, del: [ENV_KEYS.MAX_LIFETIME_MS] },
      { name: "ttl_below_5000", args: [], patch: { [ENV_KEYS.MAX_LIFETIME_MS]: "4999" }, del: [] },
      { name: "ttl_above_120000", args: [], patch: { [ENV_KEYS.MAX_LIFETIME_MS]: "120001" }, del: [] },
      { name: "ttl_non_numeric", args: [], patch: { [ENV_KEYS.MAX_LIFETIME_MS]: "5000ms" }, del: [] },
    ];
    for (const c of invalidCases) {
      const res = await runSwiftExpectExit(c.args, c.patch, c.del);
      assert.equal(res.exited, true, `${c.name}: must exit immediately`);
      assert.equal(res.code, 2, `${c.name}: expected exit code 2, got ${res.code}`);
      assert.equal(res.signal, null);
    }
  }

  // 3. Static AppKit source invariants: process-local resume disable (zero global writes), isRestorable=false,
  //    instant NSWorkspace activation observer + .common RunLoop timer, single-winner -> bounded close -> bye!
  const appKitSrc = fs.readFileSync(path.join(__dirname, "checkbox-acceptance/macos-target/AppKitTargetMain.swift"), "utf8");
  assert.ok(appKitSrc.includes("UserDefaults.standard.register(defaults:"), "must use volatile in-memory registration domain only");
  assert.equal(appKitSrc.includes("UserDefaults.standard.set("), false, "must NEVER write global/persistent UserDefaults");
  assert.ok(appKitSrc.includes("win.isRestorable = false"), "window must set isRestorable = false");
  assert.ok(appKitSrc.includes("applicationSupportsSecureRestorableState"), "must disable secure restorable state");
  assert.ok(appKitSrc.includes("NSWorkspace.didActivateApplicationNotification"), "must observe instant own activation notifications");
  assert.ok(appKitSrc.includes("RunLoop.main.add(timer, forMode: .common)"), "sampling timer must run in .common RunLoop mode");
  const shutdownFnIdx = appKitSrc.indexOf("private func triggerSingleWinnerShutdown");
  assert.ok(shutdownFnIdx > 0, "triggerSingleWinnerShutdown must exist");
  const shutdownFn = appKitSrc.slice(shutdownFnIdx);
  const claimIdx = shutdownFn.indexOf("claimSingleExitOwnership()");
  const closeIdx = shutdownFn.indexOf("closeWindowAndTeardownOnMain()");
  const byeIdx = shutdownFn.indexOf("emitByeOnce(reason: finalByeReason)");
  assert.ok(claimIdx > 0 && closeIdx > claimIdx && byeIdx > closeIdx, "shutdown order must be single-winner claim -> bounded main-thread close -> emitByeOnce");
  assert.ok(appKitSrc.includes(":window_close_timeout"), "must not falsely claim clean close on main-thread close timeout");
});

test("B4 macOS dev-accept host identity verification: pinned Team ID 9WLTK2DC27, system -R requirement, +<pid> vs bundle split, Authority=(unavailable), ambiguity rejection, unforgeable attestation, and full negative matrix", () => {
  const os = require("node:os");
  const { spawnSync } = require("node:child_process");
  const TRUSTED_TEAM_ID = PINNED_MACOS_DEV_ACCEPT_TEAM_ID;
  assert.equal(TRUSTED_TEAM_ID, "9WLTK2DC27", "pinned macOS dev-accept TeamIdentifier must be 9WLTK2DC27");
  const OTHER_TEAM_ID = "ZZZZZ99999";
  const VALID_CDHASH = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const OTHER_CDHASH = "ffffffffffffffffffffffffffffffffffffffff";

  // 0. Static offline syntax check of MACOS_DEV_ACCEPT_REQUIREMENT via /usr/bin/csreq (touches ZERO processes/files/certs)
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/csreq")) {
    const csreqRes = spawnSync("/usr/bin/csreq", ["-r", `=${MACOS_DEV_ACCEPT_REQUIREMENT}`, "-t"], {
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(csreqRes.status, 0, `MACOS_DEV_ACCEPT_REQUIREMENT must compile cleanly via /usr/bin/csreq: ${csreqRes.stderr}`);
    assert.ok(csreqRes.stdout.includes(`identifier "${MACOS_DEV_ACCEPT_BUNDLE_ID}"`));
    assert.ok(csreqRes.stdout.includes("anchor apple generic"));
    assert.ok(csreqRes.stdout.includes(`subject.OU] = "${TRUSTED_TEAM_ID}"`));
  }

  function makeCodesignDisplay({
    executable,
    identifier = MACOS_DEV_ACCEPT_BUNDLE_ID,
    format = "app bundle with Mach-O thin (arm64)",
    flags = "0x10000(runtime)",
    cdHash = VALID_CDHASH,
    signatureLine = "Signature size=9054",
    authorities = [
      "Apple Development: Flops Dev (9WLTK2DC27)",
      "Apple Worldwide Developer Relations Certification Authority",
      "Apple Root CA",
    ],
    infoPlistLine = "Info.plist entries=23",
    teamId = TRUSTED_TEAM_ID,
    sealedResourcesLine = "Sealed Resources version=2 rules=13 files=120",
  }) {
    return [
      `Executable=${executable}`,
      `Identifier=${identifier}`,
      `Format=${format}`,
      `CodeDirectory v=20500 size=412 flags=${flags} hashes=9+5 location=embedded`,
      `CDHash=${cdHash}`,
      signatureLine,
      ...authorities.map((a) => `Authority=${a}`),
      infoPlistLine,
      `TeamIdentifier=${teamId}`,
      sealedResourcesLine,
    ].filter(Boolean).join("\n");
  }

  // 1. Live callable verifyMacosDevAcceptHostIdentity() pins Team ID 9WLTK2DC27 & rejects ALL caller overrides
  {
    const savedEnvTeam = process.env.APPLE_TEAM_ID;
    const savedEnvTrusted = process.env.FLOPS_TRUSTED_DEV;
    try {
      process.env.APPLE_TEAM_ID = OTHER_TEAM_ID;
      process.env.FLOPS_TRUSTED_DEV = "1";

      // Callers CANNOT pick their own team ID or pass any override/boolean/injection options
      for (const badOpt of [
        { trustedTeamId: TRUSTED_TEAM_ID },
        { trustedTeamId: OTHER_TEAM_ID },
        { trustedTeamIds: [OTHER_TEAM_ID] },
        { verified: true },
        { isRawElectron: false },
        { executablePath: resolveExpectedMacosDevAcceptPaths().executablePath },
        { pid: 1234 },
        { bundleId: MACOS_DEV_ACCEPT_BUNDLE_ID },
        { fsImpl: fs },
        { runCommand: () => ({ status: 0 }) },
        { env: { FLOPS_TRUSTED_DEV: "1" } },
      ]) {
        const r = verifyMacosDevAcceptHostIdentity(badOpt);
        assert.equal(r.ok, false);
        assert.equal(r.errorCode, "forbidden_identity_override");
      }
      assert.equal(verifyMacosDevAcceptHostIdentity("9WLTK2DC27").errorCode, "invalid_identity_options");
      assert.equal(verifyMacosDevAcceptHostIdentity([]).errorCode, "invalid_identity_options");

      // Real call with zero arguments (or empty {}) on current Node process MUST fail closed
      const realNodeRes = verifyMacosDevAcceptHostIdentity();
      assert.equal(realNodeRes.ok, false);
      assert.equal(realNodeRes.errorCode, "unexpected_dev_accept_executable_path");
      assert.equal(verifyMacosDevAcceptHostIdentity({}).errorCode, "unexpected_dev_accept_executable_path");
    } finally {
      if (savedEnvTeam === undefined) delete process.env.APPLE_TEAM_ID;
      else process.env.APPLE_TEAM_ID = savedEnvTeam;
      if (savedEnvTrusted === undefined) delete process.env.FLOPS_TRUSTED_DEV;
      else process.env.FLOPS_TRUSTED_DEV = savedEnvTrusted;
    }
  }

  // 2. Real temp filesystem bundle tree for exact positive controls & full negative matrix (ZERO codesign -s, ZERO GUI)
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "flops-b4-id-"));
  try {
    const desktopRoot = path.join(tmpBase, "FlopsDesktop");
    const expected = resolveExpectedMacosDevAcceptPaths(desktopRoot);
    fs.mkdirSync(expected.macOsDir, { recursive: true });
    fs.writeFileSync(expected.executablePath, "#!/bin/sh\n", "utf8");
    fs.writeFileSync(expected.infoPlistPath, "{}", "utf8");
    const canonicalRoot = fs.realpathSync(desktopRoot);
    const canonicalExpected = resolveExpectedMacosDevAcceptPaths(canonicalRoot);

    const makeFixtureRunner = (overrides = {}) => {
      const invoked = [];
      const plistObj = overrides.plistObj !== undefined
        ? overrides.plistObj
        : {
            CFBundleIdentifier: MACOS_DEV_ACCEPT_BUNDLE_ID,
            CFBundleExecutable: "Electron",
            NSQuitAlwaysKeepsWindows: false,
          };
      const pidDisplayText = overrides.pidDisplayText !== undefined
        ? overrides.pidDisplayText
        : makeCodesignDisplay({ executable: canonicalExpected.executablePath });
      const pidDisplayStdout = overrides.pidDisplayStdout || "";
      const bundleDisplayText = overrides.bundleDisplayText !== undefined
        ? overrides.bundleDisplayText
        : makeCodesignDisplay({ executable: canonicalExpected.executablePath });
      const bundleDisplayStdout = overrides.bundleDisplayStdout || "";

      const runCommand = (cmd, args) => {
        invoked.push([cmd, ...args]);
        // Guardrail: verifier must NEVER invoke codesign signing flags
        assert.equal(args.includes("-s") || args.includes("--sign") || args.includes("--force"), false, "verifier MUST be strictly read-only");
        if (cmd === "/usr/bin/plutil") {
          if (overrides.plutilFail) return { status: 1, stdout: "", stderr: "plutil failed" };
          return { status: 0, stdout: typeof plistObj === "string" ? plistObj : JSON.stringify(plistObj), stderr: "" };
        }
        if (cmd === "/usr/bin/codesign") {
          const isVerify = args[0] === "--verify";
          const isBundleTarget = args.includes(canonicalExpected.bundlePath);
          if (isVerify && !isBundleTarget) {
            if (overrides.pidVerifyStatus !== undefined) {
              return { status: overrides.pidVerifyStatus, stdout: "", stderr: "pid verify failed" };
            }
            return overrides.pidVerifyFail ? { status: 1, stdout: "", stderr: "code object is not signed at all" } : { status: 0, stdout: "", stderr: "" };
          }
          if (isVerify && isBundleTarget) {
            if (overrides.bundleVerifyStatus !== undefined) {
              return { status: overrides.bundleVerifyStatus, stdout: "", stderr: "bundle verify failed" };
            }
            return overrides.bundleVerifyFail ? { status: 1, stdout: "", stderr: "sealed resource is missing or invalid" } : { status: 0, stdout: "", stderr: "" };
          }
          if (!isVerify && !isBundleTarget) {
            return overrides.pidDisplayFail ? { status: 1, stdout: "", stderr: "failed" } : { status: 0, stdout: pidDisplayStdout, stderr: pidDisplayText };
          }
          if (!isVerify && isBundleTarget) {
            return overrides.bundleDisplayFail ? { status: 1, stdout: "", stderr: "failed" } : { status: 0, stdout: bundleDisplayStdout, stderr: bundleDisplayText };
          }
        }
        return { status: 1, stdout: "", stderr: "unexpected command" };
      };
      return { runCommand, invoked };
    };

    // 2a. POSITIVE CONTROL 1: Electron 45 unpackaged bundle keeping Contents/MacOS/Electron PASSES with +<pid> and -R!
    const posRunner = makeFixtureRunner();
    const posRes = verifyMacosDevAcceptHostIdentityOfflineForTests({
      platform: "darwin",
      pid: 42424,
      execPath: canonicalExpected.executablePath,
      desktopRoot: canonicalRoot,
      fsImpl: fs,
      runCommand: posRunner.runCommand,
    });
    assert.equal(posRes.ok, true, `positive control must pass, got ${JSON.stringify(posRes)}`);
    assert.equal(posRes.attestation.verified, true);
    assert.equal(posRes.attestation.source, MACOS_IDENTITY_SOURCE);
    assert.equal(posRes.attestation.bundleId, MACOS_DEV_ACCEPT_BUNDLE_ID);
    assert.equal(posRes.attestation.teamId, TRUSTED_TEAM_ID);
    assert.equal(posRes.attestation.pid, 42424);
    assert.ok(posRes.attestation.executablePath.endsWith("/build/dev-accept/FlopsDesktopDevAccept.app/Contents/MacOS/Electron"));
    assert.equal(Object.isFrozen(posRes.attestation), true);
    assert.equal(posRunner.invoked.length, 5, "must run plutil + pid verify + pid inspect + bundle deep verify + bundle inspect");
    // Verify exact CLI forms: +<pid> dynamic verify with -R (NO --strict), bundle deep --strict verify with -R!
    assert.deepEqual(posRunner.invoked[1], ["/usr/bin/codesign", "--verify", "-R", `=${MACOS_DEV_ACCEPT_REQUIREMENT}`, "+42424"]);
    assert.deepEqual(posRunner.invoked[2], ["/usr/bin/codesign", "-dv", "--verbose=4", "+42424"]);
    assert.deepEqual(posRunner.invoked[3], ["/usr/bin/codesign", "--verify", "--deep", "--strict", "-R", `=${MACOS_DEV_ACCEPT_REQUIREMENT}`, canonicalExpected.bundlePath]);
    assert.deepEqual(posRunner.invoked[4], ["/usr/bin/codesign", "-dv", "--verbose=4", canonicalExpected.bundlePath]);

    // 2a-2. POSITIVE CONTROL 2 (PID vs bundle split): PID dynamic inspection reporting inner Mach-O
    //       (Format=Mach-O thin, Info.plist=not bound, Sealed Resources=none) MUST PASS when on-disk bundle
    //       passes strict deep verify with bound Info.plist/Sealed Resources and PID matches Executable/ID/Team/CDHash!
    const innerMachoPidRunner = makeFixtureRunner({
      pidDisplayText: makeCodesignDisplay({
        executable: canonicalExpected.executablePath,
        format: "Mach-O thin (arm64)",
        infoPlistLine: "Info.plist=not bound",
        sealedResourcesLine: "Sealed Resources=none",
      }),
    });
    const innerMachoRes = verifyMacosDevAcceptHostIdentityOfflineForTests({
      platform: "darwin",
      pid: 42425,
      execPath: canonicalExpected.executablePath,
      desktopRoot: canonicalRoot,
      fsImpl: fs,
      runCommand: innerMachoPidRunner.runCommand,
    });
    assert.equal(innerMachoRes.ok, true, `inner Mach-O PID with verified matching on-disk bundle must pass, got ${JSON.stringify(innerMachoRes)}`);
    assert.equal(innerMachoRes.attestation.teamId, TRUSTED_TEAM_ID);

    // 2b. UNFORGEABILITY & OFFLINE-MOCK SEGREGATION: offline attestation & plain copies MUST NEVER enter live paths!
    const offlineAtt = posRes.attestation;
    assert.equal(validateLiveMacosDevAcceptAttestation(offlineAtt).errorCode, "offline_mock_attestation_forbidden_in_live");
    assert.equal(
      assertAcceptanceRuntimeAllowed({
        isPackaged: false,
        env: { [ACCEPTANCE_ENV_FLAG]: "1" },
        platform: "darwin",
        liveExecutionRequested: true,
        trustedDevIdentity: offlineAtt,
        isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
        resumeDisabled: true,
        officialSwitchBound: true,
        hostControllerInjected: true,
        targetExecutablePath: "/Users/dev/Flops/build/flops-macos-checkbox-target",
      }).errorCode,
      "offline_mock_attestation_forbidden_in_live",
    );

    const mockCtrl = {
      getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
      getStateSnapshot: () => ({ enabled: true }),
      experimentalSetCheckboxState: async () => ({ ok: true }),
      cancelActiveInput: async () => ({ ok: true }),
      readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
      getHudObservationInternal: () => ({ window_alive: true }),
    };
    const dummyFactory = createElectronControlWindowFactory({
      BrowserWindow: class DummyBW {},
    });
    const darwinTargetExistsFs = { existsSync: (p) => p === "/Users/dev/Flops/build/flops-macos-checkbox-target" };
    const darwinHostBase = {
      isPackaged: false,
      platform: "darwin",
      controlProcessPid: process.pid,
      targetExecutablePath: "/Users/dev/Flops/build/flops-macos-checkbox-target",
      appIdentity: offlineAtt,
      isolation: {
        isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
        defaultUserDataDir: "/Users/dev/Library/Application Support/FlopsDesktop",
        resumeDisabled: true,
        officialSwitchBound: true,
      },
    };
    assert.equal(
      validateDevHostVerification({
        hostVerification: darwinHostBase,
        hostController: mockCtrl,
        screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
        controlWindowFactory: dummyFactory,
        env: { [ACCEPTANCE_ENV_FLAG]: "1" },
        fsImpl: darwinTargetExistsFs,
      }).errorCode,
      "offline_mock_attestation_forbidden_in_live",
    );
    assert.throws(
      () => createDevHostCheckboxAcceptanceAdapter({
        hostVerification: darwinHostBase,
        hostController: mockCtrl,
        screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
        controlWindowFactory: dummyFactory,
        env: { [ACCEPTANCE_ENV_FLAG]: "1" },
        fsImpl: darwinTargetExistsFs,
      }),
      (err) => err && err.errorCode === "offline_mock_attestation_forbidden_in_live",
    );

    // Clones, prototypes, and plain forged objects MUST fail with untrusted_live_identity
    for (const forged of [
      { ...offlineAtt },
      JSON.parse(JSON.stringify(offlineAtt)),
      Object.create(offlineAtt),
      { verified: true, source: MACOS_IDENTITY_SOURCE, bundleId: MACOS_DEV_ACCEPT_BUNDLE_ID, teamId: TRUSTED_TEAM_ID, pid: process.pid, executablePath: resolveExpectedMacosDevAcceptPaths().executablePath },
    ]) {
      assert.equal(validateLiveMacosDevAcceptAttestation(forged).errorCode, "untrusted_live_identity");
      assert.equal(
        validateDevHostVerification({
          hostVerification: { ...darwinHostBase, appIdentity: forged },
          hostController: mockCtrl,
          screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
          controlWindowFactory: dummyFactory,
          env: { [ACCEPTANCE_ENV_FLAG]: "1" },
          fsImpl: darwinTargetExistsFs,
        }).errorCode,
        "untrusted_live_identity",
      );
    }

    // 2c. Full Negative Matrix on core verification engine
    const negativeCases = [
      { name: "non_darwin_win32", args: { platform: "win32" }, expectCode: "unsupported_platform" },
      { name: "invalid_pid_zero", args: { pid: 0 }, expectCode: "invalid_process_pid" },
      { name: "missing_team_id", args: { trustedTeamId: "" }, expectCode: "trusted_team_binding_required" },
      { name: "raw_electron_node_modules", args: { execPath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" }, expectCode: "raw_electron_forbidden" },
      { name: "raw_electron_app", args: { execPath: "/Users/dev/Electron.app/Contents/MacOS/Electron" }, expectCode: "raw_electron_forbidden" },
      { name: "live_installed_app", args: { execPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop" }, expectCode: "live_or_dev_app_bundle_forbidden" },
      { name: "yarn_dev_app_copy", args: { execPath: "/repo/node_modules/.flops-dev-apps/run-abc/FlopsDesktop.app/Contents/MacOS/Electron" }, expectCode: "live_or_dev_app_bundle_forbidden" },
      { name: "app_translocation_exec", args: { execPath: "/private/var/folders/xx/AppTranslocation/UUID/d/FlopsDesktopDevAccept.app/Contents/MacOS/Electron" }, expectCode: "app_translocation_forbidden" },
      { name: "tmp_exec_path", args: { execPath: "/tmp/FlopsDesktopDevAccept.app/Contents/MacOS/Electron" }, expectCode: "untrusted_tmp_path_forbidden" },
      { name: "renamed_executable_in_dev_accept", args: { execPath: path.join(canonicalExpected.macOsDir, "FlopsDesktop") }, expectCode: "unexpected_dev_accept_executable_path" },
      { name: "plist_unreadable", runnerOverrides: { plutilFail: true }, expectCode: "info_plist_unreadable" },
      { name: "plist_raw_electron_bundle_id", runnerOverrides: { plistObj: { CFBundleIdentifier: "com.github.Electron", CFBundleExecutable: "Electron", NSQuitAlwaysKeepsWindows: false } }, expectCode: "raw_electron_forbidden" },
      { name: "plist_live_bundle_id", runnerOverrides: { plistObj: { CFBundleIdentifier: MACOS_LIVE_BUNDLE_ID, CFBundleExecutable: "Electron", NSQuitAlwaysKeepsWindows: false } }, expectCode: "live_app_bundle_id_forbidden" },
      { name: "plist_wrong_bundle_id", runnerOverrides: { plistObj: { CFBundleIdentifier: "studio.xenotech.other", CFBundleExecutable: "Electron", NSQuitAlwaysKeepsWindows: false } }, expectCode: "bundle_id_mismatch" },
      { name: "plist_wrong_executable", runnerOverrides: { plistObj: { CFBundleIdentifier: MACOS_DEV_ACCEPT_BUNDLE_ID, CFBundleExecutable: "FlopsDesktop", NSQuitAlwaysKeepsWindows: false } }, expectCode: "unexpected_bundle_executable" },
      { name: "plist_resume_enabled", runnerOverrides: { plistObj: { CFBundleIdentifier: MACOS_DEV_ACCEPT_BUNDLE_ID, CFBundleExecutable: "Electron", NSQuitAlwaysKeepsWindows: true } }, expectCode: "macos_resume_not_disabled_in_plist" },
      { name: "pid_codesign_verify_fail", runnerOverrides: { pidVerifyFail: true }, expectCode: "codesign_pid_verify_failed" },
      { name: "pid_codesign_requirement_fail_exit3", runnerOverrides: { pidVerifyStatus: 3 }, expectCode: "codesign_requirement_failed" },
      { name: "bundle_codesign_verify_fail", runnerOverrides: { bundleVerifyFail: true }, expectCode: "codesign_bundle_verify_failed" },
      { name: "bundle_codesign_requirement_fail_exit3", runnerOverrides: { bundleVerifyStatus: 3 }, expectCode: "codesign_requirement_failed" },
      { name: "empty_signature_output", runnerOverrides: { pidDisplayText: "" }, expectCode: "unsigned_or_incomplete_signature" },
      {
        name: "authority_unavailable_on_pid",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, authorities: ["(unavailable)"] }),
        },
        expectCode: "authority_unavailable_or_invalid",
      },
      {
        name: "authority_unavailable_on_bundle",
        runnerOverrides: {
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, authorities: ["(unavailable)"] }),
        },
        expectCode: "authority_unavailable_or_invalid",
      },
      {
        name: "authority_unavailable_mixed_with_valid_authority",
        runnerOverrides: {
          bundleDisplayText: makeCodesignDisplay({
            executable: canonicalExpected.executablePath,
            authorities: ["Apple Development: Flops Dev (9WLTK2DC27)", "(unavailable)"],
          }),
        },
        expectCode: "authority_unavailable_or_invalid",
      },
      {
        name: "authority_parenthesized_placeholder",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, authorities: ["(null)"] }),
        },
        expectCode: "authority_unavailable_or_invalid",
      },
      {
        name: "ambiguous_merged_stdout_stderr_identifier_conflict",
        runnerOverrides: {
          pidDisplayStdout: "Identifier=com.github.Electron",
        },
        expectCode: "codesign_output_ambiguous",
      },
      {
        name: "ambiguous_merged_stdout_stderr_team_conflict",
        runnerOverrides: {
          bundleDisplayStdout: `TeamIdentifier=${OTHER_TEAM_ID}`,
        },
        expectCode: "codesign_output_ambiguous",
      },
      {
        name: "ambiguous_merged_stdout_stderr_cdhash_conflict",
        runnerOverrides: {
          pidDisplayStdout: `CDHash=${OTHER_CDHASH}`,
        },
        expectCode: "codesign_output_ambiguous",
      },
      {
        name: "ambiguous_merged_stdout_stderr_info_plist_conflict",
        runnerOverrides: {
          bundleDisplayStdout: "Info.plist=not bound",
        },
        expectCode: "codesign_output_ambiguous",
      },
      {
        name: "adhoc_signature_forbidden",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, flags: "0x20002(adhoc,linker-signed)", signatureLine: "Signature=adhoc", authorities: [], teamId: "not set" }),
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, flags: "0x20002(adhoc,linker-signed)", signatureLine: "Signature=adhoc", authorities: [], teamId: "not set" }),
        },
        expectCode: "adhoc_or_missing_authority_forbidden",
      },
      {
        name: "missing_team_id_not_set",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, teamId: "not set" }),
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, teamId: "not set" }),
        },
        expectCode: "missing_or_invalid_team_id",
      },
      {
        name: "untrusted_team_id",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, teamId: OTHER_TEAM_ID }),
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, teamId: OTHER_TEAM_ID }),
        },
        expectCode: "untrusted_team_id",
      },
      {
        name: "codesign_live_bundle_id",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, identifier: MACOS_LIVE_BUNDLE_ID }),
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, identifier: MACOS_LIVE_BUNDLE_ID }),
        },
        expectCode: "live_app_bundle_id_forbidden",
      },
      {
        name: "codesign_raw_electron_id",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, identifier: "Electron" }),
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, identifier: "Electron" }),
        },
        expectCode: "raw_electron_forbidden",
      },
      {
        name: "bundle_info_plist_not_bound_still_rejected",
        runnerOverrides: {
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, infoPlistLine: "Info.plist=not bound" }),
        },
        expectCode: "info_plist_not_bound_in_signature",
      },
      {
        name: "bundle_sealed_resources_none_still_rejected",
        runnerOverrides: {
          bundleDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, sealedResourcesLine: "Sealed Resources=none" }),
        },
        expectCode: "sealed_resources_missing",
      },
      {
        name: "pid_bundle_cdhash_mismatch",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.executablePath, cdHash: OTHER_CDHASH }),
        },
        expectCode: "pid_bundle_signature_mismatch",
      },
      {
        name: "pid_codesign_reports_translocation",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: "/private/var/folders/x/AppTranslocation/ABC/d/FlopsDesktopDevAccept.app/Contents/MacOS/Electron" }),
        },
        expectCode: "app_translocation_forbidden",
      },
      {
        name: "pid_codesign_reports_wrong_executable",
        runnerOverrides: {
          pidDisplayText: makeCodesignDisplay({ executable: canonicalExpected.infoPlistPath }),
        },
        expectCode: "executable_path_mismatch",
      },
    ];

    for (const c of negativeCases) {
      const r = makeFixtureRunner(c.runnerOverrides || {});
      const out = verifyMacosDevAcceptHostIdentityOfflineForTests({
        platform: "darwin",
        pid: 42424,
        execPath: canonicalExpected.executablePath,
        desktopRoot: canonicalRoot,
        fsImpl: fs,
        runCommand: r.runCommand,
        ...(c.args || {}),
      });
      assert.equal(out.ok, false, `${c.name}: must fail`);
      assert.equal(out.errorCode, c.expectCode, `${c.name}: expected ${c.expectCode}, got ${out.errorCode}`);
    }

    // 2d. Real filesystem symlink substitution attacks (executable symlink, bundle symlink)
    const decoyFile = path.join(tmpBase, "decoy-electron");
    fs.writeFileSync(decoyFile, "#!/bin/sh\n", "utf8");
    fs.unlinkSync(canonicalExpected.executablePath);
    fs.symlinkSync(decoyFile, canonicalExpected.executablePath);
    {
      const r = makeFixtureRunner();
      const out = verifyMacosDevAcceptHostIdentityOfflineForTests({
        platform: "darwin",
        pid: 42424,
        execPath: canonicalExpected.executablePath,
        desktopRoot: canonicalRoot,
        fsImpl: fs,
        runCommand: r.runCommand,
      });
      assert.equal(out.ok, false);
      assert.equal(out.errorCode, "symlink_substitution_forbidden");
    }

    const decoyBundle = path.join(tmpBase, "Decoy.app");
    fs.mkdirSync(path.join(decoyBundle, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(decoyBundle, "Contents", "MacOS", "Electron"), "#!/bin/sh\n", "utf8");
    fs.writeFileSync(path.join(decoyBundle, "Contents", "Info.plist"), "{}", "utf8");
    fs.rmSync(canonicalExpected.bundlePath, { recursive: true, force: true });
    fs.symlinkSync(decoyBundle, canonicalExpected.bundlePath);
    {
      const r = makeFixtureRunner();
      const out = verifyMacosDevAcceptHostIdentityOfflineForTests({
        platform: "darwin",
        pid: 42424,
        execPath: canonicalExpected.executablePath,
        desktopRoot: canonicalRoot,
        fsImpl: fs,
        runCommand: r.runCommand,
      });
      assert.equal(out.ok, false);
      assert.equal(out.errorCode, "symlink_substitution_forbidden");
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("devHostBootstrap.js: side-effect-free macOS single-entry bootstrap enforces unpackaged browser main process, pre-init isolation, official controller+HUD, zero switch mutation, and live pinned identity", () => {
  const os = require("node:os");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "flops-bootstrap-test-"));
  const targetBin = path.join(tmpBase, "flops-macos-checkbox-target");
  const targetSymlink = path.join(tmpBase, "flops-target-link");
  const isolatedUserData = path.join(tmpBase, "isolated-userdata");
  fs.writeFileSync(targetBin, "#!/bin/sh\n", "utf8");
  fs.symlinkSync(targetBin, targetSymlink);
  fs.mkdirSync(isolatedUserData, { recursive: true });

  // 1. Static check: devHostBootstrap.js MUST NOT require("electron") or auto-execute on require.main === module
  const bootstrapSrc = fs.readFileSync(path.join(__dirname, "checkbox-acceptance/devHostBootstrap.js"), "utf8");
  assert.equal(bootstrapSrc.includes('require("electron")') || bootstrapSrc.includes("require('electron')"), false, "devHostBootstrap.js must NEVER import electron directly");
  assert.equal(bootstrapSrc.includes("require.main === module"), false, "devHostBootstrap.js must NOT be self-launchable");

  // 2. Pure pre-init isolation contract (positive + full negative matrix)
  const validPreInit = {
    platform: "darwin",
    processType: "browser",
    isPackaged: false,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    argv: [`--user-data-dir=${isolatedUserData}`],
    userDataDir: isolatedUserData,
    cliUserDataDirSwitch: isolatedUserData,
    defaultUserDataDir: "/Users/dev/Library/Application Support/FlopsDesktop",
    resumeDisabled: true,
  };
  const preOk = evaluateMacosPreInitIsolation(validPreInit);
  assert.equal(preOk.ok, true);
  assert.equal(preOk.isolatedUserDataDir, path.resolve(isolatedUserData));

  for (const [name, patch, expectCode] of [
    ["non_darwin", { platform: "win32" }, "unsupported_platform"],
    ["renderer_process", { processType: "renderer" }, "main_process_required"],
    ["missing_process_type", { processType: undefined }, "main_process_required"],
    ["packaged_true", { isPackaged: true }, "packaged_build_forbidden"],
    ["is_packaged_undefined", { isPackaged: undefined }, "invalid_electron_app"],
    ["missing_acceptance_flag", { env: {} }, "test_build_flag_required"],
    ["forbidden_cli_flag", { argv: ["--auto-run"] }, "forbidden_cli_argument"],
    ["shared_default_userdata", { userDataDir: "/Users/dev/Library/Application Support/FlopsDesktop", cliUserDataDirSwitch: "/Users/dev/Library/Application Support/FlopsDesktop" }, "missing_isolated_user_data"],
    ["tmp_userdata_forbidden", { userDataDir: "/tmp/flops-userdata", cliUserDataDirSwitch: "/tmp/flops-userdata" }, "missing_isolated_user_data"],
    ["missing_cli_switch", { cliUserDataDirSwitch: "" }, "user_data_dir_switch_mismatch"],
    ["mismatched_cli_switch", { cliUserDataDirSwitch: path.join(tmpBase, "other-dir") }, "user_data_dir_switch_mismatch"],
    ["equals_default_userdata", { defaultUserDataDir: isolatedUserData }, "missing_isolated_user_data"],
    ["resume_not_disabled", { resumeDisabled: false }, "macos_resume_not_disabled"],
  ]) {
    const r = evaluateMacosPreInitIsolation({ ...validPreInit, ...patch });
    assert.equal(r.ok, false, `${name}: must fail`);
    assert.equal(r.errorCode, expectCode, `${name}: expected ${expectCode}, got ${r.errorCode}`);
  }

  // 3. bootstrapMacosDevHostAcceptance fail-closed & override rejection & zero controller/switch side effects
  let switchWriteCalls = 0;
  let windowConstructed = 0;
  const makeFakeApp = (overrides = {}) => ({
    isPackaged: false,
    getPath: (k) => (k === "userData" ? isolatedUserData : ""),
    commandLine: {
      getSwitchValue: (k) => (k === "user-data-dir" ? isolatedUserData : ""),
    },
    ...overrides,
  });
  class FakeBrowserWindow {
    constructor() {
      windowConstructed += 1;
    }
  }
  const makeSafeController = (overrides = {}) => ({
    getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
    getStateSnapshot: () => ({ enabled: false, ready: true }),
    setEnabled: () => { switchWriteCalls += 1; throw new Error("bootstrap MUST NEVER auto-enable master switch"); },
    experimentalSetCheckboxState: async () => ({ ok: true }),
    cancelActiveInput: async () => ({ ok: true }),
    readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
    getHudObservationInternal: () => ({ window_alive: true, window_visible: false }),
    ...overrides,
  });
  const baseBootstrapOpts = () => ({
    app: makeFakeApp(),
    BrowserWindow: FakeBrowserWindow,
    screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
    hostController: makeSafeController(),
    targetExecutablePath: targetBin,
    defaultUserDataDir: "/Users/dev/Library/Application Support/FlopsDesktop",
    resumeDisabled: true,
    officialSwitchBound: true,
    env: { [ACCEPTANCE_ENV_FLAG]: "1" },
    argv: [`--user-data-dir=${isolatedUserData}`],
  });

  try {
    // Rejects ALL forbidden override options
    for (const badKey of ["appIdentity", "trustedDevIdentity", "trustedTeamId", "trustedTeamIds", "isPackaged", "allowMock", "autoEnable", "verifyIdentity"]) {
      const r = bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), [badKey]: true });
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, "forbidden_bootstrap_override");
    }

    // In plain Node (process.type === undefined), fails immediately with main_process_required
    assert.equal(bootstrapMacosDevHostAcceptance(baseBootstrapOpts()).errorCode, "main_process_required");

    // Temporarily simulate Electron browser process.type to verify downstream bootstrap gates up to live OS identity check
    const origTypeDesc = Object.getOwnPropertyDescriptor(process, "type");
    Object.defineProperty(process, "type", { value: "browser", configurable: true, writable: true });
    try {
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), app: makeFakeApp({ isPackaged: true }) }).errorCode, "packaged_build_forbidden");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), env: {} }).errorCode, "test_build_flag_required");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), resumeDisabled: false }).errorCode, "macos_resume_not_disabled");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), officialSwitchBound: false }).errorCode, "official_switch_not_bound");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), hostController: makeSafeController({ getHudObservationInternal: () => null }) }).errorCode, "hud_observer_unavailable");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), BrowserWindow: null }).errorCode, "browser_window_constructor_required");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), screen: {} }).errorCode, "cursor_screen_api_required");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), targetExecutablePath: "/tmp/flops-target" }).errorCode, "untrusted_tmp_binary_forbidden");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), targetExecutablePath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" }).errorCode, "untrusted_target_binary");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), targetExecutablePath: path.join(tmpBase, "missing-bin") }).errorCode, "target_binary_not_found");
      assert.equal(bootstrapMacosDevHostAcceptance({ ...baseBootstrapOpts(), targetExecutablePath: targetSymlink }).errorCode, "symlink_substitution_forbidden");

      // With all pre-checks valid in Node, reaches real verifyMacosDevAcceptHostIdentity() (pinned 9WLTK2DC27) and fails closed!
      const liveCheckRes = bootstrapMacosDevHostAcceptance(baseBootstrapOpts());
      assert.equal(liveCheckRes.ok, false);
      assert.equal(liveCheckRes.errorCode, "unexpected_dev_accept_executable_path");
      assert.equal(switchWriteCalls, 0, "bootstrap must NEVER enable or mutate master switch");
      assert.equal(windowConstructed, 0, "bootstrap must NEVER open BrowserWindow on failure or automatically");
    } finally {
      if (origTypeDesc) Object.defineProperty(process, "type", origTypeDesc);
      else delete process.type;
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Daily macOS yarn dev manual menu acceptance: run-* host identity verifier, cross-mode segregation, ephemeral session, on-demand builder, concurrent interference guard, and zero startup side effects", async () => {
  const os = require("node:os");
  const VALID_CDHASH = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const OTHER_CDHASH = "ffffffffffffffffffffffffffffffffffffffff";

  // 1. Static zero-side-effect checks on yarnDevMenuAdapter.js & macosYarnDevIdentity.js & macosTargetBuilder.js
  for (const rel of [
    "checkbox-acceptance/yarnDevMenuAdapter.js",
    "checkbox-acceptance/macosYarnDevIdentity.js",
    "checkbox-acceptance/macosTargetBuilder.js",
  ]) {
    const src = fs.readFileSync(path.join(__dirname, rel), "utf8");
    assert.equal(src.includes('require("electron")') || src.includes("require('electron')"), false, `${rel} must NEVER import electron directly`);
    assert.equal(src.includes("require.main === module"), false, `${rel} must NOT be self-launchable`);
  }

  // 2. Real callable verifyMacosYarnDevHostIdentity() rejects ALL overrides & fails closed on Node
  for (const badOpt of [
    { verified: true },
    { isRawElectron: false },
    { execPath: "/repo/node_modules/.flops-dev-apps/run-abc/FlopsDesktop.app/Contents/MacOS/Electron" },
    { pid: 1234 },
    { argv: [YARN_DEV_SWITCH_FLAG] },
    { fsImpl: fs },
    { runCommand: () => ({ status: 0 }) },
  ]) {
    const r = await verifyMacosYarnDevHostIdentity(badOpt);
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, "forbidden_identity_override");
  }
  assert.equal((await verifyMacosYarnDevHostIdentity("bad")).errorCode, "invalid_identity_options");
  assert.equal((await verifyMacosYarnDevHostIdentity()).errorCode, "main_process_required");

  // 3. Offline positive controls & full negative matrix for `scripts/dev-app.cjs` run-* identity verifier
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "flops-yarndev-id-"));
  try {
    const desktopRoot = path.join(tmpBase, "FlopsDesktop");
    const runExecPath = path.join(
      desktopRoot,
      "node_modules",
      ".flops-dev-apps",
      "run-AbC123",
      "FlopsDesktop.app",
      "Contents",
      "MacOS",
      "Electron",
    );
    const parsedLayout = parseExpectedYarnDevBundlePaths(runExecPath, desktopRoot);
    assert.ok(parsedLayout, "valid scripts/dev-app.cjs run-* path must parse");
    fs.mkdirSync(parsedLayout.macOsDir, { recursive: true });
    fs.writeFileSync(parsedLayout.executablePath, "#!/bin/sh\n", "utf8");
    fs.writeFileSync(parsedLayout.infoPlistPath, "{}", "utf8");
    const canonicalRoot = fs.realpathSync(desktopRoot);
    const canonicalLayout = parseExpectedYarnDevBundlePaths(
      path.join(canonicalRoot, "node_modules", ".flops-dev-apps", "run-AbC123", "FlopsDesktop.app", "Contents", "MacOS", "Electron"),
      canonicalRoot,
    );

    const makeYarnDevDisplay = ({
      executable = canonicalLayout.executablePath,
      identifier = MACOS_LIVE_BUNDLE_ID,
      format = "app bundle with Mach-O thin (arm64)",
      flags = "0x20002(adhoc,runtime)",
      cdHash = VALID_CDHASH,
      signatureLine = "Signature=adhoc",
      infoPlistLine = "Info.plist entries=23",
      sealedResourcesLine = "Sealed Resources version=2 rules=13 files=120",
    } = {}) =>
      [
        `Executable=${executable}`,
        `Identifier=${identifier}`,
        `Format=${format}`,
        `CodeDirectory v=20500 size=412 flags=${flags} hashes=9+5 location=embedded`,
        `CDHash=${cdHash}`,
        signatureLine,
        infoPlistLine,
        "TeamIdentifier=not set",
        sealedResourcesLine,
      ].filter(Boolean).join("\n");

    const makeRunner = (overrides = {}) => {
      const invoked = [];
      const plistObj = overrides.plistObj !== undefined
        ? overrides.plistObj
        : {
            CFBundleIdentifier: MACOS_LIVE_BUNDLE_ID,
            CFBundleName: "FlopsDesktop",
            CFBundleExecutable: "Electron",
          };
      const pidText = overrides.pidText !== undefined ? overrides.pidText : makeYarnDevDisplay();
      const bundleText = overrides.bundleText !== undefined ? overrides.bundleText : makeYarnDevDisplay();
      const runCommand = (cmd, args, opts) => {
        invoked.push([cmd, ...args]);
        if (cmd === "/usr/bin/codesign" && args.includes("--deep")) {
          assert.equal(opts && opts.timeoutMs, 30000, "deep bundle verification timeout must be 30000ms");
        }
        assert.equal(args.includes("-s") || args.includes("--sign") || args.includes("--force"), false, "verifier must stay strictly read-only");
        if (cmd === "/usr/bin/plutil") {
          return overrides.plutilFail
            ? { status: 1, stdout: "", stderr: "plutil failed" }
            : { status: 0, stdout: JSON.stringify(plistObj), stderr: "" };
        }
        if (cmd === "/usr/bin/codesign") {
          const isVerify = args[0] === "--verify";
          const isBundle = args.includes(canonicalLayout.bundlePath);
          if (isVerify && !isBundle) return overrides.pidVerifyFail ? { status: 1, stdout: "", stderr: "fail" } : { status: 0, stdout: "", stderr: "" };
          if (isVerify && isBundle) return overrides.bundleVerifyFail ? { status: 1, stdout: "", stderr: "fail" } : { status: 0, stdout: "", stderr: "" };
          if (!isVerify && !isBundle) return { status: 0, stdout: overrides.pidStdout || "", stderr: pidText };
          if (!isVerify && isBundle) return { status: 0, stdout: overrides.bundleStdout || "", stderr: bundleText };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      return { runCommand, invoked };
    };

    // 3a. Positive control 1: real `run-*` ad-hoc bundle (matching scripts/dev-app.cjs) PASSES!
    const posRunner = makeRunner();
    const posRes = await verifyMacosYarnDevHostIdentityOfflineForTests({
      platform: "darwin",
      processType: "browser",
      pid: 51515,
      execPath: canonicalLayout.executablePath,
      argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG],
      desktopRoot: canonicalRoot,
      fsImpl: fs,
      runCommand: posRunner.runCommand,
    });
    assert.equal(posRes.ok, true, `yarn dev positive control must pass, got ${JSON.stringify(posRes)}`);
    assert.equal(posRes.attestation.source, YARN_DEV_IDENTITY_SOURCE);
    assert.equal(posRes.attestation.isolatedDevAccept, false);
    assert.equal(posRes.attestation.bundleId, MACOS_LIVE_BUNDLE_ID);
    assert.equal(posRes.attestation.runDirName, "run-AbC123");
    assert.deepEqual(posRunner.invoked[1], ["/usr/bin/codesign", "--verify", "+51515"]);
    assert.deepEqual(posRunner.invoked[2], ["/usr/bin/codesign", "-dv", "--verbose=4", "+51515"]);
    assert.deepEqual(posRunner.invoked[3], ["/usr/bin/codesign", "--verify", "--deep", "--strict", canonicalLayout.bundlePath]);

    // 3b. Positive control 2: inner Mach-O PID (no Info.plist/Sealed Resources on PID) + full on-disk bundle PASSES!
    const innerPidRunner = makeRunner({
      pidText: makeYarnDevDisplay({
        format: "Mach-O thin (arm64)",
        infoPlistLine: "Info.plist=not bound",
        sealedResourcesLine: "Sealed Resources=none",
      }),
    });
    const innerPidRes = await verifyMacosYarnDevHostIdentityOfflineForTests({
      platform: "darwin",
      processType: "browser",
      pid: 51516,
      execPath: canonicalLayout.executablePath,
      argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG],
      desktopRoot: canonicalRoot,
      fsImpl: fs,
      runCommand: innerPidRunner.runCommand,
    });
    assert.equal(innerPidRes.ok, true);

    // 3c. Strict cross-mode segregation & unforgeability!
    const offlineYarnAtt = posRes.attestation;
    assert.equal(validateLiveMacosYarnDevAttestation(offlineYarnAtt).errorCode, "offline_mock_attestation_forbidden_in_live");
    assert.equal(validateLiveMacosYarnDevAttestation({ ...offlineYarnAtt }).errorCode, "untrusted_yarn_dev_identity");
    // Yarn dev attestation MUST NEVER spoof isolated dev-accept (`liveExecutionRequested: true`)!
    assert.equal(validateLiveMacosDevAcceptAttestation(offlineYarnAtt).errorCode, "untrusted_live_identity");
    assert.equal(
      assertAcceptanceRuntimeAllowed({
        isPackaged: false,
        env: { [ACCEPTANCE_ENV_FLAG]: "1" },
        platform: "darwin",
        liveExecutionRequested: true,
        trustedDevIdentity: offlineYarnAtt,
        isolatedUserDataDir: "/Users/dev/.flops-isolated-run",
        resumeDisabled: true,
        officialSwitchBound: true,
        hostControllerInjected: true,
        targetExecutablePath: "/Users/dev/Flops/build/flops-macos-checkbox-target",
      }).errorCode,
      "untrusted_live_identity",
    );
    // Conflicting modes and selftest double strictly forbidden
    assert.equal(
      assertAcceptanceRuntimeAllowed({
        isPackaged: false,
        env: { [ACCEPTANCE_ENV_FLAG]: "1" },
        platform: "darwin",
        liveExecutionRequested: true,
        yarnDevMenuMode: true,
      }).errorCode,
      "conflicting_acceptance_modes",
    );
    assert.equal(
      assertAcceptanceRuntimeAllowed({
        isPackaged: false,
        platform: "darwin",
        yarnDevMenuMode: true,
        selftestPipeDoubleMode: true,
      }).errorCode,
      "selftest_double_forbidden_in_live_or_host",
    );
    // Offline yarn dev attestation CANNOT enter real harnessCore yarnDevMenuMode!
    assert.equal(
      assertAcceptanceRuntimeAllowed({
        isPackaged: false,
        platform: "darwin",
        yarnDevMenuMode: true,
        yarnDevIdentity: offlineYarnAtt,
        officialSwitchBound: true,
        hostControllerInjected: true,
        targetExecutablePath: "/Users/dev/Flops/build/flops-macos-checkbox-target",
      }).errorCode,
      "offline_mock_attestation_forbidden_in_live",
    );
    // Default deny & Windows gates remain untouched
    assert.equal(assertAcceptanceRuntimeAllowed({ isPackaged: false, env: {} }).errorCode, "test_build_flag_required");
    assert.equal(
      assertAcceptanceRuntimeAllowed({ isPackaged: false, platform: "win32", yarnDevMenuMode: true }).errorCode,
      "unsupported_platform",
    );

    // 3d. Negative matrix on yarn dev identity verifier
    const negs = [
      { name: "non_darwin", args: { platform: "win32" }, code: "unsupported_platform" },
      { name: "renderer_process", args: { processType: "renderer" }, code: "main_process_required" },
      { name: "missing_dev_instance_flag", args: { argv: [canonicalLayout.executablePath] }, code: "yarn_dev_instance_flag_required" },
      { name: "forbidden_cli_flag", args: { argv: [YARN_DEV_SWITCH_FLAG, "--pid=123"] }, code: "forbidden_cli_argument" },
      { name: "raw_electron_path", args: { execPath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" }, code: "raw_electron_forbidden" },
      { name: "installed_app_path", args: { execPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop" }, code: "installed_app_forbidden" },
      { name: "isolated_dev_accept_path_rejected_in_yarn_dev", args: { execPath: path.join(canonicalRoot, "build/dev-accept/FlopsDesktopDevAccept.app/Contents/MacOS/Electron") }, code: "isolated_dev_accept_bundle_mismatch" },
      { name: "non_run_prefix_dir", args: { execPath: path.join(canonicalRoot, "node_modules/.flops-dev-apps/fake-123/FlopsDesktop.app/Contents/MacOS/Electron") }, code: "unexpected_yarn_dev_executable_path" },
      { name: "app_translocation", args: { execPath: "/private/var/folders/x/AppTranslocation/UUID/d/FlopsDesktop.app/Contents/MacOS/Electron" }, code: "app_translocation_forbidden" },
      { name: "tmp_path", args: { execPath: "/tmp/FlopsDesktop.app/Contents/MacOS/Electron" }, code: "untrusted_tmp_path_forbidden" },
      { name: "plist_raw_electron_id", runner: { plistObj: { CFBundleIdentifier: "com.github.Electron", CFBundleName: "FlopsDesktop", CFBundleExecutable: "Electron" } }, code: "raw_electron_forbidden" },
      { name: "plist_dev_accept_id_rejected", runner: { plistObj: { CFBundleIdentifier: MACOS_DEV_ACCEPT_BUNDLE_ID, CFBundleName: "FlopsDesktop", CFBundleExecutable: "Electron" } }, code: "isolated_dev_accept_bundle_mismatch" },
      { name: "plist_wrong_exec", runner: { plistObj: { CFBundleIdentifier: MACOS_LIVE_BUNDLE_ID, CFBundleName: "FlopsDesktop", CFBundleExecutable: "FlopsDesktop" } }, code: "unexpected_bundle_executable" },
      { name: "pid_verify_fail", runner: { pidVerifyFail: true }, code: "codesign_pid_verify_failed" },
      { name: "bundle_verify_fail", runner: { bundleVerifyFail: true }, code: "codesign_bundle_verify_failed" },
      { name: "codesign_raw_electron_id", runner: { pidText: makeYarnDevDisplay({ identifier: "Electron" }), bundleText: makeYarnDevDisplay({ identifier: "Electron" }) }, code: "raw_electron_forbidden" },
      { name: "bundle_missing_info_plist", runner: { bundleText: makeYarnDevDisplay({ infoPlistLine: "Info.plist=not bound" }) }, code: "info_plist_not_bound_in_signature" },
      { name: "bundle_missing_sealed_resources", runner: { bundleText: makeYarnDevDisplay({ sealedResourcesLine: "Sealed Resources=none" }) }, code: "sealed_resources_missing" },
      { name: "cdhash_mismatch", runner: { pidText: makeYarnDevDisplay({ cdHash: OTHER_CDHASH }) }, code: "pid_bundle_signature_mismatch" },
      { name: "ambiguous_merged_output", runner: { pidStdout: "Identifier=com.github.Electron" }, code: "codesign_output_ambiguous" },
    ];
    for (const c of negs) {
      const r = makeRunner(c.runner || {});
      const out = await verifyMacosYarnDevHostIdentityOfflineForTests({
        platform: "darwin",
        processType: "browser",
        pid: 51515,
        execPath: canonicalLayout.executablePath,
        argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG],
        desktopRoot: canonicalRoot,
        fsImpl: fs,
        runCommand: r.runCommand,
        ...(c.args || {}),
      });
      assert.equal(out.ok, false, `${c.name}: must fail`);
      assert.equal(out.errorCode, c.code, `${c.name}: expected ${c.code}, got ${out.errorCode}`);
    }

    // Real symlink substitution inside run-* bundle rejected!
    const decoy = path.join(tmpBase, "decoy");
    fs.writeFileSync(decoy, "#!/bin/sh\n", "utf8");
    fs.unlinkSync(canonicalLayout.executablePath);
    fs.symlinkSync(decoy, canonicalLayout.executablePath);
    {
      const r = makeRunner();
      const out = await verifyMacosYarnDevHostIdentityOfflineForTests({
        platform: "darwin",
        processType: "browser",
        pid: 51515,
        execPath: canonicalLayout.executablePath,
        argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG],
        desktopRoot: canonicalRoot,
        fsImpl: fs,
        runCommand: r.runCommand,
      });
      assert.equal(out.ok, false);
      assert.equal(out.errorCode, "symlink_substitution_forbidden");
    }

    // 4. On-demand AppKit target builder: lazy build + atomic rename + full integrity cache reuse + /tmp & symlink rejection
    const outDir = path.join(tmpBase, "target-out");
    const fp1 = computeMacosAppKitTargetSourceFingerprint();
    assert.equal(fp1.ok, true);
    assert.match(fp1.fingerprint, /^[0-9a-f]{64}$/);

    const makeMachoStub = (arch = process.arch) => {
      const buf = Buffer.alloc(64, 0);
      buf.writeUInt32LE(0xfeedfacf, 0);
      buf.writeUInt32LE(arch === "x64" ? 0x01000007 : 0x0100000c, 4);
      return buf;
    };
    let buildCalls = 0;
    const stubBuild = async ({ stagedOutputPath }) => {
      buildCalls += 1;
      fs.writeFileSync(stagedOutputPath, makeMachoStub(process.arch), { mode: 0o755 });
      return { status: 0, stdout: "", stderr: "" };
    };
    const b1 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: outDir, runBuild: stubBuild });
    assert.equal(b1.ok, true);
    assert.equal(b1.built, true);
    assert.equal(b1.reused, false);
    assert.equal(buildCalls, 1);
    assert.equal(path.basename(b1.binaryPath), MACOS_APPKIT_TARGET_BINARY_NAME);

    // Second call with unchanged sources reuses immediately with ZERO build calls!
    const b2 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: outDir, runBuild: stubBuild });
    assert.equal(b2.ok, true);
    assert.equal(b2.reused, true);
    assert.equal(b2.built, false);
    assert.equal(buildCalls, 1);

    // /tmp output dir and symlinked output dir rejected
    assert.equal((await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: "/tmp/bad-target-out", runBuild: stubBuild })).errorCode, "untrusted_tmp_binary_forbidden");
    const symOutDir = path.join(tmpBase, "sym-out");
    fs.symlinkSync(outDir, symOutDir);
    assert.equal((await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: symOutDir, runBuild: stubBuild })).errorCode, "symlink_substitution_forbidden");

    // 5. Ephemeral non-persistent session enforcement in electronControlWindowFactory
    {
      let capturedOpts = null;
      class CaptureBW {
        constructor(opts) {
          capturedOpts = opts;
          this._destroyed = false;
          this.webContents = {
            id: 1,
            ipc: { on() {}, removeListener() {} },
            getLastWebPreferences: () => opts.webPreferences,
          };
        }
        isDestroyed() { return this._destroyed; }
        isFocused() { return true; }
        loadURL() { return Promise.reject(new Error("stop_after_capture")); }
        close() { this._destroyed = true; }
      }
      const ef = createElectronControlWindowFactory({ BrowserWindow: CaptureBW, useEphemeralSession: true });
      await ef({ windowInstanceSeq: 1, navigationGen: 1, onAction: () => {} });
      assert.ok(capturedOpts && typeof capturedOpts.webPreferences.partition === "string");
      assert.ok(capturedOpts.webPreferences.partition.startsWith("flops-cu-acc-mem-"), "ephemeral partition must be in-memory non-persist");
      assert.equal(capturedOpts.webPreferences.partition.startsWith("persist:"), false);

      // Persistent partition MUST be rejected by verifyRealWebPreferencesIfAvailable!
      const persistCheck = verifyRealWebPreferencesIfAvailable({
        webContents: {
          getLastWebPreferences: () => ({ ...CONTROL_WINDOW_WEB_PREFERENCES, partition: "persist:evil" }),
        },
      });
      assert.equal(persistCheck.ok, false);
      assert.equal(persistCheck.errorCode, "insecure_control_window_preferences");
    }

    // 6. Concurrent controller interference guard (shared daily yarn dev controller protection)
    {
      let state = { control_state: "armed_idle", control_epoch: 5, last_activity: { at: 1000, command: "screenshot" } };
      let hud = { observed: true, actual_shown_seq: 2, label_delivered_seq: 2 };
      const fakeCtrl = {
        getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
        getStateSnapshot: () => state,
        experimentalSetCheckboxState: async () => ({ ok: true }),
        cancelActiveInput: async () => ({ ok: true }),
        readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
        getHudObservationInternal: () => hud,
      };
      const guard = createYarnDevConcurrentInterferenceGuard(fakeCtrl);

      // Busy controller (injecting) rejected immediately
      state = { ...state, control_state: "injecting" };
      assert.equal(guard.captureIdleBaseline().errorCode, "concurrent_controller_activity");

      // Idle baseline captured cleanly
      state = { ...state, control_state: "armed_idle" };
      const b = guard.captureIdleBaseline();
      assert.equal(b.ok, true);
      assert.equal(guard.assertNoInterferenceBeforeDispatch(b.baseline).ok, true);

      // Concurrent HTTP bridge action during countdown mutating last_activity -> rejected!
      state = { ...state, last_activity: { at: 2000, command: "click" } };
      assert.equal(guard.assertNoInterferenceBeforeDispatch(b.baseline).errorCode, "concurrent_controller_activity");

      // Concurrent epoch jump -> rejected!
      state = { control_state: "armed_idle", control_epoch: 6, last_activity: { at: 1000, command: "screenshot" } };
      assert.equal(guard.assertNoInterferenceBeforeDispatch(b.baseline).errorCode, "concurrent_controller_activity");
      assert.equal(guard.assertNoInterferenceAfterDispatch(b.baseline).errorCode, "concurrent_controller_activity");

      // Single expected HUD increment (+1) after dispatch -> OK; multiple concurrent HUD activations (+2) on normal ok -> rejected!
      state = { control_state: "armed_idle", control_epoch: 5, last_activity: { at: 1500, command: "experimental_set_checkbox" } };
      hud = { observed: true, actual_shown_seq: 3, label_delivered_seq: 3 };
      assert.equal(guard.assertNoInterferenceAfterDispatch(b.baseline, { ok: true, dispatched: true }).ok, true);
      hud = { observed: true, actual_shown_seq: 4, label_delivered_seq: 4 };
      assert.equal(guard.assertNoInterferenceAfterDispatch(b.baseline, { ok: true, dispatched: true }).errorCode, "concurrent_controller_activity");
      // Single uncertain dispatched outcome emits 2 legitimate HUD updates (start + uncertain) -> MUST NOT trigger false concurrency error!
      state = { control_state: "armed_idle", control_epoch: 5, last_activity: { at: 1501, command: "experimental_set_checkbox_uncertain" } };
      hud = { observed: true, actual_shown_seq: 4, label_delivered_seq: 4 };
      assert.equal(guard.assertNoInterferenceAfterDispatch(b.baseline, { ok: false, dispatched: true, errorCode: "outcome_unknown" }).ok, true);
      // External non-checkbox bridge activity after dispatch (e.g. click) -> rejected!
      state = { control_state: "armed_idle", control_epoch: 5, last_activity: { at: 1600, command: "click" } };
      hud = { observed: true, actual_shown_seq: 3, label_delivered_seq: 3 };
      assert.equal(guard.assertNoInterferenceAfterDispatch(b.baseline, { ok: true, dispatched: true }).errorCode, "concurrent_controller_activity");
    }

    // 7. Menu visibility predicate & manual menu controller (zero startup side effects, strict manual gate)
    assert.equal(
      canExposeMacosYarnDevMenu({
        app: { isPackaged: false },
        argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG],
        platform: "darwin",
        processType: "browser",
        execPath: canonicalLayout.executablePath,
        desktopRoot: canonicalRoot,
      }),
      true,
    );
    assert.equal(
      canExposeMacosYarnDevMenu({
        app: { isPackaged: true },
        argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG],
        platform: "darwin",
        processType: "browser",
        execPath: canonicalLayout.executablePath,
        desktopRoot: canonicalRoot,
      }),
      false,
    );
    assert.equal(
      canExposeMacosYarnDevMenu({
        app: { isPackaged: false },
        argv: [canonicalLayout.executablePath, canonicalRoot],
        platform: "darwin",
        processType: "browser",
        execPath: canonicalLayout.executablePath,
        desktopRoot: canonicalRoot,
      }),
      false,
    );
    assert.equal(
      canExposeMacosYarnDevMenu({
        app: { isPackaged: false },
        argv: [canonicalLayout.executablePath, canonicalRoot, YARN_DEV_SWITCH_FLAG, "--auto-run"],
        platform: "darwin",
        processType: "browser",
        execPath: canonicalLayout.executablePath,
        desktopRoot: canonicalRoot,
      }),
      false,
    );

    const spec = createMacosYarnDevMenuItemSpec({ onManualClick: () => {} });
    assert.equal(spec.label, DEFAULT_YARN_DEV_MENU_LABEL);
    assert.equal(typeof spec.click, "function");

    let switchMutated = 0;
    const safeHostCtrl = {
      getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
      getStateSnapshot: () => ({ enabled: false, control_state: "disabled", control_epoch: 1, last_activity: null }),
      setEnabled: () => { switchMutated += 1; },
      experimentalSetCheckboxState: async () => ({ ok: true }),
      cancelActiveInput: async () => ({ ok: true }),
      readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
      getHudObservationInternal: () => ({ observed: true, actual_shown_seq: 0, label_delivered_seq: 0 }),
    };

    // Forbidden override keys on controller construction rejected
    for (const badKey of ["appIdentity", "yarnDevIdentity", "targetExecutablePath", "autoEnable", "allowMock", "isPackaged"]) {
      assert.throws(
        () => createMacosYarnDevAcceptanceMenuController({
          app: { isPackaged: false },
          BrowserWindow: class DummyBW {},
          screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
          hostController: safeHostCtrl,
          [badKey]: true,
        }),
        (err) => err && err.errorCode === "forbidden_menu_adapter_override",
      );
    }

    const menuCtrl = createMacosYarnDevAcceptanceMenuController({
      app: { isPackaged: false },
      BrowserWindow: class DummyBW {},
      screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
      hostController: safeHostCtrl,
      argv: [YARN_DEV_SWITCH_FLAG],
    });
    // Rejects non-manual trigger & external target arguments
    assert.equal((await menuCtrl.openFromManualMenuClick()).errorCode, "manual_initiation_required");
    assert.equal((await menuCtrl.openFromManualMenuClick({ userInitiated: false })).errorCode, "manual_initiation_required");
    assert.equal((await menuCtrl.openFromManualMenuClick({ userInitiated: true, pid: 999 })).errorCode, "forbidden_manual_trigger_argument");
    assert.equal((await menuCtrl.openFromManualMenuClick({ userInitiated: true, target: "other" })).errorCode, "forbidden_manual_trigger_argument");
    // In plain Node (process.type !== "browser"), fails closed cleanly without building/opening/mutating!
    assert.equal((await menuCtrl.openFromManualMenuClick({ userInitiated: true })).errorCode, "main_process_required");
    assert.equal(switchMutated, 0);
    await menuCtrl.dispose();
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Daily macOS yarn dev real call-chain E2E integration (isolated test process, ZERO backdoors): open -> launch -> start -> stop -> dispose, duplicate clicks, stop preemption, invalidation cleanup, cache corruption, and uncertain 2-HUD no-retry", async () => {
  const os = require("node:os");
  const desktopRoot = path.resolve(__dirname, "..");

  const driverScript = `
"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const vm = require("node:vm");

const desktopRoot = process.env.TEST_DESKTOP_ROOT;
const scenario = process.env.TEST_SCENARIO;
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "flops-yarndev-e2e-"));

const realRunDirVirtual = path.join(desktopRoot, "node_modules", ".flops-dev-apps", "run-E2eTest01");
const realTargetDirVirtual = path.join(desktopRoot, "build", "checkbox-acceptance-target");
const mappedRunDir = path.join(tmpBase, "run-E2eTest01");
const mappedTargetDir = path.join(tmpBase, "checkbox-acceptance-target");
const virtualExecPath = path.join(realRunDirVirtual, "FlopsDesktop.app", "Contents", "MacOS", "Electron");
const virtualBundlePath = path.join(realRunDirVirtual, "FlopsDesktop.app");
const mappedMacOsDir = path.join(mappedRunDir, "FlopsDesktop.app", "Contents", "MacOS");
const mappedExecPath = path.join(mappedMacOsDir, "Electron");
const mappedInfoPlist = path.join(mappedRunDir, "FlopsDesktop.app", "Contents", "Info.plist");
fs.mkdirSync(mappedMacOsDir, { recursive: true });
fs.writeFileSync(mappedExecPath, "#!/bin/sh\\n", { mode: 0o755 });
fs.writeFileSync(mappedInfoPlist, "{}", "utf8");

function makeMachoStubBuffer(arch = process.arch) {
  const buf = Buffer.alloc(64, 0);
  // MH_MAGIC_64 (little-endian 0xfeedfacf) + CPU_TYPE_ARM64 (0x0100000c) or CPU_TYPE_X86_64 (0x01000007)
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(arch === "x64" ? 0x01000007 : 0x0100000c, 4);
  return buf;
}

const canonicalDesktopRoot = fs.realpathSync(desktopRoot);
const canonicalRunParent = path.join(canonicalDesktopRoot, "node_modules", ".flops-dev-apps");
const canonicalRunDir = path.join(canonicalRunParent, "run-E2eTest01");
const canonicalTargetDir = path.join(canonicalDesktopRoot, "build", "checkbox-acceptance-target");

function remapPath(p) {
  if (typeof p !== "string") return p;
  const resolved = path.resolve(p);
  for (const prefix of [realRunDirVirtual, canonicalRunDir]) {
    if (resolved === prefix || resolved.startsWith(prefix + path.sep)) {
      return mappedRunDir + resolved.slice(prefix.length);
    }
  }
  for (const prefix of [realTargetDirVirtual, canonicalTargetDir]) {
    if (resolved === prefix || resolved.startsWith(prefix + path.sep)) {
      return mappedTargetDir + resolved.slice(prefix.length);
    }
  }
  return p;
}

function unmapCanonicalPath(p) {
  if (typeof p !== "string") return p;
  const realMappedRun = fs.realpathSync(mappedRunDir);
  if (p === realMappedRun || p.startsWith(realMappedRun + path.sep)) {
    return canonicalRunDir + p.slice(realMappedRun.length);
  }
  if (fs.existsSync(mappedTargetDir)) {
    const realMappedTarget = fs.realpathSync(mappedTargetDir);
    if (p === realMappedTarget || p.startsWith(realMappedTarget + path.sep)) {
      return canonicalTargetDir + p.slice(realMappedTarget.length);
    }
  }
  return p;
}

// Virtualize ONLY OS fs/child_process inside this isolated test child process (ZERO backdoors in library modules!)
const fakeFs = new Proxy(fs, {
  get(target, prop) {
    if (prop === "lstatSync") {
      return (p, ...rest) => {
        const rp = typeof p === "string" ? path.resolve(p) : p;
        if (rp === canonicalRunParent || rp === path.join(desktopRoot, "node_modules", ".flops-dev-apps")) {
          return target.lstatSync(tmpBase, ...rest);
        }
        return target.lstatSync(remapPath(p), ...rest);
      };
    }
    if (prop === "realpathSync") {
      return (p, ...rest) => {
        const res = target.realpathSync(remapPath(p), ...rest);
        return unmapCanonicalPath(res);
      };
    }
    if (["existsSync", "mkdirSync", "readFileSync", "writeFileSync", "renameSync", "unlinkSync", "chmodSync", "accessSync", "statSync", "rmSync"].includes(prop)) {
      return (p, ...rest) => {
        if (prop === "renameSync") {
          return target.renameSync(remapPath(p), remapPath(rest[0]));
        }
        return target[prop](remapPath(p), ...rest);
      };
    }
    const v = target[prop];
    return typeof v === "function" ? v.bind(target) : v;
  },
});

const VALID_CDHASH = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const canonicalExec = path.join(canonicalRunDir, "FlopsDesktop.app", "Contents", "MacOS", "Electron");
const canonicalBundle = path.join(canonicalRunDir, "FlopsDesktop.app");
const canonicalTargetBin = path.join(canonicalTargetDir, "flops-macos-checkbox-target-appkit");
const stateLog = {
  syncCalls: [],
  asyncCalls: [],
  swiftcCalls: 0,
  spawnedTargets: [],
  refuseTargetExit: false,
  codesignDelayMs: scenario === "duplicate_and_nonblocking" || scenario === "dispose_during_open" ? 45 : 5,
  swiftcDelayMs: scenario === "duplicate_and_nonblocking" || scenario === "dispose_during_open" ? 45 : 5,
};

function makeCodesignOutput() {
  return [
    "Executable=" + canonicalExec,
    "Identifier=studio.xenotech.flopsdesktop",
    "Format=app bundle with Mach-O thin (arm64)",
    "CodeDirectory v=20500 size=412 flags=0x20002(adhoc,runtime) hashes=9+5 location=embedded",
    "CDHash=" + VALID_CDHASH,
    "Signature=adhoc",
    "Info.plist entries=23",
    "TeamIdentifier=not set",
    "Sealed Resources version=2 rules=13 files=120",
  ].join("\\n");
}

class FakeNativeTargetChild extends EventEmitter {
  constructor(pid, env) {
    super();
    this.pid = pid;
    this.env = env;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
    this.exitCode = null;
    this.signalCode = null;
    this.checked = false;
    this.actionCount = 0;
    this._buf = "";
    this.stdin.on("data", (chunk) => {
      this._buf += chunk.toString("utf8");
      let idx;
      while ((idx = this._buf.indexOf("\\n")) >= 0) {
        const line = this._buf.slice(0, idx);
        this._buf = this._buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === "target:read-state") {
          this.stdout.write(JSON.stringify({
            type: "target:state",
            protocolVersion: 1,
            sessionId: env.FLOPS_ACCEPTANCE_SESSION_ID,
            nonce: env.FLOPS_ACCEPTANCE_NONCE,
            reqId: msg.reqId,
            pid: this.pid,
            checked: this.checked,
            disabled: false,
            actionCount: this.actionCount,
            selfBecameFrontmost: false,
            selfBecameActive: false,
            anyWindowBecameKeyOrMain: false,
          }) + "\\n");
        } else if (msg.type === "target:shutdown") {
          if (!stateLog.refuseTargetExit) {
            this.stdout.write(JSON.stringify({
              type: "target:bye",
              protocolVersion: 1,
              sessionId: env.FLOPS_ACCEPTANCE_SESSION_ID,
              nonce: env.FLOPS_ACCEPTANCE_NONCE,
              pid: this.pid,
              reason: msg.reason || "parent_shutdown",
            }) + "\\n");
            setImmediate(() => {
              this.killed = true;
              this.exitCode = 0;
              this.emit("exit", 0, null);
            });
          }
        }
      }
    });
    setImmediate(() => {
      this.stdout.write(JSON.stringify({
        type: "target:ready",
        protocolVersion: 1,
        sessionId: env.FLOPS_ACCEPTANCE_SESSION_ID,
        nonce: env.FLOPS_ACCEPTANCE_NONCE,
        handshakeToken: env.FLOPS_ACCEPTANCE_HANDSHAKE,
        pid: this.pid,
        platform: "darwin",
        targetKind: "macos_appkit_gui",
        scenarioId: "standard_checkbox_off_to_on_readback",
        windowTitle: "FlopsCheckboxTarget-Standard",
        windowIdentifier: "flops.target.win.standard",
        windowNumber: 7771,
        windowNativeHandle: 0,
        elementIdentifier: "flops.target.cb.std_off",
        elementTitle: "StdCheckboxOff",
        nonActivating: true,
        checked: false,
        disabled: false,
        actionCount: 0,
        selfBecameFrontmost: false,
        selfBecameActive: false,
        anyWindowBecameKeyOrMain: false,
      }) + "\\n");
    });
  }
  kill() {
    if (!stateLog.refuseTargetExit) {
      this.killed = true;
      this.exitCode = 0;
      setImmediate(() => this.emit("exit", 0, null));
    }
  }
}

function handleFakeOsCommand(cmd, args, cb) {
  const finish = (err, stdout, stderr) => {
    if (cb) cb(err, stdout, stderr);
  };
  if (cmd === "/usr/bin/plutil") {
    return setTimeout(() => finish(null, JSON.stringify({
      CFBundleIdentifier: "studio.xenotech.flopsdesktop",
      CFBundleName: "FlopsDesktop",
      CFBundleExecutable: "Electron",
    }), ""), 2);
  }
  if (cmd === "/usr/bin/codesign") {
    const isVerify = args[0] === "--verify";
    return setTimeout(() => {
      if (isVerify) return finish(null, "", "");
      return finish(null, "", makeCodesignOutput());
    }, stateLog.codesignDelayMs);
  }
  if (cmd === "/usr/bin/swiftc") {
    stateLog.swiftcCalls += 1;
    const outIdx = args.indexOf("-o");
    const outPath = outIdx >= 0 ? args[outIdx + 1] : "";
    return setTimeout(() => {
      fakeFs.writeFileSync(outPath, makeMachoStubBuffer(process.arch), { mode: 0o755 });
      finish(null, "", "");
    }, stateLog.swiftcDelayMs);
  }
  return setTimeout(() => finish(Object.assign(new Error("unexpected"), { code: 1 }), "", "unexpected"), 2);
}

const origChildProcess = require("node:child_process");
let nextTargetPid = 88100;
const fakeChildProcess = {
  ...origChildProcess,
  spawnSync(cmd, args) {
    stateLog.syncCalls.push([cmd, ...args]);
    if (cmd === "/usr/bin/plutil") {
      return { status: 0, stdout: JSON.stringify({ CFBundleIdentifier: "studio.xenotech.flopsdesktop", CFBundleName: "FlopsDesktop", CFBundleExecutable: "Electron" }), stderr: "" };
    }
    if (cmd === "/usr/bin/codesign") {
      return { status: 0, stdout: "", stderr: args[0] === "--verify" ? "" : makeCodesignOutput() };
    }
    if (cmd === "/usr/bin/swiftc") {
      stateLog.swiftcCalls += 1;
      const outIdx = args.indexOf("-o");
      const outPath = outIdx >= 0 ? args[outIdx + 1] : "";
      fakeFs.writeFileSync(outPath, makeMachoStubBuffer(process.arch), { mode: 0o755 });
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected sync" };
  },
  execFile(cmd, args, opts, cb) {
    const callback = typeof opts === "function" ? opts : cb;
    stateLog.asyncCalls.push([cmd, ...args]);
    const child = new EventEmitter();
    child.kill = () => {};
    handleFakeOsCommand(cmd, args, (err, stdout, stderr) => callback(err, stdout, stderr));
    return child;
  },
  spawn(cmd, args, opts) {
    if (cmd === "/usr/bin/plutil" || cmd === "/usr/bin/codesign" || cmd === "/usr/bin/swiftc") {
      stateLog.asyncCalls.push([cmd, ...(args || [])]);
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => { proc.emit("close", null, "SIGTERM"); };
      handleFakeOsCommand(cmd, args || [], (err, stdout, stderr) => {
        if (stdout) proc.stdout.end(stdout); else proc.stdout.end();
        if (stderr) proc.stderr.end(stderr); else proc.stderr.end();
        proc.emit("close", err ? (err.code || 1) : 0, null);
      });
      return proc;
    }
    // Real target binary spawn — verify exact fixed binary path & zero args!
    assert.equal(path.resolve(cmd), path.resolve(realTargetDirVirtual, "flops-macos-checkbox-target-appkit"));
    assert.deepEqual(args || [], []);
    const child = new FakeNativeTargetChild(++nextTargetPid, opts.env);
    stateLog.spawnedTargets.push(child);
    return child;
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "node:fs" || request === "fs") return fakeFs;
  if (request === "node:child_process" || request === "child_process") return fakeChildProcess;
  return origLoad.apply(this, arguments);
};

Object.defineProperty(process, "type", { value: "browser", configurable: true, writable: true });
Object.defineProperty(process, "execPath", { value: virtualExecPath, configurable: true, writable: true });
process.argv = [virtualExecPath, desktopRoot, "--flops-development-instance"];

const {
  createMacosYarnDevAcceptanceMenuController,
} = require(path.join(desktopRoot, "tests/checkbox-acceptance/yarnDevMenuAdapter"));
const {
  ensureMacosAppKitTargetBuiltOnDemand,
} = require(path.join(desktopRoot, "tests/checkbox-acceptance/macosTargetBuilder"));
const {
  CONTROL_WINDOW_PRELOAD_PATH,
  EXPECTED_CONTROL_PAGE_URL,
} = require(path.join(desktopRoot, "tests/checkbox-acceptance/electronControlWindowFactory"));
const { createComputerUseController } = require(path.join(desktopRoot, "main/computerUse"));

function runRealPreloadInSandbox(win) {
  const preloadSrc = fs.readFileSync(CONTROL_WINDOW_PRELOAD_PATH, "utf8");
  const makeNode = (id, tag) => {
    const listeners = new Map();
    return {
      id, tagName: tag, disabled: false, textContent: "", value: "Flops probe", selectionStart: 2, selectionEnd: 8,
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      dispatchEvent(ev) {
        const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
        for (const fn of listeners.get(e.type) || []) fn(e);
        return e;
      },
    };
  };
  const probeInput = makeNode("probe-input", "INPUT");
  const btnLaunch = makeNode("btn-launch", "BUTTON");
  const btnStart = makeNode("btn-start", "BUTTON");
  const btnStop = makeNode("btn-stop", "BUTTON");
  const statusEl = makeNode("status", "DIV");
  const byId = { "probe-input": probeInput, "btn-launch": btnLaunch, "btn-start": btnStart, "btn-stop": btnStop, status: statusEl };
  const docNode = {
    readyState: "complete", visibilityState: "visible", activeElement: probeInput, _focused: true,
    hasFocus: () => docNode._focused,
    getElementById: (id) => byId[id] || null,
    addEventListener(type, fn) { this._l = this._l || new Map(); if (!this._l.has(type)) this._l.set(type, []); this._l.get(type).push(fn); },
  };
  const winNode = {
    addEventListener(type, fn) { this._l = this._l || new Map(); if (!this._l.has(type)) this._l.set(type, []); this._l.get(type).push(fn); },
  };
  const ipcRendererListeners = new Map();
  const ipcRenderer = {
    on(ch, fn) { if (!ipcRendererListeners.has(ch)) ipcRendererListeners.set(ch, []); ipcRendererListeners.get(ch).push(fn); },
    send(ch, ...args) {
      win.webContents.ipc.emit(ch, { sender: win.webContents, senderFrame: win.committedFrame }, ...args);
    },
  };
  win._deliverToPreload = (ch, ...args) => {
    for (const fn of ipcRendererListeners.get(ch) || []) fn({}, ...args);
  };
  vm.runInNewContext(preloadSrc, {
    require: (id) => (id === "electron" ? { ipcRenderer } : null),
    window: winNode,
    document: docNode,
    setTimeout,
    clearTimeout,
  });
  return {
    probeInput, btnLaunch, btnStart, btnStop, statusEl, docNode,
    clickButton(btn, { isTrusted = true } = {}) {
      btn.dispatchEvent({ type: "mousedown", isTrusted });
      btn.dispatchEvent({ type: "click", isTrusted });
    },
  };
}

class FakeBrowserWindow extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this._destroyed = false;
    this._focused = true;
    this.committedFrame = { routingId: 2, processId: 200, frameTreeNodeId: 1, url: EXPECTED_CONTROL_PAGE_URL, parent: null, send: (ch, ...args) => this._deliverToPreload?.(ch, ...args) };
    const wc = new EventEmitter();
    wc.id = 10 + FakeBrowserWindow.instances.length;
    wc.ipc = new EventEmitter();
    wc.mainFrame = { routingId: 1, processId: 200, frameTreeNodeId: 1, url: "about:blank", parent: null, send: () => {} };
    wc.setWindowOpenHandler = () => {};
    wc.getLastWebPreferences = () => opts.webPreferences;
    this.webContents = wc;
    FakeBrowserWindow.instances.push(this);
  }
  isDestroyed() { return this._destroyed; }
  isFocused() { return !this._destroyed && this._focused; }
  loadURL(url) {
    return new Promise((resolve) => {
      setTimeout(() => {
        if (this._destroyed) return resolve();
        this.webContents.emit("did-start-navigation", {}, url, false, true);
        this.webContents.mainFrame = this.committedFrame;
        this.webContents.emit("did-navigate", {}, url);
        this.preload = runRealPreloadInSandbox(this);
        this.webContents.emit("did-finish-load");
        resolve();
      }, 5);
    });
  }
  close() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.emit("closed");
  }
  destroy() { this.close(); }
}
FakeBrowserWindow.instances = [];

class MockHudWindow extends EventEmitter {
  constructor() {
    super();
    this._destroyed = false;
    this._visible = false;
    this.webContents = new EventEmitter();
    this.webContents.executeJavaScript = async () => undefined;
    this.webContents.send = () => {};
    this.webContents.isDestroyed = () => this._destroyed;
  }
  loadFile() { this.webContents.emit("did-finish-load"); }
  loadURL() { this.webContents.emit("did-finish-load"); }
  setAlwaysOnTop() {}
  setIgnoreMouseEvents() {}
  setVisibleOnAllWorkspaces() {}
  setBounds() {}
  showInactive() { if (!this._destroyed) this._visible = true; }
  hide() { this._visible = false; }
  isVisible() { return !this._destroyed && this._visible; }
  isDestroyed() { return this._destroyed; }
  destroy() { this._destroyed = true; this._visible = false; }
}

const makeZeroPointerObs = () => ({
  version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
  observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
});

(async () => {
  try {
    let hostEnabled = true;
    let hostWriteCalls = 0;
    let dispatchMode = scenario === "uncertain_two_hud" ? "uncertain" : "success";
    let dispatchPending = false;
    let releaseDispatch = null;
    const fgObj = { pid: process.pid, app_name: "FlopsDesktop", title: "Control" };
    const backend = {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy: true,
        faultListenerLost: false,
        cooldownRemainingMs: 0,
        controlEpoch: 1,
        foregroundWindow: fgObj,
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => fgObj,
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      captureDisplay: async () => ({ ok: true, imageBase64: "", mimeType: "image/png", imageWidth: 100, imageHeight: 100 }),
      setCheckboxState: async (payload) => {
        dispatchPending = true;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 120);
          releaseDispatch = () => { clearTimeout(t); resolve(); };
        });
        dispatchPending = false;
        releaseDispatch = null;
        const child = stateLog.spawnedTargets[stateLog.spawnedTargets.length - 1];
        if (dispatchMode === "uncertain") {
          return {
            ok: false,
            errorCode: "outcome_unknown",
            dispatched: true,
            changed: false,
            alreadyInTargetState: false,
            actualChecked: null,
            expectedChecked: payload.expectedChecked,
            targetChecked: payload.targetChecked,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "unknown",
            pointerObservation: makeZeroPointerObs(),
          };
        }
        if (child) {
          child.checked = payload.targetChecked;
          child.actionCount += 1;
        }
        return {
          ok: true,
          dispatched: true,
          changed: true,
          alreadyInTargetState: false,
          actualChecked: payload.targetChecked,
          expectedChecked: payload.expectedChecked,
          targetChecked: payload.targetChecked,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "verified",
          pointerObservation: makeZeroPointerObs(),
        };
      },
      destroy: () => { throw new Error("MUST NEVER destroy hostController"); },
    };

    const hostController = createComputerUseController({
      platform: "darwin",
      BrowserWindow: MockHudWindow,
      screen: {
        getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 24, width: 1280, height: 776 }, scaleFactor: 2 }),
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 24, width: 1280, height: 776 }, scaleFactor: 2 }],
        getCursorScreenPoint: () => ({ x: 400, y: 300 }),
      },
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: hostEnabled }),
        writeWindowCloseSetting: () => { hostWriteCalls += 1; throw new Error("MUST NEVER write host settings"); },
      },
      backendOverride: backend,
      experimentalDirectUiEnabled: true,
    });

    const screenApi = {
      getCursorScreenPoint: () => {
        if (dispatchPending && releaseDispatch) {
          const d = releaseDispatch;
          releaseDispatch = null;
          setImmediate(d);
        }
        return { x: 400, y: 300 };
      },
    };

    const ctrl = createMacosYarnDevAcceptanceMenuController({
      app: { isPackaged: false },
      BrowserWindow: FakeBrowserWindow,
      screen: screenApi,
      hostController,
      argv: process.argv,
      settleCountdownMs: scenario === "stop_preemption" ? 120 : 30,
      maxCooldownWaitMs: 300,
      countdownPollIntervalMs: 10,
      postDispatchBlurSettleMs: 15,
      cursorPollIntervalMs: 5,
      shutdownGraceMs: 80,
    });

    if (scenario === "e2e_pass") {
      const openRes = await ctrl.openFromManualMenuClick({ userInitiated: true });
      assert.equal(openRes.ok, true, "open must succeed: " + JSON.stringify(openRes));
      assert.equal(openRes.control_window_open, true);
      assert.equal(ctrl.getStatus().control_window_open, true, "boundWindow must be alive right after open");
      assert.equal(stateLog.syncCalls.length, 0, "must NOT call blocking spawnSync for codesign/plutil/swiftc");

      const win = FakeBrowserWindow.instances[0];
      assert.ok(win.opts.webPreferences.partition.startsWith("flops-cu-acc-mem-"));

      win.preload.clickButton(win.preload.btnLaunch, { isTrusted: true });
      const launchRes = await openRes.getLastActionPromise();
      assert.equal(launchRes.ok, true, "launch via real preload click must succeed: " + JSON.stringify(launchRes));
      assert.equal(stateLog.spawnedTargets.length, 1);

      win.preload.clickButton(win.preload.btnStart, { isTrusted: true });
      const startRes = await openRes.getLastActionPromise();
      assert.equal(startRes.ok, true, "start via real preload click must pass 6 channels: " + JSON.stringify(startRes));
      assert.equal(startRes.verified, true);
      assert.equal(startRes.checks.control_foreground.status, "passed");
      assert.equal(startRes.checks.keyboard_focus.status, "passed");
      assert.equal(startRes.checks.checkbox_state.status, "passed");
      assert.equal(startRes.checks.hud_visibility.status, "passed");
      assert.equal(startRes.checks.cursor_displacement.status, "passed");
      assert.equal(startRes.checks.target_non_activation.status, "passed");

      win.preload.clickButton(win.preload.btnStop, { isTrusted: true });
      const stopRes = await openRes.getLastActionPromise();
      assert.equal(stopRes.ok, true, "stop must succeed: " + JSON.stringify(stopRes));
      assert.equal(stopRes.target_closed_confirmed, true, "stop must confirm target exited");
      assert.equal(stateLog.spawnedTargets[0].killed, true);

      const dispRes = await ctrl.dispose();
      assert.equal(dispRes.ok, true);
      assert.equal(dispRes.host_controller_preserved, true);
      assert.equal(win.isDestroyed(), true, "dispose must call closeAndCleanup and destroy window");
      assert.equal(win.webContents.ipc.eventNames().length, 0, "dispose must detach all wc.ipc listeners");
      assert.equal(hostWriteCalls, 0);
    } else if (scenario === "duplicate_and_nonblocking") {
      let ticks = 0;
      const hb = setInterval(() => { ticks += 1; }, 10);
      const p1 = ctrl.openFromManualMenuClick({ userInitiated: true });
      const p2 = ctrl.openFromManualMenuClick({ userInitiated: true });
      const [r1, r2] = await Promise.all([p1, p2]);
      clearInterval(hb);
      assert.equal(r1.ok, true, "first open must succeed: " + JSON.stringify(r1));
      assert.equal(r2.ok, false);
      assert.equal(r2.errorCode, "concurrent_acceptance_in_progress");
      assert.ok(ticks >= 2, "event loop must stay responsive during async codesign+swiftc, ticks=" + ticks);
      assert.equal(stateLog.syncCalls.length, 0);
      await ctrl.dispose();
    } else if (scenario === "stop_preemption") {
      const openRes = await ctrl.openFromManualMenuClick({ userInitiated: true });
      assert.equal(openRes.ok, true);
      const win = FakeBrowserWindow.instances[0];
      win.preload.clickButton(win.preload.btnLaunch, { isTrusted: true });
      assert.equal((await openRes.getLastActionPromise()).ok, true);

      win.preload.clickButton(win.preload.btnStart, { isTrusted: true });
      const pStart = openRes.getLastActionPromise();
      await new Promise((r) => setTimeout(r, 15));
      win.preload.clickButton(win.preload.btnStop, { isTrusted: true });
      const stopRes = await openRes.getLastActionPromise();
      const startRes = await pStart;
      assert.equal(startRes.ok, false);
      assert.equal(startRes.dispatched, false);
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.target_closed_confirmed, true);
      assert.equal(stateLog.spawnedTargets[0].killed, true);

      // Now test unconfirmed shutdown honesty: stub child refuses to exit
      stateLog.refuseTargetExit = true;
      win.preload.clickButton(win.preload.btnLaunch, { isTrusted: true });
      const launch2Res = await openRes.getLastActionPromise();
      assert.equal(launch2Res.ok, true, "second launch must succeed: " + JSON.stringify(launch2Res));
      const unconfirmedStop = await ctrl.stopAll({ reason: "manual_stop" });
      assert.equal(unconfirmedStop.ok, false, "must NOT report ok:true when target exit is unconfirmed");
      assert.equal(unconfirmedStop.target_closed_confirmed, false);
      assert.equal(unconfirmedStop.errorCode, "graceful_shutdown_timeout");
      assert.equal(win.preload.statusEl.textContent.includes("Target closed"), false, "must NOT falsely display Target closed");
      stateLog.refuseTargetExit = false;
      await ctrl.dispose();
    } else if (scenario === "dispose_during_open") {
      const pOpen = ctrl.openFromManualMenuClick({ userInitiated: true });
      await new Promise((r) => setTimeout(r, 15));
      const disp = await ctrl.dispose();
      const openRes = await pOpen;
      assert.equal(openRes.ok, false);
      assert.equal(openRes.errorCode, "menu_controller_disposed");
      assert.equal(disp.ok, true);
      assert.equal(ctrl.getStatus().control_window_open, false);
      for (const w of FakeBrowserWindow.instances) {
        assert.equal(w.isDestroyed(), true, "no leaked window after dispose during open");
      }
    } else if (scenario === "invalidation_cleanup") {
      const openRes = await ctrl.openFromManualMenuClick({ userInitiated: true });
      assert.equal(openRes.ok, true);
      const win = FakeBrowserWindow.instances[0];
      win.preload.clickButton(win.preload.btnLaunch, { isTrusted: true });
      assert.equal((await openRes.getLastActionPromise()).ok, true);
      win.webContents.emit("will-navigate", { preventDefault() {} }, "https://evil.example/");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(win.isDestroyed(), true);
      assert.equal(stateLog.spawnedTargets[0].killed, true, "invalidation must reliably stop target child");
      assert.equal(ctrl.getStatus().control_window_open, false);
      // Fresh manual reopen after clean invalidation must succeed
      const reopenRes = await ctrl.openFromManualMenuClick({ userInitiated: true });
      assert.equal(reopenRes.ok, true, "reopen after invalidation must succeed: " + JSON.stringify(reopenRes));
      // Real controller closeSessionForHide must clear activeCleanupPromise -> hasPendingCleanupOrSession() === false AND stay reopenable!
      const hideRes = await ctrl.closeSessionForHide("app_hidden");
      assert.equal(hideRes.ok, true);
      assert.equal(ctrl.hasPendingCleanupOrSession(), false, "hasPendingCleanupOrSession() MUST be false after closeSessionForHide settles");
      assert.equal(ctrl.getStatus().control_window_open, false);
      const reopenAfterHide = await ctrl.openFromManualMenuClick({ userInitiated: true });
      assert.equal(reopenAfterHide.ok, true, "real controller must reopen cleanly after closeSessionForHide: " + JSON.stringify(reopenAfterHide));
      await ctrl.dispose();
    } else if (scenario === "cache_corruption") {
      const b1 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: realTargetDirVirtual });
      assert.equal(b1.ok, true);
      assert.equal(b1.built, true);
      assert.equal(stateLog.swiftcCalls, 1);

      const b2 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: realTargetDirVirtual });
      assert.equal(b2.ok, true);
      assert.equal(b2.reused, true);
      assert.equal(stateLog.swiftcCalls, 1);

      // 1. Corrupt binary bytes (same size) -> MUST rebuild!
      const corrupted = makeMachoStubBuffer(process.arch);
      corrupted[63] = 0xff;
      fakeFs.writeFileSync(b1.binaryPath, corrupted, { mode: 0o755 });
      const b3 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: realTargetDirVirtual });
      assert.equal(b3.ok, true);
      assert.equal(b3.reused, false, "tampered binary bytes MUST NOT be reused");
      assert.equal(b3.built, true);
      assert.equal(stateLog.swiftcCalls, 2);

      // 2. Empty 0-byte binary -> MUST rebuild!
      fakeFs.writeFileSync(b1.binaryPath, Buffer.alloc(0), { mode: 0o755 });
      const b4 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: realTargetDirVirtual });
      assert.equal(b4.ok, true);
      assert.equal(b4.built, true);
      assert.equal(stateLog.swiftcCalls, 3);

      // 3. Strip executable bit -> MUST rebuild!
      fakeFs.chmodSync(b1.binaryPath, 0o644);
      const b5 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: realTargetDirVirtual });
      assert.equal(b5.ok, true);
      assert.equal(b5.built, true);
      assert.equal(stateLog.swiftcCalls, 4);

      // 4. Wrong Mach-O arch (x64 on arm64 or vice versa) -> MUST rebuild!
      const wrongArch = process.arch === "arm64" ? "x64" : "arm64";
      fakeFs.writeFileSync(b1.binaryPath, makeMachoStubBuffer(wrongArch), { mode: 0o755 });
      const b6 = await ensureMacosAppKitTargetBuiltOnDemand({ platform: "darwin", outputDir: realTargetDirVirtual });
      assert.equal(b6.ok, true);
      assert.equal(b6.built, true);
      assert.equal(stateLog.swiftcCalls, 5);
    } else if (scenario === "uncertain_two_hud") {
      const openRes = await ctrl.openFromManualMenuClick({ userInitiated: true });
      assert.equal(openRes.ok, true);
      const win = FakeBrowserWindow.instances[0];
      win.preload.clickButton(win.preload.btnLaunch, { isTrusted: true });
      assert.equal((await openRes.getLastActionPromise()).ok, true);

      const hudBefore = hostController.getHudObservationInternal().actual_shown_seq;
      win.preload.clickButton(win.preload.btnStart, { isTrusted: true });
      const res = await openRes.getLastActionPromise();
      const hudAfter = hostController.getHudObservationInternal().actual_shown_seq;
      assert.equal(hudAfter - hudBefore, 2, "real ComputerUseController emits 2 HUD updates for uncertain checkbox dispatch");
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "outcome_unknown", "2 legitimate HUD signals MUST NOT mask outcome_unknown as concurrent_controller_activity: got " + res.errorCode);
      assert.equal(res.dispatched, true);
      assert.equal(res.side_effect_possible, true);
      assert.equal(res.retry_safe, false);
      await ctrl.dispose();
    }

    process.stdout.write(JSON.stringify({ ok: true, scenario }) + "\\n");
  } catch (err) {
    process.stderr.write((err && err.stack) ? err.stack : String(err));
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
})();
`;

  const runScenario = (scenarioName) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", driverScript], {
        env: {
          ...process.env,
          TEST_DESKTOP_ROOT: desktopRoot,
          TEST_SCENARIO: scenarioName,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  for (const sc of [
    "e2e_pass",
    "duplicate_and_nonblocking",
    "stop_preemption",
    "dispose_during_open",
    "invalidation_cleanup",
    "cache_corruption",
    "uncertain_two_hud",
  ]) {
    const res = await runScenario(sc);
    assert.equal(res.code, 0, `Isolated scenario '${sc}' failed (code=${res.code}):\n${res.stderr}`);
    const lastLine = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "";
    assert.ok(lastLine, `Isolated scenario '${sc}' produced empty stdout (stderr=${res.stderr})`);
    const parsed = JSON.parse(lastLine);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.scenario, sc);
  }
});

test("Real FlopsDesktop/main.js yarn dev menu wiring headless regressions: eligibility gates, missing test file resilience, View menu item, Cmd+Q hide/reopen, bounded <=1s quit before computerUse.destroy(), and timeout/reject safety", async () => {
  const desktopRoot = path.resolve(__dirname, "..");

  // 1. Direct unit checks for createMacosYarnDevMainProcessHost safe dialog & bounded timeout/rejection
  assert.equal(DEFAULT_YARN_DEV_MENU_LABEL, "后台复选框验收…");
  const safeMsg = formatSafeMenuFailureNotice("codesign_bundle_verify_failed");
  assert.ok(safeMsg.includes("签名核验"));
  assert.equal(formatSafeMenuFailureNotice("secret /Users/steven/private.txt").includes("/Users/steven"), false);

  const mainWiringDriver = `
"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

const desktopRoot = process.env.TEST_DESKTOP_ROOT;
const mode = process.env.TEST_MAIN_MODE;
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "flops-main-wiring-"));

const virtualRunExec = path.join(
  desktopRoot,
  "node_modules",
  ".flops-dev-apps",
  "run-MainWiring01",
  "FlopsDesktop.app",
  "Contents",
  "MacOS",
  "Electron",
);

const platformVal = mode === "non_darwin" ? "win32" : "darwin";
Object.defineProperty(process, "platform", { value: platformVal, configurable: true, writable: true });
Object.defineProperty(process, "type", { value: "browser", configurable: true, writable: true });
Object.defineProperty(process, "execPath", {
  value: mode === "plain_electron" ? path.join(desktopRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron") : virtualRunExec,
  configurable: true,
  writable: true,
});

if (mode === "missing_dev_flag") {
  process.argv = [process.execPath, desktopRoot];
} else if (mode === "tray_startup") {
  process.argv = [process.execPath, desktopRoot, "--flops-development-instance", "--tray-startup"];
} else {
  process.argv = [process.execPath, desktopRoot, "--flops-development-instance"];
}

const telemetry = {
  requiredYarnDevAdapter: false,
  menuTemplates: [],
  trayTemplates: [],
  dialogMessages: [],
  computerUseCreateOpts: null,
  eventsOrder: [],
  quitCalls: 0,
  hideCalls: 0,
  openCalls: 0,
  hideCleanupCalls: 0,
  disposeCalls: 0,
  menuCtrlCreated: 0,
  unhandledRejections: [],
};

process.on("unhandledRejection", (reason) => {
  telemetry.unhandledRejections.push((reason && reason.stack) ? reason.stack : String(reason));
});

const app = new EventEmitter();
app.name = "FlopsDesktop";
app.isPackaged = mode === "packaged";
app.userAgentFallback = "Mozilla/5.0 Electron/45.0.0 Chrome/134.0";
app.commandLine = { appendSwitch() {}, getSwitchValue() { return ""; } };
app.disableHardwareAcceleration = () => {};
app.setName = () => {};
app.setActivationPolicy = () => {};
app.dock = { hide() {}, show() {} };
app.getPath = () => tmpBase;
app.requestSingleInstanceLock = () => true;
app.whenReady = () => Promise.resolve();
app.quit = () => {
  telemetry.quitCalls += 1;
  const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  app.emit("before-quit", ev);
  return ev;
};

class StubBrowserWindow extends EventEmitter {
  constructor() {
    super();
    this._destroyed = false;
    this.webContents = new EventEmitter();
    this.webContents.setWindowOpenHandler = () => {};
    this.webContents.send = () => {};
    this.webContents.isDestroyed = () => this._destroyed;
    this.webContents.openDevTools = () => {};
    this.webContents.isDevToolsOpened = () => false;
    this.webContents.closeDevTools = () => {};
    StubBrowserWindow._all.push(this);
  }
  loadURL() { return Promise.resolve(); }
  loadFile() { return Promise.resolve(); }
  show() {}
  hide() { telemetry.hideCalls += 1; }
  focus() {}
  isDestroyed() { return this._destroyed; }
  isVisible() { return !this._destroyed; }
  isMinimized() { return false; }
  restore() {}
  getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  setBounds() {}
  setTitle() {}
  setIcon() {}
  destroy() { this._destroyed = true; }
}
StubBrowserWindow._all = [];
StubBrowserWindow.getAllWindows = () => StubBrowserWindow._all;

class StubTray extends EventEmitter {
  constructor() { super(); }
  setToolTip() {}
  setTitle() {}
  setContextMenu(m) { telemetry.trayTemplates.push(m); }
  popUpContextMenu() {}
  setImage() {}
  isDestroyed() { return false; }
  destroy() {}
}

const fakeElectron = {
  app,
  BrowserWindow: StubBrowserWindow,
  Menu: {
    buildFromTemplate: (t) => t,
    setApplicationMenu: (m) => { telemetry.menuTemplates.push(m); },
  },
  Tray: StubTray,
  ipcMain: { handle() {}, on() {}, removeHandler() {} },
  nativeImage: {
    createFromPath: () => ({ resize: () => ({ setTemplateImage() {}, isEmpty: () => false }), setTemplateImage() {}, isEmpty: () => false }),
    createFromDataURL: () => ({ resize: () => ({ setTemplateImage() {}, isEmpty: () => false }), setTemplateImage() {}, isEmpty: () => false }),
    createFromBuffer: () => ({ resize: () => ({ setTemplateImage() {}, isEmpty: () => false }), setTemplateImage() {}, isEmpty: () => false }),
    createEmpty: () => ({ resize: () => ({ setTemplateImage() {}, isEmpty: () => true }), setTemplateImage() {}, isEmpty: () => true }),
  },
  dialog: {
    showMessageBox: async (parentOrOpts, maybeOpts) => {
      const hasParent = maybeOpts !== undefined;
      const opts = hasParent ? maybeOpts : parentOrOpts;
      const parent = hasParent ? parentOrOpts : null;
      assert.ok(hasParent && parent && typeof parent.isVisible === "function", "macOS must NEVER invoke parentless app-modal dialog.showMessageBox(options)");
      telemetry.dialogMessages.push(opts);
      return { response: 0 };
    },
  },
  shell: { openExternal() {} },
  nativeTheme: new EventEmitter(),
  globalShortcut: { register: () => true, unregisterAll() {} },
  powerMonitor: new EventEmitter(),
  screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }), getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 24, width: 1280, height: 776 }, scaleFactor: 2 }), getAllDisplays: () => [] },
  systemPreferences: { isTrustedAccessibilityClient: () => true },
  desktopCapturer: { getSources: async () => [] },
};

const realComputerUseInstance = {
  startBridgeServer: async () => {},
  getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
  getStateSnapshot: () => ({ enabled: false, control_state: "disabled", control_epoch: 1, last_activity: null }),
  experimentalSetCheckboxState: async () => ({ ok: true }),
  cancelActiveInput: async () => ({ ok: true }),
  readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
  getHudObservationInternal: () => ({ observed: true, actual_shown_seq: 0, label_delivered_seq: 0 }),
  destroy: () => { telemetry.eventsOrder.push("computerUse.destroy"); },
};

const origLoad = Module._load;
const realYarnDevAdapter = origLoad(path.join(desktopRoot, "tests/checkbox-acceptance/yarnDevMenuAdapter"), module, false);

let simulatedOpenBehavior = "ok";
let simulatedDisposeBehavior = "ok";
let activeSimulatedSession = false;

Module._load = function (request, parent, isMain) {
  if (request === "electron") return fakeElectron;
  if (request === "electron-updater") return { autoUpdater: { setFeedURL() {}, on() {}, checkForUpdates: async () => {} } };
  if (request === "./tests/checkbox-acceptance/yarnDevMenuAdapter") {
    telemetry.requiredYarnDevAdapter = true;
    if (mode === "missing_test_file") {
      const e = new Error("Cannot find module './tests/checkbox-acceptance/yarnDevMenuAdapter'");
      e.code = "MODULE_NOT_FOUND";
      throw e;
    }
    if (mode === "eligible_dev_manual_hide_reopen_and_quit" || mode === "eligible_dev_quit_timeout_and_reject") {
      return {
        ...realYarnDevAdapter,
        createMacosYarnDevMainProcessHost: (opts) =>
          realYarnDevAdapter.createMacosYarnDevMainProcessHost({
            ...opts,
            createMenuController: (ctrlOpts) => {
              telemetry.menuCtrlCreated += 1;
              assert.strictEqual(ctrlOpts.hostController, realComputerUseInstance, "must reuse single real computerUse controller");
              let disposed = false;
              let opening = false;
              return {
                openFromManualMenuClick: async () => {
                  telemetry.openCalls += 1;
                  if (disposed) return { ok: false, errorCode: "menu_controller_disposed" };
                  if (simulatedOpenBehavior === "fail_codesign") {
                    return { ok: false, errorCode: "codesign_bundle_verify_failed", error: "raw /secret/path details" };
                  }
                  if (simulatedOpenBehavior === "slow_open") {
                    opening = true;
                    activeSimulatedSession = true;
                    await new Promise((r) => setTimeout(r, 40));
                    opening = false;
                    return activeSimulatedSession
                      ? { ok: true, control_window_open: true }
                      : { ok: false, errorCode: "control_window_invalidated" };
                  }
                  activeSimulatedSession = true;
                  return { ok: true, control_window_open: true };
                },
                closeSessionForHide: async () => {
                  telemetry.hideCleanupCalls += 1;
                  telemetry.eventsOrder.push("acceptance.hideCleanup");
                  activeSimulatedSession = false;
                  opening = false;
                  return { ok: true, target_closed_confirmed: true };
                },
                hasPendingCleanupOrSession: () => Boolean(activeSimulatedSession || opening),
                dispose: async () => {
                  telemetry.disposeCalls += 1;
                  telemetry.eventsOrder.push("acceptance.dispose:start");
                  disposed = true;
                  activeSimulatedSession = false;
                  if (simulatedDisposeBehavior === "hang") {
                    await new Promise(() => {});
                  }
                  if (simulatedDisposeBehavior === "reject") {
                    throw new Error("simulated dispose failure");
                  }
                  await new Promise((r) => setTimeout(r, 15));
                  telemetry.eventsOrder.push("acceptance.dispose:done");
                  return { ok: true, target_closed_confirmed: true };
                },
              };
            },
          }),
      };
    }
    return realYarnDevAdapter;
  }
  if (request === "./main/computerUse") {
    return {
      createComputerUseController: (opts) => {
        telemetry.computerUseCreateOpts = opts;
        return realComputerUseInstance;
      },
    };
  }
  if (request === "./main/businessNetwork") {
    return { installStartupGate: () => {}, initialize: async () => {}, save: () => {}, status: () => ({ gui_effective: null }), onChange: () => {} };
  }
  if (request === "./main/trayMenu") {
    return {
      createTrayNetworkController: () => ({
        getBusy: () => false,
        toggleNetworkEnhancement: () => {},
        confirmAndRestartNetworkEnhancement: () => {},
        inspectNetworkUnavailable: () => {},
      }),
      buildTrayMenuTemplate: ({ actions }) => [{ label: "Quit", click: actions.quitApp }],
      buildTrayMenuToken: () => "tok",
      buildTrayTooltip: () => "Flops",
      applyTrayMenuForPlatform: ({ tray: t, menu }) => { t?.setContextMenu?.(menu); },
    };
  }
  if (request === "./main/systemVolume") return { registerSystemVolume: () => {} };
  if (request === "./main/settings") {
    return {
      readWindowCloseSetting: () => ({ destroyWindowOnClose: true, appearance: "system", forceDisableGpuAccel: false, cobrowserTrustedInsecureOrigins: [] }),
      readOpenConversations: () => [],
      writeOpenConversations: () => {},
      normalizeTrustedInsecureOrigins: () => [],
      markTrustedInsecureOriginsApplied: () => {},
      normalizeAppearanceMode: () => "system",
    };
  }
  if (request === "./main/launchAgent") return { refreshServiceLaunchAgentPathIfEnabledBestEffort: () => {} };
  if (request === "./main/runtime") {
    return {
      ensureServiceProcess: async () => {},
      setComputerUseBridgeProvider: () => {},
      startRuntimeStatusMonitor: () => {},
      stopRuntimeStatusMonitor: () => {},
      isRuntimeReachable: async () => true,
      restartCoreServiceFromUi: async () => {},
      stopCoreForNetworkRestart: async () => {},
      getStatus: async () => ({ running: true }),
      stopCoreServiceFromUi: async () => {},
      stopServiceProcess: async () => {},
    };
  }
  if (request === "./main/ipcHandlers") return { registerIpcHandlers: () => {} };
  if (request === "./main/conversationAudioRegistry") return { registerIpcHandlers: () => {}, clear: () => {} };
  if (request === "./main/externalUrlGuard") return { installExternalUrlGuard: () => {}, routeToRenderer: () => {} };
  if (request === "./main/browserView") {
    return {
      configure: () => {},
      startBridgeServer: async () => {},
      registerIpcHandlers: () => {},
      setDictationMuted: () => {},
      isCastHostWindow: () => false,
      destroyAll: () => {},
    };
  }
  if (request === "./main/macosFilesystemPrivacyProbe") return { warmupMacosFilesystemPrivacyProbes: () => {} };
  if (request === "./main/macosComputerUsePermissions") {
    return {
      createMacosComputerUsePermissionsController: () => ({
        closeHelperWindow: () => { telemetry.eventsOrder.push("permissions.closeHelper"); },
        destroy: () => { telemetry.eventsOrder.push("permissions.destroy"); },
      }),
    };
  }
  if (request === "./main/nativeScroll") return { registerNativeScroll: () => ({ attach() {}, detach() {}, destroy() {} }) };
  if (request === "./main/nativeWorkspaceKeys") return { registerNativeWorkspaceKeys: () => ({ attach() {}, detach() {}, destroy() {} }) };
  if (request === "./main/macWorkspaceKeyRelay") return { installMacWorkspaceKeyRelay: () => {} };
  if (request === "./main/pageNavigationRelay") return { installComposerFocus: () => {} };
  if (request === "./main/floatBall") {
    return {
      configure: () => {},
      registerIpcHandlers: () => {},
      showIfEnabled: () => {},
      isDeskPetFloatingFamilyWindow: () => false,
      destroyFloatBallWindow: () => {},
    };
  }
  if (request === "./main/quickOpenGlobalShortcut") return { register: () => {}, unregister: () => {}, registerQuickOpenGlobalShortcuts: () => {} };
  if (request === "./main/quickOpenDispatch") return { createQuickOpenDispatch: () => ({ trigger() {} }) };
  if (request === "./main/windowCloseShortcut") return { installWindowCloseShortcut: () => {} };
  if (request === "./main/uiLayoutCacheKeys") return { UI_LAYOUT_LOCAL_STORAGE_KEYS: [] };
  return origLoad.apply(this, arguments);
};

// Load REAL FlopsDesktop/main.js!
require(path.join(desktopRoot, "main.js"));

(async () => {
  try {
    // Allow app.whenReady() async chain to settle
    await new Promise((r) => setTimeout(r, 40));

    const latestMenu = telemetry.menuTemplates[telemetry.menuTemplates.length - 1] || [];
    const viewMenu = latestMenu.find((m) => m && m.label === "View");
    const accMenuItem = viewMenu && Array.isArray(viewMenu.submenu)
      ? viewMenu.submenu.find((item) => item && item.label === "后台复选框验收…")
      : null;

    if (["packaged", "non_darwin", "missing_dev_flag", "tray_startup", "plain_electron", "missing_test_file"].includes(mode)) {
      if (mode !== "missing_test_file" && mode !== "plain_electron") {
        assert.equal(telemetry.requiredYarnDevAdapter, false, mode + ": must NOT even require test module");
      }
      assert.equal(accMenuItem || null, null, mode + ": must NOT expose View acceptance menu item");
      assert.notEqual(telemetry.computerUseCreateOpts && telemetry.computerUseCreateOpts.experimentalDirectUiEnabled, true, mode + ": must NOT enable experimentalDirectUiEnabled");
    } else if (mode === "eligible_dev_unused_quit") {
      assert.equal(telemetry.requiredYarnDevAdapter, true);
      assert.ok(accMenuItem, "eligible dev must expose View -> 后台复选框验收…");
      assert.equal(accMenuItem.accelerator, undefined, "menu item must have NO keyboard shortcut");
      assert.equal(telemetry.computerUseCreateOpts.experimentalDirectUiEnabled, true);
      assert.equal(telemetry.menuCtrlCreated, 0, "must NOT lazily construct menu controller at startup");

      // Trigger real quit via Tray Quit menu item when acceptance menu was NEVER clicked -> zero delay, no preventDefault!
      const trayTpl = telemetry.trayTemplates[telemetry.trayTemplates.length - 1] || [];
      const quitItem = trayTpl.find((x) => x && x.label === "Quit");
      assert.ok(quitItem, "tray Quit item must exist");
      await quitItem.click();
      assert.equal(telemetry.quitCalls, 1, "unused menu must NOT preventDefault/re-trigger app.quit");
      assert.ok(telemetry.eventsOrder.includes("computerUse.destroy"), "real quit must call computerUse.destroy");
    } else if (mode === "eligible_dev_manual_hide_reopen_and_quit") {
      assert.ok(accMenuItem, "View -> 后台复选框验收… must exist");
      assert.equal(accMenuItem.accelerator, undefined);
      assert.equal(telemetry.computerUseCreateOpts.experimentalDirectUiEnabled, true);

      // 1. Open failure shows safe concise Chinese dialog (NO raw path leak!)
      simulatedOpenBehavior = "fail_codesign";
      accMenuItem.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(telemetry.menuCtrlCreated, 1);
      assert.equal(telemetry.dialogMessages.length, 1, "open failure must show user dialog feedback");
      assert.equal(telemetry.dialogMessages[0].message.includes("/secret/path"), false, "dialog must never leak raw error");
      assert.ok(telemetry.dialogMessages[0].message.includes("签名核验"));

      // 2. Slow open interrupted by Cmd+Q hide -> stops/cleans BEFORE hideAllWindowsToBackground, AND can reopen afterwards!
      simulatedOpenBehavior = "slow_open";
      accMenuItem.click();
      await new Promise((r) => setTimeout(r, 10));
      const hideEv = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit("before-quit", hideEv);
      assert.equal(hideEv.defaultPrevented, true, "Cmd+Q hide must preventDefault");
      assert.equal(telemetry.hideCleanupCalls, 1, "Cmd+Q hide must immediately trigger acceptance stop/cleanup");
      const hideIdx = telemetry.eventsOrder.indexOf("acceptance.hideCleanup");
      const permHideIdx = telemetry.eventsOrder.indexOf("permissions.closeHelper");
      assert.ok(hideIdx >= 0 && permHideIdx > hideIdx, "acceptance cleanup must trigger BEFORE hideAllWindowsToBackground");
      await new Promise((r) => setTimeout(r, 50));

      // Reopen after Cmd+Q hide succeeds (reuses single menu controller)!
      simulatedOpenBehavior = "ok";
      accMenuItem.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(telemetry.menuCtrlCreated, 1, "must reuse single menu controller instance");
      assert.equal(activeSimulatedSession, true, "must be reopenable after Cmd+Q hide");

      // 3. Real quit via Tray Quit with DUPLICATE before-quit while cleanup is pending:
      //    BOTH events must be prevented, computerUse.destroy() MUST NOT run prematurely, and after cleanup settles quit proceeds ONCE!
      const trayTpl = telemetry.trayTemplates[telemetry.trayTemplates.length - 1] || [];
      const quitItem = trayTpl.find((x) => x && x.label === "Quit");
      quitItem.click();
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(telemetry.eventsOrder.includes("computerUse.destroy"), false, "computerUse.destroy must NOT run while cleanup is pending");
      const dupQuitEv = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit("before-quit", dupQuitEv);
      assert.equal(dupQuitEv.defaultPrevented, true, "duplicate before-quit during pending cleanup MUST preventDefault");
      assert.equal(telemetry.eventsOrder.includes("computerUse.destroy"), false, "duplicate before-quit MUST NOT prematurely destroy computerUse");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(telemetry.disposeCalls, 1, "real quit must run one-shot dispose even under duplicate before-quit");
      assert.equal(telemetry.quitCalls, 2, "real quit must re-enter app.quit exactly once after bounded cleanup");
      const dispDoneIdx = telemetry.eventsOrder.indexOf("acceptance.dispose:done");
      const cuDestroyIdx = telemetry.eventsOrder.indexOf("computerUse.destroy");
      assert.ok(dispDoneIdx >= 0 && cuDestroyIdx > dispDoneIdx, "dispose must finish BEFORE computerUse.destroy()");
    } else if (mode === "eligible_dev_quit_timeout_and_reject") {
      // Test hanging dispose bounded <= 1s (main.js uses 1000ms) + duplicate before-quit during timeout wait -> finishes cleanly and destroys computerUse!
      assert.ok(accMenuItem);
      simulatedOpenBehavior = "ok";
      accMenuItem.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(activeSimulatedSession, true);

      simulatedDisposeBehavior = "hang";
      const t0 = Date.now();
      const trayTpl = telemetry.trayTemplates[telemetry.trayTemplates.length - 1] || [];
      const quitItem = trayTpl.find((x) => x && x.label === "Quit");
      quitItem.click();
      await new Promise((r) => setTimeout(r, 20));
      const dupQuitEv = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit("before-quit", dupQuitEv);
      assert.equal(dupQuitEv.defaultPrevented, true, "duplicate before-quit during timeout wait must preventDefault");
      assert.equal(telemetry.eventsOrder.includes("computerUse.destroy"), false, "computerUse.destroy must wait until timeout settles");
      await new Promise((r) => setTimeout(r, 1150));
      const elapsed = Date.now() - t0;
      assert.equal(telemetry.disposeCalls, 1);
      assert.equal(telemetry.quitCalls, 2, "must exit once after <=1s timeout without recursion");
      assert.ok(telemetry.eventsOrder.includes("computerUse.destroy"), "computerUse.destroy must run after bounded timeout");
      assert.ok(elapsed >= 900, "bounded wait ran");
      assert.equal(telemetry.unhandledRejections.length, 0, "unhandledRejections=" + JSON.stringify(telemetry.unhandledRejections));
    }

    assert.equal(telemetry.unhandledRejections.length, 0, "must have ZERO unhandled rejections: " + JSON.stringify(telemetry.unhandledRejections));
    process.stdout.write(JSON.stringify({ ok: true, mode }) + "\\n");
  } catch (err) {
    process.stderr.write((err && err.stack) ? err.stack : String(err));
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
})();
`;

  const runMainMode = (mode) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", mainWiringDriver], {
        env: {
          ...process.env,
          TEST_DESKTOP_ROOT: desktopRoot,
          TEST_MAIN_MODE: mode,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  for (const mode of [
    "packaged",
    "non_darwin",
    "missing_dev_flag",
    "tray_startup",
    "plain_electron",
    "missing_test_file",
    "eligible_dev_unused_quit",
    "eligible_dev_manual_hide_reopen_and_quit",
    "eligible_dev_quit_timeout_and_reject",
  ]) {
    const res = await runMainMode(mode);
    assert.equal(res.code, 0, `Real main.js wiring mode '${mode}' failed (code=${res.code}):\n${res.stderr}`);
    const lastLine = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "";
    assert.ok(lastLine, `Mode '${mode}' produced empty stdout (stderr=${res.stderr})`);
    const parsed = JSON.parse(lastLine);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, mode);
  }

  // Also test rejecting dispose directly on createMacosYarnDevMainProcessHost -> zero unhandled rejections & fast settle!
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const origTypeDesc = Object.getOwnPropertyDescriptor(process, "type");
    const origExecDesc = Object.getOwnPropertyDescriptor(process, "execPath");
    const fakeExec = path.join(desktopRoot, "node_modules/.flops-dev-apps/run-Reject01/FlopsDesktop.app/Contents/MacOS/Electron");
    Object.defineProperty(process, "type", { value: "browser", configurable: true, writable: true });
    Object.defineProperty(process, "execPath", { value: fakeExec, configurable: true, writable: true });
    try {
      const host = createMacosYarnDevMainProcessHost({
        app: { isPackaged: false },
        BrowserWindow: class DummyBW {},
        screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
        getComputerUse: () => ({
          getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
          getStateSnapshot: () => ({ enabled: false, control_state: "disabled", control_epoch: 1, last_activity: null }),
          experimentalSetCheckboxState: async () => ({ ok: true }),
          cancelActiveInput: async () => ({ ok: true }),
          readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
          getHudObservationInternal: () => ({ observed: true, actual_shown_seq: 0, label_delivered_seq: 0 }),
        }),
        argv: [fakeExec, desktopRoot, "--flops-development-instance"],
        createMenuController: () => ({
          openFromManualMenuClick: async () => ({ ok: true }),
          closeSessionForHide: async () => ({ ok: true }),
          hasPendingCleanupOrSession: () => true,
          dispose: async () => { throw new Error("boom"); },
        }),
      });
      await host.handleManualMenuClick();
      assert.equal(host.needsQuitCleanup(), true);
      const quitRes = await host.runBoundedQuitCleanup(200);
      assert.equal(quitRes.ok, false);
      assert.equal(quitRes.timed_out, false);
      assert.equal(quitRes.errorCode, "quit_cleanup_error");
      assert.equal(unhandled, 0);

      // Verify macOS dialog.showMessageBox NEVER runs parentless app-modal (which freezes Electron event loop + HTTP bridge)
      const dialogCalls = [];
      let releaseSheet = null;
      const fakeMainWin = {
        _destroyed: false,
        _visible: true,
        _minimized: false,
        isDestroyed() { return this._destroyed; },
        isVisible() { return this._visible; },
        isMinimized() { return this._minimized; },
      };
      const fakeDialog = {
        showMessageBox: (...callArgs) => {
          dialogCalls.push(callArgs);
          return new Promise((resolve) => {
            releaseSheet = () => resolve({ response: 0 });
          });
        },
      };
      const makeSheetHost = (winGetter) => createMacosYarnDevMainProcessHost({
        app: { isPackaged: false },
        BrowserWindow: class DummyBW {},
        screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
        dialog: fakeDialog,
        getMainWindow: winGetter,
        getComputerUse: () => ({
          getBridgeInfo: () => ({ url: "http://127.0.0.1:0" }),
          getStateSnapshot: () => ({ enabled: false, control_state: "disabled", control_epoch: 1, last_activity: null }),
          experimentalSetCheckboxState: async () => ({ ok: true }),
          cancelActiveInput: async () => ({ ok: true }),
          readLiveForegroundWindowInternal: async () => ({ pid: process.pid }),
          getHudObservationInternal: () => ({ observed: true, actual_shown_seq: 0, label_delivered_seq: 0 }),
        }),
        argv: [fakeExec, desktopRoot, "--flops-development-instance"],
        platform: "darwin",
        createMenuController: () => ({
          openFromManualMenuClick: async () => ({ ok: false, errorCode: "codesign_bundle_verify_failed" }),
          closeSessionForHide: async () => ({ ok: true }),
          hasPendingCleanupOrSession: () => false,
          dispose: async () => ({ ok: true }),
        }),
      });

      // (a) Visible non-minimized mainWindow -> passes (parentWin, opts) as non-blocking sheet + dedupes while pending!
      const hostVisible = makeSheetHost(() => fakeMainWin);
      await hostVisible.handleManualMenuClick();
      assert.equal(dialogCalls.length, 1);
      assert.equal(dialogCalls[0].length, 2, "darwin failure feedback MUST pass parent BrowserWindow (sheet), never parentless app-modal");
      assert.strictEqual(dialogCalls[0][0], fakeMainWin);
      assert.ok(dialogCalls[0][1].message.includes("签名核验"));
      // Rapid second click while sheet is still pending MUST NOT stack a second sheet
      await hostVisible.handleManualMenuClick();
      assert.equal(dialogCalls.length, 1, "pending failure sheet must dedupe concurrent failure dialogs");
      releaseSheet();
      await new Promise((r) => setImmediate(r));

      // (b) Hidden / minimized / destroyed / absent mainWindow on darwin -> ZERO dialog.showMessageBox calls (never falls back to blocking NSAlert runModal!)
      fakeMainWin._visible = false;
      await hostVisible.handleManualMenuClick();
      assert.equal(dialogCalls.length, 1, "hidden mainWindow must NOT fall back to parentless blocking dialog.showMessageBox");

      fakeMainWin._visible = true;
      fakeMainWin._minimized = true;
      await hostVisible.handleManualMenuClick();
      assert.equal(dialogCalls.length, 1, "minimized mainWindow must NOT fall back to parentless blocking dialog.showMessageBox");

      const hostNoMain = makeSheetHost(() => null);
      await hostNoMain.handleManualMenuClick();
      assert.equal(dialogCalls.length, 1, "absent mainWindow on darwin must NOT invoke parentless blocking dialog.showMessageBox");
    } finally {
      if (origTypeDesc) Object.defineProperty(process, "type", origTypeDesc);
      else delete process.type;
      if (origExecDesc) Object.defineProperty(process, "execPath", origExecDesc);
      else delete process.execPath;
    }
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }
});
