'use strict';
const { randomBytes, createHmac } = require('node:crypto');
const { parse } = require('psl');

// Observation only. This does NOT authorize filling or change credential.origin.
function canObserveLoginResult(source, destination) {
  try {
    const a = new URL(source), b = new URL(destination);
    if (a.username || a.password || b.username || b.password) return false;
    if (a.origin === b.origin) return true;
    if (a.protocol !== 'https:' || b.protocol !== 'https:' || a.port !== b.port) return false;
    const left = parse(a.hostname), right = parse(b.hostname);
    return !!(left.listed && right.listed && left.domain && left.domain === right.domain);
  } catch { return false; }
}
// Per-page, memory-only heuristic. No server cookies or credential logging.
class LoginAttempt {
  constructor() { this.key = randomBytes(32); this.clear(); this.suppressed = null; this.username = null; }
  remember(origin, username, now = Date.now()) {
    if (username && username.length <= 4096) this.username = { origin, username, expires: now + 120000 };
  }
  start(credential, url, baseline, now = Date.now()) {
    if (!credential.username && this.username?.origin === credential.origin && this.username.expires > now)
      credential = { ...credential, username: this.username.username };
    const fingerprint = this.fingerprint(credential);
    if (this.suppressed?.fingerprint === fingerprint && this.suppressed.expires > now) return false;
    if (this.attempt?.fingerprint === fingerprint && !this.expire(now)) return false;
    this.clear(); this.username = null;
    this.attempt = { credential, url, baseline, fingerprint, started: now, deadline: now + 30000, passwordSince: now, challenging: false, stable: null };
    return true;
  }
  navigate(url) {
    try {
      const origin = new URL(url).origin;
      if (this.username?.origin !== origin) this.username = null;
      if (this.attempt && !canObserveLoginResult(this.attempt.credential.origin, url)) this.clear();
      else if (this.attempt) this.attempt.stable = null;
    } catch { this.clear(); this.username = null; }
  }
  expire(now = Date.now()) {
    const a = this.attempt;
    if (a && (now - a.started >= 120000 || (!a.challenging && now >= a.deadline))) this.clear();
    return !this.attempt;
  }
  observe(url, s, now = Date.now()) {
    const a = this.attempt;
    if (!a) return null;
    const age = now - a.started;
    if (this.expire(now) || !canObserveLoginResult(a.credential.origin, url) || (s.error && age >= 800)) { this.clear(); return null; }
    // A visible challenge is an in-progress login, not a failed password.
    // Explicit errors still win above; repeated challenges never extend the hard TTL.
    if (s.challenge) { a.challenging = true; a.stable = null; return null; }
    if (a.challenging) {
      a.challenging = false; a.deadline = now + 30000; a.passwordSince = now;
    }
    const navigated = url !== a.url;
    if (s.password && now - a.passwordSince >= (navigated ? 2500 : 8000)) { this.clear(); return null; }
    // Account/avatar text is too ambiguous. Only a newly visible sign-out control is strong evidence.
    const challenge = /(?:^|\/)(?:login|log-in|signin|sign-in|auth|verify|verification|challenge|two-factor|2fa|mfa|otp|error|reset|register|signup)(?:\/|$)/i.test(new URL(url).pathname);
    const success = !s.password && !s.error && !s.challenge && s.loaded &&
      ((navigated && !challenge) || (s.signedIn && !a.baseline.signedIn));
    if (!success) { a.stable = null; return null; }
    if (a.stable === null) a.stable = now;
    if (now - a.stable < 2500) return null;
    const credential = a.credential;
    this.clear(); return credential;
  }
  fingerprint(credential) {
    return createHmac('sha256', this.key).update(JSON.stringify(credential)).digest('hex');
  }
  accountScope(origin, username) {
    return createHmac('sha256', this.key).update(JSON.stringify([origin, username])).digest('hex');
  }
  // Success detection alone is not a prompt: stored/unchanged and never-save are skips.
  markPrompted(credential, now = Date.now()) {
    this.suppressed = { fingerprint: this.fingerprint(credential), origin: credential.origin,
      scope: this.accountScope(credential.origin, credential.username), expires: now + 120000 };
  }
  forgetPrompt(origin, username = null) {
    if (this.suppressed?.origin === origin && (username === null || this.suppressed.scope === this.accountScope(origin, username)))
      this.suppressed = null;
  }
  clear() { this.attempt = null; }
  reset() { this.clear(); this.username = null; this.suppressed = null; }
}
module.exports = { LoginAttempt, canObserveLoginResult };
