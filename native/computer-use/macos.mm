#import <AppKit/AppKit.h>
#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <IOKit/hidsystem/IOHIDLib.h>
#include <Security/Security.h>
#include <dlfcn.h>
#include <libproc.h>
#include <node_api.h>
#include <stdlib.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <deque>
#include <functional>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr int32_t kNativeAbiVersion = 2;

constexpr uint32_t kModShift = 1u << 0;
constexpr uint32_t kModCtrl = 1u << 1;
constexpr uint32_t kModAlt = 1u << 2;
constexpr uint32_t kModCmd = 1u << 3;

constexpr uint32_t kBtnLeft = 1u << 0;
constexpr uint32_t kBtnRight = 1u << 1;
constexpr uint32_t kBtnMiddle = 1u << 2;

constexpr int64_t kMousePreemptCooldownMs = 1500;
constexpr int64_t kKeyPreemptCooldownMs = 2000;
constexpr int64_t kHeartbeatMaxAgeMs = 2500;
constexpr int64_t kOwnEchoTimeoutMs = 150;
constexpr double kMouseMovePreemptThresholdPt = 4.0;
constexpr double kActiveInjectPreemptThresholdPt = 2.5;
constexpr double kOwnInjectAlignIgnorePt = 1.5;
constexpr int64_t kOwnInjectAlignWindowMs = 15;
constexpr int64_t kPhysAccumWindowMs = 120;

int64_t NowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

int64_t WallClockMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

int64_t GenerateEventMagic() {
  int64_t val = 0;
  while (val == 0 || val == -1) {
    arc4random_buf(&val, sizeof(val));
  }
  return val;
}

const int64_t gEventMagic = GenerateEventMagic();

// ---- Global Monitor & Shared-Control State ----

std::mutex gMonitorLifecycleMutex;
std::mutex gTapStateMutex;
std::thread gMonitorThread;
CFRunLoopRef gMonitorRunLoop = nullptr;
CFMachPortRef gMonitorTap = nullptr;
CFRunLoopSourceRef gMonitorSource = nullptr;
CFRunLoopSourceRef gNotifySource = nullptr;
CFRunLoopTimerRef gHeartbeatTimer = nullptr;

std::atomic<bool> gMonitorRunning{false};
std::atomic<bool> gStopMonitorRequested{false};
std::atomic<uint64_t> gMonitorOpSeq{0};
std::atomic<bool> gTapEnabled{false};
std::atomic<bool> gTapHealthy{false};
std::atomic<bool> gFaultListenerLost{false};
std::atomic<uint32_t> gRecentDisableCount{0};
std::atomic<int64_t> gDisableWindowStartMs{0};
std::atomic<int64_t> gRunLoopHeartbeatMs{0};

std::atomic<uint64_t> gControlEpoch{1};
std::atomic<uint64_t> gCancelSeq{0};
std::atomic<bool> gCancelRequested{false};
std::atomic<bool> gInjectionActive{false};
std::atomic<bool> gAnyPhysicalMouseDeltaDuringAction{false};

enum class DirectDispatchPhase : int {
  PreDispatch = 0,
  AbortedBeforeDispatch = 1,
  Dispatched = 2,
};
std::atomic<bool> gCheckboxInFlight{false};
std::mutex gCheckboxPhaseMutex;
std::shared_ptr<std::atomic<int>> gActiveCheckboxPhase;

std::atomic<int64_t> gPreemptedUntilMs{0};
std::atomic<int64_t> gLastPreemptWallMs{0};
std::atomic<int32_t> gLastPreemptKind{0};  // 0=none,1=mouse_move,2=mouse_button,3=scroll,4=key,5=flags
std::atomic<uint64_t> gPreemptSeq{0};
std::atomic<uint64_t> gFaultSeq{0};

std::atomic<int64_t> gLastOwnEchoMs{0};
std::atomic<uint64_t> gMouseOwnEchoCount{0};
std::atomic<uint64_t> gKeyOwnEchoCount{0};

std::atomic<double> gLastInjectedX{0.0};
std::atomic<double> gLastInjectedY{0.0};
std::atomic<int64_t> gLastInjectedAtMs{0};
std::atomic<double> gLastPhysMouseX{std::numeric_limits<double>::quiet_NaN()};
std::atomic<double> gLastPhysMouseY{std::numeric_limits<double>::quiet_NaN()};
std::atomic<double> gPhysAccumDx{0.0};
std::atomic<double> gPhysAccumDy{0.0};
std::atomic<int64_t> gPhysAccumWindowStartMs{0};

// ---- TSFN Event Push to JS ----

struct NativeEventPayload {
  std::string event;
  uint64_t controlEpoch = 1;
  std::string preemptKind;
  int64_t retryAfterMs = 0;
  std::string errorCode;
};

std::mutex gTsfnMutex;
napi_threadsafe_function gEventTsfn = nullptr;
std::atomic<uint64_t> gLastNotifiedPreemptSeq{0};
std::atomic<uint64_t> gLastNotifiedFaultSeq{0};

// ---- Held Input Ledger (protected by gInjectMutex) ----

struct HeldLedger {
  uint32_t mouseButtonsMask = 0;
  uint32_t modifiersMask = 0;
  std::vector<CGKeyCode> keyCodes;
};

std::mutex gInjectMutex;
HeldLedger gLedger;

const char* PreemptKindToString(int32_t kind) {
  switch (kind) {
    case 1: return "mouse_move";
    case 2: return "mouse_button";
    case 3: return "mouse_scroll";
    case 4: return "keyboard";
    case 5: return "modifier_flags";
    default: return "none";
  }
}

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

struct SessionState {
  bool onConsole = true;
  bool screenLocked = false;
};

SessionState QuerySessionState() {
  SessionState state;
  CFDictionaryRef dict = CGSessionCopyCurrentDictionary();
  if (!dict) {
    return state;
  }
  CFBooleanRef oc = reinterpret_cast<CFBooleanRef>(CFDictionaryGetValue(dict, kCGSessionOnConsoleKey));
  if (oc && CFGetTypeID(oc) == CFBooleanGetTypeID()) {
    state.onConsole = CFBooleanGetValue(oc);
  }
  CFBooleanRef sl = reinterpret_cast<CFBooleanRef>(CFDictionaryGetValue(dict, CFSTR("CGSSessionScreenIsLocked")));
  if (sl && CFGetTypeID(sl) == CFBooleanGetTypeID()) {
    state.screenLocked = CFBooleanGetValue(sl);
  }
  CFRelease(dict);
  return state;
}

struct ForegroundWindowInfo {
  bool valid = false;
  int32_t pid = 0;
  std::string appName;
  std::string bundleId;
  std::string title;
  int64_t windowId = 0;
};

// Must only be called on the main thread (uses AppKit NSWorkspace).
ForegroundWindowInfo QueryForegroundWindow() {
  ForegroundWindowInfo info;
  @autoreleasepool {
    NSRunningApplication* app = [[NSWorkspace sharedWorkspace] frontmostApplication];
    if (!app) {
      return info;
    }
    info.valid = true;
    info.pid = static_cast<int32_t>(app.processIdentifier);
    if (app.localizedName) {
      info.appName = [app.localizedName UTF8String];
    }
    if (app.bundleIdentifier) {
      info.bundleId = [app.bundleIdentifier UTF8String];
    }

    CFArrayRef winList = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID);
    if (winList) {
      CFIndex count = CFArrayGetCount(winList);
      for (CFIndex i = 0; i < count; ++i) {
        NSDictionary* w = (__bridge NSDictionary*)CFArrayGetValueAtIndex(winList, i);
        NSNumber* ownerPid = w[(__bridge NSString*)kCGWindowOwnerPID];
        NSNumber* layer = w[(__bridge NSString*)kCGWindowLayer];
        if (ownerPid && ownerPid.intValue == info.pid && (!layer || layer.intValue == 0)) {
          NSNumber* wid = w[(__bridge NSString*)kCGWindowNumber];
          NSString* wname = w[(__bridge NSString*)kCGWindowName];
          if (wid) info.windowId = wid.longLongValue;
          if (wname && wname.length > 0) info.title = [wname UTF8String];
          break;
        }
      }
      CFRelease(winList);
    }
  }
  return info;
}

CGEventSourceRef CreatePrivateTaggedSource() {
  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
  if (source) {
    CGEventSourceSetUserData(source, gEventMagic);
    CGEventSourceSetLocalEventsSuppressionInterval(source, 0.0);
  }
  return source;
}

void RecordOwnInjectionPoint(double x, double y) {
  gLastInjectedX.store(x, std::memory_order_relaxed);
  gLastInjectedY.store(y, std::memory_order_relaxed);
  gLastInjectedAtMs.store(NowMs(), std::memory_order_release);
}

CGPoint GetCurrentCursorLocation() {
  CGPoint pt = CGPointMake(0.0, 0.0);
  CGEventRef ev = CGEventCreate(nullptr);
  if (ev) {
    pt = CGEventGetLocation(ev);
    CFRelease(ev);
  }
  return pt;
}

void PostTaggedEvent(CGEventRef ev) {
  if (!ev) return;
  CGEventSetIntegerValueField(ev, kCGEventSourceUserData, gEventMagic);
  CGEventPost(kCGHIDEventTap, ev);
}

CGEventFlags ModifierMaskToCGFlags(uint32_t mask) {
  CGEventFlags flags = 0;
  if (mask & kModShift) flags |= kCGEventFlagMaskShift;
  if (mask & kModCtrl) flags |= kCGEventFlagMaskControl;
  if (mask & kModAlt) flags |= kCGEventFlagMaskAlternate;
  if (mask & kModCmd) flags |= kCGEventFlagMaskCommand;
  return flags;
}

std::vector<std::pair<uint32_t, CGKeyCode>> ModifierKeyEntries(uint32_t mask) {
  std::vector<std::pair<uint32_t, CGKeyCode>> entries;
  if (mask & kModCmd) entries.push_back({kModCmd, static_cast<CGKeyCode>(kVK_Command)});
  if (mask & kModCtrl) entries.push_back({kModCtrl, static_cast<CGKeyCode>(kVK_Control)});
  if (mask & kModAlt) entries.push_back({kModAlt, static_cast<CGKeyCode>(kVK_Option)});
  if (mask & kModShift) entries.push_back({kModShift, static_cast<CGKeyCode>(kVK_Shift)});
  return entries;
}

// Emit standard kCGEventFlagsChanged events with incremental modifier flag masks
// so AppKit / Electron / terminal apps track modifier state accurately without stuck keys.
void PostModifierTransitionTracked(CGEventSourceRef source, uint32_t mask, bool down) {
  const auto entries = ModifierKeyEntries(mask);
  if (down) {
    for (const auto& entry : entries) {
      gLedger.modifiersMask |= entry.first;
      CGEventRef ev = CGEventCreateKeyboardEvent(source, entry.second, true);
      if (ev) {
        CGEventSetType(ev, kCGEventFlagsChanged);
        CGEventSetFlags(ev, ModifierMaskToCGFlags(gLedger.modifiersMask));
        PostTaggedEvent(ev);
        CFRelease(ev);
      }
    }
  } else {
    for (auto it = entries.rbegin(); it != entries.rend(); ++it) {
      gLedger.modifiersMask &= ~it->first;
      CGEventRef ev = CGEventCreateKeyboardEvent(source, it->second, false);
      if (ev) {
        CGEventSetType(ev, kCGEventFlagsChanged);
        CGEventSetFlags(ev, ModifierMaskToCGFlags(gLedger.modifiersMask));
        PostTaggedEvent(ev);
        CFRelease(ev);
      }
    }
  }
}

void EmitNativeEventToJs(NativeEventPayload* payload) {
  if (!payload) return;
  std::lock_guard<std::mutex> lk(gTsfnMutex);
  if (!gEventTsfn) {
    delete payload;
    return;
  }
  napi_status st = napi_call_threadsafe_function(gEventTsfn, payload, napi_tsfn_nonblocking);
  if (st != napi_ok) {
    delete payload;
  }
}

void SignalNotifySourceLocked() {
  if (gNotifySource && gMonitorRunLoop) {
    CFRunLoopSourceSignal(gNotifySource);
    CFRunLoopWakeUp(gMonitorRunLoop);
  }
}

void FlushPendingNotifications() {
  const uint64_t pSeq = gPreemptSeq.load(std::memory_order_acquire);
  uint64_t lastP = gLastNotifiedPreemptSeq.load(std::memory_order_relaxed);
  if (pSeq != lastP && gLastNotifiedPreemptSeq.compare_exchange_strong(lastP, pSeq, std::memory_order_acq_rel)) {
    const int64_t now = NowMs();
    const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
    auto* payload = new NativeEventPayload();
    payload->event = "user_preempted";
    payload->controlEpoch = gControlEpoch.load(std::memory_order_acquire);
    payload->preemptKind = PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire));
    payload->retryAfterMs = until > now ? (until - now) : 0;
    EmitNativeEventToJs(payload);
  }

  const uint64_t fSeq = gFaultSeq.load(std::memory_order_acquire);
  uint64_t lastF = gLastNotifiedFaultSeq.load(std::memory_order_relaxed);
  if (fSeq != lastF && gLastNotifiedFaultSeq.compare_exchange_strong(lastF, fSeq, std::memory_order_acq_rel)) {
    auto* payload = new NativeEventPayload();
    payload->event = "listener_fault";
    payload->controlEpoch = gControlEpoch.load(std::memory_order_acquire);
    payload->errorCode = "input_listener_unavailable";
    EmitNativeEventToJs(payload);
  }
}

void TriggerListenerFault() {
  gTapHealthy.store(false, std::memory_order_release);
  gTapEnabled.store(false, std::memory_order_release);
  gFaultListenerLost.store(true, std::memory_order_release);
  gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
  gCancelRequested.store(true, std::memory_order_release);
  gFaultSeq.fetch_add(1, std::memory_order_release);
  // Safe to notify immediately from non-tap threads; tap thread uses CFRunLoopSourceSignal.
}

void SignalNotifySourceBestEffort() {
  std::unique_lock<std::mutex> lk(gTapStateMutex, std::try_to_lock);
  if (lk.owns_lock()) {
    SignalNotifySourceLocked();
  }
}

void NotifySourceCallback(void* /*info*/) {
  if (gStopMonitorRequested.load(std::memory_order_acquire)) {
    CFRunLoopStop(CFRunLoopGetCurrent());
    return;
  }
  FlushPendingNotifications();
}

std::vector<std::string> EmergencyReleaseLedgerLocked() {
  std::vector<std::string> released;
  if (gLedger.keyCodes.empty() && gLedger.mouseButtonsMask == 0 && gLedger.modifiersMask == 0) {
    return released;
  }
  CGEventSourceRef source = CreatePrivateTaggedSource();

  // 1. Release held regular keys in reverse order
  for (auto it = gLedger.keyCodes.rbegin(); it != gLedger.keyCodes.rend(); ++it) {
    CGKeyCode kc = *it;
    CGEventRef upEv = CGEventCreateKeyboardEvent(source, kc, false);
    if (upEv) {
      CGEventSetFlags(upEv, ModifierMaskToCGFlags(gLedger.modifiersMask));
      PostTaggedEvent(upEv);
      CFRelease(upEv);
    }
    released.push_back("key:" + std::to_string(static_cast<int>(kc)));
  }
  gLedger.keyCodes.clear();

  // 2. Release held mouse buttons at CURRENT physical cursor position (NEVER yank back to stale AI coordinates!)
  const CGPoint curPt = GetCurrentCursorLocation();
  const struct { uint32_t bit; CGEventType upType; CGMouseButton btn; const char* name; } kButtons[] = {
      {kBtnLeft, kCGEventLeftMouseUp, kCGMouseButtonLeft, "mouse:left"},
      {kBtnRight, kCGEventRightMouseUp, kCGMouseButtonRight, "mouse:right"},
      {kBtnMiddle, kCGEventOtherMouseUp, kCGMouseButtonCenter, "mouse:middle"},
  };
  for (const auto& b : kButtons) {
    if (gLedger.mouseButtonsMask & b.bit) {
      RecordOwnInjectionPoint(curPt.x, curPt.y);
      CGEventRef upEv = CGEventCreateMouseEvent(source, b.upType, curPt, b.btn);
      if (upEv) {
        CGEventSetIntegerValueField(upEv, kCGMouseEventClickState, 1);
        PostTaggedEvent(upEv);
        CFRelease(upEv);
      }
      released.push_back(b.name);
      gLedger.mouseButtonsMask &= ~b.bit;
    }
  }

  // 3. Release held modifiers in reverse order using kCGEventFlagsChanged
  if (gLedger.modifiersMask != 0) {
    const uint32_t mods = gLedger.modifiersMask;
    PostModifierTransitionTracked(source, mods, false);
    if (mods & kModShift) released.push_back("modifier:shift");
    if (mods & kModAlt) released.push_back("modifier:alt");
    if (mods & kModCtrl) released.push_back("modifier:ctrl");
    if (mods & kModCmd) released.push_back("modifier:cmd");
  }

  if (source) CFRelease(source);
  return released;
}

