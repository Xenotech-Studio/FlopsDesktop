#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <Security/Security.h>
#include <dlfcn.h>
#include <libproc.h>
#include <node_api.h>
#include <unistd.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr uint32_t kModShift = 1u << 0;
constexpr uint32_t kModCtrl = 1u << 1;
constexpr uint32_t kModAlt = 1u << 2;
constexpr uint32_t kModCmd = 1u << 3;

using ResponsibilityFn = pid_t (*)(pid_t);

pid_t QueryResponsiblePid(pid_t pid) {
  static ResponsibilityFn fn = nullptr;
  static bool resolved = false;
  if (!resolved) {
    resolved = true;
    void* handle = dlopen("/usr/lib/system/libquarantine.dylib", RTLD_LAZY);
    if (handle) {
      fn = reinterpret_cast<ResponsibilityFn>(
          dlsym(handle, "responsibility_get_pid_responsible_for_pid"));
    }
  }
  if (!fn) {
    return -1;
  }
  return fn(pid);
}

std::string QueryPidPath(pid_t pid) {
  if (pid <= 0) {
    return "";
  }
  char pathbuf[PROC_PIDPATHINFO_MAXSIZE];
  int ret = proc_pidpath(pid, pathbuf, sizeof(pathbuf));
  if (ret <= 0) {
    return "";
  }
  return std::string(pathbuf, static_cast<size_t>(ret));
}

CGEventFlags ModifierMaskToCGFlags(uint32_t mask) {
  CGEventFlags flags = 0;
  if (mask & kModShift) flags |= kCGEventFlagMaskShift;
  if (mask & kModCtrl) flags |= kCGEventFlagMaskControl;
  if (mask & kModAlt) flags |= kCGEventFlagMaskAlternate;
  if (mask & kModCmd) flags |= kCGEventFlagMaskCommand;
  return flags;
}

std::vector<CGKeyCode> ModifierKeyCodes(uint32_t mask) {
  std::vector<CGKeyCode> keys;
  if (mask & kModCmd) keys.push_back(static_cast<CGKeyCode>(kVK_Command));
  if (mask & kModCtrl) keys.push_back(static_cast<CGKeyCode>(kVK_Control));
  if (mask & kModAlt) keys.push_back(static_cast<CGKeyCode>(kVK_Option));
  if (mask & kModShift) keys.push_back(static_cast<CGKeyCode>(kVK_Shift));
  return keys;
}

