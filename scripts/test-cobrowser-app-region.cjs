'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const {
  DISABLE_APP_REGION_CSS,
  registerAppRegionPreload,
  installAppRegionGuard,
} = require('../main/cobrowserAppRegion');

const preloadSource = fs.readFileSync(
  require.resolve('../bridge/cobrowserAppRegionPreload.js'),
  'utf8',
);

test('registerAppRegionPreload registers once per session', () => {
  const registered = [];
  const ses = {
    registerPreloadScript(spec) {
      registered.push(spec);
    },
  };
  registerAppRegionPreload(ses);
  registerAppRegionPreload(ses);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].type, 'frame');
  assert.match(registered[0].filePath, /bridge[\\/]cobrowserAppRegionPreload\.js$/);
});

test('installAppRegionGuard injects user-origin CSS on dom-ready and stays idempotent', () => {
  const wc = new EventEmitter();
  const calls = [];
  wc.isDestroyed = () => false;
  wc.insertCSS = (css, opts) => {
    calls.push({ css, opts });
    return Promise.resolve('key');
  };
  installAppRegionGuard(wc);
  installAppRegionGuard(wc);
  wc.emit('dom-ready');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].css, DISABLE_APP_REGION_CSS);
  assert.deepEqual(calls[0].opts, { cssOrigin: 'user' });
  wc.emit('dom-ready');
  assert.equal(calls.length, 2);
});

test('installAppRegionGuard skips destroyed WebContents safely', () => {
  const wc = new EventEmitter();
  const calls = [];
  wc.isDestroyed = () => true;
  wc.insertCSS = (css, opts) => {
    calls.push({ css, opts });
    return Promise.resolve('key');
  };
  installAppRegionGuard(wc);
  wc.emit('dom-ready');
  assert.equal(calls.length, 0);
});

test('cobrowserAppRegionPreload runs only on main frame with CoBrowser flags (never host/aux/chrome)', () => {
  const run = ({ argv, isMainFrame }) => {
    const calls = [];
    vm.runInNewContext(preloadSource, {
      process: { argv, isMainFrame },
      require: (id) => {
        assert.equal(id, 'electron');
        return {
          webFrame: {
            insertCSS(css, opts) {
              calls.push({ css, opts });
            },
          },
        };
      },
    });
    return calls;
  };

  const hit = run({ argv: ['--flops-cobrowser'], isMainFrame: true });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].css, DISABLE_APP_REGION_CSS);
  assert.equal(hit[0].opts.cssOrigin, 'user');
  assert.equal(run({ argv: ['--flops-cobrowser-dialogs'], isMainFrame: true }).length, 1);
  // Must NOT run on subframes or non-CoBrowser windows (mainWindow, auxWindow, chromeView)
  assert.equal(run({ argv: ['--flops-cobrowser'], isMainFrame: false }).length, 0);
  assert.equal(run({ argv: [], isMainFrame: true }).length, 0);
});
