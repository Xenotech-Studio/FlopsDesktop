'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const load = () => import('../src/lib/commandWheelTabPreview.mjs');

function createFixture({ activeKey = 'A', keys = ['A', 'B', 'C'], mac = true } = {}) {
  const dom = new JSDOM(`<!doctype html>
    <div id="root" class="chat-tab-layout">
      <div class="conversation-tabs">
        ${keys.map((k) => `<button class="conversation-tab${k === activeKey ? ' is-active' : ''}" data-tab-id="${k}">${k}</button>`).join('')}
      </div>
      <div id="chat-body" class="chat-body-main"><div id="msg">hello</div></div>
      <div class="paper-pdfjs-scroll"><canvas id="pdf-canvas"></canvas></div>
      <div class="paper-html-processed-scroll"><p id="paper-p">text</p></div>
      <div class="cobrowser-viewport-wrap"><canvas id="remote-canvas"></canvas></div>
      <div class="react-flow"><div id="rf-node"></div></div>
      <aside class="conv-sidebar"><div id="sidebar-item"></div></aside>
      <div id="modal" role="dialog" aria-modal="true"><button id="modal-btn">x</button></div>
    </div>
    <div id="outside">outside</div>
  `);
  const { window } = dom;
  const { document, KeyboardEvent, WheelEvent, Event } = window;
  const root = document.getElementById('root');
  const msg = document.getElementById('msg');

  let currentActive = activeKey;
  let items = keys.map((key) => ({ key }));
  const previews = [];
  const commits = [];
  let highlightedEl = null;

  const setActive = (key) => {
    currentActive = key;
    document.querySelectorAll('.conversation-tab').forEach((el) => {
      el.classList.toggle('is-active', el.getAttribute('data-tab-id') === key);
    });
  };

  return {
    window,
    document,
    root,
    msg,
    previews,
    commits,
    getActive: () => currentActive,
    setActive,
    setItems: (nextKeys) => { items = nextKeys.map((key) => ({ key })); },
    highlightedTabId: () => document.querySelector('[data-trackpad-preview]')?.getAttribute('data-tab-id') ?? null,
    attach(attachCommandWheelTabPreview) {
      return attachCommandWheelTabPreview({
        view: window,
        mac,
        read: () => ({ activeKey: currentActive, items: [...items], root }),
        preview: (item) => {
          previews.push(item?.key ?? null);
          highlightedEl?.removeAttribute('data-trackpad-preview');
          highlightedEl = item
            ? document.querySelector(`.conversation-tabs [data-tab-id="${item.key}"]`)
            : null;
          if (highlightedEl) highlightedEl.setAttribute('data-trackpad-preview', '');
        },
        commit: (item) => {
          commits.push(item.key);
          setActive(item.key);
        },
      });
    },
    metaDown(extra = {}) {
      const e = new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft', metaKey: true, bubbles: true, cancelable: true, ...extra });
      window.dispatchEvent(e);
      return e;
    },
    metaUp(extra = {}) {
      const e = new KeyboardEvent('keyup', { key: 'Meta', code: 'MetaLeft', metaKey: false, bubbles: true, cancelable: true, ...extra });
      window.dispatchEvent(e);
      return e;
    },
    wheel(target, init = {}) {
      const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, metaKey: true, ...init });
      target.dispatchEvent(e);
      return e;
    },
    keyDown(key, extra = {}) {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
      window.dispatchEvent(e);
      return e;
    },
    blur() { window.dispatchEvent(new Event('blur')); },
    visibilityChange() { document.dispatchEvent(new Event('visibilitychange')); },
    pointerDown(target = msg) { target.dispatchEvent(new Event('pointerdown', { bubbles: true })); },
  };
}

test('non-mac platforms install no listeners and preserve existing wheel behavior', async () => {
  const { attachCommandWheelTabPreview } = await load();
  const f = createFixture({ mac: false });
  const dispose = f.attach(attachCommandWheelTabPreview);
  for (const mods of [{ metaKey: true }, { ctrlKey: true, metaKey: false }, { altKey: true, metaKey: false }]) {
    const ev = f.wheel(f.msg, { deltaY: 120, ...mods });
    assert.equal(ev.defaultPrevented, false);
  }
  assert.equal(f.highlightedTabId(), null);
  assert.deepEqual(f.commits, []);
  dispose();
});

