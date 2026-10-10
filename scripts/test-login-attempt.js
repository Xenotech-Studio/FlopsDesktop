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
