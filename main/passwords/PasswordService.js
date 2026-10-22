'use strict';
// Host-owned page authorization and local vault operations. No public webpage API.
const { randomUUID } = require('node:crypto');
const { LoginAttempt } = require('./LoginAttempt');
const CHANNEL = 'flops-password-probe:v1';

function originOf(url, allowLoopback = false) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(allowLoopback && u.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) throw new Error('insecure_origin');
  if (u.username || u.password) throw new Error('url_credentials');
  return u.origin;
}

class PasswordService {
  constructor(ipcMain, { allowLoopback = false, vault = null, onCandidate = null, onManage = null } = {}) {
    this.pages = new Map();
    this.vault = vault; this.onCandidate = onCandidate; this.onManage = onManage;
    this.allowLoopback = allowLoopback;
    this.ipcMain = ipcMain;
    this.listener = (event, message) => this.receive(event, message);
    ipcMain.on(CHANNEL, this.listener);
  }
  bind(wc) {
    if (this.pages.has(wc.id)) throw new Error('already_bound');
    const p = { wc, epoch: 0, token: null, pending: new Map(), permits: new Set(),
      private: false, ready: false, external: new Set(), login: new LoginAttempt() };
    const invalidate = () => {
      p.epoch++; p.token = null; p.permits.clear(); p.suggestion = null;
      for (const q of p.pending.values()) q.reject(new Error('document_changed'));
      p.pending.clear();
    };
    const navigation = (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame) { invalidate(); p.login.navigate(_url); }
    };
    const inPage = (_event, _url, isMainFrame) => {
      if (isMainFrame) wc.mainFrame.send(CHANNEL, { operation: 'hello' });
    };
    const destroyed = () => { invalidate(); clearInterval(p.loginTimer); p.login.reset(); this.pages.delete(wc.id); };
    wc.on('did-start-navigation', navigation);
    wc.once('destroyed', destroyed);
    wc.on('did-navigate-in-page', inPage);
    p.cleanup = () => {
      clearInterval(p.loginTimer); p.login.reset();
      invalidate(); wc.removeListener('did-start-navigation', navigation);
      wc.removeListener('destroyed', destroyed);
      wc.removeListener('did-navigate-in-page', inPage);
    };
    this.pages.set(wc.id, p);
    p.loginTimer = setInterval(async () => {
      if (p.login.username?.expires <= Date.now()) p.login.username = null;
      if (p.login.suppressed?.expires <= Date.now()) p.login.suppressed = null;
      if (!p.login.attempt) return;
      if (p.login.expire()) return;
      if (!p.token || p.polling) return;
      p.polling = true;
      const attempt = p.login.attempt;
      try {
        const status = await this.request(wc, 'status');
        if (attempt !== p.login.attempt) return;
        const credential = p.login.observe(wc.getURL(), status);
        if (credential && this.onCandidate?.(wc, credential) === true) p.login.markPrompted(credential);
      } catch { /* Navigation invalidates the sample; TTL still bounds captured plaintext. */ }
      finally { p.polling = false; }
    }, 300);
    p.loginTimer.unref();
  }
  page(wc) {
    const p = this.pages.get(wc.id);
    if (!p || wc.isDestroyed()) throw new Error('unbound_page');
    return p;
  }
  receive(event, m) {
    const p = this.pages.get(event.sender.id);
    if (!p || p.wc.isDestroyed() || !m || event.senderFrame !== p.wc.mainFrame) return;
    let origin;
    try { origin = originOf(event.senderFrame.url, this.allowLoopback); } catch { return; }
    if (m.kind === 'ready' && typeof m.token === 'string' && m.token.length === 36) {
      p.token = m.token;
      return;
    }
    if (['focus', 'hide-suggestions', 'choose', 'manage'].includes(m.kind)) {
      if (this.capturePaused || m.token !== p.token) return;
      if (m.kind === 'hide-suggestions') { p.suggestion = null; return; }
      if (m.kind === 'focus') {
        p.suggestion = null;
        if (!this.vault || typeof m.focusId !== 'string' || m.focusId.length > 64 || typeof m.formId !== 'string') return;
        try {
          // Before explicit consent, offer the manager entry without touching
          // safeStorage just because a website focuses a field.
          const entries = this.vault.authorizationConfirmed === false ? [] : this.vault.list(origin);
          const s = { origin, token: p.token, epoch: p.epoch, forms: [{ id: m.formId }],
            focusId: m.focusId, expires: Date.now() + 30000, ids: new Set(entries.map(e => e.entryId)) };
          p.suggestion = s;
          p.wc.mainFrame.send(CHANNEL, { operation: 'suggestions', token: p.token, origin,
            focusId: m.focusId, entries: entries.map(({ entryId, username }) => ({ entryId, username })) });
        } catch { /* Unavailable storage: toolbar provides the explicit error UI. */ }
        finally { this.vault.lock?.(); }
        return;
      }
      const s = p.suggestion;
      p.suggestion = null; // One-use focus authorization, including manage/dismiss.
      if (!s || s.focusId !== m.focusId || s.origin !== origin || s.epoch !== p.epoch || s.expires < Date.now()) return;
      if (m.kind === 'manage') { this.onManage?.(p.wc); return; }
      if (!s.ids.has(m.entryId)) return;
      try {
        const credential = this.vault.get(m.entryId);
        const permit = this.authorize(p.wc, s, s.forms[0].id);
        this.fill(p.wc, permit, credential, s.focusId).catch(() => {});
      } catch (error) {
        if (['secure_storage_authorization_required', 'secure_storage_unavailable', 'vault_unavailable_or_corrupt'].includes(error.message)) this.onManage?.(p.wc, m.entryId);
        // Stale selection never fills a different field or origin.
      }
      finally { this.vault.lock?.(); }
      return;
    }
    if (this.capturePaused && ['username', 'candidate'].includes(m.kind)) return;
    if (m.kind === 'username' && m.token === p.token && typeof m.username === 'string') {
      p.login.remember(origin, m.username); return;
    }
    if (m.kind === 'candidate' && m.token === p.token && typeof m.username === 'string' &&
        typeof m.password === 'string' && m.username.length <= 4096 && m.password.length > 0 && m.password.length <= 16384) {
      p.login.start({ origin, username: m.username, password: m.password }, p.wc.getURL(), { signedIn: m.baseline?.signedIn === true });
      return;
    }
    const q = p.pending.get(m.id);
    if (!q || m.token !== q.token || origin !== q.origin || p.epoch !== q.epoch) return;
    p.pending.delete(m.id);
    if (m.ok !== true) q.reject(new Error('preload_rejected'));
    else q.resolve(m.result);
  }
  async request(wc, operation, payload = {}) {
    const p = this.page(wc);
    if (!p.token) throw new Error('document_not_ready');
    const origin = originOf(wc.getURL(), this.allowLoopback);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        p.pending.delete(id); reject(new Error('preload_timeout'));
      }, 3000);
      const settle = (fn) => (value) => { clearTimeout(timer); fn(value); };
      p.pending.set(id, { token: p.token, epoch: p.epoch, origin,
        resolve: settle(resolve), reject: settle(reject) });
      try { wc.mainFrame.send(CHANNEL, { id, operation, token: p.token, origin, ...payload }); }
      catch { p.pending.get(id)?.reject(new Error('frame_unavailable')); p.pending.delete(id); }
    });
  }
  async inspect(wc) {
    const p = this.page(wc);
    const epoch = p.epoch;
    const origin = originOf(wc.getURL(), this.allowLoopback);
    const result = await this.request(wc, 'inspect');
    if (p.epoch !== epoch) throw new Error('document_changed');
    return { origin, epoch, token: p.token, forms: result.forms };
  }
  // Called by local chrome UI or an isolated-preload one-use field selection.
  authorize(wc, selection, formId) {
    const p = this.page(wc);
    if ((p.private && !p.ready) || selection.epoch !== p.epoch || selection.token !== p.token ||
        selection.origin !== originOf(wc.getURL(), this.allowLoopback) ||
        !selection.forms.some(f => f.id === formId)) throw new Error('authorization_rejected');
    const permit = { wcId: wc.id, epoch: p.epoch, token: p.token, origin: selection.origin, formId };
    p.permits.add(permit);
    return permit;
  }
  async fill(wc, permit, credential, focusId = null) {
    const p = this.page(wc);
    if (!p.permits.delete(permit) || (p.private && !p.ready) || permit.epoch !== p.epoch ||
        permit.token !== p.token || permit.origin !== originOf(wc.getURL(), this.allowLoopback) ||
        credential.origin !== permit.origin) throw new Error('fill_rejected');
    if (typeof credential.username !== 'string' || typeof credential.password !== 'string' ||
        credential.username.length > 4096 || credential.password.length > 16384) throw new Error('invalid_credential');
    return this.request(wc, 'fill', { formId: permit.formId, focusId,
      username: credential.username, password: credential.password });
  }
  listAccounts(wc) { return this.vault.list(originOf(wc.getURL(), this.allowLoopback)); }
  async fillAccount(wc, entryId, assertActive = () => {}) {
    const selection = await this.inspect(wc);
    if (selection.forms.length !== 1) throw new Error('ambiguous_or_missing_form');
    assertActive();
    const credential = this.vault.get(entryId);
    return this.fill(wc, this.authorize(wc, selection, selection.forms[0].id), credential);
  }
  async enterPrivate(wc, stopExternalAccess) {
    const p = this.page(wc);
    if (p.private || typeof stopExternalAccess !== 'function') throw new Error('private_transition_rejected');
    p.private = true; p.ready = false; p.epoch++; p.permits.clear();
    // Failure deliberately leaves access blocked. Caller must destroy/rebuild the page.
    await stopExternalAccess();
    await Promise.allSettled([...p.external]);
    if (this.pages.get(wc.id) !== p || wc.isDestroyed()) throw new Error('page_destroyed');
    p.ready = true;
  }
  // All external paths must use this AND stop streaming callbacks on enterPrivate.
  // This is not wired into browserView yet; do not claim a production privacy boundary.
  async runExternal(wc, operation) {
    const p = this.page(wc);
    if (p.private) throw new Error('private_login');
    const epoch = p.epoch;
    const task = Promise.resolve().then(() => {
      if (p.private || p.epoch !== epoch) throw new Error('private_login');
      return operation();
    });
    p.external.add(task);
    try {
      const result = await task;
      if (p.private || p.epoch !== epoch || wc.isDestroyed()) throw new Error('private_login');
      return result;
    } finally { p.external.delete(task); }
  }
  // No "unlock this same document" method: destroy/rebuild before resuming automation.
  dispose() {
    this.ipcMain.removeListener(CHANNEL, this.listener);
    for (const p of this.pages.values()) p.cleanup();
    this.pages.clear();
  }
}
module.exports = { PasswordService, originOf, CHANNEL };
