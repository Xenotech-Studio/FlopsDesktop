import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { attachCapsuleHorizontalScroll } from '../src/lib/capsuleHorizontalScroll.mjs';

import {
  DEFAULT_SCROLL_VISIBILITY_OPTIONS,
  createReplyRecommendationsScrollController,
} from '../src/lib/replyRecommendationsScrollState.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const babel = require('@babel/core');

function compileComponent(relPath, extraGlobals = {}) {
  const fullPath = path.join(rootDir, relPath);
  const src = fs.readFileSync(fullPath, 'utf8')
    .replace(/^\s*import\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/export\s+default\s+function\s+(\w+)/, 'function $1')
    .replace(/export\s+function\s+(\w+)/g, 'function $1');
  const transformed = babel.transformSync(`${src}\nmodule.exports = { default: ReplyRecommendations, computeVisibleGroupCenterX };`, {
    filename: fullPath,
    presets: [
      ['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }],
      ['@babel/preset-react', { runtime: 'classic' }],
    ],
  });
  const mod = { exports: {} };
  vm.runInNewContext(transformed.code, {
    module: mod,
    exports: mod.exports,
    require,
    attachCapsuleHorizontalScroll,
    ...extraGlobals,
  });
  return mod.exports;
}

test('scroll controller collapses on intentional upward scroll and expands on sufficient downward scroll without hitting bottom', () => {
  const ctrl = createReplyRecommendationsScrollController();
  const scrollHeight = 2000;
  const clientHeight = 600;
  // maxScroll = 1400; start at bottom (scrollTop = 1400)
  ctrl.reset({ scrollTop: 1400, scrollHeight, clientHeight, expanded: true });
  assert.equal(ctrl.collapsed, false);

  let now = 1000;
  ctrl.noteUserGesture(now);

  // Small upward nudge (20px) stays inside near-bottom / below hide threshold
  let res = ctrl.onScroll({ scrollTop: 1380, scrollHeight, clientHeight, now: (now += 16) });
  assert.equal(res.collapsed, false);

  // Another 15px (total 35px away, still < collapseMinAwayPx=36 and < hideUpDistancePx=44)
  res = ctrl.onScroll({ scrollTop: 1365, scrollHeight, clientHeight, now: (now += 16) });
  assert.equal(res.collapsed, false);

  // Continue scrolling up past both collapseMinAwayPx (36) and hideUpDistancePx (44)
  res = ctrl.onScroll({ scrollTop: 1320, scrollHeight, clientHeight, now: (now += 16) });
  assert.equal(res.collapsed, true);
  assert.equal(res.changed, true);

  // Scroll further up into history
  res = ctrl.onScroll({ scrollTop: 700, scrollHeight, clientHeight, now: (now += 300) });
  assert.equal(res.collapsed, true);
  assert.equal(res.changed, false);

  // Small downward jitter (30px < showDownDistancePx=56) MUST NOT expand yet
  res = ctrl.onScroll({ scrollTop: 730, scrollHeight, clientHeight, now: (now += 30) });
  assert.equal(res.collapsed, true);

  // Continue downward another 32px (total 62px >= 56px) while still 638px away from bottom -> expands!
  res = ctrl.onScroll({ scrollTop: 762, scrollHeight, clientHeight, now: (now += 30) });
  assert.equal(res.collapsed, false);
  assert.equal(res.changed, true);
});

test('stream resizes preserve real scroll accumulation, and a new automatic snap supersedes the old gesture', () => {
  const ctrl = createReplyRecommendationsScrollController();
  const sample = (scrollTop, scrollHeight, now) => ({
    scrollTop, scrollHeight, clientHeight: 600, now,
  });
  ctrl.reset(sample(1200, 2200, 0));
  ctrl.noteUserGesture(1000);
  assert.equal(ctrl.onScroll(sample(1175, 2200, 1010)).collapsed, false);
  ctrl.noteGeometryChange(sample(1175, 2300, 1020));
  assert.equal(ctrl.onScroll(sample(1152, 2300, 1040)).collapsed, true);

  ctrl.noteUserGesture(1300);
  assert.equal(ctrl.onScroll(sample(1182, 2300, 1310)).collapsed, true);
  assert.equal(ctrl.onScroll(sample(1202, 2350, 1320)).collapsed, true);
  assert.equal(ctrl.onScroll(sample(1231, 2350, 1340)).collapsed, false);

  ctrl.noteUserGesture(1600);
  ctrl.onScroll(sample(1200, 2350, 1610));
  ctrl.noteProgrammaticScroll(1620);
  assert.equal(ctrl.onScroll(sample(1120, 2350, 1640)).collapsed, false);
  ctrl.noteUserGesture(1650);
  assert.equal(ctrl.onScroll(sample(1070, 2350, 1660)).collapsed, true);
});

test('scroll controller ignores micro-jitter, rubber-band overscroll, programmatic scroll, and streaming/layout geometry changes', () => {
  const ctrl = createReplyRecommendationsScrollController();
  const clientHeight = 600;
  let scrollHeight = 2000;
  let now = 2000;

  ctrl.reset({ scrollTop: 1200, scrollHeight, clientHeight, expanded: true });

  // 1. Sub-pixel / micro-jitter (< 1.5px per step) must never accumulate to collapse
  for (let i = 0; i < 60; i += 1) {
    const res = ctrl.onScroll({
      scrollTop: 1200 - i * 0.8,
      scrollHeight,
      clientHeight,
      now: (now += 16),
    });
    assert.equal(res.collapsed, false);
  }

  // 2. Streaming / layout resize (scrollHeight grows while scrollTop shifts) must NOT collapse
  scrollHeight = 2180;
  let res = ctrl.onScroll({ scrollTop: 1050, scrollHeight, clientHeight, now: (now += 50) });
  assert.equal(res.collapsed, false);

  // 3. Programmatic scroll must NOT collapse
  ctrl.noteProgrammaticScroll(now, 320);
  res = ctrl.onScroll({ scrollTop: 800, scrollHeight, clientHeight, now: (now += 80) });
  assert.equal(res.collapsed, false);

  // 4. Suppressed scroll (loadingOlder / olderScrollRestore / loading) must NOT collapse
  res = ctrl.onScroll({ scrollTop: 600, scrollHeight, clientHeight, now: (now += 400), suppressed: true });
  assert.equal(res.collapsed, false);

  // 5. Real user gesture immediately overrides programmatic guard and collapses cleanly
  ctrl.noteProgrammaticScroll(now, 320);
  ctrl.noteUserGesture((now += 20));
  res = ctrl.onScroll({ scrollTop: 520, scrollHeight, clientHeight, now: (now += 20) });
  assert.equal(res.collapsed, true);

  // 6. Rubber-band overscroll at very top (negative scrollTop bouncing back to 0) must NOT falsely expand
  res = ctrl.onScroll({ scrollTop: 0, scrollHeight, clientHeight, now: (now += 300) });
  assert.equal(res.collapsed, true);
  res = ctrl.onScroll({ scrollTop: -65, scrollHeight, clientHeight, now: (now += 30) });
  assert.equal(res.collapsed, true);
  res = ctrl.onScroll({ scrollTop: 0, scrollHeight, clientHeight, now: (now += 30) });
  assert.equal(res.collapsed, true);

  // 7. Returning near bottom always expands immediately (even within cooldown)
  res = ctrl.onScroll({
    scrollTop: scrollHeight - clientHeight - (DEFAULT_SCROLL_VISIBILITY_OPTIONS.nearBottomExpandPx - 4),
    scrollHeight,
    clientHeight,
    now: (now += 20),
  });
  assert.equal(res.collapsed, false);
  assert.equal(res.changed, true);
});

test('scroll controller respects cooldown and short non-scrollable threads', () => {
  const ctrl = createReplyRecommendationsScrollController();
  let now = 5000;

  // Non-scrollable thread never collapses
  ctrl.reset({ scrollTop: 0, scrollHeight: 580, clientHeight: 600, expanded: true });
  assert.equal(ctrl.onScroll({ scrollTop: 0, scrollHeight: 580, clientHeight: 600, now }).collapsed, false);

  // Cooldown prevents rapid ping-pong right after toggling
  ctrl.reset({ scrollTop: 1000, scrollHeight: 2000, clientHeight: 600, expanded: true });
  ctrl.noteUserGesture(now);
  let res = ctrl.onScroll({ scrollTop: 920, scrollHeight: 2000, clientHeight: 600, now: (now += 16) });
  assert.equal(res.collapsed, true);

  // Immediate big downward scroll within 220ms cooldown stays collapsed (unless near bottom)
  res = ctrl.onScroll({ scrollTop: 1010, scrollHeight: 2000, clientHeight: 600, now: (now += 40) });
  assert.equal(res.collapsed, true);

  // After cooldown passes, continuing downward expands cleanly
  res = ctrl.onScroll({ scrollTop: 1030, scrollHeight: 2000, clientHeight: 600, now: (now += 220) });
  assert.equal(res.collapsed, false);
});

test('ReplyRecommendations keeps options mounted while collapsed, sets accessibility/pointer guards, and blocks clicks until expanded', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const React = require('react');
    const { createRoot } = require('react-dom/client');
    const { act } = React;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;

    const { default: ReplyRecommendations, computeVisibleGroupCenterX } = compileComponent('src/components/ReplyRecommendations.jsx', {
      React,
      useEffect: React.useEffect,
      useLayoutEffect: React.useLayoutEffect,
      useRef: React.useRef,
      useState: React.useState,
      window: dom.window,
      document: dom.window.document,
      setTimeout,
      clearTimeout,
    });

    // Verify computeVisibleGroupCenterX across 1 pill, multiple pills, width changes, and horizontal scroll overflow
    assert.equal(
      computeVisibleGroupCenterX([{ offsetLeft: 8, offsetWidth: 100 }], { scrollLeft: 0, clientWidth: 760 }),
      58,
    );
    assert.equal(
      computeVisibleGroupCenterX(
        [
          { offsetLeft: 8, offsetWidth: 96 },
          { offsetLeft: 108, offsetWidth: 96 },
          { offsetLeft: 208, offsetWidth: 108 },
        ],
        { scrollLeft: 0, clientWidth: 760 },
      ),
      162,
    );
    // Overflowing pills at scrollLeft=0: visible slice is [8, 300] -> center 154
    assert.equal(
      computeVisibleGroupCenterX(
        [
          { offsetLeft: 8, offsetWidth: 140 },
          { offsetLeft: 152, offsetWidth: 140 },
          { offsetLeft: 296, offsetWidth: 140 },
        ],
        { scrollLeft: 0, clientWidth: 300 },
      ),
      154,
    );
    // Overflowing pills scrolled right by 144px: visible slice is [0, 292] -> center 146
    assert.equal(
      computeVisibleGroupCenterX(
        [
          { offsetLeft: 8, offsetWidth: 140 },
          { offsetLeft: 152, offsetWidth: 140 },
          { offsetLeft: 296, offsetWidth: 140 },
        ],
        { scrollLeft: 144, clientWidth: 300 },
      ),
      146,
    );

    const selectedCalls = [];
    const container = dom.window.document.getElementById('root');
    const root = createRoot(container);

    const renderView = (collapsed, selected = null) => act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        options: ['继续排查根因', '给我看修改摘要', '先跑测试验证'],
        selected,
        collapsed,
        onSelect: opt => selectedCalls.push(opt),
      }));
    });

    await renderView(false, null);
    const group = container.querySelector('.reply-recommendations');
    assert.ok(group);
    assert.equal(group.getAttribute('data-scroll-hidden'), 'false');
    assert.equal(group.getAttribute('aria-hidden'), null);
    const buttons = Array.from(group.querySelectorAll('button'));
    assert.equal(buttons.length, 3);
    // Unified container motion: no per-pill stagger custom properties
    assert.equal(buttons[0].style.getPropertyValue('--pill-index'), '');
    assert.equal(buttons[2].style.getPropertyValue('--pill-reverse-index'), '');

    // Focus a button, then collapse -> button stays mounted (no reflow/deletion), blurred, unfocusable, click blocked
    buttons[0].focus();
    assert.equal(dom.window.document.activeElement, buttons[0]);

    await renderView(true, null);
    assert.equal(group.getAttribute('data-scroll-hidden'), 'true');
    assert.equal(group.getAttribute('aria-hidden'), 'true');
    assert.equal(group.querySelectorAll('button').length, 3);
    assert.equal(buttons[0].getAttribute('tabindex'), '-1');
    assert.notEqual(dom.window.document.activeElement, buttons[0]);

    await act(async () => {
      buttons[0].click();
    });
    assert.deepEqual(selectedCalls, []);

    // Expand again (e.g., downward scroll or Tab preview) -> clickable and aria-pressed synced
    await renderView(false, '继续排查根因');
    assert.equal(group.getAttribute('data-scroll-hidden'), 'false');
    assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
    assert.equal(buttons[0].getAttribute('tabindex'), null);

    await act(async () => {
      buttons[0].click();
    });
    assert.deepEqual(selectedCalls, ['继续排查根因']);

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('useReplyRecommendations continuously reconciles long generations (>7 polls), recovers from lost terminal SSE notifications on ready/cancel, and clears immediately on error', async () => {
  const fullPath = path.join(rootDir, 'src/lib/useReplyRecommendations.js');
  const src = fs.readFileSync(fullPath, 'utf8')
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/export\s+function\s+useReplyRecommendations/, 'function useReplyRecommendations');
  const transformed = babel.transformSync(`${src}\nmodule.exports = { useReplyRecommendations };`, {
    filename: fullPath,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  });

  async function runScenario(loadSequence) {
    let state = null;
    let effectFn = null;
    let cleanupFn = null;
    let nextTimerId = 1;
    const timers = new Map();
    const listeners = new Map();

    const fakeWindow = {
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(fn);
      },
      removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    };
    const fakeDocument = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };
    const mod = { exports: {} };
    vm.runInNewContext(transformed.code, {
      module: mod,
      exports: mod.exports,
      require,
      useState: init => [state, v => { state = typeof v === 'function' ? v(state) : v; }],
      useEffect: fn => { effectFn = fn; },
      hasReplyUpdateEvents: () => true,
      window: fakeWindow,
      document: fakeDocument,
      navigator: { onLine: true },
      AbortController,
      setTimeout: (fn, delay) => {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: id => { timers.delete(id); },
      Date,
    });

    let callIdx = 0;
    const load = async () => {
      const step = loadSequence[Math.min(callIdx, loadSequence.length - 1)];
      callIdx += 1;
      if (step instanceof Error) throw step;
      return step;
    };
    const refreshKey = {};
    const readHook = () => mod.exports.useReplyRecommendations({
      conversationId: 'c-long',
      assistantMessageId: 'm-long',
      runId: 'r-long',
      enabled: true,
      load,
      refreshKey,
    });

    readHook();
    cleanupFn = effectFn();

    const stepNextTimer = async () => {
      const first = timers.entries().next().value;
      assert.ok(first, 'expected scheduled reconciliation timer');
      const [id, { fn, delay }] = first;
      timers.delete(id);
      await fn();
      return delay;
    };

    return { readHook, stepNextTimer, timerCount: () => timers.size, cleanup: () => cleanupFn?.(), calls: () => callIdx };
  }

  const generatingPayload = {
    status: 'generating',
    conversation_id: 'c-long',
    run_id: 'r-long',
    assistant_msg_id: 'm-long',
    message_version: 0,
  };
  const readyPayload = {
    conversation_id: 'c-long',
    run_id: 'r-long',
    assistant_msg_id: 'm-long',
    message_version: 0,
    persistent: true,
    expires_at: null,
    options: ['长生成完成建议'],
  };

  // 1. Long generation (11 generating polls > old 7-poll cap) + lost terminal SSE -> recovers to ready options!
  const s1 = await runScenario([
    ...Array.from({ length: 11 }, () => generatingPayload),
    readyPayload,
  ]);
  for (let i = 0; i < 11; i += 1) {
    await s1.stepNextTimer();
    assert.equal(s1.readHook()?.status, 'generating');
    assert.equal(s1.timerCount(), 1);
  }
  await s1.stepNextTimer();
  assert.deepEqual(s1.readHook()?.options, ['长生成完成建议']);
  assert.equal(s1.timerCount(), 0);
  s1.cleanup();

  // 2. Long generation (10 polls) then cancelled/failed (null) with lost terminal SSE -> clears & stops!
  const s2 = await runScenario([
    ...Array.from({ length: 10 }, () => generatingPayload),
    null,
  ]);
  for (let i = 0; i < 10; i += 1) {
    await s2.stepNextTimer();
    assert.equal(s2.readHook()?.status, 'generating');
  }
  await s2.stepNextTimer();
  assert.equal(s2.readHook(), null);
  assert.equal(s2.timerCount(), 0);
  s2.cleanup();

  // 3. Network error during generating -> fails closed immediately (no fake placeholder on unknown state)
  const s3 = await runScenario([
    generatingPayload,
    generatingPayload,
    new Error('network blip'),
  ]);
  await s3.stepNextTimer();
  assert.equal(s3.readHook()?.status, 'generating');
  await s3.stepNextTimer();
  assert.equal(s3.readHook()?.status, 'generating');
  await s3.stepNextTimer();
  assert.equal(s3.readHook(), null);
  s3.cleanup();
});

