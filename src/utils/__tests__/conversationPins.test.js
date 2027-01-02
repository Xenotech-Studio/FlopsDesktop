import { test } from "node:test";
import assert from "node:assert/strict";
import { createPinSync, applyPinOperations, pinOperationsBetween } from "../conversationPins.js";

const frame = (ids, seq, initialized = true) => ({ conversation_ids: ids, seq, initialized });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function client(request) {
  const views = [], errors = [];
  const sync = createPinSync({ request, onChange: ids => views.push(ids), onError: e => errors.push(e) });
  return { sync, views, errors, ids: () => views[views.length - 1] };
}

test('rapid add/remove/add stays serial and old HTTP/SSE cannot undo the last click', async () => {
  const calls = [], responses = [deferred(), deferred(), deferred()];
  const c = client(ops => {
    if (!ops) return Promise.resolve(frame([], 0));
    calls.push(ops);
    return responses[calls.length - 1].promise;
  });
  await c.sync.start();
  c.sync.mutate([{ op: 'add', id: 'a' }]);
  c.sync.mutate([{ op: 'remove', id: 'a' }]);
  c.sync.mutate([{ op: 'add', id: 'a' }]);
  assert.equal(calls.length, 1);
  c.sync.receive(frame(['a'], 1));
  responses[0].resolve(frame(['a'], 1));
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(c.ids(), ['a']);
  c.sync.receive(frame([], 2));
  responses[1].resolve(frame([], 2));
  await flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(c.ids(), ['a']);
  responses[2].resolve(frame(['a'], 3));
  await flush();
  c.sync.receive(frame([], 2));
  assert.deepEqual(c.ids(), ['a']);
  assert.ok(c.views.slice(3).every(ids => ids.join() === 'a'));
});

test('newer device snapshot wins over a delayed response without echo writes', async () => {
  const response = deferred();
  let writes = 0;
  const c = client(ops => {
    if (!ops) return Promise.resolve(frame(['a'], 1));
    writes++;
    return response.promise;
  });
  await c.sync.start();
  c.sync.mutate([{ op: 'add', id: 'b' }]);
  c.sync.receive(frame(['b', 'c'], 3)); // other device removed a and added c
  response.resolve(frame(['a', 'b'], 2));
  await flush();
  assert.deepEqual(c.ids(), ['b', 'c']);
  assert.equal(writes, 1);
});

test('reconnect snapshot restores full order and ignores stale queued frames', async () => {
  let requests = 0;
  const c = client(() => { requests++; return Promise.resolve(frame(['a', 'b'], 2)); });
  await c.sync.start();
  c.sync.receive(frame(['d', 'b', 'c', 'a'], 12));
  c.sync.receive(frame(['a'], 9));
  assert.deepEqual(c.ids(), ['d', 'b', 'c', 'a']);
  assert.equal(requests, 1);
});

test('cleared initialized state never uploads legacy tabs', async () => {
  const calls = [];
  const c = client(ops => { calls.push(ops); return Promise.resolve(frame([], 7)); });
  await c.sync.start(['a', 'b']);
  assert.deepEqual(c.ids(), []);
  assert.equal(calls.length, 1);
});

test('first migration uploads ordered legacy IDs and preserves a newer SSE snapshot', async () => {
  const response = deferred(), calls = [];
  const c = client(ops => {
    calls.push(ops);
    return ops ? response.promise : Promise.resolve(frame([], 0, false));
  });
  const starting = c.sync.start(['b', 'a']);
  await flush();
  assert.deepEqual(calls[1], [{ op: 'initialize', conversation_ids: ['b', 'a'] }]);
  c.sync.receive(frame(['a', 'b', 'c'], 2));
  response.resolve(frame(['b', 'a'], 1));
  await starting;
  assert.deepEqual(c.ids(), ['a', 'b', 'c']);
});

test('actions queued during bootstrap apply after the initial snapshot', async () => {
  const initial = deferred(), calls = [];
  const c = client(ops => {
    if (!ops) return initial.promise;
    calls.push(ops);
    return Promise.resolve(frame(['b'], 2));
  });
  const starting = c.sync.start();
  c.sync.mutate([{ op: 'remove', id: 'a' }]);
  assert.equal(calls.length, 0);
  initial.resolve(frame(['a', 'b'], 1));
  await starting;
  await flush();
  assert.deepEqual(c.ids(), ['b']);
  assert.equal(calls.length, 1);
});

test('ambiguous HTTP failure reconciles then continues the queued intent', async () => {
  let reads = 0, writes = 0;
  const first = deferred();
  const c = client(ops => {
    if (!ops) return Promise.resolve(++reads === 1 ? frame([], 0) : frame(['a', 'b'], 2));
    return ++writes === 1 ? first.promise : Promise.resolve(frame(['b'], 3));
  });
  await c.sync.start();
  c.sync.mutate([{ op: 'add', id: 'a' }]);
  c.sync.mutate([{ op: 'remove', id: 'a' }]);
  first.reject(new Error('connection lost after commit'));
  await flush();
  assert.deepEqual(c.ids(), ['b']);
  assert.equal(writes, 2);
  assert.equal(c.errors.length, 1);
});

