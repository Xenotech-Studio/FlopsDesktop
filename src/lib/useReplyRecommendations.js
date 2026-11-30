import { useEffect, useState } from 'react';

const pollDelays = [0, 400, 800, 1400, 1800, 1800];
const readTimeout = 1800;

function matchesReply(result, conversationId, assistantMessageId, runId) {
  return Boolean(result && result.conversation_id === conversationId &&
    (!assistantMessageId || result.assistant_msg_id === assistantMessageId) &&
    (!runId || result.run_id === runId) &&
    result.expires_at * 1000 > Date.now());
}

export function useReplyRecommendations({
  conversationId, assistantMessageId, runId, enabled, load, refreshKey,
}) {
  const [entry, setEntry] = useState(null);

  useEffect(() => {
    if (!enabled || !conversationId || (!assistantMessageId && !runId)) {
      setEntry(null);
      return undefined;
    }
    let controller;
    let timer;
    let generation = 0;
    const reset = () => {
      generation += 1;
      controller?.abort();
      clearTimeout(timer);
    };
    const refresh = () => {
      reset();
      setEntry(null);
      const sequence = generation;
      let attempt = 0;
      const schedule = () => {
        if (attempt >= pollDelays.length) return;
        timer = setTimeout(read, pollDelays[attempt++]);
      };
      const read = async () => {
        controller = new AbortController();
        const current = controller;
        const timeout = setTimeout(() => current.abort(), readTimeout);
        let result;
        try {
          result = await load(conversationId, current.signal);
        } catch {
          // A failed request can be retried within this short polling window.
        } finally {
          clearTimeout(timeout);
        }
        if (sequence !== generation) return;
        if (current.signal.aborted || !matchesReply(result, conversationId, assistantMessageId, runId)) {
          schedule();
          return;
        }
        setEntry({ result, refreshKey });
        timer = setTimeout(() => setEntry(null), result.expires_at * 1000 - Date.now());
      };
      schedule();
    };
    refresh();
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      reset();
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [assistantMessageId, conversationId, enabled, load, refreshKey, runId]);

  const result = entry?.result;
  return enabled && (assistantMessageId || runId) && entry?.refreshKey === refreshKey &&
    matchesReply(result, conversationId, assistantMessageId, runId) ? result : null;
}