void PostModifierTransition(CGEventSourceRef source, uint32_t mask, bool down) {
  const auto codes = ModifierKeyCodes(mask);
  const CGEventFlags flags = down ? ModifierMaskToCGFlags(mask) : 0;
  if (down) {
    for (CGKeyCode kc : codes) {
      CGEventRef ev = CGEventCreateKeyboardEvent(source, kc, true);
      if (ev) {
        CGEventSetFlags(ev, flags);
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
    }
  } else {
    for (auto it = codes.rbegin(); it != codes.rend(); ++it) {
      CGEventRef ev = CGEventCreateKeyboardEvent(source, *it, false);
      if (ev) {
        CGEventSetFlags(ev, 0);
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
    }
  }
}

void SetPropBool(napi_env env, napi_value obj, const char* key, bool val) {
  napi_value v;
  napi_get_boolean(env, val, &v);
  napi_set_named_property(env, obj, key, v);
}

void SetPropInt32(napi_env env, napi_value obj, const char* key, int32_t val) {
  napi_value v;
  napi_create_int32(env, val, &v);
  napi_set_named_property(env, obj, key, v);
}

void SetPropDouble(napi_env env, napi_value obj, const char* key, double val) {
  napi_value v;
  napi_create_double(env, val, &v);
  napi_set_named_property(env, obj, key, v);
}

void SetPropString(napi_env env, napi_value obj, const char* key, const std::string& val) {
  napi_value v;
  napi_create_string_utf8(env, val.c_str(), val.size(), &v);
  napi_set_named_property(env, obj, key, v);
}

napi_value MakeErrorResult(napi_env env, const char* errorCode, const std::string& message) {
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", false);
  SetPropString(env, obj, "errorCode", errorCode);
  SetPropString(env, obj, "error", message);
  return obj;
}

napi_value MakeOkResult(napi_env env) {
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", true);
  return obj;
}

bool RequireAccessibility(napi_env env, napi_value* outErr) {
  if (AXIsProcessTrusted()) {
    return true;
  }
  *outErr = MakeErrorResult(
      env,
      "accessibility_denied",
      "macOS Accessibility permission is not granted for the current responsible process.");
  return false;
}

std::string CFStringToUtf8(CFStringRef str) {
  if (!str) return "";
  CFIndex length = CFStringGetLength(str);
  CFIndex maxSize = CFStringGetMaximumSizeForEncoding(length, kCFStringEncodingUTF8) + 1;
  std::string out(static_cast<size_t>(maxSize), '\0');
  if (!CFStringGetCString(str, out.data(), maxSize, kCFStringEncodingUTF8)) {
    return "";
  }
  out.resize(std::strlen(out.c_str()));
  return out;
}

struct SelfSigningInfo {
  bool inspected = false;
  bool isAdHocSigned = false;
  std::string teamId;
  std::string identifier;
};

SelfSigningInfo QuerySelfSigningInfo() {
  SelfSigningInfo result;
  SecCodeRef selfCode = nullptr;
  if (SecCodeCopySelf(kSecCSDefaultFlags, &selfCode) != errSecSuccess || !selfCode) {
    return result;
  }
  CFDictionaryRef info = nullptr;
  if (SecCodeCopySigningInformation(selfCode, kSecCSSigningInformation, &info) == errSecSuccess && info) {
    result.inspected = true;
    CFNumberRef flagsNum = reinterpret_cast<CFNumberRef>(CFDictionaryGetValue(info, kSecCodeInfoFlags));
    if (flagsNum && CFGetTypeID(flagsNum) == CFNumberGetTypeID()) {
      uint32_t flags = 0;
      if (CFNumberGetValue(flagsNum, kCFNumberSInt32Type, &flags)) {
        result.isAdHocSigned = (flags & kSecCodeSignatureAdhoc) != 0;
      }
    }
    CFStringRef teamRef = reinterpret_cast<CFStringRef>(CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier));
    if (teamRef && CFGetTypeID(teamRef) == CFStringGetTypeID()) {
      result.teamId = CFStringToUtf8(teamRef);
    }
    CFStringRef identRef = reinterpret_cast<CFStringRef>(CFDictionaryGetValue(info, kSecCodeInfoIdentifier));
    if (identRef && CFGetTypeID(identRef) == CFStringGetTypeID()) {
      result.identifier = CFStringToUtf8(identRef);
    }
    CFRelease(info);
  }
  CFRelease(selfCode);
  return result;
}

napi_value GetStatus(napi_env env, napi_callback_info /*info*/) {
  napi_value obj;
  napi_create_object(env, &obj);

  const pid_t selfPid = getpid();
  const pid_t respPid = QueryResponsiblePid(selfPid);
  const std::string selfPath = QueryPidPath(selfPid);
  const std::string respPath = QueryPidPath(respPid);
  const bool accessibilityGranted = AXIsProcessTrusted();
  const bool screenRecordingGranted = CGPreflightScreenCaptureAccess();
  const SelfSigningInfo signing = QuerySelfSigningInfo();

  double cursorX = 0.0;
  double cursorY = 0.0;
  CGEventRef ev = CGEventCreate(nullptr);
  if (ev) {
    CGPoint pt = CGEventGetLocation(ev);
    cursorX = pt.x;
    cursorY = pt.y;
    CFRelease(ev);
  }

  SetPropBool(env, obj, "ok", true);
  SetPropString(env, obj, "platform", "darwin");
  SetPropInt32(env, obj, "pid", static_cast<int32_t>(selfPid));
  SetPropString(env, obj, "processPath", selfPath);
  SetPropInt32(env, obj, "responsiblePid", static_cast<int32_t>(respPid));
  SetPropString(env, obj, "responsiblePath", respPath);
  SetPropBool(env, obj, "accessibilityGranted", accessibilityGranted);
  SetPropBool(env, obj, "screenRecordingGranted", screenRecordingGranted);
  SetPropBool(env, obj, "signingInspected", signing.inspected);
  SetPropBool(env, obj, "isAdHocSigned", signing.isAdHocSigned);
  SetPropString(env, obj, "teamId", signing.teamId);
  SetPropString(env, obj, "signingIdentifier", signing.identifier);
  SetPropDouble(env, obj, "cursorX", cursorX);
  SetPropDouble(env, obj, "cursorY", cursorY);
  return obj;
}

napi_value MoveMouse(napi_env env, napi_callback_info info) {
  napi_value err = nullptr;
  if (!RequireAccessibility(env, &err)) return err;

  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return MakeErrorResult(env, "invalid_arguments", "moveMouse requires (x, y)");
  }
  double x = 0.0;
  double y = 0.0;
  if (napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      !std::isfinite(x) || !std::isfinite(y)) {
    return MakeErrorResult(env, "invalid_arguments", "x and y must be finite numbers");
  }

  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  CGEventRef moveEv = CGEventCreateMouseEvent(
      source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
  if (!moveEv) {
    if (source) CFRelease(source);
    return MakeErrorResult(env, "event_creation_failed", "Failed to create mouse move CGEvent");
  }
  CGEventPost(kCGHIDEventTap, moveEv);
  CFRelease(moveEv);
  if (source) CFRelease(source);

  napi_value res = MakeOkResult(env);
  SetPropDouble(env, res, "x", x);
  SetPropDouble(env, res, "y", y);
  return res;
}

napi_value ClickMouse(napi_env env, napi_callback_info info) {
  napi_value err = nullptr;
  if (!RequireAccessibility(env, &err)) return err;

  size_t argc = 5;
  napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return MakeErrorResult(env, "invalid_arguments", "clickMouse requires (x, y, button?, clickCount?, modifierMask?)");
  }

  double x = 0.0;
  double y = 0.0;
  int32_t buttonIndex = 0;
  int32_t clickCount = 1;
  uint32_t modifierMask = 0;

  if (napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      !std::isfinite(x) || !std::isfinite(y)) {
    return MakeErrorResult(env, "invalid_arguments", "x and y must be finite numbers");
  }
  if (argc >= 3) napi_get_value_int32(env, argv[2], &buttonIndex);
  if (argc >= 4) napi_get_value_int32(env, argv[3], &clickCount);
  if (argc >= 5) napi_get_value_uint32(env, argv[4], &modifierMask);

  clickCount = std::clamp(clickCount, 1, 3);
  CGEventType downType = kCGEventLeftMouseDown;
  CGEventType upType = kCGEventLeftMouseUp;
  CGMouseButton cgButton = kCGMouseButtonLeft;
  if (buttonIndex == 1) {
    downType = kCGEventRightMouseDown;
    upType = kCGEventRightMouseUp;
    cgButton = kCGMouseButtonRight;
  } else if (buttonIndex == 2) {
    downType = kCGEventOtherMouseDown;
    upType = kCGEventOtherMouseUp;
    cgButton = kCGMouseButtonCenter;
  }

  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  const CGPoint pt = CGPointMake(x, y);
  const CGEventFlags flags = ModifierMaskToCGFlags(modifierMask);

  CGEventRef moveEv = CGEventCreateMouseEvent(source, kCGEventMouseMoved, pt, cgButton);
  if (moveEv) {
    CGEventPost(kCGHIDEventTap, moveEv);
    CFRelease(moveEv);
  }
  usleep(8000);

  if (modifierMask != 0) {
    PostModifierTransition(source, modifierMask, true);
    usleep(6000);
  }

  for (int32_t i = 1; i <= clickCount; ++i) {
    CGEventRef downEv = CGEventCreateMouseEvent(source, downType, pt, cgButton);
    CGEventRef upEv = CGEventCreateMouseEvent(source, upType, pt, cgButton);
    if (!downEv || !upEv) {
      if (downEv) CFRelease(downEv);
      if (upEv) CFRelease(upEv);
      if (modifierMask != 0) PostModifierTransition(source, modifierMask, false);
      if (source) CFRelease(source);
      return MakeErrorResult(env, "event_creation_failed", "Failed to create mouse click CGEvent");
    }
    CGEventSetIntegerValueField(downEv, kCGMouseEventClickState, i);
    CGEventSetIntegerValueField(upEv, kCGMouseEventClickState, i);
    if (flags != 0) {
      CGEventSetFlags(downEv, flags);
      CGEventSetFlags(upEv, flags);
    }
    CGEventPost(kCGHIDEventTap, downEv);
    usleep(12000);
    CGEventPost(kCGHIDEventTap, upEv);
    CFRelease(downEv);
    CFRelease(upEv);
    if (i < clickCount) {
      usleep(20000);
    }
  }

  if (modifierMask != 0) {
    usleep(6000);
    PostModifierTransition(source, modifierMask, false);
  }
  if (source) CFRelease(source);

  napi_value res = MakeOkResult(env);
  SetPropDouble(env, res, "x", x);
  SetPropDouble(env, res, "y", y);
  SetPropInt32(env, res, "clickCount", clickCount);
  return res;
}

