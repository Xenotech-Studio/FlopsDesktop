import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createComposerDraft,
  isComposerDraftEmpty,
  restoreComposerDraft,
  sanitizeDraftRef,
} from './composerDraft.js';
import { buildChatOutboundMessage, getReadyAttachmentsForSend } from './chatImageAttachments.js';

const text = value => ({ text: value });
const pill = key => ({ type: 'ref-pill', refKey: key, mention: '@文档', children: [{ text: '' }] });
const ref = {
  key: 'flowdoc_full:d1', kind: 'flowdoc_full', title: '文档', mention_text: '@文档',
  content_md: 'snapshot', source: { doc_id: 'd1', access_token: 'secret', k_conv_wire: 'secret' },
};

test('round trips ordered text, pill, image and file without secret transport fields', () => {
  const draft = createComposerDraft({
    document: [{ type: 'paragraph', children: [text('before '), pill(ref.key), text(' after')] }],
    refs: [ref],
    attachments: [
      { id: 'i', name: 'a.png', kind: 'image', mimeType: 'image/png', status: 'ready', cosUrl: 'https://cdn/a.png' },
      { id: 'f', name: 'a.pdf', kind: 'file', mimeType: 'application/pdf', status: 'ready', cosUrl: 'https://cdn/a.pdf' },
    ],
  });
  const restored = restoreComposerDraft(JSON.parse(JSON.stringify(draft)));
  assert.deepEqual(restored.document[0].children.map(n => n.type || n.text), ['before ', 'ref-pill', ' after']);
  assert.deepEqual(restored.attachments.map(a => [a.kind, a.status]), [['image', 'ready'], ['file', 'ready']]);
  assert.equal(JSON.stringify(restored).includes('access_token'), false);
  assert.equal(JSON.stringify(restored).includes('k_conv_wire'), false);
  assert.deepEqual(buildChatOutboundMessage('前 @设计稿 后', getReadyAttachmentsForSend(restored.attachments)), [
    { type: 'text', text: '前 @设计稿 后' },
    { type: 'image_url', image_url: { url: 'https://cdn/a.png' } },
    { type: 'flops_attachment', url: 'https://cdn/a.pdf', filename: 'a.pdf', presentation: 'url_only', mime_type: 'application/pdf' },
  ]);
});

test('legacy text migrates and interrupted or invalid attachments restore as explicit errors', () => {
  const legacy = restoreComposerDraft('one\ntwo');
  assert.deepEqual(legacy.document.map(p => p.children[0].text), ['one', 'two']);
  const draft = createComposerDraft({ document: legacy.document, refs: [], attachments: [
    { id: 'up', name: 'x', kind: 'file', status: 'uploading' },
    { id: 'bad', name: 'x', kind: 'image', status: 'ready', cosUrl: 'blob:dead' },
  ] });
  const restored = restoreComposerDraft(draft);
  assert.equal(restored.attachments.every(a => a.status === 'error'), true);
  assert.match(restored.attachments[0].error, /中断/);
  assert.match(restored.attachments[1].error, /失效/);
});

test('removed, pending and encrypted refs cannot leak or create sendable ghosts', () => {
  const encrypted = sanitizeDraftRef({
    key: 'conversation_message:c:r', kind: 'conversation_message', title: 'secret title',
    mention_text: '@secret', content_md: 'secret body',
    source: { conversation_id: 'c', encrypted: true, k_conv_wire: 'key' },
  });
  assert.equal(encrypted.title, '加密对话引用');
  assert.equal(encrypted.content_md, '');
  const draft = createComposerDraft({
    document: [{ type: 'paragraph', children: [{ ...pill(ref.key), refStatus: 'pending' }] }],
    refs: [ref, { ...ref, key: 'unused' }], attachments: [],
  });
  assert.equal(draft.refs.length, 0);
  assert.equal(draft.document[0].children[0].text, '@文档');
  assert.equal(isComposerDraftEmpty(draft), false);
});

test('empty draft detection treats attachments and pills as content', () => {
  assert.equal(isComposerDraftEmpty(restoreComposerDraft('')), true);
  assert.equal(isComposerDraftEmpty(createComposerDraft({ document: [{ type: 'paragraph', children: [pill(ref.key)] }], refs: [ref], attachments: [] })), false);
});
