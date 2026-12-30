const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-draft-store-'));
const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => root } };
  return originalLoad.call(this, request, parent, isMain);
};
const settings = require('../main/settings.js');
Module._load = originalLoad;

const storagePath = settings.getComposerDraftsPath();
fs.writeFileSync(storagePath, JSON.stringify({ legacy: 'old text' }));
assert.equal(settings.readComposerDraft('legacy'), 'old text');

assert.equal(settings.writeComposerDraft('a', { version: 2, document: [] }, 20), true);
assert.deepEqual(settings.readComposerDraft('a'), { version: 2, document: [] });
assert.equal(settings.writeComposerDraft('a', null, 30), true);
assert.equal(settings.readComposerDraft('a'), null);
assert.equal(settings.writeComposerDraft('a', { version: 2, resurrected: true }, 25), false);
assert.equal(settings.readComposerDraft('a'), null);

assert.equal(settings.writeComposerDraft('b', { version: 2, text: 'other window' }, 21), true);
assert.deepEqual(settings.readComposerDraft('b'), { version: 2, text: 'other window' });
assert.equal(fs.existsSync(`${storagePath}.tmp`), false);

// B3: Atomic single-threaded conflict backup mutation (stash/remove/unlimited/scope isolation)
const scopeA = '["https://test.local","user-A"]';
const scopeB = '["https://test.local","user-B"]';
const diskKeyA = `__conflict_backup__:${scopeA}:conv-atomic`;
const stash1 = settings.mutateComposerDraftConflictBackups({
  diskKey: diskKeyA,
  conversationId: 'conv-atomic',
  accountScope: scopeA,
  op: 'stash',
  items: [
    { value: { version: 2, text: 'Draft A' }, updatedAt: 100, sourceLabel: '主对话窗口' },
    { value: { version: 2, text: 'Draft B' }, updatedAt: 200, sourceLabel: '项目侧边对话' },
  ],
  updatedAt: 201,
});
assert.equal(stash1.ok, true);
assert.equal(stash1.entries.length, 2);

const stash2 = settings.mutateComposerDraftConflictBackups({
  diskKey: diskKeyA,
  conversationId: 'conv-atomic',
  accountScope: scopeA,
  op: 'stash',
  items: [{ value: { version: 2, text: 'Draft C' }, updatedAt: 300, sourceLabel: '另一窗口' }],
  updatedAt: 301,
});
assert.equal(stash2.ok, true);
assert.equal(stash2.entries.length, 3);

const keyB = stash1.entries.find((e) => e.value?.text === 'Draft B').snapshotKey;
const remB = settings.mutateComposerDraftConflictBackups({
  diskKey: diskKeyA,
  conversationId: 'conv-atomic',
  accountScope: scopeA,
  op: 'remove',
  snapshotKeys: [keyB],
  updatedAt: 302,
});
assert.equal(remB.ok, true);
assert.deepEqual(remB.entries.map((e) => e.value.text).sort(), ['Draft A', 'Draft C']);

// Reject missing scope / invalid op without mutating disk
assert.equal(
  settings.mutateComposerDraftConflictBackups({ diskKey: diskKeyA, accountScope: '', op: 'remove', snapshotKeys: null }).ok,
  false,
);
assert.equal(
  settings.mutateComposerDraftConflictBackups({ diskKey: diskKeyA, accountScope: scopeB, op: 'bad-op' }).ok,
  false,
);
assert.equal(settings.readComposerDraftMeta(diskKeyA).ok, true);
assert.equal(settings.readComposerDraftMeta(diskKeyA).draft.entries.length, 2);

// B3: Corrupt/unreadable composer-drafts.json MUST fail closed (io-error) and NEVER wipe existing file!
const corruptRaw = '{corrupt-json-do-not-wipe';
fs.writeFileSync(storagePath, corruptRaw, 'utf8');
const corruptMeta = settings.readComposerDraftMeta('a');
assert.equal(corruptMeta.ok, false);
assert.equal(corruptMeta.reason, 'io-error');
const corruptWrite = settings.writeComposerDraftDetailed('a', { version: 2, text: 'new' }, 999);
assert.equal(corruptWrite.ok, false);
assert.equal(corruptWrite.reason, 'io-error');
const corruptMut = settings.mutateComposerDraftConflictBackups({
  diskKey: diskKeyA,
  conversationId: 'conv-atomic',
  accountScope: scopeA,
  op: 'stash',
  items: [{ value: { version: 2, text: 'should not wipe' }, updatedAt: 400 }],
});
assert.equal(corruptMut.ok, false);
assert.equal(corruptMut.reason, 'io-error');
assert.equal(fs.readFileSync(storagePath, 'utf8'), corruptRaw, 'corrupt file must remain untouched on io-error');

console.log('composer draft store: legacy migration, tombstone ordering, multi-key isolation, atomic conflict mutations and corrupt-file fail-closed passed');
