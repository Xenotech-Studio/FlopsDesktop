"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const root = path.resolve(__dirname, "..");
const { createComputerUseController } = require(path.join(root, "main/computerUse"));
const { createMacosComputerUseBackend } = require(path.join(root, "main/computerUseMacos"));
const { createWindowsComputerUseBackend } = require(path.join(root, "main/computerUseWindows"));
const { targetsPotentiallyOverlap, classifyHumanWindowCollision } = require(path.join(root, "main/computerUseDirectUiSessions"));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpJson(url, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data || "{}") });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(JSON.stringify(body));
    req.end();
  });
}

function makeFakeScreen() {
  const disp1 = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 835 },
    scaleFactor: 2,
    rotation: 0,
  };
  const disp2 = {
    id: 2,
    bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1440, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1,
    rotation: 0,
  };
  const emitter = new EventEmitter();
  emitter.getPrimaryDisplay = () => disp1;
  emitter.getAllDisplays = () => [disp1, disp2];
  emitter.getCursorScreenPoint = () => ({ x: 400, y: 300 });
  return emitter;
}

function makeMockOverlayClass({ autoFinishLoad = true, stayHiddenOnShow = false } = {}) {
  const instances = [];
  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this._destroyed = false;
      this._visible = false;
      this.ignoreMouseEvents = false;
      this._pendingLoad = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = () => {};
      instances.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return !this._destroyed && this._visible; }
    setIgnoreMouseEvents(flag) { this.ignoreMouseEvents = Boolean(flag); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    loadFile() {
      this._pendingLoad = true;
      if (autoFinishLoad) this.finishLoad();
    }
    finishLoad() {
      if (this._destroyed || !this._pendingLoad) return;
      this._pendingLoad = false;
      this.webContents.emit("did-finish-load");
    }
    showInactive() {
      if (!this._destroyed && !stayHiddenOnShow) {
        this._visible = true;
        this.emit("show");
      }
    }
    hide() { this._visible = false; }
    destroy() { this._destroyed = true; this._visible = false; this.emit("closed"); }
  }
  return { MockWin, instances };
}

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

function createMultiSessionEnv({
  platform = "darwin",
  multiSessionDirectUiEnabled = true,
  backendSupportsConcurrent = true,
  initialEnabled = true,
  hudAutoHideMs = 150,
  preemptStopGraceMs = 200,
  scopedHandler = null,
  omitBrowserWindow = false,
  overlayOpts = {},
} = {}) {
  let enabled = initialEnabled;
  let listenerHealthy = true;
  let faultListenerLost = false;
  let foregroundWin = { pid: 9000, window_id: 99000, app_name: "HumanApp", title: "Work" };
  let pointerTargetWin = { valid: true, pid: 9000, window_id: 99000 };
  let foregroundThrows = false;
  let emitBackendEvent = null;
  let sharedOsInputCalls = 0;
  let legacyCheckboxCalls = 0;
  let screenshotCalls = 0;
  let foregroundQueryCalls = 0;
  let pointerTargetQueryCalls = 0;
  let drainCalls = 0;
  let drainHook = null;
  let onActivateWatchHook = null;
  let nextWatchGen = 1;
  let activeWatchGen = 0;
  let signalSeq = 0;
  let watchActive = false;
  let overflowGen = 0;
  let overflowAtSeq = 0;
  const SIGNAL_RING_CAP = 64;
  let resolvedSignals = [];
  const overlayHwndUpdates = [];
  const cancelledOpIds = [];
  const inFlightOps = new Map();
  let maxConcurrentOps = 0;

  function normalizeMockSignalKind(rawKind) {
    const k = String(rawKind || "").trim().toLowerCase();
    if (k === "mouse_button" || k === "mouse") return "mouse_button";
    if (k === "mouse_scroll" || k === "scroll") return "mouse_scroll";
    if (k === "keyboard" || k === "key") return "keyboard";
    if (k === "modifier_flags" || k === "flags") return "modifier_flags";
    return null; // mouse_move / non-critical does NOT enter or overwrite critical takeover ring!
  }

  function pushMockCriticalSignal(rawKind, { hitWindow = null, fgWindow = null, eventTimeTargetProven = undefined } = {}) {
    const kind = normalizeMockSignalKind(rawKind);
    if (!kind) return 0;
    // Audit 34/35: when watch is OFF, hook NEVER allocates a sequence number!
    if (!watchActive || activeWatchGen === 0) return 0;
    signalSeq += 1;
    const isPtr = kind === "mouse_button" || kind === "mouse_scroll";
    const snapHit = isPtr
      ? (hitWindow ? { ...hitWindow } : (pointerTargetWin ? { ...pointerTargetWin } : { valid: false, ambiguous: true, pid: 0, window_id: 0 }))
      : null;
    const snapFg = fgWindow
      ? { ...fgWindow }
      : (foregroundWin ? { valid: true, ambiguous: false, pid: foregroundWin.pid, window_id: foregroundWin.window_id || 0 } : { valid: false, ambiguous: true, pid: 0, window_id: 0 });
    const proven = eventTimeTargetProven !== undefined
      ? Boolean(eventTimeTargetProven)
      : (isPtr
        ? Boolean(snapHit && snapHit.valid === true && snapHit.ambiguous !== true)
        : (platform === "win32" && Boolean(snapFg && snapFg.valid === true && snapFg.ambiguous !== true && Number(snapFg.pid) > 0)));
    resolvedSignals.push({
      seq: signalSeq,
      monitorGen: activeWatchGen,
      kind,
      eventTimeTargetProven: proven,
      hitWindow: snapHit,
      fgWindow: proven || isPtr
        ? snapFg
        : { valid: false, ambiguous: true, pid: 0, window_id: 0 },
    });
    if (resolvedSignals.length > SIGNAL_RING_CAP) {
      resolvedSignals.shift();
    }
    return signalSeq;
  }

  const { MockWin, instances } = makeMockOverlayClass(overlayOpts);
  const screen = makeFakeScreen();
  const powerMonitor = new EventEmitter();
  const ipcHandlers = new Map();

  const ctrl = createComputerUseController({
    platform,
    BrowserWindow: omitBrowserWindow ? undefined : MockWin,
    screen,
    powerMonitor,
    hudAutoHideMs,
    preemptStopGraceMs,
    screenshotComposeDelayMs: 5,
    experimentalDirectUiEnabled: false,
    multiSessionDirectUiEnabled,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => {
        if (Object.prototype.hasOwnProperty.call(p, "computerUseEnabled")) {
          enabled = Boolean(p.computerUseEnabled);
        }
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
          listenerHealthy,
          faultListenerLost,
          cooldownRemainingMs: 0,
          controlEpoch: 1,
          foregroundWindow: foregroundWin,
        }),
        startMonitor: async () => (listenerHealthy ? { ok: true, listenerHealthy: true } : { ok: false, errorCode: "input_listener_unavailable" }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => {
          foregroundQueryCalls += 1;
          if (foregroundThrows) throw new Error("fg_unavailable");
          return foregroundWin;
        },
        getPointerTargetWindow: async () => {
          pointerTargetQueryCalls += 1;
          return pointerTargetWin;
        },
        setClickThroughOverlayWindowIds: (ids) => {
          overlayHwndUpdates.push([...ids]);
        },
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        captureDisplay: async (d) => {
          screenshotCalls += 1;
          return { ok: true, base64: Buffer.from("png").toString("base64"), display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height };
        },
        moveMouse: async () => { sharedOsInputCalls += 1; return { ok: true }; },
        clickMouse: async () => { sharedOsInputCalls += 1; return { ok: true }; },
        dragMouse: async () => { sharedOsInputCalls += 1; return { ok: true }; },
        scrollMouse: async () => { sharedOsInputCalls += 1; return { ok: true }; },
        typeText: async () => { sharedOsInputCalls += 1; return { ok: true }; },
        pressKey: async () => { sharedOsInputCalls += 1; return { ok: true }; },
        setCheckboxState: async () => { legacyCheckboxCalls += 1; return { ok: true, dispatched: true, actualChecked: true }; },
        ...(backendSupportsConcurrent ? {
          supportsConcurrentDirectUi: () => true,
          setScopedTakeoverWatch: (active) => {
            if (active) {
              if (!watchActive || activeWatchGen === 0) {
                activeWatchGen = ++nextWatchGen;
                watchActive = true;
                signalSeq = 0;
                resolvedSignals = [];
                overflowGen = 0;
                overflowAtSeq = 0;
              }
            } else {
              watchActive = false;
              activeWatchGen = 0;
              nextWatchGen += 1;
              signalSeq = 0;
              resolvedSignals = [];
              overflowGen = 0;
              overflowAtSeq = 0;
            }
            return { ok: true, watchActive, monitorGen: activeWatchGen, latestSeq: signalSeq };
          },
          drainTakeoverSignals: async ({ afterSeq = 0, expectedMonitorGen = 0, activateWatch = false } = {}) => {
            drainCalls += 1;
            const doDrain = () => {
              let effectiveAfterSeq = afterSeq;
              if (activateWatch && (!watchActive || activeWatchGen === 0)) {
                activeWatchGen = ++nextWatchGen;
                watchActive = true;
                signalSeq = 0;
                resolvedSignals = [];
                overflowGen = 0;
                overflowAtSeq = 0;
                effectiveAfterSeq = 0;
                if (typeof onActivateWatchHook === "function") {
                  onActivateWatchHook({ monitorGen: activeWatchGen, pushSignal: pushMockCriticalSignal });
                }
              }
              if (!watchActive || activeWatchGen === 0) {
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
              const genMismatch = (expectedMonitorGen > 0 && expectedMonitorGen !== activeWatchGen) || effectiveAfterSeq > signalSeq;
              const overflowed = !genMismatch && (
                (overflowGen === activeWatchGen && overflowAtSeq > effectiveAfterSeq) ||
                (resolvedSignals.length > 0 && resolvedSignals[0].seq > effectiveAfterSeq + 1) ||
                (resolvedSignals.length === 0 && signalSeq > effectiveAfterSeq)
              );
              const out = (!genMismatch && !overflowed)
                ? resolvedSignals.filter((s) => s.monitorGen === activeWatchGen && s.seq > effectiveAfterSeq)
                : [];
              const nextSeq = out.length > 0 ? out[out.length - 1].seq : effectiveAfterSeq;
              return {
                ok: true,
                monitorGen: activeWatchGen,
                nextSeq,
                latestSeq: signalSeq,
                overflowed,
                monitorGenMismatch: genMismatch,
                signals: out,
              };
            };
            if (typeof drainHook === "function") {
              return drainHook({ afterSeq, expectedMonitorGen, activateWatch, doDrain });
            }
            return doDrain();
          },
          cancelScopedDirectUi: async (opId, reason) => {
            cancelledOpIds.push({ opId, reason });
            const entry = inFlightOps.get(opId);
            if (entry && entry.onCancel) entry.onCancel(reason);
            return { ok: true, matched: Boolean(entry) };
          },
          setScopedCheckboxState: async (payload) => {
            const entry = { payload, onCancel: null };
            inFlightOps.set(payload.operationId, entry);
            if (inFlightOps.size > maxConcurrentOps) maxConcurrentOps = inFlightOps.size;
            try {
              if (typeof scopedHandler === "function") {
                return await scopedHandler(payload, entry);
              }
              return {
                ok: true,
                dispatched: true,
                changed: true,
                actualChecked: payload.targetChecked,
                outcomeState: "verified",
                pointerObservation: makeZeroPtrObs(),
              };
            } finally {
              inFlightOps.delete(payload.operationId);
            }
          },
        } : {}),
        destroy: () => {},
      };
    },
  });

  ctrl.registerIpcHandlers({ handle: (ch, fn) => ipcHandlers.set(ch, fn) });

  return {
    ctrl,
    screen,
    powerMonitor,
    instances,
    ipcHandlers,
    getEnabled: () => enabled,
    setForegroundPid: (pid, windowId = pid ? pid * 10 : 0) => {
      foregroundWin = pid ? { pid, window_id: windowId, app_name: "App", title: "Win" } : null;
    },
    setForegroundWin: (win) => { foregroundWin = win; },
    setPointerTargetWin: (win) => { pointerTargetWin = win; },
    setForegroundThrows: (v) => { foregroundThrows = Boolean(v); },
    getForegroundQueryCalls: () => foregroundQueryCalls,
    getPointerTargetQueryCalls: () => pointerTargetQueryCalls,
    getDrainCalls: () => drainCalls,
    setDrainHook: (fn) => { drainHook = fn; },
    setOnActivateWatchHook: (fn) => { onActivateWatchHook = fn; },
    getSignalSeq: () => signalSeq,
    getActiveWatchGen: () => activeWatchGen,
    bumpMonitorGen: () => {
      activeWatchGen = ++nextWatchGen;
      signalSeq = 0;
      resolvedSignals = [];
      return activeWatchGen;
    },
    triggerOverflow: () => {
      if (activeWatchGen === 0) return 0;
      signalSeq += 1;
      overflowGen = activeWatchGen;
      overflowAtSeq = signalSeq;
      return signalSeq;
    },
    enqueueCriticalSignalOnly: (kind, opts = {}) => pushMockCriticalSignal(kind, opts),
    overlayHwndUpdates,
    getSharedOsInputCalls: () => sharedOsInputCalls,
    getLegacyCheckboxCalls: () => legacyCheckboxCalls,
    getScreenshotCalls: () => screenshotCalls,
    getMaxConcurrentOps: () => maxConcurrentOps,
    cancelledOpIds,
    inFlightOps,
    triggerEvent: (ev, signalOpts = {}) => {
      if (ev.event === "listener_fault") {
        faultListenerLost = true;
        listenerHealthy = false;
        watchActive = false;
        activeWatchGen = 0;
        nextWatchGen += 1;
      } else if (ev.event === "user_preempted") {
        pushMockCriticalSignal(ev.preemptKind, signalOpts);
      }
      emitBackendEvent?.(ev);
    },
  };
}

