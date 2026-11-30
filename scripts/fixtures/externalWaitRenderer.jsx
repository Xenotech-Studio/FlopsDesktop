// Test harness renders the real waitForTask confirmation card against the real preload bridge.
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ExternalWaitCard from '../../src/components/ExternalWaitCard';
import TaskEventCard from '../../src/components/TaskEventCard';
import ChatConversationPanel from '../../src/components/ChatConversationPanel';
import { dispatchInboxHistoryEvent, runInboxStreamLoop } from '../../src/lib/streamInbox';
const realPanel = new URLSearchParams(location.search).has('realPanel');
const conversationId = new URLSearchParams(location.search).get('conv') || 'wait-test';
function Fixture() {
  const [target, setTarget] = useState({ id: '', active: true });
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState(null);
  const [inboxReady, setInboxReady] = useState(false);
  useEffect(() => {
    if (!realPanel) return undefined;
    return runInboxStreamLoop(window.flopsCore.runtimeBaseUrl, event => {
      dispatchInboxHistoryEvent(event);
      if (event.type === 'inbox_snapshot') setInboxReady(true);
    });
  }, []);
  window.__fixture = { setTarget, busy, setReceipt, inboxReady };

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
