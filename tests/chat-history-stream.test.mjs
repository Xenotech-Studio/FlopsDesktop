import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { streamChatV2SubscribeLoop } from '../src/lib/streamChat.js';

test('Desktop waits for a completion card refresh before dispatching reply text', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/history') {
      res.end('synthetic history');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"type":"history_revision","before_output":true}\n\n' +
      'data: {"content":"synthetic","_replay_from":2}\n\n' +
      'data: {"done":true}\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const trace = [];
  try {
    await streamChatV2SubscribeLoop(base, { conversation_id: 'test', run_id: 'run' }, event => {
      if (event.type === 'history_revision') {
        return fetch(base + '/history').then(res => res.text()).then(() => { trace.push('history'); });
      }
      if (event.content) trace.push('output');
    });
    assert.deepEqual(trace, ['history', 'output']);
  } finally {
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});