test('watchProtectedReplies continuously reconciles long protected generations (>7 polls), recovers from lost terminal SSE, and invalidates immediately on error', async () => {
  const fullPath = path.join(rootDir, 'src/lib/watchProtectedReplies.js');
  const src = fs.readFileSync(fullPath, 'utf8')
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/export\s+function\s+watchProtectedReplies/, 'function watchProtectedReplies');
  const transformed = babel.transformSync(`${src}\nmodule.exports = { watchProtectedReplies };`, {
    filename: fullPath,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  });

  let nextTimerId = 1;
  const timers = new Map();
  const mod = { exports: {} };
  vm.runInNewContext(transformed.code, {
    module: mod,
    exports: mod.exports,
    require,
    subscribeAppForeground: () => () => {},
    window: { addEventListener() {}, removeEventListener() {} },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    navigator: { onLine: true },
    AbortController,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
  });

  // 10 consecutive generating snapshots (past old 7-poll cap), then null (cancelled/failed + lost SSE)
  let calls = 0;
  let latest = null;
  let invalidations = 0;
  const watcher = mod.exports.watchProtectedReplies({
    conversationId: 'c-prot-long',
    load: async () => {
      calls += 1;
      if (calls <= 10) return { eligible: true, offer: null, generating: true, messages: [] };
      if (calls === 11) return { eligible: true, offer: null, messages: [] };
      throw new Error('transient');
    },
    update: snap => { latest = snap; },
    invalidate: () => { invalidations += 1; latest = null; },
  });

  for (let i = 0; i < 10; i += 1) {
    const first = timers.entries().next().value;
    assert.ok(first, `expected timer at poll ${i + 1}`);
    timers.delete(first[0]);
    await first[1].fn();
    assert.equal(latest?.generating, true);
  }
  // 11th poll returns settled empty (no SSE received) -> clears generating and stops scheduling!
  const last = timers.entries().next().value;
  assert.ok(last);
  timers.delete(last[0]);
  await last[1].fn();
  assert.equal(latest?.generating, undefined);
  assert.equal(timers.size, 0);

  // Subsequent error triggers immediate invalidation (fail-closed)
  watcher.refresh();
  const errTimer = timers.entries().next().value;
  timers.delete(errTimer[0]);
  await errTimer[1].fn();
  assert.equal(invalidations, 1);
  assert.equal(latest, null);
  watcher.stop();
});

