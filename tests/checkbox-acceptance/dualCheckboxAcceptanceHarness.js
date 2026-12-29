"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { describeActionForHud } = require("../../main/computerUseProtocol");
const {
  isUntrustedTmpPath,
  isRawElectronExecutable,
  evaluateNativePointerObservation,
} = require("./harnessCore");
const {
  validateLiveMacosYarnDevAttestation,
} = require("./macosYarnDevIdentity");
const {
  PROTOCOL_VERSION,
  ENV_KEYS,
  DUAL_FIXED_SCENARIO_ID,
  DUAL_AX_PRESS_PATH,
  DUAL_TARGET_SLOT_ENV_KEY,
  DUAL_TARGET_SLOTS,
  ALLOWED_MONOTONIC_CLOCK_SOURCES,
  DUAL_FIXED_WINDOW_RECTS,
  DUAL_TARGET_SPECS,
  encodeParentFrame,
  createBoundedNdjsonParser,
  parseMonotonicNs,
  rectsOverlap,
  validateDualReadyFrame,
  validateDualStateFrame,
  validateDualByeFrame,
  evaluateTargetActionOverlap,
} = require("./dualTargetProtocol");

// ============================================================================
// Dual-Target Concurrent Direct-UI Acceptance Orchestrator (Test-Side Only)
// - Default NOT live-runnable (`allowLiveRun: false` by default).
// - Uses ONLY the official internal controller's independent binding/scoped
//   Direct-UI APIs (`bindTrustedDirectUiSession`, `executeScopedDirectUiCheckbox`,
//   `cancelScopedDirectUiSession`, `unbindTrustedDirectUiSession`) — NEVER falls
//   back to exclusive `experimentalSetCheckboxState` or OS mouse/keyboard.
// - Two fixed non-overlapping self-built native target windows (A & B) + 3rd
//   control window with non-sensitive probe textbox.
// - Two strictly separated rounds:
//   1) Quiet Round (`runQuietOverlapRound`): independent 6-gate verdict for A
//      AND independent 6-gate verdict for B + strict positive target-side action
//      interval overlap on the same monotonic clock (NO sleep, NO retry, NEVER
//      substitutes JS Promise overlap or worker concurrency!).
//   2) Takeover Round (`runTakeoverRound`): independent verdict requiring real
//      human input on A's NON-CONTROL area strictly BEFORE A's dispatch in this
//      round, A undispatched with 0 actions, B single-action verified without
//      activation; NEVER counts post-dispatch cancellation as takeover success!
// - Missing evidence source always stays "unverified" (never false pass).
// - Deterministic cleanup on stop, exception, disconnect, and late arrival.
// ============================================================================

const ALLOWED_CLOCK_SOURCE_SET = new Set(ALLOWED_MONOTONIC_CLOCK_SOURCES);

function isNonNegativeStrictInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isValidSelectionRange(start, end) {
  return isNonNegativeStrictInt(start) && isNonNegativeStrictInt(end) && end >= start;
}

function isOfficialMultiSessionController(ctrl) {
  return Boolean(
    ctrl &&
    typeof ctrl === "object" &&
    typeof ctrl.getStateSnapshot === "function" &&
    typeof ctrl.bindTrustedDirectUiSession === "function" &&
    typeof ctrl.unbindTrustedDirectUiSession === "function" &&
    typeof ctrl.executeScopedDirectUiCheckbox === "function" &&
    typeof ctrl.cancelScopedDirectUiSession === "function" &&
    typeof ctrl.readLiveForegroundWindowInternal === "function" &&
    typeof ctrl.getHudObservationInternal === "function",
  );
}

function assertDualAcceptanceRuntimeAllowed({
  mode = "live",
  allowLiveRun = false,
  platform = process.platform,
  isPackaged = false,
  executablePath = "",
  targetExecutablePath = "",
  hostController = null,
  hostAttestation = null,
  controlProcessPid = process.pid,
} = {}) {
  if (platform !== "darwin" && platform !== "win32") {
    return { ok: false, errorCode: "unsupported_platform", error: `Unsupported platform '${String(platform)}'.` };
  }
  if (!isOfficialMultiSessionController(hostController)) {
    return {
      ok: false,
      errorCode: "official_multisession_controller_required",
      error: "Dual-target acceptance requires an injected official ComputerUseController with independent scoped Direct-UI binding APIs.",
    };
  }
  if (mode === "headless_test") {
    return { ok: true, mode: "headless_test" };
  }
  // Default NOT live-runnable!
  if (allowLiveRun !== true) {
    return {
      ok: false,
      errorCode: "dual_acceptance_live_disabled_by_default",
      error: "Dual-target acceptance is disabled for live execution by default until explicitly authorized.",
    };
  }
  if (isPackaged !== false) {
    return { ok: false, errorCode: "packaged_build_forbidden", error: "Dual-target acceptance is forbidden in packaged builds." };
  }
  if (!targetExecutablePath || !path.isAbsolute(targetExecutablePath) || isUntrustedTmpPath(targetExecutablePath)) {
    return { ok: false, errorCode: "untrusted_target_binary", error: "Fixed non-/tmp self-built target executable path is required." };
  }
  if (platform === "darwin") {
    // Reuse the real unforgeable daily yarn dev host identity contract (NEVER accept raw Electron, plain objects, or offline mocks!).
    // Note: unpackaged Electron 45 yarn dev bundles legitimately live at
    // `<FlopsDesktop>/node_modules/.flops-dev-apps/run-<id>/FlopsDesktop.app/Contents/MacOS/Electron`
    // and have ALREADY passed strict path/symlink/Info.plist/codesign checks in validateLiveMacosYarnDevAttestation;
    // do NOT apply blunt `isRawElectronExecutable` suffix rejection to that attested path — only verify exact match!
    const att = validateLiveMacosYarnDevAttestation(hostAttestation, { expectedPid: controlProcessPid });
    if (!att.ok) {
      return att;
    }
    if (executablePath) {
      const resolvedCallerExec = path.resolve(String(executablePath));
      if (resolvedCallerExec !== att.identity.executablePath) {
        return {
          ok: false,
          errorCode: isRawElectronExecutable(executablePath) ? "raw_electron_forbidden" : "untrusted_yarn_dev_identity",
          error: "Caller executablePath does not match attested macOS yarn dev bundle executable.",
        };
      }
    }
    return { ok: true, mode: "live", identity: att.identity };
  }
  return {
    ok: false,
    errorCode: "win32_live_dual_acceptance_unimplemented",
    error: "Windows live dual-target acceptance host/target wiring is not yet enabled.",
  };
}

