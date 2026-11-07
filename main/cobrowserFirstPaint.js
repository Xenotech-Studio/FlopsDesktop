'use strict';

// A native solid cover has no document/bootstrap of its own. Keep it above each
// new page until that document's paint timing AND compositor readback agree.
function createFirstPaintGate({ createCover, mountCover, removeCover, attached, eligible, frame, layout, color }) {
  const pending = new Map();
  const ready = new WeakSet();
  const loadEvents = ['dom-ready', 'did-finish-load', 'did-stop-loading'];
  function dispose(win, r) {
    if (r.disposed) return;
    r.disposed = true;
    if (pending.get(win) === r) pending.delete(win);
    clearTimeout(r.retry);
    // WebContentsView.webContents can disappear before destroyed is emitted.
    // Unsubscribe from the original emitter, including partially registered gates.
    for (const [event, listener] of r.listeners) {
      try {
        if (r.wc && typeof r.wc.removeListener === 'function') r.wc.removeListener(event, listener);
      } catch (_) { /* A destroyed native wrapper must not prevent other cleanup. */ }
    }
    r.listeners.length = 0;
    const cover = r.cover;
    r.cover = null;
    if (cover) {
      try { removeCover(cover); } catch (_) { /* The native host may already be gone. */ }
    }
  }
  function track(win) {
    if (pending.has(win)) return true;
    if (ready.has(win)) return true;
    const wc = win?.view?.webContents;
    if (!wc || typeof wc.on !== 'function' ||
        typeof wc.removeListener !== 'function' || wc.isDestroyed?.()) return false;
    const r = { wc, listeners: [], cover: null, disposed: false, version: 0, key: '', busy: false, painted: false, visible: false };
    r.destroyed = () => dispose(win, r);
    r.loaded = () => { if (!r.disposed) layout(); };
    pending.set(win, r);
    try {
      r.cover = createCover();
      r.cover.setVisible(false);
      for (const event of ['destroyed', ...loadEvents]) {
        const listener = event === 'destroyed' ? r.destroyed : r.loaded;
        r.listeners.push([event, listener]); // Roll back even if registration throws after adding.
        wc.on(event, listener); // dispose removes destroyed too; avoid an unguarded once wrapper.
        if (r.disposed) return false;
      }
      if (wc.isDestroyed?.() || win?.view?.webContents !== wc) {
        dispose(win, r);
        return false;
      }
      return true;
    } catch (_) {
      dispose(win, r);
      return false;
    }
  }
  function prepare(win, bounds, visible) {
    const r = pending.get(win);
    if (!r) return;
    if (win?.view?.webContents !== r.wc || r.wc.isDestroyed?.()) {
      dispose(win, r);
      return;
    }
    const key = `${win._navSeq}:${bounds.width}:${bounds.height}`;
    if (r.key !== key || !attached(win)) {
      r.key = key;
      r.version += 1;
      r.painted = false;
    }
    r.visible = visible;
    r.cover.setBackgroundColor(color());
    r.cover.setBounds(bounds);
    const mounted = mountCover(r.cover, win);
    r.cover.setVisible(visible && mounted);
  }
  function afterLayout() {
    for (const [win, r] of pending) {
      if (win?.view?.webContents !== r.wc || r.wc.isDestroyed?.()) {
        dispose(win, r);
        continue;
      }
      if (!r.visible || !attached(win) || !win.view.getVisible()) continue;
      if (r.painted) {
        ready.add(win);
        dispose(win, r); // The real page is already mounted/visible beneath it.
        continue;
      }
      if (r.busy || !eligible(win)) continue;
      r.busy = true;
      const version = r.version;
      const navigation = win._navSeq;
      void Promise.resolve().then(() => r.disposed ? false : frame(win)).then(painted => {
        if (painted && pending.get(win) === r && version === r.version && navigation === win._navSeq) r.painted = true;
      }).catch(() => {}).finally(() => {
        r.busy = false;
        if (pending.get(win) !== r) return;
        r.retry = setTimeout(layout, r.painted ? 0 : 50);
        r.retry.unref?.();
      });
    }
  }
  function cancel(win) {
    const r = pending.get(win);
    if (r) dispose(win, r);
    ready.delete(win);
  }
  return { track, prepare, afterLayout, cancel, ready: win => ready.has(win) };
}

module.exports = { createFirstPaintGate };
