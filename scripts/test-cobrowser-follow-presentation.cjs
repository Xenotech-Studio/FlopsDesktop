// Isolated zero-popup Electron regression verifying that follow-agent presentation
// keeps native WebContentsView, tab highlight, and address bar aligned across:
// - shared -> ordinary navigate(new_tab=true) + reload
// - legacy -> shared adoption (sharedtab.adopt) while global sharedSelection stays on old tab
// - shared A <-> shared B switching and ordinary -> shared switching
// - manual user takeover back to an already-selected shared tab
// - follow OFF -> background agent work -> follow ON -> follow OFF (no snap-back)
// - background conversation follow + mount hydration (0 -> N sharedSelection)
// - cross-device newer sharedSelection revision superseding follow, and new follow superseding remote choice
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const rawProfile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(rawProfile && (rawProfile.startsWith('/tmp/flops-probe-') || /[\\/]flops-probe-/.test(rawProfile)),
  'isolated --user-data-dir required');
const profile = path.resolve(rawProfile);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const browser = require('../main/browserView');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let shell;
let server;
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('timeout'); app.exit(2); }, 90000).unref();

app.whenReady().then(async () => {
  const {
    acceptSharedTabSelection,
    presentationSharedTabs,
    resolveEffectivePresentation,
    tabIsSelected,
  } = await import(pathToFileURL(path.resolve(__dirname, '../src/components/sharedTabLogic.mjs')).href);

  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><head><title>${req.url}</title></head><body><h1>${req.url}</h1></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Zero-popup invisible shell on macOS
  shell = new BrowserWindow({
    show: false, x: 0, y: 0, width: 900, height: 650,
    frame: false, hasShadow: false, focusable: false, skipTaskbar: true,
    ...(process.platform === 'darwin' ? { opacity: 0, hiddenInMissionControl: true } : {}),
    webPreferences: { backgroundThrottling: false },
  });
  shell.setIgnoreMouseEvents(true);
  await shell.loadURL('about:blank');
  shell.showInactive();

  const broadcasts = [];
  const origSend = shell.webContents.send.bind(shell.webContents);
  shell.webContents.send = (ch, payload) => {
    if (ch === 'browser:state') broadcasts.push(JSON.parse(JSON.stringify(payload)));
    return origSend(ch, payload);
  };

  browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, '..') });

  const nativePresentedUrls = () => shell.contentView.children
    .filter((v) => typeof v.getVisible === 'function' && v.getVisible() && v.webContents)
    .map((v) => v.webContents.getURL());

  const conv1 = 'follow-align-conv-1';
  const u1 = { origin: 'user', conversationId: conv1 };
  const a1 = { origin: 'agent', conversationId: conv1 };
  const cmd = (c, args = {}, ctx = u1) => browser.execCommand(c, args, ctx);

  await cmd('view.setBounds', { x: 0, y: 0, width: 800, height: 500 }, u1);
  await cmd('view.setVisible', { visible: true }, u1);

  // ── Case 1: Shared K4D selected -> Agent navigate(new_tab=true) + reload ──
  const k4dOpen = await cmd('sharedtab.open', {
    sharedTabId: 'sh-k4d', generation: 1, canonicalRevision: 1, instanceId: 'inst-k4d',
    url: `${base}/k4d`, ownerConversationId: conv1, activate: true,
  }, u1);
  assert.equal(k4dOpen.ok, true);
  await wait(120);

  let sharedSelection = { shared_tab_id: 'sh-k4d', revision: 5 };
  let dismissedFollowSeq = 0;
  let sharedChoice = null;
  const sharedTabs = [
    { shared_tab_id: 'sh-k4d', generation: 1, canonical_revision: 1, canonical_url: `${base}/k4d`, instances: [{ device_id: 'mac', instance_id: 'inst-k4d' }] },
    { shared_tab_id: 'sh-remote', generation: 1, canonical_revision: 1, canonical_url: `${base}/remote-only`, instances: [{ device_id: 'win', instance_id: 'inst-win' }] },
  ];

  const evalUi = (state) => {
    const tabs = state.tabs || [];
    const activeTab = tabs.find((t) => t.id === state.activeId) || null;
    const pres = resolveEffectivePresentation({
      activeId: state.activeId,
      activeTab,
      tabs,
      sharedTabs,
      sharedSelection,
      presentationSource: state.presentationSource,
      presentationSeq: state.presentationSeq,
      dismissedFollowSeq,
      sharedChoice,
      localDeviceId: 'mac',
    });
    const presentedShared = presentationSharedTabs(sharedTabs, tabs, 'mac');
    const selectedSharedIds = presentedShared
      .filter((s) => tabIsSelected({ sharedSelectionId: pres.effectiveSharedSelectionId, sharedTabId: s.shared_tab_id }))
      .map((s) => s.shared_tab_id);
    const selectedOrdinaryIds = tabs
      .filter((t) => !t.sharedTabId && tabIsSelected({ sharedSelectionId: pres.effectiveSharedSelectionId, localId: t.id, activeId: state.activeId, currentDevice: true }))
      .map((t) => t.id);
    return { pres, selectedSharedIds, selectedOrdinaryIds };
  };

  await cmd('control.setFollow', { follow: true }, u1);
  const navEx = await cmd('navigate', { new_tab: true, url: `${base}/example-domains` }, a1);
  assert.equal(navEx.ok, true);
  const reloadEx = await cmd('navigate', { action: 'reload' }, a1);
  assert.equal(reloadEx.ok, true);
  await wait(80);

  const st1 = await cmd('get_state', {}, u1);
  assert.equal(st1.presentationSource, 'follow');
  assert.ok(st1.presentationSeq >= 1);
  assert.deepEqual(nativePresentedUrls(), [`${base}/example-domains`]);
  const ui1 = evalUi(st1);
  assert.equal(ui1.pres.followPresenting, true);
  assert.deepEqual(ui1.selectedSharedIds, [], 'K4D shared tab must NOT remain highlighted');
  assert.deepEqual(ui1.selectedOrdinaryIds, [navEx.id], 'new Example Domains ordinary tab must be highlighted');
  assert.equal(ui1.pres.addressTab.url, `${base}/example-domains`, 'address bar must match native Example Domains');
  assert.equal(sharedSelection.shared_tab_id, 'sh-k4d', 'global sharedSelection must remain untouched');
  console.log('PASS Case 1: shared -> ordinary navigate(new_tab=true) + reload aligned');

  // ── Case 2: migrate_legacy -> sharedtab.adopt keeps Example Domains aligned (global selection stays sh-k4d) ──
  const adoptRes = await cmd('sharedtab.adopt', {
    legacyWindowId: navEx.id, sharedTabId: 'sh-ex', generation: 1, instanceId: 'inst-ex', ownerConversationId: conv1,
  }, u1);
  assert.equal(adoptRes.ok, true);
  assert.equal(adoptRes.presented, true);
  assert.equal(adoptRes.presentationSource, 'follow', 'sharedtab.adopt must not discard follow presentation');
  sharedTabs.push({
    shared_tab_id: 'sh-ex', generation: 1, canonical_revision: 1, canonical_url: `${base}/example-domains`,
    instances: [{ device_id: 'mac', instance_id: 'inst-ex' }],
  });
  const st2 = await cmd('get_state', {}, u1);
  const ui2 = evalUi(st2);
  assert.deepEqual(nativePresentedUrls(), [`${base}/example-domains`]);
  assert.deepEqual(ui2.selectedSharedIds, ['sh-ex'], 'adopted sh-ex chip must be highlighted');
  assert.deepEqual(ui2.selectedOrdinaryIds, []);
  assert.equal(ui2.pres.addressTab.url, `${base}/example-domains`);
  assert.equal(sharedSelection.shared_tab_id, 'sh-k4d', 'global sharedSelection still sh-k4d (peer unaffected)');
  console.log('PASS Case 2: sharedtab.adopt seamlessly transitions highlight to sh-ex');

  // ── Case 3: Shared A <-> Shared B switching under followAgent ──
  const k4dId = k4dOpen.id;
  await cmd('read', { window_id: k4dId }, a1);
  const st3a = await cmd('get_state', {}, u1);
  const ui3a = evalUi(st3a);
  assert.deepEqual(nativePresentedUrls(), [`${base}/k4d`]);
  assert.deepEqual(ui3a.selectedSharedIds, ['sh-k4d']);
  assert.equal(ui3a.pres.addressTab.url, `${base}/k4d`);

  await cmd('read', { window_id: navEx.id }, a1);
  const st3b = await cmd('get_state', {}, u1);
  const ui3b = evalUi(st3b);
  assert.deepEqual(nativePresentedUrls(), [`${base}/example-domains`]);
  assert.deepEqual(ui3b.selectedSharedIds, ['sh-ex']);
  assert.equal(ui3b.pres.addressTab.url, `${base}/example-domains`);
  console.log('PASS Case 3: shared A <-> shared B follow switching aligned');

  // ── Case 4: Ordinary -> Shared switching under followAgent (sharedSelection="") ──
  const ordNav = await cmd('navigate', { new_tab: true, url: `${base}/user-ord` }, u1);
  assert.equal(ordNav.ok, true);
  sharedSelection = { shared_tab_id: '', revision: 6 };
  const st4a = await cmd('get_state', {}, u1);
  assert.equal(st4a.presentationSource, 'user');
  await cmd('read', { window_id: navEx.id }, a1);
  const st4b = await cmd('get_state', {}, u1);
  const ui4b = evalUi(st4b);
  assert.deepEqual(nativePresentedUrls(), [`${base}/example-domains`]);
  assert.deepEqual(ui4b.selectedSharedIds, ['sh-ex'], 'ordinary -> shared follow must highlight sh-ex');
  assert.deepEqual(ui4b.selectedOrdinaryIds, []);
  assert.equal(ui4b.pres.addressTab.url, `${base}/example-domains`);
  console.log('PASS Case 4: ordinary -> shared follow switching aligned');

  // ── Case 5: Manual user takeover back to already-selected sh-k4d ──
  sharedSelection = { shared_tab_id: 'sh-k4d', revision: 7 };
  dismissedFollowSeq = st4b.presentationSeq;
  await cmd('tab.activate', { id: k4dId, preserveAgent: true }, u1);
  const st5 = await cmd('get_state', {}, u1);
  assert.equal(st5.presentationSource, 'user');
  const ui5 = evalUi(st5);
  assert.deepEqual(nativePresentedUrls(), [`${base}/k4d`]);
  assert.deepEqual(ui5.selectedSharedIds, ['sh-k4d']);
  assert.equal(ui5.pres.addressTab.url, `${base}/k4d`);
  console.log('PASS Case 5: manual user takeover back to sh-k4d resets presentationSource=user');

  // ── Case 6: follow OFF -> background agent work -> follow ON -> follow OFF (no snap-back) ──
  await cmd('control.setFollow', { follow: false }, u1);
  const seqBeforeBg = (await cmd('get_state', {}, u1)).presentationSeq;
  const bgNav = await cmd('navigate', { new_tab: true, url: `${base}/bg-agent` }, a1);
  assert.equal(bgNav.ok, true);
  const st6Off = await cmd('get_state', {}, u1);
  assert.equal(st6Off.activeId, k4dId, 'follow OFF must not move user view');
  assert.equal(st6Off.presentationSeq, seqBeforeBg, 'follow OFF must not advance presentationSeq');
  assert.deepEqual(nativePresentedUrls(), [`${base}/k4d`]);
  assert.deepEqual(evalUi(st6Off).selectedSharedIds, ['sh-k4d']);

  // Re-enable follow -> immediately aligns to bg-agent
  const setOnRes = await cmd('control.setFollow', { follow: true }, u1);
  assert.equal(setOnRes.activeId, bgNav.id);
  assert.equal(setOnRes.presentationSource, 'follow');
  assert.ok(setOnRes.presentationSeq > dismissedFollowSeq);
  assert.deepEqual(nativePresentedUrls(), [`${base}/bg-agent`]);
  const ui6On = evalUi(setOnRes);
  assert.deepEqual(ui6On.selectedSharedIds, []);
  assert.deepEqual(ui6On.selectedOrdinaryIds, [bgNav.id]);
  assert.equal(ui6On.pres.addressTab.url, `${base}/bg-agent`);

  // Turn follow OFF again while looking at bg-agent -> must stay on bg-agent, NOT snap back to stale sh-k4d!
  const setOffAgain = await cmd('control.setFollow', { follow: false }, u1);
  assert.equal(setOffAgain.activeId, bgNav.id);
  assert.equal(setOffAgain.presentationSource, 'follow');
  const ui6Stay = evalUi(setOffAgain);
  assert.deepEqual(nativePresentedUrls(), [`${base}/bg-agent`]);
  assert.deepEqual(ui6Stay.selectedOrdinaryIds, [bgNav.id]);
  assert.equal(ui6Stay.pres.addressTab.url, `${base}/bg-agent`);
  console.log('PASS Case 6: follow OFF -> bg work -> follow ON -> follow OFF preserves coherence');

  // ── Case 7: Cross-device newer sharedSelection supersedes follow; new follow supersedes remote choice ──
  const peerSel = acceptSharedTabSelection(sharedSelection, { shared_tab_id: 'sh-remote', revision: 8 });
  assert.ok(peerSel.revision > sharedSelection.revision);
  sharedSelection = peerSel;
  dismissedFollowSeq = setOffAgain.presentationSeq;
  sharedChoice = sharedTabs.find((s) => s.shared_tab_id === 'sh-remote');
  const ui7Peer = evalUi(setOffAgain);
  assert.equal(ui7Peer.pres.followPresenting, false);
  assert.equal(ui7Peer.pres.showingSharedChoice, true);
  assert.deepEqual(ui7Peer.selectedSharedIds, ['sh-remote']);
  assert.equal(ui7Peer.pres.addressTab.url, `${base}/remote-only`);

  // Re-enable follow and Agent acts -> new presentationSeq > dismissedFollowSeq overrides preview card cleanly
  await cmd('control.setFollow', { follow: true }, u1);
  await cmd('navigate', { action: 'reload' }, a1);
  const st7Follow = await cmd('get_state', {}, u1);
  assert.ok(st7Follow.presentationSeq > dismissedFollowSeq);
  const ui7Follow = evalUi(st7Follow);
  assert.equal(ui7Follow.pres.followPresenting, true);
  assert.equal(ui7Follow.pres.showingSharedChoice, false);
  assert.deepEqual(ui7Follow.selectedOrdinaryIds, [bgNav.id]);
  assert.equal(ui7Follow.pres.addressTab.url, `${base}/bg-agent`);
  assert.equal(sharedSelection.shared_tab_id, 'sh-remote', 'remote peer sharedSelection remains intact');
  console.log('PASS Case 7: cross-device newer selection & subsequent follow handoff cleanly');

  // ── Case 8: Background conversation follow + mount hydration (0 -> 5 does NOT dismiss follow) ──
  const conv2 = 'follow-align-conv-2-bg';
  const u2 = { origin: 'user', conversationId: conv2 };
  const a2 = { origin: 'agent', conversationId: conv2 };
  await cmd('view.setBounds', { x: 0, y: 0, width: 800, height: 500 }, u2);
  await cmd('view.setVisible', { visible: false }, u2); // background conversation!
  await cmd('sharedtab.open', {
    sharedTabId: 'sh-bg-k4d', generation: 1, canonicalRevision: 1, instanceId: 'inst-bg-k4d',
    url: `${base}/conv2-k4d`, ownerConversationId: conv2, activate: true,
  }, u2);
  await cmd('control.setFollow', { follow: true }, u2);
  const conv2Nav = await cmd('navigate', { new_tab: true, url: `${base}/conv2-example` }, a2);
  assert.equal(conv2Nav.ok, true);

  // User switches to Conv 2 later: pane becomes visible, get_state + bootstrap shared_tabs (0 -> 5) arrive
  await cmd('view.setVisible', { visible: false }, u1);
  await cmd('view.setVisible', { visible: true }, u2);
  const stBg = await cmd('get_state', {}, u2);
  assert.equal(stBg.presentationSource, 'follow');
  assert.ok(stBg.presentationSeq >= 1);
  assert.deepEqual(nativePresentedUrls(), [`${base}/conv2-example`]);
  // Initial bootstrap (prev.revision === 0 -> 5) must NOT increment dismissedFollowSeq
  const conv2SharedSel = acceptSharedTabSelection({ shared_tab_id: '', revision: 0 }, { shared_tab_id: 'sh-bg-k4d', revision: 5 });
  const conv2Pres = resolveEffectivePresentation({
    activeId: stBg.activeId,
    activeTab: (stBg.tabs || []).find((t) => t.id === stBg.activeId),
    tabs: stBg.tabs || [],
    sharedTabs: [{ shared_tab_id: 'sh-bg-k4d', canonical_url: `${base}/conv2-k4d`, instances: [{ device_id: 'mac' }] }],
    sharedSelection: conv2SharedSel,
    presentationSource: stBg.presentationSource,
    presentationSeq: stBg.presentationSeq,
    dismissedFollowSeq: 0,
    localDeviceId: 'mac',
  });
  assert.equal(conv2Pres.followPresenting, true);
  assert.equal(conv2Pres.effectiveSharedSelectionId, '');
  assert.equal(conv2Pres.addressTab.url, `${base}/conv2-example`);
  console.log('PASS Case 8: background conversation follow survives mount hydration without split-brain');

  await cmd('group.destroy', {}, u1);
  await cmd('group.destroy', {}, u2);
  shell.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  app.exit(0);
}).catch(async (err) => {
  console.error(err);
  try { if (shell && !shell.isDestroyed()) shell.destroy(); } catch (_) {}
  try { if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); } } catch (_) {}
  app.exit(1);
});