napi_value ScrollMouse(napi_env env, napi_callback_info info) {
  napi_value err = nullptr;
  if (!RequireAccessibility(env, &err)) return err;

  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 4) {
    return MakeErrorResult(env, "invalid_arguments", "scrollMouse requires (x, y, deltaX, deltaY)");
  }

  double x = 0.0;
  double y = 0.0;
  double deltaX = 0.0;
  double deltaY = 0.0;
  if (napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      napi_get_value_double(env, argv[2], &deltaX) != napi_ok ||
      napi_get_value_double(env, argv[3], &deltaY) != napi_ok ||
      !std::isfinite(x) || !std::isfinite(y) ||
      !std::isfinite(deltaX) || !std::isfinite(deltaY)) {
    return MakeErrorResult(env, "invalid_arguments", "scroll arguments must be finite numbers");
  }

  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  CGEventRef moveEv = CGEventCreateMouseEvent(
      source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
  if (moveEv) {
    CGEventPost(kCGHIDEventTap, moveEv);
    CFRelease(moveEv);
  }
  usleep(8000);

  // Unified contract: deltaY > 0 scrolls down (content moves up), deltaX > 0 scrolls right.
  // macOS CoreGraphics pixel wheel: negative wheel1 scrolls down, negative wheel2 scrolls right.
  const int32_t wheelY = static_cast<int32_t>(std::llround(-deltaY));
  const int32_t wheelX = static_cast<int32_t>(std::llround(-deltaX));
  CGEventRef scrollEv = CGEventCreateScrollWheelEvent(
      source, kCGScrollEventUnitPixel, 2, wheelY, wheelX);
  if (!scrollEv) {
    if (source) CFRelease(source);
    return MakeErrorResult(env, "event_creation_failed", "Failed to create scroll CGEvent");
  }
  CGEventPost(kCGHIDEventTap, scrollEv);
  CFRelease(scrollEv);
  if (source) CFRelease(source);

  napi_value res = MakeOkResult(env);
  SetPropDouble(env, res, "x", x);
  SetPropDouble(env, res, "y", y);
  SetPropDouble(env, res, "deltaX", deltaX);
  SetPropDouble(env, res, "deltaY", deltaY);
  return res;
}

