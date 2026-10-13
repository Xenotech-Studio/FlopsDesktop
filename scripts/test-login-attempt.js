'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LoginAttempt } = require('../main/passwords/LoginAttempt');
const origin = 'https://login.example';
const credential = { origin, username: 'test', password: 'synthetic-only' };
const good = { loaded: true, password: false, error: false, challenge: false, signedIn: false };
function start() { const t = new LoginAttempt(); t.start(credential, origin + '/login', {}, 0); return t; }
test('navigation needs stable disappearance; prompt once including dismissal', () => {
  const t = start(); t.navigate(origin + '/home');
  assert.equal(t.observe(origin + '/home', good, 500), null);
  assert.deepEqual(t.observe(origin + '/home', good, 3000), credential);
  assert.equal(t.observe(origin + '/home', good, 4000), null);
  t.markPrompted(credential, 3000);
  assert.equal(t.start(credential, origin + '/login', {}, 5000), false);
});
test('SPA needs newly visible logout control', () => {
  const t = start(); assert.equal(t.observe(origin + '/login', good, 3000), null);
  t.observe(origin + '/login', { ...good, signedIn: true }, 4000);
  assert.deepEqual(t.observe(origin + '/login', { ...good, signedIn: true }, 6500), credential);
});
test('errors, persistent password, challenge and cross-origin fail closed', () => {
  for (const status of [{ ...good, error: true }, { ...good, password: true }]) {
    const t = start(); t.observe(origin + '/login', status, 9000); assert.equal(t.attempt, null);
  }
  const t = start(); t.observe(origin + '/home', { ...good, challenge: true }, 4000);
  assert.equal(t.observe(origin + '/home', { ...good, challenge: true }, 7000), null);
  t.navigate('https://elsewhere.example/home'); assert.equal(t.attempt, null);
});
test('multi-step username is same-origin and short lived', () => {
  const t = new LoginAttempt(); t.remember(origin, 'first-step', 0);
  t.start({ ...credential, username: '' }, origin + '/password', {}, 1000);
  assert.equal(t.attempt.credential.username, 'first-step');
  t.reset(); t.remember(origin, 'expired', 0); t.start({ ...credential, username: '' }, origin + '/login', {}, 120001);
  assert.equal(t.attempt.credential.username, '');
});
test('timeout and duplicate submit cannot extend plaintext retention', () => {
  const t = start(); assert.equal(t.start(credential, origin + '/login', {}, 100), false);
  t.observe(origin + '/home', good, 1000); t.navigate(origin + '/else');
  assert.equal(t.observe(origin + '/else', good, 3500), null);
  t.observe(origin + '/else', good, 30000); assert.equal(t.attempt, null);
});

test('successful but skipped prompt does not suppress a later login', () => {
  const t = start(); t.observe(origin + '/home', good, 500);
  assert.deepEqual(t.observe(origin + '/home', good, 3000), credential);
  assert.equal(t.start(credential, origin + '/login', {}, 5000), true);
});
test('deletion and restoring prompts clear only the matching scope', () => {
  const t = start(); t.markPrompted(credential, 1000); t.clear();
  t.forgetPrompt('https://other.example', credential.username);
  t.forgetPrompt(origin, 'another-user');
  assert.equal(t.start(credential, origin + '/login', {}, 2000), false);
  t.forgetPrompt(origin, credential.username);
  assert.equal(t.start(credential, origin + '/login', {}, 2001), true);
  t.markPrompted(credential, 3000); t.clear(); t.forgetPrompt(origin);
  assert.equal(t.start(credential, origin + '/login', {}, 4000), true);
});

