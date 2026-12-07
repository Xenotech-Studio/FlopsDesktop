import { reduceBackgroundTasks } from "../flops-chat-ui/backgroundTasks.js";
import { KNOWN_TASK_STATUSES } from "./inboxBackgroundTasks.js";

const listeners = new Set();
let account = null;
let generation = 0;
let runs = {};
let tasks = {};
let versions = new Map();
let unknown = new Set();
let baseComplete = false;
let cloudComplete = false;
let cloudRevision = "";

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
  baseComplete = false;
  cloudComplete = false;
  cloudRevision = "";
  publish();
}

export function subscribeResumeInbox(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resumeInboxEvidence(scope, id) {
  if (!baseComplete || !cloudComplete || account !== scope || !id || unknown.has(id) || busy(id)) return null;
  return `${generation}:${versions.get(id) || 0}`;
}

export function updateResumeInbox(event, scope) {
  if (!scope || account !== scope) return;
  if (event.type === "inbox_snapshot") {
    // These are complete, sparse inventories. Older incomplete snapshots stay unknown
    // until both base (running/tasks) and cloud_tasks inventories are confirmed healthy.
    baseComplete = isMap(event.running) && Object.values(event.running).every(value => typeof value === "boolean") &&
      isMap(event.tasks) && Object.values(event.tasks).every(Array.isArray);
    cloudComplete = isMap(event.cloud_tasks);
    cloudRevision = String(event.cloud_revision || "");
    generation += 1;
    versions = new Map();
    unknown = new Set();
    runs = baseComplete ? { ...event.running } : {};
    tasks = baseComplete
      ? reduceBackgroundTasks({}, cloudComplete ? event : { ...event, cloud_tasks: {} })
      : {};
    publish();
    return;
  }
  if (!baseComplete) return;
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
  } else if (event.type === "cloud_background") {
    const incoming = String(event.cloud_revision || "");
    if (incoming < cloudRevision) return;
    cloudRevision = incoming;
    if (!isMap(event.cloud_tasks)) {
      cloudComplete = false;
      generation += 1;
      publish();
      return;
    }
    const previous = tasks;
    tasks = reduceBackgroundTasks(previous, event);
    const recovered = !cloudComplete;
    cloudComplete = true;
    if (recovered) generation += 1;
    for (const cid of new Set([...Object.keys(previous), ...Object.keys(tasks)])) {
      if (Boolean(previous[cid]) !== Boolean(tasks[cid])) recordChange(cid);
    }
    publish();
  } else if (event.type === "task_status") {
    if (!id) return;
    const status = String(event.status ?? "").trim().toLowerCase();
    if (!event.task_id || !KNOWN_TASK_STATUSES.has(status)) {
      unknown.add(id);
      publish();
      return;
    }
    const previous = tasks;
    tasks = reduceBackgroundTasks(previous, { ...event, status });
    for (const cid of new Set([...Object.keys(previous), ...Object.keys(tasks)])) {
      if (Boolean(previous[cid]) !== Boolean(tasks[cid])) recordChange(cid);
    }
    publish();
  }
}
