// Test harness renders the real waitForTask confirmation card against the real preload bridge.
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ExternalWaitCard from '../../src/components/ExternalWaitCard';
import TaskEventCard from '../../src/components/TaskEventCard';
import ChatConversationPanel from '../../src/components/ChatConversationPanel';
import { dispatchInboxHistoryEvent, runInboxStreamLoop } from '../../src/lib/streamInbox';
const realPanel = new URLSearchParams(location.search).has('realPanel');
const inboxTrace = [];
const conversationId = new URLSearchParams(location.search).get('conv') || 'wait-test';
function Fixture() {
  const [target, setTarget] = useState({ id: '', active: true });
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState(null);
  const [inboxGeneration, setInboxGeneration] = useState(0);
  const [readyGeneration, setReadyGeneration] = useState(-1);
  useEffect(() => {
    if (!realPanel) return undefined;
    return runInboxStreamLoop(window.flopsCore.runtimeBaseUrl, event => {
      if (event.type === 'conversation_history_changed' && event.conversation_id === conversationId) {
        inboxTrace.push({ time: performance.now(), type: event.type });
      }
      if (event.type === 'conversation_run' && event.conversation_id === conversationId) {
        inboxTrace.push({ time: performance.now(), type: event.type, runId: event.run_id, running: event.running });
        window.dispatchEvent(new CustomEvent('flopsInboxConversationRun', {
          detail: { conversationId, runId: event.run_id, running: event.running },
        }));
      }
      dispatchInboxHistoryEvent(event);
      if (event.type === 'inbox_snapshot') setReadyGeneration(inboxGeneration);
    });
  }, [inboxGeneration]);
  window.__fixture = {
    setTarget, busy, setReceipt, inboxTrace,
    inboxReady: readyGeneration === inboxGeneration,
    reconnectInbox: () => setInboxGeneration(previous => previous + 1),
  };

  return <>
    <ExternalWaitCard browser={window.flopsCore.browser} conversationId={conversationId} windowId={target.id}
      active={target.active} blocked={false} onBusy={setBusy} />
    {realPanel && <ChatConversationPanel panelId={conversationId} isActive boundAgentId="default"
      coreApi={window.flopsCore} disableLeftPane effectiveModelOptions={[]} />}
    {receipt && <TaskEventCard taskEvent={receipt.event} conversationId={receipt.conversationId}
      conversationLocked={receipt.locked} boundAgentId={receipt.boundAgentId} variant="trigger" />}
  </>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
