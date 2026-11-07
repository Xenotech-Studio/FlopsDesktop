const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { cleanEnvironment } = require("./python-build-env.js");

test("removes Python/pip/venv injection while retaining compiler environment", () => {
  const env = cleanEnvironment({ Path: "compiler", INCLUDE: "msvc", PYTHONPATH: "torch",
    PythonHome: "global", PIP_TARGET: "global", PIP_USER: "1", VIRTUAL_ENV: "old",
    CONDA_PREFIX: "conda", FLOPS_SERVER_URL: "server" });
  assert.deepEqual(env, { Path: "compiler", INCLUDE: "msvc", FLOPS_SERVER_URL: "server",
    PYTHONNOUSERSITE: "1" });
});

function harness(failInstall = false) {
  const calls = [];
  const exits = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "python-build-env.js"), "utf8"), {
    __dirname, module,
    process: { platform: process.platform, env: { PATH: "host", PYTHONPATH: "polluted" },
      once: (event, fn) => exits.push(fn) },
    require: name => name === "child_process" ? { spawnSync: (command, args, options) => {
      calls.push({ command, args: Array.from(args), env: { ...options.env } });
      return { status: failInstall && args.includes("install") ? 1 : 0 };
    } } : name === "fs" ? { mkdirSync() {}, mkdtempSync: prefix => prefix + "unique", rmSync() {} }
      : require(name),
  });
  return { build: module.exports.createBuildEnvironment, calls, exits };
}

test("creates a fresh venv and installs all requested requirements inside it", () => {
  const { build, calls, exits } = harness();
  const result = build("cli", ["core.txt", "cli.txt"]);
  assert.match(result.python, /unique/);
  assert.equal(exits.length, 1);
  const install = calls.find(call => call.args.includes("install"));
  assert.equal(install.command, result.python);
  assert.ok(install.args.includes("--isolated"));
  assert.ok(install.args.includes("--require-virtualenv"));
  assert.ok(install.args.includes("core.txt") && install.args.includes("cli.txt"));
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
