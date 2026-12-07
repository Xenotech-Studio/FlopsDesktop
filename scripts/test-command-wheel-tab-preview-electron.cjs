'use strict';

// Real macOS Electron integration test for Command + mouse wheel / trackpad
// scroll continuous conversation tab preview, active-tab return highlight,
// Command-release confirmation, blur/chord cancellation, Ctrl+wheel non-interference,
// and webpage/PDF/canvas Command+wheel zoom preservation.
//
// Usage:
//   node scripts/test-command-wheel-tab-preview-electron.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  if (process.platform !== 'darwin') {
    console.log('SKIP: macOS-only Electron Command+wheel tab preview test');
    process.exit(0);
  }
  const electronBin = path.join(root, 'node_modules', '.bin', 'electron');
  const probeUserData = path.join(os.tmpdir(), `flops-probe-cmdwheel-${crypto.randomUUID()}`);
  try {
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron Command+wheel test failed with status ${res.status}`);
  } finally {
    fs.rmSync(probeUserData, { recursive: true, force: true });
  }
  process.exit(0);
}

const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.dock?.hide();

app.whenReady().then(async () => {
  let win = null;
  let webView = null;
  let exitCode = 1;
  try {
    // Inline navModifiers helper so the ES module data URL resolves standalone inside Electron.
    const navModSource = fs.readFileSync(path.join(root, 'src/utils/navModifiers.js'), 'utf8')
      .replace(/^import .*?;\r?\n/, 'const isMacWorkspaceFoldChord = () => false;\n');
    const navDataUrl = `data:text/javascript;base64,${Buffer.from(navModSource).toString('base64')}`;
    const modSource = fs.readFileSync(path.join(root, 'src/lib/commandWheelTabPreview.mjs'), 'utf8')
      .replace('../utils/navModifiers.js', navDataUrl);
    const cssSource = fs.readFileSync(path.join(root, 'src/components/trackpad-tab-swipe.css'), 'utf8');
    const modDataUrl = `data:text/javascript;base64,${Buffer.from(modSource).toString('base64')}`;

    win = new BrowserWindow({
      width: 720,
      height: 480,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    await win.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <html>
      <head>
        <style>
          body { margin: 0; font-family: sans-serif; }
          .conversation-tabs { display: flex; gap: 4px; padding: 6px; height: 32px; width: 220px; overflow-x: auto; }
          .conversation-tab { flex: 0 0 100px; padding: 4px 12px; border: 0; background: #eee; }
          .conversation-tab.is-active { background: #ddd; font-weight: bold; }
          .chat-body-main { width: 320px; height: 220px; overflow: auto; background: #fafafa; }
          .chat-body-tall { height: 1200px; }
          .paper-pdfjs-scroll { width: 160px; height: 100px; background: #f3f3f3; }
          .cobrowser-viewport-wrap { width: 160px; height: 100px; background: #eef; }
          ${cssSource}
        </style>
      </head>
      <body>
        <div id="root" class="chat-tab-layout">
          <div id="tabs-wrap" class="conversation-tabs">
            <button class="conversation-tab is-active" data-tab-id="A">Conv A</button>
            <button class="conversation-tab" data-tab-id="B">Conv B</button>
            <button class="conversation-tab" data-tab-id="C">Conv C</button>
          </div>
          <div id="chat-body" class="chat-body-main"><div class="chat-body-tall">Messages</div></div>
          <div id="pdf-zone" class="paper-pdfjs-scroll">PDF</div>
          <div id="remote-zone" class="cobrowser-viewport-wrap">Remote</div>
        </div>
        <script type="module">
          import { attachCommandWheelTabPreview } from ${JSON.stringify(modDataUrl)};

          const state = {
            activeKey: 'A',
            previews: [],
            commits: [],
            pdfZooms: 0,
            remoteZooms: 0,
            ctrlWheelPassed: 0,
          };
          window.__state = state;

          const items = [{ key: 'A' }, { key: 'B' }, { key: 'C' }];
          const root = document.getElementById('root');
          let highlighted = null;

          const applyActive = (key) => {
            state.activeKey = key;
            document.querySelectorAll('.conversation-tab').forEach((el) => {
              el.classList.toggle('is-active', el.getAttribute('data-tab-id') === key);
            });
          };

          // Mirror ChatTab.jsx overflowing tab bar wheel handler (skips ctrlKey and mac metaKey)
          const tabsWrap = document.getElementById('tabs-wrap');
          tabsWrap.addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) return;
            if (tabsWrap.scrollWidth <= tabsWrap.clientWidth + 1) return;
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
            tabsWrap.scrollLeft += e.deltaY;
            e.preventDefault();
          }, { passive: false });

          document.getElementById('pdf-zone').addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) { state.pdfZooms++; e.preventDefault(); }
          }, { passive: false });
          document.getElementById('remote-zone').addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) { state.remoteZooms++; e.preventDefault(); }
          }, { passive: false });
          window.addEventListener('wheel', (e) => {
            if (e.ctrlKey && !e.metaKey && !e.defaultPrevented) state.ctrlWheelPassed++;
          }, { passive: true });

          attachCommandWheelTabPreview({
            view: window,
            mac: true,
            read: () => ({ activeKey: state.activeKey, items, root }),
            preview: (item) => {
              state.previews.push(item?.key ?? null);
              highlighted?.removeAttribute('data-trackpad-preview');
              highlighted = item
                ? document.querySelector('.conversation-tabs [data-tab-id="' + item.key + '"]')
                : null;
              if (highlighted) {
                highlighted.setAttribute('data-trackpad-preview', '');
                highlighted.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
              }
            },
            commit: (item) => {
              state.commits.push(item.key);
              applyActive(item.key);
            },
          });

          window.__inspectHighlight = () => {
            const el = document.querySelector('[data-trackpad-preview]');
            if (!el) return null;
            const cs = getComputedStyle(el);
            return {
              id: el.getAttribute('data-tab-id'),
              isActive: el.classList.contains('is-active'),
              outlineStyle: cs.outlineStyle,
              outlineColor: cs.outlineColor,
              backgroundColor: cs.backgroundColor,
            };
          };
        </script>
      </body>
      </html>`));

    win.webContents.focus();
    const getState = () => win.webContents.executeJavaScript('window.__state');
    const getHighlight = () => win.webContents.executeJavaScript('window.__inspectHighlight()');
    const centerOf = (id) => win.webContents.executeJavaScript(`(() => {
      const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    const tabsCenter = await centerOf('tabs-wrap');
    const chatCenter = await centerOf('chat-body');
    const pdfCenter = await centerOf('pdf-zone');
    const remoteCenter = await centerOf('remote-zone');

    // 1. Hold Command + continuous small scroll (14px -> B, 3x vs 40px) + discrete 120px notch (strictly 1 step -> C),
    //    scroll back twice (C -> B -> A with white highlight!), release Command (no commit).
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -7, modifiers: ['meta'] });
    await wait(20);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -7, modifiers: ['meta'] });
    await wait(35);
    let hl = await getHighlight();
    assert.equal(hl?.id, 'B', '14px continuous Command+wheel scroll must highlight B at 13.3px threshold');
    assert.equal(hl?.outlineStyle, 'solid', 'preview tab must show solid outline');
    assert.equal(hl?.outlineColor, 'rgba(255, 255, 255, 0.78)', 'light theme inactive preview outline must be softened neutral white');
    assert.equal(hl?.backgroundColor, 'rgb(248, 248, 248)', 'light theme inactive preview fill must be softened neutral white');

    // Verify dark theme softened white highlight on both inactive and active tabs
    await win.webContents.executeJavaScript('document.documentElement.setAttribute("data-theme", "dark")');
    await wait(20);
    hl = await getHighlight();
    assert.equal(hl?.outlineStyle, 'solid', 'dark theme inactive preview must keep solid outline');
    assert.equal(hl?.outlineColor, 'rgba(255, 255, 255, 0.72)', 'dark theme inactive preview outline must be softened neutral white');

    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['meta'] });
    await wait(35);
    hl = await getHighlight();
    assert.equal(hl?.id, 'C', 'second 120px Command+wheel notch must advance strictly one tab to C');

    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['meta'] });
    await wait(35);
    assert.equal((await getHighlight())?.id, 'B');

    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['meta'] });
    await wait(35);
    hl = await getHighlight();
    assert.equal(hl?.id, 'A', 'scrolling back to active tab A must ALSO highlight A');
    assert.equal(hl?.isActive, true);
    assert.equal(hl?.outlineStyle, 'solid', 'active tab return highlight must render solid outline');
    assert.equal(hl?.outlineColor, 'rgba(255, 255, 255, 0.48)', 'dark theme active tab return outline must be slightly dimmer neutral white than other tabs');
    await win.webContents.executeJavaScript('document.documentElement.removeAttribute("data-theme")');
    await wait(20);
    hl = await getHighlight();
    assert.equal(hl?.outlineColor, 'rgba(255, 255, 255, 0.56)', 'light theme active tab return outline must be slightly dimmer neutral white than other tabs');

    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Meta' });
    await wait(40);
    assert.equal(await getHighlight(), null, 'releasing Command must clear highlight');
    let st = await getState();
    assert.deepEqual(st.commits, [], 'releasing Command on active tab must not commit');

    // 2. Continuous preview over overflowing top tab bar + chat area and release Command commits C; chat does not scroll.
    const scrollBefore = await win.webContents.executeJavaScript('document.getElementById("chat-body").scrollTop');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: tabsCenter.x, y: tabsCenter.y, deltaY: -120, modifiers: ['meta'] });
    await wait(30);
    assert.equal((await getHighlight())?.id, 'B', 'Command+wheel over overflowing tab bar must preview B');
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['meta'] });
    await wait(30);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Meta' });
    await wait(40);
    st = await getState();
    assert.deepEqual(st.commits, ['C'], 'releasing Command on C must commit C');
    assert.equal(st.activeKey, 'C');
    const scrollAfter = await win.webContents.executeJavaScript('document.getElementById("chat-body").scrollTop');
    assert.equal(scrollAfter, scrollBefore, 'Command+wheel tab preview must not scroll chat body');

    // 3. Blur cancels preview without committing.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['meta'] });
    await wait(35);
    assert.equal((await getHighlight())?.id, 'B');
    await win.webContents.executeJavaScript('window.dispatchEvent(new Event("blur"))');
    await wait(25);
    assert.equal(await getHighlight(), null, 'blur must clear preview highlight');
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Meta' });
    await wait(40);
    st = await getState();
    assert.deepEqual(st.commits, ['C'], 'blur cancel must prevent commit on Command release');

    // 4. Ctrl+wheel (both physical Ctrl and pinch-to-zoom) must NEVER trigger preview or switch conversations.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(20);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['control'] });
    await wait(35);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(35);
    assert.equal(await getHighlight(), null, 'Ctrl+wheel must not trigger preview');
    st = await getState();
    assert.equal(st.ctrlWheelPassed >= 1, true, 'Ctrl+wheel must pass through unprevented');
    assert.deepEqual(st.commits, ['C'], 'Ctrl+wheel must not switch conversation');

    // 5. PDF viewer & remote CoBrowser canvas keep Command+wheel zoom.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: pdfCenter.x, y: pdfCenter.y, deltaY: -120, modifiers: ['meta'] });
    await wait(35);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: remoteCenter.x, y: remoteCenter.y, deltaY: -120, modifiers: ['meta'] });
    await wait(35);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Meta' });
    await wait(40);
    st = await getState();
    assert.equal(st.pdfZooms, 1, 'PDF viewer must keep Command+wheel zoom');
    assert.equal(st.remoteZooms, 1, 'remote CoBrowser canvas must keep Command+wheel zoom');
    assert.deepEqual(st.commits, ['C']);

    // 6. Embedded WebContentsView (CoBrowser page with cobrowserWebApiPreload):
    //    Command+wheel zooms the webpage (browser:zoom-shortcut) and never triggers host tab preview.
    ipcMain.on('browser:popupScripts', (event) => { event.returnValue = null; });
    const zoomDirections = [];
    ipcMain.on('browser:zoom-shortcut', (_event, dir) => { zoomDirections.push(dir); });
    webView = new WebContentsView({
      webPreferences: {
        preload: path.join(root, 'bridge/cobrowserWebApiPreload.js'),
        additionalArguments: ['--flops-cobrowser'],
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.contentView.addChildView(webView);
    webView.setBounds({ x: 360, y: 40, width: 320, height: 320 });
    await webView.webContents.loadURL('data:text/html,' + encodeURIComponent('<!doctype html><div style="width:100%;height:100vh;">Web Page</div>'));
    webView.webContents.focus();
    await wait(40);
    webView.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] });
    await wait(20);
    webView.webContents.sendInputEvent({ type: 'mouseWheel', x: 100, y: 100, deltaY: 120, modifiers: ['meta'] });
    await wait(35);
    webView.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Meta' });
    await wait(40);
    assert.deepEqual(zoomDirections, ['in'], 'embedded CoBrowser webpage must keep Command+wheel zoom');
    assert.equal(await getHighlight(), null, 'embedded webpage Command+wheel must not trigger host tab preview');
    st = await getState();
    assert.deepEqual(st.commits, ['C']);

    console.log('PASS test-command-wheel-tab-preview-electron: all 6 macOS Electron Command+wheel scenarios verified');
    exitCode = 0;
  } catch (err) {
    console.error(err?.stack || err);
    exitCode = 1;
  } finally {
    if (webView && !webView.webContents.isDestroyed()) webView.webContents.close();
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(exitCode);
  }
});
