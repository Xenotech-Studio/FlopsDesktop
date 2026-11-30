const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { createAgyLogin } = require("../main/agyLogin");

function fixture(request) {
  const host = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: new EventEmitter(),
  });
  return { host, terminal: createAgyLogin({ getHost: () => host, request }) };
}

test("native AGY terminal starts on demand, exchanges terminal data and closes its own session", async () => {
  const calls = [];
  const { terminal } = fixture(async request => {
    calls.push(request);
    return { ok: true, result: { output: "Zml4dHVyZQ==", written: 3, exit_code: null } };
  });
  assert.deepEqual(calls, []);
  const { ok, id } = await terminal("start");
  assert.equal(ok, true);
  assert.deepEqual(await terminal("start"), { ok: false, error: "login_busy" });
  assert.equal((await terminal("system", { id })).ok, false);
  assert.deepEqual(await terminal("exchange", { id, text: "YWJj", cols: 80, rows: 24 }), {
    ok: true, output: "Zml4dHVyZQ==", written: 3, exitCode: null,
  });
  assert.equal((await terminal("close", { id: "wrong" })).ok, false);
  assert.equal((await terminal("close", { id })).ok, true);
  assert.deepEqual(calls, [
    { op: "coding_agents.login_start_native", login_id: id },
    { op: "coding_agents.login_exchange", login_id: id, text: "YWJj", cols: 80, rows: 24 },
    { op: "coding_agents.login_close", login_id: id },
  ]);
});

test("closing the host during startup reaps only that terminal after startup settles", async () => {
  const calls = [];
  let resolveStart;
  let resolveClose;
  const { host, terminal } = fixture(request => {
    calls.push(request);
    return new Promise(resolve => {
      if (request.op === "coding_agents.login_start_native") resolveStart = resolve;
      else resolveClose = resolve;
    });
  });
  const starting = terminal("start");
  host.emit("hide");
  await Promise.resolve();
  assert.deepEqual(await terminal("start"), { ok: false, error: "login_busy" });
  resolveStart({ ok: true, result: {} });
  assert.equal((await starting).ok, false);
  assert.equal(calls[1].op, "coding_agents.login_close");
  assert.equal(calls[0].login_id, calls[1].login_id);
  resolveClose({ ok: true, result: {} });
});

test("natural exit returns the last output and closes the terminal", async () => {
  const calls = [];
  const { terminal } = fixture(async request => {
    calls.push(request.op);
    return { ok: true, result: { output: "Zml4dHVyZQ==", written: 0, exit_code: 0 } };
  });
  const { id } = await terminal("start");
  assert.deepEqual(await terminal("exchange", { id, text: "", cols: 80, rows: 24 }), {
    ok: true, output: "Zml4dHVyZQ==", written: 0, exitCode: 0,
  });
  assert.deepEqual(calls, ["coding_agents.login_start_native", "coding_agents.login_exchange", "coding_agents.login_close"]);
});
