import { subscribeAppForeground } from "./appForeground.js";

const retryDelays = [500, 1500, 3500];
const generatingReconcileDelays = [1200, 2500, 4000];
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;

export function watchProtectedReplies({
  conversationId, load, update, invalidate, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  let stopped = false;
  let disconnected = false;
  let legacy = false;
  let eligible = true;
  let generation = 0;
  let requestSeq = 0;
  let consecutiveTimeouts = 0;
  let pending = null;
  let inFlight = false;
  let activeController = null;
  let activeRequestTimer;
  let timer;

  const visible = () => document.visibilityState !== "hidden" && navigator.onLine !== false;
  const abortActiveRequest = () => {
    requestSeq += 1;
    clearTimeout(activeRequestTimer);
    activeRequestTimer = undefined;
    activeController?.abort();
    activeController = null;
    inFlight = false;
  };
  const clear = offerOnly => {
    generation += 1;
    if (!offerOnly) consecutiveTimeouts = 0;
    pending = null;
    clearTimeout(timer);
    abortActiveRequest();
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
    const reqId = ++requestSeq;
    const reqController = new AbortController();
    activeController = reqController;
    clearTimeout(activeRequestTimer);
    activeRequestTimer = undefined;
    inFlight = true;
    let timedOut = false;
    try {
      // Guard single snapshot query from hanging forever (not a model generation timeout):
      // if a snapshot RPC stalls, abort & drop generating/untrusted offer immediately.
      const snapshot = await new Promise((resolve, reject) => {
        if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
          activeRequestTimer = setTimeout(() => {
            timedOut = true;
            reqController.abort();
            reject(new Error("Protected snapshot request timed out"));
          }, requestTimeoutMs);
        }
        Promise.resolve()
          .then(() => load(reqController.signal))
          .then(resolve, reject);
      });
      if (sequence !== generation || reqId !== requestSeq || stopped || !visible() || reqController.signal.aborted) return;
      if (snapshot?.retry) throw new Error("Snapshot unavailable");
      consecutiveTimeouts = 0;
      legacy = Boolean(snapshot?.legacy);
      eligible = snapshot?.eligible !== false;
      update(snapshot || {});
      if (!pending && eligible && !snapshot?.offer && snapshot?.generating === true) {
        // Keep reconciling at steady 4s cadence while server explicitly confirms generating
        // (no hard timeout for long runs; recovers cleanly if a terminal SSE frame is dropped).
        const genAttempt = intent.generatingAttempt || 0;
        const delay = generatingReconcileDelays[Math.min(genAttempt, generatingReconcileDelays.length - 1)];
        pending = {
          ...intent,
          attempt: 0,
          generatingAttempt: genAttempt + 1,
          delay,
        };
      } else if (!pending && legacy && eligible && intent.awaitOffer && !snapshot?.offer && intent.attempt < retryDelays.length) {
        pending = { ...intent, attempt: intent.attempt + 1, delay: retryDelays[intent.attempt] };
      }
    } catch {
      if (sequence === generation && reqId === requestSeq && !stopped) {
        if (timedOut) consecutiveTimeouts += 1;
        else consecutiveTimeouts = 0;
        const willRetry = !pending && intent.attempt < retryDelays.length;
        const canPreserveHistory = timedOut && (willRetry || Boolean(pending)) && consecutiveTimeouts <= retryDelays.length;
        // Brief transient timeouts (while re-verification retries remain) only clear generating
        // and untrusted offer so already-authorized history does not flicker. Once retries are
        // exhausted (sustained inability to re-verify authorization), or on any non-timeout
        // error / revocation / disconnect / account switch, fail closed and clear history.
        invalidate(canPreserveHistory);
        if (willRetry) {
          pending = { ...intent, attempt: intent.attempt + 1, delay: retryDelays[intent.attempt] };
        }
      }
    } finally {
      if (reqId === requestSeq) {
        clearTimeout(activeRequestTimer);
        activeRequestTimer = undefined;
        if (activeController === reqController) activeController = null;
        inFlight = false;
        if (pending) schedule(pending, pending.delay);
      }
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
      pending = null;
      clearTimeout(timer);
      abortActiveRequest();
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      Object.entries(handlers).forEach(([name, handler]) => window.removeEventListener(name, handler));
    },
  };
}
