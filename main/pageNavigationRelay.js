const focusHosts = new WeakSet();
const hostViews = new WeakMap();
const hostActiveView = new WeakMap();
const hostSavedFocus = new WeakMap();
const registeredViews = new WeakMap();

function isFocusComposerKeyInput(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return false;
  if (input.isAutoRepeat || input.isComposing || input.key === 'Process') return false;
  if (input.alt || input.shift) return false;
  const mac = platform === 'darwin';
  if (mac ? (!input.meta || input.control) : (!input.control || input.meta)) return false;
  return input.code === 'KeyT' || String(input.key || '').toLowerCase() === 't';
}

function isCloseTabKeyInput(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return false;
  if (input.isAutoRepeat || input.isComposing || input.key === 'Process') return false;
  if (input.alt || input.shift) return false;
  const mac = platform === 'darwin';
  if (mac ? (!input.meta || input.control) : (!input.control || input.meta)) return false;
  return input.code === 'KeyW' || String(input.key || '').toLowerCase() === 'w';
}

function relayedHostShortcutOf(input, platform = process.platform) {
  if (isFocusComposerKeyInput(input, platform)) return { key: 't', code: 'KeyT' };
  if (isCloseTabKeyInput(input, platform)) return { key: 'w', code: 'KeyW' };
  return null;
}

function registerManagedView(target, wc) {
  let set = hostViews.get(target);
  if (!set) {
    set = new Set();
    hostViews.set(target, set);
  }
  let targetRegistered = registeredViews.get(target);
  if (!targetRegistered) {
    targetRegistered = new WeakSet();
    registeredViews.set(target, targetRegistered);
  }
  if (targetRegistered.has(wc)) return;
  targetRegistered.add(wc);
  set.add(wc);
  const onFocus = () => { hostActiveView.set(target, wc); };
  wc.on?.('focus', onFocus);
  wc.once?.('destroyed', () => {
    wc.removeListener?.('focus', onFocus);
    set.delete(wc);
    if (hostActiveView.get(target) === wc) hostActiveView.delete(target);
    if (hostSavedFocus.get(target) === wc) hostSavedFocus.delete(target);
  });
}

function findFocusedManagedView(target) {
  const set = hostViews.get(target);
  if (set) {
    for (const wc of set) {
      try {
        if (!wc.isDestroyed?.() && wc.isFocused?.()) return wc;
      } catch {}
    }
  }
  const active = hostActiveView.get(target);
  if (active && !active.isDestroyed?.() && !target.isFocused?.()) {
    return active;
  }
  try {
    const { BrowserWindow } = require('electron');
    const win = BrowserWindow?.fromWebContents?.(target);
    for (const child of win?.contentView?.children || []) {
      const wc = child?.webContents;
      if (wc && wc !== target && !wc.isDestroyed?.() && wc.isFocused?.()) return wc;
    }
  } catch {}
  return null;
}

function canRestoreManagedView(target, wc) {
  if (!wc || wc.isDestroyed?.()) return false;
  try {
    const { BrowserWindow } = require('electron');
    const win = BrowserWindow?.fromWebContents?.(target);
    if (win && !win.isDestroyed?.()) {
      const children = win.contentView?.children || [];
      const match = children.find((v) => v?.webContents === wc);
      if (match) {
        if (typeof match.getVisible === 'function' && !match.getVisible()) return false;
        const b = typeof match.getBounds === 'function' ? match.getBounds() : null;
        if (b && (b.width <= 0 || b.height <= 0 || b.x <= -5000 || b.y <= -5000)) return false;
      }
    }
  } catch {}
  return true;
}

function installFocusComposerKeyRelay(
  wc,
  host,
  { platform = process.platform, onlySubframe = false, shouldRelay, trackManagedView = !onlySubframe } = {},
) {
  if (!wc?.on) return () => {};
  installComposerFocus(host);
  const initialHost = host();
  if (trackManagedView && initialHost && wc !== initialHost) {
    registerManagedView(initialHost, wc);
  }
  const onInput = (event, input) => {
    const shortcut = relayedHostShortcutOf(input, platform);
    if (!shortcut) return;
    if (onlySubframe) {
      const focused = wc.focusedFrame;
      const main = wc.mainFrame;
      if (!focused || !main || focused === main) return;
    }
    if (typeof shouldRelay === 'function' && !shouldRelay()) return;
    const target = host();
    if (!target || target.isDestroyed?.()) return;
    event.preventDefault();
    target.send('browser:navigation-key', {
      type: 'keydown',
      key: shortcut.key,
      code: shortcut.code,
      repeat: false,
      metaKey: !!input.meta,
      altKey: false,
      ctrlKey: !!input.control,
      shiftKey: false,
    });
  };
  const detach = () => {
    wc.removeListener?.('before-input-event', onInput);
  };
  wc.on('before-input-event', onInput);
  wc.once?.('destroyed', detach);
  return detach;
}

