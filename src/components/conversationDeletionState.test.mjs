import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isConversationDeleting,
  isDeletePendingRecoveryError,
  markConversationDeletingInList,
} from './conversationDeletionState.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('Desktop conversationDeletionState detects deleting & pending recovery errors', () => {
  assert.equal(isConversationDeleting({ id: 'c1', deleting: true }), true);
  assert.equal(isConversationDeleting({ id: 'c1', deletion_state: 'deleting' }), true);
  assert.equal(isConversationDeleting({ id: 'c1' }), false);
  assert.equal(
    isDeletePendingRecoveryError({ message: '对话已进入删除中状态并冻结写入，后台将自动重试恢复' }),
    true,
  );
  const updated = markConversationDeletingInList([{ id: 'c1' }, { id: 'c2' }], 'c1', '503');
  assert.equal(updated[0].deleting, true);
  assert.equal(updated[0].deletion_retryable, true);
  assert.equal(updated[1].deleting, undefined);
});

test('Desktop loadHistoryList preserves deleting* fields and ConvRow wires onRetryDelete cleanly', () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.match(indexSrc, /deleting:\s*Boolean\(c\.deleting\)/);
  assert.match(indexSrc, /deletion_state:\s*c\.deletion_state/);
  assert.match(indexSrc, /deletion_error:\s*c\.deletion_error/);
  assert.match(indexSrc, /deletion_retryable:\s*Boolean\(c\.deletion_retryable\)/);

  const sidebarSrc = fs.readFileSync(path.join(__dirname, 'ConversationSidebar.jsx'), 'utf8');
  // Never pass bare string id into onDelete (which expects { id, title } for deleteTarget modal)
  assert.equal(/\bonDelete\(\s*id\s*\)/.test(sidebarSrc), false);
  assert.match(sidebarSrc, /onRetryDelete=\{onDeleteConversation\}/);
  assert.match(sidebarSrc, /onDelete\(\{\s*id,\s*title\s*\}\)/);
});
