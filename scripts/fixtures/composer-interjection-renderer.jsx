import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Composer from '../../src/components/DesktopChatComposerPill.jsx';
import { LocalDictationProvider } from '../../src/lib/localDictationStore.jsx';
import {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  resolveMidGenerationEnterAction,
} from '../../src/utils/composerInterjectionShortcut.mjs';
import '../../src/app.css';

window.probe = { interjections: 0, sends: 0 };

function Fixture() {
  const composerRef = useRef(null);
  const attachmentInputRef = useRef(null);
  const [platform, setPlatform] = useState('win32');
  const [mode, setMode] = useState(MID_GEN_SEND_MODE_ENTER_QUEUE);
  const [snapshot, setSnapshot] = useState({ isEmpty: true, text: '', pendingRefCount: 0 });
  window.probe.composer = composerRef.current;
  window.probe.setPlatform = setPlatform;
  window.probe.setMode = setMode;
  window.probe.snapshot = snapshot;
  const onComposerKeyDown = useCallback((event) => {
    const resolved = resolveMidGenerationEnterAction(event, { mode, platform });
    if (!resolved) return;
    event.preventDefault();
    if (resolved.action === 'consume') return;
    if (resolved.action === 'interject') window.probe.interjections++;
    else window.probe.sends++;
  }, [mode, platform]);
  return <div style={{ width: 700, margin: '120px auto' }}>
    <Composer
      composerRef={composerRef}
      attachmentInputRef={attachmentInputRef}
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
