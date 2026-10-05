/* Run with node; no Electron/session required. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
(async () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/lib/cobrowserRouting.js"), "utf8");
  const { isDefaultPageTab, groupWindowsByExecutor, deriveBrowserTarget } = await import(
    `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  );
  const windows = [
    { window_id: "mac:win-old", executor_id: "mac", url: "flops://newtab" },
    { window_id: "newtab-0123456789abcdef", executor_id: "", special: "newtab", url: "flops://newtab" },
    { window_id: "pc:win-page", executor_id: "pc", url: "https://www.bing.com/search?q=test" },
  ];
  assert.equal(isDefaultPageTab(windows[0]), true, "legacy home URLs have no device ownership");
  assert.equal(isDefaultPageTab(windows[1]), true);
  assert.equal(isDefaultPageTab(windows[2]), false, "search results remain ordinary device-owned pages");
  const grouped = groupWindowsByExecutor(windows);
  assert.deepEqual([...grouped.keys()], ["pc"]);
  const devices = ["mac", "pc"].map((deviceId) => ({ deviceId, online: true, capabilities: ["executor.browser"] }));
  for (const localDeviceId of ["mac", "pc"]) {
    assert.equal(deriveBrowserTarget({ devices, windowsByExecutor: grouped, localDeviceId }).targetId, localDeviceId);
  }
  console.log("PASS: legacy/new default identity, no remote ownership evidence, local rendering on either device");
})().catch((error) => { console.error(error); process.exitCode = 1; });

(async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/lib/cobrowserLocalNewtabs.js'), 'utf8');
  const { localNewtabSnapshot } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const legacy = { ok: true, tabs: [{ id: 'newtab-0123456789abcdef', special: 'newtab' }], activeId: 'newtab-0123456789abcdef' };
  const compatible = localNewtabSnapshot(legacy, 'mac');
  assert.equal(compatible.executorId, 'mac', 'old native IPC must release the readiness gate');
  assert.deepEqual(compatible.consumedNewtabIds, [], 'missing capability must not hide existing home tabs');
  assert.equal(localNewtabSnapshot({ executorId: null, consumedNewtabIds: [] }, 'mac'), null, 'new process waits for identity');
  assert.equal(localNewtabSnapshot({ executorId: 'pc', consumedNewtabIds: ['home'] }, 'mac'), null);
  assert.deepEqual(localNewtabSnapshot({ executorId: 'mac', consumedNewtabIds: ['home'] }, 'mac').consumedNewtabIds, ['home']);
  assert.equal(localNewtabSnapshot({ ok: false }, 'mac'), null, 'failed IPC must not be treated as empty success');
  console.log('PASS: old/new native state compatibility, identity readiness and foreign-state isolation');
})().catch((error) => { console.error(error); process.exitCode = 1; });
