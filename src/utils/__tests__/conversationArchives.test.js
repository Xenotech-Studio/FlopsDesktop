import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createArchiveHttpError,
  createConversationArchiveSync,
  validArchiveFrame,
} from "../conversationArchives.js";

const frame = (ids, seq, epoch = "epoch-1", extra = {}) => ({
  conversation_ids: ids,
  seq,
  epoch,
  ...extra,
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeClient(requestImpl) {
  const states = [];
  const errors = [];
  const sync = createConversationArchiveSync({
    request: requestImpl,
    onChange: (state) => states.push(state),
    onError: (err) => errors.push(err),
  });
  return { sync, states, errors, last: () => states[states.length - 1] };
}

test("validArchiveFrame validates frame shape and rejects malformed frames", () => {
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: 0, epoch: "0" }), true);
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: 2 }), true);
  assert.equal(validArchiveFrame(null), false);
  assert.equal(validArchiveFrame({ conversation_ids: "a", seq: 1 }), false);
  assert.equal(validArchiveFrame({ conversation_ids: [""], seq: 1 }), false);
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: -1 }), false);
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: 1, epoch: "" }), false);
});

test("Option A Non-optimistic invariant: archive and unarchive NEVER change archiveIds before authoritative PUT 200 OK", async () => {
  const unarchDeferred = deferred();
  const archDeferred = deferred();
  let reads = 0;
  const putOps = [];
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      return Promise.resolve(frame(["c-hidden"], 5, "e1"));
    }
    putOps.push(change);
    return change.archived ? archDeferred.promise : unarchDeferred.promise;
  });

  await c.sync.start();
  assert.deepEqual(c.last().archiveIds, ["c-hidden"]);

  const beforeUnarch = c.states.length;
  const pUnarch = c.sync.setArchived("c-hidden", false);
  assert.equal(putOps.length, 1);
  assert.ok(typeof putOps[0].op_id === "string" && putOps[0].op_id.length > 0);
  assert.ok(c.last().busyIds.has("c-hidden"));
  assert.deepEqual(c.last().archiveIds, ["c-hidden"]);
  assert.ok(c.states.slice(beforeUnarch).every((s) => s.archiveIds.includes("c-hidden")));

  unarchDeferred.resolve(frame([], 6, "e1"));
  await pUnarch;
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(c.last().busyIds.size, 0);

  const pArch = c.sync.setArchived("c-active", true);
  assert.deepEqual(c.last().archiveIds, []);
  archDeferred.resolve(frame(["c-active"], 7, "e1"));
  await pArch;
  assert.deepEqual(c.last().archiveIds, ["c-active"]);
  assert.equal(reads, 1);
});

test("First archive transitions epoch 0 -> uuid directly from atomic PUT 200 OK without extra GET", async () => {
  let getCalls = 0;
  const c = makeClient((change) => {
    if (!change) {
      getCalls += 1;
      return Promise.resolve(frame([], 0, "0"));
    }
    return Promise.resolve(frame(["c1"], 1, "uuid-epoch-1"));
  });
  await c.sync.start();
  await c.sync.setArchived("c1", true);
  assert.equal(c.last().epoch, "uuid-epoch-1");
  assert.deepEqual(c.last().archiveIds, ["c1"]);
  assert.equal(getCalls, 1);
});

