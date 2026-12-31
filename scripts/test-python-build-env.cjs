const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { cleanEnvironment } = require("./python-build-env.js");

test("removes Python/pip/venv injection while retaining compiler environment", () => {
  const env = cleanEnvironment(
    {
      Path: "compiler",
      INCLUDE: "msvc",
      PYTHONPATH: "torch",
      PythonHome: "global",
      PIP_TARGET: "global",
      PIP_USER: "1",
      VIRTUAL_ENV: "old",
      CONDA_PREFIX: "conda",
      FLOPS_SERVER_URL: "server",
    },
    { platform: "linux", arch: "x64" },
  );
  assert.deepEqual(env, {
    Path: "compiler",
    INCLUDE: "msvc",
    FLOPS_SERVER_URL: "server",
    PYTHONNOUSERSITE: "1",
  });
});

test("macOS defaults MACOSX_DEPLOYMENT_TARGET=12.0 and respects explicit override", () => {
  const armDefault = cleanEnvironment({ PATH: "/usr/bin" }, { platform: "darwin", arch: "arm64" });
  assert.equal(armDefault.MACOSX_DEPLOYMENT_TARGET, "12.0");
  assert.equal(armDefault.CMAKE_OSX_ARCHITECTURES, undefined);
  assert.equal(armDefault.ARCHFLAGS, undefined);

  const explicit = cleanEnvironment(
    { PATH: "/usr/bin", MACOSX_DEPLOYMENT_TARGET: "13.5" },
    { platform: "darwin", arch: "arm64" },
  );
  assert.equal(explicit.MACOSX_DEPLOYMENT_TARGET, "13.5");
});

test("macOS x64 defaults x86_64 compiler architecture flags and respects explicit overrides", () => {
  const x64Default = cleanEnvironment({ PATH: "/usr/bin" }, { platform: "darwin", arch: "x64" });
  assert.equal(x64Default.MACOSX_DEPLOYMENT_TARGET, "12.0");
  assert.equal(x64Default.CMAKE_OSX_ARCHITECTURES, "x86_64");
  assert.equal(x64Default.ARCHFLAGS, "-arch x86_64");

  const x64Explicit = cleanEnvironment(
    {
      PATH: "/usr/bin",
      MACOSX_DEPLOYMENT_TARGET: "11.0",
      CMAKE_OSX_ARCHITECTURES: "x86_64;arm64",
      ARCHFLAGS: "-arch x86_64 -arch arm64",
    },
    { platform: "darwin", arch: "x64" },
  );
  assert.equal(x64Explicit.MACOSX_DEPLOYMENT_TARGET, "11.0");
  assert.equal(x64Explicit.CMAKE_OSX_ARCHITECTURES, "x86_64;arm64");
  assert.equal(x64Explicit.ARCHFLAGS, "-arch x86_64 -arch arm64");
});

function harness(failInstall = false, runtime = { platform: process.platform, arch: process.arch }) {
  const calls = [];
  const exits = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "python-build-env.js"), "utf8"), {
    __dirname, module,
    process: {
      platform: runtime.platform,
      arch: runtime.arch,
      env: { PATH: "host", PYTHONPATH: "polluted" },
      once: (event, fn) => exits.push(fn),
    },
    require: name => name === "child_process" ? { spawnSync: (command, args, options) => {
      calls.push({ command, args: Array.from(args), env: { ...options.env } });
      return { status: failInstall && args.includes("install") ? 1 : 0 };
    } } : name === "fs" ? { mkdirSync() {}, mkdtempSync: prefix => prefix + "unique", rmSync() {} }
      : require(name),
  });
  return { build: module.exports.createBuildEnvironment, calls, exits };
}

test("creates a fresh venv and installs all requested requirements inside it", () => {
  const { build, calls, exits } = harness(false, { platform: "darwin", arch: "x64" });
  const result = build("cli", ["core.txt", "cli.txt"]);
  assert.match(result.python, /unique/);
  assert.equal(exits.length, 1);
  const install = calls.find(call => call.args.includes("install"));
  assert.equal(install.command, result.python);
  assert.ok(install.args.includes("--isolated"));
  assert.ok(install.args.includes("--require-virtualenv"));
  assert.ok(install.args.includes("core.txt") && install.args.includes("cli.txt"));
  assert.equal(install.env.MACOSX_DEPLOYMENT_TARGET, "12.0");
  assert.equal(install.env.CMAKE_OSX_ARCHITECTURES, "x86_64");
  assert.equal(install.env.ARCHFLAGS, "-arch x86_64");
  for (const call of calls) {
    assert.equal(call.args[0], "-I");
    assert.equal(call.env.PYTHONPATH, undefined);
  }
  assert.ok(calls.some(call => call.args.includes("check")));
  assert.ok(calls.at(-1).args.includes("-c"));
});

test("dependency installation failure aborts before collection", () => {
  const { build, calls } = harness(true);
  assert.throws(() => build("runtime", ["core.txt"]), /failed/);
  assert.equal(calls.some(call => call.args.includes("check")), false);
});
