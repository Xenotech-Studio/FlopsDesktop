#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <node_api.h>
#include <cstring>
#include <memory>
#include <string>

// Main-process, application-local macOS key monitor for:
// 1. Workspace prefix shortcuts (Command + physical key to the left of 1, plus
//    held-prefix digits 1-9) via [NSEvent addLocalMonitorForEventsMatchingMask:],
//    intercepting before AppKit's -[NSApplication _handleSymbolicHotKey:]
//    (Symbolic HotKey #27/#220) and Chromium's RenderWidgetHostViewCocoa filter.
// 2. Command+Escape via a strictly focus-scoped Carbon RegisterEventHotKey
//    (kEventHotKeyExclusive), registered ONLY while the attached main NSWindow
//    is visible, active, key, unminiaturized, and sheet-free, and immediately
//    unregistered on blur/resign/hide/miniaturize/sheet/close/quit. On macOS
//    26+, /usr/libexec/GamePolicyAgent registers Symbolic HotKey #260 (Game
//    Overlay, Cmd+Esc) non-exclusively at WindowServer level, consuming the key
//    before NSEvent local monitors can see it; exclusive focus-scoped Carbon
//    registration claims Cmd+Esc only while Flops main window has focus without
//    Accessibility permissions or modifying system shortcut settings.
// 3. Non-swallowing Command + ArrowLeft/ArrowRight keyUp relay: macOS AppKit's
//    -[NSApplication sendEvent:] drops NSEventTypeKeyUp while Command is held,
//    so Chromium DOM never sees ArrowLeft/ArrowRight keyup until Command lifts.
//    Relaying keyUp here lets conversation tab hold-repeat stop immediately on
//    arrow release without swallowing the event or affecting other apps/windows.
namespace {

// Use a distinctive EventHotKeyID AND target GetEventDispatcherTarget() rather
// than GetApplicationEventTarget(). Electron/Chromium's GlobalShortcutListenerMac
// installs its kEventHotKeyPressed handler on GetApplicationEventTarget() (often
// AFTER this addon starts, placing it ahead of us in Carbon's LIFO chain),
// dispatches solely by EventHotKeyID.id (0, 1, ...) without validating signature,
// and CHECK-crashes on unknown IDs. Targeting GetEventDispatcherTarget() handles
// {'FLWK', 0x464C5701} upstream of GetApplicationEventTarget() regardless of
// globalShortcut registration/re-registration order while forwarding all other
// Carbon hotkeys untouched via eventNotHandledErr.
constexpr OSType kCmdEscHotKeySignature = 'FLWK';
constexpr UInt32 kCmdEscHotKeyId = 0x464C5701;

struct KeyPayload {
  std::string type;
  std::string key;
  std::string code;
  bool repeat = false;
  bool metaKey = false;
  bool altKey = false;
  bool ctrlKey = false;
  bool shiftKey = false;
  NSInteger windowNumber = 0;
};

static id g_monitor = nil;
static NSMutableArray* g_windowObservers = nil;
static NSMutableArray* g_appObservers = nil;
static __weak NSView* g_targetView = nil;
static napi_threadsafe_function g_tsfn = nullptr;
static EventHandlerRef g_hotKeyHandler = nullptr;
static EventHotKeyRef g_cmdEscHotKey = nullptr;
static uint64_t g_hotKeySyncGen = 0;
static bool g_started = false;
static bool g_prefixHeld = false;
static bool g_suppressBackquoteUp = false;

static void ResetPrefixState() {
  g_prefixHeld = false;
  g_suppressBackquoteUp = false;
}

static void UnregisterCommandEscapeHotKey() {
  g_hotKeySyncGen++;
  if (g_cmdEscHotKey != nullptr) {
    UnregisterEventHotKey(g_cmdEscHotKey);
    g_cmdEscHotKey = nullptr;
  }
}

static bool ShouldHoldCommandEscapeHotKey() {
  if (!g_started || g_hotKeyHandler == nullptr) return false;
  NSView* view = g_targetView;
  NSWindow* targetWindow = view ? view.window : nil;
  if (!targetWindow) return false;
  if (![NSApp isActive]) return false;
  if (!targetWindow.isKeyWindow) return false;
  if (!targetWindow.isVisible || targetWindow.isMiniaturized) return false;
  if (targetWindow.attachedSheet != nil) return false;
  return true;
}

static void TryRegisterCommandEscapeHotKey(bool allowRetry) {
  if (![NSThread isMainThread]) return;
  if (!ShouldHoldCommandEscapeHotKey() || g_cmdEscHotKey != nullptr) return;
  EventHotKeyID hkID = { kCmdEscHotKeySignature, kCmdEscHotKeyId };
  EventHotKeyRef ref = nullptr;
  OSStatus status = RegisterEventHotKey(
      kVK_Escape,
      cmdKey,
      hkID,
      GetEventDispatcherTarget(),
      kEventHotKeyExclusive,
      &ref);
  if (status == noErr && ref != nullptr) {
    g_cmdEscHotKey = ref;
    return;
  }
  // If another Flops instance just resigned active, allow one brief retry on
  // the main queue before giving up cleanly.
  if (allowRetry && status == eventHotKeyExistsErr) {
    uint64_t gen = ++g_hotKeySyncGen;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
      if (g_hotKeySyncGen != gen) return;
      TryRegisterCommandEscapeHotKey(false);
    });
  }
}

