'use strict';

// Logical tab replacement is immediate; native pixels are handed over separately.
function createNewtabHandoff({ presentation, attached, raise, frame, retire, layout }) {
  const records = new Map();
  function finish(r) {
    if (records.get(r.child) !== r) return;
    records.delete(r.child);
    clearTimeout(r.retry);
    const wc = r.wc;
    for (const event of ['dom-ready', 'did-finish-load', 'did-stop-loading']) wc?.removeListener?.(event, r.loaded);
    wc?.removeListener?.('did-start-navigation', r.navigating);
    wc?.removeListener?.('destroyed', r.closed);
    r.oldWc?.removeListener?.('destroyed', r.closed);
    // Hide immediately, before asynchronous retirement: no old newtab pixels
    // may cover the shell's navigation failure surface.
    try { r.old.view.setVisible(false); } catch {}
    retire(r.old);
  }
  function begin(old, child) {
    const r = { old, child, wc: child.view.webContents, oldWc: old.view.webContents,
      document: 0, attachment: 0, loadedDocument: -1, paintedDocument: -1, pending: false };
    records.set(child, r);
    const wc = child.view.webContents;
    // createWindow mounted the child hidden. Put the existing pixels above it
    // before attachment/selection can make the bootstrap surface visible.
    raise(old, child);
    r.navigating = details => {
      if (details?.isMainFrame === false || details?.isSameDocument) return;
      r.document += 1;
      r.loadedDocument = -1;
    };
    r.loaded = () => {
      // The bootstrap's about:blank emits these events too.
      if (!child._bootstrapDone || !wc.getURL() || wc.getURL() === 'about:blank') return;
      r.loadedDocument = r.document;
      layout();
    };
    r.closed = () => finish(r);
    wc.on('did-start-navigation', r.navigating);
    for (const event of ['dom-ready', 'did-finish-load', 'did-stop-loading']) wc.on(event, r.loaded);
    wc.once('destroyed', r.closed);
    old.view.webContents.once('destroyed', r.closed);
  }
  function coverFor(old) {
    for (const r of records.values()) if (r.old === old) return presentation(r.child);
    return null;
  }
  function afterLayout() {
    for (const r of records.values()) {
      if (!presentation(r.child)) continue; // Switching/occlusion must hide both views.
      // Restore the cover's z-order after any attachment recovery, before overlays.
      if (!attached(r.old) || !raise(r.old, r.child)) continue;
      if (!attached(r.child) || !r.child.view.getVisible()) {
        r.attachment += 1;
        r.paintedDocument = -1;
        continue;
      }
      if (r.loadedDocument < 0) continue;
      if (r.paintedDocument === r.document) { finish(r); continue; }
      if (r.pending) continue;
      r.pending = true;
      const document = r.document;
      const attachment = r.attachment;
      void Promise.resolve().then(() => frame(r.child)).then(() => {
        if (records.get(r.child) === r && r.document === document && r.attachment === attachment) r.paintedDocument = document;
      }).catch(() => { /* Navigation/attachment races keep the cover until retry. */ }).finally(() => {
        r.pending = false;
        if (records.get(r.child) !== r) return;
        // Avoid a tight retry loop when Chromium has no composited frame yet.
        r.retry = setTimeout(layout, r.paintedDocument === r.document ? 0 : 50);
        r.retry.unref?.();
      });
    }
  }
  return { begin, coverFor, afterLayout, cancel: child => { const r = records.get(child); if (r) finish(r); },
    previousFor: child => records.get(child)?.old };
}

module.exports = { createNewtabHandoff };
