'use strict';
// URL validation only. The private registry/session/controller lives in
// cobrowserPrivateEmbedded; ordinary browser bridges never import private entities.
function webUrl(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : null; } catch { return null; }
}
module.exports = { webUrl };
