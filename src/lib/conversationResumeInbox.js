import { reduceBackgroundTasks } from "../flops-chat-ui/backgroundTasks.js";

const listeners = new Set();
let account = null;
let generation = 0;
let runs = {};
let tasks = {};
let versions = new Map();
let unknown = new Set();
let complete = false;

const publish = () => listeners.forEach(listener => listener());
const recordChange = id => versions.set(id, (versions.get(id) || 0) + 1);
const isMap = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const busy = id => runs[id] === true || Boolean(Object.keys(tasks[id] || {}).length);

export function resetResumeInbox(scope = null) {
  account = scope;
  generation += 1;
  runs = {};
  tasks = {};
  versions = new Map();
  unknown = new Set();
  complete = false;
  publish();
}

export function subscribeResumeInbox(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resumeInboxEvidence(scope, id) {
  if (!complete || account !== scope || !id || unknown.has(id) || busy(id)) return null;
  return `${generation}:${versions.get(id) || 0}`;
}

export function updateResumeInbox(event, scope) {
  if (!scope || account !== scope) return;
  if (event.type === "inbox_snapshot") {
    // These are complete, sparse inventories. Older incomplete snapshots are unknown.
    complete = isMap(event.running) && Object.values(event.running).every(value => typeof value === "boolean") &&
      isMap(event.tasks) && Object.values(event.tasks).every(Array.isArray) && isMap(event.cloud_tasks);
    generation += 1;
    versions = new Map();
    unknown = new Set();
    runs = complete ? { ...event.running } : {};
    tasks = complete ? reduceBackgroundTasks({}, event) : {};
    publish();
    return;
  }
  if (!complete) return;
  const id = String(event.conversation_id ?? "").trim();
  if (event.type === "conversation_run" && id) {
    if (typeof event.running !== "boolean") unknown.add(id);
    else runs[id] = event.running;
    recordChange(id);
    publish();
  } else if ((event.type === "conversation_history_changed" ||
      (event.type === "reply_recommendations_changed" && event.protected === true)) && id) {
    recordChange(id);
    publish();
  } else if (event.type === "cloud_background" || event.type === "task_status") {
    if (event.type === "cloud_background" && !isMap(event.cloud_tasks)) {
      resetResumeInbox(scope);
      return;
    }
    if (event.type === "task_status") {
      if (!id) return;
      if (!event.task_id || !["running", "exited", "killed", "success", "done", "failed", "cancelled", "error"].includes(event.status)) {
        unknown.add(id);
        publish();
        return;
      }
    }
    const previous = tasks;
    tasks = reduceBackgroundTasks(previous, event);
    for (const cid of new Set([...Object.keys(previous), ...Object.keys(tasks)])) {
      if (Boolean(previous[cid]) !== Boolean(tasks[cid])) recordChange(cid);
    }
    publish();
  }
}
