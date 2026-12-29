'use strict';

// Shared per-session Electron webRequest observer & request-gate dispatcher.
// Electron's session.webRequest.on* methods replace any previously registered
// listener on the same session; routing read-only observers and fail-closed
// request gates through one WeakMap-scoped dispatcher prevents silent
// overwrites and detaches native callbacks when no observers or gates remain.
// Each registration is wrapped in a unique handle object so two independent
// gates/observers passing the same function reference never collide on removal.
const dispatchers = new WeakMap();

function getDispatcher(ses) {
  if (!ses || !ses.webRequest) return null;
  let d = dispatchers.get(ses);
  if (!d) {
    d = {
      beforeRequest: new Set(),
      gates: new Set(),
      responseStarted: new Set(),
      completed: new Set(),
      errorOccurred: new Set(),
      installed: {
        beforeRequest: false,
        responseStarted: false,
        completed: false,
        errorOccurred: false,
      },
    };
    dispatchers.set(ses, d);
  }
  return d;
}

function detachBeforeRequestIfEmpty(ses, d) {
  if (d.beforeRequest.size > 0 || d.gates.size > 0 || !d.installed.beforeRequest) return;
  d.installed.beforeRequest = false;
  if (typeof ses?.webRequest?.onBeforeRequest === 'function') {
    try { ses.webRequest.onBeforeRequest(null); } catch {}
  }
}

function ensureBeforeRequestInstalled(ses, d) {
  if (d.installed.beforeRequest) return;
  d.installed.beforeRequest = true;
  ses.webRequest.onBeforeRequest((details, callback) => {
    let blocked = false;
    for (const entry of [...d.gates]) {
      try {
        if (entry.predicate(details) === true) {
          blocked = true;
          break;
        }
      } catch {
        // Fail-closed if a security gate predicate throws unexpectedly.
        blocked = true;
        break;
      }
    }
    if (blocked) {
      callback({ cancel: true });
      return;
    }
    for (const entry of [...d.beforeRequest]) {
      try { entry.fn(details); } catch {}
    }
    callback({});
  });
}

function detachIfEmpty(ses, d, key, methodName) {
  if (d[key].size > 0 || !d.installed[key]) return;
  d.installed[key] = false;
  if (typeof ses?.webRequest?.[methodName] === 'function') {
    try { ses.webRequest[methodName](null); } catch {}
  }
}

function observeBeforeRequest(ses, listener) {
  const d = getDispatcher(ses);
  if (!d || typeof listener !== 'function' || typeof ses.webRequest.onBeforeRequest !== 'function') return () => {};
  const entry = { fn: listener };
  d.beforeRequest.add(entry);
  ensureBeforeRequestInstalled(ses, d);
  return () => {
    d.beforeRequest.delete(entry);
    detachBeforeRequestIfEmpty(ses, d);
  };
}

function installRequestGate(ses, predicate) {
  const d = getDispatcher(ses);
  if (!d || typeof predicate !== 'function' || typeof ses.webRequest.onBeforeRequest !== 'function') return () => {};
  const entry = { predicate };
  d.gates.add(entry);
  ensureBeforeRequestInstalled(ses, d);
  return () => {
    d.gates.delete(entry);
    detachBeforeRequestIfEmpty(ses, d);
  };
}

function observeSimple(ses, key, methodName, listener) {
  const d = getDispatcher(ses);
  if (!d || typeof listener !== 'function' || typeof ses.webRequest[methodName] !== 'function') return () => {};
  const entry = { fn: listener };
  d[key].add(entry);
  if (!d.installed[key]) {
    d.installed[key] = true;
    ses.webRequest[methodName](details => {
      for (const item of [...d[key]]) {
        try { item.fn(details); } catch {}
      }
    });
  }
  return () => {
    d[key].delete(entry);
    detachIfEmpty(ses, d, key, methodName);
  };
}

const observeResponseStarted = (ses, listener) => observeSimple(ses, 'responseStarted', 'onResponseStarted', listener);
const observeCompleted = (ses, listener) => observeSimple(ses, 'completed', 'onCompleted', listener);
const observeErrorOccurred = (ses, listener) => observeSimple(ses, 'errorOccurred', 'onErrorOccurred', listener);

module.exports = {
  observeBeforeRequest,
  installRequestGate,
  observeResponseStarted,
  observeCompleted,
  observeErrorOccurred,
};
