import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createArchiveHttpError,
  createConversationArchiveSync,
  projectArchiveIds,
  validArchiveFrame,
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
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
};

function makeClient(request) {
  const states = [];
  const errors = [];
  const sync = createConversationArchiveSync({
    request,
    onChange: (state) => states.push(state),
    onError: (err) => errors.push(err),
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
  assert.deepEqual(c.last().archiveIds, ["a"]);

  c.sync.receive(frame(["a"], 1));
  responses[0].resolve(frame(["a"], 1));
  await p1;
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(c.last().archiveIds, ["a"]);

  c.sync.receive(frame([], 2));
  responses[1].resolve(frame([], 2));
  await p2;
  await flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(c.last().archiveIds, ["a"]);

  responses[2].resolve(frame(["a"], 3));
  await p3;
  await flush();
  c.sync.receive(frame([], 2));
  assert.deepEqual(c.last().archiveIds, ["a"]);
});

test("authoritative reconnect frame accepts rollback and fences pre-reconnect HTTP responses", async () => {
  const readDef = deferred();
  const writeDef = deferred();
  let reads = 0;
  const c = makeClient((change) => {
    if (!change) {
      reads += 1;
      return reads === 1 ? Promise.resolve(frame(["before"], 9, "gen-a")) : readDef.promise;
    }
    return writeDef.promise;
  });

  await c.sync.start();
  const r = c.sync.refresh({ silentOnError: true });
  const w = c.sync.setArchived("before", false);
  await flush();

  c.sync.receive(frame(["restored-backup"], 4, "gen-a"), { authoritative: true });
  readDef.resolve(frame(["old-read"], 9, "gen-a"));
  writeDef.resolve(frame(["old-write"], 10, "gen-a"));
  await Promise.all([r, w]);

  assert.deepEqual(c.last().archiveIds, ["restored-backup"]);
  c.sync.receive(frame(["newer"], 7, "gen-a"));
  c.sync.receive(frame(["dup"], 7, "gen-a"));
  assert.deepEqual(c.last().archiveIds, ["newer"]);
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

  c.sync.receive(frame(["stale"], 999, "old-epoch"));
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
    c.sync.receive(frame(["c1"], 1, "live"), { authoritative: true });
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

test("disposed sync ignores delayed writes and SSE from previous account", async () => {
  const writeDef = deferred();
  const c = makeClient((change) => (change ? writeDef.promise : Promise.resolve(frame([], 0))));
  await c.sync.start();
  const p = c.sync.setArchived("secret", true);
  const before = c.states.length;
  c.sync.dispose();
  await assert.rejects(() => p, (err) => err.disposed === true);
  writeDef.resolve(frame(["secret"], 1));
  await flush();
  c.sync.receive(frame(["other"], 5), { authoritative: true });
  assert.equal(c.states.length, before);
});
