"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

const { createComputerUseController } = require("../main/computerUse");
const { createMacosComputerUseBackend } = require("../main/computerUseMacos");

function httpJson(url, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw || "{}") });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    if (body != null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function makeFakeScreen() {
  const screen = new EventEmitter();
  const primary = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 25, width: 1512, height: 900 },
    scaleFactor: 2,
    rotation: 0,
  };
  screen.getAllDisplays = () => [primary];
  screen.getPrimaryDisplay = () => primary;
  screen.getCursorScreenPoint = () => ({ x: 400, y: 300 });
  return screen;
}

class MockHudWindow {
  constructor(opts = {}) {
    this.opts = opts;
    this.title = opts.title || "";
    this._visible = false;
    this._destroyed = false;
    this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
    this.sent = [];
    this.webContents = new EventEmitter();
    this.webContents.isDestroyed = () => this._destroyed;
    this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
    MockHudWindow.instances.push(this);
  }
  loadFile() {
    setImmediate(() => {
      if (!this._destroyed) this.webContents.emit("did-finish-load");
    });
    return Promise.resolve();
  }
  setIgnoreMouseEvents() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setBounds(b) { this.bounds = { ...b }; }
  getBounds() { return { ...this.bounds }; }
  showInactive() { this._visible = true; }
  hide() { this._visible = false; }
  isVisible() { return this._visible; }
  isDestroyed() { return this._destroyed; }
  destroy() { this._destroyed = true; this._visible = false; }
}
MockHudWindow.instances = [];

function createWindowIndependentEnv({
  windows = [
    { window_id: 1001, pid: 5001, app_name: "Notes", bundle_id: "com.apple.Notes", title: "Work Notes", is_on_screen: true, bounds: { x: 100, y: 100, width: 600, height: 420 } },
    { window_id: 1002, pid: 5002, app_name: "Calculator", bundle_id: "com.apple.calculator", title: "Calc", is_on_screen: true, bounds: { x: 760, y: 120, width: 320, height: 400 } },
  ],
  axTreesByWinId = null,
  captureWindowHandler = null,
  actionHandler = null,
  coordActionHandler = null,
  omitCoordAction = false,
  keyboardActionHandler = null,
  omitKeyboardAction = false,
  listWindowsOverride = null,
} = {}) {
  MockHudWindow.instances = [];
  let enabled = true;
  let emitEvent = null;
  let monitorGen = 0;
  let nextSigSeq = 0;
  let queuedSignals = [];
  let fgWindow = { pid: 9999, app_name: "FlopsDesktop", title: "Chat", window_id: 9999 };
  const sharedHardwareCalls = [];
  const windowCaptureCalls = [];
  const axInspectCalls = [];
  const scopedActionCalls = [];
  const scopedCoordActionCalls = [];
  const scopedKeyboardActionCalls = [];
  const cancelledOps = [];

  const defaultTree = (wid, pid) => ({
    ok: true,
    pid,
    window_id: wid,
    window_title: windows.find((w) => w.window_id === wid)?.title || "Win",
    window_identifier: `win-${wid}`,
    window_bounds: windows.find((w) => w.window_id === wid)?.bounds || { x: 0, y: 0, width: 500, height: 400 },
    direct_ui_capable: true,
    truncated: false,
    secure_fields_redacted: 1,
    nodes: [
      {
        path: [0],
        depth: 1,
        role: "AXButton",
        identifier: `btn-save-${wid}`,
        title: "Save",
        enabled: true,
        focused: false,
        secure: false,
        supported_actions: ["press"],
        frame: { x: 20, y: 20, screen_x: 120, screen_y: 120, width: 80, height: 30 },
      },
      {
        path: [1],
        depth: 1,
        role: "AXCheckBox",
        identifier: `chk-sync-${wid}`,
        title: "Auto Sync",
        enabled: true,
        focused: false,
        secure: false,
        value: false,
        supported_actions: ["set_checkbox", "press"],
      },
      {
        path: [2],
        depth: 1,
        role: "AXTextField",
        identifier: `txt-note-${wid}`,
        title: "Title",
        enabled: true,
        focused: false,
        secure: false,
        value_settable: true,
        value: "Old",
        supported_actions: ["set_value"],
      },
      {
        path: [3],
        depth: 1,
        role: "AXSecureTextField",
        subrole: "AXSecureTextField",
        enabled: false,
        focused: false,
        secure: true,
        supported_actions: [],
      },
      {
        path: [4],
        depth: 1,
        role: "AXGroup",
        identifier: `canvas-${wid}`,
        title: "OpaqueCanvas",
        enabled: true,
        focused: false,
        secure: false,
        supported_actions: [],
      },
    ],
  });

  const pushTakeoverSignal = (sig) => {
    nextSigSeq += 1;
    const entry = {
      seq: nextSigSeq,
      monitorGen: monitorGen || 1,
      clockSource: "darwin_clock_uptime_raw_ns",
      eventTimeNs: String(1_000_000_000n + BigInt(nextSigSeq * 1000)),
      ...sig,
    };
    queuedSignals.push(entry);
    emitEvent?.({
      event: "user_preempted",
      preemptKind: sig.kind,
      controlEpoch: 10 + nextSigSeq,
      retryAfterMs: 1500,
      monitorGen: entry.monitorGen,
      signalSeq: entry.seq,
    });
    return entry;
  };

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: MockHudWindow,
    screen: makeFakeScreen(),
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 250,
    preemptStopGraceMs: 250,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: ({ onEvent }) => {
      emitEvent = onEvent;
      return {
        platform: "darwin",
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true, status: "granted" },
          screenRecording: { granted: true, status: "granted" },
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
          controlEpoch: 1,
          cooldownRemainingMs: 0,
          foregroundWindow: fgWindow,
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => fgWindow,
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0, activateWatch = false }) => {
          if (activateWatch) {
            monitorGen += 1;
            nextSigSeq = 0;
            queuedSignals = [];
          }
          const signals = queuedSignals.filter((s) => s.monitorGen === monitorGen && s.seq > afterSeq);
          return {
            ok: true,
            monitorGen,
            nextSeq: nextSigSeq,
            overflowed: false,
            monitorGenMismatch: false,
            signals,
          };
        },
        listWindows: async (opts) => (
          typeof listWindowsOverride === "function"
            ? listWindowsOverride(opts)
            : {
                ok: true,
                axTrusted: true,
                screenRecordingGranted: true,
                filteredSensitiveCount: 2,
                windows: windows.map((w) => ({ ...w })),
              }
        ),
        captureWindow: async (payload) => {
          windowCaptureCalls.push(payload);
          if (typeof captureWindowHandler === "function") {
            return captureWindowHandler(payload);
          }
          return {
            ok: true,
            base64: Buffer.from("\x89PNG\r\n\x1a\nmock").toString("base64"),
            mime_type: "image/png",
            window_id: payload.windowNumber,
            pid: payload.pid,
            origin_x: 100,
            origin_y: 100,
            logical_width: 600,
            logical_height: 420,
            image_width: 1200,
            image_height: 840,
            scale_factor: 2,
            coordinate_space: "window_logical",
          };
        },
        inspectWindowAxTree: async (payload) => {
          axInspectCalls.push(payload);
          if (axTreesByWinId && axTreesByWinId[payload.windowNumber]) {
            return axTreesByWinId[payload.windowNumber];
          }
          return defaultTree(payload.windowNumber, payload.pid);
        },
        performScopedAxAction: async (payload) => {
          scopedActionCalls.push(payload);
          if (typeof actionHandler === "function") {
            return actionHandler(payload);
          }
          return {
            ok: true,
            dispatched: true,
            changed: true,
            alreadyInTargetState: false,
            actualChecked: payload.action === "set_checkbox" ? payload.targetChecked : undefined,
            actualValue: payload.action === "set_value" ? payload.value : undefined,
            outcomeState: "verified",
            sideEffectPossible: true,
            retrySafe: false,
            matchedTarget: {
              role: payload.expectedRole,
              elementIdentifier: payload.elementIdentifier,
              elementTitle: payload.elementTitle,
            },
            pointerObservation: {
              version: 1,
              observationValid: true,
              windowComplete: true,
              invalidReasons: [],
              observedExternalMouseEvents: 0,
              observedOwnMouseEchoEvents: 0,
              controlEpochDelta: 0,
              netCursorDisplacement: 0,
            },
          };
        },
        ...(omitCoordAction
          ? {}
          : {
              performScopedWindowCoordAction: async (payload) => {
                scopedCoordActionCalls.push(payload);
                if (typeof coordActionHandler === "function") {
                  return coordActionHandler(payload);
                }
                return {
                  ok: true,
                  dispatched: true,
                  changed: null,
                  sideEffectPossible: true,
                  retrySafe: false,
                  outcomeState: "dispatched_coord",
                  deliveryChannel: "macos_nsevent_post_to_pid",
                  action: payload.action,
                  coordDeliveryProfile: payload.action === "drag"
                    ? "first_mouse_drag"
                    : (payload.action === "click" && payload.clickDelivery === "non_activating"
                      ? "non_activating_click"
                      : "standard"),
                  focusStolenByTarget: false,
                  stepsCompleted: payload.action === "drag" ? (payload.steps || 8) : 0,
                  dragInterrupted: false,
                  mouseUpReleased: true,
                  pointerAnchor: {
                    visibleOnScreen: true,
                    visibilityReason: "visible",
                    screenX: 100 + (payload.action === "drag" ? payload.toX : payload.x),
                    screenY: 100 + (payload.action === "drag" ? payload.toY : payload.y),
                  },
                  pointerObservation: {
                    version: 1,
                    observationValid: true,
                    windowComplete: true,
                    invalidReasons: [],
                    observedExternalMouseEvents: 0,
                    observedOwnMouseEchoEvents: 0,
                    controlEpochDelta: 0,
                    netCursorDisplacement: 0,
                  },
                };
              },
            }),
        ...(omitKeyboardAction
          ? {}
          : {
              performScopedWindowKeyboardAction: async (payload) => {
                scopedKeyboardActionCalls.push(payload);
                if (typeof keyboardActionHandler === "function") {
                  return keyboardActionHandler(payload);
                }
                return {
                  ok: true,
                  dispatched: true,
                  changed: null,
                  sideEffectPossible: true,
                  retrySafe: false,
                  outcomeState: "dispatched_keyboard",
                  deliveryChannel: "macos_nsevent_post_to_pid",
                  action: payload.action,
                  coordDeliveryProfile: payload.action === "drag"
                    ? "first_mouse_drag"
                    : (payload.action === "click" && payload.clickDelivery === "non_activating"
                      ? "non_activating_click"
                      : "standard"),
                  focusStolenByTarget: false,
                  charsDispatched: payload.action === "type" ? [...String(payload.text || "")].length : 1,
                  keyboardInterrupted: false,
                  keysReleased: true,
                  modifiersReleased: true,
                  pointerAnchor: payload.x !== undefined && payload.y !== undefined
                    ? {
                        visibleOnScreen: true,
                        visibilityReason: "visible",
                        screenX: 100 + payload.x,
                        screenY: 100 + payload.y,
                      }
                    : undefined,
                  pointerObservation: {
                    version: 1,
                    observationValid: true,
                    windowComplete: true,
                    invalidReasons: [],
                    observedExternalMouseEvents: 0,
                    observedOwnMouseEchoEvents: 0,
                    controlEpochDelta: 0,
                    netCursorDisplacement: 0,
                  },
                };
              },
            }),
        cancelScopedDirectUi: async (opId, reason) => {
          cancelledOps.push({ opId, reason });
          return { ok: true, matched: true };
        },
        moveMouse: async (pt) => { sharedHardwareCalls.push({ cmd: "moveMouse", pt }); return { ok: true }; },
        clickMouse: async (pt) => { sharedHardwareCalls.push({ cmd: "clickMouse", pt }); return { ok: true }; },
        dragMouse: async (fromPt, toPt) => { sharedHardwareCalls.push({ cmd: "dragMouse", fromPt, toPt }); return { ok: true }; },
        scrollMouse: async (pt) => { sharedHardwareCalls.push({ cmd: "scrollMouse", pt }); return { ok: true }; },
        typeText: async (text) => { sharedHardwareCalls.push({ cmd: "typeText", text }); return { ok: true }; },
        pressKey: async (spec) => { sharedHardwareCalls.push({ cmd: "pressKey", spec }); return { ok: true }; },
        captureDisplay: async () => ({ ok: true, base64: "AA==" }),
        destroy: () => {},
      };
    },
  });

  return {
    ctrl,
    emitEvent: (ev) => emitEvent?.(ev),
    pushTakeoverSignal,
    setFgWindow: (w) => { fgWindow = w; },
    sharedHardwareCalls,
    windowCaptureCalls,
    axInspectCalls,
    scopedActionCalls,
    scopedCoordActionCalls,
    scopedKeyboardActionCalls,
    cancelledOps,
  };
}

test("Hard shared_hardware gate: all 6 real-mouse/keyboard commands refuse without explicit control_mode='shared_hardware' (zero silent fallback)", async () => {
  const env = createWindowIndependentEnv();
  try {
    const cases = [
      ["mouse_move", { x: 10, y: 10 }],
      ["mouse_click", { x: 10, y: 10 }],
      ["mouse_drag", { from_x: 10, from_y: 10, to_x: 50, to_y: 50 }],
      ["mouse_scroll", { x: 10, y: 10, delta_y: 120 }],
      ["type", { text: "hello" }],
      ["press_key", { key: "enter" }],
    ];

    // Missing control_mode or wrong control_mode MUST fail synchronously BEFORE HUD/cursor/native
    for (const [cmd, args] of cases) {
      const rMissing = await env.ctrl.execCommand(cmd, args);
      assert.equal(rMissing.ok, false, `${cmd} without control_mode must fail`);
      assert.equal(rMissing.errorCode, "shared_hardware_mode_required");
      assert.equal(rMissing.required_control_mode, "shared_hardware");

      const rWrong = await env.ctrl.execCommand(cmd, { ...args, control_mode: "independent_window" });
      assert.equal(rWrong.ok, false, `${cmd} with non-shared control_mode must fail`);
      assert.equal(rWrong.errorCode, "shared_hardware_mode_required");
    }
    assert.equal(env.sharedHardwareCalls.length, 0, "refused shared commands must make ZERO native mouse/key calls");
    assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "hidden", "refused shared commands must NOT pop HUD");

    // Explicit control_mode='shared_hardware' succeeds with full protection
    const okClick = await env.ctrl.execCommand("mouse_click", {
      control_mode: "shared_hardware",
      shared_reason: "canvas draw",
      x: 20,
      y: 30,
    });
    assert.equal(okClick.ok, true);
    assert.equal(env.sharedHardwareCalls.length, 1);
  } finally {
    env.ctrl.destroy();
  }
});

test("P0-1 & P0-2 end-to-end: list_windows, bind_window privacy/conflict, window_observe secure redaction, and concurrent 2-session window_action with zero real-mouse fallback", async () => {
  const ownerA = { account_id: "acct-1", conversation_id: "conv-A" };
  const ownerB = { account_id: "acct-1", conversation_id: "conv-B" };
  let activeInFlight = 0;
  let maxConcurrent = 0;
  const resolvers = [];

  const env = createWindowIndependentEnv({
    actionHandler: async (payload) => {
      activeInFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, activeInFlight);
      await new Promise((r) => resolvers.push(r));
      activeInFlight -= 1;
      return {
        ok: true,
        dispatched: true,
        changed: true,
        alreadyInTargetState: false,
        actualChecked: payload.action === "set_checkbox" ? payload.targetChecked : undefined,
        actualValue: payload.action === "set_value" ? payload.value : undefined,
        outcomeState: "verified",
        sideEffectPossible: true,
        retrySafe: false,
        matchedTarget: { role: payload.expectedRole, elementIdentifier: payload.elementIdentifier, elementTitle: payload.elementTitle },
        pointerObservation: {
          version: 1,
          observationValid: true,
          windowComplete: true,
          invalidReasons: [],
          observedExternalMouseEvents: 0,
          observedOwnMouseEchoEvents: 0,
          controlEpochDelta: 0,
          netCursorDisplacement: 0,
        },
      };
    },
  });

  const bridge = await env.ctrl.startBridgeServer();
  try {
    // 0. /health advertises window_direct_ui_supported=true on macOS
    const health = await httpJson(`${bridge.url}/health`);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.window_direct_ui_supported, true);

    // 1. list_windows returns sanitized windows + display_id + filtered_sensitive_count without lighting HUD
    const listRes = await env.ctrl.execCommand("list_windows", {}, { sessionOwner: ownerA });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.mode, "independent_window");
    assert.equal(listRes.filtered_sensitive_count, 2);
    assert.equal(listRes.windows.length, 2);
    assert.equal(listRes.windows[0].display_id, "1");
    assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "hidden", "list_windows must NOT pop HUD");

    // 2. bind_window rejects missing owner, forged/sensitive window, and cross-session conflict without leaking owner IDs
    const noOwner = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 });
    assert.equal(noOwner.ok, false);
    assert.equal(noOwner.errorCode, "session_owner_required");

    const sensitiveOrMissing = await env.ctrl.execCommand("bind_window", { pid: 999, window_id: 99999 }, { sessionOwner: ownerA });
    assert.equal(sensitiveOrMissing.ok, false);
    assert.equal(sensitiveOrMissing.errorCode, "target_not_found_or_sensitive");

    const bindA = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
    assert.equal(bindA.ok, true);
    assert.equal(bindA.mode, "independent_window");

    // Idempotent re-bind by same conversation returns existing binding
    const bindAAgain = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
    assert.equal(bindAAgain.ok, true);
    assert.equal(bindAAgain.reused, true);
    assert.equal(bindAAgain.binding_id, bindA.binding_id);

    // Different conversation binding same window is rejected without leaking ownerA's IDs
    const conflict = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerB });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.errorCode, "target_window_conflict");
    assert.equal(String(conflict.error).includes("conv-A"), false);

    // Session B binds Window B cleanly
    const bindB = await env.ctrl.execCommand("bind_window", { pid: 5002, window_id: 1002 }, { sessionOwner: ownerB });
    assert.equal(bindB.ok, true);

    // 3. window_observe returns screenshot + privacy-filtered AX tree (secure password field has NO element_ref & NO value)
    const obsA = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id }, { sessionOwner: ownerA });
    const obsB = await env.ctrl.execCommand("window_observe", { binding_id: bindB.binding_id }, { sessionOwner: ownerB });
    assert.equal(obsA.ok, true);
    assert.equal(obsB.ok, true);
    assert.equal(obsA.screenshot.ok, true);
    assert.equal(obsA.ui_tree.ok, true);
    assert.equal(obsA.ui_tree.secure_fields_redacted, 1);

    const secureNodeA = obsA.ui_tree.nodes.find((n) => n.secure === true);
    assert.ok(secureNodeA);
    assert.equal(secureNodeA.element_ref, null);
    assert.equal(secureNodeA.actionable, false);
    assert.equal("value" in secureNodeA, false);

    // Unsupported action on element refuses cleanly with independent_action_unsupported & fallback_refused=true
    const btnA = obsA.ui_tree.nodes.find((n) => n.identifier === "btn-save-1001");
    const unsupRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA.session_frame_generation,
      element_ref: btnA.element_ref,
      action: "set_value",
      value: "nope",
    }, { sessionOwner: ownerA });
    assert.equal(unsupRes.ok, false);
    assert.equal(unsupRes.errorCode, "independent_action_unsupported");
    assert.equal(unsupRes.fallback_refused, true);
    assert.equal(env.sharedHardwareCalls.length, 0);

    // 4. True concurrent 2-session window_action (Session A set_checkbox on Win A, Session B set_value on Win B)
    const chkA = obsA.ui_tree.nodes.find((n) => n.identifier === "chk-sync-1001");
    const txtB = obsB.ui_tree.nodes.find((n) => n.identifier === "txt-note-1002");

    const pActA = env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA.session_frame_generation,
      element_ref: chkA.element_ref,
      action: "set_checkbox",
      expected_checked: false,
      target_checked: true,
    }, { sessionOwner: ownerA, taskId: "task-a1" });

    const pActB = env.ctrl.execCommand("window_action", {
      binding_id: bindB.binding_id,
      expected_session_frame_generation: obsB.session_frame_generation,
      element_ref: txtB.element_ref,
      action: "set_value",
      value: "Updated Note",
    }, { sessionOwner: ownerB, taskId: "task-b1" });

    // Wait until BOTH native workers are concurrently executing
    for (let i = 0; i < 40 && resolvers.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(maxConcurrent, 2, "Session A and Session B must overlap concurrently on distinct windows");

    while (resolvers.length > 0) resolvers.shift()();
    const [resA, resB] = await Promise.all([pActA, pActB]);
    assert.equal(resA.ok, true);
    assert.equal(resA.actual_checked, true);
    assert.equal(resB.ok, true);
    assert.equal(resB.actual_value, "Updated Note");
    assert.equal(env.sharedHardwareCalls.length, 0, "independent actions must NEVER touch real mouse/keyboard");

    // 5. After dispatch, old frame_generation and element_ref are invalidated
    const staleAct = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA.session_frame_generation,
      element_ref: chkA.element_ref,
      action: "press",
    }, { sessionOwner: ownerA });
    assert.equal(staleAct.ok, false);
    assert.equal(staleAct.errorCode, "stale_frame_generation");

    // 6. Unbind cleans up binding
    const unbindA = await env.ctrl.execCommand("unbind_window", { binding_id: bindA.binding_id }, { sessionOwner: ownerA });
    assert.equal(unbindA.ok, true);
    assert.equal(unbindA.unbound, true);
  } finally {
    env.ctrl.destroy();
  }
});

test("Human takeover rules in independent mode: casual mouse_move keeps sessions & HUD alive; click A stops ONLY A while B continues; keyboard event-time target vs unproven macOS HID refusal", async () => {
  const ownerA = { account_id: "acct-1", conversation_id: "conv-A" };
  const ownerB = { account_id: "acct-1", conversation_id: "conv-B" };
  const runId = "run-indep-1";
  const visualIdA = "a".repeat(32);
  const visualIdB = "b".repeat(32);

  // Part 1: Casual mouse_move + Click Window A -> ONLY A aborts, B completes & keeps independent HUD alive!
  {
    const resolversByWin = new Map();
    const env = createWindowIndependentEnv({
      actionHandler: async (payload) => {
        await new Promise((r) => resolversByWin.set(payload.windowNumber, r));
        if (env.cancelledOps.some((c) => c.opId === payload.operationId)) {
          return {
            ok: false,
            errorCode: "human_window_priority",
            error: "Aborted by human window priority",
            dispatched: false,
            changed: false,
            sideEffectPossible: false,
            retrySafe: true,
            outcomeState: "rejected_before_dispatch",
          };
        }
        return { ok: true, dispatched: true, changed: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false };
      },
    });
    try {
      const bindA = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
      const bindB = await env.ctrl.execCommand("bind_window", { pid: 5002, window_id: 1002 }, { sessionOwner: ownerB });
      const obsA = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id }, { sessionOwner: ownerA, runId, computerUseVisualId: visualIdA });
      const obsB = await env.ctrl.execCommand("window_observe", { binding_id: bindB.binding_id }, { sessionOwner: ownerB, runId, computerUseVisualId: visualIdB });

      // Independent visual holds are active on HUD!
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "active");

      // Casual mouse_move MUST NOT hide independent visual hold HUD!
      env.emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: 5, retryAfterMs: 1500 });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "active", "casual mouse_move must NOT kill independent HUD");

      const btnA = obsA.ui_tree.nodes.find((n) => n.identifier === "btn-save-1001");
      const btnB = obsB.ui_tree.nodes.find((n) => n.identifier === "btn-save-1002");

      const pA = env.ctrl.execCommand("window_action", {
        binding_id: bindA.binding_id,
        expected_session_frame_generation: obsA.session_frame_generation,
        element_ref: btnA.element_ref,
        action: "press",
      }, { sessionOwner: ownerA, runId, computerUseVisualId: visualIdA });

      const pB = env.ctrl.execCommand("window_action", {
        binding_id: bindB.binding_id,
        expected_session_frame_generation: obsB.session_frame_generation,
        element_ref: btnB.element_ref,
        action: "press",
      }, { sessionOwner: ownerB, runId, computerUseVisualId: visualIdB });

      for (let i = 0; i < 40 && resolversByWin.size < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(resolversByWin.size, 2);

      // Casual mouse_move while BOTH are in flight -> ZERO cancellations!
      env.emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: 6, retryAfterMs: 1500 });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(env.cancelledOps.length, 0, "casual mouse_move must NOT cancel independent ops");

      // Human clicks Window A -> ONLY Session A is cancelled, Session B stays uncancelled!
      env.pushTakeoverSignal({
        kind: "mouse_button",
        eventTimeTargetProven: true,
        hitWindow: { valid: true, pid: 5001, window_id: 1001 },
        fgWindow: { valid: true, pid: 9999, window_id: 9999 },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(env.cancelledOps.length, 1, "only Window A op must be cancelled");

      resolversByWin.get(1001)();
      resolversByWin.get(1002)();
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.ok, false);
      assert.equal(rA.errorCode, "human_window_priority");
      assert.equal(rB.ok, true, "Window B must continue and succeed when human clicks Window A");
    } finally {
      env.ctrl.destroy();
    }
  }

  // Part 2: Keyboard with reliable event-time target Window A -> ONLY A stops, B continues;
  //         Keyboard WITHOUT event-time target (macOS HID tap) -> safe refusal with explicit keyboard_target_attribution
  {
    const resolversByWin = new Map();
    const env = createWindowIndependentEnv({
      actionHandler: async (payload) => {
        await new Promise((r) => resolversByWin.set(payload.windowNumber, r));
        const cancelEntry = env.cancelledOps.find((c) => c.opId === payload.operationId);
        if (cancelEntry) {
          return {
            ok: false,
            errorCode: cancelEntry.reason,
            error: "Aborted",
            dispatched: false,
            changed: false,
            sideEffectPossible: false,
            retrySafe: true,
            outcomeState: "rejected_before_dispatch",
          };
        }
        return { ok: true, dispatched: true, changed: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false };
      },
    });
    try {
      const bindA = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
      const bindB = await env.ctrl.execCommand("bind_window", { pid: 5002, window_id: 1002 }, { sessionOwner: ownerB });
      const obsA = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id }, { sessionOwner: ownerA });
      const obsB = await env.ctrl.execCommand("window_observe", { binding_id: bindB.binding_id }, { sessionOwner: ownerB });
      const btnA = obsA.ui_tree.nodes.find((n) => n.identifier === "btn-save-1001");
      const btnB = obsB.ui_tree.nodes.find((n) => n.identifier === "btn-save-1002");

      // 2a. Reliably attributed keyboard event on Window A -> ONLY A cancelled, B succeeds!
      const pA1 = env.ctrl.execCommand("window_action", {
        binding_id: bindA.binding_id,
        expected_session_frame_generation: obsA.session_frame_generation,
        element_ref: btnA.element_ref,
        action: "press",
      }, { sessionOwner: ownerA });
      const pB1 = env.ctrl.execCommand("window_action", {
        binding_id: bindB.binding_id,
        expected_session_frame_generation: obsB.session_frame_generation,
        element_ref: btnB.element_ref,
        action: "press",
      }, { sessionOwner: ownerB });
      for (let i = 0; i < 40 && resolversByWin.size < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      env.pushTakeoverSignal({
        kind: "keyboard",
        eventTimeTargetProven: true,
        fgWindow: { valid: true, pid: 5001, window_id: 1001 },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(env.cancelledOps.length, 1);
      resolversByWin.get(1001)();
      resolversByWin.get(1002)();
      const [rA1, rB1] = await Promise.all([pA1, pB1]);
      assert.equal(rA1.ok, false);
      assert.equal(rA1.errorCode, "human_window_priority");
      assert.equal(rB1.ok, true);

      // 2b. Unproven macOS HID keyboard event -> safe refusal with explicit attribution metadata (honest platform limitation)
      resolversByWin.clear();
      const obsB2 = await env.ctrl.execCommand("window_observe", { binding_id: bindB.binding_id }, { sessionOwner: ownerB });
      const btnB2 = obsB2.ui_tree.nodes.find((n) => n.identifier === "btn-save-1002");
      const pB2 = env.ctrl.execCommand("window_action", {
        binding_id: bindB.binding_id,
        expected_session_frame_generation: obsB2.session_frame_generation,
        element_ref: btnB2.element_ref,
        action: "press",
      }, { sessionOwner: ownerB });
      for (let i = 0; i < 40 && !resolversByWin.has(1002); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      env.pushTakeoverSignal({
        kind: "keyboard",
        eventTimeTargetProven: false,
        fgWindow: { valid: false, ambiguous: true, pid: 0, window_id: 0 },
      });
      await new Promise((r) => setTimeout(r, 30));
      resolversByWin.get(1002)();
      const rB2 = await pB2;
      assert.equal(rB2.ok, false);
      assert.equal(rB2.errorCode, "human_keyboard_conservative_pause");
      assert.equal(rB2.keyboard_target_attribution, "unproven_event_time_target");
      assert.match(rB2.error, /事件时刻目标窗口/);
    } finally {
      env.ctrl.destroy();
    }
  }
});

test("macOS adapter & native macos.mm source contracts: legacy addon fails closed; sensitive windows & AXSecureTextField privacy invariants enforced", async () => {
  // Legacy addon lacking listWindows/captureWindow/inspectWindowAxTree/performScopedAxAction fails closed cleanly
  const legacyBackend = createMacosComputerUseBackend({
    addonPath: "/fake/legacy.node",
    loadAddon: () => {
      const readSt = () => ({
        ok: true,
        abiVersion: 3,
        accessibilityGranted: true,
        screenRecordingGranted: true,
        listenerHealthy: true,
        faultListenerLost: false,
      });
      return {
        abiVersion: 3,
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
        startMonitor: async () => ({ ok: true }),
        setEventCallback: () => {},
      };
    },
    systemPreferences: {
      isTrustedAccessibilityClient: () => true,
      getMediaAccessStatus: () => "granted",
    },
  });
  assert.equal(legacyBackend.supportsWindowDirectUi(), false);
  assert.equal((await legacyBackend.listWindows()).errorCode, "window_direct_ui_unsupported");
  assert.equal((await legacyBackend.captureWindow({ pid: 100, windowNumber: 200 })).errorCode, "window_direct_ui_unsupported");
  assert.equal((await legacyBackend.inspectWindowAxTree({ pid: 100, windowNumber: 200 })).errorCode, "window_direct_ui_unsupported");
  assert.equal((await legacyBackend.performScopedAxAction({
    operationId: "op1",
    targetKey: "pid:100|wid_num:200",
    pid: 100,
    windowNumber: 200,
    action: "press",
    baselineSignalSeq: 0,
    baselineMonitorGen: 1,
  })).errorCode, "window_direct_ui_unsupported");
  legacyBackend.destroy();

  // Static native source contract verification on macos.mm
  const src = fs.readFileSync(path.join(__dirname, "../native/computer-use/macos.mm"), "utf8");
  assert.match(src, /IsSensitiveMacosProcess/);
  assert.match(src, /com\.apple\.securityagent/);
  assert.match(src, /com\.1password/);
  assert.match(src, /IsSensitiveAxElement/);
  assert.match(src, /axsecuretextfield/);
  assert.match(src, /initWithDesktopIndependentWindow:/);
  assert.match(src, /SCScreenshotManager captureImageWithFilter:/);
  assert.match(src, /\{"listWindows",\s*nullptr,\s*ListWindowsApi/);
  assert.match(src, /\{"captureWindow",\s*nullptr,\s*CaptureWindowApi/);
  assert.match(src, /\{"inspectWindowAxTree",\s*nullptr,\s*InspectWindowAxTreeApi/);
  assert.match(src, /\{"performScopedAxAction",\s*nullptr,\s*PerformScopedAxActionApi/);
  assert.match(src, /EvaluateTargetPointVisibility/);
  assert.match(src, /target_point_occluded/);
  assert.match(src, /window_minimized_or_offscreen/);
  assert.match(src, /kCGWindowListOptionIncludingWindow/);
  assert.match(src, /targetWindowId/);
  assert.match(src, /SetPropBool\(env,\s*obj,\s*"exactLookup"/);
  assert.match(src, /QueryExactCgWindowBoundsForPid/);
  assert.match(src, /IsSystemWindowChromeNode/);
  assert.match(src, /IsKnownChromiumBrowserBundle/);
  assert.match(src, /CFSTR\("AXManualAccessibility"\)/);
  assert.match(src, /CFSTR\("AXEnhancedUserInterface"\)/);
  assert.match(src, /SetPropBool\(env,\s*obj,\s*"only_system_window_chrome"/);
  assert.match(src, /SetPropString\(env,\s*obj,\s*"ax_activation"/);
  // Security invariant: sensitive-process check MUST precede any Chromium/Electron AX wake-up write
  const inspectStart = src.indexOf("InspectWindowAxTreeApi(");
  assert.ok(inspectStart > 0);
  const inspectBody = src.slice(inspectStart, inspectStart + 24000);
  const sensIdx = inspectBody.indexOf("IsSensitiveMacosProcess(");
  const manualIdx = inspectBody.indexOf('CFSTR("AXManualAccessibility")');
  const enhIdx = inspectBody.indexOf('CFSTR("AXEnhancedUserInterface")');
  assert.ok(sensIdx > 0 && manualIdx > sensIdx && enhIdx > manualIdx, "IsSensitiveMacosProcess MUST guard AXManualAccessibility and AXEnhancedUserInterface");
});

test("Multi-display independent HUD/Stop + per-session click-through AI pointers + occluded/moved/minimized accuracy + fail-closed click-through", async () => {
  const { createSessionPointerOverlayManager } = require("../main/computerUsePointers");

  // Dual-display screen: Display 1 [0..1512), Display 2 [1512..3432)
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, workArea: { x: 1512, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  const windowsCreated = [];
  let failNextPointerClickThrough = false;
  class DualMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.clickThrough = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.loadedFile = "";
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      windowsCreated.push(this);
    }
    loadFile(fp) {
      this.loadedFile = fp;
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents(flag) {
      if (failNextPointerClickThrough && this.title.includes("Independent AI Pointers")) {
        failNextPointerClickThrough = false;
        throw new Error("simulated click-through failure");
      }
      this.clickThrough = Boolean(flag);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() {
      assert.equal(this.opts.focusable, false, "overlay window MUST be non-focusable");
      if (this.title.includes("Independent AI Pointers")) {
        assert.equal(this.clickThrough, true, "pointer overlay MUST enable click-through BEFORE showInactive");
      }
      this._visible = true;
    }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  let enabled = true;
  let emitEvent = null;
  let monitorGen = 0;
  let nextSigSeq = 0;
  let queuedSignals = [];
  const resolvers = new Map();
  let nextAnchorOverride = new Map();
  const ipcHandlers = new Map();
  const mockIpcMain = { handle: (ch, fn) => ipcHandlers.set(ch, fn) };

  const winList = [
    { window_id: 2001, pid: 6001, app_name: "SecretTitleAppA", bundle_id: "com.example.a", title: "Private Doc A", is_on_screen: true, bounds: { x: 100, y: 100, width: 600, height: 420 } },
    { window_id: 2002, pid: 6002, app_name: "SecretTitleAppB", bundle_id: "com.example.b", title: "Private Doc B", is_on_screen: true, bounds: { x: 1700, y: 150, width: 600, height: 420 } },
  ];

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: DualMockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 300,
    preemptStopGraceMs: 300,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: ({ onEvent }) => {
      emitEvent = onEvent;
      return {
        platform: "darwin",
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true },
          screenRecording: { granted: true },
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
          controlEpoch: 1,
          cooldownRemainingMs: 0,
          foregroundWindow: { pid: 9999, app_name: "Chat", window_id: 9999 },
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 9999, app_name: "Chat", window_id: 9999 }),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "2000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0, activateWatch = false }) => {
          if (activateWatch) { monitorGen += 1; nextSigSeq = 0; queuedSignals = []; }
          return { ok: true, monitorGen, nextSeq: nextSigSeq, overflowed: false, monitorGenMismatch: false, signals: queuedSignals.filter((s) => s.monitorGen === monitorGen && s.seq > afterSeq) };
        },
        listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, filteredSensitiveCount: 0, windows: winList }),
        captureWindow: async (p) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 600, logical_height: 420 }),
        inspectWindowAxTree: async (p) => {
          const w = winList.find((x) => x.window_id === p.windowNumber);
          const customAnchor = nextAnchorOverride.get(p.windowNumber);
          return {
            ok: true,
            pid: p.pid,
            window_id: p.windowNumber,
            window_title: w.title,
            window_bounds: w.bounds,
            window_visible_on_screen: customAnchor ? customAnchor.visibleOnScreen : true,
            window_visibility_reason: customAnchor ? customAnchor.visibilityReason : "visible",
            direct_ui_capable: true,
            truncated: false,
            secure_fields_redacted: 0,
            nodes: [
              {
                path: [0],
                depth: 1,
                role: "AXButton",
                identifier: `btn-${p.windowNumber}`,
                title: "Go",
                enabled: true,
                focused: false,
                secure: false,
                frame: {
                  x: 40,
                  y: 40,
                  screen_x: w.bounds.x + 40,
                  screen_y: w.bounds.y + 40,
                  width: 80,
                  height: 30,
                  visible_on_screen: customAnchor ? customAnchor.visibleOnScreen : true,
                  visibility_reason: customAnchor ? customAnchor.visibilityReason : "visible",
                },
                supported_actions: ["press"],
              },
            ],
          };
        },
        performScopedAxAction: async (p) => {
          await new Promise((r) => resolvers.set(p.windowNumber, r));
          const w = winList.find((x) => x.window_id === p.windowNumber);
          const anchor = nextAnchorOverride.get(p.windowNumber) || {
            visibleOnScreen: true,
            visibilityReason: "visible",
            screenX: w.bounds.x + 80,
            screenY: w.bounds.y + 55,
            width: 80,
            height: 30,
          };
          return {
            ok: true,
            dispatched: true,
            changed: true,
            outcomeState: "verified",
            sideEffectPossible: true,
            retrySafe: false,
            pointerAnchor: anchor,
          };
        },
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
        destroy: () => {},
      };
    },
  });

  ctrl.registerIpcHandlers(mockIpcMain);
  const ownerA = { account_id: "acct-secret-A", conversation_id: "conv-secret-A" };
  const ownerB = { account_id: "acct-secret-B", conversation_id: "conv-secret-B" };

  try {
    // 1. Bind & observe Window A on Display 1 and Window B on Display 2 concurrently!
    const bA = await ctrl.execCommand("bind_window", { pid: 6001, window_id: 2001 }, { sessionOwner: ownerA });
    const bB = await ctrl.execCommand("bind_window", { pid: 6002, window_id: 2002 }, { sessionOwner: ownerB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    assert.equal(bA.window.display_id, "1");
    assert.equal(bB.window.display_id, "2");

    const obsA = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, runId: "r1", computerUseVisualId: "1".repeat(32) });
    const obsB = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB, runId: "r2", computerUseVisualId: "2".repeat(32) });
    assert.equal(obsA.ok, true);
    assert.equal(obsB.ok, true);
    assert.equal(obsA.pointer_indicator.visible_on_screen, true);
    assert.equal(obsA.pointer_indicator.display_id, "1");
    assert.equal(obsA.pointer_indicator.is_os_hardware_cursor, false);
    assert.equal(obsB.pointer_indicator.visible_on_screen, true);
    assert.equal(obsB.pointer_indicator.display_id, "2");
    assert.notEqual(obsA.pointer_indicator.slot_number, obsB.pointer_indicator.slot_number);
    assert.notEqual(obsA.pointer_indicator.accent_color, obsB.pointer_indicator.accent_color);

    // Verify ZERO sensitive strings leaked into pointer overlay IPC payloads!
    const pointerWins = windowsCreated.filter((w) => w.title.includes("Independent AI Pointers"));
    assert.equal(pointerWins.length, 2, "Display 1 and Display 2 each have their own click-through pointer overlay");
    const serializedPayloads = JSON.stringify(pointerWins.flatMap((w) => w.sent));
    for (const secret of ["acct-secret-A", "conv-secret-A", "acct-secret-B", "conv-secret-B", "Private Doc A", "Private Doc B", "SecretTitleAppA"]) {
      assert.equal(serializedPayloads.includes(secret), false, `pointer overlay must NEVER leak '${secret}'`);
    }

    // 2. Concurrent cross-display window_action on Display 1 + Display 2 BOTH succeed (no hud_cross_display_conflict!)
    const pA = ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA.session_frame_generation,
      element_ref: obsA.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA, runId: "r1", computerUseVisualId: "1".repeat(32) });

    const pB = ctrl.execCommand("window_action", {
      binding_id: bB.binding_id,
      expected_session_frame_generation: obsB.session_frame_generation,
      element_ref: obsB.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerB, runId: "r2", computerUseVisualId: "2".repeat(32) });

    for (let i = 0; i < 40 && resolvers.size < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(resolvers.size, 2, "Display 1 & Display 2 product window_actions run concurrently");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal().sort(), ["1", "2"], "BOTH displays have active HUD/Emergency Stop simultaneously");

    // Casual mouse_move keeps BOTH independent pointers & BOTH display HUDs alive!
    emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: 9, retryAfterMs: 1500 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.getSessionPointersSnapshotInternal().visible_pointer_count, 2);

    // 3. Window A moved to Display 2 during action, Window B became occluded during action -> live pointerAnchor updates accurately!
    nextAnchorOverride.set(2001, { visibleOnScreen: true, visibilityReason: "visible", screenX: 1900, screenY: 300, width: 80, height: 30 });
    nextAnchorOverride.set(2002, { visibleOnScreen: false, visibilityReason: "target_point_occluded" });
    resolvers.get(2001)();
    resolvers.get(2002)();
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.ok, true);
    assert.equal(resA.pointer_indicator.visible_on_screen, true);
    assert.equal(resA.pointer_indicator.display_id, "2", "moved Window A pointer migrated accurately to Display 2");
    assert.equal(resB.ok, true);
    assert.equal(resB.pointer_indicator.visible_on_screen, false, "occluded Window B pointer MUST hide instead of floating over foreground app");
    assert.equal(resB.pointer_indicator.visibility_reason, "target_point_occluded");

    // 4. Minimized window observation also hides pointer honestly!
    nextAnchorOverride.set(2001, { visibleOnScreen: false, visibilityReason: "window_minimized_or_offscreen" });
    const obsMin = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(obsMin.ok, true);
    assert.equal(obsMin.pointer_indicator.visible_on_screen, false);
    assert.equal(obsMin.pointer_indicator.visibility_reason, "window_minimized_or_offscreen");
    assert.equal(ctrl.getSessionPointersSnapshotInternal().visible_pointer_count, 0);

    // 5. Clicking Display 2's Emergency Stop IPC sender is authorized & disables everything immediately!
    const stopWins = windowsCreated.filter((w) => String(w.loadedFile).endsWith("computer-use-hud.html"));
    assert.ok(stopWins.length >= 2, "Each active display must have its own Emergency Stop window");
    const stopHandler = ipcHandlers.get("computer-use:hud:emergency-stop");
    const stopRes = stopHandler({ sender: stopWins[stopWins.length - 1].webContents });
    assert.equal(stopRes.ok, true);
    assert.equal(enabled, false);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);
  } finally {
    ctrl.destroy();
  }

  // 6. Fail-closed click-through test on pointer overlay manager
  failNextPointerClickThrough = true;
  const failMgr = createSessionPointerOverlayManager({
    BrowserWindow: DualMockWin,
    platform: "darwin",
    isEnabled: () => true,
    isDestroyed: () => false,
  });
  const failRes = failMgr.updateSessionPointer("b-fail", {
    anchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: 200, screenY: 200 },
    resolveDisplayForPoint: () => ({ display_id: "1", origin_x: 0, origin_y: 0, logical_width: 1512, logical_height: 982 }),
  });
  assert.equal(failRes.visible_on_screen, false);
  assert.equal(failRes.visibility_reason, "overlay_click_through_failed");
  failMgr.destroy();

  // 7. Execute real computerUseCursorPreload.js against minimal DOM verifying simultaneous 2-session pointer rendering & single-slot removal
  const Module = require("node:module");
  const listeners = new Map();
  const mockIpcRenderer = { on: (ch, fn) => listeners.set(ch, fn) };
  const makeNode = (tag) => {
    const node = {
      tagName: tag,
      className: "",
      dataset: {},
      style: {},
      attrs: {},
      children: [],
      textContent: "",
      removed: false,
      classList: {
        set: new Set(),
        add(c) { this.set.add(c); },
        remove(c) { this.set.delete(c); },
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(c) { this.children.push(c); c.parent = this; return c; },
      remove() {
        this.removed = true;
        if (this.parent) {
          this.parent.children = this.parent.children.filter((x) => x !== this);
        }
      },
    };
    return node;
  };
  const domById = {
    "ai-cursor": makeNode("div"),
    "cursor-badge": makeNode("span"),
    canvas: makeNode("div"),
    "drag-line": makeNode("line"),
    "drag-start-dot": makeNode("circle"),
    "session-pointers-layer": makeNode("div"),
  };
  const origWin = global.window;
  const origDoc = global.document;
  const origLoad = Module._load;
  let domReadyCb = null;
  try {
    global.window = { addEventListener: (ev, fn) => { if (ev === "DOMContentLoaded") domReadyCb = fn; } };
    global.document = {
      getElementById: (id) => domById[id] || null,
      createElement: (tag) => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
    };
    Module._load = function patchedLoad(req, parent, isMain) {
      if (req === "electron") return { ipcRenderer: mockIpcRenderer };
      return origLoad.call(this, req, parent, isMain);
    };
    const preloadPath = require.resolve("../bridge/computerUseCursorPreload.js");
    delete require.cache[preloadPath];
    require(preloadPath);
    assert.equal(typeof domReadyCb, "function");
    domReadyCb();

    const syncHandler = listeners.get("computer-use:pointers:sync");
    assert.equal(typeof syncHandler, "function");

    // Render 2 simultaneous independent pointers with distinct colors & badges
    syncHandler({}, {
      pointers: [
        { pointerId: "slot_1", slotNumber: 1, accentColor: "#0ea5e9", x: 110, y: 220, badge: "AI #1 · 点击", active: true, ripple: true },
        { pointerId: "slot_2", slotNumber: 2, accentColor: "#8b5cf6", x: 480, y: 310, badge: "AI #2 · 填值", active: true, ripple: false },
      ],
    });
    assert.equal(domById["session-pointers-layer"].children.length, 2);
    assert.equal(domById["session-pointers-layer"].children[0].style.transform, "translate3d(110px, 220px, 0)");
    assert.equal(domById["session-pointers-layer"].children[1].style.transform, "translate3d(480px, 310px, 0)");
    assert.ok(domById.canvas.children.some((c) => c.className === "ripple" && c.style.borderColor === "#0ea5e9"));

    // Remove slot_1 only -> slot_2 remains untouched!
    syncHandler({}, {
      pointers: [
        { pointerId: "slot_2", slotNumber: 2, accentColor: "#8b5cf6", x: 500, y: 320, badge: "AI #2 · 填值", active: true, ripple: false },
      ],
    });
    assert.equal(domById["session-pointers-layer"].children.length, 1);
    assert.equal(domById["session-pointers-layer"].children[0].dataset.pointerId, "slot_2");
  } finally {
    Module._load = origLoad;
    global.window = origWin;
    global.document = origDoc;
  }
});

test("bind_window avoids 64-window offscreen truncation while preserving sensitive-window & overlay rejection", async () => {
  const { createMacosComputerUseBackend } = require("../main/computerUseMacos");

  // 1. Verify macOS adapter forwards targetPid and targetWindowId to native addon.listWindows
  const forwardedCalls = [];
  const macBackend = createMacosComputerUseBackend({
    addonPath: "/fake/modern.node",
    loadAddon: () => {
      const readSt = () => ({
        ok: true,
        abiVersion: 3,
        accessibilityGranted: true,
        screenRecordingGranted: true,
        sessionLocked: false,
        secureInputActive: false,
        listenerHealthy: true,
        faultListenerLost: false,
      });
      return {
        abiVersion: 3,
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
        startMonitor: async () => ({ ok: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: () => ({ pid: 9999 }),
        cancelActive: () => ({ ok: true }),
        emergencyRelease: () => ({ ok: true }),
        listWindows: async (opts) => {
          forwardedCalls.push(opts);
          return { ok: true, axTrusted: true, screenRecordingGranted: true, exactLookup: true, filteredSensitiveCount: 0, windows: [] };
        },
        captureWindow: async () => ({ ok: true }),
        inspectWindowAxTree: async () => ({ ok: true }),
        performScopedAxAction: async () => ({ ok: true }),
        cancelScopedDirectUi: () => ({ ok: true }),
        drainTakeoverSignals: async () => ({ ok: true, signals: [] }),
        readMonotonicUptimeRawNs: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1" }),
        setEventCallback: () => {},
      };
    },
    systemPreferences: {
      isTrustedAccessibilityClient: () => true,
      getMediaAccessStatus: () => "granted",
    },
  });
  await macBackend.listWindows({ excludeWindowIds: [777], includeOffscreen: false, maxWindows: 64, targetPid: 45907, targetWindowId: 19172 });
  assert.equal(forwardedCalls.length, 1);
  assert.equal(forwardedCalls[0].targetPid, 45907);
  assert.equal(forwardedCalls[0].targetWindowId, 19172);
  assert.deepEqual(forwardedCalls[0].excludeWindowIds, [777]);
  macBackend.destroy();

  // 2. Reproduce exact real-Mac scenario: 110 offscreen layer-0 windows truncate at 64 in includeOffscreen=true,
  //    while target (pid=45907, wid=19172) is on-screen and returned by list_windows (includeOffscreen=false).
  const offscreenFiller = Array.from({ length: 80 }, (_, idx) => ({
    window_id: 50000 + idx,
    pid: 70000 + idx,
    app_name: `HiddenHelper${idx}`,
    bundle_id: `com.example.helper.${idx}`,
    title: "",
    is_on_screen: false,
    bounds: { x: 0, y: 0, width: 300, height: 200 },
  }));
  const targetA = {
    window_id: 19172,
    pid: 45907,
    app_name: "flops-macos-direct-ui-sandbox-target-appkit",
    bundle_id: "",
    title: "FlopsDirectUiSandbox-A",
    is_on_screen: true,
    bounds: { x: 40, y: 80, width: 420, height: 260 },
  };
  const deepOffscreenTarget = {
    window_id: 29999,
    pid: 45999,
    app_name: "MinimizedEditor",
    bundle_id: "com.example.editor",
    title: "Minimized Doc",
    is_on_screen: false,
    bounds: { x: 100, y: 100, width: 500, height: 400 },
  };
  const sensitiveTarget = {
    window_id: 39999,
    pid: 46000,
    app_name: "1Password",
    bundle_id: "com.1password.1password",
    title: "Vault",
    is_on_screen: true,
    sensitive: true,
    bounds: { x: 120, y: 120, width: 500, height: 400 },
  };

  let simulateExactLookup = false;
  const listCalls = [];
  const { ctrl } = createWindowIndependentEnv({
    windows: [],
    listWindowsOverride: async (opts = {}) => {
        listCalls.push(opts);
        const excludeSet = new Set(Array.isArray(opts.excludeWindowIds) ? opts.excludeWindowIds : []);
        const allCandidates = [...offscreenFiller, targetA, deepOffscreenTarget, sensitiveTarget];

        if (simulateExactLookup && opts.targetWindowId > 0) {
          const hit = allCandidates.find(
            (w) => w.window_id === opts.targetWindowId && (!opts.targetPid || w.pid === opts.targetPid),
          );
          if (!hit || excludeSet.has(hit.window_id)) {
            return { ok: true, axTrusted: true, screenRecordingGranted: true, exactLookup: true, filteredSensitiveCount: 0, windows: [] };
          }
          if (hit.sensitive) {
            return { ok: true, axTrusted: true, screenRecordingGranted: true, exactLookup: true, filteredSensitiveCount: 1, windows: [] };
          }
          return { ok: true, axTrusted: true, screenRecordingGranted: true, exactLookup: true, filteredSensitiveCount: 0, windows: [hit] };
        }

        const cap = Math.max(1, Math.min(64, Number(opts.maxWindows) || 48));
        const pool = opts.includeOffscreen ? allCandidates : allCandidates.filter((w) => w.is_on_screen);
        const out = [];
        let filteredSensitive = 0;
        for (const w of pool) {
          if (out.length >= cap) break;
          if (excludeSet.has(w.window_id)) continue;
          if (w.sensitive) {
            filteredSensitive += 1;
            continue;
          }
          out.push(w);
        }
        return {
          ok: true,
          axTrusted: true,
          screenRecordingGranted: true,
          exactLookup: false,
          filteredSensitiveCount: filteredSensitive,
          windows: out,
        };
      },
  });

  try {
    const owner = { account_id: "acct_1", conversation_id: "conv_trunc" };

    // Case A: Legacy backend (exactLookup=false) where includeOffscreen=true truncates targetA past 64
    simulateExactLookup = false;
    const listed = await ctrl.execCommand("list_windows", {}, { sessionOwner: owner });
    assert.equal(listed.ok, true);
    assert.ok(listed.windows.some((w) => w.pid === 45907 && w.window_id === 19172));

    const bindA = await ctrl.execCommand("bind_window", { pid: 45907, window_id: 19172 }, { sessionOwner: owner });
    assert.equal(bindA.ok, true, "on-screen target MUST bind even when includeOffscreen=true would truncate past 64");
    assert.equal(bindA.window.window_id, 19172);
    await ctrl.execCommand("unbind_window", { binding_id: bindA.binding_id }, { sessionOwner: owner });

    // Case B: Native exactLookup=true binds even deep offscreen window (index > 64) in 1 call!
    simulateExactLookup = true;
    listCalls.length = 0;
    const bindDeep = await ctrl.execCommand("bind_window", { pid: 45999, window_id: 29999 }, { sessionOwner: owner });
    assert.equal(bindDeep.ok, true);
    assert.equal(bindDeep.window.window_id, 29999);
    assert.equal(listCalls.length, 1, "exactLookup=true should bind in a single O(1) native query");
    await ctrl.execCommand("unbind_window", { binding_id: bindDeep.binding_id }, { sessionOwner: owner });

    // Case C: Sensitive password-manager window MUST still be rejected with target_not_found_or_sensitive!
    listCalls.length = 0;
    const bindSensitive = await ctrl.execCommand("bind_window", { pid: 46000, window_id: 39999 }, { sessionOwner: owner });
    assert.equal(bindSensitive.ok, false);
    assert.equal(bindSensitive.errorCode, "target_not_found_or_sensitive");
    assert.equal(listCalls.length, 1, "exactLookup=true rejection must not retry redundantly");
  } finally {
    ctrl.destroy();
  }
});

test("Daily-app window matching ignores volatile CGWindowName drift on window_action & surfaces Chromium AX visibility diagnostics", async () => {
  // Reproduces Device Hub (PID 29481, window 8467): bind_window sees CGWindowName="Device Hub — Overview",
  // while AX kAXTitleAttribute is "" (hidden titlebar) or changes dynamically after navigation.
  const deviceHubWin = {
    window_id: 8467,
    pid: 29481,
    app_name: "Device Hub",
    bundle_id: "com.example.devicehub",
    title: "Device Hub — Overview",
    is_on_screen: true,
    bounds: { x: 80, y: 80, width: 960, height: 680 },
  };
  const chromeWin = {
    window_id: 9501,
    pid: 31200,
    app_name: "Google Chrome",
    bundle_id: "com.google.Chrome",
    title: "Example Page - Google Chrome",
    is_on_screen: true,
    bounds: { x: 120, y: 100, width: 1200, height: 800 },
  };

  let observedDepth = null;
  let lastActionPayload = null;
  const env = createWindowIndependentEnv({
    windows: [deviceHubWin, chromeWin],
    axTreesByWinId: {
      8467: {
        ok: true,
        pid: 29481,
        window_id: 8467,
        window_title: "", // AX title differs from CGWindowName "Device Hub — Overview"!
        window_bounds: deviceHubWin.bounds,
        window_visible_on_screen: true,
        window_visibility_reason: "visible",
        direct_ui_capable: true,
        only_system_window_chrome: false,
        ax_activation: "none",
        truncated: false,
        secure_fields_redacted: 0,
        nodes: [
          {
            path: [0, 2],
            depth: 2,
            role: "AXButton",
            identifier: "btn-hide-sidebar",
            title: "Hide Sidebar",
            enabled: true,
            focused: false,
            secure: false,
            supported_actions: ["press"],
            frame: { x: 20, y: 12, screen_x: 100, screen_y: 92, width: 96, height: 28, visible_on_screen: true, visibility_reason: "visible" },
          },
        ],
      },
      9501: {
        ok: true,
        pid: 31200,
        window_id: 9501,
        window_title: "Example Page - Google Chrome",
        window_bounds: chromeWin.bounds,
        window_visible_on_screen: true,
        window_visibility_reason: "visible",
        direct_ui_capable: true,
        only_system_window_chrome: false,
        ax_activation: "chromium_enhanced_ui",
        truncated: false,
        secure_fields_redacted: 1,
        nodes: [
          {
            path: [0, 0, 1, 0, 0, 2, 1],
            depth: 7,
            role: "AXLink",
            title: "Docs",
            enabled: true,
            focused: false,
            secure: false,
            supported_actions: ["press"],
            frame: { x: 200, y: 180, screen_x: 320, screen_y: 280, width: 60, height: 24, visible_on_screen: true, visibility_reason: "visible" },
          },
          {
            path: [0, 0, 1, 0, 0, 3],
            depth: 6,
            role: "AXTextField",
            subrole: "AXSecureTextField",
            enabled: false,
            focused: false,
            secure: true,
            supported_actions: [],
          },
        ],
      },
    },
    actionHandler: async (payload) => {
      lastActionPayload = payload;
      // Simulate strict macOS AX resolver: if caller wrongly passed stale CGWindowName as windowTitle,
      // reject with target_not_found because AX title is ""!
      if (payload.windowNumber === 8467 && payload.windowTitle && payload.windowTitle !== "") {
        return {
          ok: false,
          errorCode: "target_not_found",
          error: "Pinned target window was not found via macOS AX.",
          dispatched: false,
          changed: false,
          sideEffectPossible: false,
          retrySafe: true,
        };
      }
      return {
        ok: true,
        dispatched: true,
        changed: true,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "dispatched_ok",
        action: payload.action,
        matchedTarget: { role: payload.expectedRole, elementIdentifier: payload.elementIdentifier, elementTitle: payload.elementTitle },
        pointerObservation: {
          version: 1,
          observationValid: true,
          windowComplete: true,
          invalidReasons: [],
          observedExternalMouseEvents: 0,
          observedOwnMouseEchoEvents: 0,
          controlEpochDelta: 0,
          netCursorDisplacement: 0,
        },
      };
    },
  });

  try {
    const owner1 = { account_id: "acct_1", conversation_id: "conv_devicehub" };
    const owner2 = { account_id: "acct_1", conversation_id: "conv_chrome" };

    // 1. Device Hub: bind -> observe -> press Hide Sidebar succeeds even though CGWindowName != AXTitle
    const bindDH = await env.ctrl.execCommand("bind_window", { pid: 29481, window_id: 8467 }, { sessionOwner: owner1 });
    assert.equal(bindDH.ok, true);
    const obsDH = await env.ctrl.execCommand("window_observe", { binding_id: bindDH.binding_id }, { sessionOwner: owner1 });
    assert.equal(obsDH.ok, true);
    assert.equal(obsDH.ui_tree.direct_ui_capable, true);
    assert.equal(obsDH.ui_tree.only_system_window_chrome, false);
    assert.equal(obsDH.ui_tree.ax_activation, "none");
    assert.equal(env.axInspectCalls[0].maxDepth, 10, "default maxDepth must be >= 10 for deep Electron/Chromium trees");

    const hideBtn = obsDH.ui_tree.nodes.find((n) => n.title === "Hide Sidebar");
    assert.ok(hideBtn && hideBtn.element_ref);
    const pressDH = await env.ctrl.execCommand("window_action", {
      binding_id: bindDH.binding_id,
      expected_session_frame_generation: obsDH.session_frame_generation,
      element_ref: hideBtn.element_ref,
      action: "press",
    }, { sessionOwner: owner1 });
    assert.equal(pressDH.ok, true, `Device Hub press must succeed (got ${pressDH.errorCode}: ${pressDH.error})`);
    assert.equal(lastActionPayload.windowNumber, 8467);
    assert.equal(lastActionPayload.windowTitle, "", "product_window action pinned by window_id must not pass volatile CGWindowName");

    // 2. Chrome child conversation: surfaces ax_activation="chromium_enhanced_ui" & redacts web password field
    const bindCh = await env.ctrl.execCommand("bind_window", { pid: 31200, window_id: 9501 }, { sessionOwner: owner2 });
    assert.equal(bindCh.ok, true);
    const obsCh = await env.ctrl.execCommand("window_observe", { binding_id: bindCh.binding_id }, { sessionOwner: owner2 });
    assert.equal(obsCh.ok, true);
    assert.equal(obsCh.ui_tree.ax_activation, "chromium_enhanced_ui");
    assert.equal(obsCh.ui_tree.only_system_window_chrome, false);
    assert.equal(obsCh.ui_tree.secure_fields_redacted, 1);
    const secNode = obsCh.ui_tree.nodes.find((n) => n.secure === true);
    assert.ok(secNode && secNode.element_ref === null && secNode.actionable === false);
    const linkNode = obsCh.ui_tree.nodes.find((n) => n.role === "AXLink" && n.title === "Docs");
    assert.ok(linkNode && linkNode.element_ref);
  } finally {
    env.ctrl.destroy();
  }
});

test("Window-scoped border lifecycle (bound vs observing vs operating), fullscreen shared-mode separation, per-session unbind & visual-clear isolation, and zero sensitive leakage", async () => {
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, workArea: { x: 1512, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  const windowsCreated = [];
  class BorderMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.clickThrough = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.loadedFile = "";
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      windowsCreated.push(this);
    }
    loadFile(fp) {
      this.loadedFile = fp;
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents(flag) { this.clickThrough = Boolean(flag); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() {
      assert.equal(this.opts.focusable, false, "overlay window MUST be non-focusable");
      this._visible = true;
    }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  let enabled = true;
  let monitorGen = 0;
  let observeGate = null;
  let actionGate = null;
  let actionEntered = false;
  let observeEntered = false;
  const winList = [
    { window_id: 4101, pid: 7101, app_name: "SecretEditorA", bundle_id: "com.secret.a", title: "Confidential Plan A", is_on_screen: true, bounds: { x: 120, y: 90, width: 640, height: 480 } },
    { window_id: 4102, pid: 7102, app_name: "SecretBrowserB", bundle_id: "com.secret.b", title: "Confidential Doc B", is_on_screen: true, bounds: { x: 1700, y: 120, width: 700, height: 500 } },
  ];

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: BorderMockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 250,
    preemptStopGraceMs: 250,
    windowFrameTrackIntervalMs: 0, // deterministic manual/call-driven check in this test
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: () => ({
      platform: "darwin",
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true },
        screenRecording: { granted: true },
        listenerHealthy: true,
        faultListenerLost: false,
        secureInputActive: false,
        sessionLocked: false,
        controlEpoch: 1,
        cooldownRemainingMs: 0,
        foregroundWindow: { pid: 9999, app_name: "Chat", window_id: 9999 },
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => ({ pid: 9999, app_name: "Chat", window_id: 9999 }),
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      moveMouse: async () => ({ ok: true }),
      captureDisplay: async (disp) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", logical_width: disp.logical_width, logical_height: disp.logical_height }),
      supportsConcurrentDirectUi: () => true,
      supportsWindowDirectUi: () => true,
      readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "3000000000" }),
      setScopedTakeoverWatch: () => ({ ok: true }),
      drainTakeoverSignals: async ({ activateWatch = false }) => {
        if (activateWatch) monitorGen += 1;
        return { ok: true, monitorGen, nextSeq: 0, overflowed: false, monitorGenMismatch: false, signals: [] };
      },
      listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, filteredSensitiveCount: 0, windows: winList }),
      queryWindowsVisibility: async ({ targets }) => ({
        ok: true,
        results: targets.map((t) => {
          const w = winList.find((x) => x.pid === t.pid && x.window_id === t.windowId);
          return w
            ? { pid: w.pid, window_id: w.window_id, exists: true, visible_on_screen: true, visibility_reason: "visible", bounds: w.bounds }
            : { pid: t.pid, window_id: t.windowId, exists: false, visible_on_screen: false, visibility_reason: "window_closed", bounds: null };
        }),
      }),
      captureWindow: async (p) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 640, logical_height: 480 }),
      inspectWindowAxTree: async (p) => {
        if (p.windowNumber === 4101 && observeGate) {
          observeEntered = true;
          await observeGate;
        }
        const w = winList.find((x) => x.window_id === p.windowNumber);
        return {
          ok: true,
          pid: p.pid,
          window_id: p.windowNumber,
          window_title: w.title,
          window_bounds: w.bounds,
          window_visible_on_screen: true,
          window_visibility_reason: "visible",
          direct_ui_capable: true,
          truncated: false,
          secure_fields_redacted: 0,
          nodes: [
            {
              path: [0],
              depth: 1,
              role: "AXButton",
              identifier: `btn-${p.windowNumber}`,
              title: "Apply",
              enabled: true,
              focused: false,
              secure: false,
              frame: { x: 40, y: 40, screen_x: w.bounds.x + 40, screen_y: w.bounds.y + 40, width: 80, height: 30, visible_on_screen: true, visibility_reason: "visible" },
              supported_actions: ["press"],
            },
          ],
        };
      },
      performScopedAxAction: async (p) => {
        if (p.windowNumber === 4101 && actionGate) {
          actionEntered = true;
          await actionGate;
        }
        const w = winList.find((x) => x.window_id === p.windowNumber);
        return {
          ok: true,
          dispatched: true,
          changed: true,
          outcomeState: "verified",
          sideEffectPossible: true,
          retrySafe: false,
          pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: w.bounds.x + 80, screenY: w.bounds.y + 55, width: 80, height: 30 },
        };
      },
      cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
      destroy: () => {},
    }),
  });

  const ownerA = { account_id: "acct_secret_border_A", conversation_id: "conv_secret_border_A" };
  const ownerB = { account_id: "acct_secret_border_B", conversation_id: "conv_secret_border_B" };
  const visA = "a".repeat(32);
  const visB = "b".repeat(32);

  const visibleFullscreenBorders = () => windowsCreated.filter(
    (w) => w.loadedFile.endsWith("computer-use-border.html") && w.isVisible() && !w.isDestroyed(),
  );

  try {
    // 1. Bind Window A (Display 1) and Window B (Display 2) -> bind alone MUST NOT light blue borders or HUD!
    const bA = await ctrl.execCommand("bind_window", { pid: 7101, window_id: 4101 }, { sessionOwner: ownerA, runId: "runA", computerUseVisualId: visA });
    const bB = await ctrl.execCommand("bind_window", { pid: 7102, window_id: 4102 }, { sessionOwner: ownerB, runId: "runB", computerUseVisualId: visB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    assert.equal(bA.window_border.mode, "window_scoped");
    assert.equal(bA.window_border.phase, "bound");
    assert.equal(bA.window_border.visible_on_screen, false, "bind_window alone MUST NOT light blue operation border");
    assert.equal(bA.window_border.visibility_reason, "idle_bound");
    assert.deepEqual(bA.window_border.display_ids, []);
    assert.equal(bB.window_border.visible_on_screen, false);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.equal(visibleFullscreenBorders().length, 0, "Independent window binding MUST NEVER light fullscreen border");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "bind_window alone must not pop Emergency Stop dock");

    // Start active Computer Use on B so B has a live blue border on Display 2 while A transitions through observing/operating
    const obsBInit = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB, runId: "runB", computerUseVisualId: visB });
    assert.equal(obsBInit.ok, true);
    assert.equal(obsBInit.window_border.phase, "bound");
    assert.equal(obsBInit.window_border.visible_on_screen, true);
    assert.deepEqual(obsBInit.window_border.display_ids, ["2"]);

    // 2. Observing Window A lights A -> "observing", then settles to "bound" for the active round (ZERO fullscreen border)
    let releaseObserve;
    observeGate = new Promise((r) => { releaseObserve = r; });
    const obsPromise = ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, runId: "runA", computerUseVisualId: visA });
    for (let i = 0; i < 30 && !observeEntered; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(observeEntered, true);
    const midObsSnap = ctrl.getWindowFramesSnapshotInternal();
    const frameAMidObs = midObsSnap.frames.find((f) => f.binding_id === bA.binding_id);
    const frameBMidObs = midObsSnap.frames.find((f) => f.binding_id === bB.binding_id);
    assert.equal(frameAMidObs.phase, "observing");
    assert.ok(frameAMidObs.badge.includes("观察"));
    assert.equal(frameBMidObs.phase, "bound", "Observing A must not alter B's phase");
    assert.notEqual(frameAMidObs.slot_number, frameBMidObs.slot_number);
    assert.notEqual(frameAMidObs.accent_color, frameBMidObs.accent_color);
    assert.equal(ctrl.getHudObservationInternal().border_mode, "stop_only");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal().sort(), ["1", "2"], "Both active displays expose Emergency Stop dock");
    assert.equal(visibleFullscreenBorders().length, 0);
    releaseObserve();
    observeGate = null;
    const obsA = await obsPromise;
    assert.equal(obsA.ok, true);
    assert.equal(obsA.window_border.phase, "bound");
    assert.equal(obsA.window_border.visible_on_screen, true);
    assert.deepEqual(obsA.window_border.display_ids, ["1"]);
    assert.equal(visibleFullscreenBorders().length, 0);

    // 3. Operating Window A elevates A -> "operating" ("AI #1 · 点击") mid-flight, then returns to "bound" (ZERO fullscreen border)
    let releaseAction;
    actionGate = new Promise((r) => { releaseAction = r; });
    const actPromise = ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA.session_frame_generation,
      element_ref: obsA.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA, runId: "runA", computerUseVisualId: visA });
    for (let i = 0; i < 40 && !actionEntered; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(actionEntered, true);
    const midActSnap = ctrl.getWindowFramesSnapshotInternal();
    const frameAMidAct = midActSnap.frames.find((f) => f.binding_id === bA.binding_id);
    assert.equal(frameAMidAct.phase, "operating");
    assert.ok(frameAMidAct.badge.includes("点击"), `expected operating badge with 点击, got '${frameAMidAct.badge}'`);
    assert.equal(visibleFullscreenBorders().length, 0, "Independent window_action MUST NOT light fullscreen border");
    releaseAction();
    actionGate = null;
    const actA = await actPromise;
    assert.equal(actA.ok, true);
    assert.equal(actA.window_border.phase, "bound");
    assert.ok(actA.window_border.badge.includes("已绑定"));
    assert.equal(visibleFullscreenBorders().length, 0);

    // 4. Verify ZERO sensitive strings leaked to overlay windows
    const overlayWins = windowsCreated.filter((w) => w.title.includes("Independent AI Pointers"));
    const allPayloads = JSON.stringify(overlayWins.flatMap((w) => w.sent));
    for (const secret of ["acct_secret_border_A", "conv_secret_border_A", "Confidential Plan A", "Confidential Doc B", "SecretEditorA", bA.binding_id, bB.binding_id]) {
      assert.equal(allPayloads.includes(secret), false, `overlay IPC must NEVER leak '${secret}'`);
    }

    // 5. Unbind A clears ONLY A's border + Display 1 stop_only HUD; B on Display 2 stays lit!
    const unbindA = await ctrl.execCommand("unbind_window", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(unbindA.ok, true);
    const afterUnbindA = ctrl.getWindowFramesSnapshotInternal();
    assert.equal(afterUnbindA.tracked_frame_count, 1);
    assert.equal(afterUnbindA.frames[0].binding_id, bB.binding_id);
    assert.equal(afterUnbindA.frames[0].visible_on_screen, true);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), ["2"], "Display 1 stop_only HUD clears while Display 2 stays active for B");

    // 6. POST /visual-clear for B clears B's window border & Display 2 HUD cleanly!
    const clearB = ctrl.clearVisualHold({ session_owner: ownerB, run_id: "runB", computer_use_visual_id: visB });
    assert.equal(clearB.ok, true);
    assert.equal(clearB.cleared, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);

    // 7. Shared-hardware mode STILL lights the FULLSCREEN gradient border!
    const moveRes = await ctrl.execCommand("mouse_move", {
      display_id: "1",
      x: 300,
      y: 250,
      control_mode: "shared_hardware",
    }, { sessionOwner: ownerA });
    assert.equal(moveRes.ok, true);
    assert.equal(ctrl.getHudObservationInternal().border_mode, "fullscreen");
    assert.equal(visibleFullscreenBorders().length, 1, "Shared hardware mode MUST still display the fullscreen gradient border");
  } finally {
    ctrl.destroy();
  }
});

test("Window-scoped border live tracker: move, resize, cross-display migration, occlusion (no fake box), minimize, uncover, human takeover isolation, close, and zero idle timers", async () => {
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, workArea: { x: 1512, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  const windowsCreated = [];
  class TrackerMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.loadedFile = "";
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      windowsCreated.push(this);
    }
    loadFile(fp) {
      this.loadedFile = fp;
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  let enabled = true;
  let emitEvent = null;
  let monitorGen = 0;
  let nextSigSeq = 0;
  let queuedSignals = [];
  let visQueryCalls = 0;
  let releaseOccAct = null;
  let occActEntered = false;
  let releaseTakeoverAct = null;
  let takeoverActEntered = false;

  const liveState = {
    5101: { pid: 8101, window_id: 5101, exists: true, visible_on_screen: true, visibility_reason: "visible", bounds: { x: 100, y: 100, width: 500, height: 360 } },
    5102: { pid: 8102, window_id: 5102, exists: true, visible_on_screen: true, visibility_reason: "visible", bounds: { x: 700, y: 120, width: 480, height: 360 } },
  };

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: TrackerMockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 250,
    preemptStopGraceMs: 250,
    windowFrameTrackIntervalMs: 25,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: ({ onEvent }) => {
      emitEvent = onEvent;
      return {
        platform: "darwin",
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true },
          screenRecording: { granted: true },
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
          controlEpoch: 1,
          cooldownRemainingMs: 0,
          foregroundWindow: { pid: 9999, app_name: "Chat", window_id: 9999 },
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 9999, app_name: "Chat", window_id: 9999 }),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "4000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0, activateWatch = false }) => {
          if (activateWatch) { monitorGen += 1; nextSigSeq = 0; queuedSignals = []; }
          return { ok: true, monitorGen, nextSeq: nextSigSeq, overflowed: false, monitorGenMismatch: false, signals: queuedSignals.filter((s) => s.monitorGen === monitorGen && s.seq > afterSeq) };
        },
        listWindows: async () => ({
          ok: true,
          axTrusted: true,
          screenRecordingGranted: true,
          filteredSensitiveCount: 0,
          windows: Object.values(liveState).filter((w) => w.exists).map((w) => ({
            window_id: w.window_id,
            pid: w.pid,
            app_name: `App${w.window_id}`,
            bundle_id: `com.test.${w.window_id}`,
            title: `Win ${w.window_id}`,
            is_on_screen: w.visible_on_screen,
            bounds: w.bounds,
          })),
        }),
        queryWindowsVisibility: async ({ targets }) => {
          visQueryCalls += 1;
          return {
            ok: true,
            results: targets.map((t) => {
              const s = liveState[t.windowId];
              return s ? { ...s, bounds: s.bounds ? { ...s.bounds } : null } : { pid: t.pid, window_id: t.windowId, exists: false, visible_on_screen: false, visibility_reason: "window_closed", bounds: null };
            }),
          };
        },
        captureWindow: async (p) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 500, logical_height: 360 }),
        inspectWindowAxTree: async (p) => {
          const s = liveState[p.windowNumber];
          return {
            ok: true,
            pid: p.pid,
            window_id: p.windowNumber,
            window_title: `Win ${p.windowNumber}`,
            window_bounds: s.bounds,
            window_visible_on_screen: s.visible_on_screen,
            window_visibility_reason: s.visibility_reason,
            direct_ui_capable: true,
            truncated: false,
            secure_fields_redacted: 0,
            nodes: [
              {
                path: [0],
                depth: 1,
                role: "AXButton",
                identifier: `btn-${p.windowNumber}`,
                title: "OK",
                enabled: true,
                focused: false,
                secure: false,
                frame: { x: 20, y: 20, screen_x: s.bounds.x + 20, screen_y: s.bounds.y + 20, width: 60, height: 24, visible_on_screen: s.visible_on_screen, visibility_reason: s.visibility_reason },
                supported_actions: ["press"],
              },
            ],
          };
        },
        performScopedAxAction: async (p) => {
          if (p.windowNumber === 5101 && releaseOccAct === "ARMED") {
            occActEntered = true;
            await new Promise((r) => { releaseOccAct = r; });
          } else if (p.windowNumber === 5101 && releaseTakeoverAct === "ARMED") {
            takeoverActEntered = true;
            await new Promise((r) => { releaseTakeoverAct = r; });
            return { ok: false, errorCode: "cancelled", dispatched: false, changed: false, sideEffectPossible: false, retrySafe: true };
          }
          const s = liveState[p.windowNumber];
          return {
            ok: true,
            dispatched: true,
            changed: true,
            outcomeState: "verified",
            sideEffectPossible: true,
            retrySafe: false,
            pointerAnchor: s.visible_on_screen
              ? { visibleOnScreen: true, visibilityReason: "visible", screenX: s.bounds.x + 40, screenY: s.bounds.y + 30, width: 60, height: 24 }
              : { visibleOnScreen: false, visibilityReason: s.visibility_reason },
          };
        },
        cancelScopedDirectUi: async () => {
          if (typeof releaseTakeoverAct === "function") releaseTakeoverAct();
          return { ok: true, matched: true };
        },
        destroy: () => {},
      };
    },
  });

  const ownerA = { account_id: "acct_tr", conversation_id: "conv_tr_A" };
  const ownerB = { account_id: "acct_tr", conversation_id: "conv_tr_B" };

  try {
    // Before any binding: tracker MUST NOT run!
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(visQueryCalls, 0, "Zero idle tracker polls when 0 windows are bound");

    const bA = await ctrl.execCommand("bind_window", { pid: 8101, window_id: 5101 }, { sessionOwner: ownerA });
    const bB = await ctrl.execCommand("bind_window", { pid: 8102, window_id: 5102 }, { sessionOwner: ownerB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    // bind_window alone stays idle (no border, no idle tracker polls) until active round observes/operates
    const callsAfterBind = visQueryCalls;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(visQueryCalls, callsAfterBind, "Zero idle tracker polls after bind_window before active Computer Use");

    const trVisA = "c".repeat(32);
    const trVisB = "d".repeat(32);
    const initObsA = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, runId: "run_tr_A", computerUseVisualId: trVisA });
    const initObsB = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB, runId: "run_tr_B", computerUseVisualId: trVisB });
    assert.equal(initObsA.ok, true);
    assert.equal(initObsB.ok, true);

    // 1. Move + resize Window A -> tracker updates live frame geometry!
    liveState[5101].bounds = { x: 240, y: 180, width: 720, height: 500 };
    await new Promise((r) => setTimeout(r, 70));
    let fA = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id);
    assert.deepEqual(fA.bounds, { x: 240, y: 180, width: 720, height: 500 });
    assert.deepEqual(fA.display_ids, ["1"]);

    // 2. Move Window A across Display 1 -> Display 2 -> border & stop_only HUD migrate to Display 2!
    liveState[5101].bounds = { x: 1800, y: 140, width: 650, height: 420 };
    await new Promise((r) => setTimeout(r, 70));
    fA = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id);
    assert.deepEqual(fA.display_ids, ["2"], "Window A border migrated to Display 2");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal().sort(), ["1", "2"], "Both Display 1 (B) and Display 2 (A) have stop_only HUD");

    // 3. Occlude Window A -> border hides immediately (NO fake box over covering app!) and shows status chip "AI #1 已遮挡"
    liveState[5101].visible_on_screen = false;
    liveState[5101].visibility_reason = "window_occluded";
    await new Promise((r) => setTimeout(r, 70));
    fA = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id);
    assert.equal(fA.visible_on_screen, false, "Occluded window MUST NOT draw fake box over covering app");
    assert.equal(fA.visibility_reason, "window_occluded");
    assert.ok(fA.status_chip && fA.status_chip.includes("已遮挡"), `expected occluded status chip, got '${fA.status_chip}'`);

    // 4. While occluded, running window_action on A shows background operating chip "后台运行中（已遮挡）" and zero visible frame!
    const obsA = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(obsA.ok, true);
    releaseOccAct = "ARMED";
    const occActPromise = ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA.session_frame_generation,
      element_ref: obsA.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA });
    for (let i = 0; i < 40 && !occActEntered; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(occActEntered, true);
    fA = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id);
    assert.equal(fA.visible_on_screen, false);
    assert.ok(fA.status_chip && fA.status_chip.includes("后台运行中（已遮挡）"), `expected occluded operating chip, got '${fA.status_chip}'`);
    releaseOccAct();
    releaseOccAct = null;
    await occActPromise;

    // 5. Uncover Window A -> border restores cleanly & status chip clears!
    liveState[5101].visible_on_screen = true;
    liveState[5101].visibility_reason = "visible";
    await new Promise((r) => setTimeout(r, 70));
    fA = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id);
    assert.equal(fA.visible_on_screen, true);
    assert.equal(fA.status_chip, null);

    // 6. Minimize Window B -> B's border hides and shows "AI #2 已最小化"
    liveState[5102].visible_on_screen = false;
    liveState[5102].visibility_reason = "window_minimized_or_offscreen";
    await new Promise((r) => setTimeout(r, 70));
    let fB = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bB.binding_id);
    assert.equal(fB.visible_on_screen, false);
    assert.ok(fB.status_chip && fB.status_chip.includes("已最小化"), `expected minimized status chip, got '${fB.status_chip}'`);

    // 7. Human clicks Window A during A's action -> ONLY A is preempted & A's border clears; B stays bound!
    const obsA2 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    releaseTakeoverAct = "ARMED";
    const takeActP = ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA2.session_frame_generation,
      element_ref: obsA2.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA });
    for (let i = 0; i < 40 && !takeoverActEntered; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(takeoverActEntered, true);
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      fgWindow: { pid: 9999, window_id: 9999, valid: true },
      hitWindow: { pid: 8101, window_id: 5101, valid: true },
    });
    emitEvent({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 15, retryAfterMs: 1500 });
    const takeRes = await takeActP;
    assert.equal(takeRes.ok, false);
    assert.equal(takeRes.errorCode, "human_window_priority");
    assert.equal(takeRes.binding_preserved, true);
    assert.equal(takeRes.human_control_state, "paused_for_human");
    assert.equal(takeRes.requires_user_choice, true);
    const afterTakeover = ctrl.getWindowFramesSnapshotInternal();
    const pausedFrameA = afterTakeover.frames.find((f) => f.binding_id === bA.binding_id);
    assert.ok(pausedFrameA, "Preempted A MUST preserve binding and show paused border");
    assert.equal(pausedFrameA.phase, "paused");
    assert.equal(pausedFrameA.accent_color, "#f59e0b");
    assert.equal(pausedFrameA.badge, "AI #1 · 已为你暂停");
    assert.ok(afterTakeover.frames.find((f) => f.binding_id === bB.binding_id), "Unaffected B's frame/chip MUST remain alive");

    // 8. Close Window B -> tracker detects window_closed and clears B's border/chip & Display 1 stop_only HUD immediately!
    liveState[5102].exists = false;
    liveState[5102].visible_on_screen = false;
    liveState[5102].visibility_reason = "window_closed";
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bB.binding_id), undefined);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1, "Only A's paused border remains until A is unbound");
    assert.equal(ctrl.getActiveHudDisplaysInternal().includes("1"), false, "Display 1 stop_only HUD clears immediately on Window B close");

    // Unbind remaining session records -> clears A's paused border, HUDs, and tracker stops completely (zero idle polling!)
    await ctrl.execCommand("unbind_window", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    await ctrl.execCommand("unbind_window", { binding_id: bB.binding_id }, { sessionOwner: ownerB });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    await new Promise((r) => setTimeout(r, 260));
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);
    const callsAfterUnbind = visQueryCalls;
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(visQueryCalls, callsAfterUnbind, "Tracker MUST stop completely once 0 product bindings remain");
  } finally {
    ctrl.destroy();
  }
});

test("Real computerUseCursorPreload.js DOM rendering for window-scoped frames & status chips + macos.mm QueryWindowsVisibilityApi static contract", () => {
  const vm = require("node:vm");
  const preloadSrc = fs.readFileSync(path.resolve(__dirname, "..", "bridge", "computerUseCursorPreload.js"), "utf8");
  const htmlSrc = fs.readFileSync(path.resolve(__dirname, "..", "bridge", "computer-use-cursor.html"), "utf8");
  const macosMmSrc = fs.readFileSync(path.resolve(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");

  // 1. HTML strict CSP & window-frame/status-dock markup
  assert.ok(htmlSrc.includes("script-src 'none'"), "cursor/frame overlay HTML MUST keep script-src 'none'");
  assert.ok(htmlSrc.includes('id="session-window-frames-layer"'));
  assert.ok(htmlSrc.includes('id="session-status-dock"'));
  assert.ok(htmlSrc.includes(".session-window-frame.phase-bound"));
  assert.ok(htmlSrc.includes(".session-window-frame.phase-operating"));

  // 2. macos.mm native occlusion & geometry query static contract
  assert.ok(macosMmSrc.includes("QueryWindowsVisibilityApi"));
  assert.ok(macosMmSrc.includes('"queryWindowsVisibility"'));
  assert.ok(macosMmSrc.includes("SnapshotOnScreenLayer0Windows()"));
  assert.ok(macosMmSrc.includes("CGRectIntersection"));
  assert.ok(macosMmSrc.includes('"window_occluded"'));
  assert.ok(macosMmSrc.includes('"window_minimized_or_offscreen"'));
  assert.ok(macosMmSrc.includes('"window_closed"'));

  // 3. Execute real computerUseCursorPreload.js against a lightweight fake DOM to verify DOM sync!
  const makeEl = (tag, id = "") => {
    const classes = new Set();
    const styleProps = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      dataset: {},
      children: [],
      textContent: "",
      style: {
        setProperty: (k, v) => styleProps.set(k, String(v)),
        getPropertyValue: (k) => styleProps.get(k) || "",
      },
      attributes: new Map(),
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k === "class") this.className = String(v);
      },
      removeAttribute(k) {
        this.attributes.delete(k);
      },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
      appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        return el.children.find((c) => cls && c.classList.contains(cls)) || null;
      },
      offsetWidth: 100,
    };
    return el;
  };

  const elementsById = {
    "ai-cursor": makeEl("div", "ai-cursor"),
    "ripple": makeEl("div", "ripple"),
    "session-pointers-layer": makeEl("div", "session-pointers-layer"),
    "session-window-frames-layer": makeEl("div", "session-window-frames-layer"),
    "session-status-dock": makeEl("div", "session-status-dock"),
  };
  const ipcHandlers = new Map();
  const domReadyCbs = [];
  const fakeWindow = {
    addEventListener: (ev, fn) => {
      if (ev === "DOMContentLoaded" && typeof fn === "function") domReadyCbs.push(fn);
    },
  };
  const fakeDocument = {
    getElementById: (id) => elementsById[id] || null,
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
  };

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    require: (mod) => {
      if (mod === "electron") {
        return {
          ipcRenderer: {
            on: (ch, fn) => ipcHandlers.set(ch, fn),
          },
        };
      }
      throw new Error(`unexpected require: ${mod}`);
    },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(preloadSrc, sandbox, { filename: "computerUseCursorPreload.js" });
  for (const fn of domReadyCbs) fn();
  const syncHandler = ipcHandlers.get("computer-use:pointers:sync");
  assert.equal(typeof syncHandler, "function");

  // Render 2 window-scoped frames (partially-occluded explicit edge_segments + full_rect operating) + 1 occluded status chip
  syncHandler(null, {
    pointers: [],
    frames: [
      {
        frameId: "frame_slot_1",
        slotNumber: 1,
        accentColor: "#0ea5e9",
        renderMode: "edge_segments",
        x: 100,
        y: 80,
        width: 600,
        height: 420,
        phase: "bound",
        badge: "AI #1 · 已绑定",
        badgeAnchor: { x: 420, y: 88 },
        strokeSegments: [
          { edge: "top", x: 320, y: 80, length: 380 },
          { edge: "right", x: 700, y: 80, length: 420 },
          { edge: "bottom", x: 100, y: 500, length: 600 },
        ],
        glowSegments: [
          { edge: "top", x: 320, y: 80, length: 380 },
          { edge: "right", x: 700, y: 80, length: 420 },
        ],
      },
      {
        frameId: "frame_slot_2",
        slotNumber: 2,
        accentColor: "#10b981",
        renderMode: "full_rect",
        x: 760,
        y: 120,
        width: 520,
        height: 380,
        phase: "operating",
        badge: "AI #2 · 点击",
        badgeAnchor: { x: 770, y: 128 },
        strokeSegments: [],
        glowSegments: [],
      },
    ],
    statusChips: [
      { chipId: "chip_slot_3", slotNumber: 3, accentColor: "#F59E0B", text: "AI #3 已遮挡" },
    ],
    dockOffset: { bottom: 64, left: 20 },
  });

  const framesLayer = elementsById["session-window-frames-layer"];
  const statusDock = elementsById["session-status-dock"];
  assert.equal(framesLayer.children.length, 2);
  assert.equal(framesLayer.children[0].classList.contains("phase-bound"), true);
  assert.equal(framesLayer.children[0].classList.contains("mode-edge-segments"), true);
  assert.equal(framesLayer.children[0].dataset.renderMode, "edge_segments");
  assert.equal(framesLayer.children[0].querySelector(".window-frame-badge").textContent, "AI #1 · 已绑定");
  assert.equal(framesLayer.children[0].querySelector(".window-frame-badge").style.left, "420px");
  // Verify explicit exposed-edge SVG rects drawn ONLY for exposed segments (2 glow + 3 stroke = 5 rects, ZERO mask!)
  const svg1 = framesLayer.children[0].querySelector(".window-frame-svg");
  assert.ok(svg1);
  const segGroup1 = svg1.children[1];
  assert.equal(segGroup1.classList.contains("frame-segments-group"), true);
  assert.equal(segGroup1.children.length, 5, "Explicitly draws 2 glow + 3 stroke exposed edge segments with zero covered segments");
  assert.equal(segGroup1.children.filter((c) => c.getAttribute("data-edge") === "left").length, 0, "Covered left edge MUST NOT be drawn");
  const topStroke = segGroup1.children.find((c) => c.classList.contains("edge-stroke-seg") && c.getAttribute("data-edge") === "top");
  assert.equal(topStroke.getAttribute("x"), "320");
  assert.equal(topStroke.getAttribute("width"), "380");

  assert.equal(framesLayer.children[1].classList.contains("phase-operating"), true);
  assert.equal(framesLayer.children[1].classList.contains("mode-full-rect"), true);
  assert.equal(framesLayer.children[1].style.transform, "translate3d(760px, 120px, 0)");
  assert.equal(framesLayer.children[1].style.width, "520px");
  assert.equal(framesLayer.children[1].style.height, "380px");
  assert.equal(framesLayer.children[1].querySelector(".window-frame-badge").textContent, "AI #2 · 点击");
  assert.equal(statusDock.children.length, 1);
  assert.equal(statusDock.style.bottom, "64px");
  assert.equal(statusDock.children[0].children[1].textContent, "AI #3 已遮挡");

  // Verify 1px/2px/5px exposed edge segments render cleanly in preload with exact maxThickness clamping & rx=0 on narrow slivers
  syncHandler(null, {
    pointers: [],
    frames: [
      {
        frameId: "frame_slot_1",
        slotNumber: 1,
        accentColor: "#0ea5e9",
        renderMode: "edge_segments",
        x: 100,
        y: 100,
        width: 500,
        height: 400,
        phase: "operating",
        badge: "AI #1 · 点击",
        badgeAnchor: null,
        strokeSegments: [
          { edge: "top", x: 599, y: 100, length: 1, maxThickness: 1 },
          { edge: "right", x: 600, y: 100, length: 400, maxThickness: 2 },
          { edge: "bottom", x: 595, y: 500, length: 5, maxThickness: 3.5 },
        ],
        glowSegments: [],
      },
    ],
    statusChips: [],
    dockOffset: { bottom: 64, left: 20 },
  });
  const segGroupThin = framesLayer.children[0].querySelector(".window-frame-svg").children[1];
  assert.equal(segGroupThin.children.length, 3, "1px, 2px, and 5px segments MUST all render in DOM");
  assert.equal(segGroupThin.children[0].getAttribute("width"), "1");
  assert.equal(segGroupThin.children[0].getAttribute("height"), "1");
  assert.equal(segGroupThin.children[0].getAttribute("rx"), "0");
  assert.equal(segGroupThin.children[1].getAttribute("x"), "598", "2px right-edge stroke stays strictly inside [598..600] (0px spill!)");
  assert.equal(segGroupThin.children[1].getAttribute("width"), "2");
  assert.equal(segGroupThin.children[2].getAttribute("width"), "5");

  // Unbind slot 1 -> ONLY slot 1 removed, slot 2 stays intact!
  syncHandler(null, {
    pointers: [],
    frames: [
      { frameId: "frame_slot_2", slotNumber: 2, accentColor: "#10b981", renderMode: "full_rect", x: 760, y: 120, width: 520, height: 380, phase: "bound", badge: "AI #2 · 已绑定", strokeSegments: [], glowSegments: [] },
    ],
    statusChips: [],
    dockOffset: { bottom: 64, left: 20 },
  });
  assert.equal(framesLayer.children.length, 1);
  assert.equal(framesLayer.children[0].dataset.frameId, "frame_slot_2");
  assert.equal(framesLayer.children[0].classList.contains("phase-bound"), true);
  assert.equal(statusDock.children.length, 0);

  // Additional macos.mm static contracts for exact 1D edge-segment occlusion (ZERO area-ratio or 6px/4px cutoff!)
  assert.ok(macosMmSrc.includes("EvaluateWindowVisibilityWithOccluders"));
  assert.ok(macosMmSrc.includes("SubtractIntervals1D"));
  assert.ok(macosMmSrc.includes("ComputeVisibleEdgeSegments"));
  assert.ok(!macosMmSrc.includes("visibleRatio < 0.15"), "MUST NOT use an area-ratio cutoff (like 15%) to hide exposed edges");
  assert.ok(!macosMmSrc.includes("exposedLen < 6.0"), "MUST NOT hide non-zero exposed edges with a 6px cutoff");
  assert.ok(macosMmSrc.includes('"max_thickness"'), "Native edge segments MUST report exact inward max_thickness to prevent narrow-strip spill");
  assert.ok(macosMmSrc.includes('"partially_occluded"'));
  assert.ok(macosMmSrc.includes('"visible_edge_segments"'));
  assert.ok(macosMmSrc.includes('"glow_edge_segments"'));
  assert.ok(macosMmSrc.includes('"window_visible_edge_segments"'));
  assert.ok(macosMmSrc.includes('"occluder_rects"'));
  assert.ok(macosMmSrc.includes('"window_occluder_rects"'));
  assert.ok(macosMmSrc.includes('"ax_novalue_target_win_focused"'));
  assert.ok(macosMmSrc.includes('"native_signal_pointer_hit"'));
  assert.ok(macosMmSrc.includes('SetPropString(env, item, "visibility_reason", w.visibilityReason)'));
  assert.ok(macosMmSrc.includes('napi_set_named_property(env, obj, "windows", arr)'));
});

test("Native windows-key contract, simultaneous dual partially-overlapping borders, privacy-safe screen_info summary, and human_window_priority takeover_diagnostic", async () => {
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, workArea: { x: 1512, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  const createdWins = [];
  class OverlapMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.setBoundsCalls = [];
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      createdWins.push(this);
    }
    loadFile() {
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; this.setBoundsCalls.push({ ...b }); }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  let enabled = true;
  let monitorGen = 0;
  let currentFg = { pid: 9999, app_name: "FlopsDesktop", window_id: 9999, valid: true };
  let nativeActionOverride = null;

  // Device Hub (6101) & Chrome (6102) partially overlap each other on Display 1 (30% overlap -> 70% visible!)
  const liveVis = {
    6101: {
      pid: 9101,
      window_id: 6101,
      exists: true,
      visible_on_screen: true,
      visibility_reason: "partially_occluded",
      visible_ratio: 0.72,
      bounds: { x: 100, y: 100, width: 600, height: 420 },
      occluder_rects: [{ x: 100, y: 100, width: 220, height: 260 }], // covers top-left corner -> badge slides to top-right!
    },
    6102: {
      pid: 9102,
      window_id: 6102,
      exists: true,
      visible_on_screen: true,
      visibility_reason: "visible",
      visible_ratio: 1.0,
      bounds: { x: 480, y: 140, width: 640, height: 460 },
      occluder_rects: [],
    },
  };

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: OverlapMockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    windowFrameTrackIntervalMs: 25,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: () => ({
      platform: "darwin",
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true },
        screenRecording: { granted: true },
        listenerHealthy: true,
        faultListenerLost: false,
        secureInputActive: false,
        sessionLocked: false,
        controlEpoch: 1,
        cooldownRemainingMs: 0,
        foregroundWindow: currentFg,
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => currentFg,
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      supportsConcurrentDirectUi: () => true,
      supportsWindowDirectUi: () => true,
      readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "5000000000" }),
      setScopedTakeoverWatch: () => ({ ok: true }),
      drainTakeoverSignals: async ({ activateWatch = false }) => {
        if (activateWatch) monitorGen += 1;
        return { ok: true, monitorGen, nextSeq: 0, overflowed: false, monitorGenMismatch: false, signals: [] };
      },
      listWindows: async () => ({
        ok: true,
        axTrusted: true,
        screenRecordingGranted: true,
        filteredSensitiveCount: 0,
        windows: Object.values(liveVis).map((w) => ({
          window_id: w.window_id,
          pid: w.pid,
          app_name: w.window_id === 6101 ? "SecretDeviceHub" : "SecretChromeApp",
          bundle_id: "com.test.app",
          title: w.window_id === 6101 ? "Private DH Title" : "Private Chrome Tab",
          is_on_screen: true,
          bounds: w.bounds,
        })),
      }),
      // Intentionally return EXACT native macos.mm shape { ok: true, windows: [...] } WITHOUT .results!
      queryWindowsVisibility: async ({ targets }) => ({
        ok: true,
        windows: targets.map((t) => ({ ...liveVis[t.windowId] })),
      }),
      captureWindow: async (p) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 600, logical_height: 420 }),
      inspectWindowAxTree: async (p) => {
        const w = liveVis[p.windowNumber];
        return {
          ok: true,
          pid: p.pid,
          window_id: p.windowNumber,
          window_title: "Private Title",
          window_bounds: w.bounds,
          window_visible_on_screen: w.visible_on_screen,
          window_visibility_reason: w.visibility_reason,
          window_occluder_rects: w.occluder_rects,
          direct_ui_capable: true,
          truncated: false,
          secure_fields_redacted: 0,
          nodes: [
            {
              path: [0],
              depth: 1,
              role: "AXButton",
              identifier: `reload-${p.windowNumber}`,
              title: "Reload",
              enabled: true,
              focused: false,
              secure: false,
              frame: { x: 40, y: 40, screen_x: w.bounds.x + 40, screen_y: w.bounds.y + 40, width: 60, height: 24, visible_on_screen: true, visibility_reason: "visible" },
              supported_actions: ["press"],
            },
          ],
        };
      },
      performScopedAxAction: async (p) => {
        if (nativeActionOverride) return nativeActionOverride(p);
        return { ok: true, dispatched: true, changed: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false };
      },
      cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
      destroy: () => {},
    }),
  });

  const ownerDH = { account_id: "acct_secret_dh", conversation_id: "conv_secret_dh" };
  const ownerCh = { account_id: "acct_secret_ch", conversation_id: "conv_secret_ch" };

  try {
    // 1. Bind BOTH partially-overlapping windows (no border on bind alone), then observe BOTH in active runs ->
    //    BOTH frames render simultaneously with distinct high-contrast colors!
    const bDH = await ctrl.execCommand("bind_window", { pid: 9101, window_id: 6101 }, { sessionOwner: ownerDH });
    const bCh = await ctrl.execCommand("bind_window", { pid: 9102, window_id: 6102 }, { sessionOwner: ownerCh });
    assert.equal(bDH.ok, true);
    assert.equal(bCh.ok, true);
    assert.equal(bDH.window_border.visible_on_screen, false);
    assert.equal(bCh.window_border.visible_on_screen, false);
    const obsDHInit = await ctrl.execCommand("window_observe", { binding_id: bDH.binding_id }, { sessionOwner: ownerDH, runId: "run_dh", computerUseVisualId: "e".repeat(32) });
    const obsChInit = await ctrl.execCommand("window_observe", { binding_id: bCh.binding_id }, { sessionOwner: ownerCh, runId: "run_ch", computerUseVisualId: "f".repeat(32) });
    assert.equal(obsDHInit.ok, true);
    assert.equal(obsChInit.ok, true);
    assert.equal(obsDHInit.window_border.visible_on_screen, true, "Partially overlapped Device Hub MUST stay visible (clipped, not vanished!)");
    assert.equal(obsDHInit.window_border.visibility_reason, "partially_occluded");
    assert.equal(obsDHInit.window_border.occluder_count, 1);
    assert.equal(obsChInit.window_border.visible_on_screen, true);
    assert.equal(obsDHInit.window_border.accent_color, "#0ea5e9");
    assert.equal(obsChInit.window_border.accent_color, "#10b981");

    // Verify overlay IPC payload sent BOTH frames simultaneously with frame-local occluderRects & uncovered badgeCorner!
    const ptrWin = createdWins.find((w) => w.title.includes("Independent AI Pointers"));
    assert.ok(ptrWin);
    assert.ok(ptrWin.setBoundsCalls.length >= 1, "Overlay window stabilizes bounds via setBounds after creation");
    assert.equal(ptrWin.opts.fullscreenable, false);
    const lastSync = ptrWin.sent[ptrWin.sent.length - 1].payload;
    assert.equal(lastSync.frames.length, 2, "BOTH windows rendered simultaneously in the same overlay frame");
    const dhFrameIpc = lastSync.frames.find((f) => f.slotNumber === 1);
    assert.equal(dhFrameIpc.renderMode, "edge_segments", "Partially occluded window draws explicit exposed edge segments");
    assert.ok(dhFrameIpc.strokeSegments.length >= 3, "Exposed top/bottom/left-lower/right segments present");
    // Top edge [100..700] minus occluder [100..320] => ONLY [320..700] (length 380)!
    const dhTopSeg = dhFrameIpc.strokeSegments.find((s) => s.edge === "top");
    assert.deepEqual(dhTopSeg, { edge: "top", x: 320, y: 100, length: 380, maxThickness: 4 });
    // Badge MUST NOT overlap the occluder [100..320, 100..360]!
    assert.ok(dhFrameIpc.badgeAnchor && dhFrameIpc.badgeAnchor.x >= 320, "Badge slides away from top-left occluder");

    // Verify screen_info exposes privacy-safe window_borders_summary proving 2 concurrent visible frames!
    const info = await ctrl.execCommand("screen_info", {}, { sessionOwner: ownerDH });
    assert.equal(info.window_borders_summary.tracked_frame_count, 2);
    assert.equal(info.window_borders_summary.visible_frame_count, 2);
    const summaryStr = JSON.stringify(info.window_borders_summary);
    for (const secret of ["acct_secret_dh", "conv_secret_ch", "SecretDeviceHub", "Private Chrome Tab", bDH.binding_id, bCh.binding_id]) {
      assert.equal(summaryStr.includes(secret), false, `screen_info window_borders_summary must NEVER leak '${secret}'`);
    }

    // Verify live tracker consumes native { windows: [...] } shape (move Chrome -> bounds update!)
    liveVis[6102].bounds = { x: 520, y: 160, width: 700, height: 500 };
    await new Promise((r) => setTimeout(r, 70));
    const chFrameAfterTrack = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bCh.binding_id);
    assert.deepEqual(chFrameAfterTrack.bounds, { x: 520, y: 160, width: 700, height: 500 });

    // 2. Passive foreground viewing (zero physical input!) MUST NOT trigger false human_window_priority
    const obsCh = await ctrl.execCommand("window_observe", { binding_id: bCh.binding_id }, { sessionOwner: ownerCh });
    assert.equal(obsCh.ok, true);
    currentFg = { pid: 9102, app_name: "SecretChromeApp", window_id: 6102, valid: true };
    const allowFrontmostView = await ctrl.execCommand("window_action", {
      binding_id: bCh.binding_id,
      expected_session_frame_generation: obsCh.session_frame_generation,
      element_ref: obsCh.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerCh });
    assert.equal(allowFrontmostView.ok, true, "Merely viewing a frontmost bound window (0 physical input) must NOT fail with human_window_priority");
    assert.equal(allowFrontmostView.dispatched, true);

    // 3. Real physical pointer hit on THIS bound window pauses binding with privacy-safe takeover_diagnostic
    const obsCh2 = await ctrl.execCommand("window_observe", { binding_id: bCh.binding_id }, { sessionOwner: ownerCh });
    assert.equal(obsCh2.ok, true);
    nativeActionOverride = () => ({
      ok: false,
      dispatched: false,
      changed: false,
      sideEffectPossible: false,
      retrySafe: true,
      errorCode: "human_window_priority",
      error: "Unconsumed physical click/scroll hit this window prior to macOS AX dispatch.",
      diagnosticStage: "native_signal_pointer_hit",
      diagnosticAxError: "same_window",
    });
    const rejNativeHit = await ctrl.execCommand("window_action", {
      binding_id: bCh.binding_id,
      expected_session_frame_generation: obsCh2.session_frame_generation,
      element_ref: obsCh2.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerCh });
    assert.equal(rejNativeHit.ok, false);
    assert.equal(rejNativeHit.dispatched, false);
    assert.equal(rejNativeHit.errorCode, "human_window_priority");
    assert.equal(rejNativeHit.binding_preserved, true);
    assert.equal(rejNativeHit.human_control_state, "paused_for_human");
    assert.equal(rejNativeHit.requires_user_choice, true);
    assert.equal(rejNativeHit.takeover_diagnostic.stage, "native_signal_pointer_hit");
    assert.equal(rejNativeHit.takeover_diagnostic.trigger_source, "physical_pointer_hit");
    assert.equal(rejNativeHit.takeover_diagnostic.collision, "same_window");
    assert.equal(rejNativeHit.takeover_diagnostic.native_diag_code, "same_window");

    // Verify ZERO sensitive strings leaked into takeover_diagnostic!
    const diagStr = JSON.stringify([rejNativeHit.takeover_diagnostic]);
    for (const secret of ["SecretChromeApp", "Private Chrome Tab", "9102", "acct_secret_ch"]) {
      assert.equal(diagStr.includes(secret), false, `takeover_diagnostic must NEVER leak '${secret}'`);
    }
  } finally {
    ctrl.destroy();
  }
});

test("Chrome slow AXPress tab-switch timeout diagnostics, zero blind retry, and safe post-timeout drain recovery", async () => {
  const { normalizeWindowActionArgs } = require("../main/computerUseProtocol");
  const macosMmSrc = fs.readFileSync(path.resolve(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");

  // 1. Default window_action timeout upgraded to realistic bounded 2500ms (max 5000ms), while checkbox acceptance stays untouched
  const parsedDefault = normalizeWindowActionArgs({
    binding_id: "b1",
    expected_session_frame_generation: "abc:b1:1",
    element_ref: "el_1",
    action: "press",
  });
  assert.equal(parsedDefault.ok, true);
  assert.equal(parsedDefault.timeout_ms, 2500);
  const parsedClamped = normalizeWindowActionArgs({
    binding_id: "b1",
    expected_session_frame_generation: "abc:b1:1",
    element_ref: "el_1",
    action: "press",
    timeout_ms: 99999,
  });
  assert.equal(parsedClamped.timeout_ms, 5000);

  // 2. Native macos.mm static contract for bounded dispatch timeout, pre-commit abort check, dispatchEndNs, and 120ms post-press readback cap
  assert.ok(macosMmSrc.includes("ApplyAxRemainingTimeoutBounded(el.ref, deadlineMs, 4.5f)"));
  assert.ok(macosMmSrc.includes("const uint64_t dispatchEndNs = NowUptimeRawNs();"));
  assert.ok(macosMmSrc.includes('"dispatchEndNs"'));
  assert.ok(macosMmSrc.includes("needsValueReadback ? 0.20f : 0.12f"));

  // 3. Behavioral scenarios on REAL controller:
  //    (a) Native kAXErrorCannotComplete after AXPress -> outcome_unknown, dispatched=true, retry_safe=false,
  //        dispatch_error_code="kAXErrorCannotComplete", timeout_origin="native_ax_dispatch_error",
  //        window_draining=false, timing_ms present, immediate window_observe sees action_draining=false & recovers cleanly!
  //    (b) Hung native worker -> JS watchdog fires -> outcome_unknown, timeout_origin="js_watchdog_undrained",
  //        window_draining=true; concurrent action rejected with control_busy; mid-drain observe reports action_draining=true;
  //        late drain completion auto-bumps session_frame_generation so pre-drain observation is rejected (stale_session_frame_generation)
  //        and fresh post-drain observe reports action_draining=false and unlocks safely!
  let mode = "native_ax_err";
  let releaseHung = null;
  let hungEntered = false;
  let tabTitle = "Flops Docs - Google Chrome";

  const env = createWindowIndependentEnv({
    windows: [
      { window_id: 9601, pid: 32001, app_name: "Google Chrome", bundle_id: "com.google.Chrome", title: tabTitle, is_on_screen: true, bounds: { x: 80, y: 60, width: 1000, height: 700 } },
    ],
    axTreesByWinId: {
      9601: {
        ok: true,
        pid: 32001,
        window_id: 9601,
        window_title: tabTitle,
        window_bounds: { x: 80, y: 60, width: 1000, height: 700 },
        window_visible_on_screen: true,
        window_visibility_reason: "visible",
        direct_ui_capable: true,
        truncated: false,
        secure_fields_redacted: 0,
        nodes: [
          {
            path: [0, 1],
            depth: 2,
            role: "AXRadioButton",
            title: "New Tab",
            enabled: true,
            focused: false,
            secure: false,
            supported_actions: ["press"],
            frame: { x: 140, y: 12, screen_x: 220, screen_y: 72, width: 180, height: 32, visible_on_screen: true, visibility_reason: "visible" },
          },
        ],
      },
    },
    actionHandler: async () => {
      if (mode === "native_ax_err") {
        // Simulate Chrome tab actually switching right as AXPress returns kAXErrorCannotComplete!
        tabTitle = "New Tab - Google Chrome";
        return {
          ok: false,
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          errorCode: "outcome_unknown",
          error: "AX action 'press' returned kAXErrorCannotComplete; side effects cannot be ruled out, do not retry blindly.",
          outcomeState: "unknown",
          dispatchErrorCode: "kAXErrorCannotComplete",
          workerTiming: {
            clockSource: "darwin_clock_uptime_raw_ns",
            enterNs: "10000000000",
            dispatchStartNs: "10240000000",
            dispatchEndNs: "11490000000",
            exitNs: "11500000000",
          },
        };
      }
      if (mode === "hung_watchdog") {
        hungEntered = true;
        await new Promise((r) => { releaseHung = r; });
        return {
          ok: true,
          dispatched: true,
          changed: true,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "dispatched_ok",
        };
      }
      return {
        ok: true,
        dispatched: true,
        changed: true,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "dispatched_ok",
      };
    },
  });

  const owner = { account_id: "acct_ch", conversation_id: "conv_ch_tab" };
  try {
    const bindRes = await env.ctrl.execCommand("bind_window", { pid: 32001, window_id: 9601 }, { sessionOwner: owner });
    assert.equal(bindRes.ok, true);
    const obs1 = await env.ctrl.execCommand("window_observe", { binding_id: bindRes.binding_id }, { sessionOwner: owner });
    assert.equal(obs1.ok, true);
    assert.equal(obs1.window.action_draining, false);

    // (a) Native AX kAXErrorCannotComplete -> strict outcome_unknown + exact diagnostics + immediate re-observe recovery!
    const actErr = await env.ctrl.execCommand("window_action", {
      binding_id: bindRes.binding_id,
      expected_session_frame_generation: obs1.session_frame_generation,
      element_ref: obs1.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: owner });
    assert.equal(actErr.ok, false);
    assert.equal(actErr.dispatched, true);
    assert.equal(actErr.side_effect_possible, true);
    assert.equal(actErr.retry_safe, false, "MUST NOT allow blind retry on dispatched outcome_unknown");
    assert.equal(actErr.errorCode, "outcome_unknown");
    assert.equal(actErr.dispatch_error_code, "kAXErrorCannotComplete");
    assert.equal(actErr.timeout_origin, "native_ax_dispatch_error");
    assert.equal(actErr.recovery_guidance, "reobserve_before_next_action");
    assert.equal(actErr.window_draining, false, "Native already exited -> window is NOT stuck draining");
    assert.deepEqual(actErr.timing_ms, { total_ms: 1500, pre_dispatch_ms: 240, dispatch_ms: 1250 });

    // Re-observe immediately succeeds & sees action_draining=false
    const obs2 = await env.ctrl.execCommand("window_observe", { binding_id: bindRes.binding_id }, { sessionOwner: owner });
    assert.equal(obs2.ok, true);
    assert.equal(obs2.window.action_draining, false);

    // (b) True hung native worker -> JS watchdog fires with bounded timeout (timeout_ms: 200 -> watchdog ~700ms)
    mode = "hung_watchdog";
    const hungRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindRes.binding_id,
      expected_session_frame_generation: obs2.session_frame_generation,
      element_ref: obs2.ui_tree.nodes[0].element_ref,
      action: "press",
      timeout_ms: 200,
    }, { sessionOwner: owner });
    assert.equal(hungEntered, true);
    assert.equal(hungRes.ok, false);
    assert.equal(hungRes.dispatched, true);
    assert.equal(hungRes.retry_safe, false);
    assert.equal(hungRes.errorCode, "outcome_unknown");
    assert.equal(hungRes.timeout_origin, "js_watchdog_undrained");
    assert.equal(hungRes.recovery_guidance, "wait_drain_and_reobserve");
    assert.equal(hungRes.window_draining, true);

    // Mid-drain: BOTH window_observe and window_action are strictly blocked with control_busy until native worker drains!
    const obsMidDrain = await env.ctrl.execCommand("window_observe", { binding_id: bindRes.binding_id }, { sessionOwner: owner });
    assert.equal(obsMidDrain.ok, false);
    assert.equal(obsMidDrain.errorCode, "control_busy");
    assert.equal(obsMidDrain.window_draining, true);

    const blockedWhileDraining = await env.ctrl.execCommand("window_action", {
      binding_id: bindRes.binding_id,
      expected_session_frame_generation: hungRes.session_frame_generation,
      element_ref: obs2.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: owner });
    assert.equal(blockedWhileDraining.ok, false);
    assert.equal(blockedWhileDraining.dispatched, false);
    assert.equal(blockedWhileDraining.errorCode, "control_busy");

    // Release hung native worker -> late drain settles AND auto-bumps frameSeq so pre-drain gen is invalidated!
    mode = "ok";
    releaseHung();
    await new Promise((r) => setTimeout(r, 25));

    const staleAfterDrain = await env.ctrl.execCommand("window_action", {
      binding_id: bindRes.binding_id,
      expected_session_frame_generation: hungRes.session_frame_generation,
      element_ref: obs2.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: owner });
    assert.equal(staleAfterDrain.ok, false);
    assert.equal(staleAfterDrain.dispatched, false);
    assert.equal(staleAfterDrain.errorCode, "stale_frame_generation", "Late drain MUST bump session_frame_generation");

    // Fresh post-drain observe reports action_draining=false and unlocks next action cleanly!
    const obsPostDrain = await env.ctrl.execCommand("window_observe", { binding_id: bindRes.binding_id }, { sessionOwner: owner });
    assert.equal(obsPostDrain.ok, true);
    assert.equal(obsPostDrain.window.action_draining, false);
    const nextOk = await env.ctrl.execCommand("window_action", {
      binding_id: bindRes.binding_id,
      expected_session_frame_generation: obsPostDrain.session_frame_generation,
      element_ref: obsPostDrain.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: owner });
    assert.equal(nextOk.ok, true);
    assert.equal(nextOk.dispatched, true);
  } finally {
    if (typeof releaseHung === "function") releaseHung();
    env.ctrl.destroy();
  }
});

test("Edge-segment partial occlusion (5% narrow exposed strip, zero area cutoff, negative-origin multi-display straddling, target_point_occluded preserves border, full occlusion -> status chip)", () => {
  const { createSessionPointerOverlayManager } = require("../main/computerUsePointers");

  const overlayWins = [];
  class SegMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this._visible = false;
      this._destroyed = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      overlayWins.push(this);
    }
    loadFile() {
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  // Dual displays with NEGATIVE origin on Display L: [-1920..0] and Display R: [0..1512]
  const dispL = { display_id: "left", origin_x: -1920, origin_y: 0, logical_width: 1920, logical_height: 1080, is_primary: false };
  const dispR = { display_id: "right", origin_x: 0, origin_y: 0, logical_width: 1512, logical_height: 982, is_primary: true };
  const displays = [dispL, dispR];

  const mgr = createSessionPointerOverlayManager({
    BrowserWindow: SegMockWin,
    platform: "darwin",
    appRoot: path.resolve(__dirname, ".."),
    isEnabled: () => true,
    isDestroyed: () => false,
  });

  try {
    // 1. 95%-covered background window (1000x800 at x=100, y=100) with ONLY a 50px right strip exposed [1050..1100]!
    //    Center (600, 500) is buried AND exposed area is only 5% (< old 15% cutoff!), yet exposed edges MUST render!
    const winBounds = { x: 100, y: 100, width: 1000, height: 800 };
    const covering95 = [{ x: 100, y: 100, width: 950, height: 800 }];
    const res5pct = mgr.updateSessionWindowFrame("bind_narrow", {
      bounds: winBounds,
      phase: "bound",
      visibleOnScreen: true,
      visibilityReason: "partially_occluded",
      occluderRects: covering95,
      displays,
      preferredDisplay: dispR,
    });
    assert.equal(res5pct.visible_on_screen, true, "5% exposed edge strip MUST render partial border (NO 15% area cutoff!)");
    assert.equal(res5pct.visibility_reason, "partially_occluded");
    assert.equal(res5pct.visible_edge_segment_count, 3, "Exposed top(50px) + bottom(50px) + right(800px) segments");
    assert.equal(res5pct.visible_edge_length_px, 900);

    const rightWin = overlayWins.find((w) => w.bounds.x === 0);
    const narrowPayload = rightWin.sent[rightWin.sent.length - 1].payload;
    const narrowFrame = narrowPayload.frames.find((f) => f.slotNumber === 1);
    assert.equal(narrowFrame.renderMode, "edge_segments");
    assert.equal(narrowFrame.strokeSegments.filter((s) => s.edge === "left").length, 0, "Covered left edge MUST NOT be drawn");
    assert.deepEqual(narrowFrame.strokeSegments.find((s) => s.edge === "top"), { edge: "top", x: 1050, y: 100, length: 50, maxThickness: 4 });
    assert.deepEqual(narrowFrame.strokeSegments.find((s) => s.edge === "right"), { edge: "right", x: 1100, y: 100, length: 800, maxThickness: 4 });
    assert.equal(narrowFrame.badgeAnchor, null, "Badge hides cleanly when 50px sliver is too narrow so it never pokes onto covering app");

    // 1b. Ultra-narrow 1px, 2px, 3px, and 5px exposed edge segments MUST ALL render (ZERO 4px/6px cutoff!)
    //     AND inward stroke maxThickness MUST clamp strictly to the exposed width (0px spill onto covering window!).
    for (const exposedPx of [1, 2, 3, 5]) {
      const stripRes = mgr.updateSessionWindowFrame(`bind_strip_${exposedPx}`, {
        bounds: { x: 100, y: 100, width: 500, height: 400 }, // [100..600] x [100..500]
        phase: "operating",
        actionName: "press",
        visibleOnScreen: true,
        visibilityReason: "partially_occluded",
        // Covering window covers [100 .. 600 - exposedPx], leaving ONLY a `${exposedPx}px` right strip exposed!
        occluderRects: [{ x: 100, y: 100, width: 500 - exposedPx, height: 400 }],
        displays,
        preferredDisplay: dispR,
      });
      assert.equal(stripRes.visible_on_screen, true, `${exposedPx}px exposed edge strip MUST stay visible`);
      assert.equal(stripRes.visibility_reason, "partially_occluded");
      assert.equal(stripRes.visible_edge_segment_count, 3, `${exposedPx}px strip exposes top(${exposedPx}px) + bottom(${exposedPx}px) + right(400px)`);
      const latestRight = rightWin.sent[rightWin.sent.length - 1].payload;
      const f = latestRight.frames.find((fr) => fr.strokeSegments.some((s) => s.edge === "top" && s.length === exposedPx));
      assert.ok(f, `Expected rendered frame containing ${exposedPx}px top exposed segment`);
      const rightSeg = f.strokeSegments.find((s) => s.edge === "right");
      assert.equal(rightSeg.length, 400);
      assert.equal(rightSeg.maxThickness, Math.min(4, exposedPx), `${exposedPx}px strip MUST clamp inward thickness to <= ${exposedPx}px (0px spill onto covering app!)`);
      mgr.clearSessionWindowFrame(`bind_strip_${exposedPx}`);
    }

    // 1c. Isolated single 1px-long exposed edge notch (total exposed edge = 1px across entire window!) -> STILL visible!
    const notch1px = mgr.updateSessionWindowFrame("bind_notch_1px", {
      bounds: { x: 100, y: 100, width: 500, height: 400 },
      phase: "bound",
      visibleOnScreen: true,
      visibilityReason: "partially_occluded",
      // Two occluders cover everything except a 1px gap at top edge x=[299..300], y=[100..102]
      occluderRects: [
        { x: 100, y: 100, width: 199, height: 400 },
        { x: 300, y: 100, width: 300, height: 400 },
        { x: 299, y: 102, width: 1, height: 398 },
      ],
      displays,
      preferredDisplay: dispR,
    });
    assert.equal(notch1px.visible_on_screen, true, "Even a single 1px exposed edge segment MUST remain visible (no 4px/6px floor!)");
    assert.equal(notch1px.visible_edge_segment_count, 1);
    assert.equal(notch1px.visible_edge_length_px, 1);
    mgr.clearSessionWindowFrame("bind_notch_1px");

    // 2. Window straddling negative-origin Display L [-1920..0] & Display R [0..1512], partially covered on Display R!
    const straddleRes = mgr.updateSessionWindowFrame("bind_straddle", {
      bounds: { x: -400, y: 120, width: 800, height: 500 }, // [-400..400] x [120..620]
      phase: "operating",
      actionName: "press",
      visibleOnScreen: true,
      visibilityReason: "partially_occluded",
      occluderRects: [{ x: 100, y: 120, width: 300, height: 500 }], // covers right 300px on Display R
      displays,
      preferredDisplay: dispL,
    });
    assert.equal(straddleRes.visible_on_screen, true);
    assert.deepEqual(straddleRes.display_ids.sort(), ["left", "right"], "Straddling window splits exposed edge segments across BOTH displays");
    const leftWin = overlayWins.find((w) => w.bounds.x === -1920);
    assert.ok(leftWin, "Negative-origin Display L created its own overlay window");
    const leftFrame = leftWin.sent[leftWin.sent.length - 1].payload.frames.find((f) => f.slotNumber === straddleRes.slot_number);
    // Display L local X for [-400..0] is [1520..1920] (length 400)!
    assert.deepEqual(leftFrame.strokeSegments.find((s) => s.edge === "top"), { edge: "top", x: 1520, y: 120, length: 400, maxThickness: 4 });
    assert.deepEqual(leftFrame.strokeSegments.find((s) => s.edge === "left"), { edge: "left", x: 1520, y: 120, length: 500, maxThickness: 4 });
    // Display R local X for [0..100] (covered from 100..400) has top/bottom length 100 and NO right edge!
    const rightStraddle = rightWin.sent[rightWin.sent.length - 1].payload.frames.find((f) => f.slotNumber === straddleRes.slot_number);
    assert.deepEqual(rightStraddle.strokeSegments.find((s) => s.edge === "top"), { edge: "top", x: 0, y: 120, length: 100, maxThickness: 4 });
    assert.equal(rightStraddle.strokeSegments.filter((s) => s.edge === "right").length, 0, "Covered right edge on Display R MUST NOT be drawn");

    // 3. Complete occlusion (all 4 edges 100% covered) -> hides border completely & shows bottom-left status chip!
    const fullOcc = mgr.updateSessionWindowFrame("bind_narrow", {
      bounds: winBounds,
      phase: "bound",
      visibleOnScreen: true,
      visibilityReason: "partially_occluded",
      occluderRects: [{ x: 80, y: 80, width: 1040, height: 840 }],
      displays,
      preferredDisplay: dispR,
    });
    assert.equal(fullOcc.visible_on_screen, false, "100%-covered window MUST hide border");
    assert.equal(fullOcc.visibility_reason, "window_occluded");
    assert.ok(fullOcc.status_chip && fullOcc.status_chip.includes("已遮挡"));
  } finally {
    mgr.destroy();
  }
});

test("P0 js_watchdog_undrained fix: macOS backend queryWindowsVisibility avoids main-thread getStatus, preserves 5000ms cap, +1000ms watchdog headroom, and exposes privacy-safe last_late_drain", async () => {
  const { createMacosComputerUseBackend } = require("../main/computerUseMacos");

  let getStatusCalls = 0;
  let capturedNativeTimeoutMs = null;
  const readFakeStatus = () => {
    getStatusCalls += 1;
    return {
      ok: true,
      abiVersion: 3,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      listenerHealthy: true,
      faultListenerLost: false,
      sessionLocked: false,
      secureInputActive: false,
    };
  };
  const fakeAddon = {
    abiVersion: 3,
    setEventCallback: () => {},
    startMonitor: async () => ({ ok: true }),
    getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
    getStatus: readFakeStatus,
    getStatusAsync: async () => readFakeStatus(),
    queryWindowsVisibility: async ({ targets }) => ({
      ok: true,
      windows: targets.map((t) => ({
        pid: t.pid,
        window_id: t.windowId,
        exists: true,
        visible_on_screen: true,
        visibility_reason: "visible",
        bounds: { x: 100, y: 100, width: 600, height: 400 },
        visible_edge_segments: [],
        glow_edge_segments: [],
        occluder_rects: [],
      })),
    }),
    performScopedAxAction: async (args) => {
      capturedNativeTimeoutMs = args.timeoutMs;
      return { ok: true, dispatched: true, changed: true, outcomeState: "dispatched_ok" };
    },
    cancelScopedDirectUi: () => ({ ok: true }),
    drainTakeoverSignals: () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, signals: [] }),
    readMonotonicUptimeRawNs: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000000" }),
  };

  const macBackend = createMacosComputerUseBackend({
    addonPath: "/fake/computer_use.node",
    loadAddon: () => fakeAddon,
  });

  // 1. Repeated 180ms tracker ticks via queryWindowsVisibility MUST make ZERO getStatus() calls on the main thread!
  for (let i = 0; i < 5; i++) {
    const qRes = await macBackend.queryWindowsVisibility({
      targets: [{ pid: 29481, windowId: 8467 }],
      excludeWindowIds: [9001],
    });
    assert.equal(qRes.ok, true);
    assert.equal(qRes.windows.length, 1);
  }
  assert.equal(getStatusCalls, 0, "queryWindowsVisibility MUST NOT call addon.getStatus() (which runs synchronous main-thread AX)");

  // 2. performScopedAxAction honors up to 5000ms timeout (previously clamped to 3000ms!)
  const actRes = await macBackend.performScopedAxAction({
    operationId: "wui_cap_test",
    targetKey: "win:29481:8467",
    pid: 29481,
    windowNumber: 8467,
    elementPath: [0, 1],
    action: "press",
    timeoutMs: 4500,
    baselineSignalSeq: 0,
    baselineMonitorGen: 1,
  });
  assert.equal(actRes.ok, true);
  assert.equal(capturedNativeTimeoutMs, 4500, "macOS backend must pass through timeoutMs up to 5000ms");
  macBackend.destroy();

  // 3. +1000ms JS watchdog headroom allows a native call settling at nativeTimeoutMs + 650ms to report real native AXError
  //    instead of premature js_watchdog_undrained; AND a truly hung worker records privacy-safe last_late_drain!
  let mode = "slow_native_settle";
  let releaseHung = null;
  const env = createWindowIndependentEnv({
    windows: [
      { window_id: 8467, pid: 29481, app_name: "Device Hub", bundle_id: "com.apple.dt.Devices", title: "SENSITIVE_TITLE_NEVER_IN_DRAIN", is_on_screen: true, bounds: { x: 100, y: 80, width: 800, height: 600 } },
    ],
    axTreesByWinId: {
      8467: {
        ok: true,
        pid: 29481,
        window_id: 8467,
        window_title: "SENSITIVE_TITLE_NEVER_IN_DRAIN",
        window_bounds: { x: 100, y: 80, width: 800, height: 600 },
        window_visible_on_screen: true,
        window_visibility_reason: "visible",
        direct_ui_capable: true,
        truncated: false,
        secure_fields_redacted: 0,
        nodes: [
          {
            path: [0, 1],
            depth: 2,
            role: "AXButton",
            title: "Home",
            enabled: true,
            focused: false,
            secure: false,
            supported_actions: ["press"],
            frame: { x: 20, y: 20, screen_x: 120, screen_y: 100, width: 60, height: 28, visible_on_screen: true, visibility_reason: "visible" },
          },
        ],
      },
    },
    actionHandler: async () => {
      if (mode === "slow_native_settle") {
        // Settles at ~820ms (> 200ms + 500ms old headroom, < 200ms + 1000ms new headroom!)
        await new Promise((r) => setTimeout(r, 760));
        return {
          ok: false,
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          errorCode: "outcome_unknown",
          outcomeState: "unknown",
          dispatchErrorCode: "kAXErrorCannotComplete",
          workerTiming: {
            clockSource: "darwin_clock_uptime_raw_ns",
            enterNs: "1000000000",
            dispatchStartNs: "1050000000",
            dispatchEndNs: "1810000000",
            exitNs: "1820000000",
          },
        };
      }
      if (mode === "hung_then_drain") {
        await new Promise((r) => { releaseHung = r; });
        return {
          ok: false,
          dispatched: false,
          changed: false,
          errorCode: "operation_timeout",
          error: "SENSITIVE_TITLE_NEVER_IN_DRAIN raw error",
          workerTiming: {
            clockSource: "darwin_clock_uptime_raw_ns",
            enterNs: "2000000000",
            exitNs: "3400000000",
          },
        };
      }
      return { ok: true, dispatched: true, changed: true, outcomeState: "dispatched_ok" };
    },
  });

  const owner = { account_id: "acct_p0", conversation_id: "conv_p0" };
  try {
    const bind = await env.ctrl.execCommand("bind_window", { pid: 29481, window_id: 8467 }, { sessionOwner: owner });
    const obs1 = await env.ctrl.execCommand("window_observe", { binding_id: bind.binding_id }, { sessionOwner: owner });

    const slowRes = await env.ctrl.execCommand("window_action", {
      binding_id: bind.binding_id,
      expected_session_frame_generation: obs1.session_frame_generation,
      element_ref: obs1.ui_tree.nodes[0].element_ref,
      action: "press",
      timeout_ms: 200,
    }, { sessionOwner: owner });
    assert.equal(slowRes.timeout_origin, "native_ax_dispatch_error", "New +1000ms headroom must let native AXError settle instead of premature js_watchdog_undrained");
    assert.equal(slowRes.dispatch_error_code, "kAXErrorCannotComplete");
    assert.deepEqual(slowRes.timing_ms, { total_ms: 820, pre_dispatch_ms: 50, dispatch_ms: 760 });

    const obs2 = await env.ctrl.execCommand("window_observe", { binding_id: bind.binding_id }, { sessionOwner: owner });
    mode = "hung_then_drain";
    const hungRes = await env.ctrl.execCommand("window_action", {
      binding_id: bind.binding_id,
      expected_session_frame_generation: obs2.session_frame_generation,
      element_ref: obs2.ui_tree.nodes[0].element_ref,
      action: "press",
      timeout_ms: 200,
    }, { sessionOwner: owner });
    assert.equal(hungRes.timeout_origin, "js_watchdog_undrained");
    assert.equal(hungRes.window_draining, true);

    releaseHung();
    await new Promise((r) => setTimeout(r, 30));

    const obs3 = await env.ctrl.execCommand("window_observe", { binding_id: bind.binding_id }, { sessionOwner: owner });
    assert.equal(obs3.ok, true);
    assert.equal(obs3.window.action_draining, false);
    assert.ok(obs3.window.last_late_drain, "Post-drain observe must expose privacy-safe last_late_drain summary");
    assert.equal(obs3.window.last_late_drain.operation_id, hungRes.operation_id);
    assert.equal(obs3.window.last_late_drain.dispatched, false);
    assert.equal(obs3.window.last_late_drain.error_code, "operation_timeout");
    assert.deepEqual(obs3.window.last_late_drain.timing_ms, { total_ms: 1400 });
    assert.ok(!JSON.stringify(obs3.window.last_late_drain).includes("SENSITIVE_TITLE_NEVER_IN_DRAIN"), "last_late_drain must never leak raw error strings or window titles");

    // Subsequent successful action clears last_late_drain
    mode = "ok";
    const okAct = await env.ctrl.execCommand("window_action", {
      binding_id: bind.binding_id,
      expected_session_frame_generation: obs3.session_frame_generation,
      element_ref: obs3.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: owner });
    assert.equal(okAct.ok, true);
    const obs4 = await env.ctrl.execCommand("window_observe", { binding_id: bind.binding_id }, { sessionOwner: owner });
    assert.equal(obs4.window.last_late_drain, undefined, "Successful action clears stale last_late_drain");
  } finally {
    env.ctrl.destroy();
  }

  // 4. Static assertions on macos.mm P0 timeout/concurrency fixes
  const macosMmSrc = fs.readFileSync(path.join(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");
  assert.ok(macosMmSrc.includes("AXUIElementSetMessagingTimeout(focusedWin, 0.08f)"), "QueryForegroundWindow must bound focusedWin AX timeout");
  assert.ok(macosMmSrc.includes("if (targetPid <= 0 || info.pid == targetPid)"), "QueryFocusedWindowThreadSafe must skip querying unrelated foreground app AXFocusedWindow");
  assert.ok(macosMmSrc.includes("ScheduleDedicatedAsyncWork<ScopedAxActionResult>"), "performScopedAxAction must run on dedicated GCD queue isolated from 4-thread libuv pool");
  assert.ok(macosMmSrc.includes("ScheduleDedicatedAsyncWork<QueryWindowsVisibilityResult>"), "queryWindowsVisibility must run on dedicated GCD queue");
});

test("Self-PID Electron SIGSEGV crash guard: macOS backend & controller refuse in-process AX/coord while keeping self-window screenshot observe working", async () => {
  let nativeInspectCalls = 0;
  let nativeAxActionCalls = 0;
  let nativeCoordActionCalls = 0;
  let nativeCaptureCalls = 0;

  const readSelfStatus = () => ({
    ok: true,
    abiVersion: 3,
    accessibilityGranted: true,
    screenRecordingGranted: true,
    listenerHealthy: true,
    faultListenerLost: false,
    sessionLocked: false,
    secureInputActive: false,
  });
  const fakeAddon = {
    abiVersion: 3,
    setEventCallback: () => {},
    startMonitor: async () => ({ ok: true }),
    getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
    getStatus: readSelfStatus,
    getStatusAsync: async () => readSelfStatus(),
    captureWindow: async (args) => {
      nativeCaptureCalls += 1;
      return {
        ok: true,
        base64: Buffer.from("\x89PNG\r\n\x1a\nself").toString("base64"),
        mime_type: "image/png",
        window_id: args.windowNumber,
        pid: args.pid,
        origin_x: 0,
        origin_y: 0,
        logical_width: 900,
        logical_height: 700,
        image_width: 1800,
        image_height: 1400,
        scale_factor: 2,
        coordinate_space: "window_logical",
      };
    },
    inspectWindowAxTree: async () => {
      nativeInspectCalls += 1;
      throw new Error("MUST NEVER invoke native inspectWindowAxTree on self PID!");
    },
    performScopedAxAction: async () => {
      nativeAxActionCalls += 1;
      throw new Error("MUST NEVER invoke native performScopedAxAction on self PID!");
    },
    performScopedWindowCoordAction: async () => {
      nativeCoordActionCalls += 1;
      throw new Error("MUST NEVER invoke native performScopedWindowCoordAction on self PID!");
    },
    cancelScopedDirectUi: () => ({ ok: true }),
    drainTakeoverSignals: () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, signals: [] }),
    readMonotonicUptimeRawNs: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "1000000000" }),
  };

  const macBackend = createMacosComputerUseBackend({
    addonPath: "/fake/computer_use.node",
    loadAddon: () => fakeAddon,
  });

  try {
    const axSelf = await macBackend.inspectWindowAxTree({ pid: process.pid, windowNumber: 12345 });
    assert.equal(axSelf.ok, false);
    assert.equal(axSelf.errorCode, "self_process_ax_unsupported");
    assert.equal(nativeInspectCalls, 0);

    const actSelf = await macBackend.performScopedAxAction({
      operationId: "wui_self_ax",
      targetKey: `win:${process.pid}:12345`,
      pid: process.pid,
      windowNumber: 12345,
      elementPath: [0],
      action: "press",
      baselineSignalSeq: 0,
      baselineMonitorGen: 1,
    });
    assert.equal(actSelf.ok, false);
    assert.equal(actSelf.dispatched, false);
    assert.equal(actSelf.errorCode, "self_process_ax_unsupported");
    assert.equal(nativeAxActionCalls, 0);

    const coordSelf = await macBackend.performScopedWindowCoordAction({
      operationId: "wui_self_coord",
      targetKey: `win:${process.pid}:12345`,
      pid: process.pid,
      windowNumber: 12345,
      action: "click",
      x: 50,
      y: 50,
      baselineSignalSeq: 0,
      baselineMonitorGen: 1,
    });
    assert.equal(coordSelf.ok, false);
    assert.equal(coordSelf.dispatched, false);
    assert.equal(coordSelf.errorCode, "self_process_input_denied");
    assert.equal(nativeCoordActionCalls, 0);

    // ScreenCaptureKit captureWindow on self PID remains safe and functional!
    const shotSelf = await macBackend.captureWindow({ pid: process.pid, windowNumber: 12345 });
    assert.equal(shotSelf.ok, true);
    assert.equal(nativeCaptureCalls, 1);
  } finally {
    macBackend.destroy();
  }

  // Controller-level observe on self PID window returns ok:true with screenshot + ui_tree self_process_ax_unsupported, and refuses coord action!
  const selfWinId = 77701;
  const env = createWindowIndependentEnv({
    windows: [
      { window_id: selfWinId, pid: process.pid, app_name: "FlopsDesktop", bundle_id: "com.flops.desktop", title: "Flops", is_on_screen: true, bounds: { x: 40, y: 40, width: 900, height: 700 } },
    ],
    axTreesByWinId: {
      [selfWinId]: {
        ok: false,
        errorCode: "self_process_ax_unsupported",
        error: "In-process macOS AX tree inspection on FlopsDesktop's own window is disabled.",
      },
    },
  });
  const owner = { account_id: "acct_self", conversation_id: "conv_self" };
  try {
    const bind = await env.ctrl.execCommand("bind_window", { pid: process.pid, window_id: selfWinId }, { sessionOwner: owner });
    assert.equal(bind.ok, true);
    const obs = await env.ctrl.execCommand("window_observe", { binding_id: bind.binding_id, include_screenshot: true, include_ui_tree: true }, { sessionOwner: owner });
    assert.equal(obs.ok, true, "Observing self window MUST succeed with screenshot even when AX tree is disabled");
    assert.equal(obs.screenshot.ok, true);
    assert.equal(obs.ui_tree.ok, false);
    assert.equal(obs.ui_tree.error_code, "self_process_ax_unsupported");

    const coordDenied = await env.ctrl.execCommand("window_action", {
      binding_id: bind.binding_id,
      expected_session_frame_generation: obs.session_frame_generation,
      action: "click",
      x: 100,
      y: 100,
    }, { sessionOwner: owner });
    assert.equal(coordDenied.ok, false);
    assert.equal(coordDenied.dispatched, false);
    assert.equal(coordDenied.errorCode, "self_process_input_denied");
    assert.equal(env.scopedCoordActionCalls.length, 0);
    assert.equal(env.sharedHardwareCalls.length, 0);
  } finally {
    env.ctrl.destroy();
  }

  // Static contract assertions on macos.mm for all self-PID guards & performScopedWindowCoordAction
  const macosMmSrc = fs.readFileSync(path.join(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");
  assert.ok(macosMmSrc.includes("self_process_ax_unsupported"), "macos.mm must reject self-PID AX calls");
  assert.ok(macosMmSrc.includes("self_process_input_denied"), "macos.mm must reject self-PID coordinate input");
  assert.ok(macosMmSrc.includes("if (targetAppEl != nullptr && targetPid > 0 && targetPid != selfPid)"), "QueryFocusedWindowThreadSafe must skip in-process AX on selfPid");
  assert.ok(macosMmSrc.includes('{"performScopedWindowCoordAction", nullptr, PerformScopedWindowCoordActionApi'), "macos.mm Init must export performScopedWindowCoordAction");
  assert.ok(macosMmSrc.includes("BuildPublicWindowMouseCgEventOnMainThread"), "NSEvent construction must be isolated to main thread helper");
  assert.ok(macosMmSrc.includes("CGEventPostToPid(static_cast<pid_t>(op.pid)"), "Coord dispatch must use CGEventPostToPid and NEVER kCGHIDEventTap");
});

test("P2 generalized independent window-local coordinate click/double_click/right_click/drag: multi-session concurrency, bounds/stale-frame checks, mid-drag human takeover release, and zero shared_hardware fallback", async () => {
  let dragStartedResolve = null;
  const dragStarted = new Promise((r) => { dragStartedResolve = r; });
  let allowDragFinish = null;
  const dragGate = new Promise((r) => { allowDragFinish = r; });
  let overlapObserved = false;
  let activeInFlight = 0;

  const env = createWindowIndependentEnv({
    coordActionHandler: async (payload) => {
      activeInFlight += 1;
      if (activeInFlight >= 2) overlapObserved = true;
      try {
        if (payload.action === "drag" && payload.windowNumber === 1001 && payload.fromX === 40) {
          dragStartedResolve();
          await dragGate;
          return {
            ok: true,
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "dispatched_coord",
            deliveryChannel: "macos_nsevent_post_to_pid",
            action: "drag",
            focusStolenByTarget: false,
            stepsCompleted: payload.steps,
            dragInterrupted: false,
            mouseUpReleased: true,
            pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: 100 + payload.toX, screenY: 100 + payload.toY },
            pointerObservation: { version: 1, observationValid: true, windowComplete: true, invalidReasons: [], observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0 },
          };
        }
        if (payload.action === "drag" && payload.fromX === 90) {
          // Simulate mid-drag human same-window takeover with matching leftMouseUp release!
          return {
            ok: false,
            errorCode: "human_window_priority",
            error: "Unconsumed physical input targeted this window mid-drag.",
            dispatched: true,
            changed: null,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "aborted_mid_dispatch",
            deliveryChannel: "macos_nsevent_post_to_pid",
            action: "drag",
            focusStolenByTarget: false,
            stepsCompleted: 3,
            dragInterrupted: true,
            mouseUpReleased: true,
            diagnosticStage: "native_signal_pointer_hit",
            diagnosticAxError: "same_window",
            pointerObservation: { version: 1, observationValid: false, windowComplete: false, invalidReasons: ["cancelled"], observedExternalMouseEvents: null, observedOwnMouseEchoEvents: null, controlEpochDelta: null, netCursorDisplacement: null },
          };
        }
        return {
          ok: true,
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "dispatched_coord",
          deliveryChannel: "macos_nsevent_post_to_pid",
          action: payload.action,
          focusStolenByTarget: payload.action === "right_click",
          stepsCompleted: 0,
          dragInterrupted: false,
          mouseUpReleased: true,
          pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: 100 + payload.x, screenY: 100 + payload.y },
          pointerObservation: { version: 1, observationValid: true, windowComplete: true, invalidReasons: [], observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0 },
        };
      } finally {
        activeInFlight -= 1;
      }
    },
  });

  const ownerA = { account_id: "acct_1", conversation_id: "conv_A" };
  const ownerB = { account_id: "acct_1", conversation_id: "conv_B" };

  try {
    const bindA = await env.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
    const bindB = await env.ctrl.execCommand("bind_window", { pid: 5002, window_id: 1002 }, { sessionOwner: ownerB });
    assert.equal(bindA.ok, true);
    assert.equal(bindB.ok, true);

    const obsA1 = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id }, { sessionOwner: ownerA });
    const obsB1 = await env.ctrl.execCommand("window_observe", { binding_id: bindB.binding_id }, { sessionOwner: ownerB });

    // 1. Out-of-bounds click & drag rejected BEFORE dispatch
    const oobClick = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "click",
      x: 650,
      y: 100,
    }, { sessionOwner: ownerA });
    assert.equal(oobClick.ok, false);
    assert.equal(oobClick.dispatched, false);
    assert.equal(oobClick.errorCode, "out_of_bounds");

    const oobDrag = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "drag",
      from_x: 20,
      from_y: 20,
      to_x: 200,
      to_y: 999,
    }, { sessionOwner: ownerA });
    assert.equal(oobDrag.ok, false);
    assert.equal(oobDrag.dispatched, false);
    assert.equal(oobDrag.errorCode, "out_of_bounds");

    // 2. Concurrent multi-session overlap: Session A drags on Win 1001 while Session B clicks on Win 1002!
    const dragPromiseA = env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "drag",
      from_x: 40,
      from_y: 50,
      to_x: 240,
      to_y: 150,
      duration_ms: 280,
      steps: 6,
    }, { sessionOwner: ownerA });
    await dragStarted;

    const clickResB = await env.ctrl.execCommand("window_action", {
      binding_id: bindB.binding_id,
      expected_session_frame_generation: obsB1.session_frame_generation,
      action: "double_click",
      x: 100,
      y: 120,
    }, { sessionOwner: ownerB });
    assert.equal(clickResB.ok, true);
    assert.equal(clickResB.dispatched, true);
    assert.equal(clickResB.outcome_state, "dispatched_coord");
    assert.equal(clickResB.delivery_channel, "macos_nsevent_post_to_pid");
    assert.equal(clickResB.focus_stolen_by_target, false);
    assert.equal(clickResB.mouse_up_released, true);
    assert.equal(overlapObserved, true, "Two distinct bound windows MUST run coordinate actions concurrently!");

    // Same-window overlapping call while A is dragging MUST be rejected (control_busy)
    const busySameWin = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "click",
      x: 50,
      y: 50,
    }, { sessionOwner: ownerA });
    assert.equal(busySameWin.ok, false);
    assert.equal(busySameWin.dispatched, false);
    assert.equal(busySameWin.errorCode, "control_busy");

    allowDragFinish();
    const dragResA = await dragPromiseA;
    assert.equal(dragResA.ok, true);
    assert.equal(dragResA.dispatched, true);
    assert.equal(dragResA.outcome_state, "dispatched_coord");
    assert.equal(dragResA.coord_steps_completed, 6);
    assert.equal(dragResA.drag_interrupted, false);
    assert.equal(dragResA.mouse_up_released, true);
    assert.equal(dragResA.retry_safe, false);

    // 3. Stale session_frame_generation after dispatch MUST be rejected
    const staleAfterDrag = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "click",
      x: 50,
      y: 50,
    }, { sessionOwner: ownerA });
    assert.equal(staleAfterDrag.ok, false);
    assert.equal(staleAfterDrag.errorCode, "stale_frame_generation");

    // 4. Honest focus_stolen_by_target reporting on right_click + mid-drag human takeover release
    const obsA2 = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id }, { sessionOwner: ownerA });
    const rightClickRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA2.session_frame_generation,
      action: "right_click",
      x: 120,
      y: 120,
    }, { sessionOwner: ownerA });
    assert.equal(rightClickRes.ok, true);
    assert.equal(rightClickRes.focus_stolen_by_target, true);

    const obsA3 = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id }, { sessionOwner: ownerA });
    const abortedDrag = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA3.session_frame_generation,
      action: "drag",
      from_x: 90,
      from_y: 90,
      to_x: 260,
      to_y: 190,
    }, { sessionOwner: ownerA });
    assert.equal(abortedDrag.ok, false);
    assert.equal(abortedDrag.dispatched, true);
    assert.equal(abortedDrag.errorCode, "human_window_priority");
    assert.equal(abortedDrag.outcome_state, "aborted_mid_dispatch");
    assert.equal(abortedDrag.drag_interrupted, true);
    assert.equal(abortedDrag.mouse_up_released, true);
    assert.equal(abortedDrag.coord_steps_completed, 3);
    assert.equal(abortedDrag.retry_safe, false);

    assert.equal(env.sharedHardwareCalls.length, 0, "Independent coordinate actions MUST NEVER invoke shared_hardware input");
  } finally {
    allowDragFinish();
    env.ctrl.destroy();
  }

  // 5. Backend lacking performScopedWindowCoordAction MUST refuse with fallback_refused=true (ZERO shared_hardware fallback!)
  const legacyEnv = createWindowIndependentEnv({ omitCoordAction: true });
  try {
    const bindL = await legacyEnv.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
    const obsL = await legacyEnv.ctrl.execCommand("window_observe", { binding_id: bindL.binding_id }, { sessionOwner: ownerA });
    const refused = await legacyEnv.ctrl.execCommand("window_action", {
      binding_id: bindL.binding_id,
      expected_session_frame_generation: obsL.session_frame_generation,
      action: "click",
      x: 50,
      y: 50,
    }, { sessionOwner: ownerA });
    assert.equal(refused.ok, false);
    assert.equal(refused.dispatched, false);
    assert.equal(refused.errorCode, "window_coord_action_unsupported");
    assert.equal(refused.fallback_refused, true);
    assert.equal(legacyEnv.sharedHardwareCalls.length, 0);
  } finally {
    legacyEnv.ctrl.destroy();
  }
});

test("window_observe bounded end-to-end termination & cancel when native captureWindow / AX never returns (prevents 299s hang & stuck observing phase)", async () => {
  // 1. macOS backend captureWindow & inspectWindowAxTree JS watchdogs when native addon NEVER settles
  const readNeverStatus = () => ({
    ok: true,
    abiVersion: 3,
    accessibilityGranted: true,
    screenRecordingGranted: true,
    listenerHealthy: true,
    faultListenerLost: false,
    sessionLocked: false,
    secureInputActive: false,
  });
  const neverResolvingAddon = {
    abiVersion: 3,
    setEventCallback: () => {},
    startMonitor: async () => ({ ok: true }),
    getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
    getStatus: readNeverStatus,
    getStatusAsync: async () => readNeverStatus(),
    captureWindow: () => new Promise(() => {}),
    inspectWindowAxTree: () => new Promise(() => {}),
  };
  const macBackend = createMacosComputerUseBackend({
    addonPath: "/fake/computer_use.node",
    loadAddon: () => neverResolvingAddon,
  });
  try {
    const t0 = Date.now();
    const [capRes, axRes] = await Promise.all([
      macBackend.captureWindow({ pid: 29481, windowNumber: 8467, timeoutMs: 500 }),
      macBackend.inspectWindowAxTree({ pid: 29481, windowNumber: 8467, timeoutMs: 200 }),
    ]);
    const elapsed = Date.now() - t0;
    assert.equal(capRes.ok, false);
    assert.equal(capRes.errorCode, "operation_timeout");
    assert.equal(capRes.timeoutOrigin, "js_capture_watchdog");
    assert.equal(axRes.ok, false);
    assert.equal(axRes.errorCode, "operation_timeout");
    assert.equal(axRes.timeoutOrigin, "js_ax_inspect_watchdog");
    assert.ok(elapsed < 4000, `Expected bounded JS watchdog <4000ms, got ${elapsed}ms`);
  } finally {
    macBackend.destroy();
  }

  // 2. Controller observeBoundWindow with never-returning captureWindow:
  //    (a) immediate abort on per-task cancel (/cancel), (b) bounded watchdog timeout, (c) late resolution ignored!
  let lateResolveCapture = null;
  let captureCallCount = 0;
  const env = createWindowIndependentEnv({
    windows: [
      { window_id: 8467, pid: 29481, app_name: "Device Hub", bundle_id: "com.apple.dt.Devices", title: "Device Hub", is_on_screen: true, bounds: { x: 100, y: 80, width: 800, height: 600 } },
    ],
    captureWindowHandler: () => {
      captureCallCount += 1;
      if (captureCallCount === 1) {
        return new Promise((resolve) => { lateResolveCapture = resolve; });
      }
      if (captureCallCount === 2) {
        return new Promise(() => {});
      }
      return Promise.resolve({
        ok: true,
        base64: Buffer.from("\x89PNG\r\n\x1a\nok").toString("base64"),
        mime_type: "image/png",
        window_id: 8467,
        pid: 29481,
        origin_x: 100,
        origin_y: 80,
        logical_width: 800,
        logical_height: 600,
        image_width: 1600,
        image_height: 1200,
        scale_factor: 2,
        coordinate_space: "window_logical",
      });
    },
  });
  const owner = { account_id: "acct_obs", conversation_id: "conv_obs" };
  try {
    const bind = await env.ctrl.execCommand("bind_window", { pid: 29481, window_id: 8467 }, { sessionOwner: owner });
    assert.equal(bind.ok, true);

    // (a) Per-task cancel via HTTP /cancel aborts hung window_observe immediately!
    const bridge = await env.ctrl.startBridgeServer();
    const tCancelStart = Date.now();
    const obsCancelPromise = env.ctrl.execCommand("window_observe", {
      binding_id: bind.binding_id,
      include_screenshot: true,
      include_ui_tree: false,
      timeout_ms: 4000,
    }, { sessionOwner: owner, taskId: "task-obs-cancel-1" });

    await new Promise((r) => setTimeout(r, 30));
    const cancelHttp = await httpJson(`${bridge.url}/cancel`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Flops-Computer-Use-Token": bridge.token,
      },
      body: {
        task_id: "task-obs-cancel-1",
        reason: "cancel_tool",
        session_owner: owner,
      },
    });
    assert.equal(cancelHttp.status, 200);
    const obsCancelled = await obsCancelPromise;
    const cancelElapsed = Date.now() - tCancelStart;
    assert.equal(obsCancelled.ok, false);
    assert.equal(obsCancelled.errorCode, "cancelled");
    assert.ok(cancelElapsed < 1000, `Expected immediate cancel (<1000ms), got ${cancelElapsed}ms`);

    // Late resolution of cancelled capture must not crash or leak state
    lateResolveCapture({ ok: true, base64: "AA==" });
    await new Promise((r) => setTimeout(r, 20));

    // (b) Bounded JS observe watchdog when captureWindow never settles (timeout_ms=500 -> watchdog 2000ms)
    const tWdStart = Date.now();
    const obsTimedOut = await env.ctrl.execCommand("window_observe", {
      binding_id: bind.binding_id,
      include_screenshot: true,
      include_ui_tree: false,
      timeout_ms: 500,
    }, { sessionOwner: owner, taskId: "task-obs-wd-2" });
    const wdElapsed = Date.now() - tWdStart;
    assert.equal(obsTimedOut.ok, false);
    assert.equal(obsTimedOut.errorCode, "operation_timeout");
    assert.equal(obsTimedOut.timeout_origin, "js_observe_watchdog");
    assert.ok(wdElapsed < 3500, `Expected bounded observe watchdog (<3500ms), got ${wdElapsed}ms`);

    // (c) Subsequent normal observe succeeds cleanly (session not stuck in observing phase!)
    const obsOk = await env.ctrl.execCommand("window_observe", {
      binding_id: bind.binding_id,
      include_screenshot: true,
      include_ui_tree: false,
      timeout_ms: 2000,
    }, { sessionOwner: owner, taskId: "task-obs-ok-3" });
    assert.equal(obsOk.ok, true);
    assert.equal(obsOk.screenshot.ok, true);
  } finally {
    env.ctrl.destroy();
  }

  // 3. Static contract assertion on macos.mm CaptureWindowApi leak-free abandoned-callback guard
  const macosMmSrc = fs.readFileSync(path.join(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");
  assert.ok(macosMmSrc.includes("struct ScShotWaitState"), "CaptureWindowApi must guard SCScreenshotManager completion with mutex + abandoned flag");
  assert.ok(macosMmSrc.includes("if (!shotState->abandoned)"), "Late SCScreenshotManager completion must NEVER CGImageRetain after timeout/cancel");
  assert.ok(macosMmSrc.includes("startEmergencySeq"), "CaptureWindowApi must honor global emergency cancellation");
});

test("Independent bound-window keyboard (type/press_key), screenshot-only resize bounds sync, concurrency, privacy, same-PID safety & legacy refusal", async () => {
  const ownerA = { account_id: "acct_k1", conversation_id: "conv_kA" };
  const ownerB = { account_id: "acct_k2", conversation_id: "conv_kB" };
  const ownerC = { account_id: "acct_k3", conversation_id: "conv_kC" };

  let resizedCapture = false;
  let holdTypeA = false;
  let notifyTypeAEntered = null;
  let releaseTypeA = null;
  const typeAEntered = new Promise((resolve) => { notifyTypeAEntered = resolve; });
  const typeARelease = new Promise((resolve) => { releaseTypeA = resolve; });
  let modeOverride = null;

  const env = createWindowIndependentEnv({
    windows: [
      { window_id: 2001, pid: 6001, app_name: "EditorApp", bundle_id: "com.test.editor", title: "Doc A", is_on_screen: true, bounds: { x: 100, y: 80, width: 600, height: 420 } },
      { window_id: 2002, pid: 6002, app_name: "BrowserApp", bundle_id: "com.test.browser", title: "Page B", is_on_screen: true, bounds: { x: 740, y: 80, width: 640, height: 460 } },
      { window_id: 2003, pid: 6001, app_name: "EditorApp", bundle_id: "com.test.editor", title: "Doc A2 (same PID)", is_on_screen: true, bounds: { x: 120, y: 520, width: 500, height: 320 } },
    ],
    captureWindowHandler: async (payload) => ({
      ok: true,
      base64: Buffer.from("\x89PNG\r\n\x1a\nmock").toString("base64"),
      mime_type: "image/png",
      window_id: payload.windowNumber,
      pid: payload.pid,
      origin_x: payload.windowNumber === 2001 ? 100 : 740,
      origin_y: 80,
      logical_width: (payload.windowNumber === 2001 && resizedCapture) ? 920 : 600,
      logical_height: (payload.windowNumber === 2001 && resizedCapture) ? 680 : 420,
      image_width: (payload.windowNumber === 2001 && resizedCapture) ? 1840 : 1200,
      image_height: (payload.windowNumber === 2001 && resizedCapture) ? 1360 : 840,
      scale_factor: 2,
      coordinate_space: "window_logical",
    }),
    keyboardActionHandler: async (payload) => {
      if (modeOverride === "secure_field") {
        return {
          ok: false,
          errorCode: "secure_field_denied",
          error: "Focused control is a password/secure text field.",
          dispatched: false,
          changed: false,
          sideEffectPossible: false,
          retrySafe: true,
          outcomeState: "rejected_before_dispatch",
          deliveryChannel: "macos_nsevent_post_to_pid",
          action: payload.action,
          charsDispatched: 0,
          keyboardInterrupted: false,
          keysReleased: true,
          modifiersReleased: true,
        };
      }
      if (modeOverride === "mid_interrupt") {
        return {
          ok: false,
          errorCode: "human_window_priority",
          error: "Human took over target window during typing.",
          dispatched: true,
          changed: null,
          sideEffectPossible: true,
          retrySafe: false,
          outcomeState: "aborted_mid_dispatch",
          deliveryChannel: "macos_nsevent_post_to_pid",
          action: payload.action,
          charsDispatched: 3,
          keyboardInterrupted: true,
          keysReleased: true,
          modifiersReleased: true,
        };
      }
      if (holdTypeA && payload.windowNumber === 2001) {
        notifyTypeAEntered();
        await typeARelease;
      }
      return {
        ok: true,
        dispatched: true,
        changed: null,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "dispatched_keyboard",
        deliveryChannel: "macos_nsevent_post_to_pid",
        action: payload.action,
        ...(payload.action === "press_key" && payload.keyCode === 0x00 && payload.modifierMask === (1 << 3)
          ? { shortcutRouting: "macos_standard_keybinding_select_all" }
          : {}),
        ...(payload.action === "press_key" && payload.keyCode === 0x06 && payload.modifierMask === (1 << 3)
          ? { shortcutBackgroundLimitation: "macos_menu_key_equivalent_requires_key_window" }
          : {}),
        focusStolenByTarget: false,
        charsDispatched: payload.action === "type" ? [...String(payload.text || "")].length : 1,
        keyboardInterrupted: false,
        keysReleased: true,
        modifiersReleased: true,
      };
    },
  });

  try {
    // 1. Screenshot-only observe (include_ui_tree=false) refreshes sess.bounds after window resize!
    const bindA = await env.ctrl.execCommand("bind_window", { pid: 6001, window_id: 2001 }, { sessionOwner: ownerA });
    const bindB = await env.ctrl.execCommand("bind_window", { pid: 6002, window_id: 2002 }, { sessionOwner: ownerB });
    assert.equal(bindA.ok, true);
    assert.equal(bindB.ok, true);

    resizedCapture = true;
    const obsResized = await env.ctrl.execCommand("window_observe", {
      binding_id: bindA.binding_id,
      include_screenshot: true,
      include_ui_tree: false,
    }, { sessionOwner: ownerA });
    assert.equal(obsResized.ok, true);
    assert.equal(obsResized.window.bounds.width, 920);
    assert.equal(obsResized.window.bounds.height, 680);

    // Coordinate inside newly resized region (800, 600) MUST succeed (previously failed stale 600x420 bounds!)
    const clickResized = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsResized.session_frame_generation,
      action: "click",
      x: 800,
      y: 600,
    }, { sessionOwner: ownerA });
    assert.equal(clickResized.ok, true);
    assert.equal(clickResized.outcome_state, "dispatched_coord");

    // 2. Concurrent typing across two different PIDs (ASCII + Chinese Unicode + optional click point)
    //    AND verify typed text NEVER leaks into any HUD IPC message!
    const obsA1 = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const obsB1 = await env.ctrl.execCommand("window_observe", { binding_id: bindB.binding_id, include_ui_tree: false }, { sessionOwner: ownerB });
    const secretSentinel = "SECRET_TYPED_TEXT_你好世界_991827";

    holdTypeA = true;
    const pTypeA = env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "type",
      x: 240,
      y: 160,
      text: secretSentinel,
    }, { sessionOwner: ownerA });
    await typeAEntered;

    // Session B types concurrently on a different PID while Session A is in-flight!
    const resTypeB = await env.ctrl.execCommand("window_action", {
      binding_id: bindB.binding_id,
      expected_session_frame_generation: obsB1.session_frame_generation,
      action: "press_key",
      key: "a",
      modifiers: ["primary", "shift"],
    }, { sessionOwner: ownerB });
    assert.equal(resTypeB.ok, true);
    assert.equal(resTypeB.outcome_state, "dispatched_keyboard");
    assert.equal(resTypeB.delivery_channel, "macos_nsevent_post_to_pid");
    assert.equal(resTypeB.keys_released, true);
    assert.equal(resTypeB.modifiers_released, true);
    const bCall = env.scopedKeyboardActionCalls.find((c) => c.windowNumber === 2002);
    assert.equal(bCall.action, "press_key");
    assert.equal(bCall.keyCode, 0x00, "macOS kVK_ANSI_A == 0x00");
    assert.equal(bCall.modifierMask, (1 << 3) | (1 << 0), "primary on darwin maps to MOD_SUPER (Cmd) | MOD_SHIFT");

    releaseTypeA();
    const resTypeA = await pTypeA;
    assert.equal(resTypeA.ok, true);
    assert.equal(resTypeA.outcome_state, "dispatched_keyboard");
    assert.equal(resTypeA.chars_dispatched, [...secretSentinel].length);
    const aCall = env.scopedKeyboardActionCalls.find((c) => c.windowNumber === 2001);
    assert.equal(aCall.x, 240);
    assert.equal(aCall.y, 160);
    assert.equal(aCall.text, secretSentinel);

    // Privacy check: typed text MUST NEVER appear in any MockHudWindow IPC payload!
    for (const win of MockHudWindow.instances) {
      const serialized = JSON.stringify(win.sent);
      assert.equal(serialized.includes(secretSentinel), false, "Typed text MUST NEVER leak into HUD IPC payloads");
    }

    // 3. Stale frame generation after typing + out_of_bounds optional click point
    const staleRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      action: "type",
      text: "stale",
    }, { sessionOwner: ownerA });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.errorCode, "stale_frame_generation");

    const obsA2 = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const oobRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA2.session_frame_generation,
      action: "type",
      x: 5000,
      y: 100,
      text: "oob",
    }, { sessionOwner: ownerA });
    assert.equal(oobRes.ok, false);
    assert.equal(oobRes.errorCode, "out_of_bounds");

    // 4. Password / secure field refusal (dispatched=false, retry_safe=true)
    modeOverride = "secure_field";
    const secRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA2.session_frame_generation,
      action: "type",
      x: 150,
      y: 220,
      text: "pw-should-not-type",
    }, { sessionOwner: ownerA });
    assert.equal(secRes.ok, false);
    assert.equal(secRes.dispatched, false);
    assert.equal(secRes.errorCode, "secure_field_denied");

    // 5. Mid-dispatch human takeover abort reports keys_released & modifiers_released & retry_safe=false
    modeOverride = "mid_interrupt";
    const intRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA2.session_frame_generation,
      action: "type",
      text: "abcdef",
    }, { sessionOwner: ownerA });
    assert.equal(intRes.ok, false);
    assert.equal(intRes.dispatched, true);
    assert.equal(intRes.errorCode, "human_window_priority");
    assert.equal(intRes.outcome_state, "aborted_mid_dispatch");
    assert.equal(intRes.keyboard_interrupted, true);
    assert.equal(intRes.keys_released, true);
    assert.equal(intRes.modifiers_released, true);
    assert.equal(intRes.chars_dispatched, 3);
    assert.equal(intRes.retry_safe, false);
    assert.equal(intRes.binding_preserved, true);
    assert.equal(intRes.human_control_state, "paused_for_human");
    assert.equal(intRes.interrupted_dispatched, true);
    assert.equal(intRes.resume_policy, "verify_post_state_no_blind_retry");
    modeOverride = null;

    // 6b. Plain observe without user collaboration decision MUST still block window_action (system-enforced gate!)
    const obsWhilePaused = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    assert.equal(obsWhilePaused.ok, true);
    assert.equal(obsWhilePaused.human_control_state, "paused_for_human");
    const blockedBeforeAllow = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsWhilePaused.session_frame_generation,
      action: "press_key",
      key: "a",
      modifiers: ["primary"],
    }, { sessionOwner: ownerA });
    assert.equal(blockedBeforeAllow.ok, false);
    assert.equal(blockedBeforeAllow.dispatched, false);
    assert.equal(blockedBeforeAllow.errorCode, "human_collaboration_required");

    // Explicit user collaboration approval via window_observe unlocks binding & surfaces previous_interrupted_dispatched!
    const obsA2b = await env.ctrl.execCommand("window_observe", {
      binding_id: bindA.binding_id,
      include_ui_tree: false,
      collaboration_decision: "allow_for_binding",
      wait_for_human_release: true,
      wait_timeout_ms: 2500,
    }, { sessionOwner: ownerA });
    assert.equal(obsA2b.ok, true);
    assert.equal(obsA2b.human_control_state, "collaborating");
    assert.equal(obsA2b.collaboration_active, true);
    assert.equal(obsA2b.human_released, true);
    assert.equal(obsA2b.previous_interrupted_dispatched, true);
    const selectAllRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA2b.session_frame_generation,
      action: "press_key",
      key: "a",
      modifiers: ["primary"],
    }, { sessionOwner: ownerA });
    assert.equal(selectAllRes.ok, true);
    assert.equal(selectAllRes.shortcut_routing, "macos_standard_keybinding_select_all");

    const obsA2c = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const undoRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA2c.session_frame_generation,
      action: "press_key",
      key: "z",
      modifiers: ["primary"],
    }, { sessionOwner: ownerA });
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.shortcut_background_limitation, "macos_menu_key_equivalent_requires_key_window");

    // 6. Same-PID multi-window keyboard ambiguity gate: binding sibling window 2003 (same PID 6001)
    //    MUST refuse keyboard actions on either window with same_pid_keyboard_window_ambiguous!
    const bindA2 = await env.ctrl.execCommand("bind_window", { pid: 6001, window_id: 2003 }, { sessionOwner: ownerC });
    assert.equal(bindA2.ok, true);
    const obsA3 = await env.ctrl.execCommand("window_observe", { binding_id: bindA.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const ambigRes = await env.ctrl.execCommand("window_action", {
      binding_id: bindA.binding_id,
      expected_session_frame_generation: obsA3.session_frame_generation,
      action: "type",
      text: "must-reject-same-pid",
    }, { sessionOwner: ownerA });
    assert.equal(ambigRes.ok, false);
    assert.equal(ambigRes.dispatched, false);
    assert.equal(ambigRes.errorCode, "same_pid_keyboard_window_ambiguous");
    assert.equal(ambigRes.fallback_refused, true);

    assert.equal(env.sharedHardwareCalls.length, 0, "Independent window keyboard actions MUST NEVER invoke shared_hardware");
  } finally {
    releaseTypeA?.();
    env.ctrl.destroy();
  }

  // 7. Legacy backend lacking performScopedWindowKeyboardAction refuses with fallback_refused=true
  const legacyEnv = createWindowIndependentEnv({ omitKeyboardAction: true });
  try {
    const bindL = await legacyEnv.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
    const obsL = await legacyEnv.ctrl.execCommand("window_observe", { binding_id: bindL.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const refused = await legacyEnv.ctrl.execCommand("window_action", {
      binding_id: bindL.binding_id,
      expected_session_frame_generation: obsL.session_frame_generation,
      action: "type",
      text: "no-fallback",
    }, { sessionOwner: ownerA });
    assert.equal(refused.ok, false);
    assert.equal(refused.dispatched, false);
    assert.equal(refused.errorCode, "window_keyboard_action_unsupported");
    assert.equal(refused.fallback_refused, true);
    assert.equal(legacyEnv.sharedHardwareCalls.length, 0);
  } finally {
    legacyEnv.ctrl.destroy();
  }

  // 8. macOS backend self_process_input_denied gate on performScopedWindowKeyboardAction
  const macBackend = createMacosComputerUseBackend({
    addonPath: "/fake/computer_use.node",
    loadAddon: () => ({
      abiVersion: 3,
      setEventCallback: () => {},
      startMonitor: async () => ({ ok: true }),
      getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
      getStatus: () => ({ ok: true, abiVersion: 3 }),
      getStatusAsync: async () => ({ ok: true, abiVersion: 3 }),
    }),
  });
  try {
    const selfDenied = await macBackend.performScopedWindowKeyboardAction({
      operationId: "wui_self_1",
      targetKey: `pid:${process.pid}|wid_num:10`,
      pid: process.pid,
      windowNumber: 10,
      action: "type",
      text: "nope",
      baselineSignalSeq: 0,
      baselineMonitorGen: 1,
    });
    assert.equal(selfDenied.ok, false);
    assert.equal(selfDenied.dispatched, false);
    assert.equal(selfDenied.errorCode, "self_process_input_denied");
  } finally {
    macBackend.destroy();
  }

  // 9. Static contract checks on macos.mm for generalized window keyboard + drag delta fix
  const macosMmSrc = fs.readFileSync(path.join(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");
  assert.ok(macosMmSrc.includes("PerformScopedWindowKeyboardActionApi"));
  assert.ok(macosMmSrc.includes("RunScopedWindowKeyboardActionWorker"));
  assert.ok(macosMmSrc.includes("BuildPublicWindowKeyCgEventOnMainThread"));
  assert.ok(macosMmSrc.includes("IsTargetFocusedElementSecureAx"));
  assert.ok(macosMmSrc.includes("CGEventKeyboardSetUnicodeString"));
  assert.ok(macosMmSrc.includes("kCGMouseEventDeltaX"));
  assert.ok(macosMmSrc.includes("kCGMouseEventDeltaY"));
  assert.ok(macosMmSrc.includes("macos_standard_keybinding_select_all"));
  assert.ok(macosMmSrc.includes("macos_menu_key_equivalent_requires_key_window"));
  assert.ok(macosMmSrc.includes("first_mouse_drag"));
  assert.ok(macosMmSrc.includes("non_activating_click"));
  assert.ok(macosMmSrc.includes("coordDeliveryProfile"));
  assert.ok(macosMmSrc.includes("gestureEvNum"));

  // 10. Generalized background coord delivery profiles: default standard click, opt-in non_activating click,
  //     first_mouse_drag, and fail-closed validation for invalid or non-click click_delivery
  const envCoord = createWindowIndependentEnv();
  try {
    const bindC = await envCoord.ctrl.execCommand("bind_window", { pid: 5001, window_id: 1001 }, { sessionOwner: ownerA });
    assert.equal(bindC.ok, true);
    const obsC1 = await envCoord.ctrl.execCommand("window_observe", { binding_id: bindC.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const stdClick = await envCoord.ctrl.execCommand("window_action", {
      binding_id: bindC.binding_id,
      expected_session_frame_generation: obsC1.session_frame_generation,
      action: "click",
      x: 50,
      y: 60,
    }, { sessionOwner: ownerA });
    assert.equal(stdClick.ok, true);
    assert.equal(stdClick.coord_delivery_profile, "standard");
    assert.equal(envCoord.scopedCoordActionCalls.at(-1).clickDelivery, "standard");

    const obsC2 = await envCoord.ctrl.execCommand("window_observe", { binding_id: bindC.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const nonActClick = await envCoord.ctrl.execCommand("window_action", {
      binding_id: bindC.binding_id,
      expected_session_frame_generation: obsC2.session_frame_generation,
      action: "click",
      x: 50,
      y: 60,
      click_delivery: "non_activating",
    }, { sessionOwner: ownerA });
    assert.equal(nonActClick.ok, true);
    assert.equal(nonActClick.coord_delivery_profile, "non_activating_click");
    assert.equal(envCoord.scopedCoordActionCalls.at(-1).clickDelivery, "non_activating");

    const obsC3 = await envCoord.ctrl.execCommand("window_observe", { binding_id: bindC.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const dragRes = await envCoord.ctrl.execCommand("window_action", {
      binding_id: bindC.binding_id,
      expected_session_frame_generation: obsC3.session_frame_generation,
      action: "drag",
      from_x: 30,
      from_y: 40,
      to_x: 150,
      to_y: 40,
    }, { sessionOwner: ownerA });
    assert.equal(dragRes.ok, true);
    assert.equal(dragRes.coord_delivery_profile, "first_mouse_drag");

    // Reject invalid click_delivery and reject click_delivery on non-click actions before dispatch
    const obsC4 = await envCoord.ctrl.execCommand("window_observe", { binding_id: bindC.binding_id, include_ui_tree: false }, { sessionOwner: ownerA });
    const badVal = await envCoord.ctrl.execCommand("window_action", {
      binding_id: bindC.binding_id,
      expected_session_frame_generation: obsC4.session_frame_generation,
      action: "click",
      x: 50,
      y: 60,
      click_delivery: "cmd_force",
    }, { sessionOwner: ownerA });
    assert.equal(badVal.ok, false);
    assert.equal(badVal.dispatched, false);
    assert.equal(badVal.errorCode, "invalid_arguments");

    const badOnDrag = await envCoord.ctrl.execCommand("window_action", {
      binding_id: bindC.binding_id,
      expected_session_frame_generation: obsC4.session_frame_generation,
      action: "drag",
      from_x: 30,
      from_y: 40,
      to_x: 150,
      to_y: 40,
      click_delivery: "non_activating",
    }, { sessionOwner: ownerA });
    assert.equal(badOnDrag.ok, false);
    assert.equal(badOnDrag.dispatched, false);
    assert.equal(badOnDrag.errorCode, "invalid_arguments");
  } finally {
    envCoord.ctrl.destroy();
  }
});

test("Focus vs physical input separation, paused border preserved across visual-clear, binding-scoped collaboration, wait_for_human_release reset/cancel, and cross-window isolation", async () => {
  const screen = makeFakeScreen();
  const settings = {
    readWindowCloseSetting: () => ({ computerUseEnabled: true }),
    writeWindowCloseSetting: () => {},
  };
  const zeroPtrObs = () => ({
    version: 1,
    observationValid: true,
    windowComplete: true,
    invalidReasons: [],
    observedExternalMouseEvents: 0,
    observedOwnMouseEchoEvents: 0,
    controlEpochDelta: 0,
    netCursorDisplacement: 0,
  });

  let eventCb = null;
  let watchActive = false;
  let monitorGen = 0;
  let nextSigSeq = 0;
  const queuedSignals = [];
  let currentFg = { pid: 9999, app_name: "FlopsDesktop", window_id: 9999, valid: true };
  let simulateSelfActivateNext = false;

  const ownerA = { account_id: "acct_collab", conversation_id: "conv_A" };
  const ownerB = { account_id: "acct_collab", conversation_id: "conv_B" };

  const backend = {
    isAvailable: () => true,
    getStatus: () => ({
      nativeAvailable: true,
      accessibility: { granted: true },
      screenRecording: { granted: true },
      listenerHealthy: true,
      faultListenerLost: false,
      sessionLocked: false,
      secureInputActive: false,
      cooldownRemainingMs: 0,
      controlEpoch: 1,
      foregroundWindow: currentFg,
    }),
    setEventCallback: (cb) => { eventCb = cb; },
    startMonitor: () => ({ ok: true }),
    stopMonitor: () => ({ ok: true }),
    emergencyRelease: () => ({ ok: true }),
    getForegroundWindow: () => currentFg,
    supportsWindowDirectUi: () => true,
    supportsConcurrentDirectUi: () => true,
    setScopedTakeoverWatch: (active) => {
      watchActive = Boolean(active);
      return { ok: true, watchActive };
    },
    drainTakeoverSignals: ({ afterSeq = 0, expectedMonitorGen = 0, activateWatch = false } = {}) => {
      if (activateWatch && !watchActive) {
        watchActive = true;
        monitorGen += 1;
      }
      if (expectedMonitorGen && expectedMonitorGen !== monitorGen) {
        return { ok: true, monitorGenMismatch: true, monitorGen, latestSeq: nextSigSeq, signals: [] };
      }
      const out = queuedSignals.filter((s) => s.monitorGen === monitorGen && s.seq > afterSeq);
      return { ok: true, watchActive, monitorGen, nextSeq: nextSigSeq, latestSeq: nextSigSeq, overflowed: false, monitorGenMismatch: false, signals: out };
    },
    listWindows: () => ({
      ok: true,
      windows: [
        { pid: 7001, window_id: 7101, app_name: "DeviceHubMock", bundle_id: "com.test.dh", title: "Phone A", is_on_screen: true, bounds: { x: 80, y: 80, width: 520, height: 640 } },
        { pid: 7002, window_id: 7102, app_name: "NotesMock", bundle_id: "com.test.notes", title: "Window B", is_on_screen: true, bounds: { x: 660, y: 80, width: 520, height: 640 } },
      ],
    }),
    queryWindowsVisibility: ({ targets = [] } = {}) => ({
      ok: true,
      windows: targets.map((t) => ({
        pid: t.pid,
        window_id: t.windowId,
        exists: true,
        visible_on_screen: true,
        visibility_reason: "visible",
        bounds: t.windowId === 7101
          ? { x: 80, y: 80, width: 520, height: 640 }
          : { x: 660, y: 80, width: 520, height: 640 },
        occluder_rects: [],
      })),
    }),
    captureWindow: ({ windowNumber }) => ({
      ok: true,
      base64: Buffer.from(`png-${windowNumber}`).toString("base64"),
      mime_type: "image/png",
      origin_x: windowNumber === 7101 ? 80 : 660,
      origin_y: 80,
      logical_width: 520,
      logical_height: 640,
      image_width: 1040,
      image_height: 1280,
      scale_factor: 2,
      coordinate_space: "window_logical",
    }),
    inspectWindowAxTree: ({ windowNumber }) => ({
      ok: true,
      direct_ui_capable: true,
      window_title: windowNumber === 7101 ? "Phone A" : "Window B",
      window_bounds: windowNumber === 7101
        ? { x: 80, y: 80, width: 520, height: 640 }
        : { x: 660, y: 80, width: 520, height: 640 },
      window_visible_on_screen: true,
      window_visibility_reason: "visible",
      nodes: [
        {
          depth: 1,
          path: [0],
          role: "AXButton",
          identifier: "more_actions",
          title: "More Actions",
          enabled: true,
          focused: false,
          secure: false,
          supported_actions: ["press", "cancel"],
          frame: { screen_x: 120, screen_y: 120, width: 80, height: 32, visible_on_screen: true, visibility_reason: "visible" },
        },
      ],
    }),
    performScopedAxAction: ({ pid, windowNumber, action }) => {
      const wasFrontmost = currentFg.pid === pid && currentFg.window_id === windowNumber;
      let focusStolen = false;
      if (simulateSelfActivateNext && !wasFrontmost) {
        simulateSelfActivateNext = false;
        currentFg = { pid, app_name: "DeviceHubMock", window_id: windowNumber, valid: true };
        focusStolen = true;
      }
      return {
        ok: true,
        dispatched: true,
        changed: true,
        sideEffectPossible: true,
        retrySafe: false,
        outcomeState: "dispatched_ok",
        action,
        windowWasFrontmost: wasFrontmost,
        focusStolenByTarget: focusStolen,
        pointerObservation: zeroPtrObs(),
        pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: 160, screenY: 136 },
      };
    },
    cancelScopedDirectUi: () => ({ ok: true }),
    readMonotonicClock: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: String(BigInt(Date.now()) * 1000000n) }),
  };

  const ctrl = createComputerUseController({
    BrowserWindow: MockHudWindow,
    screen,
    powerMonitor: new EventEmitter(),
    settings,
    platform: "darwin",
    backendOverride: ({ onEvent }) => {
      eventCb = onEvent;
      return backend;
    },
    windowDirectUiEnabled: true,
    windowFrameTrackIntervalMs: 0,
    humanReleaseIdleMs: 90,
  });

  try {
    const visualHoldA = {
      session_owner: ownerA,
      run_id: "run_collab_1",
      computer_use_visual_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    const bA = await ctrl.execCommand("bind_window", { pid: 7001, window_id: 7101 }, { sessionOwner: ownerA, visualHold: visualHoldA });
    const bB = await ctrl.execCommand("bind_window", { pid: 7002, window_id: 7102 }, { sessionOwner: ownerB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    assert.equal(bA.human_control_state, "active");

    // 1. AXPress causes target self-activation -> honestly reports focus_stolen_by_target=true;
    //    immediate AXCancel while target is frontmost MUST SUCCEED (NOT false human_window_priority)!
    const obsA1 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, visualHold: visualHoldA });
    simulateSelfActivateNext = true;
    const pressRes = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      element_ref: obsA1.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA, visualHold: visualHoldA });
    assert.equal(pressRes.ok, true);
    assert.equal(pressRes.focus_stolen_by_target, true);
    assert.equal(pressRes.window_is_frontmost, false);

    const obsA2 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, visualHold: visualHoldA });
    const cancelRes = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA2.session_frame_generation,
      element_ref: obsA2.ui_tree.nodes[0].element_ref,
      action: "cancel",
    }, { sessionOwner: ownerA, visualHold: visualHoldA });
    assert.equal(cancelRes.ok, true, "Immediate AXCancel on self-activated frontmost window MUST NOT fail with human_window_priority");
    assert.equal(cancelRes.window_is_frontmost, true);
    assert.equal(cancelRes.focus_stolen_by_target, false);

    // 2. Human clicks a DISTINCT window while A is still frontmost -> MUST NOT pause A!
    const obsA3 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, visualHold: visualHoldA });
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
      hitWindow: { pid: 9999, window_id: 9999, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 2 });
    await new Promise((r) => setTimeout(r, 25));
    const afterDistinctClick = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA3.session_frame_generation,
      element_ref: obsA3.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA, visualHold: visualHoldA });
    assert.equal(afterDistinctClick.ok, true, "Clicking a distinct window while A is frontmost must NOT pause A");

    // 3. Human physically clicks THIS bound window A while idle between steps ->
    //    pauses A (binding preserved, amber paused border), keeps paused border across POST /visual-clear (ask_user_question!),
    //    hard-rejects window_action with human_collaboration_required, and leaves B 100% unaffected!
    const obsA4 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, visualHold: visualHoldA });
    const obsB1 = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB });
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
      hitWindow: { pid: 7001, window_id: 7101, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 3 });
    await new Promise((r) => setTimeout(r, 25));

    // Simulate flops_runner sending POST /visual-clear when ask_user_question suspends the run
    const clearRes = ctrl.clearVisualHold(visualHoldA);
    assert.equal(clearRes.ok, true);
    const frameSnapPaused = ctrl.getWindowFramesSnapshotInternal();
    const pausedA = frameSnapPaused.frames.find((f) => f.binding_id === bA.binding_id);
    assert.ok(pausedA, "Paused border MUST remain visible while ask_user_question awaits user choice");
    assert.equal(pausedA.phase, "paused");
    assert.equal(pausedA.badge, "AI #1 · 已为你暂停");

    // System-enforced gate: window_action on A is HARD-REJECTED before explicit user choice
    const gateReject = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA4.session_frame_generation,
      element_ref: obsA4.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA });
    assert.equal(gateReject.ok, false);
    assert.equal(gateReject.dispatched, false);
    assert.equal(gateReject.errorCode, "human_collaboration_required");
    assert.equal(gateReject.binding_preserved, true);
    assert.equal(gateReject.requires_user_choice, true);

    // Cross-window isolation: B continues operating normally!
    const actB = await ctrl.execCommand("window_action", {
      binding_id: bB.binding_id,
      expected_session_frame_generation: obsB1.session_frame_generation,
      element_ref: obsB1.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerB });
    assert.equal(actB.ok, true, "Unaffected window B must continue normally while A is paused");

    // Invalid collaboration_decision is rejected
    const badDecision = await ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      collaboration_decision: "forever_ignore_human",
    }, { sessionOwner: ownerA });
    assert.equal(badDecision.ok, false);
    assert.equal(badDecision.errorCode, "invalid_arguments");

    // 4. User allows collaboration for THIS binding + mid-wait human click resets idle countdown cleanly!
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
      hitWindow: { pid: 7001, window_id: 7101, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 4 });
    await new Promise((r) => setTimeout(r, 20));

    const waitStart = Date.now();
    const waitObsP = ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      collaboration_decision: "allow_for_binding",
      wait_for_human_release: true,
      wait_timeout_ms: 1000,
    }, { sessionOwner: ownerA });

    // Inject another physical click 45ms into the 90ms idle countdown -> must extend wait!
    setTimeout(() => {
      nextSigSeq += 1;
      queuedSignals.push({
        monitorGen,
        seq: nextSigSeq,
        kind: "mouse_button",
        eventTimeTargetProven: true,
        fgWindow: { pid: 7001, window_id: 7101, valid: true },
        hitWindow: { pid: 7001, window_id: 7101, valid: true },
      });
      eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 5 });
    }, 45);

    const collabObs = await waitObsP;
    const waitElapsed = Date.now() - waitStart;
    assert.equal(collabObs.ok, true);
    assert.equal(collabObs.human_control_state, "collaborating");
    assert.equal(collabObs.collaboration_active, true);
    assert.equal(collabObs.human_released, true);
    assert.ok(waitElapsed >= 110, `Expected mid-wait click to extend release wait (got ${waitElapsed}ms)`);
    assert.equal(collabObs.window_border.badge, "AI #1 · 协作中");

    // 5. In collaborating mode, real-time human input yields WITHOUT re-asking (human_input_active_yield, requires_user_choice=false)
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_scroll",
      eventTimeTargetProven: true,
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
      hitWindow: { pid: 7001, window_id: 7101, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_scroll", controlEpoch: 6 });
    await new Promise((r) => setTimeout(r, 15));

    const yieldRes = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: collabObs.session_frame_generation,
      element_ref: collabObs.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA });
    assert.equal(yieldRes.ok, false);
    assert.equal(yieldRes.dispatched, false);
    assert.equal(yieldRes.errorCode, "human_input_active_yield");
    assert.equal(yieldRes.collaboration_active, true);
    assert.equal(yieldRes.requires_user_choice, false, "Collaborating mode must yield cleanly without re-asking user");

    // Wait for human release & re-observe -> action succeeds again!
    const collabObs2 = await ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      wait_for_human_release: true,
      wait_timeout_ms: 1000,
    }, { sessionOwner: ownerA });
    assert.equal(collabObs2.ok, true);
    assert.equal(collabObs2.collaboration_active, true);
    const actA2 = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: collabObs2.session_frame_generation,
      element_ref: collabObs2.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA });
    assert.equal(actA2.ok, true);
    assert.equal(actA2.collaboration_active, true);

    // 6. Explicit session cancel revokes collaboration AND aborts in-flight wait_for_human_release immediately!
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
      hitWindow: { pid: 7001, window_id: 7101, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 7 });
    await new Promise((r) => setTimeout(r, 15));

    const cancelWaitStart = Date.now();
    const abortWaitP = ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      wait_for_human_release: true,
      wait_timeout_ms: 5000,
    }, { sessionOwner: ownerA });
    setTimeout(() => {
      void ctrl.cancelScopedDirectUiSession({ sessionOwner: ownerA, bindingId: bA.binding_id });
    }, 20);
    const abortedWait = await abortWaitP;
    assert.equal(abortedWait.ok, false);
    assert.equal(abortedWait.errorCode, "cancelled");
    assert.ok(Date.now() - cancelWaitStart < 1000, "Cancel must abort wait_for_human_release immediately");

    // Verify collaboration was revoked by session cancel (back to 'active')!
    const obsAfterCancel = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(obsAfterCancel.ok, true);
    assert.equal(obsAfterCancel.human_control_state, "active");
    assert.equal(obsAfterCancel.collaboration_active, false);

    // 7. keep_paused MUST fail closed on active binding (never self-pause!), and only maintain genuinely paused_for_human
    const keepActiveReject = await ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      collaboration_decision: "keep_paused",
    }, { sessionOwner: ownerA });
    assert.equal(keepActiveReject.ok, false);
    assert.equal(keepActiveReject.errorCode, "not_paused_for_human");
    assert.equal(keepActiveReject.human_control_state, "active");

    // Trigger genuine human click on active Window A -> pauses A -> keep_paused maintains paused_for_human
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
      hitWindow: { pid: 7001, window_id: 7101, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 8 });
    await new Promise((r) => setTimeout(r, 25));

    const keepPausedObs = await ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      collaboration_decision: "keep_paused",
    }, { sessionOwner: ownerA });
    assert.equal(keepPausedObs.ok, true);
    assert.equal(keepPausedObs.human_control_state, "paused_for_human");
    assert.equal(keepPausedObs.window_border.phase, "paused");

    await ctrl.execCommand("unbind_window", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id), undefined);
    await ctrl.execCommand("unbind_window", { binding_id: bB.binding_id }, { sessionOwner: ownerB });
  } finally {
    ctrl.destroy();
  }
});

test("False yellow border fix: other-app/sibling/HUD/empty-desktop clicks and corroborated other-window keyboard NEVER pause bound window; real same-window input still pauses", async () => {
  const fs = require("fs");
  const { createComputerUseController } = require("../main/computerUse");

  // 1. Static source contracts on macos.mm
  const macSrc = fs.readFileSync(path.resolve(__dirname, "../native/computer-use/macos.mm"), "utf8");
  assert.ok(macSrc.includes("gInteractiveOverlayWindowIds"), "macos.mm must track interactive overlay window IDs (stop/paused bar)");
  assert.ok(macSrc.includes("SetOverlayWindowIdsApi"), "macos.mm must expose setOverlayWindowIds");
  assert.ok(macSrc.includes("onEmptyDesktop"), "HitTestPointerWindowAtPoint must distinguish empty desktop wallpaper from unknown failure");
  assert.ok(macSrc.includes("keyboardFocusStable"), "DrainRawTakeoverSignalsLocked must corroborate stable keyboard focus via atomic focus seq");
  assert.ok(macSrc.includes("fgPidAtEvent"), "PushCriticalTakeoverSignalFromTap must snapshot fgPid lock-free at event time");
  assert.ok(macSrc.includes("focusSeqAtEvent"), "PushCriticalTakeoverSignalFromTap must snapshot focusChangeSeq lock-free at event time");
  assert.ok(macSrc.includes("layer > 0 && layer <= 101"), "HitTestPointerWindowAtPoint must match visible floating layers (Menu Bar/Dock/popovers) instead of drilling through");

  const createLocalMockEnv = () => {
    let nextHandle = 50001;
    const instances = [];
    class LocalMockWin extends EventEmitter {
      constructor(opts = {}) {
        super();
        this.opts = opts;
        this.title = opts.title || "";
        this._handle = nextHandle++;
        this._visible = false;
        this._destroyed = false;
        this.showInactiveCalls = 0;
        this.showCalls = 0;
        this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
        this.sent = [];
        this.webContents = new EventEmitter();
        this.webContents.id = this._handle;
        this.webContents.isDestroyed = () => this._destroyed;
        this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
        instances.push(this);
      }
      getNativeWindowHandle() {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(BigInt(this._handle), 0);
        return b;
      }
      loadFile() {
        setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
        return Promise.resolve();
      }
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setBounds(b) { this.bounds = { ...b }; }
      getBounds() { return { ...this.bounds }; }
      showInactive() { this._visible = true; this.showInactiveCalls += 1; }
      show() { this._visible = true; this.showCalls += 1; }
      hide() { this._visible = false; }
      isVisible() { return this._visible; }
      isDestroyed() { return this._destroyed; }
      destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._visible = false;
        this.emit("closed");
      }
    }
    let enabled = true;
    const settings = {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (patch) => { if (patch && "computerUseEnabled" in patch) enabled = Boolean(patch.computerUseEnabled); },
    };
    return { BrowserWindow: LocalMockWin, instances, screen: makeFakeScreen(), settings };
  };
  const { BrowserWindow, instances, screen, settings } = createLocalMockEnv();
  const monitorGen = 1;
  let nextSigSeq = 0;
  const queuedSignals = [];
  let eventCb = null;
  let lastOverlayIds = null;
  let fgWindowNow = { pid: 9999, window_id: 99901, app_name: "FlopsDesktop" };

  const targetA = {
    pid: 7001, window_id: 7101, app_name: "TargetAppA", bundle_id: "com.example.a",
    title: "Window A", is_on_screen: true, bounds: { x: 80, y: 80, width: 500, height: 360 },
  };
  const targetB = {
    pid: 7002, window_id: 7201, app_name: "TargetAppB", bundle_id: "com.example.b",
    title: "Window B", is_on_screen: true, bounds: { x: 640, y: 80, width: 500, height: 360 },
  };
  const overlayBackend = ({ onEvent }) => {
    eventCb = onEvent;
    return {
      hasNativeHelper: () => true,
      supportsWindowDirectUi: () => true,
      startMonitor: async () => ({ ok: true }),
      stopMonitor: async () => ({ ok: true }),
      setOverlayWindowIds: (ids) => { lastOverlayIds = ids; },
      setClickThroughOverlayWindowIds: () => {},
      getStatus: () => ({
        ok: true, nativeAvailable: true, accessibilityGranted: true, screenRecordingGranted: true,
        listenerHealthy: true, faultListenerLost: false, cooldownRemainingMs: 0, controlEpoch: 1,
        foregroundWindow: fgWindowNow,
      }),
      getForegroundWindow: async () => fgWindowNow,
      listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, windows: [targetA, targetB] }),
      queryWindowsVisibility: async ({ targets }) => ({
        ok: true,
        windows: targets.map((t) => ({
          pid: t.pid, window_id: t.windowId, exists: true, visible_on_screen: true, visibility_reason: "visible",
          bounds: t.windowId === 7101 ? targetA.bounds : targetB.bounds,
          visible_edge_segments: [], glow_edge_segments: [], occluder_rects: [],
        })),
      }),
      observeWindowTree: async () => ({
        ok: true, direct_ui_capable: true,
        nodes: [{ element_ref: "btn_1", role: "AXButton", title: "Go", supported_actions: ["press"] }],
      }),
      captureWindow: async () => ({
        ok: true, base64: Buffer.from("png").toString("base64"),
        logical_width: 500, logical_height: 360, image_width: 1000, image_height: 720, scale_factor: 2,
      }),
      performScopedAxAction: async () => ({ ok: true, dispatched: true, changed: true, outcomeState: "dispatched_ok" }),
      cancelScopedDirectUi: () => ({ ok: true }),
      drainTakeoverSignals: ({ afterSeq = 0 } = {}) => ({
        ok: true, monitorGen, nextSeq: nextSigSeq, latestSeq: nextSigSeq,
        signals: queuedSignals.filter((s) => s.seq > afterSeq),
      }),
      destroy: () => {},
    };
  };

  const ctrl = createComputerUseController({
    BrowserWindow, screen, settings, platform: "darwin",
    backendOverride: overlayBackend,
    windowFrameTrackIntervalMs: 0,
    humanReleaseIdleMs: 50,
    defaultPostActionObserveAfterMs: 0,
  });

  try {
    const ownerA = { account_id: "acct_fyb", conversation_id: "conv_fyb_a" };
    const ownerB = { account_id: "acct_fyb", conversation_id: "conv_fyb_b" };
    const bA = await ctrl.execCommand("bind_window", { pid: 7001, window_id: 7101 }, { sessionOwner: ownerA });
    const bB = await ctrl.execCommand("bind_window", { pid: 7002, window_id: 7201 }, { sessionOwner: ownerB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    const fybObsA0 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, runId: "run_fyb_a", computerUseVisualId: "1".repeat(32) });
    const fybObsB0 = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB, runId: "run_fyb_b", computerUseVisualId: "2".repeat(32) });
    assert.equal(fybObsA0.ok, true);
    assert.equal(fybObsB0.ok, true);

    // Verify setOverlayWindowIds synced BOTH click-through AND interactive stop window IDs
    assert.ok(lastOverlayIds && Array.isArray(lastOverlayIds.clickThroughIds) && Array.isArray(lastOverlayIds.interactiveIds));
    assert.ok(lastOverlayIds.interactiveIds.length >= 1, "HUD interactive stop window handle must be synced to native backend");

    const emitTakeover = (sig) => {
      nextSigSeq += 1;
      queuedSignals.push({ monitorGen, seq: nextSigSeq, ...sig });
      eventCb({ event: "user_preempted", preemptKind: sig.kind, controlEpoch: nextSigSeq + 1 });
    };

    // Case 1: Click in another app (e.g. Flops chat window pid=9999)
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 9999, window_id: 99901, valid: true },
      fgWindow: { pid: 9999, window_id: 99901, valid: true },
    });
    // Case 2: Click on Flops HUD interactive overlay (own pid, overlay window_id)
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: process.pid, window_id: lastOverlayIds.interactiveIds[0], valid: true },
      fgWindow: { pid: 9999, window_id: 99901, valid: true },
    });
    // Case 3: Click on empty desktop wallpaper (onEmptyDesktop=true)
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 0, window_id: 0, valid: true, onEmptyDesktop: true },
      fgWindow: { pid: 9999, window_id: 99901, valid: true },
    });
    // Case 4: Typing in Flops chat (other app, corroborated stable focus!)
    emitTakeover({
      kind: "keyboard", eventTimeTargetProven: false, keyboardFocusStable: true,
      hitWindow: { pid: 0, window_id: 0, valid: false },
      fgWindow: { pid: 9999, window_id: 99901, valid: true },
    });
    // Case 5: Clicking AND typing in a DIFFERENT sibling window of the SAME PID (7001:7199 != 7001:7101)
    fgWindowNow = { pid: 7001, window_id: 7199, app_name: "TargetAppA" };
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 7001, window_id: 7199, valid: true },
      fgWindow: { pid: 7001, window_id: 7199, valid: true },
    });
    emitTakeover({
      kind: "keyboard", eventTimeTargetProven: false, keyboardFocusStable: true,
      hitWindow: { pid: 0, window_id: 0, valid: false },
      fgWindow: { pid: 7001, window_id: 7199, valid: true },
    });
    // Case 6: Uncertain focus-transition keyboard while idle (fgWindow resolves to Flops chat pid=9999 -> NOT bound window!)
    fgWindowNow = { pid: 9999, window_id: 99901, app_name: "FlopsDesktop" };
    emitTakeover({
      kind: "keyboard", eventTimeTargetProven: false, keyboardFocusStable: false,
      hitWindow: { pid: 0, window_id: 0, valid: false },
      fgWindow: { pid: 0, window_id: 0, valid: false },
    });

    await new Promise((r) => setTimeout(r, 30));

    // NEITHER A NOR B may have turned yellow / paused_for_human!
    const obsA1 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    const obsB1 = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB });
    assert.equal(obsA1.human_control_state, "active", "Other-window/HUD/empty-desktop/sibling input MUST NOT pause bound window A");
    assert.equal(obsB1.human_control_state, "active", "Other-window/HUD/empty-desktop/sibling input MUST NOT pause bound window B");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0, "No paused bar may be created on unrelated interaction");

    // Case 7: Real physical click ON bound window A STILL pauses ONLY A and leaves B active!
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 7001, window_id: 7101, valid: true },
      fgWindow: { pid: 7001, window_id: 7101, valid: true },
    });
    await new Promise((r) => setTimeout(r, 30));

    const obsA2 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    const obsB2 = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB });
    assert.equal(obsA2.human_control_state, "paused_for_human", `Real click on bound window A MUST pause A (got ${JSON.stringify({ obsA2: obsA2.human_control_state, nextSigSeq, queuedLen: queuedSignals.length })})`);
    assert.equal(obsB2.human_control_state, "active", "Real click on A MUST NOT pause B");
    assert.ok(instances.length > 0);
  } finally {
    ctrl.destroy();
  }
});

test("Clickable paused window border bar: non-focus-stealing, strict IPC sender, fail-closed offline, single-flight dedup, allow/keep_paused/stop_unbind closed loop", async () => {
  const fs = require("fs");
  const { createComputerUseController } = require("../main/computerUse");

  // 1. Static HTML/preload CSP & isTrusted contracts
  const barHtml = fs.readFileSync(path.resolve(__dirname, "../bridge/computer-use-paused-bar.html"), "utf8");
  const barPreload = fs.readFileSync(path.resolve(__dirname, "../bridge/computerUsePausedBarPreload.js"), "utf8");
  assert.ok(barHtml.includes("Content-Security-Policy") && barHtml.includes("default-src 'none'"), "Paused bar HTML must enforce strict CSP");
  assert.ok(barHtml.includes("允许 AI 继续协作") && barHtml.includes("保持暂停") && barHtml.includes("停止"), "Paused bar must expose all 3 explicit collaboration actions");
  assert.ok(barPreload.includes("event.isTrusted"), "Paused bar preload click handlers must enforce event.isTrusted");
  assert.ok(barPreload.includes("computer-use:window-collab:decision"), "Preload must expose only the scoped decision IPC channel");

  let nextHandle2 = 60001;
  const instances = [];
  class BarMockWin extends EventEmitter {
    constructor(opts = {}) {
      super();
      this.opts = opts;
      this.title = opts.title || "";
      this._handle = nextHandle2++;
      this._visible = false;
      this._destroyed = false;
      this.showInactiveCalls = 0;
      this.showCalls = 0;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.id = this._handle;
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      instances.push(this);
    }
    getNativeWindowHandle() {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt(this._handle), 0);
      return b;
    }
    loadFile() {
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; this.showInactiveCalls += 1; }
    show() { this._visible = true; this.showCalls += 1; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._visible = false;
      this.emit("closed");
    }
  }
  const BrowserWindow = BarMockWin;
  const screen = makeFakeScreen();
  let barEnabled = true;
  const settings = {
    readWindowCloseSetting: () => ({ computerUseEnabled: barEnabled }),
    writeWindowCloseSetting: (patch) => { if (patch && "computerUseEnabled" in patch) barEnabled = Boolean(patch.computerUseEnabled); },
  };
  const monitorGen = 1;
  let nextSigSeq = 0;
  const queuedSignals = [];
  let eventCb = null;

  const serverCalls = [];
  let serverResponder = async () => ({ ok: true, resumed: true, state: "resumed", matched_pending_ask: true });

  const targetA = {
    pid: 8001, window_id: 8101, app_name: "EditorA", bundle_id: "com.example.edA",
    title: "DocA", is_on_screen: true, bounds: { x: 100, y: 120, width: 620, height: 420 },
  };
  const targetB = {
    pid: 8002, window_id: 8201, app_name: "EditorB", bundle_id: "com.example.edB",
    title: "DocB", is_on_screen: true, bounds: { x: 760, y: 120, width: 620, height: 420 },
  };
  const mockBackend = ({ onEvent }) => {
    eventCb = onEvent;
    return {
      hasNativeHelper: () => true,
      supportsWindowDirectUi: () => true,
      startMonitor: async () => ({ ok: true }),
      stopMonitor: async () => ({ ok: true }),
      setOverlayWindowIds: () => {},
      setClickThroughOverlayWindowIds: () => {},
      getStatus: () => ({
        ok: true, nativeAvailable: true, accessibilityGranted: true, screenRecordingGranted: true,
        listenerHealthy: true, faultListenerLost: false, cooldownRemainingMs: 0, controlEpoch: 1,
      }),
      getForegroundWindow: async () => ({ pid: 9999, window_id: 99999 }),
      listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, windows: [targetA, targetB] }),
      queryWindowsVisibility: async ({ targets }) => ({
        ok: true,
        windows: targets.map((t) => ({
          pid: t.pid, window_id: t.windowId, exists: true, visible_on_screen: true, visibility_reason: "visible",
          bounds: t.windowId === 8101 ? targetA.bounds : targetB.bounds,
          visible_edge_segments: [], glow_edge_segments: [], occluder_rects: [],
        })),
      }),
      observeWindowTree: async () => ({
        ok: true, direct_ui_capable: true,
        nodes: [{ element_ref: "btn_ok", role: "AXButton", title: "OK", supported_actions: ["press"] }],
      }),
      captureWindow: async () => ({
        ok: true, base64: Buffer.from("png").toString("base64"),
        logical_width: 620, logical_height: 420, image_width: 1240, image_height: 840, scale_factor: 2,
      }),
      performScopedAxAction: async () => ({ ok: true, dispatched: true, changed: true, outcomeState: "dispatched_ok" }),
      cancelScopedDirectUi: () => ({ ok: true }),
      drainTakeoverSignals: ({ afterSeq = 0 } = {}) => ({
        ok: true, monitorGen, nextSeq: nextSigSeq, latestSeq: nextSigSeq,
        signals: queuedSignals.filter((s) => s.seq > afterSeq),
      }),
      destroy: () => {},
    };
  };

  const ipcHandlers = new Map();
  const fakeIpcMain = { handle: (ch, fn) => ipcHandlers.set(ch, fn) };

  const ctrl = createComputerUseController({
    BrowserWindow, screen, settings, platform: "darwin",
    backendOverride: mockBackend,
    windowFrameTrackIntervalMs: 0,
    humanReleaseIdleMs: 30,
    defaultPostActionObserveAfterMs: 0,
    onWindowCollaborationDecision: async (req) => {
      serverCalls.push(req);
      return serverResponder(req);
    },
  });
  ctrl.registerIpcHandlers(fakeIpcMain, { trustedAppPage: () => true });

  try {
    const ownerA = { account_id: "acct_bar", conversation_id: "conv_bar_a" };
    const ownerB = { account_id: "acct_bar", conversation_id: "conv_bar_b" };
    const bA = await ctrl.execCommand("bind_window", { pid: 8001, window_id: 8101 }, { sessionOwner: ownerA });
    const bB = await ctrl.execCommand("bind_window", { pid: 8002, window_id: 8201 }, { sessionOwner: ownerB });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    const barObsA0 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, runId: "run_bar_a", computerUseVisualId: "3".repeat(32) });
    const barObsB0 = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB, runId: "run_bar_b", computerUseVisualId: "4".repeat(32) });
    assert.equal(barObsA0.ok, true);
    assert.equal(barObsB0.ok, true);

    // Pause ONLY window A via real physical click on A
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen, seq: nextSigSeq, kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 8001, window_id: 8101, valid: true },
      fgWindow: { pid: 8001, window_id: 8101, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 2 });
    await new Promise((r) => setTimeout(r, 25));

    // Paused bar created ONLY for A, non-focusable, acceptFirstMouse, showInactive, skipTransformProcessType!
    const barsSnap = ctrl.getPausedBarSnapshotInternal();
    assert.equal(barsSnap.length, 1);
    assert.equal(barsSnap[0].binding_id, bA.binding_id);
    const barWin = instances.find((w) => String(w.opts?.title || "").includes("窗口暂停控制"));
    assert.ok(barWin, "Paused bar BrowserWindow must exist");
    assert.equal(barWin.opts.focusable, false, "Paused bar MUST NOT steal focus");
    assert.equal(barWin.opts.acceptFirstMouse, true, "Paused bar must accept first click without activating app");
    assert.ok(barWin.showInactiveCalls >= 1 && barWin.showCalls === 0, "Paused bar must showInactive (never show)");

    // IPC sender enforcement: spoofed sender or wrong bindingId is strictly forbidden!
    const decisionIpc = ipcHandlers.get("computer-use:window-collab:decision");
    assert.equal(typeof decisionIpc, "function");
    const spoofed = await decisionIpc({ sender: { id: 999999 } }, { bindingId: bA.binding_id, decision: "allow_for_binding" });
    assert.equal(spoofed.ok, false);
    assert.equal(spoofed.errorCode, "forbidden");
    assert.equal(serverCalls.length, 0);

    // Offline / server error on allow_for_binding -> MUST fail closed (binding stays paused_for_human, bar stays open!)
    serverResponder = async () => ({ ok: false, error_code: "network_offline", error: "连接断开" });
    const offlineRes = await decisionIpc({ sender: barWin.webContents }, { bindingId: bA.binding_id, decision: "allow_for_binding" });
    assert.equal(offlineRes.ok, false);
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1, "Paused bar must stay open on offline error");
    const obsAfterOffline = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(obsAfterOffline.human_control_state, "paused_for_human", "Offline failure MUST NOT unlock pause");

    // keep_paused keeps binding paused & syncs server
    serverResponder = async () => ({ ok: true, state: "resumed", matched_pending_ask: true, resumed: true });
    const keepRes = await decisionIpc({ sender: barWin.webContents }, { bindingId: bA.binding_id, decision: "keep_paused" });
    assert.equal(keepRes.ok, true);
    assert.equal(keepRes.paused, true);
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1);

    // Single-flight dedup + online success on allow_for_binding!
    let releaseServer;
    serverResponder = () => new Promise((resolve) => {
      releaseServer = () => resolve({ ok: true, state: "resumed", matched_pending_ask: true, resumed: true, already_resolved: false });
    });
    const callsBefore = serverCalls.length;
    const p1 = decisionIpc({ sender: barWin.webContents }, { bindingId: bA.binding_id, decision: "allow_for_binding" });
    const p2 = decisionIpc({ sender: barWin.webContents }, { bindingId: bA.binding_id, decision: "allow_for_binding" });
    const dupRes = await p2;
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.errorCode, "decision_in_flight");
    releaseServer();
    const allowRes = await p1;
    assert.equal(allowRes.ok, true);
    assert.equal(allowRes.human_control_state, "collaborating");
    assert.equal(allowRes.collaboration_active, true);
    assert.equal(allowRes.resumed, true);
    assert.equal(serverCalls.length - callsBefore, 1, "Single-flight lock must issue only ONE server call");
    // Contract verification: controller emits canonical snake_case keys matching python_core /core/chat/computer_use/collaboration_decision!
    const lastAllowReq = serverCalls[serverCalls.length - 1];
    assert.equal(lastAllowReq.conversation_id, "conv_bar_a");
    assert.equal(lastAllowReq.account_id, "acct_bar");
    assert.equal(lastAllowReq.binding_id, bA.binding_id);
    assert.equal(lastAllowReq.decision, "allow_for_binding");
    assert.equal(lastAllowReq.source, "window_overlay");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0, "Paused bar must close after entering collaborating");

    // Resume safety: stale pre-pause frame generation MUST be rejected after overlay resume, forcing fresh window_observe!
    const staleAfterResume = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsAfterOffline.session_frame_generation,
      element_ref: "btn_ok",
      action: "press",
    }, { sessionOwner: ownerA });
    assert.equal(staleAfterResume.ok, false);
    assert.equal(staleAfterResume.errorCode, "stale_frame_generation");
    assert.equal(staleAfterResume.dispatched, false);

    // Pause B and click Stop while server is OFFLINE -> MUST immediately unbind B locally without affecting A!
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen, seq: nextSigSeq, kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 8002, window_id: 8201, valid: true },
      fgWindow: { pid: 8002, window_id: 8201, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 3 });
    await new Promise((r) => setTimeout(r, 25));
    const barWinB = instances.filter((w) => String(w.opts?.title || "").includes("窗口暂停控制")).pop();
    serverResponder = async () => { throw new Error("server_unreachable"); };
    const stopRes = await decisionIpc({ sender: barWinB.webContents }, { bindingId: bB.binding_id, decision: "stop_unbind" });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.unbound, true);
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);
    // A must remain bound and collaborating!
    const obsAStill = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    assert.equal(obsAStill.ok, true);
    assert.equal(obsAStill.human_control_state, "collaborating");
  } finally {
    ctrl.destroy();
  }
});

test("Post-interaction passive glance auto-observe: default 500ms, custom delay, 0 disabled, skipped on reject, interruptible wait, and separate failure reporting without replay", async () => {
  const { createComputerUseController } = require("../main/computerUse");
  const { normalizeWindowActionArgs } = require("../main/computerUseProtocol");

  // 1. Protocol validation for observe_after_ms
  const defParsed = normalizeWindowActionArgs({
    binding_id: "b1", expected_session_frame_generation: "g1", action: "click", x: 10, y: 20,
  });
  assert.equal(defParsed.ok, true);
  assert.equal(defParsed.observe_after_ms, 500);
  assert.equal(defParsed.observe_after_ms_explicit, false);
  assert.equal(defParsed.observe_include_screenshot, true);
  assert.equal(defParsed.observe_include_ui_tree, true);

  const customParsed = normalizeWindowActionArgs({
    binding_id: "b1", expected_session_frame_generation: "g1", action: "click", x: 10, y: 20, observe_after_ms: 1000,
  });
  assert.equal(customParsed.ok, true);
  assert.equal(customParsed.observe_after_ms, 1000);
  assert.equal(customParsed.observe_after_ms_explicit, true);

  const zeroParsed = normalizeWindowActionArgs({
    binding_id: "b1", expected_session_frame_generation: "g1", action: "click", x: 10, y: 20, observe_after_ms: 0,
  });
  assert.equal(zeroParsed.ok, true);
  assert.equal(zeroParsed.observe_after_ms, 0);

  assert.equal(normalizeWindowActionArgs({
    binding_id: "b1", expected_session_frame_generation: "g1", action: "click", x: 10, y: 20, observe_after_ms: -1,
  }).ok, false);
  assert.equal(normalizeWindowActionArgs({
    binding_id: "b1", expected_session_frame_generation: "g1", action: "click", x: 10, y: 20, observe_after_ms: 5001,
  }).ok, false);

  const BrowserWindow = MockHudWindow;
  const screen = makeFakeScreen();
  let obsEnabled = true;
  const settings = {
    readWindowCloseSetting: () => ({ computerUseEnabled: obsEnabled }),
    writeWindowCloseSetting: (patch) => { if (patch && "computerUseEnabled" in patch) obsEnabled = Boolean(patch.computerUseEnabled); },
  };
  const makeValidZeroMovePointerObs = () => ({
    valid: true,
    startX: 400, startY: 300, endX: 400, endY: 300,
    maxDistancePx: 0, netDistancePx: 0, movedDuringAction: false, invalidReasons: [],
  });
  let captureCount = 0;
  let treeCount = 0;
  let coordActionCount = 0;
  let failNextCapture = false;
  let eventCb = null;
  let nextSigSeq = 0;
  const queuedSignals = [];

  const targetA = {
    pid: 9001, window_id: 9101, app_name: "CanvasApp", bundle_id: "com.example.canvas",
    title: "Board", is_on_screen: true, bounds: { x: 40, y: 40, width: 600, height: 400 },
  };
  const mockBackend = ({ onEvent }) => {
    eventCb = onEvent;
    return {
      hasNativeHelper: () => true,
      supportsWindowDirectUi: () => true,
      startMonitor: async () => ({ ok: true }),
      stopMonitor: async () => ({ ok: true }),
      setOverlayWindowIds: () => {},
      setClickThroughOverlayWindowIds: () => {},
      getStatus: () => ({
        ok: true, nativeAvailable: true, accessibilityGranted: true, screenRecordingGranted: true,
        listenerHealthy: true, faultListenerLost: false, cooldownRemainingMs: 0, controlEpoch: 1,
      }),
      getForegroundWindow: async () => ({ pid: 9999, window_id: 99999 }),
      listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, windows: [targetA] }),
      queryWindowsVisibility: async () => ({
        ok: true,
        windows: [{
          pid: 9001, window_id: 9101, exists: true, visible_on_screen: true, visibility_reason: "visible",
          bounds: targetA.bounds, visible_edge_segments: [], glow_edge_segments: [], occluder_rects: [],
        }],
      }),
      observeWindowTree: async () => {
        treeCount += 1;
        return {
          ok: true, direct_ui_capable: true,
          nodes: [{ element_ref: `el_${treeCount}`, role: "AXButton", title: "Submit", supported_actions: ["press"] }],
        };
      },
      captureWindow: async () => {
        captureCount += 1;
        if (failNextCapture) {
          failNextCapture = false;
          return { ok: false, errorCode: "capture_failed", error: "simulated capture failure" };
        }
        return {
          ok: true, base64: Buffer.from(`png_${captureCount}`).toString("base64"),
          logical_width: 600, logical_height: 400, image_width: 1200, image_height: 800, scale_factor: 2,
          coordinate_space: "window_logical",
        };
      },
      performScopedAxAction: async () => ({
        ok: true, dispatched: true, changed: true, outcomeState: "dispatched_ok",
        pointerObservation: makeValidZeroMovePointerObs(),
      }),
      performScopedWindowCoordAction: async () => {
        coordActionCount += 1;
        return {
          ok: true, dispatched: true, outcomeState: "dispatched_coord",
          pointerObservation: makeValidZeroMovePointerObs(),
        };
      },
      cancelScopedDirectUi: () => ({ ok: true }),
      drainTakeoverSignals: ({ afterSeq = 0 } = {}) => ({
        ok: true, monitorGen: 1, nextSeq: nextSigSeq, latestSeq: nextSigSeq,
        signals: queuedSignals.filter((s) => s.seq > afterSeq),
      }),
      destroy: () => {},
    };
  };

  // Real default 500ms delay!
  const ctrl = createComputerUseController({
    BrowserWindow, screen, settings, platform: "darwin",
    backendOverride: mockBackend,
    windowFrameTrackIntervalMs: 0,
  });

  try {
    const owner = { account_id: "acct_obs", conversation_id: "conv_obs" };
    const b = await ctrl.execCommand("bind_window", { pid: 9001, window_id: 9101 }, { sessionOwner: owner });
    assert.equal(b.ok, true);
    const obs0 = await ctrl.execCommand("window_observe", { binding_id: b.binding_id }, { sessionOwner: owner });
    assert.equal(obs0.ok, true);

    // 2. Default observe_after_ms=500 -> waits ~500ms and returns screenshot + fresh frame generation!
    const capBeforeDefault = captureCount;
    const t0 = Date.now();
    const actDefault = await ctrl.execCommand("window_action", {
      binding_id: b.binding_id,
      expected_session_frame_generation: obs0.session_frame_generation,
      action: "click", x: 100, y: 100,
    }, { sessionOwner: owner });
    const elapsedDefault = Date.now() - t0;
    assert.equal(actDefault.ok, true, `actDefault failed: ${JSON.stringify(actDefault)}`);
    assert.equal(actDefault.dispatched, true);
    assert.ok(elapsedDefault >= 450, `Default observe_after_ms=500 should wait ~500ms (got ${elapsedDefault}ms)`);
    assert.equal(captureCount, capBeforeDefault + 1, "Auto-observe must capture once after delay");
    assert.equal(actDefault.post_observe.ok, true);
    assert.equal(actDefault.post_observe.status, "observed");
    assert.equal(actDefault.post_observe.delay_ms, 500);
    assert.equal(actDefault.post_observe.passive_glance, true);
    assert.equal(actDefault.post_observe.business_success_asserted, false);
    assert.equal(actDefault.screenshot.ok, true);
    assert.notEqual(actDefault.session_frame_generation, obs0.session_frame_generation, "Auto-observe must advance session_frame_generation");

    // 3. observe_after_ms=0 disables auto-observe completely
    const capBeforeZero = captureCount;
    const actZero = await ctrl.execCommand("window_action", {
      binding_id: b.binding_id,
      expected_session_frame_generation: actDefault.session_frame_generation,
      action: "click", x: 120, y: 120,
      observe_after_ms: 0,
    }, { sessionOwner: owner });
    assert.equal(actZero.ok, true);
    assert.equal(captureCount, capBeforeZero, "observe_after_ms=0 must NOT run post-action capture");
    assert.equal(actZero.post_observe.status, "disabled");
    assert.equal(actZero.screenshot, undefined);

    // 4. Rejected action (stale frame generation) skips auto-observe completely
    const capBeforeRej = captureCount;
    const rejRes = await ctrl.execCommand("window_action", {
      binding_id: b.binding_id,
      expected_session_frame_generation: "stale-gen",
      action: "click", x: 120, y: 120,
      observe_after_ms: 1000,
    }, { sessionOwner: owner });
    assert.equal(rejRes.ok, false);
    assert.equal(captureCount, capBeforeRej);

    // 5. Post-observe capture failure after dispatch: action stays ok=true, dispatched=true, retry_safe=false, NO replay!
    failNextCapture = true;
    const actCountBeforeFail = coordActionCount;
    const obsFailRes = await ctrl.execCommand("window_action", {
      binding_id: b.binding_id,
      expected_session_frame_generation: actZero.session_frame_generation,
      action: "click", x: 130, y: 130,
      observe_after_ms: 20,
      observe_include_ui_tree: false,
    }, { sessionOwner: owner });
    assert.equal(obsFailRes.ok, true, "Already-dispatched action MUST remain ok=true when post-observe fails");
    assert.equal(obsFailRes.dispatched, true);
    assert.equal(obsFailRes.retry_safe, false, "Already-dispatched action MUST set retry_safe=false");
    assert.equal(coordActionCount, actCountBeforeFail + 1, "Must NEVER replay action on observe failure");
    assert.equal(obsFailRes.post_observe.ok, false);
    assert.equal(obsFailRes.post_observe.status, "failed");
    assert.equal(obsFailRes.post_observe.action_already_dispatched, true);

    // 6. Interruptible wait: cancelling mid-wait aborts immediately (does NOT sleep full 4000ms) and reports separately!
    const tCancel = Date.now();
    const cancelActP = ctrl.execCommand("window_action", {
      binding_id: b.binding_id,
      expected_session_frame_generation: obsFailRes.session_frame_generation,
      action: "click", x: 140, y: 140,
      observe_after_ms: 4000,
    }, { sessionOwner: owner, taskId: "task_cancel_post_wait" });
    setTimeout(() => {
      void ctrl.cancelScopedDirectUiSession({ sessionOwner: owner, taskId: "task_cancel_post_wait", reason: "cancelled" });
    }, 40);
    const cancelActRes = await cancelActP;
    const elapsedCancel = Date.now() - tCancel;
    assert.ok(elapsedCancel < 1000, `Cancel must interrupt 4000ms post-observe wait immediately (got ${elapsedCancel}ms)`);
    assert.equal(cancelActRes.ok, true);
    assert.equal(cancelActRes.dispatched, true);
    assert.equal(cancelActRes.retry_safe, false);
    assert.equal(cancelActRes.post_observe.ok, false);
    assert.equal(cancelActRes.post_observe.status, "interrupted");
    assert.equal(cancelActRes.post_observe.action_already_dispatched, true);

    // 7. Human takeover during post-observe delay aborts wait immediately, preserves action dispatch truth, and pauses window!
    const tHuman = Date.now();
    const humanActP = ctrl.execCommand("window_action", {
      binding_id: b.binding_id,
      expected_session_frame_generation: cancelActRes.session_frame_generation,
      action: "click", x: 150, y: 150,
      observe_after_ms: 4000,
    }, { sessionOwner: owner });
    setTimeout(() => {
      nextSigSeq += 1;
      queuedSignals.push({
        monitorGen: 1, seq: nextSigSeq, kind: "mouse_button", eventTimeTargetProven: true,
        hitWindow: { pid: 9001, window_id: 9101, valid: true },
        fgWindow: { pid: 9001, window_id: 9101, valid: true },
      });
      eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: 9 });
    }, 40);
    const humanActRes = await humanActP;
    const elapsedHuman = Date.now() - tHuman;
    assert.ok(elapsedHuman < 1000, `Human takeover must interrupt post-observe wait immediately (got ${elapsedHuman}ms)`);
    assert.equal(humanActRes.ok, true);
    assert.equal(humanActRes.dispatched, true);
    assert.equal(humanActRes.retry_safe, false);
    assert.equal(humanActRes.post_observe.ok, false);
    assert.equal(humanActRes.post_observe.status, "interrupted");
    assert.equal(humanActRes.post_observe.error_code, "human_window_priority");
  } finally {
    ctrl.destroy();
  }
});

test("First-principles non-blocking /health & action prechecks: zero sync TCC on main thread, zero stale cache on revocation/lock, and stationary overlay IPC dedup", async () => {
  const { createMacosComputerUseBackend } = require("../main/computerUseMacos");
  const { createSessionPointerOverlayManager } = require("../main/computerUsePointers");

  // 1. Native macos.mm source contract: ABI v3, static identity, mutex-serialized IsSecureEventInputEnabled, and async worker status probe
  const macosSrc = fs.readFileSync(path.join(__dirname, "..", "native", "computer-use", "macos.mm"), "utf8");
  assert.match(macosSrc, /constexpr int32_t kNativeAbiVersion = 3;/);
  assert.match(macosSrc, /QueryProcessIdentity\(\)/);
  assert.match(macosSrc, /QuerySecureEventInputEnabled\(\)/);
  const macosNoLineComments = macosSrc.replace(/\/\/[^\n]*/g, "");
  assert.equal((macosNoLineComments.match(/IsSecureEventInputEnabled\s*\(/g) || []).length, 1, "All calls must go through mutex-serialized QuerySecureEventInputEnabled()");
  assert.match(macosSrc, /GetProcessIdentityApi/);
  assert.match(macosSrc, /GetStatusAsyncApi/);
  assert.match(macosSrc, /"getProcessIdentity",\s*nullptr,\s*GetProcessIdentityApi/);
  assert.match(macosSrc, /"getStatusAsync",\s*nullptr,\s*GetStatusAsyncApi/);
  assert.match(macosSrc, /"computer_use_get_status_async"/);

  // 1b. Old ABI v2 binary (lacking getStatusAsync/getProcessIdentity or abiVersion: 2) MUST fail closed — ZERO silent sync fallback!
  let legacySyncCalls = 0;
  const oldV2Backend = createMacosComputerUseBackend({
    loadAddon: () => ({
      abiVersion: 2,
      setEventCallback: () => ({ ok: true }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      getStatus: () => {
        legacySyncCalls += 1;
        return { ok: true, abiVersion: 2, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true };
      },
      listWindows: async () => ({ ok: true, windows: [] }),
      captureWindow: async () => ({ ok: true }),
      inspectWindowAxTree: async () => ({ ok: true }),
      performScopedAxAction: async () => ({ ok: true }),
      cancelScopedDirectUi: () => ({ ok: true }),
      drainTakeoverSignals: () => ({ ok: true, signals: [] }),
      readMonotonicUptimeRawNs: () => ({ ok: true, nsString: "1" }),
    }),
  });
  assert.equal(oldV2Backend.supportsWindowDirectUi(), false, "ABI v2 binary must not advertise window direct UI");
  assert.equal(oldV2Backend.supportsConcurrentDirectUi(), false, "ABI v2 binary must not advertise concurrent direct UI");
  const oldV2Start = await oldV2Backend.startMonitor({ explicitReset: true });
  assert.equal(oldV2Start.ok, false);
  assert.equal(oldV2Start.errorCode, "native_abi_mismatch");
  const oldV2AsyncSt = await oldV2Backend.getStatusAsync({ includeForegroundWindow: false, includeCursor: false });
  assert.equal(oldV2AsyncSt.abiMismatch, true);
  assert.equal(oldV2AsyncSt.faultListenerLost, true);
  assert.equal(oldV2AsyncSt.listenerHealthy, false);
  assert.equal(legacySyncCalls, 0, "ABI v2 binary must fail closed without silently falling back to sync getStatus()");
  oldV2Backend.destroy();

  // 2. macOS adapter + controller /health & async action prechecks
  let syncGetStatusCalls = 0;
  let asyncGetStatusCalls = [];
  let mediaAccessCalls = 0;
  let axGranted = true;
  let scrGranted = true;
  let sessionLocked = false;
  let secureInputActive = false;
  let forceAsyncOkFalse = false;
  let asyncGate = null;
  let asyncCallSeq = 0;
  const pendingAsyncBySeq = new Map();

  const mockAddon = {
    abiVersion: 3,
    setEventCallback: () => ({ ok: true }),
    getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 4242, responsiblePid: 4242 }),
    startMonitor: async () => ({ ok: true, listenerHealthy: true, faultListenerLost: false }),
    stopMonitor: () => ({ ok: true }),
    getStatus: (opts) => {
      syncGetStatusCalls += 1;
      return {
        ok: true,
        abiVersion: 3,
        pid: 4242,
        processPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        responsiblePid: 4242,
        responsiblePath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        accessibilityGranted: axGranted,
        screenRecordingGranted: scrGranted,
        listenAccessGranted: axGranted,
        secureInputActive,
        sessionLocked,
        monitorRunning: true,
        listenerHealthy: true,
        faultListenerLost: false,
        controlEpoch: 1,
        foregroundWindow: opts?.includeForegroundWindow === false ? null : { valid: true, pid: 4242, windowId: 10 },
      };
    },
    getStatusAsync: async (opts) => {
      const mySeq = ++asyncCallSeq;
      asyncGetStatusCalls.push({ ...(opts || {}), seq: mySeq });
      if (typeof asyncGate === "function") {
        await asyncGate(mySeq, opts);
      } else if (asyncGate) {
        await asyncGate;
      }
      if (forceAsyncOkFalse) {
        return { ok: false, errorCode: "native_async_schedule_failed", error: "Simulated TSFN schedule failure" };
      }
      return {
        ok: true,
        abiVersion: 3,
        pid: 4242,
        processPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        responsiblePid: 4242,
        responsiblePath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        accessibilityGranted: axGranted,
        screenRecordingGranted: scrGranted,
        listenAccessGranted: axGranted,
        secureInputActive,
        sessionLocked,
        monitorRunning: true,
        listenerHealthy: true,
        faultListenerLost: false,
        controlEpoch: 1,
        foregroundWindow: opts?.includeForegroundWindow ? { valid: true, pid: 4242, windowId: 10 } : null,
      };
    },
    listWindows: async () => ({ ok: true, windows: [] }),
    captureWindow: async () => ({ ok: true, base64: "AAAA", logical_width: 400, logical_height: 300 }),
    inspectWindowAxTree: async () => ({ ok: true, elements: [] }),
    performScopedAxAction: async () => ({ ok: true }),
    performScopedWindowCoordAction: async () => ({ ok: true }),
    performScopedWindowKeyboardAction: async () => ({ ok: true }),
    setScopedCheckboxState: async () => ({ ok: true }),
    cancelScopedDirectUi: () => ({ ok: true }),
    drainTakeoverSignals: () => ({ ok: true, signals: [], latestSeq: 0, monitorGen: 1, cursor: { x: 1, y: 1 } }),
    readMonotonicUptimeRawNs: () => ({ ok: true, nsString: "1000000" }),
  };

  const backend = createMacosComputerUseBackend({
    loadAddon: () => mockAddon,
    desktopCapturer: {
      getSources: async () => [{
        display_id: "1",
        thumbnail: { isEmpty: () => false, getSize: () => ({ width: 100, height: 100 }), toPNG: () => Buffer.from("png") },
      }],
    },
    systemPreferences: {
      isTrustedAccessibilityClient: () => axGranted,
      getMediaAccessStatus: () => {
        mediaAccessCalls += 1;
        return scrGranted ? "granted" : "denied";
      },
    },
  });

  // Static ABI checks MUST NOT invoke getStatus / getStatusAsync / getMediaAccessStatus!
  assert.equal(backend.supportsWindowDirectUi(), true);
  assert.equal(backend.supportsConcurrentDirectUi(), true);
  assert.equal(syncGetStatusCalls, 0);
  assert.equal(asyncGetStatusCalls.length, 0);
  assert.equal(mediaAccessCalls, 0);

  let enabled = false;
  const stateBroadcasts = [];
  const ctrl = createComputerUseController({
    platform: "darwin",
    windowDirectUiEnabled: true,
    requireExplicitSharedHardwareMode: true,
    backendOverride: backend,
    getMainWindow: () => ({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (ch, payload) => { if (ch === "computer-use:state-changed") stateBroadcasts.push(payload); } },
    }),
    screen: {
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: 2 }],
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: 2 }),
      on: () => {},
      removeListener: () => {},
    },
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (patch) => { enabled = Boolean(patch.computerUseEnabled); },
    },
  });

  try {
    const bridge = await ctrl.startBridgeServer();

    // 2a. Disabled /health: ZERO sync getStatus, ZERO async getStatusAsync, ZERO mediaAccess calls!
    const { body: hDisabled } = await httpJson(`${bridge.url}/health`);
    assert.equal(hDisabled.ok, true);
    assert.equal(hDisabled.enabled, false);
    assert.equal(hDisabled.window_direct_ui_supported, true);
    assert.equal(syncGetStatusCalls, 0);
    assert.equal(asyncGetStatusCalls.length, 0);
    assert.equal(mediaAccessCalls, 0);

    // 2b. Enabled /health: ZERO sync getStatus, ZERO mediaAccess, EXACTLY 1 async off-main-thread probe (no foreground AX)
    enabled = true;
    const { body: hEnabled } = await httpJson(`${bridge.url}/health`);
    assert.equal(hEnabled.ok, true);
    assert.equal(hEnabled.enabled, true);
    assert.equal(hEnabled.ready, true);
    assert.equal(hEnabled.control_state, "armed_idle");
    assert.equal(hEnabled.listener_healthy, true);
    assert.equal(hEnabled.window_direct_ui_supported, true);
    assert.equal(syncGetStatusCalls, 0, "Enabled /health must NEVER call sync addon.getStatus on main thread");
    assert.equal(mediaAccessCalls, 0, "Must not duplicate CGPreflightScreenCaptureAccess via systemPreferences.getMediaAccessStatus");
    assert.equal(asyncGetStatusCalls.length, 1);
    assert.equal(asyncGetStatusCalls[0].includeForegroundWindow, false);
    assert.equal(asyncGetStatusCalls[0].includeCursor, false);

    // 2c. Background /health coalesces single-flight, while actions (coalesce: false) ALWAYS run a fresh probe!
    let releaseHealthGate;
    asyncGate = (seq) => (seq === 2 ? new Promise((r) => { releaseHealthGate = r; }) : Promise.resolve());
    const p1 = httpJson(`${bridge.url}/health`);
    const p2 = httpJson(`${bridge.url}/health`);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(asyncGetStatusCalls.length, 2, "Concurrent /health probes coalesce single-flight");
    // While /health (seq 2) is in-flight, flip sessionLocked=true and call captureDisplay -> MUST NOT reuse stale /health!
    sessionLocked = true;
    const freshCapDuringHealth = await backend.captureDisplay({ display_id: "1", logical_width: 100, logical_height: 100, is_primary: true });
    assert.equal(freshCapDuringHealth.ok, false);
    assert.equal(freshCapDuringHealth.errorCode, "session_locked", "Action precheck must NOT coalesce onto in-flight /health");
    assert.equal(asyncGetStatusCalls.length, 3, "captureDisplay launched a fresh non-coalesced probe");
    sessionLocked = false;
    releaseHealthGate();
    asyncGate = null;
    await Promise.all([p1, p2]);

    // 2d. Live revocation, lock screen, secureInputActive, and resolved { ok: false } ALL fail closed immediately!
    axGranted = false;
    const { body: hRevoked } = await httpJson(`${bridge.url}/health`);
    assert.equal(hRevoked.ready, false);
    const axBlocked = await backend.inspectWindowAxTree({ pid: 9001, windowNumber: 9101 });
    assert.equal(axBlocked.ok, false);
    assert.equal(axBlocked.errorCode, "accessibility_denied");

    axGranted = true;
    sessionLocked = true;
    const { body: hLocked } = await httpJson(`${bridge.url}/health`);
    assert.equal(hLocked.ready, false);
    const listBlocked = await backend.listWindows({});
    assert.equal(listBlocked.ok, false);
    assert.equal(listBlocked.errorCode, "session_locked");

    sessionLocked = false;
    secureInputActive = true;
    const { body: hSec } = await httpJson(`${bridge.url}/health`);
    assert.equal(hSec.ready, false, "secureInputActive=true must make /health ready=false");
    const scopedBase = { operationId: "op_sec", targetKey: "pid:9001|wid_num:9101", pid: 9001, windowNumber: 9101, baselineSignalSeq: 0, baselineMonitorGen: 1 };
    assert.equal((await backend.inspectWindowAxTree({ pid: 9001, windowNumber: 9101 })).errorCode, "secure_input_active");
    assert.equal((await backend.performScopedAxAction({ ...scopedBase, operationId: "op_sec_ax", action: "press" })).errorCode, "secure_input_active");
    assert.equal((await backend.performScopedWindowCoordAction({ ...scopedBase, operationId: "op_sec_coord", action: "click", x: 10, y: 10 })).errorCode, "secure_input_active");
    assert.equal((await backend.performScopedWindowKeyboardAction({ ...scopedBase, operationId: "op_sec_kbd", action: "type", text: "hi" })).errorCode, "secure_input_active");
    assert.equal((await backend.setScopedCheckboxState({ ...scopedBase, operationId: "op_sec_cb", window_title: "W", element_identifier: "cb", expectedChecked: false, targetChecked: true })).errorCode, "secure_input_active");
    secureInputActive = false;

    scrGranted = false;
    const capBlocked = await backend.captureWindow({ pid: 9001, windowNumber: 9101 });
    assert.equal(capBlocked.ok, false);
    assert.equal(capBlocked.errorCode, "screen_recording_denied");
    scrGranted = true;

    // 2e. getStatusAsync resolving { ok: false } MUST set faultListenerLost=true, listenerHealthy=false, nativeError non-null!
    forceAsyncOkFalse = true;
    const okFalseSt = await backend.getStatusAsync({ includeForegroundWindow: false, includeCursor: false });
    assert.equal(okFalseSt.faultListenerLost, true);
    assert.equal(okFalseSt.listenerHealthy, false);
    assert.equal(okFalseSt.accessibility.granted, false);
    assert.equal(okFalseSt.screenRecording.granted, false);
    assert.match(String(okFalseSt.nativeError || ""), /Simulated TSFN schedule failure/);
    const { body: hOkFalse } = await httpJson(`${bridge.url}/health`);
    assert.equal(hOkFalse.ready, false);
    assert.equal(hOkFalse.listener_healthy, false);
    assert.equal(hOkFalse.control_state, "fault_listener_lost");
    forceAsyncOkFalse = false;

    // 2f. Post-await cancellation race guard on performScopedAxAction / Coord / Keyboard / setScopedCheckboxState
    let releaseCancelGate;
    asyncGate = () => new Promise((r) => { releaseCancelGate = r; });
    const pCancelCoord = backend.performScopedWindowCoordAction({
      ...scopedBase,
      operationId: "op_cancel_await",
      action: "click",
      x: 10,
      y: 10,
    });
    await new Promise((r) => setTimeout(r, 10));
    backend.cancelScopedDirectUi("op_cancel_await", "user_cancel_mid_precheck");
    releaseCancelGate();
    asyncGate = null;
    const cancelCoordRes = await pCancelCoord;
    assert.equal(cancelCoordRes.ok, false);
    assert.equal(cancelCoordRes.errorCode, "cancelled");
    assert.equal(cancelCoordRes.dispatched, false);

    // 2g. Async IPC handlers (get-state / set-enabled / emergency-stop) + broadcastState out-of-order suppression -> ZERO sync getStatus!
    const ipcHandlers = new Map();
    ctrl.registerIpcHandlers({ handle: (ch, fn) => ipcHandlers.set(ch, fn) }, { trustedAppPage: () => true });
    const stIpc = await ipcHandlers.get("computer-use:get-state")({});
    assert.equal(stIpc.ok, true);
    assert.equal(stIpc.enabled, true);

    // Out-of-order broadcastState: trigger older slow broadcast (setEnabled false) followed immediately by newer fast broadcast (setEnabled true)
    const gateResolvers = new Map();
    let seqSeen = 0;
    asyncGate = () => {
      const idx = ++seqSeen;
      return new Promise((r) => gateResolvers.set(idx, r));
    };
    const countBeforeBcast = stateBroadcasts.length;
    const pSetOff = ipcHandlers.get("computer-use:set-enabled")({}, { enabled: false });
    const pSetOn = ipcHandlers.get("computer-use:set-enabled")({}, { enabled: true });
    await new Promise((r) => setTimeout(r, 10));
    // Release newer broadcasts FIRST, then older stale broadcasts!
    for (const key of [...gateResolvers.keys()].sort((a, b) => b - a)) {
      gateResolvers.get(key)();
    }
    asyncGate = null;
    await Promise.all([pSetOff, pSetOn]);
    await new Promise((r) => setTimeout(r, 15));
    const latestBroadcast = stateBroadcasts[stateBroadcasts.length - 1];
    assert.ok(stateBroadcasts.length > countBeforeBcast);
    assert.equal(latestBroadcast.enabled, true, "Stale slower broadcastState(false) must NOT overwrite newer broadcastState(true)");
    const emgRes = await ipcHandlers.get("computer-use:emergency-stop")({});
    assert.equal(emgRes.enabled, false);
    assert.equal(syncGetStatusCalls, 0, "ALL /health, action prechecks, broadcastState, and IPC paths must issue ZERO sync addon.getStatus() calls");
    assert.equal(mediaAccessCalls, 0, "ZERO redundant systemPreferences.getMediaAccessStatus() calls");

    // 3. Stationary bound-window overlay & paused-bar IPC deduplication (no 5.5Hz identical redraw spam)
    const sentChannels = [];
    class FakeOverlayWin {
      constructor() {
        this._loadedCb = null;
        this.webContents = {
          isDestroyed: () => false,
          once: (ev, cb) => { if (ev === "did-finish-load") this._loadedCb = cb; },
          send: (ch, payload) => { sentChannels.push({ ch, payload }); },
        };
      }
      isDestroyed() { return false; }
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setBounds() {}
      getBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
      loadFile() { if (this._loadedCb) this._loadedCb(); }
      showInactive() {}
      hide() {}
      destroy() {}
      on() {}
    }
    const disp = { display_id: "1", origin_x: 0, origin_y: 0, logical_width: 1440, logical_height: 900, is_primary: true };
    const pointers = createSessionPointerOverlayManager({
      BrowserWindow: FakeOverlayWin,
      platform: "darwin",
      isEnabled: () => true,
      isDestroyed: () => false,
    });
    const frameArgs = {
      bounds: { x: 100, y: 120, width: 600, height: 400 },
      phase: "bound",
      visibleOnScreen: true,
      visibilityReason: "visible",
      occluderRects: [],
      displays: [disp],
      preferredDisplay: disp,
    };
    pointers.updateSessionWindowFrame("bind_dedup", frameArgs);
    const sendsAfterFirst = sentChannels.filter((e) => e.ch === "computer-use:pointers:sync").length;
    assert.ok(sendsAfterFirst >= 1);
    for (let i = 0; i < 5; i += 1) {
      pointers.updateSessionWindowFrame("bind_dedup", frameArgs);
    }
    assert.equal(
      sentChannels.filter((e) => e.ch === "computer-use:pointers:sync").length,
      sendsAfterFirst,
      "Stationary window frame ticks must deduplicate identical overlay IPC payloads",
    );
    pointers.updateSessionWindowFrame("bind_dedup", {
      ...frameArgs,
      bounds: { x: 140, y: 120, width: 600, height: 400 },
    });
    assert.equal(
      sentChannels.filter((e) => e.ch === "computer-use:pointers:sync").length,
      sendsAfterFirst + 1,
      "Changed window bounds must emit overlay IPC update immediately",
    );

    // Paused-bar IPC deduplication on stationary paused window
    const pausedArgs = { ...frameArgs, phase: "paused" };
    pointers.updateSessionWindowFrame("bind_dedup", pausedArgs);
    const barSendsAfterFirst = sentChannels.filter((e) => e.ch === "computer-use:paused-bar:update").length;
    assert.ok(barSendsAfterFirst >= 1);
    for (let i = 0; i < 5; i += 1) {
      pointers.updateSessionWindowFrame("bind_dedup", pausedArgs);
    }
    assert.equal(
      sentChannels.filter((e) => e.ch === "computer-use:paused-bar:update").length,
      barSendsAfterFirst,
      "Stationary paused window ticks must deduplicate identical paused-bar IPC updates",
    );
    pointers.updatePausedBarStatus("bind_dedup", { busy: true, statusText: "同步中..." });
    assert.equal(
      sentChannels.filter((e) => e.ch === "computer-use:paused-bar:update").length,
      barSendsAfterFirst + 1,
      "Explicit paused-bar status change must emit IPC immediately",
    );
    pointers.destroy();
  } finally {
    ctrl.destroy();
  }
});

test("Review 83ad714d blockers: shared-hardware await-precheck abort, screenshot preCapStatus/captureDisplay revocation, ABI v2 fail-closed, and fresh getStateSnapshotAsync", async () => {
  const { EventEmitter } = require("node:events");
  const { createMacosComputerUseBackend } = require("../main/computerUseMacos");

  // Helper: wait for a condition across microtasks/macrotasks
  const waitUntil = async (fn, maxTicks = 50) => {
    for (let i = 0; i < maxTicks; i += 1) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 2));
    }
    return Boolean(fn());
  };

  // ==========================================================================
  // BLOCKER 1 (P0): Shared-hardware 6 inputs MUST NEVER dispatch native addon
  // if disabled, /cancel, lock-screen, or user_preempted arrives during await requireInputReadyAsync()!
  // ==========================================================================
  {
    const runSharedAwaitAbortCase = async (cmd, args, triggerKind) => {
      let enabled = true;
      let statusAsyncQueue = [];
      let holdNextStatusAsync = false;
      let nativeDispatches = 0;
      let nativeCancelCalls = 0;
      let nativeEventCb = null;
      const fakePower = new EventEmitter();

      const macBackend = createMacosComputerUseBackend({
        loadAddon: () => ({
          abiVersion: 3,
          setEventCallback: (cb) => {
            nativeEventCb = cb;
            return { ok: true };
          },
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: () => {
            throw new Error("sync getStatus must NOT be called during async shared-hardware input");
          },
          getStatusAsync: () => {
            const okPayload = {
              ok: true,
              abiVersion: 3,
              accessibilityGranted: true,
              screenRecordingGranted: true,
              listenerHealthy: true,
              faultListenerLost: false,
              secureInputActive: false,
              sessionLocked: false,
              controlEpoch: 1,
              cooldownRemainingMs: 0,
            };
            if (!holdNextStatusAsync) {
              return Promise.resolve(okPayload);
            }
            holdNextStatusAsync = false;
            return new Promise((resolve) => {
              statusAsyncQueue.push(() => resolve(okPayload));
            });
          },
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
          cancelActive: () => {
            nativeCancelCalls += 1;
            return { ok: true, cancelSignaled: true, releasedInputs: [] };
          },
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
          getForegroundWindow: () => ({ ok: true, foregroundWindow: { pid: 99, title: "App" } }),
          moveMouse: () => { nativeDispatches += 1; return { ok: true }; },
          clickMouse: () => { nativeDispatches += 1; return { ok: true }; },
          dragMouse: () => { nativeDispatches += 1; return { ok: true }; },
          scrollMouse: () => { nativeDispatches += 1; return { ok: true }; },
          typeText: () => { nativeDispatches += 1; return { ok: true }; },
          pressKey: () => { nativeDispatches += 1; return { ok: true }; },
        }),
      });

      // Intercept controller's enforcePreInputGates vs backend's requireInputReadyAsync:
      // Let enforcePreInputGates complete first, then hold ONLY the backend input method's own getStatusAsync!
      const origMethod = macBackend[
        cmd === "mouse_move" ? "moveMouse"
          : cmd === "mouse_click" ? "clickMouse"
            : cmd === "mouse_drag" ? "dragMouse"
              : cmd === "mouse_scroll" ? "scrollMouse"
                : cmd === "type" ? "typeText"
                  : "pressKey"
      ];
      const methodName = cmd === "mouse_move" ? "moveMouse"
        : cmd === "mouse_click" ? "clickMouse"
          : cmd === "mouse_drag" ? "dragMouse"
            : cmd === "mouse_scroll" ? "scrollMouse"
              : cmd === "type" ? "typeText"
                : "pressKey";
      const wrappedBackend = {
        ...macBackend,
        [methodName]: (...callArgs) => {
          holdNextStatusAsync = true;
          return origMethod(...callArgs);
        },
      };

      const ctrl = createComputerUseController({
        platform: "darwin",
        screen: makeFakeScreen(),
        powerMonitor: fakePower,
        settings: {
          readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
          writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
        },
        backendOverride: wrappedBackend,
      });

      try {
        const execPromise = ctrl.execCommand(
          cmd,
          { control_mode: "shared_hardware", ...args },
          { taskId: "task_repro_shared" },
        );
        const suspended = await waitUntil(() => statusAsyncQueue.length === 1);
        assert.equal(suspended, true, `${cmd}/${triggerKind}: must suspend inside backend requireInputReadyAsync`);

        if (triggerKind === "emergency_stop") {
          ctrl.setEnabled(false);
        } else if (triggerKind === "task_cancel") {
          await ctrl.cancelActiveInput("task_repro_shared", "user_cancel");
        } else if (triggerKind === "lock_screen") {
          fakePower.emit("lock-screen");
        } else if (triggerKind === "user_preempted") {
          nativeEventCb({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 2000 });
        }

        // Now wake the held requireInputReadyAsync status probe
        statusAsyncQueue.shift()();
        const res = await execPromise;
        assert.equal(res.ok, false, `${cmd}/${triggerKind}: must refuse after mid-await abort`);
        assert.equal(nativeDispatches, 0, `${cmd}/${triggerKind}: MUST NOT dispatch native addon input after abort`);
        if (triggerKind === "emergency_stop") {
          assert.equal(res.errorCode, "computer_use_not_enabled");
          assert.ok(nativeCancelCalls >= 1);
        } else if (triggerKind === "task_cancel") {
          assert.equal(res.errorCode, "cancelled");
          assert.ok(nativeCancelCalls >= 1);
        } else if (triggerKind === "lock_screen") {
          assert.equal(res.errorCode, "session_locked");
        }
      } finally {
        ctrl.destroy();
      }
    };

    // Reproduce exact 3 triggers from 83ad714d + user_preempted on clickMouse
    await runSharedAwaitAbortCase("mouse_click", { x: 40, y: 40 }, "emergency_stop");
    await runSharedAwaitAbortCase("mouse_click", { x: 40, y: 40 }, "task_cancel");
    await runSharedAwaitAbortCase("mouse_click", { x: 40, y: 40 }, "lock_screen");
    await runSharedAwaitAbortCase("mouse_click", { x: 40, y: 40 }, "user_preempted");

    // Verify ALL remaining 5 shared-hardware input commands under mid-await cancel
    await runSharedAwaitAbortCase("mouse_move", { x: 20, y: 20 }, "task_cancel");
    await runSharedAwaitAbortCase("mouse_drag", { from_x: 10, from_y: 10, to_x: 50, to_y: 50 }, "emergency_stop");
    await runSharedAwaitAbortCase("mouse_scroll", { x: 20, y: 20, delta_y: -120 }, "lock_screen");
    await runSharedAwaitAbortCase("type", { text: "abc" }, "emergency_stop");
    await runSharedAwaitAbortCase("press_key", { key: "Enter" }, "task_cancel");

    // Direct backend call (without controller shouldAbort): cancelActive() during await readPermissionsAsync MUST also abort!
    let resolveDirectProbe = null;
    let directNativeClick = 0;
    const directBackend = createMacosComputerUseBackend({
      loadAddon: () => ({
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        getStatusAsync: () => new Promise((resolve) => {
          resolveDirectProbe = () => resolve({
            ok: true,
            abiVersion: 3,
            accessibilityGranted: true,
            screenRecordingGranted: true,
            listenerHealthy: true,
            faultListenerLost: false,
            secureInputActive: false,
            sessionLocked: false,
          });
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        cancelActive: () => ({ ok: true, cancelSignaled: true, releasedInputs: [] }),
        clickMouse: () => { directNativeClick += 1; return { ok: true }; },
      }),
    });
    try {
      const directClickPromise = directBackend.clickMouse({ globalLogicalX: 10, globalLogicalY: 10 }, { buttonIndex: 0, clickCount: 1, modifierMask: 0 });
      assert.equal(await waitUntil(() => typeof resolveDirectProbe === "function"), true);
      directBackend.cancelActive("direct_abort");
      resolveDirectProbe();
      const directRes = await directClickPromise;
      assert.equal(directRes.ok, false);
      assert.equal(directRes.errorCode, "cancelled");
      assert.equal(directNativeClick, 0, "Direct backend cancelActive() during requireInputReadyAsync MUST block native clickMouse");
    } finally {
      directBackend.destroy();
    }
  }

  // ==========================================================================
  // BLOCKER 2 (P1): Fullscreen screenshot MUST NOT call desktopCapturer.getSources()
  // or return base64 pixels if disabled, cancelled, or sessionLocked during preCapStatus
  // or captureDisplay await!
  // ==========================================================================
  {
    const runScreenshotRaceCase = async (scenario) => {
      let enabled = true;
      let desktopCapturerCalls = 0;
      let captureDisplayEntered = 0;
      let statusAsyncCount = 0;
      let holdNextStatusAsync = false;
      let holdStatusIndex = -1;
      let heldStatusResolve = null;
      let heldGetSourcesResolve = null;

      class MinimalHudWindow {
        constructor() {
          this._visible = false;
          this._destroyed = false;
          this.webContents = {
            send: () => {},
            once: (_ev, cb) => { setImmediate(cb); },
            isDestroyed: () => this._destroyed,
            isLoading: () => false,
          };
        }
        loadFile() { return Promise.resolve(); }
        setIgnoreMouseEvents() {}
        setAlwaysOnTop() {}
        setVisibleOnAllWorkspaces() {}
        setBounds() {}
        showInactive() { this._visible = true; }
        hide() { this._visible = false; }
        isVisible() { return this._visible; }
        isDestroyed() { return this._destroyed; }
        destroy() { this._destroyed = true; this._visible = false; }
        on() {}
      }

      const macBackend = createMacosComputerUseBackend({
        desktopCapturer: {
          getSources: () => {
            desktopCapturerCalls += 1;
            const fakeSources = [{
              display_id: "1",
              thumbnail: {
                isEmpty: () => false,
                getSize: () => ({ width: 1440, height: 900 }),
                toPNG: () => Buffer.from("SECRET_PIXELS"),
              },
            }];
            if (scenario === "disable_during_getSources") {
              return new Promise((resolve) => {
                heldGetSourcesResolve = () => resolve(fakeSources);
              });
            }
            return Promise.resolve(fakeSources);
          },
        },
        loadAddon: () => ({
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: () => ({
            ok: true,
            abiVersion: 3,
            accessibilityGranted: true,
            screenRecordingGranted: true,
            listenerHealthy: true,
            faultListenerLost: false,
            secureInputActive: false,
            sessionLocked: false,
          }),
          getStatusAsync: () => {
            statusAsyncCount += 1;
            const okPayload = {
              ok: true,
              abiVersion: 3,
              accessibilityGranted: true,
              screenRecordingGranted: true,
              listenerHealthy: true,
              faultListenerLost: false,
              secureInputActive: false,
              sessionLocked: false,
            };
            if (holdNextStatusAsync || statusAsyncCount === holdStatusIndex) {
              holdNextStatusAsync = false;
              return new Promise((resolve) => {
                heldStatusResolve = (override = {}) => resolve({ ...okPayload, ...override });
              });
            }
            return Promise.resolve(okPayload);
          },
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
          cancelActive: () => ({ ok: true, cancelSignaled: true, releasedInputs: [] }),
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
          getForegroundWindow: () => ({ ok: true, foregroundWindow: { pid: 1, title: "App" } }),
          clickMouse: () => ({ ok: true }),
        }),
      });

      const origCaptureDisplay = macBackend.captureDisplay;
      const wrappedBackend = {
        ...macBackend,
        captureDisplay: (...callArgs) => {
          captureDisplayEntered += 1;
          if (scenario === "disable_during_captureDisplay_perm") {
            holdNextStatusAsync = true;
          }
          return origCaptureDisplay(...callArgs);
        },
      };

      const ctrl = createComputerUseController({
        BrowserWindow: MinimalHudWindow,
        platform: "darwin",
        screen: makeFakeScreen(),
        screenshotComposeDelayMs: 5,
        hudAutoHideMs: 500,
        settings: {
          readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
          writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
        },
        backendOverride: wrappedBackend,
      });

      try {
        // Prime HUD visible so screenshot enters hadOverlayVisible=true + screenshotComposeDelayMs > 0 -> preCapStatus await
        const primeClick = await ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 10, y: 10 });
        assert.equal(primeClick.ok, true);
        assert.equal(ctrl.getHudObservationInternal().hud_mode, "active", `${scenario}: HUD must be active before screenshot`);

        // Flush any async broadcastState probes before counting screenshot's own status probes
        await new Promise((r) => setTimeout(r, 15));
        statusAsyncCount = 0;

        // Inside screenshot (hadOverlayVisible=true, composeDelay=5ms):
        //   probe #1 = preInitialStatus (computerUse.js)
        //   probe #2 = preCapStatus (computerUse.js, right after composeDelay, BEFORE captureDisplay!)
        if (scenario === "disable_during_preCapStatus" || scenario === "lock_during_preCapStatus" || scenario === "cancel_during_preCapStatus") {
          holdStatusIndex = 2;
        }

        const shotPromise = ctrl.execCommand("screenshot", { display_id: "1" }, { taskId: "shot_task_1" });

        if (scenario === "disable_during_getSources") {
          assert.equal(await waitUntil(() => typeof heldGetSourcesResolve === "function"), true);
          ctrl.setEnabled(false);
          heldGetSourcesResolve();
        } else {
          assert.equal(await waitUntil(() => typeof heldStatusResolve === "function"), true, `${scenario}: should hit held status probe`);
          if (scenario === "disable_during_preCapStatus" || scenario === "lock_during_preCapStatus" || scenario === "cancel_during_preCapStatus") {
            assert.equal(captureDisplayEntered, 0, `${scenario}: must suspend in preCapStatus BEFORE entering captureDisplay`);
          } else if (scenario === "disable_during_captureDisplay_perm") {
            assert.equal(captureDisplayEntered, 1, `${scenario}: must suspend inside captureDisplay readPermissionsAsync`);
          }
          if (scenario === "disable_during_preCapStatus" || scenario === "disable_during_captureDisplay_perm") {
            ctrl.setEnabled(false);
            heldStatusResolve();
          } else if (scenario === "lock_during_preCapStatus") {
            heldStatusResolve({ sessionLocked: true });
          } else if (scenario === "cancel_during_preCapStatus") {
            await ctrl.cancelActiveInput("shot_task_1", "user_cancel");
            heldStatusResolve();
          }
        }

        const res = await shotPromise;
        assert.equal(res.ok, false, `${scenario}: screenshot must fail closed`);
        assert.equal(res.base64, undefined, `${scenario}: MUST NEVER return base64 pixels`);
        if (scenario === "disable_during_getSources") {
          assert.equal(res.errorCode, "computer_use_not_enabled");
        } else {
          assert.equal(desktopCapturerCalls, 0, `${scenario}: MUST NOT call desktopCapturer.getSources()`);
          if (scenario === "lock_during_preCapStatus") {
            assert.equal(res.errorCode, "session_locked");
          } else if (scenario === "cancel_during_preCapStatus") {
            assert.equal(res.errorCode, "cancelled");
          } else {
            assert.equal(res.errorCode, "computer_use_not_enabled");
          }
        }
      } finally {
        ctrl.destroy();
      }
    };

    await runScreenshotRaceCase("disable_during_preCapStatus");
    await runScreenshotRaceCase("lock_during_preCapStatus");
    await runScreenshotRaceCase("cancel_during_preCapStatus");
    await runScreenshotRaceCase("disable_during_captureDisplay_perm");
    await runScreenshotRaceCase("disable_during_getSources");
  }

  // ==========================================================================
  // BLOCKER 3 (P1): Outdated ABI v2 (and ABI v1 missing abiVersion) binary MUST
  // fail closed everywhere (captureDisplay, ready_for_screenshot, getStatus, getStatusAsync)
  // with ZERO calls to systemPreferences or legacy sync getStatus()!
  // ==========================================================================
  {
    for (const legacyMode of ["v2_with_session_locked", "v1_missing_abi_version"]) {
      let syncAxCalls = 0;
      let syncMediaCalls = 0;
      let legacySyncGetStatusCalls = 0;
      let desktopCapturerCalls = 0;

      const legacyBackend = createMacosComputerUseBackend({
        systemPreferences: {
          isTrustedAccessibilityClient: () => {
            syncAxCalls += 1;
            return true;
          },
          getMediaAccessStatus: () => {
            syncMediaCalls += 1;
            return "granted";
          },
        },
        desktopCapturer: {
          getSources: async () => {
            desktopCapturerCalls += 1;
            return [{
              display_id: "1",
              thumbnail: {
                isEmpty: () => false,
                getSize: () => ({ width: 1440, height: 900 }),
                toPNG: () => Buffer.from("SHOULD_NEVER_CAPTURE"),
              },
            }];
          },
        },
        loadAddon: () => ({
          ...(legacyMode === "v2_with_session_locked" ? { abiVersion: 2 } : {}),
          setEventCallback: () => ({ ok: true }),
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          getStatus: () => {
            legacySyncGetStatusCalls += 1;
            return {
              ok: true,
              abiVersion: 2,
              accessibilityGranted: true,
              screenRecordingGranted: true,
              listenerHealthy: true,
              sessionLocked: true,
            };
          },
        }),
      });

      let enabled = true;
      const ctrl = createComputerUseController({
        platform: "darwin",
        screen: makeFakeScreen(),
        settings: {
          readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
          writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
        },
        backendOverride: legacyBackend,
      });

      try {
        const asyncStatus = await legacyBackend.getStatusAsync();
        assert.equal(asyncStatus.abiMismatch, true, `${legacyMode}: abiMismatch must be true`);
        assert.equal(asyncStatus.accessibility.granted, false, `${legacyMode}: accessibility must fail closed`);
        assert.equal(asyncStatus.accessibility.status, "abi_mismatch");
        assert.equal(asyncStatus.screenRecording.granted, false, `${legacyMode}: screenRecording must fail closed`);
        assert.equal(asyncStatus.screenRecording.status, "abi_mismatch");
        assert.equal(asyncStatus.listenerHealthy, false);
        assert.equal(asyncStatus.faultListenerLost, true);

        const syncStatus = legacyBackend.getStatus();
        assert.equal(syncStatus.abiMismatch, true);
        assert.equal(syncStatus.screenRecording.granted, false);
        assert.equal(syncStatus.accessibility.granted, false);

        const directCap = await legacyBackend.captureDisplay({
          display_id: "1",
          logical_width: 1440,
          logical_height: 900,
          scale_factor: 2,
          origin_x: 0,
          origin_y: 0,
          is_primary: true,
        });
        assert.equal(directCap.ok, false, `${legacyMode}: captureDisplay must fail closed on outdated ABI`);
        assert.equal(directCap.errorCode, "native_abi_mismatch");

        const snap = await ctrl.execCommand("screen_info", {});
        assert.equal(snap.ready, false);
        assert.equal(snap.ready_for_screenshot, false, `${legacyMode}: ready_for_screenshot must be false on ABI mismatch`);
        assert.equal(snap.ready_for_input, false);

        const ctrlShot = await ctrl.execCommand("screenshot", { display_id: "1" });
        assert.equal(ctrlShot.ok, false);
        assert.equal(ctrlShot.errorCode, "native_abi_mismatch");
        assert.equal(ctrlShot.base64, undefined);

        assert.equal(syncAxCalls, 0, `${legacyMode}: ZERO sync systemPreferences.isTrustedAccessibilityClient calls allowed`);
        assert.equal(syncMediaCalls, 0, `${legacyMode}: ZERO sync systemPreferences.getMediaAccessStatus calls allowed`);
        assert.equal(legacySyncGetStatusCalls, 0, `${legacyMode}: ZERO legacy sync addon.getStatus calls allowed`);
        assert.equal(desktopCapturerCalls, 0, `${legacyMode}: ZERO desktopCapturer.getSources calls allowed`);
      } finally {
        ctrl.destroy();
      }
    }
  }

  // ==========================================================================
  // MINOR POLISH: getStateSnapshotAsync re-reads enabled AFTER await getBackendStatusAsync
  // ==========================================================================
  {
    let enabled = true;
    let resolveSnapProbe = null;
    const backend = createMacosComputerUseBackend({
      loadAddon: () => ({
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        getStatusAsync: () => new Promise((resolve) => {
          resolveSnapProbe = () => resolve({
            ok: true,
            abiVersion: 3,
            accessibilityGranted: true,
            screenRecordingGranted: true,
            listenerHealthy: true,
            faultListenerLost: false,
            secureInputActive: false,
            sessionLocked: false,
          });
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        cancelActive: () => ({ ok: true, cancelSignaled: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      }),
    });
    const ctrl = createComputerUseController({
      platform: "darwin",
      screen: makeFakeScreen(),
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
        writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
      },
      backendOverride: backend,
    });
    try {
      const snapPromise = ctrl.execCommand("screen_info", {});
      assert.equal(await waitUntil(() => typeof resolveSnapProbe === "function"), true);
      enabled = false;
      resolveSnapProbe();
      const snap = await snapPromise;
      assert.equal(snap.enabled, false, "getStateSnapshotAsync (via screen_info) must read latest enabled AFTER await");
      assert.equal(snap.control_state, "disabled");
      assert.equal(snap.ready, false);
    } finally {
      ctrl.destroy();
    }
  }
});

test("Round-scoped blue border lifecycle: dark on auth/bind/allow, continuous across multi-tool thinking, instant clear on turn end/cancel/abort/multi-window/in-flight race, restore next round, and idle safety", async () => {
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  const windowsCreated = [];
  class LifecycleMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.loadedFile = "";
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      windowsCreated.push(this);
    }
    loadFile(fp) {
      this.loadedFile = fp;
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  let enabled = false;
  let monitorGen = 1;
  let nextSigSeq = 0;
  const queuedSignals = [];
  let eventCb = null;
  let observeGate = null;
  let observeEntered = false;
  let visPollCount = 0;
  const winList = [
    { window_id: 9101, pid: 8101, app_name: "Chrome", bundle_id: "com.google.Chrome", title: "Tab A", is_on_screen: true, bounds: { x: 100, y: 80, width: 800, height: 600 } },
    { window_id: 9102, pid: 8102, app_name: "Notes", bundle_id: "com.apple.Notes", title: "Note B", is_on_screen: true, bounds: { x: -1700, y: 120, width: 700, height: 500 } },
    { window_id: 9103, pid: 8103, app_name: "Terminal", bundle_id: "com.apple.Terminal", title: "Shell C", is_on_screen: true, bounds: { x: 200, y: 140, width: 640, height: 420 } },
  ];

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: LifecycleMockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 80,
    preemptStopGraceMs: 80,
    visualHoldOrphanTimeoutMs: 600,
    windowFrameTrackIntervalMs: 30,
    humanReleaseIdleMs: 30,
    defaultPostActionObserveAfterMs: 0,
    onWindowCollaborationDecision: async () => ({ ok: true, resumed: true, state: "resumed" }),
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: ({ onEvent }) => {
      eventCb = onEvent;
      return {
        platform: "darwin",
        hasNativeHelper: () => true,
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true },
          screenRecording: { granted: true },
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
          controlEpoch: 1,
          cooldownRemainingMs: 0,
          foregroundWindow: { pid: 9999, app_name: "FlopsDesktop", window_id: 9999 },
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 9999, app_name: "FlopsDesktop", window_id: 9999 }),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        moveMouse: async () => ({ ok: true }),
        captureDisplay: async (disp) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", logical_width: disp.logical_width, logical_height: disp.logical_height }),
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "4000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0 } = {}) => ({
          ok: true,
          monitorGen,
          nextSeq: nextSigSeq,
          overflowed: false,
          monitorGenMismatch: false,
          signals: queuedSignals.filter((s) => s.seq > afterSeq),
        }),
        listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, filteredSensitiveCount: 0, windows: winList }),
        queryWindowsVisibility: async ({ targets }) => {
          visPollCount += 1;
          return {
            ok: true,
            windows: targets.map((t) => {
              const w = winList.find((x) => x.pid === t.pid && x.window_id === t.windowId);
              return { pid: w.pid, window_id: w.window_id, exists: true, visible_on_screen: true, visibility_reason: "visible", bounds: w.bounds };
            }),
          };
        },
        captureWindow: async (p) => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 800, logical_height: 600 }),
        inspectWindowAxTree: async (p) => {
          if (observeGate) {
            observeEntered = true;
            await observeGate;
          }
          const w = winList.find((x) => x.window_id === p.windowNumber);
          return {
            ok: true,
            pid: p.pid,
            window_id: p.windowNumber,
            window_title: w.title,
            window_bounds: w.bounds,
            window_visible_on_screen: true,
            window_visibility_reason: "visible",
            direct_ui_capable: true,
            truncated: false,
            secure_fields_redacted: 0,
            nodes: [{
              path: [0], depth: 1, role: "AXButton", identifier: `btn-${p.windowNumber}`, title: "Go",
              enabled: true, focused: false, secure: false,
              frame: { x: 20, y: 20, screen_x: w.bounds.x + 20, screen_y: w.bounds.y + 20, width: 80, height: 30, visible_on_screen: true, visibility_reason: "visible" },
              supported_actions: ["press"],
            }],
          };
        },
        performScopedAxAction: async (p) => {
          const w = winList.find((x) => x.window_id === p.windowNumber);
          return {
            ok: true, dispatched: true, changed: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false,
            pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: w.bounds.x + 50, screenY: w.bounds.y + 35, width: 80, height: 30 },
          };
        },
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
        destroy: () => {},
      };
    },
  });

  const owner1 = { account_id: "acct_lc", conversation_id: "conv_lc_1" };
  const owner2 = { account_id: "acct_lc", conversation_id: "conv_lc_2" };
  const emitTakeover = (sig) => {
    nextSigSeq += 1;
    queuedSignals.push({ monitorGen, seq: nextSigSeq, ...sig });
    eventCb({ event: "user_preempted", preemptKind: sig.kind, controlEpoch: nextSigSeq + 1 });
  };

  try {
    // 1. Authorization toggle alone NEVER lights any border or HUD
    ctrl.setEnabled(true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);

    // 2. bind_window alone NEVER lights any blue border or HUD or idle tracker
    const bA = await ctrl.execCommand("bind_window", { pid: 8101, window_id: 9101 }, { sessionOwner: owner1 });
    const bB = await ctrl.execCommand("bind_window", { pid: 8102, window_id: 9102 }, { sessionOwner: owner1 });
    const bC = await ctrl.execCommand("bind_window", { pid: 8103, window_id: 9103 }, { sessionOwner: owner2 });
    assert.equal(bA.ok, true);
    assert.equal(bB.ok, true);
    assert.equal(bC.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "bind_window must never draw blue borders");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "bind_window must never pop HUD");

    // 3. Round 1 (conv_lc_1): operates BOTH Window A (Display 1) and Window B (negative-origin Display 2) under ONE visual_id!
    const vis1 = "a".repeat(32);
    const vis2 = "b".repeat(32);
    const obsA1 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: owner1, runId: "run1", computerUseVisualId: vis1 });
    const obsB1 = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: owner1, runId: "run1", computerUseVisualId: vis1 });
    const obsC1 = await ctrl.execCommand("window_observe", { binding_id: bC.binding_id }, { sessionOwner: owner2, runId: "runC", computerUseVisualId: vis2 });
    assert.equal(obsA1.ok, true);
    assert.equal(obsB1.ok, true);
    assert.equal(obsC1.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 3);

    // Stays continuously lit across thinking delay (> hudAutoHideMs=80ms) and consecutive action!
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 3, "Blue borders MUST stay lit during thinking/waiting");
    const actA1 = await ctrl.execCommand("window_action", {
      binding_id: bA.binding_id,
      expected_session_frame_generation: obsA1.session_frame_generation,
      element_ref: obsA1.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: owner1, runId: "run1", computerUseVisualId: vis1 });
    assert.equal(actA1.ok, true);

    // 4. Round 1 ends -> POST /visual-clear clears BOTH A and B immediately while keeping conv_lc_2's C lit AND keeping A & B bound!
    const clr1 = ctrl.clearVisualHold({ session_owner: owner1, run_id: "run1", computer_use_visual_id: vis1 });
    assert.equal(clr1.ok, true);
    assert.equal(clr1.cleared, true);
    const snapAfterClr1 = ctrl.getWindowFramesSnapshotInternal();
    assert.equal(snapAfterClr1.frames.find((f) => f.binding_id === bA.binding_id), undefined, "Window A blue border MUST clear immediately on round end");
    assert.equal(snapAfterClr1.frames.find((f) => f.binding_id === bB.binding_id), undefined, "Window B (second window in same run!) MUST ALSO clear immediately");
    assert.ok(snapAfterClr1.frames.find((f) => f.binding_id === bC.binding_id), "Other conversation Window C MUST remain unaffected");

    // Clear C too -> zero tracked frames, zero HUDs, zero idle tracker polls!
    ctrl.clearVisualHold({ session_owner: owner2, run_id: "runC", computer_use_visual_id: vis2 });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);
    const pollsBeforeIdle = visPollCount;
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(visPollCount, pollsBeforeIdle, "Window frame tracker MUST stop polling once all borders clear");

    // 5. While idle after Round 1 ended: human click on A does NOT flash yellow bar, and shared screenshot does NOT resurrect A's blue border!
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 8101, window_id: 9101, valid: true },
      fgWindow: { pid: 8101, window_id: 9101, valid: true },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Idle click after round ended must not pop yellow or blue border");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);

    const shotRes = await ctrl.execCommand("screenshot", { display_id: "1" }, { sessionOwner: owner2, runId: "runShot", computerUseVisualId: "c".repeat(32) });
    assert.equal(shotRes.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Shared screenshot restore MUST NOT resurrect idle bound window borders");
    ctrl.clearVisualHold({ session_owner: owner2, run_id: "runShot", computer_use_visual_id: "c".repeat(32) });

    // 6. Round 2 starts on already-bound Window A -> blue border restores ONLY for A (B stays dark)!
    const visR2 = "d".repeat(32);
    const obsA2 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: owner1, runId: "run2", computerUseVisualId: visR2 });
    assert.equal(obsA2.ok, true);
    assert.equal(obsA2.human_control_state, "active");
    const snapR2 = ctrl.getWindowFramesSnapshotInternal();
    assert.equal(snapR2.tracked_frame_count, 1);
    assert.equal(snapR2.frames[0].binding_id, bA.binding_id);

    // 7. Human takeover DURING active Round 2 -> amber paused border + paused bar -> preserved across visual_clear ->
    //    overlay allow_for_binding clears amber bar WITHOUT lighting a blue border -> Round 3 restores blue border in collaborating state ->
    //    Round 3 ends -> blue border clears while collaborating state is preserved!
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 8101, window_id: 9101, valid: true },
      fgWindow: { pid: 8101, window_id: 9101, valid: true },
    });
    await new Promise((r) => setTimeout(r, 25));
    ctrl.clearVisualHold({ session_owner: owner1, run_id: "run2", computer_use_visual_id: visR2 });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id)?.phase, "paused");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1);

    const allowRes = await ctrl.handleWindowCollaborationOverlayDecision({ bindingId: bA.binding_id, decision: "allow_for_binding" });
    assert.equal(allowRes.ok, true);
    assert.equal(allowRes.human_control_state, "collaborating");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "allow_for_binding authorization alone MUST NOT light blue border");

    // Round 3 actually uses Window A -> blue collaborating border appears, then clears on round end while preserving collaborating!
    const visR3 = "e".repeat(32);
    const obsA3 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: owner1, runId: "run3", computerUseVisualId: visR3 });
    assert.equal(obsA3.ok, true);
    assert.equal(obsA3.collaboration_active, true);
    assert.equal(obsA3.window_border.visible_on_screen, true);
    assert.equal(obsA3.window_border.badge, "AI #1 · 协作中");
    ctrl.clearVisualHold({ session_owner: owner1, run_id: "run3", computer_use_visual_id: visR3 });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Collaborating blue border MUST clear when round finishes");

    // Idle human click on collaborating window after round ended MUST NOT resurrect blue border
    emitTakeover({
      kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 8101, window_id: 9101, valid: true },
      fgWindow: { pid: 8101, window_id: 9101, valid: true },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Idle click on collaborating window must not resurrect blue border");

    // 8. Mid-flight visual_clear race (e.g. run cancelled/aborted while window_observe is executing) -> never re-paints border!
    let releaseObs;
    observeGate = new Promise((r) => { releaseObs = r; });
    observeEntered = false;
    const visRace = "f".repeat(32);
    const raceP = ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: owner1, runId: "runRace", computerUseVisualId: visRace });
    for (let i = 0; i < 40 && !observeEntered; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(observeEntered, true);
    const raceClr = ctrl.clearVisualHold({ session_owner: owner1, run_id: "runRace", computer_use_visual_id: visRace });
    assert.equal(raceClr.ok, true);
    assert.equal(raceClr.cleared, true, "Clearing an in-flight independent window_observe MUST report cleared=true");
    releaseObs();
    observeGate = null;
    const raceObs = await raceP;
    assert.equal(raceObs.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Settling pre-cleared window_observe MUST NOT re-paint blue border");

    // 9. Orphan timeout on independent visual hold also clears blue border cleanly
    const visOrphan = "9".repeat(32);
    const orphanObs = await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: owner1, runId: "runOrphan", computerUseVisualId: visOrphan });
    assert.equal(orphanObs.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1);
    await new Promise((r) => setTimeout(r, 680));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Orphan timeout MUST clear independent blue border");
  } finally {
    ctrl.destroy();
  }
});

test("Incident 0b61692f8de9faa4 contract & state machine: neutral observe (omitted/null/none) never mutates state; keep_paused/allow_for_binding fail closed on non-paused bindings; negative-origin cross-window boundary holds", async () => {
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  class MockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = () => {};
    }
    loadFile() { setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); }); return Promise.resolve(); }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 100, height: 100 }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  let eventCb = null;
  let nextSigSeq = 0;
  const queuedSignals = [];
  const monitorGen = 1;
  const chromeWin = {
    pid: 31200, window_id: 9501, app_name: "Google Chrome", bundle_id: "com.google.Chrome",
    title: "Target Chrome", is_on_screen: true, bounds: { x: -1600, y: 120, width: 900, height: 640 },
  };

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: MockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    windowFrameTrackIntervalMs: 0,
    humanReleaseIdleMs: 30,
    defaultPostActionObserveAfterMs: 0,
    settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
    backendOverride: ({ onEvent }) => {
      eventCb = onEvent;
      return {
        platform: "darwin",
        hasNativeHelper: () => true,
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        getStatus: () => ({ nativeAvailable: true, accessibility: { granted: true }, screenRecording: { granted: true }, listenerHealthy: true, controlEpoch: 1 }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "5000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 5555, window_id: 55501, app_name: "FlopsDesktop" }),
        listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, windows: [chromeWin] }),
        queryWindowsVisibility: async () => ({ ok: true, windows: [{ pid: 31200, window_id: 9501, exists: true, visible_on_screen: true, visibility_reason: "visible", bounds: chromeWin.bounds }] }),
        captureWindow: async () => ({ ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: 9501, pid: 31200, logical_width: 900, logical_height: 640 }),
        inspectWindowAxTree: async () => ({ ok: true, pid: 31200, window_id: 9501, window_title: "Target Chrome", window_bounds: chromeWin.bounds, window_visible_on_screen: true, window_visibility_reason: "visible", direct_ui_capable: true, nodes: [] }),
        performScopedAxAction: async () => ({ ok: true, dispatched: true, changed: true, outcomeState: "verified" }),
        drainTakeoverSignals: async ({ afterSeq = 0 } = {}) => ({ ok: true, monitorGen, nextSeq: nextSigSeq, signals: queuedSignals.filter((s) => s.seq > afterSeq) }),
        cancelScopedDirectUi: async () => ({ ok: true }),
        destroy: () => {},
      };
    },
  });

  const owner = { account_id: "acct_inc", conversation_id: "conv_inc" };
  const visId = "7".repeat(32);

  try {
    const bindRes = await ctrl.execCommand("bind_window", { pid: 31200, window_id: 9501 }, { sessionOwner: owner });
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.human_control_state, "active");

    // 1. Reproduce exact 0b61692f8de9faa4 failure: keep_paused sent right after bind on active window MUST FAIL CLOSED
    //    without transitioning to paused_for_human or drawing any amber paused border/bar!
    const badKeepActive = await ctrl.execCommand("window_observe", {
      binding_id: bindRes.binding_id,
      collaboration_decision: "keep_paused",
    }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(badKeepActive.ok, false);
    assert.equal(badKeepActive.errorCode, "not_paused_for_human");
    assert.equal(badKeepActive.human_control_state, "active");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Rejected observe MUST NOT leave any border");

    // allow_for_binding on active (non-paused) binding ALSO fails closed!
    const badAllowActive = await ctrl.execCommand("window_observe", {
      binding_id: bindRes.binding_id,
      collaboration_decision: "allow_for_binding",
    }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(badAllowActive.ok, false);
    assert.equal(badAllowActive.errorCode, "not_paused_for_human");
    assert.equal(badAllowActive.human_control_state, "active");

    // Invalid types / unknown strings fail closed with invalid_arguments
    for (const badVal of [123, true, { d: "keep_paused" }, "forever_ignore_human"]) {
      const badRes = await ctrl.execCommand("window_observe", {
        binding_id: bindRes.binding_id,
        collaboration_decision: badVal,
      }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.errorCode, "invalid_arguments");
    }

    // 2. Neutral observation values (omitted, null, "", "none") all succeed and keep state === "active"
    for (const neutralArgs of [
      { binding_id: bindRes.binding_id },
      { binding_id: bindRes.binding_id, collaboration_decision: null },
      { binding_id: bindRes.binding_id, collaboration_decision: "" },
      { binding_id: bindRes.binding_id, collaboration_decision: "none" },
    ]) {
      const obs = await ctrl.execCommand("window_observe", neutralArgs, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
      assert.equal(obs.ok, true);
      assert.equal(obs.human_control_state, "active");
      assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);
    }

    // 3. Interacting only in Flops window (pid=5555) or another Chrome sibling window (31200:9599) NEVER pauses bound Chrome!
    for (const sig of [
      { kind: "mouse_button", eventTimeTargetProven: true, hitWindow: { pid: 5555, window_id: 55501, valid: true }, fgWindow: { pid: 5555, window_id: 55501, valid: true } },
      { kind: "keyboard", eventTimeTargetProven: false, keyboardFocusStable: true, hitWindow: { pid: 0, window_id: 0, valid: false }, fgWindow: { pid: 5555, window_id: 55501, valid: true } },
      { kind: "mouse_button", eventTimeTargetProven: true, hitWindow: { pid: 31200, window_id: 9599, valid: true }, fgWindow: { pid: 31200, window_id: 9599, valid: true } },
    ]) {
      nextSigSeq += 1;
      queuedSignals.push({ monitorGen, seq: nextSigSeq, ...sig });
      eventCb({ event: "user_preempted", preemptKind: sig.kind, controlEpoch: nextSigSeq + 1 });
    }
    await new Promise((r) => setTimeout(r, 25));
    const obsAfterFlops = await ctrl.execCommand("window_observe", { binding_id: bindRes.binding_id }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(obsAfterFlops.ok, true);
    assert.equal(obsAfterFlops.human_control_state, "active");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);

    // Overlay keep_paused on non-paused binding fails closed
    const overlayKeepActive = await ctrl.handleWindowCollaborationOverlayDecision({ bindingId: bindRes.binding_id, decision: "keep_paused" });
    assert.equal(overlayKeepActive.ok, false);
    assert.equal(overlayKeepActive.errorCode, "not_paused_for_human");

    // 4. Real physical click ON bound negative-origin Chrome (31200:9501) DOES pause -> keep_paused maintains pause ->
    //    neutral observe preserves pause -> allow_for_binding enters collaborating -> keep_paused fails closed on collaborating!
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen, seq: nextSigSeq, kind: "mouse_button", eventTimeTargetProven: true,
      hitWindow: { pid: 31200, window_id: 9501, valid: true },
      fgWindow: { pid: 31200, window_id: 9501, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: nextSigSeq + 1 });
    await new Promise((r) => setTimeout(r, 25));

    const keepPausedOk = await ctrl.execCommand("window_observe", {
      binding_id: bindRes.binding_id,
      collaboration_decision: "keep_paused",
    }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(keepPausedOk.ok, true);
    assert.equal(keepPausedOk.human_control_state, "paused_for_human");

    const neutralWhilePaused = await ctrl.execCommand("window_observe", {
      binding_id: bindRes.binding_id,
      collaboration_decision: "none",
    }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(neutralWhilePaused.ok, true);
    assert.equal(neutralWhilePaused.human_control_state, "paused_for_human");

    const allowOk = await ctrl.execCommand("window_observe", {
      binding_id: bindRes.binding_id,
      collaboration_decision: "allow_for_binding",
      wait_for_human_release: true,
      wait_timeout_ms: 500,
    }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(allowOk.ok, true);
    assert.equal(allowOk.human_control_state, "collaborating");

    const keepOnCollabReject = await ctrl.execCommand("window_observe", {
      binding_id: bindRes.binding_id,
      collaboration_decision: "keep_paused",
    }, { sessionOwner: owner, runId: "run_inc", computerUseVisualId: visId });
    assert.equal(keepOnCollabReject.ok, false);
    assert.equal(keepOnCollabReject.errorCode, "not_paused_for_human");
    assert.equal(keepOnCollabReject.human_control_state, "collaborating");
  } finally {
    ctrl.destroy();
  }
});

test("Review 242e52d1 blockers 1-4: paused->allow observe fail/timeout cleanup, WS disconnect global cancel multi-display cleanup, watchdog late-drain never resurrects cleared border, and cross-conv shared interrupted_by_user preserves independent clear", async () => {
  const dualScreen = new EventEmitter();
  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 900 }, scaleFactor: 2, rotation: 0 };
  const disp2 = { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 25, width: 1920, height: 1000 }, scaleFactor: 1, rotation: 0 };
  dualScreen.getAllDisplays = () => [disp1, disp2];
  dualScreen.getPrimaryDisplay = () => disp1;
  dualScreen.getCursorScreenPoint = () => ({ x: 400, y: 300 });

  class ReviewMockWin {
    constructor(opts = {}) {
      this.opts = opts;
      this.title = opts.title || "";
      this._visible = false;
      this._destroyed = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
    }
    loadFile() { setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); }); return Promise.resolve(); }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  const winList = [
    { window_id: 9601, pid: 8601, app_name: "ChromeA", bundle_id: "com.google.Chrome", title: "Win A", is_on_screen: true, bounds: { x: 100, y: 90, width: 700, height: 500 } },
    { window_id: 9602, pid: 8602, app_name: "NotesB", bundle_id: "com.apple.Notes", title: "Win B", is_on_screen: true, bounds: { x: -1600, y: 120, width: 700, height: 500 } },
  ];

  let eventCb = null;
  let nextSigSeq = 0;
  const queuedSignals = [];
  let monitorGen = 1;
  let failNextObserveCapture = false;
  let slowActionGate = null;
  let sharedClickInterruptNext = false;
  let sharedClickListenerFaultNext = false;
  let visPollCount = 0;

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: ReviewMockWin,
    screen: dualScreen,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 250,
    preemptStopGraceMs: 250,
    windowFrameTrackIntervalMs: 30,
    humanReleaseIdleMs: 50,
    defaultPostActionObserveAfterMs: 0,
    settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
    backendOverride: ({ onEvent }) => {
      eventCb = onEvent;
      return {
        platform: "darwin",
        hasNativeHelper: () => true,
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true },
          screenRecording: { granted: true },
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
          controlEpoch: 1,
          cooldownRemainingMs: 0,
          foregroundWindow: { pid: 9999, app_name: "FlopsDesktop", window_id: 9999 },
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 9999, app_name: "FlopsDesktop", window_id: 9999 }),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        clickMouse: async () => {
          if (sharedClickListenerFaultNext) {
            sharedClickListenerFaultNext = false;
            return { ok: false, errorCode: "input_listener_unavailable", error: "listener lost" };
          }
          if (sharedClickInterruptNext) {
            sharedClickInterruptNext = false;
            return { ok: false, errorCode: "interrupted_by_user", error: "user moved mouse" };
          }
          return { ok: true };
        },
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "6000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0, activateWatch = false } = {}) => {
          if (activateWatch) {
            monitorGen += 1;
            nextSigSeq = 0;
            queuedSignals.length = 0;
          }
          return {
            ok: true,
            monitorGen,
            nextSeq: nextSigSeq,
            overflowed: false,
            monitorGenMismatch: false,
            signals: queuedSignals.filter((s) => s.seq > afterSeq),
          };
        },
        listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, filteredSensitiveCount: 0, windows: winList }),
        queryWindowsVisibility: async ({ targets }) => {
          visPollCount += 1;
          return {
            ok: true,
            windows: targets.map((t) => {
              const w = winList.find((x) => x.pid === t.pid && x.window_id === t.windowId);
              return { pid: w.pid, window_id: w.window_id, exists: true, visible_on_screen: true, visibility_reason: "visible", bounds: w.bounds };
            }),
          };
        },
        captureWindow: async (p) => {
          if (failNextObserveCapture) {
            return { ok: false, errorCode: "capture_failed", error: "simulated capture failure" };
          }
          return { ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 700, logical_height: 500 };
        },
        inspectWindowAxTree: async (p) => {
          if (failNextObserveCapture) {
            return { ok: false, errorCode: "ax_tree_unavailable", error: "simulated ax failure" };
          }
          const w = winList.find((x) => x.window_id === p.windowNumber);
          return {
            ok: true,
            pid: p.pid,
            window_id: p.windowNumber,
            window_title: w.title,
            window_bounds: w.bounds,
            window_visible_on_screen: true,
            window_visibility_reason: "visible",
            direct_ui_capable: true,
            nodes: [{
              path: [0], depth: 1, role: "AXButton", identifier: `btn-${p.windowNumber}`, title: "Run",
              enabled: true, focused: false, secure: false,
              frame: { x: 20, y: 20, screen_x: w.bounds.x + 20, screen_y: w.bounds.y + 20, width: 80, height: 30, visible_on_screen: true, visibility_reason: "visible" },
              supported_actions: ["press"],
            }],
          };
        },
        performScopedAxAction: async (p) => {
          if (slowActionGate) {
            await slowActionGate;
          }
          const w = winList.find((x) => x.window_id === p.windowNumber);
          return {
            ok: true, dispatched: true, changed: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false,
            pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: w.bounds.x + 50, screenY: w.bounds.y + 35, width: 80, height: 30 },
          };
        },
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
        destroy: () => {},
      };
    },
  });

  const ownerA = { account_id: "acct_rev", conversation_id: "conv_rev_A" };
  const ownerB = { account_id: "acct_rev", conversation_id: "conv_rev_B" };
  const emitClickOn = (pid, windowId) => {
    nextSigSeq += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      hitWindow: { pid, window_id: windowId, valid: true },
      fgWindow: { pid, window_id: windowId, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch: nextSigSeq + 1 });
  };

  try {
    // ------------------------------------------------------------------------
    // BLOCKER 1A & 1B: paused_for_human -> window_observe(allow_for_binding)
    // fails (capture/AX error) OR times out (human_input_still_active)
    // -> MUST immediately clear blue border & stop_only HUD (zero leak)!
    // ------------------------------------------------------------------------
    const bA = await ctrl.execCommand("bind_window", { pid: 8601, window_id: 9601 }, { sessionOwner: ownerA });
    assert.equal(bA.ok, true);
    const vis1 = "1".repeat(32);
    const obsA1 = await ctrl.execCommand("window_observe", { binding_id: bA.binding_id }, { sessionOwner: ownerA, runId: "r1", computerUseVisualId: vis1 });
    assert.equal(obsA1.ok, true);

    // Pause A with genuine human click; end Round 1 (amber paused border preserved)
    emitClickOn(8601, 9601);
    await new Promise((r) => setTimeout(r, 25));
    ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r1", computer_use_visual_id: vis1 });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA.binding_id)?.phase, "paused");

    // 1A: Round 2 calls allow_for_binding observe and capture/AX fails
    failNextObserveCapture = true;
    const vis2 = "2".repeat(32);
    const failObs = await ctrl.execCommand("window_observe", {
      binding_id: bA.binding_id,
      collaboration_decision: "allow_for_binding",
    }, { sessionOwner: ownerA, runId: "r2", computerUseVisualId: vis2 });
    failNextObserveCapture = false;
    assert.equal(failObs.ok, false);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Failed allow_for_binding observe MUST NOT leave blue border");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "Failed allow_for_binding observe MUST NOT leave stop_only HUD");
    ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r2", computer_use_visual_id: vis2 });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);

    // Reset back to active -> pause A again for 1B (wait_for_human_release timeout)
    await ctrl.execCommand("unbind_window", { binding_id: bA.binding_id }, { sessionOwner: ownerA });
    const bA2 = await ctrl.execCommand("bind_window", { pid: 8601, window_id: 9601 }, { sessionOwner: ownerA });
    const vis1b = "3".repeat(32);
    await ctrl.execCommand("window_observe", { binding_id: bA2.binding_id }, { sessionOwner: ownerA, runId: "r1b", computerUseVisualId: vis1b });
    emitClickOn(8601, 9601);
    await new Promise((r) => setTimeout(r, 25));
    ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r1b", computer_use_visual_id: vis1b });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === bA2.binding_id)?.phase, "paused");

    // 1B: Round 2b calls allow_for_binding + wait_for_human_release while user keeps clicking -> human_input_still_active
    const vis2b = "4".repeat(32);
    emitClickOn(8601, 9601);
    await new Promise((r) => setTimeout(r, 10));
    const clicker = setInterval(() => emitClickOn(8601, 9601), 15);
    let timeoutObs;
    try {
      timeoutObs = await ctrl.execCommand("window_observe", {
        binding_id: bA2.binding_id,
        collaboration_decision: "allow_for_binding",
        wait_for_human_release: true,
        wait_timeout_ms: 60,
      }, { sessionOwner: ownerA, runId: "r2b", computerUseVisualId: vis2b });
    } finally {
      clearInterval(clicker);
    }
    assert.equal(timeoutObs.ok, false);
    assert.equal(timeoutObs.errorCode, "human_input_still_active");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Timed-out allow_for_binding observe MUST NOT leave blue border");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "Timed-out allow_for_binding observe MUST NOT leave stop_only HUD");
    ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r2b", computer_use_visual_id: vis2b });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);

    // ------------------------------------------------------------------------
    // BLOCKER 3: Slow window_action hits JS watchdog timeout -> POST /visual-clear
    // clears border -> late native promise resolves -> MUST NOT resurrect border or HUD!
    // ------------------------------------------------------------------------
    await new Promise((r) => setTimeout(r, 70)); // let humanYieldUntilMs settle
    const vis3 = "5".repeat(32);
    const obsReady = await ctrl.execCommand("window_observe", { binding_id: bA2.binding_id }, { sessionOwner: ownerA, runId: "r3", computerUseVisualId: vis3 });
    assert.equal(obsReady.ok, true);
    assert.equal(obsReady.human_control_state, "collaborating");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1);

    let releaseSlowAction;
    slowActionGate = new Promise((r) => { releaseSlowAction = r; });
    const timedOutAct = await ctrl.execCommand("window_action", {
      binding_id: bA2.binding_id,
      expected_session_frame_generation: obsReady.session_frame_generation,
      element_ref: obsReady.ui_tree.nodes[0].element_ref,
      action: "press",
      timeout_ms: 100,
    }, { sessionOwner: ownerA, runId: "r3", computerUseVisualId: vis3 });
    assert.equal(timedOutAct.ok, false);
    assert.equal(timedOutAct.errorCode, "outcome_unknown");

    // Round ends -> visual-clear extinguishes blue border immediately
    const clr3 = ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r3", computer_use_visual_id: vis3 });
    assert.equal(clr3.ok, true);
    assert.equal(clr3.cleared, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);

    // Late native drain completes AFTER visual-clear -> MUST NOT resurrect blue border or HUD!
    releaseSlowAction();
    slowActionGate = null;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Late native drain after visual_clear MUST NOT resurrect blue border");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "Late native drain after visual_clear MUST NOT resurrect HUD");

    // ------------------------------------------------------------------------
    // BLOCKER 4: Cross-conversation shared_hardware interrupted_by_user
    // MUST NOT wipe independent window A's visual hold!
    // ------------------------------------------------------------------------
    const vis4A = "6".repeat(32);
    const vis4B = "7".repeat(32);
    const obs4A = await ctrl.execCommand("window_observe", { binding_id: bA2.binding_id }, { sessionOwner: ownerA, runId: "r4A", computerUseVisualId: vis4A });
    assert.equal(obs4A.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1);

    sharedClickInterruptNext = true;
    const sharedRes = await ctrl.execCommand("mouse_click", {
      display_id: "1", x: 300, y: 200, control_mode: "shared_hardware",
    }, { sessionOwner: ownerB, runId: "r4B", computerUseVisualId: vis4B });
    assert.equal(sharedRes.ok, false);
    assert.equal(sharedRes.errorCode, "interrupted_by_user");

    // Conv A finishes its round -> POST /visual-clear MUST still find & clear Conv A's blue border!
    const clr4A = ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r4A", computer_use_visual_id: vis4A });
    assert.equal(clr4A.ok, true);
    assert.equal(clr4A.cleared, true, "Conv B interrupted_by_user MUST NOT have wiped Conv A's independent visual hold");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Conv A blue border MUST clear cleanly at round end");

    // ------------------------------------------------------------------------
    // BLOCKER 2: WS disconnect global cancel (cancelActiveInput("", "ws_disconnected"))
    // MUST immediately clear ALL bound frames, paused bars, secondary HUDs, and tracker!
    // ------------------------------------------------------------------------
    const bB = await ctrl.execCommand("bind_window", { pid: 8602, window_id: 9602 }, { sessionOwner: ownerB });
    assert.equal(bB.ok, true);
    const vis5A = "8".repeat(32);
    const vis5B = "9".repeat(32);
    await ctrl.execCommand("window_observe", { binding_id: bA2.binding_id }, { sessionOwner: ownerA, runId: "r5A", computerUseVisualId: vis5A });
    await ctrl.execCommand("window_observe", { binding_id: bB.binding_id }, { sessionOwner: ownerB, runId: "r5B", computerUseVisualId: vis5B });
    emitClickOn(8602, 9602); // Pause B on Display 2 so paused bar + secondary HUD exist
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 2);
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal().sort(), ["1", "2"]);

    await ctrl.cancelActiveInput("", "ws_disconnected");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "WS disconnect global cancel MUST clear all bound frames immediately");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0, "WS disconnect global cancel MUST destroy all paused bars immediately");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "WS disconnect global cancel MUST hide primary AND secondary HUDs");
    const pollsAfterDisc = visPollCount;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(visPollCount, pollsAfterDisc, "WS disconnect MUST stop windowFrameTracker completely");

    // Replayed POST /visual-clear after reconnect remains clean (0 tracked frames, 0 HUDs)
    ctrl.clearVisualHold({ session_owner: ownerA, run_id: "r5A", computer_use_visual_id: vis5A });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);

    // Bonus sibling: normalizeNativeOutcome input_listener_unavailable also cleans independent frames & secondary HUDs
    const bA3 = await ctrl.execCommand("bind_window", { pid: 8601, window_id: 9601 }, { sessionOwner: ownerA });
    const bB3 = await ctrl.execCommand("bind_window", { pid: 8602, window_id: 9602 }, { sessionOwner: ownerB });
    await ctrl.execCommand("window_observe", { binding_id: bA3.binding_id }, { sessionOwner: ownerA, runId: "r6A", computerUseVisualId: "a".repeat(32) });
    await ctrl.execCommand("window_observe", { binding_id: bB3.binding_id }, { sessionOwner: ownerB, runId: "r6B", computerUseVisualId: "b".repeat(32) });
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 2);
    sharedClickListenerFaultNext = true;
    const faultRes = await ctrl.execCommand("mouse_click", {
      display_id: "1", x: 100, y: 100, control_mode: "shared_hardware",
    }, { sessionOwner: ownerB });
    assert.equal(faultRes.ok, false);
    assert.equal(faultRes.errorCode, "input_listener_unavailable");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "input_listener_unavailable MUST clear all independent frames");
    assert.equal(ctrl.getHudObservationInternal().border_window_visible, false, "input_listener_unavailable MUST hide active border immediately");
    assert.equal(ctrl.getHudObservationInternal().hud_mode, "preempt_grace", "Primary HUD enters one-shot listener-fault stop grace");
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "After listener-fault grace expires, primary and secondary HUDs MUST both hide");
  } finally {
    ctrl.destroy();
  }
});

test("Review 242e52d1 P0 re-verification: in-flight first window_observe/window_action survives mouse_move/other-window click, keeps same-window takeover intact, still invalidates shared screenshot and global cancel", async () => {
  const { createComputerUseController } = require("../main/computerUse");

  const disp1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 957 }, scaleFactor: 2 };
  const screenStub = {
    getPrimaryDisplay: () => disp1,
    getAllDisplays: () => [disp1],
    getCursorScreenPoint: () => ({ x: 500, y: 400 }),
    on: () => {},
    removeListener: () => {},
  };

  class ReverifyMockWin {
    constructor(opts = {}) {
      this._visible = false;
      this._destroyed = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 100, height: opts.height || 100 };
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = () => {};
    }
    loadFile() {
      setImmediate(() => { if (!this._destroyed) this.webContents.emit("did-finish-load"); });
      return Promise.resolve();
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isVisible() { return this._visible; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  }

  const winA = {
    window_id: 9701,
    pid: 8701,
    app_name: "Google Chrome",
    bundle_id: "com.google.Chrome",
    title: "Target Chrome",
    is_on_screen: true,
    bounds: { x: 100, y: 90, width: 700, height: 500 },
  };
  const winList = [winA];

  let eventCb = null;
  let nextSigSeq = 0;
  const queuedSignals = [];
  let monitorGen = 1;
  let controlEpoch = 1;
  let observeGate = null;
  let onObserveEntered = null;
  let actionGate = null;
  let onActionEntered = null;
  let sharedShotGate = null;
  let onSharedShotEntered = null;
  let enabledFlag = true;

  const ctrl = createComputerUseController({
    platform: "darwin",
    BrowserWindow: ReverifyMockWin,
    screen: screenStub,
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    hudAutoHideMs: 250,
    preemptStopGraceMs: 250,
    windowFrameTrackIntervalMs: 30,
    humanReleaseIdleMs: 50,
    defaultPostActionObserveAfterMs: 0,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabledFlag }),
      writeWindowCloseSetting: (patch) => {
        if (patch && typeof patch.computerUseEnabled === "boolean") enabledFlag = patch.computerUseEnabled;
      },
    },
    backendOverride: ({ onEvent }) => {
      eventCb = onEvent;
      return {
        platform: "darwin",
        hasNativeHelper: () => true,
        supportsConcurrentDirectUi: () => true,
        supportsWindowDirectUi: () => true,
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true },
          screenRecording: { granted: true },
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
          controlEpoch,
          cooldownRemainingMs: 0,
          foregroundWindow: { pid: 9999, app_name: "FlopsDesktop", window_id: 8888 },
        }),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 9999, app_name: "FlopsDesktop", window_id: 8888 }),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        captureDisplay: async () => {
          if (typeof onSharedShotEntered === "function") {
            const cb = onSharedShotEntered;
            onSharedShotEntered = null;
            cb();
          }
          if (sharedShotGate) await sharedShotGate;
          return {
            ok: true,
            base64: "iVBORw0KGgo=",
            mime_type: "image/png",
            logical_width: 1512,
            logical_height: 982,
            pixel_width: 1512,
            pixel_height: 982,
            scale_factor: 1,
          };
        },
        readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "7000000000" }),
        setScopedTakeoverWatch: () => ({ ok: true }),
        drainTakeoverSignals: async ({ afterSeq = 0, activateWatch = false } = {}) => {
          if (activateWatch) {
            monitorGen += 1;
            nextSigSeq = 0;
            queuedSignals.length = 0;
          }
          return {
            ok: true,
            monitorGen,
            nextSeq: nextSigSeq,
            overflowed: false,
            monitorGenMismatch: false,
            signals: queuedSignals.filter((s) => s.seq > afterSeq),
          };
        },
        listWindows: async () => ({ ok: true, axTrusted: true, screenRecordingGranted: true, filteredSensitiveCount: 0, windows: winList }),
        queryWindowsVisibility: async ({ targets }) => ({
          ok: true,
          windows: targets.map((t) => ({
            pid: t.pid,
            window_id: t.windowId,
            exists: true,
            visible_on_screen: true,
            visibility_reason: "visible",
            bounds: winA.bounds,
          })),
        }),
        captureWindow: async (p) => {
          if (typeof onObserveEntered === "function") {
            const cb = onObserveEntered;
            onObserveEntered = null;
            cb();
          }
          if (observeGate) await observeGate;
          return { ok: true, base64: "iVBORw0KGgo=", mime_type: "image/png", window_id: p.windowNumber, pid: p.pid, logical_width: 700, logical_height: 500 };
        },
        inspectWindowAxTree: async (p) => ({
          ok: true,
          pid: p.pid,
          window_id: p.windowNumber,
          window_title: winA.title,
          window_bounds: winA.bounds,
          window_visible_on_screen: true,
          window_visibility_reason: "visible",
          direct_ui_capable: true,
          nodes: [{
            path: [0],
            depth: 1,
            role: "AXButton",
            identifier: "btn-submit",
            title: "Submit",
            enabled: true,
            focused: false,
            secure: false,
            frame: { x: 20, y: 20, screen_x: 120, screen_y: 110, width: 80, height: 30, visible_on_screen: true, visibility_reason: "visible" },
            supported_actions: ["press"],
          }],
        }),
        performScopedAxAction: async () => {
          if (typeof onActionEntered === "function") {
            const cb = onActionEntered;
            onActionEntered = null;
            cb();
          }
          if (actionGate) await actionGate;
          return {
            ok: true,
            dispatched: true,
            changed: true,
            outcomeState: "verified",
            sideEffectPossible: true,
            retrySafe: false,
            pointerAnchor: { visibleOnScreen: true, visibilityReason: "visible", screenX: 160, screenY: 125, width: 80, height: 30 },
          };
        },
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
        destroy: () => {},
      };
    },
  });

  const ownerA = { account_id: "acct_p0", conversation_id: "conv_p0_A" };
  const ownerB = { account_id: "acct_p0", conversation_id: "conv_p0_B" };

  const emitMouseMove = () => {
    controlEpoch += 1;
    eventCb({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch });
  };
  const emitClickOn = (pid, windowId) => {
    nextSigSeq += 1;
    controlEpoch += 1;
    queuedSignals.push({
      monitorGen,
      seq: nextSigSeq,
      kind: "mouse_button",
      eventTimeTargetProven: true,
      hitWindow: { pid, window_id: windowId, valid: true },
      fgWindow: { pid, window_id: windowId, valid: true },
    });
    eventCb({ event: "user_preempted", preemptKind: "mouse_button", controlEpoch });
  };

  try {
    // ------------------------------------------------------------------------
    // CASE 1 (ADV_A_MOUSE_MOVE): First window_observe of a round in-flight + casual mouse_move
    // -> blue border & stop_only HUD & visualHold MUST survive; subsequent thinking-phase
    //    human click on bound Chrome MUST transition to paused_for_human + amber paused bar!
    // ------------------------------------------------------------------------
    const b1 = await ctrl.execCommand("bind_window", { pid: 8701, window_id: 9701 }, { sessionOwner: ownerA });
    assert.equal(b1.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "bind_window itself MUST NOT light blue border");

    let releaseObs1;
    observeGate = new Promise((r) => { releaseObs1 = r; });
    const enteredObs1 = new Promise((r) => { onObserveEntered = r; });
    const vis1 = "c".repeat(32);
    const obs1Promise = ctrl.execCommand("window_observe", { binding_id: b1.binding_id }, {
      sessionOwner: ownerA, runId: "p0_r1", computerUseVisualId: vis1,
    });
    await enteredObs1;
    emitMouseMove();
    releaseObs1();
    observeGate = null;

    const obs1 = await obs1Promise;
    assert.equal(obs1.ok, true);
    assert.equal(obs1.window_border.visible_on_screen, true, "mouse_move during first window_observe MUST NOT extinguish blue border");
    assert.notEqual(obs1.window_border.visibility_reason, "cleared");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), ["1"], "stop_only HUD MUST stay lit after first window_observe + mouse_move");

    // Thinking phase (no op in-flight): genuine human click on bound window MUST pause!
    emitClickOn(8701, 9701);
    await new Promise((r) => setTimeout(r, 30));
    const frameAfterTakeover1 = ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === b1.binding_id);
    assert.equal(frameAfterTakeover1?.phase, "paused", "Thinking-phase human click on bound window MUST turn frame amber/paused");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1, "Thinking-phase human click MUST show amber paused bar");

    // End Round 1: amber paused border & paused bar MUST remain preserved
    const clr1 = ctrl.clearVisualHold({ session_owner: ownerA, run_id: "p0_r1", computer_use_visual_id: vis1 });
    assert.equal(clr1.ok, true);
    assert.equal(clr1.cleared, true, "visualHold MUST have been acquired and then released at round end");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === b1.binding_id)?.phase, "paused");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1);
    await ctrl.execCommand("unbind_window", { binding_id: b1.binding_id }, { sessionOwner: ownerA });

    // ------------------------------------------------------------------------
    // CASE 2 (ADV_A_OTHER_WINDOW_CLICK): First window_observe in-flight + clicking Flops chat (9999/8888)
    // -> blue border & visualHold survive, binding stays active (NOT paused by other window!),
    //    then round-end visual-clear cleanly extinguishes blue border; on next round, thinking-phase
    //    same-window click STILL triggers paused_for_human!
    // ------------------------------------------------------------------------
    const b2 = await ctrl.execCommand("bind_window", { pid: 8701, window_id: 9701 }, { sessionOwner: ownerA });
    assert.equal(b2.ok, true);

    let releaseObs2;
    observeGate = new Promise((r) => { releaseObs2 = r; });
    const enteredObs2 = new Promise((r) => { onObserveEntered = r; });
    const vis2 = "d".repeat(32);
    const obs2Promise = ctrl.execCommand("window_observe", { binding_id: b2.binding_id }, {
      sessionOwner: ownerA, runId: "p0_r2", computerUseVisualId: vis2,
    });
    await enteredObs2;
    emitClickOn(9999, 8888); // Click Flops chat window while Chrome observe is in-flight
    await new Promise((r) => setTimeout(r, 20));
    releaseObs2();
    observeGate = null;

    const obs2 = await obs2Promise;
    assert.equal(obs2.ok, true);
    assert.equal(obs2.human_control_state, "active", "Other-window click MUST NOT pause bound Chrome");
    assert.equal(obs2.window_border.visible_on_screen, true, "Other-window click during first window_observe MUST NOT extinguish blue border");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), ["1"]);
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 0);

    // End Round 2 -> blue border clears cleanly
    const clr2 = ctrl.clearVisualHold({ session_owner: ownerA, run_id: "p0_r2", computer_use_visual_id: vis2 });
    assert.equal(clr2.ok, true);
    assert.equal(clr2.cleared, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);

    // ------------------------------------------------------------------------
    // CASE 3: New round's FIRST window_action (reusing valid session_frame_generation) in-flight
    // + casual mouse_move & other-window click -> blue border & hold survive, and subsequent
    // thinking-phase same-window click pauses to paused_for_human!
    // ------------------------------------------------------------------------
    let releaseAct3;
    actionGate = new Promise((r) => { releaseAct3 = r; });
    const enteredAct3 = new Promise((r) => { onActionEntered = r; });
    const vis3 = "e".repeat(32);
    const act3Promise = ctrl.execCommand("window_action", {
      binding_id: b2.binding_id,
      expected_session_frame_generation: obs2.session_frame_generation,
      element_ref: obs2.ui_tree.nodes[0].element_ref,
      action: "press",
    }, { sessionOwner: ownerA, runId: "p0_r3", computerUseVisualId: vis3 });
    await enteredAct3;
    emitMouseMove();
    emitClickOn(9999, 8888);
    await new Promise((r) => setTimeout(r, 20));
    releaseAct3();
    actionGate = null;

    const act3 = await act3Promise;
    assert.equal(act3.ok, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1, "First window_action in-flight + mouse_move/other-window click MUST keep blue border");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), ["1"]);

    // Subsequent human click on bound window during thinking MUST pause!
    emitClickOn(8701, 9701);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctrl.getWindowFramesSnapshotInternal().frames.find((f) => f.binding_id === b2.binding_id)?.phase, "paused");
    assert.equal(ctrl.getPausedBarSnapshotInternal().length, 1);
    ctrl.clearVisualHold({ session_owner: ownerA, run_id: "p0_r3", computer_use_visual_id: vis3 });
    await ctrl.execCommand("unbind_window", { binding_id: b2.binding_id }, { sessionOwner: ownerA });

    // ------------------------------------------------------------------------
    // CASE 4: Concurrent shared-hardware screenshot (Conv B) + independent window_observe (Conv A)
    // both in-flight when user_preempted fires -> Conv B's shared fullscreen hold MUST be invalidated,
    // while Conv A's independent blue border & hold MUST survive!
    // ------------------------------------------------------------------------
    const b4 = await ctrl.execCommand("bind_window", { pid: 8701, window_id: 9701 }, { sessionOwner: ownerA });
    assert.equal(b4.ok, true);

    let releaseObs4;
    observeGate = new Promise((r) => { releaseObs4 = r; });
    const enteredObs4 = new Promise((r) => { onObserveEntered = r; });
    let releaseShot4;
    sharedShotGate = new Promise((r) => { releaseShot4 = r; });
    const enteredShot4 = new Promise((r) => { onSharedShotEntered = r; });

    const vis4A = "f".repeat(32);
    const vis4B = "1".repeat(31) + "a";
    const obs4Promise = ctrl.execCommand("window_observe", { binding_id: b4.binding_id }, {
      sessionOwner: ownerA, runId: "p0_r4A", computerUseVisualId: vis4A,
    });
    const shot4Promise = ctrl.execCommand("screenshot", {
      display_id: "1", control_mode: "shared_hardware",
    }, { sessionOwner: ownerB, runId: "p0_r4B", computerUseVisualId: vis4B });

    await Promise.all([enteredObs4, enteredShot4]);
    emitMouseMove(); // Preempts shared screenshot (visualEpoch += 1) WITHOUT bumping independentVisualEpoch!
    releaseShot4();
    sharedShotGate = null;
    releaseObs4();
    observeGate = null;

    const [obs4, shot4] = await Promise.all([obs4Promise, shot4Promise]);
    assert.equal(obs4.ok, true);
    assert.equal(shot4.ok, true);
    assert.equal(obs4.window_border.visible_on_screen, true, "Conv A independent blue border MUST survive");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1);
    assert.notEqual(ctrl.getHudObservationInternal().border_mode, "fullscreen", "Preempted shared screenshot MUST NOT light fullscreen border");

    // Verify Conv B's shared visualHold was NOT acquired (already invalidated by user_preempted),
    // while Conv A's independent visualHold WAS acquired and clears cleanly at round end!
    const clr4B = ctrl.clearVisualHold({ session_owner: ownerB, run_id: "p0_r4B", computer_use_visual_id: vis4B });
    assert.equal(clr4B.cleared, false, "Preempted shared screenshot MUST NOT hold a shared visualHold");
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 1, "Clearing Conv B MUST NOT touch Conv A");
    const clr4A = ctrl.clearVisualHold({ session_owner: ownerA, run_id: "p0_r4A", computer_use_visual_id: vis4A });
    assert.equal(clr4A.cleared, true);
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0);
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), []);

    // ------------------------------------------------------------------------
    // CASE 5: Global cancel mid-window_observe (ws_disconnected) STILL bumps independentVisualEpoch
    // so late-resolving window_observe MUST NOT resurrect an orphan blue border or HUD!
    // ------------------------------------------------------------------------
    let releaseObs5;
    observeGate = new Promise((r) => { releaseObs5 = r; });
    const enteredObs5 = new Promise((r) => { onObserveEntered = r; });
    const vis5 = "2".repeat(31) + "b";
    const obs5Promise = ctrl.execCommand("window_observe", { binding_id: b4.binding_id }, {
      sessionOwner: ownerA, runId: "p0_r5", computerUseVisualId: vis5,
    });
    await enteredObs5;
    await ctrl.cancelActiveInput("", "ws_disconnected");
    releaseObs5();
    observeGate = null;
    await obs5Promise;
    assert.equal(ctrl.getWindowFramesSnapshotInternal().tracked_frame_count, 0, "Global cancel mid-window_observe MUST block stale blue border");
    assert.deepEqual(ctrl.getActiveHudDisplaysInternal(), [], "Global cancel mid-window_observe MUST block stale HUD");
  } finally {
    ctrl.destroy();
  }
});