test('ReplyRecommendations renders 3-dot generating placeholder only when generating=true without options, swaps in-place to real pills, and clears cleanly', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const React = require('react');
    const { createRoot } = require('react-dom/client');
    const { act } = React;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;

    const { default: ReplyRecommendations } = compileComponent('src/components/ReplyRecommendations.jsx', {
      React,
      useEffect: React.useEffect,
      useLayoutEffect: React.useLayoutEffect,
      useRef: React.useRef,
      useState: React.useState,
      window: dom.window,
      document: dom.window.document,
      setTimeout,
      clearTimeout,
    });

    const container = dom.window.document.getElementById('root');
    const root = createRoot(container);

    // 1. Idle (no options, generating=false) -> renders nothing
    await act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        options: null,
        generating: false,
        onSelect: () => {},
      }));
    });
    assert.equal(container.querySelector('.reply-recommendations'), null);

    // 2. Confirmed generating -> renders single placeholder pill with 3 dots, zero clickable buttons
    await act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        options: null,
        generating: true,
        collapsed: false,
        onSelect: () => {},
      }));
    });
    const group = container.querySelector('.reply-recommendations');
    assert.ok(group);
    assert.equal(group.getAttribute('data-generating'), 'true');
    assert.equal(group.getAttribute('data-scroll-hidden'), 'false');
    assert.equal(group.querySelectorAll('button').length, 0);
    const placeholder = group.querySelector('.reply-recommendations__option--placeholder');
    assert.ok(placeholder);
    assert.equal(placeholder.getAttribute('role'), 'status');
    assert.equal(placeholder.querySelectorAll('.reply-recommendations__dot').length, 3);

    // 3. Scroll collapse works on placeholder too
    await act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        options: null,
        generating: true,
        collapsed: true,
        onSelect: () => {},
      }));
    });
    assert.equal(container.querySelector('.reply-recommendations').getAttribute('data-scroll-hidden'), 'true');

    // 4. Generation completes -> swaps in-place to real option buttons, placeholder gone
    await act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        options: ['继续排查', '查看摘要'],
        generating: false,
        collapsed: false,
        onSelect: () => {},
      }));
    });
    const settledGroup = container.querySelector('.reply-recommendations');
    assert.ok(settledGroup);
    assert.equal(settledGroup.getAttribute('data-generating'), 'false');
    assert.equal(settledGroup.querySelector('.reply-recommendations__option--placeholder'), null);
    assert.equal(settledGroup.querySelectorAll('button.reply-recommendations__option').length, 2);

    // 5. Failure / end without options -> disappears completely
    await act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        options: null,
        generating: false,
        collapsed: false,
        onSelect: () => {},
      }));
    });
    assert.equal(container.querySelector('.reply-recommendations'), null);

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    get now() { return now; },
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    pendingCount() {
      return tasks.size;
    },
    async advanceBy(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of tasks.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        tasks.delete(earliest.id);
        now = earliest.entry.at;
        earliest.entry.fn();
        // Flush microtask queue so async handlers & finally blocks settle before next timer
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      }
      now = target;
    },
  };
}

