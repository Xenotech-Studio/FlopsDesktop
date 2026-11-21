import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptSharedTabSelection, adoptLegacySharedInstance, canvasPointToPage, consumeSharedNavigationBudget,
  containedFrameRect, hasSharedTabV2Capability, mayEnterSharedPath,
  needsSharedDeleteConfirmation, sharedTabSelection,
  sharedCloseTargets, sharedDeleteBatches,
  tabIsSelected,
} from '../src/components/sharedTabLogic.mjs';

const v2 = { online: true, capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'] };
test('v2 gate requires online browser and exact protocol capability', () => {
  assert.equal(hasSharedTabV2Capability(v2), true);
  assert.equal(hasSharedTabV2Capability({ online: true, capabilities: ['executor.browser'] }), false);
  assert.equal(hasSharedTabV2Capability({ ...v2, online: false }), false);
});
test('new/local selection never substitutes a remote entity', () => {
  const shared = { shared_tab_id: 's', instances: [{ device_id: 'mac' }, { device_id: 'win' }] };
  assert.deepEqual(sharedTabSelection(shared, 'mac', [{ id: 'w', sharedTabId: 's' }]), { kind: 'activate', windowId: 'w' });
  assert.deepEqual(sharedTabSelection(shared, 'mac', []), { kind: 'restore' });
  assert.deepEqual(sharedTabSelection(shared, 'linux', []), { kind: 'choose' });
  assert.equal(needsSharedDeleteConfirmation(shared), true);
  assert.equal(needsSharedDeleteConfirmation({ instances: [{ device_id: 'mac' }] }), false);
});
test('explicit navigation publishes once; redirects cannot consume/publish', () => {
  assert.deepEqual(consumeSharedNavigationBudget({ hasSharedTab: true, budget: true }), { publish: true, budget: false });
  assert.deepEqual(consumeSharedNavigationBudget({ hasSharedTab: true, budget: false }), { publish: false, budget: false });
  assert.deepEqual(consumeSharedNavigationBudget({ hasSharedTab: true, budget: true, automatic: true }), { publish: false, budget: true });
});
test('legacy adoption tags one live window instead of adding a duplicate', () => {
  const result = adoptLegacySharedInstance([{ id: 'legacy' }], 'legacy', { sharedTabId: 's', generation: 1, instanceId: 'i' });
  assert.equal(result.adopted, true); assert.equal(result.windows.length, 1); assert.equal(result.windows[0].sharedTabId, 's');
  assert.equal(adoptLegacySharedInstance([{ id: 'legacy' }], 'gone', { sharedTabId: 's', generation: 1, instanceId: 'i' }).adopted, false);
});
test('contain geometry and input mapping share the same letterbox', () => {
  const content = containedFrameRect(100, 100, 200, 100);
  assert.deepEqual(content, { x: 0, y: 25, width: 100, height: 50, scale: 0.5 });
  assert.deepEqual(canvasPointToPage({ x: 50, y: 50 }, { left: 0, top: 0, width: 100, height: 100 }, { content, imgW: 200, imgH: 100, cssW: 200, cssH: 100 }), { x: 100, y: 50 });
  assert.equal(canvasPointToPage({ x: 50, y: 10 }, { left: 0, top: 0, width: 100, height: 100 }, { content, imgW: 200, imgH: 100, cssW: 200, cssH: 100 }), null);
});
test('private mode never enters the shared path', () => {
  assert.equal(mayEnterSharedPath({ privateMode: true, localV2: true }), false);
  assert.equal(mayEnterSharedPath({ privateMode: false, localV2: true }), true);
});
test('shared batch closes target only current-conversation identities', () => {
  const rows = [{ shared_tab_id: 'a' }, { shared_tab_id: 'b' }, { shared_tab_id: 'c' }];
  assert.deepEqual(sharedCloseTargets(rows, 'b', 'one').map((x) => x.shared_tab_id), ['b']);
  assert.deepEqual(sharedCloseTargets(rows, 'b', 'others').map((x) => x.shared_tab_id), ['a', 'c']);
  assert.deepEqual(sharedCloseTargets(rows, 'b', 'left').map((x) => x.shared_tab_id), ['a']);
  assert.deepEqual(sharedCloseTargets(rows, 'b', 'right').map((x) => x.shared_tab_id), ['c']);
  assert.deepEqual(sharedCloseTargets(rows, 'b', 'all').map((x) => x.shared_tab_id), ['a', 'b', 'c']);
  assert.deepEqual(sharedCloseTargets(rows, 'gone', 'all'), []);
});
test('shared delete batches freeze unique identities with a bounded request count', () => {
  const rows = [{ shared_tab_id: 'a', generation: 1 }, { shared_tab_id: 'a', generation: 1 }, { shared_tab_id: 'b', generation: 2 }, { shared_tab_id: 'c', generation: 3 }];
  assert.deepEqual(sharedDeleteBatches(rows, 2), [
    [{ shared_tab_id: 'a', generation: 1 }, { shared_tab_id: 'b', generation: 2 }],
    [{ shared_tab_id: 'c', generation: 3 }],
  ]);
});
test('shared selection suppresses legacy/newtab highlight so one rail has one selected item', () => {
  assert.equal(tabIsSelected({ sharedSelectionId: 's', sharedTabId: 's' }), true);
  assert.equal(tabIsSelected({ sharedSelectionId: 's', localId: 'v1', activeId: 'v1', currentDevice: true }), false);
  assert.equal(tabIsSelected({ sharedSelectionId: '', localId: 'v1', activeId: 'v1', currentDevice: true }), true);
});
test('one shared identity can select locally on one device and show choice on another', () => {
  const shared = { shared_tab_id: 'shared-a', instances: [{ device_id: 'mac', window_id: 'mac:1' }] };
  assert.deepEqual(sharedTabSelection(shared, 'mac', [{ id: 'mac:1', sharedTabId: 'shared-a' }]), { kind: 'activate', windowId: 'mac:1' });
  assert.deepEqual(sharedTabSelection(shared, 'windows', []), { kind: 'choose' });
  assert.equal(tabIsSelected({ sharedSelectionId: 'shared-a', sharedTabId: 'shared-a' }), true);
  assert.equal(tabIsSelected({ sharedSelectionId: 'shared-a', localId: 'windows:legacy', activeId: 'windows:legacy', currentDevice: true }), false);
});
test('inbox selection revisions accept a newer device click and reject delayed events', () => {
  const fromMac = { shared_tab_id: 'a', revision: 3 };
  const fromWindows = { shared_tab_id: 'b', revision: 4 };
  assert.deepEqual(acceptSharedTabSelection(fromMac, fromWindows), fromWindows);
  assert.deepEqual(acceptSharedTabSelection(fromWindows, fromMac), fromWindows);
  assert.deepEqual(acceptSharedTabSelection(fromWindows, { shared_tab_id: 'a', revision: 4 }), fromWindows);
  assert.deepEqual(acceptSharedTabSelection(fromWindows, { shared_tab_id: '', revision: 4 }), { shared_tab_id: '', revision: 4 });
});
