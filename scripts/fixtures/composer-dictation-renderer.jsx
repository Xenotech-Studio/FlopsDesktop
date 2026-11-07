// Isolated real composer/store/session; synthetic audio and local ASR only.
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Composer from '../../src/components/DesktopChatComposerPill.jsx';
import { LocalDictationProvider, useLocalDictation } from '../../src/lib/localDictationStore.jsx';
import { VoiceDictationSession } from '../../src/utils/voiceDictation.js';
import '../../src/app.css';
window.probe = { sends: 0, stops: 0, sessions: [] };
const originalStart = VoiceDictationSession.prototype.start;
VoiceDictationSession.prototype.start = function () { window.probe.sessions.push(this); return originalStart.call(this); };
function Fixture() {
  const composerRef = useRef(null), attachmentInputRef = useRef(null);
  const [snapshot, setSnapshot] = useState({ isEmpty: false, text: '按钮验证', pendingRefCount: 0 });
  const [loading, setLoading] = useState(false);
  window.probe.dictation = useLocalDictation();
  window.probe.setLoading = setLoading;
  return <div style={{ width: 700, margin: '180px auto' }}>
    <Composer composerRef={composerRef} attachmentInputRef={attachmentInputRef}
      composerSnapshot={loading ? { ...snapshot, isEmpty: true } : snapshot}
      onComposerChange={setSnapshot} canSend loading={loading}
      onSubmit={e => { e.preventDefault(); window.probe.sends++; }}
      onStop={() => { window.probe.stops++; setLoading(false); }} />
  </div>;
}
createRoot(document.getElementById('root')).render(<LocalDictationProvider session={{server_base_url: new URL(location.href).searchParams.get('server')}}><Fixture /></LocalDictationProvider>);