for (const platform of ["darwin", "win32"]) {
  test(`[${platform}] True overlapping 3-session multi-window Direct-UI execution with zero OS mouse/key fallback and ref-counted HUD`, async () => {
    const waiters = new Map();
    const env = createMultiSessionEnv({
      platform,
      scopedHandler: (payload) => new Promise((resolve) => {
        waiters.set(payload.pid, () => resolve({
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: payload.targetChecked,
          outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });

    try {
      const targetFor = (pid, id) => ({
        pid,
        window_title: `Target-${id}`,
        window_identifier: `win-${id}`,
        ...(platform === "win32" ? { window_native_handle: 1000 + pid } : {}),
        allowed_element_identifiers: [`chk-${id}`],
      });
      const ownerA = { account_id: "acct-1", conversation_id: "conv-A" };
      const ownerB = { account_id: "acct-1", conversation_id: "conv-B" };
      const ownerC = { account_id: "acct-2", conversation_id: "conv-C" };

      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: targetFor(5001, "A") });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: targetFor(5002, "B") });
      const bC = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerC, target: targetFor(5003, "C") });
      assert.equal(bA.ok, true);
      assert.equal(bB.ok, true);
      assert.equal(bC.ok, true);

      // Launch all 3 distinct-window Direct-UI actions simultaneously!
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...targetFor(5001, "A"), element_identifier: "chk-A" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: ownerA, bindingId: bA.binding_id, taskId: "t-A" });

      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...targetFor(5002, "B"), element_identifier: "chk-B" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: ownerB, bindingId: bB.binding_id, taskId: "t-B" });

      const pC = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...targetFor(5003, "C"), element_identifier: "chk-C" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bC.session_frame_generation,
      }, { sessionOwner: ownerC, bindingId: bC.binding_id, taskId: "t-C" });

      await sleep(20);
      // TRUE OVERLAP PROOF: all 3 ops are simultaneously inside native backend!
      assert.equal(env.getMaxConcurrentOps(), 3, "all 3 distinct-window sessions must genuinely overlap");
      assert.equal(waiters.size, 3);
      assert.equal(env.ctrl.getHudObservationInternal().window_visible, true);

      // While independent Direct-UI ops are active:
      // 1) Shared v2 mouse_click stays exclusive -> control_busy
      const v2Blocked = await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 10, y: 10 });
      assert.equal(v2Blocked.ok, false);
      assert.equal(v2Blocked.errorCode, "control_busy");

      // 2) Screenshot cannot prematurely hide HUD -> control_busy
      const shotBlocked = await env.ctrl.execCommand("screenshot", {});
      assert.equal(shotBlocked.ok, false);
      assert.equal(shotBlocked.errorCode, "control_busy");
      assert.equal(env.getScreenshotCalls(), 0);

      // 3) Human typing/moving mouse in UNRELATED app (PID 9000) does NOT kill any of the 3 sessions or hide HUD!
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 });
      await sleep(15);
      assert.equal(env.cancelledOpIds.length, 0, "unrelated-window physical input must NOT cancel scoped Direct-UI ops");
      assert.equal(env.ctrl.getHudObservationInternal().window_visible, true, "HUD must stay visible while scoped ops remain active");

      // Complete Conv A first -> HUD MUST remain visible because Conv B & Conv C are still running!
      waiters.get(5001)();
      const resA = await pA;
      assert.equal(resA.ok, true);
      assert.equal(resA.dispatched, true);
      assert.notEqual(resA.session_frame_generation, bA.session_frame_generation);
      await sleep(20);
      assert.equal(env.ctrl.getHudObservationInternal().window_visible, true, "Conv A finishing must NOT hide HUD while B/C run");

      // Complete Conv B & C
      waiters.get(5002)();
      waiters.get(5003)();
      const [resB, resC] = await Promise.all([pB, pC]);
      assert.equal(resB.ok, true);
      assert.equal(resC.ok, true);

      // Zero OS shared mouse/keyboard fallback & zero legacy exclusive checkbox calls!
      assert.equal(env.getSharedOsInputCalls(), 0);
      assert.equal(env.getLegacyCheckboxCalls(), 0);

      // Snapshot never leaks raw account_id or conversation_id
      const snapStr = JSON.stringify({
        state: env.ctrl.getStateSnapshot(),
        scoped: env.ctrl.getScopedDirectUiSnapshotInternal(),
      });
      assert.equal(snapStr.includes("acct-1"), false);
      assert.equal(snapStr.includes("conv-A"), false);
      assert.equal(snapStr.includes("conv-B"), false);
    } finally {
      env.ctrl.destroy();
    }
  });
}

test("Security boundaries: default-OFF, forged/cross-account owner, cross-session frame gen, same-target conflict, unpinned element, and HTTP /exec isolation", async () => {
  // 1. Default OFF refuses bind & execute
  const defaultOff = createMultiSessionEnv({ multiSessionDirectUiEnabled: false });
  try {
    const rBind = defaultOff.ctrl.bindTrustedDirectUiSession({
      sessionOwner: { account_id: "u1", conversation_id: "c1" },
      target: { pid: 5001, window_title: "W1" },
    });
    assert.equal(rBind.ok, false);
    assert.equal(rBind.errorCode, "multi_session_direct_ui_disabled");
  } finally {
    defaultOff.ctrl.destroy();
  }

  // 2. Owner isolation, cross-frame, same-target conflict, unpinned element, HTTP /exec cannot enter direct-UI
  const env = createMultiSessionEnv({ platform: "darwin", multiSessionDirectUiEnabled: true });
  const info = await env.ctrl.startBridgeServer();
  try {
    const ownerA = { account_id: "acct-secret-1", conversation_id: "conv-secret-A" };
    const ownerB = { account_id: "acct-secret-1", conversation_id: "conv-secret-B" };
    const otherAcctSameConv = { account_id: "acct-secret-2", conversation_id: "conv-secret-A" };

    const targetA = { pid: 5001, window_title: "TargetA", window_identifier: "wA", allowed_element_identifiers: ["cb-ok"] };
    const targetB = { pid: 5002, window_title: "TargetB", window_identifier: "wB", allowed_element_identifiers: ["cb-b"] };

    // Missing/partial owner refused
    assert.equal(env.ctrl.bindTrustedDirectUiSession({ sessionOwner: { conversation_id: "only-conv" }, target: targetA }).errorCode, "session_owner_required");
    assert.equal(env.ctrl.bindTrustedDirectUiSession({ sessionOwner: null, target: targetA }).errorCode, "session_owner_required");

    const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: targetA });
    const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: targetB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);

    // Same-target conflict refused without leaking ownerA's IDs!
    const conflict = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: targetA });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.errorCode, "target_window_conflict");
    assert.equal(String(conflict.error || "").includes("acct-secret-1"), false);
    assert.equal(String(conflict.error || "").includes("conv-secret-A"), false);

    // Forged cross-account & cross-conversation owner using bA.binding_id refused!
    const crossAcct = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...targetA, element_identifier: "cb-ok" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: otherAcctSameConv, bindingId: bA.binding_id });
    assert.equal(crossAcct.ok, false);
    assert.equal(crossAcct.errorCode, "session_owner_mismatch");

    const crossConv = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...targetA, element_identifier: "cb-ok" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: ownerB, bindingId: bA.binding_id });
    assert.equal(crossConv.ok, false);
    assert.equal(crossConv.errorCode, "session_owner_mismatch");

    // Cross-session frame generation refused!
    const crossFrame = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...targetA, element_identifier: "cb-ok" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bB.session_frame_generation,
    }, { sessionOwner: ownerA, bindingId: bA.binding_id });
    assert.equal(crossFrame.ok, false);
    assert.equal(crossFrame.errorCode, "stale_frame_generation");

    // Unpinned element outside allowed_element_identifiers refused!
    const unpinnedEl = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...targetA, element_identifier: "cb-evil" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: ownerA, bindingId: bA.binding_id });
    assert.equal(unpinnedEl.ok, false);
    assert.equal(unpinnedEl.errorCode, "target_mismatch");

    // HTTP /exec MUST NOT expose experimental checkbox or scoped direct-UI, and legacy requests without owner still work!
    const httpCheckbox = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: {
        command: "experimental_set_checkbox",
        args: { target: targetA },
        session_owner: ownerA,
      },
    });
    assert.equal(httpCheckbox.body.result.ok, false);
    assert.equal(httpCheckbox.body.result.errorCode, "unknown_command");

    const httpLegacy = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: { command: "screen_info", args: {} },
    });
    assert.equal(httpLegacy.body.result.ok, true);
    assert.equal(env.getSharedOsInputCalls(), 0);
  } finally {
    env.ctrl.destroy();
  }
});

