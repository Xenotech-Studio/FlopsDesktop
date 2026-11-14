import '../../src/app.css';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RemoteMicProvider, useRemoteMicRegistry } from '../../src/lib/remoteMicStore.jsx';
import { LocalDictationProvider, useLocalDictation } from '../../src/lib/localDictationStore.jsx';
import QuickOpenVoiceHost from '../../src/lib/QuickOpenVoiceHost.jsx';
import DesktopChatComposerPill from '../../src/components/DesktopChatComposerPill.jsx';
const session = { access_token: 'isolated-test', server_base_url: new URLSearchParams(location.search).get('server') };
function Harness() {
  const [target, setTarget] = useState('original');
  const [chat, setChat] = useState(true);
  const [disabled, setDisabled] = useState(false);
  const [snapshot, setSnapshot] = useState({ isEmpty: true, isMultiline: false, text: '' });
  const composerRef = useRef(null);
  const attachmentInputRef = useRef(null);
  const registry = useRemoteMicRegistry();
  const voice = useLocalDictation();
  useEffect(() => { registry.setActiveComposer(composerRef); return () => registry.clearActiveComposer(composerRef); }, [registry, target]);
  window.test = { ...window.test, phase: voice.dictationState, error: voice.dictationError, setTarget, setChat, setDisabled,
    text: () => composerRef.current?.getText?.(), composer: composerRef, target,
    start: voice.toggleLocalDictation, lock: voice.lockDictation };
  const onOpen = async () => {
    window.test.opens = (window.test.opens || 0) + 1;
    setChat(true);
    if (window.test.openDelay) await new Promise(r => setTimeout(r, window.test.openDelay));
    const next = 'new-' + window.test.opens;
    setTarget(next);
    return next;
  };
  return <>
    <QuickOpenVoiceHost coreApi={window.flopsCore} chatActive={chat} target={target} onOpen={onOpen}/>
    <button id="outside">Outside composer</button>
    <div style={{ display: chat ? 'block' : 'none' }}>
      <DesktopChatComposerPill key={target} composerRef={composerRef} conversationId={target}
        composerSnapshot={snapshot} onComposerChange={setSnapshot} disabled={disabled}
        attachmentInputRef={attachmentInputRef} getAuthHeaders={() => ({})}
        serverBaseUrl={session.server_base_url} token={session.access_token}
        onSubmit={e => { e.preventDefault(); window.test.sent = (window.test.sent || 0) + 1; }}/>
    </div>
  </>;
}
createRoot(document.getElementById('root')).render(<RemoteMicProvider session={session}><LocalDictationProvider session={session}><Harness/></LocalDictationProvider></RemoteMicProvider>);