test('CAPTCHA pauses password/ordinary TTL, then requires a fresh stable success', () => {
  const t = start();
  for (const now of [500, 9000, 35000, 60000]) {
    assert.equal(t.observe(origin + '/login', { ...good, password: true, challenge: true }, now), null);
    assert.ok(t.attempt);
    assert.equal(t.expire(now + 100), false);
  }
  assert.equal(t.start(credential, origin + '/login', {}, 61000), false, 'resubmit cannot reset hard TTL');
  t.navigate(origin + '/home');
  assert.equal(t.observe(origin + '/home', good, 62000), null);
  assert.deepEqual(t.observe(origin + '/home', good, 64500), credential);
});
test('challenge errors, cancellation, cross-origin and hard retention cap remain bounded', () => {
  const challenge = { ...good, password: true, challenge: true };
  const failed = start(); failed.observe(origin + '/login', challenge, 500);
  failed.observe(origin + '/login', { ...challenge, error: true }, 1000);
  assert.equal(failed.attempt, null);
  const cancelled = start(); cancelled.observe(origin + '/login', challenge, 1000);
  cancelled.observe(origin + '/login', { ...good, password: true }, 40000);
  assert.ok(cancelled.attempt);
  cancelled.observe(origin + '/login', { ...good, password: true }, 48000);
  assert.equal(cancelled.attempt, null);
  const capped = start(); capped.observe(origin + '/login', challenge, 500);
  assert.equal(capped.expire(120000), true, 'also expires without further DOM replies');
  const cross = start(); cross.observe(origin + '/login', challenge, 500);
  cross.navigate('https://elsewhere.example/home'); assert.equal(cross.attempt, null);
  const unresolved = start(); unresolved.observe(origin + '/login', challenge, 500);
  unresolved.observe(origin + '/login', good, 40000);
  assert.equal(unresolved.expire(70000), true);
});

test('same-site result observation never changes credential ownership', () => {
  const original = { ...credential, origin: 'https://passport.compshare.cn' };
  const t = new LoginAttempt(); t.start(original, original.origin + '/login', {}, 0);
  t.navigate(original.origin + '/redirect'); assert.ok(t.attempt);
  t.navigate('https://console.compshare.cn/home'); assert.ok(t.attempt);
  t.observe('https://console.compshare.cn/home', good, 1000);
  assert.deepEqual(t.observe('https://console.compshare.cn/home', good, 3500), original);
});
test('registrable domain includes private suffixes; insecure and unrelated hops clear immediately', () => {
  const { canObserveLoginResult: allowed } = require('../main/passwords/LoginAttempt');
  for (const [a,b] of [
    ['https://a.compshare.cn','https://b.compshare.cn'],
    ['https://a.example.co.uk','https://b.example.co.uk'],
  ]) assert.equal(allowed(a,b),true);
  for (const [a,b] of [
    ['https://a.compshare.cn','https://compshare.cn.evil.com'],
    ['https://a.compshare.cn','http://b.compshare.cn'],
    ['https://a.compshare.cn','https://b.compshare.cn:8443'],
    ['https://a.compshare.cn','https://user@b.compshare.cn'],
    ['https://a.github.io','https://b.github.io'],
    ['https://a.co.uk','https://b.co.uk'],
    ['https://a.unknown-suffix','https://b.unknown-suffix'],
    ['https://127.0.0.1','https://127.0.0.2'],
    ['https://a.compshare.cn','https://a.cоmpshare.cn'],
  ]) assert.equal(allowed(a,b),false,`${a} -> ${b}`);
  const t = start();t.navigate('https://unrelated.example/redirect');t.navigate(origin+'/home');
  assert.equal(t.attempt,null,'returning cannot revive a discarded candidate');
});
test('path guard matches full segments, and readiness/errors still gate success', () => {
  const t = start(); const url = origin + '/console/login-redirect';
  t.observe(url,{...good,loaded:false},1000);assert.equal(t.attempt.stable,null);
  t.observe(url,good,3000);assert.deepEqual(t.observe(url,good,5500),credential);
  for (const path of ['/user/verify','/error','/login','/auth/callback']) {
    const x=start();x.observe(origin+path,good,1000);
    assert.equal(x.observe(origin+path,good,4000),null);
    assert.ok(x.attempt);
  }
});
