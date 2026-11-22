const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

let currentTimeZone = DEFAULT_TIME_ZONE;
const listeners = new Set();

function normalizeTimeZone(value) {
  const raw = String(value || '').trim();
  if (!raw) return DEFAULT_TIME_ZONE;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone || raw;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

export function setUserTimeZone(value) {
  const next = normalizeTimeZone(value);
  if (next === currentTimeZone) return;
  currentTimeZone = next;
  for (const fn of listeners) {
    try {
      fn(currentTimeZone);
    } catch {
      /* ignore subscriber error */
    }
  }
}

export function getUserTimeZone() {
  return currentTimeZone;
}

export function subscribeUserTimeZone(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
