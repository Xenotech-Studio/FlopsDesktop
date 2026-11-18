const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

let currentTimeZone = DEFAULT_TIME_ZONE;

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
  currentTimeZone = normalizeTimeZone(value);
}

export function getUserTimeZone() {
  return currentTimeZone;
}
