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
const { app, BrowserWindow, Menu, globalShortcut } = require('electron');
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
static IMP g_origIsActive = nullptr;
static bool g_useFakeActive = false;
static BOOL g_fakeActive = NO;
static int g_symHKConsumed = 0;
static CFMachPortRef g_safetyTap = nullptr;
static CFRunLoopSourceRef g_safetyTapSrc = nullptr;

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

static BOOL swiz_isActive(id self, SEL _cmd) {
  if (g_useFakeActive) return g_fakeActive;
  return ((BOOL (*)(id, SEL))g_origIsActive)(self, _cmd);
}

static CGEventRef SafetyTapCallback(CGEventTapProxy, CGEventType type, CGEventRef event, void*) {
  if (type == kCGEventKeyDown || type == kCGEventKeyUp) {
    int64_t targetPid = CGEventGetIntegerValueField(event, kCGEventTargetUnixProcessID);
    if (targetPid == (int64_t)getpid()) return event;
    int64_t kc = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    CGEventFlags flags = CGEventGetFlags(event);
    bool hasCmd = (flags & kCGEventFlagMaskCommand) != 0;
    if (kc == 53 && hasCmd) return NULL; // Never leak synthetic Cmd+Esc to any user app
    if ((kc == 42 || kc == 41 || kc == 39) &&
        (flags & (kCGEventFlagMaskCommand | kCGEventFlagMaskControl | kCGEventFlagMaskAlternate | kCGEventFlagMaskShift)) ==
        (kCGEventFlagMaskCommand | kCGEventFlagMaskControl | kCGEventFlagMaskAlternate | kCGEventFlagMaskShift)) {
      return NULL;
    }
  }
  return event;
}

static napi_value Install(napi_env env, napi_callback_info) {
  Class appCls = [NSApp class];
  Method mSym = class_getInstanceMethod(appCls, NSSelectorFromString(@"_handleSymbolicHotKey:"));
  if (mSym) g_origSymHK = method_setImplementation(mSym, (IMP)swiz_symHK);
  Method mAct = class_getInstanceMethod(appCls, @selector(isActive));
  if (mAct) g_origIsActive = method_setImplementation(mAct, (IMP)swiz_isActive);
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value SetFakeAppActive(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool active = false;
  napi_get_value_bool(env, argv[0], &active);
  g_useFakeActive = true;
  g_fakeActive = active ? YES : NO;
  [[NSNotificationCenter defaultCenter]
      postNotificationName:(active ? NSApplicationDidBecomeActiveNotification : NSApplicationDidResignActiveNotification)
                    object:NSApp];
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value InstallSafetyTap(napi_env env, napi_callback_info) {
  bool ok = false;
  if (!g_safetyTap) {
    CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventKeyUp);
    g_safetyTap = CGEventTapCreate(kCGAnnotatedSessionEventTap, kCGTailAppendEventTap,
                                   kCGEventTapOptionDefault, mask, SafetyTapCallback, nullptr);
    if (g_safetyTap) {
      g_safetyTapSrc = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, g_safetyTap, 0);
      CFRunLoopAddSource(CFRunLoopGetMain(), g_safetyTapSrc, kCFRunLoopCommonModes);
      CGEventTapEnable(g_safetyTap, true);
      ok = true;
    }
  } else {
    ok = true;
  }
  napi_value res; napi_get_boolean(env, ok, &res); return res;
}

static napi_value RemoveSafetyTap(napi_env env, napi_callback_info) {
  if (g_safetyTap) {
    CGEventTapEnable(g_safetyTap, false);
    if (g_safetyTapSrc) {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), g_safetyTapSrc, kCFRunLoopCommonModes);
      CFRelease(g_safetyTapSrc);
      g_safetyTapSrc = nullptr;
    }
    CFRelease(g_safetyTap);
    g_safetyTap = nullptr;
  }
  napi_value u; napi_get_undefined(env, &u); return u;
}

