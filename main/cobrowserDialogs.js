'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const sessions = new WeakSet();
const controllers = new WeakMap();
const FLAG = '--flops-cobrowser-dialogs';

function registerDialogPreload(session) {
  if (sessions.has(session)) return;
  // Session preloads precede webPreferences.preload, including initial popup
  // documents. Subframes deliberately keep Blink APIs and have no Node preload.
  session.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../bridge/cobrowserDialogPreload.js') });
  sessions.add(session);
}

function installDialogs(wc, { changed, answered = () => {}, runtimeVersion = process.versions.electron } = {}) {
  if (controllers.has(wc)) return controllers.get(wc);
  // Electron has no public preventable JS-dialog event. This adapter replaces
  // the *actual* default UI listener in pinned Electron 45, not a CDP observer.
  // See v45.0.0/lib/browser/api/web-contents.ts and RunJavaScriptDialog in
  // shell/browser/api/electron_api_web_contents.cc. Revalidate on major upgrades.
  const builtins = wc.listeners('-run-dialog');
  if (!/^45\./.test(runtimeVersion || '') || builtins.length !== 1 ||
      !/disableDialogs/.test(String(builtins[0])) || !/showMessageBox/.test(String(builtins[0]))) {
    throw Error('Flops JS dialog adapter unavailable for this Electron runtime; CoBrowser creation refused');
  }
  let queue = [], policy = 'ask', disposed = false, watch = null, published = null;
  const alive = frame => {
    try { return !!frame && !frame.isDestroyed() && !frame.detached; } catch { return false; }
  };
  function publish() {
    if (!queue.length && watch) { clearInterval(watch); watch = null; }
    const pending = queue[0]?.data || null;
    if (pending === published) return;
    published = pending;
    changed?.(pending);
  }
  function settle(entry, accept, text, reason, dropNative = false) {
    if (entry.done) return;
    entry.done = true;
    queue = queue.filter(item => item !== entry);
    const value = accept ? (text == null ? entry.data.defaultText : String(text)) : null;
    let delivered = true;
    try {
      if (!dropNative) entry.reply(accept === true, value);
    } catch (error) {
      // Destruction can invalidate a native callback between the lifecycle event
      // and this reply. Never retry a once-only Chromium callback.
      console.error('[cobrowser] dialog reply failed:', error.message);
      delivered = false;
    }
    answered({ ...entry.data, answer: delivered ? (accept ? 'accept' : 'dismiss') : 'failed', reason, at: Date.now() });
    return delivered;
  }
  function cancel(reason, predicate = () => true, dropNative = false) {
    for (const entry of [...queue]) if (predicate(entry)) settle(entry, false, null, reason, dropNative);
    publish();
  }
  function request(frame, type, message, defaultText, reply) {
    const data = { requestId: randomUUID(), type, message, defaultText, url: frame?.url || '', via: 'electron', at: Date.now() };
    const entry = { frame, data, reply, done: false };
    if (disposed || !alive(frame)) { settle(entry, false, null, 'frame-destroyed', true); return; }
    if (policy !== 'ask') { settle(entry, policy === 'accept', undefined, 'agent-policy'); return; }
    queue.push(entry);
    // Frame disposal has no public WebFrameMain event. Poll only while waiting;
    // navigation/process/WebContents lifecycle events handle the common cases.
    if (!watch) {
      watch = setInterval(() => { if (queue.some(e => !alive(e.frame))) cancel('frame-destroyed', e => !alive(e.frame), true); }, 250);
      watch.unref?.();
    }
    publish();
  }
  wc.removeListener('-run-dialog', builtins[0]);
  wc.on('-run-dialog', (info, callback) => {
    request(info.frame, info.dialogType, info.messageText, info.defaultPromptText, (accept, text) => callback(accept, text || ''));
  });
  // Chromium invalidates its callback on cancellation; never invoke it twice.
  wc.on('-cancel-dialogs', () => cancel('engine-cancelled', () => true, true));
  wc.on('did-start-navigation', event => {
    if (event.isSameDocument) return;
    cancel('navigation', entry => {
      if (event.isMainFrame) return true;
      try {
        for (let frame = entry.frame; frame; frame = frame.parent) {
          if (frame === event.frame || (frame.processId === event.frameProcessId && frame.routingId === event.frameRoutingId)) return true;
        }
        return false;
      } catch { return true; } // already disposed during navigation
    });
  });
  wc.on('render-process-gone', () => cancel('renderer-gone', () => true, true));
  wc.once('destroyed', () => { disposed = true; cancel('destroyed', () => true, true); });
  const controller = {
    get pending() { return queue[0]?.data || null; },
    setPolicy(value) { if (disposed) return false; policy = ['accept', 'dismiss'].includes(value) ? value : 'ask'; return true; },
    answer({ requestId, accept, promptText } = {}) {
      const entry = queue[0];
      if (!entry) return { ok: false, error: 'no pending dialog' };
      if (requestId && requestId !== entry.data.requestId) return { ok: false, error: 'requestId mismatch' };
      if (typeof accept !== 'boolean') return { ok: false, error: 'accept must be boolean' };
      if (!alive(entry.frame)) {
        settle(entry, false, null, 'frame-destroyed', true); publish();
        return { ok: false, error: 'dialog frame destroyed' };
      }
      const delivered = settle(entry, accept, promptText, 'answer'); publish();
      return delivered ? { ok: true, via: 'electron' } : { ok: false, error: 'dialog reply failed' };
    },
    cancel: reason => cancel(reason),
  };
  controllers.set(wc, controller);
  return controller;
}

module.exports = { installDialogs, registerDialogPreload, FLAG };
