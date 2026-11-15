'use strict';

// Explicitly reviewed app handlers only. Unknown/system/executable protocols never
// reach the OS, even after confirmation. No URL, decision or grant is persisted.
const APP_PROTOCOLS = new Set(['weixin:', 'zoommtg:', 'zoomus:', 'mailto:', 'tel:', 'sms:', 'facetime:', 'facetime-audio:', 'lark:']);
function classifyExternalUrl(value) {
  if (typeof value !== 'string' || !value) return { kind: 'blocked', reason: '链接格式无效' };
  let url;
  try { url = new URL(value); } catch { return { kind: 'blocked', reason: '链接格式无效' }; }
  // Do not apply external-handler length/encoding rules to ordinary browsing or
  // downloads (e.g. long signed HTTP URLs). Their existing browser policy owns them.
  if (['http:', 'https:', 'blob:'].includes(url.protocol) || value === 'about:blank') return { kind: 'web' };
  try {
    if (value.length > 2081 || /[\s\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
        /%(?![0-9a-f]{2})/i.test(value) || /[\u0000-\u001f\u007f]/u.test(decodeURIComponent(value))) throw Error();
  } catch { return { kind: 'blocked', reason: '链接格式无效' }; }
  if (!APP_PROTOCOLS.has(url.protocol)) return { kind: 'blocked', protocol: url.protocol, reason: '不支持或已阻止此协议，未调用本机 App' };
  // Official AppLink landing pages generate lark://applink.<brand>/client/...
  // Support that reviewed route family, not every internal Lark command/alias.
  if (url.protocol === 'lark:' && (
    !/^lark:\/\//i.test(value) ||
    !['applink.feishu.cn', 'applink.larksuite.com', 'applink'].includes(url.hostname.toLowerCase()) ||
    url.port || url.hash || !/^\/client\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)+\/?$/i.test(url.pathname)
  )) return { kind: 'blocked', reason: '不支持或无效的 Lark AppLink' };
  const appAuthority = ['weixin:', 'zoommtg:', 'zoomus:'].includes(url.protocol);
  const bareAppLaunch = appAuthority && value.toLowerCase() === url.protocol + '//';
  // Bare app launchers and mailto: (compose without a recipient) are valid URIs.
  if (url.username || url.password ||
      (!bareAppLaunch && url.protocol !== 'mailto:' && !value.slice(url.protocol.length)) ||
      (appAuthority && (!value.toLowerCase().startsWith(url.protocol + '//') || (!url.hostname && !bareAppLaunch)))) return { kind: 'blocked', reason: '链接格式无效' };
  return { kind: 'external', protocol: url.protocol, target: url.href };
}
function sourceOrigin(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) ? u.origin : '来源无法核实'; } catch { return '来源无法核实'; }
}

function createRequestGate({ present, now = Date.now }) {
  let current = null, nextAllowed = 0;
  const seen = new WeakSet();
  return {
    request(wc, host, details) {
      // One prompt per document, one for the entire local browser at a time, and
      // a global cooldown across navigation/new tabs. No queued surprise prompts.
      if (!host || host.isDestroyed() || wc.isDestroyed() || current || seen.has(wc) || now() < nextAllowed) return false;
      seen.add(wc); nextAllowed = now() + 30000;
      const token = {};
      current = { token, wc, dismiss: null };
      try {
        const presentation = present(host, details);
        current.dismiss = presentation.dismiss;
        Promise.resolve(presentation.done).catch(() => {}).finally(() => { if (current?.token === token) current = null; });
      } catch { current = null; }
      return true;
    },
    invalidate(wc) {
      if (current?.wc === wc) { current.dismiss?.(); current = null; }
    },
    navigated(wc) { this.invalidate(wc); seen.delete(wc); },
  };
}
const controllers = new WeakMap();
function handleExternalAppPermission(wc, permission, callback, details = {}) {
  if (permission !== 'openExternal') return false;
  callback(false); // Never let Electron's native external-protocol path launch.
  try { controllers.get(wc)?.intercept(details.externalURL, details.requestingUrl); } catch { /* denied, never fall back to native launch */ }
  return true;
}
const gate = createRequestGate({ present: (host, details) => require('./cobrowserExternalAppPrompt').showExternalAppPrompt(host, details) });

function installExternalAppNavigation(wc, { getHost, requests = gate, allowInternal = () => false } = {}) {
  function intercept(target, source) {
    if (allowInternal(target)) return false;
    const result = classifyExternalUrl(target);
    if (result.kind === 'web') return false;
    requests.request(wc, getHost(), { ...result, target: result.target || String(target || '').slice(0, 2081),
      source: sourceOrigin(source), page: sourceOrigin(wc.getURL()) });
    return true;
  }
  const navigation = (event, legacyUrl) => {
    const target = event.url || legacyUrl;
    // External handlers go through Chromium sandbox checks and Electron's
    // openExternal permission entry below. Only blocked URLs are cancelled here.
    if (allowInternal(target) || classifyExternalUrl(target).kind !== 'blocked') return;
    event.preventDefault();
    intercept(target, event.initiator?.url || event.frame?.url);
  };
  wc.on('will-frame-navigate', navigation);
  wc.on('will-navigate', navigation);
  wc.on('will-redirect', navigation);
  wc.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument && classifyExternalUrl(details.url).kind === 'web') requests.invalidate(wc);
  });
  wc.on('did-navigate', () => requests.navigated(wc));
  controllers.set(wc, { intercept });
  wc.once('destroyed', () => { requests.invalidate(wc); controllers.delete(wc); });
  wc.on('render-process-gone', () => requests.invalidate(wc));
  return { windowOpen: details => intercept(details.url || 'about:blank', details.referrer?.url) };
}
module.exports = { classifyExternalUrl, sourceOrigin, createRequestGate, installExternalAppNavigation, handleExternalAppPermission };
