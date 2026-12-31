import { hasVisibleBlockingModal } from "./escClaimRegistry.js";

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

const BLOCKING_OVERLAY_SELECTOR = '[aria-modal="true"], dialog, .cobrowser-jsdialog, .chat-tab-overlay';

function elementMatchesBlockingOverlay(node) {
  if (!node || node.nodeType !== 1) return false;
  try {
    return typeof node.matches === "function" && node.matches(BLOCKING_OVERLAY_SELECTOR);
  } catch (_e) {}
  return false;
}

function nodeMatchesBlockingOverlay(node) {
  if (!node || node.nodeType !== 1) return false;
  try {
    if (typeof node.matches === "function" && node.matches(BLOCKING_OVERLAY_SELECTOR)) return true;
    if (typeof node.querySelector === "function" && node.querySelector(BLOCKING_OVERLAY_SELECTOR)) return true;
  } catch (_e) {}
  return false;
}

export function isChatSurfaceDomBlocked(hostEl) {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return true;
  if (!hostEl || hostEl.isConnected === false) return true;
  try {
    if (hostEl.closest?.("[inert]") || hostEl.closest?.('[aria-hidden="true"]')) return true;
    if (typeof document !== "undefined") {
      const tabOverlays = document.querySelectorAll('.chat-tab-overlay:not([aria-hidden="true"])');
      for (const ov of tabOverlays) {
        if (typeof ov.getClientRects === "function" && ov.getClientRects().length > 0) return true;
      }
    }
  } catch (_e) {}
  return Boolean(hasVisibleBlockingModal());
}

/**
 * Lightweight, rAF-coalesced MutationObserver that notifies `onChange` whenever a
 * modal/overlay (`aria-modal="true"`, `<dialog>`, `.cobrowser-jsdialog`, `.chat-tab-overlay`)
 * or an ancestor `[inert]` / `[aria-hidden]` / visibility state changes, while ignoring
 * normal streaming chat DOM updates for zero jank.
 */
export function observeChatDropBlockingOverlays(hostEl, onChange) {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined" || !document.body) {
    return () => {};
  }
  if (typeof onChange !== "function") return () => {};

  let scheduled = false;
  let rafHandle = null;
  let timerHandle = null;

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      rafHandle = null;
      timerHandle = null;
      try {
        onChange();
      } catch (_e) {}
    };
    if (typeof requestAnimationFrame === "function") {
      rafHandle = requestAnimationFrame(run);
    } else {
      timerHandle = setTimeout(run, 0);
    }
  };

  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === "childList") {
        let hit = false;
        for (const n of rec.addedNodes || []) {
          if (nodeMatchesBlockingOverlay(n)) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          for (const n of rec.removedNodes || []) {
            if (nodeMatchesBlockingOverlay(n)) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          schedule();
          return;
        }
      } else if (rec.type === "attributes") {
        const target = rec.target;
        const attr = rec.attributeName || "";
        // Avoid O(subtree) querySelector scans on attribute mutations: check O(1) matches()
        // on the mutated element itself, or ancestor containment for visibility/blocking attrs.
        if (
          attr === "aria-modal" ||
          attr === "inert" ||
          attr === "open" ||
          elementMatchesBlockingOverlay(target) ||
          (hostEl &&
            target &&
            target.nodeType === 1 &&
            (attr === "aria-hidden" || attr === "hidden" || attr === "class") &&
            typeof target.contains === "function" &&
            target.contains(hostEl))
        ) {
          schedule();
          return;
        }
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-modal", "aria-hidden", "inert", "hidden", "open", "class"],
  });

  return () => {
    observer.disconnect();
    if (rafHandle !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafHandle);
      rafHandle = null;
    }
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
    scheduled = false;
  };
}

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
  const docVisible = typeof document === "undefined" ? true : document.visibilityState === "visible";
  if (chatArea) {
    activeChatSurfaceOwner = ownerToken;
    void auxApi.updateDropSurfaces({ chatArea, docVisible }).catch(() => {});
    return;
  }
  if (activeChatSurfaceOwner === ownerToken) {
    activeChatSurfaceOwner = null;
    void auxApi.updateDropSurfaces({ chatArea: null, docVisible }).catch(() => {});
  } else if (!docVisible) {
    // Even if another panel or no panel owned mainChatSurface, propagate docVisible=false
    // so main process knows mainWindow is 100% occluded for tab-strip & reclaim checks too.
    void auxApi.updateDropSurfaces({ docVisible: false }).catch(() => {});
  }
}
