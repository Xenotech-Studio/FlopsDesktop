// Only product sessions are controlled here. Never enumerate sessions or modify
// process proxy variables: page partitions and child agents own their routing.
const { session } = require('electron');
const { requestRuntime } = require('../bridge/runtimeClient');
let effective = null;
let last = { error: '尚未取得 Core 网络设置' };
let initializing = null;
let directSession;
let gated = false;
let applyError = null;
let loadGateway;
let gatewayRequest;
let gatewayCached = null;
let gatewayGen = 0;
const RESTORE_AUTHORITY_PATH = '/api/cobrowser/restore-authority';
const GATEWAY_PATH = /^\/api\/(?:conversations(?:\/[^?#]*)?|cobrowser\/(?:(?:waits|windows|shared_tabs)(?:\/[^?#]*)?|executor_windows|restore-authority))$/;
const BEARER_AUTH = /^Bearer\s+\S+$/i;

function isAuthenticatedGet(options) {
  const method = String(options?.method || 'GET').toUpperCase();
  if (method !== 'GET') return false;
  const headers = new Headers(options?.headers);
  return BEARER_AUTH.test(String(headers.get('authorization') || '').trim());
}

function isValidGateway(value) {
  return Boolean(
    value?.enabled &&
    /^[A-Za-z0-9_-]{43}$/.test(value.ticket || '') &&
    [value.httpPort, value.wsPort].every(port => Number.isInteger(port) && port > 0 && port < 65536)
  );
}

function gatewayKey(value) {
  return isValidGateway(value) ? `${value.httpPort}:${value.wsPort}:${value.ticket}` : '';
}

function invalidateGateway() {
  gatewayGen += 1;
  gatewayCached = null;
  gatewayRequest = undefined;
}

function installStartupGate() {
  if (gated) return;
  gated = true;
  const core = new URL(require('../bridge/runtimeClient').RUNTIME_BASE_URL);
  const allowBeforeReady = raw => {
    const url = new URL(raw);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      (url.port === '4000' || url.origin === core.origin);
  };
  // Fault UI is local and remains loadable. These are the only two business
  // sessions; page, private and icon sessions never receive this listener.
  for (const ses of [session.defaultSession, session.fromPartition('electron-updater', { cache: false })]) {
    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
      callback({ cancel: effective === null && !allowBeforeReady(details.url) });
    });
  }
}

function requireReady() {
  if (effective === null) throw new Error(last.error || 'Core 网络设置不可用');
}
function status() { return { ...last, gui_effective: effective }; }

async function initialize() {
  installStartupGate();
  if (initializing) return initializing;
  initializing = (async () => {
    try {
      if (applyError) throw applyError;
      const value = await requestRuntime('/core/network/preferences', { timeoutMs: 3000 });
      if (value.version !== 1 || typeof value.core_effective !== 'boolean' || typeof value.saved !== 'boolean' || value.error) {
        throw new Error(value.error || 'Core 不支持网络设置，请升级 Core');
      }
      if (effective === null) {
        try {
          // Apply Core's running generation, not a pending value saved for restart.
          if (value.core_effective) {
            await session.defaultSession.setProxy({ mode: 'direct' });
            await session.fromPartition('electron-updater', { cache: false }).setProxy({ mode: 'direct' });
          }
          directSession = session.fromPartition('flops-business-direct', { cache: false });
          await directSession.setProxy({ mode: 'direct' });
          effective = value.core_effective;
        } catch (error) {
          // A partial session update cannot safely be undone by a later read of
          // a different Core generation. Keep the gate shut until app restart.
          applyError = new Error(`应用网络设置失败，请重启桌面程序：${error.message}`);
          throw applyError;
        }
      }
      last = value;
    } catch (error) {
      last = { ...last, error: `网络设置不可用（Core 未运行、版本不支持或读取失败）：${error.message}` };
    }
    return status();
  })();
  try { return await initializing; } finally { initializing = null; }
}
async function save(forceDirect) {
  // No auto-start, retry of writes, reconnection, or session reconfiguration.
  last = await requestRuntime('/core/network/preferences', {
    method: 'POST', body: JSON.stringify({ force_direct: forceDirect }), timeoutMs: 3000,
  });
  return status();
}
function configureGateway(loader) {
  loadGateway = loader;
  invalidateGateway();
}

async function desktopGateway({ refresh = false } = {}) {
  requireReady();
  if (!effective) return { enabled: false };
  if (!loadGateway) return { enabled: true };
  if (refresh) {
    invalidateGateway();
  }
  if (gatewayCached) return gatewayCached;
  if (!gatewayRequest) {
    const gen = gatewayGen;
    gatewayRequest = Promise.resolve().then(loadGateway).then(value => {
      if (gatewayGen !== gen) {
        return isValidGateway(value) ? value : { enabled: true };
      }
      gatewayRequest = undefined;
      if (isValidGateway(value)) {
        gatewayCached = value;
        return value;
      }
      return { enabled: true };
    }, () => {
      if (gatewayGen === gen) gatewayRequest = undefined;
      return { enabled: true };
    });
  }
  return gatewayRequest;
}

function canRetryBody(body) {
  if (body == null) return true;
  if (typeof ReadableStream === 'function' && body instanceof ReadableStream) return false;
  return true;
}

function isRestoreAuthorityPathname(pathname) {
  if (pathname === RESTORE_AUTHORITY_PATH) return true;
  try {
    return decodeURIComponent(pathname) === RESTORE_AUTHORITY_PATH;
  } catch {
    return false;
  }
}

async function businessFetch(url, options) {
  requireReady();
  const target = new URL(url);
  const isFlopsOrigin = ['https://flops.xenotech.studio', 'http://flops.xenotech.studio'].includes(target.origin);
  if (isFlopsOrigin && isRestoreAuthorityPathname(target.pathname) && !isAuthenticatedGet(options)) {
    throw new Error('Flops Desktop only allows authenticated GET for /api/cobrowser/restore-authority');
  }
  if (!effective) return fetch(url, options);
  const directOptions = { ...options, credentials: 'omit' };
  if (!isFlopsOrigin ||
      target.username || target.password || !GATEWAY_PATH.test(target.pathname)) {
    return directSession.fetch(url, directOptions);
  }
  const gateway = await desktopGateway();
  if (!gateway.ticket) throw new Error('Flops Desktop gateway is unavailable in this Core version');
  const sendThroughGateway = gw => {
    const headers = new Headers(options?.headers);
    headers.set('X-Flops-Desktop-Gateway', gw.ticket);
    return directSession.fetch(`http://127.0.0.1:${gw.httpPort}${target.pathname}${target.search}`, {
      ...directOptions, headers, redirect: 'error',
    });
  };
  const firstKey = gatewayKey(gateway);
  const retryable = canRetryBody(options?.body);
  try {
    const res = await sendThroughGateway(gateway);
    if (res.status !== 403 || !retryable || options?.signal?.aborted) return res;
    const next = await desktopGateway({ refresh: true });
    if (!next.ticket || gatewayKey(next) === firstKey) return res;
    return sendThroughGateway(next);
  } catch (err) {
    if (!retryable || options?.signal?.aborted) throw err;
    const next = await desktopGateway({ refresh: true });
    if (!next.ticket || gatewayKey(next) === firstKey) throw err;
    return sendThroughGateway(next);
  }
}
function requestOptions() {
  requireReady();
  return effective ? { agent: false } : {};
}
module.exports = { installStartupGate, initialize, status, save, requireReady, businessFetch, requestOptions, configureGateway, desktopGateway, invalidateGateway };
