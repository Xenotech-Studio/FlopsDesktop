'use strict';

const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-tab-preview-probe-${crypto.randomUUID().slice(0, 8)}-`));
app.setPath('userData', path.join(probeDir, 'user-data'));
app.disableHardwareAcceleration();
if (process.platform === 'darwin') app.dock?.hide?.();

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

// Compile a disposable macOS AppKit NSEvent injector in probeDir so we exercise
// the REAL RenderWidgetHostViewCocoa + NSApplication sendEvent: path — including
// AppKit genuinely swallowing NSEventTypeKeyUp while NSEventModifierFlagCommand
// is held — without activating NSApp or disturbing the user's running windows.
function buildMacAppKitInjector() {
  if (process.platform !== 'darwin') return null;
  const mmPath = path.join(probeDir, 'appkit_key_injector.mm');
  const nodePath = path.join(probeDir, 'appkit_key_injector.node');
  fs.writeFileSync(
    mmPath,
    `
#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <node_api.h>

static NSView* FindRWHV(NSView* root) {
  if (!root) return nil;
  NSString* cls = NSStringFromClass([root class]);
  if ([cls containsString:@"RenderWidgetHostViewCocoa"]) return root;
  for (NSView* sub in root.subviews) {
    NSView* found = FindRWHV(sub);
    if (found) return found;
  }
  return nil;
}

