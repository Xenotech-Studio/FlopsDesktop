// CoBrowser wait broker. The presenting conversation is captured at consent;
// only the approved tab, origin and document can report frontend updates.
const crypto = require('crypto');

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_RAW_BYTES = 16 * 1024;

function invalid(field) { const e = new Error('invalid_params'); e.reason = 'invalid_params'; if (field) e.field = field; return e; }

function cleanText(value, field, max, { required = false, multiline = false } = {}) {
  if (value === undefined || value === null) { if (required) throw invalid(field); return ''; }
  if (typeof value !== 'string') throw invalid(field);
  // Drop control/format characters (incl. bidi overrides); keep newlines only where allowed.
  const text = [...value].filter(ch => (multiline && (ch === '\n' || ch === '\t')) || !/[\p{Cc}\p{Cf}]/u.test(ch)).join('').trim();
  if (required && !text) throw invalid(field);
  if ([...text].length > max) throw invalid(field);
  return text;
}

function notificationFields(value, origin) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('notification');
  const fields = { title: 120, subtitle: 240, agentText: 600, url: 2048 };
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    const field = `notification.${key}`;
    if (!Object.hasOwn(fields, key) || typeof raw !== 'string') throw invalid(field);
    if (key === 'url') {
      try {
        const url = new URL(raw);
        if (raw.length > fields.url || !/^https?:\/\/[^/@]+(?:[/?#]|$)/i.test(raw) ||
            /[^\x21-\x7e]|\\/.test(raw) || url.username || url.password || (origin && url.origin !== origin) ||
            (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw invalid(field);
        result.url = raw;
      } catch (_) { throw invalid(field); }
    } else {
      const text = cleanText(raw, field, fields[key]);
      if (text) result[key] = text;
    }
  }
  return result;
}

function optionalInt(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw invalid(field);
  return value;
}

function parseWaitRequest(raw, origin) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RAW_BYTES) { const e = new Error('payload_too_large'); e.reason = 'payload_too_large'; throw e; }
  let p;
  try { p = JSON.parse(raw); } catch (_) { throw invalid(); }
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.getPrototypeOf(p) !== Object.prototype) throw invalid();
  const allowed = new Set(['schemaVersion', 'mode', 'requestId', 'title', 'description', 'leaseSeconds', 'maxDurationSeconds', 'notification']);
  for (const k of Object.keys(p)) if (!allowed.has(k)) throw invalid();
  if (p.schemaVersion !== 1) throw invalid('schemaVersion');
  if (p.mode !== 'backend' && p.mode !== 'frontend') throw invalid('mode');
  if (p.requestId !== undefined && (typeof p.requestId !== 'string' || !REQUEST_ID.test(p.requestId))) throw invalid('requestId');
  return {
    mode: p.mode,
    requestId: p.requestId,
    title: cleanText(p.title, 'title', 120, { required: true }),
    description: cleanText(p.description, 'description', 1000, { multiline: true }),
    leaseSeconds: optionalInt(p.leaseSeconds, 'leaseSeconds'),
    maxDurationSeconds: optionalInt(p.maxDurationSeconds, 'maxDurationSeconds'),
    ...(p.notification === undefined ? {} : { notification: notificationFields(p.notification, origin) }),
  };
}

// Server error → page-visible reason. Nothing about the user's account or conversation leaks.
function pageReason(result) {
  if (result && result.error === 'quota') return { reason: 'quota' };
  if (result && result.error === 'unsupported_mode') return { reason: 'unsupported_mode' };
  if (result && result.error === 'invalid_params') return { reason: 'invalid_params', ...(result.field ? { field: String(result.field) } : {}) };
  if (result && result.error === 'request_conflict') return { reason: 'request_conflict' };
  if (result && ['not_active', 'already_terminal', 'not_found', 'cancelled'].includes(result.error)) return { reason: result.error };
  if (result && result.error === 'too_frequent') return { reason: 'too_frequent', retryAfterMs: result.retryAfterMs };
  return { reason: 'unavailable' };
}

