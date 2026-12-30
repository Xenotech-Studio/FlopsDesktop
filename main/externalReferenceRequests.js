const crypto = require('crypto');
const { parseExternalReference, buildExternalRef } = require('./externalReference');
// No network / storage here. Document identity and trusted host are supplied by Electron.
function createExternalReferenceRequests({ notify, grants, saveGrant, isCurrent, timeoutMs = 180000 }) {
  const pending = new Map();
  const history = new Map();
  const rates = new Map();
  function list() { return [...pending.values()].map(e => e.public); }
  function finish(e, result) {
    if (!pending.has(e.public.id)) return;
    pending.delete(e.public.id);
    clearTimeout(e.timer);
    e.result = { ...result, requestId: e.parsed.requestId };
    e.resolve(e.result);
    notify(list());
  }
  function request(raw, context) {
    let parsed;
    try { parsed = parseExternalReference(raw); }
    catch (e) { return Promise.resolve({ success: false, reason: e.reason || 'invalid_params', ...(e.field ? { field: e.field } : {}) }); }
    const error = reason => Promise.resolve({ success: false, requestId: parsed.requestId, reason });
    if (!context || !/^https?:\/\//.test(context.origin)) return error('unavailable');
    const docKey = `${context.windowId}:${context.documentId}`;
    const key = `${docKey}:${parsed.requestId}`;
    const fingerprint = JSON.stringify([parsed.kind, parsed.descriptor]);
    const old = history.get(key);
    if (old) return old.fingerprint === fingerprint ? old.promise : error('request_conflict');
    if (!context.conversationId) return error('unavailable');
    if ([...pending.values()].some(e => e.context.windowId === context.windowId)) return error('busy');
    const now = Date.now();
    const times = (rates.get(context.windowId) || []).filter(t => now - t < 60000);
    if (times.length >= 10) return Promise.resolve({ success: false, requestId: parsed.requestId, reason: 'busy', retryAfterMs: 60000 - (now - times[0]) });
    times.push(now); rates.set(context.windowId, times);
    // Bounded idempotency per document: do not evict and silently reinsert an old request.
    if ([...history.keys()].filter(k => k.startsWith(docKey + ':')).length >= 100) return error('busy');
    const id = crypto.randomUUID();
    const ref = buildExternalRef(parsed, context.origin);
    const e = { context, parsed, fingerprint, ref, claimed: false,
      public: { id, windowId: context.windowId, conversationId: context.conversationId, origin: context.origin,
        title: parsed.descriptor.display.title, uri: parsed.descriptor.resource.uri,
        kind: parsed.kind, hasSnapshot: !!parsed.descriptor.snapshot, snapshotText: parsed.descriptor.snapshot?.text || '', access: parsed.descriptor.access.mode,
        granted: grants(context.origin) },
    };
    e.promise = new Promise(resolve => { e.resolve = resolve; });
    history.set(key, e); pending.set(id, e);
    e.timer = setTimeout(() => finish(e, { success: false, reason: 'timeout' }), timeoutMs);
    notify(list());
    return e.promise;
  }
  function action(p) {
    const e = pending.get(p?.id);
    if (!e || p.conversationId !== e.context.conversationId) return { success: false, reason: 'cancelled' };
    if (p.action === 'cancel') { finish(e, { success: false, reason: p.reason === 'declined' ? 'declined' : 'cancelled' }); return { success: true }; }
    if (p.action === 'claim') {
      if (e.claimed || !isCurrent(e.context)) { finish(e, { success: false, reason: 'cancelled' }); return { success: false, reason: 'cancelled' }; }
      // Automatic admission rechecks the grant in main: it may have been revoked
      // since this request was published. Fall back to a visible confirmation.
      if (p.automatic === true && !grants(e.context.origin)) {
        e.public = { ...e.public, granted: false };
        notify(list());
        return { success: false, reason: 'authorization_required' };
      }
      // Only the trusted desktop renderer reaches this method.
      if (p.remember === true) saveGrant(e.context.origin);
      e.claimed = true;
      return { success: true, ref: e.ref };
    }
    if (p.action === 'complete' && e.claimed) {
      const success = p.success === true;
      finish(e, success ? { success: true, kind: e.parsed.kind, outcome: p.outcome === 'already_present' ? 'already_present' : 'inserted' }
        : { success: false, reason: ['unavailable', 'encrypted_unavailable', 'cancelled'].includes(p.reason) ? p.reason : 'unavailable' });
      return { success: true };
    }
    return { success: false, reason: 'forbidden' };
  }
  function abort(windowId, forget = false) {
    for (const e of [...pending.values()]) if (e.context.windowId === windowId) finish(e, { success: false, reason: 'cancelled' });
    for (const [key, e] of history) if (e.context.windowId === windowId) history.delete(key);
    if (forget) rates.delete(windowId);
  }
  function cancelUnpresented() {
    for (const e of [...pending.values()]) {
      if (!isCurrent(e.context)) finish(e, { success: false, reason: 'cancelled' });
    }
  }
  function getPendingById(id) {
    const e = pending.get(id);
    return e ? { ...e.public, claimed: Boolean(e.claimed) } : null;
  }
  function getClaimedRef(id, conversationId) {
    const e = pending.get(id);
    if (!e || !e.claimed || e.context.conversationId !== conversationId) return null;
    return e.ref;
  }
  return { request, action, list, abort, cancelUnpresented, getPendingById, getClaimedRef };
}
module.exports = { createExternalReferenceRequests };
