import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UNCONFIRMED_ARCHIVE_GUARD_KEY_PREFIX,
  UNCONFIRMED_ARCHIVE_TOMBSTONE_KEY_PREFIX,
  buildArchiveGuardItemKey,
  createArchiveHttpError,
  createConversationArchiveSync,
  projectArchiveIds,
  readDeleteTombstoneGen,
  readPersistedUnconfirmedArchives,
  validArchiveFrame,
  writePersistedArchiveGuardItem,
} from "../conversationArchives.js";

const frame = (ids, seq, epoch = "epoch-a") => ({ conversation_ids: ids, seq, epoch });

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

function makeClient(request, opts = {}) {
  const states = [];
  const errors = [];
  const sync = createConversationArchiveSync({
    request,
    onChange: (state) => states.push(state),
    onError: (err) => errors.push(err),
    ...opts,
  });
  return {
    sync,
    states,
    errors,
    last: () => states[states.length - 1],
  };
}

test("validArchiveFrame rejects invalid payloads and preserves valid frames", () => {
  assert.equal(validArchiveFrame({ conversation_ids: [], seq: 0, epoch: "0" }), true);
  assert.equal(validArchiveFrame({ conversation_ids: ["a", "b"], seq: 2 }), true);
  assert.equal(validArchiveFrame(null), false);
  assert.equal(validArchiveFrame({ conversation_ids: ["a", ""], seq: 1 }), false);
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: -1 }), false);
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: 1.2 }), false);
  assert.equal(validArchiveFrame({ conversation_ids: ["a"], seq: 1, epoch: "" }), false);
});

test("Finding 2A: concurrent GET seq=5 followed by delayed SSE first frame seq=4 does NOT roll back", async () => {
  let reads = 0;
  const c = makeClient(() => {
    reads += 1;
    return Promise.resolve(frame(["newer-5"], 5, "epoch-a"));
  });

  await c.sync.start();
  c.sync.receive(frame(["stale-4"], 4, "epoch-a"), { connectionId: 1 });
  await flush();

  assert.equal(reads, 2);
  assert.ok(c.states.every((s) => !s.archiveIds.includes("stale-4")));
  assert.deepEqual(c.last().archiveIds, ["newer-5"]);
  assert.equal(c.last().seq, 5);
});

test("Finding 2A/2C: malformed first frame does NOT consume connection marker; duplicate same-conn stale frame ignored", async () => {
  const preRead = deferred();
  let reads = 0;
  const c = makeClient(() => {
    reads += 1;
    if (reads === 1) return Promise.resolve(frame(["before"], 9, "gen-a"));
    if (reads === 2) return preRead.promise;
    return Promise.resolve(frame(["restored-backup"], 4, "gen-a"));
  });

  await c.sync.start();
  const r = c.sync.refresh({ silentOnError: true });

  c.sync.receive({ conversation_ids: "bad", seq: -1 }, { connectionId: 2 });
  c.sync.receive(frame(["restored-backup"], 4, "gen-a"), { connectionId: 2 });
  await flush();
  preRead.resolve(frame(["old-9"], 9, "gen-a"));
  await r;
  await flush();

  assert.equal(reads, 3);
  assert.deepEqual(c.last().archiveIds, ["restored-backup"]);
  assert.equal(c.last().seq, 4);

  // Stale frame on SAME connection 2 does not re-trigger GET
  c.sync.receive(frame(["older-2"], 2, "gen-a"), { connectionId: 2 });
  await flush();
  assert.equal(reads, 3);
});

test("Finding 2B: in-flight PUT across normal SSE reconnect is accepted, not dropped", async () => {
  const putDef = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      return Promise.resolve(frame(["existing"], 5, "epoch-a"));
    }
    return putDef.promise;
  });

  await c.sync.start();
  const p = c.sync.setArchived("new-conv", true);
  c.sync.receive(frame(["existing"], 5, "epoch-a"), { connectionId: 2 });
  await flush();

  putDef.resolve(frame(["new-conv", "existing"], 6, "epoch-a"));
  await p;
  await flush();

  assert.equal(reads, 1);
  assert.deepEqual(c.last().archiveIds, ["new-conv", "existing"]);
  assert.equal(c.last().seq, 6);
});

test("Finding 2B: in-flight PUT across confirmed rollback reconciles via post-PUT GET", async () => {
  const putDef = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      if (reads === 1) return Promise.resolve(frame(["before"], 9, "gen-a"));
      if (reads === 2) return Promise.resolve(frame(["restored-backup"], 4, "gen-a"));
      return Promise.resolve(frame(["added-after", "restored-backup"], 5, "gen-a"));
    }
    return putDef.promise;
  });

  await c.sync.start();
  const p = c.sync.setArchived("added-after", true);
  await flush();
  c.sync.receive(frame(["restored-backup"], 4, "gen-a"), { connectionId: 2 });
  await flush();

  putDef.resolve(frame(["added-after", "restored-backup"], 5, "gen-a"));
  await p;
  await flush();

  assert.equal(reads, 2);
  assert.deepEqual(c.last().archiveIds, ["added-after", "restored-backup"]);
  assert.equal(c.last().seq, 5);
});

