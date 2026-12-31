'use strict';
// Sandbox page module, registered on the browser partition. No main-world capability.
const { ipcRenderer } = require('electron');
const initializationCleanup = [];
function initializePasswordPreload() {
  // This sandbox uses the document's Web Crypto, not Node crypto. randomUUID is
  // secure-context-only; getRandomValues also works on HTTP and initial blank pages.
  if (!process.isMainFrame || typeof globalThis.crypto?.getRandomValues !== 'function' ||
      typeof globalThis.MutationObserver !== 'function' || typeof globalThis.HTMLInputElement !== 'function') return;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (typeof setter !== 'function') return;
  const randomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  const randomToken = () => {
    const bytes = randomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    // Preserve the existing 36-character handshake contract with PasswordService.
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const onWindow = (name, listener, options, target = window) => {
    target.addEventListener(name, listener, options);
    initializationCleanup.push(() => target.removeEventListener(name, listener, options));
  };
  const CHANNEL = 'flops-password-probe:v1';
  const token = randomToken();
  let candidates = new Map();
  let sequence = 0;
  // Track whether any password input currently exists in the DOM (visible or hidden).
  // Kept updated by scan() and DOMContentLoaded so non-login pages skip attribute churn in O(1),
  // while pre-mounted hidden password containers revealed via ancestor style/class/hidden/inert
  // are still caught immediately even when candidates is currently empty or tab is unfocused.
  let hasPasswordInDom = Boolean(document.querySelector?.('input[type="password"]'));
  const usable = el => el?.isConnected && !el.disabled && !el.readOnly &&
    !el.closest('[inert]') && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility === 'visible' && Number(getComputedStyle(el).opacity) > 0 &&
    el.getBoundingClientRect().width > 1 && el.getBoundingClientRect().height > 1;
  const allowedForm = el => !el.form || new URL(el.form.action, location.href).origin === location.origin;
  function scan() {
    const previous = candidates;
    candidates = new Map();
    const allPasswords = [...document.querySelectorAll('input[type="password"]')];
    hasPasswordInDom = allPasswords.length > 0;
    const passwords = allPasswords.filter(usable);
    for (const password of passwords) {
      if (password.autocomplete === 'new-password' || !allowedForm(password)) continue;
      if (passwords.filter(p => p.form === password.form).length !== 1) continue;
      const root = password.form || document;
      const usernames = [...root.querySelectorAll('input')].filter(el =>
        ['text', 'email'].includes(el.type) && usable(el) &&
        (el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING));
      const username = usernames.find(el => el.autocomplete === 'username') || usernames.at(-1);
      const id = [...previous].find(([, f]) => f.password === password && f.username === username)?.[0] || String(++sequence);
      candidates.set(id, { username, password });
    }
    return { forms: [...candidates].map(([id, f]) => ({ id, hasUsername: !!f.username })) };
  }
  function signals() {
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
    const controls = [...document.querySelectorAll('a,button,[role="button"],input[type="submit"]')].filter(visible);
    // Inspect only top-frame metadata, never CAPTCHA frame contents or answers.
    const challengeRoots = [...document.querySelectorAll('[id*="captcha" i],[class*="captcha" i],[id*="geetest" i],[class*="geetest" i],[class*="yidun" i],iframe[src*="captcha" i],iframe[title*="challenge" i],iframe[title*="验证码"],iframe[title*="人机"]')].filter(visible);
    for (const dialog of document.querySelectorAll('[role="dialog"],dialog')) {
      if (visible(dialog) && /人机(?:验证|校验)|安全验证|拖动滑块|点击.*完成验证|verify (?:you are|that you)|security verification/i.test(dialog.textContent || '')) challengeRoots.push(dialog);
    }
    const error = [...document.querySelectorAll('[role="alert"],[aria-invalid="true"],.error,.error-message,[data-error]')].some(el => {
      if (!visible(el)) return false;
      const text = el.textContent.trim();
      const explicit = /(?:密码|账号|账户|用户名).{0,12}(?:错误|不正确|不存在)|(?:incorrect|invalid|wrong).{0,16}(?:password|credentials|username)|(?:password|credentials).{0,16}(?:incorrect|invalid|wrong)/i.test(text);
      if (explicit || (el.matches('input') && el.getAttribute('aria-invalid') === 'true')) return true;
      if (challengeRoots.some(root => root.contains(el))) return false;
      return el.getAttribute('aria-invalid') === 'true' || text.length > 0;
    });
    return {
      loaded: document.readyState === 'complete',
      password: [...document.querySelectorAll('input[type="password"]')].some(visible),
      signedIn: controls.some(el => /^(sign out|log out|logout|退出登录|退出登陆|登出)$/i.test((el.textContent || el.value || el.getAttribute('aria-label') || '').trim())),
      error,
      challenge: challengeRoots.length > 0 || [...document.querySelectorAll('input[autocomplete="one-time-code"],iframe[src*="captcha"],input[name*="otp"],input[name*="verification"]')].some(visible),
    };
  }
  function capture() {
    const forms = scan().forms;
    if (forms.length !== 1) throw new Error('ambiguous_form');
    const f = candidates.get(forms[0].id);
    if (!f.password.value || f.password.value.length > 16384 || (f.username?.value.length || 0) > 4096) throw new Error('empty_or_large');
    return { username: f.username?.value || '', password: f.password.value };
  }
  function submitting(event) {
    if (!event.isTrusted || (event.type === 'keydown' && focus?.index >= 0)) return;
    const el = event.target;
    if (event.type === 'click') {
      const button = el.closest?.('button,input[type="submit"],[role="button"]');
      if (!button || !(button.type === 'submit' || /^(login|signin|continue|next|登录|登陆|下一步|继续)$/i.test((button.innerText || button.value || button.textContent || '').replace(/\s+/g, '')))) return;
    }
    if (event.type === 'keydown' && (event.key !== 'Enter' || el.tagName !== 'INPUT')) return;
    try {
      const c = capture();
      const form = [...candidates.values()][0].password.form;
      if (form && (event.type === 'submit' ? el !== form : el.form !== form && !form.contains(el))) return;
      ipcRenderer.send(CHANNEL, { kind: 'candidate', token, ...c, baseline: signals() });
    } catch {
      // Username-only first step. Never emit a password candidate from this branch.
      if ([...document.querySelectorAll('input[type="password"]')].some(usable)) return;
      const inputs = [...document.querySelectorAll('input[autocomplete="username"],input[type="email"]')].filter(usable);
      if (inputs.length === 1 && inputs[0].value.length <= 4096 && allowedForm(inputs[0]))
        ipcRenderer.send(CHANNEL, { kind: 'username', token, username: inputs[0].value });
    }
  }
  // Window capture runs before framework submit/click handlers clear or replace the form.
  for (const name of ['submit', 'click', 'keydown']) onWindow(name, submitting, true);
  function set(el, value) {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  let focus = null;
  let suppressedField = null;
  function hideSuggestions(notify = true) {
    const previous = focus; focus = null;
    if (!previous) return;
    suppressedField = previous.field;
    previous.observer?.disconnect(); clearTimeout(previous.timer);
    previous.host?.remove();
    if (notify) ipcRenderer.send(CHANNEL, { kind: 'hide-suggestions', token });
  }
  function positionSuggestions() {
    const f = focus;
    if (!f?.host) return;
    if (!f.host.isConnected || !usable(f.field) || document.activeElement !== f.field) { hideSuggestions(); return; }
    const r = f.field.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) { hideSuggestions(); return; }
    const width = Math.min(320, innerWidth - 16);
    const height = f.host.getBoundingClientRect().height;
    const top = r.bottom + height + 6 <= innerHeight ? r.bottom + 6 : Math.max(8, r.top - height - 6);
    for (const [key, value] of Object.entries({ left: `${Math.max(8, Math.min(r.left, innerWidth - width - 8))}px`, top: `${top}px`, width: `${width}px` })) {
      if (f.host.style.getPropertyValue(key) !== value) f.host.style.setProperty(key, value, 'important');
    }
  }
  function offerSuggestions(field, match) {
    focus = { id: randomToken(), field, formId: match[0] };
    focus.timer = setTimeout(hideSuggestions, 30000);
    ipcRenderer.send(CHANNEL, { kind: 'focus', token, focusId: focus.id, formId: focus.formId });
  }
  const matchingField = field => [...candidates].find(([, f]) => f.username === field || f.password === field);
  onWindow('focusin', event => {
    hideSuggestions();
    if (!event.isTrusted || !(event.target instanceof HTMLInputElement)) return;
    scan();
    suppressedField = null;
    const match = matchingField(event.target);
    if (match) offerSuggestions(event.target, match);
  }, true);
  // SPA panes can reveal/insert a password while the username already has focus.
  // Scan metadata only; credentials are captured exclusively at submission/manual capture.
  // Stable IDs prevent unrelated DOM mutations from invalidating one-shot fill permits.
  let scanTimer;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const field = document.activeElement;
      const before = matchingField(field)?.[0];
      scan();
      const after = matchingField(field);
      if (focus && (!candidates.has(focus.formId) || !usable(focus.field))) hideSuggestions();
      if (!after) suppressedField = null;
      if (!focus && after && field !== suppressedField && before !== after[0] && document.hasFocus()) offerSuggestions(field, after);
      positionSuggestions();
    }, 80);
  }
  const isFormElementOrContainsInput = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName;
    if (tag === 'INPUT' || tag === 'FORM') return true;
    return typeof node.querySelector === 'function' && node.querySelector('input') !== null;
  };
  const containsPasswordInput = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === 'INPUT') return node.type === 'password';
    return typeof node.querySelector === 'function' && node.querySelector('input[type="password"]') !== null;
  };
  const isCandidateOrActiveAncestor = (node) => {
    if (!node || node.nodeType !== 1 || typeof node.contains !== 'function') return false;
    const active = document.activeElement;
    if (active && active.tagName === 'INPUT' && node.contains(active)) return true;
    for (const f of candidates.values()) {
      if ((f.password && node.contains(f.password)) || (f.username && node.contains(f.username))) return true;
    }
    return false;
  };
  const isFormRelevantMutation = (records) => {
    if (focus) return true;
    for (const rec of records) {
      if (rec.type === 'childList') {
        for (const n of rec.addedNodes) {
          if (isFormElementOrContainsInput(n)) {
            if (containsPasswordInput(n)) hasPasswordInDom = true;
            return true;
          }
        }
        for (const n of rec.removedNodes) {
          if (isFormElementOrContainsInput(n)) return true;
        }
      } else if (rec.type === 'attributes') {
        const target = rec.target;
        if (!target || target.nodeType !== 1) continue;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'FORM') {
          if (tag === 'INPUT' && target.type === 'password') hasPasswordInDom = true;
          return true;
        }
        // Catch pre-mounted hidden password containers revealed via ancestor style/class/hidden/inert
        // as well as multi-password form state changes (e.g. second password revealed in same form).
        if ((hasPasswordInDom || document.readyState === 'loading') && containsPasswordInput(target)) return true;
        if ((document.hasFocus() || candidates.size > 0) && isCandidateOrActiveAncestor(target)) return true;
      }
    }
    return false;
  };
  const formObserver = new MutationObserver((records) => {
    if (isFormRelevantMutation(records)) scheduleScan();
  });
  initializationCleanup.push(() => formObserver.disconnect());
  formObserver.observe(document, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert', 'disabled', 'readonly', 'type', 'autocomplete', 'form', 'action'] });
  for (const event of ['DOMContentLoaded', 'resize']) onWindow(event, scheduleScan, true);
  const onTransitionOrAnimationEnd = (event) => {
    const target = event?.target;
    if (
      focus ||
      isFormElementOrContainsInput(target) ||
      isCandidateOrActiveAncestor(target) ||
      (hasPasswordInDom && containsPasswordInput(target))
    ) {
      scheduleScan();
    }
  };
  for (const event of ['transitionend', 'animationend']) onWindow(event, onTransitionOrAnimationEnd, true);
  onWindow('focusout', () => hideSuggestions(), true);
  onWindow('blur', () => hideSuggestions());
  onWindow('pointerdown', event => {
    if (focus && event.target !== focus.field && event.target !== focus.host) hideSuggestions();
  }, true);
  onWindow('scroll', positionSuggestions, true);
  onWindow('resize', positionSuggestions);
  if (window.visualViewport) {
    onWindow('resize', positionSuggestions, undefined, window.visualViewport);
    onWindow('scroll', positionSuggestions, undefined, window.visualViewport);
  }
  onWindow('keydown', event => {
    if (!focus) return;
    if (event.key === 'Escape') { hideSuggestions(); return; }
    if (focus.buttons && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      focus.index = (focus.index + (event.key === 'ArrowDown' ? 1 : -1) + focus.buttons.length) % focus.buttons.length;
      focus.buttons.forEach((b, i) => b.setAttribute('aria-selected', String(i === focus.index)));
    } else if (event.key === 'Enter' && focus.index >= 0) {
      event.preventDefault(); event.stopImmediatePropagation(); focus.select(focus.index, event);
    }
  }, true);
  function showSuggestions(m) {
    const f = focus;
    if (!f || f.id !== m.focusId || !usable(f.field) || document.activeElement !== f.field || !m.entries?.length) return;
    const host = document.createElement(`x-${randomToken()}`);
    f.host = host;
    host.setAttribute('popover', 'manual');
    for (const [key, value] of Object.entries({ all: 'initial', position: 'fixed', margin: '0', padding: '0', border: '0', background: 'transparent', 'z-index': '2147483647', inset: 'auto' })) host.style.setProperty(key, value, 'important');
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`:host{color-scheme:light dark}section{font:13px system-ui,sans-serif;color:#242424;background:#fff;border:1px solid #d9dce3;border-radius:12px;box-shadow:0 8px 28px #0003;overflow:hidden;max-height:260px;overflow-y:auto}header{padding:11px 14px 7px;font-size:11px;color:#707680}button{display:block;width:100%;box-sizing:border-box;text-align:left;padding:10px 14px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;overflow-wrap:anywhere}button:hover,button[aria-selected=true]{background:#edf2ff}button:last-child{border-top:1px solid #e6e8ee;color:#526078}@media(prefers-color-scheme:dark){section{background:#26282e;color:#eee;border-color:#484c56}header{color:#b6bbc7}button:last-child{border-color:#484c56;color:#c0caff}button:hover,button[aria-selected=true]{background:#363e53}}`);
    root.adoptedStyleSheets = [sheet];
    const section = document.createElement('section'); section.setAttribute('role', 'listbox'); section.setAttribute('aria-label', '已保存的账号');
    const header = document.createElement('header'); header.textContent = `Flops 密码 · ${location.host}`; section.append(header);
    f.index = -1; f.buttons = [];
    f.select = (index, event) => {
      if (!event.isTrusted || focus !== f || document.activeElement !== f.field || !usable(f.field) || !host.isConnected) return;
      if (event.type === 'click' && document.elementFromPoint(event.clientX, event.clientY) !== host) return;
      const entry = m.entries[index];
      ipcRenderer.send(CHANNEL, { kind: entry ? 'choose' : 'manage', token, focusId: f.id, entryId: entry?.entryId });
      f.observer?.disconnect(); host.remove(); f.host = null; // Keep focus identity until one-shot fill arrives.
      if (!entry) hideSuggestions(false);
    };
    for (const [i, entry] of [...m.entries, null].entries()) {
      const button = document.createElement('button'); button.type = 'button'; button.tabIndex = -1;
      button.textContent = entry ? entry.username || '（无用户名）' : '管理密码…';
      button.setAttribute('role', 'option');
      button.addEventListener('pointerdown', event => event.preventDefault());
      button.addEventListener('click', event => f.select(i, event));
      f.buttons.push(button); section.append(button);
    }
    root.append(section); document.documentElement.append(host); host.showPopover(); positionSuggestions();
    f.observer = new MutationObserver(positionSuggestions);
    f.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'disabled', 'type'] });
  }
  const onMessage = (_event, m) => {
    if (m?.operation === 'unwatch') { hideSuggestions(); return; }
    if (m?.operation === 'hello') { hideSuggestions(); ready(); return; }
    if (!m || m.token !== token || m.origin !== location.origin) return;
    if (m.operation === 'suggestions') { try { showSuggestions(m); } catch { hideSuggestions(); } return; }
    let result;
    let ok = false;
    try {
      if (m.operation === 'inspect') result = scan();
      else if (m.operation === 'status') result = signals();
      else if (m.operation === 'capture') result = capture();
      else if (m.operation === 'fill') {
        if (m.focusId && (!focus || focus.id !== m.focusId || document.activeElement !== focus.field)) throw new Error('stale_focus');
        const f = candidates.get(m.formId);
        candidates.delete(m.formId);
        if (!f || !usable(f.password) || !allowedForm(f.password) ||
            f.password.type !== 'password' || f.password.autocomplete === 'new-password' ||
            (f.username && !usable(f.username))) throw new Error('stale_form');
        if (typeof m.username !== 'string' || typeof m.password !== 'string') throw new Error('invalid');
        if (f.username) set(f.username, m.username);
        // Username input handlers may synchronously navigate, replace or hide the password.
        if (m.origin !== location.origin || !usable(f.password) || !allowedForm(f.password) ||
            f.password.type !== 'password') throw new Error('stale_form');
        if (m.focusId && (!focus || focus.id !== m.focusId || document.activeElement !== focus.field)) throw new Error('stale_focus');
        set(f.password, m.password);
        hideSuggestions();
        result = { filled: true };
      } else return;
      ok = true;
    } catch { result = null; }
    ipcRenderer.send(CHANNEL, { id: m.id, token, ok, result });
  };
  ipcRenderer.on(CHANNEL, onMessage);
  initializationCleanup.push(() => ipcRenderer.removeListener(CHANNEL, onMessage));
  const ready = () => ipcRenderer.send(CHANNEL, { kind: 'ready', token });
  onWindow('DOMContentLoaded', ready, { once: true });
  // A same-document navigation invalidates host authorizations; refresh private handshake.
  onWindow('hashchange', ready);
  onWindow('popstate', ready);
}

try {
  initializePasswordPreload();
} catch {
  // Unsupported documents must not emit preload-error or leave a partial bridge.
  // Never fall back to Math.random or log credentials/document contents.
  for (const cleanup of initializationCleanup.reverse()) {
    try { cleanup(); } catch { /* Best effort for a document being destroyed. */ }
  }
} finally {
  initializationCleanup.length = 0;
}
