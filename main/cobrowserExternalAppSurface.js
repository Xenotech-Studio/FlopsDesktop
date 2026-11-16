'use strict';
const { EventEmitter } = require('node:events');
const active = new WeakMap();
function syncExternalAppSurface(host) { active.get(host)?.(); }

// A local-only native view above the page, never registered with CoBrowser/agent.
// Bounds are the same trusted shell viewport lease used by the JS dialog card.
function createExternalAppSurface(host, context, electron, webPreferences) {
  const { WebContentsView } = electron;
  const first = context?.getPresentation?.();
  if (!first || !host?.contentView) throw Error('External app confirmation requires a visible browser viewport');
  const surface = new EventEmitter();
  const view = new WebContentsView({ webPreferences });
  const wc = view.webContents;
  let dead = false, attached = false, timer;
  surface.webContents = wc;
  surface.isDestroyed = () => dead;
  surface.destroy = () => {
    if (dead) return;
    dead = true; clearInterval(timer);
    if (active.get(host) === sync) active.delete(host);
    host.removeListener('closed', surface.destroy);
    // Native detach/focus may race host teardown. Always settle the logical
    // surface so a disappeared view cannot leave the request gate locked.
    try { if (attached && !host.isDestroyed()) host.contentView.removeChildView(view); } catch {}
    try { if (!host.isDestroyed()) host.webContents.focus?.(); } catch {}
    try { if (!wc.isDestroyed()) wc.close(); } catch {} finally { surface.emit('closed'); }
  };
  host.once('closed', surface.destroy);
  wc.once('destroyed', surface.destroy);
  view.setBackgroundColor('#00000000');
  view.setVisible(false);
  const sync = () => {
    const current = context.getPresentation();
    if (!current || current.view !== first.view || host.isDestroyed()) { surface.destroy(); return; }
    const b = current.bounds;
    if (!b || b.width <= 0 || b.height <= 0 || b.x < 0 || b.y < 0) { surface.destroy(); return; }
    view.setBounds(b);
    // Native page reconciliation may reorder siblings. Reclaim the top slot so
    // no page receives clicks intended for the confirmation or its backdrop.
    if (attached && host.contentView.children.at(-1) !== view) host.contentView.addChildView(view);
  };
  active.set(host, sync);
  surface.loadFile = file => wc.loadFile(file);
  surface.show = () => {
    if (dead) return;
    sync(); if (dead) return;
    host.contentView.addChildView(view); attached = true;
    view.setVisible(true); wc.focus();
    timer = setInterval(sync, 50); timer.unref?.();
  };
  wc.once('did-finish-load', () => surface.emit('ready-to-show'));
  const zoom = host.webContents.getZoomFactor();
  wc.setZoomFactor(zoom);
  const { x, y, width, height } = first.bounds;
  // Read only computed theme values from the trusted shell. No website JS is
  // evaluated and no arbitrary CSS/URLs are accepted from the requesting page.
  const appearance = host.webContents.executeJavaScript(`(() => {
    const el = document.elementFromPoint(${(x + width / 2) / zoom}, ${(y + height / 2) / zoom}) || document.body;
    const css = getComputedStyle(el); const tokens = {};
    for (const name of ['--color-bg','--color-bg-muted','--color-text','--color-text-strong','--color-text-muted','--color-border','--color-border-strong','--space-content','--cobrowser-corner','--cowriter-doc-pane-radius']) tokens[name] = css.getPropertyValue(name);
    tokens['--dialog-font'] = css.fontFamily;
    const pane = el.closest('.cowriter-doc-pane');
    if (pane) { const shell = getComputedStyle(pane); tokens['--dialog-bottom-left'] = shell.borderBottomLeftRadius; tokens['--dialog-bottom-right'] = shell.borderBottomRightRadius; }
    return { tokens, dark: document.documentElement.dataset.theme === 'dark' };
  })()`);
  // Like JS dialogs, use a transient still behind the DOM blur; native sibling
  // views cannot be sampled by CSS backdrop-filter. Never persist the image.
  const capture = context.source.capturePage().then(image => image.isEmpty() ? null : image.toDataURL()).catch(() => null);
  // A stalled renderer must not postpone the user's ability to cancel.
  let captureTimeout;
  const still = Promise.race([capture, new Promise(resolve => { captureTimeout = setTimeout(() => resolve(null), 250); })]).finally(() => clearTimeout(captureTimeout));
  surface.details = Promise.all([appearance, still]).then(([theme, snapshot]) => ({ ...theme, snapshot }));
  // A missing trusted presentation must fail closed, never use guessed geometry.
  surface.details.catch(surface.destroy);
  return surface;
}
module.exports = { createExternalAppSurface, syncExternalAppSurface };
