'use strict';
const crypto = require('node:crypto');
const { originOf, domainOf } = require('./cobrowserData');
// Keep the stored `clipboard` key for existing read grants/denials; write never uses it.
const LABELS = { camera: '摄像头', microphone: '麦克风', geolocation: '位置', notifications: '通知', clipboard: '读取剪贴板', screen: '屏幕共享' };
function capabilities(permission, details = {}) {
  if (permission === 'media') {
    const types = details.mediaTypes || [details.mediaType];
    if (!types.length || types.some(t => !['audio', 'video'].includes(t))) return [];
    return [...new Set(types.map(t => t === 'audio' ? 'microphone' : 'camera'))];
  }
  if (permission === 'display-capture') return ['screen'];
  if (['clipboard-read', 'deprecated-sync-clipboard-read'].includes(permission)) return ['clipboard'];
  return ['geolocation', 'notifications'].includes(permission) ? [permission] : [];
}
function siteOf(url) { const origin = originOf(url); return origin ? `${new URL(origin).protocol}//${domainOf(origin)}` : null; }
function createPermissionManager({ profile, read = () => [], write = () => {}, notify = () => {}, allowedPage = () => true, stop = async () => {}, timeoutMs = 60000 }) {
  const persistent = new Map(), session = new Map(), documents = new Map(), pending = new Map(), tracked = new Map();
  try {
    for (const r of read().slice(0, 1000)) if (r?.profile === profile && originOf(r.origin) === r.origin && siteOf(r.topSite) === r.topSite && LABELS[r.type] && ['allow', 'deny'].includes(r.value)) persistent.set(key(r, r.type), r);
  } catch { /* Corrupt or missing policy never becomes allow. */ }
  function key(context, type) { return JSON.stringify([profile, context.origin, context.topSite, type]); }
  function context(wc, details, requestingOrigin) {
    if (!wc || wc.isDestroyed() || !allowedPage(wc)) return null;
    const origin = originOf(requestingOrigin || details.securityOrigin || details.requestingUrl);
    const topSite = siteOf(wc.getURL());
    if (!origin || !topSite) return null;
    return { profile, origin, topSite, wcId: wc.id };
  }
  function changed() { try { notify(); } catch {} }
  function abort(wcId) {
    documents.delete(wcId);
    for (const request of [...pending.values()]) if (request.context.wcId === wcId) finish(request, false);
  }
  function track(wc) {
    if (tracked.has(wc.id)) return;
    tracked.set(wc.id, wc);
    wc.on('did-start-navigation', (...args) => {
      const d = args[0];
      // Invalidate even for subframe navigation: grants never survive document replacement.
      if (!d?.isSameDocument) abort(wc.id);
    });
    wc.once('destroyed', () => { abort(wc.id); tracked.delete(wc.id); });
  }
  function value(c, type) {
    const k = key(c, type);
    if (persistent.get(k)?.value === 'deny' || session.get(k)?.value === 'deny') return 'deny';
    return documents.get(c.wcId)?.get(k)?.value || session.get(k)?.value || persistent.get(k)?.value;
  }
  function check(wc, permission, requestingOrigin, details = {}) {
    const c = context(wc, details, requestingOrigin), types = capabilities(permission, details);
    if (permission === 'clipboard-sanitized-write') return !!c;
    const allowed = !!c && !!types.length && types.every(type => value(c, type) === 'allow');
    if (allowed) track(wc);
    return allowed;
  }
  function finish(request, answer) {
    if (!pending.delete(request.id)) return;
    clearTimeout(request.timer);
    try { request.callback(answer); } catch {}
    changed();
  }
  function enqueue(wc, c, types, callback, sources) {
    if (pending.size >= 8 || [...pending.values()].some(r => r.context.wcId === wc.id)) { callback(false); return; }
    track(wc);
    const id = crypto.randomUUID();
    const request = { id, context: c, types, wc, callback, sources, created: Date.now() };
    request.timer = setTimeout(() => finish(request, false), timeoutMs); request.timer.unref?.();
    pending.set(id, request); changed();
  }
  function request(wc, permission, callback, details = {}) {
    const c = context(wc, details), types = capabilities(permission, details);
    // Chrome's ClipboardSanitizedWritePermissionContext defaults to ALLOW:
    // https://chromium.googlesource.com/chromium/src/+/156.0.8078.48/components/permissions/contexts/clipboard_sanitized_write_permission_context.cc
    // SECURITY: a focused page can overwrite the clipboard (e.g. a payment address).
    // Chromium does NOT universally require transient activation once write is allowed.
    // Leave Blink's secure-context/focus/Permissions Policy and any API-specific gesture
    // checks intact; never grant clipboard-read or deprecated-sync-clipboard-read here.
    // Only known HTTP(S) Cobrowser documents qualify, identically to check(). No grant saved.
    if (permission === 'clipboard-sanitized-write') { callback(!!c); return; }
    if (!c || !types.length || types.some(type => value(c, type) === 'deny')) { callback(false); return; }
    if (types.every(type => value(c, type) === 'allow')) { track(wc); callback(true); return; }
    enqueue(wc, c, types, callback);
  }
  function chooseScreen(wc, details, sources, callback) {
    const c = context(wc, details);
    if (!c || value(c, 'screen') === 'deny' || !sources.length) { callback(false); return; }
    // Never pick a display silently, even when a persistent grant exists.
    enqueue(wc, c, ['screen'], callback, sources.map(s => ({ id: s.id, name: s.name })));
  }
  function answer({ id, decision, sourceId }) {
    const r = pending.get(id);
    if (!r || r.wc.isDestroyed() || siteOf(r.wc.getURL()) !== r.context.topSite) return false;
    if (!['deny', 'once', 'session', 'always', 'cancel'].includes(decision)) return false;
    if (decision === 'cancel') { finish(r, false); return true; }
    if (r.sources && decision !== 'deny' && !r.sources.some(s => s.id === sourceId)) return false;
    // Persist only explicit long-term allows/denies; no arbitrary fields from the renderer.
    const target = decision === 'always' || decision === 'deny' ? persistent : decision === 'session' ? session : (documents.get(r.context.wcId) || new Map());
    const additions = r.types.map(type => ({ profile, origin: r.context.origin, topSite: r.context.topSite, type, value: decision === 'deny' ? 'deny' : 'allow', scope: decision === 'deny' ? 'always' : decision }));
    if (target === persistent) {
      const next = new Map(persistent);
      for (const row of additions) next.set(key(row, row.type), row);
      try { write([...next.values()]); } catch { finish(r, false); return false; }
    }
    for (const row of additions) target.set(key(row, row.type), row);
    if (decision === 'once') documents.set(r.context.wcId, target);
    finish(r, decision === 'deny' ? false : r.sources ? sourceId : true);
    return true;
  }
  async function revoke(k) {
    const row = persistent.get(k) || session.get(k) || [...documents.values()].map(m => m.get(k)).find(Boolean);
    if (!row) return false;
    // Save the deny before stopping documents, preventing immediate reacquisition/restoration.
    const deny = { ...row, value: 'deny', scope: 'always' };
    const next = new Map(persistent); next.set(k, deny); write([...next.values()]); persistent.set(k, deny); session.delete(k);
    for (const m of documents.values()) m.delete(k);
    for (const r of [...pending.values()]) if (key(r.context, row.type) === k) finish(r, false);
    const pages = [...tracked.values()].filter(wc => !wc.isDestroyed() && siteOf(wc.getURL()) === row.topSite);
    await stop(pages); changed(); return true;
  }
  async function reset(k) {
    if (!await revoke(k)) return false;
    const next = new Map(persistent); next.delete(k); write([...next.values()]); persistent.delete(k); changed(); return true;
  }
  function list() {
    const rows = new Map(persistent);
    for (const [k, row] of session) rows.set(k, row);
    for (const map of documents.values()) for (const [k, row] of map) rows.set(k, row);
    return { records: [...rows].map(([id, row]) => ({ id, ...row })), requests: [...pending.values()].map(r => ({ id: r.id, origin: r.context.origin, topSite: r.context.topSite, wcId: r.context.wcId, types: r.types, sources: r.sources || null })), labels: LABELS };
  }
  return { check, request, chooseScreen, answer, revoke, reset, list, abort, track };
}
module.exports = { createPermissionManager, capabilities, siteOf };
