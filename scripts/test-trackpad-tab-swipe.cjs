const assert = require('node:assert/strict');
const { test } = require('node:test');

function fixture(attachTrackpadTabSwipe, { available = true, overflow = false, atEnd = false, autoPresent = true } = {}) {
  const listeners = new Map();
  const previews = [];
  const commits = [];
  const presentations = [];
  const region = { contains: target => [child, region].includes(target), ownerDocument: {} };
  const child = {
    closest: () => null,
    parentElement: region,
    clientWidth: 100,
    scrollWidth: overflow ? 200 : 100,
    scrollLeft: atEnd ? 100 : 0,
  };
  const doc = {
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: name => listeners.delete(name),
    elementFromPoint: () => child,
  };
  let fireTimeout;
  const view = {
    ...doc, document: doc, getComputedStyle: () => ({ overflowX: 'auto' }),
    clearTimeout: () => { fireTimeout = null; },
    setTimeout: callback => { fireTimeout = callback; return 1; },
  };
  region.ownerDocument.defaultView = view;
  const snapshot = {
    activeKey: 'A',
    items: ['A', 'B', 'C'].map(key => ({ key })),
    regionFor: () => region,
  };
  const dispose = attachTrackpadTabSwipe({
    view,
    bridge: {
      available,
      onEvent: fn => {
        listeners.set('native', fn);
        return () => listeners.delete('native');
      },
    },
    read: () => ({ ...snapshot }),
    preview: (item, present) => {
      previews.push(item?.key ?? null);
      if (present) presentations.push(present);
      if (autoPresent) present?.(() => true);
    },
    commit: item => commits.push(item.key),
  });
  return {
    listeners, previews, presentations, commits, snapshot, dispose,
    sample(phase, dx = 0, extra = {}) {
      listeners.get('native')?.({
        kind: 'wheel', hasPrecise: true, phase, momentumPhase: 0, deltaX: -dx, deltaY: 0, ...extra,
      });
    },
    timeout: () => fireTimeout(),
    wheel() {
      let prevented = false;
      listeners.get('wheel')?.({
        target: child, cancelable: true, preventDefault: () => { prevented = true; }, stopPropagation() {},
      });
      return prevented;
    },
  };
}

const load = () => import('../src/lib/trackpadTabSwipe.mjs');

test('unavailable bridge installs no listeners', async () => {
  const f = fixture((await load()).attachTrackpadTabSwipe, { available: false });
  assert.equal(f.listeners.size, 0);
  assert.equal(f.wheel(), false);
});

test('distance previews across tabs, reverses and confirms once at direct Ended', async () => {
  const f = fixture((await load()).attachTrackpadTabSwipe);
  assert.equal(f.wheel(), false);
  f.sample(1);
  f.sample(4, 195);
  assert.equal(f.wheel(), true);
  assert.deepEqual(f.previews, ['C']);
  assert.deepEqual(f.commits, []);
  f.sample(4, -75);
  f.sample(0, 400, { momentumPhase: 4 });
  assert.deepEqual(f.previews, ['C', 'B']);
  f.sample(8);
  f.sample(0, 400, { momentumPhase: 4 });
  f.sample(8);
  assert.deepEqual(f.commits, ['B']);
  assert.equal(f.wheel(), false);
  f.dispose();
  assert.equal(f.listeners.size, 0);
});

test('scrolling content owns the gesture, with directional fallthrough at the edge', async () => {
  const { attachTrackpadTabSwipe } = await load();
  for (const atEnd of [false, true]) {
    const f = fixture(attachTrackpadTabSwipe, { overflow: true, atEnd });
    f.sample(1);
    f.sample(4, 80);
    assert.equal(f.wheel(), atEnd);
    f.sample(8);
    assert.deepEqual(f.commits, atEnd ? ['B'] : []);
  }
});

test('cancellation, lost end, blur, and stale tabs discard the preview', async () => {
  const { attachTrackpadTabSwipe } = await load();
  const interrupt = [
    f => f.sample(16),
    f => f.timeout(),
    f => f.listeners.get('blur')(),
    f => { f.snapshot.items = f.snapshot.items.slice(0, 1); },
    f => f.dispose(),
  ];
  for (const cancel of interrupt) {
    const f = fixture(attachTrackpadTabSwipe);
    f.sample(1);
    f.sample(4, 100);
    cancel(f);
    f.sample(8);
    assert.deepEqual(f.previews, ['B', null]);
    assert.deepEqual(f.commits, []);
  }
});

test('vertical, phaseless and momentum-only events pass through', async () => {
  const f = fixture((await load()).attachTrackpadTabSwipe);
  f.sample(1, 1, { deltaY: 40 });
  f.sample(4, 100);
  f.sample(8);
  f.sample(0, 100);
  f.sample(0, 100, { momentumPhase: 1 });
  assert.deepEqual(f.previews, []);
  assert.equal(f.wheel(), false);
});

test('Ended only confirms the current visible candidate, never an unpresented or superseded one', async () => {
  const { attachTrackpadTabSwipe } = await load();
  const f = fixture(attachTrackpadTabSwipe, { autoPresent: false });
  f.sample(1);
  f.sample(4, 600);
  f.sample(8);
  f.presentations[0](() => true);
  assert.deepEqual(f.commits, []);

  f.sample(1);
  f.sample(4, 200);
  f.presentations[1](() => true);
  f.sample(4, -100);
  f.presentations[1](() => true);
  f.sample(8);
  assert.deepEqual(f.commits, []);

  f.sample(1);
  f.sample(4, 80);
  f.presentations[3](() => false);
  f.sample(8);
  assert.deepEqual(f.commits, []);
});

test('small movement does not preview; reversing past the threshold withdraws a visible preview', async () => {
  const f = fixture((await load()).attachTrackpadTabSwipe);
  f.sample(1);
  f.sample(4, 41);
  assert.deepEqual(f.previews, []);
  f.sample(4, 15);
  assert.deepEqual(f.previews, ['B']);
  f.sample(4, -12);
  assert.deepEqual(f.previews, ['B']);
  f.sample(4, -3);
  assert.deepEqual(f.previews, ['B', 'A']);
  f.sample(8);
  assert.deepEqual(f.previews, ['B', 'A', null]);
  assert.deepEqual(f.commits, []);
});

test('reversing past the active tab can preview and commit the previous conversation', async () => {
  const f = fixture((await load()).attachTrackpadTabSwipe);
  f.snapshot.activeKey = 'B';
  f.sample(1);
  f.sample(4, 56);
  f.sample(4, -55);
  f.sample(4, -56);
  assert.deepEqual(f.previews, ['C', 'B', 'A']);
  f.sample(8);
  assert.deepEqual(f.commits, ['A']);
});
