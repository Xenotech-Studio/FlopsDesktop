import test from 'node:test';
import assert from 'node:assert/strict';
import { capsuleOverflow } from '../src/lib/capsuleHorizontalScroll.mjs';
import { taskCapsuleRuntime } from '../src/lib/taskCapsuleRuntime.mjs';

test('overflow counts individual fully hidden pills and distinguishes partial overflow', () => {
  const row = { scrollWidth: 300, clientWidth: 100, scrollLeft: 100 };
  const items = [0, 80, 160, 240].map(offsetLeft => ({ offsetLeft, offsetWidth: 60 }));
  assert.deepEqual(capsuleOverflow(row, items), { left: 1, right: 1 });
  assert.deepEqual(capsuleOverflow({ ...row, scrollLeft: 0 }, items), { left: null, right: 2 });
  assert.deepEqual(capsuleOverflow(row, [{ offsetLeft: 0, offsetWidth: 300 }]), { left: 0, right: 0 });
  assert.deepEqual(capsuleOverflow({ ...row, scrollWidth: 100 }, []), { left: null, right: null });
});

test('capsule runtimes follow each real run, never the cloud notification wait', () => {
  const now = Date.parse('2026-12-04T00:00:00Z');
  const started = seconds => new Date(now - seconds * 1000).toISOString();
  const local = task => taskCapsuleRuntime({ task: { status: 'running', ...task } }, now);
  const cloud = task => taskCapsuleRuntime({ cloudStatus: {}, task: { status: 'running', started_at: started(8000), ...task } }, now);
  assert.deepEqual(local({ started_at_ts: (now - 32100) / 1000 }), { label: '32s', nextAt: now + 900 });
  assert.equal(local({ started_at: started(135) }).label, '2m15s');
  assert.equal(local({ started_at: started(-1) }), null);
  assert.equal(local({ started_at_ts: true }), null);
  assert.equal(local({ status: 'completed', started_at: started(100) }), null);
  assert.deepEqual(cloud({ runStartedAt: started(4800) }), { label: '1h20m', nextAt: now + 60000 });
  assert.equal(cloud({ runStartedAt: started(3) }).label, '3s');
  assert.equal(cloud({}), null);
  assert.equal(cloud({ runStartedAt: started(8), status: 'queued' }), null);
});
