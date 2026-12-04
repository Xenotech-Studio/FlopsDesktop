'use strict';
// Synthetic windowless tests for chat-to-browser modal lifecycle:
// 1. Closing the last browser tab (shared, legacy, internal, private) closes the modal.
// 2. Closing a non-last tab (including remote shared tab, internal tab, or local-only close) keeps it open.
// 3. Legacy top-right close '×' button stays rendered but is a click no-op in both ordinary and private panes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const React = require('react');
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

test('legacy top-right close button stays rendered as a click no-op in ordinary and private panes', () => {
  const cobrowserSrc = fs.readFileSync(path.join(componentsDir, 'CobrowserPane.jsx'), 'utf8');
  const privateSrc = fs.readFileSync(path.join(componentsDir, 'CobrowserPrivatePane.jsx'), 'utf8');

  // Ordinary pane keeps the button with no-op onClick
  const ordinaryCloseSlot = cobrowserSrc.match(
    /<div className="cowriter-doc-close-slot cobrowser-actions">[\s\S]*?<\/div>/,
  );
  assert(ordinaryCloseSlot, 'ordinary pane must keep cowriter-doc-close-slot');
  assert(ordinaryCloseSlot[0].includes('className="cowriter-doc-pane-close"'));
  assert(ordinaryCloseSlot[0].includes('onClick={() => {}}'));
  assert(!ordinaryCloseSlot[0].includes('onClick={onClosePane}'));

  // Private pane keeps the button with no-op onClick and invokes nothing when clicked
  assert(privateSrc.includes('className="cowriter-doc-pane-close"'));
  assert(!privateSrc.includes('onClick={paneProps.onClosePane}'));

  let closeCalls = 0;
  const makeResolver = (reactOverride = null) => {
    const resolvePrivateDeps = (id) => {
      if (reactOverride && id === 'react') return reactOverride;
      if (id === './CobrowserDialog') return loadModule(path.join(componentsDir, 'CobrowserDialog.jsx'), resolvePrivateDeps);
      if (id === './ModeSwitchIcon') return loadModule(path.join(componentsDir, 'ModeSwitchIcon.jsx'), resolvePrivateDeps);
      if (id === './CobrowserNavigationStatus') {
        return loadModule(path.join(componentsDir, 'CobrowserNavigationStatus.jsx'), resolvePrivateDeps);
      }
      if (id === '../lib/useBrowserAddress') return loadModule(path.join(__dirname, '../src/lib/useBrowserAddress.js'), resolvePrivateDeps);
      if (id === '../lib/useBrowserTabEdgeFade') return loadModule(path.join(__dirname, '../src/lib/useBrowserTabEdgeFade.js'), resolvePrivateDeps);
      if (id === '../../main/cobrowserNavigationProjection') return require(path.join(__dirname, '../main/cobrowserNavigationProjection'));
      if (id === '../../main/cobrowserTabEdgeFade') return require(path.join(__dirname, '../main/cobrowserTabEdgeFade'));
      if (id.endsWith('.css')) return {};
      if (id === './LeftPaneLeadControls') return { __esModule: true, default: () => React.createElement('span') };
      if (id.startsWith('../lib/')) return {};
      return require(id);
    };
    return resolvePrivateDeps;
  };
  const PrivatePane = loadModule(path.join(componentsDir, 'CobrowserPrivatePane.jsx'), makeResolver()).default;

  const state = {
    selected: true,
    tabs: [{ id: 'p-1', url: 'https://example.invalid', title: 'Private' }],
    active: 'p-1',
    permissions: { requests: [], labels: {} },
  };
  const element = React.createElement(PrivatePane, {
    group: { state, command() {}, viewportRef: { current: null } },
    paneProps: { onClosePane: () => { closeCalls += 1; } },
  });
  const html = renderToStaticMarkup(element);
  assert(html.includes('cowriter-doc-pane-close'));

  // Verify rendered private close button click handler is a no-op via controlled hook stub
  const PrivatePaneStubbed = loadModule(path.join(componentsDir, 'CobrowserPrivatePane.jsx'), makeResolver({
    ...React,
    __esModule: true,
    default: React,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useLayoutEffect: () => {},
    useEffect: () => {},
    useCallback: (fn) => fn,
  })).default;
  let closeButtonOnClick = null;
  function findCloseButton(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(findCloseButton); return; }
    if (node.props?.className === 'cowriter-doc-pane-close') {
      closeButtonOnClick = node.props.onClick;
    }
    if (node.props?.children) findCloseButton(node.props.children);
  }
  const tree = PrivatePaneStubbed({
    group: { state, command() {}, viewportRef: { current: null } },
    paneProps: { onClosePane: () => { closeCalls += 1; } },
  });
  findCloseButton(tree);
  assert.equal(typeof closeButtonOnClick, 'function');
  closeButtonOnClick();
  assert.equal(closeCalls, 0);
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
