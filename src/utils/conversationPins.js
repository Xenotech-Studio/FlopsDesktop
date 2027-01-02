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

/** Project collapse intent in queue order, including remove/re-add resetting it. */
export function projectPinState(state, operations) {
  let ids = state.conversation_ids;
  let collapsed = new Set(state.collapsed_ids || []);
  let initialized = Array.isArray(state.collapsed_ids);
  for (const op of operations) {
    ids = applyPinOperations(ids, [op]);
    if (op.op === 'initialize_collapsed' && !initialized) {
      collapsed = new Set(op.collapsed_ids);
      initialized = true;
    } else if (op.op === 'set_collapsed') {
      initialized = true;
      if (op.collapsed && ids.includes(op.id)) collapsed.add(op.id);
      else collapsed.delete(op.id);
    }
    collapsed = new Set([...collapsed].filter(id => ids.includes(id)));
  }
  return { conversation_ids: ids, collapsed_ids: ids.filter(id => collapsed.has(id)), collapse_initialized: initialized };
}

export function createPinSync({ request, onChange, onError, cachedIds = [], cachedCollapsedIds = [] }) {
  let state = { conversation_ids: [...cachedIds], collapsed_ids: [...cachedCollapsedIds], seq: -1 };
  let pending = [];
  let ready = false;
  let sending = false;
  let disposed = false;
  let startPromise = null;
  const idleWaiters = [];
  const resolveIdleWaitersIfIdle = () => {
    if (!disposed && (!ready || sending || pending.length > 0)) return;
    while (idleWaiters.length) {
      const resolve = idleWaiters.shift();
      resolve?.();
    }
  };
  const emit = () => {
    if (disposed) return;
    const projected = projectPinState(state, pending.flat());
    onChange(projected.conversation_ids, state.seq, projected.collapsed_ids, projected.collapse_initialized);
  };
  const validFrame = frame => frame && Number.isSafeInteger(frame.seq) && frame.seq >= 0 &&
    Array.isArray(frame.conversation_ids) && frame.conversation_ids.every(id => typeof id === 'string' && id) &&
    (!('collapsed_ids' in frame) || (Array.isArray(frame.collapsed_ids) &&
      frame.collapsed_ids.every(id => typeof id === 'string' && id)));
  const receive = frame => {
    if (disposed || !validFrame(frame) || frame.seq <= state.seq) return;
    state = { ...frame, conversation_ids: [...new Set(frame.conversation_ids)] };
    emit();
  };
  const drain = async () => {
    if (!ready || sending || disposed) return;
    sending = true;
    try {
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
    } finally {
      sending = false;
      resolveIdleWaitersIfIdle();
    }
  };
  const flush = async () => {
    if (disposed) return;
    if (startPromise && !ready) {
      try { await startPromise; } catch { /* start handles its own errors */ }
    }
    if (disposed || !ready) return;
    if (!sending && pending.length === 0) return;
    await new Promise(resolve => {
      idleWaiters.push(resolve);
      resolveIdleWaitersIfIdle();
    });
  };
  const isPinned = id => {
    const sid = String(id ?? '').trim();
    if (!sid) return false;
    const projected = projectPinState(state, pending.flat());
    return projected.conversation_ids.includes(sid) || projected.collapsed_ids.includes(sid);
  };
  /** Non-optimistic, awaitable unpin used as fallback when archiving against an older server
   *  that does not unpin server-side. Never hides the tab or reports success unless server confirms. */
  const removeConfirmed = async id => {
    const sid = String(id ?? '').trim();
    if (!sid) return { unpinned: false, frame: state };
    if (disposed) {
      const err = new Error('置顶同步会话已切换');
      err.disposed = true;
      throw err;
    }
    await flush();
    if (disposed) {
      const err = new Error('置顶同步会话已切换');
      err.disposed = true;
      throw err;
    }
    if (!isPinned(sid)) {
      return { unpinned: false, frame: state };
    }
    try {
      const frame = await request([{ op: 'remove', id: sid }]);
      if (disposed) {
        const err = new Error('置顶同步会话已切换');
        err.disposed = true;
        throw err;
      }
      if (!validFrame(frame)) {
        throw new Error('取消置顶接口返回了无效数据，请重试。');
      }
      receive(frame);
      emit();
      return { unpinned: true, frame };
    } catch (error) {
      if (!disposed) {
        try { receive(await request()); } catch { /* keep error honest */ }
        emit();
        const unpinErr = new Error(
          error?.message
            ? `对话已归档，但取消置顶失败：${error.message}`
            : '对话已归档，但取消置顶失败，请稍后重试或手动取消置顶。',
        );
        unpinErr.archiveUnpinFailed = true;
        unpinErr.archivedCommitted = true;
        unpinErr.unpinned = false;
        unpinErr.cause = error;
        onError(unpinErr);
        throw unpinErr;
      }
      throw error;
    }
  };
  return {
    receive,
    flush,
    isPinned,
    removeConfirmed,
    async start(legacyIds = [], legacyCollapsedIds = []) {
      const run = (async () => {
        if (cachedIds.length) emit(); // Render account cache while the authoritative snapshot is in flight.
        try {
          let frame = await request();
          if (disposed) return;
          if (!validFrame(frame)) throw new Error('已打开对话接口返回了无效数据，请重试。');
          if (!frame.initialized && legacyIds.length) {
            frame = await request([{ op: 'initialize', conversation_ids: legacyIds }]);
          }
          if (disposed) return;
          if (!validFrame(frame)) throw new Error('已打开对话接口返回了无效数据，请重试。');
          // Only a device with saved collapsed tabs claims migration. Empty mobile state
          // must not consume the desktop's one-time migration opportunity.
          if (!Array.isArray(frame.collapsed_ids) && legacyCollapsedIds.length) {
            frame = await request([{ op: 'initialize_collapsed', collapsed_ids: legacyCollapsedIds }]);
          }
          if (disposed) return;
          if (!validFrame(frame)) throw new Error('已打开对话接口返回了无效数据，请重试。');
          receive(frame);
        } catch (error) { if (!disposed) onError(error); }
        if (!disposed) {
          ready = true;
          if (pending.length) {
            void drain();
          } else {
            resolveIdleWaitersIfIdle();
          }
        }
      })();
      startPromise = run;
      return run;
    },
    mutate(operations) {
      if (disposed || !operations.length) return;
      pending.push(operations);
      emit();
      void drain();
    },
    dispose() {
      disposed = true;
      pending = [];
      resolveIdleWaitersIfIdle();
    },
  };
}