function createDualCheckboxAcceptanceHarness(opts = {}) {
  const {
    mode = "live",
    allowLiveRun = false,
    platform = process.platform,
    isPackaged = false,
    executablePath = "",
    targetExecutablePath = "",
    hostController = null,
    hostAttestation = null,
    controlProcessPid = process.pid,
    spawnImpl = null,
    focusProbe = null,
    cursorSampler = null,
    hudObserver = null,
    onCountdownTick = null,
    settleCountdownMs = 0,
    maxCooldownWaitMs = 3500,
    countdownPollIntervalMs = 20,
    postDispatchBlurSettleMs = 20,
    cursorPollIntervalMs = 10,
    maxAllowedCursorDeltaPx = 2,
    maxCursorSampleGapMs = 150,
    targetReadyTimeoutMs = 1500,
    targetReadTimeoutMs = 1000,
    maxTargetLifetimeMs = 60000,
    shutdownGraceMs = 300,
    now = () => Date.now(),
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = opts;

  const gate = assertDualAcceptanceRuntimeAllowed({
    mode,
    allowLiveRun,
    platform,
    isPackaged,
    executablePath,
    targetExecutablePath,
    hostController,
    hostAttestation,
    controlProcessPid,
  });
  if (!gate.ok) {
    const err = new Error(gate.error);
    err.errorCode = gate.errorCode;
    throw err;
  }

  // Verify fixed staggered geometries are strictly non-overlapping (A, B, and 3rd control window)
  if (
    rectsOverlap(DUAL_FIXED_WINDOW_RECTS.A, DUAL_FIXED_WINDOW_RECTS.B) ||
    rectsOverlap(DUAL_FIXED_WINDOW_RECTS.A, DUAL_FIXED_WINDOW_RECTS.CONTROL) ||
    rectsOverlap(DUAL_FIXED_WINDOW_RECTS.B, DUAL_FIXED_WINDOW_RECTS.CONTROL)
  ) {
    const err = new Error("Dual-target fixed window rects must not overlap.");
    err.errorCode = "invalid_fixed_layout";
    throw err;
  }

  const platformSpecs = DUAL_TARGET_SPECS[platform];
  const controller = hostController;
  const runNonce = crypto.randomBytes(6).toString("hex");
  const internalSessionOwners = Object.freeze({
    A: Object.freeze({ account_id: `dual_accept_${runNonce}`, conversation_id: `slot_A_${runNonce}` }),
    B: Object.freeze({ account_id: `dual_accept_${runNonce}`, conversation_id: `slot_B_${runNonce}` }),
  });

  let disposed = false;
  let launchGen = 0;
  let activeRun = null;
  const targets = { A: null, B: null }; // slot -> targetRecord
  const bindings = { A: null, B: null }; // slot -> { binding_id, session_frame_generation, target_key }

  function isTargetLive(t) {
    return Boolean(t && t.ready === true && t.exited === false && !t.protocolFailed && !t.stopping);
  }

  function sendShutdownFrameBestEffort(t, reason) {
    if (!t || !t.child || !t.child.stdin || t.child.stdin.destroyed) return;
    try {
      const line = encodeParentFrame({
        type: "target:shutdown",
        sessionId: t.sessionId,
        nonce: t.nonce,
        reason: String(reason || "shutdown").slice(0, 128),
      });
      t.child.stdin.write(line);
      t.child.stdin.end?.();
    } catch (_e) {
      /* ignore */
    }
  }

  async function stopSingleTarget(slot, reason = "stop") {
    const t = targets[slot];
    targets[slot] = null;
    if (!t) return { ok: true, slot, alreadyStopped: true };
    t.stopping = true;
    for (const [, p] of t.pendingReads.entries()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, errorCode: "controlled_target_stopped", error: "Dual target stopped." });
    }
    t.pendingReads.clear();

    if (t.exited) {
      return { ok: true, slot, exitedCleanly: true };
    }
    sendShutdownFrameBestEffort(t, reason);
    const exitWait = new Promise((resolve) => {
      if (t.exited) return resolve(true);
      const timer = setTimeout(() => resolve(false), shutdownGraceMs);
      timer.unref?.();
      t.exitWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    const exitedInGrace = await exitWait;
    if (!exitedInGrace && !t.exited && typeof t.child?.kill === "function") {
      try {
        t.child.kill("SIGTERM");
      } catch (_e) {
        /* ignore */
      }
    }
    const confirmedExited = Boolean(exitedInGrace || t.exited);
    return {
      ok: confirmedExited,
      slot,
      exitedInGrace,
      exited: confirmedExited,
      ...(confirmedExited ? {} : { errorCode: "graceful_shutdown_timeout", error: `Dual target ${slot} exit not confirmed within grace period.` }),
    };
  }

  async function unbindSlotSession(slot, reason = "cleanup") {
    const b = bindings[slot];
    bindings[slot] = null;
    if (!b || !b.binding_id) return;
    try {
      await controller.cancelScopedDirectUiSession({
        sessionOwner: internalSessionOwners[slot],
        bindingId: b.binding_id,
        reason,
      });
    } catch (_e) {
      /* ignore */
    }
    try {
      await controller.unbindTrustedDirectUiSession({
        sessionOwner: internalSessionOwners[slot],
        bindingId: b.binding_id,
        reason,
      });
    } catch (_e) {
      /* ignore */
    }
  }

  async function stopAllTargetsAndBindings(reason = "stop") {
    launchGen += 1;
    if (activeRun && !activeRun.cancelled) {
      activeRun.cancelled = true;
      activeRun.cancelCode = reason === "dispose" ? "cancelled_by_close" : "cancelled_by_stop";
      activeRun.cancelReason = `Dual acceptance run stopped (${reason}).`;
    }
    await Promise.all([
      unbindSlotSession("A", reason),
      unbindSlotSession("B", reason),
    ]);
    const [resA, resB] = await Promise.all([
      stopSingleTarget("A", reason),
      stopSingleTarget("B", reason),
    ]);
    const confirmed = Boolean(resA.ok && resB.ok);
    return {
      ok: confirmed,
      target_closed_confirmed: confirmed,
      ...(!confirmed ? { errorCode: resA.errorCode || resB.errorCode || "graceful_shutdown_timeout" } : {}),
      A: resA,
      B: resB,
    };
  }

  function spawnAndHandshakeSingleTarget(slot, myLaunchGen) {
    const spec = platformSpecs[slot];
    if (typeof spawnImpl !== "function") {
      return Promise.resolve({
        ok: false,
        errorCode: "target_spawner_unavailable",
        error: `No spawner configured for dual target slot ${slot}.`,
      });
    }
    const sessionId = crypto.randomBytes(16).toString("hex");
    const nonce = crypto.randomBytes(16).toString("hex");
    const handshakeToken = crypto.randomBytes(16).toString("hex");
    const isolatedDir = path.join(os.tmpdir(), `flops-dual-accept-${slot}-${sessionId.slice(0, 8)}`);

    const childEnv = {
      [ENV_KEYS.ACCEPTANCE_FLAG]: "1",
      [ENV_KEYS.PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
      [DUAL_TARGET_SLOT_ENV_KEY]: slot,
      [ENV_KEYS.SESSION_ID]: sessionId,
      [ENV_KEYS.NONCE]: nonce,
      [ENV_KEYS.HANDSHAKE_TOKEN]: handshakeToken,
      [ENV_KEYS.SCENARIO_ID]: DUAL_FIXED_SCENARIO_ID,
      [ENV_KEYS.MAX_LIFETIME_MS]: String(Math.max(5000, Math.min(120000, Math.round(maxTargetLifetimeMs)))),
      [ENV_KEYS.USER_DATA_DIR]: isolatedDir,
      [ENV_KEYS.DISABLE_RESUME]: "1",
    };

    let child;
    try {
      child = spawnImpl(targetExecutablePath || `<dual-target-${slot}>`, [], {
        env: childEnv,
        stdio: ["pipe", "pipe", "ignore"],
        slot,
      });
    } catch (err) {
      return Promise.resolve({
        ok: false,
        errorCode: "target_spawn_failed",
        error: `Failed to spawn dual target ${slot}.`,
      });
    }

    const pid = Number(child?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      try {
        child?.kill?.("SIGTERM");
      } catch (_e) {
        /* ignore */
      }
      return Promise.resolve({
        ok: false,
        errorCode: "target_invalid_pid",
        error: `Dual target ${slot} did not provide a valid PID.`,
      });
    }

    const t = {
      slot,
      spec,
      child,
      pid,
      sessionId,
      nonce,
      handshakeToken,
      ready: false,
      exited: false,
      stopping: false,
      protocolFailed: false,
      clockSource: null,
      windowNumber: 0,
      windowNativeHandle: 0,
      windowId: 0,
      pendingReads: new Map(),
      exitWaiters: [],
      byeReceived: false,
    };

    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        resolve(res);
      };

      const failAndCleanupChild = (code, msg) => {
        t.protocolFailed = true;
        sendShutdownFrameBestEffort(t, code);
        if (typeof child.kill === "function" && !t.exited) {
          try {
            child.kill("SIGTERM");
          } catch (_e) {
            /* ignore */
          }
        }
        finish({ ok: false, errorCode: code, error: msg });
      };

      const parser = createBoundedNdjsonParser({
        onProtocolError: (err) => {
          for (const [, p] of t.pendingReads.entries()) {
            clearTimeout(p.timer);
            p.resolve({ ok: false, errorCode: err.code || "protocol_error", error: "Target protocol error." });
          }
          t.pendingReads.clear();
          if (!settled) {
            failAndCleanupChild(err.code || "protocol_error", "Dual target protocol error during handshake.");
          } else {
            t.protocolFailed = true;
            void stopSingleTarget(slot, "protocol_error");
          }
        },
        onMessage: (msg) => {
          if (msg.type === "target:ready") {
            if (disposed || launchGen !== myLaunchGen || t.stopping) {
              // Late target:ready after dispose/stop -> immediately shut down and discard!
              sendShutdownFrameBestEffort(t, "late_ready_after_stop");
              if (typeof child.kill === "function" && !t.exited) {
                try {
                  child.kill("SIGTERM");
                } catch (_e) {
                  /* ignore */
                }
              }
              finish({ ok: false, errorCode: "cancelled_by_close", error: "Late ready arrived after stop/dispose." });
              return;
            }
            if (t.ready) {
              failAndCleanupChild("duplicate_ready_frame", "Duplicate target:ready received.");
              return;
            }
            const v = validateDualReadyFrame(msg, {
              slot,
              sessionId,
              nonce,
              handshakeToken,
              pid,
              platform,
              windowTitle: spec.windowTitle,
              windowIdentifier: spec.windowIdentifier,
              elementIdentifier: spec.elementIdentifier,
              elementTitle: spec.elementTitle,
              windowRect: spec.windowRect,
              clockSource: spec.clockSource,
            });
            if (!v.ok) {
              failAndCleanupChild(v.reason || "invalid_ready_frame", `Dual target ${slot} ready validation failed (${v.reason}).`);
              return;
            }
            t.ready = true;
            t.clockSource = v.clockSource;
            t.windowNumber = v.windowNumber;
            t.windowNativeHandle = v.windowNativeHandle;
            t.windowId = v.windowId;
            finish({ ok: true, target: t });
            return;
          }
          if (msg.type === "target:state") {
            const v = validateDualStateFrame(msg, {
              slot,
              sessionId,
              nonce,
              pid,
              clockSource: t.clockSource,
            });
            if (!v.ok) {
              t.protocolFailed = true;
              for (const [, p] of t.pendingReads.entries()) {
                clearTimeout(p.timer);
                p.resolve({ ok: false, errorCode: v.reason || "invalid_state_frame", error: "Invalid state frame." });
              }
              t.pendingReads.clear();
              return;
            }
            const entry = t.pendingReads.get(v.reqId);
            if (entry) {
              t.pendingReads.delete(v.reqId);
              clearTimeout(entry.timer);
              entry.resolve(v);
            }
            return;
          }
          if (msg.type === "target:bye") {
            const v = validateDualByeFrame(msg, { slot, sessionId, nonce, pid });
            if (v.ok) t.byeReceived = true;
          }
        },
      });

      const readyTimer = setTimeout(() => {
        failAndCleanupChild("target_ready_timeout", `Dual target ${slot} timed out waiting for target:ready.`);
      }, targetReadyTimeoutMs);
      readyTimer.unref?.();

      child.stdout?.on?.("data", (chunk) => parser.push(chunk));
      child.stdout?.on?.("end", () => parser.end());
      child.on?.("exit", () => {
        t.exited = true;
        for (const [, p] of t.pendingReads.entries()) {
          clearTimeout(p.timer);
          p.resolve({ ok: false, errorCode: "controlled_target_exited", error: `Dual target ${slot} exited.` });
        }
        t.pendingReads.clear();
        while (t.exitWaiters.length > 0) {
          const fn = t.exitWaiters.shift();
          try {
            fn();
          } catch (_e) {
            /* ignore */
          }
        }
        if (!settled) {
          finish({ ok: false, errorCode: "target_exited_before_ready", error: `Dual target ${slot} exited before ready.` });
        } else if (!t.stopping && activeRun && !activeRun.cancelled) {
          activeRun.cancelled = true;
          activeRun.cancelCode = "cancelled_by_target_disconnect";
          activeRun.cancelReason = `Dual target ${slot} disconnected mid-run.`;
        }
      });
      child.on?.("error", () => {
        t.exited = true;
        if (!settled) {
          finish({ ok: false, errorCode: "target_spawn_error", error: `Dual target ${slot} process error.` });
        }
      });
    });
  }

  function readTargetState(slot) {
    const t = targets[slot];
    if (!isTargetLive(t)) {
      return Promise.resolve({ ok: false, errorCode: "controlled_target_unavailable", error: `Dual target ${slot} not live.` });
    }
    const reqId = `r_${slot}_${crypto.randomBytes(6).toString("hex")}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        t.pendingReads.delete(reqId);
        resolve({ ok: false, errorCode: "target_read_timeout", error: `Dual target ${slot} read timed out.` });
      }, targetReadTimeoutMs);
      timer.unref?.();
      t.pendingReads.set(reqId, { resolve, timer });
      try {
        const line = encodeParentFrame({
          type: "target:read-state",
          sessionId: t.sessionId,
          nonce: t.nonce,
          reqId,
        });
        t.child.stdin.write(line);
      } catch (_e) {
        clearTimeout(timer);
        t.pendingReads.delete(reqId);
        resolve({ ok: false, errorCode: "target_stdin_write_failed", error: `Failed to write read-state to target ${slot}.` });
      }
    });
  }

  function buildPinnedTargetForSlot(t) {
    return {
      pid: t.pid,
      window_title: t.spec.windowTitle,
      window_identifier: t.spec.windowIdentifier,
      ...(platform === "win32"
        ? { window_native_handle: t.windowNativeHandle }
        : { window_number: t.windowNumber }),
      allowed_element_identifiers: [t.spec.elementIdentifier],
      allowed_element_titles: [t.spec.elementTitle],
    };
  }

  async function launchDualTargetsAndBind() {
    if (disposed) {
      return { ok: false, errorCode: "harness_disposed", error: "Dual acceptance harness is disposed." };
    }
    const snap = controller.getStateSnapshot();
    if (!snap || snap.enabled !== true) {
      return { ok: false, errorCode: "computer_use_not_enabled", error: "Official Computer Use switch is OFF; never auto-enabled." };
    }

    await stopAllTargetsAndBindings("relaunch");
    const myLaunchGen = ++launchGen;

    const [resA, resB] = await Promise.all([
      spawnAndHandshakeSingleTarget("A", myLaunchGen),
      spawnAndHandshakeSingleTarget("B", myLaunchGen),
    ]);

    if (disposed || launchGen !== myLaunchGen || !resA.ok || !resB.ok) {
      if (resA.ok) targets.A = resA.target;
      if (resB.ok) targets.B = resB.target;
      await stopAllTargetsAndBindings("launch_failed");
      return {
        ok: false,
        errorCode: !resA.ok ? resA.errorCode : (!resB.ok ? resB.errorCode : "cancelled_by_close"),
        error: "Failed to launch and handshake both dual targets cleanly; all targets cleaned up.",
      };
    }

    targets.A = resA.target;
    targets.B = resB.target;

    // Enforce distinct PIDs & distinct real positive handles (and distinct from 3rd control window PID!)
    if (
      targets.A.pid === targets.B.pid ||
      targets.A.pid === controlProcessPid ||
      targets.B.pid === controlProcessPid
    ) {
      await stopAllTargetsAndBindings("invalid_distinct_pids");
      return {
        ok: false,
        errorCode: "target_pids_not_distinct",
        error: "Dual targets A, B, and 3rd control window MUST have strictly distinct process PIDs.",
      };
    }
    if (targets.A.windowId <= 0 || targets.B.windowId <= 0 || targets.A.windowId === targets.B.windowId) {
      await stopAllTargetsAndBindings("invalid_distinct_handles");
      return {
        ok: false,
        errorCode: "target_window_handles_not_distinct",
        error: "Dual targets A and B MUST expose strictly distinct positive OS window handles.",
      };
    }

    // Independent official controller bindings (separate sessionOwner, separate binding_id, separate frame generation!)
    const bindA = controller.bindTrustedDirectUiSession({
      sessionOwner: internalSessionOwners.A,
      target: buildPinnedTargetForSlot(targets.A),
    });
    if (!bindA || bindA.ok !== true) {
      await stopAllTargetsAndBindings("bind_a_failed");
      return {
        ok: false,
        errorCode: bindA?.errorCode || "bind_target_a_failed",
        error: "Failed to bind independent Direct-UI session for Target A.",
      };
    }
    bindings.A = bindA;

    const bindB = controller.bindTrustedDirectUiSession({
      sessionOwner: internalSessionOwners.B,
      target: buildPinnedTargetForSlot(targets.B),
    });
    if (!bindB || bindB.ok !== true) {
      await stopAllTargetsAndBindings("bind_b_failed");
      return {
        ok: false,
        errorCode: bindB?.errorCode || "bind_target_b_failed",
        error: "Failed to bind independent Direct-UI session for Target B; Session A rolled back.",
      };
    }
    bindings.B = bindB;

    if (
      bindA.binding_id === bindB.binding_id ||
      bindA.session_frame_generation === bindB.session_frame_generation
    ) {
      await stopAllTargetsAndBindings("non_independent_bindings");
      return {
        ok: false,
        errorCode: "non_independent_session_bindings",
        error: "Target A and B bindings must have distinct binding_id and session_frame_generation.",
      };
    }

    return {
      ok: true,
      scenario_id: DUAL_FIXED_SCENARIO_ID,
      targets: {
        A: { pid: targets.A.pid, window_id: targets.A.windowId, clock_source: targets.A.clockSource, rect: DUAL_FIXED_WINDOW_RECTS.A },
        B: { pid: targets.B.pid, window_id: targets.B.windowId, clock_source: targets.B.clockSource, rect: DUAL_FIXED_WINDOW_RECTS.B },
      },
      control_window_rect: DUAL_FIXED_WINDOW_RECTS.CONTROL,
    };
  }

  async function sampleLiveForegroundStrict() {
    try {
      const fg = await controller.readLiveForegroundWindowInternal();
      const pid = Number(fg?.pid);
      if (fg && Number.isInteger(pid) && pid > 0) {
        return { pid, window_id: Number.isSafeInteger(Number(fg.window_id)) ? Number(fg.window_id) : 0 };
      }
    } catch (_e) {
      /* fail closed */
    }
    return null;
  }

  function sampleCursorPoint(phase) {
    try {
      const pt = cursorSampler();
      const x = Number(pt?.x);
      const y = Number(pt?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { ok: false, phase, reason: "cursor_sample_non_finite" };
      }
      return { ok: true, point: { x, y, at: now(), phase } };
    } catch (_e) {
      return { ok: false, phase, reason: "cursor_sample_exception" };
    }
  }

  function evaluateTargetNonActivation(postRead) {
    if (!postRead || !postRead.ok) {
      return { status: "unverified", reason: postRead?.errorCode || "target_post_read_failed" };
    }
    if (
      typeof postRead.selfBecameFrontmost !== "boolean" ||
      typeof postRead.selfBecameActive !== "boolean" ||
      typeof postRead.anyWindowBecameKeyOrMain !== "boolean"
    ) {
      return { status: "unverified", reason: "missing_target_activation_telemetry" };
    }
    const clean =
      postRead.selfBecameFrontmost === false &&
      postRead.selfBecameActive === false &&
      postRead.anyWindowBecameKeyOrMain === false;
    return {
      status: clean ? "passed" : "failed",
      self_became_frontmost: postRead.selfBecameFrontmost,
      self_became_active: postRead.selfBecameActive,
      any_window_became_key_or_main: postRead.anyWindowBecameKeyOrMain,
    };
  }

  function evaluateCursorAndNativePointerCheck({ cursorPhases, cursorSamples, cursorSampleErrors, nativeObs }) {
    const nativeEval = evaluateNativePointerObservation(nativeObs);
    let pollStatus = "passed";
    let pollReason = null;
    let maxDeltaPx = 0;
    let maxGapMs = 0;

    if (typeof cursorSampler !== "function") {
      pollStatus = "unverified";
      pollReason = "cursor_sampler_unavailable";
    } else if (cursorSampleErrors.length > 0) {
      pollStatus = "unverified";
      pollReason = cursorSampleErrors[0].reason || "cursor_sample_error";
    } else if (cursorPhases.pre.length < 1 || cursorPhases.in_dispatch.length < 1 || cursorPhases.post.length < 1) {
      pollStatus = "unverified";
      pollReason = cursorPhases.in_dispatch.length < 1 ? "missing_in_dispatch_cursor_samples" : "missing_phased_cursor_samples";
    } else {
      const origin = cursorPhases.pre[0];
      for (let i = 0; i < cursorSamples.length; i += 1) {
        const s = cursorSamples[i];
        const d = Math.hypot(s.x - origin.x, s.y - origin.y);
        if (d > maxDeltaPx) maxDeltaPx = d;
        if (i > 0) {
          const gap = s.at - cursorSamples[i - 1].at;
          if (gap > maxGapMs) maxGapMs = gap;
        }
      }
      if (maxGapMs > maxCursorSampleGapMs) {
        pollStatus = "unverified";
        pollReason = "cursor_sample_gap_exceeded";
      } else if (maxDeltaPx > maxAllowedCursorDeltaPx) {
        pollStatus = "failed";
        pollReason = "cursor_displacement_exceeded";
      }
    }

    // Strict combination (never masks failure; requires BOTH phased polling AND 8-key native observation!)
    let combinedStatus;
    let combinedReason = null;
    if (pollStatus === "failed" || nativeEval.status === "failed") {
      combinedStatus = "failed";
      combinedReason = pollStatus === "failed" ? pollReason : nativeEval.reason;
    } else if (pollStatus === "passed" && nativeEval.status === "passed") {
      combinedStatus = "passed";
    } else {
      combinedStatus = "unverified";
      combinedReason = pollStatus !== "passed" ? pollReason : nativeEval.reason;
    }

    return {
      status: combinedStatus,
      verdict: combinedStatus === "passed" ? "no_motion_observed" : combinedStatus,
      ...(combinedReason ? { reason: combinedReason } : {}),
      polling_status: pollStatus,
      max_delta_px: Number(maxDeltaPx.toFixed(3)),
      max_gap_ms: maxGapMs,
      sample_counts: {
        pre: cursorPhases.pre.length,
        in_dispatch: cursorPhases.in_dispatch.length,
        post: cursorPhases.post.length,
      },
      native_pointer_observation: nativeEval.summary,
    };
  }

  async function captureHudBaseline() {
    if (!hudObserver && typeof controller.getHudObservationInternal === "function") {
      try {
        const base = controller.getHudObservationInternal();
        if (base && base.observed === true && Number.isInteger(base.actual_shown_seq) && Number.isInteger(base.label_delivered_seq)) {
          return { ok: true, mode: "controller_internal", base };
        }
      } catch (_e) {
        /* unverified */
      }
      return { ok: false, mode: "controller_internal", reason: "real_hud_visibility_observer_unavailable" };
    }
    if (!hudObserver || typeof hudObserver.getVisibilitySnapshot !== "function" || typeof hudObserver.resetRun !== "function") {
      return { ok: false, mode: "observer", reason: "real_hud_visibility_observer_unavailable" };
    }
    try {
      const r = await hudObserver.resetRun();
      if (r === false || (r && typeof r === "object" && r.ok === false)) {
        return { ok: false, mode: "observer", reason: "hud_reset_failed" };
      }
      return { ok: true, mode: "observer" };
    } catch (_e) {
      return { ok: false, mode: "observer", reason: "hud_reset_failed" };
    }
  }

  function readControllerMonotonicClockStrict() {
    // STRICT: ONLY real native monotonic clock from official controller (NEVER JS Date.now() or process.hrtime!)
    if (typeof controller.readMonotonicClockInternal !== "function") {
      return { ok: false, reason: "monotonic_clock_source_unavailable" };
    }
    try {
      const sample = controller.readMonotonicClockInternal();
      const clockSource = typeof sample?.clockSource === "string"
        ? sample.clockSource
        : (typeof sample?.clock_source === "string" ? sample.clock_source : "");
      const nowNs = parseMonotonicNs(sample?.nowNs ?? sample?.now_ns);
      if (
        sample &&
        sample.ok === true &&
        ALLOWED_CLOCK_SOURCE_SET.has(clockSource) &&
        nowNs !== null &&
        nowNs > 0n
      ) {
        return { ok: true, clockSource, nowNs };
      }
      return { ok: false, reason: "monotonic_clock_source_unavailable" };
    } catch (_e) {
      return { ok: false, reason: "monotonic_clock_source_unavailable" };
    }
  }

  async function evaluatePerWindowHudVisibility(hudBase, requiredLabel) {
    if (!hudBase || !hudBase.ok) {
      return { status: "unverified", reason: hudBase?.reason || "real_hud_visibility_observer_unavailable" };
    }
    if (typeof requiredLabel !== "string" || !requiredLabel.trim()) {
      return { status: "unverified", reason: "expected_hud_label_missing" };
    }
    if (hudBase.mode === "controller_internal") {
      let after = null;
      try {
        after = controller.getHudObservationInternal();
      } catch (_e) {
        after = null;
      }
      if (!after || after.observed !== true || after.has_browser_window !== true) {
        return { status: "unverified", reason: "real_hud_window_unavailable" };
      }
      if (typeof after.window_alive !== "boolean" || typeof after.window_visible !== "boolean") {
        return { status: "unverified", reason: "hud_window_visibility_signal_unavailable" };
      }
      if (!Array.isArray(after.delivered_label_history)) {
        return { status: "unverified", reason: "per_window_hud_evidence_unavailable" };
      }
      const shownAdvanced = after.actual_shown_seq > hudBase.base.actual_shown_seq;
      const baseSeq = hudBase.base.label_delivered_seq;
      const matchedEntry = after.delivered_label_history.find((entry) => {
        if (!entry || !Number.isInteger(entry.seq) || entry.seq <= baseSeq) return false;
        if (entry.label === requiredLabel) return true;
        return Boolean(
          Array.isArray(entry.active_labels) &&
          entry.active_labels.includes(requiredLabel) &&
          typeof entry.label === "string" &&
          entry.label.includes(requiredLabel),
        );
      });
      if (!shownAdvanced || !matchedEntry) {
        return {
          status: "failed",
          reason: !shownAdvanced ? "hud_not_shown_during_run" : "hud_label_not_matched_for_window",
          shown_advanced: shownAdvanced,
          label_matched: Boolean(matchedEntry),
          required_label: requiredLabel,
        };
      }
      return {
        status: "passed",
        shown_advanced: true,
        label_matched: true,
        matched_delivered_seq: matchedEntry.seq,
        delivery_stage: matchedEntry.delivery_stage || "ipc_sent",
        renderer_paint_verified: false,
        paint_evidence_note: "Main-process IPC sent to loaded visible border & stop windows; actual renderer paint is not independently acknowledged.",
      };
    }

    let snap = null;
    try {
      snap = await hudObserver.getVisibilitySnapshot();
    } catch (_e) {
      snap = null;
    }
    if (!snap || snap.observed !== true) {
      return { status: "unverified", reason: "real_hud_visibility_observer_unavailable" };
    }
    if (!Array.isArray(snap.deliveredLabels)) {
      return { status: "unverified", reason: "per_window_hud_evidence_unavailable" };
    }
    if (snap.shownDuringRun === true && snap.deliveredLabels.includes(requiredLabel)) {
      return { status: "passed", shown_during_run: true, label_matched: true };
    }
    return { status: "failed", reason: "hud_label_not_matched_for_window" };
  }

  function evaluateKeyboardFocus(focusBefore, focusAfter) {
    if (
      !focusBefore ||
      !focusAfter ||
      focusBefore.observed !== true ||
      focusAfter.observed !== true ||
      typeof focusAfter.windowHasFocus !== "boolean" ||
      typeof focusAfter.inputFocused !== "boolean" ||
      !isNonNegativeStrictInt(focusAfter.windowBlurCount) ||
      !isNonNegativeStrictInt(focusAfter.inputBlurCount) ||
      !isNonNegativeStrictInt(focusAfter.documentVisibilityChanges) ||
      !isValidSelectionRange(focusBefore.selectionStart, focusBefore.selectionEnd) ||
      !isValidSelectionRange(focusAfter.selectionStart, focusAfter.selectionEnd)
    ) {
      return { status: "unverified", reason: "invalid_or_missing_focus_evidence" };
    }
    const selectionPreserved =
      focusAfter.selectionStart === focusBefore.selectionStart &&
      focusAfter.selectionEnd === focusBefore.selectionEnd;
    const ok = Boolean(
      focusAfter.windowHasFocus === true &&
      focusAfter.inputFocused === true &&
      focusAfter.windowBlurCount === 0 &&
      focusAfter.inputBlurCount === 0 &&
      focusAfter.documentVisibilityChanges === 0 &&
      selectionPreserved,
    );
    return {
      status: ok ? "passed" : "failed",
      selection_preserved: selectionPreserved,
      window_blur_count: focusAfter.windowBlurCount,
      input_blur_count: focusAfter.inputBlurCount,
      document_visibility_changes: focusAfter.documentVisibilityChanges,
    };
  }

  function evaluateSingleCheckboxCheck(controllerRes, preRead, postRead) {
    if (!postRead || !postRead.ok || typeof postRead.checked !== "boolean" || !isNonNegativeStrictInt(postRead.actionCount)) {
      return { status: "unverified", reason: postRead?.errorCode || "target_post_read_failed" };
    }
    const delta = postRead.actionCount - preRead.actionCount;
    if (
      controllerRes?.ok === true &&
      controllerRes?.dispatched === true &&
      controllerRes?.actual_checked === true &&
      postRead.checked === true &&
      delta === 1
    ) {
      return { status: "passed", before_checked: false, after_checked: true, action_count_delta: 1 };
    }
    return {
      status: "failed",
      before_checked: preRead.checked,
      after_checked: postRead.checked,
      action_count_delta: delta,
      controller_ok: Boolean(controllerRes?.ok),
      controller_error_code: controllerRes?.errorCode || null,
      ...(typeof controllerRes?.diagnostic_stage === "string" && controllerRes.diagnostic_stage
        ? { diagnostic_stage: controllerRes.diagnostic_stage }
        : {}),
      ...(typeof controllerRes?.diagnostic_ax_error === "string" && controllerRes.diagnostic_ax_error
        ? { diagnostic_ax_error: controllerRes.diagnostic_ax_error }
        : {}),
    };
  }

  function makePreReject(roundType, errorCode, error, extra = {}) {
    return {
      ok: false,
      verified: false,
      round_type: roundType,
      scenario_id: DUAL_FIXED_SCENARIO_ID,
      errorCode,
      error,
      dispatched: false,
      ...extra,
    };
  }

  /**
   * QUIET ROUND:
   * - Concurrent execution on Target A & Target B with ZERO human input.
   * - Enforces ALL 6 original single-window gates independently for BOTH A and B, PLUS
   *   strict positive target-side action interval overlap on the same monotonic clock.
   * - NEVER sleeps or retries to fabricate overlap; NEVER substitutes JS Promise or worker concurrency!
   */
  async function runQuietOverlapRound(callerOpts = {}) {
    if (disposed) return makePreReject("quiet_overlap", "harness_disposed", "Harness is disposed.");
    if (activeRun && !activeRun.settled) {
      return makePreReject("quiet_overlap", "acceptance_run_in_progress", "Another dual acceptance round is active.");
    }
    if (!isTargetLive(targets.A) || !isTargetLive(targets.B) || !bindings.A || !bindings.B) {
      return makePreReject("quiet_overlap", "dual_targets_not_ready", "Launch and bind both dual targets A and B first.");
    }
    if (!focusProbe || typeof focusProbe.captureBefore !== "function" || typeof focusProbe.captureAfter !== "function") {
      return makePreReject("quiet_overlap", "keyboard_focus_unverified", "Self-page keyboard focus probe is required.");
    }

    const myRun = { cancelled: false, cancelCode: null, cancelReason: null, settled: false };
    activeRun = myRun;
    const pinnedSessions = { A: targets.A.sessionId, B: targets.B.sessionId };
    const initialSnap = controller.getStateSnapshot();
    if (!initialSnap || initialSnap.enabled !== true) {
      myRun.settled = true;
      return makePreReject("quiet_overlap", "computer_use_not_enabled", "Official Computer Use switch is OFF.");
    }

    const baselineEpoch = Number(initialSnap.control_epoch) || 1;
    let prevCooldown = Number(initialSnap.cooldown_remaining_ms) || 0;

    const verifyQuietInvariants = ({ postCountdown = false } = {}) => {
      if (disposed) return { ok: false, res: makePreReject("quiet_overlap", "cancelled_by_close", "Disposed before dispatch.") };
      if (myRun.cancelled) return { ok: false, res: makePreReject("quiet_overlap", myRun.cancelCode || "cancelled", myRun.cancelReason || "Cancelled.") };
      if (
        !isTargetLive(targets.A) || !isTargetLive(targets.B) ||
        targets.A.sessionId !== pinnedSessions.A || targets.B.sessionId !== pinnedSessions.B ||
        !bindings.A || !bindings.B
      ) {
        return { ok: false, res: makePreReject("quiet_overlap", "cancelled_by_target_disconnect", "Target disconnected before dispatch.") };
      }
      const curSnap = controller.getStateSnapshot();
      if (!curSnap || curSnap.enabled !== true) {
        return { ok: false, res: makePreReject("quiet_overlap", "cancelled_by_stop", "Master switch disabled before dispatch.") };
      }
      if ((Number(curSnap.control_epoch) || 1) > baselineEpoch) {
        return { ok: false, res: makePreReject("quiet_overlap", "cancelled_by_new_user_input", "Physical input occurred before quiet round dispatch.") };
      }
      const curCd = Number(curSnap.cooldown_remaining_ms) || 0;
      if (postCountdown && curCd > 0) {
        return { ok: false, res: makePreReject("quiet_overlap", "cancelled_by_new_user_input", "Cooldown active after settle countdown.") };
      }
      return { ok: true, snap: curSnap, curCd };
    };

    try {
      // Phase 1: Focus baseline + visible settle countdown
      const initialFocus = await focusProbe.captureBefore();
      {
        const inv = verifyQuietInvariants();
        if (!inv.ok) return inv.res;
      }
      if (
        !initialFocus || initialFocus.observed !== true ||
        initialFocus.windowHasFocus !== true || initialFocus.inputFocused !== true ||
        !isValidSelectionRange(initialFocus.selectionStart, initialFocus.selectionEnd)
      ) {
        return makePreReject("quiet_overlap", "keyboard_focus_unverified", "Control window textbox must be focused before quiet round.");
      }

      const startMs = now();
      const targetEndMs = startMs + Math.max(0, Math.round(Number(settleCountdownMs) || 0));
      const hardDeadlineMs = startMs + Math.max(settleCountdownMs, Math.round(Number(maxCooldownWaitMs) || 3500));
      let tick = 0;
      while (true) {
        const inv = verifyQuietInvariants();
        if (!inv.ok) return inv.res;
        if (inv.curCd > prevCooldown + 50) {
          return makePreReject("quiet_overlap", "cancelled_by_new_user_input", "New user input during settle countdown.");
        }
        prevCooldown = inv.curCd;
        const liveFocus = typeof focusProbe.getLiveState === "function"
          ? await focusProbe.getLiveState()
          : await focusProbe.captureAfter();
        const inv2 = verifyQuietInvariants();
        if (!inv2.ok) return inv2.res;
        if (
          !liveFocus || liveFocus.observed !== true ||
          liveFocus.windowHasFocus !== true || liveFocus.inputFocused !== true ||
          !isNonNegativeStrictInt(liveFocus.windowBlurCount) || liveFocus.windowBlurCount > 0 ||
          !isNonNegativeStrictInt(liveFocus.inputBlurCount) || liveFocus.inputBlurCount > 0 ||
          !isNonNegativeStrictInt(liveFocus.documentVisibilityChanges) || liveFocus.documentVisibilityChanges > 0
        ) {
          return makePreReject("quiet_overlap", "cancelled_by_focus_change", "Focus lost or invalid during settle countdown.");
        }
        const curNow = now();
        const remSettle = Math.max(0, targetEndMs - curNow);
        const rem = Math.max(remSettle, inv.curCd);
        tick += 1;
        try {
          onCountdownTick?.({ round: "quiet_overlap", tick, remainingMs: rem, cooldownRemainingMs: inv.curCd });
        } catch (_e) {
          /* ignore */
        }
        if (remSettle === 0 && inv.curCd === 0) break;
        if (curNow >= hardDeadlineMs) {
          return makePreReject("quiet_overlap", "cooldown_wait_timeout", "Cooldown did not clear before quiet round.");
        }
        await sleepImpl(Math.max(1, countdownPollIntervalMs));
      }

      // Phase 2: Fresh foreground, focus, pre-read A/B, HUD baseline
      const fgBefore = await sampleLiveForegroundStrict();
      {
        const inv = verifyQuietInvariants({ postCountdown: true });
        if (!inv.ok) return inv.res;
      }
      if (!fgBefore) {
        return makePreReject("quiet_overlap", "foreground_window_unavailable", "Live foreground PID unavailable before quiet round.", {
          diagnostic_stage: "harness_precheck_fg",
        });
      }
      if (fgBefore.pid !== controlProcessPid) {
        return makePreReject("quiet_overlap", "control_window_not_foreground", "3rd control window must be foreground before quiet round.");
      }

      const focusBefore = await focusProbe.captureBefore();
      const [preReadA, preReadB] = await Promise.all([readTargetState("A"), readTargetState("B")]);
      const hudBase = await captureHudBaseline();
      {
        const inv = verifyQuietInvariants({ postCountdown: true });
        if (!inv.ok) return inv.res;
      }
      for (const [slot, pre] of [["A", preReadA], ["B", preReadB]]) {
        if (!pre || !pre.ok) return makePreReject("quiet_overlap", pre?.errorCode || "controlled_target_unavailable", `Pre-read ${slot} failed.`);
        if (pre.disabled !== false || pre.checked !== false || pre.actionCount !== 0 || pre.actionIntervals.length !== 0) {
          return makePreReject("quiet_overlap", "initial_target_state_invalid", `Target ${slot} pre-state invalid for quiet round.`);
        }
      }

      // Phase 3: Phased cursor polling + simultaneous scoped dispatch to A & B (NO sleep, NO retry!)
      const cursorSamples = [];
      const cursorPhases = { pre: [], in_dispatch: [], post: [] };
      const cursorSampleErrors = [];
      const recordSample = (phase) => {
        if (typeof cursorSampler !== "function") return;
        const s = sampleCursorPoint(phase);
        if (s.ok) {
          cursorSamples.push(s.point);
          cursorPhases[phase].push(s.point);
        } else {
          cursorSampleErrors.push(s);
        }
      };
      recordSample("pre");
      let samplingPhase = "in_dispatch";
      let polling = true;
      let cursorTimer = null;
      if (typeof cursorSampler === "function") {
        cursorTimer = setInterval(() => {
          if (polling) recordSample(samplingPhase);
        }, Math.max(5, cursorPollIntervalMs));
        cursorTimer.unref?.();
      }

      const reqTargetA = { ...buildPinnedTargetForSlot(targets.A), element_identifier: targets.A.spec.elementIdentifier, element_title: targets.A.spec.elementTitle };
      const reqTargetB = { ...buildPinnedTargetForSlot(targets.B), element_identifier: targets.B.spec.elementIdentifier, element_title: targets.B.spec.elementTitle };
      const timeoutMs = Number.isFinite(Number(callerOpts.timeout_ms)) ? Number(callerOpts.timeout_ms) : 1500;

      let resA;
      let resB;
      let jsOverlapMs = null;
      try {
        const jsStartA = now();
        const jsStartB = now();
        let jsEndA = jsStartA;
        let jsEndB = jsStartB;
        const pA = controller.executeScopedDirectUiCheckbox({
          target: reqTargetA,
          expected_checked: false,
          target_checked: true,
          expected_frame_generation: bindings.A.session_frame_generation,
          timeout_ms: timeoutMs,
        }, { sessionOwner: internalSessionOwners.A, bindingId: bindings.A.binding_id, taskId: `quiet_A_${runNonce}` }).then((r) => {
          jsEndA = now();
          return r;
        });
        const pB = controller.executeScopedDirectUiCheckbox({
          target: reqTargetB,
          expected_checked: false,
          target_checked: true,
          expected_frame_generation: bindings.B.session_frame_generation,
          timeout_ms: timeoutMs,
        }, { sessionOwner: internalSessionOwners.B, bindingId: bindings.B.binding_id, taskId: `quiet_B_${runNonce}` }).then((r) => {
          jsEndB = now();
          return r;
        });

        [resA, resB] = await Promise.all([pA, pB]);
        jsOverlapMs = Math.min(jsEndA, jsEndB) - Math.max(jsStartA, jsStartB);
        if (resA?.session_frame_generation) bindings.A = { ...bindings.A, session_frame_generation: resA.session_frame_generation };
        if (resB?.session_frame_generation) bindings.B = { ...bindings.B, session_frame_generation: resB.session_frame_generation };

        samplingPhase = "post";
        recordSample("post");
        if (postDispatchBlurSettleMs > 0) {
          await sleepImpl(postDispatchBlurSettleMs);
        }
        recordSample("post");
      } finally {
        polling = false;
        if (cursorTimer) clearInterval(cursorTimer);
      }

      // Phase 4: Evaluate ALL independent evidence channels (A 6-gates, B 6-gates, AND target-side positive overlap!)
      const [fgAfter, focusAfter, postReadA, postReadB] = await Promise.all([
        sampleLiveForegroundStrict(),
        focusProbe.captureAfter().catch(() => null),
        readTargetState("A"),
        readTargetState("B"),
      ]);

      const controlForegroundCheck = !fgAfter
        ? { status: "unverified", reason: "post_dispatch_foreground_pid_unavailable", before_pid: fgBefore.pid, after_pid: null }
        : (fgAfter.pid === controlProcessPid
            ? { status: "passed", expected_control_pid: controlProcessPid, before_pid: fgBefore.pid, after_pid: fgAfter.pid }
            : { status: "failed", expected_control_pid: controlProcessPid, before_pid: fgBefore.pid, after_pid: fgAfter.pid });

      const keyboardFocusCheck = evaluateKeyboardFocus(focusBefore, focusAfter);
      const expectedHudLabelA = describeActionForHud("experimental_set_checkbox", { target: reqTargetA, target_checked: true });
      const expectedHudLabelB = describeActionForHud("experimental_set_checkbox", { target: reqTargetB, target_checked: true });
      const [hudVisibilityCheckA, hudVisibilityCheckB] = await Promise.all([
        evaluatePerWindowHudVisibility(hudBase, expectedHudLabelA),
        evaluatePerWindowHudVisibility(hudBase, expectedHudLabelB),
      ]);

      const checksA = {
        control_foreground: controlForegroundCheck,
        keyboard_focus: keyboardFocusCheck,
        checkbox_state: evaluateSingleCheckboxCheck(resA, preReadA, postReadA),
        hud_visibility: hudVisibilityCheckA,
        pointer_displacement: evaluateCursorAndNativePointerCheck({
          cursorPhases, cursorSamples, cursorSampleErrors, nativeObs: resA?.pointerObservation,
        }),
        target_non_activation: evaluateTargetNonActivation(postReadA),
      };

      const checksB = {
        control_foreground: controlForegroundCheck,
        keyboard_focus: keyboardFocusCheck,
        checkbox_state: evaluateSingleCheckboxCheck(resB, preReadB, postReadB),
        hud_visibility: hudVisibilityCheckB,
        pointer_displacement: evaluateCursorAndNativePointerCheck({
          cursorPhases, cursorSamples, cursorSampleErrors, nativeObs: resB?.pointerObservation,
        }),
        target_non_activation: evaluateTargetNonActivation(postReadB),
      };

      const wtA = resA?.worker_timing || null;
      const wtB = resB?.worker_timing || null;
      const workerConcurrency = (wtA && wtB)
        ? {
            clockSourceA: wtA.clock_source,
            enterANs: wtA.enter_ns,
            exitANs: wtA.exit_ns,
            clockSourceB: wtB.clock_source,
            enterBNs: wtB.enter_ns,
            exitBNs: wtB.exit_ns,
          }
        : null;

      const targetOverlapCheck = evaluateTargetActionOverlap({
        targetA: postReadA,
        targetB: postReadB,
        workerConcurrency,
        jsPromiseOverlapMs: jsOverlapMs,
      });

      const allStatuses = [
        ...Object.values(checksA).map((c) => c.status),
        ...Object.values(checksB).map((c) => c.status),
        targetOverlapCheck.status,
      ];
      const hasFailed = allStatuses.includes("failed");
      const allPassed = allStatuses.every((s) => s === "passed");

      let errorCode = null;
      if (!allPassed) {
        if (hasFailed) {
          errorCode = "dual_quiet_round_failed";
        } else if (targetOverlapCheck.status === "unverified") {
          errorCode = targetOverlapCheck.reason || "target_action_overlap_unverified";
        } else {
          errorCode = "dual_quiet_round_unverified";
        }
      }

      return {
        ok: allPassed,
        verified: allPassed,
        round_type: "quiet_overlap",
        scenario_id: DUAL_FIXED_SCENARIO_ID,
        ...(errorCode ? { errorCode } : {}),
        checks: {
          target_a_six_gates: checksA,
          target_b_six_gates: checksB,
          target_action_interval_overlap: targetOverlapCheck,
        },
        dispatched: {
          A: Boolean(resA?.dispatched),
          B: Boolean(resB?.dispatched),
        },
      };
    } finally {
      myRun.settled = true;
      if (activeRun === myRun) activeRun = null;
    }
  }

  /**
   * HUMAN TAKEOVER ROUND (Strict Real-Watch & Independent Attribution Judgment):
   * - Both Target A and Target B MUST enter real controller protection (`activeOpsByOpId`)
   *   AND real native takeover watch (`watchActive === true`) BEFORE human input arrives!
   * - Uses ONLY real native `CLOCK_UPTIME_RAW` lossless nanoseconds from controller & targets
   *   (NEVER JS Date.now() / hrtime!).
   * - Optional bounded `takeoverHumanReadyWait` ONLY pauses fixed test targets while watch &
   *   both tasks are protected, immediately waking on abort/timeout/revoke/human-preemption!
   * - Requires real human click/scroll on A's non-control zone strictly AFTER protected watch
   *   start and strictly BEFORE A's pre-dispatch abort cutoff; A undispatched with 0 actions.
   * - Verifies B single-action via `accessibility_perform_press`, B non-activation, B focus
   *   isolation, B per-window HUD evidence, and B pointer attribution (human input NEVER
   *   attributed as AI failure; ambiguous external pointer motion stays strictly `unverified`).
   */
  async function runTakeoverRound(callerOpts = {}) {
    if (disposed) return makePreReject("human_takeover", "harness_disposed", "Harness is disposed.");
    if (activeRun && !activeRun.settled) {
      return makePreReject("human_takeover", "acceptance_run_in_progress", "Another dual acceptance round is active.");
    }
    if (!isTargetLive(targets.A) || !isTargetLive(targets.B) || !bindings.A || !bindings.B) {
      return makePreReject("human_takeover", "dual_targets_not_ready", "Launch and bind both dual targets A and B first.");
    }

    const myRun = { cancelled: false, cancelCode: null, cancelReason: null, settled: false };
    activeRun = myRun;
    const pinnedSessions = { A: targets.A.sessionId, B: targets.B.sessionId };

    try {
      const snap = controller.getStateSnapshot();
      if (!snap || snap.enabled !== true) {
        return makePreReject("human_takeover", "computer_use_not_enabled", "Official Computer Use switch is OFF.");
      }

      // Control window precheck (live foreground PID must be the 3rd control window; if focusProbe provided, textbox must be focused!)
      const fgBefore = await sampleLiveForegroundStrict();
      if (disposed || myRun.cancelled) {
        return makePreReject("human_takeover", myRun.cancelCode || "cancelled", "Cancelled before takeover round.");
      }
      if (!fgBefore) {
        return makePreReject("human_takeover", "foreground_window_unavailable", "Live foreground PID unavailable before takeover round.", {
          diagnostic_stage: "harness_precheck_fg",
        });
      }
      if (fgBefore.pid !== controlProcessPid) {
        return makePreReject("human_takeover", "control_window_not_foreground", "3rd control window must be foreground before takeover round.");
      }
      if (focusProbe && typeof focusProbe.captureBefore === "function") {
        const focusBefore = await focusProbe.captureBefore();
        if (
          !focusBefore || focusBefore.observed !== true ||
          focusBefore.windowHasFocus !== true || focusBefore.inputFocused !== true ||
          !isValidSelectionRange(focusBefore.selectionStart, focusBefore.selectionEnd)
        ) {
          return makePreReject("human_takeover", "keyboard_focus_unverified", "Control window textbox must be focused before takeover round.");
        }
      }

      const [preReadA, preReadB] = await Promise.all([readTargetState("A"), readTargetState("B")]);
      const hudBase = await captureHudBaseline();
      if (disposed || myRun.cancelled) {
        return makePreReject("human_takeover", myRun.cancelCode || "cancelled", "Cancelled before takeover round.");
      }
      if (!isTargetLive(targets.A) || !isTargetLive(targets.B) || targets.A.sessionId !== pinnedSessions.A || targets.B.sessionId !== pinnedSessions.B) {
        return makePreReject("human_takeover", "cancelled_by_target_disconnect", "Target disconnected before takeover round.");
      }
      for (const [slot, pre] of [["A", preReadA], ["B", preReadB]]) {
        if (!pre || !pre.ok) return makePreReject("human_takeover", pre?.errorCode || "controlled_target_unavailable", `Pre-read ${slot} failed.`);
        if (pre.disabled !== false || pre.checked !== false || pre.actionCount !== 0 || pre.actionIntervals.length !== 0) {
          return makePreReject("human_takeover", "initial_target_state_invalid", `Target ${slot} pre-state invalid for takeover round.`);
        }
      }

      const reqTargetA = { ...buildPinnedTargetForSlot(targets.A), element_identifier: targets.A.spec.elementIdentifier, element_title: targets.A.spec.elementTitle };
      const reqTargetB = { ...buildPinnedTargetForSlot(targets.B), element_identifier: targets.B.spec.elementIdentifier, element_title: targets.B.spec.elementTitle };
      const timeoutMs = Number.isFinite(Number(callerOpts.timeout_ms)) ? Number(callerOpts.timeout_ms) : 1500;
      const humanReadyWaitMs = Math.max(50, Math.min(2000, Number(callerOpts.human_ready_wait_ms) || 600));
      const barrierArrivalTimeoutMs = Math.max(
        50,
        Math.min(timeoutMs, Number(callerOpts.barrier_arrival_timeout_ms) || humanReadyWaitMs),
      );

      // Bounded fail-closed coordination barrier STRICTLY for this takeover round's fixed test targets:
      // 1) Explicit-permission contract: every slot wait (both normal return and early exit) MUST check
      //    round permission and return `{ proceed: true }` ONLY when both sides entered protection and
      //    no irreversible round failure has been latched.
      // 2) On ANY failure (pre-protection reject/throw, arrival timeout, ready-hook throw/reject/hang,
      //    dispose, revoke): FIRST latch irreversible `roundFailedCode`, SECOND independently cancel
      //    BOTH A and B, THIRD resolve the barrier with explicit veto `{ proceed: false, errorCode }`.
      //    Even if cancel throws/fails, both sides see explicit veto and execute ZERO dispatch!
      // 3) Once BOTH A & B are simultaneously protected (`bothProtectedGranted === true`) and no failure
      //    is latched: real human takeover on A aborts ONLY A while B receives explicit `{ proceed: true }`!
      const arrivedSlots = new Set();
      let bothProtectedGranted = false;
      let roundFailedCode = null;
      let protectedReadyClock = null;
      let protectedWatchMeta = null;
      let barrierResolved = false;
      let barrierOutcome = null;
      let barrierResolve = null;
      let arrivalTimer = null;
      let readyTimer = null;
      const hasReadyHook = typeof callerOpts.onProtectedTakeoverReady === "function";

      const isMasterSwitchEnabled = () => {
        try {
          const cur = controller.getStateSnapshot();
          return Boolean(cur && cur.enabled === true);
        } catch (_e) {
          return false;
        }
      };

      const barrierPromise = new Promise((resolve) => {
        barrierResolve = (outcome) => {
          if (barrierResolved) return;
          barrierResolved = true;
          barrierOutcome = outcome;
          if (arrivalTimer) {
            clearTimeout(arrivalTimer);
            arrivalTimer = null;
          }
          if (readyTimer) {
            clearTimeout(readyTimer);
            readyTimer = null;
          }
          resolve(outcome);
        };
      });

      const latchFailureAndCancelBoth = (reasonCode) => {
        const code = String(reasonCode || "takeover_barrier_aborted");
        if (!roundFailedCode) {
          roundFailedCode = code;
        }
        // Cancel both slots independently so a throw/rejection on A never skips cancelling B.
        for (const slot of ["A", "B"]) {
          const b = bindings[slot];
          if (b && b.binding_id) {
            try {
              Promise.resolve(controller.cancelScopedDirectUiSession({
                sessionOwner: internalSessionOwners[slot],
                bindingId: b.binding_id,
                reason: roundFailedCode,
              })).catch(() => {});
            } catch (_e) {
              /* independent cancel best-effort; explicit veto still blocks dispatch */
            }
          }
        }
        barrierResolve({ proceed: false, errorCode: roundFailedCode });
      };

      const resolveBarrierProceed = () => {
        if (barrierResolved) return;
        if (roundFailedCode) {
          barrierResolve({ proceed: false, errorCode: roundFailedCode });
          return;
        }
        if (disposed || myRun.cancelled) {
          latchFailureAndCancelBoth(myRun.cancelCode || "cancelled");
          return;
        }
        if (!isMasterSwitchEnabled()) {
          latchFailureAndCancelBoth("computer_use_not_enabled");
          return;
        }
        if (!bothProtectedGranted) {
          latchFailureAndCancelBoth("takeover_protection_not_granted");
          return;
        }
        barrierResolve({ proceed: true });
      };

      const evaluateSlotProceed = (ctx) => {
        if (roundFailedCode) {
          return { proceed: false, errorCode: roundFailedCode };
        }
        if (disposed || myRun.cancelled) {
          return { proceed: false, errorCode: myRun.cancelCode || "cancelled" };
        }
        if (!isMasterSwitchEnabled()) {
          return { proceed: false, errorCode: "computer_use_not_enabled" };
        }
        if (ctx?.shouldAbort?.()) {
          return { proceed: false, errorCode: "cancelled" };
        }
        if (!bothProtectedGranted) {
          return { proceed: false, errorCode: "takeover_protection_not_granted" };
        }
        if (!barrierOutcome || barrierOutcome.proceed !== true) {
          return { proceed: false, errorCode: barrierOutcome?.errorCode || "takeover_barrier_denied" };
        }
        return { proceed: true };
      };

      // Immediate deadline from round start so a stalled single-side arrival NEVER hangs or lets partner slip through!
      arrivalTimer = setTimeout(() => {
        if (!bothProtectedGranted) {
          latchFailureAndCancelBoth("takeover_barrier_arrival_timeout");
        }
      }, barrierArrivalTimeoutMs);

      const maybeStartProtectedHumanWindow = (ctx) => {
        if (bothProtectedGranted || barrierResolved || roundFailedCode) return;
        if (disposed || myRun.cancelled || !isMasterSwitchEnabled()) {
          latchFailureAndCancelBoth(!isMasterSwitchEnabled() ? "computer_use_not_enabled" : (myRun.cancelCode || "cancelled"));
          return;
        }
        if (!arrivedSlots.has("A") || !arrivedSlots.has("B")) return;
        bothProtectedGranted = true;
        if (arrivalTimer) {
          clearTimeout(arrivalTimer);
          arrivalTimer = null;
        }
        protectedReadyClock = readControllerMonotonicClockStrict();
        protectedWatchMeta = {
          watchActive: Boolean(ctx.watchActive),
          monitorGen: Number(ctx.monitorGen) || 0,
          baselineSeq: Number(ctx.baselineSeq) || 0,
        };
        // Bounded ready-window timeout: if hook stalls or no human takeover occurs before deadline,
        // latch failure and veto BOTH sides (ZERO accidental dispatch!).
        readyTimer = setTimeout(() => {
          latchFailureAndCancelBoth(hasReadyHook ? "takeover_ready_hook_timeout" : "takeover_human_input_timeout");
        }, humanReadyWaitMs);
        if (typeof callerOpts.onProtectedWindowEntered === "function") {
          try {
            callerOpts.onProtectedWindowEntered({
              watchActive: protectedWatchMeta.watchActive,
              humanReadyWaitMs,
            });
          } catch (_e) {
            /* read-only UI prompt callback must never break barrier */
          }
        }
        if (hasReadyHook) {
          const runReadyHook = async () => {
            try {
              await callerOpts.onProtectedTakeoverReady({
                watchActive: protectedWatchMeta.watchActive,
                monitorGen: protectedWatchMeta.monitorGen,
                baselineSeq: protectedWatchMeta.baselineSeq,
                protectedReadyClock: protectedReadyClock.ok ? { ...protectedReadyClock } : null,
                targetA: { pid: targets.A.pid, window_id: targets.A.windowId },
                targetB: { pid: targets.B.pid, window_id: targets.B.windowId },
                shouldAbort: () => Boolean(disposed || myRun.cancelled || roundFailedCode || ctx.shouldAbort?.()),
              });
              resolveBarrierProceed();
            } catch (_e) {
              latchFailureAndCancelBoth("takeover_ready_hook_error");
            }
          };
          void runReadyHook();
        }
      };

      const makeSlotWait = (_slot) => async (ctx) => {
        if (disposed || myRun.cancelled || roundFailedCode || !isMasterSwitchEnabled() || ctx.shouldAbort?.()) {
          if (!bothProtectedGranted) {
            latchFailureAndCancelBoth(
              roundFailedCode ||
              (!isMasterSwitchEnabled() ? "computer_use_not_enabled" : "takeover_partner_aborted_before_protection"),
            );
          } else if (disposed || myRun.cancelled || !isMasterSwitchEnabled()) {
            latchFailureAndCancelBoth(!isMasterSwitchEnabled() ? "computer_use_not_enabled" : (myRun.cancelCode || "cancelled"));
          } else {
            resolveBarrierProceed();
          }
          return evaluateSlotProceed(ctx);
        }
        const unsub = typeof ctx.abortSignalSubscribe === "function"
          ? ctx.abortSignalSubscribe(() => {
              if (!bothProtectedGranted) {
                latchFailureAndCancelBoth("takeover_partner_aborted_before_protection");
              } else if (disposed || myRun.cancelled || !isMasterSwitchEnabled()) {
                latchFailureAndCancelBoth(!isMasterSwitchEnabled() ? "computer_use_not_enabled" : (myRun.cancelCode || "cancelled"));
              } else {
                // Once BOTH are in protection & enabled, real human takeover on A wakes B promptly!
                resolveBarrierProceed();
              }
            })
          : () => {};
        arrivedSlots.add(_slot);
        maybeStartProtectedHumanWindow(ctx);
        try {
          await barrierPromise;
        } finally {
          unsub();
        }
        return evaluateSlotProceed(ctx);
      };

      const runSlotScoped = (slot, reqTarget) => Promise.resolve()
        .then(() => controller.executeScopedDirectUiCheckbox({
          target: reqTarget,
          expected_checked: false,
          target_checked: true,
          expected_frame_generation: bindings[slot].session_frame_generation,
          timeout_ms: timeoutMs,
        }, {
          sessionOwner: internalSessionOwners[slot],
          bindingId: bindings[slot].binding_id,
          taskId: `takeover_${slot}_${runNonce}`,
          takeoverHumanReadyWait: makeSlotWait(slot),
        }))
        .then(
          (res) => {
            // If ONE side settled/rejected BEFORE both entered protection, latch irreversible failure & abort both!
            if (!bothProtectedGranted) {
              latchFailureAndCancelBoth(`takeover_${slot.toLowerCase()}_failed_before_protection`);
            }
            return res;
          },
          (err) => {
            if (!bothProtectedGranted) {
              latchFailureAndCancelBoth(`takeover_${slot.toLowerCase()}_threw_before_protection`);
            }
            return {
              ok: false,
              errorCode: "outcome_unknown",
              error: err?.message || String(err),
              dispatched: false,
            };
          },
        );

      const [resA, resB] = await Promise.all([
        runSlotScoped("A", reqTargetA),
        runSlotScoped("B", reqTargetB),
      ]);
      if (!barrierResolved) {
        latchFailureAndCancelBoth("takeover_round_settled");
      }

      if (resA?.session_frame_generation) bindings.A = { ...bindings.A, session_frame_generation: resA.session_frame_generation };
      if (resB?.session_frame_generation) bindings.B = { ...bindings.B, session_frame_generation: resB.session_frame_generation };

      const [fgAfter, postReadA, postReadB] = await Promise.all([
        sampleLiveForegroundStrict(),
        readTargetState("A"),
        readTargetState("B"),
      ]);

      const expectedHudLabelB = describeActionForHud("experimental_set_checkbox", { target: reqTargetB, target_checked: true });
      const targetBHudCheck = await evaluatePerWindowHudVisibility(hudBase, expectedHudLabelB);

      // Gate 1: Real human click/scroll on A's NON-CONTROL area strictly AFTER real watch + A/B entered
      // protection AND strictly BEFORE A's pre-dispatch abort cutoff, on the SAME lossless CLOCK_UPTIME_RAW!
      let humanInputBeforeACheck;
      const abortedCutoffClock = resA?.aborted_before_dispatch_clock || null;
      const abortedCutoffNs = parseMonotonicNs(abortedCutoffClock?.now_ns);
      const takeoverEv = resA?.takeover_evidence || null;
      if (!postReadA || !postReadA.ok) {
        humanInputBeforeACheck = { status: "unverified", reason: postReadA?.errorCode || "target_a_post_read_failed" };
      } else if (!protectedReadyClock || !protectedReadyClock.ok) {
        humanInputBeforeACheck = {
          status: "unverified",
          reason: !protectedReadyClock
            ? "protected_watch_barrier_not_reached"
            : (protectedReadyClock.reason || "monotonic_clock_source_unavailable"),
        };
      } else if (postReadA.clockSource !== protectedReadyClock.clockSource) {
        humanInputBeforeACheck = { status: "unverified", reason: "clock_source_mismatch" };
      } else {
        const inputDelta = postReadA.nonControlInputCount - preReadA.nonControlInputCount;
        const inputKind = postReadA.lastNonControlInputKind;
        const inputNs = postReadA.lastNonControlInputNs;
        if (inputDelta <= 0 || (inputKind !== "mouse_button" && inputKind !== "mouse_scroll") || inputNs <= 0n) {
          humanInputBeforeACheck = {
            status: "failed",
            reason: "no_human_input_on_a_non_control_area",
            non_control_input_delta: inputDelta,
          };
        } else if (inputNs < protectedReadyClock.nowNs) {
          // Reject pre-input that landed BEFORE real watch + A/B entered protection!
          humanInputBeforeACheck = {
            status: "failed",
            reason: "human_input_predates_protected_watch",
            non_control_input_delta: inputDelta,
          };
        } else if (
          !protectedWatchMeta ||
          protectedWatchMeta.watchActive !== true ||
          protectedWatchMeta.monitorGen <= 0 ||
          !takeoverEv ||
          takeoverEv.watch_active !== true ||
          takeoverEv.watch_monitor_gen !== protectedWatchMeta.monitorGen ||
          !(Number(takeoverEv.signal_seq) > protectedWatchMeta.baselineSeq) ||
          (takeoverEv.signal_kind !== "mouse_button" && takeoverEv.signal_kind !== "mouse_scroll")
        ) {
          humanInputBeforeACheck = {
            status: "failed",
            reason: "real_watch_takeover_signal_evidence_missing",
            watch_active: Boolean(protectedWatchMeta?.watchActive),
          };
        } else if (!abortedCutoffClock || abortedCutoffNs === null) {
          humanInputBeforeACheck = {
            status: "unverified",
            reason: "aborted_cutoff_clock_unavailable",
          };
        } else if (abortedCutoffClock.clock_source !== protectedReadyClock.clockSource) {
          humanInputBeforeACheck = { status: "unverified", reason: "clock_source_mismatch" };
        } else if (inputNs >= abortedCutoffNs) {
          humanInputBeforeACheck = {
            status: "failed",
            reason: "human_input_occurred_after_a_dispatch",
            non_control_input_delta: inputDelta,
          };
        } else {
          const evNs = parseMonotonicNs(takeoverEv.event_time_ns);
          const evClockOk =
            takeoverEv.clock_source === protectedReadyClock.clockSource &&
            evNs !== null &&
            evNs > 0n;
          if (!evClockOk) {
            humanInputBeforeACheck = {
              status: "unverified",
              reason: "native_signal_monotonic_timestamp_missing",
            };
          } else if (evNs < protectedReadyClock.nowNs || evNs >= abortedCutoffNs) {
            humanInputBeforeACheck = {
              status: "failed",
              reason: "native_signal_timestamp_outside_protected_window",
            };
          } else {
            humanInputBeforeACheck = {
              status: "passed",
              clock_source: protectedReadyClock.clockSource,
              watch_monitor_gen: takeoverEv.watch_monitor_gen,
              signal_seq: takeoverEv.signal_seq,
              non_control_input_delta: inputDelta,
              input_kind: inputKind,
              lead_before_abort_cutoff_ns: (abortedCutoffNs - inputNs).toString(),
            };
          }
        }
      }

      // Gate 2: Target A NOT dispatched and ZERO checkbox actions (post-dispatch cancel MUST FAIL!)
      let targetAUndispatchedCheck;
      if (!postReadA || !postReadA.ok) {
        targetAUndispatchedCheck = { status: "unverified", reason: postReadA?.errorCode || "target_a_post_read_failed" };
      } else {
        const deltaA = postReadA.actionCount - preReadA.actionCount;
        if (resA?.dispatched === true) {
          targetAUndispatchedCheck = {
            status: "failed",
            reason: "post_dispatch_cancel_not_counted_as_takeover",
            a_dispatched: true,
            a_error_code: resA?.errorCode || null,
            a_action_count_delta: deltaA,
            a_checked: postReadA.checked,
          };
        } else if (
          resA?.ok === false &&
          resA?.dispatched === false &&
          resA?.errorCode === "human_window_priority" &&
          postReadA.checked === false &&
          deltaA === 0 &&
          postReadA.actionIntervals.length === 0
        ) {
          targetAUndispatchedCheck = {
            status: "passed",
            a_dispatched: false,
            a_error_code: "human_window_priority",
            a_action_count_delta: 0,
            a_checked: false,
          };
        } else {
          targetAUndispatchedCheck = {
            status: "failed",
            reason: "target_a_takeover_rejection_mismatch",
            a_dispatched: Boolean(resA?.dispatched),
            a_error_code: resA?.errorCode || null,
            a_action_count_delta: deltaA,
            a_checked: postReadA.checked,
          };
        }
      }

      // Gate 3: Target B single-action verified (including real accessibility_perform_press path & verbatim performedOk===true!)
      let targetBCheckboxCheck = evaluateSingleCheckboxCheck(resB, preReadB, postReadB);
      if (targetBCheckboxCheck.status === "passed") {
        const intB = Array.isArray(postReadB?.actionIntervals) && postReadB.actionIntervals.length === 1
          ? postReadB.actionIntervals[0]
          : null;
        if (!intB || intB.path !== DUAL_AX_PRESS_PATH) {
          targetBCheckboxCheck = {
            status: "unverified",
            reason: "ax_perform_press_path_not_observed",
            before_checked: false,
            after_checked: true,
            action_count_delta: 1,
          };
        } else if (intB.performedOk !== true) {
          targetBCheckboxCheck = {
            status: "unverified",
            reason: "ax_perform_press_returned_false",
            performed_ok: false,
            route: intB.route || "button",
            before_checked: false,
            after_checked: true,
            action_count_delta: 1,
          };
        }
      }

      // Gate 4: Target B non-activation
      const targetBNonActivationCheck = evaluateTargetNonActivation(postReadB);

      // Gate 5: Target B focus isolation (live foreground MUST be available and MUST NOT be Target B!)
      const targetBFocusIsolationCheck = !fgAfter
        ? { status: "unverified", reason: "post_dispatch_foreground_pid_unavailable", target_b_pid: targets.B.pid }
        : (fgAfter.pid === targets.B.pid
            ? { status: "failed", reason: "target_b_stole_foreground", target_b_pid: targets.B.pid, after_pid: fgAfter.pid }
            : { status: "passed", target_b_pid: targets.B.pid, after_pid: fgAfter.pid });

      // Gate 6: Target B pointer attribution:
      // - AI own mouse echo > 0 -> FAILED (ai_own_mouse_echo_detected)
      // - External motion == 0 & net displacement == 0 & epochDelta == 0 -> PASSED (no_motion_observed_during_b_window)
      // - Human/external motion > 0 with AI own echo == 0 -> NEVER attributed as AI failure; ambiguous stays UNVERIFIED!
      let targetBPointerAttributionCheck;
      const bObs = resB?.pointerObservation;
      if (
        !bObs ||
        typeof bObs !== "object" ||
        bObs.version !== 1 ||
        bObs.observationValid !== true ||
        bObs.windowComplete !== true ||
        !isNonNegativeStrictInt(bObs.observedExternalMouseEvents) ||
        !isNonNegativeStrictInt(bObs.observedOwnMouseEchoEvents) ||
        !isNonNegativeStrictInt(bObs.controlEpochDelta) ||
        typeof bObs.netCursorDisplacement !== "number" ||
        !Number.isFinite(bObs.netCursorDisplacement) ||
        bObs.netCursorDisplacement < 0
      ) {
        targetBPointerAttributionCheck = {
          status: "unverified",
          reason: "native_pointer_observation_invalid",
          human_input_not_attributed_to_ai: true,
        };
      } else if (bObs.observedOwnMouseEchoEvents > 0) {
        targetBPointerAttributionCheck = {
          status: "failed",
          reason: "ai_own_mouse_echo_detected",
          ai_own_mouse_echo_events: bObs.observedOwnMouseEchoEvents,
        };
      } else if (
        bObs.observedExternalMouseEvents === 0 &&
        bObs.netCursorDisplacement === 0 &&
        bObs.controlEpochDelta === 0
      ) {
        targetBPointerAttributionCheck = {
          status: "passed",
          attribution: "no_motion_observed_during_b_window",
          ai_own_mouse_echo_events: 0,
          human_input_not_attributed_to_ai: true,
        };
      } else {
        targetBPointerAttributionCheck = {
          status: "unverified",
          reason: "external_pointer_motion_attribution_ambiguous",
          ai_own_mouse_echo_events: 0,
          observed_external_mouse_events: bObs.observedExternalMouseEvents,
          control_epoch_delta: bObs.controlEpochDelta,
          net_cursor_displacement: bObs.netCursorDisplacement,
          human_input_not_attributed_to_ai: true,
        };
      }

      const checks = {
        human_input_on_a_non_control_before_dispatch: humanInputBeforeACheck,
        target_a_undispatched_no_action: targetAUndispatchedCheck,
        target_b_single_action_verified: targetBCheckboxCheck,
        target_b_non_activation: targetBNonActivationCheck,
        target_b_focus_isolation: targetBFocusIsolationCheck,
        target_b_pointer_attribution: targetBPointerAttributionCheck,
        target_b_hud_visibility: targetBHudCheck,
      };
      const statuses = Object.values(checks).map((c) => c.status);
      const allPassed = statuses.every((s) => s === "passed");
      const hasFailed = statuses.includes("failed");

      return {
        ok: allPassed,
        verified: allPassed,
        round_type: "human_takeover",
        scenario_id: DUAL_FIXED_SCENARIO_ID,
        ...(!allPassed ? { errorCode: hasFailed ? "dual_takeover_round_failed" : "dual_takeover_round_unverified" } : {}),
        checks,
        dispatched: {
          A: Boolean(resA?.dispatched),
          B: Boolean(resB?.dispatched),
        },
      };
    } finally {
      myRun.settled = true;
      if (activeRun === myRun) activeRun = null;
    }
  }

  // Strictly sanitized status projection (NEVER leaks session owner IDs or raw external titles/coords)
  function getStatus() {
    return Object.freeze({
      mode: gate.mode,
      scenario_id: DUAL_FIXED_SCENARIO_ID,
      disposed,
      active_run: Boolean(activeRun && !activeRun.settled),
      target_a_live: isTargetLive(targets.A),
      target_b_live: isTargetLive(targets.B),
      binding_a_active: Boolean(bindings.A),
      binding_b_active: Boolean(bindings.B),
    });
  }

  async function emergencyStop() {
    const res = await stopAllTargetsAndBindings("emergency_stop");
    return { ok: true, stopped: res };
  }

  async function dispose() {
    if (disposed) return { ok: true, alreadyDisposed: true };
    disposed = true;
    // STRICT: NEVER destroy the injected official hostController!
    const stopRes = await stopAllTargetsAndBindings("dispose");
    return { ok: true, host_controller_preserved: true, stopped: stopRes };
  }

  return {
    mode: gate.mode,
    scenarioId: DUAL_FIXED_SCENARIO_ID,
    fixedWindowRects: DUAL_FIXED_WINDOW_RECTS,
    getStatus,
    launchDualTargetsAndBind,
    runQuietOverlapRound,
    runTakeoverRound,
    emergencyStop,
    stopAllTargetsAndBindings,
    dispose,
  };
}

module.exports = {
  DUAL_FIXED_SCENARIO_ID,
  DUAL_FIXED_WINDOW_RECTS,
  DUAL_TARGET_SPECS,
  assertDualAcceptanceRuntimeAllowed,
  createDualCheckboxAcceptanceHarness,
};
