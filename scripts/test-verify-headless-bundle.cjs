const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  parseMachoMinos,
  compareVersionTuple,
  auditMacosMachoBinaries,
  verifyMetadata,
} = require("./verify-headless-bundle.cjs");

test("parseMachoMinos handles LC_BUILD_VERSION and legacy LC_VERSION_MIN_MACOSX", () => {
  const modern = [
    "Load command 9",
    "      cmd LC_BUILD_VERSION",
    "  cmdsize 32",
    " platform 1",
    "    minos 12.0",
    "      sdk 15.5",
  ].join("\n");
  assert.equal(parseMachoMinos(modern), "12.0");

  const legacy = [
    "Load command 8",
    "      cmd LC_VERSION_MIN_MACOSX",
    "  cmdsize 16",
    "  version 10.13",
    "      sdk 10.15",
  ].join("\n");
  assert.equal(parseMachoMinos(legacy), "10.13");
  assert.equal(parseMachoMinos("no load command"), null);
});

test("compareVersionTuple orders semver-like macOS versions accurately", () => {
  assert.equal(compareVersionTuple([10, 15], [12, 0]), -1);
  assert.equal(compareVersionTuple([12, 0], [12, 0]), 0);
  assert.equal(compareVersionTuple([26, 0], [12, 0]), 1);
  assert.equal(compareVersionTuple([27, 0], [12, 0]), 1);
});

function makeFakeMachoBundle(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-verify-gate-test-"));
  const machoHeader = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
  for (const rel of files) {
    const full = path.join(dir, "bin", rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, machoHeader);
  }
  return dir;
}

test("auditMacosMachoBinaries passes when all Mach-O slices and minos are <= 12.0", () => {
  const dir = makeFakeMachoBundle(["flops-core/flops-core", "flops-core/_internal/_ffi.abi3.so"]);
  try {
    const result = auditMacosMachoBinaries(dir, {
      arch: "x64",
      maxMinos: "12.0",
      run: (cmd, args) => {
        if (cmd === "/usr/bin/lipo") return "x86_64\n";
        if (args[3].endsWith("_ffi.abi3.so")) return "cmd LC_BUILD_VERSION\nminos 12.0\n";
        return "cmd LC_VERSION_MIN_MACOSX\nversion 10.15\n";
      },
    });
    assert.equal(result.checked, 2);
    assert.equal(result.expectedSlice, "x86_64");
    assert.deepEqual(result.histogram, { "12.0": 1, "10.15": 1 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auditMacosMachoBinaries rejects Mach-O binaries with minos > 12.0 (e.g. 26.0 / 27.0)", () => {
  const dir = makeFakeMachoBundle(["flops-core/flops-core", "flops-core/_internal/_ffi.abi3.so"]);
  try {
    assert.throws(
      () =>
        auditMacosMachoBinaries(dir, {
          arch: "x64",
          maxMinos: "12.0",
          run: (cmd, args) => {
            if (cmd === "/usr/bin/lipo") return "x86_64\n";
            if (args[3].endsWith("_ffi.abi3.so")) return "cmd LC_BUILD_VERSION\nminos 27.0\n";
            return "cmd LC_BUILD_VERSION\nminos 11.0\n";
          },
        }),
      /minos exceeds macOS 12\.0 limit.*_ffi\.abi3\.so \(minos 27\.0\)/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auditMacosMachoBinaries rejects wrong architecture slice", () => {
  const dir = makeFakeMachoBundle(["flops-core/flops-core"]);
  try {
    assert.throws(
      () =>
        auditMacosMachoBinaries(dir, {
          arch: "x64",
          maxMinos: "12.0",
          run: () => "arm64\n",
        }),
      /Mach-O architecture mismatch \(need x86_64\)/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyMetadata checks CLI, Core, expected_core_version, and changelogs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flops-meta-test-"));
  try {
    const repo = path.join(root, "repo");
    const staged = path.join(root, "staged");
    fs.mkdirSync(path.join(repo, "python_core"), { recursive: true });
    fs.writeFileSync(path.join(repo, "cli_version.txt"), "0.1.81\n");
    fs.writeFileSync(path.join(repo, "python_core", "version.txt"), "0.2.72\n");

    const cliInt = path.join(staged, "bin", "flops-cli", "_internal");
    const coreInt = path.join(staged, "bin", "flops-core", "_internal", "python_core");
    fs.mkdirSync(cliInt, { recursive: true });
    fs.mkdirSync(coreInt, { recursive: true });
    fs.writeFileSync(path.join(cliInt, "cli_version.txt"), "0.1.81\n");
    fs.writeFileSync(path.join(cliInt, "expected_core_version.txt"), "0.2.72\n");
    fs.writeFileSync(path.join(cliInt, "changelog.json"), '[{"version":"0.1.81"}]\n');
    fs.writeFileSync(path.join(coreInt, "version.txt"), "0.2.72\n");
    fs.writeFileSync(path.join(coreInt, "changelog.json"), '[{"version":"0.2.72"}]\n');

    assert.deepEqual(verifyMetadata(staged, repo), { cliVersion: "0.1.81", coreVersion: "0.2.72" });

    fs.writeFileSync(path.join(cliInt, "expected_core_version.txt"), "0.2.71\n");
    assert.throws(() => verifyMetadata(staged, repo), /expected_core_version\.txt mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
