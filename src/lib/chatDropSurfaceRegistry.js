/**
 * Per-conversation registry of live chat content drop surfaces (`.chat-body-main`),
 * enabling pointer-driven webpage tab drags from EITHER main window OR any auxiliary
 * window to deliver webpage references strictly to the ACTUAL visible, active,
 * authorized target conversation's composer without auto-sending or mutating
 * webpage ownership.
 *
 * Fail-closed invariant:
 * - `getChatDropSurface()` NEVER falls back to an inactive / hidden / occluded panel.
 * - If no registered panel reports `isActive() === true`, dispatch returns `false`.
 */

const surfacesByConversation = new Map();

export function registerChatDropSurface(conversationId, entry) {
  const cid = String(conversationId || "").trim();
  if (!cid || !entry || typeof entry !== "object") return () => {};
  let set = surfacesByConversation.get(cid);
  if (!set) {
    set = new Set();
    surfacesByConversation.set(cid, set);
  }
  set.add(entry);
  return () => {
    const cur = surfacesByConversation.get(cid);
    if (!cur) return;
    cur.delete(entry);
    if (cur.size === 0) {
      surfacesByConversation.delete(cid);
    }
  };
}

export function getChatDropSurface(conversationId) {
  const cid = String(conversationId || "").trim();
  if (!cid) return null;
  const set = surfacesByConversation.get(cid);
  if (!set || set.size === 0) return null;
  for (const entry of set) {
    try {
      if (typeof entry.isActive === "function" && entry.isActive() === true) {
        return entry;
      }
    } catch (_e) {}
  }
  // Fail closed: never fall back to an inactive or hidden conversation panel!
  return null;
}

export function dispatchPointerChatRefDrop({ targetConversationId, refDescriptor, clientPoint = null } = {}) {
  if (!refDescriptor || typeof refDescriptor !== "object") return false;
  const surface = getChatDropSurface(targetConversationId);
  if (!surface || typeof surface.commitRefDrop !== "function") return false;
  try {
    return Boolean(surface.commitRefDrop(refDescriptor, clientPoint));
  } catch (_e) {
    return false;
  }
}

let activeChatSurfaceOwner = null;

export function publishMainChatDropSurface(auxApi, ownerToken, chatArea) {
  if (!auxApi || typeof auxApi.updateDropSurfaces !== "function") return;
  if (chatArea) {
    activeChatSurfaceOwner = ownerToken;
    void auxApi.updateDropSurfaces({ chatArea }).catch(() => {});
    return;
  }
  if (activeChatSurfaceOwner === ownerToken) {
    activeChatSurfaceOwner = null;
    void auxApi.updateDropSurfaces({ chatArea: null }).catch(() => {});
  }
}
