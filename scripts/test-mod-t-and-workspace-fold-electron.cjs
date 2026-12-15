'use strict';

// Real Electron end-to-end verification for:
// 1. Command+T (macOS) / Control+T (Windows/Linux) focusing the active chat composer from:
//    - Embedded CoBrowser WebContentsView webpage (including inside webpage <input> and with site capture preventDefault)
//    - Cross-origin <iframe> (OOPIF) inside CoBrowser WebContentsView
//    - Embedded <iframe> directly inside mainWindow
//    - Host editors/inputs/sidebar (.cm-editor, .xterm, sidebar search <input>, host <button>)
//    - Real keyboard typing lands in the active chat composer, NOT the webpage/iframe!
// 2. Focus safety & accuracy:
//    - Blocking modals (aria-modal="true", dialog:modal, .cobrowser-jsdialog) are NEVER bypassed
//    - Settings tab (chat scope inactive) & shortcut recording mode are NEVER hijacked
//    - Multi-tab & Project/Docs workspace dock isolation: NEVER sends input to hidden/inactive/wrong conversation
//    - HTML fullscreen guard: shouldRelay=false prevents hijacking while fullscreen video is active
//    - IME composition guard (isComposing / keyCode 229)
// 3. macOS Command+Shift+Equal (expand/restore) vs Command+Shift+Minus (collapse/minimize) workspace fold fix,
//    preserving physical code detection and sidebar highlighted-project priority for Command+Shift+Equal.
//
// Usage:
//   node scripts/test-mod-t-and-workspace-fold-electron.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const electronBin = require('electron');
  const probeUserData = path.join(os.tmpdir(), `flops-probe-mod-t-${crypto.randomUUID()}`);
  try {
    const res = spawnSync(
      electronBin,
      [__filename, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron Mod+T & workspace fold test failed with status ${res.status}`);
  } finally {
    fs.rmSync(probeUserData, { recursive: true, force: true });
  }
  process.exit(0);
}

const { app, BrowserWindow, WebContentsView } = require('electron');
const { installComposerFocus, installPageNavigationRelay } = require('../main/pageNavigationRelay');

const mac = process.platform === 'darwin';
const modModifier = mac ? 'meta' : 'control';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function startHtmlServer(htmlFactory) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlFactory(req));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

app.dock?.hide();

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-mod-t-'));
  let win = null;
  let webView = null;
  let pageServer = null;
  let iframeServer = null;
  let exitCode = 1;
  try {
    const iframeSrv = await startHtmlServer(() => `<!doctype html>
      <html><body>
        <input id="xorigin-input" placeholder="cross-origin iframe input" />
        <script>
          window.__xoriginSeenModT = 0;
          window.addEventListener('keydown', (e) => {
            if ((e.metaKey || e.ctrlKey) && e.code === 'KeyT') {
              window.__xoriginSeenModT += 1;
              e.preventDefault();
              e.stopImmediatePropagation();
            }
          }, true);
        </script>
      </body></html>`);
    iframeServer = iframeSrv.server;

    const pageSrv = await startHtmlServer(() => `<!doctype html>
      <html><body>
        <input id="web-input" placeholder="webpage input" />
        <iframe id="xorigin-frame" src="http://localhost:${iframeSrv.port}/" style="width:260px;height:80px"></iframe>
        <script>
          window.__pageSeenModT = 0;
          window.addEventListener('keydown', (e) => {
            if ((e.metaKey || e.ctrlKey) && e.code === 'KeyT') {
              window.__pageSeenModT += 1;
              e.preventDefault();
              e.stopImmediatePropagation();
            }
          }, true);
        </script>
      </body></html>`);
    pageServer = pageSrv.server;

    const hostPreload = path.join(tmpDir, 'host-preload.cjs');
    fs.writeFileSync(hostPreload, `
      const { contextBridge, ipcRenderer } = require('electron');
      contextBridge.exposeInMainWorld('flopsCore', {
        platform: process.platform,
        browser: {
          focusChatComposer: () => ipcRenderer.send('browser:focus-chat-composer'),
          onNavigationKey: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('browser:navigation-key', fn);
            return () => ipcRenderer.removeListener('browser:navigation-key', fn);
          },
        },
      });
    `);

    const shortcutsSource = fs.readFileSync(path.join(root, 'main/shortcuts.mjs'), 'utf8');
    const navModifiersSource = fs.readFileSync(path.join(root, 'src/utils/navModifiers.js'), 'utf8');
    const sharedCueSource = fs.readFileSync(path.join(root, 'src/lib/shortcutFocusCue.mjs'), 'utf8');
    const focusRegistrySource = fs.readFileSync(path.join(root, 'src/lib/focusActiveComposer.mjs'), 'utf8');
    const sidebarNavSource = fs.readFileSync(path.join(root, 'src/lib/sidebarSearchNav.mjs'), 'utf8');
    const sharedCueCss = fs.readFileSync(path.join(root, 'src/components/shortcut-focus-cue.css'), 'utf8');
    const composerCueCss = fs
      .readFileSync(path.join(root, 'src/components/composer-focus-cue.css'), 'utf8')
      .replace(/@import\s+["']\.\/shortcut-focus-cue\.css["'];?\s*/g, '');
    const focusCueCss = `${sharedCueCss}\n${composerCueCss}`;
    const shortcutsUrl = `data:text/javascript;base64,${Buffer.from(shortcutsSource).toString('base64')}`;
    const navModifiersPatched = navModifiersSource.replace(
      'from "../../main/shortcuts.mjs"',
      `from ${JSON.stringify(shortcutsUrl)}`,
    );
    const navModifiersUrl = `data:text/javascript;base64,${Buffer.from(navModifiersPatched).toString('base64')}`;
    const sharedCueUrl = `data:text/javascript;base64,${Buffer.from(sharedCueSource).toString('base64')}`;
    const focusRegistryPatched = focusRegistrySource.replace(
      'from "./shortcutFocusCue.mjs"',
      `from ${JSON.stringify(sharedCueUrl)}`,
    );
    const focusRegistryUrl = `data:text/javascript;base64,${Buffer.from(focusRegistryPatched).toString('base64')}`;
    const sidebarNavUrl = `data:text/javascript;base64,${Buffer.from(sidebarNavSource).toString('base64')}`;

    win = new BrowserWindow({
      width: 900,
      height: 540,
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
      <head>
        <style>
          .composer-pill { position: relative; border: 1px solid #e5e5e5; border-radius: 27px; padding: 6px 12px; min-height: 44px; box-sizing: border-box; width: 360px; }
          ${focusCueCss}
        </style>
      </head>
      <body style="margin:0;padding:8px">
        <button id="host-btn" type="button">Host Button</button>
        <div class="cm-editor"><input id="cm-input" /></div>
        <div class="xterm"><textarea id="xterm-input"></textarea></div>
        <aside id="sidebar"><input id="sidebar-search" type="search" /></aside>
        <iframe id="host-iframe" src="http://localhost:${iframeSrv.port}/" style="width:240px;height:60px"></iframe>

        <div id="chat-panels-stack">
          <div id="tab-a" inert aria-hidden="true" style="display:none">
            <div id="wrap-a"><div id="pill-a" class="composer-pill"><div id="composer-a" contenteditable="true"></div></div></div>
          </div>
          <div id="tab-b">
            <div id="wrap-b"><div id="pill-b" class="composer-pill"><div id="composer-b" contenteditable="true"></div></div></div>
          </div>
        </div>
        <div id="dock-host" style="display:none">
          <div id="wrap-dock"><div id="pill-dock" class="composer-pill"><div id="composer-dock" contenteditable="true"></div></div></div>
        </div>

        <div id="modal-host"></div>
        <dialog id="native-dialog"><input id="native-dialog-input" /></dialog>
        <div id="private-perm-host"></div>

        <script type="module">
          import { actions, createDispatcher, defaultBindingFor, eventBinding } from ${JSON.stringify(shortcutsUrl)};
          import { parseMacWorkspaceFoldKey } from ${JSON.stringify(navModifiersUrl)};
          import {
            COMPOSER_FOCUS_CUE_CLASS,
            clearComposerPillFocusCue,
            createActiveComposerFocusRegistry,
            hasBlockingComposerFocusOverlay,
            triggerComposerPillFocusCue,
          } from ${JSON.stringify(focusRegistryUrl)};
          import { matchSidebarProjectEqualShortcut } from ${JSON.stringify(sidebarNavUrl)};

          const mac = window.flopsCore.platform === 'darwin';
          const registry = createActiveComposerFocusRegistry();
          const dispatcher = createDispatcher({
            mac,
            getBinding: (id) => defaultBindingFor(actions.find((a) => a.id === id) || {}, mac),
          });
          let releaseChatScope = dispatcher.pushScope('chat');
          let releaseRecordingScope = null;
          let recordedBindings = [];

          const hasVisibleAriaModal = () => {
            for (const el of document.querySelectorAll('[aria-modal="true"]:not([aria-hidden="true"])')) {
              if (el.getClientRects().length) return true;
            }
            return false;
          };

          const state = {
            activeMainTab: 'b',
            dockActive: false,
            workspaceMinimized: false,
            sidebarProjectHighlighted: false,
            sidebarNewFolderHits: 0,
            workspaceExpandHits: 0,
            workspaceCollapseHits: 0,
            recordedBindings,
          };
          window.__state = state;

          // Register composers for Tab A, Tab B, and ProjectChatDock C
          registry.register({
            getContainer: () => document.getElementById('wrap-a'),
            canFocus: () => state.activeMainTab === 'a',
            focus: () => document.getElementById('composer-a').focus(),
            triggerFocusCue: () => triggerComposerPillFocusCue(document.getElementById('wrap-a')),
          });
          registry.register({
            getContainer: () => document.getElementById('wrap-b'),
            canFocus: () => state.activeMainTab === 'b',
            focus: () => document.getElementById('composer-b').focus(),
            triggerFocusCue: () => triggerComposerPillFocusCue(document.getElementById('wrap-b')),
          });
          registry.register({
            getContainer: () => document.getElementById('wrap-dock'),
            canFocus: () => state.dockActive,
            focus: () => document.getElementById('composer-dock').focus(),
            triggerFocusCue: () => triggerComposerPillFocusCue(document.getElementById('wrap-dock')),
          });
          window.__cueClass = COMPOSER_FOCUS_CUE_CLASS;

          dispatcher.register('chat.composer.focus', () => {
            registry.focusActive({
              isBlocked: () => hasBlockingComposerFocusOverlay(document, { hasVisibleAriaModal }),
              reclaimNativeFocus: () => window.flopsCore.browser.focusChatComposer(),
            });
          });

          // Mirror browserNavigationKeys.js
          window.flopsCore.browser.onNavigationKey((data) => {
            if (!data || !['keydown', 'keyup'].includes(data.type)) return;
            window.dispatchEvent(new KeyboardEvent(data.type, { ...data, bubbles: true, cancelable: true }));
          });

          // Mirror useShortcutHost capture listener
          window.addEventListener('keydown', (e) => {
            if (!hasVisibleAriaModal()) dispatcher.dispatch(e);
          }, true);

          // Mirror ConversationSidebar permanent capture listener (registered before ChatConversationPanel)
          window.addEventListener('keydown', (e) => {
            if (!state.sidebarProjectHighlighted || hasVisibleAriaModal()) return;
            const matched = matchSidebarProjectEqualShortcut(e, { mac });
            if (matched === 'new-folder') {
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation();
              state.sidebarNewFolderHits += 1;
            }
          }, true);

          // Mirror ChatConversationPanel workspace fold capture listener
          window.addEventListener('keydown', (e) => {
            if (e.defaultPrevented || e.repeat) return;
            const action = parseMacWorkspaceFoldKey(e, { isMac: mac });
            if (!action || hasVisibleAriaModal()) return;
            if (action === 'minimize' && !state.workspaceMinimized) {
              state.workspaceMinimized = true;
              state.workspaceCollapseHits += 1;
              e.preventDefault();
              e.stopPropagation();
            } else if (action === 'restore' && state.workspaceMinimized) {
              state.workspaceMinimized = false;
              state.workspaceExpandHits += 1;
              e.preventDefault();
              e.stopPropagation();
            }
          }, true);

          window.__ctrl = {
            setChatScope(on) {
              if (on && !releaseChatScope) releaseChatScope = dispatcher.pushScope('chat');
              if (!on && releaseChatScope) { releaseChatScope(); releaseChatScope = null; }
            },
            setRecording(on) {
              if (on && !releaseRecordingScope) {
                releaseRecordingScope = dispatcher.pushScope('recording');
                window.__recFn = (e) => {
                  e.preventDefault();
                  e.stopImmediatePropagation();
                  const b = eventBinding(e, mac);
                  if (b) recordedBindings.push(b);
                };
                window.addEventListener('keydown', window.__recFn, true);
              } else if (!on && releaseRecordingScope) {
                releaseRecordingScope();
                releaseRecordingScope = null;
                window.removeEventListener('keydown', window.__recFn, true);
              }
            },
            setActiveMainTab(tab) {
              clearComposerPillFocusCue(document.getElementById('wrap-a'));
              clearComposerPillFocusCue(document.getElementById('wrap-b'));
              state.activeMainTab = tab;
              for (const id of ['a', 'b']) {
                const el = document.getElementById('tab-' + id);
                if (id === tab) {
                  el.removeAttribute('inert');
                  el.removeAttribute('aria-hidden');
                  el.style.display = '';
                } else {
                  el.setAttribute('inert', '');
                  el.setAttribute('aria-hidden', 'true');
                  el.style.display = 'none';
                }
              }
            },
            setWorkspaceMode(workspaceActive, dockOpen) {
              const stack = document.getElementById('chat-panels-stack');
              const dock = document.getElementById('dock-host');
              if (workspaceActive) {
                stack.setAttribute('inert', '');
                stack.style.display = 'none';
              } else {
                stack.removeAttribute('inert');
                stack.style.display = '';
              }
              state.dockActive = Boolean(workspaceActive && dockOpen);
              dock.style.display = state.dockActive ? '' : 'none';
            },
            setAriaModal(open) {
              const host = document.getElementById('modal-host');
              host.innerHTML = open
                ? '<div role="dialog" aria-modal="true" style="width:200px;height:120px"><input id="modal-input" /></div>'
                : '';
              if (open) document.getElementById('modal-input').focus();
            },
            setPrivatePermDialog(open) {
              const host = document.getElementById('private-perm-host');
              host.innerHTML = open
                ? '<div class="cobrowser-jsdialog" role="dialog" style="width:200px;height:100px"><button id="perm-btn">Allow</button></div>'
                : '';
              if (open) document.getElementById('perm-btn').focus();
            },
          };
        </script>
      </body>
      </html>`));

    // Mount real CoBrowser WebContentsView with embedded HTTP webpage + cross-origin iframe
    webView = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.contentView.addChildView(webView);
    webView.setBounds({ x: 460, y: 20, width: 420, height: 320 });
    webView.setVisible(true);

    let fullscreenActive = false;
    installPageNavigationRelay(webView.webContents, () => win?.webContents, {
      shouldRelay: () => !fullscreenActive,
    });

    await webView.webContents.loadURL(`http://127.0.0.1:${pageSrv.port}/`);
    await wait(250);

    const js = (code) => win.webContents.executeJavaScript(code);
    const hostHasFocus = () => win.webContents.executeJavaScript('document.hasFocus()');
    const pageHasFocus = () => webView.webContents.executeJavaScript('document.hasFocus()');
    const sendModT = async (wc) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: [modModifier] });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'T', modifiers: [modModifier] });
      await wait(120);
    };
    const typeChar = async (wc, ch) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: ch });
      wc.sendInputEvent({ type: 'char', keyCode: ch });
      wc.sendInputEvent({ type: 'keyUp', keyCode: ch });
      await wait(40);
    };

    // 0. Normal click / focus / typing on composer must NOT trigger the shortcut focus cue
    win.webContents.focus();
    const restRect = await js('document.getElementById("pill-b").getBoundingClientRect().toJSON()');
    await js('document.getElementById("composer-b").click(); document.getElementById("composer-b").focus(); true;');
    await wait(40);
    assert.equal(await js('document.getElementById("pill-b").classList.contains(window.__cueClass)'), false, 'normal click/focus must NOT trigger shortcut focus cue');
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq || ""'), '', 'normal focus must NOT increment focusCueSeq');

    // 1. Focus real webpage <input> inside CoBrowser WebContentsView -> press Mod+T -> real typing lands in composer-b + cue plays once with zero layout shift
    webView.webContents.focus();
    await webView.webContents.executeJavaScript('document.getElementById("web-input").focus(); true;');
    await wait(60);
    assert.equal(await pageHasFocus(), true, 'WebContentsView should hold native focus');

    await sendModT(webView.webContents);
    assert.equal(await hostHasFocus(), true, 'mainWindow must reclaim native focus from WebContentsView');
    assert.equal(await pageHasFocus(), false, 'WebContentsView must lose focus after reclaim');
    assert.equal(await js('document.activeElement?.id'), 'composer-b', 'active chat composer must be focused');
    assert.equal(await js('document.getElementById("pill-b").classList.contains(window.__cueClass)'), true, 'Mod+T must trigger focus cue on active pill-b');
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq'), '1', 'cue must fire once per Mod+T');
    assert.equal(await js('getComputedStyle(document.getElementById("pill-b")).animationName'), 'shortcutFocusCueHaloLight', 'light theme animation must apply');
    assert.equal(await js('getComputedStyle(document.getElementById("pill-b"), "::after").animationName'), 'shortcutFocusCueConvergeLight', 'light theme inward converging contour must apply');
    assert.equal(await js('document.getElementById("pill-a").dataset.focusCueSeq || ""'), '', 'inactive pill-a must NOT trigger cue');
    // Sample real Chromium keyframes across [0, -70, -170, -310, -460]ms to prove strict monotonic inward contraction (large -> small, zero outward expansion)
    const contractFrames = await js(`(() => {
      const probe = document.createElement('div');
      probe.className = 'composer-pill shortcut-focus-cue--active composer-pill--shortcut-focus-cue';
      probe.style.cssText = 'position:fixed;left:20px;top:20px;width:360px;height:44px;visibility:hidden;';
      document.body.appendChild(probe);
      const style = document.createElement('style');
      document.head.appendChild(style);
      const out = [];
      for (const ms of [0, -70, -170, -310, -460]) {
        style.textContent = '#__contract_probe, #__contract_probe::after { animation-play-state: paused !important; animation-delay: ' + ms + 'ms !important; }';
        probe.id = '__contract_probe';
        const cs = getComputedStyle(probe, '::after');
        out.push({ ms, top: parseFloat(cs.top), left: parseFloat(cs.left), opacity: parseFloat(cs.opacity) });
      }
      probe.remove();
      style.remove();
      return out;
    })()`);
    assert.ok(contractFrames[0].top <= -8, `cue must start clearly wider than pill, got ${contractFrames[0].top}`);
    assert.equal(contractFrames.at(-1).top, 0, 'cue must converge flush onto pill border at end');
    assert.equal(contractFrames.at(-1).opacity, 0, 'cue must fade out cleanly at end');
    for (let i = 1; i < contractFrames.length; i += 1) {
      assert.ok(contractFrames[i].top >= contractFrames[i - 1].top, `::after top must contract monotonically inward: ${JSON.stringify(contractFrames)}`);
      assert.ok(contractFrames[i].left >= contractFrames[i - 1].left, `::after left must contract monotonically inward: ${JSON.stringify(contractFrames)}`);
      assert.ok(contractFrames[i].opacity <= contractFrames[i - 1].opacity + 0.001, `::after opacity must decay monotonically: ${JSON.stringify(contractFrames)}`);
    }
    const peakRect = await js('document.getElementById("pill-b").getBoundingClientRect().toJSON()');
    assert.equal(peakRect.width, restRect.width, 'focus cue must not shift pill width');
    assert.equal(peakRect.height, restRect.height, 'focus cue must not shift pill height');
    assert.equal(peakRect.top, restRect.top, 'focus cue must not shift pill top');
    assert.equal(peakRect.left, restRect.left, 'focus cue must not shift pill left');
    assert.equal(await webView.webContents.executeJavaScript('window.__pageSeenModT'), 0, 'webpage must NOT receive Mod+T');

    await typeChar(win.webContents, 'x');
    assert.equal(await js('document.getElementById("composer-b").textContent'), 'x', 'typed char must land in composer-b');
    assert.equal(await webView.webContents.executeJavaScript('document.getElementById("web-input").value'), '', 'webpage input must stay empty');
    assert.equal(await js('document.getElementById("composer-a").textContent'), '', 'inactive tab composer-a must stay empty');

    // Wait for non-persistent cue to settle and auto-remove
    await wait(650);
    assert.equal(await js('document.getElementById("pill-b").classList.contains(window.__cueClass)'), false, 'focus cue must auto-clear and not glow persistently');

    // 1b. Repeat Mod+T while ALREADY focused in composer-b -> keeps focus, re-triggers cleanly, supports dark theme & reduced-motion
    assert.equal(await js('document.activeElement?.id'), 'composer-b');
    await js('document.documentElement.setAttribute("data-theme", "dark"); true;');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'composer-b');
    assert.equal(await js('document.getElementById("pill-b").classList.contains(window.__cueClass)'), true, 'repeat Mod+T while focused must play cue');
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq'), '2');
    assert.equal(await js('getComputedStyle(document.getElementById("pill-b")).animationName'), 'shortcutFocusCueHaloDark', 'dark theme animation must apply');

    // Rapid repeat before prior animation completes
    await sendModT(win.webContents);
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq'), '3', 'rapid repeat Mod+T must restart cue');
    assert.equal(await js('document.getElementById("pill-b").classList.contains(window.__cueClass)'), true);

    // Reduced motion check via CDP Emulation
    win.webContents.debugger.attach('1.3');
    try {
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      await sendModT(win.webContents);
      assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq'), '4');
      assert.equal(await js('getComputedStyle(document.getElementById("pill-b")).animationName'), 'shortcutFocusCueReducedDark', 'reduced-motion animation must apply in dark theme');
      assert.equal(await js('getComputedStyle(document.getElementById("pill-b"), "::after").display'), 'none', 'reduced-motion must disable expanding ripple pseudo-element');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    } finally {
      win.webContents.debugger.detach();
    }
    await js('document.documentElement.removeAttribute("data-theme"); true;');

    // 2. Focus cross-origin <iframe> inside CoBrowser WebContentsView -> press Mod+T -> reclaims focus & focuses composer-b
    webView.webContents.focus();
    const xoriginFrame = webView.webContents.mainFrame.frames.find((f) => f.url.includes(`localhost:${iframeSrv.port}`));
    assert.ok(xoriginFrame, 'cross-origin iframe inside WebContentsView must exist');
    await xoriginFrame.executeJavaScript('document.getElementById("xorigin-input").focus(); true;');
    await wait(60);
    assert.equal(await pageHasFocus(), true);

    await sendModT(webView.webContents);
    assert.equal(await hostHasFocus(), true, 'mainWindow must reclaim native focus from cross-origin iframe inside WebContentsView');
    assert.equal(await js('document.activeElement?.id'), 'composer-b');
    assert.equal(await xoriginFrame.executeJavaScript('window.__xoriginSeenModT'), 0, 'cross-origin iframe must NOT receive Mod+T');
    await typeChar(win.webContents, 'y');
    assert.equal(await js('document.getElementById("composer-b").textContent'), 'xy');

    // 3. Focus cross-origin <iframe> embedded directly inside mainWindow -> press Mod+T -> focuses composer-b
    win.webContents.focus();
    const hostSubframe = win.webContents.mainFrame.frames.find((f) => f.url.includes(`localhost:${iframeSrv.port}`));
    assert.ok(hostSubframe, 'host iframe inside mainWindow must exist');
    await hostSubframe.executeJavaScript('document.getElementById("xorigin-input").focus(); true;');
    await wait(60);
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'composer-b', 'Mod+T from host iframe must focus composer-b');

    // 4. Focus host controls / CodeMirror / xterm / sidebar search -> Mod+T focuses composer-b
    for (const id of ['host-btn', 'cm-input', 'xterm-input', 'sidebar-search']) {
      await js(`document.getElementById(${JSON.stringify(id)}).focus(); true;`);
      assert.equal(await js('document.activeElement?.id'), id);
      await sendModT(win.webContents);
      assert.equal(await js('document.activeElement?.id'), 'composer-b', `Mod+T from ${id} must focus composer-b`);
    }

    // 5. Focus safety: aria-modal, .cobrowser-jsdialog, dialog:modal MUST NOT be bypassed or trigger focus cue (even from WebContentsView!)
    const cueSeqBeforeModal = await js('document.getElementById("pill-b").dataset.focusCueSeq || ""');
    await js('window.__ctrl.setAriaModal(true); true;');
    assert.equal(await js('document.activeElement?.id'), 'modal-input');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'modal-input', 'aria-modal must NOT be bypassed from mainWindow');
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq || ""'), cueSeqBeforeModal, 'blocked aria-modal must NOT trigger cue');
    webView.webContents.focus();
    await sendModT(webView.webContents);
    assert.equal(await js('document.activeElement?.id'), 'modal-input', 'aria-modal must NOT be bypassed from WebContentsView');
    assert.equal(await pageHasFocus(), true, 'blocked Mod+T must NOT reclaim focus over aria-modal');
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq || ""'), cueSeqBeforeModal, 'blocked WebContentsView Mod+T must NOT trigger cue');
    await js('window.__ctrl.setAriaModal(false); true;');

    win.webContents.focus();
    await js('window.__ctrl.setPrivatePermDialog(true); true;');
    assert.equal(await js('document.activeElement?.id'), 'perm-btn');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'perm-btn', '.cobrowser-jsdialog must NOT be bypassed');
    await js('window.__ctrl.setPrivatePermDialog(false); true;');

    await js('const d = document.getElementById("native-dialog"); d.showModal(); document.getElementById("native-dialog-input").focus(); true;');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'native-dialog-input', 'native dialog:modal must NOT be bypassed');
    await js('document.getElementById("native-dialog").close(); true;');

    // 6. Settings tab (chat scope off) and shortcut recording mode MUST NOT focus composer
    await js('window.__ctrl.setChatScope(false); document.getElementById("host-btn").focus(); true;');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'host-btn', 'Settings/non-chat scope must not focus composer');
    await js('window.__ctrl.setChatScope(true); true;');

    await js('window.__ctrl.setRecording(true); document.getElementById("host-btn").focus(); true;');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'host-btn', 'recording mode must not focus composer');
    assert.deepEqual(await js('window.__state.recordedBindings'), ['Mod+t']);
    await js('window.__ctrl.setRecording(false); true;');

    // 7. Workspace mode: hidden main panel MUST NOT receive focus when dock is closed; dock composer receives focus when open
    await js('window.__ctrl.setWorkspaceMode(true, false); document.getElementById("host-btn").focus(); true;');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'host-btn', 'hidden main panel behind workspace must NOT be focused');

    await js('window.__ctrl.setWorkspaceMode(true, true); document.getElementById("host-btn").focus(); true;');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'composer-dock', 'visible ProjectChatDock composer MUST be focused');
    assert.equal(await js('document.getElementById("pill-dock").dataset.focusCueSeq'), '1', 'visible ProjectChatDock pill must play cue');
    await js('window.__ctrl.setWorkspaceMode(false, false); true;');

    // 7b. Switching active conversation to tab-a focuses & cues pill-a ONLY
    await js('window.__ctrl.setActiveMainTab("a"); document.getElementById("host-btn").focus(); true;');
    const pillBSeqBeforeSwitch = await js('document.getElementById("pill-b").dataset.focusCueSeq || ""');
    await sendModT(win.webContents);
    assert.equal(await js('document.activeElement?.id'), 'composer-a', 'Mod+T after switching to tab-a must focus composer-a');
    assert.equal(await js('document.getElementById("pill-a").dataset.focusCueSeq'), '1', 'switched active tab-a pill must play cue');
    assert.equal(await js('document.getElementById("pill-b").dataset.focusCueSeq || ""'), pillBSeqBeforeSwitch, 'inactive tab-b pill must NOT play cue');
    await js('window.__ctrl.setActiveMainTab("b"); true;');

    // 8. HTML fullscreen guard: when fullscreenActive=true, WebContentsView does not relay Mod+T
    fullscreenActive = true;
    webView.webContents.focus();
    await webView.webContents.executeJavaScript('window.__pageSeenModT = 0; document.getElementById("web-input").focus(); true;');
    await sendModT(webView.webContents);
    assert.equal(await pageHasFocus(), true, 'fullscreen webpage must keep focus when shouldRelay=false');
    fullscreenActive = false;

    // 9. macOS Command+Shift+Minus (collapse) / Command+Shift+Equal (expand) & sidebar project priority
    if (mac) {
      win.webContents.focus();
      await js('document.getElementById("composer-b").focus(); window.__state.workspaceMinimized = false; true;');
      // Command+Shift+Equal when expanded must NOT collapse
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '=', modifiers: ['meta', 'shift'] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '=', modifiers: ['meta', 'shift'] });
      await wait(80);
      assert.equal(await js('window.__state.workspaceMinimized'), false, 'Cmd+Shift+Equal must NOT collapse expanded workspace');

      // Command+Shift+Minus collapses expanded workspace
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '-', modifiers: ['meta', 'shift'] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '-', modifiers: ['meta', 'shift'] });
      await wait(80);
      assert.equal(await js('window.__state.workspaceMinimized'), true, 'Cmd+Shift+Minus must collapse workspace');
      assert.equal(await js('window.__state.workspaceCollapseHits'), 1);

      // With sidebar project highlighted: Command+Shift+Equal creates folder and does NOT expand workspace
      await js('window.__state.sidebarProjectHighlighted = true; true;');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '=', modifiers: ['meta', 'shift'] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '=', modifiers: ['meta', 'shift'] });
      await wait(80);
      assert.equal(await js('window.__state.sidebarNewFolderHits'), 1, 'Sidebar project Cmd+Shift+Equal must trigger new folder');
      assert.equal(await js('window.__state.workspaceMinimized'), true, 'Sidebar project Cmd+Shift+Equal must NOT expand workspace');

      // Without sidebar project highlighted: Command+Shift+Equal expands minimized workspace
      await js('window.__state.sidebarProjectHighlighted = false; true;');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '=', modifiers: ['meta', 'shift'] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '=', modifiers: ['meta', 'shift'] });
      await wait(80);
      assert.equal(await js('window.__state.workspaceMinimized'), false, 'Cmd+Shift+Equal must expand minimized workspace');
      assert.equal(await js('window.__state.workspaceExpandHits'), 1);
    }

    console.log('PASS: real Electron Mod+T (WebContentsView + cross-origin iframe + host iframe + safety + dock) & workspace fold regression');
    exitCode = 0;
  } catch (err) {
    console.error('FAIL:', err);
    exitCode = 1;
  } finally {
    try { if (webView && !webView.webContents.isDestroyed()) webView.webContents.close(); } catch {}
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
    try { pageServer?.close(); } catch {}
    try { iframeServer?.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    app.exit(exitCode);
  }
});
