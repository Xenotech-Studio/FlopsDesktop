'use strict';

// Real macOS Electron end-to-end test for:
// 1. CoBrowser WebContentsView native focus handoff on Esc / Command+Backquote
//    opening the global sidebar (search input receives real typed input, NOT webpage)
//    and restoring native focus back to CoBrowser WebContentsView on Esc / Command+Backquote close.
// 2. Preserving webpage-consumed Esc (window bubble preventDefault, <dialog open>,
//    aria-modal="true", editable <input>).
// 3. Sidebar search first-item auto-selection, direct Enter jump, ArrowDown/ArrowUp
//    from item 0, empty results, async search updates, and IME composition guard.
//
// Usage:
//   node scripts/test-cobrowser-esc-focus-and-search-electron.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  if (process.platform !== 'darwin') {
    console.log('SKIP: macOS-only Electron CoBrowser Esc focus & search test');
    process.exit(0);
  }
  const electronBin = path.join(root, 'node_modules', '.bin', 'electron');
  const probeUserData = path.join(os.tmpdir(), `flops-probe-cb-esc-${crypto.randomUUID()}`);
  try {
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron CoBrowser Esc focus test failed with status ${res.status}`);
  } finally {
    fs.rmSync(probeUserData, { recursive: true, force: true });
  }
  process.exit(0);
}

const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');
const { installComposerFocus, installPageNavigationRelay } = require('../main/pageNavigationRelay');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.dock?.hide();

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-cb-esc-'));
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
          focusChatComposer: () => ipcRenderer.send('browser:focus-chat-composer'),
          claimSidebarFocus: () => ipcRenderer.invoke('browser:sidebar-focus', 'claim'),
          restoreSidebarFocus: () => ipcRenderer.invoke('browser:sidebar-focus', 'restore'),
          clearSidebarFocus: () => ipcRenderer.invoke('browser:sidebar-focus', 'clear'),
          onNavigationKey: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('browser:navigation-key', fn);
            return () => ipcRenderer.removeListener('browser:navigation-key', fn);
          },
        },
      });
    `);

    const shortcutsSource = fs.readFileSync(path.join(root, 'main/shortcuts.mjs'), 'utf8');
    const searchNavSource = fs.readFileSync(path.join(root, 'src/lib/sidebarSearchNav.mjs'), 'utf8');
    const shortcutsUrl = `data:text/javascript;base64,${Buffer.from(shortcutsSource).toString('base64')}`;
    const searchNavUrl = `data:text/javascript;base64,${Buffer.from(searchNavSource).toString('base64')}`;

    win = new BrowserWindow({
      width: 720,
      height: 460,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: {
        preload: hostPreload,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    installComposerFocus(() => win?.webContents);

    await win.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <html>
      <body>
        <textarea id="composer"></textarea>
        <aside id="sidebar" aria-hidden="true" inert>
          <div id="sidebar-inner">
            <input id="sidebar-search" type="search" />
            <ul id="sidebar-results"></ul>
          </div>
        </aside>
        <script type="module">
          import { createSidebarShortcutController } from ${JSON.stringify(shortcutsUrl)};
          import {
            isImeKeyEvent,
            resolveSidebarHighlightIndex,
            stepSidebarHighlightIndex,
          } from ${JSON.stringify(searchNavUrl)};

          const state = {
            open: false,
            query: '',
            highlightIndex: -1,
            activated: [],
            history: [
              { id: 'c1', title: 'Alpha Chat' },
              { id: 'c2', title: 'Beta Primary' },
              { id: 'c3', title: 'Beta Secondary' },
            ],
            reclaimedFromWebView: null,
          };
          window.__state = state;

          const sidebarEl = document.getElementById('sidebar');
          const innerEl = document.getElementById('sidebar-inner');
          const searchEl = document.getElementById('sidebar-search');
          const listEl = document.getElementById('sidebar-results');

          let restorePending = false;
          let prevFocusEl = null;
          let prevQuery = '';
          let highlightedKey = null;
          let composing = false;
          let compositionEndedAt = 0;

          const getNavItems = () => {
            const q = state.query.trim().toLowerCase();
            if (!q) return state.history.map((c) => ({ key: 'r:' + c.id, kind: 'conv', conv: c }));
            return state.history
              .filter((c) => c.title.toLowerCase().includes(q))
              .map((c) => ({ key: 's:' + c.id, kind: 'conv', conv: c }));
          };

          const renderList = () => {
            const items = getNavItems();
            const searching = Boolean(state.query.trim());
            const queryChanged = prevQuery !== state.query;
            prevQuery = state.query;
            if (!state.open) {
              state.highlightIndex = -1;
              highlightedKey = null;
            } else {
              state.highlightIndex = resolveSidebarHighlightIndex({
                searching,
                navItems: items,
                prevIndex: state.highlightIndex,
                prevKey: highlightedKey,
                queryChanged,
              });
              highlightedKey = state.highlightIndex >= 0 ? (items[state.highlightIndex]?.key ?? null) : null;
            }
            listEl.innerHTML = '';
            items.forEach((it, idx) => {
              const li = document.createElement('li');
              li.textContent = it.conv.title;
              li.dataset.id = it.conv.id;
              if (idx === state.highlightIndex) li.setAttribute('data-kb-highlight', '');
              listEl.appendChild(li);
            });
          };

          const setOpen = (next, { restore = false } = {}) => {
            if (state.open === next) return;
            state.open = next;
            sidebarEl.setAttribute('aria-hidden', String(!next));
            if (next) {
              sidebarEl.removeAttribute('inert');
              renderList();
              window.flopsCore.browser.claimSidebarFocus().then((res) => {
                state.reclaimedFromWebView = !!res?.reclaimedFromWebView;
                if (state.open) searchEl.focus();
              });
              searchEl.focus();
            } else {
              sidebarEl.setAttribute('inert', '');
              state.query = '';
              searchEl.value = '';
              renderList();
              if (restore) {
                window.flopsCore.browser.restoreSidebarFocus().then((res) => {
                  if (!res?.restored && prevFocusEl && document.contains(prevFocusEl)) prevFocusEl.focus();
                });
              } else {
                window.flopsCore.browser.clearSidebarFocus();
              }
            }
          };

          searchEl.addEventListener('compositionstart', () => { composing = true; });
          searchEl.addEventListener('compositionend', () => {
            composing = false;
            compositionEndedAt = performance.now();
          });
          searchEl.addEventListener('input', () => {
            state.query = searchEl.value;
            renderList();
          });

          innerEl.addEventListener('keydown', (e) => {
            if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key)) return;
            if (isImeKeyEvent(e, { composing, compositionEndedAt, now: () => performance.now() })) {
              if (e.key === 'Enter' && !composing && !e.isComposing && e.keyCode !== 229) {
                compositionEndedAt = 0;
                e.preventDefault();
              }
              return;
            }
            const items = getNavItems();
            const searching = Boolean(state.query.trim());
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              const step = stepSidebarHighlightIndex({ key: e.key, searching, navItems: items, highlightIndex: state.highlightIndex });
              if (step.focusTarget === null) return;
              e.preventDefault();
              state.highlightIndex = step.index;
              highlightedKey = step.index >= 0 ? (items[step.index]?.key ?? null) : null;
              listEl.querySelectorAll('li').forEach((li, idx) => {
                if (idx === state.highlightIndex) li.setAttribute('data-kb-highlight', '');
                else li.removeAttribute('data-kb-highlight');
              });
            } else if (e.key === 'Enter') {
              const idx = state.highlightIndex >= 0 ? state.highlightIndex : (searching && items.length > 0 ? 0 : -1);
              if (idx >= 0 && idx < items.length) {
                e.preventDefault();
                state.activated.push(items[idx].conv.id);
                setOpen(false, { restore: false });
              }
            } else if (e.key === 'Escape' && searching) {
              e.preventDefault();
              e.stopPropagation();
              state.query = '';
              searchEl.value = '';
              renderList();
              searchEl.focus();
            }
          });

          window.__pushAsyncConv = (conv) => {
            state.history = [...state.history, conv];
            renderList();
          };
          window.__simulateIme = (kind) => {
            if (kind === 'start') searchEl.dispatchEvent(new CompositionEvent('compositionstart'));
            if (kind === 'end') searchEl.dispatchEvent(new CompositionEvent('compositionend'));
          };

          window.flopsCore.browser.onNavigationKey((data) => {
            window.dispatchEvent(new KeyboardEvent(data.type, { ...data, bubbles: true, cancelable: true }));
          });

          const controller = createSidebarShortcutController({
            mac: true,
            isOpen: () => state.open,
            isBlocked: () => false,
            onArm: () => { prevFocusEl = document.activeElement; },
            onOpen: () => setOpen(true),
            onClose: () => {
              restorePending = true;
              setOpen(false, { restore: true });
              restorePending = false;
            },
          });
          window.addEventListener('keydown', controller.onCaptureKeyDown, true);
          window.addEventListener('keyup', controller.onCaptureKeyUp, true);
          window.addEventListener('keydown', controller.onBubbleKeyDown, false);
          window.addEventListener('keyup', controller.onBubbleKeyUp, false);
          window.addEventListener('blur', controller.clear);
        </script>
      </body>
      </html>`));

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
    webView.setBounds({ x: 320, y: 0, width: 400, height: 460 });
    installPageNavigationRelay(webView.webContents, () => win?.webContents);

    await webView.webContents.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <html>
      <body>
        <div id="page-root" tabindex="0">CoBrowser Webpage</div>
        <input id="page-input" />
        <dialog id="page-dialog"><button id="dlg-btn">Dialog</button></dialog>
        <div id="aria-modal-host"></div>
        <script>
          window.__pageTyped = '';
          window.__pageConsumeEsc = false;
          window.__pageEscSeen = 0;
          window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !e.metaKey) {
              window.__pageEscSeen++;
              if (window.__pageConsumeEsc) e.preventDefault();
            } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
              window.__pageTyped += e.key;
            }
          });
          window.__openDialog = () => {
            const dlg = document.getElementById('page-dialog');
            dlg.showModal();
          };
          window.__openAriaModal = () => {
            const host = document.getElementById('aria-modal-host');
            const m = document.createElement('div');
            m.setAttribute('role', 'dialog');
            m.setAttribute('aria-modal', 'true');
            m.style.width = '100px';
            m.style.height = '40px';
            const btn = document.createElement('button');
            btn.textContent = 'Close';
            m.appendChild(btn);
            host.appendChild(m);
            m.addEventListener('keydown', (e) => {
              if (e.key === 'Escape') m.remove(); // synchronous removal without preventDefault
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
      await wait(45);
    };
    const typeText = async (wc, text) => {
      for (const ch of text) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: ch });
        wc.sendInputEvent({ type: 'char', keyCode: ch });
        wc.sendInputEvent({ type: 'keyUp', keyCode: ch });
        await wait(15);
      }
      await wait(35);
    };
    const getState = () => win.webContents.executeJavaScript('window.__state');
    const getHostActiveId = () => win.webContents.executeJavaScript('document.activeElement?.id || ""');
    const getHighlightedId = () => win.webContents.executeJavaScript('document.querySelector("[data-kb-highlight]")?.dataset?.id || null');
    const hostHasFocus = () => win.webContents.executeJavaScript('document.hasFocus()');
    const pageHasFocus = () => webView.webContents.executeJavaScript('document.hasFocus()');

    // --- 1. Webpage-consumed Esc, <dialog open>, aria-modal, and editable <input> stay in webpage ---
    webView.webContents.focus();
    await wait(30);
    await webView.webContents.executeJavaScript('document.getElementById("page-root").focus(); window.__pageConsumeEsc = true;');
    await sendKey(webView.webContents, 'Escape');
    assert.equal((await getState()).open, false, 'webpage window bubble preventDefault Esc must NOT open sidebar');
    assert.equal(await pageHasFocus(), true, 'webpage must retain focus when it consumes Esc');

    await webView.webContents.executeJavaScript('window.__pageConsumeEsc = false; window.__openDialog();');
    await wait(20);
    await sendKey(webView.webContents, 'Escape');
    assert.equal((await getState()).open, false, 'webpage <dialog open> Esc must NOT open sidebar');

    await webView.webContents.executeJavaScript('window.__openAriaModal();');
    await wait(20);
    await sendKey(webView.webContents, 'Escape');
    assert.equal((await getState()).open, false, 'webpage aria-modal Esc must NOT open sidebar');

    await webView.webContents.executeJavaScript('document.getElementById("page-input").focus();');
    await sendKey(webView.webContents, 'Escape');
    assert.equal((await getState()).open, false, 'webpage editable <input> Esc must NOT open sidebar');

    // --- 2. Unhandled Esc in CoBrowser opens sidebar, reclaims native Electron focus to search box,
    //        typed input goes to search box (NOT webpage), auto-selects 1st item, and Enter jumps! ---
    await webView.webContents.executeJavaScript('document.getElementById("page-root").focus(); window.__pageTyped = "";');
    assert.equal(await pageHasFocus(), true);
    await sendKey(webView.webContents, 'Escape');
    await wait(60);
    let st = await getState();
    assert.equal(st.open, true, 'unhandled Esc in CoBrowser must open sidebar');
    assert.equal(st.reclaimedFromWebView, true, 'claimSidebarFocus must detect and save focused WebContentsView');
    assert.equal(await hostHasFocus(), true, 'native Electron focus must transfer to mainWindow.webContents');
    assert.equal(await pageHasFocus(), false, 'CoBrowser WebContentsView must lose native focus');
    assert.equal(await getHostActiveId(), 'sidebar-search', 'sidebar search input must be activeElement');

    await typeText(win.webContents, 'beta');
    const pageTyped = await webView.webContents.executeJavaScript('window.__pageTyped');
    assert.equal(pageTyped, '', 'keystrokes after Esc must NOT leak into CoBrowser webpage');
    assert.equal((await getState()).query, 'beta', 'sidebar search box must receive typed query');
    assert.equal(await getHighlightedId(), 'c2', 'first search result (Beta Primary) must auto-highlight');

    // ArrowDown steps from 1st -> 2nd result; ArrowUp returns to 1st and stays there with focus in search input
    await sendKey(win.webContents, 'Down');
    assert.equal(await getHighlightedId(), 'c3', 'ArrowDown from 1st result must select 2nd result');
    assert.equal(await getHostActiveId(), 'sidebar-search', 'focus stays in search box during search arrow nav');
    await sendKey(win.webContents, 'Up');
    assert.equal(await getHighlightedId(), 'c2', 'ArrowUp returns to 1st result');
    await sendKey(win.webContents, 'Up');
    assert.equal(await getHighlightedId(), 'c2', 'ArrowUp at 1st result in search mode stays on 1st result');

    // IME composition guard: Enter during composition and immediately after compositionend must NOT jump
    await win.webContents.executeJavaScript('window.__simulateIme("start")');
    await sendKey(win.webContents, 'Return');
    assert.deepEqual((await getState()).activated, [], 'Enter during IME composition must not jump');
    await win.webContents.executeJavaScript('window.__simulateIme("end")');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await wait(20);
    assert.deepEqual((await getState()).activated, [], 'Enter immediately after compositionend must not jump');
    await wait(60); // past 50ms post-composition guard

    // Direct Enter now jumps to 1st result c2 and does NOT restore focus back to old CoBrowser page
    await sendKey(win.webContents, 'Return');
    st = await getState();
    assert.deepEqual(st.activated, ['c2'], 'Enter must jump directly to 1st search result');
    assert.equal(st.open, false);
    assert.equal(await pageHasFocus(), false, 'selecting a conversation must NOT restore focus back to old CoBrowser page');

    // --- 3. Empty search -> async result arrival auto-selects 1st item ---
    webView.webContents.focus();
    await wait(30);
    await sendKey(webView.webContents, 'Escape');
    await wait(50);
    await typeText(win.webContents, 'gamma');
    assert.equal(await getHighlightedId(), null, 'empty search results must have no highlight');
    await sendKey(win.webContents, 'Return');
    assert.deepEqual((await getState()).activated, ['c2'], 'Enter on empty results must not jump');
    await win.webContents.executeJavaScript('window.__pushAsyncConv({ id: "c4", title: "Gamma Async" })');
    await wait(20);
    assert.equal(await getHighlightedId(), 'c4', 'async result arrival must auto-highlight 1st item');
    await sendKey(win.webContents, 'Return');
    assert.deepEqual((await getState()).activated, ['c2', 'c4'], 'Enter after async arrival must jump to c4');

    // --- 4. Opening via Esc or Command+Backquote from CoBrowser and closing restores focus to CoBrowser ---
    webView.webContents.focus();
    await wait(30);
    await sendKey(webView.webContents, 'Escape');
    await wait(50);
    assert.equal(await hostHasFocus(), true);
    await sendKey(win.webContents, 'Escape');
    await wait(50);
    assert.equal((await getState()).open, false, 'second Esc must close sidebar');
    assert.equal(await pageHasFocus(), true, 'closing sidebar via Esc must restore native focus to CoBrowser WebContentsView');

    await sendKey(webView.webContents, '`', ['meta']);
    await wait(50);
    assert.equal((await getState()).open, true, 'Command+Backquote from CoBrowser must open sidebar');
    assert.equal(await hostHasFocus(), true, 'Command+Backquote opening sidebar must reclaim native focus');
    assert.equal(await getHostActiveId(), 'sidebar-search');
    await sendKey(win.webContents, '`', ['meta']);
    await wait(50);
    assert.equal((await getState()).open, false, 'Command+Backquote must close sidebar');
    assert.equal(await pageHasFocus(), true, 'closing sidebar via Command+Backquote must restore focus to CoBrowser WebContentsView');

    console.log('PASS test-cobrowser-esc-focus-and-search-electron: all CoBrowser WebContentsView focus, Esc routing, and search keyboard scenarios verified');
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
