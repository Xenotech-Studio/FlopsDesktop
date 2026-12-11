// Isolated, no-dialog lifecycle test for the CoBrowser control border/cursor.
const { app, BrowserWindow, webContents } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const rawProfile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(rawProfile && (rawProfile.startsWith('/tmp/flops-probe-') || /[\\/]flops-probe-/.test(rawProfile)));
const profile = path.resolve(rawProfile);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const browser = require('../main/browserView');
const user = { origin: 'user', conversationId: 'visual-pointer-probe' };
const agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const visualState = `(() => {
  const root = document.querySelector('#__flops_agent_control_visual__');
  const cursor = root?.querySelector('[data-cursor]');
  return {
    root: !!root,
    pointerEvents: root ? getComputedStyle(root).pointerEvents : null,
    display: cursor?.style.display || null,
    x: cursor ? parseFloat(cursor.style.left) : null,
    y: cursor ? parseFloat(cursor.style.top) : null,
    width: innerWidth,
    height: innerHeight,
    glyphTransform: cursor?.querySelector('svg')?.style.transform || '',
    moves: window.moves || 0,
    overs: window.overs || 0,
  };
})()`;

let shell;
let server;
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 60000).unref();

app.whenReady().then(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><style>body{margin:0}button{position:absolute;left:90px;top:80px;width:120px;height:48px}input{position:absolute;left:320px;top:90px;width:140px;height:36px}</style>
      <button id="target" onclick="window.clicks=(window.clicks||0)+1">target</button>
      <input id="field" aria-label="field">
      <script>
        window.moves=0; window.overs=0; window.moveLog=[];
        addEventListener('mousemove',e=>{moves++;moveLog.push({x:e.clientX,y:e.clientY,t:performance.now()})}); addEventListener('mouseover',()=>overs++);
      </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  shell = new BrowserWindow({ show: false, x: -12000, width: 900, height: 700, webPreferences: { backgroundThrottling: false } });
  await shell.loadURL('about:blank');
  shell.showInactive();
  shell.setPosition(-12000, 0);
  browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, '..') });
  await cmd('view.setBounds', { x: 0, y: 0, width: 760, height: 560, corners: { bl: 20, br: 20 } });
  await cmd('view.setVisible', { visible: true });

  const firstNav = await cmd('navigate', { new_tab: true, url: `${base}/first` });
  assert.equal(firstNav.ok, true, JSON.stringify(firstNav));
  const first = webContents.getAllWebContents().find(contents => contents.getURL() === `${base}/first`);
  assert.ok(first);
  first.setBackgroundThrottling(false);
  const firstId = firstNav.window_id || firstNav.id;

  await cmd('agent.visual.begin', { run_id: 'run-a', window_id: firstId }, agent);
  await cmd('read', { window_id: firstId, agent_run_id: 'run-a' }, agent);
  const initial = await first.executeJavaScript(visualState);
  assert.equal(initial.root, true);
  assert.equal(initial.display, 'block');
  assert.equal(initial.pointerEvents, 'none');
  assert.ok(Math.abs(initial.x - initial.width * 0.6) <= 1, JSON.stringify(initial));
  assert.ok(Math.abs(initial.y - initial.height * 0.6) <= 1, JSON.stringify(initial));
  assert.equal(initial.moves, 0, 'default marker must not dispatch mousemove');
  assert.equal(initial.overs, 0, 'default marker must not trigger hover');

  const query = await cmd('query', { window_id: firstId, selector: '#target', agent_run_id: 'run-a' }, agent);
  assert.equal(query.ok, true, JSON.stringify(query));
  const clickStarted = Date.now();
  const click = await cmd('click', { window_id: firstId, ref: query.elements[0].ref, agent_run_id: 'run-a' }, agent);
  assert.equal(click.ok, true, JSON.stringify(click));
  const clickElapsed = Date.now() - clickStarted;
  assert.ok(clickElapsed >= 180 && clickElapsed < 550, `click positioning uses browser-owned ~250ms timing: ${clickElapsed}`);
  const afterClick = await first.executeJavaScript(visualState);
  assert.equal(await first.executeJavaScript('window.clicks'), 1);
  assert.ok(afterClick.moves >= 5, 'click positioning dispatches a smooth mouse path');
  const clickDeltas = await first.executeJavaScript(`[
    Math.hypot(moveLog[0].x-${initial.x},moveLog[0].y-${initial.y}),
    ...moveLog.slice(1).map((point,index)=>Math.hypot(point.x-moveLog[index].x,point.y-moveLog[index].y)),
    Math.hypot(150-moveLog.at(-1).x,104-moveLog.at(-1).y),
  ]`);
  const peakDelta = Math.max(...clickDeltas);
  assert.ok(clickDeltas[0] < peakDelta * .6 && clickDeltas.at(-1) < peakDelta * .6,
    `piecewise timing starts and ends slower than its constant-speed middle: ${JSON.stringify(clickDeltas)}`);
  assert.notDeepEqual([afterClick.x, afterClick.y], [initial.x, initial.y]);

  await cmd('read', { window_id: firstId, agent_run_id: 'run-a' }, agent);
  await cmd('query', { window_id: firstId, selector: '#target', agent_run_id: 'run-a' }, agent);
  const afterReads = await first.executeJavaScript(visualState);
  assert.deepEqual([afterReads.x, afterReads.y], [afterClick.x, afterClick.y], 'reads retain the last real pointer position');
  assert.equal(afterReads.moves, afterClick.moves, 'reads do not dispatch another mousemove');
  assert.equal(afterReads.overs, afterClick.overs, 'reads do not dispatch another hover');

  const fieldQuery = await cmd('query', { window_id: firstId, selector: '#field', agent_run_id: 'run-a' }, agent);
  const typeStarted = Date.now();
  const typed = await cmd('type', { window_id: firstId, ref: fieldQuery.elements[0].ref, text: 'smooth', agent_run_id: 'run-a' }, agent);
  assert.equal(typed.ok, true, JSON.stringify(typed));
  const typeElapsed = Date.now() - typeStarted;
  assert.ok(typeElapsed >= 180 && typeElapsed < 550, `input positioning is independently timed near 250ms: ${typeElapsed}`);
  assert.equal(await first.executeJavaScript('field.value'), 'smooth');
  const targetAgain = await cmd('query', { window_id: firstId, selector: '#target', agent_run_id: 'run-a' }, agent);
  const hover = await cmd('hover', { window_id: firstId, ref: targetAgain.elements[0].ref, agent_run_id: 'run-a' }, agent);
  assert.equal(hover.ok, true, JSON.stringify(hover));

  const secondNav = await cmd('navigate', { new_tab: true, url: `${base}/second` });
  assert.equal(secondNav.ok, true, JSON.stringify(secondNav));
  const second = webContents.getAllWebContents().find(contents => contents.getURL() === `${base}/second`);
  assert.ok(second);
  const secondId = secondNav.window_id || secondNav.id;
  await cmd('agent.visual.begin', { run_id: 'run-a', window_id: secondId }, agent);
  await cmd('read', { window_id: secondId, agent_run_id: 'run-a' }, agent);
  const isolated = await second.executeJavaScript(visualState);
  assert.ok(Math.abs(isolated.x - isolated.width * 0.6) <= 1, JSON.stringify(isolated));
  assert.ok(Math.abs(isolated.y - isolated.height * 0.6) <= 1, JSON.stringify(isolated));
  assert.notDeepEqual([isolated.x, isolated.y], [afterClick.x, afterClick.y], 'a new tab must not inherit another tab pointer');
  assert.equal((await first.executeJavaScript(visualState)).root, false, 'only the currently controlled tab stays highlighted');

  await cmd('view.setBounds', { x: 0, y: 0, width: 40, height: 38, corners: { bl: 8, br: 8 } });
  await cmd('read', { window_id: secondId, agent_run_id: 'run-a' }, agent);
  const bounded = await second.executeJavaScript(visualState);
  assert.ok(bounded.x >= 2 && bounded.x <= Math.max(2, bounded.width - 2), JSON.stringify(bounded));
  assert.ok(bounded.y >= 2 && bounded.y <= Math.max(2, bounded.height - 2), JSON.stringify(bounded));
  assert.match(bounded.glyphTransform,/-1/,'edge pointer mirrors inward without moving its trusted hotspot');

  await cmd('agent.visual.begin', { run_id: 'run-b', window_id: secondId }, agent);
  await cmd('read', { window_id: secondId, agent_run_id: 'run-b' }, agent);
  await cmd('agent.visual.clear', { run_id: 'run-a' }, agent);
  assert.equal((await second.executeJavaScript(visualState)).root, true, 'late prior-run cleanup must not clear current state');
  await cmd('agent.visual.clear', { run_id: 'run-b' }, agent);
  assert.equal((await second.executeJavaScript(visualState)).root, false, 'run completion/cancel cleanup removes cursor and border');

  console.log('PASS CoBrowser visual pointer lifecycle and isolation');
  await cmd('group.destroy');
  shell.destroy();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  app.exit(0);
}).catch(async error => {
  console.error(error);
  try { await cmd('group.destroy'); } catch (_error) {}
  try { if (shell && !shell.isDestroyed()) shell.destroy(); } catch (_error) {}
  try { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } } catch (_error) {}
  app.exit(1);
});