test('useReplyRecommendations fake-clock: never-resolving status fetch times out and clears generating, stale late response cannot overwrite, transient hang recovers for long run and cancel', async () => {
  const fullPath = path.join(rootDir, 'src/lib/useReplyRecommendations.js');
  const src = fs.readFileSync(fullPath, 'utf8')
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/export\s+function\s+useReplyRecommendations/, 'function useReplyRecommendations');
  const transformed = babel.transformSync(`${src}\nmodule.exports = { useReplyRecommendations };`, {
    filename: fullPath,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  });

  const clock = createFakeClock();
  let state = null;
  let effectFn = null;
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    dispatch(name, event) {
      for (const fn of [...(listeners.get(name) || [])]) fn(event);
    },
  };
  const fakeDocument = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  const mod = { exports: {} };
  const FakeDate = { now: () => clock.now };
  vm.runInNewContext(transformed.code, {
    module: mod,
    exports: mod.exports,
    require,
    useState: init => [state, v => { state = typeof v === 'function' ? v(state) : v; }],
    useEffect: fn => { effectFn = fn; },
    hasReplyUpdateEvents: () => true,
    window: fakeWindow,
    document: fakeDocument,
    navigator: { onLine: true },
    AbortController,
    setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
    clearTimeout: id => clock.clearTimeout(id),
    Date: FakeDate,
  });

  const generatingPayload = {
    status: 'generating',
    conversation_id: 'c-hang',
    run_id: 'r-hang',
    assistant_msg_id: 'm-hang',
    message_version: 0,
  };
  const readyPayload = {
    conversation_id: 'c-hang',
    run_id: 'r-hang',
    assistant_msg_id: 'm-hang',
    message_version: 0,
    persistent: true,
    expires_at: null,
    options: ['挂起恢复后的真实建议'],
  };

  let callNum = 0;
  let resolveHungCall = null;
  let hungSignal = null;
  const load = async (_cid, signal) => {
    callNum += 1;
    if (callNum === 1) return generatingPayload;
    if (callNum === 2) {
      // Simulate permanently hung fetch that ignores AbortSignal
      hungSignal = signal;
      return new Promise(resolve => { resolveHungCall = resolve; });
    }
    if (callNum <= 11) return generatingPayload; // Recover + long generation (9 more cycles = >35s)
    if (callNum === 12) return readyPayload; // Ready with lost terminal SSE
    return null; // Cancelled/ended later
  };

  const refreshKey = {};
  const readHook = () => mod.exports.useReplyRecommendations({
    conversationId: 'c-hang',
    assistantMessageId: 'm-hang',
    runId: 'r-hang',
    enabled: true,
    load,
    refreshKey,
    requestTimeoutMs: 8000,
  });

  readHook();
  const cleanup = effectFn();

  // 1. Initial poll at 40ms -> generating shown
  await clock.advanceBy(40);
  assert.equal(callNum, 1);
  assert.equal(readHook()?.status, 'generating');

  // 2. Reconciliation poll at +1200ms hangs forever -> stays generating until per-request 8000ms timeout
  await clock.advanceBy(1200);
  assert.equal(callNum, 2);
  assert.equal(hungSignal.aborted, false);
  await clock.advanceBy(7999);
  assert.equal(readHook()?.status, 'generating');

  // 3. At +8000ms: single query times out, signal aborted, placeholder IMMEDIATELY cleared (fail closed!)
  await clock.advanceBy(1);
  assert.equal(hungSignal.aborted, true);
  assert.equal(readHook(), null);

  // 4. Retry at +40ms succeeds -> recovers generating, then continues >35s (9 cycles) with NO hard timeout!
  await clock.advanceBy(40);
  assert.equal(callNum, 3);
  assert.equal(readHook()?.status, 'generating');

  for (let i = 0; i < 8; i += 1) {
    await clock.advanceBy(4000);
    assert.equal(readHook()?.status, 'generating');
  }
  assert.equal(callNum, 11);

  // 5. Next reconciliation poll returns ready options (even with lost terminal SSE) -> swaps cleanly!
  await clock.advanceBy(4000);
  assert.equal(callNum, 12);
  assert.deepEqual(readHook()?.options, ['挂起恢复后的真实建议']);
  assert.equal(clock.pendingCount(), 0);

  // 6. Late resolution of the old hung call #2 with stale generatingPayload MUST NOT overwrite ready options!
  resolveHungCall(generatingPayload);
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(readHook()?.options, ['挂起恢复后的真实建议']);

  // 7. Subsequent cancel/clear event (flopsReplyUpdate -> null) clears cleanly
  fakeWindow.dispatch('flopsReplyUpdate', { detail: { conversationId: 'c-hang', protected: false } });
  await clock.advanceBy(40);
  assert.equal(callNum, 13);
  assert.equal(readHook(), null);

  cleanup();
});