void PostSimpleKey(CGEventSourceRef source, CGKeyCode keyCode, CGEventFlags flags) {
  CGEventRef downEv = CGEventCreateKeyboardEvent(source, keyCode, true);
  CGEventRef upEv = CGEventCreateKeyboardEvent(source, keyCode, false);
  if (downEv) {
    if (flags != 0) CGEventSetFlags(downEv, flags);
    CGEventPost(kCGHIDEventTap, downEv);
    CFRelease(downEv);
  }
  usleep(10000);
  if (upEv) {
    if (flags != 0) CGEventSetFlags(upEv, flags);
    CGEventPost(kCGHIDEventTap, upEv);
    CFRelease(upEv);
  }
}

napi_value TypeText(napi_env env, napi_callback_info info) {
  napi_value err = nullptr;
  if (!RequireAccessibility(env, &err)) return err;

  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return MakeErrorResult(env, "invalid_arguments", "typeText requires (text)");
  }

  size_t strLen = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &strLen) != napi_ok) {
    return MakeErrorResult(env, "invalid_arguments", "text must be a string");
  }
  std::string utf8(strLen, '\0');
  if (strLen > 0) {
    napi_get_value_string_utf8(env, argv[0], utf8.data(), strLen + 1, &strLen);
  }

  CFStringRef cfStr = CFStringCreateWithBytes(
      kCFAllocatorDefault,
      reinterpret_cast<const UInt8*>(utf8.data()),
      static_cast<CFIndex>(utf8.size()),
      kCFStringEncodingUTF8,
      false);
  if (!cfStr) {
    return MakeErrorResult(env, "invalid_utf8", "Failed to decode UTF-8 text");
  }

  const CFIndex utf16Len = CFStringGetLength(cfStr);
  std::vector<UniChar> chars(static_cast<size_t>(utf16Len));
  if (utf16Len > 0) {
    CFStringGetCharacters(cfStr, CFRangeMake(0, utf16Len), chars.data());
  }
  CFRelease(cfStr);

  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  constexpr size_t kChunkLimit = 16;
  std::vector<UniChar> chunk;
  chunk.reserve(kChunkLimit);

  auto flushChunk = [&]() {
    if (chunk.empty()) return;
    CGEventRef downEv = CGEventCreateKeyboardEvent(source, 0, true);
    CGEventRef upEv = CGEventCreateKeyboardEvent(source, 0, false);
    if (downEv && upEv) {
      CGEventKeyboardSetUnicodeString(
          downEv, static_cast<UniCharCount>(chunk.size()), chunk.data());
      CGEventKeyboardSetUnicodeString(
          upEv, static_cast<UniCharCount>(chunk.size()), chunk.data());
      CGEventPost(kCGHIDEventTap, downEv);
      usleep(6000);
      CGEventPost(kCGHIDEventTap, upEv);
      usleep(6000);
    }
    if (downEv) CFRelease(downEv);
    if (upEv) CFRelease(upEv);
    chunk.clear();
  };

  for (size_t i = 0; i < chars.size(); ++i) {
    UniChar ch = chars[i];
    if (ch == '\r') {
      if (i + 1 < chars.size() && chars[i + 1] == '\n') {
        continue;
      }
      flushChunk();
      PostSimpleKey(source, static_cast<CGKeyCode>(kVK_Return), 0);
      continue;
    }
    if (ch == '\n') {
      flushChunk();
      PostSimpleKey(source, static_cast<CGKeyCode>(kVK_Return), 0);
      continue;
    }
    if (ch == '\t') {
      flushChunk();
      PostSimpleKey(source, static_cast<CGKeyCode>(kVK_Tab), 0);
      continue;
    }
    chunk.push_back(ch);
    if (chunk.size() >= kChunkLimit) {
      // Avoid splitting a UTF-16 surrogate pair across two events.
      if (chunk.back() >= 0xD800 && chunk.back() <= 0xDBFF && i + 1 < chars.size()) {
        chunk.push_back(chars[++i]);
      }
      flushChunk();
    }
  }
  flushChunk();

  if (source) CFRelease(source);

  napi_value res = MakeOkResult(env);
  SetPropInt32(env, res, "codeUnits", static_cast<int32_t>(chars.size()));
  return res;
}

