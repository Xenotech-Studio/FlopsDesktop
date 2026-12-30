#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <node_api.h>
#include <unistd.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>
#include <unordered_set>

namespace {

constexpr int32_t kNativeAbiVersion = 1;

void SetPropBool(napi_env env, napi_value obj, const char* name, bool v) {
  napi_value val = nullptr;
  if (napi_get_boolean(env, v, &val) == napi_ok && val) {
    napi_set_named_property(env, obj, name, val);
  }
}

void SetPropInt32(napi_env env, napi_value obj, const char* name, int32_t v) {
  napi_value val = nullptr;
  if (napi_create_int32(env, v, &val) == napi_ok && val) {
    napi_set_named_property(env, obj, name, val);
  }
}

void SetPropInt64(napi_env env, napi_value obj, const char* name, int64_t v) {
  napi_value val = nullptr;
  if (napi_create_int64(env, v, &val) == napi_ok && val) {
    napi_set_named_property(env, obj, name, val);
  }
}

std::string CFStringToUtf8(CFStringRef str) {
  if (!str) return "";
  const char* fast = CFStringGetCStringPtr(str, kCFStringEncodingUTF8);
  if (fast) return std::string(fast);
  const CFIndex len = CFStringGetLength(str);
  const CFIndex maxBytes = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  if (maxBytes <= 1) return "";
  std::string out(static_cast<size_t>(maxBytes), '\0');
  if (CFStringGetCString(str, &out[0], maxBytes, kCFStringEncodingUTF8)) {
    out.resize(std::char_traits<char>::length(out.c_str()));
    return out;
  }
  return "";
}

bool IsGuiSessionActiveAndUnlocked() {
  CFDictionaryRef dict = CGSessionCopyCurrentDictionary();
  if (!dict) {
    // If unavailable (e.g. headless SSH), fail closed.
    return false;
  }
  bool onConsole = true;
  bool screenLocked = false;
  CFTypeRef consoleVal = CFDictionaryGetValue(dict, kCGSessionOnConsoleKey);
  if (consoleVal && CFGetTypeID(consoleVal) == CFBooleanGetTypeID()) {
    onConsole = CFBooleanGetValue(static_cast<CFBooleanRef>(consoleVal)) ? true : false;
  }
  CFStringRef lockedKey = CFSTR("CGSSessionScreenIsLocked");
  CFTypeRef lockedVal = CFDictionaryGetValue(dict, lockedKey);
  if (lockedVal && CFGetTypeID(lockedVal) == CFBooleanGetTypeID()) {
    screenLocked = CFBooleanGetValue(static_cast<CFBooleanRef>(lockedVal)) ? true : false;
  }
  CFRelease(dict);
  return onConsole && !screenLocked;
}

bool LooksLikeSystemBackdropOverlay(const std::string& ownerName, int32_t layer, const CGRect& rect) {
  // macOS Dock / Control Center / Window Server / Wallpaper place full-display
  // non-interactive backing surfaces at layer >= 20; skip those while preserving real
  // third-party floating/overlay/help/dragging/screen-saver/assistive windows (layer 1..1500)
  // and non-fullscreen system UI (such as the top menu bar at layer=24, height ~24-40px).
  if (layer < 20) return false;
  const bool isFullscreenLike = (rect.size.width >= 900.0 && rect.size.height >= 600.0);
  if ((ownerName == "Window Server" || ownerName == "WindowServer") && isFullscreenLike) {
    return true;
  }
  if ((ownerName == "Dock" || ownerName == "Control Center" || ownerName == "Wallpaper") &&
      isFullscreenLike) {
    return true;
  }
  return false;
}

/**
 * Pure, stateless, zero-hook, zero-permission synchronous hit-test of the topmost visible
 * on-screen macOS window at exact global DIP point (x, y).
 *
 * Signature: hitTestPoint(x: number, y: number, excludeWindowIds?: number[])
 * Returns ONLY numeric identity { ok, valid, ambiguous, sessionLocked, onEmptyDesktop, pid, windowId, layer }
 * — NEVER reads or returns window titles, URLs, screenshots, or installs any input monitor/hook.
 */
napi_value HitTestPointApi(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3]{nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  napi_value out = nullptr;
  napi_create_object(env, &out);

  double x = std::numeric_limits<double>::quiet_NaN();
  double y = std::numeric_limits<double>::quiet_NaN();
  if (argc >= 2) {
    napi_get_value_double(env, argv[0], &x);
    napi_get_value_double(env, argv[1], &y);
  }
  if (!std::isfinite(x) || !std::isfinite(y)) {
    SetPropBool(env, out, "ok", false);
    SetPropBool(env, out, "valid", false);
    SetPropBool(env, out, "ambiguous", true);
    SetPropBool(env, out, "sessionLocked", false);
    SetPropBool(env, out, "onEmptyDesktop", false);
    SetPropInt32(env, out, "pid", 0);
    SetPropInt64(env, out, "windowId", 0);
    SetPropInt32(env, out, "layer", 0);
    return out;
  }

  if (!IsGuiSessionActiveAndUnlocked()) {
    SetPropBool(env, out, "ok", true);
    SetPropBool(env, out, "valid", false);
    SetPropBool(env, out, "ambiguous", true);
    SetPropBool(env, out, "sessionLocked", true);
    SetPropBool(env, out, "onEmptyDesktop", false);
    SetPropInt32(env, out, "pid", 0);
    SetPropInt64(env, out, "windowId", 0);
    SetPropInt32(env, out, "layer", 0);
    return out;
  }

  std::unordered_set<int64_t> excludeIds;
  if (argc >= 3 && argv[2]) {
    bool isArr = false;
    if (napi_is_array(env, argv[2], &isArr) == napi_ok && isArr) {
      uint32_t len = 0;
      napi_get_array_length(env, argv[2], &len);
      const uint32_t capped = std::min<uint32_t>(len, 64);
      for (uint32_t i = 0; i < capped; ++i) {
        napi_value elem = nullptr;
        int64_t wid = 0;
        if (napi_get_element(env, argv[2], i, &elem) == napi_ok && elem &&
            napi_get_value_int64(env, elem, &wid) == napi_ok && wid > 0) {
          excludeIds.insert(wid);
        }
      }
    }
  }

  CFArrayRef winList = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!winList) {
    SetPropBool(env, out, "ok", true);
    SetPropBool(env, out, "valid", false);
    SetPropBool(env, out, "ambiguous", true);
    SetPropBool(env, out, "sessionLocked", false);
    SetPropBool(env, out, "onEmptyDesktop", false);
    SetPropInt32(env, out, "pid", 0);
    SetPropInt64(env, out, "windowId", 0);
    SetPropInt32(env, out, "layer", 0);
    return out;
  }

