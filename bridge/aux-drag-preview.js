"use strict";

(function initAuxDragPreview() {
  const api = window.flopsDragPreview;
  if (!api) return;

  const dotsEl = document.getElementById("pv-dots");
  const titleEl = document.getElementById("pv-title");
  const chipTitleEl = document.getElementById("pv-chip-title");
  const addrEl = document.getElementById("pv-addr");
  const snapshotEl = document.getElementById("pv-snapshot");
  const skeletonEl = document.getElementById("pv-skeleton");
  const skelTitleEl = document.getElementById("pv-skel-title");
  const skelUrlEl = document.getElementById("pv-skel-url");
  const winFaviconEl = document.getElementById("pv-win-favicon");
  const winFallbackEl = document.getElementById("pv-win-fallback");
  const chipFaviconEl = document.getElementById("pv-chip-favicon");
  const chipFallbackEl = document.getElementById("pv-chip-fallback");

  let activeDragId = "";

  function setFaviconPair(imgEl, fallbackEl, dataUrl) {
    if (!imgEl || !fallbackEl) return;
    if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/")) {
      imgEl.src = dataUrl;
      imgEl.classList.add("is-ready");
      fallbackEl.classList.add("is-hidden");
    } else {
      imgEl.classList.remove("is-ready");
      imgEl.removeAttribute("src");
      fallbackEl.classList.remove("is-hidden");
    }
  }

  function clearFavicons() {
    setFaviconPair(winFaviconEl, winFallbackEl, null);
    setFaviconPair(chipFaviconEl, chipFallbackEl, null);
  }

  // Safe fallback if any data:image/ favicon fails to decode.
  if (winFaviconEl && winFallbackEl) {
    winFaviconEl.addEventListener("error", () => setFaviconPair(winFaviconEl, winFallbackEl, null));
  }
  if (chipFaviconEl && chipFallbackEl) {
    chipFaviconEl.addEventListener("error", () => setFaviconPair(chipFaviconEl, chipFallbackEl, null));
  }

  function clearSnapshot() {
    if (snapshotEl) {
      snapshotEl.classList.remove("is-ready");
      snapshotEl.removeAttribute("src");
    }
    if (skeletonEl) skeletonEl.classList.remove("is-hidden");
  }

  function clearAllMedia() {
    clearSnapshot();
    clearFavicons();
  }

  api.onUpdate((payload) => {
    if (!payload || typeof payload !== "object") return;
    const incomingId = typeof payload.dragId === "string" ? payload.dragId : "";

    // Late async snapshot or favicon from a previous drag session MUST NEVER overwrite current preview!
    if (payload.snapshotOnly || payload.faviconOnly) {
      if (!incomingId || incomingId !== activeDragId) return;
    } else if (incomingId && incomingId !== activeDragId) {
      activeDragId = incomingId;
      clearAllMedia();
    }

    if (payload.mode === "chip" || payload.mode === "window") {
      document.documentElement.dataset.mode = payload.mode;
    }
    if (payload.theme === "dark" || payload.theme === "light") {
      document.documentElement.dataset.theme = payload.theme;
    }
    if (dotsEl && payload.platform) {
      dotsEl.classList.toggle("is-hidden", payload.platform !== "darwin");
    }

    if (!payload.snapshotOnly && !payload.faviconOnly) {
      const title = String(payload.title || payload.url || "浏览器标签页");
      const url = String(payload.url || "");
      if (titleEl) titleEl.textContent = title;
      if (chipTitleEl) chipTitleEl.textContent = title;
      if (addrEl) addrEl.textContent = url || title;
      if (skelTitleEl) skelTitleEl.textContent = title;
      if (skelUrlEl) skelUrlEl.textContent = url;
    }

    if (Object.prototype.hasOwnProperty.call(payload, "faviconDataUrl")) {
      if (typeof payload.faviconDataUrl === "string" && payload.faviconDataUrl.startsWith("data:image/")) {
        setFaviconPair(winFaviconEl, winFallbackEl, payload.faviconDataUrl);
        setFaviconPair(chipFaviconEl, chipFallbackEl, payload.faviconDataUrl);
      } else if (payload.faviconDataUrl === null) {
        clearFavicons();
      }
    }

    if (typeof payload.snapshotDataUrl === "string" && payload.snapshotDataUrl.startsWith("data:image/")) {
      if (snapshotEl) {
        snapshotEl.src = payload.snapshotDataUrl;
        snapshotEl.classList.add("is-ready");
      }
      if (skeletonEl) skeletonEl.classList.add("is-hidden");
    } else if (payload.snapshotDataUrl === null) {
      clearSnapshot();
    }
  });

  api.onClear((payload) => {
    const clearId = payload && typeof payload === "object" && typeof payload.dragId === "string" ? payload.dragId : "";
    // Ignore stale deferred clear from an older drag session!
    if (clearId && activeDragId && clearId !== activeDragId) return;
    activeDragId = "";
    clearAllMedia();
  });
})();
