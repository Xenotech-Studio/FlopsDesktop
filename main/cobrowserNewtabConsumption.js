// Local replica state only. Never synchronize this ledger with shared conversation metadata.
const settings = require("./settings");
const cache = new Map();
const keyFor = (executorId) => `cobrowser.consumedNewtabs.${executorId}`;
function consumedNewtabs(executorId) {
  const id = String(executorId || "");
  if (!id) return new Set();
  if (!cache.has(id)) {
    const stored = settings.readLocalSettings()[keyFor(id)];
    cache.set(id, new Set(Array.isArray(stored) ? stored.filter((v) => typeof v === "string") : []));
  }
  return cache.get(id);
}
function consumeNewtab(executorId, windowId) {
  if (!executorId) throw new Error("Local executor identity is required to consume a default page");
  const ids = consumedNewtabs(executorId);
  ids.add(windowId);
  settings.writeLocalSettings({ [keyFor(executorId)]: [...ids] });
}
module.exports = { consumedNewtabs, consumeNewtab };