function createExternalWaitRequests({ notify, isCurrent, authorize, update, previewNotification, revoke = async () => {},
  cancelAuthorization = async () => {}, timeoutMs = 180000 }) {
  const pending = new Map();
  const frontend = new Map();
  const history = new Map();
  const rates = new Map();
  function list() { return [...pending.values()].map(e => e.public); }
  function finish(e, result) {
    if (!pending.has(e.public.id)) return;
    pending.delete(e.public.id);
    clearTimeout(e.timer);
    e.result = { ...result, ...(e.parsed.requestId ? { requestId: e.parsed.requestId } : {}) };
    e.resolve(e.result);
    notify(list());
  }
  function request(raw, context) {
    let parsed;
    try { parsed = parseWaitRequest(raw, context?.origin); }
    catch (e) { return Promise.resolve({ success: false, reason: e.reason || 'invalid_params', ...(e.field ? { field: e.field } : {}) }); }
    const fail = reason => Promise.resolve({ success: false, reason, ...(parsed.requestId ? { requestId: parsed.requestId } : {}) });
    if (!context || !/^https?:\/\//.test(context.origin || '')) return fail('unavailable');
    if (!context.conversationId) return fail('no_conversation');
    const docKey = `${context.windowId}:${context.documentId}`;
    const fingerprint = JSON.stringify([parsed.mode, parsed.title, parsed.description, parsed.leaseSeconds, parsed.maxDurationSeconds, parsed.notification]);
    if (parsed.requestId) {
      const old = history.get(`${docKey}:${parsed.requestId}`);
      if (old) return old.fingerprint === fingerprint && old.context.conversationId === context.conversationId ? old.promise : fail('request_conflict');
    }
    if ([...pending.values()].some(e => e.context.windowId === context.windowId)) return fail('busy');
    const now = Date.now();
    const times = (rates.get(context.windowId) || []).filter(t => now - t < 60000);
    if (times.length >= 10) return Promise.resolve({ success: false, reason: 'busy', retryAfterMs: 60000 - (now - times[0]) });
    times.push(now); rates.set(context.windowId, times);
    if ([...history.keys()].filter(k => k.startsWith(docKey + ':')).length >= 100) return fail('busy');
    const id = crypto.randomUUID();
    // The server-side idempotency key: stable across a lost authorize response for this one click.
    const serverRequestId = (parsed.mode === 'backend' && parsed.requestId) || ('auto_' + crypto.randomBytes(12).toString('hex'));
    const e = { context: { ...context }, parsed, serverRequestId, fingerprint, approving: false,
      public: { id, windowId: context.windowId, conversationId: context.conversationId, origin: context.origin, mode: parsed.mode,
        title: parsed.title, description: parsed.description,
        ...(parsed.notification === undefined ? {} : { notification: parsed.notification }),
        ...(parsed.notification !== undefined && previewNotification ? { notificationPolicy: 'checking' } : {}),
        leaseSeconds: parsed.leaseSeconds || null, maxDurationSeconds: parsed.maxDurationSeconds || null } };
    e.promise = new Promise(resolve => { e.resolve = resolve; });
    history.set(`${docKey}:${parsed.requestId || id}`, e);
    pending.set(id, e);
    e.timer = setTimeout(() => finish(e, { success: false, reason: 'timeout' }), timeoutMs);
    notify(list());
    if (e.public.notificationPolicy === 'checking') {
      const settlePreview = policy => {
        if (!pending.has(id)) return;
        e.public = { ...e.public, notificationPolicy: policy || 'unavailable' };
        notify(list());
      };
      void Promise.resolve().then(() => previewNotification(e.context)).then(settlePreview, () => settlePreview());
    }
    return e.promise;
  }
  async function approve(e) {
    e.approving = true;
    let result;
    try {
      result = await authorize(e.context, { ...e.parsed, requestId: e.serverRequestId },
        () => pending.has(e.public.id) && isCurrent(e.context), e.public.notificationPolicy);
    } catch (_) {
      if (e.parsed.mode === 'frontend') {
        void Promise.resolve(cancelAuthorization(e.context, e.serverRequestId)).catch(() => {});
      }
      result = { ok: false };
    }
    if (!pending.has(e.public.id)) {
      // Aborted (navigation / tab closed) while the server call was in flight: never hand the code to anyone.
      if (result?.ok && result.waitId) void Promise.resolve(revoke(result.waitId, e.context)).catch(() => {});
      return;
    }
    if (!result || !result.ok) { finish(e, { success: false, ...pageReason(result) }); return; }
    if (!isCurrent(e.context)) {
      void Promise.resolve(revoke(result.waitId, e.context)).catch(() => {});
      finish(e, { success: false, reason: 'cancelled' });
      return;
    }
    if (e.parsed.mode === 'frontend') {
      frontend.set(result.waitId, { context: e.context, busy: false, notificationAllowed: e.parsed.notification !== undefined, notificationPolicy: result.notificationPolicy });
      finish(e, { success: true, mode: 'frontend', waitId: result.waitId, leaseExpiresAt: result.leaseExpiresAt,
        heartbeatIntervalMs: result.heartbeatIntervalMs });
      return;
    }
    finish(e, { success: true, waitId: result.waitId, claimCode: result.claimCode,
      claimExpiresAt: result.claimExpiresAt, endpoint: result.endpoint,
      ...(typeof result.notificationSealPubkey === 'string' && result.notificationSealPubkey
        ? { notificationSealPubkey: result.notificationSealPubkey } : {}) });
  }
  function action(p) {
    const e = pending.get(p && p.id);
    if (!e || p.conversationId !== e.context.conversationId) return { success: false, reason: 'cancelled' };
    if (p.action === 'cancel') {
      if (e.approving && p.reason === 'declined') return { success: false, reason: 'busy' };
      // Only the user's own click/Esc is a decline; withdrawal (tab/conversation switch) is a cancel.
      finish(e, { success: false, reason: p.reason === 'declined' ? 'declined' : 'cancelled' });
      return { success: true };
    }
    if (p.action === 'approve') {
      if (e.public.notificationPolicy === 'checking') return { success: false, reason: 'busy' };
      if (e.approving) return { success: false, reason: 'busy' };
      // Re-check in main, not only in the renderer: same tab, same document, same origin,
      // and the same conversation is still presenting it.
      if (!isCurrent(e.context)) { finish(e, { success: false, reason: 'cancelled' }); return { success: false, reason: 'cancelled' }; }
      void approve(e);
      return { success: true };
    }
    return { success: false, reason: 'forbidden' };
  }
  async function report(operation, raw, context) {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RAW_BYTES) return { success: false, reason: 'payload_too_large' };
    let p;
    try { p = JSON.parse(raw); } catch (_) { return { success: false, reason: 'invalid_params' }; }
    if (!p || typeof p.waitId !== 'string' || !p.options || typeof p.options !== 'object' || Array.isArray(p.options)) {
      return { success: false, reason: 'invalid_params' };
    }
    const binding = frontend.get(p.waitId);
    const original = binding?.context;
    if (!context || !original || original.windowId !== context.windowId || original.documentId !== context.documentId ||
        original.origin !== context.origin || original.session !== context.session) {
      return { success: false, reason: 'forbidden' };
    }
    const allowed = operation === 'heartbeat' ? ['progress'] : ['completionId', 'outcome', 'summary', 'result', 'notification'];
    if (Object.keys(p.options).some(key => !allowed.includes(key))) return { success: false, reason: 'invalid_params' };
    if (binding.busy) return { success: false, reason: 'busy' };
    binding.busy = true;
    try {
      const { progress, completionId, outcome, summary, result } = p.options;
      let notification;
      if (p.options.notification !== undefined) {
        if (!binding.notificationAllowed) return { success: false, reason: 'forbidden' };
        try { notification = notificationFields(p.options.notification, original.origin); }
        catch (error) { return { success: false, reason: 'invalid_params', field: error.field }; }
      }
      const reply = await update(p.waitId, operation, operation === 'heartbeat'
        ? { progress } : { completion_id: completionId, outcome, summary, result, ...(notification === undefined ? {} : { notification }) }, binding);
      if (!reply.ok) return { success: false, ...pageReason(reply) };
      if (operation === 'heartbeat') return { success: true, waitId: p.waitId, leaseExpiresAt: reply.leaseExpiresAt };
      return { success: true, waitId: p.waitId, state: reply.state, resultBody: reply.resultBody, idempotent: reply.idempotent };
    } catch (_) { return { success: false, reason: 'unavailable' }; }
    finally { binding.busy = false; }
  }
  function abort(windowId, forget = false) {
    for (const e of [...pending.values()]) if (e.context.windowId === windowId) finish(e, { success: false, reason: 'cancelled' });
    for (const [key, e] of history) if (e.context.windowId === windowId) history.delete(key);
    for (const [id, binding] of frontend) if (binding.context.windowId === windowId) frontend.delete(id);
    if (forget) rates.delete(windowId);
  }
  function cancelUnpresented() {
    for (const e of pending.values()) {
      if (!isCurrent(e.context)) finish(e, { success: false, reason: 'cancelled' });
    }
  }
  return { request, action, list, abort, report, cancelUnpresented };
}

module.exports = { createExternalWaitRequests, parseWaitRequest };