test('watchProtectedReplies fake-clock: never-resolving snapshot times out & invalidates, stale late response ignored, cancellation/run-start unblocks hung request', async () => {
  const fullPath = path.join(rootDir, 'src/lib/watchProtectedReplies.js');
  const src = fs.readFileSync(fullPath, 'utf8')
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/export\s+function\s+watchProtectedReplies/, 'function watchProtectedReplies');
  const transformed = babel.transformSync(`${src}\nmodule.exports = { watchProtectedReplies };`, {
    filename: fullPath,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  });

  const clock = createFakeClock();
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    dispatch(name, event) {
      for (const fn of [...(listeners.get(name) || [])]) fn(event);
    },
  };
  const mod = { exports: {} };
  vm.runInNewContext(transformed.code, {
    module: mod,
    exports: mod.exports,
    require,
    subscribeAppForeground: () => () => {},
    window: fakeWindow,
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    navigator: { onLine: true },
    AbortController,
    setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
    clearTimeout: id => clock.clearTimeout(id),
  });

  let calls = 0;
  let resolveHung1 = null;
  let signalHung1 = null;
  let resolveHung2 = null;
  let signalHung2 = null;
  let latest = null;
  let invalidations = [];

  const watcher = mod.exports.watchProtectedReplies({
    conversationId: 'c-prot-hang',
    requestTimeoutMs: 8000,
    load: async signal => {
      calls += 1;
      if (calls === 1) {
        return {
          eligible: true,
          offer: null,
          generating: true,
          messages: [{ turn_id: 't1', role: 'assistant', text: '已授权历史消息' }],
        };
      }
      if (calls === 2) {
        signalHung1 = signal;
        return new Promise(resolve => { resolveHung1 = resolve; });
      }
      if (calls <= 10) {
        return {
          eligible: true,
          offer: null,
          generating: true,
          messages: [{ turn_id: 't1', role: 'assistant', text: '已授权历史消息' }],
        };
      }
      if (calls === 11) {
        return {
          eligible: true,
          offer: { options: ['受保护恢复建议'] },
          messages: [{ turn_id: 't1', role: 'assistant', text: '已授权历史消息' }],
        };
      }
      if (calls === 12) {
        signalHung2 = signal;
        return new Promise(resolve => { resolveHung2 = resolve; });
      }
      return { eligible: true, offer: null, messages: [] };
    },
    update: snap => { latest = snap; },
    invalidate: offerOnly => {
      invalidations.push(Boolean(offerOnly));
      latest = offerOnly && latest ? { ...latest, offer: null, generating: false } : null;
    },
  });

  // 1. Initial load at 40ms -> generating: true + authorized history shown
  await clock.advanceBy(40);
  assert.equal(calls, 1);
  assert.equal(latest?.generating, true);
  assert.equal(latest?.messages?.length, 1);

  // 2. Reconciliation at +1200ms hangs forever -> at +8000ms aborts & calls invalidate(true):
  //    clears generating/offer while PRESERVING already-authorized displayed history!
  await clock.advanceBy(1200);
  assert.equal(calls, 2);
  assert.equal(signalHung1.aborted, false);
  await clock.advanceBy(8000);
  assert.equal(signalHung1.aborted, true);
  assert.deepEqual(invalidations, [true]);
  assert.equal(latest?.generating, false);
  assert.equal(latest?.offer, null);
  assert.equal(latest?.messages?.length, 1);

  // 3. Retry at +500ms recovers generating, continues 8 more cycles (>30s, no hard timeout!), then gets offer
  await clock.advanceBy(500);
  assert.equal(calls, 3);
  assert.equal(latest?.generating, true);
  for (let i = 0; i < 7; i += 1) {
    await clock.advanceBy(4000);
    assert.equal(latest?.generating, true);
  }
  assert.equal(calls, 10);
  await clock.advanceBy(4000);
  assert.equal(calls, 11);
  assert.deepEqual(latest?.offer?.options, ['受保护恢复建议']);
  assert.equal(clock.pendingCount(), 0);

  // 4. Stale late resolution of hung call #2 with generating: true MUST NOT overwrite ready offer!
  resolveHung1({ eligible: true, offer: null, generating: true, messages: [] });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(latest?.offer?.options, ['受保护恢复建议']);

  // 5. Trigger a fresh hung request (#12), then simulate new run starting (cancel/clear) mid-hang ->
  //    MUST abort hung #12 immediately and NOT block subsequent #13 when run finishes!
  watcher.refresh();
  await clock.advanceBy(40);
  assert.equal(calls, 12);
  assert.equal(signalHung2.aborted, false);

  fakeWindow.dispatch('flopsInboxConversationRun', {
    detail: { conversationId: 'c-prot-hang', running: true, runId: 'run-new' },
  });
  assert.equal(signalHung2.aborted, true);
  assert.equal(latest, null);

  // When new run finishes (running: false) -> immediately unblocked & loads #13!
  fakeWindow.dispatch('flopsInboxConversationRun', {
    detail: { conversationId: 'c-prot-hang', running: false, runId: 'run-new' },
  });
  await clock.advanceBy(40);
  assert.equal(calls, 13);
  assert.equal(latest?.generating, undefined);

  // Late resolution of aborted #12 MUST NOT overwrite #13!
  resolveHung2({ eligible: true, offer: null, generating: true, messages: [] });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(latest?.generating, undefined);

  watcher.stop();
});

