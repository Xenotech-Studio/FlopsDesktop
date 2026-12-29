'use strict';

const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-tab-preview-probe-${crypto.randomUUID().slice(0, 8)}-`));
app.setPath('userData', path.join(probeDir, 'user-data'));
app.disableHardwareAcceleration();

let exitCode = 1;
const watchdog = setTimeout(() => {
  console.error('ELECTRON_TAB_PREVIEW_TIMEOUT');
  app.exit(2);
}, 45000);
watchdog.unref();

process.on('uncaughtException', (err) => {
  console.error(err);
  app.exit(1);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanupProbeDir() {
  try {
    fs.rmSync(probeDir, { recursive: true, force: true });
  } catch {}
}

async function run() {
  const { registerNativeWorkspaceKeys } = require('../main/nativeWorkspaceKeys');
  let win = null;
  const nativeKeys = registerNativeWorkspaceKeys({
    app,
    getMainWindow: () => win,
  });

  if (process.platform === 'darwin') {
    assert.equal(nativeKeys.available, true, 'native mac-workspace-keys addon must load on darwin');
  }

  win = new BrowserWindow({
    show: false,
    width: 900,
    height: 600,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  nativeKeys.attach(win);

  const htmlPath = path.join(probeDir, 'tab-preview.html');
  fs.writeFileSync(
    htmlPath,
    `<!doctype html>
    <html>
      <meta charset="utf-8" />
      <body>
        <div id="root" class="chat-tab-layout">
          <div class="conversation-tabs">
            <button class="conversation-tab is-active" data-tab-id="A">A</button>
            <button class="conversation-tab" data-tab-id="B">B</button>
            <button class="conversation-tab" data-tab-id="C">C</button>
            <button class="conversation-tab" data-tab-id="D">D</button>
            <button class="conversation-tab" data-tab-id="E">E</button>
            <button class="conversation-tab" data-tab-id="F">F</button>
            <button class="conversation-tab" data-tab-id="G">G</button>
          </div>
          <textarea id="editor">hello world</textarea>
        </div>
      </body>
    </html>`,
  );

  await win.loadFile(htmlPath);

  const previewModuleUrl = pathToFileURL(path.resolve(__dirname, '../src/lib/commandWheelTabPreview.mjs')).href;
  const shortcutsModuleUrl = pathToFileURL(path.resolve(__dirname, '../main/shortcuts.mjs')).href;

  // Install renderer harness with real Chromium timers and real dispatcher capture order.
  await win.webContents.executeJavaScript(`(async () => {
    const previewMod = await import(${JSON.stringify(previewModuleUrl)});
    const shortcutsMod = await import(${JSON.stringify(shortcutsModuleUrl)});

    window.__tabProbe = {
      mount({ mac, bindings = null, activeKey = 'A', repeatDelayMs = 200, repeatIntervalMs = 70 }) {
        if (window.__tabProbe._cleanup) window.__tabProbe._cleanup();
        const root = document.getElementById('root');
        const keys = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
        const activeBindings = bindings || {
          'chat.tab.previous': 'Nav+ArrowLeft',
          'chat.tab.next': 'Nav+ArrowRight',
        };
        const getBinding = (id) => activeBindings[id] ?? shortcutsMod.defaultBindingFor(shortcutsMod.actions.find((a) => a.id === id) || {}, mac) ?? '';

        let currentActive = activeKey;
        let blocked = false;
        const previews = [];
        const commits = [];
        let highlightedEl = null;

        const d = shortcutsMod.createDispatcher({ mac, getBinding });
        const releaseScope = d.pushScope('chat');
        const onHostKey = (e) => {
          if (!blocked) d.dispatch(e);
        };
        window.addEventListener('keydown', onHostKey, true);

        const isStepEvent = (event) => {
          const raw = shortcutsMod.eventBinding(event, mac);
          if (!raw) return false;
          let stroke = '';
          try { stroke = shortcutsMod.canonical(raw, mac); } catch { return false; }
          return ['chat.tab.previous', 'chat.tab.next'].some((id) => {
            const b = getBinding(id);
            if (!b || b.trim().split(/\\s+/).length !== 1) return false;
            try { return shortcutsMod.canonical(b, mac) === stroke; } catch { return false; }
          });
        };

        const ctrl = previewMod.createConversationTabPreview({
          view: window,
          mac,
          enableWheel: mac,
          enableKeyboardRepeat: true,
          repeatDelayMs,
          repeatIntervalMs,
          read: () => (blocked ? null : { activeKey: currentActive, items: keys.map((key) => ({ key })), root }),
          isStepEvent,
          preview: (item) => {
            previews.push({ key: item?.key ?? null, at: performance.now() });
            highlightedEl?.removeAttribute('data-trackpad-preview');
            highlightedEl = item ? document.querySelector('.conversation-tabs [data-tab-id="' + item.key + '"]') : null;
            if (highlightedEl) highlightedEl.setAttribute('data-trackpad-preview', '');
          },
          commit: (item) => {
            commits.push(item.key);
            currentActive = item.key;
            document.querySelectorAll('.conversation-tab').forEach((el) => {
              el.classList.toggle('is-active', el.getAttribute('data-tab-id') === item.key);
            });
          },
        });

        const unregPrev = d.register('chat.tab.previous', (e) => ctrl.stepByKeyboard(-1, e, { binding: getBinding('chat.tab.previous') }));
        const unregNext = d.register('chat.tab.next', (e) => ctrl.stepByKeyboard(1, e, { binding: getBinding('chat.tab.next') }));

        window.__tabProbe.state = () => ({
          active: currentActive,
          highlighted: document.querySelector('[data-trackpad-preview]')?.getAttribute('data-tab-id') ?? null,
          previews: previews.map((p) => p.key),
          previewCount: previews.length,
          commits: [...commits],
          editorSelectionStart: document.getElementById('editor').selectionStart,
        });
        window.__tabProbe.setBlocked = (v) => { blocked = !!v; };
        window.__tabProbe.triggerBlur = () => window.dispatchEvent(new Event('blur'));
        window.__tabProbe.dispose = () => ctrl.dispose();
        window.__tabProbe._cleanup = () => {
          unregPrev();
          unregNext();
          ctrl.dispose();
          window.removeEventListener('keydown', onHostKey, true);
          releaseScope();
          window.__tabProbe._cleanup = null;
        };
      },
    };
  })()`);

  const sendKey = (type, keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type, keyCode, modifiers });
  };
  const readState = () => win.webContents.executeJavaScript('window.__tabProbe.state()');

  async function verifyPlatformProfile({ label, mac, bindings, modName, modKeyCode }) {
    await win.webContents.executeJavaScript(
      `window.__tabProbe.mount(${JSON.stringify({ mac, bindings, activeKey: 'A', repeatDelayMs: 200, repeatIntervalMs: 70 })})`,
    );

    // 1. Plain editor arrow navigation must NOT be hijacked
    await win.webContents.executeJavaScript(`(() => {
      const ed = document.getElementById('editor');
      ed.focus();
      ed.setSelectionRange(5, 5);
    })()`);
    sendKey('keyDown', 'Left', []);
    sendKey('keyUp', 'Left', []);
    await sleep(40);
    let st = await readState();
    assert.equal(st.highlighted, null, `${label}: plain Left must not activate preview`);
    assert.equal(st.editorSelectionStart, 4, `${label}: plain Left must keep native textarea caret movement`);

    // 2. Quick tap & pre-delay release: moves strictly 1 tab (A -> B), stops before delay, commits B on modifier release
    sendKey('keyDown', modKeyCode, [modName]);
    sendKey('keyDown', 'Right', [modName]);
    await sleep(90); // < 200ms startup delay
    st = await readState();
    assert.equal(st.highlighted, 'B', `${label}: initial tap must virtual-select B`);
    assert.deepEqual(st.commits, [], `${label}: must not commit while modifier held`);
    sendKey('keyUp', 'Right', [modName]);
    await sleep(260); // well past startup delay
    st = await readState();
    assert.equal(st.highlighted, 'B', `${label}: pre-delay release must not repeat`);
    sendKey('keyUp', modKeyCode, []);
    await sleep(40);
    st = await readState();
    assert.deepEqual(st.commits, ['B'], `${label}: modifier release commits B once`);
    assert.equal(st.active, 'B');
    assert.equal(st.highlighted, null);

    // 3. Long press repeat + OS autoRepeat defense + keyUp immediate stop
    sendKey('keyDown', modKeyCode, [modName]);
    sendKey('keyDown', 'Right', [modName]); // B -> C
    await sleep(60);
    // Inject OS autoRepeat bursts: must NOT double-trigger
    for (let i = 0; i < 4; i++) {
      sendKey('keyDown', 'Right', [modName, 'isAutoRepeat']);
    }
    await sleep(60);
    st = await readState();
    assert.equal(st.highlighted, 'C', `${label}: OS autoRepeat before delay must not over-step`);

    // Wait past delay (200ms) + ~2 intervals (140ms) -> should advance multiple tabs cleanly
    await sleep(280);
    sendKey('keyUp', 'Right', [modName]);
    await sleep(30);
    const stoppedAt = (await readState()).highlighted;
    assert.ok(['D', 'E', 'F', 'G'].includes(stoppedAt), `${label}: long press must advance past C, got ${stoppedAt}`);
    // Verify immediate stop after keyUp (no further stepping)
    await sleep(240);
    st = await readState();
    assert.equal(st.highlighted, stoppedAt, `${label}: keyUp must stop repeat immediately with zero overshoot`);
    assert.deepEqual(st.commits, ['B'], `${label}: still virtual-selected until modifier release`);

    // 4. Boundary clamping at right edge G
    sendKey('keyDown', 'Right', [modName]);
    await sleep(480);
    st = await readState();
    assert.equal(st.highlighted, 'G', `${label}: long press must clamp cleanly at rightmost tab G`);
    const countAtEdge = st.previewCount;
    await sleep(180);
    st = await readState();
    assert.equal(st.highlighted, 'G');
    assert.equal(st.previewCount, countAtEdge, `${label}: must stop timer at boundary without redundant previews`);

    // 5. Dual direction stability: while holding Right, press Left -> moves left without jitter; release Left -> stops immediately
    sendKey('keyDown', 'Left', [modName]); // G -> F
    await sleep(40);
    sendKey('keyDown', 'Right', [modName, 'isAutoRepeat']);
    sendKey('keyDown', 'Left', [modName, 'isAutoRepeat']);
    await sleep(250); // past 200ms delay -> advances further left (<= E)
    st = await readState();
    assert.ok(['A', 'B', 'C', 'D', 'E'].includes(st.highlighted), `${label}: dual-hold switching to Left must advance left cleanly, got ${st.highlighted}`);
    const afterDualLeft = st.highlighted;
    sendKey('keyUp', 'Left', [modName]);
    await sleep(220);
    st = await readState();
    assert.equal(st.highlighted, afterDualLeft, `${label}: releasing active Left while Right held must stop immediately without snapping back`);
    sendKey('keyUp', 'Right', [modName]);

    // Release modifier -> commits once
    sendKey('keyUp', modKeyCode, []);
    await sleep(40);
    st = await readState();
    assert.equal(st.highlighted, null);
    assert.equal(st.active, afterDualLeft);

    // 6. Modifier release while arrow still held -> stops immediately and commits once
    sendKey('keyDown', modKeyCode, [modName]);
    sendKey('keyDown', 'Right', [modName]);
    await sleep(240);
    const beforeModUp = (await readState()).highlighted;
    sendKey('keyUp', modKeyCode, []);
    await sleep(220);
    st = await readState();
    assert.equal(st.highlighted, null, `${label}: modifier release clears preview`);
    assert.equal(st.active, beforeModUp, `${label}: modifier release commits candidate once`);
    sendKey('keyUp', 'Right', []);

    // 7. Blur cancels hold-repeat immediately without committing
    const activeBeforeBlur = (await readState()).active;
    const commitsBeforeBlur = (await readState()).commits.length;
    sendKey('keyDown', modKeyCode, [modName]);
    sendKey('keyDown', 'Left', [modName]);
    await sleep(100);
    assert.notEqual((await readState()).highlighted, null);
    await win.webContents.executeJavaScript('window.__tabProbe.triggerBlur()');
    await sleep(300);
    st = await readState();
    assert.equal(st.highlighted, null, `${label}: blur must clear highlight and stop repeat`);
    sendKey('keyUp', modKeyCode, []);
    sendKey('keyUp', 'Left', []);
    await sleep(40);
    st = await readState();
    assert.equal(st.active, activeBeforeBlur, `${label}: blur must not commit`);
    assert.equal(st.commits.length, commitsBeforeBlur);

    // 8. Unmount / dispose stops timers cleanly
    sendKey('keyDown', modKeyCode, [modName]);
    sendKey('keyDown', 'Left', [modName]);
    await sleep(80);
    await win.webContents.executeJavaScript('window.__tabProbe.dispose()');
    await sleep(300);
    st = await readState();
    assert.equal(st.highlighted, null, `${label}: dispose must clear highlight and stop repeat`);
    assert.equal(st.commits.length, commitsBeforeBlur, `${label}: dispose must not commit`);
    sendKey('keyUp', modKeyCode, []);
    sendKey('keyUp', 'Left', []);
  }

  await verifyPlatformProfile({
    label: 'macOS Command+Arrows',
    mac: true,
    bindings: null,
    modName: 'meta',
    modKeyCode: 'Meta',
  });
  await verifyPlatformProfile({
    label: 'Windows default Alt+Arrows',
    mac: false,
    bindings: null,
    modName: 'alt',
    modKeyCode: 'Alt',
  });
  await verifyPlatformProfile({
    label: 'Windows custom Control+Arrows',
    mac: false,
    bindings: { 'chat.tab.previous': 'Mod+ArrowLeft', 'chat.tab.next': 'Mod+ArrowRight' },
    modName: 'control',
    modKeyCode: 'Control',
  });

  nativeKeys.stop();
  win.destroy();
  exitCode = 0;
  console.log('ELECTRON_TAB_PREVIEW_HOLD_REPEAT_PASSED');
}

app.whenReady()
  .then(run)
  .catch((err) => {
    console.error(err);
    exitCode = 1;
  })
  .finally(() => {
    clearTimeout(watchdog);
    cleanupProbeDir();
    app.exit(exitCode);
  });
