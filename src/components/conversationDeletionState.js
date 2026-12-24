export function isConversationDeleting(conv) {
  if (!conv || typeof conv !== 'object') return false;
  return Boolean(conv.deleting) || conv.deletion_state === 'deleting';
}

export function isDeletePendingRecoveryError(err) {
  const msg = String(err?.message || err || '');
  const code = String(err?.code || err?.detail?.code || '');
  return (
    code === 'conversation_delete_pending_recovery' ||
    code === 'conversation_delete_in_progress' ||
    msg.includes('conversation_delete_pending_recovery') ||
    msg.includes('删除中状态')
  );
}

export function markConversationDeletingInList(list, conversationId, errorMessage = '') {
  if (!Array.isArray(list)) return list;
  const target = String(conversationId);
  return list.map((c) => {
    if (!c || String(c.id) !== target) return c;
    return {
      ...c,
      deleting: true,
      deletion_state: 'deleting',
      deletion_retryable: true,
      deletion_error: errorMessage || c.deletion_error || null,
    };
  });
}
