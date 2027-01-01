"use strict";

(function initAuxDragPreview() {
  const api = window.flopsDragPreview;
  if (!api) return;

  const dotsEl = document.getElementById("pv-dots");
  const titleEl = document.getElementById("pv-title");
  const chipTitleEl = document.getElementById("pv-chip-title");
  const addrRowEl = document.querySelector(".pv-addr-row");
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
  let activeSessionSeq = 0;
  let lastAppliedSeq = 0;
  let pendingRaf1 = 0;
  let pendingRaf2 = 0;
  let pendingAckTimer = null;

  function cancelPendingAck() {
    if (pendingRaf1 && typeof window.cancelAnimationFrame === "function") {
      try {
        window.cancelAnimationFrame(pendingRaf1);
      } catch (_e) {}
    }
    if (pendingRaf2 && typeof window.cancelAnimationFrame === "function") {
      try {
        window.cancelAnimationFrame(pendingRaf2);
      } catch (_e) {}
    }
    pendingRaf1 = 0;
    pendingRaf2 = 0;
    if (pendingAckTimer && typeof window.clearTimeout === "function") {
      try {
        window.clearTimeout(pendingAckTimer);
      } catch (_e) {}
      pendingAckTimer = null;
    }
  }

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

  function clearAllText() {
    if (titleEl) titleEl.textContent = "";
    if (chipTitleEl) chipTitleEl.textContent = "";
    if (addrEl) addrEl.textContent = "";
    if (skelTitleEl) skelTitleEl.textContent = "";
    if (skelUrlEl) skelUrlEl.textContent = "";
  }

  function clearTabGeometryVars() {
    const style = document.documentElement?.style;
    if (!style) return;
    style.removeProperty("--pv-tab-left");
    style.removeProperty("--pv-tab-top");
    style.removeProperty("--pv-tab-width");
    style.removeProperty("--pv-tab-height");
  }

  function applyTabGeometryVars(payload) {
    const style = document.documentElement?.style;
    if (!style || !payload || typeof payload !== "object") return;
    const setOrClear = (prop, val) => {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) {
        style.setProperty(prop, `${Math.round(n)}px`);
      } else {
        style.removeProperty(prop);
      }
    };
    setOrClear("--pv-tab-left", payload.tabLeft);
    setOrClear("--pv-tab-top", payload.tabTop);
    setOrClear("--pv-tab-width", payload.tabWidth);
    setOrClear("--pv-tab-height", payload.tabHeight);
  }

  function resetClearedState() {
    cancelPendingAck();
    activeDragId = "";
    activeSessionSeq = 0;
    clearAllMedia();
    clearAllText();
    clearTabGeometryVars();
    if (addrRowEl) addrRowEl.classList.remove("is-hidden");
    document.documentElement.dataset.mode = "window";
    document.documentElement.dataset.cleared = "true";
  }

  function scheduleRenderedAck(dragId, renderSeq, mode) {
    cancelPendingAck();
    if (typeof api.notifyRendered !== "function") return;
    let sent = false;
    const fire = () => {
      if (sent) return;
      sent = true;
      cancelPendingAck();
      if (document.documentElement.dataset.cleared === "true") return;
      if (!activeDragId || activeDragId !== dragId) return;
      if (renderSeq > 0 && lastAppliedSeq !== renderSeq) return;
      try {
        api.notifyRendered({ dragId, renderSeq, mode });
      } catch (_e) {}
    };

    // Double-rAF guarantees layout & compositor paint after synchronous DOM updates.
    // Keep a short fallback timer (64ms) in case a platform throttles rAF while hidden
    // after DOM text/media has already been synchronously replaced and flushed.
    if (typeof window.setTimeout === "function") {
      pendingAckTimer = window.setTimeout(fire, 64);
    }
    if (typeof window.requestAnimationFrame === "function") {
      pendingRaf1 = window.requestAnimationFrame(() => {
        pendingRaf1 = 0;
        pendingRaf2 = window.requestAnimationFrame(() => {
          pendingRaf2 = 0;
          fire();
        });
      });
    } else {
      fire();
    }
  }

  api.onUpdate((payload) => {
    if (!payload || typeof payload !== "object") return;
    const incomingId = typeof payload.dragId === "string" ? payload.dragId : "";
    const rawRenderSeq = Number(payload.renderSeq);
    const incomingSeq = Number.isFinite(rawRenderSeq) && rawRenderSeq > 0 ? rawRenderSeq : 0;
    const rawSessionSeq = Number(payload.sessionSeq);
    const incomingSessionSeq = Number.isFinite(rawSessionSeq) && rawSessionSeq > 0 ? rawSessionSeq : 0;

    // Late async snapshot or favicon from a previous drag session or cleared preview
    // MUST NEVER overwrite current preview!
    if (payload.snapshotOnly || payload.faviconOnly) {
      if (document.documentElement.dataset.cleared === "true") return;
      if (!incomingId || incomingId !== activeDragId) return;
      if (incomingSessionSeq > 0 && activeSessionSeq > 0 && incomingSessionSeq !== activeSessionSeq) return;
    } else {
      // Out-of-order full update from an older render sequence MUST NEVER revive stale state!
      if (incomingSeq > 0 && incomingSeq < lastAppliedSeq) return;
      if (!incomingId) return;
      if (incomingSeq > lastAppliedSeq) {
        lastAppliedSeq = incomingSeq;
      }
      const isNewSession =
        incomingId !== activeDragId ||
        (incomingSessionSeq > 0 && activeSessionSeq > 0 && incomingSessionSeq !== activeSessionSeq);
      if (isNewSession) {
        cancelPendingAck();
        activeDragId = incomingId;
        activeSessionSeq = incomingSessionSeq;
        clearAllMedia();
        clearAllText();
      } else if (incomingSessionSeq > 0 && activeSessionSeq === 0) {
        activeSessionSeq = incomingSessionSeq;
      }
    }

    if (payload.mode === "chip" || payload.mode === "window") {
      document.documentElement.dataset.mode = payload.mode;
    }
    if (payload.theme === "dark" || payload.theme === "light") {
      document.documentElement.dataset.theme = payload.theme;
    }
    if (!payload.snapshotOnly && !payload.faviconOnly) {
      applyTabGeometryVars(payload);
    }
    if (dotsEl && (!payload.snapshotOnly && !payload.faviconOnly)) {
      const tabLeftNum = Number(payload.tabLeft);
      const overlapsDots = Number.isFinite(tabLeftNum) && tabLeftNum > 0 && tabLeftNum < 64;
      const nonDarwin = Boolean(payload.platform && payload.platform !== "darwin");
      dotsEl.classList.toggle("is-hidden", nonDarwin || overlapsDots);
    }

    if (!payload.snapshotOnly && !payload.faviconOnly) {
      const kind = String(payload.kind || "cobrowser").trim().toLowerCase();
      const title = String(payload.title || payload.url || "浏览器标签页");
      const url = String(payload.url || "");
      const hideAddrRow = kind !== "cobrowser" && !url;
      if (addrRowEl) addrRowEl.classList.toggle("is-hidden", hideAddrRow);
      if (titleEl) titleEl.textContent = title;
      if (chipTitleEl) chipTitleEl.textContent = title;
      if (addrEl) addrEl.textContent = hideAddrRow ? "" : (url || title);
      if (skelTitleEl) skelTitleEl.textContent = title;
      if (skelUrlEl) skelUrlEl.textContent = url;
      document.documentElement.dataset.cleared = "false";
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

    if (!payload.snapshotOnly && !payload.faviconOnly) {
      // Flush style/layout synchronously before scheduling rendered ACK so main process
      // only calls showInactive / reveals opacity after new DOM is committed.
      try {
        void document.documentElement.offsetHeight;
      } catch (_e) {}
      scheduleRenderedAck(incomingId, incomingSeq, document.documentElement.dataset.mode || "window");
    }
  });

  api.onClear((payload) => {
    const clearId = payload && typeof payload === "object" && typeof payload.dragId === "string" ? payload.dragId : "";
    const rawClearSeq = payload && typeof payload === "object" ? Number(payload.renderSeq) : NaN;
    const clearSeq = Number.isFinite(rawClearSeq) && rawClearSeq > 0 ? rawClearSeq : 0;
    // Ignore stale/out-of-order deferred clear from an older drag session!
    if (clearSeq > 0 && clearSeq < lastAppliedSeq) return;
    if (clearId && activeDragId && clearId !== activeDragId) return;
    if (clearSeq > lastAppliedSeq) {
      lastAppliedSeq = clearSeq;
    }
    resetClearedState();
  });
})();
