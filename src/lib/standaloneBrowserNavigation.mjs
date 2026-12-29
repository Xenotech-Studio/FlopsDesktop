/**
 * Pure navigation state transitions for the local-only standalone CoBrowser view.
 *
 * Keeps the logged-in top capsule strictly to `Chat` / `设置` (`activeTab` is never
 * hijacked to `"browser"`), preserves the underlying workspace (`activeTab`,
 * `selectedProject`, `docsOpen`) when entering/exiting standalone browsing, and
 * keeps pre-login guest browsing & macOS `open-url` handoff consistent.
 */

export function createInitialStandaloneBrowserState() {
  return {
    activeTab: "chat",
    selectedProject: null,
    docsOpen: false,
    standaloneBrowserOpen: false,
    guestBrowserOpen: false,
    pendingUrls: [],
  };
}

export function openStandaloneBrowserState(state, { session = null, rawUrl = "" } = {}) {
  const url = String(rawUrl || "").trim();
  const pendingUrls = url ? [...(state.pendingUrls || []), url] : [...(state.pendingUrls || [])];
  if (session) {
    return {
      ...state,
      standaloneBrowserOpen: true,
      pendingUrls,
    };
  }
  return {
    ...state,
    guestBrowserOpen: true,
    pendingUrls,
  };
}

export function closeStandaloneBrowserState(state, { session = null } = {}) {
  if (session) {
    return {
      ...state,
      standaloneBrowserOpen: false,
    };
  }
  return {
    ...state,
    guestBrowserOpen: false,
  };
}

export function transitionStandaloneBrowserOnLogin(state) {
  if (!state.guestBrowserOpen) return state;
  return {
    ...state,
    guestBrowserOpen: false,
    standaloneBrowserOpen: true,
  };
}

export function transitionStandaloneBrowserOnLogout(state) {
  return {
    ...state,
    standaloneBrowserOpen: false,
  };
}

export function isStandaloneBrowserActive(state, session) {
  return Boolean(session ? state.standaloneBrowserOpen : state.guestBrowserOpen);
}
