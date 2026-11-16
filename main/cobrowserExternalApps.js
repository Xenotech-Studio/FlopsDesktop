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
  const seen = new WeakSet(), input = new WeakMap();
  return {
    // Native page input grants one short-lived opportunity to ASK again, never
    // authority to open an App. DOM dispatchEvent/click cannot mint this credit.
    userInput(wc) { if (!current) input.set(wc, { expires: now() + 5000 }); },
    popupInput(wc) {
      const credit = input.get(wc); input.delete(wc);
      let used = false;
      return guest => { if (used) return; used = true;
        if (!current && credit && credit.expires >= now()) input.set(guest, credit); };
    },
    request(wc, host, details, presentationContext) {
      const credit = input.get(wc); input.delete(wc);
      const explicit = credit && credit.expires >= now();
      // Automatic requests retain per-document dedupe + global cooldown. A new
      // native click/key activation bypasses only these two rules, never the lock.
      if (!host || host.isDestroyed() || wc.isDestroyed() || current ||
          (!explicit && (seen.has(wc) || now() < nextAllowed))) return false;
      seen.add(wc); nextAllowed = now() + 30000;
      const token = {};
      current = { token, wc, dismiss: null };
      try {
        const presentation = present(host, details, presentationContext);
        current.dismiss = presentation.dismiss;
        current.isPending = presentation.isPending;
        Promise.resolve(presentation.done).catch(() => {}).finally(() => { if (current?.token === token) current = null; presentationContext?.onSettled?.(); });
      } catch { if (current?.token === token) current = null; presentationContext?.onSettled?.(); }
      return true;
    },
    invalidate(wc) {
      if (current?.wc === wc && !current.isPending?.()) { const old = current; current = null; old.dismiss?.(); }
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
const gate = createRequestGate({ present: (host, details, context) => require('./cobrowserExternalAppPrompt').showExternalAppPrompt(host, details, undefined, context) });

function installExternalAppNavigation(wc, { getHost, getPresentation, getNavigation, requests = gate, allowInternal = () => false } = {}) {
  let attempt = null, inFlight = null;
  const noteAttempt = (target, main = true) => {
    if (!inFlight) attempt = { target, main, token: getNavigation?.()?.identity() };
  };
  function intercept(target, source, popup = false) {
    if (allowInternal(target)) return false;
    const result = classifyExternalUrl(target);
    if (result.kind === 'web') return false;
    const nav = getNavigation?.();
    if (inFlight) return true;
    if (!popup && attempt?.target === target && nav && !nav.sameIdentity(attempt.token)) return true;
    const cleanup = nav?.externalHandoff(!popup && attempt?.target === target ? attempt.token : nav.identity(), popup || attempt?.main === false);
    const flight = {}; inFlight = flight;
    let finished = false;
    const onSettled = () => { if (finished) return; finished = true; if (inFlight === flight) inFlight = null; try { cleanup?.(); } catch { /* Keep the actual document if native history changed. */ } };
    if (getPresentation && !getPresentation()) { onSettled(); return true; }
    const accepted = requests.request(wc, getHost(), { ...result, target: result.target || String(target || '').slice(0, 2081),
      source: sourceOrigin(source), page: sourceOrigin(wc.getURL()) }, { getPresentation, source: wc, onSettled });
    if (accepted === false) onSettled();
    return true;
  }
  const navigation = (event, legacyUrl) => {
    const target = event.url || legacyUrl;
    // External handlers go through Chromium sandbox checks and Electron's
    // openExternal permission entry below. Only blocked URLs are cancelled here.
    if (allowInternal(target)) return;
    if (classifyExternalUrl(target).kind !== 'web') noteAttempt(target, event.isMainFrame !== false);
    if (classifyExternalUrl(target).kind !== 'blocked') return;
    event.preventDefault();
    intercept(target, event.initiator?.url || event.frame?.url);
  };
  wc.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown' && ['left', 'middle'].includes(mouse.button)) requests.userInput?.(wc);
  });
  wc.on('before-input-event', (_event, key) => {
    if (key.type === 'keyDown' && !key.isAutoRepeat && ['Enter', ' ', 'Space'].includes(key.key)) requests.userInput?.(wc);
  });
  wc.on('will-frame-navigate', navigation);
  wc.on('will-navigate', navigation);
  wc.on('will-redirect', navigation);
  wc.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return;
    if (classifyExternalUrl(details.url).kind === 'web') { requests.invalidate(wc); inFlight = null; }
    else noteAttempt(details.url);
  });
  wc.on('did-navigate', () => requests.navigated(wc));
  controllers.set(wc, { intercept });
  wc.once('destroyed', () => { requests.invalidate(wc); controllers.delete(wc); });
  wc.on('render-process-gone', () => requests.invalidate(wc));
  return { windowOpen: details => intercept(details.url || 'about:blank', details.referrer?.url, true),
    popupInput: () => requests.popupInput?.(wc) || (() => {}) };
}
module.exports = { classifyExternalUrl, sourceOrigin, createRequestGate, installExternalAppNavigation, handleExternalAppPermission };