test("Human same-window priority, fail-closed unknown foreground, single-session cancel vs global stop, and timeout undrained lock + late reply drop", async () => {
  const opResolvers = new Map();
  const env = createMultiSessionEnv({
    platform: "darwin",
    scopedHandler: (payload, entry) => new Promise((resolve) => {
      entry.onCancel = (reason) => {
        if (payload.pid === 5099) return; // simulate stuck/slow native op for timeout drain test!
        resolve({
          ok: false,
          errorCode: reason === "human_window_priority" ? "human_window_priority" : "cancelled",
          dispatched: false,
          changed: false,
          actualChecked: null,
          outcomeState: "rejected_before_dispatch",
          sideEffectPossible: false,
          retrySafe: true,
        });
      };
      opResolvers.set(payload.operationId, resolve);
    }),
  });

  try {
    const ownerA = { account_id: "u1", conversation_id: "cA" };
    const ownerB = { account_id: "u1", conversation_id: "cB" };
    const ownerStuck = { account_id: "u1", conversation_id: "cStuck" };
    const tA = { pid: 5001, window_title: "WinA" };
    const tB = { pid: 5002, window_title: "WinB" };
    const tStuck = { pid: 5099, window_title: "WinStuck" };

    const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: tA });
    const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: tB });
    const bS = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerStuck, target: tStuck });

    // 1. Pre-dispatch human same-window priority: human focused in WinA (5001) rejects Conv A, while Conv B (5002) proceeds!
    env.setForegroundPid(5001);
    const rejHumanA = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tA, element_identifier: "cbA" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: ownerA, bindingId: bA.binding_id });
    assert.equal(rejHumanA.ok, false);
    assert.equal(rejHumanA.errorCode, "human_window_priority");

    // 2. Fail-closed when live foreground unavailable
    env.setForegroundThrows(true);
    const rejFgUnknown = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tB, element_identifier: "cbB" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bB.session_frame_generation,
    }, { sessionOwner: ownerB, bindingId: bB.binding_id });
    assert.equal(rejFgUnknown.ok, false);
    assert.equal(rejFgUnknown.errorCode, "foreground_window_unavailable");
    env.setForegroundThrows(false);
    env.setForegroundPid(9000);

    // 3. In-flight human preemption on WinA aborts ONLY Conv A, leaving Conv B running!
    const pA = env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tA, element_identifier: "cbA" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: ownerA, bindingId: bA.binding_id, taskId: "ta1" });
    const pB = env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tB, element_identifier: "cbB" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bB.session_frame_generation,
    }, { sessionOwner: ownerB, bindingId: bB.binding_id, taskId: "tb1" });
    await sleep(15);

    env.setForegroundPid(5001); // Human switches into WinA
    env.triggerEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 });
    const rA = await pA;
    assert.equal(rA.ok, false);
    assert.equal(rA.errorCode, "human_window_priority");
    assert.equal(env.inFlightOps.size, 1, "Conv B must remain running untouched");

    // 4. Single-session cancel cancels ONLY Conv B without touching Conv A or global emergency
    env.setForegroundPid(9000);
    await env.ctrl.cancelScopedDirectUiSession({ sessionOwner: ownerB, bindingId: bB.binding_id, reason: "single_cancel" });
    const rB = await pB;
    assert.equal(rB.ok, false);
    assert.equal(rB.errorCode, "cancelled");

    // 5. Timeout undrained lock + late reply drop: WinStuck stays locked until settled, while WinA still works!
    const bSFresh = env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tStuck, element_identifier: "cbS" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bS.session_frame_generation,
      timeout_ms: 200,
    }, { sessionOwner: ownerStuck, bindingId: bS.binding_id, taskId: "ts1" });
    const rStuckTimeout = await bSFresh;
    assert.equal(rStuckTimeout.ok, false);
    assert.equal(rStuckTimeout.errorCode, "outcome_unknown");
    assert.equal(rStuckTimeout.dispatched, true);
    assert.equal(rStuckTimeout.retry_safe, false);

    // Target WinStuck is STILL locked (draining) -> retry refused with control_busy!
    const retryWhileDraining = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tStuck, element_identifier: "cbS" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: rStuckTimeout.session_frame_generation,
    }, { sessionOwner: ownerStuck, bindingId: bS.binding_id });
    assert.equal(retryWhileDraining.ok, false);
    assert.equal(retryWhileDraining.errorCode, "control_busy");

    // Meanwhile WinA (different window!) STILL starts cleanly while WinStuck is draining!
    const pA2 = env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...tA, element_identifier: "cbA" },
      expected_checked: false, target_checked: true,
      expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: ownerA, bindingId: bA.binding_id, taskId: "ta2" });
    await sleep(15);
    // Global lock-screen cancels active WinA immediately!
    env.powerMonitor.emit("lock-screen");
    const rA2 = await pA2;
    assert.equal(rA2.ok, false);
    assert.equal(rA2.errorCode, "cancelled");
    assert.equal(env.ctrl.getHudObservationInternal().window_visible, false);

    // Late native reply arrives for WinStuck -> dropped cleanly and unlocks WinStuck!
    const stuckResolver = opResolvers.get(rStuckTimeout.operation_id);
    assert.ok(stuckResolver);
    stuckResolver({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() });
    await sleep(15);
    assert.equal(env.ctrl.getScopedDirectUiSnapshotInternal().draining_targets_count, 0);
  } finally {
    env.ctrl.destroy();
  }
});

test("macOS & Windows JS adapters: real concurrent multi-window dispatch, per-op cancel isolation, and fail-closed legacy capability rejection", async () => {
  // 1. macOS adapter: legacy addon lacking setScopedCheckboxState fails closed
  {
    const legacyMac = createMacosComputerUseBackend({
      systemPreferences: { isTrustedAccessibilityClient: () => true },
      loadAddon: () => {
        const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true, faultListenerLost: false });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
          cancelActive: () => ({ ok: true, releasedInputs: [] }),
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        };
      },
    });
    try {
      assert.equal(legacyMac.supportsConcurrentDirectUi(), false);
      const r = await legacyMac.setScopedCheckboxState({
        operationId: "op1", targetKey: "pid:1|w1", pid: 1, window_title: "W1", element_identifier: "e1",
        expectedChecked: false, targetChecked: true,
      });
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, "independent_direct_ui_unsupported");
    } finally {
      legacyMac.destroy();
    }
  }

  // 2. macOS adapter: concurrent distinct targets genuinely overlap, same target rejected control_busy, cancelScopedDirectUi isolated
  {
    const resolvers = new Map();
    const cancelledOps = [];
    let maxInFlight = 0;
    const mac = createMacosComputerUseBackend({
      systemPreferences: { isTrustedAccessibilityClient: () => true },
      loadAddon: () => {
        const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true, faultListenerLost: false });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
          cancelActive: () => ({ ok: true, releasedInputs: [] }),
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
          readMonotonicUptimeRawNs: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000" }),
          setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen: 1, latestSeq: 0 }),
          drainTakeoverSignals: (afterSeq = 0, expectedGen = 0) => ({
            ok: true, monitorGen: 1, nextSeq: afterSeq, latestSeq: afterSeq,
            overflowed: false, monitorGenMismatch: expectedGen > 0 && expectedGen !== 1, signals: [],
          }),
          cancelScopedDirectUi: (opId) => {
            cancelledOps.push(opId);
            return { ok: true, matched: resolvers.has(opId) };
          },
          setScopedCheckboxState: (args) => new Promise((resolve) => {
            resolvers.set(args.operationId, resolve);
            if (resolvers.size > maxInFlight) maxInFlight = resolvers.size;
          }),
        };
      },
    });
    try {
      assert.equal(mac.supportsConcurrentDirectUi(), true);
      const p1 = mac.setScopedCheckboxState({
        operationId: "m1", targetKey: "pid:10|w1", pid: 10, window_title: "W1", element_identifier: "e1",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: 0, baselineMonitorGen: 1,
      });
      const p2 = mac.setScopedCheckboxState({
        operationId: "m2", targetKey: "pid:20|w2", pid: 20, window_title: "W2", element_identifier: "e2",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: 0, baselineMonitorGen: 1,
      });
      const pSame = await mac.setScopedCheckboxState({
        operationId: "m3", targetKey: "pid:10|w1", pid: 10, window_title: "W1", element_identifier: "e1",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: 0, baselineMonitorGen: 1,
      });
      assert.equal(pSame.ok, false);
      assert.equal(pSame.errorCode, "control_busy");
      assert.equal(maxInFlight, 2);

      mac.cancelScopedDirectUi("m1", "single");
      assert.deepEqual(cancelledOps, ["m1"]);
      resolvers.get("m1")({ ok: false, errorCode: "cancelled", dispatched: false, pointerObservation: makeZeroPtrObs() });
      resolvers.get("m2")({ ok: true, dispatched: true, changed: true, actualChecked: true, pointerObservation: makeZeroPtrObs() });
      assert.equal((await p1).errorCode, "cancelled");
      assert.equal((await p2).ok, true);
    } finally {
      mac.destroy();
    }
  }

  // 3. Windows adapter: daemon NDJSON concurrent out-of-order set-scoped-checkbox-b64 + isolated cancel-scoped-op
  {
    const written = [];
    class MockWinDaemon extends EventEmitter {
      constructor() {
        super();
        this.killed = false;
        this.stdout = new EventEmitter();
        this.stderr = new EventEmitter();
        this.stdin = {
          write: (chunk) => {
            written.push(String(chunk));
            for (const line of String(chunk).split("\n")) {
              if (!line.trim()) continue;
              const parts = line.split("\t");
              const reqId = parts[0];
              const cmd = parts[1];
              if (cmd === "cancel-scoped-op") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, matched: true } })}\n`));
              } else if (cmd === "status") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, listenerHealthy: true, inputDesktopAccessible: true, monitorGen: 1, scopedTakeoverSignalsSupported: true } })}\n`));
              } else if (cmd === "drain-takeover-signals") {
                const afterSeq = Number(parts[2] || 0);
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, monitorGen: 1, nextSeq: afterSeq, latestSeq: afterSeq, overflowed: false, monitorGenMismatch: false, signals: [] } })}\n`));
              } else if (cmd === "set-scoped-watch" || cmd === "set-overlay-hwnds") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true } })}\n`));
              } else if (cmd === "set-scoped-checkbox-b64") {
                this._pendingScoped = this._pendingScoped || [];
                this._pendingScoped.push({ reqId, b64: parts[2] });
              }
            }
          },
          end: () => {},
        };
      }
      kill() { this.killed = true; this.emit("exit", 0); }
    }
    let procRef = null;
    const win = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => {
        procRef = new MockWinDaemon();
        setImmediate(() => procRef.stdout.emit("data", `${JSON.stringify({ event: "ready", status: { ok: true, hooksOk: true, listenerHealthy: true, inputDesktopAccessible: true, monitorGen: 1, scopedTakeoverSignalsSupported: true } })}\n`));
        return procRef;
      },
    });
    try {
      await win.startMonitor({ explicitReset: true });
      assert.equal(win.supportsConcurrentDirectUi(), true);
      const initDrain = await win.drainTakeoverSignals({ afterSeq: 0, expectedMonitorGen: 0, activateWatch: true });
      assert.equal(initDrain.ok, true);
      const w1 = win.setScopedCheckboxState({
        operationId: "win-op-1", targetKey: "pid:101|hwnd:11", pid: 101, window_native_handle: 11, element_identifier: "2001",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: initDrain.nextSeq, baselineMonitorGen: initDrain.monitorGen,
      });
      const w2 = win.setScopedCheckboxState({
        operationId: "win-op-2", targetKey: "pid:102|hwnd:22", pid: 102, window_native_handle: 22, element_identifier: "2002",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: initDrain.nextSeq, baselineMonitorGen: initDrain.monitorGen,
      });
      await sleep(15);
      assert.equal(procRef._pendingScoped.length, 2, "Windows daemon must receive both scoped ops concurrently");

      // Cancel only win-op-1 -> writes cancel-scoped-op (NOT global cancel!)
      await win.cancelScopedDirectUi("win-op-1", "single");
      assert.ok(written.some((w) => w.includes("\tcancel-scoped-op\twin-op-1")));
      assert.equal(written.some((w) => w.includes("\tcancel\n")), false);

      // Resolve w2 BEFORE w1 (out-of-order concurrent completion!)
      const [item1, item2] = procRef._pendingScoped;
      procRef.stdout.emit("data", `${JSON.stringify({ id: item2.reqId, result: { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() } })}\n`);
      procRef.stdout.emit("data", `${JSON.stringify({ id: item1.reqId, result: { ok: false, errorCode: "cancelled", dispatched: false, changed: false, outcomeState: "rejected_before_dispatch", pointerObservation: makeZeroPtrObs() } })}\n`);

      assert.equal((await w2).ok, true);
      assert.equal((await w1).errorCode, "cancelled");
    } finally {
      win.destroy();
    }
  }
});

