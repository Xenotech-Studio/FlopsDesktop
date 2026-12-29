"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");

const launcher = require("./checkbox-acceptance/directUiSandboxLauncher");

const MACOS_TARGET_DIR = path.join(__dirname, "checkbox-acceptance", "macos-target");
const PROTOCOL_SWIFT_PATH = path.join(MACOS_TARGET_DIR, "DirectUiSandboxProtocol.swift");
const APPKIT_SWIFT_PATH = path.join(MACOS_TARGET_DIR, "DirectUiSandboxAppKitMain.swift");
const PIPETEST_SWIFT_PATH = path.join(MACOS_TARGET_DIR, "DirectUiSandboxPipeTestMain.swift");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeValidState(overrides = {}) {
  return {
    buttonPressCount: 0,
    checkboxChecked: false,
    checkboxDisabled: false,
    checkboxActionCount: 0,
    textValue: "sandbox-initial-A",
    textValueChangeCount: 0,
    secureFieldPresent: true,
    secureFieldUnmodified: true,
    secureFieldChangeCount: 0,
    secureFieldLength: 34,
    nonControlInputCount: 0,
    lastNonControlInputKind: "none",
    selfBecameFrontmost: false,
    selfBecameActive: false,
    anyWindowBecameKeyOrMain: false,
    clockSource: "darwin_clock_uptime_raw_ns",
    ...overrides,
  };
}