  const int32_t ownPid = static_cast<int32_t>(getpid());
  const int32_t maxOccluderLayer = CGWindowLevelForKey(kCGAssistiveTechHighWindowLevelKey);
  const CGPoint targetPt = CGPointMake(x, y);
  bool matched = false;
  bool ambiguous = false;
  int32_t hitPid = 0;
  int64_t hitWid = 0;
  int32_t hitLayer = 0;

  const CFIndex count = CFArrayGetCount(winList);
  for (CFIndex i = 0; i < count; ++i) {
    CFDictionaryRef w = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(winList, i));
    if (!w || CFGetTypeID(w) != CFDictionaryGetTypeID()) continue;

    // Skip explicitly offscreen entries if present.
    CFTypeRef onScreenRef = CFDictionaryGetValue(w, kCGWindowIsOnscreen);
    if (onScreenRef && CFGetTypeID(onScreenRef) == CFBooleanGetTypeID() &&
        !CFBooleanGetValue(static_cast<CFBooleanRef>(onScreenRef))) {
      continue;
    }

    CFDictionaryRef boundsDict = static_cast<CFDictionaryRef>(CFDictionaryGetValue(w, kCGWindowBounds));
    CGRect rect = CGRectZero;
    if (!boundsDict || CFGetTypeID(boundsDict) != CFDictionaryGetTypeID() ||
        !CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)) {
      continue;
    }
    if (rect.size.width <= 1.0 || rect.size.height <= 1.0) continue;
    if (!CGRectContainsPoint(rect, targetPt)) continue;

    double alpha = 1.0;
    CFNumberRef alphaNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowAlpha));
    if (alphaNum && CFGetTypeID(alphaNum) == CFNumberGetTypeID()) {
      CFNumberGetValue(alphaNum, kCFNumberDoubleType, &alpha);
    }
    // Skip invisible / near-zero alpha windows so they never falsely occlude real windows.
    if (alpha <= 0.01) continue;

    int32_t wpid = 0;
    int64_t wnum = 0;
    int32_t layer = 0;
    CFNumberRef pidNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowOwnerPID));
    CFNumberRef widNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowNumber));
    CFNumberRef layerNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowLayer));
    if (pidNum && CFGetTypeID(pidNum) == CFNumberGetTypeID()) CFNumberGetValue(pidNum, kCFNumberSInt32Type, &wpid);
    if (widNum && CFGetTypeID(widNum) == CFNumberGetTypeID()) CFNumberGetValue(widNum, kCFNumberSInt64Type, &wnum);
    if (layerNum && CFGetTypeID(layerNum) == CFNumberGetTypeID()) CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer);

    // 1. Always skip caller-excluded windows (our own transient click-through drag preview).
    if (wnum > 0 && excludeIds.count(wnum) > 0) continue;
    // 2. Skip below-normal desktop layers (< 0) and extreme system cursor/shield layers (> 1500).
    //    Includes overlay (102), help (200), dragging (500), screen-saver (1000), and assistive-high (1500)!
    if (layer < 0 || layer > maxOccluderLayer) continue;
    // 3. Always skip our own process's floating/overlay layers (layer > 0) such as preview/HUD/border overlays,
    //    while keeping our normal app windows (layer == 0).
    if (wpid == ownPid && layer > 0) continue;

    // 4. For normal windows (layer == 0), match immediately.
    if (layer == 0) {
      if (wpid > 0 && wnum > 0) {
        hitPid = wpid;
        hitWid = wnum;
        hitLayer = layer;
      } else {
        ambiguous = true;
      }
      matched = true;
      break;
    }

    // 5. Visible floating / always-on-top / modal / menu / overlay / help / screen-saver windows
    //    (layer 1..maxOccluderLayer) of OTHER apps: match them so Spotlight, Raycast, PiP,
    //    Zoom/WeChat/Lark floating bars, tooltips, and screen-saver-level overlays accurately count
    //    as occluders (fail-closed, since CoreGraphics does not expose ignoresMouseEvents for other PIDs).
    if (wpid > 0 && wnum > 0) {
      std::string ownerName;
      CFStringRef ownerRef = static_cast<CFStringRef>(CFDictionaryGetValue(w, kCGWindowOwnerName));
      if (ownerRef && CFGetTypeID(ownerRef) == CFStringGetTypeID()) {
        ownerName = CFStringToUtf8(ownerRef);
      }
      if (LooksLikeSystemBackdropOverlay(ownerName, layer, rect)) {
        continue;
      }
      hitPid = wpid;
      hitWid = wnum;
      hitLayer = layer;
      matched = true;
      break;
    }
  }

  CFRelease(winList);

  SetPropBool(env, out, "ok", true);
  SetPropBool(env, out, "valid", !ambiguous);
  SetPropBool(env, out, "ambiguous", ambiguous);
  SetPropBool(env, out, "sessionLocked", false);
  SetPropBool(env, out, "onEmptyDesktop", !matched && !ambiguous);
  SetPropInt32(env, out, "pid", hitPid);
  SetPropInt64(env, out, "windowId", hitWid);
  SetPropInt32(env, out, "layer", hitLayer);
  return out;
}

napi_value Init(napi_env env, napi_value exports) {
  SetPropInt32(env, exports, "abiVersion", kNativeAbiVersion);
  napi_property_descriptor props[] = {
      {"hitTestPoint", nullptr, HitTestPointApi, nullptr, nullptr, nullptr, napi_default_method, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
