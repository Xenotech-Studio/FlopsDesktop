'use strict';
// Render real React components to strings; no DOM browser, Electron or network.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const React = require('react'), { renderToStaticMarkup } = require('react-dom/server'), babel = require('@babel/core');
const dir = path.join(__dirname, '../src/components');
function load(file) {
  const code = babel.transformSync(fs.readFileSync(path.join(dir, file), 'utf8'), { configFile: false, babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-react'] }).code;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: id => {
    if (id === './MinimizeWorkspaceButton.jsx') return load('MinimizeWorkspaceButton.jsx');
    if (id === './CobrowserDialog') return load('CobrowserDialog.jsx');
    if (id === './CobrowserProxyFailures') return load('CobrowserProxyFailures.jsx');
    if (id === './ModeSwitchIcon') return load('ModeSwitchIcon.jsx');
    if (id === './CobrowserNavigationStatus') return load('CobrowserNavigationStatus.jsx');
    if (id === '../lib/useBrowserAddress') return load('../lib/useBrowserAddress.js');
    if (id === '../lib/useBrowserTabEdgeFade') return load('../lib/useBrowserTabEdgeFade.js');
    if (id === '../../main/cobrowserTabEdgeFade') return require('../main/cobrowserTabEdgeFade');
    if (id === '../../main/cobrowserNavigationProjection') return require('../main/cobrowserNavigationProjection');
    if (id.endsWith('.css')) return {};
    if (id === './LeftPaneLeadControls') return { __esModule: true, default: () => React.createElement('span', { 'data-mode-switcher': true }) };
    if (id.startsWith('../lib/')) return {};
    return require(id);
  }, URL });
  return module.exports;
}
const { default: Pane, PrivateGroupToggle, privateInputUrl, privateTabTitle } = load('CobrowserPrivatePane.jsx');
test('blank private tabs use a neutral title, real pages keep their title or URL', () => {
  assert.equal(privateTabTitle({ url: 'about:blank', title: 'about:blank' }), '无痕标签');
  assert.equal(privateTabTitle({}), '无痕标签');
  assert.equal(privateTabTitle({ url: 'https://example.invalid', title: 'Example' }), 'Example');
  assert.equal(privateTabTitle({ url: 'https://example.invalid', title: 'about:blank' }), 'https://example.invalid');
});
test('private start renders no ordinary collection or suggestion data', () => {
  const sentinel = 'ORDINARY-BOOKMARK-HISTORY-SENTINEL';
  const state = { tabs: [{ id: 'blank', url: 'about:blank' }], active: 'blank', permissions: { requests: [], labels: {} }, bookmarks: [sentinel], history: [sentinel] };
  const html = renderToStaticMarkup(React.createElement(Pane, { group: { state, command() {}, viewportRef: { current: null } }, paneProps: { bookmarks: [sentinel] } }));
  assert(html.includes('cobrowser-private-start')); assert(!html.includes(sentinel));
  assert(html.includes('无痕标签')); assert(!html.includes('about:blank'));
  assert(!html.includes('cowriter-doc-tabs-scroll--overflowing'));
  assert(html.includes('autoComplete="off"')); assert(!html.includes('datalist'));
  assert.equal(privateInputUrl('hello world'), 'https://www.bing.com/search?q=hello%20world');
  assert.equal(privateInputUrl('example.invalid'), 'https://example.invalid');
  assert.equal(privateInputUrl('  '), null);
});
const component = fs.readFileSync(path.join(dir, 'CobrowserPrivatePane.jsx'), 'utf8');
test('private overflow observer measures on mount, resize and removal; disconnects on cleanup', () => {
  const start = component.indexOf('    const scroll = tabsScrollRef.current, track = tabsTrackRef.current;');
  const end = component.indexOf('  }, [state.tabs', start);
  assert(start > 0 && end > start);
  const scroll = { scrollWidth: 318, clientWidth: 318 }, track = {}, values = [], observed = [];
  let resize, disconnected = false;
  const cleanup = vm.runInNewContext(`(() => {${component.slice(start, end)}})()`, {
    tabsScrollRef: { current: scroll }, tabsTrackRef: { current: track }, setTabsOverflowing: v => values.push(v),
    ResizeObserver: class { constructor(fn) { resize = fn; } observe(el) { observed.push(el); } disconnect() { disconnected = true; } },
  });
  assert.deepEqual(values, [false]); assert.deepEqual(observed, [scroll, track]);
  scroll.scrollWidth = 1200; resize(); assert.equal(values.at(-1), true);
  scroll.scrollWidth = 318; resize(); assert.equal(values.at(-1), false);
  scroll.clientWidth = 200; resize(); assert.equal(values.at(-1), true);
  cleanup(); assert(disconnected);
});
const ordinary = fs.readFileSync(path.join(dir, 'CobrowserPane.jsx'), 'utf8').split('function OrdinaryCobrowserPane(')[1];
for (const filename of ['CobrowserPane.jsx','CobrowserPrivatePane.jsx']) {
  test(`${filename}: both end controls are outside the clipping viewport in real JSX`, () => {
    const ast = require('@babel/parser').parse(fs.readFileSync(path.join(dir,filename),'utf8'), {sourceType:'module',plugins:['jsx']});
    const found = new Set();
    function walk(node, parents=[]) {
      if (!node || typeof node !== 'object') return;
      let next=parents;
      if (node.type==='JSXElement') {
        const value=node.openingElement.attributes.find(a=>a.name?.name==='className')?.value;
        const name=value?.value || (value?.expression?.quasis || []).map(q=>q.value.raw).join(' ');
        for(const target of ['cobrowser-lead-controls','browser-tab-new']) if(name.split(/\s+/).includes(target)) {
          assert(parents.includes('cobrowser-tab-rail'));
          assert(!parents.some(p=>p.includes('cowriter-doc-tabs-scroll')));
          found.add(target);
        }
        next=[...parents,name];
      }
      for(const [key,value] of Object.entries(node)) if(key!=='loc') {
        if(Array.isArray(value)) value.forEach(v=>walk(v,next));
        else if(value && typeof value==='object') walk(value,next);
      }
    }
    walk(ast); assert.equal(found.size,2);
  });
}
for (const [branch, selector] of [
  ['private', '.cobrowser-group-host > .cowriter-doc-pane'],
  ['ordinary', '.cobrowser-group-host > .cobrowser-ordinary-branch > .cowriter-doc-pane'],
]) test(`${branch}: wrapped pane explicitly fills group height without the old shell child selector`, () => {
  const postcss = require('postcss');
  const css = postcss.parse(fs.readFileSync(path.join(dir, '../app.css'), 'utf8'));
  let matched = false;
  css.walkRules(rule => {
    if (!rule.selectors.includes(selector)) return;
    const values = Object.fromEntries(rule.nodes.filter(n => n.type === 'decl').map(n => [n.prop, n.value]));
    assert.equal(values.flex, '1 1 0');
    assert.equal(values['min-height'], '0');
    assert.equal(values['min-width'], '0');
    matched = true;
  });
  assert(matched, `missing sizing for ${branch} branch`);
});
test('ordinary dialogs delegate focus and Escape with pane visibility to the shared card', () => {
  assert(ordinary.includes('active={!!paneActive} blocked={!!tabMenu}'));
  const dialog = fs.readFileSync(path.join(dir, 'CobrowserDialog.jsx'), 'utf8');
  assert(dialog.includes('if (!active || blocked) return undefined;'));
  assert(dialog.includes('if (active) (input.current || card.current)?.focus'));
});
test('no private tabs means no switcher; icon has no visible label but is accessible', () => {
  assert.equal(renderToStaticMarkup(React.createElement(PrivateGroupToggle, { available: false })), '');
  for (const selected of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(PrivateGroupToggle, { available: true, selected, command() {} }));
    assert(html.includes('aria-label="当前：')); assert(html.includes('<svg')); assert(!html.includes('>普通浏览<')); assert(!html.includes('>无痕浏览<'));
  }
});
test('private tab branch orders mode switcher, group switcher and tabs; enhanced warning stays visible', () => {
  const state = { selected: true, enhanced: true, tabs: [{ id: 'private-id', title: 'PRIVATE-TITLE', url: 'https://private.invalid' }], active: 'private-id', permissions: { requests: [], labels: {} } };
  const html = renderToStaticMarkup(React.createElement(Pane, { group: { state, command() {}, viewportRef: { current: null } }, paneProps: {},
    toggle: React.createElement(PrivateGroupToggle, { available: true, selected: true, command() {} }) }));
  assert(html.indexOf('data-mode-switcher') < html.indexOf('cobrowser-group-toggle'));
  assert(html.indexOf('cobrowser-group-toggle') < html.indexOf('PRIVATE-TITLE'));
  assert(html.includes('当前不保证 agent 不可见')); assert(html.includes('新建无痕标签'));
  assert(!html.includes('data-cobrowser-tab')); assert(!html.includes('draggable="true"'));
});
for (const mode of ['private-only','mixed','switching']) {
  test(`${mode}: ordinary flat navigation snapshot only contains allTabs`, () => {
    assert.match(ordinary, /keys: allTabs.map\(\(t\) => t.globalId\)/);
    assert(!ordinary.includes('state.tabs')); assert(!ordinary.includes('privateId'));
  });
  test(`${mode}: private UI has no relay, ordinary reducer, drag or reference output`, () => {
    for (const forbidden of ['sendCmd(', 'relayTo(', 'allTabs', 'onInsertRef=', 'onInsertExternalReference=', 'dataTransfer.', 'console.log(', 'localStorage.', 'lsSet(']) {
      // allTabs is mentioned only in the design comment, never as an expression.
      if (forbidden === 'allTabs') assert(!/\ballTabs\s*[.(=]/.test(component));
      else assert(!component.includes(forbidden), forbidden);
    }
  });
  test(`${mode}: UI uses private IPC only, geometry is versioned and unmount only hides`, () => {
    assert(component.includes('window.cobrowserPrivate')); assert(component.includes("action: 'unbind'"));
    assert(component.includes('sequence: ++sequence.current')); assert(!component.includes("action: 'dispose'"));
    assert(!component.includes('flopsCore'));
  });
}
