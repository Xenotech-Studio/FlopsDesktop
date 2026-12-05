'use strict';
// Synthetic windowless tests for chat-to-browser modal lifecycle:
// 1. Closing the last browser tab (shared, legacy, internal, private) closes the modal.
// 2. Closing a non-last tab (including remote shared tab, internal tab, or local-only close) keeps it open.
// 3. The top-right button minimizes the workspace in both ordinary and private panes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { renderToStaticMarkup } = require('react-dom/server');
const babel = require('@babel/core');

const componentsDir = path.join(__dirname, '../src/components');

function loadModule(filePath, extraRequire = null) {
  const code = babel.transformSync(fs.readFileSync(filePath, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-react'],
  }).code;
  const mod = { exports: {} };
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: (id) => (extraRequire ? extraRequire(id) : require(id)),
    URL,
  });
  return mod.exports;
}

const sharedTabLogic = loadModule(path.join(componentsDir, 'sharedTabLogic.mjs'));
const {
  shouldCloseCobrowserPaneAfterTabClose,
  shouldCloseCobrowserPaneAfterPrivateTabClose,
} = sharedTabLogic;

test('closing last tab closes modal across shared, legacy, and internal paths', () => {
  assert.equal(shouldCloseCobrowserPaneAfterTabClose({
    remainingSharedTabs: [],
    remainingLegacyTabs: [],
    remainingInternalTabs: [],
    hasPrivateTabs: false,
    openingPage: false,
  }), true);
});

test('non-last tab (local shared, remote shared, legacy, internal, private, or openingPage) keeps modal open', () => {
  // Another shared tab remains (even if only open on a remote peer device)
  assert.equal(shouldCloseCobrowserPaneAfterTabClose({
    remainingSharedTabs: [{ shared_tab_id: 'st-remote', instances: [{ device_id: 'dev-remote' }] }],
    remainingLegacyTabs: [],
    remainingInternalTabs: [],
    hasPrivateTabs: false,
    openingPage: false,
  }), false);

  // Legacy window remains
  assert.equal(shouldCloseCobrowserPaneAfterTabClose({
    remainingSharedTabs: [],
    remainingLegacyTabs: [{ globalId: 'dev-a:win-1' }],
    remainingInternalTabs: [],
    hasPrivateTabs: false,
    openingPage: false,
  }), false);

  // Internal management tab (flops://settings or flops://passwords) remains
  assert.equal(shouldCloseCobrowserPaneAfterTabClose({
    remainingSharedTabs: [],
    remainingLegacyTabs: [],
    remainingInternalTabs: [{ id: 'internal:settings', kind: 'settings' }],
    hasPrivateTabs: false,
    openingPage: false,
  }), false);

  // Private tab remains
  assert.equal(shouldCloseCobrowserPaneAfterTabClose({
    remainingSharedTabs: [],
    remainingLegacyTabs: [],
    remainingInternalTabs: [],
    hasPrivateTabs: true,
    openingPage: false,
  }), false);

  // Concurrent tab open in flight
  assert.equal(shouldCloseCobrowserPaneAfterTabClose({
    remainingSharedTabs: [],
    remainingLegacyTabs: [],
    remainingInternalTabs: [],
    hasPrivateTabs: false,
    openingPage: true,
  }), false);
});

