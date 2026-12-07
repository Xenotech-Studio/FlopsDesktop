import { CLOUD_KIND, reduceBackgroundTasks } from "../flops-chat-ui/backgroundTasks.js";

const CLOUD_REVISION_KEY = Symbol.for("flops.background.cloudRevision");
export const KNOWN_TASK_STATUSES = new Set([
  "running",
  "exited",
  "killed",
  "success",
  "succeeded",
  "done",
  "completed",
  "failed",
  "cancelled",
  "revoked",
  "expired",
  "timed_out",
  "disconnected",
  "interrupted",
  "superseded",
  "error",
]);

const isPlainMap = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));
const isValidExecutorTasks = (value) => isPlainMap(value) && Object.values(value).every(Array.isArray);
const isValidCloudTasks = (value) => isPlainMap(value) && Object.values(value).every(isPlainMap);

function extractCloudTasks(state) {
  const cloud = {};
  for (const [cid, tasks] of Object.entries(state || {})) {
    if (!isPlainMap(tasks)) continue;
    const entries = Object.entries(tasks).filter(([, task]) => task?.kind === CLOUD_KIND);
    if (entries.length) cloud[cid] = Object.fromEntries(entries);
  }
  return cloud;
}

function withCloudRevision(state, revision) {
  const next = { ...(state || {}) };
  Object.defineProperty(next, CLOUD_REVISION_KEY, { value: revision });
  return next;
}

/**
 * Decoupled inbox projection for UI background task indicators (top chat tabs + composer pill).
 *
 * `inbox_snapshot` carries two independent domains:
 *  - `tasks`: executor background tasks (`{ [cid]: string[] }`)
 *  - `cloud_tasks`: cloud / cross-conversation tasks (`{ [cid]: { [taskId]: taskMeta } }`)
 *
 * Either domain may be `null`/malformed independently when a backend source is unavailable.
 * An unknown domain must never block updating the healthy domain, nor clear known tasks in the
 * unknown domain (never treat unknown as idle). Cloud revision monotonicity is preserved across
 * null broadcasts so stale older `cloud_background` events are ignored while newer healthy
 * broadcasts recover cleanly.
 */
export function reduceInboxBackgroundTasks(previous = {}, event) {
  if (!event || typeof event !== "object") return previous;
  const prevRevision = String(previous?.[CLOUD_REVISION_KEY] || "");

  if (event.type === "inbox_snapshot") {
    const hasTasks = isValidExecutorTasks(event.tasks);
    const hasCloud = isValidCloudTasks(event.cloud_tasks);
    const incoming = String(event.cloud_revision || "");

    if (hasTasks && hasCloud) {
      return reduceBackgroundTasks(previous, event);
    }
    if (hasTasks) {
      return reduceBackgroundTasks(previous, {
        ...event,
        cloud_tasks: extractCloudTasks(previous),
        cloud_revision: incoming || prevRevision,
      });
    }
    if (hasCloud) {
      const next = {};
      for (const [cid, tasks] of Object.entries(previous || {})) {
        if (!isPlainMap(tasks)) continue;
        const executorOnly = Object.entries(tasks).filter(([, task]) => task?.kind !== CLOUD_KIND);
        if (executorOnly.length) next[cid] = Object.fromEntries(executorOnly);
      }
      for (const [cid, tasks] of Object.entries(event.cloud_tasks)) {
        if (Object.keys(tasks).length) next[cid] = { ...next[cid], ...tasks };
      }
      return withCloudRevision(next, incoming);
    }
    if (incoming && incoming !== prevRevision) {
      return withCloudRevision(previous, incoming);
    }
    return previous;
  }

  if (event.type === "cloud_background") {
    const incoming = String(event.cloud_revision || "");
    if (incoming < prevRevision) return previous;
    if (!isValidCloudTasks(event.cloud_tasks)) {
      return incoming > prevRevision ? withCloudRevision(previous, incoming) : previous;
    }
    return reduceBackgroundTasks(previous, event);
  }

  if (event.type === "task_status") {
    const cid = String(event.conversation_id ?? "").trim();
    const tid = String(event.task_id ?? "").trim();
    const status = String(event.status ?? "").trim().toLowerCase();
    if (!cid || !tid || !KNOWN_TASK_STATUSES.has(status)) return previous;
    return reduceBackgroundTasks(previous, { ...event, conversation_id: cid, task_id: tid, status });
  }

  return previous;
}