test("Round-62 Blocker 1 & Audit #2: same-PID two-window precision, title-alias conflict rejection, background pointer hit-test, and unknown pointer fail-closed", async () => {
  // 1. Unit checks: same PID + same window_identifier + DIFFERENT window_title MUST conflict (no alias bypass!)
  assert.equal(
    targetsPotentiallyOverlap(
      { pid: 5001, window_id: 0, window_identifier: "win-1", window_title: "Doc v1", canonical_target_key: "pid:5001|wid:win-1|wtitle:Doc v1" },
      { pid: 5001, window_id: 0, window_identifier: "win-1", window_title: "Doc v2", canonical_target_key: "pid:5001|wid:win-1|wtitle:Doc v2" },
    ),
    true,
    "same PID + same identifier with renamed title MUST conservatively conflict",
  );
  // Same PID without stable positive window_ids MUST conservatively conflict even with different titles
  assert.equal(
    targetsPotentiallyOverlap(
      { pid: 5001, window_id: 0, window_identifier: "a", window_title: "A", canonical_target_key: "pid:5001|wid:a|wtitle:A" },
      { pid: 5001, window_id: 0, window_identifier: "b", window_title: "B", canonical_target_key: "pid:5001|wid:b|wtitle:B" },
    ),
    true,
    "same PID without distinct positive window_id MUST conservatively conflict",
  );
  // Same PID WITH two provably distinct positive window_ids (HWND / CGWindowID) -> distinct!
  assert.equal(
    targetsPotentiallyOverlap(
      { pid: 5001, window_id: 1001, window_identifier: "a", window_title: "A", canonical_target_key: "pid:5001|wid_num:1001|wid:a" },
      { pid: 5001, window_id: 1002, window_identifier: "b", window_title: "B", canonical_target_key: "pid:5001|wid_num:1002|wid:b" },
    ),
    false,
  );
  // Window collision classifier: same PID + distinct positive window_id -> distinct; missing window_id -> ambiguous_same_pid
  assert.equal(classifyHumanWindowCollision({ pid: 5001, window_id: 1001 }, { valid: true, pid: 5001, window_id: 1002 }), "distinct");
  assert.equal(classifyHumanWindowCollision({ pid: 5001, window_id: 1001 }, { valid: true, pid: 5001, window_id: 1001 }), "same_window");
  assert.equal(classifyHumanWindowCollision({ pid: 5001, window_id: 1001 }, { valid: true, pid: 5001, window_id: 0 }), "ambiguous_same_pid");
  assert.equal(classifyHumanWindowCollision({ pid: 5001, window_id: 0 }, { valid: true, pid: 5001, window_id: 1002 }), "ambiguous_same_pid");

  // 2. End-to-end controller test: same PID 5001 with two distinct window_ids (1001 vs 1002)
  const resolvers = new Map();
  const env = createMultiSessionEnv({
    platform: "win32",
    scopedHandler: (payload, entry) => new Promise((resolve) => {
      entry.onCancel = (reason) => resolve({
        ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
        outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
      });
      resolvers.set(payload.window_native_handle || payload.window_id, () => resolve({
        ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
        pointerObservation: makeZeroPtrObs(),
      }));
    }),
  });
  try {
    const ownerA = { account_id: "u1", conversation_id: "cA" };
    const ownerB = { account_id: "u1", conversation_id: "cB" };
    const wA = { pid: 5001, window_native_handle: 1001, window_identifier: "wA", window_title: "WinA" };
    const wB = { pid: 5001, window_native_handle: 1002, window_identifier: "wB", window_title: "WinB" };

    const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: wA });
    const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: wB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);

    // Human focuses same PID 5001, window 1001 -> ONLY Conv A blocked, Conv B (same PID, window 1002) succeeds!
    env.setForegroundWin({ pid: 5001, window_id: 1001, app_name: "SameProc", title: "WinA" });
    env.setPointerTargetWin({ valid: true, pid: 5001, window_id: 1001 });
    const rHumanA = await env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...wA, element_identifier: "cbA" },
      expected_checked: false, target_checked: true, expected_frame_generation: bA.session_frame_generation,
    }, { sessionOwner: ownerA, bindingId: bA.binding_id });
    assert.equal(rHumanA.ok, false);
    assert.equal(rHumanA.errorCode, "human_window_priority");

    // Start Conv B while human is focused on same-PID window 1001 -> allowed because HWND 1002 != 1001!
    const pB = env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...wB, element_identifier: "cbB" },
      expected_checked: false, target_checked: true, expected_frame_generation: bB.session_frame_generation,
    }, { sessionOwner: ownerB, bindingId: bB.binding_id });
    await sleep(15);
    assert.ok(resolvers.has(1002), "same-PID distinct HWND 1002 must proceed while human uses HWND 1001");

    // Background pointer click/scroll on window 1002 (while foreground is STILL 1001!) -> MUST abort Conv B!
    env.setPointerTargetWin({ valid: true, pid: 5001, window_id: 1002 });
    env.triggerEvent({ event: "user_preempted", preemptKind: "scroll", retryAfterMs: 1500 });
    const rB = await pB;
    assert.equal(rB.ok, false);
    assert.equal(rB.errorCode, "human_window_priority");
    // Last active op asynchronously preempted -> MUST preserve in-place Emergency Stop grace!
    const obsGrace = env.ctrl.getHudObservationInternal();
    assert.equal(obsGrace.hud_mode, "preempt_grace", "last preempted scoped op must preserve in-place stop grace");
    assert.equal(obsGrace.stop_window_visible, true, "stop button must stay visible in place during grace");
    assert.equal(obsGrace.border_window_visible, false, "active border must hide immediately on preemption");

    // Unknown/ambiguous pointer window on pointer event -> conservative fail-closed abort!
    env.setForegroundWin({ pid: 9000, window_id: 99000, app_name: "Human", title: "Work" });
    env.setPointerTargetWin({ valid: false, ambiguous: true, pid: 0, window_id: 0 });
    const pB2 = env.ctrl.executeScopedDirectUiCheckbox({
      target: { ...wB, element_identifier: "cbB" },
      expected_checked: false, target_checked: true, expected_frame_generation: bB.session_frame_generation,
    }, { sessionOwner: ownerB, bindingId: bB.binding_id });
    await sleep(15);
    // Keyboard in unrelated foreground app does NOT abort even if pointer target is unknown
    env.triggerEvent({ event: "user_preempted", preemptKind: "keyboard", retryAfterMs: 1500 });
    await sleep(15);
    assert.equal(env.inFlightOps.size, 1, "unrelated keyboard must not fail on pointer hit-test");
    // Pointer event with unknown/ambiguous window MUST conservatively abort!
    env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });
    const rB2 = await pB2;
    assert.equal(rB2.ok, false);
    assert.equal(rB2.errorCode, "pointer_target_window_unknown");
    assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
  } finally {
    env.ctrl.destroy();
  }
});

test("Round-62 Blocker 2: onDisplayChanged, disable, lock, fault, and disconnect invalidate ALL bindings (including idle) and block late re-light", async () => {
  const triggers = [
    { name: "display_changed", fire: (env) => env.screen.emit("display-metrics-changed") },
    { name: "disabled", fire: (env) => env.ctrl.setEnabled(false) },
    { name: "session_locked", fire: (env) => env.powerMonitor.emit("lock-screen") },
    { name: "listener_fault", fire: (env) => env.triggerEvent({ event: "listener_fault", errorCode: "input_listener_unavailable" }) },
    { name: "ws_disconnected", fire: (env) => { void env.ctrl.cancelActiveInput("", "ws_disconnected"); } },
  ];

  for (const tr of triggers) {
    let resolveInFlight = null;
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = () => {}; // Simulate slow/late reply arriving AFTER global invalidation!
        resolveInFlight = () => resolve({
          ok: false, errorCode: "outcome_unknown", dispatched: true, changed: null, actualChecked: null,
          outcomeState: "unknown", sideEffectPossible: true, retrySafe: false,
        });
      }),
    });
    try {
      const ownerActive = { account_id: "u1", conversation_id: "cAct" };
      const ownerIdle = { account_id: "u1", conversation_id: "cIdle" };
      const bAct = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerActive, target: { pid: 5001, window_number: 11, window_title: "Act" } });
      const bIdle = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerIdle, target: { pid: 5002, window_number: 22, window_title: "Idle" } });
      assert.equal(bAct.ok, true);
      assert.equal(bIdle.ok, true);

      const pAct = env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5001, window_number: 11, window_title: "Act", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: bAct.session_frame_generation,
      }, { sessionOwner: ownerActive, bindingId: bAct.binding_id });
      await sleep(15);

      // Fire global invalidation trigger
      tr.fire(env);
      await sleep(10);

      // 1) Active op must have received cancel signal
      assert.ok(env.cancelledOpIds.length >= 1, `${tr.name}: active scoped op must be cancelled`);
      // 2) Active bindings count immediately 0 (including idle binding!)
      assert.equal(env.ctrl.getScopedDirectUiSnapshotInternal().active_bindings_count, 0, `${tr.name}: all bindings including idle must be invalidated`);
      // 3) Re-enable if disabled, then try using OLD idle binding -> MUST be rejected with session_binding_invalidated!
      if (tr.name === "disabled") env.ctrl.setEnabled(true);
      const rOldIdle = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5002, window_number: 22, window_title: "Idle", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: bIdle.session_frame_generation,
      }, { sessionOwner: ownerIdle, bindingId: bIdle.binding_id });
      assert.equal(rOldIdle.ok, false);
      assert.equal(rOldIdle.errorCode, "session_binding_invalidated", `${tr.name}: idle binding must be invalidated`);

      // 4) Late native uncertain reply arriving AFTER invalidation MUST NOT re-light HUD!
      resolveInFlight();
      await pAct;
      const obsAfterLate = env.ctrl.getHudObservationInternal();
      assert.equal(obsAfterLate.window_visible, false, `${tr.name}: late reply must NOT re-light HUD`);
      assert.equal(obsAfterLate.stop_window_visible, false, `${tr.name}: late reply must NOT re-light stop window`);
    } finally {
      env.ctrl.destroy();
    }
  }
});

test("Round-62 Blocker 3: pre-dispatch HUD emergency-stop readiness gate, abort while waiting for HUD, and cross-display conflict rejection", async () => {
  // 1. Missing BrowserWindow -> refused BEFORE native dispatch (zero silent dispatch!)
  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "darwin",
      omitBrowserWindow: true,
      scopedHandler: async () => { nativeCalls += 1; return { ok: true, dispatched: true, actualChecked: true }; },
    });
    try {
      const owner = { account_id: "u1", conversation_id: "c1" };
      const b = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target: { pid: 5001, window_title: "W1" } });
      const r = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5001, window_title: "W1", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: b.session_frame_generation,
      }, { sessionOwner: owner, bindingId: b.binding_id });
      assert.equal(r.ok, false);
      assert.equal(r.dispatched, false);
      assert.equal(r.errorCode, "hud_emergency_stop_unavailable");
      assert.equal(nativeCalls, 0);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 2. Stop window stays hidden -> refused BEFORE native dispatch
  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { stayHiddenOnShow: true },
      scopedHandler: async () => { nativeCalls += 1; return { ok: true, dispatched: true, actualChecked: true }; },
    });
    try {
      const owner = { account_id: "u1", conversation_id: "c1" };
      const b = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target: { pid: 5001, window_title: "W1" } });
      const r = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5001, window_title: "W1", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: b.session_frame_generation,
      }, { sessionOwner: owner, bindingId: b.binding_id });
      assert.equal(r.ok, false);
      assert.equal(r.dispatched, false);
      assert.equal(r.errorCode, "hud_emergency_stop_unavailable");
      assert.equal(nativeCalls, 0);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 3. Cold-load stop window: cancel arrives WHILE waiting for did-finish-load -> zero native dispatch!
  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "win32",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async () => { nativeCalls += 1; return { ok: true, dispatched: true, actualChecked: true }; },
    });
    try {
      const owner = { account_id: "u1", conversation_id: "c1" };
      const b = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target: { pid: 5001, window_native_handle: 111, window_title: "W1" } });
      const p = env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5001, window_native_handle: 111, window_title: "W1", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: b.session_frame_generation,
      }, { sessionOwner: owner, bindingId: b.binding_id });
      await sleep(15);
      assert.equal(nativeCalls, 0, "must wait for stopWindow did-finish-load before native dispatch");
      await env.ctrl.cancelScopedDirectUiSession({ sessionOwner: owner, bindingId: b.binding_id, reason: "cancel_during_hud_load" });
      for (const w of env.instances) w.finishLoad();
      const r = await p;
      assert.equal(r.ok, false);
      assert.equal(r.dispatched, false);
      assert.equal(r.errorCode, "cancelled");
      assert.equal(nativeCalls, 0, "cancelled while waiting for HUD must NEVER enter native dispatch");
    } finally {
      env.ctrl.destroy();
    }
  }

  // 4. Cross-display HUD conflict: Conv A active on display 1 -> Conv B on display 2 rejected hud_cross_display_conflict without moving Display 1's stop button!
  {
    let releaseA = null;
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: () => new Promise((resolve) => {
        releaseA = () => resolve({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() });
      }),
    });
    try {
      const ownerA = { account_id: "u1", conversation_id: "cA" };
      const ownerB = { account_id: "u1", conversation_id: "cB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: { pid: 5001, window_number: 11, window_title: "W1", display_id: "1" } });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: { pid: 5002, window_number: 22, window_title: "W2", display_id: "2" } });

      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5001, window_number: 11, window_title: "W1", element_identifier: "cb1" },
        expected_checked: false, target_checked: true, expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: ownerA, bindingId: bA.binding_id });
      await sleep(15);
      const stopWin = env.instances.find((w) => w.opts.title === "Flops AI 桌面控制停止");
      const stopBoundsBefore = { ...stopWin.bounds };

      const rB = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5002, window_number: 22, window_title: "W2", element_identifier: "cb2" },
        expected_checked: false, target_checked: true, expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: ownerB, bindingId: bB.binding_id });
      assert.equal(rB.ok, false);
      assert.equal(rB.dispatched, false);
      assert.equal(rB.errorCode, "hud_cross_display_conflict");
      assert.deepEqual(stopWin.bounds, stopBoundsBefore, "Display 1 emergency stop must NEVER be relocated");

      releaseA();
      assert.equal((await pA).ok, true);
    } finally {
      env.ctrl.destroy();
    }
  }
});

