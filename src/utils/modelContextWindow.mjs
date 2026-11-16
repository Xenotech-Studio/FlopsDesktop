/** queried_at is Unix seconds supplied in this model's metadata, never client load time. */
export function formatContextQueryTime(queriedAt, now = new Date()) {
  if (typeof queriedAt !== 'number' || !Number.isFinite(queriedAt) || queriedAt <= 0) return '时间未记录';
  const date = new Date(queriedAt * 1000);
  if (!Number.isFinite(date.getTime())) return '时间未记录';
  const pad = value => String(value).padStart(2, '0');
  const year = date.getFullYear() === now.getFullYear() ? '' : `${pad(date.getFullYear() % 100)}-`;
  return `${year}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
