'use strict';

// Real Electron integration test for macOS single-press Esc global sidebar +
// retained Command+Backquote / Command+Escape + conflict priorities across
// modals, inputs/editors, xterm, shortcut recording, and embedded WebContentsView.
//
// Usage:
//   node scripts/test-mac-esc-sidebar-electron.cjs
// (spawns ./node_modules/.bin/electron with an isolated --user-data-dir).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  if (process.platform !== 'darwin') {
    console.log('SKIP: macOS-only Electron Esc sidebar test');
    process.exit(0);
  }
  const electronBin = path.join(root, 'node_modules', '.bin', 'electron');
  const probeUserData = path.join(os.tmpdir(), `flops-probe-esc-${crypto.randomUUID()}`);
  try {
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron Esc sidebar test failed with status ${res.status}`);
  } finally {
    fs.rmSync(probeUserData, { recursive: true, force: true });
  }
  process.exit(0);
}

const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');
const { installPageNavigationRelay } = require('../main/pageNavigationRelay');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.dock?.hide();

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-esc-preload-'));
  let win = null;
  let webView = null;
  let exitCode = 1;
  try {
    const hostPreload = path.join(tmpDir, 'host-preload.cjs');
    fs.writeFileSync(hostPreload, `
      const { contextBridge, ipcRenderer } = require('electron');
      contextBridge.exposeInMainWorld('flopsCore', {
        platform: process.platform,
        browser: {
          onNavigationKey: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('browser:navigation-key', fn);
            return () => ipcRenderer.removeListener('browser:navigation-key', fn);
          },
        },
      });
    `);

    const shortcutsSource = fs.readFileSync(path.join(root, 'main/shortcuts.mjs'), 'utf8');
    const shortcutsDataUrl = `data:text/javascript;base64,${Buffer.from(shortcutsSource).toString('base64')}`;

    win = new BrowserWindow({
      width: 640,
      height: 420,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: {
        preload: hostPreload,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    await win.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <html>
      <body>
        <textarea id="composer"></textarea>
        <input id="editor-find" />
        <div class="xterm"><textarea id="xterm-ta"></textarea></div>
        <div id="sidebar-inner" tabindex="0"></div>
        <div id="modal-host"></div>
        <script type="module">
          import {
            actions,
            createDispatcher,
            defaultBindingFor,
            isCommandBackquotePress,
            isCommandBackquoteRelease,
            createSidebarShortcutController,
          } from ${JSON.stringify(shortcutsDataUrl)};

          // Mirror escClaimRegistry delayed macrotask release semantics
          const claims = new Set();
          let nextClaim = 1;
          const acquireClaim = () => {
            const id = nextClaim++;
            claims.add(id);
            return () => setTimeout(() => claims.delete(id), 0);
          };
          const isClaimActive = () => claims.size > 0;
          const hasVisibleAriaModal = () => {
            const els = document.querySelectorAll('[aria-modal="true"]:not([aria-hidden="true"])');
            for (const el of els) if (el.getClientRects().length) return true;
            return false;
          };

          const state = {
            sidebarOpen: false,
            clearWorkspaceCalls: 0,
            executorOpens: 0,
            projectsSelected: [],
            findClosed: 0,
            xtermEsc: 0,
            claimModalClosed: 0,
            ariaModalClosed: 0,
            sidebarHighlightCleared: 0,
            prevFocusId: '',
          };
          window.__state = state;

          let projectJumpConsumed = false;
          let prevFocusEl = null;
          let sidebarHighlight = false;
          window.__setSidebarHighlight = (v) => { sidebarHighlight = !!v; };

          const getBinding = (id) => defaultBindingFor(actions.find((a) => a.id === id) || {}, true);
          const dispatcher = createDispatcher({ getBinding, mac: true });
          dispatcher.pushScope('chat');
          dispatcher.register('settings.executor.open', () => { state.executorOpens++; });
          for (let i = 1; i <= 9; i++) {
            dispatcher.register('workspace.project.select.' + i, () => {
              projectJumpConsumed = true;
              state.projectsSelected.push(i);
            });
          }

          window.flopsCore.browser.onNavigationKey((data) => {
            window.dispatchEvent(new KeyboardEvent(data.type, { ...data, bubbles: true, cancelable: true }));
          });

          // index.js capture prefix listener + store.js dispatcher
          window.addEventListener('keydown', (e) => {
            if (!isClaimActive() && !hasVisibleAriaModal()) dispatcher.dispatch(e);
            if (isCommandBackquotePress(e, true)) {
              dispatcher.setCommandBackquoteHeld(true);
              projectJumpConsumed = false;
            }
          }, true);
          window.addEventListener('keyup', (e) => {
            if (isCommandBackquoteRelease(e, true)) dispatcher.setCommandBackquoteHeld(false);
          }, true);

          const controller = createSidebarShortcutController({
            mac: true,
            isOpen: () => state.sidebarOpen,
            isBlocked: () => isClaimActive() || hasVisibleAriaModal(),
            isProjectJumpConsumed: () => projectJumpConsumed,
            onArm: () => { prevFocusEl = document.activeElement; state.prevFocusId = prevFocusEl?.id || ''; },
            onOpen: () => { state.sidebarOpen = true; },
            onClose: () => {
              state.sidebarOpen = false;
              if (prevFocusEl && document.contains(prevFocusEl)) prevFocusEl.focus();
            },
            onDoubleEscClose: () => { state.clearWorkspaceCalls++; },
          });
          window.addEventListener('keydown', controller.onCaptureKeyDown, true);
          window.addEventListener('keyup', controller.onCaptureKeyUp, true);
          window.addEventListener('keydown', controller.onBubbleKeyDown, false);
          window.addEventListener('keyup', controller.onBubbleKeyUp, false);
          window.addEventListener('blur', controller.clear);

          // Local editor/find consumer
          document.getElementById('editor-find').addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
              state.findClosed++;
              e.preventDefault();
            }
          });
          // xterm capture consumer
          document.getElementById('xterm-ta').addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
              state.xtermEsc++;
              e.preventDefault();
              e.stopPropagation();
            }
          }, true);
          // sidebar list highlight consumer
          document.getElementById('sidebar-inner').addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && sidebarHighlight) {
              sidebarHighlight = false;
              state.sidebarHighlightCleared++;
              e.preventDefault();
            }
          });

          // Helpers to mount modals on demand
          window.__openClaimModal = () => {
            const release = acquireClaim();
            const onKey = (e) => {
              if (e.key === 'Escape') {
                state.claimModalClosed++;
                document.removeEventListener('keydown', onKey);
                release();
              }
            };
            document.addEventListener('keydown', onKey);
          };
          window.__openAriaModal = () => {
            const host = document.getElementById('modal-host');
            const dialog = document.createElement('div');
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            dialog.style.width = '100px';
            dialog.style.height = '40px';
            const btn = document.createElement('button');
            btn.id = 'aria-modal-btn';
            btn.textContent = 'Close';
            dialog.appendChild(btn);
            host.appendChild(dialog);
            dialog.addEventListener('keydown', (e) => {
              if (e.key === 'Escape') {
                state.ariaModalClosed++;
                dialog.remove(); // synchronous removal without preventDefault or useEscClaim
              }
            });
            btn.focus();
          };
        </script>
      </body>
      </html>`));

    const sendKey = async (wc, keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      await wait(15);
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await wait(40);
    };
    const getState = () => win.webContents.executeJavaScript('window.__state');

    // 1. Plain Esc from idle composer opens sidebar and restores focus on close.
    win.webContents.focus();
    await win.webContents.executeJavaScript('document.getElementById("composer").focus()');
    await sendKey(win.webContents, 'Escape');
    let st = await getState();
    assert.equal(st.sidebarOpen, true, 'plain Esc must open sidebar in Electron on macOS');
    assert.equal(st.prevFocusId, 'composer');

    // Open sidebar with keyboard highlight: 1st Esc clears highlight, 2nd Esc closes sidebar.
    await win.webContents.executeJavaScript('window.__setSidebarHighlight(true); document.getElementById("sidebar-inner").focus()');
    await wait(520); // past 500ms double-Esc window
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarHighlightCleared, 1);
    assert.equal(st.sidebarOpen, true, 'first Esc must exit list highlight without closing sidebar');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, false, 'second Esc must close sidebar');
    assert.equal(st.clearWorkspaceCalls, 0);
    const activeAfterClose = await win.webContents.executeJavaScript('document.activeElement?.id');
    assert.equal(activeAfterClose, 'composer', 'closing sidebar via Esc must restore previous focus');

    // 2. Double-tap Esc within 500ms clears workspace.
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, true);
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, false);
    assert.equal(st.clearWorkspaceCalls, 1, 'double-tap Esc within 500ms must clear workspace');

    // 3. Modal with delayed useEscClaim closes cleanly without opening sidebar.
    await win.webContents.executeJavaScript('window.__openClaimModal()');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.claimModalClosed, 1);
    assert.equal(st.sidebarOpen, false, 'useEscClaim modal must block sidebar open');

    // 4. Synchronously unmounted aria-modal without useEscClaim or preventDefault.
    await win.webContents.executeJavaScript('window.__openAriaModal()');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.ariaModalClosed, 1);
    assert.equal(st.sidebarOpen, false, 'aria-modal dialog must block sidebar open');

    // 5. Editor Find input calling preventDefault blocks sidebar open.
    await win.webContents.executeJavaScript('document.getElementById("editor-find").focus()');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.findClosed, 1);
    assert.equal(st.sidebarOpen, false, 'editor Find input Esc must not open sidebar');

    // 6. xterm capture consumer keeps Esc for PTY, while Command+Backquote still toggles sidebar.
    await win.webContents.executeJavaScript('document.getElementById("xterm-ta").focus()');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.xtermEsc, 1);
    assert.equal(st.sidebarOpen, false, 'xterm Esc must not open sidebar');
    await sendKey(win.webContents, '`', ['meta']);
    st = await getState();
    assert.equal(st.sidebarOpen, true, 'Command+Backquote must still open sidebar from xterm');
    await sendKey(win.webContents, '`', ['meta']);
    st = await getState();
    assert.equal(st.sidebarOpen, false, 'Command+Backquote must still close sidebar');

    // 7. Command+Escape opens Executor without touching sidebar.
    await win.webContents.executeJavaScript('document.getElementById("composer").focus()');
    await sendKey(win.webContents, 'Escape', ['meta']);
    st = await getState();
    assert.equal(st.executorOpens, 1, 'Command+Escape must still open Executor');
    assert.equal(st.sidebarOpen, false, 'Command+Escape must not open sidebar');

    // 8. Command+Backquote hold + digit 1 jumps project without toggling sidebar,
    //    and a following plain Esc STILL opens sidebar.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '`', modifiers: ['meta'] });
    await wait(20);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '1', modifiers: ['meta'] });
    await wait(15);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '1', modifiers: ['meta'] });
    await wait(15);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '`', modifiers: ['meta'] });
    await wait(50);
    st = await getState();
    assert.deepEqual(st.projectsSelected, [1], 'Command+Backquote+1 must jump project');
    assert.equal(st.sidebarOpen, false, 'Command+Backquote+1 must not open sidebar');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, true, 'plain Esc after Command+Backquote+1 must still open sidebar');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, false);

    // 9. Embedded WebContentsView (CoBrowser page): plain Esc stays in webpage,
    //    while Command+Backquote relays to host and toggles sidebar.
    ipcMain.on('browser:popupScripts', (event) => { event.returnValue = null; });
    webView = new WebContentsView({
      webPreferences: {
        preload: path.join(root, 'bridge/cobrowserWebApiPreload.js'),
        additionalArguments: ['--flops-cobrowser'],
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.contentView.addChildView(webView);
    webView.setBounds({ x: 0, y: 0, width: 300, height: 200 });
    installPageNavigationRelay(webView.webContents, () => win?.webContents);
    await webView.webContents.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <button id="page-btn">Page Dialog</button>
      <script>
        window.__pageEsc = 0;
        window.__consumeEsc = true;
        window.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && !e.metaKey) {
            window.__pageEsc++;
            if (window.__consumeEsc) e.preventDefault();
          }
        });
        document.getElementById('page-btn').focus();
      </script>`));
    webView.webContents.focus();
    await wait(40);
    await sendKey(webView.webContents, 'Escape');
    const pageEsc = await webView.webContents.executeJavaScript('window.__pageEsc');
    st = await getState();
    assert.equal(pageEsc, 1, 'embedded webpage must receive plain Esc');
    assert.equal(st.sidebarOpen, false, 'consumed plain Esc inside embedded webpage must NOT open host sidebar');

    // Unhandled plain Esc inside embedded webpage relays to host and opens sidebar
    await webView.webContents.executeJavaScript('window.__consumeEsc = false');
    await sendKey(webView.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, true, 'unhandled plain Esc inside embedded webpage must open host sidebar');
    await sendKey(win.webContents, 'Escape');
    st = await getState();
    assert.equal(st.sidebarOpen, false);

    webView.webContents.focus();
    await wait(20);
    await sendKey(webView.webContents, '`', ['meta']);
    st = await getState();
    assert.equal(st.sidebarOpen, true, 'Command+Backquote inside embedded webpage must still open host sidebar');

    console.log('PASS test-mac-esc-sidebar-electron: all 9 macOS Electron Esc + Command+Backquote scenarios verified');
    exitCode = 0;
  } catch (err) {
    console.error(err?.stack || err);
    exitCode = 1;
  } finally {
    if (webView && !webView.webContents.isDestroyed()) webView.webContents.close();
    if (win && !win.isDestroyed()) win.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
