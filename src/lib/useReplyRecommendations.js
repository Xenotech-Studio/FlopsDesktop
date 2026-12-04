import { useEffect, useState } from 'react';
import { hasReplyUpdateEvents } from './streamInbox.js';

const pollDelays = [40, 700, 1800, 3000];
const generatingReconcileDelays = [1200, 2500, 4000];
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function isUnexpired(result) {
  if (!result) return false;
  if (result.persistent === true || result.expires_at == null) return true;
  return Number.isFinite(result.expires_at) && result.expires_at * 1000 > Date.now();
}

function matchesIdentity(result, conversationId, assistantMessageId, runId) {
  return Boolean(result && result.conversation_id === conversationId &&
    (!assistantMessageId || result.assistant_msg_id === assistantMessageId) &&
    (!runId || result.run_id === runId));
}

function isGeneratingMarker(result, conversationId, assistantMessageId, runId) {
  return Boolean(
    result?.status === 'generating' &&
    matchesIdentity(result, conversationId, assistantMessageId, runId),
  );
}

function matchesReply(result, conversationId, assistantMessageId, runId) {
  return Boolean(
    result?.status !== 'generating' &&
    Array.isArray(result?.options) && result.options.length > 0 &&
    matchesIdentity(result, conversationId, assistantMessageId, runId) &&
    isUnexpired(result),
  );
}

export function useReplyRecommendations({
  conversationId, assistantMessageId, runId, enabled, load, refreshKey,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  const [entry, setEntry] = useState(null);

  useEffect(() => {
    if (!enabled || !conversationId || (!assistantMessageId && !runId)) {
      setEntry(null);
      return undefined;
    }
    let controller;
    let timer;
    let activeRequestTimer;
    let generation = 0;
    let requestSeq = 0;
    let disconnected = false;
    const reset = () => {
      generation += 1;
      requestSeq += 1;
      controller?.abort();
      controller = null;
      clearTimeout(timer);
      clearTimeout(activeRequestTimer);
      activeRequestTimer = undefined;
    };
    const refresh = ({ preserveEntry = false } = {}) => {
      reset();
      if (!preserveEntry) setEntry(null);
      if (disconnected || document.visibilityState === 'hidden' || navigator.onLine === false) {
        setEntry(null);
        return;
      }
      const sequence = generation;
      let attempt = 0;
      let generatingAttempt = 0;
      const schedule = (delays = pollDelays) => {
        if (delays === generatingReconcileDelays) {
          // Keep reconciling at steady 4s cadence while server explicitly confirms generating:
          // supports arbitrarily long generations (no hard timeout) and self-heals if a terminal
          // SSE notification is lost. Any error/timeout/null/disconnect clears generating immediately.
          const delay = delays[Math.min(generatingAttempt, delays.length - 1)];
          generatingAttempt += 1;
          timer = setTimeout(read, delay);
          return;
        }
        if (attempt >= delays.length) return;
        timer = setTimeout(read, delays[attempt++]);
      };
      const read = async () => {
        const reqId = ++requestSeq;
        controller?.abort();
        clearTimeout(activeRequestTimer);
        activeRequestTimer = undefined;
        controller = new AbortController();
        const current = controller;
        let result;
        let failed = false;
        try {
          // Guard single status HTTP query from hanging forever (not a model generation timeout):
          // if a status check stalls, abort & fail closed so placeholder never shows on unknown state.
          result = await new Promise((resolve, reject) => {
            if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
              activeRequestTimer = setTimeout(() => {
                current.abort();
                reject(new Error('Recommendation status request timed out'));
              }, requestTimeoutMs);
            }
            Promise.resolve()
              .then(() => load(conversationId, current.signal))
              .then(resolve, reject);
          });
        } catch {
          failed = true;
        } finally {
          if (reqId === requestSeq) {
            clearTimeout(activeRequestTimer);
            activeRequestTimer = undefined;
          }
        }
        if (sequence !== generation || reqId !== requestSeq) return;
        if (!failed && !current.signal.aborted && isGeneratingMarker(result, conversationId, assistantMessageId, runId)) {
          attempt = 0;
          setEntry({ result, refreshKey, load });
          schedule(generatingReconcileDelays);
          return;
        }
        if (failed || current.signal.aborted || !matchesReply(result, conversationId, assistantMessageId, runId)) {
          setEntry(null);
          if (failed || current.signal.aborted || !hasReplyUpdateEvents()) schedule(pollDelays);
          return;
        }
        attempt = 0;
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
      schedule(pollDelays);
    };
    refresh();
    const onScopedUpdate = event => {
      if (event.detail?.conversationId === conversationId && event.detail.protected !== true) {
        refresh({ preserveEntry: true });
      }
    };
    const onAuthorization = event => {
      if (!event.detail?.conversationId || event.detail.conversationId === conversationId) refresh();
    };
    const onDisconnect = () => { disconnected = true; refresh(); };
    const onReconnect = () => { disconnected = false; refresh(); };
    const onVisibility = () => refresh();
    const onOnline = () => refresh();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onDisconnect);
    window.addEventListener('flopsInboxDisconnected', onDisconnect);
    window.addEventListener('flopsInboxReconnected', onReconnect);
    window.addEventListener('flopsReplyUpdate', onScopedUpdate);
    window.addEventListener('flopsReplyAuthorizationChanged', onAuthorization);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      reset();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onDisconnect);
      window.removeEventListener('flopsInboxDisconnected', onDisconnect);
      window.removeEventListener('flopsInboxReconnected', onReconnect);
      window.removeEventListener('flopsReplyUpdate', onScopedUpdate);
      window.removeEventListener('flopsReplyAuthorizationChanged', onAuthorization);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [assistantMessageId, conversationId, enabled, load, refreshKey, requestTimeoutMs, runId]);

  const result = entry?.result;
  if (!enabled || !(assistantMessageId || runId) || entry?.refreshKey !== refreshKey || entry.load !== load) {
    return null;
  }
  if (isGeneratingMarker(result, conversationId, assistantMessageId, runId)) {
    return result;
  }
  return matchesReply(result, conversationId, assistantMessageId, runId) ? result : null;
}
