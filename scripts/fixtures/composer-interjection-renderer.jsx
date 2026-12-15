import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Composer from '../../src/components/DesktopChatComposerPill.jsx';
import { LocalDictationProvider } from '../../src/lib/localDictationStore.jsx';
import {
  resolveMidGenerationEnterAction,
} from '../../src/utils/composerInterjectionShortcut.mjs';
import '../../src/app.css';

window.probe = { interjections: 0, queues: 0, normalSends: 0 };

function Fixture() {
  const composerRef = useRef(null);
  const attachmentInputRef = useRef(null);
  const [platform, setPlatform] = useState('win32');
  const [mode, setMode] = useState(undefined);
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState({ isEmpty: true, text: '', pendingRefCount: 0 });
  window.probe.composer = composerRef.current;
  window.probe.setPlatform = setPlatform;
  window.probe.setMode = setMode;
  window.probe.setLoading = setLoading;
  window.probe.snapshot = snapshot;
  const onComposerKeyDown = useCallback((event) => {
    if (!loading) return;
    const resolved = resolveMidGenerationEnterAction(event, { mode, platform });
    if (!resolved) return;
    event.preventDefault();
    if (resolved.action === 'consume') return;
    if (resolved.action === 'interject') window.probe.interjections++;
    else window.probe.queues++;
  }, [loading, mode, platform]);
  return <div style={{ width: 700, margin: '120px auto' }}>
    <Composer
      composerRef={composerRef}
      attachmentInputRef={attachmentInputRef}
      onComposerChange={setSnapshot}
      onComposerKeyDown={onComposerKeyDown}
      onSubmit={event => {
        event.preventDefault();
        if (loading) window.probe.queues++;
        else window.probe.normalSends++;
      }}
      onStop={() => {}}
      loading={loading}
      canSend
      showStopButton={false}
    />
  </div>;
}

createRoot(document.getElementById('root')).render(
  <LocalDictationProvider><Fixture /></LocalDictationProvider>,
);