test('disposed account ignores delayed responses and stops its queue', async () => {
  const response = deferred();
  let writes = 0;
  const c = client(ops => {
    if (!ops) return Promise.resolve(frame([], 0));
    writes++;
    return response.promise;
  });
  await c.sync.start();
  c.sync.mutate([{ op: 'add', id: 'a' }]);
  c.sync.mutate([{ op: 'add', id: 'b' }]);
  c.sync.dispose();
  const count = c.views.length;
  response.resolve(frame(['a'], 1));
  await flush();
  c.sync.receive(frame(['z'], 99));
  assert.equal(c.views.length, count);
  assert.equal(writes, 1);
});

test('reorder operations preserve unrelated device additions and do not resurrect removals', () => {
  const ops = pinOperationsBetween(['a', 'b', 'c'], ['c', 'a', 'b']);
  assert.deepEqual(applyPinOperations(['a', 'b', 'c', 'remote'], ops), ['c', 'a', 'b', 'remote']);
  assert.deepEqual(applyPinOperations(['a', 'b', 'remote'], ops), ['a', 'b', 'remote']);
  assert.deepEqual(pinOperationsBetween(['a', 'b'], ['a', 'b']), []);
});

test('malformed snapshots cannot erase the valid list', async () => {
  const c = client(() => Promise.resolve(frame(['a'], 1)));
  await c.sync.start();
  for (const invalid of [null, frame({}, 9), frame([null], 9), frame(['b'], 1.5)]) c.sync.receive(invalid);
  assert.deepEqual(c.ids(), ['a']);
});

test('collapse queue projects rapid clicks over SSE without echo or stale rollback', async () => {
  const responses = [deferred(), deferred()];
  let writes = 0;
  let visible;
  const sync = createPinSync({
    request: ops => ops ? responses[writes++].promise : Promise.resolve({ ...frame(['a', 'b'], 1), collapsed_ids: [] }),
    onChange: (ids, seq, collapsed) => { visible = { ids, collapsed }; },
    onError: error => { throw error; },
  });
  await sync.start();
  sync.mutate([{ op: 'set_collapsed', id: 'a', collapsed: true }]);
  assert.deepEqual(visible.collapsed, ['a']);
  sync.mutate([{ op: 'set_collapsed', id: 'a', collapsed: false }]);
  sync.receive({ ...frame(['a', 'b'], 2), collapsed_ids: ['a'] });
  assert.deepEqual(visible.collapsed, []);
  responses[0].resolve({ ...frame(['a', 'b'], 2), collapsed_ids: ['a'] });
  await flush();
  sync.receive({ ...frame(['a', 'b'], 4), collapsed_ids: ['b'] });
  responses[1].resolve({ ...frame(['a', 'b'], 3), collapsed_ids: [] });
  await flush();
  assert.deepEqual(visible, { ids: ['a', 'b'], collapsed: ['b'] });
  assert.equal(writes, 2);
});

test('saved desktop collapse migrates once, empty server state and mobile reads do not upload', async () => {
  for (const collapsedIds of [undefined, []]) {
    const calls = [];
    const c = client(ops => {
      calls.push(ops);
      return Promise.resolve({ ...frame(['a'], ops ? 2 : 1), ...(ops ? { collapsed_ids: ['a'] } : collapsedIds ? { collapsed_ids: collapsedIds } : {}) });
    });
    await c.sync.start([], ['a']);
    assert.equal(calls.length, collapsedIds ? 1 : 2);
    if (!collapsedIds) assert.deepEqual(calls[1], [{ op: 'initialize_collapsed', collapsed_ids: ['a'] }]);
  }
  let calls = 0;
  const c = client(() => { calls++; return Promise.resolve(frame(['a'], 1)); });
  await c.sync.start();
  c.sync.receive({ ...frame(['a'], 2), collapsed_ids: ['a'] });
  assert.equal(calls, 1);
});

test('remove and re-add clears collapse in optimistic projection', async () => {
  let collapsed;
  const response = deferred();
  const sync = createPinSync({
    request: ops => ops ? response.promise : Promise.resolve({ ...frame(['a'], 1), collapsed_ids: ['a'] }),
    onChange: (ids, seq, value) => { collapsed = value; },
    onError: error => { throw error; },
  });
  await sync.start();
  sync.mutate([{ op: 'remove', id: 'a' }, { op: 'add', id: 'a' }]);
  assert.deepEqual(collapsed, []);
  sync.dispose();
  response.resolve({ ...frame(['a'], 2), collapsed_ids: [] });
});

