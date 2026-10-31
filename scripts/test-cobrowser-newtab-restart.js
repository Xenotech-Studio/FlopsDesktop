/* node scripts/test-cobrowser-newtab-restart.js
 * Real separate Electron processes, shared mock meta, persisted local profiles; no user session.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gid = 'newtab-aabbccddeeff0011';
const cid = 'restart-fixture';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 120; i++) { if (await predicate()) return; await delay(50); }
  throw new Error('Timed out waiting for fixture');
}
async function worker() {
  const { app, BrowserWindow, webContents } = require('electron');
  const profile = process.env.CB_FIXTURE_PROFILE;
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  await app.whenReady();
  const browser = require('../main/browserView');
  const main = new BrowserWindow({ show: false, width: 900, height: 700 });
  await main.loadURL('about:blank');
  browser.configure({ getMainWindow: () => main, app, appRoot: path.resolve(__dirname, '..') });
  const base = process.env.CB_FIXTURE_BASE;
  const phase = process.env.CB_FIXTURE_PHASE;
  const device = phase === 'peer' ? 'fixture-pc' : 'fixture-mac';
  const command = (name, args = {}, conversationId = cid) => browser.execCommand(name, args, { origin: 'user', conversationId });
  const homes = () => webContents.getAllWebContents().filter((wc) => wc.getURL().endsWith('/cobrowser-home.html'));
  try {
    if (phase === 'late-identity') {
      await command('tab.new', { windowId: gid, url: 'flops://newtab' });
      await until(() => homes().length === 1);
    }
    await command('env.identify', { executorId: device, serverBaseUrl: base, accessToken: 'fixture' });
    if (phase === 'late-identity') {
      await until(() => homes().length === 0);
      assert.equal(homes().length, 0, 'identify must physically reap a pre-identity consumed view');
      assert.equal((await command('get_state')).tabs.length, 0);
    }
    if (phase === 'consume') {
      await command('tab.new', { windowId: gid, url: 'flops://newtab' });
      await until(() => homes().length === 1 && !homes()[0].isLoading());
      const home = homes()[0];
      home.session.webRequest.onBeforeRequest({ urls: ['https://www.bing.com/search*'] }, (_request, callback) => callback({ redirectURL: base + '/result' }));
      try {
        await home.executeJavaScript("document.querySelector('input').value='restart';document.querySelector('form').requestSubmit()", true);
      } catch (error) {
        // Submitting consumes this page and destroys its frame. That can race the
        // executeJavaScript reply; the lifecycle and persisted result are checked below.
        assert.match(String(error), /Render frame was disposed before the request completed/);
      }
      await until(() => home.isDestroyed());
      assert.equal(homes().length, 0, 'consumed WebContents really closed');
      await until(async () => (await (await fetch(base + '/fixture')).json()).some((r) => r.executor_id === device));
    } else if (phase === 'peer') {
      await command('tab.new', { windowId: gid, url: 'flops://newtab' });
      await until(() => homes().length === 1);
      assert.deepEqual((await command('get_state')).consumedNewtabIds, []);
    } else {
      await command('conversation.activate', { includeDefaultPages: true });
      if (phase === 'empty') {
        const empty = await command('get_state');
        assert.equal(empty.tabs.length, 0);
        assert.equal(homes().length, 0, 'empty state has no orphan view');
        const meta = await (await fetch(base + '/api/cobrowser/windows')).json();
        assert.equal(meta.windows.filter((r) => !empty.consumedNewtabIds.includes(r.window_id)).length, 0);
        // The renderer's confirmed-empty branch requests a fresh default, with a new ID.
        const fresh = await command('tab.new');
        assert.notEqual(fresh.id, gid);
        await until(() => homes().length === 1);
      } else {
        assert.equal(homes().length, 0, 'restart restores the result, never the consumed home');
        // Pane detach/reattach and conversation switching retain the result's identity.
        await command('conversation.attachUI');
        const before = (await command('get_state')).activeId;
        await command('conversation.detachUI');
        await command('conversation.activate', {}, 'other-fixture');
        await command('conversation.attachUI');
        await command('conversation.activate', { includeDefaultPages: true });
        assert.equal((await command('get_state')).activeId, before);
      }
    }
    const state = await command('get_state');
    assert.equal(state.tabs.length, 1, phase + ': exactly one tab');
    assert.equal(state.activeId, state.tabs[0].id, phase + ': active view belongs to visible tabs');
    assert.equal(state.tab.id, state.activeId);
    console.log('PASS process:', phase, 'tabs=1, active view matches, homes=' + homes().length);
    browser.destroyAll(); main.destroy(); app.exit(0);
  } catch (error) { console.error(error); browser.destroyAll(); app.exit(1); }
}
async function controller() {
  const { spawn } = require('node:child_process');
  const http = require('node:http');
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-restart-'));
  const records = new Map([[gid, { window_id: gid, special: 'newtab', executor_id: '', url: 'flops://newtab', owner_conversation_id: cid }]]);
  let serial = 1;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const args = body ? JSON.parse(body) : {};
    let result = { ok: true };
    if (req.url === '/fixture') result = [...records.values()];
    else if (req.url.startsWith('/api/cobrowser/windows/sync')) {
      for (const r of args.upsert || []) records.set(r.window_id, r);
      for (const id of args.removed || []) records.delete(id);
    } else if (req.url.startsWith('/api/cobrowser/windows/open')) {
      const r = { ...records.get(gid), window_id: 'newtab-' + (++serial).toString(16).padStart(16, '0') };
      records.set(r.window_id, r); result.window = r;
    } else if (req.url.startsWith('/api/cobrowser/executor_windows')) result.window_ids = [...records.keys()];
    else if (req.url.startsWith('/api/cobrowser/windows')) {
      const conv = new URL(req.url, 'http://fixture').searchParams.get('conversation_id');
      result.windows = [...records.values()].filter((r) => !conv || r.owner_conversation_id === conv);
    } else { res.end('<title>Result fixture</title>result'); return; }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const phase of ['consume', 'restart', 'late-identity', 'peer', 'empty']) {
      if (phase === 'empty') for (const [id, r] of records) if (!r.special) records.delete(id);
      const profile = path.join(fixtureDir, phase === 'peer' ? 'pc' : 'mac'); fs.mkdirSync(profile, { recursive: true });
      await new Promise((resolve, reject) => {
        const child = spawn(require('electron'), [__filename], { stdio: 'inherit', env: { ...process.env,
          CB_FIXTURE_PROFILE: profile, CB_FIXTURE_PHASE: phase, CB_FIXTURE_BASE: `http://127.0.0.1:${server.address().port}` } });
        child.on('error', reject);
        child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(phase + ' exit ' + code)));
      });
      assert.equal(records.get(gid).special, 'newtab');
      assert.equal(records.get(gid).executor_id, '', 'shared default never mutated');
    }
  } finally { server.close(); fs.rmSync(fixtureDir, { recursive: true, force: true }); }
}
(process.versions.electron ? worker() : controller()).catch((error) => { console.error(error); process.exit(1); });