// ---- Monitor Thread Callback (<20us atomic-only; zero heap/blocking) ----

void RecordUserPreemption(int32_t kind, int64_t cooldownMs) {
  const int64_t now = NowMs();
  gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
  gCancelRequested.store(true, std::memory_order_release);
  int64_t targetUntil = now + cooldownMs;
  int64_t prev = gPreemptedUntilMs.load(std::memory_order_relaxed);
  while (prev < targetUntil &&
         !gPreemptedUntilMs.compare_exchange_weak(prev, targetUntil, std::memory_order_release)) {
  }
  gLastPreemptWallMs.store(WallClockMs(), std::memory_order_relaxed);
  gLastPreemptKind.store(kind, std::memory_order_release);
  gPreemptSeq.fetch_add(1, std::memory_order_release);
  SignalNotifySourceBestEffort();
}

CGEventRef MonitorTapCallback(CGEventTapProxy /*proxy*/, CGEventType type, CGEventRef event, void* /*refcon*/) {
  if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
    const int64_t now = NowMs();
    int64_t winStart = gDisableWindowStartMs.load(std::memory_order_relaxed);
    if (winStart == 0 || (now - winStart) > 10000) {
      gDisableWindowStartMs.store(now, std::memory_order_relaxed);
      gRecentDisableCount.store(1, std::memory_order_relaxed);
    } else {
      gRecentDisableCount.fetch_add(1, std::memory_order_relaxed);
    }

    uint32_t count = gRecentDisableCount.load(std::memory_order_relaxed);
    bool recovered = false;
    {
      std::lock_guard<std::mutex> lk(gTapStateMutex);
      if (count <= 1 && gMonitorTap != nullptr) {
        CGEventTapEnable(gMonitorTap, true);
        recovered = CGEventTapIsEnabled(gMonitorTap);
      }
      gTapEnabled.store(recovered, std::memory_order_release);
    }
    if (!recovered) {
      TriggerListenerFault();
      SignalNotifySourceBestEffort();
    }
    return event;
  }

  if (!event) {
    return event;
  }

  const int64_t userData = CGEventGetIntegerValueField(event, kCGEventSourceUserData);
  if (userData == gEventMagic) {
    gLastOwnEchoMs.store(NowMs(), std::memory_order_release);
    if (type == kCGEventKeyDown || type == kCGEventKeyUp || type == kCGEventFlagsChanged) {
      gKeyOwnEchoCount.fetch_add(1, std::memory_order_release);
    } else {
      gMouseOwnEchoCount.fetch_add(1, std::memory_order_release);
      if (type == kCGEventMouseMoved ||
          type == kCGEventLeftMouseDragged ||
          type == kCGEventRightMouseDragged ||
          type == kCGEventOtherMouseDragged ||
          type == kCGEventLeftMouseDown ||
          type == kCGEventLeftMouseUp ||
          type == kCGEventRightMouseDown ||
          type == kCGEventRightMouseUp ||
          type == kCGEventOtherMouseDown ||
          type == kCGEventOtherMouseUp) {
        // Keep baseline physical mouse reference synchronized with our own tagged events
        // so subsequent tiny micro-jitter does not compute a giant jump from pre-injection coords.
        const CGPoint pt = CGEventGetLocation(event);
        gLastPhysMouseX.store(pt.x, std::memory_order_relaxed);
        gLastPhysMouseY.store(pt.y, std::memory_order_relaxed);
      }
    }
    return event;
  }

  // External / physical user input detected
  if (type == kCGEventKeyDown || type == kCGEventKeyUp) {
    RecordUserPreemption(4, kKeyPreemptCooldownMs);
    return event;
  }
  if (type == kCGEventFlagsChanged) {
    RecordUserPreemption(5, kKeyPreemptCooldownMs);
    return event;
  }
  if (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown) {
    RecordUserPreemption(2, kMousePreemptCooldownMs);
    return event;
  }
  if (type == kCGEventScrollWheel) {
    RecordUserPreemption(3, kMousePreemptCooldownMs);
    return event;
  }
  if (type == kCGEventMouseMoved ||
      type == kCGEventLeftMouseDragged ||
      type == kCGEventRightMouseDragged ||
      type == kCGEventOtherMouseDragged) {
    const CGPoint pt = CGEventGetLocation(event);
    const int64_t now = NowMs();
    const int64_t injAt = gLastInjectedAtMs.load(std::memory_order_acquire);
    const double injX = gLastInjectedX.load(std::memory_order_relaxed);
    const double injY = gLastInjectedY.load(std::memory_order_relaxed);

    // Ignore ONLY sub-1.5pt OS rounding alignment echoes right at our just-injected point
    if ((now - injAt) <= kOwnInjectAlignWindowMs &&
        std::hypot(pt.x - injX, pt.y - injY) < kOwnInjectAlignIgnorePt) {
      gLastPhysMouseX.store(pt.x, std::memory_order_relaxed);
      gLastPhysMouseY.store(pt.y, std::memory_order_relaxed);
      return event;
    }

    const double prevX = gLastPhysMouseX.load(std::memory_order_relaxed);
    const double prevY = gLastPhysMouseY.load(std::memory_order_relaxed);
    gLastPhysMouseX.store(pt.x, std::memory_order_relaxed);
    gLastPhysMouseY.store(pt.y, std::memory_order_relaxed);

    if (std::isfinite(prevX) && std::isfinite(prevY)) {
      const double dx = pt.x - prevX;
      const double dy = pt.y - prevY;
      const double stepDist = std::hypot(dx, dy);

      if (gInjectionActive.load(std::memory_order_acquire) && stepDist >= 0.5) {
        gAnyPhysicalMouseDeltaDuringAction.store(true, std::memory_order_release);
      }

      const int64_t winStart = gPhysAccumWindowStartMs.load(std::memory_order_relaxed);
      double accX = dx;
      double accY = dy;
      if (winStart > 0 && (now - winStart) <= kPhysAccumWindowMs) {
        accX += gPhysAccumDx.load(std::memory_order_relaxed);
        accY += gPhysAccumDy.load(std::memory_order_relaxed);
      } else {
        gPhysAccumWindowStartMs.store(now, std::memory_order_relaxed);
      }
      gPhysAccumDx.store(accX, std::memory_order_relaxed);
      gPhysAccumDy.store(accY, std::memory_order_relaxed);

      const double accumDist = std::hypot(accX, accY);
      const bool active = gInjectionActive.load(std::memory_order_acquire);
      const double thresh = active
                                ? kActiveInjectPreemptThresholdPt
                                : ((type == kCGEventMouseMoved) ? kMouseMovePreemptThresholdPt : 2.0);
      if (stepDist >= thresh || accumDist >= thresh) {
        gPhysAccumDx.store(0.0, std::memory_order_relaxed);
        gPhysAccumDy.store(0.0, std::memory_order_relaxed);
        gPhysAccumWindowStartMs.store(0, std::memory_order_relaxed);
        RecordUserPreemption(1, kMousePreemptCooldownMs);
      }
    }
  }
  return event;
}

void HeartbeatTimerCallback(CFRunLoopTimerRef /*timer*/, void* /*info*/) {
  if (gStopMonitorRequested.load(std::memory_order_acquire)) {
    CFRunLoopStop(CFRunLoopGetCurrent());
    return;
  }
  gRunLoopHeartbeatMs.store(NowMs(), std::memory_order_release);
  bool enabled = false;
  {
    std::lock_guard<std::mutex> lk(gTapStateMutex);
    if (gMonitorTap != nullptr) {
      enabled = CGEventTapIsEnabled(gMonitorTap);
    }
  }
  gTapEnabled.store(enabled, std::memory_order_release);
  if (!enabled && gMonitorRunning.load(std::memory_order_acquire)) {
    TriggerListenerFault();
    FlushPendingNotifications();
  } else {
    FlushPendingNotifications();
  }
}

bool StopMonitorInternal(uint64_t expectedOpSeq = 0) {
  std::lock_guard<std::mutex> lk(gMonitorLifecycleMutex);
  if (expectedOpSeq != 0 && gMonitorOpSeq.load(std::memory_order_acquire) != expectedOpSeq) {
    // Superseded by a newer StartMonitor/StopMonitor queued on the main thread; do NOT tear down newer monitor.
    return false;
  }
  gStopMonitorRequested.store(true, std::memory_order_release);
  {
    std::lock_guard<std::mutex> tlk(gTapStateMutex);
    if (gNotifySource != nullptr && gMonitorRunLoop != nullptr) {
      CFRunLoopSourceSignal(gNotifySource);
      CFRunLoopWakeUp(gMonitorRunLoop);
    }
    if (gMonitorRunLoop != nullptr) {
      CFRunLoopStop(gMonitorRunLoop);
    }
  }
  if (gMonitorThread.joinable()) {
    gMonitorThread.join();
  }
  gMonitorRunning.store(false, std::memory_order_release);
  gTapEnabled.store(false, std::memory_order_release);
  gTapHealthy.store(false, std::memory_order_release);
  return true;
}

struct MonitorInitState {
  std::mutex mu;
  std::condition_variable cv;
  bool done = false;
  bool ok = false;
};

bool IsMonitorHealthyNow() {
  if (!gMonitorRunning.load(std::memory_order_acquire)) return false;
  if (!gTapHealthy.load(std::memory_order_acquire)) return false;
  if (!gTapEnabled.load(std::memory_order_acquire)) return false;
  if (gFaultListenerLost.load(std::memory_order_acquire)) return false;
  if ((NowMs() - gRunLoopHeartbeatMs.load(std::memory_order_acquire)) > kHeartbeatMaxAgeMs) return false;
  return true;
}

bool EnsureMonitorRunningInternal(bool explicitReset, uint64_t expectedOpSeq = 0, bool* outSuperseded = nullptr) {
  std::lock_guard<std::mutex> lk(gMonitorLifecycleMutex);

  if (expectedOpSeq != 0 && gMonitorOpSeq.load(std::memory_order_acquire) != expectedOpSeq) {
    if (outSuperseded) *outSuperseded = true;
    return false;
  }

  // Do NOT silently clear a listener fault on routine AI input calls;
  // require an explicit user/controller recovery (explicitReset == true).
  if (gFaultListenerLost.load(std::memory_order_acquire) && !explicitReset) {
    return false;
  }

  if (IsMonitorHealthyNow()) {
    return true;
  }

  // Tear down any previous stopped/faulted thread cleanly before re-creating
  gStopMonitorRequested.store(true, std::memory_order_release);
  {
    std::lock_guard<std::mutex> tlk(gTapStateMutex);
    if (gNotifySource != nullptr && gMonitorRunLoop != nullptr) {
      CFRunLoopSourceSignal(gNotifySource);
      CFRunLoopWakeUp(gMonitorRunLoop);
    }
    if (gMonitorRunLoop != nullptr) {
      CFRunLoopStop(gMonitorRunLoop);
    }
  }
  if (gMonitorThread.joinable()) {
    gMonitorThread.join();
  }
  if (expectedOpSeq != 0 && gMonitorOpSeq.load(std::memory_order_acquire) != expectedOpSeq) {
    if (outSuperseded) *outSuperseded = true;
    return false;
  }
  gStopMonitorRequested.store(false, std::memory_order_release);

  // Do NOT hard-fail on IOHIDCheckAccess(ListenEvent) before attempting CGEventTapCreate:
  // on macOS 13-15+, Accessibility alone may permit CGEventTapCreate(ListenOnly), while
  // runtime VerifyOwnEcho guarantees fail-closed detection if the tap is silently deaf.
  if (!AXIsProcessTrusted()) {
    gTapHealthy.store(false, std::memory_order_release);
    gTapEnabled.store(false, std::memory_order_release);
    gFaultListenerLost.store(true, std::memory_order_release);
    return false;
  }

  gFaultListenerLost.store(false, std::memory_order_release);
  gRecentDisableCount.store(0, std::memory_order_relaxed);
  gDisableWindowStartMs.store(0, std::memory_order_relaxed);
  gPhysAccumDx.store(0.0, std::memory_order_relaxed);
  gPhysAccumDy.store(0.0, std::memory_order_relaxed);
  gPhysAccumWindowStartMs.store(0, std::memory_order_relaxed);

  // Initialize physical cursor baseline from current real cursor location (never NaN!)
  const CGPoint cur = GetCurrentCursorLocation();
  gLastPhysMouseX.store(cur.x, std::memory_order_relaxed);
  gLastPhysMouseY.store(cur.y, std::memory_order_relaxed);

  // Heap-owned init synchronization state prevents stack Use-After-Return on timeout
  auto initState = std::make_shared<MonitorInitState>();

  gMonitorThread = std::thread([initState]() {
    const CGEventMask mask =
        CGEventMaskBit(kCGEventMouseMoved) |
        CGEventMaskBit(kCGEventLeftMouseDown) |
        CGEventMaskBit(kCGEventLeftMouseUp) |
        CGEventMaskBit(kCGEventRightMouseDown) |
        CGEventMaskBit(kCGEventRightMouseUp) |
        CGEventMaskBit(kCGEventOtherMouseDown) |
        CGEventMaskBit(kCGEventOtherMouseUp) |
        CGEventMaskBit(kCGEventLeftMouseDragged) |
        CGEventMaskBit(kCGEventRightMouseDragged) |
        CGEventMaskBit(kCGEventOtherMouseDragged) |
        CGEventMaskBit(kCGEventScrollWheel) |
        CGEventMaskBit(kCGEventKeyDown) |
        CGEventMaskBit(kCGEventKeyUp) |
        CGEventMaskBit(kCGEventFlagsChanged);

    CFMachPortRef tap = CGEventTapCreate(
        kCGHIDEventTap,
        kCGHeadInsertEventTap,
        kCGEventTapOptionListenOnly,
        mask,
        MonitorTapCallback,
        nullptr);
    if (!tap) {
      gTapHealthy.store(false, std::memory_order_release);
      gTapEnabled.store(false, std::memory_order_release);
      gFaultListenerLost.store(true, std::memory_order_release);
      {
        std::lock_guard<std::mutex> ilk(initState->mu);
        initState->ok = false;
        initState->done = true;
      }
      initState->cv.notify_all();
      return;
    }

    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
    CFRunLoopRef rl = CFRunLoopGetCurrent();
    CFRetain(rl);

    CFRunLoopSourceContext notifyCtx{};
    notifyCtx.version = 0;
    notifyCtx.perform = NotifySourceCallback;
    CFRunLoopSourceRef notifySource = CFRunLoopSourceCreate(kCFAllocatorDefault, 0, &notifyCtx);

    CFRunLoopTimerRef timer = CFRunLoopTimerCreate(
        kCFAllocatorDefault,
        CFAbsoluteTimeGetCurrent() + 0.25,
        0.5,
        0,
        0,
        HeartbeatTimerCallback,
        nullptr);

    {
      std::lock_guard<std::mutex> tlk(gTapStateMutex);
      gMonitorTap = tap;
      gMonitorSource = source;
      gNotifySource = notifySource;
      gHeartbeatTimer = timer;
      gMonitorRunLoop = rl;
    }

    CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
    if (notifySource) CFRunLoopAddSource(rl, notifySource, kCFRunLoopCommonModes);
    CFRunLoopAddTimer(rl, timer, kCFRunLoopCommonModes);
    CGEventTapEnable(tap, true);

    const bool enabled = CGEventTapIsEnabled(tap);
    gRunLoopHeartbeatMs.store(NowMs(), std::memory_order_release);
    gMonitorRunning.store(enabled, std::memory_order_release);
    gTapEnabled.store(enabled, std::memory_order_release);
    gTapHealthy.store(enabled, std::memory_order_release);
    gFaultListenerLost.store(!enabled, std::memory_order_release);

    {
      std::lock_guard<std::mutex> ilk(initState->mu);
      initState->ok = enabled;
      initState->done = true;
    }
    initState->cv.notify_all();

    if (enabled && !gStopMonitorRequested.load(std::memory_order_acquire)) {
      CFRunLoopRun();
    }

    // Nullify shared pointers under mutex BEFORE CFRelease to prevent any UAF
    {
      std::lock_guard<std::mutex> tlk(gTapStateMutex);
      gMonitorTap = nullptr;
      gMonitorSource = nullptr;
      gNotifySource = nullptr;
      gHeartbeatTimer = nullptr;
      gMonitorRunLoop = nullptr;
    }
    gMonitorRunning.store(false, std::memory_order_release);
    gTapEnabled.store(false, std::memory_order_release);
    gTapHealthy.store(false, std::memory_order_release);

    CGEventTapEnable(tap, false);
    CFRunLoopRemoveTimer(rl, timer, kCFRunLoopCommonModes);
    if (notifySource) {
      CFRunLoopRemoveSource(rl, notifySource, kCFRunLoopCommonModes);
      CFRunLoopSourceInvalidate(notifySource);
      CFRelease(notifySource);
    }
    CFRunLoopRemoveSource(rl, source, kCFRunLoopCommonModes);
    CFRunLoopTimerInvalidate(timer);
    CFRelease(timer);
    CFRelease(source);
    CFRelease(tap);
    CFRelease(rl);
  });

  std::unique_lock<std::mutex> ilk(initState->mu);
  initState->cv.wait_for(ilk, std::chrono::milliseconds(1500), [&]() { return initState->done; });
  return initState->done && initState->ok;
}

