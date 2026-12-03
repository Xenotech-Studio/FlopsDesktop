import { useEffect, useState } from 'react';
import { hasReplyUpdateEvents } from './streamInbox.js';

const pollDelays = [40, 700, 1800, 3000];
const MAX_TIMEOUT_MS = 2_147_483_647;

function isUnexpired(result) {
  if (!result) return false;
  if (result.persistent === true || result.expires_at == null) return true;
  return Number.isFinite(result.expires_at) && result.expires_at * 1000 > Date.now();
}

function matchesReply(result, conversationId, assistantMessageId, runId) {
  return Boolean(result && result.conversation_id === conversationId &&
    (!assistantMessageId || result.assistant_msg_id === assistantMessageId) &&
    (!runId || result.run_id === runId) &&
    isUnexpired(result));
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
        let result;
        let failed = false;
        try {
          result = await load(conversationId, current.signal);
        } catch {
          failed = true;
        }
        if (sequence !== generation) return;
        if (current.signal.aborted || !matchesReply(result, conversationId, assistantMessageId, runId)) {
          if (failed || current.signal.aborted || !hasReplyUpdateEvents()) schedule();
          return;
        }
        setEntry({ result, refreshKey, load });
        if (result.persistent !== true && Number.isFinite(result.expires_at)) {
          const deadlineMs = result.expires_at * 1000;
          const scheduleExpiry = () => {
            const remaining = deadlineMs - Date.now();
            if (remaining <= 0) {
              setEntry(null);
              return;
            }
            timer = setTimeout(() => {
              if (sequence !== generation) return;
              if (Date.now() >= deadlineMs) setEntry(null);
              else scheduleExpiry();
            }, Math.min(MAX_TIMEOUT_MS, remaining));
          };
          scheduleExpiry();
        }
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
  return enabled && (assistantMessageId || runId) && entry?.refreshKey === refreshKey && entry.load === load &&
    matchesReply(result, conversationId, assistantMessageId, runId) ? result : null;
}