test('old-schema bootstrap keeps migration seeds distinguishable until server confirms collapse', async () => {
  const migration = deferred();
  const views = [];
  const sync = createPinSync({
    request: ops => ops ? migration.promise : Promise.resolve(frame(['a'], 1)),
    onChange: (ids, seq, collapsed, initialized) => views.push({ collapsed, initialized }),
    onError: () => {},
  });
  const starting = sync.start([], ['a']);
  await flush();
  sync.receive(frame(['a'], 2));
  assert.deepEqual(views[views.length - 1], { collapsed: [], initialized: false });
  migration.reject(new Error('offline'));
  await starting;
  sync.receive({ ...frame(['a'], 3), collapsed_ids: [] });
  assert.deepEqual(views[views.length - 1], { collapsed: [], initialized: true });
});


test('cached tabs render during blocked bootstrap and survive failure without writes', async () => {
  const initial = deferred(), views = [], errors = [], calls = [];
  const sync = createPinSync({ cachedIds: ['cached'], cachedCollapsedIds: ['cached'],
    request: ops => { calls.push(ops); return initial.promise; },
    onChange: (ids, seq, collapsed) => views.push({ ids, seq, collapsed }),
    onError: error => errors.push(error),
  });
  const starting = sync.start();
  assert.deepEqual(views.at(-1), { ids: ['cached'], seq: -1, collapsed: ['cached'] });
  initial.reject(new Error('timeout'));
  await starting;
  assert.equal(errors.length, 1);
  assert.deepEqual(calls, [undefined]);
  assert.deepEqual(views.at(-1).ids, ['cached']);
  sync.receive({ ...frame([], 1), collapsed_ids: [] });
  assert.deepEqual(views.at(-1).ids, [], 'server clearing remains authoritative');
});

test('invalid bootstrap responses report failure instead of succeeding with an empty list', async () => {
  for (const response of [{}, { seq: 0 }, { seq: -1, conversation_ids: [] }, { seq: 0, conversation_ids: 'bad' }]) {
    const c = client(() => Promise.resolve(response));
    await c.sync.start();
    assert.equal(c.errors.length, 1);
    assert.match(c.errors[0].message, /无效数据/);
    assert.equal(c.views.length, 0);
  }
});

test('flush waits for in-flight pin mutations and removeConfirmed is non-optimistic and honest on failure', async () => {
  const addDeferred = deferred();
  const removeDeferred = deferred();
  let writes = 0;
  let readCount = 0;
  const c = client(ops => {
    if (!ops) {
      readCount += 1;
      return Promise.resolve(frame(readCount === 1 ? ['keep'] : ['keep', 'target'], readCount === 1 ? 1 : 2));
    }
    writes += 1;
    if (writes === 1) return addDeferred.promise;
    return removeDeferred.promise;
  });
  await c.sync.start();
  assert.equal(c.sync.isPinned('keep'), true);
  assert.equal(c.sync.isPinned('target'), false);

  c.sync.mutate([{ op: 'add', id: 'target' }]);
  assert.equal(c.sync.isPinned('target'), true);

  let flushed = false;
  const flushP = c.sync.flush().then(() => { flushed = true; });
  await flush();
  assert.equal(flushed, false, 'flush must wait while add is in flight');

  addDeferred.resolve(frame(['keep', 'target'], 2));
  await flushP;
  assert.equal(flushed, true);

  // removeConfirmed must NOT hide 'target' optimistically before server confirms
  const removeP = c.sync.removeConfirmed('target');
  await flush();
  assert.deepEqual(c.ids(), ['keep', 'target'], 'tab remains visible until server confirms unpin');

  removeDeferred.reject(new Error('redis down'));
  await assert.rejects(
    () => removeP,
    err => err.archiveUnpinFailed === true && err.archivedCommitted === true && err.unpinned === false,
  );
  assert.deepEqual(c.ids(), ['keep', 'target'], 'failed unpin keeps target pinned honestly');
  assert.equal(c.errors.length, 1);

  // Unpinned id returns unpinned=false without issuing any POST write
  const writesBefore = writes;
  const noop = await c.sync.removeConfirmed('not-pinned');
  assert.equal(noop.unpinned, false);
  assert.equal(writes, writesBefore);
});

test('removeConfirmed removes pinned tab only after server confirms valid frame', async () => {
  const removeDeferred = deferred();
  const c = client(ops => {
    if (!ops) return Promise.resolve({ ...frame(['keep', 'target'], 1), collapsed_ids: ['target'] });
    return removeDeferred.promise;
  });
  await c.sync.start();
  const p = c.sync.removeConfirmed('target');
  await flush();
  assert.deepEqual(c.ids(), ['keep', 'target']);
  removeDeferred.resolve({ ...frame(['keep'], 2), collapsed_ids: [] });
  const res = await p;
  assert.equal(res.unpinned, true);
  assert.deepEqual(c.ids(), ['keep']);
  assert.equal(c.sync.isPinned('target'), false);
});
