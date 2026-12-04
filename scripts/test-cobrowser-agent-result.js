const assert = require("node:assert/strict");
const { agentBrowserResult } = require("../main/cobrowserAgentResult");

const tabs = [{ id: "device-mac:win-1", url: "https://example.test" }];
const result = agentBrowserResult({
  ok: true,
  tabs,
  consumedNewtabIds: Array.from({ length: 500 }, (_, i) => `newtab-${i.toString(16).padStart(16, "0")}`),
});

assert.equal(Object.hasOwn(result, "consumedNewtabIds"), false);
assert.equal(result.tabs, tabs, "sanitizing the receipt must not alter actual tabs");
assert.equal(agentBrowserResult(null), null);
console.log("PASS: Agent browser receipts omit the local consumption ledger without changing tabs");
