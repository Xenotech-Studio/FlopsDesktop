import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPinSync } from '../conversationPins.js';
import { mergePinTabMetadata, refreshPinTabMetadata } from '../pinTabMetadata.js';

test('only an explicit boolean changes cached conversation encryption', () => {
    const unknown = { id: 'a' };
    assert.deepEqual(mergePinTabMetadata(unknown, { encrypted: null }), unknown);
    const encrypted = mergePinTabMetadata(unknown, { encrypted: true });
    assert.equal(encrypted.encrypted, true);
    const plain = mergePinTabMetadata(encrypted, { encrypted: false });
    assert.equal(plain.encrypted, false);
    for (const patch of [{}, { encrypted: undefined }, { encrypted: null }, { encrypted: 'false' }]) {
        assert.equal(mergePinTabMetadata(plain, patch).encrypted, false);
        assert.equal(mergePinTabMetadata(encrypted, patch).encrypted, true);
    }
    assert.equal(refreshPinTabMetadata([unknown], new Map([['a', plain]]))[0].encrypted, false);
    assert.equal(refreshPinTabMetadata([plain], new Map([['a', unknown]]))[0].encrypted, false);
});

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
