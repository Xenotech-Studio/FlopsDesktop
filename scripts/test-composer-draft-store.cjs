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
console.log('composer draft store: legacy migration, tombstone ordering, multi-key isolation and atomic replace passed');
