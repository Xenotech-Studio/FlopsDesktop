const DRAG_THRESHOLD = 5;
const LINE_PIXELS = 16;

// Match CoCoder: count fully hidden items, but keep a short fade for partial overflow.
export function capsuleOverflow(row, items) {
  if (!row.clientWidth || row.scrollWidth <= row.clientWidth + 1) return { left: null, right: null };
  const start = row.scrollLeft;
  const end = start + row.clientWidth;
  let left = 0;
  let right = 0;
  for (const item of items) {
    if (!item.offsetWidth) continue;
    if (item.offsetLeft + item.offsetWidth <= start + 1) left += 1;
    else if (item.offsetLeft >= end - 1) right += 1;
  }
  return { left: start > 1 ? left : null, right: end < row.scrollWidth - 1 ? right : null };
}

export function attachCapsuleHorizontalScroll(row, itemSelector) {
  const view = row.ownerDocument.defaultView;
  let drag = null;
  let suppressClick = false;
  let frame = 0;
  const overlay = row.parentElement?.querySelector(":scope > .capsule-scroll-overflow");
  const syncOverflow = () => {
    frame = 0;
    if (!overlay) return;
    const counts = capsuleOverflow(row, row.querySelectorAll(itemSelector));
    for (const side of ["left", "right"]) {
      const edge = overlay.querySelector(`[data-side="${side}"]`);
      if (!edge) continue;
      const count = counts[side];
      edge.hidden = count === null;
      edge.toggleAttribute("data-partial", count === 0);
      const text = count > 0 ? `${count}+` : "";
      if (edge.textContent !== text) edge.textContent = text;
    }
  };
  const scheduleOverflow = () => {
    if (!view.requestAnimationFrame) syncOverflow();
    else if (!frame) frame = view.requestAnimationFrame(syncOverflow);
  };
  const resize = typeof view.ResizeObserver === "function" ? new view.ResizeObserver(scheduleOverflow) : null;
  const observeItems = () => {
    resize?.disconnect();
    resize?.observe(row);
    if (resize) row.querySelectorAll(itemSelector).forEach(item => resize.observe(item));
    scheduleOverflow();
  };
  const mutation = typeof view.MutationObserver === "function" ? new view.MutationObserver(observeItems) : null;
  mutation?.observe(row, { childList: true, subtree: true });
  observeItems();
  row.addEventListener("scroll", scheduleOverflow, { passive: true });

  const onWheel = event => {
    if (event.ctrlKey || event.metaKey || row.scrollWidth <= row.clientWidth) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    const unit = event.deltaMode === 1 ? LINE_PIXELS : event.deltaMode === 2 ? row.clientWidth : 1;
    event.preventDefault();
    row.scrollLeft += delta * unit;
  };

  const onPointerDown = event => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    if (drag) finishDrag({ pointerId: drag.id });
    suppressClick = false;
    if (row.scrollWidth <= row.clientWidth) return;
    drag = { id: event.pointerId, startX: event.clientX, startScroll: row.scrollLeft, moving: false };
    view.addEventListener("pointermove", onPointerMove, { passive: false });
    view.addEventListener("pointerup", finishDrag);
    view.addEventListener("pointercancel", finishDrag);
    view.addEventListener("blur", finishDrag);
  };

  const onPointerMove = event => {
    if (drag?.id !== event.pointerId) return;
    const delta = event.clientX - drag.startX;
    if (!drag.moving && Math.abs(delta) < DRAG_THRESHOLD) return;
    if (!drag.moving) {
      drag.moving = true;
      row.setPointerCapture(event.pointerId);
      row.dataset.dragging = "true";
    }
    event.preventDefault();
    row.scrollLeft = drag.startScroll - delta;
  };

  const finishDrag = event => {
    if (!drag || (event.pointerId != null && event.pointerId !== drag.id)) return;
    suppressClick = drag.moving;
    drag = null;
    delete row.dataset.dragging;
    view.removeEventListener("pointermove", onPointerMove);
    view.removeEventListener("pointerup", finishDrag);
    view.removeEventListener("pointercancel", finishDrag);
    view.removeEventListener("blur", finishDrag);
  };

  const onClick = event => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  row.addEventListener("wheel", onWheel, { passive: false });
  row.addEventListener("pointerdown", onPointerDown);
  row.addEventListener("lostpointercapture", finishDrag);
  row.addEventListener("click", onClick, true);

  return () => {
    finishDrag({});
    row.removeEventListener("wheel", onWheel);
    row.removeEventListener("pointerdown", onPointerDown);
    row.removeEventListener("lostpointercapture", finishDrag);
    row.removeEventListener("click", onClick, true);
    row.removeEventListener("scroll", scheduleOverflow);
    mutation?.disconnect();
    resize?.disconnect();
    view.cancelAnimationFrame?.(frame);
  };
}
