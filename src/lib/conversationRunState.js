/** Tab run projection. Inbox booleans have neither identity in snapshots nor an
 * ordering revision: treat them as invalidations, never as last-writer truth.
 * Existing sanitized /meta reads reconcile them (including pre-snapshot queued
 * deltas). No polling. Stream terminal evidence is scoped to a run, not loading.
 */
export function createConversationRunState({ read, publish }) {
  const entries = new Map();
  let epoch = 0;
  const tokenEpoch = new WeakMap();
  const entry = id => {
    if (!entries.has(id)) entries.set(id, { run: '', ended: new Set(), pending: new Set(), version: 0, request: 0 });
    return entries.get(id);
  };
  const emit = () => publish(Object.fromEntries([...entries].filter(([, s]) => s.run || s.pending.size).map(([id]) => [id, true])));
  const beginRead = id => {
    const s = entry(id);
    return { epoch, version: s.version, request: ++s.request };
  };
  const snapshot = (id, ticket, conversation) => {
    const s = entry(id);
    if (!conversation || !ticket || ticket.epoch !== epoch || ticket.version !== s.version || ticket.request !== s.request) return;
    const rid = String(conversation.active_chat_v2_run_id || '').trim();
    if (s.run && s.run !== rid) s.ended.add(s.run);
    s.run = s.ended.has(rid) ? '' : rid;
    // Pending requests are not server runs yet. Their own session owns release.
    emit();
  };
  const reconcile = async id => {
    const ticket = beginRead(id);
    try {
      const result = await read(id);
      snapshot(id, ticket, result?.notFound ? {} : result?.conversation);
    } catch { /* Preserve evidence on transport failure; next existing signal retries. */ }
  };
  const panel = (id, _streaming, event = {}) => {
    if (!id) return;
    const s = entry(id), rid = String(event.runId || '').trim();
    if (event.type === 'read') return beginRead(id);
    if (event.type === 'snapshot') return snapshot(id, event.ticket, event.conversation);
    if (event.type === 'begin') { tokenEpoch.set(event.token, epoch); s.pending.add(event.token); }
    else if (event.token && tokenEpoch.get(event.token) !== epoch) return;
    if (event.type === 'run') {
      s.pending.delete(event.token);
      if (rid && !s.ended.has(rid)) {
        // A second stream can replay an older run. Resolve competing identities
        // with canonical state rather than assuming UUIDs encode chronology.
        if (s.run && s.run !== rid) { void reconcile(id); return; }
        s.run = rid;
      }
    } else if (event.type === 'done') {
      s.pending.delete(event.token);
      if (rid) s.ended.add(rid);
      if (s.run === rid) s.run = '';
    } else if (event.type === 'release') {
      s.pending.delete(event.token);
      // Abort/unmount/transport EOF is not proof the server stopped.
    } else if (event.type !== 'begin') return;
    s.version++;
    emit();
    // A first replay frame may arrive after an idle snapshot even if this client
    // never knew that old run. Confirm its identity once, not on every token.
    if (event.type === 'release' || event.type === 'run') void reconcile(id);
  };
  const inbox = event => {
    if (event.type === 'conversation_run' && event.conversation_id) return reconcile(String(event.conversation_id));
    if (event.type === 'inbox_snapshot') {
      const ids = new Set([...entries.keys(), ...Object.keys(event.running || {})]);
      return Promise.all([...ids].map(reconcile));
    }
  };
  return { panel, inbox, reset() { epoch++; entries.clear(); emit(); } };
}
