'use strict';

// Real Electron integration test for Ctrl + mouse wheel / trackpad scroll
// continuous conversation tab preview, active-tab return highlight, Ctrl-release
// confirmation, blur/Escape cancellation, pinch-to-zoom non-interference, and
// webpage/PDF/canvas zoom conflict protection.
//
// Usage:
//   node scripts/test-ctrl-wheel-tab-preview-electron.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const electronBin = path.join(root, 'node_modules', '.bin', 'electron');
  const probeUserData = path.join(os.tmpdir(), `flops-probe-ctrlwheel-${crypto.randomUUID()}`);
  try {
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron Ctrl+wheel test failed with status ${res.status}`);
  } finally {
    fs.rmSync(probeUserData, { recursive: true, force: true });
  }
  process.exit(0);
}

const { app, BrowserWindow, WebContentsView } = require('electron');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.dock?.hide();

app.whenReady().then(async () => {
  let win = null;
  let webView = null;
  try {
    const modSource = fs.readFileSync(path.join(root, 'src/lib/ctrlWheelTabPreview.mjs'), 'utf8');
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
          .conversation-tabs { display: flex; gap: 4px; padding: 6px; height: 32px; }
          .conversation-tab { padding: 4px 12px; border: 0; background: #eee; }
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
          <div class="conversation-tabs">
            <button class="conversation-tab is-active" data-tab-id="A">Conv A</button>
            <button class="conversation-tab" data-tab-id="B">Conv B</button>
            <button class="conversation-tab" data-tab-id="C">Conv C</button>
          </div>
          <div id="chat-body" class="chat-body-main"><div class="chat-body-tall">Messages</div></div>
          <div id="pdf-zone" class="paper-pdfjs-scroll">PDF</div>
          <div id="remote-zone" class="cobrowser-viewport-wrap">Remote</div>
        </div>
        <script type="module">
          import { attachCtrlWheelTabPreview } from ${JSON.stringify(modDataUrl)};

          const state = {
            activeKey: 'A',
            previews: [],
            commits: [],
            pdfZooms: 0,
            remoteZooms: 0,
            pinchEvents: 0,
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

          document.getElementById('pdf-zone').addEventListener('wheel', (e) => {
            if (e.ctrlKey) { state.pdfZooms++; e.preventDefault(); }
          }, { passive: false });
          document.getElementById('remote-zone').addEventListener('wheel', (e) => {
            if (e.ctrlKey) { state.remoteZooms++; e.preventDefault(); }
          }, { passive: false });
          window.addEventListener('wheel', (e) => {
            if (e.ctrlKey && !e.defaultPrevented) state.pinchEvents++;
          }, { passive: true });

          attachCtrlWheelTabPreview({
            view: window,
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
            return {
              id: el.getAttribute('data-tab-id'),
              isActive: el.classList.contains('is-active'),
              outlineStyle: getComputedStyle(el).outlineStyle,
            };
          };
        </script>
      </body>
      </html>`));

    win.webContents.focus();
    const getState = () => win.webContents.executeJavaScript('window.__state');
    const getHighlight = () => win.webContents.executeJavaScript('window.__inspectHighlight()');
    const chatCenter = await win.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('chat-body').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    const pdfCenter = await win.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('pdf-zone').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    const remoteCenter = await win.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('remote-zone').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);

    // 1. Hold Ctrl + scroll down twice (A -> B -> C), scroll back twice (C -> B -> A with highlight!), release Ctrl (no commit).
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(35);
    let hl = await getHighlight();
    assert.equal(hl?.id, 'B', 'first Ctrl+wheel notch must highlight B');
    assert.equal(hl?.outlineStyle, 'solid', 'preview tab must show solid outline');

    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(35);
    hl = await getHighlight();
    assert.equal(hl?.id, 'C', 'second Ctrl+wheel notch must highlight C');

    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['control'] });
    await wait(35);
    hl = await getHighlight();
    assert.equal(hl?.id, 'B', 'scrolling back must highlight B');

    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['control'] });
    await wait(35);
    hl = await getHighlight();
    assert.equal(hl?.id, 'A', 'scrolling back to active tab A must ALSO highlight A');
    assert.equal(hl?.isActive, true);
    assert.equal(hl?.outlineStyle, 'solid', 'active tab return highlight must render solid outline');

    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(40);
    assert.equal(await getHighlight(), null, 'releasing Ctrl must clear highlight');
    let st = await getState();
    assert.deepEqual(st.commits, [], 'releasing Ctrl on active tab must not commit');

    // 2. Continuous preview A -> B -> C and release Ctrl commits C; chat list must not scroll.
    const scrollBefore = await win.webContents.executeJavaScript('document.getElementById("chat-body").scrollTop');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(30);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(30);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(40);
    st = await getState();
    assert.deepEqual(st.commits, ['C'], 'releasing Ctrl on C must commit C');
    assert.equal(st.activeKey, 'C');
    const scrollAfter = await win.webContents.executeJavaScript('document.getElementById("chat-body").scrollTop');
    assert.equal(scrollAfter, scrollBefore, 'Ctrl+wheel tab preview must not scroll chat body');

    // 3. Blur cancels preview without committing.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['control'] });
    await wait(35);
    assert.equal((await getHighlight())?.id, 'B');
    await win.webContents.executeJavaScript('window.dispatchEvent(new Event("blur"))');
    await wait(25);
    assert.equal(await getHighlight(), null, 'blur must clear preview highlight');
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(40);
    st = await getState();
    assert.deepEqual(st.commits, ['C'], 'blur cancel must prevent commit on Ctrl release');

    // 4. Trackpad pinch-to-zoom (synthetic ctrlKey wheel without Control keyDown) is NOT hijacked.
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(40);
    assert.equal(await getHighlight(), null, 'pinch-to-zoom without physical Ctrl must not trigger preview');
    st = await getState();
    assert.equal(st.pinchEvents >= 1, true, 'pinch-to-zoom wheel event must pass through unprevented');

    // 5. PDF viewer & remote CoBrowser canvas keep Ctrl+wheel zoom.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(25);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: pdfCenter.x, y: pdfCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(35);
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: remoteCenter.x, y: remoteCenter.y, deltaY: -120, modifiers: ['control'] });
    await wait(35);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(40);
    st = await getState();
    assert.equal(st.pdfZooms, 1, 'PDF viewer must keep Ctrl+wheel zoom');
    assert.equal(st.remoteZooms, 1, 'remote CoBrowser canvas must keep Ctrl+wheel zoom');
    assert.deepEqual(st.commits, ['C']);

    // 6. Embedded WebContentsView (native CoBrowser webpage): Ctrl+wheel stays on webpage, never triggers host preview.
    webView = new WebContentsView({
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    win.contentView.addChildView(webView);
    webView.setBounds({ x: 360, y: 40, width: 320, height: 320 });
    await webView.webContents.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <div id="page" style="width:100%;height:100vh;">Web Page</div>
      <script>
        window.__pageCtrlWheel = 0;
        window.addEventListener('wheel', (e) => { if (e.ctrlKey) window.__pageCtrlWheel++; }, { passive: true });
      </script>`));
    webView.webContents.focus();
    await wait(40);
    webView.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(20);
    webView.webContents.sendInputEvent({ type: 'mouseWheel', x: 100, y: 100, deltaY: -120, modifiers: ['control'] });
    await wait(35);
    webView.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(40);
    const pageCtrlWheel = await webView.webContents.executeJavaScript('window.__pageCtrlWheel');
    assert.equal(pageCtrlWheel >= 1, true, 'embedded webpage must still receive Ctrl+wheel');
    assert.equal(await getHighlight(), null, 'embedded webpage Ctrl+wheel must not trigger host tab preview');
    st = await getState();
    assert.deepEqual(st.commits, ['C']);

    console.log('PASS test-ctrl-wheel-tab-preview-electron: all 6 Electron Ctrl+wheel scenarios verified');
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    app.quit();
  }
}).catch((err) => {
  console.error(err?.stack || err);
  app.exit(1);
});
