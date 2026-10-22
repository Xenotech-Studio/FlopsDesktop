// Real isolated Electron integration test. No dev server or process cleanup.
// electron scripts/test-cobrowser-playback.js --user-data-dir=/tmp/flops-probe-<uuid>
const { app, BrowserWindow, webContents } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile || !profile.startsWith('/tmp/flops-probe-')) throw Error('isolated profile required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const user = { origin: 'user', conversationId: 'playback-test' };
const agent = { ...user, origin: 'agent' };
const cmd = (c, a = {}, ctx = user) => browser.execCommand(c, a, ctx);
const wait = ms => new Promise(r => setTimeout(r, ms));
const sample = wc => wc.executeJavaScript(`({visibility:document.visibilityState,ready:document.readyState,raf:rafCount,
  videos:[...document.querySelectorAll('video')].map(v=>({paused:v.paused,time:v.currentTime,ready:v.readyState})),
  resolved:window.playResolved,cancelled:window.playCancelled})`);
// Silent PCM, generated in memory: no binary fixture, network dependency or audio.
const wav = Buffer.alloc(44 + 16000 * 30);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
let shell, server;
setTimeout(() => { console.error('FAIL: timeout'); app.exit(2); }, 60000).unref();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/media.wav') { res.setHeader('Content-Type', 'audio/wav'); return res.end(wav); }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<a id=link href=/child>background</a><input id=entry aria-label=entry>
      <video id=attr autoplay loop src=/media.wav></video>
      <video id=script muted loop src=/media.wav></video>
      <video id=cancel muted src=/media.wav></video>
      <script>window.rafCount=0;window.playResolved=false;window.playCancelled=false;
      const v=document.querySelector('#script');v.play().then(()=>playResolved=true);
      const c=document.querySelector('#cancel');c.play().catch(e=>playCancelled=e.name==='AbortError');c.pause();
      function tick(){rafCount++;document.body.style.background=rafCount%2?'#abc':'#cba';requestAnimationFrame(tick)}requestAnimationFrame(tick);
      </script>`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  shell = new BrowserWindow({ show: false, x: -12000, width: 1100, height: 750, webPreferences: { backgroundThrottling: false } });
  shell.showInactive(); shell.setPosition(-12000, 0); await shell.loadURL('about:blank');
  browser.configure({ getMainWindow: () => shell, app, appRoot: path.resolve(__dirname, '..') });
  await cmd('view.setBounds', { x: 0, y: 0, width: 1000, height: 650 });
  await cmd('view.setVisible', { visible: true });
  await cmd('control.setFollow', { follow: false });
  await cmd('navigate', { new_tab: true, url: base + '/parent' });
  const parent = webContents.getAllWebContents().find(w => w.getURL() === base + '/parent');
  const point = await parent.executeJavaScript(`(()=>{const r=document.querySelector('#link').getBoundingClientRect();return{x:r.x+5,y:r.y+5}})()`);
  for (const type of ['mousePressed', 'mouseReleased']) await parent.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', modifiers: 4, clickCount: 1 });
  await wait(1800);
  const child = webContents.getAllWebContents().find(w => w.getURL() === base + '/child');
  assert.ok(child);
  const state = await cmd('get_state'), tab = state.tabs.find(t => t.url === base + '/child');
  const before = await sample(child); await wait(1100); const after = await sample(child);
  assert.equal(after.ready, 'complete'); assert.equal(after.visibility, 'hidden');
  assert.equal(after.raf, before.raf); assert.equal(after.resolved, false); assert.equal(after.cancelled, true);
  for (const v of after.videos) { assert.equal(v.paused, true); assert.equal(v.time, 0); assert.ok(v.ready >= 2); }
  console.log('PASS background DOM/media loaded, rAF=0, attribute and muted scripted playback deferred', after);
  // Observe actual agent leases, including a read on an explicitly addressed tab.
  const transitions = [], original = child.setBackgroundThrottling.bind(child);
  child.setBackgroundThrottling = value => { transitions.push(value); return original(value); };
  const read = await cmd('read', { window_id: tab.id }, agent); assert.equal(read.ok, true);
  console.log('PASS agent read');
  const shot = await cmd('screenshot', { window_id: tab.id }, agent); assert.ok(shot.ok && shot.base64.length > 100);
  console.log('PASS agent screenshot');
  const query = await cmd('query', { window_id: tab.id, selector: '#entry' }, agent);
  assert.equal(query.ok, true);
  const typed = await cmd('type', { window_id: tab.id, ref: query.elements[0].ref, text: 'background input' }, agent);
  assert.equal(typed.ok, true);
  assert.equal(await child.executeJavaScript('document.querySelector("#entry").value'), 'background input');
  assert.ok(transitions.includes(false)); assert.equal(child.getBackgroundThrottling(), true);
  assert.equal((await cmd('get_state')).activeId, state.activeId);
  const leased = await sample(child);
  assert.equal(leased.visibility, 'hidden'); assert.equal(leased.videos[1].time, 0);
  console.log('PASS background agent read/screenshot/input; lease released without selecting tab or starting video');
  await cmd('tab.activate', { id: tab.id }); await wait(1200);
  const shown = await sample(child); assert.equal(shown.visibility, 'visible');
  assert.ok(shown.raf > after.raf); assert.equal(shown.resolved, true);
  for (const v of shown.videos.slice(0, 2)) { assert.equal(v.paused, false); assert.ok(v.time > 0.5); }
  assert.equal(shown.videos[2].paused, true);
  console.log('PASS selection resumes deferred media, cancellation stays cancelled', shown);
  await cmd('view.setVisible', { visible: false });
  await wait(100); assert.equal((await sample(child)).visibility, 'hidden');
  const viewer = { origin: 'user', conversationId: 'playback-viewer' };
  await cmd('window.share', { windowId: tab.id, conversationId: viewer.conversationId, active: true });
  await cmd('frame.start', { viewer_id: 'playback-test', codec: 'jpeg' }, viewer);
  assert.equal(child.getBackgroundThrottling(), false);
  const frame = await cmd('frame.next', { viewer_id: 'playback-test', timeout_ms: 1000 }, viewer); assert.ok(frame.base64);
  const rate = async () => {
    let frames = 0;
    const onFrame = (_event, method) => { if (method === 'Page.screencastFrame') frames++; };
    child.debugger.on('message', onFrame);
    const start = Date.now(), a = await sample(child);
    let delivered = 0;
    while (Date.now()-start < 1100) {
      const packet = await cmd('frame.next', { viewer_id: 'playback-test', timeout_ms: 200 }, viewer);
      if (packet.base64) delivered++;
    }
    const b = await sample(child);
    child.debugger.removeListener('message', onFrame);
    const seconds = (Date.now()-start)/1000;
    return { raf: (b.raf-a.raf)/seconds, captureFps: frames/seconds, deliveredFps: delivered/seconds };
  };
  const castBefore = await rate();
  await cmd('view.closeTransition', { phase:'prepare', token:'cast-close-probe', ids:[tab.id] });
  const castPendingClose = await rate();
  assert.ok(castPendingClose.raf >= castBefore.raf * 0.8 && castPendingClose.raf > 30);
  assert.ok(castPendingClose.captureFps >= castBefore.captureFps * 0.8 && castPendingClose.captureFps > 10);
  assert.ok(castPendingClose.deliveredFps >= castBefore.deliveredFps * 0.8);
  await cmd('view.closeTransition', { phase:'settle', token:'cast-close-probe', closedIds:[] });
  console.log('PASS cast rendering/capture during pending local close', { castBefore, castPendingClose });
  await cmd('frame.stop', { viewer_id: 'playback-test' });
  await wait(100); assert.equal(child.getBackgroundThrottling(), true); assert.equal((await sample(child)).visibility, 'hidden');
  console.log('PASS cast-host full-speed rendering and cleanup back to hidden throttled state');
  browser.destroyAll(); shell.destroy(); server.close(); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
