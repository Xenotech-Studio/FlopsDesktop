import { useCallback, useState } from 'react';

// Display-only preference for this UI session; never persists or calls the backend.
export function useAgentLoopDebug() {
  const [enabledByConversation, setEnabled] = useState({});
  const toggle = useCallback(id => {
    if (id) setEnabled(current => ({ ...current, [id]: !current[id] }));
  }, []);
  return { enabledByConversation, toggle };
}
