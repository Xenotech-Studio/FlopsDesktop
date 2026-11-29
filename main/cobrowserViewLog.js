'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const SWITCH = 'cobrowser-presentation-diagnostics';
const DURATION_MS = 15 * 60 * 1000;
const MAX_EVENTS = 4000;
const MAX_BYTES = 1024 * 1024;
const FLUSH_MS = 250;
const MAX_BATCH = 64;
const ID_FIELDS = new Map([
  ['wid', 'w'], ['openerId', 'w'], ['childId', 'w'], ['activeWindowId', 'w'],
  ['agentWindowId', 'w'], ['uiActiveWindowId', 'w'], ['host', 'h'],
  ['conversationId', 'c'], ['sharedId', 's'], ['uiSharedId', 's'],
]);
const BOOLEAN_FIELDS = new Set([
  'visible', 'followAgent', 'background', 'physicalGesture', 'metaDown',
  'controlDown', 'pointerDown', 'requestedActivation', 'activationSuppressed',
]);
const ENUM_FIELDS = new Map([
  ['disposition', new Set(['default', 'foreground-tab', 'background-tab', 'new-window', 'other'])],
  ['inputType', new Set(['keyDown', 'keyUp', 'mouseDown', 'mouseUp'])],
  ['key', new Set(['Meta', 'Control', 'Enter', 'other'])],
  ['origin', new Set(['user', 'agent'])],
]);

function createCobrowserViewLog(options = {}) {
  const runtimeApp = options.app || app;
  const io = options.fs || fs;
  const now = options.now || Date.now;
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const enabledBySwitch = () => {
    try { return runtimeApp.commandLine.hasSwitch(SWITCH); } catch (_) { return false; }
  };
  let enabled = options.enabled == null ? enabledBySwitch() : options.enabled === true;
  let pending = [];
  let flushTimer = null;
  let expiryTimer = null;
  let chain = Promise.resolve();
  let firstWrite = true;
  let bytesWritten = 0;
  let eventCount = 0;
  let sequence = 0;
  let stoppedReason = '';
  const ids = new Map();
  const idCounts = new Map();
  const startedAt = now();
  // app.setName() happens after browserView is imported in the production
  // entry point. Resolve userData only when the path is actually needed so
  // diagnostics always follow the final application identity.
  const filePath = () => path.join(runtimeApp.getPath('userData'), 'diagnostics', 'cobrowser-presentation', 'latest.jsonl');

  const shortId = (prefix, value) => {
    if (value == null || value === '') return null;
    const key = `${prefix}:${String(value)}`;
    if (!ids.has(key)) {
      const next = (idCounts.get(prefix) || 0) + 1;
      idCounts.set(prefix, next);
      ids.set(key, `${prefix}${next}`);
    }
    return ids.get(key);
  };
  const rect = value => {
    if (!value || typeof value !== 'object') return null;
    const out = {};
    for (const key of ['x', 'y', 'width', 'height']) {
      const number = Number(value[key]);
      if (!Number.isFinite(number)) return null;
      out[key] = Math.round(number);
    }
    return out;
  };
  const token = value => {
    const text = String(value || '');
    return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
  };
  const sanitizeChildViews = value => {
    if (!Array.isArray(value)) return null;
    return value.slice(0, 64).map((row, order) => {
      const item = { order };
      const kind = token(row?.kind);
      if (kind) item.kind = kind;
      const id = shortId('w', row?.wid);
      if (id) item.id = id;
      const sharedId = shortId('s', row?.sharedId);
      if (sharedId) item.sharedId = sharedId;
      if (typeof row?.visible === 'boolean') item.visible = row.visible;
      const bounds = rect(row?.bounds);
      if (bounds) item.bounds = bounds;
      return item;
    });
  };
  const sanitize = (event, fields) => {
    const safeEvent = token(event);
    if (!safeEvent) return null;
    const out = { at: new Date(now()).toISOString(), seq: ++sequence, event: safeEvent };
    for (const [key, prefix] of ID_FIELDS) {
      const id = shortId(prefix, fields?.[key]);
      if (id) out[key] = id;
    }
    for (const key of BOOLEAN_FIELDS) if (typeof fields?.[key] === 'boolean') out[key] = fields[key];
    for (const [key, allowed] of ENUM_FIELDS) {
      if (fields?.[key] == null) continue;
      const value = token(fields[key]);
      if (value && (!allowed || allowed.has(value))) out[key] = value;
    }
    for (const key of ['bounds', 'before']) {
      const value = rect(fields?.[key]);
      if (value) out[key] = value;
    }
    const childViews = sanitizeChildViews(fields?.childViews);
    if (childViews) out.childViews = childViews;
    return out;
  };

  function flush() {
    if (flushTimer) clearTimer(flushTimer);
    flushTimer = null;
    if (!pending.length) return chain;
    const batch = pending.join('');
    pending = [];
    chain = chain.then(async () => {
      const file = filePath();
      const directory = path.dirname(file);
      await io.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      await io.promises.chmod(directory, 0o700).catch(() => {});
      await io.promises.writeFile(file, batch, { flag: firstWrite ? 'w' : 'a', mode: 0o600 });
      firstWrite = false;
      bytesWritten += Buffer.byteLength(batch);
      await io.promises.chmod(file, 0o600).catch(() => {});
    }).catch(error => console.error('[cobrowser presentation diagnostics] write failed:', error.message));
    return chain;
  }

  const queue = row => {
    if (!row) return;
    const line = JSON.stringify(row) + '\n';
    const projected = bytesWritten + pending.reduce((sum, item) => sum + Buffer.byteLength(item), 0) + Buffer.byteLength(line);
    if (projected > MAX_BYTES) {
      stop('byte-limit');
      return;
    }
    pending.push(line);
    eventCount += 1;
    if (pending.length >= MAX_BATCH) void flush();
    else if (!flushTimer) {
      flushTimer = setTimer(() => { void flush(); }, FLUSH_MS);
      flushTimer.unref?.();
    }
  };

  function stop(reason = 'manual') {
    if (!enabled) return flush();
    stoppedReason = token(reason) || 'manual';
    enabled = false;
    runtimeApp.removeListener?.('before-quit', beforeQuit);
    if (expiryTimer) clearTimer(expiryTimer);
    expiryTimer = null;
    queue(sanitize(`diagnostic-stop-${stoppedReason}`, {}));
    return flush();
  }

  function logView(event, fields = {}) {
    if (!enabled) return false;
    if (now() - startedAt >= DURATION_MS) { void stop('expired'); return false; }
    if (eventCount >= MAX_EVENTS - 1) { void stop('event-limit'); return false; }
    queue(sanitize(event, fields));
    return true;
  }

  function beforeQuit() { void stop('app-quit'); }
  if (enabled) {
    queue(sanitize('diagnostic-start', {}));
    expiryTimer = setTimer(() => { void stop('expired'); }, DURATION_MS);
    expiryTimer.unref?.();
    runtimeApp.once?.('before-quit', beforeQuit);
  }

  return {
    logView,
    flush,
    stop,
    enabled: () => enabled,
    filePath,
    status: () => ({ enabled, eventCount, bytesWritten, pending: pending.length, timer: !!flushTimer, expiry: !!expiryTimer, stoppedReason }),
  };
}

const singleton = createCobrowserViewLog();
module.exports = { ...singleton, createCobrowserViewLog, SWITCH, DURATION_MS, MAX_EVENTS, MAX_BYTES };