static napi_value PostHidKey(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t kc = 53; int64_t flags = 0;
  napi_get_value_uint32(env, argv[0], &kc);
  napi_get_value_int64(env, argv[1], &flags);
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  CGEventRef d = CGEventCreateKeyboardEvent(src, (CGKeyCode)kc, true);
  CGEventSetFlags(d, (CGEventFlags)flags);
  CGEventRef u = CGEventCreateKeyboardEvent(src, (CGKeyCode)kc, false);
  CGEventSetFlags(u, (CGEventFlags)flags);
  CGEventPost(kCGHIDEventTap, d);
  usleep(20000);
  CGEventPost(kCGHIDEventTap, u);
  CFRelease(d); CFRelease(u);
  if (src) CFRelease(src);
  napi_value r; napi_get_undefined(env, &r); return r;
}

static napi_value ProbeCmdEscExclusive(napi_env env, napi_callback_info) {
  EventHotKeyRef ref = nullptr;
  OSStatus err = RegisterEventHotKey(kVK_Escape, cmdKey, EventHotKeyID{'PRBE', 0x50524201},
                                     GetEventDispatcherTarget(), kEventHotKeyExclusive, &ref);
  if (err == noErr && ref) UnregisterEventHotKey(ref);
  napi_value r; napi_create_int32(env, (int32_t)err, &r); return r;
}

