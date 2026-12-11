// Real CDP wheel/drag tests against an isolated local page. No dialogs or user profile.
const { app, BrowserWindow, webContents } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const user = { origin: 'user', conversationId: 'pointer-input-probe' };
const agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

let shell;
let server;
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 60000).unref();

app.whenReady().then(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/interrupted') {
      res.end('<!doctype html><script>window.releases=0;addEventListener("mouseup",()=>releases++)</script>interrupted');
      return;
    }
    res.end(`<!doctype html><style>
      body{margin:0;height:1600px}#nested{position:absolute;left:20px;top:20px;width:240px;height:160px;overflow:auto;border:1px solid}
      #nested-content{height:900px;background:linear-gradient(#fff,#777)}
      #canvas{position:absolute;left:300px;top:20px;width:300px;height:160px;background:#ddd}
      #node{position:absolute;left:80px;top:260px;width:100px;height:60px;background:#48f;color:white}
      #pan{position:absolute;left:300px;top:240px;width:300px;height:180px;background:#eee}
    </style>
    <div id="nested"><div id="nested-content"></div></div><div id="canvas">canvas</div>
    <div id="node">node</div><div id="pan">flow background</div>
    <script>
      let drag=null;
      window.moveLog=[]; window.wheelLog=[];
      canvas.addEventListener('wheel',e=>{wheelLog.push({x:e.deltaX,y:e.deltaY,t:performance.now(),shift:e.shiftKey});e.preventDefault()},{passive:false});
      node.addEventListener('mousedown',e=>{drag={kind:'node',x:e.clientX,y:e.clientY,l:node.offsetLeft,t:node.offsetTop}});
      pan.addEventListener('mousedown',e=>{drag={kind:'pan',x:e.clientX,y:e.clientY,px:window.panX||0,py:window.panY||0}});
      addEventListener('mousemove',e=>{
        moveLog.push({x:e.clientX,y:e.clientY,t:performance.now(),buttons:e.buttons});
        if(!drag)return;
        if(window.interruptDrag){window.interruptDrag=false;location.href='/interrupted';return;}
        if(drag.kind==='node'){node.style.left=(drag.l+e.clientX-drag.x)+'px';node.style.top=(drag.t+e.clientY-drag.y)+'px'}
        else {window.panX=drag.px+e.clientX-drag.x;window.panY=drag.py+e.clientY-drag.y;pan.dataset.transform=panX+','+panY}
      });
      addEventListener('mouseup',()=>{window.mouseUps=(window.mouseUps||0)+1;drag=null});
    </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  shell = new BrowserWindow({ show: false, x: -12000, width: 900, height: 700, webPreferences: { backgroundThrottling: false } });
  await shell.loadURL('about:blank');
  shell.showInactive(); shell.setPosition(-12000, 0);
  browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, '..') });
  await cmd('view.setBounds', { x: 0, y: 0, width: 760, height: 560, corners: { bl: 16, br: 16 } });
  await cmd('view.setVisible', { visible: true });
  const nav = await cmd('navigate', { new_tab: true, url: `${base}/fixture` });
  assert.equal(nav.ok, true, JSON.stringify(nav));
  const page = webContents.getAllWebContents().find(contents => contents.getURL() === `${base}/fixture`);
  assert.ok(page);
  const windowId = nav.window_id || nav.id;

  const nestedStarted = Date.now();
  const nestedWheel = await cmd('scroll', {
    mode: 'coordinates', x: 120, y: 100, delta_x: 0, delta_y: 180,
    modifiers: [], window_id: windowId,
  }, agent);
  assert.equal(nestedWheel.dispatch_status, 'completed', JSON.stringify(nestedWheel));
  assert.ok(Date.now() - nestedStarted >= 550, 'wheel includes browser-timed pointer positioning and gesture');
  await wait(100);
  assert.ok(await page.executeJavaScript('nested.scrollTop > 0'), 'wheel scrolls the nested target under its coordinates');
  assert.equal(await page.executeJavaScript('scrollY'), 0, 'nested wheel does not fake a window.scrollTo');

  await page.executeJavaScript('wheelLog=[]');
  const canvasWheel = await cmd('scroll', {
    mode: 'coordinates', x: 360, y: 90, delta_x: 35, delta_y: -70,
    modifiers: ['Shift'], window_id: windowId,
  }, agent);
  assert.equal(canvasWheel.dispatch_status, 'completed', JSON.stringify(canvasWheel));
  await wait(50);
  const wheel = await page.executeJavaScript('wheelLog');
  assert.ok(wheel.length > 5, JSON.stringify(wheel));
  assert.ok(wheel.every(event => event.shift), 'modifiers stay held for every wheel slice');
  const wheelSum = { x: wheel.reduce((sum,event)=>sum+event.x,0), y: wheel.reduce((sum,event)=>sum+event.y,0) };
  assert.ok(Math.abs(wheelSum.x-35)<1e-5, JSON.stringify({ wheelSum, wheel }));
  assert.ok(Math.abs(wheelSum.y+70)<1e-5, `wheel slices integrate to the exact requested total within renderer float precision: ${JSON.stringify({ wheelSum, wheel })}`);
  assert.ok(canvasWheel.target_duration_ms >= 400 && canvasWheel.target_duration_ms <= 600, JSON.stringify(canvasWheel));
  assert.ok(canvasWheel.duration_ms >= 380 && canvasWheel.duration_ms < 850, JSON.stringify(canvasWheel));
  assert.ok(wheel.at(-1).t-wheel[0].t >= 350, 'wheel spans the browser-owned random duration');
  await page.executeJavaScript('wheelLog=[]');
  const legacyDurationWheel = await cmd('scroll', {
    mode: 'coordinates', x: 360, y: 90, delta_x: 0, delta_y: 12,
    duration_ms: 120, window_id: windowId,
  }, agent);
  assert.equal(legacyDurationWheel.dispatch_status, 'completed', JSON.stringify(legacyDurationWheel));
  assert.ok(legacyDurationWheel.target_duration_ms >= 400 && legacyDurationWheel.target_duration_ms <= 600,
    'historical duration_ms cannot bypass browser-owned timing');
  const timingSamples = [legacyDurationWheel.target_duration_ms];
  for (let sample = 0; sample < 11; sample += 1) {
    const receipt = await cmd('scroll', {
      mode: 'coordinates', x: 360, y: 90, delta_x: 0, delta_y: sample % 2 ? -1 : 1,
      duration_ms: sample, window_id: windowId,
    }, agent);
    assert.equal(receipt.dispatch_status, 'completed', JSON.stringify(receipt));
    assert.ok(receipt.duration_ms >= 380 && receipt.duration_ms < 850, JSON.stringify(receipt));
    timingSamples.push(receipt.target_duration_ms);
  }
  const timingMean = timingSamples.reduce((sum, value) => sum + value, 0) / timingSamples.length;
  assert.ok(timingSamples.every(value => value >= 400 && value <= 600), JSON.stringify(timingSamples));
  assert.ok(new Set(timingSamples).size > 4, 'gesture timings are independently randomized');
  assert.ok(timingMean >= 450 && timingMean <= 550, `gesture timing mean ${timingMean}`);

  await page.executeJavaScript('moveLog=[]');
  const nodeDrag = await cmd('drag', {
    path: [{ x: 120, y: 290 }, { x: 150, y: 310 }, { x: 190, y: 330 }],
    button: 'left', modifiers: [], window_id: windowId,
  }, agent);
  assert.equal(nodeDrag.dispatch_status, 'completed', JSON.stringify(nodeDrag));
  assert.equal(nodeDrag.released, true);
  assert.deepEqual(await page.executeJavaScript('({left:node.offsetLeft,top:node.offsetTop,ups:mouseUps})'), { left: 150, top: 300, ups: 1 });
  const nodeMoves = await page.executeJavaScript('moveLog.filter(event=>event.buttons===1)');
  assert.ok(nodeMoves.length >= 6, 'drag path is split into smooth held-button moves');
  assert.ok(nodeDrag.target_duration_ms >= 400 && nodeDrag.target_duration_ms <= 600, JSON.stringify(nodeDrag));
  assert.ok(nodeDrag.duration_ms >= 380 && nodeDrag.duration_ms < 850, JSON.stringify(nodeDrag));
  const dragDeltas = [
    Math.hypot(nodeMoves[0].x - 120, nodeMoves[0].y - 290),
    ...nodeMoves.slice(1).map((point,index)=>Math.hypot(point.x-nodeMoves[index].x,point.y-nodeMoves[index].y)),
    Math.hypot(190 - nodeMoves.at(-1).x, 330 - nodeMoves.at(-1).y),
  ];
  const dragPeak = Math.max(...dragDeltas);
  const edgeDelta = Math.max(dragDeltas[0], dragDeltas.at(-1));
  assert.ok(edgeDelta < dragPeak * .85,
    `drag easing starts and ends slower than its middle: ${JSON.stringify(dragDeltas)}`);

  const legacyDurationDrag = await cmd('drag', {
    path: [{ x: 400, y: 350 }, { x: 430, y: 365 }, { x: 470, y: 390 }],
    duration_ms: 120, button: 'left', modifiers: [], window_id: windowId,
  }, agent);
  assert.equal(legacyDurationDrag.dispatch_status, 'completed', JSON.stringify(legacyDurationDrag));
  assert.ok(legacyDurationDrag.target_duration_ms >= 400 && legacyDurationDrag.target_duration_ms <= 600,
    'historical drag duration_ms cannot bypass browser-owned timing');
  assert.equal(await page.executeJavaScript('pan.dataset.transform'), '70,40', 'React Flow-style background receives real pan drag events');

  const beforeReject = await page.executeJavaScript('mouseUps');
  const rejected = await cmd('drag', {
    path: [{ x: 1, y: 1 }, { x: 9000, y: 9000 }], button: 'left', window_id: windowId,
  }, agent);
  assert.equal(rejected.dispatch_status, 'not_dispatched', JSON.stringify(rejected));
  assert.equal(await page.executeJavaScript('mouseUps'), beforeReject, 'invalid paths are rejected before mouse down');
  const ignoredDuration = await cmd('drag', {
    path: [{ x: 10, y: 10 }, { x: 20, y: 20 }], duration_ms: 5001, window_id: windowId,
  }, agent);
  assert.equal(ignoredDuration.dispatch_status, 'completed', JSON.stringify(ignoredDuration));
  assert.ok(ignoredDuration.target_duration_ms >= 400 && ignoredDuration.target_duration_ms <= 600);

  await page.executeJavaScript('window.interruptDrag=true');
  const interrupted = await cmd('drag', {
    path: [{ x: 180, y: 330 }, { x: 200, y: 340 }, { x: 220, y: 350 }, { x: 240, y: 360 }],
    button: 'left', window_id: windowId,
  }, agent);
  assert.ok(['partial', 'unknown'].includes(interrupted.dispatch_status), JSON.stringify(interrupted));
  assert.equal(interrupted.released, true, 'interrupted drag makes a best-effort release');

  await cmd('navigate', { url: `${base}/fixture`, window_id: windowId });
  const reloaded = webContents.getAllWebContents().find(contents => contents.getURL() === `${base}/fixture`);
  const takeover = cmd('drag', {
    path: [{ x: 120, y: 290 }, { x: 180, y: 310 }, { x: 240, y: 330 }],
    duration_ms: 1000, button: 'left', window_id: windowId,
  }, agent);
  setTimeout(() => reloaded.sendInputEvent({ type: 'mouseMove', x: 260, y: 350 }), 350);
  const takenOver = await takeover;
  assert.equal(takenOver.dispatch_status, 'partial', JSON.stringify(takenOver));
  assert.equal(takenOver.released, true, 'physical/remote user input interrupts the agent drag and releases its button');

  await cmd('scroll', { direction: 'down', amount: 240, window_id: windowId }, agent);
  assert.equal(await reloaded.executeJavaScript('Math.round(scrollY)'), 240, 'legacy direction/amount scroll semantics remain unchanged');

  console.log('PASS coordinate wheel, drag, release, and legacy scroll');
  await cmd('group.destroy'); shell.destroy(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); app.exit(0);
}).catch(async error => {
  console.error(error);
  try { await cmd('group.destroy'); } catch (_error) {}
  try { if (shell && !shell.isDestroyed()) shell.destroy(); } catch (_error) {}
  try { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } } catch (_error) {}
  app.exit(1);
});
