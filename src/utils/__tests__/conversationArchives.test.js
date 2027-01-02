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

const casFrame = (ids, seq, epoch = "epoch-1", itemRevs = {}, extra = {}) => ({
  conversation_ids: ids,
  seq,
  epoch,
  cas_supported: true,
  cas_gate_mode: "enforced",
  item_revs: itemRevs,
  ...extra,
});

const appliedReceipt = (change, seq, epoch = "epoch-1") => ({
  op_id: change.op_id,
  status: "applied",
  conversation_id: change.id,
  archived: change.archived,
  epoch,
  seq,
  replayed: false,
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

function makeClient(requestImpl, opts = {}) {
  const states = [];
  const errors = [];
  const sync = createConversationArchiveSync({
    request: requestImpl,
    onChange: (state) => states.push(state),
    onError: (err) => errors.push(err),
    ...opts,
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

test("First archive transitions epoch 0 -> uuid directly AND resolves 0/0 concurrent GET race without false conflict", async () => {
  let getCalls = 0;
  const c = makeClient((change) => {
    if (!change) {
      getCalls += 1;
      return Promise.resolve(casFrame([], 0, "0", {}));
    }
    return Promise.resolve(casFrame(["c1"], 1, "uuid-epoch-1", { c1: 1 }, {
      item_rev: 1,
      op_status: appliedReceipt(change, 1, "uuid-epoch-1"),
    }));
  });
  await c.sync.start();
  await c.sync.setArchived("c1", true);
  assert.equal(c.last().epoch, "uuid-epoch-1");
  assert.deepEqual(c.last().archiveIds, ["c1"]);
  assert.equal(getCalls, 1);

  // Concurrent GET returning stale 0/0 while first-archive PUT returns new_epoch/1 -> MUST SUCCEED!
  const putDef = deferred();
  const getDef = deferred();
  let reads = 0;
  let lastChange = null;
  const cRace = makeClient((change) => {
    if (!change) {
      reads += 1;
      return reads === 1 ? Promise.resolve(casFrame([], 0, "0", {})) : getDef.promise;
    }
    lastChange = change;
    return putDef.promise;
  });
  await cRace.sync.start();
  const pW = cRace.sync.setArchived("c1", true);
  const pG = cRace.sync.refresh({ silentOnError: true });
  getDef.resolve(casFrame([], 0, "0", {}));
  putDef.resolve(casFrame(["c1"], 1, "uuid-epoch-2", { c1: 1 }, {
    item_rev: 1,
    op_status: appliedReceipt(lastChange, 1, "uuid-epoch-2"),
  }));
  await pG;
  await pW;
  assert.equal(cRace.last().epoch, "uuid-epoch-2");
  assert.deepEqual(cRace.last().archiveIds, ["c1"]);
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

test("Honest unknown outcome: removes unsafe retry, blocks setArchived while unknown, verifies 3-field receipt, handles 409 item_rev conflict, and disables retry on old server", async () => {
  const putCalls = [];
  const getOpIds = [];
  let serverIds = ["target"];
  let serverSeq = 5;
  const serverItemRevs = { target: 1 };
  const appliedOps = new Map();
  let nextPutMode = "timeout";
  let corruptReceipt = null;

  const c = makeClient((change, opts = {}) => {
    if (!change) {
      if (opts.opId) getOpIds.push(opts.opId);
      const snap = casFrame([...serverIds], serverSeq, "e1", { ...serverItemRevs });
      if (opts.opId) {
        if (corruptReceipt === "wrong-dir") {
          snap.op_status = { op_id: opts.opId, status: "applied", conversation_id: "target", archived: true, epoch: "e1", seq: 6 };
        } else {
          const rec = appliedOps.get(opts.opId);
          snap.op_status = rec
            ? { op_id: opts.opId, status: "applied", ...rec }
            : { op_id: opts.opId, status: "not_found" };
        }
      }
      return Promise.resolve(snap);
    }
    putCalls.push(change);
    if (nextPutMode === "timeout") {
      const err = new Error("Timeout");
      err.name = "TimeoutError";
      return Promise.reject(err);
    }
    if (nextPutMode === "409") {
      return Promise.reject(
        createArchiveHttpError(409, "Conflict", {
          conflictMessage: "该对话归档状态已在服务端更新，已同步最新状态，请确认后再操作",
          conflictSnapshot: casFrame(["target"], 9, "e1", { target: 4 }),
        }),
      );
    }
    return Promise.resolve(casFrame([], 6, "e1", { target: 2 }, {
      item_rev: 2,
      op_status: appliedReceipt(change, 6, "e1"),
    }));
  });

  await c.sync.start();
  assert.equal(typeof c.sync.retryUnknownOp, "undefined");

  let timeoutErr = null;
  await c.sync.setArchived("target", false).catch((e) => { timeoutErr = e; });
  assert.ok(timeoutErr && timeoutErr.resultUnknown === true && timeoutErr.opId);
  const op1 = timeoutErr.opId;
  assert.equal(putCalls.length, 1);
  assert.equal(putCalls[0].expected_item_rev, 1);
  assert.ok(c.last().unconfirmedIds.has("target"));

  await assert.rejects(
    () => c.sync.setArchived("target", false),
    (e) => e.resultUnknown === true && e.retryBlocked === true,
  );
  assert.equal(putCalls.length, 1);

  const check1 = await c.sync.checkUnknownOp("target");
  assert.equal(check1.status, "not_found");
  assert.equal(getOpIds[getOpIds.length - 1], op1);

  corruptReceipt = "wrong-dir";
  const badChk = await c.sync.checkUnknownOp("target");
  assert.equal(badChk.status, "mismatch");
  assert.ok(c.last().unconfirmedIds.has("target"));

  corruptReceipt = null;
  serverIds = [];
  serverSeq = 6;
  serverItemRevs.target = 2;
  appliedOps.set(op1, { conversation_id: "target", archived: false, epoch: "e1", seq: 6 });
  c.sync.receive(frame([], 6, "e1"), { connectionId: "conn-1" });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(c.last().unconfirmedIds.size, 0);

  nextPutMode = "409";
  await assert.rejects(
    () => c.sync.setArchived("target", true),
    (e) => e.authoritativeConflict === true && e.itemRevConflict === true && e.status === 409,
  );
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

  const dis = cEsc.sync.dismissUnknownOp("target");
  assert.equal(dis.dismissed, true);
  assert.ok(dis.warning.includes("不会取消") && dis.warning.includes("仍可能"));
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

test("Counterexample 3: SSE-before-GET / held initial GET forbids writes (0 PUTs); draining blocks writes; legacyDegraded exposed", async () => {
  const initGetDef = deferred();
  const putCalls = [];
  const c = makeClient((change) => {
    if (!change) return initGetDef.promise;
    putCalls.push(change);
    return Promise.resolve(casFrame(["c1"], 6, "e1", { c1: 2 }, {
      item_rev: 2,
      op_status: appliedReceipt(change, 6, "e1"),
    }));
  });
  const startP = c.sync.start();
  c.sync.receive(frame([], 5, "e1"), { connectionId: "conn-1" });
  assert.equal(c.last().casCapability, "unknown");
  assert.equal(c.last().canWrite, false);

  await assert.rejects(() => c.sync.setArchived("c1", true), (e) => e.capabilityUnknown === true);
  assert.equal(putCalls.length, 0);

  initGetDef.resolve(casFrame([], 5, "e1", { c1: 1 }));
  await startP;
  assert.equal(c.last().casCapability, "supported");
  await c.sync.setArchived("c1", true);
  assert.equal(putCalls.length, 1);
  assert.equal(putCalls[0].expected_item_rev, 1);

  const drainPuts = [];
  const cDrain = makeClient((change) => {
    if (!change) return Promise.resolve(frame([], 5, "e1", { cas_supported: false, cas_gate_mode: "draining" }));
    drainPuts.push(change);
    return Promise.resolve(frame(["c1"], 6, "e1"));
  });
  await cDrain.sync.start();
  await assert.rejects(() => cDrain.sync.setArchived("c1", true), (e) => e.casGateBlocked === true);
  assert.equal(drainPuts.length, 0);

  const cStrictLegacy = makeClient((change) => {
    if (!change) return Promise.resolve(frame([], 5, "e1"));
    return Promise.resolve(frame(["c1"], 6, "e1"));
  }, { allowLegacyNoCasWrites: false });
  await cStrictLegacy.sync.start();
  assert.equal(cStrictLegacy.last().legacyDegraded, true);
  await assert.rejects(() => cStrictLegacy.sync.setArchived("c1", true), (e) => e.legacyWriteBlocked === true);
});

test("Counterexample 4: PUT 200 MUST verify op_id + conversation_id + archived direction and dismiss warns old op may still run", async () => {
  for (const badMode of ["wrong_op_id", "wrong_conv", "wrong_dir", "missing_receipt"]) {
    const c = makeClient((change) => {
      if (!change) return Promise.resolve(casFrame([], 5, "e1", { c1: 1 }));
      const badReceipt =
        badMode === "missing_receipt"
          ? undefined
          : {
              op_id: badMode === "wrong_op_id" ? "other-op" : change.op_id,
              status: "applied",
              conversation_id: badMode === "wrong_conv" ? "other-conv" : change.id,
              archived: badMode === "wrong_dir" ? !change.archived : change.archived,
              epoch: "e1",
              seq: 6,
            };
      return Promise.resolve(casFrame(["c1"], 6, "e1", { c1: 2 }, {
        ...(badReceipt !== undefined ? { op_status: badReceipt } : {}),
      }));
    });
    await c.sync.start();
    await assert.rejects(
      () => c.sync.setArchived("c1", true),
      (e) => e.resultUnknown === true && e.receiptMismatch === true,
    );
    assert.ok(c.last().unconfirmedIds.has("c1"));
    const dis = c.sync.dismissUnknownOp("c1");
    assert.equal(dis.dismissed, true);
    assert.ok(dis.warning.includes("不会取消") && dis.warning.includes("仍可能"));
    c.sync.dispose();
  }
});

test("Archive + Unpin coordination: delivers pins snapshot on 200, handles 503 pre-commit/post-commit unpin failures honestly without unknownOps, and never auto-pins on restore", async () => {
  const pinFrames = [];
  let mode = "ok_pinned";
  const states = [];
  const errors = [];
  const sync = createConversationArchiveSync({
    request: (change) => {
      if (!change) return Promise.resolve(casFrame([], 1, "e1", { c1: 0, c2: 0, c3: 0 }));
      if (mode === "ok_pinned") {
        return Promise.resolve(
          casFrame(["c1"], 2, "e1", { c1: 1, c2: 0, c3: 0 }, {
            op_status: {
              op_id: change.op_id,
              status: "applied",
              conversation_id: change.id,
              archived: change.archived,
              epoch: "e1",
              seq: 2,
            },
            unpinned: true,
            pins: { conversation_ids: ["keep"], collapsed_ids: [], seq: 4, initialized: true },
          }),
        );
      }
      if (mode === "restore") {
        return Promise.resolve(
          casFrame([], 3, "e1", { c1: 2, c2: 0, c3: 0 }, {
            op_status: {
              op_id: change.op_id,
              status: "applied",
              conversation_id: change.id,
              archived: false,
              epoch: "e1",
              seq: 3,
            },
          }),
        );
      }
      if (mode === "pre_fail") {
        return Promise.reject(
          createArchiveHttpError(503, "归档同步失败 (503)", {
            archiveErrorCode: "archive_unpin_unavailable",
            archiveErrorMessage: "置顶同步服务暂不可用，未执行归档以避免状态不一致",
          }),
        );
      }
      if (mode === "post_fail") {
        return Promise.reject(
          createArchiveHttpError(503, "归档同步失败 (503)", {
            archiveErrorCode: "archive_unpin_failed",
            archiveErrorMessage: "对话已归档，但取消置顶同步失败",
            archiveSnapshot: casFrame(["c3"], 4, "e1", { c1: 2, c2: 0, c3: 1 }),
          }),
        );
      }
      return Promise.reject(new Error("unexpected"));
    },
    onChange: (s) => states.push(s),
    onError: (e) => errors.push(e),
    onPinFrame: (pf) => pinFrames.push(pf),
  });

  await sync.start();

  // 1. Archive pinned conversation -> resolves with unpinned=true + pins and invokes onPinFrame
  const res1 = await sync.setArchived("c1", true);
  assert.equal(res1.unpinned, true);
  assert.deepEqual(res1.pins.conversation_ids, ["keep"]);
  assert.equal(pinFrames.length, 1);
  assert.deepEqual(states.at(-1).archiveIds, ["c1"]);

  // 2. Restore archived conversation -> does NOT invoke onPinFrame or return unpinned
  mode = "restore";
  const res2 = await sync.setArchived("c1", false);
  assert.equal("unpinned" in res2, false);
  assert.equal(pinFrames.length, 1);
  assert.deepEqual(states.at(-1).archiveIds, []);

  // 3. Pre-commit Redis unavailable (503 archive_unpin_unavailable) -> rejects cleanly,
  //    does NOT change archiveIds, does NOT lock c2 in unknownOps
  mode = "pre_fail";
  await assert.rejects(
    () => sync.setArchived("c2", true),
    (e) => e.status === 503 && e.archiveUnpinUnavailable === true && e.archivedCommitted === false,
  );
  assert.deepEqual(states.at(-1).archiveIds, []);
  assert.equal(states.at(-1).unconfirmedIds.has("c2"), false);

  // 4. Post-commit Redis unpin failure (503 archive_unpin_failed) -> adopts committed snapshot
  //    truthfully, rejects with archiveUnpinFailed=true (never falsely succeeds), does NOT lock in unknownOps
  mode = "post_fail";
  await assert.rejects(
    () => sync.setArchived("c3", true),
    (e) => e.status === 503 && e.archiveUnpinFailed === true && e.archivedCommitted === true && e.unpinned === false,
  );
  assert.deepEqual(states.at(-1).archiveIds, ["c3"]);
  assert.equal(states.at(-1).unconfirmedIds.has("c3"), false);
  assert.equal(pinFrames.length, 1, "must not fake pin removal when unpin failed");
  sync.dispose();
});
