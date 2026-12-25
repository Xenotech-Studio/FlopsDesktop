"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  compareSemver,
  readBundledCoreVersion,
  decideStaleCoreUpgrade,
} = require("../main/coreUpgradePolicy");

test("compareSemver compares 3-part versions strictly", () => {
  assert.equal(compareSemver("0.2.67", "0.2.69"), -1);
  assert.equal(compareSemver("0.2.69", "0.2.69"), 0);
  assert.equal(compareSemver("0.2.70", "0.2.69"), 1);
  assert.equal(compareSemver("0.2.67", "bad"), null);
});

test("packaged Desktop upgrades strictly older idle Core (e.g. 0.6.0 Core 0.2.67 -> 0.2.69)", () => {
  const d = decideStaleCoreUpgrade({
    isPackaged: true,
    bundledCoreVersion: "0.2.69",
    health: { ok: true, pid: 1234, launcher: "desktop-packaged", core_version: "0.2.67" },
    runtimeInfo: { ok: true, core_version: "0.2.67", executor_running_tasks_count: 0 },
  });
  assert.equal(d.shouldRestart, true);
  assert.equal(d.reason, "stale_idle_core");
});

test("never interrupts older Core when running tasks > 0 or unknown", () => {
  const busy = decideStaleCoreUpgrade({
    isPackaged: true,
    bundledCoreVersion: "0.2.69",
    health: { ok: true, pid: 1234, launcher: "desktop-packaged", core_version: "0.2.67" },
    runtimeInfo: { ok: true, core_version: "0.2.67", executor_running_tasks_count: 2 },
  });
  assert.equal(busy.shouldRestart, false);
  assert.equal(busy.reason, "tasks_active");

  const unknown = decideStaleCoreUpgrade({
    isPackaged: true,
    bundledCoreVersion: "0.2.69",
    health: { ok: true, pid: 1234, launcher: "desktop-packaged", core_version: "0.2.67" },
    runtimeInfo: { ok: true, core_version: "0.2.67" },
  });
  assert.equal(unknown.shouldRestart, false);
  assert.equal(unknown.reason, "running_tasks_unknown");

  const unavailable = decideStaleCoreUpgrade({
    isPackaged: true,
    bundledCoreVersion: "0.2.69",
    health: { ok: true, pid: 1234, launcher: "desktop-packaged", core_version: "0.2.67" },
    runtimeInfo: null,
  });
  assert.equal(unavailable.shouldRestart, false);
  assert.equal(unavailable.reason, "runtime_info_unavailable");
});

test("never restarts in dev mode, never touches desktop-dev Core, and never downgrades newer Core", () => {
  assert.equal(
    decideStaleCoreUpgrade({
      isPackaged: false,
      bundledCoreVersion: "0.2.69",
      health: { ok: true, launcher: "desktop-packaged", core_version: "0.2.67" },
      runtimeInfo: { ok: true, core_version: "0.2.67", executor_running_tasks_count: 0 },
    }).reason,
    "not_packaged",
  );
  assert.equal(
    decideStaleCoreUpgrade({
      isPackaged: true,
      bundledCoreVersion: "0.2.69",
      health: { ok: true, launcher: "desktop-dev", core_version: "0.2.67" },
      runtimeInfo: { ok: true, core_version: "0.2.67", executor_running_tasks_count: 0 },
    }).reason,
    "dev_core_preserved",
  );
  assert.equal(
    decideStaleCoreUpgrade({
      isPackaged: true,
      bundledCoreVersion: "0.2.69",
      health: { ok: true, launcher: "cli", core_version: "0.2.70" },
      runtimeInfo: { ok: true, core_version: "0.2.70", executor_running_tasks_count: 0 },
    }).reason,
    "up_to_date",
  );
});

test("readBundledCoreVersion parses valid bundled-manifest.json and rejects malformed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-manifest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readBundledCoreVersion(dir), null);
  fs.writeFileSync(path.join(dir, "bundled-manifest.json"), JSON.stringify({ bundled_core_version: "0.2.69" }));
  assert.equal(readBundledCoreVersion(dir), "0.2.69");
});
