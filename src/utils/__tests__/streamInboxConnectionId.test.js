import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { runInboxStreamLoop } from "../../lib/streamInbox.js";
import { createConversationArchiveSync } from "../conversationArchives.js";

function waitFor(pred, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`Timeout waiting for ${label}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test("real runInboxStreamLoop binds connectionId per HTTP stream, ignores duplicate inbox_snapshot, and converges with archive sync", async () => {
  // Minimal browser shims for streamInbox.js (appForeground + window events)
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  const listeners = new Map();
  globalThis.window = {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    dispatchEvent() {},
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  };

  let streamCount = 0;
  let serverArchiveState = { conversation_ids: ["newer-5"], epoch: "e1", seq: 5 };
  let getCount = 0;
  let holdPut = null;
  const activeResponses = new Set();

  const server = http.createServer((req, res) => {
    if (req.url === "/core/chat/inbox/stream") {
      streamCount += 1;
      const myStream = streamCount;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      activeResponses.add(res);
      res.on("close", () => activeResponses.delete(res));

      if (myStream === 1) {
        // Conn 1: send inbox_snapshot, delayed stale archive seq=4, duplicate inbox_snapshot, another stale seq=3
        res.write(`data: ${JSON.stringify({ type: "inbox_snapshot", running: {}, unread: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "conversation_archives", conversation_ids: ["stale-4"], epoch: "e1", seq: 4 })}\n\n`);
        setTimeout(() => {
          if (res.writableEnded) return;
          res.write(`data: ${JSON.stringify({ type: "inbox_snapshot", running: {}, unread: {} })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "conversation_archives", conversation_ids: ["stale-3"], epoch: "e1", seq: 3 })}\n\n`);
        }, 60);
      } else if (myStream === 2) {
        // Conn 2: send malformed first archive frame, then valid rollback frame seq=2
        res.write(`data: ${JSON.stringify({ type: "inbox_snapshot", running: {}, unread: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "conversation_archives", conversation_ids: "corrupt", seq: -1 })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "conversation_archives", conversation_ids: ["rolled-back-2"], epoch: "e1", seq: 2 })}\n\n`);
      } else if (myStream === 3) {
        // Conn 3: reconnect during in-flight PUT (returns current seq=2 without rolling back)
        res.write(`data: ${JSON.stringify({ type: "inbox_snapshot", running: {}, unread: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "conversation_archives", ...serverArchiveState })}\n\n`);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const seenEvents = [];
  const states = [];
  const sync = createConversationArchiveSync({
    request: async (change) => {
      if (!change) {
        getCount += 1;
        return { ...serverArchiveState, conversation_ids: [...serverArchiveState.conversation_ids] };
      }
      if (holdPut) {
        return new Promise((resolve) => {
          holdPut = () => {
            serverArchiveState = {
              conversation_ids: [change.id, ...serverArchiveState.conversation_ids],
              epoch: serverArchiveState.epoch,
              seq: serverArchiveState.seq + 1,
            };
            resolve({ ...serverArchiveState, conversation_ids: [...serverArchiveState.conversation_ids] });
          };
        });
      }
      serverArchiveState = {
        conversation_ids: [change.id, ...serverArchiveState.conversation_ids],
        epoch: serverArchiveState.epoch,
        seq: serverArchiveState.seq + 1,
      };
      return { ...serverArchiveState, conversation_ids: [...serverArchiveState.conversation_ids] };
    },
    onChange: (s) => states.push(s),
    onError: (e) => { throw e; },
  });

  // 1. Initial GET gets seq=5 BEFORE SSE conn 1's delayed seq=4 arrives
  await sync.start();
  assert.equal(getCount, 1);
  assert.deepEqual(states.at(-1).archiveIds, ["newer-5"]);

  const stop = runInboxStreamLoop(baseUrl, (ev, meta) => {
    seenEvents.push({ type: ev.type, seq: ev.seq, connectionId: meta?.connectionId });
    if (ev.type === "conversation_archives") {
      sync.receive(ev, { connectionId: meta?.connectionId });
    }
  });

  try {
    // Wait for both inbox_snapshots & stale seq=4 / seq=3 on conn 1
    await waitFor(
      () => seenEvents.filter((e) => e.connectionId === 1 && e.type === "conversation_archives").length >= 2,
      "conn 1 frames",
    );
    await new Promise((r) => setTimeout(r, 80));

    // All conn 1 events shared connectionId=1 even across duplicate inbox_snapshot
    assert.ok(seenEvents.every((e) => e.connectionId === 1));
    // Delayed seq=4 triggered ONE fresh GET confirmation (#2); duplicate inbox_snapshot + seq=3 did NOT trigger a 3rd GET!
    assert.equal(getCount, 2);
    assert.ok(states.every((s) => !s.archiveIds.includes("stale-4") && !s.archiveIds.includes("stale-3")));
    assert.deepEqual(states.at(-1).archiveIds, ["newer-5"]);

    // 2. Server truly rolls back to seq=2 and closes conn 1 -> streamInbox reconnects as conn 2
    serverArchiveState = { conversation_ids: ["rolled-back-2"], epoch: "e1", seq: 2 };
    for (const r of activeResponses) r.end();

    // Trigger foreground wake so reconnect happens immediately instead of waiting 2s
    setTimeout(() => {
      for (const fn of listeners.get("focus") || []) fn();
    }, 30);

    await waitFor(() => states.at(-1).seq === 2, "conn 2 confirmed rollback to seq=2");
    // Malformed first frame on conn 2 did NOT consume first-frame marker; valid seq=2 confirmed via GET #3
    assert.equal(getCount, 3);
    assert.deepEqual(states.at(-1).archiveIds, ["rolled-back-2"]);
    assert.ok(seenEvents.some((e) => e.connectionId === 2));

    // 3. Start an in-flight PUT, disconnect & reconnect SSE as conn 3, then finish PUT
    holdPut = () => {};
    const putPromise = sync.setArchived("added-during-reconnect", true);
    await new Promise((r) => setTimeout(r, 30));

    for (const r of activeResponses) r.end();
    setTimeout(() => {
      for (const fn of listeners.get("focus") || []) fn();
    }, 30);

    await waitFor(
      () => seenEvents.some((e) => e.connectionId === 3 && e.type === "conversation_archives"),
      "conn 3 reconnect during in-flight PUT",
    );

    // Finish PUT -> seq=3 MUST be accepted and NOT dropped!
    holdPut();
    await putPromise;
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(states.at(-1).seq, 3);
    assert.deepEqual(states.at(-1).archiveIds, ["added-during-reconnect", "rolled-back-2"]);
  } finally {
    stop();
    sync.dispose();
    for (const r of activeResponses) r.end();
    await new Promise((resolve) => server.close(resolve));
    globalThis.window = origWindow;
    globalThis.document = origDoc;
  }
});

test("R2 Finding 1 over real HTTP+SSE: GET seq=5 -> delayed SSE seq=4 triggers confirm GET -> normal SSE seq=6 -> confirm GET returning seq=5 MUST NOT roll back seq=6", async () => {
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };

  const activeResponses = new Set();
  let sseRes = null;
  let releaseConfirmGet = null;
  let getCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/core/chat/inbox/stream" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
      sseRes = res;
      activeResponses.add(res);
      req.on("close", () => activeResponses.delete(res));
      res.write(`data: ${JSON.stringify({ type: "inbox_snapshot", running: {}, unread: {} })}\n\n`);
      // Delayed first frame seq=4 on real SSE stream!
      res.write(`data: ${JSON.stringify({ type: "conversation_archives", conversation_ids: ["stale-4"], epoch: "e1", seq: 4 })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const states = [];
  const sync = createConversationArchiveSync({
    request: async () => {
      getCount += 1;
      if (getCount === 1) {
        return { conversation_ids: ["v5"], epoch: "e1", seq: 5 };
      }
      // Confirm GET #2 is held until after normal SSE seq=6 arrives, then returns stale seq=5
      await new Promise((resolve) => { releaseConfirmGet = resolve; });
      return { conversation_ids: ["v5"], epoch: "e1", seq: 5 };
    },
    onChange: (s) => states.push(s),
    onError: (e) => { throw e; },
  });

  await sync.start();
  assert.equal(states.at(-1).seq, 5);

  const stop = runInboxStreamLoop(baseUrl, (ev, meta) => {
    if (ev.type === "conversation_archives") {
      sync.receive(ev, { connectionId: meta?.connectionId });
    }
  });

  try {
    // Wait for delayed SSE seq=4 to trigger confirm GET #2
    await waitFor(() => getCount === 2 && typeof releaseConfirmGet === "function", "confirm GET #2 started");

    // Push normal SSE seq=6 on the SAME real HTTP SSE stream while confirm GET #2 is in flight!
    sseRes.write(`data: ${JSON.stringify({ type: "conversation_archives", conversation_ids: ["v5", "v6"], epoch: "e1", seq: 6 })}\n\n`);
    await waitFor(() => states.at(-1).seq === 6, "normal SSE seq=6 applied");

    // Now release confirm GET #2 returning stale seq=5 -> MUST NOT roll back seq=6!
    releaseConfirmGet();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(states.at(-1).seq, 6);
    assert.deepEqual(states.at(-1).archiveIds, ["v5", "v6"]);
  } finally {
    stop();
    sync.dispose();
    for (const r of activeResponses) r.end();
    await new Promise((resolve) => server.close(resolve));
    globalThis.window = origWindow;
    globalThis.document = origDoc;
  }
});
