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
function businessFetch(url, options) {
  requireReady();
  return effective ? directSession.fetch(url, { ...options, credentials: 'omit' }) : fetch(url, options);
}
function requestOptions() {
  requireReady();
  return effective ? { agent: false } : {};
}
module.exports = { installStartupGate, initialize, status, save, requireReady, businessFetch, requestOptions };
