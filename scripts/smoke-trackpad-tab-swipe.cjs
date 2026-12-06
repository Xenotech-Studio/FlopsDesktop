// Run with ./node_modules/.bin/electron and a fresh --user-data-dir.
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const webpack = require('webpack');
const { app, BrowserWindow, ipcMain } = require('electron');
const { registerNativeScroll } = require('../main/nativeScroll.js');

const profile = process.argv.find(arg => arg.startsWith('--user-data-dir='))?.slice(16);
if (!profile) throw new Error('An isolated --user-data-dir is required');
app.setPath('userData', profile);
const deadline = setTimeout(() => {
  console.error('Isolated Electron smoke test timed out');
  app.exit(1);
}, 30000);
deadline.unref();

async function bundleFixture() {
  const output = path.join(profile, 'fixture');
  await new Promise((resolve, reject) => webpack({
    context: path.resolve(__dirname, '..'),
    mode: 'production',
    optimization: { minimize: false },
    entry: './scripts/fixtures/trackpad-tab-swipe-renderer.js',
    output: { path: output, filename: 'renderer.js' },
    module: { rules: [{ test: /\.jsx$/, use: { loader: "babel-loader", options: { presets: ["@babel/preset-react"] } } }, { test: /\.css$/, use: ['style-loader', 'css-loader'] }] },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error || new Error(stats.toString('errors-only')));
    else resolve();
  }));
  return readFileSync(path.join(output, 'renderer.js'), 'utf8');
}

