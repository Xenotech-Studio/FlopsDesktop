// Coordinator for the real two-process v2 branch of
// test-cobrowser-newtab-tab-continuity.js.  All state is synthetic and lives in
// this process; each client has an isolated system-temporary profile and hidden window.
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const backgroundClaimOnly = process.argv.includes('--background-claim-only');
const historySyncOnly = process.argv.includes('--history-sync-only');
const sharedOrderOnly = process.argv.includes('--shared-order-only');
const conversationId = 'bookmark-ui-probe';
const destination = () => `${base}/destination`;
let base = '';
let selection = { shared_tab_id: '', revision: 0 };
let tab = null;
let popupTab = null;
const backgroundTabs = [];
let instanceSeq = 0;
const inbox = new Map([['v2-a', []], ['v2-b', []]]);
const commands = new Map([['v2-a', []], ['v2-b', []]]);
const reports = new Map();
const navigatePosts = [];
const instanceOpens = [];
const pageRequests = [];
let staleA = null;
let rejectFirstPopupClaim = true;
let laggedPopupSelection = null;
let orderRevision = 0;
let orderIds = ['order-a', 'order-b', 'order-c'];
let orderCanonical = false;
const orderTabs = orderIds.map((shared_tab_id, index) => ({ shared_tab_id, conversation_id: conversationId,
  generation: 1, canonical_url: `https://fixture.invalid/${index + 1}`, canonical_revision: 1,
  title: `Shared ${index + 1}`, created_at: index + 1, instances: [] }));
const bodyOf = async req => { let raw = ''; for await (const chunk of req) raw += chunk; return raw ? JSON.parse(raw) : {}; };
const notify = event => { for (const queue of inbox.values()) queue.push(event); };
const instance = device => ({ device_id: device, instance_id: `${device}-${(++instanceSeq).toString(16).padStart(24, '0')}` });
const pushOpen = (device, { activate = false, claimMutationId = '' } = {}) => {
  const row = tab?.instances?.find(item => item.device_id === device);
  if (!row) return;
  commands.get(device).push({ command: 'sharedtab.open', args: {
    sharedTabId: tab.shared_tab_id, generation: tab.generation,
    canonicalRevision: tab.canonical_revision,
    instanceId: row.instance_id,
    ownerConversationId: conversationId, url: tab.canonical_url,
    activate, claimMutationId: claimMutationId || undefined,
  } });
};