function installComposerFocus(host) {
  const target = host();
  if (!target?.ipc || focusHosts.has(target)) return;
  focusHosts.add(target);
  target.on?.('focus', () => { hostActiveView.delete(target); });
  // Only the app shell can reclaim its own native view; pages have no capability.
  target.ipc.on('browser:focus-chat-composer', event => {
    if (event.sender === target && !target.isDestroyed() && (findFocusedManagedView(target) || !target.isFocused())) {
      target.focus();
    }
  });
  installFocusComposerKeyRelay(target, host, { onlySubframe: true, trackManagedView: false });
  target.ipc.handle?.('browser:sidebar-focus', (event, action) => {
    if (event.sender !== target || target.isDestroyed()) return { ok: false, restored: false, reclaimedFromWebView: false };
    if (action === 'claim') {
      const focusedWc = findFocusedManagedView(target);
      if (focusedWc) hostSavedFocus.set(target, focusedWc);
      else hostSavedFocus.delete(target);
      if (focusedWc || !target.isFocused()) target.focus();
      return { ok: true, reclaimedFromWebView: !!focusedWc };
    }
    if (action === 'restore') {
      const saved = hostSavedFocus.get(target);
      hostSavedFocus.delete(target);
      if (saved && canRestoreManagedView(target, saved)) {
        try {
          saved.focus();
          return { ok: true, restored: true };
        } catch {}
      }
      return { ok: true, restored: false };
    }
    if (action === 'clear') {
      hostSavedFocus.delete(target);
      return { ok: true, restored: false };
    }
    return { ok: false, restored: false };
  });
}

// Bound to each managed page, never to arbitrary renderer IPC. No page-world API.
function installPageNavigationRelay(wc, host, options = {}) {
  installComposerFocus(host);
  const initialHost = host();
  if (initialHost) registerManagedView(initialHost, wc);
  const shouldRelay = typeof options?.shouldRelay === 'function' ? options.shouldRelay : null;
  installFocusComposerKeyRelay(wc, host, {
    shouldRelay,
    trackManagedView: false,
  });
  let held = false;
  const send = (data, { bypassGuard = false } = {}) => {
    if (!bypassGuard && shouldRelay && !shouldRelay()) return;
    const target = host();
    if (target && !target.isDestroyed()) target.send('browser:navigation-key', data);
  };
  const relay = data => {
    if (shouldRelay && !shouldRelay()) return;
    if (!data || !['keydown', 'keyup'].includes(data.type)) return;
    const key = String(data.key || '');
    const code = String(data.code || '');
    const modifier = ['Meta', 'Alt', 'Control', 'Shift'].includes(key);
    // Shape allowlist only. Modifier semantics live in navModifiers and its
    // isolated-preload mirror, not a third navigation implementation here.
    const allowedEscape = (code === 'Escape' || key === 'Escape') &&
      !data.ctrlKey && !data.altKey && !data.shiftKey;
    const allowedFocusComposer = code === 'KeyT' && !data.altKey && !data.shiftKey &&
      (process.platform === 'darwin' ? (data.metaKey && !data.ctrlKey) : (data.ctrlKey && !data.metaKey));
    const allowedCloseTab = code === 'KeyW' && !data.altKey && !data.shiftKey &&
      (process.platform === 'darwin' ? (data.metaKey && !data.ctrlKey) : (data.ctrlKey && !data.metaKey));
    if (!modifier && !(/^(?:Digit|Numpad)[1-9]$/.test(code) || /^[1-9]$/.test(key) ||
      code === 'Backquote' || code === 'Comma' || code === 'Period' ||
      (data.metaKey && data.shiftKey && (code === 'Equal' || code === 'Minus')) ||
      (code === 'KeyD' && data.metaKey) || allowedEscape || allowedFocusComposer || allowedCloseTab ||
      ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key))) return;
    held = !!(data.metaKey || data.altKey);
    send({ type: data.type, key, code, repeat: !!data.repeat,
      metaKey: !!data.metaKey, altKey: !!data.altKey, ctrlKey: !!data.ctrlKey, shiftKey: !!data.shiftKey });
  };
  wc.ipc.on('browser:navigation-key', (event, data) => {
    if (event.sender === wc) relay(data);
  });
  // Keyup may land in a different view/window after navigation. Clear hints on
  // lifecycle loss too, without dispatching host blur (which clears other state).
  // `held` can only become true while `shouldRelay()` allowed a keydown, so
  // releasing it with `bypassGuard` safely clears any previously-held main hint
  // without ever emitting stray events from aux-only sessions.
  for (const name of ['blur', 'destroyed', 'render-process-gone', 'did-start-loading'])
    wc.on(name, () => {
      if (held) send({ type: 'keyup', key: 'Meta' }, { bypassGuard: true });
      held = false;
    });
  return relay;
}

