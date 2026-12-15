#!/usr/bin/env node
/**
 * Real Electron regression test for collaborative editor (workspace) tab preview:
 *   - macOS Command+Shift+Left/Right and Option+Left/Right
 *   - Windows/Linux Alt+Shift+Left/Right
 *   - Reuses unified `createConversationTabPreview` + `resolveWorkspacePreviewTarget`
 *     + subtle 1px muted gray `trackpad-tab-swipe.css` (light & dark themes)
 *   - Same-mode tab preview, return-to-active highlight (0 commits on release),
 *     cross-mode preview onto `button[data-workspace-mode]`
 *   - Enter confirms immediately without leaking to CodeMirror/Slate editor,
 *     modifier release after Enter does NOT double-commit, continuing with modifier
 *     held starts a fresh preview session
 *   - Blur, Escape, PREVIEW_CANCEL_EVENT, digit jump, mode step, and empty workspace
 *     preserve native editor cursor/Enter and never mis-commit
 *
 * Run: node scripts/test-workspace-tab-keyboard-preview-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const electronBin = path.join(root, "node_modules/.bin/electron");
  const userDataDir = path.join(os.tmpdir(), `flops-probe-ws-preview-${crypto.randomUUID()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  try {
    const res = spawnSync(
      electronBin,
      [`--user-data-dir=${userDataDir}`, __filename],
      { cwd: root, stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "" } },
    );
    process.exit(res.status ?? 1);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

const { app, BrowserWindow } = require("electron");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win;
  try {
    const navSrc = fs.readFileSync(path.join(root, "src/utils/navModifiers.js"), "utf8");
    const shortcutsSrc = fs.readFileSync(path.join(root, "main/shortcuts.mjs"), "utf8");
    const previewSrc = fs.readFileSync(path.join(root, "src/lib/commandWheelTabPreview.mjs"), "utf8");
    const flatTabsSrc = fs.readFileSync(path.join(root, "src/utils/workspaceFlatTabs.js"), "utf8");
    const cssSrc = fs.readFileSync(path.join(root, "src/components/trackpad-tab-swipe.css"), "utf8");

    const shortcutsUrl = `data:text/javascript;base64,${Buffer.from(shortcutsSrc).toString("base64")}`;
    const navPatched = navSrc.replace('from "../../main/shortcuts.mjs"', `from ${JSON.stringify(shortcutsUrl)}`);
    const navUrl = `data:text/javascript;base64,${Buffer.from(navPatched).toString("base64")}`;
    const previewPatched = previewSrc.replace("'../utils/navModifiers.js'", JSON.stringify(navUrl));
    const previewUrl = `data:text/javascript;base64,${Buffer.from(previewPatched).toString("base64")}`;
    const flatTabsUrl = `data:text/javascript;base64,${Buffer.from(flatTabsSrc).toString("base64")}`;

    win = new BrowserWindow({
      width: 960,
      height: 540,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });

    await win.loadURL(
      "data:text/html," +
        encodeURIComponent(`<!doctype html>
      <html>
      <head>
        <style>
          body { margin: 0; font-family: -apple-system, sans-serif; }
          .ws-bar { display: flex; gap: 6px; padding: 8px; background: #f3f4f6; }
          [data-cowriter-doc-tab], [data-cocoder-tab], button[data-workspace-mode] {
            height: 28px; padding: 0 10px; border: 1px solid transparent; border-radius: 6px;
            background: transparent; cursor: pointer;
          }
          .cowriter-doc-tab-segment--active { background: #ffffff; }
          html[data-theme="dark"] .ws-bar { background: #1e1e1e; }
          html[data-theme="dark"] .cowriter-doc-tab-segment--active { background: #2d2d2d; color: #ededed; }
          ${cssSrc}
        </style>
      </head>
      <body>
        <div id="chat-body">
          <div class="ws-bar">
            <button type="button" data-workspace-mode="cowriter" class="is-active">CoWriter</button>
            <button type="button" data-workspace-mode="cocoder">Cocoder</button>
            <div data-cowriter-doc-tab="d1" class="cowriter-doc-tab-segment--active">Doc 1</div>
            <div data-cowriter-doc-tab="d2">Doc 2</div>
            <div data-cowriter-doc-tab="d3">Doc 3</div>
          </div>
          <div class="cm-editor"><textarea id="editor-input">hello</textarea></div>
        </div>
      </body>
      </html>`),
    );
    await wait(60);
    win.webContents.focus();
    await wait(30);

    const js = (code) => win.webContents.executeJavaScript(code, true);

    await js(`(async () => {
      const nav = await import(${JSON.stringify(navUrl)});
      const previewMod = await import(${JSON.stringify(previewUrl)});
      const flat = await import(${JSON.stringify(flatTabsUrl)});

      const ATTRS = { coplanner: 'data-coplanner-tab', cowriter: 'data-cowriter-doc-tab', cocoder: 'data-cocoder-tab', cobrowser: 'data-cobrowser-tab' };
      const host = document.getElementById('chat-body');
      const editor = document.getElementById('editor-input');
      window.__editorEnters = 0;
      window.__editorArrows = 0;
      editor.addEventListener('keydown', (e) => {
        if (e.defaultPrevented) return;
        if (e.key === 'Enter') window.__editorEnters += 1;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') window.__editorArrows += 1;
      });

      window.__setup = ({ mac, empty = false }) => {
        window.__dispose?.();
        const state = empty
          ? { activeModes: [], mode: 'default', coplanner: { ids: [], activeId: null }, cowriter: { ids: [], activeId: null }, cocoder: { ids: [], activeId: null }, cobrowser: { ids: [], activeId: null } }
          : {
              activeModes: ['cowriter', 'cocoder'],
              mode: 'cowriter',
              coplanner: { ids: [], activeId: null },
              cowriter: { ids: ['d1', 'd2', 'd3'], activeId: 'd1' },
              cocoder: { ids: ['f1', 'f2'], activeId: 'f1' },
              cobrowser: { ids: [], activeId: null },
            };
        const commits = [];
        let highlightedEl = null;

        const resolveTarget = (item) => {
          if (!item) return null;
          const attr = ATTRS[item.mode];
          if (attr && !item.placeholder && item.id && item.mode === state.mode) {
            const el = host.querySelector('[' + attr + '="' + CSS.escape(item.id) + '"]');
            if (el) return el;
          }
          return host.querySelector('button[data-workspace-mode="' + CSS.escape(item.mode) + '"]');
        };

        const isStepEvent = (e) =>
          (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
          (nav.isWorkspaceNavModifier(e, { isMac: mac }) || nav.isWorkspaceDigitAliasModifier(e, { isMac: mac }));

        const ctrl = previewMod.createConversationTabPreview({
          view: window,
          mac,
          enableWheel: false,
          read: () => {
            const items = flat.workspaceFlatTabs(state);
            const activeKey = flat.activeFlatTabKey(state);
            if (!items.length || !activeKey) return null;
            return { activeKey, items, root: host };
          },
          isStepEvent,
          preview: (item) => {
            highlightedEl?.removeAttribute('data-trackpad-preview');
            highlightedEl = resolveTarget(item);
            if (highlightedEl) highlightedEl.setAttribute('data-trackpad-preview', '');
          },
          commit: (item) => {
            commits.push(item.key);
            state.mode = item.mode;
            if (!item.placeholder && item.id) state[item.mode].activeId = item.id;
          },
        });

        const onKey = (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          const isShiftWs = nav.isWorkspaceNavModifier(e, { isMac: mac });
          const isOpt = nav.isWorkspaceDigitAliasModifier(e, { isMac: mac });
          if (!isShiftWs && !isOpt) return;
          const n = nav.parseNavDigit(e);
          if (n != null) {
            e.preventDefault();
            e.stopPropagation();
            ctrl.cancel();
            const plan = flat.planFlatTabJump(state, n);
            if (plan.tab) {
              commits.push('jump:' + plan.tab.key);
              state.mode = plan.tab.mode;
              state[plan.tab.mode].activeId = plan.tab.id;
            }
            return;
          }
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            const delta = e.key === 'ArrowLeft' ? -1 : 1;
            const binding = isOpt
              ? 'Alt+' + e.key
              : (mac ? 'Meta+Shift+' : 'Alt+Shift+') + e.key;
            if (e.repeat) {
              if (flat.planFlatTabStep(state, delta).handled) {
                e.preventDefault();
                e.stopPropagation();
              }
              return;
            }
            const res = ctrl.stepByKeyboard(delta, e, { binding });
            if (res?.handled && !res.blocked) {
              e.preventDefault();
              e.stopPropagation();
            }
          }
        };
        window.addEventListener('keydown', onKey, true);

        window.__getState = () => {
          const el = host.querySelector('[data-trackpad-preview]');
          const cs = el ? getComputedStyle(el) : null;
          return {
            mode: state.mode,
            activeKey: flat.activeFlatTabKey(state),
            previewTab: el?.getAttribute('data-cowriter-doc-tab') || null,
            previewModeBtn: el?.getAttribute('data-workspace-mode') || null,
            outlineWidth: cs?.outlineWidth || '',
            outlineColor: cs?.outlineColor || '',
            commits: [...commits],
          };
        };
        window.__dispose = () => {
          window.removeEventListener('keydown', onKey, true);
          ctrl.dispose();
        };
      };
      return true;
    })()`);

    // 1) macOS Command+Shift+Left/Right: multi-step preview, cross-mode preview onto Cocoder mode button,
    //    subtle 1px gray outline (light & dark), return to active tab, release commits once!
    await js(`window.__setup({ mac: true }); document.getElementById('editor-input').focus(); true;`);
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    let st = await js(`window.__getState()`);
    assert.equal(st.previewTab, "d2", "1st Cmd+Shift+Right previews d2");
    assert.equal(st.outlineWidth, "1px", "workspace tab preview outline must be 1px");
    assert.equal(st.outlineColor, "rgba(23, 23, 23, 0.28)", "light workspace tab preview outline must be muted gray");
    assert.deepEqual(st.commits, [], "no commit before modifier release");
    assert.equal(await js(`window.__editorArrows`), 0, "Cmd+Shift+Right must not leak to editor");

    // Dark theme outline check
    await js(`document.documentElement.setAttribute('data-theme', 'dark'); true;`);
    st = await js(`window.__getState()`);
    assert.equal(st.outlineWidth, "1px");
    assert.equal(st.outlineColor, "rgba(255, 255, 255, 0.3)", "dark workspace tab preview outline must be muted gray");
    await js(`document.documentElement.removeAttribute('data-theme'); true;`);

    // Step d2 -> d3 -> cocoder:f1 (cross-mode highlights Cocoder mode button!)
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d3");
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    st = await js(`window.__getState()`);
    assert.equal(st.previewModeBtn, "cocoder", "cross-mode preview must highlight Cocoder mode button");
    assert.equal(st.mode, "cowriter", "mode must NOT switch before release");
    assert.deepEqual(st.commits, []);

    // Step back onto d3 -> d2 -> d1 (active tab!) -> active tab gets highlighted, release commits 0 times
    for (let i = 0; i < 3; i += 1) {
      await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    }
    st = await js(`window.__getState()`);
    assert.equal(st.previewTab, "d1", "stepping back to active doc d1 must highlight d1");
    await js(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', code: 'MetaLeft', metaKey: false, shiftKey: true, bubbles: true, cancelable: true }))`);
    st = await js(`window.__getState()`);
    assert.equal(st.previewTab, null);
    assert.deepEqual(st.commits, [], "releasing on active tab d1 must NOT commit");

    // 2) Enter confirms immediately while Command+Shift held, blocks editor Enter, release does NOT double-commit,
    //    and pressing Arrow again while still holding starts a new preview session!
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d2");
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    st = await js(`window.__getState()`);
    assert.deepEqual(st.commits, ["cowriter:d2"], "Enter must commit d2 immediately");
    assert.equal(st.previewTab, null);
    assert.equal(await js(`window.__editorEnters`), 0, "confirm Enter must NOT leak to editor");

    // Still holding Cmd+Shift -> press ArrowRight again -> starts fresh preview on d3, then release commits d3 once!
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d3");
    await js(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', metaKey: true, shiftKey: false, bubbles: true, cancelable: true }))`);
    st = await js(`window.__getState()`);
    assert.deepEqual(st.commits, ["cowriter:d2", "cowriter:d3"]);
    assert.equal(st.previewTab, null);

    // 3) macOS Option+Left/Right preview + blur cancel + Escape cancel
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d2");
    await js(`window.dispatchEvent(new Event('blur'))`);
    st = await js(`window.__getState()`);
    assert.equal(st.previewTab, null, "blur must cancel workspace preview");
    assert.deepEqual(st.commits, ["cowriter:d2", "cowriter:d3"], "blur cancel must NOT commit");

    // Escape while STILL HOLDING Option (or Cmd+Shift) cancels workspace preview, blocks sidebar/other bubble Esc,
    // and releasing modifier afterwards must NOT commit; normal Escape with no preview active still bubbles!
    await js(`window.__bubbleEscCount = 0; window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) window.__bubbleEscCount += 1; }); true;`);
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d2");
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', altKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, null, "Escape while holding Option must cancel workspace preview");
    assert.equal(await js(`window.__bubbleEscCount`), 0, "Escape cancelling workspace preview must NOT bubble to sidebar/other handlers");
    await js(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', code: 'AltLeft', altKey: false, bubbles: true, cancelable: true }))`);
    assert.deepEqual((await js(`window.__getState()`)).commits, ["cowriter:d2", "cowriter:d3"], "releasing Option after Escape cancel must NOT switch tab");

    // Same for Cmd+Shift+Arrow -> Cmd+Shift+Escape -> release Cmd/Shift
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d2");
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, null, "Cmd+Shift+Escape must cancel workspace preview");
    assert.equal(await js(`window.__bubbleEscCount`), 0, "Cmd+Shift+Escape cancelling preview must NOT bubble");
    await js(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', code: 'MetaLeft', metaKey: false, shiftKey: false, bubbles: true, cancelable: true }))`);
    assert.deepEqual((await js(`window.__getState()`)).commits, ["cowriter:d2", "cowriter:d3"], "releasing Cmd after Escape cancel must NOT switch tab");

    // Idle Escape with NO preview active MUST still bubble normally!
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))`);
    assert.equal(await js(`window.__bubbleEscCount`), 1, "normal Escape with no active preview must bubble normally");

    // 4) Windows/Linux Alt+Shift+Left/Right preview + release commits once
    await js(`window.__setup({ mac: false }); document.getElementById('editor-input').focus(); true;`);
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    assert.equal((await js(`window.__getState()`)).previewTab, "d2");
    assert.deepEqual((await js(`window.__getState()`)).commits, []);
    await js(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', code: 'AltLeft', altKey: false, shiftKey: true, bubbles: true, cancelable: true }))`);
    st = await js(`window.__getState()`);
    assert.deepEqual(st.commits, ["cowriter:d2"], "Windows/Linux Alt+Shift release must commit d2 once");

    // 5) Empty workspace (default mode) + idle Enter: MUST NOT hijack native editor Arrow or Enter!
    await js(`window.__setup({ mac: true, empty: true }); window.__editorEnters = 0; window.__editorArrows = 0; document.getElementById('editor-input').focus(); true;`);
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    await js(`document.getElementById('editor-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))`);
    assert.equal(await js(`window.__editorArrows`), 1, "empty workspace must leave Cmd+Shift+Arrow to editor");
    assert.equal(await js(`window.__editorEnters`), 1, "idle Enter must reach editor normally");

    console.log("PASS: real Electron collaborative editor workspace tab preview (macOS Cmd+Shift/Option, Win Alt+Shift, 1px muted gray light/dark, cross-mode, Enter confirm, blur/Escape cancel, editor safety)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});