const pageHtml = pathname => {
  const audioFixture = `<script>
    window.startTone=async()=>{if(window.__tone)return;const C=window.AudioContext||window.webkitAudioContext,c=new C(),o=c.createOscillator(),g=c.createGain();g.gain.value=.08;o.frequency.value=440;o.connect(g).connect(c.destination);o.start();await c.resume();window.__tone={c,o,g}}
    window.pauseTone=async()=>{if(window.__tone)await window.__tone.c.suspend()}
    window.resumeTone=async()=>{if(window.__tone)await window.__tone.c.resume()}
    window.stopTone=async()=>{const t=window.__tone;if(!t)return;t.o.stop();t.g.disconnect();await t.c.close();window.__tone=null}
  </script>`;
  if (pathname === '/destination') {
    return '<title>Destination</title><h1 id="destination">Loaded</h1><a id="next-link" href="/article/1">Article 1</a>' + audioFixture;
  }
  if (pathname === '/article/1' || pathname === '/article/1/details') {
    return [
      '<title>Article 1</title>',
      `<h1 id="route">${pathname === '/article/1/details' ? 'spa-details' : 'article-1'}</h1>`,
      '<a id="spa-link" href="/article/1/details">SPA Details</a>',
      '<a id="article2-link" href="/article/2">Article 2</a>',
      '<script>',
      "document.getElementById('spa-link').addEventListener('click', (e) => {",
      "  e.preventDefault(); history.pushState({ view: 'details' }, '', '/article/1/details');",
      "  document.getElementById('route').textContent = 'spa-details';",
      '});',
      '</script>', audioFixture,
    ].join('');
  }
  if (pathname === '/article/2' || pathname === '/article/2/view') {
    return [
      '<title>Article 2</title>',
      `<h1 id="route2">${pathname === '/article/2/view' ? 'spa2-view' : 'article-2'}</h1>`,
      '<a id="spa2-link" href="/article/2/view">SPA View 2</a>',
      '<a id="history-target-link" href="/history-target">History Target</a>',
      '<a id="sensitive-link" href="/oauth/callback?code=SECRET_OAUTH_CODE&state=xyz">OAuth Callback</a>',
      '<a id="popup-link" target="_blank" href="/popup-blue">Popup Blue</a>',
      '<script>',
      "document.getElementById('spa2-link').addEventListener('click', (e) => {",
      "  e.preventDefault(); history.pushState({ view: 'view2' }, '', '/article/2/view');",
      "  document.getElementById('route2').textContent = 'spa2-view';",
      '});',
      '</script>', audioFixture,
    ].join('');
  }
  if (pathname === '/oauth/callback') {
    return '<title>OAuth Callback</title><h1 id="oauth">Local Login Only</h1>' + audioFixture;
  }
  if (pathname === '/history-target') {
    return '<title>History Target</title><h1 id="history-target">History Target</h1>' + audioFixture;
  }
  if (pathname === '/popup-blue') {
    return '<title>Popup Blue</title><body style="background:#075985;color:white"><h1 id="popup-blue">POPUP BLUE PAGE</h1>' + audioFixture + '</body>';
  }
  return '<title>Destination</title><h1 id="destination">Loaded</h1>';
};

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Probe-Device');
  if (req.method === 'OPTIONS') return res.end();
  const url = new URL(req.url, base || 'http://127.0.0.1');
  let data = { ok: true };
  if (url.pathname === '/api/local_executor/devices') {
    data.devices = ['v2-a', 'v2-b'].map(device_id => ({ device_id, online: true,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'] }));
  } else if (url.pathname === '/api/cobrowser/windows') {
    data.windows = [];
  } else if (url.pathname === '/api/cobrowser/shared_tabs' && req.method === 'GET') {
    const device = req.headers['x-probe-device'];
    if (sharedOrderOnly) {
      const ids = !orderCanonical && device === 'v2-b' ? [...orderIds].reverse() : orderIds;
      data = { shared_tabs: ids.map(id => orderTabs.find(row => row.shared_tab_id === id)),
        shared_selection: selection, shared_order_revision: orderRevision };
    } else if (device === 'v2-a' && staleA) { data = { shared_tabs: [staleA, ...backgroundTabs, popupTab].filter(Boolean), shared_selection: selection }; staleA = null; }
    else data = { shared_tabs: [tab, ...backgroundTabs, popupTab].filter(Boolean), shared_selection: laggedPopupSelection || selection };
  } else if (url.pathname === '/api/cobrowser/shared_tabs/open') {
    const body = await bodyOf(req);
    let opened;
    if (body.url === 'flops://newtab') {
      assert.equal(tab, null, 'one explicit + creates one identity');
      tab = { shared_tab_id: randomUUID(), conversation_id: conversationId, generation: 1,
        canonical_url: 'flops://newtab', canonical_revision: 1, instances: [] };
      opened = tab;
    } else if (body.url === 'https://flops.xenotech.studio/_dev/browser-test/target.html?visit=background') {
      assert.equal(body.select, false, 'Cmd-click claims a background identity without selecting it');
      assert.ok(reports.has(`v2-a:background_gesture_released_${backgroundTabs.length + 1}`),
        'background identity is not published beneath the still-live native Cmd-click');
      await new Promise(resolve => setTimeout(resolve, 350));
      const backgroundTab = { shared_tab_id: randomUUID(), conversation_id: conversationId, generation: 1,
        canonical_url: body.url, canonical_revision: 1, instances: [instance(body.device_id)] };
      backgroundTabs.push(backgroundTab);
      opened = backgroundTab;
      const row = opened.instances.find(item => item.device_id === body.device_id);
      if (backgroundTabs.length === 1) {
        // Reproduce the current macOS field order: the claim response labels
        // the native popup, then a legacy relay with no activation metadata
        // arrives and finds that same entity.
        setTimeout(() => commands.get(body.device_id).push({ command: 'sharedtab.open', args: {
          sharedTabId: opened.shared_tab_id, generation: opened.generation,
          instanceId: row.instance_id, ownerConversationId: conversationId,
          url: opened.canonical_url,
        } }), 200);
      } else {
        // Also retain the opposite race covered by the previous regression:
        // the new-protocol relay arrives before the claim response.
        commands.get(body.device_id).push({ command: 'sharedtab.open', args: {
          sharedTabId: opened.shared_tab_id, generation: opened.generation,
          instanceId: row.instance_id, ownerConversationId: conversationId,
          url: opened.canonical_url, activate: false,
          claimMutationId: body.mutation_id,
        } });
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    } else {
      assert.equal(body.url, `${base}/popup-blue`, 'popup claim preserves the actual target URL');
      if (rejectFirstPopupClaim) {
        rejectFirstPopupClaim = false;
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ detail: 'simulated transient claim failure' }));
      }
      assert.equal(popupTab, null, 'one target=_blank gesture creates one popup identity');
      popupTab = { shared_tab_id: randomUUID(), conversation_id: conversationId, generation: 1,
        canonical_url: body.url, canonical_revision: 1, instances: [instance(body.device_id)] };
      opened = popupTab;
    }
    const beforeSelection = selection;
    if (body.select !== false) selection = { shared_tab_id: opened.shared_tab_id, revision: selection.revision + 1 };
    data = { ok: true, shared_tab: opened, selection };
    // Reproduce the field race: the mutation response reaches the executor
    // before the independently delivered inbox/GET selection stream. Metadata
    // is visible, but list reads temporarily return the previous selection.
    if (opened === popupTab) laggedPopupSelection = beforeSelection;
    else notify({ type: 'cobrowser_shared_selection', conversation_id: conversationId, selection });
    notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
    if (backgroundTabs.includes(opened)) notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
  } else if (url.pathname === '/api/cobrowser/shared_tabs/reorder' && sharedOrderOnly) {
    const body = await bodyOf(req);
    if (Number(body.base_revision) !== orderRevision || new Set(body.order || []).size !== orderIds.length ||
        !(body.order || []).every(id => orderIds.includes(id))) {
      res.statusCode = 409; data = { detail: { error: 'order_conflict', shared_order: { order: orderIds, revision: orderRevision } } };
    } else {
      orderIds = [...body.order]; orderRevision += 1;
      data = { ok: true, shared_order: { order: orderIds, revision: orderRevision } };
      notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
    }
  } else if (url.pathname === '/api/cobrowser/shared_tabs/select') {
    const body = await bodyOf(req);
    if (Number(body.base_revision) !== Number(selection.revision)) {
      res.statusCode = 409;
      data = { detail: 'selection conflict', selection };
    } else {
      selection = { shared_tab_id: String(body.shared_tab_id || ''), revision: selection.revision + 1 };
      data = { ok: true, selection };
      notify({ type: 'cobrowser_shared_selection', conversation_id: conversationId, selection });
    }
  } else if (url.pathname === '/api/cobrowser/shared_tabs/navigate') {
    const body = await bodyOf(req);
    navigatePosts.push({ url: body.url, device_id: body.device_id, source: body.source });
    assert.equal(body.shared_tab_id, tab.shared_tab_id);
    assert.equal(body.base_revision, tab.canonical_revision);
    assert.equal(body.source, 'explicit');
    const instances = tab.instances.some(row => row.device_id === body.device_id)
      ? tab.instances
      : [...tab.instances, instance(body.device_id)];
    tab = { ...tab, canonical_url: body.url, canonical_revision: tab.canonical_revision + 1, instances };
    data = { ok: true, shared_tab: tab };
    // Mirror server.py: fan out canonical revision to every existing replica.
    for (const row of tab.instances) pushOpen(row.device_id);
    // Deliver the prior back revision after the forward revision. A delayed
    // relay must not roll an already-newer replica back or echo a new write.
    if (body.url === `${base}/history-target` && navigatePosts.filter(row => row.url === body.url).length > 1) {
      const row = tab.instances.find(item => item.device_id === 'v2-b');
      if (row) setTimeout(() => commands.get('v2-b').push({ command: 'sharedtab.open', args: {
        sharedTabId: tab.shared_tab_id, generation: tab.generation,
        canonicalRevision: tab.canonical_revision - 1, instanceId: row.instance_id,
        ownerConversationId: conversationId, url: `${base}/article/2/view`, activate: false,
      } }), 50);
    }
    notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
  } else if (url.pathname === '/api/cobrowser/shared_tabs/title') {
    const body = await bodyOf(req);
    if (body.shared_tab_id !== tab.shared_tab_id || Number(body.generation) !== Number(tab.generation) ||
        Number(body.canonical_revision) !== Number(tab.canonical_revision) || body.url !== tab.canonical_url) {
      res.statusCode = 409; data = { detail: 'stale_document' };
    } else {
      const changed = tab.title !== String(body.title || '');
      tab = { ...tab, title: String(body.title || '') };
      data = { ok: true, changed, shared_tab: tab };
      if (changed) notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
    }
  } else if (url.pathname === '/api/cobrowser/shared_tabs/instances/open') {
    const body = await bodyOf(req);
    instanceOpens.push({ device_id: body.device_id, canonical_url: tab?.canonical_url, had_b_manual: reports.has('v2-b:b_spa1_addr') });
    if (!tab.instances.some(row => row.device_id === body.device_id)) {
      tab = { ...tab, instances: [...tab.instances, instance(body.device_id)] };
    }
    pushOpen(body.device_id, { activate: true });
    data = { ok: true, shared_tab: tab };
    notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
  } else if (url.pathname === '/api/cobrowser/shared_tabs/instances/close') {
    const body = await bodyOf(req);
    const before = structuredClone(tab);
    tab = { ...tab, instances: tab.instances.filter(row => row.device_id !== body.device_id),
      canonical_url: `${base}/destination?after-close=1`, canonical_revision: tab.canonical_revision + 1 };
    staleA = before;
    data = { ok: true, shared_tab: tab };
    notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
    if (tab.instances.some(row => row.device_id === 'v2-b')) pushOpen('v2-b');
    // A queued pre-close relay snapshot arrives after the real reap command.
    const oldInstance = before.instances.find(row => row.device_id === 'v2-a');
    if (oldInstance) {
      setTimeout(() => commands.get('v2-a').push({ command: 'sharedtab.open', args: {
        sharedTabId: before.shared_tab_id, generation: before.generation,
        instanceId: oldInstance.instance_id,
        ownerConversationId: conversationId, url: tab.canonical_url,
      } }), 350);
    }
  } else if (url.pathname === '/api/cobrowser/bookmarks') {
    data.bookmarks = [{ id: 'fixture', title: 'Destination', url: destination() }];
  } else if (url.pathname === '/probe/deliver') {
    const device = url.searchParams.get('device_id');
    data = { inbox: inbox.get(device).splice(0), commands: commands.get(device).splice(0) };
  } else if (url.pathname === '/probe/report') {
    const body = await bodyOf(req); reports.set(`${body.device_id}:${body.phase || 'final'}`, body); data = { ok: true };
    if (sharedOrderOnly && reports.has('v2-a:order_initial') && reports.has('v2-b:order_initial') && !orderCanonical) {
      orderCanonical = true;
      notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
    }
    if (body.phase === 'popup_response_consistent' && laggedPopupSelection) {
      laggedPopupSelection = null;
      notify({ type: 'cobrowser_shared_selection', conversation_id: conversationId, selection });
    }
  } else if (url.pathname === '/probe/status') {
    data = {
      reports: Object.fromEntries(reports),
      navigatePosts,
      instanceOpens,
      instances: tab ? tab.instances.map(row => row.device_id) : [],
      pageRequests,
    };
  } else if (!url.pathname.startsWith('/api/')) {
    if (url.pathname !== '/favicon.ico') pageRequests.push({ path: url.pathname + url.search, instances: tab ? tab.instances.map(r => r.device_id) : [] });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(pageHtml(url.pathname));
  } else {
    res.statusCode = 404; data = { detail: `unhandled ${req.method} ${url.pathname}` };
  }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data));
});

