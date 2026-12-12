// Run with: ./node_modules/.bin/electron scripts/test-workspace-status-capsule-electron.cjs --user-data-dir=/tmp/flops-probe-<uuid> [--screenshot-dir=<dir>]
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const webpack = require('webpack');
const { app, BrowserWindow } = require('electron');

const profile = process.argv.find(arg => arg.startsWith('--user-data-dir='))?.slice(16);
if (!profile) throw new Error('An isolated --user-data-dir is required');
const screenshotDir = process.argv.find(arg => arg.startsWith('--screenshot-dir='))?.slice(17) || '';
app.setPath('userData', profile);

const deadline = setTimeout(() => {
  console.error('Isolated Electron capsule test timed out');
  app.exit(1);
}, 45000);
deadline.unref();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function bundleFixture() {
  const output = path.join(profile, 'fixture');
  await new Promise((resolve, reject) => webpack({
    context: path.resolve(__dirname, '..'),
    mode: 'production',
    optimization: { minimize: false },
    entry: './scripts/fixtures/workspace-status-capsule-renderer.jsx',
    output: { path: output, filename: 'renderer.js' },
    resolve: { extensions: ['.js', '.jsx', '.json'] },
    module: {
      rules: [
        {
          test: /\.(js|jsx)$/,
          exclude: /node_modules/,
          use: {
            loader: 'babel-loader',
            options: { presets: [['@babel/preset-react', { runtime: 'automatic' }]] },
          },
        },
        { test: /\.css$/, use: ['style-loader', 'css-loader'] },
      ],
    },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error || new Error(stats.toString('errors-only')));
    else resolve();
  }));
  return readFileSync(path.join(output, 'renderer.js'), 'utf8');
}

async function moveMouse(win, x, y) {
  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
  await sleep(180);
}

async function clickAt(win, x, y) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: rx, y: ry });
  await sleep(30);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: rx, y: ry, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: rx, y: ry, button: 'left', clickCount: 1 });
  await sleep(80);
}

async function sendKey(win, keyCode, modifiers = []) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (keyCode === 'Return' || keyCode === 'Enter') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
  } else if (keyCode === 'Space') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: ' ', modifiers });
  }
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(60);
}

async function saveShot(win, name) {
  if (!screenshotDir) return;
  mkdirSync(screenshotDir, { recursive: true });
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 520, height: 150 });
  writeFileSync(path.join(screenshotDir, `${name}.png`), img.toPNG());
}