test("Round-62 Blocker 4 & Audit #1/#3/#4: early cancel before registration, Windows timeout drain lock, high-frequency coalescing, and native source invariants", async () => {
  // 1. macOS adapter: early cancelScopedDirectUi(opId) BEFORE setScopedCheckboxState(opId) -> zero native call!
  {
    let nativeCalls = 0;
    const mac = createMacosComputerUseBackend({
      systemPreferences: { isTrustedAccessibilityClient: () => true },
      loadAddon: () => {
        const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true, faultListenerLost: false });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
          cancelActive: () => ({ ok: true, releasedInputs: [] }),
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
          readMonotonicUptimeRawNs: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000" }),
          setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen: 1, latestSeq: 0 }),
          drainTakeoverSignals: () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, overflowed: false, monitorGenMismatch: false, signals: [] }),
          cancelScopedDirectUi: () => ({ ok: true, matched: false }),
          setScopedCheckboxState: () => { nativeCalls += 1; return Promise.resolve({ ok: true, dispatched: true, actualChecked: true }); },
        };
      },
    });
    try {
      mac.cancelScopedDirectUi("early-op-mac", "pre_cancel");
      const r = await mac.setScopedCheckboxState({
        operationId: "early-op-mac", targetKey: "pid:10|w1", pid: 10, window_title: "W1", element_identifier: "e1",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: 0, baselineMonitorGen: 1,
      });
      assert.equal(r.ok, false);
      assert.equal(r.dispatched, false);
      assert.equal(r.errorCode, "cancelled");
      assert.equal(nativeCalls, 0);
    } finally {
      mac.destroy();
    }
  }

  // 2. Windows adapter: early cancel BEFORE setScopedCheckboxState -> zero stdin write; AND timeout keeps target locked until daemon replies!
  {
    const written = [];
    const pendingByReq = new Map();
    class MockSlowWinDaemon extends EventEmitter {
      constructor() {
        super();
        this.killed = false;
        this.stdout = new EventEmitter();
        this.stderr = new EventEmitter();
        this.stdin = {
          write: (chunk) => {
            written.push(String(chunk));
            for (const line of String(chunk).split("\n")) {
              if (!line.trim()) continue;
              const parts = line.split("\t");
              const [reqId, cmd] = parts;
              if (cmd === "cancel-scoped-op") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, matched: true } })}\n`));
              } else if (cmd === "status") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, listenerHealthy: true, inputDesktopAccessible: true, monitorGen: 1, scopedTakeoverSignalsSupported: true } })}\n`));
              } else if (cmd === "drain-takeover-signals") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, overflowed: false, monitorGenMismatch: false, signals: [] } })}\n`));
              } else if (cmd === "set-scoped-watch" || cmd === "set-overlay-hwnds") {
                setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true } })}\n`));
              } else if (cmd === "set-scoped-checkbox-b64") {
                pendingByReq.set(reqId, parts[2]);
              }
            }
          },
          end: () => {},
        };
      }
      kill() { this.killed = true; this.emit("exit", 0); }
    }
    let procRef = null;
    const win = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => {
        procRef = new MockSlowWinDaemon();
        setImmediate(() => procRef.stdout.emit("data", `${JSON.stringify({ event: "ready", status: { ok: true, hooksOk: true, listenerHealthy: true, inputDesktopAccessible: true, monitorGen: 1, scopedTakeoverSignalsSupported: true } })}\n`));
        return procRef;
      },
    });
    try {
      await win.startMonitor({ explicitReset: true });
      const initDrain = await win.drainTakeoverSignals({ afterSeq: 0, expectedMonitorGen: 0, activateWatch: true });
      await win.cancelScopedDirectUi("early-win-op", "pre_cancel");
      const rEarly = await win.setScopedCheckboxState({
        operationId: "early-win-op", targetKey: "pid:201|hwnd:21", pid: 201, window_native_handle: 21, element_identifier: "2001",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: initDrain.nextSeq, baselineMonitorGen: initDrain.monitorGen,
      });
      assert.equal(rEarly.ok, false);
      assert.equal(rEarly.dispatched, false);
      assert.equal(rEarly.errorCode, "cancelled");
      assert.equal(pendingByReq.size, 0, "early-cancelled op must NOT be written to Windows daemon stdin");
    } finally {
      win.destroy();
    }
  }

  // 3. High-frequency physical input coalescing: burst of mouse_move + keyboard + mouse_button never drops pointer takeover
  {
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: (_payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
      }),
    });
    try {
      const owner = { account_id: "u1", conversation_id: "cBurst" };
      const b = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target: { pid: 5001, window_number: 55, window_title: "BurstWin" } });
      const p = env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5001, window_number: 55, window_title: "BurstWin", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: b.session_frame_generation,
      }, { sessionOwner: owner, bindingId: b.binding_id });
      await sleep(15);

      const drainBefore = env.getDrainCalls();
      // Fire 8 rapid unrelated mouse_move events, then switch pointer onto target window 55 followed by a keyboard event
      for (let i = 0; i < 8; i += 1) {
        env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 1500 });
      }
      env.setPointerTargetWin({ valid: true, pid: 5001, window_id: 55 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "keyboard", retryAfterMs: 1500 });

      const r = await p;
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, "human_window_priority", "coalescing must NEVER drop pointer takeover behind keyboard event");
      const drainCount = env.getDrainCalls() - drainBefore;
      assert.ok(drainCount <= 3, `burst of 10 events should coalesce to <=3 drain passes, got ${drainCount}`);
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
    } finally {
      env.ctrl.destroy();
    }
  }

  // 4. Native source safety invariants (macos.mm & windows.cc)
  const macSrc = fs.readFileSync(path.join(root, "native/computer-use/macos.mm"), "utf8");
  const winSrc = fs.readFileSync(path.join(root, "native/computer-use/windows.cc"), "utf8");

  // macos.mm: RunAxCheckboxWorkerCore must use thread-safe QueryFocusedWindowThreadSafe, NEVER AppKit QueryForegroundWindow()
  const macCoreStart = macSrc.indexOf("WorkerResult RunAxCheckboxWorkerCore(");
  const macCoreEnd = macSrc.indexOf("napi_value SetCheckboxState(", macCoreStart);
  const macCoreBody = macSrc.slice(macCoreStart, macCoreEnd);
  assert.ok(macCoreBody.includes("QueryFocusedWindowThreadSafe("), "macos.mm worker must use thread-safe AX focus query");
  assert.equal(macCoreBody.includes("QueryForegroundWindow()"), false, "macos.mm background worker must NOT call main-thread AppKit QueryForegroundWindow()");
  assert.ok(macCoreBody.includes("CFEqual("), "macos.mm must verify real AXWindow equality for secondary mutex & focus disambiguation");
  assert.ok(macCoreBody.includes("cancelRequested.load"), "macos.mm must check cancelRequested during post-dispatch readback");
  assert.ok(macSrc.includes("gCancelledScopedOpIds"), "macos.mm must maintain early-cancel tombstone set");
  assert.ok(macSrc.includes("GetPointerTargetWindowApi"), "macos.mm must expose ephemeral off-tap getPointerTargetWindow");

  // windows.cc: immortal ScopedUiaRegistry + bounded doneCv.wait_for + ExitProcess(0), secondary activeRealHwnds, cancelRequested, pointer-window
  assert.ok(winSrc.includes("GetScopedUiaRegistry()"), "windows.cc must use immortal heap-allocated ScopedUiaRegistry");
  assert.ok(winSrc.includes("activeRealHwnds"), "windows.cc must enforce secondary real-HWND mutex covering draining");
  assert.ok(winSrc.includes("cancelledOpIds"), "windows.cc must maintain early-cancel tombstone set");
  assert.ok(winSrc.includes("cancelRequested.load"), "windows.cc must check cancelRequested during post-dispatch readback");
  assert.ok(winSrc.includes("doneCv.wait_for") && winSrc.includes("ExitProcess(0)"), "windows.cc must bound shutdown wait and avoid detached UAF");
  assert.ok(winSrc.includes("QueryPointerTargetWindowJson"), "windows.cc must support off-hook pointer-window query");
});

