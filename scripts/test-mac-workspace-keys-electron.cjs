'use strict';
// Isolated Electron 45 + real AppKit/CGEvent end-to-end test for
// native/mac-workspace-keys + main/nativeWorkspaceKeys.js + renderer dispatcher.
// Run with:
//   ./node_modules/.bin/electron scripts/test-mac-workspace-keys-electron.cjs --user-data-dir=<tmp>
// Never steals focus, never touches the user's running Flops instance.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, Menu } = require('electron');
const { registerNativeWorkspaceKeys } = require('../main/nativeWorkspaceKeys');

if (process.platform !== 'darwin') {
  console.log('Skipped on non-darwin');
  app.quit();
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CMD = 0x100000;
const SHIFT = 0x20000;
const CTRL = 0x40000;
const ALT = 0x80000;

function compileTestDriver(tmpDir) {
  const version = require('../node_modules/electron/package.json').version;
  const headers = path.join(os.homedir(), 'Library/Caches/node-gyp', version, 'include/node');
  const mmPath = path.join(tmpDir, 'test_driver.mm');
  const nodePath = path.join(tmpDir, 'test_driver.node');
  fs.writeFileSync(mmPath, `
#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#import <objc/runtime.h>
#include <node_api.h>
#include <cstring>

static NSWindow* g_lastKeyWin = nil;
static IMP g_origSymHK = nullptr;
static int g_symHKConsumed = 0;

static NSView* findRWHV(NSView* v) {
  if (!v) return nil;
  if ([NSStringFromClass([v class]) containsString:@"RenderWidgetHostView"]) return v;
  for (NSView* sub in v.subviews) {
    NSView* found = findRWHV(sub);
    if (found) return found;
  }
  return nil;
}

static BOOL swiz_symHK(id self, SEL _cmd, NSEvent* ev) {
  BOOL r = ((BOOL (*)(id, SEL, NSEvent*))g_origSymHK)(self, _cmd, ev);
  if (r) g_symHKConsumed++;
  return r;
}

static napi_value Install(napi_env env, napi_callback_info) {
  Class appCls = [NSApp class];
  Method mSym = class_getInstanceMethod(appCls, NSSelectorFromString(@"_handleSymbolicHotKey:"));
  if (mSym) g_origSymHK = method_setImplementation(mSym, (IMP)swiz_symHK);
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value SetKeyWindow(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  void* data = nullptr; size_t len = 0;
  napi_get_buffer_info(env, argv[0], &data, &len);
  void* ptr = nullptr; std::memcpy(&ptr, data, sizeof(ptr));
  NSView* view = (__bridge NSView*)ptr;
  g_lastKeyWin = view.window;
  [g_lastKeyWin orderBack:nil];
  [g_lastKeyWin makeKeyWindow];
  NSView* rwhv = findRWHV(g_lastKeyWin.contentView);
  if (rwhv) [g_lastKeyWin makeFirstResponder:rwhv];
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value PostKey(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool isDown = true; uint32_t kc = 50; int64_t flags = 0;
  napi_get_value_bool(env, argv[0], &isDown);
  napi_get_value_uint32(env, argv[1], &kc);
  napi_get_value_int64(env, argv[2], &flags);
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  CGEventRef cg = CGEventCreateKeyboardEvent(src, (CGKeyCode)kc, isDown);
  CGEventSetFlags(cg, (CGEventFlags)flags);
  CGEventPostToPid(getpid(), cg);
  CFRelease(cg);
  if (src) CFRelease(src);
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value PostFlags(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t kc = 55; int64_t flags = 0;
  napi_get_value_uint32(env, argv[0], &kc);
  napi_get_value_int64(env, argv[1], &flags);
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  CGEventRef cg = CGEventCreate(src);
  CGEventSetType(cg, kCGEventFlagsChanged);
  CGEventSetIntegerValueField(cg, kCGKeyboardEventKeycode, (int64_t)kc);
  CGEventSetFlags(cg, (CGEventFlags)flags);
  CGEventPostToPid(getpid(), cg);
  CFRelease(cg);
  if (src) CFRelease(src);
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value ResetAndGetSymHK(napi_env env, napi_callback_info) {
  int v = g_symHKConsumed;
  g_symHKConsumed = 0;
  napi_value res; napi_create_int32(env, v, &res); return res;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor p[] = {
    { "install", 0, Install, 0, 0, 0, napi_default, 0 },
    { "setKeyWindow", 0, SetKeyWindow, 0, 0, 0, napi_default, 0 },
    { "postKey", 0, PostKey, 0, 0, 0, napi_default, 0 },
    { "postFlags", 0, PostFlags, 0, 0, 0, napi_default, 0 },
    { "resetAndGetSymHK", 0, ResetAndGetSymHK, 0, 0, 0, napi_default, 0 },
  };
  napi_define_properties(env, exports, sizeof(p)/sizeof(p[0]), p);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
`);
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
  execFileSync('xcrun', [
    'clang++', '-std=c++17', '-ObjC++', '-fobjc-arc', '-arch', arch,
    '-mmacosx-version-min=12.0', '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8',
    '-I', headers, mmPath, '-framework', 'AppKit', '-framework', 'Carbon', '-framework', 'CoreGraphics',
    '-o', nodePath,
  ], { stdio: 'inherit' });
  return require(nodePath);
}

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-wk-e2e-'));
  try {
    app.dock?.hide();
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: app.name, submenu: [{ role: 'about' }, { role: 'quit' }] },
      { label: 'Window', submenu: [{ role: 'close' }, { role: 'minimize' }, { role: 'zoom' }, { role: 'front' }] },
    ]));

    const driver = compileTestDriver(tmpDir);
    const shortcutsSource = fs.readFileSync(path.join(__dirname, '../main/shortcuts.mjs'), 'utf8');
    const preloadPath = path.join(tmpDir, 'preload.cjs');
    fs.writeFileSync(preloadPath, `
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

    let mainWin = null;
    const nativeWorkspaceKeys = registerNativeWorkspaceKeys({
      app,
      getMainWindow: () => mainWin,
    });
    assert.equal(nativeWorkspaceKeys.available, true, 'native workspace key monitor must load and start');

    mainWin = new BrowserWindow({
      width: 420, height: 280, show: false, x: -4000, y: -4000,
      webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false },
    });
    const otherWin = new BrowserWindow({
      width: 420, height: 280, show: false, x: -4500, y: -4000,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });

    const shortcutsDataUrl = `data:text/javascript;base64,${Buffer.from(shortcutsSource).toString('base64')}`;
    await mainWin.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
      <input id="inp" autofocus />
      <script type="module">
        import { actions, createDispatcher, defaultBindingFor, isCommandBackquotePress, isCommandBackquoteRelease } from ${JSON.stringify(shortcutsDataUrl)};
        window.__state = {
          sidebarOpen: false,
          sidebarToggles: 0,
          projectsSelected: [],
          chatTabsSelected: [],
          rawDomKeys: [],
        };
        const getBinding = (id) => defaultBindingFor(actions.find(a => a.id === id) || {}, true);
        const dispatcher = createDispatcher({ getBinding, mac: true });
        dispatcher.pushScope('chat');
        let consumed = false;
        let held = false;

        for (let i = 1; i <= 9; i++) {
          dispatcher.register('workspace.project.select.' + i, () => {
            consumed = true;
            window.__state.projectsSelected.push(i);
          });
          dispatcher.register('chat.tab.select.' + i, () => {
            window.__state.chatTabsSelected.push(i);
          });
        }

        window.flopsCore.browser.onNavigationKey((data) => {
          window.dispatchEvent(new KeyboardEvent(data.type, { ...data, bubbles: true, cancelable: true }));
        });

        window.addEventListener('keydown', (e) => {
          window.__state.rawDomKeys.push({ type: 'keydown', code: e.code, key: e.key, meta: e.metaKey, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, trusted: e.isTrusted });
          dispatcher.dispatch(e);
        }, true);
        window.addEventListener('keydown', (e) => {
          if (isCommandBackquotePress(e, true)) {
            dispatcher.setCommandBackquoteHeld(true);
            consumed = false;
            held = true;
            e.preventDefault();
          }
        }, true);
        window.addEventListener('keyup', (e) => {
          window.__state.rawDomKeys.push({ type: 'keyup', code: e.code, key: e.key, meta: e.metaKey, trusted: e.isTrusted });
          if (isCommandBackquoteRelease(e, true)) {
            dispatcher.setCommandBackquoteHeld(false);
            if (held) {
              held = false;
              if (!consumed) {
                window.__state.sidebarOpen = !window.__state.sidebarOpen;
                window.__state.sidebarToggles++;
              }
            }
          }
        }, true);
        window.addEventListener('blur', () => {
          dispatcher.setCommandBackquoteHeld(false);
          held = false;
        });
        document.querySelector('#inp').focus();
      </script>`));
    await otherWin.loadURL('data:text/html,<div>other window</div>');

    const mainBie = [];
    mainWin.webContents.on('before-input-event', (_e, input) => {
      mainBie.push({ type: input.type, code: input.code, key: input.key, meta: input.meta, alt: input.alt, ctrl: input.control });
    });

    driver.install();
    driver.setKeyWindow(mainWin.getNativeWindowHandle());
    nativeWorkspaceKeys.attach(mainWin);

    const getState = () => mainWin.webContents.executeJavaScript('window.__state');
    const resetDomKeys = async () => {
      mainBie.length = 0;
      driver.resetAndGetSymHK();
      await mainWin.webContents.executeJavaScript('window.__state.rawDomKeys.length = 0; window.__state.projectsSelected.length = 0; window.__state.chatTabsSelected.length = 0;');
    };

    // 1. Toggle sidebar (release ` first) -> AppKit symbolic hotkey NOT invoked, sidebar opens once.
    await resetDomKeys();
    driver.postFlags(55, CMD);
    driver.postKey(true, 50, CMD);
    driver.postKey(false, 50, CMD);
    driver.postFlags(55, 0);
    await wait(120);
    let st = await getState();
    assert.equal(driver.resetAndGetSymHK(), 0, 'AppKit _handleSymbolicHotKey must NOT fire on Cmd+`');
    assert.equal(st.sidebarOpen, true, 'Cmd+` (release ` first) must open sidebar');
    assert.equal(st.sidebarToggles, 1);

    // 2. Release ` while still holding Cmd, then press 1 -> toggles sidebar closed, then 1 switches chat tab (NOT project!).
    await resetDomKeys();
    driver.postFlags(55, CMD);
    driver.postKey(true, 50, CMD);
    driver.postKey(false, 50, CMD);
    await wait(50);
    driver.postKey(true, 18, CMD);
    driver.postKey(false, 18, CMD);
    driver.postFlags(55, 0);
    await wait(120);
    st = await getState();
    assert.equal(driver.resetAndGetSymHK(), 0);
    assert.equal(st.sidebarOpen, false, 'second Cmd+` must close sidebar');
    assert.equal(st.sidebarToggles, 2);
    assert.deepEqual(st.projectsSelected, [], 'releasing ` while Cmd held must clear prefix before Digit1');
    assert.deepEqual(st.chatTabsSelected, [1], 'Cmd+1 after releasing ` must act as chat tab 1');

    // 3. Toggle sidebar (release Cmd first) -> opens once, orphan ` keyUp suppressed.
    await resetDomKeys();
    driver.postFlags(55, CMD);
    driver.postKey(true, 50, CMD);
    driver.postFlags(55, 0);
    driver.postKey(false, 50, 0);
    await wait(120);
    st = await getState();
    assert.equal(driver.resetAndGetSymHK(), 0);
    assert.equal(st.sidebarOpen, true, 'Cmd+` (release Cmd first) must open sidebar');
    assert.equal(st.sidebarToggles, 3);
    assert.equal(mainBie.some(e => e.code === 'Backquote'), false, 'orphan Backquote keyUp must not leak');

    // 4. Cmd+Shift+` (Symbolic HotKey #220) -> intercepted, toggles sidebar closed once.
    await resetDomKeys();
    driver.postFlags(55, CMD | SHIFT);
    driver.postKey(true, 50, CMD | SHIFT);
    driver.postKey(false, 50, CMD | SHIFT);
    driver.postFlags(55, 0);
    await wait(120);
    st = await getState();
    assert.equal(driver.resetAndGetSymHK(), 0, 'AppKit _handleSymbolicHotKey must NOT fire on Cmd+Shift+`');
    assert.equal(st.sidebarOpen, false);
    assert.equal(st.sidebarToggles, 4);

    // 5. ISO keyboard physical key left of 1 (kVK_ISO_Section = 10) -> normalized Backquote toggles sidebar.
    await resetDomKeys();
    driver.postFlags(55, CMD);
    driver.postKey(true, 10, CMD);
    driver.postKey(false, 10, CMD);
    driver.postFlags(55, 0);
    await wait(120);
    st = await getState();
    assert.equal(st.sidebarOpen, true, 'ISO keyCode 10 with Cmd must toggle sidebar');
    assert.equal(st.sidebarToggles, 5);

    // 6. Project switching: Hold Cmd+`, press 1, press 2, press Numpad 3, release -> switches projects 1, 2, 3; no chat tab leak; no sidebar toggle.
    await resetDomKeys();
    driver.postFlags(55, CMD);
    driver.postKey(true, 50, CMD);
    await wait(25);
    driver.postKey(true, 18, CMD);
    driver.postKey(false, 18, CMD);
    driver.postKey(true, 19, CMD);
    driver.postKey(false, 19, CMD);
    driver.postKey(true, 85, CMD); // kVK_ANSI_Keypad3
    driver.postKey(false, 85, CMD);
    await wait(35);
    driver.postKey(false, 50, CMD);
    await wait(25);
    driver.postFlags(55, 0);
    await wait(140);
    st = await getState();
    assert.equal(driver.resetAndGetSymHK(), 0);
    assert.deepEqual(st.projectsSelected, [1, 2, 3], 'held Cmd+` + 1/2/Numpad3 must switch projects 1,2,3');
    assert.deepEqual(st.chatTabsSelected, [], 'project digits must NOT leak to chat tab selection');
    assert.equal(mainBie.some(e => e.code === 'Digit1' || e.code === 'Digit2'), false, 'project digits must be consumed before Chromium');
    assert.equal(st.sidebarToggles, 5, 'project switch must NOT toggle sidebar on release');

    // 7. Unrelated keys pass through untouched: plain `, Alt+`, Ctrl+`, Cmd+D, standalone Cmd+1.
    await resetDomKeys();
    driver.postKey(true, 50, 0);
    driver.postKey(false, 50, 0);
    driver.postKey(true, 50, ALT);
    driver.postKey(false, 50, ALT);
    driver.postKey(true, 50, CTRL);
    driver.postKey(false, 50, CTRL);
    driver.postKey(true, 2, CMD);
    driver.postKey(false, 2, CMD);
    driver.postKey(true, 18, CMD);
    driver.postKey(false, 18, CMD);
    await wait(140);
    st = await getState();
    assert.ok(mainBie.some(e => e.code === 'Backquote' && !e.meta && !e.alt && !e.ctrl), 'plain ` must pass through');
    assert.ok(mainBie.some(e => e.code === 'Backquote' && e.alt), 'Alt+` must pass through');
    assert.ok(mainBie.some(e => e.code === 'Backquote' && e.ctrl), 'Ctrl+` must pass through');
    assert.ok(mainBie.some(e => e.code === 'KeyD' && e.meta), 'Cmd+D must pass through');
    assert.deepEqual(st.chatTabsSelected, [1], 'standalone Cmd+1 must switch chat tab');
    assert.equal(st.sidebarToggles, 5, 'non-target keys must NOT toggle sidebar');

    // 8. Window isolation: when another window is key, LocalMonitor does NOT intercept Cmd+`.
    await resetDomKeys();
    driver.setKeyWindow(otherWin.getNativeWindowHandle());
    driver.postFlags(55, CMD);
    driver.postKey(true, 50, CMD);
    driver.postKey(false, 50, CMD);
    driver.postFlags(55, 0);
    await wait(120);
    st = await getState();
    assert.equal(st.sidebarToggles, 5, 'Cmd+` on another window must NOT trigger mainWindow sidebar');
    assert.ok(driver.resetAndGetSymHK() >= 1, 'Cmd+` on non-main window must pass through to AppKit window cycling');

    // 9. Resign-key clears held prefix cleanly without firing sidebar toggle or misrouting subsequent Cmd+1.
    await resetDomKeys();
    driver.setKeyWindow(mainWin.getNativeWindowHandle());
    driver.postFlags(55, CMD);
    driver.postKey(true, 50, CMD);
    await wait(25);
    // Focus switches away (resignKey) and returns while Cmd is still down.
    driver.setKeyWindow(otherWin.getNativeWindowHandle());
    mainWin.emit('blur');
    await wait(25);
    driver.setKeyWindow(mainWin.getNativeWindowHandle());
    await mainWin.webContents.executeJavaScript('window.dispatchEvent(new Event("blur"));');
    driver.postKey(true, 18, CMD);
    driver.postKey(false, 18, CMD);
    driver.postFlags(55, 0);
    await wait(120);
    st = await getState();
    assert.ok(mainBie.some(e => e.code === 'Digit1' && e.meta), 'after blur/resignKey, native monitor must let Digit1 pass through to Chromium');
    assert.deepEqual(st.projectsSelected, [], 'blur/resignKey must clear held prefix before Digit1');
    assert.deepEqual(st.chatTabsSelected, [1], 'Cmd+1 after blur/resignKey must act as chat tab 1');
    assert.equal(st.sidebarToggles, 5, 'blur/resignKey must NOT toggle sidebar');

    nativeWorkspaceKeys.stop();
    otherWin.destroy();
    mainWin.destroy();
    console.log(JSON.stringify({
      ok: true,
      arch: process.arch,
      electron: process.versions.electron,
      sidebarToggles: st.sidebarToggles,
      verified: [
        'cmd+backquote-release-key-first',
        'cmd+backquote-then-cmd+1-no-stuck-prefix',
        'cmd+backquote-release-cmd-first',
        'cmd+shift+backquote',
        'iso-keycode-10-backquote',
        'project-switch-1-2-numpad3-no-leak',
        'plain-alt-ctrl-cmdD-cmd1-passthrough',
        'non-main-window-isolation',
        'blur-resign-key-clears-prefix',
      ],
    }, null, 2));
    app.quit();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}).catch((err) => {
  console.error(err?.stack || err);
  app.exit(1);
});