bool IsInjectionAborted(uint64_t myEpoch) {
  return gControlEpoch.load(std::memory_order_acquire) != myEpoch ||
         gCancelRequested.load(std::memory_order_acquire) ||
         gFaultListenerLost.load(std::memory_order_acquire);
}

bool SleepInterruptibleMs(int32_t totalMs, uint64_t myEpoch) {
  int32_t remaining = totalMs;
  while (remaining > 0) {
    if (IsInjectionAborted(myEpoch)) return false;
    int32_t step = std::min(remaining, 4);
    usleep(static_cast<useconds_t>(step) * 1000u);
    remaining -= step;
  }
  return !IsInjectionAborted(myEpoch);
}

enum class EchoStatus {
  Ok = 0,
  Aborted = 1,
  SessionLocked = 2,
  SecureInputActive = 3,
  ListenerFault = 4,
};

// Verify our CGEventTap actually received our own tagged event echo (mouse vs keyboard separately).
// Returns explicit EchoStatus so session_locked / secure_input_active are never misreported as 'cancelled'.
EchoStatus VerifyOwnEcho(bool isKeyboard, uint64_t echoBefore, uint64_t myEpoch) {
  auto& counter = isKeyboard ? gKeyOwnEchoCount : gMouseOwnEchoCount;
  const int64_t start = NowMs();
  while (counter.load(std::memory_order_acquire) == echoBefore && (NowMs() - start) < kOwnEchoTimeoutMs) {
    if (IsInjectionAborted(myEpoch)) return EchoStatus::Aborted;
    usleep(2000);
  }
  if (counter.load(std::memory_order_acquire) > echoBefore) {
    return EchoStatus::Ok;
  }
  if (IsInjectionAborted(myEpoch)) return EchoStatus::Aborted;
  const SessionState sess = QuerySessionState();
  if (!sess.onConsole || sess.screenLocked) return EchoStatus::SessionLocked;
  if (isKeyboard && IsSecureEventInputEnabled()) return EchoStatus::SecureInputActive;

  TriggerListenerFault();
  FlushPendingNotifications();
  return EchoStatus::ListenerFault;
}

// ---- Worker Result Struct (converted to JS on main thread) ----

struct WorkerResult {
  bool ok = false;
  bool isAbort = false;
  uint64_t abortEpoch = 0;
  std::string errorCode;
  std::string error;
  int64_t retryAfterMs = 0;
  std::string preemptKind;
  std::vector<std::string> releasedInputs;

  // Optional fields for specific operations
  bool hasXY = false;
  double x = 0.0;
  double y = 0.0;
  bool hasDrag = false;
  double fromX = 0.0;
  double fromY = 0.0;
  double toX = 0.0;
  double toY = 0.0;
  int32_t steps = 0;
  bool hasClickCount = false;
  int32_t clickCount = 0;
  bool hasScroll = false;
  double deltaX = 0.0;
  double deltaY = 0.0;
  bool hasCursorRestored = false;
  bool cursorRestored = false;
  bool hasCodeUnits = false;
  int32_t codeUnits = 0;
  bool hasKeyCode = false;
  int32_t keyCode = 0;
  bool hasMonitorFields = false;
  bool listenerHealthy = false;
  bool faultListenerLost = false;

  // Direct AX checkbox result fields
  bool hasCheckboxFields = false;
  bool cbDispatched = false;
  bool cbHasChanged = false;
  bool cbChanged = false;
  bool cbAlreadyInTargetState = false;
  bool cbHasActualChecked = false;
  bool cbActualChecked = false;
  bool cbExpectedChecked = false;
  bool cbTargetChecked = false;
  bool cbSideEffectPossible = false;
  bool cbRetrySafe = true;
  std::string cbOutcomeState;
  std::string cbDispatchErrorCode;
  bool cbHasMatchedTarget = false;
  int32_t cbMatchedPid = 0;
  std::string cbMatchedWindowTitle;
  std::string cbMatchedWindowIdentifier;
  std::string cbMatchedElementTitle;
  std::string cbMatchedElementIdentifier;
  std::string cbMatchedRole;
};

WorkerResult MakeWorkerError(const std::string& code, const std::string& msg) {
  WorkerResult r;
  r.ok = false;
  r.errorCode = code;
  r.error = msg;
  return r;
}

WorkerResult MakeWorkerAbort(uint64_t myEpoch, std::vector<std::string> released) {
  WorkerResult r;
  r.ok = false;
  r.isAbort = true;
  r.abortEpoch = myEpoch;
  r.releasedInputs = std::move(released);
  return r;
}

bool PreflightWorker(WorkerResult* outErr, uint64_t expectedCancelSeq, bool skipCheckboxInFlightCheck = false) {
  if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
    *outErr = MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
    return false;
  }
  if (!skipCheckboxInFlightCheck && gCheckboxInFlight.load(std::memory_order_acquire)) {
    *outErr = MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
    return false;
  }
  if (!AXIsProcessTrusted()) {
    *outErr = MakeWorkerError(
        "accessibility_denied",
        "macOS Accessibility permission is not granted for the current responsible process.");
    return false;
  }

  const SessionState sess = QuerySessionState();
  if (!sess.onConsole || sess.screenLocked) {
    *outErr = MakeWorkerError(
        "session_locked",
        "macOS GUI session is locked or not on the active console; input injection blocked.");
    return false;
  }

  if (IsSecureEventInputEnabled()) {
    *outErr = MakeWorkerError(
        "secure_input_active",
        "macOS Secure Event Input is active (e.g. password field or authentication prompt); input injection blocked.");
    return false;
  }

  if (gFaultListenerLost.load(std::memory_order_acquire)) {
    *outErr = MakeWorkerError(
        "input_listener_unavailable",
        "macOS physical input monitor previously faulted; explicit monitor recovery is required before resuming.");
    return false;
  }

  if (!IsMonitorHealthyNow()) {
    if (!EnsureMonitorRunningInternal(false) || !IsMonitorHealthyNow()) {
      *outErr = MakeWorkerError(
          "input_listener_unavailable",
          "macOS physical input monitor (CGEventTap) is unavailable or disabled; failing closed to protect user control.");
      return false;
    }
  }

  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  if (until > now) {
    WorkerResult err = MakeWorkerError(
        "user_cooldown_active",
        "User recently operated physical mouse/keyboard; waiting for cooldown before resuming AI desktop input.");
    err.retryAfterMs = until - now;
    err.preemptKind = PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire));
    *outErr = std::move(err);
    return false;
  }

  return true;
}

struct InjectionScopeGuard {
  InjectionScopeGuard() {
    gAnyPhysicalMouseDeltaDuringAction.store(false, std::memory_order_release);
    gInjectionActive.store(true, std::memory_order_release);
  }
  ~InjectionScopeGuard() {
    gInjectionActive.store(false, std::memory_order_release);
  }
};

bool CanSafelyRestoreCursor(uint64_t myEpoch, double expectedEndX, double expectedEndY) {
  if (IsInjectionAborted(myEpoch)) return false;
  if (gAnyPhysicalMouseDeltaDuringAction.load(std::memory_order_acquire)) return false;
  const CGPoint cur = GetCurrentCursorLocation();
  if (std::hypot(cur.x - expectedEndX, cur.y - expectedEndY) > 3.0) {
    return false;
  }
  return true;
}

WorkerResult MakeEchoFailureResult(EchoStatus st, uint64_t myEpoch, std::vector<std::string> released) {
  if (st == EchoStatus::SessionLocked) {
    WorkerResult r = MakeWorkerError(
        "session_locked",
        "macOS GUI session became locked or inactive during input; halted and released held inputs.");
    r.releasedInputs = std::move(released);
    return r;
  }
  if (st == EchoStatus::SecureInputActive) {
    WorkerResult r = MakeWorkerError(
        "secure_input_active",
        "macOS Secure Event Input became active during input; halted and released held inputs.");
    r.releasedInputs = std::move(released);
    return r;
  }
  return MakeWorkerAbort(myEpoch, std::move(released));
}

EchoStatus PostSimpleKeyInterruptible(CGEventSourceRef source, CGKeyCode keyCode, CGEventFlags flags, uint64_t myEpoch, bool verifyEcho) {
  if (IsInjectionAborted(myEpoch)) return EchoStatus::Aborted;
  CGEventRef downEv = CGEventCreateKeyboardEvent(source, keyCode, true);
  CGEventRef upEv = CGEventCreateKeyboardEvent(source, keyCode, false);
  if (!downEv || !upEv) {
    if (downEv) CFRelease(downEv);
    if (upEv) CFRelease(upEv);
    return EchoStatus::Aborted;
  }
  const uint64_t echoBefore = gKeyOwnEchoCount.load(std::memory_order_acquire);
  if (flags != 0) CGEventSetFlags(downEv, flags);
  gLedger.keyCodes.push_back(keyCode);
  PostTaggedEvent(downEv);
  CFRelease(downEv);

  EchoStatus echoSt = verifyEcho ? VerifyOwnEcho(true, echoBefore, myEpoch) : EchoStatus::Ok;
  bool okWait = (echoSt == EchoStatus::Ok) && SleepInterruptibleMs(10, myEpoch);

  if (flags != 0) CGEventSetFlags(upEv, flags);
  PostTaggedEvent(upEv);
  CFRelease(upEv);

  auto it = std::find(gLedger.keyCodes.rbegin(), gLedger.keyCodes.rend(), keyCode);
  if (it != gLedger.keyCodes.rend()) {
    gLedger.keyCodes.erase(std::next(it).base());
  }
  if (echoSt != EchoStatus::Ok) return echoSt;
  return (okWait && !IsInjectionAborted(myEpoch)) ? EchoStatus::Ok : EchoStatus::Aborted;
}

// ---- N-API Helpers ----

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

void SetPropInt64(napi_env env, napi_value obj, const char* key, int64_t val) {
  napi_value v;
  napi_create_int64(env, val, &v);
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

napi_value MakeStringArray(napi_env env, const std::vector<std::string>& items) {
  napi_value arr;
  napi_create_array_with_length(env, items.size(), &arr);
  for (size_t i = 0; i < items.size(); ++i) {
    napi_value s;
    napi_create_string_utf8(env, items[i].c_str(), items[i].size(), &s);
    napi_set_element(env, arr, static_cast<uint32_t>(i), s);
  }
  return arr;
}

napi_value MakeForegroundWindowObj(napi_env env, const ForegroundWindowInfo& fg) {
  if (!fg.valid) {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    return nullVal;
  }
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropInt32(env, obj, "pid", fg.pid);
  SetPropString(env, obj, "app_name", fg.appName);
  SetPropString(env, obj, "bundle_id", fg.bundleId);
  SetPropString(env, obj, "title", fg.title);
  SetPropInt64(env, obj, "window_id", fg.windowId);
  return obj;
}

napi_value MakeErrorResult(napi_env env, const std::string& code, const std::string& msg) {
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", false);
  SetPropString(env, obj, "errorCode", code);
  SetPropString(env, obj, "error", msg);
  SetPropInt64(env, obj, "controlEpoch", static_cast<int64_t>(gControlEpoch.load(std::memory_order_acquire)));
  return obj;
}

napi_value MakeOkResult(napi_env env) {
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", true);
  SetPropInt64(env, obj, "controlEpoch", static_cast<int64_t>(gControlEpoch.load(std::memory_order_acquire)));
  return obj;
}

void AttachCheckboxResultProps(napi_env env, napi_value obj, const WorkerResult& r) {
  if (!r.hasCheckboxFields) return;
  SetPropBool(env, obj, "dispatched", r.cbDispatched);
  if (r.cbHasChanged) {
    SetPropBool(env, obj, "changed", r.cbChanged);
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, obj, "changed", nullVal);
  }
  SetPropBool(env, obj, "alreadyInTargetState", r.cbAlreadyInTargetState);
  if (r.cbHasActualChecked) {
    SetPropBool(env, obj, "actualChecked", r.cbActualChecked);
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, obj, "actualChecked", nullVal);
  }
  SetPropBool(env, obj, "expectedChecked", r.cbExpectedChecked);
  SetPropBool(env, obj, "targetChecked", r.cbTargetChecked);
  SetPropBool(env, obj, "sideEffectPossible", r.cbSideEffectPossible);
  SetPropBool(env, obj, "retrySafe", r.cbRetrySafe);
  if (!r.cbOutcomeState.empty()) SetPropString(env, obj, "outcomeState", r.cbOutcomeState);
  if (!r.cbDispatchErrorCode.empty()) SetPropString(env, obj, "dispatchErrorCode", r.cbDispatchErrorCode);
  if (r.cbHasMatchedTarget) {
    napi_value m;
    napi_create_object(env, &m);
    SetPropInt32(env, m, "pid", r.cbMatchedPid);
    SetPropString(env, m, "windowTitle", r.cbMatchedWindowTitle);
    SetPropString(env, m, "windowIdentifier", r.cbMatchedWindowIdentifier);
    SetPropString(env, m, "elementTitle", r.cbMatchedElementTitle);
    SetPropString(env, m, "elementIdentifier", r.cbMatchedElementIdentifier);
    SetPropString(env, m, "role", r.cbMatchedRole);
    napi_set_named_property(env, obj, "matchedTarget", m);
  }
}