test('macOS Command + mouse wheel steps 1-to-1, highlights active tab on return, and confirms on Command release', async () => {
  const { attachCommandWheelTabPreview } = await load();
  const f = createFixture({ activeKey: 'A', keys: ['A', 'B', 'C'] });
  const dispose = f.attach(attachCommandWheelTabPreview);

  f.metaDown();
  // One slow macOS discrete mouse notch (40px) steps exactly one tab (A -> B);
  // a large 120px notch is capped to one step (B -> C, never skips).
  assert.equal(f.wheel(f.msg, { deltaY: 40 }).defaultPrevented, true);
  assert.equal(f.highlightedTabId(), 'B');
  assert.equal(f.wheel(f.msg, { deltaY: 120 }).defaultPrevented, true);
  assert.equal(f.highlightedTabId(), 'C');
  assert.deepEqual(f.commits, []);

  // Scroll back: C -> B -> A (active tab A MUST also highlight)
  f.wheel(f.msg, { deltaY: -120 });
  assert.equal(f.highlightedTabId(), 'B');
  f.wheel(f.msg, { deltaY: -120 });
  assert.equal(f.highlightedTabId(), 'A');
  assert.equal(f.document.querySelector('[data-tab-id="A"]').classList.contains('is-active'), true);

  // Release Command while on active tab A -> clears highlight, does NOT commit
  f.metaUp();
  assert.equal(f.highlightedTabId(), null);
  assert.deepEqual(f.commits, []);
  assert.deepEqual(f.previews, ['B', 'C', 'B', 'A', null]);

  // Next session: line-mode wheel (deltaMode=1, 1 line or 3 lines = 1 step) -> B -> C -> release Command confirms C
  f.metaDown();
  f.wheel(f.msg, { deltaY: 1, deltaMode: 1 });
  assert.equal(f.highlightedTabId(), 'B');
  f.wheel(f.msg, { deltaY: 3, deltaMode: 1 });
  assert.equal(f.highlightedTabId(), 'C');
  f.metaUp();
  assert.equal(f.highlightedTabId(), null);
  assert.deepEqual(f.commits, ['C']);
  assert.equal(f.getActive(), 'C');

  dispose();
});

test('macOS Command + trackpad vertical and horizontal scroll previews smoothly, clamps at edges, and reverses immediately', async () => {
  const { attachCommandWheelTabPreview } = await load();
  const f = createFixture({ activeKey: 'A', keys: ['A', 'B', 'C', 'D'] });
  const dispose = f.attach(attachCommandWheelTabPreview);

  f.metaDown();
  // 12px is below the 13.3px threshold; 40px of continuous trackpad scroll steps 3 tabs (3x vs 40px baseline)
  for (let i = 0; i < 3; i++) {
    assert.equal(f.wheel(f.msg, { deltaY: 4 }).defaultPrevented, true);
  }
  assert.equal(f.highlightedTabId(), null);

  f.wheel(f.msg, { deltaY: 4 }); // total 16px -> B (rem 2.7)
  assert.equal(f.highlightedTabId(), 'B');

  for (let i = 0; i < 3; i++) f.wheel(f.msg, { deltaX: 4, deltaY: 1 }); // +12px -> C (rem 1.4)
  assert.equal(f.highlightedTabId(), 'C');

  for (let i = 0; i < 3; i++) f.wheel(f.msg, { deltaY: 4 }); // +12px (total 40px) -> D
  assert.equal(f.highlightedTabId(), 'D');

  // Overscrolling past end D clamps at D and reverses immediately on 13.3px+ opposite scroll
  f.wheel(f.msg, { deltaY: 120 });
  f.wheel(f.msg, { deltaY: 120 });
  assert.equal(f.highlightedTabId(), 'D');
  for (let i = 0; i < 4; i++) f.wheel(f.msg, { deltaY: -4 });
  assert.equal(f.highlightedTabId(), 'C');

  f.metaUp();
  assert.deepEqual(f.commits, ['C']);
  assert.equal(f.highlightedTabId(), null);

  // Starting at edge A and scrolling up highlights A immediately once threshold crossed
  f.setActive('A');
  f.metaDown();
  f.wheel(f.msg, { deltaY: -100 });
  assert.equal(f.highlightedTabId(), 'A');
  f.metaUp();
  assert.equal(f.highlightedTabId(), null);
  assert.deepEqual(f.commits, ['C']);

  dispose();
});

test('blur, visibilitychange, pointerdown, another key (e.g. Command+2/Escape/Shift), stale tabs, and dispose cancel without committing', async () => {
  const { attachCommandWheelTabPreview } = await load();
  const cancelCases = [
    ['blur', (f) => f.blur()],
    ['visibilitychange', (f) => f.visibilityChange()],
    ['pointerdown', (f) => f.pointerDown()],
    ['Command+2 chord', (f) => f.keyDown('2', { metaKey: true })],
    ['Command+Escape chord', (f) => f.keyDown('Escape', { metaKey: true })],
    ['Shift modifier added', (f) => f.keyDown('Shift', { metaKey: true, shiftKey: true })],
    ['stale items', (f) => { f.setItems(['A', 'B']); }],
    ['stale activeKey', (f) => { f.setActive('B'); }],
  ];

  for (const [label, cancelFn] of cancelCases) {
    const f = createFixture({ activeKey: 'A', keys: ['A', 'B', 'C'] });
    const dispose = f.attach(attachCommandWheelTabPreview);
    f.metaDown();
    f.wheel(f.msg, { deltaY: 120 });
    assert.equal(f.highlightedTabId(), 'B', label);
    cancelFn(f);
    f.metaUp();
    assert.equal(f.highlightedTabId(), null, `${label} must clear highlight`);
    assert.deepEqual(f.commits, [], `${label} must not commit`);
    dispose();
  }

  const f = createFixture({ activeKey: 'A', keys: ['A', 'B', 'C'] });
  const dispose = f.attach(attachCommandWheelTabPreview);
  f.metaDown();
  f.wheel(f.msg, { deltaY: 120 });
  assert.equal(f.highlightedTabId(), 'B');
  dispose();
  assert.equal(f.highlightedTabId(), null);
  f.metaUp();
  assert.deepEqual(f.commits, []);
});

