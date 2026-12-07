// Run: ./node_modules/.bin/electron --user-data-dir=/tmp/flops-probe-<uuid> scripts/test-wait-for-task-electron.cjs
// Separate Electron process + temporary userData. Talks only to the server named by
// FLOPS_PROBE_SERVER (an isolated test instance); without it, a stub server answers.
// Prints "CLAIM <json>" with what the webpage received, then exits (= Desktop closed).
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { app, BrowserWindow, webContents, ipcMain } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(path.isAbsolute(temp) && path.basename(temp).startsWith('flops-probe-'), 'isolated profile required');
app.setPath('userData', temp);
app.setPath('sessionData', temp);
// FLOPS_PROBE_REAL_CORE=1: an isolated real Core runs at FLOPS_RUNTIME_URL — business
// requests and proxy auth go through the real businessNetwork / cobrowserProxy code paths.
// Otherwise there is no Core: business requests go straight to the test server.
const FRONTEND = process.env.FLOPS_PROBE_MODE === 'frontend';
const AGENT_RECEIPT = process.env.FLOPS_PROBE_MODE === 'agent-receipt';
const REAL_CORE = process.env.FLOPS_PROBE_REAL_CORE === '1';
if (!REAL_CORE) {
  require('../main/businessNetwork').businessFetch = (url, options) => fetch(url, options);
  require('../main/cobrowserProxy').setAuth = async () => ({ ok: true });
}
const probeKey = process.env.FLOPS_PROBE_SYNTHETIC_WAIT_KEY;
let fixtureKeyAvailable = false;
let policyRunning = false;
const agentId = AGENT_RECEIPT && REAL_CORE ? 'default' : 'fixture-agent';
const agentKey = Buffer.alloc(32, 9);
function sealFixtureAgentReceipt(payload) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', agentKey, nonce);
  return Buffer.concat([nonce, cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
function openFixtureAgentReceipt({ ciphertext, waitId: _waitId, notificationOnly: _notificationOnly, ...binding }) {
  const bytes = Buffer.from(ciphertext, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', agentKey, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  const envelope = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
  return Object.entries(binding).every(([field, value]) => envelope[field] === value)
    ? { notification: envelope.notification } : {};
}
if (!REAL_CORE && (AGENT_RECEIPT || probeKey || !process.env.FLOPS_PROBE_SERVER)) {
  require('../bridge/runtimeClient').requestRuntime = async (route, options) => {
    if (route === '/core/chat/wait_notification/seal') {
      const payload = JSON.parse(options.body);
      assert.equal(payload.agentId, agentId);
      return AGENT_RECEIPT || fixtureKeyAvailable ? { ciphertext: sealFixtureAgentReceipt(payload) } : {};
    }
    if (route === '/core/chat/wait_notification/wire') return {};
    if (route === '/core/chat/wait_notification/open') return {};
    if (route === '/core/chat/wait_notification/completion_key') return {};
    assert.equal(route, '/core/chat/kconv');
    const { conversation_id } = JSON.parse(options.body);
    assert.equal(conversation_id, process.env.FLOPS_PROBE_CONVERSATION || 'wait-probe-conv');
    return { conversation_id, k_conv_b64: fixtureKeyAvailable || (!policyRunning && probeKey)
      ? probeKey || Buffer.alloc(32, 5).toString('base64') : null };
  };
}
const browser = require('../main/browserView');
const stage = label => { if (process.env.FLOPS_PROBE_VERBOSE) console.log('STAGE ' + label); };
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label) {
  for (let i = 0; i < 200; i++) { const value = await fn(); if (value) return value; await delay(50); }
  throw new Error('timeout: ' + label);
}
function bundle() {
  const webpack = require('webpack');
  const config = require('../config/webpack.config');
  return new Promise((resolve, reject) => webpack({ ...config, mode: 'development', devtool: false, cache: false,
    entry: path.join(__dirname, 'fixtures/externalWaitRenderer.jsx'),
    output: { path: temp, filename: 'fixture.js' }, plugins: [],
  }, (err, stats) => err || stats.hasErrors() ? reject(err || new Error(stats.toString('errors-only'))) : resolve()));
}
const conv = process.env.FLOPS_PROBE_CONVERSATION || 'wait-probe-conv';
let pageServer, stubServer, main;
const ctx = { origin: 'user', conversationId: conv };
const accessToken = process.env.FLOPS_PROBE_ACCESS_TOKEN || 'probe-user-token';
const cmd = (name, args = {}) => browser.execCommand(name, args, ctx);
const PAGE = `<!doctype html><meta charset="utf-8"><h1>订单导出</h1>
<button id="go">让 Flops 等待此任务完成时进行处理</button><iframe src="about:blank"></iframe>
<script>
document.getElementById('go').onclick = () => {
  window.answer = null;
  window.flops.waitForTask(Object.assign({ schemaVersion: 1, mode: 'backend', title: '导出订单报表',
    description: '大约 1 分钟', leaseSeconds: 30, maxDurationSeconds: 600 }, window.extra || {}))
    .then(r => { window.answer = r; });
};
</script>`;
app.whenReady().then(async () => {
  let base = process.env.FLOPS_PROBE_SERVER || '';
  const stubCalls = [];
  let dropCommittedReply;
  let stubFrontendActive = false;
  let stubMeta = { encrypted: false };
  let policyWait;
  let policyCase;
  const protectedMeta = { encrypted: false, bound_agent_id: agentId,
    agent_profile: { agent_id: agentId, encrypted: true } };
  if (!base) {
    stubServer = http.createServer((req, res) => {
      let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
        stubCalls.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && req.url.endsWith('/meta')) return res.end(JSON.stringify(stubMeta));
        if (req.url === `/api/cobrowser/waits/${policyWait}/complete`) {
          return res.end(JSON.stringify({ wait_id: policyWait, state: 'succeeded' }));
        }
        if (req.url === '/api/cobrowser/waits/cancel-authorization') {
          stubFrontendActive = false;
          return res.end('{"ok":true}');
        }
        if (req.url.startsWith('/api/cobrowser/waits/') && req.url.endsWith('/revoke')) return res.end('{"state":"void"}');
        if (req.url !== '/api/cobrowser/waits/authorize') { res.statusCode = 404; return res.end('{"detail":"Not Found"}'); }
        if (policyCase) {
          policyWait = 'xw_' + policyCase;
          return res.end(JSON.stringify({ wait_id: policyWait, state: 'active', mode: 'frontend',
            lease_expires_at: new Date(Date.now() + 60000).toISOString(), heartbeat_interval_ms: 15000 }));
        }
        if (JSON.parse(body).mode === 'frontend') {
          stubFrontendActive = true;
          dropCommittedReply = () => res.destroy();
          return;
        }
        res.end(JSON.stringify({ wait_id: 'xw_stub', state: 'authorized', claim_code: 'fxc_stub', claim_expires_at: 'later' }));
      });
    });
    await new Promise(r => stubServer.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${stubServer.address().port}`;
  }
  if (REAL_CORE) {
    const net = await require('../main/businessNetwork').initialize();
    assert.equal(typeof net.gui_effective, 'boolean', 'real Core network preferences: ' + JSON.stringify(net));
    console.log('PASS real Core network preferences initialised (gui_effective=' + net.gui_effective + ')');
  }
  stage('bundle'); await bundle(); stage('bundled');
  fs.writeFileSync(path.join(temp, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>');
  main = new BrowserWindow({ show: true, width: 1000, height: 800, webPreferences: { preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  main.webContents.on('console-message', event => { if (event.level === 'error') console.error('RENDERER', event.message); });
  browser.configure({ getMainWindow: () => main, app, appRoot: root });
  browser.registerIpcHandlers(ipcMain);
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
  let cardOpenCalls = 0;
  let cardKconvCalls = 0;
  if (probeKey) {
    ipcMain.handle('core:chat:getConversationKConv', (event, payload) => {
      cardKconvCalls += 1;
      assert.equal(event.sender, main.webContents);
      assert.equal(payload.conversation_id, conv);
      return { conversation_id: conv, k_conv_b64: probeKey };
    });
  }
  if (stubServer || AGENT_RECEIPT) ipcMain.handle('core:chat:openAgentWaitNotification', (event, payload) => {
    cardOpenCalls += 1;
    assert.equal(event.sender, main.webContents);
    if (!REAL_CORE) return openFixtureAgentReceipt(payload);
    return require('../bridge/runtimeClient').requestRuntime('/core/chat/wait_notification/open', {
      method: 'POST', body: JSON.stringify(payload),
    });
  });
  // Capability probes in bridge/preload.js are synchronous; answer them so no window can stall.
  for (const ch of ['native-scroll:available', 'scroll-perf:available']) ipcMain.on(ch, event => { event.returnValue = false; });
  if (AGENT_RECEIPT && REAL_CORE) {
    const { requestRuntime } = require('../bridge/runtimeClient');
    ipcMain.handle('core:chat:getConversation', (event, payload) => {
      assert.equal(event.sender, main.webContents);
      assert.equal(payload.conversationId, conv);
      const params = new URLSearchParams({ mark_read: 'false' });
      if (payload.messagesLimit != null) params.set('messages_limit', payload.messagesLimit);
      return requestRuntime('/core/chat/conversations/' + encodeURIComponent(conv) + '?' + params);
    });
    ipcMain.handle('core:chat:getConversationMeta', (event, payload) => {
      assert.equal(event.sender, main.webContents);
      assert.equal(payload.conversationId, conv);
      return requestRuntime('/core/chat/conversations/' + encodeURIComponent(conv) + '/meta');
    });
  }
  const query = AGENT_RECEIPT && REAL_CORE ? { conv, realPanel: '1' } : { conv };
  await main.loadFile(path.join(temp, 'index.html'), { query });
  const host = async code => main.webContents.executeJavaScript(code);
  await until(() => host('!!window.__fixture'), 'fixture ready'); stage('fixture ready');
  pageServer = http.createServer((_req, res) => { stage('page hit ' + _req.url); res.setHeader('Content-Type', 'text/html'); res.end(PAGE); });
  await new Promise(r => pageServer.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${pageServer.address().port}`;

  if (probeKey) {
    const { sealWaitNotification } = require('../main/externalWaitNotificationCrypto');
    const openConvFixture = (ciphertext, conversationId, expectedOrigin, expectedPhase, expectedId, keyB64) => {
      const bytes = Buffer.from(ciphertext, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(-16));
      const env = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
      return env.conversationId === conversationId && env.origin === expectedOrigin &&
        env.phase === expectedPhase && env.id === expectedId
        ? { v: 1, state: 'opened', notification: env.notification, run_status: null }
        : { v: 1, state: 'unavailable', run_status: null };
    };
    for (const phase of ['registered', 'terminal']) {
      const title = '演示加密气泡 ' + phase;
      const id = 'sealed-' + phase;
      const ciphertext = await sealWaitNotification(conv, origin, phase, id, { title });
      const event = { kind: 'external_wait', phase, status: phase === 'registered' ? 'running' : 'succeeded',
        state: phase === 'registered' ? 'active' : 'succeeded', origin, notification_ciphertext: ciphertext,
        notification_conversation_id: conv, notification_binding_id: id,
        core_projection: openConvFixture(ciphertext, conv, origin, phase, id, probeKey) };
      const project = async (conversationId, locked) => {
        await host(`window.__fixture.setReceipt(${JSON.stringify({ event, conversationId, locked })}); 1`);
      };
      const shown = () => host(`document.body.textContent.includes(${JSON.stringify(title)})`);
      await project(conv, false);
      await until(shown, 'decrypted receipt is visible');
      await project(conv, true);
      await until(async () => !(await shown()), 'locked receipt hides the site text');
      await project('unrelated-conversation', false);
      assert.equal(await shown(), false);
    }
    assert.equal(cardKconvCalls, 0, 'TaskEventCard must not request getConversationKConv directly');
    await host('window.__fixture.setReceipt(null); 1');
    console.log('PASS encrypted receipt cards show both phases only in the unlocked original conversation');
  }

  const impostor = new BrowserWindow({ show: false, webPreferences: { preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true } });
  for (const ev of ['dom-ready', 'did-finish-load', 'did-fail-load', 'did-stop-loading']) impostor.webContents.on(ev, (...a) => stage('impostor ' + ev + ' ' + JSON.stringify(a.slice(1, 3))));
  stage('impostor load'); await Promise.race([impostor.loadURL(origin + '/impostor'), delay(15000).then(() => { throw new Error('impostor load stalled'); })]); stage('impostor loaded');
  assert.equal((await impostor.webContents.executeJavaScript('window.flopsCore.browser.externalWaitAction({action:"list"})')).reason, 'forbidden');
  impostor.destroy();
  console.log('PASS card decisions IPC rejects non-host WebContents');
  // Server credentials without an executor id: shared-tab sync stays off in the probe.
  stage('identify'); await cmd('env.identify', { serverBaseUrl: base, accessToken });

  // Even an "all current" grant for this origin must not skip the card.
  require('../main/settings').writeWindowCloseSetting({ cobrowserWebApiGrants: [{ origin, scopes: ['*', 'showDocument', 'insertReference', 'waitForTask'], grantSchemaVersion: 2 }] });
  await cmd('view.setBounds', { x: 0, y: 0, width: 600, height: 500 });
  await cmd('view.setVisible', { visible: true });
  stage('navigate'); const nav = await cmd('navigate', { new_tab: true, url: origin + '/orders' });
  let wc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === origin + '/orders' && !w.isLoading()), 'page loaded');
  const state = await cmd('get_state');
  const wid = state.id || state.window_id || nav.window_id || nav.id;
  assert.ok(wid);
  await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:true})`);
  assert.equal(await wc.executeJavaScript('typeof window.flops.waitForTask'), 'function');
  assert.equal(await wc.mainFrame.frames[0].executeJavaScript('typeof window.flops'), 'undefined');
  console.log('PASS document-start API exposes waitForTask in the top frame only');

  const press = async (extra = {}) => { await wc.executeJavaScript(`window.extra=${JSON.stringify(extra)}; document.getElementById('go').click(); 1`); };
  const answer = () => until(() => wc.executeJavaScript('window.answer'), 'webpage response');
  const card = () => until(() => host('!!document.querySelector("[role=alertdialog]")'), 'confirmation card');
  const click = async label => {
    const find = `[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)})`;
    await until(() => host(`Boolean(${find} && !(${find}).disabled)`), 'enabled button ' + label);
    return host(`${find}.click(); 1`);
  };

  await press({ conversationId: 'other' });
  assert.equal((await answer()).reason, 'invalid_params');
  console.log('PASS page cannot pick a conversation');

  await press({ requestId: 'decline' }); await card();
  assert.equal(await host('!!document.querySelector("input[type=checkbox]")'), false, 'no always-allow option');
  await click('取消');
  assert.equal((await answer()).reason, 'declined');
  console.log('PASS per-request card despite stored grants; decline');

  await press({ requestId: 'nav' }); await card();
  await wc.loadURL(origin + '/orders?next');
  await until(() => host('!document.querySelector("[role=alertdialog]")'), 'navigation cancels card');
  await press({ requestId: 'switch' }); await card();
  await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:false})`);
  assert.equal((await answer()).reason, 'cancelled');
  await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:true})`);
  console.log('PASS navigation and conversation switch withdraw the request');

  if (AGENT_RECEIPT) {
    if (REAL_CORE) await until(() => host('window.__fixture.inboxReady'), 'real Core inbox connected');
    const registration = 'synthetic-electron-agent-registration';
    const completion = 'synthetic-electron-agent-completion';
    await press({ mode: 'frontend', requestId: 'protected', notification: { title: registration, agentText: registration } });
    await card();
    if (REAL_CORE) {
      await host(`(() => {
        const trace = window.__waitTrace = { origin: performance.timeOrigin, everSawPlaceholder: false, maxCardsSeen: 0 };
        const marker = ${JSON.stringify(registration)};
        document.addEventListener('click', event => {
          trace.click = event.timeStamp;
          trace.handler = performance.now();
        }, { capture: true, once: true });
        const observer = new MutationObserver(() => {
          const cards = [...document.querySelectorAll('.task-event-head')];
          if (cards.length > trace.maxCardsSeen) trace.maxCardsSeen = cards.length;
          if (cards.some(card => card.textContent.includes('网站任务等待已登记') && !card.textContent.includes(marker))) {
            trace.everSawPlaceholder = true;
          }
          if (!trace.dom && cards.length) {
            trace.dom = performance.now();
            trace.firstDomHadTitle = cards.some(card => card.textContent.includes(marker));
            requestAnimationFrame(() => { trace.frame = performance.now(); });
          }
          if (!trace.title && cards.some(card => card.textContent.includes(marker))) {
            trace.title = performance.now();
          }
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      })()`);
    }
    await click('允许等待并写回执');
    const receipt = await answer();
    const registeredAt = Date.now();
    assert.equal(receipt.success, true);
    assert.deepEqual(Object.keys(receipt).sort(), ['heartbeatIntervalMs', 'leaseExpiresAt', 'mode', 'requestId', 'success', 'waitId']);
    for (const [phase, title] of [['registered', registration], ['terminal', completion]]) {
      if (phase === 'terminal') {
        if (REAL_CORE) assert.ok(Date.now() - registeredAt < 20000, 'registration reply precedes the 20-second completion');
        const result = await wc.executeJavaScript(`window.flops.finishTask(${JSON.stringify(receipt.waitId)}, {
          completionId: 'done', outcome: 'succeeded', notification: { title: ${JSON.stringify(completion)}, agentText: ${JSON.stringify(completion)} }
        })`);
        assert.equal(result.success, true);
      }
      const event = await until(async () => {
        const response = await fetch(`${base}/api/conversations/${encodeURIComponent(conv)}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!response.ok) throw new Error('isolated conversation history HTTP ' + response.status);
        const history = await response.json();
        assert.equal(history.id, conv);
        assert.equal(history.encrypted, false);
        assert.equal(JSON.stringify(history).includes(registration), false);
        assert.equal(JSON.stringify(history).includes(completion), false);
        const matching = history.messages.map(message => message.task_event)
          .filter(candidate => candidate?.wait_id === receipt.waitId && candidate.phase === phase);
        assert.ok(matching.length <= 1);
        return matching[0];
      }, phase + ' server receipt');
      assert.equal(event.notification_agent_id, agentId);
      assert.ok(event.notification_agent_ciphertext);
      if (REAL_CORE) {
        await until(() => host(`[...document.querySelectorAll('.task-event-head[aria-expanded=false]')].some(
          card => card.textContent.includes(${JSON.stringify(title)}))`), phase + ' visible in the open conversation');
        fs.writeFileSync(path.join(temp, phase + '.title-shown'), '');
        await until(() => fs.existsSync(path.join(temp, phase + '.started')), phase + ' reached the model');
        await until(() => host('!!document.querySelector("button.send-button.is-stop:not([disabled])")'),
          phase + ' interrupt control while streaming');
        await until(() => host(`[...document.querySelectorAll('.bubble-role')].some(role =>
          role.textContent.includes('(thinking)'))`), phase + ' reasoning stream visible');
        const expectedCards = phase === 'registered' ? 1 : 2;
        assert.equal(await host('document.querySelectorAll(".task-event-head").length'), expectedCards,
          phase + ' must render exactly ' + expectedCards + ' card(s) with zero duplicate while thinking');
        assert.equal(await host('document.querySelectorAll(".assistant-bubble .task-event-head").length'), 0,
          phase + ' trigger card must not duplicate inside FLOPS (THINKING) bubble');
        await until(() => host(`window.__fixture.inboxTrace.some(event =>
          event.type === 'conversation_run' && /^[a-f0-9]{32}$/.test(event.runId) && event.running)`), 'protected run start received');
        let reloadedMidThinking = false;
        if (phase === 'terminal' && process.env.FLOPS_PROBE_RELOAD_DURING_THINKING === '1') {
          reloadedMidThinking = true;
          const reloaded = once(main.webContents, 'did-finish-load');
          main.webContents.reload();
          await reloaded;
          await until(() => host('window.__fixture.inboxReady'), 'post-reload inbox reconnected');
          await until(() => host(`[...document.querySelectorAll('.task-event-head')].some(
            card => card.textContent.includes(${JSON.stringify(title)}))`), 'post-reload terminal card visible');
          await until(() => host(`[...document.querySelectorAll('.bubble-role')].some(role =>
            role.textContent.includes('(thinking)'))`), 'post-reload thinking resumed');
          assert.equal(await host('document.querySelectorAll(".task-event-head").length'), 2,
            'post-reload mid-thinking must still show exactly 2 cards');
          assert.equal(await host('document.querySelectorAll(".assistant-bubble .task-event-head").length'), 0,
            'post-reload mid-thinking must have 0 cards inside FLOPS (THINKING)');
        }
        fs.writeFileSync(path.join(temp, phase + '.allow-reply'), '');
        const reply = `[...document.querySelectorAll('.assistant-bubble')].filter(bubble =>
          bubble.textContent.includes(${JSON.stringify('synthetic-reply-' + title)}))`;
        await until(() => host(`(${reply}).length === 1`), phase + ' standard assistant bubble');
        assert.equal(await host('document.querySelectorAll("[data-protected-wait-reply]").length'), 0);
        await until(() => host(`!!(${reply})[0]?.querySelector('.markdown-content-toolbar .markdown-copy-btn')`),
          phase + ' standard copy action');
        await until(() => host(`!!(${reply})[0]?.querySelector('.markdown-content-toolbar .markdown-regenerate-btn')`),
          phase + ' standard regenerate action');
        assert.equal(await host(`[...document.querySelectorAll('.bubble-role')].some(role => role.textContent.includes('(thinking)'))`), false);
        if (reloadedMidThinking) {
          await until(() => host(`window.__fixture.inboxTrace.some(event =>
            event.type === 'conversation_run' && /^[a-f0-9]{32}$/.test(event.runId) && !event.running)`), 'post-reload terminal run end received');
        }
        if (phase === 'registered') {
          const timing = await until(() => host(`(() => {
            const t = { ...window.__waitTrace, inbox: window.__fixture.inboxTrace[0]?.time };
            return ['click', 'handler', 'inbox', 'dom', 'frame', 'title'].every(key => Number.isFinite(t[key])) ? t : null;
          })()`), 'registration first-frame timing');
          for (const key of ['click', 'handler', 'inbox', 'dom', 'frame', 'title']) assert.ok(Number.isFinite(timing[key]), key);
          assert.equal(timing.firstDomHadTitle, true, 'first rendered card must already carry website custom title');
          assert.equal(timing.everSawPlaceholder, false, 'must never flash default placeholder title before custom title');
          assert.equal(timing.maxCardsSeen, 1, 'must never render duplicate cards during registration');
          assert.equal(cardOpenCalls, 0, 'TaskEventCard must not call openAgentWaitNotification');
          console.log('WAIT TIMING ' + JSON.stringify({ requestId: receipt.requestId, waitId: receipt.waitId, ...timing }));
        }
        continue;
      }
      const opened = openFixtureAgentReceipt({
        ciphertext: event.notification_agent_ciphertext, conversationId: conv, agentId, origin, phase,
        id: event.notification_binding_id,
      });
      const projectedEvent = {
        ...event,
        core_projection: opened?.notification
          ? { v: 1, state: 'opened', notification: opened.notification, run_status: null }
          : { v: 1, state: 'authorization_failed', run_status: 'authorization_failed' },
      };
      const project = (boundAgentId, locked) => host(`window.__fixture.setReceipt(${JSON.stringify({
        event: projectedEvent, conversationId: conv, boundAgentId, locked,
      })}); 1`);
      const shown = () => host(`document.body.textContent.includes(${JSON.stringify(title)})`);
      await project(agentId, false);
      await until(() => host(`[...document.querySelectorAll('.task-event-head[aria-expanded=false]')].some(
        card => card.textContent.includes(${JSON.stringify(title)}))`), 'protected title displayed on collapsed card');
      await project(agentId, true);
      await until(async () => !(await shown()), 'protected receipt hidden');
      await project('rebound-agent', false);
      assert.equal(await shown(), false);
      await host('window.__fixture.setReceipt(null); 1');
    }
    if (REAL_CORE) {
      const replies = '[...document.querySelectorAll(".assistant-bubble")].filter(b => b.textContent.includes("synthetic-reply-synthetic-electron-agent"))';
      const expectedRunEnds = process.env.FLOPS_PROBE_RELOAD_DURING_THINKING === '1' ? 1 : 2;
      await until(() => host(`new Set(window.__fixture.inboxTrace.filter(event =>
        event.type === 'conversation_run' && /^[a-f0-9]{32}$/.test(event.runId) && !event.running)
        .map(event => event.runId)).size === ${expectedRunEnds}`), 'standard runs delivered terminal events');
      await host('window.__fixture.reconnectInbox(); 1');
      await until(() => host('window.__fixture.inboxReady'), 'inbox reconnected');
      assert.equal(await host(replies + '.length'), 2);
      const fixtureSession = process.env.FLOPS_PROBE_SESSION_FILE;
      assert.ok(path.isAbsolute(fixtureSession));
      const session = fs.readFileSync(fixtureSession, 'utf8');
      const writeSession = json => {
        fs.writeFileSync(fixtureSession + '.probe', json, { mode: 0o600 });
        fs.renameSync(fixtureSession + '.probe', fixtureSession);
      };
      writeSession(JSON.stringify({ ...JSON.parse(session), k_user_base64: '' }));
      try {
        const loaded = once(main.webContents, 'did-finish-load');
        main.webContents.reload();
        await loaded;
        await until(() => host('document.querySelectorAll(".task-event-head").length === 2'), 'keyless history restored');
        await until(() => host('document.body.textContent.includes("解锁后可运行 Agent")'), 'keyless receipt explains how to proceed');
        assert.equal(await host(replies + '.length'), 0);
        assert.equal(await host(`document.body.textContent.includes(${JSON.stringify(registration)})`), false);
        assert.equal(await host(`document.body.textContent.includes(${JSON.stringify(completion)})`), false);
      } finally {
        writeSession(session);
      }
      const unlocked = once(main.webContents, 'did-finish-load');
      main.webContents.reload();
      await unlocked;
      await until(() => host(replies + '.length === 2'), 'unlocked reload restores both replies once');
      assert.equal(await host(replies + '[0].querySelectorAll(".markdown-copy-btn").length'), 1);
      assert.equal(await host(replies + '[1].querySelectorAll(".markdown-copy-btn").length'), 1);
      assert.equal(await host('document.querySelectorAll(".task-event-head").length'), 2);
      const terminalReply = `(${replies}).find(b => b.textContent.includes(${JSON.stringify(completion)}))`;
      await host(`Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: { writeText: async text => { window.__copiedProtectedReply = text; } } }); 1`);
      await host(`${terminalReply}.querySelector('.markdown-copy-btn').click(); 1`);
      await until(() => host(`window.__copiedProtectedReply?.includes(${JSON.stringify(completion)})`),
        'standard copy copied the protected reply');
      const getTerminalReply = async () => {
        const response = await fetch(`${base}/api/conversations/${encodeURIComponent(conv)}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        assert.equal(response.status, 200);
        const history = await response.json();
        const anchor = `task-event-xwait:${receipt.waitId}:terminal`;
        assert.equal(history.messages.filter(message => message._msg_id === anchor).length, 1);
        return history.messages.find(message => message.role === 'assistant' &&
          message.metadata?.background_event_anchor === anchor);
      };
      const before = await getTerminalReply();
      assert.ok(before._msg_id && before.content_ciphertext && !before.content);
      await host(`${terminalReply}.querySelector('.markdown-regenerate-btn').click(); 1`);
      const after = await until(async () => {
        const reply = await getTerminalReply();
        return reply && reply._msg_id !== before._msg_id && reply.content_ciphertext ? reply : null;
      }, 'standard regenerate persisted a new protected reply for the same canonical receipt');
      assert.notEqual(after.run_id, before.run_id);

      await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:true}); 1`);
      await press({ mode: 'frontend', requestId: 'failed-projection',
        notification: { title: 'synthetic-failed-receipt', agentText: 'synthetic-failed-receipt' } });
      await card();
      await click('允许等待并写回执');
      const failed = await answer();
      assert.equal(failed.success, true);
      await until(() => host('document.body.textContent.includes("Agent 执行失败")'), 'projection failure visible in receipt');
      await until(async () => {
        const meta = await fetch(`${base}/api/conversations/${encodeURIComponent(conv)}/meta`,
          { headers: { Authorization: `Bearer ${accessToken}` } }).then(r => r.json());
        return !meta.active_chat_v2_run_id;
      }, 'failed projection released active pointer');
      const revoke = await fetch(`${base}/api/cobrowser/waits/${failed.waitId}/revoke`, {
        method: 'POST', headers: { Authorization: `Bearer ${accessToken}` },
      });
      assert.equal(revoke.status, 200);
      await until(() => host('document.body.textContent.includes("Agent 授权已失效，请重新授权")'),
        'revoked receipt shows authorization failure');



      assert.equal(cardOpenCalls, 0, 'real Electron run must make 0 card /open calls');
      assert.equal(cardKconvCalls, 0, 'real Electron run must make 0 card getConversationKConv calls');
    }
    console.log('PASS real Electron displayed protected registration and completion from isolated server history');
    app.quit();
    return;
  }

  if (FRONTEND) {
    async function registerFrontend(requestId) {
      await press({ mode: 'frontend', requestId, notification: { title: '前端登记预览', agentText: '前端登记上下文' } });
      await card();
      await click('允许等待并写回执');
      const receipt = await answer();
      assert.deepEqual(Object.keys(receipt).sort(),
        ['heartbeatIntervalMs', 'leaseExpiresAt', 'mode', 'requestId', 'success', 'waitId']);
      assert.equal(receipt.mode, 'frontend');
      assert.equal(receipt.success, true);
      return receipt;
    }
    const active = await registerFrontend('frontend-complete');
    const waitId = JSON.stringify(active.waitId);
    const heartbeat = `window.flops.heartbeatTask(${waitId}, {progress: {percent: 42}})`;
    const finish = `window.flops.finishTask(${waitId}, {completionId: 'done', outcome: 'succeeded', summary: 'synthetic-private-frontend-body', result: { ref: 'front-order-42' }, notification: { title: '前端完成', agentText: '前端完成上下文' }})`;
    const foreignUrl = origin.replace('127.0.0.1', 'localhost') + '/other';
    for (const url of [origin + '/other', foreignUrl]) {
      await cmd('navigate', { new_tab: true, url });
      const other = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url && !w.isLoading()), 'other tab loaded');
      assert.equal((await other.executeJavaScript(heartbeat)).reason, 'forbidden');
      assert.equal((await other.executeJavaScript(finish)).reason, 'forbidden');
    }
    await cmd('tab.activate', { id: wid });
    const switched = process.env.FLOPS_PROBE_OTHER_CONVERSATION;
    assert.ok(switched);
    const otherCtx = { ...ctx, conversationId: switched };
    assert.equal((await cmd('window.share', { windowId: wid, conversationId: switched, active: true })).ok, true);
    await cmd('view.setVisible', { visible: false });
    await browser.execCommand('view.setBounds', { x: 0, y: 0, width: 600, height: 500 }, otherCtx);
    await browser.execCommand('view.setVisible', { visible: true }, otherCtx);
    await delay(1100);
    const renewed = await wc.executeJavaScript(heartbeat);
    assert.equal(renewed.success, true, JSON.stringify(renewed));
    assert.ok(Date.parse(renewed.leaseExpiresAt) > Date.parse(active.leaseExpiresAt));
    assert.equal((await wc.executeJavaScript(finish)).idempotent, false);
    assert.equal((await wc.executeJavaScript(finish)).idempotent, true);
    await browser.execCommand('view.setVisible', { visible: false }, otherCtx);
    await cmd('window.unshare', { windowId: wid, conversationId: switched });
    await cmd('view.setVisible', { visible: true });
    await wc.loadURL(origin + '/orders?new-document');
    assert.equal((await wc.executeJavaScript(heartbeat)).reason, 'forbidden');
    assert.equal((await wc.executeJavaScript(finish)).reason, 'forbidden');
    const abandoned = await registerFrontend('frontend-close');
    await cmd('tab.close', { id: wid });
    await until(() => wc.isDestroyed(), 'approved tab closed');
    console.log('PASS frontend lease renewed while the same document was presented in another conversation; finish retry is idempotent');
    console.log('PASS same-origin tab, foreign origin, and new document cannot use the receipt');
    console.log('FRONTEND ' + JSON.stringify({ active, abandoned, origin }));
    app.exit(0);
    return;
  }

  await press({ requestId: 'click-1', notification: { title: '后端登记预览', agentText: '后端登记上下文', url: origin + '/orders' } }); await card();
  await until(() => host('document.body.textContent.includes("后端登记预览")'), 'trusted registration preview');
  if (stubServer) {
    await cmd('view.setPanePresence', { visible: true, bounds: { x: 0, y: 0, width: 600, height: 500 } });
    await cmd('view.setVisible', { visible: true, owner: 'pane' });
    await cmd('view.setVisible', { visible: false, owner: 'default' });
    await cmd('view.setVisible', { visible: false, owner: 'pane', reason: 'yield:external-wait' });
  }
  await click('允许等待并写回执');
  const got = await answer();
  assert.equal(got.success, true, JSON.stringify(got));
  assert.deepEqual(Object.keys(got).sort(), ['claimCode', 'claimExpiresAt', 'endpoint', 'requestId', 'success', 'waitId']);
  assert.equal(got.endpoint, base.replace(/\/+$/, '') + '/api/external-waits');
  assert.ok(!JSON.stringify(got).includes(conv), 'page never sees the conversation id');
  if (stubCalls.length) {
    const call = stubCalls.find(c => c.url === '/api/cobrowser/waits/authorize');
    assert.equal(call.body.conversation_id, conv);
    assert.equal(call.body.origin, origin);
    assert.equal(call.body.notification_consent, true);
    assert.equal(call.body.notification.title, '后端登记预览');
    assert.equal(call.auth, `Bearer ${accessToken}`);
  }
  console.log('PASS approval → server authorize bound to presenting conversation + top-level origin → page receipt');
  if (stubServer) {
    await cmd('view.setVisible', { visible: true, owner: 'pane' });
    const originalPage = wc;
    const policyNav = await cmd('navigate', { new_tab: true, url: origin + '/policy' });
    wc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === origin + '/policy' && !w.isLoading()), 'policy fixture page');
    const policyState = await cmd('get_state');
    const policyTab = policyState.id || policyState.window_id || policyNav.window_id || policyNav.id;
    assert.ok(policyTab && policyTab !== wid);
    await host(`window.__fixture.setTarget({id:${JSON.stringify(policyTab)},active:true})`);
    const plain = { encrypted: false };
    const encrypted = { encrypted: true };
    const capableLabel = '允许等待并写回执';
    policyRunning = true;
    for (const [name, initial, afterPreview, beforeFinish, keyReady, text, registration, completion] of [
      ['plain', plain, plain, plain, false, '支持网站的自定义', 'clear', 'clear'],
      ['legacy-plain', { id: conv }, { id: conv }, { id: conv }, false, '支持网站的自定义', 'clear', 'clear'],
      ['encrypted', encrypted, encrypted, encrypted, true, '支持加密登记和完成', 'sealed', 'sealed'],
      ['agent-only', protectedMeta, protectedMeta, protectedMeta, true, '绑定了加密 Agent', 'agent', 'agent'],
      ['agent-key-missing', protectedMeta, protectedMeta, protectedMeta, false, '暂无法安全封装', 'none', 'none'],
      ['key-missing', encrypted, encrypted, encrypted, false, '暂无法安全封装', 'none', 'none'],
      ['changes-before-approval', plain, protectedMeta, protectedMeta, false, '支持网站的自定义', 'none', 'none'],
      ['changes-before-finish', plain, plain, protectedMeta, false, '支持网站的自定义', 'clear', 'none'],
    ]) {
      policyCase = name;
      stubMeta = initial;
      fixtureKeyAvailable = keyReady;
      await press({ mode: 'frontend', requestId: name, notification: { title: '测试登记文案' } });
      await card();
      await until(() => host(`document.body.textContent.includes(${JSON.stringify(text)})`), 'receipt capability ' + name);
      const capable = !['agent-key-missing', 'key-missing'].includes(name);
      const beforeApproval = stubCalls.length;
      stubMeta = afterPreview;
      await click(capable ? capableLabel : '允许等待');
      const receipt = await answer();
      assert.equal(receipt.success, true);
      assert.deepEqual(Object.keys(receipt).sort(), ['heartbeatIntervalMs', 'leaseExpiresAt', 'mode', 'requestId', 'success', 'waitId']);
      const auth = stubCalls.slice(beforeApproval).find(call => call.url.endsWith('/authorize')).body;
      const fields = body => ['notification', 'notification_ciphertext', 'notification_agent_ciphertext']
        .map(field => Object.hasOwn(body, field));
      const expected = mode => [mode === 'clear', mode === 'sealed', mode === 'agent'];
      assert.deepEqual(fields(auth), expected(registration));
      assert.equal(auth.notification_consent === true, registration !== 'none');
      stubMeta = beforeFinish;
      assert.equal((await wc.executeJavaScript(`window.flops.finishTask(${JSON.stringify(receipt.waitId)}, {
        completionId: 'done', outcome: 'succeeded', notification: { title: '测试完成文案' }
      })`)).success, true);
      const completed = stubCalls.at(-1).body;
      assert.deepEqual(fields(completed), expected(completion));
      if (name === 'agent-only') {
        for (const [body, phase, id, title] of [
          [auth, 'registered', auth.request_id, '测试登记文案'],
          [completed, 'terminal', receipt.waitId, '测试完成文案'],
        ]) {
          assert.equal(body.notification_agent_id, agentId);
          assert.equal(JSON.stringify(body).includes(title), false);
          const opened = openFixtureAgentReceipt({
            ciphertext: body.notification_agent_ciphertext, conversationId: conv, agentId, origin, phase, id,
          });
          const event = {
            kind: 'external_wait', origin, phase, state: phase === 'registered' ? 'active' : 'succeeded',
            notification_agent_id: agentId, notification_agent_ciphertext: body.notification_agent_ciphertext,
            notification_conversation_id: conv, notification_binding_id: id,
            core_projection: opened?.notification
              ? { v: 1, state: 'opened', notification: opened.notification, run_status: null,
                  ...(process.env.FLOPS_PROBE_TRANSPORT_PUBLIC_KEY ? { summary: 'synthetic-summary-' + title } : {}) }
              : { v: 1, state: 'authorization_failed', run_status: 'authorization_failed' },
          };
          const project = (boundAgentId, locked) => host(`window.__fixture.setReceipt(${JSON.stringify({
            event, conversationId: conv, boundAgentId, locked,
          })}); 1`);
          const shown = () => host(`document.body.textContent.includes(${JSON.stringify(title)})`);
          await project(agentId, false);
          await until(shown, 'agent receipt displayed in the original conversation');
          if (process.env.FLOPS_PROBE_TRANSPORT_PUBLIC_KEY) {
            await host("document.querySelector('.task-event-head[aria-expanded=false]')?.click(); 1");
            await until(() => host(`document.body.textContent.includes(${JSON.stringify('synthetic-summary-' + title)})`),
              'protected summary displayed');
          }
          await project(agentId, true);
          await until(async () => !(await shown()), 'agent receipt hidden while locked');
          await project('rebound-agent', false);
          assert.equal(await shown(), false);
        }
        assert.equal(cardOpenCalls, 0, 'TaskEventCard must not call openAgentWaitNotification directly');
        await host('window.__fixture.setReceipt(null); 1');
      }
    }
    policyCase = null;
    policyRunning = false;
    stubMeta = plain;
    await cmd('tab.close', { id: policyTab });
    await cmd('tab.activate', { id: wid });
    wc = originalPage;
    await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:true})`);
    console.log('PASS trusted card distinguishes plain, encrypted, encrypted Agent and missing key; submissions recheck protection');
    const beforeLostResponse = stubCalls.length;
    await press({ mode: 'frontend', requestId: 'lost-response' }); await card();
    await cmd('view.setVisible', { visible: false, owner: 'pane', reason: 'yield:external-wait' });
    await click('允许等待');
    await until(() => stubFrontendActive, 'server committed before its response');
    // Leave and come straight back while registration is in flight.
    await cmd('view.setPanePresence', { visible: false });
    await cmd('view.setVisible', { visible: false, owner: 'pane', reason: 'presence' });
    assert.equal((await answer()).reason, 'cancelled');
    await cmd('view.setPanePresence', { visible: true });
    await cmd('view.setVisible', { visible: true, owner: 'pane' });
    dropCommittedReply();
    await until(() => !stubFrontendActive, 'cleanup of an unreceived registration');
    const frontendCalls = stubCalls.slice(beforeLostResponse).filter(c => c.body?.mode === 'frontend');
    assert.equal(frontendCalls.length, 1, 'leaving cancels retries even after returning');
    const cleanup = stubCalls.find(c => c.url.endsWith('/cancel-authorization'));
    assert.deepEqual(cleanup.body, { conversation_id: conv, origin, request_id: frontendCalls[0].body.request_id });
    console.log('PASS actual pane departure cancels; lost frontend response is cleaned up by request key');
  } else {
    console.log('CLAIM ' + JSON.stringify({ ...got, origin }));
  }
  app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
app.on('will-quit', () => { pageServer?.close(); stubServer?.close(); try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) {} });
process.on('exit', () => { try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) {} });