static void SyncCommandEscapeHotKey() {
  if (![NSThread isMainThread]) return;
  if (ShouldHoldCommandEscapeHotKey()) {
    TryRegisterCommandEscapeHotKey(true);
  } else {
    UnregisterCommandEscapeHotKey();
  }
}

static bool IsPhysicalBackquoteKey(unsigned short keyCode) {
  // ANSI: kVK_ANSI_Grave (50) is left of 1.
  // ISO:  kVK_ISO_Section (10) is left of 1 (ANSI keyboards never emit keyCode 10),
  //       while kVK_ANSI_Grave (50) is next to Z. Accept both as normalized Backquote.
  return keyCode == kVK_ANSI_Grave || keyCode == kVK_ISO_Section;
}

static bool MapPhysicalDigit(unsigned short keyCode, const char** outCode, const char** outKey) {
  switch (keyCode) {
    case kVK_ANSI_1: *outCode = "Digit1"; *outKey = "1"; return true;
    case kVK_ANSI_2: *outCode = "Digit2"; *outKey = "2"; return true;
    case kVK_ANSI_3: *outCode = "Digit3"; *outKey = "3"; return true;
    case kVK_ANSI_4: *outCode = "Digit4"; *outKey = "4"; return true;
    case kVK_ANSI_5: *outCode = "Digit5"; *outKey = "5"; return true;
    case kVK_ANSI_6: *outCode = "Digit6"; *outKey = "6"; return true;
    case kVK_ANSI_7: *outCode = "Digit7"; *outKey = "7"; return true;
    case kVK_ANSI_8: *outCode = "Digit8"; *outKey = "8"; return true;
    case kVK_ANSI_9: *outCode = "Digit9"; *outKey = "9"; return true;
    case kVK_ANSI_Keypad1: *outCode = "Numpad1"; *outKey = "1"; return true;
    case kVK_ANSI_Keypad2: *outCode = "Numpad2"; *outKey = "2"; return true;
    case kVK_ANSI_Keypad3: *outCode = "Numpad3"; *outKey = "3"; return true;
    case kVK_ANSI_Keypad4: *outCode = "Numpad4"; *outKey = "4"; return true;
    case kVK_ANSI_Keypad5: *outCode = "Numpad5"; *outKey = "5"; return true;
    case kVK_ANSI_Keypad6: *outCode = "Numpad6"; *outKey = "6"; return true;
    case kVK_ANSI_Keypad7: *outCode = "Numpad7"; *outKey = "7"; return true;
    case kVK_ANSI_Keypad8: *outCode = "Numpad8"; *outKey = "8"; return true;
    case kVK_ANSI_Keypad9: *outCode = "Numpad9"; *outKey = "9"; return true;
    default: return false;
  }
}

