// Installed only in the main application renderer. CoBrowser page preloads
// and other BrowserWindow partitions do not import this module.
const HTTP_PATH = /^\/api\/(?:(?:conversations|flowtask|flowdoc|base)(?:\/[^?#]*)?|models\/config|user\/[^/]+|client\/compatibility)$/;
const WS_PATH = /^\/api\/(?:ws\/(?:terminal|asr|audio(?:\/global)?)|(?:flowtask\/ws\/project|flowdoc\/ws|base\/ws)\/[^/]+|webpage\/[^/]+\/stream)$/;
const REQUEST_HEADERS = new Set([
  'accept', 'authorization', 'content-type', 'if-match', 'if-none-match',
  'x-client-instance-id', 'x-client-platform', 'x-client-version', 'x-flops-device-id', 'x-flops-time-zone',
]);
const BODY_LIMIT = 32 * 1024 * 1024;

function eligible(input, ws) {
  let url;
  try { url = new URL(input, document.baseURI); } catch { return null; }
  const schemes = ws ? ['ws:', 'wss:', 'http:', 'https:'] : ['http:', 'https:'];
  if (!schemes.includes(url.protocol) || url.hostname !== 'flops.xenotech.studio' ||
      url.port || url.username || url.password || !(ws ? WS_PATH : HTTP_PATH).test(url.pathname)) return null;
  return url;
}

export function installDesktopNetwork(gateway) {
  if (!gateway?.enabled) return;
  const configured = /^[A-Za-z0-9_-]{43}$/.test(gateway.ticket || '') &&
    [gateway.httpPort, gateway.wsPort].every(port => Number.isInteger(port) && port > 0 && port < 65536);
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const NativeSocket = globalThis.WebSocket;
  globalThis.fetch = async (input, init) => {
    const url = eligible(input instanceof Request ? input.url : input, false);
    if (!url) return nativeFetch(input, init);
    if (!configured) throw new TypeError('Core desktop gateway is unavailable. Restart with the matching Core version.');
    const request = new Request(input, init);
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      if (REQUEST_HEADERS.has(name)) headers.set(name, value);
    }
    headers.set('X-Flops-Desktop-Gateway', gateway.ticket);
    const body = request.body ? await request.arrayBuffer() : undefined;
    if (body?.byteLength > BODY_LIMIT) throw new TypeError('Desktop gateway request exceeds 32 MiB');
    return nativeFetch(`http://127.0.0.1:${gateway.httpPort}${url.pathname}${url.search}`, {
      method: request.method, headers, body, signal: request.signal,
      credentials: 'omit', redirect: 'error', cache: 'no-store',
    });
  };
  globalThis.WebSocket = class DesktopWebSocket extends NativeSocket {
    constructor(input, protocols) {
      const url = eligible(input, true);
      if (!url) {
        super(input, protocols);
        return;
      }
      if (!configured) throw new TypeError('Core desktop gateway is unavailable. Restart with the matching Core version.');
      if (protocols && (typeof protocols === 'string' || protocols.length)) {
        throw new TypeError('WebSocket subprotocol is unavailable on this desktop route');
      }
      super(`ws://127.0.0.1:${gateway.wsPort}/${gateway.ticket}${url.pathname}${url.search}`);
    }
  };
}

export async function startDesktopNetwork() {
  if (!window.flopsCore?.desktopGateway) return;
  installDesktopNetwork(await window.flopsCore.desktopGateway());
}
