'use strict';
// Sandbox page module, registered on the browser partition. No main-world capability.
const { ipcRenderer } = require('electron');
if (process.isMainFrame) {
  const CHANNEL = 'flops-password-probe:v1';
  const token = crypto.randomUUID();
  let candidates = new Map();
  let sequence = 0;
  const usable = el => el?.isConnected && !el.disabled && !el.readOnly &&
    !el.closest('[inert]') && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility === 'visible' && Number(getComputedStyle(el).opacity) > 0 &&
    el.getBoundingClientRect().width > 1 && el.getBoundingClientRect().height > 1;
  const allowedForm = el => !el.form || new URL(el.form.action, location.href).origin === location.origin;
  function scan() {
    candidates = new Map();
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter(usable);
    for (const password of passwords) {
      if (password.autocomplete === 'new-password' || !allowedForm(password)) continue;
      if (passwords.filter(p => p.form === password.form).length !== 1) continue;
      const root = password.form || document;
      const usernames = [...root.querySelectorAll('input')].filter(el =>
        ['text', 'email'].includes(el.type) && usable(el) &&
        (el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING));
      const username = usernames.find(el => el.autocomplete === 'username') || usernames.at(-1);
      const id = String(++sequence);
      candidates.set(id, { username, password });
    }
    return { forms: [...candidates].map(([id, f]) => ({ id, hasUsername: !!f.username })) };
  }
  function signals() {
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
    const controls = [...document.querySelectorAll('a,button,[role="button"],input[type="submit"]')].filter(visible);
    return {
      loaded: document.readyState === 'complete',
      password: [...document.querySelectorAll('input[type="password"]')].some(visible),
      signedIn: controls.some(el => /^(sign out|log out|logout|退出登录|退出登陆|登出)$/i.test((el.textContent || el.value || el.getAttribute('aria-label') || '').trim())),
      error: [...document.querySelectorAll('[role="alert"],[aria-invalid="true"],.error,.error-message,[data-error]')].some(el => visible(el) && (el.getAttribute('aria-invalid') === 'true' || el.textContent.trim().length > 0)),
      challenge: [...document.querySelectorAll('input[autocomplete="one-time-code"],iframe[src*="captcha"],input[name*="otp"],input[name*="verification"]')].some(visible),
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
    if (!event.isTrusted) return;
    const el = event.target;
    if (event.type === 'click') {
      const button = el.closest?.('button,input[type="submit"],[role="button"]');
      if (!button || !(button.type === 'submit' || /^(log in|login|sign in|continue|next|登录|登陆|下一步|继续)$/i.test((button.textContent || button.value || '').trim()))) return;
    }
    if (event.type === 'keydown' && (event.key !== 'Enter' || el.tagName !== 'INPUT')) return;
    try {
      const c = capture();
      const form = [...candidates.values()][0].password.form;
      if (form && (event.type === 'submit' ? el !== form : el.form !== form && !form.contains(el))) return;
      ipcRenderer.send(CHANNEL, { kind: 'candidate', token, ...c, baseline: signals() });
    } catch {
      // Username-only first step. Never emit a password candidate from this branch.
      if (document.querySelector('input[type="password"]')) return;
      const inputs = [...document.querySelectorAll('input[autocomplete="username"],input[type="email"]')].filter(usable);
      if (inputs.length === 1 && inputs[0].value.length <= 4096 && allowedForm(inputs[0]))
        ipcRenderer.send(CHANNEL, { kind: 'username', token, username: inputs[0].value });
    }
  }
  // Window capture runs before framework submit/click handlers clear or replace the form.
  for (const name of ['submit', 'click', 'keydown']) window.addEventListener(name, submitting, true);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  function set(el, value) {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  ipcRenderer.on(CHANNEL, (_event, m) => {
    if (m?.operation === 'unwatch') return;
    if (m?.operation === 'hello') { ready(); return; }
    if (!m || m.token !== token || m.origin !== location.origin) return;
    let result;
    let ok = false;
    try {
      if (m.operation === 'inspect') result = scan();
      else if (m.operation === 'status') result = signals();
      else if (m.operation === 'capture') result = capture();
      else if (m.operation === 'fill') {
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
        set(f.password, m.password);
        result = { filled: true };
      } else return;
      ok = true;
    } catch { result = null; }
    ipcRenderer.send(CHANNEL, { id: m.id, token, ok, result });
  });
  const ready = () => ipcRenderer.send(CHANNEL, { kind: 'ready', token });
  window.addEventListener('DOMContentLoaded', ready, { once: true });
  // A same-document navigation invalidates host authorizations; refresh private handshake.
  window.addEventListener('hashchange', ready);
  window.addEventListener('popstate', ready);
}
