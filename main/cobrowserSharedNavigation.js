'use strict';

// Shared-tab v2 explicit-navigation gate.  Browser-free CommonJS so both
// Electron main (browserView.js) and renderer/tests share the same policy.
const SHARED_GESTURE_TTL_MS = 2500;

const SENSITIVE_PARAM_KEYS = new Set([
  'access_token',
  'id_token',
  'refresh_token',
  'oauth_token',
  'oauth_verifier',
  'oauth_token_secret',
  'auth_token',
  'auth_code',
  'authorization_code',
  'session_token',
  'session_id',
  'sid_token',
  'jwt',
  'token',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'password',
  'passwd',
  'pwd',
  'credential',
  'credentials',
  'samlresponse',
  'samlart',
  'code_verifier',
  'code_challenge',
]);

const SENSITIVE_CALLBACK_PATH_RE =
  /(?:^|\/)(?:(?:oauth2?|oidc|sso|saml|auth|login|signin)(?:\/[^/]*)*\/(?:callback|acs|complete|authorize|token|verify)|callback\/(?:oauth2?|oidc|sso|saml|auth|login|signin))(?:\/|$)/i;

const AUTH_PATH_HINT_RE = /(?:^|\/)(?:oauth2?|oidc|sso|saml|auth|login|signin|callback)(?:\/|$)/i;

function hasSensitiveParams(params, authPath) {
  let hasCode = false;
  let hasOAuthCompanion = false;
  for (const [rawKey] of params) {
    const key = String(rawKey || '').trim().toLowerCase();
    if (!key) continue;
    if (SENSITIVE_PARAM_KEYS.has(key)) return true;
    if (key === 'code') hasCode = true;
    if (key === 'state' || key === 'session_state' || key === 'iss' || key === 'scope') hasOAuthCompanion = true;
  }
  return hasCode && (hasOAuthCompanion || authPath);
}

function isSensitiveCallbackUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return true;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return true;
  }
  if (!/^https?:$/i.test(parsed.protocol)) return true;
  if (parsed.username || parsed.password) return true;
  const pathname = parsed.pathname || '';
  if (SENSITIVE_CALLBACK_PATH_RE.test(pathname)) return true;
  const authPath = AUTH_PATH_HINT_RE.test(pathname);
  if (hasSensitiveParams(parsed.searchParams, authPath)) return true;
  const hash = (parsed.hash || '').replace(/^#/, '');
  if (hash) {
    const hashQueryIndex = hash.indexOf('?');
    const hashPath = hashQueryIndex >= 0 ? hash.slice(0, hashQueryIndex) : '';
    const hashAuthPath = authPath || (hashPath ? AUTH_PATH_HINT_RE.test(hashPath) : false);
    if (hashPath && SENSITIVE_CALLBACK_PATH_RE.test(hashPath)) return true;
    const candidates = hashQueryIndex >= 0 ? [hash.slice(hashQueryIndex + 1)] : (hash.includes('=') ? [hash] : []);
    for (const candidate of candidates) {
      if (hasSensitiveParams(new URLSearchParams(candidate), hashAuthPath)) return true;
    }
  }
  return false;
}

function isFreshGestureBudget(budget, gestureAt, now, ttlMs = SHARED_GESTURE_TTL_MS) {
  if (!budget) return false;
  const at = Number(gestureAt || 0);
  if (at <= 0) return true;
  return Number(now) - at <= ttlMs;
}

module.exports = {
  SHARED_GESTURE_TTL_MS,
  isSensitiveCallbackUrl,
  isFreshGestureBudget,
};
