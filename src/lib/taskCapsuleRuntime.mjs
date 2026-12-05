const SECOND = 1000;
const HOUR = 3600;
const ZONED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function readTimestamp(value) {
  if (typeof value !== "string" || !ZONED_TIMESTAMP.test(value)) return NaN;
  return Date.parse(value);
}

export function taskCapsuleRuntime({ task, cloudStatus }, now) {
  if (task?.status !== "running") return null;

  let startedAt;
  if (cloudStatus) {
    startedAt = readTimestamp(task.runStartedAt);
  } else {
    const epochSeconds = task.started_at_ts;
    startedAt = epochSeconds > 0 && Number.isFinite(epochSeconds)
      ? epochSeconds * SECOND : readTimestamp(task.started_at);
  }
  if (!Number.isFinite(startedAt) || startedAt <= 0 || startedAt > now) return null;

  const elapsed = Math.floor((now - startedAt) / SECOND);
  const hours = Math.floor(elapsed / HOUR);
  const minutes = Math.floor((elapsed % HOUR) / 60);
  const seconds = elapsed % 60;
  const label = hours ? `${hours}h${minutes ? `${minutes}m` : ""}`
    : minutes ? `${minutes}m${seconds ? `${seconds}s` : ""}` : `${seconds}s`;
  const interval = hours ? 60 : 1;
  return { label, nextAt: startedAt + (Math.floor(elapsed / interval) + 1) * interval * SECOND };
}
