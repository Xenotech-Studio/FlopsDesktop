const SOURCE_CHANNEL = "conversation-audio:source-state";
const RELEASE_CHANNEL = "conversation-audio:source-release";
const SNAPSHOT_CHANNEL = "conversation-audio:snapshot";
const CHANGED_CHANNEL = "conversation-audio:changed";
const DEBOUNCE_MS = 120; // Stop-only grace period, shared by all audio sources.

const sources = new Map();
const ownerSources = new Map();
const conversationCounts = new Map();
let revision = 0;
let getMainWindow = () => null;

function normalize(value) {
  return String(value == null ? "" : value).trim();
}

function publicState(conversationId) {
  return { conversationId, audible: (conversationCounts.get(conversationId) || 0) > 0 };
}

function broadcast(conversationId) {
  revision += 1;
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send(CHANGED_CHANNEL, { revision, ...publicState(conversationId) }); } catch (_error) {}
}

function adjustConversation(conversationId, delta) {
  if (!conversationId) return;
  const before = conversationCounts.get(conversationId) || 0;
  const after = Math.max(0, before + delta);
  if (after) conversationCounts.set(conversationId, after);
  else conversationCounts.delete(conversationId);
  if ((before > 0) !== (after > 0)) broadcast(conversationId);
}

function apply(source, audible) {
  if (source.applied === audible) return;
  source.applied = audible;
  adjustConversation(source.conversationId, audible ? 1 : -1);
}

function trackOwner(ownerId, sourceId) {
  if (!ownerId) return;
  let set = ownerSources.get(ownerId);
  if (!set) { set = new Set(); ownerSources.set(ownerId, set); }
  set.add(sourceId);
}

function untrackOwner(ownerId, sourceId) {
  const set = ownerSources.get(ownerId);
  if (!set) return;
  set.delete(sourceId);
  if (!set.size) ownerSources.delete(ownerId);
}

function report({ sourceId, conversationId, audible, ownerId = "main" } = {}) {
  const sid = normalize(sourceId);
  const cid = normalize(conversationId);
  if (!sid || !cid) return false;
  let source = sources.get(sid);
  if (!source) {
    source = { sourceId: sid, conversationId: cid, ownerId, desired: false, applied: false, timer: null };
    sources.set(sid, source);
    trackOwner(ownerId, sid);
  } else if (source.conversationId !== cid || source.ownerId !== ownerId) {
    clearTimeout(source.timer);
    source.timer = null;
    if (source.applied) adjustConversation(source.conversationId, -1);
    untrackOwner(source.ownerId, sid);
    source.conversationId = cid;
    source.ownerId = ownerId;
    source.applied = false;
    trackOwner(ownerId, sid);
  }
  const next = Boolean(audible);
  if (source.desired === next && source.timer) return true;
  source.desired = next;
  clearTimeout(source.timer);
  source.timer = null;
  if (next) {
    // Restore sound synchronously even when a delayed stop is pending. apply()
    // deduplicates source state; adjustConversation() broadcasts only OR changes.
    apply(source, true);
    return true;
  }
  source.timer = setTimeout(() => {
    source.timer = null;
    if (sources.get(sid) !== source) return;
    apply(source, source.desired);
    if (!source.desired && !source.applied) release(sid);
  }, DEBOUNCE_MS);
  return true;
}

function release(sourceId) {
  const sid = normalize(sourceId);
  const source = sources.get(sid);
  if (!source) return;
  clearTimeout(source.timer);
  if (source.applied) adjustConversation(source.conversationId, -1);
  untrackOwner(source.ownerId, sid);
  sources.delete(sid);
}

function releaseOwner(ownerId) {
  const set = ownerSources.get(ownerId);
  if (!set) return;
  for (const sourceId of [...set]) release(sourceId);
}

function snapshot() {
  const conversations = {};
  for (const conversationId of conversationCounts.keys()) conversations[conversationId] = publicState(conversationId);
  return { revision, conversations };
}

function clear() {
  for (const source of sources.values()) clearTimeout(source.timer);
  sources.clear(); ownerSources.clear(); conversationCounts.clear(); revision += 1;
}

function registerIpcHandlers(ipcMain, options = {}) {
  getMainWindow = typeof options.getMainWindow === "function" ? options.getMainWindow : getMainWindow;
  ipcMain.on(SOURCE_CHANNEL, (event, payload) => {
    const ownerId = `renderer:${event.sender.id}`;
    const localSourceId = normalize(payload?.sourceId);
    if (localSourceId) report({ ...payload, sourceId: `${ownerId}:${localSourceId}`, ownerId });
  });
  ipcMain.on(RELEASE_CHANNEL, (event, sourceId) => {
    const ownerId = `renderer:${event.sender.id}`;
    release(`${ownerId}:${normalize(sourceId)}`);
  });
  ipcMain.handle(SNAPSHOT_CHANNEL, () => snapshot());
  appWebContentsCleanup(ipcMain);
}

function appWebContentsCleanup(ipcMain) {
  const seen = new Set();
  ipcMain.on(SOURCE_CHANNEL, (event) => {
    const wc = event.sender;
    if (seen.has(wc.id)) return;
    seen.add(wc.id);
    wc.once("destroyed", () => { seen.delete(wc.id); releaseOwner(`renderer:${wc.id}`); });
    wc.on("render-process-gone", () => releaseOwner(`renderer:${wc.id}`));
  });
}

module.exports = { registerIpcHandlers, report, release, releaseOwner, snapshot, clear, DEBOUNCE_MS };
