// Installed only in the main application renderer. CoBrowser page preloads
// and other BrowserWindow partitions do not import this module.
const HTTP_PATH = /^\/api\/(?:(?:conversations|flowtask|flowdoc|base)(?:\/[^?#]*)?|models\/config|user\/[^/]+|client\/compatibility)$/;
const WS_PATH = /^\/api\/(?:ws\/(?:terminal|asr|audio(?:\/global)?)|(?:flowtask\/ws\/project|flowdoc\/ws|base\/ws)\/[^/]+|webpage\/[^/]+\/stream)$/;
const REQUEST_HEADERS = new Set([
  'accept', 'authorization', 'content-type', 'if-match', 'if-none-match',
  'x-client-instance-id', 'x-client-platform', 'x-client-version', 'x-flops-device-id', 'x-flops-time-zone',
]);
const BODY_LIMIT = 32 * 1024 * 1024;
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

function isValidGateway(gateway) {
  return Boolean(
    gateway?.enabled &&
    TICKET_RE.test(gateway.ticket || '') &&
    [gateway.httpPort, gateway.wsPort].every(port => Number.isInteger(port) && port > 0 && port < 65536)
  );
}

function gatewayKey(gateway) {
  return isValidGateway(gateway) ? `${gateway.httpPort}:${gateway.wsPort}:${gateway.ticket}` : '';
}

function eligible(input, ws) {
  let url;
  try {
    const base = typeof document !== 'undefined' && document?.baseURI ? document.baseURI : undefined;
    url = base ? new URL(input, base) : new URL(input);
  } catch {
    return null;
  }
  const schemes = ws ? ['ws:', 'wss:', 'http:', 'https:'] : ['http:', 'https:'];
  if (!schemes.includes(url.protocol) || url.hostname !== 'flops.xenotech.studio' ||
      url.port || url.username || url.password || !(ws ? WS_PATH : HTTP_PATH).test(url.pathname)) return null;
  return url;
}

function makeSimpleEvent(type) {
  if (typeof Event === 'function') return new Event(type);
  return { type };
}

function makeMessageEvent(ev) {
  if (typeof MessageEvent === 'function') {
    return new MessageEvent('message', {
      data: ev?.data,
      origin: ev?.origin || '',
      lastEventId: ev?.lastEventId || '',
    });
  }
  return { type: 'message', data: ev?.data, origin: ev?.origin || '' };
}

function makeCloseEvent(ev) {
  const code = Number.isInteger(ev?.code) ? ev.code : 1006;
  const reason = typeof ev?.reason === 'string' ? ev.reason : '';
  const wasClean = Boolean(ev?.wasClean);
  if (typeof CloseEvent === 'function') {
    return new CloseEvent('close', { code, reason, wasClean });
  }
  const out = makeSimpleEvent('close');
  try {
    Object.defineProperties(out, {
      code: { value: code, enumerable: true },
      reason: { value: reason, enumerable: true },
      wasClean: { value: wasClean, enumerable: true },
    });
  } catch {
    return { type: 'close', code, reason, wasClean };
  }
  return out;
}

export function installDesktopNetwork(gateway, { refreshGateway } = {}) {
  if (!gateway?.enabled) return;
  let currentGateway = gateway;
  let inflightRefresh = null;

  async function refreshCurrentGateway(staleKey) {
    if (typeof refreshGateway !== 'function') return currentGateway;
    if (staleKey && isValidGateway(currentGateway) && gatewayKey(currentGateway) !== staleKey) {
      return currentGateway;
    }
    if (!inflightRefresh) {
      inflightRefresh = Promise.resolve()
        .then(() => refreshGateway())
        .then(next => {
          if (isValidGateway(next)) {
            currentGateway = next;
          }
          return currentGateway;
        }, () => currentGateway)
        .finally(() => {
          inflightRefresh = null;
        });
    }
    return inflightRefresh;
  }

  const nativeFetch = globalThis.fetch.bind(globalThis);
  const NativeSocket = globalThis.WebSocket;

  globalThis.fetch = async (input, init) => {
    const url = eligible(input instanceof Request ? input.url : input, false);
    if (!url) return nativeFetch(input, init);
    let active = currentGateway;
    if (!isValidGateway(active) && typeof refreshGateway === 'function') {
      active = await refreshCurrentGateway('');
    }
    if (!isValidGateway(active)) {
      throw new TypeError('Core desktop gateway is unavailable. Restart with the matching Core version.');
    }
    const request = new Request(input, init);
    const baseHeaders = [];
    for (const [name, value] of request.headers) {
      if (REQUEST_HEADERS.has(name)) baseHeaders.push([name, value]);
    }
    const body = request.body ? await request.arrayBuffer() : undefined;
    if (body?.byteLength > BODY_LIMIT) throw new TypeError('Desktop gateway request exceeds 32 MiB');

    const sendThroughGateway = (gw) => {
      const headers = new Headers(baseHeaders);
      headers.set('X-Flops-Desktop-Gateway', gw.ticket);
      return nativeFetch(`http://127.0.0.1:${gw.httpPort}${url.pathname}${url.search}`, {
        method: request.method, headers, body, signal: request.signal,
        credentials: 'omit', redirect: 'error', cache: 'no-store',
      });
    };

    const firstKey = gatewayKey(active);
    try {
      const res = await sendThroughGateway(active);
      if (res.status !== 403 || request.signal?.aborted) return res;
      const next = await refreshCurrentGateway(firstKey);
      if (!isValidGateway(next) || gatewayKey(next) === firstKey) return res;
      return sendThroughGateway(next);
    } catch (err) {
      if (request.signal?.aborted) throw err;
      const next = await refreshCurrentGateway(firstKey);
      if (!isValidGateway(next) || gatewayKey(next) === firstKey) throw err;
      return sendThroughGateway(next);
    }
  };

  class DesktopWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    static [Symbol.hasInstance](instance) {
      return Boolean(
        instance &&
        (instance instanceof NativeSocket ||
          (typeof instance === 'object' && instance._isDesktopWebSocket === true))
      );
    }

    constructor(input, protocols) {
      const url = eligible(input, true);
      if (!url) {
        return new NativeSocket(input, protocols);
      }
      if (protocols && (typeof protocols === 'string' || protocols.length)) {
        throw new TypeError('WebSocket subprotocol is unavailable on this desktop route');
      }
      if (!isValidGateway(currentGateway) && typeof refreshGateway !== 'function') {
        throw new TypeError('Core desktop gateway is unavailable. Restart with the matching Core version.');
      }
      super();
      this._isDesktopWebSocket = true;
      this.CONNECTING = 0;
      this.OPEN = 1;
      this.CLOSING = 2;
      this.CLOSED = 3;
      this._targetUrl = url;
      this._binaryType = 'blob';
      this._inner = null;
      this._opened = false;
      this._closedByCaller = false;
      this._retried = false;
      this._recovering = false;
      this._terminated = false;
      this._onopen = null;
      this._onmessage = null;
      this._onerror = null;
      this._onclose = null;

      if (isValidGateway(currentGateway)) {
        this._attachInner(currentGateway);
      } else {
        this._retried = true;
        this._recovering = true;
        void refreshCurrentGateway('').then((next) => {
          if (this._closedByCaller || this._terminated) return;
          this._recovering = false;
          if (isValidGateway(next)) {
            this._attachInner(next);
          } else {
            this._terminated = true;
            this._emit('error', makeSimpleEvent('error'));
            this._emit('close', makeCloseEvent({
              code: 1006,
              reason: 'Core desktop gateway unavailable',
              wasClean: false,
            }));
          }
        });
      }
    }

    _emit(type, eventObj) {
      const handler = this[`_on${type}`];
      if (typeof handler === 'function') {
        try { handler.call(this, eventObj); } catch (e) { setTimeout(() => { throw e; }, 0); }
      }
      this.dispatchEvent(eventObj);
    }

    _detachInner(sock) {
      if (!sock) return;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
    }

    _attachInner(gw) {
      const usedKey = gatewayKey(gw);
      const sock = new NativeSocket(`ws://127.0.0.1:${gw.wsPort}/${gw.ticket}${this._targetUrl.pathname}${this._targetUrl.search}`);
      try { sock.binaryType = this._binaryType; } catch { /* ignore */ }
      this._inner = sock;

      let sawError = false;
      let recoveryStarted = false;

      const startRecovery = (pendingCloseEv) => {
        if (recoveryStarted) return;
        recoveryStarted = true;
        this._recovering = true;
        this._detachInner(sock);
        try {
          if (sock.readyState === 0 || sock.readyState === 1) sock.close();
        } catch { /* ignore */ }

        void refreshCurrentGateway(usedKey).then((next) => {
          if (this._closedByCaller || this._terminated) return;
          this._retried = true;
          this._recovering = false;
          if (isValidGateway(next) && gatewayKey(next) !== usedKey) {
            this._attachInner(next);
            return;
          }
          this._terminated = true;
          if (sawError) {
            this._emit('error', makeSimpleEvent('error'));
          }
          this._emit('close', makeCloseEvent(pendingCloseEv || { code: 1006, reason: '', wasClean: false }));
        });
      };

      sock.onopen = () => {
        if (this._inner !== sock || this._closedByCaller || this._terminated) return;
        this._opened = true;
        this._emit('open', makeSimpleEvent('open'));
      };

      sock.onmessage = (ev) => {
        if (this._inner !== sock || this._terminated) return;
        this._emit('message', makeMessageEvent(ev));
      };

      sock.onerror = () => {
        if (this._inner !== sock || this._terminated) return;
        if (!this._opened && !this._closedByCaller && !this._retried && typeof refreshGateway === 'function') {
          sawError = true;
          startRecovery({ code: 1006, reason: '', wasClean: false });
          return;
        }
        this._emit('error', makeSimpleEvent('error'));
      };

      sock.onclose = (ev) => {
        if (this._inner !== sock || this._terminated) return;
        if (!this._opened && !this._closedByCaller && !this._retried && typeof refreshGateway === 'function') {
          startRecovery(ev);
          return;
        }
        this._terminated = true;
        this._emit('close', makeCloseEvent(ev));
      };
    }

    get url() { return this._inner ? this._inner.url : this._targetUrl.href; }
    get readyState() {
      if (this._terminated) return 3;
      if (this._closedByCaller && (!this._inner || this._recovering)) return 3;
      if (this._recovering) return 0;
      return this._inner ? this._inner.readyState : 3;
    }
    get bufferedAmount() { return this._inner ? (this._inner.bufferedAmount || 0) : 0; }
    get extensions() { return this._inner ? (this._inner.extensions || '') : ''; }
    get protocol() { return this._inner ? (this._inner.protocol || '') : ''; }
    get binaryType() { return this._inner ? this._inner.binaryType : this._binaryType; }
    set binaryType(value) {
      this._binaryType = value;
      if (this._inner) this._inner.binaryType = value;
    }

    get onopen() { return this._onopen; }
    set onopen(fn) { this._onopen = typeof fn === 'function' ? fn : null; }
    get onmessage() { return this._onmessage; }
    set onmessage(fn) { this._onmessage = typeof fn === 'function' ? fn : null; }
    get onerror() { return this._onerror; }
    set onerror(fn) { this._onerror = typeof fn === 'function' ? fn : null; }
    get onclose() { return this._onclose; }
    set onclose(fn) { this._onclose = typeof fn === 'function' ? fn : null; }

    send(data) {
      if (!this._inner || this._recovering || this._terminated) {
        throw new DOMException('WebSocket is not open.', 'InvalidStateError');
      }
      return this._inner.send(data);
    }

    close(code, reason) {
      if (this._terminated) return;
      this._closedByCaller = true;
      if (this._recovering || !this._inner) {
        this._recovering = false;
        this._terminated = true;
        if (this._inner) {
          this._detachInner(this._inner);
          try { this._inner.close(); } catch { /* ignore */ }
        }
        queueMicrotask(() => {
          this._emit('close', makeCloseEvent({
            code: Number.isInteger(code) ? code : 1000,
            reason: typeof reason === 'string' ? reason : '',
            wasClean: false,
          }));
        });
        return;
      }
      if (reason !== undefined) {
        this._inner.close(code, reason);
      } else if (code !== undefined) {
        this._inner.close(code);
      } else {
        this._inner.close();
      }
    }
  }

  globalThis.WebSocket = DesktopWebSocket;
}

export async function startDesktopNetwork() {
  if (!window.flopsCore?.desktopGateway) return;
  installDesktopNetwork(
    await window.flopsCore.desktopGateway(),
    { refreshGateway: () => window.flopsCore.desktopGateway({ refresh: true }) },
  );
}
