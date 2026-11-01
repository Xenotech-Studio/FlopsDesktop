'use strict';

// A native solid cover has no document/bootstrap of its own. Keep it above each
// new page until that document's paint timing AND compositor readback agree.
function createFirstPaintGate({ createCover, mountCover, removeCover, attached, eligible, frame, layout, color }) {
  const pending = new Map();
  const ready = new WeakSet();
  function dispose(win, r) {
    if (pending.get(win) !== r) return;
    pending.delete(win);
    clearTimeout(r.retry);
    win.view.webContents.removeListener('destroyed', r.destroyed);
    for (const event of ['dom-ready', 'did-finish-load', 'did-stop-loading']) win.view.webContents.removeListener(event, r.loaded);
    removeCover(r.cover);
  }
  function track(win) {
    const cover = createCover();
    cover.setVisible(false);
    const r = { cover, version: 0, key: '', busy: false, painted: false, visible: false };
    r.destroyed = () => dispose(win, r);
    r.loaded = () => layout();
    pending.set(win, r);
    win.view.webContents.once('destroyed', r.destroyed);
    for (const event of ['dom-ready', 'did-finish-load', 'did-stop-loading']) win.view.webContents.on(event, r.loaded);
  }
  function prepare(win, bounds, visible) {
    const r = pending.get(win);
    if (!r) return;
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
      void Promise.resolve().then(() => frame(win)).then(painted => {
        if (painted && pending.get(win) === r && version === r.version && navigation === win._navSeq) r.painted = true;
      }).catch(() => {}).finally(() => {
        r.busy = false;
        if (pending.get(win) !== r) return;
        r.retry = setTimeout(layout, r.painted ? 0 : 50);
        r.retry.unref?.();
      });
    }
  }
  return { track, prepare, afterLayout, ready: win => ready.has(win) };
}

module.exports = { createFirstPaintGate };