test('ProtectedReplyThread contrast: transient snapshot timeout preserves authorized history while clearing offer/generating, whereas revocation, account switch, non-timeout failure, offline, and server invalidation clear history immediately', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevCustomEvent = globalThis.CustomEvent;
  const prevEvent = globalThis.Event;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  const clock = createFakeClock();
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.Event = dom.window.Event;

  try {
    const React = require('react');
    const { createRoot } = require('react-dom/client');
    const { act } = React;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;

    const watchPath = path.join(rootDir, 'src/lib/watchProtectedReplies.js');
    const watchSrc = fs.readFileSync(watchPath, 'utf8')
      .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
      .replace(/export\s+function\s+watchProtectedReplies/, 'function watchProtectedReplies');
    const watchCompiled = babel.transformSync(`${watchSrc}\nmodule.exports = { watchProtectedReplies };`, {
      filename: watchPath,
      presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    });
    const watchMod = { exports: {} };
    vm.runInNewContext(watchCompiled.code, {
      module: watchMod,
      exports: watchMod.exports,
      require,
      subscribeAppForeground: () => () => {},
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      AbortController,
      setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
      clearTimeout: id => clock.clearTimeout(id),
    });

    const threadPath = path.join(rootDir, 'src/components/ProtectedReplyThread.jsx');
    const threadSrc = fs.readFileSync(threadPath, 'utf8')
      .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '')
      .replace(/export\s+default\s+function\s+ProtectedReplyThread/, 'function ProtectedReplyThread');
    const threadCompiled = babel.transformSync(`${threadSrc}\nmodule.exports = ProtectedReplyThread;`, {
      filename: threadPath,
      presets: [
        ['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }],
        ['@babel/preset-react', { runtime: 'classic' }],
      ],
    });
    const threadMod = { exports: {} };
    vm.runInNewContext(threadCompiled.code, {
      module: threadMod,
      exports: threadMod.exports,
      require,
      React,
      useEffect: React.useEffect,
      useLayoutEffect: React.useLayoutEffect,
      useState: React.useState,
      watchProtectedReplies: opts => watchMod.exports.watchProtectedReplies({ ...opts, requestTimeoutMs: 8000 }),
      AbortController,
      Date,
      setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
      clearTimeout: id => clock.clearTimeout(id),
    });
    const ProtectedReplyThread = threadMod.exports;

    const container = dom.window.document.getElementById('root');
    const root = createRoot(container);
    let latestOfferState = null;
    let latestResumeHistory = null;
    let mode = 'authorized_generating';
    const authorizedHistory = [{ turn_id: 'turn-1', role: 'assistant', text: '已授权受保护历史正文' }];
    const validOffer = {
      scope: { account_id: 'acct-1', conversation_id: 'conv-1', source_run_id: 'run-1' },
      options_id: 'run-1',
      persistent: true,
      expires_at: null,
      options: ['受保护建议A'],
    };

    const nativeReply = async () => {
      if (mode === 'authorized_generating') {
        return { eligible: true, offer: null, generating: true, messages: authorizedHistory };
      }
      if (mode === 'authorized_offer') {
        return { eligible: true, offer: validOffer, messages: authorizedHistory };
      }
      if (mode === 'hang') {
        return new Promise(() => {});
      }
      if (mode === 'error') {
        throw new Error('403 forbidden or decrypt error');
      }
      if (mode === 'ineligible') {
        return { eligible: false, offer: null, messages: [] };
      }
      return { eligible: true, offer: null, messages: [] };
    };

    const mountThread = async (props = {}) => act(async () => {
      root.render(React.createElement(ProtectedReplyThread, {
        conversationId: 'conv-1',
        enabled: true,
        nativeReply,
        accountId: 'acct-1',
        resumeAccount: 'acct-1',
        onResumeHistory: info => { latestResumeHistory = info; },
        onOfferChange: next => { latestOfferState = next; },
        ...props,
      }));
    });

    const historyText = () => container.querySelector('section[aria-label="受保护的对话内容"]')?.textContent || '';

    // 1. Initial authorized load with history + generating=true
    await mountThread();
    await act(async () => { await clock.advanceBy(40); });
    assert.ok(historyText().includes('已授权受保护历史正文'));
    assert.equal(latestOfferState?.generating, true);

    // 2. Transient timeout on next reconciliation: generating & offer cleared, history PRESERVED (no flicker!)
    mode = 'hang';
    await act(async () => { await clock.advanceBy(1200 + 8000); });
    assert.ok(historyText().includes('已授权受保护历史正文'), 'transient timeout must preserve displayed authorized history');
    assert.equal(latestOfferState, null, 'transient timeout must clear generating/untrusted offer');
    assert.equal(latestResumeHistory?.safe, false, 'transient timeout must not claim empty history');

    // 3. Recovery on retry: offer appears seamlessly without history ever disappearing
    mode = 'authorized_offer';
    await act(async () => { await clock.advanceBy(500); });
    assert.ok(historyText().includes('已授权受保护历史正文'));
    assert.deepEqual(latestOfferState?.offer?.options, ['受保护建议A']);

    // 4. Contrast: transient timeout while showing offer clears untrusted offer, preserves history
    mode = 'hang';
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('flopsReplyUpdate', {
        detail: { conversationId: 'conv-1', protected: true },
      }));
      await clock.advanceBy(40 + 8000);
    });
    assert.ok(historyText().includes('已授权受保护历史正文'));
    assert.equal(latestOfferState, null);

    // Restore authorized offer before testing security-clearing contrast paths
    mode = 'authorized_offer';
    await act(async () => { await clock.advanceBy(500); });
    assert.ok(historyText().includes('已授权受保护历史正文'));
    assert.deepEqual(latestOfferState?.offer?.options, ['受保护建议A']);

    // 5. Contrast A: Explicit revocation event (flopsReplyAuthorizationChanged) -> MUST clear history immediately!
    mode = 'ineligible';
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('flopsReplyAuthorizationChanged', {
        detail: { conversationId: 'conv-1' },
      }));
    });
    assert.equal(historyText(), '', 'explicit revocation must wipe displayed history immediately');
    assert.equal(latestOfferState, null);

    // Restore authorized state
    mode = 'authorized_offer';
    await act(async () => { await clock.advanceBy(40); });
    assert.ok(historyText().includes('已授权受保护历史正文'));

    // 6. Contrast B: Non-timeout error (server/auth/decrypt rejection) -> MUST clear history immediately!
    mode = 'error';
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('flopsReplyUpdate', {
        detail: { conversationId: 'conv-1', protected: true },
      }));
      await clock.advanceBy(40);
    });
    assert.equal(historyText(), '', 'non-timeout failure must wipe displayed history immediately');
    assert.equal(latestOfferState, null);

    // Restore authorized state
    mode = 'authorized_offer';
    await act(async () => { await clock.advanceBy(500); });
    assert.ok(historyText().includes('已授权受保护历史正文'));

    // 7. Contrast C: Disconnect/offline -> MUST clear history immediately!
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('flopsInboxDisconnected'));
    });
    assert.equal(historyText(), '', 'disconnect must wipe displayed history immediately');
    assert.equal(latestOfferState, null);

    // Reconnect restores authorized state
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('flopsInboxReconnected'));
      await clock.advanceBy(40);
    });
    assert.ok(historyText().includes('已授权受保护历史正文'));

    // 8. Contrast D: Account switch (accountId changes) -> MUST clear history immediately!
    mode = 'hang';
    await mountThread({ accountId: 'acct-2', resumeAccount: 'acct-2' });
    assert.equal(historyText(), '', 'account switch must wipe previous account history immediately');
    assert.equal(latestOfferState, null);

    // Restore on acct-2, then Contrast E: Server returns ineligible/empty -> MUST clear history!
    mode = 'authorized_offer';
    await mountThread({ accountId: 'acct-1', resumeAccount: 'acct-1' });
    await act(async () => { await clock.advanceBy(40); });
    assert.ok(historyText().includes('已授权受保护历史正文'));

    mode = 'ineligible';
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('flopsReplyUpdate', {
        detail: { conversationId: 'conv-1', protected: true },
      }));
      await clock.advanceBy(40);
    });
    assert.equal(historyText(), '', 'server ineligible/empty response must clear history');
    assert.equal(latestOfferState, null);

    // 9. Sustained consecutive timeouts (4 timeouts = initial + 3 retries exhausted without disconnect/revocation):
    //    Timeouts 1..3 preserve authorized history while clearing offer/generating;
    //    Timeout 4 (retries exhausted, cannot re-verify authorization) MUST fail closed and wipe history!
    mode = 'authorized_offer';
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('flopsReplyUpdate', {
        detail: { conversationId: 'conv-1', protected: true },
      }));
      await clock.advanceBy(40);
    });
    assert.ok(historyText().includes('已授权受保护历史正文'));
    assert.deepEqual(latestOfferState?.offer?.options, ['受保护建议A']);

    mode = 'hang';
    // Trigger re-verification -> Timeout #1 (40ms + 8000ms): history still preserved, offer cleared
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('flopsReplyUpdate', {
        detail: { conversationId: 'conv-1', protected: true },
      }));
      await clock.advanceBy(40 + 8000);
    });
    assert.ok(historyText().includes('已授权受保护历史正文'), 'timeout #1 preserves history');
    assert.equal(latestOfferState, null);

    // Timeout #2 (+500ms retry + 8000ms): history still preserved
    await act(async () => { await clock.advanceBy(500 + 8000); });
    assert.ok(historyText().includes('已授权受保护历史正文'), 'timeout #2 preserves history');

    // Timeout #3 (+1500ms retry + 8000ms): history still preserved before final retry
    await act(async () => { await clock.advanceBy(1500 + 8000); });
    assert.ok(historyText().includes('已授权受保护历史正文'), 'timeout #3 preserves history');

    // Timeout #4 (+3500ms final retry + 8000ms): retries exhausted -> MUST fail closed and clear history!
    await act(async () => { await clock.advanceBy(3500 + 8000); });
    assert.equal(historyText(), '', '4th consecutive timeout (retries exhausted) must fail closed and wipe history');
    assert.equal(latestOfferState, null);
    assert.equal(clock.pendingCount(), 0);

    // Later recovery when connectivity/event resumes restores authorized history & offer cleanly
    mode = 'authorized_offer';
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('flopsInboxReconnected'));
      await clock.advanceBy(40);
    });
    assert.ok(historyText().includes('已授权受保护历史正文'));
    assert.deepEqual(latestOfferState?.offer?.options, ['受保护建议A']);

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true });
    globalThis.CustomEvent = prevCustomEvent;
    globalThis.Event = prevEvent;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