napi_value WorkerResultToJs(napi_env env, const WorkerResult& r) {
  if (r.isAbort) {
    napi_value obj;
    napi_create_object(env, &obj);
    SetPropBool(env, obj, "ok", false);

    const int64_t now = NowMs();
    const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
    const int64_t retryAfter = until > now ? (until - now) : 0;

    if (gFaultListenerLost.load(std::memory_order_acquire)) {
      const bool listenGranted = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted;
      SetPropString(env, obj, "errorCode", "input_listener_unavailable");
      SetPropString(
          env,
          obj,
          "error",
          listenGranted
              ? "macOS physical input event tap became disabled or failed echo verification; input halted fail-closed."
              : "macOS 物理输入监听不可用或未收到事件回声（fail-closed）；如已授予辅助功能，请在「系统设置 → 隐私与安全性 → 输入监控」中勾选当前应用后重新开启开关。");
    } else if (gControlEpoch.load(std::memory_order_acquire) != r.abortEpoch && retryAfter > 0) {
      SetPropString(env, obj, "errorCode", "interrupted_by_user");
      SetPropString(env, obj, "error", "Physical user mouse/keyboard input detected; AI control yielded and released all held inputs.");
      SetPropInt64(env, obj, "retryAfterMs", retryAfter);
      SetPropString(env, obj, "preemptKind", PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)));
    } else {
      SetPropString(env, obj, "errorCode", "cancelled");
      SetPropString(env, obj, "error", "Desktop control operation was cancelled and all held inputs were released.");
    }
    SetPropInt64(env, obj, "controlEpoch", static_cast<int64_t>(gControlEpoch.load(std::memory_order_acquire)));
    napi_set_named_property(env, obj, "releasedInputs", MakeStringArray(env, r.releasedInputs));
    AttachCheckboxResultProps(env, obj, r);
    return obj;
  }

  if (!r.ok) {
    napi_value obj = MakeErrorResult(env, r.errorCode, r.error);
    if (r.retryAfterMs > 0) SetPropInt64(env, obj, "retryAfterMs", r.retryAfterMs);
    if (!r.preemptKind.empty()) SetPropString(env, obj, "preemptKind", r.preemptKind);
    if (!r.releasedInputs.empty()) {
      napi_set_named_property(env, obj, "releasedInputs", MakeStringArray(env, r.releasedInputs));
    }
    if (r.hasMonitorFields) {
      SetPropBool(env, obj, "listenerHealthy", r.listenerHealthy);
      SetPropBool(env, obj, "faultListenerLost", r.faultListenerLost);
    }
    AttachCheckboxResultProps(env, obj, r);
    return obj;
  }

  napi_value obj = MakeOkResult(env);
  if (r.hasXY) {
    SetPropDouble(env, obj, "x", r.x);
    SetPropDouble(env, obj, "y", r.y);
  }
  if (r.hasDrag) {
    SetPropDouble(env, obj, "fromX", r.fromX);
    SetPropDouble(env, obj, "fromY", r.fromY);
    SetPropDouble(env, obj, "toX", r.toX);
    SetPropDouble(env, obj, "toY", r.toY);
    SetPropInt32(env, obj, "steps", r.steps);
  }
  if (r.hasClickCount) SetPropInt32(env, obj, "clickCount", r.clickCount);
  if (r.hasScroll) {
    SetPropDouble(env, obj, "deltaX", r.deltaX);
    SetPropDouble(env, obj, "deltaY", r.deltaY);
  }
  if (r.hasCursorRestored) SetPropBool(env, obj, "cursorRestored", r.cursorRestored);
  if (r.hasCodeUnits) SetPropInt32(env, obj, "codeUnits", r.codeUnits);
  if (r.hasKeyCode) SetPropInt32(env, obj, "keyCode", r.keyCode);
  if (r.hasMonitorFields) {
    SetPropBool(env, obj, "listenerHealthy", r.listenerHealthy);
    SetPropBool(env, obj, "faultListenerLost", r.faultListenerLost);
  }
  if (!r.releasedInputs.empty()) {
    napi_set_named_property(env, obj, "releasedInputs", MakeStringArray(env, r.releasedInputs));
  }
  AttachCheckboxResultProps(env, obj, r);
  return obj;
}

napi_value ResolvedPromise(napi_env env, napi_value val) {
  napi_deferred deferred = nullptr;
  napi_value promise = nullptr;
  napi_create_promise(env, &deferred, &promise);
  napi_resolve_deferred(env, deferred, val);
  return promise;
}

void CallJsEventCallback(napi_env env, napi_value jsCb, void* /*context*/, void* data) {
  std::unique_ptr<NativeEventPayload> payload(static_cast<NativeEventPayload*>(data));
  if (!env || !jsCb || !payload) return;

  napi_value obj;
  napi_create_object(env, &obj);
  SetPropString(env, obj, "event", payload->event);
  SetPropInt64(env, obj, "controlEpoch", static_cast<int64_t>(payload->controlEpoch));
  if (!payload->preemptKind.empty()) SetPropString(env, obj, "preemptKind", payload->preemptKind);
  if (payload->retryAfterMs > 0) SetPropInt64(env, obj, "retryAfterMs", payload->retryAfterMs);
  if (!payload->errorCode.empty()) SetPropString(env, obj, "errorCode", payload->errorCode);

  napi_value recv;
  napi_get_undefined(env, &recv);
  napi_call_function(env, recv, jsCb, 1, &obj, nullptr);
}

// ---- Generic Async Worker Plumbing ----

struct AsyncTaskData {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  uint64_t expectedCancelSeq = 0;
  std::function<WorkerResult(uint64_t)> execute;
  WorkerResult result;
};

void AsyncExecuteCb(napi_env /*env*/, void* data) {
  auto* task = static_cast<AsyncTaskData*>(data);
  if (!task || !task->execute) return;
  try {
    task->result = task->execute(task->expectedCancelSeq);
  } catch (const std::exception& ex) {
    task->result = MakeWorkerError("native_exception", ex.what());
  } catch (...) {
    task->result = MakeWorkerError("native_exception", "Unknown exception in macOS computer-use worker");
  }
}

void AsyncCompleteCb(napi_env env, napi_status status, void* data) {
  std::unique_ptr<AsyncTaskData> task(static_cast<AsyncTaskData*>(data));
  if (!task) return;
  if (task->work) {
    napi_delete_async_work(env, task->work);
    task->work = nullptr;
  }
  if (status == napi_cancelled) {
    napi_resolve_deferred(env, task->deferred, MakeErrorResult(env, "cancelled", "Async task cancelled."));
    return;
  }
  napi_resolve_deferred(env, task->deferred, WorkerResultToJs(env, task->result));
}

napi_value ScheduleAsyncWork(napi_env env, const char* name, std::function<WorkerResult(uint64_t)> fn) {
  auto* task = new AsyncTaskData();
  task->expectedCancelSeq = gCancelSeq.load(std::memory_order_acquire);
  task->execute = std::move(fn);

  napi_value promise = nullptr;
  if (napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
    delete task;
    return MakeErrorResult(env, "native_async_schedule_failed", "Failed to create N-API promise.");
  }

  napi_value resourceName = nullptr;
  if (napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resourceName) != napi_ok ||
      napi_create_async_work(env, nullptr, resourceName, AsyncExecuteCb, AsyncCompleteCb, task, &task->work) != napi_ok) {
    napi_deferred d = task->deferred;
    delete task;
    napi_resolve_deferred(env, d, MakeErrorResult(env, "native_async_schedule_failed", "Failed to create N-API async work."));
    return promise;
  }

  if (napi_queue_async_work(env, task->work) != napi_ok) {
    napi_deferred d = task->deferred;
    napi_delete_async_work(env, task->work);
    delete task;
    napi_resolve_deferred(env, d, MakeErrorResult(env, "native_async_schedule_failed", "Failed to queue N-API async work."));
    return promise;
  }
  return promise;
}

// ---- Signing Info Helper ----

struct SelfSigningInfo {
  bool inspected = false;
  bool isAdHocSigned = false;
  std::string teamId;
  std::string identifier;
};

std::string CFStringToUtf8(CFStringRef str) {
  if (!str) return "";
  CFIndex len = CFStringGetLength(str);
  CFIndex maxSize = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  std::string out(static_cast<size_t>(maxSize), '\0');
  if (CFStringGetCString(str, out.data(), maxSize, kCFStringEncodingUTF8)) {
    out.resize(std::strlen(out.c_str()));
    return out;
  }
  return "";
}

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

// ---- N-API Entrypoints ----

napi_value SetEventCallback(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  napi_threadsafe_function oldTsfn = nullptr;
  napi_threadsafe_function newTsfn = nullptr;

  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[0], &vt);
    if (vt == napi_function) {
      napi_value name;
      napi_create_string_utf8(env, "computer_use_native_event", NAPI_AUTO_LENGTH, &name);
      if (napi_create_threadsafe_function(
              env, argv[0], nullptr, name, 64, 1, nullptr, nullptr, nullptr, CallJsEventCallback, &newTsfn) == napi_ok) {
        napi_unref_threadsafe_function(env, newTsfn);
      } else {
        newTsfn = nullptr;
      }
    }
  }

  {
    std::lock_guard<std::mutex> lk(gTsfnMutex);
    oldTsfn = gEventTsfn;
    gEventTsfn = newTsfn;
  }
  if (oldTsfn) {
    napi_release_threadsafe_function(oldTsfn, napi_tsfn_abort);
  }
  return MakeOkResult(env);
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
  const bool secureInputActive = IsSecureEventInputEnabled();
  const SessionState sess = QuerySessionState();
  const SelfSigningInfo signing = QuerySelfSigningInfo();
  const IOHIDAccessType listenAccess = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent);
  const CGPoint cursor = GetCurrentCursorLocation();
  const ForegroundWindowInfo fg = QueryForegroundWindow();

  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  const int64_t cooldownMs = until > now ? (until - now) : 0;
  const uint64_t mouseEcho = gMouseOwnEchoCount.load(std::memory_order_relaxed);
  const uint64_t keyEcho = gKeyOwnEchoCount.load(std::memory_order_relaxed);

  SetPropBool(env, obj, "ok", true);
  SetPropInt32(env, obj, "abiVersion", kNativeAbiVersion);
  SetPropString(env, obj, "platform", "darwin");
  SetPropInt32(env, obj, "pid", static_cast<int32_t>(selfPid));
  SetPropString(env, obj, "processPath", selfPath);
  SetPropInt32(env, obj, "responsiblePid", static_cast<int32_t>(respPid));
  SetPropString(env, obj, "responsiblePath", respPath);
  SetPropBool(env, obj, "accessibilityGranted", accessibilityGranted);
  SetPropBool(env, obj, "screenRecordingGranted", screenRecordingGranted);
  SetPropBool(env, obj, "listenAccessGranted", listenAccess == kIOHIDAccessTypeGranted);
  SetPropBool(env, obj, "secureInputActive", secureInputActive);
  SetPropBool(env, obj, "sessionLocked", sess.screenLocked || !sess.onConsole);
  SetPropBool(env, obj, "onConsole", sess.onConsole);
  SetPropBool(env, obj, "signingInspected", signing.inspected);
  SetPropBool(env, obj, "isAdHocSigned", signing.isAdHocSigned);
  SetPropString(env, obj, "teamId", signing.teamId);
  SetPropString(env, obj, "signingIdentifier", signing.identifier);
  SetPropDouble(env, obj, "cursorX", cursor.x);
  SetPropDouble(env, obj, "cursorY", cursor.y);
  SetPropBool(env, obj, "monitorRunning", gMonitorRunning.load(std::memory_order_acquire));
  SetPropBool(env, obj, "listenerHealthy", IsMonitorHealthyNow());
  SetPropBool(env, obj, "faultListenerLost", gFaultListenerLost.load(std::memory_order_acquire));
  SetPropInt64(env, obj, "controlEpoch", static_cast<int64_t>(gControlEpoch.load(std::memory_order_acquire)));
  SetPropInt64(env, obj, "cooldownRemainingMs", cooldownMs);
  SetPropInt64(env, obj, "lastPreemptAtMs", gLastPreemptWallMs.load(std::memory_order_relaxed));
  SetPropString(env, obj, "lastPreemptKind", PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)));
  SetPropInt64(env, obj, "mouseOwnEchoCount", static_cast<int64_t>(mouseEcho));
  SetPropInt64(env, obj, "keyOwnEchoCount", static_cast<int64_t>(keyEcho));
  SetPropInt64(env, obj, "ownEchoCount", static_cast<int64_t>(mouseEcho + keyEcho));
  napi_set_named_property(env, obj, "foregroundWindow", MakeForegroundWindowObj(env, fg));
  return obj;
}

napi_value StartMonitor(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool explicitReset = false;
  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[0], &vt);
    if (vt == napi_boolean) {
      napi_get_value_bool(env, argv[0], &explicitReset);
    }
  }

  const uint64_t myOpSeq = gMonitorOpSeq.fetch_add(1, std::memory_order_acq_rel) + 1;
  return ScheduleAsyncWork(env, "computer_use_start_monitor", [explicitReset, myOpSeq](uint64_t) -> WorkerResult {
    bool superseded = false;
    const bool ok = EnsureMonitorRunningInternal(explicitReset, myOpSeq, &superseded);
    WorkerResult r;
    r.ok = ok;
    r.hasMonitorFields = true;
    r.listenerHealthy = IsMonitorHealthyNow();
    r.faultListenerLost = gFaultListenerLost.load(std::memory_order_acquire);
    if (!ok) {
      if (superseded) {
        r.errorCode = "cancelled";
        r.error = "macOS StartMonitor superseded by a newer monitor lifecycle request.";
      } else {
        const bool listenGranted = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted;
        r.errorCode = "input_listener_unavailable";
        r.error = listenGranted
                      ? "Failed to start macOS CGEventTap input monitor (or listener previously faulted without explicit recovery)."
                      : "无法启动 macOS 物理输入监听（CGEventTap）；如已授予辅助功能，请在「系统设置 → 隐私与安全性 → 输入监控」中勾选当前应用后重新开启开关。";
      }
    }
    return r;
  });
}

napi_value StopMonitor(napi_env env, napi_callback_info /*info*/) {
  const uint64_t myOpSeq = gMonitorOpSeq.fetch_add(1, std::memory_order_acq_rel) + 1;
  return ScheduleAsyncWork(env, "computer_use_stop_monitor", [myOpSeq](uint64_t) -> WorkerResult {
    StopMonitorInternal(myOpSeq);
    WorkerResult r;
    r.ok = true;
    r.hasMonitorFields = true;
    r.listenerHealthy = IsMonitorHealthyNow();
    r.faultListenerLost = gFaultListenerLost.load(std::memory_order_acquire);
    return r;
  });
}

napi_value GetForegroundWindowApi(napi_env env, napi_callback_info /*info*/) {
  const ForegroundWindowInfo fg = QueryForegroundWindow();
  napi_value res = MakeOkResult(env);
  napi_set_named_property(env, res, "foregroundWindow", MakeForegroundWindowObj(env, fg));
  return res;
}

napi_value CancelActive(napi_env env, napi_callback_info /*info*/) {
  {
    std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
    gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
    gCancelRequested.store(true, std::memory_order_release);
    gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
    if (gActiveCheckboxPhase) {
      int expected = static_cast<int>(DirectDispatchPhase::PreDispatch);
      gActiveCheckboxPhase->compare_exchange_strong(
          expected, static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
    }
  }
  std::vector<std::string> released;
  bool releaseDeferred = false;
  {
    std::unique_lock<std::mutex> lk(gInjectMutex, std::try_to_lock);
    if (lk.owns_lock()) {
      released = EmergencyReleaseLedgerLocked();
    } else {
      // Worker thread currently holds gInjectMutex; it observes gCancelRequested within <=4ms
      // and performs EmergencyReleaseLedgerLocked() before returning. Never lie that release already finished.
      releaseDeferred = true;
    }
  }
  napi_value res = MakeOkResult(env);
  SetPropBool(env, res, "cancelSignaled", true);
  SetPropBool(env, res, "releaseDeferred", releaseDeferred);
  napi_set_named_property(env, res, "releasedInputs", MakeStringArray(env, released));
  return res;
}

napi_value EmergencyRelease(napi_env env, napi_callback_info /*info*/) {
  {
    std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
    gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
    gCancelRequested.store(true, std::memory_order_release);
    gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
    if (gActiveCheckboxPhase) {
      int expected = static_cast<int>(DirectDispatchPhase::PreDispatch);
      gActiveCheckboxPhase->compare_exchange_strong(
          expected, static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
    }
  }

  return ScheduleAsyncWork(env, "computer_use_emergency_release", [](uint64_t) -> WorkerResult {
    WorkerResult r;
    r.ok = true;
    {
      std::lock_guard<std::mutex> lk(gInjectMutex);
      r.releasedInputs = EmergencyReleaseLedgerLocked();
    }
    return r;
  });
}

napi_value MoveMouse(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "moveMouse requires (x, y)"));
  }
  double x = 0.0, y = 0.0;
  if (napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      !std::isfinite(x) || !std::isfinite(y)) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "x and y must be finite numbers"));
  }

  return ScheduleAsyncWork(env, "computer_use_move_mouse", [x, y](uint64_t expectedCancelSeq) -> WorkerResult {
    WorkerResult preErr;
    if (!PreflightWorker(&preErr, expectedCancelSeq)) return preErr;

    std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
    if (!lock.owns_lock()) {
      return MakeWorkerError("control_busy", "Another desktop control input action is currently in progress.");
    }
    if (gCheckboxInFlight.load(std::memory_order_seq_cst)) {
      return MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
    }
    if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
      return MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
    }

    const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
    gCancelRequested.store(false, std::memory_order_release);
    InjectionScopeGuard scope;

    CGEventSourceRef source = CreatePrivateTaggedSource();
    const uint64_t echoBefore = gMouseOwnEchoCount.load(std::memory_order_acquire);
    RecordOwnInjectionPoint(x, y);
    CGEventRef moveEv = CGEventCreateMouseEvent(
        source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
    if (!moveEv) {
      if (source) CFRelease(source);
      return MakeWorkerError("event_creation_failed", "Failed to create mouse move CGEvent");
    }
    PostTaggedEvent(moveEv);
    CFRelease(moveEv);
    if (source) CFRelease(source);

    const EchoStatus echoSt = VerifyOwnEcho(false, echoBefore, myEpoch);
    if (echoSt != EchoStatus::Ok) {
      return MakeEchoFailureResult(echoSt, myEpoch, EmergencyReleaseLedgerLocked());
    }
    if (IsInjectionAborted(myEpoch)) {
      return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
    }

    WorkerResult r;
    r.ok = true;
    r.hasXY = true;
    r.x = x;
    r.y = y;
    return r;
  });
}

