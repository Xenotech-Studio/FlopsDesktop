'use strict';

/**
 * Isolated headless Electron regression probe for CoBrowser tab switching:
 *   1. Local IPC presentation switch (`tab.activate`, `sharedtab.default`) completes immediately with zero network.
 *   2. Rapid out-of-order `tab.activate` (`switchSeq`) rejects delayed older clicks, isolates conversations,
 *      and accepts a new `switchEpoch` after reload.
 *   3. Shared-tab window identity mismatch is rejected cleanly.
 *   4. Frozen old page with an active Agent visual overlay does NOT stall manual `tab.activate` (eliminates 3s block),
 *      and delayed background cleanup of the old run NEVER deletes a newer Agent run's visual overlay.
 *   5. Hiding the old view (`view.setVisible(false)`) during restore immediately clears native occlusion.
 *
 * Run directly via:
 *   ./node_modules/.bin/electron scripts/test-cobrowser-tab-switch-electron.cjs --user-data-dir=/tmp/flops-probe-<uuid>
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const ownUserData = path.join(os.tmpdir(), `flops-tab-switch-probe-${crypto.randomUUID()}`);
fs.mkdirSync(ownUserData, { recursive: true });
app.setPath('userData', ownUserData);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(30);
  }
  return false;
}

function startSyntheticPages() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/busy') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>BusyOldPage</title></head>
          <body style="background:#b91c1c;color:#fff">BUSY
          <script>window.__blockMain = (ms) => { const until = Date.now() + ms; while (Date.now() < until) {} };</script>
          </body></html>`);
        return;
      }
      const name = (req.url || '/a').slice(1).toUpperCase() || 'A';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Synthetic ${name}</title></head>
        <body style="background:#1e3a8a;color:#fff">PAGE ${name}</body></html>`);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

app.whenReady().then(async () => {
  const { server, port } = await startSyntheticPages();
  const hostWin = new BrowserWindow({
    width: 960,
    height: 640,
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  await hostWin.loadURL('data:text/html,<html><body>Synthetic CoBrowser Host</body></html>');

  const browserView = require(path.join(__dirname, '..', 'main', 'browserView.js'));
  browserView.configure({ getMainWindow: () => hostWin });

  const cid1 = 'probe-conv-1';
  const cid2 = 'probe-conv-2';
  const cmd = (command, args = {}, conversationId = cid1, origin = 'user') =>
    browserView.execCommand(command, args, { origin, conversationId });

  const visibleHttpViews = () =>
    hostWin.contentView.children
      .filter((v) => v.getVisible())
      .map((v) => ({ url: v.webContents?.getURL?.() || '', bounds: v.getBounds() }))
      .filter((v) => v.url.startsWith(`http://127.0.0.1:${port}/`));

  try {
    // Prepare visible pane geometry for conv1 and conv2
    await cmd('view.setBounds', { x: 20, y: 80, width: 800, height: 480, radius: 0 }, cid1);
    await cmd('view.setVisible', { visible: true, owner: 'pane', reason: 'probe-init' }, cid1);

    // Create 3 local shared entities (A, B, C) in conv1 and 1 in conv2
    const rA = await cmd('sharedtab.open', {
      sharedTabId: 'sh-A', generation: 1, canonicalRevision: 1,
      instanceId: 'sh-A:inst-1111111111111111', url: `http://127.0.0.1:${port}/a`,
      ownerConversationId: cid1, activate: true,
    }, cid1);
    const rB = await cmd('sharedtab.open', {
      sharedTabId: 'sh-B', generation: 1, canonicalRevision: 1,
      instanceId: 'sh-B:inst-2222222222222222', url: `http://127.0.0.1:${port}/b`,
      ownerConversationId: cid1, activate: false,
    }, cid1);
    const rC = await cmd('sharedtab.open', {
      sharedTabId: 'sh-C', generation: 1, canonicalRevision: 1,
      instanceId: 'sh-C:inst-3333333333333333', url: `http://127.0.0.1:${port}/c`,
      ownerConversationId: cid1, activate: false,
    }, cid1);
    const rConv2 = await cmd('sharedtab.open', {
      sharedTabId: 'sh-D', generation: 1, canonicalRevision: 1,
      instanceId: 'sh-D:inst-4444444444444444', url: `http://127.0.0.1:${port}/d`,
      ownerConversationId: cid2, activate: true,
    }, cid2);
    const idA = rA.id;
    const idB = rB.id;
    const idC = rC.id;
    assert.ok(idA && idB && idC && rConv2.id);
    const ready = await until(() => {
      const urls = hostWin.contentView.children.map((v) => v.webContents?.getURL?.() || '');
      return [`/a`, `/b`, `/c`].every((suffix) => urls.some((u) => u.endsWith(suffix)));
    });
    assert.equal(ready, true, 'synthetic tabs must finish initial load');

    // ── Case 1: Immediate local switch & sharedtab.default with zero server ──
    const tLocal = Date.now();
    const actB = await cmd('tab.activate', { id: idB, sharedTabId: 'sh-B', preserveAgent: true, switchEpoch: 'ep-1', switchSeq: 1 });
    const localSwitchMs = Date.now() - tLocal;
    assert.equal(actB.ok, true);
    assert.equal(actB.activeId, idB);
    assert.ok(localSwitchMs < 500, `Expected fast local switch, got ${localSwitchMs}ms`);
    assert.deepEqual(visibleHttpViews().map((v) => v.url), [`http://127.0.0.1:${port}/b`]);

    // ── Case 2: Out-of-order rapid switch (seq 3 arrives before delayed seq 2) ──
    const actC = await cmd('tab.activate', { id: idC, sharedTabId: 'sh-C', preserveAgent: true, switchEpoch: 'ep-1', switchSeq: 3 });
    assert.equal(actC.ok, true);
    assert.equal(actC.activeId, idC);

    // Delayed older seq 2 (Tab B) MUST be ignored as stale!
    const staleB = await cmd('tab.activate', { id: idB, sharedTabId: 'sh-B', preserveAgent: true, switchEpoch: 'ep-1', switchSeq: 2 });
    assert.equal(staleB.ok, true);
    assert.equal(staleB.stale, true);
    assert.equal(staleB.activeId, idC);
    assert.deepEqual(visibleHttpViews().map((v) => v.url), [`http://127.0.0.1:${port}/c`]);

    // Delayed older sharedtab.default (seq 1) MUST also be ignored as stale!
    const staleDef = await cmd('sharedtab.default', { sharedTabId: 'sh-home', generation: 1, switchEpoch: 'ep-1', switchSeq: 1 });
    assert.equal(staleDef.ok, true);
    assert.equal(staleDef.stale, true);
    assert.equal(staleDef.activeId, idC);

    // New switchEpoch (simulating renderer reload / remount) cleanly accepts seq 1!
    const reloadA = await cmd('tab.activate', { id: idA, sharedTabId: 'sh-A', preserveAgent: true, switchEpoch: 'ep-2', switchSeq: 1 });
    assert.equal(reloadA.ok, true);
    assert.equal(reloadA.stale, undefined);
    assert.equal(reloadA.activeId, idA);

    // Cross-conversation isolation: conv2 switching with seq 5 does not affect conv1's switchSeq.
    const actConv2 = await cmd('tab.activate', { id: rConv2.id, sharedTabId: 'sh-D', preserveAgent: true, switchEpoch: 'ep-conv2', switchSeq: 5 }, cid2);
    assert.equal(actConv2.ok, true);
    const conv1Next = await cmd('tab.activate', { id: idB, sharedTabId: 'sh-B', preserveAgent: true, switchEpoch: 'ep-2', switchSeq: 2 }, cid1);
    assert.equal(conv1Next.ok, true);
    assert.equal(conv1Next.activeId, idB);

    // ── Case 3: Shared-tab window identity mismatch rejected ──
    const mismatch = await cmd('tab.activate', { id: idB, sharedTabId: 'sh-C', preserveAgent: true, switchEpoch: 'ep-2', switchSeq: 3 });
    assert.equal(mismatch.ok, false);
    assert.match(String(mismatch.error || ''), /mismatch/i);

    // ── Case 4: Frozen old page with Agent visual does NOT stall tab.activate AND delayed cleanup never clears new run ──
    const rBusy = await cmd('sharedtab.open', {
      sharedTabId: 'sh-busy', generation: 1, canonicalRevision: 1,
      instanceId: 'sh-busy:inst-5555555555555555', url: `http://127.0.0.1:${port}/busy`,
      ownerConversationId: cid1, activate: true,
    }, cid1);
    const idBusy = rBusy.id;
    const busyReady = await until(() =>
      hostWin.contentView.children.some((v) => v.webContents?.getURL?.().endsWith('/busy')),
    );
    assert.equal(busyReady, true, 'busy page must finish load');

    // Agent run-1 reads busy page -> attaches _agentControlVisual (gen=1, runId=run-1)
    await cmd('read', { window_id: idBusy, run_id: 'run-1' }, cid1, 'agent');
    const busyView = hostWin.contentView.children.find((v) => v.webContents?.getURL?.().endsWith('/busy'));
    assert.ok(busyView, 'busy view must be attached');

    // Freeze busy renderer JS thread for 1200ms (simulating stalled heavy page)
    busyView.webContents.executeJavaScript('setTimeout(() => window.__blockMain(1200), 10)').catch(() => {});
    await sleep(60);

    // User manually switches to Tab C -> MUST NOT block on busy page's 3s visual cleanup!
    const tSwitch = Date.now();
    const fastSwitch = await cmd('tab.activate', { id: idC, sharedTabId: 'sh-C', preserveAgent: true, switchEpoch: 'ep-2', switchSeq: 4 });
    const fastSwitchMs = Date.now() - tSwitch;
    assert.equal(fastSwitch.ok, true);
    assert.equal(fastSwitch.activeId, idC);
    assert.ok(fastSwitchMs < 350, `Expected non-blocking switch <350ms despite frozen old page, got ${fastSwitchMs}ms`);
    assert.deepEqual(visibleHttpViews().map((v) => v.url), [`http://127.0.0.1:${port}/c`]);

    // While run-1's async cleanup is still waiting on the frozen renderer, a NEW agent run (run-2)
    // starts on the busy page! Wait for busy renderer to unblock and both operations to settle.
    const run2Promise = cmd('read', { window_id: idBusy, run_id: 'run-2' }, cid1, 'agent');
    await run2Promise;
    await sleep(250);

    // Verify run-2's DOM visual overlay was NOT deleted by run-1's delayed cleanup!
    const hasRun2Overlay = await busyView.webContents.executeJavaScript(
      `(() => { const el = document.getElementById('__flops_agent_control_visual__'); return el ? (el.dataset?.visualGen || 'present') : null; })()`,
    );
    assert.ok(hasRun2Overlay && Number(hasRun2Overlay) >= 2, `Expected new run-2 visual overlay preserved (gen>=2), got: ${hasRun2Overlay}`);

    // ── Case 5: Hiding native view during restore/preview immediately removes old view occlusion ──
    await cmd('view.setVisible', { visible: false, owner: 'pane', reason: 'presence' }, cid1);
    assert.deepEqual(visibleHttpViews(), []);

    console.log(JSON.stringify({
      ok: true,
      localSwitchMs,
      fastSwitchDuringFrozenOldPageMs: fastSwitchMs,
      run2OverlayVisualGen: hasRun2Overlay,
      casesPassed: 5,
    }, null, 2));
  } finally {
    try { browserView.destroyAll(); } catch {}
    try { browserView.stopBridgeServer(); } catch {}
    try { server.close(); } catch {}
    try { hostWin.destroy(); } catch {}
    try { fs.rmSync(ownUserData, { recursive: true, force: true }); } catch {}
    app.exit(0);
  }
}).catch((error) => {
  console.error('TEST_COBROWSER_TAB_SWITCH_FAILED:', error);
  try { fs.rmSync(ownUserData, { recursive: true, force: true }); } catch {}
  app.exit(1);
});
