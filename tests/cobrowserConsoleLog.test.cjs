'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  attachConsoleLog, queryConsoleLog, clearConsoleLog, operateConsoleLog,
  MAX_ENTRIES, MAX_MESSAGE_CHARS, MAX_RESULT_ENTRIES,
} = require('../main/cobrowserConsoleLog');

function fixture() {
  const wc = new EventEmitter();
  wc.isDestroyed = () => false;
  const win = { _navSeq: 1, view: { webContents: wc } };
  attachConsoleLog(win);
  return { win, wc };
}

test('captures host console events with explicit session and document boundaries', () => {
  const { win, wc } = fixture();
  wc.emit('console-message', {}, { level: 'warning', message: 'first', sourceId: 'https://x.invalid/a.js?token=secret#x', lineNumber: 7 });
  win._navSeq = 2;
  wc.emit('console-message', {}, 3, 'Uncaught TypeError: bad', 11, 'https://x.invalid/b.js');
  const result = queryConsoleLog(win);
  assert.equal(result.ok, true);
  assert.match(result.capture_id, /^[a-f0-9]{16}$/);
  assert.equal(result.capture_scope, 'ordinary_window_memory_only');
  assert.deepEqual(result.entries.map(e => [e.level, e.type, e.document_seq]), [
    ['warn', 'console', 1], ['error', 'exception', 2],
  ]);
  assert.equal(result.entries[0].source, 'https://x.invalid/a.js');
  assert.equal(result.next_seq, 3);
});

test('supports bounded incremental/filter output and reports dropped entries', () => {
  const { win, wc } = fixture();
  for (let i = 0; i < MAX_ENTRIES + 12; i++) wc.emit('console-message', {}, 1, `line-${i}`, i, 'inline');
  const result = queryConsoleLog(win, { since_seq: 10, levels: ['info'], limit: 1000 });
  assert.equal(result.entries.length, MAX_RESULT_ENTRIES);
  assert.equal(result.dropped_entries, 12);
  assert.equal(result.truncated, true);
  assert(result.oldest_seq > 1);
});

test('truncates individual messages and rejects unknown levels', () => {
  const { win, wc } = fixture();
  wc.emit('console-message', {}, 0, 'x'.repeat(MAX_MESSAGE_CHARS + 50), 0, 'inline');
  assert.match(queryConsoleLog(win).entries[0].message, /\[truncated\]$/);
  assert.deepEqual(queryConsoleLog(win, { levels: ['fatal'] }).error, 'invalid_console_level');
});

test('filters all, current, and specified document generations without changing legacy defaults', () => {
  const { win, wc } = fixture();
  wc.emit('console-message', {}, 1, 'document-one', 1, 'inline');
  win._navSeq = 2;
  wc.emit('console-message', {}, 1, 'document-two', 2, 'inline');
  assert.deepEqual(queryConsoleLog(win).entries.map(e => e.message), ['document-one', 'document-two']);
  const current = queryConsoleLog(win, { document_scope: 'current' });
  assert.equal(current.selected_document_seq, 2);
  assert.deepEqual(current.entries.map(e => e.message), ['document-two']);
  assert.deepEqual(queryConsoleLog(win, { document_scope: 'specified', document_seq: 1 }).entries.map(e => e.message), ['document-one']);
  assert.equal(queryConsoleLog(win, { document_scope: 'specified' }).error, 'document_seq_required');
  assert.deepEqual(queryConsoleLog(win, { document_scope: 'current', document_seq: 0 }).entries.map(e => e.message), ['document-two']);
  assert.equal(queryConsoleLog(win, { document_scope: 'future' }).error, 'invalid_document_scope');
});

test('explicit clear preserves the monotonic cursor and reports atomic clear boundaries', () => {
  const { win, wc } = fixture();
  wc.emit('console-message', {}, 1, 'before-one', 1, 'inline');
  wc.emit('console-message', {}, 1, 'before-two', 2, 'inline');
  const captureId = queryConsoleLog(win).capture_id;
  const cleared = operateConsoleLog(win, { action: 'clear' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.capture_id, captureId);
  assert.equal(cleared.cleared_entries, 2);
  assert.equal(cleared.cleared_through_seq, 2);
  assert.equal(cleared.next_seq, 3);
  assert.equal(cleared.clear_generation, 1);
  wc.emit('console-message', {}, 2, 'after', 3, 'inline');
  const after = operateConsoleLog(win);
  assert.deepEqual(after.entries.map(e => [e.seq, e.message]), [[3, 'after']]);
  assert.equal(after.oldest_seq, 3);
  assert.equal(after.cleared_through_seq, 2);
  assert.equal(after.clear_generation, 1);
  assert.equal(after.dropped_entries, 0, 'explicit clears are not overflow drops');
});

test('clear ignores strict-gateway query fillers and invalid actions do not mutate the buffer', () => {
  const { win, wc } = fixture();
  wc.emit('console-message', {}, 1, 'keep', 1, 'inline');
  const cleared = clearConsoleLog(win, {
    levels: [], since_seq: 0, limit: 1, document_scope: 'all', document_seq: 0,
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared_entries, 1);
  wc.emit('console-message', {}, 1, 'keep-again', 2, 'inline');
  assert.equal(operateConsoleLog(win, { action: 'remove' }).error, 'invalid_console_action');
  assert.deepEqual(queryConsoleLog(win).entries.map(e => e.message), ['keep-again']);
});