app.whenReady().then(async () => {
  const bundle = await bundleFixture();
  const win = new BrowserWindow({
    width: 520,
    height: 180,
    show: true,
    useContentSize: true,
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  });

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`
    <!doctype html>
    <html>
      <head><meta charset="utf-8"><style>html, body { margin: 0; padding: 0; overflow: hidden; }</style></head>
      <body><div id="root"></div></body>
    </html>
  `));

  const run = script => win.webContents.executeJavaScript(script, true);
  const bundleError = await run(`(() => { try { ${bundle} } catch (e) { return e.stack; } return null; })()`);
  assert.equal(bundleError, null, bundleError || 'bundle failed');
  await sleep(250);

  const initialTabsSnapshot = await run('JSON.stringify(window.__capsuleHarness.getState().openTabs)');

  // Helper to measure geometry and computed colors of all capsule controls.
  const inspectCapsule = () => run(`(() => {
    const capsule = document.querySelector('.conversation-status-capsule--workspace');
    if (!capsule) return null;
    const restoreBtn = capsule.querySelector('.conversation-status-capsule__restore');
    const arrowSvg = restoreBtn?.querySelector('svg');
    const modeBtns = Array.from(capsule.querySelectorAll('.conversation-status-capsule__mode-btn'));
    const rectOf = el => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    };
    return {
      capsuleRect: rectOf(capsule),
      capsuleColor: getComputedStyle(capsule).color,
      capsuleBg: getComputedStyle(capsule).backgroundColor,
      capsuleOutline: getComputedStyle(capsule).outlineStyle,
      restoreRect: rectOf(restoreBtn),
      arrowColor: getComputedStyle(arrowSvg).color,
      arrowRect: rectOf(arrowSvg),
      nestedButtons: capsule.querySelectorAll('button button').length,
      badgeCollisionButtons: capsule.querySelectorAll('button[data-workspace-mode]').length,
      modes: modeBtns.map(btn => {
        const svg = btn.querySelector('svg');
        const style = getComputedStyle(btn);
        return {
          mode: btn.dataset.statusWorkspaceMode,
          title: btn.title,
          ariaLabel: btn.getAttribute('aria-label'),
          rect: rectOf(btn),
          svgRect: rectOf(svg),
          color: getComputedStyle(svg).color,
          bg: style.backgroundColor,
          borderTopWidth: style.borderTopWidth,
          outlineStyle: style.outlineStyle,
          focused: document.activeElement === btn,
        };
      }),
    };
  })()`);

  // ── 1. Dark & Light theme rest + hover color parity with left arrow ──────────
  for (const theme of ['dark', 'light']) {
    await run(`window.__capsuleHarness.setTheme(${JSON.stringify(theme)})`);
    await sleep(120);
    await moveMouse(win, 5, 5);

    const rest = await inspectCapsule();
    assert.ok(rest, `capsule must render in ${theme}`);
    assert.equal(rest.nestedButtons, 0, 'must not nest button inside button');
    assert.equal(rest.badgeCollisionButtons, 0, 'must not use data-workspace-mode that collides with workspaceTabBadges');
    assert.deepEqual(rest.modes.map(m => m.mode), ['coplanner', 'cowriter', 'cocoder', 'cobrowser']);

    // No overlapping hit boxes between restore and mode buttons or between adjacent mode buttons.
    assert.ok(rest.restoreRect.right < rest.modes[0].rect.left, 'restore button must not overlap first mode button');
    for (let i = 1; i < rest.modes.length; i++) {
      assert.ok(rest.modes[i - 1].rect.right < rest.modes[i].rect.left, 'adjacent mode hit boxes must not overlap');
    }

    // At rest, every mode icon is dimmer (different) from the left arrow.
    for (const m of rest.modes) {
      assert.notEqual(m.color, rest.arrowColor, `${theme} rest ${m.mode} should be dimmer than arrow`);
      assert.equal(m.bg, 'rgba(0, 0, 0, 0)', 'mode button should have no added background');
      assert.equal(m.borderTopWidth, '0px', 'mode button should have no added border');
    }
    await saveShot(win, `${theme}-rest`);

    // Hover each mode icon individually: ONLY that icon matches arrowColor!
    for (const targetMode of ['coplanner', 'cowriter', 'cocoder', 'cobrowser']) {
      const targetInfo = rest.modes.find(m => m.mode === targetMode);
      await moveMouse(win, targetInfo.rect.cx, targetInfo.rect.cy);
      const hovered = await inspectCapsule();
      for (const m of hovered.modes) {
        if (m.mode === targetMode) {
          assert.equal(m.color, hovered.arrowColor, `${theme} hovered ${targetMode} must match left arrow color`);
          assert.equal(m.bg, 'rgba(0, 0, 0, 0)', `${theme} hovered ${targetMode} must not add a background fill`);
          assert.equal(m.borderTopWidth, '0px', `${theme} hovered ${targetMode} must not add a border`);
        } else {
          assert.notEqual(m.color, hovered.arrowColor, `${theme} non-hovered ${m.mode} must stay dimmed while hovering ${targetMode}`);
        }
      }
      if (targetMode === 'cocoder' || (theme === 'dark' && targetMode === 'cobrowser')) {
        await saveShot(win, `${theme}-hover-${targetMode}`);
      }
    }

    // Hover left arrow: none of the mode icons should brighten.
    await moveMouse(win, rest.restoreRect.cx, rest.restoreRect.cy);
    const arrowHover = await inspectCapsule();
    for (const m of arrowHover.modes) {
      assert.notEqual(m.color, arrowHover.arrowColor, `${theme} hovering left arrow must not brighten ${m.mode}`);
    }
  }

  // Return to dark mode for interaction checks
  await run(`window.__capsuleHarness.setTheme('dark')`);
  await sleep(100);

  // ── 2. Click each open mode icon directly (no parent restore overwrite) ──────
  for (const [retained, clicked] of [
    ['cowriter', 'coplanner'],
    ['coplanner', 'cocoder'],
    ['cocoder', 'cobrowser'],
    ['cobrowser', 'cowriter'],
  ]) {
    await run(`window.__capsuleHarness.minimizeWorkspace(${JSON.stringify(retained)}); window.__capsuleHarness.resetLogs();`);
    await sleep(60);
    const info = await inspectCapsule();
    const btn = info.modes.find(m => m.mode === clicked);
    await clickAt(win, btn.rect.cx, btn.rect.cy);
    const state = await run('window.__capsuleHarness.getState()');
    assert.equal(state.workspaceMinimized, false, `clicking ${clicked} must expand workspace`);
    assert.equal(state.chatLayoutMode, clicked, `clicking ${clicked} must open ${clicked}, not retained ${retained}`);
    assert.deepEqual(state.logs, [{ type: 'switch', mode: clicked }], 'must invoke switch exactly once with clicked mode');
    assert.deepEqual(state.patchCalls, [{ layout_mode: clicked, mode_only: true }], 'must persist mode_only patch without touching tabs');
    assert.equal(JSON.stringify(state.openTabs), initialTabsSnapshot, 'must not create/close tabs or alter unexpanded modes');
  }

  // ── 3. Left arrow & remaining capsule areas keep original restore behavior ───
  for (const area of ['arrow', 'right-padding', 'left-padding', 'gap-after-arrow']) {
    await run(`window.__capsuleHarness.minimizeWorkspace('cobrowser'); window.__capsuleHarness.resetLogs();`);
    await sleep(60);
    const info = await inspectCapsule();
    let x, y = info.capsuleRect.cy;
    if (area === 'arrow') x = info.restoreRect.cx;
    else if (area === 'right-padding') x = info.capsuleRect.right - 4;
    else if (area === 'left-padding') x = info.capsuleRect.left + 3;
    else x = (info.restoreRect.right + info.modes[0].rect.left) / 2;
    await clickAt(win, x, y);
    const state = await run('window.__capsuleHarness.getState()');
    assert.equal(state.workspaceMinimized, false, `clicking ${area} must expand workspace`);
    assert.equal(state.chatLayoutMode, 'cobrowser', `clicking ${area} must restore retained cobrowser`);
    assert.deepEqual(state.logs, [{ type: 'switch', mode: 'cobrowser' }], `clicking ${area} must call restore once`);
  }

  // ── 4. Keyboard focusability, Arrow navigation, Enter/Space, modifier passthrough ─
  await run(`window.__capsuleHarness.minimizeWorkspace('cowriter'); window.__capsuleHarness.resetLogs();`);
  await sleep(60);
  await moveMouse(win, 5, 5);
  // Tab to first button (restore)
  await sendKey(win, 'Tab');
  let focusedClass = await run('document.activeElement?.className || ""');
  assert.ok(focusedClass.includes('conversation-status-capsule__restore'), `Tab should focus restore button, got ${focusedClass}`);

  // ArrowRight through all mode buttons
  await sendKey(win, 'Right');
  assert.equal(await run('document.activeElement?.dataset?.statusWorkspaceMode'), 'coplanner');
  await sendKey(win, 'Right');
  assert.equal(await run('document.activeElement?.dataset?.statusWorkspaceMode'), 'cowriter');
  await sendKey(win, 'Right');
  assert.equal(await run('document.activeElement?.dataset?.statusWorkspaceMode'), 'cocoder');
  await sleep(160);
  const focusedInfo = await inspectCapsule();
  const cocoderFocus = focusedInfo.modes.find(m => m.mode === 'cocoder');
  assert.equal(cocoderFocus.focused, true);
  assert.equal(cocoderFocus.color, focusedInfo.arrowColor, 'focus-visible mode icon must brighten to arrow color');
  await saveShot(win, 'dark-focus-cocoder');

  // Modified ArrowRight (Meta+Shift+Right) must NOT be intercepted by capsule arrow handler
  const modifiedPrevented = await run(`(() => {
    const el = document.activeElement;
    const ev = new KeyboardEvent('keydown', { key: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  })()`);
  assert.equal(modifiedPrevented, false, 'Cmd+Shift+ArrowRight must not be consumed by capsule');

  // Home / End + clamp at start
  await sendKey(win, 'End');
  assert.equal(await run('document.activeElement?.dataset?.statusWorkspaceMode'), 'cobrowser');
  await sendKey(win, 'Home');
  assert.ok((await run('document.activeElement?.className || ""')).includes('conversation-status-capsule__restore'));
  await sendKey(win, 'Left');
  assert.ok((await run('document.activeElement?.className || ""')).includes('conversation-status-capsule__restore'), 'ArrowLeft at index 0 must clamp');

  // Navigate to cocoder and activate with Space
  await sendKey(win, 'Right');
  await sendKey(win, 'Right');
  await sendKey(win, 'Right');
  assert.equal(await run('document.activeElement?.dataset?.statusWorkspaceMode'), 'cocoder');
  await sendKey(win, 'Space');
  {
    const state = await run('window.__capsuleHarness.getState()');
    assert.equal(state.workspaceMinimized, false);
    assert.equal(state.chatLayoutMode, 'cocoder');
    assert.deepEqual(state.logs, [{ type: 'switch', mode: 'cocoder' }]);
  }

  // Re-minimize, focus restore button, press Enter -> restores cocoder
  await run(`window.__capsuleHarness.minimizeWorkspace('cocoder'); window.__capsuleHarness.resetLogs();`);
  await sleep(60);
  await run(`document.querySelector('.conversation-status-capsule__restore').focus()`);
  await sendKey(win, 'Return');
  {
    const state = await run('window.__capsuleHarness.getState()');
    assert.equal(state.workspaceMinimized, false);
    assert.equal(state.chatLayoutMode, 'cocoder');
    assert.deepEqual(state.logs, [{ type: 'switch', mode: 'cocoder' }]);
  }

  // ── 5. Rapid switching sequence ─────────────────────────────────────────────
  await run('window.__capsuleHarness.resetLogs()');
  const rapidPlan = [
    ['cowriter', 'coplanner'],
    ['coplanner', 'cocoder'],
    ['cocoder', 'cobrowser'],
    ['cobrowser', 'cowriter'],
    ['cowriter', 'restore'],
  ];
  for (const [retained, action] of rapidPlan) {
    await run(`window.__capsuleHarness.minimizeWorkspace(${JSON.stringify(retained)})`);
    await sleep(25);
    const info = await inspectCapsule();
    if (action === 'restore') {
      await clickAt(win, info.restoreRect.cx, info.restoreRect.cy);
    } else {
      const btn = info.modes.find(m => m.mode === action);
      await clickAt(win, btn.rect.cx, btn.rect.cy);
    }
  }
  {
    const state = await run('window.__capsuleHarness.getState()');
    assert.deepEqual(state.logs.map(l => l.mode), ['coplanner', 'cocoder', 'cobrowser', 'cowriter', 'cowriter']);
    assert.equal(state.chatLayoutMode, 'cowriter');
    assert.equal(state.workspaceMinimized, false);
    assert.equal(JSON.stringify(state.openTabs), initialTabsSnapshot, 'rapid switching must never mutate tabs');
  }

  // ── 6. Overflow, narrow width integrity & horizontal drag suppression ───────
  await run(`window.__capsuleHarness.minimizeWorkspace('cowriter'); window.__capsuleHarness.setNarrowWidth(220); window.__capsuleHarness.setWithTasks(true); window.__capsuleHarness.resetLogs();`);
  await sleep(120);
  const overflowInfo = await run(`(() => {
    const track = document.querySelector('.conversation-status-capsule-track');
    const capsule = document.querySelector('.conversation-status-capsule--workspace');
    const modes = Array.from(capsule.querySelectorAll('.conversation-status-capsule__mode-btn')).map(b => {
      const r = b.querySelector('svg').getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    return {
      trackScrollWidth: track.scrollWidth,
      trackClientWidth: track.clientWidth,
      capsuleWidth: capsule.getBoundingClientRect().width,
      modes,
    };
  })()`);
  assert.ok(overflowInfo.trackScrollWidth > overflowInfo.trackClientWidth, 'narrow track with tasks should overflow horizontally');
  for (const m of overflowInfo.modes) {
    assert.ok(m.width >= 13.5 && m.height >= 13.5, 'mode icons must not squash under overflow');
  }
  await saveShot(win, 'dark-overflow');

  // Horizontal mouse drag starting on a mode icon must scroll track and NOT trigger click!
  const beforeDrag = await inspectCapsule();
  const dragStartX = Math.round(beforeDrag.modes[2].rect.cx);
  const dragY = Math.round(beforeDrag.modes[2].rect.cy);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: dragStartX, y: dragY });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: dragStartX, y: dragY, button: 'left', clickCount: 1 });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: dragStartX - 30, y: dragY });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: dragStartX - 60, y: dragY });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: dragStartX - 60, y: dragY, button: 'left', clickCount: 1 });
  await sleep(100);
  {
    const afterDrag = await run(`({ scrollLeft: document.querySelector('.conversation-status-capsule-track').scrollLeft, state: window.__capsuleHarness.getState() })`);
    assert.ok(afterDrag.scrollLeft > 0, 'dragging from mode icon should scroll track');
    assert.equal(afterDrag.state.workspaceMinimized, true, 'dragging must not trigger mode switch');
    assert.deepEqual(afterDrag.state.logs, [], 'dragging must suppress click');
  }

  // ── 7. Scroll-hidden inert state blocks clicks ──────────────────────────────
  await run(`window.__capsuleHarness.setNarrowWidth(null); window.__capsuleHarness.setWithTasks(false); window.__capsuleHarness.setScrollHidden(true); window.__capsuleHarness.resetLogs();`);
  await sleep(100);
  const hiddenInfo = await inspectCapsule();
  await clickAt(win, hiddenInfo.modes[0].rect.cx, hiddenInfo.modes[0].rect.cy);
  {
    const state = await run('window.__capsuleHarness.getState()');
    assert.equal(state.workspaceMinimized, true, 'inert scroll-hidden capsule must ignore clicks');
    assert.deepEqual(state.logs, []);
  }

  console.log('ALL ELECTRON WORKSPACE STATUS CAPSULE TESTS PASSED');
  win.destroy();
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
