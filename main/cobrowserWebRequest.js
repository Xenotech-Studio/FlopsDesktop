'use strict';

// Shared per-session Electron webRequest observer dispatcher.
// Electron's session.webRequest.on* methods replace any previously registered
// listener on the same session; routing read-only observers through one
// WeakMap-scoped dispatcher prevents silent overwrites and detaches native
// callbacks when all observers unsubscribe (e.g. disposed private sessions).
const dispatchers = new WeakMap();

function getDispatcher(ses) {
  if (!ses || !ses.webRequest) return null;
  let d = dispatchers.get(ses);
  if (!d) {
    d = {
      beforeRequest: new Set(),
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
  d.beforeRequest.add(listener);
  if (!d.installed.beforeRequest) {
    d.installed.beforeRequest = true;
    ses.webRequest.onBeforeRequest((details, callback) => {
      for (const fn of [...d.beforeRequest]) {
        try { fn(details); } catch {}
      }
      callback({});
    });
  }
  return () => {
    d.beforeRequest.delete(listener);
    detachIfEmpty(ses, d, 'beforeRequest', 'onBeforeRequest');
  };
}

function observeSimple(ses, key, methodName, listener) {
  const d = getDispatcher(ses);
  if (!d || typeof listener !== 'function' || typeof ses.webRequest[methodName] !== 'function') return () => {};
  d[key].add(listener);
  if (!d.installed[key]) {
    d.installed[key] = true;
    ses.webRequest[methodName](details => {
      for (const fn of [...d[key]]) {
        try { fn(details); } catch {}
      }
    });
  }
  return () => {
    d[key].delete(listener);
    detachIfEmpty(ses, d, key, methodName);
  };
}

const observeResponseStarted = (ses, listener) => observeSimple(ses, 'responseStarted', 'onResponseStarted', listener);
const observeCompleted = (ses, listener) => observeSimple(ses, 'completed', 'onCompleted', listener);
const observeErrorOccurred = (ses, listener) => observeSimple(ses, 'errorOccurred', 'onErrorOccurred', listener);

module.exports = {
  observeBeforeRequest,
  observeResponseStarted,
  observeCompleted,
  observeErrorOccurred,
};