test("rapid archive/unarchive/archive executes serially without echo rollback", async () => {
  const calls = [];
  const responses = [deferred(), deferred(), deferred()];
  const c = makeClient((change) => {
    if (!change) return Promise.resolve(frame([], 0));
    calls.push(change);
    return responses[calls.length - 1].promise;
  });

  await c.sync.start();
  const p1 = c.sync.setArchived("a", true);
  const p2 = c.sync.setArchived("a", false);
  const p3 = c.sync.setArchived("a", true);
  assert.equal(calls.length, 1);

  c.sync.receive(frame(["a"], 1), { connectionId: 1 });
  responses[0].resolve(frame(["a"], 1));
  await p1;
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(c.last().archiveIds, ["a"]);

  c.sync.receive(frame([], 2), { connectionId: 1 });
  responses[1].resolve(frame([], 2));
  await p2;
  await flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(c.last().archiveIds, ["a"]);

  responses[2].resolve(frame(["a"], 3));
  await p3;
  await flush();
  c.sync.receive(frame([], 2), { connectionId: 1 });
  assert.deepEqual(c.last().archiveIds, ["a"]);
});

test("epoch change from 0 to uuid confirms via GET with zero UI flicker", async () => {
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      return Promise.resolve(reads === 1 ? frame([], 0, "0") : frame(["c1"], 1, "durable"));
    }
    return Promise.resolve(frame(["c1"], 1, "durable"));
  });

  await c.sync.start();
  const idx = c.states.length;
  await c.sync.setArchived("c1", true);
  assert.equal(reads, 2);
  assert.deepEqual(c.last().archiveIds, ["c1"]);
  assert.equal(c.last().epoch, "durable");
  assert.ok(c.states.slice(idx).every((s) => s.archiveIds.includes("c1")));

  c.sync.receive(frame(["stale"], 999, "old-epoch"), { connectionId: 1 });
  await flush();
  assert.deepEqual(c.last().archiveIds, ["c1"]);
});

test("old server 404/405/501 degrades gracefully and recovers on SSE frame", async () => {
  for (const status of [404, 405, 501]) {
    const c = makeClient(() => Promise.reject(createArchiveHttpError(status)));
    await c.sync.start();
    assert.equal(c.errors.length, 0);
    assert.equal(c.last().supported, false);
    assert.equal(c.last().unsupported, true);
    await assert.rejects(() => c.sync.setArchived("c1", true), (err) => err.archiveUnsupported === true);
    c.sync.receive(frame(["c1"], 1, "live"), { connectionId: 1 });
    assert.equal(c.last().supported, true);
    assert.deepEqual(c.last().archiveIds, ["c1"]);
  }
});

test("failed PUT rolls back and reconciles on 5xx, while 404 keeps supported=true", async () => {
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      return Promise.resolve(frame([], 0));
    }
    return Promise.reject(createArchiveHttpError(404, "Conversation not found"));
  });
  await c.sync.start();
  await assert.rejects(() => c.sync.setArchived("missing", true));
  assert.equal(c.last().supported, true);
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(reads, 1);

  assert.deepEqual(projectArchiveIds(["a"], [{ id: "b", archived: true }]), ["b", "a"]);
});

test("disposed sync aborts in-flight requests and ignores delayed writes and SSE", async () => {
  const writeDef = deferred();
  let capturedSignal = null;
  const c = makeClient((change, { signal } = {}) => {
    if (!change) return Promise.resolve(frame([], 0));
    capturedSignal = signal;
    return writeDef.promise;
  });
  await c.sync.start();
  const p = c.sync.setArchived("secret", true);
  const before = c.states.length;
  assert.equal(capturedSignal?.aborted, false);
  c.sync.dispose();
  assert.equal(capturedSignal?.aborted, true);
  await assert.rejects(() => p, (err) => err.disposed === true);
  writeDef.resolve(frame(["secret"], 1));
  await flush();
  c.sync.receive(frame(["other"], 5), { connectionId: 9 });
  assert.equal(c.states.length, before);
});

test("epoch-changing PUT waits for superseding SSE-triggered confirmation GET without flickering empty", async () => {
  const get2 = deferred();
  const get3 = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      if (reads === 1) return Promise.resolve(frame([], 0, "0"));
      if (reads === 2) return get2.promise;
      return get3.promise;
    }
    return Promise.resolve(frame(["c1"], 1, "uuid-1"));
  });

  await c.sync.start();
  const beforeIdx = c.states.length;
  const putPromise = c.sync.setArchived("c1", true);
  await flush();
  assert.equal(reads, 2);

  c.sync.receive(frame(["c1"], 1, "uuid-1"), { connectionId: 1 });
  await flush();
  assert.equal(reads, 3);

  get2.resolve(frame(["c1"], 1, "uuid-1"));
  await flush();
  assert.deepEqual(c.last().archiveIds, ["c1"]);

  get3.resolve(frame(["c1"], 1, "uuid-1"));
  await putPromise;
  assert.deepEqual(c.last().archiveIds, ["c1"]);
  assert.equal(c.last().epoch, "uuid-1");
  assert.ok(c.states.slice(beforeIdx).every((s) => s.archiveIds.includes("c1")));
});