test("1. Static security & multi-control contract of Swift sandbox sources", () => {
  const protoSrc = fs.readFileSync(PROTOCOL_SWIFT_PATH, "utf8");
  const appkitSrc = fs.readFileSync(APPKIT_SWIFT_PATH, "utf8");
  const pipeSrc = fs.readFileSync(PIPETEST_SWIFT_PATH, "utf8");

  // Non-activating, no Resume pollution, normal-level visible ordering
  assert.match(appkitSrc, /override var canBecomeKey: Bool \{ false \}/);
  assert.match(appkitSrc, /override var canBecomeMain: Bool \{ false \}/);
  assert.match(appkitSrc, /app\.setActivationPolicy\(\.accessory\)/);
  assert.match(appkitSrc, /win\.isRestorable = false/);
  assert.match(appkitSrc, /applicationSupportsSecureRestorableState\(_ app: NSApplication\) -> Bool \{\s*return false/);
  assert.match(appkitSrc, /win\.orderFrontRegardless\(\)/);

  // All 4 controls present: Push Button, Checkbox, Editable stock TextField, Secure Password Field
  assert.match(appkitSrc, /btn\.setButtonType\(\.momentaryPushIn\)/);
  assert.match(appkitSrc, /NSButton\(checkboxWithTitle:/);
  assert.match(appkitSrc, /let tf = NSTextField\(frame:/);
  assert.match(appkitSrc, /NSSecureTextField\(/);
  // Regression guard: NEVER override setAccessibilityValue on an NSTextField subclass
  // (AppKit NSAccessibilityEntryPointSetValueForAttribute routes AXValue writes to the subclass
  // whose super resolves to NSResponder's no-op stub, silently dropping AXUIElementSetAttributeValue!).
  assert.doesNotMatch(appkitSrc, /override func setAccessibilityValue/);

  // Zero CGEvent / network / external listeners / arbitrary action commands
  for (const src of [protoSrc, appkitSrc, pipeSrc]) {
    assert.doesNotMatch(src, /CGEventPost|NWListener|CFSocket|URLSession|NSTask/);
  }
  // Real AppKit binary strictly rejects SELFTEST_DOUBLE; pipe selftest strictly requires it
  assert.match(appkitSrc, /guard config\.selftestDoubleRaw == nil else/);
  assert.match(pipeSrc, /guard config\.selftestDoubleFlagSet else/);
  assert.doesNotMatch(pipeSrc, /import AppKit|import Cocoa/);

  // Password plaintext sentinel is NEVER serialized in toDictionary()
  const dictIdx = protoSrc.indexOf("public func toDictionary()");
  assert.ok(dictIdx > 0);
  const dictBlock = protoSrc.slice(dictIdx, dictIdx + 900);
  assert.doesNotMatch(dictBlock, /secureFieldValue|initialSyntheticSecretSentinel|secretValue/);
});

test("2. validateSandboxStateObject enforces strict types and blocks secret plaintext keys", () => {
  assert.equal(launcher.validateSandboxStateObject(makeValidState()).ok, true);
  assert.equal(
    launcher.validateSandboxStateObject(makeValidState({ secureFieldValue: "leak" })).errorCode,
    "forbidden_secret_field_leak",
  );
  assert.equal(
    launcher.validateSandboxStateObject(makeValidState({ password: "leak" })).errorCode,
    "forbidden_secret_field_leak",
  );
  assert.equal(
    launcher.validateSandboxStateObject(makeValidState({ buttonPressCount: true })).errorCode,
    "invalid_state_fields",
  );
  assert.equal(
    launcher.validateSandboxStateObject(makeValidState({ checkboxChecked: 1 })).errorCode,
    "invalid_state_fields",
  );
  assert.equal(
    launcher.validateSandboxStateObject(makeValidState({ selfBecameFrontmost: "false" })).errorCode,
    "invalid_state_fields",
  );
});

test("3. validateSandboxReadyFrame enforces targetKind and strict windowNumber separation", () => {
  const expectedGui = {
    slot: "A",
    sessionId: "a".repeat(32),
    nonce: "b".repeat(32),
    handshakeToken: "c".repeat(32),
    expectedTargetKind: launcher.SANDBOX_TARGET_KIND_APPKIT,
    childPid: 4242,
  };
  const validGuiFrame = {
    protocolVersion: 1,
    type: "target:ready",
    targetKind: launcher.SANDBOX_TARGET_KIND_APPKIT,
    slot: "A",
    sessionId: expectedGui.sessionId,
    nonce: expectedGui.nonce,
    handshakeToken: expectedGui.handshakeToken,
    scenarioId: launcher.SANDBOX_FIXED_SCENARIO_ID,
    pid: 4242,
    windowNumber: 8801,
    state: makeValidState(),
  };
  assert.equal(launcher.validateSandboxReadyFrame(validGuiFrame, expectedGui).ok, true);

  // Reject selftest double impersonating real GUI
  assert.equal(
    launcher.validateSandboxReadyFrame(
      { ...validGuiFrame, targetKind: launcher.SANDBOX_TARGET_KIND_SELFTEST, windowNumber: 0 },
      expectedGui,
    ).errorCode,
    "ready_identity_mismatch",
  );
  // Reject non-positive / boolean / string windowNumber in GUI mode
  assert.equal(
    launcher.validateSandboxReadyFrame({ ...validGuiFrame, windowNumber: 0 }, expectedGui).errorCode,
    "invalid_window_number",
  );
  assert.equal(
    launcher.validateSandboxReadyFrame({ ...validGuiFrame, windowNumber: true }, expectedGui).errorCode,
    "invalid_window_number",
  );
  assert.equal(
    launcher.validateSandboxReadyFrame({ ...validGuiFrame, windowNumber: "8801" }, expectedGui).errorCode,
    "invalid_window_number",
  );
  // Selftest mode strictly requires windowNumber === 0
  const expectedSelftest = { ...expectedGui, expectedTargetKind: launcher.SANDBOX_TARGET_KIND_SELFTEST };
  assert.equal(
    launcher.validateSandboxReadyFrame(
      { ...validGuiFrame, targetKind: launcher.SANDBOX_TARGET_KIND_SELFTEST, windowNumber: 0 },
      expectedSelftest,
    ).ok,
    true,
  );
  assert.equal(
    launcher.validateSandboxReadyFrame(
      { ...validGuiFrame, targetKind: launcher.SANDBOX_TARGET_KIND_SELFTEST, windowNumber: 123 },
      expectedSelftest,
    ).errorCode,
    "invalid_selftest_window_number",
  );
});

test("4. Launcher rejects /tmp binary, symlinks, and non-distinct dual window handles in real mode", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-sandbox-neg-"));
  try {
    const fakeBin = path.join(tmpDir, "fake-bin");
    fs.writeFileSync(fakeBin, "not-a-binary");
    fs.chmodSync(fakeBin, 0o755);

    // /tmp build output rejected
    const buildRes = await launcher.ensureDirectUiSandboxBuiltOnDemand({
      outputDir: tmpDir,
      runSwiftcAsync: async () => { throw new Error("should not run swiftc"); },
    });
    assert.equal(buildRes.ok, false);
    assert.equal(buildRes.errorCode, "untrusted_output_dir");

    // /tmp spawn binary rejected in real GUI mode
    await assert.rejects(
      () => launcher.spawnSandboxSlot({
        slot: "A",
        binaryPath: fakeBin,
        allowSelftestDouble: false,
      }),
      (err) => err && err.errorCode === "untrusted_target_binary",
    );

    // Symlink rejected even in selftest mode
    const linkBin = path.join(tmpDir, "link-bin");
    fs.symlinkSync(fakeBin, linkBin);
    await assert.rejects(
      () => launcher.spawnSandboxSlot({
        slot: "A",
        binaryPath: linkBin,
        allowSelftestDouble: true,
      }),
      (err) => err && err.errorCode === "symlink_substitution_forbidden",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. Mock dual-slot launcher lifecycle: ready -> readAllStates -> shutdownAll (zero GUI)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-sandbox-mock-"));
  try {
    const fakeBin = path.join(tmpDir, "mock-bin");
    fs.writeFileSync(fakeBin, "placeholder");
    fs.chmodSync(fakeBin, 0o755);

    let nextPid = 91000;
    const spawned = [];
    const mockSpawn = (_bin, args, opts) => {
      assert.deepEqual(args, []);
      assert.equal(opts.env.FLOPS_DIRECT_UI_SANDBOX, "1");
      assert.equal(opts.env.FLOPS_SANDBOX_SCENARIO_ID, launcher.SANDBOX_FIXED_SCENARIO_ID);
      assert.equal(opts.env.FLOPS_SANDBOX_SELFTEST_DOUBLE, "1");

      const slot = opts.env.FLOPS_SANDBOX_TARGET_SLOT;
      const pid = nextPid++;
      const child = new EventEmitter();
      child.pid = pid;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      let btnCount = 0;
      child.stdin = {
        write(line) {
          const msg = JSON.parse(line.trim());
          if (msg.type === "target:read-state") {
            btnCount += 1;
            const resp = {
              protocolVersion: 1,
              type: "target:state",
              slot,
              sessionId: opts.env.FLOPS_SANDBOX_SESSION_ID,
              nonce: opts.env.FLOPS_SANDBOX_NONCE,
              reqId: msg.reqId,
              pid,
              state: makeValidState({
                buttonPressCount: btnCount,
                checkboxChecked: slot === "A",
                checkboxActionCount: slot === "A" ? 1 : 0,
                textValue: `updated-${slot}`,
                textValueChangeCount: 1,
              }),
            };
            process.nextTick(() => child.stdout.emit("data", Buffer.from(`${JSON.stringify(resp)}\n`)));
          } else if (msg.type === "target:shutdown") {
            const bye = {
              protocolVersion: 1,
              type: "target:bye",
              slot,
              sessionId: opts.env.FLOPS_SANDBOX_SESSION_ID,
              nonce: opts.env.FLOPS_SANDBOX_NONCE,
              pid,
              reason: msg.reason,
            };
            process.nextTick(() => {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify(bye)}\n`));
              child.emit("exit", 0, null);
            });
          }
        },
        end() {},
      };
      child.kill = () => {};
      spawned.push(child);

      process.nextTick(() => {
        const ready = {
          protocolVersion: 1,
          type: "target:ready",
          targetKind: launcher.SANDBOX_TARGET_KIND_SELFTEST,
          slot,
          sessionId: opts.env.FLOPS_SANDBOX_SESSION_ID,
          nonce: opts.env.FLOPS_SANDBOX_NONCE,
          handshakeToken: opts.env.FLOPS_SANDBOX_HANDSHAKE,
          scenarioId: launcher.SANDBOX_FIXED_SCENARIO_ID,
          pid,
          windowNumber: 0,
          windowTitle: `FlopsDirectUiSandbox-${slot}`,
          windowIdentifier: `flops.sandbox.win.${slot}`,
          controls: {
            button: { identifier: `flops.sandbox.btn.${slot}`, title: `SandboxPushButton${slot}`, role: "AXButton" },
            checkbox: { identifier: `flops.sandbox.cb.${slot}`, title: `SandboxCheckbox${slot}`, role: "AXCheckBox" },
            textField: { identifier: `flops.sandbox.text.${slot}`, title: `SandboxTextField${slot}`, role: "AXTextField" },
            secureField: { identifier: `flops.sandbox.secret.${slot}`, title: `SandboxPasswordField${slot}`, role: "AXSecureTextField" },
          },
          state: makeValidState({ textValue: `sandbox-initial-${slot}` }),
        };
        child.stdout.emit("data", Buffer.from(`${JSON.stringify(ready)}\n`));
      });
      return child;
    };

    const sess = await launcher.launchDirectUiSandboxSession({
      slots: ["A", "B"],
      binaryPath: fakeBin,
      allowSelftestDouble: true,
      spawnImpl: mockSpawn,
    });
    assert.equal(spawned.length, 2);
    const states = await sess.readAllStates();
    assert.equal(states.A.state.buttonPressCount, 1);
    assert.equal(states.A.state.checkboxChecked, true);
    assert.equal(states.A.state.textValue, "updated-A");
    assert.equal(states.A.state.secureFieldUnmodified, true);
    assert.equal(states.B.state.checkboxChecked, false);
    assert.equal(states.B.state.textValue, "updated-B");

    const shut = await sess.shutdownAll("test_done");
    assert.equal(shut.A.ok, true);
    assert.equal(shut.B.ok, true);
    assert.equal(shut.A.bye.reason, "test_done");
    assert.equal(shut.B.bye.reason, "test_done");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("6. Real compiled pure-Foundation CLI pipe selftest (when FLOPS_SANDBOX_SELFTEST_BIN provided)", async () => {
  const selftestBin = process.env.FLOPS_SANDBOX_SELFTEST_BIN || "";
  if (!selftestBin) return;

  // Negative check 1: missing env -> exits 2
  const negNoEnv = spawnSync(selftestBin, [], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  assert.equal(negNoEnv.status, 2);

  // Negative check 2: extra CLI arg -> exits 2
  const validEnv = launcher.buildSandboxEnv({
    slot: "A",
    sessionId: crypto.randomBytes(16).toString("hex"),
    nonce: crypto.randomBytes(16).toString("hex"),
    handshakeToken: crypto.randomBytes(16).toString("hex"),
    userDataDir: "/tmp/flops-sandbox-selftest-neg",
    maxLifetimeMs: 10000,
    allowSelftestDouble: true,
  });
  const negExtraArg = spawnSync(selftestBin, ["--unexpected"], { env: validEnv, encoding: "utf8" });
  assert.equal(negExtraArg.status, 2);

  // Negative check 3: missing FLOPS_SANDBOX_SELFTEST_DOUBLE -> exits 3
  const envNoFlag = { ...validEnv };
  delete envNoFlag.FLOPS_SANDBOX_SELFTEST_DOUBLE;
  const negNoFlag = spawnSync(selftestBin, [], { env: envNoFlag, encoding: "utf8" });
  assert.equal(negNoFlag.status, 3);

  // Positive check: dual-slot A + B real stdin/stdout NDJSON session
  const sess = await launcher.launchDirectUiSandboxSession({
    slots: ["A", "B"],
    binaryPath: selftestBin,
    allowSelftestDouble: true,
    maxLifetimeMs: 15000,
  });
  try {
    const states = await sess.readAllStates(1500);
    assert.equal(states.A.window_title, "FlopsDirectUiSandbox-A");
    assert.equal(states.B.window_title, "FlopsDirectUiSandbox-B");
    assert.equal(states.A.state.textValue, "sandbox-initial-A");
    assert.equal(states.B.state.textValue, "sandbox-initial-B");
    assert.equal(states.A.state.secureFieldPresent, true);
    assert.equal(states.A.state.secureFieldUnmodified, true);
    assert.equal(states.A.state.selfBecameFrontmost, false);
    assert.equal(states.B.state.selfBecameFrontmost, false);

    // Confirm password sentinel string NEVER appears anywhere in serialized states!
    const serialized = JSON.stringify(states);
    assert.equal(serialized.includes("FLOPS_SYNTHETIC_SECRET_SENTINEL"), false);
  } finally {
    const shut = await sess.shutdownAll("pipe_selftest_done", 1000);
    assert.equal(shut.A.ok, true);
    assert.equal(shut.B.ok, true);
    assert.equal(shut.A.bye.reason, "pipe_selftest_done");
    assert.equal(shut.B.bye.reason, "pipe_selftest_done");
  }
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL: ${t.name}`);
      console.error(err);
      process.exitCode = 1;
      break;
    }
  }
  if (!process.exitCode) {
    console.log(`ALL ${passed}/${tests.length} direct-ui-sandbox-target tests PASSED`);
  }
})();
