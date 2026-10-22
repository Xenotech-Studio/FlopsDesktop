// Run: ./node_modules/.bin/electron scripts/test-insert-reference-electron.cjs
// Separate Electron process + temporary userData; no running Flops profile, backend or deployment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, webContents, ipcMain } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(temp.startsWith('/tmp/flops-probe-'), 'isolated profile required');
app.setPath('userData', temp);
app.setPath('sessionData', temp);
const browser = require('../main/browserView');
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label) {
  for (let i = 0; i < 160; i++) { const value = await fn(); if (value) return value; await delay(50); }
  throw new Error('timeout: ' + label);
}
function bundle() {
  const webpack = require('webpack');
  const config = require('../config/webpack.config');
  return new Promise((resolve, reject) => webpack({ ...config, mode: 'development', devtool: false,
    entry: path.join(__dirname, 'fixtures/externalReferenceRenderer.jsx'),
    output: { path: temp, filename: 'fixture.js' }, plugins: [],
  }, (err, stats) => err || stats.hasErrors() ? reject(err || new Error(stats.toString('errors-only'))) : resolve()));
}
let server, main;
const ctx = { origin: 'user', conversationId: 'reference-test' };
const cmd = (name, args = {}) => browser.execCommand(name, args, ctx);
app.whenReady().then(async () => {
  await bundle();
  fs.writeFileSync(path.join(temp, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>');
  main = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true } });
  main.webContents.on('console-message', event => { if (event.level === 'error') console.error('RENDERER', event.message); });
  browser.configure({ getMainWindow: () => main, app, appRoot: root });
  browser.registerIpcHandlers(ipcMain);
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
  await main.loadFile(path.join(temp, 'index.html'));
  const host = async code => { try { return await main.webContents.executeJavaScript(code); } catch(e) { console.error('HOST CODE',code); throw e; } };
  await until(() => host('!!window.__fixture'), 'fixture ready');
  server = http.createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<script>window.atStart=typeof window.flops?.insertReference</script><h1>Fixture</h1><iframe src="about:blank"></iframe>'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const impostor = new BrowserWindow({ show: false, webPreferences: { preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true } });
  await impostor.loadURL(origin + '/impostor');
  assert.equal((await impostor.webContents.executeJavaScript('window.flopsCore.browser.externalReferenceAction({action:"list"})')).reason, 'forbidden');
  impostor.destroy();
  console.log('PASS host decision IPC rejects non-host WebContents');
  require('../main/settings').writeWindowCloseSetting({ cobrowserWebApiGrants: [{ origin, scopes: ['*'] }] });
  await cmd('view.setBounds', { x: 0, y: 0, width: 600, height: 500 });
  await cmd('view.setVisible', { visible: true });
  const nav = await cmd('navigate', { new_tab: true, url: origin + '/page' });
  const wc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === origin + '/page' && !w.isLoading()), 'page loaded');
  const state = await cmd('get_state');
  const wid = state.id || state.window_id || nav.window_id || nav.id;
  assert.ok(wid, JSON.stringify({ state, nav }));
  await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:true})`);
  assert.equal(await wc.executeJavaScript('window.atStart'), 'function');
  assert.equal(await wc.executeJavaScript('window.flops.version'), 1);
  assert.equal(await wc.mainFrame.frames[0].executeJavaScript('typeof window.__flopsReferenceBridge'), 'undefined');
  console.log('PASS document-start API, v1, iframe isolation');
  const params = { schemaVersion: 1, provider: 'hololab', type: 'workflow_node', requestId: 'first', resource: { uri: 'http://117.50.186.141:8828/n/1' }, display: { title: '工作流节点' }, snapshot: { text: 'snapshot', mediaType: 'text/plain' } };
  const start = async extra => { await wc.executeJavaScript(`window.answer=null; window.flops.insertReference(${JSON.stringify({ ...params, ...extra })}).then(r=>window.answer=r); 1`); };
  const answer = () => until(() => wc.executeJavaScript('window.answer'), 'webpage response');
  const card = () => until(() => host('!!document.querySelector("[role=alertdialog]")'), 'confirmation card');
  const click = async label => host(`[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)}).click(); 1`);
  await start({ kind: 'local_file_full' }); assert.equal((await answer()).reason, 'invalid_params');
  await start(); await card();
  assert.equal(await host('window.__fixture.keys().length'), 0);
  assert.equal(await host('!!document.querySelector("input[type=checkbox]")'), true, 'legacy wildcard must not grant insertReference');
  await host('document.querySelector("input[type=checkbox]").click()');
  await click('插入引用');
  assert.equal((await answer()).outcome, 'inserted');
  let records = await host('window.__fixture.records()');
  assert.equal(records.length, 1); assert.equal(records[0].kind, 'external:hololab:workflow_node');
  assert.equal(records[0].source.external.provenance.origin, origin);
  assert.equal(await host('window.__fixture.keys().length'), 1);
  console.log('PASS real page → main frame binding → confirmation → real Slate pill + send map → webpage response');
  await start(); assert.equal((await answer()).success, true); assert.equal(await host('window.__fixture.keys().length'), 1);
  const saved = require('../main/settings').readWindowCloseSetting().cobrowserWebApiGrants.find(g => g.origin === origin);
  assert.deepEqual(saved.scopes, ['showDocument', 'insertReference']);
  assert.equal(saved.grantSchemaVersion, 2);
  await start({ requestId: 'dedup' }); assert.equal((await answer()).outcome, 'already_present');
  assert.equal(await host('!!document.querySelector("[role=alertdialog]")'), false);
  // Explicit grants survive navigation; old wildcard/future scopes are tested separately.
  await wc.loadURL(origin + '/authorized');
  await start({ requestId: 'remembered' }); assert.equal((await answer()).outcome, 'already_present');
  assert.equal(await host('!!document.querySelector("[role=alertdialog]")'), false);
  await start({ requestId: 'automatic-new', resource: { uri: 'https://example.com/automatic' } });
  assert.equal((await answer()).outcome, 'inserted');
  assert.equal(await host('window.__fixture.keys().length'), 2);
  assert.equal(await host('!!document.querySelector("[role=alertdialog]")'), false);
  require('../main/settings').writeWindowCloseSetting({ cobrowserWebApiGrants: [] });
  console.log('PASS remembered explicit current scopes skip confirmation; revocation restores it');
  await start({ requestId: 'cancel' }); await card(); assert.equal(await host('!!document.querySelector("input[type=checkbox]")'), true); await click('取消'); assert.equal((await answer()).reason, 'declined');
  await host('window.__fixture.setMeta({encrypted:true,locked_reason:null})');
  await start({ requestId: 'encrypted', resource: { uri: 'https://example.com/private' } }); await card(); await click('插入引用');
  assert.equal((await answer()).outcome, 'inserted'); assert.equal(await host('window.__fixture.keys().length'), 3);
  await host('window.__fixture.setMeta({encrypted:true,locked_reason:"missing_key"})');
  await start({ requestId: 'locked', resource: { uri: 'https://example.com/locked' } }); await card(); await click('插入引用');
  assert.equal((await answer()).reason, 'encrypted_unavailable'); assert.equal(await host('window.__fixture.keys().length'), 3);
  await start({ requestId: 'switch' }); await card();
  await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:false})`);
  assert.equal((await answer()).reason, 'cancelled');
  console.log('PASS retry, dedup, decline, encrypted gate and inactive conversation cancellation');
  await host(`window.__fixture.setTarget({id:${JSON.stringify(wid)},active:true})`);
  await start({ requestId: 'navigation' }); await card();
  await wc.loadURL(origin + '/next');
  await until(() => host('!document.querySelector("[role=alertdialog]")'), 'navigation cancels card');
  assert.equal(await host('window.__fixture.keys().length'), 3);
  console.log('PASS navigation cancellation; no extra insertion');
  app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
app.on('will-quit', () => { server?.close(); });
process.on('exit', () => { try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) {} });
