import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPinSync } from '../conversationPins.js';
import { refreshPinTabMetadata } from '../pinTabMetadata.js';

test('history refresh cannot undo synchronized collapse or expansion with stale cache', async () => {
  for (const initial of [false, true]) {
    const metadata = new Map([['a', { id: 'a', title: 'Old title', collapsed: initial }]]);
    let rows;
    const sync = createPinSync({
      request: async () => ({ conversation_ids: ['a', 'b'], collapsed_ids: initial ? ['a'] : [], seq: 1 }),
      onChange: (ids, seq, collapsedIds, initialized) => {
        assert.equal(initialized, true);
        rows = ids.map(id => ({ id, ...metadata.get(id), collapsed: collapsedIds.includes(id) }));
      },
      onError: error => { throw error; },
    });
    await sync.start();
    sync.receive({ type: 'conversation_pins', conversation_ids: ['a', 'b'], collapsed_ids: initial ? [] : ['a'], seq: 2 });
    metadata.set('a', { ...metadata.get('a'), title: 'Updated title' });
    rows = refreshPinTabMetadata(rows, metadata);
    assert.deepEqual(rows.map(row => row.id), ['a', 'b']);
    assert.equal(rows[0].collapsed, !initial);
    assert.equal(rows[0].title, 'Updated title');
    sync.dispose();
  }
});
