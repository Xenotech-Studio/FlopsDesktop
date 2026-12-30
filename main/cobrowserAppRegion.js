'use strict';
const path = require('node:path');

const DISABLE_APP_REGION_CSS =
  '*, *::before, *::after { -webkit-app-region: initial !important; app-region: initial !important; }';

const registeredSessions = new WeakSet();
const guardedContents = new WeakSet();

function registerAppRegionPreload(ses) {
  if (!ses || registeredSessions.has(ses)) return;
  if (typeof ses.registerPreloadScript === 'function') {
    ses.registerPreloadScript({
      type: 'frame',
      filePath: path.join(__dirname, '../bridge/cobrowserAppRegionPreload.js'),
    });
  }
  registeredSessions.add(ses);
}

function installAppRegionGuard(wc) {
  if (!wc || guardedContents.has(wc)) return;
  guardedContents.add(wc);
  const apply = () => {
    try {
      if (wc.isDestroyed?.()) return;
      void Promise.resolve(wc.insertCSS?.(DISABLE_APP_REGION_CSS, { cssOrigin: 'user' })).catch(() => {});
    } catch {}
  };
  if (typeof wc.on === 'function') {
    wc.on('dom-ready', apply);
  }
}

module.exports = {
  DISABLE_APP_REGION_CSS,
  registerAppRegionPreload,
  installAppRegionGuard,
};
