"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const {
  PE_MACHINE,
  buildWindowsComputerUse,
  readPeMachine,
} = require("../scripts/build-windows-computer-use.cjs");
const { buildWindowsSystemVolume } = require("../scripts/build-windows-system-volume.cjs");
const {
  resolveWindowsHelperPath,
  createWindowsComputerUseBackend,
} = require("../main/computerUseWindows");
const { createComputerUseController } = require("../main/computerUse");

function writeMinimalPe(filePath, machine) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x40, 0x3c);
  buf[0x40] = 0x50; // 'P'
  buf[0x41] = 0x45; // 'E'
  buf.writeUInt16LE(machine, 0x44);
  fs.writeFileSync(filePath, buf);
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body || "{}") });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
  });
}

test("buildWindowsComputerUse builds native ARM64 PE via MSVC ARM64 toolchain and verifies PE machine", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-cu-arm64-build-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vsInstall = "C:\\Program Files\\Microsoft Visual Studio\\2022\\BuildTools";
  const vswhere = "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe";
  const vcvarsAll = `${vsInstall}\\VC\\Auxiliary\\Build\\vcvarsall.bat`;
  const vcvarsCalls = [];
  let clArgs = null;

  const result = buildWindowsComputerUse("arm64", {
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    outDir: dir,
    existsSyncFn: (p) => p === vswhere || p === vcvarsAll,
    execFileSyncFn: (cmd, args, opts) => {
      if (cmd === vswhere) {
        assert.ok(args.includes("Microsoft.VisualStudio.Component.VC.Tools.ARM64"));
        return vsInstall + "\r\n";
      }
      assert.equal(cmd, "cl.exe");
      assert.ok(args.includes("/MT"));
      assert.ok(args.includes("user32.lib"));
      assert.ok(args.includes("ole32.lib"));
      assert.equal(opts.env.VSCMD_ARG_TGT_ARCH, "arm64");
      clArgs = args;
      const feArg = args.find((a) => a.startsWith("/Fe:"));
      writeMinimalPe(feArg.slice(4), PE_MACHINE.arm64);
      return "";
    },
    execSyncFn: (cmd) => {
      vcvarsCalls.push(cmd);
      if (cmd.includes('" arm64 ')) throw new Error("native arm64 host compiler missing");
      return "INCLUDE=C:\\VS\\include\r\nPATH=C:\\VS\\bin\\Hostx64\\arm64\r\nVSCMD_ARG_TGT_ARCH=arm64\r\n";
    },
  });

  assert.equal(result.built, true);
  assert.equal(result.arch, "arm64");
  assert.equal(result.degraded, false);
  assert.equal(vcvarsCalls.length, 2);
  assert.ok(clArgs);
  assert.equal(readPeMachine(path.join(dir, "computer-use.exe")), PE_MACHINE.arm64);
});

