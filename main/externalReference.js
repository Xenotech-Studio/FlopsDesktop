// External Reference v1. Pure, strict input boundary; never accepts a raw FlowRef.
const crypto = require('crypto');
const MAX_BYTES = 96 * 1024;
const fail = (reason, field) => { throw Object.assign(new Error(reason), { reason, field }); };
function object(value, keys, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_params', field);
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail('invalid_params', `${field}.${key}`);
  return value;
}
function text(value, max, field, pattern) {
  if (typeof value !== 'string' || !value.length || [...value].length > max || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) || (pattern && !pattern.test(value))) fail('invalid_params', field);
  return value;
}
function urlAny(value, field) {
  text(value, 2048, field);
  let u;
  try { u = new URL(value); } catch (_) { fail('invalid_url', field); }
  if (!/^https?:\/\//i.test(value) || !['http:', 'https:'].includes(u.protocol) || u.username || u.password || !u.hostname || Buffer.byteLength(value) > 2048 || /\s|\\/.test(value)) fail('invalid_url', field);
  if (Buffer.byteLength(u.href) > 2048) fail('invalid_url', field);
  return u.href;
}
function urlHttps(value, field) {
  const normalized = urlAny(value, field);
  if (new URL(normalized).protocol !== 'https:') fail('invalid_url', field);
  return normalized;
}
function parseExternalReference(raw) {
  if (typeof raw !== 'string') fail('invalid_params', '$');
  if (Buffer.byteLength(raw) > MAX_BYTES) fail('payload_too_large', '$');
  let p;
  try { p = JSON.parse(raw); } catch (_) { fail('invalid_params', '$'); }
  object(p, ['schemaVersion', 'provider', 'type', 'requestId', 'resource', 'display', 'access', 'documentation', 'snapshot'], '$');
  if (p.schemaVersion !== 1) fail('unsupported_version', 'schemaVersion');
  const provider = text(p.provider, 48, 'provider', /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
  if (['flops', 'system', 'builtin', 'internal'].includes(provider)) fail('invalid_params', 'provider');
  const type = text(p.type, 64, 'type', /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/);
  const requestId = p.requestId === undefined ? crypto.randomUUID() : text(p.requestId, 64, 'requestId', /^[A-Za-z0-9_-]+$/);
  object(p.resource, ['uri', 'revision'], 'resource');
  const resource = { uri: urlAny(p.resource.uri, 'resource.uri') };
  if (p.resource.revision !== undefined) resource.revision = text(p.resource.revision, 128, 'resource.revision', /^[\x20-\x7e]+$/);
  const display = { title: `${type} · ${new URL(resource.uri).hostname}`, icon: 'external' };
  if (p.display !== undefined) {
    object(p.display, ['title', 'subtitle', 'icon'], 'display');
    if (p.display.title !== undefined) display.title = text(p.display.title, 160, 'display.title');
    if (p.display.subtitle !== undefined) display.subtitle = text(p.display.subtitle, 240, 'display.subtitle');
    if (p.display.icon !== undefined) {
      if (!['external', 'document', 'issue', 'workflow', 'dataset', 'link'].includes(p.display.icon)) fail('invalid_params', 'display.icon');
      display.icon = p.display.icon;
    }
  }
  let access = { mode: 'link_only' };
  if (p.access !== undefined) {
    object(p.access, p.access?.mode === 'link_only' ? ['mode'] : ['mode', 'url', 'mediaType'], 'access');
    if (!['link_only', 'public_https'].includes(p.access.mode)) fail('unsupported_access', 'access.mode');
    if (p.access.mode === 'public_https') {
      access = { mode: 'public_https', url: urlHttps(p.access.url === undefined ? resource.uri : p.access.url, 'access.url') };
      if (new URL(access.url).origin !== new URL(resource.uri).origin) fail('invalid_url', 'access.url');
      if (p.access.mediaType !== undefined) {
        if (!['text/plain', 'text/markdown', 'application/json'].includes(p.access.mediaType)) fail('invalid_params', 'access.mediaType');
        access.mediaType = p.access.mediaType;
      }
    }
  }
  const descriptor = { schemaVersion: 1, resource, display, access };
  if (p.documentation !== undefined) {
    object(p.documentation, ['url'], 'documentation');
    descriptor.documentation = { url: urlHttps(p.documentation.url, 'documentation.url') };
  }
  if (p.snapshot !== undefined) {
    object(p.snapshot, ['text', 'mediaType'], 'snapshot');
    if (typeof p.snapshot.text !== 'string' || !['text/plain', 'text/markdown'].includes(p.snapshot.mediaType)) fail('invalid_params', 'snapshot');
    if (Buffer.byteLength(p.snapshot.text) > 64 * 1024) fail('payload_too_large', 'snapshot.text');
    descriptor.snapshot = { text: p.snapshot.text, mediaType: p.snapshot.mediaType };
  }
  if (Buffer.byteLength(JSON.stringify(descriptor)) > MAX_BYTES) fail('payload_too_large', '$');
  return { requestId, kind: `external:${provider}:${type}`, descriptor };
}
function buildExternalRef(parsed, origin, at = Date.now()) {
  const { descriptor, kind } = parsed;
  const hash = crypto.createHash('sha256').update(JSON.stringify([origin, kind, descriptor])).digest('hex');
  // Include the observed origin in the existing generic pill; never imply a verified brand.
  const title = `${descriptor.display.title} · 外部资源 · ${new URL(origin).host}`;
  const content = descriptor.snapshot?.text || '';
  return {
    key: `external-ref:${hash}`, kind, title, mention_text: `@${title} [${hash.slice(0, 8)}]`,
    content_md: content, char_count: content.length, captured_at: Math.floor(at / 1000),
    source: { external: { ...descriptor, provenance: { status: 'desktop_observed', origin } } },
  };
}
module.exports = { MAX_BYTES, parseExternalReference, buildExternalRef };
