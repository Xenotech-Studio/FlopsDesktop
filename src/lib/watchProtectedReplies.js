import { subscribeAppForeground } from "./appForeground.js";

const retryDelays = [500, 1500, 3500];

export function watchProtectedReplies({ conversationId, load, update, invalidate }) {
  let stopped = false;
  let disconnected = false;
  let legacy = false;
  let eligible = true;
  let generation = 0;
  let pending = null;
  let inFlight = false;
  let timer;

  const visible = () => document.visibilityState !== "hidden" && navigator.onLine !== false;
  const clear = offerOnly => {
    generation += 1;
    pending = null;
    clearTimeout(timer);
    invalidate(offerOnly);
  };
  const schedule = (intent, delay = 40) => {
    if (stopped || disconnected || !visible()) return;
    pending = intent;
    clearTimeout(timer);
    if (!inFlight) timer = setTimeout(drain, delay);
  };
  async function drain() {
    if (!pending || stopped || disconnected || !visible()) return;
    const intent = pending;
    pending = null;
    const sequence = generation;
    inFlight = true;
    try {
      const snapshot = await load();
      if (sequence !== generation || stopped || !visible()) return;
      if (snapshot?.retry) throw new Error("Snapshot unavailable");
      legacy = Boolean(snapshot?.legacy);
      eligible = snapshot?.eligible !== false;
      update(snapshot || {});
      if (!pending && legacy && eligible && intent.awaitOffer && !snapshot?.offer && intent.attempt < retryDelays.length) {
        pending = { ...intent, attempt: intent.attempt + 1, delay: retryDelays[intent.attempt] };
      }
    } catch {
      if (sequence === generation && !stopped) {
        invalidate(false);
        if (!pending && intent.attempt < retryDelays.length) {
          pending = { ...intent, attempt: intent.attempt + 1, delay: retryDelays[intent.attempt] };
        }
      }
    } finally {
      inFlight = false;
      if (pending) schedule(pending, pending.delay);
    }
  }

  const request = (awaitOffer = false) => schedule({ attempt: 0, awaitOffer });
  const onScoped = event => {
    if (event.detail?.conversationId === conversationId && event.detail.protected !== false) request();
  };
  const onHistory = event => {
    if (event.detail?.conversationId !== conversationId) return;
    clear(false);
    request();
  };
  const onRun = event => {
    if (event.detail?.conversationId !== conversationId) return;
    if (event.detail.running) clear(event.detail.runId?.startsWith("protected-reply-") === true);
    else if (eligible) request(legacy);
  };
  const onDisconnect = () => { disconnected = true; clear(false); };
  const onReconnect = () => {
    disconnected = false;
    clear(false);
    request();
  };
  const onVisibility = () => {
    if (!visible()) clear(false);
    else request();
  };
  const onAuthorization = event => {
    if (event.detail?.conversationId && event.detail.conversationId !== conversationId) return;
    clear(false);
    request();
  };
  const handlers = {
    flopsReplyUpdate: onScoped,
    flopsInboxConversationHistoryChanged: onHistory,
    flopsInboxConversationRun: onRun,
    flopsInboxDisconnected: onDisconnect,
    flopsInboxReconnected: onReconnect,
    flopsReplyAuthorizationChanged: onAuthorization,
    offline: onDisconnect,
  };
  Object.entries(handlers).forEach(([name, handler]) => window.addEventListener(name, handler));
  document.addEventListener("visibilitychange", onVisibility);
  const unsubscribe = subscribeAppForeground(() => { clear(false); request(); });
  request();
  return {
    refresh: () => request(),
    stop() {
      stopped = true;
      generation += 1;
      clearTimeout(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      Object.entries(handlers).forEach(([name, handler]) => window.removeEventListener(name, handler));
    },
  };
}