napi_value ClickMouse(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value argv[6];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "clickMouse requires (x, y, button?, clickCount?, modifierMask?, restoreCursor?)"));
  }

  double x = 0.0, y = 0.0;
  int32_t buttonIndex = 0;
  int32_t clickCount = 1;
  uint32_t modifierMask = 0;
  bool restoreCursor = false;

  if (napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      !std::isfinite(x) || !std::isfinite(y)) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "x and y must be finite numbers"));
  }
  if (argc >= 3) napi_get_value_int32(env, argv[2], &buttonIndex);
  if (argc >= 4) napi_get_value_int32(env, argv[3], &clickCount);
  if (argc >= 5) napi_get_value_uint32(env, argv[4], &modifierMask);
  if (argc >= 6) napi_get_value_bool(env, argv[5], &restoreCursor);
  clickCount = std::clamp(clickCount, 1, 3);

  return ScheduleAsyncWork(
      env,
      "computer_use_click_mouse",
      [x, y, buttonIndex, clickCount, modifierMask, restoreCursor](uint64_t expectedCancelSeq) -> WorkerResult {
        WorkerResult preErr;
        if (!PreflightWorker(&preErr, expectedCancelSeq)) return preErr;

        std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
        if (!lock.owns_lock()) {
          return MakeWorkerError("control_busy", "Another desktop control input action is currently in progress.");
        }
        if (gCheckboxInFlight.load(std::memory_order_seq_cst)) {
          return MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
        }
        if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
          return MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
        }

        const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
        gCancelRequested.store(false, std::memory_order_release);
        InjectionScopeGuard scope;

        CGEventType downType = kCGEventLeftMouseDown;
        CGEventType upType = kCGEventLeftMouseUp;
        CGMouseButton cgButton = kCGMouseButtonLeft;
        uint32_t btnBit = kBtnLeft;
        if (buttonIndex == 1) {
          downType = kCGEventRightMouseDown;
          upType = kCGEventRightMouseUp;
          cgButton = kCGMouseButtonRight;
          btnBit = kBtnRight;
        } else if (buttonIndex == 2) {
          downType = kCGEventOtherMouseDown;
          upType = kCGEventOtherMouseUp;
          cgButton = kCGMouseButtonCenter;
          btnBit = kBtnMiddle;
        }

        const CGPoint savedCursor = GetCurrentCursorLocation();
        CGEventSourceRef source = CreatePrivateTaggedSource();
        const CGPoint pt = CGPointMake(x, y);
        const CGEventFlags flags = ModifierMaskToCGFlags(modifierMask);

        const uint64_t echoBefore = gMouseOwnEchoCount.load(std::memory_order_acquire);
        RecordOwnInjectionPoint(x, y);
        CGEventRef moveEv = CGEventCreateMouseEvent(source, kCGEventMouseMoved, pt, cgButton);
        if (moveEv) {
          PostTaggedEvent(moveEv);
          CFRelease(moveEv);
        }
        const EchoStatus echoSt = VerifyOwnEcho(false, echoBefore, myEpoch);
        if (echoSt != EchoStatus::Ok) {
          if (source) CFRelease(source);
          return MakeEchoFailureResult(echoSt, myEpoch, EmergencyReleaseLedgerLocked());
        }
        if (!SleepInterruptibleMs(8, myEpoch)) {
          if (source) CFRelease(source);
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        if (modifierMask != 0) {
          PostModifierTransitionTracked(source, modifierMask, true);
          if (!SleepInterruptibleMs(6, myEpoch)) {
            if (source) CFRelease(source);
            return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
          }
        }

        for (int32_t i = 1; i <= clickCount; ++i) {
          if (IsInjectionAborted(myEpoch)) {
            if (source) CFRelease(source);
            return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
          }
          CGEventRef downEv = CGEventCreateMouseEvent(source, downType, pt, cgButton);
          CGEventRef upEv = CGEventCreateMouseEvent(source, upType, pt, cgButton);
          if (!downEv || !upEv) {
            if (downEv) CFRelease(downEv);
            if (upEv) CFRelease(upEv);
            if (source) CFRelease(source);
            EmergencyReleaseLedgerLocked();
            return MakeWorkerError("event_creation_failed", "Failed to create mouse click CGEvent");
          }
          CGEventSetIntegerValueField(downEv, kCGMouseEventClickState, i);
          CGEventSetIntegerValueField(upEv, kCGMouseEventClickState, i);
          if (flags != 0) {
            CGEventSetFlags(downEv, flags);
            CGEventSetFlags(upEv, flags);
          }
          gLedger.mouseButtonsMask |= btnBit;
          RecordOwnInjectionPoint(x, y);
          PostTaggedEvent(downEv);
          CFRelease(downEv);

          bool okWait = SleepInterruptibleMs(12, myEpoch);
          // If preempted during click hold, release at CURRENT cursor position (never yank back)
          if (!okWait || IsInjectionAborted(myEpoch)) {
            CFRelease(upEv);
            if (source) CFRelease(source);
            return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
          }
          RecordOwnInjectionPoint(x, y);
          PostTaggedEvent(upEv);
          gLedger.mouseButtonsMask &= ~btnBit;
          CFRelease(upEv);

          if (i < clickCount && !SleepInterruptibleMs(20, myEpoch)) {
            if (source) CFRelease(source);
            return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
          }
        }

        if (modifierMask != 0) {
          SleepInterruptibleMs(6, myEpoch);
          PostModifierTransitionTracked(source, modifierMask, false);
        }

        bool cursorRestored = false;
        if (restoreCursor && CanSafelyRestoreCursor(myEpoch, x, y)) {
          RecordOwnInjectionPoint(savedCursor.x, savedCursor.y);
          CGEventRef backEv = CGEventCreateMouseEvent(source, kCGEventMouseMoved, savedCursor, kCGMouseButtonLeft);
          if (backEv) {
            PostTaggedEvent(backEv);
            CFRelease(backEv);
            cursorRestored = true;
          }
        }
        if (source) CFRelease(source);

        if (IsInjectionAborted(myEpoch)) {
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        WorkerResult r;
        r.ok = true;
        r.hasXY = true;
        r.x = x;
        r.y = y;
        r.hasClickCount = true;
        r.clickCount = clickCount;
        r.hasCursorRestored = true;
        r.cursorRestored = cursorRestored;
        return r;
      });
}

napi_value DragMouse(napi_env env, napi_callback_info info) {
  size_t argc = 8;
  napi_value argv[8];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 4) {
    return ResolvedPromise(
        env,
        MakeErrorResult(env, "invalid_arguments", "dragMouse requires (fromX, fromY, toX, toY, button?, durationMs?, modifierMask?, restoreCursor?)"));
  }

  double fromX = 0.0, fromY = 0.0, toX = 0.0, toY = 0.0;
  int32_t buttonIndex = 0;
  int32_t durationMs = 400;
  uint32_t modifierMask = 0;
  bool restoreCursor = false;

  if (napi_get_value_double(env, argv[0], &fromX) != napi_ok ||
      napi_get_value_double(env, argv[1], &fromY) != napi_ok ||
      napi_get_value_double(env, argv[2], &toX) != napi_ok ||
      napi_get_value_double(env, argv[3], &toY) != napi_ok ||
      !std::isfinite(fromX) || !std::isfinite(fromY) ||
      !std::isfinite(toX) || !std::isfinite(toY)) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "drag coordinates must be finite numbers"));
  }
  if (argc >= 5) napi_get_value_int32(env, argv[4], &buttonIndex);
  if (argc >= 6) napi_get_value_int32(env, argv[5], &durationMs);
  if (argc >= 7) napi_get_value_uint32(env, argv[6], &modifierMask);
  if (argc >= 8) napi_get_value_bool(env, argv[7], &restoreCursor);

  durationMs = std::clamp(durationMs, 80, 3000);
  const int32_t steps = std::clamp(durationMs / 14, 4, 220);
  const int32_t stepMs = std::max(4, durationMs / steps);

  return ScheduleAsyncWork(
      env,
      "computer_use_drag_mouse",
      [fromX, fromY, toX, toY, buttonIndex, steps, stepMs, modifierMask, restoreCursor](uint64_t expectedCancelSeq) -> WorkerResult {
        WorkerResult preErr;
        if (!PreflightWorker(&preErr, expectedCancelSeq)) return preErr;

        std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
        if (!lock.owns_lock()) {
          return MakeWorkerError("control_busy", "Another desktop control input action is currently in progress.");
        }
        if (gCheckboxInFlight.load(std::memory_order_seq_cst)) {
          return MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
        }
        if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
          return MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
        }

        const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
        gCancelRequested.store(false, std::memory_order_release);
        InjectionScopeGuard scope;

        CGEventType downType = kCGEventLeftMouseDown;
        CGEventType dragType = kCGEventLeftMouseDragged;
        CGEventType upType = kCGEventLeftMouseUp;
        CGMouseButton cgButton = kCGMouseButtonLeft;
        uint32_t btnBit = kBtnLeft;
        if (buttonIndex == 1) {
          downType = kCGEventRightMouseDown;
          dragType = kCGEventRightMouseDragged;
          upType = kCGEventRightMouseUp;
          cgButton = kCGMouseButtonRight;
          btnBit = kBtnRight;
        } else if (buttonIndex == 2) {
          downType = kCGEventOtherMouseDown;
          dragType = kCGEventOtherMouseDragged;
          upType = kCGEventOtherMouseUp;
          cgButton = kCGMouseButtonCenter;
          btnBit = kBtnMiddle;
        }

        const CGPoint savedCursor = GetCurrentCursorLocation();
        CGEventSourceRef source = CreatePrivateTaggedSource();
        const CGEventFlags flags = ModifierMaskToCGFlags(modifierMask);
        const CGPoint startPt = CGPointMake(fromX, fromY);

        const uint64_t echoBefore = gMouseOwnEchoCount.load(std::memory_order_acquire);
        RecordOwnInjectionPoint(fromX, fromY);
        CGEventRef moveEv = CGEventCreateMouseEvent(source, kCGEventMouseMoved, startPt, cgButton);
        if (moveEv) {
          PostTaggedEvent(moveEv);
          CFRelease(moveEv);
        }
        const EchoStatus echoSt = VerifyOwnEcho(false, echoBefore, myEpoch);
        if (echoSt != EchoStatus::Ok) {
          if (source) CFRelease(source);
          return MakeEchoFailureResult(echoSt, myEpoch, EmergencyReleaseLedgerLocked());
        }
        if (!SleepInterruptibleMs(10, myEpoch)) {
          if (source) CFRelease(source);
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        if (modifierMask != 0) {
          PostModifierTransitionTracked(source, modifierMask, true);
          if (!SleepInterruptibleMs(6, myEpoch)) {
            if (source) CFRelease(source);
            return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
          }
        }

        gLedger.mouseButtonsMask |= btnBit;
        RecordOwnInjectionPoint(fromX, fromY);
        CGEventRef downEv = CGEventCreateMouseEvent(source, downType, startPt, cgButton);
        if (!downEv) {
          if (source) CFRelease(source);
          EmergencyReleaseLedgerLocked();
          return MakeWorkerError("event_creation_failed", "Failed to create drag mouse down CGEvent");
        }
        CGEventSetIntegerValueField(downEv, kCGMouseEventClickState, 1);
        if (flags != 0) CGEventSetFlags(downEv, flags);
        PostTaggedEvent(downEv);
        CFRelease(downEv);

        double prevIx = fromX;
        double prevIy = fromY;
        for (int32_t i = 1; i <= steps; ++i) {
          if (!SleepInterruptibleMs(stepMs, myEpoch)) {
            if (source) CFRelease(source);
            return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
          }
          // Periodically re-check session lock & secure input mid-drag
          if ((i % 8) == 0) {
            const SessionState sess = QuerySessionState();
            if (!sess.onConsole || sess.screenLocked) {
              if (source) CFRelease(source);
              auto released = EmergencyReleaseLedgerLocked();
              WorkerResult err = MakeWorkerError("session_locked", "macOS GUI session became locked during drag; halted and released.");
              err.releasedInputs = std::move(released);
              return err;
            }
            if (IsSecureEventInputEnabled()) {
              if (source) CFRelease(source);
              auto released = EmergencyReleaseLedgerLocked();
              WorkerResult err = MakeWorkerError("secure_input_active", "macOS Secure Event Input became active during drag; halted and released.");
              err.releasedInputs = std::move(released);
              return err;
            }
          }

          const double t = static_cast<double>(i) / static_cast<double>(steps);
          const double ix = fromX + (toX - fromX) * t;
          const double iy = fromY + (toY - fromY) * t;
          const int64_t deltaX = static_cast<int64_t>(std::llround(ix - prevIx));
          const int64_t deltaY = static_cast<int64_t>(std::llround(iy - prevIy));
          prevIx = ix;
          prevIy = iy;

          const bool shouldVerifyEcho = (i % 16) == 0;
          const uint64_t stepEchoBefore = shouldVerifyEcho ? gMouseOwnEchoCount.load(std::memory_order_acquire) : 0;

          RecordOwnInjectionPoint(ix, iy);
          CGEventRef dragEv = CGEventCreateMouseEvent(source, dragType, CGPointMake(ix, iy), cgButton);
          if (dragEv) {
            CGEventSetIntegerValueField(dragEv, kCGMouseEventDeltaX, deltaX);
            CGEventSetIntegerValueField(dragEv, kCGMouseEventDeltaY, deltaY);
            if (flags != 0) CGEventSetFlags(dragEv, flags);
            PostTaggedEvent(dragEv);
            CFRelease(dragEv);
          }
          if (shouldVerifyEcho) {
            const EchoStatus stepEchoSt = VerifyOwnEcho(false, stepEchoBefore, myEpoch);
            if (stepEchoSt != EchoStatus::Ok) {
              if (source) CFRelease(source);
              return MakeEchoFailureResult(stepEchoSt, myEpoch, EmergencyReleaseLedgerLocked());
            }
          }
        }

        if (IsInjectionAborted(myEpoch)) {
          if (source) CFRelease(source);
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        RecordOwnInjectionPoint(toX, toY);
        CGEventRef upEv = CGEventCreateMouseEvent(source, upType, CGPointMake(toX, toY), cgButton);
        if (upEv) {
          CGEventSetIntegerValueField(upEv, kCGMouseEventClickState, 1);
          if (flags != 0) CGEventSetFlags(upEv, flags);
          PostTaggedEvent(upEv);
          CFRelease(upEv);
        }
        gLedger.mouseButtonsMask &= ~btnBit;

        if (modifierMask != 0) {
          SleepInterruptibleMs(6, myEpoch);
          PostModifierTransitionTracked(source, modifierMask, false);
        }

        bool cursorRestored = false;
        if (restoreCursor && CanSafelyRestoreCursor(myEpoch, toX, toY)) {
          RecordOwnInjectionPoint(savedCursor.x, savedCursor.y);
          CGEventRef backEv = CGEventCreateMouseEvent(source, kCGEventMouseMoved, savedCursor, kCGMouseButtonLeft);
          if (backEv) {
            PostTaggedEvent(backEv);
            CFRelease(backEv);
            cursorRestored = true;
          }
        }
        if (source) CFRelease(source);

        if (IsInjectionAborted(myEpoch)) {
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        WorkerResult r;
        r.ok = true;
        r.hasDrag = true;
        r.fromX = fromX;
        r.fromY = fromY;
        r.toX = toX;
        r.toY = toY;
        r.steps = steps;
        r.hasCursorRestored = true;
        r.cursorRestored = cursorRestored;
        return r;
      });
}

napi_value ScrollMouse(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 4) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "scrollMouse requires (x, y, deltaX, deltaY, restoreCursor?)"));
  }

  double x = 0.0, y = 0.0, deltaX = 0.0, deltaY = 0.0;
  bool restoreCursor = false;
  if (napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      napi_get_value_double(env, argv[2], &deltaX) != napi_ok ||
      napi_get_value_double(env, argv[3], &deltaY) != napi_ok ||
      !std::isfinite(x) || !std::isfinite(y) ||
      !std::isfinite(deltaX) || !std::isfinite(deltaY)) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "scroll arguments must be finite numbers"));
  }
  if (argc >= 5) napi_get_value_bool(env, argv[4], &restoreCursor);

  return ScheduleAsyncWork(
      env,
      "computer_use_scroll_mouse",
      [x, y, deltaX, deltaY, restoreCursor](uint64_t expectedCancelSeq) -> WorkerResult {
        WorkerResult preErr;
        if (!PreflightWorker(&preErr, expectedCancelSeq)) return preErr;

        std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
        if (!lock.owns_lock()) {
          return MakeWorkerError("control_busy", "Another desktop control input action is currently in progress.");
        }
        if (gCheckboxInFlight.load(std::memory_order_seq_cst)) {
          return MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
        }
        if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
          return MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
        }

        const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
        gCancelRequested.store(false, std::memory_order_release);
        InjectionScopeGuard scope;

        const CGPoint savedCursor = GetCurrentCursorLocation();
        CGEventSourceRef source = CreatePrivateTaggedSource();
        const uint64_t echoBefore = gMouseOwnEchoCount.load(std::memory_order_acquire);
        RecordOwnInjectionPoint(x, y);
        CGEventRef moveEv = CGEventCreateMouseEvent(
            source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
        if (moveEv) {
          PostTaggedEvent(moveEv);
          CFRelease(moveEv);
        }
        const EchoStatus echoSt = VerifyOwnEcho(false, echoBefore, myEpoch);
        if (echoSt != EchoStatus::Ok) {
          if (source) CFRelease(source);
          return MakeEchoFailureResult(echoSt, myEpoch, EmergencyReleaseLedgerLocked());
        }
        if (!SleepInterruptibleMs(8, myEpoch)) {
          if (source) CFRelease(source);
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        const int32_t wheelY = static_cast<int32_t>(std::llround(-deltaY));
        const int32_t wheelX = static_cast<int32_t>(std::llround(-deltaX));
        CGEventRef scrollEv = CGEventCreateScrollWheelEvent(
            source, kCGScrollEventUnitPixel, 2, wheelY, wheelX);
        if (!scrollEv) {
          if (source) CFRelease(source);
          return MakeWorkerError("event_creation_failed", "Failed to create scroll CGEvent");
        }
        PostTaggedEvent(scrollEv);
        CFRelease(scrollEv);

        bool cursorRestored = false;
        if (restoreCursor && CanSafelyRestoreCursor(myEpoch, x, y)) {
          RecordOwnInjectionPoint(savedCursor.x, savedCursor.y);
          CGEventRef backEv = CGEventCreateMouseEvent(source, kCGEventMouseMoved, savedCursor, kCGMouseButtonLeft);
          if (backEv) {
            PostTaggedEvent(backEv);
            CFRelease(backEv);
            cursorRestored = true;
          }
        }
        if (source) CFRelease(source);

        if (IsInjectionAborted(myEpoch)) {
          return MakeWorkerAbort(myEpoch, EmergencyReleaseLedgerLocked());
        }

        WorkerResult r;
        r.ok = true;
        r.hasXY = true;
        r.x = x;
        r.y = y;
        r.hasScroll = true;
        r.deltaX = deltaX;
        r.deltaY = deltaY;
        r.hasCursorRestored = true;
        r.cursorRestored = cursorRestored;
        return r;
      });
}