test("Audit-33 full-chain behavioral regressions: click/scroll A->move C, key/mouse interleave, A/B double-click, mid-consume arrival, unknown/overflow, legacy reject, lifecycle isolation, pre-dispatch gap, Win overlay exclusion", async () => {
  // 1. Click A -> immediate move to C AND Scroll A -> immediate move to C (Op A MUST abort, Op B MUST continue!)
  for (const kind of ["mouse_button", "mouse_scroll"]) {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.pid, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cA" };
      const oB = { account_id: "u1", conversation_id: "cB" };
      const wA = { pid: 5001, window_number: 101, window_title: "WinA" };
      const wB = { pid: 5002, window_number: 102, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);

      // Click/Scroll Window A (while foreground stays C=9000), then IMMEDIATELY whip cursor to C=9000 + mouse_move burst!
      env.setForegroundWin({ pid: 9000, window_id: 99000, app_name: "HumanC", title: "C" });
      env.setPointerTargetWin({ valid: true, pid: 5001, window_id: 101 });
      env.triggerEvent({ event: "user_preempted", preemptKind: kind, retryAfterMs: 1500 });
      env.setPointerTargetWin({ valid: true, pid: 9000, window_id: 99000 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 1500 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 1500 });

      const rA = await pA;
      assert.equal(rA.ok, false, `${kind} on A -> move C MUST abort Op A`);
      assert.equal(rA.errorCode, "human_window_priority");
      assert.equal(env.inFlightOps.size, 1, `${kind} on A -> move C MUST leave Op B running`);
      resolvers.get(5002)();
      const rB = await pB;
      assert.equal(rB.ok, true, "distinct Window B must continue and complete");
    } finally {
      env.ctrl.destroy();
    }
  }

  // 2. Keyboard/mouse interleaving: (2a) click A then key in C; (2b) key while A focused then click/focus C
  {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: "win32",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.pid, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cA" };
      const oB = { account_id: "u1", conversation_id: "cB" };
      const wA = { pid: 5001, window_native_handle: 201, window_title: "WinA" };
      const wB = { pid: 5002, window_native_handle: 202, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });

      // 2a: click A followed immediately by keyboard in C -> A aborts, B continues
      const pA1 = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB1 = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);
      env.setForegroundWin({ pid: 9000, window_id: 99000 });
      env.setPointerTargetWin({ valid: true, pid: 5001, window_id: 201 });
      env.enqueueCriticalSignalOnly("mouse_button");
      env.setPointerTargetWin({ valid: true, pid: 9000, window_id: 99000 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "keyboard", retryAfterMs: 2000 });

      const rA1 = await pA1;
      assert.equal(rA1.ok, false);
      assert.equal(rA1.errorCode, "human_window_priority");
      assert.equal(env.inFlightOps.size, 1);
      resolvers.get(5002)();
      assert.equal((await pB1).ok, true);

      // 2b: key pressed while A focused, then focus immediately switches to C before JS drains -> A aborts, B continues!
      const bA2 = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: { account_id: "u1", conversation_id: "cA2" }, target: { pid: 5011, window_native_handle: 211, window_title: "WinA2" } });
      const bB2 = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: { account_id: "u1", conversation_id: "cB2" }, target: { pid: 5012, window_native_handle: 212, window_title: "WinB2" } });
      const pA2 = env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5011, window_native_handle: 211, window_title: "WinA2", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: bA2.session_frame_generation,
      }, { sessionOwner: { account_id: "u1", conversation_id: "cA2" }, bindingId: bA2.binding_id });
      const pB2 = env.ctrl.executeScopedDirectUiCheckbox({
        target: { pid: 5012, window_native_handle: 212, window_title: "WinB2", element_identifier: "cb" },
        expected_checked: false, target_checked: true, expected_frame_generation: bB2.session_frame_generation,
      }, { sessionOwner: { account_id: "u1", conversation_id: "cB2" }, bindingId: bB2.binding_id });
      await sleep(15);
      // Key event captured when A2 was focused, then immediately focus & pointer move to C before notification fires!
      env.enqueueCriticalSignalOnly("keyboard", { fgWindow: { valid: true, ambiguous: false, pid: 5011, window_id: 211 } });
      env.setForegroundWin({ pid: 9000, window_id: 99000 });
      env.setPointerTargetWin({ valid: true, pid: 9000, window_id: 99000 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });

      const rA2 = await pA2;
      assert.equal(rA2.ok, false);
      assert.equal(rA2.errorCode, "human_window_priority");
      assert.equal(env.inFlightOps.size, 1);
      resolvers.get(5012)();
      assert.equal((await pB2).ok, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 3. Consecutive A/B double-click before drain -> BOTH A and B abort, distinct D continues!
  {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.pid, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const mk = (id, pid, wid) => {
        const owner = { account_id: "u1", conversation_id: `c${id}` };
        const target = { pid, window_number: wid, window_title: `Win${id}` };
        const b = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target });
        const p = env.ctrl.executeScopedDirectUiCheckbox({
          target: { ...target, element_identifier: `cb${id}` }, expected_checked: false, target_checked: true,
          expected_frame_generation: b.session_frame_generation,
        }, { sessionOwner: owner, bindingId: b.binding_id });
        return p;
      };
      const pA = mk("A", 5001, 301);
      const pB = mk("B", 5002, 302);
      const pD = mk("D", 5004, 304);
      await sleep(15);

      // Click A then immediately click B before JS drains either!
      env.enqueueCriticalSignalOnly("mouse_button", { hitWindow: { valid: true, ambiguous: false, pid: 5001, window_id: 301 } });
      env.setPointerTargetWin({ valid: true, pid: 5002, window_id: 302 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });

      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.errorCode, "human_window_priority", "first click A must NOT be overwritten by second click B");
      assert.equal(rB.errorCode, "human_window_priority", "second click B must also abort Op B");
      assert.equal(env.inFlightOps.size, 1, "unrelated Window D must remain running");
      resolvers.get(5004)();
      assert.equal((await pD).ok, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 4. Mid-consumption arrival: new click on A arrives WHILE async drainTakeoverSignals for C is in-flight!
  {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: "win32",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.pid, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cA" };
      const oB = { account_id: "u1", conversation_id: "cB" };
      const wA = { pid: 5001, window_native_handle: 401, window_title: "WinA" };
      const wB = { pid: 5002, window_native_handle: 402, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);

      let pausedDrainRelease = null;
      let hookedOnce = false;
      env.setDrainHook(({ doDrain }) => {
        if (!hookedOnce) {
          hookedOnce = true;
          const snap = doDrain();
          return new Promise((resolve) => { pausedDrainRelease = () => resolve(snap); });
        }
        return doDrain();
      });

      // Trigger harmless click on C -> enters async drain and pauses mid-flight
      env.setPointerTargetWin({ valid: true, pid: 9000, window_id: 99000 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });
      await sleep(10);
      assert.ok(pausedDrainRelease, "first drain should be paused in-flight");

      // WHILE first drain is paused, user clicks Window A and moves back to C!
      env.setPointerTargetWin({ valid: true, pid: 5001, window_id: 401 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });
      env.setPointerTargetWin({ valid: true, pid: 9000, window_id: 99000 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 1500 });

      // Release first drain -> loop MUST immediately run second drain from updated cursor and catch click on A!
      pausedDrainRelease();
      const rA = await pA;
      assert.equal(rA.ok, false);
      assert.equal(rA.errorCode, "human_window_priority");
      assert.equal(env.inFlightOps.size, 1);
      resolvers.get(5002)();
      assert.equal((await pB).ok, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 5. Overflow & monitorGen mismatch -> conservative fail-closed abort ALL active ops + preserve in-place stop grace!
  for (const mode of ["overflow", "gen_mismatch"]) {
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: (_payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cA" };
      const oB = { account_id: "u1", conversation_id: "cB" };
      const wA = { pid: 5001, window_number: 501, window_title: "WinA" };
      const wB = { pid: 5002, window_number: 502, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);

      if (mode === "overflow") {
        env.triggerOverflow();
      } else {
        env.bumpMonitorGen();
      }
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 1500 });

      const [rA, rB] = await Promise.all([pA, pB]);
      const expectedCode = mode === "overflow" ? "takeover_signal_overflow" : "takeover_signal_evidence_inconsistent";
      assert.equal(rA.errorCode, expectedCode);
      assert.equal(rB.errorCode, expectedCode);
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
      assert.equal(env.ctrl.getHudObservationInternal().stop_window_visible, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 6. Pre-dispatch gap during HUD cold load: click A -> move C while waiting for HUD -> ZERO native dispatch!
  {
    let nativeCalls = 0;
    let receivedBaseline = null;
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async (payload) => {
        nativeCalls += 1;
        receivedBaseline = { seq: payload.baselineSignalSeq, gen: payload.baselineMonitorGen };
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const owner = { account_id: "u1", conversation_id: "cGap" };
      const wA = { pid: 5001, window_number: 601, window_title: "WinA" };
      const b = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target: wA });
      const p = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cb" }, expected_checked: false, target_checked: true,
        expected_frame_generation: b.session_frame_generation,
      }, { sessionOwner: owner, bindingId: b.binding_id });
      await sleep(15);
      // Click A then move to C WITHOUT firing JS user_preempted event yet (simulates pre-TSFN arrival gap!)
      env.enqueueCriticalSignalOnly("mouse_button", { hitWindow: { valid: true, ambiguous: false, pid: 5001, window_id: 601 } });
      env.setPointerTargetWin({ valid: true, pid: 9000, window_id: 99000 });
      // Finish HUD load -> Step 4 drains unconsumed signal on A and MUST abort before native dispatch!
      for (const w of env.instances) w.finishLoad();
      const r = await p;
      assert.equal(r.ok, false);
      assert.equal(r.dispatched, false);
      assert.equal(r.errorCode, "human_window_priority");
      assert.equal(nativeCalls, 0, "unconsumed click A during HUD wait must prevent native dispatch");
      assert.equal(receivedBaseline, null);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 7. Legacy backends missing takeover queue are rejected (macOS addon without drainTakeoverSignals & old Windows daemon without scopedTakeoverSignalsSupported)
  {
    const oldMac = createMacosComputerUseBackend({
      systemPreferences: { isTrustedAccessibilityClient: () => true },
      loadAddon: () => {
        const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true, faultListenerLost: false });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
          cancelActive: () => ({ ok: true, releasedInputs: [] }),
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
          setScopedCheckboxState: async () => ({ ok: true, dispatched: true }),
          cancelScopedDirectUi: () => ({ ok: true }),
          // Deliberately missing drainTakeoverSignals!
        };
      },
    });
    try {
      assert.equal(oldMac.supportsConcurrentDirectUi(), false);
      const r = await oldMac.setScopedCheckboxState({
        operationId: "old-m1", targetKey: "pid:1|w1", pid: 1, window_title: "W1", element_identifier: "e1",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: 0, baselineMonitorGen: 1,
      });
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, "independent_direct_ui_unsupported");
    } finally {
      oldMac.destroy();
    }
  }

  // 8. Windows daemon lifecycle generation isolation (restart cannot collide gen=1) + old daemon reject + overlay HWND registration (excludes stopWindow!)
  {
    const written = [];
    let spawnCount = 0;
    const makeMockDaemon = (advertiseTakeover = true) => {
      class MockDaemon extends EventEmitter {
        constructor() {
          super();
          this.killed = false;
          this.stdout = new EventEmitter();
          this.stderr = new EventEmitter();
          this.stdin = {
            write: (chunk) => {
              written.push(String(chunk));
              for (const line of String(chunk).split("\n")) {
                if (!line.trim()) continue;
                const parts = line.split("\t");
                const [reqId, cmd] = parts;
                if (cmd === "status") {
                  setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, listenerHealthy: true, inputDesktopAccessible: true, monitorGen: 1, ...(advertiseTakeover ? { scopedTakeoverSignalsSupported: true } : {}) } })}\n`));
                } else if (cmd === "drain-takeover-signals") {
                  setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true, monitorGen: 1, nextSeq: Number(parts[2] || 0), latestSeq: Number(parts[2] || 0), overflowed: false, monitorGenMismatch: false, signals: [] } })}\n`));
                } else if (cmd === "set-overlay-hwnds" || cmd === "set-scoped-watch") {
                  setImmediate(() => this.stdout.emit("data", `${JSON.stringify({ id: reqId, result: { ok: true } })}\n`));
                }
              }
            },
            end: () => {},
          };
        }
        kill() { this.killed = true; this.emit("exit", 0); }
      }
      const p = new MockDaemon();
      setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ event: "ready", status: { ok: true, listenerHealthy: true, inputDesktopAccessible: true, monitorGen: 1, ...(advertiseTakeover ? { scopedTakeoverSignalsSupported: true } : {}) } })}\n`));
      return p;
    };

    // 8a: Old Windows daemon without scopedTakeoverSignalsSupported -> rejected!
    const oldWin = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => makeMockDaemon(false),
    });
    try {
      await oldWin.startMonitor({ explicitReset: true });
      assert.equal(oldWin.supportsConcurrentDirectUi(), false);
      const dr = await oldWin.drainTakeoverSignals({ afterSeq: 0, expectedMonitorGen: 0, activateWatch: true });
      assert.equal(dr.ok, false);
      assert.equal(dr.errorCode, "independent_direct_ui_unsupported");
    } finally {
      oldWin.destroy();
    }

    // 8b: Windows daemon restart bumps composite monitorGen so old gen from daemon #1 mismatches on daemon #2 + overlay HWNDs pushed!
    const win = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => { spawnCount += 1; return makeMockDaemon(true); },
    });
    try {
      win.setClickThroughOverlayWindowIds([7777]);
      await win.startMonitor({ explicitReset: true });
      const d1 = await win.drainTakeoverSignals({ afterSeq: 0, expectedMonitorGen: 0, activateWatch: true });
      assert.equal(d1.ok, true);
      assert.ok(written.some((w) => w.includes("\tset-overlay-hwnds\t") && w.includes("\t7777\n")), "overlay HWND must be sent to Windows daemon");

      // Restart daemon -> native monitorGen resets to 1 inside new process, but composite monitorGen MUST differ!
      win.stopMonitor();
      await win.startMonitor({ explicitReset: true });
      assert.equal(spawnCount, 2);
      const staleDrain = await win.drainTakeoverSignals({ afterSeq: d1.nextSeq, expectedMonitorGen: d1.monitorGen, activateWatch: false });
      assert.equal(staleDrain.monitorGenMismatch, true, "restarted Windows daemon MUST NOT match stale monitorGen from previous daemon");
      const staleExec = await win.setScopedCheckboxState({
        operationId: "stale-gen-op", targetKey: "pid:1|hwnd:10", pid: 1, window_native_handle: 10, element_identifier: "2001",
        expectedChecked: false, targetChecked: true, baselineSignalSeq: d1.nextSeq, baselineMonitorGen: d1.monitorGen,
      });
      assert.equal(staleExec.ok, false);
      assert.equal(staleExec.errorCode, "takeover_signal_evidence_inconsistent");
    } finally {
      win.destroy();
    }
  }

  // 9. Controller HUD overlay HWND sync: registers ONLY borderWindow (click-through), NEVER stopWindow!
  {
    const overlayUpdates = [];
    const { MockWin } = makeMockOverlayClass({ autoFinishLoad: true });
    class HandleMockWin extends MockWin {
      constructor(opts) {
        super(opts);
        this._fakeHwnd = opts.title === "Flops AI 桌面控制边框" ? 8801 : (opts.title === "Flops AI 桌面控制停止" ? 8802 : 8803);
      }
      getNativeWindowHandle() {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(BigInt(this._fakeHwnd), 0);
        return b;
      }
    }
    const ctrl = createComputerUseController({
      platform: "win32",
      BrowserWindow: HandleMockWin,
      screen: makeFakeScreen(),
      powerMonitor: new EventEmitter(),
      multiSessionDirectUiEnabled: true,
      settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
      backendOverride: () => ({
        getStatus: () => ({ nativeAvailable: true, inputDesktopAccessible: true, listenerHealthy: true, faultListenerLost: false, cooldownRemainingMs: 0, controlEpoch: 1 }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 9000, window_id: 99000 }),
        setClickThroughOverlayWindowIds: (ids) => overlayUpdates.push([...ids]),
        supportsConcurrentDirectUi: () => true,
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0 }) => ({ ok: true, monitorGen: 1, nextSeq: afterSeq, latestSeq: afterSeq, overflowed: false, monitorGenMismatch: false, signals: [] }),
        cancelScopedDirectUi: async () => ({ ok: true }),
        setScopedCheckboxState: async () => ({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() }),
        destroy: () => {},
      }),
    });
    try {
      const owner = { account_id: "u1", conversation_id: "cOv" };
      const target = { pid: 5001, window_native_handle: 1111, window_title: "T" };
      const b = ctrl.bindTrustedDirectUiSession({ sessionOwner: owner, target });
      const res = await ctrl.executeScopedDirectUiCheckbox({
        target: { ...target, element_identifier: "2001" }, expected_checked: false, target_checked: true,
        expected_frame_generation: b.session_frame_generation,
      }, { sessionOwner: owner, bindingId: b.binding_id });
      assert.equal(res.ok, true);
      assert.ok(overlayUpdates.some((ids) => ids.includes(8801)), "click-through borderWindow HWND (8801) MUST be registered");
      assert.equal(overlayUpdates.some((ids) => ids.includes(8802)), false, "clickable stopWindow HWND (8802) MUST NEVER be registered as click-through overlay");
    } finally {
      ctrl.destroy();
    }
  }

  // 10. Native C++ source invariants for bounded SPSC takeover queue, pre-dispatch gap check, and Windows click-through-only exclusion
  const macSrc = fs.readFileSync(path.join(root, "native/computer-use/macos.mm"), "utf8");
  const winSrc = fs.readFileSync(path.join(root, "native/computer-use/windows.cc"), "utf8");

  assert.ok(macSrc.includes("gRawSignalRing") && macSrc.includes("gRawRingOverflowSeq"), "macos.mm must implement bounded SPSC takeover signal ring with overflow latch");
  assert.ok(macSrc.includes("DrainTakeoverSignalsApi") && macSrc.includes("CheckUnconsumedTakeoverSignalsForScopedOp"), "macos.mm must expose drainTakeoverSignals and pre-dispatch signal verification");
  assert.ok(
    macSrc.includes("gActiveWatchGen.load(std::memory_order_acquire) == op.baselineMonitorGen") &&
    macSrc.includes("gProducerState.load(std::memory_order_acquire)") &&
    macSrc.includes("hasUnresolvedRaw || prodSeq != sigCheck.checkedSeq || ovChanged"),
    "macos.mm CAS must atomically re-check active watch gen, raw ring tail/head, and packed gProducerState",
  );

  assert.ok(winSrc.includes("gRawSignalRing") && winSrc.includes("gRawRingOverflowSeq"), "windows.cc must implement bounded SPSC takeover signal ring with overflow latch");
  assert.ok(winSrc.includes("HandleDrainTakeoverSignalsCommand") && winSrc.includes("CheckUnconsumedTakeoverSignalsForScopedOpWin"), "windows.cc must expose drain-takeover-signals and pre-dispatch signal verification");
  assert.ok(
    winSrc.includes("gActiveWatchGen.load(std::memory_order_acquire) == req.baselineMonitorGen") &&
    winSrc.includes("gProducerState.load(std::memory_order_acquire)") &&
    winSrc.includes("hasUnresolvedRaw || prodSeq != sigCheck.checkedSeq || ovChanged"),
    "windows.cc CAS must atomically re-check active watch gen, raw ring tail/head, and packed gProducerState",
  );
  assert.ok(winSrc.includes("IsOwnClickThroughOverlayWindow") && winSrc.includes("WS_EX_TRANSPARENT | WS_EX_LAYERED") && winSrc.includes("EnumWindows"), "windows.cc must exclude ONLY own click-through overlays via WS_EX_TRANSPARENT|WS_EX_LAYERED + Z-order EnumWindows");
});

test("Audit 34/35: watch start/stop zero-gap & concurrent first-signal capture, late focus switch, bounce, same-PID ambiguity, macOS conservative keyboard pause vs Windows event-time proof, and failure teardown invariants", async () => {
  // 1. Watch OFF never consumes seq + concurrent first signal during activation MUST NOT be swallowed + cross-gen isolation
  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: async () => {
        nativeCalls += 1;
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      // Physical inputs BEFORE watch is active MUST NOT consume sequence numbers (seq remains 0!)
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "keyboard", retryAfterMs: 1500 });
      assert.equal(env.getSignalSeq(), 0, "watch-OFF physical inputs must never allocate sequence numbers");

      const ownerA = { account_id: "u1", conversation_id: "cActFirst" };
      const targetA = { pid: 5001, window_number: 701, window_title: "WinA" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: targetA });

      // Inject a concurrent click on Window A RIGHT as activateWatch transitions 0 -> newGen!
      let injectedDuringActivation = false;
      env.setOnActivateWatchHook(({ pushSignal }) => {
        if (!injectedDuringActivation) {
          injectedDuringActivation = true;
          const seq = pushSignal("mouse_button", {
            hitWindow: { valid: true, ambiguous: false, pid: 5001, window_id: 701 },
            fgWindow: { valid: true, ambiguous: false, pid: 9000, window_id: 99000 },
            eventTimeTargetProven: true,
          });
          assert.equal(seq, 1, "first signal after fresh activation must start cleanly at seq=1 with zero gap");
        }
      });

      const rConcurrent = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...targetA, element_identifier: "cbA" },
        expected_checked: false, target_checked: true, expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: ownerA, bindingId: bA.binding_id });
      assert.equal(injectedDuringActivation, true);
      assert.equal(rConcurrent.ok, false, "concurrent first signal during watch activation MUST NOT be swallowed");
      assert.equal(rConcurrent.dispatched, false);
      assert.equal(rConcurrent.errorCode, "human_window_priority");
      assert.equal(nativeCalls, 0);

      // Next round with no concurrent click succeeds cleanly on a new watch generation!
      env.setOnActivateWatchHook(null);
      const rClean = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...targetA, element_identifier: "cbA" },
        expected_checked: false, target_checked: true, expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: ownerA, bindingId: bA.binding_id });
      assert.equal(rClean.ok, true);
      assert.equal(nativeCalls, 1);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 2. Late focus switch (type in A -> focus switches to C before drain):
  //    Windows (WH_KEYBOARD_LL event-time proof = A) aborts ONLY A, B continues;
  //    macOS (HID tap unproven keyboard, even with resolve-time C) conservatively pauses BOTH A and B!
  for (const plat of ["win32", "darwin"]) {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: plat,
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.pid, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: `cA-${plat}` };
      const oB = { account_id: "u1", conversation_id: `cB-${plat}` };
      const wA = plat === "win32"
        ? { pid: 5001, window_native_handle: 801, window_title: "WinA" }
        : { pid: 5001, window_number: 801, window_title: "WinA" };
      const wB = plat === "win32"
        ? { pid: 5002, window_native_handle: 802, window_title: "WinB" }
        : { pid: 5002, window_number: 802, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);

      // Type while A was focused, then focus immediately switches to C before JS drains!
      env.enqueueCriticalSignalOnly("keyboard", {
        fgWindow: plat === "win32"
          ? { valid: true, ambiguous: false, pid: 5001, window_id: 801 }
          : { valid: false, ambiguous: true, pid: 0, window_id: 0 },
        eventTimeTargetProven: plat === "win32",
      });
      env.setForegroundWin({ pid: 9000, window_id: 99000, app_name: "WindowC", title: "C" });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 1500 });

      const rA = await pA;
      assert.equal(rA.ok, false);
      assert.equal(rA.dispatched, false);
      if (plat === "win32") {
        assert.equal(rA.errorCode, "human_window_priority");
        assert.equal(env.inFlightOps.size, 1, "Windows event-time proof isolates A so B continues");
        resolvers.get(5002)();
        assert.equal((await pB).ok, true);
      } else {
        assert.equal(rA.errorCode, "human_keyboard_conservative_pause");
        const rB = await pB;
        assert.equal(rB.ok, false);
        assert.equal(rB.errorCode, "human_keyboard_conservative_pause");
        assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
      }
    } finally {
      env.ctrl.destroy();
    }
  }

  // 3. Focus bounce (C -> A -> C or A -> C -> A) with unproven keyboard/modifier evidence MUST NEVER clear via resolve-time C!
  {
    const env = createMultiSessionEnv({
      platform: "win32",
      scopedHandler: (_payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cBounceA" };
      const oB = { account_id: "u1", conversation_id: "cBounceB" };
      const wA = { pid: 5001, window_native_handle: 901, window_title: "WinA" };
      const wB = { pid: 5002, window_native_handle: 902, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);

      // Simulate RawInput fallback (or async focus-gen bounce where resolve-time fg is C, but eventTimeTargetProven=false!)
      env.setForegroundWin({ pid: 9000, window_id: 99000, app_name: "WindowC", title: "C" });
      env.triggerEvent(
        { event: "user_preempted", preemptKind: "keyboard", retryAfterMs: 1500 },
        {
          eventTimeTargetProven: false,
          fgWindow: { valid: true, ambiguous: false, pid: 9000, window_id: 99000 }, // resolve-time C MUST NOT clear it!
        },
      );

      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.errorCode, "human_keyboard_conservative_pause");
      assert.equal(rB.errorCode, "human_keyboard_conservative_pause");
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
      assert.equal(env.ctrl.getHudObservationInternal().stop_window_visible, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 4. Same-PID keyboard ambiguity on Windows (eventTimeTargetProven=true, fgWindow pid matches A & B but window_id=0)
  //    -> conservatively aborts A & B while distinct-PID D continues!
  {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: "win32",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.window_native_handle, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cAmbA" };
      const oB = { account_id: "u1", conversation_id: "cAmbB" };
      const oD = { account_id: "u1", conversation_id: "cAmbD" };
      const wA = { pid: 5001, window_native_handle: 1001, window_title: "SamePidA" };
      const wB = { pid: 5001, window_native_handle: 1002, window_title: "SamePidB" };
      const wD = { pid: 5009, window_native_handle: 1009, window_title: "OtherPidD" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const bD = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oD, target: wD });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      const pD = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wD, element_identifier: "cbD" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bD.session_frame_generation,
      }, { sessionOwner: oD, bindingId: bD.binding_id });
      await sleep(15);

      env.triggerEvent(
        { event: "user_preempted", preemptKind: "keyboard", retryAfterMs: 1500 },
        {
          eventTimeTargetProven: true,
          fgWindow: { valid: true, ambiguous: false, pid: 5001, window_id: 0 },
        },
      );
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.errorCode, "human_window_priority");
      assert.equal(rB.errorCode, "human_window_priority");
      assert.equal(env.inFlightOps.size, 1, "different-PID Window D must continue");
      resolvers.get(1009)();
      assert.equal((await pD).ok, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 5. Stable 3rd window C:
  //    - Windows proven keyboard in C lets A & B continue
  //    - macOS click/scroll in C STILL lets A & B continue, while macOS keyboard/modifier in C conservatively pauses ALL!
  {
    const resolvers = new Map();
    const env = createMultiSessionEnv({
      platform: "darwin",
      scopedHandler: (payload, entry) => new Promise((resolve) => {
        entry.onCancel = (reason) => resolve({
          ok: false, errorCode: reason, dispatched: false, changed: false, actualChecked: null,
          outcomeState: "rejected_before_dispatch", sideEffectPossible: false, retrySafe: true,
        });
        resolvers.set(payload.pid, () => resolve({
          ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cMacPtrA" };
      const oB = { account_id: "u1", conversation_id: "cMacPtrB" };
      const wA = { pid: 5001, window_number: 1101, window_title: "WinA" };
      const wB = { pid: 5002, window_number: 1102, window_title: "WinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" }, expected_checked: false, target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
      }, { sessionOwner: oB, bindingId: bB.binding_id });
      await sleep(15);

      // macOS click & scroll in unrelated Window C -> BOTH A and B MUST continue!
      env.setForegroundWin({ pid: 9000, window_id: 99000, app_name: "WindowC", title: "C" });
      env.setPointerTargetWin({ valid: true, ambiguous: false, pid: 9000, window_id: 99000 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_scroll", retryAfterMs: 1500 });
      await sleep(15);
      assert.equal(env.inFlightOps.size, 2, "macOS click/scroll in unrelated Window C must allow A & B to continue");

      // Now macOS modifier_flags in C -> unproven HID keyboard/modifier conservatively pauses BOTH A and B!
      env.triggerEvent({ event: "user_preempted", preemptKind: "modifier_flags", retryAfterMs: 1500 });
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.errorCode, "human_keyboard_conservative_pause");
      assert.equal(rB.errorCode, "human_keyboard_conservative_pause");
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
    } finally {
      env.ctrl.destroy();
    }
  }

  // 6. Native C++ source invariants for Audit 34/35 on BOTH macos.mm and windows.cc
  const macSrc = fs.readFileSync(path.join(root, "native/computer-use/macos.mm"), "utf8");
  const winSrc = fs.readFileSync(path.join(root, "native/computer-use/windows.cc"), "utf8");

  assert.ok(macSrc.includes("gActiveWatchGen") && macSrc.includes("PackGenSeq"), "macos.mm must gate seq allocation on gActiveWatchGen and pack gen+seq atomically");
  assert.ok(macSrc.includes("if (wg == 0) {\n    return;\n  }"), "macos.mm tap push must not allocate seq when watch is OFF");
  assert.ok(macSrc.includes("TeardownMonitorThreadsLocked()") && macSrc.includes("if (!startedOk)"), "macos.mm must cleanly stop & join both monitor and resolver threads + close pipes on tap creation failure");
  assert.ok(macSrc.includes("human_keyboard_conservative_pause") && macSrc.includes("eventTimeTargetProven"), "macos.mm must conservatively pause on HID keyboard/modifier events and emit eventTimeTargetProven");

  assert.ok(winSrc.includes("gActiveWatchGen") && winSrc.includes("PackGenSeq"), "windows.cc must gate seq allocation on gActiveWatchGen and pack gen+seq atomically");
  assert.ok(winSrc.includes("CaptureEventTimeForegroundFast") && winSrc.includes("GetForegroundWindow()"), "windows.cc must capture synchronous event-time foreground HWND/PID in WH_KEYBOARD_LL");
  assert.ok(winSrc.includes("human_keyboard_conservative_pause") && winSrc.includes("eventTimeTargetProven"), "windows.cc must pause conservatively on unproven RawInput keyboard fallback and emit eventTimeTargetProven");
  assert.ok(!winSrc.includes("kb->vkCode") || !winSrc.includes("slot.vkCode"), "windows.cc takeover signal ring must NEVER collect keycodes or text");
});

test("Round-49 Dual cold HUD budget: >800ms cold load within 1500ms budget, single-window not ready, tight/expired deadline, cancel/revoke, late did-finish-load no-backfill, and takeover gate intact", async () => {
  const waitForTwoOverlayWindows = async (instances, timeoutMs = 400) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const border = instances.find((w) => w.opts.title === "Flops AI 桌面控制边框");
      const stop = instances.find((w) => w.opts.title === "Flops AI 桌面控制停止");
      if (border && stop) return { border, stop };
      await sleep(5);
    }
    throw new Error("Timed out waiting for both HUD overlay windows to be created");
  };

  // 1. Cold HUD load taking 900ms (> old 800ms cap) while overall timeout_ms=1500 still has budget:
  //    BOTH A and B wait cleanly for both overlay windows, then overlap concurrently and succeed!
  {
    const waiters = new Map();
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: (payload) => new Promise((resolve) => {
        waiters.set(payload.pid, () => resolve({
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: payload.targetChecked,
          outcomeState: "verified",
          pointerObservation: makeZeroPtrObs(),
        }));
      }),
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cColdA" };
      const oB = { account_id: "u1", conversation_id: "cColdB" };
      const wA = { pid: 6001, window_number: 601, window_title: "ColdWinA", allowed_element_identifiers: ["cbA"] };
      const wB = { pid: 6002, window_number: 602, window_title: "ColdWinB", allowed_element_identifiers: ["cbB"] };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });
      assert.equal(bA.ok, true);
      assert.equal(bB.ok, true);

      const startedAt = Date.now();
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oA, bindingId: bA.binding_id, taskId: "cold-A" });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oB, bindingId: bB.binding_id, taskId: "cold-B" });

      const { border, stop } = await waitForTwoOverlayWindows(env.instances);
      assert.equal(waiters.size, 0, "neither side may dispatch before both cold HUD windows finish loading");

      // Simulate realistic macOS cold renderer load exceeding the legacy 800ms hard cap (900ms < 1500ms budget)
      await sleep(900);
      assert.equal(waiters.size, 0, "still waiting cleanly at 900ms without premature dispatch");
      border.finishLoad();
      stop.finishLoad();

      // Wait until both enter native backend concurrently, then complete both
      const waitDispatchDeadline = Date.now() + 300;
      while (waiters.size < 2 && Date.now() < waitDispatchDeadline) {
        await sleep(5);
      }
      assert.equal(waiters.size, 2, "both A and B must enter concurrent native dispatch after 900ms cold HUD load");
      assert.equal(env.getMaxConcurrentOps(), 2);
      waiters.get(6001)();
      waiters.get(6002)();

      const [rA, rB] = await Promise.all([pA, pB]);
      const elapsedMs = Date.now() - startedAt;
      assert.equal(rA.ok, true, `A should succeed after 900ms cold HUD load, got ${rA.errorCode}`);
      assert.equal(rB.ok, true, `B should succeed after 900ms cold HUD load, got ${rB.errorCode}`);
      assert.equal(rA.dispatched, true);
      assert.equal(rB.dispatched, true);
      assert.ok(elapsedMs < 1500, `overall execution (${elapsedMs}ms) must stay within original 1500ms budget`);
      const hudObs = env.ctrl.getHudObservationInternal();
      assert.equal(hudObs.content_loaded, true);
      assert.ok(hudObs.label_delivered_seq >= 1);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 2. Single HUD window not ready (stop loads, border never loads) -> fail-closed zero dispatch,
  //    AND late border did-finish-load after rejection NEVER backfills/dispatches or re-lights HUD!
  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async () => {
        nativeCalls += 1;
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cHalfA" };
      const oB = { account_id: "u1", conversation_id: "cHalfB" };
      const wA = { pid: 6101, window_number: 611, window_title: "HalfWinA" };
      const wB = { pid: 6102, window_number: 612, window_title: "HalfWinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });

      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 450,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
        timeout_ms: 450,
      }, { sessionOwner: oB, bindingId: bB.binding_id });

      const { border, stop } = await waitForTwoOverlayWindows(env.instances);
      stop.finishLoad(); // ONLY stop finishes; border stays unloaded!

      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, false);
      assert.equal(rB.ok, false);
      assert.equal(rA.dispatched, false);
      assert.equal(rB.dispatched, false);
      assert.equal(rA.errorCode, "hud_emergency_stop_unavailable");
      assert.equal(rB.errorCode, "hud_emergency_stop_unavailable");
      assert.equal(nativeCalls, 0);

      // Late border did-finish-load MUST NOT dispatch or re-light HUD!
      border.finishLoad();
      await sleep(20);
      assert.equal(nativeCalls, 0, "late border did-finish-load must never trigger backfill dispatch");
      const obs = env.ctrl.getHudObservationInternal();
      assert.equal(obs.hud_mode, "hidden");
      assert.equal(obs.window_visible, false);
      assert.equal(env.ctrl.getScopedDirectUiSnapshotInternal().active_ops_count, 0);
      assert.equal(env.ctrl.getScopedDirectUiSnapshotInternal().draining_targets_count, 0);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 3. Deadline enforcement:
  //    (3a) Tight overall timeout_ms=300 never extended past budget; late load at 360ms never dispatches.
  //    (3b) Already-expired deadline before Step 3 immediately returns operation_timeout without waiting on HUD!
  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async () => {
        nativeCalls += 1;
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cDeadA" };
      const oB = { account_id: "u1", conversation_id: "cDeadB" };
      const wA = { pid: 6201, window_number: 621, window_title: "DeadWinA" };
      const wB = { pid: 6202, window_number: 622, window_title: "DeadWinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });

      const t0 = Date.now();
      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 300,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
        timeout_ms: 300,
      }, { sessionOwner: oB, bindingId: bB.binding_id });

      const { border, stop } = await waitForTwoOverlayWindows(env.instances);
      const [rA, rB] = await Promise.all([pA, pB]);
      const elapsed = Date.now() - t0;
      assert.equal(rA.ok, false);
      assert.equal(rB.ok, false);
      assert.equal(rA.dispatched, false);
      assert.equal(rB.dispatched, false);
      assert.ok(elapsed < 450, `HUD wait must remain bounded within tight 300ms timeout (took ${elapsed}ms)`);
      assert.equal(nativeCalls, 0);

      // Late did-finish-load after deadline expiry MUST NOT dispatch
      border.finishLoad();
      stop.finishLoad();
      await sleep(20);
      assert.equal(nativeCalls, 0);

      // (3b) Pre-HUD drain consumes entire 200ms budget -> Step 3 returns operation_timeout immediately (no HUD stall!)
      env.setDrainHook(async ({ doDrain }) => {
        await sleep(230);
        return doDrain();
      });
      const rExpired = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 200,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      assert.equal(rExpired.ok, false);
      assert.equal(rExpired.dispatched, false);
      assert.equal(rExpired.errorCode, "operation_timeout");
      assert.equal(nativeCalls, 0);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 4. Single-session cancel & master switch revoke during cold HUD wait:
  //    (4a) Cancelling A during cold load aborts ONLY A (dispatched=false); B succeeds when HUD finishes!
  //    (4b) Disabling master switch during cold load aborts BOTH A and B; late finishLoad never dispatches/re-lights!
  {
    const dispatchedPids = [];
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async (payload) => {
        dispatchedPids.push(payload.pid);
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cCanA" };
      const oB = { account_id: "u1", conversation_id: "cCanB" };
      const wA = { pid: 6301, window_number: 631, window_title: "CanWinA" };
      const wB = { pid: 6302, window_number: 632, window_title: "CanWinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });

      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oB, bindingId: bB.binding_id });

      const { border, stop } = await waitForTwoOverlayWindows(env.instances);
      await env.ctrl.cancelScopedDirectUiSession({ sessionOwner: oA, bindingId: bA.binding_id, reason: "cancel_a_cold" });
      border.finishLoad();
      stop.finishLoad();
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, false);
      assert.equal(rA.dispatched, false);
      assert.equal(rA.errorCode, "cancelled");
      assert.equal(rB.ok, true);
      assert.equal(rB.dispatched, true);
      assert.deepEqual(dispatchedPids, [6302], "only uncancelled B may dispatch after cold HUD finishes");
    } finally {
      env.ctrl.destroy();
    }
  }

  {
    let nativeCalls = 0;
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async () => {
        nativeCalls += 1;
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cRevA" };
      const oB = { account_id: "u1", conversation_id: "cRevB" };
      const wA = { pid: 6401, window_number: 641, window_title: "RevWinA" };
      const wB = { pid: 6402, window_number: 642, window_title: "RevWinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });

      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oB, bindingId: bB.binding_id });

      const { border, stop } = await waitForTwoOverlayWindows(env.instances);
      env.ctrl.setEnabled(false);

      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, false);
      assert.equal(rB.ok, false);
      assert.equal(rA.dispatched, false);
      assert.equal(rB.dispatched, false);
      assert.ok(rA.errorCode === "computer_use_not_enabled" || rA.errorCode === "cancelled");
      assert.ok(rB.errorCode === "computer_use_not_enabled" || rB.errorCode === "cancelled");
      assert.equal(nativeCalls, 0);

      border.finishLoad();
      stop.finishLoad();
      await sleep(20);
      assert.equal(nativeCalls, 0, "late finishLoad after revoke must never dispatch");
      const obs = env.ctrl.getHudObservationInternal();
      assert.equal(obs.window_visible, false);
      assert.equal(obs.stop_window_visible, false);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 5. Human takeover hitting Window A during >800ms cold HUD wait MUST still abort A before dispatch
  //    while distinct Window B proceeds once both HUD windows finish at 900ms!
  {
    const dispatchedPids = [];
    const env = createMultiSessionEnv({
      platform: "darwin",
      overlayOpts: { autoFinishLoad: false },
      scopedHandler: async (payload) => {
        dispatchedPids.push(payload.pid);
        return { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", pointerObservation: makeZeroPtrObs() };
      },
    });
    try {
      const oA = { account_id: "u1", conversation_id: "cTkA" };
      const oB = { account_id: "u1", conversation_id: "cTkB" };
      const wA = { pid: 6501, window_number: 651, window_title: "TkWinA" };
      const wB = { pid: 6502, window_number: 652, window_title: "TkWinB" };
      const bA = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oA, target: wA });
      const bB = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: oB, target: wB });

      const pA = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wA, element_identifier: "cbA" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bA.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oA, bindingId: bA.binding_id });
      const pB = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...wB, element_identifier: "cbB" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bB.session_frame_generation,
        timeout_ms: 1500,
      }, { sessionOwner: oB, bindingId: bB.binding_id });

      const { border, stop } = await waitForTwoOverlayWindows(env.instances);
      // Human clicks Window A while HUD is cold-loading!
      env.setForegroundWin({ pid: 9000, window_id: 99000, app_name: "HumanC", title: "C" });
      env.setPointerTargetWin({ valid: true, ambiguous: false, pid: 6501, window_id: 651 });
      env.triggerEvent({ event: "user_preempted", preemptKind: "mouse_button", retryAfterMs: 1500 });

      // Both HUD windows finish loading at 900ms (> old 800ms cap) -> A MUST stay aborted before dispatch, B succeeds!
      await sleep(900);
      border.finishLoad();
      stop.finishLoad();
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, false);
      assert.equal(rA.dispatched, false);
      assert.ok(
        rA.errorCode === "human_window_priority" || rA.errorCode === "cancelled",
        `human click on A during cold HUD must abort A before dispatch, got ${rA.errorCode}`,
      );
      assert.equal(rB.ok, true, `B must still complete after A takeover + 900ms cold HUD, got ${rB.errorCode}`);
      assert.equal(rB.dispatched, true);
      assert.deepEqual(dispatchedPids, [6502]);
    } finally {
      env.ctrl.destroy();
    }
  }
});
