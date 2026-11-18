import {
  formatInstant,
  instantParts,
  parseInstant,
  zonedWallTimeToDate,
} from '../flowtask-core/utils/timezone.js';
import { getUserTimeZone } from './timeZoneState.js';

/** Historic offset-free values are parsed by flowtask-core as Asia/Shanghai. */
export function userInstantEpoch(value) {
  return parseInstant(value)?.getTime() ?? 0;
}

export function parseUserInstantEpoch(value) {
  return parseInstant(value)?.getTime() ?? NaN;
}

export function formatUserDateTime(value, options = {}, locale = 'zh-CN') {
  return formatInstant(value, locale, options, getUserTimeZone());
}

export function userInstantParts(value) {
  return instantParts(value, getUserTimeZone());
}

/** Convert a new datetime-local wall clock in the signed-in user's IANA zone. */
export function userWallTimeEpoch(value) {
  const match = String(value || '').trim().match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/,
  );
  if (!match) return NaN;
  const instant = zonedWallTimeToDate({
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] || 0),
  }, getUserTimeZone());
  return instant.getTime();
}
