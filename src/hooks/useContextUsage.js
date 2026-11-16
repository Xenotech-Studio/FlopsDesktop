import { useCallback, useMemo, useState } from 'react';
import { createContextUsageStore } from '../utils/contextUsage.mjs';

export function useContextUsage(session, conversationId) {
  const scope = JSON.stringify([session?.server_base_url, session?.user_id]);
  const store = useMemo(() => createContextUsageStore(), [scope]);
  const [, update] = useState(0);
  const changed = useCallback(result => { if (result) update(n => n + 1); }, []);
  const acceptGet = useCallback((cid, conversation) => {
    changed(store.accept(cid, conversation?.context_usage, { conversation }));
  }, [store, changed]);
  const acceptEvent = useCallback(ev => {
    if (conversationId && ev?.conversation_id !== conversationId) return;
    changed(store.event(ev));
  }, [store, changed, conversationId]);
  const history = useCallback(ev => {
    const cid = ev?.conversation_id || conversationId;
    if (conversationId && cid !== conversationId) return;
    changed(store.history(cid, ev));
  }, [store, changed, conversationId]);
  const finish = useCallback(ev => {
    const cid = ev?.conversation_id || conversationId;
    if (conversationId && cid !== conversationId) return;
    changed(store.finish(cid, ev?.run_id));
  }, [store, changed, conversationId]);
  return { entry: store.read(conversationId), acceptGet, acceptEvent, history, finish };
}
