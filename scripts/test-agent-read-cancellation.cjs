const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { once } = require('node:events');
const { createAgentReadRequests } = require('../main/agentReadRequests');

const sender = (id) => ({ sender: Object.assign(new EventEmitter(), { id }) });
test('IPC cancellation is scoped to sender and cleans up listeners', async () => {
  let signal;
  const reads = createAgentReadRequests(async (_path, options) => {
    signal = options.signal;
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once:true }));
  });
  const event = sender(1);
  const result = reads.read(event, { request_id:'one' }, '/core/agentf');
  const rejection = assert.rejects(result, { name:'AbortError' });
  reads.cancel(sender(2), { request_id:'one' });
  assert.equal(signal.aborted, false);
  reads.cancel(event, { request_id:'one' });
  await rejection;
  assert.equal(event.sender.listenerCount('destroyed'), 0);
  reads.cancel(event, { request_id:'one' });
});
test('destroying renderer aborts its outstanding read; ordinary reads remain compatible', async () => {
  const reads = createAgentReadRequests(async (_path, options) => {
    if (!options) return { content:'legacy' };
    await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once:true }));
  });
  const event = sender(3);
  const result = reads.read(event, { request_id:'two' }, '/core/agent/profile');
  const rejection = assert.rejects(result, { name:'AbortError' });
  event.sender.emit('destroyed');
  await rejection;
  assert.deepEqual(await reads.read(event, {}, '/core/agentf'), { content:'legacy' });
});
test('runtime cancellation covers delayed JSON body after headers, not just fetch', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type':'application/json' });
    res.write('{"content":"');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const previousUrl = process.env.FLOPS_RUNTIME_URL;
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${server.address().port}`;
  const { requestRuntime } = require('../bridge/runtimeClient');
  const controller = new AbortController();
  const originalFetch = global.fetch;
  let headersReceived;
  const headers = new Promise((resolve) => { headersReceived = resolve; });
  global.fetch = async (...args) => {
    const response = await originalFetch(...args);
    headersReceived();
    return response;
  };
  try {
    const request = requestRuntime('/core/agentf', { signal:controller.signal });
    const rejection = assert.rejects(request, { name:'AbortError' });
    await headers;
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await rejection;
  } finally {
    global.fetch = originalFetch;
    if (previousUrl === undefined) delete process.env.FLOPS_RUNTIME_URL;
    else process.env.FLOPS_RUNTIME_URL = previousUrl;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
