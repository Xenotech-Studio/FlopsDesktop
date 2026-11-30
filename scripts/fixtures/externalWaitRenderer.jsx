// Test harness renders the real waitForTask confirmation card against the real preload bridge.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ExternalWaitCard from '../../src/components/ExternalWaitCard';
import TaskEventCard from '../../src/components/TaskEventCard';
const conversationId = new URLSearchParams(location.search).get('conv') || 'wait-test';
function Fixture() {
  const [target, setTarget] = useState({ id: '', active: true });
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState(null);
  window.__fixture = { setTarget, busy, setReceipt };
  return <>
    <ExternalWaitCard browser={window.flopsCore.browser} conversationId={conversationId} windowId={target.id}
      active={target.active} blocked={false} onBusy={setBusy} />
    {receipt && <TaskEventCard taskEvent={receipt.event} conversationId={receipt.conversationId}
      conversationLocked={receipt.locked} boundAgentId={receipt.boundAgentId} variant="trigger" />}
  </>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