test("buildWindowsComputerUse rejects PE arch mismatch, preserves existing user binaries, and keeps x64 strict", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-cu-arm64-safe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) PE mismatch on fresh build rejects and leaves no published exe or staging exe
  assert.throws(
    () => buildWindowsComputerUse("arm64", {
      platform: "win32",
      env: { INCLUDE: "C:\\VS\\include", VSCMD_ARG_TGT_ARCH: "arm64" },
      outDir: dir,
      execFileSyncFn: (_cmd, args) => {
        const feArg = args.find((a) => a.startsWith("/Fe:"));
        writeMinimalPe(feArg.slice(4), PE_MACHINE.x64);
        return "";
      },
    }),
    /PE architecture mismatch for arm64/,
  );
  assert.deepEqual(fs.readdirSync(dir), []);

  // 2) Dev degradation without toolchain when no binary exists
  const warnings = [];
  const degraded = buildWindowsComputerUse("arm64", {
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    outDir: dir,
    existsSyncFn: (p) => p === path.join(dir, "computer-use.exe") && fs.existsSync(p),
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(degraded.built, false);
  assert.equal(degraded.degraded, true);
  assert.equal(warnings.length, 1);

  // 3) Existing valid ARM64 binary is reused and never deleted when toolchain is missing
  const existingExe = path.join(dir, "computer-use.exe");
  writeMinimalPe(existingExe, PE_MACHINE.arm64);
  const reused = buildWindowsComputerUse("arm64", {
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    outDir: dir,
    existsSyncFn: (p) => p === existingExe && fs.existsSync(p),
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(reused.built, false);
  assert.equal(reused.reused, true);
  assert.equal(reused.degraded, false);
  assert.equal(fs.existsSync(existingExe), true);

  // 4) Existing mismatched x64 binary in arm64 slot is NOT deleted, and build reports mismatch degradation
  writeMinimalPe(existingExe, PE_MACHINE.x64);
  const mismatch = buildWindowsComputerUse("arm64", {
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    outDir: dir,
    existsSyncFn: (p) => p === existingExe && fs.existsSync(p),
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(mismatch.built, false);
  assert.equal(mismatch.degraded, true);
  assert.equal(mismatch.existingMismatch, true);
  assert.equal(fs.existsSync(existingExe), true, "existing user binary must never be deleted");

  // 5) Strict arm64 and x64 builds both fail clearly when toolchain is absent; unsupported arch throws
  assert.throws(
    () => buildWindowsComputerUse("arm64", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      outDir: dir,
      strict: true,
      existsSyncFn: () => false,
    }),
    /Cannot build Windows arm64 computer-use helper/,
  );
  assert.throws(
    () => buildWindowsComputerUse("x64", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      outDir: dir,
      existsSyncFn: () => false,
    }),
    /Cannot build Windows x64 computer-use helper/,
  );
  assert.throws(
    () => buildWindowsComputerUse("ia32", { platform: "win32", outDir: dir }),
    /Unsupported Windows computer-use architecture: ia32/,
  );
});

test("Windows ARM64 helper resolution rejects mismatched PE and never silently falls back to x64", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flops-cu-resolve-arm64-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Only x64 binary present -> arm64 resolution MUST report missing (no silent arch downgrade)
  const x64Path = path.join(root, "native", "computer-use", "bin", "x64", "computer-use.exe");
  writeMinimalPe(x64Path, PE_MACHINE.x64);
  const missingArm = resolveWindowsHelperPath({ appRoot: root, arch: "arm64", platform: "win32" });
  assert.equal(missingArm.exists, false);
  assert.match(missingArm.path, /arm64/);

  // Wrong-arch x64 PE placed inside arm64 slot -> rejected without deleting the file
  const armPath = path.join(root, "native", "computer-use", "bin", "arm64", "computer-use.exe");
  writeMinimalPe(armPath, PE_MACHINE.x64);
  const mismatchArm = resolveWindowsHelperPath({ appRoot: root, arch: "arm64", platform: "win32" });
  assert.equal(mismatchArm.exists, false);
  assert.equal(mismatchArm.mismatch, true);
  assert.equal(fs.existsSync(armPath), true);

  // Real ARM64 PE placed inside arm64 slot -> accepted
  writeMinimalPe(armPath, PE_MACHINE.arm64);
  const okArm = resolveWindowsHelperPath({ appRoot: root, arch: "arm64", platform: "win32" });
  assert.equal(okArm.exists, true);
  assert.equal(okArm.path, armPath);
});

test("Windows ARM64 Computer Use reports unavailable honestly in /health, state snapshot, toggle guard, and Settings UI", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flops-cu-arm64-ctrl-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let storedEnabled = false;
  const fakeScreen = {
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }],
    getPrimaryDisplay: () => ({ id: 1 }),
    on: () => {},
    removeListener: () => {},
  };

  const controller = createComputerUseController({
    app: { isPackaged: false },
    screen: fakeScreen,
    powerMonitor: { on: () => {}, removeListener: () => {} },
    appRoot: root,
    platform: "win32",
    arch: "arm64",
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: storedEnabled }),
      writeWindowCloseSetting: (patch) => {
        if (Object.prototype.hasOwnProperty.call(patch, "computerUseEnabled")) {
          storedEnabled = Boolean(patch.computerUseEnabled);
        }
      },
    },
  });

  const info = await controller.startBridgeServer();
  assert.ok(info && info.url);
  try {
    // 1) Bridge /health returns ok:false so Python Core will NOT advertise executor.computer_use capabilities
    const health = await httpJson(`${info.url}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, false);
    assert.equal(health.body.supported, false);
    assert.equal(health.body.native_available, false);
    assert.equal(health.body.error_code, "native_helper_missing");
    assert.equal(health.body.window_direct_ui_supported, false);

    // 2) Attempting to enable while helper is missing is refused (never falsely flips enabled/ready)
    const enabledResult = controller.setEnabled(true);
    assert.equal(enabledResult, false);
    assert.equal(storedEnabled, false);

    const snap = controller.getStateSnapshot();
    assert.equal(snap.enabled, false);
    assert.equal(snap.ready, false);
    assert.equal(snap.ready_for_screenshot, false);
    assert.equal(snap.ready_for_input, false);
    assert.equal(snap.permissions.nativeAvailable, false);
    assert.equal(snap.permissions.nativeErrorCode, "native_helper_missing");
    assert.match(snap.permissions.nativeError, /Windows arm64/);
  } finally {
    controller.destroy();
  }

  // 3) Settings UI clearly marks missing Windows native helper as unavailable and disables enabling
  const settingsJsx = fs.readFileSync(path.join(__dirname, "../src/components/ComputerUseSettings.jsx"), "utf8");
  assert.match(settingsJsx, /winNativeMissing/);
  assert.match(settingsJsx, /原生助手未就绪/);
  assert.match(settingsJsx, /暂不可用/);
});

test("Windows ARM64 full prestart helper chain succeeds in dev mode without MSVC ARM64", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-arm64-prestart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vol = buildWindowsSystemVolume("arm64", {
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    outDir: path.join(dir, "vol"),
    existsSyncFn: () => false,
    warn: () => {},
  });
  const cu = buildWindowsComputerUse("arm64", {
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    outDir: path.join(dir, "cu"),
    existsSyncFn: () => false,
    warn: () => {},
  });
  assert.equal(vol.degraded, true);
  assert.equal(cu.degraded, true);
  // Backend helper check also degrades cleanly when absent
  const backend = createWindowsComputerUseBackend({ appRoot: dir, arch: "arm64", platform: "win32" });
  assert.equal(backend.hasNativeHelper(), false);
});
