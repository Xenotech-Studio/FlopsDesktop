'use strict';

// Chromium 156 MemorySaverModePolicy uses these proactive timeouts and revisit
// ceilings.  This module only mirrors the scheduling inputs that Electron lets
// the product observe; eligibility remains deliberately stricter because
// Electron does not expose Chrome's DiscardEligibilityPolicy/PageLiveState.
const MODE_CONFIG = Object.freeze({
  off: Object.freeze({ timeoutMs: Infinity, maxRevisits: -1 }),
  // Product acceptance mode only; unlike the production modes below, this is
  // not a Chromium MemorySaverModePolicy preset.
  test: Object.freeze({ timeoutMs: 3 * 60 * 1000, maxRevisits: 15 }),
  aggressive: Object.freeze({ timeoutMs: 2 * 60 * 60 * 1000, maxRevisits: 15 }),
  medium: Object.freeze({ timeoutMs: 4 * 60 * 60 * 1000, maxRevisits: 15 }),
  conservative: Object.freeze({ timeoutMs: 6 * 60 * 60 * 1000, maxRevisits: 5 }),
});

// Balanced is the product default, but it does not make arbitrary dynamic
// pages eligible: the strict protections below remain, and scripted pages need
// a separate exact-origin trust decision before they can be reclaimed.
const DEFAULT_MODE = 'medium';
const AUDIO_GRACE_MS = 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const TEST_SWEEP_INTERVAL_MS = 60 * 1000;

function normalizeMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MODE_CONFIG, mode) ? mode : DEFAULT_MODE;
}

function modeConfig(value) {
  return MODE_CONFIG[normalizeMode(value)];
}

function sweepIntervalMs(value) {
  return normalizeMode(value) === 'test' ? TEST_SWEEP_INTERVAL_MS : DEFAULT_SWEEP_INTERVAL_MS;
}

function sweepIntervalTicks(value, tickMs) {
  const tick = Number(tickMs);
  if (!Number.isFinite(tick) || tick <= 0) return Infinity;
  return Math.max(1, Math.ceil(sweepIntervalMs(value) / tick));
}

function protectionReasons(candidate, options = {}) {
  const now = Number(options.now);
  const mode = options.mode ?? DEFAULT_MODE;
  const normalizedMode = normalizeMode(mode);
  const config = MODE_CONFIG[normalizedMode];
  const reasons = [];
  const add = (condition, reason) => { if (condition) reasons.push(reason); };

  add(normalizedMode === 'off', 'disabled');
  add(!Number.isFinite(now), 'live-time-unavailable');
  add(!candidate || candidate.localEntity === false, 'not-local-entity');
  if (!candidate) return reasons;

  add(candidate.releasing, 'release-in-flight');
  add(candidate.identityPersisted === false, 'identity-not-persisted');
  add(candidate.localOnly, 'local-only');
  add(candidate.defaultPage, 'default-page');
  add(candidate.visible, 'visible');
  add(candidate.active, 'active');
  add(candidate.agentOperating, 'agent-operating');
  add(candidate.loading, 'loading');
  add(candidate.audible, 'audible');
  add(Number(candidate.lastAudibleAt || 0) > 0 && now - Number(candidate.lastAudibleAt) < AUDIO_GRACE_MS, 'recently-audible');
  add(candidate.mediaPlaying, 'media-playing');
  add(Number(candidate.activeDownloads || 0) > 0, 'download');
  add(candidate.captureOrDeviceRisk, 'capture-or-device');
  add(candidate.streaming, 'streaming');
  add(candidate.pendingDialog, 'dialog');
  add(candidate.pendingShowDocument, 'pending-show-document');
  add(candidate.fullscreen, 'fullscreen');
  add(candidate.devtoolsOpen, 'devtools');
  add(candidate.userEdits, 'user-edits');
  // Chromium does not reject every scripted or previously clicked page. It
  // protects detected edits and other live state, accepting that arbitrary JS
  // memory can be lost. Electron lacks the equivalent PageNode signals, so
  // dynamic/interaction risk is bypassed only for an exact origin the user has
  // explicitly trusted; form/user edits remain protected even there.
  add(candidate.userInteraction && !candidate.trustedDynamicOrigin, 'user-interaction');
  add(candidate.dynamicDocument && !candidate.trustedDynamicOrigin, 'dynamic-document');
  add(candidate.hasSubframes, 'subframes');
  add(candidate.signalsReady !== true, 'signals-unready');
  add(candidate.backgroundActivity, 'background-activity');
  add(candidate.permissionRisk, 'permission-risk');
  add(candidate.pdf, 'pdf');
  add(candidate.pictureInPicture, 'picture-in-picture');
  add(candidate.invalidUrl, 'invalid-url');
  add(candidate.internalPage, 'internal-page');
  add(candidate.inspectionFailed, 'inspection-failed');
  add(candidate.beforeUnloadHandler, 'beforeunload-handler');

  const backgroundSince = Number(candidate.backgroundSince || 0);
  const lastUsedAt = Number(candidate.lastUsedAt || 0);
  add(!backgroundSince, 'background-time-unknown');
  add(!lastUsedAt, 'last-use-unknown');
  if (Number.isFinite(now) && Number.isFinite(config.timeoutMs)) {
    add(backgroundSince > 0 && now - backgroundSince < config.timeoutMs, 'recently-visible');
    add(lastUsedAt > 0 && now - lastUsedAt < config.timeoutMs, 'recently-used');
    add(Number(candidate.revisits || 0) > config.maxRevisits, 'frequently-revisited');
  }
  return [...new Set(reasons)];
}

function rankCandidates(candidates, options = {}) {
  const eligible = [];
  for (const candidate of candidates || []) {
    const reasons = protectionReasons(candidate, options);
    if (!reasons.length) eligible.push(candidate);
  }
  return eligible.sort((a, b) =>
    Number(a.lastUsedAt || 0) - Number(b.lastUsedAt || 0) ||
    Number(a.backgroundSince || 0) - Number(b.backgroundSince || 0) ||
    Number(a.createdAt || 0) - Number(b.createdAt || 0) ||
    String(a.id || '').localeCompare(String(b.id || '')));
}

function selectDiscardCandidate(candidates, options = {}) {
  return rankCandidates(candidates, options)[0] || null;
}

module.exports = {
  AUDIO_GRACE_MS,
  DEFAULT_MODE,
  DEFAULT_SWEEP_INTERVAL_MS,
  MODE_CONFIG,
  TEST_SWEEP_INTERVAL_MS,
  modeConfig,
  normalizeMode,
  protectionReasons,
  rankCandidates,
  selectDiscardCandidate,
  sweepIntervalMs,
  sweepIntervalTicks,
};
