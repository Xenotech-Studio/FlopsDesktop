import React from 'react';
import { createRoot } from 'react-dom/client';
import { createEditor, Transforms, Editor } from 'slate';
import { Slate, Editable, withReact, ReactEditor } from 'slate-react';
import Composer from '../../src/components/MiniSlateComposer.jsx';
import { handleCopy } from '../../src/flowdoc-editor-core/Editor/interactions/clipboardInteraction.js';
import { rawMessagesToLocal } from '../../src/utils/messageTransform.js';
import { upsertInjection, injectionText, reconcileInjections } from '../../src/utils/injectionIdentity.mjs';

const fragment = [{ type: 'textblock', id: 'fixture-block', children: [
  { type: 'paragraph', children: [{ text: 'FlowDoc 粗体', bold: true },
    { type: 'link', url: 'https://example.com', children: [{ text: '链接' }] }] },
] }];
const source = withReact(createEditor());
function Fixture() {
  return <><Slate editor={source} initialValue={fragment}>
    <Editable renderElement={({ attributes, children }) => <div {...attributes}>{children}</div>} />
  </Slate><Composer ref={v => window.composer = v} onChange={v => window.snapshot = v} /></>;
}
window.copyFlowDoc = () => {
  Transforms.select(source, Editor.range(source, []));
  const data = new DataTransfer();
  handleCopy(source, { clipboardData: data });
  return Object.fromEntries(data.types.map(t => [t, data.getData(t)]));
};
window.paste = data => {
  const transfer = new DataTransfer();
  for (const [type, value] of Object.entries(data)) transfer.setData(type, value);
  document.querySelectorAll('[contenteditable=true]')[1].focus();
  document.querySelectorAll('[contenteditable=true]')[1].dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
};
window.roundtrip = () => {
  const content = window.composer.getText();
  const frame = { type: 'user_injection', role: 'user', arrival: 'injection', content,
    _msg_id: 'fixture-message', metadata: { client_msg_id: 'fixture-input' } };
  const live = upsertInjection([], frame);
  const history = rawMessagesToLocal(JSON.parse(JSON.stringify([
    { role: 'assistant', content: 'answer' }, frame,
  ])));
  return { content, live: live.map(injectionText), history: history.flatMap(m =>
    (m.blocks || []).filter(b => b.type === 'user_injection').map(injectionText)),
    pending: reconcileInjections([{ id: 'fixture-input', text: content }], live) };
};
createRoot(document.getElementById('root')).render(<Fixture />);