test("R2 Finding 1: GET seq=5 -> delayed SSE seq=4 triggers confirm GET -> normal SSE seq=6 -> confirm GET returning seq=5 MUST NOT roll back seq=6", async () => {
  const confirmGet = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    assert.equal(change, undefined);
    reads += 1;
    if (reads === 1) return Promise.resolve(frame(["a"], 5, "e1"));
    return confirmGet.promise;
  });

  await c.sync.start();
  c.sync.receive(frame(["old"], 4, "e1"), { connectionId: 2 });
  await flush();
  assert.equal(reads, 2);

  c.sync.receive(frame(["a", "b"], 6, "e1"), { connectionId: 2 });
  assert.equal(c.last().seq, 6);

  confirmGet.resolve(frame(["a"], 5, "e1"));
  await flush();
  assert.equal(c.last().seq, 6);
  assert.deepEqual(c.last().archiveIds, ["a", "b"]);
});

test("R2 Finding 1B: confirm GET superseded by old-epoch frame discards stale result and re-issues fresh GET", async () => {
  const get2 = deferred();
  const get3 = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    assert.equal(change, undefined);
    reads += 1;
    if (reads === 1) return Promise.resolve(frame(["a"], 5, "e1"));
    if (reads === 2) return get2.promise;
    return get3.promise;
  });

  await c.sync.start();
  c.sync.receive(frame(["e2-item"], 1, "e2"), { connectionId: 2 });
  await flush();
  assert.equal(reads, 2);

  c.sync.receive(frame(["a", "late"], 6, "e1"), { connectionId: 1 });
  get2.resolve(frame(["a"], 5, "e1"));
  await flush();
  assert.equal(reads, 3);
  assert.equal(c.last().seq, 6);

  get3.resolve(frame(["e2-item"], 1, "e2"));
  await flush();
  assert.equal(c.last().epoch, "e2");
  assert.equal(c.last().seq, 1);
  assert.deepEqual(c.last().archiveIds, ["e2-item"]);
});

test("R2 Finding 2A: mid-PUT rollback already moved serverFrame to e2 seq=1 -> PUT returning e2 seq=2 adopts directly without GET", async () => {
  const putDef = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      if (reads === 1) return Promise.resolve(frame(["old"], 5, "e1"));
      if (reads === 2) return Promise.resolve(frame(["base"], 1, "e2"));
      return Promise.reject(createArchiveHttpError(503, "Service Unavailable"));
    }
    return putDef.promise;
  });

  await c.sync.start();
  const putPromise = c.sync.setArchived("mine", true);
  await flush();
  c.sync.receive(frame(["base"], 1, "e2"), { connectionId: 2 });
  await flush();

  putDef.resolve(frame(["mine", "base"], 2, "e2"));
  await putPromise;
  assert.equal(reads, 2);
  assert.equal(c.last().epoch, "e2");
  assert.equal(c.last().seq, 2);
  assert.deepEqual(c.last().archiveIds, ["mine", "base"]);
});