test('conflicts: Ctrl+wheel, pinch-to-zoom, Command+Shift/Option, excluded zoom surfaces, and local preventDefault are never hijacked', async () => {
  const { attachCommandWheelTabPreview } = await load();
  const f = createFixture({ activeKey: 'A', keys: ['A', 'B', 'C'] });
  const dispose = f.attach(attachCommandWheelTabPreview);

  // 1. Ctrl+wheel (physical Ctrl or trackpad pinch-to-zoom) must NEVER switch tabs
  f.keyDown('Control', { ctrlKey: true });
  const ctrlWheel = f.wheel(f.msg, { deltaY: 120, metaKey: false, ctrlKey: true });
  assert.equal(ctrlWheel.defaultPrevented, false, 'Ctrl+wheel must never trigger Command tab preview');
  assert.equal(f.highlightedTabId(), null);

  // 2. Command+Shift / Command+Alt / Command+Ctrl / Alt / unmodified wheels must NOT trigger
  for (const mods of [
    { metaKey: true, shiftKey: true },
    { metaKey: true, altKey: true },
    { metaKey: true, ctrlKey: true },
    { metaKey: false, altKey: true },
    { metaKey: false },
  ]) {
    assert.equal(f.wheel(f.msg, { deltaY: 120, ...mods }).defaultPrevented, false);
  }
  assert.equal(f.highlightedTabId(), null);

  // 3. Excluded zoom surfaces & modals/sidebar/outside root
  const excludedIds = ['pdf-canvas', 'paper-p', 'remote-canvas', 'rf-node', 'sidebar-item', 'modal-btn', 'outside'];
  f.metaDown();
  for (const id of excludedIds) {
    const target = f.document.getElementById(id);
    const ev = f.wheel(target, { deltaY: 120 });
    assert.equal(ev.defaultPrevented, false, `excluded target #${id} must keep Command+wheel`);
    assert.equal(f.highlightedTabId(), null, `excluded target #${id} must not preview`);
  }

  // 4. Local Command+wheel zoom handler calling preventDefault() in target/bubble wins
  let localZoomCalls = 0;
  const localZoomEl = f.document.createElement('div');
  f.msg.appendChild(localZoomEl);
  localZoomEl.addEventListener('wheel', (e) => {
    if (e.metaKey) {
      localZoomCalls += 1;
      e.preventDefault();
    }
  });
  const localEv = f.wheel(localZoomEl, { deltaY: 120 });
  assert.equal(localZoomCalls, 1);
  assert.equal(localEv.defaultPrevented, true);
  assert.equal(f.highlightedTabId(), null, 'local preventDefault zoom handler must win');

  // 5. Unmodified wheel clears any stale preview without committing
  f.wheel(f.msg, { deltaY: 120 });
  assert.equal(f.highlightedTabId(), 'B');
  const normalWheel = f.wheel(f.msg, { deltaY: 120, metaKey: false });
  assert.equal(normalWheel.defaultPrevented, false);
  assert.equal(f.highlightedTabId(), null);
  f.metaUp();
  assert.deepEqual(f.commits, []);

  dispose();
});

test('original trackpadTabSwipeV1 preference and hook remain untouched, no Ctrl tab preview remains, and preview CSS uses subtle 1.5px muted gray outline on top tabs', () => {
  const hookSrc = fs.readFileSync(path.join(__dirname, '../src/components/useTrackpadTabSwipe.js'), 'utf8');
  assert.match(hookSrc, /lsGet\(LS_KEYS\.trackpadTabSwipeV1,\s*false\)\s*===\s*true/);
  const chatTabSrc = fs.readFileSync(path.join(__dirname, '../src/components/ChatTab.jsx'), 'utf8');
  assert.match(chatTabSrc, /useTrackpadTabSwipe\(/);
  assert.match(chatTabSrc, /useCommandWheelTabPreview\(/);
  assert.doesNotMatch(chatTabSrc, /useCtrlWheelTabPreview/);
  const cssSrc = fs.readFileSync(path.join(__dirname, '../src/components/trackpad-tab-swipe.css'), 'utf8');
  assert.match(cssSrc, /inset\s+0\s+0\s+0\s+1\.5px\s+rgba\(23,\s*23,\s*23,\s*0\.28\)/i);
  assert.match(cssSrc, /inset\s+0\s+0\s+0\s+1\.5px\s+rgba\(255,\s*255,\s*255,\s*0\.34\)/i);
  assert.match(cssSrc, /inset\s+0\s+0\s+0\s+1\.5px\s+rgba\(255,\s*255,\s*255,\s*0\.3\)/i);
  assert.match(cssSrc, /inset\s+0\s+0\s+0\s+1\.5px\s+rgba\(255,\s*255,\s*255,\s*0\.26\)/i);
  assert.doesNotMatch(cssSrc, /--accent-color|#5784ed/i);
});