napi_value TypeText(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "typeText requires (text)"));
  }

  size_t strLen = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &strLen) != napi_ok) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "text must be a string"));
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
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_utf8", "Failed to decode UTF-8 text"));
  }
  const CFIndex utf16Len = CFStringGetLength(cfStr);
  std::vector<UniChar> chars(static_cast<size_t>(utf16Len));
  if (utf16Len > 0) {
    CFStringGetCharacters(cfStr, CFRangeMake(0, utf16Len), chars.data());
  }
  CFRelease(cfStr);

  return ScheduleAsyncWork(
      env,
      "computer_use_type_text",
      [chars = std::move(chars)](uint64_t expectedCancelSeq) -> WorkerResult {
        WorkerResult preErr;
        if (!PreflightWorker(&preErr, expectedCancelSeq)) return preErr;

        std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
        if (!lock.owns_lock()) {
          return MakeWorkerError("control_busy", "Another desktop control input action is currently in progress.");
        }
        if (gCheckboxInFlight.load(std::memory_order_seq_cst)) {
          return MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
        }
        if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
          return MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
        }

        const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
        gCancelRequested.store(false, std::memory_order_release);
        InjectionScopeGuard scope;

        CGEventSourceRef source = CreatePrivateTaggedSource();
        constexpr size_t kChunkLimit = 4;
        std::vector<UniChar> chunk;
        chunk.reserve(kChunkLimit + 1);
        bool aborted = false;
        bool eventCreationFailed = false;
        bool sessionLockedMidType = false;
        bool secureInputMidType = false;
        size_t chunkCount = 0;

        auto checkMidSafety = [&]() -> bool {
          if (IsInjectionAborted(myEpoch)) {
            aborted = true;
            return false;
          }
          const SessionState sess = QuerySessionState();
          if (!sess.onConsole || sess.screenLocked) {
            sessionLockedMidType = true;
            aborted = true;
            return false;
          }
          if (IsSecureEventInputEnabled()) {
            secureInputMidType = true;
            aborted = true;
            return false;
          }
          return true;
        };

        auto flushChunk = [&]() -> bool {
          if (chunk.empty()) return true;
          if (!checkMidSafety()) return false;

          CGEventRef downEv = CGEventCreateKeyboardEvent(source, 0, true);
          CGEventRef upEv = CGEventCreateKeyboardEvent(source, 0, false);
          if (!downEv || !upEv) {
            if (downEv) CFRelease(downEv);
            if (upEv) CFRelease(upEv);
            eventCreationFailed = true;
            aborted = true;
            return false;
          }
          const bool shouldVerifyEcho = (chunkCount == 0) || ((chunkCount % 8) == 0);
          const uint64_t echoBefore = shouldVerifyEcho ? gKeyOwnEchoCount.load(std::memory_order_acquire) : 0;

          CGEventKeyboardSetUnicodeString(downEv, static_cast<UniCharCount>(chunk.size()), chunk.data());
          CGEventKeyboardSetUnicodeString(upEv, static_cast<UniCharCount>(chunk.size()), chunk.data());
          PostTaggedEvent(downEv);
          const EchoStatus echoSt = shouldVerifyEcho ? VerifyOwnEcho(true, echoBefore, myEpoch) : EchoStatus::Ok;
          if (echoSt == EchoStatus::SessionLocked) sessionLockedMidType = true;
          if (echoSt == EchoStatus::SecureInputActive) secureInputMidType = true;
          bool okMid = (echoSt == EchoStatus::Ok) && SleepInterruptibleMs(5, myEpoch);
          PostTaggedEvent(upEv);
          CFRelease(downEv);
          CFRelease(upEv);

          chunkCount++;
          chunk.clear();
          if (!okMid || !SleepInterruptibleMs(5, myEpoch)) {
            aborted = true;
            return false;
          }
          return true;
        };

        for (size_t i = 0; i < chars.size() && !aborted; ++i) {
          UniChar ch = chars[i];
          if (ch == '\r') {
            if (i + 1 < chars.size() && chars[i + 1] == '\n') continue;
            if (!flushChunk() || !checkMidSafety()) {
              aborted = true;
              continue;
            }
            const EchoStatus ks = PostSimpleKeyInterruptible(source, static_cast<CGKeyCode>(kVK_Return), 0, myEpoch, chunkCount == 0);
            if (ks != EchoStatus::Ok) {
              if (ks == EchoStatus::SessionLocked) sessionLockedMidType = true;
              if (ks == EchoStatus::SecureInputActive) secureInputMidType = true;
              aborted = true;
            }
            chunkCount++;
            continue;
          }
          if (ch == '\n') {
            if (!flushChunk() || !checkMidSafety()) {
              aborted = true;
              continue;
            }
            const EchoStatus ks = PostSimpleKeyInterruptible(source, static_cast<CGKeyCode>(kVK_Return), 0, myEpoch, chunkCount == 0);
            if (ks != EchoStatus::Ok) {
              if (ks == EchoStatus::SessionLocked) sessionLockedMidType = true;
              if (ks == EchoStatus::SecureInputActive) secureInputMidType = true;
              aborted = true;
            }
            chunkCount++;
            continue;
          }
          if (ch == '\t') {
            if (!flushChunk() || !checkMidSafety()) {
              aborted = true;
              continue;
            }
            const EchoStatus ks = PostSimpleKeyInterruptible(source, static_cast<CGKeyCode>(kVK_Tab), 0, myEpoch, chunkCount == 0);
            if (ks != EchoStatus::Ok) {
              if (ks == EchoStatus::SessionLocked) sessionLockedMidType = true;
              if (ks == EchoStatus::SecureInputActive) secureInputMidType = true;
              aborted = true;
            }
            chunkCount++;
            continue;
          }
          chunk.push_back(ch);
          if (chunk.size() >= kChunkLimit) {
            if (chunk.back() >= 0xD800 && chunk.back() <= 0xDBFF && i + 1 < chars.size()) {
              chunk.push_back(chars[++i]);
            }
            if (!flushChunk()) aborted = true;
          }
        }
        if (!aborted) {
          flushChunk();
        }
        if (source) CFRelease(source);

        if (aborted || IsInjectionAborted(myEpoch)) {
          auto released = EmergencyReleaseLedgerLocked();
          if (eventCreationFailed) {
            WorkerResult err = MakeWorkerError("event_creation_failed", "Failed to create keyboard CGEvent during typing.");
            err.releasedInputs = std::move(released);
            return err;
          }
          if (sessionLockedMidType) {
            WorkerResult err = MakeWorkerError("session_locked", "macOS GUI session became locked during typing; halted.");
            err.releasedInputs = std::move(released);
            return err;
          }
          if (secureInputMidType || IsSecureEventInputEnabled()) {
            WorkerResult err = MakeWorkerError("secure_input_active", "macOS Secure Event Input became active during typing; halted.");
            err.releasedInputs = std::move(released);
            return err;
          }
          return MakeWorkerAbort(myEpoch, std::move(released));
        }

        WorkerResult r;
        r.ok = true;
        r.hasCodeUnits = true;
        r.codeUnits = static_cast<int32_t>(chars.size());
        return r;
      });
}

napi_value PressKey(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "pressKey requires (keyCode, modifierMask?)"));
  }

  int32_t keyCode = -1;
  uint32_t modifierMask = 0;
  if (napi_get_value_int32(env, argv[0], &keyCode) != napi_ok || keyCode < 0 || keyCode > 255) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "keyCode must be in [0, 255]"));
  }
  if (argc >= 2) {
    napi_get_value_uint32(env, argv[1], &modifierMask);
  }

  return ScheduleAsyncWork(
      env,
      "computer_use_press_key",
      [keyCode, modifierMask](uint64_t expectedCancelSeq) -> WorkerResult {
        WorkerResult preErr;
        if (!PreflightWorker(&preErr, expectedCancelSeq)) return preErr;

        std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
        if (!lock.owns_lock()) {
          return MakeWorkerError("control_busy", "Another desktop control input action is currently in progress.");
        }
        if (gCheckboxInFlight.load(std::memory_order_seq_cst)) {
          return MakeWorkerError("control_busy", "Another direct UI desktop control action is currently in progress.");
        }
        if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
          return MakeWorkerAbort(gControlEpoch.load(std::memory_order_acquire), {});
        }

        const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
        gCancelRequested.store(false, std::memory_order_release);
        InjectionScopeGuard scope;

        CGEventSourceRef source = CreatePrivateTaggedSource();
        const CGEventFlags flags = ModifierMaskToCGFlags(modifierMask);

        EchoStatus failEcho = EchoStatus::Ok;
        bool ok = true;
        if (modifierMask != 0) {
          const uint64_t modEchoBefore = gKeyOwnEchoCount.load(std::memory_order_acquire);
          PostModifierTransitionTracked(source, modifierMask, true);
          failEcho = VerifyOwnEcho(true, modEchoBefore, myEpoch);
          ok = (failEcho == EchoStatus::Ok) && SleepInterruptibleMs(8, myEpoch);
        }
        if (ok) {
          failEcho = PostSimpleKeyInterruptible(source, static_cast<CGKeyCode>(keyCode), flags, myEpoch, modifierMask == 0);
          ok = (failEcho == EchoStatus::Ok);
        }
        if (modifierMask != 0) {
          if (ok) SleepInterruptibleMs(8, myEpoch);
          PostModifierTransitionTracked(source, modifierMask, false);
        }
        if (source) CFRelease(source);

        if (!ok || IsInjectionAborted(myEpoch)) {
          auto released = EmergencyReleaseLedgerLocked();
          if (failEcho != EchoStatus::Ok) {
            return MakeEchoFailureResult(failEcho, myEpoch, std::move(released));
          }
          return MakeWorkerAbort(myEpoch, std::move(released));
        }

        WorkerResult r;
        r.ok = true;
        r.hasKeyCode = true;
        r.keyCode = keyCode;
        return r;
      });
}

// ---- Public macOS AX Direct Checkbox Set-by-Target-State (No CGEvent / No Fallback) ----

template <typename T>
struct ScopedCFRef {
  T ref = nullptr;
  ScopedCFRef() = default;
  explicit ScopedCFRef(T r) : ref(r) {}
  ScopedCFRef(const ScopedCFRef&) = delete;
  ScopedCFRef& operator=(const ScopedCFRef&) = delete;
  ScopedCFRef(ScopedCFRef&& other) noexcept : ref(other.ref) { other.ref = nullptr; }
  ScopedCFRef& operator=(ScopedCFRef&& other) noexcept {
    if (this != &other) {
      reset();
      ref = other.ref;
      other.ref = nullptr;
    }
    return *this;
  }
  ~ScopedCFRef() { reset(); }
  void reset(T next = nullptr) {
    if (ref) CFRelease(ref);
    ref = next;
  }
  explicit operator bool() const { return ref != nullptr; }
};

std::string AxErrorToString(AXError err) {
  switch (err) {
    case kAXErrorSuccess: return "kAXErrorSuccess";
    case kAXErrorFailure: return "kAXErrorFailure";
    case kAXErrorIllegalArgument: return "kAXErrorIllegalArgument";
    case kAXErrorInvalidUIElement: return "kAXErrorInvalidUIElement";
    case kAXErrorInvalidUIElementObserver: return "kAXErrorInvalidUIElementObserver";
    case kAXErrorCannotComplete: return "kAXErrorCannotComplete";
    case kAXErrorAttributeUnsupported: return "kAXErrorAttributeUnsupported";
    case kAXErrorActionUnsupported: return "kAXErrorActionUnsupported";
    case kAXErrorNotificationUnsupported: return "kAXErrorNotificationUnsupported";
    case kAXErrorNotImplemented: return "kAXErrorNotImplemented";
    case kAXErrorNotificationAlreadyRegistered: return "kAXErrorNotificationAlreadyRegistered";
    case kAXErrorNotificationNotRegistered: return "kAXErrorNotificationNotRegistered";
    case kAXErrorAPIDisabled: return "kAXErrorAPIDisabled";
    case kAXErrorNoValue: return "kAXErrorNoValue";
    case kAXErrorParameterizedAttributeUnsupported: return "kAXErrorParameterizedAttributeUnsupported";
    case kAXErrorNotEnoughPrecision: return "kAXErrorNotEnoughPrecision";
    default: return "kAXError(" + std::to_string(static_cast<int>(err)) + ")";
  }
}

void ApplyAxRemainingTimeout(AXUIElementRef el, int64_t deadlineMs) {
  if (!el) return;
  const int64_t remMs = std::max<int64_t>(150, deadlineMs - NowMs());
  const float secs = std::clamp(static_cast<float>(remMs) / 1000.0f, 0.15f, 1.5f);
  AXUIElementSetMessagingTimeout(el, secs);
}

bool CopyAxStringAttr(AXUIElementRef el, CFStringRef attr, std::string* out) {
  if (!el || !out) return false;
  CFTypeRef raw = nullptr;
  if (AXUIElementCopyAttributeValue(el, attr, &raw) != kAXErrorSuccess || !raw) {
    return false;
  }
  ScopedCFRef<CFTypeRef> guard(raw);
  if (CFGetTypeID(raw) != CFStringGetTypeID()) return false;
  CFStringRef str = static_cast<CFStringRef>(raw);
  const CFIndex len = CFStringGetLength(str);
  const CFIndex maxBytes = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  std::string buf(static_cast<size_t>(std::max<CFIndex>(1, maxBytes)), '\0');
  if (!CFStringGetCString(str, buf.data(), maxBytes, kCFStringEncodingUTF8)) {
    return false;
  }
  buf.resize(std::strlen(buf.c_str()));
  *out = std::move(buf);
  return true;
}