test('private last-tab close closes modal only when same conversation has no ordinary tabs', () => {
  assert.equal(shouldCloseCobrowserPaneAfterPrivateTabClose({
    previousConversationId: 'conv-1',
    currentConversationId: 'conv-1',
    previousPrivateCount: 1,
    currentPrivateCount: 0,
    hasOrdinaryTabs: false,
  }), true);

  // Non-last private tab
  assert.equal(shouldCloseCobrowserPaneAfterPrivateTabClose({
    previousConversationId: 'conv-1',
    currentConversationId: 'conv-1',
    previousPrivateCount: 2,
    currentPrivateCount: 1,
    hasOrdinaryTabs: false,
  }), false);

  // Ordinary tabs still open -> fall back to ordinary instead of closing modal
  assert.equal(shouldCloseCobrowserPaneAfterPrivateTabClose({
    previousConversationId: 'conv-1',
    currentConversationId: 'conv-1',
    previousPrivateCount: 1,
    currentPrivateCount: 0,
    hasOrdinaryTabs: true,
  }), false);

  // Conversation switch must never close target conversation modal
  assert.equal(shouldCloseCobrowserPaneAfterPrivateTabClose({
    previousConversationId: 'conv-1',
    currentConversationId: 'conv-2',
    previousPrivateCount: 1,
    currentPrivateCount: 0,
    hasOrdinaryTabs: false,
  }), false);

  // Freshly opened empty modal (0 -> 0) must never auto-close
  assert.equal(shouldCloseCobrowserPaneAfterPrivateTabClose({
    previousConversationId: 'conv-1',
    currentConversationId: 'conv-1',
    previousPrivateCount: 0,
    currentPrivateCount: 0,
    hasOrdinaryTabs: false,
  }), false);
});

test('both browser workspace headers use the minimize action and shared hover style', () => {
  const ordinary = fs.readFileSync(path.join(componentsDir, 'CobrowserPane.jsx'), 'utf8');
  const privatePane = fs.readFileSync(path.join(componentsDir, 'CobrowserPrivatePane.jsx'), 'utf8');
  assert.match(ordinary, /cobrowser-actions">\s*<MinimizeWorkspaceButton onClick=\{onMinimizePane\}/);
  assert.match(privatePane, /cobrowser-actions"><MinimizeWorkspaceButton onClick=\{paneProps.onMinimizePane\}/);

  const Minimize = loadModule(path.join(componentsDir, 'MinimizeWorkspaceButton.jsx')).default;
  let clicks = 0;
  const element = Minimize({ onClick: () => { clicks += 1; } });
  const html = renderToStaticMarkup(element);
  assert.match(html, /class="cowriter-doc-pane-close"/);
  assert.match(html, /aria-label="最小化工作区"/);
  element.props.onClick();
  assert.equal(clicks, 1);
});

test('CobrowserPane wires last-tab close on deleteSharedTabs, closeTabs, closeInternalTabById, and keeps closeSharedInstance open', () => {
  const src = fs.readFileSync(path.join(componentsDir, 'CobrowserPane.jsx'), 'utf8');
  const deleteSharedIdx = src.indexOf('const deleteSharedTabs = useCallback(');
  const requestCloseIdx = src.indexOf('const requestSharedTabClose = useCallback(', deleteSharedIdx);
  const closeInstanceIdx = src.indexOf('const closeSharedInstance = useCallback(', requestCloseIdx);
  const closeInstanceEnd = src.indexOf('}, [session?.server_base_url', closeInstanceIdx);
  const closeInternalIdx = src.indexOf('const closeInternalTabById = useCallback(');
  const closeInternalEnd = src.indexOf('}, [activeInternalTabId', closeInternalIdx);

  assert(deleteSharedIdx > 0 && requestCloseIdx > deleteSharedIdx);
  const deleteSharedBody = src.slice(deleteSharedIdx, requestCloseIdx);
  assert(deleteSharedBody.includes('shouldCloseCobrowserPaneAfterTabClose('));
  assert(deleteSharedBody.includes('onClosePane?.()'));

  const closeInternalBody = src.slice(closeInternalIdx, closeInternalEnd);
  assert(closeInternalBody.includes('shouldCloseCobrowserPaneAfterTabClose('));
  assert(closeInternalBody.includes('onClosePane?.()'));

  // "仅关闭本机" must keep the shared tab chip and never close the browser modal
  const closeInstanceBody = src.slice(closeInstanceIdx, closeInstanceEnd);
  assert(!closeInstanceBody.includes('onClosePane'));
});
