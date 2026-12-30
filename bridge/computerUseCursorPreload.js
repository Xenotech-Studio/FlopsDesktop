"use strict";

const { ipcRenderer } = require("electron");

function hexToRgba(hex, alpha) {
  const clean = typeof hex === "string" && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : "#0ea5e9";
  const r = Number.parseInt(clean.slice(1, 3), 16);
  const g = Number.parseInt(clean.slice(3, 5), 16);
  const b = Number.parseInt(clean.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

window.addEventListener("DOMContentLoaded", () => {
  const cursorEl = document.getElementById("ai-cursor");
  const badgeEl = document.getElementById("cursor-badge");
  const canvasEl = document.getElementById("canvas");
  const dragLineEl = document.getElementById("drag-line");
  const dragDotEl = document.getElementById("drag-start-dot");
  const framesLayerEl = document.getElementById("session-window-frames-layer");
  const sessionLayerEl = document.getElementById("session-pointers-layer");
  const statusDockEl = document.getElementById("session-status-dock");
  const sessionNodes = new Map(); // pointerId -> { root, pathEl, badgeEl }
  const frameNodes = new Map(); // frameId -> { root, badgeEl }
  const statusChipNodes = new Map(); // chipId -> { root, dotEl, textEl }

  function clearDrag() {
    if (dragLineEl) dragLineEl.setAttribute("opacity", "0");
    if (dragDotEl) dragDotEl.setAttribute("opacity", "0");
  }

  function spawnRipple(x, y, color) {
    if (!canvasEl) return;
    const el = document.createElement("div");
    el.className = "ripple";
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
    if (typeof color === "string" && /^#[0-9a-fA-F]{6}$/.test(color)) {
      el.style.borderColor = color;
    }
    canvasEl.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 460);
  }

  function ensureWindowFrameNode(frameId) {
    if (frameNodes.has(frameId)) return frameNodes.get(frameId);
    const svgNS = "http://www.w3.org/2000/svg";

    const root = document.createElement("div");
    root.className = "session-window-frame phase-bound";
    root.dataset.frameId = frameId;

    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "window-frame-svg");
    svg.setAttribute("aria-hidden", "true");

    const fullGroup = document.createElementNS(svgNS, "g");
    fullGroup.setAttribute("class", "frame-full-group");

    const glowRect = document.createElementNS(svgNS, "rect");
    glowRect.setAttribute("fill", "none");
    glowRect.setAttribute("rx", "9");
    glowRect.setAttribute("ry", "9");

    const strokeRect = document.createElementNS(svgNS, "rect");
    strokeRect.setAttribute("fill", "none");
    strokeRect.setAttribute("rx", "10");
    strokeRect.setAttribute("ry", "10");

    fullGroup.appendChild(glowRect);
    fullGroup.appendChild(strokeRect);

    const segmentsGroup = document.createElementNS(svgNS, "g");
    segmentsGroup.setAttribute("class", "frame-segments-group");

    svg.appendChild(fullGroup);
    svg.appendChild(segmentsGroup);
    root.appendChild(svg);

    const badge = document.createElement("span");
    badge.className = "window-frame-badge";
    badge.textContent = "AI";
    root.appendChild(badge);

    if (framesLayerEl) framesLayerEl.appendChild(root);
    const entry = { root, svg, fullGroup, glowRect, strokeRect, segmentsGroup, segmentNodes: [], badgeEl: badge };
    frameNodes.set(frameId, entry);
    return entry;
  }

  function ensureStatusChipNode(chipId) {
    if (statusChipNodes.has(chipId)) return statusChipNodes.get(chipId);
    const root = document.createElement("div");
    root.className = "session-status-chip";
    root.dataset.chipId = chipId;

    const dotEl = document.createElement("span");
    dotEl.className = "session-status-dot";
    const textEl = document.createElement("span");
    textEl.textContent = "";

    root.appendChild(dotEl);
    root.appendChild(textEl);
    if (statusDockEl) statusDockEl.appendChild(root);

    const entry = { root, dotEl, textEl };
    statusChipNodes.set(chipId, entry);
    return entry;
  }

  function ensureSessionPointerNode(pointerId) {
    if (sessionNodes.has(pointerId)) return sessionNodes.get(pointerId);
    const root = document.createElement("div");
    root.className = "session-ai-pointer";
    root.dataset.pointerId = pointerId;

    const wrap = document.createElement("div");
    wrap.className = "cursor-wrap";

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "cursor-svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");

    const pathEl = document.createElementNS(svgNS, "path");
    pathEl.setAttribute("d", "M4 2.5L19.5 11.2L12.6 13.1L9.6 19.8L4 2.5Z");
    pathEl.setAttribute("fill", "#0ea5e9");
    pathEl.setAttribute("stroke", "#ffffff");
    pathEl.setAttribute("stroke-width", "1.8");
    pathEl.setAttribute("stroke-linejoin", "round");
    svg.appendChild(pathEl);

    const badgeEl = document.createElement("span");
    badgeEl.className = "cursor-badge";
    badgeEl.textContent = "AI";

    wrap.appendChild(svg);
    wrap.appendChild(badgeEl);
    root.appendChild(wrap);
    if (sessionLayerEl) sessionLayerEl.appendChild(root);

    const entry = { root, pathEl, badgeEl };
    sessionNodes.set(pointerId, entry);
    return entry;
  }

  function syncWindowFrames(frames) {
    if (!framesLayerEl) return;
    const list = Array.isArray(frames) ? frames : [];
    const aliveIds = new Set();
    const svgNS = "http://www.w3.org/2000/svg";

    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const fid = typeof item.frameId === "string" ? item.frameId.trim() : "";
      const isEdgeMode = item.renderMode === "edge_segments";
      const x = Number(item.x);
      const y = Number(item.y);
      const w = Number(item.width);
      const h = Number(item.height);
      const strokeSegs = Array.isArray(item.strokeSegments) ? item.strokeSegments : [];
      const glowSegs = Array.isArray(item.glowSegments) ? item.glowSegments : [];
      if (!fid) continue;
      if (isEdgeMode) {
        if (strokeSegs.length === 0) continue;
      } else if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 20 || h < 20) {
        continue;
      }

      aliveIds.add(fid);
      const node = ensureWindowFrameNode(fid);
      const color = (typeof item.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(item.accentColor))
        ? item.accentColor
        : "#0ea5e9";
      const phase = item.phase === "paused"
        ? "paused"
        : (item.phase === "operating"
          ? "operating"
          : (item.phase === "observing" ? "observing" : "bound"));
      const strokeW = phase === "operating" ? 3.5 : (phase === "paused" ? 3 : (phase === "observing" ? 3 : 2.5));
      const glowBand = phase === "operating" ? 10 : (phase === "paused" ? 8 : (phase === "observing" ? 8 : 6));
      const glowOpacity = phase === "operating" ? "0.34" : (phase === "paused" ? "0.24" : (phase === "observing" ? "0.26" : "0.18"));
      const strokeColor = phase === "bound" ? hexToRgba(color, 0.92) : color;

      for (const oldSeg of node.segmentNodes) {
        oldSeg.remove();
      }
      node.segmentNodes = [];

      if (isEdgeMode) {
        // Explicit exposed-edge segment rendering (zero SVG mask quirks, 0px ever drawn on covering apps!)
        node.root.className = `session-window-frame mode-edge-segments phase-${phase}`;
        node.root.dataset.phase = phase;
        node.root.dataset.renderMode = "edge_segments";
        node.root.style.transform = "none";
        node.root.style.width = "100%";
        node.root.style.height = "100%";
        node.svg.removeAttribute?.("width");
        node.svg.removeAttribute?.("height");
        node.svg.removeAttribute?.("viewBox");
        node.fullGroup.style.display = "none";
        node.segmentsGroup.style.display = "";

        const appendEdgeRect = (seg, requestedThickness, offsetInward, fillColor, fillOpacity, cls) => {
          const sx = Number(seg.x);
          const sy = Number(seg.y);
          const len = Number(seg.length);
          if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(len) || len <= 0) return;
          const maxThick = (Number.isFinite(Number(seg.maxThickness)) && Number(seg.maxThickness) > 0)
            ? Number(seg.maxThickness)
            : requestedThickness;
          const thickness = Math.min(requestedThickness, maxThick);
          if (thickness <= 0) return;
          let rx = 0;
          let ry = 0;
          let rw = 0;
          let rh = 0;
          if (seg.edge === "top") {
            rx = sx;
            ry = sy + offsetInward;
            rw = len;
            rh = thickness;
          } else if (seg.edge === "bottom") {
            rx = sx;
            ry = sy - offsetInward - thickness;
            rw = len;
            rh = thickness;
          } else if (seg.edge === "left") {
            rx = sx + offsetInward;
            ry = sy;
            rw = thickness;
            rh = len;
          } else if (seg.edge === "right") {
            rx = sx - offsetInward - thickness;
            ry = sy;
            rw = thickness;
            rh = len;
          } else {
            return;
          }
          const fmt = (v) => String(Math.round(v * 100) / 100);
          const rect = document.createElementNS(svgNS, "rect");
          rect.setAttribute("class", cls);
          rect.setAttribute("data-edge", seg.edge);
          rect.setAttribute("x", fmt(rx));
          rect.setAttribute("y", fmt(ry));
          rect.setAttribute("width", fmt(rw));
          rect.setAttribute("height", fmt(rh));
          rect.setAttribute("rx", (rw >= 3 && rh >= 3) ? "1.5" : "0");
          rect.setAttribute("fill", fillColor);
          if (fillOpacity !== "1") rect.setAttribute("fill-opacity", fillOpacity);
          node.segmentsGroup.appendChild(rect);
          node.segmentNodes.push(rect);
        };

        for (const seg of glowSegs) {
          appendEdgeRect(seg, glowBand, strokeW, color, glowOpacity, "edge-glow-seg");
        }
        for (const seg of strokeSegs) {
          appendEdgeRect(seg, strokeW, 0, strokeColor, "1", "edge-stroke-seg");
        }

        if (item.badgeAnchor && Number.isFinite(Number(item.badgeAnchor.x)) && Number.isFinite(Number(item.badgeAnchor.y))) {
          node.badgeEl.className = "window-frame-badge";
          node.badgeEl.style.left = `${Math.round(Number(item.badgeAnchor.x))}px`;
          node.badgeEl.style.top = `${Math.round(Number(item.badgeAnchor.y))}px`;
        } else {
          node.badgeEl.className = "window-frame-badge hidden-badge";
        }
      } else {
        // Full unoccluded rounded-rectangle frame
        const rw = Math.round(w);
        const rh = Math.round(h);
        node.root.className = `session-window-frame mode-full-rect phase-${phase}`;
        node.root.dataset.phase = phase;
        node.root.dataset.renderMode = "full_rect";
        node.root.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
        node.root.style.width = `${rw}px`;
        node.root.style.height = `${rh}px`;
        node.svg.setAttribute("width", String(rw));
        node.svg.setAttribute("height", String(rh));
        node.svg.setAttribute("viewBox", `0 0 ${rw} ${rh}`);
        node.fullGroup.style.display = "";
        node.segmentsGroup.style.display = "none";

        const glowW = phase === "operating" ? 18 : (phase === "observing" ? 13 : 9);
        const strokeInset = strokeW / 2;
        const glowInset = Math.min(glowW / 2, Math.min(rw, rh) / 4);

        node.strokeRect.setAttribute("x", String(strokeInset));
        node.strokeRect.setAttribute("y", String(strokeInset));
        node.strokeRect.setAttribute("width", String(Math.max(1, rw - strokeW)));
        node.strokeRect.setAttribute("height", String(Math.max(1, rh - strokeW)));
        node.strokeRect.setAttribute("stroke", strokeColor);
        node.strokeRect.setAttribute("stroke-width", String(strokeW));

        node.glowRect.setAttribute("x", String(glowInset));
        node.glowRect.setAttribute("y", String(glowInset));
        node.glowRect.setAttribute("width", String(Math.max(1, rw - glowInset * 2)));
        node.glowRect.setAttribute("height", String(Math.max(1, rh - glowInset * 2)));
        node.glowRect.setAttribute("stroke", color);
        node.glowRect.setAttribute("stroke-width", String(glowW));
        node.glowRect.setAttribute("stroke-opacity", glowOpacity);

        node.badgeEl.className = "window-frame-badge";
        node.badgeEl.style.left = "10px";
        node.badgeEl.style.top = "8px";
      }

      node.badgeEl.style.backgroundColor = phase === "operating"
        ? color
        : (phase === "observing" ? hexToRgba(color, 0.94) : hexToRgba(color, 0.88));
      node.badgeEl.textContent = typeof item.badge === "string" && item.badge ? item.badge.slice(0, 36) : "AI";
    }
    for (const [fid, node] of [...frameNodes.entries()]) {
      if (!aliveIds.has(fid)) {
        node.root.remove();
        frameNodes.delete(fid);
      }
    }
  }

  function syncStatusChips(chips, dockOffset) {
    if (!statusDockEl) return;
    if (dockOffset && typeof dockOffset === "object") {
      if (Number.isFinite(Number(dockOffset.left))) {
        statusDockEl.style.left = `${Math.max(0, Math.round(Number(dockOffset.left)))}px`;
      }
      if (Number.isFinite(Number(dockOffset.bottom))) {
        statusDockEl.style.bottom = `${Math.max(0, Math.round(Number(dockOffset.bottom)))}px`;
      }
    }
    const list = Array.isArray(chips) ? chips : [];
    const aliveIds = new Set();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const cid = typeof item.chipId === "string" ? item.chipId.trim() : "";
      const text = typeof item.text === "string" ? item.text.trim().slice(0, 48) : "";
      if (!cid || !text) continue;
      aliveIds.add(cid);
      const node = ensureStatusChipNode(cid);
      const color = (typeof item.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(item.accentColor))
        ? item.accentColor
        : "#0ea5e9";
      node.dotEl.style.backgroundColor = color;
      node.root.style.borderColor = hexToRgba(color, 0.55);
      node.textEl.textContent = text;
    }
    for (const [cid, node] of [...statusChipNodes.entries()]) {
      if (!aliveIds.has(cid)) {
        node.root.remove();
        statusChipNodes.delete(cid);
      }
    }
  }

  ipcRenderer.on("computer-use:pointers:sync", (_event, payload) => {
    if (Array.isArray(payload?.frames) || payload?.frames === null) {
      syncWindowFrames(payload.frames || []);
    }
    if (Array.isArray(payload?.statusChips) || payload?.statusChips === null) {
      syncStatusChips(payload.statusChips || [], payload?.dockOffset || null);
    }
    if (!sessionLayerEl) return;
    const list = Array.isArray(payload?.pointers) ? payload.pointers : [];
    const aliveIds = new Set();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const pid = typeof item.pointerId === "string" ? item.pointerId.trim() : "";
      const x = Number(item.x);
      const y = Number(item.y);
      if (!pid || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      aliveIds.add(pid);
      const node = ensureSessionPointerNode(pid);
      const color = (typeof item.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(item.accentColor))
        ? item.accentColor
        : "#0ea5e9";
      node.root.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      node.pathEl.setAttribute("fill", color);
      node.badgeEl.style.backgroundColor = color;
      node.badgeEl.textContent = typeof item.badge === "string" && item.badge ? item.badge.slice(0, 32) : "AI";
      if (item.ripple) {
        spawnRipple(x, y, color);
      }
    }
    for (const [pid, node] of [...sessionNodes.entries()]) {
      if (!aliveIds.has(pid)) {
        node.root.remove();
        sessionNodes.delete(pid);
      }
    }
  });

  ipcRenderer.on("computer-use:cursor:update", (_event, payload) => {
    if (!payload || !cursorEl) return;
    if (payload.visible === false) {
      cursorEl.classList.remove("visible");
      clearDrag();
      return;
    }
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      cursorEl.classList.add("visible");
    }
    if (badgeEl) {
      badgeEl.textContent = typeof payload.badge === "string" && payload.badge ? payload.badge : "AI";
    }
    if (payload.ripple && Number.isFinite(x) && Number.isFinite(y)) {
      spawnRipple(x, y);
    }
    if (payload.drag && Number.isFinite(payload.drag.fromX) && Number.isFinite(payload.drag.fromY) && Number.isFinite(x) && Number.isFinite(y)) {
      if (dragLineEl) {
        dragLineEl.setAttribute("x1", String(Math.round(payload.drag.fromX)));
        dragLineEl.setAttribute("y1", String(Math.round(payload.drag.fromY)));
        dragLineEl.setAttribute("x2", String(Math.round(x)));
        dragLineEl.setAttribute("y2", String(Math.round(y)));
        dragLineEl.setAttribute("opacity", "0.9");
      }
      if (dragDotEl) {
        dragDotEl.setAttribute("cx", String(Math.round(payload.drag.fromX)));
        dragDotEl.setAttribute("cy", String(Math.round(payload.drag.fromY)));
        dragDotEl.setAttribute("opacity", "0.95");
      }
    } else {
      clearDrag();
    }
  });
});