bool CopyAxBoolAttr(AXUIElementRef el, CFStringRef attr, bool* out) {
  if (!el || !out) return false;
  CFTypeRef raw = nullptr;
  if (AXUIElementCopyAttributeValue(el, attr, &raw) != kAXErrorSuccess || !raw) {
    return false;
  }
  ScopedCFRef<CFTypeRef> guard(raw);
  if (CFGetTypeID(raw) != CFBooleanGetTypeID()) return false;
  *out = CFBooleanGetValue(static_cast<CFBooleanRef>(raw)) ? true : false;
  return true;
}

bool CopyAxCheckboxValue(AXUIElementRef el, bool* outChecked, bool* outUnsupportedState) {
  if (outUnsupportedState) *outUnsupportedState = false;
  if (!el || !outChecked) return false;
  CFTypeRef raw = nullptr;
  const AXError err = AXUIElementCopyAttributeValue(el, kAXValueAttribute, &raw);
  if (err != kAXErrorSuccess || !raw) return false;
  ScopedCFRef<CFTypeRef> guard(raw);
  const CFTypeID tid = CFGetTypeID(raw);
  if (tid == CFBooleanGetTypeID()) {
    *outChecked = CFBooleanGetValue(static_cast<CFBooleanRef>(raw)) ? true : false;
    return true;
  }
  if (tid == CFNumberGetTypeID()) {
    int32_t v = -1;
    if (CFNumberGetValue(static_cast<CFNumberRef>(raw), kCFNumberSInt32Type, &v)) {
      if (v == 0) {
        *outChecked = false;
        return true;
      }
      if (v == 1) {
        *outChecked = true;
        return true;
      }
    }
    // Reject mixed (2) or non-boolean numeric states fail-closed
    if (outUnsupportedState) *outUnsupportedState = true;
    return false;
  }
  if (outUnsupportedState) *outUnsupportedState = true;
  return false;
}

bool AxSupportsAction(AXUIElementRef el, CFStringRef actionName) {
  if (!el || !actionName) return false;
  CFArrayRef actions = nullptr;
  if (AXUIElementCopyActionNames(el, &actions) != kAXErrorSuccess || !actions) {
    return false;
  }
  ScopedCFRef<CFArrayRef> guard(actions);
  const CFIndex count = CFArrayGetCount(actions);
  for (CFIndex i = 0; i < count; ++i) {
    CFTypeRef item = CFArrayGetValueAtIndex(actions, i);
    if (item && CFGetTypeID(item) == CFStringGetTypeID() &&
        CFEqual(static_cast<CFStringRef>(item), actionName)) {
      return true;
    }
  }
  return false;
}

bool ReadJsOptionalStringProp(napi_env env, napi_value obj, const char* key, std::string* out) {
  napi_value val = nullptr;
  if (napi_get_named_property(env, obj, key, &val) != napi_ok || !val) return false;
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, val, &vt);
  if (vt == napi_undefined || vt == napi_null) {
    *out = "";
    return true;
  }
  if (vt != napi_string) return false;
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) return false;
  std::string s(len, '\0');
  if (len > 0) {
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, val, s.data(), len + 1, &copied) != napi_ok) return false;
  }
  *out = std::move(s);
  return true;
}

bool ReadJsRequiredBoolProp(napi_env env, napi_value obj, const char* key, bool* out) {
  napi_value val = nullptr;
  if (napi_get_named_property(env, obj, key, &val) != napi_ok || !val) return false;
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, val, &vt);
  if (vt != napi_boolean) return false;
  return napi_get_value_bool(env, val, out) == napi_ok;
}

WorkerResult MakeCheckboxPreDispatchError(
    const std::string& code,
    const std::string& msg,
    bool expectedChecked,
    bool targetChecked,
    bool hasActual = false,
    bool actualChecked = false) {
  WorkerResult r = MakeWorkerError(code, msg);
  r.hasCheckboxFields = true;
  r.cbDispatched = false;
  r.cbHasChanged = true;
  r.cbChanged = false;
  r.cbAlreadyInTargetState = false;
  r.cbHasActualChecked = hasActual;
  r.cbActualChecked = actualChecked;
  r.cbExpectedChecked = expectedChecked;
  r.cbTargetChecked = targetChecked;
  r.cbSideEffectPossible = false;
  r.cbRetrySafe = true;
  r.cbOutcomeState = "rejected_before_dispatch";
  return r;
}

napi_value MakeCheckboxSyncPreError(napi_env env, const std::string& code, const std::string& msg) {
  napi_value obj = MakeErrorResult(env, code, msg);
  SetPropBool(env, obj, "dispatched", false);
  SetPropBool(env, obj, "changed", false);
  SetPropBool(env, obj, "alreadyInTargetState", false);
  napi_value nullVal;
  napi_get_null(env, &nullVal);
  napi_set_named_property(env, obj, "actualChecked", nullVal);
  SetPropBool(env, obj, "sideEffectPossible", false);
  SetPropBool(env, obj, "retrySafe", true);
  SetPropString(env, obj, "outcomeState", "rejected_before_dispatch");
  return obj;
}