test("SSE out-of-order, connectionId binding, malformed frame guard, and stale confirm-GET revision fencing", async () => {
  const get1 = deferred();
  const get2 = deferred();
  let getCount = 0;
  const c = makeClient((change) => {
    if (!change) {
      getCount += 1;
      if (getCount === 1) return Promise.resolve(frame(["a", "b"], 5, "e1"));
      if (getCount === 2) return get1.promise;
      return get2.promise;
    }
    return Promise.resolve(frame(["a", "b"], 5, "e1"));
  });

  await c.sync.start();
  c.sync.receive({ conversation_ids: "bad", seq: 1 }, { connectionId: "conn-1" });
  assert.equal(getCount, 1);

  c.sync.receive(frame(["a"], 4, "e1"), { connectionId: "conn-1" });
  assert.equal(getCount, 2);
  assert.equal(c.last().seq, 5);

  c.sync.receive(frame(["a"], 4, "e1"), { connectionId: "conn-1" });
  assert.equal(getCount, 2);

  c.sync.receive(frame(["a", "b", "c"], 6, "e1"), { connectionId: "conn-1" });
  assert.equal(c.last().seq, 6);

  get1.resolve(frame(["a", "b"], 5, "e1"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.last().seq, 6);

  c.sync.receive(frame([], 1, "e2"), { connectionId: "conn-2" });
  assert.equal(getCount, 3);
  get2.resolve(frame(["x"], 2, "e2"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.last().epoch, "e2");
  assert.deepEqual(c.last().archiveIds, ["x"]);
});

test("Cross-device conflict: same-epoch SSE seq=7 negates in-flight PUT seq=6 -> rejects with non-speculative authoritativeConflict", async () => {
  const putDef = deferred();
  const c = makeClient((change) => {
    if (!change) return Promise.resolve(frame(["target"], 5, "e1"));
    return putDef.promise;
  });
  await c.sync.start();

  const p = c.sync.setArchived("target", false);
  c.sync.receive(frame(["target"], 7, "e1"), { connectionId: "conn-1" });
  putDef.resolve(frame([], 6, "e1"));
  await assert.rejects(
    () => p,
    (err) => err.authoritativeConflict === true && err.message.includes("服务端") && !err.message.includes("其他设备"),
  );
  assert.equal(c.last().seq, 7);
  assert.deepEqual(c.last().archiveIds, ["target"]);
});

test("Dropped response / delayed PUT timing proof: timeout marks resultUnknown with ZERO auto-retry, GET ?op_id not_found stays honest, delayed SSE commit auto-resolves, and manual retry reuses SAME op_id without overwriting Device 2", async () => {
  const putCalls = [];
  const getOpIds = [];
  let serverIds = ["target"];
  let serverSeq = 5;
  const appliedOps = new Map();
  let nextPutMode = "timeout";

  const c = makeClient((change, opts = {}) => {
    if (!change) {
      if (opts.opId) getOpIds.push(opts.opId);
      const snap = frame([...serverIds], serverSeq, "e1");
      if (opts.opId) {
        const rec = appliedOps.get(opts.opId);
        snap.op_status = rec
          ? { op_id: opts.opId, status: "applied", ...rec }
          : { op_id: opts.opId, status: "not_found" };
      }
      return Promise.resolve(snap);
    }
    putCalls.push(change);
    if (nextPutMode === "timeout") {
      const err = new Error("Timeout");
      err.name = "TimeoutError";
      return Promise.reject(err);
    }
    if (change.op_id && appliedOps.has(change.op_id)) {
      const rec = appliedOps.get(change.op_id);
      return Promise.resolve(
        frame([...serverIds], serverSeq, "e1", {
          op_status: { op_id: change.op_id, status: "applied", ...rec, replayed: true },
        }),
      );
    }
    if (change.archived) {
      if (!serverIds.includes(change.id)) {
        serverIds = [change.id, ...serverIds];
        serverSeq += 1;
      }
    } else if (serverIds.includes(change.id)) {
      serverIds = serverIds.filter((x) => x !== change.id);
      serverSeq += 1;
    }
    const rec = { conversation_id: change.id, archived: change.archived, epoch: "e1", seq: serverSeq };
    if (change.op_id) appliedOps.set(change.op_id, rec);
    return Promise.resolve(
      frame([...serverIds], serverSeq, "e1", {
        op_status: { op_id: change.op_id, status: "applied", ...rec, replayed: false },
      }),
    );
  });

  await c.sync.start();
  let timeoutErr = null;
  await c.sync.setArchived("target", false).catch((e) => { timeoutErr = e; });
  assert.ok(timeoutErr && timeoutErr.resultUnknown === true && timeoutErr.opId);
  const op1 = timeoutErr.opId;
  assert.equal(putCalls.length, 1);
  assert.deepEqual(c.last().archiveIds, ["target"]);
  assert.ok(c.last().unconfirmedIds.has("target"));

  const check1 = await c.sync.checkUnknownOp("target");
  assert.equal(check1.status, "not_found");
  assert.equal(getOpIds[getOpIds.length - 1], op1);
  assert.equal(putCalls.length, 1);
  assert.ok(c.last().unconfirmedIds.has("target"));

  serverIds = [];
  serverSeq = 6;
  appliedOps.set(op1, { conversation_id: "target", archived: false, epoch: "e1", seq: 6 });
  c.sync.receive(frame([], 6, "e1"), { connectionId: "conn-1" });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(c.last().unconfirmedIds.size, 0);
  assert.equal(putCalls.length, 1);

  nextPutMode = "normal";
  await c.sync.setArchived("target", true);
  nextPutMode = "timeout";
  let err2 = null;
  await c.sync.setArchived("target", false).catch((e) => { err2 = e; });
  const op2 = err2.opId;
  appliedOps.set(op2, { conversation_id: "target", archived: false, epoch: "e1", seq: 8 });
  serverIds = ["target"];
  serverSeq = 9;

  nextPutMode = "normal";
  await assert.rejects(
    () => c.sync.retryUnknownOp("target"),
    (err) => err.authoritativeConflict === true,
  );
  assert.equal(putCalls[putCalls.length - 1].op_id, op2);
  assert.deepEqual(c.last().archiveIds, ["target"]);
  assert.equal(c.last().unconfirmedIds.size, 0);
});

test("Old server degrade, 422 definitive rejection, dismissUnknownOp escape, and dispose isolation", async () => {
  const cOld = makeClient(() => Promise.reject(createArchiveHttpError(404, "Not Found")));
  await cOld.sync.start();
  assert.equal(cOld.last().unsupported, true);
  cOld.sync.receive(frame(["a"], 1, "e1"), { connectionId: "c1" });
  assert.equal(cOld.last().supported, true);

  let mode = "503";
  const cEsc = makeClient((change) => {
    if (!change) return Promise.resolve(frame(["target"], 5, "e1"));
    if (mode === "503") return Promise.reject(createArchiveHttpError(503, "Unavailable"));
    return Promise.reject(createArchiveHttpError(422, "Invalid"));
  });
  await cEsc.sync.start();
  await assert.rejects(() => cEsc.sync.setArchived("target", false), (e) => e.resultUnknown === true);
  assert.ok(cEsc.last().unconfirmedIds.has("target"));

  mode = "422";
  await assert.rejects(() => cEsc.sync.setArchived("other", true), (e) => e.status === 422);
  assert.equal(cEsc.last().unconfirmedIds.has("other"), false);

  cEsc.sync.dismissUnknownOp("target");
  assert.equal(cEsc.last().unconfirmedIds.size, 0);

  let seenSignal = null;
  const d = deferred();
  const cDisp = makeClient((_change, opts) => {
    seenSignal = opts?.signal || null;
    return d.promise;
  });
  const sp = cDisp.sync.start();
  cDisp.sync.dispose();
  assert.equal(seenSignal?.aborted, true);
  d.resolve(frame(["leak"], 10, "e1"));
  await sp;
  assert.equal(cDisp.states.length, 0);
});