test('ReplyRecommendations first-appearance entrance: fires on generating->options and idle->options, respects scroll collapse, ignores ordinary re-renders/updates, honors reduced motion, and uses slightly wider horizontal pill padding', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  let reducedMotion = false;
  dom.window.matchMedia = query => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  const clock = createFakeClock();

  try {
    const React = require('react');
    const { createRoot } = require('react-dom/client');
    const { act } = React;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;

    const { default: ReplyRecommendations } = compileComponent('src/components/ReplyRecommendations.jsx', {
      React,
      useEffect: React.useEffect,
      useLayoutEffect: React.useLayoutEffect,
      useRef: React.useRef,
      useState: React.useState,
      window: dom.window,
      document: dom.window.document,
      setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
      clearTimeout: id => clock.clearTimeout(id),
    });

    const container = dom.window.document.getElementById('root');
    const root = createRoot(container);
    const render = props => act(async () => {
      root.render(React.createElement(ReplyRecommendations, {
        onSelect: () => {},
        ...props,
      }));
    });
    const getGroup = () => container.querySelector('.reply-recommendations');
    const dispatchAnimEnd = (target, animationName) => {
      const ev = new dom.window.Event('animationend', { bubbles: true });
      Object.defineProperty(ev, 'animationName', { value: animationName });
      target.dispatchEvent(ev);
    };

    // 1. Generating placeholder -> real options swap triggers entrance once
    await render({ options: null, generating: true, collapsed: false });
    assert.equal(getGroup().getAttribute('data-generating'), 'true');
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    await render({ options: ['继续排查', '先跑测试'], generating: false, collapsed: false });
    const groupAfterSwap = getGroup();
    assert.equal(groupAfterSwap.getAttribute('data-generating'), 'false');
    assert.equal(groupAfterSwap.getAttribute('data-entering'), 'true');
    assert.equal(groupAfterSwap.getAttribute('data-scroll-hidden'), 'false');

    // Unrelated animationend (opacity or child dot wave) must NOT prematurely clear data-entering
    await act(async () => {
      dispatchAnimEnd(groupAfterSwap, 'reply-recommendations-enter-opacity');
      dispatchAnimEnd(groupAfterSwap.querySelector('button'), 'reply-recommendations-enter-transform');
    });
    assert.equal(getGroup().getAttribute('data-entering'), 'true');

    // Main transform animationend clears data-entering cleanly
    await act(async () => {
      dispatchAnimEnd(groupAfterSwap, 'reply-recommendations-enter-transform');
    });
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    // 2. Ordinary re-renders, selection change, in-place option updates, and scroll toggle MUST NOT re-trigger entrance
    await render({ options: ['继续排查', '先跑测试'], generating: false, collapsed: false, selected: '继续排查' });
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    await render({ options: ['继续排查', '先跑测试', '补充一条'], generating: false, collapsed: false, selected: null });
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    await render({ options: ['继续排查', '先跑测试', '补充一条'], generating: false, collapsed: true });
    assert.equal(getGroup().getAttribute('data-scroll-hidden'), 'true');
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    await render({ options: ['继续排查', '先跑测试', '补充一条'], generating: false, collapsed: false });
    assert.equal(getGroup().getAttribute('data-scroll-hidden'), 'false');
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    // 3. Transient idle -> same options (e.g., tab switch or typing+backspace without new generation) MUST NOT re-trigger
    await render({ options: null, generating: false, collapsed: false });
    assert.equal(getGroup(), null);
    await render({ options: ['继续排查', '先跑测试', '补充一条'], generating: false, collapsed: false });
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    // 4. No-placeholder first appearance of new options (idle -> new options) DOES trigger entrance,
    //    and safety fallback timer clears data-entering even if animationend never fires
    await render({ options: null, generating: false, collapsed: false });
    await render({ options: ['全新建议A', '全新建议B'], generating: false, collapsed: false });
    assert.equal(getGroup().getAttribute('data-entering'), 'true');
    await act(async () => {
      await clock.advanceBy(650);
    });
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    // 5. Scrolling up mid-entrance immediately cancels entrance and hands over to collapse
    await render({ options: null, generating: true, collapsed: false });
    await render({ options: ['全新建议A', '全新建议B'], generating: false, collapsed: false });
    // Even with identical text, going through generating=true resets signature and animates!
    assert.equal(getGroup().getAttribute('data-entering'), 'true');
    await render({ options: ['全新建议A', '全新建议B'], generating: false, collapsed: true });
    assert.equal(getGroup().getAttribute('data-scroll-hidden'), 'true');
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    // 6. Generation finishing while user has already scrolled collapsed MUST respect collapse (never force visible)
    await render({ options: null, generating: true, collapsed: true });
    assert.equal(getGroup().getAttribute('data-scroll-hidden'), 'true');
    await render({ options: ['收起状态下到达A', '收起状态下到达B'], generating: false, collapsed: true });
    assert.equal(getGroup().getAttribute('data-scroll-hidden'), 'true');
    assert.equal(getGroup().getAttribute('data-entering'), 'false');
    // Later scrolling back down uses normal scroll-expand transition without double-triggering entrance
    await render({ options: ['收起状态下到达A', '收起状态下到达B'], generating: false, collapsed: false });
    assert.equal(getGroup().getAttribute('data-scroll-hidden'), 'false');
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    // 7. Reduced motion disables entrance animation
    reducedMotion = true;
    await render({ options: null, generating: true, collapsed: false });
    await render({ options: ['无动效建议'], generating: false, collapsed: false });
    assert.equal(getGroup().getAttribute('data-entering'), 'false');

    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }

  // 8. Verify CSS contract: slightly wider horizontal pill padding (6px 13px), centered unified group entrance,
  //    scroll-hidden guard, and prefers-reduced-motion override.
  const css = fs.readFileSync(path.join(rootDir, 'src/components/ReplyRecommendations.css'), 'utf8');
  assert.match(css, /\.reply-recommendations__option\s*\{[\s\S]*?padding:\s*6px 13px;/);
  assert.match(css, /\.reply-recommendations\[data-entering="true"\]\[data-scroll-hidden="false"\]/);
  assert.match(css, /@keyframes reply-recommendations-enter-transform/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.reply-recommendations\[data-entering="true"\]\[data-scroll-hidden="false"\][\s\S]*?animation:\s*none;/);
});

