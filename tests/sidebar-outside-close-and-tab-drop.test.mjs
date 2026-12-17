import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OUTSIDE_CLOSE_DRAG_THRESHOLD_PX,
  createSidebarOutsideCloseController,
} from '../src/lib/sidebarOutsideClose.mjs';
import {
  createPlacementCoordinator,
  nextPlacementCausalEpoch,
} from '../src/lib/sidebarPlacementQueue.mjs';

const require = createRequire(import.meta.url);
const webpack = require('webpack');

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));

function makeFakeElement({ inside = false, matchesSelector = null } = {}) {
  return {
    __inside: inside,
    closest(sel) {
      if (!matchesSelector) return null;
      return sel.includes(matchesSelector) ? this : null;
    },
  };
}

function makeFakeEnv({ selectionText = '' } = {}) {
  let currentSelection = selectionText;
  let nowMs = 1000;
  let closeCalls = 0;
  let open = true;
  let blockingModal = false;
  const scheduled = [];
  let nextTimerId = 1;

  const rootEl = {
    contains(el) {
      return Boolean(el && el.__inside);
    },
  };

  const doc = {
    defaultView: {
      getSelection: () => ({
        isCollapsed: !currentSelection,
        toString: () => currentSelection,
      }),
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const ctrl = createSidebarOutsideCloseController({
    getRootEl: () => rootEl,
    onClose: () => {
      closeCalls += 1;
      open = false;
    },
    isOpen: () => open,
    hasBlockingModal: () => blockingModal,
    doc,
    win: { addEventListener() {}, removeEventListener() {} },
    now: () => nowMs,
    scheduleFallback: (fn) => {
      const id = nextTimerId++;
      scheduled.push({ id, fn, cancelled: false });
      return id;
    },
    cancelFallback: (id) => {
      const entry = scheduled.find((item) => item.id === id);
      if (entry) entry.cancelled = true;
    },
  });

  const flushFallbacks = () => {
    for (const item of scheduled.splice(0)) {
      if (!item.cancelled) item.fn();
    }
  };

  return {
    ctrl,
    getCloseCalls: () => closeCalls,
    setOpen: (v) => { open = v; },
    setBlockingModal: (v) => { blockingModal = v; },
    setSelection: (s) => { currentSelection = s; },
    advanceTime: (ms) => { nowMs += ms; },
    flushFallbacks,
  };
}

test('sidebarOutsideClose: closes on release/click, never on mousedown, and handles touch fallback', () => {
  const env = makeFakeEnv();
  const outsideEl = makeFakeElement({ inside: false });

  // Normal pointer click: down does NOT close; up + click DOES close
  env.ctrl.onPointerDown({ button: 0, pointerId: 1, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.onMouseDown({ button: 0, clientX: 500, clientY: 200, target: outsideEl });
  assert.equal(env.getCloseCalls(), 0, 'must not close on pointerdown/mousedown');

  env.ctrl.onPointerUp({ button: 0, pointerId: 1, clientX: 502, clientY: 201, target: outsideEl });
  assert.equal(env.getCloseCalls(), 0, 'waits for click before fallback timer');
  env.ctrl.handleClick({ target: outsideEl });
  assert.equal(env.getCloseCalls(), 1, 'closes on click release');
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 1, 'fallback does not double-close after click');

  // Touch tap without subsequent click closes via fallback right after pointerup
  env.setOpen(true);
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 2, pointerType: 'touch', clientX: 420, clientY: 180, target: outsideEl });
  assert.equal(env.getCloseCalls(), 1);
  env.ctrl.onPointerUp({ button: 0, pointerId: 2, pointerType: 'touch', clientX: 421, clientY: 181, target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 2, 'touch pointerup closes via fallback');

  // Mouse-only sequence without PointerEvents closes on release
  env.setOpen(true);
  env.advanceTime(500);
  env.ctrl.onMouseDown({ button: 0, clientX: 600, clientY: 300, target: outsideEl });
  assert.equal(env.getCloseCalls(), 2);
  env.ctrl.onMouseUp({ button: 0, clientX: 600, clientY: 300, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  assert.equal(env.getCloseCalls(), 3, 'mouse-only click closes on release');
});

test('sidebarOutsideClose: suppresses close on drags, outside->inside drops, inside->outside drags, selection, exempt controls, and modals', () => {
  const env = makeFakeEnv();
  const outsideEl = makeFakeElement({ inside: false });
  const insideEl = makeFakeElement({ inside: true });
  const toggleBtn = makeFakeElement({ inside: false, matchesSelector: 'aria-label="全部对话"' });
  const modalEl = makeFakeElement({ inside: false, matchesSelector: '[role="dialog"]' });

  // 1. Outside drag > threshold released outside (plus trailing browser click) must NOT close
  env.ctrl.onPointerDown({ button: 0, pointerId: 1, clientX: 500, clientY: 100, target: outsideEl });
  env.ctrl.onPointerMove({ pointerId: 1, clientX: 500 + OUTSIDE_CLOSE_DRAG_THRESHOLD_PX + 10, clientY: 100, target: outsideEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 1, clientX: 520, clientY: 100, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'drag outside must not close');

  // 2. HTML5 drag from outside (top tab) dropped inside sidebar + trailing click must NOT close
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 2, clientX: 500, clientY: 20, target: outsideEl });
  env.ctrl.handleDragStart();
  env.ctrl.handleCancel();
  env.ctrl.handleDragFinish();
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'HTML5 tab drag/drop must not close');

  // 3. Inside-sidebar press dragged out and released outside must NOT close
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 3, clientX: 100, clientY: 20, target: insideEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 3, clientX: 400, clientY: 20, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'inside->outside drag must not close');

  // 4. Outside press creating a new text selection must NOT close
  env.advanceTime(500);
  env.setSelection('');
  env.ctrl.onPointerDown({ button: 0, pointerId: 4, clientX: 500, clientY: 200, target: outsideEl });
  env.setSelection('selected word');
  env.ctrl.onPointerUp({ button: 0, pointerId: 4, clientX: 502, clientY: 200, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'new text selection must not close');

  // 5. Exempt toggle button & dialog modal & blocking modal flag must NOT close
  env.advanceTime(500);
  env.setSelection('');
  env.ctrl.onPointerDown({ button: 0, pointerId: 5, clientX: 310, clientY: 20, target: toggleBtn });
  env.ctrl.onPointerUp({ button: 0, pointerId: 5, clientX: 310, clientY: 20, target: toggleBtn });
  env.ctrl.handleClick({ target: toggleBtn });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'toggle button must not trigger outside-close');

  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 6, clientX: 500, clientY: 200, target: modalEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 6, clientX: 500, clientY: 200, target: modalEl });
  env.ctrl.handleClick({ target: modalEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'dialog modal must not trigger outside-close');

  env.advanceTime(500);
  env.setBlockingModal(true);
  env.ctrl.onPointerDown({ button: 0, pointerId: 7, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 7, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'blocking modal must suppress outside-close');

  // 6. Right-click must NOT close
  env.setBlockingModal(false);
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 2, pointerId: 8, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.onPointerUp({ button: 2, pointerId: 8, clientX: 500, clientY: 200, target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'right-click must not close');
});

test('sidebarPlacementQueue: serializes per-cid requests, coalesces rapid drops, rolls back strictly to confirmed baseline (P1/P2), and reconciles cleanly', async () => {
  const sent = [];
  const pending = [];
  const errors = [];
  const overridesHistory = [];
  let latestOverrides = {};
  const serverTruth = new Map([['c1', { pid: null, fid: null }]]);

  const coord = createPlacementCoordinator({
    executeRequest: ({ cid, pid, fid }) =>
      new Promise((resolve, reject) => {
        const entry = { cid, pid, fid, resolve, reject };
        sent.push({ cid, pid, fid });
        pending.push(entry);
      }),
    onOverridesChange: (next) => {
      latestOverrides = next;
      overridesHistory.push(next);
    },
    onError: (err) => errors.push(err.message),
  });

  const settleNext = async ({ ok = true, err = 'boom' } = {}) => {
    const req = pending.shift();
    assert.ok(req, 'expected an in-flight request');
    if (ok) {
      serverTruth.set(req.cid, { pid: req.pid, fid: req.fid });
      req.resolve({ flowtask_project_id: req.pid, flowtask_folder_id: req.fid });
    } else {
      req.reject(new Error(err));
    }
    await new Promise((r) => setTimeout(r, 0));
  };

  // P1 (2B/2C): c1 -> p1 (500) then while in flight c1 -> p2 (500) => serialized, rolls back to server null/null (NO phantom p1!)
  coord.enqueue({ accountKey: 'a1', cid: 'c1', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  assert.equal(sent.length, 1);
  assert.equal(latestOverrides.c1?.pid, 'p1');
  coord.enqueue({ accountKey: 'a1', cid: 'c1', pid: 'p2', fid: null, serverPid: null, serverFid: null, inHistory: true });
  assert.equal(sent.length, 1, 'second drop queued while first is in flight (strictly serialized)');
  assert.equal(latestOverrides.c1?.pid, 'p2', 'UI immediately reflects latest user intent');

  await settleNext({ ok: false, err: 'r1 fail' });
  assert.equal(sent.length, 2, 'after r1 fails, queued r2 starts');
  assert.deepEqual(sent[1], { cid: 'c1', pid: 'p2', fid: null });
  assert.equal(errors.length, 0, 'superseded r1 error suppressed while r2 runs');
  assert.equal(latestOverrides.c1?.pid, 'p2');

  await settleNext({ ok: false, err: 'r2 fail' });
  assert.equal(latestOverrides.c1, undefined, 'both failed -> rolled back cleanly to server baseline (no phantom p1)');
  assert.deepEqual(errors, ['r2 fail']);

  // P1 (2E): fresh unsynced tab both fail -> must NOT stick in p1
  errors.length = 0;
  coord.enqueue({
    accountKey: 'a1',
    cid: 'fresh1',
    pid: 'p1',
    fid: null,
    inHistory: false,
    fallbackConv: { id: 'fresh1', title: 'Fresh' },
  });
  coord.enqueue({
    accountKey: 'a1',
    cid: 'fresh1',
    pid: 'p2',
    fid: null,
    inHistory: false,
    fallbackConv: { id: 'fresh1', title: 'Fresh' },
  });
  await settleNext({ ok: false, err: 'f1 fail' });
  await settleNext({ ok: false, err: 'f2 fail' });
  assert.equal(latestOverrides.fresh1, undefined, 'fresh tab double-failure leaves no phantom override');
  assert.deepEqual(errors, ['f2 fail']);

  // P1 (2D concurrent): r1 (p1) succeeds 200, queued r2 (p2) fails 500 -> rolls back strictly to confirmed p1!
  errors.length = 0;
  coord.enqueue({ accountKey: 'a1', cid: 'c2', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  coord.enqueue({ accountKey: 'a1', cid: 'c2', pid: 'p2', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleNext({ ok: true });
  assert.equal(serverTruth.get('c2')?.pid, 'p1');
  await settleNext({ ok: false, err: 'r2 fail' });
  assert.equal(latestOverrides.c2?.pid, 'p1', 'rolls back accurately to confirmed p1');
  assert.deepEqual(errors, ['r2 fail']);

  // P2 (2F) + Rapid triple-drag coalescing: c3 -> p1 (slow), while in flight -> p2 -> p3
  // Server MUST receive p1 then p3 (intermediate p2 coalesced, zero out-of-order overwrite!)
  sent.length = 0;
  coord.enqueue({ accountKey: 'a1', cid: 'c3', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  coord.enqueue({ accountKey: 'a1', cid: 'c3', pid: 'p2', fid: null, serverPid: null, serverFid: null, inHistory: true });
  coord.enqueue({ accountKey: 'a1', cid: 'c3', pid: 'p3', fid: null, serverPid: null, serverFid: null, inHistory: true });
  assert.equal(sent.length, 1);
  assert.equal(latestOverrides.c3?.pid, 'p3');
  await settleNext({ ok: true });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((r) => r.pid), ['p1', 'p3'], 'intermediate p2 coalesced and p3 runs strictly after p1');
  await settleNext({ ok: true });
  assert.equal(serverTruth.get('c3')?.pid, 'p3', 'server truth matches UI final intent p3');
  assert.equal(latestOverrides.c3?.pid, 'p3');

  // Reconcile clears confirmed override when historyList catches up OR moves elsewhere on server
  coord.reconcile({
    accountKey: 'a1',
    historyList: [{ id: 'c3', flowtask_project_id: 'p3', flowtask_folder_id: null }],
    conversationList: [],
  });
  assert.equal(latestOverrides.c3, undefined, 'reconcile clears confirmed override once historyList matches');

  // Drag to p1 (in flight) then back to baseline (null/null): if p1 fails, skip redundant POST and emit zero error
  sent.length = 0;
  errors.length = 0;
  coord.enqueue({ accountKey: 'a1', cid: 'c4', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  coord.enqueue({ accountKey: 'a1', cid: 'c4', pid: null, fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleNext({ ok: false, err: 'p1 failed' });
  assert.equal(sent.length, 1, 'no redundant POST when failed p1 leaves server already at queued baseline null/null');
  assert.equal(errors.length, 0, 'no error when user already dragged back to confirmed baseline');
  assert.equal(latestOverrides.c4, undefined);

  coord.dispose();
});

test('sidebarPlacementQueue: 4A/4B/4C account & credential isolation and 5B/5C stale intermediate vs external refresh', async () => {
  let activeAccount = 'acctA';
  const sent = [];
  const pending = [];
  const overridesByAccount = {};
  const errors = [];

  const coord = createPlacementCoordinator({
    executeRequest: ({ accountKey, cid, pid, fid, requestContext }) =>
      new Promise((resolve, reject) => {
        sent.push({ accountKey, cid, pid, fid, auth: requestContext?.headers?.Authorization });
        pending.push({ accountKey, cid, pid, fid, resolve, reject });
      }),
    onOverridesChange: (next, accountKey) => {
      overridesByAccount[accountKey] = next;
    },
    onError: (err) => errors.push(err),
    isAccountActive: (acct) => acct === activeAccount,
  });

  const settleIdx = async (idx, { ok = true, err = 'err' } = {}) => {
    const [req] = pending.splice(idx, 1);
    assert.ok(req);
    if (ok) req.resolve({ flowtask_project_id: req.pid, flowtask_folder_id: req.fid });
    else req.reject(new Error(err));
    await new Promise((r) => setTimeout(r, 0));
  };

  // 4A + 4B: acctA starts p1 (in-flight) and queues p2, then switches to acctB before p1 resolves
  coord.enqueue({
    accountKey: 'acctA',
    cid: 'ca1',
    pid: 'p1',
    fid: null,
    serverPid: null,
    serverFid: null,
    inHistory: true,
    requestContext: { base: 'https://a', headers: { Authorization: 'Bearer tok-A' } },
  });
  coord.enqueue({
    accountKey: 'acctA',
    cid: 'ca1',
    pid: 'p2',
    fid: null,
    serverPid: null,
    serverFid: null,
    inHistory: true,
    requestContext: { base: 'https://a', headers: { Authorization: 'Bearer tok-A' } },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].auth, 'Bearer tok-A');

  // Switch to acctB
  activeAccount = 'acctB';
  coord.setActiveAccount('acctB');

  // acctB moves cb1 -> pb1 (200)
  coord.enqueue({
    accountKey: 'acctB',
    cid: 'cb1',
    pid: 'pb1',
    fid: null,
    serverPid: null,
    serverFid: null,
    inHistory: true,
    requestContext: { base: 'https://b', headers: { Authorization: 'Bearer tok-B' } },
  });
  await settleIdx(1, { ok: true });
  assert.equal(overridesByAccount.acctB?.cb1?.pid, 'pb1');

  // Now acctA's late in-flight p1 resolves (200) -> must NOT send queued p2, must NOT touch acctB overrides!
  await settleIdx(0, { ok: true });
  assert.equal(sent.length, 2, '4A: acctA queued p2 was cancelled on account switch and never sent');
  assert.deepEqual(
    sent.map((r) => [r.accountKey, r.cid, r.pid, r.auth]),
    [
      ['acctA', 'ca1', 'p1', 'Bearer tok-A'],
      ['acctB', 'cb1', 'pb1', 'Bearer tok-B'],
    ],
  );
  assert.equal(overridesByAccount.acctB?.cb1?.pid, 'pb1', '4B: acctA late settle did not wipe acctB overrides');
  assert.equal(overridesByAccount.acctA?.ca1?.pid, 'p1', 'acctA bucket still remembers its own confirmed p1');

  // 4A/4B error case: acctA slow request fails while on acctB -> zero error emitted on acctB, acctB intact
  activeAccount = 'acctA';
  coord.setActiveAccount('acctA');
  coord.enqueue({
    accountKey: 'acctA',
    cid: 'ca2',
    pid: 'p1',
    fid: null,
    serverPid: null,
    serverFid: null,
    inHistory: true,
    requestContext: { base: 'https://a', headers: { Authorization: 'Bearer tok-A' } },
  });
  activeAccount = 'acctB';
  coord.setActiveAccount('acctB');
  await settleIdx(0, { ok: false, err: 'acctA late fail' });
  assert.equal(errors.length, 0, 'inactive acctA failure must not surface error on acctB');
  assert.equal(overridesByAccount.acctB?.cb1?.pid, 'pb1');

  // 5B + 5C: two sequential confirmations null -> p1 (200) -> p2 (200); delayed stale p1 refresh MUST NOT revert to p1,
  // while genuine external move to p3 MUST sync immediately!
  coord.enqueue({
    accountKey: 'acctB',
    cid: 'csync',
    pid: 'p1',
    fid: null,
    serverPid: null,
    serverFid: null,
    inHistory: true,
    requestContext: { base: 'https://b', headers: { Authorization: 'Bearer tok-B' } },
  });
  await settleIdx(0, { ok: true });
  coord.enqueue({
    accountKey: 'acctB',
    cid: 'csync',
    pid: 'p2',
    fid: null,
    serverPid: null,
    serverFid: null,
    inHistory: true,
    requestContext: { base: 'https://b', headers: { Authorization: 'Bearer tok-B' } },
  });
  await settleIdx(0, { ok: true });
  assert.equal(overridesByAccount.acctB?.csync?.pid, 'p2');

  // Stale intermediate refresh #1 arrives with p1 -> MUST keep p2!
  coord.reconcile({
    accountKey: 'acctB',
    historyList: [{ id: 'csync', flowtask_project_id: 'p1', flowtask_folder_id: null }],
    conversationList: [],
  });
  assert.equal(overridesByAccount.acctB?.csync?.pid, 'p2', '5B: stale intermediate p1 refresh must not revert confirmed p2');

  // Genuine external move arrives with p3 -> MUST clear override and adopt server p3!
  coord.reconcile({
    accountKey: 'acctB',
    historyList: [{ id: 'csync', flowtask_project_id: 'p3', flowtask_folder_id: null }],
    conversationList: [],
  });
  assert.equal(overridesByAccount.acctB?.csync, undefined, '5C: genuine external move to p3 syncs cleanly');

  coord.dispose();
});

test('sidebarPlacementQueue: 5D-2/5D-3 causal historyFetchEpoch distinguishes pre-confirm stale vs post-confirm authoritative move-back, and fallback grace is bounded', async () => {
  let fakeNow = 10_000;
  let epochSeq = 100;
  const nextEpoch = () => {
    epochSeq += 1;
    return epochSeq;
  };
  const pending = [];
  const overridesByAccount = {};

  const coord = createPlacementCoordinator({
    executeRequest: ({ cid, pid, fid }) =>
      new Promise((resolve, reject) => {
        pending.push({ cid, pid, fid, resolve, reject });
      }),
    onOverridesChange: (next, acct) => {
      overridesByAccount[acct] = next;
    },
    now: () => fakeNow,
    nextCausalEpoch: nextEpoch,
    staleGraceMs: 2000,
  });

  const settleFirst = async () => {
    const req = pending.shift();
    assert.ok(req);
    req.resolve({ flowtask_project_id: req.pid, flowtask_folder_id: req.fid });
    await new Promise((r) => setTimeout(r, 0));
  };

  // --- Mode A: Causal historyFetchEpoch (exact index.js loadHistoryList contract) ---
  // Pre-confirm GET starts at epoch 101 while c1 is at null/null
  const stalePreConfirmEpoch = nextEpoch(); // 101
  // Local confirms null -> p1 (epoch 102) -> p2 (epoch 103)
  coord.enqueue({ accountKey: 'a1', cid: 'c1', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst();
  const staleIntermediateEpoch = nextEpoch(); // 103 (started after p1, BEFORE p2!)
  coord.enqueue({ accountKey: 'a1', cid: 'c1', pid: 'p2', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst(); // confirmedEpoch = 104
  assert.equal(overridesByAccount.a1?.c1?.pid, 'p2');

  // Even 10 seconds later, pre-confirm stale GETs (epoch 101 carrying null, epoch 103 carrying p1) MUST be ignored!
  fakeNow += 10_000;
  coord.reconcile({
    accountKey: 'a1',
    historyList: [{ id: 'c1', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: stalePreConfirmEpoch,
  });
  coord.reconcile({
    accountKey: 'a1',
    historyList: [{ id: 'c1', flowtask_project_id: 'p1', flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: staleIntermediateEpoch,
  });
  assert.equal(overridesByAccount.a1?.c1?.pid, 'p2', '5B causal: pre-confirm epochs must not revert confirmed p2');

  // Post-confirm authoritative GET (started AFTER confirmedEpoch=104) returns historical p1 (5D-3) -> MUST adopt on Refresh #1!
  const authAfterP2Epoch = nextEpoch(); // 105
  coord.reconcile({
    accountKey: 'a1',
    historyList: [{ id: 'c1', flowtask_project_id: 'p1', flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: authAfterP2Epoch,
  });
  assert.equal(overridesByAccount.a1?.c1, undefined, '5D-3 causal: post-confirm authoritative refresh moving back to p1 adopts immediately on Refresh #1');

  // 5D-2 causal: local moves c2 null -> p1 (confirmed), then external device moves back to Recent (null/null)
  coord.enqueue({ accountKey: 'a1', cid: 'c2', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst();
  assert.equal(overridesByAccount.a1?.c2?.pid, 'p1');
  const authBackToRecentEpoch = nextEpoch();
  coord.reconcile({
    accountKey: 'a1',
    historyList: [{ id: 'c2', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: authBackToRecentEpoch,
  });
  assert.equal(overridesByAccount.a1?.c2, undefined, '5D-2 causal: post-confirm authoritative refresh moving back to Recent adopts immediately on Refresh #1');

  // --- Mode B: Fallback without historyFetchEpoch (bounded 1-shot + TTL, never permanent lock-in) ---
  const initialRef = [{ id: 'c3', flowtask_project_id: null, flowtask_folder_id: null }];
  coord.reconcile({ accountKey: 'a1', historyList: initialRef, conversationList: [] });
  coord.enqueue({ accountKey: 'a1', cid: 'c3', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst();
  assert.equal(overridesByAccount.a1?.c3?.pid, 'p1');

  // Same array reference re-render must NOT consume grace or drop override
  coord.reconcile({ accountKey: 'a1', historyList: initialRef, conversationList: [] });
  assert.equal(overridesByAccount.a1?.c3?.pid, 'p1', 'same historyList ref does not burn grace');

  // 1st new refresh carrying null/null consumes 1-shot grace (protects single stale refresh)
  coord.reconcile({ accountKey: 'a1', historyList: [{ id: 'c3', flowtask_project_id: null, flowtask_folder_id: null }], conversationList: [] });
  assert.equal(overridesByAccount.a1?.c3?.pid, 'p1');

  // 2nd new refresh carrying null/null exhausts grace -> MUST adopt Recent (fixes 5D-2 without epoch!)
  coord.reconcile({ accountKey: 'a1', historyList: [{ id: 'c3', flowtask_project_id: null, flowtask_folder_id: null }], conversationList: [] });
  assert.equal(overridesByAccount.a1?.c3, undefined, '5D-2 fallback: second refresh back to Recent clears override');

  // TTL expiration: even 1st refresh after staleGraceMs adopts historical target immediately
  coord.enqueue({ accountKey: 'a1', cid: 'c4', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst();
  fakeNow += 2500; // > staleGraceMs (2000)
  coord.reconcile({ accountKey: 'a1', historyList: [{ id: 'c4', flowtask_project_id: null, flowtask_folder_id: null }], conversationList: [] });
  assert.equal(overridesByAccount.a1?.c4, undefined, '5D-2 fallback: post-TTL refresh adopts Recent immediately');

  coord.dispose();
});

test('sidebarPlacementQueue: ACCT_4B_4C_4D empty switch-back frame, NO_EPOCH_2 unrelated delete filter, and NO_EPOCH_3 epoch=0 trap', async () => {
  let fakeNow = 20_000;
  let epochSeq = 10;
  const nextEpoch = () => {
    epochSeq += 1;
    return epochSeq;
  };
  let activeAccount = 'acct-a';
  const pending = [];
  const overridesByAccount = {};

  const coord = createPlacementCoordinator({
    executeRequest: ({ cid, pid, fid }) =>
      new Promise((resolve, reject) => {
        pending.push({ cid, pid, fid, resolve, reject });
      }),
    onOverridesChange: (next, acct) => {
      overridesByAccount[acct] = next;
    },
    isAccountActive: (acct) => acct === activeAccount,
    now: () => fakeNow,
    nextCausalEpoch: nextEpoch,
    staleGraceMs: 2000,
  });

  const settleFirst = async () => {
    const req = pending.shift();
    assert.ok(req);
    req.resolve({ flowtask_project_id: req.pid, flowtask_folder_id: req.fid });
    await new Promise((r) => setTimeout(r, 0));
  };

  // --- ACCT_4B_4C_4D: empty first frame (`[]`, epoch=null) on A -> B -> A switch-back must NOT wipe A's confirmed override ---
  const itemA = { id: 'conv-a', flowtask_project_id: null, flowtask_folder_id: null };
  const preConfirmEpochA = nextEpoch(); // 11
  coord.reconcile({ accountKey: 'acct-a', historyList: [itemA], conversationList: [], historyFetchEpoch: preConfirmEpochA });
  coord.enqueue({ accountKey: 'acct-a', cid: 'conv-a', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst(); // confirmedEpoch = 12
  assert.equal(overridesByAccount['acct-a']?.['conv-a']?.pid, 'p1');

  // Switch A -> B -> A, where A mounts with empty initial frame `[]` and `historyFetchEpoch = null`
  activeAccount = 'acct-b';
  coord.setActiveAccount('acct-b');
  coord.reconcile({ accountKey: 'acct-b', historyList: [], conversationList: [], historyFetchEpoch: null });
  activeAccount = 'acct-a';
  coord.setActiveAccount('acct-a');
  coord.reconcile({ accountKey: 'acct-a', historyList: [], conversationList: [], historyFetchEpoch: null });
  assert.equal(
    overridesByAccount['acct-a']?.['conv-a']?.pid,
    'p1',
    'ACCT_4B_4C_4D: empty first frame on switch-back must preserve confirmed override',
  );
  // Pre-confirm stale snapshot arriving right after empty frame is also ignored
  coord.reconcile({
    accountKey: 'acct-a',
    historyList: [{ id: 'conv-a', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: preConfirmEpochA,
  });
  assert.equal(overridesByAccount['acct-a']?.['conv-a']?.pid, 'p1');
  // Authoritative post-confirm snapshot reconciles cleanly
  const postConfirmEpochA = nextEpoch();
  coord.reconcile({
    accountKey: 'acct-a',
    historyList: [{ id: 'conv-a', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: postConfirmEpochA,
  });
  assert.equal(overridesByAccount['acct-a']?.['conv-a'], undefined);

  // --- NO_EPOCH_2: unrelated local delete (`prev.filter(...)`) must NOT burn surviving item's 1-shot grace ---
  const survivingObj = { id: 'conv-keep', flowtask_project_id: null, flowtask_folder_id: null };
  const deletedObj = { id: 'conv-del', flowtask_project_id: null, flowtask_folder_id: null };
  const initialNoEpochList = [survivingObj, deletedObj];
  coord.reconcile({ accountKey: 'acct-a', historyList: initialNoEpochList, conversationList: [], historyFetchEpoch: null });
  coord.enqueue({ accountKey: 'acct-a', cid: 'conv-keep', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst();
  assert.equal(overridesByAccount['acct-a']?.['conv-keep']?.pid, 'p1');

  // Local delete of `conv-del` creates a new array reference, but `survivingObj` is the EXACT same JS object!
  const filteredList = initialNoEpochList.filter((c) => c.id !== 'conv-del');
  coord.reconcile({ accountKey: 'acct-a', historyList: filteredList, conversationList: [], historyFetchEpoch: null });
  assert.equal(overridesByAccount['acct-a']?.['conv-keep']?.pid, 'p1', 'NO_EPOCH_2: unrelated delete must keep confirmed p1');

  // Prove 1-shot grace was NOT burned by the unrelated delete: a single delayed stale server refresh (new object) STILL holds p1!
  coord.reconcile({
    accountKey: 'acct-a',
    historyList: [{ id: 'conv-keep', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: null,
  });
  assert.equal(
    overridesByAccount['acct-a']?.['conv-keep']?.pid,
    'p1',
    'NO_EPOCH_2: 1-shot grace remains intact after unrelated delete',
  );

  // Second fresh server refresh exhausts grace and converges to Recent (preserving 5D-2)
  coord.reconcile({
    accountKey: 'acct-a',
    historyList: [{ id: 'conv-keep', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: null,
  });
  assert.equal(overridesByAccount['acct-a']?.['conv-keep'], undefined, '5D-2: second refresh converges cleanly');

  // --- NO_EPOCH_3: `historyFetchEpoch = 0` must NOT be treated as a valid pre-confirm causal epoch ---
  const itemZero = { id: 'conv-zero', flowtask_project_id: null, flowtask_folder_id: null };
  coord.reconcile({ accountKey: 'acct-a', historyList: [itemZero], conversationList: [], historyFetchEpoch: 0 });
  coord.enqueue({ accountKey: 'acct-a', cid: 'conv-zero', pid: 'p1', fid: null, serverPid: null, serverFid: null, inHistory: true });
  await settleFirst();
  assert.equal(overridesByAccount['acct-a']?.['conv-zero']?.pid, 'p1');
  // Refresh #1 with epoch=0 consumes 1-shot fallback grace; Refresh #2 with epoch=0 MUST adopt Recent (NOT stuck forever!)
  coord.reconcile({
    accountKey: 'acct-a',
    historyList: [{ id: 'conv-zero', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: 0,
  });
  coord.reconcile({
    accountKey: 'acct-a',
    historyList: [{ id: 'conv-zero', flowtask_project_id: null, flowtask_folder_id: null }],
    conversationList: [],
    historyFetchEpoch: 0,
  });
  assert.equal(
    overridesByAccount['acct-a']?.['conv-zero'],
    undefined,
    'NO_EPOCH_3: historyFetchEpoch=0 falls back to bounded grace instead of permanently swallowing refreshes',
  );

  coord.dispose();
});

test('Real Electron E2E: Cmd/Ctrl+F -> top tab drag to project & nested folder (with spring-loaded expand), drag cancel, dedupe/error rollback, toggle/modal guards, and release-to-close', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-sidebar-tabdrop-'));
  const probeUserData = join(tmpdir(), `flops-probe-sidebar-tabdrop-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');
  const stubChatPanel = join(workDir, 'stubChatPanel.jsx');
  const stubProjectWs = join(workDir, 'stubProjectWs.jsx');
  const stubProjectDock = join(workDir, 'stubProjectDock.jsx');
  const stubDocsWs = join(workDir, 'stubDocsWs.jsx');
  const stubNewConvMenu = join(workDir, 'stubNewConvMenu.jsx');

  try {
    writeFileSync(
      stubChatPanel,
      `export default function StubChatPanel() {
        return <div className="chat-area" style={{ flex: 1, height: '100%', padding: 24 }}>Right Chat Area</div>;
      }\n`,
    );
    writeFileSync(stubProjectWs, 'export default function StubProjectWs() { return null; }\n');
    writeFileSync(stubProjectDock, 'export default function StubProjectDock() { return null; }\n');
    writeFileSync(stubDocsWs, 'export default function StubDocsWs() { return null; }\n');
    writeFileSync(
      stubNewConvMenu,
      'export default function StubNewConvMenu() { return <button type="button" className="conversation-icon-btn">+</button>; }\n',
    );

    writeFileSync(
      entryPath,
      `
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ChatTab from ${JSON.stringify(join(root, 'src/components/ChatTab.jsx'))};
import { nextPlacementCausalEpoch } from ${JSON.stringify(join(root, 'src/lib/sidebarPlacementQueue.mjs'))};

const PROJECTS_BY_USER = {
  'u-e2e': [
    { id: 'p1', name: 'Alpha Project' },
    { id: 'p2', name: 'Beta Project' },
    { id: 'p3', name: 'Gamma Project' },
  ],
  'u-acct-b': [
    { id: 'pb1', name: 'Account B Project 1' },
    { id: 'pb2', name: 'Account B Project 2' },
  ],
};
const FOLDERS_BY_PID = {
  p1: [{ id: 'f1', name: 'P1 Folder', project_id: 'p1' }],
  p2: [{ id: 'f-nested', name: 'Nested Target Folder', project_id: 'p2' }],
  p3: [],
  pb1: [],
  pb2: [],
};

const INITIAL_TABS = [
  { id: 'tab-alpha', title: 'Top Tab Alpha', updated_at: '2026-12-17T06:00:00.000Z' },
  { id: 'tab-beta', title: 'Top Tab Beta', updated_at: '2026-12-17T05:50:00.000Z' },
  { id: 'tab-fresh', title: 'Fresh Unsynced Tab', updated_at: '2026-12-17T06:10:00.000Z' },
  { id: 'tab-fresh-fail', title: 'Fresh Fail Tab', updated_at: '2026-12-17T06:12:00.000Z' },
];
// Intentionally omit tab-fresh from historyList to verify dropping a newly created top tab still succeeds
const INITIAL_HISTORY = [
  { id: 'tab-alpha', title: 'Top Tab Alpha', updated_at: '2026-12-17T06:00:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'tab-beta', title: 'Top Tab Beta', updated_at: '2026-12-17T05:50:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'p1-existing', title: 'Existing In P1', updated_at: '2026-12-17T05:00:00.000Z', flowtask_project_id: 'p1', flowtask_folder_id: null },
];

window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');
window.localStorage.setItem('uiState.convSidebarExpandedProjects', JSON.stringify([]));
window.localStorage.setItem('uiState.convSidebarExpandedFolders', JSON.stringify([]));

window.__E2E__ = {
  placementRequests: [],
  deleteCalls: [],
  reorderCalls: [],
  serverPlacements: {
    'tab-alpha': { flowtask_project_id: null, flowtask_folder_id: null },
    'tab-beta': { flowtask_project_id: null, flowtask_folder_id: null },
    'p1-existing': { flowtask_project_id: 'p1', flowtask_folder_id: null },
  },
  placementRuleQueue: [], // [{ cid?, status, detail, defer }]
  failNextPlacement: null, // { status, detail, defer }
  pendingPlacementResolvers: [],
};

window.fetch = async (url, init) => {
  const s = String(url);
  const authHeader = String(init?.headers?.Authorization || init?.headers?.authorization || '');
  if (s.endsWith('/api/flowtask/projects')) {
    const uid = authHeader.includes('tok-acct-b') ? 'u-acct-b' : 'u-e2e';
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS_BY_USER[uid] || [] }) };
  }
  if (s.includes('/folders')) {
    const m = /\\/projects\\/([^/]+)\\/folders/.exec(s);
    const pid = m ? decodeURIComponent(m[1]) : '';
    return { ok: true, status: 200, json: async () => ({ folders: FOLDERS_BY_PID[pid] || [] }) };
  }
  if (s.includes('/placement')) {
    const m = /\\/conversations\\/([^/]+)\\/placement/.exec(s);
    const cid = m ? decodeURIComponent(m[1]) : '';
    const body = JSON.parse(init?.body || '{}');
    window.__E2E__.placementRequests.push({ cid, body, auth: authHeader, url: s });

    const ruleIdx = window.__E2E__.placementRuleQueue.findIndex((r) => !r.cid || r.cid === cid);
    const rule = ruleIdx >= 0 ? window.__E2E__.placementRuleQueue.splice(ruleIdx, 1)[0] : null;
    if (rule) {
      if (rule.defer) {
        await new Promise((resolve) => {
          window.__E2E__.pendingPlacementResolvers.push(resolve);
        });
      }
      if ((rule.status || 200) >= 400) {
        return {
          ok: false,
          status: rule.status || 500,
          json: async () => ({ detail: rule.detail || '服务器错误' }),
        };
      }
      window.__E2E__.serverPlacements[cid] = {
        flowtask_project_id: body.flowtask_project_id ?? null,
        flowtask_folder_id: body.flowtask_folder_id ?? null,
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...window.__E2E__.serverPlacements[cid] }),
      };
    }

    const failCfg = window.__E2E__.failNextPlacement;
    if (failCfg) {
      if (failCfg.defer) {
        await new Promise((resolve) => {
          window.__E2E__.pendingPlacementResolvers.push(resolve);
        });
      }
      window.__E2E__.failNextPlacement = null;
      return {
        ok: false,
        status: failCfg.status || 500,
        json: async () => ({ detail: failCfg.detail || '服务器错误' }),
      };
    }
    window.__E2E__.serverPlacements[cid] = {
      flowtask_project_id: body.flowtask_project_id ?? null,
      flowtask_folder_id: body.flowtask_folder_id ?? null,
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({ ...window.__E2E__.serverPlacements[cid] }),
    };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const mockCoreApi = {
  platform: ${JSON.stringify(process.platform)},
  getLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'non-project' } }),
  setLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'non-project' } }),
  getConversation: async (id) => ({ conversation: { id, messages: [] } }),
  getConversationMeta: async (id) => ({ conversation: { id } }),
  getAgentIds: async () => ({ agent_ids: ['default'] }),
};

function Harness() {
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);

  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const [conversationList, setConversationList] = useState(INITIAL_TABS);
  const [historyList, setHistoryList] = useState(INITIAL_HISTORY);
  const [historyFetchEpoch, setHistoryFetchEpoch] = useState(null);
  const [conversationId, setConversationId] = useState('tab-alpha');
  const [selectedProject, setSelectedProject] = useState(null);
  const [docsOpen, setDocsOpen] = useState(false);

  const [sessionState, setSessionState] = useState(() => ({
    server_base_url: 'https://flops.example.test',
    access_token: 'tok-e2e',
    user_id: 'u-e2e',
  }));
  const session = sessionState;

  const reorderConversationTab = useCallback((fromId, targetId, after) => {
    window.__E2E__.reorderCalls.push({ fromId, targetId, after });
    setConversationList((prev) => {
      const idx = prev.findIndex((c) => c.id === fromId);
      if (idx < 0) return prev;
      const next = prev.slice();
      const [moved] = next.splice(idx, 1);
      const tIdx = next.findIndex((c) => c.id === targetId);
      if (tIdx < 0) return prev;
      next.splice(after ? tIdx + 1 : tIdx, 0, moved);
      return next;
    });
  }, []);

  window.__E2E__.isSidebarOpen = () => historyDropdownOpen;
  window.__E2E__.getTabOrder = () => conversationList.map((c) => c.id);
  window.__E2E__.switchAccount = ({ nextSession, nextTabs, nextHistory }) => {
    setSessionState(nextSession);
    setConversationList(nextTabs);
    setHistoryList(nextHistory);
    setHistoryFetchEpoch(null);
    setConversationId(nextTabs[0]?.id || '');
  };
  window.__E2E__.beginCausalHistoryFetch = () => nextPlacementCausalEpoch();
  window.__E2E__.injectHistoryList = (nextHistory, fetchEpoch = null) => {
    setHistoryFetchEpoch(fetchEpoch);
    setHistoryList(nextHistory);
  };
  window.__E2E__.syncHistoryFromServer = () => {
    setHistoryList((prev) =>
      prev.map((c) => {
        const sp = window.__E2E__.serverPlacements[c.id];
        if (!sp) return { ...c };
        return {
          ...c,
          flowtask_project_id: sp.flowtask_project_id ?? null,
          flowtask_folder_id: sp.flowtask_folder_id ?? null,
        };
      }),
    );
  };

  return (
    <div className="app-page" style={{ width: '100vw', height: '100vh', display: 'flex' }}>
      <ChatTab
        active={true}
        activeTab="chat"
        hidden={false}
        coreApi={mockCoreApi}
        session={session}
        conversationId={conversationId}
        conversationList={conversationList}
        historyList={historyList}
        historyFetchEpoch={historyFetchEpoch}
        historyDropdownOpen={historyDropdownOpen}
        setHistoryDropdownOpen={setHistoryDropdownOpen}
        historyDropdownRef={historyDropdownRef}
        tabContextMenuRef={tabContextMenuRef}
        modelMenuRef={modelMenuRef}
        agentMenuRef={agentMenuRef}
        selectedProject={selectedProject}
        setSelectedProject={setSelectedProject}
        docsOpen={docsOpen}
        setDocsOpen={setDocsOpen}
        onSelectConversation={(id) => setConversationId(id)}
        openOrSelectConversation={(id) => setConversationId(id)}
        handleDeleteConversation={(id) => { window.__E2E__.deleteCalls.push(id); }}
        reorderConversationTab={reorderConversationTab}
        availableModels={{}}
        selectedModel=""
        setSelectedModel={() => {}}
        modelMenuOpen={false}
        setModelMenuOpen={() => {}}
        agentMenuOpen={false}
        setAgentMenuOpen={() => {}}
        tabContextMenu={null}
        setTabContextMenu={() => {}}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
    );

    writeFileSync(
      htmlPath,
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./dist/bundle.js"></script></body></html>',
    );

    await new Promise((resolve, reject) => {
      webpack(
        {
          mode: 'development',
          devtool: false,
          context: root,
          entry: entryPath,
          output: { path: bundleDir, filename: 'bundle.js' },
          resolve: {
            ...baseWebpackConfig.resolve,
            alias: {
              ...(baseWebpackConfig.resolve?.alias || {}),
              './ChatConversationPanel.jsx': stubChatPanel,
              './ProjectWorkspace.jsx': stubProjectWs,
              './ProjectChatDock.jsx': stubProjectDock,
              './DocsWorkspace.jsx': stubDocsWs,
              './NewConversationMenu.jsx': stubNewConvMenu,
            },
          },
          module: {
            rules: [
              {
                test: /\.(js|jsx|mjs)$/,
                exclude: /node_modules/,
                use: {
                  loader: 'babel-loader',
                  options: {
                    presets: ['@babel/preset-env', ['@babel/preset-react', { runtime: 'automatic' }]],
                  },
                },
              },
              {
                test: /\.css$/,
                use: ['style-loader', 'css-loader'],
              },
            ],
          },
        },
        (err, stats) => {
          if (err) return reject(err);
          if (stats.hasErrors()) return reject(new Error(stats.toString('errors-only')));
          resolve();
        },
      );
    });

    writeFileSync(
      runnerPath,
      `
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const win = new BrowserWindow({
    width: 1100,
    height: 700,
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: false,
    },
  });
  win.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) console.error('[renderer]', msg);
  });

  await win.loadFile(${JSON.stringify(htmlPath)});
  win.webContents.focus();
  await sleep(120);
  const evalJS = (code) => win.webContents.executeJavaScript(code, true);
  const findMod = process.platform === 'darwin' ? 'meta' : 'control';
  const sendCmdF = async () => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: [findMod] });
    await sleep(20);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: [findMod] });
    await sleep(100);
  };

  // Wait for tabs and preloaded projects
  for (let i = 0; i < 40; i += 1) {
    const ok = await evalJS('document.querySelectorAll(".conversation-tab").length === 4 && document.querySelectorAll(".conv-sidebar-project--row").length === 3');
    if (ok) break;
    await sleep(50);
  }

  // 1. Real Electron Cmd/Ctrl+F opens sidebar
  const beforeCmdF = await evalJS('document.querySelector(".conv-sidebar").classList.contains("is-open")');
  await sendCmdF();
  const afterCmdF = await evalJS('document.querySelector(".conv-sidebar").classList.contains("is-open")');
  assert.equal(beforeCmdF, false);
  assert.equal(afterCmdF, true, 'Cmd/Ctrl+F opens sidebar');

  // 2. Mousedown / pointerdown on right chat area must NOT close sidebar; dragging > 6px and releasing must NOT close
  const pressAndDragOutside = await evalJS(\`(async () => {
    const area = document.querySelector('.chat-area');
    const r = area.getBoundingClientRect();
    const x = Math.round(r.left + 80);
    const y = Math.round(r.top + 80);
    area.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
    area.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 40));
    const openWhileDown = document.querySelector('.conv-sidebar').classList.contains('is-open');

    // Drag 24px on right area and release + synthetic click
    area.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: x + 24, clientY: y }));
    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: x + 24, clientY: y }));
    area.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: x + 24, clientY: y }));
    area.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: x + 24, clientY: y }));
    await new Promise((r) => setTimeout(r, 60));
    return {
      openWhileDown,
      openAfterRightDrag: document.querySelector('.conv-sidebar').classList.contains('is-open'),
    };
  })()\`);
  assert.equal(pressAndDragOutside.openWhileDown, true, 'mousedown on right must NOT close sidebar');
  assert.equal(pressAndDragOutside.openAfterRightDrag, true, 'drag on right must NOT close sidebar');

  // 3. Drag top conversation tab (tab-alpha) across tab bar onto collapsed Project p1 -> drop sets placement, keeps sidebar open, no reorder, no delete
  const dropOnProject = await evalJS(\`(async () => {
    const dt = new DataTransfer();
    const tabAlpha = document.querySelector('.conversation-tab[data-tab-id="tab-alpha"]');
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const tabsWrap = document.querySelector('.conversation-tabs-wrap');
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const tabRect = tabAlpha.getBoundingClientRect();
    const betaRect = tabBeta.getBoundingClientRect();

    // Pointer down + dragstart on tab-alpha
    tabAlpha.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 10, clientX: tabRect.left + 10, clientY: tabRect.top + 10 }));
    tabAlpha.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: tabRect.left + 10, clientY: tabRect.top + 10 }));
    tabAlpha.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabAlpha.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 10 }));
    await new Promise((r) => setTimeout(r, 30));

    // Cross over tab-beta so top reorder indicator activates first
    tabsWrap.dispatchEvent(new DragEvent('dragover', {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
      clientX: betaRect.right - 2,
      clientY: betaRect.top + 10,
    }));
    await new Promise((r) => setTimeout(r, 30));
    const hadTopReorderIndicator = Boolean(document.querySelector('.conversation-tab-drop-indicator'));

    // Enter Project p1 in sidebar
    p1Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const p1Highlighted = p1Row.classList.contains('is-drop-target');
    const topIndicatorClearedOnSidebarHover = !document.querySelector('.conversation-tab-drop-indicator');
    const openDuringDragOver = document.querySelector('.conv-sidebar').classList.contains('is-open');

    // Drop on Project p1
    p1Row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabAlpha.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 80));

    return {
      hadTopReorderIndicator,
      p1Highlighted,
      topIndicatorClearedOnSidebarHover,
      openDuringDragOver,
      openAfterDrop: document.querySelector('.conv-sidebar').classList.contains('is-open'),
      p1HighlightClearedAfterDrop: !p1Row.classList.contains('is-drop-target'),
      p1CountAfterDrop: p1Row.dataset.projectCount,
      placementRequests: window.__E2E__.placementRequests.slice(),
      reorderCalls: window.__E2E__.reorderCalls.slice(),
      deleteCalls: window.__E2E__.deleteCalls.slice(),
      tabOrder: window.__E2E__.getTabOrder(),
    };
  })()\`);
  assert.equal(dropOnProject.hadTopReorderIndicator, true, 'tab track initially armed reorder indicator');
  assert.equal(dropOnProject.p1Highlighted, true, 'project row highlights as drop target for top tab');
  assert.equal(dropOnProject.topIndicatorClearedOnSidebarHover, true, 'top reorder indicator clears when entering sidebar target');
  assert.equal(dropOnProject.openDuringDragOver, true, 'sidebar remains open during top tab drag');
  assert.equal(dropOnProject.openAfterDrop, true, 'sidebar remains open after dropping tab on project');
  assert.equal(dropOnProject.p1HighlightClearedAfterDrop, true);
  assert.equal(dropOnProject.p1CountAfterDrop, '2', 'p1 now has existing + tab-alpha');
  assert.deepEqual(
    dropOnProject.placementRequests.map(({ cid, body }) => ({ cid, body })),
    [{ cid: 'tab-alpha', body: { flowtask_project_id: 'p1', flowtask_folder_id: null } }],
  );
  assert.deepEqual(dropOnProject.reorderCalls, [], 'dropping tab in sidebar must NOT reorder top tabs');
  assert.deepEqual(dropOnProject.deleteCalls, [], 'dropping tab must NEVER delete conversation');
  assert.deepEqual(dropOnProject.tabOrder, ['tab-alpha', 'tab-beta', 'tab-fresh', 'tab-fresh-fail']);

  // 4. Drag fresh top tab (tab-fresh, not yet in historyList) -> hover collapsed Project p2 to spring-load expand -> drop on nested folder f-nested
  const dropOnNestedFolder = await evalJS(\`(async () => {
    const dt = new DataTransfer();
    const tabFresh = document.querySelector('.conversation-tab[data-tab-id="tab-fresh"]');
    const p2Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p2"]');
    const p2ExpandedBefore = p2Row.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded');

    tabFresh.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11, clientX: 520, clientY: 16 }));
    tabFresh.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabFresh.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 11 }));

    // Hover over collapsed p2 for >450ms -> spring-loaded auto-expand loads f-nested
    p2Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 560));
    const p2ExpandedAfterHover = p2Row.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded');
    const folderRow = document.querySelector('.conv-sidebar-folder[data-folder-id="f-nested"]');
    if (!folderRow) throw new Error('nested folder f-nested not rendered after spring-loaded project expand');

    // Leave p2, enter f-nested, verify internal child dragleave does not flicker off highlight
    p2Row.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: folderRow }));
    folderRow.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const childBtn = folderRow.querySelector('.conv-sidebar-project-main');
    folderRow.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: childBtn }));
    await new Promise((r) => setTimeout(r, 20));
    const folderStillHighlightedAcrossChild = folderRow.classList.contains('is-drop-target');

    // Drop on f-nested
    folderRow.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabFresh.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 90));

    const freshRowInFolder = document.querySelector('.conv-sidebar-item.is-indented2[data-conv-id="tab-fresh"]');
    return {
      p2ExpandedBefore,
      p2ExpandedAfterHover,
      folderStillHighlightedAcrossChild,
      openAfterFolderDrop: document.querySelector('.conv-sidebar').classList.contains('is-open'),
      folderExpandedAfterDrop: folderRow.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded'),
      freshRowVisibleInNestedFolder: Boolean(freshRowInFolder),
      lastRequest: window.__E2E__.placementRequests.at(-1),
      requestCount: window.__E2E__.placementRequests.length,
      reorderCallsCount: window.__E2E__.reorderCalls.length,
      deleteCallsCount: window.__E2E__.deleteCalls.length,
    };
  })()\`);
  assert.equal(dropOnNestedFolder.p2ExpandedBefore, 'false');
  assert.equal(dropOnNestedFolder.p2ExpandedAfterHover, 'true', 'hovering collapsed project during drag auto-expands it');
  assert.equal(dropOnNestedFolder.folderStillHighlightedAcrossChild, true, 'dragleave to child element does not flicker highlight');
  assert.equal(dropOnNestedFolder.openAfterFolderDrop, true, 'sidebar stays open after folder drop');
  assert.equal(dropOnNestedFolder.folderExpandedAfterDrop, 'true', 'target nested folder auto-expands');
  assert.equal(dropOnNestedFolder.freshRowVisibleInNestedFolder, true, 'fresh top tab appears inside target nested folder');
  assert.deepEqual(
    { cid: dropOnNestedFolder.lastRequest.cid, body: dropOnNestedFolder.lastRequest.body },
    { cid: 'tab-fresh', body: { flowtask_project_id: 'p2', flowtask_folder_id: 'f-nested' } },
  );
  assert.equal(dropOnNestedFolder.requestCount, 2);
  assert.equal(dropOnNestedFolder.reorderCallsCount, 0);
  assert.equal(dropOnNestedFolder.deleteCallsCount, 0);

  // 5. Drag cancel (drag over project then Escape / dragend without drop) -> keeps sidebar open, clears highlight, zero requests
  const cancelCheck = await evalJS(\`(async () => {
    const beforeReqs = window.__E2E__.placementRequests.length;
    const dt = new DataTransfer();
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    tabBeta.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, clientX: 460, clientY: 16 }));
    tabBeta.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabBeta.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 12 }));
    p1Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const highlightedBeforeCancel = p1Row.classList.contains('is-drop-target');
    // Cancel via Escape + dragend
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    tabBeta.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 60));
    return {
      highlightedBeforeCancel,
      highlightedAfterCancel: p1Row.classList.contains('is-drop-target'),
      openAfterCancel: document.querySelector('.conv-sidebar').classList.contains('is-open'),
      reqDelta: window.__E2E__.placementRequests.length - beforeReqs,
      reorderCallsCount: window.__E2E__.reorderCalls.length,
    };
  })()\`);
  assert.equal(cancelCheck.highlightedBeforeCancel, true);
  assert.equal(cancelCheck.highlightedAfterCancel, false, 'cancel clears drop target highlight');
  assert.equal(cancelCheck.openAfterCancel, true, 'drag cancel keeps sidebar open');
  assert.equal(cancelCheck.reqDelta, 0, 'drag cancel sends zero placement requests');
  assert.equal(cancelCheck.reorderCallsCount, 0);

  // 6. Duplicate in-flight guard + API failure rollback + visible error alert (and NEVER deletes conv)
  const dedupeAndFail = await evalJS(\`(async () => {
    const beforeReqs = window.__E2E__.placementRequests.length;
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const p1CountBefore = p1Row.dataset.projectCount;
    window.__E2E__.failNextPlacement = { status: 500, detail: '模拟归属写入失败', defer: true };

    const dropOnce = () => {
      const dt = new DataTransfer();
      tabBeta.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      p1Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      p1Row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tabBeta.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    };

    // Fire two identical drops rapidly while first is in flight
    dropOnce();
    dropOnce();
    await new Promise((r) => setTimeout(r, 50));
    const reqDeltaWhileInFlight = window.__E2E__.placementRequests.length - beforeReqs;
    const p1CountOptimistic = p1Row.dataset.projectCount;

    // Resolve deferred 500 failure
    const resolve = window.__E2E__.pendingPlacementResolvers.shift();
    resolve?.();
    await new Promise((r) => setTimeout(r, 80));

    const alertText = document.querySelector('.conv-sidebar-empty--error[role="alert"]')?.textContent?.trim() || null;
    const p1CountAfterRollback = p1Row.dataset.projectCount;
    const betaStillInRecent = Boolean(document.querySelector('.conv-sidebar-item[data-conv-id="tab-beta"]'));
    return {
      p1CountBefore,
      reqDeltaWhileInFlight,
      p1CountOptimistic,
      p1CountAfterRollback,
      alertText,
      betaStillInRecent,
      deleteCallsCount: window.__E2E__.deleteCalls.length,
    };
  })()\`);
  assert.equal(dedupeAndFail.reqDeltaWhileInFlight, 1, 'identical in-flight placement request is deduplicated');
  assert.equal(dedupeAndFail.p1CountOptimistic, '3', 'optimistic update applied immediately');
  assert.equal(dedupeAndFail.p1CountAfterRollback, dedupeAndFail.p1CountBefore, 'failed placement rolls back cleanly');
  assert.match(dedupeAndFail.alertText || '', /设置对话归属失败.*模拟归属写入失败/);
  assert.equal(dedupeAndFail.betaStillInRecent, true, 'conversation remains intact after rollback');
  assert.equal(dedupeAndFail.deleteCallsCount, 0, 'failed placement NEVER deletes conversation');

  // 6b. Adversarial P1 (2B + 2E): delayed different-target double failures (p1 then p2, 100ms apart)
  //     must serialize, roll back to confirmed baseline (recent / none), and NEVER leave phantom p1 override!
  const adversarialP1 = await evalJS(\`(async () => {
    const dropTo = (cid, pid) => {
      const dt = new DataTransfer();
      const tab = document.querySelector('.conversation-tab[data-tab-id="' + cid + '"]');
      const row = document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"]');
      tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tab.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    };
    const inspectCid = (cid) => {
      const recentSection = [...document.querySelectorAll('.conv-sidebar-section')].find((el) => el.querySelector('.conv-sidebar-section-title')?.textContent?.includes('近期对话'));
      const inRecent = Boolean(recentSection?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]'));
      const inP1 = Boolean(document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]'));
      const inP2 = Boolean(document.querySelector('.conv-sidebar-project--row[data-project-id="p2"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]'));
      const errText = document.querySelector('.conv-sidebar-empty--error[role="alert"]')?.textContent?.trim() || null;
      return { inRecent, inP1, inP2, errText };
    };

    // Ensure p1 is expanded so child rows are directly inspectable too
    const p1Main = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-main');
    if (p1Main.getAttribute('aria-expanded') !== 'true') {
      p1Main.click();
      await new Promise((r) => setTimeout(r, 60));
    }

    // 2B: tab-beta -> p1 (slow 500), 100ms later -> p2 (500)
    const beforeReqs = window.__E2E__.placementRequests.length;
    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-beta', defer: true, status: 500, detail: 'r1 fail' },
      { cid: 'tab-beta', defer: true, status: 500, detail: 'r2 fail' },
    );
    dropTo('tab-beta', 'p1');
    await new Promise((r) => setTimeout(r, 100));
    dropTo('tab-beta', 'p2');
    await new Promise((r) => setTimeout(r, 60));
    const reqsWhileR1InFlight = window.__E2E__.placementRequests.length - beforeReqs;
    const optimisticAfterSecondDrop = inspectCid('tab-beta');
    // Resolve r1 (500), then r2 starts and we resolve r2 (500)
    window.__E2E__.pendingPlacementResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 60));
    const reqsAfterR1Settled = window.__E2E__.placementRequests.length - beforeReqs;
    window.__E2E__.pendingPlacementResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 80));
    window.__E2E__.syncHistoryFromServer();
    await new Promise((r) => setTimeout(r, 60));
    const afterDoubleFailBeta = inspectCid('tab-beta');

    // 2E: fresh unsynced tab-fresh-fail -> p1 (slow 500), 100ms later -> p2 (500)
    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-fresh-fail', defer: true, status: 500, detail: 'f1 fail' },
      { cid: 'tab-fresh-fail', defer: true, status: 500, detail: 'f2 fail' },
    );
    dropTo('tab-fresh-fail', 'p1');
    await new Promise((r) => setTimeout(r, 100));
    dropTo('tab-fresh-fail', 'p2');
    await new Promise((r) => setTimeout(r, 60));
    window.__E2E__.pendingPlacementResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 60));
    window.__E2E__.pendingPlacementResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 80));
    const afterDoubleFailFresh = inspectCid('tab-fresh-fail');

    // 2F (P2): tab-beta -> p1 (slow 200), 100ms later -> p2 (fast 200) -> server MUST finish at p2 matching UI!
    const before2F = window.__E2E__.placementRequests.length;
    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-beta', defer: true, status: 200 },
      { cid: 'tab-beta', defer: false, status: 200 },
    );
    dropTo('tab-beta', 'p1');
    await new Promise((r) => setTimeout(r, 100));
    dropTo('tab-beta', 'p2');
    await new Promise((r) => setTimeout(r, 60));
    const reqs2FBeforeR1Done = window.__E2E__.placementRequests.length - before2F;
    window.__E2E__.pendingPlacementResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 120));
    const after2F = inspectCid('tab-beta');
    const serverTruth2F = { ...window.__E2E__.serverPlacements['tab-beta'] };
    const sent2F = window.__E2E__.placementRequests.slice(before2F).map((r) => r.body.flowtask_project_id);

    // 2D concurrent: tab-beta (now confirmed in p2) -> p1 (200) then -> recent (500) -> rolls back to confirmed p1!
    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-beta', defer: true, status: 200 },
      { cid: 'tab-beta', defer: false, status: 500, detail: 'move-back fail' },
    );
    dropTo('tab-beta', 'p1');
    await new Promise((r) => setTimeout(r, 100));
    // Drop on recent while p1 is in flight
    const recentSec = [...document.querySelectorAll('.conv-sidebar-section')].find((el) => el.querySelector('.conv-sidebar-section-title')?.textContent?.includes('近期对话'));
    const dtRec = new DataTransfer();
    const tabBetaEl = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    tabBetaEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dtRec }));
    recentSec.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dtRec }));
    recentSec.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dtRec }));
    tabBetaEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dtRec }));
    await new Promise((r) => setTimeout(r, 40));
    window.__E2E__.pendingPlacementResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 120));
    const after2DConcurrent = inspectCid('tab-beta');
    const serverTruth2D = { ...window.__E2E__.serverPlacements['tab-beta'] };

    return {
      reqsWhileR1InFlight,
      optimisticAfterSecondDrop,
      reqsAfterR1Settled,
      afterDoubleFailBeta,
      afterDoubleFailFresh,
      reqs2FBeforeR1Done,
      after2F,
      serverTruth2F,
      sent2F,
      after2DConcurrent,
      serverTruth2D,
    };
  })()\`);
  assert.equal(adversarialP1.reqsWhileR1InFlight, 1, 'P2: r2 waits for r1 instead of racing in parallel');
  assert.equal(adversarialP1.optimisticAfterSecondDrop.inP2, true, 'UI immediately previews latest target p2');
  assert.equal(adversarialP1.reqsAfterR1Settled, 2, 'r2 dispatches once r1 settles');
  assert.equal(adversarialP1.afterDoubleFailBeta.inRecent, true, 'P1(2B): double failure rolls back to Recent');
  assert.equal(adversarialP1.afterDoubleFailBeta.inP1, false, 'P1(2B): no phantom p1 after double failure');
  assert.equal(adversarialP1.afterDoubleFailBeta.inP2, false);
  assert.match(adversarialP1.afterDoubleFailBeta.errText || '', /r2 fail/);
  assert.equal(adversarialP1.afterDoubleFailFresh.inP1, false, 'P1(2E): fresh tab double failure leaves no phantom p1');
  assert.equal(adversarialP1.afterDoubleFailFresh.inP2, false);
  assert.equal(adversarialP1.reqs2FBeforeR1Done, 1, 'P2(2F): p2 strictly serialized after p1');
  assert.deepEqual(adversarialP1.sent2F, ['p1', 'p2'], 'P2(2F): server receives p1 then p2 in exact user intent order');
  assert.equal(adversarialP1.after2F.inP2, true, 'P2(2F): UI ends at p2');
  assert.deepEqual(adversarialP1.serverTruth2F, { flowtask_project_id: 'p2', flowtask_folder_id: null }, 'P2(2F): server truth matches UI p2');
  assert.equal(adversarialP1.after2DConcurrent.inP1, true, 'P1(2D): concurrent r1=200 then r2=500 rolls back to confirmed p1');
  assert.equal(adversarialP1.after2DConcurrent.inRecent, false);
  assert.deepEqual(adversarialP1.serverTruth2D, { flowtask_project_id: 'p1', flowtask_folder_id: null });

  // 6c. Adversarial P3 (11): dragging top tab across tab bar and dropping on sidebar non-drop zone (search input / header)
  //     must suppress top reorder indicator, NOT reorder top tabs, NOT paste into search box, and keep sidebar open
  const adversarialP3 = await evalJS(\`(async () => {
    const beforeReorders = window.__E2E__.reorderCalls.length;
    const beforeReqs = window.__E2E__.placementRequests.length;
    const dt = new DataTransfer();
    const tabAlpha = document.querySelector('.conversation-tab[data-tab-id="tab-alpha"]');
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const tabsWrap = document.querySelector('.conversation-tabs-wrap');
    const searchInput = document.querySelector('.conv-sidebar-search-input');
    const betaRect = tabBeta.getBoundingClientRect();

    tabAlpha.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabsWrap.dispatchEvent(new DragEvent('dragover', {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
      clientX: betaRect.right - 2,
      clientY: betaRect.top + 10,
    }));
    await new Promise((r) => setTimeout(r, 30));
    const hadIndicator = Boolean(document.querySelector('.conversation-tab-drop-indicator'));

    // Move directly over sidebar search input (non-drop-target area) and release
    searchInput.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const indicatorClearedOnSearchHover = !document.querySelector('.conversation-tab-drop-indicator');
    searchInput.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabAlpha.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 60));

    return {
      hadIndicator,
      indicatorClearedOnSearchHover,
      reorderDelta: window.__E2E__.reorderCalls.length - beforeReorders,
      reqDelta: window.__E2E__.placementRequests.length - beforeReqs,
      searchValue: searchInput.value,
      openAfter: document.querySelector('.conv-sidebar').classList.contains('is-open'),
    };
  })()\`);
  assert.equal(adversarialP3.hadIndicator, true);
  assert.equal(adversarialP3.indicatorClearedOnSearchHover, true, 'P3: hovering sidebar search/header clears top tab reorder line');
  assert.equal(adversarialP3.reorderDelta, 0, 'P3: dropping on sidebar non-drop-target must NOT reorder top tabs');
  assert.equal(adversarialP3.reqDelta, 0, 'P3: dropping on sidebar search/header sends zero placement requests');
  assert.equal(adversarialP3.searchValue, '', 'P3: dropping on search input must NOT paste tab ID text');
  assert.equal(adversarialP3.openAfter, true, 'P3: sidebar stays open');

  // 6d. Adversarial 5B + 5C (stale intermediate refresh after 2 confirmed moves must NOT revert; external move MUST sync)
  const adversarial5B5C = await evalJS(\`(async () => {
    const dropTo = (cid, pid) => {
      const dt = new DataTransfer();
      const tab = document.querySelector('.conversation-tab[data-tab-id="' + cid + '"]');
      const row = document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"]');
      tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tab.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    };
    const ensureExp = async (pid) => {
      const btn = document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"] .conv-sidebar-project-main');
      if (btn && btn.getAttribute('aria-expanded') !== 'true') {
        btn.click();
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const whereIs = (cid) => ({
      p1: Boolean(document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]')),
      p2: Boolean(document.querySelector('.conv-sidebar-project--row[data-project-id="p2"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]')),
      p3: Boolean(document.querySelector('.conv-sidebar-project--row[data-project-id="p3"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]')),
    });

    await ensureExp('p1');
    await ensureExp('p2');
    await ensureExp('p3');

    // Inject fresh baseline history with tab-beta at null/null, then confirm p1 (200) -> confirm p2 (200)
    const baseHist = [
      { id: 'tab-alpha', title: 'Top Tab Alpha', updated_at: '2026-12-17T06:00:00.000Z', flowtask_project_id: 'p1', flowtask_folder_id: null },
      { id: 'tab-beta', title: 'Top Tab Beta', updated_at: '2026-12-17T05:50:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
      { id: 'p1-existing', title: 'Existing In P1', updated_at: '2026-12-17T05:00:00.000Z', flowtask_project_id: 'p1', flowtask_folder_id: null },
    ];
    window.__E2E__.injectHistoryList(baseHist);
    await new Promise((r) => setTimeout(r, 60));

    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-beta', defer: false, status: 200 },
      { cid: 'tab-beta', defer: false, status: 200 },
    );
    dropTo('tab-beta', 'p1');
    await new Promise((r) => setTimeout(r, 80));
    dropTo('tab-beta', 'p2');
    await new Promise((r) => setTimeout(r, 80));
    const beforeStale = whereIs('tab-beta');

    // Stale intermediate refresh #1 arrives late with tab-beta at p1 -> MUST STAY at p2!
    window.__E2E__.injectHistoryList(
      baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: 'p1', flowtask_folder_id: null } : c)),
    );
    await new Promise((r) => setTimeout(r, 80));
    const afterStaleP1 = whereIs('tab-beta');

    // Genuine external move arrives with tab-beta at p3 -> MUST sync to p3!
    window.__E2E__.injectHistoryList(
      baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: 'p3', flowtask_folder_id: null } : c)),
    );
    await new Promise((r) => setTimeout(r, 80));
    const afterExternalP3 = whereIs('tab-beta');

    // 5D-2 & 5D-3 (Causal epoch mode, mirroring real index.js loadHistoryList):
    // Start slow pre-confirm GET (epochPre), confirm null -> p1 (200) -> p2 (200),
    // late pre-confirm GET returns stale p1 (MUST NOT revert), then post-confirm authoritative GET returns p1 (5D-3) -> MUST adopt on Refresh #1!
    window.__E2E__.injectHistoryList(baseHist, window.__E2E__.beginCausalHistoryFetch());
    await new Promise((r) => setTimeout(r, 60));
    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-beta', defer: false, status: 200 },
      { cid: 'tab-beta', defer: false, status: 200 },
    );
    dropTo('tab-beta', 'p1');
    await new Promise((r) => setTimeout(r, 80));
    const preP2FetchEpoch = window.__E2E__.beginCausalHistoryFetch();
    dropTo('tab-beta', 'p2');
    await new Promise((r) => setTimeout(r, 80));
    // Late pre-P2 GET arrives with stale p1 -> MUST STAY at p2
    window.__E2E__.injectHistoryList(
      baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: 'p1', flowtask_folder_id: null } : c)),
      preP2FetchEpoch,
    );
    await new Promise((r) => setTimeout(r, 60));
    const causalAfterPreP2Stale = whereIs('tab-beta');
    // Authoritative post-P2 GET (started after p2 confirmed) returns external move back to historical p1 (5D-3) -> MUST adopt on Refresh #1!
    const postP2AuthEpoch = window.__E2E__.beginCausalHistoryFetch();
    window.__E2E__.injectHistoryList(
      baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: 'p1', flowtask_folder_id: null } : c)),
      postP2AuthEpoch,
    );
    await new Promise((r) => setTimeout(r, 60));
    const causal5D3FirstRefresh = whereIs('tab-beta');

    // 5D-2 (Causal epoch mode): external device moves tab-beta back to Recent (null/null) -> MUST adopt on Refresh #1!
    const postP1ToRecentEpoch = window.__E2E__.beginCausalHistoryFetch();
    window.__E2E__.injectHistoryList(
      baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: null, flowtask_folder_id: null } : c)),
      postP1ToRecentEpoch,
    );
    await new Promise((r) => setTimeout(r, 60));
    const recentSection = [...document.querySelectorAll('.conv-sidebar-section')].find((el) => el.querySelector('.conv-sidebar-section-title')?.textContent?.includes('近期对话'));
    const causal5D2InRecent = Boolean(recentSection?.querySelector('.conv-sidebar-item[data-conv-id="tab-beta"]'));
    const causal5D2Where = whereIs('tab-beta');

    // 5D-2 & 5D-3 (Fallback mode WITHOUT historyFetchEpoch, reproducing reviewer 3-refresh probe):
    // Local moves tab-beta null -> p1 (200) -> p2 (200), then external device moves back to p1 and 3 refreshes arrive without epoch
    window.__E2E__.injectHistoryList(baseHist, null);
    await new Promise((r) => setTimeout(r, 60));
    window.__E2E__.placementRuleQueue.push(
      { cid: 'tab-beta', defer: false, status: 200 },
      { cid: 'tab-beta', defer: false, status: 200 },
    );
    dropTo('tab-beta', 'p1');
    await new Promise((r) => setTimeout(r, 70));
    dropTo('tab-beta', 'p2');
    await new Promise((r) => setTimeout(r, 70));
    for (let i = 0; i < 3; i += 1) {
      window.__E2E__.injectHistoryList(
        baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: 'p1', flowtask_folder_id: null } : c)),
        null,
      );
      await new Promise((r) => setTimeout(r, 40));
    }
    const fallback5D3After3Refreshes = whereIs('tab-beta');

    // Now move tab-beta from p1 -> p2, then external device moves back to Recent (null/null) with 3 refreshes without epoch
    window.__E2E__.placementRuleQueue.push({ cid: 'tab-beta', defer: false, status: 200 });
    dropTo('tab-beta', 'p2');
    await new Promise((r) => setTimeout(r, 70));
    for (let i = 0; i < 3; i += 1) {
      window.__E2E__.injectHistoryList(
        baseHist.map((c) => (c.id === 'tab-beta' ? { ...c, flowtask_project_id: null, flowtask_folder_id: null } : c)),
        null,
      );
      await new Promise((r) => setTimeout(r, 40));
    }
    const fallback5D2Where = whereIs('tab-beta');
    const fallback5D2InRecent = Boolean(recentSection?.querySelector('.conv-sidebar-item[data-conv-id="tab-beta"]'));

    return {
      beforeStale,
      afterStaleP1,
      afterExternalP3,
      causalAfterPreP2Stale,
      causal5D3FirstRefresh,
      causal5D2InRecent,
      causal5D2Where,
      fallback5D3After3Refreshes,
      fallback5D2Where,
      fallback5D2InRecent,
    };
  })()\`);
  assert.deepEqual(adversarial5B5C.beforeStale, { p1: false, p2: true, p3: false });
  assert.deepEqual(adversarial5B5C.afterStaleP1, { p1: false, p2: true, p3: false }, '5B: stale intermediate p1 refresh must NOT revert confirmed p2');
  assert.deepEqual(adversarial5B5C.afterExternalP3, { p1: false, p2: false, p3: true }, '5C: genuine external move to p3 syncs cleanly');
  assert.deepEqual(adversarial5B5C.causalAfterPreP2Stale, { p1: false, p2: true, p3: false }, '5B causal: pre-confirm epoch stale p1 ignored');
  assert.deepEqual(adversarial5B5C.causal5D3FirstRefresh, { p1: true, p2: false, p3: false }, '5D-3 causal: post-confirm refresh adopts move back to p1 on Refresh #1');
  assert.equal(adversarial5B5C.causal5D2InRecent, true, '5D-2 causal: post-confirm refresh adopts move back to Recent on Refresh #1');
  assert.deepEqual(adversarial5B5C.causal5D2Where, { p1: false, p2: false, p3: false });
  assert.deepEqual(adversarial5B5C.fallback5D3After3Refreshes, { p1: true, p2: false, p3: false }, '5D-3 fallback: bounded grace converges to historical p1');
  assert.equal(adversarial5B5C.fallback5D2InRecent, true, '5D-2 fallback: bounded grace converges to Recent');
  assert.deepEqual(adversarial5B5C.fallback5D2Where, { p1: false, p2: false, p3: false });

  // 6e. Adversarial 4A + 4B + 4C (account switch credential isolation, override isolation, and error banner isolation)
  const adversarial4ABC = await evalJS(\`(async () => {
    const dropTo = (cid, pid) => {
      const dt = new DataTransfer();
      const tab = document.querySelector('.conversation-tab[data-tab-id="' + cid + '"]');
      const row = document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"]');
      tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tab.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    };

    const acctATabs = [
      { id: 'conv-acct-a', title: 'Acct A Conv 1', updated_at: '2026-12-17T06:00:00.000Z' },
      { id: 'conv-acct-a2', title: 'Acct A Conv 2', updated_at: '2026-12-17T05:55:00.000Z' },
    ];
    const acctAHist = [
      { id: 'conv-acct-a', title: 'Acct A Conv 1', updated_at: '2026-12-17T06:00:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
      { id: 'conv-acct-a2', title: 'Acct A Conv 2', updated_at: '2026-12-17T05:55:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
    ];
    const acctASession = { server_base_url: 'https://flops.example.test', access_token: 'tok-e2e', user_id: 'u-e2e' };

    const acctBTabs = [
      { id: 'conv-acct-b', title: 'Acct B Conv 1', updated_at: '2026-12-17T06:05:00.000Z' },
      { id: 'conv-acct-b2', title: 'Acct B Conv 2', updated_at: '2026-12-17T06:02:00.000Z' },
    ];
    const acctBHist = [
      { id: 'conv-acct-b', title: 'Acct B Conv 1', updated_at: '2026-12-17T06:05:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
      { id: 'conv-acct-b2', title: 'Acct B Conv 2', updated_at: '2026-12-17T06:02:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
    ];
    const acctBSession = { server_base_url: 'https://flops.example.test', access_token: 'tok-acct-b', user_id: 'u-acct-b' };

    window.__E2E__.switchAccount({ nextSession: acctASession, nextTabs: acctATabs, nextHistory: acctAHist });
    await new Promise((r) => setTimeout(r, 80));

    const beforeAcctReqs = window.__E2E__.placementRequests.length;
    // 4A: acctA starts p1 (deferred 200) and queues p2 on conv-acct-a
    // 4B: acctA also starts slow p1 (deferred 200) on conv-acct-a2
    window.__E2E__.placementRuleQueue.push(
      { cid: 'conv-acct-a', defer: true, status: 200 },
      { cid: 'conv-acct-a2', defer: true, status: 200 },
    );
    dropTo('conv-acct-a', 'p1');
    await new Promise((r) => setTimeout(r, 40));
    dropTo('conv-acct-a', 'p2');
    dropTo('conv-acct-a2', 'p1');
    await new Promise((r) => setTimeout(r, 60));

    // Switch to Account B while Account A has 2 in-flight requests + 1 queued request
    window.__E2E__.switchAccount({ nextSession: acctBSession, nextTabs: acctBTabs, nextHistory: acctBHist });
    for (let i = 0; i < 30; i += 1) {
      if (document.querySelector('.conv-sidebar-project--row[data-project-id="pb1"]')) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    // Expand pb1 to inspect child item directly
    const pb1Btn = document.querySelector('.conv-sidebar-project--row[data-project-id="pb1"] .conv-sidebar-project-main');
    if (pb1Btn.getAttribute('aria-expanded') !== 'true') {
      pb1Btn.click();
      await new Promise((r) => setTimeout(r, 50));
    }

    // Account B places conv-acct-b into pb1 (200)
    window.__E2E__.placementRuleQueue.push({ cid: 'conv-acct-b', defer: false, status: 200 });
    dropTo('conv-acct-b', 'pb1');
    await new Promise((r) => setTimeout(r, 80));
    const bInPb1BeforeASettles = Boolean(
      document.querySelector('.conv-sidebar-project--row[data-project-id="pb1"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="conv-acct-b"]'),
    );

    // Resolve BOTH late Account A requests now while Account B is active!
    while (window.__E2E__.pendingPlacementResolvers.length > 0) {
      window.__E2E__.pendingPlacementResolvers.shift()?.();
    }
    await new Promise((r) => setTimeout(r, 120));

    const bInPb1AfterASettles = Boolean(
      document.querySelector('.conv-sidebar-project--row[data-project-id="pb1"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="conv-acct-b"]'),
    );
    const acctALogs = window.__E2E__.placementRequests
      .slice(beforeAcctReqs)
      .filter((r) => r.cid === 'conv-acct-a' || r.cid === 'conv-acct-a2');

    // 4C: trigger placement failure on Account B -> error visible -> switch back to Account A while sidebar open -> error MUST clear!
    window.__E2E__.placementRuleQueue.push({ cid: 'conv-acct-b2', defer: false, status: 500, detail: 'accountB error' });
    dropTo('conv-acct-b2', 'pb2');
    await new Promise((r) => setTimeout(r, 80));
    const errOnB = document.querySelector('.conv-sidebar-empty--error[role="alert"]')?.textContent?.trim() || null;

    // Switch back to Account A with sidebar still open
    window.__E2E__.switchAccount({ nextSession: acctASession, nextTabs: acctATabs, nextHistory: acctAHist });
    for (let i = 0; i < 30; i += 1) {
      if (document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]')) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 60));
    const errLeakedToA = document.querySelector('.conv-sidebar-empty--error[role="alert"]')?.textContent?.trim() || null;

    return {
      bInPb1BeforeASettles,
      bInPb1AfterASettles,
      acctALogs,
      errOnB,
      errLeakedToA,
    };
  })()\`);
  assert.equal(adversarial4ABC.bInPb1BeforeASettles, true);
  assert.equal(adversarial4ABC.bInPb1AfterASettles, true, '4B: Account A late settle must NOT wipe Account B overrides');
  assert.equal(
    adversarial4ABC.acctALogs.some((r) => r.auth.includes('tok-acct-b')),
    false,
    '4A: Account A must NEVER send requests with Account B token',
  );
  assert.equal(
    adversarial4ABC.acctALogs.filter((r) => r.cid === 'conv-acct-a').length,
    1,
    '4A: Account A queued p2 cancelled on switch and never dispatched',
  );
  assert.match(adversarial4ABC.errOnB || '', /accountB error/);
  assert.equal(adversarial4ABC.errLeakedToA, null, '4C: Account B error banner must clear immediately on switch to Account A');

  // 6f. Adversarial ACCT_4B_4C_4D (empty switch-back first frame) + NO_EPOCH_2 (unrelated delete) + NO_EPOCH_3 (epoch=0)
  const adversarialEmptyAndNoEpoch = await evalJS(\`(async () => {
    const dropTo = (cid, pid) => {
      const dt = new DataTransfer();
      const tab = document.querySelector('.conversation-tab[data-tab-id="' + cid + '"]');
      const row = document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"]');
      tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tab.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    };
    const inProj = (pid, cid) => Boolean(
      document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"]')?.parentElement?.querySelector('.conv-sidebar-item[data-conv-id="' + cid + '"]'),
    );

    const acctASession = { server_base_url: 'https://flops.example.test', access_token: 'tok-e2e', user_id: 'u-e2e' };
    const acctBSession = { server_base_url: 'https://flops.example.test', access_token: 'tok-acct-b', user_id: 'u-acct-b' };

    // Ensure p1 is expanded for Account A
    const p1Btn = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-main');
    if (p1Btn && p1Btn.getAttribute('aria-expanded') !== 'true') {
      p1Btn.click();
      await new Promise((r) => setTimeout(r, 50));
    }

    // ACCT_4B_4C_4D: confirm conv-switch-keep -> p1, switch A -> B -> A with empty first frame [],
    // then deliver a pre-confirm stale snapshot -> MUST STILL show in p1!
    const convKeep = { id: 'conv-switch-keep', title: 'Switch Keep', updated_at: '2026-12-17T06:10:00.000Z', flowtask_project_id: null, flowtask_folder_id: null };
    const convDel = { id: 'conv-unrelated-del', title: 'Unrelated Del', updated_at: '2026-12-17T06:09:00.000Z', flowtask_project_id: null, flowtask_folder_id: null };
    const convZero = { id: 'conv-epoch-zero', title: 'Epoch Zero', updated_at: '2026-12-17T06:08:00.000Z', flowtask_project_id: null, flowtask_folder_id: null };
    const tabsA = [
      { id: convKeep.id, title: convKeep.title, updated_at: convKeep.updated_at },
      { id: convDel.id, title: convDel.title, updated_at: convDel.updated_at },
      { id: convZero.id, title: convZero.title, updated_at: convZero.updated_at },
    ];
    const preEpochA = window.__E2E__.beginCausalHistoryFetch();
    const initHistA = [convKeep, convDel, convZero];
    window.__E2E__.switchAccount({ nextSession: acctASession, nextTabs: tabsA, nextHistory: initHistA });
    window.__E2E__.injectHistoryList(initHistA, preEpochA);
    await new Promise((r) => setTimeout(r, 60));

    window.__E2E__.placementRuleQueue.push({ cid: convKeep.id, defer: false, status: 200 });
    dropTo(convKeep.id, 'p1');
    await new Promise((r) => setTimeout(r, 80));

    // Switch A -> B -> A with empty first frame (historyList = [], historyFetchEpoch = null)
    window.__E2E__.switchAccount({ nextSession: acctBSession, nextTabs: [], nextHistory: [] });
    await new Promise((r) => setTimeout(r, 60));
    window.__E2E__.switchAccount({ nextSession: acctASession, nextTabs: tabsA, nextHistory: [] });
    window.__E2E__.injectHistoryList([], null);
    await new Promise((r) => setTimeout(r, 60));

    // Now pre-confirm stale history arrives for A -> override MUST have survived the empty frame!
    window.__E2E__.injectHistoryList(
      initHistA.map((c) => ({ ...c })),
      preEpochA,
    );
    await new Promise((r) => setTimeout(r, 60));
    const survivedEmptySwitchBack = inProj('p1', convKeep.id);

    // NO_EPOCH_2: in no-epoch mode, deleting convDel via filter MUST NOT burn convKeep's 1-shot grace
    const noEpochList = [convKeep, convDel, convZero];
    window.__E2E__.injectHistoryList(noEpochList, null);
    await new Promise((r) => setTimeout(r, 60));
    // Re-confirm convKeep -> p1 cleanly in no-epoch mode after syncing back to Recent
    window.__E2E__.injectHistoryList(noEpochList.map((c) => ({ ...c })), null);
    await new Promise((r) => setTimeout(r, 60));
    window.__E2E__.injectHistoryList(noEpochList, null);
    await new Promise((r) => setTimeout(r, 50));
    window.__E2E__.placementRuleQueue.push({ cid: convKeep.id, defer: false, status: 200 });
    dropTo(convKeep.id, 'p1');
    await new Promise((r) => setTimeout(r, 80));

    // Local delete of convDel preserves exact JS object ref of convKeep
    window.__E2E__.injectHistoryList(noEpochList.filter((c) => c.id !== convDel.id), null);
    await new Promise((r) => setTimeout(r, 60));
    const keptAfterUnrelatedDelete = inProj('p1', convKeep.id);

    // 1st fresh stale refresh (new object) STILL uses intact 1-shot grace and holds p1!
    window.__E2E__.injectHistoryList([{ ...convKeep }, { ...convZero }], null);
    await new Promise((r) => setTimeout(r, 60));
    const keptAfterFirstStaleFollowingDelete = inProj('p1', convKeep.id);

    // NO_EPOCH_3: epoch=0 must NOT permanently swallow external move back to Recent
    window.__E2E__.injectHistoryList([{ ...convKeep }, { ...convZero }], 0);
    await new Promise((r) => setTimeout(r, 50));
    window.__E2E__.placementRuleQueue.push({ cid: convZero.id, defer: false, status: 200 });
    dropTo(convZero.id, 'p1');
    await new Promise((r) => setTimeout(r, 80));
    const zeroInP1Before = inProj('p1', convZero.id);
    window.__E2E__.injectHistoryList([{ ...convKeep }, { ...convZero }], 0);
    await new Promise((r) => setTimeout(r, 50));
    window.__E2E__.injectHistoryList([{ ...convKeep }, { ...convZero }], 0);
    await new Promise((r) => setTimeout(r, 50));
    const zeroInP1AfterTwoZeroEpochRefreshes = inProj('p1', convZero.id);

    return {
      survivedEmptySwitchBack,
      keptAfterUnrelatedDelete,
      keptAfterFirstStaleFollowingDelete,
      zeroInP1Before,
      zeroInP1AfterTwoZeroEpochRefreshes,
    };
  })()\`);
  assert.equal(adversarialEmptyAndNoEpoch.survivedEmptySwitchBack, true, 'ACCT_4B_4C_4D: empty switch-back first frame must preserve confirmed override');
  assert.equal(adversarialEmptyAndNoEpoch.keptAfterUnrelatedDelete, true, 'NO_EPOCH_2: unrelated delete filter must preserve confirmed override');
  assert.equal(adversarialEmptyAndNoEpoch.keptAfterFirstStaleFollowingDelete, true, 'NO_EPOCH_2: 1-shot grace must not be burned by unrelated delete');
  assert.equal(adversarialEmptyAndNoEpoch.zeroInP1Before, true);
  assert.equal(adversarialEmptyAndNoEpoch.zeroInP1AfterTwoZeroEpochRefreshes, false, 'NO_EPOCH_3: epoch=0 must fall back to bounded grace');

  // 7. Inside-sidebar drag releasing outside + modal click + toggle button click
  const guardsCheck = await evalJS(\`(async () => {
    const searchInput = document.querySelector('.conv-sidebar-search-input');
    const area = document.querySelector('.chat-area');
    const sr = searchInput.getBoundingClientRect();
    const ar = area.getBoundingClientRect();

    // Start inside sidebar search box, release outside on right area -> MUST stay open
    searchInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 20, clientX: sr.left + 10, clientY: sr.top + 10 }));
    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 20, clientX: ar.left + 40, clientY: ar.top + 40 }));
    area.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: ar.left + 40, clientY: ar.top + 40 }));
    await new Promise((r) => setTimeout(r, 60));
    const openAfterInsideOutDrag = document.querySelector('.conv-sidebar').classList.contains('is-open');

    // Open folder modal from project row -> clicking inside modal MUST keep sidebar open
    document.querySelector('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-action').click();
    await new Promise((r) => setTimeout(r, 60));
    const modalInput = document.querySelector('.project-folder-field-input');
    const mr = modalInput.getBoundingClientRect();
    modalInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 21, clientX: mr.left + 10, clientY: mr.top + 10 }));
    modalInput.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 21, clientX: mr.left + 10, clientY: mr.top + 10 }));
    modalInput.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: mr.left + 10, clientY: mr.top + 10 }));
    await new Promise((r) => setTimeout(r, 60));
    const openAfterModalClick = document.querySelector('.conv-sidebar').classList.contains('is-open');
    document.querySelector('.project-folder-modal-close').click();
    await new Promise((r) => setTimeout(r, 60));

    // Toggle button ("全部对话") cleanly closes on first click and reopens on second click (no race!)
    const toggleBtn = document.querySelector('.conversation-icon-btn[aria-label="全部对话"]');
    const tr = toggleBtn.getBoundingClientRect();
    toggleBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 22, clientX: tr.left + 5, clientY: tr.top + 5 }));
    toggleBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 22, clientX: tr.left + 5, clientY: tr.top + 5 }));
    toggleBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    const openAfterToggleClose = document.querySelector('.conv-sidebar').classList.contains('is-open');
    toggleBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    const openAfterToggleReopen = document.querySelector('.conv-sidebar').classList.contains('is-open');

    return {
      openAfterInsideOutDrag,
      openAfterModalClick,
      openAfterToggleClose,
      openAfterToggleReopen,
    };
  })()\`);
  assert.equal(guardsCheck.openAfterInsideOutDrag, true, 'inside->outside drag keeps sidebar open');
  assert.equal(guardsCheck.openAfterModalClick, true, 'modal click keeps sidebar open');
  assert.equal(guardsCheck.openAfterToggleClose, false, 'toggle button closes sidebar without double-toggle race');
  assert.equal(guardsCheck.openAfterToggleReopen, true, 'toggle button reopens sidebar');

  // 8. Normal right-side click closes ONLY on release (mouseup/click), NOT on mousedown
  const normalRightClick = await evalJS(\`(async () => {
    await new Promise((r) => setTimeout(r, 280)); // past dragend guard
    const area = document.querySelector('.chat-area');
    const r = area.getBoundingClientRect();
    const x = Math.round(r.left + 120);
    const y = Math.round(r.top + 120);
    area.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 30, clientX: x, clientY: y }));
    area.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 40));
    const openOnDown = document.querySelector('.conv-sidebar').classList.contains('is-open');

    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 30, clientX: x + 1, clientY: y + 1 }));
    area.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: x + 1, clientY: y + 1 }));
    area.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: x + 1, clientY: y + 1 }));
    await new Promise((r) => setTimeout(r, 60));
    const openOnRelease = document.querySelector('.conv-sidebar').classList.contains('is-open');
    return { openOnDown, openOnRelease };
  })()\`);
  assert.equal(normalRightClick.openOnDown, true, 'normal right click does NOT close on mousedown');
  assert.equal(normalRightClick.openOnRelease, false, 'normal right click DOES close on release');

  // 9. Re-open with real Cmd/Ctrl+F, verify touch pointerdown + pointerup (without click) closes after release
  await sendCmdF();
  const touchClose = await evalJS(\`(async () => {
    const openedAgain = document.querySelector('.conv-sidebar').classList.contains('is-open');
    const area = document.querySelector('.chat-area');
    const r = area.getBoundingClientRect();
    const x = Math.round(r.left + 100);
    const y = Math.round(r.top + 100);
    area.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 31, pointerType: 'touch', clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 30));
    const openOnTouchDown = document.querySelector('.conv-sidebar').classList.contains('is-open');
    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 31, pointerType: 'touch', clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 60));
    const openOnTouchUp = document.querySelector('.conv-sidebar').classList.contains('is-open');
    return { openedAgain, openOnTouchDown, openOnTouchUp };
  })()\`);
  assert.equal(touchClose.openedAgain, true);
  assert.equal(touchClose.openOnTouchDown, true, 'touch pointerdown keeps sidebar open');
  assert.equal(touchClose.openOnTouchUp, false, 'touch pointerup closes sidebar on release');

  console.log('ELECTRON_SIDEBAR_OUTSIDE_CLOSE_TAB_DROP_OK');
  win.destroy();
  app.quit();
}

app.whenReady().then(run).catch((err) => {
  console.error(err);
  process.exit(1);
});
      `,
    );

    const res = spawnSync(electronPath, [runnerPath, `--user-data-dir=${probeUserData}`], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
    });

    if (res.status !== 0) {
      console.error('STDOUT:', res.stdout);
      console.error('STDERR:', res.stderr);
    }
    assert.equal(res.status, 0, `Electron sidebar outside-close & tab-drop E2E failed with status ${res.status}`);
    assert.match(res.stdout, /ELECTRON_SIDEBAR_OUTSIDE_CLOSE_TAB_DROP_OK/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});