// Subframes have no Electron preload: that preserves Blink's native prompt even
// in initial empty documents. Keyboard capture lives in a named isolated world;
// the website has no access to the CDP binding. No dialog uses this transport.
const NAVIGATION_WORLD = 'flops-frame-navigation';
const NAVIGATION_BINDING = '__flopsFrameNavigation';
function frameNavigationScript(mac) {
  return `(${captureFrameNavigation.toString()})(${JSON.stringify(mac)})`;
}
function captureFrameNavigation(mac) {
  if (window === window.top || window.__flopsFrameNavigationInstalled) return;
  window.__flopsFrameNavigationInstalled = true;
  const send = (kind, data) => window.__flopsFrameNavigation(JSON.stringify({ kind, data }));
  window.addEventListener('wheel', event => {
    if (!event.isTrusted || !event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    if (event.deltaY) send('zoom', event.deltaY < 0 ? 'in' : 'out');
  }, { capture: true, passive: false });
  // Mirror of src/utils/navModifiers.js. Keep modifier/digit rules in sync.
  let held = false;
  let commandBackquoteHeld = false;
  let plainEscArmed = false;
  let pendingEscDown = null;
  let plainEscTimer = null;
  const clearPlainEsc = () => {
    if (plainEscTimer != null) { clearTimeout(plainEscTimer); plainEscTimer = null; }
    plainEscArmed = false;
    pendingEscDown = null;
  };
  const clear = () => {
    if (held) send('navigation', { type: 'keyup', key: 'Meta' });
    held = false;
    commandBackquoteHeld = false;
    clearPlainEsc();
  };
  const hasPageOverlay = () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) return true;
    try {
      const els = document.querySelectorAll('dialog[open], [aria-modal="true"]:not([aria-hidden="true"]), [popover]:popover-open');
      for (const el of els) if (el.getClientRects?.().length) return true;
    } catch {}
    return false;
  };
  const editable = e => document.designMode === 'on' || e.composedPath().some(node =>
    node?.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME|WEBVIEW)$/.test(node?.tagName || ''));
  const flushPendingEsc = (withKeyUp) => {
    const down = pendingEscDown;
    if (plainEscTimer != null) { clearTimeout(plainEscTimer); plainEscTimer = null; }
    pendingEscDown = null;
    if (!down || down.defaultPrevented || hasPageOverlay()) return;
    const payload = {
      type: 'keydown', key: 'Escape', code: 'Escape', repeat: false,
      metaKey: false, altKey: false, ctrlKey: false, shiftKey: false,
    };
    send('navigation', payload);
    if (withKeyUp) {
      send('navigation', { ...payload, type: 'keyup' });
    } else {
      plainEscArmed = true;
    }
  };
  for (const type of ['keydown', 'keyup']) window.addEventListener(type, e => {
    if (!e.isTrusted) return; // Sites cannot synthesize host navigation.
    if (e.isComposing || e.keyCode === 229) { clear(); return; }
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'Escape' || e.code === 'Escape')) {
      if (type === 'keydown') {
        clearPlainEsc();
        if (!e.repeat && !editable(e) && !hasPageOverlay()) {
          pendingEscDown = e;
          plainEscTimer = setTimeout(() => flushPendingEsc(false), 0);
        }
        return;
      }
      if (pendingEscDown) {
        flushPendingEsc(true);
        return;
      }
      if (plainEscArmed) {
        plainEscArmed = false;
        send('navigation', {
          type: 'keyup', key: 'Escape', code: 'Escape', repeat: false,
          metaKey: false, altKey: false, ctrlKey: false, shiftKey: false,
        });
        return;
      }
    }
    const chatScroll = mac && e.altKey && !e.metaKey && !e.ctrlKey &&
      ['ArrowUp', 'ArrowDown'].includes(e.key);
    const scrollRelease = held && type === 'keyup' && ['Alt', 'ArrowUp', 'ArrowDown'].includes(e.key);
    const mod = mac ? e.metaKey && !e.altKey && !e.ctrlKey : e.altKey && !e.metaKey && !e.ctrlKey;
    const digit = /^(?:Digit|Numpad)[1-9]$/.test(e.code) || /^[1-9]$/.test(e.key);
    const digitModifier = mac && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    const modeStepCode = e.code === 'Comma' || e.code === 'Period';
    const macModeNav = mac && modeStepCode && (digitModifier || (mod && e.shiftKey));
    const optionTabNav = digitModifier && (digit || ['ArrowLeft', 'ArrowRight'].includes(e.key));
    const commandShiftFold = mac && type === 'keydown' && !e.repeat &&
      e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey && e.key !== 'Dead' &&
      (e.code === 'Equal' || e.code === 'Minus');
    const modifier = ['Meta', 'Alt', 'Control', 'Shift'].includes(e.key);
    // Physical key left of Digit1. Shift only changes ` to ~ and must not change the gesture.
    const commandBackquote = mac && e.metaKey && !e.altKey && !e.ctrlKey && e.code === 'Backquote';
    const commandDocs = mac && e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyD';
    const commandEscape = mac && e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && (e.code === 'Escape' || e.key === 'Escape');
    if (type === 'keydown' && commandBackquote) commandBackquoteHeld = true;
    const projectDigit = commandBackquoteHeld && mac && e.metaKey && !e.altKey && !e.ctrlKey && digit;
    const aliasHint = mac && modifier && (digitModifier || held);
    if (editable(e) && !commandShiftFold && !chatScroll && !scrollRelease && !optionTabNav && !macModeNav && !aliasHint && !commandBackquote && !commandDocs && !commandEscape && !projectDigit) {
      if (!digitModifier) clear();
      return;
    }
    const navigation = commandShiftFold || optionTabNav || macModeNav || mod && (digit || ['ArrowLeft', 'ArrowRight'].includes(e.key) ||
      (!mac && e.shiftKey && ['ArrowUp', 'ArrowDown'].includes(e.key)));
    if (!navigation && !chatScroll && !modifier && !scrollRelease && !commandBackquote && !commandDocs && !commandEscape && !projectDigit) return;
    if (navigation || chatScroll || commandBackquote || commandDocs || commandEscape || projectDigit) {
      // These reserved gestures belong to app navigation.
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    if (mod || digitModifier || held || navigation || chatScroll || commandBackquote || commandDocs || commandEscape || projectDigit) send('navigation', {
      type, key: e.key, code: e.code, repeat: e.repeat,
      metaKey: e.metaKey, altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey,
    });
    held = !!(mod || digitModifier || chatScroll);
    if ((type === 'keyup' && e.code === 'Backquote') || e.key === 'Meta') commandBackquoteHeld = false;
  }, true);
  window.addEventListener('blur', clear);
  window.addEventListener('pagehide', clear);
  window.addEventListener('compositionstart', clear, true);
  window.addEventListener('focusin', e => { if (editable(e)) clear(); }, true);
}
async function installFrameNavigation(send, mac) {
  const checked = async (method, params) => {
    const result = await send(method, params);
    if (!result || result.__timeout || result.__error) throw Error(`frame navigation ${method} unavailable`);
    return result;
  };
  await checked('Runtime.enable', {});
  await checked('Runtime.addBinding', { name: NAVIGATION_BINDING, executionContextName: NAVIGATION_WORLD });
  const script = await checked('Page.addScriptToEvaluateOnNewDocument', {
    source: frameNavigationScript(mac), worldName: NAVIGATION_WORLD, runImmediately: true,
  });
  // Out-of-process frames have their own CDP session. Only normal-tab iframe
  // targets are attached, without pausing them; private pages never call this.
  await checked('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
    filter: [{ type: 'iframe', exclude: false }, { exclude: true }] });
  return script;
}
module.exports = {
  isFocusComposerKeyInput,
  isCloseTabKeyInput,
  installFocusComposerKeyRelay,
  installComposerFocus,
  installPageNavigationRelay,
  installFrameNavigation,
  frameNavigationScript,
  NAVIGATION_WORLD,
  NAVIGATION_BINDING,
};