static napi_value SendSyntheticHotKey(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t sig = 0, id = 0;
  napi_get_value_uint32(env, argv[0], &sig);
  napi_get_value_uint32(env, argv[1], &id);
  EventRef ev = nullptr;
  OSStatus err = CreateEvent(nullptr, kEventClassKeyboard, kEventHotKeyPressed,
                             GetCurrentEventTime(), kEventAttributeNone, &ev);
  if (err == noErr && ev != nullptr) {
    EventHotKeyID hk = { (OSType)sig, (UInt32)id };
    err = SetEventParameter(ev, kEventParamDirectObject, typeEventHotKeyID, sizeof(hk), &hk);
    if (err == noErr) {
      err = SendEventToEventTarget(ev, GetEventDispatcherTarget());
    }
    ReleaseEvent(ev);
  }
  napi_value r; napi_create_int32(env, (int32_t)err, &r); return r;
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
    { "setFakeAppActive", 0, SetFakeAppActive, 0, 0, 0, napi_default, 0 },
    { "installSafetyTap", 0, InstallSafetyTap, 0, 0, 0, napi_default, 0 },
    { "removeSafetyTap", 0, RemoveSafetyTap, 0, 0, 0, napi_default, 0 },
    { "postKey", 0, PostKey, 0, 0, 0, napi_default, 0 },
    { "postHidKey", 0, PostHidKey, 0, 0, 0, napi_default, 0 },
    { "postFlags", 0, PostFlags, 0, 0, 0, napi_default, 0 },
    { "probeCmdEscExclusive", 0, ProbeCmdEscExclusive, 0, 0, 0, napi_default, 0 },
    { "sendSyntheticHotKey", 0, SendSyntheticHotKey, 0, 0, 0, napi_default, 0 },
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
          executorOpens: 0,
          projectsSelected: [],
          chatTabsSelected: [],
          rawDomKeys: [],
        };
        const getBinding = (id) => defaultBindingFor(actions.find(a => a.id === id) || {}, true);
        const dispatcher = createDispatcher({ getBinding, mac: true });
        dispatcher.pushScope('chat');
        dispatcher.register('settings.executor.open', () => {
          window.__state.executorOpens++;
        });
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

    // 10. Focus-scoped Command+Escape (Symbolic HotKey #260 / Game Overlay) via real WindowServer.
    //     Uses offscreen showInactive() + test-driver isActive swizzle (never steals user focus)
    //     and a kCGAnnotatedSessionEventTap safety net so synthetic HID events never leak.
    //     If another live app (e.g. the user's active FlopsDesktop window) already holds Cmd+Esc
    //     exclusively, skip posting HID Cmd+Esc so we never interact with the user's window.
    const nativeAddon = require(path.join(__dirname, '../native/mac-workspace-keys/bin', process.arch, 'workspace_key_monitor.node'));
    const FLWK_SIG = 0x464C574B; // 'FLWK'
    const FLWK_CMD_ESC_ID = 0x464C5701;
    let cmdEscHidVerified = false;
    let externalCmdEscExclusiveHolder = false;
    let gsPrimaryFired = 0;
    let gsSecondaryFired = 0;
    let gsAfterFired = 0;
    const gsPrimaryAccel = 'Command+Control+Option+Shift+;';
    const gsSecondaryAccel = "Command+Control+Option+Shift+'";
    const gsCtrlAccel = 'Command+Control+Option+Shift+\\';
    const safetyTapOk = driver.installSafetyTap();
    try {
      // Register TWO Electron globalShortcuts AFTER registerNativeWorkspaceKeys() — exact main.js order
      // (quickOpenGlobal registers primary -> Carbon id 0 and secondary -> Carbon id 1 AFTER nativeWorkspaceKeys).
      // Regression guard: Cmd+Esc MUST NOT trigger gsPrimary/gsSecondary (which starts voice input) or crash Electron.
      assert.equal(globalShortcut.register(gsPrimaryAccel, () => { gsPrimaryFired++; }), true);
      assert.equal(globalShortcut.register(gsSecondaryAccel, () => { gsSecondaryFired++; }), true);

      // Inactive app -> our process MUST NOT hold Cmd+Esc hotkey.
      driver.setFakeAppActive(false);
      await wait(40);
      assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'inactive app must NOT hold Cmd+Esc hotkey');
      const initialProbe = driver.probeCmdEscExclusive();
      externalCmdEscExclusiveHolder = initialProbe === -9878;

      if (!externalCmdEscExclusiveHolder) {
        assert.equal(initialProbe, 0, 'inactive app must NOT hold Cmd+Esc exclusive hotkey in WindowServer');
        if (safetyTapOk) {
          driver.postHidKey(53, CMD);
          await wait(160);
          st = await getState();
          assert.equal(st.executorOpens, 0, 'Cmd+Esc while app inactive must NOT trigger Executor');
          assert.equal(gsPrimaryFired, 0, 'Cmd+Esc while inactive must NOT trigger Electron globalShortcut #0');
          assert.equal(gsSecondaryFired, 0, 'Cmd+Esc while inactive must NOT trigger Electron globalShortcut #1');
        }

        // Active app + visible key mainWin -> exclusive Cmd+Esc IS held.
        mainWin.showInactive();
        driver.setFakeAppActive(true);
        driver.setKeyWindow(mainWin.getNativeWindowHandle());
        await wait(60);
        assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), true, 'active key mainWin must hold Cmd+Esc hotkey');
        assert.equal(driver.probeCmdEscExclusive(), -9878, 'active key mainWin must hold Cmd+Esc exclusive hotkey');

        if (safetyTapOk) {
          // Real HID Cmd+Esc goes through WindowServer -> GetEventDispatcherTarget -> browser:navigation-key -> settings.executor.open (once!),
          // and MUST NEVER reach Chromium's GlobalShortcutListenerMac on GetApplicationEventTarget.
          driver.postHidKey(53, CMD);
          await wait(180);
          st = await getState();
          assert.equal(st.executorOpens, 1, 'Cmd+Esc while active+key must open Executor exactly once via WindowServer');
          assert.equal(gsPrimaryFired, 0, 'Cmd+Esc must NOT fire Electron globalShortcut #0 (voice quick-open)');
          assert.equal(gsSecondaryFired, 0, 'Cmd+Esc must NOT fire Electron globalShortcut #1 (voice quick-open)');

          // Both Electron globalShortcuts MUST still work while Cmd+Esc is active.
          driver.postHidKey(41, CMD | CTRL | ALT | SHIFT);
          await wait(120);
          driver.postHidKey(39, CMD | CTRL | ALT | SHIFT);
          await wait(160);
          assert.equal(gsPrimaryFired, 1, 'Electron globalShortcut #0 must fire normally alongside Cmd+Esc');
          assert.equal(gsSecondaryFired, 1, 'Electron globalShortcut #1 must fire normally alongside Cmd+Esc');
          st = await getState();
          assert.equal(st.executorOpens, 1, 'Electron globalShortcuts must NOT trigger Executor');

          // Re-register globalShortcuts (simulates reregisterGlobalQuickOpenShortcut in settings):
          // Cmd+Esc must STILL stay isolated from Chromium's newly-installed application handler.
          globalShortcut.unregisterAll();
          gsPrimaryFired = 0;
          gsSecondaryFired = 0;
          assert.equal(globalShortcut.register(gsPrimaryAccel, () => { gsPrimaryFired++; }), true);
          assert.equal(globalShortcut.register(gsSecondaryAccel, () => { gsSecondaryFired++; }), true);
          await wait(40);
          driver.postHidKey(53, CMD);
          await wait(180);
          st = await getState();
          assert.equal(st.executorOpens, 2, 'Cmd+Esc must still open Executor after globalShortcut re-registration');
          assert.equal(gsPrimaryFired, 0, 'Cmd+Esc must NOT fire globalShortcut #0 after re-registration');
          assert.equal(gsSecondaryFired, 0, 'Cmd+Esc must NOT fire globalShortcut #1 after re-registration');

          // Non-matching modifiers (Cmd+Shift+Esc) must NOT trigger Cmd+Esc handler.
          driver.postHidKey(53, CMD | SHIFT);
          await wait(140);
          st = await getState();
          assert.equal(st.executorOpens, 2, 'Cmd+Shift+Esc must NOT trigger settings.executor.open');

          // Switching key window to otherWin immediately releases Cmd+Esc exclusive hotkey.
          driver.setKeyWindow(otherWin.getNativeWindowHandle());
          await wait(50);
          assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'resignKey must immediately release Cmd+Esc hotkey');
          assert.equal(driver.probeCmdEscExclusive(), 0, 'resignKey must immediately release Cmd+Esc hotkey in WindowServer');
          driver.postHidKey(53, CMD);
          await wait(160);
          st = await getState();
          assert.equal(st.executorOpens, 2, 'Cmd+Esc while another window is key must NOT open Executor');

          // Returning focus to mainWin re-acquires Cmd+Esc cleanly.
          driver.setKeyWindow(mainWin.getNativeWindowHandle());
          await wait(50);
          assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), true, 'becomeKey on mainWin must re-acquire Cmd+Esc hotkey');
          assert.equal(driver.probeCmdEscExclusive(), -9878, 'becomeKey on mainWin must re-acquire Cmd+Esc hotkey');
          driver.postHidKey(53, CMD);
          await wait(180);
          st = await getState();
          assert.equal(st.executorOpens, 3, 'Cmd+Esc after returning to mainWin must open Executor again');

          // Hiding mainWin (e.g. close-to-tray) immediately releases Cmd+Esc.
          mainWin.hide();
          await wait(50);
          assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'hide() must immediately release Cmd+Esc hotkey');
          assert.equal(driver.probeCmdEscExclusive(), 0, 'hide() must immediately release Cmd+Esc hotkey');
          driver.postHidKey(53, CMD);
          await wait(160);
          st = await getState();
          assert.equal(st.executorOpens, 3, 'Cmd+Esc while mainWin hidden must NOT open Executor');

          // Showing again + resignActive immediately releases Cmd+Esc.
          mainWin.showInactive();
          driver.setKeyWindow(mainWin.getNativeWindowHandle());
          await wait(50);
          assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), true);
          driver.setFakeAppActive(false);
          await wait(50);
          assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'resignActive must immediately release Cmd+Esc hotkey');
          assert.equal(driver.probeCmdEscExclusive(), 0, 'resignActive must immediately release Cmd+Esc hotkey');
          driver.postHidKey(53, CMD);
          await wait(160);
          st = await getState();
          assert.equal(st.executorOpens, 3, 'Cmd+Esc after resignActive must NOT open Executor');
          cmdEscHidVerified = true;
        } else {
          driver.setFakeAppActive(false);
          await wait(40);
          assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'resignActive must immediately release Cmd+Esc hotkey');
          assert.equal(driver.probeCmdEscExclusive(), 0, 'resignActive must immediately release Cmd+Esc hotkey');
        }
      } else {
        // Another live app holds Cmd+Esc exclusively: verify graceful degradation without throwing,
        // AND exercise the real addon's GetEventDispatcherTarget Carbon handler via in-process Carbon
        // dispatch (never touches WindowServer or the user's app) alongside live globalShortcuts.
        mainWin.showInactive();
        driver.setFakeAppActive(true);
        driver.setKeyWindow(mainWin.getNativeWindowHandle());
        await wait(80);
        assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'must not claim ownership when external exclusive holder exists');

        gsPrimaryFired = 0;
        gsSecondaryFired = 0;
        assert.equal(driver.sendSyntheticHotKey(FLWK_SIG, FLWK_CMD_ESC_ID), 0, 'GetEventDispatcherTarget handler must consume FLWK Cmd+Esc');
        await wait(140);
        st = await getState();
        assert.equal(st.executorOpens, 1, 'Carbon FLWK Cmd+Esc must open Executor');
        assert.equal(gsPrimaryFired, 0, 'Carbon FLWK Cmd+Esc must NOT fire Electron globalShortcut #0');
        assert.equal(gsSecondaryFired, 0, 'Carbon FLWK Cmd+Esc must NOT fire Electron globalShortcut #1');

        // Re-register globalShortcuts and verify isolation still holds.
        globalShortcut.unregisterAll();
        assert.equal(globalShortcut.register(gsPrimaryAccel, () => { gsPrimaryFired++; }), true);
        assert.equal(globalShortcut.register(gsSecondaryAccel, () => { gsSecondaryFired++; }), true);
        await wait(40);
        assert.equal(driver.sendSyntheticHotKey(FLWK_SIG, FLWK_CMD_ESC_ID), 0, 'GetEventDispatcherTarget handler must stay upstream after globalShortcut re-register');
        await wait(140);
        st = await getState();
        assert.equal(st.executorOpens, 2, 'Carbon FLWK Cmd+Esc must still open Executor after globalShortcut re-register');
        assert.equal(gsPrimaryFired, 0, 'Carbon FLWK Cmd+Esc must NOT fire globalShortcut #0 after re-register');
        assert.equal(gsSecondaryFired, 0, 'Carbon FLWK Cmd+Esc must NOT fire globalShortcut #1 after re-register');

        // Inactive app: stray FLWK Carbon event must be swallowed safely without crashing or firing globalShortcut.
        driver.setFakeAppActive(false);
        await wait(40);
        assert.equal(driver.sendSyntheticHotKey(FLWK_SIG, FLWK_CMD_ESC_ID), 0, 'stray FLWK Cmd+Esc while inactive must still be swallowed safely');
        await wait(100);
        st = await getState();
        assert.equal(st.executorOpens, 2, 'stray FLWK Cmd+Esc while inactive must NOT open Executor');
        assert.equal(gsPrimaryFired, 0);
        assert.equal(gsSecondaryFired, 0);
      }

      // Electron globalShortcut coexistence (always verified via real WindowServer on unused kc=41/39).
      if (safetyTapOk) {
        gsPrimaryFired = 0;
        gsSecondaryFired = 0;
        driver.postHidKey(41, CMD | CTRL | ALT | SHIFT);
        await wait(120);
        driver.postHidKey(39, CMD | CTRL | ALT | SHIFT);
        await wait(160);
        assert.equal(gsPrimaryFired, 1, 'Electron globalShortcut #0 must keep firing alongside native Cmd+Esc handler');
        assert.equal(gsSecondaryFired, 1, 'Electron globalShortcut #1 must keep firing alongside native Cmd+Esc handler');
      }
    } finally {
      globalShortcut.unregisterAll();
      driver.setFakeAppActive(false);
      driver.removeSafetyTap();
      mainWin.hide();
    }

    nativeWorkspaceKeys.stop();
    assert.equal(nativeAddon.isCommandEscapeHotKeyActive(), false, 'stop() must leave Cmd+Esc hotkey unregistered');
    if (safetyTapOk) {
      assert.equal(globalShortcut.register(gsCtrlAccel, () => { gsAfterFired++; }), true);
      await wait(40);
      driver.installSafetyTap();
      driver.postHidKey(42, CMD | CTRL | ALT | SHIFT);
      await wait(180);
      driver.removeSafetyTap();
      assert.equal(gsAfterFired, 1, 'Electron globalShortcut must remain healthy after stop()');
      globalShortcut.unregister(gsCtrlAccel);
    }
    otherWin.destroy();
    mainWin.destroy();
    console.log(JSON.stringify({
      ok: true,
      arch: process.arch,
      electron: process.versions.electron,
      sidebarToggles: st.sidebarToggles,
      executorOpens: st.executorOpens,
      cmdEscHidVerified,
      externalCmdEscExclusiveHolder,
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
        ...(cmdEscHidVerified
          ? [
              'cmd+escape-focus-scoped-windowserver-hotkey',
              'cmd+escape-release-on-resign-hide-inactive-stop',
            ]
          : ['cmd+escape-external-exclusive-graceful-degrade', 'cmd+escape-dispatcher-target-isolation']),
        'global-shortcut-coexistence',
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
