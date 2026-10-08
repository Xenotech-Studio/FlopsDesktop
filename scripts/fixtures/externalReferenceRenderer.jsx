// Test harness uses the real card, desktop composer and shared reference hook.
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ExternalReferenceCard from '../../src/components/ExternalReferenceCard';
import MiniSlateComposer from '../../src/components/MiniSlateComposer';
import { useComposerReferences } from '../../src/flops-chat-ui/useComposerReferences';
import { insertExternalReferenceIntoComposer } from '../../src/utils/insertExternalReference';
function Fixture() {
  const composer = useRef(null), records = useRef(new Map());
  const [target, setTarget] = useState({ id: '', active: true });
  const [busy, setBusy] = useState(false);
  const [meta, setMeta] = useState({ encrypted: false });
  const { insertRef } = useComposerReferences({ composerRef: composer, recordsRef: records, scope: 'reference-test', formatTitle: x => x });
  window.__fixture = { setTarget, setMeta, keys: () => composer.current.getRefKeys(), records: () => [...records.current.values()], busy };
  return <><MiniSlateComposer ref={composer} onChange={() => {}} />
    <ExternalReferenceCard browser={window.flopsCore.browser} conversationId="reference-test" windowId={target.id} active={target.active}
      onBusy={setBusy} onInsert={(ref, isCurrent) => insertExternalReferenceIntoComposer(ref, {
        isCurrent, composer, records, insertRef, getConversation: async () => ({ conversation: meta }),
      })} />
  </>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
