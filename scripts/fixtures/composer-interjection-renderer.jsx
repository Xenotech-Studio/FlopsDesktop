import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Composer from '../../src/components/DesktopChatComposerPill.jsx';
import { LocalDictationProvider } from '../../src/lib/localDictationStore.jsx';
import { composerInterjectionKeyAction } from '../../src/utils/composerInterjectionShortcut.mjs';
import '../../src/app.css';

window.probe = { interjections: 0, sends: 0 };

function Fixture() {
  const composerRef = useRef(null);
  const attachmentInputRef = useRef(null);
  const [platform, setPlatform] = useState('win32');
  const [snapshot, setSnapshot] = useState({ isEmpty: true, text: '', pendingRefCount: 0 });
  window.probe.composer = composerRef.current;
  window.probe.setPlatform = setPlatform;
  window.probe.snapshot = snapshot;
  const onComposerKeyDown = useCallback((event) => {
    const action = composerInterjectionKeyAction(event, platform);
    if (!action) return;
    event.preventDefault();
    if (action === 'trigger') window.probe.interjections++;
  }, [platform]);
  return <div style={{ width: 700, margin: '120px auto' }}>
    <Composer
      composerRef={composerRef}
      attachmentInputRef={attachmentInputRef}
      composerSnapshot={snapshot}
      onComposerChange={setSnapshot}
      onComposerKeyDown={onComposerKeyDown}
      onSubmit={event => { event.preventDefault(); window.probe.sends++; }}
      onStop={() => {}}
      loading
      canSend
      showStopButton={false}
    />
  </div>;
}

createRoot(document.getElementById('root')).render(
  <LocalDictationProvider><Fixture /></LocalDictationProvider>,
);