static void SetStringProp(napi_env env, napi_value obj, const char* name, const std::string& val) {
  napi_value v = nullptr;
  if (napi_create_string_utf8(env, val.c_str(), val.size(), &v) == napi_ok) {
    napi_set_named_property(env, obj, name, v);
  }
}

static void SetBoolProp(napi_env env, napi_value obj, const char* name, bool val) {
  napi_value v = nullptr;
  if (napi_get_boolean(env, val, &v) == napi_ok) {
    napi_set_named_property(env, obj, name, v);
  }
}

static void SetNumberProp(napi_env env, napi_value obj, const char* name, double val) {
  napi_value v = nullptr;
  if (napi_create_double(env, val, &v) == napi_ok) {
    napi_set_named_property(env, obj, name, v);
  }
}

static void CallJsCallback(napi_env env, napi_value jsCallback, void* /*context*/, void* data) {
  std::unique_ptr<KeyPayload> payload(static_cast<KeyPayload*>(data));
  if (env == nullptr || jsCallback == nullptr || !payload) return;

  napi_value obj = nullptr;
  if (napi_create_object(env, &obj) != napi_ok) return;
  SetStringProp(env, obj, "type", payload->type);
  SetStringProp(env, obj, "key", payload->key);
  SetStringProp(env, obj, "code", payload->code);
  SetBoolProp(env, obj, "repeat", payload->repeat);
  SetBoolProp(env, obj, "metaKey", payload->metaKey);
  SetBoolProp(env, obj, "altKey", payload->altKey);
  SetBoolProp(env, obj, "ctrlKey", payload->ctrlKey);
  SetBoolProp(env, obj, "shiftKey", payload->shiftKey);
  SetNumberProp(env, obj, "windowNumber", static_cast<double>(payload->windowNumber));

  napi_value global = nullptr;
  napi_get_global(env, &global);
  napi_value argv[1] = { obj };
  napi_call_function(env, global, jsCallback, 1, argv, nullptr);
}

static void EmitPayload(std::unique_ptr<KeyPayload> payload) {
  if (!g_tsfn || !payload) return;
  KeyPayload* raw = payload.release();
  if (napi_call_threadsafe_function(g_tsfn, raw, napi_tsfn_nonblocking) != napi_ok) {
    delete raw;
  }
}

static OSStatus HandleCommandEscapeHotKey(EventHandlerCallRef /*next*/, EventRef event, void* /*userData*/) {
  EventHotKeyID hkID = { 0, 0 };
  if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, nullptr, sizeof(hkID), nullptr, &hkID) != noErr) {
    return eventNotHandledErr;
  }
  if (hkID.signature != kCmdEscHotKeySignature || hkID.id != kCmdEscHotKeyId) {
    // Must pass all other Carbon hotkeys (e.g. Electron's globalShortcut) along the chain.
    return eventNotHandledErr;
  }
  if (!ShouldHoldCommandEscapeHotKey()) {
    UnregisterCommandEscapeHotKey();
    return noErr;
  }
  NSView* view = g_targetView;
  NSWindow* targetWindow = view ? view.window : nil;
  if (!targetWindow) {
    UnregisterCommandEscapeHotKey();
    return noErr;
  }
  auto payload = std::make_unique<KeyPayload>();
  payload->type = "keydown";
  payload->key = "Escape";
  payload->code = "Escape";
  payload->repeat = false;
  payload->metaKey = true;
  payload->altKey = false;
  payload->ctrlKey = false;
  payload->shiftKey = false;
  payload->windowNumber = targetWindow.windowNumber;
  EmitPayload(std::move(payload));
  return noErr;
}

static void RemoveObserverList(NSMutableArray* __strong& list) {
  if (list != nil) {
    NSNotificationCenter* nc = [NSNotificationCenter defaultCenter];
    for (id obs in list) {
      [nc removeObserver:obs];
    }
    [list removeAllObjects];
    list = nil;
  }
}

static void RemoveWindowObserver() {
  RemoveObserverList(g_windowObservers);
}

