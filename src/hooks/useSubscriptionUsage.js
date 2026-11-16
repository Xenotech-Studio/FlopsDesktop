import { useEffect, useRef, useState } from 'react';

/** Account-scoped, quiet polling. No credentials or preferences are persisted. */
export function useSubscriptionUsage(session, getAuthHeaders, refreshKey) {
  const scope = JSON.stringify([session?.server_base_url, session?.user_id]);
  const [snapshot, setSnapshot] = useState(null);
  const current = useRef();
  current.current = { session, getAuthHeaders };
  const refresh = useRef(null);
  const previousKey = useRef(refreshKey);
  useEffect(() => {
    if (!session?.user_id || !session?.server_base_url) return undefined;
    let disposed = false, active = null, requestTimeout = null, lastAttempt = -Infinity;
    let subscriptions = [];
    let pendingRefresh = false;
    const publish = next => {
      if (disposed) return;
      subscriptions = next;
      setSnapshot({ scope, subscriptions: next });
    };
    const load = async (force = false) => {
      if (disposed || JSON.stringify([current.current.session?.server_base_url, current.current.session?.user_id]) !== scope) return;
      if (active) { if (force) pendingRefresh = true; return; }
      if (!force && Date.now() - lastAttempt < 60000) return;
      lastAttempt = Date.now();
      const controller = new AbortController();
      active = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15000);
      requestTimeout = timeout;
      try {
        const response = await fetch(`${session.server_base_url.replace(/\/+$/, '')}/api/user/subscription-usage`, {
          headers: current.current.getAuthHeaders(current.current.session), signal: controller.signal,
        });
        if (disposed) return;
        if (response.status === 404) { publish([]); return; }
        if (!response.ok) throw new Error('Subscription usage unavailable');
        const data = await response.json();
        if (!Array.isArray(data?.subscriptions)) throw new Error('Invalid subscription usage');
        publish(data.subscriptions.filter(s => s?.provider === 'codex'));
      } catch {
        // Preserve knowledge of an existing subscription, but never present a failed lookup as zero.
        publish(subscriptions.map(s => ({ ...s, status: 'error', stale: true })));
      } finally {
        window.clearTimeout(timeout);
        active = null;
        if (pendingRefresh && !disposed) { pendingRefresh = false; void load(true); }
      }
    };
    refresh.current = load;
    const foreground = () => { if (document.visibilityState !== 'hidden') void load(); };
    window.addEventListener('focus', foreground);
    document.addEventListener('visibilitychange', foreground);
    const timer = window.setInterval(foreground, 300000);
    void load(true);
    return () => {
      disposed = true;
      active?.abort();
      window.clearTimeout(requestTimeout);
      refresh.current = null;
      window.clearInterval(timer);
      window.removeEventListener('focus', foreground);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [scope]);
  useEffect(() => {
    if (previousKey.current != null && previousKey.current !== refreshKey) void refresh.current?.(true);
    previousKey.current = refreshKey;
  }, [refreshKey]);
  return snapshot?.scope === scope ? snapshot.subscriptions : [];
}
