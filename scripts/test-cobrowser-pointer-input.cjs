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
      canvas.addEventListener('wheel',e=>{window.canvasWheel={x:e.deltaX,y:e.deltaY};e.preventDefault()},{passive:false});
      node.addEventListener('mousedown',e=>{drag={kind:'node',x:e.clientX,y:e.clientY,l:node.offsetLeft,t:node.offsetTop}});
      pan.addEventListener('mousedown',e=>{drag={kind:'pan',x:e.clientX,y:e.clientY,px:window.panX||0,py:window.panY||0}});
      addEventListener('mousemove',e=>{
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

  const nestedWheel = await cmd('scroll', {
    mode: 'coordinates', x: 120, y: 100, delta_x: 0, delta_y: 180,
    modifiers: [], window_id: windowId,
  }, agent);
  assert.equal(nestedWheel.dispatch_status, 'completed', JSON.stringify(nestedWheel));
  await wait(100);
  assert.ok(await page.executeJavaScript('nested.scrollTop > 0'), 'wheel scrolls the nested target under its coordinates');
  assert.equal(await page.executeJavaScript('scrollY'), 0, 'nested wheel does not fake a window.scrollTo');

  const canvasWheel = await cmd('scroll', {
    mode: 'coordinates', x: 360, y: 90, delta_x: 35, delta_y: -70,
    modifiers: ['Shift'], window_id: windowId,
  }, agent);
  assert.equal(canvasWheel.dispatch_status, 'completed', JSON.stringify(canvasWheel));
  assert.deepEqual(await page.executeJavaScript('canvasWheel'), { x: 35, y: -70 }, 'canvas receives a real two-axis wheel event');

  const nodeDrag = await cmd('drag', {
    path: [{ x: 120, y: 290 }, { x: 150, y: 310 }, { x: 190, y: 330 }],
    button: 'left', modifiers: [], window_id: windowId,
  }, agent);
  assert.equal(nodeDrag.dispatch_status, 'completed', JSON.stringify(nodeDrag));
  assert.equal(nodeDrag.released, true);
  assert.deepEqual(await page.executeJavaScript('({left:node.offsetLeft,top:node.offsetTop,ups:mouseUps})'), { left: 150, top: 300, ups: 1 });

  const panDrag = await cmd('drag', {
    path: [{ x: 400, y: 350 }, { x: 430, y: 365 }, { x: 470, y: 390 }],
    button: 'left', modifiers: [], window_id: windowId,
  }, agent);
  assert.equal(panDrag.dispatch_status, 'completed', JSON.stringify(panDrag));
  assert.equal(await page.executeJavaScript('pan.dataset.transform'), '70,40', 'React Flow-style background receives real pan drag events');

  const beforeReject = await page.executeJavaScript('mouseUps');
  const rejected = await cmd('drag', {
    path: [{ x: 1, y: 1 }, { x: 9000, y: 9000 }], button: 'left', window_id: windowId,
  }, agent);
  assert.equal(rejected.dispatch_status, 'not_dispatched', JSON.stringify(rejected));
  assert.equal(await page.executeJavaScript('mouseUps'), beforeReject, 'invalid paths are rejected before mouse down');

  await page.executeJavaScript('window.interruptDrag=true');
  const interrupted = await cmd('drag', {
    path: [{ x: 180, y: 330 }, { x: 200, y: 340 }, { x: 220, y: 350 }, { x: 240, y: 360 }],
    button: 'left', window_id: windowId,
  }, agent);
  assert.ok(['partial', 'unknown'].includes(interrupted.dispatch_status), JSON.stringify(interrupted));
  assert.equal(interrupted.released, true, 'interrupted drag makes a best-effort release');

  await cmd('navigate', { url: `${base}/fixture`, window_id: windowId });
  const reloaded = webContents.getAllWebContents().find(contents => contents.getURL() === `${base}/fixture`);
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