server.listen(0, '127.0.0.1', async () => {
  base = `http://127.0.0.1:${server.address().port}`;
  if (backgroundClaimOnly) {
    tab = { shared_tab_id: randomUUID(), conversation_id: conversationId, generation: 1,
      canonical_url: 'https://flops.xenotech.studio/_dev/browser-test#navigation', canonical_revision: 1,
      instances: [instance('v2-a')] };
    selection = { shared_tab_id: tab.shared_tab_id, revision: 1 };
    pushOpen('v2-a', { activate: true });
  }
  const children = [];
  const spawned = [];
  const start = device => {
    const profile = path.join(require('node:os').tmpdir(), `flops-probe-${device}-${randomUUID()}`);
    fs.mkdirSync(profile);
    const electron = path.join(root, 'node_modules/.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
    const args = [path.join(__dirname, 'test-cobrowser-newtab-tab-continuity.js'), `--user-data-dir=${profile}`];
    if (device === 'v2-a') args.push('--cobrowser-presentation-diagnostics');
    const child = spawn(electron,
      args, {
        cwd: root, shell: process.platform === 'win32',
        env: { ...process.env, PROBE_V2_CLIENT: device, PROBE_V2_BASE: base,
          PROBE_BACKGROUND_CLAIM_ONLY: backgroundClaimOnly ? '1' : '',
          PROBE_HISTORY_SYNC_ONLY: historySyncOnly ? '1' : '',
          PROBE_SHARED_ORDER_ONLY: sharedOrderOnly ? '1' : '' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
    spawned.push(child);
    child.stdout.on('data', chunk => process.stdout.write(`[${device}] ${chunk}`));
    child.stderr.on('data', chunk => process.stderr.write(`[${device}] ${chunk}`));
    children.push(new Promise((resolve, reject) => child.on('exit', code => code === 0 ? resolve() : reject(Error(`${device} exited ${code}`)))));
  };
  if (!backgroundClaimOnly) start('v2-b');
  start('v2-a');
  try {
    await Promise.all(children);
    if (sharedOrderOnly) {
      for (const device of ['v2-a', 'v2-b']) {
        assert.deepEqual(reports.get(`${device}:order_converged`)?.order, ['order-a', 'order-b', 'order-c']);
        assert.deepEqual(reports.get(`${device}:order_reordered`)?.order, ['order-c', 'order-a', 'order-b']);
        assert.deepEqual(reports.get(`${device}:order_stale_rejected`)?.order, ['order-c', 'order-a', 'order-b']);
      }
      assert.equal(orderRevision, 1);
      return server.close(() => process.exit(0));
    }
    if (historySyncOnly) {
      for (const device of ['v2-a', 'v2-b']) {
        assert.equal(reports.get(`${device}:history_target`)?.url, `${base}/history-target`);
        assert.equal(reports.get(`${device}:history_back`)?.url, `${base}/article/2/view`);
        assert.equal(reports.get(`${device}:history_forward`)?.url, `${base}/history-target`);
      }
      console.log(JSON.stringify({ pass: true, historySyncOnly: true,
        urls: navigatePosts.map(row => row.url) }));
      return server.close(() => process.exit(0));
    }
    if (backgroundClaimOnly) {
      const final = reports.get('v2-a:background_claim_only');
      assert.ok(final && final.tabs === 2, 'one source and one adopted background entity remain');
      console.log(JSON.stringify({ pass: true, backgroundClaimOnly: true, tabs: final.tabs }));
      return server.close(() => process.exit(0));
    }
    const final = ['v2-a:final', 'v2-b:final'].map(key => reports.get(key));
    assert.ok(final.every(Boolean));
    assert.equal(new Set(final.map(row => row.shared_tab_id)).size, 1);
    assert.ok(final.every(row => row.url === `${destination()}?after-close=1`));
    assert.equal(reports.get('v2-a:final').tabs, 4, 'popup owner retains source, two background and foreground entities');
    assert.equal(reports.get('v2-b:final').tabs, 1, 'metadata-only peer never materializes the popup entity');
    assert.equal(tab.instances.length, 2);
    assert.ok(navigatePosts.some(p => p.url === destination()), 'bookmark navigation published');
    assert.ok(navigatePosts.some(p => p.url === `${base}/article/1`), 'in-page full link navigation published');
    assert.ok(navigatePosts.some(p => p.url === `${base}/article/1/details`), 'in-site SPA route navigation published');
    assert.ok(navigatePosts.some(p => p.url === `${base}/article/2`), 'post-manual-open link navigation published');
    assert.ok(navigatePosts.some(p => p.url === `${base}/article/2/view`), 'post-manual-open SPA route navigation published');
    assert.ok(!navigatePosts.some(p => String(p.url || '').includes('/oauth/callback') || String(p.url || '').includes('SECRET_OAUTH_CODE')),
      'sensitive callback URL never broadcast');
    assert.ok(!instanceOpens.some(o => o.device_id === 'v2-b' && !o.had_b_manual),
      'v2-b never called /instances/open before explicit manual open');
    assert.equal(pageRequests.filter(r => r.path === '/destination').length, 1, '/destination requested only by A');
    assert.equal(pageRequests.filter(r => r.path === '/article/1').length, 1, '/article/1 requested only by A');
    console.log(JSON.stringify({ pass: true, identity: tab.shared_tab_id, canonical_url: tab.canonical_url,
      clients: final, instances: tab.instances.map(row => row.device_id), phases: [...reports.keys()],
      navigateUrls: navigatePosts.map(p => p.url), instanceOpens }));
    server.close(() => process.exit(0));
  } catch (error) {
    // Only stop Electron processes that this coordinator itself spawned.
    for (const child of spawned) {
      if (child.exitCode === null && !child.killed) {
        try { child.kill('SIGTERM'); } catch {}
      }
    }
    console.error(error); server.close(() => process.exit(1));
  }
});