napi_value SetCheckboxState(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setCheckboxState requires an options object"));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setCheckboxState argument must be an object"));
  }

  napi_value pidVal = nullptr;
  int32_t pid = 0;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &pid) != napi_ok || pid <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setCheckboxState requires positive integer pid"));
  }

  int32_t expectedForegroundPid = 0;
  napi_value fgPidVal = nullptr;
  if (napi_get_named_property(env, argv[0], "expectedForegroundPid", &fgPidVal) == napi_ok && fgPidVal) {
    napi_valuetype fvt = napi_undefined;
    napi_typeof(env, fgPidVal, &fvt);
    if (fvt == napi_number) {
      int32_t parsedFgPid = 0;
      if (napi_get_value_int32(env, fgPidVal, &parsedFgPid) == napi_ok && parsedFgPid > 0) {
        expectedForegroundPid = parsedFgPid;
      }
    }
  }
  if (expectedForegroundPid <= 0) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(env, "missing_foreground_pid", "macOS AX setCheckboxState requires positive expectedForegroundPid"));
  }

  std::string windowTitle;
  std::string windowIdentifier;
  std::string elementIdentifier;
  std::string elementTitle;
  bool expectedChecked = false;
  bool targetChecked = false;
  if (!ReadJsOptionalStringProp(env, argv[0], "windowTitle", &windowTitle) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowIdentifier", &windowIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementIdentifier", &elementIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementTitle", &elementTitle) ||
      !ReadJsRequiredBoolProp(env, argv[0], "expectedChecked", &expectedChecked) ||
      !ReadJsRequiredBoolProp(env, argv[0], "targetChecked", &targetChecked)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid setCheckboxState target or boolean fields"));
  }
  if (windowTitle.empty() && windowIdentifier.empty()) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(env, "missing_target_identity", "macOS AX setCheckboxState requires windowTitle or windowIdentifier"));
  }
  if (elementIdentifier.empty() && elementTitle.empty()) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(env, "missing_target_identity", "macOS AX setCheckboxState requires elementIdentifier or elementTitle"));
  }

  int32_t timeoutMs = 1500;
  napi_value timeoutVal = nullptr;
  if (napi_get_named_property(env, argv[0], "timeoutMs", &timeoutVal) == napi_ok && timeoutVal) {
    napi_valuetype tvt = napi_undefined;
    napi_typeof(env, timeoutVal, &tvt);
    if (tvt == napi_number) {
      int32_t parsedTimeout = 1500;
      if (napi_get_value_int32(env, timeoutVal, &parsedTimeout) == napi_ok) {
        timeoutMs = std::clamp(parsedTimeout, 200, 3000);
      }
    }
  }

  // Capture absolute deadline and control epoch BEFORE enqueueing to libuv worker pool (P0-2 & P0-3)
  const int64_t deadlineMs = NowMs() + timeoutMs;
  const uint64_t enqueueEpoch = gControlEpoch.load(std::memory_order_acquire);

  return ScheduleAsyncWork(
      env,
      "computer_use_set_checkbox",
      [pid, expectedForegroundPid, windowTitle, windowIdentifier, elementIdentifier, elementTitle,
       expectedChecked, targetChecked, deadlineMs, enqueueEpoch](uint64_t expectedCancelSeq) -> WorkerResult {
        // 0. Check cancel/epoch/deadline BEFORE touching any OS API or lock
        if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
          return MakeCheckboxPreDispatchError(
              "cancelled",
              "Direct checkbox operation was cancelled prior to execution.",
              expectedChecked,
              targetChecked);
        }
        if (NowMs() >= deadlineMs) {
          return MakeCheckboxPreDispatchError(
              "operation_timeout",
              "Direct checkbox operation expired in worker queue before execution.",
              expectedChecked,
              targetChecked);
        }

        // Single-flight atomic guard (does NOT hold gInjectMutex across cross-process AX IPC so EmergencyRelease/CleanupAtExit never block!)
        bool expectedIdle = false;
        if (!gCheckboxInFlight.compare_exchange_strong(expectedIdle, true, std::memory_order_seq_cst)) {
          return MakeCheckboxPreDispatchError(
              "control_busy",
              "Another direct UI checkbox operation is still in progress.",
              expectedChecked,
              targetChecked);
        }
        struct CheckboxInFlightGuard {
          ~CheckboxInFlightGuard() {
            gCheckboxInFlight.store(false, std::memory_order_release);
          }
        } inFlightGuard;

        // Non-blocking check against active mouse/keyboard injection (immediately releases gInjectMutex)
        {
          std::unique_lock<std::mutex> injectProbe(gInjectMutex, std::try_to_lock);
          if (!injectProbe.owns_lock() || gInjectionActive.load(std::memory_order_acquire)) {
            return MakeCheckboxPreDispatchError(
                "control_busy",
                "Another desktop control input action is currently in progress.",
                expectedChecked,
                targetChecked);
          }
        }

        WorkerResult preErr;
        if (!PreflightWorker(&preErr, expectedCancelSeq, true)) {
          preErr.hasCheckboxFields = true;
          preErr.cbDispatched = false;
          preErr.cbHasChanged = true;
          preErr.cbChanged = false;
          preErr.cbExpectedChecked = expectedChecked;
          preErr.cbTargetChecked = targetChecked;
          preErr.cbSideEffectPossible = false;
          preErr.cbRetrySafe = true;
          preErr.cbOutcomeState = "rejected_before_dispatch";
          return preErr;
        }

        auto phase = std::make_shared<std::atomic<int>>(static_cast<int>(DirectDispatchPhase::PreDispatch));
        {
          std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
          if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
            return MakeCheckboxPreDispatchError(
                "cancelled",
                "Direct checkbox operation was cancelled before registering phase.",
                expectedChecked,
                targetChecked);
          }
          gActiveCheckboxPhase = phase;
        }
        struct ActivePhaseGuard {
          std::shared_ptr<std::atomic<int>> mine;
          ~ActivePhaseGuard() {
            std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
            if (gActiveCheckboxPhase == mine) {
              gActiveCheckboxPhase.reset();
            }
          }
        } phaseGuard{phase};

        // Do NOT reset gCancelRequested here (P0-3): always check expectedCancelSeq & enqueueEpoch directly!
        auto checkPreDispatchAbort = [&](WorkerResult* outAbort) -> bool {
          if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
            *outAbort = MakeCheckboxPreDispatchError(
                "input_listener_unavailable",
                "macOS physical input monitor faulted before checkbox dispatch.",
                expectedChecked,
                targetChecked);
            return true;
          }
          if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq ||
              phase->load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
            *outAbort = MakeCheckboxPreDispatchError(
                "cancelled",
                "Direct checkbox operation was cancelled before dispatch.",
                expectedChecked,
                targetChecked);
            return true;
          }
          if (gControlEpoch.load(std::memory_order_acquire) != enqueueEpoch) {
            if (gPreemptedUntilMs.load(std::memory_order_acquire) > NowMs()) {
              *outAbort = MakeCheckboxPreDispatchError(
                  "interrupted_by_user",
                  "Physical user input detected before checkbox dispatch; aborted cleanly.",
                  expectedChecked,
                  targetChecked);
            } else {
              *outAbort = MakeCheckboxPreDispatchError(
                  "cancelled",
                  "Control epoch changed before checkbox dispatch; aborted cleanly.",
                  expectedChecked,
                  targetChecked);
            }
            return true;
          }
          const SessionState sess = QuerySessionState();
          if (!sess.onConsole || sess.screenLocked) {
            *outAbort = MakeCheckboxPreDispatchError(
                "session_locked",
                "macOS GUI session became locked before checkbox dispatch.",
                expectedChecked,
                targetChecked);
            return true;
          }
          if (IsSecureEventInputEnabled()) {
            *outAbort = MakeCheckboxPreDispatchError(
                "secure_input_active",
                "macOS Secure Event Input became active before checkbox dispatch.",
                expectedChecked,
                targetChecked);
            return true;
          }
          if (NowMs() >= deadlineMs) {
            *outAbort = MakeCheckboxPreDispatchError(
                "operation_timeout",
                "Timed out locating/verifying macOS AX checkbox before dispatch.",
                expectedChecked,
                targetChecked);
            return true;
          }
          return false;
        };

        // 1. Resolve pinned application & unique window via public AX API
        ScopedCFRef<AXUIElementRef> appEl(AXUIElementCreateApplication(static_cast<pid_t>(pid)));
        if (!appEl) {
          return MakeCheckboxPreDispatchError(
              "target_not_found",
              "Failed to create AXUIElement for target PID.",
              expectedChecked,
              targetChecked);
        }
        ApplyAxRemainingTimeout(appEl.ref, deadlineMs);

        CFTypeRef rawWindows = nullptr;
        const AXError winErr = AXUIElementCopyAttributeValue(appEl.ref, kAXWindowsAttribute, &rawWindows);
        if (winErr == kAXErrorAPIDisabled) {
          return MakeCheckboxPreDispatchError(
              "accessibility_denied",
              "macOS Accessibility API is disabled for this process.",
              expectedChecked,
              targetChecked);
        }
        if (winErr != kAXErrorSuccess || !rawWindows || CFGetTypeID(rawWindows) != CFArrayGetTypeID()) {
          if (rawWindows) CFRelease(rawWindows);
          return MakeCheckboxPreDispatchError(
              "window_not_found",
              "Unable to enumerate AXWindows for target PID (" + AxErrorToString(winErr) + ").",
              expectedChecked,
              targetChecked);
        }
        ScopedCFRef<CFArrayRef> windowsArr(static_cast<CFArrayRef>(rawWindows));

        ScopedCFRef<AXUIElementRef> matchedWindow;
        std::string matchedWinTitle;
        std::string matchedWinId;
        int matchedWinCount = 0;

        const CFIndex totalWindows = CFArrayGetCount(windowsArr.ref);
        const bool windowSearchTruncated = totalWindows > 64;
        const CFIndex winCount = std::min<CFIndex>(totalWindows, 64);
        for (CFIndex i = 0; i < winCount; ++i) {
          WorkerResult abortRes;
          if (checkPreDispatchAbort(&abortRes)) return abortRes;

          CFTypeRef item = CFArrayGetValueAtIndex(windowsArr.ref, i);
          if (!item || CFGetTypeID(item) != AXUIElementGetTypeID()) continue;
          AXUIElementRef winEl = static_cast<AXUIElementRef>(item);
          ApplyAxRemainingTimeout(winEl, deadlineMs);

          std::string role;
          if (!CopyAxStringAttr(winEl, kAXRoleAttribute, &role) || role != "AXWindow") continue;

          std::string wTitle;
          std::string wId;
          CopyAxStringAttr(winEl, kAXTitleAttribute, &wTitle);
          CopyAxStringAttr(winEl, kAXIdentifierAttribute, &wId);

          if (!windowTitle.empty() && wTitle != windowTitle) continue;
          if (!windowIdentifier.empty() && wId != windowIdentifier) continue;

          matchedWinCount += 1;
          if (matchedWinCount == 1) {
            CFRetain(winEl);
            matchedWindow.reset(winEl);
            matchedWinTitle = std::move(wTitle);
            matchedWinId = std::move(wId);
          } else {
            return MakeCheckboxPreDispatchError(
                "window_ambiguous",
                "Multiple AXWindow elements matched the supplied window identity anchors; refusing ambiguous target.",
                expectedChecked,
                targetChecked);
          }
        }

        if (windowSearchTruncated) {
          return MakeCheckboxPreDispatchError(
              matchedWindow ? "window_ambiguous" : "target_search_truncated",
              matchedWindow
                  ? "AXWindows enumeration was truncated at safety limit (64); cannot prove target window is unique."
                  : "AXWindows enumeration was truncated at safety limit (64) before locating target window.",
              expectedChecked,
              targetChecked);
        }

        if (!matchedWindow) {
          return MakeCheckboxPreDispatchError(
              "window_not_found",
              "No AXWindow in target PID matched the pinned window identity.",
              expectedChecked,
              targetChecked);
        }

        // 2. Bounded BFS within pinned window to locate a unique standard AXCheckBox
        constexpr size_t kMaxAxNodes = 1500;
        constexpr int kMaxAxDepth = 16;
        struct WalkItem {
          ScopedCFRef<AXUIElementRef> el;
          int depth = 0;
        };
        std::deque<WalkItem> queue;
        CFRetain(matchedWindow.ref);
        queue.push_back(WalkItem{ScopedCFRef<AXUIElementRef>(matchedWindow.ref), 0});

        ScopedCFRef<AXUIElementRef> matchedCheckbox;
        std::string matchedElTitle;
        std::string matchedElId;
        int matchedCheckboxCount = 0;
        int matchedNonCheckboxCount = 0;
        size_t visited = 0;
        bool treeSearchTruncated = false;

        while (!queue.empty() && visited < kMaxAxNodes) {
          WorkerResult abortRes;
          if (checkPreDispatchAbort(&abortRes)) return abortRes;

          WalkItem cur = std::move(queue.front());
          queue.pop_front();
          visited += 1;
          ApplyAxRemainingTimeout(cur.el.ref, deadlineMs);

          std::string eId;
          std::string eTitle;
          if (!elementIdentifier.empty()) CopyAxStringAttr(cur.el.ref, kAXIdentifierAttribute, &eId);
          if (!elementTitle.empty()) CopyAxStringAttr(cur.el.ref, kAXTitleAttribute, &eTitle);

          const bool idMatch = elementIdentifier.empty() || (eId == elementIdentifier);
          const bool titleMatch = elementTitle.empty() || (eTitle == elementTitle);
          if (idMatch && titleMatch) {
            std::string role;
            CopyAxStringAttr(cur.el.ref, kAXRoleAttribute, &role);
            if (role == "AXCheckBox") {
              matchedCheckboxCount += 1;
              if (matchedCheckboxCount == 1) {
                CFRetain(cur.el.ref);
                matchedCheckbox.reset(cur.el.ref);
                if (elementTitle.empty()) CopyAxStringAttr(cur.el.ref, kAXTitleAttribute, &eTitle);
                if (elementIdentifier.empty()) CopyAxStringAttr(cur.el.ref, kAXIdentifierAttribute, &eId);
                matchedElTitle = std::move(eTitle);
                matchedElId = std::move(eId);
              } else {
                return MakeCheckboxPreDispatchError(
                    "target_ambiguous",
                    "Multiple AXCheckBox elements matched the pinned element identity; refusing ambiguous target.",
                    expectedChecked,
                    targetChecked);
              }
            } else if (!role.empty() && role != "AXWindow") {
              matchedNonCheckboxCount += 1;
            }
          }

          CFTypeRef rawChildren = nullptr;
          if (AXUIElementCopyAttributeValue(cur.el.ref, kAXChildrenAttribute, &rawChildren) == kAXErrorSuccess &&
              rawChildren && CFGetTypeID(rawChildren) == CFArrayGetTypeID()) {
            ScopedCFRef<CFArrayRef> children(static_cast<CFArrayRef>(rawChildren));
            const CFIndex cCount = CFArrayGetCount(children.ref);
            if (cCount > 0 && cur.depth >= kMaxAxDepth) {
              treeSearchTruncated = true;
            } else {
              for (CFIndex i = 0; i < cCount; ++i) {
                if ((visited + queue.size()) >= kMaxAxNodes) {
                  treeSearchTruncated = true;
                  break;
                }
                CFTypeRef ch = CFArrayGetValueAtIndex(children.ref, i);
                if (!ch || CFGetTypeID(ch) != AXUIElementGetTypeID()) continue;
                CFRetain(ch);
                queue.push_back(WalkItem{ScopedCFRef<AXUIElementRef>(static_cast<AXUIElementRef>(ch)), cur.depth + 1});
              }
            }
          } else if (rawChildren) {
            CFRelease(rawChildren);
          }
        }
        if (!queue.empty()) {
          treeSearchTruncated = true;
        }

        if (treeSearchTruncated) {
          return MakeCheckboxPreDispatchError(
              matchedCheckbox ? "target_ambiguous" : "target_search_truncated",
              matchedCheckbox
                  ? "AX tree traversal was truncated at node/depth safety limit; cannot prove matched checkbox is unique."
                  : "AX tree traversal was truncated at node/depth safety limit before target checkbox was found.",
              expectedChecked,
              targetChecked);
        }

        if (!matchedCheckbox) {
          if (matchedNonCheckboxCount > 0) {
            return MakeCheckboxPreDispatchError(
                "unsupported_control",
                "Matched element is not a standard macOS AXCheckBox.",
                expectedChecked,
                targetChecked);
          }
          return MakeCheckboxPreDispatchError(
              "target_not_found",
              "No AXCheckBox in the pinned window matched the element identity.",
              expectedChecked,
              targetChecked);
        }

        // 3. Strict standard checkbox validation: role, subrole, enabled, AXPress support, boolean value
        ApplyAxRemainingTimeout(matchedCheckbox.ref, deadlineMs);

        std::string subrole;
        if (CopyAxStringAttr(matchedCheckbox.ref, kAXSubroleAttribute, &subrole) &&
            (subrole == "AXSwitch" || subrole == "AXToggle")) {
          return MakeCheckboxPreDispatchError(
              "unsupported_control",
              "Control subrole '" + subrole + "' is not a standard checkbox.",
              expectedChecked,
              targetChecked);
        }

        bool isEnabled = false;
        if (!CopyAxBoolAttr(matchedCheckbox.ref, kAXEnabledAttribute, &isEnabled) || !isEnabled) {
          return MakeCheckboxPreDispatchError(
              "control_disabled",
              "Target AXCheckBox is disabled or enabled state could not be confirmed.",
              expectedChecked,
              targetChecked);
        }

        if (!AxSupportsAction(matchedCheckbox.ref, kAXPressAction)) {
          return MakeCheckboxPreDispatchError(
              "unsupported_control",
              "Target AXCheckBox does not advertise public kAXPressAction.",
              expectedChecked,
              targetChecked);
        }

        bool currentChecked = false;
        bool unsupportedState = false;
        if (!CopyAxCheckboxValue(matchedCheckbox.ref, &currentChecked, &unsupportedState)) {
          return MakeCheckboxPreDispatchError(
              "unsupported_checkbox_state",
              unsupportedState
                  ? "Target AXCheckBox has mixed/indeterminate or non-boolean AXValue; refusing operation."
                  : "Unable to read current AXValue of target AXCheckBox.",
              expectedChecked,
              targetChecked);
        }

        auto fillMatchedMeta = [&](WorkerResult& r) {
          r.cbHasMatchedTarget = true;
          r.cbMatchedPid = pid;
          r.cbMatchedWindowTitle = matchedWinTitle;
          r.cbMatchedWindowIdentifier = matchedWinId;
          r.cbMatchedElementTitle = matchedElTitle;
          r.cbMatchedElementIdentifier = matchedElId;
          r.cbMatchedRole = "AXCheckBox";
        };

        if (currentChecked != expectedChecked) {
          WorkerResult r = MakeCheckboxPreDispatchError(
              "checkbox_state_mismatch",
              "Current checkbox state does not match expected_checked; re-observe before retrying.",
              expectedChecked,
              targetChecked,
              true,
              currentChecked);
          fillMatchedMeta(r);
          return r;
        }

        if (currentChecked == targetChecked) {
          WorkerResult r;
          r.ok = true;
          r.hasCheckboxFields = true;
          r.cbDispatched = false;
          r.cbHasChanged = true;
          r.cbChanged = false;
          r.cbAlreadyInTargetState = true;
          r.cbHasActualChecked = true;
          r.cbActualChecked = currentChecked;
          r.cbExpectedChecked = expectedChecked;
          r.cbTargetChecked = targetChecked;
          r.cbSideEffectPossible = false;
          r.cbRetrySafe = true;
          r.cbOutcomeState = "already_in_target_state";
          fillMatchedMeta(r);
          return r;
        }

        // 4. Final pre-dispatch gate re-check + foreground PID re-verification + atomic CAS arbitration (P0-2/P0-3/P1-2)
        {
          WorkerResult abortRes;
          if (checkPreDispatchAbort(&abortRes)) {
            fillMatchedMeta(abortRes);
            return abortRes;
          }
          const ForegroundWindowInfo fgNow = QueryForegroundWindow();
          if (!fgNow.valid || fgNow.pid <= 0) {
            WorkerResult fgErr = MakeCheckboxPreDispatchError(
                "foreground_window_unavailable",
                "Unable to re-verify foreground window PID immediately before macOS AX checkbox dispatch.",
                expectedChecked,
                targetChecked);
            fillMatchedMeta(fgErr);
            return fgErr;
          }
          if (fgNow.pid != expectedForegroundPid) {
            WorkerResult fgErr = MakeCheckboxPreDispatchError(
                "foreground_window_changed",
                "Foreground window PID changed before macOS AX checkbox dispatch; aborted cleanly.",
                expectedChecked,
                targetChecked);
            fillMatchedMeta(fgErr);
            return fgErr;
          }
        }

        bool canDispatch = false;
        {
          std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
          if (gCancelSeq.load(std::memory_order_acquire) == expectedCancelSeq &&
              gControlEpoch.load(std::memory_order_acquire) == enqueueEpoch &&
              !gFaultListenerLost.load(std::memory_order_acquire) &&
              IsMonitorHealthyNow() &&
              NowMs() < deadlineMs) {
            int expectedPhase = static_cast<int>(DirectDispatchPhase::PreDispatch);
            canDispatch = phase->compare_exchange_strong(
                expectedPhase, static_cast<int>(DirectDispatchPhase::Dispatched), std::memory_order_acq_rel);
          }
        }
        if (!canDispatch) {
          WorkerResult abortRes;
          if (!checkPreDispatchAbort(&abortRes)) {
            abortRes = MakeCheckboxPreDispatchError(
                "cancelled",
                "Direct checkbox operation lost pre-dispatch arbitration to cancel/timeout.",
                expectedChecked,
                targetChecked);
          }
          fillMatchedMeta(abortRes);
          return abortRes;
        }

        // 5. Single AXPress dispatch (NEVER retried, NEVER CGEvent fallback)
        ApplyAxRemainingTimeout(matchedCheckbox.ref, deadlineMs);
        const AXError actErr = AXUIElementPerformAction(matchedCheckbox.ref, kAXPressAction);

        // 6. Bounded post-dispatch readback (even when actErr != kAXErrorSuccess, because the action may have taken effect!)
        const int64_t readbackEndMs = std::min<int64_t>(deadlineMs, NowMs() + 250);
        bool readOk = false;
        bool readChecked = false;
        bool readUnsupported = false;
        while (true) {
          ApplyAxRemainingTimeout(matchedCheckbox.ref, std::max<int64_t>(deadlineMs, NowMs() + 200));
          readUnsupported = false;
          if (CopyAxCheckboxValue(matchedCheckbox.ref, &readChecked, &readUnsupported)) {
            readOk = true;
            if (readChecked == targetChecked) break;
          } else if (readUnsupported) {
            readOk = false;
            break;
          }
          if (NowMs() >= readbackEndMs) break;
          std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }

        WorkerResult r;
        r.hasCheckboxFields = true;
        r.cbDispatched = true;
        r.cbAlreadyInTargetState = false;
        r.cbExpectedChecked = expectedChecked;
        r.cbTargetChecked = targetChecked;
        // Never promise zero side effects after dispatching an action
        r.cbSideEffectPossible = true;
        r.cbRetrySafe = false;
        fillMatchedMeta(r);

        if (actErr != kAXErrorSuccess) {
          r.cbDispatchErrorCode = AxErrorToString(actErr);
        }

        if (readOk) {
          r.cbHasActualChecked = true;
          r.cbActualChecked = readChecked;
          r.cbHasChanged = true;
          r.cbChanged = (readChecked != expectedChecked);
          if (actErr == kAXErrorSuccess && readChecked == targetChecked) {
            r.ok = true;
            r.cbOutcomeState = "verified";
          } else if (actErr != kAXErrorSuccess && readChecked == targetChecked) {
            r.ok = false;
            r.errorCode = "dispatch_error_effect_observed";
            r.error = "AXPress returned " + AxErrorToString(actErr) +
                      ", yet readback observed target state; do not retry blindly.";
            r.cbOutcomeState = "dispatch_error_effect_observed";
          } else if (actErr != kAXErrorSuccess) {
            r.ok = false;
            r.errorCode = "dispatch_failed";
            r.error = "AXPress returned " + AxErrorToString(actErr) +
                      " and readback did not reach target state; side effects cannot be ruled out.";
            r.cbOutcomeState = "dispatch_failed_readback_unchanged";
          } else {
            r.ok = false;
            r.errorCode = "post_state_mismatch";
            r.error = "AXPress succeeded but post-dispatch readback did not match target_checked; do not retry blindly.";
            r.cbOutcomeState = "post_state_mismatch";
          }
        } else if (readUnsupported) {
          r.ok = false;
          r.errorCode = "post_state_unsupported_indeterminate";
          r.error = "AXPress was dispatched and checkbox transitioned to unsupported mixed/indeterminate AXValue; do not retry blindly.";
          r.cbHasActualChecked = false;
          r.cbHasChanged = false;
          r.cbOutcomeState = "post_state_unsupported_indeterminate";
        } else {
          r.ok = false;
          r.errorCode = "outcome_unknown";
          r.error = actErr == kAXErrorSuccess
                        ? "AXPress was dispatched but post-dispatch state could not be confirmed; outcome is unknown."
                        : "AXPress returned " + AxErrorToString(actErr) +
                              " and post-dispatch state could not be confirmed; action may have taken effect.";
          r.cbHasActualChecked = false;
          r.cbHasChanged = false;
          r.cbOutcomeState = "unknown";
        }
        return r;
      });
}

void CleanupAtExit(void* /*arg*/) {
  {
    std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
    gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
    gCancelRequested.store(true, std::memory_order_release);
    if (gActiveCheckboxPhase) {
      int expected = static_cast<int>(DirectDispatchPhase::PreDispatch);
      gActiveCheckboxPhase->compare_exchange_strong(
          expected, static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
    }
  }
  {
    std::lock_guard<std::mutex> lk(gInjectMutex);
    EmergencyReleaseLedgerLocked();
  }
  napi_threadsafe_function tsfn = nullptr;
  {
    std::lock_guard<std::mutex> lk(gTsfnMutex);
    tsfn = gEventTsfn;
    gEventTsfn = nullptr;
  }
  gMonitorOpSeq.fetch_add(1, std::memory_order_acq_rel);
  StopMonitorInternal(0);
  if (tsfn) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
  }
}

napi_value Init(napi_env env, napi_value exports) {
  napi_add_env_cleanup_hook(env, CleanupAtExit, nullptr);
  SetPropInt32(env, exports, "abiVersion", kNativeAbiVersion);
  napi_property_descriptor props[] = {
      {"getStatus", nullptr, GetStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setEventCallback", nullptr, SetEventCallback, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"startMonitor", nullptr, StartMonitor, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stopMonitor", nullptr, StopMonitor, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getForegroundWindow", nullptr, GetForegroundWindowApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"cancelActive", nullptr, CancelActive, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"emergencyRelease", nullptr, EmergencyRelease, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"moveMouse", nullptr, MoveMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"clickMouse", nullptr, ClickMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"dragMouse", nullptr, DragMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"scrollMouse", nullptr, ScrollMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"typeText", nullptr, TypeText, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"pressKey", nullptr, PressKey, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setCheckboxState", nullptr, SetCheckboxState, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
