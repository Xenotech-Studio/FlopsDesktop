#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#include <node_api.h>
#include <cstring>
#include <memory>
#include <string>

// Main-process, application-local AppKit NSEvent monitor for macOS workspace
// prefix shortcuts (Command + physical key to the left of 1, plus held-prefix
// digits 1-9). Runs strictly inside this process without Accessibility access
// and only intercepts events targeting the attached main NSWindow, before both
// AppKit's -[NSApplication _handleSymbolicHotKey:] (Symbolic HotKey #27/#220)
// and Chromium's RenderWidgetHostViewCocoa symbolic-hotkey filter.
namespace {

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
static id g_resignKeyObserver = nil;
static id g_resignActiveObserver = nil;
static __weak NSView* g_targetView = nil;
static napi_threadsafe_function g_tsfn = nullptr;
static bool g_prefixHeld = false;
static bool g_suppressBackquoteUp = false;

static void ResetPrefixState() {
  g_prefixHeld = false;
  g_suppressBackquoteUp = false;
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

static void RemoveWindowObserver() {
  if (g_resignKeyObserver != nil) {
    [[NSNotificationCenter defaultCenter] removeObserver:g_resignKeyObserver];
    g_resignKeyObserver = nil;
  }
}

static void StopInternal() {
  ResetPrefixState();
  g_targetView = nil;
  RemoveWindowObserver();
  if (g_resignActiveObserver != nil) {
    [[NSNotificationCenter defaultCenter] removeObserver:g_resignActiveObserver];
    g_resignActiveObserver = nil;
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
  RemoveWindowObserver();

  NSWindow* targetWindow = view ? view.window : nil;
  if (targetWindow != nil) {
    g_resignKeyObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:NSWindowDidResignKeyNotification
                    object:targetWindow
                     queue:nil
                usingBlock:^(__unused NSNotification* note) {
                  ResetPrefixState();
                }];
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

  g_resignActiveObserver = [[NSNotificationCenter defaultCenter]
      addObserverForName:NSApplicationDidResignActiveNotification
                  object:NSApp
                   queue:nil
              usingBlock:^(__unused NSNotification* note) {
                ResetPrefixState();
              }];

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
    { "stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr },
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  napi_add_env_cleanup_hook(env, CleanupHook, nullptr);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
