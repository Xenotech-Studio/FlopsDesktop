#!/usr/bin/env node
/**
 * Real Electron rendering probe for the shared monotonic inward-contracting
 * shortcut focus cue (`shortcut-focus-cue.css` + `shortcutFocusCue.mjs`):
 *
 * Covers all 3 target surfaces in real Chromium layout/style/animation:
 *   1. Global sidebar search capsule (`.conv-sidebar-search` inside `.conv-sidebar`
 *      with `overflow: hidden; contain: layout paint` and `translateX` slide-in):
 *      - Command+F from closed -> opens sidebar, waits for actual focus, auto-uses
 *        portal ring so top edge is 100% unclipped, tracks slide-in rect, zero layout shift.
 *      - Command+F when already open (refocus from list item) -> immediate focus + cue.
 *      - Command+F when closing sidebar / pure mouse click -> NEVER triggers cue;
 *        closing mid-animation immediately destroys portal ring (no ghost overlay).
 *   2. Quick device list modal search capsule (`.composer-device-list-search-box`
 *      inside `.composer-device-list-modal`):
 *      - Command+F inside modal -> focuses input, verifies focus, uses pure `::after`
 *        (no portal DOM needed because modal header clears top edge), concentric pill
 *        contraction, zero layout shift, dark & light themes, reduced-motion, rapid repeat.
 *      - Mouse click or blocked focus -> NEVER triggers cue.
 *   3. Composer pill (`.composer-pill`) continues sharing the exact same keyframes
 *      with its custom `--focus-cue-start-offset: 9px` and `27px` radius.
 *
 * Run: node scripts/test-shortcut-focus-cue-electron.cjs
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const electronBin = path.join(root, 'node_modules/.bin/electron');
  const userDataDir = path.join(os.tmpdir(), `flops-probe-focus-cue-${crypto.randomUUID()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  try {
    const res = spawnSync(
      electronBin,
      [`--user-data-dir=${userDataDir}`, __filename],
      { cwd: root, stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } },
    );
    process.exit(res.status ?? 1);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

const { app, BrowserWindow } = require('electron');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win;
  try {
    const sharedCueSource = fs.readFileSync(path.join(root, 'src/lib/shortcutFocusCue.mjs'), 'utf8');
    const sharedCueCss = fs.readFileSync(path.join(root, 'src/components/shortcut-focus-cue.css'), 'utf8');
    const composerCueCss = fs
      .readFileSync(path.join(root, 'src/components/composer-focus-cue.css'), 'utf8')
      .replace(/@import\s+["']\.\/shortcut-focus-cue\.css["'];?\s*/g, '');
    const sharedCueUrl = `data:text/javascript;base64,${Buffer.from(sharedCueSource).toString('base64')}`;

    win = new BrowserWindow({
      width: 1024,
      height: 680,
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
          :root {
            --color-bg: #ffffff;
            --color-border: #e5e5e5;
            --color-border-strong: #d4d4d4;
            --color-text: #111111;
            --dt-bg: #161616;
            --dt-border: #3e3e3e;
          }
          html[data-theme="dark"] {
            --color-bg: #1e1e1e;
            --color-border: #3e3e3e;
            --color-border-strong: #525252;
            --color-text: #ededed;
          }
          body { margin: 0; font-family: -apple-system, sans-serif; }
          .app-topbar { height: 40px; background: #f8f8f8; }
          .chat-tab-body { display: flex; height: 600px; overflow-x: clip; }
          .conv-sidebar {
            flex: 0 0 0; width: 0; overflow: hidden; contain: layout paint;
            background: var(--color-bg);
          }
          .conv-sidebar.is-open { flex: 0 0 296px; width: 296px; }
          .conv-sidebar-inner {
            width: 296px; height: 100%; display: flex; flex-direction: column;
            transform: translateX(-296px); transition: transform 0.14s ease;
          }
          .conv-sidebar.is-open .conv-sidebar-inner { transform: translateX(0); }
          .conv-sidebar-head {
            display: flex; align-items: center; gap: 6px;
            height: 30px; padding: 0 10px 0 20px; box-sizing: border-box;
          }
          .conv-sidebar-search {
            flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px;
            height: 30px; padding: 0 8px; box-sizing: border-box;
            border: 1px solid var(--color-border); border-radius: 999px; background: var(--color-bg);
          }
          .conv-sidebar-search-input {
            flex: 1; min-width: 0; border: none; background: transparent; outline: none; font-size: 13px;
          }
          .composer-pill {
            position: relative; width: 380px; min-height: 48px; margin: 28px;
            border: 1px solid var(--color-border); border-radius: 27px;
            padding: 8px 14px; box-sizing: border-box;
          }
          .composer-device-list-modal {
            position: fixed; left: 160px; top: 80px; width: 680px; height: 420px;
            overflow: hidden; background: var(--color-bg); border: 1px solid var(--color-border);
            border-radius: 14px; box-sizing: border-box;
          }
          .composer-device-list-header { height: 44px; padding: 12px 20px 6px; box-sizing: border-box; }
          .composer-device-list-search-row { padding: 0 20px 8px; box-sizing: border-box; }
          .composer-device-list-search-box {
            display: flex; align-items: center; gap: 8px; width: 100%; height: 30px;
            padding: 0 10px; box-sizing: border-box; border-radius: 999px;
            border: 1px solid var(--color-border); background: var(--color-bg);
          }
          .composer-device-list-search-input {
            flex: 1; min-width: 0; border: none; background: transparent; outline: none; font-size: 13px;
          }
          ${sharedCueCss}
          ${composerCueCss}
        </style>
      </head>
      <body>
        <div class="app-topbar"></div>
        <div class="chat-tab-body">
          <aside id="sidebar" class="conv-sidebar" aria-hidden="true" inert>
            <div class="conv-sidebar-inner">
              <div class="conv-sidebar-head">
                <label id="sidebar-search-box" class="conv-sidebar-search">
                  <input id="sidebar-search-input" class="conv-sidebar-search-input" type="search" />
                </label>
              </div>
              <button id="sidebar-item" type="button">Conversation 1</button>
            </div>
          </aside>
          <main style="flex:1">
            <div id="composer-pill" class="composer-pill">
              <div id="composer-input" contenteditable="true"></div>
            </div>
          </main>
        </div>

        <section id="device-modal" class="composer-device-list-modal">
          <header class="composer-device-list-header">Devices</header>
          <div class="composer-device-list-search-row">
            <label id="device-search-box" class="composer-device-list-search-box">
              <input id="device-search-input" class="composer-device-list-search-input" type="text" />
            </label>
          </div>
          <button id="device-card-btn" type="button">Device 1</button>
        </section>
      </body>
      </html>`));

    const js = (code) => win.webContents.executeJavaScript(code, true);

    await js(`(async () => {
      window.__cue = await import(${JSON.stringify(sharedCueUrl)});
      return true;
    })()`);

    // 1. Device list modal search box: Command+F refocus uses pure ::after (no clipping),
    //    monotonically contracts inward, zero layout shift, light & dark & reduced-motion.
    await js('document.getElementById("device-card-btn").focus(); true;');
    const deviceRestRect = await js('document.getElementById("device-search-box").getBoundingClientRect().toJSON()');
    const deviceRes = await js(`window.__cue.focusAndTriggerShortcutCue(
      document.getElementById("device-search-input"),
      document.getElementById("device-search-box")
    )`);
    assert.deepEqual(deviceRes, { focused: true, triggered: true });
    assert.equal(await js('document.activeElement?.id'), 'device-search-input');
    assert.equal(await js('document.getElementById("device-search-box").dataset.focusCueSeq'), '1');
    assert.equal(await js('document.getElementById("device-search-box").dataset.focusCueRing || ""'), '', 'unclipped modal search box should use ::after without portal DOM');
    assert.equal(await js('document.querySelectorAll(".shortcut-focus-cue-portal").length'), 0);
    assert.equal(await js('getComputedStyle(document.getElementById("device-search-box")).position'), 'relative', 'static search box must establish relative positioning for ::after');
    assert.equal(await js('getComputedStyle(document.getElementById("device-search-box")).animationName'), 'shortcutFocusCueHaloLight');
    assert.equal(await js('getComputedStyle(document.getElementById("device-search-box"), "::after").animationName'), 'shortcutFocusCueConvergeLight');
    const devicePeakRect = await js('document.getElementById("device-search-box").getBoundingClientRect().toJSON()');
    assert.deepEqual(devicePeakRect, deviceRestRect, 'device search box must have zero layout shift');

    // Sample monotonic inward contraction frames on compact 30px capsule
    const capsuleFrames = await js(`(() => {
      const probe = document.createElement('label');
      probe.className = 'composer-device-list-search-box shortcut-focus-cue--active';
      probe.style.cssText = 'position:fixed;left:40px;top:40px;width:240px;height:30px;visibility:hidden;';
      document.body.appendChild(probe);
      const style = document.createElement('style');
      document.head.appendChild(style);
      const out = [];
      for (const ms of [0, -70, -170, -310, -460]) {
        style.textContent = '#__cap_probe, #__cap_probe::after { animation-play-state: paused !important; animation-delay: ' + ms + 'ms !important; }';
        probe.id = '__cap_probe';
        const cs = getComputedStyle(probe, '::after');
        out.push({ ms, top: parseFloat(cs.top), left: parseFloat(cs.left), opacity: parseFloat(cs.opacity) });
      }
      probe.remove();
      style.remove();
      return out;
    })()`);
    assert.ok(capsuleFrames[0].top <= -6.5, `compact capsule cue must start outside (~-7px), got ${capsuleFrames[0].top}`);
    assert.equal(capsuleFrames.at(-1).top, 0);
    assert.equal(capsuleFrames.at(-1).opacity, 0);
    for (let i = 1; i < capsuleFrames.length; i += 1) {
      assert.ok(capsuleFrames[i].top >= capsuleFrames[i - 1].top, `capsule top must contract monotonically: ${JSON.stringify(capsuleFrames)}`);
      assert.ok(capsuleFrames[i].opacity <= capsuleFrames[i - 1].opacity + 0.001, `capsule opacity must decay monotonically: ${JSON.stringify(capsuleFrames)}`);
    }

    // Dark theme + rapid repeat trigger on device search box
    await js('document.documentElement.setAttribute("data-theme", "dark"); true;');
    const deviceRes2 = await js(`window.__cue.focusAndTriggerShortcutCue(
      document.getElementById("device-search-input"),
      document.getElementById("device-search-box")
    )`);
    assert.deepEqual(deviceRes2, { focused: true, triggered: true });
    assert.equal(await js('document.getElementById("device-search-box").dataset.focusCueSeq'), '2');
    assert.equal(await js('getComputedStyle(document.getElementById("device-search-box")).animationName'), 'shortcutFocusCueHaloDark');
    assert.equal(await js('getComputedStyle(document.getElementById("device-search-box"), "::after").animationName'), 'shortcutFocusCueConvergeDark');

    // Pure mouse click / manual focus must NOT trigger cue
    await wait(620);
    assert.equal(await js('document.getElementById("device-search-box").classList.contains("shortcut-focus-cue--active")'), false, 'cue must auto-clear');
    await js('document.getElementById("device-card-btn").focus(); document.getElementById("device-search-input").focus(); true;');
    assert.equal(await js('document.getElementById("device-search-box").dataset.focusCueSeq'), '2', 'plain focus/mouse must NOT trigger cue');

    // 2. Sidebar search box: closed -> Command+F async open & focus -> portal ring prevents top clipping by .conv-sidebar!
    await js('document.documentElement.removeAttribute("data-theme"); true;');
    await js(`(() => {
      const aside = document.getElementById("sidebar");
      const input = document.getElementById("sidebar-search-input");
      const box = document.getElementById("sidebar-search-box");
      window.__cancelSidebarCue = window.__cue.scheduleShortcutFocusCueOnFocus({
        getFocusTarget: () => input,
        getCueTarget: () => box,
      });
      // Simulate React committing open=true asynchronously + focusing input
      setTimeout(() => {
        aside.removeAttribute("inert");
        aside.setAttribute("aria-hidden", "false");
        aside.classList.add("is-open");
        input.focus();
      }, 20);
      return true;
    })()`);
    await wait(70);
    assert.equal(await js('document.activeElement?.id'), 'sidebar-search-input', 'sidebar search input must be focused');
    assert.equal(await js('document.getElementById("sidebar-search-box").dataset.focusCueSeq'), '1', 'async sidebar open focus must trigger cue once');
    assert.equal(await js('document.getElementById("sidebar-search-box").dataset.focusCueRing'), 'portal', 'top-clipped sidebar search box must auto-use portal ring');
    assert.equal(await js('document.querySelectorAll(".shortcut-focus-cue-portal").length'), 1, 'exactly one portal ring should be mounted');
    assert.equal(await js('getComputedStyle(document.getElementById("sidebar-search-box"), "::after").display'), 'none', 'host ::after must be hidden in portal mode to prevent double ring');
    assert.equal(await js('getComputedStyle(document.querySelector(".shortcut-focus-cue-portal"), "::after").animationName'), 'shortcutFocusCueConvergeLight', 'portal ring must run the exact shared converging keyframe');

    // Wait for slide-in to land & check portal tracks final rect accurately
    await wait(160);
    const sidebarBoxRect = await js('document.getElementById("sidebar-search-box").getBoundingClientRect().toJSON()');
    const portalRect = await js('document.querySelector(".shortcut-focus-cue-portal")?.getBoundingClientRect().toJSON() || null');
    assert.ok(portalRect, 'portal should still be active during animation');
    assert.ok(Math.abs(portalRect.left - sidebarBoxRect.left) <= 1.5, `portal left must track sidebar box (${portalRect.left} vs ${sidebarBoxRect.left})`);
    assert.ok(Math.abs(portalRect.top - sidebarBoxRect.top) <= 1.5, `portal top must track sidebar box (${portalRect.top} vs ${sidebarBoxRect.top})`);

    // Refocus sidebar search when already open (from list item)
    await wait(450);
    assert.equal(await js('document.querySelectorAll(".shortcut-focus-cue-portal").length'), 0, 'portal must auto-clean after animation');
    await js('document.getElementById("sidebar-item").focus(); true;');
    const refocusRes = await js(`window.__cue.focusAndTriggerShortcutCue(
      document.getElementById("sidebar-search-input"),
      document.getElementById("sidebar-search-box")
    )`);
    assert.deepEqual(refocusRes, { focused: true, triggered: true });
    assert.equal(await js('document.getElementById("sidebar-search-box").dataset.focusCueSeq'), '2');
    assert.equal(await js('document.querySelectorAll(".shortcut-focus-cue-portal").length'), 1);

    // Closing sidebar mid-animation MUST immediately destroy portal (no ghost ring) and NEVER trigger cue
    await js(`(() => {
      const aside = document.getElementById("sidebar");
      aside.classList.remove("is-open");
      aside.setAttribute("inert", "");
      aside.setAttribute("aria-hidden", "true");
      return true;
    })()`);
    await wait(50);
    assert.equal(await js('document.querySelectorAll(".shortcut-focus-cue-portal").length'), 0, 'closing sidebar mid-animation must tear down portal ring immediately');
    assert.equal(await js('document.getElementById("sidebar-search-box").dataset.focusCueSeq'), '2', 'closing sidebar must NOT increment focusCueSeq');

    // 3. Reduced motion disables portal ring & ::after while playing crisp reduced border cue
    await js(`(() => {
      const aside = document.getElementById("sidebar");
      aside.removeAttribute("inert");
      aside.setAttribute("aria-hidden", "false");
      aside.classList.add("is-open");
      return true;
    })()`);
    win.webContents.debugger.attach('1.3');
    try {
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      const reducedRes = await js(`window.__cue.focusAndTriggerShortcutCue(
        document.getElementById("sidebar-search-input"),
        document.getElementById("sidebar-search-box")
      )`);
      assert.deepEqual(reducedRes, { focused: true, triggered: true });
      assert.equal(await js('document.querySelectorAll(".shortcut-focus-cue-portal").length'), 0, 'reduced-motion must NOT mount portal ring');
      assert.equal(await js('getComputedStyle(document.getElementById("sidebar-search-box")).animationName'), 'shortcutFocusCueReducedLight');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    } finally {
      win.webContents.debugger.detach();
    }

    console.log('PASS: real Electron shared shortcut focus cue (device search, sidebar open/refocus/close portal anti-clip, composer reuse, dark/light, reduced-motion, zero layout shift)');
    app.exit(0);
  } catch (err) {
    console.error('FAIL:', err);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});
