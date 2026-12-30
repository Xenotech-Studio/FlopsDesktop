import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const panelSource = readFileSync(
  new URL('../src/components/ChatConversationPanel.jsx', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

const chatTabSource = readFileSync(
  new URL('../src/components/ChatTab.jsx', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

test('ChatConversationPanel exposes --cowriter-external-tree-width for both wide and narrow left pane', () => {
  assert(
    panelSource.includes('...(leftPaneLayoutActive\n          ? { "--cowriter-external-tree-width": `${cowriterExternalTreeWidth}px` }'),
    'CSS custom property --cowriter-external-tree-width must stay set when left pane is active in narrow mode',
  );
  assert(
    panelSource.includes('onTreeResizeStart={onCowriterInlineTreeResizeStart}'),
    'inline drawer resize handler must be passed to panes',
  );
  const occurrences = panelSource.match(/onTreeResizeStart=\{onCowriterInlineTreeResizeStart\}/g) || [];
  assert.equal(occurrences.length, 3, 'Cowriter, Coplanner, and Cocoder panes all receive onTreeResizeStart');
});

test('Cowriter, Coplanner, and Cocoder drawers all render the resize handle only when open and not dialog', () => {
  const cowriterSidebar = readFileSync(
    new URL('../src/components/CowriterFlowDocTreeSidebar.jsx', import.meta.url),
    'utf8',
  );
  const coplannerSidebar = readFileSync(
    new URL('../src/components/CoplannerProjectTreeSidebar.jsx', import.meta.url),
    'utf8',
  );
  const cocoderPane = readFileSync(
    new URL('../src/cocoder-ui-core/components/CocoderPane.jsx', import.meta.url),
    'utf8',
  );

  for (const [name, src] of [
    ['CowriterFlowDocTreeSidebar', cowriterSidebar],
    ['CoplannerProjectTreeSidebar', coplannerSidebar],
    ['CocoderPane', cocoderPane],
  ]) {
    assert(src.includes('cowriter-flowdoc-tree-drawer-resize-handle'), `${name} renders drawer resize handle`);
    assert(src.includes('role="separator"'), `${name} handle has separator role`);
  }
  assert(cowriterSidebar.includes('open && !isDialog && typeof onResizeStart === "function"'));
  assert(coplannerSidebar.includes('overlay && panelOpen && !isDialog && typeof onResizeStart === "function"'));
  assert(cocoderPane.includes('treeOpen && typeof onTreeResizeStart === "function"'));

  // Inline drawer uses PanelLeftClose + "收起侧边栏", while centered dialog retains X + close semantics
  for (const [name, src] of [
    ['CowriterFlowDocTreeSidebar', cowriterSidebar],
    ['CoplannerProjectTreeSidebar', coplannerSidebar],
  ]) {
    assert(src.includes('<PanelLeftClose size={16} strokeWidth={2} aria-hidden />'), `${name} uses PanelLeftClose for drawer collapse`);
    assert(src.includes('title={isDialog ? "关闭" : "收起侧边栏"}'), `${name} updates drawer title to 收起侧边栏 while keeping dialog 关闭`);
    assert(src.includes('<X size={16} strokeWidth={2} aria-hidden />'), `${name} preserves X icon for centered dialog`);
  }
});

test('wide-tree lock stays stable while dragging inline drawer or external sidebar', () => {
  const bucketStart = panelSource.indexOf('function leftPaneWidthBucket(');
  const bucketEnd = panelSource.indexOf('\n}\n', bucketStart) + 3;
  const wideTreeStart = panelSource.indexOf('  const cowriterWideTreeActive = useMemo(() => {');
  const wideTreeEnd = panelSource.indexOf('  cowriterWideTreeActiveRef.current = cowriterWideTreeActive;', wideTreeStart);
  assert(wideTreeStart >= 0 && wideTreeEnd > wideTreeStart, 'cowriterWideTreeActive memo block must exist');
  const script = `
    ${panelSource.slice(bucketStart, bucketEnd)}
    const leftPaneWidthKind = leftPaneWidthBucket({ chatLayoutMode: "cowriter", cowriterDocKind: "document", cowriterDocWide: false, cocoderActiveGitTab: false, cocoderActiveLensTab: false }) || "";
    ${panelSource.slice(wideTreeStart, wideTreeEnd)}
    cowriterWideTreeActive;
  `;

  // Row width 1280 with treeWidth 160 would normally fit wide tree (160+12+520+40+450 = 1182 <= 1280),
  // but while actively dragging the inline drawer (locked false), wide-tree must NOT flip mid-drag.
  const lockedFalse = vm.runInNewContext(script, {
    useMemo: (fn) => fn(),
    cobrowserVisible: false,
    leftPaneVisible: true,
    bootDocSkeletonVisible: false,
    cowriterExternalTreeResizing: true,
    cowriterWideTreeDragLockRef: { current: false },
    cowriterWideTreeActiveRef: { current: false },
    cowriterFullRowWidthPx: 1280,
    cowriterChatMainLayoutOuterPx: 450,
    cowriterExternalTreeWidth: 160,
    cowriterPaneEffectiveWidthPx: 520,
  });
  assert.equal(lockedFalse, false);

  // Once mouseup clears lock, wide-tree evaluates normally.
  const unlocked = vm.runInNewContext(script, {
    useMemo: (fn) => fn(),
    cobrowserVisible: false,
    leftPaneVisible: true,
    bootDocSkeletonVisible: false,
    cowriterExternalTreeResizing: false,
    cowriterWideTreeDragLockRef: { current: null },
    cowriterWideTreeActiveRef: { current: false },
    cowriterFullRowWidthPx: 1280,
    cowriterChatMainLayoutOuterPx: 450,
    cowriterExternalTreeWidth: 160,
    cowriterPaneEffectiveWidthPx: 520,
  });
  assert.equal(unlocked, true);
});

test('ChatTab attaches top conversation tabs wheel listener via callback ref state and handles delta modes', () => {
  assert(chatTabSource.includes('const [tabsWrapEl, setTabsWrapEl] = useState(null);'));
  assert(chatTabSource.includes('ref={setTabsWrapEl}'));
  assert(chatTabSource.includes('}, [tabsWrapEl]);'));

  const start = chatTabSource.indexOf('    const onWheel = (e) => {');
  const end = chatTabSource.indexOf('    el.addEventListener("wheel", onWheel, { passive: false });', start);
  assert(start >= 0 && end > start, 'production onWheel handler must exist');
  const onWheelSource = chatTabSource.slice(start, end) + '\nonWheel;';

  function runWheel(el, event) {
    let prevented = false;
    const handler = vm.runInNewContext(onWheelSource, { el });
    handler({
      ctrlKey: false,
      deltaX: 0,
      deltaY: 0,
      deltaMode: 0,
      ...event,
      preventDefault() {
        prevented = true;
      },
    });
    return { scrollLeft: el.scrollLeft, prevented };
  }

  // Overflowing: vertical pixel wheel scrolls horizontally and prevents default
  const r1 = runWheel({ scrollWidth: 900, clientWidth: 300, scrollLeft: 10 }, { deltaY: 80 });
  assert.equal(r1.scrollLeft, 90);
  assert.equal(r1.prevented, true);

  // Line mode (physical mouse wheel deltaMode=1): scaled by 16px
  const rLine = runWheel({ scrollWidth: 900, clientWidth: 300, scrollLeft: 0 }, { deltaY: 3, deltaMode: 1 });
  assert.equal(rLine.scrollLeft, 48);
  assert.equal(rLine.prevented, true);

  // Page mode (deltaMode=2): scaled by clientWidth
  const rPage = runWheel({ scrollWidth: 900, clientWidth: 300, scrollLeft: 0 }, { deltaY: 1, deltaMode: 2 });
  assert.equal(rPage.scrollLeft, 300);
  assert.equal(rPage.prevented, true);

  // Horizontal trackpad (|deltaX| > |deltaY|): left to browser native horizontal scroll
  const rHoriz = runWheel({ scrollWidth: 900, clientWidth: 300, scrollLeft: 20 }, { deltaX: 45, deltaY: 5 });
  assert.equal(rHoriz.scrollLeft, 20);
  assert.equal(rHoriz.prevented, false);

  // Pinch-zoom (ctrlKey): untouched
  const rZoom = runWheel({ scrollWidth: 900, clientWidth: 300, scrollLeft: 20 }, { deltaY: 40, ctrlKey: true });
  assert.equal(rZoom.scrollLeft, 20);
  assert.equal(rZoom.prevented, false);

  // No overflow: untouched
  const rNoOverflow = runWheel({ scrollWidth: 300, clientWidth: 300, scrollLeft: 0 }, { deltaY: 80 });
  assert.equal(rNoOverflow.scrollLeft, 0);
  assert.equal(rNoOverflow.prevented, false);
});

test('production tree resize effect cleans up on blur, cancel, buttons=0, visibilitychange, and unmount without listener leaks', () => {
  const effectMarker = '  // 拖拽结束策略：';
  const start = panelSource.indexOf(effectMarker);
  const end = panelSource.indexOf('  useEffect(() => {\n    cowriterPaneWidthRef.current = cowriterPaneWidth;', start);
  assert(start >= 0 && end > start, 'production tree resize effect & start handlers must exist');
  const resizeBlock = panelSource.slice(start, end);

  function createResizeHarness({ initialWidth = 300, savedWidth = initialWidth, wideActive = false } = {}) {
    let width = savedWidth;
    let resizing = false;
    let effectCleanup = null;
    const persisted = [];
    const docListeners = new Map();
    const winListeners = new Map();
    const addMap = (map, type, fn, cap = false) => {
      const k = `${type}:${Boolean(cap)}`;
      if (!map.has(k)) map.set(k, new Set());
      map.get(k).add(fn);
    };
    const remMap = (map, type, fn, cap = false) => {
      const k = `${type}:${Boolean(cap)}`;
      map.get(k)?.delete(fn);
      if (map.get(k)?.size === 0) map.delete(k);
    };
    const emit = (map, type, event = {}, cap = false) => {
      const k = `${type}:${Boolean(cap)}`;
      for (const fn of [...(map.get(k) || [])]) fn(event);
    };

    const doc = {
      hidden: false,
      body: { style: { userSelect: '', cursor: '' } },
      addEventListener: (t, fn, c) => addMap(docListeners, t, fn, c),
      removeEventListener: (t, fn, c) => remMap(docListeners, t, fn, c),
    };
    const win = {
      addEventListener: (t, fn, c) => addMap(winListeners, t, fn, c),
      removeEventListener: (t, fn, c) => remMap(winListeners, t, fn, c),
    };

    const refs = {
      cowriterExternalTreeResizingRef: { current: false },
      cowriterExternalTreeResizeStartX: { current: 0 },
      cowriterExternalTreeResizeStartWidth: { current: 0 },
      cowriterExternalTreeResizeSavedWidthRef: { current: savedWidth },
      cowriterExternalTreeResizeMinWidthRef: { current: 120 },
      cowriterExternalTreeResizeMaxWidthRef: { current: 600 },
      cowriterExternalTreeResizeMovedRef: { current: false },
      cowriterWideTreeDragLockRef: { current: null },
      cowriterWideTreeActiveRef: { current: wideActive },
      savedCowriterExternalTreeWidthRef: { current: savedWidth },
      cowriterExternalTreeWidthRef: { current: initialWidth },
    };

    let effectBody = null;
    const context = {
      ...refs,
      COWRITER_EXTERNAL_TREE_MIN_WIDTH_PX: 120,
      COWRITER_EXTERNAL_TREE_MAX_WIDTH_PX: 600,
      COWRITER_INLINE_TREE_MAX_RATIO: 0.86,
      LS_KEYS: { cowriterExternalTreeWidth: 'layout.cowriter.externalTreeWidth' },
      lsSet: (_k, v) => persisted.push(v),
      document: doc,
      window: win,
      useCallback: (fn) => fn,
      useEffect: (fn) => { effectBody = fn; },
      get cowriterExternalTreeResizing() { return resizing; },
      setSavedCowriterExternalTreeWidth: (next) => { width = next; },
      setCowriterExternalTreeResizing: (next) => {
        if (next === resizing) return;
        resizing = next;
        refs.cowriterExternalTreeResizingRef.current = next;
        if (effectCleanup) {
          const fn = effectCleanup;
          effectCleanup = null;
          fn();
        }
        if (next) {
          effectCleanup = effectBody() || null;
        }
      },
    };

    const handlers = vm.runInNewContext(
      `${resizeBlock}\n({ onCowriterExternalTreeResizeStart, onCowriterInlineTreeResizeStart });`,
      context,
    );

    const makeInlineStartEvent = ({ clientX = 200, button = 0, paneWidth = 500, renderedWidth = width } = {}) => ({
      button,
      clientX,
      preventDefault() {},
      stopPropagation() {},
      currentTarget: {
        closest() {
          return {
            offsetParent: { clientWidth: paneWidth },
            getBoundingClientRect: () => ({ width: renderedWidth }),
          };
        },
      },
    });

    const totalListeners = () => {
      let n = 0;
      for (const s of docListeners.values()) n += s.size;
      for (const s of winListeners.values()) n += s.size;
      return n;
    };

    return {
      handlers,
      makeInlineStartEvent,
      emitDoc: (t, e, c) => emit(docListeners, t, e, c),
      emitWin: (t, e, c) => emit(winListeners, t, e, c),
      unmount: () => {
        if (effectCleanup) {
          const fn = effectCleanup;
          effectCleanup = null;
          fn();
        }
      },
      doc,
      refs,
      persisted,
      totalListeners,
      get width() { return width; },
      get resizing() { return resizing; },
    };
  }

  // 1. Right-click ignored
  const h0 = createResizeHarness({ initialWidth: 300 });
  h0.handlers.onCowriterInlineTreeResizeStart(h0.makeInlineStartEvent({ button: 2 }));
  assert.equal(h0.resizing, false);
  assert.equal(h0.totalListeners(), 0);

  // 2. Normal drag + window mouseup persists & cleans up
  const h1 = createResizeHarness({ initialWidth: 300 });
  h1.handlers.onCowriterInlineTreeResizeStart(h1.makeInlineStartEvent({ clientX: 300, paneWidth: 500, renderedWidth: 300 }));
  assert.equal(h1.resizing, true);
  assert.equal(h1.doc.body.style.cursor, 'col-resize');
  assert.equal(h1.doc.body.style.userSelect, 'none');
  h1.emitDoc('mousemove', { clientX: 360, buttons: 1 });
  assert.equal(h1.width, 360);
  h1.emitWin('mouseup', {}, true);
  assert.equal(h1.resizing, false);
  assert.equal(h1.doc.body.style.cursor, '');
  assert.equal(h1.doc.body.style.userSelect, '');
  assert.equal(h1.refs.cowriterWideTreeDragLockRef.current, null);
  assert.deepEqual(h1.persisted, [360]);
  assert.equal(h1.totalListeners(), 0);

  // 3. Window blur mid-drag (released outside Electron window): persists last dragged width & cleans up
  const h2 = createResizeHarness({ initialWidth: 280 });
  h2.handlers.onCowriterInlineTreeResizeStart(h2.makeInlineStartEvent({ clientX: 280, paneWidth: 500, renderedWidth: 280 }));
  h2.emitDoc('mousemove', { clientX: 330, buttons: 1 });
  h2.emitWin('blur', {});
  assert.equal(h2.resizing, false);
  assert.equal(h2.doc.body.style.cursor, '');
  assert.equal(h2.doc.body.style.userSelect, '');
  assert.deepEqual(h2.persisted, [330]);
  assert.equal(h2.totalListeners(), 0);

  // 4. Window blur WITHOUT movement on clamped drawer (saved 450, rendered 275): does NOT overwrite saved 450
  const h3 = createResizeHarness({ initialWidth: 450 });
  h3.handlers.onCowriterInlineTreeResizeStart(h3.makeInlineStartEvent({ clientX: 275, paneWidth: 320, renderedWidth: 275 }));
  h3.emitWin('blur', {});
  assert.equal(h3.resizing, false);
  assert.equal(h3.width, 450);
  assert.deepEqual(h3.persisted, []);
  assert.equal(h3.totalListeners(), 0);

  // 5. mousemove with buttons=0 (released outside window, cursor re-entered): finishes cleanly & persists last width
  const h4 = createResizeHarness({ initialWidth: 240 });
  h4.handlers.onCowriterInlineTreeResizeStart(h4.makeInlineStartEvent({ clientX: 240, paneWidth: 500, renderedWidth: 240 }));
  h4.emitDoc('mousemove', { clientX: 290, buttons: 1 });
  h4.emitDoc('mousemove', { clientX: 340, buttons: 0 });
  assert.equal(h4.resizing, false);
  assert.equal(h4.width, 290);
  assert.deepEqual(h4.persisted, [290]);
  assert.equal(h4.doc.body.style.cursor, '');
  assert.equal(h4.totalListeners(), 0);

  // 6. Escape mid-drag from clamped 86% drawer (saved 450, rendered 275 -> dragged to 220 -> Esc): restores 450, does NOT persist
  const h5 = createResizeHarness({ initialWidth: 450 });
  h5.handlers.onCowriterInlineTreeResizeStart(h5.makeInlineStartEvent({ clientX: 275, paneWidth: 320, renderedWidth: 275 }));
  h5.emitDoc('mousemove', { clientX: 220, buttons: 1 });
  assert.equal(h5.width, 220);
  let escPrevented = false;
  let escStopped = false;
  h5.emitWin('keydown', { key: 'Escape', preventDefault: () => { escPrevented = true; }, stopPropagation: () => { escStopped = true; } }, true);
  assert.equal(escPrevented, true);
  assert.equal(escStopped, true);
  assert.equal(h5.resizing, false);
  assert.equal(h5.width, 450);
  assert.deepEqual(h5.persisted, []);
  assert.equal(h5.doc.body.style.cursor, '');
  assert.equal(h5.doc.body.style.userSelect, '');
  assert.equal(h5.totalListeners(), 0);

  // 7. visibilitychange hidden & pointercancel clean up
  const h6 = createResizeHarness({ initialWidth: 250 });
  h6.handlers.onCowriterInlineTreeResizeStart(h6.makeInlineStartEvent({ clientX: 250, paneWidth: 500, renderedWidth: 250 }));
  h6.emitDoc('mousemove', { clientX: 310, buttons: 1 });
  h6.doc.hidden = true;
  h6.emitDoc('visibilitychange', {});
  assert.equal(h6.resizing, false);
  assert.deepEqual(h6.persisted, [310]);
  assert.equal(h6.totalListeners(), 0);

  // 8. Unmount mid-drag removes all listeners and resets body styles without leaking
  const h7 = createResizeHarness({ initialWidth: 260 });
  h7.handlers.onCowriterInlineTreeResizeStart(h7.makeInlineStartEvent({ clientX: 260, paneWidth: 500, renderedWidth: 260 }));
  assert.ok(h7.totalListeners() > 0);
  h7.unmount();
  assert.equal(h7.totalListeners(), 0);
  assert.equal(h7.doc.body.style.cursor, '');
  assert.equal(h7.doc.body.style.userSelect, '');
  assert.equal(h7.refs.cowriterExternalTreeResizingRef.current, false);
  assert.equal(h7.refs.cowriterWideTreeDragLockRef.current, null);

  // 9. Escape mid-drag from unset CoCoder default (saved null, rendered 270 -> dragged to 310 -> Esc): restores null, does NOT persist
  const h8 = createResizeHarness({ initialWidth: 270, savedWidth: null });
  h8.handlers.onCowriterInlineTreeResizeStart(h8.makeInlineStartEvent({ clientX: 270, paneWidth: 530, renderedWidth: 270 }));
  h8.emitDoc('mousemove', { clientX: 310, buttons: 1 });
  assert.equal(h8.width, 310);
  h8.emitWin('keydown', { key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} }, true);
  assert.equal(h8.resizing, false);
  assert.equal(h8.width, null);
  assert.deepEqual(h8.persisted, []);
  assert.equal(h8.totalListeners(), 0);
});

test('drawer-only visual polish CSS is strictly scoped to .cowriter-doc-pane > and does not leak to permanent wide-tree sidebar', () => {
  const css = readFileSync(
    new URL('../src/cowriter-desktop.css', import.meta.url),
    'utf8',
  ).replace(/\r\n/g, '\n');

  // Unscoped dark open rule must remain box-shadow: none so .cowriter-external-tree-wrap never inherits a shadow
  assert(
    css.includes('html[data-theme="dark"] .cowriter-flowdoc-tree-panel--open {\n  box-shadow: none;\n}'),
    'unscoped dark --open rule must stay box-shadow: none to avoid overriding .cowriter-external-tree-wrap',
  );
  // Drawer dark elevation & shadow must be scoped under .cowriter-doc-pane >
  assert(
    css.includes('html[data-theme="dark"]\n  .cowriter-doc-pane\n  > .cowriter-flowdoc-tree-panel--open:not(.cowriter-flowdoc-tree-panel--dialog)'),
    'dark drawer open border/shadow must be scoped to .cowriter-doc-pane >',
  );
  assert(
    css.includes('.cowriter-doc-pane\n  > .cowriter-flowdoc-tree-panel:not(.cowriter-flowdoc-tree-panel--dialog)\n  > .cowriter-flowdoc-tree-drawer-resize-handle {'),
    'drawer resize handle CSS must be scoped to .cowriter-doc-pane >',
  );
});

test('external tree top mode-tab vertical alignment with chat status capsules is strictly scoped to .chat-body--cowriter', () => {
  const css = readFileSync(
    new URL('../src/cowriter-desktop.css', import.meta.url),
    'utf8',
  ).replace(/\r\n/g, '\n');

  assert(
    css.includes('.chat-body--cowriter .cowriter-external-tree-wrap .cowriter-flowdoc-tree-panel-header {\n  padding-top: 8.5px;\n}'),
    'split-view external tree header must align its mode tabs vertically with chat status capsules via padding-top: 8.5px',
  );
  // Standalone DocsWorkspace (.cowriter-external-tree-wrap outside .chat-body--cowriter), narrow drawer, and dialog remain at 14px
  assert(
    css.includes('.cowriter-external-tree-wrap .cowriter-flowdoc-tree-panel-header {\n  border-bottom: none;\n  /* 右内边距清 0（精简 wide-tree 水平空间）；保留左 12 作标题/切换器左缩进 */\n  padding: 14px 0 8px 0;\n}'),
    'base .cowriter-external-tree-wrap header must preserve 14px top padding for non-split hosts like DocsWorkspace',
  );
  assert(
    css.includes('.cowriter-doc-pane\n  > .cowriter-flowdoc-tree-panel:not(.cowriter-flowdoc-tree-panel--dialog)\n  .cowriter-flowdoc-tree-panel-header {\n  padding: 14px 12px 10px 16px;'),
    'narrow inline drawer header must keep 14px top padding untouched',
  );
  assert(
    css.includes('.cowriter-flowdoc-tree-panel--dialog .cowriter-flowdoc-tree-panel-header {\n  padding: 14px 12px 10px 20px;'),
    'centered dialog header must keep 14px top padding untouched',
  );
});

test('non-content UI chrome controls disable accidental drag text selection without blanket disabling content areas', () => {
  const appCss = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const cowriterCss = readFileSync(new URL('../src/cowriter-desktop.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const capsulesCss = readFileSync(
    new URL('../src/components/ConversationStatusCapsules.css', import.meta.url),
    'utf8',
  ).replace(/\r\n/g, '\n');

  const blockHasNoSelect = (src, selector) => {
    const idx = src.indexOf(`\n${selector} {`);
    assert(idx >= 0, `expected standalone selector block ${selector}`);
    const end = src.indexOf('}', idx);
    const body = src.slice(idx, end);
    return body.includes('user-select: none;') && body.includes('-webkit-user-select: none;');
  };

  assert(blockHasNoSelect(appCss, '.tabs'), '.tabs must disable drag selection');
  assert(blockHasNoSelect(appCss, '.app-top-bar'), '.app-top-bar must disable drag selection');
  assert(blockHasNoSelect(appCss, '.conversation-bar'), '.conversation-bar must disable drag selection');
  assert(blockHasNoSelect(appCss, '.project-nav-menu'), '.project-nav-menu must disable drag selection');
  assert(blockHasNoSelect(appCss, '.subscription-usage-ring'), '.subscription-usage-ring must disable drag selection');
  assert(
    appCss.includes('.subscription-usage-ring img {') &&
      appCss.includes('-webkit-user-drag: none;'),
    '.subscription-usage-ring img must disable drag & selection',
  );

  assert(blockHasNoSelect(cowriterCss, '.sidebar-mode-switcher'), '.sidebar-mode-switcher must disable drag selection');
  assert(blockHasNoSelect(cowriterCss, '.cowriter-flowdoc-tree-panel-header'), '.cowriter-flowdoc-tree-panel-header must disable drag selection');
  assert(blockHasNoSelect(cowriterCss, '.cowriter-doc-tabs'), '.cowriter-doc-tabs must disable drag selection');
  assert(blockHasNoSelect(cowriterCss, '.cowriter-workspace-expand-capsule'), '.cowriter-workspace-expand-capsule must disable drag selection');
  assert(blockHasNoSelect(capsulesCss, '.conversation-status-capsules'), '.conversation-status-capsules must disable drag selection');

  // Guard against blanket user-select: none on body / root / chat / editor / tree body
  assert(!/^(?:html|body|\*)\s*\{[^}]*user-select:\s*none/m.test(appCss), 'must not apply blanket user-select: none to html/body/*');
  assert(!/\.cowriter-flowdoc-tree-panel-body\s*\{[^}]*user-select:\s*none/.test(cowriterCss), 'must not disable selection on CoWriter directory tree body');
});
