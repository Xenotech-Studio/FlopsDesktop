"use strict";

(function initAuxDragPreview() {
  const api = window.flopsDragPreview;
  if (!api) return;

  const dotsEl = document.getElementById("pv-dots");
  const badgeEl = document.getElementById("pv-badge");
  const titleEl = document.getElementById("pv-title");
  const addrEl = document.getElementById("pv-addr");
  const snapshotEl = document.getElementById("pv-snapshot");
  const skeletonEl = document.getElementById("pv-skeleton");
  const skelTitleEl = document.getElementById("pv-skel-title");
  const skelUrlEl = document.getElementById("pv-skel-url");

  function deriveBadgeChar(title, url) {
    try {
      if (url && /^https?:\/\//i.test(url)) {
        const host = new URL(url).hostname.replace(/^www\./i, "");
        if (host) return host[0].toUpperCase();
      }
    } catch (_e) {}
    const t = String(title || "").trim();
    return t ? t[0].toUpperCase() : "W";
  }

  let activeDragId = "";

  function clearPreview() {
    if (snapshotEl) {
      snapshotEl.classList.remove("is-ready");
      snapshotEl.removeAttribute("src");
    }
    if (skeletonEl) skeletonEl.classList.remove("is-hidden");
  }

  api.onUpdate((payload) => {
    if (!payload || typeof payload !== "object") return;
    const incomingId = typeof payload.dragId === "string" ? payload.dragId : "";

    // Late async snapshot from a previous drag session MUST NEVER overwrite current preview!
    if (payload.snapshotOnly) {
      if (!incomingId || incomingId !== activeDragId) return;
    } else if (incomingId && incomingId !== activeDragId) {
      activeDragId = incomingId;
      clearPreview();
    }

    if (payload.theme === "dark" || payload.theme === "light") {
      document.documentElement.dataset.theme = payload.theme;
    }
    if (dotsEl && payload.platform) {
      dotsEl.classList.toggle("is-hidden", payload.platform !== "darwin");
    }
    if (!payload.snapshotOnly) {
      const title = String(payload.title || payload.url || "浏览器标签页");
      const url = String(payload.url || "");
      if (titleEl) titleEl.textContent = title;
      if (addrEl) addrEl.textContent = url || title;
      if (badgeEl) badgeEl.textContent = deriveBadgeChar(title, url);
      if (skelTitleEl) skelTitleEl.textContent = title;
      if (skelUrlEl) skelUrlEl.textContent = url;
    }

    if (typeof payload.snapshotDataUrl === "string" && payload.snapshotDataUrl.startsWith("data:image/")) {
      if (snapshotEl) {
        snapshotEl.src = payload.snapshotDataUrl;
        snapshotEl.classList.add("is-ready");
      }
      if (skeletonEl) skeletonEl.classList.add("is-hidden");
    } else if (payload.snapshotDataUrl === null) {
      clearPreview();
    }
  });

  api.onClear((payload) => {
    const clearId = payload && typeof payload === "object" && typeof payload.dragId === "string" ? payload.dragId : "";
    // Ignore stale deferred clear from an older drag session!
    if (clearId && activeDragId && clearId !== activeDragId) return;
    activeDragId = "";
    clearPreview();
  });
})();