static void StopInternal() {
  g_started = false;
  ResetPrefixState();
  UnregisterCommandEscapeHotKey();
  g_targetView = nil;
  RemoveWindowObserver();
  RemoveObserverList(g_appObservers);
  if (g_hotKeyHandler != nullptr) {
    RemoveEventHandler(g_hotKeyHandler);
    g_hotKeyHandler = nullptr;
  }
  if (g_monitor != nil) {
    [NSEvent removeMonitor:g_monitor];
    g_monitor = nil;
  }
  if (g_tsfn != nullptr) {
    napi_release_threadsafe_function(g_tsfn, napi_tsfn_abort);
    g_tsfn = nullptr;
  }
}

static void CleanupHook(void* /*arg*/) {
  StopInternal();
}

static napi_value SetWindow(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = { nullptr };
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  bool isBuffer = false;
  if (![NSThread isMainThread] || argc != 1 || napi_is_buffer(env, argv[0], &isBuffer) != napi_ok || !isBuffer) {
    napi_throw_type_error(env, nullptr, "Expected main-thread NSView handle buffer");
    return nullptr;
  }
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, argv[0], &data, &length) != napi_ok || length != sizeof(void*)) {
    napi_throw_type_error(env, nullptr, "Invalid NSView handle size");
    return nullptr;
  }
  void* pointer = nullptr;
  std::memcpy(&pointer, data, sizeof(pointer));
  NSView* view = (__bridge NSView*)pointer;
  g_targetView = view;
  ResetPrefixState();
  UnregisterCommandEscapeHotKey();
  RemoveWindowObserver();

  NSWindow* targetWindow = view ? view.window : nil;
  if (targetWindow != nil) {
    NSNotificationCenter* nc = [NSNotificationCenter defaultCenter];
    g_windowObservers = [NSMutableArray array];
    [g_windowObservers addObject:[nc addObserverForName:NSWindowDidBecomeKeyNotification
                                                 object:targetWindow
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification* note) {
                                               SyncCommandEscapeHotKey();
                                             }]];
    [g_windowObservers addObject:[nc addObserverForName:NSWindowDidResignKeyNotification
                                                 object:targetWindow
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification* note) {
                                               ResetPrefixState();
                                               UnregisterCommandEscapeHotKey();
                                             }]];
    [g_windowObservers addObject:[nc addObserverForName:NSWindowWillCloseNotification
                                                 object:targetWindow
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification* note) {
                                               ResetPrefixState();
                                               UnregisterCommandEscapeHotKey();
                                             }]];
    [g_windowObservers addObject:[nc addObserverForName:NSWindowWillMiniaturizeNotification
                                                 object:targetWindow
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification* note) {
                                               ResetPrefixState();
                                               UnregisterCommandEscapeHotKey();
                                             }]];
    [g_windowObservers addObject:[nc addObserverForName:NSWindowWillBeginSheetNotification
                                                 object:targetWindow
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification* note) {
                                               UnregisterCommandEscapeHotKey();
                                             }]];
    [g_windowObservers addObject:[nc addObserverForName:NSWindowDidEndSheetNotification
                                                 object:targetWindow
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification* note) {
                                               SyncCommandEscapeHotKey();
                                             }]];
    SyncCommandEscapeHotKey();
  }
  napi_value result = nullptr;
  napi_create_double(env, targetWindow ? static_cast<double>(targetWindow.windowNumber) : 0.0, &result);
  return result;
}