app.whenReady().then(async () => {
  const bundle = await bundleFixture();
  let win;
  const settings = {};
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = settings; });
  ipcMain.on('localSettings:set', (_event, patch) => Object.assign(settings, patch));
  ipcMain.on('browser:presentation-diagnostics-available', event => { event.returnValue = false; });
  const service = registerNativeScroll({ app, ipcMain, getMainWindow: () => win });
  assert.equal(service.available, true);
  win = new BrowserWindow({
    width: 640, height: 360,
    webPreferences: { preload: path.resolve(__dirname, '../bridge/preload.js'), contextIsolation: true },
  });
  service.attach(win);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`
    <style>
      body { margin: 0 }
      main.chat-panel-layer.is-active { display: flex; flex-direction: row; position: relative }
      main > section.chat-body-main, main > section.cowriter-doc-pane-shell {
        display: block; flex: 0 0 300px; width: 300px; min-width: 300px; height: 270px; overflow: visible;
      }
      aside { width: 100px; height: 80px; overflow: auto }
      p { width: 300px }
      .vertical-scroll { height: 56px; width: 100px; overflow-y: auto }
      .vertical-scroll > div { height: 180px }
      .cobrowser-viewport-wrap,.cm-editor { height: 28px }
      .conversation-tabs-wrap { width: 160px }
      .conversation-tab { flex: 0 0 120px }
    </style>
    <main class="chat-panel-layer is-active">
      <section class="chat-body-main">
        <div class="conversation-tabs-wrap"><div class="conversation-tabs">
          <button class="conversation-tab is-active" data-chat-tab="a">A</button>
          <button class="conversation-tab" data-chat-tab="b">B</button>
          ${"cdefgh".split("").map(key => `<button class="conversation-tab" data-chat-tab="${key}">${key.toUpperCase()}</button>`).join("")}
        </div></div>
        <aside><p>scrollable</p></aside>
        <div class="vertical-scroll"><div>Vertical</div></div>
      </section>
      <section class="cowriter-doc-pane-shell">
        <div id="mode-chrome"></div>
        <div class="cowriter-doc-tabs-scroll">
          <button class="cowriter-doc-tab-segment" data-cowriter-doc-tab="doc1">Doc 1</button>
          <button class="cowriter-doc-tab-segment" data-cowriter-doc-tab="doc2">Doc 2</button>
        </div>
        <div class="cm-editor">Editor</div>
        <div class="cobrowser-viewport-wrap">Browser</div>
        <aside class="workspace-overflow"><p>Wide document</p></aside>
      </section>
    </main>
    <div id="hooks"></div>
  `));
  const run = script => win.webContents.executeJavaScript(script);
  const bundleError = await run(`(() => {
    try { ${bundle}
 } catch (error) { return error.stack; }
    return null;
  })()`);
  assert.equal(bundleError, null);
  const wait = async (js, message) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (typeof js === 'function' ? js() : await run(js)) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const hit = await run(`[[150,120],[450,150],[30,50]].map(([x,y]) => document.elementFromPoint(x,y)?.outerHTML.slice(0,100))`);
    throw new Error(`${message} (fixture hits: ${JSON.stringify(hit)})`);
  };
  const wheel = (x, y, deltaX = -20) => win.webContents.sendInputEvent({
    type: 'mouseWheel', x, y, deltaX, deltaY: 0, hasPreciseScrollingDeltas: true,
  });
  const sample = (phase, deltaX, clientX, clientY, momentumPhase = 0) => {
    win.webContents.send('native-scroll:event', {
      kind: 'wheel', hasPrecise: true, phase, momentumPhase, deltaX, deltaY: 0, clientX, clientY,
    });
  };
  const swipe = (x, y, distance) => {
    sample(1, 0, x, y);
    sample(4, -distance, x, y);
  };

  swipe(150, 120, 90);
  wheel(150, 120);
  sample(8, 0, 150, 120);
  await wait('result.wheels.length === 1', 'Electron wheel did not reach renderer');
  assert.deepEqual(await run('result.wheels[0]'), [true, false]);
  assert.deepEqual(await run('result.commits'), []);
  assert.equal(settings['app.trackpadTabSwipeV1'], undefined);

  await run('setSwipeEnabled(true); true');
  swipe(150, 120, 195);
  await wait('document.querySelector("[data-chat-tab=c][data-trackpad-preview]") !== null', 'chat tab did not preview');
  assert.deepEqual(await run('result.commits'), []);
  await wait('swipeTrace.some(x => x.type === "frame" && x.target === "C")', 'missing chat preview frame');
  const chatFrame = await run('swipeTrace.find(x => x.type === "frame" && x.target === "C")');
  assert.equal(chatFrame.visible, true);
  assert.equal(chatFrame.outline, 'solid', 'global styles overrode the preview outline');
  assert.ok(chatFrame.scrollLeft > 0);
  sample(4, 70, 150, 120);
  await wait('swipeTrace.some(x => x.type === "frame" && x.target === "B")', 'direction reversal did not preview B');
  sample(0, -500, 150, 120, 4);
  assert.equal(await run('document.querySelector("[data-trackpad-preview]").textContent'), 'B');
  sample(4, -70, 150, 120);
  await wait('document.querySelector("[data-trackpad-preview]").textContent === "C"', 'forward again did not preview C');
  wheel(150, 120);
  await wait('result.wheels.length === 2', 'claimed wheel did not reach renderer');
  assert.deepEqual(await run('result.wheels[1]'), [true, true]);
  await wait('swipeTrace.filter(x => x.type === "frame" && x.target === "C").length >= 4', 'chat preview did not persist across frames');
  sample(8, 0, 150, 120);
  await wait('result.commits.length === 1', 'chat Ended did not commit');
  sample(0, -300, 150, 120, 4);

  const reverseStart = await run('swipeTrace.length');
  swipe(450, 150, 57);
  await wait(`swipeTrace.slice(${reverseStart}).some(x => x.type === "frame" && x.target === "B")`,
    'workspace area did not preview conversation B at lower threshold');
  sample(4, 10, 450, 150);
  assert.equal(await run('document.querySelector("[data-trackpad-preview]").textContent'), 'B');
  sample(4, 6, 450, 150);
  await wait(`swipeTrace.slice(${reverseStart}).some(x => x.type === "frame" && x.target === "A" &&
    x.outline === "solid" && x.visible)`, 'returning to current tab did not draw its preview');
  sample(8, 0, 450, 150);
  await wait('!document.querySelector("[data-trackpad-preview]")', 'return to current left preview visible');
  assert.deepEqual(await run('result.commits'), ['c']);

  swipe(450, 150, 80);
  await wait('!!document.querySelector("[data-chat-tab=b][data-trackpad-preview]")', 'workspace conversation preview missing');
  sample(16, 0, 450, 150);
  await wait('!document.querySelector("[data-trackpad-preview]")', 'cancel left preview visible');

  const workspaceStart = await run('swipeTrace.length');
  swipe(450, 150, 80);
  await wait(`swipeTrace.slice(${workspaceStart}).filter(x => x.type === "frame" && x.target === "B" &&
    x.visible && x.outline === "solid").length >= 3`, 'workspace conversation preview did not persist');
  assert.equal(await run('document.querySelector("[data-workspace-mode=cowriter]").getAttribute("aria-selected")'), 'true');
  sample(8, 0, 450, 150);
  await wait('result.commits.length === 2', 'workspace swipe did not commit conversation');
  assert.deepEqual(await run('result.commits'), ['c', 'b']);
  await wait(() => settings['app.trackpadTabSwipeV1'] === true, 'enabling V1 did not reach settings IPC');

  // The same browser event path must preserve the actual overflow scroll and embedded editor surfaces.
  swipe(30, 50, 90);
  wheel(30, 50);
  await wait('document.querySelector("aside").scrollLeft > 0', 'horizontal content lost its scroll');
  assert.deepEqual(await run('result.wheels[2]'), [true, false]);
  sample(8, 0, 30, 50);
  for (const selector of ['.cm-editor', '.cobrowser-viewport-wrap']) {
    const point = await run(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
    })()`);
    swipe(...point, 90);
    sample(8, 0, ...point);
  }

  swipe(450, 150, 80);
  await wait('!!document.querySelector("[data-trackpad-preview]")', 'second workspace preview missing');
  await run('setSwipeEnabled(false); true');
  await wait('!document.querySelector("[data-trackpad-preview]")', 'disabling left preview visible');
  sample(8, 0, 450, 150);
  wheel(450, 150);
  await wait('result.wheels.length === 4', 'wheel did not reach renderer after teardown');
  assert.deepEqual(await run('result.wheels[3]'), [true, false]);
  assert.deepEqual(await run('result.commits'), ['c', 'b']);
  await wait(() => settings['app.trackpadTabSwipeV1'] === false, 'disabling V1 did not reach settings IPC');
  await run('setSwipeEnabled(true); true');
  await wait(() => settings['app.trackpadTabSwipeV1'] === true, 'V1 did not re-enable');
  const verticalPoint = await run(`(() => {
    const rect = document.querySelector(".vertical-scroll").getBoundingClientRect();
    return [Math.round(rect.left + 20), Math.round(rect.top + 20)];
  })()`);
  sample(1, 0, ...verticalPoint);
  win.webContents.send('native-scroll:event', {
    kind: 'wheel', hasPrecise: true, phase: 4, momentumPhase: 0, deltaX: -3, deltaY: -24,
    clientX: verticalPoint[0], clientY: verticalPoint[1],
  });
  win.webContents.sendInputEvent({
    type: 'mouseWheel', x: verticalPoint[0], y: verticalPoint[1], deltaX: 0, deltaY: -20,
  });
  sample(8, 0, ...verticalPoint);
  await wait('document.querySelector(".vertical-scroll").scrollTop > 0', 'vertical scroll was intercepted');
  assert.deepEqual(await run('result.wheels.at(-1)'), [true, false]);

  await new Promise(resolve => setTimeout(resolve, 500));

  const workspaceScrollPoint = await run(`(() => {
    const rect = document.querySelector(".workspace-overflow").getBoundingClientRect();
    return [Math.round(rect.left + 20), Math.round(rect.top + 30)];
  })()`);
  swipe(...workspaceScrollPoint, 90);
  wheel(...workspaceScrollPoint);
  await wait('document.querySelector(".workspace-overflow").scrollLeft > 0', 'workspace content lost horizontal scrolling');
  assert.deepEqual(await run('result.wheels.at(-1)'), [true, false]);
  sample(8, 0, ...workspaceScrollPoint);

  const burstStart = await run('swipeTrace.length');
  swipe(150, 120, 480);
  sample(8, 0, 150, 120);
  await wait(`swipeTrace.slice(${burstStart}).some(x => x.type === "ipc" && x.phase === 8)`, 'burst Ended missing');
  assert.deepEqual(await run('result.commits'), ['c', 'b'], 'unshown chat candidate committed');
  const modeBurstStart = await run('swipeTrace.length');
  swipe(450, 150, 360);
  sample(8, 0, 450, 150);
  await wait(`swipeTrace.slice(${modeBurstStart}).some(x => x.type === "ipc" && x.phase === 8)`, 'workspace burst Ended missing');
  assert.deepEqual(await run('result.commits'), ['c', 'b'], 'unshown workspace candidate committed');
  const tracePath = path.join(profile, 'swipe-trace.json');
  writeFileSync(tracePath, JSON.stringify(await run('swipeTrace'), null, 2));
  console.log('Frame and event trace:', tracePath);
  console.log('PASS: visible conversation previews in both areas, no same-frame commits, trusted scrolling and switch teardown; phases injected');
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
