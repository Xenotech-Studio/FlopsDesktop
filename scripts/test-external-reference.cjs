const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseExternalReference: parse, buildExternalRef: build } = require('../main/externalReference');
const { createExternalReferenceRequests } = require('../main/externalReferenceRequests');
const input = (extra = {}) => ({ schemaVersion: 1, provider: 'hololab', type: 'workflow_node', requestId: 'test_1', resource: { uri: 'https://example.com/node/1' }, ...extra });
const raw = extra => JSON.stringify(input(extra));
const context = { windowId: 'w', documentId: 1, conversationId: 'c', origin: 'https://source.example' };
function fixture(extra = {}) {
  let list = [], saved = [];
  const broker = createExternalReferenceRequests({ notify: x => { list = x; }, grants: () => false, saveGrant: x => saved.push(x), isCurrent: () => true, ...extra });
  return { broker, get list() { return list; }, saved, action(action, extra = {}) { return broker.action({ id: list[0]?.id, conversationId: 'c', action, ...extra }); } };
}
test('strict schema rejects builtin spoofing, namespaces, dangerous fields, URLs and sizes', () => {
  const bad = [
    { kind: 'flowdoc_full' }, { source: {} }, { provenance: {} }, { credentials: {} },
    { provider: 'flops' }, { provider: 'a:b' }, { provider: 'Ａ' }, { provider: 'a'.repeat(49) },
    { type: 'x:y' }, { type: 'a'.repeat(65) }, { schemaVersion: 2 },
    { resource: { uri: 'file:///tmp/x' } }, { resource: { uri: 'https:example.com' } }, { resource: { uri: 'https://user:password@example.com' } },
    { display: { title: 'a\u202eb' } }, { display: { icon: 'https://evil.test/icon.svg' } },
    { access: { mode: 'public_https', url: 'https://other.test' } }, { access: { mode: 'link_only', headers: {} } },
    { snapshot: { text: 'x'.repeat(65537), mediaType: 'text/plain' } },
    { snapshot: { text: 'x', mediaType: 'text/html' } },
  ];
  for (const value of bad) assert.throws(() => parse(raw(value)), undefined, JSON.stringify(value).slice(0, 80));
  assert.throws(() => parse('{"__proto__":{}}'));
  assert.throws(() => parse(' '.repeat(96 * 1024 + 1)), { reason: 'payload_too_large' });
  assert.equal(parse(raw({ type: 'local_file_full' })).kind, 'external:hololab:local_file_full');
  assert.equal(parse(raw({ provider: 'x'.repeat(48), type: 'a'.repeat(64) })).kind.length, 122);
});
test('canonical descriptor, same-origin public declarations and origin-isolated keys', () => {
  const p = parse(raw({ access: { mode: 'public_https' }, snapshot: { text: '你好', mediaType: 'text/plain' } }));
  const ref = build(p, context.origin, 1000);
  assert.equal(p.descriptor.access.url, p.descriptor.resource.uri);
  assert.equal(ref.content_md, '你好'); assert.equal(ref.char_count, 2); assert.equal(ref.captured_at, 1);
  assert.equal(ref.source.external.provenance.status, 'desktop_observed');
  assert.notEqual(ref.key, build(p, 'https://other.example').key);
  assert.equal(ref.key, build(p, context.origin).key);
  assert.equal(ref.source.path, undefined);
});
test('confirmation, explicit remembering, idempotency and conflicting payloads', async () => {
  const f = fixture(); const pending = f.broker.request(raw(), context);
  assert.equal(f.list[0].origin, context.origin); assert.equal(f.list[0].granted, false);
  assert.equal(f.broker.request(raw(), context), pending);
  assert.equal((await f.broker.request(raw({ type: 'issue' }), context)).reason, 'request_conflict');
  assert.equal((await f.broker.request(raw({ requestId: 'two' }), context)).reason, 'busy');
  const claim = f.action('claim', { remember: true }); assert.equal(claim.success, true);
  assert.deepEqual(f.saved, [context.origin]);
  f.action('complete', { success: true, outcome: 'already_present' });
  assert.deepEqual(await pending, { success: true, kind: 'external:hololab:workflow_node', outcome: 'already_present', requestId: 'test_1' });
  assert.deepEqual(await f.broker.request(raw(), context), await pending);
  assert.deepEqual(await f.broker.request(raw(), { ...context, conversationId: null }), await pending);
  assert.equal(f.list.length, 0);
});
test('wrong conversation, cancellation, stale document, timeout and rate limit', async () => {
  let f = fixture(); let p = f.broker.request(raw(), context);
  assert.equal(f.broker.action({ id: f.list[0].id, conversationId: 'wrong', action: 'claim' }).success, false);
  assert.equal(f.action('complete', { success: true }).reason, 'forbidden');
  f.broker.abort('w'); assert.equal((await p).reason, 'cancelled');
  f = fixture({ isCurrent: () => false }); p = f.broker.request(raw(), context);
  assert.equal(f.action('claim').reason, 'cancelled'); assert.equal((await p).success, false);
  f = fixture({ timeoutMs: 5 }); assert.equal((await f.broker.request(raw(), context)).reason, 'timeout');
  f = fixture();
  for (let i = 0; i < 10; i++) { p = f.broker.request(raw({ requestId: 'r' + i }), context); f.action('cancel', { reason: 'declined' }); assert.equal((await p).reason, 'declined'); }
  assert.equal((await f.broker.request(raw({ requestId: 'r11' }), context)).reason, 'busy');
});
test('composer gate: unlocked encrypted insertion, missing-key refusal and target revalidation', async () => {
  const { insertExternalReferenceIntoComposer: insert } = await import('../src/utils/insertExternalReference.js');
  let current = true, calls = 0, resolve;
  const args = { isCurrent: () => current, getConversation: async () => ({ conversation: { encrypted: true } }), composer: { current: { getRefKeys: () => [] } }, records: { current: new Map() }, insertRef: () => { calls++; return true; } };
  assert.equal((await insert({}, args)).reason, 'encrypted_unavailable'); // old Core: unknown unlock state
  args.getConversation = async () => ({ conversation: { encrypted: true, locked_reason: 'missing_key' } });
  assert.equal((await insert({}, args)).reason, 'encrypted_unavailable');
  args.getConversation = async () => ({ conversation: { encrypted: true, locked_reason: null } });
  assert.equal((await insert({}, args)).outcome, 'inserted');
  assert.equal(calls, 1); calls = 0;
  args.getConversation = async () => ({ conversation: null });
  assert.equal((await insert({}, args)).reason, 'unavailable');
  args.getConversation = async () => { throw new Error('offline'); };
  assert.equal((await insert({}, args)).reason, 'unavailable');
  args.getConversation = () => new Promise(r => { resolve = r; });
  const pending = insert({}, args); current = false; resolve({ conversation: {} });
  assert.equal((await pending).reason, 'cancelled'); assert.equal(calls, 0);
  current = true; args.getConversation = async () => ({ conversation: {} });
  assert.equal((await insert({}, args)).success, true); assert.equal(calls, 1);
  args.records.current.set('old', { mention_text: '@same' });
  args.insertRef = ref => { assert.equal(ref.mention_text, '@same (2)'); return true; };
  assert.equal((await insert({ mention_text: '@same' }, args)).success, true);
});