static napi_value ResetPrefix(napi_env env, napi_callback_info /*info*/) {
  ResetPrefixState();
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value SyncHotKeys(napi_env env, napi_callback_info /*info*/) {
  SyncCommandEscapeHotKey();
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value IsCommandEscapeHotKeyActive(napi_env env, napi_callback_info /*info*/) {
  napi_value result = nullptr;
  napi_get_boolean(env, g_cmdEscHotKey != nullptr, &result);
  return result;
}

static napi_value Start(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = { nullptr };
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  napi_valuetype cbType = napi_undefined;
  if (![NSThread isMainThread] || argc != 1 ||
      napi_typeof(env, argv[0], &cbType) != napi_ok || cbType != napi_function ||
      g_monitor != nil) {
    napi_throw_error(env, nullptr, "Expected one main-thread callback and no active monitor");
    return nullptr;
  }

  napi_value resourceName = nullptr;
  napi_create_string_utf8(env, "Flops mac workspace keys", NAPI_AUTO_LENGTH, &resourceName);
  if (napi_create_threadsafe_function(env, argv[0], nullptr, resourceName, 0, 1,
                                      nullptr, nullptr, nullptr, CallJsCallback, &g_tsfn) != napi_ok) {
    g_tsfn = nullptr;
    napi_throw_error(env, nullptr, "Failed to create threadsafe function");
    return nullptr;
  }
  // Do not keep the Node event loop alive by itself on shutdown.
  napi_unref_threadsafe_function(env, g_tsfn);

  EventTypeSpec hotKeySpec = { kEventClassKeyboard, kEventHotKeyPressed };
  if (InstallEventHandler(GetEventDispatcherTarget(),
                          NewEventHandlerUPP(HandleCommandEscapeHotKey),
                          1,
                          &hotKeySpec,
                          nullptr,
                          &g_hotKeyHandler) != noErr) {
    g_hotKeyHandler = nullptr;
  }

  NSNotificationCenter* nc = [NSNotificationCenter defaultCenter];
  g_appObservers = [NSMutableArray array];
  [g_appObservers addObject:[nc addObserverForName:NSApplicationDidBecomeActiveNotification
                                            object:NSApp
                                             queue:nil
                                        usingBlock:^(__unused NSNotification* note) {
                                          SyncCommandEscapeHotKey();
                                        }]];
  [g_appObservers addObject:[nc addObserverForName:NSApplicationDidResignActiveNotification
                                            object:NSApp
                                             queue:nil
                                        usingBlock:^(__unused NSNotification* note) {
                                          ResetPrefixState();
                                          UnregisterCommandEscapeHotKey();
                                        }]];
  [g_appObservers addObject:[nc addObserverForName:NSApplicationDidHideNotification
                                            object:NSApp
                                             queue:nil
                                        usingBlock:^(__unused NSNotification* note) {
                                          ResetPrefixState();
                                          UnregisterCommandEscapeHotKey();
                                        }]];
  [g_appObservers addObject:[nc addObserverForName:NSApplicationWillTerminateNotification
                                            object:NSApp
                                             queue:nil
                                        usingBlock:^(__unused NSNotification* note) {
                                          UnregisterCommandEscapeHotKey();
                                        }]];
  g_started = true;

  NSEventMask mask = NSEventMaskKeyDown | NSEventMaskKeyUp | NSEventMaskFlagsChanged;
  g_monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent*(NSEvent* event) {
    if (!event) return event;
    NSView* view = g_targetView;
    NSWindow* targetWindow = view ? view.window : nil;
    if (!targetWindow) {
      ResetPrefixState();
      return event;
    }

    NSEventModifierFlags mods = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    bool meta = (mods & NSEventModifierFlagCommand) != 0;
    bool alt = (mods & NSEventModifierFlagOption) != 0;
    bool ctrl = (mods & NSEventModifierFlagControl) != 0;
    bool shift = (mods & NSEventModifierFlagShift) != 0;
    bool cleanCommand = meta && !alt && !ctrl;
    NSEventType type = event.type;

    if (type == NSEventTypeFlagsChanged) {
      if (g_prefixHeld && !meta) {
        g_prefixHeld = false;
        g_suppressBackquoteUp = true;
        auto payload = std::make_unique<KeyPayload>();
        payload->type = "keyup";
        payload->key = "Meta";
        payload->code = (event.keyCode == kVK_RightCommand) ? "MetaRight" : "MetaLeft";
        payload->repeat = false;
        payload->metaKey = false;
        payload->altKey = alt;
        payload->ctrlKey = ctrl;
        payload->shiftKey = shift;
        payload->windowNumber = targetWindow.windowNumber;
        EmitPayload(std::move(payload));
      }
      // Never swallow FlagsChanged so Chromium/AppKit keep modifier state in sync.
      return event;
    }

    // Scope keyDown/keyUp strictly to the attached main window (covers both shell
    // and embedded WebContentsViews inside mainWindow, without affecting other
    // Flops windows like DevTools or dialogs).
    NSWindow* eventWindow = event.window ?: [NSApp keyWindow];
    if (eventWindow != targetWindow) {
      return event;
    }

    unsigned short keyCode = event.keyCode;
    bool backquote = IsPhysicalBackquoteKey(keyCode);

    if (type == NSEventTypeKeyDown) {
      if (backquote && cleanCommand) {
        g_suppressBackquoteUp = false;
        bool isRepeat = event.isARepeat;
        if (!isRepeat) {
          g_prefixHeld = true;
          auto payload = std::make_unique<KeyPayload>();
          payload->type = "keydown";
          payload->key = "`";
          payload->code = "Backquote";
          payload->repeat = false;
          payload->metaKey = true;
          payload->altKey = false;
          payload->ctrlKey = false;
          payload->shiftKey = shift;
          payload->windowNumber = targetWindow.windowNumber;
          EmitPayload(std::move(payload));
        }
        return nil;
      }

      if (g_prefixHeld && cleanCommand) {
        const char* digitCode = nullptr;
        const char* digitKey = nullptr;
        if (MapPhysicalDigit(keyCode, &digitCode, &digitKey)) {
          if (!event.isARepeat) {
            auto payload = std::make_unique<KeyPayload>();
            payload->type = "keydown";
            payload->key = digitKey;
            payload->code = digitCode;
            payload->repeat = false;
            payload->metaKey = true;
            payload->altKey = false;
            payload->ctrlKey = false;
            payload->shiftKey = shift;
            payload->windowNumber = targetWindow.windowNumber;
            EmitPayload(std::move(payload));
          }
          return nil;
        }
      }
      return event;
    }

    if (type == NSEventTypeKeyUp) {
      if (meta && (keyCode == kVK_LeftArrow || keyCode == kVK_RightArrow)) {
        const char* arrowName = (keyCode == kVK_LeftArrow) ? "ArrowLeft" : "ArrowRight";
        auto payload = std::make_unique<KeyPayload>();
        payload->type = "keyup";
        payload->key = arrowName;
        payload->code = arrowName;
        payload->repeat = false;
        payload->metaKey = true;
        payload->altKey = alt;
        payload->ctrlKey = ctrl;
        payload->shiftKey = shift;
        payload->windowNumber = targetWindow.windowNumber;
        EmitPayload(std::move(payload));
        return event;
      }

      if (backquote) {
        if (g_prefixHeld) {
          g_prefixHeld = false;
          g_suppressBackquoteUp = false;
          auto payload = std::make_unique<KeyPayload>();
          payload->type = "keyup";
          payload->key = "`";
          payload->code = "Backquote";
          payload->repeat = false;
          payload->metaKey = meta;
          payload->altKey = alt;
          payload->ctrlKey = ctrl;
          payload->shiftKey = shift;
          payload->windowNumber = targetWindow.windowNumber;
          EmitPayload(std::move(payload));
          return nil;
        }
        if (g_suppressBackquoteUp) {
          g_suppressBackquoteUp = false;
          return nil;
        }
      }

      if (g_prefixHeld) {
        const char* digitCode = nullptr;
        const char* digitKey = nullptr;
        if (MapPhysicalDigit(keyCode, &digitCode, &digitKey)) {
          return nil;
        }
      }
      return event;
    }

    return event;
  }];

  if (g_monitor == nil) {
    StopInternal();
    napi_throw_error(env, nullptr, "Local key monitor registration failed");
    return nullptr;
  }

  napi_value ok = nullptr;
  napi_get_boolean(env, true, &ok);
  return ok;
}

static napi_value Stop(napi_env env, napi_callback_info /*info*/) {
  StopInternal();
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    { "start", nullptr, Start, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
    { "setWindow", nullptr, SetWindow, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
    { "resetPrefix", nullptr, ResetPrefix, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
    { "syncHotKeys", nullptr, SyncHotKeys, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
    { "isCommandEscapeHotKeyActive", nullptr, IsCommandEscapeHotKeyActive, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
    { "stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  napi_add_env_cleanup_hook(env, CleanupHook, nullptr);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
