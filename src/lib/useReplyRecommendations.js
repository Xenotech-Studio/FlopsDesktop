import { useEffect, useState } from 'react';
import { hasReplyUpdateEvents } from './streamInbox.js';

const pollDelays = [40, 700, 1800, 3000];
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
    let disconnected = false;
    const reset = () => {
      generation += 1;
      controller?.abort();
      clearTimeout(timer);
    };
    const refresh = () => {
      reset();
      setEntry(null);
      if (disconnected || document.visibilityState === 'hidden' || navigator.onLine === false) return;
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
        let failed = false;
        try {
          result = await load(conversationId, current.signal);
        } catch {
          failed = true;
        } finally {
          clearTimeout(timeout);
        }
        if (sequence !== generation) return;
        if (current.signal.aborted || !matchesReply(result, conversationId, assistantMessageId, runId)) {
          if (failed || current.signal.aborted || !hasReplyUpdateEvents()) schedule();
          return;
        }
        setEntry({ result, refreshKey });
        timer = setTimeout(() => setEntry(null), result.expires_at * 1000 - Date.now());
      };
      schedule();
    };
    refresh();
    const onScopedUpdate = event => {
      if (event.detail?.conversationId === conversationId && event.detail.protected !== true) refresh();
    };
    const onAuthorization = event => {
      if (!event.detail?.conversationId || event.detail.conversationId === conversationId) refresh();
    };
    const onDisconnect = () => { disconnected = true; refresh(); };
    const onReconnect = () => { disconnected = false; refresh(); };
    window.addEventListener('online', refresh);
    window.addEventListener('offline', onDisconnect);
    window.addEventListener('flopsInboxDisconnected', onDisconnect);
    window.addEventListener('flopsInboxReconnected', onReconnect);
    window.addEventListener('flopsReplyUpdate', onScopedUpdate);
    window.addEventListener('flopsReplyAuthorizationChanged', onAuthorization);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      reset();
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', onDisconnect);
      window.removeEventListener('flopsInboxDisconnected', onDisconnect);
      window.removeEventListener('flopsInboxReconnected', onReconnect);
      window.removeEventListener('flopsReplyUpdate', onScopedUpdate);
      window.removeEventListener('flopsReplyAuthorizationChanged', onAuthorization);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [assistantMessageId, conversationId, enabled, load, refreshKey, runId]);

  const result = entry?.result;
  return enabled && (assistantMessageId || runId) && entry?.refreshKey === refreshKey &&
    matchesReply(result, conversationId, assistantMessageId, runId) ? result : null;
}