test('automatic claim rechecks revoked grants and allows explicit confirmation', async () => {
  let allowed = true;
  const f = fixture({ grants: () => allowed });
  const pending = f.broker.request(raw(), context);
  assert.equal(f.list[0].granted, true);
  allowed = false;
  assert.equal(f.action('claim', { automatic: true }).reason, 'authorization_required');
  assert.equal(f.list[0].granted, false);
  assert.equal(f.saved.length, 0);
  assert.equal(f.action('claim', { remember: true }).success, true);
  f.action('complete', { success: true });
  assert.equal((await pending).success, true);
  assert.deepEqual(f.saved, [context.origin]);
});


test('HTTP resource identity is allowed; access and documentation remain HTTPS-only', () => {
  for (const uri of ['http://117.50.186.141:8828/nodes/1', 'https://example.com/nodes/1']) {
    const p = parse(raw({ resource: { uri } }));
    assert.equal(p.descriptor.resource.uri, uri);
    assert.deepEqual(p.descriptor.access, { mode: 'link_only' });
    assert.equal(build(p, context.origin).source.external.resource.uri, uri);
  }
  for (const extra of [
    { access: { mode: 'public_https', url: 'http://example.com/read' } },
    { resource: { uri: 'http://example.com/node' }, access: { mode: 'public_https' } },
    { resource: { uri: 'http://example.com/node' }, access: { mode: 'public_https', url: 'https://example.com/read' } },
  ]) assert.throws(() => parse(raw(extra)), { reason: 'invalid_url', field: 'access.url' });
  assert.throws(() => parse(raw({ documentation: { url: 'http://example.com/docs' } })), { reason: 'invalid_url', field: 'documentation.url' });
  const p = parse(raw({ resource: { uri: 'http://example.com/node' }, documentation: { url: 'https://docs.example.com/guide' } }));
  assert.equal(p.descriptor.documentation.url, 'https://docs.example.com/guide');
  for (const uri of ['http:example.com', 'http://', 'ftp://example.com', 'file:///tmp/x',
    'http://user:password@example.com', 'http://example.com/a b', 'http://example.com/a\\b',
    'http://example.com/a\nb', 'http://example.com/' + 'x'.repeat(2048)]) {
    assert.throws(() => parse(raw({ resource: { uri } })), undefined, uri);
  }
});
