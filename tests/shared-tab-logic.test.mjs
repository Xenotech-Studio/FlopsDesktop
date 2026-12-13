import test from 'node:test';
import assert from 'node:assert/strict';
import {
  conversationLinkOpenRequest,
  acceptSharedTabSelection, adoptLegacySharedInstance, canvasPointToPage, consumeSharedNavigationBudget, createSharedOpenGate,
  containedFrameRect, hasSharedTabV2Capability, mayEnterSharedPath,
  needsSharedDeleteConfirmation, orderedSharedTabs, presentationSharedTabs, resolveEffectivePresentation, sharedTabSelection,
  sharedCloseTargets, sharedDeleteBatches,
  tabIsSelected, visibleCloseFallback, workspaceHasVisibleTabs,
} from '../src/components/sharedTabLogic.mjs';
import sharedNav from '../main/cobrowserSharedNavigation.js';
const { isSensitiveCallbackUrl, isFreshGestureBudget, SHARED_GESTURE_TTL_MS } = sharedNav;

const v2 = { online: true, capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'] };
test('v2 gate requires online browser and exact protocol capability', () => {
  assert.equal(hasSharedTabV2Capability(v2), true);
  assert.equal(hasSharedTabV2Capability({ online: true, capabilities: ['executor.browser'] }), false);
  assert.equal(hasSharedTabV2Capability({ ...v2, online: false }), false);
});
test('conversation links use the foreground shared authority path on v2 executors', () => {
  const request = conversationLinkOpenRequest(v2, 'conversation-a', 'mac', 'https://fixture.invalid/target', 'mutation-a');
  assert.deepEqual(request, {
    endpoint: '/api/cobrowser/shared_tabs/open',
    body: {
      conversation_id: 'conversation-a',
      device_id: 'mac',
      url: 'https://fixture.invalid/target',
      mutation_id: 'mutation-a',
      select: true,
    },
  });
  // The returned CAS selection replaces an already-selected opener.  The
  // native active view and the rendered shared chip therefore name the same
  // identity instead of leaving the old chip highlighted.
  const selection = acceptSharedTabSelection(
    { shared_tab_id: 'opener', revision: 7 },
    { shared_tab_id: 'target', revision: 8 },
  );
  assert.equal(tabIsSelected({ sharedSelectionId: selection.shared_tab_id, sharedTabId: 'target' }), true);
  assert.equal(tabIsSelected({ sharedSelectionId: selection.shared_tab_id, sharedTabId: 'opener' }), false);
});
test('conversation links retain the legacy endpoint only for non-v2 executors', () => {
  assert.deepEqual(
    conversationLinkOpenRequest(
      { online: true, capabilities: ['executor.browser'] },
      'conversation-a', 'old-mac', 'https://fixture.invalid/target', 'unused',
    ),
    {
      endpoint: '/api/cobrowser/windows/open',
      body: { conversation_id: 'conversation-a', device_id: 'old-mac', url: 'https://fixture.invalid/target' },
    },
  );
});
test('new/local selection never substitutes a remote entity', () => {
  const shared = { shared_tab_id: 's', canonical_url: 'https://example.com', instances: [{ device_id: 'mac' }, { device_id: 'win' }] };
  assert.deepEqual(sharedTabSelection(shared, 'mac', [{ id: 'w', sharedTabId: 's' }]), { kind: 'activate', windowId: 'w' });
  assert.deepEqual(sharedTabSelection(shared, 'mac', [{ id: 'newtab-1', sharedTabId: 's', special: 'newtab' }]), { kind: 'restore' });
  assert.deepEqual(sharedTabSelection(shared, 'mac', []), { kind: 'restore' });
  assert.deepEqual(sharedTabSelection(shared, 'linux', [{ id: 'newtab-2', sharedTabId: 's', special: 'newtab' }]), { kind: 'choose' });
  assert.deepEqual(sharedTabSelection(shared, 'linux', []), { kind: 'choose' });
  assert.equal(needsSharedDeleteConfirmation(shared), true);
  assert.equal(needsSharedDeleteConfirmation({ instances: [{ device_id: 'mac' }] }), false);
});
test('device-neutral newtab renders locally without creating a website instance', () => {
  assert.deepEqual(sharedTabSelection({ shared_tab_id: 'n', canonical_url: 'flops://newtab', instances: [] }, 'mac', []), { kind: 'default' });
  assert.deepEqual(sharedTabSelection({ shared_tab_id: 'n', canonical_url: 'flops://newtab', instances: [] }, 'win', []), { kind: 'default' });
});
test('a claimed local tab keeps one stable presentation until the shared list catches up', () => {
  const local = { id: 'window-2', globalId: 'mac:window-2', sharedTabId: 'shared-2', sharedGeneration: 3,
    instanceId: 'instance-2', title: 'Background', url: 'https://example.test/background' };
  const optimistic = presentationSharedTabs([], [local], 'mac');
  assert.equal(optimistic.length, 1);
  assert.equal(optimistic[0].shared_tab_id, 'shared-2');
  assert.equal(optimistic[0].presentationKey, 'mac:window-2');
  assert.equal(optimistic[0].optimistic, true);
  const authoritative = presentationSharedTabs([{ shared_tab_id: 'shared-2', generation: 3,
    canonical_url: 'https://example.test/background', instances: [{ device_id: 'mac', instance_id: 'instance-2' }] }], [local], 'mac');
  assert.equal(authoritative.length, 1);
  assert.equal(authoritative[0].presentationKey, 'mac:window-2');
  assert.equal(authoritative[0].optimistic, undefined);
});
test('shared presentation follows one authoritative order on every device', () => {
  const rows = ['a', 'b', 'c'].map(shared_tab_id => ({ shared_tab_id }));
  assert.deepEqual(orderedSharedTabs(rows, ['c', 'a', 'b']).map(row => row.shared_tab_id), ['c', 'a', 'b']);
  assert.deepEqual(orderedSharedTabs(rows, null).map(row => row.shared_tab_id), ['a', 'b', 'c']);
});
test('same lifecycle request is single-flight while distinct explicit new actions remain possible', async () => {
  const gate = createSharedOpenGate();
  let calls = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const first = gate.run('new:conversation', async () => { calls += 1; await pending; return 'first'; });
  const duplicate = await gate.run('new:conversation', async () => { calls += 1; return 'duplicate'; });
  assert.deepEqual(duplicate, { started: false });
  release();
  assert.deepEqual(await first, { started: true, value: 'first' });
  assert.deepEqual(await gate.run('new:conversation', async () => { calls += 1; return 'second'; }), { started: true, value: 'second' });
  assert.equal(calls, 2);
});
test('a remote shared page or device-neutral newtab keeps the workspace open after the last local entity closes', () => {
  assert.equal(workspaceHasVisibleTabs({ legacyTabs: [], sharedTabs: [{ shared_tab_id: 'remote' }] }), true);
  assert.equal(workspaceHasVisibleTabs({ legacyTabs: [], sharedTabs: [{ shared_tab_id: 'newtab', canonical_url: 'flops://newtab' }] }), true);
  assert.equal(workspaceHasVisibleTabs({ legacyTabs: [], sharedTabs: [] }), false);
});
test('close fallback follows the complete mixed rail, left first then right, and ignores batch targets', () => {
  const rail = [{ globalId: 'shared:new', sharedTabId: 'new' }, { globalId: 'mac:1' }, { globalId: 'shared:remote', sharedTabId: 'remote' }, { globalId: 'win:2' }];
  assert.equal(visibleCloseFallback(rail, 'shared:remote', new Set(['shared:remote'])).globalId, 'mac:1');
  assert.equal(visibleCloseFallback(rail, 'shared:new', new Set(['shared:new'])).globalId, 'mac:1');
  assert.equal(visibleCloseFallback(rail, 'win:2', new Set(['shared:new', 'mac:1', 'win:2'])).globalId, 'shared:remote');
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
  // Stale cached content from a pre-resize box must recompute against the live rect.
  const resized = { left: 10, top: 20, width: 400, height: 100 }; // 200x100 frame fits 200x100 centered at x=[100..300]
  assert.equal(canvasPointToPage({ x: 60, y: 70 }, resized, { content, boxW: 100, boxH: 100, imgW: 200, imgH: 100, cssW: 200, cssH: 100 }), null);
  assert.deepEqual(canvasPointToPage({ x: 210, y: 70 }, resized, { content, boxW: 100, boxH: 100, imgW: 200, imgH: 100, cssW: 200, cssH: 100 }), { x: 100, y: 50 });
  // Empty/cleared frame never dispatches input.
  assert.equal(canvasPointToPage({ x: 50, y: 50 }, { left: 0, top: 0, width: 100, height: 100 }, { cssW: 0, cssH: 0, imgW: 0, imgH: 0, content: null }), null);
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
test('sensitive OAuth/auth callback URLs are never broadcast while ordinary links and SPA routes remain publishable', () => {
  assert.equal(isSensitiveCallbackUrl('https://example.com/article/1'), false);
  assert.equal(isSensitiveCallbackUrl('https://example.com/article/1/details#section-2'), false);
  assert.equal(isSensitiveCallbackUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2'), false);
  assert.equal(isSensitiveCallbackUrl('https://example.com/search?code=foo'), false);
  assert.equal(isSensitiveCallbackUrl('https://example.com/oauth/callback?code=abc&state=xyz'), true);
  assert.equal(isSensitiveCallbackUrl('https://example.com/auth/callback#access_token=eyJ123'), true);
  assert.equal(isSensitiveCallbackUrl('https://example.com/app?code=abc&state=xyz'), true);
  assert.equal(isSensitiveCallbackUrl('https://example.com/app#id_token=eyJ123'), true);
  assert.equal(isSensitiveCallbackUrl('https://example.com/sso?SAMLResponse=xyz'), true);
  assert.equal(isSensitiveCallbackUrl('https://example.com/magic?token=secret'), true);
  assert.equal(isSensitiveCallbackUrl('https://user:pass@example.com/page'), true);
  assert.equal(isSensitiveCallbackUrl('javascript:alert(1)'), true);
  assert.equal(isSensitiveCallbackUrl('flops://newtab'), true);
});
test('gesture budget expires so delayed background navigations cannot inherit an earlier click', () => {
  assert.equal(isFreshGestureBudget(true, 1000, 1000 + SHARED_GESTURE_TTL_MS), true);
  assert.equal(isFreshGestureBudget(true, 1000, 1000 + SHARED_GESTURE_TTL_MS + 1), false);
  assert.equal(isFreshGestureBudget(false, 1000, 1050), false);
});

test('follow-agent presentation aligns highlight and address bar across ordinary, shared, adoption, and remote choice without mutating global sharedSelection', () => {
  const sharedTabs = [
    { shared_tab_id: 'sh-k4d', canonical_url: 'http://117.50.215.206:8828/w/k4d', instances: [{ device_id: 'mac' }] },
    { shared_tab_id: 'sh-ex', canonical_url: 'https://www.iana.org/help/example-domains', instances: [{ device_id: 'mac' }] },
    { shared_tab_id: 'sh-remote', canonical_url: 'https://remote.example/only-win', instances: [{ device_id: 'win' }] },
  ];
  const k4dWin = { id: 'win-k4d', sharedTabId: 'sh-k4d', url: 'http://117.50.215.206:8828/w/k4d' };
  const exOrdinary = { id: 'win-ex', sharedTabId: '', url: 'https://www.iana.org/help/example-domains' };
  const exAdopted = { id: 'win-ex', sharedTabId: 'sh-ex', url: 'https://www.iana.org/help/example-domains' };
  const globalSel = { shared_tab_id: 'sh-k4d', revision: 5 };

  // 1) Shared K4D globally selected, Agent follows into newly-opened ordinary Example Domains
  const pOrd = resolveEffectivePresentation({
    activeId: 'win-ex', activeTab: exOrdinary, tabs: [k4dWin, exOrdinary], sharedTabs,
    sharedSelection: globalSel, presentationSource: 'follow', presentationSeq: 1, dismissedFollowSeq: 0, localDeviceId: 'mac',
  });
  assert.equal(pOrd.followPresenting, true);
  assert.equal(pOrd.effectiveSharedSelectionId, '');
  assert.equal(pOrd.addressTab.url, exOrdinary.url);
  assert.equal(tabIsSelected({ sharedSelectionId: pOrd.effectiveSharedSelectionId, sharedTabId: 'sh-k4d' }), false);
  assert.equal(tabIsSelected({ sharedSelectionId: pOrd.effectiveSharedSelectionId, localId: 'win-ex', activeId: 'win-ex', currentDevice: true }), true);
  assert.equal(globalSel.shared_tab_id, 'sh-k4d'); // global sharedSelection never mutated

  // 2) Same tab adopted into sh-ex while global sharedSelection still stays sh-k4d
  const pAdopted = resolveEffectivePresentation({
    activeId: 'win-ex', activeTab: exAdopted, tabs: [k4dWin, exAdopted], sharedTabs,
    sharedSelection: globalSel, presentationSource: 'follow', presentationSeq: 1, dismissedFollowSeq: 0, localDeviceId: 'mac',
  });
  assert.equal(pAdopted.followPresenting, true);
  assert.equal(pAdopted.effectiveSharedSelectionId, 'sh-ex');
  assert.equal(pAdopted.addressTab.url, exAdopted.url);
  assert.equal(tabIsSelected({ sharedSelectionId: pAdopted.effectiveSharedSelectionId, sharedTabId: 'sh-k4d' }), false);
  assert.equal(tabIsSelected({ sharedSelectionId: pAdopted.effectiveSharedSelectionId, sharedTabId: 'sh-ex' }), true);

  // 3) Ordinary selected globally (sharedSelection=''), Agent follows into existing Shared tab sh-ex
  const pOrdToShared = resolveEffectivePresentation({
    activeId: 'win-ex', activeTab: exAdopted, tabs: [k4dWin, exAdopted], sharedTabs,
    sharedSelection: { shared_tab_id: '', revision: 2 }, presentationSource: 'follow', presentationSeq: 2, dismissedFollowSeq: 0, localDeviceId: 'mac',
  });
  assert.equal(pOrdToShared.followPresenting, true);
  assert.equal(pOrdToShared.effectiveSharedSelectionId, 'sh-ex');
  assert.equal(tabIsSelected({ sharedSelectionId: pOrdToShared.effectiveSharedSelectionId, sharedTabId: 'sh-ex' }), true);

  // 4) Remote-only preview-choice card is suppressed while follow presents a live local window,
  //    and restored immediately when user clicks or a newer cross-device revision dismisses follow.
  const pOverChoice = resolveEffectivePresentation({
    activeId: 'win-ex', activeTab: exAdopted, tabs: [k4dWin, exAdopted], sharedTabs,
    sharedSelection: { shared_tab_id: 'sh-remote', revision: 6 }, presentationSource: 'follow', presentationSeq: 3, dismissedFollowSeq: 2,
    sharedChoice: sharedTabs[2], localDeviceId: 'mac',
  });
  assert.equal(pOverChoice.followPresenting, true);
  assert.equal(pOverChoice.showingSharedChoice, false);
  assert.equal(pOverChoice.addressTab.url, exAdopted.url);

  const pDismissed = resolveEffectivePresentation({
    activeId: 'win-ex', activeTab: exAdopted, tabs: [k4dWin, exAdopted], sharedTabs,
    sharedSelection: { shared_tab_id: 'sh-remote', revision: 7 }, presentationSource: 'follow', presentationSeq: 3, dismissedFollowSeq: 3,
    sharedChoice: sharedTabs[2], localDeviceId: 'mac',
  });
  assert.equal(pDismissed.followPresenting, false);
  assert.equal(pDismissed.showingSharedChoice, true);
  assert.equal(pDismissed.effectiveSharedSelectionId, 'sh-remote');
  assert.equal(pDismissed.addressTab.url, 'https://remote.example/only-win');
  assert.equal(tabIsSelected({ sharedSelectionId: pDismissed.effectiveSharedSelectionId, sharedTabId: 'sh-remote' }), true);
  assert.equal(tabIsSelected({ sharedSelectionId: pDismissed.effectiveSharedSelectionId, sharedTabId: 'sh-ex' }), false);

  // 5) Internal management tab still takes precedence over follow presentation
  const pInternal = resolveEffectivePresentation({
    activeInternalTab: { id: 'internal:passwords', url: 'flops://passwords' },
    activeId: 'win-ex', activeTab: exAdopted, tabs: [k4dWin, exAdopted], sharedTabs,
    sharedSelection: globalSel, presentationSource: 'follow', presentationSeq: 4, dismissedFollowSeq: 0, localDeviceId: 'mac',
  });
  assert.equal(pInternal.followPresenting, false);
  assert.equal(pInternal.addressTab.url, 'flops://passwords');
});