static napi_value DispatchNSEvent(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  void* buf = nullptr;
  size_t len = 0;
  napi_get_buffer_info(env, argv[0], &buf, &len);
  NSView* view = *reinterpret_cast<NSView* __unsafe_unretained *>(buf);
  NSWindow* win = view ? view.window : nil;
  NSView* rwhv = FindRWHV(win.contentView);

  int32_t kind = 0; // 0=keyDown, 1=keyUp, 2=flagsChanged
  int32_t keyCode = 0;
  bool isRepeat = false;
  uint32_t mods = 0;
  napi_get_value_int32(env, argv[1], &kind);
  napi_get_value_int32(env, argv[2], &keyCode);
  napi_get_value_bool(env, argv[3], &isRepeat);
  napi_get_value_uint32(env, argv[4], &mods);

  NSEventModifierFlags flags = 0;
  if (mods & 1) flags |= NSEventModifierFlagCommand;
  if (mods & 2) flags |= NSEventModifierFlagOption;
  if (mods & 4) flags |= NSEventModifierFlagControl;
  if (mods & 8) flags |= NSEventModifierFlagShift;
  if (keyCode == kVK_LeftArrow || keyCode == kVK_RightArrow) {
    flags |= NSEventModifierFlagNumericPad | NSEventModifierFlagFunction;
  }

  NSString* chars = @"";
  if (keyCode == kVK_LeftArrow) chars = [NSString stringWithFormat:@"%C", (unichar)NSLeftArrowFunctionKey];
  else if (keyCode == kVK_RightArrow) chars = [NSString stringWithFormat:@"%C", (unichar)NSRightArrowFunctionKey];

  NSEventType evType = (kind == 2) ? NSEventTypeFlagsChanged
    : (kind == 0) ? NSEventTypeKeyDown : NSEventTypeKeyUp;
  NSEvent* ev = [NSEvent keyEventWithType:evType
                                 location:NSZeroPoint
                            modifierFlags:flags
                                timestamp:[[NSProcessInfo processInfo] systemUptime]
                             windowNumber:win.windowNumber
                                  context:nil
                               characters:chars
              charactersIgnoringModifiers:chars
                                isARepeat:isRepeat ? YES : NO
                                  keyCode:(unsigned short)keyCode];

  if (rwhv && win.firstResponder != rwhv) {
    [win makeFirstResponder:rwhv];
  }
  if (kind == 0 && (mods & 1)) {
    if (![win performKeyEquivalent:ev]) {
      [win sendEvent:ev];
    }
  } else if (kind == 1 && (mods & 1)) {
    // Exercise real NSApplication sendEvent: which drops Command+keyUp before NSWindow!
    [NSApp sendEvent:ev];
  } else {
    [win sendEvent:ev];
  }
  return nullptr;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn = nullptr;
  napi_create_function(env, "dispatchNSEvent", NAPI_AUTO_LENGTH, DispatchNSEvent, nullptr, &fn);
  napi_set_named_property(env, exports, "dispatchNSEvent", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
`,
  );

  const version = require(path.resolve(__dirname, '../node_modules/electron/package.json')).version;
  const headers = path.join(os.homedir(), 'Library/Caches/node-gyp', version, 'include/node');
  execFileSync(
    'xcrun',
    [
      'clang++',
      '-std=c++17',
      '-ObjC++',
      '-fobjc-arc',
      '-O2',
      '-arch',
      process.arch === 'x64' ? 'x86_64' : process.arch,
      '-mmacosx-version-min=12.0',
      '-bundle',
      '-undefined',
      'dynamic_lookup',
      '-DNAPI_VERSION=8',
      '-I',
      headers,
      mmPath,
      '-framework',
      'AppKit',
      '-framework',
      'Carbon',
      '-o',
      nodePath,
    ],
    { stdio: 'pipe' },
  );
  return require(nodePath);
}

async function run() {
  const { registerNativeWorkspaceKeys } = require('../main/nativeWorkspaceKeys');
  let win = null;

  const winInit = {
    show: false,
    x: -2000,
    y: -2000,
    width: 900,
    height: 600,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  };
  win = new BrowserWindow(winInit);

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
  win.webContents.focus();
  await sleep(60);

  const previewModuleUrl = pathToFileURL(path.resolve(__dirname, '../src/lib/commandWheelTabPreview.mjs')).href;
  const shortcutsModuleUrl = pathToFileURL(path.resolve(__dirname, '../main/shortcuts.mjs')).href;

  await win.webContents.executeJavaScript(`(async () => {
    const previewMod = await import(${JSON.stringify(previewModuleUrl)});
    const shortcutsMod = await import(${JSON.stringify(shortcutsModuleUrl)});

    window.__tabProbe = {
      mount({ mac, bindings = null, activeKey = 'A', repeatDelayMs = previewMod.KEYBOARD_REPEAT_DELAY_MS, repeatIntervalMs = previewMod.KEYBOARD_REPEAT_INTERVAL_MS }) {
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
        let arrowKeyUpCount = 0;
        const previews = [];
        const commits = [];
        let highlightedEl = null;

        const onTrackKeyUp = (e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') arrowKeyUpCount += 1;
        };
        window.addEventListener('keyup', onTrackKeyUp, true);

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
          arrowKeyUpCount,
          editorSelectionStart: document.getElementById('editor').selectionStart,
        });
        window.__tabProbe.triggerBlur = () => window.dispatchEvent(new Event('blur'));
        window.__tabProbe.dispose = () => ctrl.dispose();
        window.__tabProbe._cleanup = () => {
          unregPrev();
          unregNext();
          ctrl.dispose();
          window.removeEventListener('keydown', onHostKey, true);
          window.removeEventListener('keyup', onTrackKeyUp, true);
          releaseScope();
          window.__tabProbe._cleanup = null;
        };
      },
    };
  })()`);

  const readState = () => win.webContents.executeJavaScript('window.__tabProbe.state()');

  // ── Part 1: Real macOS AppKit NSEvent path (WITHOUT native keyUp relay!) ──
  // Exercises genuine macOS AppKit Command+Arrow keyUp swallowing (DOM receives
  // ZERO arrow keyup events while Command stays held — exact live HMR dev state!).
  if (process.platform === 'darwin') {
    const injector = buildMacAppKitInjector();
    const handle = win.getNativeWindowHandle();
    const CMD = 1;
    const VK_CMD = 55;
    const VK_LEFT = 123;
    const VK_RIGHT = 124;

    await win.webContents.executeJavaScript(
      `window.__tabProbe.mount(${JSON.stringify({ mac: true, bindings: null, activeKey: 'A' })})`,
    );

    // 1a. Plain Left arrow in textarea must NOT be hijacked
    await win.webContents.executeJavaScript(`(() => {
      const ed = document.getElementById('editor');
      ed.focus();
      ed.setSelectionRange(5, 5);
    })()`);
    injector.dispatchNSEvent(handle, 0, VK_LEFT, false, 0);
    injector.dispatchNSEvent(handle, 1, VK_LEFT, false, 0);
    await sleep(40);
    let st = await readState();
    assert.equal(st.highlighted, null, 'macOS AppKit: plain Left must not activate preview');
    assert.equal(st.editorSelectionStart, 4, 'macOS AppKit: plain Left must preserve native textarea caret');

    // 1b. EXACT USER BUG REGRESSION: Short tap ArrowRight while Command STAYS HELD!
    // AppKit genuinely swallows Command+ArrowRight keyUp (DOM arrowKeyUpCount === 0).
    // Even after waiting 700ms with Command held, highlight MUST stay strictly on B!
    await win.webContents.executeJavaScript(`window.__tabProbe.mount(${JSON.stringify({ mac: true, bindings: null, activeKey: 'A' })})`);
    injector.dispatchNSEvent(handle, 2, VK_CMD, false, CMD); // Command down
    injector.dispatchNSEvent(handle, 0, VK_RIGHT, false, CMD); // ArrowRight down (repeat=false) -> A -> B
    await sleep(60);
    injector.dispatchNSEvent(handle, 1, VK_RIGHT, false, CMD); // ArrowRight up while Command held -> SWALLOWED by NSApp!
    await sleep(700); // Wait far past any startup delay while Command stays held
    st = await readState();
    assert.equal(st.arrowKeyUpCount, 0, 'macOS AppKit must genuinely drop Command+ArrowRight keyUp in this test');
    assert.equal(st.highlighted, 'B', 'short tap with swallowed keyUp while Command held MUST stay strictly on B (no runaway!)');
    assert.deepEqual(st.commits, [], 'must not commit while Command stays held');

    // Release Command -> commits B once
    injector.dispatchNSEvent(handle, 2, VK_CMD, false, 0);
    await sleep(50);
    st = await readState();
    assert.deepEqual(st.commits, ['B']);
    assert.equal(st.active, 'B');
    assert.equal(st.highlighted, null);

    // 1c. Real long hold via AppKit keyDown(isARepeat=YES) at fast 33ms OS rate -> fixed >=80ms cadence,
    //     stops IMMEDIATELY when repeats stop (arrow released while Command STILL held, keyUp swallowed!)
    injector.dispatchNSEvent(handle, 2, VK_CMD, false, CMD);
    injector.dispatchNSEvent(handle, 0, VK_RIGHT, false, CMD); // B -> C
    await sleep(60);
    // Early pre-delay repeat must be suppressed without stepping
    injector.dispatchNSEvent(handle, 0, VK_RIGHT, true, CMD);
    await sleep(40);
    st = await readState();
    assert.equal(st.highlighted, 'C', 'pre-delay repeat must not advance');

    // Past startup delay (~240ms total): stream 10 fast 33ms OS repeat events (~300ms span)
    await sleep(150);
    for (let i = 0; i < 10; i++) {
      injector.dispatchNSEvent(handle, 0, VK_RIGHT, true, CMD);
      await sleep(33);
    }
    // Physically release ArrowRight (swallowed by AppKit!) while keeping Command held for 400ms
    injector.dispatchNSEvent(handle, 1, VK_RIGHT, false, CMD);
    await sleep(30);
    const stoppedAt = (await readState()).highlighted;
    // 10 fast 33ms repeats across ~300ms at >=80ms cadence advances ~3-4 steps (C -> F or G), NEVER 10 steps
    assert.ok(['E', 'F', 'G'].includes(stoppedAt), `paced hold-repeat should advance to E..G, got ${stoppedAt}`);
    await sleep(400);
    st = await readState();
    assert.equal(st.arrowKeyUpCount, 0, 'arrow keyUp still swallowed by AppKit');
    assert.equal(st.highlighted, stoppedAt, 'releasing arrow while holding Command must stop immediately with zero overshoot');
    assert.deepEqual(st.commits, ['B'], 'still virtual-selected while Command held');

    // 1d. Clamp at right boundary G without redundant preview spam
    injector.dispatchNSEvent(handle, 0, VK_RIGHT, false, CMD);
    await sleep(220);
    for (let i = 0; i < 6; i++) {
      injector.dispatchNSEvent(handle, 0, VK_RIGHT, true, CMD);
      await sleep(90);
    }
    st = await readState();
    assert.equal(st.highlighted, 'G', 'must clamp cleanly at G');
    const previewsAtG = st.previewCount;
    for (let i = 0; i < 3; i++) {
      await sleep(95);
      injector.dispatchNSEvent(handle, 0, VK_RIGHT, true, CMD);
    }
    await sleep(30);
    st = await readState();
    assert.equal(st.highlighted, 'G');
    assert.equal(st.previewCount, previewsAtG, 'must not spam preview at boundary G');

    // 1e. Dual-direction stability under swallowed keyUp:
    //     press Left while Right was held -> switches cleanly left, stale Right repeats ignored!
    injector.dispatchNSEvent(handle, 0, VK_LEFT, false, CMD); // G -> F
    await sleep(220);
    // Stale Right repeat must NOT hijack active Left
    injector.dispatchNSEvent(handle, 0, VK_RIGHT, true, CMD);
    await sleep(20);
    assert.equal((await readState()).highlighted, 'F', 'stale Right repeat must not oscillate against active Left');
    // Real Left repeats advance smoothly left: F -> E -> D
    injector.dispatchNSEvent(handle, 0, VK_LEFT, true, CMD);
    await sleep(95);
    injector.dispatchNSEvent(handle, 0, VK_LEFT, true, CMD);
    await sleep(30);
    assert.equal((await readState()).highlighted, 'D', 'Left repeats must advance smoothly to D');
    // Stop Left (release Left, swallowed!) while stale Right repeat arrives -> stays on D!
    injector.dispatchNSEvent(handle, 1, VK_LEFT, false, CMD);
    await sleep(100);
    injector.dispatchNSEvent(handle, 0, VK_RIGHT, true, CMD);
    await sleep(250);
    assert.equal((await readState()).highlighted, 'D', 'stopping Left must not snap back right');

    // Release Command -> commits D once
    injector.dispatchNSEvent(handle, 2, VK_CMD, false, 0);
    await sleep(50);
    st = await readState();
    assert.equal(st.active, 'D');
    assert.equal(st.highlighted, null);

    // 1f. Blur cancels preview session immediately without committing
    const commitsBeforeBlur = st.commits.length;
    injector.dispatchNSEvent(handle, 2, VK_CMD, false, CMD);
    injector.dispatchNSEvent(handle, 0, VK_LEFT, false, CMD); // D -> C
    await sleep(50);
    assert.equal((await readState()).highlighted, 'C');
    await win.webContents.executeJavaScript('window.__tabProbe.triggerBlur()');
    await sleep(220);
    injector.dispatchNSEvent(handle, 0, VK_LEFT, true, CMD);
    await sleep(40);
    injector.dispatchNSEvent(handle, 2, VK_CMD, false, 0);
    await sleep(40);
    st = await readState();
    assert.equal(st.highlighted, null, 'blur must clear highlight');
    assert.equal(st.active, 'D', 'blur must not commit');
    assert.equal(st.commits.length, commitsBeforeBlur);

    // 1g. Verify updated native workspace_key_monitor.node loads & attaches cleanly on darwin
    const nativeKeys = registerNativeWorkspaceKeys({ app, getMainWindow: () => win });
    assert.equal(nativeKeys.available, true, 'native mac-workspace-keys addon must load cleanly on darwin');
    nativeKeys.attach(win);
    nativeKeys.stop();
  }

  // ── Part 2: Windows default (Alt+Arrows) & custom (Control+Arrows) mappings ──
  const sendKey = (type, keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type, keyCode, modifiers });
  };

  for (const profile of [
    { label: 'Windows default Alt+Arrows', mac: false, bindings: null, modName: 'alt', modKeyCode: 'Alt' },
    { label: 'Windows custom Control+Arrows', mac: false, bindings: { 'chat.tab.previous': 'Mod+ArrowLeft', 'chat.tab.next': 'Mod+ArrowRight' }, modName: 'control', modKeyCode: 'Control' },
  ]) {
    await win.webContents.executeJavaScript(
      `window.__tabProbe.mount(${JSON.stringify({ mac: profile.mac, bindings: profile.bindings, activeKey: 'A' })})`,
    );

    // Short tap + keyUp before delay -> moves strictly 1 (A -> B), stays B, commits B on modifier release
    sendKey('keyDown', profile.modKeyCode, [profile.modName]);
    sendKey('keyDown', 'Right', [profile.modName]);
    await sleep(60);
    sendKey('keyUp', 'Right', [profile.modName]);
    await sleep(260);
    let st = await readState();
    assert.equal(st.highlighted, 'B', `${profile.label}: short tap stays on B`);
    sendKey('keyUp', profile.modKeyCode, []);
    await sleep(40);
    st = await readState();
    assert.deepEqual(st.commits, ['B']);
    assert.equal(st.active, 'B');

    // Long press with 33ms autoRepeat stream -> paced stepping, stops immediately on keyUp
    sendKey('keyDown', profile.modKeyCode, [profile.modName]);
    sendKey('keyDown', 'Right', [profile.modName]); // B -> C
    await sleep(220);
    for (let i = 0; i < 7; i++) {
      sendKey('keyDown', 'Right', [profile.modName, 'isAutoRepeat']);
      await sleep(33);
    }
    sendKey('keyUp', 'Right', [profile.modName]);
    const landed = (await readState()).highlighted;
    assert.ok(['E', 'F'].includes(landed), `${profile.label}: paced repeat should land on E or F, got ${landed}`);
    // Even a late repeat after keyUp must be ignored
    await sleep(120);
    sendKey('keyDown', 'Right', [profile.modName, 'isAutoRepeat']);
    await sleep(40);
    assert.equal((await readState()).highlighted, landed, `${profile.label}: keyUp must block any late repeat`);
    sendKey('keyUp', profile.modKeyCode, []);
    await sleep(40);
    st = await readState();
    assert.equal(st.active, landed);
    assert.equal(st.highlighted, null);

    // Unmount / dispose stops cleanly
    const commitsBeforeDispose = st.commits.length;
    sendKey('keyDown', profile.modKeyCode, [profile.modName]);
    sendKey('keyDown', 'Left', [profile.modName]);
    await sleep(40);
    await win.webContents.executeJavaScript('window.__tabProbe.dispose()');
    await sleep(200);
    sendKey('keyDown', 'Left', [profile.modName, 'isAutoRepeat']);
    sendKey('keyUp', 'Left', [profile.modName]);
    sendKey('keyUp', profile.modKeyCode, []);
    await sleep(40);
    st = await readState();
    assert.equal(st.highlighted, null);
    assert.equal(st.commits.length, commitsBeforeDispose);
  }

  win.destroy();
  exitCode = 0;
  console.log('ELECTRON_APPKIT_TAB_PREVIEW_PASSED');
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