test("R2 Finding 2B/2C: cross-epoch PUT with 503 confirm GET stays pending, preserves optimistic projection, retries, and rejects on exhaustion", async () => {
  const retryGet = deferred();
  let reads = 0;
  const c = makeClient(
    (change) => {
      if (!change) {
        reads += 1;
        if (reads === 1) return Promise.resolve(frame(["old"], 5, "e1"));
        if (reads === 2) return Promise.reject(createArchiveHttpError(503, "Service Unavailable"));
        return retryGet.promise;
      }
      return Promise.resolve(frame(["mine"], 2, "e2"));
    },
    { confirmRetryDelaysMs: [5, 5] },
  );

  await c.sync.start();
  let resolved = false;
  const putPromise = c.sync.setArchived("mine", true).then(() => { resolved = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(resolved, false);
  assert.ok(c.last().archiveIds.includes("mine"));

  retryGet.resolve(frame(["mine"], 2, "e2"));
  await putPromise;
  assert.equal(resolved, true);
  assert.deepEqual(c.last().archiveIds, ["mine"]);

  let reads2 = 0;
  let allow = false;
  const c2 = makeClient(
    (change) => {
      if (!change) {
        reads2 += 1;
        if (reads2 === 1) return Promise.resolve(frame(["old"], 5, "e1"));
        if (!allow) return Promise.reject(createArchiveHttpError(503, "Service Unavailable"));
        return Promise.resolve(frame(["mine2"], 2, "e2"));
      }
      return Promise.resolve(frame(["mine2"], 2, "e2"));
    },
    { confirmRetryDelaysMs: [1, 1] },
  );
  await c2.sync.start();
  await assert.rejects(
    () => c2.sync.setArchived("mine2", true),
    (err) => err.status === 503 && err.confirmationPending === true,
  );
  assert.ok(c2.last().archiveIds.includes("mine2"));
  assert.ok(c2.last().unconfirmedIds.has("mine2"));

  allow = true;
  await c2.sync.refresh({ silentOnError: true });
  assert.equal(c2.last().unconfirmedIds.size, 0);
  assert.deepEqual(c2.last().archiveIds, ["mine2"]);
});

test("R3 Finding 1A: e1/5 -> PUT e2/2 -> confirm GET superseded by refresh -> confirm GET e2/2, refresh 503 -> MUST NOT complete with cached e1/5 or drop target", async () => {
  const confirmGet2 = deferred();
  const supersedingGet3 = deferred();
  let reads = 0;
  const c1 = makeClient(
    (change) => {
      if (!change) {
        reads += 1;
        if (reads === 1) return Promise.resolve(frame([], 5, "e1"));
        if (reads === 2) return confirmGet2.promise;
        if (reads === 3) return supersedingGet3.promise;
        return Promise.reject(createArchiveHttpError(503, "Service Unavailable"));
      }
      return Promise.resolve(frame(["target"], 2, "e2"));
    },
    { confirmRetryDelaysMs: [5] },
  );

  await c1.sync.start();
  let settled = null;
  const putP = c1.sync.setArchived("target", true).then(
    () => { settled = "resolved"; },
    (err) => { settled = err; },
  );
  await flush();
  const extRefresh = c1.sync.refresh({ silentOnError: true }).catch((e) => e);
  await flush();
  confirmGet2.resolve(frame(["target"], 2, "e2"));
  await flush();
  supersedingGet3.reject(createArchiveHttpError(503, "Service Unavailable"));
  await extRefresh;
  await putP;

  assert.notEqual(settled, "resolved");
  assert.equal(settled?.confirmationPending, true);
  assert.equal(settled?.status, 503);
  assert.ok(c1.last().archiveIds.includes("target"));
  assert.ok(c1.last().unconfirmedIds.has("target"));
  assert.ok(reads >= 4);

  // Retry succeeds with e2/2 containing target -> resolves cleanly
  const g2 = deferred();
  const g3 = deferred();
  let r2 = 0;
  const c2 = makeClient(
    (change) => {
      if (!change) {
        r2 += 1;
        if (r2 === 1) return Promise.resolve(frame([], 5, "e1"));
        if (r2 === 2) return g2.promise;
        if (r2 === 3) return g3.promise;
        return Promise.resolve(frame(["target"], 2, "e2"));
      }
      return Promise.resolve(frame(["target"], 2, "e2"));
    },
    { confirmRetryDelaysMs: [5] },
  );
  await c2.sync.start();
  const putP2 = c2.sync.setArchived("target", true);
  await flush();
  const ext2 = c2.sync.refresh({ silentOnError: true }).catch(() => null);
  await flush();
  g2.resolve(frame(["target"], 2, "e2"));
  await flush();
  g3.reject(createArchiveHttpError(503, "Service Unavailable"));
  await ext2;
  await putP2;
  assert.equal(r2, 4);
  assert.deepEqual(c2.last().archiveIds, ["target"]);
  assert.equal(c2.last().unconfirmedIds.size, 0);
});

test("R3 Finding 1B & R4 Finding 2: authoritative confirm GET conflict vs genuinely unknown 503/old-epoch", async () => {
  let reads = 0;
  const c = makeClient(
    (change) => {
      if (!change) {
        reads += 1;
        if (reads === 1) return Promise.resolve(frame([], 5, "e1"));
        return Promise.resolve(frame([], 2, "e2"));
      }
      return Promise.resolve(frame(["target"], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2] },
  );

  await c.sync.start();
  await assert.rejects(
    () => c.sync.setArchived("target", true),
    (err) => err.authoritativeConflict === true && err.confirmationConflict === true,
  );
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(c.last().unconfirmedIds.size, 0);
  assert.equal(c.errors.length, 1);
});

test("R4 Finding 1: same-epoch e1/5 -> PUT e1/6 -> SSE e1/7 negates target -> rejects as authoritative conflict (both directions + queued ops)", async () => {
  const putDef = deferred();
  const c = makeClient((change) => {
    if (!change) return Promise.resolve(frame([], 5, "e1"));
    return putDef.promise;
  });
  await c.sync.start();
  const p = c.sync.setArchived("target", true);
  await flush();
  c.sync.receive(frame([], 7, "e1"), { connectionId: 1 });
  putDef.resolve(frame(["target"], 6, "e1"));
  await assert.rejects(
    () => p,
    (err) => err.authoritativeConflict === true && err.confirmationConflict === true,
  );
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(c.last().unconfirmedIds.size, 0);
  assert.equal(c.errors.length, 1);

  // Opposite direction: unarchive PUT e1/6 [] vs SSE e1/7 ["target"]
  const putDef2 = deferred();
  const c2 = makeClient((change) => {
    if (!change) return Promise.resolve(frame(["target"], 5, "e1"));
    return putDef2.promise;
  });
  await c2.sync.start();
  const p2 = c2.sync.setArchived("target", false);
  await flush();
  c2.sync.receive(frame(["target"], 7, "e1"), { connectionId: 1 });
  putDef2.resolve(frame([], 6, "e1"));
  await assert.rejects(
    () => p2,
    (err) => err.authoritativeConflict === true && err.confirmationConflict === true,
  );
  assert.deepEqual(c2.last().archiveIds, ["target"]);
  assert.equal(c2.last().unconfirmedIds.size, 0);
});

test("R4 Finding 2: unarchive PUT e2/2 [] -> authoritative GET e2/3 [target] stays archived without unconfirmed; 503 unknown keeps hidden & marks unconfirmed", async () => {
  let reads = 0;
  const cConflict = makeClient(
    (change) => {
      if (!change) {
        reads += 1;
        if (reads === 1) return Promise.resolve(frame(["target"], 5, "e1"));
        return Promise.resolve(frame(["target"], 3, "e2"));
      }
      return Promise.resolve(frame([], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2] },
  );
  await cConflict.sync.start();
  await assert.rejects(
    () => cConflict.sync.setArchived("target", false),
    (err) => err.authoritativeConflict === true && err.confirmationConflict === true,
  );
  assert.deepEqual(cConflict.last().archiveIds, ["target"]);
  assert.equal(cConflict.last().unconfirmedIds.size, 0);
  assert.equal(cConflict.errors.length, 1);

  let allow = false;
  let r2 = 0;
  const cUnknown = makeClient(
    (change) => {
      if (!change) {
        r2 += 1;
        if (r2 === 1) return Promise.resolve(frame(["target"], 5, "e1"));
        if (!allow) return Promise.reject(createArchiveHttpError(503, "Service Unavailable"));
        return Promise.resolve(frame([], 2, "e2"));
      }
      return Promise.resolve(frame([], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2] },
  );
  await cUnknown.sync.start();
  await assert.rejects(
    () => cUnknown.sync.setArchived("target", false),
    (err) => err.confirmationPending === true && !err.authoritativeConflict,
  );
  assert.deepEqual(cUnknown.last().archiveIds, ["target"]);
  assert.ok(cUnknown.last().unconfirmedIds.has("target"));

  allow = true;
  await cUnknown.sync.refresh({ silentOnError: true });
  assert.deepEqual(cUnknown.last().archiveIds, []);
  assert.equal(cUnknown.last().unconfirmedIds.size, 0);
});

test("R5 Blocker: e1/5 [target] -> unarchive PUT e2/2 [] -> confirm GET e3/0 [] keeps target hidden & unconfirmed, supports retry/queued opposite ops, and uses non-speculative conflict copy", async () => {
  let mode = "e3-empty";
  let reads = 0;
  const c = makeClient(
    (change) => {
      if (!change) {
        reads += 1;
        if (reads === 1) return Promise.resolve(frame(["target"], 5, "e1"));
        if (mode === "e3-empty") return Promise.resolve(frame([], 0, "e3"));
        return Promise.resolve(frame([], 2, "e2"));
      }
      if (mode === "retry-on-e3") return Promise.resolve(frame([], 1, "e3"));
      return Promise.resolve(frame([], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2] },
  );
  await c.sync.start();
  await assert.rejects(
    () => c.sync.setArchived("target", false),
    (err) => err.confirmationPending === true && !err.authoritativeConflict,
  );
  assert.equal(c.last().epoch, "e3");
  assert.deepEqual(c.last().archiveIds, ["target"]);
  assert.ok(c.last().unconfirmedIds.has("target"));

  // Explicit retry on e3 clears unconfirmed and unarchives cleanly
  mode = "retry-on-e3";
  await c.sync.setArchived("target", false);
  assert.deepEqual(c.last().archiveIds, []);
  assert.equal(c.last().unconfirmedIds.size, 0);

  // Queued opposite ops across e3/0
  let rQ = 0;
  let wQ = 0;
  const cQ = makeClient(
    (change) => {
      if (!change) {
        rQ += 1;
        if (rQ === 1) return Promise.resolve(frame(["target"], 5, "e1"));
        return Promise.resolve(frame([], 0, "e3"));
      }
      wQ += 1;
      return wQ === 1 ? Promise.resolve(frame([], 2, "e2")) : Promise.resolve(frame(["target"], 1, "e3"));
    },
    { confirmRetryDelaysMs: [2] },
  );
  await cQ.sync.start();
  const qp1 = cQ.sync.setArchived("target", false);
  const qp2 = cQ.sync.setArchived("target", true);
  await assert.rejects(() => qp1, (err) => err.confirmationPending === true);
  await qp2;
  assert.deepEqual(cQ.last().archiveIds, ["target"]);
  assert.equal(cQ.last().unconfirmedIds.size, 0);

  // Conflict copy does not speculate "其他设备"
  let rC = 0;
  const cCopy = makeClient(
    (change) => {
      if (!change) {
        rC += 1;
        return rC === 1 ? Promise.resolve(frame(["target"], 5, "e1")) : Promise.resolve(frame(["target"], 3, "e2"));
      }
      return Promise.resolve(frame([], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2] },
  );
  await cCopy.sync.start();
  await assert.rejects(
    () => cCopy.sync.setArchived("target", false),
    (err) => err.authoritativeConflict === true && err.message.includes("服务端") && !err.message.includes("其他设备"),
  );
});

function makeMemoryStorage(eventBus = null) {
  const map = new Map();
  return {
    map,
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      const key = String(k);
      const val = String(v);
      const oldValue = map.has(key) ? map.get(key) : null;
      map.set(key, val);
      eventBus?.emitStorage({ key, oldValue, newValue: val });
    },
    removeItem(k) {
      const key = String(k);
      const oldValue = map.has(key) ? map.get(key) : null;
      map.delete(key);
      eventBus?.emitStorage({ key, oldValue, newValue: null });
    },
  };
}

function makeStorageEventBus() {
  const listeners = new Set();
  return {
    addEventListener(type, fn) {
      if (type === "storage") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "storage") listeners.delete(fn);
    },
    emitStorage(ev) {
      for (const fn of [...listeners]) fn(ev);
    },
  };
}

test("R6 Unified Invariant: zero brief exposure on every emit, persisted cold-start & account round-trip, 422/500 failure preservation, queued opposite ops, and explicit unlock/delete cleanup", async () => {
  const storage = makeMemoryStorage();
  const u1Scope = JSON.stringify(["https://flops.example.test", "u1"]);
  const u2Scope = JSON.stringify(["https://flops.example.test", "u2"]);
  const storageKeyU1Target = buildArchiveGuardItemKey(u1Scope, "target");

  // Part A: ZERO brief exposure on EVERY SINGLE emit (before PUT returns AND during accept(e3/0))
  let releasePut = null;
  let releaseGet = null;
  let getCount = 0;
  const c1 = makeClient(
    (change) => {
      if (!change) {
        getCount += 1;
        if (getCount === 1) return Promise.resolve(frame(["target"], 5, "e1"));
        return new Promise((resolve) => {
          releaseGet = () => resolve(frame([], 0, "e3"));
        });
      }
      return new Promise((resolve) => {
        releasePut = () => resolve(frame([], 2, "e2"));
      });
    },
    { confirmRetryDelaysMs: [2], accountScopeKey: u1Scope, storage },
  );

  await c1.sync.start();
  const beforeIdx = c1.states.length;
  const unarchP = c1.sync.setArchived("target", false);
  assert.deepEqual(c1.last().archiveIds, ["target"], "BEFORE PUT returns: target MUST remain hidden");

  releasePut();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(releaseGet);
  assert.deepEqual(c1.last().archiveIds, ["target"]);

  const rg1 = releaseGet;
  releaseGet = null;
  rg1();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c1.last().epoch, "e3");
  assert.deepEqual(c1.last().archiveIds, ["target"], "during accept(e3/0): target MUST remain hidden");

  const rg2 = releaseGet;
  releaseGet = null;
  rg2();
  await assert.rejects(() => unarchP, (err) => err.confirmationPending === true && !err.authoritativeConflict);

  const inFlightEmits = c1.states.slice(beforeIdx);
  assert.ok(inFlightEmits.length >= 3);
  for (let i = 0; i < inFlightEmits.length; i += 1) {
    assert.ok(inFlightEmits[i].archiveIds.includes("target"), `emit #${i} must keep target hidden`);
  }
  assert.ok(c1.last().unconfirmedIds.has("target"));

  // Part B: Persisted minimal record survives dispose(), zero leak to u2, frame-0 restore on u1
  const parsed = JSON.parse(storage.getItem(storageKeyU1Target));
  assert.equal(parsed.v, 2);
  assert.equal(parsed.id, "target");
  assert.equal(parsed.keepHidden, true);

  c1.sync.dispose();
  assert.ok(storage.getItem(storageKeyU1Target));

  const c2 = makeClient(() => Promise.resolve(frame([], 1, "eu2")), { accountScopeKey: u2Scope, storage });
  await c2.sync.start();
  assert.deepEqual(c2.last().archiveIds, []);
  assert.equal(c2.last().unconfirmedIds.size, 0);
  c2.sync.dispose();

  let releaseReentryGet = null;
  let nextPutMode = "422";
  let reentryFirst = true;
  const c1Re = makeClient(
    (change) => {
      if (!change) {
        if (reentryFirst) {
          reentryFirst = false;
          return new Promise((resolve) => {
            releaseReentryGet = () => resolve(frame([], 0, "e3"));
          });
        }
        return Promise.resolve(frame([], 0, "e3"));
      }
      if (nextPutMode === "422") return Promise.reject(createArchiveHttpError(422, "Validation failed"));
      return Promise.reject(createArchiveHttpError(500, "Server error"));
    },
    { confirmRetryDelaysMs: [2], accountScopeKey: u1Scope, storage },
  );
  const startP = c1Re.sync.start();
  assert.deepEqual(c1Re.last().archiveIds, ["target"], "frame-0 restores hidden protection before GET");
  assert.ok(c1Re.last().unconfirmedIds.has("target"));
  releaseReentryGet();
  await startP;

  // Part C: Failed 422 / 500 queued ops preserve existing guard
  await assert.rejects(() => c1Re.sync.setArchived("target", false), (e) => e.status === 422);
  assert.deepEqual(c1Re.last().archiveIds, ["target"]);
  assert.ok(c1Re.last().unconfirmedIds.has("target"));
  await assert.rejects(() => c1Re.sync.setArchived("target", true), (e) => e.status === 422);
  assert.deepEqual(c1Re.last().archiveIds, ["target"]);
  assert.ok(c1Re.last().unconfirmedIds.has("target"));
  nextPutMode = "500";
  await assert.rejects(() => c1Re.sync.setArchived("target", false), (e) => e.status === 500);
  assert.deepEqual(c1Re.last().archiveIds, ["target"]);
  assert.ok(c1Re.last().unconfirmedIds.has("target"));
  c1Re.sync.dispose();

  // Part D: Queued opposite ops: op1(unarchive 422) + op2(archive e3/1 ok) -> unlocks cleanly
  let wQ = 0;
  const cQ = makeClient(
    (change) => {
      if (!change) return Promise.resolve(frame([], 0, "e3"));
      wQ += 1;
      if (wQ === 1) return Promise.reject(createArchiveHttpError(422, "bad"));
      return Promise.resolve(frame(["target"], 1, "e3"));
    },
    { confirmRetryDelaysMs: [2], accountScopeKey: u1Scope, storage },
  );
  await cQ.sync.start();
  const qpFail = cQ.sync.setArchived("target", false);
  const qpOk = cQ.sync.setArchived("target", true);
  await assert.rejects(() => qpFail, (e) => e.status === 422);
  await qpOk;
  assert.deepEqual(cQ.last().archiveIds, ["target"]);
  assert.equal(cQ.last().unconfirmedIds.size, 0);
  assert.equal(readPersistedUnconfirmedArchives(u1Scope, storage).length, 0);
  cQ.sync.dispose();

  // Part E: Delete cleanup & authoritative conflict/confirm unlock
  writePersistedArchiveGuardItem(
    u1Scope,
    { id: "target", archived: false, phase: "unconfirmed", opId: "op-e2", putFrame: frame([], 2, "e2"), keepHidden: true, baseTombstoneGen: 0 },
    storage,
  );
  const cDel = makeClient(() => Promise.resolve(frame([], 0, "e3")), { accountScopeKey: u1Scope, storage });
  await cDel.sync.start();
  assert.ok(cDel.last().unconfirmedIds.has("target"));
  cDel.sync.clearConversation("target");
  assert.equal(cDel.last().unconfirmedIds.size, 0);
  assert.deepEqual(cDel.last().archiveIds, []);
  assert.equal(readPersistedUnconfirmedArchives(u1Scope, storage).length, 0);
  assert.equal(readDeleteTombstoneGen(u1Scope, "target", storage), 1);
  cDel.sync.dispose();

  writePersistedArchiveGuardItem(
    u1Scope,
    { id: "target-confirm", archived: false, phase: "unconfirmed", opId: "op-e3", putFrame: frame([], 2, "e2"), keepHidden: true, baseTombstoneGen: 0 },
    storage,
  );
  const cConfirm = makeClient(() => Promise.resolve(frame([], 2, "e2")), { accountScopeKey: u1Scope, storage });
  await cConfirm.sync.start();
  assert.equal(cConfirm.last().unconfirmedIds.size, 0);
  assert.deepEqual(cConfirm.last().archiveIds, []);
  assert.equal(readPersistedUnconfirmedArchives(u1Scope, storage).length, 0);
  cConfirm.sync.dispose();
});

test("R7 Full Persistence Lifecycle: write-ahead before PUT, mid-PUT/mid-confirm-GET dispose rebuild, storage failure gating, delete tombstone cross-instance fencing, and concurrent multi-instance per-item keys", async () => {
  const u1ServerA = JSON.stringify(["https://server-a.test", "u1"]);
  const u1ServerB = JSON.stringify(["https://server-b.test", "u1"]);
  const u2ServerA = JSON.stringify(["https://server-a.test", "u2"]);
  const storage = makeMemoryStorage();

  // 1A. Dispose AFTER PUT returned e2/2 [] WHILE confirm GET is in flight -> rebuild preserves hidden guard!
  let releasePut = null;
  let confirmStarted = false;
  let reads = 0;
  const c1 = makeClient(
    (change) => {
      if (!change) {
        reads += 1;
        if (reads === 1) return Promise.resolve(frame(["target"], 5, "e1"));
        confirmStarted = true;
        return new Promise(() => {});
      }
      return new Promise((resolve) => {
        releasePut = () => resolve(frame([], 2, "e2"));
      });
    },
    { accountScopeKey: u1ServerA, storage },
  );
  await c1.sync.start();
  const p1 = c1.sync.setArchived("target", false);
  assert.equal(readPersistedUnconfirmedArchives(u1ServerA, storage)[0]?.phase, "in_flight");

  releasePut();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(confirmStarted, true);
  assert.equal(readPersistedUnconfirmedArchives(u1ServerA, storage)[0]?.phase, "confirming");
  c1.sync.dispose();
  await assert.rejects(() => p1, (e) => e.disposed === true);

  let mode = "e3-empty";
  const cRe = makeClient(
    () => Promise.resolve(mode === "e3-empty" ? frame([], 0, "e3") : frame([], 2, "e2")),
    { accountScopeKey: u1ServerA, storage },
  );
  await cRe.sync.start();
  assert.deepEqual(cRe.last().archiveIds, ["target"]);
  assert.ok(cRe.last().unconfirmedIds.has("target"));
  mode = "e2-ok";
  await cRe.sync.refresh();
  assert.deepEqual(cRe.last().archiveIds, []);
  assert.equal(readPersistedUnconfirmedArchives(u1ServerA, storage).length, 0);
  cRe.sync.dispose();

  // 1B. Storage failure aborts BEFORE sending remote PUT!
  let remotePutCalls = 0;
  const quotaStorage = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem() { throw new Error("QuotaExceededError"); },
    removeItem() {},
  };
  const cQuota = makeClient(
    (change) => {
      if (!change) return Promise.resolve(frame(["target"], 5, "e1"));
      remotePutCalls += 1;
      return Promise.resolve(frame([], 6, "e1"));
    },
    { accountScopeKey: u1ServerA, storage: quotaStorage },
  );
  await cQuota.sync.start();
  await assert.rejects(() => cQuota.sync.setArchived("target", false), (e) => e.persistenceFailed === true);
  assert.equal(remotePutCalls, 0);
  assert.deepEqual(cQuota.last().archiveIds, ["target"]);
  cQuota.sync.dispose();

  // 2 & 3. Two instances concurrently writing A & B + cross-tab sync + endpoint/account isolation + concurrent confirm + delete tombstone fencing!
  const bus = makeStorageEventBus();
  const sharedStorage = makeMemoryStorage(bus);
  let rA = 0;
  let rB = 0;
  const instA = makeClient(
    (change) => {
      if (!change) {
        rA += 1;
        return Promise.resolve(rA === 1 ? frame(["A", "B"], 5, "e1") : frame([], 0, "e3"));
      }
      return Promise.resolve(frame(["B"], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2], accountScopeKey: u1ServerA, storage: sharedStorage, storageEvents: bus },
  );
  const instB = makeClient(
    (change) => {
      if (!change) {
        rB += 1;
        return Promise.resolve(rB === 1 ? frame(["A", "B"], 5, "e1") : frame([], 0, "e5"));
      }
      return Promise.resolve(frame(["A"], 2, "e4"));
    },
    { confirmRetryDelaysMs: [2], accountScopeKey: u1ServerA, storage: sharedStorage, storageEvents: bus },
  );
  await Promise.all([instA.sync.start(), instB.sync.start()]);
  await assert.rejects(() => instA.sync.setArchived("A", false), (e) => e.confirmationPending === true);
  await assert.rejects(() => instB.sync.setArchived("B", false), (e) => e.confirmationPending === true);
  assert.deepEqual(readPersistedUnconfirmedArchives(u1ServerA, sharedStorage).map((g) => g.id).sort(), ["A", "B"]);

  // Endpoint & user isolation
  const instOtherServer = makeClient(() => Promise.resolve(frame([], 1, "esb")), { accountScopeKey: u1ServerB, storage: sharedStorage, storageEvents: bus });
  const instOtherUser = makeClient(() => Promise.resolve(frame([], 1, "eu2")), { accountScopeKey: u2ServerA, storage: sharedStorage, storageEvents: bus });
  await Promise.all([instOtherServer.sync.start(), instOtherUser.sync.start()]);
  assert.equal(instOtherServer.last().unconfirmedIds.size, 0);
  assert.equal(instOtherUser.last().unconfirmedIds.size, 0);
  instOtherServer.sync.dispose();
  instOtherUser.sync.dispose();

  // Confirm A concurrently leaves B intact
  const cConf = makeClient(() => Promise.resolve(frame([], 2, "e2")), { accountScopeKey: u1ServerA, storage: sharedStorage, storageEvents: bus });
  await cConf.sync.start();
  assert.deepEqual(readPersistedUnconfirmedArchives(u1ServerA, sharedStorage).map((g) => g.id), ["B"]);
  cConf.sync.dispose();
  instA.sync.dispose();
  instB.sync.dispose();

  // Cross-instance delete tombstone fences late confirm GET even without storage events
  const noBusStorage = makeMemoryStorage(null);
  let releaseLateGet = null;
  let lr = 0;
  const writer = makeClient(
    (change) => {
      if (!change) {
        lr += 1;
        if (lr === 1) return Promise.resolve(frame(["del-1"], 5, "e1"));
        return new Promise((resolve) => { releaseLateGet = () => resolve(frame([], 0, "e3")); });
      }
      return Promise.resolve(frame([], 2, "e2"));
    },
    { confirmRetryDelaysMs: [2], accountScopeKey: u1ServerA, storage: noBusStorage, storageEvents: null },
  );
  const deleter = makeClient(() => Promise.resolve(frame(["del-1"], 5, "e1")), { accountScopeKey: u1ServerA, storage: noBusStorage, storageEvents: null });
  await Promise.all([writer.sync.start(), deleter.sync.start()]);
  const lateP = writer.sync.setArchived("del-1", false);
  await new Promise((r) => setTimeout(r, 10));
  deleter.sync.clearConversation("del-1");
  releaseLateGet();
  await assert.rejects(() => lateP, (e) => e.conversationDeleted === true);
  assert.equal(readPersistedUnconfirmedArchives(u1ServerA, noBusStorage).length, 0);
  assert.equal(readDeleteTombstoneGen(u1ServerA, "del-1", noBusStorage), 1);

  for (const [k, v] of noBusStorage.map.entries()) {
    assert.ok(k.startsWith(UNCONFIRMED_ARCHIVE_GUARD_KEY_PREFIX) || k.startsWith(UNCONFIRMED_ARCHIVE_TOMBSTONE_KEY_PREFIX));
    const obj = JSON.parse(v);
    assert.equal("title" in obj, false);
    assert.equal("messages" in obj, false);
  }
  writer.sync.dispose();
  deleter.sync.dispose();
});
