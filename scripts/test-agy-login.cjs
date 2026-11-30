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

test("member bridge preflight failures and in-flight observations reach the terminal", async () => {
  const failed = { state: "unavailable", reason: "probe_timeout", checked_at: 123 };
  const available = { state: "available", reason: "probe_passed", checked_at: 124 };
  const interrupted = { state: "unavailable", reason: "tunnel_disconnected", checked_at: 125 };
  let startResult = { error: "bridge_probe_failed", bridge: failed };
  const { terminal } = fixture(async ({ op }) => ({
    ok: true,
    result: op === "coding_agents.login_start_native" ? startResult
      : { output: "", written: 0, exit_code: null, bridge: interrupted },
  }));
  assert.deepEqual(await terminal("start"), { ok: false, error: "bridge_probe_failed", bridge: failed });
  startResult = { bridge: available };
  const started = await terminal("start");
  assert.deepEqual(started.bridge, available);
  const reply = await terminal("exchange", { id: started.id, text: "", cols: 80, rows: 24 });
  assert.deepEqual(reply.bridge, interrupted);
  await terminal("close", { id: started.id });
});


test("agent-aware start uses a separate operation and never falls back to AGY", async () => {
  const calls = [];
  const { terminal } = fixture(async request => {
    calls.push(request);
    return request.op === "coding_agents.login_start_agent"
      ? { ok: false, error: "unknown_op" }
      : { ok: true, result: {} };
  });
  assert.deepEqual(await terminal("start", { agent_id: "../shell" }), { ok: false, error: "unknown_agent" });
  assert.deepEqual(await terminal("start", { agent_id: "codex" }), { ok: false, error: "unknown_op" });
  assert.equal(calls[0].agent_id, "codex");
  assert.deepEqual(calls.map(request => request.op), ["coding_agents.login_start_agent", "coding_agents.login_close"]);
  assert.equal(calls[0].login_id, calls[1].login_id);
});
