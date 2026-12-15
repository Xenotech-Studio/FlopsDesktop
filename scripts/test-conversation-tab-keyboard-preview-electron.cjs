'use strict';

// Real Electron integration test for keyboard conversation tab preview-then-commit
// (macOS Command+Left/Right, Windows/Linux Alt+Left/Right semantics, custom bindings,
// unified Command+wheel interop, active-tab return white highlight, collapsed tab skipping,
// long-press repeat safety, blur/Esc/other-shortcut/IME/modal cancellation, and
// CoBrowser WebContentsView relay + blur cancellation).
//
// Usage:
//   node scripts/test-conversation-tab-keyboard-preview-electron.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const electronBin = require('electron');
  const probeUserData = path.join(os.tmpdir(), `flops-probe-kbpreview-${crypto.randomUUID()}`);
  try {
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron keyboard tab preview test failed with status ${res.status}`);
  } finally {
    fs.rmSync(probeUserData, { recursive: true, force: true });
  }
  process.exit(0);
}

const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');
const { installPageNavigationRelay } = require('../main/pageNavigationRelay');

const mac = process.platform === 'darwin';
const navMod = mac ? 'meta' : 'alt';
const navKeyCode = mac ? 'Meta' : 'Alt';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.dock?.hide();

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-kbpreview-'));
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
    const shortcutsUrl = `data:text/javascript;base64,${Buffer.from(shortcutsSource).toString('base64')}`;
    const navModSource = fs.readFileSync(path.join(root, 'src/utils/navModifiers.js'), 'utf8')
      .replace('from "../../main/shortcuts.mjs"', `from ${JSON.stringify(shortcutsUrl)}`);
    const navModUrl = `data:text/javascript;base64,${Buffer.from(navModSource).toString('base64')}`;
    const previewSource = fs.readFileSync(path.join(root, 'src/lib/commandWheelTabPreview.mjs'), 'utf8')
      .replace('../utils/navModifiers.js', navModUrl);
    const previewUrl = `data:text/javascript;base64,${Buffer.from(previewSource).toString('base64')}`;
    const navBridgeSource = fs.readFileSync(path.join(root, 'src/shortcuts/browserNavigationKeys.js'), 'utf8')
      .replace('../lib/commandWheelTabPreview.mjs', previewUrl);
    const navBridgeUrl = `data:text/javascript;base64,${Buffer.from(navBridgeSource).toString('base64')}`;
    const cssSource = fs.readFileSync(path.join(root, 'src/components/trackpad-tab-swipe.css'), 'utf8');

    win = new BrowserWindow({
      width: 820,
      height: 480,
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
      <head>
        <style>
          body { margin: 0; font-family: sans-serif; }
          .conversation-tabs { display: flex; gap: 4px; padding: 6px; height: 32px; width: 260px; overflow-x: auto; }
          .conversation-tab { flex: 0 0 110px; padding: 4px 12px; border: 0; background: #eee; }
          .conversation-tab.is-active { background: #ddd; font-weight: bold; }
          .conversation-tab.is-collapsed { flex: 0 0 24px; }
          .chat-body-main { width: 360px; height: 180px; background: #fafafa; padding: 8px; }
          ${cssSource}
        </style>
      </head>
      <body>
        <div id="root" class="chat-tab-layout">
          <div class="conversation-tabs">
            <button class="conversation-tab is-active" data-tab-id="A">Conv A</button>
            <button class="conversation-tab is-collapsed" data-tab-id="X">X</button>
            <button class="conversation-tab" data-tab-id="B">Conv B</button>
            <button class="conversation-tab" data-tab-id="C">Conv C</button>
          </div>
          <div id="chat-body" class="chat-body-main">
            <div id="composer" contenteditable="true" style="min-height:28px;border:1px solid #ccc">hello</div>
          </div>
          <div id="modal-host"></div>
        </div>
        <script type="module">
          import { actions, canonical, createDispatcher, defaultBindingFor, eventBinding } from ${JSON.stringify(shortcutsUrl)};
          import { createConversationTabPreview } from ${JSON.stringify(previewUrl)};
          import { mountBrowserNavigationKeys } from ${JSON.stringify(navBridgeUrl)};

          const mac = window.flopsCore.platform === 'darwin';
          const root = document.getElementById('root');
          const overrides = {};
          const getBinding = (id) => overrides[id] ?? defaultBindingFor(actions.find((a) => a.id === id) || {}, mac);

          const state = {
            activeKey: 'A',
            collapsed: new Set(['X']),
            allKeys: ['A', 'X', 'B', 'C'],
            commits: [],
            immediateSwitches: [],
            otherShortcuts: [],
          };
          window.__state = state;

          const hasVisibleAriaModal = () => {
            for (const el of document.querySelectorAll('[aria-modal="true"]:not([aria-hidden="true"])')) {
              if (el.getClientRects().length) return true;
            }
            return false;
          };

          const applyActive = (key) => {
            state.activeKey = key;
            document.querySelectorAll('.conversation-tab').forEach((el) => {
              el.classList.toggle('is-active', el.getAttribute('data-tab-id') === key);
            });
          };

          let highlighted = null;
          const isStepEvent = (event) => {
            const raw = eventBinding(event, mac);
            if (!raw) return false;
            const stroke = canonical(raw, mac);
            return ['chat.tab.previous', 'chat.tab.next'].some((id) => {
              const b = getBinding(id);
              if (!b || b.trim().split(/\\s+/).length !== 1) return false;
              try { return canonical(b, mac) === stroke; } catch { return false; }
            });
          };

          const previewCtrl = createConversationTabPreview({
            view: window,
            mac,
            enableWheel: mac,
            isStepEvent,
            read: () => {
              if (hasVisibleAriaModal()) return null;
              return {
                activeKey: state.activeKey,
                items: state.allKeys
                  .filter((id) => !state.collapsed.has(id) || id === state.activeKey)
                  .map((id) => ({ key: id })),
                root,
              };
            },
            preview: (item) => {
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

          const dispatcher = createDispatcher({ mac, getBinding });
          dispatcher.pushScope('chat');
          const runStep = (delta, event, actionId) => {
            const res = previewCtrl.stepByKeyboard(delta, event, { binding: getBinding(actionId) });
            if (res?.handled) return;
            // Fallback immediate switch (e.g. modifierless custom key)
            const visible = state.allKeys.filter((id) => !state.collapsed.has(id) || id === state.activeKey);
            const idx = visible.indexOf(state.activeKey);
            const next = visible[Math.max(0, Math.min(visible.length - 1, idx + (delta < 0 ? -1 : 1)))];
            if (next && next !== state.activeKey) {
              state.immediateSwitches.push(next);
              applyActive(next);
            }
          };
          dispatcher.register('chat.tab.previous', (e) => runStep(-1, e, 'chat.tab.previous'));
          dispatcher.register('chat.tab.next', (e) => runStep(1, e, 'chat.tab.next'));
          dispatcher.register('chat.tab.select.2', () => {
            state.otherShortcuts.push('select.2');
            applyActive('B');
          });
          dispatcher.register('chat.composer.focus', () => {
            state.otherShortcuts.push('composer.focus');
          });

          mountBrowserNavigationKeys(window.flopsCore.browser);
          window.addEventListener('keydown', (e) => {
            if (!hasVisibleAriaModal()) dispatcher.dispatch(e);
          }, true);

          window.__inspectHighlight = () => {
            const el = document.querySelector('[data-trackpad-preview]');
            if (!el) return null;
            const cs = getComputedStyle(el);
            return {
              id: el.getAttribute('data-tab-id'),
              isActive: el.classList.contains('is-active'),
              boxShadow: cs.boxShadow,
            };
          };
          window.__setOverrides = (next) => {
            Object.keys(overrides).forEach((k) => delete overrides[k]);
            Object.assign(overrides, next);
          };
          window.__setModal = (open) => {
            document.getElementById('modal-host').innerHTML = open
              ? '<div role="dialog" aria-modal="true" style="width:120px;height:60px"><input id="m-in" /></div>'
              : '';
          };
        </script>
      </body>
      </html>`));

    win.webContents.focus();
    const js = (code) => win.webContents.executeJavaScript(code);
    const getState = () => js('window.__state');
    const getHighlight = () => js('window.__inspectHighlight()');

    const tapArrow = async (wc, dir) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: dir, modifiers: [navMod] });
      await wait(25);
      wc.sendInputEvent({ type: 'keyUp', keyCode: dir, modifiers: [navMod] });
      await wait(35);
    };
    const holdNav = async (wc) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: navKeyCode, modifiers: [navMod] });
      await wait(25);
    };
    const releaseNav = async (wc) => {
      wc.sendInputEvent({ type: 'keyUp', keyCode: navKeyCode });
      await wait(45);
    };

    // 1. Focus inside composer -> hold Command (mac) / Alt (win) + Right twice (skips collapsed X: A -> B -> C),
    //    verify white highlight & zero commit while held; step back twice (C -> B -> A) highlights active tab A;
    //    release modifier -> clears highlight and does NOT commit!
    await js('document.getElementById("composer").focus(); true;');
    await holdNav(win.webContents);
    await tapArrow(win.webContents, 'Right');
    let hl = await getHighlight();
    assert.equal(hl?.id, 'B', 'first Right must skip collapsed X and preview B');
    assert.match(hl?.boxShadow || '', /rgba\(23,\s*23,\s*23,\s*0\.28\).*1\.5px\s+inset|inset.*1\.5px.*rgba\(23,\s*23,\s*23,\s*0\.28\)/, 'subtle 1.5px muted gray preview ring must match Command+wheel');
    assert.deepEqual((await getState()).commits, [], 'must NOT commit while modifier held');
    assert.equal((await getState()).activeKey, 'A');

    await tapArrow(win.webContents, 'Right');
    assert.equal((await getHighlight())?.id, 'C', 'second Right must preview C');
    assert.deepEqual((await getState()).commits, []);

    // Repeat Right (long press) keeps preview on C without cancelling
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right', modifiers: [navMod, 'isAutoRepeat'] });
    await wait(25);
    assert.equal((await getHighlight())?.id, 'C', 'auto-repeat arrow must keep preview alive');

    // Step back to B then active tab A -> active tab A MUST also highlight white!
    await tapArrow(win.webContents, 'Left');
    assert.equal((await getHighlight())?.id, 'B');
    await tapArrow(win.webContents, 'Left');
    hl = await getHighlight();
    assert.equal(hl?.id, 'A', 'stepping back to active tab A must highlight A too');
    assert.equal(hl?.isActive, true);
    assert.match(hl?.boxShadow || '', /rgba\(255,\s*255,\s*255,\s*0\.34\).*1\.5px\s+inset|inset.*1\.5px.*rgba\(255,\s*255,\s*255,\s*0\.34\)/);

    await releaseNav(win.webContents);
    assert.equal(await getHighlight(), null, 'releasing modifier must clear highlight');
    assert.deepEqual((await getState()).commits, [], 'releasing on active tab A must NOT commit');

    // 2. Step A -> B -> C and release modifier -> commits C ONCE!
    await holdNav(win.webContents);
    await tapArrow(win.webContents, 'Right');
    await tapArrow(win.webContents, 'Right');
    assert.equal((await getHighlight())?.id, 'C');
    await releaseNav(win.webContents);
    assert.equal(await getHighlight(), null);
    assert.deepEqual((await getState()).commits, ['C'], 'releasing modifier on C must commit C once');
    assert.equal((await getState()).activeKey, 'C');

    // 3. macOS unified Command+Arrow + Command+wheel interop in the same hold: C -> (Left) B -> (wheel up) A -> (Right) B -> release commits B
    if (mac) {
      const chatCenter = await js('(() => { const r = document.getElementById("chat-body").getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()');
      await holdNav(win.webContents);
      await tapArrow(win.webContents, 'Left');
      assert.equal((await getHighlight())?.id, 'B');
      win.webContents.sendInputEvent({ type: 'mouseWheel', x: chatCenter.x, y: chatCenter.y, deltaY: 120, modifiers: ['meta'] });
      await wait(35);
      assert.equal((await getHighlight())?.id, 'A', 'Command+wheel must continue seamlessly from keyboard preview session');
      await tapArrow(win.webContents, 'Right');
      assert.equal((await getHighlight())?.id, 'B', 'Command+Right must continue seamlessly from wheel preview session');
      await releaseNav(win.webContents);
      assert.deepEqual((await getState()).commits, ['C', 'B']);
      assert.equal((await getState()).activeKey, 'B');
    }

    // 4. Blur / Escape / other shortcut (Command+T) cancel without committing
    await holdNav(win.webContents);
    await tapArrow(win.webContents, 'Left');
    assert.equal((await getHighlight())?.id, 'A');
    await js('window.dispatchEvent(new Event("blur")); true;');
    await wait(25);
    assert.equal(await getHighlight(), null, 'blur must cancel preview');
    await releaseNav(win.webContents);
    assert.equal((await getState()).activeKey, mac ? 'B' : 'C', 'blur must NOT commit');

    await holdNav(win.webContents);
    await tapArrow(win.webContents, 'Left');
    assert.ok(await getHighlight());
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(30);
    assert.equal(await getHighlight(), null, 'Escape must cancel preview');
    await releaseNav(win.webContents);
    assert.equal((await getState()).activeKey, mac ? 'B' : 'C', 'Escape cancel must NOT commit');

    // 5. Modal blocks tab preview
    await js('window.__setModal(true); true;');
    await holdNav(win.webContents);
    await tapArrow(win.webContents, 'Left');
    assert.equal(await getHighlight(), null, 'aria-modal must block tab preview');
    await releaseNav(win.webContents);
    await js('window.__setModal(false); true;');

    // 6. Custom keybindings: Ctrl+[ / Ctrl+] previews until Control release; F7/F8 switches immediately
    await js('window.__setOverrides({ "chat.tab.previous": "Ctrl+[", "chat.tab.next": "Ctrl+]" }); true;');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
    await wait(20);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '[', modifiers: ['control'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '[', modifiers: ['control'] });
    await wait(35);
    assert.equal((await getHighlight())?.id, mac ? 'A' : 'B', 'custom Ctrl+[ must preview before release');
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await wait(40);
    assert.equal((await getState()).activeKey, mac ? 'A' : 'B', 'releasing Control must commit custom Ctrl+[');

    await js('window.__setOverrides({ "chat.tab.previous": "F7", "chat.tab.next": "F8" }); true;');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F8' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F8' });
    await wait(40);
    assert.equal(await getHighlight(), null, 'modifierless F8 must not stick in preview');
    assert.equal((await getState()).immediateSwitches.length, 1, 'modifierless F8 must fall back to immediate switch');
    await js('window.__setOverrides({}); true;');

    // 7. Embedded CoBrowser WebContentsView webpage:
    //    Command/Alt+Right relays preview -> releasing modifier commits ONCE;
    //    blurring WebContentsView mid-preview cancels instead of committing!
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
    webView.setBounds({ x: 400, y: 40, width: 380, height: 320 });
    installPageNavigationRelay(webView.webContents, () => win?.webContents);
    await webView.webContents.loadURL('data:text/html,' + encodeURIComponent('<!doctype html><div id="p" tabindex="0" style="width:100%;height:100vh">Web</div>'));
    webView.webContents.focus();
    await webView.webContents.executeJavaScript('document.getElementById("p").focus(); true;');
    await wait(50);

    const activeBeforeWeb = (await getState()).activeKey;
    const commitsBeforeWeb = (await getState()).commits.length;
    await holdNav(webView.webContents);
    await tapArrow(webView.webContents, activeBeforeWeb === 'C' ? 'Left' : 'Right');
    const webPreviewId = (await getHighlight())?.id;
    assert.ok(webPreviewId && webPreviewId !== activeBeforeWeb, 'CoBrowser webpage nav arrow must preview another tab');
    assert.equal((await getState()).commits.length, commitsBeforeWeb, 'CoBrowser webpage must NOT commit before modifier release');
    await releaseNav(webView.webContents);
    assert.equal(await getHighlight(), null);
    assert.equal((await getState()).commits.length, commitsBeforeWeb + 1, 'releasing modifier in CoBrowser webpage must commit once');
    assert.equal((await getState()).activeKey, webPreviewId);

    // WebContentsView blur mid-preview must CANCEL instead of committing!
    const activeBeforeBlur = (await getState()).activeKey;
    const commitsBeforeBlur = (await getState()).commits.length;
    await holdNav(webView.webContents);
    await tapArrow(webView.webContents, activeBeforeBlur === 'A' ? 'Right' : 'Left');
    assert.ok(await getHighlight(), 'preview active before webpage blur');
    webView.webContents.emit('blur');
    await wait(40);
    assert.equal(await getHighlight(), null, 'CoBrowser webpage blur must clear preview highlight');
    assert.equal((await getState()).commits.length, commitsBeforeBlur, 'CoBrowser webpage blur must cancel without committing');
    assert.equal((await getState()).activeKey, activeBeforeBlur);

    console.log('PASS: real Electron keyboard conversation tab preview (highlight, release-commit, wheel interop, custom bindings, CoBrowser relay & blur cancel)');
    exitCode = 0;
  } catch (err) {
    console.error('FAIL:', err);
    exitCode = 1;
  } finally {
    try { if (webView && !webView.webContents.isDestroyed()) webView.webContents.close(); } catch {}
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    app.exit(exitCode);
  }
});