napi_value PressKey(napi_env env, napi_callback_info info) {
  napi_value err = nullptr;
  if (!RequireAccessibility(env, &err)) return err;

  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return MakeErrorResult(env, "invalid_arguments", "pressKey requires (keyCode, modifierMask?)");
  }

  int32_t keyCode = -1;
  uint32_t modifierMask = 0;
  if (napi_get_value_int32(env, argv[0], &keyCode) != napi_ok || keyCode < 0 || keyCode > 255) {
    return MakeErrorResult(env, "invalid_arguments", "keyCode must be in [0, 255]");
  }
  if (argc >= 2) {
    napi_get_value_uint32(env, argv[1], &modifierMask);
  }

  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  const CGEventFlags flags = ModifierMaskToCGFlags(modifierMask);

  if (modifierMask != 0) {
    PostModifierTransition(source, modifierMask, true);
    usleep(8000);
  }
  PostSimpleKey(source, static_cast<CGKeyCode>(keyCode), flags);
  if (modifierMask != 0) {
    usleep(8000);
    PostModifierTransition(source, modifierMask, false);
  }
  if (source) CFRelease(source);

  napi_value res = MakeOkResult(env);
  SetPropInt32(env, res, "keyCode", keyCode);
  return res;
}

napi_value Init(napi_env env, napi_value exports) {
  const napi_property_descriptor props[] = {
      {"getStatus", nullptr, GetStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"moveMouse", nullptr, MoveMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"clickMouse", nullptr, ClickMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"scrollMouse", nullptr, ScrollMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"typeText", nullptr, TypeText, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"pressKey", nullptr, PressKey, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
