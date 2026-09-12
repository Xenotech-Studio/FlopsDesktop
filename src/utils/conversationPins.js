/** User actions enter a serial queue. HTTP and SSE snapshots share one seq guard.
 * Pending actions are projected over snapshots, so an echo cannot undo a later click.
 * Receiving a snapshot never creates a write. */
export function applyPinOperations(ids, operations) {
  const next = [...ids];
  for (const op of operations) {
    const at = next.indexOf(op.id);
    if (op.op === 'remove') {
      if (at >= 0) next.splice(at, 1);
    } else if (op.op === 'add' || op.op === 'move') {
      if (op.op === 'add' && at >= 0) continue;
      if (op.op === 'move' && (at < 0 || (op.anchor_id && !next.includes(op.anchor_id)))) continue;
      if (op.id === op.anchor_id) continue;
      if (at >= 0) next.splice(at, 1);
      const anchor = next.indexOf(op.anchor_id);
      next.splice(anchor >= 0 ? anchor + (op.after ? 1 : 0) : op.start ? 0 : next.length, 0, op.id);
    }
  }
  return next;
}

export function pinOperationsBetween(previous, next) {
  const operations = previous.filter(id => !next.includes(id)).map(id => ({ op: 'remove', id }));
  let projected = applyPinOperations(previous, operations);
  next.forEach((id, i) => {
    if (projected[i] === id) return;
    const op = { op: projected.includes(id) ? 'move' : 'add', id,
      ...(i ? { anchor_id: next[i - 1], after: true } : { start: true }) };
    operations.push(op);
    projected = applyPinOperations(projected, [op]);
  });
  return operations;
}

export function createPinSync({ request, onChange, onError }) {
  let state = { conversation_ids: [], seq: -1 };
  let pending = [];
  let ready = false;
  let sending = false;
  let disposed = false;
  const emit = () => {
    if (!disposed) onChange(applyPinOperations(state.conversation_ids, pending.flat()), state.seq);
  };
  const receive = frame => {
    if (disposed || !frame || !Number.isSafeInteger(frame.seq) || frame.seq <= state.seq ||
        !Array.isArray(frame.conversation_ids) || !frame.conversation_ids.every(id => typeof id === 'string' && id)) return;
    state = { ...frame, conversation_ids: [...new Set(frame.conversation_ids)] };
    emit();
  };
  const drain = async () => {
    if (!ready || sending || disposed) return;
    sending = true;
    while (pending.length && !disposed) {
      const operations = pending[0];
      try {
        const frame = await request(operations);
        if (disposed) break;
        pending.shift();
        receive(frame);
        emit(); // also removes projection when SSE delivered this seq first
      } catch (error) {
        if (disposed) break;
        pending.shift();
        onError(error);
        // Ambiguous network failure: reconcile from server; never replay a stale move.
        try { receive(await request()); } catch (refreshError) { onError(refreshError); }
        emit();
      }
    }
    sending = false;
  };
  return {
    receive,
    async start(legacyIds = []) {
      try {
        let frame = await request();
        if (disposed) return;
        if (!frame.initialized && legacyIds.length) {
          frame = await request([{ op: 'initialize', conversation_ids: legacyIds }]);
        }
        receive(frame);
      } catch (error) { if (!disposed) onError(error); }
      if (!disposed) { ready = true; void drain(); }
    },
    mutate(operations) {
      if (disposed || !operations.length) return;
      pending.push(operations);
      emit();
      void drain();
    },
    dispose() { disposed = true; pending = []; },
  };
}
