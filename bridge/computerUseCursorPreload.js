"use strict";

const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const cursorEl = document.getElementById("ai-cursor");
  const badgeEl = document.getElementById("cursor-badge");
  const canvasEl = document.getElementById("canvas");
  const dragLineEl = document.getElementById("drag-line");
  const dragDotEl = document.getElementById("drag-start-dot");

  function clearDrag() {
    if (dragLineEl) dragLineEl.setAttribute("opacity", "0");
    if (dragDotEl) dragDotEl.setAttribute("opacity", "0");
  }

  function spawnRipple(x, y) {
    if (!canvasEl) return;
    const el = document.createElement("div");
    el.className = "ripple";
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
    canvasEl.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 460);
  }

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
